import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'
import { EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR } from '../contract/external-subagent.ts'
import { reviewHistoryIndexes } from './review-history-reader.ts'
import { independentSessionSchema } from './independent-session.ts'
import { sessionDeletionSchema } from './session-deletion.ts'
import {
  activityDetailPackingEnabled,
  decodeActivityDetails,
  registerActivityCodec,
  setActivityPacking,
} from './activity-detail-codec.ts'

const activityWindowIndex = `CREATE INDEX IF NOT EXISTS activity_window_seq_id_revision
  ON activity_journal(dsh_session_id, owner_dsh_session_id, prompt_anchor_message_id, activity_seq, activity_id, revision_seq DESC)`
const projectedActivityIndex = `CREATE INDEX IF NOT EXISTS activity_projected_subagents
  ON activity_journal(prompt_anchor_message_id, dsh_session_id, activity_id, revision_seq DESC)
  WHERE prompt_anchor_message_id = '${EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR}'`

const SCHEMA_SQL = `
${independentSessionSchema}
${sessionDeletionSchema}
CREATE TABLE IF NOT EXISTS audit (
  record_id TEXT NOT NULL,
  dsh_session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  acp_provider_id TEXT,
  acp_session_id TEXT,
  dedupe_key TEXT,
  payload TEXT NOT NULL,
  PRIMARY KEY (dsh_session_id, record_id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS audit_session_seq ON audit(dsh_session_id, seq);
${reviewHistoryIndexes}
CREATE TABLE IF NOT EXISTS pending_permission_withdrawals (
  dsh_session_id TEXT NOT NULL,
  acp_session_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  time INTEGER NOT NULL,
  PRIMARY KEY (dsh_session_id, acp_session_id, tool_call_id, request_id)
) STRICT;
CREATE TABLE IF NOT EXISTS managed_model_turns (
  dsh_session_id TEXT NOT NULL,
  binding_key TEXT NOT NULL,
  model TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  failure_ordinal INTEGER,
  cancelled_ordinal INTEGER,
  used INTEGER,
  size INTEGER,
  cost_amount REAL,
  cost_currency TEXT,
  PRIMARY KEY (dsh_session_id, binding_key, model)
) STRICT;
CREATE TABLE IF NOT EXISTS managed_model_failure_acknowledgements (
  dsh_session_id TEXT NOT NULL,
  binding_key TEXT NOT NULL,
  through_ordinal INTEGER NOT NULL CHECK (through_ordinal >= 0),
  PRIMARY KEY (dsh_session_id, binding_key)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS audit_session_dedupe ON audit(dsh_session_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS profile_instances (
  profile_id TEXT PRIMARY KEY,
  present INTEGER NOT NULL,
  incarnation TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS bindings (
  dsh_session_id TEXT PRIMARY KEY,
  time INTEGER NOT NULL,
  acp_provider_id TEXT,
  acp_session_id TEXT,
  payload TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS managed_model_intents (
  dsh_session_id TEXT PRIMARY KEY,
  binding_key TEXT NOT NULL,
  option_id TEXT NOT NULL,
  target TEXT NOT NULL,
  confirmed INTEGER NOT NULL CHECK (confirmed IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS mode_intents (
  dsh_session_id TEXT PRIMARY KEY,
  binding_key TEXT NOT NULL,
  mode_id TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS option_snapshots (
  dsh_session_id TEXT PRIMARY KEY,
  time INTEGER NOT NULL,
  payload TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS recovery_states (
  dsh_session_id TEXT PRIMARY KEY,
  time INTEGER NOT NULL,
  last_attempt_at INTEGER,
  last_user_action TEXT,
  payload TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS native_fork_sources (
  dsh_session_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS native_fork_scope (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  scope_id TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS session_handoffs (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT UNIQUE,
  revision INTEGER NOT NULL, payload TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS session_handoffs_source ON session_handoffs(source);
CREATE TABLE IF NOT EXISTS dispatch_ledger (
  dsh_session_id TEXT NOT NULL,
  dispatch_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  provenance TEXT,
  previous_guard TEXT,
  PRIMARY KEY (dsh_session_id, dispatch_key)
) STRICT;
CREATE TABLE IF NOT EXISTS activity_journal (
  dsh_session_id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  owner_dsh_session_id TEXT NOT NULL,
  prompt_anchor_message_id TEXT NOT NULL,
  activity_seq INTEGER NOT NULL,
  revision_seq INTEGER NOT NULL,
  time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  presentation TEXT NOT NULL,
  raw_detail TEXT,
  raw_detail_ref TEXT,
  PRIMARY KEY (dsh_session_id, revision_seq)
) STRICT;
`

const ACTIVITY_JOURNAL_CURRENT_SCHEMA = `CREATE TABLE activity_journal (
  dsh_session_id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  owner_dsh_session_id TEXT NOT NULL,
  prompt_anchor_message_id TEXT NOT NULL,
  activity_seq INTEGER NOT NULL,
  revision_seq INTEGER NOT NULL,
  time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  presentation TEXT NOT NULL,
  raw_detail TEXT,
  raw_detail_ref TEXT,
  PRIMARY KEY (dsh_session_id, revision_seq)
) STRICT`

