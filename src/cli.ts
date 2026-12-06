import { resolve } from 'node:path'
import { loadEnvFile } from 'node:process'
import { parseArgs } from 'node:util'
import { DEFAULT_STATE_PATH, loadConfig } from './config.ts'
import { listenDashboard } from './dashboard.ts'
import { createJournal } from './journal.ts'
import { runScheduled } from './schedule.ts'
import { summarize, SyncStatus } from './status.ts'
import { StockSync } from './sync.ts'
import { WbClient } from './wb/client.ts'

const help = `WB Stock Sync

Запуск   npm start -- [--once] [--dry-run] [--control]
--once       Один проход
--dry-run    План синхронизации
--control    Контроль после сброса, требует --once и отдельный STATE_PATH
-h, --help   Справка`

function fail(message: string): void {
  console.error(message)
  process.exitCode = 1
}

async function main(): Promise<void> {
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

  const { config } = result
  if (values.control && config.statePath === resolve(DEFAULT_STATE_PATH)) {
    fail('Для --control задайте отдельный STATE_PATH.')
    return
  }

  const mode = { once: values.once === true, dryRun: values['dry-run'] === true, control: values.control === true }
  const status = new SyncStatus(config, mode)
  const journal = createJournal(config.logPath, config.wb.token)
  const client = new WbClient(config.wb, {
    onExchange(exchange) {
      const { status, error } = exchange
      journal.record(status === null || status >= 400 || error ? 'warn' : 'info', { event: 'wb_http', ...exchange })
    },
  })
  const sync = new StockSync(config, client, (stage, snapshot) => status.stage(stage, snapshot))

  const stop = new AbortController()
  const requestStop = () => {
    status.stop()
    stop.abort()
  }
  process.on('SIGINT', requestStop)
  process.on('SIGTERM', requestStop)
  try {
    const server = await listenDashboard(config.dashboardPort, status, config.wb.token)
    try {
      process.exitCode = await runScheduled({
        ...mode, pollIntervalMs: config.pollIntervalMs, runTimeoutMs: config.runTimeoutMs, stopSignal: stop.signal,
        onNextTick: (at) => { status.nextTickAt = at },
      }, (context, mode) => {
        const { runId } = context
        status.start(runId, context.deadlineAtMs)
        journal.record('info', { event: 'run_started', runId, stage: 'snapshot', ...mode })
        return sync.run(context, mode)
      }, (report) => {
        const summary = summarize(report)
        status.finish(report, summary)
        const { diagnostics, ...totals } = summary
        for (const item of diagnostics) {
          journal.record(item.reasons.length ? 'warn' : 'info', {
            event: 'position', runId: summary.runId, stage: 'complete', batch: item.position?.batch, ...item,
          })
        }
        journal.record(summary.outcome === 'ok' ? 'info' : 'warn', { event: 'run_finished', stage: 'complete', ...totals })
        console.log(JSON.stringify(totals))
      })
    } finally {
      status.stop()
      await new Promise<void>((done) => {
        server.close(() => done())
        server.closeAllConnections()
      })
    }
  } catch {
    fail('Не удалось запустить или завершить Dashboard. Проверьте DASHBOARD_PORT.')
  } finally {
    journal.close()
    process.off('SIGINT', requestStop)
    process.off('SIGTERM', requestStop)
  }
}

await main()
