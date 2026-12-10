# DSH-ACP-ADAPTER

[English](README.en.md)

在 DSH 中使用 ACP Agent，沿用原生会话、工具审批和团队协作。

## 安装

在 DSH「关于」查看版本，然后到 **插件 → 添加插件** 粘贴对应的完整包名并启用。只填包名会安装 npm 的 `latest`，可能与宿主不兼容。

**[DSH 0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4)** · [插件发行说明](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.3-alpha.4.4)

```text
@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.4
```

**[DSH 0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)** · [macOS（Apple 芯片）](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.5-mac-arm64.dmg) · [Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.5-win-x64.exe) · [插件发行说明](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.5.7)

```text
@zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7
```

<details>
<summary>命令行和其他安装方式</summary>

以下为 Alpha.4 示例。RC.5 请使用上方对应的版本号。

在**桌面端**，从应用菜单的「管理 dsh 命令…」安装 CLI。退出应用，在新终端运行命令，再打开应用。

```bash
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.4 --save-exact
```

**Web 端**需要 pnpm 和 Node.js。Alpha.4 需要 Node.js 24.22.3–24.x 或 ≥26.13.1，RC.5 需要 ≥24.9.0。

```bash
npx @deepseek-ai/dsh@0.2.3-alpha.4 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.4 --save-exact
```

「添加插件」也接受发行版的 `.tgz` 附件地址或指定标签的 Git 地址。从 Git 安装会在本地构建。

</details>

## 连接 Agent

