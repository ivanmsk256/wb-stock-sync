import { randomUUID } from 'node:crypto'
import type { Config } from './config.ts'
import {
  loadProgress, ProgressError, saveProgress, type Progress,
} from './progress.ts'
import { checkSnapshotCurrent, readCsvSnapshot, type CsvSnapshot } from './snapshot.ts'
import { buildStockTargets, type CatalogIndex, type TargetPlan } from './targets.ts'
import {
  WB_STOCK_BATCH_LIMIT, WbClient, WbError,
  type StockFact, type StockUpdate, type WbReadContext,
} from './wb/client.ts'

type SnapshotProblem = Extract<Awaited<ReturnType<typeof readCsvSnapshot>>, { ok: false }>

class SnapshotBlocked extends Error {
  readonly problem: SnapshotProblem

  constructor(problem: SnapshotProblem) {
    super('CSV недоступен для синхронизации.')
    this.problem = problem
  }
}

interface RunError {
  readonly code: WbError['code'] | 'state_load' | 'state_save' | 'state_mode' | 'unexpected'
  readonly endpoint?: NonNullable<WbError['details']['endpoint']>
  readonly status?: number
  readonly attempts?: number
}

export interface PositionResult {
  readonly kind: 'already_done' | 'matched' | 'planned' | 'confirmed' | 'unknown' |
    'read_failed' | 'unverified' | 'rejected' | 'deferred'
  readonly expected: number
  readonly previousAmount?: number
  readonly fact?: StockFact
  readonly error?: RunError
  readonly rejection?: string
  readonly putStatus?: number
  readonly putError?: RunError
  readonly batch?: number
}

export interface SyncReport {
  readonly runId: string
  readonly dryRun: boolean
  readonly ageCheckBypassed: boolean
  outcome: 'ok' | 'partial' | 'blocked' | 'failed'
  snapshot?: CsvSnapshot
  csvProblem?: SnapshotProblem
  plan?: TargetPlan
  catalog?: CatalogIndex
  error?: RunError
  readonly positions: ReadonlyMap<number, PositionResult>
}

export interface SyncMode {
  readonly dryRun: boolean
  readonly control: boolean
}

export type SyncStage = 'snapshot' | 'progress' | 'warehouse' | 'catalog' | 'targets' |
  'compare' | 'write' | 'verify' | 'recover'

function runError(error: unknown): RunError {
  if (error instanceof WbError) return { code: error.code, ...error.details }
  if (error instanceof ProgressError) return { code: `state_${error.operation}` }
  return { code: 'unexpected' }
}

function stopsRun(error: unknown): boolean {
  return !(error instanceof WbError) ||
    error.code === 'access_denied' || error.code === 'deadline' || error.code === 'cancelled'
}

function* batches<T>(items: readonly T[]): Generator<readonly T[]> {
  for (let start = 0; start < items.length; start += WB_STOCK_BATCH_LIMIT) {
    yield items.slice(start, start + WB_STOCK_BATCH_LIMIT)
  }
}

async function assertSnapshotCurrent(snapshot: CsvSnapshot, maxAgeMs: number, signal: AbortSignal): Promise<void> {
  const result = await checkSnapshotCurrent(snapshot, { maxAgeMs, signal })
  if (!result.ok) throw new SnapshotBlocked(result)
}

export class StockSync {
  readonly #config: Pick<Config, 'csvPath' | 'csvMaxAgeMs' | 'statePath'>
  readonly #client: WbClient
  readonly #onStage: (stage: SyncStage, snapshot?: CsvSnapshot) => void
  #catalog: { sha256: string; index: CatalogIndex } | undefined

  constructor(
    config: Pick<Config, 'csvPath' | 'csvMaxAgeMs' | 'statePath'>, client: WbClient,
    onStage: (stage: SyncStage, snapshot?: CsvSnapshot) => void = () => {},
  ) {
    this.#config = config
    this.#client = client
    this.#onStage = onStage
  }