const ACTIVITY_JOURNAL_BASE_COLUMNS = [
  'dsh_session_id',
  'activity_id',
  'owner_dsh_session_id',
  'prompt_anchor_message_id',
  'activity_seq',
  'revision_seq',
  'time',
  'kind',
  'status',
  'presentation',
  'raw_detail',
  'raw_detail_ref',
] as const
const ACTIVITY_JOURNAL_OPTIONAL_COLUMNS = ['content_index', 'display_detail'] as const

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_xinfo(${table})`).all() as Array<{ name?: string }>).flatMap((row) =>
      typeof row.name === 'string' ? [row.name] : [],
    ),
  )
}

/** Column names and definitions come from the adapter schema. Independent Hosts can upgrade the same database. */
function ensureColumns(db: DatabaseSync, table: string, definitions: Readonly<Record<string, string>>): void {
  const columns = tableColumns(db, table)
  for (const [column, definition] of Object.entries(definitions)) {
    if (columns.has(column)) continue
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    } catch (error) {
      // SQLite has no ADD COLUMN IF NOT EXISTS. A competing migration can win after table_info.
      if (!(error instanceof Error && 'errcode' in error && error.errcode === 1 && tableColumns(db, table).has(column)))
        throw error
    }
  }
}

function ensureActivityJournalOptionalColumns(db: DatabaseSync): void {
  ensureColumns(db, 'activity_journal', {
    display_detail: 'TEXT',
    content_index: 'INTEGER',
    detail_frame: 'BLOB',
    detail_preview: 'BLOB',
  })
}

function ensureActivityJournalIndexes(db: DatabaseSync): void {
  const indexes = [
    {
      name: 'activity_session_id_revision_desc',
      create:
        'CREATE INDEX IF NOT EXISTS activity_session_id_revision_desc ON activity_journal(dsh_session_id, activity_id, revision_seq DESC)',
    },
    {
      name: 'activity_session_anchor_id_revision_desc',
      create:
        'CREATE INDEX IF NOT EXISTS activity_session_anchor_id_revision_desc ON activity_journal(dsh_session_id, prompt_anchor_message_id, activity_id, revision_seq DESC)',
    },
    // Avoid scanning large detail frames for the rare entry stored under another session.
    {
      name: 'activity_cross_session_owner',
      create:
        'CREATE INDEX IF NOT EXISTS activity_cross_session_owner ON activity_journal(owner_dsh_session_id) WHERE owner_dsh_session_id != dsh_session_id',
    },
    { name: 'activity_projected_subagents', create: projectedActivityIndex },
    { name: 'activity_window_seq_id_revision', create: activityWindowIndex },
  ] as const
  const findOwner = db.prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?")
  for (const index of indexes) {
    const owner = findOwner.get(index.name) as { tbl_name?: unknown } | undefined
    if (owner?.tbl_name === 'activity_journal_legacy') db.exec(`DROP INDEX ${index.name}`)
    db.exec(index.create)
  }
}

/**
 * Import one legacy journal while the caller holds BEGIN IMMEDIATE. Existing
 * primary keys are accepted only when every source field maps to the same
 * stored value; conflicting history stays in the legacy table for later
 * diagnosis/retry. This function never logs row contents.
 */
function copyLegacyActivityRows(db: DatabaseSync): number {
  const legacyColumns = tableColumns(db, 'activity_journal_legacy')
  const targetColumns = [
    ...ACTIVITY_JOURNAL_BASE_COLUMNS,
    ...ACTIVITY_JOURNAL_OPTIONAL_COLUMNS.filter((column) => legacyColumns.has(column)),
  ]
  const source = targetColumns.map((column) => {
    let expression: string = column
    if (column === 'revision_seq' && !legacyColumns.has('revision_seq')) expression = 'activity_seq'
    if (column === 'time' && !legacyColumns.has('time')) expression = '0'
    if ((column === 'raw_detail' || column === 'raw_detail_ref') && !legacyColumns.has(column)) expression = 'NULL'
    return `${expression} AS ${column}`
  })
  const rows = db.prepare(`SELECT ${source.join(', ')} FROM activity_journal_legacy`).iterate() as IterableIterator<
    Record<string, SQLOutputValue>
  >
  const packed = activityDetailPackingEnabled(db)
  const writeColumns = targetColumns.map((name) =>
    name === 'display_detail' && packed ? 'display_detail_inline' : name,
  )
  const insert = db.prepare(
    `INSERT OR IGNORE INTO activity_journal (${writeColumns.join(', ')}) VALUES (${targetColumns.map(() => '?').join(', ')})`,
  )
  const selectExisting = db.prepare(
    `SELECT ${targetColumns.join(', ')}, detail_frame FROM activity_journal WHERE dsh_session_id = ? AND revision_seq = ?`,
  )
  let conflicts = 0
  for (const row of rows) {
    const values = targetColumns.map((column) => row[column] ?? null) as SQLInputValue[]
    insert.run(...values)
    const existing = selectExisting.get(row.dsh_session_id ?? null, row.revision_seq ?? null) as
      Record<string, SQLOutputValue> | undefined
    if (existing !== undefined && existing.detail_frame != null)
      Object.assign(existing, decodeActivityDetails(existing))
    if (existing === undefined || !targetColumns.every((column, index) => Object.is(existing[column], values[index]))) {
      conflicts += 1
    }
  }
  return conflicts
}

/** Set the codec guard only when this Host creates the sidecar. Existing stores keep their on-disk format. */
function initializeSidecarTables(db: DatabaseSync): void {
  const hasSchema = db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1')
  if (hasSchema.get()) {
    db.exec(SCHEMA_SQL)
    return
  }

  // A concurrent (possibly older) Host may initialize the empty schema before we acquire the writer lock.
  db.exec('BEGIN IMMEDIATE')
  try {
    const creating = hasSchema.get() === undefined
    db.exec(SCHEMA_SQL)
    if (creating) {
      ensureActivityJournalOptionalColumns(db)
      setActivityPacking(db, true)
    }
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

/** Inspect previous schemas under the same SQLite write locks used to copy their rows. */
export function migrateSidecarSchema(db: DatabaseSync, warn: (message: string) => void): boolean {
  registerActivityCodec(db)
  initializeSidecarTables(db)
  // v2 databases predate the recovery columns/table. Migrate by schema
  // inspection so an old sidecar remains readable without a reset.
  ensureColumns(db, 'recovery_states', { last_attempt_at: 'INTEGER', last_user_action: 'TEXT' })
  ensureColumns(db, 'dispatch_ledger', { provenance: 'TEXT', previous_guard: 'TEXT' })
  ensureColumns(db, 'managed_model_intents', { revision: 'INTEGER NOT NULL DEFAULT 1' })
  ensureColumns(db, 'managed_model_turns', { cancelled_ordinal: 'INTEGER' })
  // Only RC.5 stored pending teammate choices here. New databases use the Host's durable selection.
  const hasLegacyMemberSelections =
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'member_model_selections'").get() !==
    undefined
  if (hasLegacyMemberSelections) {
    ensureColumns(db, 'member_model_selections', { session_seq: 'INTEGER', native_selection_key: 'TEXT' })
  }
  let activityLegacyConflictCount = 0
  const activitySql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal'").get() as
      { sql?: unknown } | undefined
  )?.sql
  if (typeof activitySql === 'string' && !activitySql.includes('PRIMARY KEY (dsh_session_id, revision_seq)')) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const activitySqlNow = (
        db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal'").get() as
          { sql?: unknown } | undefined
      )?.sql
      if (
        typeof activitySqlNow === 'string' &&
        !activitySqlNow.includes('PRIMARY KEY (dsh_session_id, revision_seq)')
      ) {
        db.exec('ALTER TABLE activity_journal RENAME TO activity_journal_legacy')
        db.exec(ACTIVITY_JOURNAL_CURRENT_SCHEMA)
        ensureActivityJournalOptionalColumns(db)
        const conflicts = copyLegacyActivityRows(db)
        if (conflicts === 0) db.exec('DROP TABLE activity_journal_legacy')
        ensureActivityJournalIndexes(db)
        activityLegacyConflictCount = conflicts
        db.exec('COMMIT')
      } else {
        db.exec('COMMIT')
      }
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* preserve original */
      }
      throw error
    }
  }
  // Recovery after a prior interrupted migration. Check under the write lock
  // again before copying or dropping the retained legacy table.
  ensureActivityJournalOptionalColumns(db)
  const legacyRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal_legacy'")
    .get()
  const newActivitySql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal'").get() as
      { sql?: unknown } | undefined
  )?.sql
  if (
    legacyRow !== undefined &&
    typeof newActivitySql === 'string' &&
    newActivitySql.includes('PRIMARY KEY (dsh_session_id, revision_seq)')
  ) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const legacyExists = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal_legacy'")
        .get()
      const currentSql = (
        db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal'").get() as
          { sql?: unknown } | undefined
      )?.sql
      if (
        legacyExists !== undefined &&
        typeof currentSql === 'string' &&
        currentSql.includes('PRIMARY KEY (dsh_session_id, revision_seq)')
      ) {
        ensureActivityJournalOptionalColumns(db)
        const conflicts = copyLegacyActivityRows(db)
        if (conflicts === 0) db.exec('DROP TABLE activity_journal_legacy')
        ensureActivityJournalIndexes(db)
        activityLegacyConflictCount = conflicts
        db.exec('COMMIT')
      } else {
        db.exec('COMMIT')
      }
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* preserve original */
      }
      throw error
    }
  }
  ensureActivityJournalOptionalColumns(db)
  // Old journals can predate revision_seq. Create their read indexes after the schema is current.
  ensureActivityJournalIndexes(db)
  if (activityLegacyConflictCount > 0) {
    warn(
      `dsh-acp sidecar: retained ${String(activityLegacyConflictCount)} conflicting legacy activity journal row(s); original rows remain available`,
    )
  }
  return hasLegacyMemberSelections
}
