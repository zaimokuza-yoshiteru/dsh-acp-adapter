/** How the adapter handles a remaining human request for a local delegated run. */
export const delegationInteractions = ['members', 'interactive', 'team'] as const
export type DelegationInteraction = (typeof delegationInteractions)[number]
export const nativeFileToolNames = ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch'] as const
export type NativeFileToolName = (typeof nativeFileToolNames)[number]

export function isDelegationInteraction(value: unknown): value is DelegationInteraction {
  return delegationInteractions.some((mode) => mode === value)
}

export function isNativeFileWorkspace(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(?:[/]|[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/iu.test(value) &&
    !/[\u0000-\u001f]/u.test(value)
  )
}

export const delegationInteractionRecord = 'plugin:dsh-acp-adapter/delegation-interaction'
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [delegationInteractionRecord]: { interaction: DelegationInteraction | null }
  }
}

/** Keep ambiguous member prefixes distinct on both native and ACP permission cards. */
export function shortSessionId(id: string, ids: readonly string[]): string {
  let length = Math.min(8, id.length)
  while (length < id.length && ids.some((other) => other !== id && other.startsWith(id.slice(0, length)))) length++
  return id.slice(0, length)
}
