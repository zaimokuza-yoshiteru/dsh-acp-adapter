# Policy plugin API

[中文](policy-plugins.md)

For Agent modes, project grants, background teams and independent AI review, see [session permissions](permission-policy.en.md).

Select a Host-local event by request type. Each `session/request_permission` enters at most one of the first two chains. A rule can subscribe to both.

| Event                                   | Scope                                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| `dsh-acp/permission-policy`             | Multiple scopes or choices that the native binary card cannot represent.                     |
| `dsh-acp/binary-permission-policy`      | ACP requests representable by the native binary card.                                        |
| `dsh-acp/elicitation-permission-policy` | [Verified Codex MCP approval forms](#codex-mcp-approval-forms) with a one-time choice.       |
| `dsh-acp/pre-tool-policy`               | [Antigravity native commands](#same-turn-command-denial-in-antigravity). Deny or defer only. |

When the Agent runs a built-in tool or calls MCP directly, there is no corresponding ACP permission request. For Devin, the first two events apply only to verified DSH bridge tools. DSH enforces its own checks at execution.

## Installation and public entry

Import types, Cordis event declarations and the default policy service class from `@zaimokuza/dsh-acp-adapter/permission-policy`. Load the composition plugin in the same DSH Host. Mount one shared service and declare `acpPermissionPolicy` as a dependency in each rule plugin.

The adapter does not install the service automatically. Registering listeners alone or listening for native `approval/request` is insufficient. The adapter initiates authorization. Never expose this service to clients or invoke `evaluate()` to answer on behalf of the adapter.

This `policy-rules.ts` example denies Antigravity execution requests and delegates the rest.

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { AcpExternalPolicyDecision, AcpExternalPolicyRequest } from '@zaimokuza/dsh-acp-adapter/permission-policy'

export const inject = ['acpPermissionPolicy']

export function apply(ctx: Context): void {
  const rule = async (
    request: AcpExternalPolicyRequest,
    next: () => Promise<AcpExternalPolicyDecision>,
  ): Promise<AcpExternalPolicyDecision> => {
    if (request.signal?.aborted) return 'cancelled'
    if (request.profile !== 'antigravity') return next()
    if (request.params.toolCall.kind === 'execute')
      return { decision: 'deny-once', reason: 'Command execution is disabled in this session.' }
    return next()
  }
  ctx.on('dsh-acp/permission-policy', rule)
  ctx.on('dsh-acp/binary-permission-policy', rule)
}
```

In the composition entry `index.ts`, mount the shared service before the rules.

```ts
import type { Context } from '@deepseek-ai/cordis'
import AcpPermissionPolicy from '@zaimokuza/dsh-acp-adapter/permission-policy'
import * as rules from './policy-rules.js'

export async function apply(ctx: Context): Promise<void> {
  await ctx.plugin(AcpPermissionPolicy)
  await ctx.plugin(rules)
}
```

Unloading this composition removes the service and its rules. Unloading a single rule or the main adapter may leave the separately mounted service running.

Pass `request.signal` to your rule service and release resources on cancellation. Never display approval UI, call `approval.request()` or repeat the operation. Agent-supplied arguments cannot establish policy, identity or authorization.

## DSH patch syntax check

On `session/request_permission`, the adapter verifies that the current MCP connection exposes the official DSH `apply_patch` tool and loads that tool’s own parser. The request itself must supply the arguments in `rawInput` or in an exact, verified MCP wrapper (CodeBuddy `rawInput.params`, Codex `rawInput.arguments` or Antigravity `rawInput.Arguments`). Automatic syntax rejection requires a single non-blank `input` string of at most 262,144 UTF-16 code units and no other arguments. Earlier tool updates can supply context to a policy or a card. They may be incomplete, so they cannot trigger a syntax rejection on their own. The check never reads or writes target files or tests whether the patch applies to their contents.

With Host enabled, preflight also recognizes the official DSH `switch` wrapper after verifying the original tool, parameter definition and execution function. It never selects a host, connects over SSH or grants access. Custom routes, explicit host arguments and unverified wrappers do not trigger automatic syntax rejection.

- On a definite syntax error, the adapter selects the unique `reject_once` before calling any policy provider. If no unique rejection exists, it cancels the request. Neither path opens an approval card or grants access.
- For verified calls with unambiguous arguments, policy receives the complete patch in `params.toolCall.rawInput.input`, including the body unpacked from any of these wrappers. Only the human card uses the file list. A string `toolSummary` can accompany the input on that card. Complete patches above the parsing limit still reach policy.
- Conflicting claims to a tool on this connection, missing patch bodies and ambiguous arguments cannot receive an automatic grant. Pending manual decisions remain revocable. An Agent-native tool name alone cannot establish DSH ownership.
- The original choices determine the policy event. Expandable patch cards use DSH fixed-choice questions, so listening only to native `approval/request` misses those ACP requests. DSH independently checks access at execution.
- The current permission reply carries only an option ID or cancellation. A short syntax explanation can accompany the next independently admitted `session/prompt` for the same Agent and ACP session. Cancellation or replacement can discard it.

### Check the behavior and report a problem

In an isolated workspace, have a test Agent request permission for the advertised DSH tool twice. Send `{"input":"*** Begin Patch\n"}`, then `{"input":"*** Begin Patch\n*** Add File: hello.txt\n+Hello\n*** End Patch"}`. With manual approval enabled, only the second request should show a card. Choose **Reject** to finish the check.

From the session header, choose **More actions → Troubleshooting and feedback → Operations**. Select **Export safe summary → Download JSON** and look in `audit.rows` for `permission.bridge` at the relevant time. The syntax check records `invalid-patch` when it blocks a request. A request that proceeds to approval records `approval-required`. Share only the nearby `summaryCode` and `status` values, versions of DSH, the adapter, the Agent and the policy plugin, the tool's origin and its argument key names. Keep session archives, raw patches, paths and credentials private.

## Request and result contract

| Field           | Meaning                                                                                                                      |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `agent`         | Live DSH `Agent` that executes the call. When a parent displays the request, this still refers to the original child.        |
| `requestId`     | Local identity for the `asked` and `decided` audit pair. Never cache decisions by external `toolCallId` alone.               |
| `profile`       | Runtime resolved by the adapter, defaulting to `generic`. Profile names, IDs and request `_meta` cannot substitute for it.   |
| `dshTool`       | Optional. The `name` comes from a live bridge definition. Absent for native tools, other MCP servers and title-only matches. |
| `params`        | ACP request cloned and frozen before the first asynchronous yield, including original option IDs, kinds and names.           |
| `transportKind` | Optional. The `toolCall.kind` of this `session/request_permission` only. Earlier updates and metadata never supply it.       |
| `signal`        | Combined request and service cancellation. Handle cancellation. Elapsed time never grants permission.                        |

`params.toolCall.kind` keeps the existing operation classification. For example, Antigravity’s `call_mcp_tool` may label both a file read and a patch as `execute`. Once the adapter verifies the target, the policy sees `read` and `edit` respectively, with `transportKind` still set to `execute`. To also deny every request sent as `execute`, use `request.params.toolCall.kind === 'execute' || request.transportKind === 'execute'` in the same rule above. Check `dshTool.name` and the actual arguments before granting access to a DSH tool. A kind alone cannot establish identity.

Return one of the following strings or an object of the form `{ decision, reason?: string }`.

| Result           | Adapter behavior                                                                                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow-once`     | Selects an ID only when automated replies are permitted and one eligible `allow_once` is unambiguous. Otherwise preserves manual choices. Never creates a standing grant.                                             |
| `deny-once`      | Selects the original ID of a unique `reject_once`. If rejection cannot be represented uniquely, cancels without a human fallback that could allow the operation.                                                      |
| `not-applicable` | Ends the policy chain and returns to the existing approval flow. Call and return `next()` to defer to another provider.                                                                                               |
| `cancelled`      | Cancels authorization without falling back to a human grant.                                                                                                                                                          |
| `failed`         | Cancels authorization and uses native feedback to state that the rule was unavailable and the operation was not authorized. Exceptions and invalid results receive this treatment without exposing exception details. |

Supply a short, public reason suitable for both the user and the Agent. When a person needs to decide, the approval card shows the reason first, followed by the original operation and choices. For a policy denial or cancellation, the adapter includes the explanation once with the next independently admitted `session/prompt` for the same executing Agent and live ACP session. Existing private Agent steps only see the standard ACP permission reply. Sending the explanation does not start another model request. Stop, transport closure, and owner replacement discard pending context. Each explanation is limited to 512 characters and each connection keeps the 16 most recent. Successful grants and rule failures do not forward explanations.

The policy decides only this request. The adapter checks audit, cancellation and live instance identity before replying.

## Same-turn command denial in Antigravity

On Apple silicon Macs, a policy provider can register `dsh-acp/pre-tool-policy` for a direct `agy acp` or `agy acp --stdio` launch. It can deny a `run_command` before execution or return it to the CLI’s native rules. The adapter checks the file size and SHA-256 against a Google distribution whose hook behavior has been verified. This currently covers the 1.5.12 Darwin arm64 build. When the policy is active and the hook cannot be verified, the adapter stops that launch and reports why. Ordinary sessions can continue using native approval.

```ts
ctx.on('dsh-acp/pre-tool-policy', async (request, next) => {
  if (request.params.toolCall.kind === 'execute')
    return { decision: 'deny-once', reason: 'Command execution is disabled in this workspace.' }
  return next()
})
```

`AcpPreToolPolicyRequest` supplies the executing Agent, session ID, tool call and cancellation signal. `AcpPreToolPolicyDecision` supports a one-time denial with a nonempty public reason or `not-applicable` to return control to the CLI. Use `return next()` to delegate. The audit records `phase: 'pre-tool'` and the actual call ID. The Agent receives a denial reason in the same turn. On deferral the CLI may still ask for approval.

## Multiple providers and lifecycle

Cordis evaluates handlers in order. An earlier allow can prevent a later deny from running. Check registration order when deploying.

1. Handlers normally run in registration order. `{ prepend: true }` puts a listener first. Scope filtering follows the original Agent and its ancestors, keeping siblings separate.
2. **`return next()`** delegates to the next handler. If all defer, the chain returns `not-applicable` at its end. With AI approval enabled, eligible requests may then reach the reviewer. Do not rewrite downstream decisions after calling `next()`.
3. **Returning `not-applicable` directly** ends the external chain and skips the adapter’s AI review. Other native DSH handlers can still answer ordinary binary requests. If human confirmation is required, check DSH and Agent settings too.

Unregistering a rule stops new requests. The provider still owns cleanup of accepted work. When the service unloads, it cancels pending requests and waits for callbacks. An in-process callback that ignores cancellation can block unloading.

## Verifying tool origin

Interactive questions, synthetic internal approvals, ACP client file operations and terminal operations follow separate paths. The parent only displays the request. Replies, execution and audit stay with the child. Cancellation or instance replacement invalidates late decisions.

A display name alone cannot identify an MCP server and tool. A combined name from Antigravity or an outer `execute` operation from OpenCode can leave `dshTool` absent. An allowlist for DSH tools cannot grant access on this evidence. Delegate or explicitly deny according to your deployment rules.

## Codex MCP approval forms

In `AcpElicitationPolicyRequest`, `params` holds the original Codex `elicitation/create` form and `toolCall` the matching tool announcement from the same prompt and call ID. Both are read-only snapshots. `dshTool.name` comes from a currently advertised, valid DSH definition.

```ts
ctx.on('dsh-acp/elicitation-permission-policy', async (request, next) => {
  if (request.dshTool.name !== 'list_subagent_models') return next()
  return policyForSession(request.agent, request.toolCall.rawInput, request.signal)
})
```

The deployment supplies `policyForSession`. A form qualifies only when its sole field is `persist` and it explicitly offers `once`. An `allow-once` response selects that scope. A `deny-once` declines the request. A cancelled or failed policy stops it. With no service, a deferred decision or an unverified identity or scope, the native form retains every choice Codex offered. Human presentation remains subject to the existing delegated-session rules.

## Team-scoped rules

Verified DSH tools may include `request.dshTool.team`. The Host derives `rootSessionId` and `role` (`lead` or `teammate`) from the live tree. `request.agent` identifies the executor even if a parent displays a prompt. Only a Teams-enabled lead or a recognized local member supplies this context. Interpret the Agent-provided arguments using the tool’s schema.

For example, limit automatic board-read decisions to `team_task_list` in an authorized team. Verify `request.dshTool?.name`, the root session, executor, registered definition and applicable rule. Check the actual targets and arguments separately for assignments, messages and interruptions. DSH guards recheck the call at execution.
