import { describe, it, expect, vi } from 'vitest'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { acpForkMessage } from '../../../src/contract/fork-messages.ts'
import {
  normalizeAcpChatNodes,
  activityData,
  activityWindowKey,
} from '../../../src/client/ui/acp-chat-normalization.ts'
import type { AcpNormalizationCacheEntry } from '../../../src/client/ui/acp-chat-normalization.ts'
import type { ChatConversationViewNode, ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {
  ConversationGroupDefinition,
  GroupKey,
  ConversationViewDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { AcpActivityView } from '../../../src/client/data/acp-remote.ts'
import type { AcpActivityNodeData } from '../../../src/client/ui/activity-definitions.ts'
import {
  activityBoundaries,
  finalAnswerStart,
  createChatProjection,
  stageChatProjection,
  commitChatProjection,
  installAcpAssistantStream,
  uniqueViewTabs,
} from '../../../src/client/ui/AcpAssistantStream.ts'

describe('native assistant renderer composition', () => {
  it('places an identified plan beside a settled hidden assistant step with zero content blocks', () => {
    const data: AcpActivityNodeData = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'codex',
      agentSessionId: 'peer',
      committedActivitySeq: 1,
      settled: true,
    }
    const location = { kind: 'step', turn: { turn: 1 }, step: { step: 0, data: { get: () => data } } }
    const assistant = {
      key: 'assistant',
      id: 'assistant',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'hidden',
      anchorSeq: 5,
      location,
      data: { status: 'settled', turn: 1, step: 0, blocks: [], finalNode: { messageId: 'reply' } },
    } as unknown as ChatConversationViewNode
    const marker = {
      key: 'settled',
      id: 'answer:5',
      kind: 'acp-activity',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 5,
      location,
      data,
    } as unknown as ChatConversationViewNode
    const row: AcpActivityView = {
      dshSessionId: 'owner',
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      activityId: 'acp-plan-123',
      activitySeq: 1,
      revisionSeq: 1,
      contentIndex: 0,
      time: 1,
      kind: 'plan',
      status: 'running',
      presentation: 'A',
      display: { planMarkdown: '# Proposal' },
    }
    const projected = normalizeAcpChatNodes(
      [assistant, marker],
      new Map([[activityWindowKey(data), { rows: [row], unavailable: false }]]),
    )
    expect(projected.filter((node) => node.visibility === 'visible')).toMatchObject([
      { kind: 'acp-inline-activity', groupTree: 'turn', data: row },
    ])
    expect(projected.find((node) => node.key === 'assistant')).toMatchObject({
      visibility: 'hidden',
      data: { blocks: [] },
    })
  })

  it.each(['request', 'settled', 'interrupted'] as const)(
    'keeps unfinished warnings outside completed analysis groups for a %s owner',
    (phase) => {
      const data: AcpActivityNodeData = {
        ownerDshSessionId: 'owner',
        promptAnchorMessageId: 'prompt',
        profileId: 'codex',
        agentSessionId: 'agent',
        committedActivitySeq: phase === 'request' ? 0 : 6,
        ...(phase === 'request' ? {} : { settled: true }),
      }
      const location = {
        kind: 'step',
        turn: { turn: 1 },
        step: { step: 1, data: { get: () => (phase === 'request' ? undefined : data) } },
      }
      const marker = {
        key: 'marker',
        id: phase === 'request' ? 'request:10' : 'answer:1',
        kind: 'acp-activity',
        target: 'chat',
        visibility: 'visible',
        groupTree: 'process',
        anchorSeq: 10,
        location,
        data,
      } as unknown as ChatConversationViewNode
      const assistant = {
        key: 'assistant',
        id: 'assistant',
        kind: 'assistant-step',
        target: 'chat',
        visibility: 'visible',
        anchorSeq: 11,
        location,
        data: {
          status: phase === 'interrupted' ? 'interrupted' : 'settled',
          turn: 1,
          step: 1,
          blocks: [{ kind: 'text', text: 'Current response' }],
        },
      } as unknown as ChatConversationViewNode
      const input = phase === 'request' ? [marker] : [assistant, marker]
      const rows: AcpActivityView[] = (
        [
          {
            activityId: 'tool:unknown',
            kind: 'tool',
            status: 'unfinished',
            contentIndex: 0,
            rawDetail: JSON.stringify({ toolName: 'exec_command', rawInput: { command: 'task' } }),
          },
          {
            activityId: 'tool:complete',
            kind: 'tool',
            status: 'completed',
            contentIndex: 0,
            rawDetail: JSON.stringify({ toolName: 'read', rawInput: { path: 'completed.txt' } }),
          },
          { activityId: 'plan', kind: 'plan', status: 'completed', contentIndex: 0 },
          {
            activityId: 'review-decline:once',
            kind: 'review-decline',
            status: 'completed',
            presentation: 'Only reading was requested.',
            contentIndex: 0,
          },
          { activityId: 'prompt:history-continuation', kind: 'other', status: 'completed', contentIndex: 0 },
          { activityId: 'other:history-continuation', kind: 'other', status: 'completed', contentIndex: 0 },
        ] as const
      ).map((row, index) => ({
        ...row,
        dshSessionId: 'owner',
        ownerDshSessionId: 'owner',
        promptAnchorMessageId: 'prompt',
        activitySeq: index + 1,
        revisionSeq: index + 1,
        time: index + 1,
        presentation: 'presentation' in row ? row.presentation : row.activityId,
      }))
      const windows = new Map([[activityWindowKey(data), { rows, unavailable: false }]])
      const cache = new Map<string, AcpNormalizationCacheEntry>()
      const cold = normalizeAcpChatNodes(input, windows, cache)
      const unknown = cold.find((node) => node.kind === 'acp-inline-activity' && node.data === rows[0])!
      expect(unknown).toBeDefined()
      // The public native position retains whole-turn folding but excludes
      // this unknown outcome from the closed step's "Analysis completed" group.
      expect(unknown.groupTree).toBe('process')
      expect(unknown.data).toMatchObject({ kind: 'tool', status: 'unfinished' })
      expect(unknown.data).not.toHaveProperty('root')
      const complete = cold.find((node) => node.kind === 'tool-call')!
      expect(complete.groupTree).toBeUndefined()
      expect(complete.data).toMatchObject({ root: { call: { name: 'read' } } })
      const plan = cold.find((node) => node.kind === 'acp-inline-activity' && node.data === rows[2])!
      expect(plan.groupTree).toBeUndefined()
      const declines = cold.filter((node) => node.kind === 'acp-inline-activity' && node.data === rows[3])
      expect(declines).toHaveLength(1)
      expect(declines[0]!.groupTree).toBe('turn')
      expect(cold.find((node) => node.data === rows[4])?.groupTree).toBe('turn')
      expect(cold.find((node) => node.data === rows[5])!.groupTree).toBeUndefined()
      const warm = normalizeAcpChatNodes(input, windows, cache, new Map(cold.map((node) => [node.key, node])))
      expect(warm.find((node) => node.key === unknown.key)).toBe(unknown)
      // Reloaded history must retain the same honest outcome and native layout.
      expect(normalizeAcpChatNodes(input, windows)).toEqual(cold)
    },
  )

  it('keeps a first tool in the same native seat from its request through the durable answer', () => {
    const data: AcpActivityNodeData = {
      ownerDshSessionId: '',
      promptAnchorMessageId: 'prompt',
      profileId: 'codex',
      agentSessionId: '',
      committedActivitySeq: 0,
    }
    const location = {
      kind: 'step',
      turn: { turn: 1 },
      step: { step: 1, data: { get: () => undefined } },
    }
    const marker = (key: string, id: string, patch = {}) =>
      ({
        key,
        id,
        kind: 'acp-activity',
        target: 'chat',
        visibility: 'visible',
        groupTree: 'process',
        anchorSeq: 10,
        location,
        data,
        ...patch,
      }) as unknown as ChatConversationViewNode
    const live = marker('live', 'input:prompt', { location: { kind: 'turn', turn: location.turn } })
    const request = marker('request', 'request:10')
    const row = {
      activityId: 'tool:first',
      kind: 'tool',
      status: 'running',
      contentIndex: 0,
      rawDetail: JSON.stringify({ toolName: 'export_report', rawInput: {} }),
    } as AcpActivityView
    const key = activityWindowKey(data, 'owner')
    const running = normalizeAcpChatNodes(
      [live, request],
      new Map([[key, { rows: [row], unavailable: false }]]),
      undefined,
      undefined,
      'owner',
    )
    expect(running).toHaveLength(1)
    expect(running[0]!.kind).toBe('tool-call')
    expect(running[0]!.groupTree).toBeUndefined()
    expect(running[0]!.location).toBe(location)
    const settledData = { ...data, ownerDshSessionId: 'owner', settled: true, committedActivitySeq: 1 }
    const assistant = {
      key: 'assistant',
      id: 'assistant',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 11,
      location: { ...location, step: { ...location.step, data: { get: () => settledData } } },
      data: { status: 'settled', turn: 1, step: 1, blocks: [{ kind: 'text', text: 'Done' }] },
    } as unknown as ChatConversationViewNode
    const durable = normalizeAcpChatNodes(
      [live, request, assistant, marker('durable', 'answer:1', { data: settledData })],
      new Map([[key, { rows: [{ ...row, status: 'completed' }], unavailable: false }]]),
      undefined,
      new Map(running.map((node) => [node.key, node])),
      'owner',
    )
    expect(durable.map((node) => node.kind)).toEqual(['tool-call', 'assistant-step'])
    expect(durable[0]!.key).toBe(running[0]!.key)
    expect(durable[0]!.id).toBe(running[0]!.id)
  })

  it.each(['empty', 'unavailable', 'legacy', 'future', 'two requests', 'turn only', 'hidden route'])(
    'keeps the first-tool fallback when ownership is not confirmed: %s',
    (scenario) => {
      const data = {
        ownerDshSessionId: 'owner',
        promptAnchorMessageId: 'prompt',
        profileId: 'codex',
        agentSessionId: '',
        committedActivitySeq: 0,
      }
      const location = { kind: 'step', turn: { turn: 1 }, step: { step: 1 } }
      const marker = (key: string, id: string) =>
        ({
          key,
          id,
          kind: 'acp-activity',
          target: 'chat',
          visibility: 'visible',
          groupTree: 'process',
          anchorSeq: 10,
          location,
          data,
        }) as unknown as ChatConversationViewNode
      const live = marker('live', 'input:prompt')
      const requests = scenario === 'turn only' ? [] : [marker('request', 'request:10')]
      if (scenario === 'two requests') requests.push(marker('request-2', 'request:11'))
      const nodes =
        scenario === 'hidden route' ? [{ ...live, visibility: 'hidden' as const }, ...requests] : [live, ...requests]
      const row = {
        activityId: 'tool:first',
        kind: 'tool',
        status: 'running',
        ...(scenario === 'legacy' ? {} : { contentIndex: scenario === 'future' ? 1 : 0 }),
      } as AcpActivityView
      const result = normalizeAcpChatNodes(
        nodes,
        new Map([
          [
            activityWindowKey(data),
            {
              rows: scenario === 'empty' ? [] : [row],
              unavailable: scenario === 'unavailable',
            },
          ],
        ]),
      )
      expect(result.some((node) => node.kind === 'tool-call')).toBe(false)
      expect(result).toEqual(scenario === 'hidden route' ? [] : [live])
    },
  )

  it('does not assign two executed prompt windows to the same request step', () => {
    const location = { kind: 'step', turn: { turn: 1 }, step: { step: 1 } }
    const markers = ['one', 'two'].map((prompt) => ({
      key: prompt,
      id: `request:${prompt}`,
      kind: 'acp-activity',
      target: 'chat',
      visibility: 'visible',
      groupTree: 'process',
      anchorSeq: 10,
      location,
      data: { ownerDshSessionId: 'owner', promptAnchorMessageId: prompt },
    })) as unknown as ChatConversationViewNode[]
    const windows = new Map(
      markers.map((marker) => [
        activityWindowKey(marker.data as AcpActivityNodeData),
        {
          rows: [{ activityId: 'tool:first', kind: 'tool', status: 'running', contentIndex: 0 } as AcpActivityView],
          unavailable: false,
        },
      ]),
    )
    expect(normalizeAcpChatNodes(markers, windows)).toEqual(markers)
  })

  it('keeps one live or settled marker per prompt window and ignores hidden live markers', () => {
    const data: AcpActivityNodeData = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'codex',
      agentSessionId: '',
      committedActivitySeq: 0,
    }
    const location = {
      kind: 'step',
      turn: { turn: 2 },
      step: { step: 1, data: { get: () => undefined } },
    }
    const marker = (
      key: string,
      id: string,
      visibility: 'visible' | 'hidden',
      markerData: AcpActivityNodeData = data,
    ) =>
      ({
        key,
        id,
        kind: 'acp-activity',
        target: 'chat',
        visibility,
        anchorSeq: 10,
        location,
        data: markerData,
      }) as unknown as ChatConversationViewNode
    const fallback = marker('header', 'header', 'visible')
    const secondFallback = marker('header-2', 'header-2', 'visible')
    const live = marker('live', 'input:user-2', 'visible')
    const hiddenLive = marker('hidden-live', 'input:user-2', 'hidden', { ...data, profileId: '' })
    expect(activityData(hiddenLive)).toBeUndefined()
    expect(normalizeAcpChatNodes([fallback, secondFallback], new Map()).map((node) => node.key)).toEqual(['header'])
    expect(normalizeAcpChatNodes([fallback, live], new Map()).map((node) => node.key)).toEqual(['live'])
    expect(normalizeAcpChatNodes([fallback, hiddenLive], new Map())).toEqual([])

    const settled = marker('settled', 'answer:durable', 'visible', { ...data, settled: true })
    expect(normalizeAcpChatNodes([live, settled], new Map()).map((node) => node.key)).toEqual(['settled'])
  })

  it('uses one live marker as an assistant-step fallback, but leaves ambiguous same-step inputs standalone', () => {
    const data: AcpActivityNodeData = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'codex',
      agentSessionId: '',
      committedActivitySeq: 0,
    }
    const location = {
      kind: 'step',
      turn: { turn: 2 },
      step: { step: 1, data: { get: () => undefined } },
    }
    const assistant = {
      key: 'assistant',
      id: 'assistant',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 11,
      location,
      data: { status: 'running', turn: 2, step: 1, blocks: [] },
    } as unknown as ChatConversationViewNode
    const marker = (key: string, promptAnchorMessageId: string) =>
      ({
        key,
        id: `input:${promptAnchorMessageId}`,
        kind: 'acp-activity',
        target: 'chat',
        visibility: 'visible',
        anchorSeq: 10,
        location,
        data: { ...data, promptAnchorMessageId },
      }) as unknown as ChatConversationViewNode
    const live = marker('live', 'prompt')
    const row = {
      activityId: 'tool:running',
      kind: 'tool',
      status: 'running',
      rawDetail: JSON.stringify({ toolName: 'delegate', rawInput: {} }),
    } as AcpActivityView
    const key = activityWindowKey(data)
    const projected = normalizeAcpChatNodes([assistant, live], new Map([[key, { rows: [row], unavailable: false }]]))
    expect(projected.map((node) => node.kind)).toEqual(['tool-call', 'assistant-step'])
    expect(projected.some((node) => node.kind === 'acp-activity')).toBe(false)

    const ambiguous = normalizeAcpChatNodes([assistant, live, marker('live-2', 'prompt-2')], new Map())
    expect(ambiguous.filter((node) => node.kind === 'acp-activity').map((node) => node.key)).toEqual(['live', 'live-2'])

    const candidate = marker('empty-candidate', 'prompt-empty')
    const emptyCandidateKey = activityWindowKey({ ...data, promptAnchorMessageId: 'prompt-empty' })
    const onlyExecutedWindow = normalizeAcpChatNodes(
      [assistant, live, candidate],
      new Map([
        [key, { rows: [row], unavailable: false }],
        [emptyCandidateKey, { rows: [], unavailable: false }],
      ]),
    )
    expect(onlyExecutedWindow.map((node) => node.kind)).toEqual(['tool-call', 'assistant-step', 'acp-activity'])
    expect(onlyExecutedWindow.at(-1)?.key).toBe('empty-candidate')

    const bothExecuted = normalizeAcpChatNodes(
      [assistant, live, candidate],
      new Map([
        [key, { rows: [row], unavailable: false }],
        [emptyCandidateKey, { rows: [row], unavailable: false }],
      ]),
    )
    expect(bothExecuted.filter((node) => node.kind === 'assistant-step').map((node) => node.key)).toEqual(['assistant'])
    expect(bothExecuted.filter((node) => node.kind === 'acp-activity').map((node) => node.key)).toEqual([
      'live',
      'empty-candidate',
    ])
  })

  it('keeps legacy and not-yet-delivered activity out of the inline boundaries', () => {
    const rows = [
      { activityId: 'old' },
      { activityId: 'tail', contentIndex: 2 },
      { activityId: 'future', contentIndex: 3 },
      { activityId: 'head', contentIndex: 0 },
    ] as AcpActivityView[]
    expect([...activityBoundaries(rows, 2)]).toEqual([
      [2, [rows[1]]],
      [0, [rows[3]]],
    ])
    expect([...activityBoundaries(rows, 2, true)]).toEqual([
      [2, [rows[1], rows[2]]],
      [0, [rows[3]]],
    ])
  })

  it('keeps all trailing answer paragraphs and images visible when folding the process', () => {
    const blocks = [
      { kind: 'reasoning', text: 'think' },
      { kind: 'text', text: 'progress' },
      { kind: 'text', text: 'answer paragraph one' },
      { kind: 'text', text: 'answer paragraph two' },
    ] as never
    expect(
      finalAnswerStart(
        blocks,
        new Map([
          [2, []],
          [4, []],
        ]),
      ),
    ).toBe(2)
    expect(finalAnswerStart(blocks, new Map())).toBe(1)
  })

  it('composes the native Chat, flow and header trees without redeclaring their child slots', async () => {
    const slots = new SlotCore()
    const root = slots.register(
      {
        name: 'root',
        children: {
          'conversation.view': { kind: 'list', scope: 'session' },
          'conversation.session.header': { kind: 'single', scope: 'session' },
        },
      } as never,
      (() => null) as never,
    )
    const Native = () => null
    const inject = () => ({ hooks: { presentation: {} } })
    slots.register(
      {
        name: 'conversation.view',
        id: 'chat',
        inject,
        children: {
          'conversation.chat.flow': { kind: 'single', scope: 'session' },
        },
      } as never,
      Native as never,
    )
    slots.register(
      {
        name: 'conversation.chat.flow',
        inject,
        children: { 'conversation.chat.node': { kind: 'keyed', scope: 'session' } },
      } as never,
      Native as never,
    )
    const headerViews = {
      getSnapshot: () => [
        { id: 'chat', label: 'Chat' },
        { id: 'chat', label: 'Chat' },
      ],
      subscribe: () => () => {},
    }
    slots.register(
      {
        name: 'conversation.session.header',
        children: { 'conversation.session.header.views.actions': { kind: 'list', scope: 'root' } },
        inject: () => ({ hooks: { conversationViews: headerViews } }),
      } as never,
      Native as never,
    )
    slots.register({ name: 'conversation.chat.node', key: 'tool-call' } as never, Native as never)
    const releases: Array<() => void> = []
    installAcpAssistantStream(
      {
        slots: {
          entries: slots.entries.bind(slots),
          entriesOfSlot: slots.entriesOfSlot.bind(slots),
          subscribe: slots.subscribe.bind(slots),
          register: slots.register.bind(slots),
          registerFactory: slots.registerFactory,
          inject: (_name: string, setup: () => () => void) => {
            releases.push(setup())
          },
        },
      } as never,
      {} as never,
    )
    await Promise.resolve()
    const chat = slots.entriesOfSlot('conversation.view')[0]!
    expect(chat.inject).toBe(inject)
    const child = Object.keys(chat.children!)[0]!
    expect(child).not.toBe('conversation.chat.flow')
    const flow = slots.entriesOfSlot(child)[0]!
    expect(flow.inject).toBe(inject)
    const nodes = Object.keys(flow.children!)[0]!
    expect(nodes).not.toBe('conversation.chat.node')
    expect(
      slots
        .entriesOfSlot(nodes)
        .map((entry) => entry.options.key)
        .sort(),
    ).toEqual(['acp-inline-activity', 'tool-call'])
    expect(uniqueViewTabs(slots.entries('conversation.view').map((entry) => ({ id: entry.options.id! })))).toEqual([
      { id: 'chat' },
    ])
    const header = slots.entriesOfSlot('conversation.session.header')[0]!
    expect(header.registrant).toBe('acp-chat-normalization')
    expect(Object.keys(header.children!)[0]).not.toBe('conversation.session.header.views.actions')
    releases.reverse().forEach((release) => release())
    expect(slots.entriesOfSlot('conversation.view')[0]!.component).toBe(Native)
    expect(slots.entriesOfSlot(child)).toEqual([])
    expect(slots.entriesOfSlot(nodes)).toEqual([])
    root()
  })

  it('keeps Statistics in its original position only when ACP composed its label', () => {
    const tabs = ['chat', 'stats', 'chat', 'trajectory', 'stats'].map((id) => ({ id }))
    expect(uniqueViewTabs(tabs, true).map((tab) => tab.id)).toEqual(['chat', 'trajectory', 'stats'])
    expect(uniqueViewTabs(tabs, false).map((tab) => tab.id)).toEqual(['chat', 'stats', 'trajectory'])
    const single = [{ id: 'stats' }]
    expect(uniqueViewTabs(single, true)).toBe(single)
  })

  it('renders stored fork errors in each viewer’s language without rewriting the event or unrelated tool output', () => {
    const slots = new SlotCore()
    const releases = [
      slots.register(
        { name: 'root', children: { 'conversation.chat.node': { kind: 'keyed', scope: 'session' } } } as never,
        (() => null) as never,
      ),
    ]
    let language: 'en' | 'zh' = 'zh'
    for (const key of ['turn-error', 'tool-call'])
      releases.push(slots.register({ name: 'conversation.chat.node', key } as never, (() => null) as never))
    installAcpAssistantStream(
      {
        locale: { resolveText: (value: { zh: string; en: string }) => value[language] },
        slots: {
          entries: slots.entries.bind(slots),
          entriesOfSlot: slots.entriesOfSlot.bind(slots),
          subscribe: slots.subscribe.bind(slots),
          register: slots.register.bind(slots),
          registerFactory: slots.registerFactory,
          inject: (name: string, setup: () => () => void) => {
            if (name === 'conversation.chat.node') releases.push(setup())
          },
        },
      } as never,
      {} as never,
    )
    const renderedProps = <T>(key: string, data: T) => {
      const entry = slots
        .entries('conversation.chat.node')
        .find((e) => e.options.key === key && e.registrant === 'acp-chat-normalization')!
      const element = (
        entry.component as (props: unknown) => { props: { node: { data: T }; t: (key: string) => string } }
      )({ node: { data }, t: (key: string) => 'native:' + key })
      return element.props
    }
    const render = <T>(key: string, data: T): T => renderedProps(key, data).node.data
    try {
      const summary = 'message.failureWithAction'
      const denied = Object.freeze({ code: 'ACP_RESOURCE_EXHAUSTED', message: 'private agent details' })
      const failure = renderedProps('turn-error', denied)
      expect(failure.node.data).toBe(denied)
      expect(failure.t(summary)).toBe('Agent 的资源或配额已耗尽。')
      expect(failure.t('message.failureDetails')).toBe('native:message.failureDetails')
      expect(renderedProps('turn-error', { code: 'UNKNOWN', message: denied.message }).t(summary)).toBe(
        'native:' + summary,
      )
      const disconnected = {
        code: 'ACP_CRASH',
        message: 'The Agent disconnected. The outcome is unknown. Check what ran before retrying.',
      }
      expect(renderedProps('turn-error', disconnected).t(summary)).toContain('结果未知')
      expect(
        renderedProps('turn-error', { ...disconnected, message: 'Crash during startup' }).t(summary),
      ).not.toContain('结果未知')
      const data = Object.freeze({ code: 'ACP_FORK_UNAVAILABLE', message: acpForkMessage('en', 'side') })
      expect(render('turn-error', data)).toEqual({ ...data, message: acpForkMessage('zh', 'side') })
      language = 'en'
      expect(render('turn-error', data)).toEqual(data)
      expect(renderedProps('turn-error', data).t(summary)).toBe(data.message)
      expect(renderedProps('turn-error', denied).t(summary)).toContain('resource or usage limit')
      for (const [code, en, zh] of [
        ['ACP_HOST_TOOL_NOT_DISPATCHED', 'Some DSH tools did not run', '有 DSH 工具未执行'],
        ['ACP_PROMPT_NOT_DISPATCHED', 'This request was not sent', '未发出这次请求'],
        ['ACP_FORK_INTENT_FAILED', 'No fork request was sent', '未发送分叉请求'],
        ['ACP_FORK_FAILED', 'Check the remote session', '核对远端会话'],
        ['ACP_LOCAL_SETTLEMENT_FAILED', 'save the results locally', '在本地保存结果'],
      ] as const) {
        const saved = Object.freeze({ code, message: denied.message })
        for (const locale of ['zh', 'en'] as const) {
          language = locale
          const error = renderedProps('turn-error', saved)
          expect(error.node.data).toBe(saved)
          expect(error.t(summary)).toContain(locale === 'zh' ? zh : en)
          expect(error.t(summary)).not.toContain(saved.message)
        }
      }
      for (const key of ['auth-required', 'denied', 'pending'] as const) {
        for (const code of ['ACP_FORK_UNAVAILABLE', 'ACP_DELEGATED_FORK_UNAVAILABLE']) {
          const stored = Object.freeze({ code, message: acpForkMessage('zh', key) })
          const localized = renderedProps('turn-error', stored)
          expect(localized.node.data.message).toBe(acpForkMessage('en', key))
          expect(localized.t(summary)).toBe(acpForkMessage('en', key))
          language = 'zh'
          expect(render('turn-error', { code, message: acpForkMessage('en', key) })).toEqual(stored)
          language = 'en'
        }
      }
      const unrelated = { ...data, code: 'UNRELATED' }
      expect(render('turn-error', unrelated)).toBe(unrelated)
      const unknown = { code: data.code, message: 'other diagnostic' }
      expect(render('turn-error', unknown)).toBe(unknown)
      const recovery = { code: 'ACP_RECOVERY_REQUIRED', message: data.message }
      expect(render('turn-error', recovery)).toBe(recovery)
      language = 'zh'
      for (const key of ['restoreDirectory', 'unverifiedRestoreDirectory'] as const) {
        const saved = { code: recovery.code, message: acpForkMessage('en', key) }
        expect(render('turn-error', saved).message).toBe(acpForkMessage('zh', key))
      }
      const text = 'Error: ACP_WORKING_DIRECTORY_UNSUPPORTED: ' + acpForkMessage('en', 'keepDirectory')
      const root = {
        kind: 'tool-result',
        isError: true,
        error: { code: 'ACP_WORKING_DIRECTORY_UNSUPPORTED' },
        content: [{ type: 'text', text }],
        subCalls: [],
      }
      expect(render('tool-call', { root }).root.content[0]?.text).toBe(acpForkMessage('zh', 'keepDirectory'))
      for (const [key, code] of [
        ['directoryIdle', 'ACP_WORKING_DIRECTORY_UNSUPPORTED'],
        ['directoryRouteUnavailable', 'ACP_WORKING_DIRECTORY_UNAVAILABLE'],
        ['directoryOwnerChanged', 'ACP_WORKING_DIRECTORY_UNAVAILABLE'],
        ['directoryStateUnavailable', 'ACP_WORKING_DIRECTORY_UNAVAILABLE'],
      ] as const) {
        const saved = {
          ...root,
          error: { code },
          content: [{ type: 'text', text: 'Error: ' + acpForkMessage('en', key) }],
        }
        expect(render('tool-call', { root: saved }).root.content[0]?.text).toBe(acpForkMessage('zh', key))
      }
      const archived = {
        ...root,
        error: { code: 'ACP_WORKING_DIRECTORY_UNAVAILABLE' },
        content: [
          {
            type: 'text',
            text: 'Error: ACP_WORKING_DIRECTORY_UNAVAILABLE: The ACP route is unavailable; the working directory was not changed.',
          },
        ],
      }
      expect(render('tool-call', { root: archived }).root.content[0]?.text).toBe(
        acpForkMessage('zh', 'directoryRouteUnavailable'),
      )
      expect(root.content[0]?.text).toBe(text)
      const userOutput = { root: { ...root, error: { code: 'OTHER' } } }
      expect(render('tool-call', userOutput)).toBe(userOutput)
      const program = { root: { name: 'run_code', subCalls: [userOutput.root, root] } }
      const translated = render('tool-call', program)
      expect(translated.root.subCalls[0]).toBe(userOutput.root)
      expect(translated.root.subCalls[1]?.content[0]?.text).toBe(acpForkMessage('zh', 'keepDirectory'))
      expect(render('tool-call', program).root).toBe(translated.root)
      language = 'en'
      expect(render('tool-call', program).root.subCalls[1]?.content[0]?.text).toBe(
        acpForkMessage('en', 'keepDirectory'),
      )
    } finally {
      releases.reverse().forEach((release) => release())
    }
  })

  it('normalizes interleaved tools into native nodes, preserves ordinary nodes and falls back on journal errors', () => {
    const data = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'codex',
      agentSessionId: 'remote',
      committedActivitySeq: 4,
    }
    const location = {
      kind: 'step',
      turn: { turn: 1 },
      step: { data: { get: (key: string) => (key === 'acp-activity' ? data : undefined) } },
    }
    const assistant = {
      key: 'answer',
      id: 'answer',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 10,
      location,
      data: {
        status: 'settled',
        turn: 1,
        step: 1,
        blocks: [
          { kind: 'reasoning', text: '\n\nThink' },
          { kind: 'text', text: 'Progress' },
          { kind: 'text', text: 'Answer one' },
          { kind: 'text', text: 'Answer two' },
        ],
      },
    } as unknown as ChatConversationViewNode
    const marker = { ...assistant, key: 'marker', kind: 'acp-activity', data }
    const native = { ...assistant, key: 'native', location: { kind: 'session' } } as ChatConversationViewNode
    const row = {
      activityId: 'tool:one',
      kind: 'tool',
      status: 'completed',
      contentIndex: 2,
      rawDetail: JSON.stringify({ toolName: 'send_message', rawInput: { target: 'worker' } }),
    } as AcpActivityView
    const key = activityWindowKey(data)
    const result = normalizeAcpChatNodes(
      [native, assistant, marker],
      new Map([[key, { rows: [row], unavailable: false }]]),
    )
    expect(result[0]).toBe(native)
    expect(result.map((node) => node.kind)).toEqual([
      'assistant-step',
      'assistant-step',
      'assistant-step',
      'tool-call',
      'assistant-step',
    ])
    expect(result[1]!.data).toMatchObject({
      blocks: [{ kind: 'reasoning', text: 'Think' }],
    })
    expect(result[2]!.data).toMatchObject({ blocks: [{ kind: 'text', text: 'Progress' }] })
    expect(result[3]!.data).toMatchObject({ root: { call: { name: 'send_message' } } })
    expect(result[4]!.data).toMatchObject({
      blocks: [
        { kind: 'text', text: 'Answer one' },
        { kind: 'text', text: 'Answer two' },
      ],
    })
    const unfinished = normalizeAcpChatNodes(
      [assistant, marker],
      new Map([[key, { rows: [{ ...row, status: 'unfinished' }], unavailable: false }]]),
    )
    expect(unfinished.map((node) => node.kind)).toEqual([
      'assistant-step',
      'assistant-step',
      'acp-inline-activity',
      'assistant-step',
    ])
    expect(unfinished[2]!.data).toMatchObject({ status: 'unfinished' })
    expect(normalizeAcpChatNodes([assistant, marker], new Map([[key, { rows: [], unavailable: true }]]))).toEqual([
      assistant,
      marker,
    ])
  })

  it('retains a ready journal step anchor when its first content follows a tool and on reload', () => {
    const data = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'profile',
      agentSessionId: 'agent',
      committedActivitySeq: 1,
    }
    const assistant = {
      key: 'answer',
      id: 'answer',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 10,
      location: {
        kind: 'step',
        turn: { turn: 1 },
        step: { data: { get: (key: string) => (key === 'acp-activity' ? data : undefined) } },
      },
      data: { status: 'settled', turn: 1, step: 1, blocks: [{ kind: 'text', text: 'Answer' }] },
    } as unknown as ChatConversationViewNode
    const marker = { ...assistant, key: 'marker', kind: 'acp-activity', data }
    const before = normalizeAcpChatNodes([assistant, marker], new Map())
    const ready = normalizeAcpChatNodes(
      [assistant, marker],
      new Map([
        [
          activityWindowKey(data),
          {
            rows: [
              {
                activityId: 'tool:first',
                kind: 'tool',
                status: 'completed',
                contentIndex: 0,
                rawDetail: JSON.stringify({ toolName: 'bash', rawInput: { command: 'true' } }),
              } as AcpActivityView,
            ],
            unavailable: false,
          },
        ],
      ]),
    )
    const reloaded = normalizeAcpChatNodes(
      [assistant, marker],
      new Map([
        [
          activityWindowKey(data),
          {
            rows: [
              {
                activityId: 'tool:first',
                kind: 'tool',
                status: 'completed',
                contentIndex: 0,
                rawDetail: JSON.stringify({ toolName: 'bash', rawInput: { command: 'true' } }),
              } as AcpActivityView,
            ],
            unavailable: false,
          },
        ],
      ]),
    )
    expect(before[0]!.key).toBe('answer')
    expect(ready.find((node) => node.kind === 'assistant-step')!.key).toBe('answer')
    expect(reloaded.find((node) => node.kind === 'assistant-step')!.key).toBe('answer')
    expect(ready.find((node) => node.kind === 'tool-call')!.anchorSeq).toBeLessThan(
      ready.find((node) => node.key === 'answer')!.anchorSeq,
    )
  })

  it('keeps the original navigation key on visible answer content after leading reasoning', () => {
    const data = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'profile',
      agentSessionId: 'agent',
      committedActivitySeq: 1,
    }
    const assistant = {
      key: 'answer',
      id: 'answer',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 10,
      location: {
        kind: 'step',
        turn: { turn: 1 },
        step: { data: { get: (key: string) => (key === 'acp-activity' ? data : undefined) } },
      },
      data: {
        status: 'settled',
        turn: 1,
        step: 1,
        blocks: [
          { kind: 'reasoning', text: 'Thinking' },
          { kind: 'text', text: 'Progress text' },
          { kind: 'text', text: 'Visible answer' },
        ],
      },
    } as unknown as ChatConversationViewNode
    const window = new Map([
      [
        activityWindowKey(data),
        {
          rows: [
            {
              activityId: 'tool:between',
              kind: 'tool',
              status: 'completed',
              contentIndex: 2,
              rawDetail: JSON.stringify({ toolName: 'bash' }),
            } as AcpActivityView,
          ],
          unavailable: false,
        },
      ],
    ])
    const unavailable = normalizeAcpChatNodes(
      [assistant],
      new Map([[activityWindowKey(data), { rows: [], unavailable: true }]]),
    )
    const projected = normalizeAcpChatNodes([assistant], window)
    const reasoning = projected.find(
      (node) =>
        node.kind === 'assistant-step' &&
        (node as ChatNode<'assistant-step'>).data.blocks.some((block) => block.kind === 'reasoning'),
    )!
    const answer = projected.find(
      (node) =>
        node.kind === 'assistant-step' &&
        (node as ChatNode<'assistant-step'>).data.blocks.some(
          (block) => block.kind === 'text' && block.text === 'Visible answer',
        ),
    )!
    expect(unavailable.find((node) => node.kind === 'assistant-step')!.key).toBe('answer')
    expect(reasoning.key).toBe('answer:content:0')
    expect(answer.key).toBe('answer')
    const reloaded = normalizeAcpChatNodes([assistant], window)
    expect(
      reloaded.find(
        (node) =>
          node.kind === 'assistant-step' &&
          (node as ChatNode<'assistant-step'>).data.blocks.some(
            (block) => block.kind === 'text' && block.text === 'Visible answer',
          ),
      )!.key,
    ).toBe('answer')
  })

  it('updates the native anchor when a new activity row changes fractional segment ordering', () => {
    const data = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'profile',
      agentSessionId: 'agent',
      committedActivitySeq: 1,
    }
    const assistant = {
      key: 'answer',
      id: 'answer',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 10,
      location: {
        kind: 'step',
        turn: { turn: 1 },
        step: { data: { get: (key: string) => (key === 'acp-activity' ? data : undefined) } },
      },
      data: {
        status: 'settled',
        turn: 1,
        step: 1,
        blocks: [
          { kind: 'text', text: 'prefix' },
          { kind: 'text', text: 'answer' },
        ],
      },
    } as unknown as ChatConversationViewNode
    const before = normalizeAcpChatNodes(
      [assistant],
      new Map([
        [
          activityWindowKey(data),
          {
            rows: [
              {
                activityId: 'tool:last',
                kind: 'tool',
                status: 'completed',
                contentIndex: 1,
                rawDetail: JSON.stringify({ toolName: 'bash' }),
              } as AcpActivityView,
            ],
            unavailable: false,
          },
        ],
      ]),
    )
    const after = normalizeAcpChatNodes(
      [assistant],
      new Map([
        [
          activityWindowKey(data),
          {
            rows: [
              {
                activityId: 'tool:first',
                kind: 'tool',
                status: 'completed',
                contentIndex: 0,
                rawDetail: JSON.stringify({ toolName: 'bash' }),
              } as AcpActivityView,
              {
                activityId: 'tool:last',
                kind: 'tool',
                status: 'completed',
                contentIndex: 1,
                rawDetail: JSON.stringify({ toolName: 'bash' }),
              } as AcpActivityView,
            ],
            unavailable: false,
          },
        ],
      ]),
    )
    const priorAnswer = before.find(
      (node) =>
        node.kind === 'assistant-step' &&
        (node as ChatNode<'assistant-step'>).data.blocks.some(
          (block) => block.kind === 'text' && block.text === 'answer',
        ),
    )!
    const nextAnswer = after.find(
      (node) =>
        node.kind === 'assistant-step' &&
        (node as ChatNode<'assistant-step'>).data.blocks.some(
          (block) => block.kind === 'text' && block.text === 'answer',
        ),
    )!
    expect(nextAnswer.anchorSeq).not.toBe(priorAnswer.anchorSeq)
    expect(nextAnswer).not.toBe(priorAnswer)
  })

  it('keeps a shared prompt-window journal at its single marker when assistant-step ownership is ambiguous', () => {
    const data = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'profile',
      agentSessionId: 'agent',
      committedActivitySeq: 1,
    }
    const location = {
      kind: 'step',
      turn: { turn: 1 },
      step: { data: { get: (key: string) => (key === 'acp-activity' ? data : undefined) } },
    }
    const first = {
      key: 'first',
      id: 'first',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 10,
      location,
      data: { status: 'settled', turn: 1, step: 1, blocks: [{ kind: 'text', text: 'first message' }] },
    } as unknown as ChatConversationViewNode
    const second = {
      ...first,
      key: 'second',
      id: 'second',
      anchorSeq: 11,
      data: { status: 'settled', turn: 1, step: 1, blocks: [{ kind: 'text', text: 'second message' }] },
    } as ChatConversationViewNode
    const marker = { ...first, key: 'marker', kind: 'acp-activity', data } as ChatConversationViewNode
    const process = {
      ...first,
      key: 'process',
      kind: 'turn-process',
      data: { turn: 1, answerStep: 1, inlineReasoning: true, toolCallCount: 2 },
    } as ChatConversationViewNode
    const result = normalizeAcpChatNodes(
      [process, first, second, marker],
      new Map([
        [
          activityWindowKey(data),
          {
            rows: [
              {
                activityId: 'tool:one',
                kind: 'tool',
                status: 'completed',
                contentIndex: 0,
                rawDetail: JSON.stringify({ toolName: 'bash', rawInput: { command: 'true' } }),
              } as AcpActivityView,
            ],
            unavailable: false,
          },
        ],
      ]),
    )
    expect(result.filter((node) => node.kind === 'acp-activity')).toHaveLength(1)
    expect(
      result
        .filter((node) => node.kind === 'assistant-step')
        .map((node) => (node.data as { blocks: { text: string }[] }).blocks[0]!.text),
    ).toEqual(['first message', 'second message'])
    expect(result.filter((node) => node.kind === 'tool-call')).toHaveLength(0)
    expect(result.find((node) => node.kind === 'turn-process')!.data).toMatchObject({ toolCallCount: 2 })
  })

  it('creates one native builder and only upserts changed normalized nodes across stream deltas', () => {
    let creates = 0
    let replaces = 0
    let applies = 0
    const empty = {
      nodes: { values: () => [] },
      timeline: { turnOrder: [], turns: new Map() },
    } as unknown as ChatSnapshot
    const makeSnapshot = (nodes: readonly ChatConversationViewNode[]) =>
      ({
        nodes: { values: () => nodes },
        timeline: empty.timeline,
      }) as ChatSnapshot
    const view = {
      target: 'chat',
      create: () => {
        creates++
        return {
          empty,
          replace: ({ nodes }: { nodes: readonly ChatConversationViewNode[] }) => {
            replaces++
            return makeSnapshot(nodes)
          },
          apply: ({ upserts }: { upserts: readonly ChatConversationViewNode[] }) => {
            applies++
            return makeSnapshot(upserts)
          },
          publish: () => {},
        }
      },
    } as unknown as ConversationViewDefinition
    const data = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'profile',
      agentSessionId: 'agent',
      committedActivitySeq: 1,
    }
    const location = {
      kind: 'step',
      turn: { turn: 1 },
      step: { data: { get: (key: string) => (key === 'acp-activity' ? data : undefined) } },
    }
    const locations = new Map<string, typeof location>()
    const locationFor = (activity: typeof data) => {
      const key = activity.promptAnchorMessageId
      let value = locations.get(key)
      if (value === undefined) {
        value = {
          ...location,
          step: { data: { get: (name: string) => (name === 'acp-activity' ? activity : undefined) } },
        }
        locations.set(key, value)
      }
      return value
    }
    const assistant = (answer: string, key = 'answer', activity = data) =>
      ({
        key,
        id: key,
        kind: 'assistant-step',
        target: 'chat',
        visibility: 'visible',
        anchorSeq: key === 'answer' ? 10 : 8,
        location: locationFor(activity),
        data: {
          status: 'running',
          turn: 1,
          step: 1,
          blocks: [
            { kind: 'reasoning', text: 'stable' },
            { kind: 'text', text: answer },
          ],
        },
      }) as unknown as ChatConversationViewNode
    const process = {
      key: 'process',
      id: 'process',
      kind: 'turn-process',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 11,
      location: { kind: 'session' },
      data: { turn: 1, answerStep: 1, toolCallCount: 0, answerAnchorSeq: 10, inlineReasoning: true },
    } as unknown as ChatConversationViewNode
    const windows = new Map([
      [
        activityWindowKey(data),
        {
          rows: [
            {
              activityId: 'tool:one',
              kind: 'tool',
              status: 'completed',
              contentIndex: 1,
              rawDetail: JSON.stringify({ toolName: 'bash', rawInput: { command: 'true' } }),
            } as AcpActivityView,
          ],
          unavailable: false,
        },
      ],
    ])
    const projection = createChatProjection(view, undefined)
    const historicData = { ...data, promptAnchorMessageId: 'historic-prompt' }
    const projectionWindows = new Map([...windows, [activityWindowKey(historicData), { rows: [], unavailable: false }]])
    const historicNode = assistant('old answer', 'historic-answer', historicData)
    const first = stageChatProjection(
      projection,
      makeSnapshot([historicNode, assistant('answer 1'), process]),
      projectionWindows,
    )
    commitChatProjection(projection, first)
    const second = stageChatProjection(
      projection,
      makeSnapshot([historicNode, assistant('answer 2'), process]),
      projectionWindows,
    )
    const previous = projection.nodes
    expect(second.nodes.find((node) => node.key === 'historic-answer')).toBe(previous.get('historic-answer'))
    expect(second.nodes.find((node) => node.key === 'answer')).not.toBe(previous.get('answer'))
    expect(second.nodes.find((node) => node.key === 'process')).toBe(previous.get('process'))
    expect(second.upserts.map((node) => node.key)).toEqual(['answer'])
    commitChatProjection(projection, second)
    const sameValueDifferentSource = assistant('answer 2')
    const cacheRefresh = stageChatProjection(
      projection,
      makeSnapshot([historicNode, sameValueDifferentSource, process]),
      projectionWindows,
    )
    expect(cacheRefresh.changed).toBe(false)
    commitChatProjection(projection, cacheRefresh)
    expect(projection.normalizationCache.get('answer')?.source).toBe(sameValueDifferentSource)
    const insertedWindow = new Map([
      ...projectionWindows,
      [
        activityWindowKey(data),
        {
          rows: [
            {
              activityId: 'tool:inserted',
              kind: 'tool',
              status: 'completed',
              contentIndex: 0,
              rawDetail: JSON.stringify({ toolName: 'bash' }),
            } as AcpActivityView,
            {
              activityId: 'tool:one',
              kind: 'tool',
              status: 'completed',
              contentIndex: 1,
              rawDetail: JSON.stringify({ toolName: 'bash' }),
            } as AcpActivityView,
          ],
          unavailable: false,
        },
      ],
    ] as const)
    const third = stageChatProjection(
      projection,
      makeSnapshot([historicNode, sameValueDifferentSource, process]),
      insertedWindow,
    )
    expect(third.replace).toBe(false)
    expect(
      third.nodes.findIndex(
        (node) =>
          node.kind === 'tool-call' &&
          (node.data as { acpActivity?: { activityId: string } }).acpActivity?.activityId === 'tool:inserted',
      ),
    ).toBeLessThan(third.nodes.findIndex((node) => node.key === 'answer'))
    expect(third.nodes.find((node) => node.key === 'answer')!.anchorSeq).not.toBe(
      second.nodes.find((node) => node.key === 'answer')!.anchorSeq,
    )
    commitChatProjection(projection, third)
    expect(creates).toBe(1)
    expect(replaces).toBe(1)
    expect(applies).toBe(2)
  })
  it('publishes sidecar-only grouping changes through the persistent group source', () => {
    const empty = {
      nodes: { values: () => [] },
      timeline: { turnOrder: [], turns: new Map() },
    } as unknown as ChatSnapshot
    let builtNodes: readonly ChatConversationViewNode[] = []
    let latestInput: { kind: string } | undefined
    const makeSnapshot = (nodes: readonly ChatConversationViewNode[]) =>
      ({
        nodes: { values: () => nodes, get: (key: string) => nodes.find((node) => node.key === key) },
        timeline: empty.timeline,
      }) as ChatSnapshot
    const view = {
      target: 'chat',
      create: () => ({
        empty,
        replace: ({ nodes }: { nodes: readonly ChatConversationViewNode[] }) => {
          builtNodes = nodes
          latestInput = { kind: 'replace' }
          return makeSnapshot(nodes)
        },
        apply: ({ upserts }: { upserts: readonly ChatConversationViewNode[] }) => {
          const next = new Map(builtNodes.map((node) => [node.key, node]))
          for (const node of upserts) next.set(node.key, node)
          builtNodes = [...next.values()]
          latestInput = { kind: 'apply' }
          return makeSnapshot(builtNodes)
        },
        groupInput: () => latestInput,
        publish: () => {},
      }),
    } as unknown as ConversationViewDefinition
    const history = { key: 'earlier' as GroupKey, data: {}, members: [] }
    const activeKey = 'activity-group' as GroupKey
    const historyEntry = { kind: 'group', key: history.key }
    let removeActive = false
    const group = {
      create: () => ({ changed: false }),
      update: (context: { state: { changed: boolean } }, input: { kind: string }) => {
        latestInput = input
        context.state.changed = true
        return context.state
      },
      buildGroups: ({ state }: { state: { changed: boolean } }) => {
        if (!state.changed) return null
        state.changed = false
        const snapshot = { key: activeKey, data: {}, members: [] }
        const entries = [historyEntry, { kind: 'group', key: activeKey }]
        if (removeActive)
          return { entries: [historyEntry], groups: { kind: 'apply', upserts: [], removes: [activeKey] } }
        return latestInput?.kind === 'replace'
          ? { entries, groups: { kind: 'replace', snapshots: [history, snapshot] } }
          : { entries, groups: { kind: 'apply', upserts: [snapshot], removes: [] } }
      },
    } as unknown as ConversationGroupDefinition
    const projection = createChatProjection(view, group)
    const data = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'profile',
      agentSessionId: 'agent',
      committedActivitySeq: 1,
    }
    const assistant = {
      key: 'answer',
      id: 'answer',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 10,
      location: {
        kind: 'step',
        turn: { turn: 1 },
        step: { data: { get: (key: string) => (key === 'acp-activity' ? data : undefined) } },
      },
      data: { status: 'running', turn: 1, step: 1, blocks: [{ kind: 'text', text: 'answer' }] },
    } as unknown as ChatConversationViewNode
    const snapshot = (nodes: readonly ChatConversationViewNode[]) =>
      ({ nodes: { values: () => nodes }, timeline: empty.timeline }) as ChatSnapshot
    const unavailable = new Map([[activityWindowKey(data), { rows: [], unavailable: true }]])
    commitChatProjection(projection, stageChatProjection(projection, snapshot([assistant]), unavailable))
    expect(projection.groupSources.size).toBe(0)
    const before = projection.groupedView.entries
    const earlier = projection.groupedView.groupSource(history.key)
    expect(earlier.getSnapshot()).toBe(history)
    const historySet = vi.spyOn(earlier, 'set')
    const active = projection.groupedView.groupSource(activeKey)
    const observed: unknown[] = []
    const unsubscribe = active.subscribe(() => observed.push([active.getSnapshot(), projection.groupedView.entries]))
    const ready = new Map([
      [
        activityWindowKey(data),
        {
          rows: [
            {
              activityId: 'tool:ready',
              kind: 'tool',
              status: 'completed',
              contentIndex: 0,
              rawDetail: JSON.stringify({ toolName: 'bash' }),
            } as AcpActivityView,
          ],
          unavailable: false,
        },
      ],
    ])
    commitChatProjection(projection, stageChatProjection(projection, snapshot([assistant]), ready))
    expect(projection.groupedView.entries).not.toBe(before)
    expect(projection.groupedView.entries).toEqual([historyEntry, { kind: 'group', key: activeKey }])
    expect(projection.groupedView.groupSource(activeKey)).toBe(active)
    expect(observed).toEqual([[expect.objectContaining({ key: activeKey }), projection.groupedView.entries]])
    expect(projection.groupRevision.getSnapshot()).toBe(2)
    removeActive = true
    commitChatProjection(projection, stageChatProjection(projection, snapshot([assistant]), unavailable))
    expect(observed[1]).toEqual([undefined, [historyEntry]])
    removeActive = false
    commitChatProjection(projection, stageChatProjection(projection, snapshot([assistant]), ready))
    expect(observed[2]).toEqual([expect.objectContaining({ key: activeKey }), projection.groupedView.entries])
    expect(projection.groupedView.groupSource(activeKey)).toBe(active)
    expect(historySet).not.toHaveBeenCalled()
    unsubscribe()
  })
  it('preserves a later native answer while adding ACP tool counts to the same Turn', () => {
    const data = {
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'prompt',
      profileId: 'profile',
      agentSessionId: 'agent',
      committedActivitySeq: 1,
    }
    const location = {
      kind: 'step',
      turn: { turn: 1 },
      step: { data: { get: (key: string) => (key === 'acp-activity' ? data : undefined) } },
    }
    const assistant = {
      key: 'acp',
      id: 'acp',
      kind: 'assistant-step',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 10,
      location,
      data: {
        status: 'settled',
        turn: 1,
        step: 1,
        blocks: [
          { kind: 'reasoning', text: 'ACP reasoning' },
          { kind: 'text', text: 'ACP result' },
        ],
      },
    } as unknown as ChatConversationViewNode
    const process = {
      ...assistant,
      key: 'process',
      kind: 'turn-process',
      data: {
        turn: 1,
        answerStep: 2,
        answerAnchorSeq: 20,
        inlineReasoning: true,
        toolCallCount: 2,
      },
    } as ChatConversationViewNode
    const row = {
      activityId: 'call',
      activitySeq: 1,
      kind: 'tool',
      presentation: 'list_agents',
      status: 'completed',
      contentIndex: 0,
    } as AcpActivityView
    const result = normalizeAcpChatNodes(
      [process, assistant],
      new Map([[activityWindowKey(data as never), { rows: [row], unavailable: false }]]),
    )
    expect(result[0]!.data).toEqual({
      turn: 1,
      answerStep: 2,
      answerAnchorSeq: 20,
      inlineReasoning: true,
      toolCallCount: 3,
    })
  })

  it('preserves the host inline-reasoning flag in cold and warm ACP process projections', () => {
    const makeProjection = (
      key: string,
      inlineReasoning: boolean,
      blocks: readonly { kind: 'reasoning' | 'text'; text: string }[],
    ) => {
      const data: AcpActivityNodeData = {
        ownerDshSessionId: 'owner',
        promptAnchorMessageId: key,
        profileId: 'devin',
        agentSessionId: 'agent',
        committedActivitySeq: 1,
      }
      const location = {
        kind: 'step',
        turn: { turn: 2 },
        step: { step: 1, data: { get: (name: string) => (name === 'acp-activity' ? data : undefined) } },
      }
      const assistant = {
        key: `assistant-${key}`,
        id: `assistant-${key}`,
        kind: 'assistant-step',
        target: 'chat',
        visibility: 'visible',
        anchorSeq: 10,
        location,
        data: { status: 'settled', turn: 2, step: 1, blocks },
      } as unknown as ChatConversationViewNode
      const marker = {
        ...assistant,
        key: `marker-${key}`,
        id: `input:${key}`,
        kind: 'acp-activity',
        data,
      } as ChatConversationViewNode
      const process = {
        ...assistant,
        key: `process-${key}`,
        id: `process-${key}`,
        kind: 'turn-process',
        data: {
          turn: 2,
          answerStep: 1,
          answerAnchorSeq: 10,
          inlineReasoning,
          toolCallCount: 0,
        },
      } as ChatConversationViewNode
      const window = { rows: [], unavailable: false }
      return {
        nodes: [process, assistant, marker],
        windows: new Map([[activityWindowKey(data), window]]),
      }
    }
    const processData = (nodes: readonly ChatConversationViewNode[]) =>
      nodes.find((node) => node.kind === 'turn-process')!.data as { inlineReasoning: boolean }
    const cache = new Map<string, AcpNormalizationCacheEntry>()
    const nonempty = makeProjection('reasoning', true, [
      { kind: 'reasoning', text: 'A real private reasoning step.' },
      { kind: 'text', text: 'Visible answer.' },
    ])

    const cold = normalizeAcpChatNodes(nonempty.nodes, nonempty.windows, cache)
    expect(processData(cold).inlineReasoning).toBe(true)
    expect(
      cold.some(
        (node) =>
          node.kind === 'assistant-step' &&
          (node as ChatNode<'assistant-step'>).data.blocks.some(
            (block) => block.kind === 'reasoning' && block.text === 'A real private reasoning step.',
          ),
      ),
    ).toBe(true)

    const warm = normalizeAcpChatNodes(nonempty.nodes, nonempty.windows, cache)
    expect(processData(warm).inlineReasoning).toBe(true)

    const empty = makeProjection('empty-reasoning', false, [
      { kind: 'reasoning', text: ' \n ' },
      { kind: 'text', text: 'Visible answer.' },
    ])
    const noReasoning = normalizeAcpChatNodes(empty.nodes, empty.windows)
    expect(processData(noReasoning).inlineReasoning).toBe(false)
  })
})
