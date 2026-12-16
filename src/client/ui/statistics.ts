import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createElement as h, type ComponentType } from 'react'
import { composeStockSlot, type EntryProps } from './native-tool-renderer.ts'
import type { AcpTranslate } from './agent-settings-types.ts'

// RC.2's full-session totals sum the token meter even when no assistant
// message supplied per-attempt counts. Keep the native data and all controls.
// The scope comes from committed ACP replies, never a pending model selection.
function StatsView({
  Native,
  props,
  copy,
}: {
  Native: ComponentType<EntryProps>
  props: EntryProps
  copy: AcpTranslate
}) {
  const { useProjection } = props as unknown as PropsRuntime<'conversation.view'>
  const acp = useProjection('acpExecution', (value) => value?.ownModelRequest === 'acp')
  const t = props.t
  if (!acp || typeof t !== 'function') return h(Native, props)
  return h(Native, {
    ...props,
    t: (key: string, ...args: unknown[]) => {
      const original = t(key, ...args)
      if (key === 'totals.full' || key === 'totals.window') return `${original} · ${copy('statsUsageUnknown')}`
      if (key === 'totals.full.title' || key === 'totals.window.title' || key === 'column.context.title')
        return `${original}\n${copy('statsUsageExplanation')}`
      return original
    },
  })
}

export function installStatsSupport(ctx: Context): void {
  const copy = ctx.locale.bind('acpActivity')
  composeStockSlot(
    ctx,
    'conversation.view',
    '@deepseek-ai/dsh-experimental-client-ui-stats',
    { id: 'stats' },
    'acp-stats-usage',
    (Native, props) => h(StatsView, { Native, props, copy }),
  )
}
