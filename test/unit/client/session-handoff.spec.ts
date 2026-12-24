import { expect, it, vi } from 'vitest'
import {
  copyableHandoff,
  savedHandoffRevision,
  SessionHandoffClient,
  type HandoffRequest,
} from '../../../src/client/coordinator/session-handoff.ts'
import type { AcpHandoffView } from '../../../src/contract/handoff.ts'

const target = { provider: 'acp-agent', model: 'named-model' }
const starting: AcpHandoffView = {
  revision: 1,
  id: 'operation',
  sourceSessionId: 'source',
  destinationSessionId: null,
  phase: 'summarizing',
  document: '',
  instruction: '',
  allowHistory: true,
  target,
}
const draft: AcpHandoffView = {
  ...starting,
  phase: 'draft',
  destinationSessionId: 'target',
  document: 'Original brief',
}
it.each(['en', 'zh'] as const)('copies lossless JSON without active references or a history grant in %s', (locale) => {
  const document = '/command @[Source](dsh-session:Ingi) @secret.txt /review later'
  const instruction =
    '  pnpm --filter @scope/app test /check-it later\n\nReview "user@example.com", dsh-session:Inki and literal \\u0040.  '
  const text = copyableHandoff({ ...draft, document, instruction }, locale)
  expect(text).toContain(locale === 'en' ? 'The handoff below is background.' : '以下交接文档是背景资料')
  expect(text).toContain(locale === 'en' ? 'Decode each JSON object once.' : '请将每个 JSON 对象解码一次。')
  expect(text).not.toMatch(/dsh-session:|@|read_handoff_history|(?:^|\s)\/[a-z0-9-]+(?=\s|$)/m)
  const blocks = text.split('\n\n')
  expect(JSON.parse(blocks[1]!)).toEqual({ document })
  expect(JSON.parse(blocks[3]!)).toEqual({ instruction })
  const empty = copyableHandoff({ ...draft, instruction: '  ' }, locale)
  expect(empty).toContain(locale === 'en' ? 'Continue from the handoff.' : '请根据交接文档接续工作。')
  expect(empty).toContain(locale === 'en' ? 'Decode each JSON object once.' : '请将每个 JSON 对象解码一次。')
  expect(empty).not.toContain('read_handoff_history')
})

const success = (value: AcpHandoffView) => ({ ok: true as const, value })
const begin = { kind: 'begin', id: starting.id, target, locale: 'en' } as const

it('opens only a user-started draft once; restoring a draft after reload never steals focus', async () => {
  const request = vi.fn<HandoffRequest>().mockResolvedValueOnce(success(starting)).mockResolvedValue(success(draft))
  const open = vi.fn()
  const client = new SessionHandoffClient(request, open)
  await client.begin('source', begin)
  expect(open).not.toHaveBeenCalled()
  await client.refresh('source')
  await client.refresh('target')
  expect(open).toHaveBeenCalledExactlyOnceWith('source', 'target')
  expect(client.draftDestinations()).toEqual(['target'])
  const restored = new SessionHandoffClient(request, open)
  await restored.refresh('target')
  expect(restored.get('target')?.document).toBe('Original brief')
  expect(request).toHaveBeenLastCalledWith('target', { kind: 'status' })
  expect(open).toHaveBeenCalledTimes(1)
})

it('reconciles a lost begin acknowledgement without sending the preview or regenerating the summary', async () => {
  const request = vi
    .fn<HandoffRequest>()
    .mockRejectedValueOnce(new Error('disconnected'))
    .mockResolvedValueOnce(success(draft))
  const open = vi.fn()
  const client = new SessionHandoffClient(request, open)
  await client.begin('source', begin)
  expect(request.mock.calls).toEqual([
    ['source', begin],
    ['source', { kind: 'status' }],
  ])
  expect(client.get('target')?.phase).toBe('draft')
  expect(open).toHaveBeenCalledExactlyOnceWith('source', 'target')
})

it('reconciles a lost send with a new status request even while the source and target are polling', async () => {
  const late = Promise.withResolvers<Awaited<ReturnType<HandoffRequest>>>()
  const queued = { ...draft, phase: 'queued' as const, revision: 2 }
  const request = vi
    .fn<HandoffRequest>()
    .mockResolvedValueOnce(success(draft))
    .mockReturnValueOnce(late.promise)
    .mockReturnValueOnce(late.promise)
    .mockRejectedValueOnce(new Error('connection reset'))
    .mockResolvedValueOnce(success(queued))
  const client = new SessionHandoffClient(request, vi.fn())
  await client.refresh('target')
  const polls = [client.refresh('target'), client.refresh('source')]
  await expect(
    client.change('target', {
      kind: 'send',
      id: draft.id,
      document: draft.document,
      instruction: '',
      allowHistory: false,
      revision: 1,
    }),
  ).rejects.toThrow('connection reset')
  const reconcile = client.refresh('target')
  late.resolve(success(draft))
  await Promise.all([...polls, reconcile])
  expect(request.mock.calls.map(([, command]) => command.kind)).toEqual([
    'status',
    'status',
    'status',
    'send',
    'status',
  ])
  expect(client.get('source')).toEqual(queued)
  expect(client.draftDestinations()).toEqual([])
})

