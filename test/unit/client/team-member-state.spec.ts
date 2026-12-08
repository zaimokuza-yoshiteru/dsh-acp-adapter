import { afterEach, expect, it, vi } from 'vitest'
const hooks = vi.hoisted(() => ({
  active: false,
  index: 0,
  values: [] as unknown[],
  effects: [] as (() => unknown)[],
}))
const modalKeyboard = vi.hoisted(() => ({
  close: vi.fn(),
  guards: vi.fn(() => false),
  dispose: vi.fn(),
}))
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: { ...props, ...(children.length === 0 ? {} : { children }) },
  }),
  useState: (initial: unknown) => {
    const value = typeof initial === 'function' ? (initial as () => unknown)() : initial
    if (!hooks.active) return [value, () => {}]
    const index = hooks.index++
    if (!(index in hooks.values)) hooks.values[index] = value
    return [
      hooks.values[index],
      (next: unknown) => {
        hooks.values[index] =
          typeof next === 'function' ? (next as (old: unknown) => unknown)(hooks.values[index]) : next
      },
    ]
  },
  useEffect: (effect: () => unknown) => {
    if (hooks.active) hooks.effects.push(effect)
  },
  useRef: (current: unknown) => ({ current }),
  useMemo: (factory: () => unknown) => factory(),
  useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
}))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: 'Button',
  Modal: 'Modal',
  StateDot: 'StateDot',
  closeTopModal: modalKeyboard.close,
  observeComposition: () => ({ guards: modalKeyboard.guards, dispose: modalKeyboard.dispose }),
}))
vi.mock('../../../src/client/ui/AgentSessionMenu.ts', () => ({ AgentSessionMenu: 'AgentSessionMenu' }))
vi.mock('../../../src/client/ui/TeamMemberModelControl.ts', () => ({
  TeamMemberModelControl: 'TeamMemberModelControl',
}))
import {
  AcpTeamManagement,
  AcpTeamManagementAction,
  AcpTeamManagementOverlay,
  TeamInteractionSetting,
} from '../../../src/client/ui/AcpTeamManagement.ts'
import { projectionRevision } from '../../../src/client/ui/team-projection.ts'
import type { AcpTeamMemberView } from '../../../src/client/data/acp-remote.ts'

afterEach(() => {
  hooks.active = false
  hooks.index = 0
  hooks.values = []
  hooks.effects = []
  modalKeyboard.close.mockClear()
  modalKeyboard.guards.mockReset().mockReturnValue(false)
  modalKeyboard.dispose.mockClear()
  vi.unstubAllGlobals()
})
type Node = { type: string | ((props: unknown) => unknown); props: Record<string, unknown> }
function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'type' in value && 'props' in value
}
function flatten(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(flatten)
  if (!isNode(value)) return []
  if (typeof value.type === 'function') return flatten(value.type(value.props))
  return [value, ...flatten(value.props.children), ...flatten(value.props.footer)]
}
const member: AcpTeamMemberView = {
  sessionId: 'member',
  name: 'worker/reviewer',
  profileId: 'codex',
  status: 'inactive',
  model: null,
  description: null,
}
function render(running: boolean | undefined, granted = true, members = [member]) {
  const state = {
    projectionsBySession: {},
    byId: Object.fromEntries(members.map(({ sessionId }) => [sessionId, { running }])),
  }
  const runtimeFacts = JSON.stringify(members.map(({ sessionId }) => [sessionId, running, undefined]))
  hooks.active = true
  hooks.index = 0
  hooks.values = [
    0,
    {
      revision: JSON.stringify([projectionRevision('lead' as never, {}), JSON.stringify([[null, null]])]),
      runtimeRevision: JSON.stringify([runtimeFacts, ...members.map(({ sessionId }) => [sessionId, undefined])]),
      members,
    },
    false,
    false,
  ]
  const closeManagement = vi.fn()
  const tree = AcpTeamManagement({
    sessionId: 'lead',
    useSessions: (select: (value: unknown) => unknown) => select(state),
    useSessionAccess: () => granted,
    status: { subscribe: () => () => {}, getSnapshot: () => new Map() },
    t: (key: string) => key,
    remote: {},
    streamFactory: {},
    isCurrent: () => true,
    interruptMember: vi.fn(),
    loadMembers: async () => members,
    closeManagement,
    sessionAccessSource: () => ({ subscribe: () => () => {}, getSnapshot: () => granted }),
  } as never)
  hooks.active = false
  const nodes = flatten(tree)
  const modals = nodes.filter((node) => node.type === 'Modal')
  expect(modals).toHaveLength(1)
  return { nodes, modal: modals[0]!, closeManagement }
}

