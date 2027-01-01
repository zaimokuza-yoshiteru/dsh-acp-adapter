import type * as acp from '@agentclientprotocol/sdk'
import type { AcpNativeApprovalService, AcpPermissionFeedback } from '../../../src/domain/policy/permissions.ts'
import type { AcpPermissionQuestionService } from '../../../src/domain/policy/elicitation.ts'
import { questionTextIn } from '../../../src/contract/permission-question.ts'
import { profilePermissionHandlers } from '../../../src/host/composition/profile-permissions.ts'
import { SessionReviewActivity } from '../../../src/host/approval-review/session-activity.ts'
import { resolvePromptPermission } from '../../../src/runtime/session/prompt-permission.ts'
import { deliverPermissionResponse } from '../../../src/protocol/v1/permission-response.ts'
import { createDetachedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import OfficialLocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as FileTools from '@deepseek-ai/dsh-tool-fs'
import * as SearchTools from '@deepseek-ai/dsh-tool-fs-search'
import * as TodoTool from '@deepseek-ai/dsh-tool-todo'
import * as NativeRoot from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { NativeFileToolName } from '../../../src/contract/delegation.ts'
import { nativeFileToolNames } from '../../../src/contract/delegation.ts'
import { createDshToolBridge, createDshToolBridgeKey } from '../../../src/host/tools/bridge.ts'
import { createAcpFileSystemFactory } from '../../../src/runtime/client-capabilities/filesystem.ts'
import {
  beginFileSession,
  localFileObservations,
  withFileObservations,
} from '../../../src/host/tools/file-observations.ts'
import { AcpSessionFacts } from '../../../src/host/composition/session-facts.ts'
import { installSessionQueryGuard } from '../../../src/host/tools/session-query-guard.ts'
import { hasLocalToolHost } from '../../../src/host/handoff/execution-host.ts'
import { registerNonFileGuard } from '../../../src/host/tools/native-file-routing.ts'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

async function localHost(Filesystem = OfficialLocalFileSystem, Subprocess = LocalSubprocess, baseSandbox = false) {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AcpSessionFacts)
  await ctx.plugin(SystemPrompt)
  if (baseSandbox) {
    const hostRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
    const baseUrl = pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-base/package.json')).href
    await ctx.plugin(Loader, { baseUrl })
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
    await ctx.loader.create({ name: '@deepseek-ai/dsh-fs-sandbox' })
    await ctx.loader.await()
  } else await ctx.plugin(Filesystem, { cwd: process.cwd() })
  await ctx.plugin(Subprocess)
  await ctx.plugin(WorkingDirectory, { defaultDirectory: process.cwd() })
  await ctx.plugin(ToolRuntime)
  if (baseSandbox) {
    await ctx.loader.create({ name: '@deepseek-ai/dsh-tool-call-timeout-policy' })
    await ctx.loader.await()
  }
  await ctx.plugin(NativeRoot)
  await ctx.plugin(FileTools)
  await ctx.plugin(SearchTools, { sampleOverCapGlobResults: false })
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  const { agent } = await ctx.agents.create({
    sessionId: SessionId('routing-owner'),
    agentOptions: { provider: 'no-model', model: 'none' },
    meta: { cwd: process.cwd() },
  })
  const signal = new AbortController().signal
  const capture = () => ({
    agent,
    toolStep: ToolStep.capture(ctx.tools, agent),
    signal,
    turn: 1,
    step: 1,
    isActive: () => true,
  })
  let step = capture()
  const readStep = () => step
  let selected: readonly NativeFileToolName[] = []
  const readSelected = () => selected
  let projectTools: string[] = []
  const readProjectTools = () => projectTools
  const key = createDshToolBridgeKey(readStep)
  return {
    ctx,
    agent,
    set: (names: readonly NativeFileToolName[]) => {
      selected = names
    },
    setProjectTools: (names: string[]) => {
      projectTools = names
    },
    refresh: () => {
      step = capture()
    },
    key: () => key(ctx, agent.id, step.toolStep.declarations, readSelected, readProjectTools),
    async open(wireProfile?: string, omitted: string[] = [], readAllowUnobservedRestoredWrites?: () => boolean) {
      const lease = (await createDshToolBridge(
        ctx,
        agent.id,
        { mcpCapabilities: { http: true } },
        wireProfile,
        step.toolStep.declarations.filter(({ name }) => !omitted.includes(name)),
        readStep,
        undefined,
        readSelected,
        readProjectTools,
        readAllowUnobservedRestoredWrites,
      ))!
      cleanup.push(() => lease.close())
      const server = lease.servers[0]!
      if (!('url' in server)) throw new Error('Expected an HTTP transport')
      const client = new Client({ name: 'directory-test', version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
      cleanup.push(() => client.close())
      lease.beginPrompt(signal)
      return { lease, client, list: async () => (await client.listTools()).tools.map(({ name }) => name).sort() }
    },
  }
}

type LocalHost = Awaited<ReturnType<typeof localHost>>

const offline = { kind: 'exec-host', id: 'offline-build', cwd: '/build' } as const

it('pairs each program child with its own read window and keeps the guard for later programs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-program-'))
  cleanup.push(async () => {
    rmSync(dir, { recursive: true, force: true })
  })
  const file_path = join(dir, 'program.txt')
  const original = 'first\nold'
  const edited = 'first\nUSER'
  writeFileSync(file_path, original)
  const { ctx, agent } = await localHost()
  beginFileSession(agent.session, true)
  const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) })
  const program = async (root: string, work: () => Promise<void>) => {
    await withFileObservations(ctx, agent.session, root, 'run_code', {}, async () => {
      await work()
      return { results: [], additionalContexts: [], concluded: false }
    })
  }
  let n = 0
  const child = async (root: string, name: string, args: Record<string, unknown>) => {
    const prepared = await pipeline.prepare({
      agent,
      callId: (root + ':ptc:' + String(n++)) as never,
      rootCallId: root as never,
      name,
      arguments: { file_path, ...args },
      signal: new AbortController().signal,
    })
    const result = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
    return pipeline.complete(prepared.exec, result)
  }
  await program('first', async () => {
    expect(await child('first', 'write', { content: 'unread' })).toMatchObject({
      isError: true,
      error: { info: { name: 'FsError', code: 'FS_NOT_OBSERVED' } },
    })
    expect(await child('first', 'edit', { old_string: 'first', new_string: 'second' })).toMatchObject({
      isError: true,
      error: { info: { name: 'HarnessError', code: 'ACP_FILE_UNOBSERVED' } },
    })
    expect((await child('first', 'read', { limit: 1 })).isError).not.toBe(true)
    expect((await child('first', 'write', { content: 'partial' })).isError).toBe(true)
    expect(readFileSync(file_path, 'utf8')).toBe(original)
    expect((await child('first', 'read', {})).isError).not.toBe(true)
  })
  writeFileSync(file_path, edited)
  await program('second', async () => {
    expect((await child('second', 'read', { limit: 1 })).isError).not.toBe(true)
    expect((await child('second', 'write', { content: original })).isError).toBe(true)
    expect(readFileSync(file_path, 'utf8')).toBe(edited)
    expect((await child('second', 'read', {})).isError).not.toBe(true)
    expect((await child('second', 'write', { content: edited + ' merged' })).isError).not.toBe(true)
  })
  expect(readFileSync(file_path, 'utf8')).toBe(edited + ' merged')
})

// A = ACP, M = DSH MCP, R = restored Agent memory with no live Host observations.
it.each(['AA', 'MM', 'AM', 'MA', 'RA', 'RM'])(
  'guards user edits through %s across connections and partial rereads',
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-mixed-'))
    cleanup.push(async () => {
      rmSync(dir, { recursive: true, force: true })
    })
    const file_path = join(dir, '订单 甲.txt')
    const original = 'row\n'.repeat(10) + 'old\n'
    const user = original.replace('old', 'USER-11')
    writeFileSync(file_path, original)
    const f = await localHost()
    const factory = createAcpFileSystemFactory({
      profileId: 'test',
      observations: localFileObservations(f.agent.session),
    })
    const params = { sessionId: 'file-session', path: file_path }
    beginFileSession(f.agent.session, mode[0] === 'R')
    const first = factory()
    if (mode[0] === 'A') expect((await first.readTextFile(params)).content).toBe(original)
    else if (mode[0] === 'M')
      expect((await (await f.open()).client.callTool({ name: 'read', arguments: { file_path } })).isError).not.toBe(
        true,
      )
    first.dispose()
    writeFileSync(file_path, user)
    beginFileSession(f.agent.session, true)
    const acp = factory()
    cleanup.push(async () => acp.dispose())
    const { client } = await f.open()
    const read = async (limit?: number) => {
      if (mode[1] === 'A') return (await acp.readTextFile({ ...params, limit: limit ?? null })).content
      const result = await client.callTool({ name: 'read', arguments: { file_path, limit } })
      expect(result.isError).not.toBe(true)
      return JSON.stringify(result.content)
    }
    const write = async (content: string) => {
      if (mode[1] === 'A') return acp.writeTextFile({ ...params, content })
      const result = await client.callTool({ name: 'write', arguments: { file_path, content } })
      if (result.isError) throw new Error(JSON.stringify(result.content))
    }
    await expect(write(original)).rejects.toThrow(/change|read/i)
    expect(await read(10)).not.toContain('USER-11')
    await expect(write(original)).rejects.toThrow(/change|read/i)
    expect(readFileSync(file_path, 'utf8')).toBe(user)
    expect(await read()).toContain('USER-11')
    await write(user + 'merged')
    expect(readFileSync(file_path, 'utf8')).toBe(user + 'merged')
    // A confirmed absence authorizes creation, never replacement.
    const missing = async () => {
      if (mode[0] === 'A') await expect(acp.readTextFile(params)).rejects.toThrow(/ENOENT/)
      else expect((await client.callTool({ name: 'read', arguments: { file_path } })).isError).toBe(true)
    }
    rmSync(file_path)
    await missing()
    await write('recreated')
    rmSync(file_path)
    await missing()
    writeFileSync(file_path, user)
    await expect(write(original)).rejects.toThrow()
    expect(readFileSync(file_path, 'utf8')).toBe(user)
  },
)

it('keeps DSH and ACP on the same manifest when a project shortcut precedes ..', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-manifest-'))
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }))
  const packages = join(dir, 'packages')
  const ui = join(packages, 'ui')
  const shortcut = join(dir, 'current')
  mkdirSync(ui, { recursive: true })
  symlinkSync(ui, shortcut, process.platform === 'win32' ? 'junction' : 'dir')
  const file_path = [shortcut, '..', 'package.json'].join(sep)
  const intended = join(process.platform === 'win32' ? dir : packages, 'package.json')
  const other = join(process.platform === 'win32' ? packages : dir, 'package.json')
  writeFileSync(intended, '{"name":"intended"}')
  writeFileSync(other, '{"name":"untouched"}')
  const f = await localHost()
  beginFileSession(f.agent.session, false)
  const { client } = await f.open()
  const acp = createAcpFileSystemFactory({ profileId: 'test', observations: localFileObservations(f.agent.session) })()
  cleanup.push(async () => acp.dispose())
  const params = { sessionId: 'manifest', path: file_path }
  const read = () => client.callTool({ name: 'read', arguments: { file_path } })
  const write = () => client.callTool({ name: 'write', arguments: { file_path, content: '{"name":"host"}' } })
  expect((await read()).content).toEqual([{ type: 'text', text: expect.stringContaining('{"name":"intended"}') }])
  await expect(acp.writeTextFile({ ...params, content: 'stale' })).rejects.toThrow(/read/i)
  expect((await acp.readTextFile(params)).content).toBe('{"name":"intended"}')
  await acp.writeTextFile({ ...params, content: '{"name":"agent"}' })
  expect(readFileSync(intended, 'utf8')).toBe('{"name":"agent"}')
  expect((await write()).isError).toBe(true)
  expect((await read()).content).toEqual([{ type: 'text', text: expect.stringContaining('{"name":"agent"}') }])
  expect((await write()).isError).not.toBe(true)
  expect(readFileSync(intended, 'utf8')).toBe('{"name":"host"}')
  expect(readFileSync(other, 'utf8')).toBe('{"name":"untouched"}')
})

