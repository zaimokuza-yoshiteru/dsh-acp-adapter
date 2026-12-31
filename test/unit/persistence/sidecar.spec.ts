import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { projectApprovalReviewPage } from '../../../src/host/composition/review-history.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from '../../../src/contract/config-options.ts'
import { registerActivityCodec } from '../../../src/persistence/activity-detail-codec.ts'
import {
  ACP_SNAPSHOT_FIELD_MAX,
  ACP_SNAPSHOT_MODE_DESCRIPTION_MAX,
  ACP_SNAPSHOT_OPTION_LIMIT,
  ACP_SNAPSHOT_TOTAL_CODE_UNITS,
  ACP_SNAPSHOT_VALUES_LIMIT,
  acpOptionsSnapshotOf,
  toOptionsSnapshotRecord,
  type AcpOptionsSnapshotRecord,
} from '../../../src/persistence/options-snapshot.ts'
import {
  ACP_SIDECAR_AUDIT_QUEUE_LIMIT,
  ACP_SIDECAR_DB_FILENAME,
  ACP_SIDECAR_SCHEMA_VERSION,
  createAcpSidecar,
  installAcpSidecar,
  modeIntentBindingKey,
  type AcpBindingData,
  type AcpBindingRecord,
  type AcpActivityRecord,
  type AcpRecoveryState,
  type AcpSidecar,
} from '../../../src/persistence/sidecar.ts'
import {
  createPermissionAskedAudit,
  createPermissionDecidedAudit,
  type AcpPermissionAuditData,
} from '../../../src/domain/policy/events.ts'
import { auditTimelineRowOf } from '../../../src/host/composition/audit-row.ts'
import { createAcpNativePermissionHandler } from '../../../src/domain/policy/permissions.ts'
import { UncommittedWithdrawals } from '../../../src/persistence/uncommitted-withdrawals.ts'
import { matchesDiagnosticView } from '../../../src/contract/diagnostics.ts'

const TIME_BASE = 1_700_000_000_000

/** 全字段 binding 夹具（缺任一必填字段即 outdated——门槛测试按字段删）。 */
function bindingData(overrides: Partial<AcpBindingData> = {}): AcpBindingData {
  return {
    provider: 'acp-devin',
    agentSessionId: 'agent-session-1',
    profileId: 'devin',
    canonicalCwd: '/tmp/work',
    launchFingerprint: { command: 'mock-agent', args: ['--serve'], envKeys: ['MOCK_FLAG'] },
    agent: { name: 'dsh-mock-acp-agent', version: '1.0.0' },
    protocolVersion: 1,
    capabilityHash: 'a1b2c3d4e5f60708',
    configHash: '0817f6e5d4c3b2a1',
    generation: 1,
    bindingEpoch: 1,
    committedPromptOrdinal: 0,
    historyBaseSeq: 0,
    establishedAt: TIME_BASE,
    dshCommittedSeq: 8,
    ...overrides,
  }
}

const BINDING_A: AcpBindingData = bindingData()

const BINDING_B: AcpBindingData = bindingData({
  agentSessionId: 'agent-session-2',
  generation: 2,
  historyBaseSeq: BINDING_A.dshCommittedSeq,
  establishedAt: TIME_BASE + 1,
})

function permissionData(requestId: string) {
  return createPermissionAskedAudit({
    requestId,
    agentSessionId: 'agent-session-1',
    toolCall: { toolCallId: 'tc-1', title: 'Run: echo', kind: 'execute' },
    options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
  })
}

function decidedData(requestId: string) {
  return createPermissionDecidedAudit({
    requestId,
    // decided 去重键的 ACP session / tool call 分量（与 permissionData 同源）
    agentSessionId: 'agent-session-1',
    toolCallId: 'tc-1',
    outcome: 'selected',
    optionId: 'allow_once',
    approvalOutcome: 'allowed-once',
  })
}

let root = ''
let warns: string[] = []
let clock: number
let store: AcpSidecar
const extraStores: AcpSidecar[] = []

function dbFile(): string {
  return path.join(root, ACP_SIDECAR_DB_FILENAME)
}

/** 将生产读模型投影为 envelope，仅供测试断言落库形态。 */
async function readEnvelopes(sessionId: string) {
  return (await store.list(SessionId(sessionId))).map(({ data, ...entry }) => ({ ...entry, payload: data }))
}

/** readLatestBinding 的 ok 臂取值（语义门槛后调用方只在这个臂用 binding）。 */
async function latestBinding(sessionId: string): Promise<AcpBindingRecord | undefined> {
  const lookup = await store.readLatestBinding(SessionId(sessionId))
  return lookup?.status === 'ok' ? lookup.binding : undefined
}

/** 直插 SQL 夹具连接（行级容错/索引表篡改用；用完必须 close）。 */
function rawDb(): DatabaseSync {
  const db = new DatabaseSync(dbFile())
  registerActivityCodec(db)
  return db
}

type LegacyActivityFixture = {
  readonly dsh_session_id: string
  readonly activity_id: string
  readonly owner_dsh_session_id: string
  readonly prompt_anchor_message_id: string
  readonly activity_seq: number
  readonly revision_seq: number
  readonly time: number
  readonly kind: string
  readonly status: string
  readonly presentation: string
  readonly raw_detail: string | null
  readonly raw_detail_ref: string | null
  readonly content_index: number | null
  readonly display_detail: string | null
}

const MIGRATION_ACTIVITY: Parameters<AcpSidecar['upsertActivity']>[0] = {
  dshSessionId: 'sess-migration',
  activityId: 'act-current',
  ownerDshSessionId: 'owner-1',
  promptAnchorMessageId: 'anchor-1',
  time: TIME_BASE,
  kind: 'plan',
  status: 'running',
  presentation: 'Current activity',
  rawDetail: 'current raw detail',
  rawDetailRef: 'current-ref',
  contentIndex: 7,
  display: { plan: [{ content: 'Current plan detail', status: 'in_progress' }] },
}

function legacyFixtureFromActivity(activity: AcpActivityRecord): LegacyActivityFixture {
  return {
    dsh_session_id: activity.dshSessionId,
    activity_id: activity.activityId,
    owner_dsh_session_id: activity.ownerDshSessionId,
    prompt_anchor_message_id: activity.promptAnchorMessageId,
    activity_seq: activity.activitySeq,
    revision_seq: activity.revisionSeq,
    time: activity.time,
    kind: activity.kind,
    status: activity.status,
    presentation: activity.presentation,
    raw_detail: activity.rawDetail ?? null,
    raw_detail_ref: activity.rawDetailRef ?? null,
    content_index: activity.contentIndex ?? null,
    display_detail: activity.display === undefined ? null : JSON.stringify(activity.display),
  }
}

async function seedLeftoverActivityJournal(
  rowsForCurrent: (current: AcpActivityRecord) => readonly LegacyActivityFixture[],
): Promise<AcpActivityRecord> {
  const current = await store.upsertActivity(MIGRATION_ACTIVITY)
  const rows = rowsForCurrent(current)
  await store.dispose()
  const db = rawDb()
  try {
    db.exec(`CREATE TABLE activity_journal_legacy (
      dsh_session_id TEXT, activity_id TEXT, owner_dsh_session_id TEXT,
      prompt_anchor_message_id TEXT, activity_seq INTEGER, revision_seq INTEGER,
      time INTEGER, kind TEXT, status TEXT, presentation TEXT, raw_detail TEXT,
      raw_detail_ref TEXT, content_index INTEGER, display_detail TEXT
    ) STRICT`)
    const insert = db.prepare(
      'INSERT INTO activity_journal_legacy (dsh_session_id, activity_id, owner_dsh_session_id, prompt_anchor_message_id, activity_seq, revision_seq, time, kind, status, presentation, raw_detail, raw_detail_ref, content_index, display_detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    for (const row of rows) {
      insert.run(
        row.dsh_session_id,
        row.activity_id,
        row.owner_dsh_session_id,
        row.prompt_anchor_message_id,
        row.activity_seq,
        row.revision_seq,
        row.time,
        row.kind,
        row.status,
        row.presentation,
        row.raw_detail,
        row.raw_detail_ref,
        row.content_index,
        row.display_detail,
      )
    }
  } finally {
    db.close()
  }
  store = createAcpSidecar({ root, now: () => TIME_BASE + 1, warn: (message) => warns.push(message) })
  return current
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-sidecar-spec-'))
  warns = []
  clock = TIME_BASE
  store = createAcpSidecar({
    root,
    now: () => {
      clock += 1
      return clock
    },
    warn: (message) => warns.push(message),
  })
})

