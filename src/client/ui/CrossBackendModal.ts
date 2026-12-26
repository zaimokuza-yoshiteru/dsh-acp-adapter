import { createElement as h, Fragment, useEffect, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import {
  Button,
  DisclosureRow,
  IconInfoOutlineMedium,
  IconPlusOutlineMedium,
  IconPlanOutlineMedium,
  IconChevronRightOutlineMedium,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ScopedModal } from './ScopedModal.ts'
import type { CrossBackendPhase } from '../data/cross-backend-controller.ts'
import type { CrossBackendModelSelection } from '../data/cross-backend-controller.ts'
import type { DisplayCatalog } from '../coordinator/composer-catalog.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { isAcpAgentManagedModel, isAcpCurrentConfigModel } from '../../contract/model-selection.ts'
import type { CrossBackendCoordinator } from '../coordinator/cross-backend-coordinator.ts'
import type { AcpLocaleKey } from './locales.ts'
import { useSessionActionAccess, type SessionAccessSource } from './session-action-access.ts'
import css from './CrossBackendModal.module.css'

type Translate = (key: AcpLocaleKey, params?: Record<string, string | number>) => string

export function crossBackendSelectionLabel(
  selection: CrossBackendModelSelection,
  catalog: ModelCatalog | null,
  profileName: string | undefined,
  t: Translate,
): string {
  const group = catalog?.groups.find((candidate) => candidate.id === selection.provider)
  const provider = profileName ?? group?.name
  const model = isAcpCurrentConfigModel(selection.model)
    ? t('agentCurrentConfiguration')
    : isAcpAgentManagedModel(selection.model)
      ? t('agentManagedModel')
      : (group?.models.find((candidate) => candidate.id === selection.model)?.name ?? selection.model)
  return provider && provider !== model ? `${provider} · ${model}` : model
}

function choice(label: string, hint: string, icon: ReactNode, disabled: boolean, action: () => void, initial = false) {
  return h(
    Button,
    {
      variant: 'outline',
      className: css.choice,
      icon,
      disabled,
      onClick: action,
      'aria-label': label,
      'aria-description': hint,
      ...(initial && !disabled ? { 'data-modal-autofocus': '' } : {}),
    },
    h('span', { className: css.label }, h('strong', null, label), h('span', null, hint)),
    h(IconChevronRightOutlineMedium, { size: 16 }),
  )
}

export function CrossBackendModal({
  coordinator,
  modelCatalog,
  profileName,
  sessionAccessSource,
  language,
  t,
}: {
  coordinator: CrossBackendCoordinator
  language: () => 'zh' | 'en'
  sessionAccessSource: SessionAccessSource
  modelCatalog: DisplayCatalog
  profileName: (provider: string) => string | undefined
  t: Translate
}): ReactNode {
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const catalog = useSyncExternalStore(modelCatalog.subscribe, modelCatalog.getSnapshot) ?? null
  const snapshot = useSyncExternalStore(
    (listener) => coordinator.subscribe(listener),
    () => coordinator.getSnapshot(),
    () => coordinator.getSnapshot(),
  )
  const pending = snapshot.pending
  useEffect(() => {
    setDiagnosticsOpen(false)
  }, [pending?.ticket.key])
  const source = pending?.ticket.sourceSessionId
  const access = useSessionActionAccess(
    sessionAccessSource,
    source && pending?.canHandoff ? [source] : [],
    'dshAcp/handoff',
  )
  if (pending === null) return null
  const target = pending.ticket.targetSelection
  const modelSwitch = pending.reason === 'model-switch'
  const canHandoff =
    pending.canHandoff === true && pending.failure === null && access.allows(pending.ticket.sourceSessionId)
  const targetName = crossBackendSelectionLabel(target, catalog, profileName(target.provider), t)
  const descriptionKey = pending.ticket.sourceUnavailable
    ? 'crossBackendSourceUnavailable'
    : pending.ticket.sourceSelection === undefined
      ? 'crossBackendExistingHistory'
      : 'crossBackendDescription'
  const phaseKey: Record<CrossBackendPhase, AcpLocaleKey> = {
    'create-unknown': 'independentCreationUnknown',
    'preset-unavailable': 'independentPresetUnavailable',
    'restore-source': 'crossBackendFailureRestore',
    'create-destination': 'crossBackendFailureCreate',
    'ungrouped-destination': 'unroutedHistoryUngrouped',
    'select-destination': 'crossBackendFailureSelect',
    'open-destination': 'crossBackendFailureOpen',
  }
  const hasDestination =
    pending.failure?.phase === 'ungrouped-destination' ||
    pending.failure?.phase === 'select-destination' ||
    pending.failure?.phase === 'open-destination'
  const error =
    pending.failure !== null
      ? t(phaseKey[pending.failure.phase])
      : pending.blockingReason === 'no-location'
        ? t('crossBackendNoLocation')
        : pending.handoffError
          ? t(pending.handoffError)
          : null
  const confirm = () => void coordinator.confirm(pending.ticket.key, pending.failure?.phase === 'preset-unavailable')
  const disabled = pending.busy || !pending.confirmable
  const choices = canHandoff
    ? h(
        'div',
        { className: css.choices, 'aria-busy': pending.busy },
        choice(
          t('handoffBlank'),
          t('handoffBlankHint'),
          h(IconPlusOutlineMedium, { size: 16 }),
          disabled,
          confirm,
          true,
        ),
        choice(t('handoffStart'), t('handoffHint'), h(IconPlanOutlineMedium, { size: 16 }), disabled, () => {
          if (access.allows(pending.ticket.sourceSessionId))
            void coordinator.beginHandoff(pending.ticket.key, language())
        }),
      )
    : undefined
  return h(
    ScopedModal,
    {
      open: true,
      onClose: () => {
        void coordinator.cancel()
      },
      title: t('crossBackendTitle', { target: targetName }),
      ...(pending.failure === null ? { description: t(canHandoff ? 'handoffChoice' : descriptionKey) } : {}),
      closeLabel: t(modelSwitch ? 'crossBackendKeepModel' : 'crossBackendCancel'),
      backdropBlur: false,
      className: [css.dialog, canHandoff && css.handoffDialog].filter(Boolean).join(' '),
      ...(css.content === undefined ? {} : { contentClassName: css.content }),
      footer: h(
        'div',
        { className: css.footer },
        h(
          Button,
          {
            variant: 'outline',
            disabled: pending.busy,
            onClick: () => {
              void coordinator.cancel()
            },
          },
          t(modelSwitch ? 'crossBackendKeepModel' : 'crossBackendCancel'),
        ),
        canHandoff
          ? pending.busy && h('span', { role: 'status' }, t('crossBackendWorking'))
          : h(
              Button,
              {
                variant: 'primary',
                ...(pending.failure === null && !pending.busy && pending.confirmable
                  ? { 'data-modal-autofocus': '' }
                  : {}),
                disabled,
                onClick: confirm,
              },
              pending.busy
                ? t('crossBackendWorking')
                : t(
                    pending.failure?.phase === 'create-unknown'
                      ? 'independentCheckCreated'
                      : pending.failure?.phase === 'preset-unavailable'
                        ? 'independentUseDefault'
                        : hasDestination
                          ? 'unroutedHistoryOpen'
                          : 'handoffBlank',
                  ),
            ),
      ),
    },
    error === null
      ? choices
      : h(
          'div',
          null,
          choices,
          h('p', { className: css.error, role: 'alert' }, error),
          pending.failure === null
            ? null
            : h(
                DisclosureRow,
                {
                  icon: h(IconInfoOutlineMedium),
                  title: t('crossBackendDiagnostics'),
                  open: diagnosticsOpen,
                  expandable: true,
                  onToggle: () => setDiagnosticsOpen((value) => !value),
                },
                h('pre', { className: css.diagnostic }, `${pending.failure.phase}\n${pending.failure.message}`),
              ),
        ),
  )
}

export function CrossBackendSurface({
  attachDocument,
  ...props
}: Parameters<typeof CrossBackendModal>[0] & {
  attachDocument: (node: HTMLTemplateElement | null) => undefined | (() => void)
}): ReactNode {
  return h(Fragment, null, h('template', { ref: attachDocument }), h(CrossBackendModal, props))
}
