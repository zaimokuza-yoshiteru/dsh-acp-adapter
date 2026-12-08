import { DatabaseSync } from 'node:sqlite'
interface ToolActivity {
  activityId: string
  ownerDshSessionId: string
  revisionSeq: number
  promptAnchorMessageId: string
  activitySeq: number
  kind: string
  status: string
  rawDetail?: string
}
interface ActivityReader {
  activityDetail(sessionId: string, row: ToolActivity): Promise<ToolActivity>
  activityPage(
    sessionId: string,
    options: { limit: number; afterRevision: number; captureSnapshot?: boolean; snapshotHead?: number },
  ): Promise<{ activities: readonly ToolActivity[]; head: number; hasMore: boolean; nextCursor: number | null }>
}

const knownMethods = new Set([
  'mcp_list_servers',
  'mcp_list_tools',
  'mcp_get_tool',
  'mcp_get_tool_schema',
  'mcp_get_tool_description',
  'mcp_call_tool',
  'mcp_tool',
  'list_mcp_tools',
  'search_mcp_tools',
  'get_mcp_tool',
  'call_mcp_tool',
  'mcp__dsh__subagent',
  'mcp__dsh__send_message',
  'grep',
  'read',
  'exec',
  'bash',
  'subagent',
  'spawn_subagent',
  'list_tools',
  'list_agents',
  'ask_user_question',
  'tool_search',
])
const knownTargets = new Set([
  'subagent',
  'mcp__dsh__subagent',
  'send_message',
  'mcp__dsh__send_message',
  'list_agents',
])
const knownStatuses = new Set(['pending', 'running', 'completed', 'failed', 'cancelled', 'unfinished', 'in_progress'])
function fixed(value: unknown, allowed: ReadonlySet<string>): string {
  return typeof value === 'string' && allowed.has(value) ? value : 'other'
}

