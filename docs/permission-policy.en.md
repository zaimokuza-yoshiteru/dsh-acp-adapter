# Permissions in an ACP session

[中文](permission-policy.md) · [Teams](#team-scoped-rules-and-background-runs) · [Handoffs](#session-tools) · [Project grants](#opencode-project-tool-permissions) · [AI approval](#ai-approval) · [Organization policies](policy-plugins.en.md)

**Need a person to answer every request?** Turn off AI approval in the adapter and check the Agent’s own ask rules and DSH approval settings. The Agent decides when to ask. A built-in tool that runs directly sends no approval request to DSH.

The adapter's approval card lists one-time choices before ongoing ones. Check the scope beside blank or duplicate options. A standing grant can affect future calls. Check the confirmation button and the Agent's wording before submitting. A pending request is cancelled if the operation changes or finishes. Verify any new request before answering.

Check the target and arguments for file reads, searches and commands. If the tool identity cannot be verified, open **Request details** to see the original request. Allowing one read once grants no access to the next file.

For a verified DSH `apply_patch` request, the card lists file operations and both paths of a move. Open **Request details** to read the full patch before deciding. If the file list cannot be verified, inspect the original request. Conflicting tool identities or an incomplete DSH patch require human review. An automatic allow cannot approve them.

When an Agent requests wider sandbox access for a patch through `session/request_permission`, check the requested level, the affected files and the Agent’s reason. These requests require human confirmation. Deny rules still apply. If the access fields or file list cannot be verified, the card keeps the original request.

## Agent modes and DSH tool permissions in a conversation

After selecting an ACP model, you can preselect settings from the connection check. Some idle sessions let you choose the next mode while disconnected. Reconnect to change other settings. Controls are read-only during a turn or with view-only access.

DSH hides its permission preset picker for ACP models. Entering `/permission` alone points to the Agent menu. Switching back to a native model restores the picker.

| Action                                      | Scope                                                                                                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Choose an advertised mode in the Agent menu | The Agent decides which of its own tools can run and when to request ACP permission.                                                                                            |
| Change the DSH permission preset            | Changes this conversation’s sandbox and approval policy for DSH tools. Authorized users can explicitly run the DSH command `/permission <preset>`. The Agent mode is preserved. |
| Allow one ACP request                       | Replies to that request. A subsequent DSH tool call through the bridge still passes the DSH tool directory, sandbox and execution checks.                                       |

DSH defaults to `ask`. The `never` policy immediately rejects requests requiring native approval. The `danger-full-access` preset combines a permissive sandbox with `never`. Operations requiring no approval may still run. Choosing ACP preserves the DSH permission preset.

**Why am I still asked in an automatic mode?** Devin Smart, Codex Auto review and Antigravity Auto each assess risk. The Agent may ask you to confirm, and DSH checks access before running a tool. Check the source and action on the approval card. The adapter’s AI approval is a separate setting.

The adapter marks verified DSH queries for member lists, team task lists and task details as read-only. Agents may use these hints to reduce prompts. Queries can still reveal project data. Keep explicit permission rules for operations you want to confirm each time.

**The request changed or disappeared. Should I approve it?** Decline a stale prompt and verify the current operation. When a cancellation or change coincides with your response, the Agent may still receive the earlier decision. If you already responded, check the result in the session and workspace before trying again.

## Team-scoped rules and background runs

In the lead chat, open **Select model → Subagents → When human input is needed**. This setting affects subsequent requests from ACP leads and members managed by the adapter in this team. You can set it before creating the first member. Choose **Global** to restore the default from **Plugin details → Settings → Sessions and collaboration → Delegation and teams**.

- **Lead only** is the initial default. Only the lead can ask you. Members work in the background.
- **Lead and members** lets members wait for human input. Review pending requests in the lead chat or open the member chat.
- **Background** runs the lead and all members in the background. They decline or cancel steps requiring a person, report the reason and can continue other authorized work.

With the global **Team background mode**, members run in the background. The lead also runs in the background if Agent Teams is on. Otherwise the lead can ask. To put both in the background, choose **Background** in this chat.

**When a member’s request is declined**, check that the operation did not run. If background mode blocked the question, select **Lead and members** and retry. DSH approval rules still apply independently. With the native approval service enabled, newly delegated local sessions default to `never`. Tools needing native DSH approval will still be declined. Internal subagents follow the vendor’s rules.

Independent reviews can incur review costs even for background tasks.

## Session tools

Open **Plugin details → Settings → Sessions and collaboration → Session tools** to manage two independent, plugin-wide switches. Both are on by default.

- **Allow models to start Agent chats** lets a model use `create_agent_session` during a workspace owner’s request in a main chat. It can start an independent chat with a configured Agent and one of its listed models. The new chat starts without the original history. An optional first task may incur model charges. Subagents and guests cannot use this tool to start chats.
- **By default, you share only the summary you review and your instructions.** Turning on **Offer the option to share chat history at handoff** makes a checkbox available. Select it in the sending window to share history. Select it again after editing or reopening a draft, or if delivery was refused. The recipient may find details you removed from the summary in the original chat. After you send the handoff, the authorized recipient can use `read_handoff_history` to search earlier user and assistant messages from completed turns by keyword or speaker. Each read checks the receiving session, provider and model, grant, workspace, tool execution host, directories and sharing scope. Switching to another model stops further lookups. Turning the switch off also blocks further reads through this tool by earlier recipients. Already delivered content stays in the chat.

Handoff consent controls only `read_handoff_history`. You can use sidebar search yourself. If you separately enable the DSH session search tools and approve a search, the new session may find the original conversation in the same working directory. To share just the summary, also review those tool permissions.

With both switches off, you can still start chats manually or hand off a summary. Automatic delivery of a first task or handoff requires both chats to allow and select the local machine for DSH tools. For remote hosts or legacy SSH settings, verify the destination host and send manually. Copying a handoff grants no history access.

## Local files and DSH tools

Local file routing changes the DSH MCP directory. Native Agent operations use the Agent’s permissions. DSH tool middleware observes calls made through DSH. Projects requiring DSH auditing or snapshots for all file operations should retain the corresponding DSH tools and configure the required restrictions on the Agent. Enabling routing leaves native permission files untouched.

## OpenCode project tool permissions

On Windows with `@opencode/cli`, specify the npm launcher `opencode.cmd` and argument `acp`, or the full path to `bin/opencode.exe`.

1. Edit the local OpenCode profile in plugin details and open **OpenCode project tool permissions**.
2. Select the absolute local project directory, enter an exact DSH MCP tool name such as `todo_write` and save. The grant applies only to this directory and tool. Remove the row and save to revoke it.
3. Use a direct `opencode acp` launch in Build mode. The adapter checks CLI behavior with private temporary settings and synthetic permission requests without calling a model. The running process verifies the same distribution before generating a rule for this connection.

Existing Ask and Deny rules take precedence. Build may already allow some actions. A project grant saves a prompt only when the tool would otherwise ask and no other rule matches. DSH still checks arguments and execution rights.

When you select a file operation for Agent-native execution in the same project, the corresponding DSH tool cannot use a project grant to skip approval. Normal permission checks still apply if DSH keeps the tool for rereading files or sandboxed operations.

File tools that accept an explicit host or resolve one dynamically stay on DSH. They are ineligible for name-based grants and local file routing. Host selection has its own approval rules. Removing the local machine from a session’s allowed hosts invalidates existing project tool grants on that connection.

DSH stores grants in the Agent profile. OpenCode reads them through process-private configuration, leaving existing files intact. Use a per-user temporary directory on Windows. Project grants exclude SSH, other directories or modes, incompatible inline settings and unverifiable CLIs, connections, services or tools.

## Antigravity project command grants

Auto evaluates tool calls in Antigravity. When Antigravity escalates a request for human review, the adapter keeps it manual even if an external policy suggests approval. External policies can still deny it. If no one is available to confirm, the operation does not run.

Shell commands and MCP tools have separate grants. ACP may still prompt on a new or reconnected session after a CLI Global Allow or Project rule. The adapter has no option to remember a command for a project. Keep the Agent’s ask rules when a person must confirm.

## Human confirmation in CodeBuddy

CodeBuddy `auto` can write files without sending DSH a request, even with `permissions.ask` configured. If human approval is required, verify `default` mode and the actual rules in an isolated project first.

## AI approval

DSH’s **Auto review** task and this plugin’s **AI approval** have separate settings. Changing DSH’s auxiliary model does not enable the plugin’s reviewer or change its selected model. If DSH routes an auxiliary review to the active ACP provider, the call is blocked. Select a native model for that task or review manually.

DSH Auto reviews a whole response, including operations inside `run_code`. A denial stops the batch. DSH may ask you once if the review service fails. If DSH cannot link an external request to the current reply, the tool did not run. The reviewer never received the request, so changing review models cannot restore the missing record. Check the original session before resubmitting.

For delegated tasks the plugin checks the parent’s user goal, the assignment and the confirmed activation. The assignment alone cannot authorize an action while the program is pending, after the user changes the task, when ownership is unclear or when access has been revoked.

1. In **Plugin details → Settings → Approvals → AI approval**, select a source and model, then enable review. It is off by default. You can use the same Agent and model, another model, another Agent or a DSH text model. Long lists support search by source, name or model ID.
2. Each review runs in a separate session or a single text request. The reviewer cannot take over the working session or run tools. The provider receives the redacted task and operation, which may include paths or edits. Review uses the current account and may consume quota.
3. On first enablement, an authorized operation below high risk is allowed once. A high-risk action or one that explicitly conflicts with the task is declined once. Turn on **Ask me before AI declines an action** to decide these requests yourself. The configuration values are `highRiskAction: deny` and `highRiskAction: ask`, respectively. An older configuration with only `aiApproval: true` retains manual review.
4. A shield on the composer shows review is available. A clock shows a review in progress. With audit access, select the badge to inspect the action, model judgment and final decision source for each request. A refusal and any suggested alternative also appear in the chat. Parameters and explanations are redacted. Missing information in older records is marked unavailable, while existing backups retain their original contents.

Missing models, identity changes, ambiguous single-use options, unclear authority and timeouts follow the chat’s human or background policy. Stopping a turn or disconnecting invalidates a pending answer. A refusal reason can reach the same connection in the next independently submitted message.

Codex checks the available provider settings, login type and workspace before sharing evidence and again before accepting a decision. If the review model reports a usage limit, the approval card points you to the review account. This applies to the review only. Check the working Agent’s usage separately in Plan and usage.

### Choosing a review model

Configure a text model in DSH or add a local Agent and select **Re-check**. Only advertised models appear. Each request checks the selected model and its isolation again. A failed check never switches to another model.

| Source             | Requirements                                                                                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DSH                | Choose an active text model. Each call receives a single message without the working session ID, history or tools.                                                                       |
| Devin and OpenCode | Use local CLI installations. Devin needs its tool-free summarizer role. OpenCode needs a verifiable text endpoint, provider and extension configuration.                                 |
| Claude Agent       | Install `claude-agent-acp` directly. Review uses a separate session in the bundled CLI. Dynamic credential helpers, mandatory hooks and unverified model substitutions block review.     |
| Codex              | Install `codex-acp` directly. Verification starts at 2.17.0. The bundled App Server must confirm isolation and pass the hook check.                                                      |
| CodeBuddy          | Use the official npm installation of 2.191.3 or 2.191.6 with a configured personal API key. The isolated environment excludes browser login, enterprise configuration and custom models. |
| Antigravity        | The CLI can retain tools and hooks. Choose the equivalent DSH model if configured.                                                                                                       |

### Which sessions can request a review

Eligible local Devin and OpenCode sessions on macOS and Linux can request a review. To include Claude Agent, first select a review model, then turn on **Also review Claude Agent requests**. Windows and SSH keep their usual approval paths. Selecting an Agent as a reviewer leaves its own tool permissions unchanged.

- **Claude Agent**. Direct installations of `claude-agent-acp` 0.117.1 and 0.119.2 qualify for some file reads and foreground Bash commands. Tool updates, arguments and one-time choices must agree. Explicit Ask rules, writes, web fetches, subtasks and ambiguous requests stay manual. Enable this again after switching review models. For file configuration, set `includeClaude: true` inside `reviewSelection`.
- **Codex, CodeBuddy and Antigravity**. Some ordinary requests are indistinguishable from explicit confirmation rules. Existing session policies handle these requests.
- When using Claude Agent or Codex as the reviewer, re-check and reselect the model after changing its local `settings.json` or `config.toml`. Changes to the model or service during a review return the request to manual handling.
- When Codex uses a ChatGPT login, the adapter checks the account, selected workspace and service policies during review. If verification fails, confirm the login and workspace in Codex and decide the pending request manually.

### Devin

Review covers DSH tools verified by the bridge. DSH checks each tool again at execution. Devin’s own tools use native approval.

### OpenCode

Local `opencode acp` main sessions support review of verified built-in file, search and terminal requests. The connection verifies tool origins at startup. The adapter verifies the origin again before and after review and replies only after the audit succeeds. DSH bridge tools, internal child sessions, questions and ambiguous requests keep their normal handling. **OpenCode Ask omits which rule triggered it. Keep AI approval off if a person must answer every Ask.**
