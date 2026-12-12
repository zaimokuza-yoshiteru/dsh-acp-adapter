import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { z } from 'zod'
import { deferredActivityDetails, type DeferredActivityDetails } from '../domain/policy/activity-summary.ts'
import {
  activityPresentationSchema,
  boundedActivityPresentation,
  type AcpActivityPresentation,
} from '../domain/policy/activity-presentation.ts'
import { redactActivityValue, redactSecretText } from '../domain/observability/redaction.ts'
import { isPlainObject } from './sidecar-values.ts'

/** Defense in depth for callers other than the built-in adapter. */
export function redactActivityDetail(value: string): string {
  try {
    return JSON.stringify(redactActivityValue(JSON.parse(value)))
  } catch {
    if (/^\s*[[{]/.test(value)) {
      // In a clipped tool activity, the complete input can precede the unfinished output.
      // Only project the independently parseable input and its tool identity.
      if (value.endsWith('… [truncated]')) {
        for (const key of [',"rawOutput":', ',"content":']) {
          const end = value.indexOf(key)
          if (end < 0) continue
          try {
            const prefix: unknown = JSON.parse(value.slice(0, end) + '}')
            if (isPlainObject(prefix) && isPlainObject(prefix.rawInput)) {
              const { toolKind, toolName, rawInput } = prefix
              const safe = JSON.stringify(redactActivityValue({ toolKind, toolName, rawInput }))
              return safe.slice(0, -1) + key + '… [truncated]'
            }
          } catch {
            // This key was nested inside the incomplete value.
          }
        }
        return '… [truncated]'
      }
      return '[activity detail unavailable]'
    }
    return redactSecretText(value)
  }
}

/** Ignore unavailable/corrupt presentation data without interpreting truncated audit text as complete files. */
export function readActivityDisplay(value: unknown): { display?: AcpActivityPresentation } {
  if (typeof value !== 'string') return {}
  try {
    return { display: boundedActivityPresentation(activityPresentationSchema.parse(JSON.parse(value))) }
  } catch {
    return { display: { unavailable: 'invalid' } }
  }
}

const maxPreviewBytes = 64 * 1024
const previewSchema = z
  .object({
    detailDeferred: z.literal(true),
    rawDetail: z.string().optional(),
    detailPaths: z.array(z.string()).optional(),
  })
  .strict()

// The 0.2 reader rejects new top-level preview fields. Use its optional
// diagnostic string for a small, versioned descriptor only for deferred file
// rows. The exact raw record and diff live in the unchanged detail frame.
const filePreviewSchema = z
  .object({
    acpFilePreview: z.literal(1),
    operation: z.enum(['write', 'edit']),
    rawDetail: z.string().optional(),
  })
  .strict()

function previewDetails(
  preview: z.infer<typeof previewSchema>,
): Pick<DeferredActivityDetails, 'rawDetail' | 'detailOperation'> {
  const raw = preview.rawDetail
  if (raw === undefined) return {}
  if (preview.detailPaths?.length && raw.startsWith('{"acpFilePreview":1,')) {
    try {
      const descriptor = filePreviewSchema.parse(JSON.parse(raw))
      return {
        detailOperation: descriptor.operation,
        ...(descriptor.rawDetail === undefined ? {} : { rawDetail: redactActivityDetail(descriptor.rawDetail) }),
      }
    } catch {
      // An older diagnostic may contain text that resembles our descriptor.
    }
  }
  return { rawDetail: redactActivityDetail(raw) }
}

/** Keep only previews that fit inside the compression saving. Exact detail is always retained independently. */
export function encodeActivityPreview(
  raw: string | null,
  display: string | null,
  availableBytes: number,
): Uint8Array | null {
  if ((display?.length ?? 2) + (raw?.length ?? 0) <= 16_384) return null
  const preview = deferredActivityDetails(
    readActivityDisplay(display).display,
    raw === null ? undefined : redactActivityDetail(raw),
  )
  if (!preview) return null
  const { detailOperation, ...stored } = preview
  if (detailOperation)
    stored.rawDetail = JSON.stringify({ acpFilePreview: 1, operation: detailOperation, rawDetail: preview.rawDetail })
  const json = Buffer.from(JSON.stringify(stored))
  if (json.length > maxPreviewBytes) return null
  const frame = zstdCompressSync(json, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  return frame.byteLength < availableBytes ? frame : null
}

export function decodeActivityPreview(frame: unknown): DeferredActivityDetails {
  try {
    if (frame instanceof Uint8Array) {
      const bytes = zstdDecompressSync(frame, { maxOutputLength: maxPreviewBytes })
      const preview = previewSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
      return {
        detailDeferred: true,
        ...previewDetails(preview),
        ...(preview.detailPaths === undefined ? {} : { detailPaths: preview.detailPaths }),
      }
    }
  } catch {
    // Report this revision as unreadable without disclosing stored values.
  }
  throw new Error('ACP_ACTIVITY_CORRUPT: invalid compressed activity preview')
}
