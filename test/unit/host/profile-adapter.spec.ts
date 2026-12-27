import { user } from '../../support/profile-adapter.ts'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { withSessionFacts } from '../../support/session-facts.ts'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as projectProbe from '../../../src/host/composition/opencode-project-probe.ts'
import { tmpdir } from 'node:os'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'
import { BlockAssembler, createUserMessage, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, UserMessage } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import {
  ACP_AGENT_MANAGED_MODEL_ID,
  ACP_CURRENT_CONFIG_MODEL_ID,
  acpDeclaredModelRoute,
} from '../../../src/contract/model-selection.ts'
import { acpProbeConfigKey } from '../../../src/domain/session/agent-config.ts'
import { profileLaunchIdentityHash } from '../../../src/domain/session/launch-fingerprint.ts'
import type { AcpAgentConfig } from '../../../src/domain/session/agent-config.ts'
import { AcpRemoteService } from '../../../src/remote/service.ts'
import type { DispatchLedgerStore, DispatchRecord } from '../../../src/runtime/session/dispatch-ledger.ts'
import type { AcpSidecar } from '../../../src/persistence/sidecar.ts'
import { AcpSessionFacts, acpSessionView } from '../../../src/host/composition/session-facts.ts'

const profile = (command = 'agent', env: Record<string, string> = {}): AcpAgentConfig => ({
  name: 'Test',
  command,
  args: ['acp'],
  env,
})
const request = (sessionId: string, messages: GenerateOptions['messages']) =>
  markAgentLoopRequest({ provider: 'acp-test', model: 'model-a', sessionId: sessionId as never, messages })
