import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { dashboardPage } from './dashboard-page.ts'
import { redact } from './journal.ts'
import type { SyncStatus } from './status.ts'

const inlineHashes = Object.fromEntries([...dashboardPage.matchAll(/<(style|script)>([\s\S]*?)<\/\1>/g)]
  .map(([, tag, contents]) => [tag, createHash('sha256').update(contents ?? '').digest('base64')]))
const csp = `default-src 'none'; script-src 'sha256-${inlineHashes['script']}'; style-src 'sha256-${inlineHashes['style']}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`

export async function listenDashboard(port: number, status: SyncStatus, token: string): Promise<Server> {
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const path = request.url?.split('?', 1)[0]
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' }).end()
    } else if (path === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp,
      }).end(dashboardPage)
    } else if (path === '/api/status') {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify(redact(status.snapshot(), token)))
    } else if (path === '/health') {
      const health = status.health()
      response.writeHead(health.ok ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify(health))
    } else {
      response.writeHead(404).end()
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return server
}
