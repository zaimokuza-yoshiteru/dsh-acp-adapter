import type * as acp from '@agentclientprotocol/sdk'

/** Explicit runtime binding enables Claude's draft notification extension. */
export const claudeCompatibility = {
  executableOverrideEnv: 'CLAUDE_CODE_EXECUTABLE',
  enableDraftSubagents: true,
} as const

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnly(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every((key) => key === '_meta' || keys.includes(key))
}

function isSelect(field: unknown): boolean {
  if (!record(field)) return false
  const common = ['type', 'title', 'description']
  let options: unknown
  if (field.type === 'string' && hasOnly(field, [...common, 'oneOf'])) options = field.oneOf
  else if (
    field.type === 'array' &&
    hasOnly(field, [...common, 'items']) &&
    record(field.items) &&
    hasOnly(field.items, ['anyOf'])
  )
    options = field.items.anyOf
  return (
    Array.isArray(options) &&
    options.length > 0 &&
    options.every(
      (option) =>
        record(option) &&
        hasOnly(option, ['const', 'title', 'description']) &&
        typeof option.const === 'string' &&
        option.const === option.title,
    )
  )
}

/** Claude can ask while the tool input is still streaming. Correlate the live
 * tool and verify every pair in the form before hiding any companion field. */
export function isClaudeQuestion(
  agentName: string | undefined,
  request: acp.CreateElicitationRequest,
  tool: acp.ToolCallUpdate | undefined,
): boolean {
  if (
    agentName !== '@agentclientprotocol/claude-agent-acp' ||
    request.mode !== 'form' ||
    request._meta?.codex_approval_kind !== undefined ||
    !('toolCallId' in request) ||
    typeof request.toolCallId !== 'string' ||
    !request.toolCallId.trim() ||
    tool?.toolCallId !== request.toolCallId
  )
    return false
  // Older claude-agent-acp versions identify the tool only in _meta.
  const meta = tool._meta?.claudeCode
  const legacyName = record(meta) ? meta.toolName : undefined
  if ((tool.name ?? legacyName) !== 'AskUserQuestion' || (legacyName !== undefined && legacyName !== 'AskUserQuestion'))
    return false

  const schema: unknown = request.requestedSchema
  if (
    !record(schema) ||
    schema.type !== 'object' ||
    !hasOnly(schema, ['type', 'properties', 'required']) ||
    (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.length !== 0)) ||
    !record(schema.properties)
  )
    return false
  const fields = schema.properties
  const count = Object.keys(fields).length
  if (count === 0 || count % 2 !== 0) return false
  for (let index = 0; index < count / 2; index++) {
    const key = `question_${index}`
    const custom = fields[`${key}_custom`]
    if (
      !isSelect(fields[key]) ||
      !record(custom) ||
      custom.type !== 'string' ||
      custom.title !== 'Other' ||
      !hasOnly(custom, ['type', 'title', 'description'])
    )
      return false
  }
  return true
}
