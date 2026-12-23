/**
 * Sends the calls your app makes to Mercado Pago and Asaas to the maquininha instead.
 * Use it with `node --import maquininha/register app.js`. It covers `fetch` and `node:https`,
 * which is what the official Mercado Pago library, axios and most others use.
 */
import http, { type ClientRequest, type RequestOptions } from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'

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

const target = new URL(process.env['MAQUININHA_URL'] ?? 'http://localhost:4040')
const explain = (cause: unknown) =>
  new Error(`Não encontrei a maquininha em ${target.origin}. Rode "npx maquininha" antes.`, {
    cause,
  })

const originalFetch = globalThis.fetch

globalThis.fetch = async (input, init) => {
  const address = input instanceof Request ? input.url : String(input)
  const url = URL.canParse(address) ? new URL(address) : undefined
  if (!url || !HOSTS.has(url.hostname)) return originalFetch(input, init)
  const local = new URL(url.pathname + url.search, target)
  try {
    return await (input instanceof Request
      ? originalFetch(new Request(local, input), init)
      : originalFetch(local, init))
  } catch (error) {
    // The app's own timeouts and cancellations keep their error.
    if ((error as Error).name !== 'TypeError') throw error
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
  if (!HOSTS.has(hostname.replace(/:\d+$/, ''))) {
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
syncBuiltinESMExports()
