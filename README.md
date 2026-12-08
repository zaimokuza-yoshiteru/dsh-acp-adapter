# DSH-ACP-ADAPTER

[English](README.en.md)

在 DSH 中使用 ACP Agent，沿用原生会话、工具审批和团队协作。

## 安装

在 DSH 桌面端的「关于」中查看版本。在 **插件 → 添加插件** 中粘贴同一行的完整包名，出现提示时选择 **立即启用**。也可以在创造模式中请 DSH 安装并启用表中的完整包名。表中的 Node.js 要求适用于 Web 命令行；桌面版使用内置运行时。

| DSH 宿主                                                                                         | 可直接粘贴的插件包名                         | Web 所需 Node.js         | 插件 npm 渠道 | 插件发行说明                                                                                             |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------- | ------------------------ | ------------- | -------------------------------------------------------------------------------------------------------- |
| [0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4) | `@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.1` | 24.22.3–24.x 或 ≥26.13.1 | `alpha`       | [v0.2.3-alpha.4.1](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.3-alpha.4.1) |
| [0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3) | `@zaimokuza/dsh-acp-adapter@0.2.3-alpha.3.4` | 24.22.3–24.x 或 ≥26.13.1 | 历史 alpha    | [v0.2.3-alpha.3.4](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.3-alpha.3.4) |
| [0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)       | `@zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7`    | `>=24.9.0`               | `next`        | [v0.2.2-rc.5.7](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.5.7)       |
| [0.2.2-rc.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.4)       | `@zaimokuza/dsh-acp-adapter@0.2.2-rc.4.1`    | `>=24.9.0`               | 历史 RC       | [v0.2.2-rc.4.1](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.4.1)       |

