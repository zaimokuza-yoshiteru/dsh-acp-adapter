import { describe, expect, it } from 'vitest'
import { ExternalDelegationNormalizer } from '../../../src/domain/subagent/external-delegation.ts'

describe('external delegation normalizer', () => {
  it('normalizes a complete live Devin lifecycle and rejects completion without its start', () => {
    const normalizer = new ExternalDelegationNormalizer('devin')
    expect(
      normalizer.accept(
        {
          toolCallId: 'tool-1',
          _meta: { 'cognition.ai/subagent_completed': { agentId: 'child-1', success: true, summary: 'done' } },
        },
        20,
      ),
    ).toBeUndefined()
    normalizer.accept(
      {
        toolCallId: 'tool-1',
        _meta: { 'cognition.ai/subagent_started': { agentId: 'child-1', title: 'Research', task: 'Find it' } },
      },
      100,
    )
    expect(
      normalizer.accept(
        {
          toolCallId: 'tool-1',
          _meta: { 'cognition.ai/subagent_completed': { agentId: 'child-1', success: true, summary: 'done' } },
        },
        250,
      ),
    ).toMatchObject({
      profileKind: 'devin',
      vendorDelegationKey: 'child-1',
      projectionEligible: true,
      task: { text: 'Find it', source: 'vendor-meta' },
      result: { text: 'done', completeness: 'summary' },
      timing: { observedStartedAt: 100, observedCompletedAt: 250 },
    })
  })

  it('exposes an exact-source live fact and keeps tracking after the source tool ends', () => {
    const normalizer = new ExternalDelegationNormalizer('devin')
    normalizer.accept(
      {
        toolCallId: 'tool-live',
        _meta: { 'cognition.ai/subagent_started': { agentId: 'child-live', title: 'Research', task: 'Find it' } },
      },
      100,
    )
    expect(normalizer.liveForToolCall('tool-live')).toEqual([
      {
        profileKind: 'devin',
        vendorDelegationKey: 'child-live',
        vendorChildId: 'child-live',
        sourceToolCallId: 'tool-live',
        label: 'Research',
        status: 'running',
        observedStartedAt: 100,
        observedAt: 100,
      },
    ])
    expect(normalizer.resolveToolCall('tool-live', 'cancelled', 200)).toMatchObject([
      {
        vendorChildId: 'child-live',
        sourceToolCallId: 'tool-live',
        status: 'unfinished',
        sourceToolStatus: 'cancelled',
      },
    ])
    expect(normalizer.liveForToolCall('tool-live')).toMatchObject([{ status: 'running' }])
    expect(
      normalizer.accept(
        {
          toolCallId: 'tool-live',
          _meta: { 'cognition.ai/subagent_completed': { agentId: 'child-live', summary: 'done', success: true } },
        },
        300,
      ),
    ).toMatchObject({ status: 'completed', sourceToolCallId: 'tool-live', vendorChildId: 'child-live' })
    expect(normalizer.liveForToolCall('tool-live')).toEqual([])
  })

  it('emits a late child terminal only once after a completed source tool call', () => {
    const normalizer = new ExternalDelegationNormalizer('devin')
    normalizer.accept(
      {
        toolCallId: 'tool-late',
        _meta: { 'cognition.ai/subagent_started': { agentId: 'child-late', title: 'Research', task: 'Find it' } },
      },
      10,
    )
    expect(normalizer.resolveToolCall('tool-late', 'completed', 20)).toMatchObject([
      { status: 'unfinished', sourceToolStatus: 'completed' },
    ])
    expect(
      normalizer.accept(
        {
          toolCallId: 'tool-late',
          _meta: { 'cognition.ai/subagent_completed': { agentId: 'child-late', summary: 'done', success: true } },
        },
        30,
      ),
    ).toMatchObject({ status: 'completed', sourceToolCallId: 'tool-late' })
    expect(
      normalizer.accept(
        {
          toolCallId: 'tool-late',
          _meta: { 'cognition.ai/subagent_completed': { agentId: 'child-late', summary: 'done', success: true } },
        },
        40,
      ),
    ).toBeUndefined()
  })

  it('bounds pending external lifecycle tracking and clears unfinished children at prompt end', () => {
    const normalizer = new ExternalDelegationNormalizer('devin')
    for (let index = 0; index < 70; index += 1) {
      normalizer.accept(
        {
          toolCallId: `tool-${index}`,
          _meta: {
            'cognition.ai/subagent_started': {
              agentId: `child-${index}`,
              title: 'Research',
              task: 'Find it',
            },
          },
        },
        index,
      )
    }
    expect(normalizer.liveForToolCall('tool-0')).toHaveLength(1)
    expect(normalizer.liveForToolCall('tool-69')).toEqual([])
    expect(normalizer.finishPrompt(100)).toHaveLength(64)
    expect(normalizer.finishPrompt(101)).toEqual([])
  })

  it('accepts an explicit failed child terminal without inventing a result', () => {
    const normalizer = new ExternalDelegationNormalizer('devin')
    normalizer.accept(
      {
        toolCallId: 'tool-failed',
        _meta: { 'cognition.ai/subagent_started': { agentId: 'child-failed', title: 'Research', task: 'Find it' } },
      },
      10,
    )
    expect(
      normalizer.accept(
        {
          toolCallId: 'tool-failed',
          _meta: { 'cognition.ai/subagent_completed': { agentId: 'child-failed', success: false } },
        },
        20,
      ),
    ).toMatchObject({ status: 'failed', projectionEligible: false, result: { text: '' } })
    expect(normalizer.finishPrompt(30)).toEqual([])
  })

  it('keeps an explicit Claude child cancellation distinct from failure', () => {
    const normalizer = new ExternalDelegationNormalizer('claude')
    normalizer.acceptNotification(
      {
        sessionId: 'root',
        update: {
          sessionUpdate: 'subagent_spawned',
          subagentSessionId: 'child-cancelled',
          task: 'Inspect source',
        },
      },
      10,
    )
    expect(
      normalizer.acceptNotification(
        {
          sessionId: 'root',
          update: {
            sessionUpdate: 'subagent_state_update',
            subagentSessionId: 'child-cancelled',
            state: 'cancelled',
          },
        },
        20,
      ),
    ).toMatchObject({ status: 'cancelled', projectionEligible: false })
  })

  it('preserves a pending Devin child through malformed status and blank summary frames', () => {
    const normalizer = new ExternalDelegationNormalizer('devin')
    const agentId = 'child'
    normalizer.accept({ _meta: { 'cognition.ai/subagent_started': { agentId, task: 'Inspect' } } }, 1)
    const complete = (success: unknown, summary: string) =>
      normalizer.accept({ _meta: { 'cognition.ai/subagent_completed': { agentId, success, summary } } }, 2)
    expect(complete('false', 'Error')).toBeUndefined()
    expect(complete(true, '  ')).toBeUndefined()
    expect(complete(true, 'Done')).toMatchObject({ status: 'completed', projectionEligible: true })
  })

  it.each(['async_launched', 'remote_launched', 'unrecognized', undefined])(
    'keeps Claude %s provisional even when a launcher attaches text',
    (status) => {
      const normalizer = new ExternalDelegationNormalizer('claude')
      normalizer.accept(
        { toolCallId: 'call', rawInput: { prompt: 'Inspect' }, _meta: { claudeCode: { subagent: true } } },
        1,
      )
      const response = (status: string | undefined) => ({
        toolCallId: 'call',
        _meta: {
          claudeCode: { toolResponse: { status, agentId: 'agent', content: [{ type: 'text', text: 'Info' }] } },
        },
      })
      expect(normalizer.accept(response(status), 2)).toBeUndefined()
      expect(normalizer.resolveToolCall('call', 'completed', 3)).toMatchObject([{ status: 'unfinished' }])
      expect(normalizer.accept(response('completed'), 4)).toMatchObject({
        status: 'completed',
        projectionEligible: true,
      })
      expect(normalizer.accept(response('completed'), 5)).toBeUndefined()
    },
  )

  it('keeps native child sessions separate from equal Claude call ids and excludes private blocks', () => {
    const normalizer = new ExternalDelegationNormalizer('claude')
    normalizer.accept(
      { toolCallId: 'same', rawInput: { prompt: 'Tool' }, _meta: { claudeCode: { subagent: true } } },
      1,
    )
    const update = (sessionId: string, update: object) => normalizer.acceptNotification({ sessionId, update }, 2)
    update('root', { sessionUpdate: 'subagent_spawned', subagentSessionId: 'same', task: 'Native' })
    update('same', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Native done' } })
    const native = update('root', {
      sessionUpdate: 'subagent_state_update',
      subagentSessionId: 'same',
      state: 'completed',
    })
    expect(native).toMatchObject({ task: { text: 'Native' }, result: { text: 'Native done' } })
    const legacy = normalizer.accept(
      {
        toolCallId: 'same',
        _meta: {
          claudeCode: {
            toolResponse: {
              status: 'completed',
              agentId: 'agent',
              content: [
                { type: 'thinking', text: 'private' },
                { type: 'text', text: 'Tool done' },
              ],
            },
          },
        },
      },
      3,
    )
    expect(legacy).toMatchObject({ task: { text: 'Tool' }, result: { text: 'Tool done' } })
    expect(legacy?.vendorDelegationKey).not.toBe(native?.vendorDelegationKey)
    expect(normalizer.finishPrompt(4)).toEqual([])
  })

  it('keeps a completed child with no public output out of synthetic transcripts', () => {
    const normalizer = new ExternalDelegationNormalizer('claude')
    const consume = (update: object) => normalizer.acceptNotification({ sessionId: 'root', update }, 1)
    consume({ sessionUpdate: 'subagent_spawned', subagentSessionId: 'child', task: 'Inspect' })
    expect(
      consume({ sessionUpdate: 'subagent_state_update', subagentSessionId: 'child', state: 'completed' }),
    ).toMatchObject({ status: 'completed', projectionEligible: false })
  })

  it('normalizes Claude structured task/result/model/usage from one live lifecycle', () => {
    const normalizer = new ExternalDelegationNormalizer('claude')
    normalizer.accept(
      {
        toolCallId: 'call-1',
        title: 'Task',
        rawInput: { description: 'Check', prompt: 'Do work' },
        _meta: { claudeCode: { subagent: true } },
      },
      10,
    )
    const empty = { status: 'completed', agentId: 'agent-1', content: [] }
    expect(
      normalizer.accept({ toolCallId: 'call-1', _meta: { claudeCode: { toolResponse: empty } } }, 40),
    ).toBeUndefined()
    expect(
      normalizer.accept(
        {
          toolCallId: 'call-1',
          _meta: {
            claudeCode: {
              toolResponse: {
                status: 'completed',
                agentId: 'agent-1',
                prompt: 'Do work',
                content: [{ type: 'text', text: 'DONE' }],
                resolvedModel: 'model-x',
                totalDurationMs: 50,
                totalTokens: 12,
                usage: { input_tokens: 8, output_tokens: 4 },
              },
            },
          },
        },
        70,
      ),
    ).toMatchObject({
      profileKind: 'claude',
      projectionEligible: true,
      model: { id: 'model-x' },
      usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
      result: { text: 'DONE', completeness: 'final-output' },
    })
  })

  it('normalizes every Claude native child content block in order with bounded visible fallbacks', () => {
    const normalizer = new ExternalDelegationNormalizer('claude')
    expect(
      normalizer.acceptNotification(
        {
          sessionId: 'root-agent-session',
          update: {
            sessionUpdate: 'subagent_spawned',
            subagentSessionId: 'child-agent-session',
            name: 'Research',
            task: 'Inspect source',
            capabilities: { cancel: true },
          },
        },
        10,
      ),
    ).toBeUndefined()
    expect(
      normalizer.acceptNotification(
        {
          sessionId: 'child-agent-session',
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } },
        },
        20,
      ),
    ).toBeUndefined()
    expect(
      normalizer.acceptNotification(
        {
          sessionId: 'child-agent-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before' } },
        },
        30,
      ),
    ).toBeUndefined()
    const childBlocks = [
      { type: 'image', mimeType: 'image/png', data: 'AQ==', uri: 'memory://child-image?token=secret' },
      { type: 'text', text: 'middle' },
      { type: 'audio', mimeType: 'audio/wav', data: 'SECRET_AUDIO' },
      {
        type: 'resource_link',
        name: 'child report',
        mimeType: 'application/pdf',
        uri: 'https://example.test/report?token=secret',
      },
      { type: 'resource', resource: { uri: 'memory://notes', mimeType: 'text/plain', text: 'embedded child text' } },
      {
        type: 'resource',
        resource: { uri: 'memory://blob', mimeType: 'application/octet-stream', blob: 'SECRET_BLOB' },
      },
      { type: 'text', text: 'after' },
    ]
    for (const [index, content] of childBlocks.entries())
      expect(
        normalizer.acceptNotification(
          {
            sessionId: 'child-agent-session',
            update: { sessionUpdate: 'agent_message_chunk', content },
          },
          31 + index,
        ),
      ).toBeUndefined()
    const completed = normalizer.acceptNotification(
      {
        sessionId: 'root-agent-session',
        update: {
          sessionUpdate: 'subagent_state_update',
          subagentSessionId: 'child-agent-session',
          state: 'completed',
        },
      },
      50,
    )
    expect(completed).toMatchObject({
      profileKind: 'claude',
      vendorDelegationKey: 'child-agent-session',
      projectionEligible: true,
      task: { text: 'Inspect source', source: 'vendor-meta' },
      result: { source: 'verbatim-child-final', completeness: 'final-output' },
      timing: { observedStartedAt: 10, observedCompletedAt: 50 },
    })
    const result = completed?.result.text ?? ''
    const ordered = [
      'before',
      'ACP image (image/png; memory://child-image)',
      'middle',
      'ACP audio (audio/wav)',
      'ACP resource: child report (application/pdf)',
      'ACP embedded text resource (text/plain)',
      'embedded child text',
      'ACP embedded binary resource (application/octet-stream)',
      'after',
    ]
    let cursor = -1
    for (const item of ordered) {
      const next = result.indexOf(item, cursor + 1)
      expect(next, `missing or reordered child result item: ${item}`).toBeGreaterThan(cursor)
      cursor = next
    }
    expect(result).not.toContain('AQ==')
    expect(result).not.toContain('SECRET_AUDIO')
    expect(result).not.toContain('SECRET_BLOB')
    expect(result).not.toContain('token=secret')
  })

  it('keeps exact-limit child previews and omits the whole preview after overflow', () => {
    const normalizer = new ExternalDelegationNormalizer('claude')
    const spawn = (childId: string): void => {
      normalizer.acceptNotification(
        {
          sessionId: 'root',
          update: { sessionUpdate: 'subagent_spawned', subagentSessionId: childId, task: `task ${childId}` },
        },
        1,
      )
    }
    const send = (childId: string, value: string): void => {
      normalizer.acceptNotification(
        {
          sessionId: childId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } },
        },
        2,
      )
    }
    const complete = (childId: string) =>
      normalizer.acceptNotification(
        {
          sessionId: 'root',
          update: { sessionUpdate: 'subagent_state_update', subagentSessionId: childId, state: 'completed' },
        },
        3,
      )

    spawn('exact-limit')
    send('exact-limit', 'x'.repeat(4_000))
    expect(complete('exact-limit')?.result.text).toBe('x'.repeat(4_000))

    spawn('overflow')
    const splitSecret = 'ghp_' + 'A'.repeat(16)
    send('overflow', `prefix ${splitSecret.slice(0, 9)}`)
    send('overflow', `${splitSecret.slice(9)} suffix${'x'.repeat(4_000)}`)
    send('overflow', 'later child output must be ignored')
    const omitted = complete('overflow')
    expect(omitted?.result).toEqual({
      text: '[ACP child result omitted after exceeding the 4000-character preview limit.]',
      source: 'verbatim-child-final',
      completeness: 'final-output',
    })
    expect(omitted?.result.text).not.toContain(splitSecret)
    expect(omitted?.result.text).not.toContain('prefix')
    expect(omitted?.result.text).not.toContain('later child output')

    spawn('huge-chunk')
    send('huge-chunk', `secret=${'s'.repeat(20_000)}`)
    send('huge-chunk', 'post-overflow content')
    expect(complete('huge-chunk')?.result.text).toBe(omitted?.result.text)

    spawn('independent-child')
    send('independent-child', 'independent result')
    expect(complete('independent-child')?.result.text).toBe('independent result')
  })

  it('does not infer a Codex task/result from child identity or wait metadata', () => {
    const normalizer = new ExternalDelegationNormalizer('codex')
    expect(
      normalizer.accept({ _meta: { codex: { subagent: { threadId: 'child', activity: 'started' } } } }, 1),
    ).toBeUndefined()
    expect(
      normalizer.accept({ status: 'completed', _meta: { codex: { collaboration: { tool: 'wait' } } } }, 2),
    ).toBeUndefined()
  })
})
