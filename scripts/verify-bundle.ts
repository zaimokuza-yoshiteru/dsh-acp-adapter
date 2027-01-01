#!/usr/bin/env node
// DSH bundle 与发布声明校验（Node 直跑，使用项目锁定的 TypeScript）。
// 覆盖：① package.json `dsh.client` manifest 形态与 peer/dev 双列纪律
// ② 产物存在性 ③ 产物闭包（__ModuleLoader__ 包装形态 / id == 包名 /
// sourcemap 在场且 sources 非空）④ module requests（产物内 require 全部落在
// platform snapshot ∪ dsh.client.external）⑤ 源码消费审计（ctx.get 服务读取必须有
// 模块级 inject 或显式可选登记）⑥ npm tarball 内容精确性（npm pack --dry-run）
// ⑦ 旧接管面产物禁入（synthetic tool / legacy picker / old compatibility paths）。
// 规范出处：reference/deepseek-harness packages/client/tsdown.client.ts（preset）、
// packages/client/web/src/platform.ts（baseline）、scripts/verify-client-packages.ts（门禁）。
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { coversClientRequest, PLATFORM_EXTERNALS, PLATFORM_PACKAGES } from './dsh-platform-snapshot.ts'
import { assertTarballEntries } from './install-gate.ts'
import { findMissingRuntimeImports, verifyPublicTypes } from './verify-runtime-closure.ts'
import { DSH_COMPAT_RANGE, DSH_SOURCE_VERSION } from './dsh-target.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')
const pkg = JSON.parse(read('package.json')) as Omit<
  typeof import('../package.json'),
  'dependencies' | 'devDependencies' | 'peerDependencies' | 'peerDependenciesMeta'
> & {
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
  peerDependencies: Record<string, string>
  peerDependenciesMeta: Record<string, { optional?: boolean }>
  optionalDependencies?: Record<string, string>
}

/** Checked-in DSH web platform rows (PLATFORM_MODULES + PRELOADED_CLIENT_EXTERNALS). */
const BASELINE_MODULES = PLATFORM_EXTERNALS

/**
 * baseline 行的 npm 包名（inject 是包名边，PLATFORM_MODULES 包由 shell 隐式播种，点名即冗余）。
 * Alpha 的共享 store 是平台模块，由 DSH web shell 直接播种；插件无需把它放进
 * dsh.client.inject，但如果源码需要 value import，应在 bundle 中保持为外部模块。
 */
const BASELINE_PACKAGES = PLATFORM_PACKAGES

// Conversation drafts, navigation, the preset roster and pending-interaction hints are advisory.
// The adapter mounts remote:dshAcp itself. Only its UI fiber may inject that
// key after $mount. A top-level dependency would wait for its own service.
const OPTIONAL_SERVICE_READS = new Set([
  'conversation',
  'pluginNavigation',
  'remote:agentPresets',
  'settingsNavigation',
  'uiSession',
])

const failures: string[] = []
const fail = (msg: string) => failures.push(msg)

// ---------------------------------------------------------------------------
// ① manifest：dsh.client 形态 + 依赖区双列
// ---------------------------------------------------------------------------

if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml' || './legacy-preset' in pkg.exports) {
  fail('package.json: declare only the runtime patch without the retired preset entry')
}
const client = pkg.dsh?.client
if (typeof client !== 'object' || client === null || Array.isArray(client)) {
  fail('package.json: dsh.client must be an object')
} else {
  if (client.platform !== 'web')
    fail(`package.json: dsh.client.platform must be "web"; found ${JSON.stringify(client.platform)}`)
  if ('immediately' in client)
    fail('package.json: dsh.client.immediately 不声明（prefetch 分层是宿主编排，非本包职责）')
  if ('external' in client) checkStringArray('dsh.client.external', client.external)
  checkStringArray('dsh.client.inject', client.inject, { required: true })
}

