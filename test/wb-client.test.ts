import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { loadConfig, type Config } from '../src/config.ts'
import { WB_STOCK_BATCH_LIMIT, WbClient, type WbReadContext } from '../src/wb/client.ts'

const fakeToken = 'test-wb-client-token'
const catalogPath = '/content/v2/get/cards/list'
const warehousePath = '/api/v3/warehouses'
const stocksPath = '/api/v3/stocks/132428'
const contentOrigin = 'https://content-api.essentq.ru'
const marketplaceOrigin = 'https://marketplace-api.essentq.ru'

function wbConfig(): Config['wb'] {
  const result = loadConfig({ WB_TOKEN: fakeToken, WB_WAREHOUSE_ID: '132428' })
  assert.ok(result.ok)
  return result.config.wb
}

interface FakeRequest {
  readonly path: string
  readonly origin: string
  readonly start: number
  readonly method: string
  readonly body: unknown
  readonly hasToken: boolean
  readonly contentType: string | null
  readonly redirect: RequestRedirect
}

function fakeWb(
  respond: (request: FakeRequest) => Response | Promise<Response>,
  overrides: Partial<Config['wb']> = {},
) {
  let now = 0
  const requests: FakeRequest[] = []
  const client = new WbClient({ ...wbConfig(), ...overrides }, {
    clock: {
      now: () => now,
      sleep: async (ms, signal) => {
        signal.throwIfAborted()
        now += ms
      },
    },
    fetch: async (input, init) => {
      const start = now
      const request = new Request(input, init)
      const { origin, pathname } = new URL(request.url)
      const call: FakeRequest = {
        path: pathname, origin, start, method: request.method,
        body: request.body ? await request.json() : null,
        hasToken: request.headers.get('authorization') === fakeToken,
        contentType: request.headers.get('content-type'), redirect: request.redirect,
      }
      requests.push(call)
      return respond(call)
    },
  })

  function run(budgetMs = 60_000): WbReadContext {
    return { deadlineAtMs: now + budgetMs }
  }

  return { client, requests, run }
}

function page(firstId: number, count: number) {
  const cards = Array.from({ length: count }, (_, index) => {
    const nmID = firstId + index
    return {
      nmID, vendorCode: `test-${nmID}`,
      sizes: [{
        chrtID: nmID + 10_000,
        skus: nmID === 1 ? ['0001', '0001', 'shared'] : nmID === 2 ? ['shared'] : [String(nmID)],
      }],
    }
  })
  return { cards, cursor: { total: count, updatedAt: '2026-12-05T10:00:00.123456Z', nmID: firstId + count - 1 } }
}

test('клиент проверяет склад и собирает каталог до пустой страницы после полной', async () => {
  const full = page(1, 100)
  const { client, requests, run } = fakeWb((request) => {
    if (request.path === warehousePath) return Response.json([{ id: 358801 }, { id: 132428 }])
    return Response.json(request.start === 1_100 ? full : { cards: [], cursor: { total: 0 } })
  })
  const context = run()
  await client.verifyWarehouse(context)
  const catalog = await client.readCatalog(context)

  const firstVariant = catalog.get('0001')?.[0]
  assert.deepEqual(firstVariant, { chrtId: 10001, vendorCode: 'test-1', barcodes: ['0001', 'shared'] })
  assert.deepEqual(catalog.get('shared')?.map(({ chrtId }) => chrtId), [10001, 10002])
  assert.equal(catalog.get('100')?.[0]?.chrtId, 10100)
  assert.deepEqual(requests.map(({ origin, path, method, start }) => [origin, path, method, start]), [
    [marketplaceOrigin, warehousePath, 'GET', 0],
    [contentOrigin, catalogPath, 'POST', 1_100],
    [contentOrigin, catalogPath, 'POST', 2_200],
  ])
  assert.ok(requests.every(({ hasToken, redirect }) => hasToken && redirect === 'manual'))
  assert.equal(requests[0]?.contentType, null)
  assert.equal(requests[1]?.contentType, 'application/json')
  assert.deepEqual(requests[1]?.body, {
    settings: { sort: { ascending: true }, cursor: { limit: 100 }, filter: { withPhoto: -1 } },
  })
  assert.deepEqual(requests[2]?.body, {
    settings: {
      sort: { ascending: true }, cursor: { limit: 100, updatedAt: full.cursor.updatedAt, nmID: 100 },
      filter: { withPhoto: -1 },
    },
  })
})

