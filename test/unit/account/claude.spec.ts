import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AcpAgentConfig } from '../../../src/contract/agent-config.ts'
import { readClaudeAccount } from '../../../src/remote/account/claude.ts'
import { AccountUsageService } from '../../../src/remote/account/service.ts'
import type { AcpSubprocessSpawnSpec } from '../../../src/runtime/process/subprocess.ts'

const profile: AcpAgentConfig = { name: 'Claude', command: 'claude-agent-acp', args: [], env: {}, runtime: 'claude' }
const empty = { plan: null, credits: null, windows: [], reason: 'quota-not-reported' }
const subscriber = { apiProvider: 'firstParty', subscriptionType: 'pro', email: 'hidden@example.org' }
const usage = {
  subscription_type: 'pro',
  rate_limits_available: true,
  rate_limits: { five_hour: { utilization: 100 } },
}
const control = (request_id: string, response: unknown, subtype = 'success') =>
  JSON.stringify({ type: 'control_response', response: { request_id, subtype, response } }) + '\n'

function fake(account: unknown = subscriber, payload: unknown = usage, exitCode = 0) {
  const stdout = new PassThrough(),
    stdin = new PassThrough(),
    stderr = new PassThrough()
  const requests: unknown[] = []
  const second = Promise.withResolvers<void>()
  stdin.on('data', (data) => {
    const msg = JSON.parse(String(data))
    requests.push(msg)
    if (msg.request.subtype === 'initialize') {
      stdout.write(control('unrelated', { account: { apiProvider: 'gateway' } }))
      stdout.write(control(msg.request_id, { account }))
    } else {
      second.resolve()
      if (typeof payload === 'string') stdout.write(payload)
      else stdout.write(control(msg.request_id, payload))
    }
  })
  const handle = {
    stdin,
    stdout,
    stderr,
    terminate: vi.fn(),
    waitForExit: vi.fn(async () => true),
    done: Promise.resolve({ exitCode, signal: null }),
  }
  const seam = {
    localExecution: true as const,
    resolveExecutable: vi.fn(),
    spawn: vi.fn((_spec: AcpSubprocessSpawnSpec) => handle),
  }
  const abort = new AbortController()
  return {
    seam,
    handle,
    requests,
    second,
    abort,
    read: (overrides: Partial<AcpAgentConfig> = {}, platform = 'darwin') =>
      readClaudeAccount(seam, { ...profile, ...overrides }, abort.signal, platform),
  }
}

