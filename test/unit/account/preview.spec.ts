import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  ACCOUNT_AUTO_REFRESH_MS,
  ACCOUNT_PREVIEW_TTL_MS,
  accountPreviewExpiresAt,
} from '../../../src/contract/account-usage.ts'
import type { AcpAgentConfig } from '../../../src/contract/agent-config.ts'
import { AccountUsageService } from '../../../src/remote/account/service.ts'

beforeEach(() => {
  vi.stubEnv('PATH', tmpdir())
  for (const key of ['DEFAULT_AUTH_REQUEST', 'MODEL_PROVIDER', 'CODEX_CONFIG']) vi.stubEnv(key, undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function account() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-account-preview-'))
  const login = join(home, 'auth.json')
  const config = join(home, 'config.toml')
  // The Host can observe revisions without reading or parsing these files.
  await writeFile(login, 'fixture-empty-auth')
  const state = {
    generation: 'first',
    codexHome: home as string | undefined,
    store: 'file',
    account: { type: 'chatgpt', planType: 'enterprise', email: 'private@example.test' } as object | null,
    usage: {
      rateLimits: { primary: { windowDurationMins: 300, usedPercent: 100 }, individualLimit: { remainingPercent: 88 } },
    } as object | null,
    pause: undefined as (() => Promise<void>) | undefined,
  }
  const methods: string[] = []
  const spawn = vi.fn(() => {
    const stdin = new PassThrough(),
      stdout = new PassThrough(),
      stderr = new PassThrough()
    stdin.on('data', async (chunk) => {
      const { method, id } = JSON.parse(String(chunk))
      methods.push(method)
      if (id === undefined) return
      if (method === 'account/rateLimits/read') await state.pause?.()
      const result =
        method === 'account/read'
          ? { account: state.account, requiresOpenaiAuth: true }
          : method === 'account/rateLimits/read'
            ? state.usage
            : method === 'config/read'
              ? { config: { cli_auth_credentials_store: state.store, private: 'private-config' } }
              : { codexHome: state.codexHome }
      stdout.write(JSON.stringify({ id, result }) + '\n')
    })
    return {
      stdin,
      stdout,
      stderr,
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: vi.fn(),
      waitForExit: async () => true,
    }
  })
  const profile: AcpAgentConfig = { name: 'Codex', command: 'codex-acp', args: [], env: { CODEX_HOME: home } }
  const profiles = new Map([
    ['work', profile],
    ['personal', profile],
  ])
  const service = new AccountUsageService(
    { ok: true, seam: { spawn, localExecution: true, resolveExecutable: async (name) => join(tmpdir(), name) } },
    () => profiles,
    process.platform,
    () => ({ 'acp-work': state.generation }),
  )
  onTestFinished(async () => {
    await service.close()
    await rm(home, { recursive: true, force: true })
  })
  const peek = (id = 'work') => service.read(id, false, true)
  const refresh = (authorize?: () => void) => service.read('work', true, false, false, authorize)
  const automatic = (authorize?: () => void) => service.read('work', false, false, true, authorize)
  function suspend() {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    state.pause = () => {
      started.resolve()
      return finish.promise
    }
    return { started: started.promise, resume: () => finish.resolve() }
  }
  return { state, login, config, profiles, profile, spawn, methods, peek, refresh, automatic, suspend }
}

const absent = { status: 'available', checkedAt: null, provider: 'codex', plan: null, credits: null, windows: [] }

const manualMetadata = { ...absent, manualCheckId: expect.any(String) }

it('uses the configured Codex launcher for automatic checks and invalidates previews on replacement', async () => {
  const f = await account()
  const command = process.platform === 'win32' ? 'team-agent.exe' : 'team-agent'
  f.profiles.set('work', { ...f.profile, runtime: 'codex', command, autoRefreshAccount: true })
  const result = await f.automatic()
  expect(result).toMatchObject({ status: 'ready', provider: 'codex', plan: 'enterprise' })
  expect(result.manualCheckId).toBeUndefined()
  expect(f.spawn.mock.calls).toMatchObject([[{ argv: [join(tmpdir(), command), 'cli', 'app-server'] }]])
  expect(await f.peek()).toEqual(result)
  expect(await f.automatic()).toEqual(result)
  expect(f.spawn).toHaveBeenCalledOnce()
  f.profiles.set('work', f.profile)
  expect(await f.peek()).toEqual(absent)
})

it('refuses both automatic and explicit checks when an absolute wrapper can resolve a different CLI in the temporary directory', async () => {
  const f = await account()
  const command = join(tmpdir(), process.platform === 'win32' ? 'team.exe' : 'team')
  f.profiles.set('work', { ...f.profile, runtime: 'codex', command, autoRefreshAccount: true })
  vi.stubEnv('PATH', '.')
  expect(await f.automatic()).toMatchObject({ status: 'unsupported' })
  expect(await f.refresh()).toMatchObject({ status: 'unsupported' })
  expect(f.spawn).not.toHaveBeenCalled()
})

it('requires opt-in for automatic wrapper launches and discards values as soon as it is revoked', async () => {
  const f = await account()
  const custom = { ...f.profile, runtime: 'codex' as const, command: 'team-agent' }
  f.profiles.set('work', custom)
  expect(await f.automatic()).toEqual(absent)
  expect(f.spawn).not.toHaveBeenCalled()
  expect(await f.refresh()).toMatchObject({ plan: 'enterprise' })
  expect(await f.peek()).toEqual(absent)
  f.profiles.set('work', { ...custom, autoRefreshAccount: true })
  expect(await f.automatic()).toMatchObject({ plan: 'enterprise' })
  expect((await f.peek()).windows).toHaveLength(2)
  f.profiles.set('work', custom)
  expect(await f.peek()).toEqual(absent)
  expect(await f.automatic()).toEqual(absent)
  expect(f.spawn).toHaveBeenCalledTimes(2)
})

it.each([true, false])(
  'supersedes a slow wrapper read after a switch inside the launcher (auto %s)',
  async (autoRefreshAccount) => {
    const f = await account()
    f.profiles.set('work', { ...f.profile, runtime: 'codex', command: 'team-agent', autoRefreshAccount })
    const hold = f.suspend()
    const previous = f.refresh()
    await hold.started
    try {
      f.state.account = { type: 'apiKey' }
      expect(await f.refresh()).toMatchObject({ reason: 'codex-api-key', plan: null, windows: [] })
      expect(f.spawn).toHaveBeenCalledTimes(2)
    } finally {
      hold.resume()
    }
    expect(await previous).toEqual({ ...absent, status: 'unavailable' })
    expect((await f.peek()).windows).toEqual([])
  },
)

it('discards an in-flight automatic result after the user withdraws launcher consent', async () => {
  const f = await account()
  const custom = { ...f.profile, runtime: 'codex' as const, command: 'team-agent' }
  f.profiles.set('work', { ...custom, autoRefreshAccount: true })
  const hold = f.suspend()
  const pending = f.automatic()
  await hold.started
  f.profiles.set('work', custom)
  hold.resume()
  expect(await pending).toMatchObject({ status: 'unsupported', windows: [] })
  expect(await f.peek()).toEqual(absent)
  expect(await f.automatic()).toEqual(absent)
  expect(f.spawn).toHaveBeenCalledOnce()
})

it.each(['other', 'missing'])('keeps a launcher with a %s Codex home manual and private', async (mode) => {
  const f = await account()
  f.profiles.set('work', { ...f.profile, runtime: 'codex', command: 'team-agent', autoRefreshAccount: true })
  f.state.codexHome = mode === 'other' ? join(tmpdir(), 'another-home') : undefined
  expect(await f.automatic()).toEqual(absent)
  expect(f.methods).toEqual(['initialize', 'initialized'])
  expect(await f.refresh()).toMatchObject({ plan: 'enterprise', manualCheckId: expect.any(String) })
  expect(await f.peek()).toEqual(manualMetadata)
})

it('discards a late launcher response after a profile switch', async () => {
  const f = await account()
  f.profiles.set('work', { ...f.profile, runtime: 'codex', command: 'team-agent' })
  const hold = f.suspend()
  const previous = f.refresh()
  await hold.started
  f.profiles.set('work', f.profile)
  hold.resume()
  expect(await previous).toMatchObject({ status: 'unsupported' })
  expect(await f.peek()).toEqual(absent)
})

it('keeps a keyring check private when a sibling composer reaches its five-minute tick', async () => {
  const f = await account()
  f.state.store = 'keyring'
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const first = await f.refresh()
  clock.mockReturnValue(now + ACCOUNT_AUTO_REFRESH_MS)
  expect(await f.automatic()).toEqual(absent)
  expect(await f.peek()).toEqual({ ...absent, manualCheckId: first.manualCheckId })
  expect(f.spawn).toHaveBeenCalledOnce()
  clock.mockReturnValue(now + ACCOUNT_PREVIEW_TTL_MS)
  expect(await f.automatic()).toEqual(absent)
  expect(await f.peek()).toEqual(absent)
  expect(f.spawn).toHaveBeenCalledTimes(2)
})

it('invalidates manual checks on another lookup, sign-in changes, profile replacement and expiry', async () => {
  const f = await account()
  f.state.store = 'keyring'
  const first = await f.refresh()
  expect(first.manualCheckId).toEqual(expect.any(String))
  expect(await f.peek()).toEqual({ ...absent, manualCheckId: first.manualCheckId })
  const second = await f.refresh()
  expect(second.manualCheckId).not.toBe(first.manualCheckId)
  expect(await f.peek()).toEqual({ ...absent, manualCheckId: second.manualCheckId })
  await writeFile(f.config, 'new-source')
  expect(await f.peek()).toEqual(absent)
  await f.refresh()
  f.state.generation = 'different'
  expect(await f.peek()).toEqual(absent)
  const view = await f.refresh()
  vi.spyOn(Date, 'now').mockReturnValue(accountPreviewExpiresAt(view))
  expect(await f.peek()).toEqual(absent)
  expect(f.spawn).toHaveBeenCalledTimes(4)
})

it('previews a verified account without waiting for a refresh or starting another CLI', async () => {
  const f = await account()
  expect(await f.peek()).toEqual(absent)
  expect(f.spawn).not.toHaveBeenCalled()
  const first = await f.refresh()
  expect(first).toMatchObject({
    status: 'ready',
    plan: 'enterprise',
    windows: [{ remainingPercent: 0 }, { scope: 'seat', remainingPercent: 88 }],
  })
  expect(JSON.stringify(first)).not.toContain('private')
  expect(f.methods).toEqual(['initialize', 'initialized', 'account/read', 'account/rateLimits/read', 'config/read'])
  expect(await f.peek('personal')).toEqual(absent)
  expect(await f.peek()).toEqual(first)
  expect(f.spawn).toHaveBeenCalledOnce()
  const hold = f.suspend()
  const update = f.refresh()
  await hold.started
  try {
    expect(await f.peek()).toEqual(first)
    f.state.usage = { rateLimits: { primary: { usedPercent: 0 } } }
  } finally {
    hold.resume()
  }
  const next = await update
  expect(next.windows).toMatchObject([{ remainingPercent: 100 }])
  expect(await f.peek()).toEqual(next)
  expect(f.spawn).toHaveBeenCalledTimes(2)
})

it.each(['file', 'config', 'generation', 'profile', 'removal'] as const)(
  'withdraws a preview immediately on a %s change',
  async (change) => {
    const f = await account()
    await f.refresh()
    expect((await f.peek()).windows).toHaveLength(2)
    if (change === 'file') {
      await writeFile(f.login + '.new', 'another-login')
      await rename(f.login + '.new', f.login)
    } else if (change === 'config') await writeFile(f.config, 'config-placeholder')
    else if (change === 'generation') f.state.generation = 'second'
    else if (change === 'profile') f.profiles.set('work', { ...f.profile, env: { ...f.profile.env, LANG: 'C' } })
    else f.profiles.delete('work')
    expect(await f.peek()).toMatchObject({
      status: change === 'removal' ? 'unsupported' : 'available',
      plan: null,
      windows: [],
    })
    expect(f.spawn).toHaveBeenCalledOnce()
  },
)

it.each(['keyring', 'auto', 'ephemeral', 'unrecognized'])(
  'does not trust an old file alongside %s credentials',
  async (store) => {
    const f = await account()
    f.state.store = store
    expect((await f.refresh()).windows).toHaveLength(2)
    expect(await f.peek()).toEqual(manualMetadata)
  },
)

it('discards a result when the login changes during the request', async () => {
  const f = await account()
  const hold = f.suspend()
  const update = f.refresh()
  await hold.started
  try {
    await writeFile(f.login, 'replacement-login')
  } finally {
    hold.resume()
  }
  expect(await update).toMatchObject({ status: 'unavailable', plan: null, windows: [] })
  expect(await f.peek()).toEqual(absent)
})

it('withdraws the snapshot at a window reset, clock rollback or hard limit', async () => {
  const f = await account()
  const now = 1_900_000_000_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const first = await f.refresh()
  expect(accountPreviewExpiresAt(first)).toBe(now + ACCOUNT_PREVIEW_TTL_MS)
  clock.mockReturnValue(now + ACCOUNT_PREVIEW_TTL_MS)
  expect(await f.peek()).toEqual(absent)
  clock.mockReturnValue(now)
  f.state.usage = {
    rateLimits: {
      primary: { usedPercent: 5, resetsAt: now / 1000 + 1 },
      secondary: { usedPercent: 11, resetsAt: now / 1000 + 1800 },
    },
  }
  const next = await f.refresh()
  expect(accountPreviewExpiresAt(next)).toBe(now + 1000)
  clock.mockReturnValue(now + 1000)
  expect(await f.peek()).toEqual(absent)
  await f.refresh()
  clock.mockReturnValue(now - 100)
  expect(await f.peek()).toEqual(absent)
})

it.each(['signed-out', 'api-key', 'missing', 'failed'])(
  'does not blend a previous plan or seat into a %s response',
  async (change) => {
    const f = await account()
    await f.refresh()
    if (change === 'signed-out') f.state.account = null
    if (change === 'api-key') f.state.account = { type: 'apiKey' }
    if (change === 'missing') f.state.usage = { rateLimits: {} }
    if (change === 'failed') f.state.usage = null
    expect((await f.refresh()).windows).toEqual([])
    expect(await f.peek()).toEqual(change === 'missing' || change === 'failed' ? manualMetadata : absent)
  },
)

it('does not reuse files for an explicitly injected credential', async () => {
  const f = await account()
  f.profiles.set('work', { ...f.profile, env: { ...f.profile.env, OPENAI_API_KEY: 'fixture' } })
  await f.refresh()
  expect(f.methods).not.toContain('config/read')
  expect(await f.peek()).toEqual(manualMetadata)
})

it('keeps a valid weekly and personal limit when a freshly read short period has already reset', async () => {
  const f = await account()
  f.state.usage = {
    rateLimits: {
      primary: { windowDurationMins: 300, usedPercent: 0, resetsAt: Math.floor(Date.now() / 1000) - 30 },
      secondary: { windowDurationMins: 10080, usedPercent: 23 },
      individualLimit: { remainingPercent: 0 },
    },
  }
  const automatic = f.automatic()
  const explicit = f.refresh()
  expect(await automatic).toEqual(absent)
  expect(await explicit).toMatchObject({
    status: 'partial',
    reason: 'window-expired',
    windows: [
      { key: 'secondary', remainingPercent: 77 },
      { scope: 'seat', remainingPercent: 0 },
    ],
  })
  expect(await f.peek()).toEqual(manualMetadata)
})

it('shares a cold automatic lookup, verifies the store first and lets a click bypass the five-minute cache', async () => {
  const f = await account()
  const now = 1_900_000_000_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const hold = f.suspend()
  const first = f.automatic()
  await hold.started
  const second = f.automatic()
  const click = f.refresh()
  try {
    expect(await f.peek()).toEqual(absent)
  } finally {
    hold.resume()
  }
  const result = await first
  expect(await second).toEqual(result)
  expect(await click).toEqual(result)
  expect(result).toMatchObject({
    status: 'ready',
    checkedAt: now,
    windows: [{ remainingPercent: 0 }, { scope: 'seat', remainingPercent: 88 }],
  })
  expect(f.methods).toEqual(['initialize', 'initialized', 'config/read', 'account/read', 'account/rateLimits/read'])
  expect(await f.peek()).toEqual(result)
  clock.mockReturnValue(now + ACCOUNT_AUTO_REFRESH_MS - 1)
  expect(await f.automatic()).toEqual(result)
  expect(f.spawn).toHaveBeenCalledOnce()
  clock.mockReturnValue(now + ACCOUNT_AUTO_REFRESH_MS)
  f.state.usage = { rateLimits: { primary: { usedPercent: 31 } } }
  expect((await f.automatic()).windows).toMatchObject([{ remainingPercent: 69 }])
  expect(f.spawn).toHaveBeenCalledTimes(2)
  f.state.usage = { rateLimits: { primary: { usedPercent: 10 } } }
  const cached = f.automatic()
  const forced = f.refresh()
  expect((await cached).windows).toMatchObject([{ remainingPercent: 69 }])
  expect((await forced).windows).toMatchObject([{ remainingPercent: 90 }])
  expect(f.spawn).toHaveBeenCalledTimes(3)
})

it.each(['keyring', 'auto', 'ephemeral', 'unknown'])(
  'does not query a %s login automatically and cools down failed attempts',
  async (store) => {
    const f = await account()
    const now = 1_900_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    f.state.store = store
    expect(await f.automatic()).toEqual(absent)
    expect(await f.peek()).toEqual(absent)
    expect(f.methods).toEqual(['initialize', 'initialized', 'config/read'])
    clock.mockReturnValue(now + ACCOUNT_AUTO_REFRESH_MS - 1)
    expect(await f.automatic()).toEqual(absent)
    expect(f.spawn).toHaveBeenCalledOnce()
    clock.mockReturnValue(now + ACCOUNT_AUTO_REFRESH_MS)
    expect(await f.automatic()).toEqual(absent)
    expect(f.spawn).toHaveBeenCalledTimes(2)
    const explicit = f.refresh()
    const joined = f.automatic()
    expect((await explicit).windows).toHaveLength(2)
    expect(await joined).toEqual(absent)
    expect(f.spawn).toHaveBeenCalledTimes(3)
    f.state.store = 'file'
    await writeFile(f.config, 'new-source')
    expect((await f.automatic()).windows).toHaveLength(2)
    expect(f.spawn).toHaveBeenCalledTimes(4)
  },
)

it('never starts an automatic CLI with missing login evidence, explicit tokens or a redirected account source', async () => {
  const f = await account()
  for (const env of [{ OPENAI_API_KEY: 'fixture' }, { CODEX_PATH: join(tmpdir(), 'other', 'codex') }] as Record<
    string,
    string
  >[]) {
    f.profiles.set('work', { ...f.profile, env: { ...f.profile.env, ...env } })
    expect(await f.automatic()).toEqual(absent)
  }
  f.profiles.set('work', f.profile)
  await rm(f.login)
  expect(await f.automatic()).toEqual(absent)
  expect(f.spawn).not.toHaveBeenCalled()
})

it('never fetches automatic limits after revoked authority or after a change to the login while checking it', async () => {
  const f = await account()
  await expect(
    f.automatic(() => {
      if (f.methods.includes('config/read')) throw new Error('test access revoked')
    }),
  ).rejects.toThrow('test access revoked')
  expect(f.methods).not.toContain('account/read')
  expect(f.methods).not.toContain('account/rateLimits/read')
  expect(await f.peek()).toEqual(absent)
  const hold = f.suspend()
  const update = f.automatic()
  await hold.started
  try {
    await writeFile(f.login, 'replacement login during lookup')
  } finally {
    hold.resume()
  }
  expect(await update).toEqual(absent)
  expect(await f.peek()).toEqual(absent)
})

it('does not launch a manual retry for a second caller revoked while joining an automatic lookup', async () => {
  const f = await account()
  f.state.store = 'keyring'
  let allowed = true
  const automatic = f.automatic()
  const manual = f.refresh(() => {
    if (!allowed) throw new Error('manual access revoked')
  })
  allowed = false
  const denied = expect(manual).rejects.toThrow('manual access revoked')
  expect(await automatic).toEqual(absent)
  await denied
  expect(f.spawn).toHaveBeenCalledOnce()
  expect(f.methods).toEqual(['initialize', 'initialized', 'config/read'])
})

it('ignores the five-minute cache after a reset, a registration change or a different login', async () => {
  const f = await account()
  const now = 1_900_000_000_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  f.state.usage = { rateLimits: { primary: { usedPercent: 10, resetsAt: now / 1000 + 10 } } }
  expect((await f.automatic()).windows).toMatchObject([{ remainingPercent: 90 }])
  clock.mockReturnValue(now + 10_000)
  f.state.usage = { rateLimits: { primary: { usedPercent: 0 } } }
  expect((await f.automatic()).windows).toMatchObject([{ remainingPercent: 100 }])
  f.state.generation = 'second'
  f.state.usage = { rateLimits: { primary: { usedPercent: 42 } } }
  expect((await f.automatic()).windows).toMatchObject([{ remainingPercent: 58 }])
  await writeFile(f.login, 'changed-login')
  f.state.account = { type: 'apiKey' }
  expect(await f.automatic()).toEqual(absent)
  expect(await f.peek()).toEqual(absent)
  expect(f.spawn).toHaveBeenCalledTimes(4)
})
