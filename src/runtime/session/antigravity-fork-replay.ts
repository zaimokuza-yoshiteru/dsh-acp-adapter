import { createHash } from 'node:crypto'
import { stableStringify } from '../../contract/json-values.ts'
import { isAntigravityStep } from '../../contract/fork-point.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'

type Update = AcpSessionNotification['update']
type Block = { type: 'text' | 'reasoning'; text: string }
export function replyDigest(blocks: readonly Block[]) {
  const merged: Block[] = []
  for (const b of blocks) {
    const prev = merged.at(-1)
    if (prev?.type === b.type) prev.text += b.text
    else merged.push({ type: b.type, text: b.text })
  }
  return createHash('sha256').update(JSON.stringify(merged)).digest('hex')
}
export interface ReplayTurn {
  readonly messageId: string | undefined
  readonly prefix: string
  readonly reply: string
  readonly reasoningOnly: boolean
  readonly input: string
}
export class AntigravityForkReplay {
  private readonly hash = createHash('sha256')
  private readonly turns: ReplayTurn[] = []
  private blocks: Block[] = []
  private input = ''
  private inputKey?: string | undefined
  private pending: { key: string; text: string } | undefined
  private readonly tools = new Set<string>()
  private visible: string | undefined
  private responding = false
  private lastStep = -1
  private sealedStep = -1
  private count = 0
  private bytes = 0
  private invalid = false
  private finished = false
  private write(value: string) {
    this.hash.update(String(Buffer.byteLength(value)) + ':').update(value)
  }
  private flush() {
    if (this.pending) this.write(JSON.stringify([this.pending.key, this.pending.text]))
    this.pending = undefined
  }
  private seal() {
    if (!this.input.length || !this.blocks.length || this.turns.length >= 1024) {
      this.invalid = true
      return
    }
    this.flush()
    this.write('end-turn')
    this.turns.push({
      messageId: this.visible,
      prefix: this.hash.copy().digest('hex'),
      reply: replyDigest(this.blocks),
      reasoningOnly: this.blocks.every((b) => b.type === 'reasoning'),
      input: createHash('sha256').update(this.input).digest('hex'),
    })
    this.sealedStep = this.lastStep
    this.visible = undefined
    this.blocks = []
    this.input = ''
    this.responding = false
    this.inputKey = undefined
    this.tools.clear()
  }
  observe(u: Update, nested?: string) {
    if (this.invalid) return
    try {
      if (
        this.finished ||
        nested !== undefined ||
        ++this.count > 50000 ||
        (this.bytes += Buffer.byteLength(stableStringify(u))) > 16 * 1024 * 1024
      ) {
        this.invalid = true
        return
      }
      switch (u.sessionUpdate) {
        case 'available_commands_update':
        case 'config_option_update':
        case 'current_mode_update':
        case 'usage_update':
        case 'session_info_update':
        case 'cursor_update':
          return
        case 'user_message_chunk':
        case 'agent_thought_chunk':
        case 'agent_message_chunk': {
          if (u.content.type !== 'text' || typeof u.content.text !== 'string') {
            this.invalid = true
            return
          }
          const { text, ...extra } = u.content
          if (u.sessionUpdate === 'user_message_chunk') {
            if (this.responding) this.seal()
            const key = stableStringify({ ...u, content: extra })
            if (this.inputKey !== undefined && (this.inputKey !== key || !u.messageId)) {
              this.invalid = true
              return
            }
            this.inputKey = key
            this.input += text
          } else {
            if (!this.input || !isAntigravityStep(u.messageId)) {
              this.invalid = true
              return
            }
            const step = Number(u.messageId.slice(5))
            if (step <= this.sealedStep || step < this.lastStep) {
              this.invalid = true
              return
            }
            this.lastStep = step
            this.responding = true
            const type = u.sessionUpdate === 'agent_thought_chunk' ? 'reasoning' : 'text'
            this.blocks.push({ type, text })
            if (type === 'text' && text.trim()) this.visible = u.messageId
          }
          const key = stableStringify({ ...u, content: extra })
          if (this.pending?.key === key) this.pending.text += text
          else {
            this.flush()
            this.pending = { key, text }
          }
          return
        }
        case 'tool_call':
        case 'tool_call_update':
          if (!this.input || !u.toolCallId || this.tools.has(u.toolCallId) === (u.sessionUpdate === 'tool_call')) {
            this.invalid = true
            return
          }
          this.responding = true
          this.tools.add(u.toolCallId)
          this.flush()
          this.write(stableStringify(u))
          return
        default:
          this.invalid = true
      }
    } catch {
      this.invalid = true
    }
  }
  complete(): readonly ReplayTurn[] {
    if (!this.finished) {
      this.seal()
      this.finished = true
    }
    if (this.invalid || !this.turns.length) throw new Error('ACP_FORK_HISTORY_UNAVAILABLE')
    return this.turns
  }
  /** A branch inherits an entire turn, including any trailing thoughts and tools. */
  childDigest(messageId: string): string | undefined {
    const turns = this.complete(),
      last = turns.at(-1)!
    return last.messageId === messageId ? turns.length + ':' + last.prefix : undefined
  }
}
