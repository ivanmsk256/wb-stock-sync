import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const token = 'secret-for-cli-test'

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'wb-stock-sync-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function fakeWb(cwd: string): string {
  const fake = join(cwd, 'fake-wb.mjs')
  writeFileSync(fake, `
let failed = false
globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname
  if (init.method === 'GET' && path === '/api/v3/warehouses') return Response.json([{ id: 132428 }])
  if (init.method === 'POST' && path === '/content/v2/get/cards/list') {
    return Response.json({
      cards: [{ nmID: 1, vendorCode: 'test', sizes: [{ chrtID: 10, skus: ['0001'] }] }],
      cursor: { total: 1 },
    })
  }
  if (init.method === 'POST' && path === '/api/v3/stocks/132428') {
    if (process.env.FAKE_WB_RETRY && !failed) {
      failed = true
      return Response.json({
        authorization: 'Bearer another-test-secret', api_key: 'echoed-api-key',
        message: 'Rejected ' + process.env.WB_TOKEN + ' and another-test-secret and echoed-api-key',
      }, { status: 503 })
    }
    return Response.json({ stocks: [{ chrtId: 10, amount: 0 }] })
  }
  throw new Error('Неожиданный запрос к Fake WB')
}
`)
  return fake
}

function launch(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, ['--import', fakeWb(cwd), cli, ...args], {
    cwd,
    env: { DASHBOARD_PORT: '0', ...env },
    encoding: 'utf8',
    timeout: 8_000,
  })
  assert.ifError(result.error)
  assert.equal((result.stdout + result.stderr).includes(token), false, 'секрет попал в вывод CLI')
  return result
}

test('CLI показывает справку без конфигурации', (t) => {
  const result = launch(temporaryDirectory(t), ['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /--once.*--dry-run.*--control/)
  assert.equal(result.stderr, '')
})

test('CLI загружает .env, сохраняя приоритет переменных процесса', (t) => {
  const directory = temporaryDirectory(t)
  writeFileSync(join(directory, '.env'), `WB_TOKEN=${token}\nWB_WAREHOUSE_ID=358801\n`)

  writeFileSync(join(directory, 'stocks.csv'), 'баркод;остаток\n0001;7\n')
  const result = launch(directory, ['--once', '--dry-run', '--control'], {
    WB_WAREHOUSE_ID: '132428', STATE_PATH: 'control/progress.json', WB_MIN_INTERVAL_MS: '1000', FAKE_WB_RETRY: '1',
  })
  assert.equal(result.status, 0)
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.outcome, 'ok')
  assert.equal(summary.ageCheckBypassed, true)
  assert.deepEqual(summary.planned, [{ chrtId: 10, amount: 7, previousAmount: 0 }])
  assert.equal(existsSync(join(directory, 'control')), false)
  assert.equal(result.stderr, '')

  const raw = readFileSync(join(directory, '.local', 'sync.jsonl'), 'utf8')
  for (const secret of [token, 'another-test-secret', 'echoed-api-key']) assert.ok(!raw.includes(secret))
  const events = raw.trim().split('\n').map((line) => JSON.parse(line))
  const position = events.find((event) => event.event === 'position' && event.chrtId === 10)
  assert.equal(position.runId, summary.runId)
  assert.deepEqual(position.rows.map((row: { line: number }) => row.line), [2])
  const attempts = events.filter((event) => event.event === 'wb_http' && event.stage === 'compare')
  assert.deepEqual(attempts.map(({ attempt, status }) => [attempt, status]), [[1, 503], [2, 200]])
  assert.ok(attempts.every((event) => event.runId === summary.runId && event.batch === position.batch))
  assert.deepEqual(attempts[0].requestBody, { chrtIds: [10] })
  assert.match(attempts[0].responseBody.message, /Rejected \[REDACTED\] and \[REDACTED\] and \[REDACTED\]/)
  assert.deepEqual(attempts[1].responseBody, { stocks: [{ chrtId: 10, amount: 0 }] })
})

test('коды CLI различают недоступный CSV и отсутствие пригодных целей', (t) => {
  const directory = temporaryDirectory(t)
  const env = { WB_TOKEN: token, WB_WAREHOUSE_ID: '132428', WB_MIN_INTERVAL_MS: '1000' }
  const args = ['--once', '--dry-run']
  const blocked = launch(directory, args, env)
  assert.equal(blocked.status, 1)
  assert.equal(JSON.parse(blocked.stdout).csvProblem, 'missing')

  const csvLink = join(directory, 'pending.csv')
  symlinkSync('incoming/stocks.csv', csvLink)
  const pending = launch(directory, args, { ...env, CSV_PATH: csvLink })
  assert.equal(pending.status, 1)
  assert.equal(JSON.parse(pending.stdout).csvProblem, 'missing')

  writeFileSync(join(directory, 'stocks.csv'), 'баркод;остаток\n0002;7\n')
  const partial = launch(directory, args, env)
  assert.equal(partial.status, 2)
  assert.equal(JSON.parse(partial.stdout).outcome, 'partial')
})

test('периодический CLI выполняет первый проход сразу и завершается по SIGINT и SIGTERM', async (t) => {
  const directory = temporaryDirectory(t)
  const fake = fakeWb(directory)
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const address = reservation.address()
  assert.ok(address && typeof address === 'object')
  await new Promise<void>((done) => reservation.close(() => done()))
  const base = `http://127.0.0.1:${address.port}`

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const withCsv = signal === 'SIGTERM'
    if (withCsv) writeFileSync(join(directory, 'stocks.csv'), 'баркод;остаток\n0001;7\n')
    const child: ChildProcess = spawn(process.execPath, ['--import', fake, cli, '--dry-run'], {
      cwd: directory, env: {
        DASHBOARD_PORT: String(address.port), WB_TOKEN: token, WB_WAREHOUSE_ID: '132428', WB_MIN_INTERVAL_MS: '1000',
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    })
    assert.ok(child.stdout)
    const lines = createInterface({ input: child.stdout })
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(8_000) })
    const report = JSON.parse(line)
    const health = await fetch(`${base}/health`)
    assert.equal(health.status, withCsv ? 200 : 503)
    assert.equal((await health.json()).reason, withCsv ? 'ok' : 'missing')
    const dashboard = await (await fetch(`${base}/api/status`)).json()
    assert.equal(dashboard.report.runId, report.runId)
    if (withCsv) assert.equal(dashboard.report.diagnostics[0].position.batch, 1)
    const exit = once(child, 'exit', { signal: AbortSignal.timeout(5_000) })
    assert.equal(child.kill(signal), true)
    assert.deepEqual(await exit, [0, null])
    await assert.rejects(fetch(`${base}/health`))
    lines.close()
  }
})

