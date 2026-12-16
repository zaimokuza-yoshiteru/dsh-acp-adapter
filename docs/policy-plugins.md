# 策略插件开发接口

[English](policy-plugins.en.md)

配置 Agent 模式、项目授权、团队后台或 AI 审批，见[会话权限指南](permission-policy.md)。

策略插件可以把同一条规则注册到两个 Host 事件。`dsh-acp/permission-policy` 处理含多种范围的授权请求，`dsh-acp/binary-permission-policy` 处理原生二选一审批卡能够表达的请求。每个请求只进入一条策略链。现有策略显式注册第二个事件后，即可覆盖二选一审批。

这不是旧 `approval/request` 插件的自动迁移接口。旧事件混合自动答复和原生人工二选一，不能作为只查询机器规则的接口；`unavailable` 也不只表示没有规则。策略提供方需要明确接入本事件。

## 安装与公开入口

开发者从 `@zaimokuza/dsh-acp-adapter/permission-policy` 导入公开类型。该 Host ESM 入口导出 `AcpExternalPolicyRequest`、`AcpExternalPolicyDecision`、`AcpPermissionFacts<T>`，并包含 Cordis 服务和事件声明。默认导出是可显式挂载的策略服务类。适配器主插件默认不安装它；只注册事件监听器而不挂载服务，也不会触发机器策略。授权调用仍由适配器发起，策略提供方不应自行调用 `evaluate()` 替代该流程。

策略插件须依赖包含此入口的适配器版本，并通过 DSH 原有插件机制加载在同一 Host。由部署组合插件负责挂载一次策略服务，多个规则插件共享该实例；各规则插件声明 `acpPermissionPolicy` 服务依赖。不要每个规则插件各自重复安装服务，也不要向客户端远程暴露这个事件。这是开发者接入组合，不增加用户设置。

下面给出一组完整的组合与规则入口。先创建 `policy-rules.ts`：它演示如何为适配器已识别的 Antigravity runtime 拒绝执行类操作，其余请求继续交给后续策略。示例不是适配器内置规则。

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { AcpExternalPolicyDecision, AcpExternalPolicyRequest } from '@zaimokuza/dsh-acp-adapter/permission-policy'

export const inject = ['acpPermissionPolicy']

export function apply(ctx: Context): void {
  const rule = async (request: AcpExternalPolicyRequest, next: () => Promise<AcpExternalPolicyDecision>): Promise<AcpExternalPolicyDecision> => {
    if (request.signal?.aborted) return 'cancelled'
    if (request.profile !== 'antigravity') return next()
    if (request.params.toolCall.kind === 'execute')
      return { decision: 'deny-once', reason: '本会话仅允许读取操作。' }
    return next()
  }
  ctx.on('dsh-acp/permission-policy', rule)
  ctx.on('dsh-acp/binary-permission-policy', rule)
}
```

然后创建通过 DSH 加载的组合插件入口 `index.ts`。它按顺序挂载共享服务与规则；需要多个规则时，在同一位置按所需顺序挂载其他规则插件。

```ts
import type { Context } from '@deepseek-ai/cordis'
import AcpPermissionPolicy from '@zaimokuza/dsh-acp-adapter/permission-policy'
import * as rules from './policy-rules.js'

