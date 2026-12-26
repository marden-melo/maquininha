import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { MercadoPagoConfig, Payment, Preference } from 'mercadopago'
import { start, type Maquininha } from '../src/index.ts'
import { app, until } from './app.ts'

let machine: Maquininha
let shop: Awaited<ReturnType<typeof app>>
let preferences: Preference
let payments: Payment

before(async () => {
  shop = await app()
  machine = await start({ port: 0 })
  process.env['MAQUININHA_URL'] = machine.url
  await import('../src/register.ts')
  const config = new MercadoPagoConfig({ accessToken: 'TEST-token' })
  preferences = new Preference(config)
  payments = new Payment(config)
})
after(async () => {
  await machine.close()
  shop.close()
})

const create = (extra = {}) =>
  preferences.create({
    body: {
      items: [
        { id: '1', title: 'Camiseta', quantity: 2, unit_price: 49.9 },
        { id: '2', title: 'Boné', quantity: 1, unit_price: 30 },
      ],
      external_reference: 'pedido-7',
      metadata: { pedido: 7 },
      notification_url: shop.url,
      back_urls: {
        success: 'http://localhost:3000/ok?loja=1',
        pending: 'http://localhost:3000/espera',
        failure: 'http://localhost:3000/erro',
      },
      auto_return: 'approved',
      ...extra,
    },
  })

