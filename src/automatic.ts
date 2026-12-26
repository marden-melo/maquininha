import { randomBytes, randomUUID } from 'node:crypto'
import * as asaas from './asaas.ts'
import type { ApiRequest } from './mercadopago.ts'
import { pixCode, qrPng } from './pix.ts'
import type { Simulator } from './simulator.ts'
import { ApiError, cents, isAmount, text, type Charge, type Resource } from './types.ts'

/**
 * Pix Automático at Asaas: the customer authorizes once, by paying a QR Code, and each new charge
 * is then debited through a payment instruction. Only the MANUAL mode, in which the app creates
 * the charge of each cycle.
 */

const FREQUENCIES = {
  WEEKLY: { days: 7 },
  MONTHLY: { months: 1 },
  QUARTERLY: { months: 3 },
  SEMIANNUALLY: { months: 6 },
  ANNUALLY: { months: 12 },
} as const
export type Frequency = keyof typeof FREQUENCIES

const MAX_RETRIES = 3
const RETRY_DAYS = 7
/** An instruction leaves between 2 and 10 business days before the due date. */
const WINDOW = [2, 10] as const

export type AuthorizationStatus = 'CREATED' | 'ACTIVE' | 'CANCELLED' | 'REFUSED' | 'EXPIRED'

/** What can happen to an authorization, from the outside. */
export const STEPS = [
  'approve',
  'refuse',
  'expire',
  'next',
  'pay',
  'fail',
  'retry',
  'cancel',
] as const
export type Step = (typeof STEPS)[number]

/** An order to debit one charge on one day. */
export interface Instruction {
  id: string
  charge: string
  paymentId: string
  endToEndIdentifier: string
  dueDate: string
  status: 'AWAITING_REQUEST' | 'SCHEDULED' | 'DONE' | 'REFUSED' | 'CANCELLED'
  /** 0 for the first try. */
  retry: number
  refusalReason: string | null
}

export interface Authorization {
  key: string
  provider: 'asaas'
  id: string
  webhook: string
  status: AuthorizationStatus
  frequency: Frequency
  /** Null when the amount changes from one charge to the next. */
  amount: number | null
  firstAmount: number
  firstDescription: string
  retries: boolean
  /** The date in the life of this authorization. It moves on with each charge. */
  today: string
  pix: string
  createdAt: number
  expiresAt: number
  charges: string[]
  instructions: Instruction[]
  /** The latest notice, which arrives late when the notices are out of order. */
  last: Sent | null
  resource: Resource
}

/** A notice ready to leave, with the key of what it is about. */
export interface Sent {
  key: string
  event: string
  body: Resource
}

/** What a step reads and changes. A forged notice plays the step on a copy of it. */
export interface Scene {
  authorization: Authorization
  charges: Map<string, Charge>
}

// Dates are days written as 2026-12-23, so they can be compared as text.
export const later = (a: string, b: string) => (a > b ? a : b)
const DAY = 86_400_000
const plusDays = (date: string, days: number) =>
  new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10)

function plusMonths(date: string, months: number): string {
  const [year = 0, month = 0, day = 0] = date.split('-').map(Number)
  const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate()
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, last)))
    .toISOString()
    .slice(0, 10)
}

/** Business days after `from`, up to `to`. Bank holidays are not known here. */
export function businessDays(from: string, to: string): number {
  let count = 0
  for (let date = plusDays(from, 1); date <= to; date = plusDays(date, 1)) {
    if (new Date(date).getUTCDay() % 6 !== 0) count++
    if (count > WINDOW[1]) break
  }
  return count
}

/** Always counted from the start, so a charge of the 31st goes back to it after February. */
function cycle({ frequency, resource }: Authorization, number: number): string {
  const start = String(resource['startDate'])
  const step = FREQUENCIES[frequency]
  return 'days' in step
    ? plusDays(start, step.days * number)
    : plusMonths(start, step.months * number)
}

