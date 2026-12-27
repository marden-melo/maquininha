import { randomBytes, randomInt } from 'node:crypto'
import * as automatic from './automatic.ts'
import type { ApiRequest } from './mercadopago.ts'
import { pixCode, qrPng } from './pix.ts'
import type { Simulator } from './simulator.ts'
import {
  ApiError,
  cents,
  isAmount,
  text,
  type Charge,
  type Method,
  type Resource,
  type Status,
} from './types.ts'

/** Asaas answers in Brasília time, without an offset. */
const local = (time: number) => new Date(time - 3 * 3_600_000).toISOString()
export const day = (time: number) => local(time).slice(0, 10)
export const moment = (time: number) => local(time).slice(0, 19).replace('T', ' ')

export const fail = (status: number, code: string, description: string) =>
  new ApiError(status, { errors: [{ code, description }] })

const newId = (prefix: string, size = 8) => prefix + randomBytes(size).toString('hex')

const METHODS = new Map<unknown, Method>([
  ['PIX', 'pix'],
  ['UNDEFINED', 'pix'],
  ['BOLETO', 'boleto'],
  ['CREDIT_CARD', 'card'],
])
const EVENTS: Record<Status, string> = {
  waiting: 'PAYMENT_UPDATED',
  paid: 'PAYMENT_RECEIVED',
  refused: 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED',
  refunded: 'PAYMENT_REFUNDED',
  cancelled: 'PAYMENT_DELETED',
  expired: 'PAYMENT_OVERDUE',
}

/** A CPF has 11 digits. A CNPJ has 12 digits or capital letters, then 2 check digits. */
const DOCUMENT = /^(?:\d{11}|[\dA-Z]{12}\d{2})$/

/** The document without its punctuation, and the kind of person it belongs to. */
function documentOf(value: unknown): Resource {
  const cpfCnpj = String(value ?? '').replace(/[^\dA-Za-z]/g, '')
  if (!DOCUMENT.test(cpfCnpj)) {
    throw fail(400, 'invalid_cpfCnpj', 'O CPF ou CNPJ informado é inválido.')
  }
  return { cpfCnpj, personType: cpfCnpj.length === 11 ? 'FISICA' : 'JURIDICA' }
}

/** Rejects days that do not exist, such as 2099-02-31. */
export function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const time = Date.parse(value)
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value)
}

export function createCharge(input: Resource): Charge {
  const { customer, billingType, value: given, dueDate } = input
  if (typeof customer !== 'string' || !customer) {
    throw fail(400, 'invalid_customer', 'Customer inválido ou não informado.')
  }
  const method = METHODS.get(billingType)
  if (!method) throw fail(400, 'invalid_billingType', 'O campo billingType deve ser informado.')
  if (!isAmount(given)) {
    throw fail(400, 'invalid_value', 'O campo value deve ser informado.')
  }
  const value = cents(given)
  if (!isDay(dueDate)) {
    throw fail(400, 'invalid_dueDate', 'O campo dueDate deve ser informado.')
  }
  if (Number(input['installmentCount'] ?? 1) > 1) {
    throw fail(501, 'not_implemented', 'A maquininha ainda não simula parcelamento.')
  }
  const now = Date.now()
  if (dueDate < day(now)) {
    throw fail(400, 'invalid_dueDate', 'Não é permitido data de vencimento inferior a hoje.')
  }
  const id = newId('pay_')
  const card = input['creditCard'] as Resource | undefined
  const paid = method === 'card' && Boolean(card ?? input['creditCardToken'])
  const invoice = String(randomInt(10_000_000, 99_999_999))
  const resource: Resource = {
    object: 'payment',
    id,
    dateCreated: day(now),
    customer,
    checkoutSession: null,
    paymentLink: null,
    value,
    netValue: value,
    originalValue: null,
    interestValue: null,
    description: input['description'] ?? null,
    billingType,
    confirmedDate: paid ? day(now) : null,
    creditCard: card
      ? {
          creditCardNumber: String(card['number'] ?? '')
            .replace(/\D/g, '')
            .slice(-4),
          creditCardBrand: 'VISA',
          creditCardToken: newId('', 16),
        }
      : null,
    pixTransaction: null,
    status: paid ? 'CONFIRMED' : 'PENDING',
    dueDate,
    originalDueDate: dueDate,
    paymentDate: null,
    clientPaymentDate: paid ? day(now) : null,
    installmentNumber: null,
    invoiceUrl: `https://sandbox.asaas.com/i/${id.slice(4)}`,
    invoiceNumber: invoice,
    externalReference: input['externalReference'] ?? null,
    deleted: false,
    anticipated: false,
    anticipable: false,
    creditDate: null,
    estimatedCreditDate: null,
    transactionReceiptUrl: null,
    nossoNumero: method === 'boleto' ? invoice : null,
    bankSlipUrl: method === 'boleto' ? `https://sandbox.asaas.com/b/pdf/${id.slice(4)}` : null,
    discount: input['discount'] ?? {
      value: 0,
      limitDate: null,
      dueDateLimitDays: 0,
      type: 'FIXED',
    },
    fine: input['fine'] ?? { value: 0, type: 'FIXED' },
    interest: input['interest'] ?? { value: 0, type: 'PERCENTAGE' },
    postalService: false,
    refunds: null,
  }
  return {
    key: `asaas:${id}`,
    provider: 'asaas',
    id,
    amount: value,
    refunded: 0,
    description: text(input['description']),
    reference: text(input['externalReference']),
    payer: customer,
    method,
    status: paid ? 'paid' : 'waiting',
    createdAt: now,
    pix: method === 'card' ? '' : pixCode(value, id),
    webhook: '',
    resource,
  }
}

