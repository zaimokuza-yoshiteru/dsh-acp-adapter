# 外部 ACP 非交互授权策略

[English](permission-policy.en.md)

策略插件可以把同一条规则注册到两个 Host 事件。`dsh-acp/permission-policy` 处理含多种范围的授权请求，`dsh-acp/binary-permission-policy` 处理原生二选一审批卡能够表达的请求。每个请求只进入一条策略链。现有策略显式注册第二个事件后，即可覆盖二选一审批。

这不是旧 `approval/request` 插件的自动迁移接口。旧事件混合自动答复和原生人工二选一，不能作为只查询机器规则的接口；`unavailable` 也不只表示没有规则。策略提供方需要明确接入本事件。

## 会话中的 Agent 模式与 DSH 工具权限

选择 ACP 模型后，输入框只显示这个 Agent 公布的模式或配置。尚未连接、没有公布模式或调用者只有查看权限时，DSH 权限预设也不会作为备用控件出现。切回原生模型后，输入框重新显示该会话已有的 DSH 工具权限。在 ACP 会话中打开 `/permission` 时，输入框会提示使用 Agent 模式。其他会话仍可打开各自的原生预设选择器。

DSH 会把明确选择的模型写入该会话，并在默认模型设置可写时同步更新全局默认值。其他仍继承默认模型的空白会话也可能随之切换；已明确选择模型的会话保留自己的设置。

| 操作                          | 生效范围                                                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 在 Agent 菜单切换已公布的模式 | Agent 决定自己的工具能否执行、何时发出 ACP 授权请求。具体模式取决于当前连接和调用者的写权限。                                |
| 修改 DSH 工具权限预设         | 影响本会话的 DSH 工具沙箱和原生审批。具备权限的用户仍可显式执行 DSH 命令 `/permission <preset>`。该命令不会更改 Agent 模式。 |
| 同意一次 ACP 请求             | 仅答复原请求。随后通过工具桥执行的 DSH 工具仍受 DSH 工具目录、沙箱和执行守卫约束。                                           |

DSH 原生审批服务的默认策略是 `ask`。会话或部署也可以采用 `never`，其含义是直接拒绝需要原生审批的请求。在原生预设中，`danger-full-access` 同时选择宽松沙箱和 `never`。无需原生审批的操作仍由该沙箱决定。委派的子会话也可能具有自己的 `never` 策略。选择 ACP 模型不会写入 `never`、替换既有预设或更改未来会话的默认值。外部 Agent 使用自己的初始模式和 ACP 审批选项。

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

## 请求与返回契约

