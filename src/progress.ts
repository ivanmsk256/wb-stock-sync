import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { WB_WAREHOUSE_ID } from './config.ts'
import { MAX_STOCK_AMOUNT } from './targets.ts'

const stockId = z.int().positive()
const heldStock = z.object({ chrtId: stockId, amount: z.int().min(0).max(MAX_STOCK_AMOUNT) })
const heldSchema = z.discriminatedUnion('reason', [
  heldStock.extend({ reason: z.literal('unverified') }),
  heldStock.extend({ reason: z.literal('rejected'), error: z.string().min(1) }),
])
const progressSchema = z.object({
  schemaVersion: z.literal(1),
  warehouseId: z.literal(WB_WAREHOUSE_ID),
  control: z.literal(true).optional(),
  csvSha256: z.string().regex(/^[0-9a-f]{64}$/),
  doneIds: z.array(stockId),
  held: z.array(heldSchema),
  lastSuccessAt: z.iso.datetime().nullable(),
}).refine(({ doneIds, held }) => (
  new Set([...doneIds, ...held.map(({ chrtId }) => chrtId)]).size === doneIds.length + held.length
))

export type HeldStock = z.output<typeof heldSchema>

export interface Progress {
  readonly csvSha256: string
  readonly control?: true
  readonly doneIds: Set<number>
  readonly held: Map<number, HeldStock>
  lastSuccessAt: string | null
}

export class ProgressError extends Error {
  readonly operation: 'load' | 'save' | 'mode'

  constructor(operation: 'load' | 'save' | 'mode') {
    super({
      load: 'Файл прогресса повреждён, несовместим или недоступен.',
      save: 'Не удалось сохранить файл прогресса.',
      mode: 'Файл прогресса относится к другому режиму.',
    }[operation])
    this.operation = operation
  }
}

export async function loadProgress(path: string, control = false): Promise<Progress | null> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      if (!(await file.stat()).isFile()) throw new ProgressError('load')
      const json = new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile())
      const input: unknown = JSON.parse(json)
      const state = progressSchema.parse(input)
      if ((state.control === true) !== control) throw new ProgressError('mode')
      const { csvSha256, doneIds, held, lastSuccessAt } = state
      return {
        csvSha256, doneIds: new Set(doneIds), held: new Map(held.map((item) => [item.chrtId, item])), lastSuccessAt,
        ...(state.control ? { control: state.control } : {}),
      }
    } finally {
      await file.close()
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    if (error instanceof ProgressError) throw error
    throw new ProgressError('load')
  }
}

export async function saveProgress(path: string, progress: Progress): Promise<void> {
  const { control, csvSha256, doneIds, held, lastSuccessAt } = progress
  const data = {
    schemaVersion: 1, warehouseId: WB_WAREHOUSE_ID,
    ...(control ? { control } : {}),
    csvSha256, doneIds: [...doneIds], held: [...held.values()], lastSuccessAt,
  } satisfies z.output<typeof progressSchema>
  const directory = dirname(path)
  const temp = join(directory, `.${randomUUID()}.tmp`)
  try {
    await mkdir(directory, { recursive: true })
    const file = await open(temp, 'wx', 0o600)
    try {
      try {
        await file.writeFile(`${JSON.stringify(data)}\n`, 'utf8')
        await file.sync()
      } finally {
        await file.close()
      }
      await rename(temp, path)
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }
  } catch {
    throw new ProgressError('save')
  }
}
