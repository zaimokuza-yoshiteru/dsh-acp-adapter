# 更新记录 / Changelog

此处也记录候选版本的改动。已发布的安装命令、日期及安装包校验值见 [GitHub Releases](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases)。

This log also covers release candidates. Check [GitHub Releases](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases) for published installation commands, dates and package checksums.

## 0.4.1-alpha.2.1

### 中文

- 适配 DSH 0.4.1-alpha.2 和新版 Cordis，修复会话服务与 MCP 工具在卸载时的清理。
- 原会话模式失效时，选择默认模式继续后，新会话会立即显示模式选择器。
- 工具启动中断时会提示重试，保留原会话的恢复记录和待交接的目录，不会自动重发请求。
- 展开输入框后，等待 Agent 确认设置时也能用 Enter 换行。交接摘要会随内容调整高度。插件设置中的套餐入口与对应 Agent 同行。
- 从 ACP 回复打开本地文件后，可使用 DSH 侧栏编辑并保存受支持的 UTF-8 文本。

### English

- Supports DSH 0.4.1-alpha.2 and its Cordis lifecycle, including cleanup of session services and MCP tools on unload.
- If the original mode becomes unavailable, choosing the default mode restores the mode picker in the new chat immediately.
- If tool startup is interrupted, the adapter asks you to retry and preserves the original session’s recovery state and pending directory handoff. It won’t resend the request automatically.
- Enter inserts a line break in the expanded composer while Agent settings are pending. Handoff summaries resize with their content. Plan controls sit beside the corresponding Agent in settings.
- Open a local file from an ACP reply to edit and save supported UTF-8 text in the DSH sidebar.

## 0.4.1-alpha.1.2

### 中文

