# DSH-ACP-ADAPTER

[中文](README.md)

Use ACP Agents in DSH with native sessions, tool approvals, and team collaboration.

## Install

Check your DSH Desktop version under **About**. Open **Plugins → Add plugin**, paste the matching package name below, and install it. If prompted, select **Enable now**. You can also ask DSH to install and enable the package in Creator mode.

**[DSH 0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)** · [macOS (Apple silicon)](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.5-mac-arm64.dmg) · [Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.5-win-x64.exe) · [Plugin release notes](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.5.7)

```text
@zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7
```

**[DSH 0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)** · [macOS (Apple silicon)](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.3-alpha.3-mac-arm64.dmg) · [Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.3-alpha.3-win-x64.exe) · [Plugin release notes](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.3-alpha.3.4)

```text
@zaimokuza/dsh-acp-adapter@0.2.3-alpha.3.4
```

The rest of this guide covers the Alpha plugin. If you use DSH `0.2.3-alpha.1` or `alpha.2`, upgrade to `0.2.3-alpha.3` before installing the Alpha plugin above. For DSH `0.2.2-rc.4`, use [plugin 0.2.2-rc.4.1](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.4.1).

<details>
<summary>Install via the CLI, Git, or a package archive</summary>

Choose the command for your DSH version. For Desktop, install the command from **Manage dsh Command…** in the application menu, quit the app, run the desktop command in a new terminal, and reopen the app. Web requires pnpm and Node.js. Use Node.js 24.9.0 or later for RC.5. For Alpha.3, use 24.22.3 or later in the 24.x line, or 26.13.1 or later.

**DSH 0.2.2-rc.5**

Desktop

```bash
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7 --save-exact
```

Web

```bash
npx @deepseek-ai/dsh@0.2.2-rc.5 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7 --save-exact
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

</details>

To update, manually select the prerelease matching your DSH version in the plugin manager. If prompted to restart, wait for the current task to finish, then restart the desktop app or restart the Web service and refresh the page. Uninstalling the plugin preserves the Agent CLIs and their sign-ins.

## Connect an Agent

1. Install the Agent CLI on the computer running DSH and sign in if required.
2. Open **Plugins → ACP adapter**. Choose an Agent from the [official catalog](https://agentclientprotocol.com/registry) or enter its command manually, then save. Saving starts a connection check. If it fails, resolve the issue shown and select **Re-check**.
3. Start a chat and choose the Agent and model in the model menu. If the Agent lists no models, select its current configuration.

Launch and sign-in commands for common Agents:

| Agent                                                      | ACP command        | Authentication                |
| ---------------------------------------------------------- | ------------------ | ----------------------------- |
| Devin (3000.14.30821+)                                     | `devin acp`        | `devin auth login`            |
| CodeBuddy CLI (WorkBuddy)                                  | `codebuddy --acp`  | `codebuddy`                   |
| OpenCode                                                   | `opencode acp`     | Configure your model provider |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy acp --login`             |
| Claude                                                     | `claude-agent-acp` | `claude`                      |
| Codex                                                      | `codex-acp`        | `codex login`                 |
| Qwen Code                                                  | `qwen --acp`       | `qwen`                        |

Select the gauge icon next to the model picker to refresh the current Agent’s account information. The panel stays open while you write. Select the icon again or use the close button to dismiss it. Codex shows its plan, credits and remaining quota for each reported window. Devin shows its plan. Antigravity on macOS shows quota and includes the plan name when the CLI provides it. Plugin details also offer account information. CodeBuddy (including WorkBuddy), Claude, Qwen, OpenCode and GitHub Copilot link to official usage guides.

## Choose a mode

Choose an ACP Agent in the model menu in Standard, Creator, PTC or Minimal mode. Choose **Creator mode** to create plugins through conversation.

Chats created in the old dedicated ACP mode can continue after an upgrade. If you import an old chat, you can enable **Legacy ACP mode** in plugin details. Use the permissions menu in the composer to adjust DSH bridge tool access.

The Agent settings menu lists the options your Agent offers. You can choose a discovered permission or work mode before your first message. The adapter sends the message once the Agent confirms your choice. To keep common settings beside the message box, turn on **Expand common Agent settings** in plugin details.

**Switch models within a conversation.** Choose a CodeBuddy or OpenCode model directly in the model menu. The adapter confirms the model with the Agent before sending. You can continue in the same main conversation when switching models within one Agent.

When switching Agents or moving between ACP and a native DSH model, the default is a blank chat in the same mode. The conversation and unsent drafts stay in the original chat. To continue the work with the new model, choose **Hand off session**. The source model drafts a summary for you to review, edit or discard. You can also let the new model read user and assistant messages from turns completed before the handoff. It can look up earlier messages by keyword or speaker. The new model receives the summary when you select **Send**.

From your main chat, you can ask the Agent to open an independent session with a named model from an installed Agent. The `create_agent_session` tool accepts an optional first task. You can open the new chat from the original conversation. The independent chat has no access to the source history.

## Working in a session

