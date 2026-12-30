import { afterEach, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'

const hooks = vi.hoisted(() => ({
  cursor: 0,
  cells: [] as unknown[],
  effects: [] as (() => void)[],
  cleanups: new Map<number, () => void>(),
}))

// Drive actual asynchronous UI handlers with the direct namespace binding contract:
// one stable translator reads a different dictionary after a locale change.
vi.mock('react', () => ({
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: { ...props, ...(children.length ? { children } : {}) },
  }),
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.cells)) hooks.cells[index] = typeof initial === 'function' ? initial() : initial
    return [
      hooks.cells[index],
      (next: unknown) => {
        hooks.cells[index] = typeof next === 'function' ? next(hooks.cells[index]) : next
      },
    ]
  },
  useRef: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.cells)) hooks.cells[index] = { current: initial }
    return hooks.cells[index]
  },
  useMemo: (read: () => unknown, dependencies: readonly unknown[]) => {
    const index = hooks.cursor++
    const previous = hooks.cells[index] as { dependencies: readonly unknown[]; value: unknown } | undefined
    if (
      previous !== undefined &&
      dependencies.every((value, position) => Object.is(value, previous.dependencies[position]))
    )
      return previous.value
    const value = read()
    hooks.cells[index] = { dependencies, value }
    return value
  },
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useLayoutEffect: (effect: () => void) => hooks.effects.push(effect),
  useEffect: (effect: () => (() => void) | undefined, dependencies: readonly unknown[]) => {
    const index = hooks.cursor++
    const previous = hooks.cells[index] as readonly unknown[] | undefined
    if (previous !== undefined && dependencies.every((value, position) => Object.is(value, previous[position]))) return
    hooks.cells[index] = dependencies
    hooks.effects.push(() => {
      hooks.cleanups.get(index)?.()
      const cleanup = effect()
      if (cleanup === undefined) hooks.cleanups.delete(index)
      else hooks.cleanups.set(index, cleanup)
    })
  },
}))

import { createAcpAuditView } from '../../../src/client/ui/AcpAuditHeaderAction.ts'
import { AcpTeamApprovals } from '../../../src/client/ui/AcpTeamApprovals.ts'
import { UnsentModelSwitchInput } from '../../../src/client/ui/UnsentModelSwitchInput.ts'
import { AgentPreferences } from '../../../src/client/ui/AgentPreferences.ts'
import { StoragePreferenceSection } from '../../../src/client/ui/StoragePreferenceSection.ts'
import { AcpSection, type AcpSectionWire } from '../../../src/client/ui/AcpSection.ts'
import type { AcpPanelSnapshot } from '../../../src/client/data/stores/panel-store.ts'
import { en, zh, type AcpLocaleKey } from '../../../src/client/ui/locales.ts'

type Element = { type: unknown; props: Record<string, unknown> }
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (node === null || typeof node !== 'object' || !('props' in node)) return []
  const element = node as Element
  return [element, ...elements(element.props.children)]
}
function text(node: unknown): string {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(text).join(' ')
  return typeof node === 'object' && node !== null && 'props' in node ? text((node as Element).props.children) : ''
}
function render(component: () => unknown): unknown {
  let tree: unknown
  for (let pass = 0; pass < 2; pass++) {
    hooks.cursor = 0
    tree = component()
    for (const effect of hooks.effects.splice(0)) effect()
  }
  return tree
}
function unwrap(component: () => unknown): unknown {
  let tree = component() as Element
  while (typeof tree?.type === 'function') tree = tree.type(tree.props) as Element
  return tree
}
function locale() {
  let dictionary = en
  return {
    get language() {
      return dictionary === zh ? 'zh-CN' : 'en'
    },
    t: (key: AcpLocaleKey, params?: Record<string, unknown>) => {
      let copy = dictionary[key]
      for (const [name, value] of Object.entries(params ?? {})) copy = copy.replaceAll(`{${name}}`, String(value))
      return copy
    },
    switch: () => {
      dictionary = zh
    },
  }
}
function reset() {
  for (const cleanup of hooks.cleanups.values()) cleanup()
  hooks.cursor = 0
  hooks.cells = []
  hooks.effects = []
  hooks.cleanups.clear()
}
afterEach(reset)

