import type { AcpOwnedRoutesView } from '../../../src/contract/remote.ts'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteAccessFrame } from '@deepseek-ai/dsh-api-remote-access'

const hooks = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0 }))
vi.mock('react', () => ({
  Fragment: Symbol.for('react.fragment'),
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: { ...props, ...(children.length === 0 ? {} : { children }) },
  }),
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    return [index < hooks.values.length ? hooks.values[index] : initial, () => {}]
  },
  useEffect: () => {},
  useLayoutEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useMemo: (factory: () => unknown) => factory(),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}))

import { en, zh } from '../../../src/client/ui/locales.ts'
import { UnroutedHistoryDock } from '../../../src/client/ui/UnroutedHistoryDock.ts'
import { UnsentModelSwitchInput } from '../../../src/client/ui/UnsentModelSwitchInput.ts'
import { AgentSessionMenu } from '../../../src/client/ui/AgentSessionMenu.ts'
import { AcpAgentControl } from '../../../src/client/ui/AcpAgentControl.ts'
import { AcpRecoveryDock } from '../../../src/client/ui/AcpRecoveryDock.ts'
import { ManagedModelRecovery } from '../../../src/client/ui/ManagedModelRecovery.ts'
import { RestoreMemberModel } from '../../../src/client/ui/RestoreMemberModel.ts'
import type { AcpAgentSessionSnapshotView, AcpRecoveryView } from '../../../src/contract/remote.ts'

// Exercise selection handlers with the same grant updates used by a mounted DSH client.
const require = createRequire(import.meta.url)
type NativeAccess = {
  global(action: string): HostObservable<boolean>
  resource(kind: string, id: string, action: string): HostObservable<boolean>
  replace(frame: Extract<RemoteAccessFrame, { type: 'baseline' }>): void
  update(frame: Exclude<RemoteAccessFrame, { type: 'baseline' }>): void
}
const { ClientAccessState } = (await import(
  pathToFileURL(
    join(dirname(require.resolve('@deepseek-ai/dsh-api-remote-access/package.json')), 'lib/types/client/state.js'),
  ).href
)) as { ClientAccessState: new (frame: Extract<RemoteAccessFrame, { type: 'baseline' }>) => NativeAccess }