describe('Claude subscription control channel', () => {
  beforeEach(() => {
    // Mocked processes must not depend on a developer's provider routing.
    vi.stubEnv('PATH', '//test/bin')
    for (const name of [
      'HOME',
      'USERPROFILE',
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_CODE_EXECUTABLE',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_CUSTOM_HEADERS',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
      'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_GATEWAY',
    ])
      vi.stubEnv(name, undefined)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('only asks the configured wrapper for initialization and usage with no user turn, tools or workspace hooks', async () => {
    const future = '2099-08-23T14:00:00+08:00'
    const fixture = fake(subscriber, {
      ...usage,
      session: { total_cost_usd: 99 },
      behaviors: { private: 'private example' },
      rate_limits: {
        five_hour: { utilization: 0.5, resets_at: future },
        seven_day: { utilization: 100 },
        seven_day_opus: { utilization: 0 },
        seven_day_sonnet: { utilization: 60 },
        seven_day_oauth_apps: { utilization: 3 },
        model_scoped: [
          { display_name: 'Opus', utilization: 55 },
          { display_name: 'Fable', utilization: 10 },
        ],
        extra_usage: { monthly_limit: 500, used_credits: 123 },
      },
    })
    const result = await fixture.read({
      command: '/opt/my agents/claude-agent-acp',
      env: { CLAUDE_CONFIG_DIR: '/profiles/demo' },
    })
    expect(result).toEqual({
      plan: 'Pro',
      credits: null,
      windows: [
        { key: 'primary', minutes: 300, remainingPercent: 99.5, resetsAt: Date.parse(future) },
        { key: 'secondary', minutes: 10080, remainingPercent: 0, resetsAt: null },
        { key: 'secondary:1', bucketName: 'Opus', minutes: 10080, remainingPercent: 100, resetsAt: null },
        { key: 'secondary:2', bucketName: 'Sonnet', minutes: 10080, remainingPercent: 40, resetsAt: null },
        { key: 'secondary:3', bucketName: 'OAuth', minutes: 10080, remainingPercent: 97, resetsAt: null },
        { key: 'secondary:5', bucketName: 'Fable', minutes: 10080, remainingPercent: 90, resetsAt: null },
      ],
    })
    const spec = fixture.seam.spawn.mock.calls[0]![0]
    expect(spec.cwd).toBe(tmpdir())
    expect(spec.env?.CLAUDE_CONFIG_DIR).toBe('/profiles/demo')
    expect(spec.argv).toEqual([
      '/opt/my agents/claude-agent-acp',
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
    ])
    expect(fixture.requests).toEqual(
      ['initialize', 'get_usage'].map((subtype) => ({
        type: 'control_request',
        request_id: subtype,
        request: { subtype },
      })),
    )
    expect(fixture.handle.stdin.writableEnded).toBe(true)
    expect(fixture.handle.waitForExit).toHaveBeenCalled()
  })

  it('uses a legacy Claude wrapper only on request and rechecks access before asking for usage', async () => {
    const current = fake()
    current.seam.resolveExecutable.mockResolvedValue('/test/bin/team-claude')
    const wrapper = { name: 'Work', command: 'team-claude', args: [], env: { CLAUDE_CONFIG_DIR: '/work' } }
    const reader = new AccountUsageService(
      { ok: true, seam: current.seam },
      () => new Map([['claude', wrapper]]),
      'darwin',
    )
    try {
      expect((await reader.read('claude', false, false, true)).status).toBe('available')
      expect(current.seam.resolveExecutable).not.toHaveBeenCalled()
      expect(await reader.read('claude', true)).toMatchObject({
        status: 'ready',
        plan: 'Pro',
        windows: [{ remainingPercent: 0 }],
      })
      const launch = current.seam.spawn.mock.calls[0]![0]
      expect(launch.argv.slice(0, 2)).toEqual(['/test/bin/team-claude', '--cli'])
      expect(launch.env).toMatchObject(wrapper.env)
      const denied = fake()
      current.seam.spawn.mockReturnValueOnce(denied.handle)
      await expect(
        reader.read('claude', true, false, false, () => {
          if (denied.requests.length) throw new Error('settings access revoked')
        }),
      ).rejects.toThrow('settings access revoked')
      expect(denied.requests).toHaveLength(1)
      expect(await reader.read('claude', false, true)).toMatchObject({ plan: null, windows: [] })
    } finally {
      await reader.close()
    }
  })

  it('does not invent a quota when a token is logged in without rate-limit access', async () => {
    const fixture = fake(
      { apiProvider: 'firstParty', tokenSource: 'oauth_token' },
      { subscription_type: null, rate_limits_available: false, rate_limits: null },
    )
    expect(await fixture.read()).toEqual(empty)
    expect(fixture.requests).toHaveLength(2)
  })

  it('rejects stale, malformed, disabled and mismatched windows while retaining a verified plan', async () => {
    const bad = {
      five_hour: { utilization: 30, resets_at: '2001-01-01T00:00:00Z' },
      seven_day: { utilization: '20' },
      seven_day_opus: { utilization: -1 },
      seven_day_sonnet: { utilization: 101 },
      seven_day_oauth_apps: { utilization: null },
      model_scoped: [{ display_name: 'hidden@example.org', utilization: 0 }],
    }
    for (const result of [
      { ...usage, rate_limits: bad },
      { ...usage, rate_limits_available: false },
      control('get_usage', { error: 'hidden data' }, 'error'),
    ]) {
      expect(await fake(subscriber, result).read()).toEqual({ ...empty, plan: 'Pro' })
    }
    expect(await fake(subscriber, { ...usage, subscription_type: 'team' }).read()).toEqual(empty)
  })

  it('does not fall back to a local subscription for a third-party or unidentified backend', async () => {
    for (const account of [
      {},
      { apiProvider: 'firstParty' },
      { ...subscriber, apiProvider: 'gateway' },
      { ...subscriber, apiKeySource: 'env' },
    ]) {
      const fixture = fake(account)
      expect(await fixture.read()).toEqual(empty)
      expect(fixture.requests).toHaveLength(1)
    }
  })

  it('keeps relative, redirected and externally managed credentials out of this probe across platforms', async () => {
    const fixture = fake()
    for (const command of ['npx', './claude-agent-acp', 'claude'])
      expect(await fixture.read({ command })).toEqual(empty)
    for (const env of [
      { CLAUDE_CONFIG_DIR: '.relative' },
      { HOME: 'relative' },
      { ANTHROPIC_API_KEY: 'placeholder' },
      { CLAUDE_CODE_EXECUTABLE: '/alt/claude' },
      { CLAUDE_CODE_USE_BEDROCK: '1' },
      { ANTHROPIC_AUTH_TOKEN: 'placeholder' },
    ]) {
      expect(await fixture.read({ env })).toEqual(empty)
    }
    expect(await fixture.read({ env: { Claude_config_dir: 'local' } }, 'win32')).toEqual(empty)
    expect(await fixture.read({ env: { Anthropic_Base_Url: 'https://gateway.example' } }, 'win32')).toEqual(empty)
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://gateway.example')
    expect(await fixture.read()).toEqual(empty)
    expect(fixture.seam.spawn).not.toHaveBeenCalled()
  })

  it('does not expose raw diagnostics or retain a result after a size violation or unsuccessful exit', async () => {
    for (const fixture of [
      fake(subscriber, 'private input\n'),
      fake(subscriber, 'x'.repeat(512 * 1024 + 1)),
      fake(subscriber, usage, 1),
    ]) {
      fixture.handle.stderr.end('private diagnostic')
      await expect(fixture.read()).rejects.toThrow(/^Claude account unavailable$/)
      expect(fixture.handle.waitForExit).toHaveBeenCalled()
    }
  })

  it('interrupts a stalled control read and joins the managed subprocess after termination', async () => {
    const fixture = fake(subscriber, '')
    fixture.handle.waitForExit.mockResolvedValueOnce(false)
    const result = fixture.read()
    await fixture.second.promise
    fixture.abort.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(fixture.handle.stdout.destroyed).toBe(true)
    expect(fixture.handle.terminate).toHaveBeenCalledOnce()
    expect(fixture.handle.waitForExit).toHaveBeenCalledTimes(2)
  })
})
