import { describe, expect, it } from 'vitest'
import { DevinLiveReplies } from '../../../scripts/devin-live-replies.ts'

const marker = 'MEMBER_REPORT'
const markers = new Set([marker])

describe('Devin live Lead reply evidence', () => {
  it('retains the exact turn 2 reply when macOS Lead 1 mentions the marker again on turn 3', () => {
    // macOS CI 48055182532: the report entered at seq 22. Both replies preceded the later check of this Lead.
    const replies = new DevinLiveReplies()
    replies.observe('lead-1', 2, 23, marker, markers)
    replies.observe('lead-1', 3, 31, 'Already reported ' + marker, markers)

    expect(replies.hasReply('lead-1', marker, 2, 22, false)).toBe(true)
    expect(replies.hasReply('lead-1', marker, 2, 22, true)).toBe(true)
    expect(replies.hasReply('lead-1', marker, 3, 22, false)).toBe(true)
    expect(replies.hasReply('lead-1', marker, 3, 22, true)).toBe(false)
  })

  it('requires a matching observation strictly after the receipt sequence', () => {
    const replies = new DevinLiveReplies()
    replies.observe('lead-1', 2, 21, marker, markers)
    replies.observe('lead-1', 2, 22, marker, markers)
    replies.observe('lead-1', 2, 23, 'Acknowledged', markers)

    expect(replies.hasReply('lead-1', marker, 2, 22, false)).toBe(false)
    expect(replies.hasReply('lead-1', marker, 2, 21, true)).toBe(true)
  })

  it('keeps the session and the receipt turn even when another Lead or a later turn replies exactly', () => {
    const replies = new DevinLiveReplies()
    replies.observe('lead-0', 2, 23, marker, markers)
    replies.observe('lead-1', 3, 31, marker, markers)

    expect(replies.hasReply('lead-1', marker, 2, 22, false)).toBe(false)
    expect(replies.hasReply('lead-0', marker, 2, 22, true)).toBe(true)
    expect(replies.hasReply('lead-1', marker, 3, 22, true)).toBe(true)
  })

  it('uses the matching occurrence in the same turn for exact and containing replies', () => {
    const replies = new DevinLiveReplies()
    replies.observe('lead-1', 2, 21, marker, markers)
    replies.observe('lead-1', 2, 23, 'Received ' + marker, markers)

    expect(replies.hasReply('lead-1', marker, 2, 22, true)).toBe(false)
    expect(replies.hasReply('lead-1', marker, 2, 22, false)).toBe(true)

    replies.observe('lead-1', 2, 25, marker, markers)
    replies.observe('lead-1', 2, 27, 'Final status: ' + marker, markers)

    expect(replies.hasReply('lead-1', marker, 2, 23, true)).toBe(true)
    expect(replies.hasReply('lead-1', marker, 2, 25, true)).toBe(false)
    expect(replies.hasReply('lead-1', marker, 2, 25, false)).toBe(true)
  })
})
