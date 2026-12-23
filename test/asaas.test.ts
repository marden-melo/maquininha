import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { start, type Maquininha } from '../src/index.ts'
import { app, until } from './app.ts'

let machine: Maquininha
let shop: Awaited<ReturnType<typeof app>>
let customer = ''
type Json = Record<string, never>

before(async () => {
  shop = await app()
  machine = await start({ port: 0, webhook: shop.url })
  customer = (await call('POST', '/customers', { name: 'Ana', cpfCnpj: '123.456.789-09' })).body[
    'id'
  ]!
})
after(async () => {
  await machine.close()
  shop.close()
})

async function call(method: string, path: string, body?: unknown, token = 'chave') {
  const response = await fetch(`${machine.url}/v3${path}`, {
    method,
    headers: { access_token: token, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: response.status, body: (await response.json()) as Json }
}

const charge = async (billingType = 'PIX', extra = {}) =>
  (
    await call('POST', '/payments', {
      customer,
      billingType,
      value: 30,
      dueDate: '2099-01-10',
      ...extra,
    })
  ).body as unknown as { id: string; status: string; creditCard: { creditCardNumber: string } }

const events = (id: string) =>
  shop.received
    .map(
      (item) => item.body as { id: string; event: string; payment: { id: string; status: string } },
    )
    .filter((body) => body.payment.id === id)

test('a Pix goes from created to received', async () => {
  const { id, status } = await charge()
  assert.equal(status, 'PENDING')
  const qr = await call('GET', `/payments/${id}/pixQrCode`)
  assert.match(qr.body['payload']!, /^000201.*maquininha\.invalid.*6304[0-9A-F]{4}$/)

  await call('POST', `/sandbox/payment/${id}/confirm`)
  await until(() => events(id).length === 2)
  assert.deepEqual(
    events(id).map(({ event }) => event),
    ['PAYMENT_CREATED', 'PAYMENT_RECEIVED'],
  )
  assert.equal(events(id)[1]!.payment.status, 'RECEIVED')
  assert.equal(
    shop.received.at(-1)!.headers['asaas-access-token'],
    machine.simulator.settings.asaasToken,
  )
  assert.equal((await call('GET', `/payments/${id}`)).body['status'], 'RECEIVED')
})

test('a duplicate notice repeats the same event id', async () => {
  const { id } = await charge()
  await machine.simulator.act(`asaas:${id}`, 'pay', 'duplicate')
  const ids = events(id).filter(({ event }) => event === 'PAYMENT_RECEIVED')
  assert.equal(ids.length, 2)
  assert.equal(ids[0]!.id, ids[1]!.id)
})

test('out of order, the old notice arrives last and still says pending', async () => {
  const { id } = await charge()
  await until(() => events(id).length === 1)
  await machine.simulator.act(`asaas:${id}`, 'pay', 'disorder')
  assert.deepEqual(
    events(id)
      .slice(1)
      .map(({ event, payment }) => [event, payment.status]),
    [
      ['PAYMENT_RECEIVED', 'RECEIVED'],
      ['PAYMENT_CREATED', 'PENDING'],
    ],
  )
})

test('a card is confirmed at once and only its last digits are kept', async () => {
  const created = await charge('CREDIT_CARD', { creditCard: { number: '4444 4444 4444 1234' } })
  assert.equal(created.status, 'CONFIRMED')
  assert.equal(created.creditCard.creditCardNumber, '1234')
  assert.doesNotMatch(JSON.stringify([...machine.simulator.charges.values()]), /44444444/)
  await until(() => events(created.id).length === 2)
  assert.deepEqual(
    events(created.id).map(({ event, payment }) => [event, payment.status]),
    [
      ['PAYMENT_CREATED', 'PENDING'],
      ['PAYMENT_CONFIRMED', 'CONFIRMED'],
    ],
  )
})

test('refunds, deletes, lists and refuses like the API', async () => {
  const { id } = await charge()
  assert.equal((await call('POST', `/payments/${id}/refund`)).status, 400)
  assert.equal((await call('DELETE', `/payments/${id}`)).body['deleted'], true)
  const page = await call('GET', '/payments?limit=1')
  assert.equal(page.body['hasMore'], true)
  assert.equal((page.body['data'] as unknown as unknown[]).length, 1)
  assert.equal((await call('GET', '/payments/pay_nada')).status, 404)
  assert.equal((await call('GET', '/payments', undefined, '')).status, 401)
  const wrong = await call('POST', '/payments', { customer: 'cus_x', billingType: 'PIX' })
  assert.equal((wrong.body['errors'] as unknown as { code: string }[])[0]!.code, 'invalid_customer')
  const odd = { customer, value: 1, billingType: 'PIX', dueDate: '2099-01-10' }
  for (const [field, value] of Object.entries({
    billingType: 'constructor',
    dueDate: '2099-02-31',
  })) {
    assert.equal((await call('POST', '/payments', { ...odd, [field]: value })).status, 400)
  }
  assert.equal((await call('POST', '/payments', { ...odd, installmentCount: 3 })).status, 501)
  assert.equal((await call('GET', '/subscriptions')).status, 501)
})