it('translates a retained diagnostic read failure without rereading or clearing the current view', async () => {
  const copy = locale()
  const remote = {
    auditTimeline: vi.fn(async () => ({ ok: false, error: { message: 'PRIVATE_HOST_FAILURE' } })),
    recoverySnapshot: vi.fn(async () => ({ ok: true, value: { dshSessionId: 'session', kind: 'healthy' } })),
  }
  const view = createAcpAuditView(remote as never)
  const current = () => render(() => unwrap(() => view({ sessionId: 'session', t: copy.t } as never)))
  current()
  await vi.waitFor(() => expect(text(current())).toContain(en.auditUnavailable))
  copy.switch()
  const translated = text(current())
  expect(translated).toContain(zh.auditUnavailable)
  expect(translated).not.toContain(en.auditUnavailable)
  expect(translated).not.toContain('PRIVATE_HOST_FAILURE')
  expect(remote.auditTimeline).toHaveBeenCalledOnce()
  expect(remote.recoverySnapshot).toHaveBeenCalledOnce()
})

it.each([
  [{ kind: 'healthy', localStatus: 'storage-error' }, false],
  [{ kind: 'outcome-unknown', cause: 'dispatch-unconfirmed', lastUserAction: 'retry-original' }, false],
  [{ kind: 'reconnect-required', cause: 'load-failed' }, true],
] as const)('matches empty diagnostics and available recovery actions for %o', async (state, manual) => {
  const remote = {
    auditTimeline: async () => ({
      ok: true,
      value: { sessionId: 'session', entries: [], nextCursor: null, hasMore: false },
    }),
    recoverySnapshot: async () => ({ ok: true, value: { dshSessionId: 'session', ...state } }),
  }
  const view = createAcpAuditView(remote as never)
  const copy = locale()
  const current = () => text(render(() => unwrap(() => view({ sessionId: 'session', t: copy.t } as never))))
  await vi.waitFor(() => expect(current()).toContain(en.auditNoOtherIssues))
  expect(current().includes(en.auditRecoveryAction)).toBe(manual)
  copy.switch()
  expect(current()).toContain(zh.auditNoOtherIssues)
  expect(current().includes(zh.auditRecoveryAction)).toBe(manual)
})

it('keeps refresh failures outside the hidden list while a narrow view displays a selected record', async () => {
  const t = locale().t
  const result = {
    ok: true,
    value: {
      sessionId: 'session',
      entries: [
        {
          seq: 1,
          time: 1,
          kind: 'filesystem',
          category: 'files',
          severity: 'error',
          summaryCode: 'filesystem.read',
          subject: 'DISPLAYED_RECORD',
          status: 'error',
          detail: null,
        },
      ],
      nextCursor: null,
      hasMore: false,
    },
  }
  const failure = { ok: false, error: { message: 'PRIVATE_HOST_FAILURE' } }
  const remote = {
    auditTimeline: vi.fn().mockResolvedValueOnce(result).mockResolvedValueOnce(failure).mockResolvedValue(result),
    recoverySnapshot: vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: { dshSessionId: 'session', kind: 'healthy' } })
      .mockResolvedValueOnce(failure)
      .mockResolvedValue({ ok: true, value: { dshSessionId: 'session', kind: 'healthy' } }),
  }
  const view = createAcpAuditView(remote as never)
  const current = () => elements(render(() => unwrap(() => view({ sessionId: 'session', t } as never))))
  current()
  await vi.waitFor(() => expect(current().some((node) => node.type === 'tr')).toBe(true))
  const row = current().find((node) => node.type === 'tr')!
  ;(row.props.onClick as (e: { currentTarget: unknown }) => void)({ currentTarget: { focus: vi.fn() } })
  const refresh = () => {
    const button = current().find((node) => typeof node.props.onClick === 'function' && text(node) === en.auditRefresh)!
    ;(button.props.onClick as () => void)()
  }
  refresh()
  await vi.waitFor(() => {
    const nodes = current()
    const alert = nodes.find((node) => node.props.role === 'alert')
    expect(text(alert)).toContain(en.auditUnavailable)
    expect(text(alert)).toContain(en.auditRecoveryUnavailable)
    expect(text(alert)).not.toContain('PRIVATE_HOST_FAILURE')
    expect(text(nodes.find((node) => node.type === 'aside'))).toContain('DISPLAYED_RECORD')
    expect(elements(nodes.find((node) => node.props['data-audit-scroll']))).not.toContain(alert)
  })
  refresh()
  await vi.waitFor(() => expect(current().some((node) => node.props.role === 'alert')).toBe(false))
  expect(current().some((node) => node.type === 'aside')).toBe(true)
})

