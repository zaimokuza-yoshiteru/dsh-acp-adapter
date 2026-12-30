import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { transferWorkspaces, type TransferWorkspace } from '../../support/transfer-workspaces.ts'
import { boundSession, detachedSession } from '../../support/session.ts'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import {
  buildSessionHeader,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { createAssistantMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { transferPlacement } from '../../../src/host/handoff/destination.ts'
import { AcpSessionFacts } from '../../../src/host/composition/session-facts.ts'
import { handoffHistoryPage } from '../../../src/host/tools/handoff-history-page.ts'
import { installHandoffHistory } from '../../../src/host/tools/handoff-history.ts'

const store = new Context()
beforeAll(async () => {
  await store.plugin(MemorySessionDataService)
  await store.plugin(SessionProjectionRegistry)
  await store.plugin(LocalFileSystem, { cwd: process.cwd() })
  await store.plugin(WorkingDirectory, { defaultDirectory: process.cwd() })
  await store.plugin(AcpSessionFacts)
})
afterAll(async () => {
  await store.fiber.dispose()
})

function transcript(text = 'A') {
  const id = SessionId('source')
  const session = boundSession(store, id, undefined, buildSessionHeader(id, { cwd: '/project' }))
  const add = (turn: number, user: string, answer: string, cancelled = false) => {
    session.append('turn/start', { turn })
    session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'private injected data' }],
        source: { kind: 'acp-handoff', operationId: 'previous', part: 'delivery', launchIdentity: null },
      }),
      { surfaceOp: 'append' },
    )
    const message = createAssistantMessage({
      source: { provider: 'example', model: 'small' },
      content: [
        { type: 'reasoning', text: 'private reasoning' },
        { type: 'text', text: answer },
      ],
    })
    session.append(
      'assistant/message',
      { turn, step: 1, message, stream: [], ...(cancelled && { interrupted: true }) },
      { surfaceOp: 'append' },
    )
    return session.append('turn/end', { turn, reason: cancelled ? { kind: 'interrupted' } : { kind: 'completed' } }).seq
  }
  add(1, text, 'B')
  const cut = add(2, 'failed turn', 'partial', true)
  add(3, 'C', 'post-handoff')
  return { session, cut, add }
}

