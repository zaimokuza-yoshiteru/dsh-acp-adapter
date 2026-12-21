import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { buildForkCreation } from '@deepseek-ai/dsh-session-data'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { RequestError } from '@agentclientprotocol/sdk'
import { AcpClientError } from '../../../src/protocol/v1/errors.ts'
import { installAcpBackendGuard } from '../../../src/host/composition/backend-guard.ts'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import { AcpSessionFacts, acpSessionView } from '../../../src/host/composition/session-facts.ts'
import { createAcpSidecar } from '../../../src/persistence/sidecar.ts'

const cleanup: Array<() => Promise<unknown> | void> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

// The published AgentLoop, session log, projections, guard, adapter and Sidecar are real; only the ACP wire is scripted.
async function harness(
  options: {
    onFirstPrompt?: () => void
    failFirstStart?: boolean
    failFirstPrompt?: () => Error
    usageByTurn?: readonly unknown[]
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-unbound-'))
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const sidecar = createAcpSidecar({ root })
  cleanup.push(() => sidecar.dispose())
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(LocalFileSystem, { cwd: root })
  await ctx.plugin(WorkingDirectory, { defaultDirectory: root })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(AcpSessionFacts)
  installAcpBackendGuard(ctx, { sidecar, ownsProvider: (provider) => provider === 'acp-unbound' })
  const sessionId = SessionId('unbound-continuation')
  const prompts: string[] = []
  let starts = 0
  const adapter = new AcpProfileAdapter(
    'unbound',
    () => ({ name: 'Unbound', command: 'scripted-acp', args: [], env: {} }),
    { ok: true, seam: undefined as never },
    (id) => acpSessionView(ctx, ctx.sessions.get(id as never)),
    {
      begin: (record) => sidecar.beginDispatch(record),
      settle: (id, key) => sidecar.settleDispatch(id as never, key),
      read: (id, key) => sidecar.readDispatch(id as never, key),
    },
    () => ({ listModels: async () => [{ id: 'scripted', name: 'Scripted', provider: 'acp-unbound' }] }),
    () => ({
      acpSessionId: 'remote-session',
      start: async () => {
        starts += 1
        if (options.failFirstStart === true && starts === 1) throw new Error('agent could not start')
      },
      restore: async () => 'reused',
      close: async () => undefined,
      prompt: async (input, onUpdate) => {
        prompts.push(JSON.stringify(input))
        if (prompts.length === 1) options.onFirstPrompt?.()
        if (options.failFirstPrompt !== undefined && prompts.length === 1) throw options.failFirstPrompt()
        onUpdate({
          sessionId: 'remote-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agent answer' } },
        })
        const usage = options.usageByTurn?.[prompts.length - 1]
        return {
          stopReason: 'end_turn',
          ...(usage === undefined ? {} : { usage }),
        } as never
      },
    }),
    sidecar,
  )
  ctx.llm.registerAdapter(['acp-unbound'], adapter)
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'acp-unbound', model: 'scripted' }, { cwd: root })
  cleanup.push(() => adapter.disposeSession({ id: agent.session.id, identity: agent.session }))
  const lastTurnEnd = () => agent.session.snapshotEvents().findLast((event) => event.type === 'turn/end')
  return { ctx, agent, sidecar, prompts, lastTurnEnd }
}

function restart(text: string) {
  return createUserMessage({
    source: { kind: 'session-auto-resume' } as never,
    content: [{ type: 'text', text }],
  })
}

