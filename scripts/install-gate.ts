#!/usr/bin/env node
/**
 * Clean-install smoke gate for the exact published DSH host (or source reference).
 *
 * By default the gate packs locally and installs that tarball; --spec exercises
 * a DSH-supported package source, and --update-spec verifies an in-profile
 * registry update. It uses a temporary DSH_HOME and isolated npm/pnpm config,
 * without touching the user's profile. The DSH profile's normal module fallback
 * resolves host bundles from the supplied installation. Plugin dependencies use
 * their published manifest without local overrides, with a temporary pnpm store
 * so a warm checkout cannot mask omissions.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDocument } from 'yaml'
import { DSH_SOURCE_VERSION } from './dsh-target.ts'
import { releaseChannel } from './release-channel.ts'
import { verifyMcpDependencies } from './verify-dev-dependencies.ts'

export interface InstallGateArgs {
  hostRoot: string
  baselineHostRoot: string | undefined
  tgz: string | undefined
  spec: string | undefined
  updateSpec: string | undefined
  skipBoot: boolean
  help: boolean
}

export interface WaitForAuthenticatedBootstrapOptions {
  readOutput: () => string
  fetchImpl?: typeof fetch
  isAlive?: () => boolean
  timeoutMs?: number
  intervalMs?: number
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const packageName = packageJson.name
const profileName = 'web'

function configRows(source: string): Record<string, unknown>[] {
  // A dump contains unevaluated !!js expressions. Preserve their identity while
  // comparing composition; never run profile expressions in this checker.
  const document = parseDocument(source, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (expression: string) => ({ expression, tag: '!!js' }) }],
  })
  if (document.errors.length > 0 || document.warnings.length > 0) fail('cannot parse composed profile YAML')
  const value: unknown = document.toJS()
  if (!Array.isArray(value) || !value.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row)))
    fail('composed profile must be an entry list')
  return value as Record<string, unknown>[]
}

// Older releases installed the preset either at the root or inside this group.
// Exclude both shapes from stock comparisons, but reject either in the candidate.
const retiredPresetRows = ['preset-acp-adapter', 'acp-legacy-presets']
const bundleRootIds = new Set(['dsh-acp-adapter', ...retiredPresetRows])

/** Allow this bundle's rows to change while preserving the complete stock tree. */
export function assertOnlyBundleCompositionChanged(beforeDump: string, afterDump: string) {
  const stock = (dump: string) => configRows(dump).filter((row) => !bundleRootIds.has(String(row.id)))
  if (JSON.stringify(stock(beforeDump)) !== JSON.stringify(stock(afterDump)))
    fail('profile composition outside this bundle changed')
}

/** Removing the package must withdraw every root row it contributed. */
export function assertBundleRemoved(dump: string) {
  const retained = configRows(dump).find((row) => bundleRootIds.has(String(row.id)))
  if (retained !== undefined) fail(`bundle row ${String(retained.id)} remains after removal`)
}