function checkStringArray(field: string, value: unknown, { required = false } = {}) {
  if (value === undefined) {
    if (required) fail(`package.json: ${field} 缺失（必须完整声明包名依赖边）`)
    return []
  }
  if (!Array.isArray(value) || value.some((item: unknown): item is string => typeof item !== 'string')) {
    fail(`package.json: ${field} must be a string array`)
    return []
  }
  const seen = new Set()
  for (const item of value) {
    if (item === '') fail(`package.json: ${field} contains an empty value`)
    else if (seen.has(item)) fail(`package.json: ${field} lists ${JSON.stringify(item)} twice`)
    seen.add(item)
  }
  return value
}

const inject = Array.isArray(client?.inject)
  ? client.inject.filter((item: unknown): item is string => typeof item === 'string' && item !== '')
  : []
const declaredExternal = Array.isArray(client?.external)
  ? client.external.filter((item: unknown): item is string => typeof item === 'string' && item !== '')
  : []

for (const name of inject) {
  if (BASELINE_PACKAGES.has(name)) {
    fail(
      `package.json: dsh.client.inject 点名 baseline 包 ${JSON.stringify(name)}；baseline 由 shell 隐式提供（如需类型仅 devDependencies）`,
    )
  }
}

const baselineModuleSet = new Set(BASELINE_MODULES)
for (const spec of declaredExternal) {
  if (baselineModuleSet.has(spec)) {
    fail(
      `package.json: dsh.client.external repeats baseline module ${JSON.stringify(spec)}; remove the explicit declaration`,
    )
  }
  if (spec === pkg.name || spec === `${pkg.name}/client`) {
    fail(`package.json: dsh.client.external names its own row ${JSON.stringify(spec)}`)
  }
}

// Host compatibility is separate from exact published development dependencies.
if (pkg.engines?.dsh !== DSH_COMPAT_RANGE) {
  fail(`package.json: engines.dsh must be ${DSH_COMPAT_RANGE}; found ${pkg.engines?.dsh}`)
}
for (const [name, peerRange] of Object.entries(pkg.peerDependencies ?? {})) {
  if (pkg.peerDependenciesMeta?.[name]?.optional !== true) {
    fail(`package.json: peerDependenciesMeta.${name}.optional must be true; host modules must not be auto-installed`)
  }
  if (name.startsWith('@deepseek-ai/dsh-') && peerRange !== DSH_COMPAT_RANGE) {
    fail(`package.json: peerDependencies.${name} is ${peerRange}; expected ${DSH_COMPAT_RANGE}`)
  }
  if (pkg.devDependencies?.[name] !== peerRange) {
    fail(`package.json: devDependencies.${name} must match its exact peer version`)
  }
}
for (const section of ['dependencies', 'optionalDependencies'] as const) {
  for (const name of Object.keys(pkg[section] ?? {})) {
    if (name.startsWith('@deepseek-ai/') || name === 'react')
      fail(`package.json: host module ${name} must not be in ${section}`)
  }
}
for (const [name, version] of Object.entries(pkg.devDependencies ?? {})) {
  if ((name.startsWith('@deepseek-ai/dsh-') || name === '@deepseek-ai/dsh') && version !== DSH_SOURCE_VERSION)
    fail(`package.json: devDependencies.${name} must be ${DSH_SOURCE_VERSION}`)
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    fail(`package.json: devDependencies.${name} must pin an exact tool version; found ${version}`)
  }
}
for (const name of inject) {
  if (pkg.peerDependencies?.[name] === undefined) {
    fail(`package.json: dsh.client.inject ${JSON.stringify(name)} 必须出现在 peerDependencies（受支持宿主范围）`)
  }
}

const clientExport = pkg.exports?.['./client']
if (clientExport?.default !== './lib/client.js') {
  fail('package.json: 声明 dsh.client 必须有 exports["./client"].default == "./lib/client.js"')
}
if (clientExport?.types !== './lib/types/client/index.d.ts') {
  fail('package.json: exports["./client"].types 应为 "./lib/types/client/index.d.ts"')
}
if (pkg.exports?.['.']?.default !== './lib/index.js') {
  fail('package.json: exports["."].default 应为 "./lib/index.js"')
}

