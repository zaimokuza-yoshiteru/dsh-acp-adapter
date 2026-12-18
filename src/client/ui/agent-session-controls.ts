import type { ViewerPageTarget } from '@deepseek-ai/dsh-experimental-liveshare-protocol'
import type { AcpAgentSessionSnapshotView, AcpAgentSessionOptionWrite } from '../data/acp-remote.ts'
import type { AcpLocaleKey } from './locales.ts'
import { acpConfigOptionKind, acpSelectOption, normalizeAcpConfigOptionKey } from '../../contract/config-options.ts'
import { acpModelSelection } from '../../contract/model-selection.ts'
import { teamModeChoices, teamModeLabel } from '../../contract/session-modes.ts'
import { disambiguateModelLabels } from '../../contract/model-labels.ts'

export function firstTurnIntentKey(
  sessionId: string,
  provider: string,
  base?: string,
  viewer?: ViewerPageTarget,
): string {
  // Each DSH mount on one origin has a separate gateway and cookie path but shares tab storage.
  // Its shell resolves API paths relative to the document directory, including from index.html.
  const path = base ? new URL(base).pathname : ''
  const mount = path.slice(0, path.lastIndexOf('/') + 1)
  // A LiveShare relay serves multiple shares from one mount. Use its injected
  // page identity, so arbitrary URL parameters never become persisted identifiers.
  return 'dsh-acp:first-turn:' + JSON.stringify([mount, viewer?.shareId ?? null, sessionId, provider])
}

export type AgentControlTranslate = (key: AcpLocaleKey, params?: Record<string, unknown>) => string
type Translate = AgentControlTranslate

export interface AgentControlChoice {
  readonly id: string
  readonly label: string
  readonly description?: string | null
  readonly group?: string
  readonly current: boolean
  readonly write: AcpAgentSessionOptionWrite
  readonly disabled: boolean
}
export interface AgentControlGroup {
  readonly kind: 'mode' | 'config'
  readonly id: string
  readonly name: string
  readonly current: string
  readonly description?: string | null
  readonly choices: readonly AgentControlChoice[]
}

function permissionGroup(group: AgentControlGroup) {
  return ['config:permission_mode', 'config:permissionmode', 'config:approval_mode', 'config:approvalmode'].includes(
    normalizeAcpConfigOptionKey(group.id),
  )
}

/** Permission selectors can omit the mode category. Never infer a warning from an unrelated option. */
export function bypassChoice(group: AgentControlGroup | undefined, choice: AgentControlChoice | undefined) {
  if (!group || (group.kind !== 'mode' && !permissionGroup(group))) return false
  const write = choice?.write
  const value = write?.kind === 'mode' ? write.id : write?.value
  return value === 'bypass' || value === 'bypassPermissions'
}

/** Promote only a reported permission control or Agent mode. Other custom options stay reachable. */
export function primaryAgentControlGroup(groups: readonly AgentControlGroup[]): AgentControlGroup | undefined {
  const selectable = groups.filter((group) => group.choices.length > 0)
  return selectable.find(permissionGroup) ?? selectable.find((group) => group.kind === 'mode')
}

/** Expanded composer settings keep a usable main menu even for Agents with only custom config. */
export function expandedAgentControlGroups(groups: readonly AgentControlGroup[], primary?: AgentControlGroup) {
  const secondary = groups.filter((group) => group.id !== primary?.id && group.choices.length > 0)
  return primary ? secondary.slice(0, 2) : secondary.length > 1 ? secondary.slice(0, 1) : []
}

/** ACP adapters can model the same switch as a boolean or as an On/Off select. */
export function showAgentToggleName(group: AgentControlGroup): boolean {
  return (
    group.choices.some((item) => item.write.kind === 'config' && typeof item.write.value === 'boolean') ||
    (group.choices.length === 2 &&
      group.choices.every(({ label }) =>
        /^(?:on|off|yes|no|enabled|disabled|true|false|开|关|开启|关闭|启用|禁用)$/i.test(label.trim()),
      ))
  )
}

/** The closed composer always reflects the current snapshot. Keep only a group id
 * as a display preference, never a cached value that can survive a reset. */
export function agentControlSummary(
  groups: readonly AgentControlGroup[],
  primary: AgentControlGroup | undefined,
  inline: readonly AgentControlGroup[],
  preferredId?: string,
) {
  const secondary = groups.filter((group) => group.id !== primary?.id && !inline.includes(group) && group.current)
  const visible =
    secondary.find((group) => group.id === preferredId) ??
    secondary.find((group) =>
      ['config:speed', 'config:fast_mode', 'config:fast'].includes(normalizeAcpConfigOptionKey(group.id)),
    ) ??
    secondary[0]
  return {
    visible,
    more: Math.max(0, secondary.length - 1),
    details: secondary.map((group) => group.name + ' · ' + group.current),
  }
}

/** Recovery can restore only a previously delivered model which this Agent still offers. */
export function lastSuccessfulModelChoice(snapshot: AcpAgentSessionSnapshotView) {
  const model = snapshot.managedModel
  if (!model?.lastSuccessfulModel) return undefined
  const option = snapshot.configOptions?.find(({ id }) => id === model.optionId)
  if (option?.type !== 'select') return undefined
  const choices = option.options.flatMap((entry) => ('value' in entry ? [entry] : entry.options))
  const last = disambiguateModelLabels(choices.map((choice) => ({ ...choice, id: choice.value }))).find(
    ({ id }) => id === model.lastSuccessfulModel,
  )
  if (!last) return undefined
  return {
    id: last.id,
    label: last.name,
    write: { kind: 'config' as const, id: option.id, value: last.id },
    current: model.confirmed === last.id,
    disabled: !snapshot.editable && snapshot.freshness !== 'stale',
    capacityRisk: model.capacityRisks?.find(({ model }) => model === last.id),
  }
}