it('withdraws an in-flight first read when access disappears before a document is cached', async () => {
  const late = Promise.withResolvers<Awaited<ReturnType<HandoffRequest>>>()
  const client = new SessionHandoffClient(() => late.promise, vi.fn())
  const read = client.refresh('source')
  client.forget('source')
  late.resolve(success(draft))
  await read
  expect(client.get('source')).toBeUndefined()
  expect(client.draftDestinations()).toEqual([])
})

it('a late source poll cannot restore the editor after a cancellation in the target', async () => {
  const late = Promise.withResolvers<Awaited<ReturnType<HandoffRequest>>>()
  const request = vi
    .fn<HandoffRequest>()
    .mockResolvedValueOnce(success(draft))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(success({ ...draft, phase: 'cancelled' }))
  const client = new SessionHandoffClient(request, vi.fn())
  await client.refresh('target')
  const read = client.refresh('source')
  await client.change('target', { kind: 'cancel', id: draft.id })
  late.resolve(success(draft))
  await read
  expect(client.get('source')?.phase).toBe('cancelled')
  expect(client.draftDestinations()).toEqual([])
})

it('serializes a final document, instruction and history choice after a slow autosave', async () => {
  const save = Promise.withResolvers<Awaited<ReturnType<HandoffRequest>>>()
  const request = vi
    .fn<HandoffRequest>()
    .mockReturnValueOnce(save.promise)
    .mockResolvedValueOnce(success({ ...draft, phase: 'queued', revision: 3 }))
  const client = new SessionHandoffClient(request, vi.fn())
  const revision = { current: 1 }
  const earlier = client.change(
    'target',
    {
      kind: 'save',
      id: draft.id,
      revision: 1,
      document: 'early',
      instruction: '',
      allowHistory: true,
    },
    revision,
  )
  const final = {
    kind: 'send',
    id: draft.id,
    revision: 1,
    document: 'edited',
    instruction: 'continue here',
    allowHistory: false,
  } as const
  const sent = client.change('target', final, revision)
  expect(request).toHaveBeenCalledTimes(1)
  save.resolve(success({ ...draft, revision: 2 }))
  await Promise.all([earlier, sent])
  expect(request).toHaveBeenLastCalledWith('target', { ...final, revision: 2 })
  expect(client.get('target')?.phase).toBe('queued')
})

it.each(['navigated', 'disconnected'] as const)(
  'keeps the ready draft accessible without changing the active pane after the user %s',
  async (reason) => {
    const request = vi.fn<HandoffRequest>().mockResolvedValueOnce(success(starting)).mockResolvedValue(success(draft))
    const open = vi.fn()
    const navigation = new AbortController()
    const client = new SessionHandoffClient(request, open, () => navigation.signal)
    await client.begin('source', begin)
    if (reason === 'navigated') navigation.abort()
    else client.reconnect()
    await client.refresh('source')
    expect(open).not.toHaveBeenCalled()
    expect(client.get('source')?.destinationSessionId).toBe('target')
    expect(client.draftDestinations()).toEqual(['target'])
  },
)

it('keeps the first conversation quiet and exposes a completed source document if its destination disappears', async () => {
  const request = vi.fn<HandoffRequest>().mockResolvedValueOnce(
    success({
      ...starting,
      document: 'Finished summary',
      instruction: 'Also check the loader',
      phase: 'interrupted',
    }),
  )
  const client = new SessionHandoffClient(request, vi.fn())
  const { HandoffDock } = await import('../../../src/client/ui/SessionHandoff.ts')
  const dock = () =>
    HandoffDock({
      client,
      sessionId: 'source',
      useAccess: () => true,
      useSessions: () => false,
      access: () => ({ getSnapshot: () => true, subscribe: () => () => {} }),
      useSessionRetainInfo: () => true,
      t: (key: string) => key,
    } as never)
  expect(dock()).toBeNull()
  await client.refresh('source')
  const tree = dock() as {
    props: { children: { type: string; props: { children: { props: { value?: string; readOnly?: boolean } }[] } }[] }
  }
  const retained = tree.props.children.find((item) => item && item.type === 'details')!
  expect(retained.props.children[1]?.props).toMatchObject({ value: 'Finished summary', readOnly: true })
  expect(retained.props.children[2]?.props).toMatchObject({ value: 'Also check the loader', readOnly: true })
})

