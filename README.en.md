# DSH-ACP-ADAPTER

[中文](README.md)

Use ACP Agents in DSH with native sessions, tool approvals, and team collaboration.

## Install

Check **About** in DSH, then paste the full package spec from the matching row into **Plugins → Add plugin**. Select **Enable now** when prompted. In Creator mode you can ask DSH to install and enable the exact spec. Desktop uses its bundled runtime. The table lists the Node.js requirement for the Web CLI.

| DSH Host                                                                                         | Plugin spec to paste                         | Node.js for Web          | Plugin npm channel | Plugin release                                                                                           |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------- | ------------------------ | ------------------ | -------------------------------------------------------------------------------------------------------- |
| [0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4) | `@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.2` | 24.22.3–24.x or ≥26.13.1 | `alpha`            | [v0.2.3-alpha.4.2](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.3-alpha.4.2) |
| [0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3) | `@zaimokuza/dsh-acp-adapter@0.2.3-alpha.3.4` | 24.22.3–24.x or ≥26.13.1 | Historical alpha   | [v0.2.3-alpha.3.4](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.3-alpha.3.4) |
| [0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)       | `@zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7`    | `>=24.9.0`               | `next`             | [v0.2.2-rc.5.7](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.5.7)       |
| [0.2.2-rc.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.4)       | `@zaimokuza/dsh-acp-adapter@0.2.2-rc.4.1`    | `>=24.9.0`               | Historical RC      | [v0.2.2-rc.4.1](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.4.1)       |

