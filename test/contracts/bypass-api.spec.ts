// 浏览器通过 Typert Remote 调用宿主。单独核查网络入口、公开方法和远程数据字段。
// 传输清单只检查入口位置，连接的身份、权限和生命周期由相应的运行时测试覆盖。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const SRC_DIR = path.resolve(TEST_DIR, '..', '..', 'src')

/** 剥注释后的源码（块注释 + 行注释；键名/词表扫描在剥净文本上进行，注释提及不误伤）。 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

/** 需要核对调用位置的网络接口。 */
const HTTP_SURFACE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['createServer', /\bcreateServer\b/],
  ['.listen(', /\.listen\s*\(/],
  ['fetch(', /\bfetch\s*\(/],
  ['undici import', /(?:from\s+|import\(\s*)['"]undici(?:\/[^'"]*)?['"]/],
  ['XMLHttpRequest', /\bXMLHttpRequest\b/],
  ['node:http(s)/node:net import', /from\s+['"]node:(?:https?|net)['"]/],
]

/** 公开的远程方法。 */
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
  'prepareNativeFork',
  'restoreHandoffSource',
  'retryOriginal',
  'confirmUnsentModel',
  'retryModelSwitchInput',
  'scanLocalAgents',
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

describe('网络和远程调用边界', () => {
  it('仅允许已登记的工具桥、审批和账户模块使用网络接口', () => {
    const violations: string[] = []
    for (const file of fs.readdirSync(SRC_DIR, { recursive: true, encoding: 'utf8' }).sort()) {
      if (!file.endsWith('.ts')) continue
      const abs = path.join(SRC_DIR, file)
      const rel = file.split(path.sep).join('/')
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

  it('@Remote 装饰器只暴露登记的公开方法', () => {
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

  it('远程数据契约不包含 _meta、凭据或 unknown 字段', () => {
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
