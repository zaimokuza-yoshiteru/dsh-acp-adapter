# DSH-ACP-ADAPTER

[English](README.en.md)

在 DSH 中使用 ACP Agent，沿用原生会话、工具审批和团队协作。

## 安装

在 DSH 桌面端的「关于」中查看版本。打开 **插件 → 添加插件**，粘贴对应的完整包名并安装。若提示启用，选择 **立即启用**。也可以在创造模式中请 DSH 安装并启用该包。

**[DSH 0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)** · [macOS（Apple 芯片）](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.5-mac-arm64.dmg) · [Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.5-win-x64.exe) · [插件发行说明](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.5.7)

```text
@zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7
```

**[DSH 0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)** · [macOS（Apple 芯片）](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.3-alpha.3-mac-arm64.dmg) · [Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.3-alpha.3-win-x64.exe) · [插件发行说明](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.3-alpha.3.4)

```text
@zaimokuza/dsh-acp-adapter@0.2.3-alpha.3.4
```

下文介绍 Alpha 版的功能。DSH `0.2.3-alpha.1` 或 `alpha.2` 需要先升级到 `0.2.3-alpha.3` 才能使用此 Alpha 插件。仍在使用 DSH `0.2.2-rc.4` 的用户可安装[插件 0.2.2-rc.4.1](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.4.1)。

<details>
<summary>通过命令行、Git 或压缩包安装</summary>

按 DSH 版本选择对应命令。桌面版先从应用菜单的「管理 dsh 命令…」安装命令，完全退出应用后，在新终端执行桌面命令，再打开应用。Web 版需要 pnpm 和 Node.js。RC.5 要求 Node.js 24.9.0 及以上，Alpha.3 要求 24.x 中的 24.22.3 及以上，或 26.13.1 及以上。

**DSH 0.2.2-rc.5**

桌面版

```bash
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7 --save-exact
```

Web

```bash
npx @deepseek-ai/dsh@0.2.2-rc.5 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7 --save-exact
```

**DSH 0.2.3-alpha.3**

桌面版

```bash
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.3.4 --save-exact
```

Web

```bash
npx @deepseek-ai/dsh@0.2.3-alpha.3 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.3.4 --save-exact
```

如需预构建插件包，在对应的插件发行说明中复制 `.tgz` 附件地址，粘贴到「添加插件」。该附件与 npm 发布包一致，未缓存的依赖仍需联网安装。也可粘贴固定标签的 Git 地址，如 `git+https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter.git#v0.2.3-alpha.3.4`。从 Git 安装需要本地构建，DSH 可能会提示授权运行构建脚本。

</details>

更新时在插件管理器中手动选择与 DSH 匹配的预发布版本。若提示重启，等当前任务结束后重启桌面应用，或重启 Web 服务并刷新页面。卸载插件会保留 Agent CLI 及其登录状态。

## 连接 Agent

