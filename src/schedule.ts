import { randomUUID } from 'node:crypto'
import { aborted } from 'node:util'
import type { Config } from './config.ts'
import type { SyncMode, SyncReport } from './sync.ts'
import type { WbReadContext } from './wb/client.ts'

interface ScheduleOptions extends Pick<Config, 'pollIntervalMs' | 'runTimeoutMs'>, SyncMode {
  readonly once: boolean
  readonly stopSignal: AbortSignal
  readonly onNextTick?: (at: number) => void
}

const exitCodes = { ok: 0, partial: 2, blocked: 1, failed: 1 } satisfies Record<SyncReport['outcome'], number>

export async function runScheduled(
  options: ScheduleOptions,
  run: (context: WbReadContext & { runId: string }, mode: SyncMode) => Promise<SyncReport>,
  publish: (report: SyncReport) => void,
): Promise<number> {
  const { once, dryRun, control, stopSignal, pollIntervalMs, runTimeoutMs } = options
  let isRunning = false
  let active: Promise<number> | undefined

  async function execute(context: WbReadContext & { runId: string }): Promise<SyncReport> {
    try {
      return await run(context, { dryRun, control })
    } catch {
      return {
        runId: context.runId, outcome: 'failed', dryRun, ageCheckBypassed: control,
        error: { code: 'unexpected' }, positions: new Map(),
      }
    }
  }

  function tick(): void {
    if (!once && !stopSignal.aborted) options.onNextTick?.(Date.now() + pollIntervalMs)
    if (isRunning || stopSignal.aborted) return
    isRunning = true
    const context = { runId: randomUUID(), deadlineAtMs: performance.now() + runTimeoutMs, stopSignal }
    active = (async () => {
      try {
        const report = await execute(context)
        publish(report)
        return exitCodes[report.outcome]
      } finally {
        isRunning = false
      }
    })()
  }

  if (once) {
    tick()
    return (await active) ?? 1
  }

  const timer = setInterval(tick, pollIntervalMs)
  try {
    tick()
    await aborted(stopSignal, timer)
  } finally {
    clearInterval(timer)
    await active
  }
  return 0
}