type Tree = { type: unknown; props: Record<string, unknown> & { children?: unknown } }
function nodes(value: unknown): Tree[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (typeof value !== 'object' || value === null || !('props' in value)) return []
  const node = value as Tree
  return [node, ...nodes(node.props.children), ...nodes(node.props.footer)]
}
function seed(values: unknown[]) {
  hooks.values = values
  hooks.cursor = 0
}
function grants(state: NativeAccess, id: string, actions: string[]) {
  state.update({ type: 'upsert', grant: { resource: { kind: 'session', id: id as never }, actions } })
}
const snapshot: AcpAgentSessionSnapshotView = {
  sessionId: 'lead',
  profileId: 'codex',
  freshness: 'live',
  editable: true,
  modes: [
    { id: 'code', name: 'Code' },
    { id: 'plan', name: 'Plan' },
  ],
  currentModeId: 'code',
  configOptions: null,
  contextUsage: null,
  note: null,
}
function setup(owner = false) {
  const state = new ClientAccessState(
    owner ? { type: 'baseline', owner: true } : { type: 'baseline', owner: false, grants: [] },
  )
  const sessionAccessSource = (id: string, action: string) => state.resource('session', id, action)
  const remote = {
    setAgentSessionOption: vi.fn(async () => ({ ok: true, value: snapshot })),
    setTeamMemberModel: vi.fn(async () => ({ ok: true, value: null })),
    retryOriginal: vi.fn(async () => ({ ok: true, value: undefined })),
    rebindRecoveryBlank: vi.fn(async () => ({ ok: true, value: undefined })),
  }
  const createNewSession = vi.fn(async () => 'idle' as const)
  const managedRecovery = (
    model: NonNullable<AcpAgentSessionSnapshotView['managedModel']>,
    target?: string,
    language?: typeof en,
  ) => {
    seed([
      {
        ...snapshot,
        managedModel: model,
        configOptions: [
          {
            type: 'select',
            id: 'engine',
            category: 'model',
            currentValue: 'b',
            options: [
              { value: 'a', name: 'Model A' },
              { value: 'b', name: 'Model B' },
            ],
          },
        ],
      },
    ])
    return ManagedModelRecovery({
      sessionId: 'lead',
      remote,
      target,
      t: (key: keyof typeof en, args: Record<string, string> = {}) =>
        language ? language[key].replace(/\{(\w+)\}/g, (_match, name: string) => args[name] ?? '') : key,
      writable: true,
      running: false,
      mayCreate: true,
      createNewSession,
      sessionAccessSource,
    } as never)
  }
  const common = {
    sessionId: 'lead',
    remote,
    sessionAccessSource,
    useAccess: (action: string) => sessionAccessSource('lead', action).getSnapshot(),
    useSessionAccess: (id: string, action: string) => sessionAccessSource(id, action).getSnapshot(),
    useRemoteAccess: (action: string) => state.global(action).getSnapshot(),
    useWorkspaceAccess: (id: string, action: string) => state.resource('workspace', id, action).getSnapshot(),
    useWorkspaces: (select: (value: object) => unknown) =>
      select({ items: [{ workspaceId: 'workspace', sessionIds: ['lead'] }] }),
    useSessions: (select: (value: object) => unknown) => select({ byId: { lead: { cwd: '/fixture' } } }),
    useSession: (select: (value: object) => unknown) => select({ running: false, openState: 'ready' }),
    useProjection: () => ({ lastUsed: { provider: 'acp-codex' }, next: { provider: 'acp-codex' } }),
    t: (key: string) => key,
    useAgentSettings: () => false,
    publishReview: () => () => {},
    nativeStopLabel: () => 'Stop',
    useRouteOwnership: (select: (value: AcpOwnedRoutesView) => unknown) =>
      select({ providers: ['acp-codex'], historicalProviders: [] }),
  }
  const control = () => {
    seed([snapshot, false, false, null, false, 0])
    const control = AcpAgentControl({
      ...common,
      defaults: { getSnapshot: () => undefined, subscribe: () => () => {} },
      feedback: { report: vi.fn() },
    } as never)
    return nodes(control).find((node) => node.type === AgentSessionMenu)!
  }
  const model = (status: 'inactive' | 'running' = 'inactive', pendingModel: string | null = 'b') => {
    seed([])
    return RestoreMemberModel({
      ...common,
      lead: 'lead',
      member: {
        sessionId: 'child',
        profileId: 'codex',
        name: 'Child',
        model: 'a',
        pendingModel,
        modelWritable: true,
        modelUnavailableReason: 'model-switch',
        status,
        description: null,
      },
      isCurrent: () => true,
      reload: vi.fn(),
      reportFailure: vi.fn(),
    } as never)
  }
  const openAudit = vi.fn()
  const recovery = (
    confirmRebind = false,
    kind: AcpRecoveryView['kind'] = 'outcome-unknown',
    cause: string | null = null,
    {
      open = true,
      failedRetry = false,
      auditSession = '',
      auto = '',
      running = false,
      provider = 'acp-codex',
      openState = 'open',
      removed = false,
      staleQueue = false,
    } = {},
  ) => {
    seed([
      kind === 'healthy' ? null : { dshSessionId: 'lead', kind, cause, detail: null },
      open,
      null,
      failedRetry ? { action: 'reconnect', detail: 'Session lookup failed' } : null,
      false,
      false,
      false,
      false,
      0,
      confirmRebind,
    ])
    return AcpRecoveryDock({
      ...common,
      createNewSession,
      openAudit,
      useSession: (select: (value: object) => unknown) =>
        select({
          running,
          openState,
          removed,
          inbox: { queue: auto === 'queued' ? [{ source: { kind: 'session-auto-resume' } }] : [] },
        }),
      useProjection: (key: string, select: (value: object) => unknown) => {
        if (key === 'inbox')
          return select({
            'next-turn': staleQueue || auto === 'queued' ? [{ source: { kind: 'session-auto-resume' } }] : [],
          })
        if (key === 'acpExecution')
          return select(auto && auto !== 'queued' ? { autoResume: { status: auto, provider } } : {})
        return common.useProjection()
      },
      useAuditTarget: (select: (owner: { sessionId: string } | null) => unknown) =>
        select(auditSession ? { sessionId: auditSession } : null),
    } as never)
  }
  const imported = (nativeModels: string[] = ['m']) => {
    seed([])
    return UnroutedHistoryDock({
      ...common,
      useSessionRetainInfo: (select: (value: object) => unknown) => select({ retainedBy: { mainView: 1 } }),
      useSession: (select: (value: object) => unknown) =>
        select({ openState: 'open', blank: false, running: false, removed: false, subagent: null }),
      useProjection: (id: string, select: (value: object) => unknown) =>
        select(id === 'acpExecution' ? { completedWithoutModel: true } : { next: null, lastUsed: null }),
      directory: {
        subscribe: () => () => {},
        getSnapshot: () => ({
          current: { provider: 'acp-codex', model: 'm' },
          status: 'ready',
          groups: [
            { id: 'acp-codex', models: ['m'] },
            { id: 'native', models: nativeModels },
          ],
        }),
      },
      openIndependent: createNewSession,
    } as never)
  }
  return { state, remote, control, model, recovery, managedRecovery, imported, createNewSession, openAudit }
}
function groups(tree: Tree): { choices: { disabled: boolean; write: { kind: string } }[] }[] {
  return tree.props.groups as never
}
function select(tree: Tree, kind: string) {
  const choice = groups(tree)
    .flatMap((group) => group.choices)
    .find((item) => item.write.kind === kind)!
  ;(tree.props.onSelect as (choice: unknown) => void)(choice)
}
function recoveryButton(value: unknown, label: string): Tree {
  return nodes(value).find(
    (node) => typeof node.props.onClick === 'function' && (node.props.children as unknown[])?.includes(label),
  )!
}