it('shows unavailable diagnostics when the timeline and recovery replies belong to another session', async () => {
  const remote = {
    auditTimeline: vi.fn(async () => ({
      ok: true,
      value: {
        sessionId: 'other',
        entries: [{ seq: 1, severity: 'error', subject: 'OTHER_SESSION_ACTION' }],
        nextCursor: null,
        hasMore: false,
      },
    })),
    recoverySnapshot: vi.fn(async () => ({
      ok: true,
      value: { dshSessionId: 'other', kind: 'session-lost', detail: 'OTHER_SESSION_DETAIL', waitStage: 'permission' },
    })),
  }
  const view = createAcpAuditView(remote as never)
  const t = locale().t
  const seat = {}
  const current = () =>
    text(render(() => unwrap(() => view({ sessionId: 'session', t, pendingHuman: () => seat } as never))))
  current()
  await vi.waitFor(() => {
    expect(current()).toContain(en.auditUnavailable)
    expect(current()).toContain(en.auditRecoveryUnavailable)
  })
  expect(current()).not.toContain('OTHER_SESSION_')
  expect(current()).not.toContain(en['auditWait.human'])
})

it('keeps the export result localized without collecting or downloading it again', async () => {
  const copy = locale()
  const remote = {
    auditTimeline: vi.fn(async () => ({
      ok: true,
      value: {
        sessionId: 'session',
        entries: [],
        snapshotHead: 0,
        omittedEarlier: false,
        scannedThrough: 0,
        scannedRecords: 0,
        unreadableRecords: 0,
        nextCursor: null,
        hasMore: false,
      },
    })),
    activityPage: vi.fn(async () => ({
      ok: true,
      value: { sessionId: 'session', activities: [], head: 0, omittedEarlier: false, nextCursor: null, hasMore: false },
    })),
    recoverySnapshot: vi.fn(async () => ({
      ok: true,
      value: { dshSessionId: 'session', kind: 'healthy', updatedAt: 1 },
    })),
  }
  const anchor = { href: '', download: '', click: vi.fn() }
  const blobUrl = vi.spyOn(URL, 'createObjectURL')
  vi.stubGlobal('document', { createElement: () => anchor })
  try {
    const view = createAcpAuditView(remote as never)
    const current = () => render(() => unwrap(() => view({ sessionId: 'session', t: copy.t } as never)))
    const activate = (label: string) => {
      const button = elements(current()).find(
        (node) => typeof node.props.onClick === 'function' && text(node) === label,
      )!
      ;(button.props.onClick as () => void)()
    }
    activate(en.auditExport)
    expect(text(current())).toContain(en.auditExportPrivacy)
    expect(remote.activityPage).not.toHaveBeenCalled()
    expect(anchor.click).not.toHaveBeenCalled()
    activate(en.auditExportDownload)
    await vi.waitFor(() => expect(text(current())).toContain(en.auditExportComplete))
    expect(text(current())).toContain(en.auditExportPrivacy)
    const payload = JSON.parse(await (blobUrl.mock.calls[0]![0] as Blob).text())
    expect(payload).toMatchObject({
      schema: 'dsh-acp-support',
      range: 'recent',
      sessionAlias: 'session-1',
      audit: { rows: [], snapshotHead: 0 },
      activity: { rows: [], snapshotHead: 0 },
    })
    copy.switch()
    expect(text(current())).toContain(zh.auditExportComplete)
    expect(text(current())).toContain(zh.auditExportPrivacy)
    expect(text(current())).not.toContain(en.auditExportComplete)
    expect(anchor.click).toHaveBeenCalledOnce()
    expect(blobUrl).toHaveBeenCalledOnce()
    expect(remote.auditTimeline).toHaveBeenCalledTimes(2)
    expect(remote.activityPage).toHaveBeenCalledOnce()
    expect(remote.recoverySnapshot).toHaveBeenCalledTimes(2)
  } finally {
    blobUrl.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each(['paging', 'export', 'activity', 'recovery'] as const)(
  'retires displayed audit records on a denied %s read',
  async (operation) => {
    const t = locale().t
    const onClose = vi.fn()
    const report = vi.fn()
    const denied = { ok: false, error: { code: 'remote-access/denied', message: 'PRIVATE_DENIAL' } }
    const remote = {
      recoverySnapshot: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, value: { dshSessionId: 'session', kind: 'healthy' } })
        .mockResolvedValue(denied),
      activityPage: vi.fn().mockResolvedValue(
        operation === 'activity'
          ? denied
          : {
              ok: true,
              value: {
                sessionId: 'session',
                activities: [],
                head: 0,
                omittedEarlier: false,
                nextCursor: null,
                hasMore: false,
              },
            },
      ),
      auditTimeline: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          value: {
            sessionId: 'session',
            entries: [
              {
                seq: 2,
                time: 1,
                kind: 'filesystem',
                severity: 'error',
                category: 'files',
                summaryCode: 'filesystem.read',
                subject: 'DISPLAYED_RECORD',
                status: 'error',
                detail: null,
              },
            ],
            nextCursor: 2,
            snapshotHead: 2,
            hasMore: true,
          },
        })
        .mockResolvedValue(
          operation === 'activity' || operation === 'recovery'
            ? {
                ok: true,
                value: {
                  sessionId: 'session',
                  entries: [],
                  nextCursor: null,
                  snapshotHead: 0,
                  omittedEarlier: false,
                  hasMore: false,
                  scannedRecords: 0,
                  scannedThrough: 0,
                  unreadableRecords: 0,
                },
              }
            : denied,
        ),
    }
    const view = createAcpAuditView(remote as never)
    const current = () =>
      render(() => unwrap(() => view({ sessionId: 'session', t, feedback: { report }, onClose } as never)))
    const click = (label: string) => {
      const button = elements(current()).find(
        (node) => typeof node.props.onClick === 'function' && text(node) === label,
      )!
      ;(button.props.onClick as () => void)()
    }
    current()
    await vi.waitFor(() => expect(text(current())).toContain('DISPLAYED_RECORD'))
    if (operation === 'paging') click(en.auditEarlier)
    else {
      click(en.auditExport)
      click(en.auditExportDownload)
    }
    await vi.waitFor(() => expect(text(current())).toContain(en.auditAccessDenied))
    expect(text(current())).not.toMatch(/DISPLAYED_RECORD|PRIVATE_DENIAL/)
    expect(onClose).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledWith('audit-access-denied')
    expect(remote.auditTimeline).toHaveBeenCalledTimes(2)
    expect(remote.activityPage).toHaveBeenCalledTimes(operation === 'activity' || operation === 'recovery' ? 1 : 0)
    expect(remote.recoverySnapshot).toHaveBeenCalledTimes(operation === 'recovery' ? 2 : 1)
  },
)

