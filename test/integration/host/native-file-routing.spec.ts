import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { createRequire } from 'node:module'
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
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterEach, expect, it } from 'vitest'
import type { NativeFileToolName } from '../../../src/contract/delegation.ts'
import { nativeFileToolNames } from '../../../src/contract/delegation.ts'
import { createDshToolBridge, createDshToolBridgeKey } from '../../../src/host/tools/bridge.ts'
import { AcpSessionFacts } from '../../../src/host/composition/session-facts.ts'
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
    async open() {
      const lease = (await createDshToolBridge(
        ctx,
        agent.id,
        { mcpCapabilities: { http: true } },
        undefined,
        step.toolStep.declarations,
        readStep,
        undefined,
        readSelected,
        readProjectTools,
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

it('routes selected official local tools in both MCP list and call while preserving the native Host root', async () => {
  const f = await localHost()
  const first = await f.open()
  expect(await first.list()).toEqual([...nativeFileToolNames].sort())
  const originalKey = f.key()
  f.set(['read', 'grep', 'write'])
  expect(f.key()).not.toEqual(originalKey)
  expect(first.lease.needsRefresh?.()).toBe(true)
  expect(await first.list()).toEqual(['apply_patch', 'edit', 'glob'])
  const current = await f.open()
  expect(current.lease.instructions).toContain('grep, read, write')
  expect(await current.list()).toEqual(['apply_patch', 'edit', 'glob'])
  expect(await current.client.callTool({ name: 'read', arguments: { path: 'package.json' } })).toMatchObject({
    isError: true,
  })
  expect(f.ctx.tools.get('read', f.agent)).toBeDefined()
  f.set([])
  expect(current.lease.needsRefresh?.()).toBe(true)
  expect(await (await f.open()).list()).toEqual([...nativeFileToolNames].sort())
})

it('keeps host-selected DSH reads on MCP when a profile delegates local reads', async () => {
  const f = await localHost()
  await f.ctx.plugin(TodoTool, { allowParallelInProgress: false })
  f.refresh()
  f.setProjectTools(['read', 'todo_write', 'change_host'])
  expect((await f.open()).lease.openCodeProjectToolNames?.()).toEqual(['read', 'todo_write'])
  f.set(['read'])
  expect(await (await f.open()).list()).not.toContain('read')

  const host = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
  const bundle = pathToFileURL(host.resolve('@deepseek-ai/dsh-client-ui-exec-host/package.json')).href
  await f.ctx.plugin(Loader, { baseUrl: bundle })
  await f.ctx.loader.create({ name: '@deepseek-ai/dsh-exec-host' })
  const routing = await f.ctx.loader.create({
    name: '@deepseek-ai/dsh-tool-exec-host',
    config: { allowHostSwitch: true },
  })
  await f.ctx.loader.await()
  f.refresh()

  const current = await f.open()
  expect(await current.list()).toEqual(expect.arrayContaining(['read', 'change_host', 'todo_write']))
  expect(current.lease.openCodeProjectToolNames?.()).toEqual(['todo_write'])
  f.agent.session.append('workspace-root/change', {
    cwd: process.cwd(),
    host: { id: 'offline-build', cwd: '/build' },
  })
  // This file exists locally. A remote selection with an offline host must fail at the selected host.
  const result = await current.client.callTool({ name: 'read', arguments: { file_path: 'package.json' } })
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result.content)).toContain('offline-build')

  f.ctx.loader.remove(routing)
  await f.ctx.loader.await()
  f.refresh()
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

it('routes only read and search with the stock Loader filesystem, sandbox policy and timeout middleware', async () => {
  const f = await localHost(OfficialLocalFileSystem, LocalSubprocess, true)
  expect(f.ctx.fs.sandboxMode).toBe('workspace-write')
  expect(Array.from(f.ctx.loader.entries()).map((entry) => entry.fiber?.runtime?.name)).toContain('timeout-policy')
  f.set(nativeFileToolNames)
  const connection = await f.open()
  expect(await connection.list()).toEqual(['apply_patch', 'edit', 'write'])
  expect(connection.lease.instructions).toContain('for glob, grep, read.')
})

it('retains Host tools for a current scoped guard or pre-execute policy until the registration ends', async () => {
  const f = await localHost()
  const baseline = f.key()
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
