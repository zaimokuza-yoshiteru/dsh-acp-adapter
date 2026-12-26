import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { ApprovalReviewError } from '../../../contract/approval-review.ts'
import { stableStringify } from '../../../contract/json-values.ts'

const uncertain = () => new ApprovalReviewError('unverified-review-account')
const id = z.string().regex(/^[^\s\p{Cc}]{1,256}$/u)
const plan = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/)
  .refine((name) => name !== 'unknown')
const ready = z.strictObject({
  method: z.literal('account/updated'),
  params: z.strictObject({
    authMode: z.literal('chatgpt'),
    planType: plan,
    reason: z.literal('workspaceRoutingReady'),
  }),
})
// The experimental snapshot binds a user to a selected workspace. Display names, email
// and credentials are deliberately not retained, even in the short-lived comparison.
// https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/app-server/README.md#selected-workspace-routing
const routed = z.object({
  requiresOpenaiAuth: z.literal(true),
  userId: id,
  account: z.object({ type: z.literal('chatgpt'), planType: plan }),
  workspaceRouting: z.strictObject({
    chatgptAccountId: id,
    backendOrigin: z.string().refine((value) => {
      const url = URL.parse(value)
      return url?.protocol === 'https:' && url.origin === value
    }),
    accountRoutingOverride: z.enum(['NO_CONSTRAINT', 'us', 'us_cr']),
  }),
})
// 0.179.0 also supports a saved login without a selected workspace. Such a
// login has no route to discover and can never justify an account notification.
const unselected = routed.extend({
  userId: id.nullable(),
  account: routed.shape.account.extend({ workspaceName: z.null() }),
  workspaceRouting: z.null(),
})
const owner = z.union([routed, unselected])
const otherAuth = z.object({
  account: z.object({
    type: z.enum(['apiKey', 'amazonBedrock', 'gcp']),
    usesCodexManagedCredentials: z.boolean().default(false),
  }),
  requiresOpenaiAuth: z.boolean().optional(),
  userId: z.null().optional(),
  workspaceRouting: z.null().optional(),
})
const requirements = z.object({ requirements: z.record(z.string(), z.unknown()).nullable() })
const config = z.object({
  config: z.object({
    model_provider: z.string().min(1).nullish(),
    model_providers: z.record(z.string(), z.record(z.string(), z.unknown())).nullish(),
    chatgpt_base_url: z.string().nullish(),
    openai_base_url: z.string().nullish(),
    forced_login_method: z.string().nullish(),
    forced_chatgpt_workspace_id: z.union([z.string(), z.array(z.string())]).nullish(),
  }),
})

type Rpc = (method: string, params?: object) => Promise<unknown>

async function readSource(call: Rpc) {
  const result = config.safeParse(await call('config/read', { includeLayers: false }))
  if (!result.success) throw new ApprovalReviewError('unverified-reviewer')
  const { model_provider, model_providers, ...routing } = result.data.config
  const provider = model_provider ?? 'openai'
  const transport = model_providers?.[provider]
  if (transport?.auth || transport?.command) throw new ApprovalReviewError('unverified-reviewer')
  // Provider definitions can contain credentials. Compare the selected transport
  // and routing configuration in memory without retaining or logging their values.
  const fingerprint = createHash('sha256')
    .update(stableStringify([routing, transport ?? null]))
    .digest('hex')
  return { provider, builtIn: provider === 'openai' && transport === undefined, fingerprint }
}

/** A fresh App Server can announce its initial route once. It cannot authorize a
 * decision. Check current snapshots at RPC boundaries, never interleave a read
 * with streaming turn output or allow a second owner transition. */
export class ReviewRouting {
  private noticePlan?: string
  private baseline?: Awaited<ReturnType<ReviewRouting['snapshot']>>

  notice(message: Record<string, unknown>) {
    const parsed = ready.safeParse(message)
    if (!parsed.success || this.noticePlan) throw uncertain()
    this.noticePlan = parsed.data.params.planType
  }

  private async snapshot(call: Rpc) {
    const source = await readSource(call)
    if (!source.builtIn) {
      if (this.noticePlan) throw uncertain()
      return { source }
    }
    const result = await call('account/read', { refreshToken: false })
    const other = otherAuth.safeParse(result)
    if (other.success) {
      if (this.noticePlan) throw uncertain()
      return { source, auth: other.data.account, requiresOpenaiAuth: other.data.requiresOpenaiAuth }
    }
    const current = owner.safeParse(result)
    if (!current.success) throw uncertain()
    const policy = requirements.safeParse(await call('configRequirements/read'))
    if (!policy.success) throw uncertain()
    if (this.noticePlan && (!current.data.workspaceRouting || current.data.account.planType !== this.noticePlan))
      throw uncertain()
    return { source, owner: current.data, requirements: policy.data }
  }

  async begin(call: Rpc) {
    this.baseline = await this.snapshot(call)
    return this.baseline.source.provider
  }

  async confirm(call: Rpc) {
    if (!this.baseline) throw uncertain()
    const verify = async () => {
      const current = await this.snapshot(call)
      if (!isDeepStrictEqual(this.baseline, current)) throw uncertain()
    }
    const previous = this.noticePlan
    await verify()
    // If discovery finishes during verification, read the entire snapshot
    // after the notification. Duplicates are rejected, so this is bounded.
    if (!previous && this.noticePlan) await verify()
  }
}