test('склад должен быть учебным и присутствовать в ответе Marketplace', async () => {
  const badHost = { ...wbConfig(), marketplaceApiUrl: 'https://invalid.example' }
  assert.throws(() => new WbClient(badHost), { code: 'invalid_config' })
  const badWarehouse = Object.assign(wbConfig(), { warehouseId: 358801 })
  assert.throws(() => new WbClient(badWarehouse), { code: 'invalid_config' })
  const { client, run } = fakeWb(() => Response.json([{ id: 358801 }]))
  await assert.rejects(client.verifyWarehouse(run()), { code: 'warehouse_missing' })
})

test('при повторе курсора или оборванном обходе клиент отклоняет весь каталог', async () => {
  const first = page(1, 100)
  const cases = [
    { second: Response.json({ ...page(101, 100), cursor: first.cursor }), code: 'catalog_cursor_repeated', calls: 2 },
    { second: Response.json({ ...page(101, 1), cursor: { total: 0 } }), code: 'invalid_response', calls: 2 },
    { second: new Response('unavailable', { status: 503 }), code: 'http', calls: 2 },
    { second: Response.json(page(101, 1)), code: 'deadline', calls: 1 },
  ]

  for (const { second, code, calls } of cases) {
    const { client, requests, run } = fakeWb(({ start }) => start === 0 ? Response.json(first) : second, { maxRetries: 0 })
    await assert.rejects(client.readCatalog(run(code === 'deadline' ? 1_000 : 60_000)), { code })
    assert.equal(requests.length, calls)
  }
})

test('пакет объединяет одинаковые остатки и различает неизвестный факт и ошибку чтения', async () => {
  const { client, requests, run } = fakeWb(({ start }) => {
    if (start === 1_100) return Response.json({ stocks: null })
    if (start > 0) return Response.json({ stocks: [] })
    return Response.json({ stocks: [
      { chrtId: 10, amount: 0 }, { chrtId: 10, amount: 0 },
      { chrtId: 20, amount: 15 }, { chrtId: 20, amount: 30 }, { chrtId: 20, amount: 15 },
      { chrtId: 30, amount: 7 }, { chrtId: 30 },
      { chrtId: 35, amount: '5' }, { chrtId: 36, amount: -1 },
      { chrtId: 37, amount: 1.5 }, { chrtId: 38, amount: Number.MAX_SAFE_INTEGER + 1 },
      { chrtId: 99, amount: 5 }, { chrtId: '40', amount: 1 }, null,
    ] })
  })
  const ids = [10, 20, 30, 35, 36, 37, 38, 40]
  const facts = await client.readStockBatch([...ids, 10], run())
  assert.deepEqual(requests[0]?.body, { chrtIds: ids })
  assert.deepEqual([requests[0]?.origin, requests[0]?.path, requests[0]?.method], [
    marketplaceOrigin, stocksPath, 'POST',
  ])
  assert.deepEqual([...facts], [
    [10, { kind: 'known', amount: 0 }],
    [20, { kind: 'unknown', reason: 'conflicting_amounts', amounts: [15, 30] }],
    ...[30, 35, 36, 37, 38].map((id) => [id, { kind: 'unknown', reason: 'invalid_amount' }]),
    [40, { kind: 'unknown', reason: 'missing' }],
  ])
  await assert.rejects(client.readStockBatch(ids, run()), { code: 'invalid_response' })
  await assert.rejects(client.readStockBatch([0], run()), { code: 'invalid_batch' })
  const full = Array.from({ length: WB_STOCK_BATCH_LIMIT }, (_, n) => n + 1)
  await assert.rejects(client.readStockBatch([...full, WB_STOCK_BATCH_LIMIT + 1], run()), {
    code: 'invalid_batch',
  })
  assert.equal((await client.readStockBatch(full, run())).size, WB_STOCK_BATCH_LIMIT)
  assert.deepEqual(requests[2]?.body, { chrtIds: full })
  assert.equal(requests.length, 3)
})

