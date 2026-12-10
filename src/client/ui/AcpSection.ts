/** Agent configuration and connection health on the DSH plugin detail page. */

import { createElement as h, useEffect, useRef, useState } from 'react'
import { delegationInteractions, isDelegationInteraction } from '../../contract/delegation.ts'
import type { ReactNode } from 'react'
import type { RenderFactorySlot, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  IconPlusOutlineMedium,
  IconRefreshOutlineMedium,
  Menu,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { draftFromCatalogEntry, emptyDraft, sortedAgentIds } from '../data/logic.ts'
import { localizedDiagnostic } from '../data/diagnostics.ts'
import { catalogEntries, type AcpCatalogEntry } from '../data/catalog.ts'
import type { AcpAgentConfig, AgentDraft } from '../data/logic.ts'
import css from './AcpSection.module.css'
import { ApprovalReviewPreference } from './ApprovalReviewPreference.ts'
import { StoragePreferenceSection } from './StoragePreferenceSection.ts'
import type {} from '@deepseek-ai/dsh-client-ui-directory-picker-browse/client'
import type {} from '@deepseek-ai/dsh-client-ui-directory-picker-native/client'
import { AgentCard } from './AgentCard.ts'
import { AgentForm } from './AgentForm.ts'
import type {
  AcpSectionWire,
  AcpTranslate,
  DirectoryPicker,
  InputEvent,
  UsePanelStore,
} from './agent-settings-types.ts'
export type { AcpSectionWire, AcpTranslate } from './agent-settings-types.ts'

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

/** Wait for the native plugin detail slot to supply its configuration store and actions. */
export function AcpSection(props: AcpSectionProps): ReactNode {
  const { t, useStore, panel } = props
  const available = props.useProjectDirectoryFlow?.((value) => value)
  const mayBrowse = props.useRemoteAccess?.('directoryPicker/list')
  const mayPick = props.useRemoteAccess?.('directoryPicker/pick')
  const mayReadStorage = props.useRemoteAccess?.('dshAcp/storageUsage')
  const maySchedule = props.useRemoteAccess?.('dshAcp/scheduleStorageCompaction')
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
  return h(Loaded, {
    t,
    useStore,
    panel,
    picker,
    mayReadStorage: mayReadStorage === true,
    maySchedule: maySchedule === true,
  })
}

function Loaded({
  mayReadStorage,
  maySchedule,
  picker,
  t,
  useStore,
  panel,
}: {
  mayReadStorage: boolean
  maySchedule: boolean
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
    const add = addTrigger.current
    const focused = add?.ownerDocument.activeElement
    if (
      add &&
      (focused === add.ownerDocument.body ||
        focused?.closest('[data-dsh-acp-agent]')?.getAttribute('data-dsh-acp-agent') === id)
    ) {
      add.focus({ preventScroll: true })
    }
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
  if (mayReadStorage && !readOnly) children.push(h(StoragePreferenceSection, { key: 'storage', panel, t, maySchedule }))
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
