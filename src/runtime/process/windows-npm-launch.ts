import { open, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import type { SubprocessSeam } from './subprocess.ts'

const npmHeader = '@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n'
const entry = 'bin/opencode.exe'

// Official npm bin paths for the supported agents. CodeBuddy publishes three
// names for the same CLI. Its separate low-memory launcher sets extra Node flags.
const buddy = ['@tencent-ai/codebuddy-code', 'bin/codebuddy'] as const
const nodeBins = new Map<string, readonly [string, string]>([
  ['codex-acp', ['@agentclientprotocol/codex-acp', 'dist/index.js']],
  ['claude-agent-acp', ['@agentclientprotocol/claude-agent-acp', 'dist/index.js']],
  ['copilot', ['@github/copilot', 'npm-loader.js']],
  ['codebuddy', buddy],
  ['codebuddy-code', buddy],
  ['cbc', buddy],
])

function npmPaths(shim: string, name: string, bin: string) {
  const directory = dirname(shim)
  const localBin =
    basename(directory).toLowerCase() === '.bin' && basename(dirname(directory)).toLowerCase() === 'node_modules'
  const modules = localBin ? '..' : 'node_modules'
  return {
    root: resolve(directory, modules, name),
    target: [modules, name, bin].join('/').replaceAll('/', '\\'),
  }
}

async function readStart(path: string, length: number): Promise<string> {
  const handle = await open(path, 'r')
  try {
    if (!(await handle.stat()).isFile()) return ''
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close()
  }
}

async function matchesShim(shim: string, body: string): Promise<boolean> {
  // All allowed npm wrappers fit well below this bound, including their CRLFs.
  const text = (await readStart(shim, 1025)).replaceAll('\r\n', '\n')
  return text === npmHeader + body
}

/** DSH launches Windows processes without a shell. Follow only npm's direct native OpenCode shim. */
export async function windowsOpenCodeExecutable(
  command: string,
  env: Record<string, string>,
  seam?: SubprocessSeam,
  signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (platform !== 'win32' || !seam?.localExecution || !/^opencode(?:\.cmd)?$/i.test(basename(command))) return command
  if (command !== basename(command) && !isAbsolute(command)) return command
  const shim = await seam.resolveExecutable(command, env, signal)
  if (basename(shim).toLowerCase() !== 'opencode.cmd') return command
  const { root: packageRoot, target } = npmPaths(shim, '@opencode/cli', entry)
  const unsupported = () =>
    new Error(
      'Unsupported OpenCode npm launcher. Select the installed opencode.exe or reinstall @opencode/cli with npm.',
    )
  if (!(await matchesShim(shim, '"%dp0%\\' + target + '"   %*\n'))) throw unsupported()
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), { encoding: 'utf8', signal }))
  // The packed manifest uses "./bin/…"; npm also exposes the normalized "bin/…" form.
  const bin = manifest?.bin?.opencode
  if (manifest?.name !== '@opencode/cli' || (bin !== './' + entry && bin !== entry)) throw unsupported()
  const binary = await realpath(join(packageRoot, entry))
  signal?.throwIfAborted()
  return binary
}

function nodeShimBody(target: string): string {
  return [
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\' + target + '" %*',
    '',
  ].join('\n')
}

