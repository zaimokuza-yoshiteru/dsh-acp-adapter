# DSH-ACP-ADAPTER

[中文](README.md)

Connect ACP Agents to DSH for native conversations, tool approvals and team collaboration.

## Install

Check your DSH version in **About**. Paste the matching package name into **Plugins → Add plugin**, install it and enable it. Without a version, npm installs `latest`, which may be incompatible with your host.

| DSH version                                                                                      | Published plugin                             | Release notes                                                                                 |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-alpha.1) | `@zaimokuza/dsh-acp-adapter@0.3.0-alpha.1.1` | [Alpha](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.3.0-alpha.1.1) |
| [0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1)       | `@zaimokuza/dsh-acp-adapter@0.3.0-rc.1.3`    | [RC](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.3.0-rc.1.3)       |

**Upgrading an installed RC?** Expand **Versions** in plugin details, select **Show prereleases**, then choose **Update** beside the release you want. The summary only recommends stable releases.

Quit DSH and back up your profile and data directory before upgrading. The new host skips incompatible plugins. Install the matching version, restart DSH and reopen your session.

**Sessions with only a legacy SSH environment run locally.** To run supported DSH tools over SSH, [enable the Host option](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/client-ui-exec-host/README.md#use-this-package), then start a new session and select a host and directory. The Agent process, login and built-in tools keep their configured location. [Host migration guide](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-rename/guide.md)

<details>
<summary>CLI installation and desktop downloads</summary>

These commands use the RC. For Alpha, use both versions from the Alpha row. To install a release `.tgz` file, use its absolute path in place of the plugin package name.

On **Desktop**, install the CLI from **Manage dsh command…** in the app menu. Quit the app completely, run this command and reopen the app.

```sh
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.3.0-rc.1.3 --save-exact
```

For **Web**, install pnpm and Node.js 24.22.3–24.x or ≥26.13.1.

```sh
npx @deepseek-ai/dsh@0.3.0-rc.1 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.3.0-rc.1.3 --save-exact
```

DSH 0.3.0-rc.1 desktop downloads · [macOS (Apple silicon)](https://download.deepseek.com/dsh-desk/bin/mac-arm64/stable/deepseek-harness-0.3.0-rc.1-mac-arm64.dmg) · [Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.1-win-x64.exe)

</details>

<details>
<summary>Try the local 0.3.0-rc.1.4 candidate</summary>

This guide covers `@zaimokuza/dsh-acp-adapter@0.3.0-rc.1.4`. To try it with DSH `0.3.0-rc.1`, back up your profile and data, then quit DSH. Replace the example path with the absolute path to the local tarball and run the command for your profile.

```sh
dsh plugin --profile desktop add "/path/to/zaimokuza-dsh-acp-adapter-0.3.0-rc.1.4.tgz" --save-exact
npx @deepseek-ai/dsh@0.3.0-rc.1 plugin --profile web add "/path/to/zaimokuza-dsh-acp-adapter-0.3.0-rc.1.4.tgz" --save-exact
```

</details>

## Connect an Agent

1. Install the Agent CLI on the computer running DSH and sign in if required.
2. Open **Plugins → ACP adapter**. Choose an Agent from the [official catalog](https://agentclientprotocol.com/registry) or enter its command manually. Saving starts a connection check. If it fails, resolve the issue shown and select **Re-check**.
3. Start a session and choose the Agent and model. With more than four models, use the search box to filter by name or ID. If the connection succeeds but the Agent lists no models, select **Agent current configuration**.

With permission to query accounts and edit settings, select the quota meter or gauge at the lower left of the composer, or expand the Agent’s account details on the plugin page. Opening the plugin page does not query balances.

Starting with `0.3.0-rc.1.4`, the visible composer loads the meter automatically for verified local file sign-ins with Devin or Codex. It refreshes every five minutes or at an earlier quota reset. Hidden pages pause checks and catch up only when due. The gauge remains available if the Host cannot verify a sign-in or obtain a limit.

The meter shows the shortest applicable account period. An exhausted personal seat takes precedence. Open it for the plan, other periods, update time and reset times. A verified Devin or Codex sign-in can show the previous result during an update for up to ten minutes or until the first reset, whichever comes first. Missing limits remain unknown.

The catalog marks these six entries as tested with the adapter. Capabilities vary by CLI version, platform and account.

| Agent                                                      | ACP command        | Authentication                |
| ---------------------------------------------------------- | ------------------ | ----------------------------- |
| Devin                                                      | `devin acp`        | `devin auth login`            |
| CodeBuddy CLI (WorkBuddy Code CLI)                         | `codebuddy --acp`  | `codebuddy`                   |
| OpenCode                                                   | `opencode acp`     | Configure your model provider |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy acp --login`             |
| Claude                                                     | `claude-agent-acp` | `claude`                      |
| Codex                                                      | `codex-acp`        | `codex login`                 |

WorkBuddy Code CLI shares the CodeBuddy CLI entry. Tencent provides separate interfaces for the WorkBuddy desktop runtime and cloud task API. [Tencent ACP documentation](https://www.codebuddy.cn/docs/cli/acp)

Qwen Code remains in the unverified catalog for generic ACP connections. Version `0.3.0-rc.1.1` removed its custom questions, background jobs, scheduled notifications and Windows npm launcher support. [Existing profiles](docs/agent-compatibility.en.md#existing-qwen-code-profiles)

### Check your account and usage

- **Devin** · The Host uses your standard local CLI sign-in to ask Devin for daily and weekly limits and any on-demand balance in USD. Only reported values appear. You can also check [Devin usage](https://app.devin.ai/settings/usage).
- **Codex, Antigravity and Claude Agent** · View subscription limits and resets reported by the local CLI. For a custom Claude service or API key, check with its provider.
- **OpenCode** · Check Go limits for your local Console sign-in in settings or in the composer with a Go model selected. Other models link to provider guidance.
- **CodeBuddy and GitHub Copilot** · Open the plan page or usage guide. Check which account is signed into your browser.

## Choose a mode and permissions

Use **Standard** for everyday tasks and **Creator** to build plugins through conversation. Turn on **Coding Tools** in **Settings → General** to make PTC and Minimal available in new sessions.

- The composer shows confirmed Agent options, such as **Smart · Fast**. Speed depends on the selected model. Preselected values are checked when the Agent connects.
- Adjust **Agent permissions** in the composer’s mode menu. You can preselect a mode found during the connection check before sending your first message. The Agent decides when to ask about its own tools and MCP calls.
- **DSH tools** reach the Agent through MCP. DSH checks the tool, arguments and sandbox even after you approve an Agent request. With the required permissions, run `/permission <preset>` to change this session’s DSH tool policy. [Permission scopes and project grants](docs/permission-policy.en.md)
- If every request requires **human review**, leave AI approval off and check the Agent’s native mode. For eligible local Devin and OpenCode profiles on macOS and Linux, you can enable an independent reviewer in plugin details. This can consume model tokens. [AI approval limits](docs/permission-policy.en.md#ai-approval)

## Working in a session

These controls apply to DSH 0.3.0-rc.1. Check the Agent and workspace before sending. The Agent and its model provider may receive your messages, attachments and referenced chats.

- **Switch models** within the same CodeBuddy or OpenCode profile in a main session when the adapter can verify the Agent’s identity, available models and session recovery support. When changing Agents or returning to a native model, the default choice is **Start blank**. To continue the task, choose **Hand off session** and check the summary and history access before sending. [Session tools and permissions](docs/permission-policy.en.md#session-tools)
- **Import chats** on Web or Desktop using **Settings → General → Data management → Import DeepSeek chats**. Choose a native model to continue with the imported history. If ACP is the default, select **Create an independent session** after import. When switching to ACP manually, choose **Start blank**. Both keep the original chat and draft intact.
- Open the menu showing the current mode or **Session** in the composer. Select **Agent commands** to view commands advertised by the connection. DSH may handle a command with the same name in the composer. With AI approval enabled and audit access, select the badge after connecting to view recent approvals.
- **Enter** queues a message during a turn by default. If you set **Send behavior while busy** to **Steer**, use **Cmd/Ctrl+Enter** to queue. Steering can interrupt the current request if the Agent cannot accept input mid-turn. Select **Stop generating** when the draft is empty.
- Expand each Codex plan separately and respond when the Agent asks to implement it.

### Work with a team

- Open the lead’s **Session panel** to see members and background jobs. Select a member to enter the chat or use **Open in sidebar** at the end of the row to see both conversations. Enable **Agent Teams** to share tasks.
- Set the global default model under **Plugins → Subagent**. If you allow Agents to choose models, they can use an authorized model for each delegation.
- Use **Select model → Subagents → When human input is needed** in the lead session. By default, only the lead can ask. Background ACP members decline or cancel steps that need a person and report the reason. The same menu offers **Interrupt all running members** when you can interrupt a running member. [Team approvals and restoring defaults](docs/permission-policy.en.md#team-scoped-rules-and-background-runs)

## DSH experimental features with ACP

<details>
<summary>Requirements and limits for 21 official experimental features</summary>

This table follows the [DSH 0.3.0-rc.1 plugin list](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/util/official-bundles/src/plugin-manager.ts). Most features are under **Plugins** or **Plugins → More**. Tool access requires a mode that exposes the tool and an Agent that can call it over MCP. See the [test guide](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/test/e2e/README.md) for individual scenarios.

| Feature                                                     | In an ACP session                                                                            | Requirements and limits                                                                                                                     |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Voice input and read aloud                                  | Dictate drafts and listen to completed replies                                               | Local transcription is available. DeepSeek charges for cloud recognition and read aloud, which upload audio and text respectively.          |
| Machine translation of reasoning                            | Translate expanded reasoning                                                                 | The translation service receives the reasoning text you expand.                                                                             |
| Developer tools                                             | Session diagnostics and usage statistics                                                     | Missing usage may appear as zero. Host `fetch` logs are unredacted by default. Check for sensitive data before sharing.                     |
| Office read-only preview                                    | Preview files on Desktop                                                                     | Requires native rendering support. Adds no Agent tools.                                                                                     |
| Connectors                                                  | Manage accounts and MCP servers                                                              | Disabling the tab only hides the controls. Turn off each connector or server to stop its tools.                                             |
| Custom plugin indexes and DSH badge skill                   | Install plugins under **Discover** or load `dsh-badge` on demand                             | Creator can use `plugin_market`. The badge requires a mode that can load DSH skills.                                                        |
| Session search                                              | Search workspace history                                                                     | Only readable sessions are included. Enter `@deepseek-ai/dsh-experimental-session-search` in **Add plugin**.                                |
| Persistent terminals                                        | Run and interrupt commands                                                                   | The lead Agent can also read terminals you open in this chat by default. Set `readUserTerminals: false` to disable this.                    |
| Timeline                                                    | The Agent updates the task tree through Timeline tools                                       | Replaces DSH Todo by default. ACP models **cannot generate scheduled reports**.                                                             |
| Auto authorization review and conversation-following titles | **Unavailable with the current ACP model**                                                   | Failed Auto review blocks the tool call. Configure a native provider and model separately for automatic titles.                             |
| Session auto-resume                                         | Send a new continuation after restart                                                        | May consume additional tokens. Check delivery status for earlier operations.                                                                |
| Ralph loops                                                 | Start a fresh ACP child each round with a handoff                                            | Enter `@deepseek-ai/dsh-experimental-ralph-bundle` in **Add plugin**.                                                                       |
| Change requests & worktrees, standalone Git worktrees       | View associated PRs or MRs and start sessions in worktrees                                   | Enable **Change requests & worktrees** on Web or Desktop. Switching worktrees in a bound session requires Agent support for `session/fork`. |
| Host                                                        | Route SSH-capable DSH tools to a selected host                                               | Enable in the profile and start a new session. The Agent process and built-in tools stay where configured.                                  |
| Computer use and Computer use MCP server                    | Authorize access on macOS or Windows. PTC uses `run_code` and other modes use `cua_run_code` | `cua-mcp` needs a separate profile. Window capture on Windows and autonomous app control still need live verification.                      |
| LiveShare                                                   | Configure a sharing service and access scope                                                 | Visitor approvals and forks in ACP sessions remain unverified. Check the Agent’s built-in tool permissions separately.                      |

Setup guides · [Host](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/client-ui-exec-host/README.md#use-this-package) · [Computer use MCP server](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/cua-mcp/README.md#use-this-package) · [LiveShare](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/liveshare/README.md#default-visibility-and-enabling)

**Other optional extensions**

- With side chats installed, use `/side` on an idle chat to branch from the latest progress, or fork at an earlier reply. Both require Agent support for that fork point.
- Authorize the messaging bot’s sources and replies. After a disconnect, send a new authorized message in the same chat and thread.
- Signed GitHub webhooks can start sessions under configured rules. Posting back requires separate authorization.
- DSH hooks apply only to operations that go through DSH.

</details>

## Troubleshooting and feedback

| Symptom                      | First check                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin missing after upgrade | Check the exact host and plugin pair. Ask the native DSH Creator to inspect startup logs and inactive plugins with `dsh-upgrade-plugin`. |
| Launch or sign-in failure    | Try the absolute executable path, sign in through the Agent CLI and check its environment variables.                                     |
| Disconnected conversation    | A new desktop message tries to reconnect the original session. If that fails, select **Reconnect original session** above the composer.  |
| Unconfirmed delivery         | If **View delivery status** appears below the original message, check the outcome before retrying to avoid duplicate work.               |

**Continue after editing launch settings**

After changing ordinary arguments, a wrapper path or environment variables for the same local Agent profile, send a new message in the original chat. The account, endpoint, state directory and workspace must still match. The adapter first tries to restore the original Agent session. If the Agent explicitly lacks recovery support, the adapter can start a new Agent session with up to four authorized, completed exchanges and flag it in the timeline. It never automatically resends requests with unknown outcomes.

**Reclaim storage**

Choose **Plugin details → Maintenance and compatibility → ACP plugin storage → Compact on next startup**, quit all DSH instances sharing the database and reopen DSH. Compaction preserves tool and approval history. Before downgrading, check the [storage restoration steps](docs/storage-maintenance.md#english) and the matching DSH version.

**Review records and export a summary**

In an established ACP chat, choose **More actions → Troubleshooting and feedback** in the session header. You can also select **Troubleshoot** beside a recovery notice. Check the status and time of the last refresh before reviewing past issues. Search covers loaded records only. Use **Load earlier records** to widen the search. Reviewing records never resends a message or answers an approval request.

Select **Export safe summary**, review the range and choose **Download JSON**. The default range covers recent records. You can also start at the beginning. Each export covers up to 5,000 audit records and 5,000 activity revisions, independent of search and filters. The file downloads locally. **Copy technical details** may include commands and paths. DSH’s native session ZIP can also include messages, tool arguments and attachments. Check for sensitive data and redact it before sharing. Include the error reference and versions when [reporting an issue](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues).

## Extensions and maintenance

[Organization policies](docs/policy-plugins.en.md) · [Agent compatibility](docs/agent-compatibility.en.md) · [DSH and ACP responsibilities](docs/native-reuse.en.md) · [Release and rollback guide (Chinese)](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/docs/releasing.md)
