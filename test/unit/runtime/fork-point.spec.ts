import { describe, expect, it } from 'vitest'
import { AcpPromptForkPoints, AcpSessionForkCursors } from '../../../src/runtime/session/fork-point.ts'
import type { AcpSessionNotification } from '../../../src/protocol/v1/types.ts'
import type { AcpCursorUpdate } from '../../../src/contract/fork-point.ts'

const codex = { name: '@agentclientprotocol/codex-acp', version: '2.6.0' }
const message = (messageId?: string): AcpSessionNotification => ({
  sessionId: 'parent',
  update: {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'answer' },
    ...(messageId === undefined ? {} : { messageId }),
  },
})
const cursor = (
  id: string,
  messageId: string,
  extra: object = {},
): AcpSessionNotification & { update: AcpCursorUpdate } => ({
  sessionId: 'parent',
  update: {
    sessionUpdate: 'cursor_update',
    cursorId: id,
    capabilities: { fork: {} },
    anchor: { type: 'agent_message', messageId, position: 'after' },
    ...extra,
  },
})

describe('completed ACP prompt fork positions', () => {
  it('prefers a standard cursor and rejects a malformed or interrupted private position', () => {
    const points = new AcpPromptForkPoints()
    points.observe(message('step-3'))
    expect(points.completed(null, true)).toEqual({ kind: 'antigravity-message', messageId: 'step-3' })
    points.observe(cursor('c', 'step-3'))
    expect(points.completed(null, true)).toEqual({ kind: 'cursor', cursorId: 'c' })
    for (const last of [
      message(),
      message('step-01'),
      message('step-1'),
      {
        sessionId: 'parent',
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'next' } },
      } as const,
    ]) {
      const malformed = new AcpPromptForkPoints()
      malformed.observe(message('step-2'))
      malformed.observe(last)
      expect(malformed.completed(null, true)).toBeUndefined()
    }
  })
  it('keeps immutable cursor identity across prompt boundaries', () => {
    const cursors = new AcpSessionForkCursors()
    const first = new AcpPromptForkPoints(cursors)
    first.observe(message('answer-a'))
    first.observe(cursor('cursor-a', 'answer-a'))
    expect(first.completed({ name: 'generic' })).toEqual({ kind: 'cursor', cursorId: 'cursor-a' })
    const second = new AcpPromptForkPoints(cursors)
    second.observe(message('answer-b'))
    second.observe(cursor('cursor-a', 'answer-b'))
    second.observe(cursor('cursor-a', 'answer-b'))
    expect(second.completed({ name: 'generic' })).toBeUndefined()
    expect(cursors.available('cursor-a')).toBe(false)
  })

  it('copies issued anchors and ignores future anchor kinds when selecting a position', () => {
    const cursors = new AcpSessionForkCursors()
    const update = cursor('cursor-a', 'answer-a').update
    cursors.observe(update)
    Object.assign(update.anchor!, { messageId: 'answer-b' })
    expect(cursors.after({ type: 'agent_message', id: 'answer-a' })).toEqual({ kind: 'cursor', cursorId: 'cursor-a' })
    const future = new AcpSessionForkCursors()
    future.observe(
      cursor('future', 'answer-a', { anchor: { type: 'future', position: 'after', messageId: 'answer-a' } }).update,
    )
    expect(future.after({ type: 'agent_message', id: 'answer-a' })).toBeUndefined()
    cursors.observe(update)
    expect(cursors.available('cursor-a')).toBe(false)
  })

  it('rejects oversized cursor identities until a fresh replay', () => {
    const cursors = new AcpSessionForkCursors()
    cursors.observe(cursor('saved', 'answer-a').update)
    cursors.observe(cursor('x'.repeat(4097), 'answer-a').update)
    expect(cursors.available('saved')).toBe(false)
    expect(cursors.after({ type: 'agent_message', id: 'answer-a' })).toBeUndefined()
    cursors.resetForReplay()
    cursors.observe(cursor('saved', 'answer-a').update)
    expect(cursors.available('saved')).toBe(true)
  })

  it('replaces the catalog on full replay and permits replay-specific anchors', () => {
    const cursors = new AcpSessionForkCursors()
    cursors.observe(cursor('cursor-a', 'answer-a').update)
    cursors.observe(cursor('cursor-b', 'answer-b').update)
    cursors.resetForReplay()
    cursors.observe(cursor('cursor-a', 'replayed-a').update)
    expect(cursors.available('cursor-a')).toBe(true)
    expect(cursors.available('cursor-b')).toBe(false)
    expect(cursors.after({ type: 'agent_message', id: 'replayed-a' })).toEqual({ kind: 'cursor', cursorId: 'cursor-a' })
    expect(cursors.after({ type: 'agent_message', id: 'answer-a' })).toBeUndefined()
  })

  it('retains a revocation without a repeated anchor and bounds the catalog', () => {
    const cursors = new AcpSessionForkCursors()
    cursors.observe({ sessionUpdate: 'cursor_update', cursorId: 'saved', capabilities: null })
    expect(cursors.available('saved')).toBe(false)
    for (let index = 0; index < 4096; index++)
      cursors.observe({ sessionUpdate: 'cursor_update', cursorId: String(index), capabilities: { fork: {} } })
    expect(cursors.available('0')).toBe(false)
    cursors.resetForReplay()
    cursors.observe(cursor('fresh', 'answer-fresh').update)
    expect(cursors.available('fresh')).toBe(true)
  })

  it('does not match the wrong identifier field of an anchor', () => {
    const points = new AcpPromptForkPoints()
    points.observe(message('answer-a'))
    points.observe(
      cursor('cursor-a', 'answer-a', {
        anchor: { type: 'agent_message', toolCallId: 'answer-a', position: 'after' },
      }),
    )
    expect(points.completed({ name: 'generic' })).toBeUndefined()
  })

  it('accepts an explicit cursor after a final identified thought', () => {
    const points = new AcpPromptForkPoints()
    points.observe({
      sessionId: 'parent',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        messageId: 'thought-a',
        content: { type: 'text', text: 'thought' },
      },
    })
    points.observe(
      cursor('cursor-thought', 'thought-a', {
        anchor: { type: 'agent_thought', messageId: 'thought-a', position: 'after' },
      }),
    )
    expect(points.completed({ name: 'generic' })).toEqual({ kind: 'cursor', cursorId: 'cursor-thought' })
    expect(points.completed(codex)).toEqual({ kind: 'cursor', cursorId: 'cursor-thought' })
  })

  it('prefers an Agent-issued cursor over the Codex compatibility extension', () => {
    const points = new AcpPromptForkPoints()
    points.observe(message('answer-a'))
    points.observe(cursor('cursor-a', 'answer-a'))
    expect(points.completed(codex)).toEqual({ kind: 'cursor', cursorId: 'cursor-a' })
  })

  it('keeps explicit cursors provider independent', () => {
    const points = new AcpPromptForkPoints()
    points.observe(message('answer-a'))
    points.observe(cursor('cursor-a', 'answer-a'))
    expect(points.completed({ name: 'another-agent', version: '1' })).toEqual({ kind: 'cursor', cursorId: 'cursor-a' })
  })

  it('does not use an earlier cursor after another answer arrives', () => {
    const points = new AcpPromptForkPoints()
    points.observe(message('answer-a'))
    points.observe(cursor('cursor-a', 'answer-a'))
    points.observe(message('answer-b'))
    expect(points.completed({ name: 'another-agent' })).toBeUndefined()
    expect(points.completed(codex)).toEqual({ kind: 'codex-message', messageId: 'answer-b' })
  })

  it.each([null, {}, { fork: null }])('honors cursor capability revocation %j', (capabilities) => {
    const points = new AcpPromptForkPoints()
    points.observe(message('answer-a'))
    points.observe(cursor('cursor-a', 'answer-a'))
    points.observe({
      sessionId: 'parent',
      update: { sessionUpdate: 'cursor_update', cursorId: 'cursor-a', capabilities },
    })
    expect(points.completed({ name: 'another-agent' })).toBeUndefined()
  })

  it('preserves capabilities when a cursor patch omits them', () => {
    const points = new AcpPromptForkPoints()
    points.observe(message('answer-a'))
    points.observe(cursor('cursor-a', 'answer-a'))
    points.observe({ sessionId: 'parent', update: { sessionUpdate: 'cursor_update', cursorId: 'cursor-a' } })
    expect(points.completed({ name: 'another-agent' })).toEqual({ kind: 'cursor', cursorId: 'cursor-a' })
  })

  it('rejects moving the anchor of an issued cursor', () => {
    const points = new AcpPromptForkPoints()
    points.observe(message('answer-a'))
    points.observe(cursor('cursor-a', 'answer-a'))
    points.observe(message('answer-b'))
    points.observe(cursor('cursor-a', 'answer-b'))
    points.observe(cursor('cursor-a', 'answer-b'))
    expect(points.completed({ name: 'another-agent' })).toBeUndefined()
  })

  it('does not manufacture a before-message cursor as an after-message position', () => {
    const points = new AcpPromptForkPoints()
    points.observe(message('answer-a'))
    points.observe(
      cursor('cursor-a', 'answer-a', { anchor: { type: 'agent_message', messageId: 'answer-a', position: 'before' } }),
    )
    expect(points.completed({ name: 'another-agent' })).toBeUndefined()
  })

  it('does not offer a message position after later tools or unidentifiable content', () => {
    const points = new AcpPromptForkPoints()
    points.observe(message('answer-a'))
    points.observe({ sessionId: 'parent', update: { sessionUpdate: 'tool_call', toolCallId: 'tool-a', title: 'Tool' } })
    expect(points.completed(codex)).toBeUndefined()
    points.observe(message())
    expect(points.completed(codex)).toBeUndefined()
  })

  it('only identifies the vendor wire format; version does not establish the cut', () => {
    const points = new AcpPromptForkPoints()
    points.observe(message('answer-a'))
    expect(points.completed({ name: 'another-agent', version: '2.6.0' })).toBeUndefined()
    for (const version of ['2.5.0', '2.7.0', 'next', undefined])
      expect(points.completed({ name: codex.name, ...(version ? { version } : {}) })).toEqual({
        kind: 'codex-message',
        messageId: 'answer-a',
      })
  })
})
