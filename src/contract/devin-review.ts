import type { AcpAgentConfig } from './agent-config.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from './config-options.ts'

export const DEFAULT_DEVIN_REVIEW_MODEL = 'swe-2-high'

export function isDevinReviewModel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= ACP_CONFIG_IDENTIFIER_MAX &&
    value.trim() === value &&
    !value.startsWith('-') &&
    !/[\u0000-\u001f\u007f]/.test(value)
  )
}

// These are CLI startup spellings. The ACP session advertises its own mode IDs.
const devinStartupModes = new Set([
  'normal',
  'auto',
  'accept-edits',
  'smart',
  'dangerous',
  'yolo',
  'bypass',
  'autonomous',
])

/** Only explicit local ACP invocations can create an independent tool-free Devin. */
export function isLocalDevinReviewProfile(config: Pick<AcpAgentConfig, 'command' | 'args'>): boolean {
  return /^devin(?:\.exe)?$/i.test(config.command.split(/[\\/]/).at(-1) ?? '') && isDevinAcpArgs(config.args)
}

export function isDevinAcpArgs(args: readonly string[]): boolean {
  let acp = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === 'acp' && !acp) {
      acp = true
      continue
    }
    if (arg === '--sandbox' && !acp) continue
    const separator = arg.indexOf('=')
    const flag = separator < 0 ? arg : arg.slice(0, separator)
    const value = separator < 0 ? args[++i] : arg.slice(separator + 1)
    if (flag === '--model' && isDevinReviewModel(value)) continue
    if (flag === '--process-model' && (value === 'daemon' || value === 'in-process')) continue
    if (flag === '--permission-mode' && !acp && value && devinStartupModes.has(value)) continue
    return false
  }
  return acp
}

/** A plan-exit choice can change the session's future permission mode despite its wire kind. */
export function devinChangesPermissionMode(optionId: string): boolean {
  return optionId === 'plan_bypass' || optionId === 'bypass' || optionId === 'plan_accept_edits'
}
