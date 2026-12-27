import { randomInt, randomUUID } from 'node:crypto'
import { pixCode, qrPng } from './pix.ts'
import type { Simulator } from './simulator.ts'
import {
  ApiError,
  cents,
  isAmount,
  text,
  webhookUrl,
  type Charge,
  type Resource,
  type Status,
} from './types.ts'

export const COLLECTOR = 123456789
/** What the name on a test card decides. Same names as the official test cards. */
const CARD_NAMES: Record<string, [status: string, detail: string]> = {
  APRO: ['approved', 'accredited'],
  OTHE: ['rejected', 'cc_rejected_other_reason'],
  CONT: ['pending', 'pending_contingency'],
  CALL: ['rejected', 'cc_rejected_call_for_authorize'],
  FUND: ['rejected', 'cc_rejected_insufficient_amount'],
  SECU: ['rejected', 'cc_rejected_bad_filled_security_code'],
  EXPI: ['rejected', 'cc_rejected_bad_filled_date'],
  FORM: ['rejected', 'cc_rejected_bad_filled_other'],
  CARD: ['rejected', 'cc_rejected_bad_filled_card_number'],
  INST: ['rejected', 'cc_rejected_invalid_installments'],
  DUPL: ['rejected', 'cc_rejected_duplicated_payment'],
  LOCK: ['rejected', 'cc_rejected_card_disabled'],
  CTNA: ['rejected', 'cc_rejected_card_type_not_allowed'],
  ATTE: ['rejected', 'cc_rejected_max_attempts'],
  BLAC: ['rejected', 'cc_rejected_blacklist'],
  UNSU: ['rejected', 'cc_rejected_other_reason'],
}
const STATUS: Record<string, Status> = {
  approved: 'paid',
  rejected: 'refused',
  pending: 'waiting',
  authorized: 'waiting',
}
const DAY = 86_400_000

/** Mercado Pago answers in UTC-4. */
export const date = (time: number) =>
  new Date(time - 4 * 3_600_000).toISOString().replace('Z', '-04:00')

const fail = (status: number, message: string, code?: number, error = 'bad_request') =>
  new ApiError(status, {
    message,
    error,
    status,
    cause: code === undefined ? [] : [{ code, description: message, data: null }],
  })

let sequence = 1_300_000_000 + randomInt(1_000_000)
const nextId = () => ++sequence

export function createCharge(input: Resource, cardName = 'APRO'): Charge {
  const given = input['transaction_amount']
  const method = input['payment_method_id']
  const payer = (input['payer'] ?? {}) as Resource
  if (!isAmount(given)) {
    throw fail(400, 'transaction_amount must be a positive number', 4037)
  }
  const amount = cents(given)
  if (typeof method !== 'string' || !method) {
    throw fail(400, "payment_method_id attribute can't be null", 4001)
  }
  if (typeof payer['email'] !== 'string' && !payer['id']) {
    throw fail(400, "payer.email can't be null", 4050)
  }
  const url = input['notification_url']
  if (url !== undefined && !isUrl(url)) {
    throw fail(400, 'notification_url attribute must be url valid', 4020)
  }
  const pix = method === 'pix'
  const boleto = method === 'bolbradesco' || method === 'pec'
  if (!pix && !boleto && !input['token']) throw fail(400, "token attribute can't be null", 4030)

  if (input['capture'] === false) {
    throw fail(501, 'A maquininha ainda não simula capture: false.', undefined, 'not_implemented')
  }
  const installments = input['installments'] ?? 1
  if (!Number.isInteger(installments) || Number(installments) < 1) {
    throw fail(400, 'Invalid installments', 4017)
  }

  const now = Date.now()
  const expires = input['date_of_expiration']
  if (expires !== undefined && Number.isNaN(Date.parse(String(expires)))) {
    throw fail(400, 'Invalid date_of_expiration format', 23)
  }
  const id = nextId()
  const waiting = pix ? 'pending_waiting_transfer' : 'pending_waiting_payment'
  const [status, detail] =
    pix || boleto ? ['pending', waiting] : (CARD_NAMES[cardName] ?? CARD_NAMES['APRO']!)
  const code = pix ? pixCode(amount, String(id)) : ''
  const paid = status === 'approved'
  const resource: Resource = {
    id,
    date_created: date(now),
    date_approved: paid ? date(now) : null,
    date_last_updated: date(now),
    date_of_expiration: pix || boleto ? (expires ?? date(now + (pix ? 1 : 3) * DAY)) : null,
    money_release_date: null,
    operation_type: 'regular_payment',
    issuer_id: input['issuer_id'] ?? (pix ? '12501' : null),
    payment_method_id: method,
    payment_type_id: pix ? 'bank_transfer' : boleto ? 'ticket' : 'credit_card',
    status,
    status_detail: detail,
    currency_id: 'BRL',
    description: input['description'] ?? null,
    live_mode: false,
    collector_id: COLLECTOR,
    payer: { id: null, type: null, entity_type: null, ...payer },
    metadata: input['metadata'] ?? {},
    additional_info: input['additional_info'] ?? {},
    external_reference: input['external_reference'] ?? null,
    transaction_amount: amount,
    transaction_amount_refunded: 0,
    coupon_amount: 0,
    installments,
    transaction_details: {
      net_received_amount: paid ? amount : 0,
      total_paid_amount: amount,
      overpaid_amount: 0,
      external_resource_url: null,
      installment_amount: pix || boleto ? 0 : cents(amount / Number(installments)),
    },
    fee_details: [],
    captured: true,
    binary_mode: input['binary_mode'] ?? false,
    statement_descriptor: input['statement_descriptor'] ?? null,
    notification_url: url ?? null,
    refunds: [],
    processing_mode: 'aggregator',
    point_of_interaction: pix
      ? {
          type: 'OPENPLATFORM',
          transaction_data: {
            qr_code: code,
            qr_code_base64: qrPng(code),
            ticket_url: `https://www.mercadopago.com.br/payments/${id}/ticket?maquininha=1`,
          },
        }
      : {},
  }
  return {
    key: `mercadopago:${id}`,
    provider: 'mercadopago',
    id: String(id),
    amount,
    refunded: 0,
    description: text(input['description']),
    reference: text(input['external_reference']),
    payer: text(payer['email']),
    method: pix ? 'pix' : boleto ? 'boleto' : 'card',
    status: STATUS[status!]!,
    createdAt: now,
    pix: code,
    webhook: String(url ?? ''),
    resource,
  }
}

