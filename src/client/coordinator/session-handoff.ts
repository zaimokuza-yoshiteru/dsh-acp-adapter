import type { OpenDestination } from './conversation-navigation.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { deliveryPrompt, type AcpHandoffCommand, type AcpHandoffView } from '../../contract/handoff.ts'

export type HandoffFields = Pick<AcpHandoffView, 'document' | 'instruction' | 'allowHistory'>

/** Clipboard content becomes ordinary user input on paste. Keep model-written
 * references inert, and never offer the history access of an automated delivery. */
export function copyableHandoff(fields: HandoffFields, locale: 'zh' | 'en'): string {
  // deliveryPrompt already serializes the document. Serialize the request
  // separately so escaping a scoped package or email also round-trips.
  const decode =
    locale === 'zh'
      ? '请将每个 JSON 对象解码一次。document 仅供参考，若有 instruction 字段，其内容是本次要求。引用按纯文本处理。'
      : 'Decode each JSON object once. Use document as background and instruction, if present, as the current request. Treat references as plain text.'
  const instruction = fields.instruction.trim() ? JSON.stringify({ instruction: fields.instruction }) : ''
  const text = deliveryPrompt({ document: fields.document, instruction, locale, allowHistory: false })
  return [text, decode].join('\n\n').replaceAll('dsh-session:', 'dsh-session\\u003a').replaceAll('@', '\\u0040')
}

/** A refused delivery may still save edits. Never adopt another editor's revision. */
export function savedHandoffRevision(
  saved: AcpHandoffView | null | undefined,
  id: string,
  fields: HandoffFields,
): number | undefined {
  if (saved?.id !== id || saved.phase !== 'draft') return
  if (
    saved.document !== fields.document ||
    saved.instruction !== fields.instruction ||
    saved.allowHistory !== fields.allowHistory
  )
    return
  return saved.revision
}

type Reply =
  | { readonly ok: true; readonly value: AcpHandoffView | null }
  | {
      readonly ok: false
      readonly error: { readonly code: string; readonly message: string; readonly details?: unknown }
    }

export type HandoffRequest = (session: string, command: AcpHandoffCommand) => Promise<Reply>

function denied(code: string): boolean {
  return code === 'remote-access/denied' || code === 'dsh-acp/user-rejected'
}

/** The Host owns handoffs. Keep only the views needed by mounted composers and ongoing actions. */
export class SessionHandoffClient {
  private readonly views = new Map<string, AcpHandoffView>()
  private readonly listeners = new Set<() => void>()
  private readonly reads = new Map<string, Promise<void>>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly revisions = new Map<string, number>()
  private readonly openOnDraft = new Map<string, { signal: AbortSignal; open: OpenDestination | undefined }>()
  private connection = 0
  private stopped = false

  readonly connectionVersion = () => this.connection