it('cancels an in-flight export and preserves the ledger when an ordinary retry fails', async () => {
  const t = locale().t
  const report = vi.fn()
  const remote = {
    recoverySnapshot: vi.fn(),
    activityPage: vi.fn(),
    auditTimeline: vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        value: { sessionId: 'session', entries: [], nextCursor: null, hasMore: false },
      })
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValue({ ok: false, error: { code: 'gateway/bad-request', message: 'PRIVATE_FAILURE' } }),
  }
  const view = createAcpAuditView(remote as never)
  const current = () =>
    render(() => unwrap(() => view({ sessionId: 'session', t, feedback: { report }, canReadRecovery: false } as never)))
  const click = (label: string) => {
    const button = elements(current()).find((node) => typeof node.props.onClick === 'function' && text(node) === label)!
    ;(button.props.onClick as () => void)()
  }
  click(en.auditExport)
  click(en.auditExportDownload)
  click(en.auditExportCancel)
  expect(text(current())).toContain(en.auditExportCancelled)
  click(en.auditExportDownload)
  await vi.waitFor(() => expect(text(current())).toContain(en.auditExportFailed))
  expect(report).toHaveBeenCalledExactlyOnceWith('support-failed')
  expect(remote.recoverySnapshot).not.toHaveBeenCalled()
  expect(remote.activityPage).not.toHaveBeenCalled()
  expect(text(current())).not.toContain('PRIVATE_FAILURE')
  click(en.auditSummaryBack)
  expect(text(current())).toContain(en.auditNoIssues)
})

