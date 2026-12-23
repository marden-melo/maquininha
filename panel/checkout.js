const $ = (id) => document.getElementById(id)
const id = new URLSearchParams(location.search).get('pref_id') ?? ''
const LABELS = {
  pix: 'Pagar com Pix',
  card: 'Cartão que aprova',
  'card-refused': 'Cartão que recusa',
  boleto: 'Gerar boleto',
}
const WAIT = 5

let key = ''
let shown = ''
let countdown = null

const money = (value) => value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

/** Creates an element. Text always goes through textContent. */
function h(tag, props = {}, ...children) {
  const element = Object.assign(document.createElement(tag), props)
  element.append(...children.filter(Boolean))
  return element
}

async function call(path, method = 'GET', body = {}) {
  const response = await fetch(`/_/${path}`, {
    method,
    ...(method === 'POST' && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  }).catch(() => null)
  if (!response) throw new Error('A maquininha não respondeu. Ela ainda está ligada?')
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result.message ?? `Erro ${response.status}.`)
  return result
}

const button = (label, className, onclick) =>
  h('button', { type: 'button', className: `pill ${className}`, onclick }, label)
const link = (label, className, href) => h('a', { className: `pill ${className}`, href }, label)
const choices = (...items) => h('div', { className: 'choices' }, ...items)

function show(...children) {
  const moved = $('step').contains(document.activeElement)
  $('step').replaceChildren(...children.filter(Boolean))
  if (moved) $('step').focus()
}

function fail(error) {
  $('step').querySelector('.error')?.remove()
  $('step').append(h('p', { className: 'error' }, error.message))
}

/** Blocks a second click while the first one is on its way. */
async function act(task) {
  const buttons = [...$('step').querySelectorAll('button')]
  for (const item of buttons) item.disabled = true
  try {
    await task()
    await refresh()
  } catch (error) {
    for (const item of buttons) item.disabled = false
    fail(error)
  }
}

const start = (choice) =>
  act(async () => {
    key = (await call(`checkout/${encodeURIComponent(id)}/${choice}`, 'POST')).key
  })

const again = () => {
  key = ''
  void refresh()
}

function renderOrder({ items, shipping, total }) {
  const row = (name, value, className = '') =>
    h('div', { className }, h('dt', {}, name), h('dd', {}, money(value)))
  $('order').replaceChildren(
    ...items.map(({ title, quantity, price }) =>
      row(quantity > 1 ? `${quantity}x ${title}` : title, price),
    ),
    ...(shipping ? [row('Entrega', shipping)] : []),
    row('Total', total, 'total'),
  )
}

function renderChoices({ choices: available, expired }) {
  if (expired) return show(h('h2', {}, 'Este link venceu'), h('p', {}, 'Gere outro na sua loja.'))
  show(
    h('h2', {}, 'Como o cliente vai pagar?'),
    choices(...available.map((name) => button(LABELS[name], '', () => start(name)))),
  )
}

function renderPix({ pix, back }) {
  const pay = button('O cliente pagou', 'pay', () =>
    act(() => call(`charges/${encodeURIComponent(key)}/pay`, 'POST')),
  )
  const copy = button('Copiar código', '', async (event) => {
    const { currentTarget } = event
    const done = await navigator.clipboard.writeText(pix).then(
      () => 'Copiado',
      () => 'Não copiou',
    )
    currentTarget.textContent = done
    setTimeout(() => (currentTarget.textContent = 'Copiar código'), 1500)
  })
  show(
    h('h2', {}, 'Pix aguardando pagamento'),
    h('p', {}, 'Aprove aqui ou no painel. No painel você escolhe como o aviso chega.'),
    h(
      'div',
      { className: 'qr' },
      h('img', { src: `/_/qr/${encodeURIComponent(key)}`, alt: 'QR Code do Pix de teste' }),
    ),
    choices(pay, copy, back && link('Voltar para a loja sem pagar', '', back)),
  )
}

function renderResult({ status, method, back, auto, id: payment }) {
  const [title, detail] = {
    paid: ['Pagamento aprovado', `Pagamento ${payment}. O aviso já saiu para o seu sistema.`],
    waiting: ['Boleto gerado', 'O pagamento fica pendente até você aprovar no painel.'],
    refused: ['Pagamento recusado', 'O cartão não passou. O cliente pode tentar de novo.'],
    refunded: ['Pagamento estornado', 'O dinheiro voltou para o cliente.'],
    cancelled: ['Pagamento cancelado', 'A cobrança foi cancelada.'],
    expired: ['Pagamento vencido', 'O prazo para pagar acabou.'],
  }[status]
  const retry = ['refused', 'cancelled', 'expired'].includes(status)
  const timer = h('p')
  show(
    h('h2', {}, title),
    h('p', {}, detail),
    !back && h('p', {}, 'A loja não informou para onde o cliente volta depois disso (back_urls).'),
    auto && timer,
    choices(
      back && link('Voltar para a loja', 'dark', back),
      retry && button('Tentar de novo', '', again),
      method === 'boleto' && status === 'waiting' && link('Abrir o painel', '', '/'),
    ),
  )
  if (!auto) return
  let left = WAIT
  const tick = () => {
    if (left === 0) return void (location.href = back)
    timer.textContent = `Voltando para a loja em ${left--} s.`
    countdown = setTimeout(tick, 1000)
  }
  tick()
}

async function refresh() {
  const path = `checkout/${encodeURIComponent(id)}${key && `/${encodeURIComponent(key)}`}`
  const data = await call(path)
  // Cleared on the panel: the payment is gone, so the customer starts over.
  if (key && !data.payment) key = ''
  const now = JSON.stringify(data)
  if (now === shown) return
  shown = now
  clearTimeout(countdown)
  renderOrder(data)
  if (!data.payment) return renderChoices(data)
  const { method, status } = data.payment
  if (method === 'pix' && status === 'waiting') return renderPix(data.payment)
  renderResult(data.payment)
}

function watch() {
  setTimeout(async () => {
    if (key) await refresh().catch(() => undefined)
    watch()
  }, 1000)
}

refresh().then(watch, (error) => {
  document.querySelector('.slip').hidden = true
  fail(error)
})
