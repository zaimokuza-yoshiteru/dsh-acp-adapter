import { reviewDecisionVias } from '../domain/policy/events.ts'
import type { DatabaseSync } from 'node:sqlite'
import {
  readReviewOperationDetail,
  reviewOperationDetail,
  safeReviewExplanation,
} from '../contract/review-operation-detail.ts'
import { REVIEW_HISTORY_PAGE_SIZE } from '../contract/review-history.ts'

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
const evidence = `${usable} AND (${phase} IN ${review} OR (${phase} = 'decided' AND ${via} IN (${reviewDecisionVias.map((value) => `'${value}'`).join(', ')})))`
const malformed = `kind = 'permission' AND (seq < 1 OR record_id = '' OR
  CASE WHEN json_valid(payload) THEN json_type(payload) != 'object' ELSE 1 END)`

// Each index covers relevant permission records only. The usually empty unreadable index detects
// corrupt sessions without scanning every valid payload at read time.
export const reviewHistoryIndexes = `
CREATE INDEX IF NOT EXISTS audit_review_request ON audit(dsh_session_id, ${requestId}, ${phase}, seq) WHERE ${usable};
DROP INDEX IF EXISTS audit_review_evidence;
DROP INDEX IF EXISTS audit_review_page;
CREATE INDEX IF NOT EXISTS audit_review_sources_evidence ON audit(dsh_session_id, ${requestId}, seq) WHERE ${evidence};
CREATE INDEX IF NOT EXISTS audit_review_sources_page ON audit(dsh_session_id, seq DESC) WHERE ${evidence};
CREATE INDEX IF NOT EXISTS audit_review_unreadable ON audit(dsh_session_id) WHERE ${malformed};`

// Return oversized or NUL-containing values as unknown. Substring clipping could turn an invalid
// model or enum into an otherwise valid identifier (and SQLite treats NUL as a text terminator).
function textField(path: string, maxBytes = 32): string {
  const value = `json_extract(payload, '$.${path}')`
  return `CASE WHEN json_type(payload, '$.${path}') = 'text' AND length(CAST(${value} AS BLOB)) <= ${maxBytes} AND instr(${value}, char(0)) = 0 THEN ${value} END`
}

// Bound JSON before moving it out of SQLite. Each legacy input is projected locally through the same
// allowlist as a live operation. A partial JSON summary cannot establish any argument or path.
function jsonField(path: string, limit: number): string {
  const value = `json_extract(payload, '$.${path}')`
  return `CASE WHEN json_type(payload, '$.${path}') IN ('object', 'array') AND length(CAST(${value} AS BLOB)) <= ${limit} THEN ${value} END`
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

// Seek by first independent review, not the mutable timestamp/sequence of a later decision.
// An additional evidence row establishes whether the caller has another page.
const query = `
WITH recent AS MATERIALIZED (
  SELECT ${requestId} AS id, seq AS first_seq FROM audit AS anchor
  WHERE dsh_session_id = $session AND seq <= $maxSeq AND ${evidence} AND seq = (
    SELECT MIN(seq) FROM audit WHERE dsh_session_id = $session AND ${evidence}
      AND ${requestId} = json_extract(anchor.payload, '$.requestId')
  ) ORDER BY seq DESC LIMIT $requestLimit
)
SELECT a.seq, a.time, CAST(r.first_seq AS TEXT) AS correlation, ${phase} AS phase,
  ${textField('toolCall.kind')} AS asked_kind, ${textField('operation')} AS operation,
  ${jsonField('detail', 32768)} AS detail,
  CASE WHEN ${phase} = 'asked' THEN ${jsonField('toolCall.locations', 16384)} END AS locations,
  CASE WHEN ${phase} = 'asked' THEN ${textField('toolCall.rawInputSummary', 2048)} END AS summary,
  CASE WHEN ${phase} = 'asked' THEN ${jsonField('toolCall.rawInput', 8192)} END AS legacy_json,
  CASE WHEN ${phase} = 'asked' THEN ${textField('toolCall.rawInput', 4096)} END AS legacy_text,
  ${textField('model', 150)} AS model, json_type(payload, '$.reviewAgent') AS reviewer_type, ${textField('reviewAgent')} AS reviewer,
  ${textField('status')} AS status, ${textField('taskScope')} AS scope, ${textField('decisionVia')} AS via,
  ${textField('failureCode')} AS failure_code, ${textField('reason', 8192)} AS reason, ${textField('alternative', 8192)} AS alternative,
  CASE WHEN json_type(payload, '$.durationMs') = 'integer' THEN json_extract(payload, '$.durationMs') END AS duration_ms,
  ${textField('outcome')} AS outcome, ${textField('selectedOptionKind')} AS option_kind
FROM recent AS r CROSS JOIN audit AS a
WHERE a.dsh_session_id = $session AND ${usable} AND ${requestId} = r.id ORDER BY a.seq`

export function* readReviewFacts(
  db: DatabaseSync,
  sessionId: string,
  beforeSeq?: number,
): Generator<PermissionReviewFact> {
  if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1))
    throw new TypeError('ACP approval history cursor must be a positive safe integer')
  if (db.prepare(`SELECT 1 FROM audit WHERE dsh_session_id = ? AND ${malformed} LIMIT 1`).get(sessionId)) {
    throw new Error('ACP permission history contains an unreadable record')
  }
  const parameters = {
    session: sessionId,
    maxSeq: beforeSeq === undefined ? Number.MAX_SAFE_INTEGER : beforeSeq - 1,
    requestLimit: REVIEW_HISTORY_PAGE_SIZE + 1,
  }
  for (const row of db.prepare(query).iterate(parameters)) {
    const detail =
      row.phase === 'asked'
        ? reviewOperationDetail({
            kind: row.asked_kind,
            locations: parseJson(row.locations),
            rawInput: parseJson(row.legacy_json) ?? row.legacy_text ?? parseJson(row.summary),
          })
        : readReviewOperationDetail(parseJson(row.detail))
    yield {
      kind: 'permission',
      seq: Number(row.seq),
      time: Number(row.time),
      data: {
        requestId: row.correlation,
        phase: row.phase,
        toolCall: { kind: row.asked_kind },
        operation: row.operation,
        detail,
        reason: safeReviewExplanation(row.reason),
        alternative: safeReviewExplanation(row.alternative),
        durationMs: row.duration_ms,
        failureCode: row.failure_code,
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
