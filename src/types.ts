export type Provider = 'mercadopago' | 'asaas'
export type Method = 'pix' | 'card' | 'boleto'
export type Status = 'waiting' | 'paid' | 'refused' | 'refunded' | 'cancelled' | 'expired'

export const SCENARIOS = ['normal', 'duplicate', 'late', 'lost', 'forged', 'disorder'] as const
export type Scenario = (typeof SCENARIOS)[number]

/** The provider's own object, in the shape its API returns. */
export type Resource = Record<string, unknown>

export interface Charge {
  key: string
  provider: Provider
  id: string
  amount: number
  refunded: number
  description: string
  reference: string
  payer: string
  method: Method
  status: Status
  createdAt: number
  pix: string
  webhook: string
  resource: Resource
  /** The Pix Automático authorization this charge belongs to. */
  authorization?: string
  /** Debited through an authorization, unlike the first payment, which the customer makes. */
  recurring?: boolean
}

/** What a notice can be about. */
export type Subject = Pick<Charge, 'key' | 'provider' | 'id' | 'webhook'>

export type Outcome = 'sending' | 'scheduled' | 'accepted' | 'warning' | 'failed' | 'lost'

export interface Notice {
  id: number
  /** The key of the charge, or of the authorization when the notice is about one. */
  charge: string
  provider: Provider
  event: string
  scenario: Scenario
  attempt: number
  url: string
  body: Resource
  headers: Record<string, string>
  outcome: Outcome
  status: number
  ms: number
  note: string
  at: number
  /** The app asked the API about this charge after the notice arrived. */
  consulted: boolean
}

export interface Options {
  /** Where your app receives notices from both providers. */
  webhook?: string
  /** Overrides `webhook` for Asaas. */
  asaasWebhook?: string
  /** Secret used to sign Mercado Pago notices. */
  mercadopagoSecret?: string
  /** Token sent to your app in Asaas notices. */
  asaasToken?: string
  /** Wait before a late notice, in milliseconds. */
  lateMs?: number
  /** How many times faster than real life the retries run. */
  speed?: number
  /** Override how long the app has to answer, in milliseconds. */
  timeoutMs?: number
}

/** Text from a request field. Anything that is not text or a number is ignored. */
export const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : ''

/**
 * Rounds to cents. 1.005 * 100 is 100.49999999999999, so what is left over from the
 * multiplication is dropped first, or half a cent would be rounded down.
 */
export const cents = (value: number) => Math.round(Number((value * 100).toPrecision(15))) / 100

/** At least a cent. Round it with `cents` before keeping it: 1.1 * 3 is 3.3000000000000003. */
export const isAmount = (value: unknown): value is number =>
  typeof value === 'number' && cents(value) > 0 && value <= 1_000_000_000

/** Accepts `localhost:3000/webhook` and complains about what could never receive a notice. */
export function webhookUrl(value: string): string {
  const typed = value.trim()
  const full = /^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`
  const url = URL.canParse(full) && !/^\d*$/.test(typed) ? new URL(full) : undefined
  if (!url || !/^https?:$/.test(url.protocol)) {
    throw new Error(`"${value}" não é um endereço válido. Exemplo: http://localhost:3000/webhook`)
  }
  if (url.username || url.password) throw new Error('Tire o usuário e a senha do endereço.')
  return url.href
}

export class ApiError extends Error {
  status: number
  body: Resource
  constructor(status: number, body: Resource) {
    super(`HTTP ${status}`)
    this.status = status
    this.body = body
  }
}
