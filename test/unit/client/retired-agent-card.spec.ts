import { expect, it, vi } from 'vitest'
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: 'Button',
  Input: 'Input',
  Menu: 'Menu',
  StateDot: 'StateDot',
  IconTerminalOutlineMedium: 'Terminal',
  Switch: 'Switch',
  Tooltip: 'Tooltip',
  IconPlusOutlineMedium: 'Plus',
  IconChevronDownOutlineMedium: 'Chevron',
  IconSearchOutlineMedium: 'Search',
  IconRefreshOutlineMedium: 'Refresh',
}))
import { AcpSection, type AcpSectionWire } from '../../../src/client/ui/AcpSection.ts'
import { healthDiagnostic } from '../../../src/client/ui/agent-health-diagnostics.ts'
import { zh, en } from '../../../src/client/ui/locales.ts'
import type { AcpPanelSnapshot } from '../../../src/client/data/stores/panel-store.ts'

type Node = { type: string | ((props: Record<string, unknown>) => unknown); props: Record<string, unknown> }
function isNode(value: unknown): value is Node {
  return value !== null && typeof value === 'object' && 'type' in value && 'props' in value
}
function expand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expand)
  if (!isNode(value)) return value
  if (typeof value.type === 'function') return expand(value.type(value.props))
  return { ...value, props: { ...value.props, children: expand(value.props.children) } }
}
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!isNode(value)) return []
  return [value, ...nodes(value.props.children)]
}
function text(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(text).join(' ')
  return isNode(value) ? text(value.props.children) : ''
}
function renderPanel(snapshot: AcpPanelSnapshot, locale = en, mayManage = true) {
  const panel: AcpSectionWire = {
    accountUsage: vi.fn(),
    storageUsage: vi.fn(),
    scanLocalAgents: vi.fn(),
    scheduleStorageCompaction: vi.fn(),
    refreshHealth: vi.fn(),
    refreshAgentHealth: vi.fn(),
    saveAgent: vi.fn(),
    deleteAgent: vi.fn(),
    setAiApproval: vi.fn(),
    setDelegationInteraction: vi.fn(),
    setFollowParentMode: vi.fn(),
    setExpandAgentSettings: vi.fn(),
    setSessionTool: vi.fn(),
    setHighRiskAction: vi.fn(),
    selectReviewModel: vi.fn(),
    countBoundSessions: vi.fn(),
  }
  const tree = expand(
    AcpSection({
      t: (key, params) => locale[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? '')),
      useRemoteAccess: (action) => action !== 'settings/mutate' || mayManage,
      useStore: (selector) => selector(snapshot),
      panel,
    }),
  )
  return { panel, tree }
}

