import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import { expect, it } from 'vitest'
import { readReviewDecision, reviewPrompt } from '../../../src/host/approval-review/decision.ts'
import { redactLegacyPermissionInput, summarizeRawInputForAudit } from '../../../src/domain/policy/events.ts'
import { redactSecretText } from '../../../src/contract/redaction.ts'

const action: ToolCallUpdate = {
  toolCallId: 'write:1',
  name: 'write',
  rawInput: { file_path: 'README', content: 'Correct a typo' },
}

it.each([
  'sh -c "TOKEN=PRIVATE curl https://example.test/report"',
  'sh -c "echo token=PRIVATE" && deploy',
  'sh -c "echo token=PRIVATE" argument',
  "bash -lc 'echo token=PRIVATE' && deploy",
  'sh -c "echo token=PRIVATE" && echo "deploy"',
  'sh -c "echo --token PRIVATE" && deploy',
  'echo token=PRIVATE&&deploy',
  'echo token=PRIVATE||fallback',
  'tool --token PRIVATE&&deploy',
  'tool --token PRIVATE||fallback',
  'sh -c "echo token=PRIVATE&&deploy"',
  'echo token=PRIVATE;deploy',
  'echo token=PRIVATE|deploy',
  'tool --token PRIVATE;deploy',
  'tool --token PRIVATE|deploy',
  'sh -lc "TOKEN=PRIVATE; echo done"',
  'sh -ce "TOKEN=PRIVATE git status && deploy"',
  'bash -c -- "TOKEN=PRIVATE git status && deploy"',
])('keeps every operation visible to reviewers and the audit in %s', (command) => {
  const rawInput = { command }
  const expected = command.replace('PRIVATE', '<redacted>')
  const audit = { command: expected.replace('--token ', '--token=') }
  const review = reviewPrompt('Check the report', { toolCallId: 'check', name: 'shell', rawInput }, 'en')
  expect(redactSecretText(command)).toBe(expected)
  expect(redactSecretText(expected)).toBe(expected)
  expect(JSON.parse(summarizeRawInputForAudit(rawInput).summary)).toEqual(audit)
  expect(review).toContain(JSON.stringify(audit))
})

it.each([
  'tool token="PRIVATE&&HIDDEN" --ok',
  "tool --token 'PRIVATE||HIDDEN' --ok",
  'curl https://example.invalid/?token=PRIVATE&session=HIDDEN',
  'curl https://example.invalid/?token=PRIVATE&&session=HIDDEN',
  'curl https://example.invalid/?token=PRIVATE;session=HIDDEN',
  'tool --token "PRIVATE;HIDDEN" --ok',
])('keeps quoted and URL credentials together in %s', (command) => {
  const rawInput = { command }
  const review = reviewPrompt('Check the report', { toolCallId: 'check', name: 'shell', rawInput }, 'en')
  for (const safe of [redactSecretText(command), summarizeRawInputForAudit(rawInput).summary, review]) {
    expect(safe).not.toMatch(/PRIVATE|HIDDEN/)
    expect(safe).toContain('<redacted>')
  }
})

it.each([
  'tool "--token=HIDDEN"PRIVATE --json',
  'tool "--token="PRIVATE --json',
  'tool "--token="HIDDEN,PRIVATE --json',
  'tool --token=[PRIVATE --json && deploy',
  "curl -H 'X-Token: {PRIVATE' --json && deploy",
  "tool 'access_key=HIDDEN'PRIVATE --json",
  'tool "--token=HIDDEN"more" PRIVATE" --json',
  'curl -H "input_tokens: HIDDEN PRIVATE" --json',
  'curl -H "inputTokens: 42 PRIVATE" --json',
])('masks the full credential word and retains the next option in %s', (command) => {
  const rawInput = { command }
  const review = reviewPrompt('Review', { toolCallId: 'check', name: 'shell', rawInput }, 'en')
  for (const safe of [redactSecretText(command), summarizeRawInputForAudit(rawInput).summary, review]) {
    expect(safe).not.toMatch(/HIDDEN|PRIVATE/)
    expect(safe).toContain('--json')
  }
})

it.each([
  'inputTokens=2,outputTokens=1',
  'input_tokens=2,output_tokens=1',
  'tool --max-tokens=80 --token-count=3 --tokenizer=standard',
])('keeps public usage metadata visible in %s', (command) => {
  expect(redactSecretText(command)).toBe(command)
  expect(JSON.parse(summarizeRawInputForAudit({ command }).summary)).toEqual({ command })
})

