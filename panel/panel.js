const $ = (id) => document.getElementById(id)
const NAMES = { mercadopago: 'Mercado Pago', asaas: 'Asaas' }
const STATUS = {
  waiting: 'Aguardando',
  paid: 'Aprovado',
  refused: 'Recusado',
  refunded: 'Estornado',
  cancelled: 'Cancelado',
  expired: 'Vencido',
}
const SCENARIOS = {
  normal: ['Normal', -50, 'O aviso chega uma vez, assinado, logo depois do pagamento.'],
  duplicate: [
    'Repetido',
    -90,
    'O mesmo aviso chega duas vezes ao mesmo tempo. O pedido deve sair uma vez só.',
  ],
  late: [
    'Atrasado',
    -130,
    (state) =>
      `O cliente já pagou, mas o aviso só sai ${state.settings.lateMs / 1000} segundos depois.`,
  ],
  lost: [
    'Perdido',
    50,
    'O cliente pagou e o aviso nunca chega. Seu sistema precisa consultar a cobrança.',
  ],
  forged: [
    'Falso',
    90,
    'Alguém finge ser o serviço, com a assinatura errada. O pagamento não aconteceu: recuse o aviso.',
  ],
  disorder: [
    'Fora de ordem',
    130,
    'O aviso de pago chega antes do aviso de criado. O pedido deve continuar pago.',
  ],
}

const NEXT = {
  normal: 'O aviso sai na hora.',
  duplicate: 'O aviso vai sair duas vezes.',
  late: 'O aviso vai sair atrasado.',
  lost: 'O aviso vai se perder.',
  forged: 'Vai sair um aviso falso.',
  disorder: 'Os avisos vão sair fora de ordem.',
}

/** Pix Automático at Asaas: the words for each state, and the colour its dot shares with a sale. */
const PLAN_STATUS = {
  CREATED: ['Aguardando', 'waiting'],
  ACTIVE: ['Ativa', 'paid'],
  CANCELLED: ['Cancelada', 'cancelled'],
  REFUSED: ['Recusada', 'refused'],
  EXPIRED: ['Encerrada', 'cancelled'],
}
const FREQUENCY = {
  WEEKLY: ['por semana', 'Próxima semana'],
  MONTHLY: ['por mês', 'Próximo mês'],
  QUARTERLY: ['por trimestre', 'Próximo trimestre'],
  SEMIANNUALLY: ['por semestre', 'Próximo semestre'],
  ANNUALLY: ['por ano', 'Próximo ano'],
}
const LEAF = {
  waiting: 'Em aberto',
  paid: 'Paga',
  refused: 'Recusada',
  refunded: 'Estornada',
  cancelled: 'Removida',
  expired: 'Vencida',
}

let state = null
let selected = null
let typed = ''
let message = ''
let busy = false
let lastPrinted = null
const entries = new Map()

const money = (value) => value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const clock = (time) => new Date(time).toLocaleTimeString('pt-BR')
const scenario = () => document.querySelector('[name=scenario]:checked').value
const provider = () => document.querySelector('[name=provider]:checked').value
const current = () => state?.charges.find((charge) => charge.key === selected)
const currentPlan = () => state?.authorizations.find((plan) => plan.key === selected)
const shortDay = (date) => date.split('-').reverse().slice(0, 2).join('/')
const fullDay = (date) => date.split('-').reverse().join('/')
/** The names of Pix Automático are long, and the start is always the same. */
const shortEvent = (event) => event.replace('PIX_AUTOMATIC_RECURRING_', '')

/** Creates an element. Text always goes through textContent. */
function h(tag, { dataset, ...props } = {}, ...children) {
  const element = Object.assign(document.createElement(tag), props)
  Object.assign(element.dataset, dataset)
  element.append(...children)
  return element
}

