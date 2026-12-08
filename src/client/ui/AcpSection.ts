/** Agent configuration and connection health on the DSH plugin detail page. */

import { createElement as h, useEffect, useRef, useState } from 'react'
import {
  delegationInteractions,
  nativeFileToolNames,
  isDelegationInteraction,
  type DelegationInteraction,
} from '../../contract/delegation.ts'
import type { ReactNode } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-directory-picker-browse/client'
import type {} from '@deepseek-ai/dsh-client-ui-directory-picker-native/client'
import type { RenderFactorySlot, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { OpenCodeProjectTool } from '../../contract/opencode-project-tools.ts'
import {
  Button,
  Input,
  IconChevronDownOutlineMedium,
  IconPlusOutlineMedium,
  IconRefreshOutlineMedium,
  Menu,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  agentLoginHint,
  draftFromAgent,
  draftFromCatalogEntry,
  dropMaskedEnvKey,
  emptyDraft,
  errorMessageOf,
  healthRowOf,
  parseArgsText,
  sortedAgentIds,
  validateAgentDraft,
} from '../data/logic.ts'
import { localizedDiagnostic } from '../data/diagnostics.ts'
import { catalogEntries, catalogEntryOf, catalogInstallUrl, type AcpCatalogEntry } from '../data/catalog.ts'
import type { AcpAgentConfig, AcpProviderHealth, AgentDraft, DraftError } from '../data/logic.ts'
import type { AcpLocaleKey } from './locales.ts'
import type { AcpPanelSnapshot, HealthState } from '../data/stores/panel-store.ts'
import css from './AcpSection.module.css'
import { accountUsageLinks, accountUsageProvider, type AcpAccountUsageView } from '../../contract/account-usage.ts'
import { acpProbeConfigKey } from '../../contract/agent-config.ts'
import { supportsOpenCodeProjectTools } from '../../contract/opencode-project-tools.ts'
import type { ApprovalReviewSelection, ReviewHighRiskAction } from '../../contract/approval-review.ts'
import { ApprovalReviewPreference } from './ApprovalReviewPreference.ts'
import { AccountUsageRow } from './AccountUsageRow.ts'

/** The section's translate seat (slot renderer binds it from the entry's `locale` declaration). */
export type AcpTranslate = (key: AcpLocaleKey, params?: Record<string, string | number>) => string

/** The framework-synthesized selector hook over the entry's store (PropsStore share). */
type UsePanelStore = <S>(selector: (snapshot: AcpPanelSnapshot) => S, equal?: (a: S, b: S) => boolean) => S

/** The controller wire handed to the section (bound in apply; plain callbacks). */
export interface AcpSectionWire {
  accountUsage(id: string, refresh: boolean): Promise<AcpAccountUsageView>
  /** Passing true probes the configured Agents. The default reads their saved health. */
  refreshHealth(recheck?: boolean): void
  refreshAgentHealth(agentId: string): void
  saveAgent(editingId: string | undefined, draft: AgentDraft): Promise<string | undefined>
  deleteAgent(id: string): Promise<string | undefined>
  notifyOutcome?(outcome: 'saved' | 'save-failed' | 'deleted' | 'delete-failed'): void
  defaultAgentPreset(): Promise<string | undefined>
  setSessionTool(name: 'createAgentSessionTool' | 'handoffHistoryTool', enabled: boolean): Promise<string | undefined>
  setDelegationInteraction(value: DelegationInteraction): Promise<string | undefined>
  setFollowParentMode(value: boolean): Promise<string | undefined>
  setExpandAgentSettings(enabled: boolean): Promise<string | undefined>
  setLegacyAcpPreset(enabled: boolean | undefined): Promise<string | undefined>
  setAiApproval(enabled: boolean): Promise<string | undefined>
  setHighRiskAction(action: ReviewHighRiskAction): Promise<string | undefined>
  selectReviewModel(selection: ApprovalReviewSelection, enable: boolean): Promise<string | undefined>
  /**
   * 删除确认提示：该 profile 的既有会话 binding 计数；undefined = 计数不可
   * 得（RPC 失败/畸形），确认块退回无计数的基础文案（不冒充 0）。
   */
  countBoundSessions(id: string): Promise<number | undefined>
}

/** Injected props of the section; Partial because the renderer erases the share boundary. */
type DirectoryPicker = { render: RenderFactorySlot; factory: 'directory.browser.web' | 'directory.browser.native' }

interface AcpSectionProps {
  renderFactorySlot?: RenderFactorySlot
  useProjectDirectoryFlow?: (select: (value: boolean) => boolean) => boolean
  useRemoteAccess?: PropsRuntime<'plugins.bundle.config'>['useRemoteAccess']
  t?: AcpTranslate | undefined
  useStore?: UsePanelStore | undefined
  panel?: AcpSectionWire | undefined
}

/** Which editor card is open; the add flow carries its seed draft (empty or a one-click template). */
type EditorState = { readonly key: number } & ({ mode: 'add'; seed: AgentDraft } | { mode: 'edit'; id: string })

const delegationLabels = {
  members: 'delegationMembers',
  interactive: 'delegationInteractive',
  team: 'delegationTeam',
} as const

interface InputEvent {
  target: { value: string }
}
/** Wait for the native plugin detail slot to supply its configuration store and actions. */
export function AcpSection(props: AcpSectionProps): ReactNode {
  const { t, useStore, panel } = props
  const available = props.useProjectDirectoryFlow?.((value) => value)
  const mayBrowse = props.useRemoteAccess?.('directoryPicker/list')
  const mayPick = props.useRemoteAccess?.('directoryPicker/pick')
  const kind = (globalThis as { __DSH_DIRECTORY_PICKER_BACKEND__?: { kind?: string } }).__DSH_DIRECTORY_PICKER_BACKEND__
    ?.kind
  const factory =
    kind === 'browse' && mayBrowse
      ? 'directory.browser.web'
      : kind === 'native' && mayPick
        ? 'directory.browser.native'
        : undefined
  const picker: DirectoryPicker | undefined =
    available && factory && props.renderFactorySlot ? { render: props.renderFactorySlot, factory } : undefined
  if (t === undefined || useStore === undefined || panel === undefined) return null
  return h(Loaded, { t, useStore, panel, picker })
}

function Loaded({
  picker,
  t,
  useStore,
  panel,
}: {
  t: AcpTranslate
  useStore: UsePanelStore
  panel: AcpSectionWire
  picker?: DirectoryPicker | undefined
}): ReactNode {
  const snapshot = useStore((value) => value)
  const [editor, setEditor] = useState<EditorState | null>(null)
  const editorKey = useRef(0)
  // Delegate placement, scrolling, focus and keyboard interaction to the native Menu.
  const [defaultModeConflict, setDefaultModeConflict] = useState(false)
  const [savingTool, setSavingTool] = useState(false)
  const [savingLayout, setSavingLayout] = useState(false)
  const [savingPreset, setSavingPreset] = useState(false)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const addTrigger = useRef<HTMLButtonElement>(null)
  const addFooter = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const trigger = addTrigger.current
    if (!addMenuOpen || trigger === null) return
    const close = () => {
      if (addFooter.current?.closest('[role="menu"]')?.contains(trigger.ownerDocument.activeElement))
        trigger.focus({ preventScroll: true })
      setAddMenuOpen(false)
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.intersectionRatio === 0) close()
    })
    observer.observe(trigger)
    // Scrolling the trigger into view can queue a scroll event that arrives after the click.
    const anchorAtOpen = trigger.getBoundingClientRect()
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !event.target.contains(trigger)) return
      const anchor = trigger.getBoundingClientRect()
      if (anchor.top !== anchorAtOpen.top || anchor.left !== anchorAtOpen.left) close()
    }
    const doc = trigger.ownerDocument
    doc.addEventListener('scroll', onScroll, true)
    return () => {
      observer.disconnect()
      doc.removeEventListener('scroll', onScroll, true)
    }
  }, [addMenuOpen])
  // Opening the panel reads saved health. Adding an Agent or choosing Re-check runs a probe.
  useEffect(() => {
    panel.refreshHealth()
  }, [panel])

  const closeEditor = (key: number, changed: boolean): void => {
    setEditor((previous) => (previous?.key === key ? null : previous))
    if (changed) panel.notifyOutcome?.('saved')
  }
  const openAdd = (seed: AgentDraft): void => {
    setEditor({ key: ++editorKey.current, mode: 'add', seed })
  }
  const openEdit = (id: string): void => {
    if (editor?.mode === 'edit' && editor.id === id) setEditor(null)
    else setEditor({ key: ++editorKey.current, mode: 'edit', id })
  }
  const onDeleted = (id: string): void => {
    // Only the deleted row's own editor closes; an unrelated add/edit draft survives.
    setEditor((previous) => (previous?.mode === 'edit' && previous.id === id ? null : previous))
    panel.notifyOutcome?.('deleted')
  }
  // singleton 冲突的「打开已有配置」出口：关掉当前草稿，改开已有 profile 的编辑器
  const openExisting = (id: string): void => {
    setEditor({ key: ++editorKey.current, mode: 'edit', id })
  }

  const settings = snapshot.settings
  const children: ReactNode[] = []

  if (settings.status !== 'ready') {
    const key =
      settings.status === 'loading'
        ? 'settingsLoading'
        : settings.status === 'unavailable'
          ? 'settingsUnavailable'
          : 'settingsInvalid'
    const cls = settings.status === 'invalid' ? css.error : css.hint
    children.push(h('p', { key: 'status', className: cls }, t(key)))
    return h('div', { className: css.section, 'data-dsh-acp-panel': '' }, children)
  }

  const readOnly = !settings.writable
  const agents = settings.agents
  const ids = sortedAgentIds(agents)
  children.push(h('h2', { key: 'agents-title', className: css.sectionTitle }, t('agentConfiguration')))

  if (readOnly) children.push(h('p', { key: 'ro', className: css.notice }, t('readOnly')))
  if (snapshot.health.hostVersion !== undefined)
    children.push(
      h(
        'p',
        { key: 'host-version', className: css.notice, role: 'alert' },
        t('hostVersionMismatch', snapshot.health.hostVersion),
      ),
    )
  if (snapshot.health.status === 'unreachable')
    children.push(
      h(
        'p',
        { key: 'unreachable', className: css.notice },
        localizedDiagnostic(t, 'healthUnreachable', snapshot.health.message),
      ),
    )
  const refreshing = snapshot.health.status === 'loading'
  const checkingAnyAgent = snapshot.health.checkingAgentIds.length > 0
  const checkAll = ids.length > 1
  const retryHealth = snapshot.health.status === 'unreachable' || snapshot.health.hostVersion !== undefined

  if (ids.length === 0 && editor?.mode !== 'add') {
    children.push(
      h(
        'ol',
        { key: 'setup', className: css.setup },
        h('li', null, t('setupInstall')),
        h('li', null, t('setupAdd')),
        h('li', null, t('setupSelect')),
      ),
    )
  }

  if (ids.length > 0) {
    children.push(
      h(
        'ul',
        { key: 'rows', className: css.rows },
        ids.map((id) => {
          const config = agents[id] as AcpAgentConfig
          const editing = editor?.mode === 'edit' && editor.id === id
          return h(AgentCard, {
            picker,
            key: id,
            t,
            id,
            config,
            health: snapshot.health,
            readOnly,
            editing,
            agents,
            panel,
            editorKey: editor?.mode === 'edit' && editor.id === id ? editor.key : -1,
            onCheck: () => {
              if (checkAll) panel.refreshAgentHealth(id)
              else panel.refreshHealth(true)
            },
            onEdit: () => {
              openEdit(id)
            },
            onDeleted,
            onCloseEditor: closeEditor,
            onOpenAgent: openExisting,
          })
        }),
      ),
    )
  }

  if (editor?.mode === 'add') {
    children.push(
      h(
        'div',
        { key: 'add', className: css.rowCard },
        h(AgentForm, {
          picker,
          key: `add-form-${editor.key}`,
          t,
          initial: editor.seed,
          editingId: undefined,
          agents,
          readOnly,
          panel,
          editorKey: editor.key,
          onClose: closeEditor,
          onOpenAgent: openExisting,
        }),
      ),
    )
  }

  // Match the native Models settings footer: two equal-width dashed entry
  // points below the rows. The template chooser itself is the host Menu
  // primitive, so its surface and interaction stay native across themes.
  const customAgentItemId = 'custom'
  const entries = addMenuOpen ? catalogEntries() : []
  const verified = entries.filter((entry) => entry.verification === 'adapter-tested')
  const unverified = entries.filter((entry) => entry.verification === 'unverified')
  const catalogItem = (entry: AcpCatalogEntry) => ({
    id: entry.id,
    label: h(
      'span',
      { className: css.catalogEntry, title: entry.name },
      h('span', { className: css.catalogName }, entry.name),
      entry.version === undefined ? null : h('span', { className: css.catalogVersion }, ` · ${entry.version}`),
    ),
  })
  children.push(
    h(
      'div',
      { key: 'actions', className: css.addActions },
      h(Menu, {
        open: addMenuOpen,
        portal: true,
        dense: true,
        autoFocus: true,
        className: css.addMenu ?? '',
        minWidthFromAnchor: true,
        items: [
          ...(verified.length === 0
            ? []
            : [
                {
                  type: 'label' as const,
                  id: 'verified-label',
                  text: t('catalogVerified', { count: verified.length }),
                },
              ]),
          ...verified.map(catalogItem),
          ...(verified.length === 0 || unverified.length === 0
            ? []
            : [{ type: 'separator' as const, id: 'verification-divider' }]),
          ...(unverified.length === 0
            ? []
            : [
                {
                  type: 'label' as const,
                  id: 'unverified-label',
                  text: t('catalogUnverified', { count: unverified.length }),
                },
              ]),
          ...unverified.map(catalogItem),
        ],
        footer: [
          { id: customAgentItemId, label: h('span', { className: css.catalogEntry, ref: addFooter }, t('addCustom')) },
        ],
        onClose: () => {
          setAddMenuOpen(false)
        },
        onSelect: (id: string) => {
          setAddMenuOpen(false)
          if (id === customAgentItemId) {
            openAdd(emptyDraft())
            return
          }
          const seed = draftFromCatalogEntry(id)
          if (seed !== undefined) openAdd(seed)
        },
        anchor: h(
          'button',
          {
            type: 'button',
            ref: addTrigger,
            className: css.addButton,
            disabled: readOnly,
            'aria-haspopup': 'menu',
            'aria-expanded': addMenuOpen,
            onClick: () => setAddMenuOpen((previous) => !previous),
          },
          h(IconPlusOutlineMedium, { size: 14 }),
          t('addAgent'),
        ),
      }),
      checkAll || retryHealth
        ? h(
            'button',
            {
              type: 'button',
              className: css.addButton,
              disabled: refreshing || checkingAnyAgent,
              onClick: () => {
                panel.refreshHealth(checkAll)
              },
            },
            h(IconRefreshOutlineMedium, { size: 14 }),
            t(refreshing ? 'refreshing' : checkAll ? 'refreshAll' : 'activity.detailRetry'),
          )
        : null,
    ),
  )

  children.push(
    h(
      'div',
      { key: 'composer-layout', className: css.preferenceRow },
      h('span', null, t('expandAgentSettings')),
      h(Switch, {
        label: t('expandAgentSettings'),
        checked: settings.expandAgentSettings === true,
        disabled: readOnly || savingLayout,
        onChange: async (enabled: boolean) => {
          setSavingLayout(true)
          try {
            const error = await panel.setExpandAgentSettings(enabled)
            if (error !== undefined) panel.notifyOutcome?.('save-failed')
          } finally {
            setSavingLayout(false)
          }
        },
      }),
    ),
  )
  children.push(
    h(
      'details',
      { key: 'session-tools', className: css.preferenceDetails },
      h('summary', null, t('sessionTools')),
      ...(['createAgentSessionTool', 'handoffHistoryTool'] as const).map((name) =>
        h(
          'div',
          { key: name, className: css.preferenceRow },
          h('span', null, t(name)),
          h(Switch, {
            label: t(name),
            checked: settings[name] !== false,
            disabled: readOnly || savingTool,
            onChange: async (enabled: boolean) => {
              setSavingTool(true)
              try {
                if ((await panel.setSessionTool(name, enabled)) !== undefined) panel.notifyOutcome?.('save-failed')
              } finally {
                setSavingTool(false)
              }
            },
          }),
        ),
      ),
    ),
  )
  children.push(
    h(
      'details',
      { key: 'delegation', className: css.preferenceDetails },
      h('summary', null, t('delegationSettings')),
      h(
        'label',
        { className: css.preferenceRow },
        t('delegationInput'),
        h(
          'select',
          {
            value: settings.delegationInteraction ?? 'members',
            disabled: readOnly || savingTool,
            onChange: async (event: InputEvent) => {
              const value = event.target.value
              if (!isDelegationInteraction(value)) return
              setSavingTool(true)
              try {
                if ((await panel.setDelegationInteraction(value)) !== undefined) panel.notifyOutcome?.('save-failed')
              } finally {
                setSavingTool(false)
              }
            },
          },
          ...delegationInteractions.map((mode) => h('option', { key: mode, value: mode }, t(delegationLabels[mode]))),
        ),
      ),
      h('p', { className: css.hint }, t('delegationInputHint')),
      h(
        'div',
        { className: css.preferenceRow },
        h('span', null, t('delegationFollowMode')),
        h(Switch, {
          label: t('delegationFollowMode'),
          checked: settings.followParentMode === true,
          disabled: readOnly || savingTool,
          onChange: async (enabled: boolean) => {
            setSavingTool(true)
            try {
              if ((await panel.setFollowParentMode(enabled)) !== undefined) panel.notifyOutcome?.('save-failed')
            } finally {
              setSavingTool(false)
            }
          },
        }),
      ),
    ),
  )
  children.push(h(ApprovalReviewPreference, { key: 'ai-approval', t, snapshot, panel, readOnly }))
  children.push(
    h(
      'details',
      { key: 'legacy-preset', className: css.preferenceDetails },
      h('summary', null, t('legacySessions')),
      h(
        'label',
        { className: css.preferenceRow },
        t('legacyPreset'),
        h(
          'select',
          {
            value: String(settings.legacyAcpPreset ?? 'auto'),
            disabled: readOnly || savingPreset,
            onChange: async (event: InputEvent) => {
              const { value } = event.target
              setSavingPreset(true)
              setDefaultModeConflict(false)
              try {
                if (value === 'false' && (await panel.defaultAgentPreset()) === 'acp-adapter') {
                  setDefaultModeConflict(true)
                  return
                }
                const result = await panel.setLegacyAcpPreset(value === 'auto' ? undefined : value === 'true')
                if (result !== undefined) panel.notifyOutcome?.('save-failed')
              } finally {
                setSavingPreset(false)
              }
            },
          },
          h('option', { value: 'auto' }, t('legacyPresetAuto')),
          h('option', { value: 'true' }, t('legacyPresetOn')),
          h('option', { value: 'false' }, t('legacyPresetOff')),
        ),
      ),
      defaultModeConflict
        ? h('p', { role: 'alert', className: css.notice }, t('legacyPresetIsDefault'))
        : h('p', { className: css.hint }, t('legacyPresetHelp')),
    ),
  )
  return h('div', { className: css.section, 'data-dsh-acp-panel': '' }, children)
}

