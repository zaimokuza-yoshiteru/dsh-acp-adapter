import { createElement as h, useEffect, useRef, useState } from 'react'
import { nativeFileToolNames } from '../../contract/delegation.ts'
import type { AcpReasoningGroup } from '../../contract/remote.ts'
import type { ReactNode } from 'react'
import type { OpenCodeProjectTool } from '../../contract/opencode-project-tools.ts'
import { Button, Input, IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  agentLoginHint,
  dropMaskedEnvKey,
  editAgentDraft,
  errorMessageOf,
  parseArgsText,
  validateAgentDraft,
} from '../data/logic.ts'
import { supportsCustomAccountRefresh } from '../../contract/account-usage.ts'
import { localizedDiagnostic } from '../data/diagnostics.ts'
import { catalogEntryOf, catalogInstallUrl } from '../data/catalog.ts'
import type { AcpAgentConfig, AgentDraft, DraftError } from '../data/logic.ts'
import { profileIcon } from './AgentIcon.ts'
import css from './AcpSection.module.css'
import { supportsOpenCodeProjectTools } from '../../contract/opencode-project-tools.ts'
import type { AcpSectionWire, AcpTranslate, DirectoryPicker, InputEvent } from './agent-settings-types.ts'

/** The add/edit editor card: staged text fields validated live, saved through the controller. */
export function AgentForm(props: {
  t: AcpTranslate
  initial: AgentDraft
  editingId: string | undefined
  showCommand?: boolean
  reasoningGroups?: readonly AcpReasoningGroup[] | undefined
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
  useEffect(() => {
    form.current?.focus()
  }, [])
  const [invalidSubmissions, setInvalidSubmissions] = useState(0)
  useEffect(() => {
    if (!invalidSubmissions) return
    const invalid = form.current?.querySelector<HTMLElement>('[aria-invalid="true"], [role="alert"][tabindex="-1"]')
    if (!invalid) return
    invalid.focus()
    // Native focus can leave the explanation below the fold on touch screens.
    const field = invalid.closest(`.${css.field}`) ?? invalid
    field.scrollIntoView({ block: 'nearest', inline: 'nearest' })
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
    () => props.showCommand === true || props.initial.runtime === undefined || props.initial.command.trim() === '',
  )
  const [optionsOpen, setOptionsOpen] = useState(false)
  const reasoningPreferences = useRef<HTMLDetailsElement>(null)
  const executionPreferences = useRef<HTMLDetailsElement>(null)
  const projectPermissions = useRef<HTMLDetailsElement>(null)
  const disabled = props.readOnly || busy
  // A conflicted draft can be copied with the keyboard. Never leave staged
  // credentials visible or carry them across a loss of write access.
  useEffect(() => {
    if (props.readOnly) setDraft((current) => (current.envText ? editAgentDraft(current, { envText: '' }) : current))
  }, [props.readOnly])
  const textField = (field: Parameters<typeof renderTextField>[0]) => renderTextField(field, props.readOnly)
  const validation = validateAgentDraft(draft, props.agents, props.editingId)
  const scope = props.editingId ?? 'new'

  const edit = (patch: Partial<AgentDraft>): void => {
    setDraft((previous) => editAgentDraft(previous, patch))
    setFailure(undefined)
  }
  const save = (): void => {
    if (validation.config === undefined) {
      setInvalidSubmissions((count) => count + 1)
      if (validation.id !== undefined || validation.command !== undefined) setAdvancedOpen(true)
      if (validation.env !== undefined) setOptionsOpen(true)
      if ((validation.defaultReasoningEffort || validation.reasoningOverrides) && reasoningPreferences.current)
        reasoningPreferences.current.open = true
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
  const savedKeys = draft.savedEnvKeys ?? []
  const envCount = new Set([
    ...savedKeys,
    ...draft.envText
      .split('\n')
      .map((line) => line.split('=', 1)[0]!.trim())
      .filter(Boolean),
  ]).size
  const [picking, setPicking] = useState<OpenCodeProjectTool | undefined>()
  const overrides = draft.reasoningOverrides ?? []
  const [manualEffort, setManualEffort] = useState(false)
  // Never offer choices from a different executable or credential set.
  const groups =
    draft.runtime === props.initial.runtime &&
    draft.id === props.initial.id &&
    draft.command === props.initial.command &&
    draft.argsText === props.initial.argsText &&
    draft.envText === props.initial.envText &&
    !draft.removedEnvKeys?.length
      ? props.reasoningGroups
      : undefined
  const models = groups?.flatMap((group) => group.models) ?? []
  const levels = new Map(groups?.flatMap((group) => group.efforts.map((level) => [level.id, level] as const)))
  const choosing = !manualEffort && models.length > 0
  const used = new Set(overrides.map((rule) => rule.model.trim()))
  const effortsFor = (model: string) =>
    groups?.find((group) => group.models.some((entry) => entry.id === model))?.efforts
  const hasDefaults = !!draft.defaultReasoningEffort || overrides.length > 0
  const projectTools = draft.openCodeProjectTools ?? []
  const directOpenCode = supportsOpenCodeProjectTools(draft.id.trim(), {
    ...draft,
    command: draft.command.trim(),
    args: parseArgsText(draft.argsText),
  })
  const projectError = validation.openCodeProjectTools

  return h(
    'div',
    {
      ref: form,
      'data-dsh-acp-editor': '',
      className: css.editor,
      tabIndex: -1,
      role: 'group',
      'aria-label': t(props.editingId === undefined ? 'editorTitleAdd' : 'editorTitleEdit'),
    },
    h(
      'div',
      { className: css.editorHeader },
      profileIcon(draft.id, draft, 19),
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
            { className: css.hint, style: { whiteSpace: 'pre-line' } },
            loginHint === undefined
              ? t('loginGenericInstruction')
              : t('loginSetupInstruction', { hint: loginHint.includes('\n') ? '\n' + loginHint : loginHint }),
          ),
        )
      : null,
    validation.config &&
      (!savedKeys.length || (props.editingId && props.agents[props.editingId]?.accountPolicy?.refresh)) &&
      supportsCustomAccountRefresh(draft.id.trim(), validation.config)
      ? h(
          'div',
          { className: css.field },
          h(
            'label',
            null,
            h('input', {
              type: 'checkbox',
              disabled,
              checked: validation.config.autoRefreshAccount === true,
              'aria-describedby': `dsh-acp-${scope}-auto-refresh-hint`,
              onChange: (e: { target: { checked: boolean } }) => edit({ autoRefreshAccount: e.target.checked }),
            }),
            t('autoRefreshAccount'),
          ),
          h('p', { className: css.hint, id: `dsh-acp-${scope}-auto-refresh-hint` }, t('autoRefreshAccountHint')),
        )
      : null,
    h(
      'details',
      { ref: reasoningPreferences, className: css.preferenceDetails },
      h('summary', null, h(IconChevronDownOutlineMedium, { size: 14, className: css.chevron }), t('reasoningDefaults')),
      h(
        'div',
        { className: css.advancedFields },
        textField({
          t,
          id: `dsh-acp-${scope}-default-effort`,
          label: t(choosing ? 'agentEffortLabel' : 'defaultEffortId'),
          allowEmpty: true,
          choices: choosing ? [...levels.values()] : undefined,
          hint: t(choosing ? 'reasoningDefaultsHint' : 'reasoningManualHint'),
          value: draft.defaultReasoningEffort ?? '',
          placeholder: t('agentEffortDefault'),
          error: validation.defaultReasoningEffort,
          disabled,
          onChange: (value) => edit({ defaultReasoningEffort: value }),
        }),
        ...overrides.map((row, index) => {
          const params = { row: index + 1 }
          const invalid = validation.reasoningOverrides
          const available = effortsFor(row.model)
          const selectable = models.filter((m) => m.id === row.model || !used.has(m.id))
          return h(
            'div',
            { key: index, className: css.effortRule },
            h(
              'div',
              { className: css.addActions },
              ...(['model', 'effort'] as const).map((field) => {
                const model = field === 'model'
                const error =
                  invalid?.params?.row === params.row && model === (invalid.key !== 'errorReasoningEffort')
                    ? shown(invalid, row[field])
                    : undefined
                return textField({
                  t,
                  id: `dsh-acp-${scope}-reasoning-${index}-${field}`,
                  label: t(
                    choosing
                      ? model
                        ? 'effortModelLabel'
                        : 'effortLevelLabel'
                      : model
                        ? 'reasoningModelId'
                        : 'reasoningEffortId',
                    params,
                  ),
                  choices: choosing
                    ? model
                      ? selectable
                      : row.model && !available
                        ? undefined
                        : (available ?? [])
                    : undefined,
                  value: row[field],
                  error,
                  disabled: disabled || (choosing && !model && !row.model),
                  placeholder: choosing
                    ? t(model ? 'chooseEffortModel' : 'chooseEffort')
                    : model
                      ? 'provider/model-id'
                      : 'low',
                  onChange: (value) =>
                    edit({
                      reasoningOverrides: overrides.map((entry, position) =>
                        position !== index
                          ? entry
                          : model && choosing && !effortsFor(value)?.some((level) => level.id === entry.effort)
                            ? { model: value, effort: '' }
                            : { ...entry, [field]: value },
                      ),
                    }),
                })
              }),
            ),
            h(
              Button,
              {
                variant: 'outline',
                size: 'sm',
                disabled,
                onClick: () => edit({ reasoningOverrides: overrides.filter((_, position) => position !== index) }),
              },
              t('removeReasoningOverride', params),
            ),
          )
        }),
        h(
          'div',
          { className: css.effortActions },
          h(
            Button,
            {
              variant: 'outline',
              size: 'sm',
              disabled: disabled || (choosing && !models.some((m) => !used.has(m.id))),
              onClick: () => {
                edit({ reasoningOverrides: [...overrides, { model: '', effort: '' }] })
                requestAnimationFrame(() =>
                  reasoningPreferences.current
                    ?.querySelector<HTMLElement>(`[id$="-reasoning-${overrides.length}-model"]`)
                    ?.focus(),
                )
              },
            },
            t('addReasoningOverride'),
          ),
          models.length > 0 &&
            h(
              'button',
              {
                type: 'button',
                className: css.advancedToggle,
                disabled,
                onClick: () => setManualEffort(!manualEffort),
              },
              t(choosing ? 'enterEffortIds' : 'chooseEffortList'),
            ),
          hasDefaults &&
            h(
              'button',
              {
                type: 'button',
                className: css.advancedToggle,
                disabled,
                onClick: () => {
                  edit({ defaultReasoningEffort: '', reasoningOverrides: [] })
                  reasoningPreferences.current?.querySelector<HTMLElement>('select, input')?.focus()
                },
              },
              t('clearEffortDefaults'),
            ),
        ),
      ),
    ),
    h(
      'details',
      { ref: executionPreferences, className: css.preferenceDetails },
      h(
        'summary',
        null,
        h(IconChevronDownOutlineMedium, { size: 14, className: css.chevron }),
        t('profileExecutionPreferences'),
      ),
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
        h(
          'div',
          { className: css.field },
          h(
            'label',
            null,
            h('input', {
              type: 'checkbox',
              disabled,
              checked: draft.allowUnobservedRestoredWrites === true,
              'aria-describedby': `dsh-acp-${scope}-restored-writes-hint`,
              onChange: (e: { target: { checked: boolean } }) =>
                edit({ allowUnobservedRestoredWrites: e.target.checked }),
            }),
            t('allowUnobservedRestoredWrites'),
          ),
          h(
            'p',
            { className: css.hint, id: `dsh-acp-${scope}-restored-writes-hint` },
            t('allowUnobservedRestoredWritesHint'),
          ),
        ),
      ),
    ),
    directOpenCode || projectTools.length > 0
      ? h(
          'details',
          { ref: projectPermissions, className: css.preferenceDetails },
          h(
            'summary',
            null,
            h(IconChevronDownOutlineMedium, { size: 14, className: css.chevron }),
            t('openCodeProjectPermissions'),
          ),
          h(
            'div',
            { className: css.advancedFields },
            h('p', { className: css.hint }, t('openCodeProjectPermissionsHint')),
            projectError?.key === 'errorOpenCodeProjectLauncher'
              ? h('p', { className: css.error, role: 'alert', tabIndex: -1 }, t(projectError.key))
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
            value: props.readOnly ? '' : draft.envText,
            privateInput: true,
            disabled,
            multiline: true,
            placeholder: 'NO_COLOR=1',
            onChange: (value) => {
              edit({ envText: value })
            },
          }),
          savedKeys.length === 0
            ? null
            : h(
                'div',
                { className: css.field },
                h('span', { className: css.fieldLabel }, t('fieldEnvMasked')),
                h(
                  'ul',
                  { className: css.maskedEnvRows },
                  [...savedKeys].sort().map((key) =>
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
                          'aria-label': t('envRemoveNamed', { key }),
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
          // Clicking Save can still reveal a collapsed invalid field.
          disabled: disabled || validation.runtime !== undefined || (optionsOpen && validation.env !== undefined),
          onClick: save,
        },
        t(busy ? 'saving' : 'save'),
      ),
    ),
  )
}

/** One labelled control with its hint or validation message. */
function renderTextField(
  props: {
    t: AcpTranslate
    id: string
    label: string
    hint?: string
    value: string
    disabled: boolean
    onChange(value: string): void
    error?: DraftError | undefined
    multiline?: boolean
    privateInput?: boolean
    placeholder?: string
    allowEmpty?: boolean
    choices?: readonly { readonly id: string; readonly name: string }[] | undefined
  },
  readOnly: boolean,
): ReactNode {
  const invalid = props.error !== undefined
  const inputDisabled = props.disabled && !readOnly
  const hasDescription = invalid || Boolean(props.hint)
  const descriptionId = hasDescription ? `${props.id}-description` : undefined
  const stale = props.value && props.choices && !props.choices.some((choice) => choice.id === props.value)
  const control =
    props.choices && !readOnly
      ? h(
          'select',
          {
            id: props.id,
            className: invalid ? css.inputInvalid : '',
            value: props.value,
            disabled: props.disabled,
            'aria-describedby': descriptionId,
            'aria-invalid': invalid || undefined,
            onChange: (event: InputEvent) => props.onChange(event.target.value),
          },
          h('option', { value: '', disabled: !props.allowEmpty }, props.placeholder),
          stale &&
            h('option', { value: props.value, disabled: true }, props.t('effortUnavailable', { value: props.value })),
          ...props.choices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.name)),
        )
      : props.multiline === true
        ? h('textarea', {
            id: props.id,
            'aria-describedby': descriptionId,
            className: invalid ? `${css.textarea} ${css.textareaInvalid}` : css.textarea,
            value: props.value,
            disabled: props.disabled && (!readOnly || props.privateInput),
            readOnly,
            ...(props.privateInput && { autoComplete: 'off', spellCheck: false, autoCapitalize: 'off' }),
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
            className: [css.input, invalid && css.inputInvalid, inputDisabled && css.inputDisabled]
              .filter(Boolean)
              .join(' '),
            type: 'text',
            value: props.value,
            disabled: inputDisabled,
            readOnly,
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