it('translates an existing team approval error without restarting the member read', async () => {
  const copy = locale()
  const pending = { key: 'request', kind: 'approval', sessionId: 'child', toolName: 'bash', answer: vi.fn() }
  const statuses = new Map([['child', { pendingInteraction: pending }]])
  const loadChildren = vi.fn(async () => {
    throw { code: 'remote-access/denied' }
  })
  const props = {
    sessionId: 'lead',
    t: copy.t,
    useSessions: (select: (state: unknown) => unknown) =>
      select({
        byId: { lead: {}, child: { parentId: 'lead', origin: 'subagent' } },
        projectionsBySession: {},
      }),
    requests: { subscribe: () => () => {}, getSnapshot: () => [{ sessionId: 'child', parentId: 'lead', pending }] },
    status: { subscribe: () => () => {}, getSnapshot: () => statuses },
    loadChildren,
    isCurrent: () => true,
    openMember: vi.fn(),
    resolveReason: () => undefined,
  } as unknown as ComponentProps<typeof AcpTeamApprovals>
  const current = () => render(() => AcpTeamApprovals(props))
  current()
  await vi.waitFor(() => expect(text(current())).toContain(en.teamApprovalLoadFailed))
  copy.switch()
  expect(text(current())).toContain(zh.teamApprovalLoadFailed)
  expect(text(current())).not.toContain(en.teamApprovalLoadFailed)
  expect(loadChildren).toHaveBeenCalledOnce()
})

it('keeps storage unloaded after maintenance access is revoked and restored', () => {
  const copy = locale()
  const snapshot: AcpPanelSnapshot = {
    settings: {
      status: 'ready',
      writable: true,
      agents: {},
      aiApproval: false,
      devinReviewModel: 'swe-2-high',
      revision: 1,
    },
    health: { status: 'ready', rows: [], fetchedAt: 1, message: undefined, checkingAgentIds: [], agentErrors: {} },
  }
  const current = (mayReadStorage = true) =>
    elements(
      render(() =>
        AgentPreferences({
          t: copy.t,
          panel: {} as AcpSectionWire,
          snapshot,
          readOnly: false,
          mayReadStorage,
          maySchedule: false,
        }),
      ),
    )
  const open = current().find((node) => node.type === 'details' && text(node).includes(en.storageTitle))!
  ;(open.props.onToggle as (event: { currentTarget: { open: boolean } }) => void)({ currentTarget: { open: true } })
  expect(current().some((node) => node.type === StoragePreferenceSection)).toBe(true)
  expect(current(false).some((node) => node.type === StoragePreferenceSection)).toBe(false)
  copy.switch()
  const restored = current()
  expect(restored.some((node) => text(node).includes(zh.storageTitle))).toBe(true)
  expect(restored.some((node) => node.type === StoragePreferenceSection)).toBe(false)
})

