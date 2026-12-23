import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Received {
  url: URL
  headers: IncomingHttpHeaders
  body: Record<string, unknown>
}

/** A stand-in for the user's app: records every notice and answers with the given status. */
export async function app(answer: (received: Received) => number | Promise<number> = () => 200) {
  const received: Received[] = []
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk: Buffer) => (text += chunk.toString()))
    request.on('end', async () => {
      const item = {
        url: new URL(request.url!, 'http://app'),
        headers: request.headers,
        body: JSON.parse(text) as Record<string, unknown>,
      }
      received.push(item)
      response.writeHead(await answer(item)).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook`,
    received,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

export async function until(done: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
