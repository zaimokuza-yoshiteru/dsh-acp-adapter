// architecture.spec.ts — 分层重构的依赖方向守卫：把「层」与「允许的跨层边」
// 钉成可执行断言，任何新增违规 import 都会在此变红。
//
// 层划分（src/ 下，按路径前缀归类）：
//   runtime          src/runtime/**            —— 进程/超时/stderr 等无协议语义的运行时件
//   protocol         src/protocol/**           —— ACP 协议半（连接、翻译、命令；可依赖 runtime）
//   domainPolicy     src/domain/policy/**      —— 审批桥、审计载荷、原生访问启动策略
// domainObservability src/domain/observability/** —— 结构化日志包装与内存指标
//                                             registry、共享脱敏 facade
//   domainSession    src/domain/session/**     —— ACP 会话投影与 agent 配置 datum
//   persistence      src/persistence/**        —— sidecar 旁路存储
// contract src/contract/** —— dshAcp Remote 的收窄 wire 类型（
//                                             host/client 两半共享的类型真源，零 import 叶子）
//   remote           src/remote/**             —— dshAcp additive health/audit/activity/recovery service
//   hostApprovalReview src/host/approval-review/** —— isolated review backends and their profile lifetime
//   hostComposition  src/host/composition/**   —— 注册表组合、llm-stub、入口壳
//   hostEntry        src/index.ts              —— 包入口（只允许 re-export hostComposition）
//   clientData       src/client/data/**        —— 面板/选择器逻辑（仅可下行 import contract；
//                                             公共 DSH 数据依赖按下方清单检查）
//   clientUi         src/client/ui/**          —— UI 组件与样式（可 import react + 岛的文案类型）
//   clientEntry      src/client/index.ts       —— client 入口
//
// 允许的跨层边（白名单；同层 import 恒允许）：
//   protocol        → runtime
//   domainPolicy    → protocol, runtime, domainObservability, contract
//   domainObservability → （零 import 叶子；仅 redaction.ts 有精确 contract facade 边）
//   persistence     → domainPolicy          ← 唯一 sideways 边：sidecar 落盘条目携带
//                                             events.ts 的审计 payload 类型（sidecar 持久化规则），
//                                             persistence 没有自己的协议依赖
//   contract        → （零 import 叶子：wire 类型与无依赖共享纯函数真源，host 的 remote
//                       与 client 两半共同下行消费；不进 HOST_LAYERS——它是共享层而非 host 私有）
//   domainSession   → domainPolicy, domainObservability, protocol, runtime, persistence
//   remote          → contract, protocol, runtime, domainSession, domainPolicy,
// domainObservability（起可达 domainPolicy：health 行消费
//                     capability-matrix 零 import 纯函数）
//   hostComposition → domainSession, domainPolicy, domainObservability, protocol,
//                     runtime, persistence, remote, contract
//   hostEntry       → hostComposition
//   clientData      → contract
//   clientUi        → clientData, clientEntry, contract
//   clientEntry     → contract, clientData, clientUi
//
// 推导出的显式禁令（白名单的必然后果，单列以便报错信息可读）：
//   - runtime / protocol / domain* / persistence / contract / remote 不得 import host/*
//   - protocol 及以下各层不得 import domain/host/remote（依赖只向下流）
//   - client/* 的相对 import 只允许逃向 src/contract/（共享 wire 类型）；react 只允许出现在
//     clientUi
//   - clientData 只许同层 + contract 和清单中的 DSH 公共数据依赖
//     仅 Remote 解码入口使用 dsh-util-values 校验隔离窗口的普通对象
//
// 实现：fs 直读 src/**/*.ts，正则抽静态 import/export-from 与动态 import 的
// specifier，相对 specifier 解析回 src 相对路径定层后对照白名单。先例：
// test/host-scope.spec.ts 的守卫风格（fs 读 + vitest expect）。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const SRC_DIR = path.resolve(TEST_DIR, '..', '..', 'src')

