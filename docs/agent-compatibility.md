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

### Claude 首次发送时要求登录

终端里能使用 Claude，插件首次发送仍要求登录时，请在运行 DSH 的主机上核对 Claude 的登录方式。DSH 本地进程服务会过滤敏感环境变量。仅在终端配置的凭据可能无法传给 Agent。能列出模型也不代表可以发送消息。不要将密钥贴入对话、日志或问题反馈。

### Antigravity 已登录，ACP 仍要求认证

1. 在运行 Agent 的主机上执行 `agy login --status`，核对账号。未登录时执行 `agy login`。如果连接使用了自定义启动器，请将 `agy` 换成对应的命令。
2. 在 DSH 新会话里选择 Antigravity。若登录前没有获取到模型，选择 **Agent 当前配置**。首次发送时如提示 **授权 ACP**，确认后在主机浏览器完成 Google 登录。重新检查连接不会打开登录页面。
3. 授权成功后，插件在原进程中重试创建会话一次，再发送消息。取消、超时或建会失败时不会发送。回到插件设置重新检查连接即可刷新模型列表。

浏览器无法打开时，先停止本轮，在主机的私人终端运行 `agy login --no-browser`，按提示完成登录。请勿分享授权链接、验证码或令牌。

**已登录但回复只有 Verification Required**　请使用相同账号在 Antigravity 中完成验证，确认能正常对话。重试前检查是否已有操作完成。切换审批模式无法完成账号验证。

## 哪些差异影响使用

| Agent        | 需要核对的事项                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------- |
| Devin        | DSH 通过会话的 `mcpServers` 提供工具。长目录可能由 Devin 暂存后再读取或搜索。不要重复安装工具桥。 |
| Codex        | 要在较早的消息处分叉，需能核对消息位置与历史回放。未能核验时，保留原聊天。                        |
| Claude Agent | 插件按实际通知处理委派与提问。第三方服务可能无法查询官方订阅额度。                                |
| CodeBuddy    | 思考档位随模型变化。停止后，插件可重新连接原会话。                                                |
| OpenCode     | 主会话可在核实身份和恢复能力后切换模型。项目工具授权另行核验。                                    |
| Antigravity  | 使用本机安装的 `agy acp`。ACP 目录管理的可执行文件、版本和会话参数可能不同。                      |

其他条目使用通用协议能力。插件随包提供目录快照，目录版本与已安装的 CLI 可能不同。请在启动 Agent 的主机上核对命令、登录和可执行文件路径。自定义 SSH 进程服务可能在远端查找和启动 Agent。

### Antigravity 如何发现工具

Antigravity 可以按需加载工具。插件会提供完整的可用工具列表。若审批卡片只显示「执行命令」，请展开原始请求核对工具名和参数。修改文件时可查看补丁。扩大沙箱权限仍需人工确认。

<details>
<summary>工具加载与审批诊断</summary>

插件只为 Antigravity 请求[预加载](https://antigravity.google/docs/mcp/#tool-loading-lazy-vs-eager)。启用工具的定义合计超过 32 KiB 时省略提示，由客户端决定加载时间。维护者在已启用的 `mcp/tools/list` 诊断中可查看过滤后、添加提示前的 UTF-8 字节数 `schemaBytes` 和附带提示的工具数 `eagerHintCount`。`catalogBytes` 则包含提示，不能直接用于判断是否超过阈值。

直连请求必须匹配当前会话的服务名和完整工具名。缺少 MCP 元数据时还要匹配 `Run` 标题。对延迟加载的 `call_mcp_tool`，适配器同时核对本次请求的 `ServerName`、`ToolName` 和 `MCP Tool <工具名>` 标题。活动可以展示缺少 `Arguments` 的调用。自动批准要求本次审批请求明确提供标题和对象格式的 `Arguments`，无参数时传 `{}`。`_meta.antigravity.autoReview` 不能授权。身份冲突或出现额外字段时，原始请求会保留供人工核对。工具停用后，待处理的审批立即失效。

</details>

## 旧配置与迁移

<details>
<summary>升级后新建任务失败，或旧配置无法启动</summary>

- **出现 `Unknown agent preset: acp-adapter`**。在 **设置 → 会话模式 → 智能体模式** 选择 **设为新任务默认**，再从模型菜单选择 Agent。原独立 ACP 预设的聊天记录会保留。如需在旧版继续原会话，请先查看[回退要求](storage-maintenance.md)，在独立环境中恢复升级前的备份。旧版 DSH 可能无法打开已升级的工作区或会话。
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
