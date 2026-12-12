import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LlmRuntime, { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SessionReferenceResolver, {
  encodeSessionReferenceUri,
  formatSessionReferenceMention,
} from '@deepseek-ai/dsh-session-reference'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import { AcpSessionFacts, acpSessionView } from '../../../src/host/composition/session-facts.ts'
import { installSessionReferenceGuard } from '../../../src/host/composition/session-reference-guard.ts'
import { createAcpSidecar } from '../../../src/persistence/sidecar.ts'

class ReferenceQuery extends SessionQueryEngine {
  override async searchSessions(): Promise<never> {
    throw new Error('Unexpected search')
  }
  override async searchEvents(): Promise<never> {
    throw new Error('Unexpected search')
  }
}

const sourceId = SessionId('source-private')
const targetId = SessionId('target-shared')
const marker = 'PRIVATE_SOURCE_TEXT'
const mention = formatSessionReferenceMention({ sessionId: sourceId, label: 'Prior conversation' })
const viewer = {
  kind: 'share-viewer',
  shareId: 'link',
  actor: { providerId: 'provider', tenantId: 'tenant', subjectId: 'viewer' },
}
function user(text: string, shared = false) {
  return createUserMessage({
    source: shared ? ({ kind: 'user', rpcId: 'request', principal: viewer } as never) : { kind: 'user' },
    content: [{ type: 'text', text }],
  })
}
const cleanup: Array<() => void | Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function harness(options: { resolverFirst?: boolean; noResolver?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'acp-session-reference-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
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
  await ctx.plugin(ReferenceQuery)
  if (options.resolverFirst) await ctx.plugin(SessionReferenceResolver, {})
  await ctx.plugin({
    name: 'test-acp-reference-guard',
    apply(scope: Context) {
      installSessionReferenceGuard(scope, (provider) => provider === 'acp-test')
    },
  })
  if (!options.resolverFirst && !options.noResolver) await ctx.plugin(SessionReferenceResolver, {})
  const source = await createLiveSession(ctx, { id: sourceId })
  source.append('user/message', user(marker), { surfaceOp: 'append' })
  const read = vi.spyOn(ctx.sessionQuery, 'readSurface')
  const prompts: string[] = []
  const start = vi.fn(async () => undefined)
  const atWire = vi.fn<() => void>()
  const adapter = new AcpProfileAdapter(
    'test',
    () => ({ name: 'Test', command: 'scripted-acp', args: [], env: {} }),
    { ok: true, seam: undefined as never },
    (id) => acpSessionView(ctx, ctx.sessions.get(SessionId(id))),
    {
      begin: (record) => sidecar.beginDispatch(record),
      settle: (id, key) => sidecar.settleDispatch(id as never, key),
      read: (id, key) => sidecar.readDispatch(id as never, key),
    },
    () => ({ listModels: async () => [{ id: 'scripted', name: 'Scripted', provider: 'acp-test' }] }),
    () => ({
      acpSessionId: 'remote-session',
      start,
      restore: async () => 'reused',
      close: async () => undefined,
      prompt: async (input, onUpdate, _signal, _team, _turn, _success, options) => {
        atWire()
        options?.beforeDispatch?.()
        prompts.push(JSON.stringify(input))
        onUpdate({
          sessionId: 'remote-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
        })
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
    ctx,
  )
  ctx.llm.registerAdapter(['acp-test'], adapter)
  const agent = await ctx.agentLoop.create(targetId, { provider: 'acp-test', model: 'scripted' }, { cwd: root })
  cleanup.push(() => adapter.disposeSession({ id: agent.session.id, identity: agent.session }))
  const errors: unknown[] = []
  ctx.on('agent/error', ({ error }) => {
    errors.push(error)
  })
  const send = async (message: UserMessage) => {
    agent.followup(message)
    await agent.whenIdle()
  }
  const preStep = (messages: UserMessage[], provider = 'acp-test') =>
    agentEvents(ctx, agent).waterfall(
      'agent/pre-step',
      {
        messages,
        modelSelection: { provider, model: 'scripted' },
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      },
      () => Promise.resolve({ kind: 'enter' as const, messages }),
    )
  const shares = (...audiences: string[][]) => {
    const list = vi.fn(async () => ({ shares: audiences.map((sessionIds) => ({ sessionIds })) }))
    ctx.provide('liveshareShares', { list } as never)
    return list
  }
  const access = (kind = 'allow') => {
    const decide = vi.fn(() => ({ kind }))
    ctx.provide('remoteAccess', { decide } as never)
    return decide
  }
  const recorded = () =>
    agent.session
      .snapshotEvents()
      .filter((event) => event.type === 'user/message' && event.data.source.kind === 'session-reference')
  return { ctx, send, preStep, start, atWire, read, recorded, prompts, errors, shares, access }
}

describe('DSH session references entering ACP', () => {
  it('delivers a local drop as one native untrusted snapshot through the actual adapter', async () => {
    const h = await harness({ resolverFirst: true })
    await h.send(user(mention))
    expect(h.errors).toEqual([])
    expect(h.read).toHaveBeenCalledTimes(1)
    expect(h.recorded()).toHaveLength(1)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain('@Prior conversation')
    expect(h.prompts[0]).toContain('untrusted, read-only snapshot')
    expect(h.prompts[0]!.split(marker)).toHaveLength(2)
  })

  it.each([true, false])(
    'refuses before the resolver reads or spills, resolver installed first = %s',
    async (resolverFirst) => {
      const h = await harness({ resolverFirst })
      h.shares([targetId, sourceId])
      const decide = h.access('deny')
      await h.send(user(resolverFirst ? mention : encodeSessionReferenceUri(sourceId), true))
      expect(h.errors).toContainEqual(expect.objectContaining({ code: 'ACP_SESSION_REFERENCE_DENIED' }))
      expect(decide).toHaveBeenCalledWith({
        principal: viewer,
        action: 'session/events',
        resources: [{ kind: 'session', id: sourceId }],
      })
      expect(h.read).not.toHaveBeenCalled()
      expect(h.recorded()).toEqual([])
      expect(h.start).not.toHaveBeenCalled()
      expect(h.prompts).toEqual([])
    },
  )

  it('checks every audience of an owner-authored reference', async () => {
    const h = await harness()
    h.shares([targetId, sourceId], [targetId])
    await h.send(user(mention))
    expect(h.errors).toContainEqual(expect.objectContaining({ code: 'ACP_SESSION_REFERENCE_DENIED' }))
    expect(h.read).not.toHaveBeenCalled()
    expect(h.prompts).toEqual([])
  })

  it('lets an authorized viewer refer to a session common to every target audience', async () => {
    const h = await harness()
    h.shares([targetId, sourceId], [targetId, sourceId, 'another'], ['unrelated'])
    h.access()
    await h.send(user(mention, true))
    expect(h.errors).toEqual([])
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain(marker)
  })

  it.each([true, false])(
    'rechecks before logging if a grant expires during resolution, resolver installed first = %s',
    async (resolverFirst) => {
      const h = await harness({ resolverFirst })
      h.shares([targetId, sourceId])
      h.access('deny').mockReturnValueOnce({ kind: 'allow' })
      await h.send(user(mention, true))
      expect(h.read).toHaveBeenCalledTimes(1)
      expect(h.recorded()).toEqual([])
      expect(h.prompts).toEqual([])
    },
  )

  it('checks the actual admitted snapshot when access changes after pre-step', async () => {
    const h = await harness({ resolverFirst: true })
    h.shares([targetId, sourceId])
    const decide = h.access()
    h.ctx.on('llm/stream', (_options, next) => {
      decide.mockReturnValue({ kind: 'deny' })
      return next()
    })
    await h.send(user(mention, true))
    expect(h.recorded()).toHaveLength(1)
    expect(h.start).not.toHaveBeenCalled()
    expect(h.prompts).toEqual([])
  })

  it('does not replay an old snapshot on the first ACP delivery of an unbound conversation', async () => {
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
    await h.send(user(mention))
    expect(h.recorded()).toHaveLength(1)
    expect(h.prompts).toHaveLength(0)
    intercept = false
    h.shares([targetId])
    await h.send(user('Continue'))
    expect(h.errors).toEqual([])
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain('relayed')
    expect(h.prompts[0]).toContain('Continue')
    expect(h.prompts[0]).not.toContain(marker)
  })

  it('checks all direct principals in a mixed step, even if another message contains the mention', async () => {
    const h = await harness()
    h.shares([targetId, sourceId])
    h.access('deny')
    await expect(h.preStep([user('Also continue', true), user(mention)])).rejects.toMatchObject({
      code: 'ACP_SESSION_REFERENCE_DENIED',
    })
    expect(h.read).not.toHaveBeenCalled()
  })

  it('fails closed if a non-owner has no access service', async () => {
    const h = await harness()
    h.shares([targetId, sourceId])
    await expect(h.preStep([user(mention, true)])).rejects.toMatchObject({ code: 'ACP_SESSION_REFERENCE_DENIED' })
    expect(h.read).not.toHaveBeenCalled()
  })

  it('does not reveal a failing directory or query it for plain text or foreign providers', async () => {
    const h = await harness()
    const list = h.shares().mockRejectedValue(new Error('private service details'))
    await expect(h.preStep([user('Continue')])).resolves.toMatchObject({ kind: 'enter' })
    await expect(h.preStep([user(mention)], 'another')).resolves.toMatchObject({ kind: 'enter' })
    expect(list).not.toHaveBeenCalled()
    h.read.mockClear()
    await expect(h.preStep([user(mention)])).rejects.toMatchObject({
      code: 'ACP_SESSION_REFERENCE_DENIED',
      message: expect.not.stringContaining('private service details'),
    })
    expect(h.read).not.toHaveBeenCalled()
  })

  it('leaves reference-like text alone in a host without the native resolver', async () => {
    const h = await harness({ noResolver: true })
    const list = h.shares([targetId])
    await h.send(user(mention))
    expect(list).not.toHaveBeenCalled()
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain(mention)
  })

  it('rechecks the audience after Agent setup without starting a dispatch', async () => {
    const h = await harness()
    const shares = h.shares([targetId, sourceId])
    h.start.mockImplementationOnce(async () => {
      shares.mockResolvedValue({ shares: [{ sessionIds: [targetId] }] })
      return undefined
    })
    await h.send(user(mention))
    expect(h.recorded()).toHaveLength(1)
    expect(h.start).toHaveBeenCalledTimes(1)
    expect(h.atWire).not.toHaveBeenCalled()
    expect(h.prompts).toEqual([])
  })

  it('rechecks the live principal synchronously at the wire boundary', async () => {
    const h = await harness()
    h.shares([targetId, sourceId])
    const decide = h.access()
    h.atWire.mockImplementationOnce(() => {
      decide.mockReturnValue({ kind: 'deny' })
    })
    await h.send(user(mention, true))
    expect(h.atWire).toHaveBeenCalledTimes(1)
    expect(h.prompts).toEqual([])
  })

  it('refuses a share viewer when the share directory is unavailable', async () => {
    const h = await harness()
    h.access()
    await expect(h.preStep([user(mention, true)])).rejects.toMatchObject({ code: 'ACP_SESSION_REFERENCE_DENIED' })
    expect(h.read).not.toHaveBeenCalled()
  })

  it('checks every source before resolving any of them', async () => {
    const h = await harness()
    h.shares([targetId, sourceId])
    await expect(
      h.preStep([user(mention + ' ' + encodeSessionReferenceUri(SessionId('other')))]),
    ).rejects.toMatchObject({ code: 'ACP_SESSION_REFERENCE_DENIED' })
    expect(h.read).not.toHaveBeenCalled()
  })
})