afterEach(async () => {
  for (const extraStore of extraStores.splice(0)) await extraStore.dispose().catch(() => undefined)
  await store.dispose().catch(() => undefined)
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('createAcpSidecar 基本读写（v2 envelope 契约）', () => {
  it('opens an existing session without consulting its retired tool approval preference', async () => {
    const id = SessionId('legacy-auto')
    await store.append(id, { kind: 'binding', data: BINDING_A })
    const binding = await store.readLatestBinding(id)
    await store.dispose()
    const db = rawDb()
    db.exec('CREATE TABLE tool_approval_policies (dsh_session_id TEXT PRIMARY KEY, policy TEXT NOT NULL)')
    db.prepare("INSERT INTO tool_approval_policies VALUES (?, 'auto')").run(id)
    db.close()
    store = createAcpSidecar({ root })
    expect(await store.readLatestBinding(id)).toEqual(binding)
  })

  it('reopens pre-diagnostics SQLite facts without rewriting payloads or blocking a valid binding', async () => {
    const id = SessionId('sess-before-diagnostics')
    await store.append(id, { kind: 'binding', data: BINDING_A })
    const binding = await store.readLatestBinding(id)
    const healthy: AcpRecoveryState = { dshSessionId: id, kind: 'healthy', provider: 'acp-devin', updatedAt: TIME_BASE }
    await store.writeRecoveryState(healthy)
    await store.dispose()
    const legacy = rawDb()
    const facts = [
      ['replay-assessment', { status: 'not-compared', detail: '0 staged updates' }],
      ['permission', { phase: 'decided', outcome: 'selected', optionId: 'custom-option' }],
      ['terminal', { operation: 'kill', outcome: 'killed', terminalId: 'old-term' }],
      ['terminal', { operation: 'exit', outcome: 'exited', terminalId: 'old-term', exitCode: null, signal: 'SIGTERM' }],
      ['filesystem', { operation: 'write', outcome: 'error', path: '/old/path' }],
    ] as const
    let before: unknown
    try {
      const insert = legacy.prepare(
        'INSERT INTO audit (record_id, dsh_session_id, seq, time, kind, payload) VALUES (?, ?, ?, ?, ?, ?)',
      )
      facts.forEach(([kind, data], index) =>
        insert.run(`old-${index}`, id, index + 2, TIME_BASE, kind, JSON.stringify(data)),
      )
      before = legacy.prepare('SELECT record_id, payload FROM audit ORDER BY seq').all()
    } finally {
      legacy.close()
    }
    store = createAcpSidecar({ root })
    const rows = (await store.list(id)).map(auditTimelineRowOf)
    expect(rows).toHaveLength(6)
    expect(rows.filter((row) => matchesDiagnosticView(row, 'technical')).map((row) => row.kind)).toEqual([
      'binding',
      'replay-assessment',
    ])
    expect(rows.find((row) => row.kind === 'permission')?.status).toBe('selected')
    expect(rows.find((row) => row.status === 'stop-requested')?.severity).toBe('info')
    expect(rows.find((row) => row.status === 'exit-unverified')?.severity).toBe('warning')
    expect(rows.find((row) => row.kind === 'filesystem')?.severity).toBe('error')
    await expect(store.readLatestBinding(id)).resolves.toEqual(binding)
    await expect(store.readRecoveryState(id)).resolves.toEqual(healthy)
    const inspection = rawDb()
    try {
      expect(inspection.prepare('SELECT record_id, payload FROM audit ORDER BY seq').all()).toEqual(before)
    } finally {
      inspection.close()
    }
  })

  it('redacts authenticated URLs on new refusals and on reading older activity and audit rows without rewriting them', async () => {
    const id = SessionId('url-in-review')
    const url = 'https://example:private-fixture@example.invalid/@team/a?mail=b@c'
    const safe = 'https://<redacted>@example.invalid/@team/a?mail=b@c'
    const detail = (target: string) => JSON.stringify({ alternative: `Read ${target}` })
    const row = await store.upsertActivity({
      dshSessionId: id,
      ownerDshSessionId: id,
      promptAnchorMessageId: 'first',
      activityId: 'first:decision',
      time: TIME_BASE,
      status: 'completed',
      kind: 'review-decline',
      presentation: `Skip ${url}`,
      rawDetail: detail(url),
    })
    expect(row).toMatchObject({ presentation: `Skip ${safe}`, rawDetail: detail(safe) })
    const asked = createPermissionAskedAudit({
      requestId: 'request',
      agentSessionId: 'agent',
      toolCall: { toolCallId: 'call', title: url, locations: [{ path: url }], rawInput: { url } },
      options: [{ optionId: 'once', kind: 'reject_once', name: `Skip ${url}` }],
    })
    await store.append(id, { kind: 'permission', data: asked })
    await store.dispose()
    const db = rawDb()
    try {
      expect(
        db.prepare('SELECT presentation, raw_detail FROM activity_journal WHERE dsh_session_id=?').get(id),
      ).toEqual({ presentation: `Skip ${safe}`, raw_detail: detail(safe) })
      expect(db.prepare('SELECT payload FROM audit WHERE dsh_session_id=?').get(id)?.payload).not.toContain(
        'private-fixture',
      )
      db.prepare('UPDATE activity_journal SET presentation=?,raw_detail=? WHERE dsh_session_id=?').run(
        `Skip ${url}`,
        detail(url),
        id,
      )
      const legacyAsked = {
        ...asked,
        toolCall: {
          ...asked.toolCall,
          title: url,
          locations: [{ path: url }],
          rawInputSummaryVersion: 4,
          rawInputSummary: JSON.stringify({ url }),
        },
        options: [{ ...asked.options[0], name: `Skip ${url}` }],
      }
      db.prepare('UPDATE audit SET payload=? WHERE dsh_session_id=?').run(JSON.stringify(legacyAsked), id)
      db.prepare(
        "INSERT INTO audit (record_id, dsh_session_id, seq, time, kind, payload) VALUES ('decision', ?, 2, ?, 'permission', ?)",
      ).run(
        id,
        TIME_BASE,
        JSON.stringify({
          phase: 'ai-review-result',
          requestId: 'request',
          reason: `Skip ${url}`,
          alternative: `Read ${url}`,
        }),
      )
    } finally {
      db.close()
    }
    store = createAcpSidecar({ root })
    await expect(store.activitySnapshot(id)).resolves.toMatchObject([
      { presentation: `Skip ${safe}`, rawDetail: detail(safe) },
    ])
    const entries = await store.list(id)
    expect(entries.map((e) => e.data)).toMatchObject([
      {
        requestId: 'request',
        options: [{ optionId: 'once', name: `Skip ${safe}` }],
        toolCall: {
          toolCallId: 'call',
          title: safe,
          locations: [{ path: safe }],
          rawInputHash: asked.toolCall.rawInputHash,
          rawInputSummary: JSON.stringify({ url: safe }),
        },
      },
      { requestId: 'request', reason: 'Skip https://example.invalid', alternative: 'Read https://example.invalid' },
    ])
    const inspection = rawDb()
    try {
      expect(
        inspection.prepare('SELECT presentation FROM activity_journal WHERE dsh_session_id=?').get(id)?.presentation,
      ).toContain('private-fixture')
      expect(inspection.prepare("SELECT payload FROM audit WHERE record_id='decision'").get()?.payload).toContain(
        'private-fixture',
      )
    } finally {
      inspection.close()
    }
  })

  it('stores sanitized review details and explanations, then rechecks old rows before returning a history page', async () => {
    const id = SessionId('history-operation')
    const marker = 'private-fixture-only-value'
    const tokenShapedFixture = 'ghp_' + 'X'.repeat(36)
    const result = {
      phase: 'ai-review-result',
      requestId: 'one',
      attemptId: 'first',
      agentSessionId: 'agent',
      toolCallId: 'call',
      model: 'local/reviewer',
      policyVersion: '1',
      operationHash: 'digest',
      operation: 'execute',
      status: 'high',
      taskScope: 'conflicts',
      durationMs: 17,
      detail: { argv: ['inspect', '--password', marker, 'report.md'], rawPayload: marker },
      prompt: marker,
      env: { NAME: marker },
      reason: `Cannot share credentials. token=${marker}`,
      alternative: `Inspect the local file without ${tokenShapedFixture}.`,
    } as const
    await store.append(id, { kind: 'permission', data: result })
    await store.dispose()
    using db = rawDb()
    const stored = db.prepare('SELECT payload FROM audit WHERE dsh_session_id=?').get(id)?.payload
    expect(String(stored)).not.toContain(tokenShapedFixture)
    expect(String(stored)).not.toMatch(/private-fixture-only-value|rawPayload/)
    expect(JSON.parse(String(stored))).toMatchObject({
      detail: { argv: ['inspect', '--password', '<redacted>', 'report.md'] },
    })
    db.prepare('UPDATE audit SET payload=? WHERE dsh_session_id=?').run(JSON.stringify(result), id)
    store = createAcpSidecar({ root })
    const page = await store.readPermissionHistory(id, projectApprovalReviewPage)
    expect(JSON.stringify(page)).not.toContain(tokenShapedFixture)
    expect(JSON.stringify(page)).not.toMatch(/private-fixture-only-value|rawPayload|operationHash/)
    expect(page.reviews[0]).toMatchObject({
      detail: { argv: ['inspect', '--password', '<redacted>', 'report.md'] },
      reason: expect.stringContaining('Cannot share credentials.'),
      alternative: 'Inspect the local file without <redacted-token>.',
      durationMs: 17,
    })
  })

  it('redacts new and legacy permission inputs across reopen without changing the binding or decision identities', async () => {
    const id = SessionId('cookie-audit')
    const rawInput = {
      headers: [
        ['X-Api-Key', 'api-fixture'],
        { name: 'Authorization', value: 'authorization-fixture' },
        { key: 'Set-Cookie', value: 'sid=cookie-fixture; note=second-fixture' },
        ['Accept', 'text/plain'],
      ],
      path: 'README',
    }
    const asked = createPermissionAskedAudit({
      requestId: 'request',
      agentSessionId: BINDING_A.agentSessionId,
      options: [{ optionId: 'unique-choice', name: 'Allow once', kind: 'allow_once' }],
      toolCall: { toolCallId: 'call', rawInput },
    })
    const healthy = { dshSessionId: id, kind: 'healthy', provider: BINDING_A.provider, updatedAt: TIME_BASE } as const
    await store.append(id, { kind: 'binding', data: BINDING_A })
    await store.writeRecoveryState(healthy)
    await store.append(id, { kind: 'permission', data: asked })
    const binding = await store.readLatestBinding(id)
    await store.dispose()

    const db = rawDb()
    const legacySummary = JSON.stringify(rawInput)
    const v2 = JSON.stringify({ command: "example -H 'Cookie: <redacted> pref=second-fixture' README" })
    try {
      const saved = db.prepare('SELECT payload FROM audit WHERE dsh_session_id = ? AND seq = 2').get(id)
      expect(saved?.payload).toContain('<redacted>')
      expect(saved?.payload).not.toMatch(/cookie-fixture|second-fixture|api-fixture|authorization-fixture/)
      expect(asked.toolCall.rawInputSummaryVersion).toBe(5)
      const insert = db.prepare(
        "INSERT INTO audit (record_id, dsh_session_id, seq, time, kind, payload) VALUES (?, ?, ?, ?, 'permission', ?)",
      )
      const historical = [
        { rawInputSummary: legacySummary },
        { rawInputSummary: legacySummary.slice(0, -3) + '…(+3 chars)' },
        { rawInput },
        { rawInputSummaryVersion: 2, rawInputSummary: v2 },
        { rawInputSummaryVersion: 2, rawInputSummary: v2.slice(0, -1) + '…(+1 chars)' },
        { rawInputSummaryVersion: 2, rawInputSummary: legacySummary },
        { rawInputSummaryVersion: 3, rawInputSummary: legacySummary },
        { rawInputSummaryVersion: 3, rawInputSummary: legacySummary.slice(0, -1) + '…(+1 chars)' },
      ]
      historical.forEach((input, n) => {
        const toolCall = { toolCallId: 'call', rawInputHash: asked.toolCall.rawInputHash, ...input }
        insert.run('legacy-' + n, id, 3 + n, TIME_BASE, JSON.stringify({ ...asked, toolCall }))
      })
    } finally {
      db.close()
    }
    store = createAcpSidecar({ root })
    const { entries } = await store.listPageScan(id, 1, 10, Number.MAX_SAFE_INTEGER)
    expect(entries).toHaveLength(9)
    for (const [n, entry] of entries.entries()) {
      expect(entry.data).toMatchObject({
        requestId: 'request',
        options: [{ optionId: 'unique-choice' }],
        toolCall: { toolCallId: 'call', rawInputHash: asked.toolCall.rawInputHash },
      })
      const detail = auditTimelineRowOf(entry).detail!
      expect(JSON.stringify(entry.data)).not.toMatch(/cookie-fixture|second-fixture|api-fixture|authorization-fixture/)
      expect(detail).not.toMatch(/cookie-fixture|second-fixture|api-fixture|authorization-fixture/)
      if ([2, 5, 8].includes(n)) expect(detail).not.toContain('rawInputSummary')
      else expect(detail).toContain('README')
    }
    await expect(store.readLatestBinding(id)).resolves.toEqual(binding)
    await expect(store.readRecoveryState(id)).resolves.toEqual(healthy)
    const reopenedDb = rawDb()
    try {
      const record = reopenedDb.prepare('SELECT payload FROM audit WHERE record_id = ?').get('legacy-3')
      expect(JSON.parse(String(record?.payload)).toolCall.rawInputSummary).toBe(v2)
    } finally {
      reopenedDb.close()
    }
  })

  it('bounds the optional actual model before opening a dispatch', async () => {
    const id = SessionId('managed-provenance')
    const row = {
      dshSessionId: id,
      key: 'step',
      provider: 'acp-test',
      model: 'dsh-acp:agent-managed',
      state: 'dispatch-uncertain' as const,
      createdAt: TIME_BASE,
      provenance: {
        turn: 1,
        step: 1,
        startSeq: 1,
        endSeq: null,
        anchorMessageId: 'input',
        acceptedMessageIds: ['input'],
        confirmedAgentModel: 'm'.repeat(513),
      },
    }
    await expect(store.beginDispatch(row)).rejects.toThrow('confirmed ACP model')
    expect(await store.readDispatch(id, 'step')).toBeUndefined()
    await store.beginDispatch({ ...row, provenance: { ...row.provenance, confirmedAgentModel: 'model-a' } })
    expect(await store.readDispatch(id, 'step')).toMatchObject({
      state: 'dispatch-uncertain',
      model: row.model,
      provenance: { confirmedAgentModel: 'model-a' },
    })
  })
  it('dispatch uncertainty is durable across reopen and settles idempotently', async () => {
    await store.beginDispatch({
      key: 'step-1',
      dshSessionId: 'sess-dispatch',
      provider: 'acp-devin',
      model: 'm',
      state: 'dispatch-uncertain',
      createdAt: TIME_BASE,
    })
    await store.dispose()
    store = createAcpSidecar({ root, now: () => TIME_BASE + 1 })
    await expect(store.readDispatch(SessionId('sess-dispatch'), 'step-1')).resolves.toMatchObject({
      state: 'dispatch-uncertain',
    })
    await expect(
      store.beginDispatch({
        key: 'step-1',
        dshSessionId: 'sess-dispatch',
        provider: 'acp-devin',
        model: 'm',
        state: 'dispatch-uncertain',
        createdAt: TIME_BASE,
      }),
    ).rejects.toThrow('ACP_RECOVERY_REQUIRED')
    await store.settleDispatch(SessionId('sess-dispatch'), 'step-1')
    await store.settleDispatch(SessionId('sess-dispatch'), 'step-1')
    await expect(store.readDispatch(SessionId('sess-dispatch'), 'step-1')).resolves.toMatchObject({ state: 'settled' })
  })

  it('retains an interrupted approval and its guard across restart and manual reconnect', async () => {
    const id = SessionId('pending-approval')
    await store.append(id, { kind: 'binding', data: BINDING_A })
    await store.beginDispatch({
      key: 'before-approval',
      dshSessionId: id,
      model: 'model-a',
      provider: BINDING_A.provider,
      state: 'dispatch-uncertain',
      createdAt: TIME_BASE,
    })
    await store.append(id, { kind: 'permission', data: permissionData('pending') })
    const approvals = async () => (await store.list(id)).filter((entry) => entry.kind === 'permission')
    const before = await approvals()
    expect(before).toHaveLength(1)
    await store.dispose()
    store = createAcpSidecar({ root, now: () => TIME_BASE + 1 })
    expect(await store.blockUnconfirmedAutoResume(SessionId('another'))).toBe(false)
    const healthy = { dshSessionId: id, kind: 'healthy' as const, provider: BINDING_A.provider, updatedAt: TIME_BASE }
    await store.writeRecoveryState(healthy)
    expect(await store.readRecoveryState(id, 'idle')).toMatchObject({
      kind: 'outcome-unknown',
      cause: 'dispatch-unconfirmed',
      disconnectedDispatchKey: 'before-approval',
      acpSessionId: BINDING_A.agentSessionId,
      updatedAt: TIME_BASE,
    })
    expect(await store.readRecoveryState(id)).toMatchObject(healthy)
    expect(await store.blockUnconfirmedAutoResume(id)).toBe(true)
    const gate = await store.readRecoveryState(id)
    expect(gate).toMatchObject({
      kind: 'outcome-unknown',
      cause: 'dispatch-unconfirmed',
      acpSessionId: BINDING_A.agentSessionId,
      disconnectedDispatchKey: 'before-approval',
    })
    await store.commitOriginalReconnect(id, BINDING_A, gate, 'before-approval', 'resumed')
    expect(await store.readRecoveryState(id, 'idle')).toMatchObject({ ...gate, lastUserAction: 'retry-original' })
    expect(await store.blockUnconfirmedAutoResume(id)).toBe(true)
    expect(await store.readRecoveryState(id)).toMatchObject({ ...gate, lastUserAction: 'retry-original' })
    expect(await store.hasUncertainDispatch(id)).toBe(true)
    expect(await approvals()).toEqual(before)
  })

  it('atomically replaces only the matching disconnect guard and binding generation', async () => {
    const id = SessionId('next-user-input')
    await store.append(id, { kind: 'binding', data: BINDING_A })
    const previous = {
      key: 'previous',
      dshSessionId: id,
      model: 'model-a',
      provider: BINDING_A.provider,
      state: 'dispatch-uncertain' as const,
      createdAt: TIME_BASE,
    }
    const recovery = {
      dshSessionId: id,
      kind: 'outcome-unknown' as const,
      cause: 'transport-disconnected',
      provider: previous.provider,
      acpSessionId: BINDING_A.agentSessionId,
      generation: BINDING_A.generation,
      disconnectedDispatchKey: previous.key,
      imDisconnect: { scope: 'a'.repeat(64), seq: 5, at: TIME_BASE },
      updatedAt: TIME_BASE,
    }
    await store.beginDispatch(previous)
    await store.writeRecoveryState(recovery)
    const next = { ...previous, key: 'next' }
    const editedLaunch = { ...BINDING_A.launchFingerprint, args: ['--verbose'] }
    await expect(
      store.commitVerifiedLaunch(id, BINDING_A, editedLaunch, undefined, 'resumed', 'wrong-key'),
    ).rejects.toThrow()
    const migrated = await store.commitVerifiedLaunch(id, BINDING_A, editedLaunch, undefined, 'resumed', previous.key)
    expect(migrated.bindingEpoch).toBe(BINDING_A.bindingEpoch + 1)
    expect(await store.readDispatch(id, previous.key)).toEqual(previous)
    expect(await store.readRecoveryState(id)).toEqual(recovery)
    expect(await store.list(id)).toContainEqual(
      expect.objectContaining({
        kind: 'replay-assessment',
        data: expect.objectContaining({ method: 'resumed', status: 'not-compared' }),
      }),
    )
    await expect(store.beginDispatch(next, 'outdated')).rejects.toThrow('ACP_RECOVERY_REQUIRED')
    await expect(store.beginDispatch(previous, previous.key)).rejects.toThrow('ACP_RECOVERY_REQUIRED')
    expect(await store.readRecoveryState(id)).toEqual(recovery)
    await store.writeRecoveryState({ ...recovery, generation: BINDING_A.generation + 1 })
    await expect(store.beginDispatch(next, previous.key)).rejects.toThrow('ACP_RECOVERY_REQUIRED')
    expect(await store.readDispatch(id, previous.key)).toMatchObject({ state: 'dispatch-uncertain' })
    await store.writeRecoveryState({ ...recovery, kind: 'reconnect-required', cause: 'auth-required' })
    await expect(store.beginDispatch(next, previous.key)).rejects.toThrow('ACP_RECOVERY_REQUIRED')
    await store.writeRecoveryState({ ...recovery, kind: 'reconnect-required', cause: 'load-failed' })
    await store.beginDispatch(next, previous.key)
    expect(await store.readRecoveryState(id)).toMatchObject({ kind: 'healthy', generation: BINDING_A.generation })
    expect(await store.readDispatch(id, previous.key)).toBeUndefined()
    expect(await store.readDispatch(id, next.key)).toMatchObject({ state: 'dispatch-uncertain' })

    // If the verified continuation loses its lease before the wire, the interrupted
    // turn stays unknown. Its exact receipt and cutoff must survive a sidecar restart.
    await store.dispose()
    store = createAcpSidecar({ root, now: () => TIME_BASE + 1 })
    await store.clearDispatch(id, next.key)
    expect(await store.readDispatch(id, next.key)).toBeUndefined()
    expect(await store.readDispatch(id, previous.key)).toEqual(previous)
    expect(await store.readRecoveryState(id)).toEqual({ ...recovery, kind: 'reconnect-required', cause: 'load-failed' })
    await store.beginDispatch(next, previous.key)
    await store.settleDispatch(id, next.key)
    await store.clearDispatch(id, next.key)
    expect(await store.readDispatch(id, previous.key)).toBeUndefined()
  })

  it('persists profile reinstallation identity across registry refreshes and host restarts', async () => {
    expect(store.syncProfileInstances(['a', 'b']).size).toBe(0)
    store.syncProfileInstances(['b'])
    await store.dispose()
    store = createAcpSidecar({ root })
    const instances = store.syncProfileInstances(['a', 'b'])
    expect(instances.get('a')).toMatch(/^[\da-f-]{36}$/)
    expect(instances.has('b')).toBe(false)
    expect(store.syncProfileInstances(['a', 'b'])).toEqual(instances)
  })

  it('atomically writes explicit healthy recovery with dispatch clearing and rolls both back on delete failure', async () => {
    const recovering = SessionId('atomic-recovery')
    const other = SessionId('atomic-other')
    const prior: AcpRecoveryState = {
      dshSessionId: recovering,
      kind: 'outcome-unknown',
      cause: 'load-failed',
      detail: 'inspect before retry',
      updatedAt: TIME_BASE,
    }
    await store.writeRecoveryState(prior)
    await store.writeRecoveryState({ dshSessionId: other, kind: 'outcome-unknown', updatedAt: TIME_BASE })
    for (const sessionId of [recovering, other])
      await store.beginDispatch({
        key: 'uncertain',
        dshSessionId: sessionId,
        provider: 'acp-devin',
        model: 'm',
        state: 'dispatch-uncertain',
        createdAt: TIME_BASE,
      })
    const triggerDb = rawDb()
    try {
      triggerDb.exec(`CREATE TRIGGER fail_recovery_dispatch_delete BEFORE DELETE ON dispatch_ledger
        WHEN OLD.dsh_session_id = 'atomic-recovery' BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END`)
    } finally {
      triggerDb.close()
    }

    await expect(
      store.writeRecoveryState(
        {
          dshSessionId: recovering,
          kind: 'healthy',
          lastUserAction: 'rebind-blank',
          updatedAt: TIME_BASE + 1,
        },
        { clearDispatch: true },
      ),
    ).rejects.toThrow('injected delete failure')
    await expect(store.readRecoveryState(recovering)).resolves.toEqual(prior)
    await expect(store.readDispatch(recovering, 'uncertain')).resolves.toMatchObject({ state: 'dispatch-uncertain' })
    await expect(store.readRecoveryState(other)).resolves.toMatchObject({ kind: 'outcome-unknown' })
    await expect(store.readDispatch(other, 'uncertain')).resolves.toMatchObject({ state: 'dispatch-uncertain' })
  })

  it('leaves the later dispatch and recovery state untouched when a manual reconnect finishes late', async () => {
    const id = SessionId('late-original-reconnect')
    await store.append(id, { kind: 'binding', data: BINDING_A })
    const prior = await store.readRecoveryState(id)
    const guard = await store.readUncertainDispatchKey(id)
    await store.beginDispatch({
      key: 'now-running',
      dshSessionId: id,
      provider: BINDING_A.provider,
      model: 'm',
      state: 'dispatch-uncertain',
      createdAt: TIME_BASE,
    })
    await expect(store.commitOriginalReconnect(id, BINDING_A, prior, guard, 'loaded')).rejects.toThrow(
      'dispatch changed',
    )
    expect(await store.readRecoveryState(id)).toEqual(prior)
    expect(await store.readUncertainDispatchKey(id)).toBe('now-running')
    expect((await store.list(id)).some((record) => record.kind === 'replay-assessment')).toBe(false)
  })

  it('keeps at most one settled dispatch row per DSH session', async () => {
    for (let index = 0; index < 100; index += 1) {
      const key = `step-${index}`
      await store.beginDispatch({
        key,
        dshSessionId: 'sess-bounded',
        provider: 'acp-devin',
        model: 'm',
        state: 'dispatch-uncertain',
        createdAt: TIME_BASE + index,
      })
      await store.settleDispatch(SessionId('sess-bounded'), key)
    }
    const db = (store as unknown as { db?: { prepare(sql: string): { get(...args: unknown[]): unknown } } }).db
    expect(
      db?.prepare('SELECT COUNT(*) AS n FROM dispatch_ledger WHERE dsh_session_id = ?').get('sess-bounded'),
    ).toEqual({ n: 1 })
  })

  it('recovery state is durable and independent from the audit stream', async () => {
    const state: AcpRecoveryState = {
      dshSessionId: 'sess-1',
      kind: 'outcome-unknown',
      cause: 'prompt-timeout',
      detail: 'remote outcome was not confirmed',
      provider: 'acp-devin',
      acpSessionId: 'agent-session-1',
      generation: 1,
      interruptedTurnId: '3',
      updatedAt: TIME_BASE,
    }
    await store.writeRecoveryState(state)
    await store.dispose()
    store = createAcpSidecar({ root, now: () => TIME_BASE + 1 })
    await expect(store.readRecoveryState(SessionId('sess-1'))).resolves.toEqual(state)
    await expect(store.readRecoveryState(SessionId('missing'))).resolves.toBeUndefined()
  })
  it('recovery schema migrates legacy current-state rows', async () => {
    const legacy = new DatabaseSync(dbFile())
    legacy.exec(
      'CREATE TABLE recovery_states (dsh_session_id TEXT PRIMARY KEY, time INTEGER NOT NULL, payload TEXT NOT NULL) STRICT',
    )
    legacy.close()
    const state: AcpRecoveryState = {
      dshSessionId: 'sess-legacy',
      kind: 'reconnect-required',
      cause: 'load-failed',
      detail: 'retry the original session',
      updatedAt: TIME_BASE + 2,
      lastAttemptAt: TIME_BASE + 2,
      lastUserAction: 'retry-original',
    }
    await store.writeRecoveryState(state)
    await expect(store.readRecoveryState(SessionId('sess-legacy'))).resolves.toEqual(state)
    const inspection = new DatabaseSync(dbFile())
    try {
      const columns = inspection.prepare('PRAGMA table_info(recovery_states)').all() as Array<{ name: string }>
      expect(columns.map((column) => column.name)).toEqual(
        expect.arrayContaining(['last_attempt_at', 'last_user_action']),
      )
    } finally {
      inspection.close()
    }
  })
  it('malformed recovery state fails loudly instead of becoming an empty/healthy read', async () => {
    await store.writeRecoveryState({ dshSessionId: 'sess-1', kind: 'outcome-unknown', updatedAt: TIME_BASE })
    const db = rawDb()
    try {
      db.prepare('UPDATE recovery_states SET payload = ? WHERE dsh_session_id = ?').run('{"kind":', 'sess-1')
    } finally {
      db.close()
    }
    await expect(store.readRecoveryState(SessionId('sess-1'))).rejects.toThrow('local recovery history is damaged')
  })
  it('append 落库：list 逐行重建 v2 envelope（schemaVersion/recordId/seq/time/kind/dshSessionId/acp*/payload 逐字段）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', data: BINDING_A })
    const lines = await readEnvelopes('sess-1')
    expect(lines).toHaveLength(1)
    const line = lines[0]
    expect(line?.schemaVersion).toBe(ACP_SIDECAR_SCHEMA_VERSION)
    expect(line?.kind).toBe('binding')
    expect(line?.time).toBe(TIME_BASE + 1) // time 缺省由 store 时钟补齐
    expect(line?.seq).toBe(1)
    expect(line?.recordId).toMatch(/^h:[0-9a-f]{16}$/)
    expect(line?.dshSessionId).toBe('sess-1')
    // binding 的 acp 身份自 payload 推导（恒有）
    expect(line?.acpProviderId).toBe('acp-devin')
    expect(line?.acpSessionId).toBe('agent-session-1')
    expect(line?.payload).toEqual(BINDING_A)
  })

  it('permission envelope：asked/decided 均推导 acpSessionId；decided 的 recordId = decided:<agentSessionId>:<toolCallId>:<requestId>（去重键）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 1, data: permissionData('req-1') })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 2, data: decidedData('req-1') })
    const [asked, decided] = await readEnvelopes('sess-1')
    expect(asked?.seq).toBe(1)
    expect(asked?.acpSessionId).toBe('agent-session-1')
    expect(asked && 'acpProviderId' in asked).toBe(false) // asked 载荷无 provider，如实缺省
    expect(decided?.seq).toBe(2)
    expect(decided?.recordId).toBe('decided:agent-session-1:tc-1:req-1')
    expect(decided?.acpSessionId).toBe('agent-session-1') // decided 载荷也带 ACP 身份
    expect(decided?.payload).toEqual(decidedData('req-1'))
  })

  it('旧 permission JSON 缺少集合计数字段仍可 list/export，且不把旧记录伪装成完整集合', async () => {
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 1, data: permissionData('legacy-req') })
    const db = rawDb()
    try {
      const row = db.prepare('SELECT payload FROM audit WHERE dsh_session_id = ?').get('sess-1') as { payload: string }
      const payload = JSON.parse(row.payload) as Record<string, unknown>
      delete payload.optionCount
      delete payload.omittedOptionCount
      delete payload.locationCount
      delete payload.omittedLocationCount
      db.prepare('UPDATE audit SET payload = ? WHERE dsh_session_id = ?').run(JSON.stringify(payload), 'sess-1')
    } finally {
      db.close()
    }
    const listed = await store.list(SessionId('sess-1'))
    const asked = listed[0]?.data as AcpPermissionAuditData
    expect(asked).not.toHaveProperty('optionCount')
    expect(asked).not.toHaveProperty('omittedOptionCount')
    const exported = (await readEnvelopes('sess-1'))[0]
    expect(exported?.payload).not.toHaveProperty('optionCount')
    expect(exported?.payload).not.toHaveProperty('omittedOptionCount')
  })

  it('显式 time 原样保留（permissions 桥注入时钟的确定性路径）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 42, data: permissionData('req-1') })
    const line = (await readEnvelopes('sess-1'))[0]
    expect(line?.time).toBe(42)
    expect(line?.kind).toBe('permission')
  })

  it('seq per session 单调递增（连续 append 1..N）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 1, data: BINDING_A })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 2, data: permissionData('req-1') })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 3, data: decidedData('req-1') })
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 4, data: BINDING_B })
    expect((await readEnvelopes('sess-1')).map((line) => line.seq)).toEqual([1, 2, 3, 4])
  })

  it('recordId 稳定唯一：内容哈希派生，同 session 内撞名追加 -2 序号', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 10, data: BINDING_A })
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 10, data: BINDING_A }) // 逐字节相同 → 撞名
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 11, data: BINDING_A })
    const ids = (await readEnvelopes('sess-1')).map((line) => line.recordId)
    expect(ids[0]).toMatch(/^h:[0-9a-f]{16}$/)
    expect(ids[1]).toBe(`${ids[0]}-2`)
    expect(ids[2]).not.toBe(ids[0])
    expect(new Set(ids).size).toBe(3)
  })

  it('list 按追加序返回全部合法 entry（统一读取模型：kind/time/data 访问器不变 + envelope 字段）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', data: BINDING_A })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 50, data: permissionData('req-1') })
    await store.append(SessionId('sess-1'), { kind: 'binding', data: BINDING_B })
    const entries = await store.list(SessionId('sess-1'))
    expect(entries.map((entry) => entry.kind)).toEqual(['binding', 'permission', 'binding'])
    expect(entries.map((entry) => entry.time)).toEqual([TIME_BASE + 1, 50, TIME_BASE + 2])
    expect(entries.map((entry) => entry.schemaVersion)).toEqual([2, 2, 2])
    expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3])
    expect(entries[1]?.data).toEqual(permissionData('req-1'))
    expect(entries[0]?.dshSessionId).toBe('sess-1')
    expect(typeof entries[0]?.recordId).toBe('string')
  })

  it('按会话内序号稳定分页且不串入其他会话', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 1, data: BINDING_A })
    await store.append(SessionId('sess-2'), { kind: 'binding', time: 2, data: BINDING_A })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 3, data: permissionData('req-1') })
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 4, data: BINDING_B })

    const id = SessionId('sess-1')
    const head = await store.auditHead(id)
    const first = await store.listPageScan(id, 0, 2, head)
    const second = await store.listPageScan(id, first.scannedThrough, 2, head)
    expect(first.entries.map((entry) => entry.seq)).toEqual([1, 2])
    expect(second.entries.map((entry) => entry.seq)).toEqual([3])
    expect([...first.entries, ...second.entries].every((entry) => entry.dshSessionId === id)).toBe(true)
    await expect(store.listPageScan(id, -1, 2, head)).rejects.toThrow('cursor')
    await expect(store.listPageScan(id, 0, 101, head)).rejects.toThrow('page size')
  })

  it('readLatestBinding 返回最新一条 binding（ok 臂：含落库 time）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 10, data: BINDING_A })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 20, data: permissionData('req-1') })
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 30, data: BINDING_B })
    const lookup = await store.readLatestBinding(SessionId('sess-1'))
    expect(lookup?.status).toBe('ok')
    const record = lookup?.status === 'ok' ? lookup.binding : undefined
    expect(record?.time).toBe(30)
    expect(record?.provider).toBe('acp-devin')
    expect(record?.agentSessionId).toBe('agent-session-2')
    // permission entry 不干扰 binding 读取
    expect((await latestBinding('sess-1'))?.agentSessionId).toBe('agent-session-2')
  })

  it('不同 sessionId 各自独立行集（共享单库；目录不出现按 session 分文件）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', data: BINDING_A })
    await store.append(SessionId('sess-2'), { kind: 'binding', data: BINDING_B })
    expect((await latestBinding('sess-1'))?.agentSessionId).toBe('agent-session-1')
    expect((await latestBinding('sess-2'))?.agentSessionId).toBe('agent-session-2')
    expect((await store.list(SessionId('sess-1'))).map((entry) => entry.dshSessionId)).toEqual(['sess-1'])
    // 单库形态：目录里只有 sidecar.sqlite 及其 WAL 旁生，没有 per-session .jsonl
    for (const name of fs.readdirSync(root)) {
      expect(name.startsWith(ACP_SIDECAR_DB_FILENAME)).toBe(true)
    }
    expect(fs.existsSync(dbFile())).toBe(true)
  })

  it('库不存在：readLatestBinding → undefined，list → []，且不建库（读路径零副作用）', async () => {
    expect(await store.readLatestBinding(SessionId('ghost'))).toBeUndefined()
    expect(await store.list(SessionId('ghost'))).toEqual([])
    expect(fs.existsSync(dbFile())).toBe(false)
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('append 成功后目录无临时文件/旁生隔离文件残留（无 .tmp/.jsonl/.corrupt-*）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', data: BINDING_A })
    await store.append(SessionId('sess-1'), { kind: 'binding', data: BINDING_B })
    const names = fs.readdirSync(root)
    expect(
      names.every(
        (name) =>
          name === ACP_SIDECAR_DB_FILENAME ||
          name === `${ACP_SIDECAR_DB_FILENAME}-wal` ||
          name === `${ACP_SIDECAR_DB_FILENAME}-shm`,
      ),
    ).toBe(true)
  })

  it('同一 sessionId 并发 append 全部完好落库：seq 独占 1..N 不交错（同步路径天然串行）', async () => {
    const count = 20
    await Promise.all(
      Array.from({ length: count }, (_, index) =>
        store.append(SessionId('sess-1'), {
          kind: 'permission',
          time: index,
          data: permissionData(`req-${String(index)}`),
        }),
      ),
    )
    const lines = await readEnvelopes('sess-1')
    expect(lines).toHaveLength(count)
    const times = lines.map((line) => line.time).sort((a, b) => a - b)
    expect(times).toEqual(Array.from({ length: count }, (_, index) => index))
    expect(lines.map((line) => line.seq).sort((a, b) => a - b)).toEqual(
      Array.from({ length: count }, (_, index) => index + 1),
    )
    expect(new Set(lines.map((line) => line.recordId)).size).toBe(count)
  })
})

