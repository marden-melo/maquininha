import { createHmac, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as asaas from './asaas.ts'
import * as mercadopago from './mercadopago.ts'
import type { Charge, Notice, Options, Provider, Resource, Scenario, Status } from './types.ts'

export const providers = { mercadopago, asaas }

const MINUTE = 60_000
/** Time the app has to answer, and the wait before each new attempt in real life. */
const RULES = {
  // The docs: 22 s to answer, then every 15 minutes.
  mercadopago: { timeout: 22_000, retries: [15 * MINUTE, 15 * MINUTE] },
  // The docs give the waits but no time limit, so 10 s is an assumption.
  asaas: { timeout: 10_000, retries: [0.5 * MINUTE, MINUTE, 3.5 * MINUTE] },
}

const MAX_NOTICES = 500

export type Action = 'pay' | 'refuse' | 'refund' | 'expire' | 'cancel'
const TARGET: Record<Action, Status> = {
  pay: 'paid',
  refuse: 'refused',
  refund: 'refunded',
  expire: 'expired',
  cancel: 'cancelled',
}

export interface Hint {
  id: number
  at: number
  charge: string
  text: string
}

const LABEL: Record<Status, string> = {
  waiting: 'aguardando',
  paid: 'paga',
  refused: 'recusada',
  refunded: 'estornada',
  cancelled: 'cancelada',
  expired: 'vencida',
}

interface Draft {
  event: string
  body: Resource
}

export class Simulator extends EventEmitter {
  charges = new Map<string, Charge>()
  notices: Notice[] = []
  /** Mistakes noticed in the calls the app made. */
  hints: Hint[] = []
  settings: Required<Omit<Options, 'timeoutMs'>> & { timeoutMs: number }
  #timers = new Set<NodeJS.Timeout>()
  #noticeId = 0
  #closed = false
  #inFlight = new AbortController()

  constructor(options: Options = {}) {
    super()
    this.setMaxListeners(0)
    this.settings = {
      webhook: '',
      asaasWebhook: '',
      mercadopagoSecret: 'maquininha-segredo-de-teste',
      asaasToken: 'maquininha-token-de-teste-0a1b2c3d4e',
      lateMs: 10_000,
      speed: 60,
      timeoutMs: 0,
      ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)),
    }
  }

  webhookFor(charge: Pick<Charge, 'provider' | 'webhook'>): string {
    if (charge.webhook) return charge.webhook
    const { webhook, asaasWebhook } = this.settings
    return charge.provider === 'asaas' ? asaasWebhook || webhook : webhook
  }

  add(charge: Charge): Promise<Notice[]> {
    this.charges.set(charge.key, charge)
    this.#changed()
    const drafts = [providers[charge.provider].createdNotice(charge)]
    // A card is decided on creation, so its result follows right away.
    if (charge.status === 'paid') drafts.push(providers[charge.provider].notice(charge))
    return this.#sendInOrder(charge, drafts)
  }

  /** What can still happen to a charge. */
  actions({ provider, method, status }: Charge): Action[] {
    if (status === 'paid') return ['refund']
    if (provider === 'mercadopago') {
      return status === 'waiting' ? ['pay', 'refuse', 'expire', 'cancel'] : []
    }
    // An overdue charge can still be paid at Asaas, and only cards are refused.
    if (status === 'expired' || status === 'refused') return ['pay', 'cancel']
    if (status !== 'waiting') return []
    return ['pay', ...(method === 'card' ? (['refuse'] as const) : []), 'expire', 'cancel']
  }

  /** Changes a charge and notifies the app the way the scenario says. */
  async act(key: string, action: Action, scenario: Scenario = 'normal'): Promise<Notice[]> {
    const charge = this.charges.get(key)
    if (!charge) throw new Error('Cobrança não encontrada.')
    if (!this.actions(charge).includes(action)) {
      throw new Error(`Não dá para fazer isso: a cobrança está ${LABEL[charge.status]}.`)
    }

    const { change, notice, createdNotice } = providers[charge.provider]
    if (scenario === 'forged') {
      // Someone lies about the result: the notice says it happened, the API says it did not.
      const lie = structuredClone(charge)
      change(lie, TARGET[action], left(charge))
      return this.#send(charge, notice(lie), scenario)
    }

    const created = createdNotice(charge)
    this.change(charge, TARGET[action])
    const draft = notice(charge)
    if (scenario === 'disorder') {
      return [
        ...(await this.#send(charge, draft, scenario)),
        ...(await this.#send(charge, created, scenario)),
      ]
    }
    return this.#send(charge, draft, scenario)
  }

  change(charge: Charge, status: Status, amount = left(charge)): void {
    providers[charge.provider].change(charge, status, amount)
    this.#changed()
  }

  /** Used when the app itself changes a charge through the API. */
  notify(charge: Charge): Promise<Notice[]> {
    return this.#send(charge, providers[charge.provider].notice(charge), 'normal')
  }

  resend(id: number): Promise<Notice> {
    const notice = this.notices.find((item) => item.id === id)
    if (!notice) throw new Error('Aviso não encontrado.')
    const scenario = notice.scenario === 'forged' ? 'forged' : 'normal'
    return this.#attempt({ ...notice, scenario, attempt: 1 })
  }

  /** Marks the notices of a charge as followed by a question to the API. */
  consulted(charge: Charge): void {
    let found = false
    for (const notice of this.notices) {
      if (notice.charge !== charge.key || notice.consulted || notice.outcome === 'lost') continue
      if (notice.outcome === 'scheduled') continue
      notice.consulted = found = true
    }
    if (found) this.#changed()
  }

  hint(charge: string, text: string): void {
    this.hints.push({ id: ++this.#noticeId, at: Date.now(), charge, text })
    if (this.hints.length > 50) this.hints.shift()
    this.#changed()
  }

  reset(): void {
    this.#stop()
    this.charges = new Map()
    this.notices = []
    this.hints = []
    this.#changed()
  }

  close(): void {
    this.#closed = true
    this.#stop()
  }

  #stop() {
    this.#inFlight.abort()
    this.#inFlight = new AbortController()
    for (const timer of this.#timers) clearTimeout(timer)
    this.#timers.clear()
  }

  #changed() {
    this.emit('change')
  }

  #after(ms: number, run: () => void) {
    if (this.#closed) return
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      run()
    }, ms)
    timer.unref()
    this.#timers.add(timer)
  }

  async #sendInOrder(charge: Charge, drafts: Draft[]): Promise<Notice[]> {
    const sent: Notice[] = []
    for (const draft of drafts) sent.push(...(await this.#send(charge, draft, 'normal')))
    return sent
  }

  async #send(charge: Charge, draft: Draft, scenario: Scenario): Promise<Notice[]> {
    const url = this.#target(charge)
    if (!url || this.#gone(charge.key)) return []
    const notice: Omit<Notice, 'id' | 'at'> = {
      charge: charge.key,
      provider: charge.provider,
      event: draft.event,
      scenario,
      attempt: 1,
      url,
      body: structuredClone(draft.body),
      headers: this.#headers(charge, scenario === 'forged'),
      outcome: 'sending',
      status: 0,
      ms: 0,
      note: '',
      consulted: false,
    }
    if (scenario === 'lost') {
      const note = 'O aviso se perdeu. Seu sistema só descobre se consultar a cobrança.'
      return [this.#record({ ...notice, outcome: 'lost', note })]
    }
    if (scenario === 'late') {
      const wait = this.settings.lateMs
      const note = `O aviso sai em ${seconds(wait)}.`
      const record = this.#record({ ...notice, outcome: 'scheduled', note })
      this.#after(wait, () => void this.#deliver(record))
      return [record]
    }
    // Both copies leave together: that is when a missing lock releases an order twice.
    const copies = scenario === 'duplicate' ? 2 : 1
    return Promise.all(Array.from({ length: copies }, () => this.#attempt(notice)))
  }

  /** The simulator was turned off or cleared while something was still on its way. */
  #gone(key: string): boolean {
    return this.#closed || !this.charges.has(key)
  }

  #target(charge: Charge): string {
    const url = this.webhookFor(charge)
    return url && charge.provider === 'mercadopago' ? withQuery(url, charge.id) : url
  }

  #headers(charge: Charge, forged: boolean): Record<string, string> {
    const { asaasToken, mercadopagoSecret } = this.settings
    if (charge.provider === 'asaas') {
      return { 'asaas-access-token': forged ? 'token-falso-de-outra-pessoa-000000' : asaasToken }
    }
    const requestId = randomUUID()
    const ts = Math.floor(Date.now() / 1000)
    const v1 = sign(forged ? 'segredo-falso' : mercadopagoSecret, charge.id, requestId, ts)
    return { 'x-request-id': requestId, 'x-signature': `ts=${ts},v1=${v1}` }
  }

  #record(notice: Omit<Notice, 'id' | 'at'>): Notice {
    const record = { ...notice, id: ++this.#noticeId, at: Date.now() }
    this.notices.push(record)
    if (this.notices.length > MAX_NOTICES) this.notices.shift()
    this.#changed()
    return record
  }

  #attempt(notice: Omit<Notice, 'id' | 'at'>): Promise<Notice> {
    const fresh = { outcome: 'sending', status: 0, ms: 0, note: '', consulted: false } as const
    return this.#deliver(this.#record({ ...notice, ...fresh }))
  }

  async #deliver(notice: Notice): Promise<Notice> {
    const rules = RULES[notice.provider]
    const limit = this.settings.timeoutMs || rules.timeout
    const charge = this.charges.get(notice.charge)
    if (!charge) return notice
    // Read again at the last moment: the address may have changed, and the signature has a time.
    notice.url = this.#target(charge) || notice.url
    notice.headers = this.#headers(charge, notice.scenario === 'forged')
    notice.outcome = 'sending'
    notice.note = ''
    notice.at = Date.now()
    this.#changed()

    const started = performance.now()
    let problem = ''
    try {
      const response = await fetch(notice.url, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json', ...notice.headers },
        body: JSON.stringify(notice.body),
        signal: AbortSignal.any([AbortSignal.timeout(limit), this.#inFlight.signal]),
      })
      notice.status = response.status
      await response.body?.cancel()
    } catch (error) {
      const timedOut = (error as Error).name === 'TimeoutError'
      problem = timedOut
        ? `Seu sistema não respondeu em ${seconds(limit)}.`
        : 'Não consegui falar com o seu sistema. Ele está rodando neste endereço?'
    }
    if (this.#gone(notice.charge)) return notice
    notice.ms = Math.round(performance.now() - started)
    Object.assign(notice, judge(notice, problem))
    this.#retry(notice, rules.retries)
    this.#changed()
    return notice
  }

  #retry(notice: Notice, waits: number[]) {
    const wait = waits[notice.attempt - 1]
    if (notice.outcome !== 'failed' || notice.scenario === 'forged' || wait === undefined) return
    if (!(this.settings.speed > 0)) return
    notice.note += ` Nova tentativa a caminho (na vida real, ${minutes(wait)} depois).`
    this.#after(wait / this.settings.speed, () => {
      void this.#attempt({ ...notice, attempt: notice.attempt + 1 })
    })
  }
}

