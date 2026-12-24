import { isDeepStrictEqual } from 'node:util'
import type { Implementation, RequestPermissionRequest, ToolCallUpdate } from '@agentclientprotocol/sdk'
import { matchesAgentPeer } from '../contract/agent-peer.ts'
import { plainToolRecord } from './mcp-tool.ts'

// A child permission can arrive on the root session before Claude announces
// the child. Keep the prompt manual after a delegation, even if it has ended.
export function supportsClaudeApproval(
  info: Implementation | null | undefined,
  snapshots?: Iterable<ToolCallUpdate>,
): boolean {
  if (!matchesAgentPeer('claude', info)) return false
  for (const call of snapshots ?? []) {
    if (/^(Agent|Task|Workflow)$/i.test(call.name ?? '')) return false
  }
  return true
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0')
}

function integer(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}

// Claude removes the middle option for a matched ask rule or a safety check
// that suppresses suggestions. Its presence is evidence, never a grant.
// A default-to-no request puts the rejection first.
function ordinaryChoices(options: RequestPermissionRequest['options']): boolean {
  const [once, update, reject] = options
  return (
    options.length === 3 &&
    once?.optionId === 'allow-once' &&
    once.kind === 'allow_once' &&
    update?.optionId === 'allow-with-updates' &&
    update.kind === 'allow_always' &&
    reject?.optionId === 'reject' &&
    reject.kind === 'reject_once' &&
    options.every((option) => option._meta === undefined && text(option.name))
  )
}

function displayText(value: string | undefined) {
  return value ? [{ type: 'content', content: { type: 'text', text: value } }] : []
}

/** The negotiated AIR permission names the operation in the preceding tool_call.
 * Bind it to the complete input sent again with the request. Never reconstruct
 * missing file text from an earlier diff, or infer the tool from its title. */
export function claudeReviewToolCall(
  params: RequestPermissionRequest,
  previous?: ToolCallUpdate,
): ToolCallUpdate | undefined {
  const { toolCallId, title, rawInput } = params.toolCall
  const input = plainToolRecord(rawInput)
  if (
    !previous ||
    !input ||
    !text(toolCallId) ||
    !text(title) ||
    !ordinaryChoices(params.options) ||
    !isDeepStrictEqual(params.toolCall, { toolCallId, title, rawInput }) ||
    previous.toolCallId !== toolCallId ||
    previous.title !== title ||
    previous.status !== 'pending' ||
    previous.rawOutput !== undefined ||
    !isDeepStrictEqual(previous.rawInput, rawInput)
  )
    return

  const { name, kind } = previous
  const only = (...keys: string[]) => Object.keys(input).every((key) => keys.includes(key))
  let description: string | undefined
  let display: string | undefined
  let locations: ToolCallUpdate['locations']
  switch (name) {
    case 'Read': {
      const { file_path: path, offset = 1, limit = 1 } = input
      if (
        kind !== 'read' ||
        !only('file_path', 'offset', 'limit') ||
        !text(path) ||
        !path.startsWith('/') ||
        !integer(offset, 0) ||
        !integer(limit, 1)
      )
        return
      locations = [{ path, line: Math.max(1, offset) }]
      description = 'Reason: Path is outside allowed working directories'
      break
    }
    case 'Bash':
      if (
        kind !== 'execute' ||
        !only('command', 'description', 'timeout') ||
        !text(input.command) ||
        title !== input.command ||
        (input.description !== undefined && !text(input.description)) ||
        (input.timeout !== undefined && !integer(input.timeout, 1))
      )
        return
      display = input.description
      description = 'Reason: This command requires approval'
      break
    case 'WebFetch': {
      if (kind !== 'fetch' || !only('url', 'prompt') || !text(input.url) || !text(input.prompt)) return
      if (!input.url.startsWith('https://') || /[\s\\]/.test(input.url)) return
      const url = URL.parse(input.url)
      if (url?.protocol !== 'https:' || url.username || url.password) return
      display = input.prompt
      break
    }
    default:
      return
  }

  // AIR can send the shell caption in a later update, replacing the
  // original metadata. Child, MCP and safety metadata are never ignored.
  const toolMeta = { claudeCode: { toolName: name } }
  const caption = { jetbrains: { air: { version: 1, commandTitle: display } } }
  const shellCaption =
    name === 'Bash' &&
    display &&
    (isDeepStrictEqual(previous._meta, caption) || isDeepStrictEqual(previous._meta, { ...toolMeta, ...caption }))
  // A new warning or policy explanation needs a human. No free-form reason
  // is silently discarded before deciding whether to consult the reviewer.
  const permission = { version: 1, title, ...(description && { description }) }
  if (
    (!shellCaption && !isDeepStrictEqual(previous._meta, toolMeta)) ||
    !isDeepStrictEqual(params._meta, { jetbrains: { air: { version: 1, permission } } }) ||
    !isDeepStrictEqual(previous.content, displayText(display)) ||
    !isDeepStrictEqual(previous.locations, locations)
  )
    return
  return structuredClone(previous)
}
