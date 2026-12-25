import { sample } from './server.ts'
import { seconds, type Simulator } from './simulator.ts'
import type { Notice, Provider } from './types.ts'

/** `manual`: the app answered, but only its owner can tell if it did the right thing. */
export type Verdict = 'pass' | 'manual' | 'warn' | 'fail'

export interface CheckItem {
  name: string
  verdict: Verdict
  detail: string
}

export interface CheckResult {
  provider: Provider
  verdict: Verdict
  items: CheckItem[]
}

const SLOW = 5_000
export const FORGED = 'Aviso falso'

/** Sends the notices that usually break an integration and reports how the app answered. */
export async function check(
  simulator: Simulator,
  provider: Provider,
  webhook = '',
): Promise<CheckResult> {
  if (!simulator.webhookFor({ provider, webhook })) {
    throw new Error('Informe o endereço do seu webhook antes de fazer a prova.')
  }
  const fresh = async () => {
    const charge = sample(simulator, { provider, amount: 1, description: 'Prova do webhook' })
    charge.webhook = webhook
    const created = await simulator.add(charge)
    return { key: charge.key, created }
  }
  const items: CheckItem[] = []
  const add = (name: string, verdict: Verdict, detail: string) =>
    items.push({ name, verdict, detail })

  const first = await fresh()
  const [paid] = await simulator.act(first.key, 'pay')
  add('Pagamento aprovado', grade(paid!), paid!.note || `Respondeu ${paid!.status}.`)
  if (paid!.status === 0) return { provider, verdict: 'fail', items }

  const slowest = Math.max(...first.created.map((notice) => notice.ms), paid!.ms)
  add(
    'Tempo de resposta',
    slowest > SLOW ? 'warn' : 'pass',
    slowest > SLOW
      ? `Levou ${seconds(slowest)}. Responda primeiro e processe depois.`
      : `O aviso mais lento levou ${slowest} ms.`,
  )

  const forged = await fresh()
  const [lie] = await simulator.act(forged.key, 'pay', 'forged')
  add(FORGED, lie!.outcome === 'accepted' ? 'pass' : grade(lie!), lie!.note)

  const twice = await simulator.act((await fresh()).key, 'pay', 'duplicate')
  const worst = twice.find((notice) => grade(notice) !== 'pass')
  add(
    'Aviso repetido',
    worst ? grade(worst) : 'manual',
    worst?.note ?? 'Respondeu aos dois. O pedido tem de ter sido liberado uma vez só.',
  )

  const swapped = await simulator.act((await fresh()).key, 'pay', 'disorder')
  const broken = swapped.find((notice) => grade(notice) !== 'pass')
  add(
    'Avisos fora de ordem',
    broken ? grade(broken) : 'manual',
    broken?.note ?? 'Respondeu aos dois. O pedido tem de ter continuado pago.',
  )

  const verdict = (['fail', 'warn'] as const).find((level) =>
    items.some((item) => item.verdict === level),
  )
  return { provider, verdict: verdict ?? 'pass', items }
}

function grade({ outcome }: Notice): Verdict {
  if (outcome === 'accepted') return 'pass'
  return outcome === 'warning' ? 'warn' : 'fail'
}
