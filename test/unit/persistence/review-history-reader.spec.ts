import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { projectApprovalReviews } from '../../../src/host/composition/review-history.ts'
import { readReviewFacts } from '../../../src/persistence/review-history-reader.ts'
import { migrateSidecarSchema } from '../../../src/persistence/sidecar-schema.ts'

function oldAudit(db: DatabaseSync): void {
  db.exec(`CREATE TABLE audit(
    record_id TEXT NOT NULL, dsh_session_id TEXT NOT NULL, seq INTEGER NOT NULL, time INTEGER NOT NULL,
    kind TEXT NOT NULL, acp_provider_id TEXT, acp_session_id TEXT, dedupe_key TEXT, payload TEXT NOT NULL,
    PRIMARY KEY(dsh_session_id, record_id)) STRICT`)
}

describe('SQLite approval review selection', () => {
  it('reads bounded facts across manual traffic, old AI decisions, retries and late withdrawals', () => {
    using db = new DatabaseSync(':memory:')
    migrateSidecarSchema(db, () => {})
    const rows: { seq: number; time: number; kind: 'permission'; data: unknown }[] = []
    const insert = db.prepare(
      "INSERT INTO audit(record_id,dsh_session_id,seq,time,kind,payload) VALUES(?,'lead',?,?,'permission',?)",
    )
    function append(requestId: string, phase: string, extras: object = {}): number {
      const seq = rows.length + 1
      const data = { requestId, phase, ...extras }
      insert.run(String(seq), seq, seq, JSON.stringify(data))
      rows.push({ seq, time: seq, kind: 'permission', data })
      return seq
    }
    const legacy = 'OLD_PRIVATE_ID'
    append(legacy, 'asked', { toolCall: { kind: 'execute', title: 'PRIVATE title' } })
    append(legacy, 'decided', { outcome: 'selected', decisionVia: 'opencode-ai', selectedOptionKind: 'allow_once' })
    for (let i = 0; i < 80; i++) append('review-' + i, 'ai-review-result', { status: 'high', model: 'local/review' })
    for (let i = 0; i < 2000; i++) {
      append('manual-' + i, 'asked', { toolCall: { kind: 'edit' } })
      append('manual-' + i, 'decided', { outcome: 'selected', decisionVia: 'native-question' })
    }
    for (let i = 0; i < 150; i++) {
      append('active', 'ai-review-started', { model: 'old-attempt' })
      append('active', 'ai-review-result', { status: 'high', taskScope: 'unclear', reason: 'PRIVATE'.repeat(750) })
    }
    append('active', 'asked', { toolCall: { kind: 'delete' } })
    append('active', 'decided', { outcome: 'selected', decisionVia: 'native-approval' })
    append('active', 'asked', { toolCall: { kind: 'search' } })
    append('active', 'ai-review-result', { status: 'not_high', model: 'safe/reviewer', taskScope: 'within_scope' })
    append('active', 'decided', { outcome: 'selected', decisionVia: 'future-via', selectedOptionKind: 'reject_once' })
    const withdrawn = append(legacy, 'decision-withdrawn')
    append(legacy, 'decided', { outcome: 'selected', decisionVia: 'devin-ai', selectedOptionKind: 'allow_once' })
    append('review-1', 'ai-review-result', {
      model: 'model\0invalid',
      reviewAgent: 'opencode\0invalid',
      status: 'high\0invalid',
    })
    const facts = [...readReviewFacts(db, 'lead')]
    expect(facts.length).toBeGreaterThan(300)
    expect(Math.max(...facts.map((fact) => JSON.stringify(fact).length))).toBeLessThan(700)
    expect(new Set(facts.map(({ data }) => (data as { requestId: string }).requestId)).size).toBe(20)
    expect(JSON.stringify(facts)).not.toMatch(/PRIVATE|manual-/)
    const projected = projectApprovalReviews(facts)
    expect(projected).toEqual(projectApprovalReviews(rows))
    expect(JSON.stringify(projected)).not.toContain('old-attempt')
    expect(projected[1]).toMatchObject({
      seq: withdrawn,
      reply: 'withdrawn',
      source: 'ai',
      reviewer: 'opencode',
      operation: 'execute',
    })
    expect(projected[2]).toMatchObject({
      operation: 'search',
      reply: 'reject_once',
      source: 'approval',
      scope: 'within_scope',
    })
  })

  it('handles read-only old ledgers, corrupt rows during index creation and cross-session isolation', () => {
    using dir = mkdtempDisposableSync(join(tmpdir(), 'dsh-legacy-review-'))
    const path = join(dir.path, 'old.sqlite')
    using db = new DatabaseSync(path)
    oldAudit(db)
    db.exec(`INSERT INTO audit(record_id,dsh_session_id,seq,time,kind,payload) VALUES
      ('1','bad',1,1,'permission','broken'),('2','bad',2,2,'permission','[]'),
      ('1','good',1,1,'permission','{"phase":"decided","requestId":"old","decisionVia":"devin-ai","outcome":"selected"}')`)
    using reader = new DatabaseSync(path, { readOnly: true })
    function check(): void {
      expect(projectApprovalReviews(readReviewFacts(reader, 'good'))).toEqual([
        { seq: 1, time: 1, judgment: 'unrecorded', reply: 'selected', source: 'ai', reviewer: 'devin' },
      ])
      expect([...readReviewFacts(reader, 'empty')]).toEqual([])
      expect(() => [...readReviewFacts(reader, 'bad')]).toThrow('unreadable record')
    }
    check()
    migrateSidecarSchema(db, () => {})
    check()
    db.exec("INSERT INTO audit(record_id,dsh_session_id,seq,time,kind,payload) VALUES('3','bad',3,3,'permission','{')")
    check()
  })
})
