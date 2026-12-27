import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect as http2 } from 'node:http2'
import { createRequire } from 'node:module'
import { createServer, type AddressInfo, type LookupFunction } from 'node:net'
import { inflateSync } from 'node:zlib'
import { after, before, test } from 'node:test'
import axios from 'axios'
import { MercadoPagoConfig, Payment, PaymentRefund, WebhookSignatureValidator } from 'mercadopago'
import * as v2 from 'mercadopago-v2'
import * as undici from 'undici'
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

test('an amount with leftovers of a float is refunded in full', async () => {
  // 1.1 * 3 is 3.3000000000000003, and 1.005 is stored as a little less than that.
  for (const [given, saved] of [
    [1.1 * 3, 3.3],
    [10.004, 10],
    [1.005, 1.01],
  ] as const) {
    const created = await pix({ transaction_amount: given })
    const id = created.id!
    assert.equal(created.transaction_amount, saved)
    const code = created.point_of_interaction!.transaction_data!.qr_code!
    assert.ok(code.includes(`5303986540${saved.toFixed(2).length}${saved.toFixed(2)}5802BR`), code)
    await machine.simulator.act(`mercadopago:${id}`, 'pay')
    await refunds.total({ payment_id: id })
    const { status, transaction_amount_refunded } = await payments.get({ id })
    assert.deepEqual([status, transaction_amount_refunded], ['refunded', saved])
  }
})

test('says when an amount has more decimal places than the service takes', async () => {
  const about = (id?: number) =>
    machine.simulator.hints.filter(({ charge }) => charge === `mercadopago:${id}`)
  const { id } = await pix({ transaction_amount: 1.1 * 3 })
  assert.match(about(id)[0]!.text, /3\.3000000000000003.*duas casas/)
  assert.equal(about((await pix({ transaction_amount: 3.3 })).id).length, 0)
})

test('less than a cent is not an amount', async () => {
  await assert.rejects(pix({ transaction_amount: 0.004 }), { status: 400 })
  const { id } = await pix()
  await machine.simulator.act(`mercadopago:${id}`, 'pay')
  await assert.rejects(refunds.create({ payment_id: id!, body: { amount: 0.001 } }), {
    status: 400,
  })
  assert.deepEqual((await payments.get({ id: id! })).refunds, [])
})

test('half a cent in an installment is rounded up', async () => {
  const card = { payment_method_id: 'master', token: 'x', installments: 2 }
  const { transaction_details } = await pix({ ...card, transaction_amount: 2.01 })
  assert.equal(transaction_details!.installment_amount, 1.01)
})

test('cancels, searches and reports errors like the API', async () => {
  const { id } = await pix({ external_reference: 'cancelar' })
  assert.equal((await payments.cancel({ id: id! })).status, 'cancelled')
  const found = await payments.search({ options: { external_reference: 'cancelar' } })
  assert.equal(found.results!.length, 1)
  const { results } = await payments.search({ options: { limit: 2 } })
  assert.equal(results!.length, 2)
  const odd = await payments.search({ options: { limit: -1, offset: -1 } })
  assert.deepEqual([odd.paging!.limit, odd.paging!.offset], [1, 0])
  assert.deepEqual(odd.results, results!.slice(0, 1))
  await assert.rejects(payments.get({ id: 1 }), { status: 404 })
  await assert.rejects(pix({ transaction_amount: -1 }), { status: 400 })
  await assert.rejects(pix({ notification_url: 'nada' }), { status: 400 })
})

