import { PassThrough } from 'node:stream'
import { lstat } from 'node:fs/promises'
import { request } from 'node:http'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AcpAgentConfig } from '../../../src/contract/agent-config.ts'
import { accountUsageProvider } from '../../../src/contract/account-usage.ts'
import { agyUsageFields, codexFields, devinPlan } from '../../../src/remote/account/fields.ts'
import { MACOS_ACCOUNT_SANDBOX } from '../../../src/remote/account/antigravity.ts'
import { AccountUsageService } from '../../../src/remote/account/service.ts'
import type {
  AcpAccountTerminalSpec,
  AcpSubprocessSpawnSpec,
  SubprocessSeam,
} from '../../../src/runtime/process/subprocess.ts'

const devin: AcpAgentConfig = { name: 'My agent', command: 'devin', args: ['acp'], env: {}, runtime: 'devin' }
const agy: AcpAgentConfig = { ...devin, command: '/custom/bin/agy', runtime: 'antigravity' }
const agyLaunchers = ['win32', 'linux', 'darwin'].flatMap((platform) =>
  ['agy', 'team-agy'].map((file) => ({ platform, file })),
)

function service(profiles: Map<string, AcpAgentConfig>, methods: Partial<SubprocessSeam> = {}, platform = 'darwin') {
  const bin = platform === 'win32' ? 'C:/Tools' : '/opt/bin'
  for (const key of ['PATH', 'HOME', 'USERPROFILE']) vi.stubEnv(key, bin)
  onTestFinished(() => void vi.unstubAllEnvs())
  return new AccountUsageService(
    {
      ok: true,
      seam: { localExecution: true, spawn: vi.fn(), resolveExecutable: async (cmd) => bin + '/' + cmd, ...methods },
    },
    () => profiles,
    platform,
  )
}

function pipes(output = new PassThrough(), stdin = new PassThrough()) {
  return {
    stdin,
    stdout: output,
    stderr: new PassThrough(),
    done: Promise.resolve({ exitCode: 0, signal: null }),
    waitForExit: vi.fn(async () => true),
    terminate: vi.fn(),
  }
}

function cliOutput(stdout: string, stderr = '', exitCode = 0) {
  const handle = pipes()
  handle.stdout.end(stdout)
  handle.stderr.end(stderr)
  return { ...handle, done: Promise.resolve({ exitCode, signal: null }) }
}

function agyReader(headlessBuckets?: object[]) {
  let started = Promise.withResolvers<AcpAccountTerminalSpec>()
  const terminal = { output: new PassThrough(), done: new Promise<never>(() => {}), terminate: vi.fn(async () => {}) }
  const reader = service(new Map([['agy', agy]]), {
    resolveExecutable: async (cmd) => cmd,
    spawn: ({ argv }) =>
      argv[1] === '--version'
        ? cliOutput(headlessBuckets ? '1.5.25' : '1.5.21')
        : cliOutput(
            JSON.stringify({
              status: 'SUCCESS',
              command: { name: 'usage', data: { groups: [{ buckets: headlessBuckets }] } },
            }),
          ),
    spawnTerminal: async (spec) => {
      started.resolve(spec)
      return terminal
    },
  })
  onTestFinished(() => reader.close())
  const open = async () => {
    started = Promise.withResolvers<AcpAccountTerminalSpec>()
    const reading = reader.read('agy', true)
    const spec = await Promise.race([
      started.promise,
      reading.then((result) => {
        throw new Error('Terminal allocation failed: ' + result.status)
      }),
    ])
    const socketPath = JSON.parse(spec.argv[5]!).statusLine.command.match(/--unix-socket (\S+) /)?.[1]
    expect(socketPath).toBe(spec.cwd + '/status.sock')
    const report = (data: object) =>
      new Promise<void>((resolve, reject) => {
        const req = request({ socketPath, path: '/', method: 'POST' }, (res) => {
          res.resume()
          res.on('end', resolve)
        })
        req.on('error', reject)
        req.end(JSON.stringify(data))
      })
    return { reading, spec, report }
  }
  return { reader, terminal, open }
}

