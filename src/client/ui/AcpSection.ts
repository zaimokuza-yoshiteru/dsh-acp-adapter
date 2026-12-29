/** Agent configuration and connection health on the DSH plugin detail page. */

import { createElement as h, useEffect, useRef, useState } from 'react'
import { AgentPreferences } from './AgentPreferences.ts'
import { AgentCatalogMenu } from './AgentCatalogMenu.ts'
import type { ReactNode } from 'react'
import type { RenderFactorySlot, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconRefreshOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { sortedAgentIds } from '../data/logic.ts'
import { localizedDiagnostic } from '../data/diagnostics.ts'

import type { AcpAgentConfig, AgentDraft } from '../data/logic.ts'
import css from './AcpSection.module.css'

import type {} from '@deepseek-ai/dsh-client-ui-directory-picker-browse/client'
import type {} from '@deepseek-ai/dsh-client-ui-directory-picker-native/client'
import { AgentCard } from './AgentCard.ts'
import { AgentForm } from './AgentForm.ts'
import type { AcpSectionWire, AcpTranslate, DirectoryPicker, UsePanelStore } from './agent-settings-types.ts'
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
type EditorState = { readonly key: number } & (
  { mode: 'add'; seed: AgentDraft } | { mode: 'edit'; id: string; original: AcpAgentConfig }
)

/** Wait for the native plugin detail slot to supply its configuration store and actions. */
export function AcpSection(props: AcpSectionProps): ReactNode {
  const { t, useStore, panel } = props
  const available = props.useProjectDirectoryFlow?.((value) => value)
  const mayBrowse = props.useRemoteAccess?.('directoryPicker/list')
  const mayPick = props.useRemoteAccess?.('directoryPicker/pick')
  const mayManage = props.useRemoteAccess?.('settings/mutate')
  const mayScan = props.useRemoteAccess?.('dshAcp/scanLocalAgents')
  const mayReadAccount = props.useRemoteAccess?.('dshAcp/accountUsage')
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
    mayScan: mayScan === true,
    mayManage: mayManage === true,
    mayReadAccount: mayReadAccount === true,
    mayReadStorage: mayReadStorage === true,
    maySchedule: maySchedule === true,
  })
}

