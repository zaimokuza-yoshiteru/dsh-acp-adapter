import { createElement as h, useEffect, useRef, useState } from 'react'
import { nativeFileToolNames } from '../../contract/delegation.ts'
import type { ReactNode } from 'react'
import type { OpenCodeProjectTool } from '../../contract/opencode-project-tools.ts'
import { Button, Input, IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { agentLoginHint, dropMaskedEnvKey, errorMessageOf, parseArgsText, validateAgentDraft } from '../data/logic.ts'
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
    () => props.showCommand === true || props.initial.runtime === undefined || props.initial.command.trim() === '',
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
            { className: css.hint },
            loginHint === undefined ? t('loginGenericInstruction') : t('loginSetupInstruction', { hint: loginHint }),
          ),
        )
      : null,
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
