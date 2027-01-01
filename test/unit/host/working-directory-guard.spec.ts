import { detachedSession } from '../../support/session.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolExecutionToken, ToolGuard } from '@deepseek-ai/dsh-tools'
import { installWorkingDirectoryGuard } from '../../../src/host/composition/working-directory-guard.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

// Only the guard registration seam is substituted. Cordis owns dependency
// availability, scoped effects, unloading, and remounting in these tests.
class GuardToolsSeam extends Service {
  constructor(
    ctx: Context,
    private readonly guards: Set<ToolGuard>,
  ) {
    super(ctx, 'tools')
  }

  guard(guard: ToolGuard): () => void {
    return this.ctx.effect(() => {
      this.guards.add(guard)
      return () => {
        this.guards.delete(guard)
      }
    })
  }
}

function harness(denial: string | undefined = 'ACP_WORKING_DIRECTORY_UNSUPPORTED: fork is unavailable') {
  const ctx = new Context()
  contexts.push(ctx)
  const guards = new Set<ToolGuard>()
  const workingDirectoryChangeDenial = vi.fn((): string | undefined => denial)
  const adapter = { workingDirectoryChangeDenial, canReturnToBoundDirectory: vi.fn(async () => false) }
  const adapterFor = vi.fn((): typeof adapter | undefined => adapter)
  installWorkingDirectoryGuard(ctx, adapterFor, (route) => route === 'acp-thirdparty')
  return {
    ctx,
    guards,
    adapterFor,
    workingDirectoryChangeDenial,
    mount: () => ctx.use(GuardToolsSeam, guards),
    check: (execution: ToolExecution) => {
      expect(guards.size).toBe(1)
      return [...guards][0]!(execution)
    },
  }
}

function execution(name: string, args: unknown, provider = 'acp-demo', withHeader = true): ToolExecution {
  const session = detachedSession(SessionId('guard-session'))
  if (withHeader)
    session.append('request/header', {
      header: { config: { provider, model: 'fixture-model' } },
      reason: 'initial',
    })
  // The guard only reads the initiator identity and its real Session projection.
  const agent = { id: session.id, session, status: 'running', options: { provider } } as unknown as Agent
  const callId = ToolCallId('guard-call')
  return {
    callId,
    rootCallId: callId,
    token: Symbol('guard-execution') as ToolExecutionToken,
    name,
    arguments: args,
    agent,
    signal: new AbortController().signal,
  }
}

describe('installWorkingDirectoryGuard()', () => {
  it('waits for Tools, removes its scoped guard on unload, and installs it once on remount', async () => {
    const h = harness()
    expect(h.guards.size).toBe(0)

    const first = h.mount()
    await first
    await expect.poll(() => h.guards.size).toBe(1)
    expect(h.check(execution('enter_worktree', {}))).toMatchObject({
      info: { name: 'HarnessError', code: 'ACP_WORKING_DIRECTORY_UNSUPPORTED' },
    })
    await first.dispose()
    await expect.poll(() => h.guards.size).toBe(0)

    await h.mount()
    await expect.poll(() => h.guards.size).toBe(1)
    expect(h.check(execution('enter_worktree', {}))).toMatchObject({
      info: { name: 'HarnessError', code: 'ACP_WORKING_DIRECTORY_UNSUPPORTED' },
    })
  })

  it('does not consult an ACP adapter for native routes or calls without an initiator', async () => {
    const h = harness()
    await h.mount()

    expect(h.check(execution('enter_worktree', {}, 'deepseek'))).toBeUndefined()
    expect(h.check(execution('enter_worktree', {}, 'acp-thirdparty'))).toBeUndefined()
    expect(h.check(execution('exit_worktree', {}, 'deepseek'))).toBeUndefined()
    const { agent, ...withoutInitiator } = execution('enter_worktree', {})
    expect(agent).toBeDefined()
    expect(h.check(withoutInitiator)).toBeUndefined()
    expect(h.adapterFor).not.toHaveBeenCalled()
  })

  it('vetoes checkout creation before Git effects with the owning adapter denial', async () => {
    const h = harness()
    await h.mount()

    const call = execution('enter_worktree', {})
    expect(h.check(call)).toEqual({
      reason: 'ACP_WORKING_DIRECTORY_UNSUPPORTED: fork is unavailable',
      info: { name: 'HarnessError', code: 'ACP_WORKING_DIRECTORY_UNSUPPORTED' },
    })
    expect(h.workingDirectoryChangeDenial).toHaveBeenCalledWith(call.agent!.id, call.agent!.session)
    expect(h.adapterFor).toHaveBeenCalledTimes(1)
    expect(h.adapterFor).toHaveBeenLastCalledWith('demo')
  })

  it('uses the configured provider before the first request header without affecting native routes', async () => {
    const h = harness()
    await h.mount()

    const acp = execution('enter_worktree', {}, 'acp-demo', false)
    expect(acp.agent!.session.requestHeader()).toBeUndefined()
    expect(h.check(acp)).toMatchObject({
      info: { name: 'HarnessError', code: 'ACP_WORKING_DIRECTORY_UNSUPPORTED' },
    })
    expect(h.workingDirectoryChangeDenial).toHaveBeenCalledWith(acp.agent!.id, acp.agent!.session)
    h.adapterFor.mockClear()
    expect(h.check(execution('enter_worktree', {}, 'deepseek', false))).toBeUndefined()
    expect(h.check(execution('exit_worktree', {}, 'deepseek', false))).toBeUndefined()
    expect(h.adapterFor).not.toHaveBeenCalled()
  })

  it('guards a restored member with only a native pending selection before its first request', async () => {
    const h = harness()
    await h.mount()
    const call = execution('enter_worktree', {}, 'deepseek', false)
    Object.assign(call.agent!, { options: {}, model: { current: () => ({ provider: 'acp-demo', model: 'selected' }) } })
    expect(h.check(call)).toMatchObject({ info: { code: 'ACP_WORKING_DIRECTORY_UNSUPPORTED' } })
    expect(h.adapterFor).toHaveBeenCalledWith('demo')
  })

  it.each(['enter_worktree', 'exit_worktree'])(
    'blocks %s on a settled fork-capable ACP session before Git effects',
    async (name) => {
      const h = harness()
      h.workingDirectoryChangeDenial.mockReturnValue(undefined)
      await h.mount()
      const call = execution(name, {})
      Object.assign(call.agent!, { status: 'idle' })
      expect(h.check(call)).toMatchObject({ info: { code: 'ACP_WORKING_DIRECTORY_UNSUPPORTED' } })
    },
  )

  it('allows directory changes only when the ACP adapter accepts them, and vetoes a missing adapter', async () => {
    const h = harness()
    h.workingDirectoryChangeDenial.mockReturnValue(undefined)
    await h.mount()

    expect(h.check(execution('enter_worktree', {}))).toBeUndefined()
    expect(h.check(execution('exit_worktree', {}))).toBeUndefined()
    h.adapterFor.mockReturnValue(undefined)
    expect(h.check(execution('enter_worktree', {}))).toMatchObject({
      info: { name: 'HarnessError', code: 'ACP_WORKING_DIRECTORY_UNAVAILABLE' },
    })
  })

  it('leaves unrelated tools to native admission', async () => {
    const h = harness()
    await h.mount()
    expect(h.check(execution('read_file', { path: '/file' }))).toBeUndefined()
    expect(h.adapterFor).not.toHaveBeenCalled()
  })
})