it.each([zh, en])(
  'shows one shared selector and only known choices, preserving upgraded accounts until selected',
  (locale) => {
    const config = {
      name: 'Team Devin',
      command: '/opt/tools/devin',
      args: ['acp'],
      env: {},
      runtime: 'devin' as const,
    }
    const row = {
      id: 'company',
      ...config,
      loginHint: null,
      executable: true,
      version: null,
      state: 'saved-unverified' as const,
      probe: { status: 'never' as const, at: null },
      reviewIdentity: 'aaaaaaaaaaaaaaaa',
      devinReviewModels: [{ id: 'review-2', name: 'Reviewer Two' }],
    }
    const work = { name: 'Work', command: 'opencode', args: ['acp'], env: {} }
    const { devinReviewModels: _devinChoices, ...facts } = row
    const openCode = { ...facts, ...work, id: 'work', openCodeReviewModels: [{ id: 'work/fast', name: 'Fast' }] }
    const snapshot: AcpPanelSnapshot = {
      settings: {
        status: 'ready',
        writable: true,
        agents: { company: config, work, home: { ...work, name: 'Home', openCodeReviewModel: 'old/custom' } },
        aiApproval: false,
        devinReviewModel: 'review-2',
        revision: 3,
      },
      health: {
        status: 'ready',
        rows: [row, openCode, { ...openCode, id: 'home', openCodeReviewModels: [] }],
        fetchedAt: 1,
        message: undefined,
        checkingAgentIds: [],
        agentErrors: {},
      },
    }
    const restricted = renderPanel(snapshot, locale, false)
    expect(text(restricted.tree)).toContain(locale.readOnly)
    expect(text(restricted.tree)).not.toContain(locale.scanLocal)
    expect(text(restricted.tree)).not.toContain(locale.maintenanceSettings)
    expect(nodes(restricted.tree).filter((node) => node.props['data-dsh-acp-account'] !== undefined)).toHaveLength(0)
    expect(
      nodes(restricted.tree)
        .filter((node) => node.type === 'Button' && text(node) === locale.refresh)
        .map((node) => node.props.disabled),
    ).toEqual([true, true, true])
    const off = renderPanel(snapshot, locale)
    const controls = nodes(off.tree).flatMap((node) => {
      if (node.type === 'h2' && text(node) === locale.agentConfiguration) return ['title']
      if (node.type === 'Menu' && text(node.props.anchor).trim() === locale.scanLocal) return ['scan']
      if (
        node.type === 'Menu' &&
        isNode(node.props.anchor) &&
        node.props.anchor.props['data-dsh-acp-add'] !== undefined
      )
        return ['add']
      if (node.props['data-dsh-acp-agent'] !== undefined) return ['agent']
      if (node.type === 'button' && text(node).trim() === locale.refreshAll) return ['check']
      return []
    })
    expect(controls).toEqual(['title', 'add', 'scan', 'agent', 'agent', 'agent', 'check'])
    expect(text(off.tree)).toContain(locale.storageTitle)
    expect(off.panel.storageUsage).not.toHaveBeenCalled()
    const switches = nodes(off.tree).filter((node) => node.type === 'Switch' && node.props.label === locale.aiApproval)
    expect(switches).toHaveLength(1)
    expect(switches[0]!.props).toMatchObject({ checked: false, label: locale.aiApproval })
    expect(text(off.tree)).toContain(locale.aiApprovalHelp)
    expect(text(off.tree)).not.toContain(locale.reviewDenyOnDecline)
    const firstVisit = renderPanel({ ...snapshot, settings: { ...snapshot.settings, agents: {} } }, locale)
    for (const step of [locale.setupInstall, locale.setupAdd, locale.setupSelect]) {
      expect(text(firstVisit.tree)).toContain(step)
      expect(text(off.tree)).not.toContain(step)
    }
    const reviewMenu = (tree: unknown) => {
      const menus = nodes(tree).filter(
        (node) =>
          node.type === 'Menu' &&
          isNode(node.props.anchor) &&
          node.props.anchor.props['aria-label'] === locale.reviewModel,
      )
      expect(menus).toHaveLength(1)
      return menus[0]!
    }
    expect(reviewMenu(off.tree).props.items).toContainEqual(expect.objectContaining({ label: 'Work · Fast' }))
    ;(switches[0]!.props.onChange as (next: boolean) => void)(true)
    expect(off.panel.setAiApproval).not.toHaveBeenCalled()
    const on = renderPanel({ ...snapshot, settings: { ...snapshot.settings, aiApproval: true } }, locale)
    const disposition = nodes(on.tree).find(
      (node) => node.type === 'Switch' && node.props.label === locale.reviewAskHighRisk,
    )!
    expect(disposition.props.checked).toBe(true)
    expect(text(on.tree)).toContain(locale.reviewAskOnDecline)
    ;(disposition.props.onChange as (next: boolean) => void)(false)
    expect(on.panel.setHighRiskAction).toHaveBeenCalledWith('deny')
    const menu = reviewMenu(on.tree)
    expect(text(menu.props.anchor)).toContain(locale.reviewLegacy)
    const choices = menu.props.items as { id: string; label: string }[]
    expect(choices.map((c) => c.label)).toEqual(['Team Devin · Reviewer Two', 'Work · Fast'])
    ;(menu.props.onSelect as (value: string) => void)(choices[1]!.id)
    expect(on.panel.selectReviewModel).toHaveBeenCalledWith(
      { profileId: 'work', model: 'work/fast', identity: 'aaaaaaaaaaaaaaaa' },
      false,
    )
    const duplicate = renderPanel(
      {
        ...snapshot,
        settings: { ...snapshot.settings, agents: { ...snapshot.settings.agents, other: work } },
        health: { ...snapshot.health, rows: [openCode, { ...openCode, id: 'other' }] },
      },
      locale,
    )
    const names = reviewMenu(duplicate.tree).props.items as { label: string }[]
    expect(names.map((item) => item.label)).toEqual([
      'Work · Fast (work / work/fast)',
      'Work · Fast (other / work/fast)',
    ])
    const missing = renderPanel(
      {
        ...snapshot,
        settings: {
          ...snapshot.settings,
          aiApproval: true,
          reviewSelection: { profileId: 'deleted', model: 'model1', identity: '1234567890123456' },
        },
      },
      locale,
    )
    expect(text(missing.tree)).toContain(locale.reviewModelMissing)
    expect(text(missing.tree)).toContain(locale.reviewCheck)
    const offlineChoice = nodes(missing.tree).find(
      (node) => node.type === 'Switch' && node.props.label === locale.reviewAskHighRisk,
    )!
    expect(offlineChoice.props).toMatchObject({ checked: true, disabled: false })
    ;(offlineChoice.props.onChange as (next: boolean) => void)(false)
    expect(missing.panel.setHighRiskAction).toHaveBeenCalledWith('deny')
    const emptyCatalog = { ...snapshot.health, rows: [{ ...row, devinReviewModels: [] }] }
    const noModels = renderPanel({ ...snapshot, health: emptyCatalog }, locale)
    expect(text(noModels.tree)).toContain(locale.reviewNoModels)
    expect(
      nodes(noModels.tree).find((node) => node.type === 'Switch' && node.props.label === locale.aiApproval)?.props
        .disabled,
    ).toBe(true)
    expect(text(noModels.tree)).not.toContain(locale.reviewCatalogEmpty)
    const unsupported = { ...snapshot.health, rows: [], localReviewUnavailable: true as const }
    expect(text(renderPanel({ ...snapshot, health: unsupported }, locale).tree)).toContain(locale.aiApprovalUnavailable)
    expect(
      text(renderPanel({ health: unsupported, settings: { ...snapshot.settings, aiApproval: true } }, locale).tree),
    ).toContain(locale.aiApprovalUnavailable)
  },
)

