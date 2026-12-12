# DSH-ACP-ADAPTER

[中文](README.md)

Use ACP Agents in DSH with native sessions, tool approvals, and team collaboration.

## Install

Check the DSH version in **About**, then paste the matching package below into **Plugins → Add plugin** and enable it. If you omit the version, npm uses `latest`.

**[DSH 0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4)** · [Plugin release](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.3-alpha.4.5)

```text
@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.5
```

**[DSH 0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)** · [macOS (Apple silicon)](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.5-mac-arm64.dmg) · [Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.5-win-x64.exe) · [Plugin release](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.5.7)

```text
@zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7
```

<details>
<summary>CLI and other installation options</summary>

These examples use Alpha.4. For RC.5, substitute the versions listed above.

On **Desktop**, install the CLI from **Manage dsh command…** in the app menu. Quit the app, run the command in a new terminal, then reopen it.

```bash
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.5 --save-exact
```

For **Web**, install pnpm and Node.js. Alpha.4 requires Node.js 24.22.3–24.x or ≥26.13.1. RC.5 requires ≥24.9.0.

```bash
npx @deepseek-ai/dsh@0.2.3-alpha.4 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.5 --save-exact
```

**Add plugin** also accepts a release’s `.tgz` asset URL or a tagged Git URL. Git installs build locally.

</details>

## Connect an Agent

