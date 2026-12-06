import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { z } from 'zod'

export const WB_WAREHOUSE_ID = 132428
export const DEFAULT_STATE_PATH = '.local/progress.json'
export const WB_ORIGINS = {
  content: 'https://content-api.essentq.ru',
  marketplace: 'https://marketplace-api.essentq.ru',
  common: 'https://common-api.essentq.ru',
} as const

const maxTimerMs = 2_147_483_647
const tokenError = 'задайте непустой токен без пробелов и префикса Bearer'

function wholeNumber(min: number, max = Number.MAX_SAFE_INTEGER) {
  const error = `укажите целое число от ${min} до ${max}`
  return z.string().regex(/^[0-9]+$/, error).transform(Number)
    .pipe(z.int({ error }).min(min, { error }).max(max, { error }))
}

function filePath(fallback: string) {
  return z.string().refine(
    (value) => value.trim().length > 0 && !value.includes('\0'),
    'укажите непустой корректный путь',
  ).default(fallback)
}

function wbOrigin(origin: string) {
  return z.literal([origin, `${origin}/`], { error: `допустим только ${origin}` })
    .transform(() => origin).default(origin)
}

const configSchema = z.object({
  WB_TOKEN: z.string({ error: tokenError }).regex(/^[!-~]+$/, tokenError),
  WB_WAREHOUSE_ID: z.literal(String(WB_WAREHOUSE_ID), { error: `укажите ${WB_WAREHOUSE_ID}` })
    .transform(() => WB_WAREHOUSE_ID),
  WB_CONTENT_API_URL: wbOrigin(WB_ORIGINS.content),
  WB_MARKETPLACE_API_URL: wbOrigin(WB_ORIGINS.marketplace),
  WB_COMMON_API_URL: wbOrigin(WB_ORIGINS.common),
  CSV_PATH: filePath('stocks.csv'),
  STATE_PATH: filePath(DEFAULT_STATE_PATH),
  LOG_PATH: filePath('.local/sync.jsonl'),
  DASHBOARD_PORT: wholeNumber(0, 65_535).default(8_080),
  POLL_INTERVAL_MS: wholeNumber(1, maxTimerMs).default(60_000),
  RUN_TIMEOUT_MS: wholeNumber(1, maxTimerMs).default(120_000),
  CSV_MAX_AGE_MS: wholeNumber(1).default(1_800_000),
  WB_MIN_INTERVAL_MS: wholeNumber(1_000, maxTimerMs).default(1_100),
  WB_REQUEST_TIMEOUT_MS: wholeNumber(1, maxTimerMs).default(10_000),
  WB_MAX_RETRIES: wholeNumber(0).default(3),
}).transform((env) => ({
  csvPath: resolve(env.CSV_PATH),
  statePath: resolve(env.STATE_PATH),
  logPath: resolve(env.LOG_PATH),
  dashboardPort: env.DASHBOARD_PORT,
  pollIntervalMs: env.POLL_INTERVAL_MS,
  runTimeoutMs: env.RUN_TIMEOUT_MS,
  csvMaxAgeMs: env.CSV_MAX_AGE_MS,
  wb: {
    token: env.WB_TOKEN,
    warehouseId: env.WB_WAREHOUSE_ID,
    contentApiUrl: env.WB_CONTENT_API_URL,
    marketplaceApiUrl: env.WB_MARKETPLACE_API_URL,
    commonApiUrl: env.WB_COMMON_API_URL,
    minIntervalMs: env.WB_MIN_INTERVAL_MS,
    requestTimeoutMs: env.WB_REQUEST_TIMEOUT_MS,
    maxRetries: env.WB_MAX_RETRIES,
  },
}))

export type Config = z.output<typeof configSchema>
type ConfigResult = { ok: true; config: Config } | { ok: false; errors: string[] }

function canonicalPath(path: string, links: Set<string>): string {
  try {
    return realpathSync.native(path)
  } catch (error) {
    const parent = dirname(path)
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT') || parent === path) throw error

    // Missing files still share a destination when their parent paths are aliases.
    const directory = canonicalPath(parent, links)
    const entry = join(directory, basename(path))
    if (!lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) return entry
    if (links.has(entry)) throw error
    links.add(entry)
    const target = readlinkSync(entry)
    return canonicalPath(isAbsolute(target) ? target : `${directory}${sep}${target}`, links)
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ConfigResult {
  const result = configSchema.safeParse(env)
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map((issue) => `${issue.path.join('.')} — ${issue.message}`),
    }
  }

  const { csvPath, statePath, logPath } = result.data
  try {
    const paths = [csvPath, statePath, logPath, `${logPath}.1`, `${logPath}.2`]
      .map((path) => canonicalPath(path, new Set()))
    const files = paths.flatMap((path) => {
      const info = statSync(path, { bigint: true, throwIfNoEntry: false })
      return info ? [`${info.dev}:${info.ino}`] : []
    })
    if (new Set(paths).size !== paths.length || new Set(files).size !== files.length) {
      return { ok: false, errors: ['CSV_PATH, STATE_PATH и LOG_PATH с файлами ротации должны задавать разные файлы'] }
    }
  } catch {
    return { ok: false, errors: ['Не удалось проверить пути CSV_PATH, STATE_PATH и LOG_PATH с файлами ротации'] }
  }

  return { ok: true, config: result.data }
}
