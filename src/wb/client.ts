import { z } from 'zod'
import { WB_WAREHOUSE_ID, type Config } from '../config.ts'
import { MAX_STOCK_AMOUNT, type CatalogIndex, type CatalogVariant } from '../targets.ts'
import { WbError, WbTransport, type WbReadContext, type WbTransportOptions } from './transport.ts'

export { WbError, type WbReadContext } from './transport.ts'

export const WB_STOCK_BATCH_LIMIT = 1_000
const catalogPageSize = 100
const maxCatalogPages = 250

const id = z.int().positive()
const amount = z.int().nonnegative()
const warehouses = z.array(z.object({ id }))
const barcode = z.string().min(1).refine((value) => value === value.trim())
const catalogPage = z.object({
  cards: z.array(z.object({
    nmID: id,
    vendorCode: z.string().min(1),
    sizes: z.array(z.object({ chrtID: id, skus: z.array(barcode) })),
  })).max(catalogPageSize),
  cursor: z.object({
    total: amount.max(catalogPageSize),
    updatedAt: z.unknown().optional(),
    nmID: z.unknown().optional(),
  }),
})
const nextCursor = z.object({ updatedAt: z.iso.datetime({ offset: true }), nmID: id })
const stockResponse = z.object({ stocks: z.array(z.unknown()) })
const stockRow = z.object({ chrtId: id, amount: z.unknown().optional() })
const stockBatch = z.array(id).max(WB_STOCK_BATCH_LIMIT)
const stockUpdates = z.array(z.object({ chrtId: id, amount: amount.max(MAX_STOCK_AMOUNT) }))
  .min(1).max(WB_STOCK_BATCH_LIMIT)
const generalRejection = z.strictObject({ code: z.string(), message: z.string() })
const positionRejection = z.object({
  code: z.string(), message: z.string(), data: z.array(z.object({ chrtId: id })),
})
const invalidRequestCodes = new Set(['IncorrectRequestBody', 'IncorrectRequest', 'IncorrectParameter', 'SKUUploadDisabled'])
const invalidPositionCodes = new Set([
  'UploadDataLimit', 'CargoWarehouseRestrictionMGT', 'CargoWarehouseRestrictionSGT',
  'CargoWarehouseRestrictionSGTKGTPlus', 'CargoWarehouseRestrictionKGTPlus',
  'NotFound', 'DeliveryTypeRestriction', 'SubjectRestriction', 'TnvedRequired',
])

type Cursor = z.output<typeof nextCursor>

export type StockFact =
  | { kind: 'known'; amount: number }
  | { kind: 'unknown'; reason: 'missing' | 'invalid_amount' }
  | { kind: 'unknown'; reason: 'conflicting_amounts'; amounts: readonly number[] }

export interface StockUpdate {
  readonly chrtId: number
  readonly amount: number
}

export type StockWriteResult =
  | { kind: 'not_sent'; error: unknown }
  | { kind: 'uncertain'; error: WbError }
  | { kind: 'accepted'; status: 204 }
  | { kind: 'deferred' | 'access_denied'; status: number }
  | { kind: 'needs_verification'; status: number; rejected: ReadonlyMap<number, string> }

function rejectedUpdates(status: number, body: unknown, ids: ReadonlySet<number>): ReadonlyMap<number, string> {
  const rejected = new Map<number, string>()
  if (status !== 400 && status !== 409) return rejected
  const general = generalRejection.safeParse(body)
  if (status === 400 && general.success && invalidRequestCodes.has(general.data.code)) {
    for (const id of ids) rejected.set(id, general.data.code)
    return rejected
  }
  for (const item of Array.isArray(body) ? body : [body]) {
    const parsed = positionRejection.safeParse(item)
    if (!parsed.success) continue
    const { code, data } = parsed.data
    if (status === 409 && !invalidPositionCodes.has(code)) continue
    const reason = invalidRequestCodes.has(code) || invalidPositionCodes.has(code) ? code : 'HTTP 400'
    for (const { chrtId } of data) {
      if (ids.has(chrtId)) rejected.set(chrtId, reason)
    }
  }
  return rejected
}

function resolveStockFacts(chrtIds: readonly number[], rows: readonly unknown[]): ReadonlyMap<number, StockFact> {
  const requested = new Set(chrtIds)
  const amountsById = new Map<number, Set<number>>()
  const invalidAmounts = new Set<number>()

  for (const row of rows) {
    const decoded = stockRow.safeParse(row)
    if (!decoded.success || !requested.has(decoded.data.chrtId)) continue
    const { chrtId } = decoded.data
    const value = amount.safeParse(decoded.data.amount)
    if (!value.success) {
      invalidAmounts.add(chrtId)
      continue
    }
    const values = amountsById.get(chrtId)
    if (values) values.add(value.data)
    else amountsById.set(chrtId, new Set([value.data]))
  }

  const facts = new Map<number, StockFact>()
  for (const chrtId of chrtIds) {
    const values = [...(amountsById.get(chrtId) ?? [])]
    const [value] = values
    if (invalidAmounts.has(chrtId)) facts.set(chrtId, { kind: 'unknown', reason: 'invalid_amount' })
    else if (value === undefined) facts.set(chrtId, { kind: 'unknown', reason: 'missing' })
    else if (values.length > 1) facts.set(chrtId, { kind: 'unknown', reason: 'conflicting_amounts', amounts: values })
    else facts.set(chrtId, { kind: 'known', amount: value })
  }
  return facts
}

export class WbClient {
  readonly #transport: WbTransport
  #warehouseVerifiedFor: WbReadContext | undefined

  constructor(config: Config['wb'], options: WbTransportOptions = {}) {
    this.#transport = new WbTransport(config, options)
  }

