# DSH 0.2.3 alpha.1 至 alpha.3 兼容评估

2026-11-30。评估起点为已发布的适配器 `0.2.2-rc.5.7`（`main@22feeb5`）。建议将首次移植目标定在 **DSH `0.2.3-alpha.3`**，保留 RC.5 发行包供旧宿主使用。版本声明继续精确锁定。下列试验使用隔离配置、本地受控输入和 npm 发布包。

## 各版迁移范围

| 上游版本                                                                                               | 相比前一版的影响                                                                                                              | 适配决定                                                                                                            |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.1) · `d98f5d6` | 从 RC.5 直接过渡。系统指令改为分段增量，工作目录与工作树契约调整，Teams 入口迁入会话状态面板，部分包子路径与类型导出移除。    | 先修 Host 入口、指令重建、目录绑定和 Teams 面板。                                                                   |
| [alpha.2](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.2) · `4b399c3` | Node 要求变为 `^24.22.3 \|\| >=26.13.1`。Cordis 从 alpha.1 标签的 4.1.0 变为 4.2.0-alpha.1，Loader 等配套包也重新发布。       | 对齐插件的 `.nvmrc`、`engines.node`、`scripts/check-toolchain.mjs`、CI 及传递 peer。现有规则接受 Node 24.19 和 25。 |
| [alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3) · `841f76d` | 工具执行器改为可组合注册表，每个模型步骤单独确定可调用工具。前端迁至 React 19，部分 UI 包成为动态插件，原生子会话可直接切模。 | 在同一个宿主版本上完成工具准入、界面和子会话模型迁移，再运行安装与桌面验收。                                        |

## 影响会话正确性的改动

