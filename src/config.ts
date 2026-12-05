import { resolve } from 'node:path'
import { z } from 'zod'

const warehouseId = 132428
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
  WB_WAREHOUSE_ID: z.literal(String(warehouseId), { error: `укажите ${warehouseId}` })
    .transform(() => warehouseId),
  WB_CONTENT_API_URL: wbOrigin('https://content-api.essentq.ru'),
  WB_MARKETPLACE_API_URL: wbOrigin('https://marketplace-api.essentq.ru'),
  WB_COMMON_API_URL: wbOrigin('https://common-api.essentq.ru'),
  CSV_PATH: filePath('stocks.csv'),
  STATE_PATH: filePath('.local/progress.json'),
  LOG_PATH: filePath('.local/sync.jsonl'),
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ConfigResult {
  const result = configSchema.safeParse(env)
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map((issue) => `${issue.path.join('.')} — ${issue.message}`),
    }
  }

  const { csvPath, statePath, logPath } = result.data
  if (new Set([csvPath, statePath, logPath]).size !== 3) {
    return { ok: false, errors: ['CSV_PATH, STATE_PATH и LOG_PATH должны задавать разные пути'] }
  }

  return { ok: true, config: result.data }
}