**Use the exact plugin version.** As of December 8, 2026, DSH's `latest` and `next` both point to `0.2.2-rc.5`, and its `alpha` points to `0.2.3-alpha.4`. The plugin's `next` and `alpha` have matching releases. Installing the bare plugin package name selects its own `latest`, `0.1.0-rc.10`. DSH `0.2.3-alpha.4` can install that package but cannot activate its Agent loop. If it is already installed, select the matching version in the plugin manager or run the exact CLI command below, then restart the Host. The registry lists no adapter declaring DSH `0.2.3-alpha.1` or `0.2.3-alpha.2` as its target. Earlier releases list their target under `engines.dsh` where available. [Plugin registry](https://registry.npmjs.org/@zaimokuza%2fdsh-acp-adapter) · [DSH registry](https://registry.npmjs.org/@deepseek-ai%2fdsh)

The table pairs the published packages by the adapter’s `engines.dsh`. This branch targets DSH `0.2.3-alpha.4`. Its npm compatibility CI uses Ubuntu, macOS and Windows. Historical rows describe the released package pair. [Compatibility workflow](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/0.2.3-alpha/.github/workflows/ci.yml)

The rest of this guide covers DSH `0.2.3-alpha.4`. For a prebuilt desktop app, choose the package for your platform from the matching Host release. [macOS Apple silicon (RC.5)](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.5-mac-arm64.dmg) · [Windows x64 (RC.5)](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.5-win-x64.exe) · [Alpha.3 for macOS Apple silicon](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.3-alpha.3-mac-arm64.dmg) · [Alpha.3 for Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.3-alpha.3-win-x64.exe)

<details>
<summary>Install via the CLI, Git, or a package archive</summary>

For Desktop, install the CLI from the app’s **Manage dsh command…** menu, quit the app, and run the command in a new terminal. For Web, put pnpm on PATH. The four Host release tags above pin pnpm 11.28.5 for upstream development. This adapter source uses pnpm 10.7.0 to build and pack. [Host toolchain](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/package.json) · [Adapter toolchain](package.json)

**DSH 0.2.2-rc.5**

Desktop

```bash
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7 --save-exact
```

Web

```bash
npx @deepseek-ai/dsh@0.2.2-rc.5 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7 --save-exact
```

**DSH 0.2.3-alpha.4**

Desktop

```bash
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.2 --save-exact
```

Web

```bash
npx @deepseek-ai/dsh@0.2.3-alpha.4 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.2 --save-exact
```

**DSH 0.2.3-alpha.3**

Desktop

```bash
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.3.4 --save-exact
```

Web

```bash
npx @deepseek-ai/dsh@0.2.3-alpha.3 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.3.4 --save-exact
```

For a prebuilt plugin, copy the `.tgz` asset URL from the matching plugin release and paste it into **Add plugin**. The archive matches the npm package. Installing uncached dependencies still requires network access. You can also paste a Git URL pinned to a release tag, such as `git+https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter.git#v0.2.3-alpha.3.4`. Git installations build locally and DSH may ask you to approve the build scripts.

For an unreleased checkout, run `pnpm pack` in the adapter repository, then run `dsh plugin --profile web add ./<archive>.tgz --save-exact` with the Host version in `engines.dsh`.

</details>

To update, manually select the prerelease matching your DSH version in the plugin manager. If prompted to restart, wait for the current task to finish, then restart the desktop app or restart the Web service and refresh the page. Uninstalling the plugin preserves the Agent CLIs and their sign-ins.

## Connect an Agent

1. Install the Agent CLI on the computer running DSH and sign in if required.
2. Open **Plugins → ACP adapter**. Choose an Agent from the [official catalog](https://agentclientprotocol.com/registry) or enter its command manually, then save. Saving starts a connection check. If it fails, resolve the issue shown and select **Re-check**.
3. Start a chat and choose the Agent and model in the model menu. If the Agent lists no models, select its current configuration.

Launch and sign-in commands for common Agents:

| Agent                                                      | ACP command        | Authentication                |
| ---------------------------------------------------------- | ------------------ | ----------------------------- |
| Devin (tested in CI with 3000.14.30821)                    | `devin acp`        | `devin auth login`            |
| CodeBuddy CLI (WorkBuddy Code CLI)                         | `codebuddy --acp`  | `codebuddy`                   |
| OpenCode                                                   | `opencode acp`     | Configure your model provider |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy acp --login`             |
| Claude                                                     | `claude-agent-acp` | `claude`                      |
| Codex                                                      | `codex-acp`        | `codex login`                 |
| Qwen Code                                                  | `qwen --acp`       | `qwen`                        |

Tencent documents `codebuddy --acp` as the public WorkBuddy Code CLI. The adapter's session tests use that command. WorkBuddy's embedded desktop process and cloud tasks have not been tested separately. [Tencent ACP documentation](https://www.codebuddy.cn/docs/cli/acp)

Select the gauge icon next to the model picker to refresh the current Agent’s account information. The panel stays open while you write. Select the icon again or use the close button to dismiss it. Codex shows its plan, credits and remaining quota for each reported window. Devin shows its plan. Antigravity on macOS shows quota and includes the plan name when the CLI provides it. Plugin details also offer account information. CodeBuddy CLI, Claude, Qwen, OpenCode and GitHub Copilot link to official usage guides.

## Choose a mode

Choose an ACP Agent in the model menu in Standard, Creator, PTC or Minimal mode. Choose **Creator mode** to create plugins through conversation.

Chats created in the old dedicated ACP mode can continue after an upgrade. If you import an old chat, you can enable **Legacy ACP mode** in plugin details. Use the permissions menu in the composer to adjust DSH bridge tool access.

The Agent settings menu lists the options your Agent offers. You can choose a discovered permission or work mode before your first message. The adapter sends the message once the Agent confirms your choice. To keep common settings beside the message box, turn on **Expand common Agent settings** in plugin details.

**Switch models within a conversation.** Choose a CodeBuddy or OpenCode model directly in the model menu. The adapter confirms the model with the Agent before sending. You can continue in the same main conversation when switching models within one Agent.

When switching Agents or moving between ACP and a native DSH model, the default is a blank chat in the same mode. The conversation and unsent drafts stay in the original chat. To continue the work with the new model, choose **Hand off session**. The source model drafts a summary for you to review, edit or discard. You can also let the new model read user and assistant messages from turns completed before the handoff. It can look up earlier messages by keyword or speaker. The new model receives the summary when you select **Send**.

From your main chat, you can ask the Agent to open an independent session with a named model from an installed Agent. The `create_agent_session` tool accepts an optional first task. You can open the new chat from the original conversation. The new chat receives no handoff access to the source history. Separately enabled workspace search has its own access rules.

In the plugin details, **Session tools** lets you turn off model-created chats and handoff history access independently. Handoffs can still deliver a summary with history access off.

### Background members and team approvals

In the plugin details, **Delegation and teams** defaults to background ACP members with an interactive lead. Members use their native Agent mode and any configured review rules. If an operation still requires a person, the member declines or cancels it, reports the reason, and can continue authorized work. Open the lead session’s ACP member settings to select an interactive team, run the entire team in the background, or restore the global default. Changes apply to subsequent requests from ACP leads and members. Leads on other backends keep their own approval behavior.

Members keep their own model. To reuse a parent’s explicitly selected native mode, enable the same-profile mode preference. For cross-profile delegation, set a native mode ID in the target profile’s advanced options. A member’s explicit choice takes precedence. The adapter verifies the selected mode before its first prompt. A one-time grant belongs to the individual call.

Advanced options also let you select native file capabilities for exact local project directories. Select only tools you have verified on that Agent. An unrecognized launcher, filesystem, tool or Host guard keeps the corresponding DSH entry. The standard sandbox retains DSH writes. Teams, task boards, worktrees, attachments and third-party tools continue through DSH. [Execution and policy details](docs/permission-policy.en.md)

For a local OpenCode Build session, **OpenCode project tool permissions** lets you select one DSH tool such as `todo_write` for an exact project directory. The adapter verifies the installed CLI’s permission behavior and the tool’s origin. If either check fails, native approval applies. Existing Ask and Deny rules and DSH execution checks still apply.

## Working in a session

- **AI approval.** Choose a detected model in plugin details to review eligible requests from Devin and OpenCode sessions. The adapter checks the current tool, model and isolated reviewer after a CLI upgrade as well. When first enabled, it allows a safe, authorized action once or declines the individual request with an explanation. You can choose to review refusals yourself. Requests with insufficient evidence follow the approval settings for the Agent and session. Open the composer badge to see which commands and file operations were allowed or declined in this chat. Expand a row for redacted arguments, the model judgment, the final response and any recorded refusal reason. Expand an AI approval, refusal or withdrawal in the conversation for details. [Supported configurations](docs/permission-policy.en.md#ai-approval)
- **CodeBuddy security review.** The session audit shows security outcomes CodeBuddy reports for tools in this session, including blocked calls, results, and sandbox requests, and sensitive data protection. Use CodeBuddy’s Default permission mode when writes need individual confirmation.
- **Queue and stop.** Press Enter during a turn to queue the next message. Agents that support continuation handle it in the same session. **Stop** cancels the current turn. Agents are responsible for stopping their own tools. Tools without a reported result stay unfinished.
- **Members and tasks.** View subagent progress and handle member approvals in the main session. To share tasks, turn on **Agent Teams** in that session.

<details>
<summary>View real session examples from an earlier DSH version</summary>

![An Agent working in the native DSH session UI](assets/readme/acp-session.en.png)

![Native DSH approval card](assets/readme/acp-permission.en.png)

![Read-only subagent details](assets/readme/acp-subagent.en.png)

![ACP Diagnostics records](assets/readme/acp-diagnostics.en.png)

</details>

## DSH experimental features with ACP

Applies to DSH `0.2.3-alpha.4`. Tool-based features require the current mode to expose the tool and the Agent to support it. [Official experimental plugin list](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/packages/util/official-bundles/src/plugin-manager.ts)

| DSH feature                    | ACP support                          | Scope                                                                                                                                                                                                                                                |
| ------------------------------ | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Voice input                    | Supported                            | Transcription goes into the draft. A local recognizer keeps audio on your device. DeepSeek cloud recognition sends the recording to DeepSeek and incurs charges.                                                                                     |
| Read aloud                     | Supported                            | Play a completed ACP reply. DeepSeek cloud speech bills the characters submitted for playback.                                                                                                                                                       |
| Reasoning translation          | Supported                            | Expand reasoning reported by the Agent to read the translation or original.                                                                                                                                                                          |
| Session search                 | Supported                            | When the search tool is enabled, the Agent can search authorized history in the current workspace, even from a blank chat.                                                                                                                           |
| Persistent terminals           | Supported                            | The Agent can run and interrupt commands in DSH terminals. By default it can also read terminals you open in this chat. The Agent manages its own terminals separately.                                                                              |
| Ralph loops                    | Supported                            | Each round starts a fresh ACP child with a task handoff. You can cancel the loop.                                                                                                                                                                    |
| Developer tools and statistics | Partial                              | Inspect the turns and usage DSH records. Totals can show zero when data is missing, so they do not establish the actual cost.                                                                                                                        |
| DeepSeek chat import           | Partial                              | Read the imported history. Selecting ACP opens a blank chat and preserves the original history and draft.                                                                                                                                            |
| Change requests and worktrees  | Partial                              | View GitHub PRs and GitLab MRs. After pushing from the Agent’s terminal, refresh the Forge panel to discover changes for a branch with upstream tracking.                                                                                            |
| Git worktree tools             | Conditional                          | A bound conversation can change directories during an active turn if the Agent supports forking. If another operation already changed it, return to the saved directory while idle and try reconnecting the original session.                        |
| Auto authorization review      | Native same-model review unavailable | DSH cannot review a native tool call with the current ACP model. Local Devin and OpenCode on macOS/Linux have separate [AI approval support](docs/permission-policy.en.md#ai-approval).                                                              |
| Conversation-following titles  | Separate model required              | Set both a native provider and a model in DSH’s title service to generate titles for ACP chats.                                                                                                                                                      |
| Custom plugin indexes          | Supported                            | Browse and install plugins in DSH’s Discover tab. In Creator mode the Agent can also query indexes with `plugin_market`.                                                                                                                             |
| DSH badge skill                | Readable                             | Modes with the skill tool can load `dsh-badge`, its Markdown example and its bundled image.                                                                                                                                                          |
| Computer use                   | Partially verified                   | The macOS driver can read and capture a window. PTC exposes `cua` in `run_code`. Other modes use `cua_run_code`. Agent-driven application control and Windows remain unverified.                                                                     |
| Standalone Computer Use MCP    | Separate setup                       | Use the official stdio MCP profile and configure the server in each external client that needs it.                                                                                                                                                   |
| LiveShare session sharing      | ACP viewer interaction unverified    | DSH’s View mode accepts restricted input. ACP continuation, approvals, forks and access to the Agent’s own tools still need end-to-end verification through a sharing server.                                                                        |
| Session timeline               | Task tree supported                  | Create tasks and update or view progress. Scheduled reports can mark ACP tool activity as inactive. Turn off scheduled reports to use the task tree on its own.                                                                                      |
| Connectors and MCP settings    | Host tools supported                 | Configure connectors in DSH. ACP can call enabled tools. Disabling a connector removes its tools on the next turn of the same session. Each service manages its own login and permissions.                                                           |
| Read-only Office preview       | Host-managed                         | Verified DOCX, XLSX and PPTX preview and DOCX zoom in the macOS sidebar. After a desktop restart, a previously open PPTX tab can stall on “Rendering page…” even in standalone DSH. A fresh window opened the same slides. Windows remains untested. |

<details>
<summary>Side chats, Agent fork support, IM and other optional features</summary>

| Feature                                             | ACP scope                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/side` side chat                                   | DSH opens a side chat at the latest event. To continue with ACP, the Agent must support `session/fork`, the parent must be idle, and the fork must match its latest committed ACP reply.                                                                                                                                                            |
| Session auto-resume                                 | When enabled, DSH can send a new continuation after a host restart. Subagent sessions are excluded. ACP keeps its delivery checks for previously interrupted operations.                                                                                                                                                                            |
| Instant messaging                                   | Configure the bot and permitted sources for Feishu/Lark or explicitly enable QQ. Matching chats share the default dispatcher. After a disconnect during a turn, it can resume the original Agent session with a new authorized message from the same chat and thread. The interrupted request is never resent. Platform replies require `im_reply`. |
| GitHub webhooks                                     | A signed delivery can create an ACP session using the rule’s model and produce a reply in DSH. Posting back to GitHub requires a separate integration.                                                                                                                                                                                              |
| Local and SSH execution environments                | DSH tools integrated with this service can run on the selected machine. Switching to SSH leaves the Agent process, login and session on their original machine.                                                                                                                                                                                     |
| Agent Teams and Claude Code / Codex subagents       | Teams has a per-session switch. Handle member approvals in the parent chat. Optional standalone subagents handle delegated tasks.                                                                                                                                                                                                                   |
| OAR subagents                                       | A configured runtime and the `subagent_oar` tool enable delegation. Individual runtime combinations remain unverified.                                                                                                                                                                                                                              |
| Claude Code / Codex hooks and Claude Code Mods      | These integrate with DSH events and tools. The external CLI controls execution and approval for its own tools.                                                                                                                                                                                                                                      |
| Browser control and additional computer-use drivers | Configure the driver, runtime and permissions for each. Real ACP interaction with each driver remains unverified.                                                                                                                                                                                                                                   |
| Web Worker and mock models                          | A browser-only worker cannot launch a local Agent CLI. Mock models are used to test host flows.                                                                                                                                                                                                                                                     |

**Which Agents can fork?** On DSH Desktop, OpenCode 2.3.2 and Claude Agent ACP 0.70.0 inherited the parent context in a side chat and continued after a reload. The tested CodeBuddy 2.161.2 / 2.185.0, Devin 3000.14.30821, Antigravity 1.5.21, Codex ACP 1.6.2, Qwen 0.25.2 and GitHub Copilot 1.0.101 did not advertise `session/fork` over ACP and cannot copy the original context into a branch. Resuming the original session and starting a blank one do not require forks.

[Alpha.4 experimental component catalog](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.3-alpha.4/packages/experimental)

</details>

## Troubleshooting and feedback

When DSH can match an unconfirmed delivery to its original message, **View delivery status** appears under that message. Select it to see recovery details for the original session.

If the adapter disappears after a DSH upgrade, ask the native DSH Creator to check the installation with `dsh-upgrade-plugin`. Creator checks both bundle and plugin status. If a row is inactive, include the DSH startup log so Creator can tell whether the user disabled it or the host rejected its version. Install the adapter version that matches the running DSH host.

| Symptom                              | First check                                                                                                                                                                                                       |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command will not start               | Check the Agent executable path and try an absolute path.                                                                                                                                                         |
| Sign-in or authentication fails      | Sign in through the Agent CLI and check configured environment variables.                                                                                                                                         |
| Older subagent details will not open | Follow the native recovery notice; incompatible old details remain in local history with an error shown.                                                                                                          |
| Session requests recovery            | In the desktop chat, send a new message after a disconnect. The adapter retries the original session automatically. If reconnecting fails, select **Reconnect original session** above the composer to try again. |

Export the safe summary JSON from **ACP Diagnostics**; it excludes message text, commands, paths, raw session IDs, and ACP credentials. DSH's native session-log ZIP may contain prompts, tool arguments, file paths, and attachments; inspect and redact it before sharing.

For help, open an [issue](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues) with the error reference, DSH/plugin versions, and redacted log excerpts. For this version, see the [native reuse boundaries](docs/native-reuse.en.md).
