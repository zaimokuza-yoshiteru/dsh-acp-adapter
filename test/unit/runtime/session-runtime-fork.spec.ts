import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AcpForkPreDispatchError, AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

async function fixture(
  options: {
    supported?: boolean
    remoteError?: string
    agent?: { name: string; version: string }
    revokeCursor?: boolean
    moveCursor?: boolean
    restore?: 'load' | 'resume'
    historical?: 'exact' | 'head' | 'wrong-prefix' | 'empty'
    observe?: (value: unknown) => void
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-runtime-fork-'))
  const callsFile = path.join(root, 'calls.jsonl')
  const argv = [
    process.execPath,
    '-e',
    `
      const fs = require('node:fs');
      const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const request = JSON.parse(line);
        fs.appendFileSync(process.env.CALLS_FILE, JSON.stringify(request) + '\\n');
        const reply = result => send({ jsonrpc: '2.0', id: request.id, result });
        if (request.method === 'initialize') reply({
          protocolVersion: 1,
          agentInfo: ${JSON.stringify(options.agent ?? { name: 'fork-agent', version: '1' })},
          agentCapabilities: { loadSession: ${options.restore === 'load'}, sessionCapabilities: { ${options.supported === false ? '' : 'fork: {},'} ${options.historical ? 'close: {},' : ''} ${options.restore === 'resume' ? 'resume: {},' : ''} } }
        });
        if (request.method === 'session/resume' || request.method === 'session/close') reply({});
        if (request.method === 'session/prompt') reply({stopReason:'end_turn'});
        if (request.method === 'session/load') {
          if (${JSON.stringify(options.historical)} !== undefined) {
            const child = request.params.sessionId === 'agent-child';
            const event = (kind, id, text) => send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:kind,messageId:id,content:{type:'text',text}}}});
            if (${JSON.stringify(options.historical)} !== 'empty' || !child) {
              event('user_message_chunk','question-a',child && ${JSON.stringify(options.historical)} === 'wrong-prefix' ? 'wrong' : 'A');
              event('agent_message_chunk','answer-a','answer');
              if (!child || ${JSON.stringify(options.historical)} === 'head') event('user_message_chunk','question-b','B');
            }
            const complete = () => {
              if (fs.existsSync(process.env.HOLD_LOAD)) setTimeout(complete, 10).unref();
              else reply({});
            };
            complete(); return;
          }
          send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',messageId:'replayed-answer',content:{type:'text',text:'replayed'}}}});
          send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'cursor_update',cursorId:'replayed-cursor',capabilities:{fork:{}},anchor:{type:'agent_message',messageId:'replayed-answer',position:'after'}}}});
          reply({});
        }
        if (request.method === 'session/fork') {
          ${
            options.remoteError === undefined
              ? "reply({ sessionId: 'agent-child' });" +
                (options.revokeCursor
                  ? "setTimeout(()=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'agent-child',update:{sessionUpdate:'cursor_update',cursorId:'cursor-a',capabilities:{fork:null}}}}),20);"
                  : '') +
                (options.moveCursor
                  ? "setTimeout(()=>{for(const messageId of ['answer-a','answer-b'])send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'agent-child',update:{sessionUpdate:'cursor_update',cursorId:'cursor-a',capabilities:{fork:{}},anchor:{type:'agent_message',messageId,position:'after'}}}});send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'agent-child',update:{sessionUpdate:'current_mode_update',currentModeId:'cursors-delivered'}}});},20);"
                  : '')
              : `send({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: ${JSON.stringify(options.remoteError)} } });`
          }
        }
      });
    `,
  ]
  const hold = path.join(root, 'hold-load')
  const env = { CALLS_FILE: callsFile, HOLD_LOAD: hold }
  let runtime: AcpSessionRuntime | undefined
  cleanups.push(async () => {
    try {
      fs.rmSync(hold, { force: true })
      await runtime?.close()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
  runtime = new AcpSessionRuntime({
    profileId: 'fork-fixture',
    cwd: root,
    config: { command: argv[0]!, args: argv.slice(1), env },
    ...(options.observe ? { onSessionUpdate: options.observe } : {}),
    subprocess: (await sharedTestSubprocess()).seam,
    prepareLaunch: async () => ({ argv, env, spawnPlan: { argv, env } }),
  })
  return {
    runtime,
    holdLoads: () => fs.writeFileSync(hold, ''),
    releaseLoads: () => fs.unlinkSync(hold),
    calls: () =>
      fs
        .readFileSync(callsFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { method: string }).method),
    frames: () =>
      fs
        .readFileSync(callsFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> }),
  }
}

describe('runtime fork dispatch classification', () => {
  it('rejects an issued cursor whose anchor moves outside any prompt', async () => {
    const world = await fixture({ moveCursor: true })
    await world.runtime.fork('agent-parent')
    await expect.poll(() => world.runtime.currentModeId).toBe('cursors-delivered')
    expect(world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'cursor-a' })).toBe(false)
  })

  it.each(['load', 'resume'] as const)('handles stored cursor availability after a full %s', async (method) => {
    const world = await fixture({ restore: method })
    await world.runtime.restore({ agentSessionId: 'saved' })
    expect(world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'old-cursor' })).toBe(
      method === 'resume',
    )
    if (method === 'load')
      expect(world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'replayed-cursor' })).toBe(true)
  })

  it('keeps cursor identity scoped to its owning session after runtime reuse', async () => {
    const world = await fixture({ moveCursor: true, restore: 'resume' })
    await world.runtime.fork('agent-parent')
    await expect.poll(() => world.runtime.currentModeId).toBe('cursors-delivered')
    expect(world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'cursor-a' })).toBe(false)
    await world.runtime.close()
    await world.runtime.restore({ agentSessionId: 'another-session' })
    expect(world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'cursor-a' })).toBe(true)
  })

  it('retains cursor capability revocation received outside a prompt', async () => {
    const world = await fixture({ revokeCursor: true })
    await world.runtime.fork('agent-parent')
    await expect
      .poll(() => world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'cursor-a' }))
      .toBe(false)
  })

  it('forwards a standard history cursor without degrading to a head fork', async () => {
    const world = await fixture()
    await world.runtime.fork('agent-parent', undefined, undefined, undefined, undefined, {
      kind: 'cursor',
      cursorId: 'cursor-a',
    })
    expect(world.frames().find((frame) => frame.method === 'initialize')?.params.clientCapabilities).toMatchObject({
      session: { cursors: {} },
    })
    expect(world.frames().find((frame) => frame.method === 'session/fork')?.params).toMatchObject({
      sessionId: 'agent-parent',
      cursorId: 'cursor-a',
    })
    expect(world.calls()).not.toContain('session/new')
  })

  it.each(['exact', 'head', 'wrong-prefix', 'empty'] as const)(
    'verifies the entire Codex child replay before binding it: %s',
    async (historical) => {
      const agent = { name: '@agentclientprotocol/codex-acp', version: 'future-build' }
      const parentNotices: unknown[] = [],
        childNotices: unknown[] = []
      const parent = await fixture({ agent, restore: 'load', historical, observe: (n) => parentNotices.push(n) })
      await parent.runtime.restore({ agentSessionId: 'agent-parent' })
      parentNotices.length = 0
      const world = await fixture({ agent, restore: 'load', historical, observe: (n) => childNotices.push(n) })
      const fork = world.runtime.fork(
        'agent-parent',
        undefined,
        undefined,
        undefined,
        undefined,
        { kind: 'codex-message', messageId: 'answer-a' },
        (id) => parent.runtime.readCodexForkPrefix('agent-parent', id),
      )
      if (historical === 'exact') {
        await expect(fork).resolves.toMatchObject({ sessionId: 'agent-child' })
      } else {
        await expect(fork).rejects.toThrow('ACP_FORK_HISTORY')
        expect(world.runtime.acpSessionId).toBeUndefined()
      }
      expect(world.frames().find((frame) => frame.method === 'session/fork')?.params._meta).toEqual({
        jetbrains: { air: { fork: { version: 1, messageId: 'answer-a' } } },
      })
      expect(world.calls()).toEqual(['initialize', 'session/fork', 'session/load'])
      expect(parent.runtime.acpSessionId).toBe('agent-parent')
      expect(parentNotices).toEqual([])
      expect(childNotices).toEqual([])
    },
  )

  it('releases the cold source subscription before forking the verified historical child', async () => {
    const world = await fixture({
      agent: { name: '@agentclientprotocol/codex-acp', version: '2.7.0' },
      restore: 'load',
      historical: 'exact',
    })
    await world.runtime.fork(
      'agent-parent',
      undefined,
      undefined,
      undefined,
      undefined,
      { kind: 'codex-message', messageId: 'answer-a' },
      async () => undefined,
    )
    expect(world.calls()).toEqual(['initialize', 'session/load', 'session/close', 'session/fork', 'session/load'])
    expect(world.frames().find((frame) => frame.method === 'session/close')?.params.sessionId).toBe('agent-parent')
    expect(world.runtime.acpSessionId).toBe('agent-child')
  })

  it('serializes a new parent turn and rejects overlapping reads during source verification', async () => {
    const parent = await fixture({
      agent: { name: '@agentclientprotocol/codex-acp', version: 'next' },
      restore: 'load',
      historical: 'exact',
    })
    await parent.runtime.restore({ agentSessionId: 'agent-parent' })
    // Keep the second RPC in flight regardless of the test runner's polling cadence.
    parent.holdLoads()
    const abort = new AbortController()
    const read = parent.runtime.readCodexForkPrefix('agent-parent', 'answer-a', abort.signal)
    await expect.poll(() => parent.calls().filter((m) => m === 'session/load').length).toBe(2)
    expect(parent.runtime.isBusy).toBe(true)
    await expect(parent.runtime.readCodexForkPrefix('agent-parent', 'answer-a')).rejects.toMatchObject({
      code: 'ACP_FORK_PRECONDITION_FAILED',
    })
    const prompt = parent.runtime.prompt([{ type: 'text', text: 'next' }], () => {})
    abort.abort()
    expect(parent.calls()).not.toContain('session/prompt')
    parent.releaseLoads()
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    await expect(prompt).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(parent.runtime.acpSessionId).toBe('agent-parent')
    expect(parent.calls()).toEqual(['initialize', 'session/load', 'session/load', 'session/prompt'])
  })

  it('rejects a vendor position on an unverified peer before intent persistence', async () => {
    const world = await fixture()
    let intents = 0
    await expect(
      world.runtime.fork(
        'agent-parent',
        undefined,
        undefined,
        async () => {
          intents++
        },
        undefined,
        { kind: 'codex-message', messageId: 'answer-a' },
      ),
    ).rejects.toMatchObject({ code: 'ACP_FORK_POINT_UNSUPPORTED' })
    expect(intents).toBe(0)
    expect(world.calls()).toEqual(['initialize'])
  })

  it('rejects unsupported forks before intent persistence or RPC dispatch', async () => {
    const world = await fixture({ supported: false })
    let intentCalls = 0
    await expect(
      world.runtime.fork('agent-parent', undefined, undefined, async () => {
        intentCalls += 1
      }),
    ).rejects.toMatchObject({ code: 'ACP_FORK_UNSUPPORTED' })
    expect(intentCalls).toBe(0)
    expect(world.calls()).toEqual(['initialize'])
  })

  it.each([{ protocolVersion: 2 }, { agent: { name: 'other-agent' } }, { agent: { version: '2' } }])(
    'rejects a parent identity mismatch %j before intent persistence',
    async (expected) => {
      // A replacement CLI may also lack fork. Its identity takes precedence.
      const world = await fixture({ supported: false })
      let intentCalls = 0
      await expect(
        world.runtime.fork('agent-parent', undefined, expected, async () => {
          intentCalls += 1
        }),
      ).rejects.toMatchObject({ code: 'ACP_FORK_PRECONDITION_FAILED' })
      expect(intentCalls).toBe(0)
      expect(world.calls()).toEqual(['initialize'])
    },
  )

  it('wraps an intent failure once, preserving its exact cause and dispatch absence', async () => {
    const world = await fixture()
    const cause = new Error('storage refused the intent')
    const error = await world.runtime
      .fork('agent-parent', undefined, undefined, async () => {
        throw cause
      })
      .catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(AcpForkPreDispatchError)
    expect(error).toMatchObject({ code: 'ACP_FORK_INTENT_FAILED' })
    expect((error as AcpForkPreDispatchError).cause).toBe(cause)
    expect(world.calls()).toEqual(['initialize'])
    expect(world.runtime.acpSessionId).toBeUndefined()
  })

  it.each(['ACP_FORK_UNSUPPORTED', 'ACP_FORK_PRECONDITION_FAILED', 'ACP_FORK_INTENT_FAILED: remote rejection'])(
    'does not brand a remote error with pre-dispatch-looking text: %s',
    async (remoteError) => {
      const world = await fixture({ remoteError })
      let intentCalls = 0
      const error = await world.runtime
        .fork('agent-parent', undefined, undefined, async () => {
          intentCalls += 1
        })
        .catch((failure: unknown) => failure)
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(AcpForkPreDispatchError)
      expect(intentCalls).toBe(1)
      expect(world.calls()).toEqual(['initialize', 'session/fork'])
      expect(world.runtime.acpSessionId).toBeUndefined()
    },
  )

  it('preserves a typed parent precondition refusal before RPC dispatch', async () => {
    const world = await fixture()
    const refusal = new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
    await expect(
      world.runtime.fork('agent-parent', undefined, undefined, async () => {
        throw refusal
      }),
    ).rejects.toBe(refusal)
    expect(world.calls()).toEqual(['initialize'])
  })

  it('rechecks synchronous parent state after intent persistence, before RPC dispatch', async () => {
    const world = await fixture()
    let changed = false
    await expect(
      world.runtime.fork(
        'agent-parent',
        undefined,
        undefined,
        async () => {
          changed = true
        },
        () => {
          if (changed) throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
        },
      ),
    ).rejects.toMatchObject({ code: 'ACP_FORK_PRECONDITION_FAILED' })
    expect(world.calls()).toEqual(['initialize'])
  })

  it('owns the forked child without first creating an unrelated session', async () => {
    const world = await fixture()
    await expect(world.runtime.fork('agent-parent')).resolves.toMatchObject({ sessionId: 'agent-child' })
    expect(world.runtime.acpSessionId).toBe('agent-child')
    expect(world.calls()).toEqual(['initialize', 'session/fork'])
  })
})
