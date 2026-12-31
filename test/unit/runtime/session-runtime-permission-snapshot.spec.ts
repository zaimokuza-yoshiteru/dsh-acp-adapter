import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type * as acp from '@agentclientprotocol/sdk'
import {
  AcpSessionRuntime,
  type AcpPromptOptions,
  type AcpSessionRuntimeOptions,
} from '../../../src/runtime/session/session-runtime.ts'
import type { SubprocessSeam } from '../../../src/runtime/process/subprocess.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'
import { createAcpNativePermissionHandler, discardPermissionResponse } from '../../../src/domain/policy/permissions.ts'
import { createPermissionCheckAudit } from '../../../src/domain/policy/events.ts'
import { resolvePromptPermission } from '../../../src/runtime/session/prompt-permission.ts'
import { deliverPermissionResponse } from '../../../src/protocol/v1/permission-response.ts'
import type { AcpMcpLease } from '../../../src/runtime/session/mcp-lease.ts'
import { Context } from '@deepseek-ai/cordis'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'
import { fakeToolBatch } from '../../fixtures/tool-batch-testing.ts'

const PROMPT: acp.ContentBlock[] = [{ type: 'text', text: 'permission snapshot test' }]

let subprocess: SubprocessSeam
const runtimes: AcpSessionRuntime[] = []
const roots: string[] = []
const bridgeCleanups: Array<() => Promise<unknown>> = []

beforeAll(async () => {
  subprocess = (await sharedTestSubprocess()).seam
})

afterEach(async () => {
  await Promise.allSettled(runtimes.splice(0).map(async (runtime) => await runtime.close()))
  for (const close of bridgeCleanups.splice(0).reverse()) await close()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function createRuntime(
  onPermissionRequest: NonNullable<AcpSessionRuntimeOptions['onPermissionRequest']>,
  mode:
    | { request: Partial<acp.ToolCallUpdate>; changes?: readonly Partial<acp.ToolCallUpdate>[] }
    | 'raw-input'
    | 'generic-metadata'
    | 'opencode-child'
    | 'content-json'
    | 'content-json-prefixed'
    | 'content-json-unrelated'
    | 'content-json-late'
    | 'devin-mcp-bare-name'
    | 'devin-mcp-uncorrelated'
    | 'devin-mcp-verified'
    | 'bridge-tool' = 'raw-input',
  previousStatus: 'in_progress' | 'completed' = 'in_progress',
  mcpLease?: AcpMcpLease,
  onPermissionCheck?: AcpSessionRuntimeOptions['onPermissionCheck'],
  cancelGraceMs = 5_000,
  echoPermissionResult: boolean | 'capture-prompts' | 'cancel-on-deny' = false,
  verifyReviewOrigin?: () => Promise<boolean>,
): AcpSessionRuntime {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-runtime-permission-snapshot-'))
  roots.push(root)
  const race = typeof mode === 'object' ? mode : undefined
  const devin = typeof mode === 'string' && mode.startsWith('devin-mcp-')
  const peer = devin
    ? { name: 'affogato', title: 'Devin Agent', version: '3000.16.16' }
    : { name: mode === 'opencode-child' ? 'OpenCode' : 'permission-snapshot', version: '1' }
  const initialInput =
    race || mode === 'raw-input' || devin || mode === 'bridge-tool'
      ? `rawInput:{command:'printf SNAPSHOT_OK'},`
      : `content:[{type:'content',content:{type:'text',text:'{\\"command\\":\\"printf SNAPSHOT_OK\\"}'}}],`
  const permissionCallId =
    mode === 'content-json-prefixed'
      ? '0:shared-call'
      : mode === 'content-json-unrelated'
        ? 'permission-only-id'
        : 'shared-call'
  const permissionMeta =
    mode === 'opencode-child'
      ? ",_meta:{'opencode/child-session':{id:'child',parentID:'root',depth:1}}"
      : mode === 'devin-mcp-uncorrelated' || mode === 'devin-mcp-verified'
        ? ",_meta:{'cognition.ai/permissionRule':'mcp__dsh__present'}"
        : mode === 'generic-metadata'
          ? ",_meta:{toolName:'ask_user_question',interactionKind:'question'}"
          : ''
  const updateMeta =
    mode === 'devin-mcp-verified'
      ? ",_meta:{'cognition.ai/toolName':'mcp__dsh__present','cognition.ai/eventType':'mcp_tool_call'}"
      : ''
  const permissionKind = mode === 'raw-input' ? '' : `,kind:'execute'`
  const updateSessionId = 'permission-snapshot-session'
  const updateTitle = mode === 'devin-mcp-bare-name' ? 'Calling present from dsh' : 'Run visible command'
  const updateName =
    mode === 'devin-mcp-bare-name'
      ? 'present'
      : mode === 'devin-mcp-verified'
        ? 'mcp__dsh__present'
        : mode === 'bridge-tool'
          ? `mcp__${mcpLease!.servers[0]!.name}__present`
          : 'terminal'
  const updates = `send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'${updateSessionId}',update:{sessionUpdate:'tool_call',toolCallId:'shared-call',title:'${updateTitle}',name:'${updateName}',kind:'execute',status:'pending'${updateMeta},${initialInput}locations:[{path:'/tmp/snapshot'}]}}});send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'${updateSessionId}',update:{sessionUpdate:'tool_call_update',toolCallId:'shared-call',title:null,status:'${previousStatus}',rawOutput:{phase:'awaiting-permission'}}}});`
  const firstPrompt =
    mode === 'content-json-late'
      ? `permission(permissionId);setTimeout(()=>{${updates}},40);`
      : `${updates}permission(permissionId);`
  // Release these wire updates only when the approval or audit has actually started.
  const pendingChanges = race?.changes?.length
    ? `const waiting = setInterval(() => {
        if (!require('node:fs').existsSync('advance')) return
        clearInterval(waiting)
        for (const change of ${JSON.stringify(race.changes)})
          send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'${updateSessionId}',update:{sessionUpdate:'tool_call_update',toolCallId:'shared-call',...change}}})
      }, 5)`
    : ''
  const requestContent = race
    ? `,...${JSON.stringify(race.request)}`
    : mode === 'raw-input'
      ? ''
      : `,content:[{type:'content',content:{type:'text',text:'Requesting approval to run the visible command'}}]`
  const capturePrompt =
    race || echoPermissionResult === 'capture-prompts'
      ? `require('node:fs').appendFileSync('prompts.jsonl',JSON.stringify(m.params.prompt)+'\\n');`
      : ''
  const replyMeta = mode === 'generic-metadata' ? ",_meta:{source:'background_task_completed'}" : ''
  const permissionEcho =
    race || echoPermissionResult === true || mode === 'generic-metadata'
      ? `send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'${updateSessionId}',update:{sessionUpdate:'agent_message_chunk'${replyMeta},content:{type:'text',text:JSON.stringify(m.result)}}}});`
      : ''
  const denyOption =
    race || typeof echoPermissionResult === 'string' ? ",{optionId:'deny',name:'Deny',kind:'reject_once'}" : ''
  const retryFirstDenial =
    echoPermissionResult === 'capture-prompts'
      ? `if (m.id === 101 && m.result?.outcome?.optionId === 'deny') {
           promptIds.set(1000, promptIds.get(m.id))
           permission(1000, 'retried-call')
           continue
         }`
      : ''
  const script = `
    let b = '', promptSeq = 0
    const promptIds = new Map()
    const send = m => process.stdout.write(JSON.stringify(m) + '\\n')
    const permission = (id, callId = '${permissionCallId}') => send({
      jsonrpc: '2.0', id, method: 'session/request_permission',
      params: { sessionId: 'permission-snapshot-session', toolCall: {toolCallId: callId${permissionKind}${requestContent}${permissionMeta}},
        options: [{optionId:'allow',name:'Allow',kind:'allow_once'}${denyOption}] }
    })
    process.stdin.on('data', d => {
      b += d
      let i
      while ((i = b.indexOf('\\n')) >= 0) {
        const line = b.slice(0, i)
        b = b.slice(i + 1)
        if (!line.trim()) continue
        const m = JSON.parse(line)
        if (m.method === 'initialize')
          send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentInfo:${JSON.stringify(peer)},agentCapabilities:{}}})
        else if (m.method === 'session/new') send({jsonrpc:'2.0',id:m.id,result:{sessionId:'permission-snapshot-session'}})
        else if (m.method === 'session/prompt') {
          ${capturePrompt}
          const permissionId = 100 + ++promptSeq
          promptIds.set(permissionId, m.id)
          if (promptSeq === 1) { ${firstPrompt} ${pendingChanges} }
          else if (${!!race}) send({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}})
          else permission(permissionId)
        } else if (promptIds.has(m.id)) {
          ${retryFirstDenial}
          ${permissionEcho}
          send({jsonrpc:'2.0',id:promptIds.get(m.id),result:{stopReason:${echoPermissionResult === 'cancel-on-deny' ? "(m.result?.outcome?.optionId === 'deny' ? 'cancelled' : 'end_turn')" : "'end_turn'"}}})
        }
      }
    })
    process.stdin.on('end', () => process.exit(0))
    setInterval(() => {}, 1 << 30)
  `
  const argv = [process.execPath, '-e', script]
  const env: Record<string, string> = {}
  const runtime = new AcpSessionRuntime({
    profileId: 'runtime-permission-snapshot',
    config: { command: process.execPath, args: argv.slice(1), env },
    subprocess,
    cwd: root,
    cancelGraceMs,
    ...(verifyReviewOrigin && { verifyReviewOrigin }),
    prepareLaunch: async () => ({
      argv,
      env,
      spawnPlan: { argv, env },
    }),
    createMcpLease: async () => mcpLease,
    onPermissionRequest,
    ...(onPermissionCheck === undefined ? {} : { onPermissionCheck }),
  })
  runtimes.push(runtime)
  return runtime
}

function permissionRace(changes: readonly Partial<acp.ToolCallUpdate>[]) {
  const observed = Promise.withResolvers<void>()
  const advance = vi.fn(async () => {
    fs.writeFileSync(path.join(roots.at(-1)!, 'advance'), '')
    await observed.promise
  })
  async function reply(runtime: AcpSessionRuntime, options?: AcpPromptOptions) {
    const received: string[] = []
    let remaining = changes.length
    await runtime.prompt(
      PROMPT,
      ({ update }) => {
        if (update.sessionUpdate === 'tool_call_update' && advance.mock.calls.length && --remaining === 0)
          observed.resolve()
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
          received.push(update.content.text)
      },
      undefined,
      undefined,
      undefined,
      undefined,
      options,
    )
    return JSON.parse(received.join('')).outcome
  }
  return { advance, reply }
}

it.each(['reentry', 'arguments', 'completed', 'identity'] as const)(
  'revokes a resolved selection on same-ID %s before SDK delivery',
  async (change) => {
    const withdraw = vi.fn(async () => {})
    let calls = 0
    const runtime = createRuntime(
      async () => {
        if (++calls > 1) return { outcome: { outcome: 'cancelled' } }
        return { outcome: { outcome: 'selected', optionId: 'allow' }, withdraw }
      },
      { request: {} },
    )
    // Interleave a real request/update after the prompt promise settles, before
    // the connection's SDK callback resumes. No timers or guessed microtask counts.
    const handle = runtime['handlePermissionRequest'].bind(runtime)
    runtime['handlePermissionRequest'] = async (params, signal) => {
      const response = await handle(params, signal)
      if (change === 'reentry') await handle(params, signal)
      else
        runtime['applyUpdate']({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: params.toolCall.toolCallId,
            ...(change === 'arguments'
              ? { rawInput: { command: 'changed' } }
              : change === 'identity'
                ? { _meta: { mcp: { server: 'foreign', tool: 'lookup' } } }
                : { status: 'completed' as const }),
          },
        })
      return response
    }
    expect(await permissionRace([]).reply(runtime)).toEqual({ outcome: 'cancelled' })
    expect(calls).toBe(change === 'reentry' ? 2 : 1)
    expect(withdraw).toHaveBeenCalledOnce()
  },
)

it('keeps unattended denial feedback when no reject option is available', async () => {
  const onDelegationBlocked = vi.fn()
  const rememberFeedback = vi.fn()
  await resolvePromptPermission(
    { sessionId: 'session', toolCall: { toolCallId: 'blocked' }, options: [] },
    {
      snapshots: new Map(),
      reviewedOperations: new WeakMap(),
      lease: () => undefined,
      review: { onDelegationBlocked },
      signal: undefined,
      agent: () => undefined,
      verifiedCwd: () => undefined,
      isCurrent: () => true,
      rememberFeedback,
      onPermissionCheck: undefined,
      handler: async (_params, _signal, feedback) => {
        feedback?.({ text: 'Permission required', unattended: true, isCurrentOwner: () => true })
        return { outcome: { outcome: 'cancelled' } }
      },
    },
  )
  expect(rememberFeedback).toHaveBeenCalledOnce()
  expect(onDelegationBlocked).toHaveBeenCalledExactlyOnceWith('Permission required')
})

function completeBeforeDelivery(runtime: AcpSessionRuntime) {
  const handle = runtime['handlePermissionRequest'].bind(runtime)
  runtime['handlePermissionRequest'] = async (params, signal) => {
    const response = await handle(params, signal)
    runtime['applyUpdate']({
      sessionId: params.sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: params.toolCall.toolCallId, status: 'completed' },
    })
    return response
  }
}

