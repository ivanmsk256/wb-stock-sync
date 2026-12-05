import { createHash } from 'node:crypto'
import { parse } from 'csv-parse/sync'

export function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function array(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

export function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function id(value: unknown): number | null {
  return nonNegativeInteger(value) && value > 0 ? value : null
}

function identifier(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.trim() === value ? value : null
}

function groupBy<T, K>(rows: Iterable<T>, key: (row: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const row of rows) {
    const groupKey = key(row)
    const group = groups.get(groupKey)
    if (group) group.push(row)
    else groups.set(groupKey, [row])
  }
  return groups
}

function quantity(raw: string | null): { amount: number | null, issues: string[] } {
  if (raw === null || raw.trim() === '') return { amount: null, issues: ['emptyAmount'] }
  const normalized = raw.trim()
  if (!/^[+-]?\d+(?:[.,]\d+)?$/.test(normalized)) {
    return { amount: null, issues: ['nonNumericAmount'] }
  }
  const numeric = Number(normalized.replace(',', '.'))
  const issues: string[] = []
  if (numeric < 0) issues.push('negativeAmount')
  if (/[.,]\d*[1-9]/.test(normalized)) issues.push('fractionalAmount')
  if (!Number.isFinite(numeric) || Math.abs(numeric) > Number.MAX_SAFE_INTEGER) {
    issues.push('unsafeAmount')
  }
  return { amount: issues.length ? null : numeric, issues }
}

interface CsvRow {
  line: number
  barcode: string | null
  rawBarcode: string | null
  rawAmount: string | null
  amount: number | null
  issues: string[]
}

export function analyzeCsv(source: Buffer) {
  // csv-parse returns record/info objects with info enabled. Its sync types omit this overload.
  const parsed = parse(source, {
    delimiter: ';', bom: true, info: true, relax_column_count: true,
  }) as unknown as { record: string[], info: { lines: number } }[]
  const [header, ...records] = parsed
  if (header?.record.length !== 2 || header.record[0] !== 'баркод' || header.record[1] !== 'остаток') {
    throw new Error('Неверный заголовок stocks.csv.')
  }

  const rows: CsvRow[] = records.map(({ record, info }) => {
    const [rawBarcode = null, rawAmount = null] = record
    const barcode = identifier(rawBarcode)
    const { amount, issues } = quantity(rawAmount)
    if (barcode === null) issues.push('invalidBarcode')
    if (record.length !== 2) issues.push('wrongColumnCount')
    return { line: info.lines, barcode, rawBarcode, rawAmount, amount, issues }
  })
  const barcodeRows = rows.flatMap(row => row.barcode === null ? [] : [{ ...row, barcode: row.barcode }])
  const byBarcode = groupBy(barcodeRows, row => row.barcode)
  const invalidRows = rows.filter(row => row.issues.length > 0)
  const identicalDuplicates = []
  const conflictingDuplicates = []
  for (const [barcode, entries] of byBarcode) {
    if (entries.length < 2) continue
    const duplicate = { barcode, rows: entries }
    if (new Set(entries.map(row => row.rawAmount)).size === 1) identicalDuplicates.push(duplicate)
    else conflictingDuplicates.push(duplicate)
  }
  return {
    byBarcode,
    report: {
      sha256: createHash('sha256').update(source).digest('hex'),
      rows: rows.length,
      uniqueBarcodes: byBarcode.size,
      validRows: rows.length - invalidRows.length,
      invalidRows: invalidRows.length,
      zeroRows: rows.filter(row => row.amount === 0 && row.issues.length === 0).length,
      anomalies: [...groupBy(invalidRows.flatMap(row => row.issues.map(issue => ({ issue, row }))),
        item => item.issue)].map(([issue, items]) => ({ issue, count: items.length, rows: items.map(item => item.row) })),
      identicalDuplicates,
      conflictingDuplicates,
    },
  }
}

interface CardLocation {
  card: number
  nmId: number | null
  vendorCode: string | null
}

interface Size extends CardLocation {
  size: number
  chrtId: number | null
  techSize: string | null
  barcodes: string[]
  cleanBarcodes: boolean
}

export function analyzeCatalog(cards: readonly unknown[]) {
  const sizes: Size[] = []
  const cardLocations: CardLocation[] = []
  const anomalies: { kind: string, card: number, nmId: number | null, vendorCode: string | null,
    size?: number, chrtId?: number | null, barcodes?: string[] }[] = []
  for (const [index, raw] of cards.entries()) {
    const card = object(raw)
    const location: CardLocation = {
      card: index + 1,
      nmId: id(card?.nmID),
      vendorCode: identifier(card?.vendorCode),
    }
    cardLocations.push(location)
    if (location.nmId === null) anomalies.push({ kind: 'invalidNmId', ...location })
    if (location.vendorCode === null) anomalies.push({ kind: 'invalidVendorCode', ...location })
    const rawSizes = array(card?.sizes) ?? []
    if (!rawSizes.length) anomalies.push({ kind: 'missingSizes', ...location })

    for (const [sizeIndex, rawSize] of rawSizes.entries()) {
      const entry = object(rawSize)
      const rawSkus = array(entry?.skus) ?? []
      const validSkus = rawSkus.map(identifier).filter(sku => sku !== null)
      const barcodes = [...new Set(validSkus)]
      const size: Size = {
        ...location,
        size: sizeIndex + 1,
        chrtId: id(entry?.chrtID),
        techSize: identifier(entry?.techSize),
        barcodes,
        cleanBarcodes: rawSkus.length === barcodes.length,
      }
      sizes.push(size)
      if (size.chrtId === null) anomalies.push({ kind: 'invalidChrtId', ...size })
      if (!barcodes.length) anomalies.push({ kind: 'noBarcodes', ...size })
      if (rawSkus.length !== validSkus.length) anomalies.push({ kind: 'invalidBarcodes', ...size })
      if (validSkus.length !== barcodes.length) anomalies.push({ kind: 'repeatedBarcodeWithinSize', ...size })
    }
  }

  const identifiedSizes = sizes.flatMap(size => size.chrtId === null ? [] : [{ ...size, chrtId: size.chrtId }])
  const sizesById = groupBy(identifiedSizes, size => size.chrtId)
  const barcodeLinks = groupBy(sizes.flatMap(size => size.barcodes.map(barcode => ({ barcode, size }))),
    link => link.barcode)
  const ids = [...sizesById.keys()].sort((a, b) => a - b)
  const barcodes = [...barcodeLinks.keys()].sort()
  const byNmId = groupBy(cardLocations.filter(card => card.nmId !== null), card => card.nmId)
  const byVendorCode = groupBy(cardLocations.filter(card => card.vendorCode !== null), card => card.vendorCode)
  return {
    sizes, sizesById, barcodeLinks,
    report: {
      receivedCards: cards.length,
      uniqueNmIds: byNmId.size,
      sizes: sizes.length,
      uniqueChrtIds: ids.length,
      uniqueBarcodes: barcodes.length,
      chrtIds: ids,
      barcodes,
      sizesWithMultipleBarcodes: sizes.filter(size => size.barcodes.length > 1),
      barcodesWithMultipleChrtIds: [...barcodeLinks].flatMap(([barcode, links]) => {
        const chrtIds = [...new Set(links.map(link => link.size.chrtId).filter(chrtId => chrtId !== null))]
        return chrtIds.length > 1 ? [{ barcode, chrtIds, sizes: links.map(link => link.size) }] : []
      }),
      repeatedChrtIds: [...sizesById].filter(([, entries]) => entries.length > 1)
        .map(([chrtId, sizes]) => ({ chrtId, sizes })),
      repeatedNmIds: [...byNmId].filter(([, entries]) => entries.length > 1)
        .map(([nmId, cards]) => ({ nmId, cards })),
      repeatedVendorCodes: [...byVendorCode].filter(([, entries]) => entries.length > 1)
        .map(([vendorCode, cards]) => ({ vendorCode, cards })),
      anomalies,
    },
  }
}

type CsvAnalysis = ReturnType<typeof analyzeCsv>
type CatalogAnalysis = ReturnType<typeof analyzeCatalog>

export function matchCatalog(csv: CsvAnalysis, catalog: CatalogAnalysis, complete: boolean) {
  const wbBarcodes = catalog.report.barcodes
  const both = wbBarcodes.filter(barcode => csv.byBarcode.has(barcode))
  const onlyCsv = complete
    ? [...csv.byBarcode.keys()].filter(barcode => !catalog.barcodeLinks.has(barcode)).sort()
    : null
  const onlyWb = wbBarcodes.filter(barcode => !csv.byBarcode.has(barcode))

  const ambiguousBarcodes = both.flatMap(barcode => {
    const csvRows = csv.byBarcode.get(barcode) ?? []
    const sizes = catalog.barcodeLinks.get(barcode)?.map(link => link.size) ?? []
    return csvRows.length > 1 || sizes.length > 1 || sizes.some(size => size.chrtId === null || size.nmId === null || !size.cleanBarcodes ||
      (catalog.sizesById.get(size.chrtId)?.length ?? 0) > 1)
      ? [{ barcode, csvRows, sizes }]
      : []
  })
  const multipleBarcodeSizes = catalog.sizes.filter(size => size.barcodes.length > 1).map(size => ({
    ...size,
    foundInCsv: size.barcodes.filter(barcode => csv.byBarcode.has(barcode)),
    absentFromCsv: size.barcodes.filter(barcode => !csv.byBarcode.has(barcode)),
  }))
  return {
    scope: complete ? 'fullCatalog' : 'observedCards',
    both, onlyCsv, onlyWb, ambiguousBarcodes,
    sizesWithSeveralBarcodesInCsv: multipleBarcodeSizes.filter(size => size.foundInCsv.length > 1),
    sizesWithPartialCsvCoverage: multipleBarcodeSizes.filter(size => size.foundInCsv.length > 0 && size.absentFromCsv.length > 0),
  }
}

export interface StockBatch {
  requested: number[]
  rows: unknown[]
}

interface AmountComparison {
  chrtId: number
  barcode: string
  csvLine: number
  csvAmount: number
  wbAmount: number
  differenceWbMinusCsv: number
}

export function analyzeStocks(
  batches: readonly StockBatch[], csv: CsvAnalysis, catalog: CatalogAnalysis, catalogComplete: boolean,
) {
  const requested = batches.flatMap(batch => batch.requested)
  const missingIds: number[] = []
  const invalidRows = []
  const valid = []
  const returnedIds = new Set<number>()
  let receivedRows = 0

  for (const [batchIndex, batch] of batches.entries()) {
    const allowed = new Set(batch.requested)
    const seen = new Set<number>()
    for (const [index, raw] of batch.rows.entries()) {
      receivedRows++
      const row = object(raw)
      const chrtId = id(row?.chrtId)
      const amount = nonNegativeInteger(row?.amount) ? row.amount : null
      if (chrtId !== null && allowed.has(chrtId)) {
        seen.add(chrtId)
        returnedIds.add(chrtId)
        if (amount !== null) valid.push({ chrtId, amount })
      }
      if (chrtId === null || !allowed.has(chrtId) || amount === null) {
        invalidRows.push({ batch: batchIndex + 1, row: index + 1, chrtId, amount,
          reason: chrtId === null ? 'invalidChrtId' : !allowed.has(chrtId) ? 'unexpectedChrtId' : 'invalidAmount' })
      }
    }
    missingIds.push(...batch.requested.filter(chrtId => !seen.has(chrtId)))
  }

  const groups = groupBy(valid, row => row.chrtId)
  const invalidAmounts = new Set(invalidRows.filter(row => row.reason === 'invalidAmount').map(row => row.chrtId))
  const identicalDuplicates = []
  const conflicts = []
  const matches: AmountComparison[] = []
  const differences: AmountComparison[] = []
  const multiplicity = new Map<string, { barcodes: number, stockRows: number, chrtIds: number[] }>()

  for (const chrtId of requested) {
    const entries = groups.get(chrtId) ?? []
    const amountCounts = [...groupBy(entries, entry => entry.amount)]
      .map(([amount, rows]) => ({ amount, count: rows.length }))
    for (const amount of amountCounts) {
      if (amount.count > 1) identicalDuplicates.push({ chrtId, ...amount })
    }
    if (amountCounts.length > 1) conflicts.push({ chrtId, amounts: amountCounts })

    const sizes = catalog.sizesById.get(chrtId) ?? []
    const [size] = sizes
    if (sizes.length !== 1 || !size || !size.cleanBarcodes || invalidAmounts.has(chrtId)) continue
    const barcodes = size.barcodes.length
    const stockRows = entries.length
    const key = `${barcodes}:${stockRows}`
    const bin = multiplicity.get(key) ?? { barcodes, stockRows, chrtIds: [] }
    bin.chrtIds.push(chrtId)
    multiplicity.set(key, bin)

    const [barcode] = size.barcodes
    const [stock] = entries
    if (size.nmId === null || barcodes !== 1 || !barcode || stockRows !== 1 || !stock) continue
    const csvRows = csv.byBarcode.get(barcode) ?? []
    const [csvRow] = csvRows
    if (catalog.barcodeLinks.get(barcode)?.length !== 1 || csvRows.length !== 1 ||
        !csvRow || csvRow.issues.length !== 0 || csvRow.amount === null) continue
    const comparison = { chrtId, barcode, csvLine: csvRow.line, csvAmount: csvRow.amount,
      wbAmount: stock.amount, differenceWbMinusCsv: stock.amount - csvRow.amount }
    if (comparison.differenceWbMinusCsv === 0) matches.push(comparison)
    else differences.push(comparison)
  }

  const requestedSet = new Set(requested)
  return {
    requestedIds: requested, receivedRows,
    uniqueReturnedIds: returnedIds.size,
    uniqueIdsWithValidAmount: groups.size,
    uniqueIdsWithPositiveAmount: [...groups.values()].filter(rows => rows.some(row => row.amount > 0)).length,
    missingIds,
    unqueriedIds: catalog.report.chrtIds.filter(chrtId => !requestedSet.has(chrtId)),
    identicalDuplicates, conflicts, invalidRows,
    comparison: { scope: catalogComplete ? 'fullCatalog' : 'observedCards', matches, differences,
      compared: matches.length + differences.length, excluded: requested.length - matches.length - differences.length },
    multiplicity: [...multiplicity.values()].sort((a, b) => a.barcodes - b.barcodes || a.stockRows - b.stockRows)
      .map(bin => ({ ...bin, count: bin.chrtIds.length })),
  }
}
