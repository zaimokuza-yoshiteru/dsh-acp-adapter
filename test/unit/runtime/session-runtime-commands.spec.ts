import { afterEach, expect, it } from 'vitest'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const runtimes: AcpSessionRuntime[] = []
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()))
})

/** Exercise the SDK notification transport, including announcements while the session RPC is unanswered. */
async function fixture(failFirst = false) {
  let launches = 0
  const early: unknown[] = []
  const changed: unknown[] = []
  const runtime = new AcpSessionRuntime({
    profileId: 'commands',
    cwd: process.cwd(),
    config: { command: process.execPath, args: [], env: {} },
    subprocess: (await sharedTestSubprocess()).seam,
    prepareLaunch: async () => {
      const first = ++launches === 1
      const script = `
        const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
        const command = name => ({name, description: name + ' description', input: {hint: 'scope'}, _meta: {private: true}});
        const announce = (sessionId, names) => send({jsonrpc: '2.0', method: 'session/update',
          params: {sessionId, update: {sessionUpdate: 'available_commands_update', availableCommands: names.map(command)}}});
        require('node:readline').createInterface({input: process.stdin}).on('line', line => {
          const r = JSON.parse(line), reply = result => send({jsonrpc: '2.0', id: r.id, result});
          if (r.method === 'initialize') reply({protocolVersion: 1, agentCapabilities: {loadSession: true, sessionCapabilities: {fork:{}, resume:{}}}});
          if (['session/new', 'session/resume', 'session/load', 'session/fork'].includes(r.method)) {
            announce('other', ['foreign']);
            if (!${failFirst && !first}) announce('same-id', [r.method.split('/')[1]]);
            if (${failFirst && first}) send({jsonrpc:'2.0', id:r.id, error:{code:-32603, message:'fixture could not establish a session'}});
            else reply(r.method === 'session/new' || r.method === 'session/fork' ? {sessionId: 'same-id'} : {});
          }
          if (r.method === 'session/prompt') {
            if (r.params.prompt[0].text === 'disconnect') process.exit(9);
            announce('same-id', r.params.prompt[0].text === 'clear' ? [] : ['second']);
            announce('other', ['foreign']);
            reply({stopReason:'end_turn'});
          }
        });
      `
      const argv = [process.execPath, '-e', script]
      return { argv, env: {}, spawnPlan: { argv, env: {} } }
    },
    onSessionUpdate: ({ sessionId, update }) => {
      if (!runtime.acpSessionId && sessionId === 'same-id' && update.sessionUpdate === 'available_commands_update')
        early.push(runtime.nativeCommands)
    },
    onNativeCommandsChanged: () => changed.push(runtime.nativeCommands),
  })
  runtimes.push(runtime)
  return { runtime, early, changed }
}

it('publishes only the established session’s list, replaces it in place and withdraws it on close', async () => {
  const { runtime, early, changed } = await fixture()
  await runtime.start()
  expect(early).toEqual([undefined])
  const connectionId = runtime.nativeCommands?.connectionId
  expect(connectionId).toEqual(expect.any(String))
  expect(runtime.nativeCommands?.commands).toEqual([
    { name: 'new', description: 'new description', inputHint: 'scope' },
  ])
  expect(changed).toHaveLength(1)
  await runtime.prompt([{ type: 'text', text: 'replace' }], () => {})
  expect(runtime.nativeCommands).toEqual({
    connectionId,
    commands: [{ name: 'second', description: 'second description', inputHint: 'scope' }],
  })
  await runtime.prompt([{ type: 'text', text: 'clear' }], () => {})
  expect(runtime.nativeCommands).toEqual({ connectionId, commands: [] })
  const closed = runtime.close()
  expect(runtime.nativeCommands).toBeUndefined()
  await closed
  expect(changed.at(-1)).toBeUndefined()
  await runtime.restore({ agentSessionId: 'same-id' })
  expect(runtime.nativeCommands?.connectionId).not.toBe(connectionId)
  expect(runtime.nativeCommands?.commands.map((c) => c.name)).toEqual(['resume'])
})

it.each(['load', 'fork'] as const)('binds early %s announcements to the resulting session only', async (method) => {
  const { runtime, early } = await fixture()
  if (method === 'load') await runtime.restore({ agentSessionId: 'same-id', requireReplay: true })
  else await runtime.fork('parent')
  expect(early).toEqual([undefined])
  expect(runtime.nativeCommands?.commands.map((c) => c.name)).toEqual([method])
})

it('discards announcements on failed creation even when the replacement returns the same ID', async () => {
  const { runtime, early, changed } = await fixture(true)
  await expect(runtime.start()).rejects.toThrow('rejected session/new')
  expect(early).toEqual([undefined])
  expect(changed).toEqual([])
  expect(runtime.nativeCommands).toBeUndefined()
  await runtime.start()
  expect(runtime.acpSessionId).toBe('same-id')
  expect(runtime.nativeCommands).toBeUndefined()
})

it('withdraws only the failed connection when two peers use the same native session ID', async () => {
  const [first, second] = await Promise.all([fixture(), fixture()])
  await Promise.all([first.runtime.start(), second.runtime.start()])
  const surviving = second.runtime.nativeCommands
  expect(surviving?.connectionId).not.toBe(first.runtime.nativeCommands?.connectionId)
  await expect(first.runtime.prompt([{ type: 'text', text: 'disconnect' }], () => {})).rejects.toThrow()
  expect(first.runtime.nativeCommands).toBeUndefined()
  expect(second.runtime.nativeCommands).toBe(surviving)
})
