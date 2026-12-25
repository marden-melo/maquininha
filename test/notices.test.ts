import assert from 'node:assert/strict'
import { request } from 'node:http'
import { test } from 'node:test'
import { check, start, type StartOptions } from '../src/index.ts'
import { sample } from '../src/server.ts'
import { app, until } from './app.ts'

async function setup(
  answer: Parameters<typeof app>[0],
  options: StartOptions = {},
  provider = 'mercadopago',
) {
  const shop = await app(answer)
  const machine = await start({ port: 0, webhook: shop.url, speed: 0, ...options })
  const { simulator } = machine
  const charge = sample(simulator, { provider })
  await simulator.add(charge)
  return { shop, machine, simulator, charge, close: () => (shop.close(), machine.close()) }
}

test('a lost notice never leaves, and a late one waits', async () => {
  const { shop, simulator, charge, close } = await setup(() => 200, { lateMs: 200 })
  const [lost] = await simulator.act(charge.key, 'pay', 'lost')
  assert.equal(lost!.outcome, 'lost')
  const other = sample(simulator, {})
  await simulator.add(other)
  const before = shop.received.length
  const [late] = await simulator.act(other.key, 'pay', 'late')
  assert.equal(late!.outcome, 'scheduled')
  assert.equal(shop.received.length, before)
  await until(() => shop.received.length === before + 1)
  await close()
})

test('a failed notice is tried again, a refused forged one is not', async () => {
  let status = 500
  const { shop, simulator, charge, close } = await setup(() => status, { speed: 60_000 })
  await until(() => shop.received.length === 3)
  assert.deepEqual(
    simulator.notices.map((notice) => notice.attempt),
    [1, 2, 3],
  )
  status = 401
  const [forged] = await simulator.act(charge.key, 'pay', 'forged')
  assert.equal(forged!.outcome, 'accepted')
  assert.equal(charge.status, 'waiting')
  await close()
})

test('says when Asaas would stop the queue, after 15 failures in a row', async () => {
  let status = 500
  const { shop, simulator, close } = await setup(() => status, {}, 'asaas')
  const fail = async (times: number) => {
    for (let i = 0; i < times; i++) await simulator.add(sample(simulator, { provider: 'asaas' }))
  }
  await fail(13)
  status = 200
  await fail(1)
  status = 500
  await fail(14)
  const hints = () => simulator.hints.map(({ text }) => text)
  assert.equal(hints().length, 0)
  await fail(5)
  assert.equal(hints().length, 1)
  assert.match(hints()[0]!, /15 avisos seguidos/)
  assert.equal(shop.received.length, 34)
  await close()
})

test('explains slow, unreachable and wrong answers', async () => {
  const slow = await setup(() => new Promise((resolve) => setTimeout(resolve, 2000, 200)), {
    timeoutMs: 100,
  })
  assert.match(slow.simulator.notices[0]!.note, /não respondeu em 0,1 s/)
  await slow.close()

  const down = await setup(() => 200, { webhook: 'http://127.0.0.1:9/' })
  assert.match(down.simulator.notices[0]!.note, /Ele está rodando/)
  await down.close()

  const asaas = await setup(() => 204, {}, 'asaas')
  assert.equal(asaas.simulator.notices[0]!.outcome, 'warning')
  assert.match(asaas.simulator.notices[0]!.note, /responda 200/)
  await asaas.close()

  const redirect = await setup(() => 302)
  assert.equal(redirect.simulator.notices[0]!.outcome, 'failed')
  await redirect.close()
})

test('knows when the app asked about the charge', async () => {
  const { machine, simulator, charge, close } = await setup(() => 200)
  await simulator.act(charge.key, 'pay')
  assert.equal(simulator.notices[1]!.consulted, false)
  await fetch(`${machine.url}/v1/payments/${charge.id}`, { headers: { authorization: 'Bearer x' } })
  assert.equal(simulator.notices[1]!.consulted, true)
  await close()
})

test('a charge changes only once', async () => {
  const { simulator, charge, close } = await setup(() => 200)
  await simulator.act(charge.key, 'pay')
  await assert.rejects(simulator.act(charge.key, 'refuse'), /está paga/)
  await assert.rejects(simulator.act('nada', 'pay'), /não encontrada/)
  await close()
})

test('the exam tells a careful app from a careless one', async () => {
  const careless = await setup(() => 200)
  const result = await check(careless.simulator, 'mercadopago')
  assert.equal(result.verdict, 'warn')
  assert.equal(result.items.find((item) => item.name === 'Aviso falso')!.verdict, 'warn')
  await careless.close()

  const token = 'token-certo-0123456789-0123456789'
  const careful = await setup(
    ({ headers }) => (headers['asaas-access-token'] === token ? 200 : 401),
    { asaasToken: token },
  )
  assert.equal((await check(careful.simulator, 'asaas')).verdict, 'pass')
  await careful.close()
})

