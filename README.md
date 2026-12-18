# DSH-ACP-ADAPTER

[English](README.en.md)

在 DSH 中连接 ACP Agent，使用原生会话、工具审批和团队协作。

## 安装

在 DSH「关于」中查看版本。将下表中匹配的完整包名粘贴到 **插件 → 添加插件**，安装后启用。省略版本号会安装 npm 的 `latest`，可能与宿主不兼容。

| DSH 版本                                                                                         | 可直接安装的插件                             | 发行说明                                                                                      |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-alpha.1) | `@zaimokuza/dsh-acp-adapter@0.3.0-alpha.1.1` | [Alpha](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.3.0-alpha.1.1) |
| [0.3.0-rc.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4)       | `@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.1`    | [RC](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.3.0-rc.4.1)       |

**已安装 RC 的用户**可在插件详情中展开「版本」，勾选「显示预发布版本」，再点目标版本右侧的「更新」。顶部推荐只包含正式版。仍使用较早宿主时，请保留对应版本。DSH RC.3 使用 [0.3.0-rc.3.2](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.3.0-rc.3.2)，RC.2 使用 [0.3.0-rc.2.2](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.3.0-rc.2.2)，RC.1 使用 [0.3.0-rc.1.5](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.3.0-rc.1.5)。

**升级到 DSH RC.4 前**，如果默认模式仍为独立的 **ACP** 预设，请先在「设置 → Agent 预设 → 标准模式」中点击「设为新任务默认」。已升级后遇到 `Unknown agent preset: acp-adapter` 也可以这样恢复新建任务。RC.4 适配器保留旧预设会话的记录，但这些会话只能在[兼容的旧版本](docs/native-reuse.md#agent-差异与旧版预设)中继续。通过原生模式的模型菜单选择 Agent 的会话不受影响。

升级前退出 DSH，备份配置和数据目录。新宿主会跳过不兼容的旧插件。安装匹配版本后重启，再打开原会话。

**仅保存旧版 SSH 环境的会话会在本机执行。** 要远程运行支持 SSH 的 DSH 工具，请先[启用主机选项](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/experimental/client-ui-exec-host/README.zh.md#use-this-package)，再新建会话并选择主机和目录。Agent 进程、登录和自带工具沿用原配置。[宿主迁移说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-rename/guide.zh.md)

<details>
<summary>命令行安装与桌面下载</summary>

以下示例使用上表中已发布的 RC。安装 Alpha 时，请同时替换上表中的 DSH 版本和插件版本。若已下载插件发行页中的 `.tgz`，也可用其绝对路径替换插件包名。

**桌面端**在应用菜单的「管理 dsh 命令…」安装 CLI，完全退出应用，运行以下命令后再打开应用。

```sh
dsh plugin --profile desktop add @zaimokuza/dsh-acp-adapter@0.3.0-rc.4.1 --save-exact
```

**Web 端**需要 pnpm 和 Node.js 24.22.3–24.x 或 ≥26.13.1。

```sh
npx @deepseek-ai/dsh@0.3.0-rc.4 plugin --profile web add @zaimokuza/dsh-acp-adapter@0.3.0-rc.4.1 --save-exact
```

DSH 0.3.0-rc.4 桌面下载 · [macOS（Apple 芯片）](https://download.deepseek.com/dsh-desk/bin/mac-arm64/stable/deepseek-harness-0.3.0-rc.4-mac-arm64.dmg) · [Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.4-win-x64.exe)

</details>

<details>
<summary>本地试装候选包 0.3.0-rc.4.2</summary>

`@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.2` 仅适用于 DSH `0.3.0-rc.4`。试装时，将示例路径替换为本地候选包的绝对路径，按使用环境选择一条命令。

```sh
dsh plugin --profile desktop add "/path/to/zaimokuza-dsh-acp-adapter-0.3.0-rc.4.2.tgz" --save-exact
npx @deepseek-ai/dsh@0.3.0-rc.4 plugin --profile web add "/path/to/zaimokuza-dsh-acp-adapter-0.3.0-rc.4.2.tgz" --save-exact
```

</details>

## 连接 Agent

1. 在运行 DSH 的电脑上安装 Agent CLI，按需登录。
2. 打开 **插件 → ACP 适配器**，从[官方 Agent 目录](https://agentclientprotocol.com/registry)选择 Agent，或手动填写启动命令。保存后插件会检查连接。若检查失败，按提示处理并点击**重新检查**。
3. 新建会话，在模型菜单选择 Agent 和模型。可选模型超过 4 个时，用搜索框按名称或 ID 筛选。如果连接成功但 Agent 没有列出模型，选择「Agent 当前配置」。

模型名前的图标表示提供该模型的 Agent。窗口较窄时，图标会移到输入框左下角的设置入口。打开菜单可查看完整选项。未知 Agent 使用通用终端图标。

额度条和套餐入口见[查看账户与用量](#查看账户与用量)。

以下六项在目录中标为「已验证适配」。具体能力取决于 CLI 版本、平台和账号。

| Agent                                                      | ACP 命令           | 认证                 |
| ---------------------------------------------------------- | ------------------ | -------------------- |
| Devin                                                      | `devin acp`        | `devin auth login`   |
| CodeBuddy CLI（WorkBuddy Code CLI）                        | `codebuddy --acp`  | `codebuddy`          |
| OpenCode                                                   | `opencode acp`     | 按所选模型服务商配置 |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy acp --login`    |
| Claude                                                     | `claude-agent-acp` | `claude`             |
| Codex                                                      | `codex-acp`        | `codex login`        |

WorkBuddy Code CLI 与 CodeBuddy 共用入口。WorkBuddy 桌面内嵌程序和云任务 API 有各自的接入方式。[腾讯 ACP 文档](https://www.codebuddy.cn/docs/cli/acp)

Qwen Code 可从未验证目录尝试通用 ACP 连接。[迁移旧配置](docs/agent-compatibility.md#qwen-code-旧配置)

### 查看账户与用量

有账户查询和设置修改权限时，点击输入框左下角的额度条或仪表图标，可立即查看套餐、其他时段、更新时间和重置时间。插件详情页在展开对应 Agent 的账户信息时才查询用量。

从 `0.3.0-rc.1.4` 起，Devin 和 Codex 的本机文件登录通过核实后，输入框可见时自动查询额度，每 5 分钟或在更早的重置时刷新。页面隐藏时暂停，返回时只补查已到期的数据。

额度条显示当前模型适用的最短时段，个人席位用尽时优先显示零。更新时可显示同一登录的上次结果，最长 10 分钟，任一时段重置则提前失效。无法确认的额度保留仪表图标。

- **Devin** · 宿主用本机标准 CLI 登录向 Devin 查询每日、每周剩余比例和按需余额（美元）。仅展示当前套餐返回的数据。也可到 [Devin 用量页](https://app.devin.ai/settings/usage) 核对。
- **Codex、Antigravity、Claude Agent** · 显示当前 CLI 可核实的订阅额度和重置时间。Claude 自定义服务、API 密钥等配置请查看对应服务商。
- **OpenCode** · 在设置或选择 Go 模型后的输入框中查看本机 Console 登录的 Go 额度。其他模型使用对应供应商的指南。
- **CodeBuddy、GitHub Copilot** · 分别提供套餐页和用量指南。打开网页后请核对登录账户。

## 选择模式与权限

日常任务用**标准模式**，通过对话创建插件用**创造模式**。在 **设置 → 通用设置** 开启**代码工作工具**后，可在新会话中选择 PTC 或极简模式。

- 选择 Agent 声明的会话选项后，左下角显示确认值，例如 **Smart · Fast**。Speed 随模型变化，切换模型后以新的声明为准。首轮预选在连接后核实。
- **Agent 权限**在输入框的模式菜单中调整。首次发送前可预选探测到的模式。Agent 决定哪些自带工具和 MCP 调用需要询问。
- **DSH 工具**通过 MCP 提供给 Agent。即使同意了 Agent 的请求，DSH 仍会检查工具、参数和沙箱。具备权限时，可用 `/permission <preset>` 更改本会话的 DSH 工具策略。[权限范围与项目授权](docs/permission-policy.md)
- 若每次询问都需要**人工确认**，请关闭 AI 审批，并核对 Agent 的原生模式。在 macOS 和 Linux 上，部分本机 Devin、OpenCode 配置可在插件详情启用独立审查，可能消耗模型用量。[AI 审批范围](docs/permission-policy.md#ai-审批)

## 使用会话

以下入口适用于 DSH 0.3.0-rc.4。发送前请核对 Agent 和工作区。消息、附件和引用的聊天内容可能会交给该 Agent 及其模型服务。

- **切换模型**时，CodeBuddy 和 OpenCode 主会话可在同一配置内原地切换，前提是插件能核验当前 Agent、可选模型和会话恢复能力。更换 Agent 或切回原生模型时，默认选项是「新建空白会话」。如需接续任务，选「交接会话」，发送前核对摘要和历史访问选项。[会话工具与授权](docs/permission-policy.md#会话工具)
- 在 Web 或桌面端打开 **设置 → 通用设置 → 数据管理 → 导入 DeepSeek 会话**。选原生模型可沿用历史续聊。若默认模型是 ACP，导入后可点「新建独立会话」。手动切换到 ACP 时，选「新建空白会话」。两者都保留原聊天和草稿。
- 打开输入框中显示当前模式或「会话」的菜单，点 **Agent 命令** 查阅当前连接公布的命令，可按命令名、说明或参数搜索。输入框里的同名命令可能由 DSH 处理。启用 AI 审批并有审计读取权限时，连接后可点击徽章查看近期审批。
- 运行中按 **Enter** 默认排队。若已将「繁忙时的发送行为」改为「插话发送」，用 **Cmd/Ctrl+Enter** 排队。若 Agent 无法在运行中接收消息，插话可能中断当前请求。草稿为空时可点「停止生成」。
- Codex 的多份计划可分别展开，实施时按 Agent 的审批请求决定。

### 团队协作

- 在主会话的 **会话面板** 查看成员和后台任务。点击成员进入聊天，或用行末的「在侧边栏打开」并排查看。开启 **Agent Teams** 后可共享任务。
- 在 **插件 → 子智能体** 设置全局默认模型。允许 Agent 选择模型后，它可为单次委派从授权列表中选择模型。
- 在主会话的 **选择模型 → 子智能体 → 需要人工时** 调整本会话的询问方式。默认仅主会话可询问，后台 ACP 成员会拒绝或取消需要人工确认的步骤并报告原因。有权中断正在运行的成员时，同一菜单会显示「中断所有运行中的成员」。[团队审批与恢复默认值](docs/permission-policy.md#团队范围与后台运行)

在 macOS 和 Windows 上，DSH RC.3 默认启用**自动电脑操作**，已手动关闭的配置仍然有效。可在 **插件 → 内置插件配置** 中调整。首次使用提示和应用授权是两个步骤，阅读提示后仍需决定是否允许访问。独立 MCP 服务器使用 `dsh --profile cua-mcp`。

内置聊天模式只向 Agent 提供当前可用的 DSH 网页搜索和抓取工具。这不限制 Agent 自带的工具或进程工作目录。

## DSH 实验性功能与 ACP

<details>
<summary>查看 19 项官方实验性功能的使用条件和限制</summary>

按 [DSH 0.3.0-rc.4 的插件清单](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/util/official-bundles/src/plugin-manager.ts)归类。多数功能可在 **插件** 或 **插件 → 更多** 中开启。工具类功能还需当前模式开放，且 Agent 能通过 MCP 调用。具体验证场景见[测试指南](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/test/e2e/README.md)。

| 功能                              | 在 ACP 会话中                              | 使用条件与限制                                                                                                            |
| --------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| 语音输入、语音朗读                | 转写到草稿，朗读已完成的回复               | 可选本机转写。云端识别上传录音，朗读上传文字，均由 DeepSeek 计费。                                                        |
| 思考过程机器翻译                  | 翻译展开的思考内容                         | 所选翻译服务会收到 Agent 上报并由你展开的思考原文。                                                                       |
| 开发者工具                        | 会话诊断与统计                             | 统计合计中的零可能表示 ACP 用量未知。上下文占用不能换算为用量。宿主 `fetch` 日志默认未脱敏，分享前请检查。                |
| Office 只读预览                   | 桌面端预览文件                             | 仅适用于支持原生渲染的桌面环境。不会向 Agent 添加工具。                                                                   |
| 连接器                            | 管理账号和 MCP 服务器                      | 活动记录会保留 MCP 服务名，方便区分同名工具。关闭管理页不影响服务，请单独停用连接器或服务器。                             |
| 自定义插件索引、DSH 徽章技能      | 在「发现」中安装插件，按需加载 `dsh-badge` | 创造模式可使用 `plugin_market`。徽章需要当前模式提供 DSH 技能加载能力。                                                   |
| 会话搜索                          | 检索工作区历史                             | 共享对话只可查本会话或所有参与者可读的单一会话事件。在「添加插件」中输入 `@deepseek-ai/dsh-experimental-session-search`。 |
| 持久终端                          | 运行和中断终端命令                         | 接管后 Agent 仍可读，交还后才可写或发信号。设置 `readUserTerminals: false` 可阻止读取你自己创建的终端。                   |
| 时间线                            | 由 Agent 通过时间线工具维护任务树          | 有活动任务树时，默认收起 ACP 待办。报告不统计 Agent 自有工具。ACP 模型无法生成定时报告。                                  |
| 自动授权审查、随对话更新的标题    | **不支持**用当前 ACP 模型执行              | DSH 审查失败会阻止工具，请改为人工审批。自动标题需另配原生提供方和模型，会发送用户提示词并可能计费。                      |
| 会话续跑                          | 重启后可发送新的继续消息                   | 排队和送达分开显示。上次派发结果不明时请先核对。手动输入优先，继续调用可能计费。                                          |
| Ralph 循环                        | 每轮新建 ACP 子会话，传递交接内容          | 在「添加插件」中输入 `@deepseek-ai/dsh-experimental-ralph-bundle`。                                                       |
| 变更请求与工作树、独立 Git 工作树 | 查看关联的 PR 或 MR，在工作树中开始会话    | 已打开的面板会在本地 DSH Shell 成功切分支或推送后复查仓库。已绑定会话切换工作树需支持 `session/fork`。                    |
| 主机                              | 为支持 SSH 的 DSH 工具选择执行主机         | 在 profile 中启用后新建会话。不会迁移 Agent 进程和自带工具。                                                              |
| LiveShare 会话分享                | 需配置分享服务和访问范围                   | 访客无法直接驱动 ACP，包括分叉会话。外部 Agent 自带工具不受 DSH 访客策略约束，请由所有者在本地发起。                      |

配置指南 · [主机](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/experimental/client-ui-exec-host/README.zh.md#use-this-package) · [电脑操作 MCP 服务器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/computer-use/cua-mcp/README.zh.md#use-this-package) · [LiveShare 会话分享](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/experimental/liveshare/README.zh.md#default-visibility-and-enabling)

**其他可选扩展**

- 安装侧栏对话扩展后，在空闲会话用 `/side` 从最新进度打开侧栏对话，或在较早的回复处分叉。两者都需 Agent 支持相应的分叉位置。
- IM 机器人需配置消息来源和回帖权限。断线后，可用同一聊天和线程中的新授权消息续聊。
- 签名的 GitHub Webhook 可按规则创建会话，回帖需单独授权。
- DSH 钩子只约束经过 DSH 的操作。

</details>

## 排障与反馈

| 现象                   | 先检查                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| 升级后找不到插件       | 核对宿主与插件的精确版本。可让 DSH 原生创造模式用 `dsh-upgrade-plugin` 检查启动日志和停用原因。 |
| 命令无法启动或认证失败 | 使用可执行文件的绝对路径，在 Agent CLI 登录并检查环境变量。                                     |
| 会话断线               | 在桌面聊天中发新消息会尝试重连原会话。失败后可点击输入框上方的「重新连接原会话」。              |
| 操作结果不确定         | 如原消息下方显示「查看送达状态」，先核对结果再决定是否重试，避免重复执行。                      |

**恢复会话后提示无法确认模型**

在 CodeBuddy 或 OpenCode 会话中，如果输入框上方提示消息未发送并要求确认模型，请先核对模型名，再点击「重新连接并确认模型」。插件会在原会话中按需切换到这个模型并核对结果，不会发出消息。确认成功后，再点击「重新发送未送达的消息」。

如果无法确认，可以在模型菜单中为同一 Agent 选择另一个可用模型。重发将使用新模型，费用可能不同。若已重置 Agent 上下文、消息已送达或送达状态不明，请勿重发。

**修改启动参数后续聊**

同一本机 Agent 配置只改普通参数、包装脚本路径或环境变量，且账号、服务地址、状态目录和工作区等执行目标未变时，可在原聊天发送新消息。插件优先接回原 Agent 会话。若 Agent 明确不支持恢复，插件可在核实授权后另建 Agent 会话，带入最多四组已完成的问答，并在时间线提示。结果未知的旧请求不会自动重发。

**回收存储空间**

在 **插件详情 → 插件维护 → ACP 插件存储 → 下次启动时整理** 安排整理，退出共享该库的所有 DSH 实例后重新打开。整理保留工具历史和审批记录。回退旧版前请核对[存储还原步骤](docs/storage-maintenance.md)和配套的 DSH 版本。

**查看记录和导出摘要**

在已建立的 ACP 会话中，点击标题栏的 **更多操作 → 排障与反馈**。输入栏出现恢复提示时，也可以点提示旁的 **排障**。请先看上次刷新时的状态和时间，再核对历史异常。搜索仅覆盖已加载的记录，可点击 **加载更早记录** 扩大范围。查看记录不会重发消息或处理审批。

选择 **导出安全摘要**，核对范围后点 **下载 JSON**。默认导出最近记录，也可从头开始。审计记录和活动修订各最多 5,000 条，搜索和筛选不影响导出。文件只下载到本机。**复制技术详情** 可能包含命令和路径，DSH 原生会话 ZIP 还可能包含消息、工具参数和附件。分享前请检查并脱敏。[反馈问题](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues)时请附上错误编号和版本号。

## 扩展与维护

[组织审批策略](docs/policy-plugins.md) · [适配 Agent](docs/agent-compatibility.md) · [DSH 与 ACP 的职责划分](docs/native-reuse.md) · [发布与回退](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/docs/releasing.md)