export async function apply(ctx: Context): Promise<void> {
  await ctx.plugin(AcpPermissionPolicy)
  await ctx.plugin(rules)
}
```

此组合插件的 Cordis 生命周期拥有策略服务和规则注册。卸载组合会清理二者；仅卸载某个规则插件不会卸载共享服务。适配器主插件与组合插件可能有不同的 owner，因此不能把“适配器主插件卸载”等同于“策略服务已经卸载”。部署方应显式管理组合的生命周期，不再需要策略时卸载该组合。

真实策略应使用现有机器规则服务，传递 `request.signal`，并在取消时清理自己的资源。它不能打开审批 UI、调用 `approval.request()` 或将工具操作重新执行一次。ACP 参数是外部 Agent 提供的事实，不是可信的企业策略或工具归属证明。

## DSH 补丁预检

收到 `session/request_permission` 时，适配器先确认当前 MCP 连接中的 `apply_patch` 来自 DSH 官方文件工具，并加载该工具实际使用的解析器。参数必须由这条请求直接提供，位于 `rawInput` 或经严格核实的 MCP 包装内（CodeBuddy 的 `rawInput.params`、Codex 的 `rawInput.arguments`）。参数只能包含一个非空字符串字段 `input`，上限为 262,144 个 UTF-16 代码单元。策略和审批卡可能看到此前工具更新补充的参数。由于这些内容可能还没传完，适配器不会仅凭它们判定语法错误。预检不读写目标文件，也不判断补丁能否应用到当前文件。

启用「执行主机」后，插件仍可预检由 DSH 官方 `switch` 模式包装的工具，前提是能核实原工具、参数定义和执行函数均未被替换。预检不会选择主机、建立 SSH 连接或放宽授权。自定义路由、显式主机参数或无法核实的包装沿用正常审批。

- 语法明确无效时，适配器在进入策略链之前选择唯一的 `reject_once`。没有唯一选项时取消该请求。两种情况都不会弹卡，也不会授予权限。
- 语法有效、输入为空或有歧义、超过上限、工具身份或解析器无法核实，以及 Agent 自带的同名工具，均沿用原有审批流程。显示标题和策略文案不能证明工具归属。
- 当前审批回执只包含选项 ID 或取消结果。简短的语法提示随同一 Agent、同一 ACP 会话的下一次独立 `session/prompt` 发送。中断或更换会话可能丢弃提示。

### 验证与反馈

在隔离工作区内，让测试 Agent 对实际公布的 DSH 工具发出两次请求。先用 `{"input":"*** Begin Patch\n"}`，再用 `{"input":"*** Begin Patch\n*** Add File: hello.txt\n+Hello\n*** End Patch"}`。在需要人工审批的配置下，只有第二次应该弹卡。选择拒绝即可完成验证。

在会话顶部选择 **更多操作 → 排障与反馈 → 操作记录**。使用 **导出安全摘要 → 下载 JSON**，在 `audit.rows` 中找到对应时间的 `permission.bridge`。预检拒绝的状态为 `invalid-patch`，正常进入审批的状态为 `approval-required`。反馈时提供附近几条记录的 `summaryCode` 和 `status`、DSH 与插件版本、Agent 名称与版本、策略插件名称与版本，以及工具来源和参数字段名即可。请勿公开原始会话、完整补丁、路径或凭据。

## 请求与返回契约

| 字段        | 含义                                                                                                                                                       |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`     | 原始执行子会话或主会话的真实 DSH `Agent` 对象，不是显示审批卡的父会话。对象身份保持不变；它不是克隆或冻结的 Agent 快照。                                   |
| `requestId` | 当前适配器权限请求的标识，与既有 asked/decided 审计对应。不要只用外部 `toolCallId` 缓存决定。                                                              |
| `profile`   | 适配器解析的 runtime 分类，例如 `antigravity`、`devin`、`codebuddy`，不可用时为 `generic`。它不是用户配置的 profile ID 或名称，也不能由请求 `_meta` 改写。 |
| `dshTool`   | 可选。工具的协议身份与当前 DSH 桥中有效的定义匹配时，`name` 为该定义的名称。原生工具、其他 MCP 服务及仅有显示标题的请求均无此字段。                        |
| `params`    | 深度只读的完整 ACP 请求，包括原始选项 ID、kind 和名称。服务在第一次异步让出前克隆并冻结 JSON 事实，策略不能修改原请求或后续回复选项。                      |
| `signal`    | 当前请求和服务生命周期的合并取消信号。策略必须配合取消；不能凭时间经过推断授权成功。                                                                       |

策略可以直接返回以下字符串，也可以返回带说明的 `{ decision, reason?: string }`。

