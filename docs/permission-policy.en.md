# Non-interactive policy for external ACP permissions

[简体中文](permission-policy.md)

Policy plugins can handle external Agent permission requests through two Host-local events. Register the same rule on `dsh-acp/permission-policy` for rich choices and `dsh-acp/binary-permission-policy` for requests representable by the native binary card. Each request visits exactly one chain. Existing providers gain binary coverage when they explicitly register for it.

This does not automatically migrate plugins listening to `approval/request`. That event combines machine responses with the native binary human prompt, so it cannot serve as a machine-only policy query. Its `unavailable` result also means more than absence of a rule. Providers must explicitly integrate with the new event.

## Agent modes and DSH tool permissions in a conversation

When you select an ACP model, the composer shows the modes and settings that the connected Agent advertises. The DSH preset picker stays hidden while the Agent connects, when it offers no modes, and for read-only viewers. Switching back to a native model restores the DSH permission control for that conversation. Opening `/permission` in an ACP conversation points you to the Agent controls. Other conversations keep their own native preset pickers.

DSH saves an explicit model selection on that session and updates the global default when the default setting is writable. Other blank sessions that still inherit the default can follow that change. Sessions with an explicit selection keep their own model.

| Action                                      | Scope                                                                                                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Choose an advertised mode in the Agent menu | The Agent decides which of its own tools can run and when to request ACP permission. The available choices depend on the live connection and the caller’s write access.         |
| Change the DSH permission preset            | Changes this conversation’s sandbox and approval policy for DSH tools. Authorized users can explicitly run the DSH command `/permission <preset>`. The Agent mode is preserved. |
| Allow one ACP request                       | Replies to that request. A subsequent DSH tool call through the bridge still passes the DSH tool directory, sandbox and execution checks.                                       |

The DSH native approval service defaults to `ask`. A session or deployment can select `never`, which immediately rejects operations that request native approval. The native `danger-full-access` preset pairs a permissive sandbox with `never`. Operations that need no approval remain subject to that sandbox. Delegated child sessions can also have their own `never` policy. Selecting an ACP model preserves the session’s existing DSH preset and the default for future conversations. The external Agent supplies its own initial mode and ACP permission choices.

## Installation and public entry

Import public types from `@zaimokuza/dsh-acp-adapter/permission-policy`. This Host ESM entry exports `AcpExternalPolicyRequest`, `AcpExternalPolicyDecision`, and `AcpPermissionFacts<T>`, including Cordis service and event declarations. Its default export is the policy service class for explicit mounting. The main adapter plugin does not install it by default; registering a listener without mounting the service does not activate machine policy. The adapter still initiates authorization calls, so providers should not call `evaluate()` to replace that flow.

A provider must depend on an adapter version containing this entry and load in the same Host through DSH's existing plugin mechanism. A deployment composition plugin mounts the service once, and multiple rule plugins share that instance. Each rule plugin declares the `acpPermissionPolicy` service dependency. Do not install a separate service for every rule plugin or expose the event remotely to clients. This is developer integration, not a new user setting.

The following pair provides complete composition and rule entries. First create `policy-rules.ts`: it demonstrates denying execution operations for the Antigravity runtime identified by the adapter and delegates other requests to later providers. This is not a built-in adapter rule.

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { AcpExternalPolicyDecision, AcpExternalPolicyRequest } from '@zaimokuza/dsh-acp-adapter/permission-policy'

export const inject = ['acpPermissionPolicy']

export function apply(ctx: Context): void {
  const rule = async (request: AcpExternalPolicyRequest, next: () => Promise<AcpExternalPolicyDecision>): Promise<AcpExternalPolicyDecision> => {
    if (request.signal?.aborted) return 'cancelled'
    if (request.profile !== 'antigravity') return next()
    if (request.params.toolCall.kind === 'execute')
      return { decision: 'deny-once', reason: 'This session only permits read operations.' }
    return next()
  }
  ctx.on('dsh-acp/permission-policy', rule)
  ctx.on('dsh-acp/binary-permission-policy', rule)
}
```

Then create `index.ts`, the composition plugin entry loaded by DSH. It mounts the shared service and the rule in order. To use multiple rule plugins, mount them here in the required order.

```ts
import type { Context } from '@deepseek-ai/cordis'
import AcpPermissionPolicy from '@zaimokuza/dsh-acp-adapter/permission-policy'
import * as rules from './policy-rules.js'

