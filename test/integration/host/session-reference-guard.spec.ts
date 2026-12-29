import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LlmRuntime, { createUserMessage, ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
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
import { admitAcpInput, installSessionReferenceGuard } from '../../../src/host/composition/session-reference-guard.ts'
import { installSessionQueryGuard } from '../../../src/host/tools/session-query-guard.ts'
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
const guest = { kind: 'test-guest' }
function user(text: string, principal?: { kind: string }) {
  return createUserMessage({
    source: principal ? ({ kind: 'user', rpcId: 'request', principal } as never) : { kind: 'user' },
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
  const guard = await ctx.plugin({
    name: 'test-acp-reference-guard',
    apply(scope: Context) {
      installSessionReferenceGuard(scope, (provider) => provider === 'acp-test')
      installSessionQueryGuard(scope, (provider) => provider === 'acp-test')
    },
  })
  if (!options.resolverFirst && !options.noResolver) await ctx.plugin(SessionReferenceResolver, {})
  const source = await createLiveSession(ctx, { id: sourceId, meta: { cwd: root } })
  source.append('user/message', user(marker), { surfaceOp: 'append' })
  const read = vi.spyOn(ctx.sessionQuery, 'readSurface')
  const prompts: string[] = []
  const start = vi.fn(async () => undefined)
  const afterDrain = vi.fn<() => void>()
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
        afterDrain()
        if (options?.recheckAccess) await options.recheckAccess(_signal ?? new AbortController().signal)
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
  const { agent } = await ctx.agents.create({
    sessionId: targetId,
    agentOptions: { provider: 'acp-test', model: 'scripted' },
    meta: { cwd: root },
  })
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
  return {
    ctx,
    guard,
    agent,
    source,
    send,
    preStep,
    start,
    afterDrain,
    atWire,
    read,
    recorded,
    prompts,
    errors,
    shares,
    access,
    sidecar,
  }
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
      await h.send(user(resolverFirst ? mention : encodeSessionReferenceUri(sourceId), guest))
      expect(h.errors).toContainEqual(expect.objectContaining({ code: 'ACP_SESSION_REFERENCE_DENIED' }))
      expect(decide).toHaveBeenCalledWith({
        principal: guest,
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
    await h.send(user('Continue privately'))
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).not.toContain(marker)
  })

  it('lets another authorized non-owner refer to a session common to every target audience', async () => {
    const h = await harness()
    h.shares([targetId, sourceId], [targetId, sourceId, 'another'], ['unrelated'])
    h.access()
    await h.send(user(mention, guest))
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
      await h.send(user(mention, guest))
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
    await h.send(user(mention, guest))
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
    await expect(h.preStep([user('Also continue', guest), user(mention)])).resolves.toMatchObject({ kind: 'reject' })
    expect(h.errors[0]).toMatchObject({
      code: 'ACP_SESSION_REFERENCE_DENIED',
    })
    expect(h.read).not.toHaveBeenCalled()
  })

  it('fails closed if a non-owner has no access service', async () => {
    const h = await harness()
    h.shares([targetId, sourceId])
    await expect(h.preStep([user(mention, guest)])).resolves.toMatchObject({ kind: 'reject' })
    expect(h.errors[0]).toMatchObject({ code: 'ACP_SESSION_REFERENCE_DENIED' })
    expect(h.read).not.toHaveBeenCalled()
  })

  it('does not reveal a failing directory or query it for plain text or foreign providers', async () => {
    const h = await harness()
    const list = h.shares().mockRejectedValue(new Error('private service details'))
    await expect(h.preStep([user('Continue')])).resolves.toMatchObject({ kind: 'enter' })
    await expect(h.preStep([user(mention)], 'another')).resolves.toMatchObject({ kind: 'enter' })
    expect(list).not.toHaveBeenCalled()
    h.read.mockClear()
    await expect(h.preStep([user(mention)])).resolves.toMatchObject({ kind: 'reject' })
    expect(h.errors[0]).toMatchObject({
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

  it('rechecks a changed audience on the same directory after local work and clears the exact unsent guard', async () => {
    const h = await harness()
    const list = h.shares([targetId, sourceId])
    h.afterDrain.mockImplementationOnce(() => {
      list.mockResolvedValue({ shares: [{ sessionIds: [targetId] }] })
    })
    await h.send(user(mention))
    expect(h.afterDrain).toHaveBeenCalledOnce()
    expect(h.atWire).not.toHaveBeenCalled()
    expect(h.prompts).toEqual([])
    expect(h.errors).toContainEqual(expect.objectContaining({ code: 'ACP_PROMPT_NOT_DISPATCHED' }))
    expect(await h.sidecar.hasUncertainDispatch(targetId)).toBe(false)
    list.mockResolvedValue({ shares: [{ sessionIds: [targetId, sourceId] }] })
    await h.send(user(mention))
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain(marker)
  })

  it('rechecks the live principal synchronously at the wire boundary', async () => {
    const h = await harness()
    h.shares([targetId, sourceId])
    const decide = h.access()
    h.atWire.mockImplementationOnce(() => {
      decide.mockReturnValue({ kind: 'deny' })
    })
    await h.send(user(mention, guest))
    expect(h.atWire).toHaveBeenCalledTimes(1)
    expect(h.prompts).toEqual([])
  })

  it('rejects a directory replacement between the last audience read and ACP dispatch', async () => {
    const h = await harness()
    const unregister = h.ctx.provide('liveshareShares', {
      list: async () => ({ shares: [{ sessionIds: [targetId, sourceId] }] }),
    } as never)
    h.atWire.mockImplementationOnce(() => {
      void unregister()
      h.shares([targetId])
    })
    await h.send(user(mention))
    expect(h.atWire).toHaveBeenCalledOnce()
    expect(h.prompts).toEqual([])
  })

  it('refuses a share viewer when the share directory is unavailable', async () => {
    const h = await harness()
    h.access()
    await expect(h.preStep([user(mention, viewer)])).resolves.toMatchObject({ kind: 'reject' })
    expect(h.errors[0]).toMatchObject({ code: 'ACP_LIVESHARE_VIEWER_UNSUPPORTED' })
    expect(h.read).not.toHaveBeenCalled()
  })

  it('checks every source before resolving any of them', async () => {
    const h = await harness()
    h.shares([targetId, sourceId])
    await expect(
      h.preStep([user(mention + ' ' + encodeSessionReferenceUri(SessionId('other')))]),
    ).resolves.toMatchObject({ kind: 'reject' })
    expect(h.errors[0]).toMatchObject({ code: 'ACP_SESSION_REFERENCE_DENIED' })
    expect(h.read).not.toHaveBeenCalled()
  })
})

describe('LiveShare input on an ACP route', () => {
  it.each([true, false])(
    'stops the viewer before any source is read or dispatched, resolver first = %s',
    async (resolverFirst) => {
      const h = await harness({ resolverFirst })
      h.shares([targetId, sourceId])
      h.access()
      await h.send(user(mention, viewer))
      expect(h.errors).toContainEqual(expect.objectContaining({ code: 'ACP_LIVESHARE_VIEWER_UNSUPPORTED' }))
      expect(h.read).not.toHaveBeenCalled()
      expect(h.recorded()).toEqual([])
      expect(h.start).not.toHaveBeenCalled()
      expect(h.prompts).toEqual([])
    },
  )

  it('filters viewer input even without the resolver, leaving local, IM and non-ACP turns alone', async () => {
    const h = await harness({ noResolver: true })
    const owner = user('share-viewer', { kind: 'owner' })
    const im = { ...user('Continue'), source: { kind: 'im', form: 'relay' } } as unknown as UserMessage
    const remote = user('Run a tool', viewer)
    await expect(h.preStep([owner, remote])).resolves.toMatchObject({ kind: 'enter', messages: [owner] })
    expect(h.errors[0]).toMatchObject({ code: 'ACP_LIVESHARE_VIEWER_UNSUPPORTED' })
    await expect(h.preStep([remote], 'native')).resolves.toMatchObject({ kind: 'enter' })
    await expect(h.preStep([im])).resolves.toMatchObject({ kind: 'enter' })
    await h.send(remote)
    expect(h.start).not.toHaveBeenCalled()
    await h.send(owner)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).not.toContain('Run a tool')
  })

  it.each([true, false])(
    'preserves the owner in a mixed inbox claim, viewer in next-step = %s',
    async (viewerFirst) => {
      const h = await harness({ resolverFirst: viewerFirst })
      h.shares([targetId])
      h.access()
      const owner = user('OWNER_REQUEST', { kind: 'owner' })
      const remote = user('VIEWER_REQUEST ' + mention, viewer)
      const staleRecall = createUserMessage({
        source: {
          kind: 'session-reference',
          form: 'recall',
          version: 1,
          references: [{ sessionId: sourceId }],
        } as never,
        content: [{ type: 'text', text: marker }],
      })
      // The real loop claims all next-step messages and one next-turn prompt.
      h.agent.inject(viewerFirst ? remote : owner)
      h.agent.inject(staleRecall)
      await h.send(viewerFirst ? owner : remote)
      expect(h.errors).toMatchObject([{ code: 'ACP_LIVESHARE_VIEWER_UNSUPPORTED' }])
      expect(h.read).not.toHaveBeenCalled()
      expect(h.recorded()).toEqual([])
      expect(h.prompts).toHaveLength(1)
      expect(h.prompts[0]!.split('OWNER_REQUEST')).toHaveLength(2)
      expect(h.prompts[0]).not.toContain('VIEWER_REQUEST')
      expect(h.prompts[0]).not.toContain(marker)
      const direct = h.agent.session
        .snapshotEvents()
        .flatMap((event) => (event.type === 'user/message' && event.data.source.kind === 'user' ? [event.data.id] : []))
      expect(direct).toEqual([owner.id])
      expect(h.agent.inbox.nextStep).toEqual([])
      expect(h.agent.inbox.nextTurn).toEqual([])
    },
  )

  it.each(['wake', 'running'])('keeps queued owner turns moving past viewer input at %s', async (boundary) => {
    const h = await harness()
    const notices: string[] = []
    h.ctx.on('api-session/error', (_id, message) => {
      notices.push(message)
    })
    const owner = user('OWNER_REQUEST')
    const enqueue = () => {
      h.agent.inbox.append('next-turn', user('VIEWER_REQUEST', viewer))
      h.agent.inbox.append('next-turn', user(mention, viewer))
    }
    if (boundary === 'wake') {
      enqueue()
      await h.send(owner)
    } else {
      h.afterDrain.mockImplementationOnce(() => {
        enqueue()
        h.agent.followup(owner)
      })
      await h.send(user('FIRST_REQUEST'))
    }
    expect(notices).toEqual([expect.stringContaining('ACP_LIVESHARE_VIEWER_UNSUPPORTED')])
    expect(h.read).not.toHaveBeenCalled()
    expect(h.prompts).toHaveLength(boundary === 'wake' ? 1 : 2)
    expect(h.prompts.at(-1)!.split('OWNER_REQUEST')).toHaveLength(2)
    expect(h.prompts.join('')).not.toContain('VIEWER_REQUEST')
    expect(h.agent.inbox.nextTurn).toEqual([])
    const sent = h.agent.session
      .snapshotEvents()
      .filter((event) => event.type === 'user/message' && event.data.id === owner.id)
    expect(sent).toHaveLength(1)
  })

  it('rejects viewer steering without interrupting an active owner prompt', async () => {
    const h = await harness({ noResolver: true })
    const notices: string[] = []
    h.ctx.on('api-session/error', (_id, message) => {
      notices.push(message)
    })
    h.afterDrain.mockImplementationOnce(() => h.agent.steer(user('VIEWER_REQUEST', viewer)))
    await h.send(user('OWNER_REQUEST'))
    expect(notices).toEqual([expect.stringContaining('ACP_LIVESHARE_VIEWER_UNSUPPORTED')])
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain('OWNER_REQUEST')
    expect(h.prompts[0]).not.toContain('VIEWER_REQUEST')
    expect(h.agent.inbox.nextStep).toEqual([])
    expect(h.errors).toEqual([])
  })

  it('resolves only the original owner mention and checks its audience in a mixed claim', async () => {
    const h = await harness()
    h.shares([targetId, sourceId])
    const remote = user('VIEWER_PRIVATE ' + encodeSessionReferenceUri(SessionId('unshared')), viewer)
    const owner = user(mention)
    h.agent.inject(remote)
    await h.send(owner)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]!.split(marker)).toHaveLength(2)
    expect(h.prompts[0]).not.toContain('VIEWER_PRIVATE')
    expect(h.read).toHaveBeenCalledOnce()
    expect(h.recorded()).toHaveLength(1)
  })

  it('still rejects an unshared owner reference after removing viewer input', async () => {
    const h = await harness()
    h.shares([targetId])
    h.agent.inject(user('VIEWER_PRIVATE', viewer))
    await h.send(user(mention))
    expect(h.errors).toContainEqual(expect.objectContaining({ code: 'ACP_SESSION_REFERENCE_DENIED' }))
    expect(h.read).not.toHaveBeenCalled()
    expect(h.prompts).toEqual([])
  })

  it('blocks the same principal at prompt and steering admission on a fork or retry without pre-step', () => {
    const remote = user('Private payload', viewer)
    for (const destination of [targetId, 'child-of-share']) {
      expect(() => admitAcpInput(undefined, destination, [user('local'), remote])).toThrow(
        expect.objectContaining({
          code: 'ACP_LIVESHARE_VIEWER_UNSUPPORTED',
          message: expect.not.stringContaining('Private payload'),
        }),
      )
    }
  })
})

// Use the actual optional RC.2 search tools through DSH's registry. Only the
// owner directory is a fixture, so the suite never opens a share or a relay.
async function queryHarness({ noResolver = true } = {}) {
  const h = await harness({ noResolver })
  const fromDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
  const plugin = await import(pathToFileURL(fromDsh.resolve('@deepseek-ai/dsh-tool-session-query')).href)
  await h.ctx.plugin(plugin, {})
  const { seq } = h.source.snapshotEvents().find((event) => event.type === 'user/message')!
  const readEvent = vi.spyOn(h.ctx.sessionQuery, 'readEvent')
  const query = async (name: string, args: object, agent = h.agent) => {
    const result = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('query'), name, arguments: JSON.stringify(args) }],
      agent,
      signal: new AbortController().signal,
    })
    return result.results[0]!.result
  }
  return { ...h, query, readEvent, seq }
}

