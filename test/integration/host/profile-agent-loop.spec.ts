import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { AcpProfileAdapter, type AcpProfileRuntime } from '../../../src/host/composition/profile-adapter.ts'
import { installAcpSessionRuntimeCleanup } from '../../../src/host/composition/installed-profile-registry.ts'
import { AcpSessionFacts, acpSessionView } from '../../../src/host/composition/session-facts.ts'
import { createAcpSidecar } from '../../../src/persistence/sidecar.ts'
import type * as acp from '@agentclientprotocol/sdk'

// Resolve the published implementations from the exact CLI dependency graph,
// without adding monorepo aliases or substituting AgentLoop behavior.
const requireDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const SubagentControls = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-tool-subagent-control')).href)
const TeamTools = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-tool-agent-team')).href)

const cleanup: Array<() => Promise<unknown> | void> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const text = (blocks: readonly acp.ContentBlock[]) =>
  blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')

async function harness(lateCleanup = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-agent-loop-'))
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const sidecar = createAcpSidecar({ root })
  cleanup.push(() => sidecar.dispose())
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(LocalFileSystem, { cwd: root })
  await ctx.plugin(WorkingDirectory, { defaultDirectory: root })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(AcpSessionFacts)
  const calls: acp.ContentBlock[][] = []
  const runtime: AcpProfileRuntime = {
    acpSessionId: 'scripted-host-remote',
    agentInfo: { name: 'scripted', version: '1' },
    start: async () => undefined,
    restore: async () => 'reused',
    close: async () => undefined,
    async prompt(content, onUpdate) {
      const number = calls.push(content)
      onUpdate({
        sessionId: 'scripted-host-remote',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `answer ${number}` } },
      })
      return { stopReason: 'end_turn' }
    },
  }
  const adapter = new AcpProfileAdapter(
    'scripted-host',
    () => ({ name: 'Scripted host fixture', command: 'scripted', args: [], env: {} }),
    { ok: true, seam: undefined as never },
    (id) => acpSessionView(ctx, ctx.sessions.get(id as never)),
    {
      begin: (record) => sidecar.beginDispatch(record),
      settle: (id, key) => sidecar.settleDispatch(id as never, key),
      read: (id, key) => sidecar.readDispatch(id as never, key),
    },
    () => ({ listModels: async () => [{ id: 'scripted', name: 'Scripted', provider: 'acp-scripted-host' }] }),
    () => runtime,
    sidecar,
  )
  ctx.llm.registerAdapter(['acp-scripted-host'], adapter)
  let disposeRuntimeCleanup!: () => Promise<void>
  const installCleanup = () => {
    disposeRuntimeCleanup = installAcpSessionRuntimeCleanup(ctx, (session) => adapter.disposeSession(session))
    cleanup.push(disposeRuntimeCleanup)
  }
  if (!lateCleanup) installCleanup()
  const owner = await ctx.agents.create({
    sessionId: SessionId('scripted-host-owner'),
    agentOptions: { provider: 'acp-scripted-host', model: 'scripted' },
    meta: { cwd: root },
  })
  const agent = owner.agent
  if (lateCleanup) installCleanup()
  cleanup.push(() => adapter.disposeSession({ id: agent.id, identity: agent.session }))
  return {
    ctx,
    agent,
    calls,
    runtime,
    disposeOwner: () => owner.dispose(),
    disposeRuntimeCleanup: () => disposeRuntimeCleanup(),
  }
}

describe('Profile lifecycle and Team instructions through the published AgentLoop', () => {
  it.each([false, true])('closes the runtime within owner disposal (cleanup installed late=%s)', async (late) => {
    const h = await harness(late)
    h.agent.followup(user('initial task'))
    await h.agent.whenIdle()
    const cleanupEntered = Promise.withResolvers<void>()
    const cleanupReleased = Promise.withResolvers<void>()
    h.runtime.close = async () => {
      cleanupEntered.resolve()
      await cleanupReleased.promise
    }
    let disposed = false
    let hooksDisposed = false
    let disposingHooks: Promise<void> | undefined
    const disposing = h.disposeOwner().then(() => {
      disposed = true
    })
    try {
      await Promise.race([
        cleanupEntered.promise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('owner cleanup never reached ACP runtime')), 1_000)
          timer.unref()
          void cleanupEntered.promise.then(() => clearTimeout(timer))
        }),
      ])
      disposingHooks = h.disposeRuntimeCleanup().then(() => {
        hooksDisposed = true
      })
      // Give an incorrectly unjoined disposer a chance to finish while the
      // actual runtime close remains held behind the explicit barrier.
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(disposed).toBe(false)
      expect(hooksDisposed).toBe(false)
    } finally {
      cleanupReleased.resolve()
      await disposing
      await disposingHooks
    }
    expect(disposed).toBe(true)
    expect(hooksDisposed).toBe(true)
    expect(h.ctx.agents.get(h.agent.id)).toBeUndefined()
  })

  it('carries the native Team policy and required identity through the admitted ACP request', async () => {
    const h = await harness()
    // Keep tree selection narrow; native tools, required identity, assembly
    // and ACP prompt conversion remain the real producers.
    h.ctx.provide('agentTeams', { isEnabled: () => true } as never)
    h.ctx.provide('subagents', { rootOf: () => h.agent, namesOf: () => ({ self: 'lead' }) } as never)
    await h.ctx.plugin(TeamTools, {})
    await h.ctx.plugin(SubagentControls, { interrupt: false })
    h.agent.followup(user('Review this project'))
    await h.agent.whenIdle()
    expect(h.calls).toHaveLength(1)
    const prompt = text(h.calls[0]!)
    expect(prompt).toContain('Agent Teams is available in this session')
    expect(prompt).toContain('The Team Lead and all teammates share the same working directory and filesystem.')
    expect(prompt).toContain('The root agent must wait for required teammates before giving the final answer.')
    expect(prompt).toContain('You are the root agent. Your name is "lead".')
    expect(prompt).not.toContain('only when the user explicitly asks')
    expect(h.agent.session.requestHeader()?.tools?.some((tool) => tool.name === 'interrupt_agent')).toBe(false)
  })
})