const session = (message: UserMessage, seq = 2) =>
  withSessionFacts({
    header: { cwd: '/workspace' },
    inheritedEventCount: 0,
    snapshotEvents: () => [
      { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
      { type: 'user/message', seq, data: message },
    ],
  })

class Ledger implements DispatchLedgerStore {
  records: DispatchRecord[] = []
  failBegin = false
  async begin(record: DispatchRecord): Promise<void> {
    if (this.failBegin) throw new Error('WAL unavailable')
    if (this.records.some((entry) => entry.key === record.key || entry.state === 'dispatch-uncertain'))
      throw new Error('ACP_RECOVERY_REQUIRED')
    this.records = [record]
  }
  async settle(_sessionId: string, key: string): Promise<void> {
    const record = this.records.find((entry) => entry.key === key)
    if (record !== undefined) this.records = [{ ...record, state: 'settled' }]
  }
  async read(_sessionId: string, key: string): Promise<DispatchRecord | undefined> {
    return this.records.find((entry) => entry.key === key)
  }
}

function seam(): { ok: true; seam: never } {
  return { ok: true, seam: undefined as never }
}

const durableSidecar = {
  append: async () => undefined,
  readLatestBinding: async () => undefined,
  readModeIntent: async () => undefined,
  readRecoveryState: async () => undefined,
  writeRecoveryState: async () => undefined,
  writeOptionSnapshot: async () => undefined,
} as unknown as AcpSidecar

describe('AcpProfileAdapter generation and dispatch boundaries', () => {
  it.each([
    { kind: 'acp-handoff', operationId: 'handoff', part: 'delivery', launchIdentity: 'replaced' },
    {
      kind: 'dsh-acp-adapter/agent-task',
      sourceSessionId: 'owner',
      requestKey: 'task',
      agent: 'test',
      model: 'mock',
      profileIdentity: 'replaced',
    },
  ] as const)('refuses $kind before connecting to a replacement CLI', async (source) => {
    const message = createUserMessage({
      source,
      content: [{ type: 'text', text: 'private document' }],
    })
    let spawned = false
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile(),
      seam(),
      () => session(message),
      new Ledger(),
      undefined,
      () => {
        spawned = true
        throw new Error('unexpected transport')
      },
      durableSidecar,
    )
    await expect(
      adapter
        .stream(request('transfer', [message]))
        [Symbol.asyncIterator]()
        .next(),
    ).rejects.toThrow('selected for this request changed')
    expect(spawned).toBe(false)
  })
  it.each(['delivery', 'task'] as const)('checks the %s workspace before acquiring an ACP transport', async (part) => {
    const identity = profileLaunchIdentityHash('test', profile(), process.env, false)
    const launchScope = { workspaceId: 'original', cwd: '/workspace' }
    const source =
      part === 'delivery'
        ? ({ kind: 'acp-handoff', operationId: 'handoff', part, launchIdentity: identity, launchScope } as const)
        : ({
            kind: 'dsh-acp-adapter/agent-task',
            sourceSessionId: 'owner',
            requestKey: 'task',
            agent: 'test',
            model: 'model-a',
            profileIdentity: identity,
            launchScope,
          } as const)
    const message = createUserMessage({ source, content: [{ type: 'text', text: 'private text' }] })
    let spawned = false
    const ledger = new Ledger()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile(),
      seam(),
      () => Object.assign(session(message), { transferLocation: { workspaceId: 'moved', cwd: '/workspace' } }),
      ledger,
      undefined,
      () => {
        spawned = true
        throw new Error('unexpected transport')
      },
      durableSidecar,
    )
    await expect(
      adapter
        .stream(request('transfer', [message]))
        [Symbol.asyncIterator]()
        .next(),
    ).rejects.toThrow('working location')
    expect(spawned).toBe(false)
    expect(ledger.records).toHaveLength(0)
  })
  it.each(['cwd', 'host'])('clears the dispatch guard when %s changes at the wire', async (change) => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    let remote = false
    ctx.provide('sessions', { get: () => ({ id: 'transfer' }) } as never)
    ctx.provide('workingDirectory', {
      host: () => (remote ? { id: 'ssh-dev', cwd: '/workspace' } : undefined),
    } as never)
    const launchScope = { workspaceId: null, cwd: '/workspace' }
    const message = createUserMessage({
      source: {
        kind: 'acp-handoff',
        operationId: 'transfer',
        part: 'delivery',
        launchIdentity: profileLaunchIdentityHash('test', profile(), process.env, false),
        launchScope,
      },
      content: [{ type: 'text', text: 'reviewed draft' }],
    })
    const live = Object.assign(session(message), { transferLocation: launchScope })
    const ledger = new Ledger()
    let wireAttempts = 0
    let sawGuard = false
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile(),
      seam(),
      () => live,
      ledger,
      undefined,
      () => ({
        acpSessionId: 'remote',
        start: async () => undefined,
        prompt: async (...args) => {
          sawGuard = ledger.records.length === 1
          if (change === 'cwd') live.transferLocation = { ...launchScope, cwd: '/different' }
          else remote = true
          args[6]?.beforeDispatch?.()
          wireAttempts++
          return { stopReason: 'end_turn' } as never
        },
        close: async () => undefined,
      }),
      {
        ...durableSidecar,
        clearDispatch: async (_session: unknown, key?: string) => {
          ledger.records = ledger.records.filter((r) => r.key !== key)
        },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ctx,
    )
    await expect(
      (async () => {
        for await (const _ of adapter.stream(request('transfer', [message]))) {
          /* consume */
        }
      })(),
    ).rejects.toMatchObject({ code: 'ACP_PROMPT_NOT_DISPATCHED' })
    expect(wireAttempts).toBe(0)
    expect(sawGuard).toBe(true)
    expect(ledger.records).toEqual([])
  })
  it('retires replaced probes without delaying the next directory and waits for every generation on close', async () => {
    let current = profile('first')
    const release = Promise.withResolvers<void>()
    const retired: string[] = []
    const factory = vi.fn(({ command }: AcpAgentConfig) => ({
      listModels: async (provider: string) => [{ provider, name: command, id: command }],
      close: async () => {
        retired.push(command)
        if (command === 'first') await release.promise
      },
    }))
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      () => undefined,
      new Ledger(),
      factory,
    )
    try {
      const list = async () => (await adapter.listModels('acp-test')).map((model) => model.id)
      expect(await list()).toEqual(['first'])
      current = profile('second')
      expect(await list()).toEqual(['second'])
      current = { ...current, defaultReasoningEffort: 'high' }
      expect(await list()).toEqual(['second'])
      expect(retired).toEqual(['first'])
      const settled = vi.fn()
      const closing = adapter.close().then(settled)
      await new Promise((resolve) => setImmediate(resolve))
      expect(retired).toEqual(['first', 'second'])
      expect(settled).not.toHaveBeenCalled()
      release.resolve()
      await closing
      expect(settled).toHaveBeenCalledOnce()
      expect(factory).toHaveBeenCalledTimes(2)
    } finally {
      release.resolve()
      await adapter.close()
    }
  })

  it('reports a retired probe failure only after the replacement has also been closed', async () => {
    let current = profile('old')
    const failure = new Error('retired probe cleanup')
    const closed: string[] = []
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      () => undefined,
      new Ledger(),
      ({ command }) => ({
        listModels: async () => [],
        close: async () => {
          closed.push(command)
          if (command === 'old') throw failure
        },
      }),
    )
    current = profile('new')
    await adapter.listModels('acp-test')
    await new Promise((resolve) => setImmediate(resolve))
    await expect(adapter.close()).rejects.toMatchObject({ errors: [{ errors: [failure] }] })
    expect(closed).toEqual(['old', 'new'])
  })

  it('rejects late probe admission while closing and after an adapter is disposed', async () => {
    const release = Promise.withResolvers<void>()
    const factory = vi.fn(() => ({
      listModels: async () => [{ id: 'a', name: 'A', provider: 'acp-test' }],
      close: () => release.promise,
    }))
    const adapter = new AcpProfileAdapter('test', profile, seam(), () => undefined, new Ledger(), factory)
    const closing = adapter.close()
    try {
      expect(await adapter.listModels('acp-test')).toEqual([])
      expect(adapter.probeSnapshot('acp-test')).toBeUndefined()
      release.resolve()
      await closing
      await expect(adapter.resolveModel('acp-test', 'a')).rejects.toMatchObject({ code: 'ACP_UNKNOWN_PROFILE' })
      expect(factory).toHaveBeenCalledOnce()
    } finally {
      release.resolve()
      await closing
    }
  })

  it('closes the live runtime while independent probe cleanup is pending', async () => {
    const message = user('hello')
    const release = Promise.withResolvers<void>()
    const close = vi.fn(async () => {})
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => session(message),
      new Ledger(),
      () => ({ listModels: async () => [], close: () => release.promise }),
      () => ({
        acpSessionId: 'active',
        start: async () => undefined,
        prompt: async () => ({ stopReason: 'end_turn' }) as never,
        close,
      }),
      durableSidecar,
    )
    try {
      for await (const _ of adapter.stream(request('active', [message]))) {
        /* drain */
      }
      expect(close).not.toHaveBeenCalled()
      const settled = vi.fn()
      const closing = adapter.close().then(settled)
      await new Promise((resolve) => setImmediate(resolve))
      expect(close).toHaveBeenCalledOnce()
      expect(settled).not.toHaveBeenCalled()
      release.resolve()
      await closing
      expect(settled).toHaveBeenCalledOnce()
    } finally {
      release.resolve()
      await adapter.close()
    }
  })

  it('shares one profile probe cache between picker and health, including recheck', async () => {
    const current = profile('shared-agent')
    let snapshot: unknown
    let spawns = 0
    let cacheValid = false
    const models = [{ id: 'model-a', name: 'Model A', provider: 'acp-shared' }]
    const adapter = new AcpProfileAdapter(
      'shared',
      () => current,
      seam(),
      () => undefined,
      new Ledger(),
      () => ({
        listModels: async () => {
          if (cacheValid) return models
          spawns += 1
          cacheValid = true
          snapshot = {
            key: acpProbeConfigKey(current),
            at: Date.now(),
            result: { kind: 'ok', models, agentInfo: { name: 'shared-agent', version: '1' }, agentCapabilities: {} },
          }
          return models
        },
        probeSnapshot: () => snapshot as never,
        invalidateProbe: () => {
          snapshot = undefined
          cacheValid = false
        },
      }),
      undefined,
      durableSidecar,
    )
    const service = new AcpRemoteService(new Context(), {
      registry: { agents: () => new Map([['shared', current]]), probeCacheFor: () => adapter },
      checkExecutable: async () => true,
      queryVersion: async () => null,
    })
    await expect(adapter.listModels('acp-shared')).resolves.toEqual(models)
    await expect(service.health()).resolves.toMatchObject({ providers: [{ id: 'shared', probe: { status: 'ok' } }] })
    expect(spawns).toBe(1)
    await expect(service.health({ recheck: true, afterSave: true, agentId: 'shared' })).resolves.toMatchObject({
      providers: [{ id: 'shared', probe: { status: 'ok' } }],
    })
    expect(spawns).toBe(1)
    await expect(service.health({ recheck: true, agentId: 'shared' })).resolves.toMatchObject({
      providers: [{ id: 'shared', probe: { status: 'ok' } }],
    })
    await expect(adapter.listModels('acp-shared')).resolves.toEqual(models)
    expect(spawns).toBe(2)
  })

  it.each([
    'projected',
    'other runtime',
    'unknown peer',
    'edited launch',
    'no discovery',
    'no writer',
    'no projection',
    'other route',
  ])('negotiates standard plans on the identified Codex conversation runtime: %s', async (scenario) => {
    const peer = '@agentclientprotocol/codex-acp'
    const config = { ...profile(), runtime: scenario === 'other runtime' ? ('claude' as const) : ('codex' as const) }
    const message = user('Plan this change.')
    const current = Object.assign(session(message), {
      firstTurnAcpRoute: (provider: string) => provider === 'acp-test' && scenario !== 'other route',
      ...(scenario !== 'no projection' && { publishPlan: () => {} }),
    })
    const probe = {
      key: acpProbeConfigKey(scenario === 'edited launch' ? { ...config, command: 'previous' } : config),
      at: Date.now(),
      result: { kind: 'ok', models: [], agentInfo: { name: scenario === 'unknown peer' ? 'fixture' : peer } },
    }
    let enabled: boolean | undefined
    const adapter = new AcpProfileAdapter(
      'test',
      () => config,
      seam(),
      () => current,
      new Ledger(),
      () => ({
        listModels: async () => [],
        probeSnapshot: () => (scenario === 'no discovery' ? undefined : (probe as never)),
      }),
      (opts) => {
        enabled = opts.enablePlanUpdates === true
        throw Error('captured runtime options')
      },
      { ...durableSidecar, ...(scenario !== 'no writer' && { applyPlanActivity: async () => undefined }) },
    )
    try {
      await expect(
        adapter
          .stream(request('test', [message]))
          [Symbol.asyncIterator]()
          .next(),
      ).rejects.toThrow('captured runtime options')
      expect(enabled).toBe(scenario === 'projected')
    } finally {
      await adapter.close()
    }
  })

  it.each([
    { cached: 'absent', measured: true, selected: true, module: true, remote: false },
    { cached: 'absent', measured: true, selected: true, module: false, remote: true },
    { cached: 'expired', measured: true, selected: true, module: true, remote: false },
    { cached: 'verified', measured: false, selected: true, module: false, remote: false },
    { cached: 'absent', measured: false, selected: true, module: false, remote: false },
    { cached: 'absent', measured: true, selected: false, module: false, remote: false },
  ])('project launch $cached, measured=$measured, selected=$selected, remote=$remote', async (test) => {
    using probe = vi
      .spyOn(projectProbe, 'probeOpenCodeProjectPermissions')
      .mockResolvedValue(test.measured ? { binary: process.execPath, identity: 'a'.repeat(64) } : undefined)
    const directory = tmpdir()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('sessions', { get: () => ({ id: 'project-launch' }) } as never)
    ctx.provide('workingDirectory', {
      get: () => directory,
      host: () => (test.remote ? { id: 'ssh-build', cwd: '/build' } : undefined),
    } as never)
    const originalConfig = '{"permission":{"bash":"ask"}}'
    const config = {
      ...profile('opencode', { OPENCODE_CONFIG_CONTENT: originalConfig }),
      openCodeProjectTools: test.selected ? [{ directory, tool: 'todo_write' }] : [],
    }
    const { seam: local } = await sharedTestSubprocess()
    const message = user('normal request')
    const input = session(message)
    input.header.cwd = directory
    let prompts = 0
    let injected: boolean | undefined
    const adapter = new AcpProfileAdapter(
      'test',
      () => config,
      {
        ok: true,
        seam: {
          ...local,
          localExecution: true,
          resolveExecutable: async () => process.execPath,
        },
      },
      () => input,
      new Ledger(),
      () => ({
        listModels: async () => [],
        probeSnapshot: () =>
          test.cached === 'absent'
            ? undefined
            : ({
                key: acpProbeConfigKey(config),
                at: test.cached === 'expired' ? 0 : Date.now(),
                result: { kind: 'ok', models: [], agentInfo: { name: 'OpenCode', version: 'nightly' } },
              } as never),
      }),
      (options) => ({
        acpSessionId: 'project-launch',
        start: async () => {
          const launch = await options.prepareLaunch(options.config, options.cwd)
          try {
            injected = !!launch.openCodeProjectPermissions
            expect(launch.env.OPENCODE_CONFIG_CONTENT).toBe(originalConfig)
            if (injected) {
              expect(launch.spawnPlan?.argv[0]).toBe(process.execPath)
              expect(JSON.parse(launch.spawnPlan!.env.OPENCODE_CONFIG_CONTENT!).plugins).toHaveLength(1)
            } else {
              expect(launch.spawnPlan?.argv).toEqual(['opencode', 'acp'])
              expect(launch.spawnPlan?.env.OPENCODE_CONFIG_CONTENT).toBe(originalConfig)
            }
          } finally {
            await launch.close?.()
          }
        },
        prompt: async () => {
          prompts++
          return { stopReason: 'end_turn' }
        },
        close: async () => {},
      }),
      durableSidecar,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ctx,
    )
    for await (const _chunk of adapter.stream(request('project-launch', [message]))) {
      /* drain */
    }
    expect(injected).toBe(test.module)
    expect(probe).toHaveBeenCalledTimes(test.selected && !test.remote ? 1 : 0)
    expect(prompts).toBe(1)
  })

  it('forwards the V3 host system message while admitting only the current input', async () => {
    const message = user('current')
    const sent: unknown[] = []
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile(),
      seam(),
      () => session(message),
      new Ledger(),
      undefined,
      () => ({
        acpSessionId: 'system-request',
        start: async () => undefined,
        prompt: async (prompt) => {
          sent.push(prompt)
          return { stopReason: 'end_turn' } as never
        },
        close: async () => undefined,
      }),
      durableSidecar,
    )
    const system = { ...user('HOST_SYSTEM_A'), role: 'system' as const, source: { kind: 'system-prompt' as const } }
    for await (const chunk of adapter.stream(request('system-request', [system, user('old history'), message]))) {
      void chunk
    }
    expect(JSON.stringify(sent)).toContain('HOST_SYSTEM_A')
    expect(JSON.stringify(sent)).toContain('current')
    expect(JSON.stringify(sent)).not.toContain('old history')
  })

  it('omits redundant host instructions on subsequent turns within the same session when unchanged', async () => {
    const sent: unknown[] = []
    let currentMessage = user('turn 1')
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile(),
      seam(),
      () => session(currentMessage),
      new Ledger(),
      undefined,
      () => ({
        acpSessionId: 'strip-redundant-request',
        start: async () => undefined,
        prompt: async (prompt, onUpdate) => {
          sent.push(prompt)
          onUpdate({
            sessionId: 'strip-redundant-request',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Completed' } },
          })
          return { stopReason: 'end_turn' } as never
        },
        close: async () => undefined,
      }),
      durableSidecar,
    )
    const systemA = {
      ...user('HOST_SYSTEM_A'),
      role: 'system' as const,
      source: {
        kind: 'system-prompt' as const,
        reset: true as const,
        sections: [{ name: 'policy', state: 'active' as const, order: 1, contentIndex: 0 }],
      },
    }
    const identity = {
      ...user('You are an AI agent powered by DeepSeek Harness.'),
      role: 'system' as const,
      source: {
        kind: 'system-prompt' as const,
        sections: [{ name: 'harness:identity', state: 'active' as const, order: -1000, contentIndex: 0 }],
      },
    }
    const turn1 = request('strip-redundant-request', [systemA, identity, currentMessage])
    for await (const chunk of adapter.stream(turn1)) void chunk
    expect(JSON.stringify(sent[0])).toContain('HOST_SYSTEM_A')
    expect(JSON.stringify(sent[0])).toContain('The client for this conversation is DeepSeek Harness.')

    currentMessage = user('turn 2')
    const systemB = {
      ...systemA,
      content: [
        { type: 'text' as const, text: 'REPLACEMENT_NOTICE' },
        { type: 'text' as const, text: 'HOST_SYSTEM_B' },
      ],
      source: {
        kind: 'system-prompt' as const,
        sections: [{ name: 'policy', state: 'active' as const, order: 1, contentIndex: 1, noticeIndex: [0] }],
      },
    }
    for await (const chunk of adapter.stream(
      request('strip-redundant-request', [systemA, identity, user('earlier'), systemB, currentMessage]),
    ))
      void chunk
    expect(JSON.stringify(sent[1])).toContain('HOST_SYSTEM_B')
    expect(JSON.stringify(sent[1])).not.toMatch(/HOST_SYSTEM_A|REPLACEMENT_NOTICE/)

    currentMessage = user('after compaction')
    const rebuilt = { ...systemA, content: [{ type: 'text' as const, text: 'HOST_SYSTEM_B' }] }
    for await (const chunk of adapter.stream(request('strip-redundant-request', [rebuilt, identity, currentMessage])))
      void chunk
    expect(JSON.stringify(sent[2])).not.toContain('Current host instructions')

    const retired = {
      ...systemB,
      source: {
        kind: 'system-prompt' as const,
        sections: [{ name: 'policy', state: 'retired' as const, noticeIndex: [0] }],
      },
    }
    currentMessage = user('after withdrawal')
    for await (const chunk of adapter.stream(request('strip-redundant-request', [rebuilt, retired, currentMessage])))
      void chunk
    expect(JSON.stringify(sent[3])).toContain('No additional host instructions')
    expect(JSON.stringify(sent[3])).not.toMatch(/HOST_SYSTEM_B|REPLACEMENT_NOTICE/)
  })

  it.each(['native', 'ptc'] as const)(
    'projects the real DSH effective context through composition into a new ACP binding (%s)',
    async (mode) => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      if (mode === 'ptc') {
        ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'function-body' } as never)
        new PtcToolRegistry(ctx, { name: 'run_code' }).mountRoot()
      } else ctx.tools.setRoot(new NativeToolRegistry())
      await ctx.plugin(AcpSessionFacts)
      try {
        const native = await createLiveSession(ctx, { id: SessionId('native-before-acp'), meta: { cwd: '/workspace' } })
        ctx.provide('workingDirectory', { get: () => '/workspace' } as never)
        const appendContext = (kind: string, text: string) => {
          const message = createUserMessage({
            content: [{ type: 'text', text }],
            source: {
              kind,
              ...(kind === 'skill-catalog'
                ? { form: 'catalog', entries: [{ name: 'office-docx', description: 'Read and write Word documents.' }] }
                : {}),
            } as never,
          })
          native.append('user/message', message, { surfaceOp: 'append' })
        }
        appendContext(
          'skill-catalog',
          '<available_skills>\n- `office-docx`: Read and write Word documents.\n</available_skills>',
        )
        appendContext('runtime-context', 'Current DSH mode: read-only.')
        const agent = { id: native.header.id, session: native, inbox: { nextStep: [] } } as never
        ctx.provide('agents', { get: () => agent } as never)
        const withdrawSkill = ctx.tools.register(
          defineTool({
            name: 'skill',
            description: 'Load a DSH skill.',
            parameters: { name: { type: 'string', required: true } },
            output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
            execute: () => Promise.resolve('loaded'),
          }),
        )
        native.append('turn/start', { turn: 1 })
        native.append('step/start', { turn: 1, step: 0 })
        const toolStep = ToolStep.capture(ctx.tools, agent)
        const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent, session: native, toolStep })
        for (const { message, intent } of assembly.systemUpdates(false))
          native.append('system/message', { turn: 1, step: 0, message }, intent)
        const current = user('Current question')
        native.append('user/message', current, { surfaceOp: 'append' })
        const nativeView = acpSessionView(ctx, native)!
        const adapterView = Object.create(nativeView) as typeof nativeView
        const sent: unknown[] = []
        let afterProjection: unknown
        const adapter = new AcpProfileAdapter(
          'test',
          () => profile(),
          seam(),
          () => adapterView,
          new Ledger(),
          undefined,
          () => ({
            acpSessionId: 'native-before-acp-remote',
            start: async () => undefined,
            prompt: async (prompt, _update, _signal, _report, _conclusion, _result, options) => {
              sent.push(prompt)
              afterProjection = prompt.slice(options?.projection?.prefixLength)
              return { stopReason: 'end_turn' } as never
            },
            close: async () => undefined,
          }),
          durableSidecar,
        )
        for await (const _chunk of adapter.stream({
          ...request('native-before-acp', [user('older native question'), current]),
          tools: assembly.tools,
        })) {
          /* drain */
        }
        expect(JSON.stringify(sent)).toContain('Current DSH mode: read-only.')
        expect(JSON.stringify(sent)).toContain('office-docx')
        expect(JSON.stringify(sent)).not.toContain('older native question')
        // The real transport may drop only the generated prefix when the
        // complete projection has already been confirmed on its connection.
        expect(JSON.stringify(afterProjection)).toContain('Current question')
        expect(JSON.stringify(afterProjection)).not.toContain('office-docx')
        expect(JSON.stringify(afterProjection)).not.toContain('Current DSH mode: read-only.')
        withdrawSkill()
        expect(nativeView.currentModelContextSnapshots?.().map(({ source }) => source)).toEqual(['runtime-context'])
        ctx.tools.register(
          defineTool({
            name: 'skill',
            description: 'A same-named operation that cannot load a skill.',
            parameters: {},
            output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
            execute: () => Promise.resolve('unrelated'),
          }),
        )
        expect(nativeView.currentModelContextSnapshots?.().map(({ source }) => source)).toEqual(['runtime-context'])
      } finally {
        await ctx.fiber.dispose()
      }
    },
  )

  it('accepts the finalized request copy delivered by the DSH LLM runtime', async () => {
    const message = user('current')
    let prompts = 0
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile(),
      seam(),
      () => session(message),
      new Ledger(),
      undefined,
      (_options) => ({
        acpSessionId: 'copied-request-session',
        start: async () => undefined,
        prompt: async () => {
          prompts += 1
          return { stopReason: 'end_turn' } as never
        },
        close: async () => undefined,
      }),
      durableSidecar,
    )
    const loopRequest = request('copied-request-session', [message])
    const finalizedCopy: GenerateOptions = { ...loopRequest, messages: [...loopRequest.messages] }
    for await (const _chunk of adapter.stream(finalizedCopy)) {
      /* drain */
    }
    expect(prompts).toBe(1)
  })

  it('passes only an admitted request’s model-facing schemas to the MCP lease factory', async () => {
    const message = user('current')
    let received: unknown
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile(),
      seam(),
      () => session(message),
      new Ledger(),
      undefined,
      (runtimeOptions) => ({
        acpSessionId: 'visible-tools-session',
        initialize: async () => {
          runtimeOptions.mcpKey?.()
          await runtimeOptions.createMcpLease?.({})
        },
        start: async () => undefined,
        prompt: async () => ({ stopReason: 'end_turn' }) as never,
        close: async () => undefined,
      }),
      durableSidecar,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (_sessionId, _capabilities, _wireProfile, schemas) => {
        received = schemas
        return Promise.resolve(undefined)
      },
      (_sessionId, schemas) => JSON.stringify(schemas),
    )
    const options: GenerateOptions = {
      ...request('visible-tools-session', [message]),
      tools: [{ name: 'file_read', description: 'Read', parameters: { type: 'object' } }],
    }
    for await (const _chunk of adapter.stream(options)) {
      /* drain */
    }
    expect(received).toEqual(options.tools)
  })

  it('replaces the picker probe when an edited profile changes launch identity', async () => {
    let current = profile('old-agent')
    const created: string[] = []
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      () => undefined,
      new Ledger(),
      (config) => {
        created.push(config.command)
        return { listModels: async (provider) => [{ id: config.command, name: config.command, provider }] }
      },
      undefined,
      durableSidecar,
    )
    await expect(adapter.listModels('acp-test')).resolves.toMatchObject([{ id: 'old-agent' }])
    current = profile('new-agent')
    await expect(adapter.listModels('acp-test')).resolves.toMatchObject([{ id: 'new-agent' }])
    expect(created).toEqual(['old-agent', 'new-agent'])
  })

  it('keeps ACP reasoning and visible text in distinct DSH content blocks', async () => {
    const current = profile()
    const ledger = new Ledger()
    const message = user('current')
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      () => session(message),
      ledger,
      undefined,
      (_options) => ({
        acpSessionId: 'stream-session',
        start: async () => undefined,
        prompt: async (_content, onUpdate) => {
          onUpdate({
            sessionId: 'stream-session',
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private reasoning' } },
          } as never)
          onUpdate({
            sessionId: 'stream-session',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'visible answer' } },
          } as never)
          return { stopReason: 'end_turn' } as never
        },
        close: async () => undefined,
      }),
      durableSidecar,
    )
    const chunks = []
    for await (const chunk of adapter.stream(request('stream-session', [message]))) chunks.push(chunk)
    expect(chunks).toEqual(
      expect.arrayContaining([
        { type: 'reasoning-delta', index: 0, text: 'private reasoning' },
        { type: 'text-delta', index: 1, text: 'visible answer' },
      ]),
    )
  })

  const textChunk = (text: string, messageId?: string) => ({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(messageId ? { messageId } : {}),
  })
  const thoughtChunk = (text: string) => ({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
  const toolChunk = (status: string, initial = false, toolCallId = 'tool-1') => ({
    sessionUpdate: initial ? 'tool_call' : 'tool_call_update',
    toolCallId,
    title: 'Check project',
    kind: 'read',
    status,
  })
  it.each([
    {
      name: 'alternating reasoning and answers',
      updates: [thoughtChunk('R1'), textChunk('A1'), thoughtChunk('R2'), textChunk('A2')],
      expected: [
        ['reasoning', 'R1'],
        ['text', 'A1'],
        ['reasoning', 'R2'],
        ['text', 'A2'],
      ],
    },
    {
      name: 'same-message tokens and changed message IDs',
      updates: [textChunk('Hel', 'a'), textChunk('lo', 'a'), textChunk('Next', 'b')],
      expected: [
        ['text', 'Hello'],
        ['text', 'Next'],
      ],
    },
    {
      name: 'optional IDs without invented boundaries',
      updates: [textChunk('H'), textChunk('e', 'a'), textChunk('l'), textChunk('lo', 'a')],
      expected: [['text', 'Hello']],
    },
    {
      name: 'tool invocation between replies',
      updates: [textChunk('Before'), toolChunk('in_progress', true), textChunk('After')],
      expected: [
        ['text', 'Before'],
        ['text', 'After'],
      ],
    },
    {
      name: 'late and repeated completion does not split an answer',
      updates: [
        toolChunk('in_progress', true),
        textChunk('Hel'),
        toolChunk('in_progress'),
        textChunk('lo'),
        toolChunk('completed'),
        textChunk('Do'),
        toolChunk('completed'),
        textChunk('ne'),
      ],
      expected: [['text', 'HelloDone']],
    },
    {
      name: 'late parallel tool completions keep same-message text contiguous',
      updates: [
        toolChunk('in_progress', true, 'tool-1'),
        toolChunk('in_progress', true, 'tool-2'),
        textChunk('Two teammates are ', 'answer-1'),
        toolChunk('completed', false, 'tool-1'),
        toolChunk('completed', false, 'tool-2'),
        toolChunk('completed', false, 'tool-1'),
        textChunk('processing the document.', 'answer-1'),
      ],
      expected: [['text', 'Two teammates are processing the document.']],
    },
    {
      name: 'a genuinely new tool start separates following answer text',
      updates: [textChunk('First answer.'), toolChunk('in_progress', true, 'tool-2'), textChunk('Second answer.')],
      expected: [
        ['text', 'First answer.'],
        ['text', 'Second answer.'],
      ],
    },
    {
      name: 'non-content metadata between tokens',
      updates: [textChunk('Hel'), { sessionUpdate: 'current_mode_update', currentModeId: 'code' }, textChunk('lo')],
      expected: [['text', 'Hello']],
    },
    {
      name: 'cancelled partial segments',
      updates: [thoughtChunk('R1'), textChunk('A1'), thoughtChunk('R2'), textChunk('A2')],
      expected: [
        ['reasoning', 'R1'],
        ['text', 'A1'],
        ['reasoning', 'R2'],
        ['text', 'A2'],
      ],
      stop: 'cancelled',
    },
  ])('preserves native content boundaries: $name', async ({ updates, expected, stop }) => {
    const message = user('Build a small project')
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile(),
      seam(),
      () => session(message),
      new Ledger(),
      undefined,
      () => ({
        acpSessionId: 'stream-session',
        start: async () => undefined,
        close: async () => undefined,
        prompt: async (_content, onUpdate) => {
          for (const update of updates) onUpdate({ sessionId: 'stream-session', update } as never)
          return { stopReason: stop ?? 'end_turn' } as never
        },
      }),
      durableSidecar,
    )
    const assembler = new BlockAssembler()
    for await (const chunk of adapter.stream(request('stream-session', [message]))) assembler.push(chunk)
    expect(assembler.blocks()).toEqual(expected.map(([type, text]) => ({ type, text })))
  })

  it('keeps model-specific reasoning on the named route and leaves managed reasoning to the live Agent', async () => {
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => undefined,
      new Ledger(),
      () => ({
        listModels: async () => [],
        configOptionsForModel: () => [
          {
            type: 'select',
            id: 'reasoning_effort',
            name: 'Reasoning',
            currentValue: 'high',
            options: [{ value: 'high', name: 'High' }],
          },
        ],
      }),
    )
    try {
      expect((await adapter.resolveModel('acp-test', 'model-a')).reasoning).toBeDefined()
      expect((await adapter.resolveModel('acp-test', ACP_AGENT_MANAGED_MODEL_ID)).reasoning).toBeUndefined()
      expect((await adapter.prepareCall('acp-test', ACP_AGENT_MANAGED_MODEL_ID)).model.reasoning).toBeUndefined()
    } finally {
      await adapter.close()
    }
  })

  it('resolves supported effort defaults on model switches without invalidating a live probe or prepared call', async () => {
    const provider = 'acp-test'
    let current = profile()
    const reserved = acpDeclaredModelRoute(ACP_CURRENT_CONFIG_MODEL_ID)
    const probe = vi.fn(() => ({
      listModels: async () =>
        ['a', 'b', 'c', reserved, 'no-options', 'toString'].map((id) => ({ provider, id, name: id })),
      configOptionsForModel: (_provider: string, model: string) =>
        model === 'no-options'
          ? undefined
          : [
              {
                type: 'select' as const,
                id: 'reasoning_effort',
                name: 'Reasoning',
                currentValue: 'high',
                options: (model === 'c' ? ['high'] : ['low', 'medium', 'high']).map((value) => ({
                  value,
                  name: value,
                })),
              },
            ],
    }))
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      () => undefined,
      new Ledger(),
      probe,
    )
    onTestFinished(() => adapter.close())
    const effort = async (model: string) => (await adapter.resolveModel(provider, model)).reasoning?.defaultEffort
    expect(await effort('a')).toBe('high')
    const original = adapter.prepareCall(provider, 'a')
    current = {
      ...current,
      defaultReasoningEffort: 'medium',
      modelDefaultReasoningEfforts: { a: 'low', b: 'unknown', c: 'low', [ACP_CURRENT_CONFIG_MODEL_ID]: 'low' },
    }
    expect(await effort('a')).toBe('low')
    expect((await original).model.reasoning?.defaultEffort).toBe('high')
    expect(await effort('b')).toBe('medium')
    expect(await effort('c')).toBe('high')
    expect(await effort('a')).toBe('low')
    expect(await effort(reserved)).toBe('low')
    expect(await effort('toString')).toBe('medium')
    expect(await effort('unknown')).toBe('high')
    expect(await effort('no-options')).toBeUndefined()
    expect(await effort(ACP_AGENT_MANAGED_MODEL_ID)).toBeUndefined()
    const pending = adapter.prepareCall(provider, 'a')
    current.modelDefaultReasoningEfforts!.a = 'high'
    expect(await effort('a')).toBe('high')
    expect((await pending).model.reasoning?.defaultEffort).toBe('low')
    current = profile()
    expect(await effort('b')).toBe('high')
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('prepareCall keeps metadata and dispatch on one immutable generation', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let current = profile('old-agent', { TOKEN: 'old' })
    const ledger = new Ledger()
    const runtimes: Array<{ config: AcpAgentConfig; prompts: number }> = []
    const message = user('hello')
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      () =>
        withSessionFacts({
          header: { cwd: '/workspace' },
          inheritedEventCount: 0,
          snapshotEvents: () => [
            { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
            { type: 'user/message', seq: 2, data: message },
          ],
        }) as never,
      ledger,
      () => ({
        listModels: async () => {
          await gate
          return [{ id: 'model-a', name: 'Old model', provider: 'acp-test' }]
        },
      }),
      (options) => {
        const record = { config: options.config as AcpAgentConfig, prompts: 0 }
        runtimes.push(record)
        return {
          acpSessionId: 'test-session',
          start: async () => undefined,
          prompt: async () => {
            record.prompts += 1
            return { stopReason: 'end_turn' } as never
          },
          close: async () => undefined,
        }
      },
      durableSidecar,
    )
    const preparedPromise = adapter.prepareCall('acp-test', 'model-a')
    current = profile('new-agent', { TOKEN: 'new' })
    release()
    const prepared = await preparedPromise
    expect(prepared.model.name).toBe('Old model')
    for await (const _chunk of prepared.stream(request('session-a', [message]))) {
      /* drain */
    }
    expect(runtimes[0]?.config.command).toBe('old-agent')
    expect(runtimes[0]?.config.env).toEqual({ TOKEN: 'old' })
  })

  it('identity edit fails closed after an established generation, while a blank session uses the new one', async () => {
    let current = profile('old-agent', { TOKEN: 'old' })
    const ledger = new Ledger()
    const runtimes: AcpAgentConfig[] = []
    const first = user('one')
    const second = user('two')
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      (id) => (id === 'old-session' ? session(first) : session(second)),
      ledger,
      undefined,
      (options) => {
        runtimes.push(options.config as AcpAgentConfig)
        return {
          acpSessionId: 'test-session',
          start: async () => undefined,
          prompt: async () => ({ stopReason: 'end_turn' }) as never,
          close: async () => undefined,
        }
      },
      {
        ...durableSidecar,
        hasUncertainDispatch: async (sessionId) =>
          ledger.records.some((record) => record.dshSessionId === sessionId && record.state === 'dispatch-uncertain'),
      },
    )
    for await (const _chunk of adapter.stream(request('old-session', [first]))) {
      /* drain */
    }
    current = profile('new-agent', { TOKEN: 'new' })
    await expect(
      (async () => {
        for await (const _chunk of adapter.stream(request('old-session', [first]))) {
          /* drain */
        }
      })(),
    ).rejects.toMatchObject({ code: 'ACP_RECONCILIATION_REQUIRED' })
    for await (const _chunk of adapter.stream(request('blank-session', [second]))) {
      /* drain */
    }
    expect(runtimes.map((entry) => entry.command)).toEqual(['old-agent', 'new-agent'])
  })

  it('keeps the dispatch key short and never prompts when WAL begin fails', async () => {
    const current = profile()
    const ledger = new Ledger()
    let prompts = 0
    const message = user('current')
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      () =>
        withSessionFacts({
          header: { cwd: '/workspace' },
          inheritedEventCount: 0,
          snapshotEvents: () => [
            { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
            { type: 'user/message', seq: 2, data: message },
          ],
        }),
      ledger,
      undefined,
      (_options) => ({
        acpSessionId: 'test-session',
        start: async () => undefined,
        prompt: async (_content, _onUpdate, _signal) => {
          prompts += 1
          return { stopReason: 'end_turn' } as never
        },
        close: async () => undefined,
      }),
      durableSidecar,
    )
    const longHistory = Array.from({ length: 1000 }, (_, index) => user(`history-${index}`))
    ledger.failBegin = true
    await expect(
      (async () => {
        for await (const _chunk of adapter.stream(request('long-session', [message, ...longHistory]))) {
          /* drain */
        }
      })(),
    ).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
    expect(prompts).toBe(0)
    ledger.failBegin = false
    for await (const _chunk of adapter.stream(request('long-session', [message]))) {
      /* drain */
    }
    expect(ledger.records[0]?.key.length).toBeLessThan(100)
  })

  it('does not prompt a second time when an uncertain dispatch blocks re-entry', async () => {
    const current = profile()
    const ledger = new Ledger()
    let prompts = 0
    const message = user('current')
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      () =>
        withSessionFacts({
          header: { cwd: '/workspace' },
          inheritedEventCount: 0,
          snapshotEvents: () => [
            { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
            { type: 'user/message', seq: 2, data: message },
          ],
        }),
      ledger,
      undefined,
      (_options) => ({
        acpSessionId: 'test-session',
        start: async () => undefined,
        prompt: async (_content, _onUpdate, _signal) => {
          prompts += 1
          throw new Error('remote interrupted')
        },
        close: async () => undefined,
      }),
      durableSidecar,
    )
    await expect(
      (async () => {
        for await (const _chunk of adapter.stream(request('uncertain-session', [message]))) {
          /* drain */
        }
      })(),
    ).rejects.toThrow('remote interrupted')
    await expect(
      (async () => {
        for await (const _chunk of adapter.stream(request('uncertain-session', [message]))) {
          /* drain */
        }
      })(),
    ).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
    expect(prompts).toBe(1)
  })

  it('also blocks a settled dispatch with the same canonical key', async () => {
    const current = profile()
    const ledger = new Ledger()
    let prompts = 0
    const message = user('current')
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      () =>
        withSessionFacts({
          header: { cwd: '/workspace' },
          inheritedEventCount: 0,
          snapshotEvents: () => [
            { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
            { type: 'user/message', seq: 2, data: message },
          ],
        }),
      ledger,
      undefined,
      (_options) => ({
        acpSessionId: 'test-session',
        start: async () => undefined,
        prompt: async (_content, _onUpdate, _signal) => {
          prompts += 1
          return { stopReason: 'end_turn' } as never
        },
        close: async () => undefined,
      }),
      durableSidecar,
    )
    for await (const _chunk of adapter.stream(request('settled-session', [message]))) {
      /* drain */
    }
    await expect(
      (async () => {
        for await (const _chunk of adapter.stream(request('settled-session', [message]))) {
          /* drain */
        }
      })(),
    ).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
    expect(prompts).toBe(1)
  })

  it('rejects an image before session/new, WAL, or prompt when the Agent does not advertise image input', async () => {
    const current = profile()
    const ledger = new Ledger()
    const image = { attachmentId: 'image-1' as never, mediaType: 'image/png' as const, bytes: 3, width: 1, height: 1 }
    const message = createUserMessage({ content: [{ type: 'image', attachment: image }], source: { kind: 'user' } })
    const calls = { initialize: 0, start: 0, prompt: 0, close: 0 }
    const adapter = new AcpProfileAdapter(
      'test',
      () => current,
      seam(),
      () =>
        withSessionFacts({
          header: { cwd: '/workspace' },
          inheritedEventCount: 0,
          snapshotEvents: () => [
            { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
            { type: 'user/message', seq: 2, data: message },
          ],
        }) as never,
      ledger,
      undefined,
      (_options) => ({
        acpSessionId: 'image-session',
        agentCapabilities: {},
        initialize: async () => {
          calls.initialize += 1
        },
        start: async () => {
          calls.start += 1
        },
        prompt: async () => {
          calls.prompt += 1
          return { stopReason: 'end_turn' } as never
        },
        close: async () => {
          calls.close += 1
        },
      }),
      durableSidecar,
      {
        imageLimits: {
          maxImageBytes: 1024,
          maxImagesPerMessage: 2,
          maxMessageImageBytes: 4096,
          maxImagePixels: 1024,
          maxImageDimension: 1024,
          mediaTypes: ['image/png'],
        },
        readImage: async () => ({ ref: image, data: Uint8Array.of(1, 2, 3) }),
      },
    )
    await expect(
      (async () => {
        for await (const _chunk of adapter.stream(
          markAgentLoopRequest({
            provider: 'acp-test',
            model: 'model-a',
            sessionId: 'image-session' as never,
            messages: [message],
          }),
        )) {
          /* drain */
        }
      })(),
    ).rejects.toMatchObject({ code: 'ACP_INPUT_NOT_SUPPORTED' })
    expect(calls).toEqual({ initialize: 1, start: 0, prompt: 0, close: 1 })
    expect(ledger.records).toHaveLength(0)
  })
})