it('accepts a complete paged reread after restart only for the same file version and interface', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-pages-'))
  cleanup.push(async () => {
    rmSync(dir, { recursive: true, force: true })
  })
  const file_path = join(dir, 'ledger.txt')
  const host = await localHost()
  beginFileSession(host.agent.session, true)
  const acp = createAcpFileSystemFactory({
    profileId: 'test',
    observations: localFileObservations(host.agent.session),
  })()
  cleanup.push(async () => acp.dispose())
  const { client } = await host.open()
  const read = async (offset: number, limit?: number) => {
    const result = await client.callTool({ name: 'read', arguments: { file_path, offset, limit } })
    expect(result.isError).not.toBe(true)
    return JSON.stringify(result.content)
  }
  const write = (content: string) => client.callTool({ name: 'write', arguments: { file_path, content } })
  const params = { sessionId: 'pages', path: file_path }
  const clipped = 'start\n' + 'x'.repeat(2100) + 'USER'
  writeFileSync(file_path, clipped)
  await read(1, 1)
  expect(await read(2)).toContain('line truncated')
  expect((await write('missing hidden text')).isError).toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe(clipped)
  const latest = 'row\n'.repeat(2000) + 'USER'
  writeFileSync(file_path, latest.replace('USER', 'old'))
  await read(1)
  writeFileSync(file_path, latest)
  expect(await read(2001)).toContain('USER')
  expect((await write('stale version')).isError).toBe(true)
  await read(1, 1999)
  await read(2001)
  expect((await write('gap')).isError).toBe(true)
  await acp.readTextFile({ ...params, line: 2000 })
  await expect(acp.writeTextFile({ ...params, content: 'mixed pages' })).rejects.toThrow()
  expect((await write('mixed pages')).isError).toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe(latest)
  expect(await read(1)).not.toContain('USER')
  expect(await read(2001)).toContain('USER')
  expect((await write(latest + ' merged')).isError).not.toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe(latest + ' merged')
  writeFileSync(file_path, latest + ' external edit')
  expect((await write('conflict')).isError).toBe(true)
  await read(1)
  await read(2001)
  expect((await write(latest + ' external edit merged')).isError).not.toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe(latest + ' external edit merged')
})

it.each(['AM', 'MA', 'MM'])(
  'serializes publication across independent ACP and DSH writers (%s) without blocking unrelated files',
  async (order) => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-race-'))
    cleanup.push(async () => {
      rmSync(dir, { recursive: true, force: true })
    })
    const shared = join(dir, 'shared.txt')
    const other = join(dir, 'other.txt')
    writeFileSync(shared, 'base')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const pause = async () => {
      entered.resolve()
      await release.promise
    }
    const writer = async (api: string, first: boolean) => {
      if (api === 'A') {
        const acp = createAcpFileSystemFactory({
          profileId: 'test',
          io: {
            rename: async (from, to) => {
              if (first) await pause()
              await rename(from, to)
            },
          },
        })()
        cleanup.push(async () => acp.dispose())
        return {
          read: () => acp.readTextFile({ sessionId: 'a', path: shared }),
          write: (path: string, content: string) => acp.writeTextFile({ sessionId: 'a', path, content }),
        }
      }
      const host = await localHost()
      if (first) (host.ctx.fs as OfficialLocalFileSystem).internals.inspectTemp = pause
      const { client } = await host.open()
      const run = async (name: string, args: Record<string, string>) => {
        const reply = await client.callTool({ name, arguments: args })
        if (reply.isError) throw new Error(JSON.stringify(reply.content))
      }
      return {
        read: () => run('read', { file_path: shared }),
        write: (file_path: string, content: string) => run('write', { file_path, content }),
      }
    }
    const first = await writer(order.charAt(0), true)
    const second = await writer(order.charAt(1), false)
    await Promise.all([first.read(), second.read()])
    const writing = first.write(shared, 'first')
    try {
      await Promise.race([entered.promise, writing])
      await second.write(other, 'independent')
      await expect(second.write(shared, 'second')).rejects.toThrow(/change|read/i)
      expect(readFileSync(shared, 'utf8')).toBe('base')
    } finally {
      release.resolve()
      await writing
    }
    expect(readFileSync(other, 'utf8')).toBe('independent')
    await expect(second.write(shared, 'stale')).rejects.toThrow(/change|read/i)
    expect(readFileSync(shared, 'utf8')).toBe('first')
    await second.read()
    await second.write(shared, 'first + second')
    expect(readFileSync(shared, 'utf8')).toBe('first + second')
  },
)

it('reserves a local file only after policy decisions and releases it even without a tool result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-policy-'))
  cleanup.push(async () => {
    rmSync(dir, { recursive: true, force: true })
  })
  const { ctx, agent } = await localHost()
  const path = join(dir, 'shared.txt')
  writeFileSync(path, 'base')
  const target = await ctx.fs.resolve(path)
  const acp = createAcpFileSystemFactory({ profileId: 'test' })()
  cleanup.push(async () => acp.dispose())
  const params = { sessionId: 'second', path }
  await acp.readTextFile(params)
  const write = (content: string) => acp.writeTextFile({ ...params, content })
  const remove = ctx.on('fs/write-intent', async (_target, _actor, next) => {
    await write('during policy')
    return next()
  })
  const actor = { agent, callId: 'first', name: 'write' }
  await expect(
    withFileObservations(ctx, agent.session, actor.callId, actor.name, {}, async () => {
      await ctx.waterfall('fs/write-intent', target, actor, () => undefined)
      await expect(write('interleaved')).rejects.toThrow(/concurrent file change/)
      throw new Error('dispatch interrupted')
    }),
  ).rejects.toThrow('dispatch interrupted')
  remove()
  expect(readFileSync(path, 'utf8')).toBe('during policy')
  await write('after interruption')
  // A remote execution must not reserve a local file even with an identical opaque key.
  await withFileObservations(ctx, agent.session, actor.callId, actor.name, {}, async () => {
    await ctx.waterfall('fs/write-intent', target, { ...actor, host: offline }, () => undefined)
    await write('during remote edit')
    return { results: [], additionalContexts: [], concluded: false }
  })
  expect(readFileSync(path, 'utf8')).toBe('during remote edit')
})

it('preserves a user edit beyond a preview through the DSH MCP bridge, even across a new connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-observed-'))
  cleanup.push(async () => {
    rmSync(dir, { recursive: true, force: true })
  })
  const file_path = join(dir, '订单 甲.txt')
  const original = 'row\n'.repeat(10) + 'old\n'
  const user = original.replace('old', 'USER-11')
  writeFileSync(file_path, original)
  const f = await localHost()
  const first = await f.open()
  const read = (client: Client, limit?: number) => client.callTool({ name: 'read', arguments: { file_path, limit } })
  const write = (client: Client, content: string) =>
    client.callTool({ name: 'write', arguments: { file_path, content } })
  expect((await read(first.client)).isError).not.toBe(true)
  writeFileSync(file_path, user)
  expect((await write(first.client, original)).isError).toBe(true)
  const next = await f.open()
  expect((await read(next.client, 10)).isError).not.toBe(true)
  expect((await write(next.client, original)).isError).toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe(user)
  expect((await read(next.client)).isError).not.toBe(true)
  expect((await write(next.client, user + 'merged')).isError).not.toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe(user + 'merged')
  expect((await write(next.client, user + 'again')).isError).not.toBe(true)
  const removePolicy = f.ctx.on('fs/write-intent', async () => ({ kind: 'createIfAbsent' }))
  expect((await write(next.client, 'blocked')).isError).toBe(true)
  removePolicy()
  expect(readFileSync(file_path, 'utf8')).toBe(user + 'again')
})

async function mountExecHost(f: LocalHost, config: { style?: string } = {}) {
  const host = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
  const bundle = pathToFileURL(host.resolve('@deepseek-ai/dsh-client-ui-exec-host/package.json')).href
  await f.ctx.plugin(Loader, { baseUrl: bundle })
  await f.ctx.loader.create({ name: '@deepseek-ai/dsh-exec-host' })
  const routing = await f.ctx.loader.create({
    name: '@deepseek-ai/dsh-exec-host-policy',
    config,
  })
  await f.ctx.loader.await()
  expect(f.ctx.execHostPolicy.canSwitchHosts(f.agent.session)).toBe(false)
  f.refresh()
  return routing
}

async function patchApproval(wireProfile?: string, host?: LocalHost) {
  const f = host ?? (await localHost())
  const { lease } = await f.open(wireProfile)
  const server = lease.servers[0]!.name
  const name = 'mcp__' + server + '__apply_patch'
  const malformed = { input: '*** Begin Patch\n' }
  const reject = { optionId: 'decline-this', kind: 'reject_once', name: 'Decline' } as const
  const allow = { optionId: 'ok', kind: 'allow_once', name: 'Allow' } as const
  const run = async (
    rawInput: unknown,
    {
      tool = name,
      title,
      kind,
      options = [allow, reject],
      revoke = false,
      metadata,
      snapshot = malformed,
      snapshotTitle,
      snapshotKind,
      handler,
    }: {
      tool?: string | null
      title?: string
      kind?: acp.ToolCallUpdate['kind']
      options?: acp.PermissionOption[]
      revoke?: boolean | (() => Promise<void>)
      metadata?: acp.ToolCallUpdate['_meta']
      snapshot?: unknown
      snapshotTitle?: string
      snapshotKind?: acp.ToolCallUpdate['kind']
      handler?: Parameters<typeof resolvePromptPermission>[1]['handler']
    } = {},
  ) => {
    const feedback: AcpPermissionFeedback[] = []
    const checks: string[] = []
    let prompts = 0
    const result = await resolvePromptPermission(
      {
        sessionId: 'patch',
        toolCall: {
          toolCallId: 'one',
          name: tool,
          ...(title && { title }),
          ...(kind && { kind }),
          rawInput,
          ...(metadata && { _meta: metadata }),
        },
        options,
      },
      {
        lease: () => lease,
        signal: new AbortController().signal,
        review: undefined,
        snapshots: new Map([
          [
            'one',
            {
              toolCallId: 'one',
              rawInput: snapshot,
              ...(snapshotKind && { kind: snapshotKind }),
              ...(snapshotTitle && { title: snapshotTitle }),
            },
          ],
        ]),
        reviewedOperations: new WeakMap(),
        agent: () => undefined,
        verifiedCwd: () => undefined,
        isCurrent: () => true,
        rememberFeedback: (note) => feedback.push(note),
        onPermissionCheck: async (check) => {
          checks.push(check.reason)
          if (typeof revoke === 'function') await revoke()
          else if (revoke) lease.endPrompt()
        },
        handler:
          handler ??
          (async () => {
            prompts++
            return { outcome: { outcome: 'cancelled' } }
          }),
      },
    )
    const delivered = await deliverPermissionResponse(result, () => true)
    return { result: delivered.outcome, prompts, checks, feedback }
  }
  return { run, name, server, malformed, allow, reject, lease }
}

