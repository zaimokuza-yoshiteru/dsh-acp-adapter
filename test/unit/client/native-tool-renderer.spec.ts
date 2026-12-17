import { expect, it, vi } from 'vitest'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import {
  composeNativeSlot,
  installNativeToolRenderer,
  mountNativeEntry,
  nativeOwner,
  NativeTerminalOutputNotice,
} from '../../../src/client/ui/native-tool-renderer.ts'

it('limits an absent-output label to one ACP context without changing native payloads or other translations', () => {
  const slots = new SlotCore()
  const releaseRoot = slots.register(
    { name: 'root', children: { 'conversation.chat.node': { kind: 'keyed', scope: 'session' } } } as never,
    (() => null) as never,
  )
  const releaseNative = slots.register(
    { name: 'conversation.chat.node', key: 'tool-call', locale: 'conversation' } as never,
    (() => null) as never,
  )
  const source = slots.entries('conversation.chat.node')[0]!
  const releaseMirror = mountNativeEntry({ slots } as never, source, 'acp.test-terminal-notice', { factory: true })
  const ctx = NativeTerminalOutputNotice as unknown as { _currentValue: string | undefined }
  const original = ctx._currentValue
  const t = vi.fn((key: string, params?: unknown) => `${key}:${JSON.stringify(params)}`)
  const node = { result: { content: [{ type: 'text', text: '\n[exit code: 17]' }] } }
  const render = () =>
    (
      slots.factory('acp.test-terminal-notice')!.component as (props: unknown) => {
        props: { t: typeof t; node: typeof node }
      }
    )({ t, node })
  try {
    ctx._currentValue = undefined
    expect(render().props.t).toBe(t)
    ctx._currentValue = 'Output was not provided in this tool record.'
    const scoped = render().props
    expect(scoped.t('terminal.noOutput')).toBe(ctx._currentValue)
    expect(scoped.t('terminal.exitCode', { code: 17 })).toBe('terminal.exitCode:{"code":17}')
    expect(scoped.t('copy')).toBe('copy:undefined')
    expect(scoped.node).toBe(node)
    expect(node.result.content[0]!.text).toBe('\n[exit code: 17]')
    ctx._currentValue = undefined
    expect(render().props.t).toBe(t)
    expect(t('terminal.noOutput')).toBe('terminal.noOutput:undefined')
  } finally {
    ctx._currentValue = original
    releaseMirror()
    releaseNative()
    releaseRoot()
  }
})

it('forwards the native viewport, presentation and disclosure controls to the tool renderer', () => {
  const useDisclosure = () => ({ open: true, toggle() {} })
  const useGroupAction = () => ({ current: null })
  const usePresentation = vi.fn()
  const node = { key: 'tool' }
  const loadImage = vi.fn(async () => 'session-authorized-image-url')
  const owner = nativeOwner({
    useDisclosure,
    useGroupAction,
    usePresentation,
    node,
    loadImage,
    // An older caller must not reintroduce removed cross-domain callbacks.
    openSkill: () => undefined,
    renderMessageImages: () => null,
    fileMentions: () => [],
  } as never)
  expect(owner.useDisclosure).toBe(useDisclosure)
  expect(owner.useGroupAction).toBe(useGroupAction)
  expect(owner.usePresentation).toBe(usePresentation)
  expect(owner.node).toBe(node)
  expect(owner.loadImage).toBe(loadImage)
  expect(owner).not.toHaveProperty('openSkill')
  expect(owner).not.toHaveProperty('renderMessageImages')
  expect(owner).not.toHaveProperty('fileMentions')
})

it('isolates aliases of concurrent mounts without module-lifetime counters', () => {
  const slots = new SlotCore()
  const root = slots.register(
    { name: 'root', children: { owner: { kind: 'single', scope: 'session' } } } as never,
    (() => null) as never,
  )
  const original = slots.register(
    { name: 'owner', children: { child: { kind: 'single', scope: 'session' } } } as never,
    (() => null) as never,
  )
  const child = slots.register({ name: 'child' } as never, (() => null) as never)
  const entry = slots.entries('owner')[0]!
  const first = mountNativeEntry({ slots } as never, entry, 'acp.mount-one', { factory: true })
  const second = mountNativeEntry({ slots } as never, entry, 'acp.mount-two', { factory: true })
  const firstChild = Object.keys(slots.factory('acp.mount-one')!.children!)[0]!
  const secondChild = Object.keys(slots.factory('acp.mount-two')!.children!)[0]!
  try {
    expect(firstChild).not.toBe(secondChild)
    first()
    expect(slots.entriesOfSlot(firstChild)).toEqual([])
    expect(slots.entriesOfSlot(secondChild)).toHaveLength(1)
  } finally {
    first()
    second()
    child()
    original()
    root()
  }
})