test('общая пауза работает между хостами и учитывает Remaining, Retry и Reset', async () => {
  const { client, requests, run } = fakeWb(({ start }) => {
    if (start === 0) {
      return Response.json([{ id: 132428 }], {
        headers: { 'X-Ratelimit-Remaining': '0', 'X-Ratelimit-Reset': '2' },
      })
    }
    if (start === 2_000) {
      return new Response(null, { status: 429, headers: { 'X-Ratelimit-Retry': '3', 'X-Ratelimit-Reset': '20' } })
    }
    if (start === 5_000) {
      return new Response(null, { status: 429, headers: { 'X-Ratelimit-Retry': 'invalid', 'X-Ratelimit-Reset': '2.5' } })
    }
    if (start === 7_500) return Response.json(page(1, 1))
    return Response.json({ stocks: [] })
  })

  await client.verifyWarehouse(run())
  await client.readCatalog(run())
  await client.readStockBatch([1], run())
  assert.deepEqual(requests.map(({ start }) => start), [0, 2_000, 5_000, 7_500, 8_600])
})

test('пауза после 429 сохраняется при исчерпании попыток и учитывается в сроке следующего прохода', async () => {
  const { client, requests, run } = fakeWb(({ start }) => start === 0
    ? new Response(null, { status: 429, headers: { 'X-Ratelimit-Retry': '4' } })
    : Response.json([{ id: 132428 }]), { maxRetries: 0 })
  await assert.rejects(client.verifyWarehouse(run()), { code: 'http', details: { endpoint: 'warehouses', status: 429, attempts: 1 } })
  await assert.rejects(client.verifyWarehouse(run(3_000)), { code: 'deadline' })
  await client.verifyWarehouse(run())
  assert.deepEqual(requests.map(({ start }) => start), [0, 4_000])
})

test('чтение увеличивает задержку после сети, 5xx и 429 без заголовков, затем прекращает повторы', async () => {
  const { client, requests, run } = fakeWb(({ start }) => {
    if (start === 0) throw new TypeError(fakeToken)
    return new Response(fakeToken, { status: start === 3_100 ? 429 : 503 })
  })
  await assert.rejects(client.readStockBatch([1], run()), {
    code: 'http', details: { endpoint: 'stocks', status: 503, attempts: 4 },
  })
  assert.deepEqual(requests.map(({ start }) => start), [0, 1_100, 3_100, 7_100])
})

test('401 и 403 завершают чтение сразу и не раскрывают тело ответа', async () => {
  for (const status of [401, 403]) {
    const { client, requests, run } = fakeWb(() => new Response(fakeToken, { status }))
    await assert.rejects(client.verifyWarehouse(run()), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.doesNotMatch(error.message, new RegExp(fakeToken))
      assert.deepEqual(Object.assign({}, error), {
        name: 'WbError', code: 'access_denied', details: { endpoint: 'warehouses', status, attempts: 1 },
      })
      return true
    })
    assert.equal(requests.length, 1)
  }
})

test('одновременно отправляется один запрос, а отменённый запрос покидает очередь', async () => {
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const { client, requests, run } = fakeWb(async ({ path }) => {
    if (path === warehousePath) {
      started.resolve()
      await finish.promise
      return Response.json([{ id: 132428 }])
    }
    return Response.json({ stocks: [] })
  })
  const first = client.verifyWarehouse(run())
  await started.promise
  try {
    const abort = new AbortController()
    const cancelled = client.readStockBatch([1], { ...run(), signal: abort.signal })
    abort.abort()
    await assert.rejects(cancelled, { code: 'cancelled' })
    assert.equal(requests.length, 1)
  } finally {
    finish.resolve()
    await first
  }
  await client.readStockBatch([2], run())
  assert.deepEqual(requests.map(({ start }) => start), [0, 1_100])
})

test('нативный fetch ограничивает время чтения тела и не следует редиректу', { timeout: 5_000 }, async (t) => {
  const paths: (string | undefined)[] = []
  const server = createServer((request, response) => {
    paths.push(request.url)
    if (request.url === warehousePath) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.write('[')
      return
    }
    if (request.url === stocksPath) response.writeHead(302, { Location: '/redirect-target' })
    response.end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const loopback = `http://127.0.0.1:${address.port}`
  let now = 0
  const client = new WbClient({ ...wbConfig(), maxRetries: 0, requestTimeoutMs: 300 }, {
    clock: { now: () => now, sleep: async (ms) => { now += ms } },
    fetch: (input, init) => fetch(new URL(new URL(String(input)).pathname, loopback), init),
  })
  const context = { deadlineAtMs: 10_000 }
  await assert.rejects(client.verifyWarehouse(context), { code: 'timeout' })
  await assert.rejects(client.readStockBatch([1], context), {
    code: 'http', details: { endpoint: 'stocks', status: 302, attempts: 1 },
  })
  assert.deepEqual(paths, [warehousePath, stocksPath])
})