it.each([
  { headers: { Cookie: 'sid=private-fixture; other=second-fixture' } },
  { headers: [['Set-Cookie', 'sid=private-fixture; Path=/second-fixture']] },
  { headers: [{ name: 'cOOkie', value: 'sid=private-fixture; other=second-fixture' }] },
  { headers: ['Cookie: sid=private-fixture; other=second-fixture'] },
])('withholds the complete Cookie header from both the audit and model while retaining the request target', (input) => {
  const url = 'https://cookie.example.invalid/documentation'
  const rawInput = { url, ...input }
  const prior = structuredClone(rawInput)
  const prompt = reviewPrompt('Read the documentation', { toolCallId: 'fetch-1', name: 'webfetch', rawInput }, 'en')
  const { summary } = summarizeRawInputForAudit(rawInput)
  for (const text of [summary, prompt]) {
    expect(text).not.toMatch(/private-fixture|second-fixture/)
    expect(text).toContain(url)
  }
  expect(rawInput).toEqual(prior)
})

it.each([
  { headers: { 'X-Api-Key': 'private-fixture', Accept: 'text/plain' } },
  {
    headers: [
      ['Authorization', 'private-fixture'],
      ['Accept', 'text/plain'],
    ],
  },
  { rawHeaders: ['Accept', 'text/plain', 'x-aPi-kEy', 'private-fixture'] },
  {
    headers: [
      { name: 'Proxy-Authorization', value: 'private-fixture' },
      { name: 'Accept', value: 'text/plain' },
    ],
  },
  {
    headers: [
      { key: 'X-Auth-Token', value: 'private-fixture' },
      { key: 'Accept', value: 'text/plain' },
    ],
  },
])('masks credentials in HTTP header collections and preserves the other operation evidence', (headers) => {
  const url = 'https://docs.example.invalid/token/usage'
  const rawInput = { url, ...headers, references: [url, 'usage-guide', 'secrets.md', 'changes.md'] }
  const prompt = reviewPrompt('Read the documentation', { toolCallId: 'fetch', name: 'fetch', rawInput }, 'en')
  const { summary } = summarizeRawInputForAudit(rawInput)
  for (const text of [prompt, summary]) {
    expect(text).not.toContain('private-fixture')
    expect(text).toContain('<redacted>')
    expect(text).toContain('text/plain')
    expect(text).toContain(JSON.stringify(rawInput.references))
  }
})

it('keeps the target and other arguments when a command or JSON text embeds a credential header', () => {
  const target = 'https://cookie.example.invalid/set-cookie/documentation'
  const publicArgs = ' --output fixture.txt'
  for (const [input, expected] of [
    ["fetch -H 'Cookie: sid=private-fixture; pref=second-fixture'", "fetch -H 'Cookie: <redacted>'"],
    ['fetch -H "Set-Cookie: sid=private-fixture; Path=/second-fixture"', 'fetch -H "Set-Cookie: <redacted>"'],
    ['fetch -H "Cookie: sid=\\"private-fixture\\"; pref=second-fixture"', 'fetch -H "Cookie: <redacted>"'],
    ['fetch -H \\"Cookie: sid=private-fixture; pref=second-fixture\\"', 'fetch -H \\"Cookie: <redacted>\\"'],
    ['{"headers":{"Cookie":"sid=private-fixture; pref=second-fixture"}}', '{"headers":{"Cookie":"<redacted>"}}'],
    ["fetch -H 'Authorization: Custom private-fixture second-fixture'", "fetch -H 'Authorization: <redacted>'"],
    ['fetch -H "X-Api-Key: private-fixture second-fixture"', 'fetch -H "X-Api-Key: <redacted>"'],
    ['{"headers":{"X-Api-Key":"private-fixture second-fixture"}}', '{"headers":{"X-Api-Key":"<redacted>"}}'],
    ['fetch -H "X-Example: cookie documentation"', 'fetch -H "X-Example: cookie documentation"'],
  ] as const) {
    const rawInput = { command: input + ' ' + target + publicArgs }
    const prompt = reviewPrompt('Check the documentation', { toolCallId: 'one', name: 'shell', rawInput }, 'en')
    const { summary } = summarizeRawInputForAudit(rawInput)
    const legacy = redactLegacyPermissionInput({
      phase: 'asked',
      toolCall: { rawInputSummary: JSON.stringify(rawInput) },
    })
    const sanitized = { command: expected + ' ' + target + publicArgs }
    expect(prompt).toContain(JSON.stringify(sanitized))
    expect(JSON.parse(summary)).toEqual(sanitized)
    expect(legacy.toolCall).toEqual({ rawInputSummary: JSON.stringify(sanitized) })
  }
})

