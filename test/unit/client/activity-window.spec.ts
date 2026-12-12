import { describe, expect, it, vi } from 'vitest'
import { readActivityWindow } from '../../../src/client/data/activity-window.ts'
import type { AcpActivityView } from '../../../src/contract/remote.ts'

const row = (activitySeq: number, revisionSeq = activitySeq): AcpActivityView => ({
  dshSessionId: 'session-1',
  ownerDshSessionId: 'session-1',
  promptAnchorMessageId: 'visible',
  activityId: `tool-${activitySeq}`,
  activitySeq,
  revisionSeq,
  time: 1,
  kind: 'tool',
  status: 'completed',
  presentation: 'Tool',
})

describe('visible-turn activity paging', () => {
  it('loads only the addressed turn and pins every page to its opening watermark', async () => {
    const activityCurrentPage = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        value: { sessionId: 'session-1', head: 10_000, activities: [row(2, 9000)], nextActivitySeq: 2 },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          sessionId: 'session-1',
          head: 10_000,
          activities: [{ ...row(2, 9400), activityId: 'tool-2b' }, row(9, 9500)],
          nextActivitySeq: null,
        },
      })
    const pages: readonly AcpActivityView[][] = []
    const received = pages as AcpActivityView[][]
    const signal = new AbortController().signal
    await readActivityWindow({ activityCurrentPage } as never, 'session-1', 'session-1', 'visible', signal, (values) =>
      received.push([...values]),
    )
    expect(activityCurrentPage).toHaveBeenNthCalledWith(
      1,
      'session-1',
      { ownerDshSessionId: 'session-1', promptAnchorMessageId: 'visible', afterActivitySeq: 0, limit: 100 },
      signal,
    )
    expect(activityCurrentPage).toHaveBeenNthCalledWith(
      2,
      'session-1',
      {
        ownerDshSessionId: 'session-1',
        promptAnchorMessageId: 'visible',
        afterActivitySeq: 2,
        afterActivityId: 'tool-2',
        limit: 100,
        snapshotHead: 10_000,
      },
      signal,
    )
    expect(received.flat().map((value) => value.activityId)).toEqual(['tool-2', 'tool-2b', 'tool-9'])
  })

  it('rejects another turn or session instead of treating it as valid history', async () => {
    const publish = vi.fn()
    const remote = {
      activityCurrentPage: async () => ({
        ok: true,
        value: {
          sessionId: 'session-1',
          head: 10,
          nextActivitySeq: null,
          activities: [{ ...row(1), promptAnchorMessageId: 'unrequested' }],
        },
      }),
    }
    await expect(
      readActivityWindow(remote as never, 'session-1', 'session-1', 'visible', new AbortController().signal, publish),
    ).rejects.toThrow('foreign or invalid row')
    expect(publish).not.toHaveBeenCalled()
  })

  it('discards a page completed after the view has been released', async () => {
    const abort = new AbortController()
    const publish = vi.fn()
    const remote = {
      activityCurrentPage: async () => {
        abort.abort()
        return { ok: true, value: { sessionId: 'session-1', head: 1, activities: [row(1)], nextActivitySeq: null } }
      },
    }
    await expect(
      readActivityWindow(remote as never, 'session-1', 'session-1', 'visible', abort.signal, publish),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(publish).not.toHaveBeenCalled()
  })

  it('surfaces a failed page and refuses a non-advancing cursor', async () => {
    const failure = new Error('history unavailable')
    await expect(
      readActivityWindow(
        { activityCurrentPage: async () => ({ ok: false, error: failure }) } as never,
        'session-1',
        'session-1',
        'visible',
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toBe(failure)
    await expect(
      readActivityWindow(
        {
          activityCurrentPage: async () => ({
            ok: true,
            value: {
              sessionId: 'session-1',
              head: 10,
              activities: [],
              nextActivitySeq: 0,
            },
          }),
        } as never,
        'session-1',
        'session-1',
        'visible',
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toThrow('did not advance')
  })
})
