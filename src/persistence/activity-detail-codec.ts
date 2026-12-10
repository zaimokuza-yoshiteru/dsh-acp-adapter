import type { DatabaseSync } from 'node:sqlite'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { encodeActivityPreview } from './activity-preview.ts'

interface DetailRow {
  readonly raw_detail?: unknown
  readonly display_detail?: unknown
  readonly detail_frame?: unknown
}

export interface StoredActivityDetails {
  readonly raw_detail: string | null
  readonly display_detail: string | null
  readonly detail_frame: Uint8Array | null
  readonly detail_preview: Uint8Array | null
}

// The renderer admits at most 2 MiB of structured presentation plus 16 Ki characters
// of raw detail. Allow for JSON string escaping, and bound allocations when reading a damaged file.
const MAX_FRAME_OUTPUT = 8 * 1024 * 1024
const MIN_FRAME_INPUT = 1024
const compression = { params: { [constants.ZSTD_c_compressionLevel]: 3, [constants.ZSTD_c_checksumFlag]: 1 } }

export function encodeActivityDetails(raw: string | null, display: string | null): StoredActivityDetails {
  const inline = { raw_detail: raw, display_detail: display, detail_frame: null, detail_preview: null }
  const columnBytes = Buffer.byteLength(raw ?? '') + Buffer.byteLength(display ?? '')
  if (columnBytes < MIN_FRAME_INPUT || columnBytes > MAX_FRAME_OUTPUT) return inline
  const plain = Buffer.from(JSON.stringify([raw, display]))
  if (plain.byteLength > MAX_FRAME_OUTPUT) return inline
  const frame = zstdCompressSync(plain, compression)
  if (frame.byteLength >= columnBytes) return inline
  const preview = encodeActivityPreview(raw, display, columnBytes - frame.byteLength)
  return { raw_detail: null, display_detail: null, detail_frame: frame, detail_preview: preview }
}

export function decodeActivityDetails(row: DetailRow): Pick<DetailRow, 'raw_detail' | 'display_detail'> {
  if (row.detail_frame == null) return { raw_detail: row.raw_detail, display_detail: row.display_detail }
  if (row.detail_frame instanceof Uint8Array && row.raw_detail == null && row.display_detail == null) {
    try {
      const bytes = zstdDecompressSync(row.detail_frame, { maxOutputLength: MAX_FRAME_OUTPUT })
      const values: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (Array.isArray(values) && values.length === 2 && values.every((v) => v === null || typeof v === 'string'))
        return { raw_detail: values[0], display_detail: values[1] }
    } catch {
      // Report only the affected storage format, never the user content.
    }
  }
  throw new Error('ACP_ACTIVITY_CORRUPT: invalid compressed activity detail')
}

// v0.2.3-alpha.4.3's schema initializer inspects PRAGMA table_info (which
// excludes generated columns), then tries to add a missing display_detail.
// The duplicate-column error occurs inside its guarded open, before it can
// cache a connection. SELECT * also requires a codec-aware connection.
export function registerActivityCodec(db: DatabaseSync): void {
  db.function('dsh_acp_activity_inline_v1', { deterministic: true }, (inline) => inline)
}

export function activityDetailPackingEnabled(db: DatabaseSync): boolean {
  return (
    db.prepare("SELECT 1 FROM pragma_table_xinfo('activity_journal') WHERE name='display_detail_inline'").get() !==
    undefined
  )
}

export function setActivityPacking(db: DatabaseSync, enabled: boolean): void {
  if (activityDetailPackingEnabled(db) === enabled) return
  db.exec(
    enabled
      ? `ALTER TABLE activity_journal RENAME COLUMN display_detail TO display_detail_inline;
         ALTER TABLE activity_journal ADD COLUMN display_detail TEXT AS (dsh_acp_activity_inline_v1(display_detail_inline)) VIRTUAL`
      : `ALTER TABLE activity_journal DROP COLUMN display_detail;
         ALTER TABLE activity_journal RENAME COLUMN display_detail_inline TO display_detail`,
  )
}
