import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'
import { createElement as h, Fragment, useSyncExternalStore, type ComponentType } from 'react'
import type { ManagedAcpRouteCatalog } from '../data/managed-routes.ts'
import { composeStockSlot, type EntryProps } from './native-tool-renderer.ts'
import css from './AcpActivityNode.module.css'

const timeline = '@deepseek-ai/dsh-timeline'
// RC.2 ships Timeline as an optional bundle. Never require it to load the adapter.
const timelineKey = 'timeline' as keyof SessionProjectionMap
type Settings = { allowTodo: boolean }
type NativeProps = { Native: ComponentType<EntryProps>; nativeProps: EntryProps }

export function hasActiveTree(value: unknown): boolean {
  const view = value as { activeTreeId?: unknown; trees?: unknown } | undefined
  return (
    typeof view?.activeTreeId === 'string' &&
    view.activeTreeId.length > 0 &&
    Array.isArray(view.trees) &&
    view.trees.some((tree) => tree?.id === view.activeTreeId)
  )
}

export function hasEmptyReport(value: unknown): boolean {
  const reports = (value as { reports?: unknown } | undefined)?.reports
  return (
    Array.isArray(reports) &&
    reports.some(
      (report) =>
        report?.level === 0 &&
        report.source === 'no-activity' &&
        report.toolCount === 0 &&
        Number.isFinite(report.workMs) &&
        report.workMs > 0,
    )
  )
}

// Keep the original todo projection for history, reminders and live setting changes.
// Only an ACP mirror can yield its dock to Timeline. A native write resets ownership.
function PlanDock({
  Native,
  nativeProps,
  settings,
  hasTimelineDock,
  label,
}: NativeProps & {
  settings: ObservableSnapshot<boolean>
  hasTimelineDock: ObservableSnapshot<boolean>
  label: (name: string) => string
}) {
  const { useProjection } = nativeProps as unknown as PropsRuntime<'conversation.input.dock'>
  const owner = useProjection('acpPlanDock')
  const hasTodos = useProjection('todos', (list) => Boolean(list?.length))
  const tree = useProjection(timelineKey, hasActiveTree)
  const dock = useSyncExternalStore(hasTimelineDock.subscribe, hasTimelineDock.getSnapshot)
  const replaceTodo = useSyncExternalStore(settings.subscribe, settings.getSnapshot)
  if (owner && tree && dock && replaceTodo) return null
  const todos = h(Native, nativeProps)
  if (!hasTodos || !owner || !('label' in owner) || !owner.label) return todos
  return h(Fragment, null, h('div', { className: css.planDockLabel }, label(owner.label)), todos)
}

// A direct ACP call never enters the native model loop's tool/call counter.
// Explain the scope in Timeline's report header without rewriting saved reports.
function TimelinePanel({
  Native,
  nativeProps,
  routes,
  notice,
}: NativeProps & {
  routes: ManagedAcpRouteCatalog
  notice: () => string
}) {
  const { useProjection, useStore } = nativeProps as unknown as PropsRuntime<'sidebar.right.pane.tab'> & {
    useStore: SnapshotSelectorHook<{ tab: string }>
  }
  const reports = useStore((state) => state.tab === 'timeline')
  const empty = useProjection(timelineKey, hasEmptyReport)
  // A pending model switch has not produced any reports.
  const provider = useProjection('modelSelection', (value) => value?.lastUsed?.provider)
  const execution = useProjection('acpExecution')
  const { providers } = useSyncExternalStore(routes.store.subscribe, routes.store.getSnapshot)
  const acp = provider && (providers.includes(provider) || execution?.ownModelRequest === 'acp')
  const t = nativeProps.t
  if (!reports || !empty || !acp || typeof t !== 'function') return h(Native, nativeProps)
  return h(Native, {
    ...nativeProps,
    t: (key: string, ...args: unknown[]) => (key === 'guide' ? notice() : t(key, ...args)),
  })
}

export function installTimelineSupport(ctx: Context, routes: ManagedAcpRouteCatalog): void {
  const t = ctx.locale.bind('acpActivity')
  const slot = 'conversation.input.dock'
  const form = ctx.configForms.get<Settings>('timeline-experimental')
  const settings = {
    subscribe: (listener: () => void) => form.subscribe(listener),
    getSnapshot: () => {
      const config = form.getSnapshot()
      return config.status === 'ready' && config.value?.allowTodo === false
    },
  }
  const hasTimelineDock = {
    subscribe: (listener: () => void) => ctx.slots.subscribe(slot, listener),
    getSnapshot: () =>
      ctx.slots.entriesOfSlot(slot).some((entry) => entry.options.id === 'timeline' && entry.module === timeline),
  }
  composeStockSlot(
    ctx,
    slot,
    '@deepseek-ai/dsh-client-ui-conversation',
    { id: 'todo' },
    'acp-plan-dock',
    (Native, nativeProps) =>
      h(PlanDock, {
        Native,
        nativeProps,
        settings,
        hasTimelineDock,
        label: (name) => t('activity.plan.dock', { name }),
      }),
  )
  composeStockSlot(
    ctx,
    'sidebar.right.pane.tab',
    timeline,
    { key: timeline },
    'acp-timeline-report',
    (Native, nativeProps) =>
      h(TimelinePanel, { Native, nativeProps, routes, notice: () => t('activity.timeline.scope') }),
  )
}