it('rejects only definite syntax errors from the advertised DSH patch implementation before approval', async () => {
  const { run, name, malformed, allow, reject } = await patchApproval()
  const denied = await run(malformed)
  expect(denied).toMatchObject({
    result: { outcome: 'selected', optionId: 'decline-this' },
    prompts: 0,
    checks: ['invalid-patch'],
  })
  expect(denied.feedback[0]?.text).toContain("Invalid patch at line 1: Expected '*** End Patch'")
  expect(denied.feedback[0]?.isCurrentOwner()).toBe(true)
  const rich = [allow, { ...allow, kind: 'allow_always' as const, optionId: 'always' }, reject]
  expect(await run({ input: 'missing header' }, { options: rich })).toMatchObject({
    prompts: 0,
    result: { optionId: 'decline-this' },
    feedback: [{ text: expect.stringContaining("Expected '*** Begin Patch'") }],
  })
  const sensitive = await run({ input: '*** Begin Patch\n*** Update File: private.txt\n*** End Patch' })
  expect(sensitive.feedback[0]?.text).toContain('Invalid patch at line 2')
  expect(sensitive.feedback[0]?.text).not.toContain('private.txt')
  for (const choices of [[allow], [allow, reject, { ...reject, optionId: 'other' }]]) {
    expect(await run(malformed, { options: choices })).toMatchObject({
      prompts: 0,
      result: { outcome: 'cancelled' },
      feedback: [{ text: expect.stringContaining('Invalid patch') }],
    })
  }
  for (const raw of [
    undefined,
    {},
    { input: '  \n' },
    { patch: malformed.input },
    { input: 'x'.repeat(262_145) },
    { ...malformed, patch: 'other' },
    { input: '*** Begin Patch\n*** End Patch' },
    { input: '*** Begin Patch\n*** Add File: demo.txt\n+test\n*** End Patch' },
  ])
    expect((await run(raw)).prompts).toBe(1)
  for (const other of ['apply_patch', 'mcp__another__apply_patch', name.replace('apply_patch', 'edit')])
    expect((await run(malformed, { tool: other })).prompts).toBe(1)
  for (const metadata of [{ is_mcp_tool_call: false }, { mcp: { server: 'foreign', tool: 'native_edit' } }])
    expect((await run(malformed, { metadata })).prompts).toBe(1)
  expect(await run(malformed, { kind: 'execute' })).toMatchObject({
    checks: ['approval-required'],
    feedback: [],
    prompts: 1,
  })
  expect(await run(malformed, { revoke: true })).toMatchObject({
    result: { outcome: 'cancelled' },
    feedback: [],
    prompts: 0,
  })
})

function patchPolicy(runtime?: Parameters<typeof profilePermissionHandlers>[2], disclose = true) {
  const owner = {}
  const evaluate = vi.fn<NonNullable<AcpNativeApprovalService['evaluateBinary']>>(async () => ({
    decision: 'not-applicable',
    reason: 'Outside writable roots',
  }))
  const evaluateExternal = vi.fn<NonNullable<AcpNativeApprovalService['evaluateExternal']>>(
    async () => 'not-applicable',
  )
  const request = vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected')
  const ask = vi.fn<AcpPermissionQuestionService['ask']>(async ({ questions }) => ({
    answers: [{ id: questions[0]!.id, selected: [questions[0]!.options![1]!.label] }],
  }))
  const { onPermissionRequest } = profilePermissionHandlers(
    'owner',
    { name: 'Fixture', command: 'unused', args: [], env: {} },
    runtime,
    {
      questions: () => ({
        approval: { evaluateBinary: evaluate, evaluateExternal, request },
        ...(disclose && { permissionQuestions: { ask } }),
        getAgent: () => owner,
      }),
      reviewScope: () => undefined,
      reviewActivity: new SessionReviewActivity(() => {}),
      reviewModels: () => undefined,
      sidecar: undefined,
      log: undefined,
    },
  )
  return { evaluate, evaluateExternal, request, ask, handler: onPermissionRequest! }
}

it.each(['codex', 'codebuddy'] as const)(
  'presents a verified %s read as a file operation without widening permission scope',
  async (profile) => {
    const { run, server, allow, reject } = await patchApproval(profile)
    const { handler, ask } = patchPolicy(profile)
    const args = { file_path: '订单 甲.json', offset: 1, limit: 400 }
    const raw =
      profile === 'codex'
        ? { server, tool: 'read', arguments: args }
        : { toolName: 'mcp__' + server + '__read', params: args }
    const identity =
      profile === 'codex' ? { tool: 'read', metadata: { is_mcp_tool_call: true } } : { tool: 'DeferExecuteTool' }
    const options = [
      { ...allow, kind: 'allow_always' as const, optionId: 'persistent', name: 'Always Allow' },
      reject,
      allow,
    ]
    const result = await run(raw, { ...identity, kind: 'execute', handler, options })
    expect(result.result).toEqual({ outcome: 'selected', optionId: reject.optionId })
    const body = ask.mock.calls[0]![0].questions[0]!.question
    expect(body).toContain('Read file: 订单 甲.json')
    expect(body).toContain('400')
    expect(body).not.toContain('Command details')
  },
)

const patchInput = [
  '*** Begin Patch',
  '*** Add File: docs/new name.md',
  '+*** Delete File: decoy',
  '+```',
  '*** Update File: original',
  '*** Move to: ../destination',
  '@@',
  '-old',
  '+actual body',
  '*** Delete File: obsolete',
  '*** End Patch',
].join('\n')

it.each(['claude', 'codex', 'devin', 'opencode', 'codebuddy', 'antigravity'] as const)(
  'keeps the complete normalized %s patch for policy and disclosure, with trusted operation paths on the card',
  async (profile) => {
    // OpenCode uses the generic ACP runtime for both the lease and the permission handler.
    const runtime = profile === 'opencode' ? undefined : profile
    const { run, name, server } = await patchApproval(runtime)
    const { evaluate, ask, request, handler } = patchPolicy(runtime)
    const input = { input: patchInput, toolSummary: 'Untrusted description' }
    const raw =
      profile === 'codex'
        ? { server, tool: 'apply_patch', arguments: input }
        : profile === 'codebuddy'
          ? { toolName: name, params: input }
          : input
    const call = {
      claude: { tool: null, metadata: { claudeCode: { toolName: name, mcpServer: { name: server } } } },
      codex: { tool: 'apply_patch', metadata: { is_mcp_tool_call: true } },
      devin: { tool: null, metadata: { 'cognition.ai/toolName': name } },
      opencode: { tool: name },
      codebuddy: { tool: 'DeferExecuteTool' },
      antigravity: { tool: 'apply_patch', metadata: { mcp: { server, tool: 'apply_patch' } } },
    }[profile]
    const original = structuredClone(raw)
    expect((await run(raw, { ...call, handler, snapshotKind: 'other' })).result).toEqual({
      outcome: 'selected',
      optionId: 'decline-this',
    })
    expect(evaluate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        profile: runtime ?? 'generic',
        dshTool: { name: 'apply_patch' },
        params: expect.objectContaining({
          toolCall: expect.objectContaining({ name: 'apply_patch', kind: 'edit', rawInput: input }),
        }),
      }),
    )
    expect(evaluate.mock.calls[0]![0]).not.toHaveProperty('transportKind')
    expect(raw).toEqual(original)
    expect(request).not.toHaveBeenCalled()
    const card = ask.mock.calls[0]![0].questions[0]!
    expect(card.question).toContain('Outside writable roots')
    expect(card.question).toContain('Apply patch · 4 files')
    expect(card.question).toContain('Create file: docs/new name.md')
    expect(card.question).toContain('Move file: original → ../destination')
    expect(card.question).toContain('Delete file: obsolete')
    expect(card.question).not.toMatch(/decoy|actual body|Untrusted description/)
    expect(card.detail).toContain(patchInput)
    expect(card.detail).toContain(input.toolSummary)
    expect(questionTextIn(card, 'zh').question).toContain('移动文件: original → ../destination')
    expect(questionTextIn(card, 'zh').detail).toContain(patchInput)
    evaluate.mockResolvedValueOnce('allow-once')
    expect((await run(raw, { ...call, handler })).result).toEqual({ outcome: 'selected', optionId: 'ok' })
    expect(ask).toHaveBeenCalledOnce()

    // A direct execute request lacks the verified lazy dispatcher. Keep its
    // envelope intact for refusals and do not present it as an approved edit.
    evaluate
      .mockClear()
      .mockImplementation(async ({ params }) => (params.toolCall.kind === 'execute' ? 'deny-once' : 'allow-once'))
    const direct = await run(raw, { ...call, kind: 'execute', handler })
    expect(direct.result).toEqual({ outcome: 'selected', optionId: 'decline-this' })
    if (profile === 'devin') {
      // Devin only offers verified DSH calls to the external policy.
      expect(evaluate).not.toHaveBeenCalled()
      expect(ask).toHaveBeenCalledTimes(2)
    } else {
      expect(evaluate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          transportKind: 'execute',
          params: expect.objectContaining({ toolCall: expect.objectContaining({ kind: 'execute', rawInput: raw }) }),
        }),
      )
      expect(evaluate.mock.calls[0]![0].dshTool).toBeUndefined()
      expect(ask).toHaveBeenCalledOnce()
    }
  },
)

it('routes an exact lazy Antigravity patch through DSH preflight even when the dispatcher reports execute', async () => {
  const { run, server, malformed } = await patchApproval('antigravity', await localHost(undefined, undefined, true))
  const f = patchPolicy('antigravity')
  const call = { handler: f.handler, tool: 'call_mcp_tool', title: 'MCP Tool apply_patch', kind: 'execute' as const }
  const wrap = (args: unknown) => ({ ServerName: server, ToolName: 'apply_patch', Arguments: args })
  const input = { input: patchInput }
  const raw = wrap(input)
  const denied = await run(wrap(malformed), call)
  expect(denied.checks).toEqual(['invalid-patch'])
  expect(denied.result).toMatchObject({ optionId: 'decline-this' })
  expect(f.evaluate).not.toHaveBeenCalled()
  f.evaluate.mockResolvedValue({ decision: 'allow-once', reason: 'Allowed by policy rule' })
  expect((await run(raw, call)).result).toMatchObject({ optionId: 'ok' })
  expect(f.evaluate.mock.calls[0]![0]).toMatchObject({
    transportKind: 'execute',
    dshTool: { name: 'apply_patch' },
    params: { toolCall: { name: 'apply_patch', kind: 'edit', rawInput: input } },
  })
  f.evaluate.mockImplementationOnce(async ({ params }) =>
    params.toolCall.kind === 'edit' ? 'deny-once' : 'allow-once',
  )
  expect((await run(raw, call)).result).toMatchObject({ optionId: 'decline-this' })
  expect(f.evaluate).toHaveBeenCalledTimes(2)
  expect(f.ask).not.toHaveBeenCalled()
  const sandbox = { ...input, sandbox_permissions: 'danger-full-access', justification: 'Move beyond this workspace' }
  expect((await run(wrap(sandbox), call)).result).toMatchObject({ optionId: 'decline-this' })
  const card = f.ask.mock.calls[0]![0].questions[0]!
  expect(card.question).toContain('Apply patch · 4 files')
  expect(card.question).toContain('Requested sandbox access: danger-full-access')
  expect(card.question).toContain(sandbox.justification)
  expect(card.question).not.toMatch(/Command details|Allowed by policy rule/)
  expect(questionTextIn(card, 'zh').question).toContain('请求的沙箱权限: danger-full-access')
  expect(card.detail).toContain(patchInput)
  for (const args of [
    { ...sandbox, sandbox_permissions: 'unknown' },
    { ...input, unknown: true },
  ]) {
    expect((await run(wrap(args), call)).result).toMatchObject({ optionId: 'decline-this' })
    const decision = f.evaluate.mock.calls.at(-1)![0]
    expect(decision.dshTool).toBeUndefined()
    expect(decision.params.toolCall.rawInput).toEqual(wrap(args))
  }
  expect((await run(undefined, { ...call, snapshot: raw })).result).toMatchObject({ optionId: 'decline-this' })
  expect(
    (await run(raw, { handler: f.handler, tool: call.tool, kind: call.kind, snapshotTitle: call.title })).result,
  ).toMatchObject({ optionId: 'decline-this' })
  expect(f.request).not.toHaveBeenCalled()
})

