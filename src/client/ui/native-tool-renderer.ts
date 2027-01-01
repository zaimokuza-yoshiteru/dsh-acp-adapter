import { createContext, createElement as h, Fragment, useContext, useLayoutEffect, useMemo } from 'react'
import type { ComponentType, FragmentInstance, ReactNode } from 'react'
import type {} from 'react-dom' // supplies the DOM methods on React's FragmentInstance
import type { Context } from '@deepseek-ai/cordis'
import type {
  ChatNodeViewProps,
  ChatNodeOwnerProps,
  ChatConversationViewNode,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'

type NativeOwner = ChatNodeOwnerProps &
  Pick<ChatNodeViewProps, 'useDisclosure' | 'useGroupAction' | 'usePresentation'> & {
    node: ChatConversationViewNode
  }
export type NativeToolOwner = NativeOwner & { node: ChatNodeViewProps<'tool-call'>['node'] }
/** Copy for one ACP card whose result omitted output. Kept outside tool data
 * so native copy controls and persisted results retain their exact payload. */
export const NativeTerminalOutputNotice = createContext<string | undefined>(undefined)
export function nativeOwner(props: NativeOwner): NativeOwner {
  const {
    useDisclosure,
    useGroupAction,
    usePresentation,
    groupPart,
    cwd,
    openFile,
    inspectCall,
    inspectRequest,
    forkAt,
    loadImage,
    turnProcess,
    node,
  } = props
  return {
    useDisclosure,
    useGroupAction,
    usePresentation,
    ...(groupPart === undefined ? {} : { groupPart }),
    cwd,
    openFile,
    inspectCall,
    inspectRequest,
    forkAt,
    loadImage,
    turnProcess,
    node,
  }
}
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    'acp.native-tool': { scope: 'session'; props: NativeToolOwner }
  }
}

export type EntryProps = Record<string, unknown> & {
  renderSlot?: (key: string, owner: unknown, options?: unknown) => ReactNode
  renderSlotChain?: (key: string, owner: unknown, options?: unknown) => ReactNode
}
// Slot names and registrations come from the live native registry. Keep the
// erased bridge here; callers still pass the public Tool-call owner contract.
type Registration = Record<string, unknown>
type Register = (options: Registration, component: ComponentType<EntryProps>) => () => void

/** Preserve pinned DSH's semantic DOM anchors while private slots keep their
 * registry identities. DSH currently derives data-slot from the dispatch key;
 * its public render options expose no separate DOM name. This adapter depends
 * on that renderer detail and never changes dispatch, declarations or owners.
 * @param document - document receiving this native composition.
 * @param aliases - private dispatch keys owned by one mount and their native names.
 * @returns layout flushing and lifetime cleanup for this mount's observer.
 */
export function observeNativeSlotAnchors(document: Document, aliases: ReadonlyMap<string, string>) {
  let disposed = false
  let initialized = false
  const correctElement = (element: Element): void => {
    const name = aliases.get(element.getAttribute('data-slot') ?? '')
    if (name !== undefined) element.setAttribute('data-slot', name)
  }
  const correctSubtree = (node: Node): void => {
    if (node.nodeType !== 1) return
    const element = node as Element
    correctElement(element)
    if (!element.firstElementChild) return
    for (const child of element.querySelectorAll('[data-slot^="acp.native."]')) correctElement(child)
  }
  const correct = (records: readonly MutationRecord[]): void => {
    if (disposed || !aliases.size) return
    for (const record of records) {
      if (!record.target.isConnected) continue
      if (record.type === 'attributes') correctElement(record.target as Element)
      else for (const node of record.addedNodes) correctSubtree(node)
    }
  }
  const Observer = document.defaultView?.MutationObserver ?? MutationObserver
  const observer = new Observer(correct)
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-slot'],
  })
  return {
    flush(): void {
      if (disposed) return
      if (!initialized) {
        initialized = true
        correctSubtree(document.documentElement)
      }
      correct(observer.takeRecords())
    },
    dispose(): void {
      disposed = true
      observer.disconnect()
    },
  }
}

// Only wrap the stock winner. A higher priority third-party entry keeps the
// cell, even if installed after us. List ids and keyed slots are independent.
export function composeStockSlot(
  ctx: Context,
  slot:
    | 'conversation.view'
    | 'conversation.chat.node'
    | 'conversation.input.permission'
    | 'conversation.input.overlay'
    | 'conversation.input.dock'
    | 'sidebar.right.pane.tab',
  module: string,
  cell: { id?: string | undefined; key?: string },
  registrant: string,
  wrap: (Native: ComponentType<EntryProps>, props: EntryProps) => ReactNode,
): void {
  const matches = (entry: StoredEntry) => entry.options.id === cell.id && entry.options.key === cell.key
  composeNativeSlot(
    ctx,
    slot,
    (entry) => {
      if (entry.module !== module || !matches(entry) || (entry.options.priority ?? 0) !== 0) return false
      const winner = ctx.slots.entriesOfSlot(slot).find(matches)
      return (
        (winner === entry || winner?.registrant === registrant) &&
        ctx.slots
          .entries(slot)
          .every(
            (row) => !matches(row) || row === entry || row.registrant === registrant || (row.options.priority ?? 0) > 0,
          )
      )
    },
    wrap,
    () => ({ priority: -Number.MIN_VALUE }),
    registrant,
  )
}

