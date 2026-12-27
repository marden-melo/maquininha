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

test('a customer has a CPF or a CNPJ, with or without letters', async () => {
  for (const [cpfCnpj, saved, personType] of [
    ['12ABC34501DE35', '12ABC34501DE35', 'JURIDICA'],
    ['12.ABC.345/01DE-35', '12ABC34501DE35', 'JURIDICA'],
    ['11.222.333/0001-81', '11222333000181', 'JURIDICA'],
    ['11222333000181', '11222333000181', 'JURIDICA'],
    ['123.456.789-09', '12345678909', 'FISICA'],
    ['12345678909', '12345678909', 'FISICA'],
  ]) {
    const { status, body } = await call('POST', '/customers', { name: 'Empresa Teste', cpfCnpj })
    assert.deepEqual(
      [status, body['cpfCnpj'], body['personType']],
      [200, saved, personType],
      cpfCnpj,
    )
  }
  // Too short, too long, letters in a CPF and letters as check digits.
  for (const cpfCnpj of ['12ABC34501DE3', '12ABC34501DE355', '123ABC78909', '12ABC34501DEAB']) {
    const { status, body } = await call('POST', '/customers', { name: 'Empresa Teste', cpfCnpj })
    assert.equal(status, 400, cpfCnpj)
    assert.equal(
      (body['errors'] as unknown as { code: string }[])[0]!.code,
      'invalid_cpfCnpj',
      cpfCnpj,
    )
  }
})

test('updating a customer checks the document as creating one does', async () => {
  const { body } = await call('POST', '/customers', { name: 'Ana', cpfCnpj: '12345678909' })
  const path = `/customers/${body['id']}`

  const renamed = await call('PUT', path, { name: 'Ana Souza' })
  assert.deepEqual([renamed.status, renamed.body['cpfCnpj']], [200, '12345678909'])

  assert.equal((await call('PUT', path, { name: 'Outra', cpfCnpj: 'x' })).status, 400)
  assert.equal((await call('GET', path)).body['name'], 'Ana Souza')

  const company = await call('PUT', path, { cpfCnpj: '12.ABC.345/01DE-35' })
  assert.deepEqual(
    [company.status, company.body['cpfCnpj'], company.body['personType']],
    [200, '12ABC34501DE35', 'JURIDICA'],
  )
})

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

test('a boleto is confirmed and then received, so an app that releases on both does it twice', async () => {
  const { id } = await charge('BOLETO')
  await call('POST', `/sandbox/payment/${id}/confirm`)
  await until(() => events(id).length === 3)
  assert.deepEqual(
    events(id).map(({ event, payment }) => [event, payment.status]),
    [
      ['PAYMENT_CREATED', 'PENDING'],
      ['PAYMENT_CONFIRMED', 'CONFIRMED'],
      ['PAYMENT_RECEIVED', 'RECEIVED'],
    ],
  )
  await call('POST', `/payments/${id}/refund`, { value: 1 })
  await until(() => events(id).length === 4)
  assert.equal(events(id)[3]!.event, 'PAYMENT_PARTIALLY_REFUNDED')

  const panel = await charge('BOLETO')
  await machine.simulator.act(`asaas:${panel.id}`, 'pay')
  assert.deepEqual(
    events(panel.id).map(({ event }) => event),
    ['PAYMENT_CREATED', 'PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'],
  )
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

test('an amount with leftovers of a float is refunded in full', async () => {
  const { id } = await charge('PIX', { value: 1.1 * 3 })
  assert.equal((await call('GET', `/payments/${id}`)).body['value'], 3.3)
  await call('POST', `/sandbox/payment/${id}/confirm`)
  assert.equal((await call('POST', `/payments/${id}/refund`, { value: 0.001 })).status, 400)
  const { body } = await call('POST', `/payments/${id}/refund`, { value: 1.1 * 3 })
  assert.equal(body['status'], 'REFUNDED')
  await until(() => events(id).length === 3)
  assert.equal(events(id)[2]!.event, 'PAYMENT_REFUNDED')
})

test('cash is received at once, whatever the charge was going to be paid with', async () => {
  for (const billingType of ['CREDIT_CARD', 'PIX', 'BOLETO']) {
    const { id } = await charge(billingType)
    const { body } = await call('POST', `/payments/${id}/receiveInCash`, { value: 30 })
    assert.deepEqual(
      [body['status'], body['billingType'], body['pixTransaction']],
      ['RECEIVED_IN_CASH', 'RECEIVED_IN_CASH', null],
    )
    await until(() => events(id).length === 2)
    assert.equal(events(id)[1]!.event, 'PAYMENT_RECEIVED', billingType)
  }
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
