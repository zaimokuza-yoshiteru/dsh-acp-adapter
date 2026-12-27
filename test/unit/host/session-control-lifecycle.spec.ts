import { firstTurnIntentKey } from '../../../src/client/ui/agent-session-controls.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createUserMessage, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { ACP_CURRENT_CONFIG_MODEL_ID } from '../../../src/contract/model-selection.ts'
import { AcpProfileAdapter, type AcpProfileRuntime } from '../../../src/host/composition/profile-adapter.ts'
import { createAcpSidecar, modeIntentBindingKey } from '../../../src/persistence/sidecar.ts'
import { withSessionFacts } from '../../support/session-facts.ts'
import { SessionControls } from '../../../src/host/composition/session-controls.ts'
import {
  beginFirstTurnIntent,
  confirmsFirstTurnIntent,
  finishFirstTurnIntent,
  readFirstTurnIntent,
} from '../../../src/client/data/first-turn-intent.ts'

async function fixture(cold = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-control-owner-'))
  const sidecar = createAcpSidecar({ root })
  const message = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  const makeSession = () =>
    withSessionFacts({
      id: 'controls',
      header: { cwd: root },
      inheritedEventCount: 0,
      snapshotEvents: () => [
        { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
        { type: 'user/message', seq: 2, data: message },
      ],
    })
  let session = makeSession()
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let value = true
  let mode = 'code'
  const close = vi.fn(async () => undefined)
  const changed = vi.fn<(sessionId: string) => void>()
  const set = vi.fn(async (_id: string, next: string | boolean) => {
    entered.resolve()
    await finish.promise
    value = Boolean(next)
  })
  const runtime: AcpProfileRuntime = {
    acpSessionId: 'remote-controls',
    get nativeCommands() {
      return { connectionId: 'this-connection', commands: [{ name: 'plan', description: 'Native plan' }] }
    },
    get configOptions() {
      return [{ type: 'boolean' as const, id: 'auto_compact', name: 'Auto compact', currentValue: value }]
    },
    get modes() {
      return {
        currentModeId: mode,
        availableModes: [
          { id: 'code', name: 'Code' },
          { id: 'plan', name: 'Plan' },
        ],
      }
    },
    setMode: vi.fn(async (id) => {
      mode = id
    }),
    start: async () => undefined,
    prompt: async () => ({ stopReason: 'end_turn' }),
    setConfigOption: set,
    close,
  }
  const makeAdapter = () =>
    new AcpProfileAdapter(
      'test',
      () => ({ name: 'Test', command: 'agent', args: [], env: {} }),
      { ok: true, seam: undefined as never },
      () => session,
      {
        begin: (record) => sidecar.beginDispatch(record),
        settle: (id, key) => sidecar.settleDispatch(id as never, key),
        read: (id, key) => sidecar.readDispatch(id as never, key),
      },
      undefined,
      () => runtime,
      sidecar,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      changed,
    )
  let adapter = makeAdapter()
  for await (const _ of adapter.stream(
    markAgentLoopRequest({
      provider: 'acp-test',
      model: ACP_CURRENT_CONFIG_MODEL_ID,
      sessionId: 'controls' as never,
      messages: [message],
    }),
  )) {
    /* Establish a real binding and terminal snapshot before editing controls. */
  }
  if (cold) {
    await adapter.close()
    adapter = makeAdapter()
  }
  return {
    adapter,
    runtime,
    sidecar,
    entered,
    finish,
    close,
    changed,
    set,
    session: () => session,
    replaceSession: () => {
      const previous = session
      session = makeSession()
      return previous
    },
    async cleanup() {
      finish.resolve()
      await adapter.close()
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

describe('session control owner lifecycle', () => {
  it('exposes the command announcement only to its live bound session owner', async () => {
    const f = await fixture()
    try {
      expect((await f.adapter.agentSessionSnapshot('controls')).nativeCommands).toEqual(f.runtime.nativeCommands)
      expect(await f.sidecar.readOptionSnapshot('controls' as never)).not.toHaveProperty('nativeCommands')
      const previous = f.replaceSession()
      expect((await f.adapter.agentSessionSnapshot('controls')).nativeCommands).toBeUndefined()
      await f.adapter.disposeSession(previous)
      expect((await f.adapter.agentSessionSnapshot('controls')).nativeCommands).toBeUndefined()
    } finally {
      await f.cleanup()
    }
  })

  it('defers the selected mode after an idle native exit while the same Host still owns the runtime', async () => {
    const f = await fixture()
    try {
      expect(await f.adapter.agentSessionSnapshot('controls')).toMatchObject({ freshness: 'live' })
      Object.defineProperty(f.runtime, 'idleNativeProcessExited', { value: true })
      expect(await f.adapter.agentSessionSnapshot('controls')).toMatchObject({
        freshness: 'stale',
        editable: false,
        modeWritable: true,
      })
      const saved = await f.adapter.setAgentSessionOption('controls', { kind: 'mode', id: 'plan' })
      expect(saved.pendingModeId).toBe('plan')
      expect(f.runtime.setMode).not.toHaveBeenCalled()
      expect(f.close).not.toHaveBeenCalled()
    } finally {
      await f.cleanup()
    }
  })

  it('releases a disconnected composer’s first-turn guard from a committed cold binding', async () => {
    const key = firstTurnIntentKey('controls', 'acp-test')
    const local = beginFirstTurnIntent(key, 0, { kind: 'mode', id: 'plan' })
    const f = await fixture(true)
    try {
      const snapshot = await f.adapter.agentSessionSnapshot('controls')
      expect(snapshot).toMatchObject({ freshness: 'stale', editable: false, firstPromptCommitted: true })
      expect(confirmsFirstTurnIntent(snapshot, local)).toBe(true)
      finishFirstTurnIntent(key, local)
      expect(readFirstTurnIntent(key)).toBeNull()
      expect(f.runtime.setMode).not.toHaveBeenCalled()
    } finally {
      finishFirstTurnIntent(key, local)
      await f.cleanup()
    }
  })

  it.each(['unchanged', 'withdrawn'] as const)(
    'reports an unconfirmed live permission choice and saves the Agent reply (%s)',
    async (reply) => {
      const f = await fixture()
      const option = {
        type: 'select' as const,
        id: 'permission_mode',
        name: 'Permissions',
        currentValue: 'auto',
        options: [
          { value: 'auto', name: 'Auto' },
          { value: 'ask', name: 'Ask' },
        ],
      }
      let offered = [option]
      vi.spyOn(f.runtime, 'configOptions', 'get').mockImplementation(() => offered)
      f.set.mockImplementation(async () => {
        if (reply === 'withdrawn') offered = []
      })
      try {
        await expect(
          f.adapter.setAgentSessionOption('controls', { kind: 'config', id: option.id, value: 'ask' }),
        ).rejects.toMatchObject({ code: 'ACP_CONFIG_SYNC_FAILED' })
        expect(f.set).toHaveBeenCalledOnce()
        expect((await f.adapter.agentSessionSnapshot('controls')).configOptions).toEqual(offered)
        const saved = await f.sidecar.readOptionSnapshot('controls' as never)
        expect(saved?.options.map(({ id, value }) => [id, value])).toEqual(
          reply === 'withdrawn' ? [] : [[option.id, 'auto']],
        )
      } finally {
        await f.cleanup()
      }
    },
  )

  it('retains a pending member mode after changing an unrelated vendor control also named mode', async () => {
    const f = await fixture()
    const id = 'controls' as never
    const option = {
      type: 'select' as const,
      id: 'mode',
      category: 'display',
      name: 'Theme',
      currentValue: 'dark',
      options: [{ value: 'light', name: 'Light' }],
    }
    vi.spyOn(f.runtime, 'configOptions', 'get').mockImplementation(() => [option])
    f.set.mockImplementation(async () => {
      option.currentValue = 'light'
    })
    try {
      const bound = await f.sidecar.readLatestBinding(id)
      if (bound?.status !== 'ok') throw new Error('Expected a live fixture binding')
      const pending = { bindingKey: modeIntentBindingKey(bound.binding), modeId: 'plan' }
      await f.sidecar.writeModeIntent(id, pending)
      await f.adapter.setAgentSessionOption(id, { kind: 'config', id: 'mode', value: 'light' })
      expect((await f.sidecar.readOptionSnapshot(id))?.options).toContainEqual(
        expect.objectContaining({ id: 'mode', value: 'light' }),
      )
      expect(await f.sidecar.readModeIntent(id)).toEqual(pending)
    } finally {
      await f.cleanup()
    }
  })

  it('keeps a pending member mode until the replacement choice is confirmed', async () => {
    const f = await fixture()
    const id = 'controls' as never
    try {
      const bound = await f.sidecar.readLatestBinding(id)
      if (bound?.status !== 'ok') throw new Error('Expected a live fixture binding')
      const pending = { bindingKey: modeIntentBindingKey(bound.binding), modeId: 'plan' }
      await f.sidecar.writeModeIntent(id, pending)
      vi.mocked(f.runtime.setMode!).mockResolvedValueOnce(undefined)
      await expect(f.adapter.setAgentSessionOption(id, { kind: 'mode', id: 'plan' })).rejects.toMatchObject({
        code: 'ACP_CONFIG_SYNC_FAILED',
      })
      expect(await f.sidecar.readModeIntent(id)).toEqual(pending)
      await f.adapter.setAgentSessionOption(id, { kind: 'mode', id: 'plan' })
      expect(await f.sidecar.readModeIntent(id)).toBeUndefined()
    } finally {
      await f.cleanup()
    }
  })

  it('allows dormant modes after runtime disposal while keeping its retained Host session read-only during cleanup', async () => {
    const f = await fixture()
    const closeEntered = Promise.withResolvers<void>()
    const closeFinish = Promise.withResolvers<void>()
    f.close.mockImplementation(async () => {
      closeEntered.resolve()
      await closeFinish.promise
    })
    try {
      const disposing = f.adapter.disposeSession(f.session())
      await closeEntered.promise
      expect(await f.adapter.agentSessionSnapshot('controls')).toMatchObject({
        freshness: 'stale',
        editable: false,
        modeWritable: false,
      })
      const closeNotifications = f.changed.mock.calls.length
      // A second cleanup sees no registered runtime, but must not reopen
      // controls while the first cleanup still owns the process close.
      await f.adapter.disposeSession(f.session())
      expect(f.changed).toHaveBeenCalledTimes(closeNotifications)
      await expect(f.adapter.setTeamMemberMode('controls', 'plan')).rejects.toMatchObject({
        code: 'ACP_SESSION_OPTIONS_READ_ONLY',
      })
      closeFinish.resolve()
      await disposing
      expect(f.changed).toHaveBeenCalledTimes(closeNotifications + 1)
      expect(await f.adapter.agentSessionSnapshot('controls')).toMatchObject({
        freshness: 'stale',
        modeWritable: true,
      })
      expect(await f.adapter.setTeamMemberMode('controls', 'plan')).toMatchObject({
        freshness: 'stale',
        pendingModeId: 'plan',
      })
      expect((await f.sidecar.readModeIntent('controls' as never))?.modeId).toBe('plan')
      expect(f.runtime.setMode).not.toHaveBeenCalled()
      expect(f.close).toHaveBeenCalledOnce()
    } finally {
      closeFinish.resolve()
      await f.cleanup()
    }
  })

  it.each(['member', 'session-option'] as const)(
    'does not save a cold mode through %s after Host owner replacement during a read',
    async (route) => {
      const f = await fixture(true)
      const readEntered = Promise.withResolvers<void>()
      const readFinish = Promise.withResolvers<void>()
      const originalRead = f.sidecar.readLatestBinding.bind(f.sidecar)
      const writeIntent = vi.spyOn(f.sidecar, 'writeModeIntent')
      let reads = 0
      vi.spyOn(f.sidecar, 'readLatestBinding').mockImplementation(async (...args) => {
        if (++reads === 1) {
          readEntered.resolve()
          await readFinish.promise
        }
        return await originalRead(...args)
      })
      try {
        const change =
          route === 'member'
            ? f.adapter.setTeamMemberMode('controls', 'plan')
            : f.adapter.setAgentSessionOption('controls', { kind: 'mode', id: 'plan' })
        const rejected = expect(change).rejects.toMatchObject({ code: 'ACP_SESSION_OPTIONS_READ_ONLY' })
        await readEntered.promise
        f.replaceSession()
        readFinish.resolve()
        await rejected
        expect(writeIntent).not.toHaveBeenCalled()
        expect(await f.sidecar.readModeIntent('controls' as never)).toBeUndefined()
        expect(f.runtime.setMode).not.toHaveBeenCalled()
      } finally {
        readFinish.resolve()
        await f.cleanup()
      }
    },
  )

  it('does not fall back from a cold read into writing a replacement live runtime', async () => {
    const f = await fixture(true)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let owner = {}
    let active: AcpProfileRuntime | undefined
    let hold = true
    const controls = new SessionControls<AcpProfileRuntime>('test', {
      runtime: () => active,
      owner: () => owner,
      sessionOwner: () => owner,
      handoffPending: () => false,
      bindingCompatible: async () => true,
      recovery: async () => undefined,
      restoreCancelledRuntime: async () => {},
      persistSnapshot: async () => {},
      changed: () => {},
      storage: {
        readLatestBinding: async (id) => {
          const result = await f.sidecar.readLatestBinding(id as never)
          if (hold) {
            hold = false
            entered.resolve()
            await release.promise
          }
          return result
        },
        readOptionSnapshot: (id) => f.sidecar.readOptionSnapshot(id as never),
        readModeIntent: (id) => f.sidecar.readModeIntent(id as never),
        writeModeIntent: (id, intent) => f.sidecar.writeModeIntent(id as never, intent),
        clearModeIntent: (id, intent) => f.sidecar.clearModeIntent(id as never, intent),
      },
    })
    try {
      const changing = controls.setAgentSessionOption('controls', { kind: 'config', id: 'auto_compact', value: false })
      const rejected = expect(changing).rejects.toMatchObject({ code: 'ACP_SESSION_OPTIONS_READ_ONLY' })
      await entered.promise
      owner = {}
      active = f.runtime
      f.finish.resolve()
      release.resolve()
      await rejected
      expect(f.set).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await controls.close()
      await f.cleanup()
    }
  })

  it('rejects a cold session mode when its complete write mapping changes after the initial read', async () => {
    const f = await fixture(true)
    const snapshot = await f.sidecar.readOptionSnapshot('controls' as never)
    if (!snapshot) throw new Error('Fixture options are missing')
    const writeIntent = vi.spyOn(f.sidecar, 'writeModeIntent')
    vi.spyOn(f.sidecar, 'readOptionSnapshot')
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValue({
        ...snapshot,
        options: [
          ...snapshot.options,
          { id: 'changed-mode', name: 'Mode', category: 'mode', value: 'code', values: ['code', 'plan'] },
        ],
      })
    try {
      await expect(f.adapter.setAgentSessionOption('controls', { kind: 'mode', id: 'plan' })).rejects.toMatchObject({
        code: 'ACP_SESSION_OPTIONS_READ_ONLY',
      })
      expect(writeIntent).not.toHaveBeenCalled()
      expect(f.runtime.setMode).not.toHaveBeenCalled()
    } finally {
      await f.cleanup()
    }
  })

  it('does not save a dormant mode when the setting grant expires during the binding read', async () => {
    const f = await fixture(true)
    const write = vi.spyOn(f.sidecar, 'writeModeIntent')
    const read = vi.spyOn(f.sidecar, 'readLatestBinding')
    try {
      await expect(
        f.adapter.setAgentSessionOption('controls', { kind: 'mode', id: 'plan' }, () => !read.mock.calls.length),
      ).rejects.toMatchObject({ category: 'user-rejected' })
      expect(write).not.toHaveBeenCalled()
      expect(f.runtime.setMode).not.toHaveBeenCalled()
    } finally {
      await f.cleanup()
    }
  })

  it('rechecks Team access after reading the binding and before saving a mode intent', async () => {
    const f = await fixture()
    const writeIntent = vi.spyOn(f.sidecar, 'writeModeIntent')
    const read = vi.spyOn(f.sidecar, 'readLatestBinding')
    try {
      const authorize = () => {
        if (read.mock.calls.length) throw new Error('Team access revoked')
      }
      await expect(f.adapter.setTeamMemberMode('controls', 'plan', authorize)).rejects.toThrow('Team access revoked')
      expect(writeIntent).not.toHaveBeenCalled()
      expect(f.runtime.setMode).not.toHaveBeenCalled()
    } finally {
      await f.cleanup()
    }
  })

  it('does not dispatch a saved Team mode to the old runtime when its Host owner changes during a storage read', async () => {
    const f = await fixture()
    const readEntered = Promise.withResolvers<void>()
    const readFinish = Promise.withResolvers<void>()
    const originalRead = f.sidecar.readModeIntent.bind(f.sidecar)
    let reads = 0
    vi.spyOn(f.sidecar, 'readModeIntent').mockImplementation(async (...args) => {
      if (++reads === 2) {
        readEntered.resolve()
        await readFinish.promise
      }
      return await originalRead(...args)
    })
    try {
      const change = f.adapter.setTeamMemberMode('controls', 'plan')
      const rejected = expect(change).rejects.toMatchObject({ code: 'ACP_SESSION_OPTIONS_READ_ONLY' })
      await readEntered.promise
      f.replaceSession()
      readFinish.resolve()
      await rejected
      expect(f.runtime.setMode).not.toHaveBeenCalled()
    } finally {
      readFinish.resolve()
      await f.cleanup()
    }
  })

  it('drains an admitted dormant Team mode write during close while its Host owner remains unchanged', async () => {
    const f = await fixture(true)
    const readEntered = Promise.withResolvers<void>()
    const readFinish = Promise.withResolvers<void>()
    const originalRead = f.sidecar.readLatestBinding.bind(f.sidecar)
    let reads = 0
    vi.spyOn(f.sidecar, 'readLatestBinding').mockImplementation(async (...args) => {
      if (++reads === 1) {
        readEntered.resolve()
        await readFinish.promise
      }
      return await originalRead(...args)
    })
    try {
      const change = f.adapter.setTeamMemberMode('controls', 'plan')
      await readEntered.promise
      let closed = false
      const closing = f.adapter.close().then(() => {
        closed = true
      })
      await expect(f.adapter.setTeamMemberMode('controls', 'code')).rejects.toMatchObject({
        code: 'ACP_SESSION_OPTIONS_READ_ONLY',
      })
      expect(closed).toBe(false)
      readFinish.resolve()
      expect(await change).toMatchObject({ pendingModeId: 'plan' })
      await closing
      expect((await f.sidecar.readModeIntent('controls' as never))?.modeId).toBe('plan')
      expect(f.runtime.setMode).not.toHaveBeenCalled()
    } finally {
      readFinish.resolve()
      await f.cleanup()
    }
  })

  it.each([
    { kind: 'config' as const, id: 'auto_compact', value: true },
    { kind: 'mode' as const, id: 'plan' },
  ])('does not dispatch a withdrawn $kind setting after the preceding change finishes', async (choice) => {
    const f = await fixture()
    try {
      const accepted = new AbortController()
      const first = f.adapter.setAgentSessionOption(
        'controls',
        { kind: 'config', id: 'auto_compact', value: false },
        undefined,
        accepted.signal,
      )
      await f.entered.promise
      const withdrawn = new AbortController()
      const queued = f.adapter.setAgentSessionOption('controls', choice, undefined, withdrawn.signal)
      accepted.abort()
      withdrawn.abort()
      f.finish.resolve()
      await expect(queued).rejects.toMatchObject({ name: 'AbortError' })
      await expect(first).resolves.toMatchObject({ configOptions: [{ currentValue: false }] })
      expect(f.set).toHaveBeenCalledExactlyOnceWith('auto_compact', false, undefined, expect.any(Function))
      expect(f.runtime.setMode).not.toHaveBeenCalled()
      expect((await f.sidecar.readOptionSnapshot('controls' as never))?.options[0]?.value).toBe(false)
    } finally {
      await f.cleanup()
    }
  })

  it.each([
    { kind: 'config' as const, id: 'auto_compact', value: true },
    { kind: 'mode' as const, id: 'plan' },
  ])('does not dispatch a queued $kind after the setting grant is revoked', async (choice) => {
    const f = await fixture()
    try {
      let allowed = true
      const first = f.adapter.setAgentSessionOption('controls', { kind: 'config', id: 'auto_compact', value: false })
      await f.entered.promise
      const queued = f.adapter.setAgentSessionOption('controls', choice, () => allowed)
      allowed = false
      f.finish.resolve()
      await expect(queued).rejects.toMatchObject({ category: 'user-rejected' })
      await expect(first).resolves.toMatchObject({ configOptions: [{ currentValue: false }] })
      expect(f.set).toHaveBeenCalledOnce()
      expect(f.runtime.setMode).not.toHaveBeenCalled()
    } finally {
      await f.cleanup()
    }
  })

  it.each([
    { kind: 'config' as const, id: 'auto_compact', value: false },
    { kind: 'mode' as const, id: 'plan' },
  ])('does not dispatch a $kind when the Host owner changes in the ACP queue', async (choice) => {
    const f = await fixture()
    const dispatch = vi.fn()
    const queued = async (beforeDispatch?: () => void) => {
      await Promise.resolve()
      f.replaceSession()
      beforeDispatch?.()
      dispatch()
    }
    vi.mocked(f.runtime.setMode!).mockImplementation((_id, _signal, check) => queued(check))
    vi.mocked(f.runtime.setConfigOption!).mockImplementation((_id, _value, _signal, check) => queued(check))
    try {
      await expect(f.adapter.setAgentSessionOption('controls', choice)).rejects.toMatchObject({
        code: 'ACP_SESSION_OPTIONS_READ_ONLY',
      })
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await f.cleanup()
    }
  })

  it('keeps the runtime and snapshot writer alive until the admitted control finishes during close', async () => {
    const f = await fixture()
    const snapshotEntered = Promise.withResolvers<void>()
    const snapshotFinish = Promise.withResolvers<void>()
    const originalWrite = f.sidecar.writeOptionSnapshot.bind(f.sidecar)
    vi.spyOn(f.sidecar, 'writeOptionSnapshot').mockImplementation(async (...args) => {
      snapshotEntered.resolve()
      await snapshotFinish.promise
      await originalWrite(...args)
    })
    try {
      const active = f.adapter.setAgentSessionOption('controls', { kind: 'config', id: 'auto_compact', value: false })
      await f.entered.promise
      const queued = f.adapter.setAgentSessionOption('controls', { kind: 'config', id: 'auto_compact', value: true })
      const queuedRejection = expect(queued).rejects.toMatchObject({ code: 'ACP_SESSION_OPTIONS_READ_ONLY' })
      let closed = false
      const closing = f.adapter.close().then(() => {
        closed = true
      })
      await expect(
        f.adapter.setAgentSessionOption('controls', { kind: 'config', id: 'auto_compact', value: true }),
      ).rejects.toMatchObject({ code: 'ACP_SESSION_OPTIONS_READ_ONLY' })
      expect(f.close).not.toHaveBeenCalled()
      f.finish.resolve()
      await snapshotEntered.promise
      expect(closed).toBe(false)
      expect(f.close).not.toHaveBeenCalled()
      snapshotFinish.resolve()
      await active
      await queuedRejection
      await closing
      expect(f.set).toHaveBeenCalledOnce()
      expect(f.close).toHaveBeenCalledOnce()
      expect((await f.sidecar.readOptionSnapshot('controls' as never))?.options[0]?.value).toBe(false)
    } finally {
      snapshotFinish.resolve()
      await f.cleanup()
    }
  })

  it('retires queued writes with their old Host identity without configuring that runtime for a replacement', async () => {
    const f = await fixture()
    try {
      const active = f.adapter.setAgentSessionOption('controls', { kind: 'config', id: 'auto_compact', value: false })
      const activeRejection = expect(active).rejects.toMatchObject({ code: 'ACP_SESSION_OPTIONS_READ_ONLY' })
      await f.entered.promise
      const queued = f.adapter.setAgentSessionOption('controls', { kind: 'config', id: 'auto_compact', value: true })
      const queuedRejection = expect(queued).rejects.toMatchObject({ code: 'ACP_SESSION_OPTIONS_READ_ONLY' })
      const previous = f.replaceSession()
      const disposing = f.adapter.disposeSession(previous)
      const replacement = f.adapter.setAgentSessionOption('controls', {
        kind: 'config',
        id: 'auto_compact',
        value: true,
      })
      const replacementRejection = expect(replacement).rejects.toMatchObject({ code: 'ACP_SESSION_OPTIONS_READ_ONLY' })
      expect(f.close).not.toHaveBeenCalled()
      f.finish.resolve()
      await activeRejection
      await queuedRejection
      await replacementRejection
      await disposing
      expect(f.set).toHaveBeenCalledOnce()
      expect(f.close).toHaveBeenCalledOnce()
    } finally {
      await f.cleanup()
    }
  })
})
