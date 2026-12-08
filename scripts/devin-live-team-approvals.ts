import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subagent'
import type { PermissionOption } from '@agentclientprotocol/sdk'
import type {} from '@deepseek-ai/dsh-tool-ask-user'
import { devinCiRelease } from './devin-ci-release.ts'
import type { AcpQuestionItem } from '../src/contract/permission-question.ts'

// The live harness builds the plugin before exercising it. The same generated module supplies
// the original input fingerprint for the permission audit and for the comparison below.
const productRequire = createRequire(import.meta.url)
function originalInputHash(input: unknown): string {
  const { summarizeRawInputForAudit } = productRequire('../lib/domain/policy/events.js') as {
    summarizeRawInputForAudit(input: unknown): { hash: string }
  }
  return summarizeRawInputForAudit(input).hash
}

interface AcpPermissionAskedAuditData {
  requestId: string
  agentSessionId: string
  toolCall: { toolCallId: string; title?: string; rawInputSummary?: string; rawInputHash?: string }
  options: readonly PermissionOption[]
  optionCount?: number
  omittedOptionCount?: number
}
interface AcpPermissionCheckAuditData {
  reason: string
  identitySource?: string
  toolName?: string
  structuredIdentityPresent?: boolean
  titleMatchesCurrentTool?: boolean
}
interface Decision {
  requestId: string
  agentSessionId: string
  toolCallId: string
  outcome: string
  decisionVia?: string
  selectedOptionKind?: string
  optionId?: string
}

/** Only the pinned test binary and an exact native question can enter the isolated fixture's manual UI path. */
export function matchesPinnedDevinManualRequest(
  cliVersion: string,
  asked: AcpPermissionAskedAuditData,
  bridge: AcpPermissionCheckAuditData,
): boolean {
  const tool = bridge.toolName
  if (
    cliVersion !== devinCiRelease.version ||
    tool === undefined ||
    !/^[a-z_]+$/.test(tool) ||
    bridge.reason !== 'approval-required' ||
    bridge.identitySource !== 'devin-title' ||
    bridge.structuredIdentityPresent !== false ||
    bridge.titleMatchesCurrentTool !== true ||
    asked.toolCall.title !== tool ||
    asked.optionCount !== 7 ||
    (asked.omittedOptionCount ?? 0) !== 0
  )
    return false
  return matchesPinnedOptions(tool, asked.options)
}

function matchesPinnedOptions(tool: string, options: readonly PermissionOption[]) {
  const expected: readonly PermissionOption[] = [
    { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
    {
      optionId: 'allow_session',
      kind: 'allow_always',
      name: `Yes, allow calling ${tool} on the dsh MCP server (this session)`,
    },
    { optionId: 'allow_always', kind: 'allow_always', name: `Yes, always allow calling ${tool} on the dsh MCP server` },
    {
      optionId: 'allow_server_session',
      kind: 'allow_always',
      name: 'Yes, allow calling all tools on the dsh MCP server (this session)',
    },
    {
      optionId: 'allow_server_always',
      kind: 'allow_always',
      name: 'Yes, always allow calling tools on the dsh MCP server',
    },
    { optionId: 'switch_bypass', kind: 'allow_always', name: 'Yes, switch to bypass mode' },
    { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
  ]
  return (
    options.length === expected.length &&
    options.every((option, index) => {
      const original = expected[index]!
      return option.optionId === original.optionId && option.kind === original.kind && option.name === original.name
    })
  )
}

function validOptionText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 8192
}

/** Select one original once option; ambiguous labels or identities must never fall back to a broader grant. */
export function exactOnceOption(options: readonly PermissionOption[]): PermissionOption {
  const once = options.filter((option) => option.kind === 'allow_once')
  if (
    once.length !== 1 ||
    new Set(options.map((option) => option.optionId)).size !== options.length ||
    new Set(options.map((option) => option.name)).size !== options.length ||
    options.some((option) => !validOptionText(option.name) || !validOptionText(option.optionId)) ||
    /\b(?:session|always|all tools|bypass)\b/i.test(once[0]?.name ?? '')
  )
    throw new Error('LIVE_TEAM_PERMISSION_ONCE_AMBIGUOUS')
  return once[0]!
}

type Registration =
  | {
      sessionId: string
      rootId: string
      role: 'lead'
      expectedArgs: { name: string; description: string; prompt: string }
    }
  | { sessionId: string; rootId: string; role: 'member'; expectedArgs: { agent: 'lead'; message: string } }
type Scope = Registration & { claimed?: string; answered?: string; dispatched?: boolean }
type Tool = 'subagent' | 'send_message'

interface Options {
  ctx: Context
  sidecarPath: string
  cliVersion: string
  hashInput?(input: unknown): string
  assertIsolatedSessionMcp(cwd: string): void | Promise<void>
  onFailure(code: string): void
  onAnswer?(role: Scope['role'], tool: Tool): void
}

function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code)
}

