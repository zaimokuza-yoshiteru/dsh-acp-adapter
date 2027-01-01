import { withSessionFacts } from '../../support/session-facts.ts'
import { ApprovalReviewScope } from '../../../src/host/approval-review/scope.ts'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import { Config } from '../../../src/host/composition/config.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { AssembleContext, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import {
  acpProbeConfigKey,
  acpAgentIdFromRoute,
  acpRouteId,
  acpVersionCompatibility,
  effectiveRuntimeOf,
  type AcpAgentConfig,
} from '../../../src/domain/session/agent-config.ts'
import {
  acpRegistrationFacts,
  acpSettingsSchema,
  activityReadStatusOf,
  installInstalledProfileRegistry,
  type AcpSettings,
  type AcpSettingsSchema,
} from '../../../src/host/composition/installed-profile-registry.ts'

// ---------- 内存 settings fake（对齐 dsh-settings 语义：schema 校验 + deepEqual commit 通知） ----------

type WatchCallback = (next: AcpSettings, prev: AcpSettings) => void

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((entry, index) => deepEqualJson(entry, b[index]))
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  return keys.every((key) => key in right && deepEqualJson(left[key], right[key]))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

type PathOp = { op: 'set'; path: string[]; value: unknown } | { op: 'unset'; path: string[] }

function applyPathOp(section: Record<string, unknown>, op: PathOp): Record<string, unknown> {
  const [head, ...rest] = op.path
  if (head === undefined) return section
  if (rest.length === 0) {
    if (op.op === 'set') return { ...section, [head]: op.value }
    const kept = { ...section }
    delete kept[head]
    return kept
  }
  const child = section[head]
  const base = isPlainObject(child) ? child : {}
  return { ...section, [head]: applyPathOp(base, { ...op, path: rest } as PathOp) }
}

class FakeSettingsProvider {
  private section: Record<string, unknown> = {}
  private schema: AcpSettingsSchema = acpSettingsSchema
  onChange: () => void = () => {}
  readonly config = {
    agents: { get: () => acpSettingsSchema(this.section).agents },
    aiApproval: { get: () => acpSettingsSchema(this.section).aiApproval },
    highRiskAction: { get: () => acpSettingsSchema(this.section).highRiskAction },
    devinReviewModel: { get: () => acpSettingsSchema(this.section).devinReviewModel },
  }
  private watchers: WatchCallback[] = []

  register(_ns: string, schema: AcpSettingsSchema) {
    this.schema = schema
    return {
      get: (): AcpSettings => this.schema!(this.section),
      watch: (callback: WatchCallback) => {
        this.watchers.push(callback)
        return () => {
          this.watchers = this.watchers.filter((watcher) => watcher !== callback)
        }
      },
    }
  }

  /** settings 服务写路径语义：schema 拒绝则整体不写；resolved 值不变则不通知。 */
  private commit(next: Record<string, unknown>): void {
    const schema = this.schema!
    const prev = schema(this.section)
    const resolved = schema(next)
    this.section = next
    if (deepEqualJson(resolved, prev)) return
    for (const watcher of [...this.watchers]) watcher(resolved, prev)
    this.onChange()
  }

  /** 直接写入底层 section（install 前的存量配置场景；不过 schema、不通知 watcher）。 */
  seed(section: Record<string, unknown>): void {
    this.section = section
  }

  async replace(section: Record<string, unknown>): Promise<void> {
    this.commit(section)
  }

  async mutate(ops: PathOp[]): Promise<void> {
    let section = this.section
    for (const op of ops) section = applyPathOp(section, op)
    this.commit(section)
  }
}

describe('ACP activity stream ownership status', () => {
  const base = {
    sessionId: 'session-1',
    liveProvider: 'acp-codex',
    ownsProvider: (provider: string) => provider === 'acp-codex',
  }

  it('recognizes only a live ACP session with no durable owner or binding as pending', async () => {
    const noBinding = {
      hasDurableActivityOwner: async () => false,
      readLatestBinding: async () => undefined,
    }
    await expect(activityReadStatusOf({ ...base, sidecar: noBinding as never })).resolves.toBe('binding-pending')
    await expect(
      activityReadStatusOf({ ...base, liveProvider: 'native-provider', sidecar: noBinding as never }),
    ).resolves.toBe('denied')
  })

  it('preserves durable ownership, denies malformed bindings, and propagates sidecar read failures', async () => {
    const durableOwner = {
      hasDurableActivityOwner: async () => true,
      readLatestBinding: async () => undefined,
    }
    const malformedBinding = {
      hasDurableActivityOwner: async () => false,
      readLatestBinding: async () => ({ status: 'outdated' }),
    }
    const failedRead = {
      hasDurableActivityOwner: async () => {
        throw new Error('sidecar unavailable')
      },
      readLatestBinding: async () => undefined,
    }
    await expect(activityReadStatusOf({ ...base, sidecar: durableOwner as never })).resolves.toBe('owned')
    await expect(activityReadStatusOf({ ...base, sidecar: malformedBinding as never })).resolves.toBe('denied')
    await expect(activityReadStatusOf({ ...base, sidecar: failedRead as never })).rejects.toThrow('sidecar unavailable')
  })

  it('keeps confirmed unowned sessions denied without treating read errors as a denial', async () => {
    const denied = {
      hasDurableActivityOwner: async () => false,
      readLatestBinding: async () => ({ status: 'outdated' }),
    }
    const failedBindingRead = {
      hasDurableActivityOwner: async () => false,
      readLatestBinding: async () => {
        throw new Error('temporary binding read failure')
      },
    }
    await expect(activityReadStatusOf({ ...base, sidecar: denied as never })).resolves.toBe('denied')
    await expect(activityReadStatusOf({ ...base, sidecar: failedBindingRead as never })).rejects.toThrow(
      'temporary binding read failure',
    )
  })
})

// ---------- 假 ctx.llm（记录注册/替换调用序列； 不再有 directory 通道） ----------

class FakeLlm {
  readonly calls: string[] = []
  /** registerAdapter 收到的 adapter 实例（断言同一性用）。 */
  readonly adapters: unknown[] = []

  constructor(private readonly failOnRoute?: string) {}

  registerAdapter(routes: string[], adapter: unknown) {
    if (this.failOnRoute !== undefined && routes.includes(this.failOnRoute))
      throw new Error(`route collision: ${this.failOnRoute}`)
    this.calls.push(`registerAdapter:${routes.join(',')}`)
    this.adapters.push(adapter)
    const dispose = (): void => {
      this.calls.push('adapter.dispose')
    }
    ;(dispose as { replace?: unknown }).replace = (next: string[]): void => {
      this.calls.push(`adapter.replace:${next.join(',')}`)
    }
    return dispose
  }
}

