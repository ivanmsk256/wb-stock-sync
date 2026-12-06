import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { loadConfig } from '../src/config.ts'
import { listenDashboard } from '../src/dashboard.ts'
import { loadProgress, saveProgress, type Progress } from '../src/progress.ts'
import { summarize, SyncStatus } from '../src/status.ts'
import { StockSync, type SyncMode } from '../src/sync.ts'
import { WbClient, type StockUpdate } from '../src/wb/client.ts'

const s = 851815411
const m = 305595155
const l = 488166496
const xl = 867920477
const xxl = 687794308
const sizeIds = [s, m, l, xl, xxl]
const differences = [{ chrtId: m, amount: 148 }, { chrtId: xl, amount: 209 }]
const barcodeGroups = [
  ['2013270015641'], ['2025154209275'], ['2036275005547'], ['2092197255125', '2037312020417'], ['2021175337584'],
]
const input = 'баркод;остаток\n2013270015641;149\n2025154209275;148\n2036275005547;34\n' +
  '2092197255125;144\n2037312020417;65\n2021175337584;76\n'

interface Hooks {
  beforeCatalog?: () => Promise<void>
  read?: (ids: number[]) => Response | undefined | Promise<Response | undefined>
  write?: (updates: StockUpdate[], signal: AbortSignal) => Response | Promise<Response>
  wait?: () => Promise<void>
  warehouseId: number
  catalog: object
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'wb-sync-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const csvPath = join(dir, 'stocks.csv')
  const statePath = join(dir, 'state', 'progress.json')
  await writeFile(csvPath, input)
  const result = loadConfig({
    CSV_PATH: csvPath, STATE_PATH: statePath, WB_TOKEN: 'test-sync-token',
    WB_WAREHOUSE_ID: '132428', WB_MAX_RETRIES: '0',
  })
  assert.ok(result.ok)
  const { config } = result
  const facts = new Map([[s, 149], [m, 122], [l, 34], [xl, 269], [xxl, 76]])
  const puts: StockUpdate[][] = []
  const reads: number[][] = []
  const hooks: Hooks = {
    warehouseId: 132428,
    catalog: {
      cursor: { total: 1 },
      cards: [{
        nmID: 658708218, vendorCode: 'TS-0496',
        sizes: sizeIds.map((chrtID, index) => ({ chrtID, skus: barcodeGroups[index] })),
      }],
    },
  }
  let catalogReads = 0
  let now = 0

  function apply(updates: StockUpdate[]): Response {
    for (const { chrtId, amount } of updates) facts.set(chrtId, amount)
    return new Response(null, { status: 204 })
  }

  function restart(path = statePath) {
    const client = new WbClient(config.wb, {
      clock: {
        now: () => now,
        sleep: async (ms, signal) => {
          signal.throwIfAborted()
          await hooks.wait?.()
          now += ms
        },
      },
      fetch: async (url, init) => {
        const request = new Request(url, init)
        const { origin, pathname } = new URL(request.url)
        if (pathname === '/api/v3/warehouses') return Response.json([{ id: hooks.warehouseId }])
        if (pathname === '/content/v2/get/cards/list') {
          catalogReads++
          await hooks.beforeCatalog?.()
          return Response.json(hooks.catalog)
        }
        assert.equal(origin, 'https://marketplace-api.essentq.ru')
        assert.equal(pathname, '/api/v3/stocks/132428')
        assert.equal(request.redirect, 'manual')
        if (request.method === 'PUT') {
          const { stocks } = await request.json() as { stocks: StockUpdate[] }
          puts.push(stocks)
          return hooks.write ? hooks.write(stocks, request.signal) : apply(stocks)
        }
        assert.equal(request.method, 'POST')
        const { chrtIds } = await request.json() as { chrtIds: number[] }
        reads.push(chrtIds)
        return (await hooks.read?.(chrtIds)) ?? Response.json({
          stocks: chrtIds.flatMap((chrtId) => {
            const amount = facts.get(chrtId)
            if (amount === undefined) return []
            const row = { chrtId, amount }
            return chrtId === xl ? [row, row] : [row]
          }),
        })
      },
    })
    const sync = new StockSync({ ...config, statePath: path }, client)
    return ({
      budgetMs = 60_000, stopSignal, dryRun = false, control = false,
    }: Partial<SyncMode> & { budgetMs?: number; stopSignal?: AbortSignal } = {}) => sync.run({
      deadlineAtMs: now + budgetMs, ...(stopSignal ? { stopSignal } : {}),
    }, { dryRun, control })
  }