- **AI approval.** Choose a review model in plugin details for supported Devin and OpenCode sessions. When first enabled, it allows a safe, authorized action once or declines the individual request with an explanation. You can choose to review refusals yourself. Requests with insufficient evidence still come to you. [Supported configurations](docs/permission-policy.en.md#ai-approval)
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

These are the official experimental plugins in DSH `0.2.3-alpha.3`. Tool-based features require a mode that provides the corresponding DSH tools and an Agent that can call them. [Official alpha.3 list](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/util/official-bundles/src/plugin-manager.ts)

| DSH feature                      | In an ACP session          | What you can use                                                                                                                                                                                            |
| -------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Voice input                      | Supported                  | With a DeepSeek login or API key, automatic recognition sends audio to DeepSeek and bills that credential before you send the draft. Choose a local recognizer to keep audio on your machine.               |
| Machine translation of reasoning | Supported                  | Expand reasoning reported by the Agent to see its translation or the original.                                                                                                                              |
| Session search                   | Supported                  | The Agent can search authorized history in the current workspace through DSH tools.                                                                                                                         |
| Persistent terminals             | Supported                  | Enable under **Plugins → More**. The Agent can run and interrupt commands in sidebar terminals. By default, it can also read the terminals you open in the current chat.                                    |
| Ralph loops                      | Supported                  | Each round starts a fresh ACP child with a task handoff. You can cancel the loop.                                                                                                                           |
| Developer tools                  | Partial                    | Inspect DSH session events and statistics. Unreported usage can appear as zero in the total row. DSH cannot reconstruct missing usage, costs or internal operations.                                        |
| DeepSeek chat import             | Partial                    | Imported history remains readable. Choosing ACP opens a blank session and leaves the original history and draft in place.                                                                                   |
| Change requests & worktrees      | Partial                    | Link a GitHub PR manually in the DSH sidebar. A push from the Agent’s own terminal may go undetected.                                                                                                       |
| Git worktrees                    | Conditional                | Enable through **Change requests & worktrees**. Moving a bound ACP session to a new directory through a tool requires an Agent that can fork its context.                                                   |
| Auto authorization review        | Unsupported for ACP review | DSH’s same-model reviewer cannot use an ACP model or take over the Agent’s own approval requests. Devin and OpenCode can use the plugin’s separate [AI approval](docs/permission-policy.en.md#ai-approval). |
| Conversation-following titles    | Requires a native model    | The current ACP model cannot generate these titles. You can configure a separate native model for the DSH title service.                                                                                    |
| Custom plugin indexes            | Host feature               | Discover and install DSH plugins in the Plugins page’s Discover tab. Use the Agent registry in plugin details to add an ACP Agent.                                                                          |
| DSH badge skill                  | Via DSH skills             | Modes with the DSH skill tool can load `dsh-badge`. Badge generation has no ACP-specific end-to-end verification.                                                                                           |
| Computer use                     | Unverified                 | DSH provides macOS and Windows drivers and a standalone CUA MCP server. Driving a real application from an ACP session still needs verification.                                                            |
| LiveShare Session Sharing        | Unverified                 | DSH manages sharing and access. A remote viewer continuing a conversation, answering approvals or forking private ACP history is unverified.                                                                |
| Session timeline                 | Unverified                 | DSH provides a task tree and progress reports. ACP sessions still need dedicated verification.                                                                                                              |
| Read aloud                       | Unverified                 | DSH uses its speech service to read assistant replies.                                                                                                                                                      |
| Connectors and MCP settings      | Host-managed               | Configure them on the DSH Plugins page. External Agents manage their own MCP configurations.                                                                                                                |
| Office preview                   | Host-managed               | DSH Desktop provides read-only document previews.                                                                                                                                                           |

**Other optional features.** Agent Teams has a per-session switch. The on-demand Claude Code and Codex subagents handle delegated tasks separately from choosing an ACP main session in the model menu.

<details>
<summary>DSH experiments that require manual deployment</summary>

| Component                                             | ACP scope                                                                                                                                                         |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OAR subagents                                         | A configured runtime and the `subagent_oar` tool allow an ACP Agent to delegate a separate task. Individual runtime combinations have no end-to-end verification. |
| Claude Code and Codex command hooks, Claude Code Mods | These integrate with DSH events or tools. The external Agent’s CLI still controls execution and approvals for its own tools.                                      |
| Browser control, alternative CUA drivers              | These require explicit host configuration. ACP use with each runtime is unverified.                                                                               |
| GitHub webhooks                                       | DSH receives deliveries and creates sessions. The complete path from a webhook to an ACP task is unverified.                                                      |
| Browser Web Worker preview                            | A browser-only worker cannot launch a local Agent CLI.                                                                                                            |

[alpha.3 experimental component catalog](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.3-alpha.3/packages/experimental)

</details>

## Troubleshooting and feedback

| Symptom                              | First check                                                                                                                                                                                  |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command will not start               | Check the Agent executable path and try an absolute path.                                                                                                                                    |
| Sign-in or authentication fails      | Sign in through the Agent CLI and check configured environment variables.                                                                                                                    |
| Older subagent details will not open | Follow the native recovery notice; incompatible old details remain in local history with an error shown.                                                                                     |
| Session requests recovery            | Send a new message after a disconnect. The adapter retries the original session automatically. If reconnecting fails, select **Reconnect original session** above the composer to try again. |

Export the safe summary JSON from **ACP Diagnostics**; it excludes message text, commands, paths, raw session IDs, and ACP credentials. DSH's native session-log ZIP may contain prompts, tool arguments, file paths, and attachments; inspect and redact it before sharing.

For help, open an [issue](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues) with the error reference, DSH/plugin versions, and redacted log excerpts. For this version, see the [native reuse boundaries](docs/native-reuse.en.md).
