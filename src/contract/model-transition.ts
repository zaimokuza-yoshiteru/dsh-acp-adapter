import { acpModelSelection, isAcpAgentManagedModel, isAcpModelRouteWithinBounds } from './model-selection.ts'

type ModelRoute = { readonly provider: string; readonly model: string }

export function isNativeAcpControlPreset(preset: unknown): boolean {
  return preset === 'standard' || preset === 'cordis' || preset === 'ptc' || preset === 'minimal'
}

/** The native modes and the legacy preset can negotiate Agent controls before the first prompt. */
export function supportsAcpSessionControls(preset: unknown): boolean {
  return preset === 'acp-adapter' || isNativeAcpControlPreset(preset)
}

/** Concrete targets can be confirmed on the existing ACP session; a legacy managed source can move to one. */
export function isAcpSessionModelSwitch(
  previous: ModelRoute | null | undefined,
  next: ModelRoute,
  preset: unknown,
  canSwitchSessionModel = false,
): boolean {
  return (
    (preset === 'acp-adapter' || (isNativeAcpControlPreset(preset) && canSwitchSessionModel)) &&
    previous != null &&
    previous.provider === next.provider &&
    previous.model !== next.model &&
    isAcpModelRouteWithinBounds(previous.model) &&
    isAcpModelRouteWithinBounds(next.model) &&
    (acpModelSelection(previous.model).kind === 'declared-model' ||
      (canSwitchSessionModel && isAcpAgentManagedModel(previous.model))) &&
    acpModelSelection(next.model).kind === 'declared-model'
  )
}

export function requiresAcpModelSwitchExit(
  previous: ModelRoute | null | undefined,
  next: ModelRoute,
  ownsProvider: (provider: string) => boolean,
  preset?: unknown,
  canSwitchSessionModel = false,
): boolean {
  return (
    previous != null &&
    previous.provider === next.provider &&
    previous.model !== next.model &&
    ownsProvider(next.provider) &&
    !isAcpSessionModelSwitch(previous, next, preset, canSwitchSessionModel)
  )
}

/** Compare the provider/model pair while leaving same-model reasoning choices independent. */
export function changesModelRoute(previous: ModelRoute, target: ModelRoute): boolean {
  return previous.provider !== target.provider || previous.model !== target.model
}