describe(' binding 语义门槛（readLatestBinding 三态）', () => {
  it('目录 fork 仅凭精确父绑定与持久 intent 保留历史，普通 append 仍拒绝', async () => {
    const id = SessionId('sess-directory-fork')
    const next = bindingData({
      agentSessionId: 'forked-session',
      canonicalCwd: '/tmp/checkout',
      generation: 2,
      bindingEpoch: 2,
      establishedAt: TIME_BASE + 1,
    })
    const sourceIntent = {
      bindingKey: modeIntentBindingKey(BINDING_A),
      optionId: 'model',
      target: 'b',
      confirmed: true,
    }
    await store.changeManagedModelIntent(id, sourceIntent)
    await store.append(id, { kind: 'binding', data: BINDING_A })
    await expect(store.append(id, { kind: 'binding', data: next })).rejects.toThrow('continuity anchors')
    await expect(store.commitDirectoryFork(id, BINDING_A, next)).rejects.toThrow('durable intent')
    await store.writeRecoveryState({
      dshSessionId: id,
      kind: 'outcome-unknown',
      cause: 'fork-intent',
      provider: BINDING_A.provider,
      acpSessionId: BINDING_A.agentSessionId,
      generation: BINDING_A.generation,
      updatedAt: TIME_BASE,
    })
    await expect(store.commitDirectoryFork(id, { ...BINDING_A, dshCommittedSeq: 9 }, next)).rejects.toThrow(
      'parent changed',
    )
    for (const invalid of [
      { ...next, historyBaseSeq: 8 },
      { ...next, committedPromptOrdinal: 1 },
      { ...next, bindingEpoch: 1 },
      { ...next, canonicalCwd: BINDING_A.canonicalCwd },
      { ...next, launchFingerprint: { ...next.launchFingerprint, args: ['changed'] } },
    ])
      await expect(store.commitDirectoryFork(id, BINDING_A, invalid)).rejects.toThrow('parent continuity')
    expect(await store.list(id)).toHaveLength(1)
    for (const failurePoint of [
      "audit WHEN NEW.kind = 'session-fork'",
      "recovery_states WHEN json_extract(NEW.payload, '$.kind') = 'healthy'",
    ]) {
      const db = rawDb()
      try {
        db.exec(
          `CREATE TRIGGER fail_fork BEFORE INSERT ON ${failurePoint} BEGIN SELECT RAISE(ABORT, 'fork write failed'); END`,
        )
        await expect(store.commitDirectoryFork(id, BINDING_A, next)).rejects.toThrow('fork write failed')
        // A new reader sees the complete parent generation if either of the later writes failed.
        const reader = createAcpSidecar({ root })
        extraStores.push(reader)
        expect(await reader.readLatestBinding(id)).toMatchObject({ status: 'ok', binding: BINDING_A })
        expect(await reader.readRecoveryState(id)).toMatchObject({
          cause: 'fork-intent',
          acpSessionId: BINDING_A.agentSessionId,
        })
        expect((await reader.list(id)).map((entry) => entry.kind)).toEqual(['binding'])
        db.exec('DROP TRIGGER fail_fork')
      } finally {
        db.close()
      }
    }
    expect(await store.readManagedModelIntent(id)).toMatchObject(sourceIntent)
    await store.commitDirectoryFork(id, BINDING_A, next, { id: 'model', value: 'a' })
    expect(await store.readManagedModelIntent(id)).toMatchObject({
      ...sourceIntent,
      bindingKey: modeIntentBindingKey(next),
      confirmed: false,
    })
    expect(await latestBinding(id)).toMatchObject(next)
    expect(await store.readRecoveryState(id)).toMatchObject({
      kind: 'healthy',
      acpSessionId: next.agentSessionId,
      generation: 2,
    })
    expect((await store.list(id)).map((entry) => entry.kind)).toEqual(['binding', 'binding', 'session-fork'])
    await expect(store.commitDirectoryFork(id, BINDING_A, next)).rejects.toThrow('parent changed')
  })

  it('已有合法 binding 时拒绝畸形覆盖，索引与 audit 同事务保持不变', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 10, data: BINDING_A })
    await expect(
      store.append(SessionId('sess-1'), {
        kind: 'binding',
        time: 20,
        data: { provider: 'acp-devin', agentSessionId: 'agent-session-9' } as unknown as AcpBindingData,
      }),
    ).rejects.toThrow('invalid binding')
    expect((await latestBinding('sess-1'))?.agentSessionId).toBe('agent-session-1')
    expect(await readEnvelopes('sess-1')).toHaveLength(1)
  })

  it('跨 provider、同代换 Agent session、generation 跳跃均拒绝且不污染原 binding', async () => {
    await store.append(SessionId('sess-cas'), { kind: 'binding', time: 10, data: BINDING_A })
    const invalid = [
      bindingData({ provider: 'acp-codex', profileId: 'codex' }),
      bindingData({ agentSessionId: 'other-session' }),
      bindingData({ agentSessionId: 'future-session', generation: 3, historyBaseSeq: 8, establishedAt: TIME_BASE + 1 }),
    ]
    for (const [index, data] of invalid.entries()) {
      await expect(store.append(SessionId('sess-cas'), { kind: 'binding', time: 20 + index, data })).rejects.toThrow()
    }
    expect((await latestBinding('sess-cas'))?.agentSessionId).toBe(BINDING_A.agentSessionId)
    expect(await readEnvelopes('sess-cas')).toHaveLength(1)
  })

  it('语义门槛逐字段钉版：删任一必填字段即 outdated', async () => {
    const required = [
      'provider',
      'agentSessionId',
      'profileId',
      'canonicalCwd',
      'launchFingerprint',
      'agent',
      'protocolVersion',
      'capabilityHash',
      'configHash',
      'generation',
      'historyBaseSeq',
      'establishedAt',
      'dshCommittedSeq',
    ] as const
    for (const field of required) {
      const payload: Record<string, unknown> = { ...BINDING_A }
      delete payload[field]
      const id = `sess-miss-${field}`
      await store.append(SessionId(id), { kind: 'binding', time: 10, data: payload as unknown as AcpBindingData })
      expect(await store.readLatestBinding(SessionId(id)), `missing ${field}`).toEqual({ status: 'outdated' })
    }
  })

  it('字段形态违例即 outdated（generation 非正整数 / envKeys 含非字符串 / configHash 空串等）', async () => {
    const badPayloads: Record<string, unknown>[] = [
      { ...BINDING_A, generation: 0 },
      { ...BINDING_A, generation: 1.5 },
      { ...BINDING_A, historyBaseSeq: -1 },
      { ...BINDING_A, dshCommittedSeq: -1 },
      { ...BINDING_A, protocolVersion: Number.NaN },
      { ...BINDING_A, capabilityHash: '' },
      { ...BINDING_A, launchFingerprint: { command: 'mock-agent', args: ['--serve'], envKeys: ['OK', 42] } },
      { ...BINDING_A, launchFingerprint: { command: '', args: [], envKeys: [] } },
      { ...BINDING_A, agent: { name: 42 } },
    ]
    for (const [index, payload] of badPayloads.entries()) {
      const id = `sess-bad-${String(index)}`
      await store.append(SessionId(id), { kind: 'binding', time: 10, data: payload as unknown as AcpBindingData })
      expect(await store.readLatestBinding(SessionId(id)), JSON.stringify(payload)).toEqual({ status: 'outdated' })
    }
  })

  it('audit 表的游离非法行不参与 binding 判定（bindings 索引独立；坏行跳过 + warn）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 10, data: BINDING_A })
    // 经第二个连接直插一行 kind=binding 但 payload 非 JSON 的游离 audit 行
    //（模拟库外篡改/旧版残留——bindings 索引不受影响，list 跳过 + warn）
    const raw = rawDb()
    raw
      .prepare('INSERT INTO audit (record_id, dsh_session_id, seq, time, kind, payload) VALUES (?, ?, ?, ?, ?, ?)')
      .run('r-bad', 'sess-1', 99, 20, 'binding', 'not-json{')
    raw.close()
    const lookup = await store.readLatestBinding(SessionId('sess-1'))
    expect(lookup?.status).toBe('ok')
    expect(lookup?.status === 'ok' && lookup.binding.agentSessionId).toBe('agent-session-1')
    const entries = await store.list(SessionId('sess-1'))
    expect(entries).toHaveLength(1)
    expect(warns.some((message) => message.includes('skipped 1 malformed audit row(s)'))).toBe(true)
  })

  it('纯 permission 行集（无 binding 行）→ undefined（与 outdated 明确区分）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 1, data: permissionData('req-1') })
    expect(await store.readLatestBinding(SessionId('sess-1'))).toBeUndefined()
  })
})

describe('degradation kind', () => {
  it('append/list 往返：payload 原样读回、acp 身份字段不编造、不参与 decided 去重', async () => {
    await store.append(SessionId('sess-1'), {
      kind: 'degradation',
      time: 1,
      data: {
        code: 'unsupported-tool-content',
        toolCallId: 'tc-1',
        items: [
          { type: 'image', reason: 'v1 无附件 seam，字节不落盘', originalSize: 128 },
          { type: 'diff', reason: '摘要落盘，预览超界截断', originalSize: 9_999 },
        ],
        keptPreviewChars: 4_096,
        truncated: true,
      },
    })
    await store.append(SessionId('sess-1'), {
      kind: 'degradation',
      time: 2,
      data: {
        code: 'unsupported-chunk-content',
        items: [{ type: 'image', reason: '消息 chunk 的非文本块仍不翻译' }],
        keptPreviewChars: 0,
        truncated: false,
      },
    })
    const entries = await store.list(SessionId('sess-1'))
    expect(entries.map((entry) => entry.kind)).toEqual(['degradation', 'degradation'])
    expect(entries[0]?.data).toEqual({
      code: 'unsupported-tool-content',
      toolCallId: 'tc-1',
      items: [
        { type: 'image', reason: 'v1 无附件 seam，字节不落盘', originalSize: 128 },
        { type: 'diff', reason: '摘要落盘，预览超界截断', originalSize: 9_999 },
      ],
      keptPreviewChars: 4_096,
      truncated: true,
    })
    expect(entries[1]?.data).toEqual({
      code: 'unsupported-chunk-content',
      items: [{ type: 'image', reason: '消息 chunk 的非文本块仍不翻译' }],
      keptPreviewChars: 0,
      truncated: false,
    })
    const [first] = await readEnvelopes('sess-1')
    // degradation payload 无 acp 身份可推导（恒缺省，不编造）
    expect(first && 'acpProviderId' in first).toBe(false)
    expect(first && 'acpSessionId' in first).toBe(false)
    expect(await store.readLatestBinding(SessionId('sess-1'))).toBeUndefined()
  })
})