// ---------- 层归类 ----------

type Layer =
  | 'agentCompatibility'
  | 'runtime'
  | 'protocol'
  | 'domainPolicy'
  | 'domainObservability'
  | 'domainSession'
  | 'persistence'
  | 'contract'
  | 'remote'
  | 'hostComposition'
  | 'hostApprovalReview'
  | 'hostEntry'
  | 'clientData'
  | 'clientUi'
  | 'clientEntry'

/** src 相对路径 → 层；返回 undefined 表示路径不在任何已知层（归类本身也被钉死）。 */
function layerOf(srcRel: string): Layer | undefined {
  if (srcRel.startsWith('agents/')) return 'agentCompatibility'
  if (srcRel === 'index.ts') return 'hostEntry'
  if (srcRel.startsWith('runtime/')) return 'runtime'
  if (srcRel.startsWith('protocol/')) return 'protocol'
  if (srcRel.startsWith('domain/policy/')) return 'domainPolicy'
  if (srcRel.startsWith('domain/observability/')) return 'domainObservability'
  if (srcRel.startsWith('domain/session/')) return 'domainSession'
  if (srcRel.startsWith('domain/subagent/')) return 'domainSession'
  if (srcRel.startsWith('persistence/')) return 'persistence'
  if (srcRel.startsWith('contract/')) return 'contract'
  if (srcRel.startsWith('remote/')) return 'remote'
  if (srcRel.startsWith('host/approval-review/')) return 'hostApprovalReview'
  if (srcRel.startsWith('host/composition/')) return 'hostComposition'
  if (srcRel.startsWith('host/handoff/')) return 'hostComposition'
  if (srcRel.startsWith('host/subagent/')) return 'hostComposition'
  if (srcRel.startsWith('host/teams/')) return 'hostComposition'
  if (srcRel.startsWith('host/tools/')) return 'hostComposition'
  if (srcRel === 'client/index.ts' || srcRel.startsWith('client/react.')) return 'clientEntry'
  if (srcRel.startsWith('client/coordinator/')) return 'clientEntry'
  if (srcRel.startsWith('client/data/')) return 'clientData'
  if (srcRel.startsWith('client/ui/')) return 'clientUi'
  return undefined
}

const HOST_LAYERS: readonly Layer[] = [
  'agentCompatibility',
  'runtime',
  'protocol',
  'domainPolicy',
  'domainObservability',
  'domainSession',
  'persistence',
  'remote',
  'hostComposition',
  'hostApprovalReview',
  'hostEntry',
]

/** 跨层白名单：key 层可 import 的异层集合（同层恒允许，不入表）。 */
const ALLOWED_CROSS_LAYER: Readonly<Record<Layer, readonly Layer[]>> = {
  agentCompatibility: ['contract'],
  // Native client capabilities expose ACP handlers and durable audit payloads.
  runtime: ['protocol', 'domainPolicy', 'domainObservability'],
  protocol: ['runtime', 'agentCompatibility'],
  // Pure presentation parsing is shared with the client in the dependency-free contract layer.
  domainPolicy: ['protocol', 'runtime', 'domainObservability', 'contract'],
  // observability is a zero-import leaf except for its exact compatibility facade edge below.
  domainObservability: [],
  // sidecar 的落盘条目携带 events.ts 审计 payload 类型——persistence 唯一的 sideways 边。
  persistence: ['domainPolicy', 'domainObservability'],
  // contract 是零 import 叶子：收窄 wire 类型与共享纯函数真源，host 的 remote 与
  // client 两半共同下行消费（共享层，不进 HOST_LAYERS）。
  contract: [],
  domainSession: [
    'agentCompatibility',
    'domainPolicy',
    'domainObservability',
    'protocol',
    'runtime',
    'persistence',
    'contract',
  ],
  remote: ['contract', 'protocol', 'runtime', 'domainSession', 'domainPolicy', 'domainObservability'],
  hostApprovalReview: ['contract', 'protocol', 'runtime', 'domainSession', 'domainPolicy'],
  hostComposition: [
    'hostApprovalReview',
    'agentCompatibility',
    'domainSession',
    'domainPolicy',
    'domainObservability',
    'protocol',
    'runtime',
    'persistence',
    'remote',
    'contract',
  ],
  hostEntry: ['hostComposition'],
  clientData: ['contract'],
  // UI may consume dependency-free classification helpers from the shared
  // contract layer; this does not grant it access to host/domain state.
  clientUi: ['clientData', 'clientEntry', 'contract'],
  clientEntry: ['contract', 'clientData', 'clientUi'],
}

