/** Shared, dependency-free classification of Agent-owned config options. */

/** Maximum length for opaque ACP option and mode identifiers. */
export const ACP_CONFIG_IDENTIFIER_MAX = 512 as const

/** Normalize ACP identifiers without changing the original value shown to users. */
export function normalizeAcpConfigOptionKey(value: string): string {
  return value.trim().toLowerCase().replaceAll('-', '_')
}

interface OptionKey {
  readonly id: string
  readonly category?: string | null
  readonly type?: string
}

type ControlKind = 'mode' | 'model' | 'reasoning'

/** These hints affect presentation only. A vendor category takes precedence over its opaque id. */
export function acpConfigOptionKind(option: OptionKey): ControlKind | undefined {
  if (option.type !== undefined && option.type !== 'select') return undefined
  const category = normalizeAcpConfigOptionKey(option.category ?? '')
  if (category === 'model') return 'model'
  const key = category || normalizeAcpConfigOptionKey(option.id)
  if (key === 'mode') return 'mode'
  if (key === 'thought_level' || key === 'reasoning_effort') return 'reasoning'
  return undefined
}

/** Find the actual advertised option; writes must retain its exact id and value. */
export function acpSelectOption<T extends OptionKey>(
  options: readonly T[] | null | undefined,
  kind: ControlKind,
): Extract<T, { type: 'select' }> | undefined {
  return options?.find(
    (option): option is Extract<T, { type: 'select' }> =>
      option.type === 'select' && acpConfigOptionKind(option) === kind,
  )
}

export function isAcpModelOrReasoningOption(option: OptionKey): boolean {
  const kind = acpConfigOptionKind(option)
  return kind === 'model' || kind === 'reasoning'
}
