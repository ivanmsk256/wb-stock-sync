import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const token = 'secret-for-cli-test'

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'wb-stock-sync-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function launch(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 5_000,
  })
  assert.ifError(result.error)
  assert.equal((result.stdout + result.stderr).includes(token), false, 'секрет попал в вывод CLI')
  return result
}

test('CLI показывает справку без конфигурации', (t) => {
  const result = launch(temporaryDirectory(t), ['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /--once.*--dry-run.*--control/)
  assert.equal(result.stderr, '')
})

test('CLI загружает .env, сохраняя приоритет переменных процесса', (t) => {
  const directory = temporaryDirectory(t)
  writeFileSync(join(directory, '.env'), `WB_TOKEN=${token}\nWB_WAREHOUSE_ID=358801\n`)

  const result = launch(directory, ['--once', '--dry-run', '--control'], { WB_WAREHOUSE_ID: '132428' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Конфигурация проверена.*один проход, dry-run, контрольный режим/)
  assert.equal(result.stderr, '')
})

test('CLI безопасно завершает запуск при ошибках аргументов и настроек', (t) => {
  const directory = temporaryDirectory(t)
  const contentUrlWithSecret = `https://${token}@content-api.essentq.ru`
  const cases = [
    { args: [`--once=${token}`], env: {}, diagnostic: /справке/ },
    { args: ['--control'], env: {}, diagnostic: /--control требует --once/ },
    { args: [], env: {}, diagnostic: /WB_TOKEN[^\n]*\nWB_WAREHOUSE_ID/ },
    {
      args: [],
      env: { WB_TOKEN: `Bearer ${token}`, WB_WAREHOUSE_ID: '132428' },
      diagnostic: /WB_TOKEN/,
    },
    {
      args: [],
      env: { WB_TOKEN: token, WB_WAREHOUSE_ID: '132428', WB_CONTENT_API_URL: contentUrlWithSecret },
      diagnostic: /WB_CONTENT_API_URL/,
    },
  ]

  for (const { args, env, diagnostic } of cases) {
    const result = launch(directory, args, env)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, diagnostic)
  }
})