export async function apply(ctx: Context): Promise<void> {
  await ctx.plugin(AcpPermissionPolicy)
  await ctx.plugin(rules)
}
```

The composition plugin's Cordis lifecycle owns the service and rule registrations. Unloading that composition cleans up both; unloading one rule plugin does not unload the shared service. The main adapter and the composition can have different owners, so unloading the main adapter does not necessarily unload the policy service. Deployment owners must manage the composition explicitly and unload it when policy is no longer needed.

A real provider should use its existing machine policy service, pass `request.signal`, and clean up its resources on cancellation. It must not open approval UI, invoke `approval.request()`, or execute the operation again. ACP parameters are facts supplied by the external Agent, not trusted proof of enterprise policy or tool ownership.

## Request and result contract

| Field       | Meaning                                                                                                                                                                                                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`     | The actual executing DSH `Agent`, whether a child or primary session, rather than the parent displaying a card. Its live identity is preserved; the Agent itself is not cloned or frozen.                                              |
| `requestId` | The adapter permission request identity corresponding to existing asked/decided audit. Do not cache decisions by external `toolCallId` alone.                                                                                          |
| `profile`   | The adapter-resolved runtime discriminator, such as `antigravity`, `devin`, or `qwen`, with `generic` when unavailable. This is not a configured profile ID or name, and request `_meta` cannot override it.                           |
| `dshTool`   | Optional. When the protocol identity matches a live definition on the current DSH bridge, `name` identifies that definition. Absent for native tools, other MCP servers and title-only matches.                                        |
| `params`    | Deeply readonly, complete ACP request, including original option IDs, kinds, and labels. JSON facts are cloned and frozen before the first asynchronous yield. Providers cannot modify the original request or later response options. |
| `signal`    | Combined cancellation for the request and service lifetime. Providers must cooperate with cancellation; elapsed time never implies successful authorization.                                                                           |

Return one of the following strings or an object of the form `{ decision, reason?: string }`.

