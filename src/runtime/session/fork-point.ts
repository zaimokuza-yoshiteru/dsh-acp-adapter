import type { AcpCursorUpdate, AcpHistoryForkPoint } from '../../contract/fork-point.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'
import { supportsCodexMessageFork } from '../../agents/codex.ts'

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

  constructor(private readonly cursors = new AcpSessionForkCursors()) {}

  observe(notification: AcpSessionNotification): void {
    const update = notification.update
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
  ): AcpHistoryForkPoint | undefined {
    const entity = this.lastEntity
    if (entity === undefined) return undefined
    return (
      this.cursors.after(entity) ??
      (entity.type === 'agent_message' && supportsCodexMessageFork(agent)
        ? { kind: 'codex-message', messageId: entity.id }
        : undefined)
    )
  }
}
