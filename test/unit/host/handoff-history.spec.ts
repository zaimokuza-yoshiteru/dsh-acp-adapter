import { describe, expect, it, vi } from 'vitest'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { handoffHistoryPage, installHandoffHistory } from '../../../src/host/tools/handoff-history.ts'

function transcript(text = 'A') {
  const session = Session.create(SessionId('source'))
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
  return { session, cut, events: session.snapshotEvents() }
}

describe('history handed to an independent session', () => {
  it('includes only completed direct conversation at the chosen cut', () => {
    const { events, cut } = transcript()
    expect(handoffHistoryPage(events, cut)).toEqual({
      messages: [
        { role: 'user', text: 'A' },
        { role: 'assistant', text: 'B' },
      ],
      nextCursor: null,
    })
  })

  it('paginates long messages without losing a character or crossing the source cut', () => {
    const text = 'a'.repeat(7999) + '💬' + 'z'.repeat(5000)
    const { events, cut } = transcript(text)
    const first = handoffHistoryPage(events, cut)
    expect(first.messages[0]?.text).toHaveLength(7999)
    const last = handoffHistoryPage(events, cut, first.nextCursor!)
    expect(last.nextCursor).toBeNull()
    expect(first.messages[0]!.text + last.messages[0]!.text).toBe(text)
    expect(() => handoffHistoryPage(events, cut, 'some-other-session')).toThrow()
    expect(() => handoffHistoryPage(events, events.length + 1)).toThrow()
  })

  function historyFixture(restored?: 'authorized' | 'other-provider' | 'blank', shared = true) {
    const { session, cut } = transcript()
    const source = SessionId('source'),
      dest = SessionId('destination')
    const row = { id: 'workspace', path: '/project', sessionIds: [source, dest] }
    const grant: {
      sourceSessionId: string
      throughSeq: number
      workspaceId?: string
      sourceCwd: string
      sourceExecutionCwd?: string
      destinationWorktree?: string
    } = {
      sourceSessionId: source,
      throughSeq: cut,
      workspaceId: row.id,
      sourceCwd: row.path,
    }
    const historyFor = vi.fn(async (_id: string): Promise<typeof grant | undefined> =>
      restored === 'blank' ? undefined : grant,
    )
    let provider = restored === 'other-provider' ? 'other' : 'original'
    const duringRead = vi.fn()
    const observeSession = vi.fn(async (id: string) => {
      if (id === dest)
        return { header: { id: dest }, events: [{ type: 'turn/start', data: { turn: 1 } }], [Symbol.dispose]() {} }
      duringRead()
      return { header: { ...session.header, cwd: '/project' }, events: session.snapshotEvents(), [Symbol.dispose]() {} }
    })
    const include = vi.fn()
    const audiences: { sessionIds: string[] }[] = []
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
      workspaceRegistry: { list: () => [row], archivedSessionIds: [] },
      workingDirectory: { get: (session: { id: string }) => directories.get(session.id) },
      remoteAccess: { decide },
      liveshareShares: shared ? { list: async () => ({ shares: audiences }) } : undefined,
    }
    const on = vi.fn()
    const exec = {
      agent: {
        status: 'idle',
        id: dest,
        session: { id: dest, header: { id: dest, cwd: '/project' } },
        inbox: { nextTurn: [], nextStep: [] },
      },
      signal: new AbortController().signal,
    }
    const liveAgent = vi.fn((): unknown => exec.agent)
    const scope = {
      on,
      logger: { warn: vi.fn() },
      tools: { include },
      agents: { list: () => (restored ? [exec.agent] : []), get: liveAgent },
      acpHandoffs: services.acpHandoffs,
      sessionQuery: { observeSession },
      get: (key: keyof typeof services) => services[key],
    }
    let mounted: Promise<void>
    installHandoffHistory({
      inject: (_names: string[], mount: (ctx: unknown) => Promise<void>) => (mounted = mount(scope)),
    } as unknown as Context)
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
      grant,
      historyFor,
      exec,
      audiences,
      decide,
      duringRead,
      guestSteers,
      liveAgent,
      directories,
      session,
    }
  }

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

  it('ignores pre-alpha working-directory changes but revokes a project grant after an admitted root move', async () => {
    const f = historyFixture()
    f.session.append('working-directory/change', { cwd: '/legacy' })
    expect(JSON.parse(await f.tool.execute({}, f.exec)).messages).toHaveLength(2)
    f.session.append('workspace-root/change', { cwd: '/worktree' })
    f.session.append('working-directory/change', { cwd: '/project' })
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
  })

  it('binds worktree history to both checkouts and the original project membership', async () => {
    const f = historyFixture()
    const checkout = '/feature-checkout'
    f.grant.sourceExecutionCwd = checkout
    f.grant.destinationWorktree = checkout
    f.session.append('workspace-root/change', { cwd: checkout })
    f.directories.set(f.dest, checkout)
    expect(JSON.parse(await f.tool.execute({}, f.exec)).messages).toHaveLength(2)
    f.directories.set(f.dest, f.row.path)
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    f.directories.set(f.dest, checkout)
    f.row.sessionIds = [f.dest]
    await expect(f.tool.execute({}, f.exec)).rejects.toThrow('unavailable')
    f.row.sessionIds.push(f.source)
    f.session.append('workspace-root/change', { cwd: f.row.path })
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
})
