# 原生功能回归

先确定要验证哪一层。改动插件与 DSH 的交互时，先跑[受控场景](#选择场景)。验证发布包安装与旧会话，见[版本迁移](#版本迁移的补充验证)。只有问题依赖供应商、登录或实际推理时才需要[真实 Agent](#真实-agent-冒烟)。

[入站 ACP](host-acp.e2e.ts) 使用真实 DSH 和受控连接验证请求，[父模型选择](parent-model.e2e.ts) 检查子智能体授权。两项均使用模型夹具。

## 运行

在插件根目录用 [`.nvmrc`](../../.nvmrc) 指定的 Node。插件依赖来自锁文件。浏览器测试还会用到 DSH 的 Web 测试环境，`DSH_UPSTREAM_CHECKOUT` 指向该源码目录，不改变插件的 npm 依赖。

涉及工具的用例要区分两种模式。`launchAdapterWorld({ sessionMode: 'ptc' })` 使用 Web 默认的智能体模式，顶层仅暴露 `run_code`。验证直接工具调用时用 `sessionMode: 'standard'` 或沿用上游测试环境的传统模式。不要根据顶层工具列表推断程序内工具是否可用。

首次准备时，设置源码路径，核对插件要求的宿主标签和实际检出的标签是否一致。

```sh
export DSH_UPSTREAM_CHECKOUT="${DSH_UPSTREAM_CHECKOUT:-$PWD/../reference/deepseek-harness}"
node --input-type=module -e 'import { DSH_SOURCE_TAG } from "./scripts/dsh-target.ts"; console.log(DSH_SOURCE_TAG)'
git -C "$DSH_UPSTREAM_CHECKOUT" describe --tags --exact-match HEAD
```

插件和 DSH 分别使用各自 `package.json` 指定的 pnpm。仅在需要准备或更新 DSH 时执行括号内的步骤。宿主的 `build:artifacts` 生成运行所需的 CLI、Host 和 Web 产物，`build:check` 只检查已有产物。

```sh
(
  cd "$DSH_UPSTREAM_CHECKOUT" &&
  corepack pnpm install --frozen-lockfile &&
  corepack pnpm run build:artifacts &&
  corepack pnpm --dir apps/web exec playwright install chromium
)
pnpm install --frozen-lockfile
pnpm build
pnpm test:e2e test/e2e/acp-elicitation-detail.e2e.ts
```

- Linux 缺少系统库时，按 [CI](../../.github/workflows/ci.yml) 用 Playwright 的 `install --with-deps chromium`。已装 Chrome 的场景可用 `DSH_E2E_BROWSER_CHANNEL=chrome`。
- 只改测试且插件产物仍有效时，直接运行最后一条。`pnpm test:e2e` 已包含 E2E 类型检查、[宿主校验](../../scripts/verify-dsh-reference.ts)和[依赖校验](../../scripts/verify-dev-dependencies.ts)。宿主测试进程可用 `DSH_E2E_NODE` 指定另一份兼容原生模块 ABI 的 Node。
- 比较两个候选包时，每次将 `DSH_E2E_ADAPTER_DIRECTORY` 指向解包后含 `package.json` 和 `lib/` 的目录，保持测试与宿主相同。[测试宿主](scaffold.ts)默认加载当前工作树。共享产物的使用顺序见 [AGENTS.md](../../AGENTS.md)。

## 选择场景

按功能或测试标题查找文件。直接传文件路径可以限定范围，`-t` 可进一步筛选标题。新增用例放在本目录下，命名为 `*.e2e.ts`，由[分片脚本](../../scripts/e2e-shards.ts)自动发现。

```sh
git grep -n -i -E 'AskUserQuestion|elicitation' -- 'test/e2e/*.e2e.ts'
pnpm test:e2e test/e2e/acp-elicitation-detail.e2e.ts -t 'AskUserQuestion'
node scripts/e2e-shards.ts
```

不带过滤条件的 `pnpm test:e2e` 会运行全部已启用的场景。先检查终端里有没有遗留的真实测试开关。复现 CI 分片时使用该任务的参数，例如 `pnpm test:e2e --ci-shard 1/4`，不要附加文件或标题过滤。完整检查按耗时分为四片，每片串行执行且不重试。[原生一致性测试](native-parity.e2e.ts)的三个 Agent 各运行一次，第四片只分配其他场景。

- **实验性功能**　[终端、搜索与 Forge](optional-host-tools.e2e.ts)和[用户终端](browser-terminal-access.e2e.ts)验证真实宿主权限。[自动继续](session-auto-resume.e2e.ts)和[队列恢复](recovery-queue.e2e.ts)核对回执、取消与重复发送。[辅助模型](experimental-auxiliary.e2e.ts)与[插件索引和徽章技能](experimental-catalogs.e2e.ts)使用本地提供方和回环索引。[语音、翻译与 Office](optional-input-ui.e2e.ts)和[统计](optional-statistics.e2e.ts)核对原生控件与缺失值。Web 只验 Office 不可用的情况。
- **连接和输入框**　从[设置与添加](plugin-panel.e2e.ts)、[认证变化后重检](probe-refresh-health.e2e.ts)、[模型切换](acp-model-switch.e2e.ts)、[选项回显](composer-options.e2e.ts)或[模拟账号额度](account-plan.e2e.ts)进入。缓存时钟与刷新时机见[查询单测](../unit/client/account-query.spec.ts)。
- **会话连续性**　用[待发输入与恢复](recovery-queue.e2e.ts)核对草稿、原会话与重发，用[宿主指令交付](host-instruction-delivery.e2e.ts)区分插话和普通消息。[长会话](long-conversation.e2e.ts)可加 `DSH_E2E_LONG_FLOW=1` 扩大脚本化负载，无需模型登录。
- **界面与生命周期**　查看[触屏和悬停](hover-responsive.e2e.ts)、[键盘与导航](native-navigation.e2e.ts)、[插件停启](plugin-lifecycle.e2e.ts)。[活动节点](live-activity-definition.e2e.ts)直接用宿主 assembler，[插槽](native-slot-anchors.e2e.ts)用 jsdom，视觉问题需另跑浏览器。
- **桌面**　对使用 [launchBrowser](browser.ts) 的场景，设置 `DSH_E2E_ELECTRON=/绝对路径/Electron` 可用临时用户目录验证 Electron 渲染。安装包、preload、专有协议与更新需要在目标客户端验证。见 [Windows 桌面验收](windows-desktop.md)。

### Fork 与通用子会话审批专项

[分叉与审批](fork-approval-contracts.e2e.ts)验证分叉失败后没有新开会话，并检查在父页面作出的审批决定是否记入正确的子会话。分支菜单是否可见、宿主是否已建记录需分别检查。[并发审批](parent-permission-options.e2e.ts)覆盖嵌套、刷新与取消后迟到的答复。[审批成本](approval-cost.e2e.ts)按请求比对卡片、决定、执行次数和重连，统计默认写入 `.local/approval-cost/`。`catalogBytes` 是工具列表的 JSON 字节数，不能用于计算模型费用。

### 如何判断结果

核对选中的测试数量和跳过项。用同一请求或会话 ID 串起原始选项、界面答复、协议回执、实际副作用和刷新后的状态。对拒绝、取消和重连，确认没有意外执行或重复派发。

支持失败采集的场景会写入 `.local/e2e-failures/`。重检与宿主指令用例可用 `DSH_E2E_EVIDENCE_LABEL=before` 或 `after` 区分证据。浏览器 trace 可能包含页面、网络数据和临时地址，分享前先脱敏。结果随本次 CI 或 PR 记录，注明候选版本、宿主、平台、实测范围和未覆盖项。

## CI 检查范围

在 [GitHub Actions](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/actions/workflows/ci.yml) 选中对应提交的运行记录，打开 **Select CI coverage**，查看日志中的 `shards`。两种结果都会运行 `Native UI parity (exact source scaffold)` 汇总检查。

| 日志               | 实际执行                                                                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shards=["docs"]`  | Ubuntu 上的 `Native UI (docs)` 构建指定版本的 DSH 和插件，检查格式、[文档契约](../contracts/documentation.spec.ts)及[双语插件详情和 Agent 目录](registry-catalog.e2e.ts)。跳过三平台兼容性和独立安装升级。 |
| `shards=[1,2,3,4]` | Linux、macOS 和 Windows 兼容性，跨运行器安装升级，全部四个 UI 分片。                                                                                                                                       |

**何时运行 Windows 文件链接专项？** 查看同一日志中的 `windows_links`。会话与消息渲染、文件预览、相关测试、工作流或打包输入变化时，CI 会用 Linux 生成的包在 Windows Edge 和已签名的 DSH 桌面端验证点击与键盘操作。无法可靠判断差异或上次推送未通过时也会执行。其他已核实的修改（例如只改套餐展示）可以跳过专项。汇总检查会拒绝漏跑。发布流程另测冻结目录后的实际发布包。单独复测及范围见 [Windows 桌面验收](windows-desktop.md)。

**哪些修改适用文档检查？** 仅限推送到本仓库开发分支，或从本仓库向开发分支提交 PR。所有改动都应是对[清单](../../scripts/ci-coverage.ts)内已有文档的内容编辑，例如同步修改中英文 README。修改 `docs/plugin-detail*.md` 或 `CHANGELOG.md`、增删或重命名文件、改变文件权限都会跑全量。`main`、外部 PR 和手动运行始终跑全量。

**为什么只改了文档仍跑全量？** 推送前的远端提交必须是新提交的第一父提交，且已通过该分支的 push CI。一次推送多个线性提交、上次运行被取消、当前版本还没有公开的 GitHub Release，或无法核实历史和发布状态，都会跑全量。

按[运行](#运行)准备好宿主并构建插件后，可在插件根目录复测文档检查。

```sh
pnpm format:check
pnpm exec vitest run test/contracts/documentation.spec.ts
node scripts/test-e2e.mjs test/e2e/registry-catalog.e2e.ts
```

### macOS 运行器

全量 CI 在开发分支和普通 PR 上使用 Apple 芯片。本仓库从 `0.3.0-alpha`、`0.4.0-alpha` 或 `0.4.1-alpha` 向 `main` 提交 PR 以及推送到 `main` 时使用 Intel。手动运行默认使用 Apple 芯片，勾选 `macos_intel` 可复测 Intel 路径。

两种架构共用必需检查名称 `DSH npm compatibility (macos-15)`。查看任务摘要确认运行器和 Node 的实际架构，架构不符时检查会失败。若任务在任何步骤执行前被取消，先查看 GitHub 注释。确认运行器容量不足时，等本轮结束后只重跑该任务。重试不会更换架构。

仅检查 Devin 工具目录时，构建插件后执行 `node scripts/check-devin-live-catalog.mjs`。它核对 HTTP 与 stdio 两种 MCP 传输下的工具和描述，无需模型推理。

## 真实 Agent 冒烟

**限已授权的账号、模型、工具和用量。** 隔离的 DSH 工作区仍可能调用本机 CLI、读取已有登录、向供应商发送指令或执行原生工具。测试时限和工具计数不限制费用，取消前已发出的请求仍可能结算。先按文件定位开关和所需环境，避免整套启用。

```sh
git grep -n 'DSH_E2E_LIVE' -- 'test/e2e/live-*.e2e.ts'
```

### 会话与 Teams

[两轮对话](live-agents.e2e.ts)检查更新后的宿主指令、回复和刷新恢复。未限定 `DSH_E2E_LIVE_PROFILES` 会包含 Claude、Codex 和 Devin。下例只发给指定的 Codex 模型。

```sh
DSH_E2E_LIVE=1 DSH_E2E_LIVE_PROFILES=codex \
DSH_E2E_LIVE_CODEX_MODEL="${CODEX_TEST_MODEL:?请选择获授权的模型}" \
pnpm test:e2e test/e2e/live-agents.e2e.ts
```

- 选 `claude` 时使用 `DSH_E2E_LIVE_CLAUDE_MODEL`。省略模型时，Claude 会匹配 Haiku，Codex 会匹配 Mini 或 Spark。用 `DSH_E2E_LIVE_<PROFILE>_ENV_KEYS` 列出需要转发的环境变量名。第三方 Claude 还要核对实际服务地址、鉴权和模型映射。
- 选 `devin` 时指定 `DEVIN_TEST_MODEL`。使用 `DEVIN_LIVE_AUTH=existing` 时，[临时环境](live-devin-environment.ts)仅复制现有凭据，也可改用 `DSH_E2E_LIVE_DEVIN_ENV_KEYS=WINDSURF_API_KEY`。[价格检查](../../scripts/devin-test-model.ts)核对同账号的 ACP 目录与 CLI 当前报价，默认只接受 Free。已获授权的付费模型需将完整 `cost_summary` 设为 `DEVIN_TEST_COST`。
- 在 `live-agents.e2e.ts` 中启用 `DSH_E2E_LIVE_STEERING=1` 测插话，或添加 `DSH_E2E_LIVE_TEAMS=1` 测成员任务与消息。两项互斥。Devin Teams 可用 `DSH_E2E_LIVE_DEVIN_PERMISSIONS=inspect` 观察并取消首张权限卡，设为 `1` 测完整生命周期。原生沙箱升权 `DSH_E2E_LIVE_TEAMS_APPROVAL` 不适用于 Devin。Devin Teams 的双模型场景与权限专项分开运行。启用 `DSH_E2E_LIVE_TEAMS_MULTIMODEL=1`，核对 `DSH_E2E_LIVE_TEAMS_SECOND_MODEL` 和 `DSH_E2E_LIVE_TEAMS_SECOND_COST`。
- `DSH_E2E_RETAIN=1` 仅用于单个明确指定的 profile 与 Chromium。按控制台提示创建 `stopFile` 才会退出。勿分享 `review-instance.json` 或其中的登录链接。

[Real Devin integration](../../.github/workflows/devin-e2e.yml) 单独手动触发，需勾选 `allow_model_usage`。在本机复现该工作流的[工具与成员测试](../../scripts/check-devin-live.ts)时，先构建插件，明确选择模型和登录方式。

```sh
DEVIN_LIVE_ALLOW_USAGE=1 DEVIN_LIVE_AUTH=existing \
DEVIN_TEST_MODEL="${DEVIN_TEST_MODEL:?请选择获授权的模型}" \
node scripts/check-devin-live.ts "$(command -v devin)"
```

核对进程成功退出和 `LIVE_TEST_PASS`。[诊断记录](../../scripts/devin-live-trace.ts)中的场景结果、历史采集状态和工具回执分别判断。历史已存储不证明实时送达，日志相邻也不证明请求相同。

### 登录和额度

[从目录添加到首次回复](live-catalog-onboarding.e2e.ts)用 `DSH_E2E_LIVE_CATALOG` 每次选择 `antigravity`、`codebuddy` 或 `devin`。先检查 PATH 和登录。Antigravity 用 `DSH_E2E_LIVE_ANTIGRAVITY_MODEL`，Devin 用 `DEVIN_TEST_MODEL`，CodeBuddy 使用用例内指定的模型。该检查会发送真实请求。

[账号详情](live-account-details.e2e.ts)用 `DSH_E2E_LIVE_ACCOUNT_DETAILS=1` 读取 Codex、Devin 和 Antigravity 的现有账号，另查 CodeBuddy 套餐入口。先确认这些账号都在授权范围内。预览、仅套餐、无额度和地区限制等条件按文件中的开关选择，负例不能替代有额度的正例。不要保存真实账户页面或原始返回值。企业共享与席位测试需注明对应的账号类型或受控样本。

在 GitHub Actions 的 [Manual checks](../../.github/workflows/manual-checks.yml) 中选择 `devin_account`，可用 Windows 临时普通账号核对 Devin 套餐，不发送模型请求。Antigravity 的独立对照见 [Windows 指南](windows-desktop.md)。

## 其他真实 Agent 专项

先确认各文件的启用条件、命令和实际认证方式。以下专项都有独立开关。

- [Codex 输出](live-main-stream.e2e.ts)和[等待回执](live-codex-wait.e2e.ts)要求明确的 Codex 模型。等待回执使用脚本化子会话，每次需新的证据目录。
- [Devin 根与子会话审批](live-managed-approval.e2e.ts)及[父级并发审批](live-parent-permission.e2e.ts)会在临时工作区尝试写入。核对实际原始选项、审批归属及文件结果。项目 Deny 不能证明企业策略已生效。
- 真实审批类用例按要求设置 `DSH_E2E_ADAPTER_DIRECTORY` 和对应 CLI 路径。[OpenCode](live-opencode-ai-approval.e2e.ts)用本机固定应答，[Devin](live-devin-ai-review.e2e.ts)和 [CodeBuddy](live-codebuddy-ai-approval.e2e.ts)涉及真实推理。[跨 Agent 审批](live-global-approval.e2e.ts)用 `DSH_E2E_REVIEW_PAIR` 限定业务方与审查方，核对两边模型及本机推理服务。

## 真实 Agent 续聊测试（按需开启）

- [独立 Antigravity ACP Server](live-antigravity.e2e.ts)与目录里的 `agy acp` 可使用不同登录。设置 `DSH_E2E_LIVE_ANTIGRAVITY=1`、指向独立 Server 绝对路径的 `DSH_E2E_LIVE_ANTIGRAVITY_COMMAND` 和已授权的 `DSH_E2E_LIVE_ANTIGRAVITY_MODEL`。按需用 `DSH_E2E_LIVE_ANTIGRAVITY_HARNESS` 指定外部 harness。
- [MCP 续聊](live-mcp-continuation.e2e.ts)设置 `DSH_E2E_LIVE_MCP_CONTINUATION=1`。`DSH_E2E_LIVE_MCP_PROFILE` 可选 `devin`、`codebuddy` 或 `antigravity`。同一前缀下用 `MODEL` 指定精确模型，`COMMAND` 指定绝对路径，`ARGS` 为 JSON 字符串数组。该入口独立配置模型，运行前另行确认登录和价格。核对标记文件的读取、待办写入及同会话续聊。

## 重大版本的真实长任务回归

[长任务](live-long-task.e2e.ts)用 `DSH_E2E_LIVE_LONG_TASK=1` 和 `DSH_E2E_LIVE_LONG_TASK_PROFILE` 选择 `devin` 或 `codebuddy`。运行前核对 `agentProfiles` 的实际模型和环境。默认包含源码追问、团队任务、审批与中断恢复。仅测团队可设置 `DSH_E2E_LIVE_LONG_TASK_SCENARIOS=teams-only`。其余组合见 `selectedScenarios`，部分验证、未运行与成功分开记录。用 DSH 会话事实核对成员和任务，区分宿主工具与 CLI 自有工具。

## 版本迁移的补充验证

### 原生 Web CLI 跨宿主升级

下方的历史版本覆盖旧预设、缓存和配置迁移。每次发布还要单独使用上一个已发布版本和对应的 DSH，保留同一份配置完成实际升级，检查会话、设置、审批记录和重启后的插件状态。候选包路径与运行截图只保存在本地。

MCP SDK 使用的 `cross-spawn`、`@hono/node-server` 和 `hono` 由插件直接锁定。已有配置中，其他插件可能让包管理器复用较旧的间接依赖。升级 SDK 或调整这些版本时，安装和升级脚本会从实际导入方[检查解析结果](../../scripts/verify-dev-dependencies.ts)，包括 `@hono/node-server` 加载的 Hono。复测时也应保留一个需要旧版本的共存插件，确认两个插件各自加载预期版本。

使用与改动对应的同一个 tarball。安装与升级脚本使用临时 DSH 配置，安装依赖需要访问 registry。以下命令要求本地已有旧版标签，`CANDIDATE_TGZ` 指向候选包。旧版选择与 [CI 的安装和升级步骤](../../.github/workflows/ci.yml)一致。

```sh
(
  set -eu
  candidate="${CANDIDATE_TGZ:?请指定候选包路径}"
  node scripts/install-gate.ts --tgz "$candidate"
  mkdir -p .local
  dir="$(mktemp -d "$PWD/.local/cli-upgrade.XXXXXX")"
  baseline="$dir/baseline"
  mkdir "$baseline"
  release=0.2.3-alpha.4.5
  git archive "v$release" package.json pnpm-lock.yaml pnpm-workspace.yaml | tar -x -C "$baseline"
  (cd "$baseline" && pnpm install --frozen-lockfile)
  old="$(npm pack --ignore-scripts --silent --pack-destination "$dir" "@zaimokuza/dsh-acp-adapter@$release")"
  node scripts/verify-cli-upgrade.mjs "$dir/$old" "$candidate" "$baseline"
)
```

[升级检查](../../scripts/verify-cli-upgrade.mjs)用两个版本的原生 CLI 操作同一临时 Web 配置。检查旧会话恢复、导入只注册一次、审计保留、拒绝降级后的重启，以及卸载后的数据。回退见[发布指南](../../docs/releasing.md)。

### Windows、旧数据库与历史预设

[Windows 普通用户脚本](../../scripts/windows-user-ci.ps1)给出旧版依赖安装和参数顺序。[会话升级](../../scripts/verify-session-upgrade.mjs)带 `--windows-state` 验证 Windows 旧状态目录与原会话恢复。省略该参数时，验证原生模式可恢复，已移除的独立 ACP 预设不再注册，旧会话记录保留且不会自动改用其他模式。[数据库升级](../../scripts/verify-sidecar-upgrade.mjs)独立验证历史压缩与还原。按各脚本指定的历史包和宿主配对复测。