// ---------- import specifier 抽取 ----------

/**
 * 有意逃出 src/ 的相对 import 白名单（钉死精确的 fromFile → specifier 对）。
 * client 入口 value-import 生成的 remote contribution（strict zod codec +
 * TypertRemoteNamespaceMap merge；tsdown 把它内联进 lib/client.js，tsc 经 sibling
 * lib/typert.remote-client.d.ts 拿类型）——src 树外唯一被允许的边。
 */
const ALLOWED_SRC_ESCAPES: Readonly<Record<string, readonly string[]>> = {
  'client/index.ts': ['../../lib/typert.remote-client.js'],
  // Only the client-side identity component embeds fixed, offline Agent artwork.
  'client/ui/AgentIcon.ts': ['../../../assets/agent-icons/icons.json'],
  // catalog 数据内嵌边：纯数据 JSON（CI 快照，无 host 代码依赖），只许 client
  // 数据模块引用——见 src/client/data/catalog.ts 头注释。
  'client/data/catalog.ts': ['../../../assets/registry/registry.json', '../../../assets/registry/executables.json'],
  // host 半的版本参考边：同一份快照 sidecar（纯数据），domain 零依赖叶子内嵌
  // ——见 src/domain/session/registry-versions.ts 头注释。
  'domain/session/registry-versions.ts': ['../../../assets/registry/executables.json'],
}