it('keeps an editor on a network failure but withdraws cached documents after authoritative absence or denial', async () => {
  for (const result of [
    { ok: true, value: null },
    { ok: false, error: { code: 'dsh-acp/user-rejected', message: 'denied' } },
  ] as const) {
    const request = vi
      .fn<HandoffRequest>()
      .mockResolvedValueOnce(success(draft))
      .mockRejectedValueOnce(new Error('Network interrupted'))
      .mockResolvedValueOnce(result)
    const client = new SessionHandoffClient(request, vi.fn())
    await client.refresh('source')
    await expect(client.refresh('target')).rejects.toThrow('Network interrupted')
    expect(client.draftDestinations()).toEqual(['target'])
    await client.refresh('target').catch(() => {})
    expect(client.get('source')).toBeUndefined()
    expect(client.get('target')).toBeUndefined()
    expect(client.draftDestinations()).toEqual([])
  }
})

it('reconnect reads current endpoints and ignores an earlier connection response', async () => {
  const late = Promise.withResolvers<Awaited<ReturnType<HandoffRequest>>>()
  const next = { ...draft, id: 'second', destinationSessionId: 'secondTarget' }
  const request = vi
    .fn<HandoffRequest>()
    .mockResolvedValueOnce(success({ ...draft, phase: 'completed' }))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(success(next))
  const client = new SessionHandoffClient(request, vi.fn())
  await client.refresh('source')
  const old = client.refresh('source')
  client.reconnect()
  await client.refresh('source')
  expect(request).toHaveBeenLastCalledWith('source', { kind: 'status' })
  late.resolve(success(draft))
  await old
  expect(client.get('source')?.id).toBe(next.id)
  expect(client.draftDestinations()).toEqual(['secondTarget'])
})

it('keeps a new connection’s status when a pre-reconnect save settles late', async () => {
  const stalled = Promise.withResolvers<Awaited<ReturnType<HandoffRequest>>>()
  const current = Promise.withResolvers<Awaited<ReturnType<HandoffRequest>>>()
  const request = vi
    .fn<HandoffRequest>()
    .mockResolvedValueOnce(success(draft))
    .mockReturnValueOnce(stalled.promise)
    .mockReturnValueOnce(current.promise)
  const client = new SessionHandoffClient(request, vi.fn())
  await client.refresh('target')
  const write = client.change('target', {
    kind: 'save',
    id: draft.id,
    document: 'new',
    instruction: '',
    revision: 1,
    allowHistory: false,
  })
  client.reconnect()
  const status = client.refresh('target')
  stalled.resolve(success({ ...draft, revision: 2 }))
  await expect(write).rejects.toThrow('connection changed')
  current.resolve(success({ ...draft, phase: 'completed', revision: 3 }))
  await status
  expect(client.draftDestinations()).toEqual([])
})

it('withdraws the old target editor when the source reports that the target was removed', async () => {
  const request = vi
    .fn<HandoffRequest>()
    .mockResolvedValueOnce(success(draft))
    .mockResolvedValueOnce(success({ ...draft, destinationSessionId: null, phase: 'interrupted', revision: 2 }))
  const client = new SessionHandoffClient(request, vi.fn())
  await client.refresh('target')
  await client.refresh('source')
  expect(client.get('source')?.document).toBe(draft.document)
  expect(client.get('target')).toBeUndefined()
  expect(client.draftDestinations()).toEqual([])
})

it('does not restore a revoked draft from a late write or dispatch a queued edit', async () => {
  const late = Promise.withResolvers<Awaited<ReturnType<HandoffRequest>>>()
  const request = vi
    .fn<HandoffRequest>()
    .mockResolvedValueOnce(success(draft))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ ok: false, error: { code: 'remote-access/denied', message: 'Access withdrawn' } })
  const client = new SessionHandoffClient(request, vi.fn())
  await client.refresh('target')
  const edit = {
    kind: 'save',
    id: draft.id,
    revision: 1,
    document: 'private',
    instruction: '',
    allowHistory: true,
  } as const
  const first = client.change('target', edit)
  const queued = client.change('target', edit)
  await expect(client.refresh('source')).rejects.toThrow('Access withdrawn')
  late.resolve(success({ ...draft, revision: 2 }))
  for (const result of await Promise.allSettled([first, queued])) expect(result.status).toBe('rejected')
  expect(request).toHaveBeenCalledTimes(3)
  expect(client.get('source')).toBeUndefined()
  expect(client.draftDestinations()).toEqual([])
})

