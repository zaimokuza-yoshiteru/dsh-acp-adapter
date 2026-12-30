import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { finalAssistantOutput, type SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import { captureSubagentTree, localSubagentIdentity } from './tree.ts'

interface ClosingBlock {
  readonly worker: Agent
  readonly parent: Agent
  readonly current: () => boolean
  readonly text: string
  committed: boolean
}

/** Keep only the Host's own closing notice, scoped to one live nested activation. */
export function installBlockedSettlements(ctx: Context) {
  const runs = new Map<SessionId, { info: SubagentRunInfo; block?: ClosingBlock }>()
  ctx.on('subagent/start', (info) => {
    if (info.local) runs.set(info.id, { info })
  })
  ctx.on('subagent/end', ({ id, runId }) => {
    if (runs.get(id)?.info.runId === runId) runs.delete(id)
  })
  ctx.on('session/event', (session, event) => {
    if (
      event.type !== 'step/start' &&
      event.type !== 'turn/start' &&
      event.type !== 'assistant/message' &&
      event.type !== 'assistant/attempt'
    )
      return
    const run = runs.get(session.id)
    if (!run?.block || run.block.worker.session !== session) return
    if (event.type === 'turn/start' || event.type === 'step/start') {
      delete run.block
      return
    }
    // On errors DSH may store just the streamed attempt, without an assistant message.
    run.block.committed = extractTextContent(finalAssistantOutput([event]) ?? []).includes(run.block.text)
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const source = message.source
    // DSH can omit the closing reply on token limits and failures too.
    if (source.kind !== 'subagent-settled' || !source.stopReason || source.stopReason === 'aborted') return
    const run = runs.get(source.senderSessionId)
    const block = run?.block
    if (!run || !block?.committed || agent !== block.parent || !block.current()) return
    delete run.block
    // DSH has released the child. Its parent may claim the settlement synchronously,
    // before subagent/end. Do not replay send_message or wake a dormant session.
    if (extractTextContent(message.content).includes(block.text)) return
    // Keep the native notice's identity, ordering and lifetime, including cancellation.
    // replace publishes inserted again, so consume the block before changing the inbox.
    if (!agent.inbox.nextTurn.includes(message) && !agent.inbox.nextStep.includes(message)) return
    agent.inbox.replace(
      message.id,
      freezeMessage<UserMessage>({
        ...message,
        content: [...message.content, { type: 'text', text: block.text }],
      }),
    )
  })
  return (worker: Agent, text: string) => {
    const run = runs.get(worker.id)
    if (!run || !text || worker.session.header.parentSession !== run.info.parentSessionId) return
    const tree = captureSubagentTree(ctx, worker)
    if (!tree || tree.root.id === run.info.parentSessionId || !localSubagentIdentity(ctx, worker)) return
    const parent = ctx.get('agents', false)?.get(run.info.parentSessionId)
    const owner = parent && captureSubagentTree(ctx, parent)
    if (!parent || !owner || owner.root !== tree.root) return
    const lifetime = parent.ctx.fiber.signal
    run.block = {
      worker,
      parent,
      text,
      committed: false,
      current: () => !lifetime.aborted && parent.ctx.fiber.signal === lifetime && owner.current(),
    }
  }
}
