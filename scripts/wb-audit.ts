import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { analyzeCatalog, analyzeCsv, analyzeStocks, array, id, matchCatalog, object } from './audit-data.js'
import { readWb } from './wb-read-api.js'
import { renderReport } from './audit-report.js'

const root = new URL('../', import.meta.url)

function manualEvidence(raw: unknown, csv: ReturnType<typeof analyzeCsv>) {
  const postman = object(raw)
  const search = object(postman?.barcodeSearch)
  const stock = object(postman?.stocks)
  const cards = array(object(search?.response)?.cards)
  const requested = array(object(stock?.request)?.chrtIds)?.map(id).filter(value => value !== null)
  const rows = array(object(stock?.response)?.stocks)
  if (search?.statusCode !== 200 || stock?.statusCode !== 200 || !cards || !requested?.length || !rows) {
    throw new Error('В postman-results.json отсутствует ожидаемая ручная выборка.')
  }

  const catalog = analyzeCatalog(cards)
  const pagination = object(postman?.pagination)
  const page1 = array(object(pagination?.page1)?.nmIDs) ?? []
  const page2 = array(object(pagination?.page2)?.nmIDs) ?? []
  const headers = object(stock.responseHeaders)
  const observedAt = headers?.Date
  const remaining = headers?.['X-Ratelimit-Remaining']
  return {
    source: 'postman-results.json',
    pingHostsWithHttp200: Object.entries(object(postman?.ping) ?? {})
      .filter(([, response]) => object(response)?.statusCode === 200).map(([host]) => host),
    warehouseIdsObserved: (array(object(postman?.warehouses)?.response) ?? [])
      .map(row => id(object(row)?.id)).filter(value => value !== null),
    pageCounts: [page1.length, page2.length],
    uniqueNmIdsAcrossPages: new Set([...page1, ...page2]).size,
    stockResponseDate: typeof observedAt === 'string' && Number.isFinite(Date.parse(observedAt))
      ? new Date(observedAt).toISOString() : null,
    stockResponseRatelimitRemaining: typeof remaining === 'string' && /^\d+$/.test(remaining)
      ? Number(remaining) : null,
    catalog: catalog.report,
    match: matchCatalog(csv, catalog, false),
    warehouseId: id(stock.warehouseId),
    stocks: analyzeStocks([{ requested, rows }], csv, catalog, false),
    csvRowsForRequestedSizes: requested.flatMap(chrtId => (catalog.sizesById.get(chrtId) ?? [])
      .flatMap(size => size.barcodes.flatMap(barcode => csv.byBarcode.get(barcode) ?? []))),
  }
}

async function audit(offline: boolean) {
  const startedAt = new Date().toISOString()
  const [csvSource, postmanSource] = await Promise.all([
    readFile(new URL('stocks.csv', root)),
    readFile(new URL('postman-results.json', root), 'utf8'),
  ])
  const csv = analyzeCsv(csvSource)
  const manual = manualEvidence(JSON.parse(postmanSource) as unknown, csv)
  const token = process.env.WB_TOKEN?.trim()
  const live = await readWb(token, offline, cards => analyzeCatalog(cards).report.chrtIds)
  const catalog = live.pages.length ? analyzeCatalog(live.cards) : null

  const result = {
    startedAt,
    finishedAt: new Date().toISOString(),
    status: live.status,
    failedStage: live.failedStage,
    reason: live.reason,
    csv: csv.report,
    manualEvidence: manual,
    wb: {
      catalogComplete: live.catalogComplete,
      pages: live.pages,
      requests: live.requests,
      catalog: catalog?.report ?? null,
      match: catalog ? matchCatalog(csv, catalog, live.catalogComplete) : null,
      warehouses: live.warehouses.map(warehouse => ({
        id: warehouse.id,
        name: warehouse.name,
        complete: warehouse.complete,
        batches: warehouse.batches.length,
        stocks: catalog && (warehouse.complete || warehouse.batches.length > 0)
          ? analyzeStocks(warehouse.batches, csv, catalog, live.catalogComplete)
          : null,
      })),
    },
  }

  const directory = new URL('research/', root)
  await mkdir(directory, { recursive: true })
  // Hide a credential even if an upstream service ever echoes it in a reportable field.
  const redact = (value: string) => token ? value.replaceAll(token, '[REDACTED]') : value
  const json = JSON.stringify(result, (_key, value: unknown) =>
    typeof value === 'string' ? redact(value) : value, 2)
  const markdown = redact(renderReport(result))
  await Promise.all([
    writeFile(new URL('audit-results.json', directory), json + '\n'),
    writeFile(new URL('audit-report.md', directory), markdown),
  ])
  process.stdout.write(`Отчёты сохранены в research/. Статус: ${live.status}.\n`)
  if (live.reason && live.status !== 'offline') process.stderr.write(`${live.reason}\n`)
  if (live.status === 'blocked' || live.status === 'partial') process.exitCode = 1
  return result
}

export type AuditResult = Awaited<ReturnType<typeof audit>>

const args = process.argv.slice(2)
if (args.length > 1 || (args.length === 1 && args[0] !== '--offline')) {
  process.stderr.write('Допустимый аргумент: --offline.\n')
  process.exitCode = 1
} else {
  audit(args.includes('--offline')).catch(() => {
    process.stderr.write('Аудит прерван при чтении исходных файлов, анализе данных или записи отчётов.\n')
    process.exitCode = 1
  })
}
