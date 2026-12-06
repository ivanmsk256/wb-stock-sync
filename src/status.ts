import type { Config } from './config.ts'
import type { CsvRow } from './csv.ts'
import type { CsvSnapshot } from './snapshot.ts'
import type { PositionResult, SyncMode, SyncReport, SyncStage } from './sync.ts'
import type { CatalogVariant } from './targets.ts'

interface Diagnostic {
  readonly chrtId: number | null
  readonly vendorCode?: string
  readonly barcodes: readonly string[]
  readonly rows: readonly CsvRow[]
  readonly reasons: readonly string[]
  readonly status: PositionResult['kind'] | 'skipped'
  readonly expected?: number
  readonly previousAmount?: number
  readonly verificationAmount?: number
  readonly position?: PositionResult
}

interface PositionDetails {
  variant?: CatalogVariant
  expected?: number
  readonly rows: Map<number, CsvRow>
  readonly reasons: Set<string>
}

export function summarize(report: SyncReport) {
  const details = new Map<number, PositionDetails>()
  const other: Diagnostic[] = []
  const counts = {
    rows: report.snapshot?.csv.rowCount ?? 0, processedRows: 0, skippedRows: 0, uniqueIds: 0,
    unchanged: 0, planned: 0, sent: 0, accepted: 0, confirmed: 0, skipped: 0, errors: 0, uncertain: 0,
  }
  const planned = []

  function detail(id: number, variant?: CatalogVariant): PositionDetails {
    let item = details.get(id)
    if (!item) {
      item = { rows: new Map(), reasons: new Set() }
      details.set(id, item)
    }
    if (variant) item.variant = variant
    return item
  }

  for (const [barcode, rows] of report.snapshot?.csv.byBarcode ?? []) {
    for (const variant of report.catalog?.get(barcode) ?? []) {
      const item = detail(variant.chrtId, variant)
      for (const row of rows) item.rows.set(row.line, row)
    }
  }
  for (const issue of report.snapshot?.csv.issues ?? []) {
    const invalid = issue.kind === 'invalid_row'
    const rows = invalid ? [issue.row] : issue.rows
    const barcode = invalid ? issue.row.rawBarcode : issue.barcode
    const reasons = invalid ? issue.reasons : [issue.kind]
    const variants = barcode === null ? [] : report.catalog?.get(barcode) ?? []
    if (variants.length === 0) {
      other.push({ chrtId: null, status: 'skipped', barcodes: barcode === null ? [] : [barcode], rows, reasons })
    }
    for (const variant of variants) {
      const item = detail(variant.chrtId, variant)
      for (const reason of reasons) item.reasons.add(reason)
    }
  }
  for (const issue of report.plan?.issues ?? []) {
    if (issue.kind === 'unknown_barcode') {
      other.push({
        chrtId: null, status: 'skipped', barcodes: [issue.barcode], rows: issue.rows, reasons: [issue.kind],
      })
    } else if (issue.kind === 'ambiguous_barcode') {
      for (const variant of issue.variants) detail(variant.chrtId, variant).reasons.add(issue.kind)
    } else {
      const variant = issue.kind === 'unsafe_sum' ? issue.variant : issue.target.variant
      const item = detail(variant.chrtId, variant)
      item.reasons.add(issue.kind)
      if (issue.kind === 'amount_out_of_range') item.expected = issue.target.amount
      if (issue.kind === 'partial_target') {
        for (const { barcode, reason } of issue.missing) item.reasons.add(`${barcode}: ${reason}`)
      }
    }
  }

  const usedRows = new Set<number>()
  for (const [id, target] of report.plan?.targets ?? []) {
    detail(id, target.variant)
    for (const { row } of target.contributions) usedRows.add(row.line)
  }
  for (const id of report.positions.keys()) detail(id)

  counts.processedRows = usedRows.size
  counts.skippedRows = counts.rows - usedRows.size
  counts.uniqueIds = details.size
  const diagnostics: Diagnostic[] = []
  for (const [chrtId, { variant, rows, reasons, expected: rejectedAmount }] of details) {
    const target = report.plan?.targets.get(chrtId)
    const position = report.positions.get(chrtId)
    const status = position?.kind ?? (target ? 'deferred' : 'skipped')
    const expected = position?.expected ?? target?.amount ?? rejectedAmount
    const observed = position?.fact?.kind === 'known' ? position.fact.amount : undefined
    const previousAmount = status === 'matched' ? observed : position?.previousAmount
    const verificationAmount = status === 'matched' ? undefined : observed
    if (position?.error) reasons.add(position.error.code)
    if (position?.putError) reasons.add(position.putError.code)
    if (position?.rejection) reasons.add(position.rejection)
    if (position?.fact?.kind === 'unknown') reasons.add(`stock_${position.fact.reason}`)
    if (status === 'unverified') {
      if (verificationAmount !== undefined) reasons.add('verification_mismatch')
      else if (position?.fact === undefined) reasons.add('verification_unavailable')
    }
    if (status === 'skipped' && reasons.size === 0) reasons.add('no_target')

    if (status === 'matched' || status === 'already_done') counts.unchanged++
    if (position?.previousAmount !== undefined) counts.planned++
    if (position?.putStatus !== undefined || position?.putError) counts.sent++
    if (position?.putStatus === 204) counts.accepted++
    if (status === 'confirmed') counts.confirmed++
    if (status === 'skipped' || status === 'unknown') counts.skipped++
    if (status === 'read_failed' || status === 'rejected' || (status === 'deferred' && position?.error)) counts.errors++
    if (status === 'unverified') counts.uncertain++
    if (status === 'planned' && position) {
      planned.push({ chrtId, amount: position.expected, previousAmount: position.previousAmount })
    }

    diagnostics.push({
      chrtId, status, reasons: [...reasons], rows: [...rows.values()], barcodes: variant?.barcodes ?? [],
      ...(variant ? { vendorCode: variant.vendorCode } : {}),
      ...(expected === undefined ? {} : { expected }),
      ...(previousAmount === undefined ? {} : { previousAmount }),
      ...(verificationAmount === undefined ? {} : { verificationAmount }),
      ...(position ? { position } : {}),
    })
  }
  diagnostics.push(...other)
  return {
    runId: report.runId, outcome: report.outcome, dryRun: report.dryRun,
    ageCheckBypassed: report.ageCheckBypassed, csvSha256: report.snapshot?.sha256,
    csvProblem: report.csvProblem?.reason, error: report.error,
    targetCount: report.plan?.targets.size ?? 0, counts, diagnostics,
    ...(report.dryRun ? { planned } : {}),
  }
}