**安装时请写全插件版本号。** 截至 2026 年 12 月 8 日，DSH 的 `latest` 和 `next` 都指向 `0.2.2-rc.5`，`alpha` 指向 `0.2.3-alpha.4`。插件的 `next` 和 `alpha` 有对应发行版，仅填写插件包名却会选中它自己的 `latest`，即 `0.1.0-rc.10`。DSH `0.2.3-alpha.4` 能安装这个包，但启动时无法激活它的 Agent 循环。已经安装旧版时，在插件管理器的版本列表选择匹配版本，或执行下方的精确版本命令，然后重启宿主。注册表中没有声明适配 DSH `0.2.3-alpha.1` 或 `0.2.3-alpha.2` 的插件版本。更早的发行版可查插件包的 `engines.dsh` 字段。[插件注册表](https://registry.npmjs.org/@zaimokuza%2fdsh-acp-adapter) · [DSH 注册表](https://registry.npmjs.org/@deepseek-ai%2fdsh)

表中配对来自已发布适配包的 `engines.dsh`。本分支面向 DSH `0.2.3-alpha.4`，npm 兼容性 CI 覆盖 Ubuntu、macOS 和 Windows。历史行列出对应发行包。[兼容性工作流](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/0.2.3-alpha/.github/workflows/ci.yml)

下文介绍 DSH `0.2.3-alpha.4`。安装桌面客户端时，可从对应宿主的发行页面选择当前平台。[macOS Apple 芯片（RC.5）](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.5-mac-arm64.dmg) · [Windows x64（RC.5）](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.5-win-x64.exe) · [Alpha.3 macOS Apple 芯片](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.3-alpha.3-mac-arm64.dmg) · [Alpha.3 Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.3-alpha.3-win-x64.exe)

<details>
<summary>通过命令行、Git 或压缩包安装</summary>

桌面版先从应用菜单的「管理 dsh 命令…」安装命令，退出应用后在新终端执行，完成后重新打开应用。Web 版请将 pnpm 加入 PATH。表中四个宿主发行标签的源码使用 pnpm 11.28.5，本插件源码构建和打包使用 pnpm 10.7.0。[宿主工具链](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/package.json) · [插件工具链](package.json)

**DSH 0.2.2-rc.5**

桌面版

```bash
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7 --save-exact
```

Web

```bash
npx @deepseek-ai/dsh@0.2.2-rc.5 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7 --save-exact
```

**DSH 0.2.3-alpha.4**

桌面版

```bash
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.1 --save-exact
```

Web

```bash
npx @deepseek-ai/dsh@0.2.3-alpha.4 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.1 --save-exact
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

开发分支可在插件仓库运行 `pnpm pack`，再用 `engines.dsh` 对应的宿主执行 `dsh plugin --profile web add ./<压缩包名>.tgz --save-exact`。

</details>

更新时在插件管理器中手动选择与 DSH 匹配的预发布版本。若提示重启，等当前任务结束后重启桌面应用，或重启 Web 服务并刷新页面。卸载插件会保留 Agent CLI 及其登录状态。

## 连接 Agent

1. 在运行 DSH 的电脑上安装 Agent CLI，按需登录。
2. 打开 **插件 → ACP 适配器**，从[官方 Agent 目录](https://agentclientprotocol.com/registry)选择 Agent 或手动填写启动命令，并保存，插件会自动检查连接。检查失败时，按提示处理并点击**重新检查**。
3. 新建会话，在模型菜单选择 Agent 和模型。如果 Agent 没有列出模型，选择其当前配置。

常用 Agent 的启动与登录方式：

| Agent                                                      | ACP 命令           | 认证                 |
| ---------------------------------------------------------- | ------------------ | -------------------- |
| Devin（CI 实测 3000.14.30821）                             | `devin acp`        | `devin auth login`   |
| CodeBuddy CLI（WorkBuddy Code CLI）                        | `codebuddy --acp`  | `codebuddy`          |
| OpenCode                                                   | `opencode acp`     | 按所选模型服务商配置 |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy acp --login`    |
| Claude                                                     | `claude-agent-acp` | `claude`             |
| Codex                                                      | `codex-acp`        | `codex login`        |
| Qwen Code                                                  | `qwen --acp`       | `qwen`               |

腾讯的 WorkBuddy Code CLI 使用公开命令 `codebuddy --acp`。本插件已用该命令验证会话。WorkBuddy 桌面内置进程及云任务未单独验证。[腾讯 ACP 文档](https://www.codebuddy.cn/docs/cli/acp)

点击模型选择器旁的仪表图标可刷新当前 Agent 的账户信息。编辑消息时可以保持面板打开，再点图标或关闭按钮即可收起。Codex 分别显示套餐、点数和各周期剩余额度，Devin 显示套餐，macOS 上的 Antigravity 显示配额，并在 CLI 提供时显示套餐名称。插件详情也有相同入口。CodeBuddy CLI、Claude、Qwen、OpenCode 和 GitHub Copilot 提供官方用量指南。

## 选择模式

在 DSH 的标准、创造、PTC 或极简模式中，从模型菜单选择 ACP Agent 即可开始对话。需要通过对话创建插件时，选择**创造模式**。

如果你有旧版专用 ACP 模式的会话，升级后可以继续使用。移入旧记录后如需恢复该模式，可在插件详情中启用「旧 ACP 模式」。DSH 桥接工具的权限可以在输入框的权限菜单中调整。

Agent 设置菜单只列出当前 Agent 提供的选项。首条消息发送前可以预选已发现的权限或工作模式，Agent 确认后才会收到消息。想把常用选项放在输入框旁，可以在插件详情打开「展开常用 Agent 设置」。

**在会话中切换模型**。在模型菜单里直接选择 CodeBuddy 或 OpenCode 的具体模型。插件会在发送前向 Agent 核对所选模型。同一个 Agent 的主会话可以换模型接着聊。

切换到另一个 Agent，或在 ACP 与 DSH 原生模型之间切换时，默认在原模式下新建空白会话。原对话和未发送的草稿留在原会话。要让新模型继续之前的工作，选择「交接会话」。原模型会起草摘要，你可以预览、编辑或取消，也可以决定是否允许新模型查阅交接前已完成轮次的用户和助手消息。允许后，新模型可按关键词或发言者查找原文。点击「发送」后，新模型才会收到摘要。

你也可以在主会话让 Agent 用指定模型另开会话。`create_agent_session` 支持已安装的 Agent 和具名模型，传入任务后会在新会话启动首轮。你可以从原会话打开新会话。独立会话不会自动获得原会话的交接历史读取权。另行启用的工作区会话搜索有自己的授权范围。

在插件详情的「会话工具」中，可以分别关闭模型新建会话和交接后的历史查阅。关闭历史查阅后仍可交接摘要。

### 后台成员与团队审批

插件详情的「委派与团队」默认让 ACP 子成员在后台运行，Lead 可以询问用户。成员会先按 Agent 当前模式和已配置的审查规则工作。剩余操作需要人工时，成员拒绝或取消该操作，把原因写入结果。成员仍可完成其他已获授权的工作。打开主会话的「ACP 成员设置」可以为本会话选「整个团队在后台运行」或「Lead 和成员均可询问」，也可以恢复跟随全局设置。设置适用于 ACP Lead 和成员之后发起的请求。其他后端的 Lead 沿用自己的审批机制。

子会话的模型仍可单独指定。希望同一 Agent 配置的成员跟随上级时，开启「同一 Agent 配置的成员沿用上级明确选择的原生模式」。跨配置委派可以在目标 Agent 的高级选项填写原生模式 ID。插件会在成员首轮验证该 ID，成员已明确选择的模式优先。一次性审批仅属于当次调用。

高级选项还可按**准确的项目目录和工具名**启用本机 Agent 的文件工具。请勾选已经验证的原生能力。识别不了启动器、文件后端、工具定义或 DSH 守卫时，DSH 保留自己的入口；标准沙箱也保留 DSH 写入。团队管理、任务板、工作树、附件和其他插件工具继续按 DSH 的会话规则执行。[执行边界与策略接入](docs/permission-policy.md)

在「OpenCode 项目工具授权」中可以给本机 Build 模式选定项目目录和单个 DSH 工具，例如 `todo_write`。插件会验证本机 OpenCode 的权限行为和该工具的来源。无法核实时沿用原生审批，已有 Ask、Deny 和 DSH 执行检查继续生效。

## 使用会话

- **AI 审批**。在插件详情页选择已探测到的模型，可为符合条件的 Devin 和 OpenCode 会话审查工具请求。插件会核对当前工具、模型和独立审查环境。CLI 升级后也按这些条件判断。首次启用后，安全且符合任务的操作仅允许一次。AI 判定应拒绝时会拒绝本次操作并说明原因，也可以设置为先由你确认。信息不足时按 Agent 和会话的审批设置处理。点击输入区的审批徽章，可按行查看当前会话获准或被拒的具体命令与文件操作。展开一行可查看脱敏参数、模型判断、最终答复和拒绝原因。聊天中可展开 AI 允许、拒绝或撤回的记录。[支持范围](docs/permission-policy.md#ai-审批)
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

适用于 DSH `0.2.3-alpha.4`。调用工具还需要当前模式开放该工具，并且 Agent 可以使用它。[官方实验性插件清单](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/packages/util/official-bundles/src/plugin-manager.ts)

| DSH 功能              | ACP 支持情况         | 使用范围                                                                                                                                              |
| --------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 语音输入              | 支持                 | 转写结果先进入草稿。选择本地识别器可在本机转写。使用 DeepSeek 云端识别会发送录音并计费。                                                              |
| 朗读回复              | 支持                 | 可朗读已完成的 ACP 回复。使用 DeepSeek 云端语音时，提交朗读的文字按字符计费。                                                                         |
| 思考过程翻译          | 支持                 | 展开 Agent 已上报的思考内容，可查看译文或原文。                                                                                                       |
| 会话搜索              | 支持                 | 启用搜索工具后，Agent 可以检索当前工作区获准访问的历史，包括从空白会话发起搜索。                                                                      |
| 持久终端              | 支持                 | Agent 可运行和中断 DSH 终端命令，默认可只读查看你在本会话打开的终端。Agent 自带终端单独管理。                                                         |
| Ralph 循环            | 支持                 | 每轮新建 ACP 子会话，接收任务交接信息。可以取消。                                                                                                     |
| 开发者工具与统计      | 部分支持             | 可查看 DSH 记录的轮次和用量。缺少数据时，合计可能显示为零，不能据此判断实际费用。                                                                     |
| DeepSeek 会话导入     | 部分支持             | 可查看导入的记录。选用 ACP 时另开空白会话，保留原历史和草稿。                                                                                         |
| 变更请求与工作树      | 部分支持             | 可查看 GitHub PR 和 GitLab MR。从 Agent 自带终端推送后，若分支已设置上游跟踪分支，可刷新 Forge 面板查找。                                             |
| Git 工作树工具        | 有条件               | 运行中的已绑定会话可在 Agent 支持分叉时切换目录。若目录已被其他操作改变，可在会话空闲时切回原目录，再尝试重新连接原会话。                             |
| 自动授权审查          | 原生同模型审查不可用 | DSH 无法用当前 ACP 模型完成原生工具审查。本地 macOS/Linux 的 Devin 和 OpenCode 可按[支持范围](docs/permission-policy.md#ai-审批)使用插件 AI 审批。    |
| 随对话更新标题        | 需指定模型           | 在 DSH 标题服务中同时指定可用的原生提供方和模型，即可为 ACP 会话生成标题。                                                                            |
| 自定义插件索引        | 支持                 | 在 DSH「发现」页浏览和安装插件。创造模式的 Agent 也可通过 `plugin_market` 查询索引。                                                                  |
| DSH 徽章技能          | 支持读取             | 有技能工具的模式可读取 `dsh-badge`、官方 Markdown 示例和随包图片。                                                                                    |
| 电脑操作              | 部分验证             | macOS 驱动可读取窗口并截图。PTC 使用 `run_code` 的 `cua`，其他模式使用 `cua_run_code`。ACP 操作应用和 Windows 仍待验证。                              |
| 独立 Computer Use MCP | 需单独配置           | 使用官方 stdio MCP 配置接入外部客户端。安装适配器后，仍需在所用客户端配置此服务。                                                                     |
| LiveShare 会话分享    | ACP 访客操作待验证   | DSH 的「查看」档可接受受限输入。跨分享服务的 ACP 访客续聊、审批、分叉和 Agent 自带工具的权限仍待验证。                                                |
| 会话时间线            | 任务树可用           | 可创建任务、更新和查看进度。定时报告可能把 ACP 工具活动记为「无活动」。可关闭「生成定时报告」，继续使用任务树。                                       |
| 连接器与 MCP 设置     | 支持宿主工具         | 在 DSH 中配置。启用后可供 ACP 调用。停用后同一会话下一轮会移除该工具。第三方服务的登录和权限各自配置。                                                |
| Office 只读预览       | 宿主管理             | macOS 侧栏可预览 DOCX、XLSX 和 PPTX，已验证 DOCX 缩放。DSH 单独运行时，重启后切回旧 PPTX 页签也可能停在渲染中。新窗口可打开同一文件。Windows 待实测。 |

<details>
<summary>侧聊与分叉支持、IM 等其他可选功能</summary>

| 功能                                           | ACP 支持范围                                                                                                                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/side` 侧聊                                   | DSH 在当前进度打开侧聊。从侧聊用 ACP 续发时，Agent 须支持 `session/fork`，父会话须空闲，且分支点与最近一条已提交的 ACP 回复一致。                                                                      |
| 会话续跑                                       | 启用后，宿主可在重启后为中断的普通会话发送一条新的继续消息。子代理由父会话管理。先前 ACP 操作的执行结果仍按原有记录核对。                                                                              |
| IM 即时通讯                                    | 飞书/Lark 或显式启用的 QQ 需配置机器人及来源权限。匹配的聊天默认共用分派会话。默认分派器在运行中断线后，可用同一聊天和线程的新授权消息接回原 Agent 会话。旧请求不会重发。向平台回发需允许 `im_reply`。 |
| GitHub Webhook                                 | 已验证签名投递可按规则创建 ACP 会话并在 DSH 中获得回复。向 GitHub 回帖需要单独配置。                                                                                                                   |
| 本地与 SSH 执行环境                            | 接入该服务的 DSH 工具可在所选机器执行。选择 SSH 不会迁移本地 Agent 的进程、登录或会话。                                                                                                                |
| Agent Teams、Claude Code / Codex 子代理        | Teams 使用会话内开关，可在父会话处理成员审批。独立子代理可按需安装，用来委派任务。                                                                                                                     |
| OAR 子代理                                     | 配置运行时并开放 `subagent_oar` 后可委派任务。各运行时组合尚未逐个验证。                                                                                                                               |
| Claude Code / Codex 命令钩子、Claude Code Mods | 可接入 DSH 的事件或工具。Agent 自带工具的执行和授权由其 CLI 管理。                                                                                                                                     |
| 浏览器控制与其他电脑操作驱动                   | 需要分别配置驱动、运行时和权限。各驱动的 ACP 实机交互尚未逐个验证。                                                                                                                                    |
| Web Worker 和模拟模型                          | 纯浏览器 Worker 无法启动本机 Agent CLI。模拟模型用于测试宿主流程。                                                                                                                                     |

**哪些 Agent 可以分叉？** OpenCode 2.3.2 和 Claude Agent ACP 0.70.0 已在 DSH 桌面跑通侧聊，子会话继承了父会话的上下文，重载后仍能续聊。受测的 CodeBuddy 2.161.2 / 2.185.0、Devin 3000.14.30821、Antigravity 1.5.21、Codex ACP 1.6.2、Qwen 0.25.2 和 GitHub Copilot 1.0.101 的 ACP 接口未声明 `session/fork`，因此无法将原会话的上下文复制到分支。恢复原会话和创建空白会话不要求分叉。

[alpha.4 实验组件目录](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.3-alpha.4/packages/experimental)

</details>

## 排障与反馈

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
