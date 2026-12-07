import { expect, it, vi } from 'vitest'
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: 'Button',
  Input: 'Input',
  Menu: 'Menu',
  Tag: 'Tag',
  Switch: 'Switch',
  Tooltip: 'Tooltip',
  IconPlusOutlineMedium: 'Plus',
  IconChevronDownOutlineMedium: 'Chevron',
  IconRefreshOutlineMedium: 'Refresh',
}))
import { AcpSection, type AcpSectionWire } from '../../../src/client/ui/AcpSection.ts'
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
function renderPanel(snapshot: AcpPanelSnapshot, locale = en) {
  const panel: AcpSectionWire = {
    accountUsage: vi.fn(),
    refreshHealth: vi.fn(),
    refreshAgentHealth: vi.fn(),
    saveAgent: vi.fn(),
    deleteAgent: vi.fn(),
    setAiApproval: vi.fn(),
    defaultAgentPreset: vi.fn(),
    setLegacyAcpPreset: vi.fn(),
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
    const off = renderPanel(snapshot, locale)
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
    const reviewMenu = (tree: unknown) =>
      nodes(tree).find(
        (node) =>
          node.type === 'Menu' &&
          node.props.listClassName !== undefined &&
          (node.props.items as { label: string }[]).some((item) => item.label === 'Work · Fast'),
      )
    expect(reviewMenu(off.tree)).toBeDefined()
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
    const menu = reviewMenu(on.tree)!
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
    const names = nodes(duplicate.tree).find((node) => node.type === 'Menu' && node.props.listClassName !== undefined)!
      .props.items as { label: string }[]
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
    const offlineChoice = nodes(missing.tree).find(
      (node) => node.type === 'Switch' && node.props.label === locale.reviewAskHighRisk,
    )!
    expect(offlineChoice.props).toMatchObject({ checked: true, disabled: false })
    ;(offlineChoice.props.onChange as (next: boolean) => void)(false)
    expect(missing.panel.setHighRiskAction).toHaveBeenCalledWith('deny')
    const mismatch: AcpPanelSnapshot['health'] = {
      ...snapshot.health,
      rows: [
        {
          ...row,
          devinReviewModels: [],
          reviewVersionUnsupported: true,
          probe: {
            status: 'ok',
            at: 1,
            modelCount: 1,
            authMethods: [],
            agentInfo: { name: 'affogato', version: '3000.14.30822' },
            capabilities: null,
            cleanup: null,
            capabilityHash: null,
            protocolVersion: 1,
            versionCompatibility: null,
            matrix: [],
          },
        },
      ],
    }
    const notice = locale.reviewVersionUnsupported.replace('{name}', config.name).replace('{version}', '3000.14.30822')
    const unsupportedVersion = text(renderPanel({ ...snapshot, health: mismatch }, locale).tree)
    expect(unsupportedVersion).toContain(notice)
    expect(unsupportedVersion).not.toContain(locale.aiApprovalHelp)
    expect(unsupportedVersion).not.toContain(locale.reviewDenyOnDecline)
    expect(unsupportedVersion).not.toContain(locale.reviewCatalogEmpty)
    expect(
      text(renderPanel({ settings: { ...snapshot.settings, aiApproval: true }, health: mismatch }, locale).tree),
    ).toContain(notice)
    expect(text(missing.tree)).not.toContain(notice)
    const unsupported = { ...snapshot.health, rows: [], localReviewUnavailable: true as const }
    expect(text(renderPanel({ ...snapshot, health: unsupported }, locale).tree)).toContain(locale.aiApprovalUnavailable)
    expect(
      text(renderPanel({ health: unsupported, settings: { ...snapshot.settings, aiApproval: true } }, locale).tree),
    ).toContain(locale.aiApprovalUnavailable)
  },
)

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
  const remove = buttons.find((node) => text(node) === locale.remove)
  expect(remove).toBeDefined()
  expect(remove?.props.disabled).toBe(false)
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
