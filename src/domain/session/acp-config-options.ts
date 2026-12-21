import type * as acp from '@agentclientprotocol/sdk'
import { acpSelectOption } from '../../contract/config-options.ts'
import { acpModelSelection, isAcpAgentManagedModel } from '../../contract/model-selection.ts'

type Options = readonly acp.SessionConfigOption[]
export interface ModelOptions {
  readonly configOptions?: Options | undefined
  readonly modelConfigOptions?: Readonly<Record<string, Options>>
}

/** The picker and settings must never borrow another model's levels after a partial probe. */
export function optionsForModel(catalog: ModelOptions, route: string): Options | undefined {
  if (isAcpAgentManagedModel(route)) return undefined
  const selected = acpModelSelection(route)
  const specific = catalog.modelConfigOptions
  if (!specific || selected.kind === 'current-config') return catalog.configOptions
  return Object.hasOwn(specific, selected.value) ? specific[selected.value] : undefined
}

export function reasoningChoices(configOptions: Options | undefined) {
  const option = acpSelectOption(configOptions, 'reasoning')
  if (!option) return undefined
  const seen = new Set<string>()
  const entries = option.options
    .flatMap((entry) => ('options' in entry ? entry.options : [entry]))
    .filter((entry) => {
      if (!entry.value || !entry.name || seen.has(entry.value)) return false
      seen.add(entry.value)
      return true
    })
  return entries.length ? { entries, current: option.currentValue } : undefined
}
