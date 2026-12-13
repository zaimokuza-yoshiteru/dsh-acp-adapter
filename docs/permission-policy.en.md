# Permissions in an ACP session

[简体中文](permission-policy.md)

The Agent decides when to request permission for its own tools and MCP calls. DSH executes tools exposed by the session and checks each call against its current tool definitions and execution rules. [Integrate your own policy plugin](policy-plugins.en.md).

## Agent modes and DSH tool permissions in a conversation

When you select an ACP model, the composer shows the Agent’s modes and settings. Before sending the first message, you can preselect options found during the connection check. Some idle sessions let you choose the next mode from the last reported options while disconnected. Reconnect to change other settings. Controls are read-only during a turn or if you only have viewing rights.

The DSH preset picker stays hidden even when the Agent offers no modes. Entering `/permission` alone points you to the Agent menu. Switching back to a native model restores the DSH permission control for that chat.

When you explicitly select a model in a main session, DSH saves that choice for the session and tries to update the global default in the background. If successful, other blank sessions that inherit the default may follow. Changing a member’s model affects only that member.

| Action                                      | Scope                                                                                                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Choose an advertised mode in the Agent menu | The Agent decides which of its own tools can run and when to request ACP permission.                                                                                            |
| Change the DSH permission preset            | Changes this conversation’s sandbox and approval policy for DSH tools. Authorized users can explicitly run the DSH command `/permission <preset>`. The Agent mode is preserved. |
| Allow one ACP request                       | Replies to that request. A subsequent DSH tool call through the bridge still passes the DSH tool directory, sandbox and execution checks.                                       |

The DSH native approval service defaults to `ask`. The `never` policy rejects requests for native approval immediately. The `danger-full-access` preset pairs a permissive sandbox with `never`. Operations that need no approval remain subject to that sandbox. Selecting an ACP model preserves the current DSH permission preset and the default for future chats. The external Agent supplies its own initial mode and ACP permission choices.

## Team-scoped rules and background runs

In the lead chat, open **Select model → Subagents → When human input is needed**. This setting affects subsequent requests from ACP leads and members managed by the adapter in this team. You can set it before creating the first member. Choose **Global** to restore the default from **Plugin details → Sessions and collaboration → Delegation and teams**.

- **Lead only** is the initial default. Only the lead can ask you. Members work in the background.
- **Lead and members** lets members wait for human input. Review pending requests in the lead chat or open the member chat.
- **Background** runs the lead and all members in the background. They decline or cancel steps requiring a person, report the reason and can continue other authorized work.

When a chat inherits **Team background mode** from the global settings, ACP members run in the background. ACP leads do so only when Agent Teams is on. With Agent Teams off, the menu shows **Global · Lead only** and the lead can still ask. To include that lead, choose **Background** in the individual chat.

If background mode alone prevented an ACP member from asking, verify that the action did not run, then select **Lead and members** and retry. With native approval enabled, DSH sets `never` on newly delegated local child sessions. Changing the team setting leaves this policy in place. Tool calls requiring native DSH approval will still be declined. A vendor’s internal subagents follow that Agent’s own delegation rules.

Independent reviews can still call a model and consume review tokens. In a background session, a step that reaches the generic DSH human approval service ends there.

## Session tools

Open **Plugin details → Sessions and collaboration → Session tools** to manage two independent, plugin-wide switches. Both are on by default.

- **Allow models to start Agent chats** lets a model use `create_agent_session` during a workspace owner’s request in a main chat. It can start an independent chat with a configured Agent and one of its listed models. The new chat starts without the original history. An optional first task may incur model charges. Subagents and guests cannot use this tool to start chats.
- With **Allow handoff recipients to read the original chat** on, new handoff drafts have the history checkbox selected by default. **To send only the summary and your instructions, clear the checkbox before sending.** After you send the handoff, the authorized recipient can use `read_handoff_history` to search earlier user and assistant messages from completed turns by keyword or speaker. Each read checks the grant, workspace, directories and sharing scope. Turning the switch off also blocks further reads through this tool by earlier recipients. Already delivered content stays in the chat.

With both switches off, you can still start chats manually or hand off a summary. Automatic delivery of a first task or handoff requires local DSH tool execution in both chats. For remote hosts or legacy SSH settings, verify the destination host and send manually. Copying a handoff grants no history access.

## Local files and DSH tools

Local file routing changes the DSH MCP directory. Native Agent operations use the Agent’s permissions. DSH tool middleware observes calls made through DSH. Projects requiring DSH auditing or snapshots for all file operations should retain the corresponding DSH tools and configure the required restrictions on the Agent. Enabling routing leaves native permission files untouched.

## OpenCode project tool permissions

On Windows, you can use the `@opencode/cli` npm package. When the command is `opencode.cmd` and the argument is `acp`, the adapter recognizes the npm launcher and starts the package’s declared `bin/opencode.exe` directly. You can also enter the full path to that executable in the command field.

