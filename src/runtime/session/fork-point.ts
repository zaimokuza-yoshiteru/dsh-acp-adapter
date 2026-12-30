import type { AcpCursorUpdate, AcpHistoryForkPoint } from '../../contract/fork-point.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'
import { isCodexMessageForkPeer } from '../../agents/codex.ts'
import { isAntigravityStep, type AntigravityPoint } from '../../contract/fork-point.ts'

export class AntigravityAnswer {
  private latest = -1
  private visible: string | undefined
  private invalid = false
  private responding = false
  observe(update: AcpSessionNotification['update']) {
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
        if (this.responding) this.invalid = true
        break
      case 'tool_call':
      case 'tool_call_update':
        this.responding = true
        break
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        this.responding = true
        const id = update.messageId
        if (!isAntigravityStep(id) || Number(id.slice(5)) < this.latest || update.content.type !== 'text') {
          this.invalid = true
          return
        }
        this.latest = Number(id.slice(5))
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.text.trim()) this.visible = id
      }
    }
  }
  point(): AntigravityPoint | undefined {
    return !this.invalid && this.visible ? { kind: 'antigravity-message', messageId: this.visible } : undefined
  }
}

type Entity = { type: string; id: string }
type Cursor = { anchor: Readonly<Record<string, unknown>> | undefined; writable: boolean }
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 4096

/** Cursor identity and capability updates belong to a session, including idle time. */
export class AcpSessionForkCursors {
  private readonly cursors = new Map<string, Cursor>()
  private readonly invalidCursors = new Set<string>()
  private overflow = false
  private replayed = false

  /** A full load replaces the known catalog; a resume without replay does not. */
  resetForReplay(): void {
    this.cursors.clear()
    this.invalidCursors.clear()
    this.overflow = false
    this.replayed = true
  }

  observe(update: AcpCursorUpdate): void {
    if (!isId(update.cursorId)) {
      this.overflow = true
      return
    }
    const anchor =
      update.anchor == null
        ? undefined
        : Object.fromEntries(
            ['type', 'position', 'messageId', 'toolCallId', 'compactionId'].map((key) => [
              key,
              (update.anchor as Record<string, unknown>)[key],
            ]),
          )
    if (this.invalidCursors.has(update.cursorId)) return
    const previous = this.cursors.get(update.cursorId)
    if (
      previous?.anchor != null &&
      anchor !== undefined &&
      (['type', 'position', 'messageId', 'toolCallId', 'compactionId'] as const).some(
        (key) => previous.anchor![key] !== anchor[key],
      )
    ) {
      this.cursors.delete(update.cursorId)
      this.invalidCursors.add(update.cursorId)
      return
    }
    if (this.cursors.size + this.invalidCursors.size >= 4096 && previous === undefined) {
      this.overflow = true
      return
    }
    this.cursors.set(update.cursorId, {
      anchor: anchor ?? previous?.anchor,
      writable: update.capabilities === undefined ? previous?.writable === true : update.capabilities?.fork != null,
    })
  }

  available(cursorId: string): boolean {
    if (this.overflow || this.invalidCursors.has(cursorId)) return false
    const cursor = this.cursors.get(cursorId)
    // A persisted cursor remains usable across connections without a full replay.
    return cursor === undefined ? !this.replayed : cursor.writable
  }

  after(entity: Entity): AcpHistoryForkPoint | undefined {
    if (this.overflow) return undefined
    for (const [cursorId, cursor] of this.cursors) {
      const anchor = cursor.anchor
      if (anchor == null) continue
      const id = entity.type === 'tool_call' ? anchor.toolCallId : anchor.messageId
      if (cursor.writable && anchor.position === 'after' && anchor.type === entity.type && id === entity.id)
        return { kind: 'cursor', cursorId }
    }
    return undefined
  }
}

/** One wire prompt owns its boundary. A partial/cancelled prompt publishes none. */
export class AcpPromptForkPoints {
  private lastEntity: Entity | undefined
  private readonly agy = new AntigravityAnswer()

  constructor(private readonly cursors = new AcpSessionForkCursors()) {}

  observe(notification: AcpSessionNotification): void {
    const update = notification.update
    this.agy.observe(update)
    if (update.sessionUpdate === 'cursor_update') {
      this.cursors.observe(update)
      return
    }
    const message = update as typeof update & { readonly messageId?: unknown }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'user_message_chunk':
      case 'agent_thought_chunk':
        this.lastEntity = isId(message.messageId)
          ? {
              type:
                update.sessionUpdate === 'agent_message_chunk'
                  ? 'agent_message'
                  : update.sessionUpdate === 'user_message_chunk'
                    ? 'user_message'
                    : 'agent_thought',
              id: message.messageId,
            }
          : undefined
        break
      case 'tool_call':
        this.lastEntity = { type: 'tool_call', id: update.toolCallId }
        break
    }
  }

  completed(
    agent: { readonly name?: string; readonly version?: string } | null | undefined,
    antigravity = false,
  ): AcpHistoryForkPoint | undefined {
    const entity = this.lastEntity
    if (antigravity) return (entity && this.cursors.after(entity)) ?? this.agy.point()
    if (entity === undefined) return undefined
    return (
      this.cursors.after(entity) ??
      (entity.type === 'agent_message' && isCodexMessageForkPeer(agent)
        ? { kind: 'codex-message', messageId: entity.id }
        : undefined)
    )
  }
}
