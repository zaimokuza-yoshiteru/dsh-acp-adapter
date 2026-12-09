// Run the catalog commands in the ordinary-user Windows job. Do not authenticate
// or send a prompt. A structured ACP auth_required proves the CLI started.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, win32 } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import registry from '../assets/registry/registry.json' with { type: 'json' }
import { catalogEntryOf } from '../lib/client/data/catalog.js'
import { createNativeProfileProbe } from '../lib/host/composition/profile-models.js'
import { resolveSubprocessSeam } from '../lib/host/composition/subprocess.js'
import { createAcpTerminalHandlers } from '../lib/runtime/client-capabilities/terminal.js'
import { AccountUsageService } from '../lib/remote/account/service.js'

assert.ok(process.platform === 'win32' && process.arch === 'x64', 'The catalog check needs Windows x64')
assert.ok(process.argv[2], 'Pass the disposable ordinary-user CI directory')
const root = await mkdtemp(join(resolve(process.argv[2]), 'Agent catalog '))
const agents = ['codex-acp', 'claude-acp', 'codebuddy-code', 'qwen-code', 'github-copilot-cli']
const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
const ctx = new Context()
let failures = 0

function report(id, stage, result, passed) {
  console.log(JSON.stringify({ agent: id, stage, result, passed }))
  if (!passed) failures++
}

async function install(directory, row, manifest) {
  const binary = manifest.distribution?.binary?.['windows-x86_64']
  if (binary) {
    assert.match(binary.sha256, /^[a-f\d]{64}$/)
    const response = await fetch(binary.archive, { signal: AbortSignal.timeout(120_000) })
    assert.ok(response.ok)
    const data = Buffer.from(await response.arrayBuffer())
    assert.equal(createHash('sha256').update(data).digest('hex'), binary.sha256)
    const archive = join(directory, 'agent.zip')
    await writeFile(archive, data)
    execFileSync('tar.exe', ['-xf', archive, '-C', directory], { stdio: 'ignore', timeout: 45_000 })
    const command = resolve(directory, binary.cmd)
    assert.equal(win32.basename(command).toLowerCase(), row.command.toLowerCase() + '.exe')
    return { binDir: dirname(command), command, kind: 'official-native' }
  }
  const spec = manifest.distribution?.npx?.package
  assert.ok(spec?.endsWith('@' + row.version))
  // Install the same globally exposed npm launchers the catalog instructs the user
  // to install, in a private prefix. Windows places global .cmd shims in the prefix.
  execFileSync(process.execPath, [npm, 'install', '--global', '--prefix', directory, '--no-audit', '--no-fund', spec], {
    cwd: directory,
    stdio: 'ignore',
    timeout: 180_000,
  })
  return { binDir: directory, command: join(directory, row.command + '.cmd'), kind: 'official-npm' }
}

