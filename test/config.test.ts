import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { test } from 'node:test'
import { loadConfig } from '../src/config.ts'

const requiredEnv = { WB_TOKEN: 'test-token', WB_WAREHOUSE_ID: '132428' }

test('настройки по умолчанию совпадают с шаблоном окружения', () => {
  const result = loadConfig(requiredEnv)
  assert.ok(result.ok)
  assert.deepEqual(result.config, {
    csvPath: resolve('stocks.csv'),
    statePath: resolve('.local/progress.json'),
    logPath: resolve('.local/sync.jsonl'),
    dashboardPort: 8080,
    pollIntervalMs: 60_000,
    runTimeoutMs: 120_000,
    csvMaxAgeMs: 1_800_000,
    wb: {
      token: 'test-token',
      warehouseId: 132428,
      contentApiUrl: 'https://content-api.essentq.ru',
      marketplaceApiUrl: 'https://marketplace-api.essentq.ru',
      commonApiUrl: 'https://common-api.essentq.ru',
      minIntervalMs: 1_100,
      requestTimeoutMs: 10_000,
      maxRetries: 3,
    },
  })

  const example = parseEnv(readFileSync(new URL('../.env.example', import.meta.url), 'utf8'))
  assert.equal(example['WB_TOKEN'], '')
  assert.deepEqual(loadConfig({ ...example, WB_TOKEN: requiredEnv.WB_TOKEN }), result)
})

test('конфигурация принимает другие пути, настройки времени и ноль повторов', () => {
  const result = loadConfig({
    ...requiredEnv,
    CSV_PATH: './выгрузка/остатки.csv',
    STATE_PATH: './контроль/state.json',
    LOG_PATH: './контроль/sync.jsonl',
    POLL_INTERVAL_MS: '30000',
    WB_MIN_INTERVAL_MS: '1000',
    WB_MAX_RETRIES: '0',
    WB_CONTENT_API_URL: 'https://content-api.essentq.ru/',
  })
  assert.ok(result.ok)
  assert.equal(result.config.csvPath, resolve('выгрузка/остатки.csv'))
  assert.equal(result.config.statePath, resolve('контроль/state.json'))
  assert.equal(result.config.logPath, resolve('контроль/sync.jsonl'))
  assert.equal(result.config.pollIntervalMs, 30_000)
  assert.equal(result.config.wb.minIntervalMs, 1_000)
  assert.equal(result.config.wb.maxRetries, 0)
  assert.equal(result.config.wb.contentApiUrl, 'https://content-api.essentq.ru')
})

test('ошибка конфигурации указывает поле, которое нужно исправить', () => {
  const cases = [
    ['WB_TOKEN', undefined],
    ['WB_TOKEN', ''],
    ['WB_TOKEN', 'Bearer test-token'],
    ['WB_WAREHOUSE_ID', undefined],
    ['WB_WAREHOUSE_ID', '358801'],
    ['WB_CONTENT_API_URL', 'http://content-api.essentq.ru'],
    ['WB_MARKETPLACE_API_URL', 'https://content-api.essentq.ru'],
    ['WB_COMMON_API_URL', 'https://common-api.essentq.ru/ping'],
    ['CSV_PATH', ' '],
    ['LOG_PATH', 'tmp\0/sync.jsonl'],
    ['POLL_INTERVAL_MS', '2147483648'],
    ['RUN_TIMEOUT_MS', '0'],
    ['CSV_MAX_AGE_MS', '1e6'],
    ['WB_MIN_INTERVAL_MS', '999'],
    ['WB_REQUEST_TIMEOUT_MS', '1.5'],
    ['WB_MAX_RETRIES', '-1'],
  ] as const

  for (const [field, value] of cases) {
    const result = loadConfig({ ...requiredEnv, [field]: value })
    assert.ok(!result.ok, field)
    assert.equal(result.errors.length, 1, field)
    assert.ok(result.errors[0]?.startsWith(`${field} — `), field)
  }
})

test('пути ввода и вывода должны быть разными после нормализации', () => {
  const result = loadConfig({ ...requiredEnv, STATE_PATH: './exchange/../stocks.csv' })
  assert.ok(!result.ok)
  assert.match(result.errors.join('\n'), /CSV_PATH.*STATE_PATH.*LOG_PATH/)
})
