import type { AcpSubprocessHandle } from '../../../src/runtime/process/subprocess.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as acp from '@agentclientprotocol/sdk/unstable'
import {
  AcpClientConnection,
  DEFAULT_INITIALIZE_TIMEOUT_MS,
  DEFAULT_SESSION_SETUP_TIMEOUT_MS,
  DEFAULT_SESSION_WRITE_TIMEOUT_MS,
} from '../../../src/protocol/v1/connection.ts'
import { AcpClientError } from '../../../src/protocol/v1/errors.ts'
import type { AcpConnectionOptions, AcpSessionNotification } from '../../../src/protocol/v1/types.ts'
import type { AcpConnectionSpec } from '../../../src/runtime/process/types.ts'
import type { SubprocessSeam } from '../../../src/runtime/process/subprocess.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'
import { createAcpFileSystemHandlers } from '../../../src/runtime/client-capabilities/filesystem.ts'
import { createAcpTerminalHandlers } from '../../../src/runtime/client-capabilities/terminal.ts'

// Keep the SDK transport and validators while hiding the private client builder in one test.
vi.mock(import('@agentclientprotocol/sdk/unstable'), async (load) => ({ ...(await load()) }))

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const MOCK_AGENT_PATH = path.join(TEST_DIR, '..', '..', 'mock-agent', 'mock-agent.ts')
const SPEC_TAG = `--dsh-acp-client-spec-${process.pid}`

const PROMPT_BLOCKS: acp.ContentBlock[] = [{ type: 'text', text: 'Say hello to the mock world.' }]

// happy turn 的 8 条 turn 内 update（preamble 2 条在 session/new 响应前，不经 prompt 回调）
const HAPPY_TURN_KINDS = [
  'agent_thought_chunk',
  'agent_message_chunk',
  'agent_message_chunk',
  'agent_message_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'usage_update',
]

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met within timeout')
    await sleep(5)
  }
}

async function expectReject(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error: unknown) {
    return error
  }
  throw new Error('expected promise to reject, but it resolved')
}

async function expectStopped(conn: AcpClientConnection): Promise<void> {
  const handle = handlesByConnection.get(conn)
  expect(handle).toBeDefined()
  await expect(handle!.waitForExit(AbortSignal.timeout(3000))).resolves.toBe(true)
}

let logDir = ''
let subprocess: SubprocessSeam
let spawnSeq = 0
const liveConns = new Set<AcpClientConnection>()
const spawnedHandles = new Set<AcpSubprocessHandle>()
const handlesByConnection = new WeakMap<AcpClientConnection, AcpSubprocessHandle>()
let latestHandle: AcpSubprocessHandle | undefined

function track(conn: AcpClientConnection): AcpClientConnection {
  liveConns.add(conn)
  if (latestHandle !== undefined) handlesByConnection.set(conn, latestHandle)
  return conn
}

interface MockHandle {
  conn: AcpClientConnection
  logPath: string
}

function mockSpec(scenario: string, env: Record<string, string> = {}) {
  const seq = ++spawnSeq
  return {
    argv: [process.execPath, MOCK_AGENT_PATH, `${SPEC_TAG}-m${seq}`],
    cwd: logDir,
    env: { MOCK_SCENARIO: scenario, MOCK_LOG: path.join(logDir, `mock-${seq}.log`), ...env },
    subprocess,
  } satisfies AcpConnectionSpec
}

function requestMethods(logPath: string): string[] {
  return Array.from(fs.readFileSync(logPath, 'utf8').matchAll(/--> (\S+) id=/g), (match) => match[1]!)
}

function connectMock(
  scenario: string,
  opts: { env?: Record<string, string>; conn?: AcpConnectionOptions } = {},
): MockHandle {
  const spec = mockSpec(scenario, opts.env)
  const conn = track(new AcpClientConnection(spec, { eofGraceMs: 150, termGraceMs: 500, ...opts.conn }))
  return { conn, logPath: spec.env.MOCK_LOG }
}

function connectInline(script: string, opts: AcpConnectionOptions = {}): AcpClientConnection {
  return track(
    new AcpClientConnection(
      { argv: [process.execPath, '-e', script], cwd: logDir, env: {}, subprocess },
      { eofGraceMs: 120, termGraceMs: 400, ...opts },
    ),
  )
}

function connectPromptError(error: { code: number; message: string; data?: unknown }): AcpClientConnection {
  const encodedError = JSON.stringify(error)
  return connectInline(`
// ${SPEC_TAG}-inline-prompt-error
const failure = ${encodedError};
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.method === undefined) continue;
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
    } else if (msg.method === 'session/prompt') {
      const reply = msg.params.prompt[0].text === 'next independent input'
        ? { result: { stopReason: 'end_turn' } }
        : { error: failure };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply }) + '\\n');
    }
  }
});
setInterval(() => {}, 1 << 30);
`)
}

// initialize 一律回 -32000 auth_required
const AUTH_REFUSING_AGENT = `
// ${SPEC_TAG}-inline-auth
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === undefined || msg.method === undefined) continue;
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
    }
  }
});
setInterval(() => {}, 1 << 30);
`

// Claude ACP currently reports an expired OAuth session as -32603 instead of
// ACP's -32000 auth_required code. Preserve the real message shape here.
const INTERNAL_AUTH_REFUSING_AGENT = AUTH_REFUSING_AGENT.replace(
  "code: -32000, message: 'Authentication required'",
  "code: -32603, message: 'Internal error: Failed to authenticate: OAuth session expired and could not be refreshed'",
)

// 不吃 stdin EOF、忽略 SIGTERM：逼出 SIGKILL 级
const SIGTERM_IGNORING_AGENT = `
// ${SPEC_TAG}-inline-stubborn
process.on('SIGTERM', () => { process.stderr.write('ignored SIGTERM\\n'); });
process.stderr.write('stubborn ready\\n');
setInterval(() => {}, 1 << 30);
`

const STDERR_SECRETS_AGENT = `
// ${SPEC_TAG}-inline-stderr
process.stderr.write('boot api_key="sk-proj-abcdef1234567890abcdef" done\\n');
process.stderr.write('Authorization: Bearer abcdef1234567890abcdef\\n');
process.stderr.write('token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c\\n');
process.stderr.write('plain line stays\\n');
setInterval(() => {}, 1 << 30);
`

const STDERR_SPAM_AGENT = `
// ${SPEC_TAG}-inline-spam
for (let i = 0; i < 50; i++) process.stderr.write('spam-' + String(i).padStart(2, '0') + '\\n');
setInterval(() => {}, 1 << 30);
`

// 钉版用：stderr 先写一行 token 形秘密，initialize 应答后立即 exit(1)——
// 逼 newSession 走 crash 分类（crashMessage 内嵌 stderr 尾部的路径）。
const STDERR_THEN_CRASH_AGENT = `
// ${SPEC_TAG}-inline-stderr-crash
process.stderr.write('boot api_key="sk-proj-abcdef1234567890abcdef" done\\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === undefined || msg.method === undefined) continue;
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: {}, mcpCapabilities: {}, sessionCapabilities: {} }, authMethods: [], agentInfo: { name: 'crashy', title: null, version: '0.0.0' } } }) + '\\n');
      setTimeout(() => { process.exit(1); }, 20);
    }
    // 其余方法（session/new 等）故意不应答：挂起到进程退出，逼出 crash 分类
  }
});
`

beforeAll(async () => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-client-spec-'))
  // 全部 spawn 走共享的真实 subprocess-local 服务（模块级单例，文件级一次性 dispose）
  const real = (await sharedTestSubprocess()).seam
  subprocess = {
    ...real,
    spawn(spec) {
      latestHandle = undefined
      const handle = real.spawn(spec)
      latestHandle = handle
      spawnedHandles.add(handle)
      return handle
    },
  }
})

afterEach(async () => {
  // 兜底拆除：测试自身已 close 的连接靠幂等快速返回
  for (const conn of [...liveConns]) {
    await conn.close().catch(() => {})
    liveConns.delete(conn)
  }
})

afterAll(async () => {
  for (const handle of spawnedHandles) {
    await expect(handle.waitForExit(AbortSignal.timeout(3000))).resolves.toBe(true)
  }
  fs.rmSync(logDir, { recursive: true, force: true })
})

