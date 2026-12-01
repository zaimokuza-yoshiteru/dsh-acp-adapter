import { expect, it, vi } from 'vitest'
import { SessionReviewActivity } from '../../../src/host/approval-review/session-activity.ts'

import { approvalReviewAgent } from '../../../src/contract/approval-review.ts'

const connected = { peer: { name: 'OpenCode', version: '2.3.2' }, originVerified: true }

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
      { ...connected, peer: { name: 'OpenCode', version: '0.1.0' } },
      'opencode',
      true,
      'local/model',
      false,
    ),
  ).toEqual({
    state: 'manual',
    reason: 'version',
    version: '0.1.0',
  })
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

it('discards the previous display fact and its late writer on the next submission, recovery or settings change', () => {
  const activity = new SessionReviewActivity(vi.fn())
  const owner = {}
  const next = () => activity.beginTurn('left', owner)
  const decline = { model: 'review/model', explanation: 'Leave the document unchanged.' }
  for (const invalidate of [next, () => activity.clearTurn('left', owner), () => activity.reset()]) {
    const publish = next()
    publish('binding', decline)
    expect(activity.remoteDecline(owner)).toEqual({ bindingKey: 'binding', ...decline })
    expect(activity.remoteDecline({})).toBeUndefined()
    invalidate()
    publish('binding', decline)
    expect(activity.remoteDecline(owner)).toBeUndefined()
  }
})

it.each([
  ['codebuddy', 'codebuddy', ['--acp']],
  ['antigravity', 'agy', ['acp']],
  ['codex', 'codex-acp', []],
  ['claude', 'claude-agent-acp', []],
  ['qwen', 'qwen', ['--acp']],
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