1. 在运行 DSH 的电脑上安装 Agent CLI，按需登录。
2. 打开 **插件 → ACP 适配器**，从[官方 Agent 目录](https://agentclientprotocol.com/registry)选择 Agent 或手动填写启动命令，并保存，插件会自动检查连接。检查失败时，按提示处理并点击**重新检查**。
3. 新建会话，在模型菜单选择 Agent 和模型。如果 Agent 没有列出模型，选择其当前配置。

常用 Agent 的启动与登录方式：

| Agent                                                      | ACP 命令           | 认证                 |
| ---------------------------------------------------------- | ------------------ | -------------------- |
| Devin                                                      | `devin acp`        | `devin auth login`   |
| CodeBuddy CLI（WorkBuddy Code CLI）                        | `codebuddy --acp`  | `codebuddy`          |
| OpenCode                                                   | `opencode acp`     | 按所选模型服务商配置 |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy acp --login`    |
| Claude                                                     | `claude-agent-acp` | `claude`             |
| Codex                                                      | `codex-acp`        | `codex login`        |

WorkBuddy Code CLI 使用表中的 CodeBuddy CLI 命令。[腾讯 ACP 文档](https://www.codebuddy.cn/docs/cli/acp)

点击模型选择器旁的仪表图标可查看账户信息或打开 Agent 的官方用量指南。

## 选择模式

在标准、创造、PTC 或极简模式的模型菜单中选择 ACP Agent。要通过对话创建插件，选择**创造模式**。ACP 会话的输入框菜单显示 Agent 提供的权限模式或工作模式。

使用 DSH 原生模型时，可在输入框的权限菜单选择 DSH 工具预设。在 ACP 会话中，输入 `/permission` 会提示使用 Agent 菜单。有权限的用户可显式执行 `/permission <preset>` 调整本会话的 DSH 工具沙箱和审批策略。[模式与权限范围](docs/permission-policy.md#会话中的-agent-模式与-dsh-工具权限)

CodeBuddy 和 OpenCode 可以在原会话中切换各自的模型。切换 Agent 或改用 DSH 原生模型时，默认新开会话。要接着做原任务，选择「交接会话」，确认摘要后发送，也可授权新模型查阅交接前的对话记录。

### 后台成员与团队审批

默认由主会话向你询问，ACP 成员在后台按各自的权限规则工作。遇到必须人工确认的操作，后台成员会拒绝或取消该操作、回报原因，仍可继续处理已获授权的工作。

在主会话的「ACP 成员设置」可切换为全队后台运行，或允许成员向你询问。全局默认值在 **插件详情 → 委派与团队** 中设置。[成员模式与权限规则](docs/permission-policy.md)

## 使用会话

- **排队与停止**。运行中按 Enter 可将下一条消息加入队列。点击「停止」取消当前轮次。
- **审批**。点击输入框的审批徽章查看命令、文件操作和审批结果。符合条件的 Devin 和 OpenCode 会话可在插件详情启用 AI 审批。[支持范围与设置](docs/permission-policy.md#ai-审批)
- **团队任务**。在会话中开启 **Agent Teams** 来共享任务，在主会话查看成员进度和待处理的审批。

<details>
<summary>查看实际会话示例（早期版本界面）</summary>

![Agent 在 DSH 原生会话中的操作示例](assets/readme/acp-session.zh-CN.png)

![DSH 原生审批卡](assets/readme/acp-permission.zh-CN.png)

![子代理只读详情](assets/readme/acp-subagent.zh-CN.png)

![ACP 诊断记录](assets/readme/acp-diagnostics.zh-CN.png)

</details>

## DSH 实验性功能与 ACP

适用于 DSH `0.2.3-alpha.4`。调用工具还需要当前模式开放该工具，并且 Agent 可以使用它。[官方实验性插件清单](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/packages/util/official-bundles/src/plugin-manager.ts)

<details>
<summary>展开实验性功能支持表</summary>

| DSH 功能                                       | ACP 支持情况         | 使用范围                                                                                                                                                                                               |
| ---------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 语音输入                                       | 支持                 | 转写结果先进入草稿。选择本地识别器可在本机转写。使用 DeepSeek 云端识别会发送录音并计费。                                                                                                               |
| 朗读回复                                       | 支持                 | 可朗读已完成的 ACP 回复。使用 DeepSeek 云端语音时，提交朗读的文字按字符计费。                                                                                                                          |
| 思考过程翻译                                   | 支持                 | 展开 Agent 已上报的思考内容，可查看译文或原文。                                                                                                                                                        |
| 会话搜索                                       | 支持                 | 启用搜索工具后，Agent 可以检索当前工作区获准访问的历史，包括从空白会话发起搜索。                                                                                                                       |
| 持久终端                                       | 支持                 | Agent 可运行和中断 DSH 终端命令，默认可只读查看你在本会话打开的终端。Agent 自带终端单独管理。                                                                                                          |
| Ralph 循环                                     | 支持                 | 每轮新建 ACP 子会话，接收任务交接信息。可以取消。                                                                                                                                                      |
| 开发者工具与统计                               | 部分支持             | 可查看 DSH 记录的轮次和用量。缺少数据时，合计可能显示为零，不能据此判断实际费用。                                                                                                                      |
| DeepSeek 会话导入                              | 部分支持             | 可查看导入的记录。选用 ACP 时另开空白会话，保留原历史和草稿。                                                                                                                                          |
| 变更请求与工作树                               | 部分支持             | 可查看 GitHub PR 和 GitLab MR。从 Agent 自带终端推送后，若分支已设置上游跟踪分支，可刷新 Forge 面板查找。                                                                                              |
| Git 工作树工具                                 | 有条件               | 运行中的已绑定会话可在 Agent 支持分叉时切换目录。若目录已被其他操作改变，可在会话空闲时切回原目录，再尝试重新连接原会话。                                                                              |
| 自动授权审查                                   | 原生同模型审查不可用 | DSH 无法用当前 ACP 模型完成原生工具审查。本地 macOS/Linux 的 Devin 和 OpenCode 可按[支持范围](docs/permission-policy.md#ai-审批)使用插件 AI 审批。                                                     |
| 随对话更新标题                                 | 需指定模型           | 在 DSH 标题服务中同时指定可用的原生提供方和模型，即可为 ACP 会话生成标题。                                                                                                                             |
| 自定义插件索引                                 | 支持                 | 在 DSH「发现」页浏览和安装插件。创造模式的 Agent 也可通过 `plugin_market` 查询索引。                                                                                                                   |
| DSH 徽章技能                                   | 支持读取             | 有技能工具的模式可读取 `dsh-badge`、官方 Markdown 示例和随包图片。                                                                                                                                     |
| 电脑操作                                       | 部分验证             | macOS 驱动可读取窗口并截图。PTC 使用 `run_code` 的 `cua`，其他模式使用 `cua_run_code`。Windows CI 的普通用户无权访问 Explorer，窗口截图待实机验证。ACP 自主操作应用也待验证。                          |
| 独立 Computer Use MCP                          | 需单独配置           | 使用官方 stdio MCP 配置接入外部客户端。安装适配器后，仍需在所用客户端配置此服务。                                                                                                                      |
| LiveShare 会话分享                             | ACP 访客操作待验证   | DSH 的「查看」档可接受受限输入。跨分享服务的 ACP 访客续聊、审批、分叉和 Agent 自带工具的权限仍待验证。                                                                                                 |
| 会话时间线                                     | 任务树可用           | 可创建任务、更新和查看进度。定时报告可能把 ACP 工具活动记为「无活动」。可关闭「生成定时报告」，继续使用任务树。                                                                                        |
| 连接器与 MCP 设置                              | 支持宿主工具         | 在 DSH 中配置。启用后可供 ACP 调用。停用后同一会话下一轮会移除该工具。第三方服务的登录和权限各自配置。                                                                                                 |
| Office 只读预览                                | 宿主管理             | macOS 和 Windows 上的 DSH Web 侧栏已验证 DOCX、XLSX、PPTX 只读预览。macOS 还可缩放 DOCX。重启后若 PPTX 停在渲染中，可在新窗口打开。                                                                    |
| `/side` 侧聊                                   | 需支持分叉           | 要在侧聊继续对话，Agent 须支持会话分叉。从空闲父会话最近一条已完成的 ACP 回复开启侧聊。                                                                                                                |
| 会话续跑                                       | 需启用               | 启用后，宿主可在重启后为中断的普通会话发送一条新的继续消息。子代理由父会话管理。先前 ACP 操作的执行结果仍按原有记录核对。                                                                              |
| IM 即时通讯                                    | 需配置机器人         | 飞书/Lark 或显式启用的 QQ 需配置机器人及来源权限。匹配的聊天默认共用分派会话。默认分派器在运行中断线后，可用同一聊天和线程的新授权消息接回原 Agent 会话。旧请求不会重发。向平台回发需允许 `im_reply`。 |
| GitHub Webhook                                 | 支持签名投递         | 已验证签名投递可按规则创建 ACP 会话并在 DSH 中获得回复。向 GitHub 回帖需要单独配置。                                                                                                                   |
| 本地与 SSH 执行环境                            | 支持宿主工具         | 接入该服务的 DSH 工具可在所选机器执行。选择 SSH 不会迁移本地 Agent 的进程、登录或会话。                                                                                                                |
| Agent Teams、Claude Code / Codex 子代理        | 支持委派             | Teams 使用会话内开关，可在父会话处理成员审批。独立子代理可按需安装，用来委派任务。                                                                                                                     |
| OAR 子代理                                     | 需配置运行时         | 配置运行时并开放 `subagent_oar` 后可委派任务。各运行时组合尚未逐个验证。                                                                                                                               |
| Claude Code / Codex 命令钩子、Claude Code Mods | 支持 DSH 事件和工具  | 可接入 DSH 的事件或工具。Agent 自带工具的执行和授权由其 CLI 管理。                                                                                                                                     |
| 浏览器控制与其他电脑操作驱动                   | 待逐项验证           | 需要分别配置驱动、运行时和权限。各驱动的 ACP 实机交互尚未逐个验证。                                                                                                                                    |
| Web Worker 和模拟模型                          | 宿主功能             | 纯浏览器 Worker 无法启动本机 Agent CLI。模拟模型用于测试宿主流程。                                                                                                                                     |

[alpha.4 实验组件目录](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.3-alpha.4/packages/experimental)

</details>

## 排障与反馈

新建的 ACP 插件库会自动压缩能节省空间的大详情。要整理已有库或回收空闲空间，打开 **插件详情 → ACP 插件存储 → 下次启动时整理**，退出使用同一存储的 DSH 实例，再重新打开。新建库或已转换的旧库在降级到不支持压缩的旧插件前，需要先[还原存储格式](docs/storage-maintenance.md)。

如果 DSH 能将未确认的投递对应到原消息，该消息下方会显示「查看送达状态」。点击可查看原会话的恢复详情。

升级 DSH 后如果插件入口消失，可以在 DSH 原生 Creator 会话中请它使用 `dsh-upgrade-plugin` 检查插件。Creator 会检查整包和单个插件的状态。若某一行显示停用，请一并提供 DSH 启动日志，以便区分用户主动关闭和宿主因版本不兼容停用。请安装与当前 DSH 精确对应的适配器版本。

| 现象                 | 先检查                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 命令无法启动         | 核对 Agent 可执行文件路径，尝试填写绝对路径。                                                                    |
| 登录或认证失败       | 在 Agent CLI 登录，并检查已配置的环境变量。                                                                      |
| 旧子代理详情无法打开 | 查看原生恢复提示。不兼容的旧详情会保留在本地记录中并显示错误。                                                   |
| 会话提示需要恢复     | 在桌面对话中可直接发新消息，插件会自动重试连接原会话。如果仍无法连接，点击输入框上方的「重新连接原会话」可再试。 |

在 **ACP 诊断**中可导出安全摘要 JSON；其中不含消息正文、命令、路径、原始会话 ID 或 ACP 凭据。DSH 原生会话日志 ZIP 可能含提示词、工具参数、文件路径和附件；分享前请检查并移除敏感信息。

需要求助时，向 [Issue](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues) 附上错误编号、DSH/插件版本和已脱敏的日志片段。本版的技术边界见[原生复用说明](docs/native-reuse.md)。
