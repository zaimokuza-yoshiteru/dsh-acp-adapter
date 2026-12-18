/** Shared visible fallbacks for ACP assistant content DSH cannot render natively. */

import type * as acp from '@agentclientprotocol/sdk'
import { boundedMetadata, resourceText, resourceUri } from '../../contract/resource-metadata.ts'

export type AcpNonTextContent = Exclude<acp.ContentBlock, { readonly type: 'text' }>

/** DSH may link a bare URL or file in inline code. Keep the whole prefixed notice together.
 * Use a literal block for multiline resources or names that could break an inline span. */
function notice(text: string): string {
  if (!/[`\r\n]/.test(text)) return `\`${text}\``
  let length = 3
  for (const run of text.matchAll(/~+/g)) length = Math.max(length, run[0].length + 1)
  const fence = '~'.repeat(length)
  return `${fence}\n${text}\n${fence}`
}

function boundedEmbeddedText(value: string): string {
  const clean = resourceText(value)
  if (clean.length === 0) return '(empty text resource)'
  return clean.length > 4_096 ? `${clean.slice(0, 4_096)}\n… [ACP text resource truncated]` : clean
}

/** Native text fallback for ACP output kinds DSH cannot render directly. */
export function nonTextContentFallback(content: AcpNonTextContent): string {
  if (content.type === 'image') {
    const mime = boundedMetadata(content.mimeType) ?? 'unknown type'
    const uri = resourceUri(content.uri, true)
    return notice(
      `[ACP image (${mime}${uri === undefined ? '' : `; ${uri}`}) could not be previewed in this DSH session.]`,
    )
  }
  if (content.type === 'audio') {
    return notice(
      `[ACP audio (${boundedMetadata(content.mimeType) ?? 'unknown type'}) is available, but playback is not supported in this DSH session.]`,
    )
  }
  if (content.type === 'resource_link') {
    const name = boundedMetadata(content.title) ?? boundedMetadata(content.name) ?? 'resource'
    const mime = boundedMetadata(content.mimeType)
    const uri = resourceUri(content.uri, true)
    return notice(
      `[ACP resource: ${name}${mime === undefined ? '' : ` (${mime})`}${uri === undefined ? '' : ` — ${uri}`}. Opening this resource is not supported in this DSH session.]`,
    )
  }
  const resource = content.resource
  const mime = boundedMetadata(resource.mimeType)
  const uri = resourceUri(resource.uri, true)
  if ('text' in resource) {
    return notice(
      `[ACP embedded text resource${mime === undefined ? '' : ` (${mime})`}${uri === undefined ? '' : ` — ${uri}`}]:\n${boundedEmbeddedText(resource.text)}\n[End ACP embedded text resource.]`,
    )
  }
  return notice(
    `[ACP embedded binary resource${mime === undefined ? '' : ` (${mime})`}${uri === undefined ? '' : ` — ${uri}`} could not be previewed in this DSH session.]`,
  )
}
