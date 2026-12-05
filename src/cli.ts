import { loadEnvFile } from 'node:process'
import { parseArgs } from 'node:util'
import { loadConfig } from './config.ts'

const help = `WB Stock Sync

Запуск   npm start -- [--once] [--dry-run] [--control]
--once       Один проход
--dry-run    План синхронизации
--control    Контрольный режим, только вместе с --once
-h, --help   Справка

На первом этапе запуск проверяет аргументы и конфигурацию.`

function fail(message: string): void {
  console.error(message)
  process.exitCode = 1
}

function main(): void {
  let values
  try {
    ({ values } = parseArgs({
      options: {
        once: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        control: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }))
  } catch {
    fail('Допустимые аргументы перечислены в справке. Запустите npm start -- --help.')
    return
  }

  if (values.help) {
    console.log(help)
    return
  }
  if (values.control && !values.once) {
    fail('Флаг --control требует --once.')
    return
  }

  try {
    loadEnvFile()
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      fail('Не удалось прочитать файл .env.')
      return
    }
  }

  const result = loadConfig()
  if (!result.ok) {
    fail(result.errors.join('\n'))
    return
  }

  const modes = [values.once ? 'один проход' : 'периодический запуск']
  if (values['dry-run']) modes.push('dry-run')
  if (values.control) modes.push('контрольный режим')
  console.log(`Конфигурация проверена (${modes.join(', ')}). Синхронизация пока не подключена.`)
}

main()