function firstCycle(authorization: Authorization, fits: (date: string) => boolean): string {
  for (let number = 0; ; number++) {
    const date = cycle(authorization, number)
    // Past the year 9999 a date is no longer written the same way.
    if (date.startsWith('+')) return '9999-12-31'
    if (fits(date)) return date
  }
}

/** The due date of the next charge that still has time to be scheduled. */
export function nextDue({ authorization, charges }: Scene): string {
  const billed = authorization.charges
    .map((key) => String(charges.get(key)?.resource['dueDate']))
    .reduce(later, '')
  return firstCycle(
    authorization,
    (date) => date > billed && businessDays(authorization.today, date) >= WINDOW[0],
  )
}

const attemptsOf = ({ authorization }: Scene, charge: string) =>
  authorization.instructions.filter((item) => item.charge === charge)

export const scheduled = ({ authorization }: Scene): Instruction | undefined =>
  authorization.instructions.find((item) => item.status === 'SCHEDULED')

/** Why a charge cannot be tried again on that day, or nothing when it can. */
function retryProblem(scene: Scene, charge: string, dueDate: string): string | undefined {
  const { authorization, charges } = scene
  const attempts = attemptsOf(scene, charge)
  const [original] = attempts
  const latest = attempts.at(-1)
  if (!authorization.retries) return 'A autorização não permite retentativas extradia.'
  if (authorization.status !== 'ACTIVE') return 'A autorização não está ativa.'
  if (!original || latest?.status !== 'REFUSED' || latest.refusalReason !== 'PAYMENT_OVERDUE') {
    return 'A retentativa só vale para uma instrução recusada no débito.'
  }
  if (charges.get(charge)?.status !== 'waiting') return 'Esta cobrança não aceita retentativa.'
  if (latest.retry >= MAX_RETRIES) return 'O limite de 3 retentativas foi atingido.'
  if (dueDate <= latest.dueDate) return 'A retentativa precisa de uma data depois da última.'
  if (dueDate > plusDays(original.dueDate, RETRY_DAYS)) {
    return 'A retentativa deve ocorrer em até 7 dias corridos após o vencimento original.'
  }
  if (dueDate >= firstCycle(authorization, (date) => date > original.dueDate)) {
    return 'A retentativa não pode alcançar o próximo ciclo.'
  }
  return undefined
}

/** The refused charge that can still be tried again, and the earliest day for it. */
export function retryable(scene: Scene): { charge: string; dueDate: string } | undefined {
  return scene.authorization.charges
    .map((charge) => ({
      charge,
      dueDate: plusDays(attemptsOf(scene, charge).at(-1)?.dueDate ?? scene.authorization.today, 1),
    }))
    .findLast(({ charge, dueDate }) => !retryProblem(scene, charge, dueDate))
}

export function steps(scene: Scene): Step[] {
  const { status } = scene.authorization
  if (status === 'CREATED') return ['approve', 'refuse', 'expire']
  if (status !== 'ACTIVE') return []
  if (scheduled(scene)) return ['pay', 'fail', 'cancel']
  return retryable(scene) ? ['retry', 'next', 'cancel'] : ['next', 'cancel']
}