it.each(['success', 'cancel', 'throw', 'review-throw'])('releases only the delivered operation on %s', async (mode) => {
  const toolCall = { toolCallId: 'reused' }
  const reviewedOperations = new WeakMap()
  const snapshots = new Map([[toolCall.toolCallId, toolCall]])
  const withdraw = vi.fn(async () => {})
  const resolve = (onWithdraw = async () => {}, reviewCurrent = () => true) =>
    resolvePromptPermission(
      { sessionId: 'session', toolCall, options: [] },
      {
        snapshots,
        reviewedOperations,
        lease: () => undefined,
        review: undefined,
        signal: undefined,
        agent: () => undefined,
        verifiedCwd: () => undefined,
        isCurrent: () => true,
        rememberFeedback() {},
        onPermissionCheck: undefined,
        handler: async () => ({
          outcome: { outcome: 'selected', optionId: 'allow' },
          withdraw: onWithdraw,
          reviewCurrent,
        }),
      },
    )
  if (mode === 'review-throw') {
    await expect(
      resolve(withdraw, () => {
        throw new Error('review retired')
      }),
    ).rejects.toThrow('review retired')
    expect(withdraw).toHaveBeenCalledOnce()
    expect(reviewedOperations.has(toolCall)).toBe(false)
    return
  }
  const first = await resolve()
  const second = await resolve(withdraw)
  expect((await deliverPermissionResponse(first, () => true)).outcome.outcome).toBe('cancelled')
  expect(reviewedOperations.has(toolCall)).toBe(true)
  if (mode === 'throw') {
    expect(() =>
      deliverPermissionResponse(second, () => {
        throw new Error('retired')
      }),
    ).toThrow('retired')
  } else {
    const result = await deliverPermissionResponse(second, () => mode === 'success')
    expect(result.outcome.outcome).toBe(mode === 'success' ? 'selected' : 'cancelled')
  }
  expect(reviewedOperations.has(toolCall)).toBe(false)
  expect((await deliverPermissionResponse(second, () => true)).outcome.outcome).toBe('cancelled')
  expect(withdraw).toHaveBeenCalledTimes(mode === 'success' ? 0 : 1)
})

