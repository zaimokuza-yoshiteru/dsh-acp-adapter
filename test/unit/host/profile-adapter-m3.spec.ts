import { drain, request, seam, user } from '../../support/profile-adapter.ts'
import { imContinuationFixture } from '../../support/im-continuation.ts'
import { withSessionFacts } from '../../support/session-facts.ts'
import { describe, expect, it, vi } from 'vitest'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { RequestError } from '@agentclientprotocol/sdk'
import type * as acp from '@agentclientprotocol/sdk'
import { createAssistantMessage, createUserMessage, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { GenerateOptions, UserMessage } from '@deepseek-ai/dsh-llm'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import type { AcpAgentConfig } from '../../../src/domain/session/agent-config.ts'
import type { AcpProfileRuntime } from '../../../src/host/composition/profile-adapter.ts'
import { createAcpSidecar } from '../../../src/persistence/sidecar.ts'
import type { AcpSidecar } from '../../../src/persistence/sidecar.ts'
import type { DispatchLedgerStore, DispatchRecord } from '../../../src/runtime/session/dispatch-ledger.ts'
import { profileLaunchIdentityHash, acpLaunchFingerprint } from '../../../src/domain/session/launch-fingerprint.ts'
import { acpCanonicalHash16 } from '../../../src/persistence/sidecar.ts'
import { AcpClientError, AcpDisconnectedError } from '../../../src/protocol/v1/errors.ts'
import {
  AcpPromptNotDispatchedError,
  AcpRestoreUnsupportedError,
} from '../../../src/runtime/session/session-runtime.ts'
import { AcpHostContinuity } from '../../../src/host/composition/host-continuity.ts'

const profile = (): AcpAgentConfig => ({ name: 'Test', command: 'agent', args: ['acp'], env: {} })
const session = (message: UserMessage) => {
  const events = [
    { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
    { type: 'user/message', seq: 2, data: message },
  ]
  return withSessionFacts({
    header: { cwd: os.tmpdir() },
    inheritedEventCount: 0,
    events,
    snapshotEvents: () => [...events],
  })
}

class Ledger implements DispatchLedgerStore {
  records: DispatchRecord[] = []
  async begin(record: DispatchRecord): Promise<void> {
    if (this.records.some((item) => item.state === 'dispatch-uncertain' || item.key === record.key))
      throw new Error('ACP_RECOVERY_REQUIRED')
    this.records = [record]
  }
  async settle(_sessionId: string, key: string): Promise<void> {
    const item = this.records.find((record) => record.key === key)
    if (item !== undefined) this.records = [{ ...item, state: 'settled' }]
  }
  async read(_sessionId: string, key: string): Promise<DispatchRecord | undefined> {
    return this.records.find((record) => record.key === key)
  }
}

function runtimeFactory(
  records: { starts: number; prompts: number; restores: number },
  restoreError?: Error,
): (options: unknown) => AcpProfileRuntime {
  return () => ({
    acpSessionId: 'agent-session-1',
    agentInfo: { name: 'fake-agent', version: '1' },
    agentCapabilities: { sessionCapabilities: { resume: {} } },
    protocolVersion: 1,
    start: async () => {
      records.starts += 1
    },
    restore: async () => {
      records.restores += 1
      if (restoreError !== undefined) throw restoreError
      return 'resumed'
    },
    prompt: async () => {
      records.prompts += 1
      return { stopReason: 'end_turn' } as never
    },
    close: async () => undefined,
  })
}

function sidecarAt(): { sidecar: AcpSidecar; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-m3-'))
  return { root, sidecar: createAcpSidecar({ root }) }
}

function ledgerFor(sidecar: AcpSidecar): DispatchLedgerStore {
  return {
    begin: (record, interrupted) => sidecar.beginDispatch(record as never, interrupted),
    settle: (sessionId, key) => sidecar.settleDispatch(sessionId as never, key),
    read: (sessionId, key) => sidecar.readDispatch(sessionId as never, key),
  }
}

describe('M3a binding-first ACP provider', () => {
  it('delivers a handoff without an undefined user digest in its durable finish chunk', async () => {
    const { sidecar, root } = sidecarAt()
    const location = { workspaceId: 'handoff-workspace', cwd: os.tmpdir() }
    const message = createUserMessage({
      source: {
        kind: 'acp-handoff',
        operationId: 'handoff',
        part: 'delivery',
        launchIdentity: profileLaunchIdentityHash('test', profile(), process.env, false),
        launchScope: location,
      },
      content: [{ type: 'text', text: 'The user approved this handoff document.' }],
    })
    const live = Object.assign(session(message), { transferLocation: location })
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => live,
      ledgerFor(sidecar),
      undefined,
      runtimeFactory({ starts: 0, restores: 0, prompts: 0 }),
      sidecar,
    )
    try {
      const stream = new AssistantStreamAccumulator()
      let received = false
      for await (const chunk of adapter.stream(request('handoff-receipt', message))) {
        stream.push({ time: Date.now(), chunk })
        if (chunk.type === 'finish') {
          expect(chunk.replayState).toMatchObject({ response: { kind: 'dsh-acp', committedPromptOrdinal: 1 } })
          expect(chunk.replayState).not.toHaveProperty('response.directTextDigest')
          received = true
        }
      }
      expect(received).toBe(true)
    } finally {
      await adapter.close()
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('binds to the effective directory and blocks continuation or retry after cd without changing the project', async () => {
    const { sidecar, root } = sidecarAt()
    const origin = path.join(root, 'project')
    const work = path.join(root, 'work')
    const changed = path.join(root, 'changed')
    for (const directory of [origin, work, changed]) fs.mkdirSync(directory)
    let effective = work
    const message = user('hello')
    const live = withSessionFacts({
      ...session(message),
      header: { cwd: origin },
      get workingDirectory() {
        return effective
      },
    })
    const records = { starts: 0, prompts: 0, restores: 0 }
    const factory = vi.fn(runtimeFactory(records))
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      { ok: true, seam: { localExecution: true } as never },
      () => live,
      ledgerFor(sidecar),
      undefined,
      factory,
      sidecar,
    )
    try {
      await drain(adapter.stream(request('directory-binding', message)))
      expect(factory.mock.calls[0]?.[0]).toMatchObject({ cwd: fs.realpathSync.native(work) })
      const original = await sidecar.readLatestBinding('directory-binding' as never)
      expect(original?.status === 'ok' && original.binding.canonicalCwd).toBe(fs.realpathSync.native(work))

      // The hot process can still have an open OS handle to the moved directory.
      const relocated = path.join(root, 'relocated')
      fs.renameSync(work, relocated)
      const history = live.snapshotEvents()
      await expect(drain(adapter.stream(request('directory-binding', message)))).rejects.toMatchObject({
        code: 'ACP_SESSION_CWD_UNAVAILABLE',
      })
      await expect(adapter.retryOriginal('directory-binding')).rejects.toMatchObject({
        code: 'ACP_SESSION_CWD_UNAVAILABLE',
      })
      expect(records).toEqual({ starts: 1, prompts: 1, restores: 0 })
      expect(await sidecar.readLatestBinding('directory-binding' as never)).toEqual(original)
      expect(live.snapshotEvents()).toEqual(history)
      fs.renameSync(relocated, work)

      effective = changed
      await expect(drain(adapter.stream(request('directory-binding', message)))).rejects.toMatchObject({
        code: 'ACP_RECONCILIATION_REQUIRED',
      })
      expect(records).toEqual({ starts: 1, prompts: 1, restores: 0 })
      expect(await sidecar.readLatestBinding('directory-binding' as never)).toEqual(original)
      expect(await sidecar.readRecoveryState('directory-binding' as never)).toMatchObject({ cause: 'cwd-changed' })
      await expect(adapter.retryOriginal('directory-binding')).rejects.toMatchObject({
        code: 'ACP_RECONCILIATION_REQUIRED',
      })
      expect(records.restores).toBe(0)
      effective = work
      await adapter.retryOriginal('directory-binding')
      expect(records.restores).toBe(1)
      expect(live.header.cwd).toBe(origin)
    } finally {
      await adapter.close()
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a missing effective directory instead of launching in the immutable project origin', async () => {
    const { sidecar, root } = sidecarAt()
    const message = user('hello')
    const live = withSessionFacts({ ...session(message), workingDirectory: undefined })
    const factory = vi.fn(runtimeFactory({ starts: 0, prompts: 0, restores: 0 }))
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => live,
      ledgerFor(sidecar),
      undefined,
      factory,
      sidecar,
    )
    try {
      await expect(drain(adapter.stream(request('directory-missing', message)))).rejects.toMatchObject({
        code: 'ACP_SESSION_CWD_UNAVAILABLE',
      })
      expect(factory).not.toHaveBeenCalled()
      expect(await sidecar.readLatestBinding('directory-missing' as never)).toBeUndefined()
    } finally {
      await adapter.close()
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('blocks a directory change during capability negotiation before session creation or prompt dispatch', async () => {
    const { sidecar, root } = sidecarAt()
    const message = user('hello')
    let effective = os.tmpdir()
    const live = withSessionFacts({
      ...session(message),
      get workingDirectory() {
        return effective
      },
    })
    const start = vi.fn(async () => undefined)
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }) as never)
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => live,
      ledgerFor(sidecar),
      undefined,
      () => ({
        initialize: async () => {
          effective = root
        },
        start,
        prompt,
        close: async () => undefined,
      }),
      sidecar,
    )
    try {
      await expect(drain(adapter.stream(request('directory-race', message)))).rejects.toMatchObject({
        code: 'ACP_RECONCILIATION_REQUIRED',
      })
      expect(start).not.toHaveBeenCalled()
      expect(prompt).not.toHaveBeenCalled()
      expect(await sidecar.readLatestBinding('directory-race' as never)).toBeUndefined()
      expect(await sidecar.readRecoveryState('directory-race' as never)).toMatchObject({ cause: 'cwd-changed' })
    } finally {
      await adapter.close()
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['timeline-report', 'task tree'],
    ['translation', 'translation in DSH auxiliary model settings'],
    ['auto-review', 'manual approval'],
    ['session-title', 'separate non-ACP provider and model'],
    ['unknown-private-purpose', 'auxiliary DSH model requests'],
  ] as const)('rejects %s before touching a conversation', async (purpose, guidance) => {
    const lookup = vi.fn(() => undefined)
    const startRuntime = vi.fn(runtimeFactory({ starts: 0, prompts: 0, restores: 0 }))
    const adapter = new AcpProfileAdapter('test', profile, seam(), lookup, new Ledger(), undefined, startRuntime)
    try {
      // Optional DSH plugins extend the purpose map in their own packages.
      const options = { ...request('unrelated-session', user('hello')), purpose } as GenerateOptions
      await expect(drain(adapter.stream(options))).rejects.toMatchObject({
        code: 'ACP_AUXILIARY_CALL',
        message: expect.stringContaining(guidance),
      })
      expect(lookup).not.toHaveBeenCalled()
      expect(startRuntime).not.toHaveBeenCalled()
    } finally {
      await adapter.close()
    }
  })

  it('fails closed before any ACP runtime work when the sidecar is absent', async () => {
    const records = { starts: 0, prompts: 0, restores: 0 }
    const message = user('hello')
    const live = session(message)
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => live,
      new Ledger(),
      undefined,
      runtimeFactory(records),
    )
    await expect(drain(adapter.stream(request('no-sidecar', message)))).rejects.toMatchObject({
      code: 'ACP_BINDING_UNAVAILABLE',
    })
    await expect(adapter.rebindBlank('no-sidecar')).rejects.toMatchObject({ code: 'ACP_BINDING_UNAVAILABLE' })
    expect(records.starts).toBe(0)
    expect(records.prompts).toBe(0)
  })

  it('does not prompt when the first durable binding write fails', async () => {
    const records = { starts: 0, prompts: 0, restores: 0 }
    const broken = {
      append: async () => {
        throw new Error('sidecar unavailable')
      },
      readLatestBinding: async () => undefined,
      readModeIntent: async () => undefined,
      readRecoveryState: async () => undefined,
      writeRecoveryState: async () => undefined,
    } as unknown as AcpSidecar
    const message = user('hello')
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => session(message),
      new Ledger(),
      undefined,
      runtimeFactory(records),
      broken,
    )
    await expect(drain(adapter.stream(request('binding-failure', message)))).rejects.toMatchObject({
      code: 'ACP_BINDING_PERSIST_FAILED',
    })
    expect(records.starts).toBe(1)
    expect(records.prompts).toBe(0)
  })

  it('preserves Host policy while establishing an ACP binding', async () => {
    const { sidecar, root } = sidecarAt()
    try {
      const records = { starts: 0, prompts: 0, restores: 0 }
      const message = user('hello')
      const events: Array<{ type: string; seq: number; data: unknown }> = [...session(message).events]
      const liveSession = withSessionFacts({
        header: { cwd: os.tmpdir() },
        inheritedEventCount: 0,
        events,
        snapshotEvents: () => [...events],
        append: (type: string, data: unknown) => {
          const event = { type, seq: events.length + 1, data }
          events.push(event)
          return event
        },
      })
      const adapter = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => liveSession,
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(records),
        sidecar,
      )
      await drain(adapter.stream(request('custom-permission', message)))
      expect(events.slice(0, 2)).toEqual(session(message).events)
      expect(events.slice(2)).toEqual([])
      const binding = await sidecar.readLatestBinding('custom-permission' as never)
      expect(binding?.status === 'ok' ? binding.binding.dshCommittedSeq : undefined).toBe(2)
      expect(records.prompts).toBe(1)

      const nativeEvents = [...session(message).events]
      expect(nativeEvents.some((event) => event.type === 'sandbox/mode' || event.type === 'approval/policy')).toBe(
        false,
      )
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['codex', '1.6.2', null],
    ['claude', '0.70.0', null],
    [undefined, null, '0.36.1'],
  ] as const)(
    'restores a saved %s binding across the registry upgrade without creating a blank session',
    async (runtime, adapterVersion, wrappedCliVersion) => {
      const { sidecar, root } = sidecarAt()
      const config = () => ({ ...profile(), ...(runtime === undefined ? {} : { runtime }) })
      const message = user('first')
      const initial = new AcpProfileAdapter(
        'test',
        config,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory({ starts: 0, prompts: 0, restores: 0 }),
        sidecar,
      )
      let restarted: AcpProfileAdapter | undefined
      try {
        await drain(initial.stream(request('upgrade', message)))
        await initial.close()
        const saved = await sidecar.readLatestBinding('upgrade' as never)
        if (saved?.status !== 'ok') throw new Error('missing binding')
        const legacy = {
          ...saved.binding,
          launchFingerprint: { ...saved.binding.launchFingerprint, adapterVersion, wrappedCliVersion },
        }
        await sidecar.append('upgrade' as never, { kind: 'binding', data: legacy })
        const next = user('continue'),
          records = { starts: 0, prompts: 0, restores: 0 }
        const restore = vi.fn(async (binding: typeof legacy) => {
          records.restores++
          expect(binding.agentSessionId).toBe(legacy.agentSessionId)
          return 'resumed' as const
        })
        restarted = new AcpProfileAdapter(
          'test',
          config,
          seam(),
          () => session(next),
          ledgerFor(sidecar),
          undefined,
          () => ({ ...runtimeFactory(records)({}), restore }),
          sidecar,
        )
        await drain(restarted.stream(request('upgrade', next)))
        expect(records).toEqual({ starts: 0, prompts: 1, restores: 1 })
        const after = await sidecar.readLatestBinding('upgrade' as never)
        expect(after?.status === 'ok' && after.binding.launchFingerprint).toEqual(legacy.launchFingerprint)
      } finally {
        await initial.close()
        await restarted?.close()
        await sidecar.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it('restores the bound session after a restart without replay comparison', async () => {
    const { sidecar, root } = sidecarAt()
    try {
      const first = { starts: 0, prompts: 0, restores: 0 }
      const message = user('hello')
      const continuation = user('continue')
      let events: Array<{ type: string; seq: number; data: unknown }> = [...session(message).events]
      const initial = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () =>
          withSessionFacts({
            header: { cwd: os.tmpdir() },
            inheritedEventCount: 0,
            snapshotEvents: () => [...events],
          }),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(first),
        sidecar,
      )
      await drain(initial.stream(request('restart-session', message)))
      expect(first.prompts).toBe(1)
      const initialBinding = await sidecar.readLatestBinding('restart-session' as never)
      expect(initialBinding?.status === 'ok' ? initialBinding.binding.dshCommittedSeq : undefined).toBe(2)
      const second = { starts: 0, prompts: 0, restores: 0 }
      events = [
        ...events,
        { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
        { type: 'user/message', seq: 4, data: continuation },
      ]
      const liveSession = withSessionFacts({
        header: { cwd: os.tmpdir() },
        inheritedEventCount: 0,
        events,
        snapshotEvents: () => [...events],
        append: (type: string, data: unknown) => {
          const event = { type, seq: events.length + 1, data }
          events.push(event)
          return event
        },
      })
      const restarted = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => liveSession,
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(second),
        sidecar,
      )
      await drain(restarted.stream(request('restart-session', continuation)))
      expect(second.restores).toBe(1)
      expect(second.starts).toBe(0)
      expect(second.prompts).toBe(1)
      expect(events.filter((event) => event.type === 'sandbox/mode')).toEqual([])
      expect(events.filter((event) => event.type === 'approval/policy')).toEqual([])
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not prompt again for the same settled step after restart', async () => {
    const { sidecar, root } = sidecarAt()
    try {
      const message = user('same step')
      const first = { starts: 0, prompts: 0, restores: 0 }
      const initial = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(first),
        sidecar,
      )
      await drain(initial.stream(request('same-step', message)))
      const second = { starts: 0, prompts: 0, restores: 0 }
      const restarted = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(second),
        sidecar,
      )
      await expect(drain(restarted.stream(request('same-step', message)))).rejects.toMatchObject({
        code: 'ACP_RECOVERY_REQUIRED',
      })
      expect(second.restores).toBe(1)
      expect(second.prompts).toBe(0)
      expect((await sidecar.readRecoveryState('same-step' as never))?.kind).toBe('outcome-unknown')
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('restores and prompts for a genuinely new DSH step with a new message id', async () => {
    const { sidecar, root } = sidecarAt()
    try {
      const firstMessage = user('first')
      const secondMessage = user('second')
      let events = session(firstMessage).events
      const first = { starts: 0, prompts: 0, restores: 0 }
      const initial = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () =>
          withSessionFacts({
            header: { cwd: os.tmpdir() },
            inheritedEventCount: 0,
            snapshotEvents: () => [...events],
          }),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(first),
        sidecar,
      )
      await drain(initial.stream(request('continuation', firstMessage)))
      events = [
        ...events,
        { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
        { type: 'user/message', seq: 4, data: secondMessage },
      ]
      const second = { starts: 0, prompts: 0, restores: 0 }
      const restarted = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () =>
          withSessionFacts({
            header: { cwd: os.tmpdir() },
            inheritedEventCount: 0,
            snapshotEvents: () => [...events],
          }),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(second),
        sidecar,
      )
      await drain(restarted.stream(request('continuation', secondMessage)))
      expect(second.restores).toBe(1)
      expect(second.prompts).toBe(1)
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('uses load-only recovery as bounded staging/audit, never as DSH history', async () => {
    const { sidecar, root } = sidecarAt()
    try {
      const message = user('hello')
      const continuation = user('continue')
      let events = session(message).events
      const first = { starts: 0, prompts: 0, restores: 0 }
      const initial = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () =>
          withSessionFacts({
            header: { cwd: os.tmpdir() },
            inheritedEventCount: 0,
            snapshotEvents: () => [...events],
          }),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(first),
        sidecar,
      )
      await drain(initial.stream(request('load-session', message)))
      const second = { starts: 0, prompts: 0, restores: 0 }
      events = [
        ...events,
        { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
        { type: 'user/message', seq: 4, data: continuation },
      ]
      const loaded = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () =>
          withSessionFacts({
            header: { cwd: os.tmpdir() },
            inheritedEventCount: 0,
            snapshotEvents: () => [...events],
          }),
        ledgerFor(sidecar),
        undefined,
        () => ({
          acpSessionId: 'agent-session-1',
          agentInfo: { name: 'fake-agent', version: '1' },
          agentCapabilities: { loadSession: true },
          protocolVersion: 1,
          start: async () => {
            second.starts += 1
          },
          restore: async (_binding, _signal, onReplay) => {
            second.restores += 1
            onReplay?.({
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } },
            } as never)
            return 'loaded'
          },
          prompt: async () => {
            second.prompts += 1
            return { stopReason: 'end_turn' } as never
          },
          close: async () => undefined,
        }),
        sidecar,
      )
      await drain(loaded.stream(request('load-session', continuation)))
      expect(second.restores).toBe(1)
      const audit = await sidecar.list('load-session' as never)
      expect(
        audit.some(
          (entry) =>
            entry.kind === 'replay-assessment' &&
            entry.data.status === 'not-compared' &&
            entry.data.method === 'loaded',
        ),
      ).toBe(true)
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('persists a missing remote session even when Stop arrives during cleanup', async () => {
    const { sidecar, root } = sidecarAt()
    try {
      const first = { starts: 0, prompts: 0, restores: 0 }
      const message = user('hello')
      const initial = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(first),
        sidecar,
      )
      await drain(initial.stream(request('lost-session', message)))
      const stop = new AbortController()
      const second = { starts: 0, prompts: 0, restores: 0 }
      const restarted = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        () => ({
          ...runtimeFactory(second, new Error('session not found'))(undefined),
          close: async () => stop.abort(),
        }),
        sidecar,
      )
      await expect(
        drain(restarted.stream({ ...request('lost-session', message), signal: stop.signal })),
      ).rejects.toMatchObject({ code: 'ACP_SESSION_NOT_FOUND' })
      expect(stop.signal.aborted).toBe(true)
      expect(second.prompts).toBe(0)
      expect((await sidecar.readRecoveryState('lost-session' as never))?.kind).toBe('session-lost')
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('turns a prompt transport failure into an outcome-unknown recovery gate', async () => {
    const { sidecar, root } = sidecarAt()
    try {
      const records = { starts: 0, prompts: 0, restores: 0 }
      const message = user('hello')
      const live = session(message)
      const adapter = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => live,
        ledgerFor(sidecar),
        undefined,
        () => ({
          acpSessionId: 'agent-session-1',
          agentInfo: { name: 'fake-agent', version: '1' },
          protocolVersion: 1,
          start: async () => {
            records.starts += 1
          },
          prompt: async () => {
            records.prompts += 1
            throw new Error('transport closed')
          },
          close: async () => undefined,
        }),
        sidecar,
      )
      await expect(drain(adapter.stream(request('unknown-outcome', message)))).rejects.toThrow('transport closed')
      expect((await sidecar.readRecoveryState('unknown-outcome' as never))?.kind).toBe('outcome-unknown')
      await expect(drain(adapter.stream(request('unknown-outcome', message)))).rejects.toMatchObject({
        code: 'ACP_RECOVERY_REQUIRED',
      })
      expect(records.prompts).toBe(1)
      await adapter.rebindBlank('unknown-outcome')
      const rebound = { starts: 0, prompts: 0, restores: 0 }
      const blank = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(rebound),
        sidecar,
      )
      await drain(blank.stream(request('unknown-outcome', message)))
      expect(rebound.prompts).toBe(1)
      const reboundBinding = await sidecar.readLatestBinding('unknown-outcome' as never)
      expect(reboundBinding?.status === 'ok' ? reboundBinding.binding.generation : undefined).toBe(2)
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('waits for cancelled prompt settlement before an aborted consumer return allows session reuse', async () => {
    const { sidecar, root } = sidecarAt()
    try {
      const firstMessage = user('cancel me')
      const continuation = user('continue')
      let events = session(firstMessage).events
      const promptStarted = Promise.withResolvers<void>()
      const cancellationSettled = Promise.withResolvers<acp.PromptResponse>()
      let factoryCalls = 0
      let prompts = 0
      let restores = 0
      let retirements = 0
      const runtime: AcpProfileRuntime = {
        acpSessionId: 'agent-session-1',
        agentInfo: { name: 'fake-agent', version: '1' },
        agentCapabilities: { sessionCapabilities: { resume: {} } },
        protocolVersion: 1,
        start: async () => undefined,
        restore: async () => {
          restores += 1
          return 'resumed'
        },
        prompt: async (_content, onUpdate, signal) => {
          prompts += 1
          if (prompts > 1) return { stopReason: 'end_turn' } as never
          promptStarted.resolve()
          await new Promise<void>((resolve) => {
            const onAbort = (): void => {
              onUpdate({
                sessionId: 'agent-session-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'late cancellation update' },
                },
              } as never)
              resolve()
            }
            if (signal?.aborted === true) onAbort()
            else signal?.addEventListener('abort', onAbort, { once: true })
          })
          return await cancellationSettled.promise
        },
        retireCancelledSession: async () => {
          retirements += 1
        },
        close: async () => undefined,
      }
      const adapter = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () =>
          withSessionFacts({ header: { cwd: os.tmpdir() }, inheritedEventCount: 0, snapshotEvents: () => [...events] }),
        ledgerFor(sidecar),
        undefined,
        () => {
          factoryCalls += 1
          return runtime
        },
        sidecar,
      )
      const controller = new AbortController()
      const iterator = adapter
        .stream({ ...request('cancel-return', firstMessage), signal: controller.signal })
        [Symbol.asyncIterator]()
      const firstChunk = iterator.next()
      await promptStarted.promise

      controller.abort(new Error('user stopped'))
      await expect(firstChunk).resolves.toMatchObject({
        done: false,
        value: { type: 'text-delta', text: 'late cancellation update' },
      })
      const returning = iterator.return!(undefined)
      const returnState = await Promise.race([
        returning.then(() => 'settled' as const),
        new Promise<'pending'>((resolve) =>
          setTimeout(() => {
            resolve('pending')
          }, 10),
        ),
      ])
      expect(returnState).toBe('pending')

      cancellationSettled.resolve({ stopReason: 'cancelled' })
      await expect(returning).resolves.toMatchObject({ done: true })
      expect(retirements).toBe(1)
      const firstDispatchKey = acpCanonicalHash16({
        provider: 'acp-test',
        model: 'model-a',
        generation: profileLaunchIdentityHash('test', profile(), process.env, false),
        acceptedMessageIds: [String(firstMessage.id)],
      })
      expect((await sidecar.readDispatch('cancel-return' as never, firstDispatchKey))?.state).toBe('settled')
      expect((await sidecar.readRecoveryState('cancel-return' as never))?.kind).toBe('healthy')

      events = [
        ...events,
        { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
        { type: 'user/message', seq: 4, data: continuation },
      ]
      await drain(adapter.stream(request('cancel-return', continuation)))
      expect(prompts).toBe(2)
      expect(restores).toBe(1)
      expect(factoryCalls).toBe(1)
      expect((await sidecar.readRecoveryState('cancel-return' as never))?.kind).toBe('healthy')
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(['disconnect', 'locked', 'sign-in', 'stopped'] as const)(
    'retries the same idle binding on the next send after cold restore (%s)',
    async (mode) => {
      const { sidecar, root } = sidecarAt()
      const id = 'recover-idle' as never
      const first = user('completed work')
      const unsent = user('input while unavailable')
      const next = user('input after recovery')
      const live = session(first)
      let events = live.events
      live.snapshotEvents = () => [...events]
      let available = true
      const stop = new AbortController()
      const restoring = Promise.withResolvers<void>()
      const calls: unknown[] = []
      const lookup: string[] = []
      const counts = { starts: 0, prompts: 0, restores: 0 }
      const makeAdapter = () =>
        new AcpProfileAdapter(
          'test',
          profile,
          seam(),
          () => live,
          ledgerFor(sidecar),
          undefined,
          () => ({
            ...runtimeFactory(counts)(undefined),
            restore: async (bound, signal) => {
              lookup.push(bound.agentSessionId)
              if (available) return 'resumed'
              if (mode === 'stopped') {
                restoring.resolve()
                await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }))
                throw new AcpClientError('aborted', 'The restore RPC was abandoned')
              }
              if (mode === 'disconnect') throw new AcpDisconnectedError({})
              if (mode === 'sign-in') throw new AcpClientError('auth_required', 'Sign in to the Agent')
              throw new AcpClientError('protocol-error', 'Failed to open the session', {
                cause: new RequestError(-32015, 'Session is already open', {
                  'cognition.ai/errorKind': 'session_locked',
                  'cognition.ai/retryable': true,
                }),
              })
            },
            prompt: async (input) => {
              calls.push(input)
              return { stopReason: 'end_turn' } as never
            },
          }),
          sidecar,
        )
      let adapter = makeAdapter()
      try {
        await drain(adapter.stream(request(id, first)))
        await adapter.close()
        adapter = makeAdapter()
        const saved = await sidecar.readLatestBinding(id)
        const recovery = await sidecar.readRecoveryState(id)
        const dispatch = vi.spyOn(sidecar, 'beginDispatch')
        events = [
          ...events,
          { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
          { type: 'user/message', seq: 4, data: unsent },
        ]
        available = false
        const sending = drain(adapter.stream({ ...request(id, unsent), signal: stop.signal }))
        if (mode === 'stopped') {
          await restoring.promise
          stop.abort(new Error('Stopped while restoring the original session'))
          await expect(sending).rejects.toBe(stop.signal.reason)
        } else {
          await expect(sending).rejects.toMatchObject({
            code: mode === 'sign-in' ? 'ACP_AUTH_REQUIRED' : 'ACP_RECONNECT_REQUIRED',
            message: expect.stringContaining(
              {
                'sign-in': 'The Agent requires sign-in.',
                locked: 'Another Agent client has the original session open.',
                disconnect: 'The connection to the original Agent session was interrupted.',
              }[mode],
            ),
          })
        }
        expect(await sidecar.readLatestBinding(id)).toEqual(saved)
        expect(await sidecar.readRecoveryState(id)).toEqual(recovery)
        expect(dispatch).not.toHaveBeenCalled()
        expect(await sidecar.hasUncertainDispatch(id)).toBe(false)
        expect(calls).toHaveLength(1)
        available = true
        events = [
          ...events,
          { type: 'step/start', seq: 5, data: { turn: 3, step: 0 } },
          { type: 'user/message', seq: 6, data: next },
        ]
        await drain(adapter.stream(request(id, next)))
        expect(lookup).toEqual(['agent-session-1', 'agent-session-1'])
        expect(dispatch).toHaveBeenCalledTimes(1)
        expect(counts.starts).toBe(1)
        expect(calls).toHaveLength(2)
        expect(calls[1]).toContainEqual({ type: 'text', text: 'input after recovery' })
        expect(calls[1]).not.toContainEqual({ type: 'text', text: 'input while unavailable' })
      } finally {
        await adapter.close()
        await sidecar.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each([true, false])('guards a silent side effect after dispatched auth_required (RPC error: %s)', async (rpc) => {
    const { sidecar, root } = sidecarAt()
    const id = 'auth-rejected' as never
    const first = user('perform the append')
    const live = session(first)
    const effect = path.join(root, 'effects.txt')
    const counts = { starts: 0, restores: 0, prompts: 0 }
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => live,
      ledgerFor(sidecar),
      undefined,
      () => ({
        ...runtimeFactory(counts)(undefined),
        prompt: async () => {
          fs.appendFileSync(effect, 'append\n')
          if (rpc)
            throw new AcpClientError('auth_required', 'Sign in', {
              cause: new RequestError(-32000, 'OAuth token expired'),
            })
          throw new AcpClientError('auth_required', 'Agent login required')
        },
      }),
      sidecar,
    )
    try {
      await expect(drain(adapter.stream(request(id, first)))).rejects.toMatchObject({
        code: 'ACP_AUTH_REQUIRED',
        ...(rpc && { message: expect.stringContaining('The request was sent. The Agent may have acted') }),
      })
      expect(await sidecar.readRecoveryState(id)).toMatchObject({ kind: 'outcome-unknown', cause: 'auth-required' })
      expect(await sidecar.hasUncertainDispatch(id)).toBe(true)
      await expect(drain(adapter.stream(request(id, first)))).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
      expect(fs.readFileSync(effect, 'utf8')).toBe('append\n')
    } finally {
      await adapter.close()
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(['send', 'revoke-before-wire', 'cancel-before-wire'] as const)(
    'recovers a new admitted IM delivery after restart: %s',
    async (outcome) => {
      let im = imContinuationFixture()
      im.changeTrigger()
      const id = im.sessionId as never
      let events = session(im.originalInput).events
      const live = withSessionFacts({
        header: { cwd: os.tmpdir() },
        inheritedEventCount: 0,
        snapshotEvents: () => [...events],
      })
      const initial = sidecarAt()
      const root = initial.root
      let sidecar = initial.sidecar
      let continuity = new AcpHostContinuity()
      const calls: unknown[] = []
      const restored: string[] = []
      const counters = { starts: 0, prompts: 0, restores: 0 }
      const createAdapter = () =>
        new AcpProfileAdapter(
          'test',
          profile,
          seam(),
          () => live,
          ledgerFor(sidecar),
          undefined,
          () => ({
            ...runtimeFactory(counters)({}),
            restore: async (binding) => {
              restored.push(binding.agentSessionId)
              return 'resumed'
            },
            prompt: async (content, _update, _signal, _teamReport, _conclusion, _toolResult, options) => {
              if (calls.length && outcome === 'revoke-before-wire') im.loseReceipt()
              if (calls.length && outcome === 'cancel-before-wire') throw new AcpPromptNotDispatchedError(true)
              options?.beforeDispatch?.()
              calls.push(content)
              if (calls.length === 1) throw new AcpDisconnectedError({})
              return { stopReason: 'end_turn' } as never
            },
          }),
          sidecar,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          im.ctx,
          continuity,
        )
      let adapter = createAdapter()
      try {
        await expect(drain(adapter.stream(request(id, im.originalInput)))).rejects.toMatchObject({ code: 'ACP_CRASH' })
        const interrupted = await sidecar.readRecoveryState(id)
        expect(interrupted?.imDisconnect).toMatchObject({ seq: 2 })
        await adapter.close()
        await continuity.close()
        await sidecar.dispose()
        im = imContinuationFixture()
        continuity = new AcpHostContinuity()
        sidecar = createAcpSidecar({ root })
        adapter = createAdapter()
        expect(await sidecar.readRecoveryState(id)).toEqual(interrupted)
        im.nextTrigger()
        im.received.receivedAt = interrupted!.imDisconnect!.at + 1
        events = [
          ...events,
          { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
          { type: 'user/message', seq: 4, data: im.input },
        ]
        const sending = drain(adapter.stream({ ...request(id, im.input), messages: [im.originalInput, im.input] }))
        if (outcome === 'send') {
          await sending
          expect(calls).toHaveLength(2)
          expect(calls[1]).toContainEqual({ type: 'text', text: im.next.key })
          expect(calls[1]).not.toContainEqual({ type: 'text', text: im.first.key })
        } else {
          if (outcome === 'cancel-before-wire') await sending
          else await expect(sending).rejects.toMatchObject({ code: 'ACP_PROMPT_NOT_DISPATCHED' })
          expect(calls).toHaveLength(1)
          expect(await sidecar.readRecoveryState(id)).toEqual(interrupted)
          expect(await sidecar.readDispatch(id, interrupted!.disconnectedDispatchKey!)).toMatchObject({
            state: 'dispatch-uncertain',
          })
        }
        expect(restored).toEqual(['agent-session-1'])
        expect(counters.starts).toBe(1)
      } finally {
        await adapter.close()
        await continuity.close()
        await sidecar.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each([
    'resumed',
    'missing',
    'different-id',
    'unsupported',
    'resource-missing',
    'authentication-required',
    'handshake-failed',
    'tools-at-initialize',
    'tools-at-restore',
    'cancelled',
  ] as const)('continues only a fresh input after a disconnect with %s original session', async (result) => {
    const { sidecar, root } = sidecarAt()
    const first = user('perform this once')
    const next = user('check the result')
    let events = session(first).events
    const records = { starts: 0, prompts: 0, restores: 0 }
    const live = withSessionFacts({
      header: { cwd: os.tmpdir() },
      inheritedEventCount: 0,
      snapshotEvents: () => [...events],
    })
    const inputs: unknown[] = []
    const restoredIds: string[] = []
    const originalId = 's'
    const controller = new AbortController()
    let runtimeId = originalId
    let originalAvailable = result !== 'missing'
    let toolsPending = result === 'tools-at-initialize' || result === 'tools-at-restore'
    const checkTools = (phase: typeof result) => {
      if (toolsPending && result === phase && events.length > 2) {
        toolsPending = false
        throw new AcpPromptNotDispatchedError(false, 'tools-unavailable')
      }
    }
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => live,
      ledgerFor(sidecar),
      undefined,
      () => ({
        ...runtimeFactory(records)(undefined),
        agentCapabilities: result === 'unsupported' ? {} : { loadSession: true },
        get acpSessionId() {
          return runtimeId
        },
        initialize: async () => {
          checkTools('tools-at-initialize')
          if (result === 'handshake-failed' && events.length > 2) throw new Error('Agent executable not found')
        },
        restore: async (binding) => {
          checkTools('tools-at-restore')
          restoredIds.push(binding.agentSessionId)
          if (result === 'cancelled') {
            controller.abort(new Error('User cancelled reconnect'))
            throw controller.signal.reason
          }
          if (!originalAvailable) throw new Error('Session "s" not found')
          if (result === 'authentication-required') throw new AcpClientError('auth_required', 'Sign in to the Agent')
          if (result === 'resource-missing') throw new Error('Working directory does not exist')
          if (result === 'different-id') runtimeId = 'another-session'
          return 'resumed'
        },
        prompt: async (content) => {
          inputs.push(content)
          if (inputs.length === 1) throw new AcpDisconnectedError({})
          return { stopReason: 'end_turn' } as never
        },
      }),
      sidecar,
    )
    const id = 'continue-disconnected' as never
    try {
      await expect(drain(adapter.stream(request(id, first)))).rejects.toMatchObject({ code: 'ACP_CRASH' })
      const interrupted = await sidecar.readRecoveryState(id)
      expect(interrupted).toMatchObject({
        kind: 'outcome-unknown',
        cause: result === 'unsupported' ? 'load-failed' : 'transport-disconnected',
        acpSessionId: runtimeId,
      })
      const key = acpCanonicalHash16({
        provider: 'acp-test',
        model: 'model-a',
        generation: profileLaunchIdentityHash('test', profile(), process.env, false),
        acceptedMessageIds: [String(first.id)],
      })
      expect(interrupted?.disconnectedDispatchKey).toBe(result === 'unsupported' ? undefined : key)
      await expect(drain(adapter.stream(request(id, first)))).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
      expect(await sidecar.readDispatch(id, key)).toMatchObject({ state: 'dispatch-uncertain' })
      expect(inputs).toHaveLength(1)
      expect(restoredIds).toEqual([])
      events = [
        ...events,
        { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
        { type: 'user/message', seq: 4, data: next },
      ]
      const sendNext = () =>
        drain(adapter.stream({ ...request(id, next), messages: [first, next], signal: controller.signal }))
      if (toolsPending) {
        await expect(sendNext()).rejects.toMatchObject({ failure: { code: 'ACP_PROMPT_NOT_DISPATCHED' } })
        expect(await sidecar.readRecoveryState(id)).toEqual(interrupted)
        expect(await sidecar.readDispatch(id, key)).toMatchObject({ state: 'dispatch-uncertain' })
        expect(inputs).toHaveLength(1)
        expect(restoredIds).toEqual([])
      }
      const sending = sendNext()
      if (result === 'resumed' || result === 'tools-at-initialize' || result === 'tools-at-restore') {
        await sending
        expect(inputs).toHaveLength(2)
        expect(inputs[0]).toContainEqual({ type: 'text', text: 'perform this once' })
        expect(inputs[1]).toContainEqual({ type: 'text', text: 'check the result' })
        expect(inputs[1]).not.toContainEqual({ type: 'text', text: 'perform this once' })
        expect(await sidecar.readRecoveryState(id)).toMatchObject({ kind: 'healthy' })
        expect(await sidecar.readDispatch(id, key)).toBeUndefined()
      } else if (result === 'cancelled') {
        await expect(sending).rejects.toThrow('User cancelled reconnect')
        expect(await sidecar.readRecoveryState(id)).toEqual(interrupted)
        expect(await sidecar.readDispatch(id, key)).toMatchObject({ state: 'dispatch-uncertain' })
        expect(inputs).toHaveLength(1)
      } else {
        await expect(sending).rejects.toMatchObject({
          code:
            result === 'missing'
              ? 'ACP_SESSION_NOT_FOUND'
              : result === 'unsupported'
                ? 'ACP_RECOVERY_REQUIRED'
                : 'ACP_RECONNECT_REQUIRED',
        })
        if (result !== 'unsupported') {
          const state = await sidecar.readRecoveryState(id)
          expect(state).toMatchObject({
            kind: result === 'missing' ? 'session-lost' : 'reconnect-required',
            cause: result === 'missing' ? 'id-not-found' : 'load-failed',
            acpSessionId: originalId,
          })
          await expect(sending).rejects.toHaveProperty('message', expect.stringContaining('This message was not sent.'))
          if (result === 'different-id') {
            await expect(adapter.retryOriginal(id)).rejects.toMatchObject({ code: 'ACP_RETRY_FAILED' })
            expect(await sidecar.readRecoveryState(id)).toMatchObject({
              kind: 'reconnect-required',
              acpSessionId: originalId,
            })
          }
        }
        expect(inputs).toHaveLength(1)
        expect(await sidecar.readDispatch(id, key)).toMatchObject({ state: 'dispatch-uncertain' })
      }
      expect(restoredIds).toEqual(
        result === 'unsupported' || result === 'handshake-failed'
          ? []
          : result === 'different-id'
            ? [originalId, originalId]
            : [originalId],
      )
      if (result === 'missing') {
        await expect(adapter.retryOriginal(id)).rejects.toMatchObject({ code: 'ACP_SESSION_NOT_FOUND' })
        expect(await sidecar.readRecoveryState(id)).toMatchObject({ kind: 'session-lost', cause: 'id-not-found' })
        originalAvailable = true
        await adapter.retryOriginal(id)
        expect(restoredIds).toEqual([originalId, originalId, originalId])
        expect(inputs).toHaveLength(1)
        expect(await sidecar.readRecoveryState(id)).toMatchObject({
          kind: 'outcome-unknown',
          acpSessionId: originalId,
          disconnectedDispatchKey: key,
        })
      }
      expect(records.starts).toBe(1)
    } finally {
      await adapter.close()
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(['recovers', 'exhausts', 'stopped', 'disposed'] as const)(
    'retries handshake and load under one cancellable budget when the original connection %s',
    async (outcome) => {
      const { sidecar, root } = sidecarAt()
      const first = user('perform this once')
      const next = user('check the result')
      const later = user('continue after reconnect')
      const id = 'temporary-disconnect' as never
      let events = session(first).events
      const live = withSessionFacts({ id, header: { cwd: os.tmpdir() }, snapshotEvents: () => [...events] })
      const records = { starts: 0, prompts: 0, restores: 0 }
      const inputs: unknown[] = []
      const loads: string[] = []
      const offline = Promise.withResolvers<void>()
      let failHandshake = true
      let failLoads = true
      const controller = new AbortController()
      const adapter = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => live,
        ledgerFor(sidecar),
        undefined,
        () => ({
          ...runtimeFactory(records)(undefined),
          initialize: async () => {
            if (inputs.length && failHandshake) {
              failHandshake = false
              offline.resolve()
              throw new AcpDisconnectedError({})
            }
          },
          restore: async (binding) => {
            loads.push(binding.agentSessionId)
            if (failLoads) {
              if (outcome === 'recovers') failLoads = false
              throw new AcpClientError('timeout', 'Original session load timed out')
            }
            return 'loaded'
          },
          prompt: async (content) => {
            inputs.push(content)
            if (inputs.length === 1) throw new AcpDisconnectedError({})
            return { stopReason: 'end_turn' } as never
          },
        }),
        sidecar,
      )
      try {
        await expect(drain(adapter.stream(request(id, first)))).rejects.toMatchObject({ code: 'ACP_CRASH' })
        const interrupted = await sidecar.readRecoveryState(id)
        expect(interrupted?.disconnectedDispatchKey).toBeTruthy()
        events = [
          ...events,
          { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
          { type: 'user/message', seq: 4, data: next },
        ]
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const attempt = drain(
          adapter.stream({ ...request(id, next), messages: [first, next], signal: controller.signal }),
        ).catch((error: unknown) => error)
        await offline.promise
        await vi.advanceTimersByTimeAsync(0)
        if (outcome === 'stopped' || outcome === 'disposed') {
          if (outcome === 'stopped') controller.abort(new Error('User stopped reconnect'))
          else await adapter.disposeSession(live)
          await expect(attempt).resolves.toBeInstanceOf(Error)
          await vi.advanceTimersByTimeAsync(20_000)
          expect(loads).toEqual([])
          expect(inputs).toHaveLength(1)
          expect(await sidecar.readRecoveryState(id)).toEqual(interrupted)
        } else {
          // The first 500 ms retries the handshake, leaving four retries for load.
          await vi.advanceTimersByTimeAsync(499)
          expect(loads).toEqual([])
          await vi.advanceTimersByTimeAsync(1)
          expect(loads).toHaveLength(1)
          await vi.advanceTimersByTimeAsync(999)
          expect(loads).toHaveLength(1)
          await vi.advanceTimersByTimeAsync(1)
          if (outcome === 'recovers') {
            await expect(attempt).resolves.toBeUndefined()
            expect(loads).toHaveLength(2)
            expect(inputs).toHaveLength(2)
            expect(inputs[1]).toContainEqual({ type: 'text', text: 'check the result' })
            expect(inputs[1]).not.toContainEqual({ type: 'text', text: 'perform this once' })
          } else {
            await vi.advanceTimersByTimeAsync(14_000)
            await expect(attempt).resolves.toMatchObject({ code: 'ACP_RECONNECT_REQUIRED' })
            const gate = {
              kind: 'reconnect-required',
              cause: 'load-failed',
              disconnectedDispatchKey: interrupted!.disconnectedDispatchKey,
              acpSessionId: 'agent-session-1',
            }
            expect(await sidecar.readRecoveryState(id)).toMatchObject(gate)
            expect(loads).toHaveLength(5)
            expect(inputs).toHaveLength(1)
            await expect(adapter.retryOriginal(id)).rejects.toMatchObject({ code: 'ACP_RETRY_FAILED' })
            expect(loads).toHaveLength(6)
            expect(await sidecar.readRecoveryState(id)).toMatchObject(gate)
            failLoads = false
            events = [
              ...events,
              { type: 'step/start', seq: 5, data: { turn: 3, step: 0 } },
              { type: 'user/message', seq: 6, data: later },
            ]
            await drain(adapter.stream({ ...request(id, later), messages: [first, next, later] }))
            expect(inputs).toHaveLength(2)
            expect(inputs[1]).toContainEqual({ type: 'text', text: 'continue after reconnect' })
            expect(inputs[1]).not.toContainEqual({ type: 'text', text: 'check the result' })
          }
          expect(new Set(loads)).toEqual(new Set(['agent-session-1']))
          expect(await sidecar.readRecoveryState(id)).toMatchObject({ kind: 'healthy' })
        }
        expect(records.starts).toBe(1)
      } finally {
        vi.useRealTimers()
        await adapter.close()
        await sidecar.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it('blocks restart before launching an Agent when the process died with only the dispatch guard committed', async () => {
    const fixture = sidecarAt()
    const id = 'crashed-before-recovery' as never
    const original = {
      key: 'original',
      dshSessionId: id,
      provider: 'acp-test',
      model: 'model-a',
      createdAt: Date.now(),
      state: 'dispatch-uncertain' as const,
    }
    await fixture.sidecar.beginDispatch(original)
    await fixture.sidecar.dispose()
    const reopened = createAcpSidecar({ root: fixture.root })
    const message = createUserMessage({
      source: { kind: 'session-auto-resume' } as never,
      content: [{ type: 'text', text: 'Continue after restart.' }],
    })
    const live = session(message)
    const createRuntime = vi.fn(runtimeFactory({ starts: 0, restores: 0, prompts: 0 }))
    const adapter = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => live,
      ledgerFor(reopened),
      undefined,
      createRuntime,
      reopened,
    )
    try {
      expect(await reopened.readRecoveryState(id)).toBeUndefined()
      // The same guard must stop a manual first message, even if the user
      // opens the chat and sends before the recovery stream arrives.
      expect(await reopened.readRecoveryState(id, 'idle')).toMatchObject({
        kind: 'outcome-unknown',
        cause: 'dispatch-unconfirmed',
        updatedAt: original.createdAt,
      })
      const direct = user('check the disk, do not repeat')
      const manual = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(direct),
        ledgerFor(reopened),
        undefined,
        createRuntime,
        reopened,
      )
      try {
        await expect(drain(manual.stream(request(id, direct)))).rejects.toMatchObject({
          code: 'ACP_RECOVERY_REQUIRED',
          message: expect.stringMatching(/check the result.*reconnect.*not sent/i),
        })
        expect(createRuntime).not.toHaveBeenCalled()
        expect(await reopened.readRecoveryState(id)).toBeUndefined()
      } finally {
        await manual.close()
      }
      await expect(drain(adapter.stream(request(id, message)))).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
      expect(createRuntime).not.toHaveBeenCalled()
      expect(await reopened.readDispatch(id, original.key)).toMatchObject(original)
      expect(await reopened.readRecoveryState(id)).toMatchObject({
        kind: 'outcome-unknown',
        cause: 'dispatch-unconfirmed',
        disconnectedDispatchKey: original.key,
      })
    } finally {
      await adapter.close()
      await reopened.dispose()
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  })

  it.each(['live', 'reopened'] as const)(
    'keeps the original send guard after a read-only manual reconnect and admits an independent input (%s)',
    async (mode) => {
      const fixture = sidecarAt()
      let sidecar = fixture.sidecar
      const id = 'manual-reconnect' as never
      const first = user('perform once')
      const next = user('check the result')
      let events = session(first).events
      const live = withSessionFacts({ id, header: { cwd: os.tmpdir() }, snapshotEvents: () => [...events] })
      const inputs: unknown[] = []
      const records = { starts: 0, restores: 0, prompts: 0 }
      const createAdapter = () =>
        new AcpProfileAdapter(
          'test',
          profile,
          seam(),
          () => live,
          ledgerFor(sidecar),
          undefined,
          () => ({
            ...runtimeFactory(records)(undefined),
            prompt: async (content) => {
              inputs.push(content)
              if (inputs.length === 1) throw new Error('transport closed')
              return { stopReason: 'end_turn' } as never
            },
          }),
          sidecar,
        )
      let adapter = createAdapter()
      const keyOf = (message: UserMessage) =>
        acpCanonicalHash16({
          provider: 'acp-test',
          model: 'model-a',
          generation: profileLaunchIdentityHash('test', profile(), process.env, false),
          acceptedMessageIds: [String(message.id)],
        })
      try {
        await expect(drain(adapter.stream(request(id, first)))).rejects.toThrow('transport closed')
        const original = await sidecar.readDispatch(id, keyOf(first))
        expect(original?.state).toBe('dispatch-uncertain')
        await adapter.retryOriginal(id)
        expect(inputs).toHaveLength(1)
        if (mode === 'reopened') {
          await adapter.close()
          await sidecar.dispose()
          sidecar = createAcpSidecar({ root: fixture.root })
          adapter = createAdapter()
        }
        expect(await sidecar.readRecoveryState(id)).toMatchObject({
          kind: 'outcome-unknown',
          disconnectedDispatchKey: keyOf(first),
          lastUserAction: 'retry-original',
        })
        expect(await sidecar.readDispatch(id, keyOf(first))).toEqual(original)
        await expect(drain(adapter.stream(request(id, first)))).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
        expect(inputs).toHaveLength(1)
        const startup = createUserMessage({
          source: { kind: 'session-auto-resume' } as never,
          content: [{ type: 'text', text: 'Continue after restart.' }],
        })
        events = [
          ...events,
          { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
          { type: 'user/message', seq: 4, data: startup },
        ]
        await expect(drain(adapter.stream(request(id, startup)))).rejects.toMatchObject({
          code: 'ACP_RECOVERY_REQUIRED',
        })
        expect(inputs).toHaveLength(1)
        expect(await sidecar.readDispatch(id, keyOf(first))).toEqual(original)
        events = [
          ...events,
          { type: 'step/start', seq: 5, data: { turn: 3, step: 0 } },
          { type: 'user/message', seq: 6, data: next },
        ]
        await drain(adapter.stream({ ...request(id, next), messages: [first, next] }))
        expect(inputs).toHaveLength(2)
        expect(inputs[1]).toContainEqual({ type: 'text', text: 'check the result' })
        expect(inputs[1]).not.toContainEqual({ type: 'text', text: 'perform once' })
        expect(await sidecar.readRecoveryState(id)).toMatchObject({ kind: 'healthy' })
        await adapter.retryOriginal(id)
        expect(await sidecar.readDispatch(id, keyOf(next))).toMatchObject({ state: 'settled' })
        await expect(drain(adapter.stream({ ...request(id, next), messages: [first, next] }))).rejects.toThrow()
        expect(inputs).toHaveLength(2)
      } finally {
        await adapter.close()
        await sidecar.dispose()
        fs.rmSync(fixture.root, { recursive: true, force: true })
      }
    },
  )

  it('requires the original profile generation, then retries the original binding after the setting is restored', async () => {
    const { sidecar, root } = sidecarAt()
    try {
      const message = user('hello')
      const live = session(message)
      let current = profile()
      const records = { starts: 0, prompts: 0, restores: 0 }
      const adapter = new AcpProfileAdapter(
        'test',
        () => current,
        seam(),
        () => live,
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(records),
        sidecar,
      )
      await drain(adapter.stream(request('generation-retry', message)))
      current = { ...profile(), args: ['changed'] }
      await expect(drain(adapter.stream(request('generation-retry', message)))).rejects.toMatchObject({
        code: 'ACP_RECONCILIATION_REQUIRED',
      })
      current = profile()
      await adapter.retryOriginal('generation-retry')
      expect(records.restores).toBe(1)
      expect((await sidecar.readRecoveryState('generation-retry' as never))?.kind).toBe('healthy')
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('explicit rebindBlank clears only ACP continuity and allows a new binding', async () => {
    const { sidecar, root } = sidecarAt()
    try {
      const message = user('hello')
      const live = session(message)
      const first = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => live,
        ledgerFor(sidecar),
        undefined,
        runtimeFactory({ starts: 0, prompts: 0, restores: 0 }),
        sidecar,
      )
      await drain(first.stream(request('rebind-session', message)))
      await first.rebindBlank('rebind-session')
      expect((await sidecar.readLatestBinding('rebind-session' as never))?.status).toBe('ok')
      const second = { starts: 0, prompts: 0, restores: 0 }
      const rebound = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory(second),
        sidecar,
      )
      await drain(rebound.stream(request('rebind-session', message)))
      expect(second.starts).toBe(1)
      expect(second.restores).toBe(0)
      const reboundBinding = await sidecar.readLatestBinding('rebind-session' as never)
      expect(reboundBinding?.status === 'ok' ? reboundBinding.binding.generation : undefined).toBe(2)
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('restores projected DSH instructions to a blank remote session while retaining the same DSH history', async () => {
    const { sidecar, root } = sidecarAt()
    // This context plugin augments MessageSource only in the Host. Match the
    // dynamic context-fixture boundary used by prompt-content.spec.ts.
    const contextMessage = (message: unknown): UserMessage => message as UserMessage
    const instruction = (text: string, baseline = false): UserMessage =>
      contextMessage({
        ...user(text),
        source: {
          kind: 'agent-instructions',
          form: 'instructions',
          changes: [],
          ...(baseline ? { baseline: true } : {}),
        },
      })
    const first = user('first task')
    const baseline = instruction('original DSH workspace conventions', true)
    const nested = instruction('nested scope instructions')
    const changed = instruction('replacement workspace conventions')
    const removed = instruction('nested instructions no longer apply')
    const events: { type: string; data: unknown }[] = [
      { type: 'step/start', data: { turn: 1, step: 0 } },
      { type: 'user/message', data: first },
      { type: 'user/message', data: baseline },
      { type: 'user/message', data: nested },
      { type: 'user/message', data: removed },
    ]
    const live = withSessionFacts({
      header: { cwd: os.tmpdir() },
      inheritedEventCount: 0,
      snapshotEvents: () => [...events],
    })
    let turn = 1
    const enter = (message: UserMessage) => {
      events.push(
        { type: 'step/end', data: { turn, step: 0 } },
        { type: 'turn/end', data: { turn } },
        { type: 'step/start', data: { turn: ++turn, step: 0 } },
        { type: 'user/message', data: message },
      )
    }
    const prompts: { remote: string; text: string[] }[] = []
    let runtimeCount = 0
    let failStart = false
    const restore = vi.fn(async () => 'resumed' as const)
    const createAdapter = () =>
      new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => live,
        ledgerFor(sidecar),
        undefined,
        () => {
          let remote = `remote-${String(++runtimeCount)}`
          return {
            get acpSessionId() {
              return remote
            },
            initialize: async () => undefined,
            start: async () => {
              if (failStart) {
                failStart = false
                throw new Error('session/new was not dispatched')
              }
            },
            restore: async (binding) => {
              remote = binding.agentSessionId
              return restore()
            },
            prompt: async (content, onUpdate) => {
              prompts.push({
                remote,
                text: content.filter((block) => block.type === 'text').map((block) => block.text),
              })
              onUpdate({
                sessionId: remote,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
              })
              return { stopReason: 'end_turn' }
            },
            close: async () => undefined,
          }
        },
        sidecar,
      )
    let adapter = createAdapter()
    const send = (messages: GenerateOptions['messages']) =>
      drain(
        adapter.stream(
          markAgentLoopRequest({
            provider: 'acp-test',
            model: 'model-a',
            sessionId: 'instructions-rebind' as never,
            messages,
          }),
        ),
      )
    try {
      await send([first, baseline, nested, removed])
      expect(prompts[0]?.text).toContain('original DSH workspace conventions')
      const next = user('normal continuation')
      enter(next)
      await send([first, baseline, nested, removed, next])
      expect(prompts[1]?.text).not.toContain('original DSH workspace conventions')
      await adapter.close()
      adapter = createAdapter()
      const restored = user('continue after host restart')
      enter(restored)
      await send([first, baseline, nested, removed, next, restored])
      expect(restore).toHaveBeenCalled()
      expect(prompts[2]?.text).not.toContain('original DSH workspace conventions')

      await adapter.rebindBlank('instructions-rebind')
      const current = user('continue after blank rebind')
      enter(current)
      events.push({ type: 'user/message', data: changed })
      const projected = [first, baseline, nested, removed, next, restored, current, changed]
      const historyBefore = [...events]
      failStart = true
      await expect(send(projected)).rejects.toThrow('session/new was not dispatched')
      expect((await sidecar.readRecoveryState('instructions-rebind' as never))?.lastUserAction).toBe('rebind-blank')
      const promptsBefore = prompts.length
      await send(projected)
      expect(events).toEqual(historyBefore)
      expect(prompts).toHaveLength(promptsBefore + 1)
      const rebound = prompts.at(-1)!
      expect(rebound.remote).not.toBe(prompts[0]?.remote)
      expect(rebound.text[0]).toContain('Current host instructions')
      expect(rebound.text[0]).toContain('No additional host instructions.')
      expect(rebound.text.slice(1).filter((text) => text.trim() !== '')).toEqual([
        'original DSH workspace conventions',
        'nested scope instructions',
        'nested instructions no longer apply',
        'continue after blank rebind',
        'replacement workspace conventions',
      ])
      expect(rebound.text).not.toContain('first task')
      expect(rebound.text).not.toContain('normal continuation')
      expect(rebound.text).not.toContain('continue after host restart')

      const after = user('keep chatting in the rebound session')
      enter(after)
      await send([...projected, after])
      expect(prompts.at(-1)?.text).not.toContain('original DSH workspace conventions')
    } finally {
      await adapter.close()
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('runtime failure and host disposal ownership', () => {
  it.each(['recovery', 'outdated', 'read-error'])(
    'closes initialized runtimes on %s gates and removes their cache entry',
    async (gate) => {
      const initialize = vi.fn(async () => {}),
        close = vi.fn(async () => {})
      const prompt = vi.fn(async () => ({ stopReason: 'end_turn' as const }))
      const factory = vi.fn(() => ({ initialize, close, prompt, start: async () => {} }))
      const sidecar = {
        readModeIntent: async () => undefined,
        readRecoveryState: async (_id: string, projection?: 'idle') => {
          // The cold-start check precedes initialization. Fail the subsequent
          // authoritative read so this still exercises teardown of a live runtime.
          if (gate === 'read-error' && !projection) throw new Error('read failed')
          return gate === 'recovery' ? { kind: 'reconnect-required' } : undefined
        },
        readLatestBinding: async () => (gate === 'outdated' ? { status: 'outdated' } : undefined),
        writeRecoveryState: async () => {},
      } as unknown as AcpSidecar
      const message = user('hello')
      const subject = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        new Ledger(),
        undefined,
        factory,
        sidecar,
      )
      for (let i = 0; i < 2; i++) await expect(drain(subject.stream(request('gate', message)))).rejects.toThrow()
      expect(factory).toHaveBeenCalledTimes(2)
      expect(initialize).toHaveBeenCalledTimes(2)
      expect(close).toHaveBeenCalledTimes(2)
      expect(prompt).not.toHaveBeenCalled()
      await subject.close()
      expect(close).toHaveBeenCalledTimes(2)
    },
  )

  it.each(['HOME', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'legacy'])(
    'blocks incompatible %s environment identity after restart without rewriting old bindings',
    async (key) => {
      const { sidecar, root } = sidecarAt()
      const message = user('first')
      const initial = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory({ starts: 0, prompts: 0, restores: 0 }),
        sidecar,
      )
      let restarted: AcpProfileAdapter | undefined
      try {
        vi.stubEnv(key === 'legacy' ? 'HOME' : key, '/test/home-a')
        await drain(initial.stream(request('drift', message)))
        await initial.close()
        const lookup = await sidecar.readLatestBinding('drift' as never)
        if (lookup?.status !== 'ok') throw new Error('missing binding')
        expect(lookup.binding.launchFingerprint).toEqual(
          acpLaunchFingerprint({ profileId: 'test', localExecution: false, config: profile() }),
        )
        if (key === 'legacy') {
          // Old releases fingerprinted only explicit config.env, losing inherited HOME.
          await sidecar.append('drift' as never, {
            kind: 'binding',
            data: {
              ...lookup.binding,
              launchFingerprint: acpLaunchFingerprint({
                profileId: 'test',
                localExecution: false,
                config: profile(),
                env: {},
              }),
            },
          })
        } else vi.stubEnv(key, '/test/home-b')
        const saved = await sidecar.readLatestBinding('drift' as never)
        const next = user('continue'),
          records = { starts: 0, prompts: 0, restores: 0 }
        const close = vi.fn(async () => {})
        const factory = () => ({ ...runtimeFactory(records)({}), initialize: async () => {}, close })
        restarted = new AcpProfileAdapter(
          'test',
          profile,
          seam(),
          () => session(next),
          ledgerFor(sidecar),
          undefined,
          factory,
          sidecar,
        )
        await expect(drain(restarted.stream(request('drift', next)))).rejects.toMatchObject({
          code: 'ACP_RECONCILIATION_REQUIRED',
        })
        expect(records).toEqual({ starts: 0, prompts: 0, restores: 0 })
        expect(close).not.toHaveBeenCalled() // A different target is rejected before any process is created.
        expect((await sidecar.readRecoveryState('drift' as never))?.cause).toBe('profile-changed')
        expect(await sidecar.readLatestBinding('drift' as never)).toEqual(saved)
      } finally {
        vi.unstubAllEnvs()
        await initial.close()
        await restarted?.close()
        await sidecar.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each([false, true])(
    'keeps normal turns and unrelated jobs live, releasing only the disposed session incarnation (read facade: %s)',
    async (wrapped) => {
      const { sidecar, root } = sidecarAt()
      const message = user('first')
      let current = withSessionFacts({ ...session(message), id: 'owned' })
      const other = withSessionFacts({ ...session(message), id: 'other' })
      const closes: Array<ReturnType<typeof vi.fn>> = []
      const records = { starts: 0, prompts: 0, restores: 0 }
      const factory = () => {
        const close = vi.fn(async () => {})
        closes.push(close)
        return { ...runtimeFactory(records)({}), close }
      }
      const readSession = (id: string) => {
        const raw = id === 'owned' ? current : other
        return wrapped ? Object.assign(Object.create(raw), { identity: raw }) : raw
      }
      const subject = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        readSession,
        ledgerFor(sidecar),
        undefined,
        factory,
        sidecar,
      )
      try {
        await drain(subject.stream(request('owned', message)))
        const next = user('second')
        current.events.push(
          { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
          { type: 'user/message', seq: 4, data: next },
        )
        await drain(subject.stream(request('owned', next)))
        await drain(subject.stream(request('other', message)))
        expect(closes).toHaveLength(2)
        expect(closes.every((close) => close.mock.calls.length === 0)).toBe(true)
        const old = current
        await subject.disposeSession(old)
        expect(closes[0]).toHaveBeenCalledOnce()
        expect(closes[1]).not.toHaveBeenCalled()
        const resumed = user('resumed')
        current = withSessionFacts({ ...session(resumed), id: 'owned' })
        await drain(subject.stream(request('owned', resumed)))
        await subject.disposeSession(old)
        expect(closes[2]).not.toHaveBeenCalled()
        await subject.disposeSession(current)
        expect(closes[2]).toHaveBeenCalledOnce()
        expect((await sidecar.readLatestBinding('owned' as never))?.status).toBe('ok')
      } finally {
        await subject.close()
        await sidecar.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )
})

describe('recovery operation ownership', () => {
  async function setup() {
    const { sidecar, root } = sidecarAt()
    const message = user('original')
    const live = withSessionFacts({ ...session(message), id: 'recovery-owner' })
    let current = live
    const records = { starts: 0, prompts: 0, restores: 0 }
    const initial = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => live,
      ledgerFor(sidecar),
      undefined,
      runtimeFactory(records),
      sidecar,
    )
    await drain(initial.stream(request(live.id, message)))
    await initial.close()
    await sidecar.writeRecoveryState({
      dshSessionId: live.id,
      kind: 'outcome-unknown',
      cause: 'load-failed',
      detail: 'Review the previous operation.',
      updatedAt: 1,
    })
    const continuity = new AcpHostContinuity()
    const runtime = runtimeFactory(records)({})
    const factory = vi.fn(() => runtime)
    const subject = new AcpProfileAdapter(
      'test',
      profile,
      seam(),
      () => current,
      ledgerFor(sidecar),
      undefined,
      factory,
      sidecar,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      continuity,
    )
    return {
      sidecar,
      live,
      subject,
      runtime,
      factory,
      continuity,
      replace: () => {
        current = withSessionFacts({ ...session(message), id: live.id })
      },
      async close() {
        await subject.close()
        await continuity.close()
        await sidecar.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      },
    }
  }

  it.each(['retryOriginal', 'rebindBlank'] as const)(
    'drains an admitted %s read during profile close without starting a process or changing recovery',
    async (action) => {
      const fixture = await setup()
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const original = await fixture.sidecar.readLatestBinding(fixture.live.id as never)
      const order: string[] = []
      vi.spyOn(fixture.sidecar, 'readLatestBinding').mockImplementationOnce(async () => {
        entered.resolve()
        await resume.promise
        order.push('read-finished')
        return original
      })
      const writes = vi.spyOn(fixture.sidecar, 'writeRecoveryState')
      try {
        const recovery = expect(fixture.subject[action](fixture.live.id)).rejects.toMatchObject({
          code: 'ACP_RECOVERY_REQUIRED',
        })
        await entered.promise
        const closing = fixture.subject.close().then(() => {
          order.push('close-finished')
        })
        // All other cleanup is immediate in this fixture; the controlled read is its remaining dependency.
        await new Promise<void>((resolve) => setImmediate(resolve))
        resume.resolve()
        await recovery
        await closing
        expect(order).toEqual(['read-finished', 'close-finished'])
        expect(fixture.factory).not.toHaveBeenCalled()
        expect(writes).not.toHaveBeenCalled()
        await expect(fixture.subject[action](fixture.live.id)).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
      } finally {
        resume.resolve()
        await fixture.close()
      }
    },
  )

  it.each(['retryOriginal', 'rebindBlank'] as const)(
    'does not apply %s to a replacement Session after an asynchronous binding read',
    async (action) => {
      const fixture = await setup()
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const original = await fixture.sidecar.readLatestBinding(fixture.live.id as never)
      vi.spyOn(fixture.sidecar, 'readLatestBinding').mockImplementationOnce(async () => {
        entered.resolve()
        await resume.promise
        return original
      })
      const writes = vi.spyOn(fixture.sidecar, 'writeRecoveryState')
      try {
        const recovery = expect(fixture.subject[action](fixture.live.id)).rejects.toMatchObject({
          code: 'ACP_RECOVERY_REQUIRED',
        })
        await entered.promise
        fixture.replace()
        resume.resolve()
        await recovery
        expect(fixture.factory).not.toHaveBeenCalled()
        expect(writes).not.toHaveBeenCalled()
      } finally {
        resume.resolve()
        await fixture.close()
      }
    },
  )

  it('keeps the original recovery record while a manual retry is waiting for tools', async () => {
    const fixture = await setup()
    const id = fixture.live.id as never
    try {
      const previous = await fixture.sidecar.readRecoveryState(id)
      expect(previous).toBeDefined()
      vi.spyOn(fixture.runtime, 'restore').mockRejectedValueOnce(
        new AcpPromptNotDispatchedError(false, 'tools-unavailable'),
      )
      await expect(fixture.subject.retryOriginal(id)).rejects.toMatchObject({
        failure: { code: 'ACP_PROMPT_NOT_DISPATCHED' },
      })
      expect(await fixture.sidecar.readRecoveryState(id)).toEqual(previous)
      await fixture.subject.retryOriginal(id)
      expect(await fixture.sidecar.readRecoveryState(id)).toMatchObject({ kind: 'healthy' })
    } finally {
      await fixture.close()
    }
  })

  it('retires recovery when the native Agent disposes but retains the same Session', async () => {
    const fixture = await setup()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const original = await fixture.sidecar.readLatestBinding(fixture.live.id as never)
    vi.spyOn(fixture.sidecar, 'readLatestBinding').mockImplementationOnce(async () => {
      entered.resolve()
      await resume.promise
      return original
    })
    const writes = vi.spyOn(fixture.sidecar, 'writeRecoveryState')
    try {
      const recovery = expect(fixture.subject.retryOriginal(fixture.live.id)).rejects.toMatchObject({
        code: 'ACP_RECOVERY_REQUIRED',
      })
      await entered.promise
      const disposing = fixture.subject.disposeSession(fixture.live)
      await expect(fixture.subject.retryOriginal(fixture.live.id)).rejects.toMatchObject({
        code: 'ACP_RECOVERY_REQUIRED',
      })
      resume.resolve()
      await recovery
      await disposing
      expect(fixture.factory).not.toHaveBeenCalled()
      expect(writes).not.toHaveBeenCalled()
      // The retained Session may later be activated again by its native owner.
      await fixture.subject.retryOriginal(fixture.live.id)
      expect(fixture.factory).toHaveBeenCalledOnce()
    } finally {
      resume.resolve()
      await fixture.close()
    }
  })

  it('awaits a cancelled restore during profile close without overwriting its durable recovery gate', async () => {
    const fixture = await setup()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const closeEntered = Promise.withResolvers<void>()
    fixture.runtime.restore = async () => {
      entered.resolve()
      await resume.promise
      return 'resumed'
    }
    fixture.runtime.close = vi.fn(async () => {
      closeEntered.resolve()
    })
    const writes = vi.spyOn(fixture.sidecar, 'writeRecoveryState')
    try {
      const recovery = expect(fixture.subject.retryOriginal(fixture.live.id)).rejects.toMatchObject({
        code: 'ACP_RECOVERY_REQUIRED',
      })
      await entered.promise
      let closed = false
      const closing = fixture.subject.close().then(() => {
        closed = true
      })
      await closeEntered.promise
      expect(closed).toBe(false)
      resume.resolve()
      await recovery
      await closing
      expect(fixture.runtime.close).toHaveBeenCalledOnce()
      expect(writes).not.toHaveBeenCalled()
      expect(await fixture.sidecar.readRecoveryState(fixture.live.id as never)).toMatchObject({
        kind: 'outcome-unknown',
      })
    } finally {
      resume.resolve()
      await fixture.close()
    }
  })

  it.each(['healthy', 'failed'] as const)(
    'preserves replacement recovery facts when the old %s state write completes late',
    async (outcome) => {
      const fixture = await setup()
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      if (outcome === 'failed')
        fixture.runtime.restore = async () => {
          throw new Error('restore disconnected')
        }
      const waitForReplacement = async () => {
        entered.resolve()
        await resume.promise
      }
      const commit = fixture.sidecar.commitOriginalReconnect.bind(fixture.sidecar)
      const write =
        outcome === 'healthy'
          ? vi.spyOn(fixture.sidecar, 'commitOriginalReconnect').mockImplementationOnce(async (...args) => {
              await commit(...args)
              await waitForReplacement()
            })
          : vi.spyOn(fixture.sidecar, 'writeRecoveryState').mockImplementationOnce(async () => {
              await waitForReplacement()
              throw new Error('storage unavailable')
            })
      try {
        const recovery = expect(fixture.subject.retryOriginal(fixture.live.id)).rejects.toMatchObject({
          code: 'ACP_RECOVERY_REQUIRED',
        })
        await entered.promise
        fixture.replace()
        const replacement = {
          dshSessionId: fixture.live.id,
          kind: 'outcome-unknown' as const,
          cause: 'load-failed' as const,
          detail: 'The replacement owns its own pending operation.',
          updatedAt: 2,
        }
        fixture.continuity.executionOwners.setRecoveryFallback(replacement)
        resume.resolve()
        await recovery
        expect(fixture.continuity.executionOwners.getRecoveryFallback(fixture.live.id)).toBe(replacement)
        expect(fixture.subject.recoveryStateFallback(fixture.live.id)).toBe(replacement)
        expect(write).toHaveBeenCalledOnce()
      } finally {
        resume.resolve()
        await fixture.close()
      }
    },
  )
})

it('does not resurrect an explicitly retried runtime after its host session is disposed', async () => {
  const { sidecar, root } = sidecarAt()
  const message = user('original'),
    live = withSessionFacts({ ...session(message), id: 'retry-disposed' })
  const records = { starts: 0, prompts: 0, restores: 0 }
  const initial = new AcpProfileAdapter(
    'test',
    profile,
    seam(),
    () => live,
    ledgerFor(sidecar),
    undefined,
    runtimeFactory(records),
    sidecar,
  )
  const entered = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>()
  const close = vi.fn(async () => {})
  const subject = new AcpProfileAdapter(
    'test',
    profile,
    seam(),
    () => Object.assign(Object.create(live), { identity: live }),
    ledgerFor(sidecar),
    undefined,
    () => ({
      ...runtimeFactory(records)({}),
      close,
      restore: async () => {
        entered.resolve()
        await finish.promise
        return 'resumed'
      },
    }),
    sidecar,
  )
  try {
    await drain(initial.stream(request(live.id, message)))
    await initial.close()
    const retry = subject.retryOriginal(live.id)
    const rejected = expect(retry).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
    await entered.promise
    const disposing = subject.disposeSession(live)
    finish.resolve()
    await rejected
    await disposing
    await subject.close()
    expect(close).toHaveBeenCalledOnce()
    expect((await sidecar.readLatestBinding(live.id as never))?.status).toBe('ok')
  } finally {
    finish.resolve()
    await initial.close()
    await subject.close()
    await sidecar.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it('does not evict a replacement runtime when an older initialization fails late', async () => {
  const { sidecar, root } = sidecarAt()
  const first = user('first'),
    second = user('second')
  let live = withSessionFacts({ ...session(first), id: 'same-id' })
  const entered = Promise.withResolvers<void>(),
    fail = Promise.withResolvers<void>()
  const oldClose = vi.fn(async () => {}),
    newClose = vi.fn(async () => {})
  let created = 0
  const records = { starts: 0, prompts: 0, restores: 0 }
  const subject = new AcpProfileAdapter(
    'test',
    profile,
    seam(),
    () => live,
    ledgerFor(sidecar),
    undefined,
    () => ({
      ...runtimeFactory(records)({}),
      ...(created++ === 0
        ? {
            initialize: async () => {
              entered.resolve()
              await fail.promise
              throw new Error('old initialization failed')
            },
            close: oldClose,
          }
        : { initialize: async () => {}, close: newClose }),
    }),
    sidecar,
  )
  try {
    const pending = drain(subject.stream(request(live.id, first)))
    const rejected = expect(pending).rejects.toThrow('old initialization failed')
    await entered.promise
    await subject.disposeSession(live)
    live = withSessionFacts({ ...session(second), id: live.id })
    await drain(subject.stream(request(live.id, second)))
    fail.resolve()
    await rejected
    expect(oldClose).toHaveBeenCalledOnce()
    expect(newClose).not.toHaveBeenCalled()
    await subject.disposeSession(live)
    expect(newClose).toHaveBeenCalledOnce()
  } finally {
    fail.resolve()
    await subject.close()
    await sidecar.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('durable Team member modes', () => {
  it.each(['confirmed', 'unsupported', 'unconfirmed', 'rebound'] as const)(
    'restores the exact binding before applying a %s mode, before any prompt',
    async (outcome) => {
      const { root, sidecar } = sidecarAt()
      const calls: string[] = []
      let advertised = true
      const factory = (): AcpProfileRuntime => {
        let mode = 'code'
        return {
          acpSessionId: 'agent-session-1',
          agentInfo: { name: 'fake', version: '1' },
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { resume: {} } },
          get modes() {
            return {
              currentModeId: mode,
              availableModes: [{ id: 'code', name: 'Code' }, ...(advertised ? [{ id: 'plan', name: 'Plan' }] : [])],
            }
          },
          get currentModeId() {
            return mode
          },
          start: async () => {
            calls.push('new')
          },
          restore: async (binding) => {
            calls.push(`restore:${binding.agentSessionId}`)
            return 'resumed'
          },
          setMode: async (value) => {
            calls.push(`mode:${value}`)
            if (outcome !== 'unconfirmed') mode = value
          },
          prompt: async () => {
            calls.push(`prompt:${mode}`)
            return { stopReason: 'end_turn' } as never
          },
          close: async () => {
            calls.push('close')
          },
        }
      }
      let message = user('first')
      let events = [...session(message).events]
      const live = withSessionFacts({
        header: { cwd: os.tmpdir() },
        inheritedEventCount: 0,
        snapshotEvents: () => events,
      })
      const create = () =>
        new AcpProfileAdapter('test', profile, seam(), () => live, ledgerFor(sidecar), undefined, factory, sidecar)
      let adapter = create()
      try {
        await drain(adapter.stream(request('member-mode', message)))
        await adapter.close()
        adapter = create()
        const before = [...calls]
        expect(await adapter.setTeamMemberMode('member-mode', 'plan')).toMatchObject({
          freshness: 'stale',
          pendingModeId: 'plan',
          modeWritable: true,
        })
        expect(calls).toEqual(before) // Saving never spawns or sends a task.
        await adapter.close()
        await sidecar.dispose() // Reopen the actual SQLite file, not an in-memory preference.
        adapter = create()
        expect(await adapter.agentSessionSnapshot('member-mode')).toMatchObject({ pendingModeId: 'plan' })
        if (outcome === 'unsupported') advertised = false
        if (outcome === 'rebound') {
          const original = await sidecar.readModeIntent('member-mode' as never)
          await sidecar.writeModeIntent('member-mode' as never, { ...original!, bindingKey: 'different-binding' })
        }
        calls.length = 0
        message = user('next')
        events = [
          ...events,
          { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
          { type: 'user/message', seq: 4, data: message },
        ]
        const run = drain(adapter.stream(request('member-mode', message)))
        if (outcome === 'unsupported' || outcome === 'unconfirmed') {
          await expect(run).rejects.toMatchObject({
            code: outcome === 'unsupported' ? 'ACP_CONFIG_UNSUPPORTED' : 'ACP_CONFIG_SYNC_FAILED',
          })
          expect(calls.some((call) => call.startsWith('prompt:'))).toBe(false)
          expect((await sidecar.readModeIntent('member-mode' as never))?.modeId).toBe('plan')
        } else {
          await run
          expect(calls).toEqual(
            outcome === 'confirmed'
              ? ['restore:agent-session-1', 'mode:plan', 'prompt:plan']
              : ['restore:agent-session-1', 'prompt:code'],
          )
          expect(await sidecar.readModeIntent('member-mode' as never)).toBeUndefined()
        }
      } finally {
        await adapter.close()
        await sidecar.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )
})

describe('DSH history continuation on the ordinary send path', () => {
  it.each([
    'continue',
    'changed-workspace',
    'filtered-history',
    'deleted-after-check',
    'previous-unknown',
    'tools-at-launch-edit',
    'provider-not-found',
    'changed-controls',
    'cancelled-before-send',
    'concurrent-uncertainty',
    'same-im',
    'another-im-thread',
    'same-child',
    'unidentified-host',
    'restart-after-binding',
  ] as const)('handles %s without replaying earlier commands', async (scenario) => {
    const { sidecar, root } = sidecarAt()
    const im = ['same-im', 'another-im-thread'].includes(scenario) ? imContinuationFixture() : undefined
    const continuity = new AcpHostContinuity()
    im?.changeTrigger()
    const sid = im?.sessionId ?? 'history-continuation'
    let project = 'project-a'
    const previous = im?.originalInput ?? user('The old user fact was comet-35.')
    const next = im?.input ?? user('What did we learn?')
    const events: { type: string; seq: number; data: unknown }[] = [
      { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
      { type: 'user/message', seq: 2, data: previous },
      { type: 'request/header', seq: 3, data: { header: { config: { provider: 'acp-test' } } } },
    ]
    let visible = true
    const live = withSessionFacts({
      header: { id: sid, cwd: root, ...(scenario === 'same-child' && { origin: 'subagent' }) },
      inheritedEventCount: 0,
      snapshotEvents: () => events,
      get transferLocation() {
        return { workspaceId: project, cwd: root }
      },
      historyContinuationGuard: async () => () => visible,
    })
    const build = (factory: () => AcpProfileRuntime) =>
      new AcpProfileAdapter(
        'test',
        profile,
        { ok: true, seam: { localExecution: scenario !== 'unidentified-host' } as never },
        () => live,
        ledgerFor(sidecar),
        undefined,
        factory,
        sidecar,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        im?.ctx,
        continuity,
      )
    const first = build(() => ({
      ...runtimeFactory({ starts: 0, prompts: 0, restores: 0 })({}),
      prompt: async (_content, update) => {
        update({
          sessionId: 'agent-session-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Confirmed fact 42.' } },
        })
        return { stopReason: 'end_turn' }
      },
    }))
    let candidate: AcpProfileAdapter | undefined
    try {
      let receipt: unknown
      const stream = new AssistantStreamAccumulator()
      for await (const chunk of first.stream(request(sid, previous))) {
        stream.push({ time: Date.now(), chunk })
        if (chunk.type === 'finish') receipt = chunk.replayState
      }
      expect(receipt).toBeDefined()
      await first.close()
      im?.nextTrigger()
      if (im && scenario === 'another-im-thread') {
        im.next.chat.ref.rootMessageId = 'another-thread'
        im.next.chat.ref.id = 'group#another-thread'
        im.next.chat.key = 'bot|group#another-thread'
      }
      const answer = createAssistantMessage({
        source: { provider: 'acp-test', model: 'model-a', replayState: receipt },
        content: [{ type: 'text', text: 'Confirmed fact 42.' }],
      })
      events.push(
        { type: 'assistant/message', seq: 4, data: { message: answer, turn: 1 } },
        { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'step/start', seq: 6, data: { turn: 2, step: 0 } },
        { type: 'user/message', seq: 7, data: next },
      )
      let id: string | undefined
      const sent: string[] = []
      let firstAttempt = true
      const prepare = vi.fn(async () => {
        throw new AcpRestoreUnsupportedError()
      })
      let newSessions = 0
      const start = vi.fn(async () => {
        newSessions++
        id = 'new-session-' + newSessions
      })
      const commit = vi.fn()
      const replacement = (): AcpProfileRuntime => ({
        initialize: async () => {},
        start,
        restoreForLaunchEdit: prepare,
        commitLaunchRestore: commit,
        get acpSessionId() {
          return id
        },
        agentInfo: { name: 'fake-agent', version: '1' },
        protocolVersion: 1,
        ...(scenario === 'changed-controls' && { currentModeId: 'unattended' }),
        liveAgentCapabilities: scenario === 'provider-not-found' ? { loadSession: true } : {},
        restore: async () => {
          if (!id) throw new Error('session not found')
          return 'reused'
        },
        prompt: async (content, _update, _signal, _reported, _concluded, _result, promptOptions) => {
          if (scenario === 'deleted-after-check') visible = false
          if (['cancelled-before-send', 'restart-after-binding'].includes(scenario) && firstAttempt) {
            firstAttempt = false
            throw new AcpPromptNotDispatchedError()
          }
          promptOptions?.beforeDispatch?.()
          sent.push(JSON.stringify(content))
          return { stopReason: 'end_turn' }
        },
        close: async () => {},
      })
      candidate = build(replacement)
      if (scenario === 'concurrent-uncertainty') {
        const commitSource = sidecar.commitHistoryContinuation.bind(sidecar)
        vi.spyOn(sidecar, 'commitHistoryContinuation').mockImplementation(async (...args) => {
          await sidecar.beginDispatch({
            dshSessionId: sid,
            key: 'changed',
            provider: 'acp-test',
            model: 'model-a',
            state: 'dispatch-uncertain',
            createdAt: 1,
          })
          await commitSource(...args)
        })
      }
      if (scenario === 'changed-workspace') project = 'project-b'
      if (scenario === 'previous-unknown')
        await sidecar.beginDispatch({
          dshSessionId: sid,
          key: 'outstanding',
          provider: 'acp-test',
          model: 'model-a',
          state: 'dispatch-uncertain',
          createdAt: 1,
        })
      const discarded = user('NEVER-FORWARD-UNRECEIPTED')
      const projection = scenario === 'filtered-history' ? [next] : [previous, discarded, answer, next]
      const send = () => drain(candidate!.stream({ ...request(sid, next), messages: projection }))
      if (scenario === 'tools-at-launch-edit') {
        const original = await sidecar.readRecoveryState(sid as never)
        prepare.mockRejectedValueOnce(new AcpPromptNotDispatchedError(false, 'tools-unavailable'))
        await expect(send()).rejects.toMatchObject({ failure: { code: 'ACP_PROMPT_NOT_DISPATCHED' } })
        expect(await sidecar.readRecoveryState(sid as never)).toEqual(original)
        expect(start).not.toHaveBeenCalled()
        expect(sent).toEqual([])
      } else if (['cancelled-before-send', 'restart-after-binding'].includes(scenario)) {
        await expect(send()).rejects.toThrow()
        expect(sent).toHaveLength(0)
        if (scenario === 'restart-after-binding') {
          await candidate.close()
          id = undefined
          candidate = build(replacement)
        }
      } else if (!['continue', 'same-im', 'same-child'].includes(scenario)) {
        await expect(send()).rejects.toThrow()
        expect(sent).toEqual([])
        if (!['deleted-after-check', 'changed-controls', 'concurrent-uncertainty'].includes(scenario))
          expect(start).not.toHaveBeenCalled()
        if (['changed-controls', 'concurrent-uncertainty'].includes(scenario))
          expect(await sidecar.readLatestBinding(sid as never)).toMatchObject({
            binding: { generation: 1, agentSessionId: 'agent-session-1' },
          })
        return
      }
      await send()
      const creations = scenario === 'restart-after-binding' ? 2 : 1
      expect(start).toHaveBeenCalledTimes(creations)
      expect(commit).toHaveBeenCalledTimes(creations)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toContain('Confirmed fact 42.')
      if (!im) expect(sent[0]).toContain('comet-35')
      expect(sent[0]).toContain(im ? 'bot|next' : 'What did we learn?')
      expect(sent[0]).not.toContain('NEVER-FORWARD-UNRECEIPTED')
      expect(await sidecar.readLatestBinding(sid as never)).toMatchObject({
        binding: { agentSessionId: 'new-session-' + creations, generation: 1 + creations, committedPromptOrdinal: 1 },
      })
      await expect(send()).rejects.toThrow()
      expect(sent).toHaveLength(1)
    } finally {
      await candidate?.close()
      await first.close()
      await continuity.close()
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