it('recovers a possibly delivered message by changing only the model or opening a separate chat', async () => {
  const h = setup()
  const model = {
    optionId: 'engine',
    confirmed: 'b',
    lastSuccessfulModel: 'a',
    recovery: 'possibly-delivered' as const,
  }
  grants(h.state, 'lead', ['dshAcp/setAgentSessionOption', 'session/selectModel'])
  const view = h.managedRecovery(model)
  const labels = nodes(view).flatMap((node) => node.props.children ?? [])
  expect(labels).toContain('managedModelIncomplete')
  expect(labels).not.toContain('resendUnsentMessage')
  const switchBack = recoveryButton(view, 'managedModelRestore').props.onClick as () => void
  grants(h.state, 'lead', ['dshAcp/setAgentSessionOption'])
  switchBack()
  expect(h.remote.setAgentSessionOption).not.toHaveBeenCalled()
  grants(h.state, 'lead', ['dshAcp/setAgentSessionOption', 'session/selectModel'])
  switchBack()
  expect(h.remote.setAgentSessionOption).toHaveBeenCalledExactlyOnceWith('lead', {
    kind: 'config',
    id: 'engine',
    value: 'a',
  })
  const missing = h.managedRecovery({ ...model, lastSuccessfulModel: 'removed' })
  expect(nodes(missing).flatMap((node) => node.props.children ?? [])).not.toContain('managedModelRestore')
  ;(recoveryButton(missing, 'managedModelNew').props.onClick as () => void)()
  expect(h.createNewSession).toHaveBeenCalledExactlyOnceWith('lead', expect.any(Function), 'create')
  expect(h.managedRecovery({ optionId: 'engine', confirmed: 'b' })).toBeNull()
})

it('warns in the active locale only when the selected model has a measured capacity risk', () => {
  const h = setup()
  const capacity = {
    optionId: 'engine',
    confirmed: 'b',
    capacityRisks: [{ model: 'a', lastUsed: 16280, targetSize: 12288 }],
  }
  for (const language of [en, zh]) {
    const notice = h.managedRecovery(capacity, 'a', language)
    expect(nodes(notice).flatMap((node) => node.props.children ?? [])).toContain(
      language.managedModelWindowDetail.replace('{used}', '16,280').replace('{size}', '12,288'),
    )
    expect(h.managedRecovery(capacity, 'b', language)).toBeNull()
  }
})

it('honors the owner’s session mode write permission in the menu and selection handler', async () => {
  for (const owner of [false, true]) {
    const h = setup(owner)
    const tree = h.control()
    expect(
      groups(tree)
        .flatMap((group) => group.choices)
        .every((item) => item.disabled === !owner),
    ).toBe(true)
    select(tree, 'mode')
    expect(h.remote.setAgentSessionOption).toHaveBeenCalledTimes(owner ? 1 : 0)
    await Promise.resolve()
  }
})

