#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { parseArgs, styleText } from 'node:util'
import { check, FORGED, type CheckResult, type Verdict } from './check.ts'
import { start } from './server.ts'
import { webhookUrl, type Provider } from './types.ts'
import { VERSION } from './version.ts'

const HELP = `
  maquininha: Mercado Pago e Asaas no seu computador

  Uso
    npx maquininha                       abre o simulador e o painel
    npx maquininha prova --webhook URL   testa o seu webhook e mostra o resultado

  Opções
    -w, --webhook URL        onde o seu sistema recebe os avisos
        --webhook-asaas URL  usa outro endereço para o Asaas
    -p, --porta N            porta do simulador (padrão: 4040)
        --host H             endereço de escuta (padrão: 127.0.0.1)
        --atraso N           segundos de espera de um aviso atrasado (padrão: 10)
        --servico S          na prova: mercadopago ou asaas (padrão: os dois)
        --estrito            na prova: termina com erro se o aviso falso não for recusado
        --sem-abrir          não abre o painel no navegador
    -h, --help               mostra esta ajuda
    -v, --version            mostra a versão
`

class UsageError extends Error {}

const color = (style: 'green' | 'yellow' | 'red' | 'dim' | 'bold', text: string) =>
  styleText(style, text, { stream: process.stdout })

const MARK: Record<Verdict, string> = {
  pass: color('green', 'ok     '),
  manual: color('bold', 'confira'),
  warn: color('yellow', 'atenção'),
  fail: color('red', 'falhou '),
}

async function main(args: string[]): Promise<number> {
  const { values, positionals } = parse(args)
  if (values.help) return (console.log(HELP), 0)
  if (values.version) return (console.log(VERSION), 0)
  const [command, ...extra] = positionals
  if ((command && command !== 'prova') || extra.length) {
    throw new UsageError(`Não conheço o comando "${positionals.join(' ')}".`)
  }
  if (values.host?.trim() === '') throw new UsageError('--host precisa de um endereço.')
  const port = Math.trunc(number(values.porta, 'porta', 65535, 4040))
  const options = {
    port,
    host: values.host ?? '127.0.0.1',
    lateMs: number(values.atraso, 'atraso', 3600, 10) * 1000,
    webhook: address(values.webhook),
    asaasWebhook: address(values['webhook-asaas']),
  }
  if (command === 'prova') return exam(options, values.servico, values.estrito)

  const machine = await start({ ...options, demo: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE') throw error
    throw new UsageError(`A porta ${port} está ocupada. Escolha outra com --porta ${port + 1}.`)
  })
  const { settings } = machine.simulator
  // Before the message that says how to turn it off, so that it already works by then.
  const stopped = new Promise<void>((resolve) => {
    process.once('SIGINT', resolve)
    process.once('SIGTERM', resolve)
  })
  const own = options.webhook ?? options.asaasWebhook
  const destination = own ?? 'loja de exemplo. Troque no painel ou com --webhook URL'
  console.log(`
  ${color('bold', 'maquininha')} ligada

  Painel        ${machine.url}
  Mercado Pago  ${machine.url}/v1
  Asaas         ${machine.url}/v3
  Webhook       ${destination}

  ${color('dim', 'Segredo do webhook (Mercado Pago)')}  ${settings.mercadopagoSecret}
  ${color('dim', 'Token do webhook (Asaas)')}           ${settings.asaasToken}

  ${color('dim', 'Ctrl+C desliga.')}
`)
  if (!values['sem-abrir'] && process.stdout.isTTY && !process.env['CI']) open(machine.url)
  await stopped
  await machine.close()
  return 0
}

type ExamOptions = Required<Pick<NonNullable<Parameters<typeof start>[0]>, 'port' | 'host'>> & {
  webhook: string | undefined
  asaasWebhook: string | undefined
}

async function exam(options: ExamOptions, service?: string, strict = false): Promise<number> {
  const { webhook, asaasWebhook } = options
  if (service && service !== 'mercadopago' && service !== 'asaas') {
    throw new UsageError('--servico aceita mercadopago ou asaas.')
  }
  const targets = { mercadopago: webhook, asaas: asaasWebhook ?? webhook }
  const chosen = (service ? [service as Provider] : (['mercadopago', 'asaas'] as const)).filter(
    (provider) => targets[provider],
  )
  if (!chosen.length) {
    throw new UsageError('A prova precisa do endereço do seu webhook: --webhook URL.')
  }
  const examiner = await findExaminer(options)
  let failed = false
  try {
    for (const provider of chosen) {
      const result = await examiner.check(provider, targets[provider]!)
      console.log(`\n  ${color('bold', provider === 'asaas' ? 'Asaas' : 'Mercado Pago')}\n`)
      for (const { name, verdict: given, detail } of result.items) {
        const verdict = strict && name === FORGED && given === 'warn' ? 'fail' : given
        console.log(`  ${MARK[verdict]}  ${name.padEnd(22)}${detail}`)
        failed ||= verdict === 'fail'
      }
    }
  } finally {
    await examiner.close()
  }
  console.log()
  return failed ? 1 : 0
}

/**
 * The app under test looks charges up at the usual address, so the exam has to run there: on its
 * own simulator, or on the one that is already on.
 */
async function findExaminer({ port, host }: ExamOptions) {
  try {
    // No retries here: each answer is judged once.
    const machine = await start({ port, host, speed: 0 })
    return {
      check: (provider: Provider, webhook: string) => check(machine.simulator, provider, webhook),
      close: () => machine.close(),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
  }
  const running = `http://localhost:${port}/_/`
  const state = await fetch(`${running}state`, { signal: AbortSignal.timeout(3000) })
    .then((response) => response.json() as Promise<{ charges?: unknown }>)
    .catch(() => null)
  if (!state?.charges) {
    throw new UsageError(`A porta ${port} está ocupada por outro programa. Escolha outra: --porta.`)
  }
  return {
    check: async (provider: Provider, webhook: string) => {
      const response = await fetch(`${running}check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, webhook }),
      })
      const result = (await response.json()) as CheckResult & { message?: string }
      if (!response.ok) throw new Error(result.message)
      return result
    },
    close: () => Promise.resolve(),
  }
}

function parse(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        webhook: { type: 'string', short: 'w' },
        'webhook-asaas': { type: 'string' },
        porta: { type: 'string', short: 'p' },
        host: { type: 'string' },
        atraso: { type: 'string' },
        servico: { type: 'string' },
        estrito: { type: 'boolean' },
        'sem-abrir': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    })
  } catch (error) {
    const [, name] = /'(-[^' ]*)/.exec((error as Error).message) ?? []
    throw new UsageError(name ? `Confira a opção ${name}.` : (error as Error).message)
  }
}

function number(text: string | undefined, name: string, max: number, fallback: number): number {
  if (text === undefined) return fallback
  const value = Number(text)
  if (text.trim() && value >= 0 && value <= max) return value
  throw new UsageError(`--${name} precisa ser um número de 0 a ${max}.`)
}

function address(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  try {
    return webhookUrl(text)
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
}

function open(url: string): void {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]]
  const child = spawn(command as string, args as string[], { stdio: 'ignore', detached: true })
  child.on('error', () => undefined)
  child.unref()
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (error: unknown) => {
    console.error(`\n  ${(error as Error).message}`)
    if (error instanceof UsageError) console.error('  Veja as opções com: npx maquininha --help')
    console.error()
    process.exitCode = error instanceof UsageError ? 2 : 1
  },
)
