import { randomInt, randomUUID } from 'node:crypto'
import * as mercadopago from './mercadopago.ts'
import type { Simulator } from './simulator.ts'
import { ApiError, cents, isAmount, text, webhookUrl, type Charge, type Resource } from './types.ts'

/** What the customer can do on the checkout page, and the payment type it needs. */
const CHOICES = {
  pix: 'bank_transfer',
  card: 'credit_card',
  'card-refused': 'credit_card',
  boleto: 'ticket',
} as const
export type Choice = keyof typeof CHOICES
export const isChoice = (value: unknown): value is Choice =>
  typeof value === 'string' && Object.hasOwn(CHOICES, value)

const RETURNS = ['success', 'pending', 'failure'] as const

interface Preference {
  resource: Resource
  total: number
  title: string
  order: number
}

interface State {
  preferences: Map<string, Preference>
  warned: boolean
}
/** Tied to the charges, so a reset forgets the preferences too. */
const states = new WeakMap<Simulator['charges'], State>()

function stateOf({ charges }: Simulator): State {
  let state = states.get(charges)
  if (!state) states.set(charges, (state = { preferences: new Map(), warned: false }))
  return state
}

const fail = (status: number, message: string, error: string) =>
  new ApiError(status, { message, error, status, cause: null })

export function handle(
  simulator: Simulator,
  { method, path, query, headers, body }: mercadopago.ApiRequest,
): [number, unknown] | undefined {
  const [, , , id = '', extra] = path.split('/')
  if (extra) return undefined
  if (!/^Bearer \S+/.test(String(headers['authorization'] ?? ''))) {
    throw fail(401, 'access denied.', 'invalid_access_token')
  }
  const state = stateOf(simulator)
  if (id === 'search') return method === 'GET' ? [200, search(state, query)] : undefined
  if (!id && method === 'POST') {
    const created = randomUUID()
    const resource: Resource = {
      ...build(simulator, body),
      id: `${mercadopago.COLLECTOR}-${created}`,
      client_id: '1234567890123456',
      collector_id: mercadopago.COLLECTOR,
      date_created: mercadopago.date(Date.now()),
      site_id: 'MLB',
    }
    // The browser of this computer opens it, even when the app runs inside a container.
    const host = String(headers['host']).replace('host.docker.internal', 'localhost')
    const link = `http://${host}/checkout/pagar?pref_id=${String(resource['id'])}`
    Object.assign(resource, { init_point: link, sandbox_init_point: link })
    state.preferences.set(String(resource['id']), {
      resource,
      order: 20_000_000_000 + randomInt(1_000_000_000),
      ...summary(resource),
    })
    return [200, resource]
  }
  const preference = state.preferences.get(id)
  if (!id || (method !== 'GET' && method !== 'PUT')) return undefined
  if (!preference) throw fail(404, 'preference_id not found.', 'invalid_id')
  if (method === 'PUT') {
    const { id: same, init_point, sandbox_init_point } = preference.resource
    const merged = build(simulator, { ...preference.resource, ...body })
    Object.assign(preference.resource, merged, { id: same, init_point, sandbox_init_point })
    Object.assign(preference, summary(preference.resource))
  }
  return [200, preference.resource]
}

/** The search returns a summary of each preference, not the whole of it. */
function search({ preferences }: State, query: URLSearchParams): Resource {
  const wanted = ['external_reference', 'site_id', 'marketplace', 'sponsor_id']
  const found = [...preferences.values()]
    .map(({ resource }) => resource)
    .filter((item) => wanted.every((key) => !query.has(key) || text(item[key]) === query.get(key)))
    .reverse()
  const limit = Math.max(Math.trunc(Number(query.get('limit'))) || 30, 1)
  const offset = Math.max(Math.trunc(Number(query.get('offset'))) || 0, 0)
  const elements = found.slice(offset, offset + limit)
  return {
    elements: elements.map((item) => ({
      id: item['id'],
      client_id: item['client_id'],
      collector_id: item['collector_id'],
      date_created: item['date_created'],
      expiration_date_from: item['expiration_date_from'],
      expiration_date_to: item['expiration_date_to'],
      expires: item['expires'],
      external_reference: item['external_reference'],
      items: (item['items'] as Resource[]).map(({ title }) => text(title)),
      live_mode: false,
      marketplace: item['marketplace'],
      operation_type: item['operation_type'],
      payer_email: text((item['payer'] as Resource | null)?.['email']),
      site_id: item['site_id'],
      sponsor_id: item['sponsor_id'] ?? null,
    })),
    next_offset: offset + elements.length,
    total: found.length,
  }
}

