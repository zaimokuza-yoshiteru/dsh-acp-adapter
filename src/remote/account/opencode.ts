import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { accountUsageProvider, type AcpAccountWindow } from '../../contract/account-usage.ts'
import type { AcpAgentConfig } from '../../contract/agent-config.ts'
import { stopSubprocess } from '../../runtime/process/cleanup.ts'
import type { SubprocessSeam } from '../../runtime/process/subprocess.ts'
import { windowsOpenCodeExecutable } from '../../runtime/process/windows-npm-launch.ts'
import { collect } from './cli.ts'
import { record, type AccountFields } from './fields.ts'

function noQuota(): AccountFields {
  return { plan: null, credits: null, windows: [], reason: 'quota-not-reported' }
}

// experimental.usage.limits uses the CLI's active Console connection. A custom
// server, alternate auth store or command relative to the project could select
// a different account when run from a private directory.
function queryEnvironment(profile: AcpAgentConfig, platform: string) {
  const env: Record<string, string | undefined> = {}
  const roots = /^(?:HOME|USERPROFILE|LOCALAPPDATA|APPDATA|XDG_(?:DATA|CONFIG|CACHE|STATE)_HOME|XDG_RUNTIME_DIR)$/
  const permitted = /^(?:PATH|LANG|LANGUAGE|LC_\w+|TZ|(?:HTTPS?|ALL|NO)_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/
  for (const source of [process.env, profile.env]) {
    const explicit = source === profile.env
    const windows = (explicit ? platform : process.platform) === 'win32'
    for (const raw of Object.keys(source)) {
      const key = windows ? raw.toUpperCase() : raw
      if (roots.test(key)) {
        const value = source[raw]
        if (value === undefined) continue
        if (windows ? !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value) : !value.startsWith('/'))
          return undefined
      } else if (key.startsWith('OPENCODE_')) {
        if (key.startsWith('OPENCODE_DISABLE_') || key === 'OPENCODE_CONFIG_PROJECT_DISABLE') continue
        if (explicit || key !== 'OPENCODE_API_KEY') return undefined
        continue
      } else if (!permitted.test(key)) {
        if (!explicit && /^(?:NODE_|BUN_|LD_|DYLD_)/.test(key)) env[key] = undefined
        continue
      }
      if (explicit) env[key] = source[raw]
    }
  }
  return env
}

// https://opencode.ai/docs/openapi.json — UsageLimits.Meter has a used
// percentage and a Unix millisecond reset. Console budgets are not Go meters.
function goFields(payload: unknown, cwd: string, platform: string): AccountFields {
  const result = record(payload)
  const directory = record(result.location).directory
  const normalize = (path: string) => (platform === 'win32' ? win32.normalize(path).toLowerCase() : path)
  if (typeof directory !== 'string' || normalize(directory) !== normalize(cwd)) return noQuota()
  const go = record(record(result.data).go)
  const windows: AcpAccountWindow[] = []
  for (const [name, key, minutes] of [
    ['rolling', 'primary', 300],
    ['weekly', 'secondary', 10080],
    ['monthly', 'monthly', null],
  ] as const) {
    const { percent, limited, resetsAt } = record(go[name])
    if (
      typeof percent !== 'number' ||
      !Number.isFinite(percent) ||
      percent < 0 ||
      percent > 100 ||
      typeof limited !== 'boolean' ||
      typeof resetsAt !== 'number' ||
      !Number.isSafeInteger(resetsAt) ||
      resetsAt <= 0 ||
      resetsAt > 8.64e15
    )
      continue
    windows.push({ key, minutes, remainingPercent: limited ? 0 : 100 - percent, resetsAt })
  }
  if (!windows.length) return noQuota()
  return {
    plan: 'OpenCode Go',
    credits: null,
    windows,
    ...(windows.length < 3 && { reason: 'quota-not-reported' as const }),
  }
}

export async function readOpenCodeAccount(
  seam: SubprocessSeam,
  profile: AcpAgentConfig,
  signal: AbortSignal,
  platform: string,
): Promise<AccountFields> {
  signal.throwIfAborted()
  if (!seam.localExecution || accountUsageProvider('opencode', profile, platform) !== 'opencode') return noQuota()
  const env = queryEnvironment(profile, platform)
  if (!env) return noQuota()
  const executable = await windowsOpenCodeExecutable(
    profile.command,
    profile.env,
    seam,
    signal,
    platform === 'win32' ? 'win32' : process.platform,
  )
  signal.throwIfAborted()
  const root = await mkdtemp(join(tmpdir(), 'dsh-go-'))
  try {
    const cwd = await realpath(root)
    signal.throwIfAborted()
    const handle = seam.spawn({
      argv: [executable, 'api', '--standalone', 'GET', '/api/experimental/usage/limits'],
      cwd,
      graceMs: 300,
      signal,
      env: {
        ...env,
        OPENCODE_CONFIG_DIR: join(cwd, 'config'),
        OPENCODE_CONFIG_PROJECT_DISABLE: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_DISABLE_FILEWATCHER: '1',
        OPENCODE_DISABLE_FFF: '1',
      },
    })
    const { stdin, stdout, stderr } = handle
    const stopped = Promise.withResolvers<null>()
    const interrupt = () => {
      stopped.resolve(null)
      stdout?.destroy()
      stderr?.destroy()
    }
    const done = handle.done.catch(interrupt)
    try {
      if (!stdin || !stdout) throw new Error('OpenCode account pipes unavailable')
      stdin.on('error', interrupt)
      signal.addEventListener('abort', interrupt, { once: true })
      signal.throwIfAborted()
      stdin.end()
      const result = await Promise.race([
        Promise.all([collect(stdout, 256 * 1024), done, stderr && collect(stderr, 16 * 1024)]),
        stopped.promise,
      ])
      if (!result || !result[1] || result[1].signal || result[1].exitCode !== 0)
        throw new Error('OpenCode query failed')
      return goFields(JSON.parse(result[0]), cwd, platform)
    } finally {
      signal.removeEventListener('abort', interrupt)
      await stopSubprocess(handle, { eofGraceMs: 100, exitWaitMs: 1200 })
    }
  } catch {
    signal.throwIfAborted()
    throw new Error('OpenCode account unavailable')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