interface FakeHarness {
  ctx: Context
  llm: FakeLlm
  settings: FakeSettingsProvider
  /** ctx.logger.warn 收到的行（结构化后缀钉版用）。 */
  warnings: string[]
  errors: unknown[]
}

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

function fakeHarness(options: { failOnRoute?: string } = {}): FakeHarness {
  const ctx = new Context()
  contexts.push(ctx)
  const llm = new FakeLlm(options.failOnRoute)
  const settings = new FakeSettingsProvider()
  const warnings: string[] = []
  const errors: unknown[] = []
  settings.onChange = () => ctx.emit('loader/volatile-update', [])
  ctx.provide('settings', settings as never)
  ctx.provide('llm', llm as never)
  ctx.provide('sessionProjections', {
    register: async () => ({ dispose: async () => {}, stateOf: (session: { facts: unknown }) => session.facts }),
  } as never)
  vi.spyOn(ctx.logger, 'warn').mockImplementation((line: string) => {
    warnings.push(line)
  })
  vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args)
  })
  return { ctx, llm, settings, warnings, errors }
}

const devinAgent: AcpAgentConfig = {
  name: 'Devin',
  command: 'devin',
  args: ['acp'],
  env: {},
  loginHint: 'devin auth login',
}

const fooAgent: AcpAgentConfig = {
  name: 'Foo Agent',
  command: 'foo-cli',
  args: ['serve', '--acp'],
  env: { FOO_HOME: '/opt/foo' },
}

describe('纯函数：路由 id', () => {
  it('acpRouteId / acpAgentIdFromRoute 互逆，非 ACP 路由与非法 id 返回 undefined', () => {
    expect(acpRouteId('devin')).toBe('acp-devin')
    expect(acpAgentIdFromRoute('acp-devin')).toBe('devin')
    expect(acpAgentIdFromRoute('deepseek')).toBeUndefined()
    expect(acpAgentIdFromRoute('acp-')).toBeUndefined()
    expect(acpAgentIdFromRoute('acp-Devin')).toBeUndefined()
    expect(acpAgentIdFromRoute('acp-x_y')).toBeUndefined()
  })
})

describe('runtime 身份与配置兼容', () => {
  it('effectiveRuntimeOf：runtime 字段优先命中，缺省时按 agent id 回退，普通 profile 无专有 runtime', () => {
    // id 回退（无 runtime 字段）
    expect(effectiveRuntimeOf('devin')).toBe('devin')
    expect(effectiveRuntimeOf('codex', fooAgent)).toBe('codex')
    // runtime 显式绑定（id 不是 runtime id 也命中）
    expect(effectiveRuntimeOf('my-devin', { runtime: 'devin' })).toBe('devin')
    // runtime 优先于 id 回退（id 恰好是另一 runtime id 时以 runtime 为准）
    expect(effectiveRuntimeOf('devin', { runtime: 'claude' })).toBe('claude')
    // 普通 profile：无 runtime 且 id 不匹配 → undefined（无任何 path/env ref）
    expect(effectiveRuntimeOf('foo', fooAgent)).toBeUndefined()
    expect(effectiveRuntimeOf('ghost')).toBeUndefined()
  })

  it('CodeBuddy profile id remains generic unless runtime is explicitly bound', () => {
    const resolved = acpSettingsSchema({
      agents: {
        codebuddy: {
          name: 'Existing custom profile',
          command: 'custom-codebuddy-wrapper',
          args: [],
          env: {},
          catalogId: 'codebuddy-code',
        },
        'codebuddy-cli': {
          name: 'CodeBuddy CLI',
          command: 'codebuddy-code',
          args: ['--acp'],
          env: {},
          runtime: 'codebuddy',
          catalogId: 'codebuddy-code',
        },
      },
    })

    expect(effectiveRuntimeOf('codebuddy', resolved.agents['codebuddy'])).toBeUndefined()
    expect(effectiveRuntimeOf('codebuddy-cli', resolved.agents['codebuddy-cli'])).toBe('codebuddy')
  })

  it('Codex 与 Claude 共存时按各自的 runtime 绑定独立路由', () => {
    // 手写配置经 schema 入 settings（catalog 预填的等价形状；runtime 显式绑定）
    const resolved = acpSettingsSchema({
      agents: {
        codex: { name: 'Codex', command: 'codex-acp', args: [], env: {}, loginHint: 'codex login', runtime: 'codex' },
        'claude-acp': {
          name: 'Claude Agent',
          command: 'claude-agent-acp',
          args: [],
          env: {},
          loginHint: 'claude',
          runtime: 'claude',
        },
      },
    })
    expect(effectiveRuntimeOf('codex', resolved.agents['codex'])).toBe('codex')
    expect(effectiveRuntimeOf('claude-acp', resolved.agents['claude-acp'])).toBe('claude')
    expect(acpRegistrationFacts(resolved.agents).map((entry) => entry.provider)).toEqual([
      'acp-claude-acp',
      'acp-codex',
    ])
    // 用户改 id 后 runtime 绑定不漂移
    expect(effectiveRuntimeOf('my-codex', { runtime: 'codex' })).toBe('codex')
    expect(acpProbeConfigKey(resolved.agents['codex'] as AcpAgentConfig)).not.toBe(
      acpProbeConfigKey(resolved.agents['claude-acp'] as AcpAgentConfig),
    )
  })

  it('loads retired markers through the native Loader schema without accepting unknown runtime values', () => {
    const valid = {
      agents: {
        old: { name: 'Old', command: 'old', runtime: 'kimi' },
        generic: { name: 'Generic', command: 'generic' },
      },
    }
    expect(Config(valid).agents.get()['old']?.runtime).toBe('kimi')
    expect(() => Config({ agents: { old: { name: 'Old', command: 'old', runtime: 'unknown' } } })).toThrow(TypeError)
  })

  it('retains retired configurations without poisoning active or generic routes', () => {
    const resolved = acpSettingsSchema({
      agents: {
        kimi: { name: 'Retired legacy', command: 'kimi' },
        old: { name: 'Retired explicit', command: 'kimi', runtime: 'kimi' },
        codex: { name: 'Codex', command: 'codex-acp', runtime: 'codex' },
        custom: { name: 'Custom', command: 'custom-acp' },
      },
    })
    expect(Object.keys(resolved.agents)).toEqual(['kimi', 'old', 'codex', 'custom'])
    expect(resolved.agents['old']?.runtime).toBe('kimi')
    expect(effectiveRuntimeOf('kimi', resolved.agents['kimi'])).toBeUndefined()
    expect(effectiveRuntimeOf('old', resolved.agents['old'])).toBeUndefined()
    expect(acpRegistrationFacts(resolved.agents).map((entry) => entry.provider)).toEqual(['acp-codex', 'acp-custom'])
  })

  it('acpSettingsSchema 收 runtime 字段：合法值保留，非法值/非 string 拒绝', () => {
    for (const runtime of ['devin', 'codex', 'claude', 'codebuddy', 'antigravity'] as const) {
      const resolved = acpSettingsSchema({ agents: { my: { name: 'M', command: 'm', runtime } } })
      expect(resolved.agents['my']).toEqual({ name: 'M', command: 'm', args: [], env: {}, runtime })
    }
    for (const bad of ['gpt', '', 'DEVIN', 42, true, ['devin']]) {
      expect(
        () => acpSettingsSchema({ agents: { my: { name: 'M', command: 'm', runtime: bad } } }),
        JSON.stringify(bad),
      ).toThrow(TypeError)
    }
  })

  it('keeps optional reasoning defaults in Loader settings without changing probe identity', () => {
    const preferences = { defaultReasoningEffort: 'medium', modelDefaultReasoningEfforts: { 'org/model': 'low' } }
    const saved = Config({ agents: { foo: { ...fooAgent, ...preferences } } }).agents.get().foo!
    expect(saved).toEqual({ ...fooAgent, ...preferences })
    expect(acpProbeConfigKey(saved)).toBe(acpProbeConfigKey(fooAgent))
    expect(Config({ agents: { foo: fooAgent } }).agents.get().foo).toEqual(fooAgent)
    const invalid = [null, 42, '', ' ', 'x'.repeat(513), 'two\nlines']
    for (const defaultReasoningEffort of invalid)
      expect(() => Config({ agents: { foo: { ...fooAgent, defaultReasoningEffort } } })).toThrow(TypeError)
    for (const modelDefaultReasoningEfforts of [
      [],
      null,
      { '': 'low' },
      { ['__proto__']: 'low' },
      Object.create({ inherited: 'low' }),
      ...invalid.map((value) => ({ model: value })),
    ])
      expect(() => Config({ agents: { foo: { ...fooAgent, modelDefaultReasoningEfforts } } })).toThrow(TypeError)
  })

  it('runtime 参与 probe 缓存键（runtime 绑定变化必须重探）', () => {
    const profile = { ...devinAgent, runtime: 'devin' as const }
    const key = acpProbeConfigKey(profile)
    expect(key).not.toBe(acpProbeConfigKey(devinAgent))
    expect(key).not.toBe(acpProbeConfigKey({ ...profile, runtime: 'claude' }))
    const restored = acpSettingsSchema({ agents: { devin: profile } })
    expect(acpProbeConfigKey(restored.agents.devin!)).toBe(key)
  })
})