/** Plays one step: changes the scene and returns the notices, in the order they happen. */
export function play(scene: Scene, step: Step): Sent[] {
  const { authorization, charges } = scene
  switch (step) {
    case 'approve':
      return [...firstPayment(scene), end(authorization, 'ACTIVE', 'ACTIVATED')]
    case 'refuse':
      // The trap in the docs: the money arrives, but the bank does not confirm the authorization.
      return [...firstPayment(scene), end(authorization, 'REFUSED', 'REFUSED')]
    case 'expire':
      return [end(authorization, 'REFUSED', 'REFUSED')]
    case 'cancel':
      return cancel(scene, 'REQUESTED_BY_PAYER_USER')
    case 'next': {
      const sent = giveUp(scene)
      const dueDate = nextDue(scene)
      const { customerId, description, finishDate } = authorization.resource
      if (finishDate && dueDate > String(finishDate)) {
        authorization.today = String(finishDate)
        return [...sent, end(authorization, 'EXPIRED', 'EXPIRED')]
      }
      const charge = asaas.createCharge({
        customer: customerId,
        billingType: 'PIX',
        value: authorization.amount ?? authorization.firstAmount,
        dueDate,
        description,
      })
      sent.push(...addCharge(scene, charge))
      return sent
    }
    case 'pay': {
      const instruction = scheduled(scene)!
      const charge = charges.get(instruction.charge)!
      instruction.status = 'DONE'
      authorization.today = later(authorization.today, instruction.dueDate)
      asaas.change(charge, 'paid', 0)
      charge.resource['confirmedDate'] = instruction.dueDate
      charge.resource['clientPaymentDate'] = instruction.dueDate
      return [{ key: charge.key, ...asaas.notice(charge) }]
    }
    case 'fail': {
      const instruction = scheduled(scene)!
      instruction.status = 'REFUSED'
      instruction.refusalReason = 'PAYMENT_OVERDUE'
      authorization.today = later(authorization.today, instruction.dueDate)
      const sent = [instructionNotice(authorization, instruction, 'REFUSED')]
      const again = !retryProblem(scene, instruction.charge, plusDays(instruction.dueDate, 1))
      return again ? sent : [...sent, overdue(charges.get(instruction.charge)!)]
    }
    case 'retry': {
      const { charge, dueDate } = retryable(scene)!
      return retry(scene, charge, dueDate)
    }
  }
}

/** The QR Code is paid. Its charge is only born now. */
function firstPayment({ authorization, charges }: Scene): Sent[] {
  const charge = asaas.createCharge({
    customer: authorization.resource['customerId'],
    billingType: 'PIX',
    value: authorization.firstAmount,
    dueDate: asaas.day(Date.now()),
    description: authorization.firstDescription || authorization.resource['description'],
  })
  charge.authorization = authorization.key
  charge.pix = authorization.pix
  charges.set(charge.key, charge)
  authorization.charges.push(charge.key)
  const created = { key: charge.key, ...asaas.createdNotice(charge) }
  asaas.change(charge, 'paid', 0)
  return [created, { key: charge.key, ...asaas.notice(charge) }]
}

/** A charge of a new cycle, created by the app or by the panel in its place. */
export function addCharge(scene: Scene, charge: Charge): Sent[] {
  const { authorization, charges } = scene
  charge.authorization = authorization.key
  charge.recurring = true
  charges.set(charge.key, charge)
  authorization.charges.push(charge.key)
  const dueDate = String(charge.resource['dueDate'])
  return [
    { key: charge.key, ...asaas.createdNotice(charge) },
    ...instruct(authorization, charge, dueDate, 0),
  ]
}

export function retry(scene: Scene, key: string, dueDate: string): Sent[] {
  const number = attemptsOf(scene, key).at(-1)!.retry + 1
  return instruct(scene.authorization, scene.charges.get(key)!, dueDate, number)
}

/** Asks the customer's bank to debit a charge. The bank only refuses an amount that is not agreed. */
function instruct(
  authorization: Authorization,
  charge: Charge,
  dueDate: string,
  number: number,
): Sent[] {
  const instruction: Instruction = {
    id: randomUUID(),
    charge: charge.key,
    paymentId: charge.id,
    endToEndIdentifier: endToEnd('E', dueDate),
    dueDate,
    status: 'AWAITING_REQUEST',
    retry: number,
    refusalReason: null,
  }
  authorization.instructions.push(instruction)
  const created = instructionNotice(authorization, instruction, 'CREATED')
  const agreed = authorization.amount === null || authorization.amount === charge.amount
  instruction.status = agreed ? 'SCHEDULED' : 'REFUSED'
  if (!agreed) instruction.refusalReason = 'AMOUNT_MISMATCH'
  return [created, instructionNotice(authorization, instruction, instruction.status)]
}