const CASH = 'RECEIVED_IN_CASH'

/** Asaas confirms these first and hands the money over later. The rest is received at once. */
const confirms = ({ method, recurring, resource }: Charge) =>
  resource['billingType'] !== CASH && (method === 'card' || Boolean(recurring))

export function change(charge: Charge, status: Status, amount: number): void {
  const { resource } = charge
  const today = day(Date.now())
  charge.status = status
  if (status === 'paid') {
    const later = confirms(charge)
    resource['status'] = later ? 'CONFIRMED' : 'RECEIVED'
    resource['confirmedDate'] = today
    resource['clientPaymentDate'] = today
    if (resource['billingType'] === 'UNDEFINED') resource['billingType'] = 'PIX'
    if (!later) {
      resource['paymentDate'] = today
      resource['creditDate'] = today
    }
    if (resource['billingType'] === 'PIX') resource['pixTransaction'] = newId('')
  } else if (status === 'expired') {
    resource['status'] = 'OVERDUE'
  } else if (status === 'cancelled') {
    resource['deleted'] = true
  } else if (status === 'refunded') {
    charge.refunded = cents(charge.refunded + amount)
    const total = charge.refunded >= charge.amount
    if (total) resource['status'] = 'REFUNDED'
    else charge.status = 'paid'
    const previous = (resource['refunds'] ?? []) as Resource[]
    resource['refunds'] = [
      ...previous,
      { dateCreated: moment(Date.now()), status: 'DONE', value: amount, description: null },
    ]
  }
}

export const eventId = () => `${newId('evt_', 16)}&${randomInt(1_000_000)}`

const envelope = (event: string, charge: Pick<Charge, 'resource'>) => ({
  event,
  body: {
    id: eventId(),
    event,
    dateCreated: moment(Date.now()),
    payment: structuredClone(charge.resource),
  },
})

export const createdNotice = (charge: Charge) => {
  const draft = envelope('PAYMENT_CREATED', charge)
  if (charge.status === 'paid') draft.body.payment['status'] = 'PENDING'
  return draft
}

export function notice(charge: Charge) {
  if (charge.status === 'paid' && charge.refunded) {
    return envelope('PAYMENT_PARTIALLY_REFUNDED', charge)
  }
  if (charge.status === 'paid' && confirms(charge)) {
    return envelope('PAYMENT_CONFIRMED', charge)
  }
  return envelope(EVENTS[charge.status], charge)
}

/**
 * A boleto is confirmed when it is paid and received when the money arrives, so the app gets two
 * notices about the same payment. https://docs.asaas.com/docs/webhook-para-cobrancas
 */
export function earlier({ status, refunded, resource }: Charge) {
  if (status !== 'paid' || refunded || resource['billingType'] !== 'BOLETO') return []
  const payment = { ...resource, status: 'CONFIRMED', paymentDate: null, creditDate: null }
  return [envelope('PAYMENT_CONFIRMED', { resource: payment })]
}

const customers = new WeakMap<Simulator, Map<string, Resource>>()

