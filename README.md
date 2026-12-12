# DSH-ACP-ADAPTER

[English](README.en.md)

在 DSH 中连接 ACP Agent，使用原生会话、工具审批和团队协作。

## 安装

在 DSH「关于」查看宿主版本。在 **插件 → 添加插件** 粘贴对应的完整包名并启用。省略版本号会安装 npm 的 `latest`，可能与宿主不兼容。

| DSH 版本                                                                                         | 可直接安装的插件                             | 发行说明                                                                                      |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [0.2.3-alpha.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.4) | `@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.5` | [Alpha](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.3-alpha.4.5) |
| [0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)       | `@zaimokuza/dsh-acp-adapter@0.2.2-rc.5.7`    | [RC](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases/tag/v0.2.2-rc.5.7)       |

### 试用 DSH 0.3

[DSH 0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-alpha.1) 对应 `@zaimokuza/dsh-acp-adapter@0.3.0-alpha.1.1`。发布前请按下方命令安装本地候选包 `.tgz`，发布后可在「添加插件」中输入这个完整包名。

升级时先退出 DSH，备份并保留原配置和数据目录。新宿主会跳过不兼容的旧插件。安装匹配包后重启，再打开原会话。**旧会话仅保存了旧版 SSH 环境时，DSH 会按本机执行。** 如需远程运行，请新建会话并选择主机和目录。SSH 选择只影响支持它的 DSH 工具，Agent 的进程、登录和自带工具仍沿用原配置。[宿主迁移说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-rename/guide.zh.md)

<details>
<summary>命令行安装与桌面下载</summary>

打开桌面应用，从应用菜单的「管理 dsh 命令…」安装 CLI，然后完全退出应用。下面以 0.3 本地包为例，将路径替换为本地包的完整路径。安装后重新打开应用。

```sh
dsh plugin --profile desktop add "/path/to/zaimokuza-dsh-acp-adapter-0.3.0-alpha.1.1.tgz" --save-exact
```

Web 端先安装 pnpm 和 Node.js。上述两个 Alpha 版本需要 Node.js 24.22.3–24.x 或 ≥26.13.1，RC.5 需要 ≥24.9.0。

```sh
npx @deepseek-ai/dsh@0.3.0-alpha.1 plugin --profile web add "/path/to/zaimokuza-dsh-acp-adapter-0.3.0-alpha.1.1.tgz" --save-exact
```

从 npm 安装时，用已发布的完整包名替换本地路径。Web 命令中的 `@deepseek-ai/dsh` 版本也要与插件匹配。

RC.5 桌面下载 · [macOS（Apple 芯片）](https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.5-mac-arm64.dmg) · [Windows x64](https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.5-win-x64.exe)

</details>

## 连接 Agent

