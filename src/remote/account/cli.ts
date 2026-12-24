import { matchesCodexHome, type AccountRead } from './login.ts'
import { isStandardCodexLauncher } from '../../contract/account-usage.ts'
import { readDevinQuota } from './devin.ts'
import { tmpdir } from 'node:os'
import type { Readable, Writable } from 'node:stream'
import type { AcpAgentConfig } from '../../contract/agent-config.ts'
import type { SubprocessSeam } from '../../runtime/process/subprocess.ts'
import { windowsAgentCommand } from '../../runtime/process/windows-npm-launch.ts'
import { stopSubprocess } from '../../runtime/process/cleanup.ts'
import { agyUsageFields, agyUsageFailure, codexFields, devinPlan, record, type AccountFields } from './fields.ts'

const MAX_OUTPUT_BYTES = 512 * 1024

export async function* lines(stream: Readable, maxBytes = MAX_OUTPUT_BYTES) {
  stream.setEncoding('utf8')
  let bytes = 0
  let tail = ''
  for await (const chunk of stream) {
    const text = String(chunk)
    bytes += Buffer.byteLength(text)
    if (bytes > maxBytes) throw new Error('Account query output exceeded limit')
    const parts = (tail + text).split('\n')
    tail = parts.pop() ?? ''
    yield* parts
  }
  if (tail) yield tail
}

export async function collect(stream: Readable, maxBytes?: number): Promise<string> {
  let text = ''
  for await (const line of lines(stream, maxBytes)) text += line + '\n'
  return text
}

async function codexAccount(
  stdin: Writable,
  stdout: Readable,
  profile: AcpAgentConfig,
  request?: AccountRead,
): Promise<AccountFields> {
  const input = lines(stdout)
  function send(method: string, id?: number, params?: object) {
    request?.checkAccess?.()
    stdin.write(JSON.stringify({ method, id, params }) + '\n')
  }
  async function reply(id: number): Promise<unknown> {
    for (;;) {
      const line = await input.next()
      if (line.done) throw new Error('Codex account query closed')
      if (!line.value.trim()) continue
      const message = record(JSON.parse(line.value))
      if (message.id !== id) continue
      // Never use a JSON-RPC error (or its potentially sensitive message) as account data.
      if ('error' in message || !('result' in message)) throw new Error('Codex account request failed')
      return message.result
    }
  }
  send('initialize', 1, { clientInfo: { name: 'dsh_acp_adapter', version: '1' } })
  const initialized = await reply(1)
  if (!initialized) throw new Error('Codex account query handshake failed')
  send('initialized')
  async function fileStore() {
    const home = record(initialized).codexHome
    if (home === undefined ? !isStandardCodexLauncher(profile.command) : !matchesCodexHome(profile.env, home))
      return false
    // Keyring credentials can coexist with an abandoned auth.json. Keep only
    // the resolved enum, never raw configuration or diagnostics.
    try {
      send('config/read', 4, { includeLayers: false })
      return record(record(await reply(4)).config).cli_auth_credentials_store === 'file'
    } catch {
      return false
    }
  }
  if (request?.automatic) {
    if (!request.checkFileStore || !(await fileStore())) throw new Error('Unverified Codex login store')
    await request.confirmLogin?.()
  }
  send('account/read', 2, { refreshToken: false })
  const account = await reply(2)
  if (record(record(account).account).type !== 'chatgpt') return codexFields(account, null)
  try {
    await request?.confirmLogin?.()
    send('account/rateLimits/read', 3)
    const fields = codexFields(account, await reply(3))
    if (request?.checkFileStore && fields.windows.length) request.fileBacked = request.automatic || (await fileStore())
    return fields
  } catch {
    // The account RPC already succeeded. Keep only that reply's sanitized plan.
    return codexFields(account, null)
  }
}

/** Use the configured ACP wrapper's official CLI forwarding command, including its bundled Codex. */
export async function readAccountCli(
  seam: SubprocessSeam,
  profile: AcpAgentConfig,
  provider: 'codex' | 'devin' | 'antigravity',
  signal: AbortSignal,
  request?: AccountRead,
  platform: string = process.platform,
): Promise<AccountFields> {
  const args = {
    codex: ['cli', 'app-server'],
    devin: ['auth', 'status', '--process-model', 'in-process'],
    antigravity: ['usage', '--json'],
  }[provider]
  const pin =
    provider !== 'antigravity' &&
    (provider === 'devin' || platform === 'win32' || !isStandardCodexLauncher(profile.command))
  const prefix = await windowsAgentCommand(
    { command: profile.command, pin, provider },
    profile.env,
    seam,
    signal,
    platform,
  )
  signal.throwIfAborted()
  const handle = seam.spawn({ argv: [...prefix, ...args], env: profile.env, cwd: tmpdir(), graceMs: 300, signal })
  const done = handle.done.catch(() => null)
  const { stdin, stdout, stderr } = handle
  const stopped = Promise.withResolvers<null>()
  const interrupt = () => {
    stopped.resolve(null)
    stdout?.destroy()
    stderr?.destroy()
  }
  try {
    if (!stdin || !stdout) throw new Error('Account query pipes unavailable')
    stdin.on('error', () => {})
    signal.addEventListener('abort', interrupt, { once: true })
    signal.throwIfAborted()
    if (provider === 'antigravity') {
      if (!stderr) throw new Error('Antigravity diagnostic pipe unavailable')
      stdin.end()
      const result = await Promise.race([
        Promise.all([collect(stdout), collect(stderr, 16 * 1024), done]),
        stopped.promise,
      ])
      if (!result) throw new Error('Antigravity query interrupted')
      const [output, diagnostic, outcome] = result
      if (!outcome || outcome.signal) throw new Error('Antigravity query interrupted')
      if (outcome.exitCode !== 0) return agyUsageFailure(diagnostic)
      return agyUsageFields(JSON.parse(output))
    }
    stderr?.on('error', () => {}).resume()
    if (provider === 'codex') return await codexAccount(stdin, stdout, profile, request)
    stdin.end()
    const output = await collect(stdout)
    if ((await Promise.race([done, stopped.promise]))?.exitCode !== 0) throw new Error('Devin account unavailable')
    profile = { ...profile, command: prefix[0] }
    if (request?.explicit || request?.automatic) return readDevinQuota(seam, profile, output, signal, request)
    if (request) request.passive = true
    return devinPlan(output)
  } finally {
    signal.removeEventListener('abort', interrupt)
    await stopSubprocess(handle, { eofGraceMs: 100, exitWaitMs: 1200 })
  }
}