| 结果             | 适配器行为                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `allow-once`     | 只有唯一 `allow_once` 时才返回其原始 ID；缺少或有多个不同范围的一次允许时，保留完整人工选择。不会转换为长期授权。 |
| `deny-once`      | 返回唯一 `reject_once` 的原始 ID；无法唯一表达时取消请求，不退回可以允许的人工问答。                              |
| `not-applicable` | 结束本次策略链，交回原有审批流程。要让下一策略判断，请调用并返回 `next()`。                                       |
| `cancelled`      | 取消本次授权，不打开人工允许降级。                                                                                |
| `failed`         | 取消授权，并使用原生反馈说明规则不可用、本次未授权。抛错和非法返回按此处理，不暴露异常详情。                      |

请提供简短、适合向用户和 Agent 公开的理由。转交人工时，审批卡先显示理由，再显示原始操作和选项。策略拒绝或取消时，适配器会在同一执行者和 ACP 会话下一次已准入的 `session/prompt` 中附带一次理由。外部 Agent 当前回合的内部推理步骤仍只收到标准权限答复。适配器不会为此发起模型调用。停止请求、关闭连接或替换执行者后，待发理由会丢弃。每条说明最多 512 个字符，每个连接保留最近 16 条。自动允许和规则故障不会转发理由。

策略决定不直接替代 Sidecar 持久化。现有权限处理器继续记录同一组 `asked` / `decided`，完成审计、取消和实例身份检查后才回复 ACP。服务不另设规则库、授权缓存或持久化 owner。

## 让 Antigravity 在同一轮读到命令拒绝理由

在 Apple 芯片 Mac 上，策略插件可为直接启动的 `agy acp` 或 `agy acp --stdio` 注册 `dsh-acp/pre-tool-policy`，在执行 `run_command` 前拒绝该次调用或交回 CLI 的原生规则。适配器按文件大小和 SHA-256 核对已验证过钩子行为的 Google 发行文件，目前覆盖 1.5.12 的 Darwin arm64 构建。启用这项策略后，若无法验证钩子，适配器会停止本次启动并提示原因。普通会话可继续沿用原生审批。

```ts
ctx.on('dsh-acp/pre-tool-policy', async (request, next) => {
  if (request.params.toolCall.kind === 'execute')
    return { decision: 'deny-once', reason: '此工作区只允许只读操作。' }
  return next()
})
```

事件提供执行操作的 Agent、ACP 会话、工具调用和取消信号。公开类型为 `AcpPreToolPolicyRequest` 和 `AcpPreToolPolicyDecision`。规则可以附公开理由拒绝本次调用、调用 `next()` 交给下一条规则，或返回 `not-applicable` 交回 CLI。拒绝决定单独写入 `phase: 'pre-tool'` 的权限审计，关联真实工具调用 ID，Antigravity 在当前轮就能收到理由。规则交回 CLI 后，原有规则继续生效，需要人工确认时仍显示原始选项。已有策略插件可以单独接入这个事件，保留自己的 ACP 审批处理器。

## 多策略顺序与生命周期

事件沿用 Cordis waterfall，而不是汇总投票：

1. 通常按注册顺序进入；显式 `{ prepend: true }` 会排到已有处理者前面。会话作用域过滤仍使用原始 Agent 身份及其祖先范围，兄弟会话不互相接收请求。
2. 处理者没有适用规则时应 `return next()`。链尾向提供方返回 `not-applicable`。所有规则都委托下一条且 AI 审批已开启时，符合条件的 OpenCode 请求交给已选审查模型；规则直接返回 `not-applicable` 时跳过适配器的 AI 审批。多选项请求仍展示完整选项。普通二选一请求走 DSH 原生审批链，其他已配置的处理器仍可能应答。
3. 处理者直接返回结果时，其后的处理者不会被调用。直接返回 `not-applicable` 也会停止链；它不是自动跳过当前处理者。
4. 这是有序的策略委托，**不是所有插件间全局拒绝优先**。前面的允许可以使后面的拒绝没有执行机会。部署方须明确拥有策略顺序；处理者不应调用 `next()` 后改写下游决定。

注册归提供方 Cordis fiber 所有，注销后不再接收新请求。已经接受的异步工作仍由提供方负责清理。策略服务实际卸载时立即取消已接受调用的等待者，并等待已启动回调结算；同进程里忽略取消、永不退出的插件无法被安全强杀，卸载会继续等待。该契约没有超时自动允许或强制结束兜底。

