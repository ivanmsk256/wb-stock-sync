import { CsvError, parse, type CsvErrorCode } from 'csv-parse/sync'
import { z } from 'zod'

const barcodeSchema = z.string().min(1).refine((value) => value === value.trim())
const amountSchema = z.string().regex(/^[0-9]+$/).transform(Number).pipe(z.int().nonnegative())

export interface CsvRow {
  readonly line: number
  readonly rawBarcode: string | null
  readonly rawAmount: string | null
  readonly amount: number | null
}

type RowProblem = 'wrong_column_count' | 'invalid_barcode' | 'invalid_amount'

type CsvIssue =
  | { kind: 'invalid_row'; row: CsvRow; reasons: readonly RowProblem[] }
  | { kind: 'duplicate_barcode'; barcode: string; rows: readonly CsvRow[] }

export interface CsvData {
  readonly rowCount: number
  readonly byBarcode: ReadonlyMap<string, readonly CsvRow[]>
  readonly issues: readonly CsvIssue[]
}

export type CsvProblem =
  | { ok: false; reason: 'empty' | 'invalid_encoding' | 'invalid_header' }
  | { ok: false; reason: 'invalid_csv'; code: CsvErrorCode }

type CsvResult = { ok: true; csv: CsvData } | CsvProblem

interface CsvRecord {
  readonly fields: readonly string[]
  readonly line: number
}

function readRecords(input: Buffer): CsvRecord[] {
  const records: CsvRecord[] = []
  let offset = 0
  let line = 1

  parse(input, {
    delimiter: ';',
    bom: true,
    skip_empty_lines: true,
    relax_column_count: true,
    on_record(fields, { bytes }) {
      // The parser counts CR and LF separately inside quoted CRLF fields.
      for (; offset < bytes; offset++) {
        const byte = input[offset]
        if (byte === 13 || (byte === 10 && input[offset - 1] !== 13)) line++
      }
      const lastByte = input[bytes - 1]
      records.push({ fields, line: lastByte === 10 || lastByte === 13 ? line - 1 : line })
      return null
    },
  })

  return records
}

export function parseStockCsv(input: Buffer): CsvResult {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(input)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    return { ok: false, reason: 'invalid_encoding' }
  }

  let records: CsvRecord[]
  try {
    records = readRecords(input)
  } catch (error) {
    if (!(error instanceof CsvError)) throw error
    return { ok: false, reason: 'invalid_csv', code: error.code }
  }

  const [header, ...data] = records
  if (!header) return { ok: false, reason: 'empty' }
  if (header.fields.length !== 2 || header.fields[0] !== 'баркод' || header.fields[1] !== 'остаток') {
    return { ok: false, reason: 'invalid_header' }
  }
  if (data.length === 0) return { ok: false, reason: 'empty' }

  const byBarcode = new Map<string, CsvRow[]>()
  const issues: CsvIssue[] = []
  for (const { fields, line } of data) {
    const [rawBarcode = null, rawAmount = null] = fields
    const barcode = barcodeSchema.safeParse(rawBarcode)
    const amount = amountSchema.safeParse(rawAmount)
    const reasons: RowProblem[] = []
    if (fields.length !== 2) reasons.push('wrong_column_count')
    if (!barcode.success) reasons.push('invalid_barcode')
    if (!amount.success) reasons.push('invalid_amount')

    const row: CsvRow = {
      line, rawBarcode, rawAmount,
      amount: reasons.length === 0 && amount.success ? amount.data : null,
    }
    if (reasons.length > 0) issues.push({ kind: 'invalid_row', row, reasons })
    if (!barcode.success) continue

    const group = byBarcode.get(barcode.data)
    if (group) group.push(row)
    else byBarcode.set(barcode.data, [row])
  }

  for (const [barcode, rows] of byBarcode) {
    if (rows.length > 1) issues.push({ kind: 'duplicate_barcode', barcode, rows })
  }

  return { ok: true, csv: { rowCount: data.length, byBarcode, issues } }
}
