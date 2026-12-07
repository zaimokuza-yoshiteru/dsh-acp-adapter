import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { AcpRestoreUnsupportedError, AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

/** The peer asks for real client capabilities over stdio on both sides of the restore response. */
const agent = String.raw`
const fs = require('node:fs')
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const reply = (id, result) => send({ id, result })
const ask = (id, method, params) => send({ id, method, params })
const mode = process.env.TEST_MODE
const sessionId = mode === 'new' ? 'replacement' : 'saved'
let setupId
let promptId
const results = []
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: mode !== 'new' } })
  } else if (message.method === 'session/load' || message.method === 'session/new') {
    setupId = message.id
    fs.appendFileSync(process.env.TEST_METHODS, message.method + '\n')
    if (mode === 'wrong') return reply(setupId, { sessionId: 'other' })
    if (message.params.mcpServers[0]?.name !== 'dsh') throw new Error('expected current MCP directory')
    send({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old history' }
    } } })
    ask(100, 'fs/read_text_file', { sessionId, path: '/test' })
  } else if (message.id === 100) {
    results.push(Boolean(message.error))
    ask(101, 'fs/write_text_file', { sessionId, path: '/test', content: 'unexpected' })
  } else if (message.id === 101) {
    results.push(Boolean(message.error))
    ask(102, 'terminal/create', { sessionId, command: 'unused' })
  } else if (message.id === 102) {
    results.push(Boolean(message.error))
    ask(103, 'session/request_permission', { sessionId, toolCall: { toolCallId: 't' }, options: [] })
  } else if (message.id === 103) {
    results.push(message.result?.outcome?.outcome === 'cancelled')
    reply(setupId, { sessionId })
    ask(104, 'terminal/output', { sessionId, terminalId: 'old-terminal' })
  } else if (message.id === 104) {
    results.push(Boolean(message.error))
    fs.writeFileSync(process.env.TEST_RECEIPT, JSON.stringify(results))
  } else if (message.method === 'session/prompt') {
    promptId = message.id
    ask(105, 'fs/read_text_file', { sessionId, path: '/test' })
  } else if (message.id === 105) {
    if (message.result?.content !== 'current') throw new Error('expected committed file read')
    reply(promptId, { stopReason: 'end_turn' })
  }
})
`

async function stage(mode: 'load' | 'new' | 'wrong') {
  const cwd = mkdtempSync(join(tmpdir(), 'acp-launch-restore-'))
  const receipt = join(cwd, 'setup.json')
  const methods = join(cwd, 'methods.log')
  const env = { TEST_MODE: mode, TEST_RECEIPT: receipt, TEST_METHODS: methods }
  const argv = [process.execPath, '-e', agent]
  const read = vi.fn(async () => ({ content: 'current' }))
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('Unexpected Host operation')
  })
  const beginPrompt = vi.fn()
  const updates = vi.fn()
  const runtime = new AcpSessionRuntime({
    config: { command: argv[0]!, args: argv.slice(1), env },
    cwd,
    profileId: 'test',
    subprocess: (await sharedTestSubprocess()).seam,
    prepareLaunch: async () => ({ argv, env, spawnPlan: { argv, env } }),
    onSessionUpdate: updates,
    createFileSystemHandlers: () => ({ readTextFile: read, writeTextFile: fail, dispose() {} }),
    createTerminalHandlers: () => ({
      createTerminal: fail,
      terminalOutput: fail,
      waitForExit: fail,
      killTerminal: fail,
      releaseTerminal: fail,
      dispose: async () => {},
    }),
    onPermissionRequest: fail,
    createMcpLease: async () => ({
      signal: new AbortController().signal,
      servers: [{ name: 'dsh', command: 'unused', args: [], env: [] }],
      beginPrompt,
      endPrompt() {},
      close: async () => {},
    }),
  })
  return {
    runtime,
    receipt,
    methods,
    read,
    fail,
    beginPrompt,
    updates,
    cleanup: () => rmSync(cwd, { recursive: true, force: true }),
  }
}

it.each(['load', 'new'] as const)('holds Host capabilities until the %s session binding commits', async (mode) => {
  const { runtime, receipt, read, fail, beginPrompt, updates, cleanup } = await stage(mode)
  try {
    const restored = runtime.restoreForLaunchEdit({ agentSessionId: 'saved' })
    if (mode === 'new') {
      await expect(restored).rejects.toBeInstanceOf(AcpRestoreUnsupportedError)
      await runtime.start()
      expect(runtime.acpSessionId).toBe('replacement')
    } else {
      expect(await restored).toBe('loaded')
      expect(runtime.acpSessionId).toBe('saved')
    }
    await vi.waitFor(() => expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual([true, true, true, true, true]))
    await expect(runtime.prompt([], () => {})).rejects.toMatchObject({ code: 'ACP_PROMPT_NOT_DISPATCHED' })
    expect(read).not.toHaveBeenCalled()
    expect(fail).not.toHaveBeenCalled()
    expect(updates).not.toHaveBeenCalled()
    expect(beginPrompt).not.toHaveBeenCalled()

    runtime.commitLaunchRestore()
    await expect(runtime.prompt([], () => {})).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(beginPrompt).toHaveBeenCalledOnce()
    expect(read).toHaveBeenCalledOnce()
  } finally {
    await runtime.closeForReplacement()
    cleanup()
  }
})

it('rejects an explicitly different ID even when the peer answers the original load RPC', async () => {
  const { runtime, cleanup } = await stage('wrong')
  try {
    await expect(runtime.restoreForLaunchEdit({ agentSessionId: 'saved' })).rejects.toThrow('requested session ID')
    expect(runtime.acpSessionId).toBeUndefined()
    expect(() => runtime.commitLaunchRestore()).toThrow()
    await expect(runtime.start()).rejects.toThrow()
  } finally {
    await runtime.closeForReplacement()
    cleanup()
  }
})

it('checks the current owner after negotiate and before sending the saved ID', async () => {
  const { runtime, methods, cleanup } = await stage('load')
  try {
    const revoked = new Error('owner revoked')
    await expect(
      runtime.restoreForLaunchEdit({ agentSessionId: 'saved' }, undefined, () => {
        throw revoked
      }),
    ).rejects.toBe(revoked)
    expect(runtime.protocolVersion).toBe(1)
    expect(() => readFileSync(methods)).toThrow(/ENOENT/)
  } finally {
    await runtime.closeForReplacement()
    cleanup()
  }
})
