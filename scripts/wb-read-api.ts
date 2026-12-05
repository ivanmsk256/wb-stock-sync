import { setTimeout as delay } from 'node:timers/promises'
import { array, id, nonNegativeInteger, object } from './audit-data.js'
import type { StockBatch } from './audit-data.js'

export const WAREHOUSES = [
  { id: 132428, name: 'Основной склад' },
  { id: 358801, name: 'Склад Мытищи' },
] as const

const CARDS_LIMIT = 100
const MAX_PAGES = 250
const STOCK_BATCH = 1000
const MIN_INTERVAL_MS = 1100
const MAX_ATTEMPTS = 3
const TIMEOUT_MS = 15_000
const MAX_RETRY_WAIT_MS = 60_000
const CARDS_URL = 'https://content-api.essentq.ru/content/v2/get/cards/list'

type StockUrl = `https://marketplace-api.essentq.ru/api/v3/stocks/${typeof WAREHOUSES[number]['id']}`
type ReadUrl = typeof CARDS_URL | StockUrl

interface RequestEvidence {
  endpoint: ReadUrl
  attempt: number
  status: number | 'networkError' | 'bodyReadError'
  remaining: number | null
  retrySeconds: number | null
  resetSeconds: number | null
  limit: number | null
}

class AuditReadError extends Error {}

function seconds(raw: string | null): number | null {
  if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

function serverWaitMs(headers: Headers): number {
  const retryAfter = headers.get('retry-after')
  const standardSeconds = seconds(retryAfter)
  const standardMs = standardSeconds !== null ? standardSeconds * 1000
    : retryAfter ? Math.max(Date.parse(retryAfter) - Date.now(), 0) || 0 : 0
  const wbSeconds = seconds(headers.get('x-ratelimit-retry')) ?? seconds(headers.get('x-ratelimit-reset')) ?? 0
  return Math.max(standardMs, wbSeconds * 1000)
}

function createReader(token: string, requests: RequestEvidence[]) {
  let nextRequestAt = 0

  async function post(url: ReadUrl, body: object): Promise<unknown> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const pause = nextRequestAt - performance.now()
      if (pause > 0) await delay(pause)
      nextRequestAt = performance.now() + MIN_INTERVAL_MS

      let response: Response | undefined
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { Authorization: token, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
          redirect: 'manual',
        })
      } catch {
        requests.push({ endpoint: url, attempt, status: 'networkError',
          remaining: null, retrySeconds: null, resetSeconds: null, limit: null })
      }

      let waitMs = 1000 * 2 ** (attempt - 1)
      if (response) {
        const headers = response.headers
        const evidence: RequestEvidence = {
          endpoint: url, attempt, status: response.status,
          remaining: seconds(headers.get('x-ratelimit-remaining')),
          retrySeconds: seconds(headers.get('x-ratelimit-retry')),
          resetSeconds: seconds(headers.get('x-ratelimit-reset')),
          limit: seconds(headers.get('x-ratelimit-limit')),
        }
        requests.push(evidence)
        if (response.ok) {
          try {
            return await response.json() as unknown
          } catch (error) {
            if (error instanceof SyntaxError) throw new AuditReadError('API вернул невалидный JSON.')
            evidence.status = 'bodyReadError'
          }
        } else {
          await response.body?.cancel().catch(() => undefined)
          const status = response.status
          if (status === 401 || status === 403) {
            throw new AuditReadError(`Ошибка авторизации HTTP ${status}. Чтение WB остановлено.`)
          }
          if (status !== 408 && status !== 429 && status < 500) {
            throw new AuditReadError(`Чтение WB остановлено после HTTP ${status}.`)
          }
          const retryDelay = serverWaitMs(headers)
          waitMs = Math.max(waitMs, retryDelay, status === 429 && retryDelay === 0 ? 10_000 : 0)
        }
      }
      if (attempt === MAX_ATTEMPTS) {
        throw new AuditReadError(`Временная ошибка WB после ${MAX_ATTEMPTS} попыток.`)
      }
      if (waitMs > MAX_RETRY_WAIT_MS) throw new AuditReadError('Запрошенная API пауза превышает 60 секунд.')
      nextRequestAt = Math.max(nextRequestAt, performance.now() + waitMs)
    }
    throw new AuditReadError('Чтение WB остановлено.')
  }

  return post
}