  async verifyWarehouse(context: WbReadContext): Promise<void> {
    this.#warehouseVerifiedFor = undefined
    const result = warehouses.safeParse(await this.#transport.read('warehouses', context))
    if (!result.success) {
      throw new WbError('invalid_response', 'WB вернул некорректный список складов.', { endpoint: 'warehouses' })
    }
    if (!result.data.some((warehouse) => warehouse.id === WB_WAREHOUSE_ID)) {
      throw new WbError('warehouse_missing', 'В списке WB нет склада 132428.', { endpoint: 'warehouses' })
    }
    this.#warehouseVerifiedFor = context
  }

  assertActive(context: WbReadContext): void {
    this.#transport.assertActive('stocks', context)
  }

  runSignal(context: WbReadContext): AbortSignal {
    return this.#transport.signalFor('stocks', context)
  }

  async readCatalog(context: WbReadContext): Promise<CatalogIndex> {
    const index = new Map<string, CatalogVariant[]>()
    const seenCursors = new Set<string>()
    const seenCards = new Set<number>()
    const seenVariants = new Set<number>()
    let cursor: Cursor | undefined

    for (let page = 1; page <= maxCatalogPages; page++) {
      const payload = await this.#transport.read('catalog', { ...context, batch: page }, {
        settings: { sort: { ascending: true }, cursor: { limit: catalogPageSize, ...cursor }, filter: { withPhoto: -1 } },
      })
      const result = catalogPage.safeParse(payload)
      if (!result.success || result.data.cursor.total !== result.data.cards.length) {
        throw new WbError('invalid_response', 'WB вернул повреждённую страницу каталога.', { endpoint: 'catalog' })
      }

      const { cards, cursor: rawCursor } = result.data
      const { total } = rawCursor
      if (total === catalogPageSize) {
        const decoded = nextCursor.safeParse(rawCursor)
        if (!decoded.success) {
          throw new WbError('invalid_response', 'На полной странице нет корректного курсора.', { endpoint: 'catalog' })
        }
        cursor = decoded.data
        const key = JSON.stringify([cursor.updatedAt, cursor.nmID])
        if (seenCursors.has(key)) {
          throw new WbError('catalog_cursor_repeated', 'WB повторил курсор каталога.', { endpoint: 'catalog' })
        }
        seenCursors.add(key)
      }

      for (const card of cards) {
        if (seenCards.has(card.nmID)) {
          throw new WbError('invalid_response', 'WB повторил карточку в каталоге.', { endpoint: 'catalog' })
        }
        seenCards.add(card.nmID)
        for (const size of card.sizes) {
          if (seenVariants.has(size.chrtID)) {
            throw new WbError('invalid_response', 'WB повторил ID варианта в каталоге.', { endpoint: 'catalog' })
          }
          seenVariants.add(size.chrtID)
          const variant: CatalogVariant = {
            chrtId: size.chrtID, vendorCode: card.vendorCode, barcodes: [...new Set(size.skus)],
          }
          for (const sku of variant.barcodes) {
            const links = index.get(sku)
            if (links) links.push(variant)
            else index.set(sku, [variant])
          }
        }
      }
      this.#transport.assertActive('catalog', context)
      if (total < catalogPageSize) return index
    }

    throw new WbError('catalog_page_limit', 'Достигнут предел страниц каталога WB.', { endpoint: 'catalog' })
  }

  async readStockBatch(chrtIds: readonly number[], context: WbReadContext): Promise<ReadonlyMap<number, StockFact>> {
    const batch = stockBatch.safeParse([...new Set(chrtIds)])
    if (!batch.success) {
      throw new WbError('invalid_batch', 'Пакет должен содержать не более 1000 корректных ID.', { endpoint: 'stocks' })
    }
    if (batch.data.length === 0) return new Map()

    const result = stockResponse.safeParse(await this.#transport.read('stocks', context, { chrtIds: batch.data }))
    if (!result.success) {
      throw new WbError('invalid_response', 'WB вернул ответ без массива остатков.', { endpoint: 'stocks' })
    }
    return resolveStockFacts(batch.data, result.data.stocks)
  }

  async writeStockBatch(
    updates: readonly StockUpdate[],
    context: WbReadContext,
    beforeSend: (signal: AbortSignal) => Promise<void>,
    batchNumber?: number,
  ): Promise<StockWriteResult> {
    if (context !== this.#warehouseVerifiedFor) {
      return {
        kind: 'not_sent',
        error: new WbError('warehouse_missing', 'Склад 132428 не проверен для текущего прохода.'),
      }
    }
    const batch = stockUpdates.safeParse(updates)
    const ids = new Set(batch.success ? batch.data.map(({ chrtId }) => chrtId) : [])
    if (!batch.success || ids.size !== batch.data.length) {
      return {
        kind: 'not_sent',
        error: new WbError('invalid_batch', 'Нужен пакет из 1–1000 уникальных ID с остатками 0–100000.'),
      }
    }

    const response = await this.#transport.writeStocks({ stocks: batch.data }, {
      ...context, stage: 'write', ...(batchNumber === undefined ? {} : { batch: batchNumber }),
    }, beforeSend)
    if (response.kind === 'not_sent') return { kind: 'not_sent', error: response.error }
    if (response.kind === 'uncertain') return { kind: 'uncertain', error: response.error }
    const { status, body } = response
    if (status === 204) return { kind: 'accepted', status }
    if (status === 401 || status === 403) return { kind: 'access_denied', status }
    if (status === 429) return { kind: 'deferred', status }
    const general = generalRejection.safeParse(body)
    if (status === 406 && general.success && general.data.code === 'WarehouseStocksUpdateBlock') {
      return { kind: 'deferred', status }
    }
    return { kind: 'needs_verification', status, rejected: rejectedUpdates(status, body, ids) }
  }
}