/** Exact shared pure-leaf edges; do not widen layer-level import permissions. */
const ALLOWED_CROSS_FILE_EDGES = new Set([
  // The replay record and the protocol share one Agent-issued historical position.
  'protocol/v1/connection.ts->contract/fork-point.ts',
  'runtime/session/fork-point.ts->contract/fork-point.ts',
  'runtime/session/session-runtime.ts->contract/fork-point.ts',
  'runtime/session/fork-point.ts->agents/codex.ts',
  // Replay proofs and persisted identities use the same canonical JSON encoding.
  'runtime/session/codex-fork-replay.ts->contract/json-values.ts',
  'persistence/sidecar-values.ts->contract/json-values.ts',
  // Only protocol facts cross these boundaries; approval ownership stays with the common runtime.
  'runtime/session/session-runtime.ts->agents/opencode.ts',
  'runtime/session/prompt-permission.ts->agents/opencode.ts',
  // Decode the peer’s own correlated MCP request or elicitation; the runtime still owns the prompt and lease.
  'runtime/session/session-runtime.ts->agents/codex.ts',
  'runtime/session/prompt-permission.ts->agents/devin.ts',
  'runtime/session/prompt-permission.ts->agents/review-claude.ts',
  // Type-only evidence passed to the Host’s tool directory for initial inspection and revalidation.
  'runtime/session/mcp-lease.ts->agents/mcp-tool.ts',
  'domain/policy/permissions.ts->agents/antigravity.ts',
  'protocol/v1/errors.ts->contract/redaction.ts',
  // The ledger and its durable decoder share the recorded shape; projected row identities
  // also use one unambiguous anchor across recovery, lookup, and SQLite migration.
  'runtime/session/dispatch-ledger.ts->contract/dispatch.ts',
  'persistence/sidecar.ts->contract/dispatch.ts',
  // The persisted completion receipt and the plugin panel share a single storage outcome type.
  'persistence/storage-preference.ts->contract/storage.ts',
  'persistence/sidecar-schema.ts->contract/external-subagent.ts',
  'persistence/activity-journal.ts->contract/external-subagent.ts',
  // Both the legacy SQLite decoder and live chat receipts apply the same display-evidence redaction.
  'persistence/review-history-reader.ts->contract/review-operation-detail.ts',
  'runtime/session/review-reply-activity.ts->contract/review-operation-detail.ts',
  // The SQLite reader requests one extra row beyond the shared review page size to determine the next cursor.
  'persistence/review-history-reader.ts->contract/review-history.ts',
  'domain/observability/redaction.ts->contract/redaction.ts',
  'runtime/session/session-runtime.ts->contract/live-diagnostic-trace.ts',
  'runtime/session/prompt-lifecycle.ts->contract/live-diagnostic-trace.ts',
  // The MCP lease passes Host-owned non-execution evidence through the runtime.
  // This is a type-only shared leaf, not a runtime dependency on Host policy/UI.
  'runtime/session/mcp-lease.ts->contract/tool-control-outcome.ts',
  // Shared config classification and opaque identifier limit; this dependency-free
  // contract leaf keeps live, persisted, remote, and runtime validation consistent.
  'persistence/options-snapshot.ts->contract/config-options.ts',
  'persistence/sidecar.ts->contract/config-options.ts',
  'protocol/v1/config-options.ts->contract/config-options.ts',
  'runtime/session/session-runtime.ts->contract/config-options.ts',
  // Model route framing shared with the client; the same dependency-free leaf
  // keeps the protocol's model classification and the persisted route bound consistent.
  'persistence/sidecar.ts->contract/model-selection.ts',
  'protocol/v1/config-options.ts->contract/model-selection.ts',
])

const IMPORT_FROM_RE = /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/g
const DYNAMIC_IMPORT_RE = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const SIDE_EFFECT_IMPORT_RE = /^\s*import\s+['"]([^'"]+)['"]/gm

function specifiersOf(fileText: string): string[] {
  const out: string[] = []
  for (const m of fileText.matchAll(IMPORT_FROM_RE)) out.push(m[1]!)
  for (const m of fileText.matchAll(DYNAMIC_IMPORT_RE)) out.push(m[1]!)
  for (const m of fileText.matchAll(SIDE_EFFECT_IMPORT_RE)) out.push(m[1]!)
  return out
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTsFiles(p))
    else if (entry.name.endsWith('.ts')) out.push(p)
  }
  return out.sort()
}

// ---------- 依赖图 ----------

type ImportEdge = {
  /** src 相对路径（posix 分隔符）。 */
  fromFile: string
  toFile: string
  fromLayer: Layer
  toLayer: Layer
}

type NonRelativeImport = { fromFile: string; specifier: string }

function buildGraph(): { edges: ImportEdge[]; nonRelative: NonRelativeImport[] } {
  const edges: ImportEdge[] = []
  const nonRelative: NonRelativeImport[] = []
  for (const abs of walkTsFiles(SRC_DIR)) {
    const fromFile = path.relative(SRC_DIR, abs).split(path.sep).join('/')
    const fromLayer = layerOf(fromFile)
    // 归类白名单本身也被钉死：任何落在已知层之外的文件立刻报错。
    expect(fromLayer, `未归类的 src 文件：${fromFile}`).toBeDefined()
    for (const spec of specifiersOf(fs.readFileSync(abs, 'utf8'))) {
      if (!spec.startsWith('.')) {
        nonRelative.push({ fromFile, specifier: spec })
        continue
      }
      const toFile = path
        .relative(SRC_DIR, path.resolve(path.dirname(abs), spec))
        .split(path.sep)
        .join('/')
      // 相对 import 不得逃出 src/（client/* 逃进 host 半、或任何 ../.. 越界都会在这里变红）；
      // 唯一例外是 ALLOWED_SRC_ESCAPES 钉死的生成物边（出 src 的目标不参与层归类）。
      if (toFile.startsWith('..')) {
        expect(
          ALLOWED_SRC_ESCAPES[fromFile]?.includes(spec) === true,
          `${fromFile} 的相对 import 逃出 src/：'${spec}'`,
        ).toBe(true)
        continue
      }
      const toLayer = layerOf(toFile)
      expect(toLayer, `${fromFile} 引用了未归类目标：${toFile}`).toBeDefined()
      edges.push({ fromFile, toFile, fromLayer: fromLayer!, toLayer: toLayer! })
    }
  }
  return { edges, nonRelative }
}

