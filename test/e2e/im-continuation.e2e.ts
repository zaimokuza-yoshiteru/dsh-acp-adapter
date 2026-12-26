import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import { createAcpSidecar } from '../../src/persistence/sidecar.ts'
import { required } from './required.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

const upstream = process.env.DSH_UPSTREAM_CHECKOUT ?? resolve('../reference/deepseek-harness')
const load = (file: string) => import(join(upstream, file))

/** Exercise DSH's shipped IM service with an offline Satori test bot. */
async function mountIm(ctx: Context, dispatch: { agentPreset: string; provider: string; model: string; cwd: string }) {
  const { Satori, h, createThreadChat } = await load('vendor/im/core/lib/index.js')
  const { FakeAdapter, createTextMode } = await load('vendor/im/core/src/testing.ts')
  const { ImService } = await load('packages/experimental/im/src/index.ts')
  const { ImMessageKey } = await load('packages/experimental/im/src/api.ts')
  await ctx.plugin(Satori)
  await ctx.plugin(FakeAdapter, { modes: { text: createTextMode() }, selfId: 'bot-user' })
  await ctx.plugin(ImService, ImService.Config({ retryIntervalMs: 60_000 }))
  const im = required(ctx.get('im', false))
  const remove = im.sources.provide({
    id: 'work',
    bot: 'fake:bot',
    chats: ['chat'],
    writable: true,
    dispatch,
  })
  const bot = required(Reflect.get(ctx, 'bots').find((item: object) => item instanceof FakeAdapter))
  const receive = async (id: string, thread = '', marker = id): Promise<SessionId> => {
    const time = Date.now()
    const group = { id: 'chat', type: 'group' }
    const message = {
      id,
      chat: thread ? createThreadChat(group, thread) : group,
      sender: { id: 'member', name: 'Member' },
      content: h('message', h.text(marker)),
      mentions: { self: true, all: false, users: [] },
      time,
      raw: null,
    }
    await bot.receive(bot.session({ type: 'message', id, timestamp: time, message }))
    const status = () => im.store.state(ImMessageKey(bot.id, id))?.outcome
    await vi.waitFor(() => expect(status()).toMatchObject({ kind: 'handled', by: 'dispatcher' }), { timeout: 15_000 })
    return required(status().sessions[0])
  }
  return { im, remove, receive }
}

// The upstream scaffold provides the optional IM host and its simulated
// platform. Its regular Agent loop persists and consumes each actual IM input.
it('accepts a fresh message from the original source dispatcher and revokes its proof on withdrawal', async () => {
  const candidate = process.env.DSH_E2E_ADAPTER_DIRECTORY
  const adapter = candidate
    ? resolve(candidate, 'lib/host/composition/im-continuation.js')
    : resolve('src/host/composition/im-continuation.ts')
  const {
    captureImDisconnect,
    imInputKey,
    proveImContinuation,
  }: typeof import('../../src/host/composition/im-continuation.ts') = await import(adapter)
  const { boot, cleanRoots, COMPOSITION, insertions } = await load(
    'packages/experimental/im/tests/support/sessions-harness.ts',
  )
  const { SqliteSessionQueryEngine } = await load('packages/session-query/session-query-sqlite/src/index.ts')
  const base = await boot({ withoutStart: true })
  const { ctx } = base
  try {
    await ctx.plugin(SqliteSessionQueryEngine, { openAt: 'never', path: join(base.root, 'query.sqlite') })
    ctx.provide('attachments', { saveImages: async () => [] })
    const { im, remove, receive } = await mountIm(ctx, COMPOSITION)
    const receiveInput = async (id: string) => {
      const sessionId = await receive(id)
      const input = required(((await insertions(base, sessionId)) as UserMessage[]).at(-1))
      return { sessionId, input }
    }
    const first = await receiveInput('initial')
    const key = imInputKey(ctx, first.sessionId, [first.input])
    const fence = required(captureImDisconnect(ctx, first.sessionId, key))
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(fence.at))
    const fresh = await receiveInput('fresh')
    expect(fresh.sessionId).toBe(first.sessionId)
    const proof = () => proveImContinuation(ctx, fresh.sessionId, [fresh.input], fence)
    await vi.waitFor(async () => expect((await proof())?.(fence)).toBe(true))
    const verify = required(await proof())
    const admitted = verify(fence)
    expect(admitted).toBe(true)
    remove()
    const afterRemoval = verify(fence)
    expect(afterRemoval).toBe(false)
    if (process.env.DSH_E2E_IM_RECEIPT)
      writeFileSync(
        process.env.DSH_E2E_IM_RECEIPT,
        JSON.stringify(
          {
            adapter,
            platform: 'DSH FakeAdapter',
            sessionId: fresh.sessionId,
            inputIds: [first.input.id, fresh.input.id],
            disconnectFence: fence,
            sourceKey: im.sessions.get(fresh.sessionId).key,
            admitted,
            afterRemoval,
          },
          null,
          2,
        ) + '\n',
      )
  } finally {
    await base.close()
    await cleanRoots()
  }
})