function build(simulator: Simulator, input: Resource): Resource {
  const items = input['items']
  if (!Array.isArray(items) || !items.length) throw fail(400, 'items needed', 'invalid_items')
  for (const item of items as Resource[]) {
    if (!isAmount(item?.['unit_price'])) throw fail(400, 'unit_price invalid.', 'invalid_items')
    if (!Number.isInteger(item['quantity']) || Number(item['quantity']) < 1) {
      throw fail(400, 'quantity invalid.', 'invalid_items')
    }
  }
  const back = (input['back_urls'] ?? {}) as Resource
  for (const name of RETURNS) {
    const url = back[name]
    // Apps use addresses such as myapp://paid. Only the ones that run code are refused.
    const bad = typeof url !== 'string' || !URL.canParse(url) || /^(javascript|data):/i.test(url)
    if (url && bad) throw fail(400, 'back_urls invalid. Wrong format.', 'invalid_back_urls')
  }
  if (input['auto_return'] && !back['success']) {
    throw fail(400, 'auto_return invalid. back_url.success must be defined', 'invalid_auto_return')
  }
  for (const name of ['expiration_date_from', 'expiration_date_to']) {
    if (input[name] && Number.isNaN(Date.parse(String(input[name])))) {
      throw fail(400, `${name} invalid.`, `invalid_${name}`)
    }
  }
  warn(simulator, back)
  return {
    additional_info: '',
    auto_return: '',
    binary_mode: false,
    expires: false,
    expiration_date_from: null,
    expiration_date_to: null,
    external_reference: '',
    marketplace: 'NONE',
    marketplace_fee: 0,
    metadata: {},
    notification_url: null,
    operation_type: 'regular_payment',
    payer: {},
    payment_methods: {},
    shipments: {},
    statement_descriptor: '',
    ...input,
    back_urls: { success: '', pending: '', failure: '', ...back },
  }
}

/** Works here, but not in production. Said once, because it is normal during development. */
function warn(simulator: Simulator, back: Resource): void {
  const state = stateOf(simulator)
  const local = Object.values(back).some((url) => /^http:/i.test(text(url)))
  if (!local || state.warned) return
  state.warned = true
  simulator.hint(
    '',
    'Aqui as back_urls com http funcionam. No Mercado Pago de verdade elas são descartadas: ' +
      'use https e um domínio seu.',
  )
}

function summary(resource: Resource): Pick<Preference, 'total' | 'title'> {
  const items = resource['items'] as Resource[]
  const shipping = Number((resource['shipments'] as Resource | null)?.['cost'] ?? 0) || 0
  const sum = items.reduce(
    (total, item) => total + Number(item['unit_price']) * Number(item['quantity']),
    shipping,
  )
  return { total: cents(sum), title: text(items[0]!['title']) || 'Compra de teste' }
}

function find(simulator: Simulator, id: string): Preference {
  const preference = stateOf(simulator).preferences.get(id)
  if (preference) return preference
  throw new ApiError(404, {
    message: 'Este link de pagamento não existe mais. Gere outro na sua loja.',
  })
}

function choices({ resource }: Preference): Choice[] {
  const { excluded_payment_types: types } = (resource['payment_methods'] ?? {}) as Resource
  const excluded = new Set(Array.isArray(types) ? types.map((type: Resource) => type?.['id']) : [])
  return (Object.keys(CHOICES) as Choice[]).filter((choice) => !excluded.has(CHOICES[choice]))
}