  async run(context: WbReadContext, { dryRun, control }: SyncMode = { dryRun: false, control: false }): Promise<SyncReport> {
    const positions = new Map<number, PositionResult>()
    const report: SyncReport = {
      runId: context.runId ?? randomUUID(), outcome: 'partial', dryRun, ageCheckBypassed: control, positions,
    }
    const { csvPath, statePath, csvMaxAgeMs } = this.#config
    const maxAgeMs = control ? Infinity : csvMaxAgeMs
    let signal: AbortSignal | undefined

    try {
      this.#onStage('snapshot')
      signal = this.#client.runSignal(context)
      const read = await readCsvSnapshot(csvPath, { maxAgeMs, signal })
      if (!read.ok) throw new SnapshotBlocked(read)
      const { snapshot } = read
      report.snapshot = snapshot

      this.#onStage('progress', snapshot)
      const previous = await loadProgress(statePath, control)
      this.#onStage('warehouse')
      await this.#client.verifyWarehouse(context)
      if (this.#catalog?.sha256 !== snapshot.sha256) {
        this.#onStage('catalog')
        this.#catalog = { sha256: snapshot.sha256, index: await this.#client.readCatalog(context) }
      }
      this.#onStage('targets')
      report.catalog = this.#catalog.index
      const plan = buildStockTargets(snapshot.csv, this.#catalog.index)
      report.plan = plan
      await assertSnapshotCurrent(snapshot, maxAgeMs, signal)
      this.#client.assertActive(context)

      let progress: Progress
      if (previous?.csvSha256 === snapshot.sha256) {
        progress = previous
      } else {
        progress = {
          csvSha256: snapshot.sha256, doneIds: new Set(), held: new Map(),
          lastSuccessAt: previous?.lastSuccessAt ?? null,
          ...(control ? { control: true } : {}),
        }
        if (!dryRun) await saveProgress(statePath, progress)
      }

      for (const [chrtId, target] of plan.targets) {
        if (progress.doneIds.has(chrtId)) positions.set(chrtId, { kind: 'already_done', expected: target.amount })
      }
      const candidates = [...plan.targets]
        .filter(([chrtId]) => !progress.doneIds.has(chrtId) && !progress.held.has(chrtId))
        .map(([chrtId, target]) => ({ chrtId, amount: target.amount }))

      const held = [...progress.held.values()]
      for (const item of held) {
        if (item.reason === 'rejected') {
          positions.set(item.chrtId, { kind: 'rejected', expected: item.amount, rejection: item.error })
        }
      }
      let batchNumber = 0
      for (const batch of batches(held.filter((item) => item.reason === 'unverified'))) {
        try {
          this.#onStage('recover')
          await this.#verify(batch, progress, positions, { ...context, stage: 'recover', batch: ++batchNumber })
        } finally {
          if (!dryRun) await saveProgress(statePath, progress)
        }
      }

      for (const batch of batches(candidates)) {
        if (context.stopSignal?.aborted) break
        const keepGoing = await this.#processBatch(
          batch, progress, positions, context, { snapshot, maxAgeMs, dryRun, batchNumber: ++batchNumber },
        )
        if (!keepGoing) break
      }
      const { stopSignal, ...drainContext } = context
      this.#client.assertActive(drainContext)
      if (plan.targets.size > 0 && progress.held.size === 0 &&
        [...plan.targets.keys()].every((chrtId) =>
          progress.doneIds.has(chrtId) || (dryRun && positions.get(chrtId)?.kind === 'planned'))) {
        await assertSnapshotCurrent(snapshot, maxAgeMs, this.#client.runSignal(drainContext))
        this.#client.assertActive(drainContext)
        if (!dryRun) {
          this.#onStage('progress')
          progress.lastSuccessAt = new Date().toISOString()
          await saveProgress(statePath, progress)
        }
        report.outcome = 'ok'
      } else if (stopSignal?.aborted) {
        report.error = { code: 'cancelled' }
      }
    } catch (error) {
      if (error instanceof SnapshotBlocked) {
        report.outcome = 'blocked'
        report.csvProblem = error.problem
      } else {
        report.outcome = error instanceof ProgressError && error.operation !== 'save' ? 'blocked' : 'failed'
        const aborted = error === signal?.reason || (error instanceof Error && error.name === 'AbortError')
        report.error = signal?.aborted && aborted
          ? { code: context.signal?.aborted || context.stopSignal?.aborted ? 'cancelled' : 'deadline' }
          : runError(error)
      }
    }
    return report
  }

  async #processBatch(
    batch: readonly StockUpdate[], progress: Progress, positions: Map<number, PositionResult>,
    context: WbReadContext, options: { snapshot: CsvSnapshot; maxAgeMs: number; dryRun: boolean; batchNumber: number },
  ): Promise<boolean> {
    const { snapshot, maxAgeMs, dryRun, batchNumber } = options
    let facts
    try {
      this.#onStage('compare')
      facts = await this.#client.readStockBatch(batch.map(({ chrtId }) => chrtId),
        { ...context, stage: 'compare', batch: batchNumber })
    } catch (error) {
      for (const { chrtId, amount } of batch) {
        positions.set(chrtId, { kind: 'read_failed', expected: amount, error: runError(error), batch: batchNumber })
      }
      if (stopsRun(error)) throw error
      return true
    }

