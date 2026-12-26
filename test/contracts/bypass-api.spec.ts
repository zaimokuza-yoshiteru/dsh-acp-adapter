// bypass-api.spec.ts — 「插件旁路 API」的可执行回归门。
//
// 浏览器业务 API 只经 Typert。Host 仅在用户主动查询时向 Devin 官方固定 HTTPS 地址读取套餐额度。
// 其 loopback、Origin、随机能力地址、工具白名单和生命周期由 team-bridge.spec.ts 验证。
// 官方 agy 钩子另用进程私有 Unix socket，不绑定 TCP 地址。
// 全部浏览器宿主交互只经 typert
// typed Remote（strict descriptor 预生成，gateway 经 /api 信任围栏派发，承担
// loopback/same-origin/CSRF 防线）； webServer 旁路路由已删除。本套件把
// 这条结构性事实钉成可执行断言，任何旁路面回归都会在此变红：
//
//   1. 仅 Teams MCP 可创建回环监听；其他模块无 HTTP 旁路，
//      浏览器业务仍不使用 fetch / XMLHttpRequest（剥注释后扫描）；
//   2. Remote 调用面钉版：src/remote/service.ts 的 @Remote 装饰器只暴露当前
//      additive health/backend/audit/activity/recovery/session-control surface——
//      「写接口集合」即此清单，与 test/integration/host/health.spec.ts 的 typert 生成物钉版
//      双侧对齐，新增/改名/删除必须两侧同步；
//   3. wire 类型收窄钉版：src/contract/remote.ts（零 import 叶子，strict codec
//      生成输入）的字段词表不含 `_meta` 与任何 credential 形态键
//      （token/secret/password/credential/apiKey/authorization/env…），且无
//      `unknown` 字段——SDK 的 `_meta?: Record<string, unknown>` 永不过线
//      （数据最小化 + strict boundary 前提，见 contract/remote.ts 模块头）。
//
// 先例：test/contracts/architecture.spec.ts 的 fs 直读 + vitest expect 守卫风格。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const SRC_DIR = path.resolve(TEST_DIR, '..', '..', 'src')

function walkTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTsFiles(p))
    else if (entry.name.endsWith('.ts')) out.push(p)
  }
  return out.sort()
}

