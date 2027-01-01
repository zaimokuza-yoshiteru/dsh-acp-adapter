import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUserMessage, markAgentLoopRequest, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  AssistantStreamAccumulator,
  assembleAssistantStream,
  expandAssistantStream,
} from '@deepseek-ai/dsh-llm/assistant-stream'
import type * as acp from '@agentclientprotocol/sdk'
import { RequestError } from '@agentclientprotocol/sdk/unstable'
import { AcpClientError } from '../../../src/protocol/v1/errors.ts'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import type { AcpProfileRuntime } from '../../../src/host/composition/profile-adapter.ts'
import { createAcpSidecar, type AcpActivityInput, type AcpSidecar } from '../../../src/persistence/sidecar.ts'
import type { DispatchRecord } from '../../../src/runtime/session/dispatch-ledger.ts'
import type { AcpSessionNotification } from '../../../src/protocol/v1/types.ts'
import type { AcpHostToolControlOutcome } from '../../../src/contract/tool-control-outcome.ts'
import { withSessionFacts } from '../../support/session-facts.ts'

const adapters: AcpProfileAdapter[] = []
afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.close()
})

const tool = (status: string, text = 'Tool failure details'): AcpSessionNotification =>
  ({
    sessionId: 'empty-response-remote',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'isolated-write',
      title: 'Write isolated marker',
      kind: 'edit',
      status,
      content: [{ type: 'content', content: { type: 'text', text } }],
    },
  }) as AcpSessionNotification