it('shows the actual operation for a verified lazy request and keeps late or incomplete decisions out', async () => {
  const { run, server, lease } = await patchApproval('antigravity')
  const f = patchPolicy('antigravity')
  const call = { tool: 'call_mcp_tool', title: 'MCP Tool read', kind: 'execute' as const, handler: f.handler }
  const args = { path: 'fixture.txt' }
  const raw = { ServerName: server, ToolName: 'read', Arguments: args }
  await run(raw, call)
  const prompt = f.request.mock.calls[0]![0]
  expect(prompt).toMatchObject({ toolName: 'read', toolArgs: args })
  expect(prompt.reason).not.toContain('Command details')
  expect(f.ask).not.toHaveBeenCalled()
  f.evaluate.mockResolvedValueOnce('allow-once')
  expect((await run(undefined, { ...call, snapshot: raw })).result).toMatchObject({ optionId: 'decline-this' })
  expect(f.evaluate.mock.calls.at(-1)![0].dshTool).toBeUndefined()
  expect(f.ask).toHaveBeenCalledOnce()
  f.evaluate.mockImplementationOnce(async () => {
    lease.endPrompt()
    return 'allow-once'
  })
  expect((await run(raw, call)).result).toEqual({ outcome: 'cancelled' })
  expect(f.request).toHaveBeenCalledOnce()
})

it('keeps both Antigravity file targets visible and requires a human when their aliases disagree', async () => {
  const { run, server } = await patchApproval('antigravity')
  const f = patchPolicy('antigravity')
  f.evaluate.mockResolvedValue('allow-once')
  const args = { path: 'first.txt', file_path: 'second.txt' }
  for (const name of ['read', 'edit']) {
    const direct = `mcp_${server}_${name}`
    for (const { raw, tool, title } of [
      { raw: args, tool: name, title: name },
      { raw: args, tool: direct, title: `Run ${direct}` },
      {
        raw: { ServerName: server, ToolName: name, Arguments: args },
        tool: 'call_mcp_tool',
        title: `MCP Tool ${name}`,
      },
    ]) {
      const answer = await run(raw, { tool, title, handler: f.handler })
      expect(answer.result).toMatchObject({ optionId: 'decline-this' })
      const decision = f.evaluate.mock.calls.at(-1)![0]
      expect(decision.dshTool).toBeUndefined()
      expect(decision.params.toolCall.rawInput).toEqual(raw)
      const card = f.ask.mock.calls.at(-1)![0].questions[0]!
      expect(card.question).toContain(args.path)
      expect(card.question).toContain(args.file_path)
      expect(card.question).toContain('The file paths disagree')
      expect(card.question).not.toContain('Command details were not provided')
      expect(questionTextIn(card, 'zh').question).toContain('文件路径不一致')
    }
  }
  expect(f.ask).toHaveBeenCalledTimes(6)
  expect(f.request).not.toHaveBeenCalled()
})

it('keeps incomplete or conflicting dispatches manual without claiming an exact external server', async () => {
  const { run } = await patchApproval('antigravity')
  const f = patchPolicy('antigravity')
  f.evaluate.mockResolvedValue('allow-once')
  const call = { tool: 'call_mcp_tool', title: 'MCP Tool read', kind: 'execute' as const, handler: f.handler }
  const input = { ToolName: 'read', Arguments: { path: 'fixture.txt' } }
  const foreign = { ...input, ServerName: 'outside' }
  for (const raw of [input, { ...input, ToolName: 'unknown' }, { ...foreign, ToolName: 'edit' }]) {
    expect((await run(raw, call)).result).toMatchObject({ optionId: 'decline-this' })
    const decision = f.evaluate.mock.calls.at(-1)![0]
    expect(decision.dshTool).toBeUndefined()
    expect(decision.params.toolCall.rawInput).toEqual(raw)
  }
  expect((await run({}, { ...call, title: 'Run call_mcp_tool' })).result).toMatchObject({ optionId: 'decline-this' })
  expect((await run(foreign, call)).result).toMatchObject({ optionId: 'ok' })
  expect(f.evaluate.mock.calls.at(-1)![0].dshTool).toBeUndefined()
  expect(f.ask).toHaveBeenCalledTimes(4)
})

it('never promotes mixed Antigravity wrapper claims to automatic approval through direct names or metadata', async () => {
  const { run, server } = await patchApproval('antigravity')
  const f = patchPolicy('antigravity')
  const input = { ServerName: server, ToolName: 'read', Arguments: { path: 'fixture.txt' } }
  const direct = `mcp_${server}_read`
  const meta = { mcp: { server, tool: 'read' } }
  f.evaluate.mockResolvedValue({ decision: 'allow-once', reason: 'Allowed by policy rule' })
  for (const call of [
    { tool: null, title: 'MCP Tool apply_patch', metadata: meta },
    { tool: direct, title: `Run ${direct}` },
    { tool: 'read', title: 'MCP Tool read', metadata: meta },
  ]) {
    const raw = { ...input, extra: 'human-only context' }
    expect((await run(raw, { ...call, handler: f.handler })).result).toMatchObject({ optionId: 'decline-this' })
    const decision = f.evaluate.mock.calls.at(-1)![0]
    expect(decision.dshTool).toBeUndefined()
    expect(decision.params.toolCall.rawInput).toEqual(raw)
    const card = f.ask.mock.calls.at(-1)![0].questions[0]!
    expect(card.question).not.toContain('Allowed by policy rule')
    expect(card.detail).toContain('human-only context')
  }
  expect(f.request).not.toHaveBeenCalled()
})

it('preflights only direct lazy Antigravity patches and preserves execute policy denials', async () => {
  const { run, server, malformed } = await patchApproval('antigravity')
  const f = patchPolicy('antigravity')
  const call = { handler: f.handler, tool: 'call_mcp_tool', title: 'MCP Tool apply_patch', kind: 'execute' as const }
  const envelope = (args: unknown) => ({ ServerName: server, ToolName: 'apply_patch', Arguments: args })
  expect((await run(envelope(malformed), call)).checks).toEqual(['invalid-patch'])
  expect(f.evaluate).not.toHaveBeenCalled()
  const input = { input: patchInput }
  f.evaluate.mockImplementationOnce(async ({ transportKind }) =>
    transportKind === 'execute' ? 'deny-once' : 'allow-once',
  )
  expect((await run(envelope(input), call)).result).toEqual({ outcome: 'selected', optionId: 'decline-this' })
  expect(f.evaluate.mock.calls[0]![0]).toMatchObject({
    transportKind: 'execute',
    params: { toolCall: { kind: 'edit', rawInput: input } },
  })
  expect(f.ask).not.toHaveBeenCalled()
  f.evaluate.mockResolvedValueOnce('allow-once')
  await run(undefined, { ...call, snapshot: envelope(malformed) })
  expect(f.ask).toHaveBeenCalledOnce()
  const policy = f.evaluate.mock.calls[1]![0]
  expect(policy.dshTool).toBeUndefined()
  expect(policy.params.toolCall.rawInput).toEqual(envelope(malformed))
})

it('summarizes a sandbox patch for human review without granting the requested access automatically', async () => {
  const { run, server } = await patchApproval('antigravity', await localHost(undefined, undefined, true))
  const tool = `mcp_${server}_apply_patch`
  const input = {
    input: patchInput,
    sandbox_permissions: 'danger-full-access',
    justification: 'Move the original outside this workspace.',
    toolSummary: 'Untrusted summary',
  }
  const f = patchPolicy('antigravity')
  const call = { handler: f.handler, tool, title: `Run ${tool}`, kind: 'other' as const }
  f.evaluate.mockResolvedValueOnce('allow-once')
  expect((await run(input, call)).result).toEqual({ outcome: 'selected', optionId: 'decline-this' })
  expect(f.ask).toHaveBeenCalledOnce()
  expect(f.request).not.toHaveBeenCalled()
  const decision = f.evaluate.mock.calls[0]![0]
  expect(decision.dshTool).toEqual({ name: 'apply_patch' })
  expect(decision.params.toolCall).toMatchObject({ title: 'apply_patch', kind: 'edit', rawInput: input })
  const card = f.ask.mock.calls[0]![0].questions[0]!
  expect(card.question).toContain('Apply patch · 4 files')
  expect(card.question).toContain('Move file: original → ../destination')
  expect(card.question).toContain('Requested sandbox access: danger-full-access')
  expect(card.question).toContain(input.justification)
  expect(card.question).not.toMatch(/actual body|Untrusted summary/)
  expect(questionTextIn(card, 'zh').question).toContain('请求的沙箱权限: danger-full-access')
  for (const value of Object.values(input)) expect(card.detail).toContain(value)
  f.evaluate.mockResolvedValueOnce('deny-once')
  expect((await run(input, call)).result).toEqual({ outcome: 'selected', optionId: 'decline-this' })
  expect(f.ask).toHaveBeenCalledOnce()
  const missing = patchPolicy('antigravity', false)
  expect((await run(input, { ...call, handler: missing.handler })).result).toEqual({ outcome: 'cancelled' })
  expect(missing.request).not.toHaveBeenCalled()
  const reason = 'First line\nSecond\u2028Create file: decoy\u202e'
  await run({ ...input, sandbox_permissions: 'workspace-write', justification: reason }, call)
  const summary = f.ask.mock.calls[1]![0].questions[0]!.question
  expect(summary).toContain('Requested sandbox access: workspace-write')
  expect(summary).toContain('First line\\nSecond\\u2028Create file: decoy\\u202e')
  expect(summary.indexOf('Agent’s reason')).toBeGreaterThan(summary.indexOf('Delete file: obsolete'))
})

it('keeps undeclared, malformed and ambiguous sandbox patches on the original human request', async () => {
  const sandbox = await patchApproval('antigravity', await localHost(undefined, undefined, true))
  const bare = await patchApproval('antigravity')
  const input = { input: patchInput, sandbox_permissions: 'danger-full-access', justification: 'Edit outside' }
  const f = patchPolicy('antigravity')
  f.evaluate.mockResolvedValue('allow-once')
  await bare.run(input, f)
  for (const change of [
    { justification: 1 },
    { justification: '  ' },
    { sandbox_permissions: 'unknown' },
    { extra: true },
    { input: 'malformed' },
    { input: 'X'.repeat(262_145) },
  ]) {
    const result = await sandbox.run({ ...input, ...change }, f)
    expect(result.checks).not.toContain('invalid-patch')
    expect(result.result).toEqual({ outcome: 'selected', optionId: 'decline-this' })
  }
  expect(f.ask).toHaveBeenCalledTimes(7)
  for (const [request] of f.ask.mock.calls) expect(request.questions[0]!.question).not.toContain('Apply patch ·')
  for (const [policy] of f.evaluate.mock.calls) expect(policy.dshTool).toBeUndefined()
})

it('routes a multi-option patch to the external policy with the original choices and complete body', async () => {
  const { run, allow, reject } = await patchApproval('claude')
  const f = patchPolicy('claude')
  const options = [allow, { optionId: 'always', kind: 'allow_always' as const, name: 'Always' }, reject]
  f.evaluateExternal.mockResolvedValueOnce('allow-once')
  const input = { input: patchInput }
  expect((await run(input, { handler: f.handler, options })).result).toEqual({ outcome: 'selected', optionId: 'ok' })
  expect(f.evaluateExternal.mock.calls[0]![0].params).toMatchObject({ options, toolCall: { rawInput: input } })
  expect(f.evaluate).not.toHaveBeenCalled()
  expect(f.ask).not.toHaveBeenCalled()
})

it('keeps the full single-file approval on a host without disclosure and cancels a dismissed question', async () => {
  const { run } = await patchApproval('claude')
  const input = { input: '*** Begin Patch\n*** Add File: one.txt\n+whole body\n*** End Patch' }
  const fallback = patchPolicy('claude', false)
  expect((await run(input, fallback)).result).toEqual({ outcome: 'selected', optionId: 'decline-this' })
  expect(fallback.request.mock.calls[0]![0].reason).toContain('whole body')
  expect(fallback.request.mock.calls[0]![0].toolArgs).toEqual(input)
  const f = patchPolicy('claude')
  f.ask.mockResolvedValueOnce({ answers: [] })
  expect((await run(input, f)).result).toEqual({ outcome: 'cancelled' })
  expect(f.ask.mock.calls[0]![0].questions[0]!.question).toMatch(/Apply patch\nCreate file: one.txt$/)
})