it('delivers only ordinary ACP fields including metadata to the SDK', async () => {
  const response = {
    outcome: { outcome: 'selected' as const, optionId: 'allow' },
    _meta: { source: 'fixture' },
    local: 'private',
    [Symbol('private')]: true,
  }
  const delivered = await deliverPermissionResponse(response, () => true)
  expect(Reflect.ownKeys(delivered)).toEqual(['outcome', '_meta'])
  expect(Object.getPrototypeOf(delivered)).toBe(Object.prototype)
  expect(delivered).toEqual({ outcome: response.outcome, _meta: response._meta })
})

it('withdraws a selection revoked after prompt validation before the SDK delivers it', async () => {
  let current = true
  const withdraw = vi.fn(async () => {})
  const runtime = createRuntime(
    async () => {
      return {
        outcome: { outcome: 'selected', optionId: 'allow' },
        reviewCurrent() {
          queueMicrotask(() => {
            current = false
          })
          return current
        },
        withdraw,
      }
    },
    { request: {} },
  )
  expect(await permissionRace([]).reply(runtime)).toEqual({ outcome: 'cancelled' })
  expect(withdraw).toHaveBeenCalledOnce()
})

async function permissionBridge(profile?: 'devin') {
  const agent = { id: 'permission-snapshot-session', inbox: { nextStep: [], nextTurn: [] }, inject: vi.fn() }
  const definitions = new Map(
    ['present', 'todo_write', 'enter_worktree'].map((name) => [
      name,
      {
        name,
        description: name,
        parameters: { type: 'object', properties: {} },
      },
    ]),
  )
  const hidden = new Set<string>()
  const tools = {
    get: (name: string) => (hidden.has(name) ? undefined : definitions.get(name)),
    execute: fakeToolBatch(async () => ({ content: [{ type: 'text', text: 'done' }] })),
  }
  const services: Record<string, unknown> = { tools, agents: { get: () => agent } }
  const listeners = new Map<string, (...args: any[]) => void>()
  const owner = new Context()
  owner.provide('tools', tools as never)
  bridgeCleanups.push(() => owner.fiber.dispose())
  const ctx = {
    get: (name: string) => services[name],
    tools,
    inject: owner.inject.bind(owner),
    on: (name: string, listener: (...args: any[]) => void) => {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
  } as unknown as Context
  const lease = (await createDshToolBridge(ctx, agent.id, { mcpCapabilities: { http: true } }, profile, [
    ...definitions.values(),
  ]))!
  bridgeCleanups.push(() => lease.close())
  return {
    lease,
    withdraw(name: string, notify = true) {
      hidden.add(name)
      if (notify) listeners.get('tools/change')!()
    },
  }
}

describe('AcpSessionRuntime prompt-scoped permission snapshots', () => {
  it('keeps standard permissions and in-turn replies when an ordinary peer adds question and task metadata', async () => {
    const handler = vi.fn<NonNullable<AcpSessionRuntimeOptions['onPermissionRequest']>>(async () => ({
      outcome: { outcome: 'selected', optionId: 'allow' },
    }))
    const runtime = createRuntime(handler, 'generic-metadata')
    const replies: string[] = []
    const response = await runtime.prompt(PROMPT, ({ update }) => {
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
        replies.push(update.content.text)
    })

    expect(response.stopReason).toBe('end_turn')
    expect(handler).toHaveBeenCalledOnce()
    expect(handler.mock.calls[0]![0].toolCall._meta).toMatchObject({
      toolName: 'ask_user_question',
      interactionKind: 'question',
    })
    expect(replies.map((text) => JSON.parse(text))).toEqual([{ outcome: { outcome: 'selected', optionId: 'allow' } }])
  })

  it('reports a peer-cancelled first turn only after its exact AI rejection, and drops the prompt feedback', async () => {
    const explanation = 'Leave the document unchanged.'
    const terminal = vi.fn()
    let count = 0
    const runtime = createRuntime(
      async (request, _signal, feedback, context) => {
        count++
        const ids = {
          requestId: 'permission-1',
          toolCallId: request.toolCall.toolCallId,
          agentSessionId: request.sessionId,
        }
        context?.onRecorded?.({
          ...ids,
          phase: 'ai-review-result',
          attemptId: 'attempt',
          model: 'fixture',
          policyVersion: 'test',
          operationHash: 'hash',
          durationMs: 50,
          status: 'not_high',
          taskScope: 'conflicts',
          reason: explanation,
        })
        context?.onRecorded?.({
          ...ids,
          phase: 'decided',
          decisionVia: 'devin-ai',
          optionId: 'deny',
          outcome: 'selected',
          selectedOptionKind: 'reject_once',
        })
        feedback?.({
          selectedOptionId: 'deny',
          text: explanation,
          isCurrentOwner: () => true,
        })
        return { outcome: { outcome: 'selected', optionId: count === 1 ? 'deny' : 'allow' } }
      },
      'raw-input',
      'in_progress',
      undefined,
      undefined,
      5000,
      'cancel-on-deny',
    )
    const send = () =>
      runtime.prompt(PROMPT, () => {}, undefined, undefined, undefined, undefined, {
        onReviewReply: terminal,
        reviewInput: () => ({ task: () => 'Inspect only.' }),
      })
    expect(await send()).toMatchObject({ stopReason: 'cancelled' })
    expect(terminal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reply: 'reject_once', reason: explanation }),
    )
    expect(await send()).toMatchObject({ stopReason: 'end_turn' })
    expect(terminal).toHaveBeenCalledTimes(1)
  })

  it.each([
    'selected',
    'model-withdrawn',
    'scope-withdrawn',
    'late-update',
    'owner-changed',
    'closed',
    'stopped',
  ] as const)(
    'sends the AI alternative in the next independent prompt only for the delivered refusal (%s)',
    async (delivery) => {
      let owner = {}
      const controller = new AbortController()
      const input = { task: () => 'Inspect only.' }
      const alternative = 'Read the file and report the proposed correction.'
      const results: string[] = []
      const wireCalls: string[] = []
      const visible = vi.fn(() => {
        throw new Error('presentation is unavailable')
      })
      const runtime = createRuntime(
        async (request, signal, feedback, context) => {
          wireCalls.push(request.toolCall.toolCallId)
          if (!context || !feedback || request.toolCall.toolCallId !== 'shared-call')
            return { outcome: { outcome: 'cancelled' } }
          let available = true
          const response = await createAcpNativePermissionHandler({
            getAgent: () => owner,
            requestCurrent: context.current,
            onPolicyDenial: feedback,
            permissionProfile: 'devin',
            audit: {
              append: async ({ data }) => {
                results.push(data.phase)
                context.onRecorded?.(data)
              },
            },
            riskReviewer: {
              actor: 'devin',
              agent: 'devin',
              actorProfileId: 'actor',
              reviewProfileId: 'review',
              model: 'model',
              policyVersion: 'test',
              highRiskAction: 'deny',
              modelAvailable: () => available,
              review: async () => ({
                risk: 'not_high',
                authorization: 'conflicts',
                reason: 'The task is read-only.',
                alternative,
              }),
            },
          })(request, signal)
          if (delivery === 'scope-withdrawn') return discardPermissionResponse(response)
          if (delivery === 'model-withdrawn') available = false
          if (delivery === 'stopped') controller.abort()
          return response
        },
        'raw-input',
        'in_progress',
        undefined,
        undefined,
        5000,
        'capture-prompts',
      )
      if (delivery === 'late-update') completeBeforeDelivery(runtime)
      await runtime.prompt(PROMPT, () => {}, controller.signal, undefined, undefined, undefined, {
        reviewInput: () => input,
        onReviewReply: visible,
      })
      const delivered = delivery === 'selected' || delivery === 'owner-changed' || delivery === 'closed'
      if (delivered) {
        expect(visible).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ reason: 'The task is read-only.', alternative, toolCallId: 'shared-call' }),
        )
      } else expect(visible).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reply: 'withdrawn' }))
      if (delivery === 'closed') await runtime.close()
      if (delivery === 'owner-changed') owner = {}
      // The Agent's retry in the selected case receives no extra user message.
      await runtime.prompt(PROMPT, () => {})
      await runtime.prompt(PROMPT, () => {})
      const prompts = fs
        .readFileSync(path.join(roots.at(-1)!, 'prompts.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as acp.ContentBlock[])
      expect(prompts).toEqual([
        PROMPT,
        delivery === 'selected' ? [{ type: 'text', text: expect.stringContaining(alternative) }, ...PROMPT] : PROMPT,
        PROMPT,
      ])
      expect(results.includes('decision-withdrawn')).toBe(!delivered)
      expect(wireCalls.includes('retried-call')).toBe(delivered)
    },
  )
  it.each([
    'same',
    'reject-before-dispatch',
    'abort-before-dispatch',
    'replace-at-dispatch',
    'replace',
    'reconnect',
    'stop',
  ] as const)(
    'delivers a policy reason only on the next admitted prompt for the same owner (%s)',
    async (lifecycle) => {
      const controller = new AbortController()
      let owner = {}
      const reasons = ['Use the shared cache directory.', 'The retried operation still needs approval.']
      const policy = vi
        .fn()
        .mockResolvedValueOnce({ decision: 'deny-once', reason: reasons[0] })
        .mockResolvedValueOnce({ decision: 'deny-once', reason: reasons[1] })
        .mockResolvedValue('cancelled')
      const runtime = createRuntime(
        async (params, signal, onPolicyDenial) => {
          const answer = await createAcpNativePermissionHandler({
            getAgent: () => owner,
            approval: { evaluateBinary: policy, request: vi.fn() },
            ...(onPolicyDenial === undefined ? {} : { onPolicyDenial }),
          })(params, signal)
          if (lifecycle === 'stop' && policy.mock.calls.length === 2) controller.abort()
          return answer
        },
        'raw-input',
        'in_progress',
        undefined,
        undefined,
        5000,
        'capture-prompts',
      )
      const readPrompts = () =>
        fs
          .readFileSync(path.join(roots.at(-1)!, 'prompts.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as acp.ContentBlock[])
      await runtime.prompt(PROMPT, () => {}, controller.signal)
      expect(readPrompts()).toEqual([PROMPT])
      if (lifecycle === 'replace') owner = {}
      if (lifecycle === 'reconnect') await runtime.close()
      if (lifecycle === 'reject-before-dispatch') {
        const rejection = new Error('The selected model changed before dispatch.')
        await expect(
          runtime.prompt(PROMPT, () => {}, undefined, undefined, undefined, undefined, {
            beforeDispatch: () => {
              throw rejection
            },
          }),
        ).rejects.toBe(rejection)
        expect(readPrompts()).toEqual([PROMPT])
      }
      if (lifecycle === 'abort-before-dispatch') {
        await expect(
          runtime.prompt(PROMPT, () => {}, controller.signal, undefined, undefined, undefined, {
            beforeDispatch: () => controller.abort(),
          }),
        ).rejects.toMatchObject({ code: 'ACP_PROMPT_NOT_DISPATCHED', cancelled: true })
        expect(readPrompts()).toEqual([PROMPT])
      }
      await runtime.prompt(PROMPT, () => {}, undefined, undefined, undefined, undefined, {
        beforeDispatch: () => {
          if (lifecycle === 'replace-at-dispatch') owner = {}
        },
      })
      await runtime.prompt(PROMPT, () => {})
      const prompts = readPrompts()
      expect(prompts).toHaveLength(3)
      expect(prompts[1]).toEqual(
        lifecycle === 'same' || lifecycle === 'reject-before-dispatch'
          ? [...reasons.map((reason) => ({ type: 'text', text: expect.stringContaining(reason) })), ...PROMPT]
          : PROMPT,
      )
      expect(prompts[2]).toEqual(PROMPT)
      expect(policy.mock.calls.slice(0, 2).map(([request]) => request.params.toolCall.toolCallId)).toEqual([
        'shared-call',
        'retried-call',
      ])
      expect(policy).toHaveBeenCalledTimes(4)
    },
  )
  it.each(['before-answer', 'after-answer', 'unrelated-tool', 'before-answer-without-event'] as const)(
    'keeps a displayed Ask bound to its exact tool when withdrawn %s',
    async (timing) => {
      const bridge = await permissionBridge()
      const shown = Promise.withResolvers<AbortSignal | undefined>()
      const answer = Promise.withResolvers<acp.RequestPermissionResponse>()
      const runtime = createRuntime(
        (_request, signal, _feedback, review, verifiedToolName) => {
          expect(review).toBeUndefined()
          expect(verifiedToolName).toBe('present')
          shown.resolve(signal)
          return answer.promise
        },
        'bridge-tool',
        'in_progress',
        bridge.lease,
        undefined,
        5000,
        true,
      )
      const received: string[] = []
      const prompting = runtime.prompt(PROMPT, ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
          received.push(update.content.text)
      })
      const signal = await shown.promise
      const allow: acp.RequestPermissionResponse = { outcome: { outcome: 'selected', optionId: 'allow' } }
      if (timing === 'after-answer') answer.resolve(allow)
      bridge.withdraw(timing === 'unrelated-tool' ? 'todo_write' : 'present', timing !== 'before-answer-without-event')
      expect(bridge.lease.signal.aborted).toBe(false)
      expect(signal?.aborted).toBe(timing === 'before-answer' || timing === 'after-answer')
      answer.resolve(allow)
      await prompting
      expect(JSON.parse(received.join(''))).toEqual(
        timing === 'unrelated-tool' ? allow : { outcome: { outcome: 'cancelled' } },
      )
    },
  )

  it('revalidates the target after asynchronous audit even without a directory event', async () => {
    const bridge = await permissionBridge()
    const audited = Promise.withResolvers<void>()
    const completed = Promise.withResolvers<void>()
    const shown = vi.fn(async (): Promise<acp.RequestPermissionResponse> => ({
      outcome: { outcome: 'selected', optionId: 'allow' },
    }))
    const runtime = createRuntime(
      shown,
      'bridge-tool',
      'in_progress',
      bridge.lease,
      async (check) => {
        expect(check.reason).toBe('approval-required')
        audited.resolve()
        await completed.promise
      },
      5000,
      true,
    )
    const received: string[] = []
    const prompting = runtime.prompt(PROMPT, ({ update }) => {
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
        received.push(update.content.text)
    })
    await audited.promise
    bridge.withdraw('present', false)
    completed.resolve()
    await prompting
    expect(shown).not.toHaveBeenCalled()
    expect(JSON.parse(received.join(''))).toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('keeps the stream claimed past the local drain grace and admits a new prompt only after settlement', async () => {
    let pending = true
    let releaseDrain!: () => void
    const drain = new Promise<void>((resolve) => (releaseDrain = resolve))
    let beginPromptCount = 0
    const lease: AcpMcpLease = {
      signal: new AbortController().signal,
      servers: [],
      beginPrompt() {
        beginPromptCount++
      },
      endPrompt() {},
      drainPrompt: () => drain,
      hasPendingCalls: () => pending,
      waitForCallsSettled: () => drain,
      async close() {},
    }
    const runtime = createRuntime(
      async () => ({ outcome: { outcome: 'cancelled' } }),
      'raw-input',
      'in_progress',
      lease,
      undefined,
      15,
    )

    const firstPrompt = runtime.prompt(PROMPT, () => undefined)
    await vi.waitFor(() => expect(runtime.hostSettlementPending).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(runtime.isBusy).toBe(true)
    await expect(runtime.prompt(PROMPT, () => undefined)).rejects.toThrow('ACP_PROMPT_ALREADY_ACTIVE')
    expect(beginPromptCount).toBe(1)

    pending = false
    releaseDrain()
    await expect(firstPrompt).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(runtime.hostSettlementPending).toBe(false)
    await expect(runtime.prompt(PROMPT, () => undefined)).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(beginPromptCount).toBe(2)
  })

  it('passes host report evidence only into each active lease prompt and ends that lease prompt', async () => {
    const received: Array<(() => void) | undefined> = []
    let active: (() => void) | undefined
    const lease: AcpMcpLease = {
      signal: new AbortController().signal,
      servers: [],
      beginPrompt(_signal, onTeamReport) {
        active = onTeamReport
        received.push(onTeamReport)
      },
      endPrompt() {
        active = undefined
      },
      async close() {},
    }
    const runtime = createRuntime(
      async () => ({ outcome: { outcome: 'cancelled' } }),
      'raw-input',
      'in_progress',
      lease,
    )
    const first = vi.fn(),
      second = vi.fn()
    await runtime.prompt(PROMPT, () => undefined, undefined, first)
    expect(received[0]).toBe(first)
    expect(active).toBeUndefined()
    await runtime.prompt(PROMPT, () => undefined, undefined, second)
    expect(received[1]).toBe(second)
    expect(active).toBeUndefined()
  })
  it('passes independent terminal-tool evidence through each active lease prompt', async () => {
    const received: Array<(() => void) | undefined> = []
    const lease: AcpMcpLease = {
      signal: new AbortController().signal,
      servers: [],
      beginPrompt(_signal, _onTeamReport, _ordinal, onTurnConcluded) {
        received.push(onTurnConcluded)
      },
      endPrompt() {},
      async close() {},
    }
    const runtime = createRuntime(
      async () => ({ outcome: { outcome: 'cancelled' } }),
      'raw-input',
      'in_progress',
      lease,
    )
    const first = vi.fn()
    const second = vi.fn()
    await runtime.prompt(PROMPT, () => undefined, undefined, undefined, first)
    await runtime.prompt(PROMPT, () => undefined, undefined, undefined, second)
    expect(received).toEqual([first, second])
  })
  it('audits a bridge rejection without opening a native user approval', async () => {
    let nativeRequests = 0
    const records: unknown[] = []
    const response: acp.RequestPermissionResponse = { outcome: { outcome: 'cancelled' } }
    const lease: AcpMcpLease = {
      signal: new AbortController().signal,
      servers: [],
      beginPrompt() {},
      endPrompt() {},
      async close() {},
      inspectPermission: () => ({ reason: 'invalid-tool-name', identitySource: 'devin-meta', response }),
    }
    const runtime = createRuntime(
      async () => {
        nativeRequests++
        return response
      },
      'raw-input',
      'in_progress',
      lease,
      async (check, request) => {
        records.push(createPermissionCheckAudit(check, request.sessionId, request.toolCall.toolCallId))
      },
    )
    await runtime.prompt(PROMPT, () => undefined)
    expect(nativeRequests).toBe(0)
    expect(records[0]).toMatchObject({ phase: 'bridge', reason: 'invalid-tool-name', identitySource: 'devin-meta' })
  })
  it.each(['inactive-prompt', 'inactive-connection'] as const)(
    'cancels a bridge request with %s before asking for approval',
    async (reason) => {
      const shown = vi.fn(async (): Promise<acp.RequestPermissionResponse> => ({
        outcome: { outcome: 'selected', optionId: 'allow' },
      }))
      const audit = vi.fn()
      const runtime = createRuntime(
        shown,
        'bridge-tool',
        'in_progress',
        {
          signal: new AbortController().signal,
          servers: [{ name: 'dsh', command: 'unused', args: [], env: [] }],
          beginPrompt() {},
          endPrompt() {},
          async close() {},
          inspectPermission: () => ({ reason }),
        },
        audit,
        5000,
        true,
      )
      const replies: string[] = []
      await runtime.prompt(PROMPT, ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
          replies.push(update.content.text)
      })
      expect(audit).toHaveBeenCalledWith({ reason }, expect.anything())
      expect(shown).not.toHaveBeenCalled()
      expect(JSON.parse(replies.join(''))).toEqual({ outcome: { outcome: 'cancelled' } })
    },
  )

  it('omits the wire response from the bridge audit and fails closed if auditing fails', async () => {
    for (const auditFails of [false, true]) {
      const records: unknown[] = []
      let nativeRequests = 0
      const response: acp.RequestPermissionResponse = {
        outcome: { outcome: 'selected', optionId: 'CAPABILITY_SECRET' },
      }
      const lease: AcpMcpLease = {
        signal: new AbortController().signal,
        servers: [],
        beginPrompt() {},
        endPrompt() {},
        async close() {},
        inspectPermission: () => ({ reason: 'invalid-tool-name', toolName: 'send_message', response }),
      }
      const runtime = createRuntime(
        async () => {
          nativeRequests++
          return response
        },
        'raw-input',
        'in_progress',
        lease,
        async (check, request) => {
          if (auditFails) throw new Error('audit unavailable')
          records.push(createPermissionCheckAudit(check, request.sessionId, request.toolCall.toolCallId))
        },
      )
      await runtime.prompt(PROMPT, () => undefined)
      expect(nativeRequests).toBe(0)
      expect(records).toHaveLength(auditFails ? 0 : 1)
      expect(JSON.stringify(records)).not.toContain('CAPABILITY_SECRET')
      if (!auditFails)
        expect(records[0]).toMatchObject({
          phase: 'bridge',
          reason: 'invalid-tool-name',
          toolName: 'send_message',
          toolCallId: 'shared-call',
        })
    }
  })

  it('never treats a response attached to an identified live tool as authorization', async () => {
    const response: acp.RequestPermissionResponse = { outcome: { outcome: 'selected', optionId: 'user-once' } }
    let nativeRequests = 0
    const records: unknown[] = []
    const lease: AcpMcpLease = {
      signal: new AbortController().signal,
      servers: [],
      beginPrompt() {},
      endPrompt() {},
      async close() {},
      inspectPermission: () => ({
        reason: 'approval-required',
        response: { outcome: { outcome: 'selected', optionId: 'auto' } },
      }),
    }
    const runtime = createRuntime(
      async () => {
        nativeRequests++
        return response
      },
      'raw-input',
      'in_progress',
      lease,
      async (check, request) => {
        records.push(createPermissionCheckAudit(check, request.sessionId, request.toolCall.toolCallId))
      },
    )
    await runtime.prompt(PROMPT, () => undefined)
    expect(nativeRequests).toBe(1)
    expect(records[0]).toMatchObject({ phase: 'bridge', reason: 'approval-required' })
  })

  it.each([
    ['identity-unmatched', false, 'inspection'],
    ['approval-required', false, 'inspection'],
    ['identity-unmatched', false, 'audit'],
    ['identity-unmatched', true, 'audit'],
  ] as const)(
    'fences a closed MCP lease for %s permission (matching title: %s, closed during %s)',
    async (reason, titleMatchesCurrentTool, phase) => {
      const leaseAbort = new AbortController()
      const shown = vi.fn(async () => ({ outcome: { outcome: 'selected' as const, optionId: 'allow' } }))
      const lease: AcpMcpLease = {
        signal: leaseAbort.signal,
        servers: [],
        beginPrompt() {},
        endPrompt() {},
        async close() {},
        inspectPermission: () => {
          if (phase === 'inspection') leaseAbort.abort()
          return { reason, titleMatchesCurrentTool }
        },
      }
      const received: string[] = []
      const runtime = createRuntime(
        shown,
        'raw-input',
        'in_progress',
        lease,
        async () => {
          if (phase === 'audit') leaseAbort.abort()
        },
        5_000,
        true,
      )
      await runtime.prompt(PROMPT, ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
          received.push(update.content.text)
      })
      const independent = reason === 'identity-unmatched' && !titleMatchesCurrentTool
      expect(shown).toHaveBeenCalledTimes(independent ? 1 : 0)
      expect(JSON.parse(received.join(''))).toEqual({
        outcome: independent ? { outcome: 'selected', optionId: 'allow' } : { outcome: 'cancelled' },
      })
    },
  )

  it.each([
    ['identity-unmatched', 'before-answer', false],
    ['identity-unmatched', 'after-answer', false],
    ['approval-required', 'before-answer', false],
    ['approval-required', 'after-answer', false],
    ['identity-unmatched', 'before-answer', true],
    ['identity-unmatched', 'after-answer', true],
  ] as const)(
    'keeps the %s approval lifetime correctly scoped when its MCP lease closes %s (matching title: %s)',
    async (reason, timing, titleMatchesCurrentTool) => {
      const leaseAbort = new AbortController()
      const pending = Promise.withResolvers<acp.RequestPermissionResponse>()
      const shown = Promise.withResolvers<AbortSignal | undefined>()
      const lease: AcpMcpLease = {
        signal: leaseAbort.signal,
        servers: [],
        beginPrompt() {},
        endPrompt() {},
        async close() {},
        inspectPermission: () => ({ reason, titleMatchesCurrentTool }),
      }
      const received: string[] = []
      const runtime = createRuntime(
        (_request, signal) => {
          shown.resolve(signal)
          return pending.promise
        },
        'raw-input',
        'in_progress',
        lease,
        undefined,
        5_000,
        true,
      )
      const prompt = runtime.prompt(PROMPT, ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
          received.push(update.content.text)
      })
      const approvalSignal = await shown.promise
      if (timing === 'after-answer') pending.resolve({ outcome: { outcome: 'selected', optionId: 'allow' } })
      leaseAbort.abort()
      const independent = reason === 'identity-unmatched' && !titleMatchesCurrentTool
      expect.soft(approvalSignal?.aborted).toBe(!independent)
      // A late answer must not revive a revoked bridge operation. The same
      // closure is irrelevant to an independently owned native Agent tool.
      pending.resolve({ outcome: { outcome: 'selected', optionId: 'allow' } })
      await prompt
      expect(JSON.parse(received.join(''))).toEqual({
        outcome: independent ? { outcome: 'selected', optionId: 'allow' } : { outcome: 'cancelled' },
      })
    },
  )

  it('still cancels native approval on prompt cancellation after an unrelated MCP lease has closed', async () => {
    const leaseAbort = new AbortController()
    const promptAbort = new AbortController()
    const shown = Promise.withResolvers<AbortSignal | undefined>()
    const pending = Promise.withResolvers<acp.RequestPermissionResponse>()
    const lease: AcpMcpLease = {
      signal: leaseAbort.signal,
      servers: [],
      beginPrompt() {},
      endPrompt() {},
      async close() {},
      inspectPermission: () => ({ reason: 'identity-unmatched' }),
    }
    const received: string[] = []
    const runtime = createRuntime(
      (_request, signal) => {
        shown.resolve(signal)
        return pending.promise
      },
      'raw-input',
      'in_progress',
      lease,
      undefined,
      5_000,
      true,
    )
    const prompt = runtime.prompt(
      PROMPT,
      ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
          received.push(update.content.text)
      },
      promptAbort.signal,
    )
    const approvalSignal = await shown.promise
    leaseAbort.abort()
    promptAbort.abort()
    pending.resolve({ outcome: { outcome: 'selected', optionId: 'allow' } })
    await prompt
    expect(approvalSignal?.aborted).toBe(true)
    expect(JSON.parse(received.join(''))).toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('keeps native approval on the checked snapshot without invoking activity presentation', async () => {
    const present = vi.fn()
    const checked: acp.ToolCallUpdate[] = [],
      shown: acp.ToolCallUpdate[] = []
    let reviewContext: import('../../../src/runtime/session/session-runtime.ts').AcpPermissionReviewContext | undefined
    const input = { task: () => 'Read status' }
    const runtime = createRuntime(
      async (request, _signal, _deny, context) => {
        shown.push(request.toolCall)
        reviewContext = context
        expect(context?.current()).toBe(true)
        return { outcome: { outcome: 'selected', optionId: 'allow' } }
      },
      'raw-input',
      'in_progress',
      {
        signal: new AbortController().signal,
        servers: [],
        beginPrompt() {},
        endPrompt() {},
        inspectPermission(request) {
          checked.push(request.toolCall)
          return { reason: 'identity-unmatched' }
        },
        presentTool(call) {
          present(call)
          return { ...call, title: 'bash', name: 'bash', kind: 'execute' }
        },
        async close() {},
      },
    )
    await runtime.prompt(PROMPT, () => undefined, undefined, undefined, undefined, undefined, {
      reviewInput: () => input,
    })
    expect(reviewContext?.task()).toBe('Read status')
    expect(reviewContext?.toolCall).toEqual(checked[0])
    expect(reviewContext?.current()).toBe(false)
    expect(checked[0]).toMatchObject({
      name: 'terminal',
      title: 'Run visible command',
      rawInput: { command: 'printf SNAPSHOT_OK' },
    })
    expect(present.mock.calls.map(([call]) => call.sessionUpdate)).toEqual(['tool_call', 'tool_call_update'])
    expect(shown[0]).toEqual(checked[0])
  })
  it('delivers the original human choice after the parent task evidence changes on an otherwise live request', async () => {
    let parentCurrent = true
    const task = () => 'Inspect the child task'
    const input = { task, capture: () => ({ task, current: () => parentCurrent }) }
    const received: string[] = []
    const phases: string[] = []
    const owner = {}
    const runtime = createRuntime(
      async (request, signal, _feedback, context) =>
        createAcpNativePermissionHandler({
          humanReviewOnly: true,
          getAgent: () => (context?.current() ? owner : undefined),
          audit: {
            append: async (row) => {
              phases.push(row.data.phase)
            },
          },
          permissionQuestions: {
            ask: async ({ questions }) => {
              parentCurrent = false
              return { answers: [{ id: questions[0]!.id, selected: ['Allow'] }] }
            },
          },
        })(request, signal),
      'raw-input',
      'in_progress',
      undefined,
      undefined,
      5_000,
      true,
    )
    await runtime.prompt(
      PROMPT,
      ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
          received.push(update.content.text)
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { reviewInput: () => input },
    )
    expect(JSON.parse(received.join(''))).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(phases).toEqual(['asked', 'decided'])
  })

  const original = { rawInput: { command: 'printf REQUESTED' } }
  const changed = { rawInput: { command: 'printf CHANGED' } }
  const progress = { status: 'in_progress', rawOutput: { phase: 'waiting' } } as const
  it.each([
    ['human', 'changed', [changed]],
    ['human', 'restored', [changed, original]],
    ['human', 'completed', [{ status: 'completed' }]],
    ['human', 'progress', [progress]],
    ['policy', 'changed', [changed]],
    ['policy', 'progress', [progress]],
    ['audit', 'failed', [{ status: 'failed' }]],
  ] as const)('revalidates the %s answer without an AI review context (%s)', async (via, scenario, changes) => {
    const { advance, reply } = permissionRace(changes)
    const owner = {}
    const phases: string[] = []
    const active = vi.fn()
    const handler = createAcpNativePermissionHandler({
      getAgent: () => owner,
      approval: {
        ...(via === 'policy' && {
          evaluateBinary: async () => {
            await advance()
            return 'allow-once' as const
          },
        }),
        request: async ({ signal }) => {
          if (via === 'human') {
            await advance()
            active(!signal?.aborted)
          }
          return 'allowed-once'
        },
      },
      audit: {
        append: async ({ data }) => {
          phases.push(data.phase)
          if (via === 'audit' && data.phase === 'decided') await advance()
        },
      },
    })
    const runtime = createRuntime(handler, { request: original, changes })
    expect(await reply(runtime)).toEqual(
      scenario === 'progress' ? { outcome: 'selected', optionId: 'allow' } : { outcome: 'cancelled' },
    )
    expect(advance).toHaveBeenCalledOnce()
    if (via === 'human') await vi.waitFor(() => expect(active).toHaveBeenCalledWith(scenario === 'progress'))
    if (via === 'audit') await vi.waitFor(() => expect(phases).toContain('decision-withdrawn'))
  })

  it.each(['request', 'snapshot'] as const)('never opens a card for a terminal %s', async (source) => {
    const shown = vi.fn(async () => ({ outcome: { outcome: 'selected' as const, optionId: 'allow' } }))
    const runtime = createRuntime(
      shown,
      { request: { status: source === 'request' ? 'failed' : 'in_progress' } },
      source === 'snapshot' ? 'completed' : 'in_progress',
    )
    expect(await permissionRace([]).reply(runtime)).toEqual({ outcome: 'cancelled' })
    expect(shown).not.toHaveBeenCalled()
  })

  it.each(['other-provider', 'title-only', 'unverified', 'revoked', 'late-update', 'denied'] as const)(
    'requires a verified live worktree tool before bypassing manual approval (%s)',
    async (scenario) => {
      const { lease } = await permissionBridge()
      const notify = vi.fn()
      if (scenario !== 'other-provider')
        lease.worktreeRefusal = () => ({ text: 'No session/fork', isCurrentOwner: () => true, notify })
      const checked: string[] = []
      const shown = vi.fn(async () => ({ outcome: { outcome: 'cancelled' as const } }))
      const name = 'mcp__' + lease.servers[0]!.name + '__enter_worktree'
      const request = scenario === 'title-only' ? { name: 'enter_worktree', title: name } : { name }
      const runtime = createRuntime(shown, { request }, 'in_progress', lease, async (check) => {
        checked.push(check.reason)
        if (scenario === 'revoked') lease.endPrompt()
      })
      if (scenario === 'unverified') vi.spyOn(runtime, 'liveAgentCapabilities', 'get').mockReturnValue(undefined)
      if (scenario === 'late-update') completeBeforeDelivery(runtime)
      const answer = await permissionRace([]).reply(runtime)
      const preflight = scenario === 'revoked' || scenario === 'late-update' || scenario === 'denied'
      expect(checked).toEqual([
        preflight ? 'worktree-unsupported' : scenario === 'title-only' ? 'identity-unmatched' : 'approval-required',
      ])
      expect(shown).toHaveBeenCalledTimes(preflight ? 0 : 1)
      expect(answer).toEqual(
        scenario === 'denied' ? { outcome: 'selected', optionId: 'deny' } : { outcome: 'cancelled' },
      )
      expect(notify).toHaveBeenCalledTimes(scenario === 'denied' ? 1 : 0)
      await runtime.prompt(PROMPT, () => {})
      const prompts = fs
        .readFileSync(path.join(roots.at(-1)!, 'prompts.jsonl'), 'utf8')
        .trim()
        .split('\n')
      expect(prompts[1]!.includes('No session/fork')).toBe(scenario === 'denied')
    },
  )

  it.each([
    ['changed', { rawInput: { input: '*** Begin Patch\n*** End Patch' } }],
    ['completed', { status: 'completed' }],
    ['progress', progress],
  ] as const)(
    'rechecks the patch before rejecting and sending next-turn feedback after a %s update during audit',
    async (scenario, change) => {
      const changes = [change]
      const { advance, reply } = permissionRace(changes)
      const signal = new AbortController().signal
      const shown = vi.fn(async () => ({ outcome: { outcome: 'cancelled' as const } }))
      const checks: string[] = []
      const runtime = createRuntime(
        shown,
        { request: { name: 'mcp__dsh__apply_patch', kind: 'edit', rawInput: { input: '*** Begin Patch\n' } }, changes },
        'in_progress',
        {
          signal,
          servers: [],
          beginPrompt() {},
          endPrompt() {},
          async close() {},
          inspectPermission: () => ({ reason: 'approval-required', verifiedToolName: 'apply_patch' }),
          permissionSignal: () => signal,
          validatePermissionDecision: () => true,
          inspectPatch: () => ({ denial: { text: 'Invalid patch at line 1', isCurrentOwner: () => true } }),
        },
        async (check) => {
          checks.push(check.reason)
          await advance()
        },
      )
      const current = scenario === 'progress'
      const outcome = await reply(runtime)
      expect(checks).toEqual(['invalid-patch'])
      expect(shown).not.toHaveBeenCalled()
      await runtime.prompt(PROMPT, () => {})
      const prompts = fs
        .readFileSync(path.join(roots.at(-1)!, 'prompts.jsonl'), 'utf8')
        .trim()
        .split('\n')
      expect(prompts).toHaveLength(2)
      expect({ outcome, queued: prompts[1]!.includes('Invalid patch at line 1') }).toEqual({
        outcome: current ? { outcome: 'selected', optionId: 'deny' } : { outcome: 'cancelled' },
        queued: current,
      })
    },
  )

  it.each([
    ['a title change', [{ title: 'Different operation' }]],
    ['a change back to the original input', [{ rawInput: { command: 'printf SNAPSHOT_OK' } }, original]],
  ] as const)('invalidates a pending AI decision after %s', async (_name, changes) => {
    const { advance, reply } = permissionRace(changes)
    const input = { task: () => 'Check the current files' }
    const observed = vi.fn()
    const runtime = createRuntime(
      async (_request, _signal, _deny, review) => {
        observed(review?.current(), review?.toolCall.rawInput)
        await advance()
        observed(review?.current())
        return { outcome: { outcome: 'cancelled' } }
      },
      { request: original, changes },
    )
    await reply(runtime, { reviewInput: () => input })
    await vi.waitFor(() => expect(observed.mock.calls).toEqual([[true, original.rawInput], [false]]))
  })

  it('binds origin verification to the actual connection and checks again after reconnecting', async () => {
    const check = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(Error('Unknown extensions'))
    const origins: (string | undefined)[] = []
    const runtime = createRuntime(
      async (_request, _signal, _denial, context) => {
        origins.push(context?.verifiedActorCwd)
        return { outcome: { outcome: 'cancelled' } }
      },
      'raw-input',
      'in_progress',
      undefined,
      undefined,
      5000,
      false,
      check,
    )
    const input = { task: () => 'Read file' }
    const prompt = () =>
      runtime.prompt(PROMPT, () => undefined, undefined, undefined, undefined, undefined, { reviewInput: () => input })
    expect(runtime.approvalReviewConnection).toBeUndefined()
    await prompt()
    expect(runtime.approvalReviewConnection?.originVerified).toBe(true)
    await prompt()
    expect(check).toHaveBeenCalledTimes(1)
    await runtime.close()
    expect(runtime.approvalReviewConnection).toBeUndefined()
    await prompt()
    expect(runtime.approvalReviewConnection?.originVerified).toBe(false)
    expect(check).toHaveBeenCalledTimes(2)
    expect(origins).toEqual([expect.any(String), origins[0], undefined])
  })

  it('preserves a child OpenCode tool approval as a human decision on its root connection', async () => {
    const input = { task: () => 'Read the parent task' }
    const runtime = createRuntime(async (_params, _signal, _denial, review) => {
      expect(review?.humanOnly).toBe(true)
      expect(review?.current()).toBe(true)
      return { outcome: { outcome: 'cancelled' } }
    }, 'opencode-child')
    await runtime.prompt(PROMPT, () => undefined, undefined, undefined, undefined, undefined, {
      reviewInput: () => input,
    })
  })

  it('a new admitted input in the same ACP prompt cannot inherit a pending approval', async () => {
    let input = { task: () => 'Change the file' }
    const runtime = createRuntime(async (_request, _signal, _deny, review) => {
      expect(review?.current()).toBe(true)
      input = { task: () => 'Only describe the change' }
      expect(review?.task()).toBe('Change the file')
      expect(review?.current()).toBe(false)
      return { outcome: { outcome: 'cancelled' } }
    })
    await runtime.prompt(PROMPT, () => undefined, undefined, undefined, undefined, undefined, {
      reviewInput: () => input,
    })
  })

  it.each([
    ['devin-mcp-bare-name', 'live'],
    ['devin-mcp-bare-name', 'absent'],
    ['devin-mcp-uncorrelated', 'live'],
    ['devin-mcp-verified', 'absent'],
    ['devin-mcp-verified', 'without-inspection'],
    ['devin-mcp-verified', 'live'],
  ] as const)(
    'requires current bridge evidence before AI review on the same Devin release (%s, %s)',
    async (mode, bridgeState) => {
      const lease = bridgeState === 'absent' ? undefined : (await permissionBridge('devin')).lease
      if (lease && bridgeState === 'without-inspection') delete lease.inspectPermission
      const handler = vi.fn<NonNullable<AcpSessionRuntimeOptions['onPermissionRequest']>>(async () => ({
        outcome: { outcome: 'cancelled' },
      }))
      const runtime = createRuntime(handler, mode, 'in_progress', lease)
      const input = { task: () => 'Review this document' }
      await runtime.prompt(PROMPT, () => undefined, undefined, undefined, undefined, undefined, {
        reviewInput: () => input,
      })
      expect(handler).toHaveBeenCalledOnce()
      const [, , , review, verifiedToolName] = handler.mock.calls[0]!
      expect(review?.agent).toMatchObject({ name: 'affogato', title: 'Devin Agent', version: '3000.16.16' })
      const verified = mode === 'devin-mcp-verified' && bridgeState === 'live'
      expect(review?.humanOnly).toBe(!verified)
      expect(verifiedToolName).toBe(verified ? 'present' : undefined)
      if (mode === 'devin-mcp-bare-name')
        expect(review?.toolCall).toMatchObject({
          toolCallId: 'shared-call',
          name: 'present',
          title: 'Calling present from dsh',
          kind: 'execute',
          rawInput: { command: 'printf SNAPSHOT_OK' },
        })
    },
  )
  it('enriches an id-only permission from sparse current-prompt updates without leaking into the next prompt', async () => {
    const requests: acp.RequestPermissionRequest[] = []
    const runtime = createRuntime(async (params) => {
      requests.push(structuredClone(params))
      return { outcome: { outcome: 'selected', optionId: 'allow' } }
    })

    await expect(runtime.prompt(PROMPT, () => undefined)).resolves.toMatchObject({ stopReason: 'end_turn' })
    await expect(runtime.prompt(PROMPT, () => undefined)).resolves.toMatchObject({ stopReason: 'end_turn' })

    expect(requests).toHaveLength(2)
    expect(requests[0]?.toolCall).toEqual({
      toolCallId: 'shared-call',
      title: 'Run visible command',
      name: 'terminal',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'printf SNAPSHOT_OK' },
      rawOutput: { phase: 'awaiting-permission' },
      locations: [{ path: '/tmp/snapshot' }],
    })
    expect(requests[1]?.toolCall).toEqual({ toolCallId: 'shared-call' })
  })

  it('does not turn content text into executable permission input', async () => {
    const requests: acp.RequestPermissionRequest[] = []
    const runtime = createRuntime(async (params) => {
      requests.push(structuredClone(params))
      return { outcome: { outcome: 'selected', optionId: 'allow' } }
    }, 'content-json')

    await expect(runtime.prompt(PROMPT, () => undefined)).resolves.toMatchObject({ stopReason: 'end_turn' })

    expect(requests).toHaveLength(1)
    expect(requests[0]?.toolCall.rawInput).toBeUndefined()
  })

  it('treats numeric prefixes as part of an opaque permission id', async () => {
    const requests: acp.RequestPermissionRequest[] = []
    const runtime = createRuntime(async (params) => {
      requests.push(structuredClone(params))
      return { outcome: { outcome: 'selected', optionId: 'allow' } }
    }, 'content-json-prefixed')

    await expect(runtime.prompt(PROMPT, () => undefined)).resolves.toMatchObject({ stopReason: 'end_turn' })

    expect(requests[0]?.toolCall).toMatchObject({
      toolCallId: '0:shared-call',
      kind: 'execute',
    })
    expect(requests[0]?.toolCall.rawInput).toBeUndefined()
    expect(requests[0]?.toolCall.title).toBeUndefined()
  })

  it.each(['in_progress', 'completed'] as const)(
    'does not borrow an unrelated command from a sole %s snapshot',
    async (status) => {
      const requests: acp.RequestPermissionRequest[] = []
      const runtime = createRuntime(
        async (params) => {
          requests.push(structuredClone(params))
          return { outcome: { outcome: 'selected', optionId: 'allow' } }
        },
        'content-json-unrelated',
        status,
      )

      await expect(runtime.prompt(PROMPT, () => undefined)).resolves.toMatchObject({ stopReason: 'end_turn' })

      expect(requests[0]?.toolCall).toEqual({
        toolCallId: 'permission-only-id',
        kind: 'execute',
        content: [
          { type: 'content', content: { type: 'text', text: 'Requesting approval to run the visible command' } },
        ],
      })
    },
  )

  it('does not wait for late content text to become permission input', async () => {
    const requests: acp.RequestPermissionRequest[] = []
    const runtime = createRuntime(async (params) => {
      requests.push(structuredClone(params))
      return { outcome: { outcome: 'selected', optionId: 'allow' } }
    }, 'content-json-late')

    await expect(runtime.prompt(PROMPT, () => undefined)).resolves.toMatchObject({ stopReason: 'end_turn' })

    expect(requests[0]?.toolCall.rawInput).toBeUndefined()
  })
})

it.each(['human', 'policy'] as const)(
  'withdraws a resolved %s choice when the host agent is replaced before delivery',
  async (source) => {
    let owner = {}
    const audit: string[] = []
    const handle = createAcpNativePermissionHandler({
      getAgent: () => owner,
      audit: {
        append: async ({ data }) => {
          audit.push(data.phase)
        },
      },
      approval: {
        request: async () => 'allowed-once',
        ...(source === 'policy' ? { evaluateBinary: async () => 'allow-once' as const } : {}),
      },
    })
    const runtime = createRuntime(
      async (params, signal) => {
        const response = await handle(params, signal)
        owner = {}
        return response
      },
      { request: {} },
    )
    expect(await permissionRace([]).reply(runtime)).toEqual({ outcome: 'cancelled' })
    expect(audit).toEqual(['asked', 'decided', 'decision-withdrawn'])
  },
)