it('rechecks actual grants in an already-open mode menu and updates after revocation and restoration', () => {
  const h = setup()
  const actions = ['dshAcp/setAgentSessionOption']
  grants(h.state, 'lead', actions)
  const opened = h.control()
  grants(h.state, 'lead', [])
  select(opened, 'mode')
  expect(h.remote.setAgentSessionOption).not.toHaveBeenCalled()
  expect(
    groups(h.control())
      .flatMap((group) => group.choices)
      .every((item) => item.disabled),
  ).toBe(true)
  grants(h.state, 'lead', actions)
  const restored = h.control()
  expect(
    groups(restored)
      .flatMap((group) => group.choices)
      .some((item) => item.disabled),
  ).toBe(false)
  select(restored, 'mode')
  expect(h.remote.setAgentSessionOption).toHaveBeenCalledOnce()
})

it('rechecks lead, child and native write grants before restoring an old pending member model', () => {
  const h = setup()
  const action = 'dshAcp/setTeamMemberModel'
  grants(h.state, 'lead', ['dshAcp/teamMembers', action])
  expect(h.model()).toBeNull()
  grants(h.state, 'child', [action])
  expect(h.model()).toBeNull()
  grants(h.state, 'child', [action, 'subagents/selectModelByUser'])
  const restore = nodes(h.model())[0]!.props.onClick as () => void
  grants(h.state, 'lead', [action])
  restore()
  grants(h.state, 'lead', ['dshAcp/teamMembers', action])
  grants(h.state, 'child', [action])
  restore()
  expect(h.remote.setTeamMemberModel).not.toHaveBeenCalled()
  grants(h.state, 'child', [action, 'subagents/selectModelByUser'])
  restore()
  restore()
  expect(h.remote.setTeamMemberModel).toHaveBeenCalledExactlyOnceWith('lead', 'child', 'a')
})

it('exposes no override for a running member or one without a pending change', () => {
  const h = setup(true)
  expect(h.model('running')).toBeNull()
  expect(h.model('inactive', null)).toBeNull()
  expect(h.model()).not.toBeNull()
  expect(h.remote.setTeamMemberModel).not.toHaveBeenCalled()
})

it('requires confirmation before blank rebind and rechecks grants at the final confirmation', () => {
  const h = setup()
  grants(h.state, 'lead', ['dshAcp/rebindRecoveryBlank'])
  ;(recoveryButton(h.recovery(), 'recoveryRebind').props.onClick as () => void)()
  expect(h.remote.rebindRecoveryBlank).not.toHaveBeenCalled()
  const confirmation = recoveryButton(h.recovery(true), 'recoveryRebindConfirm')
  grants(h.state, 'lead', [])
  ;(confirmation.props.onClick as () => void)()
  expect(h.remote.rebindRecoveryBlank).not.toHaveBeenCalled()
  grants(h.state, 'lead', ['dshAcp/rebindRecoveryBlank'])
  ;(recoveryButton(h.recovery(true), 'recoveryRebindConfirm').props.onClick as () => void)()
  expect(h.remote.rebindRecoveryBlank).toHaveBeenCalledExactlyOnceWith('lead')
})

it('disables ACP recovery writes for a reader and rechecks a previously opened recovery action', async () => {
  const h = setup()
  for (const [label, method] of [
    ['recoveryReconnect', 'retryOriginal'],
    ['recoveryRebind', 'rebindRecoveryBlank'],
  ] as const) {
    const button = recoveryButton(h.recovery(), label)
    expect(button.props.disabled).toBe(true)
    ;(button.props.onClick as () => void)()
    expect(h.remote[method]).not.toHaveBeenCalled()
  }
  grants(h.state, 'lead', ['dshAcp/retryOriginal', 'dshAcp/rebindRecoveryBlank'])
  const allowed = h.recovery()
  const reconnect = recoveryButton(allowed, 'recoveryReconnect')
  expect(reconnect.props.disabled).toBe(false)
  grants(h.state, 'lead', [])
  ;(reconnect.props.onClick as () => void)()
  expect(h.remote.retryOriginal).not.toHaveBeenCalled()
  grants(h.state, 'lead', ['dshAcp/retryOriginal'])
  ;(recoveryButton(h.recovery(), 'recoveryReconnect').props.onClick as () => void)()
  expect(h.remote.retryOriginal).toHaveBeenCalledOnce()
  await Promise.resolve()
})

