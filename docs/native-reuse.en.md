# Using ACP sessions in DSH

[中文](native-reuse.md) · [Input and switching](#sessions-and-input) · [Tools and results](#tools-and-results) · [Usage](#account-and-usage) · [Experimental features](#experimental-dsh-features-with-acp) · [Troubleshooting](#troubleshooting-and-feedback)

DSH handles input, conversations and Host tools. The external Agent manages its model, context and built-in tools. **Check the Agent and workspace before sending.** The Agent and its model provider may receive your messages, attachments and referenced chats.

## Sessions and input

**Chat mode** limits DSH tools only. The external Agent may still read or edit files and run commands under its own permissions. Check the Agent menu before your first message. Switching from Standard mode to Chat mode keeps the options you chose for the same Agent and model. Switching models in an established ACP chat still requires a separate session.

In a multi-directory workspace, new sessions start in the main directory. Existing sessions can keep a different working directory, including a Git worktree. Two workspaces can share a path. Verify the workspace and destination before sharing history. Reauthorize if membership or the directory list changes.

| Goal                      | Steps                                                                                                                                                                                                                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Select a model and mode   | Choose the Agent in the DSH model menu. If a successful probe returns no named models, select the Agent’s current configuration. Use the Agent menu in the composer for modes, speed and other model-specific options. Check the confirmed values after connection.                                                |
| Find an Agent command     | Open the menu showing the current mode or **Session**. Select **Agent commands** and search by name, description or argument. The list is read-only. DSH may handle a command with the same name in the composer.                                                                                                  |
| Add instructions mid-turn | Enter queues a message by default. If **Send behavior while busy** is **Steer**, use Cmd/Ctrl+Enter to queue. Steering may interrupt a request if the Agent cannot accept input mid-turn.                                                                                                                          |
| Switch providers          | Changing Agents or returning to a native model defaults to **Start blank**. Choose **Hand off session** to edit the summary and review [history access](permission-policy.en.md#session-tools). CodeBuddy and OpenCode main chats can switch models in the same profile after identity, model and recovery checks. |
| Branch from history       | Select a completed reply, or use `/side` in an idle chat with the side chat extension. The Agent must support `session/fork` at a verifiable position. If the result is unknown, check the session list before creating another branch.                                                                            |
| Resume an imported chat   | Import DeepSeek chats under **Settings → General → Data management**. A native model can continue with the history. Choosing ACP opens an independent session and keeps the original chat and draft.                                                                                                               |

### What to bring to the new session

- **Start blank** is the default. It leaves your chat and unsent input in place and makes no summary request. The session starts in the workspace’s main directory, or the current local working directory for an ungrouped chat.
- **Hand off session** asks the current model to summarize completed turns. This may use quota. The original chat stays available. Unsent input stays out of the summary. Review the recipient, directory and document, add instructions and select **Send**. A handoff attempts to keep your worktree and pauses delivery if it cannot confirm the directory or tool execution host.
- **History access is opt-in.** The document and instructions are saved automatically. Select history access again if you reopen the draft. Removing text from the summary leaves the original history intact. [Check the sharing scope](permission-policy.en.md#session-tools)

If two windows edit the draft, copy any local edits you need before loading the saved version. If the other window already sent or discarded the handoff, copy your unsaved changes before closing this window. After a disconnect, check delivery status first. Discarding a draft clears its text and keeps both sessions.

**Removed Agent.** Once the window receives the change, sending pauses and the original chat and draft text stay in place. Adding an Agent with the same name does not reconnect it to the old chat. Choose an available model to start a new chat and copy any draft text you need. Choose a new model if a blank chat inherited a removed default. Save local attachments separately before reloading.

**Editing environment variables.** The editor lists saved names only. Leave the input blank to keep saved values, enter `KEY=value` to replace one, or `KEY=` to set an empty string. To delete a variable, select Remove next to its name and save. The Host still stores values in its configuration and supplies them to the launched process. Protect that file and its backups.

### Model and reasoning preferences

Choosing a model explicitly in a main chat can update the DSH global default and affect blank chats that inherit it. If a model needs a new conversation, cancelling restores the original selection and keeps the prior default. A newer preference saved in the meantime takes priority. Changing a member’s model affects only that member.

After switching models, check the Agent settings at the bottom left of the composer. Options such as speed and reasoning effort depend on the selected model. With a large Devin catalog, you can choose a model while the adapter checks settings in the background. The selected model gets priority.

For separate shortcuts, go to **Plugin details → Settings → Sessions and collaboration** and turn on **Expand common Agent settings beside the message box**. These options move back into the Agent menu when the composer narrows. The button shows a summary. Open the menu to check the other settings.

**Default reasoning effort** · After checking the connection, open **Edit → Default reasoning effort**. Choose an effort for this Agent, then add model-specific choices as needed. For example, choose Medium for the Agent and Low for one model. **Reset defaults** clears both when you save.

An explicit choice in the conversation takes priority. When switching to a named model, DSH tries its saved effort, then the Agent preference, then the value reported by the Agent. It skips unsupported levels. Models without a separate effort control are unaffected.

If the list is unavailable, enter the exact, case-sensitive IDs from the Agent. For direct configuration, set `defaultReasoningEffort` and `modelDefaultReasoningEfforts` under `dsh-acp-adapter.agents.<id>`. The latter maps model IDs to effort IDs.

### Skills, commands and references

Choose a skill from DSH’s slash menu and review the editable `/name` before sending. Availability depends on mode, permissions and execution host. In **Agent commands**, combine multiple search terms to narrow the list.

Drag a chat into the composer to insert a reference or onto the sidebar to open it. Check the recipient before referencing another workspace. If read access or sharing scope cannot be verified, remove the reference or adjust sharing before sending.

Changing Team mode also sets the default for future root sessions. The lead’s **Session panel** shows members, shared tasks and background jobs. Click a member to enter the chat or use the button at the end of the row to open it in the sidebar. **Select model → Subagents** controls [human input](permission-policy.en.md#team-scoped-rules-and-background-runs) and can interrupt running members you have permission to stop. An acknowledgment means the interrupt request was accepted.

<details>
<summary>How session bindings, forks and history are verified</summary>

- On first binding, only ordinary chats that always used the same ACP route and have no execution record can reuse history and instructions admitted by DSH. Mid-turn injection requires explicit support from the active connection. If cancellation is necessary, the adapter waits for outstanding results and approvals to settle.
- Forking requires a verified parent binding, an idle parent and a completed fork point. For earlier replies the adapter checks an Agent cursor, or compares Codex history through the selected message with the complete child replay, before sending the first input. Registration recovery reuses a known child ID. Even a first turn in progress can have history to inherit. Use an independent subtask to start an ACP task immediately.
- DSH branches at the end of the turn. If you add another message or a tool runs after the visible reply, stopping the turn can leave the Agent without a matching fork point. When viewing history after a restart, the adapter may be unable to check that point in advance. Continue in the original chat and branch after the next complete reply.
- Forking at an earlier Antigravity reply requires an ACP Server with load and fork support (stable 1.x from 1.5.28). The adapter reads the source on a temporary connection without host tools. Before the first send it verifies the full history through the selected turn and stops if the position is ambiguous. Check the model and mode shown in the new chat. It has its own tool connection.
- If verification expires before the first send, the host restarts, or the original chat is busy, wait for that chat to become idle. Select the same reply again in the same browser tab. If the outcome is unknown, follow the recovery prompt first.
- Member control depends on the live DSH session tree, permissions, binding and active instance. Independent forks and vendor-internal tasks do not automatically become managed members. The default under **Plugins → Subagent** applies to new members without a model. Specialized delegation tools keep their own presets.
- DSH owns history. For unloaded, unarchived JSONL chats with ACP bindings, the adapter can repair an incorrect empty-list marker after verifying history, related records and the cache. This leaves history intact and sends no input.
- The plugin database stores bindings, dispatch, audit and settlement. During a plugin reload in the same Host, `acpHostContinuity` retains work in progress and local results awaiting persistence. Confirmed remote results only need a local write. Hosts have separate memory queues. See [archiving and permanent deletion](storage-maintenance.md#english).

</details>

## Tools and results

When Codex allows a custom answer, select an option or type your own answer on the same card. To explain a choice, select **Choose and add a note** and submit. Then pick an option and enter a note. Skipping the note keeps your choice. Answer before the current turn ends.

| In the chat              | What to check                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reasoning and replies    | DSH can display only content the Agent reports. Reasoning translation sends expanded text to the selected translation service.                                                                                                                                                                                                                                                                 |
| Tool calls and terminals | DSH exposes tools through MCP. A program call can show up to 64 subcalls recorded by DSH. Large entries can shorten the list. Background jobs identify ACP terminals by program name. The command preview masks recognized sensitive arguments. Check the output for private content before sharing and wait for a final status.                                                               |
| Diffs and file summaries | A diff covers one call. Verified DSH writes and edits can show changed lines from the tool’s response. With **Coding Tools** enabled, DSH `workspace/changes` takes precedence for the turn. Otherwise the adapter can list up to 32 files confirmed as written or edited by DSH tools. Changes by Agent tools and some PTC creations may be missing. Check version control before committing. |
| Files and references     | Open files delivered through DSH’s `present` tool from their file cards. Resource references from the Agent identify a source and cannot be opened directly.                                                                                                                                                                                                                                   |
| Plans and tasks          | Plans are tracked by ID. A verified Codex session with plan storage can finish a turn with a plan alone. With **Replace Todo** on and an active Timeline tree, the tree appears above the composer and the plan stays in the conversation.                                                                                                                                                     |
| Approvals                | The Agent controls its own tools. DSH checks its tools, arguments and sandbox separately. A parent may display a member’s request. Execution and audit stay with that member. See [permissions](permission-policy.en.md).                                                                                                                                                                      |

<details>
<summary>Host tool execution boundaries</summary>

- The bridge uses the active `ToolStep` and `tools.execute`. Removing or replacing a tool cancels pending approvals for the old definition. PTC exposes only `run_code` directly. The Host still checks the underlying tools.
- DSH Bash declares `description` as required to the model. Execution accepts omission but rejects blank descriptions. Sandbox and approval rules still apply.
- The ACP file interface and the DSH tool bridge guard against overlapping writes to the same local file within one plugin instance. After a conflict, reread the entire file with the interface you will use to write and merge any changes. For a large file, read consecutive pages from line one using the same tool and file version. A preview or an edit tool’s internal read cannot clear a conflict. Switching interfaces also requires a full read because their versions differ. Remote hosts have separate records.
- If you prefer Agent-native reads but DSH still handles writes, edits or patches (including the optional `str_replace_editor`), the adapter keeps DSH `read` available when the current step permits it. After resuming or forking a chat, ask the Agent to reread existing files in full through DSH before editing them. A pending read or a response masked or replaced by Host policy cannot establish a file version for overwriting. If reading is unavailable, check the project permissions. The adapter never grants access automatically.
- On POSIX, DSH `write` and `apply_patch` (Add File) now request [`0644` for new text files](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/docs/upgrade-guide/v0.4.0-rc.2/new-text-file-permissions/guide.md). With `umask 022`, other users who can reach the directory can read them. Use `umask 077` on the writing host or a private directory for sensitive files. Over SSH, the remote helper’s mask applies. ACP `fs/write_text_file` creates private files (`0600`), preserves existing read, write and execute bits, and refuses read-only targets. Agent-native tools set their own permissions.
- When an Agent session resumes after DSH restarts, previous file versions are unavailable. Reread existing files in full before modifying them. Creating new files still works. In a fresh session, a direct first ACP write checks for changes during staging and refuses to replace final symlinks. Other processes, terminals and Agent tools that write directly to disk do not participate in this coordination.
- When multiple sessions edit one Git worktree, the DSH workspace summary can include another session’s files. Use separate worktrees for independent reviews. Switching worktrees requires a connection with fork support. Otherwise start a chat in the target worktree. The adapter waits for ongoing operations to settle and registers the new directory.
- Remote execution affects supported DSH tools. The Agent process, login and built-in tools stay where configured. If all operations need DSH auditing, also restrict built-in tools at the Agent.

</details>

## Account and usage

With account query and settings update access, select the quota bar or gauge, or expand the account section in plugin details to check your plan, limits, update time and resets. Connection checks do not fetch balances.

When Codex auto-review reports a usage limit, the chat shows it immediately. Expand repeated failures to inspect each review. The main request may have a different limit. Follow its final retry time if available. The adapter leaves stopping and retrying to you.

If a limit error appears while the bar still shows capacity, select **Refresh account information** in the panel. The bar reflects the last check. Your model, workspace or session may have a separate budget. A retry time alone cannot identify a quota window. If the outcome is unknown, check what ran before retrying to avoid repeating work.

The bar usually shows the shortest window for the current model. An exhausted personal seat takes priority, followed by the exhausted window with the latest known reset. Open the panel for all reported balances and reset times in your time zone. Full timestamps in chat errors include the host’s UTC offset.

**Reading your balance.** Check the timestamp on a previous result. A gauge icon alone means the remaining quota for the selected model is unknown. If the provider reports only a count, the panel shows that count. Organizations may share quota. Keep personal seat and account limits separate. Context usage and session costs cannot establish a subscription balance.

- **Devin and Codex**. With verified local file-based sign-in and a visible composer, usage refreshes every five minutes or at an earlier reset. Hidden pages pause updates and check only overdue data on return. A previous result for the same login can stay visible while updating, for up to ten minutes or until any window resets.
- **Claude Agent and Antigravity**. The adapter shows verified first-party CLI limits. For third-party services or API keys, check with the provider.
- **OpenCode**. Check Go limits for your local Console login in plugin details, or in the composer when using a Go model. For other models check the provider.
- **CodeBuddy and GitHub Copilot**. Eligible profiles link to a plan page or usage guide. For `cbc --acp`, explicitly select the CodeBuddy runtime. Check the browser’s signed-in account. Private deployments may use an organization-specific portal.

<details>
<summary>Account isolation and data sources</summary>

- Codex, Claude, Devin and Antigravity use the configured launcher for account checks. Use a local command name or absolute path and forward the query arguments, such as `cli app-server` for Codex. On Windows, omitting the suffix prioritizes `.exe`. Account checks accept only verified Codex and Claude npm `.cmd` launchers. Set `CODEX_PATH` on Windows to an absolute path without spaces or shell metacharacters.
- Custom launchers default to manual refresh. If only a legacy profile ID identifies the launcher, verify the command and select **Check account information**. For an explicitly configured Codex or Devin runtime that always uses one login, you can select **Allow automatic quota refresh** in the Agent editor. Editing the command, arguments or environment clears this choice. Leave it off for scripts that can switch accounts and refresh manually after switching.
- Devin and Codex reuse usage data only for the same profile configuration and login. Login or permission changes invalidate the preview.
- Devin verifies sign-in with `auth status` and the local `devin/credentials.toml`. It shows usage from `https://server.codeium.com` only when the user, team and plan match. On-demand balances are in USD. For custom logins or failed checks, see [Devin usage](https://app.devin.ai/settings/usage).
- Codex takes the plan from the ChatGPT quota response and can fall back to the current account response on failure. Claude Agent’s `get_usage` and OpenCode’s `experimental.usage.limits` send no chat prompt.

</details>

## Experimental DSH features with ACP

Find most features under **Plugins** or **Plugins → More**. Availability varies by platform. See the [DSH plugin list](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/util/official-bundles/src/plugin-manager.ts). Tool access requires a mode that exposes the tool and an Agent with MCP support.

| Feature                                       | Conditions and limitations                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Office read-only preview                      | Supported desktop clients prefer native previews for DOCX, XLSX and PPTX. Web and fallback previews display XLS and XLSX directly. Word and PowerPoint files require conversion to PDF by the host. Previewing does not grant the Agent access to files.                                                                                                                                                      |
| Voice input and read aloud                    | Local transcription is available. Cloud recognition uploads audio and read aloud uploads text. Charges may apply.                                                                                                                                                                                                                                                                                             |
| Persistent terminals                          | During takeover the Agent can still read. Hand back control to allow input and signals. Set `readUserTerminals: false` to block reads of terminals you created.                                                                                                                                                                                                                                               |
| Titles, timeline, translation and Auto review | In DSH auxiliary model settings, check each task’s provider and costs. Automatic routing for the first three prefers account Flash, then API Flash, then the primary model. Auto review defaults to the primary model. ACP rejects auxiliary requests, including auxiliary `/compact` calls. Choose a native task model. A failed review blocks execution. Reports may omit Agent tools and direct MCP calls. |
| Connectors, search and sharing                | Disable each connector or server to stop its tools. Shared chats can search the current chat or events in a single chat readable by everyone. LiveShare guests cannot drive ACP directly, including in forks.                                                                                                                                                                                                 |
| Session auto-resume                           | Check the last delivery first. Resuming sends another message and may incur charges.                                                                                                                                                                                                                                                                                                                          |
| Change requests, worktrees and hosts          | Linked repositories can show PRs or MRs. Enable execution hosts in the profile and start a new chat.                                                                                                                                                                                                                                                                                                          |
| Custom indexes and badge skill                | Install plugins under **Discover**. Creator can use `plugin_market`. The `dsh-badge` skill requires a mode that can load skills.                                                                                                                                                                                                                                                                              |
| Developer tools                               | A zero total can mean unknown usage. Redact sensitive information in Host `fetch` logs before sharing.                                                                                                                                                                                                                                                                                                        |

## Find past messages

Use DSH sidebar search to find indexed prompts, replies and reasoning. Select a result to reopen the conversation. Tools run by the Agent itself may be absent from DSH tool search. Expand the tool steps for the relevant turn in the original conversation. You can also check diagnostics for permissions, file operations and terminal activity.

## Troubleshooting and feedback

If an older adapter fails to start with `volatile is not a function`, another plugin may have installed an older Schemastery in the same profile. [Update the adapter](../README.en.md#install-and-update) to a version matching DSH and restart DSH. The adapter bundles its settings validator, so you can leave the other plugins’ dependencies in place.

If you leave a new chat before sending the first message, it may disappear from the sidebar. Select **New Session** in the same workspace and check for your draft.

If you see `user rejected MCP tool call`, check **Troubleshooting and feedback → Permissions** and your Agent’s approval mode. Both a declined request and a failed approval response can produce this message. If you saw no prompt, include the Agent, CLI and plugin versions and whether you were in the main chat or a subagent session when reporting the problem.

If output stalls, refresh the ACP diagnostics panel in the chat to see whether it is waiting for an Agent, a tool or a person. Cancelling a permission request only dismisses that request. Use Stop to end the turn. If Antigravity asks for verification, complete it in Antigravity. If authentication failed after dispatch, check the workspace and task history before sending again.

| Symptom                         | What to try                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New tasks fail after an upgrade | Check DSH and adapter versions. See [legacy profiles and migration](agent-compatibility.en.md#legacy-profiles-and-migration) for old presets or disabled profiles. Review the [storage format](storage-maintenance.md#english) before downgrading.                                                                                           |
| Launch or login fails           | Check the executable’s absolute path, credentials and environment on the DSH machine. Restore a moved working directory first.                                                                                                                                                                                                               |
| Usage or rate limit reached     | Check the failure message for a reset time. Confirm the active account and plan. If delivery is uncertain, check the outcome before resending.                                                                                                                                                                                               |
| The session disconnects         | Send a new message to attempt recovery or choose **Reconnect original session**. Resolve login, exclusive lock or missing session ID errors first. When the target matches but explicitly lacks restore support, the adapter can start an Agent session with up to four visible, confirmed exchanges, each text limited to 4,096 characters. |
| An IM session disconnects       | Send a new message in the original chat and thread. The adapter checks its source, thread and delivery receipt. A different thread cannot resume the interrupted task. A request with an unknown outcome is never resent automatically.                                                                                                      |
| The model cannot be confirmed   | Only for a message confirmed unsent, choose **Reconnect and confirm model**, verify the model, then choose **Resend unsent message**. Confirmation itself sends no message. Resetting context prevents resending that input.                                                                                                                 |
| The outcome is unknown          | Choose **View delivery status** below the original message. Check the files and outcome. If results remain unconfirmed after a Host crash, choose **Reconnect original session** before sending a new message. Reconnecting does not resend the previous request.                                                                            |

Open **More actions → Troubleshooting and feedback** in an established ACP chat. This requires read access to that chat. Separate keywords with spaces to match categories, summaries and recorded causes together. Search covers loaded records and excludes raw technical details. Choose **Load earlier records** to extend the range, or **Load more** for technical records.

Choose **Export safe summary → Download JSON**. Export the latest records by default or start from the beginning. Audit and activity revision lists each have a limit of 5,000 records, independent of filters and search. The file stays on your machine. Include versions and error IDs when reporting a problem. **Copy technical details** may contain commands or paths. A DSH session ZIP may also contain messages, arguments and attachments. Inspect and redact before sharing.