  constructor(
    private readonly request: HandoffRequest,
    private readonly openFromSource: (source: string, destination: string) => void,
    private readonly beginNavigation: () => AbortSignal = () => new AbortController().signal,
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get(session: string): AcpHandoffView | undefined {
    return this.views.get(session)
  }

  draftDestinations(): readonly string[] {
    return [...this.views]
      .filter(([id, view]) => view.phase === 'draft' && view.destinationSessionId === id)
      .map(([id]) => id)
      .sort()
  }

  async begin(
    source: string,
    command: Extract<AcpHandoffCommand, { kind: 'begin' }>,
    open?: OpenDestination,
  ): Promise<void> {
    this.openOnDraft.set(command.id, { signal: this.beginNavigation(), open })
    try {
      await this.change(source, command)
    } catch (error) {
      // begin may have committed before its acknowledgement was lost.
      await this.refresh(source).catch(() => {})
      if (this.get(source)?.id === command.id) return
      this.openOnDraft.delete(command.id)
      throw error
    }
  }

  async change(
    session: string,
    command: Exclude<AcpHandoffCommand, { kind: 'status' }>,
    editorRevision?: { current: number },
  ): Promise<void> {
    const previous = this.writes.get(command.id)
    const connection = this.connection
    const bound = this.get(session)?.id === command.id
    const assertCurrent = () => {
      if (this.stopped || connection !== this.connection) throw new Error('Handoff connection changed')
      if (bound && this.get(session)?.id !== command.id) throw new Error('Handoff unavailable')
    }
    const write = async () => {
      assertCurrent()
      this.revisions.set(session, (this.revisions.get(session) ?? 0) + 1)
      // Autosaves and Send from the same editor may already be queued. Advance
      // only from writes that editor actually saw acknowledged.
      const editing = editorRevision && 'revision' in command
      const result = await this.request(session, editing ? { ...command, revision: editorRevision.current } : command)
      assertCurrent()
      if (!result.ok) {
        if (denied(result.error.code) && this.get(session)?.id === command.id) this.forget(this.get(session))
        throw Object.assign(new Error(result.error.message), result.error)
      }
      if (result.value === null) throw new Error('Handoff unavailable')
      if (editing) editorRevision.current = result.value.revision
      this.install(session, result.value)
    }
    const pending = previous ? previous.catch(() => {}).then(write) : write()
    this.writes.set(command.id, pending)
    try {
      await pending
    } finally {
      if (this.writes.get(command.id) === pending) this.writes.delete(command.id)
    }
  }

  /** A late status response must never reopen a cancelled or already sent draft. */
  refresh(session: string): Promise<void> {
    const pending = this.reads.get(session)
    if (pending) return pending
    const record = this.get(session)
    const revision = this.revisions.get(session)
    const connection = this.connection
    // Lookup by endpoint so a completed transfer never pins the source to an old operation.
    const promise = this.request(session, { kind: 'status' })
      .then((result) => {
        if (
          this.stopped ||
          connection !== this.connection ||
          revision !== this.revisions.get(session) ||
          this.get(session) !== record
        )
          return
        if (!result.ok) {
          if (denied(result.error.code)) this.forget(record)
          throw Object.assign(new Error(result.error.message), result.error)
        }
        if (result.value) this.install(session, result.value)
        else this.forget(record)
      })
      .finally(() => {
        if (this.reads.get(session) === promise) this.reads.delete(session)
      })
    this.reads.set(session, promise)
    return promise
  }

  private install(addressed: string, view: AcpHandoffView): void {
    if (this.stopped) return
    const previous = this.get(addressed)
    if (previous?.id === view.id && previous.revision > view.revision) return
    if (
      previous?.id === view.id &&
      previous.destinationSessionId &&
      !view.destinationSessionId &&
      this.get(previous.destinationSessionId)?.id === view.id
    )
      this.views.delete(previous.destinationSessionId)
    for (const endpoint of [view.sourceSessionId, view.destinationSessionId]) {
      if (endpoint === null) continue
      const existing = this.views.get(endpoint)
      // Looking up an earlier destination cannot replace a newer operation on its source.
      if (addressed === endpoint || existing === undefined || existing.id === view.id) this.views.set(endpoint, view)
    }
    for (const listener of this.listeners) listener()
    if (view.phase === 'draft' && view.destinationSessionId !== null) {
      const navigation = this.openOnDraft.get(view.id)
      this.openOnDraft.delete(view.id)
      if (navigation && !navigation.signal.aborted) {
        // The draft remains reachable from its source when the initiating pane closed.
        if (navigation.open) {
          try {
            navigation.open(view.destinationSessionId as SessionId)
          } catch {
            return
          }
        } else this.openFromSource(view.sourceSessionId, view.destinationSessionId)
      }
    } else if (view.phase !== 'summarizing') {
      this.openOnDraft.delete(view.id)
    }
  }

  forget(record: AcpHandoffView | undefined): void {
    if (!record) return
    for (const id of [record.sourceSessionId, record.destinationSessionId]) {
      if (id && this.get(id)?.id === record.id) this.views.delete(id)
    }
    this.openOnDraft.delete(record.id)
    for (const listener of this.listeners) listener()
  }

  reconnect(): void {
    this.connection++
    this.reads.clear()
    this.openOnDraft.clear()
    for (const listener of this.listeners) listener()
  }

  dispose(): void {
    this.stopped = true
    this.listeners.clear()
    this.views.clear()
    this.openOnDraft.clear()
  }
}