1. Install the Agent CLI on the computer running DSH and sign in if required.
2. Open **Plugins → ACP adapter**. Choose an Agent from the [official catalog](https://agentclientprotocol.com/registry) or enter its command manually, then save. Saving starts a connection check. If it fails, resolve the issue shown and select **Re-check**.
3. Start a chat and choose the Agent and model in the model menu. If the Agent lists no models, select its current configuration.

Use these launch and sign-in commands for the six verified Agent routes.

| Agent                                                      | ACP command        | Authentication                |
| ---------------------------------------------------------- | ------------------ | ----------------------------- |
| Devin                                                      | `devin acp`        | `devin auth login`            |
| CodeBuddy CLI (WorkBuddy Code CLI)                         | `codebuddy --acp`  | `codebuddy`                   |
| OpenCode                                                   | `opencode acp`     | Configure your model provider |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy acp --login`             |
| Claude                                                     | `claude-agent-acp` | `claude`                      |
| Codex                                                      | `codex-acp`        | `codex login`                 |

WorkBuddy Code CLI shares the CodeBuddy CLI entry. Tencent provides separate entry points for the WorkBuddy desktop runtime and cloud task API. [Tencent ACP documentation](https://www.codebuddy.cn/docs/cli/acp)

Existing Qwen profiles retain their compatibility in this alpha. Qwen appears in the unverified catalog.

Select the gauge beside the model picker for account details or the Agent’s official usage guide.

## Choose a mode

Select an ACP Agent from the model menu in Standard, Creator, PTC or Minimal mode. Choose **Creator** to build plugins through conversation. In an ACP conversation, the composer’s Agent menu shows the permission or work modes that the Agent offers.

With a native DSH model, choose a DSH tool preset from the composer’s permissions menu. In an ACP conversation, `/permission` points to the Agent menu. Authorized users can explicitly run `/permission <preset>` to change that conversation’s sandbox and approval policy for DSH tools. [Mode and permission scopes](docs/permission-policy.en.md#agent-modes-and-dsh-tool-permissions-in-a-conversation)

In CodeBuddy and OpenCode, you can switch models within the same Agent and keep chatting. Switching Agents or moving between ACP and a native DSH model starts a new chat by default. To continue the task, choose **Hand off session**, review the summary and send it. You can also grant access to earlier messages.

### Background members and team approvals

By default, the lead can ask you for approval. ACP members work in the background under their own permission rules. When an operation requires a person, the member declines or cancels it, reports the reason and can continue authorized work.

Open **ACP member settings** in the lead chat to run the whole team in the background or let members ask you for approval. Set the global default in **Plugin details → Delegation and teams**. [Member modes and permission rules](docs/permission-policy.en.md)

## Working in a session

- **Agent commands.** Open **Agent settings → Agent commands** to search the commands and argument hints advertised by this connection. The directory is read-only. DSH can handle a command with the same name in the composer.
- **Codex plans.** A plan-only reply can finish. Reopen individual plans in the chat and answer the native approval when the Agent asks to implement one.
- **Queue and stop.** Press Enter during a turn to queue the next message. Select **Stop** to cancel the current turn.
- **Approvals.** Select the composer’s approval badge to see commands, file operations and approval decisions. Eligible Devin and OpenCode sessions can use AI approval when enabled in plugin details. [Supported configurations and setup](docs/permission-policy.en.md#ai-approval)
- **Team tasks.** Turn on **Agent Teams** in the session to share tasks. View member progress and pending approvals in the lead chat.

<details>
<summary>View real session examples from an earlier DSH version</summary>

![An Agent working in the native DSH session UI](assets/readme/acp-session.en.png)

![Native DSH approval card](assets/readme/acp-permission.en.png)

![Read-only subagent details](assets/readme/acp-subagent.en.png)

![ACP Diagnostics records](assets/readme/acp-diagnostics.en.png)

</details>

## DSH experimental features with ACP

Applies to DSH `0.2.3-alpha.4`. Tool-based features require the current mode to expose the tool and the Agent to support it. [Official experimental plugin list](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/packages/util/official-bundles/src/plugin-manager.ts)

<details>
<summary>Show experimental feature support</summary>

| DSH feature                                         | ACP support                          | Scope                                                                                                                                                                                                                                                         |
| --------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Voice input                                         | Supported                            | Transcription fills the draft. Select local recognition to keep audio on-device. DeepSeek cloud recognition uploads and bills the audio.                                                                                                                      |
| Read aloud                                          | Supported                            | Play a completed ACP reply. DeepSeek cloud speech bills the characters submitted for playback.                                                                                                                                                                |
| Reasoning translation                               | Supported                            | Expand reasoning reported by the Agent to read the translation or original.                                                                                                                                                                                   |
| Session search                                      | Supported                            | Search readable history in the current workspace, including from a blank chat.                                                                                                                                                                                |
| Persistent terminals                                | Supported                            | The Agent can run and interrupt commands in DSH terminals. By default it can also read terminals you open in this chat. The Agent manages its own terminals separately.                                                                                       |
| Ralph loops                                         | Supported                            | Each round hands the task to a fresh ACP child. You can cancel the loop.                                                                                                                                                                                      |
| Developer tools and statistics                      | Partial                              | Inspect recorded turns and usage. Missing usage can leave totals at zero.                                                                                                                                                                                     |
| DeepSeek chat import                                | Partial                              | Read the imported history. Selecting ACP opens a blank chat and preserves the original history and draft.                                                                                                                                                     |
| Change requests and worktrees                       | Partial                              | View GitHub PRs and GitLab MRs. After pushing a tracked branch from the Agent terminal, refresh Forge.                                                                                                                                                        |
| Git worktree tools                                  | Conditional                          | A bound conversation can change directories during an active turn if the Agent supports forking. If another operation already changed it, return to the saved directory while idle and try reconnecting the original session.                                 |
| Auto authorization review                           | Native same-model review unavailable | Supported local Devin and OpenCode profiles on macOS and Linux can use separate [adapter AI approval](docs/permission-policy.en.md#ai-approval).                                                                                                              |
| Conversation-following titles                       | Separate model required              | Set both a native provider and a model in the DSH title service.                                                                                                                                                                                              |
| Custom plugin indexes                               | Supported                            | Browse and install plugins in DSH’s Discover tab. In Creator mode the Agent can also query indexes with `plugin_market`.                                                                                                                                      |
| DSH badge skill                                     | Readable                             | Modes with the skill tool can load `dsh-badge`, its Markdown example and its bundled image.                                                                                                                                                                   |
| Computer use                                        | Partially verified                   | The macOS driver can read and capture a window. PTC exposes `cua` in `run_code`. Other modes use `cua_run_code`. The Windows CI user could not access Explorer. Windows window capture and agent-driven application control still need desktop verification.  |
| Standalone Computer Use MCP                         | Separate setup                       | Configure the official stdio MCP server in the client that will use it.                                                                                                                                                                                       |
| LiveShare session sharing                           | ACP viewer interaction unverified    | DSH’s View mode accepts restricted input. ACP continuation, approvals, forks and access to the Agent’s own tools still need end-to-end verification through a sharing server.                                                                                 |
| Session timeline                                    | Task tree supported                  | Create and update tasks. Scheduled reports may mark ACP tool activity as idle. You can disable reports separately.                                                                                                                                            |
| Connectors and MCP settings                         | Host tools supported                 | Configure and authorize in DSH. Disabling a connector withdraws its tools on the next turn. Each service handles its own login.                                                                                                                               |
| Read-only Office preview                            | Host-managed                         | The Web sidebar previews DOCX, XLSX and PPTX on macOS and Windows. DOCX zoom works on macOS. If PPTX stalls after restart, open a new window.                                                                                                                 |
| `/side` side chat                                   | Fork support required                | Start from the latest completed reply in an idle parent chat. Branching from an earlier reply also requires a verifiable position in the Agent’s history.                                                                                                     |
| Session auto-resume                                 | Opt-in                               | After restart DSH can send a new continuation to an interrupted ordinary chat. Its parent manages a subagent. Previously sent actions keep their delivery checks.                                                                                             |
| Instant messaging                                   | Bot setup required                   | Configure Feishu/Lark or opt in to QQ and authorize the bot’s sources. Matching chats share a dispatcher. A new authorized message in the same chat and thread can resume after disconnect. The interrupted request is never resent. Replies need `im_reply`. |
| GitHub webhooks                                     | Signed deliveries supported          | A signed delivery can create an ACP session using the rule’s model and produce a reply in DSH. Posting back to GitHub requires a separate integration.                                                                                                        |
| Local and SSH execution environments                | Host tools supported                 | DSH tools integrated with this service can run on the selected machine. Switching to SSH leaves the Agent process, login and session on their original machine.                                                                                               |
| Agent Teams and Claude Code / Codex subagents       | Delegation supported                 | Teams has a per-session switch. Handle member approvals in the parent chat. Optional standalone subagents handle delegated tasks.                                                                                                                             |
| OAR subagents                                       | Runtime setup required               | A configured runtime and the `subagent_oar` tool enable delegation. Individual runtime combinations remain unverified.                                                                                                                                        |
| Claude Code / Codex hooks and Claude Code Mods      | DSH events and tools supported       | These integrate with DSH events and tools. The external CLI controls execution and approval for its own tools.                                                                                                                                                |
| Browser control and additional computer-use drivers | Driver verification pending          | Configure each driver’s runtime and permissions. Live ACP interactions still need verification.                                                                                                                                                               |
| Web Worker and mock models                          | Host features                        | A browser-only worker cannot launch a local Agent CLI. Mock models are used to test host flows.                                                                                                                                                               |

[Alpha.4 experimental component catalog](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.3-alpha.4/packages/experimental)

</details>

## Troubleshooting and feedback

To reclaim space, choose **Plugin details → ACP plugin storage → Compact on next startup**, quit DSH instances sharing the database, and reopen DSH. Before downgrading a new or converted database to a plugin that predates compression, [restore its storage format](docs/storage-maintenance.md#english).

When DSH can match an unconfirmed delivery to its original message, **View delivery status** appears under that message. Select it to see recovery details for the original session.

If the adapter disappears after a DSH upgrade, ask the native DSH Creator to check the installation with `dsh-upgrade-plugin`. Creator checks both bundle and plugin status. If a row is inactive, include the DSH startup log so Creator can tell whether the user disabled it or the host rejected its version. Install the adapter version that matches the running DSH host.

| Symptom                              | First check                                                                                                                                                                                                       |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command will not start               | Check the Agent executable path and try an absolute path.                                                                                                                                                         |
| Sign-in or authentication fails      | Sign in through the Agent CLI and check configured environment variables.                                                                                                                                         |
| Older subagent details will not open | Follow the native recovery notice; incompatible old details remain in local history with an error shown.                                                                                                          |
| Session requests recovery            | In the desktop chat, send a new message after a disconnect. The adapter retries the original session automatically. If reconnecting fails, select **Reconnect original session** above the composer to try again. |

Export the safe summary JSON from **ACP Diagnostics**; it excludes message text, commands, paths, raw session IDs, and ACP credentials. DSH's native session-log ZIP may contain prompts, tool arguments, file paths, and attachments; inspect and redact it before sharing.

For help, open an [issue](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues) with the error reference, DSH/plugin versions, and redacted log excerpts.

## Extensions and maintenance

- To integrate your organization’s approval rules, see the [policy plugin API](docs/policy-plugins.en.md).
- To adapt an Agent or a host version, see the [Agent compatibility guide](docs/agent-compatibility.en.md) and [DSH and ACP responsibilities](docs/native-reuse.en.md).
- For publishing, rollback, or npm artifact verification, see the [release guide (Chinese)](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/docs/releasing.md).
