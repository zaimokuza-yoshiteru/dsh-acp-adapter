import { afterEach, expect, it, vi } from 'vitest'
import { en, zh, type AcpLocaleKey } from '../../../src/client/ui/locales.ts'
const hooks = vi.hoisted(() => ({
  active: false,
  index: 0,
  values: [] as unknown[],
  effects: [] as (() => unknown)[],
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
vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({ IconChevronRightOutlineRegular: 'Chevron' }))
import {
  AcpDelegationOption,
  AcpDelegationPane,
  TeamInteractionSetting,
} from '../../../src/client/ui/AcpTeamManagement.ts'

afterEach(() => {
  hooks.active = false
  hooks.index = 0
  hooks.values = []
  hooks.effects = []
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
        useProjection: () => false,
        sessionAccessSource: (_id: string, action: string) => ({
          getSnapshot: () => action === 'dshAcp/teamInteraction' || writable,
        }),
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
  [false, 'Global · Lead only', '沿用全局设置 · 仅主会话', 'teamBackgroundLeadHint'],
  [true, 'Global · Background', '沿用全局设置 · 后台运行', 'delegationInputHint'],
  [undefined, 'Global · Depends on Teams', '沿用全局设置 · 视团队模式而定', 'delegationTeamHint'],
] as const)(
  'shows the effective inherited background setting when Agent Teams is %s',
  (enabled, english, chinese, hint) => {
    hooks.active = true
    for (const [dictionary, label] of [
      [en, english],
      [zh, chinese],
    ] as const) {
      const render = (interaction: 'team' | null) => {
        hooks.index = 0
        hooks.values = [{ interaction, defaultInteraction: 'team', availableBeforeMembers: true }]
        return flatten(
          TeamInteractionSetting({
            sessionId: 'lead',
            useSessionAccess: () => true,
            useProjection: (key: string, select: (value: unknown) => unknown) => {
              expect(key).toBe('agentTeam')
              return select(enabled === undefined ? undefined : { enabled })
            },
            t: (key: AcpLocaleKey, params?: { mode: string }) => dictionary[key].replace('{mode}', params?.mode ?? ''),
          } as never),
        )
      }
      const inherited = render(null)
      expect(inherited.find((node) => node.type === 'select')?.props.value).toBe('')
      expect(inherited.find((node) => node.type === 'option' && node.props.value === '')?.props.children).toEqual([
        label,
      ])
      expect(inherited.find((node) => node.type === 'p')?.props.children).toEqual([dictionary[hint]])
      const explicit = render('team')
      expect(explicit.find((node) => node.type === 'select')?.props.value).toBe('team')
      expect(explicit.find((node) => node.type === 'option' && node.props.value === 'team')?.props.children).toEqual([
        dictionary.teamInputBackground,
      ])
      expect(explicit.find((node) => node.type === 'p')?.props.children).toEqual([dictionary.delegationInputHint])
    }
  },
)

it.each([
  ['native-only', undefined, false],
  ['configured root before first member', undefined, true],
  ['native lead with ACP descendants', undefined, true],
  ['restricted', 'remote-access/denied', false],
  ['catalog unavailable', 'gateway/internal-error', true],
  ['child', undefined, false],
  ['no read access', undefined, false],
] as const)('shows delegation options only for eligible roots: %s', async (label, code, visible) => {
  hooks.active = true
  const remote = {
    teamInteraction: vi.fn(async () => ({
      ok: true,
      value: { availableBeforeMembers: label === 'configured root before first member' },
    })),
  }
  const loadMembers = vi.fn(async () => {
    if (code !== undefined) throw Object.assign(new Error('read failed'), { code })
    return label === 'native lead with ACP descendants' ? [{}] : []
  })
  const openPane = vi.fn()
  const render = () => {
    hooks.index = 0
    return AcpDelegationOption({
      sessionId: 'lead',
      remote,
      loadMembers,
      openPane,
      useProjection: () => undefined,
      owns: () => false,
      useSessionAccess: () => label !== 'no read access',
      useSession: (select: (value: unknown) => unknown) => select({ subagent: label === 'child' ? {} : null }),
      useSessions: (select: (value: unknown) => unknown) => select({ byId: {} }),
      t: (key: string) => key,
    } as never) as Node | null
  }
  expect(render()).toBeNull()
  hooks.effects.shift()!()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const option = render()
  expect(!!option).toBe(visible)
  if (label === 'configured root before first member' || label === 'child' || label === 'no read access')
    expect(loadMembers).not.toHaveBeenCalled()
  if (label === 'child' || label === 'no read access') expect(remote.teamInteraction).not.toHaveBeenCalled()
  if (option) {
    expect(option.props['data-model-menu-pane']).toBe('acp-delegation')
    ;(option.props.onClick as () => void)()
    expect(openPane).toHaveBeenCalledWith({ key: 'acp-delegation', title: 'teamDelegation' })
  }
})

it('opens the native global settings only on request and closes all controls on lost access', () => {
  const openModels = vi.fn()
  const dismiss = vi.fn()
  const props = { sessionId: 'lead', useSessionAccess: () => true, t: (key: string) => key, openModels, dismiss }
  const pane = AcpDelegationPane(props as never) as Node
  expect(openModels).not.toHaveBeenCalled()
  const button = (pane.props.children as Node[])[0]!
  ;(button.props.onClick as () => void)()
  expect(dismiss).toHaveBeenCalledOnce()
  expect(openModels).toHaveBeenCalledOnce()
  expect(AcpDelegationPane({ ...props, useSessionAccess: () => false } as never)).toBeNull()
})

it('dismisses an open DSH pane when its native owner disappears and leaves closed panes alone', () => {
  hooks.active = true
  const owner = new AbortController()
  const render = (dismiss: () => void) => {
    AcpDelegationPane({
      sessionId: 'lead',
      ownerSignal: owner.signal,
      useSessionAccess: () => true,
      t: (key: string) => key,
      dismiss,
    } as never)
    return hooks.effects.shift()!() as () => void
  }
  const closed = vi.fn()
  render(closed)()
  const open = vi.fn()
  render(open)
  owner.abort()
  expect(open).toHaveBeenCalledOnce()
  expect(closed).not.toHaveBeenCalled()
})

it('distinguishes a pending policy read from unavailable settings and rechecks access on retry', async () => {
  hooks.active = true
  let allowed = true
  const remote = {
    teamInteraction: vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue({ ok: true, value: null }),
  }
  const render = () => {
    hooks.index = 0
    hooks.effects = []
    return flatten(
      TeamInteractionSetting({
        sessionId: 'lead',
        remote,
        isCurrent: () => true,
        useSessionAccess: () => true,
        useProjection: () => false,
        sessionAccessSource: () => ({ getSnapshot: () => allowed }),
        t: (key: string) => key,
      } as never),
    )
  }
  expect(render().some((n) => n.props.role === 'status')).toBe(true)
  hooks.effects.shift()!()
  await vi.waitFor(() => expect(hooks.values[1]).toBe(true))
  const retry = render().find((n) => n.type === 'button')!.props.onClick as () => void
  allowed = false
  retry()
  expect(hooks.values[3]).toBe(0)
  allowed = true
  retry()
  expect(hooks.values[3]).toBe(1)
  hooks.effects.shift()!()
  await vi.waitFor(() => expect(hooks.values[0]).toBeNull())
  expect(render().some((n) => n.props.role === 'alert' || n.props.role === 'status')).toBe(false)
})
