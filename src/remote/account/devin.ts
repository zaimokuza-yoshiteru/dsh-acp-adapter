import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { devinLoginFile, type AccountRead } from './login.ts'
import { stripVTControlCharacters } from 'node:util'
import type { AcpAgentConfig } from '../../contract/agent-config.ts'
import { isLocalDevinReviewProfile } from '../../contract/devin-review.ts'
import type { AcpAccountWindow } from '../../contract/account-usage.ts'
import { queryExecutableVersion } from '../../runtime/process/executable-version.ts'
import type { SubprocessSeam } from '../../runtime/process/subprocess.ts'
import { devinPlan, record, type AccountFields } from './fields.ts'

const server = 'https://server.codeium.com'
const endpoint = server + '/exa.seat_management_pb.SeatManagementService/GetUserStatus'
const isOfficial = (value: string | undefined) => value === server || value === server + '/'
const maxLoginBytes = 65536

/** Accept only the CLI's flat, unescaped login format. Reject ambiguous TOML. */
function nativeKey(text: string): string | undefined {
  const values = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(?:"([^"\\\x00-\x1f]*)"|true|false|\d+)\s*$/.exec(line)
    if (!m || values.has(m[1]!)) return
    values.set(m[1]!, m[2] ?? '')
  }
  if (values.has('api_server_url') && !isOfficial(values.get('api_server_url'))) return
  const key = values.get('windsurf_api_key')
  return key && /^[\x21-\x7e]{1,8192}$/.test(key) ? key : undefined
}

async function readLogin(file: string) {
  const initial = await lstat(file)
  if (!initial.isFile()) return
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await handle.stat()
    if (
      initial.ino !== info.ino ||
      initial.dev !== info.dev ||
      !info.isFile() ||
      info.size > maxLoginBytes ||
      (process.getuid && info.uid !== process.getuid())
    )
      return
    const data = Buffer.alloc(maxLoginBytes + 1)
    try {
      const { bytesRead } = await handle.read(data, 0, data.length, 0)
      if (bytesRead !== info.size) return
      const key = nativeKey(data.toString('utf8', 0, bytesRead))
      if (!key) return
      return {
        key,
        async unchanged() {
          const latest = await lstat(file).catch(() => undefined)
          return (
            latest?.isFile() &&
            latest.ino === info.ino &&
            latest.dev === info.dev &&
            latest.mtimeMs === info.mtimeMs &&
            latest.ctimeMs === info.ctimeMs &&
            latest.size === info.size
          )
        },
      }
    } finally {
      data.fill(0)
    }
  } finally {
    await handle.close()
  }
}

/** The local Host is the sole caller. A fixed HTTPS origin, no redirects, no
 * global fetch instrumentation (DSH DevTools can retain entire fetch bodies).
 * No response body, request, identity or transport error reaches logs or Remote. */