const { edges, nonRelative } = buildGraph()

// ---------- 断言 ----------

describe(' 分层架构守卫', () => {
  it('入口文件存在且各归其位', () => {
    for (const entry of ['index.ts', 'host/composition/index.ts', 'client/index.ts']) {
      expect(fs.existsSync(path.join(SRC_DIR, entry)), `缺失入口：src/${entry}`).toBe(true)
    }
  })

  it('所有跨层 import 都在白名单内', () => {
    const violations = edges
      .filter((e) => e.fromLayer !== e.toLayer)
      .filter(
        (e) =>
          !ALLOWED_CROSS_LAYER[e.fromLayer].includes(e.toLayer) &&
          !ALLOWED_CROSS_FILE_EDGES.has(`${e.fromFile}->${e.toFile}`),
      )
      .map((e) => `${e.fromFile} (${e.fromLayer}) → ${e.toFile} (${e.toLayer})`)
    expect(violations, `违规跨层边：\n  ${violations.join('\n  ')}`).toEqual([])
  })

  it('host 以下各层不得上行 import host/*', () => {
    const violations = edges.filter((e) => e.toLayer.startsWith('host') && !e.fromLayer.startsWith('host'))
    expect(violations.map((e) => `${e.fromFile} → ${e.toFile}`)).toEqual([])
  })

  it('client 半自封闭：client/* 不得 import host 各层', () => {
    const violations = edges.filter((e) => !HOST_LAYERS.includes(e.fromLayer) && HOST_LAYERS.includes(e.toLayer))
    expect(violations.map((e) => `${e.fromFile} → ${e.toFile}`)).toEqual([])
  })

  it('clientData only imports contract and published DSH data contracts', () => {
    const crossLayer = edges.filter(
      (e) => e.fromLayer === 'clientData' && e.toLayer !== 'clientData' && e.toLayer !== 'contract',
    )
    const external = nonRelative
      .filter((i) => layerOf(i.fromFile) === 'clientData')
      .filter(
        (i) =>
          // Reuse DSH's realm-safe JSON prototype check at the RPC boundary only.
          !(i.fromFile === 'client/data/logic.ts' && i.specifier === '@deepseek-ai/dsh-util-values') &&
          ![
            '@deepseek-ai/dsh-client-store',
            '@deepseek-ai/dsh-util-crypto',
            '@deepseek-ai/dsh-api-gateway/client',
            '@deepseek-ai/dsh-typert-protocol',
            '@deepseek-ai/dsh-settings/types',
          ].includes(i.specifier),
      )
      .map((i) => `${i.fromFile} import '${i.specifier}'`)
    expect(crossLayer.map((e) => `${e.fromFile} → ${e.toFile}`)).toEqual([])
    expect(external).toEqual([])
  })

  it('react 只允许出现在 clientUi', () => {
    const violations = nonRelative
      .filter((i) => i.specifier === 'react' || i.specifier.startsWith('react/'))
      .filter((i) => {
        const layer = layerOf(i.fromFile)
        return layer !== 'clientUi'
      })
      .map((i) => `${i.fromFile} import '${i.specifier}'`)
    expect(violations).toEqual([])
  })
})