it('uses a native Modal and leaves member navigation and descriptions to the native catalog', () => {
  const { nodes, modal, closeManagement } = render(false)
  expect(modal.props).toMatchObject({ open: true, title: 'teamManage', closeLabel: 'teamManageClose' })
  const close = modal.props.onClose as () => void
  close()
  expect(closeManagement).toHaveBeenCalledOnce()
  expect(nodes.some((node) => node.props['data-acp-team-panel'] === '')).toBe(true)
  expect(
    nodes.some(
      (node) =>
        node.type === 'Button' && Array.isArray(node.props.children) && node.props.children.includes(member.name),
    ),
  ).toBe(false)
  expect(nodes.find((node) => node.type === 'StateDot')?.props.state).toBe('idle')
  expect(nodes.find((node) => node.type === 'TeamMemberModelControl')?.props.member).toMatchObject({
    name: 'worker/reviewer',
  })
})

it('offers one team-wide interrupt in the dialog footer and keeps batch mode inside each profile', () => {
  const { nodes, modal } = render(true, true, [member, { ...member, sessionId: 'other', profileId: 'devin' }])
  const isInterrupt = (node: Node) =>
    node.type === 'Button' && Array.isArray(node.props.children) && node.props.children.includes('teamInterruptAll')
  expect(nodes.filter(isInterrupt)).toHaveLength(1)
  expect(flatten(modal.props.footer).some(isInterrupt)).toBe(true)
  const groups = nodes.filter((node) => 'data-acp-mode-group' in node.props)
  expect(groups).toHaveLength(2)
  for (const group of groups) {
    expect(flatten(group.props.children).find((node) => node.props.label === 'teamBatchMode')).toBeDefined()
    expect(flatten(group.props.children).some(isInterrupt)).toBe(false)
  }
})

it('requires known runtime state and current target permission before offering interruption', () => {
  for (const [running, granted, expectedDisabled] of [
    [true, true, false],
    [true, false, true],
    [false, true, true],
    [undefined, true, true],
  ] as const) {
    const { nodes } = render(running, granted)
    const interrupt = nodes.find(
      (node) => Array.isArray(node.props.children) && node.props.children.includes('teamInterruptAll'),
    )!
    expect(interrupt.props.disabled).toBe(expectedDisabled)
    expect(nodes.find((node) => node.type === 'StateDot')?.props.state).toBe(running ? 'ongoing' : 'idle')
    expect(
      nodes.some(
        (node) =>
          Array.isArray(node.props.children) &&
          node.props.children.includes(
            running === undefined ? 'teamStatusunknown' : running ? 'teamStatusrunning' : 'teamStatusinactive',
          ),
      ),
    ).toBe(true)
    expect(nodes.find((node) => node.type === 'TeamMemberModelControl')?.props.sessionReady).toBe(false)
  }
})

it('gives the native foreground Modal Escape before the catalog while preserving menus and IME', () => {
  const ownerDocument = {}
  vi.stubGlobal('document', ownerDocument)
  const { modal } = render(false)
  const releaseComposition = hooks.effects[0]!() as () => void
  const capture = modal.props.onKeyDownCapture as (event: unknown) => void
  const event = (overrides = {}) => ({
    key: 'Escape',
    defaultPrevented: false,
    nativeEvent: {},
    currentTarget: { ownerDocument },
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides,
  })
  const escape = event()
  capture(escape)
  expect(modalKeyboard.close).toHaveBeenCalledExactlyOnceWith(ownerDocument)
  expect(escape.preventDefault).toHaveBeenCalledOnce()
  expect(escape.stopPropagation).toHaveBeenCalledOnce()
  modalKeyboard.close.mockClear()

  for (const skipped of [
    event({ defaultPrevented: true }), // Native menu document-capture handler already owns it.
    event({ key: 'Tab' }),
    event({ ctrlKey: true }),
    event({ altKey: true }),
    event({ metaKey: true }),
    event({ shiftKey: true }),
  ]) {
    capture(skipped)
    expect(skipped.preventDefault).not.toHaveBeenCalled()
    expect(skipped.stopPropagation).not.toHaveBeenCalled()
  }
  // The native observer also guards a late closing key after compositionend,
  // when KeyboardEvent.isComposing alone would already be false.
  modalKeyboard.guards.mockReturnValue(true)
  const composing = event({ nativeEvent: { isComposing: false } })
  capture(composing)
  expect(composing.preventDefault).not.toHaveBeenCalled()
  modalKeyboard.guards.mockReturnValue(false)
  capture(event({ repeat: true }))
  expect(modalKeyboard.close).not.toHaveBeenCalled()
  releaseComposition()
  expect(modalKeyboard.dispose).toHaveBeenCalledOnce()
})