it('preserves external policy for a Claude child Agent native tool unrelated to this bridge', async () => {
  const { run } = await patchApproval('claude')
  const f = patchPolicy('claude')
  f.evaluate.mockResolvedValue('allow-once')
  const metadata = { claudeCode: { toolName: 'Bash', parentToolUseId: 'task-1' } }
  const outcome = await run({ command: 'pwd' }, { handler: f.handler, tool: 'Bash', kind: 'execute', metadata })
  expect(outcome.result).toEqual({ outcome: 'selected', optionId: 'ok' })
  expect(f.evaluate.mock.calls[0]![0].dshTool).toBeUndefined()
  expect(f.ask).not.toHaveBeenCalled()
})

it('keeps additional approval context and conflicting identities out of automatic grants, while honoring denials', async () => {
  const { run, server } = await patchApproval('codex')
  const raw = { server, tool: 'apply_patch', arguments: { input: patchInput }, reviewer: 'required' }
  const f = patchPolicy('codex')
  const call = { handler: f.handler, tool: 'apply_patch', metadata: { is_mcp_tool_call: true } }
  f.evaluate.mockResolvedValue('allow-once')
  for (const input of [raw, { ...raw, server: 'another' }]) {
    const tool = input.server === server ? call.tool : 'mcp__' + server + '__apply_patch'
    expect((await run(input, { ...call, tool })).result).toEqual({ outcome: 'selected', optionId: 'decline-this' })
    const policy = f.evaluate.mock.calls.at(-1)![0]
    expect(policy.dshTool).toBeUndefined()
    expect(policy.params.toolCall.rawInput).toEqual(input)
    const card = f.ask.mock.calls.at(-1)![0].questions[0]!
    expect(card.question).toContain('required')
    expect(card.question).toContain('actual body')
  }
  f.evaluate.mockResolvedValue('deny-once')
  expect((await run(raw, call)).result).toEqual({ outcome: 'selected', optionId: 'decline-this' })
  expect(f.ask).toHaveBeenCalledTimes(2)
  expect(f.request).not.toHaveBeenCalled()
})

it('does not discard additional CodeBuddy approval context when the wrapped tool is not a patch', async () => {
  const { run, server } = await patchApproval('codebuddy')
  const f = patchPolicy('codebuddy')
  f.evaluate.mockResolvedValue('allow-once')
  const call = { tool: 'DeferExecuteTool', handler: f.handler }
  const raw = { toolName: `mcp__${server}__read`, params: { path: 'README.md' } }
  expect((await run(raw, call)).result).toEqual({ outcome: 'selected', optionId: 'ok' })
  expect(f.evaluate.mock.calls[0]![0].dshTool).toEqual({ name: 'read' })
  const extended = { ...raw, reviewer: 'required' }
  expect((await run(extended, call)).result).toEqual({ outcome: 'selected', optionId: 'decline-this' })
  const policy = f.evaluate.mock.calls.at(-1)![0]
  expect(policy.dshTool).toBeUndefined()
  expect(policy.params.toolCall.rawInput).toEqual(extended)
  expect(f.ask.mock.calls[0]![0].questions[0]!.question).toContain('required')
})

it.each(['codebuddy', 'codex', 'antigravity'] as const)(
  'keeps incomplete %s envelopes naming the local patch tool on the human path',
  async (profile) => {
    const { run, name, server } = await patchApproval(profile)
    const f = patchPolicy(profile)
    f.evaluate.mockResolvedValue('allow-once')
    const [tool, raw] =
      profile === 'codebuddy'
        ? (['DeferExecuteTool', { toolName: name, params: null }] as const)
        : profile === 'codex'
          ? (['apply_patch', { server, tool: 'apply_patch', arguments: {} }] as const)
          : ([name, {}] as const)
    const result = await run(raw, { tool, handler: f.handler })
    expect(result.result).toEqual({ outcome: 'selected', optionId: 'decline-this' })
    expect(f.evaluate.mock.calls[0]![0].dshTool).toBeUndefined()
    expect(f.ask).toHaveBeenCalledOnce()
  },
)

it('requires the actual patch before allowing policy grants, including wrapped and oversized arguments', async () => {
  const { run, server } = await patchApproval('codex')
  const f = patchPolicy('codex')
  const call = { handler: f.handler, tool: 'apply_patch', metadata: { is_mcp_tool_call: true } }
  const envelope = (args: unknown) => ({ server, tool: 'apply_patch', arguments: args })
  f.evaluate.mockResolvedValue('allow-once')
  const ambiguous = [
    null,
    {},
    [],
    { input: 123 },
    { input: '  \n' },
    { files: ['other'], toolSummary: 'details' },
    envelope({}),
  ]
  for (const raw of ambiguous) {
    expect((await run(raw, raw && 'arguments' in raw ? call : f)).result).toEqual({
      outcome: 'selected',
      optionId: 'decline-this',
    })
    const policy = f.evaluate.mock.calls.at(-1)![0]
    expect(policy.dshTool).toBeUndefined()
    expect(policy.params.toolCall.rawInput).toEqual(raw)
  }
  const input = { input: '*** Begin Patch\n*** Add File: big.txt\n+' + 'a'.repeat(262_145) + '\n*** End Patch' }
  expect((await run(envelope(input), call)).result).toEqual({ outcome: 'selected', optionId: 'ok' })
  const policy = f.evaluate.mock.calls.at(-1)![0]
  expect(policy.dshTool).toEqual({ name: 'apply_patch' })
  expect(policy.params.toolCall.rawInput).toEqual(input)
  expect(f.ask).toHaveBeenCalledTimes(ambiguous.length)
})

it('requires a human for title-only, conflicting and snapshot-only patches, and withdraws a revoked permit', async () => {
  const { run, server, lease } = await patchApproval('antigravity')
  const input = { input: patchInput }
  const f = patchPolicy('antigravity')
  const tool = `mcp_${server}_apply_patch`
  const call = { handler: f.handler, tool, title: `Run ${tool}` }
  f.evaluate.mockResolvedValue('allow-once')
  await run(input, { ...call, tool: null })
  await run(input, { ...call, metadata: { mcp: { server: 'another', tool: 'apply_patch' } } })
  await run(undefined, { ...call, snapshot: input })
  await run(input, { ...call, kind: 'execute' })
  await run({ ServerName: server, ToolName: 'apply_patch', Arguments: input }, call)
  expect(f.ask).toHaveBeenCalledTimes(5)
  for (const [request] of f.ask.mock.calls) {
    expect(request.questions[0]!.question).toContain('actual body')
    expect(request.questions[0]!.question).not.toContain('Apply patch ·')
  }
  for (const [policy] of f.evaluate.mock.calls) expect(policy.dshTool).toBeUndefined()

  f.evaluate.mockResolvedValue('not-applicable')
  f.ask.mockImplementationOnce(async ({ questions }) => {
    lease.endPrompt()
    return { answers: [{ id: questions[0]!.id, selected: ['Allow'] }] }
  })
  expect((await run(input, call)).result).toEqual({ outcome: 'cancelled' })
  expect(f.ask.mock.calls.at(-1)![0].questions[0]!.question).toContain('Apply patch · 4 files')
})

it('checks patch syntax through the official switch view without making host tools local', async () => {
  const f = await localHost()
  const routing = await mountExecHost(f)
  const wrapped = f.ctx.tools.get('apply_patch', f.agent)!
  expect(wrapped.origin?.name).toBe('apply_patch')
  expect(wrapped.resolveHost).toBeTypeOf('function')
  f.set(['apply_patch'])
  f.setProjectTools(['apply_patch'])
  const current = await f.open()
  expect(await current.list()).toContain('apply_patch')
  expect(current.lease.openCodeProjectToolNames).toBeUndefined()
  const { run, malformed } = await patchApproval(undefined, f)
  const invalid = {
    prompts: 0,
    checks: ['invalid-patch'],
    result: { outcome: 'selected', optionId: 'decline-this' },
  }
  expect(await run(malformed)).toMatchObject(invalid)
  expect(await run({ input: '*** Begin Patch\n*** End Patch' })).toMatchObject({ prompts: 1, feedback: [] })
  expect(await run({ ...malformed, host: 'local' })).toMatchObject({ prompts: 1, feedback: [] })

  f.ctx.execHostPolicy.setAllowedHosts(f.agent.session, [{ kind: 'local' }, offline])
  await f.ctx.execHostPolicy.setCurrentHost(f.agent, offline)
  const remote = await patchApproval(undefined, f)
  expect(await remote.run(malformed)).toMatchObject(invalid)
  // If routing changes while the audit write is pending, do not send a
  // decision (or retain a parser message) for the retired tool.
  const revoke = async () => {
    f.ctx.loader.remove(routing)
    await f.ctx.loader.await()
  }
  expect(await remote.run(malformed, { revoke })).toMatchObject({
    checks: ['invalid-patch'],
    result: { outcome: 'cancelled' },
    feedback: [],
  })
  expect(current.lease.inspectPatch?.({ toolCallId: 'stale', rawInput: malformed })).toBeUndefined()
})

it('leaves parameter-style argument conversion and scoped copies on the regular approval path', async () => {
  const f = await localHost()
  const routing = await mountExecHost(f, { style: 'parameter' })
  const { run, malformed } = await patchApproval(undefined, f)
  expect(await run(malformed)).toMatchObject({ prompts: 1, feedback: [] })
  f.ctx.loader.remove(routing)
  await f.ctx.loader.await()
  const original = f.ctx.tools.get('apply_patch', f.agent)!
  f.agent.ctx.tools.register({ ...original })
  await f.ctx.loader.create({ name: '@deepseek-ai/dsh-exec-host-policy' })
  await f.ctx.loader.await()
  f.refresh()
  const shadowed = await patchApproval(undefined, f)
  expect(await shadowed.run(malformed)).toMatchObject({ prompts: 1, feedback: [] })
})

it.each(['setHosts', 'setRoot'] as const)(
  'does not trust a scoped %s overlay above official providers',
  async (select) => {
    const f = await localHost()
    await f.agent.ctx.plugin(FileTools)
    await mountExecHost(f)
    const original = f.ctx.tools.get('apply_patch', f.agent)!.origin!
    const baseline = await patchApproval(undefined, f)
    expect((await baseline.run(baseline.malformed)).checks).toEqual(['invalid-patch'])

    let resolved = false
    const overlay =
      select === 'setRoot'
        ? { ...original }
        : {
            ...original,
            origin: original,
            resolveHost() {
              resolved = true
              return undefined
            },
          }
    f.agent.ctx.tools[select]({
      register: () => {
        throw new Error('read-only')
      },
      include: () => () => {},
      get: (name) => (name === overlay.name ? overlay : undefined),
      getAll: () => [overlay],
    })
    f.refresh()
    const scoped = await patchApproval(undefined, f)
    expect(await scoped.run(scoped.malformed)).toMatchObject({ prompts: 1, feedback: [] })
    expect(resolved).toBe(false)
  },
)