it('keeps the native assistant image domain and caller loader through slot aliases and replacement', async () => {
  const slots = new SlotCore()
  const releaseRoot = slots.register(
    {
      name: 'root',
      children: { 'conversation.chat.node': { kind: 'keyed', scope: 'session' } },
    } as never,
    (() => null) as never,
  )
  const images = [{ attachment: { attachmentId: 'owned-image' } }]
  type Owner = { images: typeof images; loadImage: (value: unknown) => Promise<string>; align: string }
  type NativeProps = { loadImage: Owner['loadImage']; renderSlot: (name: string, owner: Owner) => null }
  const Native = ({ loadImage, renderSlot }: NativeProps) =>
    renderSlot('conversation.chat.message.images', { images, loadImage, align: 'start' })
  // RC.1 gives file gestures to the assistant renderer's own injection face;
  // they must survive composition without becoming Chat node owner currency.
  const fileMentions = vi.fn()
  const resolveFilePath = vi.fn((path: string) => `/workspace/${path}`)
  const inject = () => ({ fileMentions, resolveFilePath })
  const releaseAssistant = slots.register(
    {
      name: 'conversation.chat.node',
      key: 'assistant-step',
      locale: 'chat',
      inject,
      children: { 'conversation.chat.message.images': { kind: 'single', scope: 'session' } },
    } as never,
    Native as never,
  )
  const Gallery = () => null
  const releaseGallery = slots.register(
    { name: 'conversation.chat.message.images', priority: 100 } as never,
    Gallery as never,
  )
  const source = slots.entries('conversation.chat.node').find((entry) => entry.options.key === 'assistant-step')!
  const releaseMirror = mountNativeEntry({ slots } as never, source, 'acp.test-native-assistant', { factory: true })
  try {
    const factory = slots.factory('acp.test-native-assistant')!
    expect(factory.inject).toBe(inject)
    const imageSlot = Object.keys(factory.children!)[0]!
    expect(imageSlot).toMatch(/\.conversation\.chat\.message\.images$/)
    expect(slots.entriesOfSlot(imageSlot)[0]?.component).toBeDefined()
    const loadImage = vi.fn(async () => 'session-authorized-image-url')
    const renderSlot = vi.fn((_name: string, _owner: Owner) => null)
    const element = (
      factory.component as unknown as (props: NativeProps) => { type: typeof Native; props: NativeProps }
    )({ loadImage, renderSlot })
    element.type(element.props)
    const [name, owner] = renderSlot.mock.calls[0]!
    expect(name).toBe(imageSlot)
    expect(owner.images).toBe(images)
    expect(owner.loadImage).toBe(loadImage)
    await expect(owner.loadImage(images[0]!.attachment)).resolves.toBe('session-authorized-image-url')
    expect(loadImage).toHaveBeenCalledWith(images[0]!.attachment)
    const childComponent = () =>
      (slots.entriesOfSlot(imageSlot)[0]!.component as (props: object) => { type: unknown })({}).type
    expect(childComponent()).toBe(Gallery)
    const Replacement = () => null
    const releaseReplacement = slots.register(
      { name: 'conversation.chat.message.images', priority: 0 } as never,
      Replacement as never,
    )
    await Promise.resolve()
    expect(childComponent()).toBe(Replacement)
    releaseReplacement()
    await Promise.resolve()
    expect(childComponent()).toBe(Gallery)
  } finally {
    releaseMirror()
    releaseGallery()
    releaseAssistant()
    releaseRoot()
  }
})

it('preserves native registration dependencies, follows child plugins and releases all aliases', async () => {
  const slots = new SlotCore()
  const releaseRoot = slots.register(
    {
      name: 'root',
      children: {
        'conversation.chat.node': { kind: 'keyed', scope: 'session' },
      },
    } as never,
    (() => null) as never,
  )
  const inject = () => ({ hooks: { hostInfo: {} } })
  const Native = () => null
  slots.register(
    {
      name: 'conversation.chat.node',
      key: 'tool-call',
      locale: 'conversation',
      inject,
      children: { 'tool.call.toolview': { kind: 'keyed', scope: 'session' } },
    } as never,
    Native as never,
  )
  slots.register({ name: 'conversation.chat.node', key: 'turn-process', locale: 'chat' }, (() => null) as never)
  const releaseBash = slots.register(
    { name: 'tool.call.toolview', key: 'bash', locale: 'conversation' } as never,
    Native as never,
  )
  const releases: (() => void)[] = []
  installNativeToolRenderer({
    slots: {
      register: slots.register.bind(slots),
      registerFactory: slots.registerFactory,
      entries: slots.entries.bind(slots),
      entriesOfSlot: slots.entriesOfSlot.bind(slots),
      subscribe: slots.subscribe.bind(slots),
      inject: (_key: string, setup: () => () => void) => {
        releases.push(setup())
      },
    },
  } as never)
  const factory = slots.factory('acp.native-tool')!
  expect(factory.inject).toBe(inject)
  expect(factory.locale).toBe('conversation')
  const child = Object.keys(factory.children!)[0]!
  expect(child).not.toBe('tool.call.toolview')
  expect(slots.entriesOfSlot(child).map((entry) => entry.options.key)).toEqual(['bash'])
  const releaseExtension = slots.register(
    { name: 'tool.call.toolview', key: 'third-party', locale: 'conversation' } as never,
    Native as never,
  )
  await Promise.resolve()
  expect(slots.entriesOfSlot(child).map((entry) => entry.options.key)).toEqual(['bash', 'third-party'])
  releaseBash()
  await Promise.resolve()
  expect(slots.entriesOfSlot(child).map((entry) => entry.options.key)).toEqual(['third-party'])
  // Installing the ACP controller must not recursively mirror its own wrapper.
  slots.register(
    { name: 'conversation.chat.node', key: 'tool-call', priority: -1, registrant: 'acp-chat-normalization' },
    (() => null) as never,
  )
  await Promise.resolve()
  expect(slots.factory('acp.native-tool')).toBe(factory)
  for (const release of releases) release()
  expect(slots.factory('acp.native-tool')).toBeUndefined()
  expect(slots.entriesOfSlot(child)).toEqual([])
  expect(slots.entriesOfSlot('tool.call.toolview')).toHaveLength(1)
  releaseExtension()
  releaseRoot()
})