export function signals(value: string) {
  return {
    listsSubagent: /[`"']subagent[`"']/i.test(value),
    mentionsDsh: /\bdsh\b/i.test(value),
    overflowFile:
      /devin-overflows?[-\\/]|output (?:was |is )?(?:too large|saved)|full (?:output|results?) (?:was |is )?(?:saved|written)/i.test(
        value,
      ),
    missingServer:
      /(?:no|unknown|missing|unavailable|unrecognized|not found|not configured|not connected)[^\n]{0,35}(?:mcp )?server|server[^\n]{0,50}(?:not found|not configured|not connected|does not exist)/i.test(
        value,
      ),
    unknownTool: /unknown tool|tool (?:was )?not found|tool[^\n]{0,40}does not exist|no such tool/i.test(value),
    invalidArguments:
      /invalid (?:parameters?|arguments?|type)|validation error|required property|expected (?:object|string)/i.test(
        value,
      ),
    transportError: /connection refused|connection reset|MCP error|failed to connect|HTTP 40[134]/i.test(value),
    reportsUserDenial: /user[^\n]{0,24}denied|user[^\n]{0,24}rejected|permission denied/i.test(value),
    approvalText: /permission|approval|user denied|ask user/i.test(value),
    fileRestrictionText:
      /not to (?:read|use)[^\n]{0,50}files?|do not use[^\n]{0,30}files?|without (?:reading|using)[^\n]{0,25}files?/i.test(
        value,
      ),
  }
}

function toolRow(row: ToolActivity) {
  const anchor = row.promptAnchorMessageId + ':tool:'
  const callId = row.activityId.startsWith(anchor)
    ? row.activityId.slice(anchor.length)
    : row.activityId.replace(/^tool:/, '')
  const raw = row.rawDetail ?? ''
  let input: Record<string, unknown> = {}
  let output = ''
  let parsed = false
  try {
    const doc = JSON.parse(raw)
    input = doc?.rawInput ?? {}
    output = JSON.stringify([doc?.content, doc?.rawOutput]) ?? ''
    parsed = true
  } catch {
    // Oversized journal detail can end mid-result. Extract only a complete JSON input.
    for (const next of [',"rawOutput":', ',"content":']) {
      const end = raw.indexOf(next)
      if (end < 0) continue
      try {
        input = JSON.parse(raw.slice(0, end) + '}').rawInput ?? {}
        output = raw.slice(end)
        break
      } catch {}
    }
  }
  const server = input?.server_name ?? input?.server
  const target = input?.tool_name ?? input?.name
  return {
    method: fixed(callId.split(':')[0], knownMethods),
    status: fixed(row.status, knownStatuses),
    server: server === undefined ? 'unspecified' : server === 'dsh' ? 'dsh' : 'other',
    target: fixed(target, knownTargets),
    parsed,
    ...signals(output),
  }
}

/** The test host is disposable. Publish fixed categories, never raw tool or account data. */
async function activityRows(service: ActivityReader, id: string) {
  const latest = new Map<string, ToolActivity>()
  let cursor = 0
  let head: number | undefined
  for (let n = 0; n < 8; n++) {
    const page = await service.activityPage(id, {
      limit: 100,
      afterRevision: cursor,
      ...(head === undefined ? { captureSnapshot: true } : { snapshotHead: head }),
    })
    head = page.head
    for (const row of page.activities) if (row.kind === 'tool') latest.set(row.activityId, row)
    if (!page.hasMore || page.nextCursor === null || page.nextCursor <= cursor) break
    cursor = page.nextCursor
  }
  const rows = []
  for (const row of [...latest.values()].sort((a, b) => a.activitySeq - b.activitySeq).slice(0, 32))
    rows.push(toolRow(await service.activityDetail(id, row)))
  return rows
}

export async function recordLeadObservation(
  service: ActivityReader | undefined,
  sidecar: string,
  id: string,
  ordinal: number,
) {
  const rows = service ? await activityRows(service, id).catch(() => null) : null
  const db = new DatabaseSync(sidecar, { readOnly: true })
  let approvals
  try {
    approvals = db
      .prepare(
        "SELECT json_extract(payload,'$.toolCall.title') AS title, json_extract(payload,'$.optionCount') AS options, json_extract(payload,'$.selectedOptionKind') AS selected, json_extract(payload,'$.phase') AS phase,json_extract(payload,'$.outcome') AS outcome,json_extract(payload,'$.note') AS note, json_extract(payload,'$.decisionVia') AS via FROM audit WHERE kind='permission' AND dsh_session_id=? ORDER BY rowid LIMIT 32",
      )
      .all(id)
      .map((x) => ({
        target:
          typeof x.title === 'string' && /^(?:mcp__dsh__|dsh:\s*)?subagent$/i.test(x.title) ? 'subagent' : 'other',
        options: typeof x.options === 'number' && x.options >= 0 && x.options <= 100 ? x.options : null,
        selected: fixed(x.selected, new Set(['allow_once', 'allow_always', 'reject_once', 'reject_always'])),
        phase: fixed(x.phase, new Set(['asked', 'decided', 'decision-withdrawn'])),
        outcome: fixed(x.outcome, new Set(['selected', 'cancelled'])),
        note: fixed(
          x.note,
          new Set([
            'cancelled',
            'question-service-unavailable',
            'agent-unavailable',
            'custom-option-unsupported',
            'invalid-option-id',
            'question-error',
            'native-approval-unavailable',
            'deny',
            'cancelled',
            'user-interaction-disabled',
            'delegated-question-unavailable',
            'policy-cancelled',
            'policy-failed',
            'policy-deny-unrepresentable',
          ]),
        ),
        via: fixed(x.via, new Set(['native-question', 'native-approval', 'external-policy', 'unattended-delegation'])),
      }))
  } finally {
    db.close()
  }
  console.log('DEVIN_CI_OBSERVATION ' + JSON.stringify({ lead: ordinal, rows, approvals }))
}