1. 在运行 DSH 的电脑上安装 Agent CLI，按需登录。
2. 打开 **插件 → ACP 适配器**，从[官方 Agent 目录](https://agentclientprotocol.com/registry)选择 Agent 或手动填写启动命令，并保存，插件会自动检查连接。检查失败时，按提示处理并点击**重新检查**。
3. 新建会话，在模型菜单选择 Agent 和模型。如果 Agent 没有列出模型，选择其当前配置。

常用 Agent 的启动与登录方式：

| Agent                                                      | ACP 命令           | 认证                 |
| ---------------------------------------------------------- | ------------------ | -------------------- |
| Devin（3000.14.30821+）                                    | `devin acp`        | `devin auth login`   |
| CodeBuddy CLI（WorkBuddy）                                 | `codebuddy --acp`  | `codebuddy`          |
| OpenCode                                                   | `opencode acp`     | 按所选模型服务商配置 |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy acp --login`    |
| Claude                                                     | `claude-agent-acp` | `claude`             |
| Codex                                                      | `codex-acp`        | `codex login`        |
| Qwen Code                                                  | `qwen --acp`       | `qwen`               |

点击模型选择器旁的仪表图标可刷新当前 Agent 的账户信息。编辑消息时可以保持面板打开，再点图标或关闭按钮即可收起。Codex 分别显示套餐、点数和各周期剩余额度，Devin 显示套餐，macOS 上的 Antigravity 显示配额，并在 CLI 提供时显示套餐名称。插件详情也有相同入口。CodeBuddy（含 WorkBuddy）、Claude、Qwen、OpenCode 和 GitHub Copilot 提供官方用量指南。

## 选择模式

在 DSH 的标准、创造、PTC 或极简模式中，从模型菜单选择 ACP Agent 即可开始对话。需要通过对话创建插件时，选择**创造模式**。

如果你有旧版专用 ACP 模式的会话，升级后可以继续使用。移入旧记录后如需恢复该模式，可在插件详情中启用「旧 ACP 模式」。DSH 桥接工具的权限可以在输入框的权限菜单中调整。

Agent 设置菜单只列出当前 Agent 提供的选项。首条消息发送前可以预选已发现的权限或工作模式，Agent 确认后才会收到消息。想把常用选项放在输入框旁，可以在插件详情打开「展开常用 Agent 设置」。

**在会话中切换模型**。在模型菜单里直接选择 CodeBuddy 或 OpenCode 的具体模型。插件会在发送前向 Agent 核对所选模型。同一个 Agent 的主会话可以换模型接着聊。

切换到另一个 Agent，或在 ACP 与 DSH 原生模型之间切换时，默认在原模式下新建空白会话。原对话和未发送的草稿留在原会话。要让新模型继续之前的工作，选择「交接会话」。原模型会起草摘要，你可以预览、编辑或取消，也可以决定是否允许新模型查阅交接前已完成轮次的用户和助手消息。允许后，新模型可按关键词或发言者查找原文。点击「发送」后，新模型才会收到摘要。

你也可以在主会话让 Agent 用指定模型另开会话。`create_agent_session` 支持已安装的 Agent 和具名模型，传入任务后会在新会话启动首轮。你可以从原会话打开新会话。独立会话没有原会话的历史读取权。

## 使用会话

- **AI 审批**。在插件详情页选一个模型，可为支持的 Devin 和 OpenCode 会话审查工具请求。首次启用后，安全且符合任务的操作仅允许一次。AI 判定应拒绝时会拒绝本次操作并说明原因，也可以设置为先由你确认。信息不足时仍由你决定。[支持范围](docs/permission-policy.md#ai-审批)
- **CodeBuddy 安全审查**。会话审计会显示 CodeBuddy 对本会话工具报告的安全结果，包括拦截工具调用、工具结果或沙箱权限请求，以及保护敏感数据。需要逐次确认时，请使用 CodeBuddy 的 Default 权限模式。
- **排队与停止**。运行中按 Enter 可将下一条消息加入队列，支持续聊的 Agent 会在同一会话处理。点击停止按钮可取消当前轮次。Agent 负责停止其自带工具，未报告结果的工具会保留为未完成。
- **成员与任务**。在主会话中可查看子代理进度并处理成员审批。需要共享任务时，打开本会话的 **Agent Teams** 开关。

<details>
<summary>查看实际会话示例（早期版本界面）</summary>

![Agent 在 DSH 原生会话中的操作示例](assets/readme/acp-session.zh-CN.png)

![DSH 原生审批卡](assets/readme/acp-permission.zh-CN.png)

![子代理只读详情](assets/readme/acp-subagent.zh-CN.png)

![ACP 诊断记录](assets/readme/acp-diagnostics.zh-CN.png)

</details>

## DSH 实验性功能与 ACP

下表覆盖 DSH `0.2.3-alpha.3` 的官方实验性插件。工具类功能还需要当前模式提供相应的 DSH 工具，且 Agent 能调用这些工具。[alpha.3 官方清单](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/util/official-bundles/src/plugin-manager.ts)

| DSH 功能           | 在 ACP 会话中   | 使用范围                                                                                                                                           |
| ------------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 语音输入           | 支持            | 自动识别在已登录 DeepSeek 或配置 API 密钥时会把录音发给 DeepSeek 并计费，发生在发送草稿之前。选择本地识别器可在本机转写。                          |
| 思考过程机器翻译   | 支持            | 可翻译 Agent 已上报并在界面展开的思考内容，也可查看原文。                                                                                          |
| 会话搜索           | 支持            | Agent 可通过 DSH 工具检索当前工作区授权范围内的历史。                                                                                              |
| 持久终端           | 支持            | 在「插件 → 更多」启用。Agent 可在侧栏终端运行和中断命令，默认也能只读查看你在当前会话打开的终端。                                                  |
| Ralph 循环         | 支持            | 每轮使用新的 ACP 子会话，传递任务交接信息，可取消。                                                                                                |
| 开发者工具         | 部分支持        | 可查看宿主会话记录和统计。Agent 未上报的用量在合计行可能显示为零，实际用量、费用和内部操作无法还原。                                               |
| DeepSeek 会话导入  | 部分支持        | 可查看导入的历史。选择 ACP 时另开空白会话，历史与草稿留在原处。                                                                                    |
| 变更请求与工作树   | 部分支持        | 可在 DSH 侧栏手动关联 GitHub PR。Agent 自带终端执行的推送可能不会被自动发现。                                                                      |
| Git 工作树         | 有条件支持      | 通过「变更请求与工作树」启用。已绑定的 ACP 会话需要 Agent 支持保留上下文的分叉，才能随工具切换目录。                                               |
| 自动授权审查       | 不支持 ACP 审查 | DSH 的同模型审查无法用 ACP 模型评审，也不会接管 Agent 自己的审批请求。Devin 和 OpenCode 可另用插件的[AI 审批](docs/permission-policy.md#ai-审批)。 |
| 随对话更新的标题   | 需原生模型      | 沿用当前 ACP 模型生成标题不可用。可为 DSH 标题服务单独指定原生模型。                                                                               |
| 自定义插件索引     | 宿主独立        | 在 DSH 插件页的「发现」中浏览和安装插件。添加 ACP Agent 使用插件详情页里的 Agent 目录。                                                            |
| DSH 徽章技能       | 通过 DSH 技能   | 当模式提供 DSH 技能工具时，可读取 `dsh-badge`。徽章生成尚无 ACP 专项验收。                                                                         |
| 电脑操作           | 尚未验证        | 宿主提供 macOS 和 Windows 驱动，也可将 CUA 暴露为独立的 MCP 服务。ACP 驱动真实应用的流程尚未验收。                                                 |
| LiveShare 会话分享 | 尚未验证        | DSH 管理分享和访问权限。访客在远端续聊、审批及分叉 ACP 私有历史尚未验证。                                                                          |
| 会话时间线         | 待验证          | DSH 提供任务树和进度。ACP 侧尚未单独验收。                                                                                                         |
| 朗读回复           | 待验证          | DSH 使用其语音服务朗读助手回复。                                                                                                                   |
| 连接器与 MCP 设置  | 宿主管理        | 在 DSH 插件页配置。外部 Agent 自身的 MCP 配置仍由该 Agent 管理。                                                                                   |
| Office 预览        | 宿主管理        | DSH 桌面端提供只读文档预览。                                                                                                                       |

**其他可选入口。** Agent Teams 使用会话开关。官方按需安装的 Claude Code、Codex 子代理用于委派任务，与在模型菜单中选择 ACP 主会话是两个入口。

<details>
<summary>需要手动部署的 DSH 实验组件</summary>

| 组件                                           | ACP 范围                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| OAR 子代理                                     | 配置运行时并提供 `subagent_oar` 工具后，可以从 ACP 委派独立任务。具体运行时的端到端流程尚未验证。 |
| Claude Code / Codex 命令钩子、Claude Code Mods | 接入宿主的事件或工具。外部 Agent 自带工具的执行与授权仍由其 CLI 处理。                            |
| 浏览器控制、其他 CUA 驱动                      | 需要宿主单独配置相应运行时。ACP 与各驱动的组合尚未验证。                                          |
| GitHub Webhook                                 | DSH 接收事件并创建会话。Webhook 触发 ACP 任务的完整链路尚未验证。                                 |
| 浏览器 Web Worker 预览                         | 不支持在纯浏览器 Worker 中启动本机 Agent CLI。                                                    |

[alpha.3 实验组件目录](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.3-alpha.3/packages/experimental)

</details>

## 排障与反馈

| 现象                 | 先检查                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| 命令无法启动         | 核对 Agent 可执行文件路径，尝试填写绝对路径。                                                              |
| 登录或认证失败       | 在 Agent CLI 登录，并检查已配置的环境变量。                                                                |
| 旧子代理详情无法打开 | 查看原生恢复提示；不兼容的旧详情会保留在本地记录中并显示错误。                                             |
| 会话提示需要恢复     | 断线后可直接发新消息，插件会自动重试连接原会话。如果仍无法连接，点击输入框上方的「重新连接原会话」可再试。 |

在 **ACP 诊断**中可导出安全摘要 JSON；其中不含消息正文、命令、路径、原始会话 ID 或 ACP 凭据。DSH 原生会话日志 ZIP 可能含提示词、工具参数、文件路径和附件；分享前请检查并移除敏感信息。

需要求助时，向 [Issue](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues) 附上错误编号、DSH/插件版本和已脱敏的日志片段。本版的技术边界见[原生复用说明](docs/native-reuse.md)。
