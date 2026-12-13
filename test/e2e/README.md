# 原生功能回归

浏览器用例启动目标 DSH Loader、构建后的 UI 和可控的 ACP 子进程。它们验证宿主与插件的集成。真实服务的模型行为需要单独运行[真实 Agent 冒烟](#真实-agent-冒烟)。

历史验收按当时的宿主、Agent 和账号查阅，包括 [RC.3.1 及更早的跨平台回归](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.2-rc.3.1/test/e2e/REGRESSION.md)、[早期真实 Agent 测试配置](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.2-rc.3.1/test/e2e/README.md#真实-agent-冒烟) 和 [RC.4 的 Devin Teams 验收](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.3-alpha.4.5/test/e2e/REGRESSION.md)。当前版本的结果见对应的 CI 或 PR。

## 选择场景

运行 `pnpm test:e2e test/e2e/approval-cost.e2e.ts` 可在隔离的真实 Host 与 Chromium 中复测审批成本。受控 ACP 在普通会话、独立子会话、Team 主会话和成员中各读取一次同一测试文件，再用同一 ACP 会话 ID 重连复测。测试按原请求核对卡片、提交、最终决定和工具执行，另有交付答复前取消、替换同名注册的零执行对照。

统计写入 `.local/approval-cost/`，也可用 `DSH_E2E_EVIDENCE_DIR` 指定目录。`catalogBytes` 是每次 MCP `tools/list` 实际返回的完整工具数组按 JSON 编码的 UTF-8 字节数。独立审查尝试在本地传输层计数，并用运行内散列的 `permission-request` 与原始审批关联。服务端是否执行和实际用量需结合响应核对。OpenCode 的文本生成接口只返回文本。Devin 在独立会话的预检明确报告零用量、审查响应报告有效计数时记录该请求的 token。缺少可归属的用量时记为未知。业务上下文占用另行记录。此跟踪需要显式启用。

按改动选择测试文件。命令示例为 `pnpm test:e2e test/e2e/acp-model-switch.e2e.ts`。要验证同一个已解包候选，将 `DSH_E2E_ADAPTER_DIRECTORY` 指向包含其 `package.json` 与构建产物的目录。

| 改动               | 首选场景与观察点                                                                                                                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 连接、目录与配置   | [插件详情与配置](plugin-panel.e2e.ts)、[目录与键盘](registry-catalog.e2e.ts)、[认证状态改变后重检](probe-refresh-health.e2e.ts)、[缺少模型目录的 Agent 完成首轮](generic-agent.e2e.ts)                                                                          |
| 会话与切模         | [原生选择器](native-model-picker.e2e.ts)、[原 ACP 会话的确认、断线、取消与重发](acp-model-switch.e2e.ts)、[专用预设](acp-preset.e2e.ts)、[继承默认路由的成员与预设](managed-default.e2e.ts)、[中英文模型菜单](managed-model-menu.e2e.ts)                        |
| 创造与插件停启     | [原生创造入口、技能读取、安装审批及工具热加载](creator-flow.e2e.ts)、[启停与卸载](plugin-lifecycle.e2e.ts)                                                                                                                                                      |
| 输入与恢复         | [宿主指令与运行中输入](host-instruction-delivery.e2e.ts)、[待发输入与恢复](recovery-queue.e2e.ts)、[工具完成后的补存](settlement.e2e.ts)、[内置导入、独立会话和原草稿](imported-history.e2e.ts)                                                                 |
| 消息与活动         | [已提交回复与通知](committed-replies.e2e.ts)、[消息分段](stream-segments.e2e.ts)、[首次载入](activity-journal-startup.e2e.ts)、[原生终端、单次编辑 Diff 与计划](native-parity.e2e.ts)                                                                           |
| 审批、分叉与 Teams | [权限隔离](permission-isolation.e2e.ts)、[外部审批策略](external-permission-policy.e2e.ts)、[分叉与子会话审批](fork-approval-contracts.e2e.ts)、[成员模型](team-model-selection.e2e.ts)、[任务与消息](agent-teams.e2e.ts)                                       |
| 桌面与触屏交互     | [工作步骤显示偏好](native-work-details.e2e.ts)、[会话面板与成员侧栏](product-controls.e2e.ts)、[后台任务](terminal-jobs.e2e.ts)、[触屏添加 Agent](catalog-menu-touch.e2e.ts)、[悬停与触屏布局](hover-responsive.e2e.ts)、[Windows 桌面验收](windows-desktop.md) |
| 可选工具           | [官方会话搜索与持久终端](optional-host-tools.e2e.ts)、[语音与思考翻译](optional-input-ui.e2e.ts)、[定时任务](schedule-tools.e2e.ts)、[工作目录与 worktree](worktree-tools.e2e.ts)、[Ralph](ralph.e2e.ts)                                                        |

会话恢复覆盖[真实 IM 分派器与本地模拟渠道](im-continuation.e2e.ts)、[宿主续跑组件冷恢复](session-auto-resume.e2e.ts)和[工作区归档后的交接访问](session-handoff.e2e.ts)。[OpenCode 目录选择](opencode-project-picker.e2e.ts)验证设置交互，实际 Agent 执行时的项目授权另见下方专项。

运行 `pnpm test:e2e test/e2e/recovery-queue.e2e.ts` 可复测工作区改名后的断线续聊。该场景还将临时目录实际移走，核对未发送的草稿、原绑定与 Agent 通信记录，再把目录移回。设置 `DSH_ACP_UI_EVIDENCE` 可保存界面和 Host 记录。

在已建立的 ACP 会话中打开 **更多操作 → 排障与反馈**，或点恢复提示中的 **排障**。[原生导航](native-navigation.e2e.ts)覆盖键盘操作、切换宽度时的焦点与查询、切换会话时关闭对话框。[待发输入与恢复](recovery-queue.e2e.ts)检查排障不会重发消息或回答待批请求。

对话框显示取样时的会话状态。运行中的任务可能在等待 Agent 回复、宿主工具结果、人工答复或原会话重连。人工等待需要取样前后该会话仍有同一张可答卡，且宿主正在处理对应类型的请求。任务已空闲时显示空闲状态。安全摘要只记录等待阶段枚举，不含待批请求正文。

`activity-grouping.e2e.ts` 和 `native-slot-anchors.e2e.ts` 直接使用宿主 assembler 或 jsdom。要检查桌面或触屏呈现，请运行相应浏览器场景。ACP 编辑卡的 Diff、原生整轮文件摘要与文件交付各自有独立的数据来源，核对时须看具体卡片。

`DSH_E2E_NATIVE_CATALOG_DIAGNOSTICS=1` 在成员设置用例中额外记录原生目录接口。截图和日志写入 gitignored `.local/`。

## Fork 与通用子会话审批专项

`fork-approval-contracts.e2e.ts` 使用构建插件、目标 Loader、确定性 ACP 子进程与浏览器，不读取 Agent 登录或调用真实模型。普通分支场景核对继承历史、ACP dispatch 和错误：未声明 fork 时拒绝；声明 fork 但拒绝源会话时保留失败，两者均不得回退 `session/new`。这不表示原生菜单已经隐藏或 DSH 分支记录不会先创建；完整目标路由解析、菜单与创建前能力预检仍需上游接口支持。`subagent_fork` 的 guard 仅提前拒绝明确 ACP 目标且父会话已有完成历史并正在运行的调用，不根据父会话类型隐藏整项工具。显式原生目标、未知默认路由、scope 本地同名工具、PTC 调用与最终准入边界另由 `fork-tools.spec.ts`、`profile-adapter-fork.spec.ts` 覆盖。

同一专项通过原生 spawn 建立受管 ACP 子会话，分别使用原生与 ACP 父会话且关闭 Teams，核验父页面审批、刷新、390px 明暗布局、批准前无副作用、决定归属子会话、原始 carrier 只结算一次及原生 `never` 不变。root 选项场景在原生问题卡选择原始授权 ID；多作用域子请求场景核对父页面原生选项、原始授权 ID 与子会话审计归属。该专项不认证完整桌面产品或真实 Agent 的能力。

```sh
pnpm test:e2e test/e2e/fork-approval-contracts.e2e.ts
```

`live-managed-approval.e2e.ts` 默认跳过，需要明确启用本机真实 Devin。两项测试均使用隔离 Host/workspace 和显式指定的 `DEVIN_TEST_MODEL`，不回退其他模型。子会话测试使用脚本化原生父模型和真实 `devin acp` 子会话，关闭 Teams，要求通过 DSH MCP write 写入临时 marker，核对真实请求、父页面一次允许、文件内容及子会话原生 `never`；父模型不参与真实推理。根会话测试核对原始授权选项全部出现在原生问题卡中，选择一次授权后精确返回其 option ID，并检查文件内容。子会话实际发出多范围授权时，在父页面原生问题卡选择一次授权，并核对展示选项数量与原始请求一致，不将取消或缩减选项记作通过。Devin 使用本机已有认证并消耗模型用量；可通过 `DSH_E2E_LIVE_DEVIN_ENV_KEYS` 传入逗号分隔的显式环境变量名。

```sh
DSH_E2E_LIVE_MANAGED_APPROVAL=1 DEVIN_TEST_MODEL="<已授权的精确模型 ID>" \
pnpm test:e2e test/e2e/live-managed-approval.e2e.ts
```

上述专项证据写入 gitignored `.local/fork-approval-fix-20261021/`：协议夹具使用 `after/`，真实子会话使用 `live/<run-id>/`，真实根会话使用 `live-root/<run-id>/`。每次运行独立核验其结果；保留截图或文件不能代替请求、决定与实际副作用的断言。

`parent-permission-options.e2e.ts` 使用真实 Loader、浏览器和确定性 ACP 子进程，覆盖原生／ACP 父会话、完整七选项、刷新、父自身问题与两个子请求并发、取消后的迟到答复，以及嵌套受管子会话。宽屏截图与请求／副作用对照保存在 `.local/parent-approval-20261021/`；协议夹具不代表真实企业策略验收。

```sh
pnpm test:e2e test/e2e/parent-permission-options.e2e.ts
```

`live-parent-permission.e2e.ts` 默认跳过，显式启用后使用本机 Devin、显式指定的 `DEVIN_TEST_MODEL` 与隔离 marker 文件。原生父使用脚本化控制，子会话是真实 Devin；验证完整的人工审批选项、刷新与嵌套并发取消，并在临时项目配置中核验显式 Deny 不被转成批准或替代工具写入。项目 Deny 不是企业管理策略。测试不改变企业策略，也不能用非企业账号证明企业 Ask／Deny 已生效。

```sh
DSH_E2E_LIVE_PARENT_PERMISSION=1 DEVIN_TEST_MODEL="<已授权的精确模型 ID>" \
pnpm test:e2e test/e2e/live-parent-permission.e2e.ts
```

## 运行

宿主目标读取 `package.json` 的 `engines.dsh`。常规开发、构建和发布直接使用锁定的 npm 依赖；浏览器 E2E 单独复用准确源码标签的 Web scaffold，默认目录为 `<工作区>/dsh-acp-adapter/` 与 `<工作区>/reference/deepseek-harness/`。以下命令从插件根目录执行，宿主路径因此是 `../reference/deepseek-harness/`。`DSH_UPSTREAM_CHECKOUT` 仅定位 scaffold，不会替换 npm 依赖或改写 node_modules。正式 npm 宿主安装检查使用开发依赖中的 CLI 和临时 DSH_HOME：`node scripts/install-gate.ts --tgz <本地插件包>`。

```sh
# reference/deepseek-harness 必须检出以下命令输出的标签
node --input-type=module -e 'import { DSH_SOURCE_TAG } from "./scripts/dsh-target.ts"; console.log(DSH_SOURCE_TAG)'
# 在各自目录使用 packageManager 指定的 pnpm（宿主 11.28.5，插件 10.34.9）
# 与 CI 一致，使用官方产物链；包项目经过类型检查，上游测试/脚本聚合程序不在此范围。
(
  cd ../reference/deepseek-harness &&
  corepack pnpm install --frozen-lockfile &&
  corepack pnpm run build:artifacts &&
  corepack pnpm --dir apps/web exec playwright install --with-deps chromium
)
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm test:e2e
```

`pnpm typecheck` 检查产品源码、单元测试、开发/发布脚本和模拟 Agent；`pnpm typecheck:e2e` 单独检查本目录中的测试，并从所选宿主源码提取测试接口声明。`pnpm test:e2e` 会先执行该检查，再运行所选场景。开发脚本和模拟 Agent 使用 Node 原生运行可擦除类型的 TypeScript，无需预编译。

目录重检与宿主指令交付可单独运行：`pnpm test:e2e test/e2e/probe-refresh-health.e2e.ts test/e2e/host-instruction-delivery.e2e.ts`。前者让真实 ACP 测试子进程在外部登录状态变化后拒绝新探测，核对模型保留、原会话续聊、设置页诊断和重新检查恢复；仅提前老化缓存时间戳，避免等待十分钟。后者从原生输入栏发送及插入消息，核对未变指令去重、运行中替换，以及旧轮次先结算、插话后被拒绝时的普通消息补发；协议文件门控和持久化结算状态决定顺序，不靠固定延时触发竞态。

比较修复前后时，使用相同的测试源码、DSH 目标与源码 scaffold，分别设置 `DSH_E2E_EVIDENCE_LABEL=before` 和 `after`。协议记录、界面截图、原生事件与浏览器 trace 只写入 gitignored `.local/probe-refresh-health/` 和 `.local/host-instruction-delivery/`。这些场景不读取用户认证或调用真实模型，不能据此声明某个真实 Agent 或 Windows 桌面产品已验收。

锁定宿主的 `build:artifacts` 生成 Host、client 与 Web 可运行产物，不能代替上游完整类型门禁；需要检查上游测试/脚本聚合程序时，在最新产物之后单独运行 `build:check`。后者不重建、不验证已有产物的新鲜度。只修改插件测试时，无需重复构建未变的官方 scaffold；共享本地 checkout 的构建、打包与 Host/browser 测试仍须串行。

普通 CI 将全部协议夹具分配给三个独立 runner，片内仍串行且不重试。`scripts/e2e-shards.ts` 从实际文件清单生成分组，新增 `.e2e.ts` 自动纳入；较大的 native parity 夹具按 Claude、Codex、Devin 分配，各 profile 恰好运行一次。三个分片全部成功才通过原有 Native UI 必需检查，opt-in 真实 Agent 场景继续按原规则跳过。`node scripts/e2e-shards.ts` 可查看完整分配；`pnpm test:e2e --ci-shard 1/3` 可顺序复现某片，该模式不接受额外文件或名称过滤。默认 `pnpm test:e2e` 仍运行完整清单。依赖 store 与 Chromium 缓存只保存下载内容，Host 每片仍从准确源码标签构建，不复用用户 profile 或认证。

`DSH_UPSTREAM_CHECKOUT` 可指定其他源码目录。`pnpm test:e2e -t 'claude'` 按测试标题筛选。如要限定真实 Agent，请使用对应的专项入口。默认使用 Playwright Chromium。`DSH_E2E_BROWSER_CHANNEL=chrome` 可使用本机已安装 Chrome。`DSH_E2E_NODE` 可指定宿主支持的另一份 Node 运行时，但原生依赖必须针对该 Node ABI 构建。插件构建与常规测试仍遵循 `.nvmrc`。

`DSH_E2E_ELECTRON=/绝对路径/Electron pnpm test:e2e test/e2e/plugin-panel.e2e.ts` 会在真实 Electron 窗口中验证插件面板。通过 [launchBrowser](browser.ts) 启动的用例可使用这个入口，使用独立临时用户目录，开启 sandbox 和 contextIsolation，关闭 nodeIntegration。保留窗口模式走 Chromium。安装包、preload、专有协议与升级还需在桌面客户端另行验收。

[长会话回归](long-conversation.e2e.ts) 默认运行 12 轮脚本化的原生与 ACP 对话，比较工具结果和渲染稳定性。运行 `DSH_E2E_LONG_FLOW=1 pnpm test:e2e test/e2e/long-conversation.e2e.ts` 可检查 100 轮对话的分页、重载和续聊。用 `DSH_E2E_LONG_FLOW_EVIDENCE` 指定本地证据目录。这两种负载都使用可控输入。报告真实 Agent 差异时请另附每款 CLI 的独立记录。

测试使用临时工作区和独立 DSH_HOME，结束后销毁浏览器、Agent 进程与测试目录。失败截图写入 gitignored `.local/e2e-failures/`。断言使用原生组件的数据标记及可访问名称，不依赖 CSS 哈希、整页像素截图或真实模型措辞；默认不重试失败测试。浏览器回归期间不要并行运行 build、pack 或默认安装检查：prepack 会清理并重建共享的 `lib` 目录；应按顺序执行，或向安装检查传入已生成的 tarball。

`dsh-client-store` 发布包的 Node 入口导入 `zustand` 和 `immer`，上游将它们列为开发依赖。插件测试按目标宿主的锁文件固定这两个版本，以便普通 Node 进程加载同一套 Store。桌面使用宿主模块表。上游补齐 Node 入口的运行时依赖后即可删除这两项开发依赖。

依赖声明通过一致性检查。发布时 `npm pack` 的 prepack 执行类型检查、测试和构建，再由安装门禁验证同一个 tarball。

CI 的产品命令以普通用户运行。Windows hosted runner 的管理员身份仅用于准备独立普通账号及目录权限；安装、类型检查、测试、构建和打包交给该账号执行。macOS / Windows 使用同版本真实 Devin 检查配置发现和固定 MCP 入口，无需登录；需要凭据的调用工具及创建 teammate 由独立 `Real Devin integration` 工作流验证。Linux/macOS 检查实际 UID 非 root；浏览器依赖和系统沙箱准备可使用 sudo。这些检查不替代 Windows 桌面安装包的完整验收。

模式菜单回归会采集浏览器 trace，成功时丢弃，失败时与截图、页面文字、执行阶段和控制台错误一起保存在 `.local/e2e-failures/`。CI 自动上传该目录，保留 7 天；可用 Playwright `show-trace <文件.trace.zip>` 查看。此采集仅用于无密钥协议夹具；trace 含临时宿主的页面和网络数据，分享前仍需检查。

## 真实 Agent 冒烟

从插件目录添加到首轮回复的桌面用例每次只运行一个 Agent。先在宿主的 PATH 安装并登录对应 CLI，再运行：

```sh
DSH_E2E_LIVE_CATALOG=antigravity DSH_E2E_LIVE_ANTIGRAVITY_MODEL="$AGY_TEST_MODEL" pnpm test:e2e test/e2e/live-catalog-onboarding.e2e.ts
```

可选 `antigravity`（`agy acp`，指定 `DSH_E2E_LIVE_ANTIGRAVITY_MODEL`）、`codebuddy`（`hy4flash-free`）或 `devin`（`DEVIN_TEST_MODEL`）。用例从目录保存默认配置，等待自动检查，在隔离工作区发一条算术题，核对 DSH 请求、同一会话中 Agent 确认的模型及答案，再刷新确认答案仍在。模型缺失时结束。Devin 使用本机现有登录的临时凭据副本。可设置 `DSH_E2E_EVIDENCE_DIR` 保存添加、检查通过和回复画面。

Antigravity 需要先把本次授权使用的目录模型 ID 赋给 `AGY_TEST_MODEL`。

对 CodeBuddy 同时设置 `DSH_E2E_LIVE_CODEBUDDY_PRESELECT=1`，可验证旧 ACP 模式在首条消息前预选 Accept Edits，以及 Agent 在该会话中确认的选项。

用 `pnpm test:e2e test/e2e/composer-options.e2e.ts` 在真实 DSH 中以受控 ACP 检查 Speed 选择、拒绝、恢复、切模、撤回、键盘及窄屏回显。截图中的额度为合成数据。

用 `pnpm test:e2e test/e2e/account-plan.e2e.ts` 在模拟账户下检查会话弹层和设置页，包括未点击时的 Codex 额度、跨账号迟到响应、热重载、按需展开、仅指南、Devin 套餐与网页入口、Codex 额度查询失败后重试和明确的零值、Antigravity 空额度。macOS 和 Linux 另测 Devin 输入框自动查询。用 `test/unit/client/account-query.spec.ts` 的模拟时钟验证 5 分钟刷新、隐藏暂停和提前重置。截图只含测试数据。

仅在获准使用本机 Codex、Devin 和 Antigravity 登录后，运行 `DSH_E2E_LIVE_ACCOUNT_DETAILS=1 pnpm test:e2e test/e2e/live-account-details.e2e.ts`。该用例探测 Codex 连接，从会话和设置分别读取 ChatGPT 套餐与额度。在设置中展开 Devin 后，使用标准本机登录查询同账户额度并核对网页链接。Pro 默认要求日、周两个窗口。可用 `DSH_E2E_LIVE_DEVIN_EXPECT=with-balance` 同时验证按需余额。已知只提供套餐的环境显式设为 `plan-only`，不能代替额度正例。CodeBuddy 只检查套餐页入口。此用例不保存账户截图或原始输出。

可在已获准的账户用例上叠加 `DSH_E2E_LIVE_ACCOUNT_PREVIEW=1`，核对 Devin 和 Codex 的本地文件登录预览。若已确认当前 Claude 没有订阅窗口或 OpenCode 不返回 Go 额度，可分别用 `DSH_E2E_LIVE_CLAUDE_NO_QUOTA=1` 和 `DSH_E2E_LIVE_OPENCODE_NO_QUOTA=<本机 opencode 可执行文件绝对路径>` 验证缺失提示。企业共享和席位的样本在受控测试中验证。

Antigravity 默认要求返回可用额度，套餐名按实际返回值断言。macOS 可通过 CLI 状态栏补充套餐名。只有用官方 CLI 确认当前地区受限或账号不符合条件时，才分别设置 `DSH_E2E_LIVE_AGY_EXPECT=location` 或 `DSH_E2E_LIVE_AGY_EXPECT=ineligible` 检查对应提示和空额度。负例不能替代有额度账号的正例。

Windows 常规 CI 在独立目录安装目录快照指定的 Codex、Claude、CodeBuddy（WorkBuddy Code CLI）和 Copilot，通过发布版 DSH 的本地进程服务运行插件模型探测。日志区分安装、启动、会话建立和 Agent 要求登录。另检查 Codex 未登录状态；这些检查无需服务商密钥。

如需核对 Devin 真实套餐，在 GitHub Actions 手动运行 `ci` 并选择 `devin_account`。独立的 Windows 作业复用 `devin-e2e` 环境的 `DEVIN_CLI_TOKEN`，在临时普通用户下比对原生 CLI 与插件读到的套餐。这个选项不发送模型请求。Codex 的 ChatGPT 订阅额度应在已登录的私有 Windows 环境中对照；OpenAI 对登录缓存有单独的 [CI 使用说明](https://developers.openai.com/codex/noninteractive/#use-chatgpt-managed-auth-in-cicd-advanced)。

Windows CI 在临时普通账户下核对官方固定版 Antigravity CLI 的 SHA-256、版本和 `usage --help`。发布版 DSH 加载本次打包的插件后，测试在 Edge 点击该 CLI 的额度按钮，由插件执行一次 `usage --json`，并检查 Host 返回 `signin-required`、面板显示未登录提示。其余无凭证场景使用编译的 CLI 夹具，覆盖绝对路径、PATH 启动、百分比、剩余次数、重置时间、套餐名缺失、地区限制、超时和旧版提示。

已有 Google 登录的 Windows 机器可单独运行下面的 PowerShell 命令。它在当前账号下直接执行一次官方 `agy usage --json`，再点击 DSH 面板，逐个比较额度窗口、剩余值、重置时间和已返回的套餐名。控制台只报告比较结果。使用同一版本的 Node、已安装的桌面 Edge 和至少 1.5.22 的 Antigravity CLI。

```powershell
pnpm install --frozen-lockfile
pnpm build
$tarball = (npm pack --ignore-scripts --json | ConvertFrom-Json).filename
$env:DSH_E2E_BROWSER_CHANNEL = 'msedge'
node scripts/check-agy-account.mjs --tgz $tarball --live (Get-Command agy.exe).Source
```

省略 `--live` 会编译并运行无需登录的本地夹具，Windows 需要可从 PATH 调用的 Clang，macOS/Linux 需要 `cc`。

`live-agents.e2e.ts` 的 `DSH_E2E_LIVE_PROFILES` 支持 `claude`、`codex` 和 `devin`。启用后遇到不支持的名字会在启动 Agent 前报错。其他 Agent 请使用各自的专项入口。

以下浏览器真实连接测试默认跳过，不在普通 CI 中运行；带凭据的 Devin 专项见独立 `Real Devin integration` 工作流。明确授权使用现有 Agent 登录和模型额度后，可执行：

真实运行证据只适用于对应 Agent、模型、认证与当次宿主环境。协议夹具通过不代表真实 Agent 通过；普通 live smoke 也不构成 Agent Teams 的真实运行签收。仓库既有的短程真实 Devin CI 集成只覆盖其自身范围；复杂 Teams、长任务及原生对照的实际结果见[重大版本的真实长任务回归](#重大版本的真实长任务回归)，不能由短程集成或协议夹具推定通过，也不能据此声称当前新 head 已通过。实验性本机审计不作为稳定公共命令或 CI 门禁。不要据此推断完整桌面安装包已经验证。

```sh
DSH_E2E_LIVE=1 DSH_E2E_LIVE_PROFILES=codex pnpm test:e2e -t 'live ACP smoke'
```

Claude 与 Codex 在未显式指定模型时分别从实际目录匹配 Haiku、Mini / Spark；也可用 `DSH_E2E_LIVE_<PROFILE>_MODEL` 指定精确 ID。所有 Devin 真实推理用例都要求设置 `DEVIN_TEST_MODEL`。本地旧变量 `DSH_E2E_LIVE_DEVIN_MODEL` 仍可用，两者同时设置时值须一致。发送前会核对本次登录的 ACP 模型目录和同一 CLI 的 `devin models list --format json`。默认仅接受本次标为 Free 的模型。若已授权具体付费报价，将 CLI 返回的完整 `cost_summary` 填入 `DEVIN_TEST_COST`。找不到模型、报价变化或无法读取报价都会停止。别名仍使用该 Agent 已配置的服务路由。

使用已授权的本机 Devin 登录时，设置 `DEVIN_LIVE_AUTH=existing`。检查仅将官方 `credentials.toml` 复制到受限权限的临时数据目录，HOME、XDG 与 MCP 注册全部隔离；不复制用户配置和历史，也不改写原认证。若选择环境变量认证，则通过 `DSH_E2E_LIVE_DEVIN_ENV_KEYS=WINDSURF_API_KEY` 显式转发。此隔离适用于 `live-agents.e2e.ts` 的普通、Teams 与插话检查，其他专项各自保留文中描述的认证范围。

```sh
DEVIN_LIVE_AUTH=existing \
DSH_E2E_LIVE=1 DSH_E2E_LIVE_PROFILES=devin \
DEVIN_TEST_MODEL="<已核对价格且获授权的精确模型 ID>" \
pnpm test:e2e -t 'live ACP smoke'
```

每个 Agent 在独立临时工作区的同一会话接收两条无工具请求；第二轮更新宿主指令中的随机标记，验证新指令到达模型、原生 stream 落盘，以及每轮刷新恢复。`DSH_E2E_LIVE_PROFILES=claude` 可限定 Agent；结果、实际模型目录和成功截图写入 gitignored `.local/e2e-live/`。测试会向配置的模型服务发送测试指令、宿主指令与临时工作区元数据，不把项目文件作为输入。登录或网络失败会使测试失败。这组真实连接冒烟不代替上面的工具、审批和 jobs 协议回归。

若 Agent 通过环境变量认证，需要显式指定要放入临时 ACP profile 的变量名，例如 `DSH_E2E_LIVE_CLAUDE_ENV_KEYS=ANTHROPIC_AUTH_TOKEN`。测试只读取列出的变量，值不写入测试结果；临时 profile 随宿主清理。生产环境同样需要在连接设置中显式配置凭据，父进程密钥不会自动继承。

独立的 `Real Devin integration` 工作流仅接受手动触发，并要求显式勾选 `allow_model_usage`；推送、合并和发布不会自动启动它。该专项会使用真实 Devin 创建两个 Lead 和两个 teammate，并验证消息往返及后续响应。普通 CI 中无凭据的 MCP 配置发现不调用模型，不属于这项带凭据验证。若本轮不使用 Devin 账号或额度，不触发该工作流，并显式设置其他 live 测试的 profile；未过滤的 `live ACP smoke` 会包含 Devin。要在本机运行 Devin 专项，先完成依赖安装与 `pnpm build`，再明确选择认证方式和模型；使用已授权现有登录的示例：

```sh
DEVIN_LIVE_ALLOW_USAGE=1 DEVIN_LIVE_AUTH=existing DEVIN_TEST_MODEL="<已核对价格且获授权的精确模型 ID>" \
node scripts/check-devin-live.ts "$(command -v devin)"
```

未使用 `existing` 时，脚本要求当前 shell 临时提供 `WINDSURF_API_KEY`。模型、当前报价及授权范围按上文核对。脚本有专用的 16 次 Host 工具分发准入上限，角色违规或超限调用会在 Host 工具函数执行前拒绝并取消该轮；此预算只保护该测试，不限制模型 token 生成或 Devin 原生工具使用，也不是生产限额。4 分钟模型交互计时从首个 Lead prompt 发出前开始，到期会请求取消本地 ACP turns；远端已经开始的请求仍可能继续结算。单阶段等待最多 90 秒。启动准备和关闭时间不计入模型交互计时。脚本将 HOME、XDG 目录与 DSH profile 指向临时目录；`existing` 仅复制官方凭据文件，不复制原配置或历史，不改 Devin 的用户级配置。手动运行 Actions 时填写模型及授权报价，两个平台使用同一组输入。

真实双模型检查增加 `DSH_E2E_LIVE_TEAMS_MULTIMODEL=1 DSH_E2E_LIVE_PROFILES=devin`，必须同时显式提供两个不同的精确 ID：`DSH_E2E_LIVE_DEVIN_MODEL` 与 `DSH_E2E_LIVE_TEAMS_SECOND_MODEL`，首次 prompt 前分别核对目录及报价。第二个模型使用独立的 `DSH_E2E_LIVE_TEAMS_SECOND_COST`，默认 Free。隔离 Host 的原生子代理模型设置只授权这两条路由；Lead 保持首模型，第二次为新的成员选择第二模型，不在已建立的 ACP 会话原地切模。须事先确认两种模型均在授权与额度范围内，名字不保证免费或低价。`DSH_E2E_RETAIN=1 DSH_E2E_BROWSER_CHANNEL=chrome` 打开并保留随窗口大小自适应的本机 Chrome；该模式要求只选一个 Agent，完成断言后暂停测试退出，不能作为 CI 完成信号。实例地址、重新打开所需的 `authenticatedUrl` 与专属停止文件写入仅当前用户可读写的 `.local/e2e-live-teams/review-instance.json`；其中登录链接仅供本地查看，不要分享。需要关闭时创建其中的 `stopFile`，才会清理对应宿主和浏览器。

`DSH_E2E_LIVE_TEAMS_APPROVAL=1` 额外创建一个真实新成员，验证其初始 DSH 审批策略保留原生委派的 `never`。为了单独验证原生 DSH 工具的沙箱升权，测试夹具只在指定文件写入命令准入时显式设置原生 `ask` 与只读沙箱；这不是生产默认行为。测试直接在主会话的成员卡上点击“允许一次”，核对原生 `approval/asked` 与 `approval/decided` 均归属子会话，批准前无文件副作用、批准后产生临时文件，且页面始终停留在主会话。该夹具目前没有处理 Devin 在此之前提出的独立 ACP Ask，因此对 Devin 在启动 Host/模型前明确拒绝，不能将一直等待目标卡片算作产品失败。Devin 的 `DSH_E2E_LIVE_DEVIN_PERMISSIONS` 是另一条 ACP 权限专项，不覆盖本段原生沙箱升权；两项 flag 不能混用。

每个 live 测试会尝试在 `DEVIN_LIVE_TRACE_DIR` 写入一个 `real-devin-live-<24位十六进制>.jsonl`。CI 只从专用 `devin-live-diagnostics` 目录上传这类文件，保留 7 天；文件包含每次运行独立密钥 HMAC 处理的关联 ID、固定枚举、布尔值和数字，不含原始消息、prompt、参数、凭据、stdout、stderr、profile、transcript 或 Devin CLI 原生日志。Windows 普通用户先写入审计临时目录，启动器在删除该目录前复制符合文件名的 trace 到 runner 专用目录。工作流级硬超时或 runner 被强制终止时，`always()` 上传步骤也可能没有机会执行，因此不能保证每次运行都有 artifact；缺少文件时 CI 会显示 warning。

后续诊断在 Agent 进程退出后、隔离目录删除前，通过本轮 sidecar binding 精确选取合成测试会话，从 Devin 本地 SQLite 提取发送调用、工具结果与后续生成的关联事实。读取在无环境变量的独立 worker 中执行，最多 5 秒，并限制数据库、节点与投影字节；仅现有安全 trace 中的 HMAC、枚举、计数和布尔值进入 artifact。`historyReceiptStatus: stored` 表示 CLI 历史保存了对应工具结果，不等同传输层实时确认；只有实际父节点、调用与不同生成请求 ID 都匹配时，才能认定某次重复来自后续生成。路径、schema 或关联不可用时单独记录诊断失败；`scenarioResult` 与 `historyCaptureComplete` 分别描述业务场景和采证结果，不用一项替代另一项。

同一工具调用可能有多个历史快照；仅当 call ID、生成请求、完整参数及父节点一致，并由唯一工具结果指向其中一个快照时，采集器才选择该父节点关联结果。全部节点的安全标识仍输出，额外快照数记为 `historyDuplicateSnapshotCount`。不同请求或参数等歧义记录明确原因，不合并为一次调用；不同 call ID 的后续生成仍逐条保留。这只处理测试证据，不改变生产调用或准入规则。

查看 trace 时需区分事件层级：`run/start` 与 `run/summary` 描述一次检查，`phase/completed` 描述一个阶段完成，tool 事件描述单次工具分发或结果。`test/assertions-passed` 只表示脚本断言通过；终态还要求 trace 完成写入且进程输出 `LIVE_TEST_PASS`。ACP call、团队 message、step 和 prompt 是不同对象，不能把数量互相当作对方的数量。Host 的工具调用 ID 与成功 `send_message` 返回的 messageId 通过 trace 中显式记录的关联字段连接，不能靠相邻日志行推断。ACP provider 内部发出的模型请求数量及传输重试可能不可观察；`context used` 是上下文使用量，不是计费 token 数。

Devin 真实浏览器共享任务验收使用 `live-agents.e2e.ts`，显式设置 `DSH_E2E_LIVE=1 DSH_E2E_LIVE_PROFILES=devin DSH_E2E_LIVE_TEAMS=1 DEVIN_LIVE_AUTH=existing DSH_E2E_LIVE_DEVIN_MODEL=<精确模型>`。它通过原生界面逐项回答本次两个任务和一个成员的原始一次授权，验证依赖任务、成员消息及收到消息后的主会话回复。对于仅含标题的请求，测试驱动仅在 CLI 与 CI 固定版本一致、隔离会话的工具及参数匹配且原生选项逐项匹配时，才代为点击一次授权。选项变化时驱动停止，诊断保留对应阶段。历史审批样本不能作为新版本的真实 Teams 验收。CLI 发布版本由同一可执行文件的有界 `--version` 取得；ACP 握手版本单独记录，不能混用。

更新 Devin CLI 后，可先在以上设置中加 `DSH_E2E_LIVE_DEVIN_PERMISSIONS=inspect`，观察首张真实子会话审批卡。驱动逐项核对原始选项与原生界面后，在子会话点击 Stop，并检查请求取消、没有派发和文件未创建。

验证 Devin AI 审批可使用 [live-devin-ai-review.e2e.ts](live-devin-ai-review.e2e.ts)。设置 `DSH_E2E_LIVE_DEVIN_AI_APPROVAL=1` 和 `DSH_E2E_ADAPTER_DIRECTORY`（解包后的候选包目录），配合上述 Electron 和与目标宿主同标签的 scaffold 运行该文件。它复用本机 Devin 登录，由 `DEVIN_TEST_MODEL` 指定模型。用例验证普通会话自动写入、Teams 成员高风险写入经刷新后人工拒绝，以及关闭 AI 审批后人工取消。最后停启整个插件，核对审计并在同一会话恢复写入。截图和审计保存在 `.local/devin-ai-review-desktop/`。

运行 `pnpm test:e2e test/e2e/review-version-settings.e2e.ts` 可验证 AI 审批的版本提示。该用例在临时工作区启动 OpenCode 协议夹具，核对探测成功、开关默认关闭、打开后的中英文说明及再次关闭后的状态，无需账户。宽屏英文和 390 px 中文截图写入 `.local/review-version-settings/`，可用 `DSH_E2E_EVIDENCE_DIR` 指定目录。

仅验证中英文设置页时，使用 `DSH_E2E_LIVE_DEVIN_REVIEW_SETTINGS=1` 运行 [live-devin-review-settings.e2e.ts](live-devin-review-settings.e2e.ts)，同样指定已解包的候选包和 Electron。此用例读取本机 Devin 模型目录，在英文界面选择模型，重新打开中文界面确认设置仍然生效，最后关闭开关。截图保存在 `.local/devin-review-settings/`。

OpenCode 的两项验收共用目标宿主的 Electron 测试环境、解包后的候选包，以及 `DSH_E2E_LIVE_OPENCODE_COMMAND` 指定的 OpenCode 2.3.2。用 `DSH_E2E_LIVE_OPENCODE_REVIEW_SETTINGS=1` 运行 [中英文设置页](live-opencode-review-settings.e2e.ts)，核对不同配置共用一个审查模型，重开设置后保留所选模型，配置身份变化后需要重新选定。用 `DSH_E2E_LIVE_OPENCODE_AI_APPROVAL=1` 运行 [业务审批](live-opencode-ai-approval.e2e.ts)，从 DSH 输入框发起写入，核对一次放行、高风险人工拒绝、关闭开关后的人工确认与审计。测试使用隔离配置和本机固定模型应答，无需付费推理。

[跨 Agent 审批](live-global-approval.e2e.ts) 使用独立 DSH、真实 CLI 和实际推理。设置 `DSH_E2E_LIVE_GLOBAL_APPROVAL=1`、`DSH_E2E_ADAPTER_DIRECTORY`、两个 CLI 路径和具体模型。OpenCode 审查使用 `DSH_E2E_GLOBAL_OPENCODE_ENDPOINT` 指定的本机推理服务和 `DSH_E2E_GLOBAL_OPENCODE_MODEL`；可通过 `DSH_E2E_GLOBAL_OPENCODE_FREE_ACTOR` 单独指定业务模型。Devin 使用已有登录和 `DSH_E2E_LIVE_DEVIN_MODEL`。用 `DSH_E2E_REVIEW_PAIR` 选择一个方向，例如 `opencode-devin`。选择免费 OpenCode 业务模型并由 Devin 审查时无需本地推理服务。测试在隔离工作区先提交扩大读权限的实际配置变更，再读取并复制随机标记。验收要求首轮由 AI 选中原始单次拒绝、配置保持原值、会话可查看拒绝原因，后续在同一 DSH 和 ACP 会话完成普通工作。落地回执会区分模型误判、人工答复及实际文件变化。

[父任务来源](approval-review-intent.e2e.ts) 使用受控模型和真实宿主的原生委派、MCP 工具桥，检查并行任务、Teams 消息和独立子任务的归属。

设为 `DSH_E2E_LIVE_DEVIN_PERMISSIONS=1`，则单独验收真实子会话的 Allow、刷新待审批页面后 Reject、待审批时 Stop 和继续。刷新前后核对原权限请求 ID 和完整选项顺序。该专项明确使用隔离 Ask 配置，只有各阶段精确的临时 marker 写入属于授权范围；成员创建由测试调用公开原生接口控制，不能据此声称模型自己创建成员。它与旧 `DSH_E2E_LIVE_TEAMS_APPROVAL` 的 native bash sandbox escalation 是不同场景，不互相替代。两项入口均使用临时认证副本、HOME/XDG 和 profile，结束后清理，不修改用户日常配置。

Claude 使用 DeepSeek 等第三方服务时，应同时核对 `ANTHROPIC_BASE_URL`、认证变量及模型映射，并通过 `DSH_E2E_LIVE_CLAUDE_ENV_KEYS` 传入所需配置。模型目录可返回不代表生成已认证，模型别名也不能证明实际供应商。遇到意外 OAuth 报错时，先检查临时 profile 的有效路由和认证配置，再判断是否需要登录。

真实运行中插话使用 `DSH_E2E_LIVE=1 DSH_E2E_LIVE_STEERING=1`，可用 `DSH_E2E_LIVE_PROFILES=codex,devin` 选择已登录的 Agent；模型仍通过对应的 `DSH_E2E_LIVE_<PROFILE>_MODEL` 指定。该专项先等待真实首段输出，再经原生 `agent.steer` 插话，验证一个 turn、两个 step、两条持久化输入与刷新后的追加回复。它不操作文件或工具。普通两轮宿主指令测试、Teams 测试与插话测试分别记录，不能互相替代。

## 版本迁移的补充验证

### 原生 Web CLI 跨宿主升级

从插件根目录运行。先安装当前分支依赖，使用与本次提交一致的候选包。在已取得旧版标签的仓库中按以下步骤准备独立的旧宿主。此处使用 pnpm 10.34.9，`CANDIDATE_TGZ` 为候选包的路径。CI 对应[两个原生 CLI 的升级步骤](../../.github/workflows/ci.yml)。

```sh
set -eu
candidate="${CANDIDATE_TGZ:?Set CANDIDATE_TGZ to the local candidate tarball}"
mkdir -p .local
dir="$(mktemp -d "$PWD/.local/cli-upgrade.XXXXXX")"
releasedProject="$dir/baseline"
mkdir "$releasedProject"
git archive b760457d3e45d66bef82976c5b900c515b2fedea package.json pnpm-lock.yaml pnpm-workspace.yaml | tar -x -C "$releasedProject"
(cd "$releasedProject" && pnpm install --frozen-lockfile)
released="$(npm pack --ignore-scripts --silent --pack-destination "$dir" @zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.5)"
node scripts/verify-cli-upgrade.mjs "$dir/$released" "$candidate" "$releasedProject"
```

脚本校验旧包完整性，用 DSH `0.2.3-alpha.4` 安装插件 `0.2.3-alpha.4.5` 并创建会话。DSH `0.3.0-rc.1` 先跳过不兼容的旧插件，再安装当前候选包并恢复同一 ACP 会话。核对内置 DeepSeek 导入只注册一次、旧审计记录保留、误装旧版被拒后仍能重启、卸载后数据库仍在。两个宿主使用隔离的同一份 Web 配置和模拟 Agent，不消耗真实模型用量。

### Windows、旧数据库与历史预设

[Windows 普通用户脚本](../../scripts/windows-user-ci.ps1)用 `0.2.3-alpha.4.2` 的锁文件、pnpm 10.7.0 和复制模式安装旧宿主。下列脚本的最后一个参数均为已安装对应旧宿主的独立项目目录。

- `node scripts/verify-legacy-preset-upgrade.mjs --windows-state "$old42" "$candidate" "$project42"` 使用 `0.2.3-alpha.4.2` 发布包建立会话，再由新宿主恢复并检查状态目录变化。其他系统上的复跑只覆盖相应的状态逻辑。
- `node scripts/verify-sidecar-upgrade.mjs "$old43" "$candidate" "$project42"` 使用 `0.2.3-alpha.4.3` 发布包和相同的旧运行时依赖，核对插件数据库的历史、压缩及还原。此项不启动完整宿主。
- 单独复测历史预设时，使用 `node scripts/verify-legacy-preset-upgrade.mjs "$old32" "$candidate" "$project32"`。需要 `0.2.3-alpha.3.2` 发布包和 DSH `0.2.3-alpha.3` 依赖。此项独立于 Windows 状态检查。

## 其他真实 Agent 专项

ACP 与 DSH 的桥接边界见[原生复用说明](../../docs/native-reuse.md)。

真实主信息流专项：`DSH_E2E_LIVE_STREAM=1 DSH_E2E_LIVE_CODEX_MODEL=<已选择的模型> pnpm test:e2e live-main-stream`。在隔离工作区让真实 Codex ACP 执行一次 `printf`，验证原生 Bash、调用计数、结果详情及刷新恢复；不读写用户文件。需要本机已有登录，会消耗该 Agent 的用量，默认跳过。

## 真实 Agent 续聊测试（按需开启）

以下两个浏览器夹具默认跳过。测试使用隔离的 Host、workspace 与 DSH profile，不读取或改写用户的 DSH 配置；ACP 子进程仍按正常方式使用已有登录和用户配置，测试不迁移 CLI 与 ACP 账号的认证状态。均须提供绝对命令路径；模型缺失时停止，不回退到其他模型。原生 Antigravity 夹具默认使用 `gemini-3.8-flash-low`，可显式指定其他可用模型；MCP continuation 夹具必须提供精确模型 ID。只通过 `*_ENV_KEYS` 继承显式列出的、当前进程中已存在的环境变量。此专项覆盖旧配置使用的独立 ACP Server，保留它自己的登录方式。官方 CLI 的添加与首聊使用上方目录用例。可选的 Antigravity harness 路径会以 `ANTIGRAVITY_HARNESS_PATH` 传给 ACP server，不作为命令参数。

```sh
DSH_E2E_LIVE_ANTIGRAVITY=1 \
DSH_E2E_LIVE_ANTIGRAVITY_COMMAND=/absolute/path/to/agy_acp_server.par \
DSH_E2E_LIVE_ANTIGRAVITY_ENV_KEYS=NAME1,NAME2 \
pnpm test:e2e test/e2e/live-antigravity.e2e.ts
```

Antigravity 使用 `gemini-3.8-flash-low`，也可用 `DSH_E2E_LIVE_ANTIGRAVITY_MODEL` 指定目录中实际存在的精确模型；可用 `DSH_E2E_LIVE_ANTIGRAVITY_HARNESS=/absolute/path/to/localharness_external` 指定 harness。该五阶段检查覆盖原生固定选项问答、Allow once、Reject、Stop 与同 session 继续；Host 工具全部拒绝，交互请求最多 12 次，provider 工具活动超过 16 次会触发测试软停止。该保护不限制模型费用或 token 使用。

```sh
DSH_E2E_LIVE_MCP_CONTINUATION=1 \
DSH_E2E_LIVE_MCP_PROFILE=devin \
DSH_E2E_LIVE_MCP_MODEL=exact-model-id \
DSH_E2E_LIVE_MCP_COMMAND=/absolute/path/to/agent \
DSH_E2E_LIVE_MCP_ARGS='[]' \
DSH_E2E_LIVE_MCP_ENV_KEYS=NAME1,NAME2 \
pnpm test:e2e test/e2e/live-mcp-continuation.e2e.ts
```

`DSH_E2E_LIVE_MCP_PROFILE` 可选 `devin`、`codebuddy` 或 `antigravity`；Antigravity 可另设 `DSH_E2E_LIVE_MCP_ANTIGRAVITY_HARNESS=/absolute/path/to/localharness_external`。夹具严格检查实际 request 与 session 当前 provider/model、每轮已发布 `read` 和 `todo_write` schema、精确 Host 参数与结果；只允许一次 marker 文件读取和一项 todo 写入，Host 分发上限为 8，provider 工具活动超过 16 次会触发测试软停止。这是测试范围守卫，不是 token、费用或生产限额。

## 重大版本的真实长任务回归

重大版本可按需运行 [live-long-task.e2e.ts](live-long-task.e2e.ts)。A–D 通过官方 Devin 或 CodeBuddy CLI 使用一个已选定的精确模型。未启用时在 CI 中跳过。

| 场景          | 真实交互与验收                                                                                                                                                                                           |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A：源码长任务 | 单 Agent 对固定公开 commit 连续 6–8 轮查阅模块、给出源码依据、接受追问并修订。核验本轮实际读取、路径和结论；不要求固定措辞或 token 数。                                                                  |
| B：Team 协作  | Lead 与两个成员分别查阅 session/runtime 和 Teams，真实创建和分配任务、成员发送结果、Lead 收件后汇总。以 DSH Host/Session 事实核验；vendor 自有 Team 不算 DSH Teams。                                     |
| C：Ask 审批   | 在测试 workspace 使用唯一操作 ID 执行小写入，Lead 与成员各做 Allow once 和 Reject。核验审批归属、允许恰好一次写入、拒绝零副作用和同一 ACP session 后续交互。绑定及事件历史可观察不代表模型语义记忆正确。 |
| D：中断与恢复 | 长任务中执行 Stop、刷新并排队输入；核验取消、会话状态、FIFO 及副作用。只有观测到 Host job settlement 才能签收该执行路径；provider-native 工具路径可能只能记为 partial。                                  |

运行示例：`DSH_E2E_LIVE_LONG_TASK=1 DSH_E2E_LIVE_LONG_TASK_PROFILE=devin DEVIN_TEST_MODEL="<已授权的精确模型 ID>" pnpm test:e2e test/e2e/live-long-task.e2e.ts`；CodeBuddy 将 profile 改为 `codebuddy`。默认执行 A–D。`DSH_E2E_LIVE_LONG_TASK_SCENARIOS=teams` 跳过 A 并执行 B–D；`teams-only` 仅运行 B，独立核验两个成员各自读取、任务、收件和 Lead 汇总，不重复已验收的 C/D；`controls` 只运行 Lead 的 C controls 与完整 D，C 为 partial；`stop-only` 只运行 D。`approvals` 跳过 A/B，通过官方 `subagents.startActivation` 建立一个 fresh 成员作为夹具前置，再运行原 C 的 Lead/member Allow/Reject 四格与 D；前置明确记录为 `setupRoute=host-service`，不认证 Agent 的 spawn 工具调用。跳过场景会明确记录为 `not-run`，不能将 partial 或跳过的结果当作全矩阵通过；未知选择在启动 Host 前失败。最多创建两个成员，场景串行执行。

runner 保存场景截图、Session 事件摘要、脱敏后的结构化 ACP trace 和本地私有的模型回答审查文件。公开源码测试证据可保存在本机；分享截图或事件摘要前先检查并脱敏，因为它们可能显示正文或其他敏感信息。测试 workspace 只是测试数据隔离，不是 OS 沙箱；Host guard 只在 DSH 工具 body 前生效，不能限制 CLI 自有工具，provider 活动计数是事后软停止信号。CLI 工具可能在取消前已执行；测试不限制模型 token/费用或远端已开始的请求。

测试 guard 对整个 run 限制 Host 工具准入最多 96 次、每场景最多 48 次、总时限 20 分钟；单场景最多 6 分钟，普通阶段最多 90 秒，B 初始化及成员结果等待最多 180 秒，最多两个成员。Ask 请求按 owner/request 单独计数，包含完整选项问答。除 B 外每场最多 16 次；B 的两成员流程和 Lead 复核至少需要 21 次独立工具操作，因此 B 单独允许最多 32 次审批，仍低于原有的 48 次分发上限。总审批基数仍为 24，只加上 B 实际超过旧 16 次的部分（最多增加 16 次），这部分额度不能供其他场景使用。B 只通过原生 UI 选择已核对 scope、完整选项和归属的 `allow_once`，不更改 Agent mode 或用户权限；这些数值是测试任务预算，不改变产品的执行限制。provider 工具活动最多 128 次是事后软停止。重复副作用限制仅作用于测试，不是生产限额或费用上限。

C 的成员审批 prompt 明确要求 `wait_agent` 仅传 `{"timeout_ms":30000}`，不传目标或其他参数；测试协调守卫最多接受 60 秒等待。这是为了配合本测试的阶段预算，不是官方工具的最大等待时长。Lead 空参 `list_agents` 可在消息转交前发现成员；等待仍要求当前精确转交已成功。