    const updates: StockUpdate[] = []
    for (const { chrtId, amount } of batch) {
      const fact = facts.get(chrtId) ?? { kind: 'unknown', reason: 'missing' }
      const trace = { expected: amount, batch: batchNumber }
      if (fact.kind === 'unknown') {
        positions.set(chrtId, { ...trace, kind: 'unknown', fact })
      } else if (amount === fact.amount) {
        progress.doneIds.add(chrtId)
        positions.set(chrtId, { ...trace, kind: 'matched', fact })
      } else if (dryRun) {
        positions.set(chrtId, { ...trace, kind: 'planned', previousAmount: fact.amount })
      } else {
        updates.push({ chrtId, amount })
        progress.held.set(chrtId, { chrtId, amount, reason: 'unverified' })
        positions.set(chrtId, { ...trace, kind: 'deferred', previousAmount: fact.amount })
      }
    }

    if (dryRun) return true
    // The durable checkpoint must precede any attempt to send the PUT.
    await saveProgress(this.#config.statePath, progress)
    if (updates.length === 0) return true

    this.#onStage('write')
    const result = await this.#client.writeStockBatch(updates, context, (signal) =>
      assertSnapshotCurrent(snapshot, maxAgeMs, signal), batchNumber)
    if (result.kind === 'not_sent' || result.kind === 'deferred' || result.kind === 'access_denied') {
      for (const { chrtId, amount } of updates) {
        progress.held.delete(chrtId)
        const error = result.kind === 'not_sent' ? runError(result.error)
          : { code: result.kind === 'access_denied' ? 'access_denied' : 'http', status: result.status } as const
        positions.set(chrtId, {
          ...positions.get(chrtId), kind: 'deferred', expected: amount, error,
          ...(result.kind === 'not_sent' ? {} : { putStatus: result.status }),
        })
      }
      await saveProgress(this.#config.statePath, progress)
      if (result.kind === 'not_sent') throw result.error
      if (result.kind === 'access_denied') {
        throw new WbError('access_denied', 'WB отклонил запрос записи.', { status: result.status })
      }
      return false
    }

    if (result.kind === 'needs_verification') {
      for (const { chrtId, amount } of updates) {
        const error = result.rejected.get(chrtId)
        if (error !== undefined) progress.held.set(chrtId, { chrtId, amount, reason: 'rejected', error })
      }
    }
    try {
      const put = result.kind === 'uncertain' ? { putError: runError(result.error) } : { putStatus: result.status }
      const { stopSignal, ...drainContext } = context
      this.#onStage('verify')
      await this.#verify(updates, progress, positions, { ...drainContext, stage: 'verify', batch: batchNumber }, put)
    } finally {
      await saveProgress(this.#config.statePath, progress)
    }
    return true
  }

  async #verify(
    batch: readonly StockUpdate[], progress: Progress, positions: Map<number, PositionResult>,
    context: WbReadContext, put?: Pick<PositionResult, 'putStatus' | 'putError'>,
  ): Promise<void> {
    let facts: ReadonlyMap<number, StockFact> | undefined
    let failure: RunError | undefined
    let fatal: unknown
    try {
      facts = await this.#client.readStockBatch(batch.map(({ chrtId }) => chrtId), context)
    } catch (error) {
      failure = runError(error)
      if (stopsRun(error)) fatal = error
    }

    for (const { chrtId, amount } of batch) {
      const fact = facts?.get(chrtId)
      const position = {
        ...positions.get(chrtId),
        ...put,
        ...(context.batch === undefined ? {} : { batch: context.batch }),
        expected: amount,
        ...(fact === undefined ? {} : { fact }),
        ...(failure === undefined ? {} : { error: failure }),
      }
      const held = progress.held.get(chrtId)
      if (held?.reason === 'rejected') {
        positions.set(chrtId, { ...position, kind: 'rejected', rejection: held.error })
      } else if (fact?.kind === 'known' && fact.amount === amount) {
        progress.held.delete(chrtId)
        progress.doneIds.add(chrtId)
        positions.set(chrtId, { ...position, kind: 'confirmed' })
      } else {
        positions.set(chrtId, { ...position, kind: 'unverified' })
      }
    }
    if (fatal !== undefined) throw fatal
  }
}