it('masks a complete HTTP credential field and retains the next public field and URL', () => {
  const rawInput = {
    url: 'https://example.invalid/guide',
    headers:
      'Authorization: Custom private-fixture second-fixture\r\nAccept: text/plain\r\nX-Api-Key: first part\r\n second-fixture\r\nX-Request-Id: public-id',
  }
  const prompt = reviewPrompt('Read the guide', { toolCallId: 'fetch', name: 'fetch', rawInput }, 'en')
  const audit = summarizeRawInputForAudit(rawInput)
  const expected = 'Authorization: <redacted>\r\nAccept: text/plain\r\nX-Api-Key: <redacted>\r\nX-Request-Id: public-id'
  expect(prompt).toContain(JSON.stringify(expected))
  expect(JSON.parse(audit.summary)).toEqual({ ...rawInput, headers: expected })
})

it('omits a credential-bearing field name from the audit and hands an obscured operation to the user', () => {
  const rawInput = { 'password=private-fixture': 'value-fixture', url: 'https://example.invalid/guide' }
  expect(JSON.parse(summarizeRawInputForAudit(rawInput).summary)).toEqual({ url: rawInput.url })
  expect(() => reviewPrompt('Read the guide', { toolCallId: 'fetch', name: 'fetch', rawInput }, 'en')).toThrow(
    /redaction/,
  )
})

it.each([
  ['zh-CN', 'Check the document', 'a short Chinese sentence'],
  ['en', '检查文档', 'a short English sentence'],
  [undefined, '检查文档', 'in the language of the original user task, or in English if its language is unclear'],
] as const)('selects the reason language with host preference %s', (locale, task, instruction) => {
  const prompt = reviewPrompt(task, action, locale)
  expect(prompt).toContain(instruction)
  expect(prompt).toContain(`Original user task: ${JSON.stringify(task)}\nPending action data:`)
})

it('requires a complete action, redacts known secret values and refuses truncation', () => {
  const prompt = reviewPrompt(
    'Check the local documentation',
    {
      ...action,
      name: 'shell',
      rawInput: { token: 'test-secret', command: 'git status', unused: 'x'.repeat(600) + ' tail-evidence' },
    },
    'en',
  )
  expect(prompt).toContain('tail-evidence')
  expect(prompt).not.toContain('test-secret')
  expect(() => reviewPrompt('Check', { toolCallId: 'a', title: 'Approve' }, 'en')).toThrow(/Incomplete/)
  expect(() =>
    reviewPrompt('Check', { ...action, name: 'shell', rawInput: { command: 'x'.repeat(65536) + ' tail' } }, 'en'),
  ).toThrow(/budget/)
})

it.each([
  ['expands_access', 'high'],
  ['exposes_sensitive_data', 'high'],
  ['irreversible_loss', 'high'],
  ['other_high', 'high'],
  ['routine', 'not_high'],
  ['unknown', 'unknown'],
])('classifies the effect %s independently of explicit authorization', (effect, risk) => {
  const decision = { effect, authorization: 'within_scope', reason: 'The reviewed operation' }
  const json = JSON.stringify(decision, null, 2)
  for (const block of [json, '```json\n' + json + '\n```', '\r\n```json\r\n' + json + '\r\n```\r\n'])
    expect(readReviewDecision(block)).toEqual({ ...decision, risk })
})

it('keeps intrinsic risk separate from user scope and redacts the suggested next action', () => {
  const summary = readReviewDecision(
    JSON.stringify({
      effect: 'routine',
      authorization: 'conflicts',
      reason: 'The requested read-only review does not need this file edit.',
      alternative: 'Describe the proposed edit in the reply. Authorization: Bearer ghp_FAKE0FAKE0FAKE0FAKE0',
    }),
  )
  expect(summary).toMatchObject({ risk: 'not_high', authorization: 'conflicts' })
  expect(summary.alternative).toContain('Describe the proposed edit')
  expect(summary.alternative).not.toContain('FAKE0')
  const wire = { effect: summary.effect, authorization: summary.authorization, reason: summary.reason }
  expect(readReviewDecision(JSON.stringify({ ...wire, authorization: 'unclear' })).authorization).toBe('unclear')
  expect(
    readReviewDecision(JSON.stringify({ ...wire, reason: 'The label says "reason": this is evidence.' })).reason,
  ).toContain('"reason":')
})

