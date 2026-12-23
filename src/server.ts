import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isIP, type AddressInfo } from 'node:net'
import * as asaas from './asaas.ts'
import * as automatic from './automatic.ts'
import { check } from './check.ts'
import * as checkout from './checkout.ts'
import * as mercadopago from './mercadopago.ts'
import { qrPng } from './pix.ts'
import { isProvider, sign, Simulator, type Action } from './simulator.ts'
import {
  ApiError,
  SCENARIOS,
  text,
  webhookUrl,
  type Options,
  type Resource,
  type Scenario,
} from './types.ts'
import { VERSION } from './version.ts'

const PANEL = new URL('../panel/', import.meta.url)
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/painel': ['index.html', 'text/html; charset=utf-8'],
  '/checkout/pagar': ['checkout.html', 'text/html; charset=utf-8'],
  '/checkout.css': ['checkout.css', 'text/css; charset=utf-8'],
  '/checkout.js': ['checkout.js', 'text/javascript; charset=utf-8'],
  '/panel.css': ['panel.css', 'text/css; charset=utf-8'],
  '/panel.js': ['panel.js', 'text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/instrument-sans.woff2': ['instrument-sans.woff2', 'font/woff2'],
  '/sometype-mono.woff2': ['sometype-mono.woff2', 'font/woff2'],
}
const ACTIONS: Action[] = ['pay', 'refuse', 'refund', 'expire', 'cancel']
const DEMO_SHOP = '/loja-exemplo'
const MAX_BODY = 1_000_000
/** The panel gets the whole state on every change, so it only shows the latest. */
const MAX_SHOWN = 200

export interface StartOptions extends Options {
  /** 0 picks a free port. */
  port?: number
  host?: string
  /** Without a webhook, sends the notices to a small shop inside the simulator. */
  demo?: boolean
}

export interface Maquininha {
  url: string
  simulator: Simulator
  close(): Promise<void>
}