/** 一个已配置 Agent：默认只展示名称、可操作状态和管理动作。 */
function AgentCard(props: {
  t: AcpTranslate
  id: string
  config: AcpAgentConfig
  health: HealthState
  readOnly: boolean
  editing: boolean
  agents: Record<string, AcpAgentConfig>
  panel: AcpSectionWire
  picker?: DirectoryPicker | undefined
  onEdit(): void
  onCheck(): void
  onDeleted(id: string): void
  editorKey: number
  onCloseEditor(key: number, changed: boolean): void
  onOpenAgent(id: string): void
}): ReactNode {
  const { t, id, config, panel } = props
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  // 删除确认的绑定计数（确认块打开时现取；undefined = 不可得，不冒充 0）
  const [boundCount, setBoundCount] = useState<number | undefined>(undefined)
  const boundCountGeneration = useRef(0)
  useEffect(
    () => () => {
      boundCountGeneration.current += 1
    },
    [],
  )
  const checkingAgent = props.health.checkingAgentIds.includes(id)
  const refreshingPanel = props.health.status === 'loading'
  const checkError = props.health.agentErrors[id]
  const confirmDelete = (): void => {
    setDeleting(true)
    setFailure(undefined)
    void panel
      .deleteAgent(id)
      .then((message) => {
        if (message !== undefined) {
          panel.notifyOutcome?.('delete-failed')
          setFailure(message)
          return
        }
        props.onDeleted(id)
      })
      .catch((error: unknown) => {
        panel.notifyOutcome?.('delete-failed')
        setFailure(errorMessageOf(error))
      })
      .finally(() => {
        setDeleting(false)
      })
  }

  const healthRow = healthRowOf(props.health.rows, id)
  const state = healthRow?.state
  // A failed check is a fact about that check, shown apart from "never checked".
  // It does not claim to track the Agent's login or installation afterwards.
  const lastCheckFailed = state !== 'ready' && (healthRow?.probe.status === 'error' || checkError !== undefined)
  const retired = healthRow?.unavailableReason === 'agent-retired'
  const statusText = retired
    ? t('stateAgentRetired')
    : lastCheckFailed
      ? t('stateLastCheckFailed')
      : state === undefined
        ? t('stateSavedUnverified')
        : stateText(t, state)
  const statusTone = state === 'ready' ? 'success' : retired || lastCheckFailed ? 'warning' : 'neutral'
  const diagnostic = healthDiagnostic(t, config.command, healthRow, checkError)

  const children: ReactNode[] = [
    h(
      'div',
      { key: 'head', className: css.rowHead },
      h(
        'span',
        { className: css.rowIdentity },
        h('span', { className: css.rowName }, config.name),
        h(
          'span',
          { role: 'status' },
          h(Tag, { tone: checkingAgent ? 'neutral' : statusTone }, checkingAgent ? t('refreshing') : statusText),
        ),
      ),
      h(
        'span',
        { className: css.rowActions },
        h(
          Button,
          {
            variant: 'outline',
            size: 'sm',
            disabled: checkingAgent || refreshingPanel || retired,
            onClick: props.onCheck,
          },
          t(refreshingPanel ? 'refreshing' : 'refresh'),
        ),
        h(
          Button,
          {
            variant: 'outline',
            size: 'sm',
            onClick: props.onEdit,
          },
          t('edit'),
        ),
        h(
          Button,
          {
            variant: 'ghost',
            size: 'sm',
            className: css.dangerButton,
            disabled: props.readOnly || deleting,
            onClick: () => {
              setFailure(undefined)
              setBoundCount(undefined)
              setConfirming(true)
              // 进入确认块时现取绑定计数（点击时刻的新鲜事实，不用缓存健康视图）
              const generation = ++boundCountGeneration.current
              void panel
                .countBoundSessions(id)
                .then((count) => {
                  if (boundCountGeneration.current === generation) setBoundCount(count)
                })
                .catch(() => {
                  if (boundCountGeneration.current === generation) setBoundCount(undefined)
                })
            },
          },
          t('remove'),
        ),
      ),
    ),
  ]

  const accountProvider = accountUsageProvider(id, config)
  const accountLinks = accountUsageLinks(id, config)
  if (!props.readOnly && !retired && (accountProvider || accountLinks.length)) {
    children.push(
      h(AccountUsageRow, {
        key: `account:${acpProbeConfigKey(config)}`,
        id,
        t,
        read: accountProvider ? panel.accountUsage : undefined,
        links: accountLinks,
      }),
    )
  }

  if (diagnostic !== undefined) {
    children.push(h('p', { key: 'diagnostic', className: css.error, role: 'alert' }, diagnostic))
  }
  if (state === 'auth-required') {
    const hint = agentLoginHint(id, config)
    children.push(
      h(
        'p',
        { key: 'login-hint', className: css.hint },
        hint === undefined ? t('loginGenericInstruction') : t('loginInstruction', { hint }),
      ),
    )
  }
  if (state === 'incompatible') {
    children.push(h('p', { key: 'incompatible-hint', className: css.hint }, t('incompatibleInstruction')))
  }

  if (confirming) {
    children.push(
      h(
        'div',
        { key: 'delete', className: css.deleteBlock },
        h('p', { className: css.deleteText }, t('removeConfirm', { name: config.name })),
        // 预告：计数 > 0 时明示后果——这些会话将显示 backend-unavailable，
        // 不会静默改用其他 profile（countBoundSessions 不可得不渲染本行，不冒充 0）
        boundCount === undefined || boundCount === 0
          ? null
          : h('p', { className: css.deleteText }, t('removeConfirmBound', { count: boundCount })),
        failure === undefined
          ? null
          : h('p', { className: css.error }, localizedDiagnostic(t, 'actionDeleteFailed', failure)),
        h(
          Button,
          {
            variant: 'ghost',
            className: css.dangerButton,
            disabled: deleting,
            onClick: confirmDelete,
          },
          t(deleting ? 'removing' : 'remove'),
        ),
        h(
          Button,
          {
            variant: 'outline',
            disabled: deleting,
            onClick: () => {
              boundCountGeneration.current += 1
              setConfirming(false)
            },
          },
          t('cancel'),
        ),
      ),
    )
  }

  if (props.editing) {
    children.push(
      h(AgentForm, {
        picker: props.picker,
        key: `edit-${id}-${props.editorKey}`,
        t,
        initial: draftFromAgent(id, config),
        editingId: id,
        agents: props.agents,
        readOnly: props.readOnly,
        panel,
        editorKey: props.editorKey,
        onClose: props.onCloseEditor,
        onOpenAgent: props.onOpenAgent,
      }),
    )
  }

  return h('li', { className: css.rowCard, 'data-dsh-acp-agent': props.id }, children)
}