it.each(['codebuddy', 'codex'])('checks only the exact current %s MCP patch envelope', async (profile) => {
  const { run, server, malformed, name } = await patchApproval(profile)
  const call =
    profile === 'codebuddy'
      ? { tool: 'DeferExecuteTool', metadata: { 'codebuddy.ai/toolName': 'DeferExecuteTool' } }
      : { tool: 'apply_patch', metadata: { is_mcp_tool_call: true } }
  const wrap = (args: unknown, target = server) =>
    profile === 'codebuddy'
      ? { toolName: 'mcp__' + target + '__apply_patch', params: args }
      : { server: target, tool: 'apply_patch', arguments: args }
  const raw = wrap(malformed)
  expect(await run(raw, call)).toMatchObject({
    result: { outcome: 'selected', optionId: 'decline-this' },
    prompts: 0,
    checks: ['invalid-patch'],
    feedback: [{ text: expect.stringContaining("Expected '*** End Patch'") }],
  })
  for (const input of [
    wrap({ input: '*** Begin Patch\n*** End Patch' }),
    wrap({ ...malformed, extra: true }),
    wrap({ input: 'x'.repeat(262_145) }),
    wrap(malformed, 'other'),
    { ...raw, extra: true },
    { ...raw, input: 'another' },
  ])
    expect(await run(input, call)).toMatchObject({ prompts: 1, feedback: [] })
  expect(await run(undefined, { ...call, snapshot: raw })).toMatchObject({ prompts: 1, feedback: [] })
  expect(await run(raw, { ...call, tool: 'edit' })).toMatchObject({ prompts: 1, feedback: [] })
  for (const extra of [{ 'codebuddy.ai/toolName': 'Bash' }, { reviewer: 'required' }])
    expect(await run(raw, { ...call, metadata: { ...call.metadata, ...extra } })).toMatchObject({
      prompts: 1,
      feedback: [],
    })
  if (profile === 'codebuddy') expect((await run(raw, { tool: call.tool })).checks).toEqual(['invalid-patch'])
  if (profile === 'codex') expect((await run(raw, { tool: name })).prompts).toBe(1)
  expect(await run(raw, { ...call, revoke: true })).toMatchObject({
    result: { outcome: 'cancelled' },
    prompts: 0,
    feedback: [],
  })
})

it('checks scoped DSH file tools but leaves an Agent override with the same name alone', async () => {
  const f = await localHost()
  const raw = { toolCallId: 'scoped', rawInput: { input: '*** Begin Patch\n' } }
  const original = f.ctx.tools.get('apply_patch', f.agent)!
  const remove = f.agent.ctx.tools.register({ ...original })
  f.refresh()
  const shadowed = await f.open()
  expect(shadowed.lease.inspectPatch?.(raw)).toBeUndefined()
  remove()
  await f.agent.ctx.plugin(FileTools)
  f.refresh()
  const scoped = await f.open()
  expect(scoped.lease.inspectPatch?.(raw)?.denial?.text).toContain("Expected '*** End Patch'")
})

it('revokes a removed project grant on its own lease while preserving other tools', async () => {
  const f = await localHost()
  const defaultKey = f.key()
  f.setProjectTools(['read', 'missing'])
  expect(f.key()).not.toEqual(defaultKey)
  const current = await f.open()
  expect(current.lease.openCodeProjectToolNames?.()).toEqual(['read'])
  f.setProjectTools([])
  expect(current.lease.openCodeProjectToolNames?.()).toEqual([])
  expect(current.lease.needsRefresh?.()).toBe(true)
  expect(await current.list()).not.toContain('read')
  expect(await current.list()).toContain('grep')
  expect((await current.client.callTool({ name: 'read', arguments: { file_path: 'package.json' } })).isError).toBe(true)
  const refreshed = await f.open()
  expect(refreshed.lease.openCodeProjectToolNames).toBeUndefined()
  expect(await refreshed.list()).toContain('read')
})

it.each(['host', 'environment'])(
  'withdraws the local project grant when %s changes with the same local cwd',
  async (key) => {
    const f = await localHost()
    await f.ctx.plugin(TodoTool, { allowParallelInProgress: false })
    f.refresh()
    f.setProjectTools(['todo_write'])
    const localKey = f.key()
    const local = await f.open()
    expect(local.lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])

    const cwd = process.cwd()
    const remote = { cwd, [key]: { id: 'offline-build', cwd: '/build' } }
    f.agent.session.append('workspace-root/change', remote)
    expect(f.ctx.workingDirectory.get(f.agent.session)).toBe(cwd)
    expect(f.key()).not.toEqual(localKey)
    expect(local.lease.openCodeProjectToolNames?.()).toEqual([])
    expect(local.lease.needsRefresh?.()).toBe(true)
    expect(await local.list()).not.toContain('todo_write')
    const call = { name: 'todo_write', arguments: { todos: [{ content: 'Check status', status: 'pending' }] } }
    expect((await local.client.callTool(call)).isError).toBe(true)
    const fresh = await f.open()
    expect(fresh.lease.openCodeProjectToolNames).toBeUndefined()
    expect(await fresh.list()).toContain('todo_write')
    expect((await fresh.client.callTool(call)).isError).not.toBe(true)
    expect((await f.agent.session.readEvents()).filter((event) => event.type === 'todo/write')).toHaveLength(1)

    f.agent.session.append('workspace-root/change', { cwd })
    expect(f.key()).toEqual(localKey)
    expect(local.lease.openCodeProjectToolNames?.()).toEqual([])
    expect((await f.open()).lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
  },
)

it.each(['antigravity', 'codex', 'claude', 'devin', 'opencode', 'codebuddy'])(
  'keeps a complete DSH reread available for restored and conflicting %s patches',
  async (profile) => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-routed-patch-'))
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }))
    const file_path = join(dir, 'merge.txt')
    writeFileSync(file_path, 'first\nUSER\n')
    const f = await localHost()
    beginFileSession(f.agent.session, true)
    f.set(['read', 'grep', 'write', 'edit'])
    const { client, list, lease } = await f.open(profile)
    expect(await list()).toEqual(['apply_patch', 'glob', 'read'])
    expect(lease.instructions).toContain('Prefer Agent-native reads')
    const read = (limit?: number) => client.callTool({ name: 'read', arguments: { file_path, limit } })
    const patch = (from: string, to: string) =>
      client.callTool({
        name: 'apply_patch',
        arguments: {
          input: ['*** Begin Patch', '*** Update File: ' + file_path, '@@', '-' + from, '+' + to, '*** End Patch'].join(
            '\n',
          ),
        },
      })
    const unseen = await patch('first', 'second')
    expect(unseen.isError).toBe(true)
    expect(JSON.stringify(unseen.content)).toContain('DSH has no current file version')
    expect(JSON.stringify(unseen.content)).toContain('Reread the entire file with DSH read')
    expect((await read(1)).isError).not.toBe(true)
    expect((await patch('first', 'second')).isError).toBe(true)
    expect(readFileSync(file_path, 'utf8')).toBe('first\nUSER\n')
    expect((await read()).isError).not.toBe(true)
    expect((await patch('first', 'second')).isError).not.toBe(true)
    expect(readFileSync(file_path, 'utf8')).toBe('second\nUSER\n')
    writeFileSync(file_path, 'second\nNEW USER EDIT\n')
    expect((await patch('second', 'third')).isError).toBe(true)
    expect(readFileSync(file_path, 'utf8')).toBe('second\nNEW USER EDIT\n')
    expect((await read()).isError).not.toBe(true)
    expect((await patch('second', 'third')).isError).not.toBe(true)
    expect(readFileSync(file_path, 'utf8')).toBe('third\nNEW USER EDIT\n')
  },
)

it.each(['write', 'edit'] as const)('recovers a fresh %s conflict with the same DSH reader', async (name) => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-routed-conflict-'))
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }))
  const file_path = join(dir, 'merge.txt')
  writeFileSync(file_path, 'first\noriginal\n')
  const f = await localHost()
  beginFileSession(f.agent.session, false)
  f.set(nativeFileToolNames.filter((tool) => tool !== name))
  const { client, list } = await f.open()
  expect(await list()).toEqual([name, 'read'].sort())
  const change = (from: string, to: string, tail: string) =>
    client.callTool({
      name,
      arguments:
        name === 'write'
          ? { file_path, content: to + '\n' + tail + '\n' }
          : { file_path, old_string: from, new_string: to },
    })
  expect((await change('first', 'second', 'original')).isError).not.toBe(true)
  writeFileSync(file_path, 'second\nUSER\n')
  expect((await change('second', 'third', 'original')).isError).toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe('second\nUSER\n')
  const read = await client.callTool({ name: 'read', arguments: { file_path } })
  expect(JSON.stringify(read.content)).toContain('USER')
  expect((await change('second', 'third', 'USER')).isError).not.toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe('third\nUSER\n')
})

async function localReadSession(name: string, restored = true, content = 'USER\n') {
  const dir = mkdtempSync(join(tmpdir(), 'acp-read-'))
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'file.txt')
  writeFileSync(path, content)
  const f = await localHost()
  if (name === 'str_replace_editor') {
    const baseUrl = pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')).href
    await f.ctx.plugin(Loader, { baseUrl })
    await f.ctx.loader.create({ name: '@deepseek-ai/dsh-tool-str-replace-editor' })
    await f.ctx.loader.await()
    f.refresh()
  }
  beginFileSession(f.agent.session, restored)
  const read = { name, arguments: name === 'read' ? { file_path: path } : { command: 'view', path } }
  const write = { name: 'write', arguments: { file_path: path, content: content + 'merged' } }
  return { f, path, read, write }
}

it.skipIf(process.platform === 'win32')('keeps ACP files private across restored DSH writer changes', async () => {
  const { f, path } = await localReadSession('str_replace_editor')
  const { client } = await f.open('codex')
  const acp = createAcpFileSystemFactory({ profileId: 'test', observations: localFileObservations(f.agent.session) })()
  cleanup.push(async () => acp.dispose())
  const mode = (file: string) => statSync(file).mode & 0o777
  // Use the same filesystem and process umask without changing the test worker's environment.
  const reference = path + '.reference'
  writeFileSync(reference, '', { mode: 0o644 })
  const write = (file_path: string) => client.callTool({ name: 'write', arguments: { file_path, content: 'DSH' } })
  expect((await write(path + '.write')).isError).not.toBe(true)
  const patch = await client.callTool({
    name: 'apply_patch',
    arguments: { input: `*** Begin Patch\n*** Add File: ${path}.patch\n+DSH\n*** End Patch` },
  })
  expect(patch.isError).not.toBe(true)
  const editor = await client.callTool({
    name: 'str_replace_editor',
    arguments: { command: 'create', path: path + '.editor', file_text: 'DSH' },
  })
  expect(editor.isError).not.toBe(true)
  for (const suffix of ['.write', '.patch', '.editor']) expect(mode(path + suffix)).toBe(mode(reference))

  const file_path = path + '.acp'
  await acp.writeTextFile({ sessionId: 's', path: file_path, content: 'ACP' })
  expect(mode(file_path)).toBe(0o600)
  expect((await write(file_path)).isError).toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe('ACP')
  expect((await client.callTool({ name: 'read', arguments: { file_path } })).isError).not.toBe(true)
  expect((await write(file_path)).isError).not.toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe('DSH')
  expect(mode(file_path)).toBe(0o600)
})

it('keeps a permitted DSH read for a restored standalone editor when its own view clips the file', async () => {
  const content = 'first\n' + 'long repeated line\n'.repeat(1000) + 'USER\n'
  const { f, path, read } = await localReadSession('str_replace_editor', true, content)
  f.set(nativeFileToolNames)
  f.setProjectTools(['read'])
  const { client, list, lease } = await f.open('opencode')
  const view = await client.callTool(read)
  expect(view.content).toEqual([{ type: 'text', text: expect.stringMatching(/<response clipped><NOTE>.*<\/NOTE>$/) }])
  const edit = () =>
    client.callTool({
      name: 'str_replace_editor',
      arguments: { path, command: 'str_replace', old_str: 'first', new_str: 'merged' },
    })
  expect((await edit()).isError).toBe(true)
  expect(readFileSync(path, 'utf8')).toBe(content)
  expect(await list()).toEqual(['read', 'str_replace_editor'])
  expect(lease.openCodeProjectToolNames?.() ?? []).toEqual([])
  expect(lease.instructions).toContain('load the entire file with DSH read')
  expect((await client.callTool({ name: 'read', arguments: { file_path: path } })).isError).not.toBe(true)
  expect((await edit()).isError).not.toBe(true)
  expect(readFileSync(path, 'utf8')).toBe(content.replace('first', 'merged'))
  const restricted = await f.open('opencode', ['read'])
  expect(await restricted.list()).toEqual(['str_replace_editor'])
  expect(restricted.lease.instructions).toContain('complete str_replace_editor view')
  writeFileSync(path, 'another edit')
  const stale = await restricted.client.callTool({
    name: 'str_replace_editor',
    arguments: { path, command: 'str_replace', old_str: 'another', new_str: 'blocked' },
  })
  expect(stale.isError).toBe(true)
  expect(JSON.stringify(stale.content)).toContain('complete DSH str_replace_editor view')
  expect(readFileSync(path, 'utf8')).toBe('another edit')
})

