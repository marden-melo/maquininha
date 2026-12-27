import { createHmac, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as asaas from './asaas.ts'
import * as automatic from './automatic.ts'
import * as mercadopago from './mercadopago.ts'
import { cents } from './types.ts'
import type {
  Charge,
  Notice,
  Options,
  Provider,
  Resource,
  Scenario,
  Status,
  Subject,
} from './types.ts'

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
/** How many failures in a row make Asaas stop the queue. https://docs.asaas.com/docs/fila-pausada */
const ASAAS_LIMIT = 15
/** The longest wait a timer accepts, about 24 days. */
const MAX_TIMER = 2 ** 31 - 1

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
  /** Pix Automático. */
  authorizations = new Map<string, automatic.Authorization>()
  notices: Notice[] = []
  /** Mistakes noticed in the calls the app made. */
  hints: Hint[] = []
  settings: Required<Omit<Options, 'timeoutMs'>> & { timeoutMs: number }
  #timers = new Set<NodeJS.Timeout>()
  #turns = new Map<string, Promise<Notice[]>>()
  #noticeId = 0
  #asaasFailures = 0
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
    const wait = Date.parse(String(charge.resource['date_of_expiration'])) - Date.now()
    if (charge.method === 'pix' && wait <= MAX_TIMER) {
      this.#after(wait, () => {
        if (charge.status === 'waiting') void this.act(charge.key, 'expire')
      })
    }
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
    const drafts = [...earlier(charge), notice(charge)].map((draft) => ({ key, ...draft }))
    const released = this.#release(charge)
    const after = scenario === 'disorder' ? [{ key, ...created }] : []
    return this.#sendAll([...drafts, ...after, ...released], scenario)
  }

  /** Registers a Pix Automático authorization, which waits for the customer to pay its QR Code. */
  authorize(authorization: automatic.Authorization): Promise<Notice[]> {
    this.authorizations.set(authorization.key, authorization)
    const wait = authorization.expiresAt - Date.now()
    if (wait <= MAX_TIMER) {
      this.#after(wait, () => {
        if (authorization.status === 'CREATED') void this.advance(authorization.key, 'expire')
      })
    }
    return this.play(authorization, () => [automatic.authorizationNotice(authorization, 'CREATED')])
  }

  /** What can still happen to an authorization. */
  steps(authorization: automatic.Authorization): automatic.Step[] {
    return automatic.steps(this.scene(authorization))
  }

  /** Moves an authorization one step on and notifies the app the way the scenario says. */
  async advance(
    key: string,
    step: automatic.Step,
    scenario: Scenario = 'normal',
  ): Promise<Notice[]> {
    const authorization = this.authorizations.get(key)
    if (!authorization) throw new Error('Autorização não encontrada.')
    if (!this.steps(authorization).includes(step)) {
      throw new Error('Não dá para fazer isso com a autorização neste momento.')
    }
    return this.play(authorization, (scene) => automatic.play(scene, step), scenario)
  }

  scene(authorization: automatic.Authorization): automatic.Scene {
    authorization.today = automatic.later(authorization.today, asaas.day(Date.now()))
    return { authorization, charges: this.charges }
  }

  async play(
    authorization: automatic.Authorization,
    step: (scene: automatic.Scene) => automatic.Sent[],
    scenario: Scenario = 'normal',
  ): Promise<Notice[]> {
    if (scenario === 'forged') {
      // Played on a copy, so the API keeps saying that nothing happened.
      const charges = authorization.charges.map((key) => this.charges.get(key)!)
      const lies = step({
        authorization: structuredClone(authorization),
        charges: new Map(charges.map((charge) => [charge.key, structuredClone(charge)])),
      })
      return this.#inTurn(authorization.key, () => this.#sendAll(lies.slice(-1), scenario))
    }
    const { last } = authorization
    const sent = step(this.scene(authorization))
    authorization.last = sent.at(-1) ?? last
    this.#changed()
    if (scenario !== 'disorder') {
      return this.#inTurn(authorization.key, () => this.#sendAll(sent, scenario))
    }
    // A single notice only gets out of order next to the one before it.
    const before = sent.length === 1 && last ? [again(last)] : []
    return this.#inTurn(authorization.key, () =>
      this.#sendAll([...sent.toReversed(), ...before], scenario),
    )
  }

  /** A slow app must not get the notices of one step in the middle of the step before. */
  #inTurn(key: string, send: () => Promise<Notice[]>): Promise<Notice[]> {
    const turn = (this.#turns.get(key) ?? Promise.resolve([])).then(send)
    this.#turns.set(key, turn)
    return turn
  }

  #release(charge: Charge): automatic.Sent[] {
    const authorization = this.authorizations.get(charge.authorization ?? '')
    return authorization ? automatic.release(this.scene(authorization), charge) : []
  }

  change(charge: Charge, status: Status, amount = left(charge)): void {
    providers[charge.provider].change(charge, status, amount)
    this.#changed()
  }

  /** Used when the app itself changes a charge through the API. */
  notify(charge: Charge): Promise<Notice[]> {
    const drafts = [...earlier(charge), providers[charge.provider].notice(charge)]
    const send = [
      ...drafts.map((draft) => ({ key: charge.key, ...draft })),
      ...this.#release(charge),
    ]
    if (!charge.authorization) return this.#sendAll(send, 'normal')
    return this.#inTurn(charge.authorization, () => this.#sendAll(send, 'normal'))
  }

  resend(id: number): Promise<Notice> {
    const notice = this.notices.find((item) => item.id === id)
    if (!notice) throw new Error('Aviso não encontrado.')
    const scenario = notice.scenario === 'forged' ? 'forged' : 'normal'
    return this.#attempt({ ...notice, scenario, attempt: 1 })
  }

  /** Marks the notices of a charge or an authorization as followed by a question to the API. */
  consulted(charge: Subject): void {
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
    this.authorizations = new Map()
    this.#turns.clear()
    this.notices = []
    this.hints = []
    this.#asaasFailures = 0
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

  #after(ms: number, run: () => unknown) {
    if (this.#closed) return
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      run()
    }, ms)
    timer.unref()
    this.#timers.add(timer)
  }

  async #sendInOrder(charge: Charge, drafts: Draft[]): Promise<Notice[]> {
    return this.#sendAll(
      drafts.map((draft) => ({ key: charge.key, ...draft })),
      'normal',
    )
  }

  /** Sends notices one after the other, each waiting for the answer to the one before. */
  async #sendAll(drafts: automatic.Sent[], scenario: Scenario): Promise<Notice[]> {
    const sent: Notice[] = []
    if (scenario === 'late') {
      for (const { key, ...draft } of drafts) {
        const subject = this.#subject(key)
        const notice = subject && this.#prepare(subject, draft, scenario)
        const note = `O aviso sai em ${seconds(this.settings.lateMs)}.`
        if (notice) sent.push(this.#record({ ...notice, outcome: 'scheduled', note }))
      }
      this.#after(this.settings.lateMs, async () => {
        for (const notice of sent) await this.#deliver(notice)
      })
      return sent
    }
    for (const { key, ...draft } of drafts) {
      const subject = this.#subject(key)
      if (subject) sent.push(...(await this.#send(subject, draft, scenario)))
    }
    return sent
  }

  #subject(key: string): Subject | undefined {
    return this.charges.get(key) ?? this.authorizations.get(key)
  }

  async #send(charge: Subject, draft: Draft, scenario: Scenario): Promise<Notice[]> {
    const notice = this.#prepare(charge, draft, scenario)
    if (!notice) return []
    if (scenario === 'lost') {
      const note = 'O aviso se perdeu. Seu sistema só descobre se consultar a cobrança.'
      return [this.#record({ ...notice, outcome: 'lost', note })]
    }
    // Both copies leave together: that is when a missing lock releases an order twice.
    const copies = scenario === 'duplicate' ? 2 : 1
    return Promise.all(Array.from({ length: copies }, () => this.#attempt(notice)))
  }

  #prepare(
    charge: Subject,
    draft: Draft,
    scenario: Scenario,
  ): Omit<Notice, 'id' | 'at'> | undefined {
    const url = this.#target(charge)
    if (!url || this.#gone(charge.key)) return undefined
    return {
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
  }

  /** The simulator was turned off or cleared while something was still on its way. */
  #gone(key: string): boolean {
    return this.#closed || !this.#subject(key)
  }

  #target(charge: Subject): string {
    const url = this.webhookFor(charge)
    return url && charge.provider === 'mercadopago' ? withQuery(url, charge.id) : url
  }

  #headers(charge: Subject, forged: boolean): Record<string, string> {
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
    const charge = this.#subject(notice.charge)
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
    this.#count(notice)
    this.#changed()
    return notice
  }

  /** Asaas would stop here. Going on is on purpose: there is no queue to turn on again. */
  #count({ provider, scenario, outcome, charge }: Notice) {
    if (provider !== 'asaas' || scenario === 'forged') return
    if (outcome === 'accepted') this.#asaasFailures = 0
    if (outcome !== 'failed' || ++this.#asaasFailures !== ASAAS_LIMIT) return
    this.hint(
      charge,
      `Seu sistema falhou em ${ASAAS_LIMIT} avisos seguidos. No serviço real, o Asaas pararia a fila ` +
        'aqui, e nenhum aviso chegaria até você corrigir e reativar. A maquininha continua enviando.',
    )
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

/** The same news in a notice of its own, so that the app cannot tell it apart by the id. */
const again = (draft: automatic.Sent): automatic.Sent => ({
  ...draft,
  body: { ...draft.body, id: asaas.eventId() },
})

/** What the service sends before the main notice. */
const earlier = (charge: Charge) => (charge.provider === 'asaas' ? asaas.earlier(charge) : [])

/** What was not refunded yet. */
const left = (charge: Charge) => cents(charge.amount - charge.refunded)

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
