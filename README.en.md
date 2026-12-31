<p align="center">
  <img src="icon.svg" width="64" height="64" alt="">
</p>

<h1 align="center">DSH ACP Adapter</h1>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.1-alpha.1"><img alt="DSH 0.4.1-alpha.1" src="https://img.shields.io/badge/DSH-0.4.1--alpha.1-4263EB"></a>
  <a href="https://www.npmjs.com/package/@zaimokuza/dsh-acp-adapter?activeTab=versions"><img alt="npm latest" src="https://img.shields.io/npm/v/%40zaimokuza%2Fdsh-acp-adapter/latest?label=npm%20latest"></a>
  <a href="https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/actions/workflows/ci.yml/badge.svg?branch=0.4.1-alpha&amp;event=push"></a>
</p>

[中文](README.md) · [Install and update](#install-and-update) · [Connect an Agent](#connect-an-agent) · [Troubleshooting](docs/native-reuse.en.md#troubleshooting-and-feedback)

Choose Devin, Codex, Claude Agent, OpenCode, Antigravity or CodeBuddy in the **DeepSeek Harness** model menu. Use the Agent you already signed in to on your computer.

![A DSH conversation showing reasoning, a code diff, test results and remaining quota](docs/images/conversation-en.png)

**Expand work details** to inspect reasoning, tool calls and code changes reported by the Agent. Select the quota meter to see usage windows and reset times. Screenshots use sample data. Available models and limits depend on your connection.

## Install and update

> [Back up your profile before starting DSH 0.4](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.md). Older versions cannot read migrated workspaces or new environment events.

Check your DSH version in **About**. Open **Plugins → Add plugin**, paste the package name, select **Install** and enable the adapter.

```text
@zaimokuza/dsh-acp-adapter
```

The bare name installs npm’s `latest`. **For DSH Alpha, copy the full package spec below.** For other versions or compatibility warnings, check [GitHub Releases](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases) for a matching release.

| DSH           | Paste into “Package name or address”         |
| ------------- | -------------------------------------------- |
| 0.4.0-rc.2    | `@zaimokuza/dsh-acp-adapter@0.4.0-rc.2.5`    |
| 0.4.1-alpha.1 | `@zaimokuza/dsh-acp-adapter@0.4.1-alpha.1.1` |

> **Shared hosts** DSH 0.4.1 Alpha tools `write` and `apply_patch` request `0644` when creating files on POSIX. Keep sensitive files in a private directory. If you use SSH, [check permissions on the remote host](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/docs/upgrade-guide/v0.4.0-rc.2/new-text-file-permissions/guide.md).

After a DSH upgrade, the adapter may appear as “Not running” under `@zaimokuza/dsh-acp-adapter`. Keep it installed and follow the steps below. Only compatible versions have an update button.

**Update the adapter**

1. Go to **Plugins → Installed → ACP adapter**. Open **Version information** in the right sidebar or the tab of the same name.
2. Select **Check again** and expand the list. If a newer Alpha or RC is available, select **Show prereleases**. This also applies when the RC is the default for new installs.
3. Use the table above to find the version that matches your DSH installation. Select **Update** next to it and confirm.

> Local packages and Git installs have no version list. [Migrate older profiles](docs/agent-compatibility.en.md#legacy-profiles-and-migration)

## Connect an Agent

1. [Install the Agent CLI and sign in](docs/agent-compatibility.en.md#launch-and-sign-in) where the Agent runs. By default this is the machine running the DSH service. Switching to a remote workspace does not change where the adapter looks.
2. Open **Plugins → ACP adapter → Settings** and click **Find commands**. The adapter searches the default PATH in the launch environment. It does not run the commands or use individual Agent PATH overrides. Selecting a result fills in a draft. Review it, save and wait for the connection check. If it is missing, use **Add Agent** to search or enter a path manually.
3. Open the model menu at the bottom right of a new conversation. Choose an Agent by its icon and name. If the only option is **Agent current configuration**, select it. Follow any sign-in prompts when you send your first message.

![Six Agents, connection status and the Add Agent button in plugin details](docs/images/agents-en.png)

## Start working

- **Adjust the mode** at the bottom left before sending your first message. Once connected, check which settings the Agent confirmed. You can also check Agent commands and [account usage](docs/native-reuse.en.md#account-and-usage).
- **Choose a reasoning effort** for supported models. After a connection check, open **Edit → Default reasoning effort** to set a default or [customize individual models](docs/native-reuse.en.md#sessions-and-input).
- **Review actions** before approving them. The Agent controls its own tools. DSH separately checks permissions and arguments for host tools. You can enable [AI approval](docs/permission-policy.en.md#ai-approval) with an independent reviewer. It is off by default.
- **Inspect results** by expanding an edit or opening a file delivered through DSH. Supported formats open in the sidebar. [Tools and results](docs/native-reuse.en.md#tools-and-results)
- **Hand off work** when switching Agents, or start a blank conversation. Review the workspace, summary and attachments before sending. The Agent and its model provider may receive the selected content. [Sessions and handoffs](docs/native-reuse.en.md#sessions-and-input)

[Teams](docs/permission-policy.en.md#team-scoped-rules-and-background-runs) · [Experimental features](docs/native-reuse.en.md#experimental-dsh-features-with-acp) · [Other Agents](docs/agent-compatibility.en.md) · [Report an issue](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues)