it('requires one explicit opt-in for existing and newly added reviewers, independent of saved models', async () => {
  const { ctx, settings } = fakeHarness()
  const openCode = { name: 'OpenCode', command: 'opencode', args: ['acp'], env: {} }
  settings.seed({
    agents: { devin: devinAgent, work: { ...openCode, openCodeReviewModel: 'local/fast' }, other: fooAgent },
    devinAiApproval: true,
    toolApprovalDefault: 'auto',
  })
  const create = vi.spyOn(ApprovalReviewScope, 'forProfile')
  const configure = vi.spyOn(ApprovalReviewScope.prototype, 'configure')
  const seam = { localExecution: true as const, spawn: vi.fn(), resolveExecutable: vi.fn() }
  await installInstalledProfileRegistry(ctx, settings.config, { subprocess: { ok: true, seam } })
  expect(create).not.toHaveBeenCalled()
  await settings.mutate([{ op: 'set', path: ['aiApproval'], value: true }])
  expect(create.mock.calls.map(([id]) => id).sort()).toEqual(['devin', 'work'])
  expect(configure).toHaveBeenCalledWith(expect.objectContaining({ name: 'Devin' }), 'swe-2-high', undefined, 'ask')
  expect(configure).toHaveBeenCalledWith(expect.objectContaining({ name: 'OpenCode' }), 'local/fast', undefined, 'ask')
  await settings.mutate([{ op: 'set', path: ['highRiskAction'], value: 'deny' }])
  await settings.mutate([{ op: 'set', path: ['agents', 'new-work'], value: openCode }])
  expect(configure).toHaveBeenCalledWith(openCode, '', undefined, 'deny')
  const scopes = create.mock.results.map(({ value }) => value as ApprovalReviewScope)
  expect(scopes).toHaveLength(3)
  expect(scopes.every((scope) => scope.enabled)).toBe(true)
  await settings.mutate([{ op: 'set', path: ['aiApproval'], value: false }])
  expect(scopes.every((scope) => !scope.enabled)).toBe(true)
  expect(settings.config.agents.get().work?.openCodeReviewModel).toBe('local/fast')
  expect(seam.spawn).not.toHaveBeenCalled()
})