export function handle(simulator: Simulator, request: ApiRequest): [number, unknown] | undefined {
  const { method, query, headers, body } = request
  if (!headers['access_token']) {
    throw fail(
      401,
      'access_token_not_found',
      'O cabeçalho de autenticação "access_token" não foi encontrado.',
    )
  }
  const [, collection, id = '', action = '', extra = ''] = request.path
    .replace(/^\/v3/, '')
    .split('/')

  if (collection === 'pix' && id === 'automatic') {
    return automatic.handle(simulator, request, request.path.split('/').slice(4))
  }
  if (collection === 'customers') return handleCustomer(simulator, request, id)
  const sandbox = collection === 'sandbox' && id === 'payment' && extra === 'confirm'
  if (collection !== 'payments' && !sandbox) return undefined

  if (!id && method === 'POST') {
    checkCustomer(simulator, body['customer'])
    if (body['pixAutomaticAuthorizationId']) return automatic.handleCharge(simulator, body)
    const charge = createCharge(body)
    void simulator.add(charge)
    return [200, charge.resource]
  }
  if (!id && method === 'GET') {
    const all = [...simulator.charges.values()]
      .filter((charge) => charge.provider === 'asaas')
      .map((charge) => charge.resource)
      .reverse()
    return [200, list(all, query, ['customer', 'status', 'billingType', 'externalReference'])]
  }

  const charge = simulator.charges.get(`asaas:${sandbox ? action : id}`)
  if (!charge) throw new ApiError(404, {})
  if (sandbox && method === 'POST') {
    if (!simulator.actions(charge).includes('pay')) {
      throw fail(400, 'invalid_action', 'Esta cobrança não está aguardando pagamento.')
    }
    simulator.change(charge, 'paid')
    void simulator.notify(charge)
    return [200, charge.resource]
  }
  if (method === 'GET') {
    if (action === 'pixQrCode') {
      if (!charge.pix) throw fail(400, 'invalid_action', 'Esta cobrança não pode ser paga com Pix.')
      return [
        200,
        {
          encodedImage: qrPng(charge.pix),
          payload: charge.pix,
          expirationDate: `${String(charge.resource['dueDate'])} 23:59:59`,
          description: charge.description || null,
        },
      ]
    }
    if (action && action !== 'status') return undefined
    simulator.consulted(charge)
    return [200, action ? { status: charge.resource['status'] } : charge.resource]
  }
  if (method === 'DELETE' && !action) {
    if (!simulator.actions(charge).includes('cancel')) {
      throw fail(400, 'invalid_action', 'Só é possível remover cobranças pendentes ou vencidas.')
    }
    simulator.change(charge, 'cancelled')
    void simulator.notify(charge)
    return [200, { deleted: true, id: charge.id }]
  }
  if (method === 'POST' && action === 'receiveInCash') {
    if (!simulator.actions(charge).includes('pay')) {
      throw fail(400, 'invalid_action', 'Esta cobrança não está aguardando pagamento.')
    }
    charge.resource['billingType'] = CASH
    simulator.change(charge, 'paid')
    charge.resource['status'] = CASH
    void simulator.notify(charge)
    return [200, charge.resource]
  }
  if (method === 'POST' && action === 'refund') {
    if (charge.status !== 'paid') {
      throw fail(
        400,
        'invalid_action',
        'Só é possível estornar cobranças recebidas ou confirmadas.',
      )
    }
    const left = cents(charge.amount - charge.refunded)
    const given = body['value'] ?? left
    const amount = isAmount(given) ? cents(given) : 0
    if (!amount || amount > left) {
      throw fail(400, 'invalid_value', 'O valor do estorno é inválido.')
    }
    simulator.change(charge, 'refunded', amount)
    void simulator.notify(charge)
    return [200, charge.resource]
  }
  return undefined
}

/** Ids from an earlier run are welcome: the simulator forgets everything when it stops. */
export function checkCustomer(simulator: Simulator, value: unknown): void {
  const customer = String(value)
  if (customersOf(simulator).has(customer) || /^cus_\d{6,}$/.test(customer)) return
  throw fail(400, 'invalid_customer', 'Customer inválido ou não informado.')
}

function customersOf(simulator: Simulator): Map<string, Resource> {
  let all = customers.get(simulator)
  if (!all) customers.set(simulator, (all = new Map()))
  return all
}

function handleCustomer(
  simulator: Simulator,
  { method, query, body }: ApiRequest,
  id: string,
): [number, unknown] | undefined {
  const all = customersOf(simulator)
  if (!id && method === 'GET') {
    return [
      200,
      list([...all.values()].reverse(), query, ['cpfCnpj', 'email', 'externalReference', 'name']),
    ]
  }
  if (!id && method === 'POST') {
    if (!body['name']) throw fail(400, 'invalid_name', 'O campo name deve ser informado.')
    const document = documentOf(body['cpfCnpj'])
    const customer: Resource = {
      object: 'customer',
      id: `cus_${String(randomInt(1_000_000_000)).padStart(12, '0')}`,
      dateCreated: day(Date.now()),
      email: null,
      phone: null,
      mobilePhone: null,
      externalReference: null,
      notificationDisabled: false,
      ...body,
      ...document,
      deleted: false,
    }
    all.set(String(customer['id']), customer)
    return [200, customer]
  }
  const customer = all.get(id)
  if (!customer) throw new ApiError(404, {})
  if (method === 'GET') return [200, customer]
  if (method === 'PUT' || method === 'POST') {
    const document = 'cpfCnpj' in body ? documentOf(body['cpfCnpj']) : {}
    return [200, Object.assign(customer, body, document, { id })]
  }
  return undefined
}

export function list(items: Resource[], query: URLSearchParams, filters: string[]): Resource {
  const found = items.filter((item) =>
    filters.every((key) => !query.has(key) || String(item[key]) === query.get(key)),
  )
  const limit = Math.min(Math.max(Number(query.get('limit') ?? 10) || 10, 1), 100)
  const offset = Math.max(Number(query.get('offset') ?? 0) || 0, 0)
  return {
    object: 'list',
    hasMore: offset + limit < found.length,
    totalCount: found.length,
    limit,
    offset,
    data: found.slice(offset, offset + limit),
  }
}
