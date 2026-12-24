import type { RequestPermissionRequest, ToolCallUpdate } from '@agentclientprotocol/sdk'
import { describe, expect, it } from 'vitest'
import { claudeReviewToolCall, supportsClaudeApproval } from '../../../src/agents/review-claude.ts'
import { reviewPrompt } from '../../../src/host/approval-review/decision.ts'

// Claude Agent ACP 0.117.1 and 0.119.2, with DSH's nativeSubagentSessions capability.
const read = {
  name: 'Read',
  kind: 'read',
  title: 'Read /fixture/sample.txt',
  rawInput: { file_path: '/fixture/sample.txt' },
  locations: [{ path: '/fixture/sample.txt', line: 1 }],
  reason: 'Reason: Path is outside allowed working directories',
} as const
const bash = {
  name: 'Bash',
  kind: 'execute',
  title: 'python3 -c "print(42)"',
  rawInput: { command: 'python3 -c "print(42)"', description: 'Print test value' },
  display: 'Print test value',
  reason: 'Reason: This command requires approval',
} as const
const fetch = {
  name: 'WebFetch',
  kind: 'fetch',
  title: 'Fetch https://example.invalid',
  rawInput: { url: 'https://example.invalid', prompt: 'check' },
  display: 'check',
} as const

function fixture(call: typeof read | typeof bash | typeof fetch = read) {
  const { title, rawInput, name, kind } = call
  const toolCall = { toolCallId: 'toolu_test', title, rawInput }
  const permission = { version: 1, title, ...('reason' in call && { description: call.reason }) }
  const params: RequestPermissionRequest = {
    toolCall,
    sessionId: 'current',
    _meta: { jetbrains: { air: { version: 1, permission } } },
    options: [
      { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
      { optionId: 'allow-with-updates', name: 'Yes, and remember', kind: 'allow_always' },
      { optionId: 'reject', name: 'No', kind: 'reject_once' },
    ],
  }
  const previous: ToolCallUpdate = {
    ...structuredClone(toolCall),
    name,
    kind,
    status: 'pending',
    content: 'display' in call ? [{ type: 'content', content: { type: 'text', text: call.display } }] : [],
    ...('locations' in call && { locations: [...call.locations] }),
    _meta:
      name === 'Bash'
        ? { jetbrains: { air: { version: 1, commandTitle: call.display } } }
        : { claudeCode: { toolName: name } },
  }
  return { params, previous, permission }
}

describe('Claude actor permission evidence', () => {
  it('checks the peer version and does not inherit a child operation on the root session', () => {
    const peer = { name: '@agentclientprotocol/claude-agent-acp', title: 'Claude Agent', version: '0.119.2' }
    const { previous } = fixture()
    expect(supportsClaudeApproval(peer, [previous])).toBe(true)
    expect(supportsClaudeApproval({ ...peer, version: '0.117.1' })).toBe(true)
    expect(supportsClaudeApproval({ ...peer, version: '0.100.0' })).toBe(false)
    expect(supportsClaudeApproval({ ...peer, name: 'other' })).toBe(false)
    for (const name of ['Agent', 'Task', 'Workflow']) {
      expect(supportsClaudeApproval(peer, [{ name, toolCallId: 'child', status: 'completed' }, previous])).toBe(false)
    }
  })

  it.each([read, bash])('reviews the complete $name call but preserves explicit Ask', (call) => {
    const { params, previous } = fixture(call)
    const operation = claudeReviewToolCall(params, previous)
    expect(operation).toEqual(previous)
    expect(reviewPrompt('Check the fixture', operation!, 'en')).toContain(JSON.stringify(call.rawInput))
    // A forced ask or a safety check suppressing suggestions removes the rule option.
    params.options.splice(1, 1)
    expect(claudeReviewToolCall(params, previous)).toBeUndefined()
  })

  it('keeps WebFetch manual because a PreToolUse Ask hook produces the same three choices', () => {
    const { params, previous } = fixture(fetch)
    expect(claudeReviewToolCall(params, previous)).toBeUndefined()
  })

  it('captures a detached operation and refuses an unfamiliar policy warning', () => {
    const { params, previous, permission } = fixture()
    const operation = claudeReviewToolCall(params, previous)
    expect(operation?.rawInput).not.toBe(previous.rawInput)
    expect(operation?.rawInput).not.toBe(params.toolCall.rawInput)
    Object.assign(permission, { description: 'Requires additional user consent' })
    expect(claudeReviewToolCall(params, previous)).toBeUndefined()
  })

  it('keeps both decline-first and default-to-no prompts with the user', () => {
    const { params, previous, permission } = fixture()
    params.options.reverse()
    expect(claudeReviewToolCall(params, previous)).toBeUndefined()
    params.options.reverse()
    Object.assign(permission, { defaultToNo: true })
    expect(claudeReviewToolCall(params, previous)).toBeUndefined()
  })

  it('requires all original option IDs and scopes, including the one-time refusal', () => {
    const { params, previous } = fixture()
    params.options[2]!.kind = 'reject_always'
    expect(claudeReviewToolCall(params, previous)).toBeUndefined()
    params.options[2]!.kind = 'reject_once'
    params.options[0]!.optionId = 'exit-plan-default'
    expect(claudeReviewToolCall(params, previous)).toBeUndefined()
  })

  it.each([
    { name: 'AskUserQuestion' },
    { name: 'mcp__files__Read' },
    { kind: 'edit' },
    { status: 'completed' },
    { toolCallId: 'other' },
    { rawInput: { file_path: '/other' } },
    { locations: [{ path: '/other' }] },
    { _meta: { claudeCode: { toolName: 'Read', parentToolUseId: 'parent' } } },
    { content: [{ type: 'terminal', terminalId: 'other' }] },
  ] satisfies Partial<ToolCallUpdate>[])('rejects conflicting or delegated evidence %j', (patch) => {
    const { params, previous } = fixture()
    expect(claudeReviewToolCall(params, { ...previous, ...patch })).toBeUndefined()
  })

  it('never borrows missing input or authorizes an operation from a title alone', () => {
    const { params, previous } = fixture()
    expect(claudeReviewToolCall(params)).toBeUndefined()
    delete params.toolCall.rawInput
    expect(claudeReviewToolCall(params, previous)).toBeUndefined()
  })

  it('keeps writes with only a path and preview diff manual', () => {
    const { params, previous } = fixture()
    const content: ToolCallUpdate['content'] = [{ type: 'diff', path: read.rawInput.file_path, newText: 'sample' }]
    previous.name = 'Write'
    previous.kind = 'edit'
    previous._meta = { claudeCode: { toolName: 'Write' } }
    previous.content = content
    params.toolCall.content = content
    expect(claudeReviewToolCall(params, previous)).toBeUndefined()
  })

  it.each([
    [read, { file_path: 'relative.txt' }],
    [read, { limit: -1 }],
    [bash, { dangerouslyDisableSandbox: true }],
    [bash, { run_in_background: true }],
    [bash, { command: '' }],
  ] as const)('rejects unverified targets and extended permissions %j %j', (call, extra) => {
    const { params, previous } = fixture(call)
    previous.rawInput = { ...call.rawInput, ...extra }
    params.toolCall.rawInput = previous.rawInput
    expect(claudeReviewToolCall(params, previous)).toBeUndefined()
  })
})
