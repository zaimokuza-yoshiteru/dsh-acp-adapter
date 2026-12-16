import { liveProjectionSnapshot } from '../../support/projections.ts'
import { withSessionFacts } from '../../support/session-facts.ts'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { createUserMessage, HarnessError, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { AcpSidecar, AcpBindingLookup } from '../../../src/persistence/sidecar.ts'
import { installAcpBackendGuard } from '../../../src/host/composition/backend-guard.ts'

type RequestListener = (payload: unknown, next: () => Promise<LlmCallConfig>) => Promise<LlmCallConfig>

const config = (provider: string, model = 'model-a'): LlmCallConfig => ({ provider, model })

const acpAnswer = {
  message: {
    source: {
      replayState: {
        response: {
          kind: 'dsh-acp',
          version: 1,
          ownerDshSessionId: 'session-test',
          profileId: 'codex',
          profileGeneration: 1,
          agentSessionId: 'agent-session',
          bindingEpoch: 1,
          launchFingerprint: 'fingerprint',
          committedPromptOrdinal: 1,
          committedActivitySeq: 0,
        },
      },
    },
  },
}

/** `acp:assistant/message` is an answer this adapter produced; other events carry no ACP evidence. */
function session(events: readonly string[], parentSession?: string, id = 'session-test'): Session {
  return withSessionFacts({
    id,
    header: parentSession === undefined ? {} : { parentSession },
    snapshotEvents: () =>
      events.map((type) =>
        type === 'acp:assistant/message' ? { type: 'assistant/message', data: acpAnswer } : { type, data: {} },
      ),
  }) as unknown as Session
}

function sidecar(
  binding: AcpBindingLookup | undefined,
  writes: unknown[] = [],
  evidence: { recovery?: unknown; activityOwner?: boolean } = {},
): AcpSidecar {
  return {
    readLatestBinding: vi.fn(async () => binding),
    readNativeFork: vi.fn(async () => undefined),
    readRecoveryState: vi.fn(async () => evidence.recovery),
    hasDurableActivityOwner: vi.fn(async () => evidence.activityOwner === true),
    writeRecoveryState: vi.fn(async (state: unknown) => {
      writes.push(state)
    }),
  } as unknown as AcpSidecar
}

function install(
  selection: { lastUsed: LlmCallConfig | null; pending: LlmCallConfig | null } | undefined,
  acpSidecar: AcpSidecar,
  ownsProvider: (provider: string) => boolean = (provider) =>
    ['acp-codex', 'acp-generic', 'acp-devin'].includes(provider),
): { listener: RequestListener; reads: ReturnType<typeof vi.fn> } {
  let listener: RequestListener | undefined
  const reads = vi.fn(() => selection)
  const context = {
    inject: (_keys: readonly string[], callback: (ctx: unknown) => void) =>
      callback({
        get: (name: string) =>
          name === 'acpSessionFacts' ? { read: (session: { facts: unknown }) => session.facts } : undefined,
        on: (_event: string, handler: RequestListener) => {
          listener = handler
          return () => undefined
        },
      }),
  }
  installAcpBackendGuard(context as unknown as Context, { sidecar: acpSidecar, ownsProvider })
  if (listener === undefined) throw new Error('guard listener was not installed')
  const installed = listener
  return {
    listener: (payload, next) => {
      const owner = (payload as { agent: { session: Session } }).agent.session
      if (typeof owner.requestHeader !== 'function')
        owner.requestHeader = (() => {
          const lastUsed = reads()?.lastUsed
          return lastUsed == null ? undefined : { config: lastUsed }
        }) as typeof owner.requestHeader
      return installed(payload, next)
    },
    reads,
  }
}

const validBinding = (profileId: string): AcpBindingLookup => ({
  status: 'ok',
  binding: {
    profileId,
    agentSessionId: 'agent-session',
    provider: `acp-${profileId}`,
    canonicalCwd: '/workspace',
    generation: 1,
    dshCommittedSeq: 1,
    historyBaseSeq: 0,
    establishedAt: 1,
    time: 1,
  } as never,
})

describe('ACP backend guard', () => {
  it('rejects established cross-backend routes before compaction, leaving other steps to their owners', async () => {
    const ctx = new Context()
    const compact = vi.fn(async () => {
      throw new Error('native compactor')
    })
    try {
      ctx.provide('sessionProjections', {
        getProjections: () => liveProjectionSnapshot({ subagent: null, acpExecution: { externalSubagent: false } }),
      })
      ctx.provide('acpSessionFacts', { read: (owner: { facts: unknown }) => owner.facts })
      ctx.on('agent/pre-step', compact)
      await ctx.plugin((scope) => {
        installAcpBackendGuard(scope, {
          sidecar: sidecar(undefined),
          ownsProvider: (provider) => provider === 'acp-codex' || provider === 'acp-devin',
        })
      })
      const run = (
        from: string | undefined,
        to: string,
        history: 'ordinary' | 'inherited' | 'side' | 'subagent' = 'ordinary',
        signal = new AbortController().signal,
      ) => {
        const header = from === undefined ? undefined : { config: config(from) }
        const session = withSessionFacts({
          header: { origin: history === 'side' || history === 'subagent' ? history : undefined },
          inheritedEventCount: history === 'inherited' ? 1 : 0,
          snapshotEvents: () => (header ? [{ type: 'request/header', data: { header } }] : []),
          requestHeader: () => header,
        })
        const agent = { session } as unknown as Agent
        Object.assign(agent, { ctx: createScope(ctx, agent).ctx })
        return agentEvents(ctx, agent).waterfall(
          'agent/pre-step',
          { turn: 2, step: 1, modelSelection: config(to, 'model-b'), messages: [], signal },
          async () => ({ kind: 'enter', messages: [] }),
        )
      }
      for (const [from, to] of [
        ['native', 'acp-codex'],
        ['acp-codex', 'native'],
        ['acp-codex', 'acp-devin'],
      ] as const) {
        await expect(run(from, to)).rejects.toMatchObject({ code: 'ACP_BACKEND_NEW_SESSION_REQUIRED' })
      }
      await expect(run('acp-codex', 'native', 'ordinary', AbortSignal.abort(new Error('cancelled')))).rejects.toThrow(
        'cancelled',
      )
      expect(compact).not.toHaveBeenCalled()
      for (const [from, to, history] of [
        [undefined, 'acp-codex', 'ordinary'],
        ['acp-codex', 'acp-codex', 'ordinary'],
        ['native', 'native-b', 'ordinary'],
        ['acp-thirdparty', 'native', 'ordinary'],
        ['acp-codex', 'acp-devin', 'inherited'],
        ['acp-codex', 'acp-devin', 'side'],
        ['acp-codex', 'acp-devin', 'subagent'],
      ] as const) {
        await expect(run(from, to, history)).rejects.toThrow('native compactor')
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('consumes a stale automatic wakeup only after an owned session has already continued', async () => {
    const ctx = new Context()
    try {
      ctx.provide('sessionProjections', {
        getProjections: () => liveProjectionSnapshot({ subagent: null, acpExecution: { externalSubagent: false } }),
      })
      ctx.provide('acpSessionFacts', { read: (owner: { facts: unknown }) => owner.facts })
      await ctx.plugin((scope) => {
        installAcpBackendGuard(scope, {
          sidecar: sidecar(undefined),
          ownsProvider: (provider) => provider === 'acp-codex',
        })
      })
      const pending = createUserMessage({
        source: { kind: 'session-auto-resume' } as never,
        content: [{ type: 'text', text: 'continue' }],
      })
      const run = (provider: string, reason?: object) => {
        const session = withSessionFacts({
          header: {},
          requestHeader: () => ({ config: config(provider) }),
          snapshotEvents: () => [
            { type: 'turn/start', data: { turn: 1 } },
            ...(reason ? [{ type: 'turn/end', data: { reason } }] : []),
            { type: 'turn/start', data: { turn: 2 } },
          ],
        })
        const agent = { session } as unknown as Agent
        Object.assign(agent, { ctx: createScope(ctx, agent).ctx })
        return agentEvents(ctx, agent).waterfall(
          'agent/pre-step',
          {
            turn: 2,
            step: 1,
            modelSelection: config(provider),
            messages: [pending],
            signal: new AbortController().signal,
          },
          async () => ({ kind: 'enter', messages: [pending] }),
        )
      }
      expect(await run('acp-codex', { kind: 'completed' })).toEqual({ kind: 'enter', messages: [] })
      expect(await run('native', { kind: 'completed' })).toEqual({ kind: 'enter', messages: [pending] })
      for (const previous of [undefined, { kind: 'interrupted' }, { kind: 'aborted', reason: { kind: 'disposed' } }])
        expect(await run('acp-codex', previous)).toEqual({ kind: 'enter', messages: [pending] })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('continues a headless ACP session using its native committed request header', async () => {
    const acpSidecar = sidecar(validBinding('codex'))
    const { listener } = install(undefined, acpSidecar)
    const headless = Object.assign(session(['turn/start', 'assistant/message', 'turn/end', 'turn/start']), {
      requestHeader: () => ({ config: config('acp-codex') }),
    })
    await expect(listener({ agent: { session: headless } }, async () => config('acp-codex'))).resolves.toEqual(
      config('acp-codex'),
    )
    expect(acpSidecar.readLatestBinding).toHaveBeenCalledOnce()
  })

  it('does not let headless fallback adopt native history or bypass a missing binding', async () => {
    for (const previous of [config('native'), config('acp-codex'), undefined]) {
      const { listener } = install(undefined, sidecar(undefined))
      const headless = Object.assign(session(['turn/start', 'acp:assistant/message', 'turn/end', 'turn/start']), {
        requestHeader: () => (previous === undefined ? undefined : { config: previous }),
      })
      await expect(listener({ agent: { session: headless } }, async () => config('acp-codex'))).rejects.toThrow()
    }
  })
  it('leaves native same-model, model-change, provider-change, and residual-binding paths untouched', async () => {
    for (const next of [config('native-a'), config('native-a', 'model-b'), config('native-b'), config('native-c')]) {
      const writes: unknown[] = []
      const acpSidecar = sidecar(validBinding('codex'), writes)
      const { listener } = install({ lastUsed: config('native-a'), pending: null }, acpSidecar)
      await expect(
        listener({ agent: { session: session(['turn/start', 'user/message']) } }, async () => next),
      ).resolves.toEqual(next)
      expect(acpSidecar.readLatestBinding).not.toHaveBeenCalled()
      expect(acpSidecar.writeRecoveryState).not.toHaveBeenCalled()
      expect(writes).toHaveLength(0)
    }
  })

  it('allows the first ACP request when only the current turn user message exists', async () => {
    const acpSidecar = sidecar(undefined)
    const { listener } = install({ lastUsed: null, pending: null }, acpSidecar)
    const next = config('acp-codex')
    await expect(
      listener({ agent: { session: session(['turn/start', 'user/message']) } }, async () => next),
    ).resolves.toEqual(next)
    expect(acpSidecar.readLatestBinding).not.toHaveBeenCalled()
  })

  it('reads a same-profile binding once and allows a valid continuation', async () => {
    const acpSidecar = sidecar(validBinding('codex'))
    const { listener } = install({ lastUsed: config('acp-codex'), pending: null }, acpSidecar)
    const next = { ...config('acp-codex'), reasoningEffort: ReasoningEffortId('high') }
    await expect(
      listener({ agent: { session: session(['turn/start', 'user/message']) } }, async () => next),
    ).resolves.toEqual(next)
    expect(acpSidecar.readLatestBinding).toHaveBeenCalledTimes(1)
    expect(acpSidecar.writeRecoveryState).not.toHaveBeenCalled()
  })

  it('rejects a changed model before binding I/O or the outer compaction listener can run', async () => {
    const acpSidecar = sidecar(validBinding('codex'))
    const { listener } = install({ lastUsed: config('acp-codex'), pending: null }, acpSidecar)
    const compact = vi.fn()
    const request = async () => {
      const selected = await listener(
        { agent: { session: session(['request/header', 'assistant/message']) } },
        async () => config('acp-codex', 'model-b'),
      )
      compact(selected)
    }
    const error = await request().catch((error: unknown) => error)
    expect(error).toBeInstanceOf(LlmError)
    expect(error).toBeInstanceOf(HarnessError)
    expect(error).toMatchObject({
      code: 'ACP_MODEL_SWITCH_UNAVAILABLE',
      failure: { code: 'ACP_MODEL_SWITCH_UNAVAILABLE' },
    })
    expect(compact).not.toHaveBeenCalled()
    expect(acpSidecar.readLatestBinding).not.toHaveBeenCalled()
    expect(acpSidecar.writeRecoveryState).not.toHaveBeenCalled()
  })

  it.each([
    ['native', 'acp-thirdparty'],
    ['acp-thirdparty', 'native'],
    ['acp-thirdparty', 'acp-thirdparty'],
  ])('leaves %s → %s to the registered third-party adapter', async (from, to) => {
    const acpSidecar = sidecar(undefined)
    const { listener } = install({ lastUsed: config(from), pending: null }, acpSidecar)
    const next = config(to, 'model-b')
    await expect(listener({ agent: { session: session(['request/header']) } }, async () => next)).resolves.toEqual(next)
    expect(acpSidecar.writeRecoveryState).not.toHaveBeenCalled()
  })

  it('protects a retained ACP binding when another adapter registers its route', async () => {
    const acpSidecar = sidecar(validBinding('thirdparty'))
    const { listener } = install({ lastUsed: config('acp-thirdparty'), pending: null }, acpSidecar)
    await expect(
      listener({ agent: { session: session(['request/header']) } }, async () => config('acp-thirdparty')),
    ).rejects.toMatchObject({ code: 'ACP_BACKEND_NEW_SESSION_REQUIRED' })
  })

  it.each(['native', 'acp-generic'])(
    'blocks a change from the bound ACP provider to %s before accessing the binding',
    async (target) => {
      const acpSidecar = sidecar(validBinding('codex'))
      const { listener } = install({ lastUsed: config('acp-codex'), pending: null }, acpSidecar)
      await expect(
        listener({ agent: { session: session(['turn/start', 'user/message']) } }, async () => config(target)),
      ).rejects.toMatchObject({ code: 'ACP_BACKEND_NEW_SESSION_REQUIRED' })
      expect(acpSidecar.readLatestBinding).not.toHaveBeenCalled()
      expect(acpSidecar.writeRecoveryState).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['another plugin answered the routed stream', ['turn/start', 'assistant/message', 'tool/call', 'turn/end']],
    ['the first turn failed before a binding was saved', ['turn/start', 'user/message', 'turn/end']],
  ] as const)('continues an unbound same-profile session when %s', async (_name, events) => {
    const acpSidecar = sidecar(undefined)
    const { listener } = install({ lastUsed: config('acp-codex'), pending: null }, acpSidecar)
    await expect(
      listener({ agent: { session: session([...events, 'turn/start', 'user/message']) } }, async () =>
        config('acp-codex'),
      ),
    ).resolves.toEqual(config('acp-codex'))
    expect(acpSidecar.writeRecoveryState).not.toHaveBeenCalled()
  })

  it('clears a stale binding-missing gate left on a session ACP never executed', async () => {
    const writes: unknown[] = []
    const acpSidecar = sidecar(undefined, writes, {
      recovery: { dshSessionId: 'session-test', kind: 'reconciliation-required', cause: 'binding-missing' },
    })
    const { listener } = install({ lastUsed: config('acp-codex'), pending: null }, acpSidecar)
    await expect(
      listener({ agent: { session: session(['turn/start', 'user/message']) } }, async () => config('acp-codex')),
    ).resolves.toEqual(config('acp-codex'))
    expect(writes).toEqual([expect.objectContaining({ dshSessionId: 'session-test', kind: 'healthy' })])
  })

  it('honours an explicit blank rebind for a session whose ACP binding is gone', async () => {
    const acpSidecar = sidecar(undefined, [], {
      recovery: { dshSessionId: 'session-test', kind: 'healthy', lastUserAction: 'rebind-blank' },
      activityOwner: true,
    })
    const { listener } = install({ lastUsed: config('acp-codex'), pending: null }, acpSidecar)
    await expect(
      listener(
        { agent: { session: session(['turn/start', 'acp:assistant/message', 'turn/end', 'turn/start']) } },
        async () => config('acp-codex'),
      ),
    ).resolves.toEqual(config('acp-codex'))
    expect(acpSidecar.writeRecoveryState).not.toHaveBeenCalled()
  })

  it.each([
    ['an ACP answer in its own history', ['turn/start', 'acp:assistant/message', 'turn/end', 'turn/start'], {}],
    ['ACP activity owned by the session', ['turn/start', 'user/message'], { activityOwner: true }],
    [
      'another pending recovery',
      ['turn/start', 'user/message'],
      { recovery: { dshSessionId: 'session-test', kind: 'outcome-unknown' } },
    ],
  ] as const)('persists recovery and blocks a missing binding with %s', async (_name, events, evidence) => {
    const acpSidecar = sidecar(undefined, [], evidence)
    const { listener } = install({ lastUsed: config('acp-codex'), pending: null }, acpSidecar)
    await expect(
      listener({ agent: { session: session([...events]) } }, async () => config('acp-codex')),
    ).rejects.toMatchObject({ code: 'ACP_BACKEND_RECOVERY_REQUIRED' })
    expect(acpSidecar.readLatestBinding).toHaveBeenCalledTimes(1)
    expect(acpSidecar.writeRecoveryState).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'reconciliation-required',
        cause: 'binding-missing',
        dshSessionId: 'session-test',
      }),
    )
  })

  it('allows a DSH fork child to establish a fresh ACP binding when the parent route is inherited', async () => {
    const acpSidecar = sidecar(undefined)
    const { listener } = install({ lastUsed: config('acp-devin'), pending: null }, acpSidecar)
    const child = session(['turn/start', 'user/message'], 'parent-session', 'child-session')
    await expect(listener({ agent: { session: child } }, async () => config('acp-devin'))).resolves.toEqual(
      config('acp-devin'),
    )
    expect(acpSidecar.readLatestBinding).toHaveBeenCalledTimes(1)
    expect(acpSidecar.writeRecoveryState).not.toHaveBeenCalled()
  })

  it('admits an alpha ordinary fork only with its explicit exact-cut credential', async () => {
    const acpSidecar = sidecar(undefined)
    vi.mocked(acpSidecar.readNativeFork).mockResolvedValue({
      dshSessionId: 'child-session',
      sourceSessionId: 'parent-session',
      atSeq: 7,
    })
    const { listener } = install({ lastUsed: config('acp-devin'), pending: null }, acpSidecar)
    const child = Object.assign(session(['turn/start', 'user/message'], undefined, 'child-session'), {
      inheritedEventCount: 8,
    })
    Object.assign(child.header, { isSeeded: true })
    await expect(listener({ agent: { session: child } }, async () => config('acp-devin'))).resolves.toEqual(
      config('acp-devin'),
    )
    expect(child.header.parentSession).toBeUndefined()
    vi.mocked(acpSidecar.readNativeFork).mockResolvedValue(undefined)
    await expect(listener({ agent: { session: child } }, async () => config('acp-devin'))).rejects.toMatchObject({
      code: 'ACP_BACKEND_RECOVERY_REQUIRED',
    })
  })

  it('records a backend conflict when the binding belongs to another ACP profile', async () => {
    const acpSidecar = sidecar(validBinding('generic'))
    const { listener } = install({ lastUsed: config('acp-codex'), pending: null }, acpSidecar)
    await expect(
      listener({ agent: { session: session(['turn/start', 'user/message']) } }, async () => config('acp-codex')),
    ).rejects.toMatchObject({ code: 'ACP_BACKEND_RECOVERY_REQUIRED' })
    expect(acpSidecar.writeRecoveryState).toHaveBeenCalledWith(expect.objectContaining({ cause: 'backend-conflict' }))
  })

  it('allows native with prior history and no last-used selection', async () => {
    const acpSidecar = sidecar(undefined)
    const { listener } = install({ lastUsed: null, pending: null }, acpSidecar)
    const next = config('native')
    await expect(
      listener(
        { agent: { session: session(['turn/start', 'user/message', 'turn/start', 'user/message']) } },
        async () => next,
      ),
    ).resolves.toEqual(next)
    expect(acpSidecar.readLatestBinding).not.toHaveBeenCalled()
  })

  it('blocks ACP adoption when prior history exists without a last-used selection', async () => {
    const acpSidecar = sidecar(undefined)
    const { listener } = install({ lastUsed: null, pending: null }, acpSidecar)
    await expect(
      listener(
        { agent: { session: session(['turn/start', 'user/message', 'turn/start', 'user/message']) } },
        async () => config('acp-codex'),
      ),
    ).rejects.toMatchObject({ code: 'ACP_BACKEND_NEW_SESSION_REQUIRED' })
    expect(acpSidecar.readLatestBinding).not.toHaveBeenCalled()
    expect(acpSidecar.writeRecoveryState).not.toHaveBeenCalled()
  })
})
