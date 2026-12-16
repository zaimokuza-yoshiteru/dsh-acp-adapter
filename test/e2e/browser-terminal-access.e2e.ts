import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-subagent'
import type { WebTerminalId } from '@deepseek-ai/dsh-api-terminal-controller'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { required } from './required.ts'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { launchAdapterWorld, root } from './scaffold.ts'
import { OPTIONAL_TOOL_PLAN, type OptionalToolPlan } from '../mock-agent/optional-tools-turn.ts'
import { callResult, launchOptionalToolWorld } from './optional-tool-world.ts'

// Exercise real PTYs without running the developer’s interactive shell startup scripts.
const terminalShell =
  process.platform === 'win32'
    ? { path: 'cmd.exe', name: 'Test shell', args: ['/D', '/Q'] }
    : { path: '/bin/sh', name: 'Test shell', args: ['-i'] }

it('scopes user terminal reads to the lead and updates the MCP directory when access changes', async () => {
  const world = await launchOptionalToolWorld(['terminal-bundle'], { terminalShell })
  try {
    const owner = await world.create()
    const { id } = await world.ctx.terminalController.create(
      owner,
      { id: randomUUID() as WebTerminalId, cols: 80, rows: 24 },
      new AbortController().signal,
    )
    const plan: OptionalToolPlan = {
      label: 'user-terminal-lead',
      calls: [
        { name: 'user_terminal_list', directMcp: true },
        { name: 'user_terminal_read', arguments: { id, lines: 5 }, directMcp: true },
      ],
    }
    const shared = await world.run(owner, plan)
    expect(callResult(shared, 'user_terminal_list').text).toContain(id)
    expect(callResult(shared, 'user_terminal_read').isError).toBe(false)
    expect(await world.ctx.terminalController.handBack(owner, id, true)).toBe('unavailable')

    // Neither another main conversation in the same directory nor a child of this one inherits the screen.
    const other = await world.run(await world.create(), { ...plan, label: 'user-terminal-other' })
    expect(callResult(other, 'user_terminal_list')).toEqual({ isError: false, text: '(no user terminals)' })
    expect(callResult(other, 'user_terminal_read').isError).toBe(true)
    const label = 'user-terminal-child'
    const child = await world.ctx.subagents.startActivation({
      provider: 'spawn',
      name: label,
      label,
      parent: owner,
      delivery: 'caller',
      agentOptions: { provider: 'acp-devin', model: 'mock-model-a' },
      prompt: [{ type: 'text', text: OPTIONAL_TOOL_PLAN + JSON.stringify({ ...plan, label }) }],
      signal: new AbortController().signal,
    })
    expect((await child.result).stopReason).toBe('completed')
    for (const { name } of plan.calls) {
      const denied = callResult(world.records(label), name)
      expect(denied.isError).toBe(true)
      expect(denied.text).toContain('Subagents cannot read')
    }

    // This non-volatile field requires Loader reconciliation. Only the isolated fixture's profile is edited.
    const editor = world.ctx.configEditor
    const panel = required(editor.entries().find((entry) => entry.options.id === 'optional-terminal-panel'))
    await editor.edit(panel, (current) => ({ ...current, readUserTerminals: false }))
    const revoked = await world.run(owner, { label: 'user-terminal-revoked', calls: [] })
    const names = required(revoked.find((entry) => entry.kind === 'directory')).names
    expect(names).toEqual(expect.arrayContaining(['terminal_list', 'terminal_read', 'terminal_send']))
    for (const { name } of plan.calls) expect(names).not.toContain(name)
    expect(world.ctx.terminalController.list(owner.id)).toMatchObject([
      { id, origin: 'user', control: 'user', state: 'running' },
    ])
  } finally {
    await world.close()
  }
}, 90_000)

it('keeps user terminals running and preserves native permissions across ACP prompts', async () => {
  const host = await launchAdapterWorld({ terminalShell })
  try {
    const log = join(host.workspaceCwd, 'terminal-access-agent.log')
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        devin: {
          name: 'Devin',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'devin', MOCK_LOG: log },
        },
      },
    })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((item) => item.id === 'acp-devin')).toBe(true))
    await host.ctx.settings.replace('permission', { defaultPreset: 'workspace-write' })
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-devin', model: 'mock-model-a' })
    const { sessionId } = await host.ctx.sessionController.create({ cwd: host.workspaceCwd })
    const resolved = await host.ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw new Error(resolved.error.message)
    const agent = resolved.agent
    const session = agent.session
    const policyEvents = () =>
      session
        .snapshotEvents()
        .filter((event) => ['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type))
    expect(host.ctx.permissionPresets.current(session)).toBe('workspace-write')
    const terminal = await host.ctx.terminalController.create(
      agent,
      { id: randomUUID() as WebTerminalId, cols: 80, rows: 24 },
      new AbortController().signal,
    )
    const prompt = async () => {
      const turn = session.snapshotEvents().filter((event) => event.type === 'turn/end').length
      await host.ctx.sessionController.prompt(
        {
          requestId: randomUUID() as SessionRequestId,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: 'E2E_MESSAGE' }],
        },
        new AbortController().signal,
      )
      await vi.waitFor(
        () =>
          expect(session.snapshotEvents().filter((event) => event.type === 'turn/end').length).toBeGreaterThan(turn),
        { timeout: 20_000 },
      )
      const reason = required(session.snapshotEvents().findLast((event) => event.type === 'turn/end')).data.reason
      return reason
    }
    // User terminals have independent system-user permissions. Starting ACP
    // must preserve both the native Agent policy and the user's running shell.
    const initialPolicy = policyEvents()
    expect(await prompt()).toMatchObject({ kind: 'completed' })
    expect(host.ctx.terminalController.list(sessionId)).toEqual([terminal])
    expect(host.ctx.permissionPresets.current(session)).toBe('workspace-write')
    expect(policyEvents()).toEqual(initialPolicy)
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').toContain('--> session/prompt')
    expect(session.snapshotEvents().some((event) => event.type === 'request/header')).toBe(true)
    await host.ctx.terminalController.close(agent, terminal.id)
    expect(await prompt()).toMatchObject({ kind: 'completed' })
    expect(host.ctx.permissionPresets.current(session)).toBe('workspace-write')
    expect(policyEvents()).toEqual(initialPolicy)
    // An established ACP session can use a browser terminal without changing
    // its access mode again; neither terminal presence nor retries reset it.
    const acpTerminal = await host.ctx.terminalController.create(
      agent,
      { id: randomUUID() as WebTerminalId, cols: 80, rows: 24 },
      new AbortController().signal,
    )
    const established = policyEvents()
    expect(await prompt()).toMatchObject({ kind: 'completed' })
    expect(policyEvents()).toEqual(established)
    expect(host.ctx.terminalController.list(sessionId)).toEqual([acpTerminal])
  } finally {
    await host.close()
  }
})