describe('same-profile continuation of a session ACP never bound', () => {
  it.each(['followup', 'steer'] as const)(
    'drains a manual %s queued during a restart with a restored and a fresh automatic message',
    async (mode) => {
      const h = await harness({ onFirstPrompt: () => h.agent[mode](user('manual during restart')) })
      // RC.2 returns interrupted claims to the next-turn head. Its optional
      // startup worker can then enqueue a fresh restart and wake the driver.
      h.agent.inbox.append('next-turn', restart('restored continuation'))
      h.agent.followup(restart('fresh continuation'))
      await h.agent.whenIdle()
      expect(h.agent.inbox.nextTurn).toEqual([])
      expect(h.agent.inbox.nextStep).toEqual([])
      expect(h.prompts).toHaveLength(2)
      expect(h.prompts[0]).toContain('fresh continuation')
      expect(h.prompts[1]).toContain('manual during restart')
      expect(h.prompts.join('')).not.toContain('restored continuation')
      expect(
        h.agent.session.snapshotEvents().filter((event) => event.type === 'turn/start').length,
      ).toBeLessThanOrEqual(2)
    },
  )

  it('preserves the order and identity of ordinary inputs even when one repeats the restart text', async () => {
    const h = await harness()
    const first = user('continue after restart')
    const second = user('second queued question')
    h.agent.inbox.append('next-turn', restart('continue after restart'))
    h.agent.inbox.append('next-turn', first)
    h.agent.inbox.append('next-turn', restart('obsolete restart'))
    h.agent.followup(second)
    await h.agent.whenIdle()
    const manual = h.agent.session
      .snapshotEvents()
      .flatMap((event) => (event.type === 'user/message' && event.data.source.kind === 'user' ? [event.data.id] : []))
    expect(manual).toEqual([first.id, second.id])
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[0]).toContain('continue after restart')
    expect(h.prompts[1]).toContain('second queued question')
    expect(h.prompts.join('')).not.toContain('obsolete restart')
  })

  it('keeps an automatic wakeup out of undelivered history when a manual next-step input supersedes it', async () => {
    const h = await harness({ failFirstStart: true })
    h.agent.followup(user('earlier unbound input'))
    await h.agent.whenIdle()
    h.agent.inbox.append('next-turn', restart('obsolete restart instruction'))
    h.agent.steer(user('manual next-step input'))
    await h.agent.whenIdle()
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain('earlier unbound input')
    expect(h.prompts[0]).toContain('manual next-step input')
    expect(h.prompts[0]).not.toContain('obsolete restart instruction')
  })

  it('does not strand a followup behind an automatic message added during a running turn', async () => {
    const h = await harness({
      onFirstPrompt: () => {
        h.agent.followup(restart('stale restart while running'))
        h.agent.followup(user('manual after stale restart'))
      },
    })
    h.agent.followup(user('original manual input'))
    await h.agent.whenIdle()
    expect(h.agent.inbox.nextTurn).toEqual([])
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[0]).toContain('original manual input')
    expect(h.prompts[1]).toContain('manual after stale restart')
    expect(h.prompts.join('')).not.toContain('stale restart while running')
  })

  it.each(['steer', 'followup'] as const)(
    'keeps the parent restart queued while a fork dispatches only its own new input (%s)',
    async (mode) => {
      const h = await harness()
      const pending = restart('parent automatic continuation')
      h.agent.inbox.append('next-turn', pending)
      const source = h.agent.session
      const id = SessionId('queued-fork')
      const { header, options } = buildForkCreation(source.readonlyView(), id, {
        at: source.snapshotEvents().at(-1)!.seq,
      })
      const child = await h.ctx.agents.create({
        sessionId: id,
        meta: header,
        ...options,
        agentOptions: { provider: 'acp-unbound', model: 'scripted' },
      })
      try {
        expect(child.agent.session.inheritedEventCount).toBeGreaterThan(0)
        expect(child.agent.inbox.nextTurn).toEqual([])
        expect(h.agent.inbox.nextTurn).toEqual([pending])
        // The scripted Agent has no native fork support. Exercise an explicit
        // fresh binding for just this child, leaving the parent untouched.
        await h.sidecar.writeRecoveryState({
          dshSessionId: id,
          kind: 'healthy',
          lastUserAction: 'rebind-blank',
          updatedAt: Date.now(),
        })
        child.agent.followup(user('fork-specific question'))
        await child.agent.whenIdle()
        expect(child.agent.inbox.nextTurn).toEqual([])
        expect(child.agent.session.snapshotEvents().findLast((event) => event.type === 'turn/end')).toMatchObject({
          data: { reason: { kind: 'completed' } },
        })
        expect(h.prompts).toHaveLength(1)
        expect(h.prompts[0]).toContain('fork-specific question')
        expect(h.prompts[0]).not.toContain('parent automatic continuation')
        expect(h.agent.inbox.nextTurn).toEqual([pending])
        h.agent[mode](user('manual parent follow-up'))
        await h.agent.whenIdle()
        expect(h.agent.inbox.nextTurn).toEqual([])
        expect(h.prompts).toHaveLength(2)
        expect(h.prompts[1]).toContain('manual parent follow-up')
        expect(h.prompts[1]).not.toContain('parent automatic continuation')
      } finally {
        await child.dispose()
      }
    },
  )

  it('lets another plugin answer an ACP-routed session for several turns, then hands a later turn to ACP', async () => {
    const h = await harness()
    let intercept = true
    h.ctx.on('llm/stream', (_options, next) => {
      if (!intercept) return next()
      return (async function* answered() {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'relayed' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'relayed' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    })
    for (const text of ['first round', 'second round']) {
      h.agent.followup(user(text))
      await h.agent.whenIdle()
      expect(h.lastTurnEnd()).toMatchObject({ data: { reason: { kind: 'completed' } } })
    }
    expect(h.prompts).toHaveLength(0)
    expect(await h.sidecar.readRecoveryState(h.agent.session.id)).toBeUndefined()
    expect(await h.sidecar.readLatestBinding(h.agent.session.id)).toBeUndefined()

    intercept = false
    h.agent.followup(user('third round'))
    await h.agent.whenIdle()
    expect(h.lastTurnEnd()).toMatchObject({ data: { reason: { kind: 'completed' } } })
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain('third round')
    // The Agent's first session receives the conversation it never saw, in order, before the current request.
    const order = ['not delivered to you', 'first round', 'relayed', 'second round', 'third round'].map((text) =>
      h.prompts[0]!.indexOf(text),
    )
    expect(order.every((index) => index >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    // A bound session receives only its current input again.
    h.agent.followup(user('fourth round'))
    await h.agent.whenIdle()
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1]).toContain('fourth round')
    expect(h.prompts[1]).not.toContain('first round')
    expect(h.prompts[1]).not.toContain('not delivered to you')
    expect(await h.sidecar.readLatestBinding(h.agent.session.id)).toMatchObject({ status: 'ok' })
  })

  it('continues after a first turn that failed before its binding was saved', async () => {
    const h = await harness({ failFirstStart: true })
    h.agent.followup(user('first attempt'))
    await h.agent.whenIdle()
    expect(h.lastTurnEnd()).toMatchObject({ data: { reason: { kind: 'error' } } })
    expect(await h.sidecar.readLatestBinding(h.agent.session.id)).toBeUndefined()

    h.agent.followup(user('second attempt'))
    await h.agent.whenIdle()
    expect(h.lastTurnEnd()).toMatchObject({ data: { reason: { kind: 'completed' } } })
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]!.indexOf('first attempt')).toBeGreaterThanOrEqual(0)
    expect(h.prompts[0]!.indexOf('first attempt')).toBeLessThan(h.prompts[0]!.indexOf('second attempt'))
    expect(await h.sidecar.readLatestBinding(h.agent.session.id)).toMatchObject({ status: 'ok' })
  })

  it('sends an ordinary first turn without any earlier-conversation preamble', async () => {
    const h = await harness()
    h.agent.followup(user('only message'))
    await h.agent.whenIdle()
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain('only message')
    expect(h.prompts[0]).not.toContain('not delivered to you')
  })

  it('still gates a session whose ACP binding disappeared after ACP answered', async () => {
    const h = await harness()
    h.agent.followup(user('answered by the agent'))
    await h.agent.whenIdle()
    expect(h.prompts).toHaveLength(1)
    // Simulate a lost Sidecar: a fresh store has neither binding nor activity for this session.
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-unbound-empty-'))
    cleanup.push(() => fs.rmSync(emptyRoot, { recursive: true, force: true }))
    const empty = createAcpSidecar({ root: emptyRoot })
    cleanup.push(() => empty.dispose())
    let listener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    installAcpBackendGuard(
      {
        inject: (_keys: readonly string[], callback: (child: unknown) => void) =>
          callback({
            get: (name: string) => h.ctx.get(name as never),
            on: (_event: string, handler: typeof listener) => {
              listener = handler
            },
          }),
      } as never,
      { sidecar: empty, ownsProvider: (provider) => provider === 'acp-unbound' },
    )
    const config = { provider: 'acp-unbound', model: 'scripted' }
    await expect(listener!({ agent: { session: h.agent.session } }, async () => config)).rejects.toMatchObject({
      code: 'ACP_BACKEND_RECOVERY_REQUIRED',
    })
  })
})

