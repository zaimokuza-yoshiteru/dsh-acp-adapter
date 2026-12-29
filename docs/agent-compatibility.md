# ACP Agent 兼容与接入

[English](agent-compatibility.en.md) · [会话与工具](native-reuse.md) · [审批设置](permission-policy.md)

在「添加 Agent」中优先选择已验证适配的条目。找不到时，可以手动填写启动命令和参数来测试通用 ACP 连接。模型、思考档位和会话恢复取决于当前连接返回的能力。

## 启动与登录

安装对应的 CLI 及其所需的 ACP 适配程序，先在终端完成登录。插件会运行下表中的 ACP 命令，无需手动保持进程运行。

| Agent                                                      | ACP 命令           | 认证                                           |
| ---------------------------------------------------------- | ------------------ | ---------------------------------------------- |
| Devin                                                      | `devin acp`        | `devin auth login`                             |
| CodeBuddy CLI（WorkBuddy Code CLI）                        | `codebuddy --acp`  | `codebuddy`                                    |
| OpenCode                                                   | `opencode acp`     | 按所选模型服务商配置                           |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy login --status`，未登录时运行 `agy login` |
| Claude Agent                                               | `claude-agent-acp` | `claude`                                       |
| Codex                                                      | `codex-acp`        | `codex login`                                  |

WorkBuddy Code CLI 与 CodeBuddy 共用入口。WorkBuddy 桌面内嵌程序和云任务 API 有各自的接入方式。[腾讯 ACP 文档](https://www.codebuddy.cn/docs/cli/acp)

### Antigravity 已登录，ACP 仍要求认证

1. 在运行 Agent 的主机上，用连接设置中的启动器检查登录状态。例如，配置为 Antigravity 的 `agy-xq acp` 使用 `agy-xq login --status`，未登录时执行 `agy-xq login`。保留原启动参数和代理环境。统一登录启用后，无需重复执行 `agy acp --login`。仅在旧版帮助明确要求时使用该命令。
2. 在 DSH 新会话中选择这个 Agent。首次检查因认证失败而没有模型时，选择 **Agent 当前配置**。发送消息后，如果服务声明了 `oauth-personal`，请选择 **授权 ACP**，在主机浏览器中完成 Google 授权。仅检查连接不会发起授权。
3. 授权成功后，插件会在同一进程中重试一次创建会话，再发送一次消息。无需重发。要刷新模型列表，请在设置中重新检查连接。后续进程能否复用授权由 Agent 决定。

浏览器未打开时，先停止本轮。若只需登录 CLI，可在主机的私人终端运行 `agy-xq login --no-browser`，按提示打开页面并在原终端输入验证码。若 ACP 仍需授权，请在主机上用可信的交互式 ACP 客户端启动同一命令，选择 `oauth-personal`，手动打开该客户端提供的 Google 授权页面。请勿把链接、验证码或令牌贴到聊天或日志中。

取消、超时或重试失败时，插件会停止，消息尚未发送。若服务未提供该方法，请检查启动器和版本，按相应版本的说明登录。

## 哪些差异影响使用

| Agent        | 需要核对的事项                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------- |
| Devin        | DSH 通过会话的 `mcpServers` 提供工具。长目录可能由 Devin 暂存后再读取或搜索。不要重复安装工具桥。 |
| Codex        | 要在较早的消息处分叉，需能核对消息位置与历史回放。未能核验时，保留原聊天。                        |
| Claude Agent | 插件按实际通知处理委派与提问。第三方服务可能无法查询官方订阅额度。                                |
| CodeBuddy    | 思考档位随模型变化。停止后，插件可重新连接原会话。                                                |
| OpenCode     | 主会话可在核实身份和恢复能力后切换模型。项目工具授权另行核验。                                    |
| Antigravity  | 使用本机 `agy acp`。目录中独立 ACP 服务的版本与启动参数不适用于这条命令。                         |

其他条目使用通用协议能力。插件随包提供目录快照，目录版本与已安装的 CLI 可能不同。请在运行 DSH 的主机上核对命令、登录和可执行文件路径。

### Antigravity 如何发现工具

适配器仅向 Antigravity 提示[预加载工具](https://antigravity.google/docs/mcp/#tool-loading-lazy-vs-eager)。当前会话可用的工具定义合计超过 32 KiB 时，适配器仍提供完整目录，交由客户端决定加载时机，避免每轮都请求加载大量参数说明。这个阈值由插件设定。客户端是否采纳提示取决于版本。维护者在已启用的 `mcp/tools/list` 诊断中可查看过滤后、添加提示前的 UTF-8 字节数 `schemaBytes` 和附带提示的工具数 `eagerHintCount`。`catalogBytes` 则包含提示，不能直接用于判断是否超过阈值。

审批卡会显示实际操作，例如获取网页、搜索记忆或运行命令。延迟加载时，Antigravity 可能把这些操作统一标为执行命令。适配器核实请求后会按实际工具展示参数。修改文件时可展开查看完整补丁，申请扩大沙箱权限仍需人工确认。

直连请求必须匹配当前会话的服务名和完整工具名。缺少 MCP 元数据时还要匹配 `Run` 标题。对延迟加载的 `call_mcp_tool`，适配器同时核对本次请求的 `ServerName`、`ToolName` 和 `MCP Tool <工具名>` 标题。可选的 `Arguments` 必须是对象。`_meta.antigravity.autoReview` 不能授权。身份冲突或出现额外字段时，原始请求会保留供人工核对。工具停用后，待处理的审批立即失效。

## 旧配置与迁移

<details>
<summary>升级后新建任务失败，或旧配置无法启动</summary>

- **出现 `Unknown agent preset: acp-adapter`**。在 **设置 → Agent 预设 → 标准模式** 选择 **设为新任务默认**，再从模型菜单选择 Agent。原独立 ACP 预设的聊天记录会保留。如需在旧版继续原会话，请先查看[回退要求](storage-maintenance.md)，在独立环境中恢复升级前的备份。旧版 DSH 可能无法打开已升级的工作区或会话。
- **Qwen Code**。在未验证目录中按通用 ACP 重新检查连接。若 Windows 的旧 `.cmd` 启动失败，请填写实际可执行文件及参数。
- **Kimi**。带 `runtime: kimi` 或无 runtime 且 ID 为 `kimi` 的配置保持停用。配置和历史保留，插件不会探测、启动或自动改用通用连接。可在设置里手动移除配置。
- **Devin**。会话直接提供工具桥。插件不会删除此前创建的用户 MCP 配置和启动器。

</details>

## 贡献者指南

### 哪个标识决定行为

| 标识                              | 用途                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------ |
| 配置 ID 与 `acp-<id>`             | 选择本地配置、路由及会话绑定。                                                       |
| 显式 `runtime`                    | 选择启动前需要的兼容行为。只有 `devin`、`codex`、`claude` 三个旧配置 ID 有隐式回退。 |
| `initialize.agentInfo` 与声明能力 | 确定当前连接的协议差异。登录、在线状态及授权需要另外核实。                           |
| `catalogId`                       | 展示目录与图标。新建配置可从目录填入 runtime，读取已保存配置时不能由它推断 runtime。 |

显示名称、图标或命令子串不能证明工具归属，也不能授予权限。无法确认配置身份时，界面显示通用终端图标。

### 如何添加专有行为

1. 用通用配置复现问题，记录脱敏后的握手、声明能力和触发问题的请求或通知。先确认标准协议无法表达该差异。
2. 在 `src/agents/` 添加针对该 Agent 的小函数或常量，由 `compatibility.ts` 组合探测与连接参数。共用 [config-options.ts](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/src/contract/config-options.ts) 分类选项，写入时使用 Agent 原始 ID。
3. 让现有模块处理会话、取消、持久化及审批。工具解析器仅返回身份线索，工具桥仍须核对当前会话和工具定义。模型审查由 `src/host/approval-review/` 负责。
4. 在实际消费路径测试匹配和不匹配的身份。涉及委派或会话重连时，再覆盖取消、迟到通知、停用及跨会话隔离。

**以 CodeBuddy 为例**。具名连接须匹配 `codebuddy-code`。省略 `agentInfo` 时，插件可识别直启的 `codebuddy --acp`、`codebuddy-code --acp`，或显式绑定 `runtime: codebuddy` 的目录式 `npx @tencent-ai/codebuddy-code --acp`。旧包装脚本若只提供 runtime，可在取消后恢复，但这项兼容不允许推断切模能力或工具归属。见[恢复测试](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/test/unit/runtime/session-runtime-restore.spec.ts)。
