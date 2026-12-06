import { setTimeout as sleep } from 'node:timers/promises'
import { aborted } from 'node:util'
import { WB_ORIGINS, WB_WAREHOUSE_ID, type Config } from '../config.ts'

const routes = {
  warehouses: { method: 'GET', url: `${WB_ORIGINS.marketplace}/api/v3/warehouses` },
  catalog: { method: 'POST', url: `${WB_ORIGINS.content}/content/v2/get/cards/list` },
  stocks: { method: 'POST', url: `${WB_ORIGINS.marketplace}/api/v3/stocks/${WB_WAREHOUSE_ID}` },
  updateStocks: { method: 'PUT', url: `${WB_ORIGINS.marketplace}/api/v3/stocks/${WB_WAREHOUSE_ID}` },
} as const

type Endpoint = keyof typeof routes
type ReadEndpoint = Exclude<Endpoint, 'updateStocks'>
type ErrorCode =
  | 'invalid_config' | 'cancelled' | 'deadline' | 'timeout' | 'network'
  | 'access_denied' | 'http' | 'invalid_response'
  | 'warehouse_missing' | 'catalog_cursor_repeated' | 'catalog_page_limit' | 'invalid_batch'

interface ErrorDetails {
  readonly endpoint?: Endpoint
  readonly status?: number
  readonly attempts?: number
}

export class WbError extends Error {
  readonly code: ErrorCode
  readonly details: ErrorDetails

  constructor(code: ErrorCode, message: string, details: ErrorDetails = {}) {
    super(message)
    this.name = 'WbError'
    this.code = code
    this.details = details
  }
}

export interface WbReadContext {
  // An absolute time on the same monotonic clock as performance.now().
  readonly deadlineAtMs: number
  readonly signal?: AbortSignal
  readonly stopSignal?: AbortSignal
  readonly runId?: string
  readonly stage?: string
  readonly batch?: number
}

export interface WbExchange {
  readonly runId: string | undefined
  readonly stage: string
  readonly batch: number | undefined
  readonly attempt: number
  readonly method: string
  readonly path: string
  readonly status: number | null
  readonly durationMs: number
  readonly requestBody: object | null
  readonly responseBody: unknown
  readonly error: string | undefined
}

export interface WbTransportOptions {
  readonly fetch?: typeof fetch
  readonly onExchange?: (exchange: WbExchange) => void
  readonly clock?: {
    now(): number
    sleep(ms: number, signal: AbortSignal): Promise<void>
  }
}

export type WbWriteResponse =
  | { kind: 'response'; status: number; body: unknown }
  | { kind: 'not_sent'; error: unknown }
  | { kind: 'uncertain'; error: WbError }

const systemClock = {
  now: () => performance.now(),
  sleep: (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }),
}

const maxTimerMs = 2_147_483_647

function rateLimitDelay(headers: Headers): number | undefined {
  for (const name of ['x-ratelimit-retry', 'x-ratelimit-reset']) {
    const raw = headers.get(name)
    if (raw === null || !/^\d+(?:\.\d+)?$/.test(raw)) continue
    const delay = Math.ceil(Number(raw) * 1_000)
    if (Number.isSafeInteger(delay)) return delay
  }
  return undefined
}

function backoff(attempt: number): number {
  return Math.min(1_000 * 2 ** (attempt - 1), 30_000)
}

function isRetryable(error: WbError): boolean {
  const { status } = error.details
  return error.code === 'network' || error.code === 'timeout' ||
    (error.code === 'http' && status !== undefined && (status === 429 || (status >= 500 && status <= 599)))
}

export class WbTransport {
  readonly #config: Config['wb']
  readonly #fetch: typeof fetch
  readonly #clock: NonNullable<WbTransportOptions['clock']>
  readonly #onExchange: WbTransportOptions['onExchange']
  #notBefore = 0
  #queue = Promise.resolve()