const sameCell = (left: StoredEntry, right: StoredEntry) =>
  left.options.id === right.options.id && left.options.key === right.options.key

/** DSH keeps failed entries registered. Remember retirements while our wrapper
 * shadows its source; never retire another registration that reuses its key. */
function followNativeEntry(
  ctx: Context,
  name: string,
  registrant: string,
  select: (entry: StoredEntry) => boolean,
  mount: (entry: StoredEntry) => () => void,
) {
  ctx.slots.inject(name as never, () => {
    let current: StoredEntry | undefined
    let release: (() => void) | undefined
    const retired = new WeakSet<object>()
    const sync = (): void => {
      const winners = ctx.slots.entriesOfSlot(name as never)
      const next = ctx.slots.entries(name as never).find((entry) => {
        if (entry.registrant === registrant || retired.has(entry) || !select(entry)) return false
        const winner = winners.find((item) => sameCell(item, entry))
        // A registration ahead of the winner already abdicated before we
        // subscribed. Entries behind it can still supply our wrapper or a
        // replacement header that borrows the native navigation hooks.
        if (winner && (winner.options.priority ?? 0) <= (entry.options.priority ?? 0)) return true
        retired.add(entry)
        return false
      })
      if (next === current) return
      const oldRelease = release
      release = undefined
      current = next
      oldRelease?.()
      if (next) release = mount(next)
    }
    const unsubscribe = ctx.slots.subscribe(name as never, sync)
    const stopErrors = ctx.slots.onEntryError?.((key, entry, _error, info) => {
      if (key === name && info.abdicated) retired.add(entry)
    })
    const stop = () => {
      unsubscribe()
      stopErrors?.()
      release?.()
    }
    try {
      sync()
      return stop
    } catch (error) {
      stop()
      throw error
    }
  })
}

/** Shadow a native entry through the public slot API, preserving its full tree. */
export function composeNativeSlot(
  ctx: Context,
  name: string,
  select: (entry: StoredEntry) => boolean,
  wrap: (Native: ComponentType<EntryProps>, props: EntryProps) => ReactNode,
  registration?: (entry: StoredEntry) => Record<string, unknown>,
  registrant = 'acp-chat-normalization',
): void {
  followNativeEntry(ctx, name, registrant, select, (entry) => {
    // Retired registrations still reserve their priority, even when no float
    // fits between them and the elected source. Clear those ranks, but stay
    // behind an active replacement that borrows the native header.
    const matches = (row: StoredEntry) => sameCell(row, entry)
    const cell = ctx.slots.entries(name as never).filter(matches)
    const winner = ctx.slots.entriesOfSlot(name as never).find(matches)
    const rank = (winner === entry ? cell[0] : entry)?.options.priority ?? 0
    const before = cell.findLast((row) => (row.options.priority ?? 0) < rank)
    const previous = before ? (before.options.priority ?? 0) : -Infinity
    const priority = previous >= rank - 1 ? (previous + rank) / 2 : rank - 1
    return mountNativeEntry(ctx, entry, name, {
      registration: { priority, registrant, ...registration?.(entry) },
      wrap,
    })
  })
}

