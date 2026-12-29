import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type * as acp from '@agentclientprotocol/sdk'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'
import { resolvePromptPermission } from '../../../src/runtime/session/prompt-permission.ts'
import type { AcpMcpLease } from '../../../src/runtime/session/mcp-lease.ts'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function antigravityBridge() {
  const owner = new Context()
  cleanups.push(() => owner.fiber.dispose())
  const agent = { id: 'lead', inbox: { nextStep: [], nextTurn: [] } }
  const definitions = new Map(
    ['target', 'unrelated', 'taskboard_list'].map((name) => [
      name,
      { name, description: name, parameters: { type: 'object' as const, properties: {} } },
    ]),
  )
  const tools = {
    get: (name: string) => definitions.get(name),
  }
  owner.provide('tools', tools as never)
  const listeners = new Map<string, () => void>()
  const ctx = {
    inject: owner.inject.bind(owner),
    get: (name: string) =>
      name === 'tools'
        ? tools
        : name === 'agents'
          ? { get: (id: string) => (id === agent.id ? agent : undefined) }
          : undefined,
    on: (name: string, callback: () => void) => {
      listeners.set(name, callback)
      return () => listeners.delete(name)
    },
  } as unknown as Context
  const lease = await createDshToolBridge(ctx, agent.id, { mcpCapabilities: { http: true } }, 'antigravity', [
    ...definitions.values(),
  ])
  if (lease === undefined) throw new Error('Missing bridge fixture')
  cleanups.push(() => lease.close())
  lease.beginPrompt(new AbortController().signal)
  const server = lease.servers[0]!
  return { lease, server, definitions, listeners }
}

it('audits the live lazy MCP target, suppresses human-only routing and withdraws a late grant', async () => {
  const { lease, server, definitions, listeners } = await antigravityBridge()
  const request = (name = 'taskboard_list'): acp.RequestPermissionRequest => ({
    sessionId: 'session',
    toolCall: {
      toolCallId: 'lazy',
      name: 'call_mcp_tool',
      title: `MCP Tool ${name}`,
      kind: 'execute',
      rawInput: { ServerName: server.name, ToolName: name, Arguments: { status: 'todo' } },
    },
    options: [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ],
  })
  const audit = vi.fn()
  let revoke = false
  const scope: Parameters<typeof resolvePromptPermission>[1] = {
    snapshots: new Map(),
    reviewedOperations: new WeakMap(),
    lease: () => lease,
    review: { reviewInput: () => ({ task: () => 'board' }) },
    signal: undefined,
    agent: () => undefined,
    verifiedCwd: () => undefined,
    isCurrent: () => true,
    rememberFeedback() {},
    onPermissionCheck: audit,
    handler: async (params, _signal, _feedback, review, verified, hints) => {
      expect(review?.humanOnly).toBe(false)
      expect(hints?.humanReviewOnly).toBeUndefined()
      expect(verified).toBe('taskboard_list')
      expect(params.toolCall.rawInput).toEqual({ status: 'todo' })
      if (revoke) {
        definitions.delete('taskboard_list')
        listeners.get('tools/change')!()
      }
      return { outcome: { outcome: 'selected', optionId: 'yes' } }
    },
  }
  expect((await resolvePromptPermission(request(), scope)).outcome).toEqual({ outcome: 'selected', optionId: 'yes' })
  expect(audit.mock.calls[0]![0]).toMatchObject({
    identitySource: 'antigravity-deferred-input',
    reason: 'approval-required',
    verifiedToolName: 'taskboard_list',
  })
  const manual = vi.fn(async () => ({ outcome: { outcome: 'cancelled' as const } }))
  const native = request()
  native.toolCall = {
    toolCallId: 'native',
    kind: 'execute',
    rawInput: { CommandLine: 'echo' },
    _meta: { mcp: { server: server.name, tool: 'taskboard_list' } },
  }
  await resolvePromptPermission(native, { ...scope, review: undefined, handler: manual })
  expect(manual).toHaveBeenCalledWith(native, expect.anything(), expect.anything(), undefined, undefined, {
    humanReviewOnly: true,
  })
  for (const patch of [
    { name: null, rawInput: undefined },
    { rawInput: { ServerName: 'dshteam_other', ToolName: 'taskboard_list', Arguments: {} } },
    { _meta: { mcp: { server: 'other', tool: 'taskboard_list' } } },
  ]) {
    const params = request()
    Object.assign(params.toolCall, patch)
    await resolvePromptPermission(params, { ...scope, review: undefined, handler: manual })
    expect(manual).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolCall: expect.objectContaining({ title: params.toolCall.title }) }),
      expect.anything(),
      expect.anything(),
      undefined,
      undefined,
      { humanReviewOnly: true },
    )
  }
  expect((await resolvePromptPermission(request('unknown'), scope)).outcome).toMatchObject({ optionId: 'no' })
  revoke = true
  expect((await resolvePromptPermission(request(), scope)).outcome).toEqual({ outcome: 'cancelled' })
  expect((await resolvePromptPermission(request(), scope)).outcome).toMatchObject({ optionId: 'no' })
})

