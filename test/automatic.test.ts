import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { businessDays } from '../src/automatic.ts'
import { start, type Maquininha, type Step } from '../src/index.ts'
import { sampleAuthorization } from '../src/server.ts'
import { app, until } from './app.ts'

let machine: Maquininha
let shop: Awaited<ReturnType<typeof app>>
type Json = Record<string, unknown>

const AUTHORIZATION = 'PIX_AUTOMATIC_RECURRING_AUTHORIZATION_'
const INSTRUCTION = 'PIX_AUTOMATIC_RECURRING_PAYMENT_INSTRUCTION_'
const CUSTOMER = 'cus_000000000001'

before(async () => {
  shop = await app()
  machine = await start({ port: 0, webhook: shop.url, speed: 0, lateMs: 60 })
})
after(async () => {
  await machine.close()
  shop.close()
})

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${machine.url}/v3${path}`, {
    method,
    headers: { access_token: 'chave', 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: response.status, body: (await response.json()) as Json }
}

const today = () => new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10)
const plus = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10)

const request = (extra: Json = {}) => ({
  frequency: 'MONTHLY',
  contractId: 'CONTRATO-1',
  startDate: today(),
  customerId: CUSTOMER,
  value: 30,
  immediateQrCode: { expirationSeconds: 3600, originalValue: 10 },
  ...extra,
})

/** Creates an authorization and forgets the notices of its creation. */
async function authorize(extra: Json = {}) {
  const { body } = await call('POST', '/pix/automatic/authorizations', request(extra))
  const id = body['id'] as string
  const key = `asaas:${id}`
  await until(() => about(id).length === 1)
  const seen = () => about(id).map(({ event }) => event.replace(AUTHORIZATION, 'A:'))
  const go = (step: Step, scenario?: Parameters<Maquininha['simulator']['advance']>[2]) =>
    machine.simulator.advance(key, step, scenario)
  return { id, key, seen, go, authorization: machine.simulator.authorizations.get(key)! }
}

/** Every notice of an authorization, of its instructions and of its charges, as they arrived. */
function about(id: string) {
  const authorization = machine.simulator.authorizations.get(`asaas:${id}`)
  return shop.received
    .map(({ body }) => {
      const item = (body['authorization'] ?? body['paymentInstruction'] ?? body['payment']) as Json
      return { event: String(body['event']), id: String(body['id']), item }
    })
    .filter(
      ({ item }) =>
        item['id'] === id ||
        (item['authorization'] as Json | undefined)?.['id'] === id ||
        authorization?.charges.includes(`asaas:${String(item['id'])}`),
    )
}
const names = (id: string, from = 0) =>
  about(id)
    .slice(from)
    .map(({ event }) => event.replace(AUTHORIZATION, 'A:').replace(INSTRUCTION, 'I:'))

test('an authorization is created with its QR Code and waits for the customer', async () => {
  const { status, body } = await call('POST', '/pix/automatic/authorizations', request())
  assert.equal(status, 200)
  assert.equal(body['status'], 'CREATED')
  assert.equal(body['paymentCreationMode'], 'MANUAL')
  assert.equal(body['retryPolicy'], 'NOT_ALLOWED')
  assert.match(String(body['payload']), /^000201.*540510\.00.*6304[0-9A-F]{4}$/)
  assert.equal(typeof body['encodedImage'], 'string')
  const id = String(body['id'])
  assert.deepEqual((await call('GET', `/pix/automatic/authorizations/${id}`)).body, body)
  const list = await call('GET', '/pix/automatic/authorizations?status=CREATED&limit=1')
  assert.equal((list.body['data'] as Json[])[0]!['id'], id)
  assert.equal((await call('GET', '/pix/automatic/authorizations/nada')).status, 404)
})

test('it only becomes active after the payment and the confirmation of the bank', async () => {
  const { id, go } = await authorize()
  await go('approve')
  assert.deepEqual(names(id), ['A:CREATED', 'PAYMENT_CREATED', 'PAYMENT_RECEIVED', 'A:ACTIVATED'])
  assert.equal(about(id)[2]!.item['value'], 10)
  const { body } = await call('GET', `/pix/automatic/authorizations/${id}`)
  assert.deepEqual([body['status'], body['payload']], ['ACTIVE', null])
})

test('the bank may not confirm, even with the first payment received', async () => {
  const { id, go, authorization } = await authorize()
  await go('refuse')
  assert.deepEqual(names(id), ['A:CREATED', 'PAYMENT_CREATED', 'PAYMENT_RECEIVED', 'A:REFUSED'])
  assert.equal(machine.simulator.charges.get(authorization.charges[0]!)!.status, 'paid')
  await assert.rejects(go('next'), /neste momento/)
})

test('a QR Code nobody pays expires by itself, with no charge', async () => {
  const { id, authorization } = await authorize({
    immediateQrCode: { expirationSeconds: 1, originalValue: 10 },
  })
  await until(() => names(id).length === 2)
  assert.deepEqual(names(id), ['A:CREATED', 'A:REFUSED'])
  assert.equal(authorization.charges.length, 0)
})

test('the app creates the charge of each month and hears of the debit', async () => {
  const { id, go, authorization } = await authorize()
  await go('approve')
  const dueDate = plus(today(), 7)
  const { status, body } = await call('POST', '/payments', {
    customer: CUSTOMER,
    billingType: 'PIX',
    value: 30,
    dueDate,
    pixAutomaticAuthorizationId: id,
  })
  assert.deepEqual([status, body['status']], [200, 'PENDING'])
  await until(() => names(id).length === 7)
  assert.deepEqual(names(id, 4), ['PAYMENT_CREATED', 'I:CREATED', 'I:SCHEDULED'])
  assert.deepEqual(
    about(id)
      .slice(5)
      .map(({ item }) => [item['status'], item['purpose'], item['paymentId']]),
    [
      ['AWAITING_REQUEST', 'SCHEDULE', body['id']],
      ['SCHEDULED', 'SCHEDULE', body['id']],
    ],
  )
  await go('pay')
  assert.deepEqual(names(id, 7), ['PAYMENT_CONFIRMED'])
  const paid = (await call('GET', `/payments/${String(body['id'])}`)).body
  assert.deepEqual([paid['status'], paid['clientPaymentDate']], ['CONFIRMED', dueDate])

  const list = await call('GET', `/pix/automatic/paymentInstructions?authorizationId=${id}`)
  const [instruction] = list.body['data'] as Json[]
  assert.equal(instruction!['status'], 'DONE')
  const one = await call('GET', `/pix/automatic/paymentInstructions/${String(instruction!['id'])}`)
  assert.deepEqual(one.body, instruction)
  assert.equal(authorization.status, 'ACTIVE')
})

test('the months follow the start date, even through February', async () => {
  const { go, authorization } = await authorize({ startDate: '2099-01-31' })
  await go('approve')
  for (let month = 0; month < 4; month++) {
    await go('next')
    await go('pay')
  }
  assert.deepEqual(
    authorization.instructions.map((item) => item.dueDate),
    ['2099-01-31', '2099-02-28', '2099-03-31', '2099-04-30'],
  )
})

test('without retries, a refused charge is overdue at once and the plan goes on', async () => {
  const { id, go, authorization } = await authorize()
  await go('approve')
  await go('next')
  await go('fail')
  assert.deepEqual(names(id, 7), ['I:REFUSED', 'PAYMENT_OVERDUE'])
  assert.equal(about(id)[7]!.item['refusalReason'], 'PAYMENT_OVERDUE')
  assert.equal(authorization.status, 'ACTIVE')
  const [instruction] = authorization.instructions
  const again = await call(
    'POST',
    `/pix/automatic/paymentInstructions/${instruction!.id}/retries`,
    {
      dueDate: plus(instruction!.dueDate, 1),
    },
  )
  assert.equal(again.status, 400)
  assert.match(JSON.stringify(again.body), /não permite retentativas extradia/)
  await go('next')
  await go('pay')
  assert.equal(names(id).at(-1), 'PAYMENT_CONFIRMED')
})

test('three retries on different days, then the charge is overdue', async () => {
  const { id, go, authorization } = await authorize({ retryPolicy: 'ALLOW_THREE_IN_SEVEN_DAYS' })
  await go('approve')
  await go('next')
  const [original] = authorization.instructions
  const retry = (dueDate: string) =>
    call('POST', `/pix/automatic/paymentInstructions/${original!.id}/retries`, { dueDate })
  assert.equal((await retry(plus(original!.dueDate, 1))).status, 400, 'nothing was refused yet')
  await go('fail')
  assert.deepEqual(names(id, 7), ['I:REFUSED'])

  assert.equal((await retry(original!.dueDate)).status, 400, 'the same day')
  assert.equal((await retry(plus(original!.dueDate, 8))).status, 400, 'after 7 days')
  assert.equal((await retry('amanhã')).status, 400)
  for (const [index, days] of [2, 4, 7].entries()) {
    const { status, body } = await retry(plus(original!.dueDate, days))
    assert.equal(status, 201)
    assert.deepEqual([body['purpose'], body['retryAttempt']], ['RETRY_AFTER_DUE_DATE', index + 1])
    assert.equal((await retry(plus(original!.dueDate, 7))).status, 400, 'one at a time')
    await go('fail')
  }
  const cycle = ['I:CREATED', 'I:SCHEDULED', 'I:REFUSED']
  assert.deepEqual(names(id, 8), [...cycle, ...cycle, ...cycle, 'PAYMENT_OVERDUE'])
  assert.deepEqual(machine.simulator.steps(authorization), ['next', 'cancel'])
})

test('a retry can be paid, and moving on without one leaves the charge overdue', async () => {
  const { id, go } = await authorize({ retryPolicy: 'ALLOW_THREE_IN_SEVEN_DAYS' })
  await go('approve')
  await go('next')
  await go('fail')
  await go('retry')
  await go('pay')
  assert.equal(names(id).at(-1), 'PAYMENT_CONFIRMED')
  await go('next')
  await go('fail')
  const { length } = names(id)
  await go('next')
  assert.deepEqual(names(id, length), [
    'PAYMENT_OVERDUE',
    'PAYMENT_CREATED',
    'I:CREATED',
    'I:SCHEDULED',
  ])
})

test('a weekly plan has no room for a retry on the seventh day', async () => {
  const { go, authorization } = await authorize({
    frequency: 'WEEKLY',
    retryPolicy: 'ALLOW_THREE_IN_SEVEN_DAYS',
  })
  await go('approve')
  await go('next')
  await go('fail')
  const [original] = authorization.instructions
  const { status } = await call(
    'POST',
    `/pix/automatic/paymentInstructions/${original!.id}/retries`,
    { dueDate: plus(original!.dueDate, 7) },
  )
  assert.equal(status, 400)
})

test('canceling ends the plan and what was scheduled', async () => {
  const shopSide = await authorize()
  await shopSide.go('approve')
  await shopSide.go('next')
  const { body } = await call('DELETE', `/pix/automatic/authorizations/${shopSide.id}`)
  assert.deepEqual(
    [body['status'], body['cancellationReason']],
    ['CANCELLED', 'REQUESTED_BY_RECEIVER_USER'],
  )
  await until(() => names(shopSide.id).length === 9)
  assert.deepEqual(names(shopSide.id, 7), ['A:CANCELLED', 'I:CANCELLED'])
  assert.equal((await call('DELETE', `/pix/automatic/authorizations/${shopSide.id}`)).status, 400)

  const customerSide = await authorize()
  await customerSide.go('approve')
  await customerSide.go('cancel')
  assert.equal(about(customerSide.id).at(-1)!.item['cancellationReason'], 'REQUESTED_BY_PAYER_USER')
  const late = { customer: CUSTOMER, billingType: 'PIX', value: 30, dueDate: plus(today(), 7) }
  const refused = await call('POST', '/payments', {
    ...late,
    pixAutomaticAuthorizationId: customerSide.id,
  })
  assert.equal(refused.status, 400)
})

test('a plan with a last day expires', async () => {
  const { id, go, authorization } = await authorize({ finishDate: plus(today(), 40) })
  await go('approve')
  await go('next')
  await go('pay')
  await go('next')
  assert.equal(names(id).at(-1), 'A:EXPIRED')
  assert.equal(authorization.status, 'EXPIRED')
})

test('a charge paid some other way, or removed, is no longer debited', async () => {
  const { id, go, authorization } = await authorize()
  await go('approve')
  await go('next')
  const [, first] = authorization.charges
  await call('POST', `/sandbox/payment/${first!.slice(6)}/confirm`)
  await until(() => names(id).length === 9)
  assert.deepEqual(names(id, 7), ['PAYMENT_CONFIRMED', 'I:CANCELLED'])
  await go('next')
  await call('DELETE', `/payments/${authorization.charges[2]!.slice(6)}`)
  await until(() => names(id).length === 14)
  assert.deepEqual(names(id, 12), ['PAYMENT_DELETED', 'I:CANCELLED'])
})

test('the bank refuses an amount that was not agreed', async () => {
  const { id, go, authorization } = await authorize()
  await go('approve')
  await call('POST', '/payments', {
    customer: CUSTOMER,
    billingType: 'PIX',
    value: 99,
    dueDate: plus(today(), 60),
    pixAutomaticAuthorizationId: id,
  })
  await until(() => names(id).length === 7)
  assert.deepEqual(names(id, 5), ['I:CREATED', 'I:REFUSED'])
  assert.equal(about(id).at(-1)!.item['refusalReason'], 'AMOUNT_MISMATCH')
  assert.match(machine.simulator.hints.at(-1)!.text, /longe demais.*2 e 10 dias úteis/)
  assert.deepEqual(machine.simulator.steps(authorization), ['next', 'cancel'])
})

test('leftovers of a float are not a different amount', async () => {
  const immediateQrCode = { expirationSeconds: 3600, originalValue: 0.1 * 3 }
  const { id, go, authorization } = await authorize({ value: 1.1 * 3, immediateQrCode })
  assert.deepEqual([authorization.resource['value'], authorization.firstAmount], [3.3, 0.3])
  await go('approve')
  const { status } = await call('POST', '/payments', {
    customer: CUSTOMER,
    billingType: 'PIX',
    value: 3.3,
    dueDate: plus(today(), 7),
    pixAutomaticAuthorizationId: id,
  })
  assert.equal(status, 200)
  assert.equal(authorization.instructions.at(-1)!.status, 'SCHEDULED')
})

test('the faults of the dial apply to every notice of a step', async () => {
  const twice = await authorize()
  await twice.go('approve', 'duplicate')
  const copies = about(twice.id).slice(1)
  assert.equal(copies.length, 6)
  assert.equal(new Set(copies.map((copy) => copy.id)).size, 3)

  const lost = await authorize()
  const missing = await lost.go('approve', 'lost')
  assert.deepEqual(
    missing.map(({ outcome }) => outcome),
    ['lost', 'lost', 'lost'],
  )
  assert.equal(names(lost.id).length, 1)
  assert.equal(lost.authorization.status, 'ACTIVE')

  const late = await authorize()
  await late.go('approve', 'late')
  assert.equal(names(late.id).length, 1)
  await until(() => names(late.id).length === 4)
  assert.deepEqual(names(late.id, 1), ['PAYMENT_CREATED', 'PAYMENT_RECEIVED', 'A:ACTIVATED'])

  const swapped = await authorize()
  await swapped.go('approve', 'disorder')
  assert.deepEqual(names(swapped.id, 1), ['A:ACTIVATED', 'PAYMENT_RECEIVED', 'PAYMENT_CREATED'])
  await swapped.go('next')
  await swapped.go('pay', 'disorder')
  assert.deepEqual(names(swapped.id, 7), ['PAYMENT_CONFIRMED', 'I:SCHEDULED'])
})

test('a slow app gets the notices of two quick steps in order', async () => {
  const slow = await app(() => new Promise((resolve) => setTimeout(resolve, 15, 200)))
  const own = await start({ port: 0, webhook: slow.url, speed: 0 })
  const { simulator } = own
  const authorization = sampleAuthorization({ amount: 20 })
  void simulator.authorize(authorization)
  void simulator.advance(authorization.key, 'approve')
  void simulator.advance(authorization.key, 'next')
  await simulator.advance(authorization.key, 'pay')
  assert.deepEqual(
    slow.received.map(({ body }) => String(body['event']).split('_').at(-1)),
    ['CREATED', 'CREATED', 'RECEIVED', 'ACTIVATED', 'CREATED', 'CREATED', 'SCHEDULED', 'CONFIRMED'],
  )
  await own.close()
  slow.close()
})

test('a forged notice changes nothing', async () => {
  const { id, go, authorization } = await authorize()
  const [lie] = await go('approve', 'forged')
  assert.equal(lie!.event, `${AUTHORIZATION}ACTIVATED`)
  assert.notEqual(
    shop.received.at(-1)!.headers['asaas-access-token'],
    machine.simulator.settings.asaasToken,
  )
  assert.equal(authorization.status, 'CREATED')
  assert.equal(authorization.charges.length, 0)
  await go('approve')
  const charges = machine.simulator.charges.size
  await go('next', 'forged')
  assert.equal(machine.simulator.charges.size, charges)
  assert.equal(authorization.instructions.length, 0)
  assert.equal((await call('GET', `/pix/automatic/authorizations/${id}`)).body['status'], 'ACTIVE')
  assert.equal(machine.simulator.notices.at(-1)!.consulted, true)
})

test('odd requests are refused, and what is missing says so', async () => {
  const odd: Json[] = [
    { frequency: 'constructor' },
    { contractId: 'x'.repeat(36) },
    { startDate: '2099-02-31' },
    { finishDate: '2001-01-01' },
    { customerId: 'cus_x' },
    { value: -1 },
    { minLimitValue: 5 },
    { description: 'x'.repeat(36) },
    { retryPolicy: 'ALWAYS' },
    { immediateQrCode: null },
    { immediateQrCode: { expirationSeconds: 1e300, originalValue: 1 } },
    { immediateQrCode: { expirationSeconds: 60 } },
  ]
  for (const extra of odd) {
    const { status } = await call('POST', '/pix/automatic/authorizations', request(extra))
    assert.equal(status, 400, JSON.stringify(extra))
  }
  const other = request({ paymentCreationMode: 'SUBSCRIPTION' })
  assert.equal((await call('POST', '/pix/automatic/authorizations', other)).status, 501)
  assert.equal((await call('GET', '/pix/automatic/nada')).status, 501)

  // The end of the calendar does not hang the simulator.
  const { go } = await authorize({ startDate: '9999-12-31' })
  await go('approve')
  await go('next')
  await go('pay')
  await go('next')
})

test('the panel creates a plan and moves it', async () => {
  const post = (path: string, body: Json = {}) =>
    fetch(`${machine.url}/_/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const { key } = (await (await post('authorizations', { amount: 49.9 })).json()) as { key: string }
  const path = `authorizations/${encodeURIComponent(key)}`
  assert.equal((await fetch(`${machine.url}/_/qr/${encodeURIComponent(key)}`)).status, 200)
  assert.equal((await post(`${path}/next`)).status, 400)
  assert.equal((await post(`${path}/approve`)).status, 202)
  assert.equal((await post(`${path}/next`)).status, 202)
  assert.equal((await post('authorizations', { amount: 0 })).status, 400)
  const state = (await (await fetch(`${machine.url}/_/state`)).json()) as {
    authorizations: { key: string; steps: string[]; leaves: Json[] }[]
  }
  const [plan] = state.authorizations
  assert.equal(plan!.key, key)
  assert.deepEqual(plan!.steps, ['pay', 'fail', 'cancel'])
  assert.deepEqual(
    plan!.leaves.map((leaf) => leaf['status']),
    ['paid', 'waiting'],
  )
})

test('counts business days without the weekends', () => {
  assert.equal(businessDays('2026-12-25', '2026-12-28'), 1)
  assert.equal(businessDays('2026-12-23', '2026-12-30'), 5)
  assert.equal(businessDays('2026-12-23', '2026-12-23'), 0)
})
