import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { parseStockCsv, type CsvData, type CsvProblem } from './csv.ts'

const stabilityDelayMs = 1_000

interface FileVersion {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
}

export interface CsvSnapshot {
  readonly path: string
  readonly version: FileVersion
  readonly mtimeMs: number
  readonly sha256: string
  readonly csv: CsvData
}

interface FileCheckOptions {
  readonly maxAgeMs: number
  readonly signal?: AbortSignal
}

type FileProblem = {
  ok: false
  reason: 'missing' | 'unreadable' | 'not_a_file' | 'changed' | 'stale'
  mtimeMs?: number
  code?: string
}

type SnapshotResult =
  | { ok: true; snapshot: CsvSnapshot }
  | FileProblem
  | (CsvProblem & { mtimeMs: number })

type SnapshotCheck = { ok: true } | FileProblem

function fileVersion(stats: BigIntStats): FileVersion {
  const { dev, ino, size, mtimeNs } = stats
  return { dev, ino, size, mtimeNs }
}

function sameVersion(first: FileVersion, second: FileVersion): boolean {
  return first.dev === second.dev && first.ino === second.ino &&
    first.size === second.size && first.mtimeNs === second.mtimeNs
}

function fileError(error: unknown, signal: AbortSignal | undefined): FileProblem {
  signal?.throwIfAborted()
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { ok: false, reason: 'missing' }
  return { ok: false, reason: 'unreadable', code: error.code }
}

export async function readCsvSnapshot(path: string, options: FileCheckOptions): Promise<SnapshotResult> {
  const { maxAgeMs, signal } = options
  signal?.throwIfAborted()
  const absolutePath = resolve(path)

  try {
    const first = await stat(absolutePath, { bigint: true })
    signal?.throwIfAborted()
    if (!first.isFile()) return { ok: false, reason: 'not_a_file' }

    const version = fileVersion(first)
    const mtimeMs = Number(version.mtimeNs) / 1_000_000
    if (version.size === 0n) return { ok: false, reason: 'empty', mtimeMs }
    if (Date.now() - mtimeMs > maxAgeMs) return { ok: false, reason: 'stale', mtimeMs }

    await setTimeout(stabilityDelayMs, undefined, { signal })
    // O_NONBLOCK also lets open return if a FIFO replaced the regular file.
    const file = await open(absolutePath, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const before = await file.stat({ bigint: true })
      signal?.throwIfAborted()
      if (!before.isFile() || !sameVersion(version, before)) {
        return { ok: false, reason: 'changed', mtimeMs }
      }

      const bytes = await file.readFile({ signal })
      const after = await file.stat({ bigint: true })
      const atPath = await stat(absolutePath, { bigint: true })
      signal?.throwIfAborted()
      if (!sameVersion(version, after) || !sameVersion(version, atPath) || BigInt(bytes.length) !== version.size) {
        return { ok: false, reason: 'changed', mtimeMs }
      }
      if (Date.now() - mtimeMs > maxAgeMs) return { ok: false, reason: 'stale', mtimeMs }

      const parsed = parseStockCsv(bytes)
      if (!parsed.ok) return { ...parsed, mtimeMs }

      const sha256 = createHash('sha256').update(bytes).digest('hex')
      return { ok: true, snapshot: { path: absolutePath, version, mtimeMs, sha256, csv: parsed.csv } }
    } finally {
      await file.close()
    }
  } catch (error) {
    return fileError(error, signal)
  }
}

export async function checkSnapshotCurrent(
  snapshot: CsvSnapshot,
  options: FileCheckOptions,
): Promise<SnapshotCheck> {
  const { maxAgeMs, signal } = options
  signal?.throwIfAborted()
  try {
    const current = await stat(snapshot.path, { bigint: true })
    signal?.throwIfAborted()
    if (!current.isFile() || !sameVersion(snapshot.version, current)) {
      return { ok: false, reason: 'changed', mtimeMs: snapshot.mtimeMs }
    }
    if (Date.now() - snapshot.mtimeMs > maxAgeMs) {
      return { ok: false, reason: 'stale', mtimeMs: snapshot.mtimeMs }
    }
    return { ok: true }
  } catch (error) {
    return fileError(error, signal)
  }
}