it.each([zh, en])('localizes provider probe failures without displaying Host diagnostics', (locale) => {
  for (const [failureKind, key] of [
    ['ACP_RATE_LIMITED', 'probeRateLimited'],
    ['ACP_UPSTREAM_ERROR', 'probeUpstreamError'],
    ['ACP_CONTEXT_WINDOW_EXCEEDED', 'probeContextWindowExceeded'],
    ['ACP_MODEL_UNAVAILABLE', 'probeModelUnavailable'],
    ['unknown', 'probeProtocolError'],
  ] as const) {
    const message = 'private detail [acperr-20300101T010203Z-1-abcdef]'
    const result = healthDiagnostic((k) => locale[k].replace('{reference}', ''), 'test', {
      id: 'test',
      name: 'Test',
      command: 'test',
      args: [],
      loginHint: null,
      executable: true,
      version: null,
      state: 'unavailable',
      probe: { status: 'error', at: 1, phase: 'session', failureKind, message },
    })
    expect(result).toEqual({
      message: locale[key].replace('{reference}', ''),
      reference: 'acperr-20300101T010203Z-1-abcdef',
    })
  }
})

it.each([zh, en])('shows a localized retired configuration and keeps explicit deletion available', (locale) => {
  const config = { name: 'Old saved profile', command: 'old-cli', args: [], env: {}, runtime: 'kimi' as const }
  const snapshot: AcpPanelSnapshot = {
    settings: {
      status: 'ready',
      writable: true,
      agents: { old: config },
      aiApproval: false,
      devinReviewModel: 'swe-2-high',
      revision: 1,
    },
    health: {
      status: 'ready',
      rows: [
        {
          id: 'old',
          name: config.name,
          command: config.command,
          args: [],
          loginHint: null,
          executable: false,
          version: null,
          state: 'unavailable',
          unavailableReason: 'agent-retired',
          probe: { status: 'never', at: null },
        },
      ],
      fetchedAt: 1,
      message: undefined,
      checkingAgentIds: [],
      agentErrors: {},
    },
  }
  const { tree } = renderPanel(snapshot, locale)
  expect(text(tree)).toContain(locale.agentConfiguration)
  expect(text(tree)).not.toContain(locale === en ? zh.agentConfiguration : en.agentConfiguration)
  expect(text(tree)).toContain(locale.agentRetired)
  expect(text(tree)).toContain(locale.stateAgentRetired)
  const row = nodes(tree).find((node) => node.props['data-dsh-acp-agent'] === 'old')
  const buttons = nodes(row).filter((node) => node.type === 'Button')
  expect(buttons.find((node) => text(node) === locale.refresh)?.props.disabled).toBe(true)
  const actions = nodes(row).find((node) => node.type === 'Menu')!
  const remove = (actions.props.items as { id: string }[]).find((item: { id: string }) => item.id === 'delete')
  expect(remove).toMatchObject({ label: locale.remove, disabled: false, danger: true })
})