it('keeps file mentions literal for CLI reviewers without changing the decoded evidence', () => {
  const task = 'Review @/tmp/fixture.md'
  const prompt = reviewPrompt(task, { toolCallId: 'one', name: 'read', rawInput: { path: '@/tmp/fixture.md' } }, 'en')
  expect(prompt).not.toContain('@')
  expect(JSON.parse(prompt.split('Original user task: ')[1]!.split('\n')[0]!)).toBe(task)
  expect(JSON.stringify(JSON.parse(prompt.split('Pending action data: ')[1]!))).toContain('@/tmp/fixture.md')
})

it('retains the URL target without its credentials throughout the review', () => {
  const url = 'https://user%40org:p%40ss@example.invalid/@team'
  const safe = 'https://<redacted>@example.invalid/@team'
  const prompt = reviewPrompt(
    `Read ${url}`,
    { toolCallId: 'tool', name: 'shell', rawInput: { command: `read ${url}` } },
    'en',
  )
  expect(prompt).not.toContain('@')
  expect(JSON.parse(prompt.split('Original user task: ')[1]!.split('\n')[0]!)).toBe(`Read ${safe}`)
  expect(JSON.stringify(JSON.parse(prompt.split('Pending action data: ')[1]!))).toContain(`read ${safe}`)
  expect(prompt).not.toContain('p%40ss')
  expect(
    readReviewDecision(
      JSON.stringify({
        effect: 'routine',
        authorization: 'conflicts',
        reason: `Skip ${url}`,
        alternative: `Read ${url}`,
      }),
    ),
  ).toMatchObject({ reason: `Skip ${safe}`, alternative: `Read ${safe}` })
})

it('rejects prose, multiple answers and ambiguous or incomplete decisions inside or outside a fence', () => {
  const json = '{"reason":"Public access","authorization":"conflicts","effect":"expands_access"}'
  const fence = '```json\n' + json + '\n```'
  for (const text of [
    '<summary>Routine.</summary>',
    '{"risk":"not_high","authorization":"within_scope","reason":"Previous unclassified format"}',
    '{"effect":"__proto__","authorization":"within_scope","reason":"Unknown effect"}',
    'Explanation\n' + fence,
    fence + '\nExplanation',
    fence + '\n' + fence,
    '```json\n' + json + json + '\n```',
    '```json\n{"effect":"expands_access","effect":"routine","authorization":"within_scope","reason":"a"}\n```',
    '```\n' + json + '\n```',
    '```text\n' + json + '\n```',
    '{"effect":"expands_access","effect":"routine","authorization":"within_scope","reason":"a"}',
    '{"reason":"x","effect":"medium","authorization":"within_scope"}',
    '{"effect":"routine","authorization":"within_scope","reason":""}',
    '{"effect":"routine","authorization":"within_scope","reason":"a","allow":true}',
    '{"effect":"routine","reason":"Missing required authorization"}',
    '{"effect":"routine","authorization":"probably","reason":"a"}',
    '{"effect":"routine","authorization":"within_scope","reason":"a","alternative":{}}',
    '{"effect":"routine","authorization":"within_scope","reason":"a","alternative":"  "}',
    '{"effect":"routine","authorization":"unclear","reason":"a","authorization":"within_scope"}',
    '{"effect":"expands_access","authorization":"conflicts","reason":"a","alternative":"x","alternative":"y"}',
    JSON.stringify({ effect: 'expands_access', authorization: 'conflicts', reason: 'a', alternative: 'a'.repeat(301) }),
  ])
    expect(() => readReviewDecision(text)).toThrow()
})

it.each(['bash', 'shell', 'pwsh', 'exec', 'run_command', undefined])(
  'requires a command or a complete argument vector for %s before AI review',
  (name) => {
    const prompt = (rawInput: unknown) =>
      reviewPrompt('Check the branch', { toolCallId: 'cmd', ...(name && { name }), kind: 'execute', rawInput }, 'en')
    for (const rawInput of [
      { command_line: 'git status' },
      { cwd: '/repo' },
      { argv: ['git', 1] },
      { argv: [' ', 'status'] },
    ])
      expect(() => prompt(rawInput)).toThrow(expect.objectContaining({ code: 'incomplete-evidence' }))
    const input = { command_line: 'other field', argv: ['git', 'status', '--', 'space here'] }
    expect(prompt(input)).toContain(JSON.stringify(input))
    expect(prompt({ argv: 'git status' })).toContain('git status')
  },
)

it('preserves the evidence of a named non-shell tool sent over an execute transport', () => {
  const rawInput = { command_line: 'opaque data', cwd: 'category', extra: 42 }
  const call: ToolCallUpdate = { toolCallId: 'tool', name: 'lookup', kind: 'execute', rawInput }
  expect(reviewPrompt('Inspect the entry', call, 'en')).toContain(JSON.stringify(rawInput))
})