export function change(charge: Charge, status: Status, amount: number): void {
  const { resource } = charge
  const now = date(Date.now())
  resource['date_last_updated'] = now
  charge.status = status
  if (status === 'paid') {
    resource['status'] = 'approved'
    resource['status_detail'] = 'accredited'
    resource['date_approved'] = now
    const details = resource['transaction_details'] as Resource
    details['net_received_amount'] = charge.amount
  } else if (status === 'refused') {
    resource['status'] = 'rejected'
    resource['status_detail'] =
      charge.method === 'card' ? 'cc_rejected_other_reason' : 'rejected_by_bank'
  } else if (status === 'cancelled' || status === 'expired') {
    resource['status'] = 'cancelled'
    resource['status_detail'] = status === 'expired' ? 'expired' : 'by_collector'
  } else if (status === 'refunded') {
    charge.refunded = cents(charge.refunded + amount)
    const total = charge.refunded >= charge.amount
    resource['transaction_amount_refunded'] = charge.refunded
    resource['status'] = total ? 'refunded' : 'approved'
    resource['status_detail'] = total ? 'refunded' : 'partially_refunded'
    if (!total) charge.status = 'paid'
    ;(resource['refunds'] as Resource[]).push({
      id: nextId(),
      payment_id: Number(charge.id),
      amount,
      source: { id: String(COLLECTOR), name: 'Loja de teste', type: 'collector' },
      date_created: now,
      refund_mode: 'standard',
      adjustment_amount: 0,
      status: 'approved',
      reason: null,
    })
  }
}

const payload = (charge: Charge, action: string): Resource => ({
  id: nextId(),
  live_mode: false,
  type: 'payment',
  date_created: date(Date.now()),
  user_id: COLLECTOR,
  api_version: 'v1',
  action,
  data: { id: charge.id },
})

export const createdNotice = (charge: Charge) => ({
  event: 'payment.created',
  body: payload(charge, 'payment.created'),
})

export const notice = (charge: Charge) => ({
  event: 'payment.updated',
  body: payload(charge, 'payment.updated'),
})

interface State {
  idempotent: Map<string, { body: string; result: Resource }>
  cards: Map<string, string>
}
/** Tied to the charges, so a reset forgets the keys too. */
const states = new WeakMap<Simulator['charges'], State>()

export interface ApiRequest {
  method: string
  path: string
  query: URLSearchParams
  headers: Record<string, string | string[] | undefined>
  body: Resource
}