it.each(['before mount', 'under wrapper', 'native only', 'adjacent priorities'])(
  'follows DSH tool fallback after abdication (%s)',
  async (scenario) => {
    const beforeMount = scenario === 'before mount'
    const wrap = scenario !== 'native only'
    const priority = scenario === 'adjacent priorities' ? -Number.MIN_VALUE : 0
    const key = 'conversation.chat.node'
    const core = new SlotCore()
    const dispose: VoidFunction[] = []
    const ctx = {
      slots: Object.assign(core, { inject: (_key: string, setup: () => VoidFunction) => dispose.push(setup()) }),
    }
    const root = core.register(
      { name: 'root', children: { [key]: { kind: 'keyed', scope: 'session' } } } as never,
      () => null,
    )
    const add = (priority: number, inject: () => object) =>
      core.register({ name: key, key: 'tool-call', priority, inject } as never, () => null)
    const first = () => ({})
    const fallback = () => ({})
    const releaseFirst = add(priority, first)
    const releaseFallback = add(priority === 0 ? 1 : 0, fallback)
    const fail = (inject: () => object, abdicate = true) =>
      core.reportEntryError(
        key,
        core.entries(key).find((item) => item.inject === inject && item.registrant !== 'acp-chat-normalization')!,
        new Error('render failed'),
        { abdicate },
      )
    const active = () => [core.entriesOfSlot(key)[0]?.inject, core.factory('acp.native-tool')?.inject]
    try {
      if (beforeMount) fail(first)
      installNativeToolRenderer(ctx as never)
      if (wrap)
        composeNativeSlot(
          ctx as never,
          key,
          (entry) => entry.options.key === 'tool-call',
          () => null,
        )
      await Promise.resolve()
      if (!beforeMount) {
        fail(first, false)
        await Promise.resolve()
        expect(active()).toEqual([first, first])
        fail(first)
      }
      await Promise.resolve()
      expect(active()).toEqual([fallback, fallback])
      if (wrap) expect(core.entriesOfSlot(key)[0]?.registrant).toBe('acp-chat-normalization')
      fail(fallback)
      await Promise.resolve()
      expect(active()).toEqual([undefined, undefined])
      releaseFirst()
      const again = add(priority, first)
      await Promise.resolve()
      expect(active()).toEqual([first, first])
      again()
    } finally {
      for (const end of dispose.reverse()) end()
      releaseFallback()
      releaseFirst()
      root()
    }
  },
)

it('rolls back earlier siblings, subscriptions and the factory if a child fails to mount', async () => {
  const slots = new SlotCore()
  const spec = { kind: 'single', scope: 'session' }
  const root = slots.register({ name: 'root', children: { owner: spec } } as never, () => null)
  slots.register({ name: 'owner', children: { left: spec, right: spec } } as never, () => null)
  for (const name of ['left', 'right']) slots.register({ name } as never, () => null)
  await Promise.resolve()
  let reject = true
  let subscriptions = 0
  const ctx = {
    slots: {
      register(options: { name: string }, component: () => null) {
        if (reject && options.name.endsWith('.right')) throw new Error('right child unavailable')
        return slots.register(options as never, component)
      },
      registerFactory: slots.registerFactory,
      entriesOfSlot: slots.entriesOfSlot.bind(slots),
      subscribe(name: string, fn: VoidFunction) {
        const end = slots.subscribe(name, fn)
        subscriptions++
        return () => {
          subscriptions--
          end()
        }
      },
    },
  }
  const mount = () => mountNativeEntry(ctx as never, slots.entries('owner')[0]!, 'acp.test-rollback', { factory: true })
  try {
    expect(mount).toThrow('right child unavailable')
    expect(subscriptions).toBe(0)
    expect(slots.factory('acp.test-rollback')).toBeUndefined()
    reject = false
    const close = mount()
    const aliases = Object.keys(slots.factory('acp.test-rollback')!.children!)
    expect(aliases.map((key) => slots.entriesOfSlot(key).length)).toEqual([1, 1])
    close()
    expect(subscriptions).toBe(0)
    expect(aliases.every((key) => slots.specDynamic(key) === undefined)).toBe(true)
  } finally {
    root()
  }
})
