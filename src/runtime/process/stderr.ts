/**
 * stderr 环形缓冲与脱敏（自 acp-client.ts 切出）：行数与总字节双上限；
 * 写入缓冲前脱敏，不在缓冲中保留敏感原文。
 * @module @zaimokuza/dsh-acp-adapter/runtime/process/stderr
 */

export const DEFAULT_STDERR_MAX_LINES = 200
export const DEFAULT_STDERR_MAX_BYTES = 64 * 1024

/**
 * 默认 stderr 脱敏：滤常见 token 形状——JWT、GitHub 系令牌、`sk-` 系 API key、
 * Bearer 头、`api_key/token/secret/password=value` 形键值对。
 */
import { maskPrivateKeyBlocks, redactSecretText } from '../../domain/observability/redaction.ts'

export const defaultRedactStderrLine = redactSecretText

const PRIVATE_KEY_BEGIN = /-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY)-----/u
const PRIVATE_KEY_SCAN_CARRY = 96

/** Bounded streaming PEM scanner for frames that may be split, redrawn, or discarded. */
export class StderrPrivateKeyScanner {
  private carry = ''

  constructor(private endMarker: string | undefined) {}

  push(chunk: string): void {
    let input = this.carry + chunk
    this.carry = ''
    while (input.length > 0) {
      if (this.endMarker !== undefined) {
        const end = input.indexOf(this.endMarker)
        if (end < 0) {
          this.carry = input.slice(-Math.min(input.length, this.endMarker.length - 1))
          return
        }
        input = input.slice(end + this.endMarker.length)
        this.endMarker = undefined
        continue
      }

      const begin = PRIVATE_KEY_BEGIN.exec(input)
      if (begin === null) {
        this.carry = input.slice(-Math.min(input.length, PRIVATE_KEY_SCAN_CARRY))
        return
      }
      this.endMarker = `-----END ${begin[1]}-----`
      input = input.slice((begin.index ?? 0) + begin[0].length)
    }
  }

  clearCarry(): void {
    this.carry = ''
  }

  get openEndMarker(): string | undefined {
    return this.endMarker
  }
}

/** stderr 环形缓冲：行数与总字节双上限；敏感内容不会进入缓冲。 */
export class StderrRing {
  private lines: string[] = []
  private bytes = 0
  private activePrivateKeyEndMarker: string | undefined

  constructor(
    private readonly maxLines: number,
    private readonly maxBytes: number,
    private readonly redact: (line: string) => string,
  ) {}

  push(rawLine: string): void {
    // Keep complete, bounded PEM blocks together so the shared redactor can
    // preserve surrounding diagnostic text. Larger inputs are handled per line.
    if (Buffer.byteLength(rawLine, 'utf8') < this.maxBytes) {
      this.pushBounded(rawLine)
      return
    }
    const inputLines = rawLine.split(/\r?\n/u)
    if (rawLine.endsWith('\n')) inputLines.pop()
    for (const inputLine of inputLines) this.pushRawLine(inputLine)
  }

  /** Current PEM state, for preserving it while an oversized line is discarded. */
  get privateKeyEndMarker(): string | undefined {
    return this.activePrivateKeyEndMarker
  }

  setPrivateKeyEndMarker(endMarker: string | undefined): void {
    this.activePrivateKeyEndMarker = endMarker
  }

  /** Store a safe marker instead of an overlong line and continue PEM protection. */
  pushTruncatedLine(endMarker: string | undefined): void {
    this.activePrivateKeyEndMarker = endMarker
    this.store('<stderr line truncated>')
  }

  private pushRawLine(rawLine: string): void {
    const lineBudget = Math.max(0, this.maxBytes - 1)
    if (Buffer.byteLength(rawLine, 'utf8') > lineBudget) {
      const scanner = new StderrPrivateKeyScanner(this.activePrivateKeyEndMarker)
      scanner.push(rawLine)
      this.pushTruncatedLine(scanner.openEndMarker)
      return
    }
    this.pushBounded(rawLine)
  }

  /** Whole-text redactors can mask the BEGIN line itself. Track the raw boundary
   * first so the next push still knows whether it starts inside a private block. */
  private pushBounded(input: string): void {
    const marker = this.activePrivateKeyEndMarker
    if (marker !== undefined) {
      const end = input.indexOf(marker)
      if (end < 0) return
      input = input.slice(end + marker.length)
      this.activePrivateKeyEndMarker = undefined
      if (!input) return
    }
    if (input.includes('-----BEGIN ')) {
      const scanner = new StderrPrivateKeyScanner(undefined)
      scanner.push(input)
      this.activePrivateKeyEndMarker = scanner.openEndMarker
      input = maskPrivateKeyBlocks(input)
    }
    const lines = this.redact(input).split(/\r?\n/u)
    if (input.endsWith('\n')) lines.pop()
    for (const line of lines) this.store(line)
  }

  private store(line: string): void {
    // Never keep the tail of an over-long line: truncation can remove a secret's
    // key prefix and make the remaining value look harmless.
    const lineBudget = Math.max(0, this.maxBytes - 1)
    if (Buffer.byteLength(line, 'utf8') > lineBudget) line = '<stderr line truncated>'
    this.lines.push(line)
    this.bytes += Buffer.byteLength(line, 'utf8') + 1
    while (this.lines.length > this.maxLines || this.bytes > this.maxBytes) {
      const dropped = this.lines.shift()
      if (dropped === undefined) break
      this.bytes -= Buffer.byteLength(dropped, 'utf8') + 1
    }
  }

  snapshot(): string[] {
    return [...this.lines]
  }
}