describe('history handed to an independent session', () => {
  it('includes only completed direct conversation at the chosen cut', async () => {
    const { session, cut } = transcript()
    const events = await session.readEvents()
    expect(handoffHistoryPage(events, cut)).toEqual({
      messages: [
        { role: 'user', text: 'A' },
        { role: 'assistant', text: 'B' },
      ],
      nextCursor: null,
    })
  })

  it('replays DSH image offload at the grant cut and returns only the accompanying text', async () => {
    const fromDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
    const { imageOffloadProjection } = await import(
      pathToFileURL(fromDsh.resolve('@deepseek-ai/dsh-compaction-image-offload/projection')).href
    )
    const session = detachedSession(SessionId('image-history'))
    session.append('turn/start', { turn: 1 })
    const attachment = {
      attachmentId: AttachmentId('private-image'),
      mediaType: 'image/png' as const,
      bytes: 3,
      width: 1,
      height: 1,
    }
    const message = createUserMessage({
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'visible caption' },
        { type: 'image', attachment },
      ],
    })
    const { seq } = session.append('user/message', message, { surfaceOp: 'append' })
    const offload = {
      type: imageOffloadProjection.type,
      time: 0,
      seq: SessionSeq(2),
      data: { targets: [{ seq, imageIndexes: [0] }] },
    } as SessionEvent
    const end = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const events = [...(await session.readEvents()).slice(0, 2), offload, { ...end, seq: SessionSeq(3) }]
    expect(() => handoffHistoryPage(events, 3)).toThrow('unavailable')
    expect(handoffHistoryPage(events, 3, {}, [imageOffloadProjection]).messages).toEqual([
      { role: 'user', text: 'visible caption' },
    ])
  })

  it('requires a matching completed turn before exposing a user message or reply', async () => {
    const { session, cut } = transcript()
    const events = await session.readEvents()
    const mismatch = events.map((event) =>
      event.type === 'assistant/message' ? { ...event, data: { ...event.data, turn: 99 } } : event,
    )
    expect(handoffHistoryPage(mismatch, cut).messages).toEqual([{ role: 'user', text: 'A' }])
    const unfinished = events.map((event) =>
      event.type === 'turn/end' ? { ...event, data: { ...event.data, turn: 99 } } : event,
    )
    expect(handoffHistoryPage(unfinished, cut).messages).toEqual([])
  })

  it('paginates long messages without losing a character or crossing the source cut', async () => {
    const text = 'a'.repeat(7999) + '💬' + 'z'.repeat(5000)
    const { session, cut } = transcript(text)
    const events = await session.readEvents()
    const first = handoffHistoryPage(events, cut)
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(8192)
    const last = handoffHistoryPage(events, cut, { cursor: first.nextCursor! })
    expect(last.nextCursor).toBeNull()
    expect(first.messages[0]!.text + last.messages[0]!.text).toBe(text)
    expect(() => handoffHistoryPage(events, cut, { cursor: 'some-other-session' })).toThrow()
    expect(() => handoffHistoryPage(events, events.length + 1)).toThrow()
  })

  it('bounds serialized UTF-8 including JSON escapes and resumes old UTF-16 cursors', async () => {
    const body = '中💬"\\\n\u0000'.repeat(2500)
    const { session, cut } = transcript(body)
    const events = await session.readEvents()
    let page = handoffHistoryPage(events, cut, { cursor: '0:3' })
    const parts: string[] = []
    for (;;) {
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192)
      const chunks = page.messages.filter((m) => m.role === 'user').map((m) => m.text)
      expect(chunks.every((text) => text.isWellFormed())).toBe(true)
      parts.push(...chunks)
      if (page.nextCursor === null) break
      page = handoffHistoryPage(events, cut, { cursor: page.nextCursor })
    }
    expect(parts.join('')).toBe(body.slice(3))
    expect(() => handoffHistoryPage(events, cut, { cursor: '0:2' })).toThrow('nextCursor')
  })

  it('returns a short literal excerpt from deep inside each matching visible message', async () => {
    const before = '前'.repeat(10_000) + '💬'
    const user = before + 'docs/[API].md' + '后'.repeat(200)
    const { session, cut } = transcript(user)
    const events = await session.readEvents()
    const result = handoffHistoryPage(events, cut, { query: '[api].MD', role: 'user' })
    expect(result.nextCursor).toBeNull()
    expect(result.messages).toHaveLength(1)
    const excerpt = result.messages[0]!.text
    expect(excerpt).toMatch(/^….+💬docs\/\[API\]\.md.+…$/u)
    expect(excerpt.length).toBeLessThan(250)
    for (const query of ['private', 'post-handoff', 'failed turn', 'partial', 'docsX']) {
      expect(handoffHistoryPage(events, cut, { query })).toEqual({ messages: [], nextCursor: null })
    }
    expect(handoffHistoryPage(events, cut, { query: '[api].md', role: 'assistant' }).messages).toEqual([])
  })

  it('searches the visible replacement at the handoff cut', async () => {
    const session = detachedSession(SessionId('replacement'))
    session.append('turn/start', { turn: 1 })
    const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const original = session.append('user/message', user('original note'), { surfaceOp: 'append' }).seq
    session.append('user/message', user('edited note'), {
      surfaceOp: { op: 'replace', startSeq: original, endSeq: original },
      sourceEventSeqs: [original],
    })
    const cut = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }).seq
    const events = await session.readEvents()
    expect(handoffHistoryPage(events, cut, { query: 'note' }).messages).toEqual([{ role: 'user', text: 'edited note' }])
  })

  it('caps short-message counts and carries the filters when only the returned cursor is supplied', async () => {
    const { session, add } = transcript()
    const expected: string[] = []
    let through = 0
    for (let turn = 4; turn <= 273; turn++) {
      const question = `x${turn.toString(36)}`
      expected.push(question)
      through = add(turn, question, 'x')
    }
    const events = await session.readEvents()
    const first = handoffHistoryPage(events, through, { query: 'X', role: 'user' })
    expect(first.messages).toHaveLength(256)
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(8192)
    const second = handoffHistoryPage(events, through, { cursor: first.nextCursor! })
    expect(second.nextCursor).toBeNull()
    expect([...first.messages, ...second.messages].map((message) => message.text)).toEqual(expected)
    expect(() => handoffHistoryPage(events, through, { cursor: first.nextCursor!, role: 'assistant' })).toThrow(
      'nextCursor',
    )
    expect(() => handoffHistoryPage(events, through, { cursor: first.nextCursor!, query: 'another' })).toThrow(
      'nextCursor',
    )
    expect(() => handoffHistoryPage(events, through, { query: ' '.repeat(10) })).toThrow('nonblank')
    expect(() => handoffHistoryPage(events, through, { query: 'a'.repeat(257) })).toThrow('256')
  })

  function historyFixture(
    restored?: 'authorized' | 'other-provider' | 'blank',
    shared = true,
    text = 'A',
    current = () => true,
  ) {
    const { session, cut } = transcript(text)
    const source = SessionId('source'),
      dest = SessionId('destination')
    const row: TransferWorkspace = { id: 'workspace', directories: ['/project'], sessionIds: [source, dest] }
    const workspaces = [row]
    const grant: {
      sourceSessionId: string
      throughSeq: number
      workspaceId?: string
      environmentKey?: string
      sourceCwd: string
      sourceExecutionCwd?: string
      destinationWorktree?: string
    } = {
      sourceSessionId: source,
      throughSeq: cut,
      workspaceId: row.id,
      sourceCwd: row.directories[0],
    }
    const historyFor = vi.fn(async (_id: string): Promise<typeof grant | undefined> =>
      restored === 'blank' ? undefined : grant,
    )
    let provider = restored === 'other-provider' ? 'other' : 'original'
    const duringRead = vi.fn()
    const data = session.readonlyView()
    const states = vi.fn(data.getStates.bind(data))
    const destination = detachedSession(dest, undefined, { ...session.header, id: dest, cwd: row.directories[0] })
    destination.append('turn/start', { turn: 1 })
    const onDestinationRead = vi.fn()
    const turnBoundaryOf = vi.fn(() => ({ openTurnStartSeq: SessionSeq(0) as number | null }))
    const observeSession = vi.fn(async (id: string) => {
      if (id === dest)
        return {
          header: destination.header,
          cursor: destination.seq - 1,
          data: {
            readEvents: async (from: number, to: number) => {
              onDestinationRead(from, to)
              return destination.readEvents(SessionLogOffset(from), SessionLogOffset(to))
            },
          },
          [Symbol.dispose]() {},
        }
      return {
        header: session.header,
        cursor: Number(session.seq) - 1,
        data: {
          header: session.header,
          getStates: states,
          get seq() {
            return session.seq
          },
          readEvents: async (from: number, to: number) => {
            duringRead(from, to)
            return session.readEvents(SessionLogOffset(from), SessionLogOffset(to))
          },
        },
        [Symbol.dispose]() {},
      }
    })
    const include = vi.fn()
    const audiences: { sessionIds: string[] }[] = []
    const archived: SessionId[] = []
    const decide = vi.fn(() => ({ kind: 'allow' }))
    const directories = new Map<string, string>()
    const services = {
      acpHandoffs: {
        historyFor: (id: string) => (provider === 'original' ? historyFor(id) : undefined),
        historyCandidateFor: async (id: string) => {
          const candidate = await historyFor(id)
          return candidate && { grant: candidate, isCurrent: () => provider === 'original' }
        },
      },
      workspaceRegistry: transferWorkspaces(workspaces, archived),
      workingDirectory: { get: (session: { id: string }) => directories.get(session.id) },
      remoteAccess: { decide },
      liveshareShares: shared ? { list: async () => ({ shares: audiences }) } : undefined,
    }
    const on = vi.fn()
    const exec = {
      agent: {
        status: 'idle',
        id: dest,
        session: destination,
        inbox: { nextTurn: [], nextStep: [] },
      },
      signal: new AbortController().signal,
    }
    const liveAgent = vi.fn((): unknown => exec.agent)
    const scope = {
      fiber: { isDisposed: false, signal: new AbortController().signal },
      on,
      logger: { warn: vi.fn() },
      tools: { include },
      agents: { list: () => (restored ? [exec.agent] : []), get: liveAgent, turnBoundaryOf },
      acpHandoffs: services.acpHandoffs,
      sessionQuery: { observeSession },
      get: (key: keyof typeof services) => services[key],
    }
    let mounted: Promise<void>
    installHandoffHistory(
      {
        inject: (_names: string[], mount: (ctx: unknown) => Promise<void>) => (mounted = mount(scope)),
      } as unknown as Context,
      current,
    )
    const [registry] = include.mock.calls[0]!
    const tool = registry.get('read_handoff_history')
    const offered = async () => {
      await on.mock.calls.find(([name]) => name === 'dsh-acp/handoff-delivered')![1](exec.agent, exec.signal)
      return registry.get(tool.name, exec.agent) === tool
    }
    const guestSteers = () =>
      on.mock.calls[0]![1]({
        agent: exec.agent,
        turn: 1,
        message: { source: { kind: 'user', principal: { kind: 'share-viewer', shareId: 'link' } } },
      })
    return {
      tool,
      offered,
      mounted: mounted!,
      visible: () => registry.get(tool.name, exec.agent) === tool,
      capture: () => ToolStep.capture(registry, exec.agent as unknown as Agent).declares(tool),
      selectModel: (next = provider) => {
        provider = next
        return on.mock.calls.find(([name]) => name === 'session/event')![1](exec.agent.session, {
          type: 'model/selection',
        })
      },
      preStep: () => on.mock.calls.find(([name]) => name === 'agent/pre-step')![1](exec, vi.fn()),
      source,
      dest,
      row,
      placement: () => transferPlacement(scope as unknown as Context, source, grant.sourceCwd),
      workspaces,
      grant,
      historyFor,
      exec,
      audiences,
      archived,
      decide,
      duringRead,
      states,
      onDestinationRead,
      turnBoundaryOf,
      destination,
      guestSteers,
      liveAgent,
      services,
      directories,
      session,
    }
  }

  it('reads history between parallel-safe native calls in the same logged batch', async () => {
    const f = historyFixture()
    const ctx = new Context()
    try {
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      ctx.tools.setRoot(new NativeToolRegistry())
      ctx.tools.register(f.tool)
      ctx.tools.register(
        defineTool({
          name: 'probe',
          description: 'Read a marker.',
          parameters: {},
          output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
          isConcurrencySafe: () => true,
          execute: async () => 'ok',
        }),
      )
      const agent = f.exec.agent as unknown as Agent
      const { results } = await ctx.tools.execute({
        agent,
        signal: f.exec.signal,
        toolStep: ToolStep.capture(ctx.tools, agent),
        log: { turn: 1, step: 1 },
        calls: ['probe', 'read_handoff_history', 'probe'].map((name, index) => ({
          type: 'tool-call',
          id: ToolCallId(String(index)),
          name,
          arguments: '{}',
        })),
      })
      expect(results.map(({ result }) => result.value)).toEqual([
        'ok',
        JSON.stringify({
          messages: [
            { role: 'user', text: 'A' },
            { role: 'assistant', text: 'B' },
          ],
          nextCursor: null,
        }),
        'ok',
      ])
      expect((await f.destination.readEvents()).map((event) => event.type)).toEqual([
        'turn/start',
        'tool/call',
        'tool/result',
        'tool/call',
        'tool/result',
        'tool/call',
        'tool/result',
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reads just the open destination turn and checks its actors on every page', async () => {
    const f = historyFixture()
    for (let turn = 1; turn <= 100; turn++) {
      f.destination.append('turn/end', { turn, reason: { kind: 'completed' } })
      f.destination.append('turn/start', { turn: turn + 1 })
    }
    f.turnBoundaryOf.mockReturnValue({ openTurnStartSeq: 200 })
    await expect(f.tool.execute({}, f.exec)).resolves.toContain('messages')
    expect(f.onDestinationRead).toHaveBeenCalledExactlyOnceWith(200, 201)
    expect(f.turnBoundaryOf).toHaveBeenCalledWith(f.destination)
    f.duringRead.mockClear()
    f.decide.mockReturnValue({ kind: 'deny' })
    f.destination.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user', principal: { kind: 'share-viewer', shareId: 'link' } },
        content: [{ type: 'text', text: 'guest' }],
      }),
      { surfaceOp: 'append' },
    )
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    expect(f.onDestinationRead).toHaveBeenLastCalledWith(200, 202)
    expect(f.duringRead).not.toHaveBeenCalled()
  })

  it('withholds history on a missing or inconsistent open turn projection', async () => {
    const f = historyFixture()
    f.destination.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    for (const openTurnStartSeq of [null, 0, 1]) {
      f.turnBoundaryOf.mockReturnValue({ openTurnStartSeq })
      await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    }
    expect(f.duringRead).not.toHaveBeenCalled()
  })

  it('binds the call to the original turn even while the initial grant is loading', async () => {
    const f = historyFixture()
    f.historyFor.mockImplementationOnce(async () => {
      f.destination.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      f.destination.append('turn/start', { turn: 2 })
      return f.grant
    })
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    expect(f.duringRead).not.toHaveBeenCalled()
  })

  it('withholds the source when the destination turn changes during its authority read', async () => {
    const f = historyFixture()
    f.onDestinationRead.mockImplementationOnce(() =>
      f.destination.append('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    )
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    expect(f.onDestinationRead).toHaveBeenCalledExactlyOnceWith(0, 1)
    expect(f.duringRead).not.toHaveBeenCalled()
  })

  it('does not deliver a page into another turn while a source read is in flight', async () => {
    const f = historyFixture()
    f.duringRead.mockImplementationOnce(() => {
      f.destination.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      f.destination.append('turn/start', { turn: 2 })
    })
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    expect(f.onDestinationRead).toHaveBeenCalledExactlyOnceWith(0, 1)
  })

  it('withholds a bounded page when the observed source moves before the read completes', async () => {
    const f = historyFixture()
    expect(f.grant.throughSeq + 1).toBeLessThan(Number(f.session.seq))
    f.duringRead.mockImplementationOnce(() => f.session.append('workspace-root/change', { cwd: '/other' }))
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    expect(f.duringRead).toHaveBeenCalledExactlyOnceWith(0, f.grant.throughSeq + 1)
  })

  it('restores a cold source from current directory and ACP facts without reading later messages', async () => {
    const f = historyFixture('authorized', false)
    await f.mounted
    expect(f.visible()).toBe(true)
    const cut = f.states()
    expect(cut.meta.environment).toBeUndefined()
    for (const key of ['workingDirectory', 'acpExecution']) {
      const meta = { ...cut.meta }
      delete meta[key]
      f.states.mockReturnValueOnce({ ...cut, meta })
      await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    }
    expect(f.duringRead).not.toHaveBeenCalled()
    expect(JSON.parse(await f.tool.execute({}, f.exec)).messages).toHaveLength(2)
    expect(f.duringRead).toHaveBeenCalledExactlyOnceWith(0, f.grant.throughSeq + 1)
  })

  it('returns no source text when this tool registration is withdrawn during a read', async () => {
    let live = true
    const f = historyFixture('authorized', false, 'private reference', () => live)
    await f.mounted
    f.duringRead.mockImplementation(() => {
      live = false
    })
    await expect(f.tool.execute({}, f.exec)).rejects.toMatchObject({ code: 'ACP_HANDOFF_HISTORY_UNAVAILABLE' })
  })

  it('restores the very first ToolStep after reloading on another provider and immediately switching back', async () => {
    const first = historyFixture('authorized', false)
    await first.mounted
    expect(first.capture()).toBe(true)
    const switching = first.selectModel('other')
    expect(first.capture()).toBe(false)
    await switching
    await expect(first.tool.execute({}, first.exec)).rejects.toThrow('unavailable')

    const restored = historyFixture('other-provider', false)
    await restored.mounted
    expect(restored.capture()).toBe(false)
    const pending = Promise.withResolvers<typeof restored.grant>()
    restored.historyFor.mockImplementationOnce(() => pending.promise)
    const checking = restored.selectModel('original')
    // DSH takes this snapshot before it awaits even the first pre-step hook.
    expect(restored.capture()).toBe(true)
    pending.resolve(restored.grant)
    await checking
    await restored.preStep()
    expect(JSON.parse(await restored.tool.execute({}, restored.exec)).messages).toHaveLength(2)
  })

  it('requires a new audience check in a shared chat, and withdraws a local grant after moving projects', async () => {
    const shared = historyFixture('other-provider')
    await shared.mounted
    shared.audiences.push({ sessionIds: [shared.dest] })
    const checking = shared.selectModel('original')
    expect(shared.capture()).toBe(false)
    await checking
    expect(shared.capture()).toBe(false)
    await expect(shared.tool.execute({}, shared.exec)).rejects.toThrow('unavailable')

    const local = historyFixture('other-provider', false)
    await local.mounted
    local.row.sessionIds.pop()
    const selection = local.selectModel('original')
    expect(local.capture()).toBe(false)
    await selection
    expect(local.capture()).toBe(false)
  })

  it('keeps an ordinary conversation without a handoff out of repeated per-step grant lookups', async () => {
    const blank = historyFixture('blank', false)
    await blank.mounted
    await blank.selectModel()
    await blank.preStep()
    await blank.preStep()
    expect(blank.historyFor).toHaveBeenCalledTimes(2)
    expect(blank.visible()).toBe(false)
    await expect(blank.tool.execute({}, blank.exec)).rejects.toThrow('unavailable')
  })

  it('rejects the old caller if the destination Agent is replaced while reading the source', async () => {
    const f = historyFixture()
    expect(await f.offered()).toBe(true)
    f.duringRead.mockImplementationOnce(() => f.liveAgent.mockReturnValue({ ...f.exec.agent }))
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    expect(await f.offered()).toBe(false)
  })

  it('keeps a later withdrawal if an older grant lookup finishes last', async () => {
    const f = historyFixture()
    const pending = Promise.withResolvers<typeof f.grant>()
    f.historyFor.mockImplementationOnce(() => pending.promise)
    const earlier = f.offered()
    f.historyFor.mockResolvedValue(undefined)
    expect(await f.offered()).toBe(false)
    pending.resolve(f.grant)
    expect(await earlier).toBe(false)
  })

  it('resolves the grant from the executing destination and rechecks it after the source read', async () => {
    const { tool, offered, dest, row, grant, historyFor, exec } = historyFixture()
    expect(tool.host).toBe('independent')
    expect(await offered()).toBe(true)
    expect(JSON.parse(await tool.execute({}, exec)).messages).toHaveLength(2)
    expect(historyFor.mock.calls.every(([id]) => id === dest)).toBe(true)
    historyFor.mockResolvedValueOnce(grant).mockResolvedValueOnce(undefined)
    await expect(tool.execute({}, exec)).rejects.toThrow('unavailable')
    row.sessionIds.pop()
    await expect(tool.execute({}, exec)).rejects.toThrow('unavailable')
    historyFor.mockResolvedValue(undefined)
    expect(await offered()).toBe(false)
    await expect(tool.execute({}, exec)).rejects.toThrow('unavailable')
  })

  it.each(['source', 'destination', 'cold source'])(
    'withholds history when the %s switches tool host, including while reading a continuation',
    async (side) => {
      const f = historyFixture(undefined, false, 'x'.repeat(9000))
      f.directories.set(f.source, '/project')
      const meta = { registered: true, seq: 10 }
      let remote = ''
      Object.assign(f.services, {
        sessions: { get: (id: string) => (id === f.source && side !== 'cold source' ? f.session : undefined) },
        sessionProjections: {
          getProjections: ({ header }: { header: { id: string } }) => ({
            asOfSeq: 10,
            meta: { workingDirectoryHost: meta, acpExecution: meta },
            values: { workingDirectoryHost: header.id === remote ? 'ssh-dev' : null, acpExecution: {} },
          }),
        },
      })
      expect(await f.offered()).toBe(true)
      const { nextCursor } = JSON.parse(await f.tool.execute({}, f.exec))
      expect(nextCursor).toBeTruthy()
      f.duringRead.mockImplementationOnce(() => {
        remote = side === 'destination' ? f.dest : f.source
      })
      const resume = () => f.tool.execute({ cursor: nextCursor }, f.exec)
      await expect(resume()).rejects.toMatchObject({ code: 'ACP_HANDOFF_HISTORY_UNAVAILABLE' })
      expect(await f.offered()).toBe(false)
      await expect(resume()).rejects.toThrow('unavailable')
      expect(f.duringRead).toHaveBeenCalledTimes(2)
      remote = ''
      expect(await f.offered()).toBe(true)
      expect(JSON.parse(await resume()).nextCursor).toBeNull()
    },
  )

  it('ignores pre-alpha working-directory changes but revokes a project grant after an admitted root move', async () => {
    const f = historyFixture()
    f.session.append('working-directory/change', { cwd: '/legacy' })
    expect(JSON.parse(await f.tool.execute({}, f.exec)).messages).toHaveLength(2)
    f.session.append('workspace-root/change', { cwd: '/worktree' })
    f.session.append('working-directory/change', { cwd: '/project' })
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
  })

  it('requires a fresh grant for extra directories and checks them again after the history read', async () => {
    const f = historyFixture()
    expect(await f.offered()).toBe(true)
    f.row.directories.push('/support')
    expect(await f.offered()).toBe(false)
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    f.grant.environmentKey = f.placement()!.environmentKey!
    expect(await f.offered()).toBe(true)
    expect(await f.tool.execute({}, f.exec)).toContain('messages')
    f.duringRead.mockImplementationOnce(() => {
      f.row.directories[1] = '/different-support'
    })
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    expect(await f.offered()).toBe(false)
  })

  it('keeps same-path projects distinct and checks the saved environment of a cold source', async () => {
    const f = historyFixture()
    const other: TransferWorkspace = { id: 'other', directories: ['/project'], sessionIds: [] }
    f.workspaces.unshift(other)
    expect(await f.offered()).toBe(true)
    f.duringRead.mockImplementationOnce(() => {
      f.row.sessionIds = [f.dest]
      other.sessionIds.push(f.source)
    })
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    other.sessionIds = []
    f.row.sessionIds.push(f.source)
    f.session.append('environment/change', { id: 'env-other' })
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    f.session.append('environment/change', { id: 'env-workspace' })
    expect(await f.tool.execute({}, f.exec)).toContain('messages')
  })

  it('binds worktree history to both checkouts and the original project membership', async () => {
    const f = historyFixture()
    const checkout = '/feature-checkout'
    f.grant.sourceExecutionCwd = checkout
    f.grant.destinationWorktree = checkout
    f.session.append('workspace-root/change', { cwd: checkout })
    f.directories.set(f.dest, checkout)
    expect(JSON.parse(await f.tool.execute({}, f.exec)).messages).toHaveLength(2)
    f.directories.set(f.dest, f.row.directories[0])
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    f.directories.set(f.dest, checkout)
    f.row.sessionIds = [f.dest]
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    f.row.sessionIds.push(f.source)
    f.session.append('workspace-root/change', { cwd: f.row.directories[0] })
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
  })

  it('rechecks an ungrouped destination and the latest durable directory of a cold source on every read', async () => {
    const f = historyFixture()
    f.row.sessionIds.length = 0
    delete f.grant.workspaceId
    expect(await f.tool.execute({}, f.exec)).toContain('messages')
    f.duringRead.mockImplementationOnce(() => f.directories.set(f.dest, '/moved'))
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    f.directories.clear()
    f.session.append('workspace-root/change', { cwd: '/another' })
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
  })

  it('withholds the durable result if a destination audience lacks the source, even on an owner turn', async () => {
    const { tool, offered, source, dest, exec, audiences, duringRead } = historyFixture()
    audiences.push({ sessionIds: [dest] })
    expect(await offered()).toBe(false)
    await expect(tool.execute({}, exec)).rejects.toThrow('unavailable')
    expect(duringRead).not.toHaveBeenCalled()
    audiences[0]!.sessionIds.push(source)
    expect(await offered()).toBe(true)
    duringRead.mockImplementationOnce(() => audiences.push({ sessionIds: [dest] }))
    await expect(tool.execute({}, exec)).rejects.toThrow('unavailable')
  })

  it('withholds a filtered result if the destination audience changes while confirming the delivery receipt', async () => {
    const f = historyFixture()
    f.historyFor.mockResolvedValueOnce(f.grant).mockImplementationOnce(async () => {
      f.audiences.push({ sessionIds: [f.dest] })
      return f.grant
    })
    await expect(f.tool.execute({ query: 'A', role: 'user' }, f.exec)).rejects.toThrow('unavailable')
  })

  it('requires current source read access for a guest steering an owner turn and checks revocation after reading', async () => {
    const { tool, offered, source, dest, exec, audiences, decide, guestSteers, duringRead } = historyFixture()
    audiences.push({ sessionIds: [source, dest] })
    decide.mockReturnValue({ kind: 'deny' })
    expect(await offered()).toBe(true)
    duringRead.mockImplementationOnce(guestSteers)
    await expect(tool.execute({}, exec)).rejects.toThrow('unavailable')
    expect(decide).toHaveBeenCalledWith({
      principal: { kind: 'share-viewer', shareId: 'link' },
      action: 'session/events',
      resources: [{ kind: 'session', id: source }],
    })
    decide.mockReturnValue({ kind: 'allow' })
    expect(await tool.execute({}, exec)).toContain('messages')
    duringRead.mockImplementationOnce(() => decide.mockReturnValue({ kind: 'deny' }))
    await expect(tool.execute({}, exec)).rejects.toThrow('unavailable')
  })

  it('rechecks the same source grant when a filtered page resumes after sharing changes', async () => {
    const f = historyFixture('authorized', true, '中文'.repeat(5000))
    await f.mounted
    const first = JSON.parse(await f.tool.execute({ role: 'user' }, f.exec))
    expect(typeof first.nextCursor).toBe('string')
    f.audiences.push({ sessionIds: [f.dest] })
    await expect(f.tool.execute({ cursor: first.nextCursor }, f.exec)).rejects.toThrow('unavailable')
    await expect(f.tool.execute({ query: '中文' }, f.exec)).rejects.toThrow('unavailable')
    f.audiences.length = 0
    f.archived.push(f.source)
    await expect(f.tool.execute({ cursor: first.nextCursor }, f.exec)).rejects.toThrow('unavailable')
  })
})