async function status(key: string, version: string, signal: AbortSignal, request?: AccountRead): Promise<unknown> {
  // Use DSH's process-wide Undici dispatcher, including its outbound proxy policy.
  const { fetch } = await import('undici')
  await request?.confirmLogin?.()
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
    body: JSON.stringify({
      metadata: { apiKey: key, ideName: 'devin', ideVersion: version, extensionVersion: version, locale: 'en' },
    }),
  })
  if (response.status !== 200 || !response.body) {
    if (request && (response.status === 408 || response.status === 429 || response.status >= 500))
      request.temporaryFailure = true
    await response.body?.cancel()
    return
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > 1024 * 1024) {
      await reader.cancel()
      return
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function integer(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return typeof value === 'string' && /^-?(?:0|[1-9]\d{0,18})$/.test(value) ? value : undefined
}

/** Signed USD micros. Preserve a negative adjustment and distinguish absent from zero. */
function balance(value: unknown): string | null {
  const raw = integer(value)
  if (raw === undefined) return null
  const digits = raw.replace(/^-/, '').padStart(7, '0')
  return (raw.startsWith('-') && raw !== '-0' ? '-' : '') + digits.slice(0, -6) + '.' + digits.slice(-6)
}

interface Identity {
  user: string
  team: string
  plan: string
}

/** The subscription belongs to the authenticated account, not necessarily the
 * model funding this turn. Never substitute the daily meter for a missing week. */
export function devinQuota(payload: unknown, identity: Identity): AccountFields | undefined {
  const reply = record(payload),
    user = record(reply.userStatus)
  if (user.userId !== identity.user || user.teamId !== identity.team) return
  const current = record(user.planStatus)
  const info = record(current.planInfo),
    account = record(reply.planInfo)
  if (
    (info.planName ?? account.planName) !== identity.plan ||
    (account.planName !== undefined && account.planName !== identity.plan)
  )
    return
  const windows: AcpAccountWindow[] = []
  for (const period of ['daily', 'weekly'] as const) {
    const daily = period === 'daily'
    const hide = daily ? 'hideDailyQuota' : 'hideWeeklyQuota'
    if (info[hide] || account[hide] || (daily && /^(?:Devin )?Max$/i.test(identity.plan))) continue
    const percent = current[period + 'QuotaRemainingPercent']
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) continue
    const ms = Number(integer(current[period + 'QuotaResetAtUnix'])) * 1000
    windows.push({
      key: daily ? 'primary' : 'secondary',
      minutes: daily ? 1440 : 10080,
      remainingPercent: percent,
      resetsAt: ms > 0 && ms <= 8.64e15 ? ms : null,
    })
  }
  const credits = balance(current.overageBalanceMicros)
  if (!windows.length && credits === null) return
  return { plan: identity.plan, windows, credits }
}

export async function readDevinQuota(
  seam: SubprocessSeam,
  profile: AcpAgentConfig,
  output: string,
  signal: AbortSignal,
  request?: AccountRead,
): Promise<AccountFields> {
  const native = devinPlan(output)
  if (!native.plan || !seam.localExecution || !isLocalDevinReviewProfile(profile)) return native
  const file = devinLoginFile(profile.env)
  const lines = stripVTControlCharacters(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
  const field = (key: string) => {
    const prefix = key + ':'
    const matches = lines.filter((line) => line.startsWith(prefix))
    return matches.length === 1 ? matches[0]!.slice(prefix.length).trim() : undefined
  }
  const user = field('User ID'),
    team = field('Team ID')
  if (
    !file ||
    field('File') !== file ||
    !isOfficial(field('API server')) ||
    !user ||
    !team ||
    field('Plan') !== native.plan
  )
    return native
  const failed = { ...native, reason: 'quota-failed' as const }
  try {
    await request?.confirmLogin?.()
    const line = await queryExecutableVersion(seam, profile.command, profile.env, signal)
    const version = /^devin (\d+\.\d+\.\d+)(?:\s|$)/.exec(line ?? '')?.[1]
    if (!version || signal.aborted) return failed
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') return failed
    await request?.confirmLogin?.()
    const login = await readLogin(file)
    if (!login || signal.aborted) return failed
    // The same CLI profile can move to a different team with the same plan.
    // A temporary outage must not carry that team's old balance across the switch.
    if (request)
      request.loginDigest = createHash('sha256')
        .update(JSON.stringify([user, team]))
        .digest('hex')
    const timeout = AbortSignal.timeout(5000)
    const payload = await status(login.key, version, AbortSignal.any([signal, timeout]), request).catch(
      (error: unknown) => {
        const code = record(record(error).cause).code
        if (
          request &&
          (timeout.aborted ||
            (typeof code === 'string' &&
              ['EAI_AGAIN', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)))
        )
          request.temporaryFailure = true
        return undefined
      },
    )
    if (!(await login.unchanged())) return { plan: null, windows: [], credits: null, reason: 'quota-failed' }
    const result = devinQuota(payload, { user, team, plan: native.plan })
    if (request && result) request.fileBacked = true
    return result ?? failed
  } catch {
    return failed
  }
}