export type RunSummary = ReturnType<typeof summarize>

const systemClock = { now: Date.now, monotonic: () => performance.now() }

export class SyncStatus {
  readonly #config: Pick<Config, 'csvMaxAgeMs' | 'runTimeoutMs' | 'pollIntervalMs'>
  readonly #mode: SyncMode & { once: boolean }
  readonly #clock: typeof systemClock
  #active: { runId: string; stage: SyncStage; started: number; deadline: number } | null = null
  #csvMtime: number | null = null
  #csvProblem: string | null = null
  #lastAttemptAt: number | null = null
  #lastSuccess: { at: number; monotonic: number } | null = null
  #lastPlan: { at: number; monotonic: number } | null = null
  #lastDuration: number | null = null
  #lastReport: RunSummary | null = null
  #stopping = false
  nextTickAt: number | null = null

  constructor(
    config: Pick<Config, 'csvMaxAgeMs' | 'runTimeoutMs' | 'pollIntervalMs'>,
    mode: SyncMode & { once: boolean }, clock = systemClock,
  ) {
    this.#config = config
    this.#mode = mode
    this.#clock = clock
  }

  start(runId: string, deadline: number): void {
    this.#lastAttemptAt = this.#clock.now()
    this.#active = { runId, stage: 'snapshot', started: this.#clock.monotonic(), deadline }
  }

  stage(stage: SyncStage, snapshot?: CsvSnapshot): void {
    if (this.#active) this.#active.stage = stage
    if (snapshot) {
      this.#csvMtime = snapshot.mtimeMs
      this.#csvProblem = null
    }
  }

  finish(report: SyncReport, summary: RunSummary): void {
    if (this.#active) this.#lastDuration = Math.round(this.#clock.monotonic() - this.#active.started)
    this.#active = null
    this.#lastReport = summary
    this.#csvProblem = summary.csvProblem ?? null
    this.#csvMtime = report.csvProblem?.mtimeMs ?? (report.csvProblem ? null : report.snapshot?.mtimeMs ?? this.#csvMtime)
    if (summary.outcome === 'ok') {
      const success = { at: this.#clock.now(), monotonic: this.#clock.monotonic() }
      if (summary.dryRun) this.#lastPlan = success
      else this.#lastSuccess = success
    }
  }

  stop(): void {
    this.#stopping = true
    this.nextTickAt = null
  }

  get #csvAge(): number | null {
    return this.#csvMtime === null ? null : Math.max(0, Math.round(this.#clock.now() - this.#csvMtime))
  }

  health(): { ok: boolean; reason: string } {
    const monotonic = this.#clock.monotonic()
    const success = this.#mode.dryRun ? this.#lastPlan : this.#lastSuccess
    const age = this.#csvAge
    if (this.#stopping) return { ok: false, reason: 'stopping' }
    if (this.#active && monotonic >= this.#active.deadline) return { ok: false, reason: 'deadline' }
    if (!this.#mode.control && age !== null && age > this.#config.csvMaxAgeMs) return { ok: false, reason: 'stale' }
    if (this.#csvProblem) return { ok: false, reason: this.#csvProblem }
    if (this.#lastReport && this.#lastReport.outcome !== 'ok') return { ok: false, reason: this.#lastReport.outcome }
    if (!success) return { ok: false, reason: 'no_success' }
    if (monotonic - success.monotonic > this.#config.runTimeoutMs + 2 * this.#config.pollIntervalMs) {
      return { ok: false, reason: 'success_expired' }
    }
    return { ok: true, reason: 'ok' }
  }

  snapshot() {
    const health = this.health()
    return {
      mode: this.#mode, health,
      active: this.#active && {
        runId: this.#active.runId, stage: this.#active.stage,
        durationMs: Math.round(this.#clock.monotonic() - this.#active.started),
      },
      lastAttemptAt: this.#lastAttemptAt, lastSuccessAt: this.#lastSuccess?.at ?? null,
      lastPlanAt: this.#lastPlan?.at ?? null, lastDurationMs: this.#lastDuration, nextTickAt: this.nextTickAt,
      csv: { mtime: this.#csvMtime, ageMs: this.#csvAge, problem: health.reason === 'stale' ? 'stale' : this.#csvProblem },
      report: this.#lastReport,
    }
  }
}