export function cancel({ authorization }: Scene, reason: string): Sent[] {
  Object.assign(authorization.resource, {
    cancellationDate: authorization.today,
    cancellationReason: reason,
  })
  return [
    end(authorization, 'CANCELLED', 'CANCELLED'),
    ...authorization.instructions
      .filter((item) => item.status === 'SCHEDULED')
      .map((item) => drop(authorization, item)),
  ]
}

/** A charge that was paid some other way, or removed, is no longer debited. */
export function release({ authorization }: Scene, charge: Charge): Sent[] {
  if (charge.status === 'waiting') return []
  return authorization.instructions
    .filter((item) => item.charge === charge.key && item.status === 'SCHEDULED')
    .map((item) => drop(authorization, item))
}

function drop(authorization: Authorization, instruction: Instruction): Sent {
  instruction.status = 'CANCELLED'
  return instructionNotice(authorization, instruction, 'CANCELLED')
}

/** The month turns and nobody tried the refused charge again. */
function giveUp(scene: Scene): Sent[] {
  const left = retryable(scene)
  return left ? [overdue(scene.charges.get(left.charge)!)] : []
}

function overdue(charge: Charge): Sent {
  asaas.change(charge, 'expired', 0)
  return { key: charge.key, ...asaas.notice(charge) }
}

function end(authorization: Authorization, status: AuthorizationStatus, event: string): Sent {
  authorization.status = status
  // The QR Code only makes sense before the first payment.
  Object.assign(authorization.resource, { status, payload: null, encodedImage: null })
  return authorizationNotice(authorization, event)
}

const envelope = (key: string, event: string, content: Resource): Sent => ({
  key,
  event,
  body: {
    id: asaas.eventId(),
    event,
    dateCreated: asaas.moment(Date.now()),
    account: { id: '00000000-0000-0000-0000-000000000000', ownerId: null },
    ...content,
  },
})

export const authorizationNotice = ({ key, resource }: Authorization, event: string): Sent =>
  envelope(key, `PIX_AUTOMATIC_RECURRING_AUTHORIZATION_${event}`, {
    authorization: structuredClone(resource),
  })

const instructionNotice = (authorization: Authorization, item: Instruction, event: string): Sent =>
  envelope(authorization.key, `PIX_AUTOMATIC_RECURRING_PAYMENT_INSTRUCTION_${event}`, {
    paymentInstruction: instructionResource(authorization, item),
  })

const instructionResource = ({ id, resource }: Authorization, item: Instruction): Resource => ({
  id: item.id,
  endToEndIdentifier: item.endToEndIdentifier,
  authorization: {
    id,
    endToEndIdentifier: resource['endToEndIdentifier'],
    customerId: resource['customerId'],
  },
  dueDate: item.dueDate,
  status: item.status,
  paymentId: item.paymentId,
  purpose: item.retry ? 'RETRY_AFTER_DUE_DATE' : 'SCHEDULE',
  refusalReason: item.refusalReason,
  retryAttempt: item.retry || null,
})

/** The shape of the Central Bank ids, with a bank code that does not exist. */
const endToEnd = (prefix: string, date: string) =>
  `${prefix}00000000${date.replaceAll('-', '')}${randomBytes(6).toString('hex').slice(0, 11)}`

const invalid = (field: string, description: string) =>
  asaas.fail(400, `invalid_${field}`, description)