export function parseArgs(argv: readonly string[]) {
  const result: InstallGateArgs = {
    hostRoot: resolve(root, 'node_modules', '@deepseek-ai', 'dsh'),
    baselineHostRoot: undefined,
    tgz: undefined,
    spec: undefined,
    updateSpec: undefined,
    skipBoot: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') result.help = true
    else if (arg === '--skip-boot') result.skipBoot = true
    else if (
      arg === '--host-root' ||
      arg === '--baseline-host-root' ||
      arg === '--tgz' ||
      arg === '--spec' ||
      arg === '--update-spec'
    ) {
      const value = argv[++index]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`)
      if (arg === '--host-root') result.hostRoot = resolve(value)
      else if (arg === '--baseline-host-root') result.baselineHostRoot = resolve(value)
      else if (arg === '--tgz') result.tgz = resolve(value)
      else if (arg === '--spec') result.spec = value
      else result.updateSpec = value
    } else {
      throw new Error(`unknown option ${JSON.stringify(arg)} (use --help)`)
    }
  }
  if (result.tgz !== undefined && result.spec !== undefined) throw new Error('--tgz and --spec are mutually exclusive')
  if (result.updateSpec !== undefined && result.spec === undefined)
    throw new Error('--update-spec requires --spec to install the initial version first')
  if (result.baselineHostRoot !== undefined && (!exactSpec(result.spec) || !result.updateSpec || result.skipBoot))
    throw new Error('--baseline-host-root requires an exact --spec, --update-spec and both host boots')
  return result
}

export function usage() {
  return `Usage: node scripts/install-gate.ts [options]

Options:
  --host-root <path>  installed DSH package or source root (default: node_modules/@deepseek-ai/dsh)
  --baseline-host-root <path> Boot an exact --spec on its matching npm DSH host before --update-spec
  --tgz <path>        Reuse an existing plugin tarball instead of packing
  --spec <spec>       Install a DSH-supported registry, Git, path, or tarball spec instead of packing
                      The bare package name and current exact spec must install this release for this DSH target
  --update-spec <spec> Update the package installed by --spec; currently accepts this package's npm version/tag spec
  --skip-boot         Install and inspect composition, but do not bind HTTP
  -h, --help          Show this help

The install uses a temporary DSH_HOME and pnpm store; registry access is required.`
}

interface InstalledPluginManifest {
  name?: unknown
  version?: unknown
  engines?: { dsh?: unknown }
}

function exactSpec(spec?: string) {
  if (!spec?.startsWith(`${packageName}@`)) return undefined
  const version = spec.slice(packageName.length + 1)
  return releaseChannel(version) ? version : undefined
}

export function assertInstalledSpec(spec: string, manifest: InstalledPluginManifest, baselineHost?: string) {
  if (manifest.name !== packageName || typeof manifest.version !== 'string')
    fail('spec did not install the expected package manifest')
  const version = spec === packageName ? packageJson.version : exactSpec(spec)
  if (version !== undefined && manifest.version !== version)
    fail(`${spec} resolved ${manifest.version}; expected ${version}`)
  const host = baselineHost ?? (version === packageJson.version ? DSH_SOURCE_VERSION : undefined)
  if (host !== undefined && manifest.engines?.dsh !== host)
    fail(`${spec} declares engines.dsh ${String(manifest.engines?.dsh)}; expected ${host}`)
}

function installedPluginManifest(dshHome: string, spec: string, baselineHost?: string) {
  const path = join(dshHome, 'profiles', profileName, 'node_modules', ...packageName.split('/'), 'package.json')
  if (!existsSync(path)) fail(`installed package manifest not found at ${path}`)
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as InstalledPluginManifest
  assertInstalledSpec(spec, manifest, baselineHost)
  return manifest
}

async function updateSpecVersion(spec: string) {
  // The update gate is for this package's exact version or registry tag such as
  // @next. Resolve it from the public npm registry without consulting npmrc or
  // inferring the target version from what pnpm happened to install.
  if (!spec.startsWith(`${packageName}@`))
    fail(`--update-spec must target ${packageName} with a registry version or tag`)
  const requested = spec.slice(packageName.length + 1)
  if (requested.length === 0 || requested.includes('/'))
    fail(`--update-spec must use an exact version or simple npm tag for ${packageName}`)
  const encodedName = encodeURIComponent(packageName).replace(/^%40/iu, '@')
  const response = await fetch(`https://registry.npmjs.org/${encodedName}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) fail(`npm registry metadata lookup failed with HTTP ${response.status}`)
  const metadata = (await response.json()) as {
    name?: unknown
    'dist-tags'?: Record<string, unknown>
    versions?: Record<string, unknown>
  }
  if (metadata.name !== packageName) fail('npm registry metadata returned a different package name')
  const taggedVersion = metadata['dist-tags']?.[requested]
  const version =
    typeof taggedVersion === 'string'
      ? taggedVersion
      : metadata.versions?.[requested] === undefined
        ? undefined
        : requested
  if (version === undefined) fail(`npm registry did not resolve --update-spec ${spec}`)
  return version
}

function isGitSpec(spec: string) {
  return (
    /^(?:git\+|github:|git:\/\/|ssh:\/\/|git@)/iu.test(spec) ||
    /^https?:\/\/github\.com\//iu.test(spec) ||
    /\.git(?:#.*)?$/iu.test(spec)
  )
}

export function assertAcpConfigSentinel(dump: string) {
  const adapterRows = rowBlocks(dump).filter((block) => /^\s*- id: dsh-acp-adapter(?:\s|$)/m.test(block))
  if (adapterRows.length !== 1) fail(`expected one dsh-acp-adapter config row, found ${adapterRows.length}`)
  if (!/^\s*devinReviewModel:\s*swe-1-6-fast\s*$/m.test(adapterRows[0]!))
    fail('ACP review model sentinel was not preserved')
}

/**
 * Extract the authenticated loopback URL printed by `dsh web`.
 *
 * Keep this as a value-only helper: callers must never include the returned
 * URL in evidence or diagnostics because its query contains the bootstrap
 * credential.
 */
export function parseAuthenticatedStartupUrl(output: string) {
  const match = /\bdsh web:\s+(http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/\?[^\s)]+)/iu.exec(output)
  if (match === null) return undefined
  try {
    const url = new URL(match[1]!)
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return undefined
    const token = url.searchParams.get('token')
    return token === null || token.length === 0 ? undefined : url.toString()
  } catch {
    return undefined
  }
}

/** Remove credentials from child output before it can reach evidence/errors. */
export function redactGateOutput(value: string) {
  return value
    .replace(/([?&]token=)[^&#\s)]+/giu, '$1<redacted>')
    .replace(/(authorization\s*:\s*bearer\s+|\bbearer\s+)[^\s,;]+/giu, '$1<redacted>')
    .replace(/(cookie\s*:\s*)[^\r\n]+/giu, '$1<redacted>')
    .replace(/(set-cookie\s*:\s*)[^\r\n]+/giu, '$1<redacted>')
}

export async function authenticatedBootstrap(launchUrl: string, fetchImpl = fetch) {
  const launchResponse = await fetchImpl(launchUrl, { redirect: 'manual' })
  const cookie = launchResponse.headers.get('set-cookie')?.split(';', 1)[0]
  if (launchResponse.status !== 303 || cookie === undefined || cookie.length === 0) {
    return { status: launchResponse.status, body: '' }
  }
  const origin = new URL(launchUrl).origin
  const response = await fetchImpl(`${origin}/`, { headers: { cookie } })
  const body = await response.text()
  if (!response.ok) return { status: response.status, body }
  const method = 'dshAcp/ownedProviderRoutes'
  const rpcId = crypto.randomUUID()
  const rpc = await fetchImpl(origin + '/api/' + method, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', method, rpcId, payload: { args: {} } }),
  })
  if (!rpc.ok) return { status: rpc.status, body: '' }
  const frame = await rpc.json()
  if (
    frame?.type !== 'server-response' ||
    frame.rpcId !== rpcId ||
    frame.result?.ok !== true ||
    !Array.isArray(frame.result.value?.providers)
  )
    return { status: 502, body: '' }
  return { status: response.status, body }
}

/** Wait for DSH's authenticated URL, retrying transient 401/bootstrap races. */
export async function waitForAuthenticatedBootstrap({
  readOutput,
  fetchImpl = fetch,
  isAlive = () => true,
  timeoutMs = 30_000,
  intervalMs = 250,
}: WaitForAuthenticatedBootstrapOptions) {
  const deadline = Date.now() + timeoutMs
  let lastStatus
  while (Date.now() < deadline) {
    const launchUrl = parseAuthenticatedStartupUrl(readOutput())
    if (launchUrl !== undefined) {
      try {
        const result = await authenticatedBootstrap(launchUrl, fetchImpl)
        lastStatus = result.status
        if (result.status === 200) return result
      } catch {
        // The server can accept the printed URL before its auth middleware is
        // ready. Retry without exposing the credential-bearing URL.
      }
    }
    if (!isAlive()) break
    await new Promise((resolveDelay) => setTimeout(resolveDelay, intervalMs))
  }
  throw new Error(
    `clean DSH web boot did not serve the authenticated Web client and dshAcp/ownedProviderRoutes${lastStatus === undefined ? '' : ` (last HTTP status ${String(lastStatus)})`}`,
  )
}

function fail(message: string): never {
  throw new Error(`[install-gate] ${message}`)
}

function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: 'utf8',
    timeout: options.timeout ?? 120_000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error !== undefined) fail(`${command} ${args.join(' ')}: ${result.error.message}`)
  if (result.status !== 0) {
    const output = redactGateOutput(`${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-4000))
    fail(`${command} ${args.join(' ')} exited ${String(result.status)}${output === '' ? '' : `\n${output}`}`)
  }
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function packLocalTarball(tempRoot: string) {
  const before = new Set(readdirSync(tempRoot))
  run('pnpm', ['pack', '--pack-destination', tempRoot, '--silent'], { timeout: 120_000 })
  const candidates = readdirSync(tempRoot).filter((name) => name.endsWith('.tgz') && !before.has(name))
  if (candidates.length !== 1) fail(`expected one packed tarball, found ${candidates.join(', ') || '(none)'}`)
  return join(tempRoot, candidates[0]!)
}

function tarEntries(tgz: string) {
  const output = run('tar', ['-tzf', tgz], { timeout: 30_000 }).stdout
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((entry) => entry.replace(/^package\//, '').replaceAll('\\', '/'))
}

export function assertTarballEntries(entries: readonly string[]) {
  // The searchable selector is an opt-in occupant of DSH's public model seat.
  // The existing host-compat path ban still rejects the retired picker implementation.
  const forbidden = [
    /^(?:experiments|test|scripts)\//i,
    /(?:release-evidence|evidence)/i,
    /host-compat/i,
    /(?:^|\/)legacy-(?:acp-)?preset(?:-entry)?\./i,
  ]
  for (const entry of entries) {
    if (forbidden.some((pattern) => pattern.test(entry)))
      fail(`tarball contains forbidden development/legacy path: ${entry}`)
  }
  for (const required of [
    'package.json',
    'cordis.patch.yml',
    'lib/index.js',
    'lib/client.js',
    'README.md',
    'LICENSE',
  ]) {
    if (!entries.includes(required)) fail(`tarball is missing ${required}`)
  }
}

function rowBlocks(dump: string) {
  const lines = dump.split(/\r?\n/)
  const rows = []
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^\s*- id: /.test(lines[index]!)) continue
    const block = [lines[index]!]
    for (let next = index + 1; next < lines.length && !/^\s*- id: /.test(lines[next]!); next += 1)
      block.push(lines[next]!)
    rows.push(block.join('\n'))
  }
  return rows
}

export function assertComposedDump(dump: string, phase: 'current' | 'upgrade-baseline' = 'current') {
  const rows = rowBlocks(dump)
  const row = (id: string) =>
    rows.filter((block) =>
      new RegExp(`^\\s*- id: ${id.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}(?:\\s|$)`, 'm').test(block),
    )
  // `agent` is the model-facing service row; `agent-loop` is the stock
  // AgentLoop row.  Both exist in Alpha, and checking only `agent` would let
  // an accidental AgentLoop replacement pass this gate.
  for (const id of ['agent-loop', 'ui-model-selection']) {
    const matches = row(id)
    if (matches.length !== 1) fail(`composed dump must contain exactly one stock ${id} row; found ${matches.length}`)
    if (/^\s*disabled:\s*true\s*$/m.test(matches[0]!)) fail(`stock ${id} row is disabled`)
  }
  if (phase === 'current') {
    for (const id of retiredPresetRows) {
      if (row(id).length) fail(`retired preset row ${id} remains after installation`)
    }
  }
  const pluginRows = row('dsh-acp-adapter')
  if (pluginRows.length !== 1)
    fail(`composed dump must contain exactly one additive dsh-acp-adapter row; found ${pluginRows.length}`)
  if (/^\s*disabled:\s*true\s*$/m.test(pluginRows[0]!)) fail('dsh-acp-adapter row is disabled')
  if (/^\s*- (?:disable|replace):/m.test(dump)) fail('plugin composition must not disable or replace stock rows')
}

/** Register before startup checks so an early exit or spawn error cannot be missed. */
export function ownInstallHost(child: ChildProcess, gracefulTimeoutMs = 5_000) {
  let closed = false
  let spawnError: Error | undefined
  const completion = new Promise<void>((resolveClose) => {
    child.once('error', (error) => {
      spawnError = error
    })
    child.once('close', () => {
      closed = true
      resolveClose()
    })
  })
  async function waitForClose(timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        completion.then(() => true),
        new Promise<false>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(false), timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    isAlive: () => !closed && spawnError === undefined && child.exitCode === null && child.signalCode === null,
    async close() {
      if (closed) return
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      if (await waitForClose(gracefulTimeoutMs)) return
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      if (!(await waitForClose(5_000)))
        fail('DSH host did not close after forced termination; retaining install evidence')
    },
  }
}

export async function bootAndCheck(hostRoot: string, dshHome: string, expectedHost: string = DSH_SOURCE_VERSION) {
  const bin = hostCli(hostRoot, expectedHost)
  if (!existsSync(bin)) fail(`DSH CLI not found at ${bin}; build the source reference first`)
  // DSH binds its own ephemeral port and prints the actual authenticated URL.
  const child = spawn(process.execPath, [bin, '--profile', profileName, '--port', '0', '--no-open'], {
    cwd: root,
    env: { ...process.env, DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1', NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const host = ownInstallHost(child)
  let output = ''
  child.stdout.on('data', (chunk) => {
    output += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    output += String(chunk)
  })
  try {
    const result = await waitForAuthenticatedBootstrap({
      readOutput: () => output,
      isAlive: host.isAlive,
      timeoutMs: 30_000,
      intervalMs: 250,
    })
    if (!result.body.includes('__DSH_BOOT__') && !result.body.includes('__ModuleLoader__')) {
      fail('clean DSH web boot returned 200 but no DSH client bootstrap marker')
    }
    return { status: result.status, output: redactGateOutput(output.slice(-4000)) }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown boot error'
    fail(`${detail}\n${redactGateOutput(output.slice(-4000))}`)
  } finally {
    await host.close()
  }
}

function hostCli(hostRoot: string, expectedHost: string = DSH_SOURCE_VERSION) {
  const manifest = JSON.parse(readFileSync(join(hostRoot, 'package.json'), 'utf8'))
  if (manifest.version !== expectedHost) fail('host version does not match the accepted DSH tag')
  return manifest.name === '@deepseek-ai/dsh'
    ? join(hostRoot, 'lib', 'bin.js')
    : join(hostRoot, 'apps', 'cli', 'lib', 'bin.js')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(usage())
    return
  }
  if (!existsSync(hostCli(args.hostRoot))) fail(`host root is not a built DSH tree: ${args.hostRoot}`)
  const tempRoot = mkdtempSync(join(os.tmpdir(), 'dsh-acp-install-'))
  const dshHome = join(tempRoot, 'dsh-home')
  const evidence = join(tempRoot, 'result.json')
  let keep = false
  try {
    let tgz: string | undefined
    if (args.tgz !== undefined) {
      if (!existsSync(args.tgz)) fail(`tarball does not exist: ${args.tgz}`)
      // pnpm includes a local file spec in its store index filename. Keep the
      // path short and validate the same private copy that DSH will install.
      tgz = join(tempRoot, 'adapter.tgz')
      copyFileSync(args.tgz, tgz)
    } else if (args.spec === undefined) {
      tgz = packLocalTarball(tempRoot)
    }
    const entries = tgz === undefined ? undefined : tarEntries(tgz)
    if (entries !== undefined) assertTarballEntries(entries)
    const env = {
      DSH_HOME: dshHome,
      DSH_TELEMETRY_DISABLED: '1',
      NO_COLOR: '1',
      npm_config_store_dir: join(tempRoot, 'pnpm-store'),
      npm_config_userconfig: join(tempRoot, 'npm-user-empty.rc'),
      npm_config_globalconfig: join(tempRoot, 'npm-global-empty.rc'),
    }
    writeFileSync(env.npm_config_userconfig, '')
    writeFileSync(env.npm_config_globalconfig, '')
    const initialHost = args.baselineHostRoot ?? args.hostRoot
    const baseline = args.baselineHostRoot
      ? JSON.parse(readFileSync(join(initialHost, 'package.json'), 'utf8'))
      : undefined
    if (
      baseline &&
      (baseline.name !== '@deepseek-ai/dsh' ||
        typeof baseline.version !== 'string' ||
        !releaseChannel(baseline.version))
    )
      fail('baseline must be an exact npm DSH installation')
    const initialCli = hostCli(initialHost, baseline?.version)
    const dump = (cli: string, home = dshHome) =>
      run(process.execPath, [cli, '--profile', profileName, '--dump-config'], {
        env: { ...env, DSH_HOME: home },
        timeout: 30_000,
      }).stdout
    const initialStock = dump(initialCli)
    // DSH itself can change its stock rows. Compare each installation against its own clean host.
    const targetStock =
      initialHost === args.hostRoot ? initialStock : dump(hostCli(args.hostRoot), join(tempRoot, 'target-stock'))
    const installSpec = args.spec ?? tgz!
    run(
      process.execPath,
      [
        initialCli,
        'plugin',
        '--profile',
        profileName,
        'add',
        installSpec,
        '--save-exact',
        ...(args.spec === undefined ? ['--ignore-scripts'] : []),
      ],
      { env, timeout: args.spec !== undefined && isGitSpec(args.spec) ? 10 * 60_000 : 120_000 },
    )
    if (args.spec !== undefined) installedPluginManifest(dshHome, args.spec, baseline?.version)
    if (args.updateSpec !== undefined) {
      writeFileSync(
        join(dshHome, 'profiles', profileName, 'cordis.patch.yml'),
        '- id: dsh-acp-adapter\n  config:\n    devinReviewModel: swe-1-6-fast\n',
      )
    }
    const initialDump = dump(initialCli)
    assertComposedDump(initialDump, args.updateSpec === undefined ? 'current' : 'upgrade-baseline')
    assertOnlyBundleCompositionChanged(initialStock, initialDump)
    if (args.updateSpec !== undefined) assertAcpConfigSentinel(initialDump)

    let update: { expectedVersion: string; installedVersion: string } | undefined
    if (args.updateSpec !== undefined) {
      if (baseline) {
        await bootAndCheck(initialHost, dshHome, baseline.version)
        console.log(`[install-gate] baseline ${args.spec} booted on DSH ${baseline.version}`)
      }
      const expectedVersion = await updateSpecVersion(args.updateSpec)
      run(
        process.execPath,
        [hostCli(args.hostRoot), 'plugin', '--profile', profileName, 'add', args.updateSpec, '--save-exact'],
        { env, timeout: 120_000 },
      )
      const updatedManifest = installedPluginManifest(dshHome, args.updateSpec)
      if (updatedManifest.version !== expectedVersion)
        fail(`update resolved ${String(updatedManifest.version)}; expected ${expectedVersion}`)
      const profileManifest = JSON.parse(
        readFileSync(join(dshHome, 'profiles', profileName, 'package.json'), 'utf8'),
      ) as { dependencies?: Record<string, unknown> }
      if (profileManifest.dependencies?.[packageName] !== expectedVersion)
        fail('updated profile dependency is not pinned to the resolved version')
      update = { expectedVersion, installedVersion: String(updatedManifest.version) }
      const updatedDump = dump(hostCli(args.hostRoot))
      assertComposedDump(updatedDump)
      assertAcpConfigSentinel(updatedDump)
      assertOnlyBundleCompositionChanged(targetStock, updatedDump)
    }
    // Compare the final installed version, including when --update-spec names a registry tag.
    // A candidate tarball must always satisfy today's checks.
    verifyMcpDependencies(
      join(dshHome, 'profiles', profileName, 'node_modules', packageName),
      args.spec === undefined ? undefined : packageJson.version,
    )
    let boot: { skipped: true } | { status: number; output: string } = { skipped: true }
    if (!args.skipBoot) boot = await bootAndCheck(args.hostRoot, dshHome)
    if (args.updateSpec !== undefined) writeFileSync(join(dshHome, 'profiles', profileName, 'cordis.patch.yml'), '[]\n')
    run(process.execPath, [hostCli(args.hostRoot), 'plugin', '--profile', profileName, 'remove', packageName], {
      env,
      timeout: 120_000,
    })
    const afterRemove = dump(hostCli(args.hostRoot))
    assertBundleRemoved(afterRemove)
    assertOnlyBundleCompositionChanged(targetStock, afterRemove)
    const profilePackage = JSON.parse(readFileSync(join(dshHome, 'profiles', profileName, 'package.json'), 'utf8'))
    if (Object.hasOwn(profilePackage.dependencies ?? {}, packageName))
      fail('profile manifest retains plugin dependency after removal')
    if (existsSync(join(dshHome, 'profiles', profileName, 'node_modules', ...packageName.split('/'))))
      fail('profile node_modules retains plugin after removal')
    writeFileSync(
      evidence,
      JSON.stringify(
        {
          packageName,
          sourceKind: args.spec === undefined ? 'tgz' : 'spec',
          ...(tgz === undefined ? {} : { tarball: basename(args.tgz ?? tgz) }),
          ...(entries === undefined ? {} : { files: entries.length }),
          ...(update === undefined ? {} : { update }),
          boot,
        },
        null,
        2,
      ) + '\n',
    )
    console.log(
      `[install-gate] OK: ${entries?.length ?? 'source'} package; additive composition; removal clean${args.skipBoot ? '; boot skipped' : '; HTTP 200/client bootstrap/ACP routes'}`,
    )
    if (process.env.KEEP_INSTALL_GATE === '1') console.log(`[install-gate] evidence: ${evidence}`)
  } catch (error) {
    keep = true
    writeFileSync(
      evidence,
      JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, null, 2) + '\n',
    )
    console.error(`[install-gate] evidence: ${evidence}`)
    throw error
  } finally {
    if (!keep && process.env.KEEP_INSTALL_GATE !== '1') rmSync(tempRoot, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