describe('acpSettingsSchema', () => {
  it('validates the opt-in reviewer and its exact model before publishing volatile settings', () => {
    const enabled = Config({ aiApproval: true, devinReviewModel: 'reviewer-2' })
    expect(enabled.aiApproval.get()).toBe(true)
    expect(enabled.devinReviewModel.get()).toBe('reviewer-2')
    expect(() => acpSettingsSchema({ aiApproval: 'false' })).toThrow('boolean')
    for (const model of ['', ' bad', 'model\nname', '--cloud', 'a'.repeat(513), null]) {
      expect(() => acpSettingsSchema({ devinReviewModel: model })).toThrow('model')
    }
  })
  it.each([undefined, {}, { agents: {} }, { agents: {}, searchableModelPicker: true }])(
    'resolves an empty or legacy settings section to the defaults (%j)',
    (section) => {
      expect(acpSettingsSchema(section)).toEqual({ agents: {}, aiApproval: false, devinReviewModel: 'swe-2-high' })
    },
  )

  it('解析合法 agents 并补默认值（args/env），保留 loginHint', () => {
    const resolved = acpSettingsSchema({
      agents: {
        devin: {
          name: 'Devin',
          command: 'devin',
          args: ['acp'],
          loginHint: 'devin auth login',
        },
        foo: { name: 'Foo', command: 'foo-cli', env: { A: '1' } },
      },
    })
    expect(resolved.agents['devin']).toEqual({
      name: 'Devin',
      command: 'devin',
      args: ['acp'],
      env: {},
      loginHint: 'devin auth login',
    })
    expect(resolved.agents['foo']).toEqual({ name: 'Foo', command: 'foo-cli', args: [], env: { A: '1' } })
  })

  it.each([
    '/usr/local/bin/agent-cli',
    '/Users/Test User/Agent Tools/agent-cli',
    "/opt/Agent's Tools (local) & helpers/agent-cli",
    String.raw`C:\Users\Test User\Agent Tools\agent-cli.exe`,
    String.raw`C:\Program Files (x86)\Agent & Tools\agent-cli.exe`,
    'C:/Users/测试 用户/Agent Tools/agent-cli.exe',
    String.raw`\\server\Agent Tools\agent-cli.exe`,
    String.raw`\\?\C:\Agent Tools\agent-cli.exe`,
    String.raw`\\?\UNC\server\Agent Tools\agent-cli.exe`,
    './Agent Tools/agent-cli',
    String.raw`..\Agent Tools\agent-cli.exe`,
  ])('preserves an executable path as one command: %s', (command) => {
    const resolved = acpSettingsSchema({ agents: { custom: { name: 'Custom', command, args: ['acp'] } } })
    expect(resolved.agents['custom']).toEqual({ name: 'Custom', command, args: ['acp'], env: {} })
  })

  it.each([
    '/opt/agent\u0000',
    '/opt/agent\nacp',
    String.raw`C:\Agent Tools\agent.exe` + '\r',
    '"C:\\Agent Tools\\agent.exe"',
  ])('rejects control characters and shell-quoted commands: %j', (command) => {
    expect(() => acpSettingsSchema({ agents: { custom: { name: 'Custom', command } } })).toThrow(TypeError)
  })

  it('未知键被剥离；已删除的 profile MCP 与外部委派开关不会继续进入产品配置', () => {
    const resolved = acpSettingsSchema({
      agents: { devin: { name: 'Devin', command: 'devin', typoField: 1, mcpServers: [{ type: 'stdio' }] } },
      projectExternalSubagents: false,
      stray: true,
    })
    expect(resolved).toEqual({
      agents: { devin: { name: 'Devin', command: 'devin', args: [], env: {} } },
      aiApproval: false,
      devinReviewModel: 'swe-2-high',
    })
  })

  it('非法输入逐一拒绝', () => {
    const bad: Array<[string, unknown]> = [
      ['非 object section', 'nope'],
      ['agents 非 object', { agents: [] }],
      ['坏 id（大写）', { agents: { Devin: { name: 'D', command: 'devin' } } }],
      ['坏 id（前导连字符）', { agents: { '-devin': { name: 'D', command: 'devin' } } }],
      ['空 name', { agents: { devin: { name: '', command: 'devin' } } }],
      ['缺 name', { agents: { devin: { command: 'devin' } } }],
      ['空 command', { agents: { devin: { name: 'D', command: '' } } }],
      // 边界：command 是单个可执行名/绝对路径，不是 shell 字符串（参数归 args）
      ['command 含空格（shell 字符串）', { agents: { devin: { name: 'D', command: 'devin acp' } } }],
      ['command 含管道符', { agents: { devin: { name: 'D', command: 'devin|x' } } }],
      ['command 含命令替换', { agents: { devin: { name: 'D', command: '$(x)' } } }],
      ['command 含引号', { agents: { devin: { name: 'D', command: '"devin"' } } }],
      ['args 非数组', { agents: { devin: { name: 'D', command: 'devin', args: 'acp' } } }],
      ['args 非 string 元素', { agents: { devin: { name: 'D', command: 'devin', args: ['acp', 1] } } }],
      ['env 值非 string', { agents: { devin: { name: 'D', command: 'devin', env: { A: 1 } } } }],
      ['loginHint 非 string', { agents: { devin: { name: 'D', command: 'devin', loginHint: 42 } } }],
      // credentialReadPaths 已从用户 schema 删除——作为未知键被 strip，不再校验
    ]
    for (const [label, section] of bad) {
      expect(() => acpSettingsSchema(section), label).toThrow(TypeError)
    }
  })

  it('publishes a native volatile Config and validates before producing a reference', () => {
    const config = Config({ agents: { custom: { name: 'Custom', command: 'custom' } } })
    expect(config.agents.get()).toEqual({ custom: { name: 'Custom', command: 'custom', args: [], env: {} } })
    expect(Object.isFrozen(config.agents.get())).toBe(true)
    expect(() => Config({ agents: { custom: { name: 'Custom' } } })).toThrow()
    expect(Config.dict?.agents?.meta.volatile).toBe(true)
    expect(Config({ agents: {}, searchableModelPicker: true }).agents.get()).toEqual({})
  })

  it(' singleton：同一内置 runtime 的第二个 profile 被拒绝，错误点名已有 profile', () => {
    // 显式 runtime 相撞（绕过 UI 直写 settings 同样被拒）
    expect(() =>
      acpSettingsSchema({
        agents: {
          devin: { name: 'Devin', command: 'devin', args: ['acp'], runtime: 'devin' },
          'my-devin': { name: 'Devin Alt', command: 'devin-alt', runtime: 'devin' },
        },
      }),
    ).toThrow(/agents\.my-devin duplicates the built-in runtime "devin" already bound by agents\.devin \("Devin"\)/)
    // 显式 runtime 与 id 回退相撞（后者无 runtime 字段、id 恰为内置 runtime id）
    expect(() =>
      acpSettingsSchema({
        agents: {
          devin: { name: 'Devin', command: 'devin', args: ['acp'] },
          'devin-next': { name: 'Devin Next', command: 'devin-next', runtime: 'devin' },
        },
      }),
    ).toThrow(/already bound by agents\.devin/)
    // 两个 id 回退相撞不可能（id 本身唯一），但 id 回退 + 同名显式绑定必撞
    expect(() =>
      acpSettingsSchema({
        agents: {
          claude: { name: 'Claude', command: 'claude-agent-acp', runtime: 'claude' },
          'claude-deepseek': { name: 'Claude DS', command: 'claude-agent-acp', runtime: 'claude' },
        },
      }),
    ).toThrow(
      /agents\.claude-deepseek duplicates the built-in runtime "claude" already bound by agents\.claude \("Claude"\)/,
    )
  })

  it(' singleton：内置 runtime 各一可共存；generic profile（无 runtime 身份）多实例不受限', () => {
    const resolved = acpSettingsSchema({
      agents: {
        devin: { name: 'Devin', command: 'devin', args: ['acp'], runtime: 'devin' },
        claude: { name: 'Claude', command: 'claude-agent-acp', runtime: 'claude' },
        codex: { name: 'Codex', command: 'codex-acp', runtime: 'codex' },
        codebuddy: { name: 'CodeBuddy', command: 'codebuddy-code', args: ['--acp'], runtime: 'codebuddy' },
        foo: { name: 'Foo', command: 'foo-cli' },
        bar: { name: 'Bar', command: 'bar-cli' },
      },
    })
    expect(Object.keys(resolved.agents).sort()).toEqual(['bar', 'claude', 'codebuddy', 'codex', 'devin', 'foo'])
    // generic profile 即便 command 相同也不受 singleton 约束（身份 = 稳定 profile id）
    expect(() =>
      acpSettingsSchema({
        agents: {
          foo: { name: 'Foo', command: 'foo-cli' },
          'foo-copy': { name: 'Foo Copy', command: 'foo-cli' },
        },
      }),
    ).not.toThrow()
    const genericAntigravityIds = acpSettingsSchema({
      agents: {
        antigravity: { name: 'Custom A', command: 'custom-a-acp' },
        'antigravity-acp': { name: 'Custom B', command: 'custom-b-acp' },
      },
    })
    expect(effectiveRuntimeOf('antigravity', genericAntigravityIds.agents.antigravity)).toBeUndefined()
    expect(effectiveRuntimeOf('antigravity-acp', genericAntigravityIds.agents['antigravity-acp'])).toBeUndefined()
  })
})