/** Localize product-owned probe failures from stable facts; never render host prose verbatim. */
function healthDiagnostic(
  t: AcpTranslate,
  command: string,
  health: AcpProviderHealth | undefined,
  transportError?: string | undefined,
): string | undefined {
  if (transportError !== undefined) {
    return localizedDiagnostic(t, 'healthCheckTransportFailed', transportError)
  }
  if (health?.unavailableReason === 'agent-retired') return t('agentRetired')
  if (health?.probe.status !== 'error') return undefined
  const key: AcpLocaleKey =
    health.probe.failureKind === 'spawn-failure'
      ? 'probeNotInstalled'
      : health.probe.failureKind === 'auth_required'
        ? 'probeAuthRequired'
        : health.probe.failureKind === 'resource-exhausted'
          ? 'probeResourceExhausted'
          : health.probe.failureKind === 'timeout'
            ? 'probeTimeout'
            : health.probe.failureKind === 'crash'
              ? 'probeCrash'
              : health.probe.failureKind === 'aborted'
                ? 'probeCancelled'
                : 'probeProtocolError'
  return localizedDiagnostic(t, key, health.probe.message, { command })
}

/**
 * 产品状态只反映上次检查结果，不承诺持续连接。失败类别仍通过下方诊断和登录
 * 指引展示，但不会伪装成可持续跟踪的外部登录状态。
 */