describe('reconciliation kind', () => {
  it('append/list 往返：acpSessionId 在场时推导到 envelope，acpProviderId 不编造', async () => {
    await store.append(SessionId('sess-1'), {
      kind: 'reconciliation',
      time: 1,
      data: {
        cause: 'replay-diverged',
        detail: 'first divergence at index 2',
        acpSessionId: 'agent-session-1',
        generation: 1,
      },
    })
    await store.append(SessionId('sess-1'), {
      kind: 'reconciliation',
      time: 2,
      data: { cause: 'binding-missing' },
    })
    const entries = await store.list(SessionId('sess-1'))
    expect(entries.map((entry) => entry.kind)).toEqual(['reconciliation', 'reconciliation'])
    expect(entries[0]?.data).toEqual({
      cause: 'replay-diverged',
      detail: 'first divergence at index 2',
      acpSessionId: 'agent-session-1',
      generation: 1,
    })
    expect(entries[1]?.data).toEqual({ cause: 'binding-missing' })
    const [first, second] = await readEnvelopes('sess-1')
    expect(first?.acpSessionId).toBe('agent-session-1')
    expect(first && 'acpProviderId' in first).toBe(false)
    expect(second && 'acpSessionId' in second).toBe(false) // 无 acpSessionId 可推导，如实缺省
    // reconciliation 不参与 decided 去重，也不进 binding 索引
    expect(await store.readLatestBinding(SessionId('sess-1'))).toBeUndefined()
  })
})

describe('permission decided 重连重放去重（/ dedupe_key）', () => {
  it('replays only confirmed withdrawals after the final audit insert fails and the sidecar restarts', async () => {
    const sid = SessionId('work')
    const owner = {}
    const stop = new AbortController()
    let withdraw = false
    const handle = createAcpNativePermissionHandler({
      getAgent: () => owner,
      permissionProfile: 'devin',
      riskReviewer: {
        actor: 'devin' as const,
        actorProfileId: 'devin',
        reviewProfileId: 'devin',
        agent: 'devin',
        model: 'swe-2-high',
        policyVersion: 'v1',
        review: async () => ({ risk: 'not_high', authorization: 'within_scope', reason: 'Read only' }),
      },
      audit: {
        append: async (record) => {
          await store.append(sid, record)
          if (withdraw && record.data.phase === 'decided') stop.abort()
        },
      },
    })
    const request = {
      sessionId: 'main',
      toolCall: { toolCallId: 'read-1', kind: 'read' as const },
      options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' as const }],
    }
    // An earlier request with exactly the same Agent and tool-call ID really was allowed.
    await expect(handle(request)).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    const db = rawDb()
    try {
      db.exec(`CREATE TRIGGER fail_withdrawal BEFORE INSERT ON audit
        WHEN NEW.kind = 'permission' AND json_extract(NEW.payload, '$.phase') = 'decision-withdrawn'
        BEGIN SELECT RAISE(ABORT, 'private error detail'); END`)
      withdraw = true
      const response = await handle(request, stop.signal)
      expect(response).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(warns).toContain('dsh-acp: failed to reconcile the permission withdrawal journal')
      await expect(store.listPageScan(sid, 0, 10, Number.MAX_SAFE_INTEGER)).rejects.toThrow(
        'ACP_PERMISSION_AUDIT_UNAVAILABLE',
      )
      expect(await store.list(SessionId('other-session'))).toEqual([])
      const pending = db.prepare('SELECT request_id, time FROM pending_permission_withdrawals').all()
      expect(pending).toHaveLength(1)
      await store.dispose()
      db.exec('DROP TRIGGER fail_withdrawal')
      store = createAcpSidecar({ root })
      // Any ordinary startup read opens SQLite and replays the journal before the audit UI asks for it.
      await store.readLatestBinding(sid)
      expect(db.prepare('SELECT request_id FROM pending_permission_withdrawals').all()).toEqual([])
      const entries = await store.list(sid)
      const withdrawal = entries.at(-1)!
      expect(withdrawal).toMatchObject({
        time: pending[0]!.time,
        data: { phase: 'decision-withdrawn', requestId: pending[0]!.request_id, outcome: response.outcome.outcome },
      })
      const selected = entries.filter((e) => e.kind === 'permission' && e.data.phase === 'decided')
      expect(selected).toHaveLength(2)
      expect(selected[0]).not.toMatchObject({ data: { requestId: pending[0]!.request_id } })
      expect(selected[1]).toMatchObject({ data: { requestId: pending[0]!.request_id, decisionVia: 'devin-ai' } })
      expect(entries.slice(-2).map(auditTimelineRowOf)).toMatchObject([
        { summaryCode: 'permission.ai-decided', status: 'allow_once' },
        { summaryCode: 'permission.decision-withdrawn', status: 'cancelled' },
      ])
      if (withdrawal.kind !== 'permission') throw new Error('expected a permission withdrawal')
      await store.append(sid, { kind: 'permission', data: withdrawal.data })
      expect(await store.list(sid)).toEqual(entries)
    } finally {
      db.close()
    }
  })

  it.each(['allow-once', 'deny-once', 'not-applicable', 'failed', 'cancelled'] as const)(
    'reconciles a Codex withdrawal only for a concrete decision (%s)',
    async (decision) => {
      const sid = SessionId('form-session')
      const scope = { agentSessionId: 'agent:one', toolCallId: 'call:two', requestId: 'form-1' }
      const form = {
        kind: 'permission',
        data: { phase: 'elicitation-policy', ...scope, toolName: 'read', decision },
      } as const
      const withdrawal = {
        kind: 'permission',
        data: { phase: 'decision-withdrawn', ...scope, outcome: 'cancelled' },
      } as const
      await store.append(sid, form)
      for (const change of [{ agentSessionId: 'other' }, { toolCallId: 'other' }, { requestId: 'other' }])
        await store.append(sid, { kind: 'permission', data: { ...withdrawal.data, ...change } })
      await store.append(SessionId('other-session'), withdrawal)
      expect(await store.list(SessionId('other-session'))).toEqual([])
      expect(await store.list(sid)).toHaveLength(1)
      await store.append(sid, withdrawal)
      await store.dispose()
      store = createAcpSidecar({ root })
      const records = await store.list(sid)
      expect(records.map((r) => r.data)).toEqual(
        decision === 'allow-once' || decision === 'deny-once' ? [form.data, withdrawal.data] : [form.data],
      )
      await store.append(sid, withdrawal)
      expect(await store.list(sid)).toEqual(records)
    },
  )

  it('retains withdrawals across live sidecars when even the journal is unwritable and skips cleared history', async () => {
    await store.dispose()
    const uncommittedWithdrawals = new UncommittedWithdrawals()
    store = createAcpSidecar({ root, uncommittedWithdrawals })
    const next = createAcpSidecar({ root, uncommittedWithdrawals })
    extraStores.push(next)
    const kept = SessionId('kept')
    const cleared = SessionId('cleared')
    const withdrawal = {
      phase: 'decision-withdrawn',
      requestId: 'one',
      agentSessionId: 'agent-session-1',
      toolCallId: 'tc-1',
      outcome: 'cancelled',
    } as const
    for (const id of [kept, cleared]) await store.append(id, { kind: 'permission', data: decidedData('one') })
    await next.readLatestBinding(kept)
    const db = rawDb()
    try {
      db.exec(`CREATE TRIGGER fail_journal BEFORE INSERT ON pending_permission_withdrawals
        BEGIN SELECT RAISE(ABORT, 'private journal detail'); END`)
      for (const id of [kept, cleared]) {
        await expect(store.append(id, { kind: 'permission', time: 21, data: withdrawal })).rejects.toThrow(
          'ACP_PERMISSION_AUDIT_UNAVAILABLE',
        )
      }
      await expect(next.auditHead(kept)).rejects.toThrow('ACP_PERMISSION_AUDIT_UNAVAILABLE')
      expect(await next.auditHead(SessionId('unaffected'))).toBe(0)
      await expect(store.dispose()).rejects.toThrow('ACP_PERMISSION_AUDIT_UNAVAILABLE')
      await expect(next.dispose()).rejects.toThrow('ACP_PERMISSION_AUDIT_UNAVAILABLE')
      db.prepare('DELETE FROM audit WHERE dsh_session_id = ?').run(cleared)
      db.exec('DROP TRIGGER fail_journal')
      await uncommittedWithdrawals.close()
      store = createAcpSidecar({ root })
      expect(await store.list(kept)).toMatchObject([
        { data: { phase: 'decided', outcome: 'selected' } },
        { time: 21, data: withdrawal },
      ])
      expect(await store.list(cleared)).toEqual([])
    } finally {
      db.close()
    }
  })

  it('persists independently correlated AI attempts and projects their phases after reopening', async () => {
    const sid = SessionId('member-1')
    const attempt = {
      requestId: 'one',
      attemptId: 'attempt-1',
      agentSessionId: 'external-member',
      toolCallId: 'call',
      model: 'swe-2-high',
      policyVersion: 'v1',
      operationHash: 'operation-digest',
    }
    const start = { ...attempt, phase: 'ai-review-started' } as const
    const result = {
      ...attempt,
      phase: 'ai-review-result',
      status: 'high',
      reason: 'Sharing a private document',
      durationMs: 1000,
    } as const
    for (const data of [start, start, result, result, { ...start, attemptId: 'attempt-2' }]) {
      await store.append(sid, { kind: 'permission', data })
    }
    await store.dispose()
    store = createAcpSidecar({ root })
    const entries = await store.list(sid)
    expect(entries.map((e) => e.data)).toEqual([start, result, { ...start, attemptId: 'attempt-2' }])
    expect(entries.map(auditTimelineRowOf)).toMatchObject([
      { summaryCode: 'permission.ai-review-started', subject: 'swe-2-high', status: null },
      { summaryCode: 'permission.ai-review-result', status: 'high', severity: 'warning' },
      { summaryCode: 'permission.ai-review-started', status: null },
    ])
  })

  it('同 requestId 的 decided 第二次落库被跳过（行集不变，append 正常 resolve）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 1, data: permissionData('req-1') })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 2, data: decidedData('req-1') })
    // 重连重放：同 requestId 的 decided 再写一次
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 3, data: decidedData('req-1') })
    const lines = await readEnvelopes('sess-1')
    expect(lines).toHaveLength(2)
    expect(lines.map((line) => line.seq)).toEqual([1, 2])
  })

  it('不同 requestId 的 decided 照常落库；asked 不去重（重放是真实事件，审计如实各落一条）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 1, data: decidedData('req-1') })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 2, data: decidedData('req-2') })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 3, data: permissionData('req-1') })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 4, data: permissionData('req-1') })
    const entries = await store.list(SessionId('sess-1'))
    const permissions = entries.filter((entry) => entry.kind === 'permission')
    expect(permissions.map((entry) => entry.data.phase)).toEqual(['decided', 'decided', 'asked', 'asked'])
    const ids = (await readEnvelopes('sess-1')).map((line) => line.recordId)
    expect(ids.slice(0, 2)).toEqual(['decided:agent-session-1:tc-1:req-1', 'decided:agent-session-1:tc-1:req-2'])
    expect(ids[2]).toMatch(/^h:/)
    expect(ids[3]).toMatch(/^h:/)
    expect(ids[2]).not.toBe(ids[3])
  })

  it('去重键三分量：同 requestId 但不同 toolCallId 的 decided 不被去重（不同决定）', async () => {
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 1, data: decidedData('req-1') })
    await store.append(SessionId('sess-1'), {
      kind: 'permission',
      time: 2,
      data: createPermissionDecidedAudit({
        requestId: 'req-1',
        agentSessionId: 'agent-session-1',
        toolCallId: 'tc-2', // 同 requestId 不同 tool call——不是同一决定的重放
        outcome: 'cancelled',
        note: 'cancelled',
      }),
    })
    expect(await readEnvelopes('sess-1')).toHaveLength(2)
  })

  it('去重键缺分量的 decided 不参与去重（无法证明同一决定，宁多落一条也不丢审计）', async () => {
    const { agentSessionId: _a, toolCallId: _t, ...legacy } = decidedData('req-9')
    const data = legacy as unknown as AcpPermissionAuditData
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 1, data })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 2, data })
    const lines = await readEnvelopes('sess-1')
    expect(lines).toHaveLength(2)
    // recordId 退化为内容哈希（无 decided: 前缀键可派生）
    expect(lines.every((line) => line.recordId.startsWith('h:'))).toBe(true)
  })

  it('去重键按 session 维度隔离：另一 session 的同键 decided 照常落库', async () => {
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 1, data: decidedData('req-1') })
    await store.append(SessionId('sess-2'), { kind: 'permission', time: 2, data: decidedData('req-1') })
    expect(await readEnvelopes('sess-1')).toHaveLength(1)
    expect(await readEnvelopes('sess-2')).toHaveLength(1)
  })

  it('双 Sidecar 连接的 stale seq 不吞 distinct decided，重放仍只持久化一次', async () => {
    const second = createAcpSidecar({ root })
    extraStores.push(second)
    // 第二个连接把本地 next seq 缓存为 2。
    await second.append(SessionId('sess-shared'), { kind: 'permission', time: 1, data: permissionData('asked-second') })
    // 首个连接占用 seq=2；第二连接随后写 decided 时必须重新读取 DB head。
    await store.append(SessionId('sess-shared'), { kind: 'permission', time: 2, data: permissionData('asked-first') })
    await second.append(SessionId('sess-shared'), { kind: 'permission', time: 3, data: decidedData('decision-1') })
    expect(
      (await readEnvelopes('sess-shared')).some((entry) => {
        if (entry.kind !== 'permission') return false
        const payload = entry.payload as AcpPermissionAuditData
        return payload.phase === 'decided' && payload.requestId === 'decision-1'
      }),
    ).toBe(true)
    // 不同连接的相同决定是幂等重放；另一个决定照常落库。
    await store.append(SessionId('sess-shared'), { kind: 'permission', time: 4, data: decidedData('decision-1') })
    await store.append(SessionId('sess-shared'), { kind: 'permission', time: 5, data: decidedData('decision-2') })

    const entries = (await readEnvelopes('sess-shared')).filter((entry) => entry.kind === 'permission')
    expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4])
    expect(
      entries.flatMap((entry) => {
        const payload = entry.payload as AcpPermissionAuditData
        return payload.phase === 'decided' ? [payload.requestId] : []
      }),
    ).toEqual(['decision-1', 'decision-2'])
  })

  it('permission 序号分配保留同连接 pending audit 的 reservation', async () => {
    await store.append(SessionId('sess-queued'), { kind: 'binding', time: 1, data: BINDING_A })
    await store.append(SessionId('sess-queued'), {
      kind: 'reconciliation',
      time: 2,
      data: { cause: 'binding-missing' },
    })
    await store.append(SessionId('sess-queued'), { kind: 'permission', time: 3, data: decidedData('queued-mix') })
    await store.flush()

    const rows = await readEnvelopes('sess-queued')
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3])
    expect(rows.map((row) => row.kind)).toEqual(['binding', 'reconciliation', 'permission'])
  })
})

describe('行级容错与库级 fail loud（坏行/隔离概念删除后的等价门槛）', () => {
  it('直插 SQL 的非法 audit 行：跳过并 warn 计数；合法行照常读出', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 10, data: BINDING_A })
    const raw = rawDb()
    const insert = raw.prepare(
      'INSERT INTO audit (record_id, dsh_session_id, seq, time, kind, payload) VALUES (?, ?, ?, ?, ?, ?)',
    )
    insert.run('r-bad-1', 'sess-1', 90, 1, 'unknown-kind', '{}') // 未知 kind
    insert.run('r-bad-2', 'sess-1', 91, 1, 'binding', 'not-json{') // 坏 JSON
    insert.run('r-bad-3', 'sess-1', 0, 1, 'binding', '{}') // seq 非正整数
    insert.run('r-bad-4', 'sess-1', 92, 1, 'binding', '[1,2]') // payload 非对象
    insert.run('', 'sess-1', 93, 1, 'binding', '{}') // 空 recordId
    raw.close()

    const entries = await store.list(SessionId('sess-1'))
    expect(entries).toHaveLength(1)
    expect(entries[0]?.kind).toBe('binding')
    expect(entries[0]?.data).toEqual(BINDING_A)
    expect(warns.some((message) => message.includes('skipped 5 malformed audit row(s)'))).toBe(true)
  })

  it('快照分页按物理游标跨过坏行并继续读取后续合法记录', async () => {
    await store.append(SessionId('sidecar-initialize'), { kind: 'binding', time: 1, data: BINDING_A })
    const raw = rawDb()
    const insert = raw.prepare(
      'INSERT INTO audit (record_id, dsh_session_id, seq, time, kind, payload) VALUES (?, ?, ?, ?, ?, ?)',
    )
    for (let seq = 1; seq <= 100; seq += 1)
      insert.run(`bad-${String(seq)}`, 'sess-scan', seq, seq, 'unknown-kind', '{}')
    insert.run('good-101', 'sess-scan', 101, 101, 'filesystem', JSON.stringify({ operation: 'read', outcome: 'error' }))
    insert.run('bad-single', 'sess-single-bad', 1, 1, 'unknown-kind', '{}')
    insert.run(
      'good-single',
      'sess-single-bad',
      2,
      2,
      'filesystem',
      JSON.stringify({ operation: 'read', outcome: 'ok' }),
    )
    raw.close()

    const first = await store.listPageScan(SessionId('sess-scan'), 0, 100, 101)
    expect(first).toMatchObject({
      entries: [],
      scannedThrough: 100,
      scannedRecords: 100,
      unreadableRecords: 100,
      hasMore: true,
    })
    const second = await store.listPageScan(SessionId('sess-scan'), first.scannedThrough, 100, 101)
    expect(second).toMatchObject({ scannedThrough: 101, scannedRecords: 1, unreadableRecords: 0, hasMore: false })
    expect(second.entries.map((entry) => entry.recordId)).toEqual(['good-101'])
    const single = await store.listPageScan(SessionId('sess-single-bad'), 0, 100, 2)
    expect(single).toMatchObject({ scannedThrough: 2, scannedRecords: 2, unreadableRecords: 1, hasMore: false })
    expect(single.entries.map((entry) => entry.recordId)).toEqual(['good-single'])
  })

  it('库文件损坏 → open 即 fail loud（warn + reject），不再吞错降级', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 1, data: BINDING_A })
    await store.dispose()
    fs.writeFileSync(dbFile(), 'this is not a sqlite database at all, just garbage bytes\n', 'utf8')
    const broken = createAcpSidecar({ root, warn: (message) => warns.push(message) })
    extraStores.push(broken)
    await expect(broken.list(SessionId('sess-1'))).rejects.toThrow()
    await expect(broken.append(SessionId('sess-1'), { kind: 'binding', time: 2, data: BINDING_A })).rejects.toThrow()
    expect(warns.some((message) => message.includes('fails loud'))).toBe(true)
  })
})