describe('纯函数：registration facts / probe 配置 hash', () => {
  it('acpRegistrationFacts 按 provider 排序（settings 文档键重排不算路由变更）', () => {
    const facts = acpRegistrationFacts({ foo: fooAgent, devin: devinAgent })
    expect(facts).toEqual([
      { provider: 'acp-devin', displayName: 'Devin' },
      { provider: 'acp-foo', displayName: 'Foo Agent' },
    ])
    // 键序不同 → 同一 facts（JSON 比较相同）
    const reordered = acpRegistrationFacts({ devin: devinAgent, foo: fooAgent })
    expect(JSON.stringify(reordered)).toBe(JSON.stringify(facts))
  })

  it('keys probe results by launch inputs without exposing environment values', () => {
    const base = acpProbeConfigKey(devinAgent)
    expect(acpProbeConfigKey({ ...devinAgent, command: 'devin2' })).not.toBe(base)
    expect(acpProbeConfigKey({ ...devinAgent, args: ['acp', '--verbose'] })).not.toBe(base)
    expect(acpProbeConfigKey({ ...devinAgent, name: 'Renamed' })).toBe(base)
    expect(acpProbeConfigKey({ ...devinAgent, loginHint: 'other login' })).toBe(base)

    const env = { A: 'first-sensitive-value', B: 'second-sensitive-value' }
    const withEnv = acpProbeConfigKey({ ...devinAgent, env })
    expect(withEnv).not.toBe(base)
    expect(withEnv).not.toContain(env.A)
    expect(withEnv).not.toContain(env.B)
    expect(acpProbeConfigKey({ ...devinAgent, env: { B: env.B, A: env.A } })).toBe(withEnv)
    const changes: Record<string, string>[] = [
      { A: 'rotated', B: env.B },
      { A: env.A, B: 'rotated' },
      { A: env.B, B: env.A },
      { A: env.A, C: env.B },
      { ...env, C: '3' },
    ]
    for (const changed of changes) expect(acpProbeConfigKey({ ...devinAgent, env: changed })).not.toBe(withEnv)
  })
})

