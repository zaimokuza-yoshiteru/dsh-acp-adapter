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

type Form = acp.CreateElicitationResponse
type PendingForm = Form & {
  finish?: (current: () => boolean) => Form | Promise<Form>
}

function cancelledForm(): Form {
  return { action: 'cancel' }
}

/** Keep the host's receipt across the runtime lease check, up to the SDK handoff. */
export function guardElicitationResponse(
  response: PendingForm,
  current: () => boolean,
  withdraw?: () => Promise<unknown>,
): PendingForm {
  let finished = false
  return Object.defineProperty({ ...response }, 'finish', {
    value: (live: () => boolean) => {
      if (finished) return cancelledForm()
      finished = true
      const valid = () => live() && current()
      if (response.finish) return response.finish(valid)
      try {
        if (valid()) return response
      } catch {
        // A disposed owner or lease can no longer authorize the response.
      }
      return withdraw ? withdraw().then(cancelledForm) : cancelledForm()
    },
  })
}

export function deliverElicitationResponse(response: PendingForm, current: () => boolean): Form | Promise<Form> {
  return response.finish ? response.finish(current) : current() ? response : cancelledForm()
}