interface ImPromptTrace {
  method: string
  session: string
  pid: number
  markers?: string[]
  history?: string[]
}

it('restores the bound ACP process only for a fresh delivery in the original IM thread', async () => {
  const host = await launchAdapterWorld()
  const ctx = host.ctx
  const sidecar = createAcpSidecar({ root: required(ctx.dshHomePath)('dsh-acp') })
  const traceFile = join(host.workspaceCwd, 'trace')
  const trace = (): ImPromptTrace[] =>
    existsSync(traceFile)
      ? readFileSync(traceFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as ImPromptTrace)
      : []
  const fault = join(host.workspaceCwd, 'fault')
  try {
    writeFileSync(fault, 'disconnect-after-prompt')
    await ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        'im-fixture': {
          name: 'IM Agent fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/model-switch-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_SWITCH_DIRECTORY: host.workspaceCwd },
        },
      },
    })
    const provider = 'acp-im-fixture'
    await vi.waitFor(() => expect(ctx.llm.listProviders().some((row) => row.id === provider)).toBe(true), {
      timeout: 15_000,
    })
    const { im, receive } = await mountIm(ctx, {
      agentPreset: 'standard',
      cwd: host.workspaceCwd,
      provider,
      model: 'a',
    })
    const owner = await receive('initial', 'thread-a', 'SWITCH_TEST_ACTIVE')
    expect(im.sessions.trigger(owner).chat.ref).toMatchObject({ type: 'thread', rootMessageId: 'thread-a' })
    const ends = () =>
      required(ctx.agents.get(owner))
        .session.snapshotEvents()
        .filter((e) => e.type === 'turn/end')
        .map((e) => e.data.reason.kind)
    await vi.waitFor(() => expect(ends()).toEqual(['error']), { timeout: 20_000 })
    const interrupted = required(await sidecar.readRecoveryState(owner))
    expect(interrupted).toMatchObject({
      kind: 'outcome-unknown',
      cause: 'transport-disconnected',
      imDisconnect: { seq: 1 },
    })
    const dispatch = await sidecar.readDispatch(owner, required(interrupted.disconnectedDispatchKey))
    expect(dispatch?.state).toBe('dispatch-uncertain')
    const prompts = () => trace().filter((row) => row.method === 'session/prompt')
    expect(prompts()).toHaveLength(1)
    const first = required(prompts()[0])
    expect(first).toMatchObject({ session: interrupted.acpSessionId, markers: ['SWITCH_TEST_ACTIVE'] })

    writeFileSync(fault, 'none')
    expect(await receive('foreign', 'thread-b', 'SWITCH_TEST_FOREIGN')).toBe(owner)
    expect(im.sessions.trigger(owner).chat.ref.rootMessageId).toBe('thread-b')
    await vi.waitFor(() => expect(ends()).toEqual(['error', 'error']), { timeout: 15_000 })
    const afterForeign = required(await sidecar.readRecoveryState(owner))
    expect(afterForeign.imDisconnect).toEqual(interrupted.imDisconnect)
    expect(prompts()).toHaveLength(1)

    expect(await receive('fresh', 'thread-a', 'SWITCH_TEST_FRESH')).toBe(owner)
    await vi.waitFor(() => expect(ends()).toEqual(['error', 'error', 'completed']), { timeout: 20_000 })
    expect(prompts()).toHaveLength(2)
    const fresh = required(prompts()[1])
    expect(fresh).toMatchObject({
      session: first.session,
      markers: ['SWITCH_TEST_FRESH'],
      history: ['SWITCH_TEST_ACTIVE'],
    })
    expect(fresh.pid).not.toBe(first.pid)
    const sessionWire = trace().filter((row) => row.session === first.session)
    expect(sessionWire.some((row) => row.method === 'session/load' && row.pid === fresh.pid)).toBe(true)
    if (process.env.DSH_E2E_IM_RECOVERY_RECEIPT)
      writeFileSync(
        process.env.DSH_E2E_IM_RECOVERY_RECEIPT,
        JSON.stringify(
          {
            owner,
            provider,
            source: im.sessions.get(owner).key,
            originalThread: 'thread-a',
            refusedThread: 'thread-b',
            turnOutcomes: ends(),
            originalOutcome: interrupted.kind,
            disconnect: interrupted.imDisconnect,
            originalDispatchState: dispatch?.state,
            wire: sessionWire,
          },
          null,
          2,
        ) + '\n',
      )
  } finally {
    await sidecar.dispose()
    await host.close()
  }
}, 90_000)