interface Page {
  count: number
  total: number | null
  cursor: { updatedAt: string, nmID: number } | null
}

interface WarehouseRead {
  id: number
  name: string
  batches: StockBatch[]
  complete: boolean
}

export interface LiveRead {
  status: 'complete' | 'partial' | 'blocked' | 'offline'
  reason: string | null
  failedStage: string | null
  cards: unknown[]
  pages: Page[]
  catalogComplete: boolean
  warehouses: WarehouseRead[]
  requests: RequestEvidence[]
}

export async function readWb(
  token: string | undefined, offline: boolean, getChrtIds: (cards: readonly unknown[]) => number[],
): Promise<LiveRead> {
  const result: LiveRead = {
    status: 'blocked', reason: null, failedStage: null, cards: [], pages: [], catalogComplete: false,
    warehouses: WAREHOUSES.map(warehouse => ({ ...warehouse, complete: false, batches: [] })),
    requests: [],
  }
  if (offline) {
    result.status = 'offline'
    result.reason = 'Запрошен локальный режим --offline.'
    return result
  }
  if (!token?.trim() || token === 'replace_me') {
    result.failedStage = 'authorization'
    result.reason = 'Действующий WB_TOKEN не задан.'
    return result
  }

  const post = createReader(token, result.requests)
  let stage = 'catalog'
  try {
    let cursor: Page['cursor'] = null
    const seen = new Set<string>()
    for (let page = 1; page <= MAX_PAGES; page++) {
      const payload = object(await post(CARDS_URL, { settings: {
        sort: { ascending: true }, cursor: { limit: CARDS_LIMIT, ...cursor }, filter: { withPhoto: -1 },
      } }))
      const cards = array(payload?.cards)
      const rawCursor = object(payload?.cursor)
      const total = nonNegativeInteger(rawCursor?.total) ? rawCursor.total : null
      const updatedAt = rawCursor?.updatedAt
      const nmID = id(rawCursor?.nmID)
      cursor = typeof updatedAt === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(updatedAt) &&
        Number.isFinite(Date.parse(updatedAt)) && nmID !== null ? { updatedAt, nmID } : null
      if (!cards) throw new AuditReadError('В ответе каталога отсутствует массив cards.')
      result.cards.push(...cards)
      result.pages.push({ count: cards.length, total, cursor })
      if (total !== cards.length || total > CARDS_LIMIT) {
        throw new AuditReadError('Размер страницы каталога расходится с cursor.total или лимитом.')
      }
      if (total < CARDS_LIMIT) {
        result.catalogComplete = true
        break
      }
      if (!cursor) throw new AuditReadError('На полной странице отсутствует корректный курсор.')
      const key = JSON.stringify(cursor)
      if (seen.has(key)) throw new AuditReadError('API повторил курсор каталога.')
      seen.add(key)
    }
    if (!result.catalogComplete) throw new AuditReadError('Достигнут предел страниц каталога.')

    const chrtIds = getChrtIds(result.cards)
    for (const [index, warehouse] of WAREHOUSES.entries()) {
      const state = result.warehouses[index]!
      stage = `stocks/${warehouse.id}`
      for (let offset = 0; offset < chrtIds.length; offset += STOCK_BATCH) {
        const requested = chrtIds.slice(offset, offset + STOCK_BATCH)
        const payload = object(await post(`https://marketplace-api.essentq.ru/api/v3/stocks/${warehouse.id}`,
          { chrtIds: requested }))
        const rows = array(payload?.stocks)
        if (!rows) throw new AuditReadError('В ответе Marketplace отсутствует массив stocks.')
        state.batches.push({ requested, rows })
      }
      state.complete = true
    }
    result.status = 'complete'
  } catch (error) {
    if (!(error instanceof AuditReadError)) throw error
    result.status = result.pages.length > 0 ? 'partial' : 'blocked'
    result.failedStage = stage
    result.reason = error.message
  }
  return result
}
