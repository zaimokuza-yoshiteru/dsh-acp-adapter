import { acpModelSelection, isAcpAgentManagedModel, isAcpModelRouteWithinBounds } from './model-selection.ts'

type ModelRoute = { readonly provider: string; readonly model: string }

export function supportsAcpSessionControls(preset: unknown): boolean {
  return preset === 'standard' || preset === 'cordis' || preset === 'ptc' || preset === 'minimal'
}

/** Chat can confirm Agent options before sending without supporting in-place model changes. */
export function supportsAcpFirstTurnControls(preset: unknown): boolean {
  return preset === 'chat' || supportsAcpSessionControls(preset)
}

/** Only a switchable Agent in a native mode can confirm a named target on the existing session. */
export function isAcpSessionModelSwitch(
  previous: ModelRoute | null | undefined,
  next: ModelRoute,
  preset: unknown,
  canSwitchSessionModel = false,
): boolean {
  return (
    canSwitchSessionModel &&
    supportsAcpSessionControls(preset) &&
    previous != null &&
    previous.provider === next.provider &&
    previous.model !== next.model &&
    isAcpModelRouteWithinBounds(previous.model) &&
    isAcpModelRouteWithinBounds(next.model) &&
    (acpModelSelection(previous.model).kind === 'declared-model' || isAcpAgentManagedModel(previous.model)) &&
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