function stateText(t: AcpTranslate, state: AcpProviderHealth['state']): string {
  return t(state === 'ready' ? 'stateReady' : 'stateSavedUnverified')
}

/** The add/edit editor card: staged text fields validated live, saved through the controller. */
function AgentForm(props: {
  t: AcpTranslate
  initial: AgentDraft
  editingId: string | undefined
  agents: Record<string, AcpAgentConfig>
  readOnly: boolean
  panel: AcpSectionWire
  picker?: DirectoryPicker | undefined
  editorKey: number
  onClose(key: number, changed: boolean): void
  /** singleton 冲突的出口：打开占用该 runtime 的已有 profile 的编辑器。 */
  onOpenAgent(id: string): void
}): ReactNode {
  const { t } = props
  const [draft, setDraft] = useState<AgentDraft>(() => props.initial)
  const [busy, setBusy] = useState(false)
  const form = useRef<HTMLDivElement>(null)
  const [invalidSubmissions, setInvalidSubmissions] = useState(0)
  useEffect(() => {
    if (invalidSubmissions > 0) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
  }, [invalidSubmissions])
  const [failure, setFailure] = useState<{
    key: 'actionSaveFailed' | 'projectDirectoryPickerFailed'
    detail?: string
  }>()
  // Built-in templates work with their tested defaults. Keep implementation
  // details out of the common path, while manual profiles open the same fields
  // immediately because command and route identity are required there.
  // A template without a prefilled command needs that field at once.
  const [advancedOpen, setAdvancedOpen] = useState(
    () => props.initial.runtime === undefined || props.initial.command.trim() === '',
  )
  const [optionsOpen, setOptionsOpen] = useState(false)
  const executionPreferences = useRef<HTMLDetailsElement>(null)
  const projectPermissions = useRef<HTMLDetailsElement>(null)
  const disabled = props.readOnly || busy
  const validation = validateAgentDraft(draft, props.agents, props.editingId)
  const scope = props.editingId ?? 'new'

  const edit = (patch: Partial<AgentDraft>): void => {
    setDraft((previous) => ({ ...previous, ...patch }))
    setFailure(undefined)
  }
  const save = (): void => {
    if (validation.config === undefined) {
      setInvalidSubmissions((count) => count + 1)
      if (validation.id !== undefined || validation.command !== undefined) setAdvancedOpen(true)
      if (validation.env !== undefined) setOptionsOpen(true)
      if (validation.nativeFileWorkspaces && executionPreferences.current) executionPreferences.current.open = true
      if (validation.openCodeProjectTools && projectPermissions.current) projectPermissions.current.open = true
      return
    }
    setBusy(true)
    setFailure(undefined)
    void props.panel
      .saveAgent(props.editingId, draft)
      .then((message) => {
        if (message !== undefined) {
          props.panel.notifyOutcome?.('save-failed')
          setFailure({ key: 'actionSaveFailed', detail: message })
          return
        }
        props.onClose(props.editorKey, true)
      })
      .catch((error: unknown) => {
        props.panel.notifyOutcome?.('save-failed')
        setFailure({ key: 'actionSaveFailed', detail: errorMessageOf(error) })
      })
      .finally(() => {
        setBusy(false)
      })
  }

  // Required-field errors stay quiet over a pristine empty field until the
  // first save attempt; format/uniqueness errors answer actual input at once
  // (the CustomProviderCard route-field precedent).
  const shown = (error: DraftError | undefined, value: string): DraftError | undefined =>
    error !== undefined && (invalidSubmissions > 0 || value.trim() !== '') ? error : undefined

  // catalog 播种条目的安装指引（来自 registry 分发事实；纯展示，不自动安装）
  const seededEntry = props.editingId === undefined ? catalogEntryOf(draft.catalogId ?? draft.id) : undefined
  const installUrl = seededEntry && catalogInstallUrl(seededEntry.installHint)
  const loginHint = agentLoginHint(draft.id, { ...draft, args: parseArgsText(draft.argsText) })
  const envCount =
    draft.envText.split('\n').filter((line) => line.trim()).length + Object.keys(draft.maskedEnv ?? {}).length
  const [picking, setPicking] = useState<OpenCodeProjectTool | undefined>()
  const projectTools = draft.openCodeProjectTools ?? []
  const directOpenCode = supportsOpenCodeProjectTools(draft.id.trim(), {
    ...draft,
    command: draft.command.trim(),
    args: parseArgsText(draft.argsText),
  })
  const projectError = validation.openCodeProjectTools

  return h(
    'div',
    { ref: form, className: css.editor },
    h(
      'div',
      { className: css.editorHeader },
      h(
        'span',
        { className: css.editorTitle },
        t(props.editingId === undefined ? 'editorTitleAdd' : 'editorTitleEdit'),
      ),
    ),
    seededEntry !== undefined
      ? h(
          'p',
          { className: css.hint },
          installUrl
            ? h(
                'a',
                { className: css.guideLink, href: installUrl, target: '_blank', rel: 'noopener noreferrer' },
                t('catalogInstallGuide'),
              )
            : t('catalogInstallHint', { hint: seededEntry.installHint }),
        )
      : null,
    seededEntry?.requiresCommand ? h('p', { className: css.hint }, t('catalogManualCommand')) : null,
    textField({
      t,
      id: `dsh-acp-${scope}-name`,
      label: t('fieldName'),
      hint: t('fieldNameHint'),
      error: shown(validation.name, draft.name),
      value: draft.name,
      disabled,
      placeholder: 'Devin',
      onChange: (value) => {
        edit({ name: value })
      },
    }),
    h(
      'button',
      {
        type: 'button',
        className: css.advancedToggle,
        'aria-expanded': advancedOpen,
        onClick: () => {
          setAdvancedOpen((previous) => !previous)
        },
      },
      h(IconChevronDownOutlineMedium, {
        size: 14,
        className: advancedOpen ? `${css.chevron} ${css.chevronFlip}` : css.chevron,
      }),
      t('advancedSettings'),
    ),
    advancedOpen
      ? h(
          'div',
          { className: css.advancedFields },
          textField({
            t,
            id: `dsh-acp-${scope}-id`,
            label: t('fieldId'),
            hint: t('fieldIdHint'),
            error: shown(validation.id, draft.id),
            value: draft.id,
            disabled,
            placeholder: 'devin',
            onChange: (value) => {
              edit({ id: value })
            },
          }),
          textField({
            t,
            id: `dsh-acp-${scope}-command`,
            label: t('fieldCommand'),
            hint: t('fieldCommandHint'),
            error: shown(validation.command, draft.command),
            value: draft.command,
            disabled,
            placeholder: 'devin',
            onChange: (value) => {
              edit({ command: value })
            },
          }),
          textField({
            t,
            id: `dsh-acp-${scope}-args`,
            label: t('fieldArgs'),
            hint: t('fieldArgsHint'),
            value: draft.argsText,
            disabled,
            multiline: true,
            placeholder: 'acp',
            onChange: (value) => {
              edit({ argsText: value })
            },
          }),
          h(
            'p',
            { className: css.hint },
            loginHint === undefined ? t('loginGenericInstruction') : t('loginSetupInstruction', { hint: loginHint }),
          ),
        )
      : null,
    h(
      'details',
      { ref: executionPreferences, className: css.preferenceDetails },
      h('summary', null, t('profileExecutionPreferences')),
      h(
        'div',
        { className: css.advancedFields },
        textField({
          t,
          id: `dsh-acp-${scope}-delegated-mode`,
          label: t('delegatedNativeMode'),
          hint: t('delegatedNativeModeHint'),
          value: draft.delegatedMode ?? '',
          disabled,
          onChange: (value) => edit({ delegatedMode: value }),
        }),
        h(
          'fieldset',
          { className: css.field, disabled },
          h('legend', { className: css.fieldLabel }, t('nativeFileTools')),
          ...nativeFileToolNames.map((name) =>
            h(
              'label',
              { key: name },
              h('input', {
                type: 'checkbox',
                checked: draft.nativeFileTools?.includes(name) === true,
                onChange: (e: { target: { checked: boolean } }) =>
                  edit({
                    nativeFileTools: nativeFileToolNames.filter((tool) =>
                      tool === name ? e.target.checked : draft.nativeFileTools?.includes(tool),
                    ),
                  }),
              }),
              name,
            ),
          ),
        ),
        textField({
          t,
          id: `dsh-acp-${scope}-native-file-workspaces`,
          label: t('nativeFileWorkspaces'),
          hint: t('nativeFileWorkspacesHint'),
          value: draft.nativeFileWorkspacesText ?? '',
          error: validation.nativeFileWorkspaces,
          disabled,
          multiline: true,
          onChange: (value) => edit({ nativeFileWorkspacesText: value }),
        }),
      ),
    ),
    directOpenCode || projectTools.length > 0
      ? h(
          'details',
          { ref: projectPermissions, className: css.preferenceDetails },
          h('summary', null, t('openCodeProjectPermissions')),
          h(
            'div',
            { className: css.advancedFields },
            h('p', { className: css.hint }, t('openCodeProjectPermissionsHint')),
            projectError?.key === 'errorOpenCodeProjectLauncher'
              ? h('p', { className: css.error, role: 'alert' }, t(projectError.key))
              : null,
            picking && !disabled && directOpenCode && projectTools.includes(picking) && props.picker
              ? props.picker.render(props.picker.factory, {
                  open: true,
                  busy: false,
                  onPicked: (directory) => {
                    setDraft((previous) => ({
                      ...previous,
                      openCodeProjectTools: (previous.openCodeProjectTools ?? []).map((rule) =>
                        rule === picking ? { ...rule, directory } : rule,
                      ),
                    }))
                    setPicking(undefined)
                  },
                  onCancel: () => setPicking(undefined),
                  onError: () => {
                    setFailure({ key: 'projectDirectoryPickerFailed' })
                    setPicking(undefined)
                  },
                })
              : null,
            ...projectTools.map((row, index) =>
              h(
                'div',
                { key: index, className: css.field },
                ...(['directory', 'tool'] as const).map((field) => {
                  const directory = field === 'directory'
                  const error =
                    projectError?.params?.row === index + 1 &&
                    projectError.key === (directory ? 'errorOpenCodeProjectDirectory' : 'errorOpenCodeProjectTool')
                      ? shown(projectError, row[field])
                      : undefined
                  return textField({
                    t,
                    id: `dsh-acp-${scope}-project-${index}-${field}`,
                    label: t(directory ? 'openCodeProjectDirectory' : 'openCodeProjectTool', { row: index + 1 }),
                    value: row[field],
                    disabled,
                    error,
                    placeholder: directory ? '/path/to/project' : 'todo_write',
                    onChange: (value) =>
                      edit({
                        openCodeProjectTools: projectTools.map((entry, position) =>
                          position === index ? { ...entry, [field]: value } : entry,
                        ),
                      }),
                  })
                }),
                props.picker && directOpenCode && !props.readOnly
                  ? h(
                      Button,
                      {
                        variant: 'outline',
                        size: 'sm',
                        disabled,
                        onClick: () => {
                          setFailure(undefined)
                          setPicking(row)
                        },
                      },
                      t('chooseProjectDirectory'),
                    )
                  : null,
                h(
                  Button,
                  {
                    variant: 'outline',
                    size: 'sm',
                    disabled,
                    onClick: () =>
                      edit({ openCodeProjectTools: projectTools.filter((_, position) => position !== index) }),
                  },
                  t('removeOpenCodeProjectTool', { row: index + 1 }),
                ),
              ),
            ),
            directOpenCode
              ? h(
                  Button,
                  {
                    variant: 'outline',
                    size: 'sm',
                    disabled,
                    onClick: () => edit({ openCodeProjectTools: [...projectTools, { directory: '', tool: '' }] }),
                  },
                  t('addOpenCodeProjectTool'),
                )
              : null,
          ),
        )
      : null,
    h(
      'button',
      {
        type: 'button',
        className: css.advancedToggle,
        'aria-expanded': optionsOpen,
        onClick: () => {
          setOptionsOpen((previous) => !previous)
        },
      },
      h(IconChevronDownOutlineMedium, {
        size: 14,
        className: optionsOpen ? `${css.chevron} ${css.chevronFlip}` : css.chevron,
      }),
      envCount ? t('advancedOptionsConfigured', { envCount }) : t('advancedOptions'),
    ),
    optionsOpen
      ? h(
          'div',
          { className: css.advancedFields },
          textField({
            t,
            id: `dsh-acp-${scope}-env`,
            label: t('fieldEnv'),
            hint: t('fieldEnvHint'),
            error: validation.env,
            value: draft.envText,
            disabled,
            multiline: true,
            placeholder: 'NO_COLOR=1',
            onChange: (value) => {
              edit({ envText: value })
            },
          }),
          // 疑似 secret 的存量 env 键只展示键名 + 已配置状态，值永不进文本框；
          // 「移除」从草稿的 maskedEnv 删键（保存后即从 settings 抹去）。
          draft.maskedEnv === undefined
            ? null
            : h(
                'div',
                { className: css.field },
                h('span', { className: css.fieldLabel }, t('fieldEnvMasked')),
                h(
                  'ul',
                  { className: css.maskedEnvRows },
                  Object.keys(draft.maskedEnv)
                    .sort()
                    .map((key) =>
                      h(
                        'li',
                        { key, className: css.maskedEnvRow },
                        h('code', { className: css.maskedEnvKey }, key),
                        h(
                          Button,
                          {
                            variant: 'outline',
                            size: 'sm',
                            disabled,
                            onClick: () => {
                              setDraft((previous) => dropMaskedEnvKey(previous, key))
                              setFailure(undefined)
                            },
                          },
                          t('envMaskedRemove'),
                        ),
                      ),
                    ),
                ),
              ),
        )
      : null,
    // singleton：草稿 runtime 与存量 profile 冲突的块级错误（runtime 不是
    // 可编辑字段，错误不挂在某个输入框上）——点名已有 profile 并给「打开已有
    // 配置」出口；保存钮经 validation.config 缺席自然禁用（不自动覆盖/删除）。
    validation.runtime === undefined
      ? null
      : h(
          'div',
          { className: css.field },
          h('p', { className: css.error, role: 'alert' }, t(validation.runtime.key, validation.runtime.params)),
          h(
            Button,
            {
              variant: 'outline',
              onClick: () => {
                props.onOpenAgent(String(validation.runtime?.params?.['id'] ?? ''))
              },
            },
            t('openExisting'),
          ),
        ),
    failure === undefined
      ? null
      : h('p', { className: css.error, role: 'alert' }, localizedDiagnostic(t, failure.key, failure.detail)),
    h(
      'div',
      { className: css.editorActions },
      h(
        Button,
        {
          variant: 'outline',
          disabled: busy,
          onClick: () => {
            props.onClose(props.editorKey, false)
          },
        },
        t('cancel'),
      ),
      h(
        Button,
        {
          variant: 'primary',
          // Field errors are reported on click; only the block-level runtime conflict has no field to point at.
          disabled: disabled || validation.runtime !== undefined,
          onClick: save,
        },
        t(busy ? 'saving' : 'save'),
      ),
    ),
  )
}