Edit the local OpenCode profile in the plugin settings and open **OpenCode project tool permissions**. Choose the project directory in the Host file picker or enter its absolute path, then enter the exact DSH MCP tool name, such as `todo_write`. Remove that row and save to revoke the grant. When project tool permissions are configured for a direct `opencode acp` launch, the adapter first checks the local CLI’s permission behavior in isolation. The check uses private temporary configuration and a disposable session to issue synthetic permission requests without calling a model. The working process verifies that it runs the measured OpenCode distribution before generating an exact Build rule for this connection. With a restricted local Build on 2.3.2, writing the to-do list required one confirmation before the grant and none after. Version 2.4.5 supports resuming and uses native approval for tools. Existing user, project and agent Ask or Deny rules take precedence. DSH still checks the arguments and execution. Build already permits many MCP actions by default. If a deployment removes Build’s default allow and no other rule matches, OpenCode asks. A project grant can remove that prompt for the selected tool.

DSH 0.3 can select an execution host for each call. File tools that accept an explicit host or resolve one dynamically stay on DSH MCP. They are ineligible for local file routing and name-based project grants. Host selection retains its own approval rules. Host-independent tools such as `todo_write` remain eligible for project grants.

DSH stores the choices in the Agent profile and loads them through a process-private OpenCode configuration. The adapter leaves existing OpenCode files intact. On Windows, the generated files inherit access permissions from the account’s temporary directory. Use a per-user temporary directory for project grants. SSH sessions, other directories, other modes and CLIs that fail the permission checks use native approval. The project grant also requires compatible inline configuration and a verifiable connection, server and tool.

## Antigravity project command grants

The adapter has no “remember this command for this project” option for Antigravity. Keep the Agent’s ask rules for steps requiring a person. The absence of a prompt alone cannot tell you whether the Agent used AI review.

Shell commands and MCP tools have separate grants. Local tests with official agy 1.5.25 covered two cases.

- ACP Default asked about the **shell command** `npm test` despite a Global Allow. Auto completed it without an ACP permission request. A Project rule for this command remains unverified.
- After saving a Project rule for the **DSH tool** `todo_write` in the CLI, DSH still asked once in a new session and once after reconnect. This test used DSH 0.2.3-alpha.3 and adapter 0.2.3-alpha.3.3.

The launches specified the Project ID. ACP did not report which rule matched. These tests did not cover enterprise accounts or measure the Agent’s internal review tokens. [ACP tool permissions](https://agentclientprotocol.com/protocol/v1/tool-calls)

## Human confirmation in CodeBuddy

In a test with CodeBuddy 2.185.0, native `auto` performed a write covered by `permissions.ask` without sending DSH a request. Use a verified `default` configuration when the workflow requires a person. When the Agent sends a request, the adapter preserves its choices.

## AI approval

1. In **Plugin details → Approvals → AI approval**, choose a reviewer profile and model, then enable review. It is off by default and supports eligible local Devin and OpenCode sessions on macOS and Linux. Windows and SSH retain their usual approval paths.
2. A separate process with no tools assesses the operation’s effects and the user’s authorization. The provider receives the redacted task and operation, which may include paths or edits. Review uses the profile’s current account and can consume review tokens.
3. On first enablement, an authorized operation below high risk is allowed once. A high-risk action or one that explicitly conflicts with the task is declined once. Turn on **Ask me before AI declines an action** to decide these requests yourself. The configuration values are `highRiskAction: deny` and `highRiskAction: ask`, respectively. An older configuration with only `aiApproval: true` retains manual review.
4. A shield on the composer shows review is available. A clock shows a review in progress. With audit access, select the badge to inspect the action, model judgment and final decision source for each request. A refusal and any suggested alternative also appear in the chat. Parameters and explanations are redacted. Missing information in older records is marked unavailable, while existing backups retain their original contents.

A missing model, changed profile identity, ambiguous one-time option, unclear authorization or timeout follows the conversation’s human or background policy. Worker verification and inference have separate time budgets of 15 seconds each for Devin and 20 each for OpenCode. Stopping the turn or losing the connection invalidates a pending answer. The adapter can include the refusal reason in the next independently submitted prompt on the same connection. OpenCode can continue in the same chat after a refusal.

### Devin

Review covers DSH tools whose origin the bridge has verified. DSH checks each tool again at execution. Devin’s own tools retain their native approval path. A Devin reviewer needs the CLI’s tool-free summarizer role and verified model, extension and MCP isolation. Organization-enforced extensions, a reviewer tool call or unverifiable isolation return the request to the human or background policy. Older configurations default to `swe-2-high`. If it is unavailable, choose another model in plugin details.

### OpenCode

A local `opencode acp` main session can review built-in file, search and terminal requests with verifiable origins. Version 2.3.2 was tested. The business connection verifies origins at startup. Existing connections without that evidence wait until reconnection. The reviewer checks the text endpoint, provider, configuration, plugins and MCP inventory, and replies only after isolation and audit succeed. DSH bridge tools, internal child sessions, interactive questions and ambiguous requests retain their normal handling. OpenCode’s Ask omits the rule that triggered it. Leave AI approval off when your organization requires a person to answer every Ask.