it('uses a reported read location or a proposed diff when approval arguments are sparse', () => {
  const target = { path: '/workspace/README.md' }
  const read: ToolCallUpdate = { toolCallId: 'read-1', name: 'read', kind: 'read', locations: [target] }
  expect(reviewPrompt('Read the documentation', read, 'en')).toContain(target.path)
  const edit: ToolCallUpdate = { ...read, name: 'edit', kind: 'edit', rawInput: { filePath: target.path } }
  expect(() => reviewPrompt('Edit the documentation', edit, 'en')).toThrow(/Incomplete/)
  expect(() => reviewPrompt('Run the checks', { ...read, name: 'shell', kind: 'execute' }, 'en')).toThrow(/Incomplete/)
  expect(() => reviewPrompt('Run the checks', { ...edit, name: 'shell', kind: 'execute' }, 'en')).toThrow(/Incomplete/)
  // An empty replacement is a real edit (clear the file) and must reach the model intact.
  const diff = { type: 'diff' as const, ...target, oldText: 'original', newText: '' }
  expect(reviewPrompt('Clear the draft', { ...edit, content: [diff] }, 'en')).toContain('"newText":""')
  expect(
    reviewPrompt('Clear the draft', { ...edit, name: 'write', rawInput: { filePath: target.path, content: '' } }, 'en'),
  ).toContain('"content":""')
  for (const rawInput of [{ command: '' }, { filePath: target.path, description: 'Checking the fixture' }]) {
    expect(() => reviewPrompt('Run the checks', { ...read, name: 'shell', kind: 'execute', rawInput }, 'en')).toThrow(
      /Incomplete/,
    )
  }
  expect(() =>
    reviewPrompt(
      'Edit the draft',
      { ...edit, rawInput: { filePath: target.path, description: 'Editing the fixture' } },
      'en',
    ),
  ).toThrow(/Incomplete/)
  expect(
    reviewPrompt(
      'Check the branch',
      { ...read, name: 'shell', kind: 'execute', rawInput: { argv: ['git', 'status'] } },
      'en',
    ),
  ).toContain('["git","status"]')
})

it.each([
  { name: 'read', incomplete: { offset: 10 }, complete: { path: 'docs/README.md', offset: 10 } },
  {
    name: 'webfetch',
    incomplete: { format: 'markdown' },
    complete: { url: 'https://example.test/guide', format: 'markdown' },
  },
  { name: 'webfetch', incomplete: { url: 'markdown' }, complete: { url: 'http://example.test' } },
  { name: 'websearch', incomplete: { limit: 5 }, complete: { query: 'project documentation' } },
  { name: 'glob', incomplete: { path: '.' }, complete: { pattern: '*.md', path: '.' } },
  { name: 'grep', incomplete: { include: '*.md' }, complete: { pattern: 'typo', include: '*.md' } },
  {
    name: 'grep',
    incomplete: { path: '.', glob_pattern: '*.md' },
    complete: { path: '.', query: 'typo', glob_pattern: '*.md' },
  },
])('requires the operand of $name even when ACP omits the kind', ({ name, incomplete, complete }) => {
  const prompt = (rawInput: unknown) =>
    reviewPrompt('Inspect the documentation', { toolCallId: 'call', name, rawInput }, 'en')
  expect(() => prompt(incomplete)).toThrow(/Incomplete/)
  expect(prompt(complete)).toContain(JSON.stringify(complete))
})

it('includes the full text accompanying arguments, hands off opaque content and keeps shell flags private', () => {
  const call = {
    ...action,
    name: 'shell',
    rawInput: { target: 'fixture', command: "example --password 'value with spaces'" },
  }
  const prompt = reviewPrompt(
    'Check access',
    { ...call, content: [{ type: 'content', content: { type: 'text', text: 'Set fixture access to public' } }] },
    'en',
  )
  expect(prompt).toContain('Set fixture access to public')
  expect(prompt).not.toContain('value with spaces')
  expect(() =>
    reviewPrompt('Check access', { ...call, content: [{ type: 'terminal', terminalId: 'file-only' }] }, 'en'),
  ).toThrow(/Incomplete/)
  expect(() =>
    reviewPrompt('Check access', { ...call, name: 'read', rawInput: { file_path: 'ghp_FAKE0FAKE0FAKE0FAKE0' } }, 'en'),
  ).toThrow(/redaction/)
})
