import { afterEach, expect, it, vi } from 'vitest'

const hooks = vi.hoisted(() => ({
  active: false,
  cursor: 0,
  values: [] as unknown[],
  effects: [] as (() => unknown)[],
}))

vi.mock('react', () => ({
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: {
      ...(props ?? {}),
      ...(children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children }),
    },
  }),
  useEffect: (effect: () => unknown) => {
    if (hooks.active) hooks.effects.push(effect)
  },
  useLayoutEffect: (effect: () => void) => {
    if (hooks.active) hooks.effects.push(effect)
  },
  useRef: (current: unknown) => {
    if (!hooks.active) return { current }
    const slot = hooks.cursor++
    if (!(slot in hooks.values)) hooks.values[slot] = { current }
    return hooks.values[slot]
  },
  useState: (initial: unknown) => {
    const value = typeof initial === 'function' ? (initial as () => unknown)() : initial
    if (!hooks.active) return [value, () => {}]
    const slot = hooks.cursor++
    if (!(slot in hooks.values)) hooks.values[slot] = value
    return [
      hooks.values[slot],
      (next: unknown) => {
        hooks.values[slot] = next
      },
    ]
  },
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}))

import { teamRequestSource } from '../../../src/client/ui/team-approval-actions.ts'
import { AcpTeamApprovals } from '../../../src/client/ui/AcpTeamApprovals.ts'
import type { AcpApprovalChildView } from '../../../src/client/data/acp-remote.ts'
import type { TeamProjection } from '@deepseek-ai/dsh-agent-team/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const sid = (value: string) => value as SessionId
afterEach(() => {
  hooks.active = false
  hooks.cursor = 0
  hooks.values = []
  hooks.effects = []
})
const pending = (id: string) => ({
  key: `request:${id}`,
  sessionId: sid(id),
  kind: 'approval',
  toolName: 'bash',
  answer: vi.fn(async () => {}),
})
function statusSnapshot(entries: readonly (readonly [string, ReturnType<typeof pending>])[]): SessionStatusSnapshot {
  return new Map(
    entries.map(([id, interaction]) => [
      sid(id),
      { running: false, pendingInteraction: interaction, completionUnread: false },
    ]),
  ) as never
}
function projection(failure?: string): TeamProjection {
  return { enabled: true, tasks: [], ...(failure === undefined ? {} : { failure }) }
}
function textContent(node: unknown): string[] {
  if (typeof node === 'string') return [node]
  if (Array.isArray(node)) return node.flatMap(textContent)
  if (typeof node !== 'object' || node === null) return []
  const element = node as { props?: { children?: unknown } }
  return textContent(element.props?.children)
}
type Element = { type: unknown; props: Record<string, unknown> }
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (node === null || typeof node !== 'object' || !('props' in node)) return []
  const element = node as Element
  return [element, ...elements(element.props.children)]
}
function click(element: Element, doc = new EventTarget()) {
  ;(element.props.onClick as (event: unknown) => void)({ currentTarget: { ownerDocument: doc } })
}

function renderApprovals(
  team: TeamProjection | undefined,
  statuses: SessionStatusSnapshot,
  nativeChild = false,
  options: {
    children?: readonly AcpApprovalChildView[]
    openMember?: (parent: SessionId, child: AcpApprovalChildView) => Promise<void>
  } = {},
) {
  hooks.cursor = 0
  const children =
    options.children ??
    [...statuses.keys()].map((id) => ({
      sessionId: id,
      parentSessionId: 'lead',
      name: id,
      mode: 'continuable' as const,
      path: [{ sessionId: id, name: id }],
    }))
  const props = {
    sessionId: sid('lead'),
    useSession: (selector: (state: { openState: string; subagent?: undefined }) => unknown) =>
      selector({ openState: 'ready' }),
    useSessions: (selector: (state: unknown) => unknown) =>
      selector({
        phase: 'ready',
        byId: nativeChild
          ? {
              lead: { id: sid('lead') },
              ...Object.fromEntries(
                children.map((child) => [
                  child.sessionId,
                  { id: child.sessionId, parentId: sid('lead'), origin: 'subagent' },
                ]),
              ),
            }
          : {},
        projectionsBySession: {},
      }),
    useProjection: (key: string) =>
      key === 'modelSelection'
        ? {
            lastUsed: { provider: nativeChild ? 'native' : 'acp-devin' },
            next: { provider: nativeChild ? 'native' : 'acp-devin' },
          }
        : team,
    t: (key: string) => key,
    status: { subscribe: () => () => {}, getSnapshot: () => statuses },
    loadChildren: async () => children,
    isCurrent: () => true,
    openMember: options.openMember ?? (async () => {}),
    resolveReason: () => undefined,
  }
  const requests = teamRequestSource(
    sid('lead'),
    {
      getSnapshot: () => props.useSessions((value) => value) as never,
      subscribe: () => () => {},
    },
    {
      getSnapshot: () => new Map([...statuses].map(([id, row]) => [id, row.pendingInteraction!])),
      subscribe: () => () => {},
    },
  )
  return AcpTeamApprovals({ ...props, requests } as never)
}