export function createAuthorization(input: Resource): Authorization {
  const { frequency, contractId, startDate, finishDate, value: given, minLimitValue } = input
  const { paymentCreationMode = 'MANUAL', retryPolicy = 'NOT_ALLOWED', description } = input
  if (paymentCreationMode === 'SUBSCRIPTION') {
    throw asaas.fail(
      501,
      'not_implemented',
      'A maquininha simula o Pix Automático só com paymentCreationMode MANUAL.',
    )
  }
  if (paymentCreationMode !== 'MANUAL') {
    throw invalid('paymentCreationMode', 'O campo paymentCreationMode é inválido.')
  }
  if (typeof frequency !== 'string' || !Object.hasOwn(FREQUENCIES, frequency)) {
    throw invalid('frequency', 'O campo frequency deve ser informado.')
  }
  if (typeof contractId !== 'string' || !contractId || contractId.length > 35) {
    throw invalid('contractId', 'O campo contractId deve ser informado, com até 35 caracteres.')
  }
  if (!asaas.isDay(startDate)) {
    throw invalid('startDate', 'O campo startDate deve ser informado.')
  }
  if (finishDate != null && (!asaas.isDay(finishDate) || finishDate < startDate)) {
    throw invalid('finishDate', 'O campo finishDate é inválido.')
  }
  if (given != null && !isAmount(given)) throw invalid('value', 'O campo value é inválido.')
  const value = given == null ? null : cents(given)
  if (minLimitValue != null && (value !== null || !isAmount(minLimitValue))) {
    throw invalid('minLimitValue', 'O campo minLimitValue não pode ser usado com value.')
  }
  if (description != null && (typeof description !== 'string' || description.length > 35)) {
    throw invalid('description', 'O campo description aceita até 35 caracteres.')
  }
  if (retryPolicy !== 'NOT_ALLOWED' && retryPolicy !== 'ALLOW_THREE_IN_SEVEN_DAYS') {
    throw invalid('retryPolicy', 'O campo retryPolicy é inválido.')
  }
  const qr = (input['immediateQrCode'] ?? {}) as Resource
  const { expirationSeconds, originalValue: first } = qr
  if (!Number.isInteger(expirationSeconds) || Number(expirationSeconds) <= 0) {
    throw invalid('expirationSeconds', 'O campo immediateQrCode.expirationSeconds é inválido.')
  }
  if (!isAmount(first)) {
    throw invalid('originalValue', 'O campo immediateQrCode.originalValue deve ser informado.')
  }
  const originalValue = cents(first)

  const now = Date.now()
  const id = randomUUID()
  const pix = pixCode(originalValue, id)
  const expiresAt = now + Number(expirationSeconds) * 1000
  // The largest date JavaScript knows.
  if (expiresAt > 8.64e15) {
    throw invalid('expirationSeconds', 'O campo immediateQrCode.expirationSeconds é inválido.')
  }
  return {
    key: `asaas:${id}`,
    provider: 'asaas',
    id,
    webhook: '',
    status: 'CREATED',
    frequency: frequency as Frequency,
    amount: value,
    firstAmount: originalValue,
    firstDescription: text(qr['description']),
    retries: retryPolicy === 'ALLOW_THREE_IN_SEVEN_DAYS',
    today: asaas.day(now),
    pix,
    createdAt: now,
    expiresAt,
    charges: [],
    instructions: [],
    last: null,
    resource: {
      id,
      status: 'CREATED',
      contractId,
      customerId: input['customerId'],
      description: description ?? null,
      frequency,
      value,
      minLimitValue: minLimitValue == null ? null : cents(minLimitValue),
      startDate,
      finishDate: finishDate ?? null,
      cancellationDate: null,
      cancellationReason: null,
      endToEndIdentifier: endToEnd('RR', asaas.day(now)),
      payload: pix,
      encodedImage: qrPng(pix),
      immediateQrCode: {
        conciliationIdentifier: randomBytes(16).toString('hex'),
        expirationDate: asaas.moment(expiresAt),
      },
      originType: 'IMMEDIATE_PAYMENT_AND_RECURRING_QR_CODE',
      subscriptionId: null,
      paymentCreationMode,
      retryPolicy,
    },
  }
}