| 字段        | 含义                                                                                                                                                  |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`     | 原始执行子会话或主会话的真实 DSH `Agent` 对象，不是显示审批卡的父会话。对象身份保持不变；它不是克隆或冻结的 Agent 快照。                              |
| `requestId` | 当前适配器权限请求的标识，与既有 asked/decided 审计对应。不要只用外部 `toolCallId` 缓存决定。                                                         |
| `profile`   | 适配器解析的 runtime 分类，例如 `antigravity`、`devin`、`qwen`，不可用时为 `generic`。它不是用户配置的 profile ID 或名称，也不能由请求 `_meta` 改写。 |
| `dshTool`   | 可选。工具的协议身份与当前 DSH 桥中有效的定义匹配时，`name` 为该定义的名称。原生工具、其他 MCP 服务及仅有显示标题的请求均无此字段。                   |
| `params`    | 深度只读的完整 ACP 请求，包括原始选项 ID、kind 和名称。服务在第一次异步让出前克隆并冻结 JSON 事实，策略不能修改原请求或后续回复选项。                 |
| `signal`    | 当前请求和服务生命周期的合并取消信号。策略必须配合取消；不能凭时间经过推断授权成功。                                                                  |

策略可以直接返回以下字符串，也可以返回带说明的 `{ decision, reason?: string }`。

| 结果             | 适配器行为                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `allow-once`     | 只有唯一 `allow_once` 时才返回其原始 ID；缺少或有多个不同范围的一次允许时，保留完整人工选择。不会转换为长期授权。 |
| `deny-once`      | 返回唯一 `reject_once` 的原始 ID；无法唯一表达时取消请求，不退回可以允许的人工问答。                              |
| `not-applicable` | 结束本次策略链，进入原有完整人工选择。要让下一策略判断，请调用并返回 `next()`。                                   |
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

### Antigravity 的项目命令授权

对官方 agy 1.5.25 的本机 ACP 测试中，Default 为 `npm test` 提供了允许一次和拒绝一次。配置 Global Allow 后仍出现请求，Auto 下同一命令可直接完成。测试没有确认在原生 `/permissions` 中保存的 Project 规则会在 DSH 会话生效。零请求也无法说明 Agent 是否消耗 token 做过审查。插件按 Agent 提供的选项响应，一次性选项只对本次有效。[ACP v1 工具审批规范](https://agentclientprotocol.com/protocol/v1/tool-calls)

此外，`mcp__dsh__…` 调用把操作交给 DSH 工具桥。给本机命令保存的规则与 MCP 工具的规则分别由 Agent 匹配。DSH 在实际执行时还会检查这一步允许的工具、调用者及参数。

## 多策略顺序与生命周期

事件沿用 Cordis waterfall，而不是汇总投票：

1. 通常按注册顺序进入；显式 `{ prepend: true }` 会排到已有处理者前面。会话作用域过滤仍使用原始 Agent 身份及其祖先范围，兄弟会话不互相接收请求。
2. 处理者没有适用规则时应 `return next()`。链尾向提供方返回 `not-applicable`。所有规则都委托下一条且 AI 审批已开启时，符合条件的 OpenCode 请求交给已选审查模型；规则直接返回 `not-applicable` 时交由人工决定。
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

## 团队范围与后台运行

已核验的 DSH 工具可附带 `request.dshTool.team`。其中 `rootSessionId` 来自宿主当前的子会话树，`role` 为 `lead` 或 `teammate`。审批展示在谁的页面不影响实际执行者 `request.agent`。只有启用 Teams 的 Lead 或已识别的本地成员才带此字段。Agent 上报的工具参数仍需按工具自身的 schema 解释。

例如，策略插件可在已获授权的团队上把任务板读取限为准确的 `team_task_list`。在上述两个事件共用的规则里，先匹配 `request.dshTool?.name`、`team.rootSessionId`、实际执行者和部署方登记的工具定义，再检查已登记的用户或组织规则是否允许机器回答本次操作。规则明确要求人工时返回 `not-applicable` 结束策略链，未知来源不得推断为已授权。改变任务归属、发送消息和中断成员应分别核验实际目标、权限和参数。在工具真正执行时通过 DSH 的工具守卫再次核对执行者与参数。这里的审批仅适用于当前 ACP 请求，执行端的权限检查仍然有效。

后台成员和全后台 Lead 在剩余请求需要人回答时，返回一次拒绝或取消，结果交回上级。已启用且适用于本次调用的独立机器策略和审查仍可能消耗审查 token。通用的 DSH `approval/request` 回答器没有统一的机器或人工来源标记；后台模式在该人工入口关闭操作。需要旧版回答器或需人作答的任务可选择交互模式，再重试被拒的步骤。原生 Agent 内部创建的成员受该 Agent 自身的委派规则管理。

本机文件分流只改变通过 DSH MCP 公布的工具目录。Agent 原生读写受 Agent 规则管理，DSH 的工具中间件只处理发送给 DSH 的调用。要求在 DSH 观察、快照或审查所有文件操作的项目应使用相应的 DSH 文件入口，并在 Agent 端配置组织所需的限制。此功能不会在 Agent 权限文件中添加规则。

## OpenCode 项目工具授权

Windows 本机可以使用 npm 安装的 `@opencode/cli`。配置 `opencode.cmd` 和参数 `acp` 时，插件识别 npm 生成的启动器并直接启动该包声明的 `bin/opencode.exe`。也可在命令栏填写这个可执行文件的完整路径。

在插件详情编辑本机 OpenCode 配置，展开「OpenCode 项目工具授权」，使用目录选择器或手动输入本机项目的绝对目录，再填写 DSH MCP 工具原名，例如 `todo_write`。每条规则只适用于该目录和该工具。移除该行并保存即可撤销。直接启动 `opencode acp` 并选用项目工具授权时，适配器先在隔离环境检查本机 CLI 的权限行为。检查在私有临时配置和一次性会话中进行，发送合成的权限请求，不调用模型。通过检查后，业务进程会核对实际执行的 OpenCode 发行文件，再为 Build 模式生成本次连接的精确规则。Linux 上已验证 2.3.2 和 2.4.5 的权限行为。用户、项目和 Agent 已有的 Ask、Deny 优先，宿主对参数和实际执行的检查仍生效。普通 Build 默认已允许许多 MCP 动作，这些调用原本就不会询问。当部署移除了 Build 对普通工具的默认允许，且没有其他规则匹配时，OpenCode 会询问。此时只给本项目的一个工具授权，就可以省去该工具的确认。

DSH 的 Environment 插件可以在每次调用时为文件工具选择执行目标。此类文件工具继续通过 DSH MCP 调用，选择主机的工具和可在远端执行的文件工具都保留各自的审批。项目中的 `todo_write` 等与执行环境无关的工具仍可按名称授权。

规则保存在 DSH 的 Agent 配置里，OpenCode 通过本进程的私有配置读取，真实 OpenCode 配置文件不会被改写。在 Windows 上，生成的文件继承当前账户临时目录的访问权限。启用项目授权时请使用该账户的专用临时目录。SSH、不同目录、其他模式或未通过权限检查的 CLI 使用原生权限。现有内联配置无法安全合并，或连接、服务名与工具身份无法核实时，插件不会授予该项目权限。

## AI 审批

插件详情中的「AI 审批」默认关闭，适用于 macOS 和 Linux 上受支持的本地 Devin 和 OpenCode 配置。在详情页选择提供审查服务的 Agent 配置及模型。支持的会话共用这项选择。若在同一 CLI 配置中切换账号，后续审查使用当前登录。升级前已经开启审批的用户可继续沿用原设置，选定统一模型后才改变发送去向。模型被移除或启动配置身份改变时，由你确认请求。

插件会合并本轮同一次工具调用已经提供的参数、目标路径和改动。所选模型在无工具权限的独立进程中审查当前任务和操作；模型提供方会收到脱敏后的内容，其中可能包含文件路径或变更。

模型识别操作会造成的变化，并判断它是否符合任务授权。插件按影响类型确定风险等级。例如，用户只要求核对文稿，写文件就超出了任务范围，可以改为读取文稿并在回复中列出差异。首次开启 AI 审批后，非高风险且符合任务的请求仅允许一次。判定为高风险或明确违反任务要求时，插件仅拒绝这次操作。希望复核拒绝时，开启「AI 判定应拒绝时由我确认」。升级前已开启 AI 审批的用户保留人工复核。

AI 拒绝的操作会在当轮对话里显示理由，有可行的替代办法时也会一同显示。会话审计保留判断和最终答复。ACP 的审批回复只携带原始选项 ID。在原连接中，插件会将理由附到下一次独立发送的请求。OpenCode 可能在拒绝后结束当前轮，你可以直接在原会话继续。授权不明确、审查失败或缺少必要的唯一单次选项时，由你确认。Windows 和 SSH 执行沿用人工审批。

核验审查进程和等待模型答复分别计时。Devin 每阶段最多 15 秒，OpenCode 每阶段最多 20 秒。调用方停止或会话失效时会取消等待。超时或审查不可用时，按照当前会话的人工复核或后台策略处理。

手写配置可设 `highRiskAction: deny` 或 `highRiskAction: ask`。已有配置仅写 `aiApproval: true` 时会沿用人工复核。

审计会遮盖 Cookie 等凭据。查看旧记录时，无法安全脱敏的输入摘要会隐藏，原会话仍可恢复。已有数据库和备份保留原有内容。

CodeBuddy 的普通写入和规则强制确认可能提供完全相同的一组 ACP 选项。插件保留这些选项供你决定。实测 CodeBuddy 2.185.0 在原生 `auto` 下执行过配置了 `permissions.ask` 的写入，DSH 没有收到审批请求。需要人工确认的工作流应使用经验证的 `default` 配置。

会话连接后，输入区的盾牌表示 AI 审批可用，时钟表示正在审查。拥有本会话审计读取权限时，点击徽章打开「近期 AI 审批」。表格按最近审查排列，每行对应一个请求。可以直接比较各项命令或文件操作及其最终答复，加载更早的记录，或展开一行查看详情。详情包括已记录的命令和参数或文件路径、审查模型、任务授权范围、拒绝原因及建议。参数和说明会脱敏；旧记录缺少的内容会标为不可用。

模型判断与最终答复分别保留。例如，模型判断编辑操作为高风险，最终可以由 DSH 审批作答。撤回后的行保留原判断并更新最终答复；尚未作答的请求也有独立状态。面板打开时会随新记录更新，也可手动刷新。AI 实际答复后，聊天中会出现可展开的事件。主会话、普通子 Agent 和 Teams 成员各自保留记录；查看成员的审批时请打开其会话。旧版本只写入台账的决定可从徽章面板查看。

普通子 Agent 和 Teams 成员在允许询问时通过父会话的原审批卡等待确认。后台成员遇到仍需人工确认的操作时会拒绝或取消该步，并向上级回报原因。审查模型可以参考当前任务中已核实来源的父委派与用户目标。同伴消息只作为参考。

### Devin

工具桥的 CI 测试使用官方 CLI `3000.14.30821`。处理审批时，插件核对当前连接的 Devin 握手身份及本次工具调用证据，CLI 版本号用于诊断。升级前的默认审查模型为 `swe-2-high`。固定模型不可用时，本次由你确认，也可以在详情页另选模型。第三方策略可以订阅工具桥已核实的 DSH 工具请求，并选择本次允许、本次拒绝或交回人工。Devin 自带工具继续沿用原有审批流程。选用 Devin 审查时，适配器会先核对本机 CLI 对无工具 summarizer 角色的声明，再检查独立进程的模型、扩展和 MCP 清单。组织强制加载扩展、隔离条件无法核实或审查过程中出现工具调用时，本次请求交回人工。业务会话可以继续使用自己的 MCP 和 Teams 工具。Devin 请求使用 DSH 工具时，若工具桥已核对工具身份及其在当前会话目录中的注册，AI 可仅允许或拒绝这一次请求。实际执行工具时，DSH 仍按当前会话的工具规则检查，可以拒绝调用。

### OpenCode

本地 `opencode acp` 主会话中，来源可核实的内置文件、检索和终端工具可以使用 AI 审批。2.3.2 是已实测的 CLI 版本。升级前的配置可继续沿用该会话已确认的模型或之前指定的审查模型。OpenCode 的 Ask 请求不携带规则来源；如果组织要求每个 Ask 都由人回答，请保留 AI 审批关闭。

业务连接需在启动时核实工具来源。已打开的会话如果缺少这项记录，会继续由你审批，直到下次建立连接。选用 OpenCode 审查时，适配器会读取独立服务的接口定义，核对纯文本生成接口、实际模型提供方、配置目录、插件和 MCP 清单，然后提交审查。插件核实进程隔离并保存审计后，才能答复一次性选项。外部策略有明确决定时优先。交回人工的策略、DSH 桥接工具请求、OpenCode 内部子会话、交互问答及无法核实的请求继续由你处理。会话审计分别显示模型的结论和最终是谁作答。