it('retains the selected carrier across unrelated changes and observes replacement, withdrawal, and reparenting', () => {
  const member = sid('member')
  const other = sid('unrelated')
  const lead = sid('lead')
  let sessions = {
    byId: { [member]: { origin: 'subagent', parentId: lead } },
    projectionsBySession: {},
  }
  const first = pending(member)
  let requests = new Map([[member, first]])
  const source = teamRequestSource(
    lead,
    {
      getSnapshot: () => sessions as never,
      subscribe: () => () => {},
    },
    { getSnapshot: () => requests as never, subscribe: () => () => {} },
  )
  const initial = source.getSnapshot()
  expect(initial.map((row) => row.sessionId)).toEqual([member])
  requests = new Map(requests).set(other, pending(other))
  sessions = { ...sessions }
  expect(source.getSnapshot()).toBe(initial)
  const replacement = pending(member)
  requests = new Map(requests).set(member, replacement)
  const replaced = source.getSnapshot()
  expect(replaced).not.toBe(initial)
  expect(replaced[0]?.pending).toBe(replacement)
  requests = new Map([[other, pending(other)]])
  expect(source.getSnapshot()).toEqual([])
  requests = new Map([[member, replacement]])
  expect(source.getSnapshot()).toHaveLength(1)
  sessions = { ...sessions, byId: { [member]: { origin: 'subagent', parentId: other } } }
  expect(source.getSnapshot()).toEqual([])
})

it('does not hide a managed child request because its parent uses a native model and Teams is absent', () => {
  const tree = renderApprovals(undefined, statusSnapshot([['member', pending('member')]]), true)
  expect(textContent(tree)).toContain('teamPendingLoading')
})

it.each([
  [0, 1],
  [1, 0],
  [1, 1],
  [2, 1],
])('shows only answerable approvals (%i current, %i settled but still in Host status)', async (current, settled) => {
  hooks.active = true
  const statuses = statusSnapshot(
    Array.from({ length: current + settled }, (_, index) => {
      const id = `member-${index}`
      return [id, { ...pending(id), answerable: index < current }] as const
    }),
  )
  const render = () => renderApprovals(undefined, statuses, true)
  render()
  for (const effect of hooks.effects.splice(0)) effect()
  await vi.waitFor(() => {
    const tree = render()
    if (current === 0) {
      expect(tree).toBeNull()
      return
    }
    const content = textContent(tree)
    expect(content.filter((text) => text === 'teamAllowOnce')).toHaveLength(current)
    expect(content.filter((text) => text === 'teamReject')).toHaveLength(current)
    expect(content.filter((text) => text === 'teamViewRequest')).toHaveLength(current)
    for (const batchContent of ['teamAllowAll', 'teamRejectAll', 'teamBatchHint'])
      expect(content.includes(batchContent)).toBe(current > 1)
  })
})