async function send(path, body = {}) {
  const response = await fetch(`/_/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null)
  if (!response) throw new Error('A maquininha não respondeu. Ela ainda está ligada?')
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result.message ?? `Erro ${response.status}.`)
  return result
}

/** Runs one action at a time and shows its error on the machine's screen. */
async function run(task) {
  if (busy) return
  busy = true
  message = ''
  try {
    await task()
  } catch (error) {
    message = error.message
  }
  busy = false
  renderMachine()
}

async function copy(text, button) {
  const before = button.textContent
  try {
    await navigator.clipboard.writeText(text)
    button.textContent = 'Copiado'
  } catch {
    button.textContent = 'Não copiou'
  }
  setTimeout(() => (button.textContent = before), 1500)
}

function newSale() {
  selected = null
  typed = ''
  message = ''
  render()
}

function type(digits) {
  if (selected) newSale()
  message = ''
  typed = (typed + digits).replace(/^0+/, '').slice(0, 8)
  renderMachine()
}

const act = (action) =>
  run(() => send(`charges/${encodeURIComponent(selected)}/${action}`, { scenario: scenario() }))

const advance = (step) =>
  run(() =>
    send(`authorizations/${encodeURIComponent(selected)}/${step}`, { scenario: scenario() }),
  )

function planKeys(plan) {
  const can = (step) => plan.steps.includes(step)
  if (plan.status === 'CREATED') {
    return {
      red: ['Recusar', () => advance('refuse'), false],
      yellow: ['Vencer', () => advance('expire'), false],
      green: ['Aprovar', () => advance('approve'), false],
    }
  }
  const over = plan.finishDate && plan.nextDue > plan.finishDate
  return {
    red: ['Recusar', () => advance('fail'), !can('fail')],
    yellow: ['Tentar de novo', () => advance('retry'), !can('retry')],
    green: can('pay')
      ? ['Aprovar', () => advance('pay'), false]
      : can('next')
        ? [over ? 'Chegar ao fim' : FREQUENCY[plan.frequency][1], () => advance('next'), false]
        : ['Nova venda', newSale, false],
  }
}

/** What the three coloured keys do right now. */
function keys() {
  const plan = currentPlan()
  if (plan) return planKeys(plan)
  const charge = current()
  if (!charge) {
    return {
      red: ['Limpar', newSale, !typed],
      yellow: ['Corrigir', () => ((typed = typed.slice(0, -1)), renderMachine()), !typed],
      green: [
        'Gerar Pix',
        () =>
          run(async () => {
            const { key } = await send(monthly() ? 'authorizations' : 'charges', {
              amount: Number(typed) / 100,
              provider: provider(),
            })
            selected = key
            typed = ''
            render()
          }),
        !typed,
      ],
    }
  }
  const can = (action) => charge.actions.includes(action)
  return {
    // Asaas has no refused Pix: there, the charge is removed.
    red:
      can('refuse') || !can('cancel')
        ? ['Recusar', () => act('refuse'), !can('refuse')]
        : ['Cancelar', () => act('cancel'), false],
    yellow: can('expire')
      ? ['Vencer', () => act('expire'), false]
      : ['Estornar', () => act('refund'), !can('refund')],
    green: can('pay') ? ['Aprovar', () => act('pay'), false] : ['Nova venda', newSale, false],
  }
}

function press(name) {
  const [, action, disabled] = keys()[name]
  if (disabled || busy) return
  action()
}

function renderMachine() {
  if (!state) return
  for (const [name, [label, , disabled]] of Object.entries(keys())) {
    $(name).textContent = label
    $(name).disabled = disabled
  }
  $('new-sale').disabled = !selected && !typed

  const plan = currentPlan()
  const charge = plan ?? current()
  if (charge) document.querySelector(`[name=provider][value=${charge.provider}]`).checked = true
  const destination = charge ? charge.webhook : state.settings[addressField()]
  const foot = h('p', { className: message ? 'foot bad' : 'foot' })
  const amount = (value) => {
    const text = money(value)
    return h('p', { className: text.length > 10 ? 'amount long' : 'amount' }, text)
  }
  if (!charge) {
    const asaas = provider() === 'asaas'
    const focused = how.contains(document.activeElement) && document.activeElement
    foot.textContent =
      message ||
      (destination && monthly()
        ? 'O cliente autoriza uma vez, no primeiro Pix, e o banco paga os próximos.'
        : destination
          ? destination.endsWith('/loja-exemplo')
            ? 'Digite o valor e aperte o verde. Os avisos vão para uma loja de exemplo.'
            : 'Digite o valor e aperte o verde.'
          : 'Diga lá em cima para onde mandar os avisos do seu sistema.')
    $('screen').replaceChildren(
      line('Nova venda', NAMES[provider()]),
      h('div', { className: 'body' }, amount(Number(typed || 0) / 100), ...(asaas ? [how] : [])),
      foot,
    )
    if (focused) focused.focus()
    return
  }
  if (plan) return renderPlanScreen(plan, foot, amount, destination)
  const waiting = charge.status === 'waiting'
  const partial = charge.status === 'paid' && charge.refunded
  foot.textContent =
    message ||
    (!destination
      ? 'Sem endereço, nenhum aviso sai para o seu sistema.'
      : waiting
        ? NEXT[scenario()]
        : lastNote(charge))
  const status = partial ? `Estornado em parte (${money(charge.refunded)})` : STATUS[charge.status]
  $('screen').replaceChildren(
    line(NAMES[charge.provider], charge.id),
    waiting && charge.pix
      ? withQr(charge, amount(charge.amount), 'Aguardando o Pix')
      : h(
          'div',
          { className: 'body' },
          h('p', { className: 'status' }, status),
          amount(charge.amount),
        ),
    foot,
  )
}

const withQr = ({ key, pix }, amount, label) =>
  h(
    'div',
    { className: 'with-qr' },
    h('img', {
      src: `/_/qr/${encodeURIComponent(key)}`,
      alt: 'QR Code Pix de teste, sem valor real',
      width: 120,
      height: 120,
    }),
    h(
      'div',
      {},
      amount,
      h('p', { className: 'line' }, label),
      h('button', {
        type: 'button',
        className: 'copy',
        textContent: 'Copiar código',
        onclick: (event) => copy(pix, event.currentTarget),
      }),
    ),
  )

/** On the glass, next to the amount: a single Pix, or one for each month. Only Asaas has it. */
const how = h(
  'fieldset',
  { className: 'how' },
  h('legend', { className: 'sr' }, 'Quantas vezes cobrar'),
  ...[
    ['once', 'Uma vez'],
    ['monthly', 'Todo mês'],
  ].map(([value, label]) =>
    h(
      'label',
      {},
      h('input', {
        type: 'radio',
        name: 'how',
        value,
        checked: value === 'once',
        onchange: () => state && renderMachine(),
      }),
      label,
    ),
  ),
)
const monthly = () =>
  provider() === 'asaas' && how.querySelector('[value=monthly]').checked && !selected

function renderPlanScreen(plan, foot, amount, destination) {
  const waiting = plan.status === 'CREATED'
  const last = lastNote(plan)
  foot.textContent =
    message ||
    (!destination
      ? 'Sem endereço, nenhum aviso sai para o seu sistema.'
      : plan.steps.length && (waiting || scenario() !== 'normal')
        ? NEXT[scenario()]
        : last)
  const open = scheduledLeaf(plan)
  const status = open
    ? `Débito marcado para ${shortDay(open.attempts.at(-1).dueDate)}`
    : plan.retry
      ? 'O banco recusou o débito'
      : `Assinatura ${PLAN_STATUS[plan.status][0].toLowerCase()}`
  $('screen').replaceChildren(
    line('Pix Automático', plan.contractId),
    waiting
      ? withQr(plan, amount(plan.firstAmount), 'Falta autorizar')
      : h(
          'div',
          { className: 'body' },
          h('p', { className: 'status' }, status),
          amount((open ?? plan).amount),
        ),
    foot,
  )
}

const scheduledLeaf = (plan) =>
  plan.leaves.find(({ attempts }) => attempts.at(-1)?.status === 'SCHEDULED')

const line = (left, right) =>
  h('p', { className: 'line' }, h('span', {}, left), h('span', {}, right))

function lastNote(charge) {
  const about = [charge.key, ...(charge.leaves ?? []).map((leaf) => leaf.key)]
  const notice = state.notices.find((item) => about.includes(item.charge))
  if (!notice) return ''
  return `${shortEvent(notice.event)}: ${result(notice).toLowerCase()}`
}

function result(notice) {
  if (notice.outcome === 'sending') return 'Enviando'
  if (notice.outcome === 'scheduled') return 'Na espera'
  if (notice.outcome === 'lost') return 'Não enviado'
  if (!notice.status) return 'Sem resposta'
  return `${notice.status} em ${notice.ms} ms`
}

function renderSales() {
  const focused = document.activeElement?.dataset?.key
  // The charges of a subscription are leaves of its own booklet.
  const single = state.charges.filter((charge) => !charge.authorization)
  const sales = [...single, ...state.authorizations].sort((a, b) => b.createdAt - a.createdAt)
  $('sales-empty').hidden = sales.length > 0
  $('sales').replaceChildren(
    ...sales.map((charge) => {
      const [label, dot] = PLAN_STATUS[charge.status] ?? [STATUS[charge.status], charge.status]
      const every = charge.leaves && !charge.varies ? ` ${FREQUENCY[charge.frequency][0]}` : ''
      const button = h(
        'button',
        {
          type: 'button',
          className: 'sale',
          dataset: { key: charge.key },
          onclick: () => {
            selected = charge.key
            typed = message = ''
            render()
          },
        },
        h('b', {}, charge.varies ? 'Valor variável' : money(charge.amount) + every),
        h('span', { className: 'state', dataset: { status: dot } }, label),
        h(
          'small',
          {},
          [
            charge.reference || charge.description || charge.contractId || charge.id,
            NAMES[charge.provider],
          ]
            .filter(Boolean)
            .join(', '),
        ),
      )
      button.setAttribute('aria-current', String(charge.key === selected))
      return h('li', {}, button)
    }),
  )
  if (focused)
    $('sales')
      .querySelector(`[data-key="${CSS.escape(focused)}"]`)
      ?.focus()
}

let printed = { key: null, leaves: 0, content: '' }

/** The booklet of a subscription: one paper leaf for each charge, the latest on top. */
function renderPlan() {
  const plan = currentPlan()
  $('plan').hidden = !plan
  if (!plan) {
    printed = { key: null, leaves: 0, content: '' }
    return
  }
  const [every] = FREQUENCY[plan.frequency]
  const amount = plan.varies ? 'Valor variável, cobrado' : money(plan.amount)
  const until = plan.finishDate ? ` até ${fullDay(plan.finishDate)}` : ''
  $('plan-terms').textContent = `${amount} ${every}${until}`
  $('plan-help').textContent = planHelp(plan)
  $('plan-cancel').hidden = !plan.steps.includes('cancel')
  // Each notice brings a new state. An unchanged booklet keeps its scroll and its animation.
  const content = JSON.stringify(plan.leaves)
  if (printed.key === plan.key && printed.content === content) return
  const fresh = printed.key === plan.key && plan.leaves.length > printed.leaves
  printed = { key: plan.key, leaves: plan.leaves.length, content }
  $('leaves').hidden = !plan.leaves.length
  $('leaves').replaceChildren(
    ...plan.leaves
      .map((leaf, index) => createLeaf(leaf, index, fresh && index === plan.leaves.length - 1))
      .reverse(),
  )
}

function planHelp(plan) {
  if (plan.status === 'CREATED') {
    return 'O cliente autoriza pagando o primeiro QR Code, e o banco dele confirma. No vermelho, o Pix cai mas o banco não confirma.'
  }
  if (plan.status === 'REFUSED') {
    return plan.leaves.length
      ? 'O primeiro Pix caiu, mas o banco não confirmou. Não libere a assinatura só pelo pagamento.'
      : 'O QR Code venceu sem pagamento. Crie outra autorização.'
  }
  if (plan.status === 'CANCELLED') return 'O que estava agendado caiu. Ela não volta: crie outra.'
  if (plan.status === 'EXPIRED') return 'Chegou ao último dia. Para continuar, crie outra.'
  const open = scheduledLeaf(plan)
  if (open) return 'Aprove ou recuse como se o dia do débito tivesse chegado.'
  if (plan.retry) {
    return `Faltou saldo. A próxima tentativa pode ser em ${shortDay(plan.retry)}. São até 3, em 7 dias.`
  }
  return 'Seu sistema cria a cobrança de cada ciclo. Aqui, o verde faz isso por ele.'
}

function createLeaf({ amount, status, dueDate, attempts }, index, fresh) {
  const latest = attempts.at(-1)
  const [word, look] =
    status === 'waiting' && latest?.status === 'SCHEDULED'
      ? ['Agendada', 'waiting']
      : status === 'waiting' && latest?.status === 'REFUSED'
        ? ['Recusada', 'refused']
        : [LEAF[status], status]
  const odd = latest?.refusalReason === 'AMOUNT_MISMATCH'
  return h(
    'li',
    { className: fresh ? 'leaf new' : 'leaf' },
    h('span', { className: 'number' }, h('span', { className: 'sr' }, 'Cobrança '), `${index + 1}`),
    h(
      'div',
      {},
      h('b', {}, money(amount)),
      h('p', {}, attempts.length ? `Vence em ${fullDay(dueDate)}` : 'Primeiro Pix, no QR Code'),
      ...attempts
        .slice(1)
        .map((attempt, number) =>
          h('p', {}, `Tentativa ${number + 1} em ${shortDay(attempt.dueDate)}`),
        ),
      ...(odd ? [h('p', {}, 'Valor diferente do combinado')] : []),
    ),
    h('span', { className: 'stamp', dataset: { status: look } }, word),
  )
}

/** Keeps each printed entry in place, so an open one stays open while others arrive. */
function renderTape(first) {
  const tape = $('tape')
  const items = [...state.notices, ...state.hints].sort((a, b) => b.id - a.id)
  $('tape-empty').hidden = items.length > 0
  $('reset').hidden =
    items.length === 0 && state.charges.length === 0 && state.authorizations.length === 0
  const alive = new Set(items.map((item) => item.id))
  for (const [id, entry] of entries) {
    if (alive.has(id)) continue
    entry.root.remove()
    entries.delete(id)
  }
  for (const item of items.toReversed()) {
    let entry = entries.get(item.id)
    if (!entry) {
      entry = item.text ? createHint(item) : createEntry(item)
      entries.set(item.id, entry)
      if (!first) entry.root.classList.add('new')
      tape.prepend(entry.root)
    }
    entry.update(item)
  }

  const [latest] = state.notices
  const stub = $('stub')
  if (!latest) {
    stub.className = ''
    lastPrinted = null
    return
  }
  stub.textContent = `${shortEvent(latest.event)}\n${result(latest)}\n${SCENARIOS[latest.scenario][0]}, ${clock(latest.at)}`
  stub.className = latest.outcome === 'failed' ? 'out bad' : 'out'
  if (
    lastPrinted !== latest.id &&
    !first &&
    !matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    stub.animate([{ transform: 'translateY(100%)' }, { transform: 'none' }], {
      duration: 420,
      easing: 'steps(8, end)',
    })
  }
  lastPrinted = latest.id
}

function createHint(hint) {
  const root = h(
    'li',
    { className: 'entry', dataset: { outcome: 'warning' } },
    h(
      'div',
      { className: 'more', style: 'padding-top: .75rem' },
      h('p', { className: 'row' }, h('span', { className: 'event' }, 'Atenção'), clock(hint.at)),
      h('p', { className: 'note' }, hint.text),
    ),
  )
  return { root, update: () => undefined }
}

function createEntry(notice) {
  // Long names break after an underscore instead of in the middle of a word.
  const parts = notice.event.split(/(?<=_)/).flatMap((part) => [part, h('wbr')])
  const event = h('span', { className: 'event' }, ...parts)
  const outcome = h('span', { className: 'result' })
  const mode = h('span')
  const time = h('span')
  const note = h('p', { className: 'note' })
  const asked = h('p', { className: 'note' })
  const again = h('button', {
    type: 'button',
    textContent: 'Enviar de novo',
    onclick: () => run(() => send(`notices/${notice.id}/resend`)),
  })
  const request = h('pre', { tabIndex: 0 })
  const copyButton = h('button', {
    type: 'button',
    textContent: 'Copiar',
    onclick: (click) => copy(request.textContent, click.currentTarget),
  })
  const root = h(
    'li',
    { className: 'entry' },
    h(
      'details',
      {},
      h(
        'summary',
        {},
        h('p', { className: 'row' }, event, outcome),
        h('p', { className: 'row' }, mode, time),
        note,
        asked,
      ),
      h('div', { className: 'more' }, request, again, copyButton),
    ),
  )
  const update = (item) => {
    root.dataset.outcome = item.outcome
    const headers = Object.entries(item.headers).map(([name, value]) => `${name}: ${value}`)
    const lines = [`POST ${item.url}`, ...headers, '', JSON.stringify(item.body, null, 2)]
    request.textContent = lines.join('\n')
    outcome.textContent = result(item)
    const attempt = item.attempt > 1 ? `, tentativa ${item.attempt}` : ''
    const plan = state.authorizations.find(({ key }) => key === item.charge)
    const charge = plan ?? state.charges.find(({ key }) => key === item.charge)
    const amount = charge ? `, ${money(charge.amount)}` : ''
    mode.textContent = SCENARIOS[item.scenario][0] + attempt + amount
    time.textContent = clock(item.at)
    note.textContent = item.note
    note.hidden = !item.note
    const what = plan ? 'autorização' : 'cobrança'
    asked.textContent = item.consulted ? `Seu sistema consultou a ${what} depois do aviso.` : ''
    asked.hidden = !item.consulted
  }
  return { root, update }
}

function renderDial() {
  const [, turn, help] = SCENARIOS[scenario()]
  $('cap').style.setProperty('--turn', `${turn}deg`)
  $('dial-help').textContent = typeof help === 'function' ? help(state) : help
}

/** Asaas may have an address of its own, given on the command line. */
const addressField = () =>
  state.settings.asaasWebhook && provider() === 'asaas' ? 'asaasWebhook' : 'webhook'

function renderAddress() {
  const input = $('webhook')
  if (document.activeElement === input) return
  input.value = state.settings[addressField()]
  $('address').querySelector('button').hidden = true
}

function render(first = false) {
  renderDial()
  renderMachine()
  renderAddress()
  renderPlan()
  renderSales()
  renderTape(first)
}

const keyOf = ({ key }) => key
/** Steps in which the subscription waits for the customer or the bank. */
const isDecision = (step) => step === 'approve' || step === 'pay'

function receive(next) {
  const first = !state
  const known = new Set([...(state?.charges ?? []), ...(state?.authorizations ?? [])].map(keyOf))
  state = next
  if (selected && !current() && !currentPlan()) selected = null
  // A charge created by the app shows up on the machine, unless someone is using it.
  const [newest] = state.charges
  const [plan] = state.authorizations
  const inUse = current()?.status === 'waiting' || currentPlan()?.steps.some(isDecision)
  const free = !typed && !busy && !$('exam').open && !inUse
  if (newest && !known.has(newest.key) && newest.status === 'waiting' && free) {
    selected = newest.authorization ?? newest.key
  }
  if (plan && !known.has(plan.key) && plan.status === 'CREATED' && free) selected = plan.key
  render(first)
}

function showConnect() {
  const { mercadopagoSecret, asaasToken } = state.settings
  const block = (text) => {
    const button = h('button', { type: 'button', textContent: 'Copiar' })
    button.onclick = () => copy(text, button)
    return h('div', { className: 'code' }, h('code', {}, text), button)
  }
  const register =
    location.port === '4040'
      ? 'node --import maquininha/register app.js'
      : `MAQUININHA_URL=${location.origin} node --import maquininha/register app.js`
  $('connect-body').replaceChildren(
    h('h3', {}, 'Com a biblioteca do Mercado Pago, ou qualquer código que use fetch'),
    h(
      'p',
      {},
      'Instale com npm install -D maquininha e inicie o seu sistema assim. O código não muda.',
    ),
    block(register),
    h('h3', {}, 'Com outra linguagem'),
    h('p', {}, 'Troque o endereço da API por estes no ambiente de desenvolvimento.'),
    block(`${location.origin}/v1`),
    block(`${location.origin}/v3`),
    h('h3', {}, 'Segredo do webhook no Mercado Pago'),
    block(mercadopagoSecret),
    h('h3', {}, 'Token do webhook no Asaas'),
    block(asaasToken),
  )
  $('connect').showModal()
}

async function exam(service) {
  const box = $('exam-result')
  const buttons = document.querySelectorAll('[data-exam]')
  for (const button of buttons) button.disabled = true
  box.replaceChildren(h('p', { className: 'receipt' }, 'Enviando os avisos...'))
  try {
    const { items } = await send('check', { provider: service })
    const words = { pass: 'Passou', manual: 'Confira', warn: 'Atenção', fail: 'Falhou' }
    const text = [
      `Prova do webhook, ${NAMES[service]}`,
      ...items.map((item) => `${words[item.verdict]}: ${item.name}. ${item.detail}`),
    ].join('\n')
    const button = h('button', {
      type: 'button',
      className: 'link',
      textContent: 'Copiar resultado',
    })
    button.onclick = () => copy(text, button)
    box.replaceChildren(
      h(
        'div',
        { className: 'receipt' },
        h('p', {}, `${NAMES[service]}, ${clock(Date.now())}`),
        h(
          'ul',
          {},
          ...items.map((item) =>
            h(
              'li',
              { dataset: { verdict: item.verdict } },
              h('strong', {}, item.name, h('span', {}, words[item.verdict])),
              item.detail,
            ),
          ),
        ),
        button,
      ),
    )
  } catch (error) {
    box.replaceChildren(h('p', { className: 'receipt' }, error.message))
  }
  for (const button of buttons) button.disabled = false
}

// Wiring
for (const button of document.querySelectorAll('[data-digit]')) {
  button.onclick = () => type(button.dataset.digit)
}
for (const name of ['red', 'yellow', 'green']) $(name).onclick = () => press(name)
$('new-sale').onclick = newSale
$('plan-cancel').onclick = async () => {
  await advance('cancel')
  if (!message) $('green').focus()
}
$('open-connect').onclick = () => state && showConnect()
$('open-exam').onclick = () => $('exam').showModal()
$('reset').onclick = () => run(() => send('reset'))
for (const button of document.querySelectorAll('[data-exam]')) {
  button.onclick = () => exam(button.dataset.exam)
}
for (const button of document.querySelectorAll('[data-close]')) {
  button.onclick = () => button.closest('dialog').close()
}
for (const input of document.querySelectorAll('[name=scenario]')) {
  input.onchange = () => state && (renderDial(), renderMachine())
}
for (const input of document.querySelectorAll('[name=provider]')) {
  input.onchange = () => {
    selected = null
    render()
  }
}

const address = $('address')
address.oninput = () => (address.querySelector('button').hidden = false)
address.onsubmit = (event) => {
  event.preventDefault()
  run(async () => {
    await send('settings', { [addressField()]: $('webhook').value.trim() })
    $('webhook').blur()
    renderAddress()
  })
}

document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || document.querySelector('dialog[open]'))
    return
  if (event.target.closest('.address, .paper, .dial')) return
  const flash = (button) => {
    button.classList.add('pressed')
    setTimeout(() => button.classList.remove('pressed'), 110)
  }
  if (/^\d$/.test(event.key)) {
    flash(document.querySelector(`[data-digit="${event.key}"]`))
    type(event.key)
  } else if (event.key === 'Enter' && !event.target.closest('button, input')) {
    flash($('green'))
    press('green')
  } else if (event.key === 'Backspace' && !selected) {
    flash($('yellow'))
    press('yellow')
  } else if (event.key === 'Escape') {
    newSale()
  }
})

const SVG = 'http://www.w3.org/2000/svg'
for (let angle = -140; angle <= 140; angle += 10) {
  const stop = Object.values(SCENARIOS).some(([, turn]) => turn === angle)
  const tick = document.createElementNS(SVG, 'line')
  for (const [name, value] of Object.entries({
    x1: 100,
    x2: 100,
    y1: stop ? 6 : 11,
    y2: 21,
    stroke: stop ? '#202327' : '#8f959d',
    'stroke-width': stop ? 3 : 1.5,
    'stroke-linecap': 'round',
    transform: `rotate(${angle} 100 100)`,
  })) {
    tick.setAttribute(name, value)
  }
  $('ticks').append(tick)
}

const events = new EventSource('/_/events')
events.onmessage = (event) => {
  $('offline').hidden = true
  receive(JSON.parse(event.data))
}
events.onerror = () => ($('offline').hidden = false)
