import { createHash } from 'node:crypto'
import { stableStringify } from '../../persistence/sidecar-values.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'

/** Compare Agent-replayed history in order, without retaining prompts or tool results. */
export class CodexForkReplay {
  private readonly hash = createHash('sha256')
  private prefix: string | undefined
  private pastBoundary = false
  private laterUser = false
  private sawUser = false
  private ambiguous = false

  constructor(private readonly messageId: string) {}

  observe(update: AcpSessionNotification['update'], nestedSessionId?: string): void {
    switch (update.sessionUpdate) {
      case 'available_commands_update':
      case 'config_option_update':
      case 'current_mode_update':
      case 'usage_update':
      case 'session_info_update':
      case 'cursor_update':
        return
    }
    // A segmented live reply is stored by Codex under its underlying item ID.
    const target =
      nestedSessionId === undefined &&
      update.sessionUpdate === 'agent_message_chunk' &&
      (update.messageId === this.messageId || update.messageId === this.messageId.replace(/:segment:\d+$/, ''))
    if (this.prefix !== undefined && !target) this.pastBoundary = true
    if (this.pastBoundary) {
      if (target) this.ambiguous = true
      if (nestedSessionId === undefined && update.sessionUpdate === 'user_message_chunk') this.laterUser = true
      return
    }
    if (nestedSessionId === undefined && update.sessionUpdate === 'user_message_chunk') this.sawUser = true
    this.hash.update(stableStringify([nestedSessionId ?? null, update])).update('\n')
    if (target && this.sawUser) this.prefix = this.hash.copy().digest('hex')
  }

  /** An older source cut must have a later user turn; a child must end exactly at the cut. */
  digest(role: 'source' | 'child'): string | undefined {
    if (this.ambiguous || (role === 'source' ? !this.laterUser : this.pastBoundary)) return undefined
    return this.prefix
  }
}
