// Статический пример для GitHub Pages. Не читает .env, CSV, журнал или состояние склада.
import { writeFile, mkdir } from 'node:fs/promises'
import { dashboardPage } from '../src/dashboard-page.ts'

const products = ['LINEN', 'DENIM', 'BASIC', 'SPORT', 'WOOL']
const sizes = ['XS', 'S', 'M', 'L', 'XL', 'XXL']
const diagnostics = Array.from({ length: 30 }, (_, index) => {
  const chrtId = 70001 + index
  const vendorCode = products[Math.floor(index / sizes.length)] + '-' + sizes[index % sizes.length]
  const rawBarcode = '000' + chrtId
  const amount = (index * 7 + 12) % 31
  const row = { line: index + 2, rawBarcode, rawAmount: String(amount) }
  const item = { chrtId, vendorCode, barcodes: [rawBarcode], rows: [row], reasons: [] }
  if (index === 2) {
    return { ...item, status: 'skipped', reasons: ['duplicate_barcode'],
      rows: [row, { ...row, line: 32, rawAmount: '4' }] }
  }
  if (index === 5) {
    return { ...item, status: 'skipped', reasons: ['invalid_amount'],
      rows: [{ ...row, rawAmount: '-1' }] }
  }
  if (index % 3 === 0) {
    return { ...item, expected: amount, previousAmount: amount + 3, verificationAmount: amount,
      status: 'confirmed', position: { batch: 1 } }
  }
  return { ...item, status: 'matched', expected: amount, previousAmount: amount }
})

const example = {
  health: { ok: false, reason: 'partial' },
  mode: { once: true, dryRun: false, control: false },
  lastAttemptAt: '2026-12-06T09:30:00Z', lastDurationMs: 13200,
  csv: { mtime: '2026-12-06T09:29:30Z', ageMs: 43200 },
  report: {
    runId: 'demo-01', diagnostics,
    counts: { rows: 31, processedRows: 28, skippedRows: 3, uniqueIds: 30, unchanged: 18,
      planned: 10, sent: 10, accepted: 10, confirmed: 10, skipped: 2, errors: 0, uncertain: 0 },
  },
}

const html = dashboardPage
  .replace('<title>', '<link rel="icon" href="data:,"><title>Демо · ')
  .replace('Учебный FBS-склад 132428', 'Демо · Вымышленные данные · Без подключения к Wildberries')
  .replace(/const response = await fetch[\s\S]*?const state = await response.json\(\);/,
    'const state = ' + JSON.stringify(example) + ';')
  .replace('setInterval(refresh, 5000);', '')
if (html.includes('fetch(') || !html.includes('demo-01')) {
  throw new Error('Проверьте шаблон панели перед публикацией демо')
}
const output = new URL('../dist/demo/', import.meta.url)
await mkdir(output, { recursive: true })
await writeFile(new URL('index.html', output), html)
