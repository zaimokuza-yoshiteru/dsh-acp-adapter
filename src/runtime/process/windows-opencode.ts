import { open, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { SubprocessSeam } from './subprocess.ts'

const npmHeader = '@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n'
const entry = 'bin/opencode.exe'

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
  const directory = dirname(shim)
  const localBin =
    basename(directory).toLowerCase() === '.bin' && basename(dirname(directory)).toLowerCase() === 'node_modules'
  const packageRoot = resolve(directory, localBin ? '../@opencode/cli' : 'node_modules/@opencode/cli')
  const target = (localBin ? '..' : 'node_modules') + '\\@opencode\\cli\\bin\\opencode.exe'
  const unsupported = () =>
    new Error(
      'Unsupported OpenCode npm launcher. Select the installed opencode.exe or reinstall @opencode/cli with npm.',
    )
  const handle = await open(shim, 'r')
  try {
    // npm cmd-shim emits this direct-executable template for the package bin.
    // Do not execute shim code or extract a target from arbitrary batch files.
    const info = await handle.stat()
    if (!info.isFile() || info.size > 1024) throw unsupported()
    const buffer = Buffer.alloc(info.size)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const content = buffer.toString('utf8', 0, bytesRead).replaceAll('\r\n', '\n')
    if (bytesRead !== buffer.length || content !== npmHeader + `"%dp0%\\${target}"   %*\n`) throw unsupported()
  } finally {
    await handle.close()
  }
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), { encoding: 'utf8', signal }))
  // The packed manifest uses "./bin/…"; npm also exposes the normalized "bin/…" form.
  const bin = manifest?.bin?.opencode
  if (manifest?.name !== '@opencode/cli' || (bin !== './' + entry && bin !== entry)) throw unsupported()
  const binary = await realpath(join(packageRoot, entry))
  signal?.throwIfAborted()
  return binary
}