async function check(id, host) {
  const row = catalogEntryOf(id)
  const manifest = registry.agents.find((entry) => entry.id === id)
  assert.ok(row && manifest)
  const directory = join(root, id)
  await mkdir(directory)
  let installed
  try {
    installed = await install(directory, row, manifest)
    await realpath(installed.command)
  } catch {
    report(id, 'install', 'installation-failed', false)
    return
  }
  report(id, 'install', installed.kind, true)
  const home = join(directory, 'user')
  const folders = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CACHE_HOME: join(home, 'cache'),
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEBUDDY_CONFIG_DIR: join(home, '.codebuddy'),
    WORKBUDDY_CONFIG_DIR: join(home, '.workbuddy'),
  }
  await Promise.all(Object.values(folders).map((folder) => mkdir(folder, { recursive: true })))
  const profile = {
    name: row.name,
    command: row.command,
    args: [...row.args],
    ...(row.runtime && { runtime: row.runtime }),
    env: { ...row.env, ...folders, PATH: installed.binDir + ';' + process.env.PATH, CI: '1' },
  }
  const limit = AbortSignal.timeout(60_000)
  const seam = host.seam
  try {
    // A successful handshake with some other installation elsewhere on PATH would
    // not establish support for the registry install path.
    const resolved = await seam.resolveExecutable(profile.command, profile.env, limit)
    assert.equal((await realpath(resolved)).toLowerCase(), (await realpath(installed.command)).toLowerCase())
  } catch {
    report(id, 'lookup', 'catalog-command-unresolved', false)
    return
  }
  // Bound the entire model discovery, including any Agent-specific secondary
  // sessions. The published Host owns cancellation and cleanup of its process tree.
  const bounded = {
    ...seam,
    spawn(spec) {
      const signal = spec.signal ? AbortSignal.any([spec.signal, limit]) : limit
      return seam.spawn({ ...spec, signal })
    },
  }
  const route = 'acp-' + id
  const probe = createNativeProfileProbe(id, { ok: true, seam: bounded }, profile)
  await probe.listModels(route).catch(() => {})
  const result = probe.probeSnapshot(route)?.result
  if (result?.kind === 'ok') {
    report(id, 'catalog', 'initialized-and-created-session', true)
  } else if (result?.failureKind === 'auth_required') {
    report(id, 'catalog', 'agent-requires-login', true)
  } else {
    const kinds = ['spawn-failure', 'crash', 'timeout', 'protocol-error', 'aborted', 'resource-exhausted']
    const kind = limit.aborted ? 'timeout' : kinds.includes(result?.failureKind) ? result.failureKind : 'unknown'
    const phase = ['initialize', 'session'].includes(result?.probePhase) ? result.probePhase : 'prepare'
    report(id, 'catalog', phase + '-' + kind, false)
  }
  if (id === 'codex-acp') {
    const account = new AccountUsageService(host, () => new Map([[id, profile]]))
    try {
      const view = await account.read(id, true)
      const signedOut = view.provider === 'codex' && view.status === 'signin-required'
      report(id, 'account', signedOut ? 'signin-required' : 'signed-out-account-check-failed', signedOut)
    } finally {
      await account.close()
    }
  }
}

// npm ships npm.cmd beside node.exe. Compare the two ACP request forms using the
// actual terminal handlers. A structured argv is preserved even when Windows
// cannot start the batch shim without a command interpreter.
async function checkNpmTerminal(seam) {
  const version = execFileSync(process.execPath, [npm, '--version'], { encoding: 'utf8', timeout: 10_000 }).trim()
  assert.match(version, /^\d+\.\d+\.\d+$/)
  const executable = await seam.resolveExecutable('npm', {})
  assert.equal(win32.basename(executable).toLowerCase(), 'npm.cmd')
  for (const [form, command, args] of [
    ['structured-argv', 'npm', ['--version']],
    ['command-line', 'npm --version', []],
  ]) {
    const sessionId = 'terminal-' + form
    const limit = AbortSignal.timeout(15_000)
    const terminal = createAcpTerminalHandlers({
      subprocess: { ...seam, spawn: (spec) => seam.spawn({ ...spec, signal: limit }) },
      cwd: root,
      env: {},
      profileId: 'ci',
      dshSessionId: sessionId,
    })
    try {
      const { terminalId } = await terminal.createTerminal({ sessionId, command, args })
      const params = { sessionId, terminalId }
      const exit = await terminal.waitForExit(params)
      const { output } = await terminal.terminalOutput(params)
      assert.ok(exit.exitCode === 0 && output.trim() === version)
      await terminal.releaseTerminal(params)
      report('acp-terminal', form, 'npm-version-confirmed', true)
    } catch (error) {
      if (form === 'structured-argv' && error.code === 'ENOENT' && error.syscall === 'spawn npm') {
        console.log(
          JSON.stringify({
            agent: 'acp-terminal',
            stage: form,
            result: 'npm-cmd-direct-spawn-unavailable',
            supported: false,
          }),
        )
      } else {
        report('acp-terminal', form, 'npm-version-check-failed', false)
      }
    } finally {
      await terminal.dispose()
    }
  }
}

try {
  await ctx.plugin(LocalSubprocessRuntime)
  const host = resolveSubprocessSeam(ctx)
  assert.ok(host.ok && host.seam.localExecution, 'Published DSH local subprocess provider did not mount')
  await checkNpmTerminal(host.seam).catch(() => report('acp-terminal', 'fixture', 'npm-shim-setup-failed', false))
  for (const id of agents) {
    try {
      await check(id, host)
    } catch {
      report(id, 'catalog', 'check-failed', false)
    }
  }
} finally {
  await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 })
}
assert.equal(failures, 0, 'Windows catalog checks failed; see per-Agent results')