it('recovers a failed Host health read even when the user has no configured Agent', () => {
  const { tree, panel } = renderPanel({
    settings: {
      status: 'ready',
      writable: true,
      agents: {},
      aiApproval: false,
      devinReviewModel: 'swe-2-high',
      revision: 1,
    },
    health: {
      status: 'unreachable',
      rows: [],
      fetchedAt: undefined,
      message: 'offline',
      checkingAgentIds: [],
      agentErrors: {},
    },
  })
  const retry = nodes(tree).find((node) => node.type === 'button' && text(node).trim() === en['activity.detailRetry'])
  expect(retry?.props.disabled).toBe(false)
  ;(retry!.props.onClick as () => void)()
  expect(panel.refreshHealth).toHaveBeenCalledExactlyOnceWith(false)
})

it.each([zh, en])('keeps the launch diagnostic and a single edit action while rechecking', (locale) => {
  const id = 'constructor' // Valid ID, also inherited by an empty error map.
  const config = { name: 'Devin', command: 'devin', args: [], env: {} }
  const snapshot: AcpPanelSnapshot = {
    settings: {
      status: 'ready',
      writable: true,
      agents: { [id]: config },
      aiApproval: false,
      devinReviewModel: 'swe-2-high',
      revision: 1,
    },
    health: {
      status: 'loading',
      fetchedAt: 1,
      message: undefined,
      checkingAgentIds: [id],
      agentErrors: {},
      rows: [
        {
          id,
          ...config,
          loginHint: null,
          executable: false,
          version: null,
          state: 'unavailable',
          probe: {
            status: 'error',
            at: 1,
            phase: 'initialize',
            failureKind: 'spawn-failure',
            message: '[acperr-20300101T010203Z-1-abcdef]',
          },
        },
      ],
    },
  }
  const { tree } = renderPanel(snapshot, locale)
  const card = nodes(tree).find((node) => node.props['data-dsh-acp-agent'] === id)
  expect(text(card)).toContain(locale.refreshing)
  expect(text(card)).toContain('acperr-20300101T010203Z-1-abcdef')
  expect(
    nodes(card)
      .filter((node) => node.type === 'Button')
      .map(text),
  ).toEqual([locale.refresh, locale.edit])
})

