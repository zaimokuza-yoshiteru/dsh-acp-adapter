import { expect, it, vi } from 'vitest'
import { SessionReviewActivity } from '../../../src/host/approval-review/session-activity.ts'

import { approvalReviewAgent } from '../../../src/contract/approval-review.ts'
import { cliReviewer } from '../../../src/contract/review-cli.ts'

const connected = { peer: { name: 'OpenCode', version: 'custom-build' }, originVerified: true }

it('does not offer Antigravity ACP as an isolated review source', () => {
  expect(cliReviewer('antigravity', { name: 'Antigravity', command: 'agy', args: ['acp'], env: {} })).toBeUndefined()
})

it('separates a manual-only actor and an unavailable reviewer from a ready connection', () => {
  const activity = new SessionReviewActivity(vi.fn())
  const view = (originVerified: boolean, model = 'local/reviewer') =>
    activity.snapshot('one', { ...connected, originVerified }, 'opencode', true, model, false)
  expect(view(true)).toEqual({ state: 'ready', model: 'local/reviewer' })
  expect(view(false)).toEqual({ state: 'manual', reason: 'reconnect' })
  expect(view(true, '')).toEqual({ state: 'model-unavailable' })
  expect(activity.snapshot('one', connected, 'opencode', true, 'old/id', true)).toEqual({ state: 'model-unavailable' })
  expect(activity.snapshot('one', connected, undefined, true, 'local/reviewer', false)).toEqual({
    state: 'manual',
    reason: 'agent',
  })
  expect(activity.snapshot('one', connected, 'opencode', false, 'local/reviewer', false)).toEqual({
    state: 'manual',
    reason: 'environment',
  })
  expect(
    activity.snapshot(
      'one',
      { ...connected, peer: { name: 'Other Agent', version: '2.3.2' } },
      'opencode',
      true,
      'local/model',
      false,
    ),
  ).toEqual({
    state: 'manual',
    reason: 'agent',
  })
})

it('distinguishes an eligible Claude actor awaiting consent from an unsupported version', () => {
  const activity = new SessionReviewActivity(vi.fn())
  const view = (enabled: boolean, version = '0.119.2') =>
    activity.snapshot(
      's',
      {
        ...connected,
        peer: { name: '@agentclientprotocol/claude-agent-acp', title: 'Claude Agent', version },
      },
      'claude',
      true,
      'sonnet',
      false,
      enabled,
    )
  expect(view(false)).toEqual({ state: 'manual', reason: 'claude-opt-in' })
  expect(view(true)).toEqual({ state: 'ready', model: 'sonnet' })
  expect(view(true, '0.99.0')).toEqual({ state: 'manual', reason: 'agent' })
})

it('shows only active attempts in their session and discards a late result after abort, replacement or reset', () => {
  const notify = vi.fn()
  const activity = new SessionReviewActivity(notify)
  const read = (id: string) => activity.snapshot(id, connected, 'opencode', true, 'local/reviewer', false).state
  const abort = new AbortController()
  const first = activity.start('left', abort.signal)
  const second = activity.start('left', new AbortController().signal)
  expect([read('left'), read('right')]).toEqual(['reviewing', 'ready'])
  second.finish()
  expect(read('left')).toBe('reviewing')
  abort.abort()
  expect(read('left')).toBe('ready')
  first.finish('model-unavailable')
  expect(notify.mock.calls.flat()).toEqual(['left', 'left', 'left', 'left'])
  const failed = activity.start('right', new AbortController().signal)
  failed.finish('model-unavailable')
  expect([read('left'), read('right')]).toEqual(['ready', 'model-unavailable'])
  const old = activity.start('left', new AbortController().signal)
  activity.reset()
  const replacement = activity.start('left', new AbortController().signal)
  old.finish('unverified-reviewer')
  expect([read('left'), read('right')]).toEqual(['reviewing', 'ready'])
  activity.forget('left')
  replacement.finish('review-unavailable')
  expect(read('left')).toBe('ready')
  activity.start('right', AbortSignal.abort()).finish('model-unavailable')
  expect(read('right')).toBe('ready')
})

it.each([
  ['codebuddy', 'codebuddy', ['--acp']],
  ['antigravity', 'agy', ['acp']],
  ['codex', 'codex-acp', []],
  ['claude', 'claude-agent-acp', []],
  ['github-copilot', 'copilot', ['--acp']],
  ['custom', 'unverified-cli', ['acp']],
] as const)(
  'uses manual approval on a live %s connection, including a misleading display name',
  (id, command, args) => {
    const actor = approvalReviewAgent(id, { name: 'OpenCode', command, args, env: {} })
    expect(actor).toBeUndefined()
    expect(new SessionReviewActivity(vi.fn()).snapshot('s', connected, actor, true, 'configured/model', false)).toEqual(
      { state: 'manual', reason: 'agent' },
    )
  },
)

it('signals a history reread only for the session with newly committed facts', () => {
  const changed = vi.fn()
  const activity = new SessionReviewActivity(changed)
  activity.recorded('child')
  activity.recorded('child')
  expect(changed.mock.calls).toEqual([['child'], ['child']])
  expect(activity.historyRevision('child')).toBe(2)
  expect(activity.historyRevision('lead')).toBeUndefined()
  activity.forget('child')
  expect(activity.historyRevision('child')).toBeUndefined()
})
