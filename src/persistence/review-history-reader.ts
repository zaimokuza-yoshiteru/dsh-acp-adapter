import type { DatabaseSync } from 'node:sqlite'

export interface PermissionReviewFact {
  readonly seq: number
  readonly time: number
  readonly kind: 'permission'
  readonly data: unknown
}

const requestId = "json_extract(payload, '$.requestId')"
const phase = "json_extract(payload, '$.phase')"
const via = "json_extract(payload, '$.decisionVia')"
const review = "('ai-review-started', 'ai-review-result')"
const phases = "('asked', 'ai-review-started', 'ai-review-result', 'decided', 'decision-withdrawn')"
// CASE short-circuits JSON functions during upgrades and writes, even for an old, malformed payload.
const usable = `kind = 'permission' AND CASE WHEN json_valid(payload)
  AND seq BETWEEN 1 AND 9007199254740991 AND time BETWEEN -8640000000000000 AND 8640000000000000
  THEN json_type(payload, '$.requestId') = 'text' AND ${requestId} != '' AND ${phase} IN ${phases} ELSE 0 END`
const evidence = `${usable} AND (${phase} IN ${review} OR (${phase} = 'decided' AND ${via} IN ('devin-ai', 'opencode-ai')))`
const malformed = `kind = 'permission' AND (seq < 1 OR record_id = '' OR
  CASE WHEN json_valid(payload) THEN json_type(payload) != 'object' ELSE 1 END)`

// Both expression indexes reference only qualifying rows. The third, usually empty index preserves
// an explicit read error for a corrupt session without scanning every valid permission payload.
export const reviewHistoryIndexes = `
CREATE INDEX IF NOT EXISTS audit_review_request ON audit(dsh_session_id, ${requestId}, ${phase}, seq) WHERE ${usable};
CREATE INDEX IF NOT EXISTS audit_review_evidence ON audit(dsh_session_id, ${requestId}, seq) WHERE ${evidence};
CREATE INDEX IF NOT EXISTS audit_review_unreadable ON audit(dsh_session_id) WHERE ${malformed};`

// Rank by the last effective transition, including a late withdrawal. A decided event after withdrawal
// cannot resurrect the request. Each scalar lookup is a seek into the request/phase index.
function phaseSeq(aggregation: 'MIN' | 'MAX', name: string, beforeWithdrawal = false): string {
  return `(SELECT ${aggregation}(seq) FROM audit
    WHERE dsh_session_id = $session AND ${usable} AND ${requestId} = requests.id
      AND ${phase} = '${name}' AND seq >= requests.first_seq
      ${beforeWithdrawal ? 'AND seq < coalesce(requests.withdrawn, 9223372036854775807)' : ''})`
}

// Return oversized or NUL-containing values as unknown. Substring clipping could turn an invalid
// model or enum into an otherwise valid identifier (and SQLite treats NUL as a text terminator).
function textField(path: string, maxBytes = 32): string {
  const value = `json_extract(payload, '$.${path}')`
  return `CASE WHEN json_type(payload, '$.${path}') = 'text' AND length(CAST(${value} AS BLOB)) <= ${maxBytes} AND instr(${value}, char(0)) = 0 THEN ${value} END`
}

// Select up to 20 requests by their latest effective seq, then stream only their bounded fields.
const query = `
WITH seeds AS MATERIALIZED (
  SELECT ${requestId} AS id, MIN(seq) AS first_seq FROM audit
  WHERE dsh_session_id = $session AND ${evidence} GROUP BY ${requestId}
), requests AS MATERIALIZED (
  SELECT id, first_seq, ${phaseSeq('MIN', 'decision-withdrawn')} AS withdrawn FROM seeds AS requests
), recent AS MATERIALIZED (
  SELECT *, MAX(first_seq,
    coalesce(${phaseSeq('MAX', 'ai-review-started')}, 0), coalesce(${phaseSeq('MAX', 'ai-review-result')}, 0),
    coalesce(${phaseSeq('MAX', 'decided', true)}, 0), coalesce(${phaseSeq('MAX', 'decision-withdrawn')}, 0)
  ) AS last_seq FROM requests ORDER BY last_seq DESC LIMIT 20
)
SELECT a.seq, a.time, CAST(r.first_seq AS TEXT) AS correlation, ${phase} AS phase,
  ${textField('toolCall.kind')} AS operation, ${textField('model', 150)} AS model,
  json_type(payload, '$.reviewAgent') AS reviewer_type, ${textField('reviewAgent')} AS reviewer,
  ${textField('status')} AS status, ${textField('taskScope')} AS scope, ${textField('decisionVia')} AS via,
  ${textField('outcome')} AS outcome, ${textField('selectedOptionKind')} AS option_kind
FROM recent AS r CROSS JOIN audit AS a
WHERE a.dsh_session_id = $session AND ${usable} AND ${requestId} = r.id ORDER BY a.seq`

export function* readReviewFacts(db: DatabaseSync, sessionId: string): Generator<PermissionReviewFact> {
  if (db.prepare(`SELECT 1 FROM audit WHERE dsh_session_id = ? AND ${malformed} LIMIT 1`).get(sessionId)) {
    throw new Error('ACP permission history contains an unreadable record')
  }
  for (const row of db.prepare(query).iterate({ session: sessionId })) {
    yield {
      kind: 'permission',
      seq: Number(row.seq),
      time: Number(row.time),
      data: {
        requestId: row.correlation,
        phase: row.phase,
        toolCall: { kind: row.operation },
        model: row.model,
        ...(row.reviewer_type !== null && { reviewAgent: row.reviewer }),
        status: row.status,
        taskScope: row.scope,
        decisionVia: row.via,
        outcome: row.outcome,
        selectedOptionKind: row.option_kind,
      },
    }
  }
}
