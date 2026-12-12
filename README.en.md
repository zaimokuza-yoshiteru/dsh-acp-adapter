# DSH-ACP-ADAPTER

[中文](README.md)

Connect ACP Agents to DSH for native conversations, tool approvals and team collaboration.

## Install

Check your DSH version in **About**. Paste the matching package name into **Plugins → Add plugin** and enable it. Without a version, npm installs `latest`, which may be incompatible with your host.

| DSH version                                                                                      | Published plugin                             | Release notes                                                                                 |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4) | `@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.5` | [Alpha](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.3-alpha.4.5) |
| [0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)       | `@zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7`    | [RC](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.5.7)       |

### Try DSH 0.3

[DSH 0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-alpha.1) requires `@zaimokuza/dsh-acp-adapter@0.3.0-alpha.1.1`. Before publication, use the commands below to install the local candidate `.tgz`. Once published, paste this full package name into **Add plugin**.

Quit DSH before upgrading. Back up and keep the original profile and data directory. The new host skips incompatible older plugins. Install the matching package, restart DSH and open your conversation. **DSH treats sessions with only a legacy SSH environment as local.** For remote work, start a new session and select the host and directory. The selection applies to supported DSH tools. The Agent process, login and private tools keep their configured location. [Host migration guide](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-rename/guide.md)

<details>
<summary>CLI installation and desktop downloads</summary>

On Desktop, open the app at least once, install the CLI from **Manage dsh command…** in the app menu, then quit the app completely. Replace the example path with the full path to the local 0.3 package and reopen the app after installation.

```sh
dsh plugin --profile desktop add "/path/to/zaimokuza-dsh-acp-adapter-0.3.0-alpha.1.1.tgz" --save-exact
```

For Web, install pnpm and Node.js. Both Alpha versions above require Node.js 24.22.3–24.x or ≥26.13.1. RC.5 requires ≥24.9.0.

```sh
npx @deepseek-ai/dsh@0.3.0-alpha.1 plugin --profile web add "/path/to/zaimokuza-dsh-acp-adapter-0.3.0-alpha.1.1.tgz" --save-exact
```

To install from npm, replace the local path with the full published package name. For Web, also use the matching `@deepseek-ai/dsh` version.

RC.5 desktop downloads · [macOS (Apple silicon)](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.5-mac-arm64.dmg) · [Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.5-win-x64.exe)

</details>

## Connect an Agent