/** One labelled text/textarea control with its hint-or-error line (fields.tsx precedent). */
function textField(props: {
  t: AcpTranslate
  id: string
  label: string
  hint?: string
  value: string
  disabled: boolean
  onChange(value: string): void
  error?: DraftError | undefined
  multiline?: boolean
  placeholder?: string
}): ReactNode {
  const invalid = props.error !== undefined
  const hasDescription = invalid || Boolean(props.hint)
  const descriptionId = hasDescription ? `${props.id}-description` : undefined
  const control =
    props.multiline === true
      ? h('textarea', {
          id: props.id,
          'aria-describedby': descriptionId,
          className: invalid ? `${css.textarea} ${css.textareaInvalid}` : css.textarea,
          value: props.value,
          disabled: props.disabled,
          placeholder: props.placeholder ?? '',
          rows: 3,
          ...(invalid ? { 'aria-invalid': true } : {}),
          onChange: (event: InputEvent) => {
            props.onChange(event.target.value)
          },
        })
      : h(Input, {
          id: props.id,
          'aria-describedby': descriptionId,
          className: invalid ? `${css.input} ${css.inputInvalid}` : css.input!,
          type: 'text',
          value: props.value,
          disabled: props.disabled,
          placeholder: props.placeholder ?? '',
          ...(invalid ? { 'aria-invalid': true } : {}),
          onChange: (event: InputEvent) => {
            props.onChange(event.target.value)
          },
        })
  return h(
    'div',
    { key: props.id, className: css.field },
    h('label', { className: css.fieldLabel, htmlFor: props.id }, props.label),
    control,
    hasDescription &&
      h(
        'p',
        { id: descriptionId, className: invalid ? css.error : css.hint },
        props.error !== undefined ? props.t(props.error.key, props.error.params) : props.hint,
      ),
  )
}
