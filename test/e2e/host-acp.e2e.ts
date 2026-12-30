import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
import { ndJsonStream } from '@agentclientprotocol/sdk'
import { Context } from '@deepseek-ai/cordis'
import * as Acp from '#host-acp'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  ReasoningEffortId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { assert, expect, it, onTestFinished } from 'vitest'
import { acpConfigOptionsSnapshot, isModelConfigOption } from '../../src/protocol/v1/config-options.ts'
import { AcpClientConnection } from '../../src/protocol/v1/connection.ts'
import { NativePermissionFixture } from './fixtures/native-permission.ts'
import { required } from './required.ts'

class HostModels extends NativePermissionFixture {
  explicitDefault = true

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const info = { provider, id: model, name: model }
    if (model !== 'a') return info
    return {
      ...info,
      reasoning: {
        efforts: ['low', 'high'].map((name) => ({ id: ReasoningEffortId(name), name })),
        ...(this.explicitDefault && { defaultEffort: ReasoningEffortId('high') }),
      },
    }
  }
}

// Only the model and process boundary are local fixtures. Exercise the host's
// public ACP server, AgentLoop and JSONL persistence over real NDJSON frames.
async function connectHost(models: NativePermissionFixture) {
  const cwd = await mkdtemp(join(tmpdir(), 'adapter-host-acp-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.use(JsonlSessionPersistence, { root: join(cwd, 'sessions'), compression: 'none' })
  await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(['fixture'], models)

  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const done = once(stdin, 'finish').then(() => ({ exitCode: 0, signal: null }))
  const stream = ndJsonStream(
    Writable.toWeb(stdout) as unknown as WritableStream<Uint8Array>,
    Readable.toWeb(stdin) as unknown as ReadableStream<Uint8Array>,
  )
  await ctx.use({
    name: Acp.name,
    inject: Acp.inject,
    apply: (inner: Context) => Acp.apply(inner, { provider: 'fixture', model: 'a', sessionListPageSize: 1, stream }),
  })
  const client = new AcpClientConnection({
    argv: ['in-memory-host'],
    cwd,
    env: {},
    subprocess: {
      resolveExecutable: async (command) => command,
      spawn: () => ({
        stdin,
        stdout,
        stderr: new PassThrough(),
        done,
        terminate: () => stdin.end(),
        waitForExit: () => done.then(() => true),
      }),
    },
  })
  onTestFinished(() => client.close())
  const { agentCapabilities } = await client.initialize()
  return { client, cwd, agentCapabilities, ctx }
}

it('restores DSH reasoning in the original workspace and drops it on a switch to a plain model', async () => {
  const models = new HostModels()
  const { client, cwd, agentCapabilities } = await connectHost(models)
  expect(agentCapabilities?.sessionCapabilities).toMatchObject({ close: {}, list: {}, resume: {} })
  const { sessionId, configOptions } = await client.newSession()
  const model = acpConfigOptionsSnapshot(configOptions)?.find(isModelConfigOption)
  assert(model?.type === 'select')
  const plain = model.options.find((entry) => entry.name === 'b')
  assert(plain && 'value' in plain)
  const effort = { id: 'reasoning_effort', currentValue: 'low' }
  expect(configOptions).toContainEqual(expect.objectContaining({ ...effort, currentValue: 'high' }))
  const changed = await client.setConfigOption(sessionId, effort.id, effort.currentValue)
  expect(changed.configOptions).toContainEqual(expect.objectContaining(effort))
  const chunks: string[] = []
  const result = await client.prompt(sessionId, [{ type: 'text', text: 'start' }], ({ update }) => {
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
      chunks.push(update.content.text)
  })
  expect(result.stopReason).toBe('end_turn')
  expect(chunks.join('')).toBe(models.response)
  expect(models.requests[0]).toMatchObject({ model: 'a', reasoningEffort: 'low' })
  await client.closeSession(sessionId)
  const { sessions } = await client.listSessions({ cwd })
  expect(sessions).toContainEqual(expect.objectContaining({ sessionId }))
  const other = join(cwd, 'sessions')
  await expect(client.listSessions({ cwd: other })).resolves.toMatchObject({ sessions: [] })
  await expect(client.resumeSession(sessionId, { cwd: other })).rejects.toMatchObject({ cause: { code: -32602 } })
  const resumed = await client.resumeSession(sessionId)
  expect(resumed.configOptions).toContainEqual(expect.objectContaining(effort))
  const next = await client.setConfigOption(sessionId, model.id, plain.value)
  expect(next.configOptions).toContainEqual(expect.objectContaining({ id: model.id, currentValue: plain.value }))
  expect(next.configOptions.some((option) => option.id === effort.id)).toBe(false)
  // A stale choice or an undeclared field must not change the actual next request.
  const invalid = { code: 'ACP_PROTOCOL_ERROR', cause: { code: -32602 } }
  await expect(client.setConfigOption(sessionId, effort.id, 'high')).rejects.toMatchObject(invalid)
  await expect(client.setConfigOption(sessionId, 'speed', 'fast')).rejects.toMatchObject(invalid)
  await client.prompt(sessionId, [{ type: 'text', text: 'continue' }])
  expect(models.requests).toHaveLength(2)
  expect(models.requests[1].model).toBe('b')
  expect(models.requests[1].reasoningEffort).toBeUndefined()
  await client.closeSession(sessionId)
})

it('round-trips the opaque provider default and pages only resumable DSH roots', async () => {
  const models = new HostModels()
  models.explicitDefault = false
  const { client, cwd, ctx } = await connectHost(models)
  const first = await client.newSession()
  const effort = { id: 'reasoning_effort', currentValue: '' }
  expect(first.configOptions).toContainEqual(expect.objectContaining(effort))
  await client.setConfigOption(first.sessionId, effort.id, 'high')
  const reset = await client.setConfigOption(first.sessionId, effort.id, '')
  expect(reset.configOptions).toContainEqual(expect.objectContaining(effort))
  await client.prompt(first.sessionId, [{ type: 'text', text: 'first' }])
  expect(models.requests[0].reasoningEffort).toBeUndefined()
  await client.closeSession(first.sessionId)

  const childId = SessionId('fixture-child')
  const writer = await ctx.sessionPersistence.create(
    buildSessionHeader(childId, {
      cwd,
      origin: 'subagent',
      parentSession: SessionId(first.sessionId),
      delegationDepth: 1,
    }),
    { inheritedEventCount: SessionLogOffset(0) },
  )
  await writer.close()
  const second = await client.newSession()
  await client.prompt(second.sessionId, [{ type: 'text', text: 'second' }])
  await client.closeSession(second.sessionId)

  const page = await client.listSessions({ cwd })
  expect(page.sessions).toHaveLength(1)
  const next = await client.listSessions({ cwd, cursor: required(page.nextCursor) })
  expect(next.nextCursor).toBeUndefined()
  expect([...page.sessions, ...next.sessions].map((s) => s.sessionId).sort()).toEqual(
    [first.sessionId, second.sessionId].sort(),
  )
  await expect(client.resumeSession(childId)).rejects.toMatchObject({
    code: 'ACP_PROTOCOL_ERROR',
    cause: { code: -32602 },
  })
  const resumed = await client.resumeSession(first.sessionId)
  expect(resumed.configOptions).toContainEqual(expect.objectContaining(effort))
  await client.closeSession(first.sessionId)
})

it('cancels one DSH session without retiring its sibling or its connection', async () => {
  class WaitForCancel extends NativePermissionFixture {
    started = 0
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      // Both requests must be live when the first session receives cancel.
      if (++this.started === 1) this.requests.push(options)
      const first = required(this.requests[0].signal)
      if (!first.aborted) await once(first, 'abort')
      required(options.signal).throwIfAborted()
      yield* super.stream(options)
    }
  }
  const models = new WaitForCancel()
  const { client } = await connectHost(models)
  const first = await client.newSession()
  const second = await client.newSession()
  const pending = client.prompt(first.sessionId, [{ type: 'text', text: 'wait' }])
  await expect.poll(() => models.started).toBe(1)
  const sibling = client.prompt(second.sessionId, [{ type: 'text', text: 'go' }])
  await expect.poll(() => models.started).toBe(2)
  await client.cancel(first.sessionId)
  await expect(pending).resolves.toMatchObject({ stopReason: 'cancelled' })
  await expect(sibling).resolves.toMatchObject({ stopReason: 'end_turn' })
  expect(models.requests).toHaveLength(2)
})