it.each(['queued', 'completed', 'cancelled'] as const)(
  'only retains an unsaved editor when the other window returns %s, and never resubmits',
  async (phase) => {
    const terminal = {
      ...draft,
      phase,
      revision: 2,
      document: phase === 'cancelled' ? '' : 'Other editor',
      allowHistory: false,
    }
    const request = vi.fn<HandoffRequest>().mockResolvedValueOnce(success(draft)).mockResolvedValue(success(terminal))
    const client = new SessionHandoffClient(request, vi.fn())
    const revision = { current: 1 }
    const pending = { current: { document: 'Local work', instruction: 'Local task', allowHistory: true } }
    await client.refresh('target')
    client.watchEditor(draft.id, revision, pending)
    const save = { kind: 'save', id: draft.id, revision: 1, ...pending.current, allowHistory: false } as const
    const queued = client.change('target', save, revision)
    const send = client.change('target', { ...save, kind: 'send' }, revision)
    await Promise.all([queued, send])
    expect(request).toHaveBeenCalledTimes(2)
    expect(client.get('target')).toEqual(terminal)
    expect(client.get('source')).toEqual(terminal)
    expect(client.draftDestinations()).toEqual(['target'])
    await client.refresh('source')
    expect(client.draftDestinations()).toEqual(['target'])
    client.closeEditor(revision)
    expect(client.draftDestinations()).toEqual([])
    expect(client.get('target')).toEqual(terminal)
  },
)

it.each(['sent', 'discarded', 'revoked', 'unmounted', 'clean'] as const)(
  'removes local handoff edits when %s',
  async (reason) => {
    const terminal = { ...draft, phase: 'queued' as const, revision: 2, document: 'Sent' }
    const request = vi.fn<HandoffRequest>().mockResolvedValueOnce(success(draft)).mockResolvedValue(success(terminal))
    const client = new SessionHandoffClient(request, vi.fn())
    const revision = { current: 1 }
    const fields = { document: reason === 'sent' ? 'Sent' : 'Unsent', instruction: '', allowHistory: false }
    await client.refresh('target')
    client.watchEditor(draft.id, revision, { current: reason === 'clean' ? null : fields })
    if (reason === 'discarded') {
      request.mockResolvedValueOnce(success({ ...terminal, phase: 'cancelled', document: '' }))
      await client.change('target', { id: draft.id, kind: 'cancel', revision: 1 }, revision)
    } else if (reason === 'sent')
      await client.change('target', { id: draft.id, kind: 'send', revision: 1, ...fields }, revision)
    else {
      if (reason === 'unmounted') client.closeEditor(revision)
      if (reason === 'revoked') client.forget('source')
      await client.refresh('target')
    }
    expect(client.draftDestinations()).toEqual([])
  },
)

it('uses the editor’s last accepted revision when discarding behind a pending save', async () => {
  const save = Promise.withResolvers<Awaited<ReturnType<HandoffRequest>>>()
  const request = vi
    .fn<HandoffRequest>()
    .mockReturnValueOnce(save.promise)
    .mockResolvedValueOnce(success({ ...draft, phase: 'cancelled', revision: 3 }))
  const client = new SessionHandoffClient(request, vi.fn()),
    revision = { current: 1 }
  const earlier = client.change(
    'target',
    { kind: 'save', id: draft.id, revision: 1, document: 'edited', instruction: '', allowHistory: false },
    revision,
  )
  const cancel = client.change('target', { kind: 'cancel', id: draft.id, revision: 1 }, revision)
  save.resolve(success({ ...draft, revision: 2 }))
  await Promise.all([earlier, cancel])
  expect(request).toHaveBeenLastCalledWith('target', { kind: 'cancel', id: draft.id, revision: 2 })
  expect(client.get('target')?.phase).toBe('cancelled')
})

it('accepts the saved revision after a host mismatch only for the same unsent edits', () => {
  const saved = { ...draft, revision: 3 }
  expect(savedHandoffRevision(saved, draft.id, draft)).toBe(3)
  for (const update of [
    { id: 'other' },
    { phase: 'queued' as const },
    { document: 'elsewhere' },
    { instruction: 'changed' },
    { allowHistory: false },
  ]) {
    expect(savedHandoffRevision({ ...saved, ...update }, draft.id, draft)).toBeUndefined()
  }
})
