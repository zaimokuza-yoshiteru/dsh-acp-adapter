import { describe, expect, it } from 'vitest'
import { DevinLiveTeamRelays, devinPeerMessageOf } from '../../../scripts/devin-live-messages.ts'

describe('Devin native peer-message evidence', () => {
  it('reads target-side Agent relay identity and authored content without a send result or mailbox record', () => {
    const evidence = devinPeerMessageOf({
      id: 'native-message-1',
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'member-1' },
      content: [
        { type: 'text', text: 'Team message from checker:' },
        { type: 'text', text: 'EXACT_REPLY_MARKER' },
      ],
    })
    expect(evidence).toEqual({
      kind: 'agent-message',
      id: 'native-message-1',
      senderId: 'member-1',
      text: 'EXACT_REPLY_MARKER',
    })
    expect(evidence).not.toHaveProperty('processed')
    expect(evidence).not.toHaveProperty('status')
  })

  it('retains the historical mailbox identity independently of the enclosing user-message id', () => {
    expect(
      devinPeerMessageOf({
        id: 'enclosing-user-message',
        source: { kind: 'team-message', messageId: 'historical-message', senderId: 'member-old' },
        content: [{ type: 'text', text: 'Historical message body' }],
      }),
    ).toEqual({
      kind: 'team-message',
      id: 'historical-message',
      senderId: 'member-old',
      text: 'Historical message body',
    })
  })

  it('strips only the exact native framing and keeps sender-authored framing-like text', () => {
    const message = {
      id: 'native-adjacent-message',
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child' },
      content: [
        { type: 'text', text: 'Agent child sent a message: ' },
        { type: 'text', text: 'Team message from arbitrary prose: keep this body' },
      ],
    }
    expect(devinPeerMessageOf(message)?.text).toBe('Team message from arbitrary prose: keep this body')
    expect(
      devinPeerMessageOf({
        ...message,
        content: [{ type: 'text', text: 'Agent another sent a message: partial prose' }],
      })?.text,
    ).toBe('Agent another sent a message: partial prose')
  })

  it('strips the native named-agent path while retaining stable Session attribution', () => {
    expect(
      devinPeerMessageOf({
        id: 'message',
        source: { kind: 'agent-message', form: 'relay', senderSessionId: 'session-uuid' },
        content: [
          { type: 'text', text: 'Agent checker/nested-child sent a message: ' },
          { type: 'text', text: 'MARKER' },
        ],
      }),
    ).toEqual({ kind: 'agent-message', id: 'message', senderId: 'session-uuid', text: 'MARKER' })
  })

  it.each([
    { id: 'message', source: { kind: 'agent-message', form: 'notice', senderSessionId: 'child' } },
    { id: 'message', source: { kind: 'agent-message', form: 'relay' } },
    { id: '', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child' } },
    { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child' } },
    { id: 'message', source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'child' } },
    { id: 'message', source: { kind: 'team-message', senderId: 'child' } },
    { id: 'message', source: { kind: 'user' } },
  ])('rejects unrelated or incomplete attribution (%j)', (message) => {
    expect(
      devinPeerMessageOf({ ...message, content: [{ type: 'text', text: 'not peer acceptance proof' }] }),
    ).toBeUndefined()
  })

  it('does not turn a successful send tool result into native receipt evidence', () => {
    expect(devinPeerMessageOf({ sent: true })).toBeUndefined()
    expect(devinPeerMessageOf({ messageId: 'old-tool-result', status: 'accepted' })).toBeUndefined()
  })
})

describe('Devin Teams assignment and report accounting', () => {
  const setup = () => {
    const relays = new DevinLiveTeamRelays()
    for (const team of [0, 1]) relays.register('member-' + team, 'lead-' + team, 'Task ' + team, 'Marker ' + team)
    return relays
  }
  const native = (id: string, sender: string, body: string, guidance?: string) => ({
    id,
    source: { kind: 'agent-message', form: 'relay', senderSessionId: sender },
    content: [
      { type: 'text', text: 'Agent ' + (sender.startsWith('lead') ? 'lead' : 'checker') + ' sent a message: ' },
      { type: 'text', text: body },
      ...(guidance === undefined ? [] : [{ type: 'text', text: guidance }]),
    ],
  })
  const stages = ['queued', 'claimed', 'accepted'] as const
  const observe = (
    relays: DevinLiveTeamRelays,
    stage: (typeof stages)[number],
    target: string,
    message: ReturnType<typeof native>,
  ) => relays.observe(stage, target, message, devinPeerMessageOf(message)!)

  it('counts two member reports separately from both same-tree startup task relays seen in the macOS live trace', () => {
    const relays = setup()
    const recorded = []
    for (const team of [0, 1]) {
      const lead = 'lead-' + team
      const member = 'member-' + team
      const task = native('task-' + team, lead, 'Task ' + team, 'Your final answer is delivered automatically…')
      const report = native('report-' + team, member, 'Marker ' + team)
      for (const stage of stages) recorded.push(observe(relays, stage, member, task))
      for (const stage of stages) recorded.push(observe(relays, stage, lead, report))
      expect(relays.complete(member)).toBe(true)
    }
    expect(recorded.filter((kind) => kind === 'assignment')).toHaveLength(6)
    expect(recorded.filter((kind) => kind === 'report')).toHaveLength(6)
    expect(relays.unexpected).toBe(0)
  })

  it.each([
    ['cross-team startup', 'member-1', native('x', 'lead-0', 'Task 1')],
    ['cross-team report', 'lead-1', native('x', 'member-0', 'Marker 1')],
    ['extra authored text in task block', 'member-0', native('x', 'lead-0', 'Task 0 and extra work')],
    ['another member tool message', 'lead-0', native('x', 'member-0', 'Extra report')],
  ] as const)('rejects %s', (_reason, target, message) => {
    const relays = setup()
    expect(observe(relays, 'queued', target, message)).toBe('unexpected')
    expect(relays.unexpected).toBe(1)
  })

  it('rejects a second ID, repeated stage, and reused ID for a different Team', () => {
    const relays = setup()
    const task = native('task', 'lead-0', 'Task 0')
    expect(observe(relays, 'queued', 'member-0', task)).toBe('assignment')
    expect(observe(relays, 'claimed', 'member-0', { ...task, id: 'changed' })).toBe('unexpected')
    expect(observe(relays, 'queued', 'member-0', task)).toBe('unexpected')
    expect(observe(relays, 'queued', 'member-1', native('task', 'lead-1', 'Task 1'))).toBe('unexpected')
    const report = native('report', 'member-0', 'Marker 0')
    for (const stage of stages) expect(observe(relays, stage, 'lead-0', report)).toBe('report')
    expect(observe(relays, 'queued', 'lead-0', { ...report, id: 'second-send' })).toBe('unexpected')
    expect(relays.unexpected).toBe(4)
    expect(relays.complete('member-0')).toBe(false)
  })
})