describe('listBindings 全量 binding 索引（双绑守卫扫描面）', () => {
  it('取全部 session 的最新合法 binding；无 binding 的行集不出现', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 10, data: BINDING_A })
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 15, data: permissionData('req-1') })
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 20, data: BINDING_B })
    await store.append(SessionId('sess-2'), { kind: 'binding', time: 30, data: BINDING_A })
    // 无 binding 记录的行集（纯 permission）不出现在索引里
    await store.append(SessionId('sess-3'), { kind: 'permission', time: 40, data: permissionData('req-2') })

    expect(await store.listBoundProviders()).toEqual(['acp-devin'])
    const bindings = await store.listBindings()
    expect(bindings.map((entry) => entry.dshSessionId).sort()).toEqual(['sess-1', 'sess-2'])
    // 最新优先：sess-1 的最新 binding 是 BINDING_B（permission 行不干扰）
    const first = bindings.find((entry) => entry.dshSessionId === 'sess-1')
    expect(first?.binding.agentSessionId).toBe('agent-session-2')
    expect(first?.binding.time).toBe(20)
    const second = bindings.find((entry) => entry.dshSessionId === 'sess-2')
    expect(second?.binding.agentSessionId).toBe('agent-session-1')
    expect(second?.binding.time).toBe(30)
  })

  it('outdated binding 的行集不进索引（语义门槛与 readLatestBinding 同源）', async () => {
    await store.append(SessionId('sess-1'), {
      kind: 'binding',
      time: 20,
      data: { provider: 'acp-devin', agentSessionId: 'agent-session-9' } as unknown as AcpBindingData,
    })
    await store.append(SessionId('sess-other'), {
      kind: 'binding',
      time: 21,
      data: { provider: 'native-provider' } as AcpBindingData,
    })
    // Indexed names are candidates. Only the binding payload proves a session's identity.
    expect([...(await store.listBoundProviders())].sort()).toEqual(['acp-devin', 'native-provider'])
    expect(await store.readLatestBinding(SessionId('sess-1'))).toEqual({ status: 'outdated' })
    expect(await store.listBindings()).toEqual([])
    expect(warns.some((message) => message.includes('outdated binding row(s)'))).toBe(true)
  })

  it('只读容错：root/库不存在 → []', async () => {
    const missing = createAcpSidecar({ root: path.join(root, 'missing'), warn: (message) => warns.push(message) })
    expect(await missing.listBoundProviders()).toEqual([])
    expect(await missing.listBindings()).toEqual([])
    expect(fs.existsSync(path.join(root, 'missing'))).toBe(false)
  })
})

describe('有界审计队列 + flush（有界审计队列）', () => {
  it('非审批 kind 入队：append 返回时不阻塞（未 flush 前库里查无此行）；flush 落齐', async () => {
    // 不 await：append 的同步段只入队（不展开 microtask drain）
    void store.append(SessionId('sess-1'), {
      kind: 'degradation',
      time: 1,
      data: { code: 'unsupported-chunk-content', items: [], keptPreviewChars: 0, truncated: false },
    })
    const raw = rawDb()
    const count = raw.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }
    raw.close()
    expect(count.n).toBe(0)
    await store.flush()
    expect(await store.list(SessionId('sess-1'))).toHaveLength(1)
  })

  it('binding/permission 走同步 durable 路径：append 调用返回前已落库（不经过队列）', async () => {
    void store.append(SessionId('sess-1'), { kind: 'permission', time: 1, data: permissionData('req-1') })
    void store.append(SessionId('sess-1'), { kind: 'binding', time: 2, data: BINDING_A })
    // 未经任何 await（队列 drain 的 microtask 不会跑），直查库即见
    const raw = rawDb()
    const rows = raw.prepare('SELECT kind FROM audit ORDER BY seq ASC').all() as { kind: string }[]
    const binding = raw.prepare('SELECT payload FROM bindings WHERE dsh_session_id = ?').get('sess-1') as
      { payload: string } | undefined
    raw.close()
    expect(rows.map((row) => row.kind)).toEqual(['permission', 'binding'])
    expect(binding).toBeDefined()
  })

  it('filesystem 审计在 append 返回前已 durable，避免文件副作用与审计脱节', async () => {
    const pending = store.append(SessionId('sess-1'), {
      kind: 'filesystem',
      time: 3,
      data: {
        operation: 'write',
        path: '/tmp/a.txt',
        bytes: 3,
        beforeHash: null,
        afterHash: 'abc',
        outcome: 'ok',
        acpSessionId: 'agent-session-1',
        profileId: 'devin',
      },
    })
    const raw = rawDb()
    const row = raw.prepare('SELECT kind FROM audit WHERE dsh_session_id = ?').get('sess-1') as
      { kind: string } | undefined
    raw.close()
    expect(row?.kind).toBe('filesystem')
    await pending
  })

  it('队列满 → 丢弃新记录并 warn 计数（绝不阻塞）', async () => {
    const limited = createAcpSidecar({
      root,
      now: () => ++clock,
      warn: (message) => warns.push(message),
      queueLimit: 4,
    })
    extraStores.push(limited)
    for (let index = 0; index < 6; index += 1) {
      void limited.append(SessionId('sess-1'), {
        kind: 'degradation',
        time: index,
        data: { code: 'unsupported-chunk-content', items: [], keptPreviewChars: 0, truncated: false },
      })
    }
    await limited.flush()
    expect(await limited.list(SessionId('sess-1'))).toHaveLength(4)
    expect(warns.some((message) => message.includes('audit queue is full (limit 4)'))).toBe(true)
  })

  it('默认队列上限常量导出（1024）', () => {
    expect(ACP_SIDECAR_AUDIT_QUEUE_LIMIT).toBe(1024)
  })

  it('队列批量落库保持追加序：混合排队 kind 的 seq 单调、读回顺序与 append 序一致', async () => {
    for (let index = 0; index < 50; index += 1) {
      await store.append(SessionId('sess-1'), {
        kind: 'reconciliation',
        time: index,
        data: { cause: 'binding-missing', acpSessionId: `agent-${String(index)}` },
      })
    }
    const entries = await store.list(SessionId('sess-1'))
    expect(entries.map((entry) => entry.seq)).toEqual(Array.from({ length: 50 }, (_, index) => index + 1))
    expect(entries.map((entry) => entry.time)).toEqual(Array.from({ length: 50 }, (_, index) => index))
  })

  it('队列批量落库失败 → 整批丢弃 + warn + droppedEntries 计数；故障恢复后照写照读', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 1, data: BINDING_A })
    await store.flush()
    // 制造落库失败：经第二个连接装一个 INSERT 拦截触发器（drain 事务的 INSERT 必抛；
    // chmod 只读对已打开的 fd 无效，故用库内触发器注入）
    const raw = rawDb()
    raw.exec(
      "CREATE TRIGGER audit_block BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END",
    )
    raw.close()
    try {
      void store.append(SessionId('sess-1'), {
        kind: 'degradation',
        time: 2,
        data: { code: 'unsupported-chunk-content', items: [], keptPreviewChars: 0, truncated: false },
      })
      await store.flush() // drain 失败：整批丢弃（warn），flush 不因维护性 checkpoint 失败拒绝
    } finally {
      const restore = rawDb()
      restore.exec('DROP TRIGGER audit_block')
      restore.close()
    }
    expect(warns.some((message) => message.includes('failed to flush 1 queued audit record(s)'))).toBe(true)
    expect(warns.some((message) => message.includes('injected insert failure'))).toBe(true)
    // 触发器拆除后：照写照读（丢弃的非审批审计不毒化后续）
    await store.append(SessionId('sess-1'), {
      kind: 'degradation',
      time: 3,
      data: { code: 'unsupported-chunk-content', items: [], keptPreviewChars: 0, truncated: false },
    })
    const entries = await store.list(SessionId('sess-1'))
    expect(entries.map((entry) => entry.kind)).toEqual(['binding', 'degradation'])
  })
})

describe('权限位（目录 0700 / 库与 wal/shm 0600）', () => {
  it('append 后 root 0700、sidecar.sqlite 0600、wal/shm 0600', async () => {
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 1, data: BINDING_A })
    if (process.platform === 'win32') {
      // Windows ACLs are not represented by POSIX mode bits. The product
      // contract here is that the private database is created successfully.
      expect(fs.existsSync(dbFile())).toBe(true)
      return
    }
    expect(fs.statSync(root).mode & 0o777).toBe(0o700)
    expect(fs.statSync(dbFile()).mode & 0o777).toBe(0o600)
    const wal = `${dbFile()}-wal`
    const shm = `${dbFile()}-shm`
    // WAL 旁生文件在首批写后存在（未 checkpoint 关闭前）；存在即须 0600
    if (fs.existsSync(wal)) expect(fs.statSync(wal).mode & 0o777).toBe(0o600)
    if (fs.existsSync(shm)) expect(fs.statSync(shm).mode & 0o777).toBe(0o600)
    expect(fs.existsSync(wal)).toBe(true)
    expect(fs.existsSync(shm)).toBe(true)
    await store.flush()
    if (fs.existsSync(wal)) expect(fs.statSync(wal).mode & 0o777).toBe(0o600)
    if (fs.existsSync(shm)) expect(fs.statSync(shm).mode & 0o777).toBe(0o600)
  })
})

describe('旧 JSONL 残留（不做迁移层，一律忽略）', () => {
  it('root 下旧 *.jsonl 不读不迁不删：写库正常、旧文件字节不动、warn 一次', async () => {
    const legacy = path.join(root, 'sess-legacy.jsonl')
    const legacyContent =
      '{"schemaVersion":2,"recordId":"r-1","seq":1,"time":1,"kind":"binding","dshSessionId":"sess-legacy","payload":{}}\n'
    fs.writeFileSync(legacy, legacyContent, 'utf8')
    await store.append(SessionId('sess-1'), { kind: 'binding', time: 1, data: BINDING_A })
    // 旧文件原样保留，内容不被读取（sess-legacy 在库里查无行）
    expect(fs.readFileSync(legacy, 'utf8')).toBe(legacyContent)
    expect(await store.list(SessionId('sess-legacy'))).toEqual([])
    expect(await store.readLatestBinding(SessionId('sess-legacy'))).toBeUndefined()
    const legacyWarns = warns.filter((message) => message.includes('legacy JSONL'))
    expect(legacyWarns).toHaveLength(1)
    // 再次写不再重复 warn
    await store.append(SessionId('sess-1'), { kind: 'permission', time: 2, data: permissionData('req-1') })
    expect(warns.filter((message) => message.includes('legacy JSONL'))).toHaveLength(1)
  })
})