/** Expand a verified npm shim to its equivalent argv prefix, without parsing batch commands. */
export async function windowsAgentCommand(
  launcher: string | { command: string; runtime?: string; args: readonly string[]; pin?: boolean },
  env: Record<string, string>,
  seam?: SubprocessSeam,
  signal?: AbortSignal,
  platform: string = process.platform,
  pin = typeof launcher !== 'string' && launcher.pin,
): Promise<[string, ...string[]]> {
  const command = typeof launcher === 'string' ? launcher : launcher.command
  const original: [string] = [command]
  if (pin && platform !== 'win32' && seam?.localExecution) {
    const path = await seam.resolveExecutable(command, env, signal)
    if (path.startsWith('/') && (command.startsWith('/') ? path === command : basename(path) === command)) return [path]
    throw new Error('Unexpected account executable')
  }
  if (platform !== 'win32' || !seam?.localExecution) return original
  const file = win32.basename(command).toLowerCase()
  const name = file.replace(/\.cmd$/, '')
  // Only the bound protocol can select a renamed shim. Still verify the
  // original package, bin, entry point and complete npm script below.
  const binding = typeof launcher !== 'string' && !launcher.args.length ? launcher.runtime : undefined
  const binName = binding === 'codex' ? 'codex-acp' : pin && binding === 'claude' ? 'claude-agent-acp' : name
  if (binName === 'opencode') return [await windowsOpenCodeExecutable(command, env, seam, signal, platform)]
  const bin = nodeBins.get(binName)
  if (!pin && (!bin || /\.exe$/.test(file) || (command !== basename(command) && !isAbsolute(command)))) return original
  const unverified = () => {
    if (pin) throw new Error('Unsupported Windows launcher')
    if (binName !== name)
      throw new Error('Unsupported Codex npm launcher. Select the installed codex-acp.cmd or a native executable.')
    return original
  }
  const key = Object.keys(env).findLast((k) => /^path$/i.test(k)) ?? 'PATH'
  const path = env[key] ?? process.env.PATH ?? ''
  const dirs = Array.from(path.split(';'), (s) => s.replace(/^(['"])(.*)\1$/, '$2')).filter(Boolean)
  if (pin && path !== dirs.join(';')) env = { ...env, [key]: dirs.join(';') }
  const lookup = async (name: string) => {
    try {
      const path = await seam.resolveExecutable(name, env, signal)
      if (win32.isAbsolute(path) && (!win32.isAbsolute(name) || !win32.relative(name, path))) return path
    } catch {
      signal?.throwIfAborted()
      return undefined
    }
  }
  const complete = !/\.(exe|cmd)$/.test(file) && (pin || command === win32.basename(command))
  // CreateProcess can already run a native PATH executable, even if a .cmd is
  // earlier on PATH. Preserve a working native launch unless the user chose .cmd.
  const ordered = pin && complete && file.includes('.') && !win32.isAbsolute(command) && dirs.length > 1
  for (const base of ordered ? dirs.map((dir) => win32.join(dir, command)) : [command]) {
    const exact = pin && file.includes('.') && file === name && (await lookup(base))
    if (exact && win32.basename(exact).toLowerCase() === file) return [exact]
    const native = complete && (await lookup(base + '.exe'))
    if (native && win32.basename(native).toLowerCase() === file + '.exe') return pin ? [native] : original
  }
  const shim = bin && !file.endsWith('.exe') && (await lookup(complete && pin ? command + '.cmd' : command))
  if (!bin || !shim || win32.basename(shim).toLowerCase() !== name + '.cmd')
    return pin || file.endsWith('.cmd') ? unverified() : original

  const [packageName, entry] = bin
  const { root, target } = npmPaths(shim, packageName, entry)
  if (!(await matchesShim(shim, nodeShimBody(target)))) return unverified()
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), { encoding: 'utf8', signal }))
  if (pkg?.name !== packageName || (pkg.bin?.[binName] !== entry && pkg.bin?.[binName] !== './' + entry))
    return unverified()
  const script = await realpath(join(root, entry))
  if (
    relative(await realpath(root), script)
      .split(sep)
      .join('/') !== entry
  )
    return unverified()
  if (!/^#!\/usr\/bin\/env node\r?\n/.test(await readStart(script, 32))) return unverified()

  const besideShim = join(dirname(shim), 'node.exe')
  const localNode = await stat(besideShim).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (pin && !localNode && (!dirs.length || dirs.some((s) => !/^([a-z]:|[\\/])[\\/]/i.test(s)))) return unverified()
  // A pinned launcher needs node.exe even when PATHEXT prefers a batch file.
  const node = localNode ? besideShim : await seam.resolveExecutable(pin ? 'node.exe' : 'node', env, signal)
  if (localNode?.isFile() === false || !isAbsolute(node) || basename(node).toLowerCase() !== 'node.exe')
    throw new Error('The installed Agent npm launcher requires node.exe')
  signal?.throwIfAborted()
  return [node, script]
}