it.each(['save', 'delete'] as const)(
  'translates a retained %s failure while preserving the configured Agent',
  async (operation) => {
    const copy = locale()
    const snapshot: AcpPanelSnapshot = {
      settings: {
        status: 'ready',
        writable: true,
        agents: { custom: { name: 'Private Agent', command: 'my-agent', args: [], env: {} } },
        aiApproval: false,
        devinReviewModel: 'swe-2-high',
        revision: 1,
      },
      health: { status: 'ready', rows: [], fetchedAt: 1, message: undefined, checkingAgentIds: [], agentErrors: {} },
    }
    const panel: AcpSectionWire = {
      accountUsage: vi.fn(),
      storageUsage: vi.fn(),
      scanLocalAgents: vi.fn(),
      scheduleStorageCompaction: vi.fn(),
      refreshHealth: vi.fn(),
      refreshAgentHealth: vi.fn(),
      saveAgent: vi.fn(async () => 'PRIVATE_HOST_FAILURE ACP_SAVE_FAILED'),
      deleteAgent: vi.fn(async () => 'PRIVATE_HOST_FAILURE ACP_DELETE_FAILED'),
      countBoundSessions: vi.fn(async () => 0),
      setAiApproval: vi.fn(),
      setDelegationInteraction: vi.fn(),
      setFollowParentMode: vi.fn(),
      setExpandAgentSettings: vi.fn(),
      setSessionTool: vi.fn(),
      setHighRiskAction: vi.fn(),
      selectReviewModel: vi.fn(),
    }
    const section = AcpSection({
      t: copy.t,
      useRemoteAccess: () => true,
      useStore: (select) => select(snapshot),
      panel,
    }) as Element
    const loaded = () => (section.type as (props: unknown) => unknown)(section.props)
    const agent = elements(render(loaded)).find(
      (node) => typeof node.type === 'function' && node.props.id === 'custom',
    )!
    reset()
    const card = () => (agent.type as (props: unknown) => unknown)(agent.props)
    let current = () => render(card)
    if (operation === 'delete') {
      const menu = elements(current()).find((node) => typeof node.props.onSelect === 'function')!
      ;(menu.props.onSelect as (id: string) => void)('delete')
      const prompt = elements(current()).find((node) => typeof node.props.onCancel === 'function')!
      reset()
      current = () => render(() => (prompt.type as (props: unknown) => unknown)(prompt.props))
      const pending = elements(current()).find(
        (node) => text(node) === en.confirmRemoveAgent && typeof node.props.onClick === 'function',
      )!
      expect(pending.props.disabled).toBe(true)
      ;(pending.props.onClick as () => void)()
      expect(panel.deleteAgent).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(text(current())).toContain(en.removeNone))
      const confirmation = elements(current())
      const confirm = confirmation.find(
        (node) => text(node) === en.confirmRemoveAgent && typeof node.props.onClick === 'function',
      )!
      ;(confirm.props.onClick as () => void)()
    } else {
      const edited = { ...agent.props, editing: true }
      const tree = render(() => (agent.type as (props: unknown) => unknown)(edited))
      const editor = elements(tree).find((node) => typeof node.type === 'function' && node.props.initial !== undefined)!
      reset()
      current = () => render(() => (editor.type as (props: unknown) => unknown)(editor.props))
      const save = elements(current()).find(
        (node) => text(node) === en.save && typeof node.props.onClick === 'function',
      )!
      ;(save.props.onClick as () => void)()
    }
    const key = operation === 'save' ? 'actionSaveFailed' : 'actionDeleteFailed'
    const reference = operation === 'save' ? 'ACP_SAVE_FAILED' : 'ACP_DELETE_FAILED'
    await vi.waitFor(() => expect(text(current())).toContain(en[key].replace('{reference}', ` (${reference})`)))
    copy.switch()
    const translated = text(current())
    expect(translated).toContain(zh[key].replace('{reference}', ` (${reference})`))
    expect(translated).not.toContain('PRIVATE_HOST_FAILURE')
    expect(snapshot.settings.status === 'ready' && snapshot.settings.agents.custom?.name).toBe('Private Agent')
    expect(operation === 'save' ? panel.saveAgent : panel.deleteAgent).toHaveBeenCalledOnce()
  },
)