| Result           | Adapter behavior                                                                                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow-once`     | Selects the original ID only when there is exactly one `allow_once`. Missing or multiple once scopes retain complete human choice. Never converts to a standing grant.                                                |
| `deny-once`      | Selects the original ID of a unique `reject_once`. If rejection cannot be represented uniquely, cancels without a human fallback that could allow the operation.                                                      |
| `not-applicable` | Ends the policy chain and retains complete human choice. Call and return `next()` to defer to another provider.                                                                                                       |
| `cancelled`      | Cancels authorization without falling back to a human grant.                                                                                                                                                          |
| `failed`         | Cancels authorization and uses native feedback to state that the rule was unavailable and the operation was not authorized. Exceptions and invalid results receive this treatment without exposing exception details. |

Supply a short, public reason suitable for both the user and the Agent. When a person needs to decide, the approval card shows the reason first, followed by the original operation and choices. For a policy denial or cancellation, the adapter includes the explanation once with the next independently admitted `session/prompt` for the same executing Agent and live ACP session. Existing private Agent steps only see the standard ACP permission reply. Sending the explanation does not start another model request. Stop, transport closure, and owner replacement discard pending context. Each explanation is limited to 512 characters and each connection keeps the 16 most recent. Successful grants and rule failures do not forward explanations.

A policy decision does not replace Sidecar persistence. The existing permission handler owns the same `asked` / `decided` audit pair and checks persistence, cancellation, and Agent identity before replying to ACP. The service adds no rule store, grant cache, or persistence owner.

## Same-turn command denial in Antigravity

On Apple silicon Macs, a policy provider can register `dsh-acp/pre-tool-policy` for a direct `agy acp` or `agy acp --stdio` launch. It can deny a `run_command` before execution or return it to the CLI’s native rules. The adapter checks the file size and SHA-256 against a Google distribution whose hook behavior has been verified. This currently covers the 1.5.12 Darwin arm64 build. When the policy is active and the hook cannot be verified, the adapter stops that launch and reports why. Ordinary sessions can continue using native approval.

```ts
ctx.on('dsh-acp/pre-tool-policy', async (request, next) => {
  if (request.params.toolCall.kind === 'execute')
    return { decision: 'deny-once', reason: 'This workspace only permits read operations.' }
  return next()
})
```

The event supplies the executing Agent, the ACP session and tool call, and a cancellation signal. The public types are `AcpPreToolPolicyRequest` and `AcpPreToolPolicyDecision`. A rule can return a one-time denial with a public reason, call `next()`, or return `not-applicable` to delegate to the CLI. A denial gets its own `permission` audit entry with `phase: 'pre-tool'` and the real tool call ID. Antigravity receives the reason in the same turn. On delegation, the CLI continues with its own rules and presents its original choices if it requests approval. Existing policy providers can add the new event independently of their ACP approval handlers.

### Antigravity project command grants

In local ACP tests of official agy 1.5.25, Default offered a one-time allow and a one-time rejection for `npm test`. A Global Allow still produced a request. Auto completed the same command without sending an approval request. These tests leave the effect of a Project rule saved through native `/permissions` in a DSH session unverified. The adapter returns an option the Agent offered. A one-time option applies to the current call. The absence of a request does not measure reviewer token usage. [ACP v1 tool permissions](https://agentclientprotocol.com/protocol/v1/tool-calls)

A call to `mcp__dsh__…` invokes the DSH bridge. The Agent matches native command rules and MCP tool rules separately. At execution DSH also checks the step’s tools, executor and arguments.

## Multiple providers and lifecycle

This event uses Cordis waterfall, not an aggregate vote:

1. Providers normally run in registration order. Explicit `{ prepend: true }` puts a listener before existing listeners. Scope filtering uses the original Agent identity and its ancestors; sibling sessions do not receive one another's requests.
2. A provider without an applicable rule should `return next()`. The end of the chain returns `not-applicable` to providers. When every provider defers and AI approval is enabled, eligible OpenCode requests go to the selected review model. A provider that returns `not-applicable` directly sends the request to a person.
3. Returning a result without calling `next()` prevents later providers from running. Returning `not-applicable` also ends the chain; it does not automatically skip that provider.
4. This is ordered delegation, **not a global deny-overrides policy across plugins**. An earlier allow can prevent a later deny from being evaluated. Deployment owners must own the ordering, and providers should not rewrite a downstream decision after invoking `next()`.

Registrations belong to the provider's Cordis fiber. Removing a registration prevents new requests; the provider still owns cleanup of already accepted asynchronous work. Actual unloading of the policy service immediately cancels accepted callers and waits for started callbacks to settle. An in-process plugin that ignores cancellation and never exits cannot be safely killed; unloading continues to wait. There is no timeout that manufactures an allow or forces completion.

## Preserved routes and boundaries

- Binary permission requests use native approval when neither a policy nor AI approval answers the request. Ordinary Antigravity interactive questions stay with their question owner.
- The DSH tool bridge verifies identity and current catalog membership. Matching a tool grants no permission. Execution still passes through the host’s `tools.execute` checks.
- The parent page only presents the original child's request. Replies, execution identity, and audit remain with that child. Cancellation, Agent replacement, and late decisions cannot authorize an invalidated request.
- The two ACP permission events handle requests sent by the Agent. The Antigravity pre-execution event above covers its native command tool. ACP client-provided file and terminal operations retain their separate control paths.
- When a request needs a person, a session that can ask waits for an answer even if everyone is offline. A background member declines or cancels the step and reports the reason to the lead. Browser connectivity cannot imply permission. This does not promise universal unattended execution or recovery of an unfinished machine policy call after a Host crash.

Providers must validate their own rules and deployment order.

The Agent's own permission mode determines whether it asks about an MCP tool. A direct tool call skips both policy events and still goes through the DSH session's execution checks. A custom rule can use `request.dshTool?.name` to recognize the tool's origin and check the operation arguments and session scope.

Official Antigravity CLI 1.5.25 reports a flattened name when asking about a dynamically attached MCP tool. OpenCode 2.3.2 asks about the outer `execute` operation in Code Mode and uses a potentially ambiguous combined server and tool name in direct mode. These requests have no `dshTool` field. A DSH tool allowlist should call `next()` in this case. Deployments that require manual approval should retain that requirement in the applicable native and external rules.

### Codex MCP approval forms

Rule plugins can explicitly subscribe to a third event, `dsh-acp/elicitation-permission-policy`. Its public request type is `AcpElicitationPolicyRequest`. The frozen `request.params` contains the original Codex `elicitation/create` form. The frozen `request.toolCall` contains the announcement with the same call ID in the same prompt. The current DSH connection must still advertise the definition identified by `request.dshTool.name`. A rule can check the executing Agent, arguments and configured session policy.

```ts
ctx.on('dsh-acp/elicitation-permission-policy', async (request, next) => {
  if (request.dshTool.name !== 'list_subagent_models') return next()
  return policyForSession(request.agent, request.toolCall.rawInput, request.signal)
})
```

The deployment supplies `policyForSession`. A form qualifies only when its sole field is `persist` and it explicitly offers `once`. An `allow-once` response selects that scope. A `deny-once` declines the request. A cancelled or failed policy stops it. With no service, a deferred decision or an unverified identity or scope, the native form retains every choice Codex offered. Human presentation remains subject to the existing delegated-session rules.

## Team-scoped rules and background runs

Verified DSH tools may include `request.dshTool.team`. The Host derives `rootSessionId` and `role` (`lead` or `teammate`) from the live tree. `request.agent` identifies the executor even if a parent displays a prompt. Only a Teams-enabled lead or a recognized local member supplies this context. Interpret the Agent-provided arguments using the tool’s schema.

A policy can limit board reads to exactly `team_task_list` in a team with an explicit grant. In the shared rule for both events, check `request.dshTool?.name`, the root ID, the executor and the registered tool definition. Check that the user or organization permits a machine answer for this particular operation. An explicit human requirement returns `not-applicable` to end the policy chain. Unknown provenance supplies no grant. For assignments, messages and interruptions, check the actual target and arguments independently in the DSH execution guard. An ACP decision applies to the current request.

Background members and background leads decline or cancel requests that still need a person and report the result. Configured external policies and eligible independent reviews can still run and consume review tokens. DSH’s generic `approval/request` waterfall does not distinguish machine answerers from human ones. Background mode closes the operation at that boundary. Select interactive mode and retry a blocked step when a legacy answerer or a person should respond. Members created internally by a vendor Agent follow that Agent’s delegation rules.

Local file routing changes the DSH MCP directory. Native Agent operations use the Agent’s permissions. DSH tool middleware observes calls made through DSH. Projects requiring DSH auditing or snapshots for all file operations should retain the corresponding DSH tools and configure the required restrictions on the Agent. Enabling routing leaves native permission files untouched.

## OpenCode project tool permissions

On Windows, you can use the `@opencode/cli` npm package. When the command is `opencode.cmd` and the argument is `acp`, the adapter recognizes the npm launcher and starts the package’s declared `bin/opencode.exe` directly. You can also enter the full path to that executable in the command field.

Edit the local OpenCode profile in the plugin settings and open **OpenCode project tool permissions**. Choose the project directory in the Host file picker or enter its absolute path, then enter the exact DSH MCP tool name, such as `todo_write`. Remove that row and save to revoke the grant. When project tool permissions are configured for a direct `opencode acp` launch, the adapter first checks the local CLI’s permission behavior in isolation. The check uses private temporary configuration and a disposable session to issue synthetic permission requests without calling a model. The working process verifies that it runs the measured OpenCode distribution before generating an exact Build rule for this connection. The permission behavior was tested on Linux with 2.3.2 and 2.4.5. Existing user, project and agent Ask or Deny rules take precedence. DSH still checks the arguments and execution. Build already permits many MCP actions by default. If a deployment removes Build’s default allow and no other rule matches, OpenCode asks. A project grant can remove that prompt for the selected tool.

The DSH Environment plugin can select the execution host for each file operation. These file tools stay available through DSH MCP. Host selection and file tools that can run remotely retain their own approval rules. Project grants still apply to environment-independent tools such as `todo_write`.

DSH stores the choices in the Agent profile and loads them through a process-private OpenCode configuration. The adapter leaves existing OpenCode files intact. On Windows, the generated files inherit access permissions from the account’s temporary directory. Use a per-user temporary directory for project grants. SSH sessions, other directories, other modes and CLIs that fail the permission checks use native approval. The project grant also requires compatible inline configuration and a verifiable connection, server and tool.

## AI approval

AI approval is off by default in plugin details and covers supported local Devin and OpenCode profiles on macOS and Linux. Choose the Agent configuration and model that will review requests. Eligible sessions share that selection. If you switch accounts within the same CLI profile, subsequent reviews use its current login. If review was already enabled before upgrading, existing settings apply until you choose a shared model. You decide on requests if the model disappears or the selected launch configuration changes identity.

The plugin combines arguments, target paths and changes already supplied for the same tool call in the current turn. A separate process with no tools asks the selected model to review the task and operation. Its provider receives the redacted content, which may include file paths and changes.

The model identifies the effect of the action and assesses whether the user authorized it. The plugin assigns a risk level based on that effect. A request to review a document permits reading it and reporting differences. Writing changes would conflict with that task. When AI approval is first enabled, a routine action within scope can be allowed once. A high-risk action or one that conflicts with the task is declined once. Turn on **Ask me before AI declines an action** to review those requests yourself. Users who had already enabled AI approval keep manual review of refusals.

When AI declines an action, the conversation shows the reason in that turn and a suggested alternative when available. The assessment and final answer remain in the session audit. The ACP permission reply carries the original option ID. On the same connection, the adapter includes its explanation in the next independently submitted prompt. OpenCode may end the current turn after a refusal. You can continue in the same conversation. Unclear authorization, a failed assessment or a missing unique one-time option requires a human answer. Windows and SSH execution use manual approval.

Worker verification and model inference have separate budgets. Each phase has up to 15 seconds for Devin or 20 seconds for OpenCode. Stopping the turn or losing its session cancels the wait. If review times out or is unavailable, the session follows its manual or unattended approval policy.

For a hand-written configuration, set `highRiskAction: deny` or `highRiskAction: ask`. An existing configuration with only `aiApproval: true` retains manual review of refusals.

The audit masks credentials such as cookies. When you view older records, input summaries that cannot be safely redacted are hidden. The original session can still resume. Existing database records and backups retain their original contents.

CodeBuddy can send identical ACP choices for an ordinary write and a rule that explicitly requires a person. The plugin presents those choices to you. In a test with CodeBuddy 2.185.0, native `auto` executed a write covered by `permissions.ask` without sending DSH a permission request. Use a verified `default` configuration for workflows that require human confirmation.

After the Agent connects, the composer shield indicates that AI approval is available. A clock marks a review in progress. With audit access to this chat, open the badge to see **Recent AI approvals**. The table lists one request per row, newest reviews first. Compare commands or file actions with their final responses, load earlier reviews, or expand a row for details. Details show the recorded command and arguments or file paths, review model, task authorization, reason for a refusal and suggested alternative when available. Arguments and explanations are redacted. Missing details in older records are marked as unavailable.

The model judgment and final response are separate. For example, the model may flag an edit as high risk and DSH approval may supply the final response. Withdrawn decisions keep their original judgment and show the updated outcome. Requests awaiting a response have their own state. The open panel updates as reviews arrive and supports manual refresh. An AI response also appears as an expandable event in the chat. Main sessions, subagents and Teams members each keep their own records. Open a member’s chat to see its decisions. Older decisions captured only in the approval ledger remain available from the badge.

Subagents and Teams members that can ask wait for confirmation through the approval card in the parent session. A background member declines or cancels a step that still requires a person and reports the reason to the lead. The reviewer can use the direct assignment and user goal when their origin is verified for the current task. Messages from peers provide context only.

### Devin

CI tests the tool bridge with official CLI `3000.14.30821`. For approval, the adapter checks the Devin identity on the current connection and the evidence for this particular tool call. The CLI version is useful for diagnostics. Older configurations default to `swe-2-high`. If the selected model is unavailable, you decide on the request and can choose another model in plugin details. Third-party policies can allow once, deny once, or defer to the user for a DSH tool verified by the bridge. Devin’s own tools retain their usual approval flow. When Devin supplies the reviewer, the adapter checks that the local CLI declares a tool-free summarizer role, then checks the isolated process’s model, extensions and MCP inventory. Organization-enforced extensions, unverified isolation or a tool call during review return the request to a person. The working session can still use its own MCP and Teams tools. When Devin asks to use a DSH tool, AI approval can answer that request once if the bridge verifies the tool’s identity and registration in the current session. DSH checks the session’s tool rules at execution time and can still deny the call.

### OpenCode

In a local `opencode acp` main session, AI approval can review built-in file, search and shell tools with a verifiable origin. CLI 2.3.2 is a tested release. Older configurations may keep using the confirmed session model or their previously selected review model. OpenCode does not identify which rule produced an Ask. Leave AI approval off if your organization requires a person to answer every Ask.

Tool origin is checked when the working connection starts. A connection opened before you enabled review keeps asking you until it reconnects. When OpenCode supplies the reviewer, the adapter checks the separate server’s API description for the text-only generation operation, then verifies the selected model transport, configuration directory, plugins and MCP inventory before submitting the request. The adapter can select a one-time response after checking isolation and recording the assessment. External policy decisions take precedence. You handle policy referrals, DSH bridge tool prompts, OpenCode’s internal child session requests, interactive questions and inconclusive assessments. The session audit distinguishes the review model's assessment from the final answer.
