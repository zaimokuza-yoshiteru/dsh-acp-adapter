import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { isReviewModelId, nativeReviewProvider, type NativeReviewCatalog } from '../../contract/review-source.ts'
import { ApprovalReviewError, type ApprovalReviewSelection } from '../../contract/approval-review.ts'
import { redactSecretText } from '../../domain/policy/events.ts'
import { acpCanonicalHash16 } from '../../persistence/sidecar.ts'
import { waitWithin } from '../../runtime/process/timeout.ts'
import { reviewNativeText, type NativeReviewBinding } from '../approval-review/native.ts'

/** Intersect the active registry with the native settings directory. Never probe an ACP route. */
function routes(ctx: Context, only?: string) {
  const active = new Map(ctx.llm.listProviders().map((p) => [p.id, p.name]))
  const entries = ctx.llm
    .listConfigurableProviders()
    .filter(
      (entry) =>
        (!only || only === entry.provider) &&
        active.has(entry.provider) &&
        !entry.error &&
        nativeReviewProvider('dsh:' + entry.provider) &&
        redactSecretText(entry.provider) === entry.provider,
    )
  if (!entries.length) return []
  const forms = ctx.get('settings', false)?.describe({ redactSecrets: true })
  return entries.map(({ provider, settingsNs, settingsPath, defaultBaseURL }) => {
    const name = active.get(provider)!
    let config: unknown = forms?.find((form) => form.ns === settingsNs)?.value
    for (const part of settingsPath) {
      config =
        config && typeof config === 'object' && Object.hasOwn(config, part)
          ? (config as Record<string, unknown>)[part]
          : undefined
    }
    // Bind consent to the live route and its redacted configuration, never expose connection data.
    return {
      provider,
      profileId: 'dsh:' + provider,
      name: redactSecretText(name) === name ? name : provider,
      identity: acpCanonicalHash16([
        'native-review',
        provider,
        settingsNs,
        settingsPath,
        defaultBaseURL ?? null,
        config ?? null,
      ]),
    }
  })
}

export async function nativeReviewCatalogs(ctx: Context): Promise<NativeReviewCatalog[]> {
  const catalogs = await Promise.all(
    routes(ctx).map(async ({ provider, ...entry }) => {
      try {
        const available = await waitWithin(ctx.llm.listModels(provider), 2500)
        const models = available
          ?.filter(
            (m) =>
              isReviewModelId(m.id) &&
              redactSecretText(m.id) === m.id &&
              (!m.inputModalities || m.inputModalities.includes('text')),
          )
          .map(({ id, name }) => ({ id, name: redactSecretText(name) === name ? name : id }))
        return models?.length ? [{ ...entry, models }] : []
      } catch {
        return []
      }
    }),
  )
  return catalogs.flat()
}

export function bindNativeReview(ctx: Context, selection: ApprovalReviewSelection): NativeReviewBinding | undefined {
  const provider = nativeReviewProvider(selection.profileId)
  if (!provider) return
  const current = () => {
    try {
      return routes(ctx, provider).some((route) => route.identity === selection.identity)
    } catch {
      return false
    }
  }
  return {
    current,
    review: async (request) => {
      if (request.model !== selection.model) throw new ApprovalReviewError('model-unavailable')
      // RC.5 keeps prepared adapters alive across replacement. A new registration
      // may reuse the exact same provider id and redacted settings.
      const invalid = new AbortController()
      const revoke = () => invalid.abort(new ApprovalReviewError('model-unavailable'))
      const offAdapters = ctx.on('llm/adapters-updated', revoke)
      const offModels = ctx.on('llm/models-updated', (changed) => {
        if (changed === provider) revoke()
      })
      try {
        const signal = AbortSignal.any([request.signal, invalid.signal])
        return await reviewNativeText(ctx.llm, provider, { ...request, signal }, current)
      } finally {
        offModels()
        offAdapters()
      }
    },
  }
}
