# ACP Agent 差异与贡献边界

[English](agent-compatibility.en.md)

新接入的 Agent 先使用通用 ACP 路径。本指南供需要添加专有差异的贡献者使用。在设置里手动添加命令与参数，走同一个 ACP 握手、能力探测、会话生命周期、工具审批和活动投影即可。目录元数据只是安装与展示信息；新增目录条目不应自动获得专有行为。

## 新增差异的最小步骤

1. 先用通用路径复现，记录实际 `initialize.agentInfo`、能力广告与造成差异的请求/通知。确认这是标准协议不能表达的行为。
2. 在 `src/agents/<agent>.ts` 添加窄函数或不可变参数。一个文件足够时不建目录；存在独立协议解析器时再用目录组织。新增一个 Agent 不需要复制连接、会话或审批实现，也不要求声明一个空模块。
3. 跨 Agent 共用的发现和连接选项由 `src/agents/compatibility.ts` 组合。工具桥直接读取各 Agent 解析出的工具身份，例如 CodeBuddy 的 `DeferExecuteTool` 目标。是否仍可执行由工具桥结合当前会话和目录判断。
4. 增加正例和身份不匹配的负例，并在真实消费路径加一条回归。模板规则的测试不能代替连接/生命周期测试。

CodeBuddy 的握手名称是 `codebuddy-code`。部分版本省略 `agentInfo`，此时适配器可以识别直接启动的 `codebuddy --acp` 或 `codebuddy-code --acp`。如果配置声明了 `runtime: codebuddy`，也可以识别目录中通过 `npx` 启动的 `@tencent-ai/codebuddy-code`。识别后，适配器会读取各模型的思考档位。

取消后是否重新加载原会话取决于当前握手。企业启动脚本同样可以凭 `codebuddy-code` 握手触发重新加载。匿名连接沿用已配置的 CodeBuddy runtime 或可识别的启动命令；具名的其他 Agent 保留自己的取消行为。可参考[协议回归](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/test/unit/runtime/session-runtime-restore.spec.ts)。

模型、思考档和模式的分类集中在 [config-options.ts](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/src/contract/config-options.ts)，由普通会话、Teams 和模型发现共用。分类时可以归一化，向 Agent 写入时使用它公布的原始 ID。

模型菜单显示 Agent 公布的目录。可选模型超过 4 个时，DSH 提供搜索框，可按名称或 ID 筛选。筛选不会永久隐藏模型。

`src/agents/` 中也有其他可参考的实现。探测参数可参考 Devin 和 Codex，通知扩展可参考 Claude，覆盖可执行文件路径可参考 Antigravity。

## 四种身份不能混用

| 事实                               | 用途                           | 不应推导                 |
| ---------------------------------- | ------------------------------ | ------------------------ |
| profile id / `acp-<id>`            | 用户配置、路由、会话绑定       | CLI 品牌或权限           |
| 显式 runtime                       | 启动前必须确定的已支持兼容行为 | catalog 文案或命令字符串 |
| 握手 Agent identity + capabilities | 当前连接的协议差异与可用操作   | 已登录、持续在线、授权   |
| catalog id                         | 目录展示和创建预设             | 已保存配置的 runtime     |

只有原先已支持的 Devin/Codex/Claude profile id 保留历史 runtime 回退；新 Agent 应显式绑定需要的行为。只涉及标准能力的 Agent 永远保持 generic。身份匹配必须精确，禁止通过命令子串或显示标题赋予权限。

## 会话与审批的共享职责

可选 AI 审批的后端位于 `src/host/approval-review/`。Devin 管理自己的进程池，OpenCode 管理独立文本生成进程。两者复用相同的判断与隔离接口，共享审批流程在审计写入成功后使用原请求提供的单次允许或拒绝选项。

运行时、宿主和持久化模块统一处理进程退出、超时与取消、会话分叉与恢复、待确认的工具结果、工具目录版本、审批对象和数据写入。Agent 模块只返回当前连接的协议差异，由共享模块执行相应操作。

Devin 和 Claude 的委派由领域层解析。移动相关实现时，需一起迁移事件的生产者和消费者，并保留取消、停用、迟到通知和跨会话测试。

## Qwen Code 旧配置

从 `0.3.0-rc.1.1` 起，Qwen Code 可从未验证目录尝试通用 ACP 连接。升级保留配置和历史。专用问答、后台任务、定时通知和 Windows npm 启动器适配已移除。请重新检查连接。若原来的 `.cmd` 不能启动，请改用可执行文件并填写相应参数。

## 已移除的 Kimi 支持

目录不再显示 Kimi。旧 `runtime: kimi` 和无 runtime 的旧 `id: kimi` 仅作为停用标记读取：配置及历史保留，相关路由不注册、不探测、不启动，也不自动降为 generic；设置页说明支持已移除。其他 Agent 的配置继续可用，用户可显式删除旧配置。

官方 Registry 快照原样保留，在目录合成时过滤退休条目。持久化 launch fingerprint 保留原有 `KIMI_CODE_HOME` 序列化槽及顺序，避免改变所有已有 Agent 的身份 hash；它不提供访问权限或启动环境覆盖。历史兼容只读，不放宽 binding 比较，也不迁写用户历史。

## Devin 工具桥与测试版本

CI 使用[固定的 Devin CLI 版本](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/main/scripts/devin-ci-release.ts)检查会话工具桥。运行时按 CLI 实际声明的传输能力，经标准 ACP 会话级 `mcpServers` 传入工具桥。CLI 版本号可用于定位问题。客户端在建立会话前还会核对协商的 ACP 协议版本，目前实现 ACP v1。HTTP 回环地址沿用现有代理排除项，只追加 `127.0.0.1`。

此前安装留下的用户 MCP 配置和启动器不会被自动删除。新版会话直接提供自己的工具桥；通用 stdio 传输仍为不支持 HTTP 的 Agent 保留。Devin 默认由用户审批。本地官方 CLI 可使用插件详情的 [AI 审批](permission-policy.md#ai-审批)。

工具目录较长时，Devin 会将完整内容保存到临时文件，再用自身的读取或搜索工具查看所需定义。这是正常的目录发现流程；DSH 任务操作仍使用当前会话的 MCP 工具，原生权限规则保持不变。