1. 在运行 DSH 的电脑上安装 Agent CLI，按需登录。
2. 打开 **插件 → ACP 适配器**，从[官方 Agent 目录](https://agentclientprotocol.com/registry)选择 Agent 或手动填写启动命令。保存后插件会检查连接。检查失败时，按提示处理并点击**重新检查**。
3. 新建会话，在模型菜单选择 Agent 和模型。如果 Agent 没有列出模型，选择其当前配置。

本版目录将以下六个 Agent 标为已验证。

| Agent                                                      | ACP 命令           | 认证                 |
| ---------------------------------------------------------- | ------------------ | -------------------- |
| Devin                                                      | `devin acp`        | `devin auth login`   |
| CodeBuddy CLI（WorkBuddy Code CLI）                        | `codebuddy --acp`  | `codebuddy`          |
| OpenCode                                                   | `opencode acp`     | 按所选模型服务商配置 |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`          | `agy acp --login`    |
| Claude                                                     | `claude-agent-acp` | `claude`             |
| Codex                                                      | `codex-acp`        | `codex login`        |

WorkBuddy Code CLI 与 CodeBuddy 共用入口。WorkBuddy 桌面内嵌程序和云任务 API 有各自的接入方式。[腾讯 ACP 文档](https://www.codebuddy.cn/docs/cli/acp)

已有 Qwen 配置仍可使用，Qwen 位于未验证目录。点击模型选择器旁的仪表图标可查看账户信息或打开 Agent 的用量指南。

## 选择模式

在标准模式的模型菜单选择 ACP Agent。通过对话创建插件时，选择**创造模式**。要在新会话中使用 PTC 或极简模式，先在 **设置 → 通用设置** 开启**代码工作工具**。

- **Agent 权限**由输入框的 Agent 菜单管理。菜单只显示当前连接提供的选项。Agent 自带工具按它自己的权限执行。
- **DSH 工具**通过 MCP 提供给 Agent。即使已同意 Agent 的请求，DSH 仍会检查工具、参数和沙箱。具备权限的用户可运行 `/permission <preset>` 更改本会话的 DSH 工具策略。[权限范围与项目授权](docs/permission-policy.md)
- 如果每次询问都需要**人工确认**，请关闭 AI 审批，并核对 Agent 的原生模式。在 macOS 和 Linux 上，部分本机 Devin、OpenCode 配置可在插件详情启用独立审查，可能消耗模型用量。[AI 审批范围](docs/permission-policy.md#ai-审批)

## 使用会话

以下入口适用于 DSH 0.3.0-alpha.1。发送前请核对所选 Agent 和工作区。消息、附件及引用的聊天内容可能会交给该 Agent 和它使用的模型服务。

- 在主会话的 **会话面板** 查看成员和后台任务，开启 **Agent Teams** 后还可共享任务。点击成员打开聊天。要并排查看，在主会话的 **选择模型 → 子智能体** 中打开成员侧栏。
- 在 **插件 → 子智能体** 设置全局默认模型。允许 Agent 选择模型后，它可以为单次委派从授权列表中选择模型。
- 在 **选择模型 → 子智能体 → 需要人工时** 设置本会话的询问方式，创建首位成员前就能设置。默认只有主会话可询问。后台成员遇到需人工确认的步骤会拒绝或取消，并报告原因。[团队审批与恢复默认值](docs/permission-policy.md#团队范围与后台运行)
- 在 Web 或桌面端，打开 **设置 → 通用设置 → 数据管理 → 导入 DeepSeek 会话**。选择原生模型可带上导入的历史继续聊天。要使用 ACP，点击「新建独立会话」，原聊天和草稿会保留。
- CodeBuddy 和 OpenCode 可以在原会话中**切换模型**。更换 Agent 或切回原生模型时默认另开会话。要继续原任务，选择「交接会话」，确认摘要后发送，也可授权新模型查阅交接前的对话。
- 在 **Agent 设置 → Agent 命令** 查找当前连接公布的命令。输入框中的同名命令可能由 DSH 处理。点击审批徽章查看命令、文件操作与审批结果。
- 运行中按 **Enter** 可将下一条消息加入队列，点「停止」取消当前轮次。Codex 的多份计划可以分别展开，开始实施时按 Agent 的审批请求决定。

## DSH 实验性功能与 ACP

<details>
<summary>查看可选功能和使用限制</summary>

以 [DSH 0.3.0-alpha.1 的插件清单](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-alpha.1/packages/util/official-bundles/src/plugin-manager.ts) 为准。工具还需当前模式开放，且 Agent 能够调用。

| 功能                     | 使用限制                                                                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 语音输入、朗读、思考翻译 | 可选本机转写。云端语音会上传录音或文字并计费。翻译仅覆盖 Agent 上报的内容。                                                                  |
| 会话搜索、持久终端       | 仅搜索可读记录。Agent 可运行和中断 DSH 终端命令，默认可查看本会话中你打开的终端。                                                            |
| 自动审查、标题、统计     | DSH 原生同模型审查不可用于 ACP。自动标题需另选原生提供方和模型。用量缺失时统计可能显示为零。                                                 |
| 侧聊与工作树             | 选装侧聊后，空闲会话用 `/side` 从最新进度分支。要从较早的回复开始，请在该回复处分叉。两者和已绑定会话中切换工作树都需 Agent 支持相应的切点。 |
| 会话续跑、Ralph          | 启用续跑后 DSH 可在重启时发送新的继续消息，已发操作仍需核对投递结果。Ralph 每轮使用新的 ACP 子会话。                                         |
| 连接器、MCP 与钩子       | 在 DSH 中配置并授权。停用后下一轮撤下对应工具。Agent 自带工具的权限仍由其 CLI 管理。                                                         |
| IM 与 GitHub Webhook     | 机器人需配置来源和回帖授权。断线后可用同一聊天和线程的新授权消息续聊。签名 Webhook 可按规则创建会话，向 GitHub 回帖需单独配置。              |
| 电脑操作与 LiveShare     | 各驱动需单独配置。Windows 窗口截图、Agent 自主操作应用及访客通过分享服务审批或分叉仍需实机验证。                                             |

</details>

## 排障与反馈

| 现象                   | 先检查                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| 升级后找不到插件       | 核对宿主与插件的精确版本。可让 DSH 原生创造模式用 `dsh-upgrade-plugin` 检查启动日志和停用原因。 |
| 命令无法启动或认证失败 | 使用可执行文件的绝对路径，在 Agent CLI 登录并检查环境变量。                                     |
| 会话断线               | 在桌面聊天中发新消息会尝试重连原会话。失败后可点击输入框上方的「重新连接原会话」。              |
| 操作结果不确定         | 如原消息下方显示「查看送达状态」，先核对结果再决定是否重试，避免重复执行。                      |

回收插件存储空间前，阅读[整理与还原步骤](docs/storage-maintenance.md)。回退到旧插件还需配套的 DSH 版本。插件数据库还原只处理 ACP 存储格式。

在 **ACP 诊断** 中导出安全摘要 JSON。DSH 原生会话 ZIP 可能包含消息、工具参数、路径和附件，分享前请脱敏。[反馈问题](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues)时附上错误编号和版本号。

## 扩展与维护

[组织审批策略](docs/policy-plugins.md) · [适配 Agent](docs/agent-compatibility.md) · [DSH 与 ACP 的职责划分](docs/native-reuse.md) · [发布与回退](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/docs/releasing.md)
