import { describe, expect, it } from 'vitest'
import { activitiesForNotification } from '../../../src/host/composition/notification-activities.ts'

describe('history fork control notifications', () => {
  it('does not append a cursor activity after an answer, preserving the native turn tail', () => {
    const rows = activitiesForNotification(
      {
        sessionId: 'source',
        update: {
          sessionUpdate: 'cursor_update',
          cursorId: 'internal-cursor',
          capabilities: { fork: {} },
          anchor: { type: 'agent_message', messageId: 'answer', position: 'after' },
        },
      },
      'cursor-fallback',
    )
    expect(rows).toEqual([])
  })
})
