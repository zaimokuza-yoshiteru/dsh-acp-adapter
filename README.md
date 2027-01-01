<p align="center">
  <img src="icon.svg" width="64" height="64" alt="">
</p>

<h1 align="center">DSH ACP Adapter</h1>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.1-alpha.1"><img alt="DSH 0.4.1-alpha.1" src="https://img.shields.io/badge/DSH-0.4.1--alpha.1-4263EB"></a>
  <a href="https://www.npmjs.com/package/@zaimokuza/dsh-acp-adapter?activeTab=versions"><img alt="npm latest" src="https://img.shields.io/npm/v/%40zaimokuza%2Fdsh-acp-adapter/latest?label=npm%20latest"></a>
  <a href="https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/actions/workflows/ci.yml/badge.svg?branch=0.4.1-alpha&amp;event=push"></a>
</p>

[English](README.en.md) · [安装与更新](#安装与更新) · [连接 Agent](#连接-agent) · [排障](docs/native-reuse.md#排障与反馈)

在 **DeepSeek Harness** 的模型菜单里选择 Devin、Codex、Claude Agent、OpenCode、Antigravity 或 CodeBuddy，使用本机已登录的 Agent 完成任务。

![DSH 会话展示 Agent 的思考、代码差异、测试结果和剩余额度](docs/images/conversation-zh.png)

**展开工作详情**，可以查看 Agent 上报的思考、工具调用和代码差异。点击输入框旁的额度条，查看可用时段和重置时间。截图使用示例数据，模型和额度取决于实际连接。

## 安装与更新

> 首次启动 0.4 前请[备份配置和会话](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.zh.md)，旧版无法读取升级后的工作区和新的会话环境事件。

先在「关于」确认 DSH 版本。打开 **插件 → 添加插件**，粘贴包名，点击 **安装** 并启用。

```text
@zaimokuza/dsh-acp-adapter
```

只填包名会安装 npm 的 `latest`。**使用 DSH Alpha 时请复制下表的完整包名**。其他版本或遇到兼容性提示时，请对照 [GitHub Releases](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases) 确认对应版本已发布。

| DSH           | 复制到「包名或地址」                         |
| ------------- | -------------------------------------------- |
| 0.4.0-rc.2    | `@zaimokuza/dsh-acp-adapter@0.4.0-rc.2.6`    |
| 0.4.1-alpha.1 | `@zaimokuza/dsh-acp-adapter@0.4.1-alpha.1.2` |

> **共享主机**　DSH 0.4.1 Alpha 的 `write` 和 `apply_patch` 在 POSIX 系统上新建文件时请求 `0644`。敏感文件请放在私有目录。通过 SSH 写入时，请核对[远端权限设置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/docs/upgrade-guide/v0.4.0-rc.2/new-text-file-permissions/guide.zh.md)。

升级 DSH 后，旧版插件可能显示「未运行」，名称也可能变成 `@zaimokuza/dsh-acp-adapter`。保留已安装的插件，按下方步骤更新。只有与当前 DSH 兼容的版本才会显示更新按钮。

**更新插件**

1. 进入 **插件 → 已安装 → ACP 适配器**，在右侧或同名页签打开 **版本信息**。
2. 点击 **重新检查** 并展开列表。有更新的 RC 或 Alpha 时，勾选 **显示预发布版本**。即使 RC 是默认安装版本，更新时仍需勾选。
3. 对照上表，在与当前 DSH 匹配的版本旁点击 **更新** 并确认。

> 本地包和 Git 安装没有这份版本列表。[迁移旧配置](docs/agent-compatibility.md#旧配置与迁移)

## 连接 Agent

1. 在运行 Agent 的主机上[安装并登录 Agent CLI](docs/agent-compatibility.md#启动与登录)。默认使用 DSH 服务所在的主机。切换远程工作区不会改变查找位置。
2. 打开 **插件 → ACP 适配器 → 设置**，点击 **查找 Agent 命令**。插件查找启动环境默认 PATH 中的已知命令，不会运行它们，也不会使用单个 Agent 覆盖的 PATH。选择结果只会预填配置，核对后保存，再等待连接检查完成。未找到时可用 **添加 Agent** 搜索或手动填写路径。
3. 在新会话右下角打开模型菜单，按图标和名称选择 Agent。若菜单只显示 **Agent 当前配置**，选择它即可。首次发送时如提示登录，请按指引完成授权。

![ACP 适配器中的六个 Agent、连接状态和添加入口](docs/images/agents-zh.png)

## 开始工作

- **调整模式**　首次发送前可在左下角预选，连接后请核对 Agent 确认的设置。这里也能查看 Agent 命令和[套餐与额度](docs/native-reuse.md#查看账户与用量)。
- **选择思考档位**　检查连接后，打开 **编辑 → 默认思考档位**，设置通用档位或[为模型单独指定](docs/native-reuse.md#会话与输入)。仅支持独立档位的模型会使用这项设置。
- **审查操作**　Agent 自带工具遵循它的权限设置。调用 DSH 工具时，宿主会另外检查参数与授权。可选用独立模型进行 [AI 审批](docs/permission-policy.md#ai-审批)，默认关闭。
- **查看成果**　展开编辑记录核对差异。通过 DSH 交付的文件可从文件卡片打开，支持的格式可在侧栏预览。[工具与结果](docs/native-reuse.md#工具与结果)
- **接续任务**　更换 Agent 时可新建空白会话或交接已有工作。发送前请核对工作区、摘要和附件，所选内容可能会交给 Agent 及其模型服务。[会话与交接](docs/native-reuse.md#会话与输入)

[团队协作](docs/permission-policy.md#团队范围与后台运行) · [实验性功能](docs/native-reuse.md#dsh-实验性功能与-acp) · [接入其他 Agent](docs/agent-compatibility.md) · [反馈问题](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues)
