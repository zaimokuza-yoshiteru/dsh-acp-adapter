# ACP Agent compatibility and setup

[中文](agent-compatibility.md) · [Sessions and tools](native-reuse.en.md) · [Permissions](permission-policy.en.md)

Choose a verified entry in **Add Agent** when available. For other Agents, enter the command and arguments manually and test the ACP connection. The active connection determines which models, reasoning options and session recovery features are available.

## Launch and sign in

Install the CLI and any required ACP adapter. Sign in from a terminal. The plugin runs the ACP command for you, so you can close the terminal after signing in.

| Agent                                                      | ACP command        | Authentication                                       |
| ---------------------------------------------------------- | ------------------ | ---------------------------------------------------- |
| Devin                                                      | `devin acp`        | `devin auth login`                                   |
| CodeBuddy CLI (WorkBuddy Code CLI)                         | `codebuddy --acp`  | `codebuddy`                                          |
| OpenCode                                                   | `opencode acp`     | Configure your model provider                        |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy login --status`, then `agy login` if signed out |
| Claude Agent                                               | `claude-agent-acp` | `claude`                                             |
| Codex                                                      | `codex-acp`        | `codex login`                                        |

WorkBuddy Code CLI shares the CodeBuddy CLI entry. Tencent provides separate interfaces for the WorkBuddy desktop runtime and cloud task API. [Tencent ACP documentation](https://www.codebuddy.cn/docs/cli/acp)

### Claude requests sign-in on the first message

If Claude works in a terminal but the first message in DSH requires sign-in, check how Claude is authenticated on the host that runs DSH. The local process service filters sensitive environment variables. Credentials available only in the shell may be absent from the Agent process. Listing models does not confirm access to inference. Keep secrets out of chats, logs and issue reports.

### ACP requests authentication after Antigravity CLI sign-in

1. Run `agy login --status` on the Agent host and check the account. Run `agy login` if signed out. Substitute the configured launcher for `agy` when using a custom command.
2. Select Antigravity in a new DSH chat. If sign-in blocked model discovery, choose **Agent current configuration**. When your first message prompts you to **Authorize ACP**, confirm and complete Google sign-in on the host. Connection checks do not open a browser.
3. After authorization, the adapter retries session creation once in the same process, then sends the message. Cancellation, timeout or failed creation stops the send. Recheck the connection in Settings to refresh the model list.

If the browser cannot open, stop the turn and run `agy login --no-browser` in a private terminal on the host. Keep authorization links, codes and tokens private.

**Signed in but seeing only Verification Required?** Complete verification in Antigravity with the same account and confirm it can answer. Check for completed actions before retrying. Changing approval modes cannot complete account verification.

## Differences that affect your workflow

| Agent        | What to check                                                                                                                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Devin        | DSH provides tools via session `mcpServers`. Devin may save a long catalog to a temporary file and search it. Avoid installing a second bridge. |
| Codex        | Forking an earlier turn requires a verifiable message position and history replay. Keep the original chat if verification fails.                |
| Claude Agent | The adapter handles delegation and questions from live notifications. Third-party services may lack first-party subscription data.              |
| CodeBuddy    | Reasoning options depend on the model. The adapter can reconnect to the original session after you stop a turn.                                 |
| OpenCode     | Main sessions can switch models after identity and restore checks. Project tool grants use separate checks.                                     |
| Antigravity  | Use the installed CLI with `agy acp`. The Registry may use a different executable, version or per-session arguments.                            |

Other entries use standard protocol capabilities. The bundled catalog may show a different version from your installed CLI. Check the command, login and executable path on the machine that launches the Agent. A custom SSH subprocess service can look up and launch commands remotely.

### How Antigravity discovers tools

The adapter requests [eager loading](https://antigravity.google/docs/mcp/#tool-loading-lazy-vs-eager) only for Antigravity. When the enabled tool definitions exceed 32 KiB, it still sends the full catalog and lets the client decide when to load it. This adapter threshold limits how much schema text the adapter asks to include each turn. Client versions may handle the hint differently. With diagnostics enabled, the `mcp/tools/list` event reports the filtered UTF-8 size before hints (`schemaBytes`) and the number of tools carrying the hint (`eagerHintCount`). The final `catalogBytes` includes hints, so use `schemaBytes` to check the threshold.

Approval cards show the actual operation, such as fetching a page, searching memory or running a command. Antigravity can label all three as command execution when loading tools on demand. The adapter verifies the request before showing the underlying tool and arguments. You can expand a file change to see the full patch. Requests for wider sandbox access still require your approval.

Direct calls must match the current session's server and full tool name. Without MCP metadata, the corresponding `Run` title must also match. For lazy `call_mcp_tool` requests, the adapter checks `ServerName`, `ToolName` and the `MCP Tool <tool>` title together. Optional `Arguments` must be an object. The `_meta.antigravity.autoReview` field cannot authorize an action. Conflicting identities or extra fields keep the original request available for manual review. Disabling a tool invalidates pending approvals.

## Legacy profiles and migration

<details>
<summary>A new task fails after an upgrade or an old profile will not start</summary>

- **`Unknown agent preset: acp-adapter`**. Under **Settings → Session modes → Agent Mode**, choose **Set as new task default**. Select the Agent in the model menu. DSH keeps the history of chats created with the standalone ACP preset. To continue one of those chats on an older release, check the [rollback requirements](storage-maintenance.md#english) and restore a pre-upgrade backup in a separate environment. Older DSH versions may be unable to open migrated workspaces or chats.
- **Qwen Code**. Check the connection using generic ACP in the unverified catalog. If the old Windows `.cmd` launcher fails, specify the executable and arguments.
- **Kimi**. Profiles with `runtime: kimi`, or ID `kimi` with no runtime, stay disabled. Settings and history are retained. The adapter will neither probe nor launch these profiles or switch them to generic ACP. You can remove them manually.
- **Devin**. Each session supplies its own bridge. The adapter leaves existing user MCP configuration and launchers in place.

</details>

## Contributor guide

### Which identity controls behavior

| Identifier                              | Purpose                                                                                                                                  |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Profile ID and `acp-<id>`               | Choose the local profile, route and session binding.                                                                                     |
| Explicit `runtime`                      | Select compatibility behavior needed before launch. Only the legacy profile IDs `devin`, `codex` and `claude` have an implicit fallback. |
| `initialize.agentInfo` and capabilities | Identify protocol differences on this connection. Verify login, availability and authorization separately.                               |
| `catalogId`                             | Identify a catalog entry and icon. A new profile may get a runtime from the catalog. Never infer one from a saved catalog ID.            |

Display names, icons and command substrings cannot prove tool ownership or grant permissions. An unverifiable profile uses a generic terminal icon.

### Adding Agent-specific behavior

1. Reproduce the issue with a generic profile. Record the redacted handshake, advertised capabilities and triggering request or notification. Check whether standard ACP can express the difference.
2. Add a focused function or constant under `src/agents/`. Compose probe and connection options in `compatibility.ts`. Classify options in [config-options.ts](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/src/contract/config-options.ts) and write the original IDs supplied by the Agent.
3. Reuse session, cancellation, persistence and approval handling. Tool parsers supply identity evidence. The bridge checks it against the current session and definitions. Review backends live in `src/host/approval-review/`.
4. Test matching and mismatched identities in the consuming code. For delegation and reconnection, also cover cancellation, late events, disablement and cross-session isolation.

**CodeBuddy example.** A named peer must report `codebuddy-code`. When `agentInfo` is missing, the adapter recognizes direct `codebuddy --acp` or `codebuddy-code --acp` launches and the catalog-style `npx @tencent-ai/codebuddy-code --acp` with explicit `runtime: codebuddy`. For anonymous legacy wrappers, the runtime alone can enable restoration after cancellation. That exception does not establish model switching or tool identity. See the [restoration tests](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/test/unit/runtime/session-runtime-restore.spec.ts).