## 保留的路由与边界

- 二选一授权在没有适用策略或 AI 许可时交给原生审批。Antigravity 普通交互问答继续由问答服务处理。
- DSH 工具桥校验当前会话的工具身份和目录。匹配目录本身不授予权限；真正执行时仍需通过宿主的 `tools.execute` 检查。
- 父页面只代呈原子会话的审批；回复、执行身份和审计仍归原子会话。取消、实例替换和迟到决定不能授予已失效请求。
- 两个 ACP 授权事件处理 Agent 实际发来的请求。上述 Antigravity 执行前事件覆盖它的原生命令工具。ACP 客户端提供的文件和终端操作仍有各自独立的控制路径。
- 需要人工确认时，允许询问的会话会等待回答，即使暂时无人在线。后台成员会拒绝或取消这一步，并向上级回报原因。浏览器连接状态不能当作自动允许的条件。不能承诺普遍无人值守或 Host 崩溃后恢复未完成的机器策略调用。

接入方需要验证自己的规则和部署顺序。

Agent 按自己的模式决定是否就 MCP 工具发起审批。它直接调用工具时，这两个策略事件不会触发；DSH 仍在执行时检查该会话的工具权限。`request.dshTool?.name` 可供自定义规则识别工具来源。规则还可核对操作参数和会话范围。

官方 Antigravity CLI 1.5.25 的动态 MCP 审批只报告一个合成工具名。OpenCode 2.3.2 在 Code Mode 下询问外层 `execute`，在直连模式下将服务器和工具合并成可能重名的动作名。这些请求中的 `dshTool` 留空；按 DSH 工具清单授权的规则应当调用 `next()`。若部署要求始终人工确认，应在适用的原生权限和规则中保留这种要求。

### Codex 的 MCP 审批表单

策略插件可显式订阅第三个事件 `dsh-acp/elicitation-permission-policy`。公开类型为 `AcpElicitationPolicyRequest`。`request.params` 是 Codex 的原始 `elicitation/create` 表单，`request.toolCall` 是同一提示、同一调用 ID 的工具声明。这两份协议数据均为只读快照。`request.dshTool.name` 来自当前连接已公布且仍有效的 DSH 工具定义。规则可同时核对当前调用者、工具参数和已配置的会话策略。

```ts
ctx.on('dsh-acp/elicitation-permission-policy', async (request, next) => {
  if (request.dshTool.name !== 'list_subagent_models') return next()
  return policyForSession(request.agent, request.toolCall.rawInput, request.signal)
})
```

例中的 `policyForSession` 是部署方提供的规则。仅当表单只询问 `persist` 且明确提供 `once` 时，规则才有机会作答。`allow-once` 仅回复本次允许，`deny-once` 拒绝本次请求，失败或取消会停止请求。未接入服务、策略链无人处理、身份或范围无法核验时，交给原生表单处理，用户可选择 Codex 实际提供的全部范围。人工作答仍遵从原有委派规则。

## 团队范围规则

已核验的 DSH 工具可附带 `request.dshTool.team`。其中 `rootSessionId` 来自宿主当前的子会话树，`role` 为 `lead` 或 `teammate`。审批展示在谁的页面不影响实际执行者 `request.agent`。只有启用 Teams 的 Lead 或已识别的本地成员才带此字段。Agent 上报的工具参数仍需按工具自身的 schema 解释。

例如，策略插件可在已获授权的团队上把任务板读取限为准确的 `team_task_list`。在上述两个事件共用的规则里，先匹配 `request.dshTool?.name`、`team.rootSessionId`、实际执行者和部署方登记的工具定义，再检查已登记的用户或组织规则是否允许机器回答本次操作。规则明确要求人工时返回 `not-applicable` 结束策略链，未知来源不得推断为已授权。改变任务归属、发送消息和中断成员应分别核验实际目标、权限和参数。在工具真正执行时通过 DSH 的工具守卫再次核对执行者与参数。这里的审批仅适用于当前 ACP 请求，执行端的权限检查仍然有效。