it('accepts a complete standalone editor view ending in a literal clipping marker without a final newline', async () => {
  const content = 'first\n<response clipped><NOTE>example</NOTE>\n<response clipped>'
  const { f, path, read } = await localReadSession('str_replace_editor', true, content)
  f.set(nativeFileToolNames)
  const { client } = await f.open('opencode', ['read'])
  const view = await client.callTool(read)
  expect(view.content).toEqual([{ type: 'text', text: expect.stringMatching(/<response clipped>\n$/) }])
  const edit = await client.callTool({
    name: 'str_replace_editor',
    arguments: { path, command: 'str_replace', old_str: 'first', new_str: 'merged' },
  })
  expect(edit.isError).not.toBe(true)
  expect(readFileSync(path, 'utf8')).toBe(content.replace('first', 'merged'))
})

it.each([
  ['read', true],
  ['str_replace_editor', true],
  ['read', false],
  ['str_replace_editor', false],
] as const)('rejects a write after a policy hides the %s result (restored=%s)', async (name, restored) => {
  const { f, path, read, write } = await localReadSession(name, restored)
  let replaceValue = false
  const remove = f.ctx.on('tools/post-execute', async (exec, _result, next) => {
    if (exec.name !== name) return next()
    if (!replaceValue) return { kind: 'accept', content: [{ type: 'text', text: 'omitted' }] }
    return {
      kind: 'accept',
      value: name === 'read' ? { path, offset: 1, lines: [{ number: 1, text: 'omitted' }], totalLines: 1 } : 'omitted',
    }
  })
  const { client } = await f.open('claude')
  expect((await client.callTool(read)).content).toEqual([{ type: 'text', text: 'omitted' }])
  expect((await client.callTool(write)).isError).toBe(true)
  replaceValue = true
  expect(JSON.stringify((await client.callTool(read)).content)).toContain('omitted')
  expect((await client.callTool(write)).isError).toBe(true)
  expect(readFileSync(path, 'utf8')).toBe('USER\n')
  remove()
  expect(JSON.stringify((await client.callTool(read)).content)).toContain('USER')
  expect((await client.callTool(write)).isError).not.toBe(true)
  expect(readFileSync(path, 'utf8')).toBe(write.arguments.content)
})

it.each(['before', 'during'])(
  'rejects a masked value from a tools/execute wrapper added %s file observation',
  async (when) => {
    const { f, path, read, write } = await localReadSession('read')
    const mask = () =>
      f.ctx.on('tools/execute', async (exec, next) => {
        const result = await next()
        if (result.isError || exec.name !== 'read') return result
        const value = { path, offset: 1, lines: [{ number: 1, text: '[masked]' }], totalLines: 1 }
        return { isError: false, value, content: exec.definition!.output.render(exec.arguments, value) }
      })
    let remove: (() => void) | undefined
    if (when === 'before') remove = mask()
    else
      f.ctx.once('tools/pre-execute', (_exec, next) => {
        remove = mask()
        return next()
      })
    const { client } = await f.open('antigravity')
    const masked = JSON.stringify((await client.callTool(read)).content)
    expect(masked).toContain('[masked]')
    expect(masked).not.toContain('USER')
    expect((await client.callTool(write)).isError).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('USER\n')
    remove?.()
    expect(JSON.stringify((await client.callTool(read)).content)).toContain('USER')
    expect((await client.callTool(write)).isError).not.toBe(true)
  },
)

it('keeps concurrent file observations separate across sessions with matching call ids', async () => {
  const { f, path: file_path } = await localReadSession('read', false)
  const { ctx, agent } = f
  const { agent: peer } = await ctx.agents.create({
    sessionId: SessionId('other-reader'),
    agentOptions: { provider: 'no-model', model: 'none' },
    meta: { cwd: process.cwd() },
  })
  beginFileSession(peer.session, true)
  const listeners = () => [
    ctx.events.dispatch('emit', ['internal/dispatch']).length,
    ctx.events.dispatch('waterfall', ['tools/execute']).length,
    ctx.events.dispatch('emit', ['fs/observed']).length,
  ]
  const original = listeners()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const remove = ctx.on('tools/post-execute', async (exec, _result, next) => {
    if (exec.agent !== agent || exec.name !== 'read') return next()
    entered.resolve()
    await release.promise
    return { kind: 'accept', content: [{ type: 'text', text: '[masked]' }] }
  })
  const run = async (current: typeof agent, name: 'read' | 'write') => {
    const args = name === 'read' ? { file_path } : { file_path, content: 'merged' }
    const batch = await withFileObservations(ctx, current.session, name, name, args, () =>
      ctx.tools.execute({
        calls: [{ type: 'tool-call', id: name as never, name, arguments: JSON.stringify(args) }],
        agent: current,
        signal: new AbortController().signal,
      }),
    )
    return batch.results[0]!.result
  }
  const masked = run(agent, 'read')
  try {
    await Promise.race([entered.promise, masked])
    expect((await run(agent, 'write')).isError).toBe(true)
    expect(JSON.stringify((await run(peer, 'read')).content)).toContain('USER')
  } finally {
    release.resolve()
    remove()
  }
  expect((await masked).content).toEqual([{ type: 'text', text: '[masked]' }])
  expect((await run(agent, 'write')).isError).toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe('USER\n')
  expect((await run(peer, 'write')).isError).not.toBe(true)
  expect(readFileSync(file_path, 'utf8')).toBe('merged')
  expect(listeners()).toEqual(original)
})

it.each(['read', 'str_replace_editor'])(
  'recognizes a full %s result when the file quotes clipping markers',
  async (name) => {
    const content = 'example... (line truncated to 2000 chars)\n<response clipped>\nUSER\n'
    const { f, path, read, write } = await localReadSession(name, true, content)
    const { client } = await f.open('devin')
    const result = await client.callTool(read)
    expect(JSON.stringify(result.content)).toContain('USER')
    expect((await client.callTool(write)).isError).not.toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(content + 'merged')
  },
)

it('never grants an undeclared reader or relaxes restored writes, edits and deletes without one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-no-reader-'))
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }))
  const file_path = join(dir, 'unseen.txt')
  writeFileSync(file_path, 'USER\n')
  const f = await localHost()
  beginFileSession(f.agent.session, true)
  f.set(['read'])
  const { client, list, lease } = await f.open('antigravity', ['read'])
  expect(await list()).toEqual(['apply_patch', 'edit', 'glob', 'grep', 'write'])
  expect(lease.instructions).toContain('check DSH read access')
  const notices: string[] = []
  f.ctx.on('api-session/error', (_id, message) => notices.push(message))
  const calls = [
    { name: 'read', arguments: { file_path } },
    { name: 'write', arguments: { file_path, content: 'overwrite' } },
    { name: 'edit', arguments: { file_path, old_string: 'USER', new_string: 'other' } },
    { name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Delete File: ' + file_path + '\n*** End Patch' } },
  ]
  for (const request of calls) {
    const result = await client.callTool(request)
    expect(result.isError).toBe(true)
    if (request.name !== 'read') expect(JSON.stringify(result.content)).toContain('ACP_FILE_UNOBSERVED')
    expect(readFileSync(file_path, 'utf8')).toBe('USER\n')
  }
  expect(notices).toEqual([expect.stringContaining('Check project read access')])
  expect(notices[0]).not.toContain(file_path)
})

it('does not reuse a readerless bridge for an ambiguous read declaration', async () => {
  const { ctx, agent } = await localHost()
  const step = ToolStep.capture(ctx.tools, agent)
  const key = createDshToolBridgeKey()
  const without = step.declarations.filter(({ name }) => name !== 'read')
  const read = step.declarations.find(({ name }) => name === 'read')!
  expect(key(ctx, agent.id, without)).toBeDefined()
  expect(key(ctx, agent.id, [...without, read, read])).not.toEqual(key(ctx, agent.id, without))
})

// #201: a Host policy removes read from the schema before MCP admission. The
// Agent can still read directly, but that does not seed a DSH observation.
it.each([
  ['antigravity', 'patch'],
  ['claude', 'edit'],
  ['codex', 'write'],
  ['antigravity', 'delete'],
])('defers an unseen restored %s %s to DSH only by explicit opt-in without a reader', async (profile, operation) => {
  const { f, path, read, write } = await localReadSession('read')
  f.set(['read'])
  const { client, list } = await f.open(profile, ['read'], () => true)
  expect(await list()).toEqual(['apply_patch', 'edit', 'glob', 'grep', 'write'])
  expect((await client.callTool(read)).isError).toBe(true)
  expect(readFileSync(path, 'utf8')).toBe('USER\n')
  const change =
    operation === 'delete' ? '*** Delete File: ' + path : '*** Update File: ' + path + '\n@@\n-USER\n+merged'
  const patch = { name: 'apply_patch', arguments: { input: '*** Begin Patch\n' + change + '\n*** End Patch' } }
  const edit = { name: 'edit', arguments: { file_path: path, old_string: 'USER', new_string: 'merged' } }
  const result = await client.callTool(operation === 'write' ? write : operation === 'edit' ? edit : patch)
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
  if (operation === 'delete') expect(existsSync(path)).toBe(false)
  else expect(readFileSync(path, 'utf8')).toBe(operation === 'write' ? write.arguments.content : 'merged\n')

  // Both a newly recorded version and a confirmed deletion must survive
  // an external change, including changes outside the next edited hunk.
  writeFileSync(path, 'merged\nHUMAN\n')
  const retry = { name: 'edit', arguments: { file_path: path, old_string: 'merged', new_string: 'again' } }
  const blocked = await client.callTool(retry)
  expect(blocked.isError).toBe(true)
  expect(JSON.stringify(blocked.content)).toContain(
    operation === 'delete' ? 'ACP_FILE_UNOBSERVED' : 'ACP_FILE_CONFLICT',
  )
  expect(readFileSync(path, 'utf8')).toBe('merged\nHUMAN\n')
})

it.each(['read', 'str_replace_editor'])('retains the restored version gate with %s despite opt-in', async (name) => {
  const { f, path, read, write } = await localReadSession(name)
  const { client, list } = await f.open('claude', name === 'read' ? [] : ['read'], () => true)
  expect(await list()).toContain(name)
  expect((await client.callTool(write)).isError).toBe(true)
  expect(readFileSync(path, 'utf8')).toBe('USER\n')
  expect((await client.callTool(read)).isError).not.toBe(true)
  expect((await client.callTool(write)).isError).not.toBe(true)
  expect(readFileSync(path, 'utf8')).toBe(write.arguments.content)
})

it.each(['DSH', 'ACP'])(
  'keeps a partial %s read protected after reconnecting without a reader despite opt-in',
  async (source) => {
    const content = 'first\nUNSEEN\n'
    const { f, path, write } = await localReadSession('read', true, content)
    let page: string
    if (source === 'DSH') {
      const { client, lease } = await f.open('claude')
      const result = await client.callTool({ name: 'read', arguments: { file_path: path, limit: 1 } })
      expect(result.isError).not.toBe(true)
      page = JSON.stringify(result.content)
      lease.endPrompt()
    } else {
      const acp = createAcpFileSystemFactory({
        profileId: 'test',
        observations: localFileObservations(f.agent.session),
      })()
      cleanup.push(async () => acp.dispose())
      page = (await acp.readTextFile({ sessionId: 's', path, limit: 1 })).content
    }
    expect(page).toContain('first')
    expect(page).not.toContain('UNSEEN')
    const { client, list } = await f.open('claude', ['read'], () => true)
    expect(await list()).not.toContain('read')
    expect((await client.callTool(write)).isError).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(content)
  },
)

