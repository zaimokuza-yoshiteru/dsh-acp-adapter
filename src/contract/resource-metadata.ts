/** Inert previews shared by ACP assistant fallbacks and native tool text. */
import { redactSecretText } from './redaction.ts'

export function resourceText(value: string): string {
  // A peer can also repeat a signed address as a title or inside an embedded document.
  const clean = value
    .replace(/\b((?:https?|file|memory):\/\/[^\s?#<>"']*)(?:[?#][^\s<>"')\]]*)?/gi, '$1')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\b(?:data:[^\s,]*,|blob:)[^\s]+/gi, '[redacted]')
  return redactSecretText(clean)
}

export function boundedMetadata(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = resourceText(value).replace(/\s+/g, ' ').trim()
  return text === '' ? undefined : text.length > 240 ? `${text.slice(0, 240)}…` : text
}

/** A location hint only. Assistant images may carry a non-openable memory:// identifier. */
export function resourceUri(value: unknown, allowMemory = false): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length > 2_048 ||
    /[\u0000-\u0020\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value)
  )
    return undefined
  try {
    const uri = new URL(value)
    if (
      !['https:', 'http:', 'file:'].includes(uri.protocol) &&
      !(allowMemory && uri.protocol === 'memory:' && uri.hostname)
    )
      return undefined
    uri.username = ''
    uri.password = ''
    uri.search = ''
    uri.hash = ''
    return boundedMetadata(uri.toString())
  } catch {
    return undefined
  }
}