  constructor(config: Config['wb'], options: WbTransportOptions = {}) {
    if (config.warehouseId !== WB_WAREHOUSE_ID || config.contentApiUrl !== WB_ORIGINS.content ||
      config.marketplaceApiUrl !== WB_ORIGINS.marketplace || config.commonApiUrl !== WB_ORIGINS.common) {
      throw new WbError('invalid_config', 'Разрешены только учебные хосты WB и склад 132428.')
    }

    this.#config = { ...config }
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#clock = options.clock ?? systemClock
    this.#onExchange = options.onExchange
  }

  async read(endpoint: ReadEndpoint, context: WbReadContext, body?: object): Promise<unknown> {
    return this.#withSlot(endpoint, context, async (signal) => {
      for (let attempt = 1; ; attempt++) {
        await this.#waitForRequest(endpoint, context, signal)
        try {
          return await this.#readAttempt(endpoint, body, context, signal, attempt)
        } catch (error) {
          if (!(error instanceof WbError) || !isRetryable(error) || attempt > this.#config.maxRetries) throw error
          if (error.details.status !== 429) this.#defer(backoff(attempt))
        }
      }
    })
  }

  async writeStocks(
    body: object,
    context: WbReadContext,
    beforeSend: (signal: AbortSignal) => Promise<void>,
  ): Promise<WbWriteResponse> {
    const endpoint = 'updateStocks'
    let sent = false
    let timeout: AbortSignal | undefined
    try {
      return await this.#withSlot(endpoint, context, async (signal) => {
        await this.#waitForRequest(endpoint, context, signal)
        try {
          await beforeSend(signal)
        } catch (error) {
          this.assertActive(endpoint, context, signal)
          throw error
        }
        this.assertActive(endpoint, context, signal)
        timeout = AbortSignal.timeout(this.#config.requestTimeoutMs)
        // Shutdown cancels the wait for a PUT, but lets a dispatched request finish.
        const { stopSignal, ...inFlight } = context
        const requestSignal = AbortSignal.any([this.signalFor(endpoint, inFlight), timeout])
        sent = true
        const response = await this.#exchange(endpoint, body, context, requestSignal, 1)
        return { kind: 'response', status: response.status, body: response.data }
      })
    } catch (error) {
      if (!sent) return { kind: 'not_sent', error }
      return {
        kind: 'uncertain',
        error: new WbError(timeout?.aborted ? 'timeout' : 'network', 'Исход запроса записи WB неизвестен.', {
          endpoint, attempts: 1,
        }),
      }
    }
  }

  async #withSlot<T>(
    endpoint: Endpoint,
    context: WbReadContext,
    useSlot: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const signal = this.signalFor(endpoint, context)
    const previous = this.#queue
    const slot = Promise.withResolvers<void>()
    this.#queue = previous.then(() => slot.promise)

    try {
      await Promise.race([previous, aborted(signal, slot)])
      return await useSlot(signal)
    } finally {
      slot.resolve()
    }
  }

  signalFor(endpoint: Endpoint, context: WbReadContext): AbortSignal {
    this.assertActive(endpoint, context)
    const remaining = context.deadlineAtMs - this.#clock.now()
    const budget = AbortSignal.timeout(Math.min(maxTimerMs, Math.max(1, Math.ceil(remaining))))
    const signals = [budget]
    if (context.signal) signals.push(context.signal)
    if (context.stopSignal) signals.push(context.stopSignal)
    return signals.length === 1 ? budget : AbortSignal.any(signals)
  }

  assertActive(endpoint: Endpoint, context: WbReadContext, signal?: AbortSignal): void {
    if (context.signal?.aborted || context.stopSignal?.aborted) {
      throw new WbError('cancelled', 'Запрос WB отменён.', { endpoint })
    }
    if (signal?.aborted || !Number.isFinite(context.deadlineAtMs) || this.#clock.now() >= context.deadlineAtMs) {
      throw new WbError('deadline', 'Истёк срок прохода при обращении к WB.', { endpoint })
    }
  }

  async #waitForRequest(endpoint: Endpoint, context: WbReadContext, signal: AbortSignal): Promise<void> {
    while (true) {
      this.assertActive(endpoint, context, signal)
      const wait = this.#notBefore - this.#clock.now()
      if (wait <= 0) return
      if (this.#notBefore >= context.deadlineAtMs) {
        throw new WbError('deadline', 'Пауза перед запросом WB выходит за срок прохода.', { endpoint })
      }
      try {
        await this.#clock.sleep(Math.ceil(wait), signal)
      } catch (error) {
        this.assertActive(endpoint, context, signal)
        throw error
      }
    }
  }

  #defer(ms: number): void {
    this.#notBefore = Math.max(this.#notBefore, this.#clock.now() + ms)
  }

  async #exchange(
    endpoint: Endpoint, body: object | undefined, context: WbReadContext,
    signal: AbortSignal, attempt: number,
  ): Promise<{ status: number; data: unknown; invalidJson: boolean }> {
    const route = routes[endpoint]
    const headers = { Authorization: this.#config.token }
    const json = body === undefined ? {} : {
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
    const started = this.#clock.now()
    let status: number | null = null
    let text: string | null = null
    let data: unknown
    let invalidJson = false
    let failure: string | undefined
    this.#defer(this.#config.minIntervalMs)
    try {
      const response = await this.#fetch(route.url, {
        method: route.method, headers, redirect: 'manual', signal, ...json,
      })
      status = response.status
      if (status === 429) {
        this.#defer(rateLimitDelay(response.headers) ?? backoff(attempt))
      } else if (response.ok && response.headers.get('x-ratelimit-remaining') === '0') {
        this.#defer(rateLimitDelay(response.headers) ?? this.#config.minIntervalMs)
      }

      const required = endpoint !== 'updateStocks' && status === 200
      if (required || status === 400 || status === 406 || status === 409 || this.#onExchange) {
        try {
          text = await response.text()
        } catch (error) {
          if (required) throw error
          failure = error instanceof Error ? error.message : 'Не удалось прочитать тело ответа WB.'
        }
        if (text !== null && (text !== '' || required)) {
          try {
            data = JSON.parse(text)
          } catch {
            invalidJson = true
          }
        }
      } else {
        void response.body?.cancel().catch(() => undefined)
      }
      return { status, data, invalidJson }
    } catch (error) {
      failure = error instanceof Error ? error.message : 'Ошибка HTTP-обмена с WB.'
      throw error
    } finally {
      this.#onExchange?.({
        runId: context.runId, stage: context.stage ?? endpoint, batch: context.batch, attempt,
        method: route.method, path: new URL(route.url).pathname, status,
        durationMs: Math.max(0, Math.round(this.#clock.now() - started)),
        requestBody: body ?? null, responseBody: data === undefined ? text : data,
        error: failure ?? (invalidJson && status === 200 ? 'Некорректный JSON ответа.' : undefined),
      })
    }
  }

  async #readAttempt(
    endpoint: ReadEndpoint, body: object | undefined, context: WbReadContext,
    signal: AbortSignal, attempt: number,
  ): Promise<unknown> {
    this.assertActive(endpoint, context, signal)
    const timeout = AbortSignal.timeout(this.#config.requestTimeoutMs)
    const requestSignal = AbortSignal.any([signal, timeout])
    const details = { endpoint, attempts: attempt }

    let response
    try {
      response = await this.#exchange(endpoint, body, context, requestSignal, attempt)
    } catch {
      this.assertActive(endpoint, context, signal)
      if (timeout.aborted) throw new WbError('timeout', 'Истекло время запроса к WB.', details)
      throw new WbError('network', 'Сетевая ошибка при чтении WB.', details)
    }
    const { status, data, invalidJson } = response
    if (status !== 200) {
      const code = status === 401 || status === 403 ? 'access_denied' : 'http'
      throw new WbError(code, `WB ответил HTTP ${status}.`, { ...details, status })
    }
    this.assertActive(endpoint, context, signal)
    if (timeout.aborted) throw new WbError('timeout', 'Истекло время запроса к WB.', details)
    if (invalidJson) throw new WbError('invalid_response', 'WB вернул некорректный JSON.', { ...details, status })
    return data
  }
}