describe('Agent account reads', () => {
  it('uses the bound runtime for renamed launchers', () => {
    const alias = { command: 'team-agent', args: [], env: {} }
    const codex = { ...alias, runtime: 'codex' as const }
    expect(accountUsageProvider('work', codex)).toBe('codex')
    expect(accountUsageProvider('work', { ...codex, command: 'C:/Tools/team-agent.cmd' }, 'win32')).toBe('codex')
    expect(accountUsageProvider('claude', { ...alias, command: 'team-agent.cmd' }, 'win32')).toBe('claude')
    expect(accountUsageProvider('claude', { ...alias, command: 'team-agent.cmd' }, 'linux')).toBeUndefined()
    expect(accountUsageProvider('work', alias)).toBeUndefined()
    expect(accountUsageProvider('codex', alias)).toBe('codex')
    expect(accountUsageProvider('codex', { ...alias, runtime: 'claude' })).toBe('claude')
    for (const runtime of ['devin', 'antigravity'] as const)
      expect(accountUsageProvider('work', { ...alias, runtime, args: ['acp'] })).toBe(runtime)
    expect(accountUsageProvider('work', codex, 'linux', {}, 'files')).toBeUndefined()
    for (const command of [
      '',
      'C:team-agent',
      'npx',
      'NPX.CMD',
      '/bin/uvx',
      'node.exe',
      'codex',
      'team-agent.bat',
      'team-agent.ps1',
    ])
      expect(accountUsageProvider('work', { ...codex, command })).toBeUndefined()
    expect(accountUsageProvider('work', { ...codex, command: 'team-agent --flag' })).toBeUndefined()
    expect(accountUsageProvider('work', { ...codex, command: './team-agent' })).toBeUndefined()
    expect(accountUsageProvider('work', { ...codex, args: ['--custom'] })).toBeUndefined()
    expect(accountUsageProvider('work', { ...codex, env: { CODEX_CONFIG: '{}' } })).toBeUndefined()
  })

  it('checks the inner Codex executable even when the standard launcher is absolute', () => {
    const query = (platform: string, CODEX_PATH: string, PATH: string) =>
      accountUsageProvider(
        'codex',
        {
          command: platform === 'win32' ? 'C:/My Tools/codex-acp.exe' : '/opt/codex-acp',
          args: [],
          env: { CODEX_PATH, PATH },
        },
        platform,
      )
    expect(query('linux', 'codex', '/bin:/opt/bin')).toBe('codex')
    for (const path of ['/bin:', './bin:/bin', '']) expect(query('linux', 'codex', path)).toBeUndefined()
    expect(query('linux', '/opt/bin/codex', '.')).toBe('codex')
    expect(query('win32', 'codex.exe', 'C:/Tools')).toBeUndefined()
    expect(query('win32', 'C:/Program Files/codex.exe', 'C:/Tools')).toBeUndefined()
    expect(query('win32', 'C:/Tools/codex.exe', '.')).toBe('codex')
  })

  it.each([
    ['linux', '/opt/team', '/bin:/usr/bin', './bin:/usr/bin'],
    ['darwin', '/opt/team', '/bin:/usr/bin', '/bin:'],
    ['win32', 'C:/My Tools/team.exe', 'C:/Tools;D:/bin', 'C:/Tools;.'],
  ] as const)(
    'requires a stable search path for commands forwarded by absolute wrappers on %s',
    (os, command, safe, unsafe) => {
      const inherited = { PATH: unsafe }
      for (const runtime of ['codex', 'devin', 'claude', 'antigravity'] as const) {
        const args = runtime === 'devin' || runtime === 'antigravity' ? ['acp'] : []
        const config = { command, args, runtime, env: {} }
        expect(accountUsageProvider('work', config, os, inherited)).toBeUndefined()
        expect(accountUsageProvider('work', { ...config, env: { PATH: unsafe } }, os, { PATH: safe })).toBeUndefined()
        expect(accountUsageProvider('work', { ...config, env: { PATH: safe } }, os, inherited)).toBe(runtime)
        expect(accountUsageProvider('work', config, os, inherited, 'launch')).toBe(runtime)
      }
    },
  )

  it('accepts explicit local CLI launches and declines unsupported contexts', async () => {
    const codex = { ...devin, runtime: 'codex' as const, command: 'codex-acp', args: [] }
    expect(accountUsageProvider('custom', codex)).toBe('codex')
    expect(
      accountUsageProvider('custom', { ...codex, env: { CODEX_HOME: '.project-login' } }, 'darwin'),
    ).toBeUndefined()
    expect(accountUsageProvider('custom', { ...codex, env: { CODEX_PATH: './bin/codex' } }, 'darwin')).toBeUndefined()
    expect(accountUsageProvider('custom', codex, 'linux', { PATH: '/bin', MODEL_PROVIDER: 'org' })).toBeUndefined()
    expect(
      accountUsageProvider('custom', { ...codex, env: { model_provider: '' } }, 'win32', {
        PATH: 'C:/Tools',
        MODEL_PROVIDER: 'enterprise',
      }),
    ).toBe('codex')
    expect(accountUsageProvider('custom', { ...codex, env: { model_provider: 'enterprise' } }, 'win32')).toBeUndefined()
    const { runtime: _runtime, ...manual } = devin
    expect(accountUsageProvider('manual', manual)).toBe('devin')
    expect(accountUsageProvider('manual', { ...manual, command: 'codex-acp', args: [] })).toBe('codex')
    expect(accountUsageProvider('kimi', manual)).toBeUndefined()
    expect(
      accountUsageProvider('custom', { ...codex, env: { DEFAULT_AUTH_REQUEST: 'alternate-login' } }),
    ).toBeUndefined()
    expect(accountUsageProvider('custom', { ...devin, args: ['acp', '--cloud'] })).toBeUndefined()
    expect(accountUsageProvider('custom', { ...devin, command: './devin' })).toBeUndefined()
    expect(accountUsageProvider('custom', { ...agy, command: 'agy-acp' })).toBeUndefined()
    expect(accountUsageProvider('custom', { ...agy, args: ['acp', '--stdio'] }, 'darwin')).toBe('antigravity')
    expect(accountUsageProvider('custom', { ...agy, args: ['acp', '--login'] }, 'darwin')).toBeUndefined()
    const remote = new AccountUsageService(
      { ok: true, seam: { spawn: vi.fn(), resolveExecutable: vi.fn() } },
      () => new Map([['custom', { ...devin, env: { PATH: '//test/bin' } }]]),
    )
    expect(await remote.read('custom', true)).toMatchObject({
      status: 'unsupported',
      reason: 'local-only',
      checkedAt: null,
      plan: null,
      windows: [],
    })
  })

  it.each(agyLaunchers)('reads Antigravity quota on demand via $file on $platform', async ({ platform, file }) => {
    const command = platform === 'win32' ? 'C:\\Program Files\\Agy\\' + file + '.exe' : '/opt/bin/' + file
    const resetTime = new Date(Date.now() + 86400000).toISOString()
    const profile = { ...agy, command: file, env: { GEMINI_HOME: 'user-profile' } }
    const body = {
      status: 'SUCCESS',
      response: 'account identity must stay private',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              buckets: [
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: '1970-01-01T00:00:00Z' },
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.65, reset_time: resetTime },
                { id: 'count-only', remaining_amount: 12 },
                { id: 'tiny', remaining_fraction: 0.00001 },
                { id: 'empty' },
                { id: 'invalid', remaining_amount: -3 },
                { id: 'gemini-5h', remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    }
    const spawn = vi
      .fn()
      .mockImplementationOnce(() => cliOutput('1.5.25\r\n'))
      .mockImplementationOnce(() => cliOutput(JSON.stringify(body)))
    const resolveExecutable = vi.fn(async () => command)
    const reader = service(new Map([['custom', profile]]), { spawn, resolveExecutable }, platform)
    expect(await reader.read('custom', false)).toMatchObject({ status: 'available', checkedAt: null })
    expect(await reader.read('custom', false, false, true)).toMatchObject({ status: 'available', checkedAt: null })
    expect(resolveExecutable).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
    expect(await reader.read('custom', true)).toEqual({
      provider: 'antigravity',
      checkedAt: expect.any(Number),
      status: 'ready',
      plan: null,
      credits: null,
      windows: [
        { key: 'gemini-5h', minutes: 300, remainingPercent: 0, resetsAt: null },
        { key: '3p-weekly', minutes: 10080, remainingPercent: 65, resetsAt: Date.parse(resetTime) },
        { key: 'count-only', minutes: null, remainingPercent: null, remainingCount: 12, resetsAt: null },
        { key: 'tiny', minutes: null, remainingPercent: 0.001, resetsAt: null },
      ],
    })
    expect(resolveExecutable).toHaveBeenCalledOnce()
    expect(spawn.mock.calls.map(([spec]) => spec.argv)).toEqual([
      [command, '--version'],
      [command, 'usage', '--json'],
    ])
    expect(spawn.mock.calls.map(([spec]) => spec.env)).toEqual([profile.env, profile.env])
    expect(await reader.read('custom', false, true)).toMatchObject({ plan: null, windows: [] })
    await reader.close()
  })

  it.each([
    ['1.5.21', '', 'unavailable', 'cli-upgrade', 1],
    ['unrecognized version', '', 'unavailable', undefined, 1],
    ['1.5.25', 'Error: Please sign in to view account usage.', 'signin-required', undefined, 2],
    [
      '1.5.25',
      'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
      'unavailable',
      'location',
      2,
    ],
    [
      '1.5.30',
      'Eligibility check failed: Your current account is not eligible for Antigravity.',
      'unavailable',
      'ineligible',
      2,
    ],
    ['1.5.30', 'Permission denied while requesting usage.', 'unavailable', undefined, 2],
    [
      '1.5.25',
      "error: usage is not available with a Gemini API key; see https://aistudio.google.com/usage for the key's usage",
      'unavailable',
      'api-key',
      2,
    ],
    ['1.5.25', 'unexpected network error', 'unavailable', undefined, 2],
  ] as const)(
    'reports an Antigravity read failure without launching a prompt (%s, %s)',
    async (version, message, status, reason, calls) => {
      const spawn = vi
        .fn()
        .mockImplementationOnce(() => cliOutput(version))
        .mockImplementationOnce(() => cliOutput('', message + '\nprivate@example.test', 1))
      const reader = service(
        new Map([['id', { ...agy, command: 'agy' }]]),
        { spawn, resolveExecutable: async () => 'C:/Tools/agy.exe' },
        'win32',
      )
      const result = await reader.read('id', true)
      expect(result).toMatchObject({ status, windows: [], plan: null })
      expect(result.reason).toBe(reason)
      expect(JSON.stringify(result)).not.toContain('private@')
      expect(spawn).toHaveBeenCalledTimes(calls)
    },
  )

  it('rejects unrecognized responses and displays only an explicitly reported tier', () => {
    expect(() => agyUsageFields({ status: 'ERROR', command: { name: 'usage', data: { groups: [] } } })).toThrow()
    expect(() => agyUsageFields({ status: 'SUCCESS', response: '100% remaining' })).toThrow()
    expect(
      agyUsageFields({ status: 'SUCCESS', command: { name: 'usage', data: { plan_tier: 'Pro', groups: [] } } }).plan,
    ).toBe('Pro')
  })

  it.each([
    ['Pro', 'partial'],
    [null, 'unavailable'],
  ] as const)('distinguishes empty Antigravity groups from an exhausted allowance (plan %s)', async (plan, status) => {
    const reply = { status: 'SUCCESS', command: { name: 'usage', data: { plan_tier: plan, groups: [] } } }
    const reader = service(new Map([['id', agy]]), {
      resolveExecutable: async (command) => command,
      spawn: ({ argv }) => cliOutput(argv[1] === '--version' ? '1.5.25' : JSON.stringify(reply)),
    })
    expect(await reader.read('id', true)).toEqual({
      provider: 'antigravity',
      checkedAt: expect.any(Number),
      status,
      reason: 'quota-not-reported',
      plan,
      credits: null,
      windows: [],
    })
    await reader.close()
  })

  it('cancels a pending agy usage query when the profile is removed', async () => {
    const current = new Map([['id', { ...agy, command: 'agy' }]])
    const p = pipes()
    const started = Promise.withResolvers<void>()
    const spawn = vi
      .fn()
      .mockImplementationOnce(() => cliOutput('1.5.25'))
      .mockImplementationOnce(() => {
        started.resolve()
        return p
      })
    const reader = service(current, { spawn, resolveExecutable: async () => 'C:/Tools/agy.exe' }, 'win32')
    const pending = reader.read('id', true)
    await started.promise
    current.clear()
    expect((await reader.read('id', false)).status).toBe('unsupported')
    expect((await pending).status).toBe('unsupported')
    expect(p.waitForExit).toHaveBeenCalled()
  })

  it('opens only read-only Codex RPCs on the configured wrapper, returning no account identifiers', async () => {
    const codex = {
      ...devin,
      runtime: 'codex' as const,
      command: '/opt/bin/codex-acp',
      args: [],
      env: { CODEX_HOME: '/profile' },
    }
    const calls: string[] = []
    const p = pipes()
    p.stdin.on('data', (raw) => {
      const msg = JSON.parse(String(raw))
      calls.push(msg.method)
      if (msg.id === undefined) return
      const result =
        msg.id === 1
          ? {}
          : msg.id === 2
            ? { account: { type: 'chatgpt', email: 'hidden', planType: 'plus' } }
            : {
                rateLimits: {
                  planType: 'pro',
                  secondary: {},
                  primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1850000000 },
                  credits: { hasCredits: true, unlimited: false, balance: '0' },
                },
              }
      p.stdout.write(JSON.stringify({ id: msg.id, result }) + '\n')
    })
    const spawn = vi.fn((_spec: AcpSubprocessSpawnSpec) => p)
    const result = await service(new Map([['x', codex]]), { spawn }).read('x', false)
    expect(spawn.mock.calls[0]?.[0]).toMatchObject({
      argv: ['/opt/bin/codex-acp', 'cli', 'app-server'],
      env: codex.env,
    })
    expect(calls).toEqual(['initialize', 'initialized', 'account/read', 'account/rateLimits/read'])
    expect(result).toEqual({
      status: 'ready',
      checkedAt: expect.any(Number),
      provider: 'codex',
      plan: 'pro',
      credits: '0',
      windows: [{ key: 'primary', remainingPercent: 0, minutes: 300, resetsAt: 1850000000000 }],
    })
    expect(p.waitForExit).toHaveBeenCalled()
    expect(codexFields({ account: { type: 'apiKey' } }, { rateLimits: { credits: { balance: '42' } } })).toEqual({
      reason: 'codex-api-key',
      plan: null,
      credits: null,
      windows: [],
    })
  })

  it.each([
    [{ error: { code: -32000, message: 'private@example.test' } }, 'quota-failed'],
    [{ error: { code: -32000 }, result: { rateLimits: { primary: { usedPercent: 5 } } } }, 'quota-failed'],
    [{ result: null }, 'quota-failed'],
    [{ result: { rateLimits: {} } }, 'quota-not-reported'],
  ] as const)('keeps only the current Codex plan after an incomplete quota reply %j', async (reply, reason) => {
    const codex = { name: 'Codex', command: 'codex-acp', args: [], env: {} }
    const p = pipes()
    p.stdin.on('data', (raw) => {
      const { id } = JSON.parse(String(raw))
      if (id === undefined) return
      const account = { type: 'chatgpt', planType: 'Pro', email: 'private@example.test' }
      if (id === 3) p.stdout.write(JSON.stringify({ id, ...reply }) + '\n')
      else p.stdout.write(JSON.stringify({ id, result: id === 1 ? {} : { account } }) + '\n')
    })
    const reader = service(new Map([['codex', codex]]), { spawn: () => p })
    expect(await reader.read('codex', true)).toEqual({
      manualCheckId: expect.any(String),
      provider: 'codex',
      status: 'partial',
      reason,
      checkedAt: expect.any(Number),
      plan: 'Pro',
      credits: null,
      windows: [],
    })
    expect(p.waitForExit).toHaveBeenCalled()
    await reader.close()
  })

  it.each([
    [{ account: null, requiresOpenaiAuth: true }, 'signin-required'],
    [{ account: null, requiresOpenaiAuth: false }, 'unavailable'],
    [{ account: { type: 'apiKey' }, requiresOpenaiAuth: true }, 'unavailable'],
  ] as const)(
    'distinguishes an explicit Codex sign-in requirement from unavailable account data',
    async (account, status) => {
      const codex = { name: 'Codex', command: 'codex-acp', args: [], env: {} }
      const p = pipes()
      const calls: string[] = []
      p.stdin.on('data', (raw) => {
        const message = JSON.parse(String(raw))
        calls.push(message.method)
        if (message.id !== undefined)
          p.stdout.write(JSON.stringify({ id: message.id, result: message.id === 1 ? {} : account }) + '\n')
      })
      expect(await service(new Map([['codex', codex]]), { spawn: () => p }).read('codex', true)).toMatchObject({
        status,
        plan: null,
        credits: null,
        windows: [],
      })
      expect(calls).toEqual(['initialize', 'initialized', 'account/read'])
    },
  )

  it.each([
    [{ hasCredits: true, unlimited: true, balance: '0' }, { kind: 'unlimited' }],
    [{ hasCredits: true, unlimited: false, balance: null }, { kind: 'available' }],
    [{ hasCredits: false, unlimited: false, balance: '25' }, null],
  ])('respects workspace credit access when a raw balance is not authoritative', (credits, expected) => {
    expect(codexFields({ account: { type: 'chatgpt' } }, { rateLimits: { credits } }).credits).toEqual(expected)
  })

  it.each([
    ['pro', 'plus', 'free', 'pro'],
    ['unknown', 'plus', 'free', 'plus'],
    [null, 'unknown', 'free', 'free'],
    ['invalid@example.test', null, 'plus', 'plus'],
    [null, null, 'unknown', null],
  ])(
    'prefers the live Codex plan (%s), then its default meter (%s), then the login (%s)',
    (live, metered, login, expected) => {
      const result = codexFields(
        { account: { type: 'chatgpt', planType: login } },
        {
          rateLimits: { planType: live },
          rateLimitsByLimitId: { review: { planType: 'team' }, codex: { planType: metered } },
        },
      )
      expect(result.plan).toBe(expected)
    },
  )

  it('includes default metered windows when the legacy snapshot supplies only a fixed balance', () => {
    const response = codexFields(
      { account: { type: 'chatgpt', planType: 'pro' } },
      {
        rateLimits: { credits: { hasCredits: true, balance: '24226.0462905000' }, primary: null },
        rateLimitsByLimitId: { codex: { primary: { usedPercent: 9, windowDurationMins: 10080 } } },
      },
    )
    expect(response).toMatchObject({
      plan: 'pro',
      credits: '24226.0462905000',
      windows: [{ key: 'primary', remainingPercent: 91, minutes: 10080 }],
    })
  })

  it.each([null, 'alternate-default'])('shows every metered window once, default first (limit ID %s)', (limitId) => {
    const account = { account: { type: 'chatgpt', planType: 'pro', email: 'private@example.test' } }
    const base = { limitId, primary: { usedPercent: 2, windowDurationMins: 300 } }
    const extra = {
      limitId: 'extra-meter-id',
      limitName: 'Code Review',
      primary: { usedPercent: 100, windowDurationMins: 1440 },
      secondary: { usedPercent: 0, windowDurationMins: 10080 },
      credits: { balance: '9999' },
      individualLimit: { limit: 'private-spend-limit' },
    }
    const response = codexFields(account, {
      rateLimits: base,
      rateLimitsByLimitId: {
        [limitId ?? 'codex']: base,
        'extra-meter-id': extra,
        'another-alias': extra,
        'private-opaque-meter-id': { limitName: null, secondary: { usedPercent: 3 } },
      },
    })
    expect(response).toEqual({
      plan: 'pro',
      credits: null,
      windows: [
        { key: 'primary', minutes: 300, remainingPercent: 98, resetsAt: null },
        { key: 'primary:1', bucketName: 'Code Review', minutes: 1440, remainingPercent: 0, resetsAt: null },
        { key: 'secondary:1', bucketName: 'Code Review', minutes: 10080, remainingPercent: 100, resetsAt: null },
        { key: 'secondary:2', bucketName: null, minutes: null, remainingPercent: 97, resetsAt: null },
      ],
    })
  })

  it('restricts Devin to auth status and never infers a balance or quota from unstructured text', async () => {
    const spawn = vi.fn((_spec: AcpSubprocessSpawnSpec) =>
      cliOutput('Email: private@example.test\nPlan: Pro\nDaily: 10%\nWeekly: 25%\nBalance: 5'),
    )
    const reader = service(new Map([['devin', devin]]), { spawn })
    expect(await reader.read('devin', true)).toEqual({
      manualCheckId: expect.any(String),
      status: 'ready',
      provider: 'devin',
      plan: 'Pro',
      checkedAt: expect.any(Number),
      credits: null,
      windows: [],
    })
    expect(spawn.mock.calls.map(([spec]) => spec.argv)).toEqual([
      ['/opt/bin/devin', 'auth', 'status', '--process-model', 'in-process'],
    ])
    await reader.close()
  })

  it('coalesces reads and drops previous evidence on refresh, profile replacement or removal', async () => {
    const profiles = new Map([['id', devin]])
    const first = pipes(),
      next = pipes(),
      changed = pipes()
    const spawn = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(next).mockReturnValueOnce(changed)
    const reader = service(profiles, { spawn })
    const one = reader.read('id', false),
      two = reader.read('id', true)
    first.stdout.end('Email: hidden@example.test\nTier: 1\nPlan: Enterprise\n')
    const initial = await one
    expect(initial).toEqual(await two)
    expect(initial.plan).toBe('Enterprise')
    // A plan alone cannot establish which account or team supplied it.
    expect((await reader.read('id', false, true)).status).toBe('available')
    expect(spawn).toHaveBeenCalledTimes(1)
    const refresh = reader.read('id', true)
    next.stdout.end('Logged in (cached)')
    expect(await refresh).toMatchObject({ status: 'unavailable', plan: null })
    profiles.set('id', { ...devin, env: { XDG_DATA_HOME: '/another' } })
    const again = reader.read('id', false)
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3))
    profiles.delete('id')
    changed.stdout.end('Plan: old')
    expect((await again).status).toBe('unsupported')
    expect(spawn).toHaveBeenCalledTimes(3)
    expect(devinPlan('Email: hidden\nPlan: https://id/token\nTier: 3').plan).toBeNull()
    expect(devinPlan('Plan:\r\nInternal Team\r\n').plan).toBeNull()
  })

  it('stops a pending account pipe on unload and never serves a late result', async () => {
    const p = pipes()
    const started = Promise.withResolvers<void>()
    const reader = service(new Map([['id', devin]]), {
      spawn: () => {
        started.resolve()
        return p
      },
    })
    const pending = reader.read('id', true)
    await started.promise
    await reader.close()
    expect((await pending).status).toBe('unsupported')
    expect(p.waitForExit).toHaveBeenCalled()
  })

  it('allows unloading after Devin stdout ends but before its process reports an outcome', async () => {
    const p = { ...pipes(), done: new Promise<never>(() => {}) }
    const reader = service(new Map([['id', devin]]), { spawn: () => p })
    const reading = reader.read('id', true)
    const end = new Promise<void>((resolve) => p.stdout.once('end', resolve))
    p.stdout.end('Plan: Enterprise')
    await end
    await reader.close()
    expect((await reading).status).toBe('unsupported')
    expect(p.waitForExit).toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')('keeps a macOS tier and its quota from the same login snapshot', async () => {
    const headless = [{ id: 'gemini-5h', remaining_fraction: 0.22 }]
    const { open } = agyReader(headless)
    const first = await open()
    await first.report({ plan_tier: 'Pro', quota: { 'gemini-5h': { remaining_fraction: 0.33 } } })
    expect(await first.reading).toMatchObject({ plan: 'Pro', windows: [{ remainingPercent: 33 }] })
    const next = await open()
    await next.report({ plan_tier: 'Business', quota: { '3p-weekly': { remaining_fraction: 0.7 } } })
    expect(await next.reading).toMatchObject({ plan: null, windows: [{ key: 'gemini-5h', remainingPercent: 22 }] })
  })

  it.skipIf(process.platform === 'win32')(
    'discards Antigravity status when the login changes between callbacks',
    async () => {
      const { open } = agyReader([{ id: 'weekly', remaining_fraction: 0.4 }])
      const { report, reading } = await open()
      await report({ email: 'first@example.test', plan_tier: 'Pro' })
      await report({ email: 'second@example.test', quota: { weekly: { remaining_fraction: 0.7 } } })
      expect(await reading).toMatchObject({ status: 'unavailable', plan: null, windows: [] })
    },
  )

  it.skipIf(process.platform === 'win32')(
    'only allocates an agy terminal on demand, merges initialization stages and removes its private socket',
    async () => {
      const { reader, terminal, open } = agyReader()
      expect(await reader.read('agy', false)).toMatchObject({ status: 'available', checkedAt: null })
      const { reading, spec, report } = await open()
      expect(spec.argv.slice(0, 5)).toEqual([
        '/usr/bin/sandbox-exec',
        '-p',
        MACOS_ACCOUNT_SANDBOX,
        agy.command,
        '--settings',
      ])
      expect(spec.env).toMatchObject({ BROWSER: '/usr/bin/false' })
      expect((await lstat(spec.cwd)).mode & 0o777).toBe(0o700)
      const resetTime = new Date(Date.now() + 86400000).toISOString()
      await report({ email: 'private', plan_tier: null, quota: {} })
      await report({
        email: 'private',
        quota: { weekly: { remaining_fraction: 0.5, reset_time: resetTime } },
      })
      await report({ plan_tier: 'Pro' })
      expect(await reading).toEqual({
        status: 'ready',
        provider: 'antigravity',
        checkedAt: expect.any(Number),
        plan: 'Pro',
        credits: null,
        windows: [{ key: 'weekly', remainingPercent: 50, minutes: null, resetsAt: Date.parse(resetTime) }],
      })
      expect(terminal.terminate).toHaveBeenCalledOnce()
      await expect(lstat(spec.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )
  it.skipIf(process.platform === 'win32')(
    'waits for quota when the plan arrives first, then returns fresh quota without reusing the old plan',
    async () => {
      const { open, terminal } = agyReader()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const first = await open()
        await first.report({ plan_tier: 'Pro' })
        await vi.advanceTimersByTimeAsync(2_000)
        expect(terminal.terminate).not.toHaveBeenCalled()
        await first.report({ quota: { weekly: { remaining_fraction: 1 } } })
        expect(await first.reading).toMatchObject({
          status: 'ready',
          plan: 'Pro',
          windows: [{ remainingPercent: 100 }],
        })
        const next = await open()
        await next.report({ quota: { weekly: { remaining_fraction: 0.8 } } })
        // Repeated status paints can continue after quota is ready.
        for (let i = 0; i < 3; i++) {
          await vi.advanceTimersByTimeAsync(100)
          await next.report({ quota: { weekly: { remaining_fraction: 0.79 } } })
        }
        expect(terminal.terminate).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(200)
        expect(await next.reading).toMatchObject({ status: 'ready', plan: null, windows: [{ remainingPercent: 79 }] })
        expect(terminal.terminate).toHaveBeenCalledTimes(2)
        await expect(lstat(next.spec.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'withdraws partial agy quota if its owner closes during the wait',
    async () => {
      const { reader, terminal, open } = agyReader()
      const { spec, reading, report } = await open()
      await report({ quota: { weekly: { remaining_fraction: 1 } } })
      await reader.close()
      expect(await reading).toMatchObject({ status: 'unsupported', windows: [] })
      expect(terminal.terminate).toHaveBeenCalledOnce()
      await expect(lstat(spec.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )
})

it('keeps Codex seat allowance separate from metered windows and credits, including zero remaining', () => {
  const account = { account: { type: 'chatgpt', planType: 'team' } }
  const seat = { remainingPercent: 63, resetsAt: 1800000000 }
  const read = (rateLimits: object, metered: object = {}) =>
    codexFields(account, { rateLimits, rateLimitsByLimitId: { codex: metered } })
  expect(read({}, { individualLimit: seat }).windows).toEqual([
    { key: 'individualLimit', scope: 'seat', minutes: null, remainingPercent: 63, resetsAt: 1800000000000 },
  ])
  expect(
    read({
      individualLimit: { ...seat, remainingPercent: 0 },
      primary: { usedPercent: 30 },
      credits: { hasCredits: true, balance: '5' },
    }),
  ).toMatchObject({
    plan: 'team',
    credits: '5',
    windows: [{ remainingPercent: 70 }, { scope: 'seat', remainingPercent: 0 }],
  })
  expect(read({ individualLimit: { remainingPercent: 101 } }).windows).toEqual([])
  expect(read({ primary: { usedPercent: 100, resetsAt: 1800000000000 } }).windows).toMatchObject([
    { remainingPercent: 0, resetsAt: null },
  ])
  expect(
    read({
      primary: { usedPercent: -1 },
      secondary: { usedPercent: 102, windowDurationMins: 10080, resetsAt: 1800000000 },
    }).windows,
  ).toEqual([{ key: 'secondary', minutes: 10080, remainingPercent: 0, resetsAt: 1800000000000 }])
  const enterprise = codexFields(
    { account: { type: 'chatgpt', planType: 'enterprise' } },
    {
      rateLimitsByLimitId: {
        codex: { individualLimit: seat },
        extra: { limitName: 'Review', individualLimit: { remainingPercent: 0 }, primary: { usedPercent: 100 } },
      },
    },
  )
  expect(enterprise.windows).toMatchObject([
    { key: 'individualLimit', scope: 'seat', remainingPercent: 63 },
    { key: 'primary:1', bucketName: 'Review', remainingPercent: 0 },
    { key: 'individualLimit:1', bucketName: 'Review', scope: 'seat', remainingPercent: 0 },
  ])
})

it('keeps automatic queries out of Claude, OpenCode, Antigravity and CodeBuddy, even on a local Host', async () => {
  // Simulate a supported first-party Claude profile even on a host with a custom gateway.
  for (const key of Object.keys(process.env)) if (/^(?:ANTHROPIC_|CLAUDE_)/i.test(key)) vi.stubEnv(key, undefined)
  const spawn = vi.fn(),
    resolveExecutable = vi.fn(),
    spawnTerminal = vi.fn()
  const profiles = new Map<string, AcpAgentConfig>([
    ['claude', { name: 'Claude', command: 'claude-agent-acp', args: [], env: {} }],
    ['go', { name: 'OpenCode', command: 'opencode', args: ['acp'], env: {} }],
    ['agy', agy],
    ['codebuddy', { name: 'CodeBuddy', command: 'codebuddy', args: ['--acp'], env: {} }],
  ])
  const reader = service(profiles, { spawn, resolveExecutable, spawnTerminal })
  try {
    for (const id of profiles.keys()) {
      expect(await reader.read(id, false, false, true)).toMatchObject({
        status: id === 'codebuddy' ? 'unsupported' : 'available',
        checkedAt: null,
        plan: null,
        windows: [],
      })
    }
    expect(spawn).not.toHaveBeenCalled()
    expect(resolveExecutable).not.toHaveBeenCalled()
    expect(spawnTerminal).not.toHaveBeenCalled()
  } finally {
    await reader.close()
  }
})
