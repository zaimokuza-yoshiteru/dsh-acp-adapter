import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpApprovalChildView } from '../../contract/remote.ts'
import { captureSubagentTree, localSubagentIdentity, subagentPaths } from './tree.ts'

type ChildReceipt = NonNullable<AcpApprovalChildView['pendingApproval']>
type ActiveChildApproval = { readonly receipt: ChildReceipt; readonly signal: AbortSignal | undefined }

/** Per installation and live Agent object. A tool can ask more than once with the same tool call id. */
export class PendingChildApprovals {
  private readonly byAgent = new WeakMap<Agent, Set<ActiveChildApproval>>()

  open(agent: Agent, receipt: ChildReceipt, signal?: AbortSignal): () => void {
    const pending = this.byAgent.get(agent) ?? new Set<ActiveChildApproval>()
    this.byAgent.set(agent, pending)
    const entry = { receipt, signal }
    pending.add(entry)
    return () => {
      pending.delete(entry)
    }
  }

  current(agent: Agent): ChildReceipt | undefined {
    const active = Array.from(this.byAgent.get(agent) ?? []).filter((entry) => !entry.signal?.aborted)
    return active.length === 1 ? active[0]?.receipt : undefined
  }
}

/** Discover live local ACP descendants without requiring their creators to remain resident. */
export function createApprovalChildrenReader(
  ctx: Context,
  owns: (provider: string) => boolean,
  approvals?: PendingChildApprovals,
) {
  return async (parentId: string): Promise<readonly AcpApprovalChildView[]> => {
    const agents = ctx.get('agents', false)
    const root = agents?.get(parentId as SessionId)
    const tree = root === undefined ? undefined : captureSubagentTree(ctx, root)
    if (agents === undefined || root === undefined || tree?.root !== root) return []
    const pathFor = subagentPaths(ctx, root.id, await tree.descendants())
    const result: AcpApprovalChildView[] = []
    for (const child of agents.list()) {
      const provider =
        child.session.requestHeader()?.config.provider ?? child.model.current()?.provider ?? child.options.provider
      if (provider === undefined || !owns(provider)) continue
      const identity = localSubagentIdentity(ctx, child)
      const member = captureSubagentTree(ctx, child)
      if (identity === undefined || member?.root !== root) continue
      const path = pathFor(child.id)
      const parent = child.session.header.parentSession
      if (path === undefined || parent === undefined) continue
      const pendingApproval = approvals?.current(child)
      result.push({
        ...(pendingApproval && { pendingApproval }),
        sessionId: child.id,
        parentSessionId: parent,
        name: member.names().self,
        mode: identity.mode,
        path,
      })
    }
    return tree.current() ? result : []
  }
}
