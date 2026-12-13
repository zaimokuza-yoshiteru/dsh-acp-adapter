import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { ACCOUNT_PREVIEW_TTL_MS, accountPreviewExpiresAt } from '../../../src/contract/account-usage.ts'
import type { AcpAgentConfig } from '../../../src/contract/agent-config.ts'
import { AccountUsageService } from '../../../src/remote/account/service.ts'

beforeEach(() => {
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
              : {}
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
    { ok: true, seam: { spawn, localExecution: true, resolveExecutable: vi.fn() } },
    () => profiles,
    process.platform,
    () => ({ 'acp-work': state.generation }),
  )
  onTestFinished(async () => {
    await service.close()
    await rm(home, { recursive: true, force: true })
  })
  const peek = (id = 'work') => service.read(id, false, true)
  const refresh = () => service.read('work', true)
  function suspend() {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    state.pause = () => {
      started.resolve()
      return finish.promise
    }
    return { started: started.promise, resume: () => finish.resolve() }
  }
  return { state, login, config, profiles, profile, spawn, methods, peek, refresh, suspend }
}

const absent = { status: 'available', checkedAt: null, provider: 'codex', plan: null, credits: null, windows: [] }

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
    expect(await f.peek()).toEqual(absent)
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
    expect(await f.peek()).toEqual(absent)
  },
)

it('does not reuse files for an explicitly injected credential', async () => {
  const f = await account()
  f.profiles.set('work', { ...f.profile, env: { ...f.profile.env, OPENAI_API_KEY: 'fixture' } })
  await f.refresh()
  expect(f.methods).not.toContain('config/read')
  expect(await f.peek()).toEqual(absent)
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
  expect(await f.refresh()).toMatchObject({
    status: 'partial',
    reason: 'window-expired',
    windows: [
      { key: 'secondary', remainingPercent: 77 },
      { scope: 'seat', remainingPercent: 0 },
    ],
  })
  expect(await f.peek()).toEqual(absent)
})
