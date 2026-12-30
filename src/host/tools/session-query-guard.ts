import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import { hostLocale } from '../composition/host-locale.ts'
import { sessionAudience } from '../composition/session-audience.ts'
import { captureExecution } from '../composition/fiber-owner.ts'
import { registerNonFileExecution } from './native-file-routing.ts'

const eventQueries = new Set(['session_event_search', 'session_event_read', 'session_event_trace'])

/** DSH authorizes workspace reads. A tool result also becomes visible to
 * everyone sharing this transcript. Check around the actual DSH dispatch,
 * including nested program calls, without widening the Host's own policy. */
export function installSessionQueryGuard(ctx: Context, ownsProvider: (provider: string) => boolean) {
  const current = captureExecution(ctx)
  registerNonFileExecution(ctx, async ({ agent, name, arguments: input, signal }, next) => {
    const single = eventQueries.has(name)
    if (!agent || (!single && name !== 'session_search' && name !== 'session_trace')) return next()
    const provider =
      agent.session.requestHeader()?.config.provider ?? agent.model?.current()?.provider ?? agent.options.provider
    if (provider === undefined || !ownsProvider(provider)) return next()

    // session_search may expose parents even with session_ids. session_trace
    // expands ancestors and descendants. Only event queries bind one session.
    const target = plainToolRecord(input)?.session_id
    if (single && (target === undefined || target === agent.id)) return next()
    const sources = single && typeof target === 'string' ? new Set([target]) : undefined
    const audience = sessionAudience(ctx, agent.id, sources)
    const check = async () => {
      signal.throwIfAborted()
      const readable = current() && (await audience.canRead())
      signal.throwIfAborted()
      if (!current())
        throw new HarnessError(
          hostLocale(ctx)?.toLowerCase().startsWith('zh')
            ? '查询期间 ACP 适配器已停止或重启。结果已丢弃，请在适配器运行后重新查询。'
            : 'The ACP adapter stopped or restarted during the query. The result was discarded. Try again once the adapter is running.',
          'ACP_SESSION_QUERY_DENIED',
        )
      if (!readable || !audience.current())
        throw new HarnessError(
          hostLocale(ctx)?.toLowerCase().startsWith('zh')
            ? '无法确认所有参与者都能查看查询结果。请在未共享的会话中搜索，或只查询所有参与者都可读的会话事件。'
            : 'Cannot verify access for everyone reading this chat. Search in a private chat or query events from one session shared with all participants.',
          'ACP_SESSION_QUERY_DENIED',
        )
    }
    await check()
    const result = await next()
    await check()
    return result
  })
}