/** Normalize ACP settings once; native Menu owns selection styling and keyboard navigation. */
export function agentControlMenuGroups(
  snapshot: AcpAgentSessionSnapshotView,
  t: Translate,
  model?: string,
): AgentControlGroup[] {
  const groups: AgentControlGroup[] = []
  // DSH may already show the next model while the bound Agent still reports the previous one.
  const target = model ? acpModelSelection(model) : undefined
  const reported = acpSelectOption(snapshot.configOptions, 'model')
  const switching = target?.kind === 'declared-model' && reported && target.value !== reported.currentValue
  const disabled = !snapshot.editable || (snapshot.freshness !== 'live' && snapshot.preselection !== true)
  const deferredModes = snapshot.modeWritable === true ? teamModeChoices(snapshot) : []
  const disabledFor = (write: AcpAgentSessionOptionWrite) =>
    disabled &&
    !deferredModes.some(
      ({ write: offered }) =>
        offered.kind === write.kind &&
        offered.id === write.id &&
        (offered.kind !== 'config' || (write.kind === 'config' && offered.value === write.value)),
    )
  // configOptions is canonical; legacy modes are only a fallback.
  if (!acpSelectOption(snapshot.configOptions, 'mode') && (snapshot.modes?.length ?? 0) > 0) {
    groups.push({
      kind: 'mode',
      id: 'mode',
      name: t('agentControlMode'),
      current: teamModeLabel(snapshot, t('agentControlDefault')),
      choices: (snapshot.modes ?? []).map((mode) => ({
        id: `mode:${mode.id}`,
        label: mode.name,
        ...(mode.description == null ? {} : { description: mode.description }),
        current: mode.id === (snapshot.pendingModeId ?? snapshot.currentModeId),
        write: { kind: 'mode', id: mode.id },
        disabled: disabledFor({ kind: 'mode', id: mode.id }),
      })),
    })
  }
  for (const option of snapshot.configOptions ?? []) {
    if (switching && normalizeAcpConfigOptionKey(option.category ?? '') === 'model_config') continue
    const kind = acpConfigOptionKind(option)
    if (option.id === snapshot.managedModel?.optionId || kind === 'model' || kind === 'reasoning') continue
    const choices: AgentControlChoice[] =
      option.type === 'boolean'
        ? [false, true].map((value) => ({
            id: `config:${option.id}:${value}`,
            label: t(value ? 'agentControlOn' : 'agentControlOff'),
            current: value === option.currentValue,
            write: { kind: 'config', id: option.id, value },
            disabled,
          }))
        : option.options.flatMap((entry) =>
            ('value' in entry ? [entry] : entry.options).map((value) => ({
              id: `config:${option.id}:${value.value}`,
              label: value.name,
              ...(value.description == null ? {} : { description: value.description }),
              ...('group' in entry ? { group: entry.name } : {}),
              current:
                value.value ===
                (kind === 'mode' ? (snapshot.pendingModeId ?? option.currentValue) : option.currentValue),
              write: { kind: 'config' as const, id: option.id, value: value.value },
              disabled: disabledFor({ kind: 'config', id: option.id, value: value.value }),
            })),
          )
    groups.push({
      kind: kind === 'mode' ? 'mode' : 'config',
      id: `config:${option.id}`,
      name: option.name,
      current: choices.find((choice) => choice.current)?.label ?? String(option.currentValue),
      ...(option.description == null ? {} : { description: option.description }),
      choices,
    })
  }
  return groups
}

export function agentControlLabel(snapshot: AcpAgentSessionSnapshotView, t: Translate): string {
  return `${t('agentControlTitle')} · ${teamModeLabel(snapshot, t('agentControlDefault'))}`
}

/** Compact ACP token counts without falling back to an unqualified raw count. */
export function formatContextTokenCount(value: number): string {
  const unit = value >= 1_000_000 ? 'm' : 'k'
  const divisor = unit === 'm' ? 1_000_000 : 1_000
  const scaled = value / divisor
  // Match the host's compact context figures for ordinary K/M values while
  // retaining enough precision below 1k to avoid displaying a non-zero count
  // as zero. The raw count determines the unit, so rounding never promotes it.
  const fractionDigits = scaled < 1 ? 3 : scaled < 100 ? 1 : 0
  const factor = 10 ** fractionDigits
  return `${String(Math.round(scaled * factor) / factor)}${unit}`
}

export function agentControlFooter(
  snapshot: AcpAgentSessionSnapshotView,
  t: Translate,
): readonly { readonly type: 'label'; readonly id: string; readonly text: string }[] {
  const footer: { readonly type: 'label'; readonly id: string; readonly text: string }[] = []
  if (snapshot.contextUsage !== null) {
    footer.push({
      type: 'label',
      id: 'context-usage',
      text: t('agentContextUsage', {
        used: formatContextTokenCount(snapshot.contextUsage.used),
        size: formatContextTokenCount(snapshot.contextUsage.size),
        percent: snapshot.contextUsage.percent,
      }),
    })
    if (snapshot.contextUsage.cost !== null)
      footer.push({
        type: 'label',
        id: 'session-cost',
        text: t('agentSessionCost', {
          amount: snapshot.contextUsage.cost.amount,
          currency: snapshot.contextUsage.cost.currency,
        }),
      })
  }
  if (snapshot.freshness === 'stale' && snapshot.preselection !== true)
    footer.push({ type: 'label', id: 'stale', text: t('agentStateStale') })
  return footer
}