describe('大批量写入回归', () => {
  it('10k 同步 append 完整落盘并保持连续顺序', async () => {
    const N = 10_000
    const started = performance.now()
    const marks: number[] = []
    for (let index = 0; index < N; index += 1) {
      await store.append(SessionId('sess-bench'), {
        kind: 'permission',
        time: index + 1,
        data: permissionData(`req-${String(index)}`),
      })
      if ((index + 1) % 1_000 === 0) marks.push(performance.now() - started)
    }
    const elapsed = performance.now() - started
    console.info(`[sidecar-benchmark] 10000 synchronous appends: ${elapsed.toFixed(1)}ms`)
    const first = marks[0] ?? 0
    const last = (marks[9] ?? 0) - (marks[8] ?? 0)
    // Shared CI storage and WAL checkpoints can stall individual batches.
    // Keep timings as diagnostics; the timeout bounds the operation and the
    // assertions below verify durable data and every sequence number.
    console.info(`[sidecar-benchmark] first/last 1000 appends: ${first.toFixed(1)}ms / ${last.toFixed(1)}ms`)
    const db = rawDb()
    expect(db.prepare('SELECT COUNT(*) AS n FROM audit').get()).toEqual({ n: N })
    expect(db.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
    db.close()
    const entries = await store.list(SessionId('sess-bench'))
    expect(entries).toHaveLength(N)
    expect(entries.map((entry) => entry.seq)).toEqual(Array.from({ length: N }, (_, index) => index + 1))
  }, 45_000)
})

describe('createAcpSidecar 行键安全边界', () => {
  it('非法 sessionId 一律同步抛 TypeError（append/list/readLatestBinding）', () => {
    const illegal = ['../escape', '..', '.', 'a/b', 'a\\b', '', 'with space']
    for (const id of illegal) {
      expect(() => store.append(SessionId(id), { kind: 'binding', data: BINDING_A })).toThrow(TypeError)
      expect(() => store.list(SessionId(id))).toThrow(TypeError)
      expect(() => store.readLatestBinding(SessionId(id))).toThrow(TypeError)
    }
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('ULID 风格与点号/连字符 id 合法', async () => {
    await store.append(SessionId('01J4Z5Y6.example_test-1'), { kind: 'binding', data: BINDING_A })
    expect(await store.list(SessionId('01J4Z5Y6.example_test-1'))).toHaveLength(1)
  })
})

describe('installAcpSidecar', () => {
  it('dshHomePath slot 缺席 → undefined（起由 createAcpMachine fail loud 拒启 ACP 会话；不写真实 ~/.dsh）', () => {
    const ctx = new Context()
    expect(installAcpSidecar(ctx)).toBeUndefined()
  })

  it('dshHomePath slot 存在 → root 选址 <home>/dsh-acp 且读写可用（实证 provide/get 往返，落库即 v2 可读回）', async () => {
    const ctx = new Context()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-sidecar-home-'))
    try {
      ctx.provide('dshHomePath', (...segments: string[]) => path.join(home, ...segments))
      const installed = installAcpSidecar(ctx)
      expect(installed).toBeDefined()
      expect(installed?.root).toBe(path.join(home, 'dsh-acp'))
      await installed?.append(SessionId('sess-9'), { kind: 'binding', time: 1, data: BINDING_A })
      // 单库选址契约：<home>/dsh-acp/sidecar.sqlite
      expect(fs.existsSync(path.join(home, 'dsh-acp', ACP_SIDECAR_DB_FILENAME))).toBe(true)
      expect(await installed?.list(SessionId('sess-9'))).toHaveLength(1)
      const lookup = await installed?.readLatestBinding(SessionId('sess-9'))
      expect(lookup?.status).toBe('ok')
      expect(lookup?.status === 'ok' && lookup.binding.agentSessionId).toBe('agent-session-1')
      await installed?.dispose()
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

// ---------- last-known option 快照（option_snapshots 表 + acpOptionsSnapshotOf） ----------

describe(' option 快照（acpOptionsSnapshotOf 有界标准化 + option_snapshots 表）', () => {
  it('往返：select 拍平 values（含分组）/boolean values 归 null；_meta/description 不持久化', async () => {
    const record = acpOptionsSnapshotOf(
      [
        {
          type: 'select',
          id: 'model',
          category: 'model',
          name: 'Model',
          currentValue: 'm1',
          options: [
            { value: 'm1', name: 'M1' },
            { name: 'Group', options: [{ value: 'm2', name: 'M2' }] },
          ],
          _meta: { huge: 'x'.repeat(4000) },
        } as never,
        { type: 'boolean', id: 'fast', name: 'Fast', currentValue: true } as never,
        // 未知 type（协议 SHOULD-ignore 口径：跳过不持久化）
        { type: 'slider', id: 'temperature', name: 'Temperature', currentValue: 'low' } as never,
      ],
      'code',
      'fp-1',
      TIME_BASE,
    )
    expect(record).toEqual({
      options: [
        { id: 'model', category: 'model', name: 'Model', value: 'm1', values: ['m1', 'm2'] },
        { id: 'fast', category: null, name: 'Fast', value: true, values: null },
      ],
      currentModeId: 'code',
      updatedAt: TIME_BASE,
      fingerprint: 'fp-1',
    })
    await store.writeOptionSnapshot(SessionId('sess-1'), record)
    expect(await store.readOptionSnapshot(SessionId('sess-1'))).toEqual(record)
    // 无行 → undefined
    expect(await store.readOptionSnapshot(SessionId('ghost'))).toBeUndefined()
  })

  it('硬上限：展示字段截断，opaque IDs 完整保留或整项跳过，values 截断 64 条', () => {
    const longId = 'x'.repeat(135)
    const overLimitId = 'z'.repeat(513)
    const manyValues = Array.from({ length: ACP_SNAPSHOT_VALUES_LIMIT + 10 }, (_, index) => ({
      value: `v${String(index)}`,
      name: `v${String(index)}`,
    }))
    const manyOptions = Array.from({ length: ACP_SNAPSHOT_OPTION_LIMIT + 5 }, (_, index) => ({
      type: 'boolean',
      id: `opt-${String(index)}`,
      name: `opt-${String(index)}`,
      currentValue: false,
    }))
    const record = acpOptionsSnapshotOf(
      [
        {
          type: 'select',
          id: longId,
          category: `cat-${longId}`,
          name: 'M'.repeat(200),
          currentValue: longId,
          options: [{ value: longId, name: 'long' }, ...manyValues],
        } as never,
        { type: 'select', id: overLimitId, name: 'Too long', currentValue: 'x', options: [] } as never,
        ...(manyOptions as never[]),
      ],
      undefined,
      'fp-2',
      TIME_BASE,
    )
    expect(record.options).toHaveLength(ACP_SNAPSHOT_OPTION_LIMIT)
    expect(record.options[0]).toMatchObject({ id: longId, category: `cat-${longId}`, value: longId })
    expect(record.options[0]?.name).toHaveLength(ACP_SNAPSHOT_FIELD_MAX)
    expect(record.options[0]?.values?.[0]).toBe(longId)
    expect(record.options[0]?.values).toHaveLength(ACP_SNAPSHOT_VALUES_LIMIT)
    expect(record.currentModeId).toBeNull()
  })

  it('keeps bounded display names for config-only modes and discards names before any id', async () => {
    const mode = {
      type: 'select' as const,
      id: 'policy',
      category: 'mode',
      name: 'Mode',
      currentValue: 'build',
      options: [
        { value: 'build', name: 'Build' },
        { value: 'plan', name: 'Plan' },
      ],
    }
    const record = acpOptionsSnapshotOf([mode], undefined, 'fingerprint', TIME_BASE, { modes: null })
    const id = SessionId('config-only-modes')
    await store.writeOptionSnapshot(id, record)
    const persisted = await store.readOptionSnapshot(id)
    expect(persisted).toMatchObject({
      fingerprint: 'fingerprint',
      modes: null,
      options: [{ values: ['build', 'plan'], modeNames: ['Build', 'Plan'] }],
    })
    const older = {
      ...record,
      options: [{ id: 'policy', category: 'mode', name: 'Mode', value: 'build', values: ['build', 'plan'] }],
    }
    expect(toOptionsSnapshotRecord(older)).toEqual(older)
    const wide = Array.from({ length: ACP_SNAPSHOT_VALUES_LIMIT }, (_, i) => ({
      value: String(i) + 'X'.repeat(145),
      name: 'N'.repeat(256),
    }))
    const limited = acpOptionsSnapshotOf([{ ...mode, options: wide }], undefined, 'fingerprint', TIME_BASE)
    expect(limited.options[0]?.values).toEqual(wide.map((entry) => entry.value))
    expect(limited.options[0]?.modeNames).toBeUndefined()
    expect(JSON.stringify(limited).length).toBeLessThanOrEqual(ACP_SNAPSHOT_TOTAL_CODE_UNITS)
  })

  it('preserves exact 511/512-character identifiers within the existing serialized snapshot budget', () => {
    const id511 = 'a'.repeat(ACP_CONFIG_IDENTIFIER_MAX - 1)
    const id512 = 'b'.repeat(ACP_CONFIG_IDENTIFIER_MAX)
    const id513 = 'c'.repeat(ACP_CONFIG_IDENTIFIER_MAX + 1)
    const record = acpOptionsSnapshotOf(
      [
        {
          type: 'select',
          id: id511,
          name: 'Mode',
          category: 'mode',
          currentValue: id511,
          options: [{ value: id511, name: 'A' }],
        },
        {
          type: 'select',
          id: id512,
          name: 'Mode',
          category: 'mode',
          currentValue: id512,
          options: [{ value: id512, name: 'B' }],
        },
        {
          type: 'select',
          id: id513,
          name: 'Mode',
          category: 'mode',
          currentValue: 'safe',
          options: [{ value: 'safe', name: 'C' }],
        },
        {
          type: 'select',
          id: 'too-long-current',
          name: 'Mode',
          category: 'mode',
          currentValue: id513,
          options: [{ value: 'safe', name: 'D' }],
        },
      ] as never,
      id512,
      'fp-opaque-boundary',
      TIME_BASE,
    )
    expect(record.options.map((option) => [option.id, option.value, option.values])).toEqual([
      [id511, id511, [id511]],
      [id512, id512, [id512]],
    ])
    expect(record.currentModeId).toBe(id512)
    expect(JSON.stringify(record).length).toBeLessThanOrEqual(ACP_SNAPSHOT_TOTAL_CODE_UNITS)
    expect(toOptionsSnapshotRecord(record)).toEqual(record)
  })

  it('没有声明模型选择器时，超出预算继续优先保留旧式 model 项', () => {
    const fat = (id: string) =>
      ({
        type: 'select',
        id,
        name: id,
        currentValue: 'v',
        options: Array.from({ length: ACP_SNAPSHOT_VALUES_LIMIT }, (_, index) => ({
          value: `${id}-${'y'.repeat(100)}${String(index)}`,
          name: 'v',
        })),
      }) as never
    const record = acpOptionsSnapshotOf([fat('model'), fat('a'), fat('b'), fat('c')], undefined, 'fp-3', TIME_BASE)
    expect(JSON.stringify(record).length).toBeLessThanOrEqual(ACP_SNAPSHOT_TOTAL_CODE_UNITS)
    // model 类保底保留
    expect(record.options.some((option) => option.id === 'model')).toBe(true)
    expect(record.options.length).toBeLessThan(4)
  })

  it.each([false, true])(
    'keeps the live model control after the option limit, including under size pressure (%s)',
    async (oversized) => {
      const ordinary = Array.from({ length: ACP_SNAPSHOT_OPTION_LIMIT - 1 }, (_, index) => ({
        type: 'boolean' as const,
        id: `setting-${index}`,
        name: `Setting ${index}`,
        currentValue: false,
      }))
      const vendor = {
        type: 'select' as const,
        id: 'model',
        category: 'vendor',
        name: 'Vendor control',
        currentValue: 'small',
        options: [{ value: 'small', name: 'Small' }],
      }
      const values = oversized
        ? Array.from({ length: ACP_SNAPSHOT_VALUES_LIMIT }, (_, index) => `${index}-${'v'.repeat(300)}`)
        : ['chosen', 'other']
      const model = {
        type: 'select' as const,
        id: 'agent-model-picker',
        category: 'Model',
        name: 'Model',
        currentValue: 'chosen',
        options: values.map((value) => ({ name: value, value })),
      }
      const snapshot = acpOptionsSnapshotOf([vendor, ...ordinary, model], undefined, 'fp', TIME_BASE)
      const id = SessionId('late-model')
      await store.writeOptionSnapshot(id, snapshot)
      const persisted = await store.readOptionSnapshot(id)
      expect(persisted?.options.map((option) => option.id)).toEqual(
        oversized ? [model.id] : [vendor.id, ...ordinary.slice(0, -1).map((option) => option.id), model.id],
      )
      expect(persisted?.options.at(-1)).toMatchObject({
        id: model.id,
        value: model.currentValue,
        values: oversized ? null : values,
      })
    },
  )

  it('preserves multibyte snapshots within the existing UTF-16 budget across a database reopen', async () => {
    const modes = Array.from({ length: 10 }, (_, index) => ({
      id: `mode-${index}`,
      name: '模式',
      description: '说'.repeat(ACP_SNAPSHOT_MODE_DESCRIPTION_MAX),
    }))
    const snapshot = acpOptionsSnapshotOf([], 'mode-0', 'fp', TIME_BASE, {
      modes: { currentModeId: 'mode-0', availableModes: modes },
    })
    const serialized = JSON.stringify(snapshot)
    expect(serialized.length).toBeLessThanOrEqual(ACP_SNAPSHOT_TOTAL_CODE_UNITS)
    expect(Buffer.byteLength(serialized)).toBeGreaterThan(ACP_SNAPSHOT_TOTAL_CODE_UNITS)
    const id = SessionId('unicode')
    await store.writeOptionSnapshot(id, snapshot)
    await store.dispose()
    store = createAcpSidecar({ root })
    expect((await store.readOptionSnapshot(id))?.modes?.availableModes).toEqual(modes)
  })

  it('写路径语义门槛：畸形快照 / 绕过 acpOptionsSnapshotOf 的超界快照 → TypeError，不落行', async () => {
    // 写路径校验是同步 throw（方法非 async）
    expect(() =>
      store.writeOptionSnapshot(SessionId('sess-1'), {
        options: [{ id: '', category: null, name: 'x', value: 'v', values: null }],
        currentModeId: null,
        updatedAt: 1,
        fingerprint: 'fp',
      } as AcpOptionsSnapshotRecord),
    ).toThrow(TypeError)
    // 字段/条数均在语义上限内、但整体超出序列化长度限制
    const oversized: AcpOptionsSnapshotRecord = {
      options: Array.from({ length: ACP_SNAPSHOT_OPTION_LIMIT }, (_, index) => ({
        id: `opt-${String(index)}`,
        category: null,
        name: 'n',
        value: 'v',
        values: Array.from({ length: ACP_SNAPSHOT_VALUES_LIMIT }, () => 'z'.repeat(ACP_SNAPSHOT_FIELD_MAX)),
      })),
      currentModeId: null,
      updatedAt: 1,
      fingerprint: 'fp',
    }
    expect(() => store.writeOptionSnapshot(SessionId('sess-1'), oversized)).toThrow(TypeError)
    expect(await store.readOptionSnapshot(SessionId('sess-1'))).toBeUndefined()
  })

  it('畸形行 → undefined + warn（按「无快照」处理，不 throw）', async () => {
    await store.writeOptionSnapshot(
      SessionId('sess-1'),
      acpOptionsSnapshotOf(
        [{ type: 'boolean', id: 'fast', name: 'Fast', currentValue: false } as never],
        undefined,
        'fp-4',
        TIME_BASE,
      ),
    )
    const db = rawDb()
    try {
      db.prepare('UPDATE option_snapshots SET payload = ? WHERE dsh_session_id = ?').run(
        '{"options":"not-an-array"',
        'sess-1',
      )
    } finally {
      db.close()
    }
    expect(await store.readOptionSnapshot(SessionId('sess-1'))).toBeUndefined()
    expect(warns.some((message) => message.includes('malformed'))).toBe(true)
  })

  it('upsert 覆盖同会话旧快照', async () => {
    await store.writeOptionSnapshot(SessionId('sess-1'), acpOptionsSnapshotOf([], 'code', 'fp-5', TIME_BASE))
    await store.writeOptionSnapshot(SessionId('sess-1'), acpOptionsSnapshotOf([], 'plan', 'fp-6', TIME_BASE + 1))
    expect((await store.readOptionSnapshot(SessionId('sess-1')))?.fingerprint).toBe('fp-6')
  })

  it('新快照可保存 Agent modes/context usage，旧快照仍按兼容形态读取', async () => {
    const record = acpOptionsSnapshotOf([], 'code', 'fp-new', TIME_BASE, {
      modes: {
        currentModeId: 'code',
        availableModes: [
          { id: 'code', name: 'Code' },
          { id: 'plan', name: 'Plan', description: 'Planning' },
        ],
      },
      contextUsage: { used: 42, size: 1000, cost: { amount: 0.3, currency: 'USD' } },
    })
    await store.writeOptionSnapshot(SessionId('sess-1'), record)
    expect(await store.readOptionSnapshot(SessionId('sess-1'))).toMatchObject({
      modes: record.modes,
      contextUsage: record.contextUsage,
    })
    await store.writeOptionSnapshot(SessionId('sess-2'), acpOptionsSnapshotOf([], undefined, 'fp-old', TIME_BASE))
    const old = await store.readOptionSnapshot(SessionId('sess-2'))
    expect(old?.modes).toBeUndefined()
    expect(old?.contextUsage).toBeUndefined()

    const zeroCapacity = acpOptionsSnapshotOf([], undefined, 'fp-zero', TIME_BASE, {
      contextUsage: { used: 0, size: 0, cost: null },
    })
    await store.writeOptionSnapshot(SessionId('sess-zero'), zeroCapacity)
    expect(await store.readOptionSnapshot(SessionId('sess-zero'))).toMatchObject({
      contextUsage: { used: 0, size: 0, cost: null },
    })
  })

  it('规范化较长 Agent mode 描述后可往返持久化，不让展示字段卡住已完成 turn', async () => {
    const modes = Array.from({ length: 8 }, (_, index) => ({
      id: `mode-${String(index)}`,
      name: `Mode ${String(index)}`,
      ...(index === 3 ? { description: 'd'.repeat(224) } : {}),
    }))
    const record = acpOptionsSnapshotOf([], 'mode-3', 'fp-long-mode', TIME_BASE, {
      modes: { currentModeId: 'mode-3', availableModes: modes },
      contextUsage: { used: 10, size: 100 },
    })
    expect(record.modes?.availableModes[3]?.description).toHaveLength(224)
    expect(record.currentModeId).toBe('mode-3')
    expect(toOptionsSnapshotRecord(record)).toEqual(record)
    await store.writeOptionSnapshot(SessionId('sess-long-mode'), record)
    expect(await store.readOptionSnapshot(SessionId('sess-long-mode'))).toEqual(record)
  })

  it('限制 Agent mode 数量并保留当前 mode 的完整 ID，不截断身份字段', async () => {
    const modes = Array.from({ length: ACP_SNAPSHOT_OPTION_LIMIT + 8 }, (_, index) => ({
      id: `mode-${String(index)}`,
      name: `Mode ${String(index)}`.repeat(40),
      description: 'x'.repeat(224),
    }))
    const activeModeId = `mode-${String(modes.length - 1)}`
    const record = acpOptionsSnapshotOf([], activeModeId, 'fp-many-modes', TIME_BASE, {
      modes: { currentModeId: activeModeId, availableModes: modes },
    })
    expect(record.modes?.availableModes).toHaveLength(ACP_SNAPSHOT_OPTION_LIMIT)
    expect(record.modes?.availableModes.some((mode) => mode.id === activeModeId)).toBe(true)
    expect(record.modes?.availableModes.every((mode) => mode.name.length <= ACP_SNAPSHOT_FIELD_MAX)).toBe(true)
    expect(record.modes?.availableModes.every((mode) => mode.description?.length === 224)).toBe(true)
    expect(record.currentModeId).toBe(activeModeId)

    const longModeId = 'm'.repeat(135)
    const longModeRecord = acpOptionsSnapshotOf([], longModeId, 'fp-long-mode-id', TIME_BASE, {
      modes: { currentModeId: longModeId, availableModes: [{ id: longModeId, name: 'Long mode' }] },
    })
    expect(longModeRecord.currentModeId).toBe(longModeId)
    expect(longModeRecord.modes?.availableModes[0]?.id).toBe(longModeId)
    const tooLongModeId = 'm'.repeat(513)
    const overLimitModeRecord = acpOptionsSnapshotOf([], tooLongModeId, 'fp-invalid-mode-id', TIME_BASE, {
      modes: { currentModeId: tooLongModeId, availableModes: [{ id: tooLongModeId, name: 'Invalid' }] },
    })
    expect(overLimitModeRecord.currentModeId).toBeNull()
    expect(overLimitModeRecord.modes).toBeUndefined()
    const invalidUsage = acpOptionsSnapshotOf([], 'active', 'fp-invalid-usage', TIME_BASE, {
      modes: { currentModeId: 'active', availableModes: [{ id: 'active', name: 'Active' }] },
      contextUsage: { used: Number.POSITIVE_INFINITY, size: 100 },
    })
    expect(invalidUsage.currentModeId).toBe('active')
    expect(invalidUsage.modes?.currentModeId).toBe('active')
    expect(invalidUsage.contextUsage).toBeUndefined()
    expect(toOptionsSnapshotRecord(invalidUsage)).toEqual(invalidUsage)
    await store.writeOptionSnapshot(SessionId('sess-invalid-usage'), invalidUsage)
    expect(await store.readOptionSnapshot(SessionId('sess-invalid-usage'))).toEqual(invalidUsage)
  })

  it('mode description 使用独立 1024 字符上限并对超限展示字段做有界裁剪', async () => {
    const record = acpOptionsSnapshotOf([], 'active', 'fp-mode-description-bound', TIME_BASE, {
      modes: {
        currentModeId: 'active',
        availableModes: [
          { id: 'active', name: 'Active', description: 'd'.repeat(ACP_SNAPSHOT_MODE_DESCRIPTION_MAX + 1) },
        ],
      },
    })
    expect(record.modes?.availableModes[0]?.description).toHaveLength(ACP_SNAPSHOT_MODE_DESCRIPTION_MAX)
    expect(toOptionsSnapshotRecord(record)).toEqual(record)
    await store.writeOptionSnapshot(SessionId('sess-mode-description-bound'), record)
    expect(await store.readOptionSnapshot(SessionId('sess-mode-description-bound'))).toEqual(record)
  })

  it('modes 与 config options 合并后仍服从总大小上限并可被读侧接受', async () => {
    const fat = {
      type: 'select',
      id: 'model',
      name: 'Model',
      currentValue: 'active',
      options: Array.from({ length: ACP_SNAPSHOT_VALUES_LIMIT }, (_, index) => ({
        value: `model-${String(index)}-${'v'.repeat(100)}`,
        name: 'Model option',
      })),
    } as never
    const modes = Array.from({ length: ACP_SNAPSHOT_OPTION_LIMIT }, (_, index) => ({
      id: `mode-${String(index)}`,
      name: 'n'.repeat(224),
      description: 'd'.repeat(224),
    }))
    const record = acpOptionsSnapshotOf([fat], 'mode-0', 'fp-total-with-modes', TIME_BASE, {
      modes: { currentModeId: 'mode-0', availableModes: modes },
      contextUsage: { used: 100, size: 1000, cost: { amount: 0.2, currency: 'USD' } },
    })
    expect(JSON.stringify(record).length).toBeLessThanOrEqual(ACP_SNAPSHOT_TOTAL_CODE_UNITS)
    expect(record.options.some((option) => option.id === 'model')).toBe(true)
    expect(toOptionsSnapshotRecord(record)).toEqual(record)
    await store.writeOptionSnapshot(SessionId('sess-total-with-modes'), record)
    expect(await store.readOptionSnapshot(SessionId('sess-total-with-modes'))).toEqual(record)
  })
})

describe('bound managed model selection', () => {
  it('clears only an explicitly abandoned binding on a blank rebind', async () => {
    const id = SessionId('managed-blank')
    const intent = { bindingKey: 'old', optionId: 'model', target: 'b', confirmed: true }
    await store.changeManagedModelIntent(id, intent)
    expect(() =>
      store.writeRecoveryState(
        { dshSessionId: id, kind: 'healthy', lastUserAction: 'retry-original', updatedAt: TIME_BASE },
        { clearDispatch: true },
      ),
    ).toThrow('explicit blank rebind')
    expect(await store.readManagedModelIntent(id)).toMatchObject(intent)
    await store.writeRecoveryState(
      { dshSessionId: id, kind: 'healthy', lastUserAction: 'rebind-blank', updatedAt: TIME_BASE },
      { clearDispatch: true },
    )
    expect(await store.readManagedModelIntent(id)).toBeUndefined()
  })

  it('requires the receipt for the same pending choice after restart', async () => {
    const id = SessionId('managed-model')
    const a = await store.changeManagedModelIntent(id, {
      bindingKey: 'original',
      optionId: 'chosen-model',
      target: 'a',
      confirmed: true,
    })
    const firstB = await store.changeManagedModelIntent(id, { ...a, target: 'b', confirmed: false }, a)
    const secondA = await store.changeManagedModelIntent(id, a, firstB)
    const b = await store.changeManagedModelIntent(id, firstB, secondA)
    await store.dispose()
    expect(await store.readManagedModelIntent(id)).toEqual(b)
    await expect(store.changeManagedModelIntent(id, { ...firstB, confirmed: true }, firstB)).rejects.toThrow()
    await expect(store.changeManagedModelIntent(id, a, a)).rejects.toThrow()
    await expect(store.changeManagedModelIntent(id, { ...b, bindingKey: 'another' }, b)).rejects.toThrow()
    await expect(store.changeManagedModelIntent(id, { ...b, confirmed: true })).rejects.toThrow()
    await store.changeManagedModelIntent(id, { ...b, confirmed: true }, b)
    expect((await store.readManagedModelIntent(id))?.confirmed).toBe(true)
  })
})

it('upgrades existing model receipts on the first read without inferring earlier cancellations', async () => {
  const id = SessionId('existing-model-receipts')
  const key = 'same-binding'
  await store.recordManagedModelTurn(id, key, { model: 'a', ordinal: 1, used: 12, size: 4000 })
  await store.recordManagedModelInterruption(id, key, 'b', 2, 'failed')
  await store.dispose()
  const old = rawDb()
  old.exec('ALTER TABLE managed_model_turns DROP COLUMN cancelled_ordinal')
  old.close()

  const before = await store.readManagedModelTurns(id, key)
  expect(before).toMatchObject([
    { model: 'a', ordinal: 1, used: 12, size: 4000, failureOrdinal: null, cancelledOrdinal: null },
    { model: 'b', ordinal: 0, failureOrdinal: 2, cancelledOrdinal: null },
  ])
  await store.recordManagedModelInterruption(id, key, 'b', 4, 'cancelled')
  await store.recordManagedModelInterruption(id, key, 'b', 3, 'cancelled')
  await store.dispose()
  expect(await store.readManagedModelTurns(id, key)).toEqual([before[0], { ...before[1], cancelledOrdinal: 4 }])
})

it('keeps old model receipts when a second Host finishes the upgrade during the first read', async () => {
  const id = SessionId('concurrent-upgrade')
  const key = 'original-binding'
  await store.recordManagedModelInterruption(id, key, 'original-model', 2, 'failed')
  await store.dispose()
  const other = rawDb()
  const exec = DatabaseSync.prototype.exec
  let completedByOther = false
  other.exec('ALTER TABLE managed_model_turns DROP COLUMN cancelled_ordinal')
  const interleave = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    if (!completedByOther && sql === 'ALTER TABLE managed_model_turns ADD COLUMN cancelled_ordinal INTEGER') {
      exec.call(other, sql)
      completedByOther = true
    }
    return exec.call(this, sql)
  })
  try {
    expect(await store.readManagedModelTurns(id, key)).toMatchObject([
      { model: 'original-model', ordinal: 0, cancelledOrdinal: null, failureOrdinal: 2 },
    ])
    expect(completedByOther).toBe(true)
  } finally {
    interleave.mockRestore()
    other.close()
  }
})

describe('pending member mode storage', () => {
  it('adds storage to an existing database without clearing old options, and does not clear a newer selection', async () => {
    const id = SessionId('mode-migration')
    const snapshot = acpOptionsSnapshotOf([], 'code', 'fp-1', TIME_BASE)
    await store.writeOptionSnapshot(id, snapshot)
    await store.dispose()
    const old = rawDb()
    old.exec('DROP TABLE mode_intents')
    old.close()
    expect(await store.readModeIntent(id)).toBeUndefined()
    expect(await store.readOptionSnapshot(id)).toEqual(snapshot)
    const earlier = { bindingKey: 'original', modeId: 'plan' }
    const latest = { bindingKey: 'original', modeId: 'ask' }
    await store.writeModeIntent(id, earlier)
    await store.writeModeIntent(id, latest)
    await store.clearModeIntent(id, earlier)
    await store.dispose()
    expect(await store.readModeIntent(id)).toEqual(latest)
    await store.clearModeIntent(id, latest)
    expect(await store.readModeIntent(id)).toBeUndefined()
  })

  it('accepts protocol-sized mode IDs without truncation and rejects IDs above the shared limit', async () => {
    const id = SessionId('mode-id-bound')
    const longModeId = 'm'.repeat(135)
    const intent = { bindingKey: 'original', modeId: longModeId }
    await store.writeModeIntent(id, intent)
    expect(await store.readModeIntent(id)).toEqual(intent)
    await expect(store.writeModeIntent(id, { ...intent, modeId: 'm'.repeat(513) })).rejects.toThrow(TypeError)
  })
})

// Hardening tests for recent fixes
describe('hardening: seq reuse, batch drain fallback, activity_journal migration', () => {
  it('drains queued audit before a failed binding transaction and does not reserve a missing row seq', async () => {
    const sid = 'sess-seq-reuse'
    const queuedBeforeFailure = store.append(SessionId(sid), {
      kind: 'replay-assessment',
      data: { status: 'not-compared' },
    })

    // Inject a binding write failure via trigger on bindings
    const triggerDb = rawDb()
    try {
      triggerDb.exec(
        `CREATE TRIGGER fail_bind BEFORE INSERT ON bindings WHEN NEW.dsh_session_id = '${sid}' BEGIN SELECT RAISE(ABORT, 'injected bind failure'); END`,
      )
    } finally {
      triggerDb.close()
    }

    const failedBinding = store.append(SessionId(sid), { kind: 'binding', data: BINDING_A })
    const queuedAfterFailure = store.append(SessionId(sid), {
      kind: 'replay-assessment',
      data: { status: 'not-compared' },
    })
    await expect(failedBinding).rejects.toThrow()
    await Promise.all([queuedBeforeFailure, queuedAfterFailure])

    await store.flush()
    const lines = await readEnvelopes(sid)
    const replayRows = lines.filter((line) => line.kind === 'replay-assessment')
    expect(replayRows).toHaveLength(2)
    expect(replayRows.map((line) => line.seq)).toEqual([1, 2])
    expect(lines.some((line) => line.kind === 'binding')).toBe(false)
    expect(new Set(lines.map((line) => line.seq)).size).toBe(lines.length)
  })

  it('allocates audit sequence from SQLite across two long-lived sidecar instances', async () => {
    const sid = SessionId('sess-cross-instance-seq')
    const second = createAcpSidecar({ root, now: () => TIME_BASE + 1 })
    extraStores.push(second)
    await store.append(sid, { kind: 'binding', data: BINDING_A })
    await second.append(sid, {
      kind: 'binding',
      data: bindingData({ dshCommittedSeq: 9, committedPromptOrdinal: 1 }),
    })
    await store.append(sid, {
      kind: 'binding',
      data: bindingData({ dshCommittedSeq: 10, committedPromptOrdinal: 2 }),
    })
    expect((await readEnvelopes(String(sid))).map((line) => line.seq)).toEqual([1, 2, 3])
  })

  it('waits for another SQLite worker holding the write lock and allocates after its committed MAX(seq)', async () => {
    const sid = 'sess-cross-process-seq'
    await store.append(SessionId(sid), { kind: 'binding', data: BINDING_A })
    const worker = new Worker(new URL('../../fixtures/sidecar-lock-worker.mjs', import.meta.url), {
      workerData: { dbPath: dbFile(), sessionId: sid, time: TIME_BASE + 1 },
    })
    const receive = (type: string) =>
      new Promise<void>((resolve, reject) => {
        const onMessage = (message: { type?: string; error?: string }) => {
          if (message.type === 'error') {
            worker.off('message', onMessage)
            reject(new Error(message.error))
          }
          if (message.type === type) {
            worker.off('message', onMessage)
            resolve()
          }
        }
        worker.on('message', onMessage)
        worker.once('error', reject)
      })
    try {
      await receive('locked')
      worker.postMessage({ type: 'release' })
      await store.append(SessionId(sid), {
        kind: 'binding',
        data: bindingData({ dshCommittedSeq: 9, committedPromptOrdinal: 1 }),
      })
      await receive('committed')
      expect((await readEnvelopes(sid)).map((line) => line.seq)).toEqual([1, 2, 3])
    } finally {
      await worker.terminate().catch(() => 0)
    }
  })

  it('keeps queued and synchronous append order and exposes newly committed rows to a second cursor', async () => {
    const sid = SessionId('sess-queued-sync-order')
    const second = createAcpSidecar({ root, now: () => TIME_BASE + 1 })
    extraStores.push(second)
    const queuedAppend = store.append(sid, { kind: 'replay-assessment', data: { status: 'not-compared' } })
    const externalCommit = second.append(sid, { kind: 'binding', data: BINDING_A })
    const headPage = second.listPageScan(sid, 0, 10, 1)
    const syncAppend = store.append(sid, { kind: 'permission', data: permissionData('queued-sync-order') })
    await Promise.all([queuedAppend, externalCommit, syncAppend])
    expect((await headPage).entries.map((entry) => [entry.seq, entry.kind])).toEqual([[1, 'binding']])
    const { entries: continuation } = await second.listPageScan(sid, 1, 10, Number.MAX_SAFE_INTEGER)
    expect(continuation.map((entry) => [entry.seq, entry.kind])).toEqual([
      [2, 'replay-assessment'],
      [3, 'permission'],
    ])
  })

  it('on batch flush failure falls back to per-item writes and counts dropped items', async () => {
    const sid = 'sess-batch'
    // Queue the good/poisoned/good entries in one synchronous batch before its drain microtask.
    const batch = [
      store.append(SessionId(sid), { kind: 'replay-assessment', data: { status: 'matched' } }),
      store.append(SessionId(sid), { kind: 'replay-assessment', data: { bad: BigInt(1) } as unknown as any }),
      store.append(SessionId(sid), { kind: 'replay-assessment', data: { status: 'different' } }),
    ]
    await Promise.all(batch)

    // Flush explicitly
    await store.flush()

    const lines = await readEnvelopes(sid)
    // Both good items survive whole-batch failure and the poisoned row is dropped.
    const persisted = lines.filter((line) => line.kind === 'replay-assessment')
    expect(persisted).toHaveLength(2)
    expect(persisted.map((line) => (line.payload as { status?: string }).status)).toEqual(['matched', 'different'])
    // droppedEntries should have incremented by 1
    expect((store as unknown as { droppedEntries: number }).droppedEntries).toBe(1)
  })

  it('recovers leftover activity_journal_legacy rows into new activity_journal when new table exists', async () => {
    // Pre-seed DB: create new-format activity_journal and a leftover legacy table with a row
    const pre = rawDb()
    try {
      pre.exec(`CREATE TABLE IF NOT EXISTS activity_journal (
        dsh_session_id TEXT NOT NULL, activity_id TEXT NOT NULL, owner_dsh_session_id TEXT NOT NULL,
        prompt_anchor_message_id TEXT NOT NULL, activity_seq INTEGER NOT NULL, revision_seq INTEGER NOT NULL,
        time INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, presentation TEXT NOT NULL,
        raw_detail TEXT, raw_detail_ref TEXT, PRIMARY KEY (dsh_session_id, revision_seq)
      ) STRICT`)
      // ensure other minimal tables exist so migration logic runs in the same environment
      pre.exec(`CREATE TABLE IF NOT EXISTS activity_journal_legacy (
        dsh_session_id TEXT NOT NULL, activity_id TEXT NOT NULL, owner_dsh_session_id TEXT NOT NULL,
        prompt_anchor_message_id TEXT NOT NULL, activity_seq INTEGER NOT NULL, revision_seq INTEGER,
        time INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, presentation TEXT NOT NULL,
        raw_detail TEXT, raw_detail_ref TEXT
      ) STRICT`)
      const insert = pre.prepare(
        'INSERT INTO activity_journal_legacy (dsh_session_id, activity_id, owner_dsh_session_id, prompt_anchor_message_id, activity_seq, revision_seq, time, kind, status, presentation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      insert.run('sess-legacy', 'act-1', 'owner-1', 'anchor-1', 1, 1, TIME_BASE, 'tool', 'running', 'p')
    } finally {
      pre.close()
    }

    // Open sidecar which should migrate legacy rows into activity_journal and drop legacy table
    await store.dispose()
    store = createAcpSidecar({ root, now: () => TIME_BASE + 1, warn: (m) => warns.push(m) })

    const inspection = rawDb()
    try {
      const row = inspection
        .prepare('SELECT COUNT(*) AS n FROM activity_journal WHERE dsh_session_id = ?')
        .get('sess-legacy') as { n: number }
      expect(row.n).toBeGreaterThanOrEqual(1)
      const legacyExists = inspection
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='activity_journal_legacy'")
        .get()
      expect(legacyExists).toBeUndefined()
    } finally {
      inspection.close()
    }
  })

  it('imports non-conflicting legacy revisions and preserves optional activity columns', async () => {
    await seedLeftoverActivityJournal((current) => [
      {
        ...legacyFixtureFromActivity(current),
        dsh_session_id: 'sess-imported',
        activity_id: 'act-imported',
        owner_dsh_session_id: 'owner-imported',
        prompt_anchor_message_id: 'anchor-imported',
        activity_seq: 1,
        revision_seq: 1,
        time: TIME_BASE + 10,
        presentation: 'Imported activity',
        raw_detail: 'imported raw detail',
        raw_detail_ref: 'imported-ref',
        content_index: 19,
        display_detail: '{"plan":[{"content":"Imported plan","status":"completed"}]}',
      },
    ])

    const snapshot = await store.activitySnapshot(SessionId('sess-imported'))
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]).toMatchObject({
      activityId: 'act-imported',
      contentIndex: 19,
      rawDetail: 'imported raw detail',
      rawDetailRef: 'imported-ref',
      display: { plan: [{ content: 'Imported plan', status: 'completed' }] },
    })
    const db = rawDb()
    try {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal_legacy'").get(),
      ).toBeUndefined()
      expect(
        db
          .prepare('SELECT content_index, display_detail FROM activity_journal WHERE dsh_session_id = ?')
          .get('sess-imported'),
      ).toEqual({
        content_index: 19,
        display_detail: '{"plan":[{"content":"Imported plan","status":"completed"}]}',
      })
    } finally {
      db.close()
    }
  })

  it('keeps distinct legacy tools with equal first-seen sequences across a window page boundary', async () => {
    await seedLeftoverActivityJournal((current) => [
      { ...legacyFixtureFromActivity(current), activity_id: 'tie-a', revision_seq: 2 },
      { ...legacyFixtureFromActivity(current), activity_id: 'tie-b', revision_seq: 3 },
    ])
    const session = SessionId(MIGRATION_ACTIVITY.dshSessionId)
    const { ownerDshSessionId, promptAnchorMessageId } = MIGRATION_ACTIVITY
    const filter = { ownerDshSessionId, promptAnchorMessageId }
    const head = await store.activityHead(session)
    const first = await store.activityCurrentPage(session, 0, 1, filter, head)
    const second = await store.activityCurrentPage(
      session,
      first[0]!.activitySeq,
      1,
      filter,
      head,
      first[0]!.activityId,
    )
    await store.upsertActivity({ ...MIGRATION_ACTIVITY, activityId: 'tie-b', presentation: 'changed after opening' })
    const last = await store.activityCurrentPage(
      session,
      second[0]!.activitySeq,
      2,
      filter,
      head,
      second[0]!.activityId,
    )
    expect([...first, ...second, ...last].map((row) => [row.activityId, row.activitySeq, row.revisionSeq])).toEqual([
      [MIGRATION_ACTIVITY.activityId, 1, 1],
      ['tie-a', 1, 2],
      ['tie-b', 1, 3],
    ])
    // Non-window callers may supply a partial filter or only the integer cursor.
    expect(await store.activityCurrentPage(session, 1, 2, { ownerDshSessionId }, head, 'tie-a')).toEqual(last)
    expect(await store.activityCurrentPage(session, 1, 2, filter, head)).toEqual([])
  })

  it('drops a legacy table when its colliding primary-key row is an exact match', async () => {
    await seedLeftoverActivityJournal((current) => [legacyFixtureFromActivity(current)])

    const snapshot = await store.activitySnapshot(SessionId('sess-migration'))
    expect(snapshot).toHaveLength(1)
    const db = rawDb()
    try {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal_legacy'").get(),
      ).toBeUndefined()
    } finally {
      db.close()
    }
    expect(warns.some((message) => message.includes('conflicting legacy activity journal'))).toBe(false)
  })

  it('retains a same-revision row for a different activity instead of discarding it', async () => {
    await seedLeftoverActivityJournal((current) => [
      { ...legacyFixtureFromActivity(current), activity_id: 'different-activity' },
    ])

    const snapshot = await store.activitySnapshot(SessionId('sess-migration'))
    expect(snapshot.map((activity) => activity.activityId)).toEqual(['act-current'])
    const db = rawDb()
    try {
      expect(
        db.prepare('SELECT activity_id FROM activity_journal_legacy WHERE dsh_session_id = ?').get('sess-migration'),
      ).toEqual({ activity_id: 'different-activity' })
    } finally {
      db.close()
    }
    expect(warns).toContain(
      'dsh-acp sidecar: retained 1 conflicting legacy activity journal row(s); original rows remain available',
    )
  })

  it('retains a same-activity, same-revision row when its content differs', async () => {
    await seedLeftoverActivityJournal((current) => [
      { ...legacyFixtureFromActivity(current), presentation: 'Different content' },
    ])

    const snapshot = await store.activitySnapshot(SessionId('sess-migration'))
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]?.presentation).toBe('Current activity')
    const db = rawDb()
    try {
      expect(
        db.prepare('SELECT presentation FROM activity_journal_legacy WHERE dsh_session_id = ?').get('sess-migration'),
      ).toEqual({ presentation: 'Different content' })
    } finally {
      db.close()
    }
  })

  it('imports safe rows from a mixed legacy table and retries retained conflicts idempotently on reopen', async () => {
    await seedLeftoverActivityJournal((current) => {
      const base = legacyFixtureFromActivity(current)
      return [
        { ...base, presentation: 'Conflicting revision' },
        {
          ...base,
          activity_id: 'act-safe',
          activity_seq: 2,
          revision_seq: 2,
          time: TIME_BASE + 2,
          presentation: 'Safe imported revision',
          content_index: 22,
          display_detail: '{"plan":[{"content":"Safe detail","status":"pending"}]}',
        },
      ]
    })

    expect(await store.activitySnapshot(SessionId('sess-migration'))).toMatchObject([
      { activityId: 'act-current', presentation: 'Current activity' },
      { activityId: 'act-safe', presentation: 'Safe imported revision', contentIndex: 22 },
    ])
    let db = rawDb()
    try {
      expect(db.prepare('SELECT COUNT(*) AS count FROM activity_journal_legacy').get()).toEqual({ count: 2 })
    } finally {
      db.close()
    }

    await store.dispose()
    store = createAcpSidecar({ root, now: () => TIME_BASE + 3, warn: (message) => warns.push(message) })
    expect(await store.activitySnapshot(SessionId('sess-migration'))).toHaveLength(2)
    db = rawDb()
    try {
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM activity_journal WHERE dsh_session_id = ?').get('sess-migration'),
      ).toEqual({ count: 2 })
      expect(db.prepare('SELECT COUNT(*) AS count FROM activity_journal_legacy').get()).toEqual({ count: 2 })
    } finally {
      db.close()
    }
    expect(warns.filter((message) => message.includes('conflicting legacy activity journal'))).toHaveLength(2)
  })

  it('migrates an old activity schema atomically without dropping optional columns', async () => {
    await store.dispose()
    const db = rawDb()
    try {
      db.exec(`CREATE TABLE activity_journal (
        dsh_session_id TEXT NOT NULL, activity_id TEXT NOT NULL, owner_dsh_session_id TEXT NOT NULL,
        prompt_anchor_message_id TEXT NOT NULL, activity_seq INTEGER NOT NULL,
        time INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, presentation TEXT NOT NULL,
        raw_detail TEXT, raw_detail_ref TEXT, content_index INTEGER, display_detail TEXT,
        PRIMARY KEY (dsh_session_id, activity_id)
      ) STRICT`)
      db.prepare(
        'INSERT INTO activity_journal (dsh_session_id, activity_id, owner_dsh_session_id, prompt_anchor_message_id, activity_seq, time, kind, status, presentation, content_index, display_detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'sess-old-schema',
        'act-old-schema',
        'owner-old',
        'anchor-old',
        3,
        TIME_BASE + 4,
        'plan',
        'running',
        'Old schema activity',
        31,
        '{"plan":[{"content":"Old schema detail","status":"pending"}]}',
      )
    } finally {
      db.close()
    }
    store = createAcpSidecar({ root, now: () => TIME_BASE + 5, warn: (message) => warns.push(message) })

    expect(await store.activitySnapshot(SessionId('sess-old-schema'))).toMatchObject([
      {
        activityId: 'act-old-schema',
        activitySeq: 3,
        revisionSeq: 3,
        contentIndex: 31,
        display: { plan: [{ content: 'Old schema detail', status: 'pending' }] },
      },
    ])
    const inspection = rawDb()
    try {
      expect(
        inspection
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal_legacy'")
          .get(),
      ).toBeUndefined()
      expect(
        inspection
          .prepare('SELECT content_index, display_detail FROM activity_journal WHERE activity_id = ?')
          .get('act-old-schema'),
      ).toEqual({
        content_index: 31,
        display_detail: '{"plan":[{"content":"Old schema detail","status":"pending"}]}',
      })
      expect(
        inspection
          .prepare(
            "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name IN ('activity_session_id_revision_desc', 'activity_session_anchor_id_revision_desc', 'activity_projected_subagents', 'activity_window_seq_id_revision') ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: 'activity_projected_subagents', tbl_name: 'activity_journal' },
        { name: 'activity_session_anchor_id_revision_desc', tbl_name: 'activity_journal' },
        { name: 'activity_session_id_revision_desc', tbl_name: 'activity_journal' },
        { name: 'activity_window_seq_id_revision', tbl_name: 'activity_journal' },
      ])
    } finally {
      inspection.close()
    }
  })

  it('rolls back a structurally invalid old-schema migration without renaming or dropping its source rows', async () => {
    await store.dispose()
    const old = rawDb()
    try {
      old.exec(`CREATE TABLE activity_journal (
        dsh_session_id TEXT NOT NULL, activity_id TEXT, owner_dsh_session_id TEXT NOT NULL,
        prompt_anchor_message_id TEXT NOT NULL, activity_seq INTEGER NOT NULL, revision_seq INTEGER NOT NULL,
        time INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
        raw_detail TEXT, raw_detail_ref TEXT, content_index INTEGER, display_detail TEXT
      ) STRICT`)
      old
        .prepare(
          'INSERT INTO activity_journal (dsh_session_id, activity_id, owner_dsh_session_id, prompt_anchor_message_id, activity_seq, revision_seq, time, kind, status, content_index, display_detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'sess-invalid-old-schema',
          'act-invalid-schema',
          'owner-invalid',
          'anchor-invalid',
          1,
          1,
          TIME_BASE,
          'tool',
          'running',
          45,
          '{"unavailable":"invalid"}',
        )
    } finally {
      old.close()
    }
    store = createAcpSidecar({ root, now: () => TIME_BASE + 6, warn: (message) => warns.push(message) })

    await expect(store.activitySnapshot(SessionId('sess-invalid-old-schema'))).rejects.toThrow(/presentation/)
    const inspection = rawDb()
    try {
      const schema = inspection
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal'")
        .get() as { sql: string }
      expect(schema.sql).not.toContain('PRIMARY KEY (dsh_session_id, revision_seq)')
      expect(
        inspection.prepare('SELECT activity_id, content_index, display_detail FROM activity_journal').get(),
      ).toEqual({
        activity_id: 'act-invalid-schema',
        content_index: 45,
        display_detail: '{"unavailable":"invalid"}',
      })
      expect(
        inspection
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal_legacy'")
          .get(),
      ).toBeUndefined()
    } finally {
      inspection.close()
    }
  })

  it('moves named activity indexes off a retained conflicting legacy table and keeps them on the current table after reopen', async () => {
    const current = await store.upsertActivity(MIGRATION_ACTIVITY)
    await store.dispose()
    const db = rawDb()
    try {
      db.exec(`CREATE TABLE activity_journal_legacy (
        dsh_session_id TEXT, activity_id TEXT, owner_dsh_session_id TEXT,
        prompt_anchor_message_id TEXT, activity_seq INTEGER, revision_seq INTEGER,
        time INTEGER, kind TEXT, status TEXT, presentation TEXT, raw_detail TEXT,
        raw_detail_ref TEXT, content_index INTEGER, display_detail TEXT
      ) STRICT`)
      const legacy = { ...legacyFixtureFromActivity(current), presentation: 'Preserved conflicting content' }
      db.prepare(
        'INSERT INTO activity_journal_legacy (dsh_session_id, activity_id, owner_dsh_session_id, prompt_anchor_message_id, activity_seq, revision_seq, time, kind, status, presentation, raw_detail, raw_detail_ref, content_index, display_detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        legacy.dsh_session_id,
        legacy.activity_id,
        legacy.owner_dsh_session_id,
        legacy.prompt_anchor_message_id,
        legacy.activity_seq,
        legacy.revision_seq,
        legacy.time,
        legacy.kind,
        legacy.status,
        legacy.presentation,
        legacy.raw_detail,
        legacy.raw_detail_ref,
        legacy.content_index,
        legacy.display_detail,
      )
      db.exec(`
        DROP INDEX activity_window_seq_id_revision;
        CREATE INDEX activity_window_seq_id_revision ON activity_journal_legacy(activity_seq);
        DROP INDEX activity_session_id_revision_desc;
        DROP INDEX activity_session_anchor_id_revision_desc;
        CREATE INDEX activity_session_id_revision_desc
          ON activity_journal_legacy(dsh_session_id, activity_id, revision_seq DESC);
        CREATE INDEX activity_session_anchor_id_revision_desc
          ON activity_journal_legacy(dsh_session_id, prompt_anchor_message_id, activity_id, revision_seq DESC);
      `)
    } finally {
      db.close()
    }
    store = createAcpSidecar({ root, now: () => TIME_BASE + 2, warn: (message) => warns.push(message) })

    await store.activitySnapshot(SessionId('sess-migration'))
    let inspection = rawDb()
    try {
      expect(
        inspection
          .prepare(
            "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name IN ('activity_session_id_revision_desc', 'activity_session_anchor_id_revision_desc', 'activity_projected_subagents', 'activity_window_seq_id_revision') ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: 'activity_projected_subagents', tbl_name: 'activity_journal' },
        { name: 'activity_session_anchor_id_revision_desc', tbl_name: 'activity_journal' },
        { name: 'activity_session_id_revision_desc', tbl_name: 'activity_journal' },
        { name: 'activity_window_seq_id_revision', tbl_name: 'activity_journal' },
      ])
      expect(
        inspection
          .prepare('SELECT presentation FROM activity_journal_legacy WHERE dsh_session_id = ?')
          .get('sess-migration'),
      ).toEqual({ presentation: 'Preserved conflicting content' })
    } finally {
      inspection.close()
    }

    await store.dispose()
    store = createAcpSidecar({ root, now: () => TIME_BASE + 3, warn: (message) => warns.push(message) })
    await store.activitySnapshot(SessionId('sess-migration'))
    inspection = rawDb()
    try {
      expect(
        inspection
          .prepare(
            "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name IN ('activity_session_id_revision_desc', 'activity_session_anchor_id_revision_desc', 'activity_projected_subagents', 'activity_window_seq_id_revision') ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: 'activity_projected_subagents', tbl_name: 'activity_journal' },
        { name: 'activity_session_anchor_id_revision_desc', tbl_name: 'activity_journal' },
        { name: 'activity_session_id_revision_desc', tbl_name: 'activity_journal' },
        { name: 'activity_window_seq_id_revision', tbl_name: 'activity_journal' },
      ])
    } finally {
      inspection.close()
    }
  })
})

