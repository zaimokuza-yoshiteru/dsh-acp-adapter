// 层与例外以 layerOf、ALLOWED_CROSS_LAYER 和下方精确文件清单为准。
// 即使放宽了某层的依赖，仍要单独检查 Host 隔离和浏览器可用的依赖。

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
  // 持久化层共享审计条目类型和日志工具。
  persistence: ['domainPolicy', 'domainObservability'],
  // 宿主和客户端共享远程数据类型与纯函数，contract 不依赖其他本地层。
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
 * 仅允许以下文件通过相对路径引入 src/ 以外的模块和资源。
 * tsdown 将生成的 Typert 客户端代码内联到 lib/client.js，tsc 读取同目录下的声明文件。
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
  'runtime/session/antigravity-fork-replay.ts->contract/json-values.ts',
  'runtime/session/antigravity-fork-replay.ts->contract/fork-point.ts',
  'runtime/session/session-runtime.ts->agents/antigravity.ts',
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
  // Wire hints may make display fields opaque. Only the Host verifies a tool's identity.
  'domain/policy/permissions.ts->agents/antigravity.ts',
  'domain/policy/permissions.ts->agents/mcp-tool.ts',
  'runtime/session/antigravity-auth.ts->agents/antigravity.ts',
  'protocol/v1/errors.ts->contract/redaction.ts',
  // Share only the dependency-free provider hints between protocol diagnostics and the native turn summary.
  'protocol/v1/codebuddy-error.ts->contract/turn-failure.ts',
  'protocol/v1/opencode-error.ts->contract/turn-failure.ts',
  'protocol/v1/request-error.ts->contract/turn-failure.ts',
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
  // Keep the stored route bound in sync with model selection.
  'persistence/sidecar.ts->contract/model-selection.ts',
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
  for (const file of fs.readdirSync(SRC_DIR, { recursive: true, encoding: 'utf8' }).sort()) {
    if (!file.endsWith('.ts')) continue
    const abs = path.join(SRC_DIR, file)
    const fromFile = file.split(path.sep).join('/')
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

describe('模块依赖边界', () => {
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
