import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  SidebarRightOpenResourceOptions,
  SidebarRightTarget,
} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import { expect, it, vi } from 'vitest'
import { approvalDraftRevision, createApprovalPreview } from '../../../src/client/coordinator/approval-preview.ts'

function fixture() {
  const parent = 'parent' as SubagentAddress['parentSessionId']
  const address = (child: string) => ({
    parentSessionId: parent,
    childSessionId: child as typeof parent,
    mode: 'continuable' as const,
  })
  const records = new Map<string, SidebarRightTarget>()
  let main = parent
  let active: SidebarRightTarget | undefined
  let mountedChanged: (() => void) | undefined
  const document = new EventTarget()
  const button = { ownerDocument: document } as unknown as HTMLElement
  const drafts = new Map<string, number | null | undefined>()
  const openResource = vi.fn((wire: string, options: SidebarRightOpenResourceOptions) => {
    const existing = records.get(wire)
    if (existing) {
      active = { ...existing, navigationRevision: existing.navigationRevision! + 1 }
    } else {
      for (const [key, entry] of records) if (entry.tabId === options.replaceTab) records.delete(key)
      const lifetime = new AbortController()
      active = {
        sessionId: main,
        tabId: wire as never,
        paneId: 'dock' as never,
        host: 'dock',
        navigationRevision: 1,
        occurrence: { signal: lifetime.signal, navigation: { getSnapshot: () => ({ address: wire }) } } as never,
      }
    }
    records.set(wire, active)
  })
  const sidebar = {
    mounted: {
      getSnapshot: () => main,
      subscribe: (cb: () => void) => {
        mountedChanged = cb
        return () => {}
      },
    },
    tabsIn: () => Array.from(records.values(), (target) => ({ id: target.tabId }) as never),
    commandTarget: () => active,
    focusedTarget: vi.fn<() => SidebarRightTarget | undefined>(() => undefined),
    isTargetCurrent: (target: SidebarRightTarget) => records.get(target.tabId!) === target && target.sessionId === main,
    openResource,
  }
  const preview = createApprovalPreview(sidebar, (id) => (drafts.has(id) ? drafts.get(id) : 0))
  return {
    drafts,
    sidebar,
    records,
    preview,
    button,
    open: (child: string, source = parent) => preview.open(source, address(child), button),
    navigate: () => {
      openResource(active!.tabId!, {})
    },
    active: () => active!,
    changeMain: () => {
      main = 'other-main' as typeof parent
      mountedChanged?.()
    },
  }
}

it('replaces the same untouched preview after a repeated visit but never adopts a native re-open', () => {
  const f = fixture()
  f.open('a')
  const first = f.active().tabId
  f.open('a')
  f.open('b')
  expect(f.sidebar.openResource.mock.lastCall![1].replaceTab).toBe(first)
  expect(f.records.size).toBe(1)
  f.navigate()
  f.open('b')
  f.open('c')
  expect(f.sidebar.openResource.mock.lastCall![1].replaceTab).toBeUndefined()
  expect(f.records.size).toBe(2)
})

it.each([
  'existing draft',
  'edited then cleared',
  'unknown draft',
  'moved pane',
  'different parent',
  'changed main',
] as const)('leaves a preview in place after %s', (change) => {
  const f = fixture()
  if (change === 'existing draft') f.drafts.set('a', null)
  f.open('a')
  if (change === 'existing draft') f.drafts.set('a', 0)
  if (change === 'edited then cleared') f.drafts.set('a', 2)
  if (change === 'unknown draft') f.drafts.set('a', undefined)
  if (change === 'moved pane') f.records.set(f.active().tabId!, { ...f.active(), host: 'float' })
  if (change === 'changed main') f.changeMain()
  f.open('b', change === 'different parent' ? ('other-parent' as never) : undefined)
  expect(f.sidebar.openResource.mock.lastCall![1].replaceTab).toBeUndefined()
  expect(f.records.size).toBe(2)
})

it('aborts outstanding navigation and ignores late opens after plugin stop', async () => {
  const f = fixture()
  const lookup = Promise.withResolvers<void>()
  const late = lookup.promise.then(() => f.open('b'))
  f.open('a')
  const listeners = vi.spyOn(f.button.ownerDocument, 'addEventListener')
  const cancelled = vi.fn()
  f.preview.signal.addEventListener('abort', cancelled)
  f.preview.dispose()
  lookup.resolve()
  await late
  expect(cancelled).toHaveBeenCalledOnce()
  expect(f.sidebar.openResource).toHaveBeenCalledTimes(1)
  expect(listeners).not.toHaveBeenCalled()
})

it('respects a tab explicitly activated by an assistive click without a pointer or key event', () => {
  const f = fixture()
  const doc = f.button.ownerDocument
  const listener = vi.spyOn(doc, 'addEventListener')
  f.open('a')
  const click = listener.mock.calls.find(([name]) => name === 'click')![1] as EventListener
  f.sidebar.focusedTarget.mockReturnValue(f.active())
  click({ target: { closest: () => null } } as unknown as Event)
  f.sidebar.focusedTarget.mockReturnValue(undefined)
  f.open('b')
  expect(f.sidebar.openResource.mock.lastCall![1].replaceTab).toBeUndefined()
  expect(f.records.size).toBe(2)
})

it('only an empty, idle native input is eligible, including attachment-only and reference-only drafts', () => {
  const empty: InputState = { draft: '', draftRev: 4, phase: 'plain', attachmentIds: [], occurrences: [], queue: [] }
  expect(approvalDraftRevision(undefined)).toBeUndefined()
  expect(approvalDraftRevision(empty)).toBe(4)
  for (const change of [
    { draft: ' ' },
    { phase: 'sending' as const },
    { attachmentIds: ['file' as never] },
    { occurrences: [{} as never] },
  ])
    expect(approvalDraftRevision({ ...empty, ...change })).toBeNull()
})