/** The Mercado Pago signature: an HMAC of the payment, the request and the time. */
export const sign = (secret: string, id: string, requestId: string, ts: number | string) =>
  createHmac('sha256', secret).update(`id:${id};request-id:${requestId};ts:${ts};`).digest('hex')

/** What was not refunded yet. */
const left = (charge: Charge) => mercadopago.cents(charge.amount - charge.refunded)

function judge(notice: Notice, problem: string): Pick<Notice, 'outcome' | 'note'> {
  if (problem) return { outcome: 'failed', note: problem }
  const { status, provider } = notice
  const ok = status >= 200 && status < 300
  if (notice.scenario === 'forged') {
    if (status >= 400 && status < 500) {
      return {
        outcome: 'accepted',
        note: `Aviso falso recusado com ${status}. É isso que se espera.`,
      }
    }
    const advice = ok ? 'Confira se o pedido continuou sem pagamento.' : 'O esperado é 401.'
    return {
      outcome: 'warning',
      note: `Seu sistema respondeu ${status} a um aviso falso. ${advice}`,
    }
  }
  if (status === 200) return { outcome: 'accepted', note: '' }
  if (provider === 'mercadopago') {
    if (status === 201) return { outcome: 'accepted', note: '' }
    return { outcome: 'failed', note: `O Mercado Pago só aceita 200 ou 201. Veio ${status}.` }
  }
  if (ok) {
    return {
      outcome: 'warning',
      note: `Veio ${status}. A documentação do Asaas se contradiz sobre isso: responda 200.`,
    }
  }
  return { outcome: 'failed', note: `O Asaas espera 200. Veio ${status}.` }
}

function withQuery(url: string, id: string): string {
  if (!URL.canParse(url)) return url
  const target = new URL(url)
  target.searchParams.set('data.id', id)
  target.searchParams.set('type', 'payment')
  return target.href
}

export const seconds = (ms: number) =>
  `${(ms / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s`

const minutes = (ms: number) =>
  ms < MINUTE ? seconds(ms) : `${(ms / MINUTE).toLocaleString('pt-BR')} min`

export const isProvider = (value: unknown): value is Provider =>
  value === 'mercadopago' || value === 'asaas'