function expired({ resource }: Preference): boolean {
  const end = resource['expiration_date_to']
  return resource['expires'] === true && Boolean(end) && Date.parse(String(end)) < Date.now()
}

/** The customer picked a way to pay on the checkout page. */
export function pay(simulator: Simulator, id: string, choice: Choice): Charge {
  const preference = find(simulator, id)
  const { resource, total, title, order } = preference
  if (expired(preference)) throw new Error('Este link de pagamento venceu.')
  if (!choices(preference).includes(choice)) throw new Error('A loja não aceita este meio.')
  const card = choice === 'card' || choice === 'card-refused'
  const payer = (resource['payer'] ?? {}) as Resource
  const webhook = notificationUrl(resource['notification_url'])
  const charge = mercadopago.createCharge(
    {
      transaction_amount: total,
      payment_method_id: card ? 'master' : choice === 'boleto' ? 'bolbradesco' : 'pix',
      ...(card && { token: 'checkout' }),
      description: title,
      external_reference: resource['external_reference'] || null,
      metadata: resource['metadata'],
      statement_descriptor: resource['statement_descriptor'] || null,
      additional_info: { items: resource['items'] },
      payer: { ...payer, email: text(payer['email']) || 'cliente@exemplo.com.br' },
      ...(webhook && { notification_url: webhook }),
    },
    choice === 'card-refused' ? 'OTHE' : 'APRO',
  )
  charge.resource['order'] = { id: String(order), type: 'mercadopago' }
  void simulator.add(charge)
  if (resource['notification_url'] && !webhook) {
    simulator.hint(charge.key, 'A notification_url da preferência não é um endereço válido.')
  }
  return charge
}

function notificationUrl(value: unknown): string {
  try {
    return value ? webhookUrl(text(value)) : ''
  } catch {
    return ''
  }
}

/** Everything the checkout page shows. */
export function view(simulator: Simulator, id: string, key = '') {
  const preference = find(simulator, id)
  const { resource, total } = preference
  const charge = simulator.charges.get(key)
  return {
    total,
    items: (resource['items'] as Resource[]).map((item) => ({
      title: text(item['title']) || 'Item',
      quantity: Number(item['quantity']),
      price: cents(Number(item['unit_price']) * Number(item['quantity'])),
    })),
    shipping: Number((resource['shipments'] as Resource | null)?.['cost'] ?? 0) || 0,
    choices: expired(preference) ? [] : choices(preference),
    expired: expired(preference),
    payment: charge && {
      key: charge.key,
      id: charge.id,
      method: charge.method,
      status: charge.status,
      pix: charge.pix,
      back: returnUrl(preference, charge),
      // Only an approved card goes back by itself, says the documentation.
      auto: Boolean(resource['auto_return']) && charge.method === 'card' && isPaid(charge),
    },
  }
}

const isPaid = ({ status }: Charge) => status === 'paid'

function returnUrl({ resource, order }: Preference, charge: Charge): string {
  const outcome: (typeof RETURNS)[number] = isPaid(charge)
    ? 'success'
    : charge.status === 'waiting'
      ? 'pending'
      : 'failure'
  const back = text((resource['back_urls'] as Resource)[outcome])
  if (!back) return ''
  const url = new URL(back)
  const status = String(charge.resource['status'])
  const values = {
    collection_id: charge.id,
    collection_status: status,
    payment_id: charge.id,
    status,
    external_reference: charge.reference || 'null',
    payment_type: String(charge.resource['payment_type_id']),
    merchant_order_id: String(order),
    preference_id: String(resource['id']),
    site_id: 'MLB',
    processing_mode: 'aggregator',
    merchant_account_id: 'null',
  }
  for (const [name, value] of Object.entries(values)) url.searchParams.set(name, value)
  return url.href
}