it('shows compact, distinct nested identities while retaining full accessible identities and navigation targets', async () => {
  hooks.active = true
  const parentId = '87654321-1111-4444-aaaa-000000000001'
  const ids = ['12345678-a111-4444-aaaa-000000000001', '12345678-b111-4444-aaaa-000000000002']
  const children = ids.map((id) => ({
    sessionId: id,
    parentSessionId: parentId,
    name: 'Worker',
    mode: 'continuable' as const,
    path: [
      { sessionId: parentId, name: 'Reviewer' },
      { sessionId: id, name: 'Worker' },
    ],
  }))
  const statuses = statusSnapshot(ids.map((id) => [id, pending(id)] as const))
  const openMember = vi.fn(async () => {})
  const render = () => renderApprovals(undefined, statuses, true, { children, openMember })
  render()
  for (const effect of hooks.effects.splice(0)) effect()
  await vi.waitFor(() => expect(textContent(render())).toContain('Reviewer · 87654321 › Worker · 12345678-a'))
  const tree = render()
  expect(textContent(tree)).toContain('Reviewer · 87654321 › Worker · 12345678-b')
  for (const id of ids) {
    const source = `Reviewer (${parentId}) › Worker (${id})`
    expect(elements(tree).some((element) => element.type === 'span' && element.props.title === source)).toBe(true)
    expect(elements(tree).some((element) => element.type === 'li' && element.props['aria-label'] === source)).toBe(true)
    expect(textContent(tree).some((text) => text.includes(id))).toBe(false)
  }
  const open = elements(tree).filter((element) => element.props['aria-label'] === 'teamApprovalEntry')[0]!
  const doc = new EventTarget()
  click(open, doc)
  await vi.waitFor(() =>
    expect(openMember).toHaveBeenCalledExactlyOnceWith(
      sid('lead'),
      children[0],
      statuses.get(sid(ids[0]!))!.pendingInteraction,
      { ownerDocument: doc },
      expect.any(AbortSignal),
    ),
  )
})

it('does not show another Team’s pending request on an ordinary ACP session with no Team projection', () => {
  const tree = renderApprovals(undefined, statusSnapshot([['other-team-member', pending('other-team-member')]]))
  expect(tree).toBeNull()
})

it('does not treat a Team selection as runtime child ownership', () => {
  const team = projection('invalid persisted team record')
  const tree = renderApprovals(team, statusSnapshot([['member', pending('member')]]))
  const content = textContent(tree)
  expect(tree).toBeNull()
  expect(content).not.toContain('teamAllowOnce')
  expect(content).not.toContain('teamAllowAll')
})

it('does not use unrelated pending requests to surface a failed Team projection', () => {
  const team = projection('invalid persisted team record')
  const tree = renderApprovals(team, statusSnapshot([['other-team-member', pending('other-team-member')]]))
  expect(tree).toBeNull()
})

it('summarizes mixed pending kinds without offering to batch-answer questions', async () => {
  hooks.active = true
  const requests = [
    pending('first'),
    pending('second'),
    { ...pending('third'), kind: 'question' },
    { ...pending('fourth'), kind: 'external-request' },
  ]
  const statuses = statusSnapshot(requests.map((request) => [request.sessionId, request]))
  const render = () => renderApprovals(undefined, statuses, true)
  render()
  for (const effect of hooks.effects.splice(0)) effect()
  await vi.waitFor(() => expect(textContent(render())).toContain('teamApprovalMany · teamQuestionOne · teamOtherOne'))
  const tree = render()
  expect(textContent(tree).filter((label) => label === 'teamAllowOnce')).toHaveLength(2)
  click(elements(tree).find((element) => element.props['aria-expanded'] === true)!)
  expect(textContent(render())).not.toContain('teamAllowAll')
  expect(textContent(render())).not.toContain('teamViewRequest')
})

it('opens the actionable parent row for a folded one-shot child without answering or navigating', async () => {
  hooks.active = true
  const request = pending('worker')
  const statuses = statusSnapshot([['worker', request]])
  const child = {
    sessionId: 'worker',
    parentSessionId: 'lead',
    name: 'Worker',
    mode: 'one-shot' as const,
    path: [{ sessionId: 'worker', name: 'Worker' }],
  }
  const open = vi.fn(async () => {})
  const render = () => renderApprovals(undefined, statuses, true, { children: [child], openMember: open })
  render()
  for (const effect of hooks.effects.splice(0)) effect()
  await vi.waitFor(() => expect(textContent(render())).toContain('teamApprovalOne'))
  click(elements(render()).find((element) => element.props['aria-expanded'] === true)!)
  const quick = elements(render()).find((element) => element.props['aria-label'] === 'teamApprovalEntry')!
  click(quick)
  const row = elements(render()).find((element) => element.type === 'li')!
  const element = { hasAttribute: () => true, focus: vi.fn(), scrollIntoView: vi.fn() }
  ;(row.props.ref as (element: unknown) => void)(element)
  expect(element.focus).toHaveBeenCalledOnce()
  expect(textContent(row)).toContain('teamAllowOnce')
  expect(open).not.toHaveBeenCalled()
  expect(request.answer).not.toHaveBeenCalled()
  // A detached button must not navigate to a later request from the same worker.
  const stale = elements(row).find((el) => el.props['aria-label'] === 'teamViewSession')!
  const mutable = statuses as Map<SessionId, unknown>
  mutable.clear()
  click(stale)
  expect(open).not.toHaveBeenCalled()
})

