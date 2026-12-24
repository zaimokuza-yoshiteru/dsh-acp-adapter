import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import type { AcpAgentConfig } from '../../contract/agent-config.ts'
import type { SubprocessSeam } from '../../runtime/process/subprocess.ts'
import { queryExecutableVersion } from '../../runtime/process/executable-version.ts'
import { readAccountCli } from './cli.ts'
import { windowsAgentCommand } from '../../runtime/process/windows-npm-launch.ts'
import { readHookJson } from '../../runtime/process/agy-hook-wire.ts'
import { agyFields, record, type AccountFields } from './fields.ts'

const PLAN_AFTER_QUOTA_MS = 400
const noAccount: AccountFields = { plan: null, credits: null, windows: [] }

// agy normally opens the system browser if its saved login expires. Keep local keychain
// access, but prevent this private terminal and its children from launching GUI sign-in on macOS.
export const MACOS_ACCOUNT_SANDBOX = `(version 1)
(allow default)
(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript"))
(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd")
                  (global-name "com.apple.lsd.open") (global-name "com.apple.appleeventsd"))`

/**
 * Google emits its status over a per-process callback. Receive it inside a private
 * socket directory so the raw payload (which includes email and session IDs) never hits disk.
 * No input is written to the terminal, including when the CLI asks for authentication.
 */
async function readStatusLine(
  seam: SubprocessSeam,
  profile: AcpAgentConfig,
  signal: AbortSignal,
): Promise<AccountFields | null> {
  if (!seam.spawnTerminal) throw new Error('Account terminal unavailable')
  const root = await mkdtemp('/tmp/dsh-acp-account-')
  const socket = join(root, 'status.sock')
  let latest: AccountFields | null = noAccount
  let login: string | undefined
  const ready = Promise.withResolvers<void>()
  let planWait: NodeJS.Timeout | undefined
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/') {
      res.writeHead(404).end()
      return
    }
    try {
      const snapshot = record(await readHookJson(req))
      if (typeof snapshot.email === 'string' && snapshot.email) {
        const digest = createHash('sha256').update(snapshot.email).digest('hex')
        if (login && login !== digest) latest = null
        login = digest
      }
      if (!latest) {
        res.end()
        ready.resolve()
        return
      }
      const fields = agyFields(snapshot)
      // Fields arrive at different initialization stages, within this one live login.
      latest = {
        ...fields,
        plan: fields.plan ?? latest.plan,
        windows: fields.windows.length ? fields.windows : latest.windows,
      }
      res.end()
      if (latest.windows.length) {
        if (latest.plan) ready.resolve()
        // Some CLI versions only report quota. Repeated status paints must not postpone the result.
        else planWait ??= setTimeout(ready.resolve, PLAN_AFTER_QUOTA_MS)
      }
    } catch {
      res.writeHead(400).end()
    }
  })
  let terminal: Awaited<ReturnType<NonNullable<SubprocessSeam['spawnTerminal']>>> | undefined
  const finished = () => ready.resolve()
  try {
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socket, resolve)
    })
    // mkdtemp under the literal /tmp prefix produces a shell-safe socket name.
    const command =
      '/usr/bin/curl -q --silent --max-time 2 --noproxy "*" --unix-socket ' +
      socket +
      ' --data-binary @- http://localhost/'
    terminal = await seam.spawnTerminal({
      argv: [
        '/usr/bin/sandbox-exec',
        '-p',
        MACOS_ACCOUNT_SANDBOX,
        profile.command,
        '--settings',
        JSON.stringify({ statusLine: { type: 'command', command } }),
      ],
      env: { ...profile.env, BROWSER: '/usr/bin/false' },
      cwd: root,
      cols: 100,
      rows: 32,
      terminalType: 'xterm-256color',
      graceMs: 300,
      signal,
    })
    terminal.output.on('error', finished).resume()
    signal.addEventListener('abort', finished, { once: true })
    if (signal.aborted) finished()
    await Promise.race([ready.promise, terminal.done])
    if (latest?.plan && !latest.windows.length) return { ...latest, reason: 'quota-not-reported' }
    return latest
  } finally {
    signal.removeEventListener('abort', finished)
    try {
      if (terminal) await terminal.terminate()
    } finally {
      if (server.listening) {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()))
        server.closeAllConnections()
        await closed
      }
      clearTimeout(planWait)
      await rm(root, { recursive: true, force: true })
    }
  }
}

export async function readAntigravityAccount(
  seam: SubprocessSeam,
  profile: AcpAgentConfig,
  signal: AbortSignal,
  platform: string = process.platform,
): Promise<AccountFields> {
  // Both subprocesses must use the same configured CLI and login. Never pass a slash command as a prompt.
  const launcher = { command: profile.command, pin: true }
  const [command] = await windowsAgentCommand(launcher, profile.env, seam, signal, platform)
  const resolved = { ...profile, command }
  const version = await queryExecutableVersion(seam, command, profile.env, signal)
  signal.throwIfAborted()
  const release = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '')
  if (!release) throw new Error('Unknown Antigravity version')
  const major = Number(release[1]),
    minor = Number(release[2]),
    patch = Number(release[3])
  const hasUsage = major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 22)))
  const hasStatusLine = platform === 'darwin' && Boolean(seam.spawnTerminal)
  if (!hasUsage) {
    if (hasStatusLine) return (await readStatusLine(seam, resolved, signal)) ?? noAccount
    return { plan: null, credits: null, windows: [], reason: 'cli-upgrade' }
  }

  const usage = await readAccountCli(seam, resolved, 'antigravity', signal)
  if (!hasStatusLine || usage.plan || !usage.windows.length) return usage
  // The status line can additionally report the plan on macOS. A missing tier or terminal must
  // leave the official quota response accessible, including when the terminal provider fails.
  try {
    const wait = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
    const status = await readStatusLine(seam, resolved, wait)
    // A conflicting login also invalidates the earlier headless response.
    if (!status) return noAccount
    // A user can switch accounts between the two commands. Only display a tier together with
    // the quota from its own terminal, and only when that snapshot covers every reported bucket.
    if (
      status.plan &&
      usage.windows.every(
        (bucket) => bucket.remainingPercent !== null && status.windows.some((window) => window.key === bucket.key),
      )
    )
      return status
    return usage
  } catch {
    signal.throwIfAborted()
    return usage
  }
}
