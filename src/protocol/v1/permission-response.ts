import type * as acp from '@agentclientprotocol/sdk'

type Response = acp.RequestPermissionResponse
export type PendingPermissionResponse = Response & {
  finish?: (current: () => boolean) => Response | Promise<Response>
}

function wireResponse({ outcome, _meta }: Response): Response {
  return { outcome, ...(_meta !== undefined && { _meta }) }
}

/** Keep the final check and successful SDK handoff synchronous. */
export function deliverPermissionResponse(response: PendingPermissionResponse, current: () => boolean) {
  if (!response.finish) return current() ? wireResponse(response) : { outcome: { outcome: 'cancelled' as const } }
  const result = response.finish(current)
  return result instanceof Promise ? result.then(wireResponse) : wireResponse(result)
}
