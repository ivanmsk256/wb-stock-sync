import type { CsvData, CsvRow } from './csv.ts'

export const MAX_STOCK_AMOUNT = 100_000

export interface CatalogVariant {
  readonly chrtId: number
  readonly vendorCode: string
  readonly barcodes: readonly string[]
}

// Each barcode links to variants with distinct chrtId values.
export type CatalogIndex = ReadonlyMap<string, readonly CatalogVariant[]>

interface StockContribution {
  readonly barcode: string
  readonly row: CsvRow
  readonly amount: number
}

export interface StockTarget {
  readonly variant: CatalogVariant
  readonly amount: number
  readonly contributions: readonly StockContribution[]
}

type MissingContribution = {
  readonly barcode: string
  readonly reason: 'missing' | 'invalid' | 'duplicate' | 'ambiguous'
  readonly rows: readonly CsvRow[]
}

type TargetIssue =
  | { kind: 'unknown_barcode'; barcode: string; rows: readonly CsvRow[] }
  | { kind: 'ambiguous_barcode'; barcode: string; rows: readonly CsvRow[]; variants: readonly CatalogVariant[] }
  | { kind: 'partial_target'; target: StockTarget; missing: readonly MissingContribution[] }
  | { kind: 'amount_out_of_range'; target: StockTarget }
  | { kind: 'unsafe_sum'; variant: CatalogVariant; contributions: readonly StockContribution[] }

export interface TargetPlan {
  readonly targets: ReadonlyMap<number, StockTarget>
  readonly issues: readonly TargetIssue[]
}

interface VariantContributions {
  readonly variant: CatalogVariant
  readonly contributions: Map<string, StockContribution>
}

export function buildStockTargets(csv: CsvData, catalog: CatalogIndex): TargetPlan {
  const groups = new Map<number, VariantContributions>()
  const issues: TargetIssue[] = []
  for (const [barcode, rows] of csv.byBarcode) {
    const variants = catalog.get(barcode) ?? []
    const [variant] = variants
    if (!variant) {
      issues.push({ kind: 'unknown_barcode', barcode, rows })
      continue
    }
    if (variants.length > 1) {
      issues.push({ kind: 'ambiguous_barcode', barcode, rows, variants })
      continue
    }

    const [row] = rows
    if (rows.length !== 1 || !row || row.amount === null) continue

    let group = groups.get(variant.chrtId)
    if (!group) {
      group = { variant, contributions: new Map() }
      groups.set(variant.chrtId, group)
    }
    group.contributions.set(barcode, { barcode, row, amount: row.amount })
  }

  const targets = new Map<number, StockTarget>()
  for (const [chrtId, { variant, contributions }] of groups) {
    const entries = [...contributions.values()]
    const amount = entries.reduce((sum, entry) => sum + entry.amount, 0)
    if (!Number.isSafeInteger(amount)) {
      issues.push({ kind: 'unsafe_sum', variant, contributions: entries })
      continue
    }

    const target = { variant, amount, contributions: entries }
    if (amount > MAX_STOCK_AMOUNT) {
      issues.push({ kind: 'amount_out_of_range', target })
      continue
    }
    targets.set(chrtId, target)

    const missing: MissingContribution[] = []
    for (const barcode of variant.barcodes) {
      if (contributions.has(barcode)) continue
      const rows = csv.byBarcode.get(barcode)
      let reason: MissingContribution['reason'] = 'missing'
      if (rows) {
        if ((catalog.get(barcode)?.length ?? 0) > 1) reason = 'ambiguous'
        else reason = rows.length > 1 ? 'duplicate' : 'invalid'
      }
      missing.push({ barcode, reason, rows: rows ?? [] })
    }
    if (missing.length > 0) issues.push({ kind: 'partial_target', target, missing })
  }

  return { targets, issues }
}
