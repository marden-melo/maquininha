/**
 * Sends the calls your app makes to Mercado Pago and Asaas to the maquininha instead.
 * Use it with `node --import maquininha/register app.js`. It covers `fetch` and `node:https`,
 * which is what the official Mercado Pago library, axios and most others use. What opens its own
 * connections, such as the `undici` package, is stopped before it leaves.
 */
import http, { type ClientRequest, type RequestOptions } from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { Socket } from 'node:net'
import tls from 'node:tls'

const HOSTS = new Set([
  'api.mercadopago.com',
  'api.asaas.com',
  'api-sandbox.asaas.com',
  'sandbox.asaas.com',
  'www.asaas.com',
])

if (process.env['NODE_ENV'] === 'production') {
  throw new Error('maquininha/register é só para desenvolvimento: NODE_ENV está em "production".')
}

/**
 * A Node.js process that the app opens gets this too. Without it, `spawn('node', ...)` would call
 * the real service.
 */
const load = `--import ${import.meta.url}`
const nodeOptions = process.env['NODE_OPTIONS'] ?? ''
if (!nodeOptions.includes(load)) process.env['NODE_OPTIONS'] = `${nodeOptions} ${load}`.trim()

const target = new URL(process.env['MAQUININHA_URL'] ?? 'http://localhost:4040')
const explain = (cause: unknown) =>
  new Error(`Não encontrei a maquininha em ${target.origin}. Rode "npx maquininha" antes.`, {
    cause,
  })

const isProvider = (hostname: string) => HOSTS.has(hostname.toLowerCase().replace(/\.$/, ''))
const explainOwn = (hostname: string) =>
  new Error(
    `A maquininha barrou uma chamada para ${hostname}: ela só desvia as feitas com fetch ou node:https. Em desenvolvimento, use um deles ou mande a chamada para ${target.origin}.`,
  )

const originalFetch = globalThis.fetch

globalThis.fetch = async (input, init) => {
  const address = input instanceof Request ? input.url : String(input)
  const url = URL.canParse(address) ? new URL(address) : undefined
  if (!url || !isProvider(url.hostname)) return originalFetch(input, init)
  const local = new URL(url.pathname + url.search, target)
  try {
    return await (input instanceof Request
      ? originalFetch(new Request(local, input), init)
      : originalFetch(local, init))
  } catch (error) {
    const { cause } = error as { cause?: NodeJS.ErrnoException }
    // The app's own mistakes, timeouts and cancellations keep their error.
    if (cause?.code !== 'ECONNREFUSED') throw error
    throw explain(error)
  }
}

type Callback = (response: http.IncomingMessage) => void

const originalRequest = https.request

function request(...args: unknown[]): ClientRequest {
  const [first, second] = args
  const address = typeof first === 'string' || first instanceof URL ? new URL(first) : undefined
  const given = (address ? second : first) as RequestOptions | Callback | undefined
  const options: RequestOptions = typeof given === 'object' ? given : {}
  const hostname = options.hostname ?? options.host ?? address?.hostname ?? ''
  if (!isProvider(hostname.replace(/:\d+$/, ''))) {
    return Reflect.apply(originalRequest, https, args) as ClientRequest
  }
  const callback = args.findLast((item) => typeof item === 'function') as Callback | undefined
  const headers = Array.isArray(options.headers)
    ? options.headers
    : Object.fromEntries(
        Object.entries(options.headers ?? {}).filter(([name]) => name.toLowerCase() !== 'host'),
      )
  const call = http.request(
    {
      method: options.method,
      timeout: options.timeout,
      signal: options.signal,
      auth: options.auth,
      path: options.path ?? (address ? address.pathname + address.search : '/'),
      protocol: 'http:',
      hostname: target.hostname.replace(/^\[|\]$/g, ''),
      port: target.port || 80,
      headers,
    },
    callback,
  )
  call.prependOnceListener('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'ECONNREFUSED') error.message = explain(error).message
  })
  return call
}

https.request = request as typeof https.request
https.get = ((...args: unknown[]) => {
  const call = request(...args)
  call.end()
  return call
}) as typeof https.get

/**
 * `undici` and `node:http2` open their own connections, without `fetch` or `node:https`. Those can
 * not be diverted, so they fail here, by the name they look for or the one they ask the certificate
 * for, which is how a proxy tells where the call goes.
 */
const refuse = (socket: Socket, name: string) => socket.destroy(explainOwn(name))

const connectSocket = Socket.prototype.connect
Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
  // `net.connect` and `tls.connect` already read the arguments, and leave them in a list.
  const [options, second] = (Array.isArray(args[0]) ? args[0] : args) as unknown[]
  const host = typeof options === 'object' ? (options as { host?: unknown } | null)?.host : second
  if (typeof host === 'string' && isProvider(host)) return refuse(this, host)
  return Reflect.apply(connectSocket, this, args) as Socket
} as typeof connectSocket

const connectTls = tls.connect
tls.connect = ((...args: unknown[]) => {
  for (const item of args) {
    const name = (item as tls.ConnectionOptions | null | undefined)?.servername
    if (typeof name === 'string' && isProvider(name)) return refuse(new Socket(), name)
  }
  return Reflect.apply(connectTls, tls, args) as tls.TLSSocket
}) as typeof connectTls
syncBuiltinESMExports()
