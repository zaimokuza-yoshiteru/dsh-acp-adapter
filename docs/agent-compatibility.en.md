# ACP Agent differences and contribution boundaries

[中文](agent-compatibility.md)

Start with the generic ACP path. This guide is for contributors adding an Agent-specific difference. Add its command and arguments manually in settings to use the shared ACP handshake, capability discovery, session lifecycle, tool approval, and activity projection. Catalog metadata provides installation and display information only; a new catalog entry must not automatically gain proprietary behavior.

## Minimum steps for adding a difference

1. Reproduce the behavior through the generic path first. Record the actual `initialize.agentInfo`, advertised capabilities, and requests or notifications that cause the difference. Confirm that the standard protocol cannot express the behavior.
2. Add a narrow function or immutable parameters in `src/agents/<agent>.ts`. Use one file when that is sufficient; introduce a directory when there is an independent protocol parser to organize. Adding an Agent does not require copying connection, session, or approval implementations, or declaring an empty module.
3. Compose shared discovery and connection options in `src/agents/compatibility.ts`. The tool bridge reads identities from each Agent’s parser, such as the target of a CodeBuddy `DeferExecuteTool` call. The bridge checks the current session and catalog before it permits execution.
4. Add a positive case, a negative case with a mismatched identity, and a regression on the real consuming path. Tests of the template rules do not replace connection or lifecycle tests.

CodeBuddy’s handshake name is `codebuddy-code`. Some versions omit `agentInfo`. For those versions the adapter recognizes a direct `codebuddy --acp` or `codebuddy-code --acp` launch. It also recognizes the Registry’s `npx` launch of `@tencent-ai/codebuddy-code` when the profile declares `runtime: codebuddy`. This lets the adapter discover each model’s reasoning levels.

After Stop, a peer identifying itself as `codebuddy-code` reloads the original session, including when launched through a company wrapper. Anonymous connections retain the configured CodeBuddy runtime or recognized launch fallback. Other named peers keep their own cancellation behavior. See the [protocol regression](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/test/unit/runtime/session-runtime-restore.spec.ts).

Session controls, Teams and model discovery share the [model, reasoning and mode classifiers](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/src/contract/config-options.ts). Normalize for classification and send the Agent’s original option ID on the wire.

The model menu lists the models advertised by the Agent. When there are more than four choices, use the DSH search box to filter by name or ID. Filtering does not permanently hide models.

For other examples in `src/agents/`, see Devin and Codex for probe parameters, Claude for notifications, and Antigravity for executable overrides.

## Keep the four identities separate

| Fact                                    | Purpose                                                                 | Must not imply                                           |
| --------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| profile id / `acp-<id>`                 | User configuration, routing, and session binding                        | CLI brand or permissions                                 |
| Explicit runtime                        | Supported compatibility behavior that must be known before launch       | Catalog wording or a command string                      |
| Handshake Agent identity + capabilities | Protocol differences and available operations on the current connection | Authentication, continued availability, or authorization |
| catalog id                              | Catalog display and creation presets                                    | The runtime of a saved configuration                     |

Only the previously supported Devin/Codex/Claude profile IDs retain the historical runtime fallback; new Agents should explicitly bind any behavior they need. Agents that use only standard capabilities remain generic. Identity matches must be exact: command substrings and display titles must not grant permissions.

## Shared session and approval responsibilities

Optional AI approval backends live in `src/host/approval-review/`. Devin owns its process pool and OpenCode owns its isolated text-generation process. Both use the same decision and isolation contracts. After recording the assessment, the shared permission handler can return the original one-time allow or decline option.

The runtime, Host and persistence modules manage processes, timeouts and cancellation, session continuity, forks and recovery, pending tool results, tool catalog versions, approval targets and writes to storage. Agent modules report the protocol differences for the current connection. The shared modules act on them.

The domain layer parses delegations from Devin and Claude. Move event producers and consumers together and keep tests for cancellation, disablement, late notifications and cross-session activity.

## Existing Qwen Code profiles

Starting with `0.3.0-rc.1.1`, Qwen Code remains in the unverified catalog for generic ACP connections. Upgrades preserve settings and history. Support for its custom questions, background jobs, scheduled notifications and Windows npm launcher has ended. Check the connection again. If the old `.cmd` launcher fails, specify an executable and its arguments.

## Removed Kimi support

The catalog no longer displays Kimi. Old `runtime: kimi` configurations and old `id: kimi` configurations without a runtime are read only as disabled markers: their configuration and history are retained, their routes are neither registered nor probed nor launched, and they do not automatically fall back to generic. Settings explains that support has been removed. Other Agent configurations remain usable, and users can explicitly delete the old configuration.

The official Registry snapshot is retained unchanged; catalog composition filters out retired entries. The persisted launch fingerprint retains the original `KIMI_CODE_HOME` serialization position and ordering to avoid changing the identity hash of every existing Agent. It grants neither access nor a launch environment override. Historical compatibility is read-only: it neither relaxes binding comparisons nor rewrites user history.

## Devin tool bridge and tested version

CI checks the session tool bridge with a [pinned Devin CLI release](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/scripts/devin-ci-release.ts). At runtime, the adapter uses the CLI’s advertised transport capabilities to supply the bridge through standard ACP session `mcpServers`. The CLI version helps identify the build when reporting an issue. Before opening a session, the client also checks the negotiated ACP protocol version. It currently implements ACP v1. HTTP loopback routing preserves existing proxy exclusions and adds only `127.0.0.1`.

Existing user MCP configuration and launchers are not automatically deleted. Each new session supplies its own bridge; generic stdio transport remains available for Agents without HTTP support. Devin requests use manual approval by default. The supported local CLI can use [AI approval](permission-policy.en.md#ai-approval) in plugin details.

For a large tool catalog, Devin saves the full output to a temporary file and uses its own read or search tools to inspect the needed definitions. This is normal discovery; DSH task operations still use the current session's MCP tools, with native permission policies unchanged.