describe('a prompt the Agent answered with an error', () => {
  it('ends that turn with the Agent error and keeps the session usable without recovery', async () => {
    const h = await harness({
      failFirstPrompt: () =>
        new AcpClientError('protocol-error', 'ACP agent rejected session/prompt: rate limited (JSON-RPC code 429)', {
          cause: new RequestError(429, 'rate limited: token=private-test-value'),
        }),
    })
    h.agent.followup(user('limited'))
    await h.agent.whenIdle()
    expect(h.lastTurnEnd()).toMatchObject({
      data: {
        reason: { kind: 'error', error: { code: 'ACP_PROTOCOL_ERROR', message: 'rate limited: token=<redacted>' } },
      },
    })
    const recovery = await h.sidecar.readRecoveryState(h.agent.session.id)
    expect(recovery === undefined || recovery.kind === 'healthy').toBe(true)

    h.agent.followup(user('again'))
    await h.agent.whenIdle()
    expect(h.lastTurnEnd()).toMatchObject({ data: { reason: { kind: 'completed' } } })
    expect(h.prompts).toHaveLength(2)
  })

  it('shows the redacted usage limit in turn/end without replaying the failed request', async () => {
    const h = await harness({
      failFirstPrompt: () =>
        new AcpClientError('resource-exhausted', 'rejected', {
          cause: RequestError.internalError({
            codexErrorInfo: 'usageLimitExceeded',
            message: 'Usage limit reached. token=private',
            additionalDetails: 'Try again at 18:42.',
            input: 'private',
          }),
        }),
    })
    h.agent.followup(user('limited'))
    await h.agent.whenIdle()
    expect(h.lastTurnEnd()).toMatchObject({
      data: {
        reason: {
          kind: 'error',
          error: {
            code: 'ACP_RESOURCE_EXHAUSTED',
            message: expect.stringContaining('Usage limit reached. token=<redacted> Try again at 18:42.'),
          },
        },
      },
    })
    expect(JSON.stringify(h.lastTurnEnd())).not.toContain('private')
    expect(h.agent.session.snapshotEvents().some((event) => event.type === 'assistant/message')).toBe(false)
    expect(h.prompts).toHaveLength(1)
    h.agent.followup(user('next request'))
    await h.agent.whenIdle()
    expect(h.lastTurnEnd()).toMatchObject({ data: { reason: { kind: 'completed' } } })
    expect(h.prompts).toHaveLength(2)
  })

  it('still requires recovery when the connection was lost instead', async () => {
    const h = await harness({ failFirstPrompt: () => new AcpClientError('crash', 'ACP agent exited') })
    h.agent.followup(user('lost'))
    await h.agent.whenIdle()
    expect(await h.sidecar.readRecoveryState(h.agent.session.id)).toMatchObject({ kind: 'outcome-unknown' })
    h.agent.followup(user('again'))
    await h.agent.whenIdle()
    expect(h.lastTurnEnd()).toMatchObject({ data: { reason: { kind: 'error' } } })
    expect(h.prompts).toHaveLength(1)
  })
})

