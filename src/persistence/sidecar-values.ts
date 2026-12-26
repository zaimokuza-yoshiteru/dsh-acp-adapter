import { createHash } from 'node:crypto'
import { stableStringify } from '../contract/json-values.ts'
export { isPlainObject, stableStringify } from '../contract/json-values.ts'

/**
 * 行键安全边界（JSONL 时代是文件名边界，SQLite 时代保留为纵深防御与契约稳定）：
 * dsh SessionId 实为 ULID 风格安全串，但 sidecar 是持久化边界，不接受信任上游——
 * 白名单字符且排除 `.`/`..`，违例抛 TypeError。
 */
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/

export function isSafeSessionId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_SESSION_ID.test(id) && id !== '.' && id !== '..'
}

export function assertSafeSessionId(sessionId: string): void {
  if (!isSafeSessionId(sessionId)) {
    throw new TypeError(`dsh-acp sidecar: session id is not safe for storage: ${JSON.stringify(sessionId)}`)
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * canonical JSON 的 sha256 前 16 hex（binding 的 capabilityHash/configHash
 * 算法；与 recordId 的内容哈希同源，测试夹具用同一导出保证一致）。
 */
export function acpCanonicalHash16(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 16)
}