test('the panel answers only to itself', async () => {
  const { machine, close } = await setup(() => 200)
  const post = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const call = request(`${machine.url}/_/reset`, { method: 'POST', headers }, (response) => {
        response.resume()
        resolve(response.statusCode!)
      })
      call.on('error', reject)
      call.end('{}')
    })
  const type = { 'content-type': 'application/json' }
  assert.equal(await post({ ...type, origin: 'https://site-mau.com' }), 403)
  assert.equal(await post({ ...type, host: 'site-mau.com' }), 403)
  assert.equal(await post({ 'content-type': 'text/plain' }), 415)
  assert.equal(await post({ ...type, origin: machine.url }), 200)
  await close()
})

test('without a webhook, the example shop accepts real notices and refuses forged ones', async () => {
  const machine = await start({ port: 0, demo: true, speed: 0 })
  for (const provider of ['mercadopago', 'asaas']) {
    const charge = sample(machine.simulator, { provider })
    const [created] = await machine.simulator.add(charge)
    assert.equal(created!.status, 200)
    const [forged] = await machine.simulator.act(charge.key, 'pay', 'forged')
    assert.equal(forged!.status, 401)
    assert.equal(forged!.outcome, 'accepted')
  }
  await machine.close()
})

test('sends again to the corrected address', async () => {
  const { shop, simulator, close } = await setup(() => 200, { webhook: 'http://127.0.0.1:9/' })
  assert.equal(simulator.notices[0]!.outcome, 'failed')
  simulator.settings.webhook = shop.url
  const again = await simulator.resend(simulator.notices[0]!.id)
  assert.equal(again.outcome, 'accepted')
  await close()
})

test('refunds only what is left, and an overdue Asaas charge can still be paid', async () => {
  const { simulator, charge, close } = await setup(() => 200)
  await simulator.act(charge.key, 'pay')
  simulator.change(charge, 'refunded', 9.9)
  await simulator.act(charge.key, 'refund')
  assert.equal(charge.refunded, charge.amount)

  const late = sample(simulator, { provider: 'asaas' })
  await simulator.add(late)
  await assert.rejects(simulator.act(late.key, 'refuse'), /aguardando/)
  await simulator.act(late.key, 'expire')
  assert.equal(late.resource['status'], 'OVERDUE')
  await simulator.act(late.key, 'pay')
  assert.equal(late.resource['status'], 'RECEIVED')
  await close()
})

test('a forged notice stays forged when sent again, and a crash is not a refusal', async () => {
  let status = 401
  const { simulator, charge, close } = await setup(() => status)
  const [forged] = await simulator.act(charge.key, 'pay', 'forged')
  assert.equal((await simulator.resend(forged!.id)).outcome, 'accepted')
  status = 200
  assert.equal((await simulator.resend(forged!.id)).outcome, 'warning')
  status = 500
  assert.equal((await simulator.resend(forged!.id)).outcome, 'warning')
  await close()
})

test('nothing leaves after a reset or after turning off', async () => {
  const { shop, simulator, charge, close } = await setup(
    () => new Promise((resolve) => setTimeout(resolve, 80, 500)),
    { speed: 60_000 },
  )
  const pending = simulator.act(charge.key, 'pay', 'disorder')
  await until(() => shop.received.length > 0)
  simulator.reset()
  await pending
  const { length } = shop.received
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(shop.received.length, length)
  assert.equal(simulator.notices.length, 0)
  await close()
})

test('refuses addresses that could never receive a notice', async () => {
  for (const webhook of ['ftp://loja/a', '3000', 'http://ana:senha@loja.com', 'http://']) {
    await assert.rejects(start({ port: 0, webhook }), /endereço/, webhook)
  }
  const machine = await start({ port: 0, webhook: 'HTTP://localhost:3000/w' })
  assert.equal(machine.simulator.settings.webhook, 'http://localhost:3000/w')
  await machine.close()
})

test('a website cannot reach the simulator through a domain of its own', async () => {
  for (const host of ['127.0.0.1', '0.0.0.0']) {
    const machine = await start({ port: 0, host })
    const ask = (name: string, path: string) =>
      new Promise<number>((resolve, reject) => {
        const options = { headers: { host: name, authorization: 'Bearer x' } }
        request(new URL(path, machine.url), options, (response) => {
          response.resume()
          resolve(response.statusCode!)
        })
          .on('error', reject)
          .end()
      })
    for (const path of ['/v1/payments/search', '/_/state', '/']) {
      assert.equal(await ask('site-mau.com', path), 403)
      assert.equal(await ask('maquininha:4040', path), 200)
      assert.equal(await ask('192.168.0.10:4040', path), 200)
    }
    await machine.close()
  }
})