describe('握手（happy / minimal-caps / no-config-options）', () => {
  it('terminal capability is advertised and dispatches all five methods through the real JSON-RPC connection', async () => {
    const command = JSON.stringify(process.execPath)
    const normalScript = JSON.stringify("process.stdout.write('normal-out');process.stderr.write('normal-err')")
    const longScript = JSON.stringify('setInterval(() => {}, 1000)')
    const script = String.raw`
      const sessionId = 'terminal-session'
      let normalId, killedId, promptId
      const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
      const ask = (id, method, params) => send({ id, method: 'terminal/' + method, params: { sessionId, ...params } })
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params, error, result } = JSON.parse(line)
        if (method === 'initialize') {
          process.stderr.write(JSON.stringify(params.clientCapabilities) + '\n')
          send({ id, result: { protocolVersion: 1, agentInfo: { name: 'terminal-agent', version: '1' } } })
        } else if (method === 'session/new') send({ id, result: { sessionId } })
        else if (method === 'session/prompt') {
          promptId = id
          ask(10, 'create', { command: ${command}, args: ['-e', ${normalScript}], outputByteLimit: 128 })
        } else if (id === 11) {
          if (!error) throw new Error('terminal ownership request unexpectedly succeeded')
          process.stderr.write('terminal-ownership-rejected\n')
          ask(12, 'output', { terminalId: normalId })
        } else if (error) throw new Error('unexpected terminal failure: ' + id)
        else if (id === 10) {
          normalId = result.terminalId
          ask(11, 'output', { sessionId: 'wrong-session', terminalId: normalId })
        } else if (id === 12) ask(13, 'wait_for_exit', { terminalId: normalId })
        else if (id === 13) ask(14, 'release', { terminalId: normalId })
        else if (id === 14) ask(15, 'create', { command: ${command}, args: ['-e', ${longScript}], outputByteLimit: 128 })
        else if (id === 15) {
          killedId = result.terminalId
          ask(16, 'kill', { terminalId: killedId })
        } else if (id === 16) ask(17, 'wait_for_exit', { terminalId: killedId })
        else if (id === 17) ask(18, 'output', { terminalId: killedId })
        else if (id === 18) ask(19, 'release', { terminalId: killedId })
        else if (id === 19) send({ id: promptId, result: { stopReason: 'end_turn' } })
      })`
    const terminals = createAcpTerminalHandlers({
      subprocess,
      profileId: 'terminal-profile',
      dshSessionId: 'dsh-terminal',
      cwd: logDir,
      env: {},
    })
    const conn = connectInline(script, { terminalHandlers: terminals })
    await conn.initialize()
    const { sessionId } = await conn.newSession()
    await expect(conn.prompt(sessionId, PROMPT_BLOCKS)).resolves.toMatchObject({ stopReason: 'end_turn' })
    await waitFor(() => conn.stderrLines().some((line) => line.includes('"terminal":true')))
    await waitFor(() => conn.stderrLines().some((line) => line.includes('terminal-ownership-rejected')))
    expect(conn.stderrLines().join('\n')).toContain('"terminal":true')
    await conn.close()
  }, 10_000)

  it('does not treat the edit tool’s internal ACP read as a new model observation', async () => {
    // Same sequence as Devin: a visible read, then another whole-file read
    // and replacement inside edit. Exercise the actual SDK notification order.
    const file = path.join(logDir, 'concurrent.txt')
    fs.writeFileSync(file, 'base')
    const script = String.raw`
      const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
      let id = 1000, turn, sessionId, steps
      function advance() {
        while (steps.length) {
          const step = steps.shift()
          if (step.method) return send({ id: ++id, method: step.method, params: { sessionId, ...step.params } })
          send({ method: 'session/update', params: { sessionId: step.other ?? sessionId, update: step } })
        }
        send({ id: turn, result: { stopReason: 'end_turn' } })
      }
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const msg = JSON.parse(line)
        if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } })
        else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's' } })
        else if (msg.method === 'session/prompt') {
          turn = msg.id
          sessionId = msg.params.sessionId
          steps = JSON.parse(msg.params.prompt[0].text)
          advance()
        } else if (msg.id === id) advance()
      })`
    const outcomes: string[] = []
    const conn = connectInline(script, {
      fileSystemHandlers: createAcpFileSystemHandlers({
        profileId: 'generic',
        audit: (event) => {
          outcomes.push(event.operation + ':' + event.outcome)
        },
      }),
    })
    await conn.initialize()
    const { sessionId } = await conn.newSession()
    const turn = (...steps: unknown[]) => conn.prompt(sessionId, [{ type: 'text', text: JSON.stringify(steps) }])
    const start = (toolCallId: string, kind: string) => ({
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'tool',
      kind,
    })
    const update = (toolCallId: string, status: string) => ({ sessionUpdate: 'tool_call_update', toolCallId, status })
    const read = { method: 'fs/read_text_file', params: { path: file } }
    const write = (content: string) => ({ method: 'fs/write_text_file', params: { path: file, content } })
    await turn(start('r', 'read'), read, update('r', 'completed'))
    fs.writeFileSync(file, 'user')
    await turn(start('a', 'edit'), update('a', 'in_progress'), read, write('lost'), update('a', 'failed'))
    expect(outcomes).toEqual(['read:ok', 'read:ok', 'write:concurrent-change'])
    expect(fs.readFileSync(file, 'utf8')).toBe('user')

    // An overlapping call ending, a foreign session, or ambiguous metadata
    // must not make the last active edit's preparation count as a reread.
    await turn(
      start('a', 'edit'),
      start('b', 'move'),
      update('a', 'completed'),
      { ...update('b', 'completed'), other: 'elsewhere' },
      start('r', 'read'),
      { ...read, params: { path: file, _meta: { toolCallId: 'r', tool_call_id: 'b' } } },
      write('stale'),
      update('b', 'failed'),
      read,
      update('r', 'completed'),
      start('retry', 'edit'),
      read,
      write('user + merged'),
    )
    expect(outcomes.slice(-5)).toEqual(['read:ok', 'write:concurrent-change', 'read:ok', 'read:ok', 'write:ok'])
    expect(fs.readFileSync(file, 'utf8')).toBe('user + merged')
    fs.writeFileSync(file, 'external')
    // Missing terminal updates expire with their prompt owner. An explicit
    // reference to a live read also works alongside a different active edit.
    await turn(read, write('new turn'))
    expect(fs.readFileSync(file, 'utf8')).toBe('new turn')
    fs.writeFileSync(file, 'other')
    await turn(
      start('other-edit', 'delete'),
      start('independent', 'read'),
      { ...read, params: { path: file, _meta: { toolCallId: 'independent' } } },
      update('independent', 'completed'),
      update('other-edit', 'completed'),
      write('other + merged'),
    )
    expect(fs.readFileSync(file, 'utf8')).toBe('other + merged')
    await conn.close()
  }, 10_000)

  it('fs handlers are advertised together and dispatch real ACP file requests', async () => {
    const file = path.join(logDir, 'fs-dispatch.txt')
    fs.writeFileSync(file, 'native-fs')
    const script = `let b='';let sid='fs-session';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);if(!l.trim())continue;const m=JSON.parse(l);if(m.method==='initialize'){process.stderr.write(JSON.stringify(m.params.clientCapabilities)+'\\n');process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentInfo:{name:'fs-agent',version:'1'},agentCapabilities:{}}})+'\\n')}else if(m.method==='session/new'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{sessionId:sid}})+'\\n');setTimeout(()=>{process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:99,method:'fs/read_text_file',params:{sessionId:sid,path:${JSON.stringify(file)}}})+'\\n');process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:100,method:'fs/read_text_file',params:{sessionId:'not-owned',path:${JSON.stringify(file)}}})+'\\n')},5)}else if(m.id===99||m.id===100){process.stderr.write(JSON.stringify(m)+'\\n')}}});setInterval(()=>{},1<<30);`
    const conn = connectInline(script, {
      fileSystemHandlers: {
        readTextFile: async (params) => ({ content: fs.readFileSync(params.path, 'utf8') }),
        writeTextFile: async () => ({}),
      },
    })
    await conn.initialize()
    expect(conn.agentInfo?.name).toBe('fs-agent')
    await conn.newSession()
    await waitFor(() => conn.stderrLines().some((line) => line.includes('native-fs')), 2000)
    expect(
      conn.stderrLines().some((line) => line.includes('"readTextFile":true') && line.includes('"writeTextFile":true')),
    ).toBe(true)
    await waitFor(
      () => conn.stderrLines().some((line) => line.includes('not-owned') || line.includes('owned by this connection')),
      2000,
    )
    expect(conn.stderrLines().some((line) => line.includes('"error"') && line.includes('not-owned'))).toBe(true)
    await conn.close()
    fs.rmSync(file, { force: true })
  }, 10_000)

  it('admits mutations only in a live turn, including after fork and while cancellation awaits a reply', async () => {
    const script = String.raw`
      const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
      const reply = (id, result) => send({ id, result })
      let sessionId, promptId, done, replies
      function probe(finish) {
        done = finish
        replies = []
        send({ id: 101, method: 'fs/write_text_file', params: { sessionId, path: '/unused', content: 'test' } })
        send({ id: 102, method: 'terminal/create', params: { sessionId, command: 'unused', args: [] } })
        send({ id: 103, method: 'session/request_permission', params: {
          sessionId, toolCall: { toolCallId: 'test' }, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }]
        } })
        send({ id: 104, method: 'elicitation/create', params: {
          sessionId, mode: 'form', message: 'Name?', requestedSchema: { type: 'object', properties: {} }
        } })
        send({ id: 105, method: 'fs/read_text_file', params: { sessionId, path: '/unused' } })
        send({ id: 106, method: 'elicitation/create', params: {
          requestId: promptId ?? 0, mode: 'form', message: 'Input?', requestedSchema: { type: 'object', properties: {} }
        } })
      }
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params, result, error } = JSON.parse(line)
        if (method === 'initialize') reply(id, {
          protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, fork: {}, close: {}, delete: {} } }
        })
        if (method === 'session/new' || method === 'session/fork') {
          sessionId = method === 'session/new' ? 'parent' : 'child'
          reply(id, { sessionId })
        }
        if (method === 'session/list') probe(() => reply(id, { sessions: [] }))
        if (method === 'session/close' || method === 'session/delete') {
          sessionId = params.sessionId
          probe(() => reply(id, {}))
        }
        if (method === 'session/prompt') {
          promptId = id
          if (params.prompt[0].text === 'hold') process.stderr.write('holding\n')
          else probe(() => reply(id, { stopReason: 'end_turn' }))
        }
        if (method === 'session/cancel') probe(() => reply(promptId, { stopReason: 'cancelled' }))
        if (!method) {
          replies.push(id + '=' + (error ? 'error' : result.outcome?.outcome ?? result.action ?? 'ok'))
          if (replies.length === 6) {
            process.stderr.write(sessionId + ' ' + replies.sort().join(' ') + '\n')
            done()
          }
        }
      })`
    const handled: string[] = []
    const conn = connectInline(script, {
      fileSystemHandlers: {
        readTextFile: () => ({ content: '' }),
        writeTextFile: () => {
          handled.push('write')
          return {}
        },
      },
      terminalHandlers: {
        createTerminal: async () => {
          handled.push('create')
          return { terminalId: 'test' }
        },
        terminalOutput: async () => ({ output: '', truncated: false }),
        waitForExit: async () => ({}),
        killTerminal: async () => ({}),
        releaseTerminal: async () => ({}),
        dispose: async () => undefined,
      },
      onPermissionRequest: () => {
        handled.push('permission')
        return { outcome: { outcome: 'selected', optionId: 'yes' } }
      },
      onElicitationRequest: (params) => {
        handled.push('sessionId' in params ? 'form' : 'request')
        return { action: 'accept', content: {} }
      },
    })
    await conn.initialize()
    const parent = await conn.newSession()
    await conn.listSessions()
    const { sessionId } = await conn.forkSession(parent.sessionId)
    await conn.listSessions()
    const prompting = conn.prompt(sessionId, [{ type: 'text', text: 'hold' }])
    await waitFor(() => conn.stderrLines().includes('holding'))
    await conn.cancel(sessionId)
    await expect(prompting).resolves.toMatchObject({ stopReason: 'cancelled' })
    await conn.prompt(sessionId, PROMPT_BLOCKS)
    await conn.listSessions()
    await conn.closeSession(parent.sessionId)
    await conn.deleteSession(sessionId)
    await waitFor(() => conn.stderrLines().filter((line) => line.includes('101=')).length === 7)
    const idle = '101=error 102=error 103=cancelled 104=decline'
    const setup = idle + ' 105=ok 106=decline'
    const denied = idle + ' 105=error 106=decline'
    expect(conn.stderrLines().filter((line) => line.includes('101='))).toEqual([
      'parent ' + setup,
      'child ' + setup,
      'child ' + denied,
      'child 101=ok 102=ok 103=selected 104=accept 105=ok 106=accept',
      'child ' + denied,
      'parent ' + denied,
      'child ' + denied,
    ])
    expect(handled.sort()).toEqual(['create', 'form', 'permission', 'request', 'write'])
  })

  it('discards a pending approval that arrives during a new turn of the same session', async () => {
    const script = String.raw`
      const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
      let first = true, nextId
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, result } = JSON.parse(line)
        if (method === 'initialize') send({ id, result: { protocolVersion: 1 } })
        if (method === 'session/new') send({ id, result: { sessionId: 'one' } })
        if (method === 'session/prompt') {
          if (first) {
            first = false
            send({ id: 94, method: 'session/request_permission', params: {
              sessionId: 'one', toolCall: { toolCallId: 'old' }, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }]
            } })
            send({ id, result: { stopReason: 'end_turn' } })
          } else {
            nextId = id
            process.stderr.write('next\n')
          }
        }
        if (!method && id === 94) {
          process.stderr.write('previous=' + result.outcome.outcome + '\n')
          send({ id: nextId, result: { stopReason: 'end_turn' } })
        }
      })`
    const approval = Promise.withResolvers<acp.RequestPermissionResponse>()
    const handler = vi.fn(() => approval.promise)
    const conn = connectInline(script, { onPermissionRequest: handler })
    await conn.initialize()
    const { sessionId } = await conn.newSession()
    await conn.prompt(sessionId, PROMPT_BLOCKS)
    expect(handler).toHaveBeenCalledOnce()
    const next = conn.prompt(sessionId, PROMPT_BLOCKS)
    await waitFor(() => conn.stderrLines().includes('next'))
    const stage = conn.diagnosticWaitStage(sessionId)
    approval.resolve({ outcome: { outcome: 'selected', optionId: 'yes' } })
    await next
    await waitFor(() => conn.stderrLines().some((line) => line.startsWith('previous=')))
    expect(conn.stderrLines()).toContain('previous=cancelled')
    expect(stage).toBe('agent')
  })

  it('closes Host-operation admission at terminal response, allows restore reads, and keeps existing terminal cleanup usable', async () => {
    const file = path.join(logDir, 'cancel-generation.txt')
    fs.writeFileSync(file, 'active-generation')
    const script = `let b='';let sid='cancel-boundary-session';let loadReplies=0;let cancelCount=0;let terminalId='';let loadId;let promptId;const send=(m)=>process.stdout.write(JSON.stringify(m)+'\\n');const ask=(id,method,params)=>send({jsonrpc:'2.0',id,method,params});const note=(id,m)=>process.stderr.write('reply:'+id+':'+(m.error?'error':'ok')+'\\n');process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);if(!l.trim())continue;const m=JSON.parse(l);if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentInfo:{name:'cancel-boundary',version:'1'},agentCapabilities:{}}});else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:sid}});else if(m.method==='session/load'){loadId=m.id;ask(90,'fs/read_text_file',{sessionId:sid,path:${JSON.stringify(file)}});ask(92,'terminal/create',{sessionId:sid,command:'noop',args:[],outputByteLimit:128})}else if(m.id===90||m.id===92){note(m.id,m);loadReplies++;if(loadReplies===2)send({jsonrpc:'2.0',id:loadId,result:{sessionId:sid}})}else if(m.method==='session/prompt'){promptId=m.id;ask(110,'fs/read_text_file',{sessionId:sid,path:${JSON.stringify(file)}});ask(111,'fs/write_text_file',{sessionId:sid,path:${JSON.stringify(file)},content:'active-write'});ask(112,'terminal/create',{sessionId:sid,command:'noop',args:[],outputByteLimit:128})}else if(m.id===110||m.id===111||m.id===112){note(m.id,m);if(m.id===112&&!m.error)terminalId=m.result.terminalId;if(m.id===112)send({jsonrpc:'2.0',id:promptId,result:{stopReason:'end_turn'}})}else if(m.method==='session/cancel'){cancelCount++;if(cancelCount===1){ask(101,'fs/read_text_file',{sessionId:sid,path:${JSON.stringify(file)}});ask(102,'fs/write_text_file',{sessionId:sid,path:${JSON.stringify(file)},content:'late-write'});ask(103,'terminal/create',{sessionId:sid,command:'noop',args:[],outputByteLimit:128})}else{ask(201,'fs/read_text_file',{sessionId:sid,path:${JSON.stringify(file)}});ask(202,'fs/write_text_file',{sessionId:sid,path:${JSON.stringify(file)},content:'late-write'});ask(203,'terminal/create',{sessionId:sid,command:'noop',args:[],outputByteLimit:128});ask(204,'terminal/output',{sessionId:sid,terminalId});ask(205,'terminal/wait_for_exit',{sessionId:sid,terminalId});ask(206,'terminal/kill',{sessionId:sid,terminalId});ask(207,'terminal/release',{sessionId:sid,terminalId})}}else if([92,101,102,103,201,202,203,204,205,206,207].includes(m.id)){note(m.id,m)}}});setInterval(()=>{},1<<30);`
    const handled: string[] = []
    const promptReadGate = Promise.withResolvers<void>()
    let deferPromptRead = false
    const conn = connectInline(script, {
      fileSystemHandlers: {
        readTextFile: async (params) => {
          handled.push('read')
          expect(conn.diagnosticWaitStage(params.sessionId)).toBe(deferPromptRead ? 'tool' : 'reconnect')
          if (deferPromptRead) await promptReadGate.promise
          return { content: fs.readFileSync(params.path, 'utf8') }
        },
        writeTextFile: async (params) => {
          handled.push('write')
          fs.writeFileSync(params.path, params.content)
          return {}
        },
      },
      terminalHandlers: {
        createTerminal: async () => {
          handled.push('create')
          return { terminalId: 'terminal-cancel-boundary' }
        },
        terminalOutput: async () => ({ output: '', truncated: false }),
        waitForExit: async () => ({ exitCode: 0, signal: null }),
        killTerminal: async () => ({}),
        releaseTerminal: async () => ({}),
        dispose: async () => undefined,
      },
    })
    await conn.initialize()
    const session = await conn.newSession()
    await conn.loadSession(session.sessionId)
    await waitFor(() => conn.stderrLines().some((line) => line.includes('reply:90:ok')))
    await waitFor(() => conn.stderrLines().some((line) => line.includes('reply:92:error')))
    await conn.cancel(session.sessionId)
    await waitFor(() =>
      [101, 102, 103].every((id) => conn.stderrLines().some((line) => line.includes(`reply:${String(id)}:error`))),
    )

    deferPromptRead = true
    let promptResolved = false
    const prompting = conn.prompt(session.sessionId, PROMPT_BLOCKS).then(() => {
      promptResolved = true
    })
    await waitFor(() => conn.stderrLines().includes('reply:112:ok'))
    await sleep(10)
    expect(promptResolved).toBe(false)
    expect(conn.diagnosticWaitStage(session.sessionId)).toBe('tool')
    expect(conn.diagnosticWaitStage('other-session')).toBeUndefined()
    promptReadGate.resolve()
    await prompting
    expect(promptResolved).toBe(true)
    expect(conn.diagnosticWaitStage(session.sessionId)).toBeUndefined()
    await waitFor(() => conn.stderrLines().includes('reply:110:ok'))
    expect(conn.stderrLines()).toContain('reply:110:ok')
    expect(conn.stderrLines()).toContain('reply:111:ok')
    expect(conn.stderrLines()).toContain('reply:112:ok')
    await conn.cancel(session.sessionId)
    await waitFor(() =>
      [201, 202, 203, 204, 205, 206, 207].every((id) =>
        conn.stderrLines().some((line) => line.includes(`reply:${String(id)}:`)),
      ),
    )
    for (const id of [201, 202, 203]) expect(conn.stderrLines()).toContain(`reply:${String(id)}:error`)
    for (const id of [204, 205, 206, 207]) expect(conn.stderrLines()).toContain(`reply:${String(id)}:ok`)
    expect(handled).toEqual(['read', 'read', 'write', 'create'])
    expect(fs.readFileSync(file, 'utf8')).toBe('active-write')
    await conn.close()
    fs.rmSync(file, { force: true })
  }, 10_000)

  it('retires a closing connection immediately and still reaps the child if capability cleanup fails', async () => {
    const warn = vi.fn()
    const dispose = vi.fn().mockImplementationOnce(() => {
      throw new Error('sensitive file name')
    })
    const terminalCleanup = Promise.withResolvers<void>()
    const { conn } = connectMock('happy', {
      conn: {
        onProcessWarn: warn,
        fileSystemHandlers: { readTextFile: () => ({ content: '' }), writeTextFile: () => ({}), dispose },
        terminalHandlers: {
          createTerminal: async () => ({ terminalId: 'test' }),
          terminalOutput: async () => ({ output: '', truncated: false }),
          waitForExit: async () => ({}),
          killTerminal: async () => ({}),
          releaseTerminal: async () => ({}),
          dispose: () => terminalCleanup.promise,
        },
      },
    })
    await conn.initialize()
    try {
      const closing = conn.close()
      expect(conn.close()).toBe(closing)
      expect(conn.isClosed).toBe(true)
      expect(conn.isTransportAvailable).toBe(false)
      await expect(conn.newSession()).rejects.toThrow('connection is closed')
      terminalCleanup.reject(new Error('sensitive terminal output'))
      await closing
      await expectStopped(conn)
      expect(dispose).toHaveBeenCalledOnce()
      expect(warn).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive')
    } finally {
      terminalCleanup.resolve()
    }
  })

  it('reconnect creates a fresh FS lifecycle lease after the previous connection closes', async () => {
    const file = path.join(logDir, 'fs-reconnect.txt')
    fs.writeFileSync(file, 'reconnected')
    const script = `let b='';let sid='reconnect-session';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);if(!l.trim())continue;const m=JSON.parse(l);if(m.method==='initialize'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentInfo:{name:'fs-reconnect',version:'1'},agentCapabilities:{}}})+'\\n')}else if(m.method==='session/new'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{sessionId:sid}})+'\\n');setTimeout(()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:99,method:'fs/read_text_file',params:{sessionId:sid,path:${JSON.stringify(file)}}})+'\\n'),5)}else if(m.id===99){process.stderr.write(JSON.stringify(m)+'\\n')}}});setInterval(()=>{},1<<30);`
    const handlers = () => ({
      readTextFile: async (params: { path: string }) => ({ content: fs.readFileSync(params.path, 'utf8') }),
      writeTextFile: async () => ({}),
    })
    const first = connectInline(script, { fileSystemHandlers: handlers() })
    await first.initialize()
    await first.newSession()
    await first.close()
    const second = connectInline(script, { fileSystemHandlers: handlers() })
    await second.initialize()
    await second.newSession()
    await waitFor(() => second.stderrLines().some((line) => line.includes('reconnected')))
    expect(second.stderrLines().some((line) => line.includes('"content":"reconnected"'))).toBe(true)
    await second.close()
    fs.rmSync(file, { force: true })
  }, 10_000)
  it('仅在接线 elicitation handler 时广告 form 能力，不广告 URL', async () => {
    const script = `let b=''; process.stdin.on('data', d => { b += d; let i; while ((i=b.indexOf('\\n')) >= 0) { const line=b.slice(0,i); b=b.slice(i+1); if (!line.trim()) continue; const m=JSON.parse(line); if (m.method === 'initialize') { process.stderr.write(JSON.stringify(m.params.clientCapabilities)+'\\n'); process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentInfo:{name:'cap-test',version:'1'},agentCapabilities:{}}})+'\\n'); } } }); setInterval(()=>{}, 1<<30);`
    const withHandler = connectInline(script, { onElicitationRequest: () => ({ action: 'cancel' }) })
    await withHandler.initialize()
    const advertised = withHandler.stderrLines().join('')
    expect(advertised).toContain('"form":{}')
    expect(advertised).not.toContain('"url"')
    await withHandler.close()
    const withoutHandler = connectInline(script)
    await withoutHandler.initialize()
    expect(withoutHandler.stderrLines().join('')).not.toContain('elicitation')
    await withoutHandler.close()
  }, 10_000)

  it('elicitation/create 的 sessionId 必须属于当前连接；wrong-session fail closed', async () => {
    const script = `let b=''; process.stdin.on('data', d => { b += d; let i; while ((i=b.indexOf('\\n')) >= 0) { const line=b.slice(0,i); b=b.slice(i+1); if (!line.trim()) continue; const m=JSON.parse(line); if (m.method === 'initialize') { process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentInfo:{name:'elicitation-owner',version:'1'},agentCapabilities:{}}})+'\\n'); } else if (m.method === 'session/new') { process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{sessionId:'owned-session'}})+'\\n'); setTimeout(() => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:99,method:'elicitation/create',params:{sessionId:'other-session',elicitationId:'wrong-1',message:'wrong owner',mode:'url',url:'https://example.com/continue'}})+'\\n'), 5); } else if (m.id === 99) process.stderr.write(JSON.stringify(m)+'\\n'); } }); setInterval(()=>{}, 1<<30);`
    const handler = vi.fn(() => ({ action: 'accept' as const, content: {} }))
    const conn = connectInline(script, { onElicitationRequest: handler })
    await conn.initialize()
    await conn.newSession()
    await waitFor(() => conn.stderrLines().some((line) => line.includes('"action":"decline"')), 2_000)
    expect(handler).not.toHaveBeenCalled()
    await conn.close()
  }, 10_000)
  it('happy：initialize 记录 agentInfo/capabilities/authMethods，重复调用幂等', async () => {
    const { conn } = connectMock('happy')
    const init = await conn.initialize()
    expect(init.protocolVersion).toBe(1)
    expect(conn.agentInfo?.name).toBe('dsh-mock-acp-agent')
    expect(conn.agentCapabilities?.loadSession).toBe(true)
    expect(conn.agentCapabilities?.promptCapabilities?.image).toBe(true)
    expect(conn.authMethods).toEqual([])
    await expect(conn.initialize()).resolves.toBe(init)
  })

  it('happy：newSession 返回 modes + configOptions', async () => {
    const { conn } = connectMock('happy')
    await conn.initialize()
    const session = await conn.newSession()
    expect(session.sessionId).toBe('mock-session-1')
    expect(session.modes?.availableModes.map((m) => m.id)).toEqual(['accept-edits', 'smart', 'ask', 'plan', 'bypass'])
    expect(session.configOptions?.map((o) => o.id)).toEqual(['mode', 'model'])
  })

  it('rejects missing, malformed or reused session identities before granting setup reads', async () => {
    const script = String.raw`
      const ids = [undefined, 7, ' ', 'valid', 'valid']
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params } = JSON.parse(line)
        const result = method === 'initialize'
          ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } }
          : method === 'session/new' ? { sessionId: ids.shift() }
          : method === 'session/fork' ? { sessionId: params.sessionId }
          : { stopReason: 'end_turn' }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
      })`
    const conn = connectInline(script)
    await conn.initialize()
    for (let i = 0; i < 3; i++) await expect(conn.newSession()).rejects.toMatchObject({ kind: 'protocol-error' })
    const { sessionId } = await conn.newSession()
    await expect(conn.newSession()).rejects.toMatchObject({ kind: 'protocol-error' })
    await expect(conn.forkSession('historical')).rejects.toMatchObject({ kind: 'protocol-error' })
    await expect(conn.prompt(sessionId, PROMPT_BLOCKS)).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('forwards caller-supplied MCP definitions to session setup without invoking authenticate', async () => {
    const script = `
      const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line)
        if (id === undefined || !method) return
        process.stderr.write('request=' + JSON.stringify({ method, mcpServers: params?.mcpServers }) + '\\n')
        if (method === 'initialize') return send(id, {
          protocolVersion: 1,
          agentInfo: { name: 'mcp-forward', version: '1' },
          agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, fork: {} } },
        })
        if (method === 'authenticate') throw new Error('authenticate must not be called')
        send(id, { sessionId: method === 'session/fork' ? 'child' : 'session-1' })
      })
    `
    const conn = connectInline(script)
    const server: acp.McpServer = { type: 'http', name: 'remote', url: 'https://example.invalid/mcp', headers: [] }
    await conn.initialize()
    await conn.newSession({ mcpServers: [server] })
    await conn.loadSession('session-1', { mcpServers: [server] })
    await conn.resumeSession('session-1', { mcpServers: [server] })
    await conn.forkSession('session-1', { mcpServers: [server] })
    const requests = () => conn.stderrLines().filter((line) => line.startsWith('request='))
    await waitFor(() => requests().length >= 5, 2_000)
    expect(requests().map((line) => JSON.parse(line.slice('request='.length)))).toEqual([
      { method: 'initialize' },
      ...['session/new', 'session/load', 'session/resume', 'session/fork'].map((method) => ({
        method,
        mcpServers: [server],
      })),
    ])
  }, 10_000)

  it('minimal-caps：最小能力握手正常；未声明的 loadSession 分类为 protocol-error，连接仍可用', async () => {
    const { conn } = connectMock('minimal-caps')
    const init = await conn.initialize()
    expect(init.protocolVersion).toBe(1)
    expect(init.agentCapabilities?.loadSession).toBe(false)
    const session = await conn.newSession()
    expect(session.modes).toBeUndefined()
    expect(session.configOptions).toBeUndefined()

    const err = await expectReject(conn.loadSession('mock-session-1'))
    expect(err).toBeInstanceOf(AcpClientError)
    const acpErr = err as AcpClientError
    expect(acpErr.kind).toBe('protocol-error')
    expect(acpErr.message).toContain('-32601')

    const resp = await conn.prompt(session.sessionId, PROMPT_BLOCKS)
    expect(resp.stopReason).toBe('end_turn')
  })

  it('no-config-options：握手正常，session/new 无 configOptions（有 modes）', async () => {
    const { conn } = connectMock('no-config-options')
    await conn.initialize()
    const session = await conn.newSession()
    expect(session.modes?.currentModeId).toBe('accept-edits')
    expect(session.configOptions).toBeUndefined()
  })

  it.each([false, true])('identified plans (%s) do not enable Claude draft subagents', async (enabled) => {
    const { conn, logPath } = connectMock('happy', { conn: enabled ? { enablePlanUpdates: true } : {} })
    await conn.initialize()
    const log = fs.readFileSync(logPath, 'utf8')
    expect(log).toContain('initialize identifiedPlans=' + String(enabled))
    expect(log).toContain('initialize nativeSubagentSessions=false')
  })

  it('uses only public SDK methods with the Claude draft enabled', async () => {
    const app = acp.client()
    const publicOnly = new Proxy(app, {
      get(target, key) {
        if (key === 'builder') return undefined
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const client = vi.spyOn(acp, 'client').mockReturnValueOnce(publicOnly)
    try {
      const { conn, logPath } = connectMock('happy', {
        conn: { enableClaudeDraftSubagents: true },
        env: { MOCK_EMIT_NATIVE_SUBAGENT: '1' },
      })
      await conn.initialize()
      const { sessionId } = await conn.newSession()
      const updates: string[] = []
      const response = await conn.prompt(sessionId, PROMPT_BLOCKS, (n) =>
        updates.push(n.sessionId + ':' + n.update.sessionUpdate),
      )
      expect(response.stopReason).toBe('end_turn')
      expect(updates).toEqual([
        sessionId + ':subagent_spawned',
        sessionId + '-child-1:agent_message_chunk',
        sessionId + ':subagent_state_update',
        sessionId + ':agent_message_chunk',
      ])
      expect(fs.readFileSync(logPath, 'utf8')).toContain('initialize nativeSubagentSessions=true')
    } finally {
      client.mockRestore()
    }
  })
})

describe('prompt 流与 typed 方法', () => {
  it('revalidates the selected model after draining Host work and before either input crosses the wire', async () => {
    const { conn, logPath } = connectMock('happy', { env: { MOCK_STEERING: 'atomic' } })
    await conn.initialize()
    const { sessionId } = await conn.newSession()
    const mismatch = new Error('model changed since input was admitted')
    let actual = 'a'
    const check = () => {
      if (actual !== 'a') throw mismatch
    }
    const input = conn.prompt(sessionId, PROMPT_BLOCKS, undefined, { beforeDispatch: check })
    actual = 'b'
    await expect(input).rejects.toBe(mismatch)
    await expect(conn.steer(sessionId, PROMPT_BLOCKS, check)).rejects.toMatchObject({ remoteRequestSent: false })
    const rejected = fs.readFileSync(logPath, 'utf8')
    expect(rejected).not.toContain('--> session/prompt ')
    expect(rejected).not.toContain('--> _session/steering ')
    actual = 'a'
    await conn.prompt(sessionId, PROMPT_BLOCKS, undefined, { beforeDispatch: check })
    expect(fs.readFileSync(logPath, 'utf8').match(/--> session\/prompt /g)).toHaveLength(1)
  })

  it('rejects a malformed stop reason on the wire', async () => {
    const conn = connectInline(String.raw`
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method } = JSON.parse(line)
        const result = method === 'initialize' ? { protocolVersion: 1 }
          : method === 'session/new' ? { sessionId: 's' } : { stopReason: { invalid: true } }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
      })`)
    await conn.initialize()
    const { sessionId } = await conn.newSession()
    await expect(conn.prompt(sessionId, PROMPT_BLOCKS)).rejects.toMatchObject({ kind: 'protocol-error' })
  })

  it('happy：prompt 经 onUpdate 回调流出完整 turn 序列，stopReason=end_turn', async () => {
    const { conn } = connectMock('happy')
    await conn.initialize()
    const session = await conn.newSession()
    const updates: AcpSessionNotification[] = []
    const resp = await conn.prompt(session.sessionId, PROMPT_BLOCKS, (n) => updates.push(n))
    expect(resp.stopReason).toBe('end_turn')
    // 通知分发可能略滞后于响应，先等齐再断言顺序
    await waitFor(() => updates.length === HAPPY_TURN_KINDS.length)
    expect(updates.map((u) => u.update.sessionUpdate)).toEqual(HAPPY_TURN_KINDS)
    const texts = updates.flatMap((n) => {
      const u = n.update
      return u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text' ? [u.content.text] : []
    })
    expect(texts.join('')).toBe('Hello, mock world.')
  })

  it.each(['burst', 'cancel', 'eof'] as const)(
    'preserves Claude child notification order through %s',
    async (scenario) => {
      const seen: string[] = []
      const script = String.raw`
        const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
        const update = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } })
        const text = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } }
        const spawn = { sessionUpdate: 'subagent_spawned', subagentSessionId: 'c', name: 'worker', task: 'test', capabilities: {} }
        const done = state => update('p', { sessionUpdate: 'subagent_state_update', subagentSessionId: 'c', state })
        let promptId
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
          const { id, method, params } = JSON.parse(line)
          if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } })
          if (method === 'session/new') return send({ id, result: { sessionId: 'p' } })
          if (method === 'session/cancel') {
            done('cancelled')
            return send({ id: promptId, result: { stopReason: 'cancelled' } })
          }
          if (method !== 'session/prompt') return
          promptId = id
          const scenario = params.prompt[0].text
          if (scenario === 'burst') {
            // No inbound method collision, malformed envelope or request can announce a child.
            const forged = { sessionId: 'p', update: spawn }
            send({ method: '_adapter/claude-draft', params: forged })
            send({ method: 'session/update', jsonrpc: '1.0', params: forged })
            send({ method: 'session/update', id: 50, params: forged })
          }
          update('p', spawn)
          const count = scenario === 'burst' ? 256 : 1
          for (let i = 0; i < count; i++) update('c', text)
          if (scenario === 'cancel') return
          done('completed')
          update('p', text)
          // Windows can keep the pipe open while readline still owns stdin.
          // Flush the final notification and exit without answering the prompt.
          if (scenario === 'eof') return process.stdout.end(() => process.exit(0))
          send({ id, result: { stopReason: 'end_turn' } })
        })
      `
      const conn = connectInline(script, {
        enableClaudeDraftSubagents: true,
        onSessionUpdate: ({ sessionId, update }) =>
          seen.push(
            sessionId + ':' + (update.sessionUpdate === 'subagent_state_update' ? update.state : update.sessionUpdate),
          ),
      })
      await conn.initialize()
      const { sessionId } = await conn.newSession()
      const pending = conn.prompt(sessionId, [{ type: 'text', text: scenario }])
      if (scenario === 'cancel') {
        await waitFor(() => seen.includes('c:agent_message_chunk'))
        await conn.cancel(sessionId)
        await expect(pending).resolves.toMatchObject({ stopReason: 'cancelled' })
        expect(conn.isTransportAvailable).toBe(true)
      } else if (scenario === 'eof') {
        await expect(pending).rejects.toMatchObject({ code: 'ACP_CRASH' })
      } else {
        await expect(pending).resolves.toMatchObject({ stopReason: 'end_turn' })
      }
      expect(seen).toEqual([
        'p:subagent_spawned',
        ...Array(scenario === 'burst' ? 256 : 1).fill('c:agent_message_chunk'),
        ...(scenario === 'cancel' ? ['p:cancelled'] : ['p:completed', 'p:agent_message_chunk']),
      ])
    },
  )

  it('happy：setConfigOption / setMode / listSessions / loadSession typed 方法', async () => {
    const all: AcpSessionNotification[] = []
    const { conn } = connectMock('happy', { conn: { onSessionUpdate: (n) => all.push(n) } })
    await conn.initialize()
    const session = await conn.newSession()
    // 响应前的 preamble 推送（config_option_update + current_mode_update，对齐 devin 实测）
    await waitFor(() => all.length >= 2)
    expect(all.slice(0, 2).map((n) => n.update.sessionUpdate)).toEqual(['config_option_update', 'current_mode_update'])

    const setResp = await conn.setConfigOption(session.sessionId, 'model', 'mock-model-b')
    expect(setResp.configOptions.find((o) => o.id === 'model')?.currentValue).toBe('mock-model-b')

    await conn.setMode(session.sessionId, 'plan')
    await waitFor(() =>
      all.some((n) => n.update.sessionUpdate === 'current_mode_update' && n.update.currentModeId === 'plan'),
    )

    const list = await conn.listSessions({ cwd: logDir })
    expect(list.sessions.map((s) => s.sessionId)).toEqual(['mock-session-1'])

    const before = all.length
    await conn.loadSession(session.sessionId)
    await waitFor(() => all.length >= before + 6)
    expect(all.slice(before, before + 6).map((n) => n.update.sessionUpdate)).toEqual([
      'user_message_chunk',
      'agent_message_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'plan',
    ])
  })

  it('隔离 session/update listener 异常，并以脱敏的一次性诊断继续通知其他 listener', async () => {
    const updates: AcpSessionNotification[] = []
    const warnings: string[] = []
    const { conn } = connectMock('happy', {
      conn: {
        onProcessWarn: (message) => warnings.push(message),
        onSessionUpdate: (notification) => {
          if (notification.update.sessionUpdate === 'agent_message_chunk') {
            throw new Error('secret=do-not-log prompt text')
          }
        },
      },
    })
    await conn.initialize()
    const session = await conn.newSession()
    await conn.prompt(session.sessionId, PROMPT_BLOCKS, (notification) => updates.push(notification))
    expect(updates.some((notification) => notification.update.sessionUpdate === 'agent_message_chunk')).toBe(true)
    expect(warnings).toEqual(['ACP session/update listener failed; subsequent listeners were still notified'])
    expect(warnings.join(' ')).not.toContain('do-not-log')
  })

  it('session/resume：恢复已有会话且不回放历史 update', async () => {
    const updates: AcpSessionNotification[] = []
    const { conn } = connectMock('happy', {
      env: { MOCK_ADVERTISE_RESUME: '1' },
      conn: { onSessionUpdate: (notification) => updates.push(notification) },
    })
    const initialized = await conn.initialize()
    expect(initialized.agentCapabilities?.sessionCapabilities?.resume).toEqual({})
    const session = await conn.newSession()
    await waitFor(() => updates.length >= 2)
    expect(conn.diagnosticWaitStage(session.sessionId)).toBeUndefined()
    const before = updates.length

    const resumed = await conn.resumeSession(session.sessionId)

    expect(resumed.modes?.currentModeId).toBe('accept-edits')
    expect(resumed.configOptions?.find((option) => option.id === 'model')?.currentValue).toBe('mock-model-a')
    expect(updates).toHaveLength(before)
  })

  it('preserves standard cursor updates through the pinned SDK router', async () => {
    const script = `const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});if(m.method==='session/new'){send({jsonrpc:'2.0',id:m.id,result:{sessionId:'cursor-session'}});send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'cursor-session',update:{sessionUpdate:'cursor_update',cursorId:'cursor-a',capabilities:{fork:{}},anchor:{type:'agent_message',messageId:'answer-a',position:'after'}}}})}});`
    const updates: AcpSessionNotification[] = []
    const conn = connectInline(script, { onSessionUpdate: (update) => updates.push(update) })
    await conn.initialize()
    await conn.newSession()
    await waitFor(() => updates.some((update) => update.update.sessionUpdate === 'cursor_update'))
    expect(updates.find((update) => update.update.sessionUpdate === 'cursor_update')?.update).toMatchObject({
      cursorId: 'cursor-a',
      anchor: { messageId: 'answer-a' },
    })
  })

  it('session/fork：仅在广告能力时调用 typed unstable method，并登记新 session', async () => {
    const { conn, logPath } = connectMock('happy', { env: { MOCK_ADVERTISE_FORK: '1' } })
    const initialized = await conn.initialize()
    expect(initialized.agentCapabilities?.sessionCapabilities?.fork).toEqual({})
    const parent = await conn.newSession()
    const forked = await conn.forkSession(parent.sessionId, { cwd: logDir })
    expect(forked.sessionId).toBe('mock-session-2')
    expect(forked.configOptions?.find((option) => option.id === 'model')?.currentValue).toBe('mock-model-a')
    expect(fs.readFileSync(logPath, 'utf8')).toContain('session/fork parent=mock-session-1 child=mock-session-2')
  })

  it('cancels a streaming turn and accepts another prompt on the same connection', async () => {
    const { conn, logPath } = connectMock('happy', { env: { MOCK_STEP_DELAY_MS: '50' } })
    await conn.initialize()
    const session = await conn.newSession()
    const updates: AcpSessionNotification[] = []
    const promptPromise = conn.prompt(session.sessionId, PROMPT_BLOCKS, (n) => updates.push(n))
    await waitFor(() => updates.length >= 2)
    expect(conn.diagnosticWaitStage(session.sessionId)).toBe('agent')
    await conn.cancel(session.sessionId)
    const resp = await promptPromise
    expect(resp.stopReason).toBe('cancelled')
    expect(updates.length).toBeLessThan(HAPPY_TURN_KINDS.length)
    expect(fs.readFileSync(logPath, 'utf8')).toContain('session/cancel sessionId=mock-session-1 turnActive=true')
    expect(conn.poisonedBy).toBeUndefined()
    await expect(conn.prompt(session.sessionId, PROMPT_BLOCKS)).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('permission-flow：未接审批桥时默认 fail closed（回 cancelled）', async () => {
    const { conn, logPath } = connectMock('permission-flow')
    await conn.initialize()
    const session = await conn.newSession()
    const resp = await conn.prompt(session.sessionId, PROMPT_BLOCKS)
    expect(resp.stopReason).toBe('cancelled')
    expect(fs.readFileSync(logPath, 'utf8')).toContain('permission outcome=cancelled')
  })

  it('permission-flow：onPermissionRequest 选择 allow_once → turn 完成', async () => {
    const { conn, logPath } = connectMock('permission-flow', {
      conn: {
        onPermissionRequest: (params) => {
          expect(conn.diagnosticWaitStage(params.sessionId)).toBe('permission')
          const allow = params.options.find((o) => o.kind === 'allow_once')
          return { outcome: { outcome: 'selected', optionId: allow?.optionId ?? '' } }
        },
      },
    })
    await conn.initialize()
    const session = await conn.newSession()
    const resp = await conn.prompt(session.sessionId, PROMPT_BLOCKS)
    expect(resp.stopReason).toBe('end_turn')
    expect(fs.readFileSync(logPath, 'utf8')).toContain('permission outcome=selected optionId=allow_once')
  })

  it('permission request 在 initialize/idle 或 wrong-session 时 fail closed，且不调用宿主审批', async () => {
    const script = `let b='';let initId;let sessionSeq=0;let promptId;const send=(m)=>process.stdout.write(JSON.stringify(m)+'\\n');const permission=(id,sessionId)=>send({jsonrpc:'2.0',id,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'call-'+id,title:'Run command',kind:'execute',status:'pending',rawInput:{command:'echo ok'}},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}});process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);if(!l.trim())continue;const m=JSON.parse(l);if(m.method==='initialize'){initId=m.id;permission(90,'before-session')}else if(m.id===90){process.stderr.write('initialize-permission='+m.result.outcome.outcome+'\\n');send({jsonrpc:'2.0',id:initId,result:{protocolVersion:1,agentInfo:{name:'permission-owner',version:'1'},agentCapabilities:{}}})}else if(m.method==='session/new'){sessionSeq+=1;const sid='owned-session-'+sessionSeq;send({jsonrpc:'2.0',id:m.id,result:{sessionId:sid}});if(sessionSeq===1)setTimeout(()=>permission(91,sid),20)}else if(m.id===91){process.stderr.write('idle-permission='+m.result.outcome.outcome+'\\n');permission(92,'other-session')}else if(m.id===92){process.stderr.write('wrong-permission='+m.result.outcome.outcome+'\\n')}else if(m.method==='session/prompt'){promptId=m.id;permission(93,'owned-session-2')}else if(m.id===93){process.stderr.write('other-active-session-permission='+m.result.outcome.outcome+'\\n');send({jsonrpc:'2.0',id:promptId,result:{stopReason:'end_turn'}})}}});setInterval(()=>{},1<<30);`
    const handler = vi.fn(() => ({ outcome: { outcome: 'selected' as const, optionId: 'allow' } }))
    const conn = connectInline(script, { onPermissionRequest: handler })

    await conn.initialize()
    const first = await conn.newSession()
    await waitFor(() => conn.stderrLines().some((line) => line.includes('wrong-permission=cancelled')), 2_000)
    await conn.newSession()
    await expect(conn.prompt(first.sessionId, PROMPT_BLOCKS)).resolves.toMatchObject({ stopReason: 'end_turn' })
    await waitFor(
      () => conn.stderrLines().some((line) => line.includes('other-active-session-permission=cancelled')),
      2_000,
    )

    expect(conn.stderrLines().join('\n')).toContain('initialize-permission=cancelled')
    expect(conn.stderrLines().join('\n')).toContain('idle-permission=cancelled')
    expect(conn.stderrLines().join('\n')).toContain('other-active-session-permission=cancelled')
    expect(handler).not.toHaveBeenCalled()
  }, 10_000)
})

describe('Codex quota windows', () => {
  const codex = '@agentclientprotocol/codex-acp'
  const weekly = { meterId: 'primary', status: 'exceeded', window: 'P7D', resetsAt: '2030-01-09T02:00:00.000Z' }
  const short = {
    ...weekly,
    meterId: 'secondary',
    window: 'PT5H',
    resetsAt: '2030-01-04T10:42:00.000Z',
    usedPercent: 106,
  }
  const pool = { poolId: 'plan', state: 'exhausted', meters: [weekly, short] }
  const snapshot = (...pools: acp.QuotaPool[]) => ({ method: 'quota/status_update', params: { pools } })
  const data = { poolId: pool.poolId, meterId: weekly.meterId, resetsAt: weekly.resetsAt }

  async function connect(name = codex, quota = true) {
    const init = {
      protocolVersion: 1,
      agentInfo: { name, version: '2.16.1' },
      agentCapabilities: quota ? { quota: {} } : {},
    }
    const conn = connectInline(`
      const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }))
      require('node:readline').createInterface({input: process.stdin}).on('line', line => {
        const { id, method, params } = JSON.parse(line)
        if (method === 'initialize') return send({ id, result: ${JSON.stringify(init)} })
        if (method !== 'session/prompt') throw Error('unexpected RPC ' + method)
        const { updates, error } = JSON.parse(params.prompt[0].text)
        updates.forEach(send)
        send({ id, error })
      })
    `)
    await conn.initialize()
    return (updates: unknown[], details: unknown = data, code = -32003, session = 'session') => {
      const text = JSON.stringify({ updates, error: { code, message: 'Usage limit reached.', data: details } })
      return expectReject(conn.prompt(session, [{ type: 'text', text }])) as Promise<AcpClientError>
    }
  }

  it('matches opaque IDs and the reset, even for reversed windows or a model-specific replacement', async () => {
    const reject = await connect()
    const current = snapshot({ ...pool, label: 'private label' })
    const err = await reject([current])
    expect(err).toMatchObject({ code: 'ACP_RESOURCE_EXHAUSTED', quotaWindow: 'P7D' })
    expect(JSON.stringify(err)).not.toContain('private label')
    const model = { ...pool, poolId: 'model', meters: [short] }
    const modelError = { poolId: model.poolId, meterId: short.meterId, resetsAt: short.resetsAt }
    expect((await reject([current, snapshot(pool, model)], modelError)).quotaWindow).toBe('PT5H')
    expect((await reject([])).quotaWindow).toBeUndefined()
  })

  it('ignores missing, stale, duplicate or conflicting facts without changing error classification', async () => {
    const reject = await connect()
    const current = snapshot(pool)
    for (const update of [
      snapshot(),
      snapshot(pool, pool),
      snapshot({ ...pool, meters: [weekly, weekly] }),
      snapshot({ ...pool, state: 'available' }),
      snapshot({ ...pool, meters: [{ ...weekly, window: 'P1M' }] }),
      snapshot({ ...pool, meters: [{ ...weekly, status: 'ok' }] }),
      snapshot({ ...pool, meters: [{ ...weekly, resetsAt: null }] }),
    ]) {
      expect((await reject([current, update])).quotaWindow).toBeUndefined()
    }
    for (const details of [
      { ...data, poolId: 'other' },
      { ...data, meterId: short.meterId },
      { ...data, resetsAt: null },
    ])
      expect((await reject([current], details)).quotaWindow).toBeUndefined()
    for (const resetsAt of [null, '2030-02-31T00:00:00.000Z']) {
      const update = snapshot({ ...pool, meters: [{ ...weekly, resetsAt }] })
      expect((await reject([update], { ...data, resetsAt })).quotaWindow).toBeUndefined()
    }
    const wrapped = await reject([current], { ...data, codexErrorInfo: 'usageLimitExceeded' }, -32603)
    expect(wrapped.code).toBe('ACP_RESOURCE_EXHAUSTED')
    expect(wrapped.quotaWindow).toBeUndefined()
    const auth = await reject([current], { ...data, quotaWindow: 'P7D' }, -32000)
    expect(auth.code).toBe('ACP_AUTH_REQUIRED')
    expect(auth.quotaWindow).toBeUndefined()
  })

  it('discards evidence on account changes and overlapping prompts, then recovers on a fresh turn', async () => {
    const reject = await connect()
    const current = snapshot(pool)
    for (const method of ['auth/status_update', '_auth/status_update']) {
      const err = await reject([current, { method, params: { state: 'unknown' } }, current])
      expect(err.quotaWindow).toBeUndefined()
    }
    const failures = await Promise.all([reject([current]), reject([current], data, -32003, 'other')])
    expect(failures.map((e) => e.quotaWindow)).toEqual([undefined, undefined])
    expect((await reject([current])).quotaWindow).toBe('P7D')
  })

  it('requires both the Codex peer and the quota capability, even with a forged window in error data', async () => {
    for (const reject of [await connect('other'), await connect(codex, false)]) {
      const err = await reject([snapshot(pool)], { ...data, category: 'quota', quotaWindow: 'P7D' })
      expect(err.code).toBe('ACP_RESOURCE_EXHAUSTED')
      expect(err.quotaWindow).toBeUndefined()
    }
  })
})

describe('错误分类', () => {
  it('slow-response：initialize 超时 → timeout 分类，且进程已被拆除', async () => {
    const { conn } = connectMock('slow-response', {
      env: { MOCK_SLOW_INIT_MS: '1500' },
      conn: { initializeTimeoutMs: 150, eofGraceMs: 100, termGraceMs: 300 },
    })
    const err = await expectReject(conn.initialize())
    expect(err).toBeInstanceOf(AcpClientError)
    const acpErr = err as AcpClientError
    expect(acpErr.kind).toBe('timeout')
    expect(acpErr.message).toContain('150ms')
    expect(conn.isClosed).toBe(true)
    await expectStopped(conn)
  })

  it('crash-mid-turn：prompt 以 crash 分类 reject（exit code 1），已流出 chunk 不丢', async () => {
    const { conn } = connectMock('crash-mid-turn')
    await conn.initialize()
    const session = await conn.newSession()
    const chunks: string[] = []
    const promptPromise = conn.prompt(session.sessionId, PROMPT_BLOCKS, (n) => {
      const u = n.update
      if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') chunks.push(u.content.text)
    })
    // 崩溃可能先于断言发生：立即挂上观察，避免 rejection 先于 handler 被记为 unhandled
    const observed = promptPromise.then(
      () => {
        throw new Error('expected prompt to reject, but it resolved')
      },
      (error: unknown) => error,
    )
    await waitFor(() => chunks.length >= 2)
    const err = await observed
    expect(err).toBeInstanceOf(AcpClientError)
    const acpErr = err as AcpClientError
    expect(acpErr.kind).toBe('crash')
    expect(acpErr.exit?.code).toBe(1)
    expect(acpErr.cause).toBeInstanceOf(Error)
    expect((acpErr.cause as Error).message).toContain('session/prompt')
    expect(acpErr.message).toBe('The Agent disconnected.')
    expect(chunks).toEqual(['Partial', ' output'])
    // 已死进程的 close 立即返回
    await conn.close()
    expect(conn.exited?.code).toBe(1)
  })

  it.each(['load-fail', 'config-write-fail'])(
    '%s preserves RPC errors without poisoning a healthy connection',
    async (scenario) => {
      const { conn } = connectMock(scenario)
      await conn.initialize()
      const session = await conn.newSession()
      const operation =
        scenario === 'load-fail'
          ? conn.loadSession(session.sessionId)
          : conn.setConfigOption(session.sessionId, 'model', 'mock-model-b')
      await expect(operation).rejects.toMatchObject({ kind: 'protocol-error' })
      const listing = await conn.listSessions()
      expect(listing.sessions.some((entry) => entry.sessionId === session.sessionId)).toBe(true)
      expect(conn.exited).toBeNull()
    },
  )

  it('garbage-stdout：SDK 回送 JSON-RPC parse error，随后正常完成 ACP turn', async () => {
    const { conn, logPath } = connectMock('garbage-stdout')
    await conn.initialize()
    const session = await conn.newSession()
    const resp = await conn.prompt(session.sessionId, PROMPT_BLOCKS)
    expect(resp.stopReason).toBe('end_turn')
    expect(fs.readFileSync(logPath, 'utf8')).toContain('orphan response id=null code=-32700 ignored')
    expect(conn.exited).toBeNull()
  })

  it('SDK 超大 NDJSON 帧拒绝在飞 prompt、关闭连接并允许在新连接恢复', async () => {
    const { conn } = connectMock('oversized-stdout')
    await conn.initialize()
    const session = await conn.newSession()

    const failure = await expectReject(conn.prompt(session.sessionId, PROMPT_BLOCKS))
    expect(failure).toBeInstanceOf(AcpClientError)
    expect((failure as AcpClientError).kind).toBe('crash')
    expect((failure as AcpClientError).message).toContain('incoming message limit (33554432 bytes)')
    await expectStopped(conn)
    await expect(conn.listSessions()).rejects.toThrow(/connection is closed/)

    const recovered = connectMock('happy').conn
    await recovered.initialize()
    const nextSession = await recovered.newSession()
    await expect(recovered.prompt(nextSession.sessionId, PROMPT_BLOCKS)).resolves.toMatchObject({
      stopReason: 'end_turn',
    })
  }, 15_000)

  it('spawn-failure：命令不存在（ENOENT）分类正确，message 含命令名，无进程残留', async () => {
    const conn = track(
      new AcpClientConnection(
        { argv: ['/nonexistent/dsh-acp-missing-bin', 'acp'], cwd: logDir, env: {}, subprocess },
        { initializeTimeoutMs: 3000 },
      ),
    )
    const err = await expectReject(conn.initialize())
    expect(err).toBeInstanceOf(AcpClientError)
    const acpErr = err as AcpClientError
    expect(acpErr.kind).toBe('spawn-failure')
    expect(acpErr.message).toContain('/nonexistent/dsh-acp-missing-bin')
    expect(acpErr.message).toContain('ENOENT')
    await expect(conn.close()).resolves.toBeUndefined()
  })

  it('auth_required：initialize 收到 JSON-RPC -32000 → auth_required 分类', async () => {
    const conn = connectInline(AUTH_REFUSING_AGENT)
    const err = await expectReject(conn.initialize())
    expect(err).toBeInstanceOf(AcpClientError)
    const acpErr = err as AcpClientError
    expect(acpErr.kind).toBe('auth_required')
    expect(acpErr.message).toContain('requires authentication')
  })

  it.each(['ACP connection closed', 'previous ACP connection closed: Bearer synthetic-example'])(
    'keeps a healthy peer after an RPC rejection mentions a closed connection (%s)',
    async (reason) => {
      const conn = connectPromptError({ code: -32603, message: reason })
      await conn.initialize()
      const err = await expectReject(conn.prompt('session-1', PROMPT_BLOCKS))
      expect(err).toMatchObject({ kind: 'protocol-error', cause: { code: -32603 } })
      expect((err as Error).message).toContain('JSON-RPC code -32603')
      expect((err as Error).message).not.toContain(reason)
      expect(conn.isTransportAvailable).toBe(true)
      await expect(conn.prompt('session-1', [{ type: 'text', text: 'next independent input' }])).resolves.toMatchObject(
        {
          stopReason: 'end_turn',
        },
      )
    },
  )

  it.each([
    { code: -32015, kind: 'session_locked', retryable: true, visible: true },
    { code: -32015, kind: 'session_locked', retryable: false, visible: false },
    { code: -32015, kind: 'another_error', retryable: true, visible: false },
    { code: -32603, kind: 'session_locked', retryable: true, visible: false },
  ])('publishes the session lock only for its structured retryable error ($code, $kind, $retryable)', async (row) => {
    const conn = connectPromptError({
      code: row.code,
      message: 'session_locked private provider detail',
      data: { 'cognition.ai/errorKind': row.kind, 'cognition.ai/retryable': row.retryable },
    })
    await conn.initialize()
    const err = (await expectReject(conn.prompt('session-1', PROMPT_BLOCKS))) as Error
    expect(err.message.includes('session_locked')).toBe(row.visible)
    expect(err.message).not.toContain('private provider detail')
    expect(conn.isTransportAvailable).toBe(true)
  })

  it.each([
    [{ codexErrorInfo: 'usageLimitExceeded' }, 'ACP_RESOURCE_EXHAUSTED'],
    [{ httpStatusCode: 429 }, 'ACP_RATE_LIMITED'],
    [{ message: 'OAuth token expired' }, 'ACP_AUTH_REQUIRED'],
  ] as const)('preserves the classification of a wrapped provider rejection %j', async (data, code) => {
    const conn = connectPromptError({ code: -32603, message: 'Internal error', data })
    await conn.initialize()
    await expect(conn.prompt('session-1', PROMPT_BLOCKS)).rejects.toMatchObject({ code, cause: { code: -32603 } })
    expect(conn.isTransportAvailable).toBe(true)
  })

  it('Devin resource exhaustion requires its code plus the structured vendor errorKind and preserves a redacted reason', async () => {
    for (const retryable of [true, false]) {
      const conn = connectPromptError({
        code: -32011,
        message: 'weekly usage quota exhausted; api_key=sk-proj-abcdef1234567890abcdef',
        data: { errorKind: 'resource_exhausted', retryable },
      })
      await conn.initialize()
      const err = await expectReject(conn.prompt('session-1', PROMPT_BLOCKS))
      expect(err).toMatchObject({ kind: 'resource-exhausted', code: 'ACP_RESOURCE_EXHAUSTED' })
      expect((err as Error).message).toContain('weekly usage quota exhausted')
      expect((err as Error).message).toContain('JSON-RPC code -32011')
      expect((err as Error).message).toContain('api_key=<redacted>')
      expect((err as Error).message).not.toContain('sk-proj-abcdef1234567890abcdef')
    }
  })

  it.each([
    ['missing data', { code: -32011, message: 'weekly usage quota exhausted' }],
    ['unknown kind', { code: -32011, message: 'weekly usage quota exhausted', data: { errorKind: 'rate_limited' } }],
    [
      'wrong code',
      { code: -32603, message: 'weekly usage quota exhausted', data: { errorKind: 'resource_exhausted' } },
    ],
  ])('unknown or non-matching provider error (%s) stays protocol-error', async (_label, failure) => {
    const conn = connectPromptError(failure)
    await conn.initialize()
    const err = await expectReject(conn.prompt('session-1', PROMPT_BLOCKS))
    expect(err).toMatchObject({ kind: 'protocol-error', code: 'ACP_PROTOCOL_ERROR' })
  })

  it('authentication classification takes precedence over quota-shaped vendor data', async () => {
    const conn = connectPromptError({
      code: -32000,
      message: 'Authentication required',
      data: { errorKind: 'resource_exhausted' },
    })
    await conn.initialize()
    const err = await expectReject(conn.prompt('session-1', PROMPT_BLOCKS))
    expect(err).toMatchObject({ kind: 'auth_required', code: 'ACP_AUTH_REQUIRED' })
  })

  it('provider failure interrupts an active RPC as a crash and cleans up the managed range', async () => {
    const failure = Promise.withResolvers<never>()
    const conn = track(
      new AcpClientConnection(
        {
          argv: [process.execPath, MOCK_AGENT_PATH],
          cwd: logDir,
          env: { MOCK_SCENARIO: 'never-resolve', MOCK_NEVER_METHODS: '["session/prompt"]' },
          subprocess: {
            resolveExecutable: (...args) => subprocess.resolveExecutable(...args),
            spawn: (spec) => {
              const handle = subprocess.spawn(spec)
              return {
                stdin: handle.stdin,
                stdout: handle.stdout,
                stderr: handle.stderr,
                done: Promise.race([handle.done, failure.promise]),
                terminate: () => handle.terminate(),
                waitForExit: (signal) => handle.waitForExit(signal),
              }
            },
          },
        },
        { eofGraceMs: 0, termGraceMs: 100, exitWaitMs: 2000 },
      ),
    )
    await conn.initialize()
    const session = await conn.newSession()
    const prompt = conn.prompt(session.sessionId, PROMPT_BLOCKS, undefined, { timeoutMs: 3000 })
    const error = Object.assign(new Error('provider state file disappeared'), { code: 'ENOENT', syscall: 'open' })
    failure.reject(error)
    await expect(prompt).rejects.toMatchObject({ kind: 'crash', cause: error })
    await conn.close()
    await expectStopped(conn)
  })

  it('preserves a delayed OS launch failure when stdout closes first', async () => {
    const done = Promise.withResolvers<never>()
    const stdout = new PassThrough()
    const error = Object.assign(new Error('execve ENOENT'), { code: 'ENOENT', syscall: 'execve' })
    const conn = new AcpClientConnection(
      {
        argv: ['missing'],
        cwd: logDir,
        env: {},
        subprocess: {
          resolveExecutable: async (command) => command,
          spawn: () => ({
            stdin: new PassThrough(),
            stdout,
            stderr: new PassThrough(),
            done: done.promise,
            terminate() {},
            waitForExit: async () => true,
          }),
        },
      },
      { initializeTimeoutMs: 2000, eofGraceMs: 0 },
    )
    const initialized = conn.initialize()
    stdout.end()
    const timer = setTimeout(() => done.reject(error), 25)
    try {
      await expect(initialized).rejects.toMatchObject({ kind: 'spawn-failure', cause: error })
    } finally {
      clearTimeout(timer)
      done.reject(error)
      await conn.close()
    }
  })

  it('marks and terminates a live process whose ACP output stream disconnects', async () => {
    const stdout = new PassThrough()
    const stdin = new PassThrough()
    const sessionRequested = Promise.withResolvers<void>()
    let input = ''
    let terminated = 0
    stdin.on('data', (chunk) => {
      input += String(chunk)
      let newline: number
      while ((newline = input.indexOf('\n')) >= 0) {
        const frame = JSON.parse(input.slice(0, newline)) as { id: number; method: string }
        input = input.slice(newline + 1)
        if (frame.method === 'initialize') {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: frame.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'disconnecting', version: '1' },
                agentCapabilities: {},
              },
            }) + '\n',
          )
        } else if (frame.method === 'session/new') {
          sessionRequested.resolve()
          stdout.end()
        }
      }
    })
    const conn = new AcpClientConnection(
      {
        argv: ['fixture'],
        cwd: logDir,
        env: {},
        subprocess: {
          resolveExecutable: async (command) => command,
          spawn: () => ({
            stdin,
            stdout,
            stderr: new PassThrough(),
            done: new Promise<never>(() => {}),
            terminate: () => {
              terminated += 1
            },
            waitForExit: async () => false,
          }),
        },
      },
      { eofGraceMs: 0, exitWaitMs: 20 },
    )
    await conn.initialize()
    const pending = conn.newSession()
    await sessionRequested.promise
    await expect(pending).rejects.toMatchObject({ kind: 'crash' })
    expect(conn.isClosed).toBe(true)
    await conn.close()
    expect(terminated).toBe(1)
  }, 5_000)

  it('auth_required：明确的 OAuth -32603 包装错误仍归为认证失败', async () => {
    const conn = connectInline(INTERNAL_AUTH_REFUSING_AGENT)
    const err = await expectReject(conn.initialize())
    expect(err).toBeInstanceOf(AcpClientError)
    expect(err).toMatchObject({ kind: 'auth_required', code: 'ACP_AUTH_REQUIRED' })
  })

  it('uses both the executable and environment of the prepared launch plan', async () => {
    const plan = mockSpec('happy')
    const fallback = mockSpec('no-config-options')
    const conn = track(
      new AcpClientConnection({
        ...fallback,
        argv: [process.execPath, '-e', 'process.exit(1)'],
        spawnPlan: { argv: plan.argv, env: plan.env },
      }),
    )
    await conn.initialize()
    expect(requestMethods(plan.env.MOCK_LOG)).toEqual(['initialize'])
    expect(fs.existsSync(fallback.env.MOCK_LOG)).toBe(false)
  })

  it('rejects empty argv or an empty prepared command', () => {
    expect(() => new AcpClientConnection({ argv: [], cwd: logDir, env: {}, subprocess })).toThrow(AcpClientError)
    expect(
      () =>
        new AcpClientConnection({
          argv: [process.execPath, '-e', ''],
          cwd: logDir,
          env: {},
          subprocess,
          spawnPlan: { argv: [], env: {} },
        }),
    ).toThrow(AcpClientError)
  })
})

describe('拆除梯子', () => {
  it('EOF 不退出（devin 口径）：EOF 窗口耗尽后 SIGTERM 生效', async () => {
    const { conn, logPath } = connectMock('happy', { conn: { eofGraceMs: 200, termGraceMs: 600 } })
    await conn.initialize()
    const t0 = Date.now()
    await conn.close()
    // 第 1 级 EOF 等满了才升级到 SIGTERM（留 50ms 计时抖动）
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150)
    const log = fs.readFileSync(logPath, 'utf8')
    expect(log).toContain('stdin EOF; staying alive until SIGTERM')
    if (process.platform === 'win32') {
      expect(conn.exited).toEqual({ code: 1, signal: null })
    } else {
      expect(log).toContain('SIGTERM received, exit(0)')
      expect(conn.exited).toEqual({ code: 0, signal: null })
    }
  })

  it('eof-exit 对照：stdin EOF 即退出，不触发 SIGTERM', async () => {
    const { conn, logPath } = connectMock('eof-exit', { conn: { eofGraceMs: 400, termGraceMs: 600 } })
    await conn.initialize()
    const t0 = Date.now()
    await conn.close()
    expect(Date.now() - t0).toBeLessThan(400)
    const log = fs.readFileSync(logPath, 'utf8')
    expect(log).toContain('stdin EOF -> exit(0) (eof-exit)')
    expect(log).not.toContain('SIGTERM received')
  })

  it('SIGTERM 不退出 → SIGKILL 兜底', async () => {
    const conn = connectInline(SIGTERM_IGNORING_AGENT, { eofGraceMs: 100, termGraceMs: 300 })
    // Exercise escalation after the target installs its signal handler, not
    // cancellation racing the host runner's asynchronous launch.
    await waitFor(() => conn.stderrLines().includes('stubborn ready'))
    const t0 = Date.now()
    await conn.close()
    if (process.platform === 'win32') {
      // subprocess-local uses taskkill /T /F on Windows, so there is no
      // catchable POSIX SIGTERM grace period to observe.
      expect(conn.exited).toEqual({ code: 1, signal: null })
    } else {
      expect(Date.now() - t0).toBeGreaterThanOrEqual(350)
      expect(conn.stderrLines()).toContain('ignored SIGTERM')
      expect(conn.exited).toEqual({ code: null, signal: 'SIGKILL' })
    }
    await expectStopped(conn)
  })

  it('重复 close 幂等：返回同一 Promise', async () => {
    const { conn } = connectMock('happy')
    await conn.initialize()
    const p1 = conn.close()
    const p2 = conn.close()
    expect(p1).toBe(p2)
    await Promise.all([p1, p2])
    await expectStopped(conn)
  })

  it('close 后的调用被拒绝', async () => {
    const { conn } = connectMock('happy')
    await conn.initialize()
    await conn.close()
    await expect(conn.newSession()).rejects.toThrow('closed')
  })
})

describe('RPC deadlines and connection reuse', () => {
  // 测试用小预算（生产默认 30s/15s 太慢）；mock 的 never-resolve 对指定方法永不应答
  const NEVER_BUDGET_MS = 150

  function connectNever(neverMethods: string[], conn: AcpConnectionOptions = {}): MockHandle {
    return connectMock('never-resolve', { env: { MOCK_NEVER_METHODS: JSON.stringify(neverMethods) }, conn })
  }

  function expectTimeoutKind(error: unknown, method: string): void {
    expect(error).toBeInstanceOf(AcpClientError)
    const acpErr = error as AcpClientError
    expect(acpErr.kind).toBe('timeout')
    expect(acpErr.message).toContain(method)
    expect(acpErr.message).toContain(`${String(NEVER_BUDGET_MS)}ms`)
  }

  // poison 断言：触发 op 记录 + 下一次调用立即拒（protocol-error）+ 后台拆除进程死亡
  async function expectPoisoned(conn: AcpClientConnection, op: string): Promise<void> {
    expect(conn.poisonedBy).toBe(op)
    const error = await expectReject(conn.listSessions())
    expect(error).toBeInstanceOf(AcpClientError)
    const acpErr = error as AcpClientError
    expect(acpErr.kind).toBe('protocol-error')
    expect(acpErr.message).toContain('poisoned')
    expect(acpErr.message).toContain(op)
    await expectStopped(conn)
  }

  it('预算常量钉版：initialize 15s / 会话建立类（new/load/resume/list）30s / 会话写类（set-option/set-mode）15s', () => {
    expect(DEFAULT_INITIALIZE_TIMEOUT_MS).toBe(15_000)
    expect(DEFAULT_SESSION_SETUP_TIMEOUT_MS).toBe(30_000)
    expect(DEFAULT_SESSION_WRITE_TIMEOUT_MS).toBe(15_000)
  })

  const budget = { timeoutMs: NEVER_BUDGET_MS }
  const requests: Record<string, (conn: AcpClientConnection) => Promise<unknown>> = {
    'session/new': (conn) => conn.newSession({}, budget),
    'session/load': (conn) => conn.loadSession('mock-session-1', {}, budget),
    'session/resume': (conn) => conn.resumeSession('mock-session-1', {}, budget),
    'session/list': (conn) => conn.listSessions({}, budget),
    'session/set_config_option': async (conn) =>
      conn.setConfigOption((await conn.newSession()).sessionId, 'model', 'mock-model-b', budget),
    'session/set_mode': async (conn) => conn.setMode((await conn.newSession()).sessionId, 'plan', budget),
    'session/prompt': async (conn) =>
      conn.prompt((await conn.newSession()).sessionId, PROMPT_BLOCKS, undefined, budget),
  }

  it.each(Object.entries(requests))('%s times out, refuses reuse and stops the Agent', async (method, request) => {
    const { conn, logPath } = connectNever([method])
    await conn.initialize()
    expectTimeoutKind(await expectReject(request(conn)), method)
    await expectPoisoned(conn, method)
    // The reuse attempt must be rejected locally, including when the original request was itself a list.
    expect(requestMethods(logPath).filter((name) => name === 'session/list')).toHaveLength(
      method === 'session/list' ? 1 : 0,
    )
  })

  it('initialize 永不应答 → initializeTimeoutMs 预算内 timeout，启动回滚拆除无孤儿', async () => {
    const { conn } = connectNever(['initialize'], { initializeTimeoutMs: NEVER_BUDGET_MS })
    const error = await expectReject(conn.initialize())
    expectTimeoutKind(error, 'initialize')
    expect(conn.isClosed).toBe(true)
    await expectStopped(conn)
  })
})

describe('RPC abort', () => {
  it('RPC 在飞时 caller abort → aborted 分类（taxonomy user-rejected）+ poison + 后台拆除', async () => {
    const { conn, logPath } = connectMock('never-resolve', { env: { MOCK_NEVER_METHODS: '["session/list"]' } })
    await conn.initialize()
    const controller = new AbortController()
    const pending = conn.listSessions({}, { signal: controller.signal })
    // 先挂观察再 abort，避免 rejection 先于 handler
    const observed = expectReject(pending)
    await waitFor(() => requestMethods(logPath).includes('session/list'))
    controller.abort(new Error('caller gave up'))
    const error = await observed
    expect(error).toBeInstanceOf(AcpClientError)
    const acpErr = error as AcpClientError
    expect(acpErr.kind).toBe('aborted')
    expect(acpErr.category).toBe('user-rejected')
    expect(acpErr.message).toContain('session/list')
    expect(conn.poisonedBy).toBe('session/list')
    await expectStopped(conn)
  })

  it('进场前已中止：不发帧直接拒（aborted），连接不 poison、仍可继续用', async () => {
    const { conn, logPath } = connectMock('never-resolve', { env: { MOCK_NEVER_METHODS: '["session/list"]' } })
    await conn.initialize()
    const controller = new AbortController()
    controller.abort(new Error('already done'))
    const error = await expectReject(conn.listSessions({}, { signal: controller.signal }))
    expect(error).toBeInstanceOf(AcpClientError)
    expect((error as AcpClientError).kind).toBe('aborted')
    expect(conn.poisonedBy).toBeUndefined()
    expect(requestMethods(logPath)).toEqual(['initialize'])
    // 连接未污染：never 列表只挂 session/list，session/new 照常
    const session = await conn.newSession()
    expect(session.sessionId).toBe('mock-session-1')
  })
})

describe('stderr 环形缓冲与脱敏', () => {
  it('默认脱敏：sk-/Bearer/JWT/key=value 形状被滤除，普通行保留', async () => {
    const conn = connectInline(STDERR_SECRETS_AGENT)
    await waitFor(() => conn.stderrLines().length >= 4)
    const text = conn.stderrLines().join('\n')
    expect(text).not.toContain('abcdef1234567890abcdef')
    expect(text).not.toContain('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c')
    expect(text).toContain('<redacted')
    expect(text).toContain('plain line stays')
    await conn.close()
  })

  it('环形缓冲：行数上限保留最新 N 行', async () => {
    const conn = connectInline(STDERR_SPAM_AGENT, { stderrMaxLines: 10 })
    await waitFor(() => conn.stderrLines().some((l) => l.includes('spam-49')))
    const lines = conn.stderrLines()
    expect(lines.length).toBe(10)
    expect(lines[0]).toBe('spam-40')
    expect(lines[lines.length - 1]).toBe('spam-49')
    await conn.close()
  })

  it('环形缓冲：总字节上限', async () => {
    const conn = connectInline(STDERR_SPAM_AGENT, { stderrMaxLines: 100, stderrMaxBytes: 40 })
    await waitFor(() => conn.stderrLines().some((l) => l.includes('spam-49')))
    const lines = conn.stderrLines()
    expect(lines.join('\n').length).toBeLessThanOrEqual(48)
    expect(lines[lines.length - 1]).toBe('spam-49')
    await conn.close()
  })

  it('自定义脱敏钩子生效', async () => {
    const conn = connectInline(STDERR_SPAM_AGENT, {
      stderrMaxLines: 5,
      redactStderrLine: (line) => line.replace('spam', 'MASKED'),
    })
    await waitFor(() => conn.stderrLines().length >= 5)
    expect(conn.stderrLines().every((l) => l.startsWith('MASKED-'))).toBe(true)
    await conn.close()
  })

  it('keeps the executable path and redacted stderr in diagnostics when session creation loses its connection', async () => {
    const conn = connectInline(STDERR_THEN_CRASH_AGENT)
    await conn.initialize()
    const err = await conn.newSession().then(
      () => {
        throw new Error('expected newSession to reject with crash, but it resolved')
      },
      (error: unknown) => error,
    )
    expect(err).toBeInstanceOf(AcpClientError)
    const acpErr = err as AcpClientError
    expect(acpErr.kind).toBe('crash')
    expect(acpErr.message).toBe('The Agent disconnected.')
    const diagnostic = (acpErr.cause as Error).message
    expect(diagnostic).toContain(process.execPath)
    expect(diagnostic).toContain('agent stderr')
    expect(diagnostic).not.toContain('sk-proj-abcdef1234567890abcdef')
    expect(diagnostic).toContain('<redacted')
    expect(acpErr.stderrTail?.join(' ')).toContain('<redacted')
    await conn.close()
  })
})

describe('probe', () => {
  it.each([
    {
      scenario: 'cleanup-close-delete',
      close: 'done',
      delete: 'done',
      methods: ['initialize', 'session/new', 'session/close', 'session/delete'],
    },
    {
      scenario: 'delete-fail',
      close: 'not-advertised',
      delete: 'failed',
      methods: ['initialize', 'session/new', 'session/delete'],
    },
    {
      scenario: 'no-delete',
      close: 'not-advertised',
      delete: 'not-advertised',
      methods: ['initialize', 'session/new'],
    },
  ])('$scenario observes advertised cleanup and preserves a successful probe', async (row) => {
    const spec = mockSpec(row.scenario)
    const result = await AcpClientConnection.probe(spec, { timeoutMs: 5000, eofGraceMs: 100, termGraceMs: 300 })
    expect(result.agentInfo?.name).toBe('dsh-mock-acp-agent')
    expect(result.cleanup).toMatchObject({ close: row.close, delete: row.delete })
    if (row.delete === 'failed') expect(result.cleanup?.message).toContain('session/delete failed')
    expect(requestMethods(spec.env.MOCK_LOG)).toEqual(row.methods)
  })

  it('probes the catalog and cleans up without authentication or a prompt', async () => {
    const spec = mockSpec('happy')
    const result = await AcpClientConnection.probe(spec, { timeoutMs: 5000, eofGraceMs: 100, termGraceMs: 300 })
    expect(result.sessionId).toBe('mock-session-1')
    expect(result.agentInfo?.name).toBe('dsh-mock-acp-agent')
    expect(result.authMethods).toEqual([])
    expect(result.modes?.currentModeId).toBe('accept-edits')
    expect(result.configOptions?.map((o) => o.id)).toEqual(['mode', 'model'])
    expect(result.configOptions?.find((o) => o.category === 'model')?.currentValue).toBe('mock-model-a')
    expect(requestMethods(spec.env.MOCK_LOG)).toEqual(['initialize', 'session/new', 'session/delete'])
  })

  it('按模型探测 Agent 确认的配置快照，不把首个模型的推理强度复制给整个目录', async () => {
    const spec = mockSpec('happy', {
      MOCK_MODEL_THOUGHT_LEVELS: JSON.stringify({
        'mock-model-a': ['high'],
        'mock-model-b': ['low', 'high', 'max'],
        'mock-model-c': ['on'],
      }),
    })
    const result = await AcpClientConnection.probe(spec, {
      timeoutMs: 5000,
      eofGraceMs: 100,
      termGraceMs: 300,
      probeModelConfigOptions: true,
    })
    const thought = (model: string) =>
      result.modelConfigOptions?.[model]?.find((option) => option.id === 'thought_level')
    expect(thought('mock-model-a')).toMatchObject({ currentValue: 'high' })
    const modelBThought = thought('mock-model-b')
    expect(modelBThought).toMatchObject({ currentValue: 'low' })
    expect(
      modelBThought?.type === 'select'
        ? modelBThought.options
            .flatMap((entry) => ('options' in entry ? entry.options : [entry]))
            .map((entry) => entry.value)
        : [],
    ).toEqual(['low', 'high', 'max'])
    expect(thought('mock-model-c')).toMatchObject({ currentValue: 'on' })
  })

  it('no-config-options：configOptions 为 undefined（降级信号），modes 仍在', async () => {
    const spec = mockSpec('no-config-options')
    const result = await AcpClientConnection.probe(spec, { timeoutMs: 5000, eofGraceMs: 100, termGraceMs: 300 })
    expect(result.configOptions).toBeUndefined()
    expect(result.modes?.currentModeId).toBe('accept-edits')
  })

  it('rejects an unsupported ACP protocol before trusting the catalog or opening a session', async () => {
    const spec = mockSpec('happy', { MOCK_PROTOCOL_VERSION: '2', MOCK_AGENT_VERSION: 'nightly' })
    await expect(AcpClientConnection.probe(spec, { eofGraceMs: 100 })).rejects.toMatchObject({
      category: 'protocol-incompatible',
      probePhase: 'initialize',
    })
    expect(requestMethods(spec.env.MOCK_LOG)).toEqual(['initialize'])
  })

  it('slow-response：probe 超时分类为 timeout 且拆除无残留', async () => {
    const spec = mockSpec('slow-response', { MOCK_SLOW_INIT_MS: '1500' })
    const err = await expectReject(
      AcpClientConnection.probe(spec, { timeoutMs: 200, eofGraceMs: 100, termGraceMs: 300 }),
    )
    expect(err).toBeInstanceOf(AcpClientError)
    expect((err as AcpClientError).kind).toBe('timeout')
  })

  it('spawn-failure：probe 命令不存在 → spawn-failure 分类', async () => {
    const err = await expectReject(
      AcpClientConnection.probe(
        { argv: ['/nonexistent/dsh-acp-missing-bin'], cwd: logDir, env: {}, subprocess },
        { timeoutMs: 3000 },
      ),
    )
    expect(err).toBeInstanceOf(AcpClientError)
    expect((err as AcpClientError).kind).toBe('spawn-failure')
  })
})