async function run(options: {
  updates?: readonly AcpSessionNotification[]
  profileId?: string
  agentName?: string
  locale?: string
  localeFails?: boolean
  stopReason?: acp.PromptResponse['stopReason']
  metadata?: NonNullable<acp.PromptResponse['_meta']>
  rejection?: AcpClientError
  hostToolSucceeded?: boolean
  hostToolSucceededAfterUpdate?: number
  steeredUpdates?: readonly AcpSessionNotification[]
  beforeDispatch?: readonly AcpSessionNotification[]
  steering?: 'undispatched' | 'declined' | 'terminal' | 'lost' | 'disconnected'
  abortError?: AcpClientError
  received?: StreamChunk[]
  hostToolSucceededAfterSteering?: boolean
  hostConclusion?: 'report' | 'conclude'
  controlOutcome?: AcpHostToolControlOutcome | undefined
  applyPlanActivity?: AcpSidecar['applyPlanActivity']
  planProjection?: boolean
}) {
  const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Use the tool.' }] })
  const events: { type: string; seq: number; data: unknown }[] = [
    { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
    { type: 'user/message', seq: 2, data: message },
  ]
  let pendingInput = () => {}
  const current = Object.assign(
    withSessionFacts({
      header: { cwd: '/workspace' },
      inheritedEventCount: 0,
      snapshotEvents: () => events,
    }),
    {
      ...(options.planProjection !== false && { publishPlan: () => {} }),
      watchSteering: (listener: () => void) => {
        pendingInput = listener
        return () => {}
      },
    },
  )
  const settled = Promise.withResolvers<acp.PromptResponse>()
  let prompts = 0
  let notify: (notification: AcpSessionNotification) => void = () => {}
  let successfulHostResult: (() => void) | undefined
  let dispatch: DispatchRecord | undefined
  const rows: AcpActivityInput[] = []
  const sidecar = {
    append: async () => undefined,
    readLatestBinding: async () => undefined,
    readModeIntent: async () => undefined,
    readRecoveryState: async () => undefined,
    writeRecoveryState: async () => undefined,
    writeOptionSnapshot: async () => undefined,
    applyPlanActivity: options.applyPlanActivity,
    upsertActivity: async (row: AcpActivityInput) => {
      rows.push(row)
    },
  } as unknown as AcpSidecar
  const runtime: AcpProfileRuntime = {
    acpSessionId: 'empty-response-remote',
    ...(options.agentName && { agentInfo: { name: options.agentName, version: 'test' } }),
    start: async () => undefined,
    close: async () => undefined,
    toolControlOutcome: () => options.controlOutcome,
    ...(options.steeredUpdates === undefined
      ? {}
      : {
          canSteer: true,
          steer: async (_content: acp.ContentBlock[], onDispatch?: () => void) => {
            for (const notification of options.beforeDispatch ?? []) notify(notification)
            if (options.steering === 'undispatched') {
              settled.resolve({ stopReason: 'end_turn' })
              return 'promptRequired' as const
            }
            onDispatch?.()
            for (const notification of options.steeredUpdates ?? []) notify(notification)
            if (options.hostToolSucceededAfterSteering) successfulHostResult?.()
            if (options.steering === 'disconnected') Reflect.deleteProperty(runtime, 'agentInfo')
            if (options.steering === 'lost' || options.steering === 'disconnected') throw new Error('lost ACK')
            if (options.steering === 'declined') return 'promptRequired' as const
            settled.resolve({ stopReason: options.stopReason ?? 'end_turn' })
            if (options.steering === 'terminal') return new Promise<never>(() => {})
            return 'injected' as const
          },
        }),
    prompt: async (_content, onUpdate, _signal, onReport, onConcluded, onSuccessfulToolResult) => {
      if (++prompts > 1) {
        onUpdate({
          sessionId: 'empty-response-remote',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replacement' } },
        })
        return { stopReason: 'end_turn' }
      }
      _signal?.addEventListener(
        'abort',
        () => (options.abortError ? settled.reject(options.abortError) : settled.resolve({ stopReason: 'cancelled' })),
        { once: true },
      )
      notify = onUpdate
      successfulHostResult = onSuccessfulToolResult
      for (const [index, notification] of (options.updates ?? []).entries()) {
        onUpdate(notification)
        if (options.hostToolSucceededAfterUpdate === index) onSuccessfulToolResult?.()
      }
      if (options.hostToolSucceeded) onSuccessfulToolResult?.()
      if (options.hostConclusion === 'report') onReport?.()
      if (options.hostConclusion === 'conclude') onConcluded?.()
      if (options.rejection) throw options.rejection
      if (options.steeredUpdates !== undefined) return await settled.promise
      return { stopReason: options.stopReason ?? 'end_turn', ...(options.metadata && { _meta: options.metadata }) }
    },
  }
  const adapter = new AcpProfileAdapter(
    options.profileId ?? 'test',
    () => ({ name: 'Test', command: 'fixture', args: [], env: {} }),
    { ok: true, seam: undefined as never },
    () => current,
    {
      begin: async (record) => {
        dispatch = record
      },
      read: async () => dispatch,
      settle: async () => {
        if (dispatch !== undefined) dispatch = { ...dispatch, state: 'settled' }
      },
    },
    undefined,
    () => runtime,
    sidecar,
    undefined,
    () => {
      if (options.localeFails) throw new Error('locale unavailable')
      return { locale: options.locale, getAgent: () => ({}) } as never
    },
  )
  adapters.push(adapter)
  const chunks: StreamChunk[] = options.received ?? []
  const request = (messages = [message]) =>
    markAgentLoopRequest({
      provider: 'acp-test',
      model: 'test',
      sessionId: 'empty-response-host' as never,
      messages,
    })
  let response = adapter.stream(request())
  if (options.steeredUpdates !== undefined) {
    const initial = response[Symbol.asyncIterator]()
    const first = await initial.next()
    expect(first.done).toBe(false)
    if (!first.done) chunks.push(first.value)
    const pending = initial.next()
    pendingInput()
    const interrupted = await pending
    expect(interrupted.value).toMatchObject({ type: 'finish' })
    await initial.return?.()
    const next = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue here.' }] })
    events.push(
      { type: 'step/end', seq: 3, data: { turn: 1, step: 0 } },
      { type: 'step/start', seq: 4, data: { turn: 1, step: 1 } },
      { type: 'user/message', seq: 5, data: next },
    )
    response = adapter.stream(request([message, next]))
  }
  for await (const chunk of response) chunks.push(chunk)
  return { chunks, finish: chunks.find((chunk) => chunk.type === 'finish'), rows, dispatch }
}

describe('empty ACP responses after a failed tool', () => {
  it('settles a plan-only reply only for a surviving, readable plan at this prompt anchor', async () => {
    const root = await mkdtemp(join(tmpdir(), 'acp-plan-only-'))
    const storage = createAcpSidecar({ root })
    const markdown = (id: string, content: string): AcpSessionNotification => ({
      sessionId: 'empty-response-remote',
      update: { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: id, content } },
    })
    const remove = (id: string): AcpSessionNotification => ({
      sessionId: 'empty-response-remote',
      update: { sessionUpdate: 'plan_removed', planId: id },
    })
    const plan = markdown('answer', '# Review the change')
    const items: AcpSessionNotification = {
      sessionId: plan.sessionId,
      update: {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: 'list',
          entries: [{ content: 'Read tests', status: 'pending', priority: 'low' }],
        },
      },
    }
    const applyPlanActivity = storage.applyPlanActivity.bind(storage)
    const finish = async (updates: AcpSessionNotification[], options: Partial<Parameters<typeof run>[0]> = {}) =>
      (await run({ updates, applyPlanActivity, ...options })).finish
    const noReply = { reason: { kind: 'error', failure: { code: 'ACP_NO_VISIBLE_RESPONSE' } } }
    try {
      expect(await finish([plan, items, remove('list')])).toMatchObject({ reason: { kind: 'stop' } })
      // The journal keeps this plan at the previous DSH input when the same id is used again.
      expect(await finish([plan])).toMatchObject(noReply)
      expect(await finish([markdown('removed', 'Temporary'), remove('removed')])).toMatchObject(noReply)
      expect(await finish([markdown('cleared', 'Temporary'), markdown('cleared', ' ')])).toMatchObject(noReply)
      expect(await finish([remove('unknown')])).toMatchObject(noReply)
      expect(await finish([markdown('blank', '  ')])).toMatchObject(noReply)
      expect(await finish([markdown('large', 'x'.repeat(2 * 1024 * 1024))])).toMatchObject(noReply)
      expect(await finish([{ ...markdown('other', 'Child plan'), sessionId: 'child' }])).toMatchObject(noReply)
      expect(await finish([markdown('failed', 'Proposed'), tool('failed')])).toMatchObject(noReply)
      expect(await finish([markdown('invisible', 'Proposed')], { planProjection: false })).toMatchObject(noReply)
      expect(await finish([markdown('cancelled', 'Partial')], { stopReason: 'cancelled' })).toMatchObject({
        reason: { kind: 'aborted' },
      })
      expect(
        await finish([markdown('unsaved', 'Proposal'), remove('unsaved')], {
          applyPlanActivity: async (row) => {
            if (row.status === 'cancelled') throw Error('storage failed')
            return await applyPlanActivity(row)
          },
        }),
      ).toMatchObject(noReply)
    } finally {
      await storage.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  const visibleReply = (text: string): AcpSessionNotification => ({
    sessionId: 'empty-response-remote',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  })

  it('reports the standalone Antigravity verification notice even across chunks, retaining the original text', async () => {
    const source = { profileId: 'antigravity', agentName: 'Antigravity ACP Server' }
    const updates = [visibleReply('\n⚠ Verifi'), visibleReply('cation Required\n')]
    const notice = '⚠ Verification Required'
    for (const locale of ['zh-CN', 'en']) {
      const result = await run({ ...source, locale, updates })
      expect(result.finish).toMatchObject({
        reason: {
          kind: 'error',
          failure: {
            code: 'ACP_VERIFICATION_REQUIRED',
            message: expect.stringContaining(locale === 'en' ? 'verify' : '验证'),
          },
        },
      })
      expect(
        result.chunks
          .filter((c) => c.type === 'text-delta')
          .map((c) => c.text)
          .join(''),
      ).toContain(notice)
      expect(result.dispatch?.state).toBe('settled')
    }
    for (const scenario of [
      ...['devin', 'codex', 'claude', 'codebuddy', 'opencode'].map((profileId) => ({ profileId })),
      { agentName: 'another' },
      { updates: [visibleReply('Result: '), ...updates] },
      { updates: [...updates, visibleReply('Explanation')] },
      { updates: [visibleReply('`' + notice + '`')] },
      { updates: [tool('completed', notice), visibleReply('Success')] },
    ]) {
      expect((await run({ ...source, updates, ...scenario })).finish).toMatchObject({ reason: { kind: 'stop' } })
    }
  })

  it('does not treat Devin text before a failed operation as a post-operation response', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [
        visibleReply('I will attempt the requested operation.'),
        tool('running'),
        tool('failed', 'The operation was rejected.'),
      ],
    })
    expect(result.finish).toMatchObject({
      reason: { kind: 'error', failure: { code: 'ACP_INCOMPLETE_TOOL_RESPONSE' } },
    })
    expect(result.chunks.filter((chunk) => chunk.type === 'text-delta')).toEqual([
      expect.objectContaining({ text: 'I will attempt the requested operation.' }),
    ])
    expect(result.dispatch?.state).toBe('settled')
  })

  it('does not invalidate a Devin explanation when a failed tool status arrives late', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [tool('running'), visibleReply('The operation was rejected.'), tool('failed')],
    })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('does not infer an operation start from a first-seen terminal failure after an explanation', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [visibleReply('The operation was rejected.'), tool('failed')],
    })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('does not generalize the Devin missing follow-up safeguard to an unverified provider', async () => {
    const result = await run({
      updates: [visibleReply('I will attempt the requested operation.'), tool('running'), tool('failed')],
    })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('replays the observed Devin catalog-success, preamble, denied-write and reasoning-only ending', async () => {
    const catalog = (status: string) => {
      const notification = tool(status, 'write')
      return { ...notification, update: { ...notification.update, toolCallId: 'catalog' } } as AcpSessionNotification
    }
    const result = await run({
      profileId: 'devin',
      locale: 'zh-CN',
      updates: [
        visibleReply(
          "I'll attempt the required DSH write call. First, let me discover the tool schema on the `dsh` server.",
        ),
        catalog('running'),
        catalog('completed'),
        {
          sessionId: 'empty-response-remote',
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Now attempting the write.' },
          },
        },
        tool('running'),
        tool('failed', 'Permission to call write was denied by a project-local rule.'),
      ],
    })
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_INCOMPLETE_TOOL_RESPONSE',
          message: '工具调用失败后，Devin 未返回后续回复。请查看失败步骤的详情。',
        },
      },
    })
    expect(result.dispatch?.state).toBe('settled')
    expect(result.rows.some((row) => row.kind === 'tool' && row.status === 'failed')).toBe(true)
  })

  it('does not let a prior successful Host result excuse a later failed Devin operation', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [visibleReply('An earlier action completed.'), tool('running'), tool('failed')],
      hostToolSucceededAfterUpdate: 0,
    })
    expect(result.finish).toMatchObject({
      reason: { kind: 'error', failure: { code: 'ACP_INCOMPLETE_TOOL_RESPONSE' } },
    })
  })

  it('does not let an anonymous parallel Host success cover a failed operation without a follow-up', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [visibleReply('I will attempt the action.'), tool('running'), tool('failed')],
      hostToolSucceeded: true,
    })
    expect(result.finish).toMatchObject({
      reason: { kind: 'error', failure: { code: 'ACP_INCOMPLETE_TOOL_RESPONSE' } },
    })
  })

  it('preserves the pre-existing empty Devin response contract for a delivered Host result', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [tool('running'), tool('failed')],
      hostToolSucceeded: true,
    })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
  })

  it.each(['report', 'conclude'] as const)('retains an explicit Host %s after failed work', async (hostConclusion) => {
    const result = await run({
      profileId: 'devin',
      hostConclusion,
      updates: [visibleReply('I will attempt the action.'), tool('running'), tool('failed')],
    })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
  })

  it.each(['completed', 'cancelled', 'running'])(
    'retains Devin completion when the later operation is %s rather than failed',
    async (status) => {
      const result = await run({
        profileId: 'devin',
        updates: [visibleReply('Existing response.'), tool(status, 'denied failed permission')],
      })
      expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
    },
  )

  it('keeps a later real response and does not inspect its wording', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [
        visibleReply('Initial text.'),
        tool('running'),
        tool('failed'),
        visibleReply('The result is shown above.'),
      ],
    })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('does not accept later whitespace or private reasoning as a visible follow-up', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [
        visibleReply('Initial text.'),
        tool('running'),
        tool('failed'),
        visibleReply(' \n '),
        {
          sessionId: 'empty-response-remote',
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Private reasoning.' } },
        },
      ],
    })
    expect(result.finish).toMatchObject({
      reason: { kind: 'error', failure: { code: 'ACP_INCOMPLETE_TOOL_RESPONSE' } },
    })
  })

  it('does not let an earlier parallel tool reply cover a subsequently started failed operation', async () => {
    const parallel = {
      ...tool('running'),
      update: { ...tool('running').update, toolCallId: 'parallel' },
    } as AcpSessionNotification
    const result = await run({
      profileId: 'devin',
      updates: [parallel, visibleReply('Earlier tool result.'), tool('running'), tool('failed')],
    })
    expect(result.finish).toMatchObject({
      reason: { kind: 'error', failure: { code: 'ACP_INCOMPLETE_TOOL_RESPONSE' } },
    })
  })

  it('keeps a current reply when a foreign-session tool fails later', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [visibleReply('Current reply.'), { ...tool('failed'), sessionId: 'foreign' }],
    })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('does not carry an earlier anchor failure into a new steered response', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [visibleReply('Earlier response.'), tool('failed')],
      steeredUpdates: [visibleReply('New admitted response.')],
    })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('does not let earlier-anchor text or a callback after steering cover a new failed operation', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [visibleReply('Earlier response.')],
      steeredUpdates: [tool('running'), tool('failed')],
      hostToolSucceededAfterSteering: true,
    })
    expect(result.finish).toMatchObject({
      reason: { kind: 'error', failure: { code: 'ACP_INCOMPLETE_TOOL_RESPONSE' } },
    })
  })

  it.each([
    ['cancelled', 'aborted', 'ACP_ABORTED'],
    ['refusal', 'error', 'ACP_REFUSAL'],
    ['max_turn_requests', 'error', 'ACP_MAX_TURN_REQUESTS'],
    ['max_tokens', 'max-tokens', undefined],
  ] as const)('preserves Devin %s with preamble-only failed work', async (stopReason, kind, code) => {
    const result = await run({
      profileId: 'devin',
      updates: [visibleReply('Initial text.'), tool('running'), tool('failed')],
      stopReason,
    })
    expect(result.finish).toMatchObject({ reason: { kind, ...(code === undefined ? {} : { failure: { code } }) } })
  })

  const controlOutcome: AcpHostToolControlOutcome = {
    source: 'dsh-tool-bridge',
    kind: 'deferred-team-message',
    dshSessionId: 'empty-response-host',
    toolCallId: 'wait-control',
    tool: 'wait_agent',
    executed: false,
  }
  const deferredWait: AcpSessionNotification = {
    sessionId: 'empty-response-remote',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'wait-control',
      name: 'wait_agent',
      title: 'wait_agent',
      kind: 'other',
      status: 'failed',
    },
  }

  it('does not mistake a Host-proven deferred wait after Devin text for an unanswered failure', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [
        visibleReply('Existing response.'),
        { ...deferredWait, update: { ...deferredWait.update, status: 'running' } } as AcpSessionNotification,
        deferredWait,
      ],
      controlOutcome,
    })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('does not accept a mismatched control proof to hide a Devin failure after its preamble', async () => {
    const result = await run({
      profileId: 'devin',
      updates: [
        visibleReply('Existing response.'),
        { ...deferredWait, update: { ...deferredWait.update, status: 'running' } } as AcpSessionNotification,
        deferredWait,
      ],
      controlOutcome: { ...controlOutcome, dshSessionId: 'foreign' },
    })
    expect(result.finish).toMatchObject({
      reason: { kind: 'error', failure: { code: 'ACP_INCOMPLETE_TOOL_RESPONSE' } },
    })
  })

  it('does not call a Host-proven unexecuted wait a failed operation or a successful answer', async () => {
    const result = await run({ updates: [deferredWait], controlOutcome })
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_NO_VISIBLE_RESPONSE',
          message: 'ACP agent completed without a visible response',
        },
      },
    })
    expect(result.rows.find((row) => row.kind === 'tool')?.status).toBe('failed')
    expect(result.chunks.some((chunk) => chunk.type === 'text-delta')).toBe(false)
  })

  it.each([
    undefined,
    { ...controlOutcome, dshSessionId: 'other-owner' },
    { ...controlOutcome, toolCallId: 'other-call' },
  ])('keeps failed-tool diagnostics without an exactly matching Host proof (%j)', async (proof) => {
    const result = await run({ updates: [deferredWait], controlOutcome: proof })
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_NO_VISIBLE_RESPONSE',
          message:
            'A tool call failed, and the ACP agent ended this turn without a visible response. See the failed step for details.',
        },
      },
    })
  })

  it('does not let a deferred wait conceal another failed tool in the same turn', async () => {
    const result = await run({ updates: [deferredWait, tool('failed')], controlOutcome })
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_NO_VISIBLE_RESPONSE',
          message:
            'A tool call failed, and the ACP agent ended this turn without a visible response. See the failed step for details.',
        },
      },
    })
  })

  it.each([
    [
      'en',
      'A tool call failed, and the ACP agent ended this turn without a visible response. See the failed step for details.',
    ],
    ['zh-CN', '工具调用失败，ACP 智能体结束本轮时未返回可见回复。请查看失败步骤的详情。'],
  ])('explains typed tool failure in %s while preserving the failed turn', async (locale, message) => {
    const result = await run({ locale, updates: [tool('running'), tool('failed', 'Project rule denied this call')] })
    expect(result.finish).toMatchObject({
      reason: { kind: 'error', failure: { code: 'ACP_NO_VISIBLE_RESPONSE', message } },
    })
    expect(result.chunks.some((chunk) => chunk.type === 'text-delta')).toBe(false)
    expect(result.rows.some((row) => row.kind === 'tool' && row.status === 'failed')).toBe(true)
    expect(result.dispatch?.state).toBe('settled')
  })

  const codex = { profileId: 'codex', agentName: '@agentclientprotocol/codex-acp' }

  describe('Codex browser completion', () => {
    const marker = '::browser-complete{title="Checked available browser connections"}'
    const message = (messageId: string | null | undefined, text: string): AcpSessionNotification => ({
      sessionId: 'empty-response-remote',
      update: {
        sessionUpdate: 'agent_message_chunk',
        ...(messageId !== undefined && { messageId }),
        content: { type: 'text', text },
      },
    })

    function replay(chunks: StreamChunk[]) {
      const stream = new AssistantStreamAccumulator()
      chunks.forEach((chunk, time) => stream.push({ time, chunk }))
      const records = stream.snapshot()
      expect([...expandAssistantStream(JSON.parse(JSON.stringify(records)))].map((event) => event.chunk)).toEqual(
        chunks,
      )
      return assembleAssistantStream(records).blocks()
    }

    it.each([
      [null, undefined],
      ['a', undefined],
      [undefined, 'a'],
      ['a', null],
    ] as const)('keeps a split control line hidden across ids %s and %s', async (first, second) => {
      const { chunks, finish } = await run({
        ...codex,
        updates: [message(first, marker.slice(0, 5)), message(second, marker.slice(5))],
      })
      expect(chunks.filter((c) => c.type === 'text-delta')).toEqual([])
      expect(finish).toMatchObject({ reason: { kind: 'error', failure: { code: 'ACP_NO_VISIBLE_RESPONSE' } } })
      expect(replay(chunks)).toEqual([])
    })

    it('binds the first known id to preceding prose and breaks only at a different known id', async () => {
      const { chunks } = await run({
        ...codex,
        updates: [visibleReply('start\n'), message('a', marker + '\n'), message('b', 'end')],
      })
      expect(chunks.filter((c) => c.type === 'text-delta')).toEqual([
        { type: 'text-delta', index: 0, text: 'start\n' },
        { type: 'text-delta', index: 0, text: marker + '\n' },
        { type: 'text-delta', index: 1, text: 'end' },
      ])
      expect(replay(chunks)).toMatchObject([{ text: 'start\n' + marker + '\n' }, { text: 'end' }])
    })

    const plan: AcpSessionNotification = {
      sessionId: 'empty-response-remote',
      update: { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'p', content: 'Check' } },
    }
    const remove: AcpSessionNotification = {
      sessionId: plan.sessionId,
      update: { sessionUpdate: 'plan_removed', planId: 'p' },
    }

    it.each(['replace', 'remove', 'unknown removal', 'earlier turn', 'no result', 'write failure'])(
      'keeps a split marker hidden across plan %s',
      async (scenario) => {
        const root = await mkdtemp(join(tmpdir(), 'acp-codex-plan-'))
        const storage = createAcpSidecar({ root })
        try {
          const applyPlanActivity = storage.applyPlanActivity.bind(storage)
          if (scenario === 'earlier turn') await run({ ...codex, updates: [plan], applyPlanActivity })
          const initial = scenario === 'replace' || scenario === 'remove' ? [plan] : []
          const between = scenario === 'remove' || scenario === 'unknown removal' ? remove : plan
          const { chunks, finish } = await run({
            ...codex,
            // A separately published plan can otherwise answer the turn on its own.
            planProjection: false,
            applyPlanActivity:
              scenario === 'no result'
                ? async () => undefined
                : scenario === 'write failure'
                  ? async () => {
                      throw Error('synthetic failure')
                    }
                  : applyPlanActivity,
            updates: [...initial, message('a', '::bro'), between, message('a', marker.slice(5))],
          })
          expect(chunks.filter((c) => c.type === 'text-delta')).toEqual([])
          expect(replay(chunks)).toEqual([])
          expect(finish).toMatchObject({ reason: { kind: 'error', failure: { code: 'ACP_NO_VISIBLE_RESPONSE' } } })
        } finally {
          await storage.dispose()
          await rm(root, { recursive: true, force: true })
        }
      },
    )

    it.each([
      { before: '::bro', index: 1 },
      { before: 'start\n::bro', index: 1 },
      { before: marker, index: 0 },
    ])('positions an inserted plan after the pending text in $before', async ({ before, index }) => {
      const positions: (number | undefined)[] = []
      const { chunks } = await run({
        ...codex,
        updates: [message('a', before), plan, message('a', 'ok')],
        applyPlanActivity: async (row) => {
          positions.push(row.contentIndex)
          return { activity: { ...row, activitySeq: 1, revisionSeq: 1 }, inserted: true }
        },
      })
      expect(positions).toEqual([index])
      expect(chunks.filter((c) => c.type === 'text-delta').at(-1)).toEqual({ type: 'text-delta', index, text: 'ok' })
      expect(replay(chunks)).toMatchObject(index ? [{ text: before }, { text: 'ok' }] : [{ text: 'ok' }])
    })

    it('does not count separate marker-only messages as an answer', async () => {
      const { chunks, finish } = await run({ ...codex, updates: [message('a', marker), message('b', marker)] })
      expect(finish).toMatchObject({ reason: { kind: 'error', failure: { code: 'ACP_NO_VISIBLE_RESPONSE' } } })
      expect(replay(chunks)).toEqual([])
    })

    it('retains the last known id and never joins fragments across different messages', async () => {
      for (const gap of [[], [message(undefined, 'b')]]) {
        const cut = 2 + gap.length
        const { chunks, finish } = await run({
          ...codex,
          updates: [message('a', '::'), ...gap, message('b', marker.slice(cut))],
        })
        expect(finish).toMatchObject({ reason: { kind: 'stop' } })
        expect(chunks.filter((c) => c.type === 'text-delta')).toEqual([
          { type: 'text-delta', index: 0, text: marker.slice(0, cut) },
          { type: 'text-delta', index: 1, text: marker.slice(cut) },
        ])
        expect(replay(chunks)).toMatchObject([{ text: marker.slice(0, cut) }, { text: marker.slice(cut) }])
      }
    })

    it('keeps the two progress messages in live, assembled and replayed output', async () => {
      for (const parts of [[marker], [...marker]]) {
        const { chunks, finish } = await run({
          ...codex,
          updates: [message('a', 'Checking.'), ...parts.map((part) => message('b', part)), message('c', 'Ready.')],
        })
        expect(finish).toMatchObject({ reason: { kind: 'stop' } })
        expect(chunks.filter((c) => c.type === 'text-delta')).toEqual([
          { type: 'text-delta', index: 0, text: 'Checking.' },
          { type: 'text-delta', index: 1, text: 'Ready.' },
        ])
        expect(replay(chunks)).toMatchObject([
          { type: 'text', text: 'Checking.' },
          { type: 'text', text: 'Ready.' },
        ])
      }
    })

    it('does not count a split marker or its surrounding whitespace as an answer', async () => {
      const { chunks, finish } = await run({ ...codex, updates: [...('\n  ' + marker + '\r\n\n')].map(visibleReply) })
      expect(chunks.filter((c) => c.type === 'text-delta')).toEqual([])
      expect(finish).toMatchObject({ reason: { kind: 'error', failure: { code: 'ACP_NO_VISIBLE_RESPONSE' } } })
    })

    it('keeps a literal prefix when an id first arrives mid-line', async () => {
      const { chunks } = await run({ ...codex, updates: [visibleReply(marker), message('end', ' is a literal.')] })
      expect(replay(chunks)).toMatchObject([{ text: marker + ' is a literal.' }])
    })

    it('keeps tool content and flushes incomplete prefixes before the next block', async () => {
      const { chunks, rows } = await run({
        ...codex,
        updates: [visibleReply('::bro'), tool('completed', marker), message('control', marker), message('end', 'Done')],
      })
      expect(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text)).toEqual(['::bro', 'Done'])
      expect(rows).toContainEqual(
        expect.objectContaining({
          kind: 'tool',
          status: 'completed',
          contentIndex: 1,
          rawDetail: expect.stringContaining('::browser-complete'),
        }),
      )
    })

    it.each([
      { sessionUpdate: 'plan', entries: [{ content: 'Check', priority: 'low', status: 'in_progress' }] },
      {
        sessionUpdate: 'subagent_spawned',
        subagentSessionId: 'child',
        name: 'Research',
        task: 'Check',
        capabilities: {},
      },
    ])('flushes text before a new $sessionUpdate activity', async (update) => {
      const event = { sessionId: 'empty-response-remote', update } as AcpSessionNotification
      const { chunks, rows } = await run({ ...codex, updates: [visibleReply('::bro'), event, visibleReply('ok')] })
      expect(rows[0]?.contentIndex).toBe(1)
      expect(chunks.filter((c) => c.type === 'text-delta')).toEqual([
        { type: 'text-delta', index: 0, text: '::bro' },
        { type: 'text-delta', index: 1, text: 'ok' },
      ])
    })

    it('does not flush on a late tool detail or an already queued plan', async () => {
      const plan: AcpSessionNotification = {
        sessionId: 'empty-response-remote',
        update: { sessionUpdate: 'plan', entries: [] },
      }
      const detail: AcpSessionNotification = {
        sessionId: plan.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'isolated-write',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'result' } }],
        },
      }
      const { chunks } = await run({
        ...codex,
        updates: [
          plan,
          tool('in_progress'),
          message('control', '::bro'),
          plan,
          detail,
          visibleReply(marker.slice(5)),
          message('end', 'ok'),
        ],
      })
      expect(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text)).toEqual(['ok'])
    })

    it.each(['antigravity', 'claude', 'codebuddy', 'codex'])(
      'leaves unverified %s text untouched',
      async (profileId) => {
        const { chunks, finish } = await run({ profileId, updates: [visibleReply(marker)] })
        expect(finish).toMatchObject({ reason: { kind: 'stop' } })
        expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: marker })
      },
    )

    it('requires the live Codex peer and ignores foreign sessions', async () => {
      const { chunks, finish } = await run({ ...codex, agentName: 'other', updates: [visibleReply(marker)] })
      expect(finish).toMatchObject({ reason: { kind: 'stop' } })
      expect(replay(chunks)).toMatchObject([{ text: marker }])
      const parent = await run({
        ...codex,
        updates: [
          visibleReply('::bro'),
          { ...visibleReply('foreign'), sessionId: 'other' },
          visibleReply(marker.slice(5)),
        ],
      })
      expect(replay(parent.chunks)).toEqual([])
    })

    const same = (text: string) => message('shared', text)
    const start = (text: string) => [message('first', 'Ready'), same(text)]
    const suffix = ' is literal.'
    const rest = marker.slice(5)
    const deltas = (chunks: StreamChunk[]) =>
      chunks.filter((c) => c.type === 'text-delta').map((c) => [c.index, c.text])

    it.each([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } },
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'resource_link', uri: 'file:///example', name: 'example' },
      },
    ] as const)('settles a prefix before $sessionUpdate and starts a fresh message', async (update) => {
      const { chunks } = await run({
        ...codex,
        updates: [same('::bro'), { sessionId: plan.sessionId, update }, same(marker), message('end', 'Done')],
      })
      expect(chunks[0]).toEqual({ type: 'text-delta', index: 0, text: '::bro' })
      expect(chunks).toContainEqual({ type: 'text-delta', index: 2, text: 'Done' })
      expect(replay(chunks)).toHaveLength(3)
    })

    it('settles a partial message once on cancellation and prompt failure', async () => {
      const cancelled = await run({ ...codex, updates: [same('::bro')], stopReason: 'cancelled' })
      expect(deltas(cancelled.chunks)).toEqual([[0, '::bro']])
      const received: StreamChunk[] = []
      await expect(
        run({
          ...codex,
          updates: [same('::bro')],
          received,
          rejection: new AcpClientError('protocol-error', 'failed'),
        }),
      ).rejects.toThrow()
      expect(deltas(received)).toEqual([[0, '::bro']])
    })

    it('binds queued pre-dispatch and pre-ACK activities to their own anchors', async () => {
      const rowsAtDispatch: AcpActivityInput[] = []
      const { rows, chunks } = await run({
        ...codex,
        updates: start('::bro'),
        beforeDispatch: [plan],
        steeredUpdates: [same('after'), tool('completed')],
        applyPlanActivity: async (row) => {
          rowsAtDispatch.push(row)
          return { activity: { ...row, activitySeq: 1, revisionSeq: 1 }, inserted: true }
        },
      })
      expect(deltas(chunks)).toEqual([
        [0, 'Ready'],
        [1, '::bro'],
        [2, 'after'],
      ])
      expect(rowsAtDispatch).toMatchObject([{ contentIndex: 2 }])
      expect(rows[0]?.promptAnchorMessageId).not.toBe(rowsAtDispatch[0]?.promptAnchorMessageId)
      expect(rows[0]?.contentIndex).toBe(2)
    })

    it.each([
      { before: marker, tail: suffix, expected: [marker + suffix, 'Next'] },
      { before: '::bro', tail: rest, expected: ['Next'] },
    ])('keeps pre-dispatch continuations with $before', async ({ before, tail, expected }) => {
      const { chunks } = await run({
        ...codex,
        updates: start(before),
        beforeDispatch: [same(tail)],
        steeredUpdates: [same('Next')],
      })
      expect(deltas(chunks)).toEqual([[0, 'Ready'], ...expected.map((text, i) => [i + 1, text])])
      expect(replay(chunks)).toMatchObject(['Ready', ...expected].map((text) => ({ text })))
    })

    it.each([
      { before: '::bro', after: rest, expected: ['::bro', rest] },
      { before: marker, after: suffix, expected: [suffix] },
      { before: 'old', after: marker, expected: ['old'] },
    ])('splits the same id at accepted dispatch after $before', async ({ before, after, expected }) => {
      const { chunks } = await run({ ...codex, updates: start(before), steeredUpdates: [same(after)] })
      expect(deltas(chunks)).toEqual([[0, 'Ready'], ...expected.map((text, i) => [i + 1, text])])
      expect(replay(chunks)).toMatchObject(['Ready', ...expected].map((text) => ({ text })))
    })

    it.each(['declined', 'undispatched'] as const)(
      'continues the old message once when steering is %s',
      async (steering) => {
        for (const [before, after, expected] of [
          [marker, suffix, [marker + suffix]],
          ['::bro', rest, []],
          ['old', marker, ['old', marker]],
        ] as const) {
          const continuation = [same(after)]
          const { chunks } = await run({
            ...codex,
            updates: start(before),
            steering,
            beforeDispatch: steering === 'undispatched' ? continuation : [],
            steeredUpdates: steering === 'declined' ? continuation : [],
          })
          expect(deltas(chunks).map(([, text]) => text)).toEqual(['Ready', ...expected, 'replacement'])
          if (expected.length === 2) expect(deltas(chunks)[1]?.[0]).toBe(deltas(chunks)[2]?.[0])
        }
      },
    )

    it.each([
      { profileId: 'claude', agentName: '@agentclientprotocol/claude-agent-acp' },
      { profileId: 'codex', agentName: 'other' },
      { profileId: 'codex' },
    ])('does not replay a queued tail after a failed drain for $profileId ($agentName)', async (peer) => {
      const received: StreamChunk[] = []
      await expect(
        run({
          ...peer,
          updates: [visibleReply('Ready')],
          steering: 'declined',
          steeredUpdates: [visibleReply('queued tail')],
          abortError: new AcpClientError('protocol-error', 'fixture abort'),
          received,
        }),
      ).rejects.toMatchObject({ code: 'ACP_PROTOCOL_ERROR' })
      expect(received).toEqual([{ type: 'text-delta', index: 0, text: 'Ready' }])
    })

    it.each(['declined', 'disconnected'] as const)(
      'preserves the queued answer on steering failure (%s)',
      async (steering) => {
        const received: StreamChunk[] = []
        const declined = steering === 'declined'
        await expect(
          run({
            ...codex,
            updates: start(marker),
            steering,
            steeredUpdates: [same(suffix), message('b', 'last')],
            ...(declined && { abortError: new AcpClientError('protocol-error', 'fixture abort') }),
            received,
          }),
        ).rejects.toMatchObject({ code: declined ? 'ACP_PROTOCOL_ERROR' : 'ACP_STEERING_FAILED' })
        const expected = declined ? ['Ready', marker + suffix, 'last'] : ['Ready', marker, suffix, 'last']
        expect(deltas(received)).toEqual(expected.map((text, index) => [index, text]))
        expect(received.some((chunk) => chunk.type === 'finish')).toBe(false)
        expect(replay(received)).toMatchObject(expected.map((text) => ({ text })))
      },
    )

    it('projects declined activities under the old anchor after rejoining a split marker', async () => {
      const plans: AcpActivityInput[] = []
      const nextPlan: AcpSessionNotification = {
        sessionId: plan.sessionId,
        update: { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'next', content: 'Continue' } },
      }
      const { rows, chunks } = await run({
        ...codex,
        updates: [visibleReply('Ready'), plan, same('::bro')],
        steering: 'declined',
        steeredUpdates: [same(rest), nextPlan, tool('completed'), same('ok')],
        applyPlanActivity: async (row) => {
          plans.push(row)
          return { activity: { ...row, activitySeq: plans.length, revisionSeq: 1 }, inserted: true }
        },
      })
      expect(deltas(chunks).map(([, text]) => text)).toEqual(['Ready', 'ok', 'replacement'])
      expect(plans).toHaveLength(2)
      const location = { promptAnchorMessageId: plans[0]!.promptAnchorMessageId, contentIndex: 1 }
      expect([plans[1], rows.find((row) => row.kind === 'tool')]).toMatchObject([location, location])
    })

    it.each(['terminal', 'lost'] as const)('delivers both sides literally on %s before ACK', async (steering) => {
      const received: StreamChunk[] = []
      const result = run({ ...codex, updates: start(marker), steering, steeredUpdates: [same(marker)], received })
      if (steering === 'lost') await expect(result).rejects.toMatchObject({ code: 'ACP_STEERING_FAILED' })
      else await result
      expect(deltas(received)).toEqual([
        [0, 'Ready'],
        [1, marker],
        [2, marker],
      ])
      expect(replay(received)).toMatchObject([{ text: 'Ready' }, { text: marker }, { text: marker }])
    })
  })

  // The two notifications match the standard (non-AIR) Guardian reporter in codex-acp 2.7 and 2.14.
  function guardian(reviewId: string, overrides: Record<string, unknown> = {}): AcpSessionNotification[] {
    const sessionId = 'empty-response-remote'
    const toolCallId = `guardian_assessment:${reviewId}`
    const ids = { threadId: sessionId, turnId: 'current', reviewId, ...overrides }
    return [
      {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: 'Guardian Review',
          kind: 'think',
          status: 'in_progress',
          rawInput: { ...ids, reviewId, review: { status: 'inProgress' } },
        },
      },
      {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'failed',
          rawOutput: { ...ids, review: { status: 'denied', rationale: 'private reasoning' }, ...overrides },
        },
      },
    ]
  }

  const repeated = [...guardian('a'), ...guardian('b')]
  const limit = "Automatic approval review failed: You've hit your usage limit."
  const denied = (id: string, rationale: string) =>
    guardian(id, {
      review: { status: 'denied', riskLevel: null, userAuthorization: null, rationale },
    })
  const withLimit = [...denied('a', limit + ' Try again at 18:42.'), ...denied('b', limit + ' Try again at 18:42.')]
  const metadataWarning =
    'Warning: Model metadata for `gpt-5.4` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.\n\n'
  const warning = visibleReply(metadataWarning)

  it('preserves a fragmented Codex diagnostic without counting it as the answer after failed reviews', async () => {
    const result = await run({
      ...codex,
      locale: 'zh-CN',
      updates: [
        ...Array.from(metadataWarning, visibleReply),
        ...withLimit,
        { ...visibleReply('Done'), sessionId: 'child' },
        visibleReply('  '),
      ],
    })
    expect(
      result.chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.text)
        .join(''),
    ).toBe(metadataWarning + '  ')
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_NO_VISIBLE_RESPONSE',
          message: 'Codex 自动审批提示额度已用完。请在 18:42 重试。\nCodex 缺少该模型的描述信息，已使用默认值。',
        },
      },
    })
    expect(result.dispatch?.state).toBe('settled')
    const alone = await run({ ...codex, updates: [warning] })
    expect(alone.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_NO_VISIBLE_RESPONSE',
          message:
            'ACP agent completed without a visible response\nCodex used default values because information about this model was unavailable.',
        },
      },
    })
  })

  it('does not discard answers, delivered results or a more specific outcome alongside a warning', async () => {
    const updates = [warning, ...withLimit]
    const image: AcpSessionNotification = {
      sessionId: warning.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'AAAA', mimeType: 'image/png' } },
    }
    for (const scenario of [
      { updates: [...updates, visibleReply('Done')] },
      { updates: [visibleReply('Done'), ...updates] },
      { updates: [...updates, image] },
      { updates, hostToolSucceeded: true },
      { updates: [visibleReply('Quoted: ' + metadataWarning)] },
      { updates: [visibleReply(metadataWarning + 'Please check the configuration.')] },
      { updates: [visibleReply(metadataWarning.replace('issues.', 'errors.'))] },
      { updates: [visibleReply(metadataWarning.slice(0, 8)), tool('failed'), visibleReply(metadataWarning.slice(8))] },
      { updates: [{ ...warning, update: { ...warning.update, messageId: 'answer' } }] },
      { updates: [warning], agentName: 'another' },
      ...['claude', 'devin', 'opencode', 'antigravity', 'codebuddy'].map((profileId) => ({
        profileId,
        updates: [warning],
      })),
    ]) {
      expect((await run({ ...codex, ...scenario })).finish).toMatchObject({ reason: { kind: 'stop' } })
    }
    const cancelled = await run({ ...codex, updates, stopReason: 'cancelled' })
    expect(cancelled.finish).toMatchObject({ reason: { kind: 'aborted' } })
    const refused = await run({ ...codex, updates, stopReason: 'refusal' })
    expect(refused.finish).toMatchObject({ reason: { kind: 'error', failure: { code: 'ACP_REFUSAL' } } })
  })

  it('tags only observed, same-session Codex review failures for live quota feedback', async () => {
    const result = await run({ ...codex, updates: withLimit })
    const hints = result.rows.flatMap((row) => row.display?.codexReviewLimit ?? [])
    expect(hints).toEqual([
      { group: 1, retryAt: '18:42' },
      { group: 1, retryAt: '18:42' },
    ])
    for (const options of [
      { updates: withLimit, agentName: 'another' },
      { updates: repeated },
      { updates: withLimit.slice(1, 2) },
      { updates: guardian('c', { threadId: 'elsewhere', review: { status: 'denied', rationale: limit } }) },
    ]) {
      const other = await run({ ...codex, ...options })
      expect(other.rows.some((row) => row.display?.codexReviewLimit)).toBe(false)
    }
  })

  it('uses the reported clock for a live review but gives a specific final failure precedence', async () => {
    const message = 'Automatic approval review failed: You’ve hit your usage limit. Try again at 3:09 PM.'
    const turn = { ...codex, updates: [...denied('a', message), ...denied('b', message)], locale: 'zh' }
    const result = await run(turn)
    expect(result.rows.flatMap((row) => row.display?.codexReviewLimit?.retryAt ?? [])).toEqual(['3:09 PM', '3:09 PM'])
    expect(result.finish).toMatchObject({
      reason: { failure: { message: 'Codex 自动审批提示额度已用完。请在 3:09 PM 重试。' } },
    })
    const rejection = new AcpClientError('protocol-error', 'private', {
      cause: RequestError.internalError({ codexErrorInfo: 'sandboxError', message: 'Codex turn failed.' }),
    })
    await expect(run({ ...turn, rejection })).rejects.toMatchObject({
      failure: { code: 'ACP_PROTOCOL_ERROR', message: 'Codex 沙箱执行失败。请检查执行环境和权限。' },
    })
  })

  const unknownZh = '部分操作未通过 Codex 自动审批。请展开本轮失败的步骤查看详情。'
  const unknownEn = 'Some actions did not pass Codex auto-review. Expand the failed steps for details.'
  it.each([
    ['en', undefined, unknownEn],
    ['zh-CN', { message: 'Authorization: Bearer private' }, unknownZh],
  ] as const)('explains an opaque error after repeated Guardian denials in %s', async (locale, data, message) => {
    const rejection = new AcpClientError('protocol-error', 'private', { cause: RequestError.internalError(data) })
    await expect(run({ ...codex, updates: repeated, rejection, locale })).rejects.toMatchObject({
      failure: { code: 'ACP_PROTOCOL_ERROR', message },
    })
  })

  it('explains a reported review limit without changing the turn outcome or copying the rationale', async () => {
    const result = await run({ ...codex, updates: withLimit, locale: 'zh-CN' })
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_NO_VISIBLE_RESPONSE',
          message: 'Codex 自动审批提示额度已用完。请在 18:42 重试。',
        },
      },
    })
    const rejection = new AcpClientError('protocol-error', 'private', {
      cause: RequestError.internalError({ message: 'Codex turn failed.' }),
    })
    await expect(run({ ...codex, updates: withLimit, rejection })).rejects.toMatchObject({
      failure: {
        code: 'ACP_PROTOCOL_ERROR',
        message: 'Codex auto-review reported that your usage limit was reached. Try again at 18:42.',
      },
    })
    const secret = limit + ' See https://example.invalid/private or try again at 18:42.'
    const mixed = await run({
      ...codex,
      locale: 'zh',
      updates: [...denied('a', limit + ' Try again at 18:42.'), ...denied('b', limit + ' Try again at 21:30.')],
    })
    expect(mixed.finish).toMatchObject({
      reason: { failure: { message: 'Codex 自动审批提示额度已用完。请在「套餐与额度」或 Codex 中查看用量。' } },
    })
    await expect(
      run({ ...codex, updates: [...denied('a', secret), ...denied('b', secret)], rejection, locale: 'zh' }),
    ).rejects.toMatchObject({
      failure: { message: 'Codex 自动审批提示额度已用完。请在「套餐与额度」或 Codex 中查看用量。' },
    })
  })

  it('shows the retry time for repeated approval failures, except when the final failure has a separate cause', async () => {
    const long =
      limit +
      ' Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Jan 9th, 2030 10:00 AM.'
    const updates = [...denied('a', long), ...denied('b', long)]
    const fail = (info: string, providerCode?: 'ACP_MODEL_UNAVAILABLE') =>
      run({
        ...codex,
        updates,
        locale: 'zh',
        rejection: new AcpClientError('protocol-error', 'rejected', {
          cause: RequestError.internalError({ codexErrorInfo: info, message: 'Codex turn failed.' }),
          ...(providerCode && { providerCode }),
        }),
      })
    await expect(fail('tooManyDenials')).rejects.toMatchObject({
      failure: { message: 'Codex 自动审批提示额度已用完。请在 Jan 9th, 2030 10:00 AM 重试。' },
    })
    await expect(fail('modelNotFound', 'ACP_MODEL_UNAVAILABLE')).rejects.toMatchObject({
      failure: { message: '当前模型不可用，请选择其他模型。' },
    })
  })

  it('does not infer usage limits from quoted, mixed, or unrelated review text', async () => {
    for (const updates of [
      [...denied('a', 'Quoted: ' + limit), ...denied('b', 'Quoted: ' + limit)],
      [...denied('a', limit), ...guardian('b')],
      [...denied('a', limit), ...guardian('b', { turnId: 'previous' }), ...guardian('c')],
    ]) {
      const result = await run({ ...codex, updates, locale: 'zh' })
      expect(result.finish).toMatchObject({ reason: { failure: { message: unknownZh } } })
    }
  })

  it('recovers only the matching final Codex notice when additionalDetails displaced the retry clock', async () => {
    const notice = "You've hit your usage limit. Try again at 18:42.\n\n"
    const fail = (text: string, detail = 'Additional detail.') =>
      run({
        ...codex,
        locale: 'zh',
        updates: [visibleReply(text)],
        rejection: new AcpClientError('resource-exhausted', 'limit', {
          cause: RequestError.internalError({
            codexErrorInfo: 'usageLimitExceeded',
            message: detail,
            additionalDetails: detail,
          }),
        }),
      })
    await expect(fail(notice)).rejects.toMatchObject({
      failure: { message: 'Codex 额度已用完。请在 18:42 重试。Additional detail.' },
    })
    await expect(fail(notice, 'Try again at 21:30.')).rejects.toMatchObject({
      failure: { message: 'Codex 额度已用完。请在 21:30 重试。' },
    })
    for (const text of ['Quoted: ' + notice, notice + 'private', notice.replace('18:42', '24:01')]) {
      await expect(fail(text)).rejects.toMatchObject({ failure: { message: 'Codex 额度已用完。Additional detail.' } })
    }
  })

  it('identifies only verified CodeBuddy provider errors inside refusals and keeps the turn skipped', async () => {
    const options = {
      profileId: 'codebuddy',
      agentName: 'codebuddy-code',
      locale: 'zh',
      stopReason: 'refusal' as const,
      metadata: {
        'codebuddy.ai/errorMessage': JSON.stringify({
          code: -32003,
          message: 'Quota exceeded: private',
          data: { category: 'quota', code: 14022 },
        }),
      },
    }
    const result = await run(options)
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_RESOURCE_EXHAUSTED',
          message: '部门共享额度已用完。如需调整，请联系管理员。继续对话时，Agent 会跳过本轮内容。',
        },
      },
    })
    for (const mismatch of [
      { agentName: 'other' },
      { metadata: { ...options.metadata, 'codebuddy.ai/finishReason': 'content_filter' } },
    ])
      expect((await run({ ...options, ...mismatch })).finish).toMatchObject({
        reason: { failure: { code: 'ACP_REFUSAL' } },
      })
  })

  it('prefers the actual turn error and retry time over the approval explanation', async () => {
    const withoutTime = new AcpClientError('resource-exhausted', 'limit', {
      cause: RequestError.internalError({ codexErrorInfo: 'usageLimitExceeded', message: 'Usage limit reached.' }),
    })
    await expect(run({ ...codex, updates: withLimit, rejection: withoutTime, locale: 'zh' })).rejects.toMatchObject({
      failure: { message: 'Codex 额度已用完。自动审批提示可在 18:42 重试。' },
    })
    const budget = new AcpClientError('resource-exhausted', 'limit', {
      cause: RequestError.internalError({ codexErrorInfo: 'sessionBudgetExceeded' }),
    })
    await expect(run({ ...codex, updates: withLimit, rejection: budget, locale: 'zh' })).rejects.toMatchObject({
      failure: { message: '本次会话的预算已用完。请检查会话预算。' },
    })
    const rejection = new AcpClientError('resource-exhausted', 'limit', {
      cause: new RequestError(-32003, "You've hit your usage limit. Try again at 20:30."),
    })
    await expect(run({ ...codex, updates: withLimit, rejection, locale: 'zh' })).rejects.toMatchObject({
      failure: { code: 'ACP_RESOURCE_EXHAUSTED', message: 'Codex 额度已用完。请在 20:30 重试。' },
    })
    const error = new AcpClientError('protocol-error', 'private', {
      cause: RequestError.internalError({ message: 'Codex turn failed.', additionalDetails: 'The model is offline.' }),
    })
    await expect(run({ ...codex, updates: withLimit, rejection: error })).rejects.toMatchObject({
      failure: { message: 'The model is offline.' },
    })
  })

  it('keeps specific errors and requires two independent denials for the internal-error hint', async () => {
    const reject = (cause: RequestError, updates = repeated) =>
      run({ ...codex, updates, rejection: new AcpClientError('protocol-error', 'rejected', { cause }) })
    const generic = 'The Agent could not complete this request.'
    await expect(
      reject(RequestError.internalError({ additionalDetails: 'Try again at 18:42.' })),
    ).rejects.toMatchObject({
      failure: { code: 'ACP_PROTOCOL_ERROR', message: 'Try again at 18:42.' },
    })
    await expect(reject(RequestError.internalError(), guardian('once'))).rejects.toMatchObject({
      failure: { code: 'ACP_PROTOCOL_ERROR', message: generic },
    })
    await expect(reject(new RequestError(-32602, 'Internal error'))).rejects.toMatchObject({
      failure: { code: 'ACP_PROTOCOL_ERROR', message: generic },
    })
    const rejection = new AcpClientError('resource-exhausted', 'limit', {
      cause: RequestError.internalError({ codexErrorInfo: 'usageLimitExceeded', retryAfterMs: 2000 }),
    })
    await expect(run({ ...codex, updates: repeated, rejection })).rejects.toMatchObject({
      failure: {
        code: 'ACP_RESOURCE_EXHAUSTED',
        message: 'You’ve reached your Codex usage limit. Retry in 2 s.',
      },
    })
  })

  it.each([
    ['en', unknownEn],
    ['zh-CN', unknownZh],
  ])('explains repeated Guardian denials in %s without guessing why', async (locale, hint) => {
    const result = await run({ ...codex, updates: repeated, locale })
    expect(result.finish).toMatchObject({
      reason: { kind: 'error', failure: { code: 'ACP_NO_VISIBLE_RESPONSE', message: expect.stringContaining(hint) } },
    })
    expect(JSON.stringify(result.finish)).not.toMatch(/private reasoning|quota|额度/)
    expect(result.dispatch?.state).toBe('settled')
  })

  it.each([
    { label: 'another peer', agentName: 'other', updates: repeated },
    { label: 'another runtime', profileId: 'devin', updates: repeated },
    { label: 'duplicate review', updates: [...guardian('a'), ...guardian('a')] },
    { label: 'late completion', updates: [...guardian('a'), ...guardian('b').slice(1)] },
    {
      label: 'different prompt anchor',
      updates: [
        ...guardian('a'),
        {
          sessionId: 'empty-response-remote',
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking.' } },
        } as AcpSessionNotification,
      ],
      steeredUpdates: guardian('b'),
    },
    { label: 'different turn', updates: [...guardian('a'), ...guardian('b', { turnId: 'previous' })] },
    { label: 'foreign thread', updates: [...guardian('a'), ...guardian('b', { threadId: 'child' })] },
    { label: 'conflicting ID', updates: [...guardian('a'), ...guardian('b', { reviewId: 'other' })] },
    { label: 'timeout', updates: [...guardian('a'), ...guardian('b', { review: { status: 'timedOut' } })] },
    { label: 'quoted denial', updates: [...guardian('a'), tool('failed', 'Guardian Review Status: Denied')] },
  ])('does not attribute repeated Guardian denials to $label', async ({ label: _, ...options }) => {
    const result = await run({ ...codex, ...options })
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: { code: 'ACP_NO_VISIBLE_RESPONSE', message: expect.stringContaining('A tool call failed') },
      },
    })
  })

  it('keeps a real response or a more specific stop reason after Guardian denials', async () => {
    const answered = await run({ ...codex, updates: [...repeated, visibleReply('I could not run the operation.')] })
    expect(answered.finish).toMatchObject({ reason: { kind: 'stop' } })
    const refused = await run({ ...codex, updates: repeated, stopReason: 'refusal' })
    expect(refused.finish).toMatchObject({ reason: { kind: 'error', failure: { code: 'ACP_REFUSAL' } } })
    const cancelled = await run({ ...codex, updates: repeated, stopReason: 'cancelled' })
    expect(cancelled.finish).toMatchObject({ reason: { kind: 'aborted', failure: { code: 'ACP_ABORTED' } } })
  })

  it.each(['completed', 'running', 'cancelled'])(
    'does not infer failure from deny words on a %s tool',
    async (status) => {
      const result = await run({ updates: [tool(status, 'Denied failed error permission policy')] })
      expect(result.finish).toMatchObject({
        reason: {
          kind: 'error',
          failure: {
            code: 'ACP_NO_VISIBLE_RESPONSE',
            message: 'ACP agent completed without a visible response',
          },
        },
      })
    },
  )

  it('does not use a different ACP session tool failure as root-turn evidence', async () => {
    const result = await run({ updates: [{ ...tool('failed'), sessionId: 'another-remote' }] })
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_NO_VISIBLE_RESPONSE',
          message: 'ACP agent completed without a visible response',
        },
      },
    })
  })

  it('localizes an empty response without inventing a failed operation', async () => {
    const result = await run({ locale: 'zh-CN' })
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_NO_VISIBLE_RESPONSE',
          message: 'ACP 智能体结束本轮时未返回可见回复。',
        },
      },
    })
  })

  it('keeps locale lookup failure presentation-only', async () => {
    const result = await run({ localeFails: true, updates: [tool('failed')] })
    expect(result.finish).toMatchObject({
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_NO_VISIBLE_RESPONSE',
          message:
            'A tool call failed, and the ACP agent ended this turn without a visible response. See the failed step for details.',
        },
      },
    })
    expect(result.dispatch?.state).toBe('settled')
  })

  it('keeps the existing successful Host tool-result completion', async () => {
    const result = await run({ updates: [tool('failed')], hostToolSucceeded: true })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
  })

  it.each([
    ['cancelled', 'aborted', 'ACP_ABORTED'],
    ['refusal', 'error', 'ACP_REFUSAL'],
    ['max_turn_requests', 'error', 'ACP_MAX_TURN_REQUESTS'],
    ['max_tokens', 'max-tokens', undefined],
  ] as const)('preserves %s after a failed tool', async (stopReason, kind, code) => {
    const result = await run({ updates: [tool('failed')], stopReason })
    expect(result.finish).toMatchObject({ reason: { kind, ...(code === undefined ? {} : { failure: { code } }) } })
  })

  it('retains an actual assistant explanation after denial', async () => {
    const result = await run({
      updates: [
        tool('failed'),
        {
          sessionId: 'empty-response-remote',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'The project rule denied this write.' },
          },
        },
      ],
    })
    expect(result.finish).toMatchObject({ reason: { kind: 'stop' } })
    expect(result.chunks.filter((chunk) => chunk.type === 'text-delta')).toEqual([
      expect.objectContaining({ text: 'The project rule denied this write.' }),
    ])
  })
})