describe('confirmed permanent session deletion', () => {
  const source = SessionId('source')
  const child = SessionId('child')
  const destination = SessionId('destination')

  it('does not create an unused sidecar and fences a late first write', async () => {
    store.purgeDeletedSessions([])
    store.purgeDeletedSessions([source])
    expect(store.isSessionDeleted(source)).toBe(true)
    expect(store.isSessionDeleted(child)).toBe(false)
    expect(fs.existsSync(dbFile())).toBe(false)
    await expect(store.append(source, { kind: 'binding', data: BINDING_A })).rejects.toThrow('ACP_SESSION_DELETED')
    await store.append(child, { kind: 'binding', data: BINDING_B })
    expect(await latestBinding(child)).toBeDefined()
  })

  it('fences the ID while another writer owns SQLite and resumes with a clean retry', async () => {
    await store.append(source, { kind: 'permission', data: permissionData('locked') })
    const queued = [source, child].map((id) =>
      store.append(id, { kind: 'replay-assessment', data: { status: 'matched' } }),
    )
    using db = rawDb()
    db.exec('BEGIN IMMEDIATE')
    try {
      expect(() => store.purgeDeletedSessions([source])).toThrow(/locked|busy/)
      expect(store.isSessionDeleted(source)).toBe(true)
      expect(store.isSessionDeleted(child)).toBe(false)
      await Promise.all(queued)
      await expect(store.list(source)).rejects.toThrow(/locked|busy/)
      await expect(store.activitySnapshot(source, 10)).rejects.toThrow(/locked|busy/)
      expect(db.prepare('SELECT * FROM audit').all()).toHaveLength(1)
    } finally {
      db.exec('ROLLBACK')
    }
    store.purgeDeletedSessions([source])
    await Promise.resolve()
    expect(db.prepare('SELECT dsh_session_id FROM audit').all()).toEqual([{ dsh_session_id: child }])
    expect(await store.list(source)).toEqual([])
    expect(store.isSessionDeleted(source)).toBe(true)
  })

  it('purges the whole batch or none, guarding access during failed cleanup and preserving live fork state', async () => {
    const scope = store.initializeNativeForkScope()
    const profile = store.syncProfileInstances(['devin']).get('devin')
    for (const id of [source, child, destination]) await store.append(id, { kind: 'binding', data: BINDING_A })
    const fork = { dshSessionId: child, sourceSessionId: source, atSeq: 7 }
    await store.recordNativeFork(fork)
    await store.recordNativeFork({ ...fork, dshSessionId: destination })
    using db = rawDb()
    db.exec(`
      INSERT INTO managed_model_turns (dsh_session_id,binding_key,model,ordinal) VALUES ('source','key','model',1);
      INSERT INTO managed_model_failure_acknowledgements VALUES ('source','key',1);
      INSERT INTO managed_model_intents VALUES ('source','key','option','model',0,1);
      INSERT INTO mode_intents VALUES ('source','key','mode');
      INSERT INTO option_snapshots VALUES ('source',0,'{}');
      INSERT INTO recovery_states VALUES ('source',0,NULL,NULL,'{}');
      INSERT INTO dispatch_ledger (dsh_session_id,dispatch_key,provider,model,state,created_at)
        VALUES ('source','key','provider','model','started',1);
      INSERT INTO pending_permission_withdrawals VALUES ('source','remote','tool','request',1);
      CREATE TRIGGER fail_delete BEFORE DELETE ON dispatch_ledger BEGIN SELECT RAISE(ABORT,'busy'); END;
    `)
    expect(() => store.purgeDeletedSessions([source, SessionId('../unsafe')])).toThrow()
    expect(store.isSessionDeleted(source)).toBe(false)
    expect(() => store.purgeDeletedSessions([source, destination])).toThrow('busy')
    expect(store.isSessionDeleted(source)).toBe(true)
    expect(store.isSessionDeleted(destination)).toBe(true)
    expect(db.prepare('SELECT * FROM deleted_sessions').all()).toEqual([])
    expect(db.prepare('SELECT * FROM bindings').all()).toHaveLength(3)
    expect(db.prepare('SELECT * FROM audit').all()).toHaveLength(3)
    db.exec('DROP TRIGGER fail_delete')
    store.purgeDeletedSessions([source, destination, source])
    store.purgeDeletedSessions([destination])
    expect(db.prepare('SELECT * FROM deleted_sessions ORDER BY session_id').all()).toEqual([
      { session_id: destination },
      { session_id: source },
    ])
    // Check every owned table, including new session tables added by later migrations.
    const tables = db
      .prepare(
        `SELECT s.name FROM sqlite_schema s, pragma_table_info(s.name) c
      WHERE s.type = 'table' AND c.name = 'dsh_session_id'`,
      )
      .all()
    for (const { name } of tables)
      expect(db.prepare(`SELECT 1 FROM "${name}" WHERE dsh_session_id != ?`).get(child), String(name)).toBeUndefined()
    expect(store.initializeNativeForkScope()).toBe(scope)
    expect(store.syncProfileInstances(['devin']).get('devin')).toBe(profile)
    expect(await latestBinding(child)).toBeDefined()
    expect(await store.readNativeFork(child)).toEqual(fork)
    await store.recordNativeFork(fork)
    await expect(store.recordNativeFork({ ...fork, dshSessionId: 'late' })).rejects.toThrow('ACP_SESSION_DELETED')
    await store.dispose()
    store = createAcpSidecar({ root })
    expect(store.isSessionDeleted(source)).toBe(true)
    expect(await latestBinding(source)).toBeUndefined()
    expect(await store.readNativeFork(child)).toEqual(fork)
  })

  it('removes conflicting legacy activity, including rows owned by a deleted session, without resurrecting after reopen', async () => {
    const current = await seedLeftoverActivityJournal((row) => [
      { ...legacyFixtureFromActivity(row), presentation: 'Retained legacy detail' },
    ])
    using db = rawDb()
    db.exec(`CREATE TABLE member_model_selections(dsh_session_id TEXT PRIMARY KEY, binding_key TEXT, model_id TEXT);
      INSERT INTO member_model_selections VALUES ('owner-1','binding','model')`)
    const id = SessionId(current.dshSessionId)
    await store.upsertActivity({ ...MIGRATION_ACTIVITY, ownerDshSessionId: child, activityId: 'keep' })
    expect(db.prepare('SELECT 1 FROM activity_journal_legacy').get()).toBeDefined()
    store.purgeDeletedSessions([SessionId(current.ownerDshSessionId)])
    expect(db.prepare('SELECT 1 FROM member_model_selections').get()).toBeUndefined()
    expect(db.prepare('SELECT 1 FROM activity_journal_legacy').get()).toBeUndefined()
    await expect(store.upsertActivity(MIGRATION_ACTIVITY)).rejects.toThrow('ACP_SESSION_DELETED')
    await store.dispose()
    store = createAcpSidecar({ root })
    expect((await store.activitySnapshot(id, 10)).map((row) => row.activityId)).toEqual(['keep'])
    store.purgeDeletedSessions([id])
    expect(await store.activitySnapshot(id, 10)).toEqual([])
  })

  it('rejects stale critical writes across connections and safely drains other audits and delayed withdrawals', async () => {
    const peer = createAcpSidecar({ root })
    extraStores.push(peer)
    for (const id of [source, child]) await peer.append(id, { kind: 'permission', data: decidedData('one') })
    using db = rawDb()
    db.exec(`CREATE TRIGGER fail_withdrawal BEFORE INSERT ON pending_permission_withdrawals
      BEGIN SELECT RAISE(ABORT, 'unavailable'); END`)
    const data = {
      phase: 'decision-withdrawn',
      agentSessionId: 'agent-session-1',
      toolCallId: 'tc-1',
      requestId: 'one',
      outcome: 'cancelled',
    } as const
    for (const id of [source, child])
      await expect(peer.append(id, { kind: 'permission', data })).rejects.toThrow('ACP_PERMISSION_AUDIT_UNAVAILABLE')
    db.exec('DROP TRIGGER fail_withdrawal')
    const queued = [source, child].map((id) =>
      peer.append(id, { kind: 'replay-assessment', data: { status: 'matched' } }),
    )
    store.purgeDeletedSessions([source])
    await Promise.all(queued)
    await peer.flush()
    expect(peer.isSessionDeleted(source)).toBe(true)
    await expect(peer.append(source, { kind: 'permission', data: permissionData('late') })).rejects.toThrow(
      'ACP_SESSION_DELETED',
    )
    await expect(peer.append(source, { kind: 'binding', data: BINDING_A })).rejects.toThrow('ACP_SESSION_DELETED')
    expect(await store.list(source)).toEqual([])
    expect(db.prepare('SELECT 1 FROM pending_permission_withdrawals').get()).toBeUndefined()
    expect(await store.list(child)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'replay-assessment' }),
        expect.objectContaining({ kind: 'permission', data }),
      ]),
    )
  })

  it('erases both kinds of receipts but prevents retries from recreating deleted destinations or re-summarizing', async () => {
    const requests = store.independentSessions!
    const reserve = () => requests.reserve(source, 'digest', 'agent', 'model', 'private-identity')
    const { sessionId } = reserve()
    requests.advance(source, 'digest', 'creating', 'created', sessionId)
    const record = {
      id: '0eab6d52-9bd2-4054-83da-c7f5ed4cb1dd',
      revision: 0,
      sourceSessionId: source,
      destinationSessionId: null,
      requestedDestinationId: destination,
      sourceCwd: '/private',
      workspaceId: null,
      target: { provider: 'a', model: 'b' },
      sourceProvider: 'a',
      sourceModel: 'b',
      sourceIdentity: null,
      targetIdentity: null,
      throughSeq: 2,
      phase: 'summarizing',
      document: 'private document',
      instruction: 'private instruction',
      allowHistory: true,
      locale: 'en',
    } as const
    const pending = store.writeHandoff(record)
    const completed = store.writeHandoff({
      ...record,
      id: '1eab6d52-9bd2-4054-83da-c7f5ed4cb1dd',
      requestedDestinationId: 'requested',
      destinationSessionId: sessionId,
      phase: 'completed',
    })
    expect(requests.list(source)).toHaveLength(1)
    using db = rawDb()
    db.exec('BEGIN IMMEDIATE')
    try {
      expect(() => store.purgeDeletedSessions([destination, SessionId(sessionId)])).toThrow(/locked|busy/)
      expect(() => store.readHandoff(source)).toThrow(/locked|busy/)
      expect(() => store.readHandoff(source, pending.id)).toThrow(/locked|busy/)
    } finally {
      db.exec('ROLLBACK')
    }
    store.purgeDeletedSessions([destination, SessionId(sessionId)])
    expect(store.readHandoff(source)).toBeUndefined()
    expect(requests.list(source)).toEqual([])
    expect(reserve).toThrow('ACP_SESSION_DESTINATION_DELETED')
    expect(() => store.writeHandoff({ ...pending, revision: 0, requestedDestinationId: 'new' })).toThrow(
      'ACP_SESSION_DESTINATION_DELETED',
    )
    expect(() => store.writeHandoff({ ...completed, revision: 0, destinationSessionId: 'new' })).toThrow(
      'ACP_SESSION_DESTINATION_DELETED',
    )
    const live = requests.reserve(source, 'other', 'agent', 'model', 'identity')
    expect(() => requests.advance(source, 'other', 'creating', 'created', destination)).toThrow(
      'ACP_SESSION_DESTINATION_DELETED',
    )
    requests.advance(source, 'other', 'creating', 'created', live.sessionId)
    const surviving = SessionId(live.sessionId)
    await store.append(surviving, { kind: 'binding', data: BINDING_A })
    store.writeHandoff({
      ...record,
      id: '2eab6d52-9bd2-4054-83da-c7f5ed4cb1dd',
      requestedDestinationId: surviving,
      destinationSessionId: surviving,
      phase: 'completed',
    })
    expect(db.prepare('SELECT * FROM retired_session_requests').all()).toHaveLength(3)
    store.purgeDeletedSessions([source])
    expect(() => requests.reserve(source, 'new', 'agent', 'model', 'identity')).toThrow('ACP_SESSION_DELETED')
    expect(store.readHandoff(surviving)).toBeUndefined()
    expect(await latestBinding(surviving)).toBeDefined()
    for (const table of ['retired_session_requests', 'independent_session_requests', 'session_handoffs'])
      expect(db.prepare(`SELECT 1 FROM ${table}`).get()).toBeUndefined()
  })
})