test('CLI безопасно завершает запуск при ошибках аргументов и настроек', (t) => {
  const directory = temporaryDirectory(t)
  const contentUrlWithSecret = `https://${token}@content-api.essentq.ru`
  const cases = [
    { args: [`--once=${token}`], env: {}, diagnostic: /справке/ },
    { args: ['--control'], env: {}, diagnostic: /--control требует --once/ },
    {
      args: ['--once', '--control'],
      env: { WB_TOKEN: token, WB_WAREHOUSE_ID: '132428' },
      diagnostic: /отдельный STATE_PATH/,
    },
    { args: [], env: {}, diagnostic: /WB_TOKEN[^\n]*\nWB_WAREHOUSE_ID/ },
    {
      args: [],
      env: { WB_TOKEN: `Bearer ${token}`, WB_WAREHOUSE_ID: '132428' },
      diagnostic: /WB_TOKEN/,
    },
    {
      args: [],
      env: { WB_TOKEN: token, WB_WAREHOUSE_ID: '132428', WB_CONTENT_API_URL: contentUrlWithSecret },
      diagnostic: /WB_CONTENT_API_URL/,
    },
  ]

  for (const { args, env, diagnostic } of cases) {
    const result = launch(directory, args, env)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, diagnostic)
  }
})

test('dry-run отклоняет общий физический путь CSV или прогресса с журналом и ротацией', (t) => {
  const cases = [
    { csv: 'data/stocks.csv', state: 'data/progress.json', log: 'alias/stocks.csv' },
    { csv: 'data/stocks.csv', state: 'data/progress.json', log: 'alias/progress.json' },
    { csv: 'data/stocks.csv', state: 'alias/sync.jsonl.1', log: 'data/sync.jsonl' },
    { csv: 'alias/sync.jsonl.2', state: 'data/progress.json', log: 'data/sync.jsonl' },
    { csv: 'data/stocks.csv', state: 'data/progress.json', log: 'data/hardlink.jsonl', hardlink: true },
    { csv: 'data/stocks.csv', state: 'alias/new/sync.jsonl.2', log: 'data/new/sync.jsonl', missing: true },
    { csv: 'data/stocks.csv', state: 'alias/future.json', log: 'data/new/sync.jsonl', missing: true, dangling: true },
  ]
  const csvBytes = 'баркод;остаток\n0001;7\n'
  const stateBytes = JSON.stringify({
    schemaVersion: 1, warehouseId: 132428, csvSha256: '0'.repeat(64), doneIds: [], held: [], lastSuccessAt: null,
  })

  for (const { csv, state, log, hardlink, missing, dangling } of cases) {
    const directory = temporaryDirectory(t)
    mkdirSync(join(directory, 'data'))
    symlinkSync('data', join(directory, 'alias'), 'dir')
    writeFileSync(join(directory, csv), csvBytes)
    if (!missing) writeFileSync(join(directory, state), stateBytes)
    if (dangling) symlinkSync('new/sync.jsonl.2', join(directory, state))
    if (hardlink) linkSync(join(directory, state), join(directory, log))
    if (log === 'data/sync.jsonl') {
      writeFileSync(join(directory, log), '')
      truncateSync(join(directory, log), 5 * 1024 * 1024)
      if (!existsSync(join(directory, `${log}.1`))) writeFileSync(join(directory, `${log}.1`), 'previous log\n')
    }

    const result = launch(directory, ['--once', '--dry-run'], {
      WB_TOKEN: token, WB_WAREHOUSE_ID: '132428', CSV_PATH: csv, STATE_PATH: state, LOG_PATH: log,
    })
    assert.equal(readFileSync(join(directory, csv), 'utf8'), csvBytes, csv)
    if (missing) assert.equal(existsSync(join(directory, 'data/new')), false)
    else assert.equal(readFileSync(join(directory, state), 'utf8'), stateBytes, state)
    assert.equal(result.status, 1, log)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /CSV_PATH.*STATE_PATH.*LOG_PATH/)
  }
})
