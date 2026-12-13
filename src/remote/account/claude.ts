import { tmpdir } from 'node:os'
import type { Readable, Writable } from 'node:stream'
import type { AcpAgentConfig } from '../../contract/agent-config.ts'
import type { AcpAccountWindow } from '../../contract/account-usage.ts'
import { stopSubprocess } from '../../runtime/process/cleanup.ts'
import type { SubprocessSeam } from '../../runtime/process/subprocess.ts'
import { windowsAgentCommand } from '../../runtime/process/windows-npm-launch.ts'
import { lines } from './cli.ts'
import { record, type AccountFields } from './fields.ts'

function noQuota(plan: string | null = null): AccountFields {
  return { plan, credits: null, windows: [], reason: 'quota-not-reported' }
}

// --cli forwards to the ACP wrapper's own SDK binary. A different backend or
// a path relative to the conversation could select a different local login.
function canQuery(profile: AcpAgentConfig, platform: string): boolean {
  const windows = platform === 'win32'
  const absolute = (path: string) =>
    windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(path) : path.startsWith('/')
  const command = profile.command
  if (profile.args.length || (/[\\/]/.test(command) && !absolute(command))) return false
  if (!/^claude-agent-acp(?:\.(?:cmd|exe))?$/i.test(command.split(/[\\/]/).at(-1) ?? '')) return false
  const env = (name: string) => {
    const key = windows ? Object.keys(profile.env).findLast((key) => key.toUpperCase() === name) : name
    return (key ? profile.env[key] : undefined) ?? process.env[name]
  }
  for (const name of ['CLAUDE_CONFIG_DIR', 'HOME', ...(windows ? ['USERPROFILE'] : [])]) {
    const path = env(name)
    if (path !== undefined && !absolute(path)) return false
  }
  return (
    ![
      'CLAUDE_CODE_EXECUTABLE',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_CUSTOM_HEADERS',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
      'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_GATEWAY',
    ].some(env) &&
    !Object.keys(profile.env).some((key) =>
      /^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR)$/i.test(key),
    )
  )
}

function subscription(value: unknown): string | null {
  if (typeof value !== 'string' || !/^(pro|max|team|enterprise|ultra)$/i.test(value)) return null
  return value[0]!.toUpperCase() + value.slice(1).toLowerCase()
}

/** The get_usage control protocol uses 0–100 and ISO dates. ACP rate_limit_event
 * metadata has different units. Session costs and local activity stay private. */
function usageFields(accountPlan: string | null, response: Record<string, unknown>): AccountFields {
  const plan = subscription(response.subscription_type)
  if (accountPlan && accountPlan !== plan) return noQuota()
  if (response.rate_limits_available !== true) return noQuota(plan)
  const limits = record(response.rate_limits)
  const windows: AcpAccountWindow[] = []
  const names = new Set<string>()
  function add(value: unknown, key: string, bucketName?: string) {
    const { utilization, resets_at } = record(value)
    if (typeof utilization !== 'number' || !Number.isFinite(utilization) || utilization < 0 || utilization > 100) return
    const reset = typeof resets_at === 'string' ? Date.parse(resets_at) : NaN
    if (Number.isFinite(reset) && reset <= Date.now()) return
    if (bucketName) {
      if (names.has(bucketName.toLowerCase())) return
      names.add(bucketName.toLowerCase())
    }
    windows.push({
      key,
      ...(bucketName ? { bucketName } : {}),
      minutes: key === 'primary' ? 300 : 10080,
      remainingPercent: 100 - utilization,
      resetsAt: Number.isFinite(reset) ? reset : null,
    })
  }
  add(limits.five_hour, 'primary')
  add(limits.seven_day, 'secondary')
  add(limits.seven_day_opus, 'secondary:1', 'Opus')
  add(limits.seven_day_sonnet, 'secondary:2', 'Sonnet')
  add(limits.seven_day_oauth_apps, 'secondary:3', 'OAuth')
  if (Array.isArray(limits.model_scoped)) {
    for (const [index, bucket] of limits.model_scoped.slice(0, 24).entries()) {
      const name = record(bucket).display_name
      if (typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9 .()+-]{0,39}$/.test(name))
        add(bucket, 'secondary:' + (index + 4), name)
    }
  }
  return windows.length ? { plan, credits: null, windows } : noQuota(plan)
}

async function readControls(stdin: Writable, stdout: Readable): Promise<AccountFields> {
  function send(subtype: 'initialize' | 'get_usage') {
    stdin.write(JSON.stringify({ type: 'control_request', request_id: subtype, request: { subtype } }) + '\n')
  }
  let initialized = false
  let plan: string | null = null
  send('initialize')
  for await (const line of lines(stdout)) {
    if (!line.trim()) continue
    const message = record(JSON.parse(line))
    if (message.type === 'system') continue
    if (message.type !== 'control_response') throw new Error('Unexpected Claude control message')
    const reply = record(message.response)
    if (reply.request_id !== (initialized ? 'get_usage' : 'initialize')) continue
    if (reply.subtype !== 'success') return noQuota(plan)
    const result = record(reply.response)
    if (initialized) return usageFields(plan, result)
    const account = record(result.account)
    if (account.apiProvider !== 'firstParty' || account.apiKeySource) return noQuota()
    plan = subscription(account.subscriptionType)
    if (!plan && !account.tokenSource) return noQuota()
    initialized = true
    send('get_usage')
  }
  throw new Error('Claude usage stream closed')
}

/** Send only SDK control frames. Never pass /usage, a prompt or a tool call. */
export async function readClaudeAccount(
  seam: SubprocessSeam,
  profile: AcpAgentConfig,
  signal: AbortSignal,
  platform: string,
): Promise<AccountFields> {
  signal.throwIfAborted()
  if (!seam.localExecution || !canQuery(profile, platform)) return noQuota()
  const prefix = await windowsAgentCommand(profile.command, profile.env, seam, signal)
  if (/\.cmd$/i.test(prefix[0])) return noQuota()
  signal.throwIfAborted()
  const handle = seam.spawn({
    argv: [
      ...prefix,
      '--cli',
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--safe-mode',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--permission-mode',
      'dontAsk',
      '--setting-sources=user',
      '--tools',
      '',
      '--disable-slash-commands',
    ],
    env: { ...profile.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' },
    cwd: tmpdir(),
    graceMs: 300,
    signal,
  })
  const { stdin, stdout, stderr } = handle
  const stopped = Promise.withResolvers<null>()
  const interrupt = () => {
    stopped.resolve(null)
    stdout?.destroy()
  }
  const done = handle.done.catch(interrupt)
  try {
    stderr?.on('error', () => {}).resume()
    if (!stdin || !stdout) throw new Error('Claude control pipes unavailable')
    stdin.on('error', interrupt)
    signal.addEventListener('abort', interrupt, { once: true })
    signal.throwIfAborted()
    const fields = await Promise.race([readControls(stdin, stdout), stopped.promise])
    stdin.end()
    const exit = await Promise.race([done, stopped.promise])
    if (!fields || !exit || exit.exitCode !== 0 || exit.signal) throw new Error('Claude usage interrupted')
    return fields
  } catch {
    signal.throwIfAborted()
    // No raw control response, parser error or CLI diagnostic crosses the Host boundary.
    throw new Error('Claude account unavailable')
  } finally {
    signal.removeEventListener('abort', interrupt)
    await stopSubprocess(handle, { eofGraceMs: 100, exitWaitMs: 1200 })
  }
}