describe('installInstalledProfileRegistry：注册/替换调用序列', () => {
  it('preserves delegated Host policy across admission, restore and route removal', async () => {
    const { ctx, settings } = fakeHarness()
    await installInstalledProfileRegistry(ctx, settings.config)
    await settings.replace({ agents: { devin: devinAgent } })
    const events = [
      { type: 'sandbox/mode', data: { mode: 'workspace-write', source: 'delegation' } },
      { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    ]
    const append = vi.fn(() => {
      throw new Error('policy must not be rewritten')
    })
    const session = withSessionFacts({
      header: { origin: 'subagent' },
      requestHeader: () => undefined,
      snapshotEvents: () => [...events],
      append,
    })
    const agent = { id: 'resumed-member', ctx, options: { provider: 'acp-devin' }, session } as unknown as Agent
    const dispatch = agentEvents(ctx, agent)
    const message = createUserMessage({ content: [{ type: 'text', text: 'Continue' }], source: { kind: 'user' } })
    await dispatch.serial('agent/created', { source: 'resume' })
    dispatch.emit('agent/inbox/claimed', { message, turn: 1 })
    const next = vi.fn(async () => ({ kind: 'enter' as const, messages: [message] }))
    await dispatch.waterfall(
      'agent/pre-step',
      {
        messages: [message],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: { provider: 'acp-devin', model: 'fixture' },
      },
      next,
    )
    expect(next).toHaveBeenCalledOnce()
    await settings.replace({ agents: {} })
    dispatch.emit('agent/inbox/claimed', { message, turn: 2 })
    expect(append).not.toHaveBeenCalled()
    expect(session.snapshotEvents()).toEqual(events)
  })

  it('replaces only ACP delegation context after downstream assembly, leaving native policy and other plugins intact', async () => {
    const { ctx, settings } = fakeHarness()
    await installInstalledProfileRegistry(ctx, settings.config)
    await settings.replace({ agents: { devin: devinAgent } })
    const assemble = (provider: string, next: () => Promise<PromptPresentation>) =>
      ctx.waterfall(
        'system-prompt/assemble',
        { sections: [], contexts: [], variables: {} },
        { agent: { options: { provider } } } as AssembleContext,
        next,
      )
    const original = {
      sections: [],
      contexts: [
        { name: 'subagent:delegation', text: 'native fixed delegation' },
        { name: 'approval:policy', text: 'ask' },
        { name: 'other-plugin', text: 'preserved contribution' },
      ],
      variables: {},
    }
    for (const provider of ['deepseek', 'acp-unknown', undefined]) {
      const downstream = { ...original, variables: { provider } }
      // A stale ACP constructor must not rewrite the selected native model's contexts.
      expect(await assemble('acp-devin', async () => downstream)).toBe(downstream)
    }
    const result = await assemble('deepseek', async () => ({
      ...original,
      variables: { provider: 'acp-devin' },
    }))
    expect(result.contexts[0]).toEqual({
      name: 'dsh-acp:delegation',
      text: expect.stringContaining('Agent <name> sent a message:'),
    })
    expect(result.contexts.slice(1, 3)).toEqual(original.contexts.slice(1))
    expect(result.contexts[3]).toMatchObject({ text: expect.stringContaining('applies only to DSH tools') })
    for (const entry of original.contexts.slice(0, 2)) {
      const onlyOne = await assemble('acp-devin', async () => ({
        ...original,
        contexts: [entry],
        variables: { provider: 'acp-devin' },
      }))
      expect(onlyOne.contexts.filter(({ name }) => name === 'dsh-acp:tool-policy-scope')).toHaveLength(1)
      expect(onlyOne.contexts.some(({ name }) => name === 'dsh-acp:delegation')).toBe(
        entry.name === 'subagent:delegation',
      )
    }
    expect(original.contexts[0]!.text).toBe('native fixed delegation')
    expect(result.sections).toBe(original.sections)
    const suppressed = { ...original, variables: { provider: 'acp-devin' }, contexts: [] }
    expect((await assemble('acp-devin', async () => suppressed)).contexts).toEqual([])
  })

  it('空配置 dormant：启动不注册任何路由，初始 settings 快照后 ready', async () => {
    const { ctx, llm, settings } = fakeHarness()
    const registry = await installInstalledProfileRegistry(ctx, settings.config)
    await expect(registry.ready).resolves.toBeUndefined()
    expect(llm.calls).toEqual([])
  })

  it('does not register retired profiles and withdraws a route when its binding is retired', async () => {
    const { ctx, settings, llm } = fakeHarness()
    const registry = await installInstalledProfileRegistry(ctx, settings.config)
    const old = { ...fooAgent, runtime: 'kimi' as const }
    await settings.replace({ agents: { kimi: fooAgent, old, foo: fooAgent } })
    expect(llm.calls).toEqual(['registerAdapter:acp-foo'])
    expect(registry.agents().size).toBe(3)
    expect(registry.resolveRoute('acp-kimi')).toBeUndefined()
    expect(registry.resolveRoute('acp-old')).toBeUndefined()
    expect(registry.resolveRoute('acp-foo')?.id).toBe('foo')
    await settings.replace({ agents: { kimi: fooAgent, old, foo: old } })
    expect(llm.calls.at(-1)).toBe('adapter.dispose')
    expect(registry.resolveRoute('acp-foo')).toBeUndefined()
    expect(registry.agents().get('foo')?.runtime).toBe('kimi')
  })

  it('registers the first configured Agent under its own route', async () => {
    const { ctx, llm, settings } = fakeHarness()
    await installInstalledProfileRegistry(ctx, settings.config)
    await settings.mutate([{ op: 'set', path: ['agents', 'devin'], value: { ...devinAgent } }])
    expect(llm.calls).toEqual(['registerAdapter:acp-devin'])
    expect(llm.adapters).toHaveLength(1)
    expect(llm.adapters[0]).toBeDefined()
  })

  it('增删 agent 维持每 profile 的独立注册并回收删除项', async () => {
    const { ctx, llm, settings } = fakeHarness()
    await installInstalledProfileRegistry(ctx, settings.config)
    await settings.mutate([{ op: 'set', path: ['agents', 'devin'], value: { ...devinAgent } }])
    await settings.mutate([{ op: 'set', path: ['agents', 'foo'], value: { ...fooAgent } }])
    await settings.mutate([{ op: 'unset', path: ['agents', 'devin'] }])
    expect(llm.calls).toEqual([
      'registerAdapter:acp-devin',
      'adapter.replace:acp-devin',
      'registerAdapter:acp-foo',
      'adapter.replace:acp-foo',
      'adapter.dispose',
    ])
    expect(llm.adapters).toHaveLength(2)
  })

  it('改名是注册事实：replace 同一路由集以刷新选择器标签', async () => {
    const { ctx, llm, settings } = fakeHarness()
    await installInstalledProfileRegistry(ctx, settings.config)
    await settings.mutate([{ op: 'set', path: ['agents', 'devin'], value: { ...devinAgent } }])
    await settings.mutate([{ op: 'set', path: ['agents', 'devin', 'name'], value: 'Devin Pro' }])
    expect(llm.calls).toEqual(['registerAdapter:acp-devin', 'adapter.replace:acp-devin'])
  })

  it('refreshes only the affected model catalog after changing reasoning defaults', async () => {
    const { ctx, llm, settings } = fakeHarness()
    settings.seed({ agents: { foo: fooAgent, devin: devinAgent } })
    await installInstalledProfileRegistry(ctx, settings.config)
    llm.calls.length = 0
    const set = (preferences: Partial<AcpAgentConfig>) =>
      settings.mutate([{ op: 'set', path: ['agents', 'foo'], value: { ...fooAgent, ...preferences } }])
    await set({ defaultReasoningEffort: 'low' })
    await set({ modelDefaultReasoningEfforts: { a: 'high', b: 'low' } })
    await set({ modelDefaultReasoningEfforts: { b: 'low', a: 'high' }, loginHint: 'login' })
    await set({})
    expect(llm.calls).toEqual(Array(3).fill('adapter.replace:acp-foo'))
    expect(llm.adapters).toHaveLength(2)
  })

  it('launch identity 变化刷新注册，loginHint 单独变化不刷新', async () => {
    const { ctx, llm, settings } = fakeHarness()
    await installInstalledProfileRegistry(ctx, settings.config)
    await settings.mutate([{ op: 'set', path: ['agents', 'devin'], value: { ...devinAgent } }])
    llm.calls.length = 0
    await settings.mutate([{ op: 'set', path: ['agents', 'devin', 'loginHint'], value: 'devin login --new' }])
    await settings.mutate([{ op: 'set', path: ['agents', 'devin', 'args'], value: ['acp', '--verbose'] }])
    expect(llm.calls).toEqual(['adapter.replace:acp-devin'])
  })

  it('删空回收全部 profile 注册，后续添加重新创建独立注册', async () => {
    const { ctx, llm, settings } = fakeHarness()
    await installInstalledProfileRegistry(ctx, settings.config)
    await settings.mutate([{ op: 'set', path: ['agents', 'devin'], value: { ...devinAgent } }])
    await settings.replace({ agents: {} })
    expect(llm.calls).toEqual(['registerAdapter:acp-devin', 'adapter.dispose'])
    // 之后再加回来：新 profile 注册
    await settings.mutate([{ op: 'set', path: ['agents', 'foo'], value: { ...fooAgent } }])
    expect(llm.calls[llm.calls.length - 1]).toBe('registerAdapter:acp-foo')
    expect(llm.adapters).toHaveLength(2)
  })

  it('withdraws the deleted profile route and preserves the other profile', async () => {
    const { ctx, settings } = fakeHarness()
    const registry = await installInstalledProfileRegistry(ctx, settings.config)
    await settings.mutate([{ op: 'set', path: ['agents', 'devin'], value: { ...devinAgent } }])
    await settings.mutate([{ op: 'set', path: ['agents', 'foo'], value: { ...fooAgent } }])
    await settings.mutate([{ op: 'unset', path: ['agents', 'devin'] }])
    expect(registry.resolveRoute('acp-devin')).toBeUndefined()
    expect(registry.resolveRoute('acp-foo')).toEqual({ id: 'foo', config: fooAgent })
  })

  it('settings 文档键重排不触发任何注册动作', async () => {
    const { ctx, llm, settings } = fakeHarness()
    await installInstalledProfileRegistry(ctx, settings.config)
    await settings.mutate([
      { op: 'set', path: ['agents', 'devin'], value: { ...devinAgent } },
      { op: 'set', path: ['agents', 'foo'], value: { ...fooAgent } },
    ])
    llm.calls.length = 0
    await settings.replace({ agents: { foo: { ...fooAgent }, devin: { ...devinAgent } } })
    expect(llm.calls).toEqual([])
  })

  it('非法写入被 schema 拒绝，既有路由不变', async () => {
    const { ctx, llm, settings } = fakeHarness()
    await installInstalledProfileRegistry(ctx, settings.config)
    await settings.mutate([{ op: 'set', path: ['agents', 'devin'], value: { ...devinAgent } }])
    llm.calls.length = 0
    await expect(settings.replace({ agents: { Broken: { name: 'B', command: 'b' } } })).rejects.toThrow(TypeError)
    expect(llm.calls).toEqual([])
  })

  it('resolveRoute：acp-<id> 命中，外部路由与未知 id 返回 undefined', async () => {
    const { ctx, settings } = fakeHarness()
    const registry = await installInstalledProfileRegistry(ctx, settings.config)
    expect(registry.resolveRoute('acp-devin')).toBeUndefined()
    await settings.mutate([{ op: 'set', path: ['agents', 'devin'], value: { ...devinAgent } }])
    // 解析结果携带 id+config，消费方使用共享 runtime 身份规则
    expect(registry.resolveRoute('acp-devin')).toEqual({ id: 'devin', config: devinAgent })
    await settings.mutate([{ op: 'set', path: ['agents', 'foo'], value: { ...fooAgent } }])
    expect(registry.resolveRoute('acp-foo')).toEqual({ id: 'foo', config: fooAgent })
    expect(registry.resolveRoute('deepseek')).toBeUndefined()
    expect(registry.resolveRoute('acp-ghost')).toBeUndefined()
    expect(registry.agents().get('devin')).toEqual(devinAgent)
  })

  it('launch identity 快路径更新 active config 并刷新 route registration', async () => {
    const { ctx, llm, settings } = fakeHarness()
    const registry = await installInstalledProfileRegistry(ctx, settings.config)
    await settings.mutate([{ op: 'set', path: ['agents', 'devin'], value: { ...devinAgent } }])
    llm.calls.length = 0
    const next = { ...devinAgent, command: 'devin-next', env: { TOKEN: 'rotated' } }
    await settings.mutate([{ op: 'set', path: ['agents', 'devin'], value: next }])
    expect(llm.calls).toContain('adapter.replace:acp-devin')
    expect(registry.resolveRoute('acp-devin')?.config).toEqual(next)
    await settings.mutate([{ op: 'set', path: ['agents', 'devin', 'runtime'], value: 'claude' }])
    expect(llm.calls.filter((call) => call === 'adapter.replace:acp-devin')).toHaveLength(2)
  })

  it('新 profile 注册冲突时回滚新增项并保留旧 active route', async () => {
    const { ctx, settings } = fakeHarness({ failOnRoute: 'acp-foo' })
    const registry = await installInstalledProfileRegistry(ctx, settings.config)
    await settings.mutate([
      { op: 'set', path: ['agents', 'devin'], value: { ...devinAgent, allowUnobservedRestoredWrites: true } },
    ])
    const close = vi.spyOn(AcpProfileAdapter.prototype, 'close')
    await settings
      .mutate([
        {
          op: 'set',
          path: ['agents', 'devin'],
          value: { ...devinAgent, name: 'Devin New', allowUnobservedRestoredWrites: false },
        },
        { op: 'set', path: ['agents', 'foo'], value: { ...fooAgent } },
      ])
      .catch(() => undefined)
    expect(close).toHaveBeenCalledOnce()
    expect(registry.resolveRoute('acp-foo')).toBeUndefined()
    expect(registry.resolveRoute('acp-devin')?.config.name).toBe('Devin')
    expect(registry.resolveRoute('acp-devin')?.config.allowUnobservedRestoredWrites).toBe(false)
    await settings.mutate([{ op: 'set', path: ['agents', 'devin', 'name'], value: 'Devin Again' }])
    expect(registry.resolveRoute('acp-devin')?.config.name).toBe('Devin')
    await settings.mutate([{ op: 'set', path: ['agents', 'devin', 'command'], value: 'devin-next' }])
    expect(registry.resolveRoute('acp-devin')).toBeUndefined()
  })
})

// ---------- 边界：版本兼容状态派生（readiness 钉版比对） ----------

describe('acpVersionCompatibility（readiness 的纯函数核心）', () => {
  it('无版本参考 / 无握手版本 → null（诚实空缺）；空串参考同 null', () => {
    expect(acpVersionCompatibility(undefined, '1.2.3')).toBeNull()
    expect(acpVersionCompatibility(null, '1.2.3')).toBeNull()
    expect(acpVersionCompatibility('', '1.2.3')).toBeNull()
    expect(acpVersionCompatibility('1.11.0', undefined)).toBeNull()
    expect(acpVersionCompatibility('1.11.0', null)).toBeNull()
  })

  it('registry 版本参考精确比对（trim 后）：等 → current，不等 → different', () => {
    expect(acpVersionCompatibility('1.11.0', '1.11.0')).toBe('current')
    expect(acpVersionCompatibility('1.11.0', ' 1.11.0 ')).toBe('current')
    expect(acpVersionCompatibility('1.11.0', '1.11.1')).toBe('different')
    expect(acpVersionCompatibility('0.77.0', '0.76.0')).toBe('different')
  })
})

it('forwards actual host session disposal to all ACP adapters', async () => {
  const { ctx, settings, llm } = fakeHarness()
  await installInstalledProfileRegistry(ctx, settings.config)
  await settings.replace({
    agents: {
      devin: {
        name: 'Devin',
        command: 'devin',
        args: ['acp'],
        env: {},
        loginHint: 'devin auth login',
        runtime: 'devin',
      },
      codex: { name: 'Codex', command: 'codex-acp', args: [], env: {}, loginHint: 'codex login', runtime: 'codex' },
    },
  })
  const closed: unknown[] = []
  for (const value of llm.adapters) {
    const adapter = value as { disposeSession(session: unknown): Promise<void> }
    adapter.disposeSession = async (session) => {
      closed.push(session)
    }
  }
  const session = { id: 'disposed-session' }
  await ctx.parallel('session/disposed', session as never)
  expect(closed).toEqual([session, session])
})

it('treats catalog identity as metadata while preserving host schema validation', () => {
  const config: AcpAgentConfig = { name: 'Custom', command: 'custom', args: [], env: {}, catalogId: 'codex-acp' }
  expect(acpSettingsSchema({ agents: { custom: config } }).agents['custom']).toEqual(config)
  expect(effectiveRuntimeOf('custom', config)).toBeUndefined()
  expect(acpProbeConfigKey(config)).toBe(acpProbeConfigKey({ ...config, catalogId: 'future-agent' }))
  expect(() => acpSettingsSchema({ agents: { custom: { ...config, catalogId: '../codex' } } })).toThrow('catalogId')
})

it('validates and preserves delegation and exact-workspace options on the installed Host settings path', () => {
  const profile = { name: 'OpenCode', command: 'opencode', args: ['acp'], env: {} }
  const options = { delegatedMode: 'build', nativeFileTools: ['read', 'grep'], nativeFileWorkspaces: ['/project'] }
  const raw = { agents: { oc: { ...profile, ...options } }, followParentMode: true, delegationInteraction: 'team' }
  expect(Config(raw).agents.get().oc).toMatchObject(options)
  expect(Config(raw).delegationInteraction?.get()).toBe('team')
  expect(Config(raw).followParentMode?.get()).toBe(true)
  for (const patch of [{ nativeFileWorkspaces: ['.'] }, { nativeFileTools: ['delete'] }, { delegatedMode: 1 }])
    expect(() => Config({ agents: { oc: { ...profile, ...patch } } })).toThrow()
  expect(() => Config({ ...raw, delegationInteraction: 'allow' })).toThrow()
})

it('requires a per-Agent boolean to defer unseen restored writes to DSH', () => {
  const settings = (value: unknown) =>
    Config({
      agents: {
        devin: devinAgent,
        other: { ...fooAgent, allowUnobservedRestoredWrites: value },
      },
    }).agents.get()
  expect(settings(true).devin?.allowUnobservedRestoredWrites).toBeUndefined()
  expect(settings(true).other?.allowUnobservedRestoredWrites).toBe(true)
  expect(settings(false).other?.allowUnobservedRestoredWrites).toBe(false)
  for (const value of ['true', 1, null]) expect(() => settings(value)).toThrow('allowUnobservedRestoredWrites')
})

it('accepts quota refresh only for explicit custom Codex and Devin profiles with eligible login sources', () => {
  const base = { name: 'Work', command: 'team-agent', runtime: 'codex', args: [], env: {} }
  const settings = (patch: object) => Config({ agents: { codex: { ...base, ...patch } } }).agents.get().codex!
  expect(settings({}).autoRefreshAccount).toBeUndefined()
  expect(settings({ autoRefreshAccount: false }).autoRefreshAccount).toBeUndefined()
  expect(() => settings({ autoRefreshAccount: 'true' })).toThrow('autoRefreshAccount')
  const enabled = (patch: object) => settings({ autoRefreshAccount: true, ...patch })
  expect(enabled({}).autoRefreshAccount).toBe(true)
  expect(enabled({ runtime: 'devin', args: ['acp'] }).autoRefreshAccount).toBe(true)
  expect(acpProbeConfigKey(enabled({}))).toBe(acpProbeConfigKey(settings({})))
  for (const patch of [
    { runtime: undefined },
    { runtime: 'claude' },
    { command: 'codex-acp' },
    { command: 'node' },
    { args: ['--other'] },
    { env: { CODEX_HOME: './relative' } },
    { env: { WRAPPER_ACCOUNT: 'other' } },
    { runtime: 'devin', args: ['acp'], env: { HOME: '/tmp/other' } },
  ])
    expect(enabled(patch).autoRefreshAccount).toBeUndefined()
})

it('stores exact project tool grants only for direct OpenCode profiles', () => {
  const profile = { name: 'OpenCode', command: '/opt/bin/opencode', args: ['acp'], env: {} }
  const rows = [
    { directory: '/tmp/a b', tool: 'todo_write' },
    { directory: 'C:\\work', tool: 'my-tool' },
  ]
  const settings = (patch: object) => Config({ agents: { oc: { ...profile, ...patch } } }).agents.get().oc
  expect(settings({})).not.toHaveProperty('openCodeProjectTools')
  expect(settings({ openCodeProjectTools: rows })).toMatchObject({ openCodeProjectTools: rows })
  expect(settings({ openCodeProjectTools: [] })).not.toHaveProperty('openCodeProjectTools')
  for (const row of [
    null,
    { directory: 'relative', tool: 'todo_write' },
    ...['*', 'foo/bar', 'a'.repeat(129)].map((tool) => ({ directory: '/tmp', tool })),
  ])
    expect(() => settings({ openCodeProjectTools: [row] })).toThrow()
  for (const patch of [
    { command: 'wrapper' },
    { command: './tools/opencode' },
    { args: ['run'] },
    { runtime: 'devin' },
  ])
    expect(() => settings({ ...patch, openCodeProjectTools: rows })).toThrow()
})