test('a Pix that nobody pays expires on its date, and can not be paid any more', async () => {
  const soon = () => ({ date_of_expiration: new Date(Date.now() + 2000).toISOString() })
  const { id: other } = await pix(soon())
  await machine.simulator.act(`mercadopago:${other}`, 'pay')
  const { id, status } = await pix(soon())
  assert.equal(status, 'pending')
  const { id: later } = await pix()
  const mine = () =>
    shop.received.filter((item) => item.url.searchParams.get('data.id') === `${id}`)
  await until(() => mine().length === 2, 20_000)
  const expired = await payments.get({ id: id! })
  assert.deepEqual([expired.status, expired.status_detail], ['cancelled', 'expired'])
  await assert.rejects(machine.simulator.act(`mercadopago:${id}`, 'pay'), /vencida/)
  assert.equal((await payments.get({ id: other! })).status, 'approved')
  assert.equal((await payments.get({ id: later! })).status, 'pending')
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
  await assert.rejects(fetch('https://api.mercadopago.com/v1/payments', { body: '{}' }), TypeError)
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

test('what opens its own connections is stopped before it leaves', async (t) => {
  let left = 0
  const provider = createServer((socket) => {
    left++
    socket.on('error', () => undefined).destroy()
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  t.after(() => provider.close())
  const { port } = provider.address() as AddressInfo
  // Every name is this computer, so that nothing leaves it even without the block.
  const lookup: LookupFunction = (_name, options, done) =>
    options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)
  const connect = { lookup }
  const path = { path: '/v1/payments', method: 'GET' } as const
  const common = createRequire(import.meta.url)('undici') as typeof undici
  const calls = (origin: string): Record<string, () => Promise<unknown>> => ({
    request: () => undici.request(origin, { dispatcher: new undici.Agent({ connect }) }),
    fetch: () => undici.fetch(origin, { dispatcher: new undici.Agent({ connect }) }),
    stream: () =>
      undici.stream(origin, { dispatcher: new undici.Agent({ connect }), method: 'GET' }, () =>
        assert.fail(),
      ),
    pool: () => new undici.Pool(origin, { connect }).request(path),
    client: () => new undici.Client(origin, { connect }).request(path),
    http2: () => {
      const session = http2(origin, { lookup }).on('error', () => undefined)
      return once(session.request({ ':path': '/' }), 'response')
    },
    commonjs: () => common.request(origin, { dispatcher: new common.Agent({ connect }) }),
  })
  for (const origin of [
    'https://api.mercadopago.com',
    'https://API.asaas.com',
    'http://api.asaas.com',
  ]) {
    for (const [name, call] of Object.entries(calls(`${origin}:${port}`))) {
      const error = await call().then(
        () => assert.fail(name),
        (reason: Error) => (reason.cause as Error | undefined) ?? reason,
      )
      assert.match(error.message, /barrou uma chamada para api\./i, `${name} ${origin}`)
    }
  }
  assert.equal(left, 0)
  await assert.rejects(calls(`http://example.test:${port}`)['request']!())
  assert.equal(left, 1)
})

test('asks for what a card and a boleto need in the real service', async () => {
  await assert.rejects(pix({ payment_method_id: 'master', token: 'x' }), /installments/)
  const address = {
    zip_code: '01310100',
    street_name: 'Avenida Paulista',
    street_number: '1',
    neighborhood: 'Bela Vista',
    city: 'São Paulo',
    federal_unit: 'SP',
  }
  const hints = (id: unknown) =>
    machine.simulator.hints.filter(({ charge }) => charge === `mercadopago:${String(id)}`)
  const boleto = (extra: object) =>
    pix({ payment_method_id: 'bolbradesco', payer: { email: 'ana@exemplo.com.br', ...extra } })
  assert.deepEqual(hints((await boleto({ address })).id), [])
  const [hint] = hints((await boleto({ address: { ...address, city: '' } })).id)
  assert.match(hint!.text, /payer\.address com city\./)
})

test('a Node.js process that the app opens is diverted too', () => {
  const code = `
    const { spawnSync } = require('node:child_process')
    const child = 'fetch("https://api.mercadopago.com/v1/payments/1").then((r) => console.log(r.status))'
    process.stdout.write(spawnSync(process.execPath, ['-e', child]).stdout)`
  const register = new URL('../src/register.ts', import.meta.url).href
  const app = spawn(process.execPath, ['--import', register, '-e', code], {
    env: { ...process.env, NODE_OPTIONS: '', MAQUININHA_URL: machine.url },
  })
  return new Promise<void>((resolve, reject) => {
    let out = ''
    app.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()))
    app.on('close', () => {
      try {
        // The simulator asks for the access token.
        assert.equal(out.trim(), '401')
        resolve()
      } catch (error) {
        reject(error as Error)
      }
    })
  })
})
