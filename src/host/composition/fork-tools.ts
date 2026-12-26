import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import { registerNonFileGuard } from '../tools/native-file-routing.ts'
import { hostLocale } from './host-locale.ts'

/** An active DSH fork inherits at least turn/start, even in the first step.
 * Only preflight explicit ACP destinations. DSH resolves omitted destinations,
 * and the provider checks the actual seed again before dispatch. */
export function installAcpForkTools(ctx: Context, ownsProvider: (provider: string) => boolean): void {
  ctx.inject(['tools', 'agents'], (child) => {
    registerNonFileGuard(child, (exec) => {
      if (exec.agent === undefined || exec.name !== 'subagent_fork') return
      const provider = plainToolRecord(exec.arguments)?.provider
      if (typeof provider !== 'string' || !ownsProvider(provider)) return
      if (child.agents.turnBoundaryOf(exec.agent.session).openTurnStartSeq === null) return
      const message = hostLocale(child)?.toLowerCase().startsWith('zh')
        ? '原对话仍在运行，ACP 子代理暂时无法继承它的历史。请用 subagent 创建独立子任务并提供完整说明，或选择原生模型分叉。'
        : 'An ACP subagent cannot inherit this chat while the turn is running. Use subagent with a self-contained task or choose a native model for the fork.'
      return {
        reason: `ACP_DELEGATED_FORK_UNAVAILABLE: ${message}`,
        info: { name: 'HarnessError', code: 'ACP_DELEGATED_FORK_UNAVAILABLE' },
      }
    })
  })
}
