# 策略插件开发接口

[English](policy-plugins.en.md)

配置 Agent 模式、项目授权、团队后台或 AI 审批，见[会话权限指南](permission-policy.md)。

先按请求类型选用 Host 本地事件。每条 `session/request_permission` 最多进入前两条链中的一条。同一规则可以同时监听两者。

| 事件                                    | 适用范围                                                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------- |
| `dsh-acp/permission-policy`             | 多种授权范围或无法用原生二选一卡片表达的 ACP 选项。                                    |
| `dsh-acp/binary-permission-policy`      | 原生二选一卡片能表达的 ACP 请求。                                                      |
| `dsh-acp/elicitation-permission-policy` | [经过核实的 Codex MCP 单次授权表单](#codex-的-mcp-审批表单)。                          |
| `dsh-acp/pre-tool-policy`               | [Antigravity 的原生命令](#让-antigravity-在同一轮读到命令拒绝理由)，只支持拒绝或交回。 |

Agent 直接执行自带工具或直接调用 MCP 时，插件收不到对应的 ACP 审批请求。Devin 仅对工具桥已核实的 DSH 工具开放前两条策略链。DSH 执行端仍独立检查权限。

## 安装与公开入口

从 `@zaimokuza/dsh-acp-adapter/permission-policy` 导入类型、Cordis 事件声明和默认导出的策略服务类。在同一 Host 上通过 DSH 加载组合插件，挂载一次共享服务，规则插件声明依赖 `acpPermissionPolicy`。

适配器不会自行安装策略服务。仅注册监听器或监听原生 `approval/request` 均无法接入这些策略事件。由适配器发起授权流程，切勿向客户端公开策略服务或自行调用 `evaluate()` 代答。

以下 `policy-rules.ts` 示例拒绝 Antigravity 的执行类请求，其他请求交给下一条规则。

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { AcpExternalPolicyDecision, AcpExternalPolicyRequest } from '@zaimokuza/dsh-acp-adapter/permission-policy'

export const inject = ['acpPermissionPolicy']

export function apply(ctx: Context): void {
  const rule = async (
    request: AcpExternalPolicyRequest,
    next: () => Promise<AcpExternalPolicyDecision>,
  ): Promise<AcpExternalPolicyDecision> => {
    if (request.signal?.aborted) return 'cancelled'
    if (request.profile !== 'antigravity') return next()
    if (request.params.toolCall.kind === 'execute')
      return { decision: 'deny-once', reason: '此会话禁止执行命令。' }
    return next()
  }
  ctx.on('dsh-acp/permission-policy', rule)
  ctx.on('dsh-acp/binary-permission-policy', rule)
}
```

在组合插件 `index.ts` 中先挂载服务，再依次挂载规则。

```ts
import type { Context } from '@deepseek-ai/cordis'
import AcpPermissionPolicy from '@zaimokuza/dsh-acp-adapter/permission-policy'
import * as rules from './policy-rules.js'

export async function apply(ctx: Context): Promise<void> {
  await ctx.plugin(AcpPermissionPolicy)
  await ctx.plugin(rules)
}
```

卸载组合插件会清理服务和规则。单独卸载规则或适配器主插件时，独立挂载的共享服务可能仍在运行。

规则应传递 `request.signal` 并在取消时释放资源。不要打开审批 UI、调用 `approval.request()` 或重新执行工具。Agent 提供的参数不能证明策略、身份或授权。

## DSH 补丁预检

收到 `session/request_permission` 时，适配器先确认当前 MCP 连接中的 `apply_patch` 来自 DSH 官方文件工具，并加载该工具实际使用的解析器。参数必须由这条请求直接提供，位于 `rawInput` 或经严格核实的 MCP 包装内（CodeBuddy 的 `rawInput.params`、Codex 的 `rawInput.arguments` 或 Antigravity 的 `rawInput.Arguments`）。自动语法拒绝只适用于仅含非空字符串字段 `input` 的请求，上限为 262,144 个 UTF-16 代码单元。策略和审批卡可能看到此前工具更新补充的参数。由于这些内容可能还没传完，适配器不会仅凭它们判定语法错误。预检不读写目标文件，也不判断补丁能否应用到当前文件。

启用「执行主机」后，插件仍可预检由 DSH 官方 `switch` 模式包装的工具，前提是能核实原工具、参数定义和执行函数均未被替换。预检不会选择主机、建立 SSH 连接或放宽授权。自定义路由、显式主机参数或无法核实的包装不会触发自动语法拒绝。

- 语法明确无效时，适配器在进入策略链之前选择唯一的 `reject_once`。没有唯一选项时取消该请求。两种情况都不会弹卡，也不会授予权限。
- 身份和参数明确时，策略收到的 `params.toolCall.rawInput.input` 保留完整补丁，包括从上述包装中解出的正文。文件清单仅供人工查看。附带字符串 `toolSummary` 时仍可生成清单。超过解析上限的完整补丁继续交给策略。
- 本连接的工具身份相互冲突、补丁正文缺失或参数有歧义时，策略不能自动允许。人工确认仍受撤权约束。Agent 自带的同名工具不会仅凭名称认作 DSH 工具。
- 策略事件仍由原始选项决定。可展开的补丁卡片使用 DSH 的固定选项问答，不能只靠监听原生 `approval/request` 管控 ACP 请求。DSH 在执行工具时仍独立检查权限。
- 当前审批回执只包含选项 ID 或取消结果。简短的语法提示随同一 Agent、同一 ACP 会话的下一次独立 `session/prompt` 发送。中断或更换会话可能丢弃提示。

### 验证与反馈

在隔离工作区内，让测试 Agent 对实际公布的 DSH 工具发出两次请求。先用 `{"input":"*** Begin Patch\n"}`，再用 `{"input":"*** Begin Patch\n*** Add File: hello.txt\n+Hello\n*** End Patch"}`。在需要人工审批的配置下，只有第二次应该弹卡。选择拒绝即可完成验证。

在会话顶部选择 **更多操作 → 排障与反馈 → 操作记录**。使用 **导出安全摘要 → 下载 JSON**，在 `audit.rows` 中找到对应时间的 `permission.bridge`。预检拒绝的状态为 `invalid-patch`，正常进入审批的状态为 `approval-required`。反馈时提供附近几条记录的 `summaryCode` 和 `status`、DSH 与插件版本、Agent 名称与版本、策略插件名称与版本，以及工具来源和参数字段名即可。请勿公开原始会话、完整补丁、路径或凭据。

## 请求与返回契约

| 字段            | 含义                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------ |
| `agent`         | 实际执行的 DSH `Agent` 对象，保留实时身份。父会话代呈请求时仍指向实际执行的子会话。              |
| `requestId`     | 与 `asked` 和 `decided` 审计对应的请求 ID。禁止只按外部 `toolCallId` 缓存决定。                  |
| `profile`       | 适配器解析的 runtime，缺省为 `generic`。配置名称、ID 和请求 `_meta` 均不能替代它。               |
| `dshTool`       | 可选。`name` 来自桥接工具的当前有效定义。自带工具、其他 MCP 服务或只有显示标题时省略。           |
| `params`        | 首次异步等待前克隆并冻结的 ACP 请求，含原始选项 ID、类型和名称。                                 |
| `transportKind` | 可选。仅取本次 `session/request_permission` 的 `toolCall.kind`，不从之前的工具更新或元数据补全。 |
| `signal`        | 请求与服务生命周期的合并取消信号。规则需响应取消，等待超时不授予权限。                           |

`params.toolCall.kind` 沿用既有的操作分类。例如，Antigravity 的 `call_mcp_tool` 可能把文件读取和补丁都标为 `execute`。核实目标后，策略收到的分类分别是 `read` 和 `edit`，`transportKind` 仍是 `execute`。若还要拒绝所有原始类型为 `execute` 的请求，可在上例同一条规则中判断 `request.params.toolCall.kind === 'execute' || request.transportKind === 'execute'`。授权某个 DSH 工具时，请核对 `dshTool.name` 和实际参数。仅凭类型无法确认工具身份。

策略可以直接返回以下字符串，也可以返回带说明的 `{ decision, reason?: string }`。

| 结果             | 适配器行为                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------- |
| `allow-once`     | 只有允许机器答复且能唯一确定单次 `allow_once` 时才选中对应 ID。其余情况保留人工选择，不升级为长期授权。 |
| `deny-once`      | 选择唯一可用的 `reject_once`。无法表达拒绝时取消请求，避免再出现允许选项。                              |
| `not-applicable` | 结束本次策略链，交回原有审批流程。要让下一策略判断，请调用并返回 `next()`。                             |
| `cancelled`      | 取消本次授权，不打开人工允许降级。                                                                      |
| `failed`         | 取消授权，并使用原生反馈说明规则不可用、本次未授权。抛错和非法返回按此处理，不暴露异常详情。            |

请提供简短、适合向用户和 Agent 公开的理由。转交人工时，审批卡先显示理由，再显示原始操作和选项。策略拒绝或取消时，适配器会在同一执行者和 ACP 会话下一次已准入的 `session/prompt` 中附带一次理由。外部 Agent 当前回合的内部推理步骤仍只收到标准权限答复。适配器不会为此发起模型调用。停止请求、关闭连接或替换执行者后，待发理由会丢弃。每条说明最多 512 个字符，每个连接保留最近 16 条。自动允许和规则故障不会转发理由。

策略只决定当前请求。适配器完成审计、取消及实例身份检查后才回复 ACP。

## 让 Antigravity 在同一轮读到命令拒绝理由

在 Apple 芯片 Mac 上，策略插件可为直接启动的 `agy acp` 或 `agy acp --stdio` 注册 `dsh-acp/pre-tool-policy`，在执行 `run_command` 前拒绝该次调用或交回 CLI 的原生规则。适配器按文件大小和 SHA-256 核对已验证过钩子行为的 Google 发行文件，目前覆盖 1.5.12 的 Darwin arm64 构建。启用这项策略后，若无法验证钩子，适配器会停止本次启动并提示原因。普通会话可继续沿用原生审批。

```ts
ctx.on('dsh-acp/pre-tool-policy', async (request, next) => {
  if (request.params.toolCall.kind === 'execute')
    return { decision: 'deny-once', reason: '此工作区禁止执行命令。' }
  return next()
})
```

`AcpPreToolPolicyRequest` 包含执行 Agent、会话 ID、工具调用和取消信号。`AcpPreToolPolicyDecision` 支持带非空公开理由的单次拒绝，或 `not-applicable` 交回 CLI。也可 `return next()` 继续委托。拒绝以 `phase: 'pre-tool'` 和实际调用 ID 记入审计，理由在当前轮送达。交回后 CLI 仍可能请求审批。

## 多策略顺序与生命周期

Cordis 按顺序调用处理者。前面的允许可能使后面的拒绝没有执行机会，部署时请核对注册顺序。

1. 默认按注册顺序调用，`{ prepend: true }` 可将监听器前置。作用域按原始 Agent 和祖先过滤，兄弟会话互相隔离。
2. **`return next()`** 委托下一条规则。若所有规则都委托到底，链尾返回 `not-applicable`。已开启 AI 审批时，符合条件的请求可交给审查模型。不要在调用 `next()` 后改写下游决定。
3. **直接返回 `not-applicable`** 结束外部策略链，跳过适配器的 AI 审批。普通二选一请求仍可能由 DSH 原生审批链上其他处理器应答。若要求人工确认，也需检查 DSH 和 Agent 的配置。

规则注销后不再接收新请求，仍须清理已接收的工作。服务卸载时取消在途请求并等待回调结束。忽略取消的同进程回调会阻塞卸载。

## 核实工具来源

普通交互问题、合成的内部审批、ACP 客户端文件与终端操作有独立处理路径。父会话只代呈请求，回复、执行身份和审计仍归实际执行的子会话。取消或实例替换会使迟到决定失效。

仅凭工具显示名无法确定 MCP 服务和工具身份。Antigravity 报告合成名称，或 OpenCode 只标识外层 `execute` 时，`dshTool` 可能为空。依赖 DSH 工具清单的规则不能据此允许调用。请按部署需求委托下一条规则或明确拒绝。

## Codex 的 MCP 审批表单

`AcpElicitationPolicyRequest` 的 `params` 是 Codex 原始 `elicitation/create` 表单，`toolCall` 是同一提示中同一 ID 的工具声明。两者均为只读快照。`dshTool.name` 来自当前连接已公布且仍有效的 DSH 工具定义。

```ts
ctx.on('dsh-acp/elicitation-permission-policy', async (request, next) => {
  if (request.dshTool.name !== 'list_subagent_models') return next()
  return policyForSession(request.agent, request.toolCall.rawInput, request.signal)
})
```

例中的 `policyForSession` 是部署方提供的规则。仅当表单只询问 `persist` 且明确提供 `once` 时，规则才有机会作答。`allow-once` 仅回复本次允许，`deny-once` 拒绝本次请求，失败或取消会停止请求。未接入服务、策略链无人处理、身份或范围无法核验时，交给原生表单处理，用户可选择 Codex 实际提供的全部范围。人工作答仍遵从原有委派规则。

## 团队范围规则

已核验的 DSH 工具可附带 `request.dshTool.team`。其中 `rootSessionId` 来自宿主当前的子会话树，`role` 为 `lead` 或 `teammate`。审批展示在谁的页面不影响实际执行者 `request.agent`。只有启用 Teams 的 Lead 或已识别的本地成员才带此字段。Agent 上报的工具参数仍需按工具自身的 schema 解释。

例如，仅对已授权团队的 `team_task_list` 允许自动答复。核对 `request.dshTool?.name`、根会话、执行者、已登记工具定义和适用规则。任务分派、发消息和中断成员需分别核验实际目标与参数。执行时仍由 DSH 工具守卫复核。
