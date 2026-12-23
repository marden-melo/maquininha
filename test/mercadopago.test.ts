import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'
import { after, before, test } from 'node:test'
import axios from 'axios'
import { MercadoPagoConfig, Payment, PaymentRefund, WebhookSignatureValidator } from 'mercadopago'
import * as v2 from 'mercadopago-v2'
import { start, type Maquininha } from '../src/index.ts'
import { crc16 } from '../src/pix.ts'
import { app, until } from './app.ts'

const SECRET = 'segredo'
let machine: Maquininha
let shop: Awaited<ReturnType<typeof app>>
let payments: Payment
let refunds: PaymentRefund

before(async () => {
  shop = await app()
  machine = await start({ port: 0, webhook: shop.url, mercadopagoSecret: SECRET })
  process.env['MAQUININHA_URL'] = machine.url
  await import('../src/register.ts')
  const config = new MercadoPagoConfig({ accessToken: 'TEST-token' })
  payments = new Payment(config)
  refunds = new PaymentRefund(config)
})
after(async () => {
  await machine.close()
  shop.close()
})

const pix = (extra = {}) =>
  payments.create({
    body: {
      transaction_amount: 49.9,
      payment_method_id: 'pix',
      external_reference: 'pedido-1',
      payer: { email: 'ana@exemplo.com.br' },
      ...extra,
    },
  })

const validate = (item: (typeof shop.received)[number], secret = SECRET) =>
  WebhookSignatureValidator.validate({
    xSignature: item.headers['x-signature'],
    xRequestId: item.headers['x-request-id'],
    dataId: item.url.searchParams.get('data.id'),
    secret,
    toleranceSeconds: 60,
  })

test('the official library creates, pays and reads a Pix', async () => {
  const created = await pix()
  assert.equal(created.status, 'pending')
  assert.equal(created.status_detail, 'pending_waiting_transfer')
  const data = created.point_of_interaction!.transaction_data!
  const code = data.qr_code!
  assert.equal(code.slice(-4), crc16(code.slice(0, -4)))
  const png = Buffer.from(data.qr_code_base64!, 'base64')
  assert.equal(png.subarray(1, 4).toString(), 'PNG')
  const size = png.readUInt32BE(33)
  assert.ok(inflateSync(png.subarray(41, 41 + size)).length > 1000)

  await machine.simulator.act(`mercadopago:${created.id}`, 'pay')
  const paid = await payments.get({ id: created.id! })
  assert.equal(paid.status, 'approved')
  assert.equal(paid.external_reference, 'pedido-1')
})

test('notices pass the check of the official library, and forged ones do not', async () => {
  const { id } = await pix()
  const mine = () =>
    shop.received.filter((item) => item.url.searchParams.get('data.id') === `${id}`)
  await until(() => mine().length === 1)
  assert.equal(mine()[0]!.body['action'], 'payment.created')
  validate(mine()[0]!)

  const [notice] = await machine.simulator.act(`mercadopago:${id}`, 'pay', 'forged')
  assert.throws(() => validate(mine()[1]!), /SignatureMismatch/)
  assert.equal(notice!.outcome, 'warning')
  assert.equal((await payments.get({ id: id! })).status, 'pending')
})

test('the same idempotency key never creates two payments', async () => {
  const body = {
    transaction_amount: 10,
    payment_method_id: 'pix',
    payer: { email: 'ana@exemplo.com.br' },
  }
  const requestOptions = { idempotencyKey: 'uma-chave' }
  // Its own client: the library keeps the key and sends it in every later call.
  const payments = new Payment(new MercadoPagoConfig({ accessToken: 'TEST-token' }))
  const first = await payments.create({ body, requestOptions })
  const second = await payments.create({ body, requestOptions })
  assert.equal(first.id, second.id)
  assert.equal(machine.simulator.hints.length, 0)

  const third = await payments.create({ body: { ...body, transaction_amount: 25 } })
  assert.equal(third.id, first.id)
  assert.match(machine.simulator.hints[0]!.text, /"uma-chave"/)
})

