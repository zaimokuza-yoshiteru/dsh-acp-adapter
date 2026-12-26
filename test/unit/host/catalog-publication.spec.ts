import { liveProjectionSnapshot } from '../../support/projections.ts'
import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'
import { installExternalChildCatalog } from '../../../src/host/subagent/catalog-publication.ts'

function fixture() {
  const deleted = new Set<string>()
  const rows: { id: string }[] = []
  const events: unknown[] = []
  let loaded = false,
    available = false
  let onDeleted!: (event: { sessionIds: string[] }) => void
  let created!: (session: Session) => void, injected!: () => void, dispose!: () => void
  let parent = {
    id: 'parent',
    append(type: string, data: { childId: string }) {
      events.push({ type, data })
      rows.push({ id: data.childId })
    },
  } as Session
  const flush = vi.fn(async () => true)
  const ctx = {
    effect: (setup: () => () => void) => {
      dispose = setup()
    },
    on: (event: string, fn: typeof created | typeof onDeleted) => {
      if (event === 'session/created') created = fn as typeof created
      if (event === 'workspace/session-deleted') onDeleted = fn as typeof onDeleted
    },
    inject: (_keys: string[], fn: typeof injected) => {
      injected = fn
    },
    logger: { warn: vi.fn() },
    sessionProjections: {
      getProjections: () => liveProjectionSnapshot({ subagentCatalog: available ? rows : undefined }),
    },
  } as unknown as Context
  const publish = installExternalChildCatalog(
    ctx,
    { get: () => (loaded ? parent : undefined), flush },
    { isSessionDeleted: (id) => deleted.has(id) },
  )
  const header = (id: string) => ({ id, parentSession: 'parent', createdAt: 123 }) as SessionHeader
  return {
    events,
    deleted,
    announce: (...sessionIds: string[]) => onDeleted({ sessionIds }),
    rows,
    flush,
    publish,
    header,
    dispose: () => dispose(),
    load() {
      loaded = true
      created(parent)
    },
    replace() {
      rows.length = 0
      parent = { ...parent }
      created(parent)
      return parent
    },
    enable() {
      available = true
      injected()
    },
  }
}

it('publishes queued children when the parent and native catalog become available, without activating an Agent', async () => {
  const f = fixture()
  await f.publish(f.header('child'), 'Worker')
  expect(f.events).toEqual([])
  f.load()
  await Promise.resolve()
  expect(f.events).toEqual([])
  f.enable()
  await vi.waitFor(() => expect(f.flush).toHaveBeenCalledOnce())
  expect(f.events).toEqual([
    {
      type: 'subagent/catalog',
      data: { version: 0, childId: 'child', childCreatedAt: 123, mode: 'one-shot', label: 'Worker' },
    },
  ])
  await f.publish(f.header('child'), 'Worker')
  expect(f.events).toHaveLength(1)
  f.dispose()
  await f.publish(f.header('ignored'), 'Disposed')
  expect(f.events).toHaveLength(1)
})

it('serializes concurrent publications and retries a failed flush without duplicating discovery facts', async () => {
  const f = fixture()
  f.load()
  f.enable()
  await new Promise((resolve) => setTimeout(resolve, 0))
  f.flush.mockResolvedValueOnce(false)
  await expect(f.publish(f.header('one'), 'One')).rejects.toThrow('NOT_DURABLE')
  await Promise.all([f.publish(f.header('one'), 'One'), f.publish(f.header('two'), 'Two')])
  expect(f.rows).toEqual([{ id: 'one' }, { id: 'two' }])
  f.dispose()
})

it('keeps queued discovery for the replacement parent when the old flush finishes late', async () => {
  const f = fixture()
  f.load()
  f.enable()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<boolean>()
  f.flush.mockImplementationOnce(async () => {
    entered.resolve()
    return await release.promise
  })
  const publishing = f.publish(f.header('first'), 'First')
  await entered.promise
  const replacement = f.replace()
  const next = f.publish(f.header('second'), 'Second')
  release.resolve(true)
  await Promise.all([publishing, next])
  expect(f.rows).toEqual([{ id: 'first' }, { id: 'second' }])
  expect(f.flush).toHaveBeenLastCalledWith(replacement)
  f.dispose()
})

it('awaits an accepted catalog flush before disposing its publication owner', async () => {
  const f = fixture()
  f.load()
  f.enable()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<boolean>()
  f.flush.mockImplementationOnce(async () => {
    entered.resolve()
    return await release.promise
  })
  const publishing = f.publish(f.header('accepted'), 'Accepted')
  await entered.promise
  let disposed = false
  const closing = Promise.resolve(f.dispose()).then(() => {
    disposed = true
  })
  try {
    await Promise.resolve()
    expect(disposed).toBe(false)
  } finally {
    release.resolve(true)
  }
  await publishing
  await closing
  expect(f.events).toHaveLength(1)
})

it('drops queued discovery on confirmed deletion and rechecks tombstones written by another Host', async () => {
  const f = fixture()
  await f.publish(f.header('announced'), 'Worker')
  await f.publish(f.header('external'), 'Worker')
  await f.publish(f.header('live'), 'Worker')
  f.announce('announced')
  f.deleted.add('external')
  f.enable()
  f.load()
  await vi.waitFor(() => expect(f.flush).toHaveBeenCalledOnce())
  f.deleted.add('parent')
  await f.publish(f.header('late'), 'Worker')
  expect(f.rows).toEqual([{ id: 'live' }])
  await f.dispose()
})
