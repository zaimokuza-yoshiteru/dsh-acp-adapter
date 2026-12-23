# Using ACP sessions in DSH

[中文](native-reuse.md) · [Input and switching](#sessions-and-input) · [Tools and results](#tools-and-results) · [Usage](#account-and-usage) · [Experimental features](#experimental-dsh-features-with-acp) · [Troubleshooting](#troubleshooting-and-feedback)

DSH handles input, conversations and Host tools. The external Agent manages its model, context and built-in tools. **Check the Agent and workspace before sending.** The Agent and its model provider may receive your messages, attachments and referenced chats.

## Sessions and input

| Goal                      | Steps                                                                                                                                                                                                                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Select a model and mode   | Choose the Agent in the DSH model menu. If a successful probe returns no named models, select the Agent’s current configuration. Use the Agent menu in the composer for modes, speed and other model-specific options. Check the confirmed values after connection.                                                |
| Find an Agent command     | Open the menu showing the current mode or **Session**. Select **Agent commands** and search by name, description or argument. The list is read-only. DSH may handle a command with the same name in the composer.                                                                                                  |
| Add instructions mid-turn | Enter queues a message by default. If **Send behavior while busy** is **Steer**, use Cmd/Ctrl+Enter to queue. Steering may interrupt a request if the Agent cannot accept input mid-turn.                                                                                                                          |
| Switch providers          | Changing Agents or returning to a native model defaults to **Start blank**. Choose **Hand off session** to edit the summary and review [history access](permission-policy.en.md#session-tools). CodeBuddy and OpenCode main chats can switch models in the same profile after identity, model and recovery checks. |
| Branch from history       | Select a completed reply, or use `/side` in an idle chat with the side chat extension. The Agent must support `session/fork` at a verifiable position. If the result is unknown, check the session list before creating another branch.                                                                            |
| Resume an imported chat   | Import DeepSeek chats under **Settings → General → Data management**. A native model can continue with the history. Choosing ACP opens an independent session and keeps the original chat and draft.                                                                                                               |

Choosing a model explicitly in a main chat can update the DSH global default and affect blank chats that inherit it. Changing a member’s model affects only that member.

**Default reasoning effort** · After checking the connection, open **Manage → Edit → Default reasoning effort**. Choose an effort for this Agent, then add model-specific choices as needed. For example, choose Medium for the Agent and Low for one model. **Reset defaults** clears both when you save.

An explicit choice in the conversation takes priority. When switching to a named model, DSH tries its saved effort, then the Agent preference, then the value reported by the Agent. It skips unsupported levels. Models without a separate effort control are unaffected.

If the list is unavailable, enter the exact, case-sensitive IDs from the Agent. For direct configuration, set `defaultReasoningEffort` and `modelDefaultReasoningEfforts` under `dsh-acp-adapter.agents.<id>`. The latter maps model IDs to effort IDs.

Drag a chat into the composer to insert a reference or onto the sidebar to open it. Check the recipient before referencing another workspace. If read access or sharing scope cannot be verified, remove the reference or adjust sharing before sending.

The lead’s **Session panel** shows members, shared tasks and background jobs. Click a member to enter the chat or use the button at the end of the row to open it in the sidebar. **Select model → Subagents** controls [human input](permission-policy.en.md#team-scoped-rules-and-background-runs) and can interrupt running members you have permission to stop. An acknowledgment means the interrupt request was accepted.

<details>
<summary>How session bindings, forks and history are verified</summary>

- On first binding, only ordinary chats that always used the same ACP route and have no execution record can reuse history and instructions admitted by DSH. Mid-turn injection requires explicit support from the active connection. If cancellation is necessary, the adapter waits for outstanding results and approvals to settle.
- Forking requires a verified parent binding, an idle parent and a completed fork point. For earlier replies the adapter checks an Agent cursor, or compares Codex history through the selected message with the complete child replay, before sending the first input. Registration recovery reuses a known child ID.
- Member control depends on the live DSH session tree, permissions, binding and active instance. Independent forks and vendor-internal tasks do not automatically become managed members. The default under **Plugins → Subagent** applies to new members without a model. Specialized delegation tools keep their own presets.
- DSH owns history. For unloaded, unarchived JSONL chats with ACP bindings, the adapter can repair an incorrect empty-list marker after verifying history, related records and the cache. This leaves history intact and sends no input.
- The plugin database stores bindings, dispatch, audit and settlement. During a plugin reload in the same Host, `acpHostContinuity` retains work in progress and local results awaiting persistence. Confirmed remote results only need a local write. Hosts have separate memory queues.

</details>

## Tools and results

| In the chat              | What to check                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reasoning and replies    | DSH can display only content the Agent reports. Reasoning translation sends expanded text to the selected translation service.                                                                                                                                                                                                                                                                 |
| Tool calls and terminals | DSH exposes tools through MCP. A program call can show up to 64 subcalls recorded by DSH. Large entries can shorten the list. DSH background jobs carry streamed terminal output. Wait for a final status.                                                                                                                                                                                     |
| Diffs and file summaries | A diff covers one call. Verified DSH writes and edits can show changed lines from the tool’s response. With **Coding Tools** enabled, DSH `workspace/changes` takes precedence for the turn. Otherwise the adapter can list up to 32 files confirmed as written or edited by DSH tools. Changes by Agent tools and some PTC creations may be missing. Check version control before committing. |
| Files and references     | Open files delivered through DSH’s `present` tool from their file cards. Resource references from the Agent identify a source and cannot be opened directly.                                                                                                                                                                                                                                   |
| Plans and tasks          | Plans are tracked by ID. A verified Codex session with plan storage can finish a turn with a plan alone. With **Replace Todo** on and an active Timeline tree, the tree appears above the composer and the plan stays in the conversation.                                                                                                                                                     |
| Approvals                | The Agent controls its own tools. DSH checks its tools, arguments and sandbox separately. A parent may display a member’s request. Execution and audit stay with that member. See [permissions](permission-policy.en.md).                                                                                                                                                                      |

<details>
<summary>Host tool execution boundaries</summary>

- The bridge uses the active `ToolStep` and `tools.execute`. Removing or replacing a tool cancels pending approvals for the old definition. PTC exposes only `run_code` directly. The Host still checks the underlying tools.
- DSH Bash declares `description` as required to the model. Execution accepts omission but rejects blank descriptions. Sandbox and approval rules still apply.
- ACP file writes preserve bytes, final symlinks, hash rechecks after staging and new-file conflict checks. Switching worktrees requires a connection with fork support. Otherwise start a chat in the target worktree. The adapter waits for ongoing operations to settle and registers the new directory.
- Remote execution affects supported DSH tools. The Agent process, login and built-in tools stay where configured. If all operations need DSH auditing, also restrict built-in tools at the Agent.

</details>

## Account and usage

With account query and settings update access, select the quota bar or gauge, or expand the account section in plugin details to check your plan, limits, update time and resets. Connection checks do not fetch balances.

If a limit error appears while the bar still shows capacity, select **Refresh account information** in the panel. The bar reflects the last check. Your model, workspace or session may have a separate budget. A retry time alone cannot identify a quota window. If the outcome is unknown, check what ran before retrying to avoid repeating work.

The bar usually shows the shortest applicable window. An exhausted personal seat takes priority, followed by an exhausted window with the latest known reset. Open the panel for all reported balances and reset times in your time zone. Full timestamps in chat errors include the host’s UTC offset. A gauge means no percentage could be verified. Context occupancy and session costs cannot establish a subscription balance.

- **Devin and Codex**. With verified local file-based sign-in and a visible composer, usage refreshes every five minutes or at an earlier reset. Hidden pages pause updates and check only overdue data on return. A previous result for the same login can stay visible while updating, for up to ten minutes or until any window resets.
- **Custom launchers**. Renamed Codex, Claude, Devin and Antigravity launchers support manual checks only. With an explicit runtime binding, opening the panel starts a check. When the runtime comes from a legacy profile ID (`codex`, `claude` or `devin`), verify the program name and select **Check account information** each time you open the panel. Results stay in that panel only. Refresh manually after switching accounts in the launcher. Renamed Devin launchers report the plan only.
- **Claude Agent and Antigravity**. The adapter shows verified first-party CLI limits. For third-party services or API keys, check with the provider.
- **OpenCode**. Check Go limits for your local Console login in plugin details, or in the composer when using a Go model. For other models check the provider.
- **CodeBuddy and GitHub Copilot**. Eligible profiles link to a plan page or usage guide. For `cbc --acp`, explicitly select the CodeBuddy runtime. Check the browser’s signed-in account. Private deployments may use an organization-specific portal.

<details>
<summary>Account isolation and data sources</summary>

- Custom launchers must forward the relevant account commands, such as `cli app-server` for Codex. Use a local executable name or absolute path. Windows also supports verified npm launchers for Codex and Claude. If you set `CODEX_PATH` on Windows, use an absolute path without spaces or shell metacharacters so a different working directory cannot select another account.

- Only Devin and Codex can reuse an in-memory Host preview. The scope includes the Agent, registration generation, launch configuration and sign-in file revision. The adapter verifies sign-in before display and rechecks metadata every 30 seconds while reusing visible results without launching a CLI. A login or access change invalidates reuse.
- Devin checks `auth status` and the standard `devin/credentials.toml`. Usage requests go only to `https://server.codeium.com` using Host proxy settings with redirects blocked. The user, team and plan must match. Only a temporary transport failure with all three still verified can retain a stale value with a warning. On-demand balances are signed USD amounts. For custom logins or failed queries, check [Devin usage](https://app.devin.ai/settings/usage).
- Codex takes the plan from the ChatGPT quota response and can fall back to the current account response on failure. Claude Agent’s `get_usage` and OpenCode’s `experimental.usage.limits` send no chat prompt.

</details>

## Experimental DSH features with ACP

Check the [DSH plugin list](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/util/official-bundles/src/plugin-manager.ts) and your platform. Most features are under **Plugins** or **Plugins → More**. Tool access requires a mode that exposes the tool and an Agent with MCP support.

| Feature                                        | Conditions and limitations                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Office read-only preview                       | Supported desktop clients prefer native previews for DOCX, XLSX and PPTX. Web and fallback previews display XLS and XLSX directly. Word and PowerPoint files require conversion to PDF by the host. Previewing does not grant the Agent access to files.                                          |
| Voice input and read aloud                     | Local transcription is available. Cloud recognition uploads audio and read aloud uploads text. Charges may apply.                                                                                                                                                                                 |
| Persistent terminals                           | During takeover the Agent can still read. Hand back control to allow input and signals. Set `readUserTerminals: false` to block reads of terminals you created.                                                                                                                                   |
| Timeline, auto authorization review and titles | The current ACP model cannot perform scheduled reports, DSH Auto Review, automatic titles or auxiliary `/compact` calls. Automatic titles require a separate native model, transmit prompts and may incur charges. Failed reviews block tools. Reports can miss Agent tools and direct MCP calls. |
| Connectors, search and sharing                 | Disable each connector or server to stop its tools. Shared chats can search the current chat or events in a single chat readable by everyone. LiveShare guests cannot drive ACP directly, including in forks.                                                                                     |
| Session auto-resume and Ralph                  | Resume sends a new continuation message that may incur charges. Check delivery of the last request first. Ralph creates a new ACP child session and hands off work each turn.                                                                                                                     |
| Change requests, worktrees and hosts           | Linked repositories can show PRs or MRs. Enable execution hosts in the profile and start a new chat.                                                                                                                                                                                              |
| Custom indexes and badge skill                 | Install plugins under **Discover**. Creator can use `plugin_market`. The `dsh-badge` skill requires a mode that can load skills.                                                                                                                                                                  |
| Developer tools                                | A zero total can mean unknown usage. Redact sensitive information in Host `fetch` logs before sharing.                                                                                                                                                                                            |

## Troubleshooting and feedback

| Symptom                         | What to try                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New tasks fail after an upgrade | Check DSH and adapter versions. See [legacy profiles and migration](agent-compatibility.en.md#legacy-profiles-and-migration) for old presets or disabled profiles. Review the [storage format](storage-maintenance.md#english) before downgrading.                                                                                           |
| Launch or login fails           | Check the executable’s absolute path, credentials and environment on the DSH machine. Restore a moved working directory first.                                                                                                                                                                                                               |
| Usage or rate limit reached     | Check the failure message for a reset time. Confirm the active account and plan. If delivery is uncertain, check the outcome before resending.                                                                                                                                                                                               |
| The session disconnects         | Send a new message to attempt recovery or choose **Reconnect original session**. Resolve login, exclusive lock or missing session ID errors first. When the target matches but explicitly lacks restore support, the adapter can start an Agent session with up to four visible, confirmed exchanges, each text limited to 4,096 characters. |
| The model cannot be confirmed   | Only for a message confirmed unsent, choose **Reconnect and confirm model**, verify the model, then choose **Resend unsent message**. Confirmation itself sends no message. Resetting context prevents resending that input.                                                                                                                 |
| The outcome is unknown          | Choose **View delivery status** below the original message and check the outcome before retrying.                                                                                                                                                                                                                                            |

Open **More actions → Troubleshooting and feedback** in an established ACP chat. This requires read access to that chat. Search covers loaded records. Choose **Load earlier records** to extend the range.

Choose **Export safe summary → Download JSON**. Export the latest records by default or start from the beginning. Audit and activity revision lists each have a limit of 5,000 records, independent of filters and search. The file stays on your machine. Include versions and error IDs when reporting a problem. **Copy technical details** may contain commands or paths. A DSH session ZIP may also contain messages, arguments and attachments. Inspect and redact before sharing.