test('refunds part and then the rest', async () => {
  const { id } = await pix()
  await assert.rejects(refunds.total({ payment_id: id! }), { status: 400 })
  await machine.simulator.act(`mercadopago:${id}`, 'pay')
  await refunds.create({ payment_id: id!, body: { amount: 9.9 } })
  const partial = await payments.get({ id: id! })
  assert.equal(partial.status, 'approved')
  assert.equal(partial.status_detail, 'partially_refunded')
  await refunds.total({ payment_id: id! })
  const total = await payments.get({ id: id! })
  assert.equal(total.status, 'refunded')
  assert.equal(total.transaction_amount_refunded, 49.9)
})

test('cancels, searches and reports errors like the API', async () => {
  const { id } = await pix({ external_reference: 'cancelar' })
  assert.equal((await payments.cancel({ id: id! })).status, 'cancelled')
  const found = await payments.search({ options: { external_reference: 'cancelar' } })
  assert.equal(found.results!.length, 1)
  await assert.rejects(payments.get({ id: 1 }), { status: 404 })
  await assert.rejects(pix({ transaction_amount: -1 }), { status: 400 })
  await assert.rejects(pix({ notification_url: 'nada' }), { status: 400 })
})

test('the name on the test card decides the result', async () => {
  const token = async (name: string) => {
    const response = await fetch('https://api.mercadopago.com/v1/card_tokens?public_key=TEST', {
      method: 'POST',
      body: JSON.stringify({ card_number: '5480832801033311', cardholder: { name } }),
    })
    return ((await response.json()) as { id: string }).id
  }
  const pay = async (name: string) =>
    pix({ payment_method_id: 'master', token: await token(name), installments: 1 })
  assert.equal((await pay('APRO')).status, 'approved')
  assert.equal((await pay('LOCK')).status, 'rejected')
  const refused = await pay('FUND')
  assert.equal(refused.status, 'rejected')
  assert.equal(refused.status_detail, 'cc_rejected_insufficient_amount')
})

test('notification_url wins over the default webhook', async () => {
  const other = await app()
  const { id } = await pix({ notification_url: other.url })
  await until(() => other.received.length === 1)
  assert.equal(other.received[0]!.url.searchParams.get('data.id'), String(id))
  other.close()
})

test('axios and the previous version of the library also reach the simulator', async () => {
  const old = new v2.Payment(new v2.MercadoPagoConfig({ accessToken: 'TEST-token' }))
  const { id } = await old.create({
    body: { transaction_amount: 5, payment_method_id: 'pix', payer: { email: 'ana@exemplo.com' } },
  })
  const url = `https://api.mercadopago.com/v1/payments/${id}`
  const { data } = await axios.get(url, { headers: { Authorization: 'Bearer x' } })
  assert.equal(data.transaction_amount, 5)
  const posted = await axios.post(
    'https://api.asaas.com/v3/customers',
    { name: 'Ana', cpfCnpj: '12345678909' },
    { headers: { access_token: 'x' } },
  )
  assert.match(posted.data.id, /^cus_/)
})

test('fetch keeps the errors of the app', async () => {
  const signal = AbortSignal.abort()
  await assert.rejects(fetch('https://api.mercadopago.com/v1/payments/1', { signal }), {
    name: 'AbortError',
  })
  await assert.rejects(fetch('/relativo'), TypeError)
})

test('odd values are refused instead of breaking the simulator', async () => {
  const send = (body: string) =>
    fetch(`${machine.url}/v1/payments`, {
      method: 'POST',
      headers: { authorization: 'Bearer x', 'x-idempotency-key': crypto.randomUUID() },
      body,
    })
  const base = '"payment_method_id":"pix","payer":{"email":"a@b.c"}'
  for (const amount of ['1e999', 'null', '"10"', '[]', '-1', '0']) {
    assert.equal((await send(`{"transaction_amount":${amount},${base}}`)).status, 400, amount)
  }
  assert.equal((await send('[1]')).status, 400)
  assert.equal((await send('{')).status, 400)
  assert.equal((await send(`{"transaction_amount":1,"capture":false,${base}}`)).status, 501)
  assert.equal(
    (await send(`{"transaction_amount":1,"description":{"toString":1},${base}}`)).status,
    201,
  )
})