it.each([
  ['session-lost', 'id-not-found'],
  ['reconnect-required', 'load-failed'],
] as const)('keeps original-session retries available after %s', async (kind, cause) => {
  const h = setup(true)
  const view = h.recovery(false, kind, cause)
  const [banner, dialog] = (view as Tree).props.children as Tree[]
  const direct = recoveryButton(banner, 'recoveryReconnect')
  expect(direct.props).toMatchObject({ variant: 'primary', disabled: false })
  const actions = nodes(dialog).filter(({ props }) => typeof props.onClick === 'function')
  expect(actions.map(({ props }) => props.children)).toEqual([['recoveryReconnect'], ['recoveryRebind']])
  const reconnect = actions[0]!
  expect(reconnect.props).toMatchObject({ variant: 'primary', disabled: false })
  h.remote.retryOriginal.mockRejectedValueOnce(new Error('Agent unavailable'))
  const directRetry = direct.props.onClick as () => Promise<void>
  const dialogRetry = reconnect.props.onClick as () => Promise<void>
  await Promise.all([directRetry(), dialogRetry()])
  expect(h.remote.retryOriginal).toHaveBeenCalledExactlyOnceWith('lead')
  await directRetry()
  await dialogRetry()
  expect(h.remote.retryOriginal.mock.calls).toEqual([['lead'], ['lead'], ['lead']])
  expect(h.remote.rebindRecoveryBlank).not.toHaveBeenCalled()
  expect(h.createNewSession).not.toHaveBeenCalled()
})

it.each([
  ['reconciliation-required', 'capability-missing'],
  ['local-history-damaged', null],
] as const)('offers recovery options without recommending a retry for %s', (kind, cause) => {
  const h = setup(true)
  const [banner, dialog] = (h.recovery(false, kind, cause) as Tree).props.children as Tree[]
  expect(recoveryButton(banner, 'recoveryReconnect')).toBeUndefined()
  expect(recoveryButton(banner, 'recoveryDetails')).toBeDefined()
  const explicitRetry = recoveryButton(dialog, 'recoveryReconnect')
  expect(explicitRetry.props.variant).toBe('outline')
  expect(explicitRetry.props).not.toHaveProperty('data-modal-autofocus')
  expect(recoveryButton(dialog, 'recoveryRebind').props).not.toHaveProperty('data-modal-autofocus')
})

it.each([false, true])(
  'retains the original reason in recovery details and shows a single failed retry alert (dialog open: %s)',
  (open) => {
    const h = setup(true)
    const view = h.recovery(false, 'session-lost', 'id-not-found', { open, failedRetry: true }) as Tree
    const [banner, dialog] = view.props.children as [Tree, Tree]
    const surface = open ? dialog : banner
    const alerts = nodes(surface).filter(({ props }) => props.role === 'alert')
    expect(alerts.map(({ props }) => props.children)).toEqual([['recoveryReconnectFailed']])
    if (open) {
      expect(dialog.props.description).toBe('recoverySessionLost')
      const diagnostic = nodes(dialog).find((node) => node.type === 'pre')
      expect(diagnostic?.props).toMatchObject({ role: 'region', tabIndex: 0, 'aria-label': 'recoveryDiagnostics' })
    } else {
      expect(nodes(banner).flatMap(({ props }) => props.children ?? [])).not.toContain('recoverySessionLost')
    }
  },
)

it('keeps continuation receipts read-only and scoped to the authorized route and recovery outcome', () => {
  const h = setup()
  const status = (auto: string, running = false, provider = 'acp-codex') =>
    nodes(h.recovery(false, 'healthy', null, { auto, running, provider })).flatMap(({ props }) => props.children ?? [])
  expect(status('delivered')).not.toContain('autoResumeDelivered')
  grants(h.state, 'lead', ['dshAcp/recoveryFollow'])
  expect(status('queued')).toContain('autoResumeQueued')
  expect(status('pending', true)).toContain('autoResumePending')
  expect(status('pending')).toContain('autoResumeUnconfirmed')
  expect(status('unconfirmed')).toContain('autoResumeUnconfirmed')
  expect(status('delivered')).toContain('autoResumeDelivered')
  expect(status('delivered', false, 'acp-other')).not.toContain('autoResumeDelivered')
  const failed = h.recovery(false, 'outcome-unknown', 'transport-disconnected', { auto: 'delivered' })
  const text = nodes(failed).flatMap(({ props }) => props.children ?? [])
  expect(text).toContain('recoveryContinueOnSend')
  expect(text).not.toContain('autoResumeDelivered')
  grants(h.state, 'lead', [])
  expect(status('delivered')).not.toContain('autoResumeDelivered')
  expect(h.remote.retryOriginal).not.toHaveBeenCalled()
})