/** 剥注释后的源码（块注释 + 行注释；键名/词表扫描在剥净文本上进行，注释提及不误伤）。 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

/** 旁路面原语词表（任一命中即 回归）。 */
const HTTP_SURFACE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['createServer', /\bcreateServer\b/],
  ['.listen(', /\.listen\s*\(/],
  ['fetch(', /\bfetch\s*\(/],
  ['undici import', /(?:from\s+|import\(\s*)['"]undici(?:\/[^'"]*)?['"]/],
  ['XMLHttpRequest', /\bXMLHttpRequest\b/],
  ['node:http(s)/node:net import', /from\s+['"]node:(?:https?|net)['"]/],
]

/** 钉版的完整 Remote invocation 集合。 */
const PINNED_REMOTE_METHODS: readonly string[] = [
  'accountUsage',
  'activityCurrentPage',
  'activityCurrentWindows',
  'activityDetail',
  'activityFollow',
  'activityPage',
  'activitySnapshot',
  'agentSessionFollow',
  'agentSessionSnapshot',
  'approvalChildren',
  'auditTimeline',
  'recentApprovalReviews',
  'backendOf',
  'boundSessions',
  'clearAgentPreselection',
  'createdAgentSessions',
  'handoff',
  'health',
  'ownedProviderRoutes',
  'projectedSubagentIds',
  'rebindRecoveryBlank',
  'recoveryFollow',
  'recoverySnapshot',
  'registerNativeFork',
  'renameAgent',
  'nativeForkScope',
  'nativeForkUnsupported',
  'restoreHandoffSource',
  'retryOriginal',
  'confirmUnsentModel',
  'retryModelSwitchInput',
  'scheduleStorageCompaction',
  'selectBlankSessionModel',
  'setAgentSessionOption',
  'setTeamInteraction',
  'setTeamMemberMode',
  'setTeamMemberModel',
  'storageUsage',
  'teamInteraction',
  'teamMemberModels',
  'teamMembers',
]

describe(' 旁路 API 消除门', () => {
  it('limits transport primitives to the MCP bridge, the private agy callbacks the local OpenCode generation client and the fixed Devin account client', () => {
    const violations: string[] = []
    for (const abs of walkTsFiles(SRC_DIR)) {
      const rel = path.relative(SRC_DIR, abs).split(path.sep).join('/')
      const text = stripComments(fs.readFileSync(abs, 'utf8'))
      for (const [label, pattern] of HTTP_SURFACE_PATTERNS) {
        if (pattern.test(text)) violations.push(`${rel}: ${label}`)
      }
    }
    expect(violations, `旁路 API 回归：\n  ${violations.join('\n  ')}`).toEqual([
      'host/approval-review/opencode/review-api.ts: node:http(s)/node:net import',
      'host/tools/bridge.ts: createServer',
      'host/tools/bridge.ts: .listen(',
      'host/tools/bridge.ts: node:http(s)/node:net import',
      'remote/account/antigravity.ts: createServer',
      'remote/account/antigravity.ts: .listen(',
      'remote/account/antigravity.ts: node:http(s)/node:net import',
      'remote/account/devin.ts: fetch(',
      'remote/account/devin.ts: undici import',
      'runtime/process/agy-hook-client.ts: node:http(s)/node:net import',
      'runtime/process/agy-hook-workspace.ts: createServer',
      'runtime/process/agy-hook-workspace.ts: .listen(',
      'runtime/process/agy-hook-workspace.ts: node:http(s)/node:net import',
    ])
  })

  it('binds the agy hook only to its private socket path', () => {
    const source = stripComments(fs.readFileSync(path.join(SRC_DIR, 'runtime/process/agy-hook-workspace.ts'), 'utf8'))
    expect(source.match(/\.listen\s*\(\s*[^,)]*/g)).toEqual(['.listen(socketPath'])
    expect(source).toContain("const socketPath = join(root, 'policy.sock')")
  })

  it('Remote 调用面钉版：@Remote 装饰器只暴露当前公开面（无旁路增删）', () => {
    const filename = path.join(SRC_DIR, 'remote', 'service.ts')
    const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true)
    const methods: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isMethodDeclaration(node)) {
        for (const decorator of ts.getDecorators(node) ?? []) {
          const call = ts.isCallExpression(decorator.expression) ? decorator.expression : undefined
          const identifier = call?.expression ?? decorator.expression
          if (!ts.isIdentifier(identifier) || identifier.text !== 'Remote') continue
          const option = call?.arguments[0]
          const name =
            option && ts.isObjectLiteralExpression(option)
              ? option.properties.find(
                  (property) => ts.isPropertyAssignment(property) && property.name.getText(source) === 'name',
                )
              : undefined
          const alias = name && ts.isPropertyAssignment(name) ? name.initializer : option
          methods.push(alias && ts.isStringLiteral(alias) ? alias.text : node.name.getText(source))
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(methods.sort()).toEqual([...PINNED_REMOTE_METHODS].sort())
  })

  it('wire 类型收窄钉版：contract 无 _meta/credential 形态字段、无 unknown 字段', () => {
    const text = stripComments(fs.readFileSync(path.join(SRC_DIR, 'contract', 'remote.ts'), 'utf8'))
    // 字段声明形态的词表（`key?:` / `key:`）；authMethods 等合法键不被 \b 词边界误伤
    const forbiddenKey =
      /\b(?:_meta|token|accessToken|refreshToken|apiKey|secret|password|credential|credentials|authorization|env)\s*\??\s*:/
    const hits = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => forbiddenKey.test(line))
    expect(hits, `contract/remote.ts 出现 credential 形态字段：\n  ${hits.join('\n  ')}`).toEqual([])
    // `unknown` 被 strict boundary 拒绝（生成前提）：wire 类型里不得出现
    expect(/:\s*unknown\b/.test(text), 'contract/remote.ts 出现 unknown 字段类型').toBe(false)
  })
})