/** The routes under /v3/pix/automatic. */
export function handle(
  simulator: Simulator,
  { method, query, body }: ApiRequest,
  [collection, id = '', action = '']: string[],
): [number, unknown] | undefined {
  if (collection === 'authorizations' && !action) {
    if (!id && method === 'POST') {
      asaas.checkCustomer(simulator, body['customerId'])
      const authorization = createAuthorization(body)
      void simulator.authorize(authorization)
      return [200, authorization.resource]
    }
    if (!id && method === 'GET') {
      const all = [...simulator.authorizations.values()].map(({ resource }) => resource).reverse()
      return [200, asaas.list(all, query, ['status', 'customerId', 'subscriptionId'])]
    }
    const authorization = simulator.authorizations.get(`asaas:${id}`)
    if (!authorization) throw new ApiError(404, {})
    if (method === 'GET') {
      simulator.consulted(authorization)
      return [200, authorization.resource]
    }
    if (method === 'DELETE') {
      if (authorization.status !== 'ACTIVE') {
        throw asaas.fail(400, 'invalid_action', 'Só é possível cancelar uma autorização ativa.')
      }
      void simulator.play(authorization, (scene) => cancel(scene, 'REQUESTED_BY_RECEIVER_USER'))
      return [200, authorization.resource]
    }
    return undefined
  }

  if (collection !== 'paymentInstructions') return undefined
  const all = [...simulator.authorizations.values()].flatMap((authorization) =>
    authorization.instructions.map((item) => ({ authorization, item })),
  )
  if (!id && method === 'GET') {
    const owner = query.get('authorizationId')
    const customer = query.get('customerId')
    const items = all
      .filter(({ authorization: { id } }) => !owner || id === owner)
      .filter(({ authorization: { resource } }) => !customer || resource['customerId'] === customer)
      .map(({ authorization, item }) => instructionResource(authorization, item))
      .reverse()
    return [200, asaas.list(items, query, ['status', 'paymentId'])]
  }
  const found = all.find(({ item }) => item.id === id)
  if (!found) throw new ApiError(404, {})
  const { authorization, item } = found
  if (method === 'GET' && !action) {
    simulator.consulted(authorization)
    return [200, instructionResource(authorization, item)]
  }
  if (method === 'POST' && action === 'retries') {
    const { dueDate } = body
    if (!asaas.isDay(dueDate)) throw invalid('dueDate', 'O campo dueDate deve ser informado.')
    const problem = retryProblem(simulator.scene(authorization), item.charge, dueDate)
    if (problem) throw asaas.fail(400, 'invalid_action', problem)
    void simulator.play(authorization, (scene) => retry(scene, item.charge, dueDate))
    return [201, instructionResource(authorization, authorization.instructions.at(-1)!)]
  }
  return undefined
}

/** A charge the app created for an authorization, through POST /v3/payments. */
export function handleCharge(simulator: Simulator, body: Resource): [number, unknown] {
  const authorization = simulator.authorizations.get(
    `asaas:${text(body['pixAutomaticAuthorizationId'])}`,
  )
  if (authorization?.status !== 'ACTIVE') {
    throw invalid(
      'pixAutomaticAuthorizationId',
      'O campo pixAutomaticAuthorizationId aceita apenas autorizações com status ACTIVE.',
    )
  }
  if (body['billingType'] !== 'PIX') {
    throw invalid('billingType', 'Uma cobrança do Pix Automático precisa de billingType PIX.')
  }
  const charge = asaas.createCharge(body)
  const days = businessDays(authorization.today, String(charge.resource['dueDate']))
  void simulator.play(authorization, (scene) => addCharge(scene, charge))
  if (days < WINDOW[0] || days > WINDOW[1]) {
    simulator.hint(
      charge.key,
      `Esta cobrança vence ${days < WINDOW[0] ? 'cedo' : 'longe'} demais. O Asaas pede que ela seja criada entre 2 e 10 dias úteis antes do vencimento. Aqui ela foi aceita para você testar.`,
    )
  }
  return [200, charge.resource]
}