it('offers settings for ACP descendants under a native root without a Team enabled projection', async () => {
  hooks.active = true
  const openManagement = vi.fn()
  const loadMembers = vi.fn(async () => [member])
  const props = {
    sessionId: 'native-root',
    useSessions: (select: (value: unknown) => unknown) => select({ projectionsBySession: {} }),
    loadMembers,
    status: { subscribe: () => () => {}, getSnapshot: () => new Map() },
    openManagement,
    t: (key: string) => key,
  }
  const renderAction = () => {
    hooks.index = 0
    return AcpTeamManagementAction(props as never)
  }
  expect(renderAction()).toBeNull()
  hooks.effects.shift()!()
  await vi.waitFor(() => expect(hooks.values[0]).toEqual({ sessionId: 'native-root', visible: true }))
  const button = flatten(renderAction()).find(
    (node) => node.type === 'button' && node.props['data-row-part'] === 'body',
  )!
  ;(button.props.onClick as () => void)()
  expect(openManagement).toHaveBeenCalledExactlyOnceWith('native-root')
  expect(loadMembers).toHaveBeenCalledExactlyOnceWith('native-root')
})

it('loads the root preference before any members and rechecks its write permission on change', async () => {
  const view = { interaction: null, defaultInteraction: 'members', availableBeforeMembers: true }
  const remote = {
    teamInteraction: vi.fn(async () => ({ ok: true, value: view })),
    setTeamInteraction: vi.fn(async (_id: string, interaction: string | null) => ({
      ok: true,
      value: { ...view, interaction },
    })),
  }
  let writable = true
  const read = () => {
    hooks.active = true
    hooks.index = 0
    return flatten(
      TeamInteractionSetting({
        sessionId: 'lead',
        remote,
        isCurrent: () => true,
        useSessionAccess: () => true,
        sessionAccessSource: (_id: string, action: string) => ({
          getSnapshot: () => action === 'dshAcp/teamInteraction' || writable,
        }),
        refresh: 0,
        t: (key: string) => key,
      } as never),
    ).find((node) => node.type === 'select')
  }
  read()
  hooks.effects.shift()!()
  await vi.waitFor(() => expect(hooks.values[0]).toEqual(view))
  const menu = read()!
  expect(menu.props.value).toBe('')
  const select = menu.props.onChange as (event: { currentTarget: { value: string } }) => void
  writable = false
  select({ currentTarget: { value: 'team' } })
  expect(remote.setTeamInteraction).not.toHaveBeenCalled()
  writable = true
  select({ currentTarget: { value: 'interactive' } })
  await vi.waitFor(() => expect(hooks.values[0]).toMatchObject({ interaction: 'interactive' }))
  ;(read()!.props.onChange as typeof select)({ currentTarget: { value: '' } })
  await vi.waitFor(() => expect(hooks.values[0]).toEqual(view))
  expect(remote.setTeamInteraction.mock.calls).toEqual([
    ['lead', 'interactive'],
    ['lead', null],
  ])
})

it.each([
  ['native-only', undefined, false],
  ['configured root before first member', undefined, true],
  ['restricted', 'remote-access/denied', false],
  ['catalog unavailable', 'gateway/internal-error', true],
] as const)('offers team settings only for a relevant root or a recoverable read: %s', async (label, code, visible) => {
  hooks.active = true
  AcpTeamManagementAction({
    sessionId: 'lead',
    useSessions: (select: (value: unknown) => unknown) => select({ projectionsBySession: {} }),
    status: { subscribe: () => () => {}, getSnapshot: () => new Map() },
    loadMembers: async () => {
      if (code !== undefined) throw Object.assign(new Error('read failed'), { code })
      return []
    },
    preferenceAvailable: async () => label === 'configured root before first member',
    openManagement: vi.fn(),
    t: (key: string) => key,
  } as never)
  hooks.effects.shift()!()
  await vi.waitFor(() => expect(hooks.values[0]).toEqual({ sessionId: 'lead', visible }))
})

it('does not publish an action after its catalog contribution has unmounted', async () => {
  hooks.active = true
  let finish!: (members: AcpTeamMemberView[]) => void
  AcpTeamManagementAction({
    sessionId: 'lead',
    useSessions: (select: (value: unknown) => unknown) => select({ projectionsBySession: {} }),
    status: { subscribe: () => () => {}, getSnapshot: () => new Map() },
    loadMembers: () =>
      new Promise((resolve) => {
        finish = resolve
      }),
    openManagement: vi.fn(),
    t: (key: string) => key,
  } as never)
  const cleanup = hooks.effects.shift()!() as () => void
  cleanup()
  finish([member])
  await Promise.resolve()
  expect(hooks.values[0]).toBeNull()
})

it('binds the dialog to its requested root independently of the menu contribution', () => {
  const props = { useManagementRequest: (select: (id: string | null) => unknown) => select('lead') }
  const node = AcpTeamManagementOverlay(props as never) as Node
  expect(node.type).toBe(AcpTeamManagement)
  expect(node.props.sessionId).toBe('lead')
  expect(
    AcpTeamManagementOverlay({ useManagementRequest: (select: (id: null) => unknown) => select(null) } as never),
  ).toBeNull()
})