function Loaded({
  mayScan,
  mayManage,
  mayReadAccount,
  mayReadStorage,
  maySchedule,
  picker,
  t,
  useStore,
  panel,
}: {
  mayScan: boolean
  mayManage: boolean
  mayReadAccount: boolean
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
  const section = useRef<HTMLDivElement>(null)
  const addTrigger = useRef<HTMLButtonElement>(null)
  const scanTrigger = useRef<HTMLButtonElement>(null)
  const openedFromScan = useRef(false)
  const restoreAdd = useRef(false)
  useEffect(() => {
    if (!editor && restoreAdd.current) {
      restoreAdd.current = false
      const target = openedFromScan.current ? scanTrigger.current : undefined
      ;(target ?? addTrigger.current)?.focus()
      openedFromScan.current = false
    }
  }, [editor])
  // Opening the panel reads saved health. Adding an Agent or choosing Re-check runs a probe.
  useEffect(() => {
    panel.refreshHealth()
  }, [panel])

  // Follow only work the Host already started. One read per panel, stopped on settle or unmount.
  const health = snapshot.health
  useEffect(() => {
    if (health.status !== 'ready' || health.checkingAgentIds.length || !health.rows.some((row) => row.checking)) return
    const timer = setTimeout(() => panel.refreshHealth(), 750)
    return () => clearTimeout(timer)
  }, [panel, health])

  const settings = snapshot.settings
  const closeEditor = (key: number, changed: boolean): void => {
    if (editor?.key === key && (editor.mode === 'add' || !settings.agents[editor.id])) restoreAdd.current = true
    setEditor((previous) => (previous?.key === key ? null : previous))
    if (changed) panel.notifyOutcome?.('saved')
  }
  const openAdd = (seed: AgentDraft, scanned = false): void => {
    openedFromScan.current = scanned
    setEditor({ key: ++editorKey.current, mode: 'add', seed })
  }
  const openEdit = (id: string): void => {
    const original = settings.agents[id]
    if (original) setEditor({ key: ++editorKey.current, mode: 'edit', id, original })
  }
  const onDeleted = (id: string): void => {
    // Only the deleted row's own editor closes; an unrelated add/edit draft survives.
    setEditor((previous) => (previous?.mode === 'edit' && previous.id === id ? null : previous))
    const doc = section.current?.ownerDocument
    const focused = doc?.activeElement
    if (
      doc &&
      (focused === doc.body || focused?.closest('[data-dsh-acp-agent]')?.getAttribute('data-dsh-acp-agent') === id)
    ) {
      const editor = section.current?.querySelector<HTMLElement>('[data-dsh-acp-editor]')
      ;(editor ?? addTrigger.current)?.focus()
    }
    panel.notifyOutcome?.('deleted')
  }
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
    return h('div', { ref: section, className: css.section, 'data-dsh-acp-panel': '' }, children)
  }

  const readOnly = !settings.writable || !mayManage
  const agents = settings.agents
  const ids = sortedAgentIds(agents)
  children.push(
    h(
      'div',
      { key: 'agents-title', className: css.agentActions },
      h('h2', { className: css.sectionTitle }, t('agentConfiguration')),
      editor?.mode !== 'add'
        ? h(AgentCatalogMenu, { t, addTrigger, readOnly: readOnly || editor !== null, openAdd })
        : null,
      mayScan && !readOnly && !editor
        ? h(AgentCatalogMenu, {
            key: 'scan',
            t,
            addTrigger: scanTrigger,
            readOnly: false,
            scan: { panel, agents },
            openAdd: (seed: AgentDraft) => openAdd(seed, true),
          })
        : null,
    ),
  )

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
  const checkingAnyAgent =
    health.checkingAgentIds.length > 0 || (health.status === 'ready' && health.rows.some((row) => row.checking))
  const checkAll = ids.length > 1
  const retryHealth = snapshot.health.status === 'unreachable' || snapshot.health.hostVersion !== undefined

  // Keep the keyed editor mounted if another window removes or renames this profile.
  // Never let an old draft overwrite the replacement.
  if (editor?.mode === 'edit' && !agents[editor.id]) ids.push(editor.id)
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
          onOpenAgent: openEdit,
        }),
      ),
    )
  }

  if (ids.length > 0) {
    children.push(
      h(
        'ul',
        { key: 'rows', className: css.rows },
        ids.map((id) => {
          const editing = editor?.mode === 'edit' && editor.id === id
          const config = editing ? editor.original : agents[id]!
          const stale = editing && JSON.stringify(config) !== JSON.stringify(agents[id])
          return h(AgentCard, {
            picker,
            key: id,
            t,
            id,
            config,
            health: snapshot.health,
            mayReadAccount,
            editorOpen: editor !== null,
            readOnly,
            editing,
            stale,
            agents,
            panel,
            editorKey: editing ? editor.key : -1,
            onCheck: () => {
              if (checkAll) panel.refreshAgentHealth(id)
              else panel.refreshHealth(true)
            },
            onEdit: () => {
              openEdit(id)
            },
            onDeleted,
            onCloseEditor: closeEditor,
            onOpenAgent: openEdit,
          })
        }),
      ),
    )
  }

  if (editor?.mode !== 'add' && (checkAll || retryHealth))
    children.push(
      h(
        'button',
        {
          key: 'check',
          type: 'button',
          className: css.addButton,
          disabled: refreshing || checkingAnyAgent || (checkAll && readOnly),
          onClick: () => panel.refreshHealth(checkAll),
        },
        h(IconRefreshOutlineMedium, { size: 14 }),
        t(refreshing && checkingAnyAgent ? 'refreshing' : checkAll ? 'refreshAll' : 'activity.detailRetry'),
      ),
    )

  children.push(h(AgentPreferences, { key: 'preferences', t, panel, snapshot, readOnly, mayReadStorage, maySchedule }))
  return h('div', { ref: section, className: css.section, 'data-dsh-acp-panel': '' }, children)
}