1. Install the Agent CLI on the computer running DSH and sign in if required.
2. Open **Plugins → ACP adapter**. Choose an Agent from the [official catalog](https://agentclientprotocol.com/registry) or enter its command manually. Saving starts a connection check. If it fails, resolve the issue shown and select **Re-check**.
3. Start a conversation and choose the Agent and model. If the Agent lists no models, select its current configuration.

The catalog marks these six Agents as verified in this version.

| Agent                                                      | ACP command        | Authentication                |
| ---------------------------------------------------------- | ------------------ | ----------------------------- |
| Devin                                                      | `devin acp`        | `devin auth login`            |
| CodeBuddy CLI (WorkBuddy Code CLI)                         | `codebuddy --acp`  | `codebuddy`                   |
| OpenCode                                                   | `opencode acp`     | Configure your model provider |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy acp --login`             |
| Claude                                                     | `claude-agent-acp` | `claude`                      |
| Codex                                                      | `codex-acp`        | `codex login`                 |

WorkBuddy Code CLI shares the CodeBuddy CLI entry. Tencent provides separate interfaces for the WorkBuddy desktop runtime and cloud task API. [Tencent ACP documentation](https://www.codebuddy.cn/docs/cli/acp)

Existing Qwen profiles remain usable. Qwen appears in the unverified catalog. Select the gauge beside the model picker for account details or the Agent’s usage guide.

## Choose a mode

In Standard mode, choose an ACP Agent from the model menu. Choose **Creator** to build plugins through conversation. For PTC or Minimal mode in a new session, first turn on **Coding Tools** in **Settings → General**.

- **Agent permissions** are in the composer’s Agent menu. It shows only the options advertised by the current connection. The Agent controls its own tools.
- **DSH tools** reach the Agent through MCP. DSH checks the tool, arguments and sandbox even after you approve an Agent request. Authorized users can run `/permission <preset>` to change the DSH tool policy for this conversation. [Permission scopes and project grants](docs/permission-policy.en.md)
- **Human review.** If a person must answer every request, leave AI approval off and check the Agent’s native mode. On macOS and Linux, some local Devin and OpenCode profiles support an independent reviewer in plugin details. Review can consume model tokens. [AI approval limits](docs/permission-policy.en.md#ai-approval)

## Working in a session

These controls apply to DSH 0.3.0-alpha.1. Check the Agent and workspace before sending. Messages, attachments and referenced chats may be shared with the Agent and its model provider.

- **Monitor work.** Open the lead’s **Session panel** for members and background jobs. Enable **Agent Teams** to share tasks. Select a member to open its chat, or use **Select model → Subagents** to open it alongside the lead.
- **Subagent models.** Set the global default under **Plugins → Subagent**. If you allow Agents to choose models, they can select an authorized model for each delegation.
- **Team approvals.** Use **Select model → Subagents → When human input is needed** before or after creating a member. By default, only the lead can ask. Background members decline or cancel steps that need a person and report the reason. [Team approvals and restoring defaults](docs/permission-policy.en.md#team-scoped-rules-and-background-runs)
- **Import chats.** On Web and Desktop, open **Settings → General → Data management → Import DeepSeek chats**. Choose a native model to continue with the imported history. For ACP, select **Create an independent session** to keep the original conversation and draft intact.
- **Switch or hand off.** CodeBuddy and OpenCode can each switch models within the same conversation. Changing Agents or returning to a native model opens a new conversation by default. To continue the task, select **Hand off session**, review the summary and send it. You can also grant access to earlier messages.
- **Commands and approvals.** Search **Agent settings → Agent commands** for the current Agent’s commands. DSH may handle a command with the same name in the composer. Select the approval badge to see commands, file operations and decisions.
- **Queue and stop.** Press Enter during a turn to queue a message. Select **Stop** to cancel the current turn. Codex plans open individually. Respond to the Agent’s request when it asks to implement a plan.

## DSH experimental features with ACP

<details>
<summary>Optional features and limits</summary>

See the [DSH 0.3.0-alpha.1 plugin list](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/util/official-bundles/src/plugin-manager.ts). The current mode must expose a tool and the Agent must be able to call it.

| Feature                                           | Scope                                                                                                                                                                                                                                        |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Voice input, read aloud and reasoning translation | Local transcription is available. Cloud speech uploads and bills the audio or text. Translation covers only reasoning shared by the Agent.                                                                                                   |
| Session search and persistent terminals           | Search is limited to readable history. Agents can run and interrupt DSH terminal commands and can read terminals you open in this chat by default.                                                                                           |
| Auto review, titles and usage                     | DSH same-model review is unavailable for ACP. Automatic titles require a native provider and model. Missing usage may appear as zero.                                                                                                        |
| Side chats and worktrees                          | With side chats installed, use `/side` on an idle chat to branch from the latest progress. To branch earlier, fork at the desired reply. Both operations and worktree changes in bound turns need Agent support for the relevant fork point. |
| Session auto-resume and Ralph                     | When enabled, DSH can send a new continuation after restart. Previously sent actions keep their delivery checks. Each Ralph round uses a new ACP child.                                                                                      |
| Connectors, MCP and hooks                         | Configure and authorize them in DSH. Disabled tools disappear on the next turn. The Agent CLI controls its private tools.                                                                                                                    |
| Messaging and GitHub webhooks                     | Authorize the bot’s sources and replies. A new authorized message in the same chat and thread can resume after disconnect. A signed webhook can start a chat. Posting back to GitHub requires separate setup.                                |
| Computer use and LiveShare                        | Each driver needs configuration. Window capture on Windows, Agent control of apps and visitor approvals or forks through a sharing service still need verification.                                                                          |

</details>

## Troubleshooting and feedback

| Symptom                      | First check                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin missing after upgrade | Check the exact host and plugin pair. Ask the native DSH Creator to inspect startup logs and inactive plugins with `dsh-upgrade-plugin`. |
| Launch or sign-in failure    | Try the absolute executable path, sign in through the Agent CLI and check its environment variables.                                     |
| Disconnected conversation    | A new desktop message tries to reconnect the original session. If that fails, select **Reconnect original session** above the composer.  |
| Unconfirmed delivery         | If **View delivery status** appears below the original message, check the outcome before retrying to avoid duplicate work.               |

See [compaction and restoration](docs/storage-maintenance.md#english) before reclaiming storage. A rollback also requires a compatible DSH version. The database restoration command handles only the ACP storage format.

Export a safe JSON summary from **ACP Diagnostics**. DSH’s native session ZIP can include messages, tool arguments, paths and attachments. Redact it before sharing. Include the error reference and versions when [reporting an issue](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues).

## Extensions and maintenance

[Organization policies](docs/policy-plugins.en.md) · [Agent compatibility](docs/agent-compatibility.en.md) · [DSH and ACP responsibilities](docs/native-reuse.en.md) · [Release and rollback guide (Chinese)](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/docs/releasing.md)
