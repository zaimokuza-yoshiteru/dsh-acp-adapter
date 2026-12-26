import { HarnessError } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, type SessionEvent, type SessionMessageProjection } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { Buffer } from 'node:buffer'

const PAGE_BYTES = 8192
const PAGE_MESSAGES = 256
const EXCERPT_CONTEXT = 96
type Role = 'user' | 'assistant'
type Filter = { role?: Role | undefined; query?: string | undefined }
type HistoryRead = Filter & { cursor?: string | undefined }

export const handoffHistoryUnavailable = () =>
  new HarnessError('The source conversation is unavailable for this handoff.', 'ACP_HANDOFF_HISTORY_UNAVAILABLE')
const invalidCursor = () =>
  new HarnessError('Use nextCursor from the same history query.', 'ACP_HANDOFF_HISTORY_CURSOR')

function validRole(role: unknown): role is Role {
  return role === 'user' || role === 'assistant'
}

function validQuery(query: unknown): query is string {
  return typeof query === 'string' && query.length <= 256 && query.trim().length > 0
}

function pageStart({ cursor, role, query }: HistoryRead) {
  if ((role !== undefined && !validRole(role)) || (query !== undefined && !validQuery(query)))
    throw new HarnessError(
      'Use user or assistant as role and a nonblank query of up to 256 characters.',
      'ACP_HANDOFF_HISTORY_FILTER',
    )
  if (cursor === undefined) return { index: 0, offset: 0, role, query }
  if (typeof cursor !== 'string' || cursor.length > 2048) throw invalidCursor()
  const legacy = /^(0|[1-9]\d*):(0|[1-9]\d*)$/.exec(cursor)
  if (legacy) {
    const index = Number(legacy[1])
    const offset = Number(legacy[2])
    if (role || query || !Number.isSafeInteger(index) || !Number.isSafeInteger(offset)) throw invalidCursor()
    return { index, offset, role, query }
  }
  let parts: unknown
  try {
    parts = JSON.parse(cursor)
  } catch {
    throw invalidCursor()
  }
  if (!Array.isArray(parts) || parts.length !== 5 || parts[0] !== 1) throw invalidCursor()
  const [, index, offset, savedRole, savedQuery]: unknown[] = parts
  if (
    typeof index !== 'number' ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (savedRole !== null && !validRole(savedRole)) ||
    (savedQuery !== null && !validQuery(savedQuery)) ||
    (savedRole === null && savedQuery === null) ||
    (role !== undefined && role !== savedRole) ||
    (query !== undefined && query !== savedQuery)
  )
    throw invalidCursor()
  return { index, offset, role: savedRole ?? undefined, query: savedQuery ?? undefined }
}

function splitsPair(text: string, at: number): boolean {
  const before = text.charCodeAt(at - 1)
  const after = text.charCodeAt(at)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
}

/** The first literal match and its immediate context, with omissions visible to the reader. */
function excerpt(text: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(text)
  if (!match) return undefined
  let from = Math.max(0, match.index - EXCERPT_CONTEXT)
  let to = Math.min(text.length, match.index + match[0].length + EXCERPT_CONTEXT)
  if (splitsPair(text, from)) from--
  if (splitsPair(text, to)) to++
  return (from > 0 ? '…' : '') + text.slice(from, to) + (to < text.length ? '…' : '')
}

function historySurface(prefix: readonly SessionEvent[], projections: readonly SessionMessageProjection[]) {
  try {
    return foldSurface(prefix, projections)
  } catch {
    // Never fall back to unprojected text or relay private log details on a missing interpreter.
    throw handoffHistoryUnavailable()
  }
}

/** Resolve replacements and message projections at the authorized cut, never from the live surface. */
export function handoffHistoryPage(
  events: readonly SessionEvent[],
  throughSeq: number,
  read: HistoryRead = {},
  projections: readonly SessionMessageProjection[] = [],
) {
  if (!Number.isSafeInteger(throughSeq) || throughSeq < 0 || throughSeq >= events.length)
    throw handoffHistoryUnavailable()
  const start = pageStart(read)
  const cursorAt = (index: number, offset: number) =>
    start.role || start.query
      ? JSON.stringify([1, index, offset, start.role ?? null, start.query ?? null])
      : `${index}:${offset}`
  const prefix = events.slice(0, throughSeq + 1)
  const { nodes, projectedMessages } = historySurface(prefix, projections)
  if (start.index > nodes.length || (start.index === nodes.length && start.offset)) throw invalidCursor()
  const visible = new Set<number>()
  let pending: { turn: number; messages: number[] } | undefined
  for (const event of prefix) {
    if (event.type === 'turn/start') pending = { turn: event.data.turn, messages: [] }
    if (!pending) continue
    if (event.type === 'user/message' && event.data.source.kind === 'user') pending.messages.push(event.seq)
    if (event.type === 'assistant/message' && !event.data.interrupted && event.data.turn === pending.turn)
      pending.messages.push(event.seq)
    if (event.type === 'turn/end') {
      if (event.data.reason.kind === 'completed' && event.data.turn === pending.turn)
        for (const seq of pending.messages) visible.add(seq)
      pending = undefined
    }
  }
  const pattern = start.query && new RegExp(start.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')
  const messages: { role: Role; text: string }[] = []
  // Reserve the longest possible cursor and charge JSON escaping, message wrappers and separators.
  const envelope = { messages, nextCursor: cursorAt(nodes.length, Number.MAX_SAFE_INTEGER) }
  let remaining = PAGE_BYTES - Buffer.byteLength(JSON.stringify(envelope))
  for (let i = start.index; i < nodes.length; i++) {
    const event = prefix[nodes[i]!]!
    if (!visible.has(event.seq) || (event.type !== 'user/message' && event.type !== 'assistant/message')) continue
    const role = event.type === 'user/message' ? 'user' : 'assistant'
    if (start.role && role !== start.role) continue
    const message = deriveEventMessage(event, projectedMessages)
    if (message?.role !== role) continue
    const body = message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    const text = pattern ? excerpt(body, pattern) : body
    const offset = i === start.index ? start.offset : 0
    if (text === undefined || text.length === 0) continue
    if (offset > text.length || splitsPair(text, offset)) throw invalidCursor()
    if (offset === text.length) continue
    if (messages.length === PAGE_MESSAGES) return { messages, nextCursor: cursorAt(i, offset) }
    remaining -= Buffer.byteLength(JSON.stringify({ role, text: '' })) + (messages.length ? 1 : 0)
    let end = offset
    for (const character of text.slice(offset)) {
      const bytes = Buffer.byteLength(JSON.stringify(character)) - 2
      if (bytes > remaining) break
      remaining -= bytes
      end += character.length
    }
    if (end > offset) messages.push({ role, text: text.slice(offset, end) })
    if (end < text.length) return { messages, nextCursor: cursorAt(i, end) }
  }
  return { messages, nextCursor: null }
}