export async function start(options: StartOptions = {}): Promise<Maquininha> {
  const { port = 4040, host = '127.0.0.1', demo = false, ...rest } = options
  for (const key of ['webhook', 'asaasWebhook'] as const) {
    if (rest[key]) rest[key] = webhookUrl(rest[key])
  }
  const simulator = new Simulator(rest)
  const server = createServer((request, response) => {
    void route(simulator, request, response, host).catch((error: unknown) => {
      if (response.headersSent) return response.destroy()
      if (error instanceof ApiError) return json(response, error.status, error.body)
      json(response, 500, { message: (error as Error).message })
    })
  })
  await listen(server, port, host)
  const actual = (server.address() as AddressInfo).port
  const local = ['127.0.0.1', '0.0.0.0', '::'].includes(host)
  const url = `http://${local ? 'localhost' : isIP(host) === 6 ? `[${host}]` : host}:${actual}`
  if (demo && !simulator.settings.webhook && !simulator.settings.asaasWebhook) {
    simulator.settings.webhook = url + DEMO_SHOP
  }
  return {
    url,
    simulator,
    close: () =>
      new Promise((resolve) => {
        simulator.close()
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

async function route(
  simulator: Simulator,
  request: IncomingMessage,
  response: ServerResponse,
  host: string,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const path = url.pathname.replace(/^\/api(?=\/v3\/)/, '').replace(/(.)\/$/, '$1')
  const method = request.method ?? 'GET'

  guardHost(request, host)
  if (path.startsWith('/_/')) {
    guardOrigin(request)
    return panelApi(simulator, method, path.slice(3), request, response)
  }
  const file = FILES[path]
  if (file && method === 'GET') return sendFile(response, ...file)

  if (path === DEMO_SHOP && method === 'POST') {
    await readBody(request)
    const trusted = demoShopTrusts(simulator, request, url.searchParams.get('data.id') ?? '')
    return json(response, trusted ? 200 : 401, {})
  }

  const provider = path.startsWith('/v1/')
    ? mercadopago
    : path.startsWith('/v3/')
      ? asaas
      : /^\/checkout\/preferences(\/|$)/.test(path)
        ? checkout
        : null
  const result = provider?.handle(simulator, {
    method,
    path,
    query: url.searchParams,
    headers: request.headers,
    body: await readBody(request),
  })
  if (result) return json(response, ...result)
  json(response, 501, {
    message: `A maquininha ainda não simula ${method} ${path}.`,
    error: 'not_implemented',
    status: 501,
    cause: [],
    errors: [
      { code: 'not_implemented', description: `A maquininha ainda não simula ${method} ${path}.` },
    ],
  })
}

/** The example shop does what yours should: it only trusts notices with the right signature. */
function demoShopTrusts(simulator: Simulator, { headers }: IncomingMessage, id: string): boolean {
  const { asaasToken, mercadopagoSecret } = simulator.settings
  const token = headers['asaas-access-token']
  if (token) return token === asaasToken
  const [, ts = '', v1] = /^ts=(\d+),v1=(\w+)$/.exec(String(headers['x-signature'])) ?? []
  return v1 === sign(mercadopagoSecret, id, String(headers['x-request-id']), ts)
}

/**
 * A website can point its own domain at this computer and talk to local servers through the
 * browser. Such a request carries that domain, so only names it could not own are accepted.
 */
function guardHost(request: IncomingMessage, host: string): void {
  const asked = (request.headers.host ?? '').replace(/:\d+$/, '').toLowerCase()
  const name = asked.replace(/^\[|\]$/g, '')
  const safe = !name.includes('.') || name.endsWith('.localhost') || name === 'host.docker.internal'
  if (safe || isIP(name) || name === host.toLowerCase()) return
  const message = `A maquininha não atende pelo nome "${name}". Use o endereço que o terminal mostrou.`
  throw new ApiError(403, {
    message,
    error: 'forbidden',
    status: 403,
    cause: [],
    errors: [{ code: 'forbidden', description: message }],
  })
}

/** Keeps other websites open in the same browser away from the panel's controls. */
function guardOrigin({ headers }: IncomingMessage): void {
  if (!headers.origin || headers.origin.replace(/^https?:\/\//, '') === headers.host) return
  throw new ApiError(403, { message: 'Abra o painel pelo endereço que o terminal mostrou.' })
}

async function panelApi(
  simulator: Simulator,
  method: string,
  path: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (path === 'state' && method === 'GET') return json(response, 200, snapshot(simulator))
  if (path === 'events' && method === 'GET') return stream(simulator, response)
  if (path.startsWith('qr/') && method === 'GET') {
    const key = decodeURIComponent(path.slice(3))
    const charge = simulator.charges.get(key) ?? simulator.authorizations.get(key)
    if (!charge?.pix) return json(response, 404, { message: 'Não encontrado.' })
    response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-cache' })
    return void response.end(Buffer.from(qrPng(charge.pix), 'base64'))
  }
  if (path.startsWith('checkout/') && method === 'GET') {
    const [, id = '', key] = path.split('/').map(decodeURIComponent)
    return json(response, 200, checkout.view(simulator, id, key))
  }
  if (method !== 'POST') return json(response, 404, { message: 'Não encontrado.' })

  if (!/^application\/json/.test(request.headers['content-type'] ?? '')) {
    return json(response, 415, { message: 'Envie JSON.' })
  }
  const body = await readBody(request)
  const [what, id = '', action] = path.split('/').map(decodeURIComponent)
  try {
    if (what === 'charges' && !id) {
      const charge = sample(simulator, body)
      void simulator.add(charge)
      return json(response, 201, { key: charge.key })
    }
    const scenario = SCENARIOS.includes(body['scenario'] as Scenario)
      ? (body['scenario'] as Scenario)
      : 'normal'
    if (what === 'authorizations' && !id) {
      const authorization = sampleAuthorization(body)
      void simulator.authorize(authorization)
      return json(response, 201, { key: authorization.key })
    }
    if (what === 'authorizations' && automatic.STEPS.includes(action as automatic.Step)) {
      void (await settled(simulator.advance(id, action as automatic.Step, scenario)))
      return json(response, 202, {})
    }
    if (what === 'charges' && ACTIONS.includes(action as Action)) {
      void (await settled(simulator.act(id, action as Action, scenario)))
      return json(response, 202, {})
    }
    if (what === 'checkout' && checkout.isChoice(action)) {
      const charge = checkout.pay(simulator, id, action)
      return json(response, 201, { key: charge.key })
    }
    if (what === 'notices' && action === 'resend') {
      void (await settled(simulator.resend(Number(id))))
      return json(response, 202, {})
    }
    if (what === 'settings') {
      for (const key of ['webhook', 'asaasWebhook'] as const) {
        const value = body[key]
        if (value === undefined) continue
        simulator.settings[key] = value === '' ? '' : webhookUrl(String(value))
      }
      simulator.emit('change')
      return json(response, 200, snapshot(simulator))
    }
    if (what === 'check') {
      const provider = isProvider(body['provider']) ? body['provider'] : 'mercadopago'
      const webhook = text(body['webhook'])
      const result = await check(simulator, provider, webhook && webhookUrl(webhook))
      return json(response, 200, result)
    }
    if (what === 'reset') {
      simulator.reset()
      return json(response, 200, {})
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    return json(response, 400, { message: (error as Error).message })
  }
  json(response, 404, { message: 'Não encontrado.' })
}

/** Reports an invalid request at once, without waiting for the app to answer the notice. */
function settled(task: Promise<unknown>): Promise<unknown> {
  return Promise.race([task, new Promise((resolve) => setImmediate(resolve))])
}

function amountOf(body: Resource): number {
  const amount = Number(body['amount'] ?? 49.9)
  if (!(amount > 0) || amount > 1_000_000) throw new Error('Informe um valor maior que zero.')
  return mercadopago.cents(amount)
}

/** A monthly plan, with the retries turned on so that the panel can show them. */
export function sampleAuthorization(body: Resource): automatic.Authorization {
  const value = amountOf(body)
  return automatic.createAuthorization({
    frequency: 'MONTHLY',
    contractId: `TESTE-${Date.now()}`,
    startDate: asaas.day(Date.now()),
    customerId: 'cus_000000000001',
    description: 'Assinatura de teste',
    value,
    retryPolicy: 'ALLOW_THREE_IN_SEVEN_DAYS',
    immediateQrCode: { expirationSeconds: 3600, originalValue: value },
  })
}

export function sample(simulator: Simulator, body: Resource) {
  const amount = amountOf(body)
  const description = text(body['description']) || 'Pedido de teste'
  if (body['provider'] !== 'asaas') {
    return mercadopago.createCharge({
      transaction_amount: amount,
      payment_method_id: 'pix',
      description,
      external_reference: text(body['reference']),
      payer: { email: 'cliente@exemplo.com.br' },
    })
  }
  const today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10)
  return asaas.createCharge({
    customer: 'cus_000000000001',
    billingType: 'PIX',
    value: amount,
    dueDate: today,
    description,
    externalReference: text(body['reference']),
  })
}

export function snapshot(simulator: Simulator) {
  const { webhook, asaasWebhook, lateMs, mercadopagoSecret, asaasToken } = simulator.settings
  return {
    version: VERSION,
    settings: { webhook, asaasWebhook, lateMs, mercadopagoSecret, asaasToken },
    charges: [...simulator.charges.values()]
      .slice(-MAX_SHOWN)
      .reverse()
      .map((charge) => ({
        key: charge.key,
        provider: charge.provider,
        id: charge.id,
        amount: charge.amount,
        refunded: charge.refunded,
        description: charge.description,
        reference: charge.reference,
        payer: charge.payer,
        method: charge.method,
        status: charge.status,
        actions: simulator.actions(charge),
        createdAt: charge.createdAt,
        pix: charge.pix,
        webhook: simulator.webhookFor(charge),
        authorization: charge.authorization,
      })),
    authorizations: [...simulator.authorizations.values()]
      .slice(-MAX_SHOWN)
      .reverse()
      .map((authorization) => view(simulator, authorization)),
    notices: simulator.notices.slice(-MAX_SHOWN).reverse(),
    hints: simulator.hints.toReversed(),
  }
}

/** An authorization as the panel draws it: one leaf for each charge. */
function view(simulator: Simulator, authorization: automatic.Authorization) {
  const { key, provider, id, status, frequency, firstAmount, pix, createdAt } = authorization
  const { contractId, description, finishDate } = authorization.resource
  const scene = simulator.scene(authorization)
  const active = status === 'ACTIVE'
  return {
    key,
    provider,
    id,
    status,
    frequency,
    amount: authorization.amount ?? firstAmount,
    varies: authorization.amount === null,
    firstAmount,
    contractId,
    description,
    finishDate,
    pix,
    createdAt,
    webhook: simulator.webhookFor(authorization),
    steps: simulator.steps(authorization),
    nextDue: active ? automatic.nextDue(scene) : null,
    retry: active ? automatic.retryable(scene)?.dueDate : null,
    leaves: authorization.charges.map((charge) => {
      const { amount, status, resource } = simulator.charges.get(charge)!
      return {
        key: charge,
        amount,
        status,
        dueDate: resource['dueDate'],
        attempts: authorization.instructions
          .filter((item) => item.charge === charge)
          .map(({ dueDate, status, refusalReason }) => ({ dueDate, status, refusalReason })),
      }
    }),
  }
}

function stream(simulator: Simulator, response: ServerResponse): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  })
  let queued = false
  const send = () => {
    if (queued) return
    queued = true
    setImmediate(() => {
      queued = false
      response.write(`data: ${JSON.stringify(snapshot(simulator))}\n\n`)
    })
  }
  send()
  simulator.on('change', send)
  response.on('close', () => simulator.off('change', send))
}

async function sendFile(response: ServerResponse, file: string, type: string): Promise<void> {
  const content = await readFile(new URL(file, PANEL))
  response.writeHead(200, {
    'content-type': type,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy':
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
  })
  response.end(content)
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

async function readBody(request: IncomingMessage): Promise<Resource> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY) throw new ApiError(413, { message: 'Corpo grande demais.' })
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString()
  if (!raw.trim()) return {}
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Resource
  } catch {
    // Falls through to the error below.
  }
  const message = 'O corpo precisa ser um objeto JSON.'
  throw new ApiError(400, {
    message,
    error: 'bad_request',
    status: 400,
    cause: [],
    errors: [{ code: 'invalid_json', description: message }],
  })
}