it('recomputes diagnostic search against the current language with a stable translator', async () => {
  const copy = locale()
  const remote = {
    auditTimeline: vi.fn(async () => ({
      ok: true,
      value: {
        sessionId: 'session',
        entries: [
          {
            seq: 1,
            time: 1,
            kind: 'filesystem',
            severity: 'error',
            category: 'files',
            summaryCode: 'filesystem.operation',
            subject: null,
            status: null,
            detail: null,
          },
        ],
        nextCursor: null,
        hasMore: false,
      },
    })),
    recoverySnapshot: vi.fn(async () => ({ ok: true, value: { dshSessionId: 'session', kind: 'healthy' } })),
  }
  const view = createAcpAuditView(remote as never)
  const current = () => render(() => unwrap(() => view({ sessionId: 'session', t: copy.t, locale: copy.language })))
  current()
  await vi.waitFor(() => expect(text(current())).toContain('Filesystem operation recorded'))
  const search = elements(current()).find((node) => node.props.type === 'search')!
  ;(search.props.onChange as (event: unknown) => void)({ currentTarget: { value: 'Filesystem operation recorded' } })
  expect(elements(current()).filter((node) => node.type === 'tr')).toHaveLength(1)
  copy.switch()
  expect(elements(current()).filter((node) => node.type === 'tr')).toHaveLength(0)
  expect(text(current())).toContain(zh.auditNoMatch)
  ;(search.props.onChange as (event: unknown) => void)({ currentTarget: { value: zh.auditSummaryFilesystem } })
  expect(elements(current()).filter((node) => node.type === 'tr')).toHaveLength(1)
  expect(remote.auditTimeline).toHaveBeenCalledOnce()
})

function unsentInput(needsConfirmation = true) {
  const copy = locale()
  const confirm = vi.fn(async (_session: string, _seq: number, _signal: AbortSignal): Promise<unknown> => ({
    ok: true,
  }))
  const resend = vi.fn(async (): Promise<unknown> => ({ ok: true }))
  const target = { provider: 'acp-codebuddy-code', model: 'hy4flash-free' }
  const denied = new Set<string>()
  const current = (next: typeof target | null = target) =>
    render(() =>
      unwrap(() =>
        UnsentModelSwitchInput({
          sessionId: 'test',
          useAccess: (action: string) => !denied.has(action),
          sessionAccessSource: (_id: string, action: string) => ({ getSnapshot: () => !denied.has(action) }),
          useProjection: (key: string, select: (projection: object) => unknown) =>
            select(
              key === 'acpExecution'
                ? { unsentModelSwitch: { failureSeq: 14, modelConfirmation: needsConfirmation ? target : undefined } }
                : { next, lastUsed: target },
            ),
          useSession: (selector: (session: object) => unknown) => selector({ running: false }),
          remote: { confirmUnsentModel: confirm, retryModelSwitchInput: resend },
          t: copy.t,
        } as never),
      ),
    )
  const button = (view: unknown) => elements(view).find((el) => typeof el.props.onClick === 'function')
  const click = (view: unknown) => (button(view)!.props.onClick as () => Promise<void>)()
  return { current, target, denied, copy, confirm, resend, button, click }
}

it('confirms one named model without sending, then only resends the ticket on a separate click', async () => {
  const h = unsentInput()
  const start = h.current()
  expect(text(start)).toContain(h.target.model)
  expect(text(start)).toContain(en.confirmUnsentModel)
  expect(text(start)).not.toContain(en.resendUnsentMessage)
  const check = Promise.withResolvers<unknown>()
  h.confirm.mockReturnValueOnce(check.promise)
  const pending = h.click(start)
  await h.click(start)
  expect(h.confirm).toHaveBeenCalledExactlyOnceWith('test', 14, expect.any(AbortSignal))
  expect(h.button(h.current())?.props.disabled).toBe(true)
  check.resolve({ ok: true })
  await pending
  h.copy.switch()
  const confirmed = h.current()
  expect(text(confirmed)).toContain(zh.resendUnsentMessage)
  expect(h.resend).not.toHaveBeenCalled()
  await Promise.all([h.click(confirmed), h.click(confirmed)])
  expect(h.resend).toHaveBeenCalledExactlyOnceWith('test', { failureSeq: 14, ...h.target })
})