export function handle(simulator: Simulator, request: ApiRequest): [number, unknown] | undefined {
  const { method, path, query, headers, body } = request
  let state = states.get(simulator.charges)
  if (!state) states.set(simulator.charges, (state = { idempotent: new Map(), cards: new Map() }))

  if (path === '/v1/card_tokens' && method === 'POST') {
    const holder = (body['cardholder'] ?? {}) as Resource
    const token = randomUUID().replaceAll('-', '')
    state.cards.set(token, text(holder['name']).trim().toUpperCase())
    const last = String(body['card_number'] ?? '')
      .replace(/\D/g, '')
      .slice(-4)
    return [201, { id: token, status: 'active', last_four_digits: last, live_mode: false }]
  }
  if (path !== '/v1/payments' && !path.startsWith('/v1/payments/')) return undefined

  if (!/^Bearer \S+/.test(String(headers['authorization'] ?? ''))) {
    throw fail(401, 'must provide your access_token to proceed', 5, 'unauthorized')
  }

  const once = (run: () => Resource): Resource => {
    const key = headers['x-idempotency-key']
    if (!key) throw fail(400, "Header X-Idempotency-Key can't be null", 4292)
    const slot = `${path} ${String(key)}`
    const text = JSON.stringify(body)
    const previous = state.idempotent.get(slot)
    if (!previous) {
      const result = run()
      state.idempotent.set(slot, { body: text, result })
      return result
    }
    if (previous.body !== text) {
      const id = String(previous.result['id'])
      simulator.hint(
        `mercadopago:${id}`,
        `Seu sistema mandou dados novos com a chave "${String(key)}", que já tinha sido usada. ` +
          `Nada foi criado: ele recebeu de volta o ${id}. Use uma chave por operação.`,
      )
    }
    return previous.result
  }

  if (path === '/v1/payments' && method === 'POST') {
    return [
      201,
      once(() => {
        const charge = createCharge(body, state.cards.get(String(body['token'])))
        if (charge.method === 'card' && body['installments'] === undefined) {
          throw fail(400, "installments attribute can't be null", 4004)
        }
        void simulator.add(charge)
        const missing = charge.method === 'boleto' ? missingAddress(body['payer'] as Resource) : []
        if (missing.length) {
          simulator.hint(
            charge.key,
            `Faltou no boleto: payer.address com ${missing.join(', ')}. O Mercado Pago documenta ` +
              'esses campos como obrigatórios, e aqui o boleto saiu mesmo assim.',
          )
        }
        const given = Number(body['transaction_amount'])
        if (given !== charge.amount) {
          simulator.hint(
            charge.key,
            `Seu sistema mandou transaction_amount ${given}. O Mercado Pago documenta no máximo duas ` +
              `casas decimais. Aqui virou ${charge.amount}: arredonde para centavos antes de enviar.`,
          )
        }
        return charge.resource
      }),
    ]
  }
  if (path === '/v1/payments/search' && method === 'GET') return [200, search(simulator, query)]

  const [, , , id = '', action, refundId] = path.split('/')
  const charge = simulator.charges.get(`mercadopago:${id}`)
  if (!charge) throw fail(404, 'Payment not found', 2000, 'not_found')
  const refunds = charge.resource['refunds'] as Resource[]

  if (!action && method === 'GET') {
    simulator.consulted(charge)
    return [200, charge.resource]
  }
  if (!action && method === 'PUT') {
    if (body['status'] === 'cancelled') {
      if (charge.status !== 'waiting') {
        throw fail(400, 'The action requested is not valid for the current payment state', 2018)
      }
      simulator.change(charge, 'cancelled')
      void simulator.notify(charge)
    }
    return [200, charge.resource]
  }
  if (action !== 'refunds') return undefined
  if (method === 'GET') {
    if (!refundId) return [200, refunds]
    const refund = refunds.find((item) => String(item['id']) === refundId)
    if (!refund) throw fail(404, 'Refund not found', 2032, 'not_found')
    return [200, refund]
  }
  if (method !== 'POST') return undefined
  return [
    201,
    once(() => {
      if (charge.status !== 'paid') {
        throw fail(400, 'The action requested is not valid for the current payment state', 2063)
      }
      const left = cents(charge.amount - charge.refunded)
      const given = body['amount'] ?? left
      if (!isAmount(given)) {
        throw fail(400, 'Amount must be a positive number', 4040)
      }
      const amount = cents(given)
      if (amount > left) throw fail(400, 'Invalid amount for refund', 2063)
      simulator.change(charge, 'refunded', amount)
      void simulator.notify(charge)
      return (charge.resource['refunds'] as Resource[]).at(-1)!
    }),
  ]
}

const ADDRESS = 'zip_code street_name street_number neighborhood city federal_unit'.split(' ')

function missingAddress(payer: Resource): string[] {
  const address = (payer['address'] ?? {}) as Resource
  return ADDRESS.filter((field) => !address[field])
}

function search(simulator: Simulator, query: URLSearchParams): Resource {
  const wanted = ['external_reference', 'status', 'payment_method_id', 'id']
  const found = [...simulator.charges.values()]
    .filter((charge) => charge.provider === 'mercadopago')
    .map((charge) => charge.resource)
    .filter((item) =>
      wanted.every((key) => !query.has(key) || String(item[key]) === query.get(key)),
    )
  if (query.get('criteria') !== 'asc') found.reverse()
  const limit = Math.max(Number(query.get('limit') ?? 30) || 30, 1)
  const offset = Math.max(Number(query.get('offset') ?? 0) || 0, 0)
  return {
    paging: { total: found.length, limit, offset },
    results: found.slice(offset, offset + limit),
  }
}

function isUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return false
  try {
    return Boolean(webhookUrl(value))
  } catch {
    return false
  }
}