it('ignores cached delivery and stale raw inbox rows while the Session catches up', () => {
  const h = setup(true)
  const labels = (options: { auto?: string; openState?: string; removed?: boolean; staleQueue?: boolean }) =>
    nodes(h.recovery(false, 'healthy', null, options)).flatMap(({ props }) => props.children ?? [])
  expect(labels({ staleQueue: true })).not.toContain('autoResumeQueued')
  expect(labels({ auto: 'delivered', openState: 'loading' })).not.toContain('autoResumeDelivered')
  expect(labels({ auto: 'delivered', removed: true })).not.toContain('autoResumeDelivered')
  expect(labels({ auto: 'delivered' })).toContain('autoResumeDelivered')
})

it('offers no recovery decisions for an interrupted turn before its automatic reconnect', () => {
  const h = setup(true)
  const view = h.recovery(false, 'outcome-unknown', 'transport-disconnected')
  expect(nodes(view).flatMap(({ props }) => props.children ?? [])).toContain('recoveryContinueOnSend')
  expect(nodes(view).some(({ props }) => typeof props.onClick === 'function')).toBe(false)
})

it('opens read-only troubleshooting only for the verified Session without retry or reset', () => {
  const h = setup(true)
  const notice = (auditSession: string) =>
    h.recovery(false, 'outcome-unknown', 'transport-disconnected', { auditSession, open: false })
  expect(recoveryButton(notice('other'), 'auditShortcut')).toBeUndefined()
  const view = notice('lead')
  expect(nodes(view).filter(({ props }) => typeof props.onClick === 'function')).toHaveLength(1)
  ;(recoveryButton(view, 'auditShortcut').props.onClick as () => void)()
  expect(h.openAudit).toHaveBeenCalledExactlyOnceWith({ sessionId: 'lead' })
  expect(h.remote.retryOriginal).not.toHaveBeenCalled()
  expect(h.remote.rebindRecoveryBlank).not.toHaveBeenCalled()
  expect(h.createNewSession).not.toHaveBeenCalled()
})

it('offers only available model and creation actions in an imported history', () => {
  const h = setup()
  const keys = (view: unknown) => nodes(view).flatMap((node) => node.props.children ?? [])
  expect(h.imported()).toBeNull()
  grants(h.state, 'lead', ['session/selectModel'])
  expect(keys(h.imported())).toContain('unroutedHistoryHint')
  expect(keys(h.imported())).not.toContain('crossBackendContinue')
  expect(h.imported([])).toBeNull()
  h.state.update({
    type: 'upsert',
    grant: {
      resource: { kind: 'workspace', id: 'workspace' as never },
      actions: ['session/create'],
    },
  })
  expect(keys(h.imported())).toContain('crossBackendContinue')
  expect(keys(h.imported([]))).toContain('unroutedHistoryCreateOnly')
  grants(h.state, 'lead', [])
  expect(keys(h.imported())).toContain('unroutedHistoryCreateOnly')
  expect(keys(h.imported())).toContain('crossBackendContinue')
})

it('shows a resend action only for a failed switch with permission to send, and submits its ticket once', async () => {
  const { state } = setup()
  const remote = { retryModelSwitchInput: vi.fn(async () => ({ ok: true })) }
  const render = (failureSeq?: number) => {
    seed([])
    return UnsentModelSwitchInput({
      sessionId: 'lead',
      sessionAccessSource: (id: string, action: string) => state.resource('session', id, action),
      useAccess: (action: string) => state.resource('session', 'lead', action).getSnapshot(),
      useProjection: (_key: string, select: (value: object) => unknown) =>
        select(failureSeq === undefined ? {} : { unsentModelSwitch: { failureSeq } }),
      useSession: (select: (value: object) => unknown) => select({ running: false }),
      remote,
      t: (key: string) => key,
    } as never)
  }
  for (const action of ['session/prompt', 'dshAcp/retryModelSwitchInput']) {
    grants(state, 'lead', [action])
    expect(render(42)).toBeNull()
  }
  grants(state, 'lead', ['session/prompt', 'dshAcp/retryModelSwitchInput'])
  expect(render()).toBeNull()
  const element = render(42) as Tree
  const button = recoveryButton((element.type as (props: object) => unknown)(element.props), 'resendUnsentMessage')
  const retry = button.props.onClick as () => Promise<void>
  await Promise.all([retry(), retry()])
  expect(remote.retryModelSwitchInput).toHaveBeenCalledExactlyOnceWith('lead', 42)
})