it('offers model selection guidance on a failed check without exposing the Host error', async () => {
  const h = unsentInput()
  h.confirm.mockResolvedValueOnce({ ok: false, error: { code: 'dsh-acp/config', message: 'PRIVATE_FAILURE' } })
  await h.click(h.current())
  expect(text(h.current())).toContain(en.unsentModelFailed)
  h.copy.switch()
  expect(text(h.current())).toContain(zh.unsentModelFailed)
  expect(text(h.current())).not.toContain('PRIVATE_FAILURE')
  expect(h.resend).not.toHaveBeenCalled()
  await h.click(h.current())
  h.resend.mockResolvedValueOnce({
    ok: false,
    error: { code: 'session/agent-busy', details: { reason: 'MODEL_CONFIRMATION_REQUIRED' } },
  })
  await h.click(h.current())
  expect(text(h.current())).toContain(zh.confirmUnsentModel)
  expect(text(h.current())).not.toContain(zh.resendUnsentMessage)
})

it('checks access at the click boundary and cancels pending confirmation on unmount', async () => {
  const h = unsentInput()
  for (const key of [
    'session/prompt',
    'dshAcp/retryModelSwitchInput',
    'session/selectModel',
    'dshAcp/setAgentSessionOption',
    'dshAcp/retryOriginal',
    'dshAcp/confirmUnsentModel',
  ]) {
    const start = h.current()
    h.denied.add(key)
    await h.click(start)
    expect(h.button(h.current())).toBeUndefined()
    h.denied.clear()
    reset()
  }
  expect(h.confirm).not.toHaveBeenCalled()
  const checking = h.click(h.current())
  reset()
  await checking
  expect(h.confirm.mock.calls[0]![2].aborted).toBe(true)
  expect(text(h.current())).toContain(en.confirmUnsentModel)
  expect(h.resend).not.toHaveBeenCalled()
})

it('allows a new concrete choice on the same Agent and retires an invalidated resend button', async () => {
  const h = unsentInput()
  for (const next of [null, { ...h.target, provider: 'acp-other' }, { ...h.target, model: 'dsh-acp:current-config' }]) {
    expect(h.button(h.current(next))).toBeUndefined()
  }
  const other = { ...h.target, model: 'alternative' }
  const retry = h.current(other)
  expect(text(retry)).toContain(other.model)
  expect(text(retry)).toContain(en.resendUnsentMessage)
  h.resend.mockResolvedValueOnce({
    ok: false,
    error: { code: 'session/agent-busy', details: { reason: 'STALE_ACP_MODEL_SWITCH' } },
  })
  await h.click(retry)
  expect(h.resend).toHaveBeenCalledExactlyOnceWith('test', { failureSeq: 14, ...other })
  expect(h.confirm).not.toHaveBeenCalled()
  expect(text(h.current(other))).toContain(en.unsentStale)
  expect(h.button(h.current(other))).toBeUndefined()
})

it('guides an incompatible image retry to the model menu without reconnecting', async () => {
  const h = unsentInput(false)
  h.resend.mockResolvedValueOnce({
    ok: false,
    error: { code: 'session/attachment-invalid', details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } },
  })
  await h.click(h.current())
  expect(text(h.current())).toContain(en.unsentImageUnsupported)
  h.copy.switch()
  expect(text(h.current())).toContain(zh.unsentImageUnsupported)
  expect(h.confirm).not.toHaveBeenCalled()
  expect(text(h.current())).toContain(zh.resendUnsentMessage)
})
