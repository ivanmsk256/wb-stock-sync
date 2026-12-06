import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, mkdirSync, openSync, renameSync, writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import pino from 'pino'

const hidden = '[REDACTED]'
const sensitiveKey = /^(?:authorization|proxyauthorization|cookie|setcookie|xapikey|apikey|xauthtoken|wbtoken|accesstoken|refreshtoken|token|password|passwd|secret|clientsecret|privatekey|credentials)$/i
const cookieHeader = /["']?\b(?:set[-_ ]?)?cookie["']?[ \t]*[:=][^\r\n]*(?:(?:\r\n|[\r\n])[ \t]+[^\r\n]*)*/gi
const textCredential = /["']?\b(?:authorization|proxy[-_ ]?authorization|(?:wb|access|refresh)[-_ ]?token|token|(?:x[-_ ]?)?api[-_ ]?key|password|passwd|(?:client[-_ ]?)?secret|cookie|set-cookie)["']?\s*[:=]\s*("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|(?:Bearer\s+|Basic\s+)?[^\s,;"'}\]]+)/gi

function isSensitive(key: string): boolean {
  return sensitiveKey.test(key.replace(/[-_ ]/g, ''))
}

function addSecret(secrets: Set<string>, value: string): void {
  if (!value) return
  secrets.add(value)
  const bare = value.replace(/^(?:Bearer|Basic)\s+/i, '')
  if (bare) secrets.add(bare)
}

function collect(value: unknown, secrets: Set<string>, privateValue = false): void {
  if (typeof value === 'string') {
    if (privateValue) {
      addSecret(secrets, value)
    } else {
      for (const [, credential] of value.matchAll(textCredential)) {
        addSecret(secrets, credential?.replace(/^["']|["']$/g, '') ?? '')
      }
    }
  } else if (privateValue && typeof value === 'number') {
    addSecret(secrets, String(value))
  } else if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) collect(nested, secrets, privateValue || isSensitive(key))
  }
}

export function redact(value: unknown, token: string): unknown {
  const secrets = new Set(token ? [token] : [])
  collect(value, secrets)
  const needles = [...secrets].sort((a, b) => b.length - a.length)

  function scrub(text: string): string {
    text = text.replace(cookieHeader, hidden).replace(textCredential, hidden)
    for (const secret of needles) {
      text = text.replaceAll(secret, () => hidden)
      const escaped = JSON.stringify(secret).slice(1, -1)
      if (escaped !== secret) text = text.replaceAll(escaped, () => hidden)
    }
    return text
  }

  function clean(item: unknown): unknown {
    if (typeof item === 'string') return scrub(item)
    if (Array.isArray(item)) return item.map(clean)
    if (item === null || typeof item !== 'object') return item
    return Object.fromEntries(Object.entries(item).filter(([key]) => !isSensitive(key))
      .map(([key, member]) => [scrub(key), clean(member)]))
  }

  return clean(value)
}

const maxFileBytes = 5 * 1024 * 1024

class RollingDestination {
  readonly #path: string
  #fd: number | undefined
  #bytes = 0

  constructor(path: string) {
    this.#path = path
  }

  #open(): number {
    mkdirSync(dirname(this.#path), { recursive: true })
    const fd = openSync(this.#path,
      constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.nlink !== 1) throw new Error('LOG_PATH должен быть отдельным обычным файлом.')
      this.#bytes = info.size
      return fd
    } catch (error) {
      closeSync(fd)
      throw error
    }
  }

  #append(line: Buffer): void {
    this.#fd ??= this.#open()
    if (this.#bytes > 0 && this.#bytes + line.length > maxFileBytes) {
      this.close()
      try {
        renameSync(`${this.#path}.1`, `${this.#path}.2`)
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      }
      renameSync(this.#path, `${this.#path}.1`)
      this.#fd = this.#open()
    }
    writeFileSync(this.#fd, line)
    this.#bytes += line.length
  }

  write(line: string): void {
    const buffer = Buffer.from(line)
    if (buffer.length <= maxFileBytes) {
      this.#append(buffer)
      return
    }
    // Keep every byte of oversized events in ordered JSONL fragments within the same rotation limit.
    const { level, time, runId, stage, batch, event } = JSON.parse(line)
    const fragmentId = randomUUID()
    const size = 2 * 1024 * 1024
    for (let offset = 0; offset < buffer.length; offset += size) {
      const fragment = JSON.stringify({
        level, time, runId, stage, batch, event, fragmentId, part: offset / size + 1,
        parts: Math.ceil(buffer.length / size), encoding: 'base64', data: buffer.subarray(offset, offset + size).toString('base64'),
      })
      this.#append(Buffer.from(`${fragment}\n`))
    }
  }

  close(): void {
    if (this.#fd === undefined) return
    const fd = this.#fd
    this.#fd = undefined
    closeSync(fd)
  }
}

export function createJournal(path: string, token: string) {
  const destination = new RollingDestination(path)
  const logger = pino({ base: null, timestamp: pino.stdTimeFunctions.isoTime }, destination)
  let disabled = false
  function disable(): void {
    if (!disabled) console.error('Журнал недоступен. Проверьте LOG_PATH и место на диске.')
    disabled = true
  }
  return {
    record(level: 'info' | 'warn' | 'error', fields: object): void {
      if (disabled) return
      try {
        logger[level](redact(fields, token))
      } catch {
        disable()
      }
    },
    close(): void {
      try {
        destination.close()
      } catch {
        disable()
      }
    },
  }
}
