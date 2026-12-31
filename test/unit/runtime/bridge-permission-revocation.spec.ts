import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type * as acp from '@agentclientprotocol/sdk'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'
import { nativeAntigravityPermission } from '../../../src/agents/antigravity.ts'
import { deliverPermissionResponse } from '../../../src/protocol/v1/permission-response.ts'
import {
  createAcpNativePermissionHandler,
  NO_EXTERNAL_POLICY,
  type AcpNativeApprovalService,
  type AcpNativePermissionBridgeDeps,
  type AcpPermissionAuditRecord,
} from '../../../src/domain/policy/permissions.ts'
import { resolvePromptPermission } from '../../../src/runtime/session/prompt-permission.ts'
import type { AcpMcpLease } from '../../../src/runtime/session/mcp-lease.ts'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function permissionBridge(profile = 'antigravity', extra: string[] = []) {
  const owner = new Context()
  cleanups.push(() => owner.fiber.dispose())
  const agent = { id: 'lead', inbox: { nextStep: [], nextTurn: [] } }
  const definitions = new Map(
    ['target', 'unrelated', 'taskboard_list', ...extra].map((name) => [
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
  const lease = await createDshToolBridge(ctx, agent.id, { mcpCapabilities: { http: true } }, profile, [
    ...definitions.values(),
  ])
  if (lease === undefined) throw new Error('Missing bridge fixture')
  cleanups.push(() => lease.close())
  lease.beginPrompt(new AbortController().signal)
  const server = lease.servers[0]!
  return { lease, server, definitions, listeners }
}

async function pendingApproval(
  name: string,
  args: Record<string, unknown>,
  denyExecute: boolean | 'transport' = false,
  native?: Partial<acp.ToolCallUpdate>,
  allow = false,
) {
  const { lease, server } = await permissionBridge('antigravity', [name])
  const activity = vi.spyOn(lease, 'presentTool')
  const inspect = vi.spyOn(lease, 'inspectPermission')
  const patch = vi.spyOn(lease, 'inspectPatch')
  const owner = { agent: {} }
  const rememberFeedback = vi.fn()
  const append = vi.fn(async (_record: AcpPermissionAuditRecord) => {})
  const request = vi.fn<AcpNativeApprovalService['request']>(async () => (allow ? 'allowed-once' : 'rejected'))
  const ask = vi.fn<NonNullable<AcpNativePermissionBridgeDeps['permissionQuestions']>['ask']>(
    async ({ questions }) => ({
      answers: [{ id: questions[0]!.id, selected: [questions[0]!.options![1]!.label] }],
    }),
  )
  const evaluateBinary = vi.fn<NonNullable<AcpNativeApprovalService['evaluateBinary']>>(
    async ({ params, transportKind }) =>
      denyExecute && (denyExecute === 'transport' ? transportKind : params.toolCall.kind) === 'execute'
        ? { decision: 'deny-once' as const, reason: 'Blocked' }
        : NO_EXTERNAL_POLICY,
  )
  const toolCall: acp.ToolCallUpdate = native
    ? { toolCallId: 'native', rawInput: args, ...native }
    : name === 'run_command'
      ? { toolCallId: 'native', name, kind: 'execute', rawInput: args }
      : {
          toolCallId: 'lazy',
          name: 'call_mcp_tool',
          title: 'MCP Tool ' + name,
          kind: 'execute',
          rawInput: { ServerName: server.name, ToolName: name, Arguments: args },
        }
  const params: acp.RequestPermissionRequest = {
    sessionId: 'session',
    toolCall,
    options: [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ],
  }
  const original = structuredClone(params)
  const result = await resolvePromptPermission(params, {
    snapshots: new Map(),
    reviewedOperations: new WeakMap(),
    lease: () => lease,
    review: undefined,
    signal: undefined,
    agent: () => undefined,
    verifiedCwd: () => undefined,
    isCurrent: () => true,
    rememberFeedback,
    onPermissionCheck: undefined,
    handler: (params, signal, feedback, _review, verifiedToolName, hints) =>
      createAcpNativePermissionHandler({
        ...hints,
        ...(verifiedToolName && { verifiedToolName }),
        getAgent: () => owner.agent,
        ...(feedback && { onPolicyDenial: feedback }),
        audit: { append },
        approval: { request, evaluateBinary },
        permissionQuestions: { ask },
        permissionProfile: 'antigravity',
        nativeQuestionProfile: 'antigravity',
      })(params, signal),
  })
  expect(inspect).toHaveBeenCalledOnce()
  expect(activity).not.toHaveBeenCalled()
  expect(params).toEqual(original)
  return {
    owner,
    rememberFeedback,
    lease,
    append,
    result,
    patch,
    question: ask.mock.lastCall?.[0].questions[0]?.question,
    card: request.mock.lastCall?.[0],
    policy: evaluateBinary.mock.lastCall?.[0],
  }
}

async function approval(...args: Parameters<typeof pendingApproval>) {
  const { result, ...facts } = await pendingApproval(...args)
  return { ...facts, result: await deliverPermissionResponse(result, () => true) }
}

it.each(['native-approval', 'external-policy'])(
  'withdraws the %s selection if the DSH owner changes before delivery',
  async (via) => {
    const policy = via === 'external-policy'
    const { result, owner, append, rememberFeedback } = await pendingApproval(
      'run_command',
      { command: 'echo ok' },
      policy,
      undefined,
      true,
    )
    expect(result.outcome).toEqual({ outcome: 'selected', optionId: policy ? 'no' : 'yes' })
    expect(append.mock.lastCall?.[0].data).toMatchObject({ phase: 'decided', decisionVia: via })
    owner.agent = {}
    expect((await deliverPermissionResponse(result, () => true)).outcome).toEqual({ outcome: 'cancelled' })
    expect(append.mock.calls.map(([record]) => record.data.phase)).toEqual(['asked', 'decided', 'decision-withdrawn'])
    expect(rememberFeedback).not.toHaveBeenCalled()
  },
)

it.each([
  { name: 'list_subagent_models', args: { provider: 'acp-antigravity-acp' } },
  { name: 'future_lookup', args: { command: 'data', argv: ['x'], cwd: 'data', extra: { nested: true } } },
  { name: 'terminal_send', args: { text: 'x', command: 'data', submit: false } },
])('discloses $name as MCP data on both localized cards', async ({ name, args }) => {
  const { card, policy } = await approval(name, args)
  expect(policy?.params.toolCall).toMatchObject({
    kind: name === 'terminal_send' ? 'execute' : 'other',
    name,
    rawInput: args,
  })
  expect(policy?.transportKind).toBe('execute')
  expect(card).toMatchObject({ toolName: name, toolArgs: args })
  expect(card).not.toHaveProperty('commandLine')
  for (const reason of [card!.displayReason!.en, card!.displayReason!.zh]) {
    expect(reason).toContain(name)
    expect(reason).toContain(JSON.stringify(args, null, 2))
    expect(reason).not.toMatch(/未提供命令详情|Command details were not provided/)
  }
})

it('withdraws a manual selection when the prompt ends before SDK delivery', async () => {
  const { result, lease, append } = await pendingApproval('target', {}, false, undefined, true)
  expect(result.outcome).toEqual({ outcome: 'selected', optionId: 'yes' })
  lease.endPrompt()
  expect((await deliverPermissionResponse(result, () => true)).outcome).toEqual({ outcome: 'cancelled' })
  expect(append.mock.calls.map(([r]) => r.data.phase)).toEqual(['asked', 'decided', 'decision-withdrawn'])
})

it.each([
  { name: 'mcp_foreign_lookup', title: 'Run mcp_foreign_lookup' },
  { name: 'call_mcp_tool', title: 'MCP Tool lookup' },
  { title: 'MCP Tool lookup' },
  { name: 'lookup', title: 'MCP Tool lookup' },
  { _meta: { mcp: { server: 'foreign', tool: 'lookup' } } },
  { _meta: { is_mcp_tool_call: true } },
])('keeps foreign MCP execution opaque without changing policy evidence %j', async (call) => {
  const args = { command: 'data' }
  const rawInput =
    call.title === 'MCP Tool lookup' ? { ServerName: 'foreign', ToolName: 'lookup', Arguments: args } : args
  const { card, policy } = await approval('native', rawInput, false, { ...call, kind: 'execute' })
  expect(policy?.params.toolCall).toMatchObject({ ...call, kind: 'execute', rawInput })
  expect(policy?.dshTool).toBeUndefined()
  expect(card?.toolArgs).toEqual(rawInput)
  expect(card).not.toHaveProperty('commandLine')
  expect(card?.reason).toContain('"command": "data"')
  expect(card?.reason).not.toMatch(/Command details|未提供命令/)
})

it.each([{ name: 'bash', kind: 'other' as const }, {}])(
  'preserves AGY execute denials for native %j',
  async (native) => {
    const args = { CommandLine: 'echo ok', cwd: 'one', Cwd: 'two', extra: 42 }
    const { card, policy, result } = await approval('native', args, true, native)
    expect(policy?.params.toolCall).toMatchObject({ kind: 'execute', rawInput: args })
    expect(card).toBeUndefined()
    expect(result.outcome).toMatchObject({ optionId: 'no' })
  },
)

it.each([
  { label: 'foreign server', args: { server: 'foreign', tool: 'lookup', CommandLine: 'data' }, call: {} },
  { label: 'bash without kind', args: { CommandLine: 'data' }, call: { name: 'bash' } },
  { label: 'non-string command', args: { CommandLine: ['data'] }, call: {} },
  { label: 'MCP title', args: { CommandLine: 'data' }, call: { title: 'dshteam_foreign_lookup' } },
  { label: 'qualified MCP title', args: { CommandLine: 'data' }, call: { title: 'mcp__other__bash' } },
  { label: 'lazy MCP title', args: { CommandLine: 'data' }, call: { title: 'Run call_mcp_tool' } },
])('keeps $label outside native AGY execute policy and command injection', async ({ args, call }) => {
  const { policy, card } = await approval('native', args, true, { toolCallId: 'native', ...call })
  expect(policy?.params.toolCall.kind).toBeUndefined()
  expect(card?.toolArgs).toEqual(args)
  expect(card).not.toHaveProperty('commandLine')
})

it.each(['rawInput', '_meta'])('excludes all MCP identity markers on %s from both AGY signatures', (where) => {
  for (const key of [
    'server',
    'serverName',
    'ServerName',
    'tool',
    'toolName',
    'ToolName',
    'mcp',
    'is_mcp_tool_call',
    'Arguments',
    'claudeCode',
    'cognition.ai/unknown',
    'codebuddy.ai/unknown',
  ]) {
    for (const signature of [{ name: 'bash', kind: 'other' as const }, {}]) {
      const marker = { [key]: false }
      const call = {
        toolCallId: 'opaque',
        ...signature,
        rawInput: { CommandLine: 'data', ...(where === 'rawInput' && marker) },
        ...(where === '_meta' && { _meta: marker }),
      }
      expect(nativeAntigravityPermission(call)).toBe(call)
    }
  }
})

it('warns for native AGY bash even when classified as other', async () => {
  const { card } = await approval('native', {}, false, { name: 'bash', kind: 'other' })
  expect(card?.displayReason?.zh).toContain('未提供命令详情')
})

it.each([{ name: 'bash', kind: 'other' as const }, {}])(
  'forwards a confirmed native AGY command %j',
  async (native) => {
    const { card, policy } = await approval('native', { CommandLine: 'echo ok' }, false, native)
    expect(policy?.params.toolCall.kind).toBe('execute')
    expect(card?.commandLine).toBe('echo ok')
  },
)

it('passes command_line only on a command channel', async () => {
  const args = { command_line: 'echo native' }
  const { card } = await approval('run_command', args)
  expect(card?.commandLine).toBe(args.command_line)
  expect(card?.reason).not.toContain('Command details were not provided')
  const query = await approval('future_query', args)
  expect(query.card).not.toHaveProperty('commandLine')
  expect(query.card?.toolArgs).toEqual(args)
})

it('never recasts an unverified MCP wrapper as native bash', async () => {
  const args = { ServerName: 'untrusted', ToolName: 'bash', CommandLine: 'opaque' }
  const { policy } = await approval('native', args, true, { name: 'bash', kind: 'other' })
  expect(policy?.params.toolCall).toMatchObject({ kind: 'other', rawInput: args })
})

it.each(['bash', 'pwsh', 'run_command'])('warns when %s has no command', async (name) => {
  const { card } = await approval(name, {})
  expect(card?.displayReason?.zh).toContain('未提供命令详情')
  expect(card?.displayReason?.en).toContain('Command details were not provided')
})

it.each(['bash', 'pwsh', 'run_command'])('passes the actual %s command to native approval', async (name) => {
  const { card } = await approval(name, { CommandLine: 'echo ok' })
  expect(card?.commandLine).toBe('echo ok')
  expect(card?.reason).toContain('echo ok')
})

it.each([
  ['read', 'path'],
  ['edit', 'path'],
  ['read', 'filePath'],
  ['edit', 'filepath'],
  ['write', 'path'],
  ['read_image', 'filePath'],
  ['str_replace_editor', 'TargetFile'],
] as const)('keeps conflicting %s paths in policy and approval (%s)', async (name, alias) => {
  const args = { [alias]: 'one', file_path: 'two', extra: true }
  const { card, policy, question } = await approval(name, args)
  expect(policy?.dshTool).toBeUndefined()
  expect(policy?.params.toolCall.rawInput).toEqual({ ServerName: expect.any(String), ToolName: name, Arguments: args })
  expect(card).toBeUndefined()
  expect(question).toContain(`"${alias}": "one"`)
  expect(question).toContain('"file_path": "two"')
  expect(question).toContain('The file paths disagree')
  expect(question).not.toContain('Command details were not provided')
})

it.each([
  ['read', 'read'],
  ['read_image', 'read'],
  ['write', 'edit'],
  ['edit', 'edit'],
  ['str_replace_editor', 'edit'],
  ['glob', 'search'],
  ['grep', 'search'],
  ['web_fetch', 'fetch'],
  ['web_search', 'fetch'],
  ['list_subagent_models', 'other'],
] as const)(
  'preserves the existing %s policy classification separately from a lazy execute wrapper',
  async (name, kind) => {
    const { card, question, policy } = await approval(name, { path: 'one' }, true)
    expect(policy).toMatchObject({ dshTool: { name }, transportKind: 'execute', params: { toolCall: { kind, name } } })
    expect(card ?? question).toBeDefined()
  },
)

it('allows a policy to deny the transport kind independently of file classification', async () => {
  const { result, card, policy } = await approval('read', { path: 'one' }, 'transport')
  expect(policy?.params.toolCall.kind).toBe('read')
  expect(result.outcome).toMatchObject({ optionId: 'no' })
  expect(card).toBeUndefined()
})

it('checks a verified lazy execute patch with direct input', async () => {
  const { patch } = await approval('apply_patch', { input: 'invalid' })
  expect(patch).toHaveBeenCalledOnce()
})

it.each(['codex', 'codebuddy', 'opencode', 'devin', 'claude'])(
  'rejects foreign peer evidence on %s',
  async (profile) => {
    const { lease, server } = await permissionBridge(profile)
    const toolName = 'mcp__' + server.name + '__target'
    for (const _meta of [
      ...(profile === 'claude' ? [] : [{ claudeCode: { toolName } }]),
      ...(profile === 'devin' ? [] : [{ 'cognition.ai/toolName': toolName }]),
    ]) {
      const params = { sessionId: 's', toolCall: { toolCallId: 'foreign', _meta }, options: [] }
      expect(await lease.inspectPermission!(params)).toMatchObject({
        reason: 'identity-unmatched',
        structuredIdentityPresent: false,
        unverifiedMcp: true,
      })
      expect(lease.permissionSignal!(params)).toBeUndefined()
    }
  },
)

it.each(['codex', 'codebuddy', 'opencode', 'devin', 'claude', 'antigravity'])(
  'withholds verified %s identity when single-file paths differ, including wrapped operands',
  async (profile) => {
    const { lease, server } = await permissionBridge(profile, ['read'])
    const name = 'mcp__' + server.name + '__read'
    const inspect = (other: string) => {
      const args = { file_path: 'first', path: other }
      const call =
        profile === 'codex'
          ? {
              name: 'read',
              rawInput: { server: server.name, tool: 'read', arguments: args },
              _meta: { is_mcp_tool_call: true },
            }
          : profile === 'codebuddy'
            ? { name: 'DeferExecuteTool', rawInput: { toolName: name, params: args } }
            : profile === 'antigravity'
              ? { name: 'read', rawInput: args, _meta: { mcp: { server: server.name, tool: 'read' } } }
              : { name, rawInput: args }
      return lease.inspectPermission!({ sessionId: 'session', toolCall: { toolCallId: 'read', ...call }, options: [] })
    }
    expect(await inspect('first')).toMatchObject({ verifiedToolName: 'read' })
    expect(await inspect('second')).not.toHaveProperty('verifiedToolName')
  },
)

it.each(['codex', 'codebuddy', 'opencode', 'devin', 'claude'])(
  'treats contradictory MCP claims as revocable human-only evidence on %s',
  async (profile) => {
    const { lease, server, definitions, listeners } = await permissionBridge(profile, ['read', 'write'])
    const prefix = 'mcp__' + server.name + '__'
    const name = prefix + 'read'
    const input = { toolCallId: 'read', name, rawInput: { file_path: 'a' } }
    expect(await lease.inspectPermission!({ sessionId: 's', toolCall: input, options: [] })).toMatchObject({
      verifiedToolName: 'read',
    })
    const requests = []
    for (const _meta of [
      { 'codebuddy.ai/toolName': prefix + 'write' },
      { mcp: { server: server.name, tool: 'write' } },
      { 'cognition.ai/permissionRule': prefix + 'write' },
      { 'cognition.ai/inferenceToolName': prefix + 'write' },
    ]) {
      const params = { sessionId: 's', toolCall: { ...input, _meta }, options: [] }
      const result = await lease.inspectPermission!(params)
      expect(result).not.toHaveProperty('verifiedToolName')
      expect(lease.permissionSignal!(params)?.aborted).toBe(false)
      requests.push(params)
    }
    definitions.delete('write')
    listeners.get('tools/change')!()
    for (const params of requests) expect(lease.permissionSignal!(params)?.aborted).toBe(true)
  },
)

it('audits the live lazy MCP target, suppresses human-only routing and withdraws a late grant', async () => {
  const { lease, server, definitions, listeners } = await permissionBridge()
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
  const dispatch = async (params = request(), owner = scope) =>
    deliverPermissionResponse(await resolvePromptPermission(params, owner), () => true)
  expect((await dispatch()).outcome).toEqual({ outcome: 'selected', optionId: 'yes' })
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
  await dispatch(native, { ...scope, review: undefined, handler: manual })
  expect(manual).toHaveBeenCalledWith(native, expect.anything(), expect.anything(), undefined, undefined, {
    humanReviewOnly: true,
    transportKind: 'execute',
  })
  for (const patch of [
    { name: null, rawInput: undefined },
    { rawInput: { ServerName: 'dshteam_other', ToolName: 'taskboard_list', Arguments: {} } },
    { _meta: { mcp: { server: 'other', tool: 'taskboard_list' } } },
    {
      rawInput: { ServerName: server.name, ToolName: 'taskboard_list', Arguments: {}, extra: true },
      _meta: { verifiedToolName: 'taskboard_list', permissionEvidence: { call: { rawInput: {} } } },
    },
  ]) {
    const params = request()
    Object.assign(params.toolCall, patch)
    await dispatch(params, { ...scope, review: undefined, handler: manual })
    expect(manual).toHaveBeenLastCalledWith(
      expect.objectContaining({
        toolCall: expect.objectContaining({
          title: params.toolCall.title,
          ...(params.toolCall.rawInput !== undefined && { rawInput: params.toolCall.rawInput }),
        }),
      }),
      expect.anything(),
      expect.anything(),
      undefined,
      undefined,
      { humanReviewOnly: true, transportKind: 'execute' },
    )
  }
  expect((await dispatch(request('unknown'))).outcome).toMatchObject({ optionId: 'no' })
  revoke = true
  expect((await dispatch()).outcome).toEqual({ outcome: 'cancelled' })
  expect((await dispatch()).outcome).toMatchObject({ optionId: 'no' })
})

it('revokes a title-only manual target without granting identity or cancelling independent Agent permissions', async () => {
  const { lease, server, definitions, listeners } = await permissionBridge()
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
  'conflict-alias',
  'conflict-multiple',
  'finished',
] as const

it.each(admissions)(
  'rechecks the captured Codex elicitation admission at reply time without a tools/change event (%s)',
  async (change) => {
    const worktree = change.startsWith('worktree')
    const conflict = change === 'conflict-once' || change === 'conflict-multiple'
    const alias = change === 'conflict-alias'
    const read = conflict || alias || change === 'matching-arguments' || change === 'finished'
    const tool = worktree ? 'exit_worktree' : read ? 'read' : 'target'
    const input = {
      server: 'host',
      tool,
      ...(read && { arguments: { file_path: 'first.ts', limit: 10, ...(alias && { path: 'other.ts' }) } }),
    }
    const meta = {
      codex_approval_kind: 'mcp_tool_call',
      ...(alias
        ? { tool_params: input.arguments }
        : read && { tool_params: { limit: 10, file_path: conflict ? 'second.ts' : 'first.ts' } }),
    }
    const scopes = read && !alias && change !== 'conflict-once' ? ['once', 'session', 'always'] : ['once']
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
    if (conflict || alias || change === 'finished') {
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