/** Read only this question and the native call that generated it in the disposable CI sidecar. */
function readQuestion(path: string, requestId: string, pending = true) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const askedRows = db
      .prepare(
        `SELECT dsh_session_id, payload FROM audit WHERE kind='permission'
      AND json_extract(payload, '$.phase')='asked' AND json_extract(payload, '$.requestId')=?`,
      )
      .all(requestId)
    check(askedRows.length === 1, 'LIVE_TEAM_PERMISSION_ASKED_NOT_UNIQUE')
    const sessionId = String(askedRows[0]!.dsh_session_id)
    const asked = JSON.parse(String(askedRows[0]!.payload)) as AcpPermissionAskedAuditData
    const bindings = db
      .prepare(`SELECT dsh_session_id FROM bindings WHERE acp_provider_id='acp-devin' AND acp_session_id=?`)
      .all(asked.agentSessionId)
    check(
      asked.agentSessionId && bindings.length === 1 && bindings[0]!.dsh_session_id === sessionId,
      'LIVE_TEAM_PERMISSION_BINDING_MISMATCH',
    )
    const callId = asked.toolCall.toolCallId
    const bridges = db
      .prepare(
        `SELECT payload FROM audit WHERE kind='permission' AND dsh_session_id=?
      AND json_extract(payload, '$.phase')='bridge' AND json_extract(payload, '$.agentSessionId')=?
      AND json_extract(payload, '$.toolCallId')=?`,
      )
      .all(sessionId, asked.agentSessionId, callId)
    check(callId && bridges.length === 1, 'LIVE_TEAM_PERMISSION_BRIDGE_NOT_UNIQUE')
    const bridge = JSON.parse(String(bridges[0]!.payload)) as AcpPermissionCheckAuditData
    const decided = db
      .prepare(
        `SELECT payload FROM audit WHERE kind='permission' AND dsh_session_id=?
      AND json_extract(payload, '$.phase')='decided' AND json_extract(payload, '$.requestId')=?`,
      )
      .all(sessionId, requestId)
    check(decided.length <= 1 && (!pending || decided.length === 0), 'LIVE_TEAM_PERMISSION_ALREADY_DECIDED')
    const decision = decided[0] ? (JSON.parse(String(decided[0].payload)) as Decision) : undefined
    return { sessionId, asked, bridge, decision }
  } finally {
    db.close()
  }
}