it('keeps a folded request folded when its native carrier is replayed, and expands for a second approval on the same tool call', async () => {
  hooks.active = true
  const child = {
    sessionId: 'worker',
    parentSessionId: 'lead',
    name: 'Worker',
    mode: 'continuable' as const,
    path: [{ sessionId: 'worker', name: 'Worker' }],
    pendingApproval: { requestId: 'original', toolCallId: 'write:1' },
  }
  const children = [child]
  let request = { ...pending('worker'), callId: 'write:1' }
  let statuses = statusSnapshot([['worker', request]])
  const open = vi.fn(async () => {})
  const render = () => renderApprovals(undefined, statuses, true, { children, openMember: open })
  const settled = async () => {
    render()
    for (const effect of hooks.effects.splice(0)) effect()
    await vi.waitFor(() => expect(textContent(render())).toContain('teamApprovalOne'))
  }
  await settled()
  const before = render()
  click(elements(before).find((element) => element.props['aria-expanded'] === true)!)
  expect(textContent(render())).not.toContain('teamAllowOnce')
  request = { ...request, key: 'new-native-render', answer: vi.fn(async () => {}) }
  statuses = statusSnapshot([['worker', request]])
  await settled()
  expect(textContent(render())).toContain('teamViewRequest')
  expect(textContent(render())).not.toContain('teamAllowOnce')
  expect(open).not.toHaveBeenCalled()
  // The quick action uses the latest carrier after redelivery.
  click(elements(render()).find((element) => element.props['aria-label'] === 'teamApprovalEntry')!)
  expect(open.mock.calls[0]).toContain(request)
  expect(request.answer).not.toHaveBeenCalled()
  child.pendingApproval = { requestId: 'second', toolCallId: 'write:1' }
  request = { ...request, key: 'second-native-render' }
  statuses = statusSnapshot([['worker', request]])
  await settled()
  expect(textContent(render())).toContain('teamAllowOnce')
})

it.each(['confirm', 'dismiss', 'replace'] as const)(
  'retains the reviewed scope on %s while a new approval arrives',
  async (action) => {
    hooks.active = true
    const one = { ...pending('one'), reason: 'Write report.md' }
    const two = pending('two')
    const late = pending('late')
    const replaced = pending('one')
    let statuses = statusSnapshot([
      ['one', one],
      ['two', two],
    ])
    const render = () => renderApprovals(undefined, statuses, true)
    render()
    for (const effect of hooks.effects.splice(0)) effect()
    let tree: unknown = await vi.waitFor(() => {
      const tree = render()
      expect(textContent(tree)).toContain('teamAllowAll')
      return tree
    })
    click(elements(tree).find((node) => node.props['aria-haspopup'] === 'dialog')!)
    expect(one.answer).not.toHaveBeenCalled()
    statuses = statusSnapshot([
      ['one', action === 'replace' ? replaced : one],
      ['two', two],
      ['late', late],
    ])
    tree = render()
    const dialog = elements(tree).find((node) => node.props.title === 'teamReviewBatch')!
    expect(textContent(dialog)).toEqual(expect.arrayContaining(['Write report.md', 'bash', 'teamBatchNoDetail']))
    expect(elements(dialog).filter((node) => node.type === 'li')).toHaveLength(2)
    expect(textContent(dialog).some((value) => value.includes('late'))).toBe(false)
    const confirm = elements(dialog.props.footer).find(
      (node) => textContent(node).includes('teamConfirmBatch') && 'onClick' in node.props,
    )!
    if (action === 'dismiss') (dialog.props.onClose as () => void)()
    else click(confirm)
    if (action === 'confirm') {
      await vi.waitFor(() => expect(two.answer).toHaveBeenCalledExactlyOnceWith('allowed-once'))
      expect(one.answer).toHaveBeenCalledExactlyOnceWith('allowed-once')
    } else {
      expect(one.answer).not.toHaveBeenCalled()
      expect(two.answer).not.toHaveBeenCalled()
    }
    if (action === 'replace') {
      expect(confirm.props.disabled).toBe(true)
      expect(textContent(dialog.props.footer)).toContain('teamBatchChanged')
    } else {
      expect(elements(render()).some((node) => node.props.title === 'teamReviewBatch')).toBe(false)
    }
    expect(replaced.answer).not.toHaveBeenCalled()
    expect(late.answer).not.toHaveBeenCalled()
  },
)
