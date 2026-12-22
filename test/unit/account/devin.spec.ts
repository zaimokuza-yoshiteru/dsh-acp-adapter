import { PassThrough } from 'node:stream'
import { ACCOUNT_AUTO_REFRESH_MS } from '../../../src/contract/account-usage.ts'
import { AccountUsageService } from '../../../src/remote/account/service.ts'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi, beforeEach, afterEach } from 'vitest'
import { devinQuota, readDevinQuota } from '../../../src/remote/account/devin.ts'
import type { SubprocessSeam } from '../../../src/runtime/process/subprocess.ts'

const { send, version } = vi.hoisted(() => ({ send: vi.fn(), version: vi.fn() }))
vi.mock('undici', () => ({ fetch: send }))
vi.mock('../../../src/runtime/process/executable-version.ts', () => ({ queryExecutableVersion: version }))
const identity = { user: 'fixture-user', team: 'fixture-team', plan: 'Pro' }
const endpoint = 'https://server.codeium.com'
const profile = { name: 'Devin', command: 'devin', args: ['acp'], env: {} }
const resolveExecutable = async (command: string) => join(tmpdir(), command)
const planStatus = {
  planInfo: { planName: 'Pro' },
  dailyQuotaRemainingPercent: 0,
  weeklyQuotaRemainingPercent: 73.4,
  weeklyQuotaResetAtUnix: '1900000000',
  overageBalanceMicros: '-123456',
}
function status(changes: Record<string, unknown> = {}) {
  return {
    userStatus: {
      userId: identity.user,
      teamId: identity.team,
      planStatus: { ...planStatus, ...changes },
      email: 'sensitive@example.test',
    },
  }
}
const keyText = 'windsurf_api_key = "synthetic.key!_token"\napi_server_url = "https://server.codeium.com"\n'
let dir: string, file: string
const auth = () =>
  [
    'File: ' + file,
    'API server: ' + endpoint,
    'User ID: ' + identity.user,
    'Team ID: ' + identity.team,
    'Plan: Pro',
  ].join('\n')
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'acp-devin-quota-'))
  vi.stubEnv('APPDATA', dir)
  vi.stubEnv('XDG_DATA_HOME', dir)
  vi.stubEnv('PATH', dir)
  await mkdir(join(dir, 'devin'))
  file = join(dir, 'devin', 'credentials.toml')
  await writeFile(file, keyText)
  version.mockResolvedValue('devin 3000.12.123 (abc)')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  await rm(dir, { recursive: true, force: true })
})
function mockHttp(body: unknown, code = 200) {
  send.mockImplementation(
    async () => new Response(JSON.stringify(body), { status: code, headers: { location: 'https://example.test' } }),
  )
}
const read = (output = auth(), env: Record<string, string> = {}, signal = new AbortController().signal) =>
  readDevinQuota({ localExecution: true } as SubprocessSeam, { ...profile, env }, output, signal)