/** One disposable CI run. The component answering the card receives the native question on its owning Lead. */
export function installDevinLiveTeamApprovals(options: Options) {
  const { ctx, hashInput = originalInputHash } = options
  const scopes = new Map<string, Scope>()
  let failure: string | undefined
  let disposed = false

  function fail(error: unknown): never {
    const code =
      error instanceof Error && /^LIVE_TEAM_[A-Z_]+$/.test(error.message)
        ? error.message
        : 'LIVE_TEAM_PERMISSION_EVIDENCE_UNAVAILABLE'
    if (failure === undefined) {
      failure = code
      options.onFailure(code)
    }
    throw new Error(code)
  }

  function owner(scope: Scope, presenter: unknown) {
    const agents = ctx.agents.list()
    const agent = agents.find((entry) => entry.id === scope.sessionId)
    const root = agents.find((entry) => entry.id === scope.rootId)
    check(
      agent &&
        root &&
        root === presenter &&
        agent.options.provider === 'acp-devin' &&
        root.options.provider === 'acp-devin' &&
        ctx.subagents.rootOf(agent) === root,
      'LIVE_TEAM_PERMISSION_OWNER_OUT_OF_SCOPE',
    )
    if (scope.role === 'member') {
      const lead = scopes.get(root.id)
      check(
        lead?.role === 'lead' &&
          agent.session.header.parentSession === root.id &&
          ctx.subagents.namesOf(agent).self === lead.expectedArgs.name,
        'LIVE_TEAM_PERMISSION_MEMBER_OUT_OF_SCOPE',
      )
    }
    check(
      agent.session.header.cwd && agent.session.header.cwd === root.session.header.cwd,
      'LIVE_TEAM_PERMISSION_CWD_MISMATCH',
    )
    return agent.session.header.cwd
  }

  function choice(state: ReturnType<typeof readQuestion>, scope: Scope, tool: Tool, question?: AcpQuestionItem) {
    const { asked, bridge } = state
    // The pinned CLI sends the qualified name on the tool notification and only its permission rule
    // on the next message. The bridge correlates the call IDs before reporting devin-meta.
    const correlatedDevinCall =
      bridge.identitySource === 'devin-meta' &&
      bridge.structuredIdentityPresent === false &&
      bridge.titleMatchesCurrentTool === true &&
      asked.toolCall.title === tool
    check(
      options.cliVersion === devinCiRelease.version &&
        matchesPinnedOptions(tool, asked.options) &&
        bridge.reason === 'approval-required' &&
        bridge.toolName === tool &&
        ((bridge.identitySource === 'devin-meta' && bridge.structuredIdentityPresent === true) ||
          correlatedDevinCall ||
          matchesPinnedDevinManualRequest(options.cliVersion, asked, bridge)),
      'LIVE_TEAM_PERMISSION_DSH_IDENTITY_UNPROVEN',
    )
    // We already know every byte of the synthetic input. The audit hashes the original
    // independently of any redacted/truncated display string or child presentation prefix.
    check(hashInput(scope.expectedArgs) === asked.toolCall.rawInputHash, 'LIVE_TEAM_PERMISSION_ARGUMENTS_MISMATCH')
    check(
      asked.optionCount === asked.options.length &&
        (asked.omittedOptionCount ?? 0) === 0 &&
        (!question ||
          isDeepStrictEqual(
            question.options?.map((item) => item.label),
            asked.options.map((item) => item.name),
          )),
      'LIVE_TEAM_PERMISSION_OPTIONS_MISMATCH',
    )
    return exactOnceOption(asked.options)
  }

  const disposeListener = ctx.on('user-questions/request', async (request) => {
    try {
      check(!disposed && !failure && !request.signal?.aborted, 'LIVE_TEAM_PERMISSION_INACTIVE')
      const question = request.questions[0]
      const prefix = 'acp-permission:'
      check(
        question && request.questions.length === 1 && question.id.startsWith(prefix),
        'LIVE_TEAM_PERMISSION_UNEXPECTED_QUESTION',
      )
      const requestId = question.id.slice(prefix.length)
      const state = readQuestion(options.sidecarPath, requestId)
      const scope = scopes.get(state.sessionId)
      check(scope, 'LIVE_TEAM_PERMISSION_UNREGISTERED_SESSION')
      check(!scope.claimed && !scope.dispatched, 'LIVE_TEAM_PERMISSION_DUPLICATE_ACTION')
      const cwd = owner(scope, request.agent)
      const tool = scope.role === 'lead' ? 'subagent' : 'send_message'
      const selected = choice(state, scope, tool, question)
      // Reserve synchronously before checking the on-disk native MCP configuration. Two concurrent
      // questions for the same expected action must never receive two single-use decisions.
      scope.claimed = requestId
      await options.assertIsolatedSessionMcp(cwd)
      check(
        !disposed &&
          !failure &&
          !request.signal?.aborted &&
          request.questions.length === 1 &&
          request.questions[0] === question &&
          owner(scope, request.agent) === cwd &&
          isDeepStrictEqual(readQuestion(options.sidecarPath, requestId), state) &&
          choice(state, scope, tool, question).optionId === selected.optionId,
        'LIVE_TEAM_PERMISSION_CHANGED_BEFORE_ANSWER',
      )
      scope.answered = requestId
      options.onAnswer?.(scope.role, tool)
      return { answers: [{ id: question.id, selected: [selected.name] }] }
    } catch (error) {
      return fail(error)
    }
  })

  return {
    register(entry: Registration) {
      try {
        check(
          !disposed && !failure && entry.sessionId && !scopes.has(entry.sessionId),
          'LIVE_TEAM_PERMISSION_DUPLICATE_SESSION',
        )
        const registered = [...scopes.values()]
        if (entry.role === 'lead') {
          const args = entry.expectedArgs
          check(
            entry.sessionId === entry.rootId &&
              registered.filter((r) => r.role === 'lead').length < 2 &&
              isDeepStrictEqual(Object.keys(args).sort(), ['description', 'name', 'prompt']) &&
              args.name === 'checker' &&
              typeof args.description === 'string' &&
              args.description.trim() &&
              typeof args.prompt === 'string' &&
              args.prompt.trim(),
            'LIVE_TEAM_PERMISSION_INVALID_LEAD',
          )
        } else {
          const lead = scopes.get(entry.rootId)
          const args = entry.expectedArgs
          check(
            entry.sessionId !== entry.rootId &&
              lead?.role === 'lead' &&
              !registered.some((r) => r.rootId === entry.rootId && r.role === 'member') &&
              isDeepStrictEqual(Object.keys(args).sort(), ['agent', 'message']) &&
              args.agent === 'lead' &&
              typeof args.message === 'string' &&
              args.message.length > 0 &&
              lead.expectedArgs.prompt.includes(`message ${JSON.stringify(args.message)}`),
            'LIVE_TEAM_PERMISSION_INVALID_MEMBER',
          )
        }
        scopes.set(entry.sessionId, structuredClone(entry))
      } catch (error) {
        fail(error)
      }
    },
    assertDispatch(
      sessionId: string,
      tool: string,
      args: unknown,
    ): 'fixture-allow-once' | 'native-allow-once' | 'no-native-question' {
      try {
        check(!disposed && !failure, 'LIVE_TEAM_PERMISSION_INACTIVE')
        const scope = scopes.get(sessionId)
        check(
          scope &&
            !scope.dispatched &&
            tool === (scope.role === 'lead' ? 'subagent' : 'send_message') &&
            isDeepStrictEqual(args, scope.expectedArgs),
          'LIVE_TEAM_PERMISSION_DISPATCH_OUT_OF_SCOPE',
        )
        owner(
          scope,
          ctx.agents.list().find((agent) => agent.id === scope.rootId),
        )
        const db = new DatabaseSync(options.sidecarPath, { readOnly: true })
        let ids: string[]
        try {
          const binding = db
            .prepare(`SELECT acp_session_id FROM bindings WHERE acp_provider_id='acp-devin' AND dsh_session_id=?`)
            .get(sessionId)
          check(
            typeof binding?.acp_session_id === 'string' && binding.acp_session_id,
            'LIVE_TEAM_PERMISSION_BINDING_MISMATCH',
          )
          ids = db
            .prepare(
              `SELECT json_extract(payload, '$.requestId') AS id FROM audit WHERE kind='permission'
            AND dsh_session_id=? AND json_extract(payload, '$.phase')='asked' AND json_extract(payload, '$.agentSessionId')=?
            `,
            )
            .all(sessionId, binding.acp_session_id)
            .map((row) => String(row.id))
        } finally {
          db.close()
        }
        check(
          !scope.claimed || (ids.length === 1 && ids[0] === scope.answered),
          'LIVE_TEAM_PERMISSION_UNCONFIRMED_ANSWER',
        )
        if (ids.length === 0) {
          scope.dispatched = true
          return 'no-native-question'
        }
        check(ids.length === 1, 'LIVE_TEAM_PERMISSION_ASKED_NOT_UNIQUE')
        const state = readQuestion(options.sidecarPath, ids[0]!, false)
        const selected = choice(state, scope, scope.role === 'lead' ? 'subagent' : 'send_message')
        const decision = state.decision
        check(
          state.sessionId === sessionId &&
            decision?.outcome === 'selected' &&
            decision.selectedOptionKind === 'allow_once' &&
            decision.optionId === selected.optionId &&
            decision.agentSessionId === state.asked.agentSessionId &&
            decision.toolCallId === state.asked.toolCall.toolCallId &&
            (!scope.answered || decision.decisionVia === 'native-question'),
          'LIVE_TEAM_PERMISSION_DISPATCH_NOT_GRANTED',
        )
        scope.dispatched = true
        return scope.answered ? 'fixture-allow-once' : 'native-allow-once'
      } catch (error) {
        return fail(error)
      }
    },
    dispose() {
      disposed = true
      return disposeListener()
    },
  }
}
