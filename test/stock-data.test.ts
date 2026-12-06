import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseStockCsv, type CsvData } from '../src/csv.ts'
import { buildStockTargets, type CatalogIndex, type CatalogVariant } from '../src/targets.ts'

const header = 'баркод;остаток'

function csvFrom(rows: readonly string[]): CsvData {
  const result = parseStockCsv(Buffer.from([header, ...rows].join('\n')))
  assert.ok(result.ok)
  return result.csv
}

function indexFor(groups: readonly (readonly string[])[]): CatalogIndex {
  const index = new Map<string, CatalogVariant[]>()
  for (const [position, barcodes] of groups.entries()) {
    const chrtId = position + 1
    const variant = { chrtId, vendorCode: `test-${chrtId}`, barcodes }
    for (const barcode of barcodes) {
      const links = index.get(barcode)
      if (links) links.push(variant)
      else index.set(barcode, [variant])
    }
  }
  return index
}

test('CSV не преобразует баркод в число и проверяет количество до преобразования', () => {
  const badAmounts = ['', '-1', '1.5', '12,5', 'н/д', '1e2', ' ', '9007199254740992']
  const csv = csvFrom([
    '0001;0', '1;2', '002;9007199254740991', ' 3;1', ';1', 'extra;2;3',
    ...badAmounts.map((value, index) => `bad-${index};${value}`),
  ])
  assert.equal(csv.byBarcode.get('0001')?.[0]?.amount, 0)
  assert.equal(csv.byBarcode.get('1')?.[0]?.amount, 2)
  assert.equal(csv.byBarcode.get('002')?.[0]?.amount, Number.MAX_SAFE_INTEGER)
  assert.equal(csv.byBarcode.has('3'), false)
  assert.equal(csv.byBarcode.has(' 3'), false)
  assert.equal(csv.byBarcode.has(''), false)
  assert.deepEqual(csv.issues.flatMap((issue) => issue.kind === 'invalid_row' ? issue.reasons : []), [
    'invalid_barcode', 'invalid_barcode', 'wrong_column_count', ...badAmounts.map(() => 'invalid_amount'),
  ])
  for (const [index, rawAmount] of badAmounts.entries()) {
    const row = csv.byBarcode.get(`bad-${index}`)?.[0]
    assert.equal(row?.rawAmount, rawAmount)
    assert.equal(row?.amount, null)
  }
})

test('CSV принимает BOM и CRLF, а диагностика сохраняет физические номера строк', () => {
  const result = parseStockCsv(Buffer.from(`\uFEFF${header}\r\n\r\n"first\r\nsecond";2\r\n001;н/д`))
  assert.ok(result.ok)
  assert.equal(result.csv.rowCount, 2)
  assert.equal(result.csv.byBarcode.get('first\r\nsecond')?.[0]?.line, 4)
  assert.deepEqual(result.csv.issues, [{
    kind: 'invalid_row',
    row: { line: 5, rawBarcode: '001', rawAmount: 'н/д', amount: null },
    reasons: ['invalid_amount'],
  }])
})

test('CSV блокируется при неверном заголовке, кодировке или сломанной границе записи', () => {
  const examples = [
    ['invalid_header', Buffer.from('остаток;баркод\n1;009')],
    ['invalid_encoding', Buffer.concat([Buffer.from(`${header}\n001;`), Buffer.from([0xff])])],
    ['invalid_csv', Buffer.from(`${header}\n001;2\n002;"3\n003;4`)],
  ] as const
  for (const [reason, bytes] of examples) {
    const result = parseStockCsv(bytes)
    assert.ok(!result.ok)
    assert.equal(result.reason, reason)
  }
})

test('расчёт исключает все дубли, суммирует уникальные вклады и объясняет пропуски', () => {
  const csv = csvFrom([
    '0001;0', '1;9', 'a;40', 'b;60', 'invalid;н/д', 'ambiguous;5',
    'equal;2', 'equal;2', 'conflict;1', 'conflict;2', 'malformed;4', 'malformed',
  ])
  const catalog = indexFor([
    ['0001'], ['a', 'b', 'invalid', 'equal', 'missing', 'ambiguous'],
    ['conflict', 'malformed'], ['ambiguous'], ['only-in-catalog'],
  ])
  const plan = buildStockTargets(csv, catalog)

  assert.deepEqual([...plan.targets].map(([id, target]) => [id, target.amount]), [[1, 0], [2, 100]])
  assert.deepEqual(csv.issues.flatMap((issue) =>
    issue.kind === 'duplicate_barcode' ? [[issue.barcode, issue.rows.map((row) => row.rawAmount)]] : [],
  ), [['equal', ['2', '2']], ['conflict', ['1', '2']], ['malformed', ['4', null]]])
  assert.deepEqual(plan.issues.flatMap((issue) => issue.kind === 'unknown_barcode' ? [issue.barcode] : []), ['1'])
  const ambiguous = plan.issues.find((issue) => issue.kind === 'ambiguous_barcode')
  assert.deepEqual(ambiguous?.variants.map((variant) => variant.chrtId), [2, 4])
  const partial = plan.issues.find((issue) => issue.kind === 'partial_target')
  assert.deepEqual(partial?.target.contributions.map(({ row, amount }) => [row.line, amount]), [[4, 40], [5, 60]])
  assert.deepEqual(partial?.missing.map(({ barcode, reason, rows }) => [barcode, reason, rows.map((row) => row.line)]), [
    ['invalid', 'invalid', [6]], ['equal', 'duplicate', [8, 9]], ['missing', 'missing', []],
    ['ambiguous', 'ambiguous', [7]],
  ])
})

test('сумма 100000 допустима, а 100001 и потеря точности исключают весь вариант', () => {
  const csv = csvFrom(['a;99999', 'b;1', 'c;99999', 'd;2', 'e;9007199254740991', 'f;1'])
  const plan = buildStockTargets(csv, indexFor([['a', 'b'], ['c', 'd'], ['e', 'f']]))
  assert.deepEqual([...plan.targets].map(([id, target]) => [id, target.amount]), [[1, 100_000]])
  const tooHigh = plan.issues.find((issue) => issue.kind === 'amount_out_of_range')
  assert.equal(tooHigh?.target.variant.chrtId, 2)
  assert.equal(tooHigh?.target.amount, 100_001)
  assert.equal(plan.issues.find((issue) => issue.kind === 'unsafe_sum')?.variant.chrtId, 3)
})