1. **续聊中的系统指令。** 现版 `src/domain/session/host-system-prompt.ts` 在没有单独的 `options.system` 时只读第一条系统消息。用初始、替换、撤回三条上游格式的消息调用发行代码，三次均得到初始文字。按来源名、顺序和 `contentIndex` 重建当前有效指令，处理重置、撤回和旧版整段消息；把变更仅送达一次。覆盖策略或技能在第二轮变化、压缩后重建及断线重连，检查外部 Agent 实际收到的文本。[上游系统指令迁移指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.1/docs/upgrade-guide/v0.2.2-rc.5/system-prompt-integrations/guide.md)
2. **工作目录、恢复和交接历史。** alpha.1 用 `workspace-root/change` 记录宿主移动，恢复旧记录时忽略旧 `working-directory/change`。发行代码 `src/host/handoff/destination.ts` 的冷读探针在只有新事件时得到会话初始目录，在新旧事件混合时得到旧事件的目录。在线监听、会话投影和冷读都需遵循同一宿主规则。工作树守卫改接 `enter_worktree`、`exit_worktree` 及宿主直接移动，在创建工作树或改变绑定之前完成核验。测试旧会话重启、新旧事件混合、分叉后继续、目录变更期间回读授权的撤销。[宿主目录实现](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.1/packages/session/working-directory/src/index.ts)
3. **MCP 工具、审批与历史回读。** 在 `src/host/tools/step-tool-admissions.ts`、`tool-directory-owner.ts`、`bridge.ts` 复用宿主为该步取得的 `ToolStep`，按工具定义的身份和本步状态复验。为 `read_handoff_history` 等有条件工具使用按 Agent 授权的注册表。Native 与 PTC 应分别保持宿主的入口范围，PTC 的程序入口不能被展开成一批可直接调用的工具。验收要覆盖热替换同名工具、取消、两窗并排、仅预览无权限、确认发送后才授权，以及停用后的迟到调用。[上游迁移指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.md)
4. **模型切换。** alpha.3 的原生主会话模型菜单仍会在后台写全局默认模型。保留现有的每会话目标选择、版本核验后恢复默认值，以及跨服务“空白优先、主动交接”的行为。原生子会话已有支持运行中和冷成员的带授权选择，可先接入它，再迁移 `src/host/teams/member-models.ts` 的待选状态。先让升级前已有的待选意图成功消费，并验证外部 Agent 拒绝、取消或未确认时的恢复，再删除旧持久化路径。[原生主会话](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/api/session-controller/src/commands.ts#L166) · [原生子会话](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/subagent/subagent/src/manager.ts#L665)

## 界面和可删的重复实现

- **Teams 管理和审批卡。** 原生 `subagent-catalog` 页头入口和 footer 已经移除。`src/client/ui/native-team-ui-lifecycle.ts` 仍等待它，导致管理入口无法挂载。迁入会话状态面板，为 ACP 动作使用独立标识，保留宿主的进度入口。普通会话现在也能在右栏续聊。插件在 `UnroutedHistoryDock.ts` 仅为 `mainView` 绑定模型菜单，跨服务协调器要求有本窗选择证据。仅右栏打开的会话有跳过“空白／交接”选择的风险，尚无实际传输历史的证据。要在独立桌面分别操作主窗和右栏，检查确认框归属和目标 Agent 收到的首条内容。[原生面板入口](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.1/packages/client/ui-subagent/src/client/index.ts)
- **组件和样式生命周期。** alpha.3 推荐从 slots、primitives、dockkit 的 `/client` 取得前端值；浏览器保留旧名称别名，Node 根入口只导出空 Host。更新类型、测试别名、动态挂载清单与本地打包校验。在 `tsdown.config.ts` 采用宿主随挂载安装和卸载的样式元数据，验证停用、重启及多窗口。套餐气泡可以复用所在 document 的 portal 和 viewport，将点击刷新、手动关闭和边缘定位纳入替换条件。[动态包指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/docs/upgrade-guide/v0.2.3-alpha.2/client-packages-dynamic-plugins/guide.md) · [React 19 指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/docs/upgrade-guide/v0.2.3-alpha.2/react-19-client-runtime/guide.md)
- **可选原生能力。** 新模型菜单支持插件提供二级面板，适合低频 Agent 设置。保留输入框旁用户主动查询的套餐入口。连接器账户管理、按需 MCP、Sidechat 和 SSH 执行环境各有独立的启用条件。CLI 权益仍要由已登录的 Agent 提供；原生分叉和 ACP 跨服务交接具有不同的历史授权；远程工作区的工具也不能据此自动使用本机 CLI 的身份。[模型菜单扩展点](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.1/packages/client/ui-model-selection/src/client/slots.ts) · [执行环境](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.3-alpha.3/packages/experimental/environment-local)

## npm 实测

以同一份已发布的 RC.5.7 安装包作对照。在隔离目录安装各标签对应的官方 npm 依赖；生产类型检查从没有旧版依赖作为父目录的临时源码运行。重定向实验包沿用原 JS，仅调整包声明。alpha.3 的类型诊断另移除 npm 上未发布的两项旧开发依赖并对齐 React 19。这样的实验包用于定位问题。

| Host                  | 官方 RC.5.7 包              | 重定向实验包与运行状态                                                                                                                     | 生产 TypeScript 诊断     |
| --------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| RC.5 对照             | 正常                        | 原生 `session/list`、插件 `dshAcp/health` 和 `dshAcp/ownedProviderRoutes` 均返回 HTTP 200、`ok=true`。                                     | 使用原发行版本作行为对照 |
| alpha.1，Node 24.19.0 | 空宿主即启动失败            | `dsh-app-boot` 从已发布的 `cordis-plugin-loader@1.1.0` 导入未导出的 `EntryValidationError`；尚未走到插件版本校验。单独加载插件入口也失败。 | 8                        |
| alpha.2，Node 24.22.3 | 被宿主按 `engines.dsh` 拒绝 | 安装、Web 启动与卸载检查通过。原生 RPC 返回 200，两项插件 RPC 均返回 404。                                                                 | 14                       |
| alpha.3，Node 24.22.3 | 被宿主按 `engines.dsh` 拒绝 | 安装、Web 启动与卸载检查通过。原生 RPC 返回 200，两项插件 RPC 均返回 404。103 项原 DSH 开发包中 2 项旧 executor 没有该版本。               | 32                       |

三版直接导入发行包的 Host 入口都报 `ERR_PACKAGE_PATH_NOT_EXPORTED`。首个共同阻断点是 `src/host/subagent/external-projector.ts` 对 `@deepseek-ai/dsh-llm/brand` 的运行时导入。`MessageId` 可从新包公开根入口取得。alpha.2、.3 的 Cordis 应按发布版本从 `ctx[Context.root]` 取得根上下文，检查热卸载时作用域一致性。三版的定向测试都出现失败，本轮没有将新宿主上的真实 Agent、原生桌面、跨平台兼容列为通过。诊断命令为 `tsc --noEmit -p tsconfig.json`、导入打包后的 Host 入口、仓库 `scripts/install-gate.ts`，以及向启动后的已鉴权 Host 发送上述三项 RPC。本地原始日志位于 `.local/alpha023-matrix/`。[上游公开导出](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/llm/llm/src/index.ts) · [Cordis 根上下文迁移指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.1/docs/upgrade-guide/v0.2.2-rc.2/cordis-root-and-intercept-metadata/guide.md)

## 建议合入顺序

1. **先让插件在 alpha.3 真正加载。** 锁定确切 Node、Cordis、DSH 及 React 版本，替换已撤销的导入和开发依赖。给安装检查加一项插件 RPC 正向断言；再通过插件加载一个协议夹具、发送第一条消息、停用后确认路由撤销。
2. **再迁移会话和工具。** 先对齐系统指令、工作目录、工具身份、审批和撤销语义。以 RC.5 旧数据验证重启后的分叉、绑定与交接；覆盖 Native、PTC 和创造模式工具，核对取消后没有迟到放行。
3. **最后做桌面和可选精简。** 在同一候选包上实测主窗、仅右栏会话和并排会话的切模、默认空白、主动交接、Teams 管理及热停启。只有远端模型确认和旧状态兼容都通过，才删掉重复的子会话模型管理代码。独立桌面通过后，再启动跨平台发布检查。

## alpha.3 移植

插件分支 `0.2.3-alpha` 以官方标签 `dsh-v0.2.3-alpha.3` 为唯一宿主，Node 构建基线为 `24.22.3`。上表记录的是旧安装包的诊断结果。

| 已采用的宿主接口                                      | 效果与保留边界                                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Cordis 公开 root、DSH LLM 根导出与插件 RPC            | 新安装会核对会话认证和插件返回的模型路由。宿主页面能打开但插件挂载失败时，检查会失败。                  |
| ToolStep、原生和 PTC root registry、AgentToolRegistry | 宿主管理该步可见的工具。同名热替换后重新准入，插件继续核对历史读取范围、请求发起者和审批有效期。        |
| 系统提示分段与工作目录投影                            | 更新或撤回指令后只传递有效内容。模拟旧记录及工作树切换时检查同一绑定的执行目录与 fork 能力。            |
| subagents.selectModel 与成员级授权                    | 新成员选择由宿主持久化；旧版本已存的待选项仍可迁移。发起人同时需要相应的成员权限。                      |
| 会话状态面板、侧栏导航和 DSH 管理的样式表             | Teams 设置和审批随当前会话展示。右栏发起的切换在右栏完成，卸载时由宿主撤回样式。                        |
| alpha.3 的模型切换前置检查                            | 在支持原地切模的同一 Agent 会话中保留远端确认。原生或其他插件的拒绝、取消以及真实压缩失败均须照常生效。 |

alpha.3 的公开事件派发只返回已绑定的回调，无法区分全局监听来自哪一项插件。同 Agent 切模需要在运行时核对该固定版 Cordis 的钩子归属，才可只处理官方压缩器的“缺少目标容量”。如果后续版本改变注册结构，插件保留宿主的拒绝结果。这是下次升级优先复测的边界。

维护者可用 `DSH_UPSTREAM_CHECKOUT` 指向一个独立的官方 alpha.3 worktree；运行宿主的 `pnpm run build:artifacts` 后，在插件仓库运行 `pnpm verify:source-reference` 和 `pnpm typecheck:e2e`。候选包使用项目的 prepack 检查生成。独立桌面测试的 `DSH_E2E_ADAPTER_DIRECTORY` 指向同一份解包产物，`DSH_E2E_ELECTRON` 指向宿主锁定的 Electron 可执行文件。

[Orca 与 T3 Code 的五项采用及验证范围](orca-t3code.md)

### 本地验收结果

2026-11-30，macOS。预发布候选包 `0.2.3-alpha.3.1` 的 SHA-256 为 `d24d628d6b8fc32d08e7f6c916c9ec02ace181369a93943516a60f16702faef2`。

- 官方宿主构建的 8 项检查全部通过。插件 prepack 完成生产、测试类型检查、3,452 项测试、构建及打包。3 项可选的 Qwen 在线测试跳过。E2E 单独通过类型检查。
- 同一 tarball 在全新配置中完成安装、已鉴权插件 RPC、卸载。原生 Standard 的 37 项工具在 HTTP 和 stdio 两种链路中返回相同名称、描述及输入 schema。
- 隔离 Host 与 Electron 44.11.5 完成 11 组、58 项回归，包括首轮预选、拒绝和重试、同 Agent 切模、创造模式工具热装卸、Teams 冷恢复、工作树分叉、套餐气泡、侧栏及双窗交接。已验证支持原地切模的 OpenCode 路径；对于不能确认切模的 Agent，四种普通模式均保留原模型并提示另开。
- CodeBuddy 的成功与非零 Bash 退出证据来自本机真实 CLI 和受控模型响应。其余上述桌面流程复用协议夹具。此次验证未覆盖跨平台 CI、真实企业席位账单或付费 Devin 任务。
