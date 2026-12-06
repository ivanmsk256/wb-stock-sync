import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { listenDashboard } from '../src/dashboard.ts'
import { createJournal } from '../src/journal.ts'
import { summarize, SyncStatus } from '../src/status.ts'
import type { SyncReport } from '../src/sync.ts'

test('Dashboard отдаёт локальный статус, показывает устаревание, зависание и восстановление', async (t) => {
  const wall = Date.now()
  let time = 0
  const clock = { now: () => wall + time, monotonic: () => time }
  const status = new SyncStatus(
    { csvMaxAgeMs: 200, pollIntervalMs: 50, runTimeoutMs: 100 },
    { once: false, dryRun: true, control: false }, clock,
  )
  const server = await listenDashboard(0, status, 'test-monitoring-secret')
  t.after(() => new Promise<void>((done) => server.close(() => done())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  assert.equal(address.address, '127.0.0.1')
  const base = `http://127.0.0.1:${address.port}`

  async function health(expected: number, reason: string): Promise<void> {
    const response = await fetch(`${base}/health`)
    assert.equal(response.status, expected)
    assert.deepEqual(await response.json(), { ok: expected === 200, reason })
  }

  function finish(id: string, age: number): void {
    const report: SyncReport = {
      runId: id, outcome: 'ok', dryRun: true, ageCheckBypassed: false,
      snapshot: {
        path: '', sha256: 'a'.repeat(64), mtimeMs: wall + time - age,
        version: { dev: 1n, ino: 1n, size: 20n, mtimeNs: 0n },
        csv: { rowCount: 0, byBarcode: new Map(), issues: [] },
      },
      positions: new Map([[10, { kind: 'planned', expected: 7, previousAmount: 0, batch: 1 }]]),
    }
    status.finish(report, summarize(report))
  }

  await health(503, 'no_success')
  const page = await fetch(base)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'sha256-/)
  assert.match(await page.text(), /setInterval\(refresh, 5000\)/)
  assert.equal((await fetch(`${base}/health`, { method: 'POST' })).status, 405)
  assert.equal((await fetch(`${base}/unknown`)).status, 404)

  status.start('first', 100)
  status.nextTickAt = wall + 50
  status.stage('compare')
  let dashboard = await (await fetch(`${base}/api/status`)).json()
  assert.equal(dashboard.active.stage, 'compare')
  assert.equal(dashboard.nextTickAt, wall + 50)

  finish('first', 100)
  await health(200, 'ok')
  dashboard = await (await fetch(`${base}/api/status`)).json()
  assert.equal(dashboard.lastSuccessAt, null)
  assert.equal(dashboard.lastPlanAt, wall)
  assert.deepEqual(dashboard.report.planned, [{ chrtId: 10, amount: 7, previousAmount: 0 }])
  assert.equal(dashboard.report.diagnostics[0].position.batch, 1)

  time = 101
  await health(503, 'stale')
  status.start('hung', 201)
  time = 201
  await health(503, 'deadline')
  finish('recovered', 0)
  await health(200, 'ok')
  status.start('failed', 301)
  const failed: SyncReport = {
    runId: 'failed', outcome: 'partial', dryRun: true, ageCheckBypassed: false, positions: new Map(),
  }
  status.finish(failed, summarize(failed))
  await health(503, 'partial')
  time = 202
  finish('ok', -100)
  time += 201
  await health(503, 'success_expired')
  status.stop()
  await health(503, 'stopping')
})

test('журнал ротирует три файла по 5 МиБ и сохраняет очищенное большое тело', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-journal-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'sync.jsonl')
  const token = 'journal-test-secret'
  const big = 'ы'.repeat(3_150_000)
  const journal = createJournal(path, token)
  try {
    journal.record('info', { event: 'old', runId: 'old' })
    journal.record('warn', { event: 'wb_http', runId: 'keep', responseBody: `${big} ${token}` })
  } finally {
    journal.close()
  }

  const files = await readdir(dir)
  assert.equal(files.length, 3)
  const events = []
  for (const file of files) {
    const name = join(dir, file)
    assert.ok((await stat(name)).size <= 5 * 1024 * 1024)
    const lines = (await readFile(name, 'utf8')).trim().split('\n')
    events.push(...lines.map((line) => JSON.parse(line)))
  }
  const fragments = events.filter((event) => event.runId === 'keep').sort((a, b) => a.part - b.part)
  assert.equal(fragments.length, fragments[0].parts)
  const restored = Buffer.concat(fragments.map(({ data }) => Buffer.from(data, 'base64'))).toString('utf8')
  assert.ok(!restored.includes(token))
  assert.equal(JSON.parse(restored).responseBody, `${big} [REDACTED]`)
})

test('журнал удаляет текстовые Cookie и Set-Cookie со всеми значениями', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-journal-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'sync.jsonl')
  const secrets = [
    'fixture-first-cookie', 'fixture-second-cookie', 'fixture-response-cookie',
    'fixture-folded-cookie', 'fixture-other-response-cookie', 'fixture-structured-cookie',
  ]
  const journal = createJournal(path, 'test-journal-token')
  try {
    journal.record('warn', {
      event: 'wb_http', status: 503,
      responseBody: `Failed with cOoKiE: first=${secrets[0]}; second=${secrets[1]}\r\nHTTP exchange failed`,
      error: `Set-Cookie: id=${secrets[2]}; HttpOnly;\r\n Secure; id2=${secrets[3]}\r\nSet-Cookie: other=${secrets[4]}; Path=/\r\nUpstream error`,
    })
    journal.record('warn', { event: 'wb_http', responseBody: { 'Set-Cookie': [secrets[5]], message: 'Upstream error' } })
  } finally {
    journal.close()
  }

  const raw = await readFile(path, 'utf8')
  for (const secret of secrets) assert.equal(raw.includes(secret), false, secret)
  assert.doesNotMatch(raw, /(?:set-)?cookie/i)
  const [text, structured] = raw.trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(text.responseBody, 'Failed with [REDACTED]\r\nHTTP exchange failed')
  assert.match(text.error, /Upstream error$/)
  assert.deepEqual(structured.responseBody, { message: 'Upstream error' })
})
