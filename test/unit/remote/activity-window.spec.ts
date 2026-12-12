import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { AcpRemoteService } from '../../../src/remote/service.ts'
import type { AcpActivityView } from '../../../src/contract/remote.ts'

const row = (seq: number): AcpActivityView => ({
  dshSessionId: 'session-1',
  ownerDshSessionId: 'session-1',
  promptAnchorMessageId: 'visible',
  activityId: `tool-${seq}`,
  activitySeq: seq,
  revisionSeq: seq + 100,
  time: 1,
  kind: 'tool',
  status: 'completed',
  presentation: 'Tool',
})
function service(allowed = true) {
  const currentPage = vi.fn(async (_session: string, after: number, limit: number) =>
    [row(2), row(5), row(8)].filter((value) => value.activitySeq > after).slice(0, limit),
  )
  const head = vi.fn(async () => 200)
  return {
    currentPage,
    head,
    remote: new AcpRemoteService(new Context(), {
      registry: { agents: () => new Map(), probeCacheFor: () => undefined },
      ownedSessionReadGate: () => allowed,
      activityTimeline: {
        snapshot: async () => [],
        page: async () => [],
        snapshotPage: async () => [],
        currentPage,
        head,
      },
    }),
  }
}

describe('current activity window Remote', () => {
  it('pages current rows using the same fixed head and exact owner/turn filter', async () => {
    const { remote, currentPage, head } = service()
    const filter = { ownerDshSessionId: 'session-1', promptAnchorMessageId: 'visible' }
    const first = await remote.activityCurrentPage('session-1', { ...filter, limit: 2 })
    expect(first.activities.map((value) => value.activitySeq)).toEqual([2, 5])
    expect(first.nextActivitySeq).toBe(5)
    expect(currentPage).toHaveBeenCalledWith('session-1', 0, 3, filter, 200, undefined)
    const last = await remote.activityCurrentPage('session-1', {
      ...filter,
      limit: 2,
      afterActivitySeq: 5,
      afterActivityId: first.activities.at(-1)!.activityId,
      snapshotHead: first.head,
    })
    expect(last.activities.map((value) => value.activitySeq)).toEqual([8])
    expect(last.nextActivitySeq).toBeNull()
    expect(currentPage).toHaveBeenLastCalledWith('session-1', 5, 3, filter, 200, 'tool-5')
    expect(head).toHaveBeenCalledTimes(1)
    expect(head).toHaveBeenCalledWith('session-1')
  })

  it('reads a bounded batch at one freshly authorized watermark', async () => {
    const { remote, currentPage, head } = service()
    const request = {
      ownerDshSessionId: 'session-1',
      promptAnchorMessageIds: Array.from({ length: 16 }, (_, i) => `turn-${i}`),
    }
    const page = await remote.activityCurrentWindows('session-1', request)
    expect(head).toHaveBeenCalledExactlyOnceWith('session-1')
    expect(page.windows.map((w) => w.promptAnchorMessageId)).toEqual(request.promptAnchorMessageIds)
    expect(currentPage).toHaveBeenCalledTimes(16)
    for (const anchor of request.promptAnchorMessageIds)
      expect(currentPage).toHaveBeenCalledWith(
        'session-1',
        0,
        13,
        { ownerDshSessionId: 'session-1', promptAnchorMessageId: anchor },
        page.head,
      )
    const denied = service(false)
    await expect(denied.remote.activityCurrentWindows('session-1', request)).rejects.toMatchObject({
      code: 'dsh-acp/user-rejected',
    })
    expect(denied.head).not.toHaveBeenCalled()
    for (const anchors of [[], [...request.promptAnchorMessageIds, 'extra'], ['dup', 'dup'], ['']]) {
      await expect(
        remote.activityCurrentWindows('session-1', { ...request, promptAnchorMessageIds: anchors }),
      ).rejects.toMatchObject({ code: 'gateway/bad-request' })
    }
    expect(head).toHaveBeenCalledTimes(1)
  })

  it('authorizes before reading and rejects missing turn identities', async () => {
    const denied = service(false)
    await expect(
      denied.remote.activityCurrentPage('session-1', {
        ownerDshSessionId: 'session-1',
        promptAnchorMessageId: 'visible',
      }),
    ).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(denied.currentPage).not.toHaveBeenCalled()
    const allowed = service()
    await expect(
      allowed.remote.activityCurrentPage('session-1', { ownerDshSessionId: '', promptAnchorMessageId: '' }),
    ).rejects.toMatchObject({ code: 'gateway/bad-request' })
    expect(allowed.currentPage).not.toHaveBeenCalled()
  })
})