// typert Remote 生成物经 public subpath 出场（host face / client contribution；
// typert-loader 按 ./typert 发现 strict descriptor，client 入口 value-import ./remote 实体）。
const typertExport = pkg.exports?.['./typert']
if (typertExport?.default !== './lib/typert.host.js' || typertExport?.types !== './lib/typert.host.d.ts') {
  fail('package.json: exports["./typert"] 应指向 ./lib/typert.host.{js,d.ts}（公开 host 入口）')
}
const remoteExport = pkg.exports?.['./remote']
if (
  remoteExport?.default !== './lib/typert.remote-client.js' ||
  remoteExport?.types !== './lib/typert.remote-client.d.ts'
) {
  fail('package.json: exports["./remote"] 应指向 ./lib/typert.remote-client.{js,d.ts}（公开 client contribution）')
}

// zod 是生成物 strict codec 的运行时真源——dependencies 精确钉版（范围前缀
// 会让 codec 行为随宿主解析漂移）。
const zodRange = pkg.dependencies?.zod
if (typeof zodRange !== 'string' || !/^\d+\.\d+\.\d+$/.test(zodRange)) {
  fail(`package.json: dependencies.zod 必须精确钉版（生成物 codec 的运行时真源）；found ${JSON.stringify(zodRange)}`)
}

// ---------------------------------------------------------------------------
// ② 产物存在
// ---------------------------------------------------------------------------

const REQUIRED_ARTIFACTS = [
  'lib/index.js',
  // Spawned via new URL rather than a static import; require it in the packed artifact.
  'lib/runtime/session/team-mcp-stdio.js',
  'lib/runtime/process/agy-hook-client.js',
  'lib/client.js',
  'lib/client.js.map',
  'lib/types/index.d.ts',
  'lib/types/client/index.d.ts',
  // Typert Remote declarations publish their source map beside the generated entry.
  'lib/typert.host.js',
  'lib/typert.host.d.ts',
  'lib/typert.remote-client.js',
  'lib/typert.remote-client.d.ts',
  'lib/typert.remote-client.d.ts.map',
]
for (const rel of REQUIRED_ARTIFACTS) {
  if (!existsSync(join(root, rel))) fail(`产物缺失: ${rel}（先跑 pnpm build）`)
}

// A hoisted profile dependency can mask DSH's Schemastery with a version
// predating .volatile(). Exercise the emitted config without either library
// available from the profile, even when the build machine has both installed.
const isolation = registerHooks({
  resolve(specifier, context, next) {
    if (/^@deepseek-ai\/(schemastery|cosmokit)(\/|$)/.test(specifier))
      throw new Error(`Host settings must not resolve ${specifier} from the profile`)
    return next(specifier, context)
  },
})
try {
  const { Config } = await import(new URL('../lib/host/composition/config.js', import.meta.url).href)
  if (Config({ expandAgentSettings: true }).expandAgentSettings.get() !== true)
    fail('The built host configuration lost volatile settings')
} finally {
  isolation.deregister()
}

// ---------------------------------------------------------------------------
// ③ 产物闭包：包装形态 / id == 包名 / sourcemap
// ---------------------------------------------------------------------------

