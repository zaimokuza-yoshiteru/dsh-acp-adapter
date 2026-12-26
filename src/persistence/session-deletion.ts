import type { DatabaseSync } from 'node:sqlite'

/** Only identifiers survive. A retired request is scoped to its still-live source. */
export const sessionDeletionSchema = `
CREATE TABLE IF NOT EXISTS deleted_sessions (session_id TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS retired_session_requests (
  source_id TEXT NOT NULL, request_key TEXT NOT NULL, PRIMARY KEY (source_id, request_key)
) STRICT, WITHOUT ROWID;`

const sessionTables = [
  'audit',
  'pending_permission_withdrawals',
  'managed_model_turns',
  'managed_model_failure_acknowledgements',
  'bindings',
  'managed_model_intents',
  'mode_intents',
  'option_snapshots',
  'recovery_states',
  'native_fork_sources',
  'dispatch_ledger',
  'activity_journal',
]

const gone = '(SELECT value FROM json_each(:ids))'

// A session may be deleted after native creation but before the destination receipt commits.
const handoffDestination = (prefix: string) =>
  `coalesce(${prefix}destination, CASE WHEN json_valid(${prefix}payload) THEN json_extract(${prefix}payload, '$.requestedDestinationId') END)`

const requests = [
  {
    table: 'session_handoffs',
    source: 'source',
    key: 'id',
    kind: 'handoff',
    destination: handoffDestination,
  },
  {
    table: 'independent_session_requests',
    source: 'source_id',
    key: 'request_key',
    kind: 'create',
    destination: (prefix: string) => prefix + 'destination_id',
  },
]

/**
 * Called under BEGIN IMMEDIATE. Install guards with the first deletion so already-open
 * connections, including a retiring Loader, cannot reinsert late replies or queued audits.
 * A withdrawn decision has no remaining projection to repair, so its retry can settle.
 */
export function purgeSessionRows(db: DatabaseSync, sessions: ReadonlySet<string>): void {
  const batch = { ids: JSON.stringify([...sessions]) }
  db.prepare(`INSERT OR IGNORE INTO deleted_sessions SELECT * FROM ${gone}`).run(batch)
  const tables = [...sessionTables]
  for (const legacy of ['member_model_selections', 'activity_journal_legacy']) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(legacy)) tables.push(legacy)
  }
  for (const table of tables) {
    const journal = table === 'activity_journal' || table === 'activity_journal_legacy'
    const owner = journal ? ' OR NEW.owner_dsh_session_id IN deleted_sessions' : ''
    // Existing children keep their immutable parent ID and cut. The parent no longer grants history.
    const parent =
      table === 'native_fork_sources' ? " OR json_extract(NEW.payload, '$.sourceSessionId') IN deleted_sessions" : ''
    const reject = table === 'pending_permission_withdrawals' ? 'IGNORE' : "ABORT, 'ACP_SESSION_DELETED'"
    db.exec(`CREATE TRIGGER IF NOT EXISTS guard_deleted_${table} BEFORE INSERT ON ${table}
      WHEN NEW.dsh_session_id IN deleted_sessions${owner}${parent}
      BEGIN SELECT RAISE(${reject}); END`)
    db.prepare(`DELETE FROM ${table} WHERE dsh_session_id IN ${gone}`).run(batch)
    if (journal)
      db.prepare(
        `DELETE FROM ${table} WHERE owner_dsh_session_id != dsh_session_id AND owner_dsh_session_id IN ${gone}`,
      ).run(batch)
  }

  // Dropping a receipt alone would turn a retry into a new creation or a second summary prompt.
  for (const { table, source, key, kind, destination } of requests) {
    for (const action of ['INSERT', 'UPDATE']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS guard_deleted_${table}_${action} BEFORE ${action} ON ${table}
        BEGIN
          SELECT RAISE(ABORT, 'ACP_SESSION_DELETED') WHERE NEW.${source} IN deleted_sessions;
          SELECT RAISE(ABORT, 'ACP_SESSION_DESTINATION_DELETED')
          WHERE ${destination('NEW.')} IN deleted_sessions
             OR EXISTS (SELECT 1 FROM retired_session_requests
               WHERE source_id = NEW.${source} AND request_key = '${kind}:' || NEW.${key});
        END`)
    }
    db.prepare(
      `INSERT OR IGNORE INTO retired_session_requests
      SELECT ${source}, '${kind}:' || ${key} FROM ${table}
      WHERE ${destination('')} IN ${gone} AND ${source} NOT IN deleted_sessions`,
    ).run(batch)
    db.prepare(`DELETE FROM ${table} WHERE ${source} IN ${gone} OR ${destination('')} IN ${gone}`).run(batch)
  }
  db.prepare(`DELETE FROM retired_session_requests WHERE source_id IN ${gone}`).run(batch)
}