- 在 DSH 0.4.1-alpha.1 中，等 Agent 回复完成后，点击原会话里指向当前本地工作区的 `file:///` 链接，即可在右侧预览文件。链接带行号时定位到起始行。Windows 盘符、中文目录和空格均可用。流式回复、分叉继承的消息和工作区外的链接不会触发预览。
- Codex 启动时缺少模型描述的警告不再掩盖额度耗尽或空回复。若 Codex 提供了可确认的重试时间，提示中会一并显示。
- 恢复或分叉会话后，如果写入失败，插件会区分 DSH 缺少读取记录和已读版本失效，并根据可用工具提示如何完整重读、合并修改。
- MCP 工具未执行时，如果能核实对应的审批记录和回执，提示会区分拒绝、取消、审批中断和答复与选项不匹配。无法确认时会提示核对审批记录。
- 同步 RC.2.5 与 RC.2.6 的修复。审批卡片能区分 MCP 查询和命令，取消或权限变更后会撤回尚未送达的批准。修复了目录软链接后的 `..` 路径解析，以及提供方名称冲突时仍使用旧 Agent 配置的问题。感谢 Prajna 贡献 [#218](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/218)。

### English

- In DSH 0.4.1-alpha.1, click a `file:///` link in a completed reply to preview a file from the current local workspace. The preview opens at the first referenced line. Windows drive letters, Chinese folder names and spaces are supported. Streaming replies, messages inherited by a fork and links outside the workspace do not open a preview.
- Codex warnings about missing model information no longer obscure an exhausted quota or an empty reply. The message includes a retry time when Codex provides a verifiable one.
- After resuming or forking a session, failed edits distinguish a missing DSH version record from a stale file version. Recovery instructions explain how to reread the full file and merge changes with the available tools.
- When a failed MCP call matches a verified approval and its receipt, the message distinguishes a refusal, cancellation, interrupted approval or invalid choice. For ambiguous cases, it points to the approval history.
- Includes the RC.2.5 and RC.2.6 fixes. Approval cards distinguish MCP queries from commands. Pending approvals are withdrawn on cancellation or permission changes. Fixes also cover `..` after directory symlinks and stale Agent configurations after provider name conflicts. Thanks to Prajna for [#218](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/218).

## 0.4.0-rc.2.6

### 中文

- 修复 macOS 和 Linux 上 ACP 读写可能指向错误文件的问题。路径经过目录软链接再使用 `..` 时，现在会访问链接目标的上级目录。路径穿过已删除的目录时，操作会失败，避免改到其他同名文件。
- 修复其他插件占用同名模型提供方时，切换账号或移除 Agent 后仍可能把新消息发给旧配置的问题。遇到冲突会停用受影响的旧配置，其他可用的 Agent 可以继续工作。解决命名冲突并保存后即可恢复。

### English

- Fixed ACP reads and writes targeting the wrong file on macOS and Linux. A path through a directory symlink followed by `..` now uses the parent of the link target. Traversal through a missing directory fails without modifying a namesake elsewhere.
- Fixed new messages reaching the previous account or a removed Agent when another plugin claimed a provider name. The adapter withdraws affected routes and keeps unrelated Agents available. Resolve the naming conflict and save the settings to restore service.

## 0.4.0-rc.2.5

### 中文

- 审批卡和审查历史按实际操作显示文件、搜索和命令。普通 MCP 工具参数里的 `command` 不再被当作要运行的终端命令。感谢 Prajna 的 [#218](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/218)。
- 请求被取消、会话被替换或工具授权失效时，尚未送出的审批答复会撤回。同一轮的其他请求可以继续处理。Codex 的单次授权表单也会在回传前复核。
- 已有策略仍能按核实后的操作类型匹配。策略还可通过 `transportKind` 查看原始请求类型。工具身份或单文件目标互相矛盾时，插件会阻止自动批准。仅有工作目录或显示文字的命令交给人工确认。

### English

- Approval cards and review history distinguish file operations, searches and commands. A generic MCP argument named `command` no longer appears as a shell command. Thanks to Prajna for [#218](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/218).
- Pending replies are withdrawn if the request is cancelled, the session changes hands or tool access expires. Other requests in the same turn can continue. Codex one-time approval forms get a final check before delivery too.
- Existing policies can still match the verified operation. The optional `transportKind` field exposes the original request kind. Conflicting tool identities or paths for a single file block automatic approval. Commands with only a working directory or display text require human review.

## 0.4.1-alpha.1.1

### 中文

- 适配 DSH 0.4.1-alpha.1。新版默认使用智能体模式，旧会话仍按原有模式恢复。交接前会核实原模式。若模式已移除或无法加载，不会请求摘要。可以恢复原模式，或确认使用默认模式新建空白会话。原会话和草稿保留。
- 子任务的 AI 审批会核对父任务限制和工具回执。无法确认来源且允许交互时交给用户决定，后台任务按策略拒绝或取消。DSH 自动审查拒绝、无法关联外部请求或远端执行服务版本不兼容时，会说明原因。
- 在 POSIX 共享主机上请核对新文件权限。DSH 的 `write` 和 `apply_patch` 新建文件请求 `0644`，ACP 的 `fs/write_text_file` 仍请求 `0600`。实际权限受写入端的 umask 限制。
- 交接可在侧栏和浮窗中继续。小窗口内可滚动查看交接内容，并在发送中断后核对结果，避免重复提交。
- 聊天模式保留首条消息的 Agent 设置。错误提示会区分消息未发送、工具未执行和分支需要恢复。多个子任务同时结束时，减少重复刷新。
- 失败提示会显示能核实的额度时段和重试时间，区分自动审批与模型请求的限制。展开详情可查看诊断信息。
- 「查找 Agent 命令」会在插件启动 Agent 时使用的默认 PATH 中查找命令，不会运行它们。
- 已知限制（[#218](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/218)）　部分 MCP 查询可能显示为命令。审批期间如果操作改变或被取消，先核对原请求和执行结果，不要沿用旧审批。

### English

- Supports DSH 0.4.1-alpha.1. New chats use Agent Mode by default. Existing sessions keep their original mode. Handoffs check the original mode before requesting a summary. If it is missing or broken, restore it or confirm the default mode for a new blank chat. Your original chat and draft stay intact.
- AI review checks the parent task constraints and tool receipts for delegated work. Unverified requests go to you when interaction is allowed. Background tasks deny or cancel them according to policy. The adapter explains DSH Auto denials, unlinked external calls and incompatible remote execution services.
- Check file permissions on shared POSIX hosts. DSH `write` and `apply_patch` request `0644` for new files. ACP `fs/write_text_file` still requests `0600`. The writer’s umask applies.
- Continue handoffs in sidebars and floating windows. Scroll through the draft in a small panel and check delivery after an interruption before sending again.
- Chat mode keeps your initial Agent settings. Errors distinguish unsent messages, tools that did not run and branches awaiting recovery. Finishing many subtasks together triggers fewer redundant updates.
- Error summaries show known usage windows and retry times, distinguishing auto-review limits from model limits. Expand the details for diagnostics.
- **Find commands** searches the default PATH where Agents launch without running the commands.
- Known limitation ([#218](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/218))　Some MCP queries can appear as commands. If an operation changes or is cancelled during approval, check the request and its outcome before acting on the original prompt.

## 0.4.0-rc.2.4

### 中文

- 修复自动继续消息撤回或被取走后，界面误用上一条消息的回执显示「已送达」的问题。
- 多层委派中，成员已经汇报进展后又遇到审批或提问阻塞，直属上级现在能在结束通知中收到原因。取消时不会额外发送通知。
- 如果项目有意禁用 DSH 文件读取工具，可在「编辑 Agent → 委派模式与文件工具」开启「恢复或分叉后按 DSH 策略写入」。默认关闭。未记录版本的文件由 DSH 判断能否修改，若宿主未检查版本，可能覆盖或删除他人的更改。已知文件版本和审批仍受保护。

### English

- Fixed a stale delivery status after a new automatic continuation was withdrawn or claimed.
- In nested delegations, a member’s direct parent now receives the reason a step was blocked even after a progress report. Cancellation sends no extra notice.
- For projects that intentionally disable DSH file readers, **Edit Agent → Delegated mode and file tools** offers **Use DSH file policy after a restore or fork**. This is off by default. DSH decides whether to permit changes to unobserved files. Without host version checks this can overwrite or delete others’ changes. Known versions and approvals remain protected.

## 0.4.0-rc.2.3

### 中文

- 修复切到聊天模式后 Agent 菜单消失、首条消息可能发送失败的问题。同一 Agent 和模型的预选项会保留。输入框会提示外部 Agent 的工具权限。
- 从侧栏新建独立会话时，即使临时切换焦点，结果也会在原标签页所在的面板打开。来源已关闭或已切换时，保留新会话供重试。
- DSH 工具在等待审批时发生变化，适配器会在执行前重新检查带有只读标记的查询。重新连接时，变更后的处理函数不会沿用原标记。

### English

- Restored the Agent menu in Chat mode and fixed a first-message failure after switching modes. Preselected settings stay with the same Agent and model. The composer explains which permissions still apply to external tools.
- A new independent session opens in the panel containing the original sidebar tab even if focus moves during creation. If the tab closes or changes, retrying reuses the new session.
- Queries advertised as read-only are checked again after DSH approval. A changed handler no longer inherits the previous hint when reconnecting.

## 0.4.0-rc.2.2

### 中文

- 在 DSH 0.4.0-rc.2 中，可以从「添加 Agent」旁扫描 DSH 主机上的已知启动命令。扫描不会启动 Agent 或保存配置。重新检查连接时，保留上一次的诊断和展开状态。
- 为可核实的成员列表和团队任务查询提供只读标注，让 Agent 按自己的权限规则判断。Antigravity 转交人工的请求保留确认步骤，DSH 仍会在执行前检查授权。
- Antigravity 需要登录时可确认后在主机授权。支持从已核实的历史回复分叉。分叉后重新加载子会话的工具和配置，无法核实历史时保留原会话。
- Codex 独立的浏览器完成标记不再作为回答展示，正文和代码中的相同文本仍然保留。

### English

- Scan the DSH host for known Agent commands next to **Add Agent** in DSH 0.4.0-rc.2. Scanning neither starts Agents nor saves settings. Connection rechecks keep the previous diagnostic and its expanded state.
- Verified member and team task queries carry read-only hints so Agents can apply their own permission rules. Antigravity requests escalated to a person still require confirmation. DSH checks access before execution.
- Authorize Antigravity on the host when prompted. Fork from a verified past reply and reload the child session’s tools and settings. If the history cannot be verified, the original chat stays intact.
- Hide standalone Codex browser completion markers while preserving matching text in prose and code.

## 0.4.0-rc.2.1

### 中文

- 适配 DSH 0.4.0-rc.2。升级宿主后，请安装匹配版本的适配器，保留原有配置和会话。
- 在同一轮回复后插话再停止时，插件会检查已加载的会话。确认 Agent 无法从该位置分叉时，会说明原因并保留原会话。
- ACP 写入不再覆盖只读文件，暂存期间检测到权限变更会停止写入。在 POSIX 系统上，替换已有文件时保留读、写和执行位，新建文件的默认权限仍为 `0600`。
- 调整输入框、额度、审批记录和会话交接的布局，减少界面变化时的样式重算。窄屏下保留 Agent 图标和 0% 额度进度条。

### English

- Supports DSH 0.4.0-rc.2. Install the matching adapter after upgrading DSH and keep your existing profile and sessions.
- If you add a message after a reply in the same turn and then stop, the adapter checks the loaded session before branching. When it can confirm the Agent cannot resume there, it explains why and keeps the original chat open.
- ACP writes refuse read-only targets and stop if permissions change during staging. On POSIX, replacements preserve read, write and execute bits. New files still default to `0600`.
- The composer, quota meter, review history and handoff controls use more targeted style updates. Narrow layouts keep the Agent icon and show a progress bar even at 0% remaining.

## 0.4.0-rc.1.4

### 中文

- 在 DSH 0.4.0-rc.1 中升级插件时，即使同一配置里的其他插件仍需旧版依赖，适配器也会使用指定版本的 MCP 传输依赖。
- 恢复或分叉会话后，使用可选编辑器时保留已获授权的 DSH 读取入口。尚未完成、被遮盖或被改写的读取结果不能用来确认可覆盖的文件版本。
- 审批摘要和审计记录会隐藏含引号、转义和嵌套字段的凭据，同时保留后续命令和用量数字。
- Codex 限额提示隐藏私有额度池名称并保留可确认的重试时间。Claude Agent 计费和服务过载提示不再引用无关的额度重置时间。
- MCP 授权取消时提示检查请求是否被拒绝或流程是否中断。工具卡片保留错误信息，限制内嵌资源的展示长度，并隐藏媒体数据和敏感链接参数。

### English

- Upgrades on DSH 0.4.0-rc.1 use pinned MCP transport dependencies even when another plugin in the same profile needs older versions.
- Restored and forked chats keep an authorized DSH reader when using the optional editor. Pending, masked or rewritten reads cannot establish a file version for an overwrite.
- Approval summaries and audit records mask credentials in quoted arguments, escaped values and nested fields while keeping subsequent commands and usage counts visible.
- Codex limit messages hide private pool names and retain verified retry times. Claude Agent billing and overload messages omit unrelated quota reset times.
- Cancelled MCP approvals now suggest checking for a declined request or an interruption. Tool cards keep error details, bound embedded text and hide media payloads and sensitive link parameters.

## 0.4.0-rc.1.3

### 中文

- 在 DSH 0.4.0-rc.1 中，同一配置目录装有旧版 Schemastery 时，适配器也能启动并即时应用设置变更。
- 恢复或分叉会话后，如果 DSH 仍负责修改文件，即使优先使用 Agent 的本地读取工具，也会保留已获授权的 DSH 读取入口。修改前仍需完整重读，防止覆盖人工改动。
- 并行会话中，优先交给 Agent 的文件操作临时回到 DSH 时，OpenCode 不会因此启用同名工具的项目免询问授权。
- 服务返回的错误详情含敏感字段时，脱敏后仍会保留其他字段中的重试时间和处理建议。
- DSH 工具的 MCP 授权失败或取消时，相关工具卡片会提示如何排查。保留原始错误，方便核对审批答复是否送达。

### English

- The adapter starts and applies settings changes in DSH 0.4.0-rc.1 even when the same profile contains an older Schemastery.
- Restored and forked chats keep an authorized DSH reader available when DSH still handles edits, even if you prefer Agent-native reads. A full reread before editing protects changes made outside the chat.
- When concurrent chats temporarily route an Agent-native file operation through DSH, OpenCode no longer picks up a project grant for the matching tool.
- Redacting sensitive fields in provider errors preserves retry times and recovery advice in separate fields.
- Failed or cancelled MCP approvals for DSH tools now show troubleshooting guidance alongside the original error. You can check whether the approval reply reached the Agent.

## 0.4.0-rc.1.2

### 中文

- 继续适配 DSH 0.4.0-rc.1。窄窗口也能看清长期授权按钮上的完整说明，展开请求详情时左右留白一致。
- 在另一窗口处理审批后，批量确认窗口会在按钮旁说明不能继续的原因。取消后，焦点回到剩余请求或原会话输入框，后到的请求不会打断草稿编辑。
- 在另一窗口更新交接草稿后，旧的放弃确认会自动关闭。历史会话中，切回原模型的按钮能完整显示长名称。
- 断线排障会根据当前会话说明如何继续。保存 Agent 设置失败时，页面会定位到出错字段或 OpenCode 启动器与项目权限的冲突说明。

### English

- Continue to support DSH 0.4.0-rc.1. Narrow windows now show the full scope of ongoing permissions and keep even margins around expanded request details.
- When another window handles a request, the batch dialog explains why confirmation is unavailable next to the buttons. Cancelling returns focus to a remaining request or the original composer. Later requests leave the draft in focus.
- Editing a handoff draft elsewhere closes the outdated discard prompt. The button for switching back to the original model in an older session now fits long model names.
- Diagnostics explain how to continue after a disconnect. If Agent settings fail validation, the form brings the invalid field or the conflict between the OpenCode launcher and project permissions into view.

## 0.4.0-rc.1.1

### 中文

- 适配 DSH 0.4.0-rc.1。首次从 0.3 升级前请备份工作区、配置和会话。
- 会话设置排队期间撤销权限、取消请求或重新打开会话时，阻止失效的请求修改设置。取消尚未执行的模型切换会保留上次确认的选择。
- 窄窗口下同时显示模式与速度，保留高风险模式的警告图标。额度面板支持键盘切换，刷新失败后避免立即重复查询。
- 修正 Claude Agent 的模型专属周额度和 Antigravity 的五小时额度显示。
- 在排障面板中组合多个关键词查找记录。切换分类时保留搜索词，时间显示跟随 DSH 语言。

### English

- Target DSH 0.4.0-rc.1. Back up workspaces, settings and sessions before upgrading from 0.3.
- Discard queued settings changes if permission is revoked, the request is cancelled or the session is replaced. Cancelling a queued model switch preserves the last confirmed selection.
- Show mode and speed together in narrow panes and keep the warning icon for high-risk modes. Navigate the quota panel by keyboard and avoid immediate duplicate lookups after a refresh fails.
- Show the applicable weekly limit for Claude Agent models and recognize Antigravity’s five-hour window.
- Combine keywords in diagnostics, keep the search when switching filters and display timestamps in the DSH language.

## 0.4.0-alpha.3.1

### 中文

- 适配 DSH 0.4.0-alpha.3。会话交接、任务和重新发送沿用宿主新的消息来源声明方式。
- 恢复会话后，修改已有文件前先重读。多个 Agent 编辑同一文件时，插件会拦截过期写入，编辑工具的内部预读不会解除冲突。大文件可按顺序分段读取。
- 意外退出后，若上次操作的结果未知，打开会话即可核对并重新连接。重连不会重复提交上次请求。
- 审批卡区分单次与持续授权，目标变化时取消旧请求。Codex 审查会复核账号与工作区，审查额度不足时单独提示。
- 移除 Agent 后保留会话和文字草稿。编辑环境变量时只显示变量名。Devin 的大型模型列表可先选择，再加载所选模型的设置。
- 窄窗口和分屏时，Agent 图标会随 DSH 模型选择器的折叠状态移动。

### English

- Target DSH 0.4.0-alpha.3 and use its updated message source declarations for handoffs, tasks and resends.
- Restored sessions must reread existing files before editing them. When Agents share a file, an editor’s internal preview cannot clear a stale write. Large files can be read in consecutive pages.
- Reopen an interrupted session to check whether the last operation took effect. Reconnecting does not resend the request.
- Approval cards distinguish one-time and persistent access. A changed target cancels the old request. Codex reviews recheck account and workspace identity and report reviewer quota limits separately.
- Removing an Agent preserves the conversation and its text draft. Environment settings show saved variable names only. Large Devin catalogs let you select a model while its settings load.
- In narrow windows and split panes, the Agent icon follows the native model selector’s compact state.

## 0.4.0-alpha.2.1

### 中文

- 适配 DSH `0.4.0-alpha.2`。修复默认开启团队时从回复分叉失败的问题。首轮委派需要继承历史时，提前提示可用的替代方式。
- 仅在收到宿主永久删除确认后清理相应的本机 ACP 记录。归档保留历史，删除后重试不再重新创建交接目标。
- 交接草稿不保存原对话读取授权。发送前提示单独的 DSH 搜索权限，读取时复核执行主机、目录、接收方和历史范围。
- 切换 Agent 时为加载中的菜单预留位置，减少额度条在鼠标下移动的情况。工具活动尚未出现时不再多留一行间距。
- 键盘展开长差异时按需载入完整内容。审查模型缺失时，可从插件详情进入 DSH 模型设置。
- 扩展诊断信息的凭据识别范围，保护分多次输出或被截断的私钥内容。

### English

- Target DSH `0.4.0-alpha.2`. Reply forks work with Team enabled by default. Delegation explains alternatives early when the first turn already carries history.
- Clear local ACP records after DSH confirms permanent deletion. Archiving preserves history. Retrying a handoff cannot recreate a deleted destination.
- Drafts no longer retain consent to share chat history. Handoffs explain separate DSH search permissions. Each read checks the execution host, directory, recipient and history boundary.
- Reserve space for the Agent menu while it loads so the quota indicator is less likely to move out from under the pointer. Empty tool rows no longer add space in chat.
- Opening a long diff with the keyboard loads the full content on demand. Plugin details can open DSH model settings when a review model is missing.
- Diagnostics mask more credential formats, including private key material split across output frames or truncated in a log.

## 0.4.0-alpha.1.2

### 中文

- Antigravity 延迟加载的 DSH 工具会显示实际操作。两个文件路径冲突时保留原值供人工确认。未生效的允许规则不再显示为已批准。感谢 @zhuli720 的贡献（#189）。
- Codex 选择题可以直接选择或自填。想同时发送选项和理由时，点「选择并补充说明」。修复推荐选项重名及备注错配问题。感谢 @ligengxs 的贡献（#187）。
- Codex 自动审批明确报告额度用完时，立即显示提示，重复失败可展开逐次查看。主请求的错误和重试时间单独显示。补充 OpenCode 额度以及 Claude 输出长度和组织权限提示。

### English

- Antigravity approvals show the underlying DSH operation for deferred calls. Conflicting file paths remain visible for manual review. A withheld grant no longer reads as an approval. Thanks to @zhuli720 (#189).
- Answer a Codex question by choosing an option or typing a custom response. Use **Choose and add a note** to send both a selection and its explanation. Fixed ambiguous recommended labels and mismatched notes. Thanks to @ligengxs (#187).
- Codex auto-review limits appear during the turn. Expand repeated failures individually. The final request retains its own cause and retry time. Improved OpenCode quota errors and Claude output and organization restrictions.

## 0.4.0-alpha.1.1

### 中文

- 对应 DSH `0.4.0-alpha.1`。支持多目录工作区，交接和历史共享会重新核对会话归属、目录与执行主机权限。
- 切换 Agent 时可先看清空白会话与交接的区别。交接默认只分享确认过的文档和补充要求，历史查阅需主动勾选。新增保存进度、双窗口冲突提示和放弃确认。
- 命令和模型搜索沿用 DSH 匹配规则。修复过期技能内容重复投递、Claude 委派重复显示和部分未知结束状态误报成功的问题。停止后不再接受新的终端和写入请求。
- 适配即时消息的话题会话。断线后可从原话题继续，其他话题的消息不会触发恢复。
- 交接任务开始前会再次核对两端的执行主机权限。查看或修改嵌套团队成员的模型和模式时，会重新检查整条成员路径的权限。
- 适配双栏插件管理与模型目录。DSH 辅助任务选到 ACP 时会提示改用独立的原生模型，避免混入当前对话。

### English

- Targets DSH `0.4.0-alpha.1`. Handoff and shared history recheck membership, directories and execution permissions in multi-directory workspaces.
- The switch dialog explains blank sessions and handoffs. Sharing history now requires an explicit choice. Drafts show save progress, warn about concurrent edits and confirm before discarding.
- Command and reviewer searches use DSH matching. Fixed stale skill input, duplicate Claude delegation rows and unknown stop reasons appearing as success. Stopping a turn blocks new terminal and write requests.
- Supports DSH thread chats. After a disconnect, a new message in the original IM thread can resume the session. Messages in other threads cannot trigger recovery.
- Rechecks both execution hosts before a queued handoff starts. Access to nested team members is revalidated along the full path when viewing or changing models and modes.
- Supports two-pane plugin management and the native model catalog. Auxiliary tasks routed to ACP explain how to choose a native model without reusing the active conversation.

## 0.3.0-rc.5.2

### 中文

- 继续适配 DSH `0.3.0-rc.5`。可为 AI 审批选择 DSH 文本模型，或使用本机 Devin、OpenCode、Claude Agent、Codex 和 CodeBuddy 中符合隔离条件的模型。同一 Agent 也可在独立会话中审查。
- Claude Agent 的部分文件读取和前台 Bash 命令可单独启用 AI 审批。旧配置保持关闭。明确要求人工确认的请求交给用户，AI 只能选择单次操作。
- 账户查询使用配置的启动器，区分不同登录和启动配置。自定义启动器默认手动查询。符合条件的 Devin、Codex 可单独允许自动刷新。感谢 PR #179 的贡献。

### English

- Targets DSH `0.3.0-rc.5`. Choose a DSH text model or an eligible local Devin, OpenCode, Claude Agent, Codex or CodeBuddy model for AI approval. The working Agent can also review through a separate session.
- Opt in to AI review for eligible Claude Agent file reads and foreground Bash commands. Existing settings keep this off. Explicit confirmation stays manual and automated answers apply only once.
- Account queries follow configured launchers and keep logins and launch settings separate. Custom launchers default to manual queries. Eligible Devin and Codex profiles can opt into automatic refresh. Thanks to the contributor of PR #179.

## 0.3.0-rc.5.1

### 中文

- 适用于 DSH `0.3.0-rc.5`。仍在使用 DSH `0.3.0-rc.4` 的用户请保留适配器 `0.3.0-rc.4.6`。
- Agent 通过 MCP 调用 DSH 的 PowerShell 工具时可以省略命令说明。申请更高的沙箱权限仍需提供理由，并遵守原有审批策略。
- Bash 或 PowerShell 命令超时转入后台后，即使 Agent 另附下一步提示，也能展开查看命令输出和提示，避免把仍在运行的命令显示为已成功退出。

### English

- Requires DSH `0.3.0-rc.5`. Keep adapter `0.3.0-rc.4.6` if you are still on DSH `0.3.0-rc.4`.
- Agents can omit the command description when calling the DSH PowerShell tool over MCP. Requests for broader sandbox access still require a justification and follow the existing approval policy.
- When a Bash or PowerShell command moves to the background after a timeout, you can expand the tool to see its output and any follow-up guidance without a misleading successful exit status.

## 0.3.0-rc.4.6

### 中文

- 适用于 DSH `0.3.0-rc.4`。为自定义启动器明确选择运行时后，打开「套餐与额度」即可查询。如果插件只能根据旧配置推断运行时，会先请你确认启动器。感谢 ligengxs 贡献 [#174](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/174)。
- 额度条优先显示已用完的适用时段。面板标明重置时区，支持手动刷新。Codex 返回足够信息时，会话直接说明用完的是 5 小时还是每周额度，以及何时重置。[#165](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/165)
- 六款已验证的 Agent 会根据可用信息区分额度不足、请求过快、登录失效等原因。仅知道操作未获自动批准时，提示查看失败步骤。错误提示会过滤凭据和本地路径。
- 补丁请求扩大沙箱权限时，审批卡片会在信息可核实时列出权限、文件和理由。这类请求需要人工确认。[#175](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/175)

### English

- For DSH `0.3.0-rc.4`. Open the plan and quota panel to check a custom launcher with an explicitly selected runtime. If the runtime is inferred from a legacy profile, confirm the launcher first. Thanks to ligengxs for [#174](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/174).
- The quota bar prioritizes exhausted limits that apply to the current model. The panel shows reset time zones and lets you refresh usage. When Codex supplies enough detail, the conversation identifies the five-hour or weekly limit and its reset time. [#165](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/165)
- Across all six verified Agents, error messages distinguish exhausted quotas, temporary rate limits and expired sessions when supported by the response. If only automatic approval denials are known, the message points to the failed steps. Credentials and local paths are filtered from error details.
- When a patch requests broader sandbox access, the approval card lists the requested permissions, files and reason when those details can be verified. These requests require manual approval. [#175](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/175)

## 0.3.0-rc.4.5

### 中文

- 适用于 DSH `0.3.0-rc.4`。改名的 Codex 启动器也能手动查询套餐与额度。请显式选择 Codex 运行时，留空参数，并确认启动器支持 `cli app-server`。感谢 ligengxs 贡献 [#162](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/162)。
- 切回窗口或其他会话自动刷新时，当前面板中的手动查询结果不再意外消失。仅支持手动查询的配置会显示刷新入口和查询时间。关闭面板后不复用这些结果。
- 显式选择 CodeBuddy 运行时并使用 `cbc --acp` 时，可查看适用地区的套餐链接。
- 如果 Codex Guardian 在同一轮多次拒绝操作，随后本轮结束且没有正文或具体错误，界面会说明拒绝情况。[#165](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/165)
- Antigravity 的工具列表诊断新增预加载前的字节数和已发送的提示数量，便于排查按需加载。预加载上限仍为 32 KiB。[#166](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/166)

### English

- For DSH `0.3.0-rc.4`. Check plan and quota manually with a renamed Codex launcher. Select the Codex runtime explicitly, leave the argument list empty and use a launcher that forwards `cli app-server`. Thanks to ligengxs for [#162](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/162).
- Manual results stay visible in the open panel when you return to the window or another session refreshes. Profiles that require a manual check show a refresh button and a timestamp. Closing the panel clears those results.
- Open the regional plan page when using `cbc --acp` with the CodeBuddy runtime selected explicitly.
- If Codex Guardian denies multiple actions in the same turn and the turn ends without a reply or a specific error, the message now explains the denials. [#165](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/165)
- Antigravity tool diagnostics now report the catalog size before preload hints and the number of hints sent. The 32 KiB threshold stays in place. [#166](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/166)

## 0.3.0-rc.4.4

### 中文

- 适用于 DSH `0.3.0-rc.4`。检查连接后，可以在 **管理 → 编辑 → 默认思考档位** 选择通用档位，或为模型单独设置。会话中的手动选择优先，保存偏好无需重新连接。[#164](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/164)
- 审批 DSH 补丁时可先看文件操作和移动路径，再展开核对原文。身份冲突或补丁信息不完整时保留人工确认，外部策略仍可检查完整参数。[#167](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/167)
- 识别 Antigravity 直连工具并提示预加载小型工具目录。授权撤销后，等待中的确认不能继续生效。[#166](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/166)
- 区分额度用尽、限流、模型不可用和服务故障，保留可用的重试时间并过滤敏感信息。连接检查也会提示具体原因。[#165](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/165)
- 减少启动时对已删除会话的重复查询，关闭插件时可中断历史读取。审计记录损坏时，后续可读记录仍可分页查看。[#163](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/163)
- 从内置备用目录移除已撤回的 Agoragentic 安装与启动项。[#161](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/161)

### English

- Requires DSH `0.3.0-rc.4`. After a connection check, choose a default for an Agent or individual models under **Manage → Edit → Default reasoning effort**. Explicit choices in a conversation take priority. Saving preferences preserves the connection. [#164](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/164)
- Review files and move destinations before expanding the full DSH patch. Conflicting tool identities or incomplete patches require human review. External policies can still inspect the complete arguments. [#167](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/167)
- Recognize Antigravity direct calls and request eager loading for small tool catalogs. Withdrawing access invalidates pending approvals. [#166](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/166)
- Distinguish quota, rate limit, model availability and service errors. Preserve retry times when provided, filter sensitive details and show specific connection check failures. [#165](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/165)
- Avoid redundant checks for deleted sessions at startup and cancel history reads on shutdown. A malformed audit record no longer hides later pages. [#163](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/163)
- Remove the withdrawn Agoragentic installation and launch entries from the bundled fallback catalog. [#161](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/161)

## 0.3.0-rc.4.3

### 中文

- 适用于 DSH `0.3.0-rc.4`。更新 Devin、Codex、Gemini CLI、Qwen Code 等 14 个 Agent 条目的图标，统一中英文安装指南的浅色截图。
- 新增[图标来源清单](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.3.0-rc.4.3/assets/agent-icons/sources.json)。更新 ACP 目录时检查图标变化，供维护者复核。插件仍使用随包安装的图标。

### English

- Requires DSH `0.3.0-rc.4`. Updated icons for 14 Agent entries, including Devin, Codex, Gemini CLI and Qwen Code. The Chinese and English guides now use light screenshots throughout.
- Added an [icon source list](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.3.0-rc.4.3/assets/agent-icons/sources.json). Registry updates flag icon changes for review. The plugin still loads all artwork locally.

## 0.3.0-rc.4.2

### 中文

- 适用于 DSH `0.3.0-rc.4`。模型名前的图标标识提供该模型的 Agent，方便区分来自不同 Agent 的同名模型。图标随插件离线安装。无法确认配置身份时显示通用终端图标。
- 调整输入框下方的模式、额度和模型控件。窄屏收起模型名时，Agent 图标移到左侧设置入口。打开菜单仍能查看完整选项。修复了部分权限配置缺少绕过审批警示图标的问题，审批权限不变。
- 在 Agent 命令面板按 End 滚到底后再搜索，结果列表会从顶部显示，焦点保留在搜索框。
- 更新插件图标和详情页。Agent 名称、连接状态和管理操作分列对齐，添加菜单与按钮同宽，版本号靠右显示。
- 工作详情用 DSH 的差异视图展示经核对的编辑和写入结果。仅有工具参数时不再推测新建文件。混合输出分项显示，资源引用与可打开的交付文件分开呈现。
- 中英文指南加入会话和 Agent 配置截图，说明如何在 DSH 插件详情页升级 RC、检查工具结果和预览交付的表格。

### English

- Requires DSH `0.3.0-rc.4`. Icons beside model names identify the Agent providing each model, so you can tell identical model names apart. Icons ship with the plugin. A terminal icon appears when the profile identity cannot be verified.
- Aligned mode, quota and model controls in the composer. When DSH hides the model name in a narrow window, the Agent icon moves to the settings button on the left. Open the menu for all options. Restored the warning icon for permission settings that report approval bypass. Permissions are unchanged.
- After you scroll to the end of the Agent command list and search, results start at the top and focus stays in the search field.
- Updated the plugin icon and details page. Agent names, connection status and actions line up across rows. The Add Agent menu matches the button width and shows versions on the right.
- Work details show confirmed edits and writes in the DSH diff viewer. Tool arguments alone no longer imply a new file. Mixed outputs list resource references separately from files delivered for preview.
- Illustrated Chinese and English guides cover RC updates from plugin details, inspecting results and previewing delivered spreadsheets.

## 0.3.0-rc.4.1

### 中文

- 仅适用于 DSH `0.3.0-rc.4`。DSH 的 Bash 工具在执行时可以省略 `description`，沙箱和审批要求不变。仍在使用 DSH RC.3 的用户请保留插件 `0.3.0-rc.3.2`。
- 修复 CodeBuddy 或 OpenCode 恢复会话后，选择同一模型却无法重发的问题。点击「重新连接并确认模型」不会发送消息，确认成功后再手动重发。重启时若模型目录仍在加载，插件会保留原选择并在发送前核验。[#151](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/151)
- 修复部分原生预设中通过 ACP 成功切换 Git 分支后，Forge 面板仍显示旧分支的问题。
- 移除独立的 ACP 预设和「旧 ACP 模式」开关。请在 DSH 原生模式的模型菜单中选择 Agent。旧预设会话保留历史，续聊需使用 DSH RC.3 和插件 `0.3.0-rc.3.2` 等兼容组合。若默认模式仍为 ACP，请在升级前改用原生模式。

### English

- Requires DSH `0.3.0-rc.4`. The DSH Bash tool accepts calls without a `description` at execution time. Sandbox and approval requirements are unchanged. On DSH RC.3, keep plugin `0.3.0-rc.3.2`.
- Fixed a blocked resend when resuming CodeBuddy or OpenCode with the same model. **Reconnect and confirm model** verifies the selection without sending the message. Once confirmed, resend it manually. After a restart, the adapter retains the selected model while the catalog loads and verifies it before sending. [#151](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/151)
- Fixed a stale Forge branch display after a successful Git branch switch through ACP in some native presets.
- Removed the standalone ACP preset and the **Legacy ACP mode** setting. Choose the Agent in a native DSH mode’s model picker. Sessions tied to the old preset retain their history and require a compatible pair such as DSH RC.3 and plugin `0.3.0-rc.3.2` to resume. If ACP is still your default, switch to a native mode before upgrading.

## 0.3.0-rc.3.2

### 中文

- 适用于 DSH `0.3.0-rc.3`。切换模型失败后，重试未发送的消息会重新核对当前会话和模型选择。旧重试不会覆盖后选的模型，已确认的切换也无需重复执行。
- 同一批工具调用中，读取交接历史时会避开其他工具写入日志的时段，减少误拒绝。读取期间若权限失效，仍会停止返回历史。
- 多个工具并行运行时，一个工具等待反馈确认，其他已成功的调用仍能正确返回结果。等待期间暂停派发新调用。
- 原生问题或审批卡片打开后，如果会话换了 Agent，旧答案会失效。无法确认当前账号时，界面会清除旧套餐和额度，并区分账号待核验和额度数据过期。

### English

- Requires DSH `0.3.0-rc.3`. Retrying an unsent message after a failed model switch rechecks the session and model selection. A queued retry preserves newer choices and reuses a switch that has already been confirmed.
- Handoff history reads now run separately from other tools in the same batch so concurrent log writes no longer cause false denials. Losing access during a read still blocks the result.
- When one tool is waiting for feedback confirmation, other parallel calls that succeeded report their own results. New calls wait for confirmation.
- If the session changes Agents while a native question or approval is open, the old response expires. The UI clears previous plan and quota values when it cannot verify the current account and distinguishes this state from expired usage data.

## 0.3.0-rc.3.1

### 中文

- 修复 OpenCode 等 Agent 在问答中选择推荐项后整组答案被取消的问题。仅在普通问题中恢复唯一匹配的选项，工具审批仍要求精确匹配。感谢 [#144](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/144) 的贡献。[#143](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/143)
- 会话中的「Agent 命令」面板在宽屏分栏显示命令与说明，窄屏自动上下排列。可按参数搜索，筛选同名命令时不会残留无关条目，搜索框保持原位。
- 在标准模式下，Agent 回传原始工具回执时，电脑操作卡片可展示 DSH 已记录的子调用。工具或服务身份变化时，卡片会移除不再匹配的子调用。聊天模式遵循 DSH 的网页工具限制。
- 适用于 DSH `0.3.0-rc.3`。重启后，输入框上方会区分自动继续消息已排队、等待确认和已送达。手动输入优先。上次请求结果不明时，插件会暂停自动继续，等你核对。
- LiveShare 访客不能直接驱动外部 Agent，包括在分叉会话中。被拒的访客插话不会打断当前请求，排在访客消息后面的所有者输入可继续处理。共享对话只允许查询所有参与者都可读的单一会话事件。过期的分享不再阻止所有者搜索。
- 启用执行主机后，可核实的 DSH 本地补丁仍会在审批前检查语法。已绑定的 Agent 不支持分叉时，切换工作树前会提示另开会话。[#136](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/136)
- 时间线开启「替代待办清单」且有活动任务树时，输入框会收起重复的 ACP 待办。对话仍保留原始计划。统计页会标明 ACP 用量未知，避免把合计中的零误解为没有消耗。
- 终端审批说明接管后的读写权限，活动记录保留 MCP 服务名。通过 DSH 本地 Shell 成功切换分支或推送后，已打开的变更请求面板会重新检查仓库。

### English

- Selecting a recommended answer in OpenCode or another Agent no longer cancels the whole form. Only unambiguous choices in ordinary questions are restored. Tool approvals still require exact matches. Thanks for [#144](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/144). [#143](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/143)
- The Agent commands panel shows names and descriptions side by side on wide screens and stacks them on narrow screens. Search matches arguments, filters duplicate names correctly and stays in place as results change.
- In Standard mode, Computer Use shows recorded child calls when the Agent echoes the original tool receipt. The card drops child calls when the reported tool or server changes. Chat follows DSH’s web-only tool selection.
- Requires DSH `0.3.0-rc.3`. After a restart, the composer shows whether an automatic continuation is queued, awaiting confirmation or delivered. Manual input takes priority. If the previous request’s outcome is unknown, automatic continuation pauses for review.
- LiveShare visitors cannot directly drive external Agents, including in forks. Rejected viewer input no longer interrupts active requests or blocks queued owner messages. Shared chats can query events from a single session readable by everyone. Expired shares no longer block the owner’s searches.
- With execution hosts enabled, verified local DSH patches still get a syntax check before approval. If a bound Agent cannot fork, the adapter suggests starting a new session before switching worktrees. [#136](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/136)
- When Timeline replaces the checklist and has an active task tree, the composer hides the duplicate ACP checklist. The original plan stays in the chat. Statistics flags unknown ACP usage so a zero total is easier to interpret.
- Terminal approvals explain read and write access after takeover. Activity entries retain MCP server names. An open change request panel rechecks the repository after supported local DSH shell commands switch branches or push successfully.

## 0.3.0-rc.2.2

### 中文

- 适用于 DSH `0.3.0-rc.2`。等待审批时，如果 Agent 改变操作内容或报告操作已结束，适配器会取消旧请求。即使未启用 AI 审批，旧选择也不会授权变更后的操作。
- 审批选项同名或名称为空时，卡片会标明允许或拒绝的有效范围，方便区分本次和长期选择。
- 针对已核实的 DSH `apply_patch`，补丁预检也能识别 CodeBuddy 和 Codex 在 ACP 审批请求中直接提供的特定 MCP 参数格式。仅从先前工具更新补全的参数仍走原有审批流程。[#136](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/136)

### English

- Requires DSH `0.3.0-rc.2`. If the Agent changes the operation or reports that it has finished while a decision is pending, the adapter cancels the stale request. This also protects approvals when AI review is off.
- When approval labels are blank or identical, the card distinguishes a one-time choice from a persistent one.
- The syntax check for verified DSH `apply_patch` calls now recognizes specific CodeBuddy and Codex MCP arguments supplied directly in an ACP permission request. Arguments available only from earlier tool updates keep the existing approval flow. [#136](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/136)

## 0.3.0-rc.2.1

### 中文

- 适用于 DSH `0.3.0-rc.2`。在主会话的子智能体菜单中点击模型设置，可直接打开 DSH 的「子智能体」页。打开页面不会改变默认模型。
- 当 ACP 审批请求明确指向当前会话的 DSH `apply_patch` 工具，并携带可校验的补丁时，适配器会先用宿主解析器检查语法。格式有误时拒绝本次请求，在排查记录中说明原因，并在同一会话下一次发送时提示 Agent。Agent 自带的工具和无法确认来源的请求仍沿用原有流程。[#136](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/136)

### English

- Requires DSH `0.3.0-rc.2`. The model settings link in the lead session’s Subagents menu now opens DSH’s Subagent page directly and leaves the default model unchanged.
- When an ACP approval request identifies the current session’s DSH `apply_patch` tool and includes a checkable patch, the adapter checks its syntax with the host parser before approval. It declines malformed patches, records a diagnostic and gives the Agent feedback on the next prompt in the same session. Agent-owned tools and requests of uncertain origin keep their existing behavior. [#136](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/136)

## 0.3.0-rc.1.5

### 中文

- 适用于 DSH `0.3.0-rc.1`。修复 Claude Agent 的 `AskUserQuestion` 额外显示一道「其他」题、在原题输入文字后意外取消的问题。现在可以在同一张题卡上选择或输入答案。[#133](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/133)
- 多选题可同时提交勾选项和自填文字。若旧版 Claude 明确说明文字会替代勾选项，题卡会保留这一提示。

### English

- Requires DSH `0.3.0-rc.1`. Claude Agent’s `AskUserQuestion` now accepts a selection or typed answer on the same card. This fixes the extra “Other” question and the cancellation when you typed an answer on the original card. [#133](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues/133)
- Multi-select questions send both checked options and typed text. If an older Claude version says that text replaces the selections, the card shows that warning.

## 0.3.0-rc.1.4

### 中文

- 适用于 DSH `0.3.0-rc.1`。有账户查询和设置管理权限时，若能核实 Devin 或 Codex 的本机文件登录，输入框左下角会自动显示剩余额度。点击可立即刷新并查看套餐和其他时段。
- 输入框可见时每 5 分钟刷新一次，额度提前重置时会重新查询。页面隐藏时暂停，返回时按需更新。同一配置的并发查询会合并。
- 更新期间可显示同一登录仍有效的上次结果。账户、配置或授权变化后停止复用。明确的零显示为 0%，没有可用额度数据时保留仪表图标。
- 从旧版 RC 升级时，展开插件详情的「版本」，勾选「显示预发布版本」，在目标版本旁点击「更新」。

### English

- Requires DSH `0.3.0-rc.1`. With permission to check usage and manage settings, the composer now shows remaining quota automatically for verified local file sign-ins with Devin or Codex. Click the meter to refresh and see the plan and other limits.
- The visible composer refreshes every five minutes or at an earlier quota reset. Checks pause while hidden and resume when due. Concurrent requests for the same profile share a lookup.
- The previous result can stay visible during an update while the same sign-in remains valid. Changes to the account, configuration or access invalidate it. A reported zero shows as 0%. When no limit is available, the gauge remains accessible.
- To upgrade from an earlier RC, expand **Versions** in plugin details, select **Show prereleases**, then choose **Update** beside the target version.

## 0.3.0-rc.1.3

### 中文

- 适用于 DSH `0.3.0-rc.1`。打开插件详情时，如果 DSH 正在检测 Agent，卡片会显示「检测中…」，完成后自动显示检查结果。查看进度不会重复启动 Agent。
- 「检查全部 Agent」期间，各卡片会显示检测状态。更改启动配置后，旧配置的检测结果不会覆盖新状态。
- 从旧版 RC 升级时，展开插件详情的「版本」，勾选「显示预发布版本」，在目标版本旁点击「更新」。

### English

- Requires DSH `0.3.0-rc.1`. When you open plugin details during an Agent check, the card shows “Checking…” and updates when the check finishes. Viewing progress does not start another Agent process.
- **Check all Agents** now shows progress on each card. Results from an earlier launch configuration can no longer overwrite the new status.
- To upgrade from an earlier RC, expand **Versions** in plugin details, select **Show prereleases**, then choose **Update** beside the version you want.

## 0.3.0-rc.1.2

### 中文

- 适用于 DSH `0.3.0-rc.1`。输入框左下角显示 Agent 已确认的模式和选项，例如 **Smart · Fast**。速度选项跟随当前模型，切换或恢复会话时重新核对。
- 在输入框查看适用的短时段剩余额度，点击可查看套餐、其他时段和个人席位。在插件详情中也能按需查询。对于可核实的同一 Devin 或 Codex 登录，刷新期间可预览有效的上次结果。未返回的额度保持未知。
- 添加 Agent 时可搜索名称或命令，列表与按钮同宽。优化维护、兼容、审批和团队设置的窄屏与键盘操作，修复隔离模式下的菜单排版和连接误报。
- 通过会话标题栏的 **排障与反馈** 查看近期记录、加载更早记录或导出脱敏摘要。需要恢复时可从提示直达排障页面。交接、排队与重试提示更明确。

### English

- Targets DSH `0.3.0-rc.1`. The composer shows confirmed Agent settings such as **Smart · Fast**. Speed follows the selected model and is checked again when you switch models or resume a session.
- See the shortest applicable quota window in the composer. Open it or the Agent’s details to check plans, other windows and seat limits. During refresh, supported Devin and Codex logins can show a valid previous result for the same verified account. Missing usage stays unknown.
- Search by name or command when adding an Agent. The list matches the button width. Maintenance, compatibility, approval and team controls work better on narrow screens and with a keyboard. Isolated views now preserve menu layouts and avoid false connection warnings.
- Open diagnostics from the conversation header or recovery notice to review recent activity, load older records and export a redacted summary. Handoff, queue and retry messages clarify what happens next.

## 0.3.0-rc.1.1

### 中文

- 适配 DSH `0.3.0-rc.1` 及正式版 Cordis 4.2.0。仍在使用 DSH `0.3.0-alpha.1` 的用户应继续使用插件 `0.3.0-alpha.1.1`。
- 在会话面板点击成员可切换会话，点击行末按钮可在侧栏打开。模型菜单保留人工处理设置、批量中断和旧模型恢复，移除了重复的成员选择器。
- 更新中英文指南，列出 21 项官方实验性功能的启用条件、账号和数据限制。ACP 模型不承接自动审查、自动标题和时间线报告等辅助请求。
- Qwen Code 保留在未验证目录。升级会保留配置和历史，专用问答、后台任务、定时通知和 Windows npm 启动器适配已移除。

### English

- Targets DSH `0.3.0-rc.1` and Cordis 4.2.0. For DSH `0.3.0-alpha.1`, keep adapter `0.3.0-alpha.1.1`.
- Select a member in the Session panel to switch chats, or use the row’s sidebar button to keep the lead visible. The model menu retains human input settings, group interruption and legacy model recovery without a second member picker.
- The bilingual guides cover all 21 official experimental features, including setup and data handling. ACP routes decline auxiliary model requests such as automatic review, title generation and timeline reports.
- Qwen Code remains in the unverified catalog. Upgrades retain settings and history. Support for its custom questions, background jobs, scheduled notifications and Windows npm launcher has ended.

## 0.3.0-alpha.1.1

### 中文

- 本版适用于 DSH `0.3.0-alpha.1`。使用 DSH `0.2.3-alpha.4` 时请保留插件 `0.2.3-alpha.4.5`。仅保留旧 SSH 环境的会话会按本机执行。如需远程运行，请新建会话并选择主机和目录。
- 在主会话的 **选择模型 → 子智能体** 设置人工介入方式，在 **插件 → 子智能体** 设置全局默认模型。成员和任务沿用会话面板，支持并排查看。
- 跨工作区引用会提示接收方和分享范围。远程或仅有旧 SSH 记录的会话暂停自动交接，可手动复制编辑后的草稿。
- 文件摘要优先采用 DSH 原生记录，补充显示 DSH 工具已确认的写入和编辑。程序调用保留子调用顺序和文件名，大文件按需加载详情。
- Codex 读文件时若只报告标题和一个匹配的文件位置，活动记录会显示文件名。文件名仅作提示。
- Antigravity CLI 明确返回地区限制时，额度面板会显示原因。
- Web 和桌面端都可从 **设置 → 通用设置 → 数据管理** 导入 DeepSeek 会话。继续原对话时选择原生模型，使用 ACP 时可另开独立会话，保留导入的聊天和草稿。
- 对于部分升级后被误标为空白的旧 ACP 会话，插件核实记录后刷新会话列表缓存。修复仅覆盖当前格式的 JSONL 会话，保留历史记录，不重发消息。
- 启动时检查旧 ACP 模式会保留 DSH 原生 SQLite 会话的冷归档状态。导入旧聊天后若缺少模式信息，可在插件详情的 **旧版会话** 中重新启用。

### English

- This version requires DSH `0.3.0-alpha.1`. Keep adapter `0.2.3-alpha.4.5` on DSH `0.2.3-alpha.4`. Sessions with only a legacy SSH environment run locally. For remote work, start a new session and select the host and directory.
- Set human input preferences in the lead’s **Select model → Subagents** menu. Set the default model in **Plugins → Subagent**. Open members from the session panel or alongside the lead.
- The composer identifies the recipient and scope of cross-workspace references. For remote or legacy SSH sessions, copy the edited handoff for manual delivery.
- Native file summaries take priority. The adapter can list confirmed writes and edits by DSH tools. Program calls preserve file names and subcall order. Large file details load on demand.
- When Codex reports a read with only a title and one matching file location, the activity shows the file name as a label.
- The quota panel identifies location restrictions reported by the Antigravity CLI.
- Import DeepSeek chats under **Settings → General → Data management** on Web and Desktop. Choose a native model to continue the conversation or start an independent ACP session to keep the imported chat and its draft intact.
- The adapter can restore some older ACP chats hidden by a stale blank entry in the session list. It verifies current-format JSONL records and refreshes the list cache without rewriting history or resending messages.
- The startup check for legacy ACP mode leaves native DSH SQLite sessions in cold storage. If imported chats lack mode information, enable the mode under **Legacy sessions** in plugin details.

## 0.2.3-alpha.4.5

### 中文

- 从较早的回复开启侧聊时，插件会核对 Agent 能否恢复到所选轮次。能确认切点时，子会话继承截至该回复的上下文。无法确认时，会在发送子会话消息前提示原因。
- 打开或切回长会话时，先加载当前视口内的 ACP 工具，再补齐屏外工具。滚动到更早的历史仍可查看工具详情。
- Agent 进程退出后，可以为下次续聊预选模式。恢复会话时，插件会重新核对 Agent 提供的选项，并在发送提示前应用可用的选择。
- 在 **Agent 设置 → Agent 命令** 中搜索当前连接公布的命令、说明和参数提示。断开连接后清空旧目录，已有草稿保留在输入框。
- 已识别的 Codex ACP 普通会话可以分别显示、更新和重开多份计划。只有计划正文的回复也能正常结束，实施计划仍按 Agent 的原生审批规则处理。
- 会话诊断可区分等待人工、工具和连接。开启诊断后可比较 MCP 工具清单大小、原生审批答复与插件实际发起的独立审查次数。本机工作目录被移动时，提示原路径，并保留队列中或历史中已有的输入。
- 命令目录打开后可直接输入搜索，按 Esc 回到 Agent 设置。审计页与诊断导出核对会话归属。较大的清单即使省略正文也能正确显示完成状态。
- 升级至 ACP SDK 2.13.2。Qwen 已移出已验证列表，本版保留已有配置及专用兼容代码。

### English

- Start a side chat from an earlier reply when the adapter can verify that the Agent restores that point. The child inherits the conversation through the selected reply. If the point cannot be verified, the adapter explains why before sending a child prompt.
- Opening or switching back to a long conversation loads ACP tools in the visible turns first, then fills in offscreen tools. Earlier tool details remain available when scrolling through history.
- After the Agent process exits, choose a mode for the next turn. On resume, the adapter checks the options offered by the Agent and applies the available selection before sending the prompt.
- Search the current Agent's commands, descriptions and argument hints under **Agent settings → Agent commands**. Disconnecting clears the old directory and preserves the composer draft.
- Regular chats with a recognized Codex ACP runtime can show, update and reopen multiple plans independently. A plan-only reply can complete, and implementing a plan still follows the Agent's native approval rules.
- Session diagnostics distinguish waits for a person, a tool or the connection. Opt-in tracing measures MCP tool catalog size, native approval replies and independent review attempts by the adapter. When a local working directory moves, the original path is reported and the pending or recorded input is preserved.
- Search receives focus when the command directory opens. Escape returns focus to Agent settings. The audit panel and diagnostic export check the session identity. Large checklists retain their completion status when the body exceeds the display limit.
- Updated the ACP SDK to 2.13.2. Qwen is retired from the verified list. This version retains existing configurations and Qwen-specific compatibility.

## 0.2.3-alpha.4.4

### 中文

- 打开长会话时先显示每项 ACP 工具活动的最新状态，展开后可查看完整详情。同一活动连续收到相同更新时只保存一次，后续变化仍保留为独立修订。
- 新建的 ACP 插件库自动无损压缩能节省空间的大详情。已有库可在 **插件详情 → ACP 插件存储 → 下次启动时整理** 安排整理并查看释放的空间。整理保留工具历史和审批记录，DSH 原生会话继续由宿主管理。
- 降级到 `0.2.3-alpha.4.3` 时，未转换的旧库可以直接使用。新建库或已转换的旧库需要先退出共享该库的 DSH 实例，用当前插件运行 `restore-inline`，即使库里只有小详情。[还原步骤](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.3-alpha.4.4/docs/storage-maintenance.md)

### English

- Long sessions open with the latest state of each ACP tool activity. Expand an activity to read its full details. Consecutive identical updates to an activity are stored once, and later changes retain their own revisions.
- New ACP plugin databases losslessly compress large details when doing so saves space. For an existing database, open **Plugin details → ACP plugin storage → Compact on next startup** to schedule compaction and check the space reclaimed afterward. Compaction preserves tool history and approvals. DSH continues to manage native conversations.
- When downgrading to `0.2.3-alpha.4.3`, existing databases that still use the inline format can be used directly. For a new or converted database, quit all DSH instances using it and run `restore-inline` with the current plugin first, even if the database contains only small details. [Restore instructions](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.3-alpha.4.4/docs/storage-maintenance.md)

## 0.2.3-alpha.4.3

### 中文

- 在本机 Windows 宿主上，插件可通过官方 npm 启动器连接 Codex、CodeBuddy、Qwen 和 GitHub Copilot，并读取 Codex 账号状态。OpenCode 的 npm 安装也可用于模型探测和项目级单工具授权。
- 使用 Antigravity CLI 1.5.22 或更新版本时，点击套餐面板即可查询模型组的剩余百分比、次数和重置时间。CLI 未提供套餐名称时，已取得的额度仍会显示。
- Windows 用户升级后可在原执行环境中继续会话。更换已识别的 Agent 数据目录时，插件会阻止向新位置投递旧会话 ID。仅盘符大小写不同的文件活动仍可打开。
- 长权限问题可用键盘聚焦并滚动，方便在选择授权范围前查看完整命令和路径。

### English

- On a local Windows host, the adapter can launch Codex, CodeBuddy, Qwen and GitHub Copilot through their official npm launchers and read the Codex account status. npm installations of OpenCode also support model discovery and per-project, single-tool grants.
- Open the quota panel with Antigravity CLI 1.5.22 or later to see remaining percentages or counts and reset times. Available quota stays visible when the CLI omits the plan name.
- Windows sessions can resume after an upgrade in their original execution environment. Changing a tracked Agent data directory prevents delivery of the old session ID to the new location. File activity stays navigable when only the drive letter case changes.
- Long permission questions support keyboard focus and scrolling so the full command and paths can be read before choosing the scope.

## 0.2.3-alpha.4.2

### 中文

- 在 ACP 会话中从 Agent 菜单选择它提供的模式。切回 DSH 原生模型后可继续使用该会话的 DSH 权限预设。有审计权限的用户可从会话输入框查看最近的 AI 审批，展开具体命令、路径、审查理由和最终答复。旧记录缺少的字段会标为不可用。
- 直接启动本机 OpenCode 时，适配器先在隔离配置中检查该 CLI 如何处理权限，再为指定项目和单个 DSH 工具生成 Build 规则。已有的明确 Ask 和 Deny 优先，能力检查失败时使用原生审批。该检查无需调用模型。
- Devin 和 OpenCode 会分别验证独立审查进程的能力。工作进程检查和模型推理分别计时，停止会话会取消等待。连接使用不受支持的 ACP 协议版本时，在初始化阶段即可看到错误。

### English

- In an ACP chat, choose a mode from the connected Agent's menu. Switching back to a native DSH model restores that chat's DSH permission preset. Users with audit access can open recent AI approvals from the composer and expand the command, paths, review rationale and final response. Older records identify unavailable details.
- For a directly launched local OpenCode CLI, the adapter checks permission behavior in an isolated configuration before generating a Build rule for one project and one DSH tool. Explicit Ask and Deny rules take precedence. If verification fails, OpenCode uses native approval. The check makes no model calls.
- Devin and OpenCode verify the capabilities of their separate review processes. Worker verification and model inference have independent deadlines, and stopping the session cancels the wait. Connections using an unsupported ACP protocol version now report an error during initialization.

## 0.2.3-alpha.4.1

### 中文

- 适配 DSH `0.2.3-alpha.4`。模型选择和跨 Agent 交接使用新版模型目录，ACP 工具调用沿用宿主的工具行与折叠展示。会话恢复、分叉检查与子 Agent 历史读取已迁移到新版会话接口。
- 启用 DSH 的 Environment 插件时，面向所选主机的文件工具保留在 DSH MCP 中。本机 OpenCode 2.3.2 可按项目记住单项 DSH 工具，例如 `todo_write`。2.4.5 支持续聊，工具调用沿用 OpenCode 原生审批。切换主机和面向远端的文件调用继续走各自的权限规则。

- 通过新版 IM 来源与线程核对断线后的新消息。选择 SSH 环境后也可以读取获准的交接历史，或在所属工作区创建独立 Agent 会话。首任务使用新 Agent 的执行环境。
- 在 OpenCode 设置中可选择授权项目的目录。局域网 HTTP 可以完成会话交接与分叉恢复；在有送达凭据的原消息上可查看中断状态。DSH 程序调用带回有效收据时可展开原生子步骤。
- 优化有大量外部子会话的启动与恢复、Teams 审批状态订阅和终端输出保留。健康状态共享保护启动参数和主动重探，外部协议错误保留诊断码并限制对用户公开的内容。

使用 Claude ACP 0.115.1 时，默认随包的 Claude Code 已验证可用。手动设置 `CLAUDE_CODE_EXECUTABLE` 时需要 Claude Code 2.1.328 或更新版，旧版无法创建带 DSH MCP 的会话。

### English

- Targets DSH `0.2.3-alpha.4`. Model selection and cross-agent handoff use the new model catalog. ACP tool calls use the host's native tool rows and disclosure controls. Session recovery, fork checks and child-agent history use the updated session APIs.
- With the DSH Environment plugin enabled, file tools targeting the selected host stay available through DSH MCP. Local OpenCode 2.3.2 supports per-project grants for individual DSH tools such as `todo_write`. OpenCode 2.4.5 can resume chats and uses its native tool permissions. Host selection and remote file tools use their own permission rules.

- IM continuation rechecks the current source and thread. With SSH selected, authorized users can read handoff history or create an independent Agent session in its owning workspace. The first task uses the new Agent's execution environment.
- OpenCode settings offer a project directory picker. Session handoff and fork recovery work on LAN HTTP. The affected message can open its delivery status, and DSH program calls can display their native subcalls when the peer returns a matching receipt.
- Reduced work during external child-session recovery, Teams approval updates and terminal output retention. Shared health views protect launch settings and active probes. Public ACP errors preserve diagnostic codes and limit external diagnostic text.

With Claude ACP 0.115.1, the bundled Claude Code works with DSH. If you set `CLAUDE_CODE_EXECUTABLE`, select Claude Code 2.1.328 or newer. Older executables cannot start a session with DSH MCP.

## 0.2.3-alpha.3.4

### 中文

- 成员可以向你询问时，父会话分别显示子 Agent 和 Teams 成员的待审批操作与待回答问题。依次点「查看请求」时，不同成员共用一个临时侧栏标签。手动打开或已有草稿的成员会话会保留。
- 审批卡分行列出命令、工作目录和目标文件，写入可能覆盖文件时会明确提示。Agent 自定义的授权范围仍可核对。
- ACP 子成员默认在后台工作，Lead 可以询问。成员遇到必须人工处理的步骤时会拒绝或取消该步并回报原因。可在插件详情或当前团队改为全员可询问或全员后台。也可让同一 Agent 配置下的新成员沿用上级已确认的原生模式。
- 本机直启 OpenCode 2.3.2 时，可在插件详情为 Build 模式指定一个项目目录和一个 DSH MCP 工具。OpenCode 原本会因缺少匹配规则而询问时，这项授权可省一次确认。已有 Ask、Deny 和 DSH 执行检查仍生效。[项目工具授权](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.3-alpha.3.4/docs/permission-policy.md#opencode-项目工具授权)
- 自定义审批策略可按当前连接中已核验的 DSH 工具名处理单次请求。Devin、CodeBuddy、Claude 和 Qwen 的受测请求走 ACP 权限事件，Codex 的工具审批表单有独立事件。Antigravity 1.5.25 的动态 MCP 请求和 OpenCode 2.3.2 的合成动作缺少可核验的身份，继续使用原生规则与选项。[策略接入](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.3-alpha.3.4/docs/permission-policy.md)
- 修改同一本地 Agent 的普通启动参数、包装脚本路径或环境变量后，可在原聊天直接发送下一条消息。插件优先接回原生会话，再发送新消息。Agent 明确缺少冷恢复能力且历史授权可核实时，插件可在原聊天中用获准的已完成问答续聊，并在时间线提示。结果未知的旧请求不会自动重发。
- 默认 IM 分派器断线后，同一聊天和线程的新授权消息可以接回原会话。从回复分叉时，如果已知 Agent 缺少分叉能力，按钮会在原页说明原因。
- 交接会话时，如果你允许读取历史，新模型可以按关键词或发言者查找交接前已完成的对话。跨 Agent 切换仍默认新建空白会话。取消切换时，即使另一个窗口也在选模型，插件也会保留你设置的默认模型。
- 插件详情可分别关闭模型新建会话和查阅交接历史。关闭历史工具后，先前已获准的接收会话也会失去该工具，新的交接仍可发送摘要。
- 从 Agent 目录添加 OpenCode 时会预填本机 CLI 命令。通过自定义启动脚本运行的 CodeBuddy 在报告其身份后，也能在停止回复后重新连接原会话。普通会话和 Teams 会按 Agent 公布的类别区分工作模式、模型和思考档。
- 插件详情只在尚未配置 Agent 时显示连接步骤。AI 审批不可用时，设置页会提示原因。会话里的审查状态也可以用键盘查看。

### English

- When members can ask for your input, the parent chat counts pending approvals and questions separately for subagents and Teams members. **View request** reuses a temporary sidebar tab as you move between members. Member chats you opened yourself or have a draft in stay open.
- Approval cards list the command, working directory and target files on separate lines and call out possible overwrites. Agent-specific permission scopes remain visible.
- ACP members now work in the background by default, while the lead can ask you questions. A member declines or cancels a step that needs a person and reports why it stopped. In plugin details or the current team's settings, you can let everyone ask or run the whole team in the background. New members using the same Agent profile can also inherit the parent's confirmed native mode.
- With a locally launched OpenCode 2.3.2 CLI, you can grant Build mode access to one DSH MCP tool in one project directory. This saves a confirmation where OpenCode would ask because no rule matched. Existing Ask and Deny rules and DSH execution checks still apply. [Project tool permissions](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.3-alpha.3.4/docs/permission-policy.en.md#opencode-project-tool-permissions)
- Custom approval policies can handle individual requests using a DSH tool name verified on the current connection. Tested Devin, CodeBuddy, Claude and Qwen requests use ACP permission events. Codex tool approval forms have a separate event. Antigravity 1.5.25's dynamic MCP requests and OpenCode 2.3.2's synthesized actions retain their native rules and options when the tool identity cannot be verified. [Policy integration](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.3-alpha.3.4/docs/permission-policy.en.md)
- After changing ordinary launch arguments, a wrapper path or an environment variable for the same local Agent, send your next message in the original chat. The adapter tries to restore the native session before sending it. If the Agent explicitly lacks cold restore support and history access can be verified, the chat can continue from permitted completed exchanges and shows this in the timeline. Requests with an unknown outcome are never automatically resent.
- After a disconnect, a new authorized message in the same IM chat and thread can reconnect the default dispatcher to the original session. When you fork from a reply, the button explains in place if the Agent is known to lack fork support.
- When you grant history access during a handoff, the new model can search completed turns by keyword or speaker. Switching Agents still defaults to a blank chat. Cancelling a switch preserves your default model even when another window is also choosing a model.
- Plugin details now let you turn off chat creation and handoff history lookup independently. Turning off history lookup removes the tool from previously authorized receiving chats. New handoffs can still deliver a summary.
- Adding OpenCode from the Agent catalog now fills in the local CLI command. CodeBuddy launched through a custom wrapper can reconnect to its original session after you stop a reply when it identifies itself at startup. Chats and Teams use the Agent’s declared categories to distinguish work mode, model and reasoning level.
- Plugin details show setup instructions only while the Agent list is empty. AI approval settings explain why review is unavailable, and the review status in the composer is accessible by keyboard.

## 0.2.3-alpha.3.3

### 中文

- 在标准、创造、PTC 和极简模式中，首轮发送前即可选择 Agent 提供的工作或权限模式。Agent 确认后才会收到消息。常用设置默认收在一个菜单中，也可在插件详情中设为展开。
- 新安装默认使用 DSH 的四种模式。使用旧 ACP 预设的会话升级后可继续聊天，旧预设的入口可在插件详情中关闭。
- 模型旁的盾牌显示当前会话的 AI 审查状态，拒绝原因可在对话和审计日志中查看。仪表图标可查看套餐和额度。macOS 上的 Antigravity 即使只返回配额也能显示结果。
- 修复部分 ACP 会话重启后从侧栏消失的问题。使用 DSH 默认 JSONL 存储时，升级会自动找回受影响且未归档的会话，保留历史和 Agent 绑定。
- 减少重复发送给 Agent 的上下文和工具说明，并在默认指令中明确 DSH 的客户端身份，避免 Agent 将自己误认为 DSH。

### English

- In Standard, Creator, PTC and Minimal modes, choose a work or permission mode offered by the Agent before the first message. DSH sends the message once the Agent confirms your choice. Common settings share one menu and can be expanded from plugin details.
- New installations use DSH’s four native modes by default. Existing conversations using the legacy ACP preset can continue after upgrading. You can turn off the legacy preset in plugin details.
- A shield beside the model picker shows the session’s AI review status. Decline reasons appear in the conversation and audit log. The gauge opens plan and quota details. On macOS, Antigravity can show quota even when its CLI omits the plan name.
- Fixed an issue that could hide ACP conversations from the sidebar after a restart. With DSH’s default JSONL storage, upgrading restores affected unarchived sessions with their history and Agent binding intact.
- Reduced repeated context and tool descriptions sent to Agents. The default instructions now identify DSH as the client so external Agents can retain their own identity.

## 0.2.3-alpha.3.2

### 中文

- 从插件详情为 Devin 和 OpenCode 选一个共用的 AI 审查模型。会话输入区会显示审查状态。审查子任务时，模型可以参考已核实的父任务要求。
- 首次开启 AI 审批后，高风险操作或与任务明确冲突的操作默认仅拒绝本次。可以在会话里查看原因，有合适的替代办法时也会显示。偏好人工复核时，在详情页开启「AI 判定应拒绝时由我确认」。升级前已开启 AI 审批的用户沿用人工复核。
- 会话审计分别记录操作风险、任务授权和最终答复。审查信息不足或模型不可用时，仍由你确认。

### English

- Select one AI reviewer for supported Devin and OpenCode sessions. The composer shows review status, and the reviewer can use a verified parent assignment when assessing a child task.
- When AI approval is first enabled, a high-risk action or an action that conflicts with the task is declined once. The conversation shows the reason and a safer next step when one is available. Enable **Ask me before AI declines an action** to review refusals yourself. Existing users who had AI approval enabled keep manual review of refusals.
- The session audit distinguishes the action’s risk, the user’s authorization and the final answer. Incomplete evidence or an unavailable model still sends the request to you.

## 0.2.3-alpha.3.1

### 中文

- 适配 DSH `0.2.3-alpha.3`。右栏发起的会话切换在右栏打开目标，Teams 成员设置与审批从所在会话的状态面板进入。
- 在 Git 工作树中交接，目标会话会继续使用该工作树。Teams 创建成员的审批卡显示目标目录。继承旧版默认模型的成员可正常发起首轮对话，重启后也会保留手动选择。已开始对话的 ACP 成员保留当前模型，可创建新成员使用其他模型。
- 交接摘要会为目标模型预留回复空间，超出预算的编辑稿可以缩短后重试。切回获准的模型服务商时，重启后的会话也能恢复历史回读。
- 启用 DSH 客户端隔离时，ACP 首轮仍会等待预选设置确认。样式隔离下可从 DSH 原生入口调整工具权限。
- 添加 Agent、更改启动配置或重命名后，详情页与模型菜单共用一次连接检查。
- 套餐气泡可以显示 Codex 返回的月度席位额度。CodeBuddy Bash 的非零退出码会反映在工具卡上。
- Devin 退出计划时提供的 Bypass 和自动接受编辑选项需要人工选择，宿主或 AI 的一次性放行不会改变会话模式。

如果自行将宿主会话存储替换为 SQLite，升级 DSH 前请按[官方迁移说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/docs/upgrade-guide/v0.2.3-alpha.2/sqlite-event-rows/guide.zh.md)备份数据库，以便回退。

### English

- Added support for DSH `0.2.3-alpha.3`. Switching from a sidebar session opens the destination there. Team member settings and approvals are available in the session status panel.
- Handing off from a Git worktree keeps the destination in that checkout. The approval to start a team member shows its target directory. Members that inherit a legacy default model can send their first message. Manual model selections survive a restart. A member that has started an ACP conversation keeps its current model. Create a new member to use another model.
- Handoff summaries leave room for a reply. You can shorten an oversized draft and retry. Switching back to the authorized provider restores history access even after a restart.
- With DSH client isolation enabled, the first ACP message waits for confirmation of the selected Agent settings. With style isolation, DSH tool permissions are available from their native control.
- Adding or renaming an Agent or changing its launch configuration now shares one connection check between plugin details and the model picker.
- The plan popover displays the monthly seat allowance when Codex reports one. CodeBuddy Bash cards show failures for commands that exit with a nonzero status.
- Devin’s plan-exit options for bypassing permissions or accepting edits require a manual choice. A one-time approval from DSH or the AI reviewer cannot change the session’s permission mode.

If your host uses the optional SQLite session store, back up its database before upgrading DSH so you can roll back. [SQLite migration guide](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/docs/upgrade-guide/v0.2.3-alpha.2/sqlite-event-rows/guide.md)

## 0.2.2-rc.5.7

### 中文

- 切换 Agent 或在 ACP 与 DSH 原生模型之间切换时，默认新建空白会话。选择「交接会话」后，可在发送前预览和编辑摘要，并决定新模型能否查阅交接前已完成的对话。
- Agent 断线后可以直接发下一条消息。插件先重连原会话，遇到暂时性断线或超时会自动重试。恢复成功后只发送这条新消息一次。如果仍未连上，可以在输入框上方再次重连。「恢复选项」里可以查看诊断或重置上下文。
- 点击模型旁的「套餐」会刷新账户信息。套餐、剩余点数和周期额度分开展示，进度条显示各周期的剩余比例。AI 审批设置中的审查模型菜单与选择框对齐。

### English

- Switching Agents or moving between ACP and a native DSH model defaults to a blank chat. Choose **Hand off session** to review and edit a summary before sending, and decide whether the new model may read earlier completed turns.
- After an Agent disconnects, send your next message as usual. The adapter reconnects to the original session and retries temporary disconnects and timeouts. Once connected, it sends the new message once. If reconnecting fails, you can try again above the composer. Open **Recovery options** to view diagnostics or reset the Agent context.
- Open **Usage** beside the model picker to refresh account information. The panel lists the plan and remaining credits separately and shows the remaining quota for each period as a progress bar. The review model menu in AI approval settings now aligns with its selector.

## 0.2.2-rc.5.6

### 中文

- 在窄窗口或桌面分栏中，恢复提示会为说明和操作按钮留出空间。重置 Agent 上下文时，确认按钮的文字也能完整显示。感谢 lukstei 提交窄屏恢复提示修复。[#101](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/101)
- ACP 诊断面板变窄时，筛选、导出和搜索控件会换行，记录详情可使用面板的完整宽度。

### English

- Recovery messages and their actions now wrap in narrow windows and split views. Button labels also fit when you confirm a reset of the Agent context. Thanks to lukstei for the narrow-screen recovery fix. [#101](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/pull/101)
- When the ACP Diagnostics panel is narrow, filters, export and search controls wrap, and record details can use the full panel width.

## 0.2.2-rc.5.5

### 中文

- 跨 Agent 或在 ACP 与 DSH 原生模型间切换时，可选择「交接会话」，编辑交接文档，并决定目标能否查阅此前的对话。新建空白会话仍是默认选项。
- 可以让 Agent 用指定模型另开独立会话，选择是否附上第一项任务。
- 在专用 ACP 模式下，可以在输入框旁选择 Agent 提供的工作或权限选项。首条消息会等 Agent 确认预选项后再发送。已有会话更改选项时也会核对实际生效值。DSH 工具权限仍可独立调整。
- 点击模型旁的「套餐」或打开插件详情，可使用已有 CLI 登录查看 Codex 套餐与额度、Devin 套餐，以及 macOS 上的 Antigravity 套餐与配额。套餐气泡会跟随当前会话，编辑消息时保持展开，手动关闭才收起。其他受支持的用量入口链接到对应提供方的指南。
- 在一台设备完成首轮后，另一处已打开的会话可以在宿主重启后继续发送。编辑已保存的 Agent 时，Codex 的登录配置也会遮盖。

### English

- When switching Agents or moving between ACP and native DSH, choose **Hand off session** to edit a handoff document and decide whether the destination can read earlier messages. Opening a blank chat remains the default.
- Ask an Agent to open an independent chat with a specific model and optional first task.
- In dedicated ACP mode, choose the Agent’s work or permission options beside the composer. Your first message waits for the Agent to confirm your selection. Changes in existing sessions are also checked against the value the Agent returns. DSH tool permissions remain separately adjustable.
- Open **Usage** beside the model picker or in plugin details to see your Codex plan and quota, Devin plan, or Antigravity plan and quota on macOS using your existing CLI login. The usage panel follows the current chat and stays open while you write until you close it. Other supported usage entries link to the provider’s guide.
- If another client finishes the first turn, you can resume sending from the original chat after a host restart. Editing a saved Agent also masks its Codex login configuration.

## 0.2.2-rc.5.4

### 中文

- 插件详情新增默认关闭的 AI 审批。支持的本地 Devin 和 OpenCode 请求可经模型审查后允许一次，模型标为高风险或无法判断的请求由你确认。旧的 DSH 工具自动审批设置已移除，升级后无需迁移。Devin 请求使用当前会话中已核实的 DSH 桥接工具时，AI 也可代答这次 Devin 授权。实际调用仍须通过 DSH 的工具权限检查。
- 审查请求和审批审计会遮盖 HTTP 凭据，查看旧记录时也会过滤。授权在送达前撤回时，审计会保留取消结果，已写入的撤回可在重启后补记。
- 从目录添加 Antigravity 时，插件会预填 Google 官方的 `agy acp` 命令，并提供安装指南。使用自定义 CLI 路径时，可直接复制对应的登录命令。已保存的 Agent 配置可以继续使用。
- CodeBuddy CLI 即使未在连接时报告名称，模型菜单也能显示各模型支持的思考档位。在普通模式停止首轮回复后，可以用已选模型在原会话继续，包括手动添加的 `codebuddy --acp`。
- 消息尚未发出时点停止，下一条消息仍可沿用原 Agent 会话。两个 DSH 实例同时升级旧会话数据库时，也能继续读取已有记录。

### English

- Plugin details now offer opt-in AI approval for supported local Devin and OpenCode requests. The review model can allow a request once. You decide when the model flags a request as high risk or cannot assess it. The old DSH tool auto-approval setting is gone and requires no migration. AI approval can also answer Devin’s own request to use a DSH bridge tool verified for the current session. DSH still enforces its tool permissions when Devin invokes the tool.
- Review requests and approval audits redact HTTP credentials, including when you view older records. If an approval is withdrawn before delivery, the audit records the cancellation. A saved withdrawal can be reconciled after a restart.
- Adding Antigravity from the catalog now prefills Google's official `agy acp` command and links to the installation guide. If you set a custom CLI path, you can copy a sign-in command that uses it. Existing Agent configurations still work.
- The model picker shows each CodeBuddy model's reasoning options even when the CLI omits its name during connection. After stopping the first reply in standard mode, you can continue with the selected model in the same chat, including when you added `codebuddy --acp` manually.
- Stopping a message before it is sent keeps the Agent session available for the next message. Two DSH instances can also open existing session records while upgrading the same database.

## 0.2.2-rc.5.3

### 中文

- CodeBuddy 和 OpenCode 主会话可以在同一个模型菜单里选择具体模型，并在原对话中换模续聊。Agent 确认模型后才发送消息。改用另一个 Agent 或 DSH 模型时，会按来源模式另开会话。
- 人工审批卡优先显示策略给出的理由。使用 Apple 芯片 Mac 上的官方 `agy acp` 1.5.12 时，接入执行前检查的策略可以在命令运行前拒绝它，让 Antigravity 在同一轮重试时读到理由。

### English

- Choose a CodeBuddy or OpenCode model from the model picker and switch models in the same main conversation. Messages are sent after the Agent confirms the model. Switching to another Agent or a DSH model opens a separate chat in the original mode.
- Approval cards show the policy reason first. With the official `agy acp` 1.5.12 on Apple silicon Macs, a policy that checks commands before execution can reject a command and give Antigravity the reason for its next attempt in the same turn.

## 0.2.2-rc.5.2

### 中文

- 停止回复并删除 Agent 后，重开原对话仍可查看该轮的工具调用。新会话首次读取活动记录遇到临时错误时会自动重试。
- 文件编辑审批会显示目标路径、覆盖提示和简短预览，展开详情可查看完整变更。
- 修改 Agent 的启动命令、参数、环境变量或运行时后，插件会自动重新检查连接。
- 同一 ACP 连接续聊时会省略已经送达的工具桥说明和技能目录。目录撤销时会通知 Agent，重连后会重新同步。感谢 lukstei 提供复现和参考实现。

### English

- Tool calls remain visible when you reopen a stopped reply after removing its Agent. New sessions automatically retry temporary errors while loading Agent activity.
- File edit approvals show the target path, overwrite behavior, and a short preview. Expand the details to review the full change.
- The plugin checks the connection again when you change an Agent’s command, arguments, environment, or runtime.
- Follow-up messages on the same ACP connection omit tool bridge instructions and skill catalogs already delivered. The Agent receives catalog withdrawals and a fresh snapshot on reconnect. Thanks to lukstei for the reproduction and reference implementation.

## 0.2.2-rc.5.1

### 中文

- 本版适配 DSH `0.2.2-rc.5`。
- 在「网页搜索与获取」中使用「自动选择」时，ACP 会话调用 DSH 的网页搜索工具会优先使用 DeepSeek Search API。原生 DeepSeek 模型优先使用 DeepSeek 服务端搜索。手动指定的搜索提供方优先生效。

### English

- This version targets DSH `0.2.2-rc.5`.
- With **Automatic** selected in **Web search and fetch**, ACP sessions prefer DeepSeek Search API when calling the DSH web search tool. Native DeepSeek models prefer DeepSeek server-side search. An explicitly configured search provider takes precedence.

## 0.2.2-rc.4.1

### 中文

- 兼容 DSH `0.2.2-rc.4`。DSH RC.3 用户请安装插件 `0.2.2-rc.3.1`。Devin CLI 需要 `3000.14.30821` 或更新版本。
- 添加 Agent 后自动检查连接。检查失败会保留配置，修正后可直接重试。
- 停止回复后刷新页面，即使 Agent 目录稍后才加载，也能在原回复中展开工具调用。
- 专用 ACP 模式在原会话确认切模后更新选择。在其他模式新建 CodeBuddy 或 OpenCode 主会话时，选择**由 Agent 管理模型**也可原地切模。已有具名会话可按原模式另开，历史和草稿保留在原会话。
- OpenCode 自定义回答保留在原问题卡上。策略插件可以接入二选一审批，Teams 批量审批只处理仍可回答的请求，全队中断操作显示在成员设置页脚。
- 工具消费最后一条排队消息后，Agent 可以继续完成本轮任务。感谢 lukstei 提供复现和修复。Agent 拒绝插话时，会提示下次请求将跳过本轮内容。
- 改进中英文模型名称、连接错误和切模恢复提示。配置验证失败时，焦点移到第一个出错字段。

### English

- Support DSH `0.2.2-rc.4`. For DSH RC.3, install plugin `0.2.2-rc.3.1`. Devin CLI requires `3000.14.30821` or later.
- Saving a new Agent checks its connection automatically. A failed check keeps the configuration so you can correct the problem and retry.
- After stopping a reply and refreshing the page, you can expand its tool calls even if the Agent directory loads after the conversation.
- Dedicated ACP mode updates the model after the current Agent session confirms the switch. In other modes, start a CodeBuddy or OpenCode main chat with **Agent-managed model** to switch within that conversation. Existing named-model chats can open a separate chat in the same mode and keep their original history and draft.
- OpenCode custom answers stay on the original question card. Policy plugins can handle binary approvals. Teams batch approvals cover only actionable requests, and the team-wide interrupt is in the member settings footer.
- Agents can finish their turn after a tool consumes the last queued message. Thanks to lukstei for the reproduction and fix. When an Agent declines a mid-turn message, the UI explains which turn the next request will skip.
- Improve Chinese and English model labels, connection errors, and model-switch recovery messages. Invalid configuration focuses the first field that needs attention.

## 0.2.2-rc.3.1

### 中文

- 兼容 DSH `0.2.2-rc.3`。使用 DSH RC.2 时请安装插件 `0.2.2-rc.2.1`。
- Agent 拒绝插话后，原回复会保持文本和思考的顺序，并保留已确认的工具结果。
- 切换模型或从恢复页另开会话时沿用原模式。建好空白会话后所选模型消失时，可以从原会话打开它并重新选模。
- 切换工作目录时，若 Agent 已成功分叉但本地保存中断，重试会保存同一个子会话，避免会话误锁或重复分叉。
- 原生主会话可以管理有访问权限的 ACP 子成员。纯原生团队隐藏 ACP 成员设置。
- 打开没有已选模型的导入对话时，若默认模型为 ACP，输入区会按当前权限与可用模型，提示如何继续原对话或另开独立 ACP 会话。

### English

- Support DSH `0.2.2-rc.3`. For DSH RC.2, install plugin `0.2.2-rc.2.1`.
- When an Agent declines a mid-turn message, the original reply preserves text and reasoning order and keeps confirmed tool results.
- New sessions opened from model switching or recovery keep the original mode. If the selected model disappears after creation, you can open the blank session from the original conversation and choose another model.
- If an Agent forks successfully during a working directory change but saving the result fails, retrying saves the same child session.
- Native lead sessions can manage their accessible ACP members. Teams with only native members hide ACP member settings.
- When the default model is ACP, an imported conversation without a selected model offers the available choices for continuing with a native model or starting an independent ACP session.

## 0.2.2-rc.2.1

### 中文

- 兼容目标更新为 DSH `0.2.2-rc.2`。使用 DSH RC.1 的用户请继续使用插件 `0.2.2-rc.1.2`。
- ACP 成员设置整合到原生子代理目录，沿用原生成员导航和任务板。关闭 Teams 后仍可管理已有子代理；读取成员信息和修改设置均核查相关会话权限。
- 使用原生工作目录准入保护已绑定的 Agent 上下文，在准入时拒绝不支持的目录切换。首次会话和同一实际目录的访问保持正常。
- Devin 要求 `3000.12.43` 或更新版本，改用会话级 MCP，不再写入用户 MCP 配置。修正大型工具目录的发现指引，由 Devin 自身读取所需定义，保持原有审批规则。
- 调整窗口大小或滚动设置页使“添加 Agent”移出视野时，目录菜单自动关闭，防止 Tab 误选隐藏的条目。
- 修复会话恢复与关闭并发时可能遗留 Agent 进程的问题。

### English

- Update the compatibility target to DSH `0.2.2-rc.2`. Users on DSH RC.1 should keep plugin version `0.2.2-rc.1.2`.
- Integrate ACP member settings into the native subagent catalog, reusing its navigation and task board. Existing subagents remain manageable after disabling Teams; member information and settings respect the relevant session permissions.
- Protect bound Agent context through native working-directory admission, rejecting unsupported directory switches during admission. Initial sessions and access to the same physical directory remain available.
- Require Devin `3000.12.43` or newer and use session-level MCP without writing user MCP configuration. Correct large-catalog discovery guidance so Devin reads the needed definitions itself, preserving existing approval rules.
- Close the Agent catalog when resizing or scrolling moves its button out of view, so Tab cannot activate a hidden entry.
- Fix Agent processes potentially surviving concurrent session recovery and shutdown.

## 0.2.2-rc.1.2

### 中文

- 适配 DSH `0.2.2-rc.1`，修复该版本下的 DSH 工具调用失败，并显示 CodeBuddy 当前模型可用的推理档位。安装前请匹配 RC.1 宿主；本版不扩大到 RC.2。
- 新增可选 **ACP** 模式：使用 DSH 工具，由 Agent 管理上下文。标准、PTC、极简和创造模式继续可用，不改变默认选择或已有会话；创建插件仍从原生创造入口开始。
- 支持未提供模型目录的 ACP Agent，选择 **Agent current configuration** 即可开始会话。Kimi 已停止支持，不再启动或探测；已保存的配置和历史保留，配置可手动删除。
- 已有 ACP 会话尝试更换模型时，保留原模型、历史和草稿，并提供独立新会话入口；新会话不继承原 Agent 上下文。同模型的推理强度仍可调整。实验性 **Auto Review** 尚未完整支持，**Auto** 审批不等于 Auto Review。
- 恢复时优先重连原上下文，重置为空白上下文需确认。分叉已成功但记录清理失败时只重试清理；结果未知时可明确放弃该尝试，不自动重复创建。
- 改善与 ds-bot 共存及插件热启停，停用时等待已受理工具结果和反馈收尾。修复 Teams 成员在会话重建后保存过期模式、以及中断后无法继续保存模式的问题；升级前尚未应用的旧成员偏好可能需要重选一次。
- 精简中英文插件详情、设置和恢复提示，切换语言时保留当前操作并更新反馈文案；改善窄屏控件、触屏与键盘操作。
- 更新 Agent 目录，保留 Claude 二进制分发的启动命令预填；Kimi Code 也不再列入目录。

### English

- Target DSH `0.2.2-rc.1`, fixing DSH tool-call failures on that version and showing CodeBuddy reasoning options available for the current model. Match the RC.1 host before installing; this release does not extend compatibility to RC.2.
- Add an optional **ACP** mode with DSH tools and Agent-managed context. Standard, PTC, Minimal and Creator remain available without changing defaults or existing sessions; start plugin creation through the native Creator entry point.
- Support ACP Agents without a model catalog through **Agent current configuration**. Retire Kimi support: it is no longer launched or probed. Saved configurations and history remain; configurations can be deleted manually.
- Keep the original model, history and draft when attempting to change models in an established ACP session, and offer an independent new session. The new session does not inherit the original Agent context. Reasoning effort can still change on the same model. Experimental **Auto Review** remains incompletely supported; **Auto** approval is a separate feature.
- Prefer reconnecting to the original context and confirm resets to blank context. If a fork succeeds but record cleanup fails, retry only the cleanup. Unknown creation outcomes can be explicitly abandoned without automatically creating another session.
- Improve ds-bot coexistence and plugin hot reloads, draining accepted tool results and feedback on disable. Fix stale Teams member mode selections after session replacement and modes remaining unsavable after interruption. Older, unapplied member preferences may need to be selected again once after upgrading.
- Simplify bilingual plugin details, settings and recovery guidance. Keep current actions and translate their feedback when changing languages; improve narrow layouts, touch and keyboard interaction.
- Refresh the Agent catalog while preserving the launch command for Claude binary distributions. Kimi Code is also excluded from the catalog.

## 0.2.1-rc.4.1

### 中文

- 升级兼容目标及精确官方依赖至 DSH `0.2.1-rc.4`。安装本版前请升级 RC.4 宿主，无需新增用户配置。
- 沿用 RC.4 原生会话标签提示和“更多会话视图”交互，保留 ds-bot 共存、插件热启停及首次 ACP 绑定等待的既有修复。
- RC.4 修复了 DSH 自身 ACP 模式的 stdout 诊断输出污染。该模式把 DSH 作为 ACP Agent 提供给其他客户端；本插件继续负责在 DSH 内接入外部 ACP Agent。

### English

- Target DSH `0.2.1-rc.4` with exact published dependencies. Upgrade the host to RC.4 before installing this version; no additional user configuration is required.
- Reuse RC.4's native conversation-tab tooltips and More conversation views interaction, preserving ds-bot coexistence, plugin hot reloads and quiet initial ACP binding waits.
- RC.4 fixes diagnostic output contaminating stdout in DSH's own ACP mode, which exposes DSH as an ACP Agent to other clients. This plugin continues to bring external ACP Agents into DSH.

## 0.2.1-rc.3.2

### 中文

- 修复与 ds-bot 共存时会话头部反复注册导致界面卡住的问题；保留原生导航、视图去重和双方插件热启停能力。
- 新建 ACP 会话等待首次绑定时，不再误显示“正在重新连接活动记录…”；首次读取失败、后续断线和稳定错误仍分别保留提示与恢复操作。
- 继续兼容 DSH `0.2.1-rc.3`，无需新增用户配置。

### English

- Fix repeated conversation-header registration that could freeze the UI when running alongside ds-bot. Preserve native navigation, unique view tabs and hot enable/disable behavior for both plugins.
- Keep the activity area quiet while a new ACP session establishes its initial binding instead of showing “Reconnecting to activity history…”. Retain distinct feedback and recovery controls for initial read failures, later disconnections and stable errors.
- Continue to support DSH `0.2.1-rc.3` without additional user configuration.

## 0.2.1-rc.3.1

### 中文

- 升级兼容目标至 DSH `0.2.1-rc.3`，沿用原生插件入口、会话导航和草稿恢复；安装本版前请匹配 RC.3 宿主，无需新增用户配置。
- 对齐独立 ACP 子会话的工具可用性、Teams 成员模型状态和父页面审批。完整保留 Agent 提供的授权选项、ID 与范围，嵌套子会话仍以原始执行身份答复；Devin 请求继续由用户确认。
- 修复无关 DSH 工具桥退役时误取消 Agent 自带工具审批的问题；工具权限撤销后拒绝迟到批准，并保留已受理 MCP 请求的结果收尾。
- 新增供明确接入的策略插件使用的 [Host 授权策略入口](docs/permission-policy.md)，支持对完整多选授权请求作一次允许或拒绝。默认不启用自动策略；无适用规则时保留人工完整选项，策略故障或取消时不授权，也不产生长期授权。
- 历史分支缺少真实 `session/fork` 能力或分支失败时，不再用空白 Agent 会话冒充历史继承；保留已有记录与恢复提示。
- 保留已提交主回答的末段，避免后续通知将其折叠进过程；统一原生步骤折叠与工具展示。经宿主确认的 Codex 延后等待显示等待状态，真实工具错误仍保留；Devin 只有工具前说明、失败后无最终回复时不再误报完成。
- 修正终端启动失败、退出和释放后的原生任务记录；改善 Antigravity 显式代理环境下的本机连接，并去除审批摘要中完全重复的字段，保留原始详情和全部选项。
- Stop 或轮次结束时，未报告结果的 Agent 工具保留未完成状态，不再推定工具已停止；刷新后仍保留该状态，过程分组也不将其标成分析完成。
- 已知边界仍保留：Codex 原生命令可能在轮次取消后继续执行；Antigravity raw `1.3.0` 的文件审批与执行事件缺少可靠关联；原生整轮文件改动摘要仍需宿主记录接口。单次工具 Diff 与文件预览不等于整轮摘要。
- 真实 Agent 验证范围限于对应场景和平台；本版不宣称企业受管账号或 Windows 真实 Agent 全矩阵已通过。具体范围见 [E2E 指南](test/e2e/README.md)。

### English

- Target DSH `0.2.1-rc.3`, retaining native plugin entry points, session navigation and draft restoration. Match the RC.3 host before installing this version; no additional user configuration is required.
- Align tool availability in standalone ACP child sessions, Teams member model state and approvals on the parent page. Preserve every Agent-provided option, ID and scope, including nested children’s original execution identity. Devin requests still require human confirmation.
- Prevent unrelated DSH tool-bridge retirement from cancelling approvals for an Agent’s own tools. Reject late approvals after capability revocation and preserve result delivery for admitted MCP requests.
- Add an opt-in [Host permission-policy interface](docs/permission-policy.en.md) for explicitly integrated policy plugins to allow or deny a full multi-option request once. No automatic policy is enabled by default. Inapplicable rules retain the complete human choice; policy failure or cancellation grants no permission, and policies cannot issue standing grants.
- Refuse history-preserving branches when real `session/fork` support is unavailable or the fork fails, instead of presenting an empty Agent session as inherited history. Retain existing records and recovery guidance.
- Keep the final part of a committed answer visible when later notifications arrive, and align native step folding and tool presentation. Show host-verified Codex deferred waits as waiting while retaining real tool errors. Do not report completion when Devin supplies only a pre-tool explanation and no final reply after failure.
- Correct native terminal records across launch failure, exit and release. Improve Antigravity loopback connections under explicitly configured proxies, and remove exactly duplicated approval-summary fields while preserving raw details and all options.
- After Stop or turn completion, keep Agent tools without a reported result unfinished instead of assuming they stopped. Preserve that state after reload and avoid labelling those tool entries as completed analysis.
- Known boundaries remain: Codex native commands can continue after turn cancellation; Antigravity raw `1.3.0` file approvals and execution events lack reliable correlation; native per-turn changed-file summaries still require Host recording support. Per-tool Diffs and file previews do not establish a complete turn summary.
- Real Agent verification remains specific to its scenarios and platforms. This release does not certify enterprise-managed accounts or a complete Windows real-Agent matrix. See the [E2E guide](test/e2e/README.md) for scope.

## 0.2.1-rc.2.4

### 中文

- 模型目录自动重检失败时，保留相同配置下已验证的模型和推理选项，让仍可用的会话继续；设置页如实显示最近的探测失败及时间，重新检查仍沿用原有刷新流程。
- 连续会话省略未变化的宿主指令；运行中切换指令、插话被拒绝后的普通消息补发，以及失败轮次后的续聊均保留必要的指令，不把尚未确认的发送记为成功。
- ACP 终端输出接入原生后台任务面板，运行中和结束后均可查看；原生读取与 Agent 自身读取互不消费对方的输出。
- Qwen 后台任务取消失败或尚未确认时保持“停止中”，收到真实终态后再结算，避免任务仍运行却显示已取消。
- 继续支持 DSH `0.2.1-rc.2`，无需新增用户配置。

### English

- Preserve verified models and reasoning options for the same configuration when an automatic catalog refresh fails, allowing usable sessions to continue. Settings reports the latest probe failure and its actual time; Re-check retains its existing refresh behavior.
- Omit unchanged host instructions in continuing sessions while retaining required updates during steering, ordinary-message fallback after refused steering, and continuation after a failed turn. Unconfirmed delivery is not recorded as successful.
- Show ACP terminal output in the native background job panel during and after execution. Native reads and the Agent's own reads do not consume each other's output.
- Keep Qwen background jobs stopping when cancellation fails or remains unconfirmed, and settle only from a confirmed terminal outcome instead of reporting cancellation while work is still running.
- Continue to support DSH `0.2.1-rc.2` without additional user configuration.

## 0.2.1-rc.2.3

### 中文

- 恢复新版 Devin 的逐模型推理强度选项，同时保留旧版按模型变体提供选项的兼容方式；目录探测使用独立会话，避免并发切换模型相互覆盖。
- 修复消息刚发出便显示“已完成分析”的问题。工作步骤沿用 DSH 原生展示与收起设置，保留首个工具从运行到完成时的手动展开状态，并对齐信息流间距。
- 保留工具输出中的补充正文和资源说明，Diff 与补充内容共享折叠状态；没有原生轨迹记录的工具不再显示无效的“查看”入口。
- 修正文件读取范围与历史文件打开：缺少文件总行数时不冒称完整读取，明确匹配的绝对路径不随当前工作目录改变。
- 统一中英文提示和成员中断的操作范围，清理无效代码与样式引用；README 安装示例固定到本版，无需新增配置。
- 继续支持 DSH `0.2.1-rc.2`。单次工具 Diff 与整轮文件改动摘要分别处理，后者仍受宿主记录接口限制。

### English

- Restore per-model reasoning options in newer Devin versions while preserving older model-variant catalogs. Probe models in separate sessions to prevent concurrent model changes from overwriting one another.
- Fix a completed-analysis indicator appearing immediately after sending a message. Follow native DSH work-detail and collapse settings, preserve the first tool’s manual expansion through completion, and align conversation spacing.
- Preserve supplemental tool text and resource descriptions, with shared disclosure state for a Diff and its supplemental content. Omit the ineffective View action when a tool has no native trajectory record.
- Correct file-read scope and historical file opening: do not imply a complete read without a known file line count, and keep a matched absolute path independent of the current working directory.
- Align Chinese and English copy and the scope of member interruption, remove unused code and style references, and pin README installation examples to this release without additional configuration.
- Continue to support DSH `0.2.1-rc.2`. Per-tool Diffs and per-turn changed-file summaries remain separate; the latter still depends on Host recording interfaces.

## 0.2.1-rc.2.2

### 中文

- 补齐 Qwen 自动回合的缺终态保护：在缺少结束通知时保留已有输出和结果未知状态，阻止自动重发输入；正常长任务、问答等待及先结束后承接仍沿用原有流程。
- 保留自动回合超时后的恢复门禁，避免关闭连接、重新初始化或重启适配器时丢失未确认结果。
- Qwen Code 加入添加 Agent 菜单的已验证适配组，补齐中英文连接命令；详细测试范围统一保留在 E2E 指南。
- 为 Devin 真实回归补充隔离测试会话的结果与后续生成关联证据。生产消息规则保持原样，重复请求仍按实际证据定位。
- 继续支持 DSH `0.2.1-rc.2`，无需新增用户配置。

### English

- Guard Qwen automatic turns that omit their terminal notification. Preserve existing output and the unknown outcome without redispatching input, while retaining normal long-running work, questions and completion before host adoption.
- Preserve recovery gates after an automatic-turn timeout across connection closure, initialization and adapter restart.
- Include Qwen Code in the tested-adapter group of the Agent menu and complete the Chinese and English connection commands. Keep detailed validation scope in the E2E guide.
- Add result-to-generation evidence from isolated Devin test sessions to real regressions. Production messaging rules remain unchanged; investigate repeated requests using their recorded evidence.
- Continue to support DSH `0.2.1-rc.2` without additional user configuration.

## 0.2.1-rc.2.1

### 中文

- 升级兼容目标至 DSH `0.2.1-rc.2`。沿用原生输入准入、模型／推理强度／搜索选择器和会话展示，将生效的宿主上下文与 skill 目录传给 ACP Agent；续聊和恢复保留 ACP 会话绑定。
- 对接官方可选的会话搜索、持久终端、思考翻译、语音输入及 Ralph 工作流，沿用 DSH Plugins 的启停和原生界面，不增加第二套开关；Teams 入口随官方插件启停撤销或恢复。
- 对齐当前会话的工具、图片和远程访问权限边界。原生工具继续经过 DSH 的参数检查、钩子与审批；Worktree／目录交接要求 Agent 支持保留上下文的 `session/fork`，不支持时在产生副作用前拒绝；Ralph 子会话保持 fresh-only。
- 修复 ACP 连接初始化期间关闭或重载时清理提前结束的问题，等待已开始的初始化及其连接、进程清理完成，避免关闭后仍留下活动连接。
- 修复禁用插件或撤销持久化服务时，外部子任务投影与启动恢复尚未完成便释放存储的问题。保留同批委派结果、原生子会话目录及最终活动记录；正常回答结束仍不等待后台投影。
- 修复切换会话或语言后，会话选项和 DSH 工具审批策略的保存失败提示消失的问题；迟到的失败标明来源会话，长标题在窄屏中自然换行。
- 修复团队成员空闲后被释放时，审批策略无法读取的问题；通过原生持久化元数据确认会话归属，继续只读继承 Lead 策略，无需唤醒成员。
- 修复 Qwen 自动回合把未知结束原因、已标记不完整的 `end_turn` 或 active-work 空闲快照当作成功的问题。保留部分输出并进入结果未知恢复，不继续派发保留输入；未提供整轮终态的 cron／loop 不再签作正常完成。
- 加固安装门禁：使用宿主实际分配的端口，并等待验证宿主真正退出，必要时强制终止，避免端口抢占或残留进程影响验证结果。
- Auto／Ask 仍只控制 DSH 工具请求的人工审批，Agent 自带工具权限独立管理；原生 Auto Review、自动标题及 `/compact` 的辅助模型调用尚不能等同普通 ACP 对话。协议夹具与原生界面回归不代表所有真实 Agent、完整桌面安装包或全部平台均已通过。

### English

- Target DSH `0.2.1-rc.2`. Reuse native input admission, model/reasoning/search controls and session rendering; pass effective host context and the skill catalog to ACP Agents while preserving ACP bindings across continuation and recovery.
- Integrate the official optional session search, persistent terminal, reasoning translation, voice input and Ralph workflow through DSH Plugins and native UI, without a second set of switches. Teams entry points follow the official plugin's enable/disable lifecycle.
- Align tool, image and remote-access availability with the current session's permissions. Native tools retain DSH validation, hooks and approvals. Worktree and directory handoffs require context-preserving `session/fork` support and fail before side effects otherwise; Ralph children remain fresh-only.
- Fix shutdown and reload completing cleanup before ACP initialization finishes. Wait for accepted initialization and its connection/process cleanup so active connections are not left behind after shutdown.
- Fix external child projection and startup recovery losing their storage dependency during plugin disable or persistence-service withdrawal. Preserve all delegations in an accepted batch, native child catalog entries and final activity records, while keeping normal answer completion independent of background projection.
- Keep failed session-option and DSH tool-approval-policy submissions visible after switching sessions or languages. Identify the source session and wrap long titles on narrow screens.
- Read tool-approval policy after an idle teammate is released, using native persisted session metadata. Keep the teammate's policy inherited from its Lead and read-only without waking the teammate.
- Keep Qwen automatic turns with unknown terminal reasons, an incomplete-response marker followed by `end_turn`, or only idle active-work snapshots behind outcome-unknown recovery. Preserve partial output without dispatching retained input; cron/loop turns without a whole-turn terminal receipt no longer appear successfully completed.
- Harden installation checks by using the port actually assigned by the host and waiting for that host to exit, escalating termination when necessary. Avoid port races and leftover processes affecting validation.
- Auto/Ask still controls human approval for DSH tool requests; Agent-owned tool permissions remain separate. Native Auto Review, automatic titles and `/compact` auxiliary model calls do not yet provide ordinary ACP conversation semantics. Protocol fixtures and native UI regressions do not certify every real Agent, the complete desktop distribution or all platforms.

## 0.2.0-rc.2.10

### 中文

- 接入 Qwen Code 的原生问答协议，支持单选、多选、自定义答案及取消；按模型发现推理强度选项，沿用 DSH 原生设置入口。
- 将 Qwen 后台任务接入 DSH jobs，并承接后台完成及定时任务发起的回合；同批到达的其他任务通知和消息继续按顺序交给 Agent。
- 取消未获确认时保留结果未知状态，避免继续复用仍在执行的连接；定时回合按协商后的执行状态确认结束，不再以模型 usage 后的短暂静默推断完成。
- 增加确定性协议、宿主接线和原生界面回归；真实 Qwen 模型验证仍为默认关闭的独立检查。继续支持 DSH `0.2.0-rc.2`。

### English

- Support Qwen Code's native question protocol, including single and multiple choices, custom answers and cancellation. Discover reasoning options per model through the existing DSH controls.
- Mirror Qwen background tasks as DSH jobs and adopt background-completion and scheduled turns. Preserve other task notices and messages received in the same step and deliver them in order.
- Keep unconfirmed cancellation outcomes unknown rather than reusing a connection that may still be running. Confirm scheduled-turn completion through negotiated execution state instead of inferring completion from silence after model usage.
- Add deterministic protocol, Host integration and native UI regression coverage. Real Qwen model checks remain a separate opt-in workflow. Continue to support DSH `0.2.0-rc.2`.

## 0.2.0-rc.2.9

### 中文

- 引入适配插件的开发、审阅和发布技能，根据变更范围选择验证，并明确已有证据的复用条件。
- 减少重复 CI 触发，将原生界面回归拆到三个独立 runner，并缓存依赖与浏览器下载。保留平台检查、冷安装及最终包校验；延长 npm 发布后可见性等待，避免处理延迟使 Release 提前失败。
- 继续支持 DSH `0.2.0-rc.2`。此前真实 Devin macOS Teams 冒烟中的第二次消息调用仍未解决；本版未修改该测试守卫或生产消息规则。

### English

- Add adapter-specific development, review and release skills with scoped validation and explicit evidence reuse criteria.
- Reduce duplicate CI triggers, split native UI regression across three isolated runners, and cache dependency and browser downloads. Retain platform, cold-install and final-artifact checks; allow more time for npm processing before creating the GitHub Release.
- Continue to support DSH `0.2.0-rc.2`. The earlier real Devin macOS Teams smoke failure on a second message remains unresolved; this release changes neither that test guard nor production messaging rules.

## 0.2.0-rc.2.8

### 中文

- 新增显式 Antigravity ACP runtime。工具桥仅在 MCP 身份与当前 DSH 连接的已注册工具匹配时调用宿主工具；原生权限请求继续使用 DSH 审批或固定选项卡片，用户必须明确选择并提交。
- 固定选项卡片支持键盘选择、窄屏布局和中英文；按会话保留选项，不提供自由输入。
- 修复 ACP 表单请求说明与字段说明相同时的重复显示，并对齐插件固定选项卡片的说明正文；Teams 正常加载提示不再重复显示为红色错误，切换后端时也不再重复提示历史保留信息。刷新后，已完成轮次的思考内容仍可正常展开；新回合保留现有历史活动订阅，避免历史消息不必要重绘。
- 统一 ACP 诊断与管理界面的双语文案及主题样式；成员读取失败时保留已有列表并明确提示错误，避免重复刷新。修正 Agent 目录菜单随窗口和锚点变化的定位，保留原生滚动及键盘操作。
- 修复外部 Stop 期间原生工具报告失败后，已中止调用显示为失败的问题；仅当此前观察到调用正在执行且外部取消信号有效时，将其界面状态归为取消，并保留原始 provider 失败详情。
- 在真实 macOS 环境使用官方 raw ACP server 1.3.0 和 `gemini-3.8-flash-low` 验证五阶段原生交互及 DSH MCP 续聊。具体范围见 [E2E 指南](test/e2e/README.md)；未验收 wrapper、Teams 或 Windows，也不代表完整 OAuth 首次引导。
- 继续支持 DSH `0.2.0-rc.2`。

### English

- Add an explicit Antigravity ACP runtime. The bridge invokes host tools only when MCP identity matches a tool registered for the current DSH connection. Native permission requests continue through DSH approval or a fixed-choice card that requires an explicit user selection and submission.
- Fixed-choice cards support keyboard selection, narrow screens, and Chinese and English. Choices persist per session, and free-text input is not offered.
- Fix duplicate ACP form details when the request and field descriptions match, align detail text in the plugin's fixed-choice card, keep normal Teams loading feedback out of the red error notice, and remove the redundant history-retention notice when switching backends. Completed turns' reasoning remains expandable after refresh; new turns retain existing history activity subscriptions to avoid unnecessary historical message rerenders.
- Align bilingual ACP diagnostic and management copy and theme styling. Keep the existing member list and show an error when a membership read fails, without an immediate duplicate refresh. Correct Agent catalog positioning as the window or anchor moves while retaining native scrolling and keyboard interaction.
- Fix native tool calls appearing failed when they report failure during an external Stop. Only a previously observed running call with an active external cancellation signal is presented as cancelled; the original provider failure details are retained.
- Verify five native interaction phases and DSH MCP continuation on macOS with the official raw ACP server 1.3.0 and `gemini-3.8-flash-low`. See the [E2E guide](test/e2e/README.md) for scope. The wrapper, Teams and Windows are not verified, and this does not certify the full OAuth first-run flow.
- Continue to support DSH `0.2.0-rc.2`.

## 0.2.0-rc.2.7

### 中文

- 新增默认跳过的重大版本真实 ACP 长任务手动回归，覆盖固定公开源码查阅、Teams、Ask 审批及 Stop／刷新／队列恢复，并记录测试专用预算与会话归属证据。仅增加测试和指南，不改变产品执行行为、不新增生产限额或用户操作。
- 当前 CodeBuddy 长任务记录仍有续聊摘要错误描述 Reject 结果，以及 Stop 后出现新的同命令执行请求；原因尚未定位，不能据此归因于适配器或 Agent。完整 DSH Teams、成员审批和同任务原生对照尚未签收，详见 [E2E 指南](test/e2e/README.md)。
- 继续支持 DSH `0.2.0-rc.2`。

### English

- Add a major-release, real-ACP long-task regression that is skipped by default. It covers reading pinned public source, Teams, Ask approvals, and Stop/refresh/queued-input recovery, with test-only budgets and session-attribution evidence. This adds tests and guidance only; product execution behavior, production limits, and user actions do not change.
- Current CodeBuddy long-task records still show a follow-up summary that misstates a Reject result and a new request for the same command after Stop. The cause is unresolved and is not attributed to the adapter or Agent. Full DSH Teams, member approvals, and a same-task native comparison remain unverified; see the [E2E guide](test/e2e/README.md).
- Continue to support DSH `0.2.0-rc.2`.

## 0.2.0-rc.2.6

### 中文

- CodeBuddy CLI 加入添加 Agent 时的已验证列表。对显式 CodeBuddy CLI runtime，DSH 未重启且 ACP 会话绑定不变时收到已确认的取消结果后，自动恢复用户已确认的模式；不重发已取消的输入，也不需要人工恢复。真实 CLI 检查仍限 E2E 指南记录的 CodeBuddy CLI 2.161.2、macOS、minimax-m2.7 与 controls 场景，不代表其他平台、WorkBuddy 桌面端或所有功能均已验证。
- 保留完整 ACP 配置和模式标识符，避免休眠成员把长标识符误写成相同前缀；此前已截断的标识符不会由本次更新自动还原。
- 修复会话创建期间配置更新丢失、取消后晚完成的文件 I/O 清理，以及多 SQLite 连接间的审计序号冲突。
- 精确关联委派子会话与源工具，保留独立的活动记录，并防止带分隔符的工具标识符与内容记录碰撞。
- 支持 DSH `0.2.0-rc.2`，无需新增配置或人工恢复操作。

### English

- Add CodeBuddy CLI to the verified list shown when adding Agents. For the explicit CodeBuddy CLI runtime, automatically restore a user-confirmed mode after a confirmed cancellation while the same DSH host process and ACP binding remain active. Do not resend the cancelled input or require manual recovery. Real CLI checks remain limited to the CodeBuddy CLI 2.161.2, macOS, minimax-m2.7, and controls scenarios recorded in the E2E guide; this does not verify other platforms, the WorkBuddy desktop app, or every feature.
- Preserve complete ACP configuration and mode identifiers so a sleeping member cannot write a long identifier as a matching prefix. Previously truncated identifiers are not reconstructed by this update.
- Fix configuration updates lost during session creation, cleanup of file I/O that completes after cancellation, and audit sequence conflicts across SQLite connections.
- Match delegated sessions to their exact source tools, retain independent activity records, and prevent delimiter-bearing tool identifiers from colliding with content records.
- Support DSH `0.2.0-rc.2` with no new configuration or manual recovery steps.

## 0.2.0-rc.2.5

### 中文

- 拒绝审批只拒绝当前工具；如果 Agent 随后明确取消整轮，已输出内容会保留并显示为中断，不会作为普通处理失败丢失，也不会自动重发输入或要求手动恢复。
- 对显式 CodeBuddy CLI runtime，确认取消终态后关闭旧进程；下一条输入会重新加载同一 ACP 会话，不重发已取消的输入。
- 本轮终止后拒绝新的 ACP 文件读写和终端创建请求，同时允许已有终端的输出读取、等待与清理。
- 已知边界：DSH 发送输入后立即 Stop 时，该输入可能不会保留；本版不改变宿主此行为。CodeBuddy 在 Stop 后收到新的明确输入时，仍可能请求执行先前工具；本版不消除这一厂商行为。

### English

- Rejecting an approval rejects only the current tool. If the Agent then explicitly cancels the whole prompt, preserve emitted content and show it as interrupted instead of losing it as an ordinary processing failure; do not automatically resend the input or require manual recovery.
- For the explicit CodeBuddy CLI runtime, retire the old process after a confirmed cancelled terminal result. The next input reloads the same ACP session without resubmitting the cancelled input.
- After a prompt terminates, reject new ACP file operations and terminal creation while still allowing output reads, waits, and cleanup for existing terminals.
- Known limitations: input may not be retained if DSH is stopped immediately after sending it; this release does not change that host behavior. After Stop, CodeBuddy may still request a previously issued tool when given new explicit input; this vendor behavior is not eliminated here.

## 0.2.0-rc.2.4

### 中文

- 增强 Agent 日志脱敏，补齐 JSON 凭据与 Basic 认证信息处理；限制无换行日志缓冲，超长行显示截断标记，避免截断后残留敏感值。
- 修复文件范围读取：行数与单行长度限制作用于请求的内容范围；读取前拒绝非普通文件，继续保留文件总大小限制。
- 改善审计写入可靠性：单条失败不再丢弃整批记录，写入回滚后不重复分配已预留的序号。旧活动记录迁移使用事务，冲突原始数据保留供排查，不覆盖现有记录，并确保迁移后的查询索引属于当前表。
- 恢复状态连接稳定后重置重连等待时间，避免历史断线让后续恢复持续等待最长退避时间。
- 精简中英文安装说明；GitHub Release 提供与 npm 发布包一致的预构建 `.tgz`。
- 兼容 DSH `0.2.0-rc.2`，无需新增配置或手动恢复操作。

### English

- Improve Agent log redaction for JSON credentials and Basic authentication. Bound unterminated log buffering and replace oversized lines with a truncation marker so truncation cannot expose sensitive tails.
- Apply file-read line-count and line-length limits to the requested window. Reject non-regular files before opening them and retain the whole-file size limit.
- Improve audit persistence: isolate failed records instead of discarding a whole batch, and retain reserved sequence numbers after a rollback. Migrate legacy activities transactionally, preserve conflicting original records for diagnosis without overwriting current records, and retain query indexes on the current table.
- Reset recovery-status reconnect backoff after a healthy connection, so earlier disconnects do not leave subsequent recovery at the longest delay.
- Simplify Chinese and English installation instructions. GitHub Releases now include the same prebuilt `.tgz` published to npm.
- Continue to support DSH `0.2.0-rc.2`, with no new configuration or manual recovery steps.

## 0.2.0-rc.2.3

### 中文

- 增强标准 CodeBuddy CLI 的 ACP 接入：使用 `codebuddy --acp` 启动，并将 CLI 的 Host 工具授权请求与本连接注册的工具身份关联。通过 `codebuddy` 进入交互式 CLI 登录。此支持不代表跨平台验证，也不代表 WorkBuddy 桌面端使用相同接入方式；已有自定义配置不会因 `catalogId` 被静默改成 CodeBuddy runtime。
- 对显式 CodeBuddy runtime，确认收到取消终态后（包括原生工具请求被拒绝），下一条输入前会重新加载同一 ACP 会话，不重发已取消的 prompt；刷新可能增加等待时间，不需要为这一正常路径手动进入恢复流程。
- 规范化 ACP Agent 模式展示快照：保留当前模式，模式说明最多保存 1024 个字符，并继续遵守既有快照总长度预算，避免普通目录说明使已确认的远端结果无法完成本地结算。
- 继续仅支持 DSH `0.2.0-rc.2`。真实 CLI 验证仅适用于 E2E 指南明确记录的版本、平台和模型；协议夹具不等于真实 Agent 验收。

### English

- Improve standard CodeBuddy CLI ACP integration: start its ACP server with `codebuddy --acp`, and correlate its Host tool permission requests with the tool identity registered for that connection. Use `codebuddy` to open the interactive CLI for sign-in. This is not cross-platform verification and does not imply that the WorkBuddy desktop app uses the same integration. Existing custom profiles are not silently changed to the CodeBuddy runtime based on `catalogId`.
- For the explicit CodeBuddy runtime, after a confirmed cancelled terminal result (including rejection of a native tool request), the next input reloads the same ACP session without resubmitting the cancelled prompt. Refreshing may add startup wait time and does not require manual recovery on this normal path.
- Normalize ACP Agent mode display snapshots: retain the current mode, cap each mode description at 1,024 characters, and keep the existing total snapshot-length budget. Ordinary catalog descriptions can no longer prevent local settlement of a confirmed remote result.
- Continue to target DSH `0.2.0-rc.2` only. Real CLI evidence applies only to the version, platform, and model recorded in the E2E guide; protocol fixtures are not real-Agent sign-off.

## 0.2.0-rc.2.2

### 中文

- MCP TypeScript SDK v2 工具调用的取消通知会继续传到正在执行的 DSH 原生工具。
- ACP 对话继续复用 DSH 原生消息、过程分组、工具组件与布局设置；修复菜单焦点恢复和子菜单打开时的关闭行为，统一恢复操作并发控制，并在操作结果处给出提示。
- 修复首屏活动日志加载期间的误报；保留没有可见文字、但包含工具调用的连续助手回合。
- 同一 ACP 请求中存在已成功返回的 Host 工具结果时，允许无文字的 `end_turn` 正常结束；这只确认回合终止，不代表用户任务完成。纯思考、失败工具或尚未返回的调用仍不能作为可见答复。
- 为 ACP Host 指令、模型上下文与桥接生成提示添加明确文本边界；用户原始文本块内容及其相邻关系保持不变。
- 修复 Agent Teams mailbox 输入缺少重复 request header 时的实时活动关联；按当前执行步骤的输入规则选择锚点，不借用旧步骤输入。
- 外部子代理运行期间显示实时状态；工具结束而子代理尚无终态时标记为未完成，不把工具结束误作子代理完成。真实终态按宿主外部子代理投影入口保存；无法验证来源的活动不会制造子会话。
- 将已识别的 Devin 资源或用量配额耗尽归为独立错误，并提示查看 Agent 用量限制；不自动重试，未知 JSON-RPC 错误仍按协议错误处理。
- ACP 诊断新增单击安全摘要导出，使用有界分页和字段白名单；原生完整会话导出仍是独立且可能包含敏感信息的文件。
- 已确认远端终态后的普通本地结果补存会自动重试；后续请求等待结算，不重放已完成工具。暂时的恢复状态与团队名册读取故障自动恢复，稳定错误明确显示，不把失败读取显示为空状态。
- 工具桥遵循 Host 声明的互斥与并行执行模式，并将重复工具反馈即时写入 MCP 结果；普通工具未报告终态时显示为未完成，不冒充已完成。调用方已有待收 Teams 消息时，`wait_agent` 不再阻塞等待，并提示调用方让出响应。
- 活动日志在视图订阅期间持续重连暂时读取故障。真实 Devin 测试默认使用 SWE-2，并有测试专用的 16 次 Host 工具分发上限和有界脱敏 trace；这些限制不适用于生产。
- 继续仅支持 DSH `0.2.0-rc.2`。本版的协议夹具与真实 Agent 运行属于不同验证层级；详见 E2E 指南。

### English

- Forward MCP TypeScript SDK v2 cancellation notifications to active native DSH tool execution.
- Continue to render ACP conversations through DSH's native messages, process groups, tool components, and display settings. Fix menu focus restoration and dismissal around nested menus, serialize recovery actions, and report operation outcomes.
- Fix false errors while the activity journal is loading, and preserve consecutive assistant turns that contain tool calls but no visible text.
- Treat a text-free `end_turn` as a normal stop when that same ACP prompt received a successful Host tool result. This confirms turn termination, not completion of the user's broader task; reasoning-only output and pending or failed tools do not qualify.
- Delimit generated ACP Host instructions, model context, and bridge notices for clients that concatenate text blocks, while preserving original user text blocks and their adjacency.
- Associate live activity with Agent Teams mailbox inputs when a duplicate request header is omitted, using the current step's input rules without borrowing an input from an earlier step.
- Show external subagents while they run. If a tool ends before the child has a terminal result, mark the child unfinished instead of treating the tool result as child completion. Persist verified terminal results through the host external-subagent projection entry; unverified activity does not create a subagent session.
- Classify recognized Devin resource or usage-quota exhaustion separately and direct users to check Agent usage limits. Do not retry automatically; unknown JSON-RPC errors remain protocol errors.
- Add a one-click safe-summary export in ACP Diagnostics using bounded paging and an allowlist; the native full-session export remains a separate file that may contain sensitive data.
- Automatically retry ordinary local result persistence after a confirmed remote terminal result. Later requests wait for settlement without replaying completed tools. Transient recovery-status and Team-roster reads recover automatically; stable errors are shown explicitly instead of as empty state.
- Follow Host-declared exclusive and parallel execution modes in the tool bridge, and immediately include duplicate tool feedback in MCP results. Show ordinary tools without a reported terminal state as unfinished, not completed. When the caller already has a pending Teams message, `wait_agent` no longer blocks on the wait and prompts the caller to yield a response.
- Keep activity logs reconnecting to transient read failures while their view is subscribed. Real Devin tests default to SWE-2 and use a test-only 16-call Host tool-dispatch cap plus bounded redacted traces; these limits do not apply in production.
- This release still targets DSH `0.2.0-rc.2` only. Protocol fixtures and real-Agent runs are separate levels of evidence; see the E2E guide.

## 0.2.0-rc.2.1 (2026-10-03)

### 中文

- 区分插话发送前的本地错误与远端接收结果不明，避免本地校验失败误触恢复门禁；回收失败仍释放路由和监听器。
- 明确保留 Agent 拒绝回答或达到本轮请求次数上限的结束原因，并补齐非文本回复降级、活动游标读取失败与通知监听器异常的诊断。
- 对话展示复用原生 builder、分组状态和历史节点，减少流式更新的重复渲染；清理过期活动窗口，保留最终答复的原生导航锚点，共享窗口归属不明时使用活动回退。
- 非文本思考内容保留明确的推理降级提示与诊断，不冒充可见答复；Claude 外部子代理结果超过 4000 字符预览上限时释放临时内容并显示省略提示。
- 修复 npm 包中 README 指向未打包文档的链接，并将发布工作流的 Actions 固定到已核验的提交。

### English

- Distinguish local steering failures before dispatch from unconfirmed remote acceptance, preventing local validation errors from creating a recovery gate; failed cleanup still releases routes and listeners.
- Preserve explicit Agent refusal and turn-request-limit outcomes, and add diagnostics for non-text answer fallbacks, activity-cursor failures, and notification-listener errors.
- Reuse native conversation builders, group state, and historical nodes to reduce repeated streaming renders; release obsolete activity windows, preserve native navigation anchors on final answers, and retain the activity fallback when shared-window ownership is ambiguous.
- Retain explicit reasoning fallbacks and diagnostics for non-text thoughts without treating them as visible answers; release temporary Claude child-result content and show an omission notice when it exceeds the 4000-character preview limit.
- Fix README links to documents excluded from the npm package and pin release-workflow Actions to verified commits.

## 0.2.0-rc.2.0 (2026-09-30)

### 中文

- 适配 DSH `0.2.0-rc.2` 的精确宿主契约与依赖，并将 ACP SDK 从 `1.3.0` 升级到 `1.5.1`。
- 删除重复维护的自定义模型选择器与设置开关，模型搜索、键盘导航和中文输入法处理统一使用 DSH 原生选择器。旧 `searchableModelPicker` 设置会被忽略，无需手动清理。
- 将 DSH 当前有效的运行时上下文和 Skill 目录投影到 ACP 请求，并明确提示 Agent 使用 DSH 的 Skill 入口。
- 修复已开始工具的晚到状态通知在连续助手回复中产生额外分段或空行的问题。
- 定时提问超时后仍可回答；将迟到答复送入原 ACP 会话的当前执行步骤，定时模式保持可选。

### English

- Align the exact host contract and dependencies with DSH `0.2.0-rc.2`, and upgrade the ACP SDK from `1.3.0` to `1.5.1`.
- Remove the duplicated custom model picker and preference toggle. Model search, keyboard navigation, and Chinese IME handling now use DSH’s native selector. Existing `searchableModelPicker` settings are ignored; users do not need to clean up their configuration.
- Project DSH’s current effective runtime context and Skill catalog into ACP requests, and tell Agents to use DSH’s Skill entry point.
- Prevent late state notifications for started tools from adding unwanted segment breaks or blank lines to a continuous assistant reply.
- Keep timed questions answerable after their wait expires and deliver late answers into the original ACP session’s current execution step; timed mode remains opt-in.

## 0.2.0-rc.1.0

2026-09-28

### 中文

- 适配 DSH `0.2.0-rc.1` 的插件兼容检查，宿主和插件需一同升级。
- 可搜索模型选择器的输入框样式对齐 DSH 原生 Input，菜单定位复用原生锚点边界计算。
- Devin DSH 工具识别兼容完整 `Calling/Called <tool> from dsh` 标题与完全一致的裸工具名，并保留有效的结构化 MCP 身份识别；仅有裸工具名或身份信息冲突时不自动批准。
- 新增可选定时任务 bundle 的 ACP 宿主集成覆盖，检查工具发现与提醒生命周期。
- MCP 工具目录遵循宿主当前模型请求的工具展示策略，修复 PTC 模式列出无法直调工具的问题。
- 补齐已有历史但没有模型请求记录时的跨后端切换确认；活动日志首次连接采用有限退避重试；修复删除确认中旧请求覆盖绑定会话计数的问题。

### English

- Targets the DSH `0.2.0-rc.1` plugin compatibility check; upgrade the host and plugin together.
- Aligns the searchable model picker input with the native DSH Input and reuses native anchored boundary positioning.
- Recognizes Devin DSH tools when the complete `Calling/Called <tool> from dsh` title agrees exactly with the bare tool name, while retaining valid structured MCP identity checks; a bare tool name alone or conflicting identity evidence never auto-approves a call.
- Adds ACP host integration coverage for the optional Schedule bundle's tool discovery and reminder lifecycle.
- Makes the MCP tool directory follow the host’s current model-facing tool presentation, fixing tools advertised for direct calls that PTC mode rejects.
- Confirms backend changes for historical sessions without a recorded model request, bounds initial activity-journal retries with backoff, and prevents stale requests from overwriting the bound-session count in delete confirmations.

## 0.1.7-rc.2.4

2026-09-28

### 中文

- 可搜索模型选择器的字体、行高、行间距、勾选图标和展开箭头对齐 DSH 原生选择器；保留模型搜索、推理等级切换、选择行为，以及关闭后恢复原生选择器的设置。
- 新增 DSH 工具审批策略，可按会话选择自动批准或使用原生逐项审批；新会话默认自动批准，插件详情页可更改默认值。团队成员实时继承 Lead 策略，现有待审批请求继续手动处理。

### English

- Aligns the searchable model picker’s typography, row spacing, check icon, and expanded chevron with the native DSH picker while preserving model search, reasoning-effort tabs, selection behavior, and the setting that restores the native picker when disabled.
- Adds a per-session policy for DSH tool requests: auto approve or use native approval for each request. New sessions default to auto approve, with a configurable plugin default. Team members follow the Lead’s current policy; existing pending approvals stay manual.

## 0.1.7-rc.2.3

2026-09-27

### 中文

- ACP 团队成员通过 DSH Teams 向 Lead 成功发送非空消息后，即使不输出可见文本，也会正常结束当前响应；普通无回复、纯推理、失败、取消及后续新请求仍保留原有处理。此问题由 Windows 实际运行发现。

### English

- An ACP Team member that successfully sends a nonempty DSH Teams message to its Lead may finish without visible text. Ordinary empty replies, reasoning-only output, failures, cancellation, and later admitted requests keep their existing handling. Windows live runs exposed this issue.

## 0.1.7-rc.2.2

2026-09-27

### 中文

- 维护更新：集中定义 ACP Agent 五态词表，并补充健康状态 codec 与活动回放读取的回归覆盖；运行和 wire 行为保持不变。

### English

- Maintenance update: centralizes the five ACP agent states and adds regression coverage for health codecs and activity replay parsing. Runtime and wire behavior are unchanged.

## 0.1.7-rc.2.1

2026-09-27

### 中文

- 可搜索模型选择器默认关闭；开启后可按模型名称、ID 或提供商搜索，关闭后恢复 DSH 原生选择器。
- ACP 配置入口迁至原生插件详情页，保留已有配置与设置。
- 目录菜单根据按钮位置与可用空间调整宽度、展开方向和高度，便于添加 Agent。
- 采用「互联」插件图标，并补齐插件面板与模型选择器的中英文文案。

### English

- The searchable model picker is off by default. Turn it on to search by model name, ID, or provider; turn it off to restore the native DSH picker.
- Moved ACP configuration into the native plugin detail page while preserving existing configuration and settings.
- The Agent catalog menu adapts its width, opening direction, and height to the trigger button and available space.
- Added a “Link” plugin icon and completed the plugin panel and model picker copy in Chinese and English.

## 0.1.7-rc.2.0

2026-09-25

### 中文

- 适配 DSH `0.1.7-rc.2` 的插件兼容检查；宿主与插件需一同升级。
- 审批选项名称碰撞时仍能对应到正确选项；ACP 设置与恢复操作仅作用于本适配器管理的会话，首次使用仍可正常进入。
- 加强活动记录、子会话内容和诊断日志中的敏感值脱敏，并发审计保留不同审批结果、去重重复决定。修复用量统计和文本脱敏导致子会话崩溃恢复失效的问题；已丢失的历史内容不会自动重建。
- 终端退出会进行有界清理，已断开的 ACP 连接不再作为可复用连接。取消超时或执行结果未知时，需由用户显式处理恢复；不会自动重放命令。
- 恢复操作和团队成员模型设置失败时显示本地化提示。

### English

- Targets the DSH `0.1.7-rc.2` plugin compatibility check; upgrade the host and plugin together.
- Approval labels remain mapped to the exact option when names collide. ACP settings and recovery apply only to sessions managed by this adapter; first use remains available.
- Improves secret redaction in activity, subagent content, and diagnostic logs. Concurrent audit writes preserve distinct approval decisions and deduplicate repeated ones. Fixes usage accounting and text redaction that could prevent subagent crash recovery; lost historical content is not rebuilt automatically.
- Terminal shutdown uses bounded cleanup, and closed ACP connections are no longer treated as reusable. After a cancellation timeout or an unknown execution outcome, recovery requires explicit user handling; commands are not replayed automatically.
- Recovery and teammate model-setting failures use localized messages.

## 0.1.7-rc.1.0

2026-09-24

### 中文

- 适配 DSH `0.1.7-rc.1` 的插件兼容检查与原生工具展示契约，宿主与插件需一同升级。
- 团队成员与审批读取原生共享投影，保留成员自己的请求身份与一次性授权范围。
- 跟随原生紧凑、标准、详细、完全展开四档过程展示；旧展示偏好由宿主迁移。
- 修复长期活动流累积取消监听器的问题，关闭和失败时释放订阅。

### English

- Targets DSH `0.1.7-rc.1` plugin admission and native tool presentation contracts; upgrade the host and plugin together.
- Reads team membership and approvals through native shared projections while preserving member-owned requests and once-only permission scope.
- Follows native compact, standard, detailed and verbose work-detail modes; the host migrates existing preferences.
- Fixes cancellation-listener accumulation in long-lived activity streams and releases subscriptions on close or failure.

## 0.1.7-alpha.2.1

2026-09-23

### 中文

- DSH 工具桥保留原生工具名，修复 Agent 按原生指令调用工具时名称不匹配的问题。不同团队的同名成员仍按各自连接和团队隔离；普通工具审批范围不变。
- 修复无界面宿主第二轮 ACP 续聊被错误阻止的问题。
- 外部子会话的配置、模式和用量不再覆盖主会话；切换模式或选项后立即发送，会先完成已接纳的配置写入。关闭等待中的会话不会重新启动 Agent。
- 活动流首次加载失败时保留回退展示并提示不可用，避免把尚未加载的数据当成空记录。
- Devin 注册 MCP 后核验实际生效的入口，明确报告覆盖冲突，避免连接错误的工具桥。
- 继续支持 DSH `0.1.7-alpha.2`，无需清理会话数据。更新后重启宿主并刷新页面；桌面内置版本需随新的桌面安装包更新。

### English

- Preserves native DSH tool names so Agent calls match native instructions. Identically named members remain isolated by their connections and Teams; ordinary tool approval scope is unchanged.
- Fixes incorrectly blocked second-turn ACP continuations in headless hosts.
- Prevents external child configuration, mode and usage updates from overwriting the parent. Sending immediately after changing a setting waits for admitted writes; closing a waiting session does not restart the Agent.
- Retains fallback presentation and reports unavailable activity when the initial stream load fails, instead of treating unloaded data as empty records.
- Checks Devin's effective MCP entry after registration and reports conflicting overrides instead of connecting to the wrong tool bridge.
- Continues to support DSH `0.1.7-alpha.2`; no session-data cleanup is needed. Restart the host and refresh the page after updating. Bundled desktop versions require an updated desktop package.

## 0.1.7-alpha.2.0

2026-09-23

### 中文

- 适配 DSH `0.1.7-alpha.2`，宿主与插件需要同时升级；Read/Diff 继续使用新版原生代码卡和中英文工具栏。
- 团队成员创建后及时出现管理入口；读取成员或恢复状态失败时可重试。点击成员名在原生侧栏打开，保留主会话。
- 会话设置说明运行中只读的原因；成员待生效提示可换行并保持设置行对齐，批量模式操作可查看各成员结果。
- 普通审批直接展示操作事实，页面状态和按钮由原生界面本地化；工具桥权限判断新增脱敏诊断，可复制所选记录及版本。自动审批范围不变。

- 修复 Codex 成员的 DSH 工具授权表单被宿主取消的问题：已验证且提供“仅本次”的请求可转为成员原生审批，在主会话处理，不授予长期权限。
- Devin 对当前 DSH 连接发出不存在的工具名时，直接拒绝并记录诊断，避免无效调用卡在人工审批。不会修补或执行错误请求；Agent 可重新发出正确调用。

### English

- Targets DSH `0.1.7-alpha.2`; upgrade the host and plugin together. Read/Diff use the updated native code cards and bilingual toolbar labels.
- Member controls appear as teammates are created. Failed roster and recovery reads can be retried. Member names open the native sidebar while preserving the main conversation.
- Session controls explain why settings are read-only during execution. Pending member settings wrap without clipping and stay aligned; batch mode results identify each member's outcome.
- Ordinary approvals show operation facts, with native localized states and buttons. Redacted bridge permission checks and versioned diagnostic copying improve troubleshooting without broadening automatic approval.

- Fixes cancelled Codex member approvals for verified DSH tools. Scope-only forms offering once can use the member’s native approval, handled from the lead without granting persistent permission.
- Rejects and diagnoses invalid tool names belonging to the current Devin DSH connection instead of blocking on user approval. Malformed requests are never repaired or executed; the Agent can issue a corrected call.

## 0.1.7-alpha.1.1

### 中文

- 修复已有 Devin MCP 入口命令正确、但缺失或错误配置 `ELECTRON_RUN_AS_NODE` 时，桌面端无法正常启动工具桥的问题。每次连接通过 Devin 原生命令刷新同一个 DSH 入口，不增加会话条目，也不覆盖其他 MCP 服务。

### English

- Repairs existing Devin MCP entries with a matching command but missing or incorrect `ELECTRON_RUN_AS_NODE`, which could prevent the desktop tool bridge from starting. Each connection refreshes the same DSH entry through Devin's native CLI, preserving other MCP servers without adding per-session entries.

## 0.1.7-alpha.1.0

### 中文

- 升级到 DSH `0.1.7-alpha.1`；宿主与插件需要同时升级。
- Agent 配置使用原生插件设置表单，自动导入旧配置且保留当前配置中的 Agent 列表。
- ACP 主会话流使用原生过程分组和紧凑、详细、展开模式，沿用宿主的工具分类、思考展示、折叠及间距。
- 外部子会话记录进入原生子会话目录；恢复旧记录时使用宿主的 V3 → V4 迁移。
- 对齐新版 Teams 成员状态、后台任务所有权及菜单接口。
- 修复成员管理弹层缺少原生背景模糊导致的内容穿透；识别 Devin 的完整 MCP 工具标签，让合法团队协调请求自动处理，Bash 审批展示完整命令。
- 修复会话选项提示在成员面板中偏移并产生横向滚动条的问题。

### English

- Targets DSH `0.1.7-alpha.1`; upgrade the host and plugin together.
- Uses native plugin configuration forms, importing legacy Agent settings while preserving an Agent list already configured in the current profile.
- Uses native process grouping and compact, detailed, and expanded transcript modes, including the host’s tool classification, reasoning display, disclosure controls, and spacing.
- Publishes external subagent records to the native child catalog and uses the host’s V3 → V4 migration when restoring old records.
- Adapts to updated Teams member states, background-job ownership, and menu APIs.
- Fixes text showing through the member-management popup by applying native backdrop styling. Recognizes Devin's exact MCP tool labels for team coordination and shows full commands in Bash approvals.
- Fixes misplaced session-option tooltips and the horizontal scrolling they caused inside member panels.

## 0.1.6-alpha.2.0

### 中文

- 升级到 DSH `0.1.6-alpha.2`，移除 alpha.1 兼容层；升级插件时必须同时匹配宿主版本。
- 当前会话可见的 DSH 工具自动提供给 Agent，包括宿主提供的 `present`；不再手动维护 `hostTools` 列表。
- 主会话流复用原生工具与 Bash 展示、思考摘要和工具调用分组；审批卡与会话选项菜单统一使用原生组件。
- 点击团队成员和子会话默认在侧栏打开；团队管理支持中断所有 teammate，并统一模型和模式选择器。

### English

- Targets DSH `0.1.6-alpha.2` and removes alpha.1 compatibility. Upgrade the host to the matching version.
- Automatically exposes visible DSH tools to the Agent, including `present` when available. The manual `hostTools` list is retired.
- Reuses native tool/Bash rendering, thought summaries, and tool-call grouping in the transcript, with native approval and session-menu components.
- Opens teammates and subagent records in the sidebar. Team management can interrupt all teammates and shares model/mode selectors with the main session.

## 0.1.6-alpha.1.6

### 中文

- 修复审批选项身份的保留与传递，避免显示文案影响实际批准或拒绝结果。
- 创建新文件时增加并发保护，避免覆盖在写入过程中由其他操作创建的文件。

### English

- Preserves approval option identities so display text cannot change the actual approval or rejection result.
- Protects new-file creation against concurrent writes, avoiding overwriting a file created by another operation.

## 0.1.6-alpha.1.5

### 中文

- 「添加 Agent」改为使用随插件提供的官方 ACP Registry 快照，分组显示已验证适配与未验证目录条目，并提供安装指引。
- 目录中的版本只作参考；更新目录不再因旧版本参考字段而中断已有会话。不会覆盖用户已配置的命令和环境变量。
- 修复普通 Windows 用户下 Devin 团队工具配置的文件链接处理，并调整目录菜单高度与分组。

### English

- The Add Agent menu uses a bundled official ACP Registry snapshot, separates verified adapters from unverified entries, and supplies installation guidance.
- Catalog versions are reference information. Retired version-reference fields no longer interrupt existing sessions after catalog upgrades; saved commands and environment variables remain intact.
- Improves Devin team-tool configuration links for ordinary Windows users and refines catalog grouping and menu height.

## 0.1.6-alpha.1.4

### 中文

- 支持向当前执行插话：优先使用 Agent 声明的安全注入能力，否则取消并在同一 Agent 会话续发；取消超时不盲目重发。
- 增强工具活动、文件差异和宿主工具返回内容的展示，保留原生工具链的展示信息。

### English

- Adds steering during execution, preferring an Agent's declared safe injection capability and otherwise cancelling before continuing in the same Agent session. A cancellation timeout does not trigger a blind resend.
- Improves tool activity, file-diff, and host-tool result presentation while retaining presentation data from the native tool chain.

## 0.1.6-alpha.1.3

### 中文

- 修复 ACP 文本、思考和工具活动在主会话中的交错顺序与历史回放。
- 调整团队成员卡片布局，改善模式与成员信息的显示。

### English

- Preserves the order of interleaved ACP text, thoughts, and tool activity in the main transcript and history replay.
- Refines team member cards to improve mode and member information display.

## 0.1.6-alpha.1.2

### 中文

- 修复历史会话中已中断回答的展示，不再依赖缺失的前置活动节点。
- 恢复团队管理时可通过原生会话控制器激活休眠的主会话，无需发送新提示或启动 ACP 执行。

### English

- Fixes interrupted-answer rendering when the preceding activity context is missing from loaded history.
- Restores team management through native activation of a dormant lead session, without submitting a prompt or starting ACP execution.

## 0.1.6-alpha.1.1

### 中文

- 适配 DSH `0.1.6-alpha.1`，更新会话状态与消息投影接口。
- 团队管理增加成员模型选择与状态持久化，保留主会话和成员各自的模型选择。

### English

- Adapts session state and transcript projection to DSH `0.1.6-alpha.1`.
- Adds team member model selection and persisted state, keeping lead and member model choices independent.

## 0.1.5-rc.2.5

### 中文

- 修复 ACP 流式消息分段，避免工具调用前后的文本片段被错误合并或顺序错乱。

### English

- Preserves ACP stream segments so text around tool calls is not incorrectly combined or reordered.

## 0.1.5-rc.2.4

### 中文

- 增加团队管理面板，支持查看成员状态、逐个或批量调整 Agent 模式。
- 改善团队成员审批的批量处理与会话恢复，保存模式选择以供后续运行使用。

### English

- Adds a team management panel with member status and individual or bulk Agent mode changes.
- Improves bulk handling of teammate approvals and session recovery, persisting mode choices for subsequent runs.

## 0.1.5-rc.2.3

### 中文

- 会话选项改为持续订阅更新，避免迟到的请求响应覆盖较新的模式或模型状态；运行期间禁止不适用的设置修改。
- 修复启动配置比较，并以流式哈希检查文件变更，降低大文件写入前的内存占用。
- 包含未成功发布的 `0.1.5-rc.2.2` 的修复，并修正文档兼容范围检查。`0.1.5-rc.2.2` 只有 Git 标签，没有 npm 发行。

### English

- Streams session-option updates and prevents late responses from overwriting newer model or mode state; unavailable changes are disabled during execution.
- Corrects launch-configuration comparisons and streams file hashing to reduce memory use before writing large files.
- Includes the fixes from the failed `0.1.5-rc.2.2` publication and repairs documentation compatibility checks. `0.1.5-rc.2.2` has a Git tag but no npm release.

## 0.1.5-rc.2.1

### 中文

- 适配 DSH `0.1.5-rc.2`，通过 MCP 桥接 Agent Teams 工具，包括 Devin 的团队工具配置。
- 在主会话显示成员审批请求，并对齐原生团队审批行为。

### English

- Targets DSH `0.1.5-rc.2` and bridges Agent Teams tools over MCP, including Devin team-tool configuration.
- Shows teammate approval requests in the lead conversation and aligns their handling with native team approvals.

## 0.1.5-rc.1

### 中文

- 适配 DSH `0.1.5-rc.1`，同步原生活动展示样式与精确发布依赖。

### English

- Adapts to DSH `0.1.5-rc.1`, updating native activity styling and exact release dependencies.

## 0.1.5-alpha.2

### 中文

- 适配 DSH `0.1.5-alpha.2`；设置和诊断面板复用更多原生控件，减少自定义样式。

### English

- Targets DSH `0.1.5-alpha.2` and reuses more native settings and diagnostic controls, reducing custom styling.

## 0.1.5-alpha.1

### 中文

- 适配 DSH `0.1.5-alpha.1`，同步系统提示与子代理投影接口。
- 调整 ACP 活动与回放展示，使其匹配新版宿主的数据结构。

### English

- Adapts system-prompt and subagent-projection interfaces to DSH `0.1.5-alpha.1`.
- Updates ACP activity and replay presentation for the new host data structures.

## 0.1.3-alpha.2

### 中文

- 将审计入口整理为「ACP 诊断」，区分异常、操作与技术记录，展示已记录的原因及恢复状态。
- 终端操作接入原生后台任务状态，改进停止和退出状态的可观察性。

### English

- Reorganizes the audit view as ACP Diagnostics, separating issues, operations, and technical records with recorded causes and recovery state.
- Connects terminal operations to native job status, improving visibility into stop requests and process exits.

## 0.1.3-alpha.1

### 中文

- 适配 DSH `0.1.3-alpha.2`。注意插件版本与宿主版本不完全同名，应按兼容声明选择宿主。
- 复用原生超时与会话资源释放机制，修复跨平台延迟启动错误的保留，并更新原生 UI 接口。

### English

- Targets DSH `0.1.3-alpha.2`. The plugin and host version names differ; select the host from the compatibility declaration.
- Reuses native deadlines and session disposal, preserves delayed launch errors across platforms, and updates native UI integration.

## 0.1.2-rc.1.1

### 中文

- 使用 DSH `0.1.2-rc.1` 构建与验证，同步远程接口；保留已声明的 DSH `>=0.1.2-alpha.4 <0.1.3` 兼容范围。

### English

- Builds and validates against DSH `0.1.2-rc.1`, updating the remote interface while retaining the declared `>=0.1.2-alpha.4 <0.1.3` host range.

## 0.1.2-alpha.5

### 中文

- 将宿主兼容声明调整为 DSH `>=0.1.2-alpha.4 <0.1.3`，使用精确的 alpha.5 依赖构建，并同步 RPC 错误处理。

### English

- Declares DSH `>=0.1.2-alpha.4 <0.1.3` compatibility, builds with exact alpha.5 dependencies, and updates RPC error handling.

## 0.1.2-alpha.4

### 中文

- 精确适配 DSH `0.1.2-alpha.4`，更新远程调用、会话执行和子代理投影接口，并调整活动与设置布局。

### English

- Targets DSH `0.1.2-alpha.4`, updating remote calls, session execution, and subagent projection alongside activity and settings layouts.

## 0.1.2-alpha.3

### 中文

- Agent 会话菜单中的上下文用量改用 `k` / `m` 缩写，保留小于 1k 的非零用量，避免大数字挤占空间。

### English

- Formats context usage in the Agent session menu with `k` / `m` units while preserving nonzero values below 1k, reducing space taken by large counts.