const bundlePath = join(root, 'lib/client.js')
if (existsSync(bundlePath)) {
  const js = read('lib/client.js')
  // rolldown 会把 banner/intro/footer 作为包装器重排缩进，故按规范化形态断言。
  const banner = js.match(
    /^window\.__ModuleLoader__\.load\(\{\s*id:\s*("(?:[^"\\]|\\.)*"),\s*factory:\s*\(require\)\s*=>\s*\{/,
  )
  if (banner === null) {
    fail('lib/client.js: 不以 window.__ModuleLoader__.load({ id, factory: (require) => { 包装开头')
  } else {
    const id = JSON.parse(banner[1])
    if (id !== pkg.name)
      fail(`lib/client.js: 注册 id ${JSON.stringify(id)} !== package.json name ${JSON.stringify(pkg.name)}`)
  }
  if (!js.includes('var module = { exports: {} };') || !js.includes('var exports = module.exports;')) {
    fail('lib/client.js: 缺少 module/exports intro 初始化')
  }
  // The loader installs and releases these resources per document while the package is mounted.
  if (/\\0dsh-css:(?:\/|[a-z]:[\\/]|\\\\)/i.test(js)) {
    fail('lib/client.js: stylesheet module ID contains an absolute build path')
  }
  const expectedStyles = new Set(
    globSync('src/client/**/*.module.css', { cwd: root }).map((path) => path.replaceAll('\\', '/')),
  )
  try {
    runInNewContext(js, {
      window: {
        __ModuleLoader__: {
          load(entry: { meta(): { stylesheets: Record<string, { text(): string }> } }) {
            for (const [path, resource] of Object.entries(entry.meta().stylesheets)) {
              if (!expectedStyles.delete(path) || !resource.text().trim())
                fail(`lib/client.js: invalid stylesheet ${path}`)
            }
          },
        },
      },
    })
    for (const path of expectedStyles) fail(`lib/client.js: missing stylesheet ${path}`)
  } catch (error) {
    fail(`lib/client.js: invalid stylesheet metadata (${String(error)})`)
  }
  if (!js.includes('//# sourceMappingURL=client.js.map')) {
    fail('lib/client.js: 缺少 //# sourceMappingURL=client.js.map（sourcemap 必须开启）')
  }

  const mapPath = join(root, 'lib/client.js.map')
  if (existsSync(mapPath)) {
    try {
      const map = JSON.parse(read('lib/client.js.map'))
      if (map.version !== 3) fail(`lib/client.js.map: version 应为 3；found ${JSON.stringify(map.version)}`)
      if (!Array.isArray(map.sources) || map.sources.length === 0) fail('lib/client.js.map: sources 必须为非空数组')
      if (!Array.isArray(map.sourcesContent) || map.sourcesContent.length !== map.sources?.length) {
        fail('lib/client.js.map: sourcesContent 必须与 sources 等长（浏览器侧无 src 树可取）')
      }
    } catch (error) {
      fail(`lib/client.js.map: 不是合法 JSON（${String(error)}）`)
    }
  }

  // -------------------------------------------------------------------------
  // ④ module requests：产物内 require 全部 ∈ baseline ∪ declared externals
  // -------------------------------------------------------------------------
  const requested = new Set<string>()
  for (const match of js.matchAll(/(?<![\w$])require\(\s*(['"])((?:(?!\1).)*)\1\s*\)/g)) {
    requested.add(match[2])
  }
  const allowed = new Set([...BASELINE_MODULES, ...declaredExternal])
  for (const spec of [...requested].sort()) {
    if (!coversClientRequest(allowed, spec)) {
      fail(
        `lib/client.js: require(${JSON.stringify(spec)}) 不在 DSH platform snapshot 或 dsh.client.external 内 —— module table 无法应答`,
      )
    }
  }
  console.log(`[verify-bundle] module requests: ${requested.size === 0 ? '(none)' : [...requested].sort().join(', ')}`)

  // DSH owns the model catalog and native seat. ACP may shadow that seat only
  // through the settings-gated public slot and must dispose the shadow on opt-out.
}

// Activity styles are scoped to the keyed renderer and bundled with the client entry.

// ---------------------------------------------------------------------------
// ⑦ 旧接管面不得进入发布产物
// ---------------------------------------------------------------------------

const forbiddenArtifactMarkers = [
  { pattern: 'dsh_acp_external_tool', label: 'synthetic ACP tool' },
  { pattern: 'host-compat/model-picker', label: 'legacy host model picker implementation' },
  { pattern: 'host-compat/agent-loop', label: 'old host compatibility AgentLoop' },
  { pattern: 'protocol/v1/translate', label: 'removed protocol translator' },
]
for (const rel of globSync('lib/**/*', { cwd: root })) {
  const absolute = join(root, rel)
  let contents
  try {
    contents = readFileSync(absolute, 'utf8')
  } catch {
    continue
  }
  for (const { pattern, label } of forbiddenArtifactMarkers) {
    if (contents.includes(pattern)) fail(`发布产物 ${rel} 含 ${label} 标记 ${JSON.stringify(pattern)}`)
  }
}

// ---------------------------------------------------------------------------
// ⑤ 源码消费审计：ctx.get/scope.get 服务读取必须有模块级 inject 或可选登记
// ---------------------------------------------------------------------------

const clientIndex = read('src/client/index.ts')
const injectMatch = clientIndex.match(/export const inject = \[([\s\S]*?)\]/)
if (injectMatch === null) {
  fail('src/client/index.ts: 缺少模块级 export const inject（cordis 服务名数组）')
}
const moduleInject = new Set(injectMatch === null ? [] : [...injectMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]))
const serviceReads = new Set<string>()
for (const file of globSync('src/client/**/*.{ts,tsx}', { cwd: root })) {
  for (const match of read(file).matchAll(/\b(?:ctx|scope)\s*\.get\(\s*'([^']+)'\s*[,)]/g)) {
    serviceReads.add(match[1])
  }
}
for (const service of OPTIONAL_SERVICE_READS) {
  if (!serviceReads.has(service)) fail(`src/client: 可选服务 ${service} 已无读取方，请移出 OPTIONAL_SERVICE_READS`)
}
for (const service of [...serviceReads].sort()) {
  if (!moduleInject.has(service) && !OPTIONAL_SERVICE_READS.has(service)) {
    fail(`src/client: ctx.get('${service}') 未在模块级 inject 声明，也不在可选登记（OPTIONAL_SERVICE_READS）内`)
  }
}
console.log(
  `[verify-bundle] cordis inject: [${[...moduleInject].join(', ')}]; optional reads: [${[...OPTIONAL_SERVICE_READS].join(', ')}]`,
)

// ---------------------------------------------------------------------------
// ⑥ tarball 内容：npm pack --dry-run --json
// ---------------------------------------------------------------------------

function packDryRun() {
  const cache = mkdtempSync(join(os.tmpdir(), 'dsh-acp-npm-cache-'))
  try {
    return execFileSync('npm', ['--cache', cache, 'pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    })
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
}

let packOutput = null
try {
  packOutput = packDryRun()
} catch (error) {
  fail(`npm pack --dry-run --json 执行失败：${String(error).slice(0, 300)}`)
}
if (packOutput !== null) {
  let tar
  try {
    const parsed = JSON.parse(packOutput)
    // npm <= 11 输出数组；npm >= 12 输出以包名为键的对象。
    tar = Array.isArray(parsed) ? parsed[0] : (parsed?.[pkg.name] ?? parsed)
  } catch {
    fail('npm pack --dry-run --json 输出不是合法 JSON')
    tar = null
  }
  if (tar !== null) {
    const actual = new Set<string>((tar.files ?? []).map((file: { path: string }) => file.path.replaceAll('\\', '/')))
    for (const path of actual) {
      if (/^(src|test|scripts)\//.test(path)) fail(`tarball 含开发面路径: ${path}`)
      if (/evidence/i.test(path)) fail(`tarball 含证据目录残留: ${path}`)
      if (/^(tsconfig.*|tsdown\.config|vitest\.config|pnpm-lock|pnpm-workspace|\.nvmrc|AGENTS|ACCEPTANCE)/.test(path)) {
        fail(`tarball 含仓内配置/文档文件: ${path}`)
      }
      if (path.startsWith('lib/client/'))
        fail(`tarball 含 tsc 版 client 半（浏览器只消费 lib/client.js bundle）: ${path}`)
      if (path.endsWith('.d.ts.map') && path !== 'lib/typert.remote-client.d.ts.map')
        fail(`tarball 含非公开 Typert 的 declaration map（不进 payload）: ${path}`)
      if (path.endsWith('.js.map') && path !== 'lib/client.js.map')
        fail(`tarball 含宿主半 source map（仅 client bundle 需要）: ${path}`)
    }
    assertTarballEntries([...actual])
    for (const required of REQUIRED_ARTIFACTS) {
      if (!actual.has(required)) fail(`tarball 缺少: ${required}`)
    }

    // files 清单与磁盘展开必须精确互等（不允许 files 指向不存在的东西，也不允许漏装）。
    const expected = new Set(['package.json'])
    for (const entry of pkg.files ?? []) {
      if (/[*{[]/.test(entry)) {
        // Windows 上 globSync 返回反斜杠路径；npm 的 tar 清单统一使用正斜杠。
        for (const match of globSync(entry, { cwd: root })) expected.add(match.replaceAll('\\', '/'))
      } else if (existsSync(join(root, entry))) {
        expected.add(entry)
      } else {
        fail(`package.json files 条目 ${JSON.stringify(entry)} 在磁盘上不存在`)
      }
    }
    for (const path of actual) {
      if (!expected.has(path)) fail(`tarball 含 files 清单外文件: ${path}（收窄 files 或删除该产物）`)
    }
    for (const path of expected) {
      if (!actual.has(path)) fail(`files 清单声明了 ${path} 但 tarball 未包含`)
    }
    console.log(`[verify-bundle] tarball files: ${String(actual.size)}`)

    // The package ships host/runtime modules as separate ESM files. A client
    // bundle module-table check cannot catch a missing host relative import;
    // recursively verify every shipped JavaScript artifact against the npm
    // tarball file set before declaring the package installable.
    // JSON data files (assets/registry snapshots) participate as import
    // targets even though they are never scanned for their own imports.
    const runtimeFiles = [...actual].filter((file) => /\.(?:[cm]?js|json)$/.test(file))
    // These libraries must be inlined even if a declaration uses their types.
    const packages = new Set([...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies)])
    const typeEntries = Object.values(pkg.exports).flatMap((entry) => (typeof entry === 'string' ? [] : [entry.types]))
    const declarations = verifyPublicTypes(root, typeEntries, new Set([...packages, pkg.name]), actual)
    console.log(`[verify-bundle] public type imports: ${declarations} declarations checked`)
    packages.delete('@deepseek-ai/schemastery')
    packages.delete('@deepseek-ai/cosmokit')
    const missingRuntimeImports = findMissingRuntimeImports(
      runtimeFiles,
      (file) => readFileSync(join(root, file), 'utf8'),
      packages,
    )
    for (const missing of missingRuntimeImports) {
      fail(`tarball runtime closure missing ${missing.file} → ${missing.specifier} (${missing.resolved})`)
    }
    if (missingRuntimeImports.length === 0)
      console.log(`[verify-bundle] runtime import closure: ${String(runtimeFiles.length)} package files checked`)
  }
}

// Validate the shipped public entry, without source paths or skipLibCheck.
// The generator's staging entry alone cannot prove the package exports its payloads.
{
  const scratch = join(root, '.local')
  mkdirSync(scratch, { recursive: true })
  const directory = mkdtempSync(join(scratch, 'remote-consumer-'))
  const consumer = join(directory, 'consumer.mts')
  writeFileSync(
    consumer,
    `import type {} from '${pkg.name}/remote'
import type { TypertRemoteNamespace } from '@deepseek-ai/dsh-typert-protocol'
declare const api: TypertRemoteNamespace<'dshAcp'>
api.backendOf('session')
api.setTeamMemberModel('lead', 'member', 'model')
// @ts-expect-error Session arguments remain wire identities, not Host objects.
api.backendOf({ sessionId: 'session' })
// @ts-expect-error Model choices remain strings across the public entry.
api.setTeamMemberModel('lead', 'member', 42)
`,
  )
  try {
    const program = ts.createProgram([consumer], {
      noEmit: true,
      strict: true,
      skipLibCheck: false,
      types: [],
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.ES2024,
      // DSH Typert ownership and Session references expose Disposable.
      lib: ['lib.es2024.d.ts', 'lib.dom.d.ts', 'lib.esnext.disposable.d.ts'],
    })
    const diagnostics = ts.getPreEmitDiagnostics(program)
    if (diagnostics.length > 0) {
      fail(
        `public remote declarations fail strict consumer checking:\n${ts.formatDiagnosticsWithColorAndContext(
          diagnostics,
          {
            getCurrentDirectory: () => root,
            getCanonicalFileName: (file) => file,
            getNewLine: () => '\n',
          },
        )}`,
      )
    } else console.log('[verify-bundle] public remote declarations: strict consumer passed')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------

if (failures.length > 0) {
  console.error(`[verify-bundle] FAIL（${String(failures.length)} 项）:`)
  for (const msg of failures) console.error(`  - ${msg}`)
  process.exit(1)
}
console.log(
  '[verify-bundle] OK: manifest / artifacts / closure / module requests / source audit / style pipeline / tarball 全部通过',
)
