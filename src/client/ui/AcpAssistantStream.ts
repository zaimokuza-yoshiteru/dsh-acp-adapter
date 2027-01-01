import {
  createContext,
  createElement as h,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { ComponentType, ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  ChatSnapshot,
  ChatViewSlotProps,
  ChatNodeViewProps,
  ChatConversationViewNode,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {
  ConversationGroupDefinition,
  ConversationViewDefinition,
  ConversationGroupData,
  GroupSnapshot,
  GroupKey,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  ActivityRow,
  visibleActivityRows,
  activityJournalSessionId,
  renderNativeActivityTool,
} from './AcpActivityNode.ts'
import type { ActivityNodeProps, ActivityPresentationRow } from './AcpActivityNode.ts'
import { composeNativeSlot, type EntryProps } from './native-tool-renderer.ts'
import { acpFailureSummary } from '../../contract/turn-failure.ts'
import { forkDisplayCopy } from '../../contract/fork-messages.ts'
import { createForkToolDisplay } from './fork-tool-display.ts'
import { nativeHeaderViewRegistration, ownsNativeHeaderViews } from './native-header-views.ts'
export { uniqueViewTabs } from './native-header-views.ts'
import { activityViewport } from './activity-viewport.ts'
import { ActivityAnchorSubscriptions } from './activity-anchor-subscriptions.ts'
import { LiveAcpStep, fileLinkStep } from './acp-file-links.ts'
import {
  activityData,
  activityWindowKey,
  normalizeAcpChatNodes,
  type ActivityWindow,
  type AcpNormalizationCacheEntry,
} from './acp-chat-normalization.ts'
export { activityBoundaries, finalAnswerStart } from './acp-chat-normalization.ts'

type Dependencies = Pick<ActivityNodeProps, 'journalHub' | 't' | 'onOpenProjectedChild' | 'jsonStringWrapping'> & {
  readonly forkAt?: (sessionId: string, seq: number) => void
}
type NativeChatProps = ChatViewSlotProps & PropsRenderFactories

class SnapshotSource<T> {
  private value: T
  private listeners = new Set<() => void>()

  constructor(value: T) {
    this.value = value
  }

  readonly getSnapshot = (): T => this.value
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  set(value: T): boolean {
    if (Object.is(this.value, value)) return false
    this.value = value
    return true
  }

  publish(): void {
    for (const listener of this.listeners) listener()
  }
}

export interface ChatProjection {
  readonly view: ConversationViewDefinition<ChatConversationViewNode, ChatSnapshot>
  readonly group: ConversationGroupDefinition | undefined
  readonly builder: ReturnType<ConversationViewDefinition<ChatConversationViewNode, ChatSnapshot>['create']>
  readonly chatSource: SnapshotSource<ChatSnapshot>
  readonly groupRevision: SnapshotSource<number>
  readonly snapshots: Map<GroupKey, GroupSnapshot<ConversationGroupData<'chat'>>>
  readonly groupSources: Map<GroupKey, SnapshotSource<GroupSnapshot<ConversationGroupData<'chat'>> | undefined>>
  groupedView: {
    readonly entries: readonly unknown[]
    groupSource(key: GroupKey): SnapshotSource<GroupSnapshot<ConversationGroupData<'chat'>> | undefined>
  }
  initial: boolean
  groupState: unknown
  groupedEntries: readonly unknown[] | undefined
  nodes: Map<string, ChatConversationViewNode>
  timeline: ChatSnapshot['timeline'] | undefined
  normalizationCache: Map<string, AcpNormalizationCacheEntry>
}

function groupSource(projection: ChatProjection, key: GroupKey) {
  let source = projection.groupSources.get(key)
  if (source === undefined) {
    source = new SnapshotSource(projection.snapshots.get(key))
    projection.groupSources.set(key, source)
  }
  return source
}

function constantSource<T>(value: T): ObservableSnapshot<T> {
  return { getSnapshot: () => value, subscribe: () => () => {} }
}

const emptyChatSource = constantSource(null as unknown as ChatSnapshot)
const emptyNodeSource = constantSource<ChatConversationViewNode | undefined>(undefined)
const emptyProcessSource = constantSource<unknown>(undefined)
const emptyBottomSource = constantSource(false)
const emptyGroupSource = constantSource<GroupSnapshot<ConversationGroupData<'chat'>> | undefined>(undefined)
const emptyGroupRevisionSource = constantSource(0)

interface ProjectionBinding {
  readonly projectionRef: { readonly current: ChatProjection | undefined }
  readonly projectionModeSource: ObservableSnapshot<number>
}

// One binding per rendered Chat view, including two viewports of the same Session.
// Native flow entries inject their own sources, so root prop overrides alone do
// not reach their keyed rows. Context crosses the complete native slot tree.
const ProjectionContext = createContext<ProjectionBinding | undefined>(undefined)
const emptyProjectionBinding: ProjectionBinding = {
  projectionRef: { current: undefined },
  projectionModeSource: emptyGroupRevisionSource,
}

interface ChatProjectionChange {
  readonly nodes: ChatConversationViewNode[]
  readonly nextNodes: Map<string, ChatConversationViewNode>
  readonly upserts: ChatConversationViewNode[]
  readonly replace: boolean
  readonly changed: boolean
  readonly timeline: ChatSnapshot['timeline']
  readonly normalizationCache: Map<string, AcpNormalizationCacheEntry>
}

export function createChatProjection(
  view: ConversationViewDefinition,
  group: ConversationGroupDefinition | undefined,
): ChatProjection {
  const typedView = view as ConversationViewDefinition<ChatConversationViewNode, ChatSnapshot>
  const builder = typedView.create()
  const projection: ChatProjection = {
    view: typedView,
    group,
    builder,
    chatSource: new SnapshotSource(builder.empty),
    groupRevision: new SnapshotSource(0),
    snapshots: new Map(),
    groupSources: new Map(),
    groupedView: undefined as never,
    initial: true,
    groupState: group?.create(),
    groupedEntries: undefined,
    nodes: new Map(),
    timeline: undefined,
    normalizationCache: new Map(),
  }
  projection.groupedView = {
    get entries() {
      return projection.groupedEntries ?? []
    },
    groupSource: (key) => groupSource(projection, key),
  }
  return projection
}

/** Render-phase work is pure; builder and group mutation happens after commit. */
export function stageChatProjection(
  projection: ChatProjection,
  original: ChatSnapshot,
  windows: ReadonlyMap<string, ActivityWindow>,
  fallbackSessionId?: string,
): ChatProjectionChange {
  const normalizationCache = new Map(projection.normalizationCache)
  const nodes = [
    ...normalizeAcpChatNodes(original.nodes.values(), windows, normalizationCache, projection.nodes, fallbackSessionId),
  ]
  const nextNodes = new Map(nodes.map((node) => [node.key, node]))
  const upserts = nodes.filter((node) => projection.nodes.get(node.key) !== node)
  const removed = [...projection.nodes.keys()].some((key) => !nextNodes.has(key))
  return {
    nodes,
    nextNodes,
    upserts,
    replace: projection.initial || removed,
    changed: projection.initial || removed || upserts.length > 0 || projection.timeline !== original.timeline,
    timeline: original.timeline,
    normalizationCache,
  }
}

export function commitChatProjection(projection: ChatProjection, change: ChatProjectionChange): void {
  projection.normalizationCache = change.normalizationCache
  if (!change.changed) return
  let chat: ChatSnapshot
  if (change.replace) {
    chat = projection.builder.replace({ nodes: change.nodes, timeline: change.timeline })
  } else if (change.upserts.length > 0 || projection.timeline !== change.timeline) {
    chat = projection.builder.apply({ upserts: change.upserts, timeline: change.timeline })
  } else chat = projection.chatSource.getSnapshot()
  projection.initial = false
  projection.nodes = change.nextNodes
  projection.timeline = change.timeline
  const dirty = projection.chatSource.set(chat)
  let groupsChanged = false
  // DSH supplies disjoint removes and upserts. Update only observed keys in
  // that delta and finish installing the batch before notifying any reader.
  const dirtySources: ReturnType<typeof groupSource>[] = []
  const refreshGroup = (key: GroupKey) => {
    const source = projection.groupSources.get(key)
    if (source === undefined) return
    // DSH keeps the reader stable across removal and reuse of a group key.
    if (source.set(projection.snapshots.get(key))) dirtySources.push(source)
  }
  const input = projection.builder.groupInput?.()
  const state = projection.groupState
  const updatedState =
    projection.group !== undefined && input !== undefined ? projection.group.update({ state }, input) : state
  if (projection.group !== undefined && input !== undefined) {
    projection.groupState = updatedState
    const update = projection.group.buildGroups({ state: updatedState })
    if (update !== null && update !== undefined) {
      groupsChanged = true
      if (update.groups.kind === 'replace') {
        projection.snapshots.clear()
        for (const snapshot of update.groups.snapshots)
          projection.snapshots.set(snapshot.key, snapshot as GroupSnapshot<ConversationGroupData<'chat'>>)
        for (const key of projection.groupSources.keys()) refreshGroup(key)
      } else {
        for (const key of update.groups.removes) {
          projection.snapshots.delete(key)
          refreshGroup(key)
        }
        for (const snapshot of update.groups.upserts) {
          projection.snapshots.set(snapshot.key, snapshot as GroupSnapshot<ConversationGroupData<'chat'>>)
          refreshGroup(snapshot.key)
        }
      }
      if (update.entries !== undefined) projection.groupedEntries = update.entries
    }
  }
  projection.builder.publish?.()
  if (dirty) projection.chatSource.publish()
  for (const source of dirtySources) source.publish()
  if (groupsChanged) {
    projection.groupRevision.set(projection.groupRevision.getSnapshot() + 1)
    projection.groupRevision.publish()
  }
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    'acp-inline-activity': ActivityPresentationRow
  }
}

function NormalizedChat({
  Native,
  props,
  ctx,
  dependencies,
}: {
  Native: ComponentType<EntryProps>
  props: NativeChatProps
  ctx: Context
  dependencies: Dependencies
}): ReactNode {
  const selectedChat = props.useChat(
    (value) => ({ nodes: value.nodes.values(), timeline: value.timeline }),
    (left, right) => left.nodes === right.nodes && left.timeline === right.timeline,
  )
  const original = useMemo(
    () => ({ nodes: { values: () => selectedChat.nodes }, timeline: selectedChat.timeline }) as ChatSnapshot,
    [selectedChat.nodes, selectedChat.timeline],
  )
  const [windows, setWindows] = useState<ReadonlyMap<string, ActivityWindow>>(() => new Map())
  const projectionRef = useRef<ChatProjection | undefined>(undefined)
  const projectionModeRef = useRef<SnapshotSource<number> | undefined>(undefined)
  if (projectionModeRef.current === undefined) projectionModeRef.current = new SnapshotSource(0)
  const projectionModeSource = projectionModeRef.current
  const subscriptionsRef = useRef<ActivityAnchorSubscriptions | undefined>(undefined)
  if (subscriptionsRef.current === undefined) subscriptionsRef.current = new ActivityAnchorSubscriptions()
  const subscriptions = subscriptionsRef.current
  const { anchors, turnByAnchor, signature, liveStep } = useMemo(() => {
    const turnByAnchor = new Map<string, number>()
    let liveStep: string | undefined
    const anchors = new Map(
      selectedChat.nodes.flatMap((node) => {
        const data = activityData(node)
        if (!data) return []
        if (
          node.kind === 'acp-activity' &&
          !data.settled &&
          node.location.kind === 'step' &&
          node.location.step.status === 'open'
        )
          liveStep = fileLinkStep(props.sessionId, node.location.turn.turn, node.location.step.step)
        const key = activityWindowKey(data, props.sessionId)
        if (node.location.kind === 'step') turnByAnchor.set(key, node.location.turn.turn)
        return [[key, data] as const]
      }),
    )
    const signature = JSON.stringify(
      [...anchors].map(([key, data]) => [
        key,
        data.ownerDshSessionId,
        data.promptAnchorMessageId,
        turnByAnchor.get(key),
      ]),
    )
    return { anchors, turnByAnchor, signature, liveStep }
  }, [selectedChat.nodes, props.sessionId])
  useEffect(() => {
    const activeKeys = new Set(anchors.keys())
    const inViewport = activityViewport(props.sessionId)
    setWindows((current) => {
      const next = new Map([...current].filter(([key]) => activeKeys.has(key)))
      return next.size === current.size ? current : next
    })
    subscriptions.reconcile(
      dependencies.journalHub,
      props.sessionId,
      dependencies,
      [...anchors].map(([key, data]) => ({
        key,
        ownerDshSessionId: activityJournalSessionId(data, props.sessionId),
        promptAnchorMessageId: data.promptAnchorMessageId,
        prioritize: () => inViewport(turnByAnchor.get(key) ?? -1),
      })),
      (key, handle) => {
        const rows = handle.snapshot()
        setWindows((current) => {
          const nextWindow = {
            rows: visibleActivityRows(rows, props.sessionId),
            unavailable: !handle.ready() || handle.error() !== undefined,
          }
          const previous = current.get(key)
          if (
            previous !== undefined &&
            previous.unavailable === nextWindow.unavailable &&
            previous.rows.length === nextWindow.rows.length &&
            previous.rows.every((row, index) => row === nextWindow.rows[index])
          )
            return current
          const next = new Map(current)
          next.set(key, nextWindow)
          return next
        })
      },
    )
  }, [signature, props.sessionId, dependencies, subscriptions])
  useEffect(() => () => subscriptions.dispose(), [subscriptions])
  const visibleWindows = useMemo(() => new Map([...windows].filter(([key]) => anchors.has(key))), [windows, signature])
  const view = ctx.uiConversation.views.entries().find((value) => value.target === 'chat')
  const group = ctx.uiConversation.groups.forTarget('chat')
  const hasAcp =
    view !== undefined &&
    [...anchors].some(([key, data]) => {
      if (!data.historicalLookup) return true
      const window = visibleWindows.get(key)
      return window !== undefined && !window.unavailable && window.rows.length > 0
    })
  const committedProjection = projectionRef.current
  const projection = !hasAcp
    ? undefined
    : committedProjection?.view === view && committedProjection.group === group
      ? committedProjection
      : createChatProjection(view!, group)
  const change = useMemo(
    () =>
      projection === undefined ? undefined : stageChatProjection(projection, original, visibleWindows, props.sessionId),
    [projection, original, visibleWindows, props.sessionId],
  )
  useLayoutEffect(() => {
    if (projection !== undefined && change !== undefined) commitChatProjection(projection, change)
    if (projectionRef.current !== projection) {
      projectionRef.current = projection
      projectionModeSource.set(projectionModeSource.getSnapshot() + 1)
      projectionModeSource.publish()
    }
  }, [projection, change])
  const binding = useMemo(() => ({ projectionRef, projectionModeSource }), [])
  const adapters = useProjectedChatHooks(props, binding)
  // Native history rows memoize their flow owner, including forkAt. A journal
  // update must not replace that owner for every already committed reply.
  const forkAt = useMemo(() => {
    const fork = dependencies.forkAt
    const sessionId = props.sessionId
    return fork === undefined ? undefined : (seq: number) => fork(sessionId, seq)
  }, [dependencies.forkAt, props.sessionId])
  const projectedFork =
    hasAcp && forkAt !== undefined && [...anchors.values()].some((data) => !data.historicalLookup) ? forkAt : undefined
  // DSH subscribes to the projection itself. Keep its view mounted while
  // staging journal updates so it never paints the previous snapshot again.
  const content = useMemo(
    () =>
      h(Native, {
        ...props,
        ...adapters,
        ...(projectedFork === undefined ? {} : { forkAt: projectedFork }),
      } as unknown as EntryProps),
    [Native, props, adapters, projectedFork],
  )
  return h(ProjectionContext.Provider, { value: binding }, h(LiveAcpStep.Provider, { value: liveStep }, content))
}

/** Replace only Session data hooks; native viewport behavior stays on the flow. */
function useProjectedChatHooks(props: NativeChatProps, { projectionRef, projectionModeSource }: ProjectionBinding) {
  const nativePropsRef = useRef(props)
  useLayoutEffect(() => {
    nativePropsRef.current = props
  }, [props])
  return useMemo(() => {
    const useChat = (
      selector: (snapshot: ChatSnapshot) => unknown,
      equal?: (left: unknown, right: unknown) => boolean,
    ) => {
      const native = nativePropsRef.current.useChat(
        (snapshot) => selector(projectionRef.current?.chatSource.getSnapshot() ?? snapshot),
        equal,
      )
      useSyncExternalStore(projectionModeSource.subscribe, projectionModeSource.getSnapshot)
      const current = projectionRef.current
      const source = current?.chatSource ?? emptyChatSource
      const snapshot = useSyncExternalStore(source.subscribe, source.getSnapshot)
      return current === undefined ? native : selector(snapshot)
    }
    const useConversation = (
      selector: (snapshot: unknown) => unknown,
      equal?: (left: unknown, right: unknown) => boolean,
    ) => {
      useSyncExternalStore(projectionModeSource.subscribe, projectionModeSource.getSnapshot)
      const current = projectionRef.current
      const chatSource = current?.chatSource ?? emptyChatSource
      useSyncExternalStore(chatSource.subscribe, chatSource.getSnapshot)
      const groupRevision = current?.groupRevision ?? emptyGroupRevisionSource
      useSyncExternalStore(groupRevision.subscribe, groupRevision.getSnapshot)
      return nativePropsRef.current.useConversation((base) => {
        const active = projectionRef.current
        if (active === undefined || base == null) return base == null ? base : selector(base)
        return selector({
          ...base,
          views: {
            ...base.views,
            get: (target: string) =>
              target === 'chat' ? active.chatSource.getSnapshot() : base.views.get(target as 'chat'),
            grouped: (target: string) =>
              target === 'chat'
                ? active.group === undefined
                  ? undefined
                  : active.groupedView
                : base.views.grouped(target),
          },
        })
      }, equal)
    }
    const useChatNode = (key: string, selector?: (node: ChatConversationViewNode | undefined) => unknown) => {
      const nativeSelector =
        selector === undefined
          ? undefined
          : (node: ChatConversationViewNode | undefined) => {
              const current = projectionRef.current
              return selector(current === undefined ? node : current.chatSource.getSnapshot().nodes.get(key))
            }
      const native = nativePropsRef.current.useChatNode(key, nativeSelector as never)
      useSyncExternalStore(projectionModeSource.subscribe, projectionModeSource.getSnapshot)
      const current = projectionRef.current
      const source = current?.chatSource.getSnapshot().nodes.source(key) ?? emptyNodeSource
      const value = useSyncExternalStore(source.subscribe, source.getSnapshot)
      return current === undefined ? native : selector === undefined ? value : selector(value)
    }
    const useChatNodeProcess = (key: string, selector?: (value: unknown) => unknown) => {
      const nativeSelector =
        selector === undefined
          ? undefined
          : (value: unknown) => {
              const current = projectionRef.current
              return selector(
                current === undefined ? value : current.chatSource.getSnapshot().nodes.processSource(key).getSnapshot(),
              )
            }
      const native = nativePropsRef.current.useChatNodeProcess(key, nativeSelector as never)
      useSyncExternalStore(projectionModeSource.subscribe, projectionModeSource.getSnapshot)
      const current = projectionRef.current
      const source = current?.chatSource.getSnapshot().nodes.processSource(key) ?? emptyProcessSource
      const value = useSyncExternalStore(source.subscribe, source.getSnapshot)
      return current === undefined ? native : selector === undefined ? value : selector(value)
    }
    const useChatGroup = (key: string, selector?: (value: unknown) => unknown) => {
      const nativeSelector =
        selector === undefined
          ? undefined
          : (value: unknown) => {
              const current = projectionRef.current
              return selector(
                current === undefined ? value : current.groupedView.groupSource(key as GroupKey).getSnapshot(),
              )
            }
      const native = nativePropsRef.current.useChatGroup(key, nativeSelector as never)
      useSyncExternalStore(projectionModeSource.subscribe, projectionModeSource.getSnapshot)
      const source = projectionRef.current?.groupedView.groupSource(key as GroupKey) ?? emptyGroupSource
      const value = useSyncExternalStore(source.subscribe, source.getSnapshot)
      return projectionRef.current === undefined ? native : selector === undefined ? value : selector(value)
    }
    const useChatNodeBottom = (key: string) => {
      const native = nativePropsRef.current.useChatNodeBottom(key)
      useSyncExternalStore(projectionModeSource.subscribe, projectionModeSource.getSnapshot)
      const source = projectionRef.current?.chatSource.getSnapshot().nodes.bottomSource(key) ?? emptyBottomSource
      const value = useSyncExternalStore(source.subscribe, source.getSnapshot)
      return projectionRef.current === undefined ? native : value
    }
    return { useChat, useConversation, useChatNode, useChatNodeBottom, useChatNodeProcess, useChatGroup }
  }, [projectionRef, projectionModeSource])
}

function NormalizedChatFlow({ Native, props }: { Native: ComponentType<EntryProps>; props: EntryProps }): ReactNode {
  const binding = useContext(ProjectionContext) ?? emptyProjectionBinding
  // Subscribe at the bridge as well as in keyed hooks: the first projection is
  // committed after render, and may not change the flow's owner entries.
  useSyncExternalStore(binding.projectionModeSource.subscribe, binding.projectionModeSource.getSnapshot)
  const adapters = useProjectedChatHooks(props as unknown as NativeChatProps, binding)
  return h(Native, { ...props, ...adapters })
}

export function installAcpAssistantStream(ctx: Context, dependencies: Dependencies): void {
  const localizeForkTool = createForkToolDisplay(() =>
    ctx.locale.resolveText({ en: 'en', zh: 'zh' }) === 'zh' ? 'zh' : 'en',
  )
  composeNativeSlot(
    ctx,
    'conversation.view',
    (entry) => entry.options.id === 'chat',
    (Native, props) =>
      h(NormalizedChat, {
        key: (props as unknown as NativeChatProps).sessionId,
        Native,
        props: props as unknown as NativeChatProps,
        ctx,
        dependencies,
      }),
  )
  composeNativeSlot(
    ctx,
    'conversation.chat.flow',
    () => true,
    (Native, props) => h(NormalizedChatFlow, { Native, props }),
  )
  composeNativeSlot(
    ctx,
    'conversation.session.header',
    ownsNativeHeaderViews,
    (Native, props) => h(Native, props),
    (entry) =>
      nativeHeaderViewRegistration(entry, () =>
        ctx.slots.entriesOfSlot('conversation.view').some((view) => view.registrant === 'acp-stats-usage'),
      ),
  )
  // A shared Host persists a single message. Resolve its ACP copy in the viewer's
  // locale whenever DSH renders the failure, including when reopening a side chat.
  composeNativeSlot(
    ctx,
    'conversation.chat.node',
    (entry) => entry.options.key === 'turn-error',
    (Native, props) => {
      const { node, t } = props as unknown as ChatNodeViewProps<'turn-error'>
      const { code, message } = node.data
      if (!code?.startsWith('ACP_')) return h(Native, props)
      const copy = forkDisplayCopy(code, message)
      const summary = copy
        ? ctx.locale.resolveText(copy)
        : acpFailureSummary(code, message, ctx.locale.resolveText({ en: 'en', zh: 'zh' }) === 'zh')
      // Preserve DSH's native status and expandable diagnostic. The override
      // belongs only to this error row, never to the app's locale registry.
      const translate: typeof t = (key, params) =>
        key === 'message.failureWithAction' && summary ? summary : t(key, params)
      return h(Native, {
        ...props,
        t: translate,
        ...(copy && { node: { ...node, data: { ...node.data, message: summary } } }),
      })
    },
  )
  // Native tool nodes still use the native Tool tree. Only their sidecar detail
  // loader/inspector and external-child navigation belong to ACP.
  composeNativeSlot(
    ctx,
    'conversation.chat.node',
    (entry) => entry.options.key === 'tool-call',
    (Native, props) => {
      const owner = props as unknown as ChatNodeViewProps<'tool-call'> & PropsRenderFactories
      const row = (owner.node.data as { acpActivity?: ActivityPresentationRow }).acpActivity
      if (row !== undefined)
        return h(ActivityRow, {
          ...dependencies,
          row,
          openFile: owner.openFile,
          useDisclosure: owner.useDisclosure,
          renderTool: (full, useDisclosure) =>
            renderNativeActivityTool({ ...owner, useDisclosure }, full, dependencies.t),
        })
      const { node } = owner
      const root = localizeForkTool(node.data.root)
      return h(Native, root === node.data.root ? props : { ...props, node: { ...node, data: { ...node.data, root } } })
    },
  )
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.node',
        key: 'acp-inline-activity',
        locale: 'acpActivity',
      },
      (props: Omit<ChatNodeViewProps<'acp-inline-activity'>, 't'>) =>
        h(ActivityRow, {
          ...dependencies,
          row: props.node.data,
          openFile: props.openFile,
          useDisclosure: props.useDisclosure,
        }),
    ),
  )
  // Standalone ACP markers remain the fallback for unavailable journals or turns
  // with no assistant message. They must not suppress their own activity rows.
}
