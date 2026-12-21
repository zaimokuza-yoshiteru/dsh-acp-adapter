import { tmpdir } from 'node:os'
import { addAbortListener } from 'node:events'
import type { Readable } from 'node:stream'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { windowsAgentCommand } from './windows-npm-launch.ts'
import { stopSubprocess } from './cleanup.ts'
import type { AcpSubprocessHandle, SubprocessSeam } from './subprocess.ts'

/** Drain both pipes to EOF, keeping only the start of their first nonblank line. */
async function versionLine(stream: Readable): Promise<string | null> {
  stream.setEncoding('utf8')
  let prefix = ''
  for await (const chunk of stream) {
    if (prefix.length < 200 && !prefix.includes('\n')) prefix = (prefix + chunk).trimStart().slice(0, 200)
  }
  return prefix.split('\n', 1)[0]?.trim() || null
}

/** Optional fallback for an explicit recheck when this launch has no handshake version. */
export async function queryExecutableVersion(
  seam: SubprocessSeam,
  command: string | string[],
  searchEnv: Record<string, string>,
  lifetime: AbortSignal,
): Promise<string | null> {
  if (lifetime.aborted) return null
  using budget = deadline(lifetime, 3000, 'ACP_VERSION_TIMEOUT')
  let handle: AcpSubprocessHandle
  try {
    const prefix = Array.isArray(command) ? command : await windowsAgentCommand(command, searchEnv, seam, budget.signal)
    handle = seam.spawn({
      argv: [...prefix, '--version'],
      env: searchEnv,
      cwd: tmpdir(),
      graceMs: 500,
      signal: budget.signal,
    })
  } catch {
    return null
  }
  const done = handle.done.catch(() => null)
  const { stdin, stdout, stderr } = handle
  const interrupted = Promise.withResolvers<null>()
  const listener = addAbortListener(budget.signal, () => {
    interrupted.resolve(null)
    stdout?.destroy()
    stderr?.destroy()
  })
  let version: string | null = null
  try {
    if (stdin && stdout && stderr) {
      stdin.on('error', () => {})
      stdin.end()
      const reply = await Promise.race([
        Promise.all([done, versionLine(stdout), versionLine(stderr)]),
        interrupted.promise,
      ])
      if (reply?.[0]?.exitCode === 0 && reply[0].signal === null) version = reply[1] ?? reply[2]
    }
  } catch {
    // A missing or interrupted diagnostic never supplies a version.
  } finally {
    listener[Symbol.dispose]()
  }
  const stopped = await stopSubprocess(handle, { eofGraceMs: 0, exitWaitMs: 1000 })
  return stopped && !budget.signal.aborted ? version : null
}