  return {
    csvPath, statePath, puts, reads, facts, hooks, apply, restart, run: restart(),
    catalogReads: () => catalogReads, progress: () => loadProgress(statePath),
  }
}

async function seedLargeCatalog(wb: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  const ids = Array.from({ length: 1_001 }, (_, index) => index + 1)
  wb.hooks.catalog = {
    cursor: { total: 1 },
    cards: [{
      nmID: 1, vendorCode: 'test',
      sizes: ids.map((chrtID) => ({ chrtID, skus: [String(chrtID)] })),
    }],
  }
  for (const id of ids) wb.facts.set(id, 1)
  await writeFile(wb.csvPath, `баркод;остаток\n${ids.map((id) => `${id};1`).join('\n')}\n`)
}

describe('рабочий проход', { concurrency: true }, () => {
  test('TS-0496: пишет только M и XL, после продажи пропускает весь завершённый хеш', async (t) => {
    const wb = await fixture(t)
    const saved: (Progress | null)[] = []
    wb.hooks.write = async (updates) => {
      saved.push(await wb.progress())
      return wb.apply(updates)
    }

    const initial = await wb.run()
    assert.equal(initial.outcome, 'ok')
    assert.deepEqual(wb.puts, [differences])
    assert.deepEqual(wb.reads, [sizeIds, [m, xl]])
    const [checkpoint] = saved
    assert.ok(checkpoint)
    assert.deepEqual(checkpoint.doneIds, new Set([s, l, xxl]))
    assert.deepEqual([...checkpoint.held.values()],
      differences.map((update) => ({ ...update, reason: 'unverified' })))
    assert.equal(initial.positions.get(m)?.previousAmount, 122)
    assert.equal(initial.positions.get(xl)?.kind, 'confirmed')
    assert.ok((await wb.progress())?.lastSuccessAt)

    wb.facts.set(m, 147)
    wb.facts.set(s, 148)
    await utimes(wb.csvPath, new Date(), new Date())
    assert.equal((await wb.run()).outcome, 'ok')
    assert.equal(wb.catalogReads(), 1)
    const afterRestart = await wb.restart()()
    assert.equal(afterRestart.outcome, 'ok')
    assert.equal(afterRestart.positions.get(s)?.kind, 'already_done')
    assert.equal(wb.catalogReads(), 2)
    assert.equal(wb.puts.length, 1)
    assert.equal(wb.reads.length, 2)
  })

  test('при потере ответа подтверждает совпадение, удерживает расхождение и сверяет повторно', async (t) => {
    const wb = await fixture(t)
    wb.hooks.write = (updates) => {
      wb.apply(updates)
      wb.facts.set(xl, 208)
      throw new Error('test-sync-token')
    }
    const report = await wb.run()
    assert.equal(report.outcome, 'partial')
    assert.equal(report.positions.get(m)?.kind, 'confirmed')
    assert.equal(report.positions.get(m)?.putError?.code, 'network')
    assert.deepEqual(report.positions.get(xl)?.fact, { kind: 'known', amount: 208 })
    assert.deepEqual((await wb.progress())?.held.get(xl), { chrtId: xl, amount: 209, reason: 'unverified' })

    assert.equal((await wb.restart()()).positions.get(xl)?.kind, 'unverified')
    wb.facts.set(xl, 209)
    assert.equal((await wb.run()).outcome, 'ok')
    assert.deepEqual(wb.reads.slice(-2), [[xl], [xl]])
    assert.equal(wb.puts.length, 1)
  })

  test('сбой сохранения после PUT оставляет на диске отметки для безопасного рестарта', async (t) => {
    const wb = await fixture(t)
    const stateDir = dirname(wb.statePath)
    const moved = `${stateDir}-saved`
    wb.hooks.read = async () => {
      if (wb.puts.length === 0) return
      await rename(stateDir, moved)
      await writeFile(stateDir, 'blocked')
    }
    const report = await wb.run()
    assert.equal(report.error?.code, 'state_save')
    assert.equal(report.positions.get(m)?.kind, 'confirmed')
    await rm(stateDir)
    await rename(moved, stateDir)
    assert.equal((await wb.progress())?.held.size, 2)

    delete wb.hooks.read
    wb.facts.set(m, 147)
    const recovered = await wb.restart()()
    assert.equal(recovered.positions.get(m)?.kind, 'unverified')
    assert.equal(recovered.positions.get(xl)?.kind, 'confirmed')
    assert.equal(wb.puts.length, 1)
  })

  test('после ошибки контрольного POST проверяет сохранённую цель даже при изменившемся каталоге', async (t) => {
    const wb = await fixture(t)
    wb.hooks.read = () => wb.puts.length > 0 ? new Response(null, { status: 503 }) : undefined
    const failed = await wb.run()
    assert.equal(failed.positions.get(m)?.kind, 'unverified')
    assert.equal(failed.positions.get(m)?.error?.status, 503)
    assert.equal((await wb.progress())?.held.size, 2)

    wb.hooks.catalog = { cursor: { total: 0 }, cards: [] }
    delete wb.hooks.read
    const recovered = await wb.restart()()
    assert.equal(recovered.positions.get(m)?.kind, 'confirmed')
    assert.equal(recovered.positions.get(xl)?.expected, 209)
    assert.equal((await wb.progress())?.held.size, 0)
    assert.equal(wb.puts.length, 1)
  })

  test('Dashboard различает исходный остаток, расхождение и неизвестный результат контрольного POST', async (t) => {
    const status = new SyncStatus(
      { csvMaxAgeMs: 1_800_000, pollIntervalMs: 60_000, runTimeoutMs: 120_000 },
      { once: false, dryRun: false, control: false },
    )
    const server = await listenDashboard(0, status, 'test-dashboard-token')
    t.after(() => new Promise<void>((done) => server.close(() => done())))
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const url = `http://127.0.0.1:${address.port}/api/status`

    for (const check of ['failed', 'mismatch'] as const) {
      const wb = await fixture(t)
      wb.facts.set(m, 0)
      wb.hooks.write = (updates) => {
        const response = wb.apply(updates)
        if (check === 'mismatch') wb.facts.set(m, 147)
        return response
      }
      if (check === 'failed') {
        wb.hooks.read = () => wb.puts.length > 0 ? new Response(null, { status: 503 }) : undefined
      }
      const report = await wb.run()
      assert.equal(report.outcome, 'partial')
      status.finish(report, summarize(report))
      const response = await fetch(url)
      assert.equal(response.status, 200)
      const state = await response.json() as ReturnType<SyncStatus['snapshot']>
      const item = state.report?.diagnostics.find(({ chrtId }) => chrtId === m)
      assert.equal(item?.status, 'unverified')
      assert.equal(item.position?.putStatus, 204)
      assert.equal(item.previousAmount, 0)
      assert.equal(item.verificationAmount, check === 'failed' ? undefined : 147)
      assert.ok(item.reasons.includes(check === 'failed' ? 'verification_unavailable' : 'verification_mismatch'))
      assert.equal(Object.hasOwn(item, 'actual'), false)
      const matched = state.report?.diagnostics.find(({ chrtId }) => chrtId === s)
      assert.equal(matched?.previousAmount, 149)
      assert.equal(matched.verificationAmount, undefined)
    }
  })

  test('ошибка первичного POST разрешает следующий проход, новый хеш сбрасывает прогресс', async (t) => {
    const wb = await fixture(t)
    wb.hooks.read = () => wb.reads.length === 1 ? new Response(null, { status: 503 }) : undefined
    assert.equal((await wb.run()).positions.get(m)?.kind, 'read_failed')
    assert.equal(wb.puts.length, 0)
    assert.equal((await wb.run()).outcome, 'ok')
    const previous = await wb.progress()
    const lastSuccessAt = previous?.lastSuccessAt
    const previousBytes = await readFile(wb.statePath)
    const newCsv = input.replace(';148', ';149')
    wb.hooks.beforeCatalog = () => writeFile(wb.csvPath, input)
    await writeFile(wb.csvPath, newCsv)
    assert.equal((await wb.run()).csvProblem?.reason, 'changed')
    assert.deepEqual(await readFile(wb.statePath), previousBytes)
    delete wb.hooks.beforeCatalog

    const saved: (Progress | null)[] = []
    wb.hooks.write = async (updates) => {
      saved.push(await wb.progress())
      return wb.apply(updates)
    }
    await writeFile(wb.csvPath, newCsv)
    assert.equal((await wb.run()).outcome, 'ok')
    const [nextState] = saved
    assert.ok(nextState)
    assert.notEqual(nextState.csvSha256, previous?.csvSha256)
    assert.equal(nextState.lastSuccessAt, lastSuccessAt)
    assert.deepEqual(wb.puts.at(-1), [{ chrtId: m, amount: 149 }])
    assert.equal(wb.catalogReads(), 2)
  })

  test('замена CSV во время ожидания PUT запрещает запрос и снимает отметки', async (t) => {
    const wb = await fixture(t)
    wb.hooks.read = () => {
      wb.hooks.wait = async () => {
        delete wb.hooks.wait
        await writeFile(wb.csvPath, input.replace(';148', ';159'))
      }
      return undefined
    }
    const blocked = await wb.run()
    assert.equal(blocked.outcome, 'blocked')
    assert.equal(blocked.csvProblem?.reason, 'changed')
    assert.equal(wb.puts.length, 0)
    const state = await wb.progress()
    assert.equal(state?.held.size, 0)
    assert.deepEqual(state?.doneIds, new Set([s, l, xxl]))
  })

  test('некорректный прогресс и чужой склад блокируют запись', async (t) => {
    const wb = await fixture(t)
    await mkdir(dirname(wb.statePath))
    const invalid = JSON.stringify({
      schemaVersion: 1, warehouseId: 132428, csvSha256: '0'.repeat(64), lastSuccessAt: null,
      doneIds: [m], held: [{ chrtId: m, amount: 148, reason: 'unverified' }],
    })
    await writeFile(wb.statePath, invalid)
    const report = await wb.run()
    assert.equal(report.outcome, 'blocked')
    assert.equal(report.error?.code, 'state_load')
    assert.equal(await readFile(wb.statePath, 'utf8'), invalid)
    await rm(wb.statePath)
    wb.hooks.warehouseId = 358801
    assert.equal((await wb.run()).error?.code, 'warehouse_missing')
    assert.equal(wb.puts.length, 0)
    assert.equal(await wb.progress(), null)
  })

  test('обрыв каталога после полной страницы запрещает чтение остатков и PUT', async (t) => {
    const wb = await fixture(t)
    wb.hooks.catalog = {
      cursor: { total: 100, nmID: 100, updatedAt: '2026-01-01T00:00:00Z' },
      cards: Array.from({ length: 100 }, (_, i) => ({
        nmID: i + 1, vendorCode: 'test', sizes: [{ chrtID: i + 1, skus: [String(i + 1)] }],
      })),
    }
    wb.hooks.beforeCatalog = async () => {
      if (wb.catalogReads() === 2) wb.hooks.catalog = { cursor: { total: 1 }, cards: [] }
    }
    const report = await wb.run({ control: true })
    assert.equal(report.error?.code, 'invalid_response')
    assert.equal(report.error?.endpoint, 'catalog')
    assert.equal(wb.catalogReads(), 2)
    assert.equal(wb.puts.length, 0)
    assert.equal(wb.reads.length, 0)
  })

  test('при частичном 400 удерживает отклонённый ID и подтверждает применённый', async (t) => {
    const wb = await fixture(t)
    wb.hooks.write = () => {
      wb.facts.set(xl, 209)
      return Response.json({
        code: 'IncorrectParameter', message: 'test-sync-token', data: [{ chrtId: m }],
      }, { status: 400 })
    }
    const first = await wb.run()
    assert.equal(first.outcome, 'partial')
    assert.equal(first.positions.get(m)?.rejection, 'IncorrectParameter')
    assert.equal(first.positions.get(xl)?.kind, 'confirmed')
    assert.ok(!(await readFile(wb.statePath, 'utf8')).includes('test-sync-token'))
    assert.equal((await wb.restart()()).positions.get(m)?.kind, 'rejected')
    assert.equal(wb.puts.length, 1)
  })

  test('429 откладывает PUT до следующего прохода и повторного чтения', async (t) => {
    const wb = await fixture(t)
    wb.hooks.write = () => new Response(null, { status: 429, headers: { 'X-Ratelimit-Retry': '2' } })
    assert.equal((await wb.run()).positions.get(m)?.kind, 'deferred')
    assert.equal((await wb.progress())?.held.size, 0)
    assert.equal(wb.puts.length, 1)
    delete wb.hooks.write
    wb.facts.set(m, 148)
    assert.equal((await wb.run()).outcome, 'ok')
    assert.deepEqual(wb.puts.at(-1), [{ chrtId: xl, amount: 209 }])
  })

  test('делит рабочие ID на пакеты и не записывает позицию с неизвестным фактом', async (t) => {
    const wb = await fixture(t)
    await seedLargeCatalog(wb)
    wb.facts.delete(1)
    wb.facts.set(1_001, 0)

    const report = await wb.run()
    assert.equal(report.outcome, 'partial')
    assert.equal(report.positions.get(1)?.kind, 'unknown')
    assert.deepEqual(wb.reads.map((batch) => batch.length), [1_000, 1, 1])
    assert.deepEqual(wb.puts, [[{ chrtId: 1_001, amount: 1 }]])
  })

  test('срок прохода прерывает ожидание стабильного CSV', async (t) => {
    const wb = await fixture(t)
    const report = await wb.run({ budgetMs: 30 })
    assert.equal(report.error?.code, 'deadline')
    assert.equal(wb.catalogReads(), 0)
    assert.equal(wb.puts.length, 0)
    assert.equal(await wb.progress(), null)
  })

  test('dry-run учитывает завершённые и удержанные ID, сохраняя исходные байты прогресса', async (t) => {
    const wb = await fixture(t)
    await saveProgress(wb.statePath, {
      csvSha256: createHash('sha256').update(input).digest('hex'),
      doneIds: new Set([s]), held: new Map([[xxl, { chrtId: xxl, amount: 76, reason: 'unverified' }]]),
      lastSuccessAt: '2026-01-01T00:00:00.000Z',
    })
    const before = await readFile(wb.statePath)
    const report = await wb.run({ dryRun: true })
    assert.equal(report.outcome, 'ok')
    assert.equal(report.positions.get(s)?.kind, 'already_done')
    assert.equal(report.positions.get(xxl)?.kind, 'confirmed')
    assert.deepEqual([...report.positions].filter(([, result]) => result.kind === 'planned')
      .map(([chrtId, result]) => ({ chrtId, amount: result.expected })), differences)
    assert.deepEqual(await readFile(wb.statePath), before)
    assert.equal(wb.puts.length, 0)
  })

  test('контрольный запуск обрабатывает прежний хеш после сброса с отдельным состоянием', async (t) => {
    const wb = await fixture(t)
    assert.equal((await wb.run()).outcome, 'ok')
    const before = await readFile(wb.statePath)
    wb.facts.set(m, 122)
    wb.facts.set(xl, 269)
    await utimes(wb.csvPath, 946684800, 946684800)
    assert.equal((await wb.run()).csvProblem?.reason, 'stale')
    assert.equal((await wb.run({ control: true })).error?.code, 'state_mode')
    assert.equal(wb.puts.length, 1)

    const path = join(dirname(wb.statePath), 'control.json')
    const runControl = wb.restart(path)
    const report = await runControl({ control: true })
    assert.equal(report.outcome, 'ok')
    assert.equal(report.ageCheckBypassed, true)
    assert.deepEqual(wb.puts, [differences, differences])
    assert.equal((await loadProgress(path, true))?.control, true)

    wb.facts.set(m, 147)
    assert.equal((await runControl({ control: true })).positions.get(m)?.kind, 'already_done')
    assert.equal(wb.puts.length, 2)
    assert.deepEqual(await readFile(wb.statePath), before)
  })

  test('остановка в ожидании лимитера снимает отметки PUT, который не отправился', async (t) => {
    const wb = await fixture(t)
    const stop = new AbortController()
    wb.hooks.read = () => {
      wb.hooks.wait = async () => { stop.abort() }
      return undefined
    }

    assert.equal((await wb.run({ stopSignal: stop.signal })).error?.code, 'cancelled')
    assert.equal(wb.puts.length, 0)
    assert.equal((await wb.progress())?.held.size, 0)
  })

  test('остановка во время PUT сохраняет результат контрольного чтения и пропускает следующий пакет', async (t) => {
    const wb = await fixture(t)
    await seedLargeCatalog(wb)
    wb.facts.set(1, 0)
    wb.facts.set(1_001, 0)
    const stop = new AbortController()
    let abortedOnStop = true
    wb.hooks.write = (updates, signal) => {
      stop.abort()
      abortedOnStop = signal.aborted
      return wb.apply(updates)
    }

    const report = await wb.run({ stopSignal: stop.signal })
    assert.equal(abortedOnStop, false)
    assert.equal(report.outcome, 'partial')
    assert.deepEqual(wb.puts, [[{ chrtId: 1, amount: 1 }]])
    assert.equal(wb.reads.length, 2)
    assert.deepEqual(wb.reads.at(-1), [1])
    assert.equal(report.positions.get(1)?.kind, 'confirmed')
    const progress = await wb.progress()
    assert.equal(progress?.doneIds.size, 1_000)
    assert.equal(progress?.held.size, 0)
  })
})