/** Compose a registered native component with its complete injection and child tree. */
export function mountNativeEntry(
  ctx: Context,
  entry: StoredEntry,
  destination: string,
  options: {
    factory?: boolean
    registration?: Record<string, unknown>
    wrap?: (Native: ComponentType<EntryProps>, props: EntryProps) => ReactNode
  } = {},
): () => void {
  const mountId = [...crypto.getRandomValues(new Uint32Array(4))].map((value) => value.toString(16)).join('-')
  let generation = 0
  const register = ctx.slots.register.bind(ctx.slots) as unknown as Register
  const factory = ctx.slots.registerFactory.bind(ctx.slots) as unknown as Register
  const sourceEntries = (name: string) => ctx.slots.entriesOfSlot(name as never)
  const semanticAliases = new Map<string, string>()
  const page = typeof document !== 'undefined' && Object.keys(entry.children ?? {}).length ? document : undefined
  const anchors = page && observeNativeSlotAnchors(page, semanticAliases)
  const renderedPages = new Map<Document, { anchors: ReturnType<typeof observeNativeSlotAnchors>; uses: number }>()
  let active = true
  // A script-isolated registration and its rendered outlet may live in different documents.
  // React's Fragment ref identifies the committed mount without a DOM child that would break :empty.
  const bindRenderedPage = (fragment: FragmentInstance | null) => {
    const root = fragment?.getRootNode()
    if (!active || !root || !('nodeType' in root) || root.nodeType !== 9 || root === page) return
    const owner = root as Document
    let binding = renderedPages.get(owner)
    if (!binding) {
      binding = { anchors: observeNativeSlotAnchors(owner, semanticAliases), uses: 0 }
      renderedPages.set(owner, binding)
    }
    binding.uses++
    binding.anchors.flush()
    return () => {
      if (--binding.uses === 0) {
        binding.anchors.dispose()
        renderedPages.delete(owner)
      }
    }
  }
  const flushAnchors = () => {
    anchors?.flush()
    for (const binding of renderedPages.values()) binding.anchors.flush()
  }
  const retireAnchors = () => {
    active = false
    anchors?.dispose()
    for (const binding of renderedPages.values()) binding.anchors.dispose()
    renderedPages.clear()
  }
  const mount = (entry: StoredEntry, destination: string, root: boolean): (() => void) => {
    const aliases = new Map(
      Object.keys(entry.children ?? {}).map((key) => [key, `acp.native.${mountId}.${++generation}.${key}`]),
    )
    for (const [name, alias] of aliases) semanticAliases.set(alias, name)
    const Native = entry.component as ComponentType<EntryProps>
    const Component = (props: EntryProps): ReactNode => {
      useLayoutEffect(flushAnchors)
      const outputNotice = useContext(NativeTerminalOutputNotice)
      const sourceTranslate = props.t
      const translate = useMemo(
        () =>
          outputNotice !== undefined && entry.locale === 'conversation' && typeof sourceTranslate === 'function'
            ? (key: unknown, ...args: unknown[]) =>
                key === 'terminal.noOutput' ? outputNotice : sourceTranslate(key, ...args)
            : sourceTranslate,
        [outputNotice, sourceTranslate],
      )
      const renderSlot = useMemo(
        () =>
          props.renderSlot === undefined
            ? undefined
            : (key: string, owner: unknown, options?: unknown) =>
                props.renderSlot!(aliases.get(key) ?? key, owner, options),
        [props.renderSlot],
      )
      const renderSlotChain = useMemo(
        () =>
          props.renderSlotChain === undefined
            ? undefined
            : (key: string, owner: unknown, options?: unknown) =>
                props.renderSlotChain!(aliases.get(key) ?? key, owner, options),
        [props.renderSlotChain],
      )
      const render =
        root && options.wrap !== undefined
          ? options.wrap
          : (component: ComponentType<EntryProps>, value: EntryProps) => h(component, value)
      const node = render(Native, {
        ...props,
        ...(translate === sourceTranslate ? {} : { t: translate }),
        ...(renderSlot === undefined
          ? {}
          : {
              renderSlot,
            }),
        ...(renderSlotChain === undefined
          ? {}
          : {
              renderSlotChain,
            }),
      })
      return root && page ? h(Fragment, { ref: bindRenderedPage }, node) : node
    }
    const registration = {
      name: destination,
      ...(root && options.factory
        ? { scope: 'session' }
        : { ...entry.options, ...(entry.select === undefined ? {} : { select: entry.select }) }),
      ...(entry.inject === undefined ? {} : { inject: entry.inject }),
      ...(entry.store === undefined ? {} : { store: entry.store }),
      ...(entry.locale === undefined ? {} : { locale: entry.locale }),
      ...(entry.children === undefined
        ? {}
        : {
            children: Object.fromEntries(
              Object.entries(entry.children).map(([key, spec]) => [aliases.get(key)!, spec]),
            ),
          }),
    }
    const releases: VoidFunction[] = []
    const close = () => {
      flushAnchors()
      for (const release of releases.splice(0).reverse()) release()
      for (const alias of aliases.values()) semanticAliases.delete(alias)
    }
    try {
      releases.push(
        (root && options.factory ? factory : register)(
          { ...registration, ...(root ? options.registration : {}) },
          Component,
        ),
      )
      for (const [source, target] of aliases) {
        const mounted = new Map<StoredEntry, () => void>()
        const sync = () => {
          const entries = sourceEntries(source)
          for (const [old, release] of mounted)
            if (!entries.includes(old)) {
              release()
              mounted.delete(old)
            }
          for (const next of entries) if (!mounted.has(next)) mounted.set(next, mount(next, target, false))
        }
        const unsubscribe = ctx.slots.subscribe(source as never, sync)
        // A sibling or a nested registration can fail during the first sync.
        releases.push(() => {
          unsubscribe()
          for (const release of mounted.values()) release()
        })
        sync()
      }
      return close
    } catch (error) {
      close()
      throw error
    }
  }
  let release: () => void
  try {
    release = mount(entry, destination, true)
  } catch (error) {
    retireAnchors()
    throw error
  }
  return () => {
    retireAnchors()
    semanticAliases.clear()
    release()
  }
}

/** Reuse the registered native Tool tree including its injected hooks, stores,
 * locale and third-party child renderers. Factories cannot redeclare an existing
 * slot, so give this presentation-only occurrence its own declaration names.
 * No component, classifier, CSS, execution event or approval is copied.
 */
export function installNativeToolRenderer(ctx: Context): void {
  followNativeEntry(
    ctx,
    'conversation.chat.node',
    'acp-chat-normalization',
    (entry) => entry.options.key === 'tool-call',
    (entry) => mountNativeEntry(ctx, entry, 'acp.native-tool', { factory: true }),
  )
}
