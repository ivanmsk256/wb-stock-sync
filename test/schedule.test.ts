import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { runScheduled } from '../src/schedule.ts'
import type { SyncReport } from '../src/sync.ts'

test('первый проход стартует сразу, занятые тики пропускаются, исключение освобождает флаг', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const stop = new AbortController()
  const first = Promise.withResolvers<void>()
  const last = Promise.withResolvers<void>()
  const reports: SyncReport[] = []
  let started = 0
  const lifetime = runScheduled({
    once: false, dryRun: true, control: false,
    pollIntervalMs: 100, runTimeoutMs: 500, stopSignal: stop.signal,
  }, async (context, mode) => {
    assert.ok(context.deadlineAtMs > performance.now())
    assert.equal(context.stopSignal, stop.signal)
    assert.deepEqual(mode, { dryRun: true, control: false })
    started++
    if (started === 1) await first.promise
    if (started === 2) throw new Error('test failure')
    if (started === 3) await last.promise
    return { runId: String(started), outcome: 'ok', dryRun: true, ageCheckBypassed: false, positions: new Map() }
  }, (report) => reports.push(report))

  assert.equal(started, 1)
  t.mock.timers.tick(100)
  assert.equal(started, 1)
  first.resolve()
  await setImmediate()
  t.mock.timers.tick(100)
  await setImmediate()
  assert.deepEqual(reports.map(({ outcome }) => outcome), ['ok', 'failed'])

  t.mock.timers.tick(100)
  assert.equal(started, 3)
  stop.abort()
  t.mock.timers.tick(100)
  await setImmediate()
  assert.equal(started, 3)
  assert.equal(reports.length, 2)
  last.resolve()
  assert.equal(await lifetime, 0)
  assert.equal(reports.at(-1)?.outcome, 'ok')
})