describe('DSH session query results in shared ACP conversations', () => {
  const refused = { isError: true, error: { info: { code: 'ACP_SESSION_QUERY_DENIED' } } }
  it.each([
    { reason: 'only expired', other: undefined, readable: true },
    {
      reason: 'another active link excludes the source',
      other: { sessionIds: [targetId], expiresAt: '2999-01-01T00:00:00Z' },
      readable: false,
    },
    { reason: 'a malformed deadline', other: { sessionIds: [targetId], expiresAt: 'unknown' }, readable: false },
    { reason: 'another active link includes both', other: { sessionIds: [targetId, sourceId] }, readable: true },
  ])('applies RC.2 expiry to owner queries and references with $reason', async ({ other, readable }) => {
    const h = await queryHarness({ noResolver: false })
    const expired = { sessionIds: [targetId], expiresAt: '2000-01-01T00:00:00Z' }
    h.shares().mockResolvedValue({ shares: other ? [expired, other] : [expired] })
    const lineage = await h.query('session_trace', {})
    const bounded = await h.query('session_event_read', { session_id: sourceId, seq: h.seq })
    await h.send(user(mention))
    if (other) expect(lineage).toMatchObject(refused)
    else expect(lineage.isError).toBe(false)
    if (readable) {
      expect(bounded.isError).toBe(false)
      expect(JSON.stringify(bounded)).toContain(marker)
      expect(h.prompts[0]).toContain(marker)
    } else {
      expect(bounded).toMatchObject(refused)
      expect(h.readEvent).not.toHaveBeenCalled()
      expect(h.read).not.toHaveBeenCalled()
      expect(h.prompts).toEqual([])
      expect(h.errors).toContainEqual(expect.objectContaining({ code: 'ACP_SESSION_REFERENCE_DENIED' }))
    }
  })

  it('denies workspace and lineage expansion but allows bounded reads common to all audiences', async () => {
    const h = await queryHarness()
    h.shares([targetId, sourceId], [targetId, sourceId, 'another'], ['unrelated'])
    expect(await h.query('session_search', { query: 'needle', session_ids: [sourceId] })).toMatchObject(refused)
    expect(await h.query('session_trace', { session_id: sourceId })).toMatchObject(refused)
    const result = await h.query('session_event_read', { session_id: sourceId, seq: h.seq })
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result)).toContain(marker)
    expect(h.readEvent).toHaveBeenCalledTimes(1)
  })

  it('checks every share before a cross-session query and sanitizes directory errors', async () => {
    const h = await queryHarness()
    const list = h.shares([targetId, sourceId], [targetId])
    for (const name of ['session_event_read', 'session_event_trace', 'session_event_search']) {
      expect(
        await h.query(name, {
          session_id: sourceId,
          ...(name === 'session_event_search' ? { query: 'needle' } : { seq: h.seq }),
        }),
      ).toMatchObject(refused)
    }
    list.mockRejectedValue(new Error('PRIVATE_DIRECTORY'))
    const failure = await h.query('session_event_read', { session_id: sourceId, seq: h.seq })
    expect(failure).toMatchObject(refused)
    expect(JSON.stringify(failure)).not.toContain('PRIVATE_DIRECTORY')
    expect(JSON.stringify(failure)).not.toContain(sourceId)
    expect(h.readEvent).not.toHaveBeenCalled()
  })

  it('discards an already-read result when the destination is shared with a new audience during the read', async () => {
    const h = await queryHarness()
    const list = h.shares([targetId, sourceId])
    const change = h.ctx.on('tools/execute', async (_exec, next) => {
      const outcome = await next()
      expect(JSON.stringify(outcome)).toContain(marker)
      list.mockResolvedValue({ shares: [{ sessionIds: [targetId] }] })
      return outcome
    })
    const result = await h.query('session_event_read', { session_id: sourceId, seq: h.seq })
    change()
    expect(result).toMatchObject(refused)
    expect(JSON.stringify(result)).not.toContain(marker)
    expect(h.readEvent).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('discards a query from the previous guard execution while admitting new reads after restart', async () => {
    const h = await queryHarness()
    h.shares([targetId, sourceId])
    const args = { session_id: sourceId, seq: h.seq }
    const remove = h.ctx.on('tools/execute', async (_exec, next) => {
      const outcome = await next()
      expect(JSON.stringify(outcome)).toContain(marker)
      await h.guard.restart()
      return outcome
    })
    const late = await h.query('session_event_read', args)
    remove()
    expect(late).toMatchObject(refused)
    expect(JSON.stringify(late)).toContain('stopped or restarted')
    expect(JSON.stringify(late)).not.toContain(marker)
    expect(JSON.stringify(await h.query('session_event_read', args))).toContain(marker)
    expect(h.readEvent).toHaveBeenCalledTimes(2)
  })

  it('recognizes distinct Cordis proxies for the same installed directory', async () => {
    const h = await queryHarness()
    class Directory extends Service {
      constructor(ctx: Context) {
        super(ctx, 'liveshareShares')
      }
      async list() {
        return { shares: [{ sessionIds: [targetId, sourceId] }] }
      }
    }
    await h.ctx.plugin(Directory)
    expect(h.ctx.get('liveshareShares')).not.toBe(h.ctx.get('liveshareShares'))
    const result = await h.query('session_event_read', { session_id: sourceId, seq: h.seq })
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result)).toContain(marker)
  })

  it.each([1, 2])('rejects stale grants if the directory is replaced during list call %i', async (changeAt) => {
    const h = await queryHarness()
    let calls = 0
    const list = async () => {
      if (++calls === changeAt) {
        await unregister()
        h.shares([targetId])
      }
      return { shares: [{ sessionIds: [targetId, sourceId] }] }
    }
    const unregister = h.ctx.provide('liveshareShares', { list } as never)
    const result = await h.query('session_event_read', { session_id: sourceId, seq: h.seq })
    expect(result).toMatchObject(refused)
    expect(JSON.stringify(result)).not.toContain(marker)
    expect(h.readEvent).toHaveBeenCalledTimes(changeAt - 1)
  })

  it('leaves the current session, unshared conversations and foreign providers to DSH and cleans up on unload', async () => {
    const h = await queryHarness()
    const args = { session_id: sourceId, seq: h.seq }
    expect((await h.query('session_event_read', args)).isError).toBe(false)
    const list = h.shares([targetId])
    const self = await h.query('session_event_read', { seq: 0 })
    expect(self).not.toMatchObject(refused)
    expect(list).not.toHaveBeenCalled()
    const { agent: native } = await h.ctx.agents.create({
      sessionId: SessionId('native'),
      agentOptions: { provider: 'native', model: 'other' },
      meta: { cwd: h.agent.session.header.cwd! },
    })
    list.mockResolvedValue({ shares: [{ sessionIds: [targetId, native.id] }] })
    expect((await h.query('session_event_read', args, native)).isError).toBe(false)
    expect(list).not.toHaveBeenCalled()
    expect(await h.query('session_event_read', args)).toMatchObject(refused)
    await h.guard.dispose()
    expect((await h.query('session_event_read', args)).isError).toBe(false)
  })
})