it('revokes a title-only manual target without granting identity or cancelling independent Agent permissions', async () => {
  const { lease, server, definitions, listeners } = await antigravityBridge()
  const request: acp.RequestPermissionRequest = {
    sessionId: 'acp',
    toolCall: { toolCallId: 'title-only', title: `${server.name}_target` },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
  }
  const inspection = await lease.inspectPermission!(request)
  expect(inspection).toMatchObject({
    reason: 'identity-unmatched',
    titleMatchesCurrentTool: true,
  })
  expect(inspection).not.toHaveProperty('response')
  const signal = lease.permissionSignal!(request)
  expect(signal).toBeDefined()
  expect(signal!.aborted).toBe(false)
  expect(lease.validatePermissionDecision!(request)).toBe(true)
  const native: acp.RequestPermissionRequest = {
    ...request,
    toolCall: { toolCallId: 'native', name: 'read_file', title: 'Read an Agent file' },
  }
  expect(await lease.inspectPermission!(native)).toMatchObject({ reason: 'identity-unmatched' })
  expect(lease.permissionSignal!(native)).toBeUndefined()

  definitions.delete('unrelated')
  listeners.get('tools/change')!()
  expect(signal!.aborted).toBe(false)
  expect(lease.validatePermissionDecision!(request)).toBe(true)

  definitions.delete('target')
  listeners.get('tools/change')!()
  expect(signal!.aborted).toBe(true)
  expect(lease.validatePermissionDecision!(request)).toBe(false)
  expect(lease.signal.aborted).toBe(false)
  expect(await lease.inspectPermission!(native)).toMatchObject({ reason: 'identity-unmatched' })
  expect(lease.permissionSignal!(native)).toBeUndefined()
})

const admissions = [
  'unchanged',
  'ended',
  'replaced',
  'unattended',
  'worktree',
  'worktree-revoked',
  'worktree-extra',
  'matching-arguments',
  'conflict-once',
  'conflict-multiple',
  'finished',
] as const