it('matches the native identity, uses the installed CLI version, and returns no other provider fields', async () => {
  mockHttp(status())
  const result = await read()
  expect(result).toEqual({
    plan: 'Pro',
    credits: '-0.123456',
    windows: [
      { key: 'primary', minutes: 1440, resetsAt: null, remainingPercent: 0 },
      { key: 'secondary', minutes: 10080, resetsAt: 1900000000000, remainingPercent: 73.4 },
    ],
  })
  expect(send).toHaveBeenCalledOnce()
  expect(send.mock.calls[0]![0]).toBe(endpoint + '/exa.seat_management_pb.SeatManagementService/GetUserStatus')
  expect(send.mock.calls[0]![1]).toMatchObject({ method: 'POST', redirect: 'error' })
  expect(JSON.parse(send.mock.calls[0]![1].body).metadata).toMatchObject({
    ideVersion: '3000.12.123',
    apiKey: 'synthetic.key!_token',
  })
})
it('does not send credentials for another server, ambiguous identities or custom login sources', async () => {
  for (const output of [
    auth().replace(endpoint, endpoint + '.example.test'),
    auth().replace(file, file + '-other'),
    auth() + '\nUser ID: duplicate',
    auth().replace('Team ID', 'Other ID'),
  ])
    expect((await read(output)).plan).toBe('Pro')
  for (const env of [
    { HOME: dir },
    { WINDSURF_API_KEY: 'inline' },
    { DEViN_SERVER_URL: 'https://example.test' },
  ] as Record<string, string>[])
    await read(auth(), env)
  expect(version).not.toHaveBeenCalled()
  for (const input of [
    keyText + keyText,
    keyText.replace(endpoint, 'https://example.test'),
    '[other]\n' + keyText,
    'x'.repeat(65537),
  ]) {
    await writeFile(file, input)
    expect((await read()).reason).toBe('quota-failed')
  }
  expect(send).not.toHaveBeenCalled()
})
it('keeps only the current plan on redirect, malformed response, failure or a login change', async () => {
  for (const [body, code] of [
    [status(), 302],
    [{ private: 'do not surface' }, 401],
    ['x'.repeat(1024 * 1024), 200],
    [status({ planInfo: { planName: 'Max' } }), 200],
    [{ userStatus: { ...status().userStatus, userId: 'changed' } }, 200],
    [{ userStatus: { ...status().userStatus, teamId: 'changed' } }, 200],
  ] as const) {
    mockHttp(body, code)
    expect(await read()).toEqual({ plan: 'Pro', reason: 'quota-failed', credits: null, windows: [] })
  }
  expect(send).toHaveBeenCalledTimes(6)
})
it('discards an in-flight response when the native login file changes', async () => {
  send.mockImplementation(async () => {
    await writeFile(file, 'changed')
    return new Response(JSON.stringify(status()))
  })
  expect(await read()).toMatchObject({ plan: null, reason: 'quota-failed', windows: [], credits: null })
})
it('does not send a request for a cancelled read or an unrecognized CLI', async () => {
  await read(auth(), {}, AbortSignal.abort())
  version.mockResolvedValue(null)
  await read()
  expect(send).not.toHaveBeenCalled()
})
it('distinguishes omitted buckets, hidden buckets, exact zero and large balances', () => {
  for (const [raw, expected] of [
    ['0', '0.000000'],
    [1, '0.000001'],
    ['-1', '-0.000001'],
    ['1234567891234567890', '1234567891234.567890'],
    [1.3, null],
    [undefined, null],
    ['USD', null],
  ] as const) {
    expect(devinQuota(status({ overageBalanceMicros: raw }), identity)?.credits).toBe(expected)
  }
  expect(
    devinQuota(status({ planInfo: { planName: 'Pro', hideWeeklyQuota: true } }), identity)?.windows.map(
      (w) => w.minutes,
    ),
  ).toEqual([1440])
  expect(
    devinQuota(status({ planInfo: { planName: 'Max' } }), { ...identity, plan: 'Max' })?.windows.map((w) => w.minutes),
  ).toEqual([10080])
  expect(
    devinQuota(
      status({ planInfo: { planName: 'Pro', hideDailyQuota: true }, weeklyQuotaRemainingPercent: undefined }),
      identity,
    )?.windows,
  ).toEqual([])
  expect(
    devinQuota(
      status({ dailyQuotaRemainingPercent: -1, weeklyQuotaRemainingPercent: 110, overageBalanceMicros: undefined }),
      identity,
    ),
  ).toBeUndefined()
})

it('never uses native credentials for a renamed Devin launcher, even when it reports the same login', async () => {
  mockHttp(status())
  const command = process.platform === 'win32' ? 'team-devin.exe' : 'team-devin'
  const wrapper = { ...profile, command }
  const spawn = vi.fn(() => ({
    stdin: new PassThrough(),
    stdout: new PassThrough().end(auth()),
    stderr: new PassThrough().end(),
    done: Promise.resolve({ exitCode: 0, signal: null }),
    terminate: vi.fn(),
    waitForExit: async () => true,
  }))
  const reader = new AccountUsageService(
    { ok: true, seam: { spawn, resolveExecutable, localExecution: true } },
    () => new Map([['devin', wrapper]]),
  )
  try {
    expect((await reader.read('devin', false)).status).toBe('available')
    expect((await reader.read('devin', false, false, true)).status).toBe('available')
    expect(spawn).not.toHaveBeenCalled()
    expect(await reader.read('devin', true)).toEqual({
      provider: 'devin',
      status: 'ready',
      checkedAt: expect.any(Number),
      plan: 'Pro',
      credits: null,
      windows: [],
    })
    expect(spawn.mock.calls).toMatchObject([
      [
        {
          argv: [join(tmpdir(), command), 'auth', 'status', '--process-model', 'in-process'],
        },
      ],
    ])
    expect(version).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(await reader.read('devin', false, true)).toMatchObject({ plan: null, windows: [] })
  } finally {
    await reader.close()
  }
})

it('keeps a legacy passive read plan-only and lets an explicit click upgrade a pending check', async () => {
  mockHttp(status())
  const spawn = vi.fn(() => {
    const stdout = new PassThrough(),
      stderr = new PassThrough()
    stdout.end(auth())
    stderr.end()
    return {
      stdin: new PassThrough(),
      stdout,
      stderr,
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: vi.fn(),
      waitForExit: async () => true,
    }
  })
  const reader = new AccountUsageService(
    { ok: true, seam: { spawn, resolveExecutable, localExecution: true } },
    () =>
      new Map([
        ['devin', profile],
        ['other', profile],
      ]),
  )
  try {
    expect((await reader.read('devin', false)).windows).toEqual([])
    expect(send).not.toHaveBeenCalled()
    const a = reader.read('other', false),
      b = reader.read('other', true)
    expect((await b).windows.length).toBe(2)
    expect(await a).toEqual(await b)
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledOnce()
  } finally {
    await reader.close()
  }
})

