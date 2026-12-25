import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { start } from '../src/index.ts'
import { app, until } from './app.ts'

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

function run(...args: string[]) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, CI: '1' } })
  const result = { child, out: '', code: undefined as number | null | undefined }
  child.stdout.on('data', (chunk: Buffer) => (result.out += chunk.toString()))
  child.stderr.on('data', (chunk: Buffer) => (result.out += chunk.toString()))
  const done = once(child, 'close').then(([code]) => {
    result.code = code as number | null
    return result
  })
  return { ...result, result, done }
}

test('turns on, shows the addresses and turns off', async () => {
  const { child, result, done } = run('--porta', '0', '--webhook', 'localhost:3000/aviso')
  await until(() => result.out.includes('Ctrl+C') || result.code !== undefined)
  assert.match(result.out, /Painel +http:\/\/localhost:\d+/)
  assert.match(result.out, /http:\/\/localhost:3000\/aviso/)
  child.kill('SIGTERM')
  // On Windows a program cannot ask another one to finish: kill() ends it at once, with no code.
  assert.equal((await done).code, process.platform === 'win32' ? null : 0)
})

test('the exam fails when the webhook fails', async () => {
  const good = await app()
  const passed = await run('prova', '-w', good.url, '--porta', '0').done
  assert.equal(passed.code, 0, passed.out)
  assert.match(passed.out, /Mercado Pago[\s\S]*Aviso falso[\s\S]*Asaas/)
  good.close()

  const bad = await app(() => 500)
  const failed = await run('prova', '-w', bad.url, '--servico', 'asaas', '--porta', '0').done
  assert.equal(failed.code, 1)
  assert.doesNotMatch(failed.out, /Mercado Pago/)
  bad.close()
})

test('the strict exam fails when a forged notice is not refused', async () => {
  const exam = (url: string, ...args: string[]) =>
    run('prova', '-w', url, '--servico', 'asaas', '--porta', '0', ...args).done
  const careless = await app()
  const [usual, strict] = await Promise.all([exam(careless.url), exam(careless.url, '--estrito')])
  assert.equal(usual.code, 0, usual.out)
  assert.match(usual.out, /atenção +Aviso falso/)
  assert.equal(strict.code, 1, strict.out)
  assert.match(strict.out, /falhou +Aviso falso +Seu sistema respondeu 200 a um aviso falso/)
  careless.close()

  const real = 'maquininha-token-de-teste-0a1b2c3d4e'
  const careful = await app(({ headers }) => (headers['asaas-access-token'] === real ? 200 : 401))
  const refused = await exam(careful.url, '--estrito')
  assert.equal(refused.code, 0, refused.out)
  careful.close()
})

test('explains wrong usage', async () => {
  const cases: [string[], RegExp][] = [
    [['--portaa', '1'], /--portaa/],
    [['--porta', 'abc'], /número de 0 a 65535/],
    [['prova'], /--webhook URL/],
    [['prova', '-w', 'x', '--servico', 'stripe'], /mercadopago ou asaas/],
    [['liga'], /Não conheço o comando "liga"/],
    [['-w', 'http://'], /não é um endereço/],
    [['--host', ''], /--host precisa/],
    [['prova', '--webhook-asaas', 'x', '--servico', 'mercadopago'], /--webhook URL/],
  ]
  const results = await Promise.all(cases.map(([args]) => run(...args).done))
  results.forEach(({ code, out }, index) => {
    assert.equal(code, 2, out)
    assert.match(out, cases[index]![1])
  })
})

test('the exam uses the simulator that is already on, where the app looks charges up', async () => {
  const machine = await start({ port: 0 })
  const found: number[] = []
  const shop = await app(async ({ url }) => {
    const id = url.searchParams.get('data.id')
    const headers = { authorization: 'Bearer x' }
    const response = await fetch(`${machine.url}/v1/payments/${id}`, { headers })
    found.push(response.status)
    return response.ok ? 200 : 500
  })
  const args = ['prova', '-w', shop.url, '--servico', 'mercadopago']
  const { code, out } = await run(...args, '--porta', new URL(machine.url).port).done
  assert.equal(code, 0, out)
  assert.deepEqual([...new Set(found)], [200])
  shop.close()
  await machine.close()
})