interface View {
  total: number
  choices: string[]
  expired: boolean
  payment?: { id: string; status: string; back: string; auto: boolean }
}
const view = async (id: string, key = ''): Promise<View> => {
  const path = [id, key].filter(Boolean).map(encodeURIComponent).join('/')
  return (await fetch(`${machine.url}/_/checkout/${path}`)).json() as Promise<View>
}
const choose = async (id: string, choice: string) => {
  const response = await fetch(`${machine.url}/_/checkout/${id}/${choice}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  return { status: response.status, ...((await response.json()) as { key: string }) }
}

test('a customer pays with a card and goes back to the shop', async () => {
  const preference = await create()
  const page = await fetch(preference.init_point!)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Pagamento de teste/)

  const id = preference.id!
  const before = await view(id)
  assert.equal(before.total, 129.8)
  assert.deepEqual(before.choices, ['pix', 'card', 'card-refused', 'boleto'])

  const { key } = await choose(id, 'card')
  const { payment } = await view(id, key)
  assert.equal(payment!.auto, true)
  const back = new URL(payment!.back)
  assert.equal(back.pathname, '/ok')
  assert.deepEqual(
    ['loja', 'status', 'payment_id', 'external_reference', 'preference_id'].map((name) =>
      back.searchParams.get(name),
    ),
    ['1', 'approved', payment!.id, 'pedido-7', id],
  )

  await until(() => shop.received.length === 2)
  assert.deepEqual(
    shop.received.map(({ body }) => body['action']),
    ['payment.created', 'payment.updated'],
  )
  const paid = await payments.get({ id: payment!.id })
  assert.equal(paid.status, 'approved')
  assert.equal(paid.transaction_amount, 129.8)
  assert.equal(paid.external_reference, 'pedido-7')
  assert.deepEqual(paid.metadata, { pedido: 7 })
  assert.equal(String(paid.order!.id), back.searchParams.get('merchant_order_id'))
})

test('a refused card and a waiting Pix go back to their own addresses', async () => {
  const id = (await create()).id!
  const refused = await view(id, (await choose(id, 'card-refused')).key)
  assert.equal(refused.payment!.auto, false)
  assert.match(refused.payment!.back, /\/erro\?.*status=rejected/)

  const { key } = await choose(id, 'pix')
  assert.match((await view(id, key)).payment!.back, /\/espera\?.*status=pending/)
  await machine.simulator.act(key, 'pay')
  const paid = await view(id, key)
  assert.match(paid.payment!.back, /\/ok\?.*status=approved/)
  assert.equal(paid.payment!.auto, false)
})

test('follows what the shop asked for in the preference', async () => {
  const noPix = await create({
    payment_methods: { excluded_payment_types: [{ id: 'bank_transfer' }, { id: 'ticket' }] },
    shipments: { cost: 10.2 },
  })
  const { choices, total } = await view(noPix.id!)
  assert.deepEqual(choices, ['card', 'card-refused'])
  assert.equal(total, 140)
  assert.equal((await choose(noPix.id!, 'pix')).status, 400)

  const old = await create({ expires: true, expiration_date_to: '2020-01-01T00:00:00.000-03:00' })
  assert.equal((await view(old.id!)).expired, true)
  assert.equal((await choose(old.id!, 'card')).status, 400)

  const changed = await preferences.update({
    id: old.id!,
    updatePreferenceRequest: {
      expires: false,
      items: [{ id: '1', title: 'Caneca', quantity: 1, unit_price: 25 }],
    },
  })
  assert.equal(changed.init_point, old.init_point)
  assert.equal(changed.external_reference, 'pedido-7')
  assert.equal((await view(old.id!)).total, 25)
  assert.equal((await preferences.get({ preferenceId: old.id! })).items![0]!.title, 'Caneca')
})

test('refuses a preference that would not work', async () => {
  const cases: [object, RegExp][] = [
    [{ items: [] }, /items needed/],
    [{ items: [null] }, /unit_price/],
    [{ items: [{ title: 'x', quantity: 1, unit_price: 0 }] }, /unit_price/],
    [{ items: [{ title: 'x', quantity: 1.5, unit_price: 1 }] }, /quantity/],
    [{ back_urls: { success: 'pagina-ok' } }, /Wrong format/],
    [{ back_urls: { success: 'javascript:alert(1)' } }, /Wrong format/],
    [{ back_urls: {} }, /must be defined/],
    [{ expiration_date_to: 'amanhã' }, /expiration_date_to/],
  ]
  for (const [extra, message] of cases) {
    await assert.rejects(create(extra), { status: 400, message }, JSON.stringify(extra))
  }
  const headers = { 'content-type': 'application/json' }
  const open = await fetch(`${machine.url}/checkout/preferences`, { method: 'POST', headers })
  assert.equal(open.status, 401)
  await assert.rejects(preferences.get({ preferenceId: 'nada' }), { status: 404 })
  assert.equal((await choose('nada', 'card')).status, 404)
  // Apps come back through addresses of their own.
  const mobile = await create({ back_urls: { success: 'minhaloja://pago' } })
  const { key } = await choose(mobile.id!, 'card')
  assert.match((await view(mobile.id!, key)).payment!.back, /^minhaloja:\/\/pago\?collection_id=/)
})

test('says once that http addresses do not work in production', async () => {
  machine.simulator.reset()
  await create()
  await create()
  const hints = machine.simulator.hints.filter(({ text }) => text.includes('back_urls'))
  assert.equal(hints.length, 1)
})

test('searches the preferences page by page', async () => {
  const external_reference = 'pedido-busca'
  const ids: string[] = []
  for (let count = 0; count < 3; count++) {
    ids.push((await create({ external_reference, payer: { email: 'ana@exemplo.com.br' } })).id!)
  }
  await create()
  type Filters = { external_reference: string; limit?: number; offset?: number }
  const search = (options: Filters) =>
    preferences.search({ options: { ...options } as Record<string, string | number> })

  const all = await search({ external_reference })
  assert.equal(all.total, 3)
  assert.deepEqual(all.elements!.map(({ id }) => id).sort(), [...ids].sort())
  const [found] = all.elements!
  assert.equal(found!.external_reference, external_reference)
  assert.equal(found!.payer_email, 'ana@exemplo.com.br')
  assert.deepEqual(found!.items, ['Camiseta', 'Boné'])

  const first = await search({ external_reference, limit: 2 })
  assert.deepEqual([first.elements!.length, first.total, first.next_offset], [2, 3, 2])
  const rest = await search({ external_reference, limit: 2, offset: first.next_offset! })
  assert.deepEqual(rest.elements, all.elements!.slice(2))
  assert.deepEqual((await search({ external_reference: 'nada' })).elements, [])

  const open = await fetch(`${machine.url}/checkout/preferences/search`)
  assert.equal(open.status, 401)
})