it('retains the original observation time on a temporary outage and withdraws old quota on team switch or access failure', async () => {
  let output = auth()
  const spawn = vi.fn(() => {
    const stdout = new PassThrough()
    stdout.end(output)
    return {
      stdin: new PassThrough(),
      stdout,
      stderr: new PassThrough(),
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: vi.fn(),
      waitForExit: async () => true,
    }
  })
  const reader = new AccountUsageService(
    { ok: true, seam: { spawn, resolveExecutable, localExecution: true } },
    () => new Map([['devin', profile]]),
  )
  const peek = () => reader.read('devin', false, true)
  const refresh = () => reader.read('devin', true)
  try {
    mockHttp(status())
    const initial = await refresh()
    expect(await peek()).toEqual(initial)
    expect(initial.windows).toHaveLength(2)
    expect(spawn).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledOnce()
    mockHttp({}, 503)
    const stale = await refresh()
    expect(stale).toEqual({ ...initial, status: 'partial', reason: 'quota-failed', stale: true })
    expect(JSON.stringify(stale)).not.toMatch(/fixture-user|fixture-team|synthetic|sensitive/)
    expect(await peek()).toEqual(stale)
    output = auth().replace(identity.team, 'new-team')
    expect(await refresh()).toMatchObject({ windows: [], credits: null })
    expect((await peek()).status).toBe('available')
    output = auth()
    mockHttp(status())
    await refresh()
    mockHttp({}, 401)
    expect(await refresh()).toMatchObject({ windows: [], credits: null })
    expect((await peek()).status).toBe('available')
    mockHttp(status())
    await refresh()
    await writeFile(file, 'changed')
    expect((await peek()).status).toBe('available')
  } finally {
    await reader.close()
  }
})

it('uses the verified Devin endpoint for automatic reads and retains only a verified prior snapshot on temporary failure', async () => {
  const now = 1_890_000_000_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  let output = auth()
  const spawn = vi.fn(() => {
    const stdout = new PassThrough()
    stdout.end(output)
    return {
      stdin: new PassThrough(),
      stdout,
      stderr: new PassThrough(),
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: vi.fn(),
      waitForExit: async () => true,
    }
  })
  const reader = new AccountUsageService(
    { ok: true, seam: { spawn, localExecution: true, resolveExecutable } },
    () =>
      new Map([
        ['devin', profile],
        ['override', { ...profile, env: { DEVIN_API_KEY: 'test' } }],
      ]),
  )
  const automatic = () => reader.read('devin', false, false, true)
  const absent = { provider: 'devin', status: 'available', checkedAt: null, plan: null, credits: null, windows: [] }
  try {
    expect(await reader.read('override', false, false, true)).toEqual(absent)
    expect(spawn).not.toHaveBeenCalled()
    mockHttp(status())
    const [first, second] = await Promise.all([automatic(), automatic()])
    expect(first).toEqual(second)
    expect(first).toMatchObject({
      provider: 'devin',
      checkedAt: now,
      plan: 'Pro',
      credits: '-0.123456',
      windows: [{ remainingPercent: 0 }, { remainingPercent: 73.4 }],
    })
    expect(await automatic()).toEqual(first)
    expect(spawn).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0]).toBe(endpoint + '/exa.seat_management_pb.SeatManagementService/GetUserStatus')
    clock.mockReturnValue(now + ACCOUNT_AUTO_REFRESH_MS)
    mockHttp({}, 503)
    const stale = await automatic()
    expect(stale).toEqual({ ...first, status: 'partial', reason: 'quota-failed', stale: true })
    expect(await automatic()).toEqual(stale)
    expect(send).toHaveBeenCalledTimes(2)
    mockHttp({}, 401)
    await reader.read('devin', true)
    expect(await automatic()).toEqual(absent)
    expect(send).toHaveBeenCalledTimes(3)
    await writeFile(file, keyText + '\n')
    output = auth().replace(identity.team, 'unverified')
    mockHttp(status())
    expect(await automatic()).toEqual(absent)
    expect(await reader.read('devin', false, true)).toEqual(absent)
    expect(send).toHaveBeenCalledTimes(4)
    await writeFile(file, keyText)
    output = auth().replace(endpoint, 'https://other.example.test')
    expect(await automatic()).toEqual(absent)
    expect(send).toHaveBeenCalledTimes(4)
    expect(spawn).toHaveBeenCalledTimes(5)
  } finally {
    clock.mockRestore()
    await reader.close()
  }
})
