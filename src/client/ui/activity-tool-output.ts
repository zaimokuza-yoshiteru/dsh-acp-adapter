/** ACP display content rendered as plain text in the native tool output surface. */
import { boundedMetadata as metadata, resourceText, resourceUri } from '../../contract/resource-metadata.ts'
import type { AcpLocaleKey } from './locales.ts'

type Translate = (key: AcpLocaleKey, params?: Record<string, string | number>) => string

export interface ActivityToolOutputItem {
  readonly kind: 'text' | 'image' | 'audio' | 'resource' | 'diff' | 'terminal' | 'unknown'
  readonly text: string
  /** Bounded, inert labels for a tool card. Never pass through the raw resource or a payload. */
  readonly reference?: {
    readonly name: string | undefined
    readonly mime: string | undefined
    readonly uri: string | undefined
    readonly hint: string
  }
}

export interface ActivityToolOutput {
  /** Ordered content atoms; equal kinds or equal text do not imply duplicate content. */
  readonly items: readonly ActivityToolOutputItem[]
  /** Plain text only: this is not Markdown, a link, or a saved DSH attachment reference. */
  readonly text: string
  /** Native read/diff/terminal cards do not render these resource descriptions themselves. */
  readonly hasUnrepresentedSupplement: boolean
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A display hint only. A rejected MCP approval can also mean that the
 * approval RPC failed. Neither the actor nor an inner tool's outcome is known.
 * Never search a program, a successful MCP result or arbitrary output for it.
 */
export function mcpApprovalIssue(detail: unknown): 'rejected' | 'cancelled' | undefined {
  if (!record(detail) || detail.hostProgramCalls || detail.hostTerminalOutcome || detail.hostControlOutcome) return
  const { rawInput, rawOutput, content, toolName } = detail
  if (!record(rawInput)) return
  // A mixed dispatcher/command payload may name a different tool or server.
  // Match the Codex envelope or the DSH program's own parameters only.
  const bridge =
    Object.keys(rawInput).length === 3 &&
    typeof rawInput.server === 'string' &&
    /^(?:dsh|dshteam_[a-f0-9]{16})$/.test(rawInput.server) &&
    typeof rawInput.tool === 'string' &&
    rawInput.tool.trim() !== '' &&
    record(rawInput.arguments) &&
    (toolName == null || toolName === rawInput.tool || toolName === `mcp__${rawInput.server}__${rawInput.tool}`)
  const directProgram =
    (toolName === 'run_code' || toolName === 'cua_run_code') &&
    typeof rawInput.code === 'string' &&
    Object.keys(rawInput).every((key) =>
      ['code', 'description', 'timeoutMs', 'sandbox_permissions', 'justification'].includes(key),
    )
  if (!bridge && !directProgram) return

  let caption: string | undefined
  if (content != null) {
    if (!Array.isArray(content) || content.length > 1) return
    if (content.length === 1) {
      const atom = content[0]
      if (!record(atom) || atom.type !== 'content' || !record(atom.content)) return
      if (atom.content.type !== 'text' || typeof atom.content.text !== 'string') return
      caption = atom.content.text.trim()
    }
  }
  let message: string
  if (record(rawOutput)) {
    if (
      rawOutput.result !== null ||
      Object.keys(rawOutput).length !== 2 ||
      !record(rawOutput.error) ||
      Object.keys(rawOutput.error).length !== 1 ||
      typeof rawOutput.error.message !== 'string'
    )
      return
    message = rawOutput.error.message
  } else {
    // Some program rows carry only the one-line diagnostic shown in the source card.
    if (!directProgram && rawInput.tool !== 'run_code' && rawInput.tool !== 'cua_run_code') return
    const text = rawOutput ?? caption
    if (typeof text !== 'string' || !text.trim().startsWith('error: ')) return
    message = text.trim().slice('error: '.length)
  }
  if (caption && caption !== message && caption !== `error: ${message}`) return
  if (message === 'user rejected MCP tool call') return 'rejected'
  if (message === 'user cancelled MCP tool call') return 'cancelled'
}

function resourceMetadata(value: Record<string, unknown>): string {
  return [metadata(value.title) ?? metadata(value.name), metadata(value.mimeType), resourceUri(value.uri)]
    .filter((item): item is string => item !== undefined)
    .join(' · ')
}

function boundedText(value: string, t?: Translate): string {
  const clean = resourceText(value)
  return clean.length > 4_096 ? `${clean.slice(0, 4_096)}\n${t?.('activity.output.truncated') ?? '…'}` : clean
}

function contentItems(value: unknown, t: Translate): ActivityToolOutputItem[] {
  if (Array.isArray(value)) return value.flatMap((item) => contentItems(item, t))
  if (!record(value)) return []
  if (value.type === 'content') return contentItems(value.content, t)
  if (value.type === 'text' && typeof value.text === 'string') return [{ kind: 'text', text: value.text }]
  if (value.type === 'image' || value.type === 'audio' || value.type === 'resource_link') {
    const kind = value.type === 'resource_link' ? 'resource' : value.type
    const name = metadata(value.title) ?? metadata(value.name)
    const mime = metadata(value.mimeType)
    const uri = resourceUri(value.uri)
    const description = [name, mime, uri].filter(Boolean).join(' · ')
    return [
      {
        kind,
        text: t(`activity.output.${kind}`, { metadata: description }),
        reference: { name, mime, uri, hint: t(`activity.reference.${kind}`) },
      },
    ]
  }
  if (value.type === 'resource' && record(value.resource)) {
    const resource = value.resource
    const description = resourceMetadata(resource)
    return [
      {
        kind: 'resource',
        text:
          typeof resource.text === 'string'
            ? `${t('activity.output.embeddedText', { metadata: description })}\n${boundedText(resource.text, t)}`
            : t('activity.output.binaryResource', { metadata: description }),
      },
    ]
  }
  if (value.type === 'diff')
    return [{ kind: 'diff', text: t('activity.output.diff', { path: metadata(value.path) ?? '' }) }]
  if (value.type === 'terminal')
    return [{ kind: 'terminal', text: t('activity.output.terminal', { id: metadata(value.terminalId) ?? '' }) }]
  if (typeof value.type === 'string')
    return [{ kind: 'unknown', text: t('activity.output.unknown', { type: metadata(value.type) ?? '' }) }]
  return []
}

function mcpContent(value: unknown): boolean {
  if (!record(value)) return false
  switch (value.type) {
    case 'text':
      return typeof value.text === 'string'
    case 'image':
    case 'audio':
      return typeof value.mimeType === 'string' && typeof value.data === 'string'
    case 'resource_link':
      return typeof value.name === 'string' && typeof value.uri === 'string'
    case 'resource':
      return (
        record(value.resource) &&
        typeof value.resource.uri === 'string' &&
        (typeof value.resource.text === 'string' || typeof value.resource.blob === 'string')
      )
    default:
      return false
  }
}

/** Keep error details and unfamiliar metadata in the JSON fallback, but apply the
 * same media restrictions as the normal card. Leave the journal unchanged. */
export function activityOutputJson(value: unknown, t?: Translate): string {
  const payload = record(value) && record(value.result) && Array.isArray(value.result.content) ? value.result : value
  const content = record(payload) && Array.isArray(payload.content) ? payload.content : payload
  const atoms = new Set(
    (Array.isArray(content) ? content : [content]).map((item) =>
      record(item) && item.type === 'content' ? item.content : item,
    ),
  )
  return JSON.stringify(value, (_key, atom: unknown) => {
    if (!record(atom) || !atoms.has(atom)) return atom
    if (atom.type === 'image' || atom.type === 'audio' || atom.type === 'resource_link') return mediaFields(atom)
    if (atom.type === 'resource' && record(atom.resource)) {
      const resource = atom.resource
      return {
        type: 'resource',
        resource: {
          ...mediaFields(resource),
          text: typeof resource.text === 'string' ? boundedText(resource.text, t) : undefined,
        },
      }
    }
    return atom
  })
}

function mediaFields(atom: Record<string, unknown>) {
  // Signed URLs can recur in descriptions or icon sources. Only copy inert labels.
  return {
    type: atom.type,
    name: metadata(atom.name),
    title: metadata(atom.title),
    description: metadata(atom.description),
    mimeType: metadata(atom.mimeType),
    uri: resourceUri(atom.uri),
  }
}

/** Codex wraps MCP content in a transport result. Unwrap only its known shape:
 * unknown result fields and meaningful metadata/errors retain their raw view.
 * This is display decoding, never evidence of execution or a successful status.
 */
export function mcpEnvelopeContent(value: unknown, hasHostSubcalls = false): readonly unknown[] | undefined {
  if (
    !record(value) ||
    value.error !== null ||
    Object.keys(value).some((key) => key !== 'result' && key !== 'error') ||
    !record(value.result)
  )
    return undefined
  const result = value.result
  // The Host already used this receipt to reconstruct the subcall tree.
  // A peer's metadata alone cannot establish that the program ran.
  const meta = result._meta
  const programReceipt =
    hasHostSubcalls &&
    record(meta) &&
    Object.keys(meta).length === 1 &&
    typeof meta['zaimokuza.dsh/program-call'] === 'string'
  if (
    Object.keys(result).some((key) => !['content', 'structuredContent', '_meta', 'isError'].includes(key)) ||
    result.structuredContent != null ||
    (meta != null && !programReceipt) ||
    (result.isError !== undefined && typeof result.isError !== 'boolean') ||
    !Array.isArray(result.content) ||
    !result.content.every(mcpContent)
  )
    return undefined
  return result.content
}

function rawItems(value: unknown, t: Translate): ActivityToolOutputItem[] {
  const envelope = mcpEnvelopeContent(value)
  if (envelope !== undefined) return contentItems(envelope, t)
  const items = contentItems(record(value) && Array.isArray(value.content) ? value.content : value, t)
  if (items.length > 0) return items
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return value === '' ? [] : [{ kind: 'text', text: value }]
  if ((Array.isArray(value) && value.length === 0) || (record(value) && Object.keys(value).length === 0)) return []
  try {
    const text = activityOutputJson(value, t)
    return text === undefined ? [] : [{ kind: 'text', text }]
  } catch {
    return [{ kind: 'unknown', text: t('activity.output.unknown', { type: '' }) }]
  }
}

export function joinActivityToolOutput(items: readonly ActivityToolOutputItem[]): string {
  let text = ''
  for (const item of items) {
    if (item.text === '') continue
    if (text !== '' && !text.endsWith('\n') && !item.text.startsWith('\n')) text += '\n'
    text += item.text
  }
  return text
}

/** ACP text content is the user-facing representation. Raw output is its fallback,
 * not a second copy; resource-only content still retains the raw textual result.
 * MCP raw results may themselves carry a content array or a known Codex envelope.
 * A dedicated native card must additionally render the returned resource atoms
 * inside the same tool row, because its body bypasses generic output text.
 */
export function activityToolOutput(
  rawOutput: unknown,
  content: unknown,
  t: Translate,
  terminal?: { readonly output?: string | undefined; readonly exitCode?: number | null | undefined },
): ActivityToolOutput {
  // The terminal projection already renders this protocol status as a native
  // exit badge. Only remove that exact standalone atom when its code is known.
  const display = contentItems(content, t).filter(
    (item) =>
      terminal?.exitCode === undefined ||
      terminal.exitCode === null ||
      item.kind !== 'text' ||
      item.text.trim() !== `Exited with code ${terminal.exitCode}`,
  )
  const hasDisplay = display.some((item) => item.text.trim() !== '')
  const hasText = display.some((item) => item.kind === 'text' && item.text.trim() !== '')
  const raw = !hasDisplay || !hasText ? rawItems(rawOutput, t) : []
  let items = !hasDisplay ? raw : hasText ? display : [...raw.filter((item) => item.kind === 'text'), ...display]
  // Shell stdout is already identified by the terminal projection. A provider
  // may add a separate display caption; that caption must not erase stdout.
  // Avoid adding stdout only when complete text atoms already represent it.
  const stdout = terminal?.output
  const textItems = items.filter((item) => item.kind === 'text')
  if (
    stdout !== undefined &&
    stdout !== '' &&
    !textItems.some((item) => item.text === stdout) &&
    joinActivityToolOutput(textItems) !== stdout
  )
    items = [{ kind: 'text', text: stdout }, ...items]
  return {
    items,
    text: joinActivityToolOutput(items),
    hasUnrepresentedSupplement: items.some((item) => item.kind !== 'text' && item.kind !== 'diff'),
  }
}