describe('Agent usage without a confirmed native accounting contract', () => {
  function expectNoNativeUsage(h: Awaited<ReturnType<typeof harness>>, messageCount: number): void {
    const messages = h.agent.session.snapshotEvents().filter((event) => event.type === 'assistant/message')
    expect(messages).toHaveLength(messageCount)
    for (const event of h.agent.session.snapshotEvents()) {
      if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
      if (event.type === 'assistant/message') {
        expect(event.data.usage).toBeUndefined()
        expect(event.data.message.content).toContainEqual({ type: 'text', text: 'agent answer' })
      }
      expect(event.data.stream.some((entry) => entry.type === 'chunk' && entry.chunk.type === 'usage')).toBe(false)
    }
    expect(h.lastTurnEnd()).toMatchObject({ data: { reason: { kind: 'completed' } } })
  }

  it.each([
    ['input includes cache', { totalTokens: 11260, inputTokens: 11227, outputTokens: 33, cachedReadTokens: 384 }],
    ['disjoint input and cache', { totalTokens: 15, inputTokens: 10, outputTokens: 2, cachedReadTokens: 3 }],
    ['absent', undefined],
    ['null', null],
    ['invalid', { inputTokens: -1, outputTokens: 2 }],
    ['incomplete', { inputTokens: 1 }],
  ])('keeps native accounting absent and preserves the reply when usage is %s', async (_name, usage) => {
    const h = await harness({ usageByTurn: [usage] })
    h.agent.followup(user('count'))
    await h.agent.whenIdle()
    expectNoNativeUsage(h, 1)
  })

  it('does not count session-cumulative usage as two independent native attempts', async () => {
    const h = await harness({
      usageByTurn: [
        { totalTokens: 100, inputTokens: 80, outputTokens: 20 },
        { totalTokens: 250, inputTokens: 200, outputTokens: 50 },
      ],
    })
    for (let turn = 1; turn <= 2; turn += 1) {
      h.agent.followup(user('count'))
      await h.agent.whenIdle()
      expectNoNativeUsage(h, turn)
    }
    expect(h.prompts).toHaveLength(2)
    expect(await h.sidecar.readLatestBinding(h.agent.session.id)).toMatchObject({ status: 'ok' })
  })
})