it.each([zh, en])(
  'distinguishes an unavailable check from a failed Agent probe and preserves only prior diagnostics during a retry',
  (locale) => {
    const agent = { name: 'Sample', command: 'sample', args: [], env: {} }
    const profile = { ...agent, id: 'example', loginHint: null, executable: true, version: null }
    const snapshot: AcpPanelSnapshot = {
      settings: {
        status: 'ready',
        writable: true,
        agents: { example: agent },
        aiApproval: false,
        devinReviewModel: 'swe-2-high',
        revision: 1,
      },
      health: {
        status: 'ready',
        fetchedAt: 1,
        message: undefined,
        checkingAgentIds: [],
        agentErrors: { example: 'sensitive transport detail' },
        rows: [
          {
            ...profile,
            state: 'ready',
            probe: {
              status: 'ok',
              at: 1,
              modelCount: 1,
              authMethods: null,
              agentInfo: null,
              capabilities: null,
              cleanup: null,
              capabilityHash: null,
              protocolVersion: 1,
              versionCompatibility: 'current',
              matrix: [],
            },
          },
        ],
      },
    }
    function check(health: AcpPanelSnapshot['health'], label: string, dot: string) {
      const { tree } = renderPanel({ ...snapshot, health }, locale)
      const row = nodes(tree).find((node) => node.props['data-dsh-acp-agent'] === 'example')
      expect(text(row)).not.toContain(locale.stateReady)
      expect(text(row)).toContain(label)
      expect(text(row)).not.toContain('sensitive transport detail')
      expect(nodes(row).find((node) => node.type === 'StateDot')?.props.state).toBe(dot)
      return row
    }
    const failed = check(snapshot.health, locale.stateCheckIncomplete, 'warning')
    expect(text(failed)).toContain(locale.healthCheckTransportFailed.replace('{reference}', ''))
    check({ ...snapshot.health, status: 'unreachable', agentErrors: {} }, locale.stateCheckIncomplete, 'warning')
    check({ ...snapshot.health, status: 'loading', agentErrors: {} }, locale.readingHealth, 'ongoing')
    for (const state of ['auth-required', 'incompatible'] as const) {
      const unavailable = check(
        { ...snapshot.health, rows: snapshot.health.rows.map((row) => ({ ...row, state })) },
        locale.stateCheckIncomplete,
        'warning',
      )
      expect(text(unavailable)).not.toContain(locale.incompatibleInstruction)
      expect(text(unavailable)).not.toContain(locale.loginGenericInstruction)
    }
    const retry = check({ ...snapshot.health, checkingAgentIds: ['example'] }, locale.refreshing, 'ongoing')
    expect(text(retry)).toContain(locale.previousDiagnostic.replace('{message}', ''))
    expect(nodes(retry).some((node) => node.props.role === 'alert')).toBe(false)
    const probe: AcpPanelSnapshot['health'] = {
      ...snapshot.health,
      agentErrors: {},
      rows: [
        {
          ...profile,
          state: 'unavailable',
          executable: false,
          probe: {
            status: 'error',
            at: 2,
            phase: 'initialize',
            failureKind: 'spawn-failure',
            message: '[acperr-20300101T010203Z-1-abcdef]',
          },
        },
      ],
    }
    check(probe, locale.stateLastCheckFailed, 'warning')
    const pending = check({ ...probe, checkingAgentIds: ['example'] }, locale.refreshing, 'ongoing')
    expect(text(pending)).toContain('acperr-20300101T010203Z-1-abcdef')
    expect(nodes(pending).find((node) => node.type === 'Button' && text(node) === locale.refresh)?.props.disabled).toBe(
      true,
    )
  },
)
