import { expect, it, vi } from 'vitest'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { followNativeSubagentUi } from '../../../src/client/ui/native-team-ui-lifecycle.ts'

const Native = () => null
function declareConversation(slots: SlotCore): () => void {
  return slots.register(
    {
      name: 'root',
      children: {
        'conversation.session.panel.activity.icon': { kind: 'keyed', scope: 'session', inline: true },
        'conversation.input.model.options': { kind: 'list', scope: 'session' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'conversation.input.dock': { kind: 'list', scope: 'session' },
      },
    } as never,
    Native as never,
  )
}
function nativeTeam(
  slots: SlotCore,
  module = '@deepseek-ai/dsh-client-ui-subagent',
  key = 'subagents',
  priority = 0,
): () => void {
  return slots.register(
    {
      name: 'conversation.session.panel.activity.icon',
      key,
      module,
      priority,
    } as never,
    Native,
  )
}
function fixture(slots: SlotCore) {
  const released = vi.fn()
  const mount = vi.fn(() => {
    const management = slots.register({ name: 'conversation.input.model.options', id: 'acp-delegation' }, Native)
    return () => {
      released()
      management()
    }
  })
  const active = () =>
    slots
      .entries('conversation.input.model.options')
      .filter((entry) => entry.options.id === 'acp-delegation')
      .map((entry) => entry.options.id)
  return { mount, released, active }
}

it('follows native catalog late mount, hot disable and remount without a second entry', async () => {
  const slots = new SlotCore()
  const releaseRoot = declareConversation(slots)
  const { mount, released, active } = fixture(slots)
  const stop = followNativeSubagentUi(slots, mount)
  const unrelated = nativeTeam(slots, undefined, 'other')
  const override = nativeTeam(slots, 'third-party', 'subagents', -1)
  const oldSection = slots.register({ name: 'conversation.input.model.options', id: 'subagents' }, Native)
  await Promise.resolve()
  expect(mount).not.toHaveBeenCalled()
  expect(active()).toEqual([])

  let releaseTeam = nativeTeam(slots)
  await Promise.resolve()
  expect(active()).toEqual(['acp-delegation'])
  unrelated()
  await Promise.resolve()
  expect(mount).toHaveBeenCalledTimes(1)
  releaseTeam()
  await Promise.resolve()
  expect(active()).toEqual([])
  expect(released).toHaveBeenCalledTimes(1)

  releaseTeam = nativeTeam(slots)
  await Promise.resolve()
  expect(active()).toEqual(['acp-delegation'])
  expect(mount).toHaveBeenCalledTimes(2)
  stop()
  stop()
  expect(active()).toEqual([])
  expect(released).toHaveBeenCalledTimes(2)
  releaseTeam()
  const afterStop = nativeTeam(slots)
  await Promise.resolve()
  expect(mount).toHaveBeenCalledTimes(2)
  afterStop()
  override()
  oldSection()
  releaseRoot()
})

it('replaces controls when the native owner is hot replaced within one notification batch', async () => {
  const slots = new SlotCore()
  const releaseRoot = declareConversation(slots)
  const releaseTeam = nativeTeam(slots)
  const { mount, released, active } = fixture(slots)
  const stop = followNativeSubagentUi(slots, mount)
  expect(mount).toHaveBeenCalledTimes(1)
  releaseTeam()
  const replacement = nativeTeam(slots)
  await Promise.resolve()
  expect(released).toHaveBeenCalledTimes(1)
  expect(mount).toHaveBeenCalledTimes(2)
  expect(active()).toEqual(['acp-delegation'])
  stop()
  replacement()
  releaseRoot()
})

it('releases subscriptions and controls when the native conversation declaration collapses', async () => {
  const slots = new SlotCore()
  let releaseRoot = declareConversation(slots)
  nativeTeam(slots)
  const { mount, released, active } = fixture(slots)
  const stop = followNativeSubagentUi(slots, mount)
  releaseRoot()
  await Promise.resolve()
  expect(active()).toEqual([])
  expect(released).toHaveBeenCalledTimes(1)
  releaseRoot = declareConversation(slots)
  nativeTeam(slots)
  await Promise.resolve()
  expect(mount).toHaveBeenCalledTimes(2)
  expect(active()).toEqual(['acp-delegation'])
  stop()
  releaseRoot()
})