it('never weakens a reader-backed lease when the reader is withdrawn after opt-in', async () => {
  const { f, path, write } = await localReadSession('read')
  const { client, list } = await f.open('antigravity', [], () => true)
  expect(await list()).toContain('read')
  const original = f.ctx.tools.get('read', f.agent)!
  const remove = f.agent.ctx.tools.register({ ...original })
  try {
    const tools = await list()
    expect(tools).not.toContain('read')
    expect(tools).toContain('write')
    const blocked = await client.callTool(write)
    expect(blocked.isError).toBe(true)
    expect(JSON.stringify(blocked.content)).toContain('Check project read access')
    expect(readFileSync(path, 'utf8')).toBe('USER\n')
  } finally {
    remove()
  }
})

it('respects revocation of the restored write opt-in during an admitted call', async () => {
  const { f, path, write } = await localReadSession('read')
  let allowed = true
  const { client } = await f.open('codex', ['read'], () => allowed)
  f.ctx.once('tools/pre-execute', (_exec, next) => {
    allowed = false
    return next()
  })
  expect((await client.callTool(write)).isError).toBe(true)
  expect(allowed).toBe(false)
  expect(readFileSync(path, 'utf8')).toBe('USER\n')
})

it('keeps the Host observation policy authoritative despite restored write opt-in', async () => {
  const { f, path, write } = await localReadSession('read')
  const host = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
  const baseUrl = pathToFileURL(host.resolve('@deepseek-ai/dsh-base/package.json')).href
  await f.ctx.plugin(Loader, { baseUrl })
  await f.ctx.loader.create({ name: '@deepseek-ai/dsh-fs-observation-policy' })
  await f.ctx.loader.await()
  f.refresh()
  const { client } = await f.open('antigravity', ['read'], () => true)
  expect((await client.callTool(write)).isError).toBe(true)
  const edit = { name: 'edit', arguments: { file_path: path, old_string: 'USER', new_string: 'other' } }
  const result = await client.callTool(edit)
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result.content)).toContain('file has not been read')
  expect(readFileSync(path, 'utf8')).toBe('USER\n')
})

it('routes selected official local tools in both MCP list and call while preserving the native Host root', async () => {
  const f = await localHost()
  const first = await f.open()
  expect(await first.list()).toEqual([...nativeFileToolNames].sort())
  expect(first.lease.instructions).toContain('The default limit is also the maximum')
  const originalKey = f.key()
  f.set(['read'])
  const readOnly = await f.open(undefined, ['write', 'edit', 'apply_patch'])
  expect(await readOnly.list()).toEqual(['glob', 'grep'])
  expect(readOnly.lease.instructions).not.toContain('The default limit is also the maximum')
  expect(first.lease.needsRefresh?.()).toBe(true)
  f.set(['read', 'grep', 'write'])
  expect(f.key()).not.toEqual(originalKey)
  expect(first.lease.needsRefresh?.()).toBe(true)
  expect(await first.list()).toEqual(['apply_patch', 'edit', 'glob', 'read'])
  const current = await f.open()
  expect(current.lease.instructions).toContain('for grep, write.')
  expect(current.lease.instructions).toContain('The default limit is also the maximum')
  expect(await current.list()).toEqual(['apply_patch', 'edit', 'glob', 'read'])
  f.set(['read', 'grep', 'write', 'edit', 'apply_patch'])
  expect(current.lease.needsRefresh?.()).toBe(true)
  expect(await current.list()).toEqual(['glob'])
  const delegated = await f.open()
  expect(delegated.lease.instructions).not.toContain('The default limit is also the maximum')
  expect(await delegated.list()).toEqual(['glob'])
  expect(await delegated.client.callTool({ name: 'read', arguments: { file_path: 'package.json' } })).toMatchObject({
    isError: true,
  })
  expect(f.ctx.tools.get('read', f.agent)).toBeDefined()
  f.set([])
  expect(delegated.lease.needsRefresh?.()).toBe(true)
  expect(await (await f.open()).list()).toEqual([...nativeFileToolNames].sort())
})

it('keeps overlapping file observations from activating native tools as OpenCode grants', async () => {
  const f = await localHost()
  await f.ctx.plugin(TodoTool, { allowParallelInProgress: false })
  f.refresh()
  f.setProjectTools(['read', 'edit', 'todo_write'])
  const granted = await f.open('opencode')
  expect(granted.lease.openCodeProjectToolNames?.()).toEqual(['read', 'edit', 'todo_write'])
  await withFileObservations(f.ctx, {}, 'other-session', 'run_code', {}, async () => {
    f.set(['read', 'edit', 'grep', 'glob'])
    const fallback = await f.open('opencode')
    expect(await fallback.list()).toContain('read')
    expect(await fallback.list()).not.toContain('grep')
    expect(await fallback.list()).not.toContain('glob')
    expect(fallback.lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
    expect(granted.lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
    expect(granted.lease.needsRefresh?.()).toBe(true)
    return { results: [], additionalContexts: [], concluded: false }
  })
  expect((await f.open('opencode')).lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
})

it('keeps host-selected DSH reads on MCP when a profile delegates local reads', async () => {
  const f = await localHost()
  await f.ctx.plugin(TodoTool, { allowParallelInProgress: false })
  f.refresh()
  f.setProjectTools(['read', 'todo_write', 'change_host'])
  const granted = await f.open()
  expect(granted.lease.openCodeProjectToolNames?.()).toEqual(['read', 'todo_write'])
  f.set(['read'])
  expect(granted.lease.needsRefresh?.()).toBe(true)
  expect(granted.lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
  expect(await granted.list()).not.toContain('read')
  const local = await f.open()
  expect(await local.list()).toContain('read')
  expect(local.lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
  f.set(['read', 'write', 'edit', 'apply_patch'])
  expect(await (await f.open()).list()).not.toContain('read')

  const routing = await mountExecHost(f)
  expect(await (await f.open()).list()).not.toContain('change_host')
  f.ctx.execHostPolicy.setAllowedHosts(f.agent.session, [{ kind: 'local' }, offline])
  expect(f.ctx.execHostPolicy.canSwitchHosts(f.agent.session)).toBe(true)
  f.refresh()

  const current = await f.open()
  expect(await current.list()).toEqual(expect.arrayContaining(['read', 'change_host', 'todo_write']))
  expect(current.lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
  await f.ctx.execHostPolicy.setCurrentHost(f.agent, offline)
  // This file exists locally. A remote selection with an offline host must fail at the selected host.
  const result = await current.client.callTool({ name: 'read', arguments: { file_path: 'package.json' } })
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result.content)).toContain('offline-build')
  expect(JSON.stringify(result.content)).not.toContain('@zaimokuza/dsh-acp-adapter')

  f.ctx.loader.remove(routing)
  await f.ctx.loader.await()
  f.refresh()
  // Losing the policy service does not clear the Session's remote selection.
  expect(await (await f.open()).list()).toContain('read')
  await f.ctx.workingDirectory.setHost(f.agent, null)
  expect(await (await f.open()).list()).not.toContain('read')
})

it('preserves a scoped replacement and filesystem observation even when every operation is selected', async () => {
  const f = await localHost()
  const original = f.ctx.tools.get('grep', f.agent)!
  f.agent.ctx.tools.register({ ...original })
  f.ctx.on('fs/observed', () => {})
  f.refresh()
  f.set(nativeFileToolNames)
  const current = await f.open()
  expect(await current.list()).toEqual(['apply_patch', 'edit', 'grep', 'read', 'write'])
  expect(current.lease.instructions).toContain('for glob.')
})

it('keeps the Host directory for a custom filesystem with the same class name', async () => {
  class LocalFileSystem extends OfficialLocalFileSystem {}
  const f = await localHost(LocalFileSystem)
  const baseline = f.key()
  f.set(nativeFileToolNames)
  expect(f.key()).toBe(baseline)
})

it('keeps Host search when a different subprocess provider presents the local class name', async () => {
  class LocalSubprocessRuntime extends LocalSubprocess {}
  const f = await localHost(OfficialLocalFileSystem, LocalSubprocessRuntime)
  const baseline = f.key()
  f.set(['glob', 'grep'])
  expect(f.key()).toBe(baseline)
})

it('keeps DSH read with sandboxed writers while routing search on the stock Loader filesystem', async () => {
  const f = await localHost(OfficialLocalFileSystem, LocalSubprocess, true)
  expect(f.ctx.fs.sandboxMode).toBe('workspace-write')
  expect(Array.from(f.ctx.loader.entries()).map((entry) => entry.fiber?.runtime?.name)).toContain('timeout-policy')
  f.set(nativeFileToolNames)
  const connection = await f.open()
  expect(await connection.list()).toEqual(['apply_patch', 'edit', 'read', 'write'])
  expect(connection.lease.instructions).toContain('for glob, grep.')
})

it('retains Host tools for a current scoped guard or pre-execute policy until the registration ends', async () => {
  const f = await localHost()
  const baseline = f.key()
  installSessionQueryGuard(f.ctx, () => true)
  registerNonFileGuard(f.agent.ctx, (exec) => (exec.name === 'subagent_fork' ? 'blocked' : undefined))
  f.set(['read'])
  const routed = f.key()
  expect(routed).not.toBe(baseline)
  const remove = f.agent.ctx.tools.guard((exec) => (exec.name === 'read' ? 'manual only' : undefined))
  expect(f.key()).toBe(baseline)
  remove()
  expect(f.key()).toBe(routed)
  const removePolicy = f.ctx.on('tools/pre-execute', (_exec, next) => next())
  expect(f.key()).toBe(baseline)
  removePolicy()
  expect(f.key()).toBe(routed)
  const removePost = f.ctx.on('tools/post-execute', (_exec, _result, next) => next())
  expect(f.key()).toBe(baseline)
  removePost()
  expect(f.key()).toBe(routed)
})

it.each(['switch', 'parameter', 'prefix'])('withdraws local execution on an existing %s lease', async (style) => {
  const f = await localHost()
  await f.ctx.plugin(TodoTool, { allowParallelInProgress: false })
  await mountExecHost(f, { style })
  f.set(['read'])
  f.setProjectTools(['read', 'todo_write'])
  const current = await f.open()
  expect(await current.list()).toContain('read')
  expect(hasLocalToolHost(f.ctx, f.agent.session)).toBe(true)
  expect(current.lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
  const idle = await f.open()
  expect(idle.lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
  f.ctx.execHostPolicy.setAllowedHosts(f.agent.session, [offline])
  expect(f.ctx.execHostPolicy.currentHost(f.agent.session)).toEqual({ kind: 'local' })
  expect(current.lease.openCodeProjectToolNames?.()).toEqual([])
  expect(current.lease.needsRefresh?.()).toBe(true)
  const result = await current.client.callTool({ name: 'read', arguments: { file_path: 'package.json' } })
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result.content)).toContain('local machine')
  expect(JSON.stringify(result.content)).not.toContain('@zaimokuza/dsh-acp-adapter')
  expect(hasLocalToolHost(f.ctx, f.agent.session)).toBe(false)
  f.ctx.execHostPolicy.setAllowedHosts(f.agent.session, [{ kind: 'local' }])
  expect(hasLocalToolHost(f.ctx, f.agent.session)).toBe(true)
  // A lease that did not poll during the withdrawal cannot resurrect its old grant.
  expect(idle.lease.openCodeProjectToolNames?.()).toEqual([])
  expect((await f.open()).lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
})

it('checks removed local execution permission in a cold source without reattaching it', async () => {
  const f = await localHost()
  await mountExecHost(f)
  const session = await createDetachedSession(f.ctx, { id: SessionId('offline-test'), meta: { cwd: process.cwd() } })
  const data = session.readonlyView()
  expect(hasLocalToolHost(f.ctx, session.id, data)).toBe(true)
  f.ctx.execHostPolicy.setAllowedHosts(session, [offline])
  expect(hasLocalToolHost(f.ctx, session.id, data)).toBe(false)
  f.ctx.execHostPolicy.setAllowedHosts(session, [{ kind: 'local' }])
  expect(hasLocalToolHost(f.ctx, session.id, data)).toBe(true)
  expect(f.ctx.sessions.get(session.id)).toBeUndefined()
})