it.each(admissions)(
  'rechecks the captured Codex elicitation admission at reply time without a tools/change event (%s)',
  async (change) => {
    const worktree = change.startsWith('worktree')
    const conflict = change === 'conflict-once' || change === 'conflict-multiple'
    const read = conflict || change === 'matching-arguments' || change === 'finished'
    const tool = worktree ? 'exit_worktree' : read ? 'read' : 'target'
    const input = { server: 'host', tool, ...(read && { arguments: { file_path: 'first.ts', limit: 10 } }) }
    const meta = {
      codex_approval_kind: 'mcp_tool_call',
      ...(read && { tool_params: { limit: 10, file_path: conflict ? 'second.ts' : 'first.ts' } }),
    }
    const scopes = read && change !== 'conflict-once' ? ['once', 'session', 'always'] : ['once']
    const notify = vi.fn()
    const audit = vi.fn(async () => {
      if (change === 'worktree-revoked') currentAdmission.active = false
    })
    const target = new AbortController()
    let currentAdmission = { active: true }
    let capturedAdmission: typeof currentAdmission | undefined
    const elicitationSignal = vi.fn(() => {
      capturedAdmission = currentAdmission
      return target.signal
    })
    const validateElicitationDecision = vi.fn(
      () => capturedAdmission === currentAdmission && capturedAdmission?.active === true,
    )
    const lease: AcpMcpLease = {
      signal: new AbortController().signal,
      servers: [],
      beginPrompt() {},
      endPrompt() {},
      async close() {},
      elicitationSignal,
      validateElicitationDecision,
      // A form with extra wording is captured by the same lease, but is not relabelled.
      ...((worktree || (read && change !== 'conflict-multiple')) && { elicitationToolName: () => tool }),
      ...(worktree && {
        worktreeRefusal: () => ({ text: 'No session/fork', isCurrentOwner: () => true, notify }),
      }),
    }
    const shown = Promise.withResolvers<AbortSignal | undefined>()
    const answer = Promise.withResolvers<acp.CreateElicitationResponse>()
    const { seam } = await sharedTestSubprocess()
    // This peer reports the actual RPC response, not the local handler result.
    const script = String.raw`
      let buffer = '', promptId;
      const send = value => process.stdout.write(JSON.stringify(value) + '\n');
      process.stdin.on('data', chunk => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line);
          if (message.method === 'initialize') send({jsonrpc:'2.0',id:message.id,result:{protocolVersion:1,agentInfo:{name:'@agentclientprotocol/codex-acp',version:'fixture'},agentCapabilities:{}}});
          else if (message.method === 'session/new') send({jsonrpc:'2.0',id:message.id,result:{sessionId:'acp'}});
          else if (message.method === 'session/prompt') {
            promptId = message.id;
            send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'acp',update:{sessionUpdate:'tool_call',toolCallId:'target',title:'Host tool',status:'${change === 'finished' ? 'completed' : 'pending'}',rawInput:${JSON.stringify(input)},_meta:{is_mcp_tool_call:true}}}});
            const properties = {persist:{type:'string',enum:${JSON.stringify(scopes)}}};
            if (${change === 'worktree-extra'}) properties.reason = {type:'string'};
            send({jsonrpc:'2.0',id:900,method:'elicitation/create',params:{mode:'form',sessionId:'acp',toolCallId:'target',message:'Allow the tool?',_meta:${JSON.stringify(meta)},requestedSchema:{type:'object',properties,required:['persist']}}});
          } else if (message.id === 900) {
            send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'acp',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(message.result)}}}});
            send({jsonrpc:'2.0',id:promptId,result:{stopReason:'end_turn'}});
          }
        }
      });
      process.stdin.on('end', () => process.exit(0));
    `
    const argv = [process.execPath, '-e', script]
    const runtime = new AcpSessionRuntime({
      profileId: 'elicitation-admission-fixture',
      config: { command: process.execPath, args: argv.slice(1), env: {} },
      subprocess: seam,
      cwd: process.cwd(),
      prepareLaunch: async () => ({ argv, env: {}, spawnPlan: { argv, env: {} } }),
      createMcpLease: async () => lease,
      onPermissionCheck: audit,
      unattendedQuestionReason: () => (change === 'unattended' ? 'Human approval required' : undefined),
      onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
      onElicitationRequest: async (_params, signal) => {
        shown.resolve(signal)
        return await answer.promise
      },
    })
    cleanups.push(() => runtime.close())
    const received: string[] = []
    const onDelegationBlocked = vi.fn()
    const prompt = runtime.prompt(
      [{ type: 'text', text: 'Ask the Host tool permission' }],
      ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
          received.push(update.content.text)
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { onDelegationBlocked },
    )
    if (conflict || change === 'finished') {
      // The same request must not fall through to a manual permission card.
      expect(await Promise.race([prompt.then(() => 'done'), shown.promise.then(() => 'shown')])).toBe('done')
      expect(JSON.parse(received.join(''))).toEqual({ action: 'cancel' })
      expect(onDelegationBlocked).not.toHaveBeenCalled()
      return
    }
    if (change === 'unattended') {
      expect((await prompt).stopReason).toBe('end_turn')
      expect(JSON.parse(received.join(''))).toEqual({ action: 'cancel' })
      expect(onDelegationBlocked).toHaveBeenCalledWith('Human approval required')
      return
    }
    if (change === 'worktree' || change === 'worktree-revoked') {
      expect(await Promise.race([prompt.then(() => 'done'), shown.promise.then(() => 'shown')])).toBe('done')
      expect(audit).toHaveBeenCalledWith(
        { reason: 'worktree-unsupported', toolName: tool, identitySource: 'codex-input' },
        expect.objectContaining({ sessionId: 'acp' }),
      )
      expect(notify).toHaveBeenCalledTimes(change === 'worktree' ? 1 : 0)
      expect(JSON.parse(received.join(''))).toEqual({ action: change === 'worktree' ? 'decline' : 'cancel' })
      return
    }
    const signal = await shown.promise
    expect(audit).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(signal?.aborted).toBe(false)
    if (change === 'ended') currentAdmission.active = false
    else if (change === 'replaced') currentAdmission = { active: true }
    // No event or abort was emitted: the reply boundary must query the owner.
    expect(target.signal.aborted).toBe(false)
    answer.resolve({ action: 'accept', content: { persist: 'once' } })
    await prompt
    expect(elicitationSignal).toHaveBeenCalledOnce()
    expect(validateElicitationDecision).toHaveBeenCalledTimes(2)
    expect(JSON.parse(received.join(''))).toEqual(
      change === 'unchanged' || change === 'worktree-extra' || change === 'matching-arguments'
        ? { action: 'accept', content: { persist: 'once' } }
        : { action: 'cancel' },
    )
  },
)
