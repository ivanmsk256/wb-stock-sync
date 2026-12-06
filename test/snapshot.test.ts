import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, open, rename, rm, unlink, utimes, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { checkSnapshotCurrent, readCsvSnapshot } from '../src/snapshot.ts'

const options = { maxAgeMs: 30 * 60 * 1_000 }
const csv = '\uFEFFбаркод;остаток\r\n001;0\r\n'

async function temporaryCsv(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'wb-snapshot-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return join(directory, 'stocks.csv')
}

test('снимок блокируется, если файл отсутствует, пуст, содержит только заголовок или устарел', async (t) => {
  const path = await temporaryCsv(t)
  assert.deepEqual(await readCsvSnapshot(path, options), { ok: false, reason: 'missing' })

  const cases = [
    { contents: '', ageMs: 0, reason: 'empty' },
    { contents: 'баркод;остаток\n\n', ageMs: 0, reason: 'empty' },
    { contents: csv, ageMs: options.maxAgeMs + 60_000, reason: 'stale' },
  ]
  for (const { contents, ageMs, reason } of cases) {
    await writeFile(path, contents)
    const mtime = new Date(Date.now() - ageMs)
    await utimes(path, mtime, mtime)
    const result = await readCsvSnapshot(path, options)
    assert.ok(!result.ok)
    assert.equal(result.reason, reason)
  }
})

test('снимок хеширует исходные байты, а проверка допуска обнаруживает возраст, изменение и исчезновение', async (t) => {
  const path = await temporaryCsv(t)
  await writeFile(path, csv)
  const result = await readCsvSnapshot(path, options)
  assert.ok(result.ok)
  const { snapshot } = result
  assert.equal(snapshot.sha256, createHash('sha256').update(csv).digest('hex'))
  assert.equal(snapshot.csv.byBarcode.get('001')?.[0]?.amount, 0)
  assert.deepEqual(await checkSnapshotCurrent(snapshot, options), { ok: true })

  const mockNow = t.mock.method(Date, 'now', () => Math.ceil(snapshot.mtimeMs) + options.maxAgeMs + 1)
  const stale = await checkSnapshotCurrent(snapshot, options)
  mockNow.mock.restore()
  assert.ok(!stale.ok)
  assert.equal(stale.reason, 'stale')

  const newTime = new Date(snapshot.mtimeMs - 10_000)
  await utimes(path, newTime, newTime)
  const changed = await checkSnapshotCurrent(snapshot, options)
  assert.ok(!changed.ok)
  assert.equal(changed.reason, 'changed')

  await unlink(path)
  assert.deepEqual(await checkSnapshotCurrent(snapshot, options), { ok: false, reason: 'missing' })
})

test('снимок отклоняет файл, заменённый во время чтения при тех же размере и mtime', async (t) => {
  const path = await temporaryCsv(t)
  const replacement = join(dirname(path), 'replacement.csv')
  await writeFile(path, csv)
  await writeFile(replacement, csv.replace('001', '002'))
  const timestamp = new Date(Math.floor(Date.now() / 1000) * 1000)
  await utimes(path, timestamp, timestamp)
  await utimes(replacement, timestamp, timestamp)

  const probe = await open(path, 'r')
  const prototype: Pick<FileHandle, 'readFile'> = Object.getPrototypeOf(probe)
  const readFile: (this: FileHandle) => Promise<Buffer> = prototype.readFile
  await probe.close()
  t.mock.method(prototype, 'readFile', async function (this: FileHandle) {
    await rename(replacement, path)
    return readFile.call(this)
  })

  const result = await readCsvSnapshot(path, options)
  assert.ok(!result.ok)
  assert.equal(result.reason, 'changed')
})
