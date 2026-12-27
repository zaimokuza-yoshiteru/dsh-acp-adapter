import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AcpAuditNavigation, auditAccessCurrent } from '../../../src/client/ui/audit-view-visibility.ts'
import { createAcpAuditEntry } from '../../../src/client/ui/AcpAuditEntry.ts'
import { createAcpJsonStringWrapping } from '../../../src/client/ui/json-tree.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

function target(sessionId: SessionId) {
  return { sessionId, canExport: true, canReadRecovery: true }
}

function fixture() {
  const acp = SessionId('acp')
  const other = SessionId('other')
  let current: string | undefined = acp
  const locale = createSnapshotStore(en)
  const navigation = new AcpAuditNavigation(({ sessionId }) => sessionId === current)
  const menu = navigation.menu(locale, () => locale.getSnapshot().auditOpen)
  const present = vi.fn<(isCurrent: () => boolean) => void>()
  const items = (sessionId = acp) => menu.resolve({ sessionId }, new AbortController().signal)
  const frames: Array<() => void> = []
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback))
  return {
    navigate: (sessionId?: string) => {
      current = sessionId
    },
    navigation,
    menu,
    locale,
    acp,
    other,
    present,
    items,
    frames,
  }
}

describe('session-scoped troubleshooting', () => {
  it('publishes an observed, localized Session Header action only to the verified target', async () => {
    const { navigation, menu, locale, acp, other, present, items, frames } = fixture()
    expect(menu.target).toBe('sessionHeader')
    expect(await items()).toEqual([])
    const changed = vi.fn()
    const unwatch = menu.observe!({ sessionId: acp }).map((source) => source.subscribe(changed))
    const retire = navigation.claim(target(acp), present)
    expect(changed).toHaveBeenCalledOnce()
    expect(await items(other)).toEqual([])
    expect(await items()).toMatchObject([{ label: en.auditOpen }])
    locale.set(zh)
    expect(changed).toHaveBeenCalledTimes(2)
    const rows = await items()
    expect(rows).toMatchObject([{ label: zh.auditOpen }])
    await rows[0]!.run!()
    expect(present).not.toHaveBeenCalled()
    frames.shift()!()
    expect(present).toHaveBeenCalledOnce()
    const active = present.mock.calls[0]![0]
    expect(active()).toBe(true)
    retire()
    expect(active()).toBe(false)
    expect(await items()).toEqual([])
    expect(changed).toHaveBeenCalledTimes(3)
    unwatch.forEach((stop) => stop())
  })

  it('ignores captured actions if access is withdrawn, including before the next React commit', async () => {
    const { navigate, navigation, acp, other, present, items, frames } = fixture()
    navigation.claim(target(other), present)
    expect(navigation.target.getSnapshot()).toBeNull()
    navigation.claim(target(acp), present)
    const owner = navigation.target.getSnapshot()!
    navigation.open(owner)
    const active = present.mock.calls[0]![0]
    await (
      await items()
    )[0]!.run!()
    navigate()
    expect(active()).toBe(false)
    expect(await items()).toEqual([])
    navigation.open(owner)
    frames.shift()!()
    expect(present).toHaveBeenCalledOnce()
  })

  it('does not retarget old menu or recovery actions across remounts or plugin disposal', async () => {
    const { navigation, acp, present, items, frames } = fixture()
    const retire = navigation.claim(target(acp), present)
    const oldShortcut = navigation.target.getSnapshot()!
    await (
      await items()
    )[0]!.run!()
    const replacement = vi.fn()
    navigation.claim(target(acp), replacement)
    retire()
    frames.shift()!()
    navigation.open(oldShortcut)
    expect(present).not.toHaveBeenCalled()
    expect(replacement).not.toHaveBeenCalled()
    const newShortcut = navigation.target.getSnapshot()!
    navigation.open(newShortcut)
    expect(replacement).toHaveBeenCalledOnce()
    await (
      await items()
    )[0]!.run!()
    navigation.dispose()
    frames.shift()!()
    navigation.open(newShortcut)
    navigation.claim(target(acp), present)
    expect(navigation.target.getSnapshot()).toBeNull()
    expect(replacement).toHaveBeenCalledOnce()
  })

  it('invalidates a pending export when any contributing grant is withdrawn', () => {
    const owner = target(SessionId('acp'))
    const missing = new Set<string>()
    const allowed = (id: string, action: string) => ({
      getSnapshot: () => id === owner.sessionId && !missing.has(action),
      subscribe: () => () => {},
    })
    expect(auditAccessCurrent(owner, allowed)).toBe(true)
    expect(auditAccessCurrent(owner, () => undefined)).toBe(false)
    for (const action of ['backendOf', 'auditTimeline', 'activityPage', 'recoverySnapshot']) {
      missing.clear()
      missing.add('dshAcp/' + action)
      expect(auditAccessCurrent(owner, allowed)).toBe(false)
      const auditOnly = { ...owner, canExport: false, canReadRecovery: false }
      expect(auditAccessCurrent(auditOnly, allowed)).toBe(action === 'activityPage' || action === 'recoverySnapshot')
    }
  })

  it('stops blank, removed, native, unmounted, or unreadable Sessions before the backend lookup', () => {
    const backendOf = vi.fn()
    const entry = createAcpAuditEntry({ backendOf } as never, createAcpJsonStringWrapping(), () => 'en')
    const render = ({
      blank = false,
      removed = false,
      main = true,
      mounted = true,
      provider = 'acp-active',
      denied = '',
    } = {}) =>
      entry({
        sessionId: 's',
        useSession: (select: (snapshot: object) => unknown) => select({ blank, removed }),
        useSessionRetainInfo: (select: (snapshot: object) => unknown) =>
          select({ retainedBy: { mainView: Number(main) } }),
        useMountedSession: (select: (id: string) => unknown) => select(mounted ? 's' : 'elsewhere'),
        useAccess: (action: string) => action !== denied,
        useProjection: () => ({ lastUsed: { provider } }),
        useRouteOwnership: (select: (snapshot: object) => unknown) =>
          select({ providers: ['acp-active'], historicalProviders: ['acp-retired'] }),
      } as never)
    for (const missing of [
      { blank: true },
      { removed: true },
      { main: false },
      { mounted: false },
      { provider: 'native' },
      { denied: 'dshAcp/backendOf' },
      { denied: 'dshAcp/auditTimeline' },
    ])
      expect(render(missing)).toBeNull()
    expect(backendOf).not.toHaveBeenCalled()
    expect(render({ denied: 'dshAcp/activityPage' })).toMatchObject({
      props: { canExport: false, canReadRecovery: true },
    })
    expect(render({ denied: 'dshAcp/recoverySnapshot' })).toMatchObject({
      props: { canExport: true, canReadRecovery: false },
    })
    expect(render()).not.toBeNull()
    expect(render({ provider: 'acp-retired' })).not.toBeNull()
  })
})
