import { describe, expect, it, vi } from 'vitest'
import type * as acp from '@agentclientprotocol/sdk'
import {
  createAcpNativePermissionHandler,
  withDshTeamPermissionPresentation,
  type AcpNativeApprovalService,
  type AcpPermissionAuditRecord,
} from '../../../src/domain/policy/permissions.ts'
import type { AcpNativeUserQuestionService } from '../../../src/domain/policy/elicitation.ts'

const livePermissionAgent = { id: 'live-agent' }

const params = (options: acp.PermissionOption[]): acp.RequestPermissionRequest => ({
  sessionId: 'acp-session',
  toolCall: {
    toolCallId: 'acp-call',
    title: 'Run command',
    kind: 'execute',
    status: 'pending',
    rawInput: { command: 'echo hello' },
  },
  options,
})
const antigravityInteractionQuestion = (options: acp.PermissionOption[]): acp.RequestPermissionRequest => ({
  sessionId: 'acp-session',
  toolCall: {
    toolCallId: 'interaction_30c0e13e',
    status: 'pending',
    title: 'Which test label should we use?',
    rawInput: {},
  },
  options,
})
const option = (optionId: string, name: string, kind: acp.PermissionOption['kind']): acp.PermissionOption => ({
  optionId,
  name,
  kind,
})
function bridge(
  answer: string | undefined,
  custom?: string,
): { handler: ReturnType<typeof createAcpNativePermissionHandler>; ask: ReturnType<typeof vi.fn> } {
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions }) => ({
    answers: [
      {
        id: questions[0]!.id,
        selected: answer === undefined ? [] : [answer],
        ...(custom === undefined ? {} : { custom }),
      },
    ],
  }))
  return {
    handler: createAcpNativePermissionHandler({ userQuestions: { ask }, getAgent: () => livePermissionAgent }),
    ask,
  }
}

describe('native ACP permission bridge', () => {
  it.each([
    ['read', 'file_path', 'a.txt', 'path', 'Read file'],
    ['glob', 'pattern', '*.json', 'query', 'Find files'],
    ['grep', 'pattern', 'invoice', 'regex', 'Search contents'],
  ] as const)(
    'shows only unambiguous verified %s targets from an other-kind request',
    async (name, field, value, alias, label) => {
      const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions: [question] }) => ({
        answers: [{ id: question!.id, selected: ['Reject'] }],
      }))
      const request = params([
        option('once', 'Allow', 'allow_once'),
        option('standing', 'Always', 'allow_always'),
        option('no', 'Reject', 'reject_once'),
      ])
      const show = async (verified: boolean, extra: Record<string, unknown> = {}) => {
        const handler = createAcpNativePermissionHandler({
          userQuestions: { ask },
          getAgent: () => livePermissionAgent,
          ...(verified && { verifiedToolName: name }),
        })
        const toolCall = {
          toolCallId: 'lookup',
          title: name,
          name,
          kind: 'other' as const,
          rawInput: { [field]: value, extraScope: 'must remain visible', ...extra },
        }
        await expect(handler({ ...request, toolCall })).resolves.toEqual({
          outcome: { outcome: 'selected', optionId: 'no' },
        })
        return ask.mock.calls.at(-1)![0].questions[0]!.question
      }
      const clean = await show(true)
      expect(clean).toContain(label + ': ' + value)
      expect(clean).toContain('must remain visible')
      expect(await show(false)).not.toContain(label + ': ')
      for (const conflict of [{ [alias]: 'conflicting-value' }, { command: 'conflicting-value' }]) {
        const raw = await show(true, conflict)
        expect(raw).not.toContain(label + ': ')
        expect(raw).toContain(value)
        expect(raw).toContain('conflicting-value')
        expect(raw).toContain('must remain visible')
      }
    },
  )

  it.each([
    ['read', 'file_path', '订单 甲.json', 'Read file'],
    ['glob', 'pattern', '**/*.test.mjs', 'Find files'],
    ['grep', 'pattern', 'refund.*', 'Search contents'],
    ['bash', 'command', 'node --test summary.test.mjs', 'Command'],
  ])(
    'shows verified %s targets without interpreting an unverified wrapper or changing its authority',
    async (tool, key, value, label) => {
      const options = [
        option('persistent', 'Always Allow', 'allow_always'),
        option('once', 'Allow', 'allow_once'),
        option('no', 'Reject', 'reject_once'),
      ]
      const rawInput = {
        server: 'dshteam_0867544f17003968',
        tool,
        arguments: { [key]: value, extraScope: 'remain visible' },
      }
      const request = {
        ...params(options),
        toolCall: { ...params(options).toolCall, title: tool, name: tool, rawInput, _meta: { is_mcp_tool_call: true } },
      }
      const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions: [q] }) => ({
        answers: [{ id: q!.id, selected: [q!.options![1]!.label] }],
      }))
      const handler = createAcpNativePermissionHandler({
        userQuestions: { ask },
        getAgent: () => livePermissionAgent,
        verifiedToolName: tool,
      })
      await expect(handler(request)).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
      const question = ask.mock.calls[0]![0].questions[0]!
      expect(question.question).toContain(label + ': ' + value)
      expect(question.question).not.toContain('Command details')
      expect(question.question).toContain('remain visible')
      expect(question.detail).toContain(rawInput.server)
      expect(question.acpScopes).toEqual(['allow_always', 'allow_once', 'reject_once'])
      expect(request.options[0]?.optionId).toBe('persistent')
      const untrusted = bridge('Reject')
      await untrusted.handler(request)
      expect(untrusted.ask.mock.calls[0]![0].questions[0].question).toContain('Command details')
      await handler({ ...request, toolCall: { ...request.toolCall, rawInput: { ...rawInput, otherScope: true } } })
      expect(ask.mock.calls[1]![0].questions[0]!.question).toContain('otherScope')
      expect(ask.mock.calls[1]![0].questions[0]!.question).toContain('Command details')
    },
  )

  it('withdraws an ordinary native approval when the requesting Agent retires during the decision write', async () => {
    const writing = Promise.withResolvers<void>()
    const durable = Promise.withResolvers<void>()
    const records: AcpPermissionAuditRecord[] = []
    let owner = livePermissionAgent
    const approval = { request: vi.fn(async () => 'allowed-once' as const) }
    const handler = createAcpNativePermissionHandler({
      approval,
      getAgent: () => owner,
      audit: {
        append: async (record) => {
          records.push(record)
          if (record.data.phase === 'decided') {
            writing.resolve()
            await durable.promise
          }
        },
      },
    })
    const answer = handler(
      params([option('once', 'Allow once', 'allow_once'), option('no', 'Reject once', 'reject_once')]),
    )
    await writing.promise
    owner = { id: livePermissionAgent.id }
    durable.resolve()
    await expect(answer).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(approval.request).toHaveBeenCalledOnce()
    expect(records.map((record) => record.data.phase)).toEqual(['asked', 'decided', 'decision-withdrawn'])
  })

  it.each([undefined, 'en', 'zh', 'zh-CN'])(
    'preserves operation and choice facts in the native approval reason for locale %s',
    async (locale) => {
      const approval = { request: vi.fn(async () => 'allowed-once' as const) }
      const handler = createAcpNativePermissionHandler({
        approval,
        ...(locale === undefined ? {} : { locale }),
        getAgent: () => livePermissionAgent,
      })
      const request = params([option('exact-id', 'Allow', 'allow_once')])
      await handler(request)
      const displayReason = {
        en: 'Run command\nCommand: echo hello\nChoosing Reject cancels this request.',
        zh: 'Run command\n命令: echo hello\n选择「拒绝」会取消本次请求。',
      }
      expect(approval.request).toHaveBeenCalledWith(
        expect.objectContaining({
          displayReason,
          reason: locale?.startsWith('zh') ? displayReason.zh : displayReason.en,
        }),
      )
    },
  )

  it('distinguishes verified DSH search from handoff access without trusting an Agent tool name', async () => {
    const approval = { request: vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected') }
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
    const options = [option('a', 'Allow', 'allow_once'), option('r', 'Reject', 'reject_once')]
    const deps = { approval, userQuestions: { ask }, getAgent: () => livePermissionAgent }
    const toolCall = { toolCallId: 'lookup', name: 'session_search', rawInput: { query: 'timeline' } }
    await createAcpNativePermissionHandler(deps)({ ...params(options), toolCall })
    expect(approval.request.mock.lastCall![0].reason).not.toContain('handoff')
    await createAcpNativePermissionHandler({ ...deps, verifiedToolName: toolCall.name })({
      ...params(options),
      toolCall,
    })
    const result = approval.request.mock.lastCall![0]
    expect(result.displayReason?.en).toContain('same directory')
    expect(result.displayReason?.zh).toContain('交接历史')
    expect(result.reason).toContain('Search for "timeline"')
    expect(result.toolArgs).toEqual(toolCall.rawInput)
    const extended = { ...toolCall, rawInput: { query: 'timeline', limit: 2, include: ['tools'] } }
    await createAcpNativePermissionHandler({ ...deps, verifiedToolName: 'session_search' })({
      ...params([
        option('a', 'Allow just this lookup', 'allow_once'),
        option('r', 'Reject this operation', 'reject_once'),
      ]),
      toolCall: extended,
    })
    const extra = approval.request.mock.lastCall![0]
    expect(extra.reason).toContain('Allow just this lookup')
    expect(extra.reason).toContain('"limit": 2')
    expect(extra.reason).toContain('"tools"')

    await createAcpNativePermissionHandler({ ...deps, verifiedToolName: 'read_handoff_history', locale: 'zh' })({
      ...params([...options, option('all', 'Always allow', 'allow_always')]),
      toolCall: { ...toolCall, name: 'read_handoff_history' },
    })
    const question = ask.mock.lastCall![0].questions[0]!.question
    expect(question).toContain('交接前')
    expect(question).not.toContain('会话搜索')
    expect(question).toContain('timeline')
  })

  it('shows sidebar access only for verified DSH terminal requests and preserves all approval facts', async () => {
    const approval = { request: vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected') }
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
    const options = [option('a', 'Allow', 'allow_once'), option('r', 'Reject', 'reject_once')]
    const deps = { approval, userQuestions: { ask }, getAgent: () => livePermissionAgent }
    const read = {
      ...params(options),
      toolCall: {
        toolCallId: 'r',
        name: 'user_terminal_read',
        kind: 'read' as const,
        rawInput: { id: 'tab-2', lines: 8 },
      },
    }
    await createAcpNativePermissionHandler(deps)(read)
    expect(approval.request.mock.lastCall![0].reason).not.toContain('chat history')
    await createAcpNativePermissionHandler({ ...deps, verifiedToolName: read.toolCall.name })(read)
    const shared = approval.request.mock.lastCall![0]
    expect(shared.displayReason?.en).toContain('chat history')
    expect(shared.displayReason?.zh).toContain('敏感信息')
    expect(shared.reason).toContain('"lines": 8')
    expect(shared.toolArgs).toEqual(read.toolCall.rawInput)

    const send = createAcpNativePermissionHandler({ ...deps, verifiedToolName: 'terminal_send', locale: 'zh' })
    const rawInput = { sessionId: 'pty-1', text: 'x\n', submit: false }
    await send({
      ...params([...options, option('all', 'Always allow', 'allow_always')]),
      toolCall: { toolCallId: 's', name: 'terminal_send', kind: 'execute', rawInput },
    })
    const question = ask.mock.lastCall![0].questions[0]!
    expect(question.question).toContain('交还给 Agent')
    expect(question.question).not.toContain('未提供命令')
    expect(question.question).toContain(JSON.stringify(rawInput, null, 2))
    expect(question.detail).toContain('pty-1')
  })

  it('localizes question details and disambiguation while retaining Agent labels and option ids', async () => {
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions }) => ({
      answers: [{ id: questions[0]!.id, selected: ['Same · 本次拒绝'] }],
    }))
    const handler = createAcpNativePermissionHandler({
      userQuestions: { ask },
      locale: 'zh',
      getAgent: () => livePermissionAgent,
    })
    await expect(
      handler(params([option('a', 'Same', 'allow_always'), option('r', 'Same', 'reject_once')])),
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'r' } })
    expect(ask.mock.calls[0]?.[0].questions[0]).toMatchObject({
      header: '授权请求',
      question: 'Run command\n命令: echo hello',
      detail: '```\n{\n  "rawInput": {\n    "command": "echo hello"\n  }\n}\n```',
      options: [{ label: 'Same · 持续允许' }, { label: 'Same · 本次拒绝' }],
    })
  })

  it.each(['en', 'zh'] as const)('preserves argument boundaries on the native approval card (%s)', async (locale) => {
    const argv = ['printf', 'space here', '', 'quotes" and newline\n', '&&']
    const agent = {}
    for (const rawInput of [argv, { argv, cwd: '/work', extraScope: { paths: ['out'] } }]) {
      const approval = { request: vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected') }
      const handler = createAcpNativePermissionHandler({ approval, locale, getAgent: () => agent })
      await handler({
        ...params([option('once', 'Allow', 'allow_once')]),
        toolCall: { toolCallId: 'arguments', kind: 'execute', rawInput },
      })
      const card = approval.request.mock.calls[0]![0]
      expect(card.reason).toContain(`${locale === 'zh' ? '命令参数' : 'Command arguments'}: ${JSON.stringify(argv)}`)
      expect(card.reason).not.toMatch(/未提供命令详情|Command details were not provided/)
      expect(card.commandLine).toBeUndefined()
      expect(card.toolArgs).toEqual(rawInput)
      if (!Array.isArray(rawInput)) {
        expect(card.reason).toContain('/work')
        expect(card.reason).toContain('"extraScope"')
      }
    }
  })

  const data = { command: 'data', argv: ['value'], cwd: 'category' }
  const toolName = 'mcp__foreign__lookup'
  it.each([
    ['devin', { _meta: { 'cognition.ai/eventType': 'mcp_tool_call' } }],
    ['codex', { _meta: { is_mcp_tool_call: true }, rawInput: { server: 'foreign', tool: 'lookup', arguments: data } }],
    ['claude', { _meta: { claudeCode: { toolName } } }],
    ['opencode', { name: toolName }],
    [
      'antigravity',
      { name: 'call_mcp_tool', rawInput: { ServerName: 'foreign', ToolName: 'lookup', Arguments: data } },
    ],
    ['codebuddy', { name: 'DeferExecuteTool', rawInput: { toolName, params: data } }],
    ['codebuddy', { rawInput: { toolName, params: data } }],
  ] as const)(
    'keeps foreign %s dispatch arguments opaque without hiding a native command (%#)',
    async (permissionProfile, carrier) => {
      const request = vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected')
      const handle = createAcpNativePermissionHandler({
        permissionProfile,
        approval: { request },
        getAgent: () => livePermissionAgent,
      })
      const base = params([option('once', 'Allow', 'allow_once')])
      const toolCall = { toolCallId: 'dispatch', kind: 'execute' as const, rawInput: data, ...carrier }
      await handle({ ...base, toolCall })
      const card = request.mock.lastCall![0]
      expect(card).not.toHaveProperty('commandLine')
      expect(card.toolArgs).toEqual(toolCall.rawInput)
      for (const text of [card.displayReason?.en, card.displayReason?.zh]) {
        expect(text).toContain(JSON.stringify(toolCall.rawInput, null, 2))
        expect(text).not.toMatch(/Command details|未提供命令/)
      }
      const native = { command_line: 'pwd', argv: 'git status', cwd: '/project' }
      const expected = permissionProfile === 'antigravity' ? native.command_line : native.argv
      await handle({ ...base, toolCall: { ...base.toolCall, rawInput: native } })
      const command = request.mock.lastCall![0]
      expect(command.commandLine).toBe(expected)
      expect(command.displayReason?.en).toContain(`Command: ${expected}\nWorking directory: /project`)
      expect(command.displayReason?.zh).toContain(`命令: ${expected}\n工作目录: /project`)
    },
  )

  it('discloses opaque MCP fields on multi-choice questions without interpreting command aliases', async () => {
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
    const name = 'future_lookup'
    const rawInput = { command: 'data', argv: ['more'], description: 'label', cwd: 'value' }
    await createAcpNativePermissionHandler({
      getAgent: () => livePermissionAgent,
      userQuestions: { ask },
      verifiedToolName: name,
    })({
      ...params([option('a', 'Allow', 'allow_once'), option('all', 'Always allow', 'allow_always')]),
      toolCall: { toolCallId: 'mcp', kind: 'execute', name, rawInput },
    })
    const question = ask.mock.lastCall![0].questions[0]!
    expect(question.question).toContain(name)
    expect(question.question).toContain(JSON.stringify(rawInput, null, 2))
    expect(question.question).not.toMatch(/Command:|Command details were not provided/)
    expect(question.detail).toContain(JSON.stringify({ rawInput }, null, 2))
  })

  it('keeps shell hints display-only when the request omits kind', async () => {
    const request = vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected')
    const handler = createAcpNativePermissionHandler({ approval: { request }, getAgent: () => livePermissionAgent })
    await handler({
      ...params([option('once', 'Allow', 'allow_once')]),
      toolCall: { toolCallId: 'shell', name: 'shell', rawInput: { command: 'echo hello' } },
    })
    const card = request.mock.calls[0]![0]
    expect(card.displayReason?.en).toContain('Command: echo hello')
    expect(card).not.toHaveProperty('commandLine')
  })

  it.each([
    { rawInput: { command_line: 'echo A', argv: 'echo B' }, expected: 'echo B' },
    { rawInput: { command_line: 'echo A' }, expected: undefined },
  ])('keeps non-AGY command display aligned with native approval for $rawInput', async ({ rawInput, expected }) => {
    const request = vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected')
    const handler = createAcpNativePermissionHandler({ approval: { request }, getAgent: () => livePermissionAgent })
    await handler({
      ...params([option('once', 'Allow', 'allow_once')]),
      toolCall: { toolCallId: 'shell', kind: 'execute', rawInput },
    })
    const card = request.mock.calls[0]![0]
    expect(card.commandLine).toBe(expected)
    expect(card.displayReason?.en).toContain(expected ? `Command: ${expected}` : 'Command details were not provided')
    expect(card.displayReason?.en).not.toContain('Command: echo A')
    expect(card.displayReason?.en).toContain('"command_line": "echo A"')
  })

  it('makes missing command details explicit on the native approval card', async () => {
    const approval = { request: vi.fn(async () => 'rejected' as const) }
    const handler = createAcpNativePermissionHandler({ approval, getAgent: () => livePermissionAgent })
    await handler({
      ...params([option('a', 'Allow', 'allow_once')]),
      toolCall: { toolCallId: 'unknown', kind: 'execute' },
    })
    expect(approval.request).toHaveBeenCalledWith(
      expect.objectContaining({ reason: expect.stringContaining('could not be matched to this request') }),
    )
  })

  it('uses the native approval card for allow-once/reject decisions and keeps the complete command', async () => {
    const approval = { request: vi.fn(async () => 'allowed-once' as const) }
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>()
    const command = `printf 'first'\nprintf '${'x'.repeat(400)}'`
    const handler = createAcpNativePermissionHandler({
      approval,
      userQuestions: { ask },
      getAgent: () => livePermissionAgent,
    })
    await expect(
      handler({
        ...params([]),
        toolCall: { ...params([]).toolCall, rawInput: { command } },
        options: [option('once', 'Allow once', 'allow_once'), option('reject', 'Reject', 'reject_once')],
      }),
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    expect(approval.request).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: 'acp-call',
        reason: expect.stringContaining(command),
      }),
    )
    expect(ask).not.toHaveBeenCalled()
  })

  it('presents execute descriptions as text while retaining the complete command, targets and unknown scope', async () => {
    const approval = { request: vi.fn<AcpNativeApprovalService['request']>(async () => 'allowed-once') }
    const handler = createAcpNativePermissionHandler({ approval, getAgent: () => livePermissionAgent })
    const command = `printf '${'x'.repeat(600)}'\nprintf 'Authorization: Bearer exact-value'`
    const description = 'Verify native command approval\nKeep the full requested operation visible'
    const toolCall: acp.RequestPermissionRequest['toolCall'] = {
      toolCallId: 'bash-description',
      title: 'bash',
      kind: 'execute',
      rawInput: { command, description, cwd: '/workspace/current', permissions: { network: { enabled: true } } },
      locations: [{ path: '/workspace/exact-target.txt', line: 19 }],
    }
    const original = structuredClone(toolCall)
    await expect(
      handler({ ...params([option('once', 'Allow this operation', 'allow_once')]), toolCall }),
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    const reason = approval.request.mock.calls[0]![0].reason!
    expect(reason).toContain(description)
    expect(reason).not.toContain('"description"')
    expect(reason).toContain(command)
    expect(reason).toContain('/workspace/current')
    expect(reason).toContain('/workspace/exact-target.txt:19')
    expect(reason).toContain('"permissions"')
    expect(reason).toContain('"enabled": true')
    expect(reason).toContain('Allow once: Allow this operation')
    expect(toolCall).toEqual(original)
  })

  it.each(['allowed-once', 'rejected'] as const)(
    'compacts binary fact separators without changing multiline commands, original choice labels or %s scope',
    async (outcome) => {
      const approval = { request: vi.fn<AcpNativeApprovalService['request']>(async () => outcome) }
      const handler = createAcpNativePermissionHandler({ approval, getAgent: () => livePermissionAgent })
      const command = 'printf first\n\nprintf second'
      const allowLabel = 'Permit this operation\n\nOnly the requested files'
      const rejectLabel = 'Decline this operation\nKeep the current state'
      const options = [
        option('provider-once-exact', allowLabel, 'allow_once'),
        option('provider-reject-exact', rejectLabel, 'reject_once'),
      ]
      const original = structuredClone(options)
      await expect(
        handler({ ...params(options), toolCall: { ...params([]).toolCall, rawInput: { command } } }),
      ).resolves.toEqual({
        outcome: {
          outcome: 'selected',
          optionId: outcome === 'allowed-once' ? 'provider-once-exact' : 'provider-reject-exact',
        },
      })
      expect(approval.request.mock.calls[0]![0].reason).toBe(
        `Run command\nCommand: ${command}\nAllow once: ${allowLabel}\nReject once: ${rejectLabel}`,
      )
      expect(options).toEqual(original)
    },
  )

  it.each([
    ['read', 'Description belongs to this different input contract'],
    ['execute', { scope: '/workspace/extra-target' }],
  ] as const)('keeps unrecognized %s description facts in the native approval detail', async (kind, description) => {
    const approval = { request: vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected') }
    const handler = createAcpNativePermissionHandler({ approval, getAgent: () => livePermissionAgent })
    const rawInput = { command: 'printf exact-command', description }
    await handler({
      ...params([option('once', 'Allow', 'allow_once')]),
      toolCall: { toolCallId: 'other-description', kind, rawInput },
    })
    const reason = approval.request.mock.calls[0]![0].reason!
    expect(reason).toContain('"description"')
    expect(reason).toContain(typeof description === 'string' ? description : description.scope)
  })

  it.each([
    ['/work/project', '/work/project/notes/file.md', './notes/file.md'],
    ['/work/project', '/work/project-other/file.md', '/work/project-other/file.md'],
    ['/work/project', '/work/project/link/../file.md', '/work/project/link/../file.md'],
    ['/work/project/link/../real', '/work/project/link/../real/file.md', '/work/project/link/../real/file.md'],
    ['C:\\Work', 'C:\\Work\\logs\\app.txt', '.\\logs\\app.txt'],
    ['C:\\Work', 'c:\\work\\logs\\app.txt', 'c:\\work\\logs\\app.txt'],
    ['C:\\Work', 'D:\\Work\\logs\\app.txt', 'D:\\Work\\logs\\app.txt'],
    ['C:\\Work', 'C:\\Work\\..\\private.txt', 'C:\\Work\\..\\private.txt'],
  ])('uses the displayed working directory %s only for an exact lexical target %s', async (cwd, target, shown) => {
    const approval = { request: vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected') }
    const handler = createAcpNativePermissionHandler({ approval, getAgent: () => livePermissionAgent })
    const options = [option('allow-id', 'Allow once', 'allow_once'), option('reject-id', 'Reject', 'reject_once')]
    const toolCall = {
      ...params([]).toolCall,
      rawInput: { command: 'review', cwd },
      locations: [{ path: target, line: 3 }],
    }
    await expect(handler({ ...params(options), toolCall })).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-id' },
    })
    expect(approval.request.mock.calls[0]![0]).toMatchObject({
      displayReason: {
        en: `Run command\nCommand: review\nWorking directory: ${cwd}\nLocations: ${shown}:3`,
        zh: `Run command\n命令: review\n工作目录: ${cwd}\n位置: ${shown}:3`,
      },
      toolArgs: { command: 'review', cwd },
    })
  })

  it('shows the complete file contents and overwrite behavior on a two-choice card without a detail viewer', async () => {
    const approval = { request: vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected') }
    const handler = createAcpNativePermissionHandler({ approval, getAgent: () => livePermissionAgent })
    const body = 'important line\n'.repeat(20) + 'final line'
    const toolCall: acp.RequestPermissionRequest['toolCall'] = {
      toolCallId: 'edit',
      kind: 'edit',
      name: 'write',
      rawInput: { file_path: '/work/notes.txt', cwd: '/work', content: body, overwrite: true, extraScope: '/private' },
      locations: [{ path: '/work/other', _meta: { network: 'required' } }],
    }
    const options = [option('a', 'Allow', 'allow_once'), option('r', 'Reject', 'reject_once')]
    await handler({ ...params(options), toolCall })
    const reason = approval.request.mock.calls[0]![0].displayReason!.zh
    expect(reason).toContain('写入文件')
    expect(reason).toContain('文件路径: ./notes.txt')
    expect(reason).toContain('如果文件已存在，将覆盖原文件')
    expect(reason).toContain('内容: ' + body)
    expect(reason).toContain('"extraScope": "/private"')
    expect(reason).toContain('{"path":"/work/other","_meta":{"network":"required"}}')
    expect(reason).not.toMatch(/"(file_path|content|rawInput)"|本次允许|本次拒绝/)
  })

  it('explains a file overwrite without a supplied body and preserves conflicting path fields', async () => {
    const { handler, ask } = bridge(undefined)
    const options = [option('a', 'Allow for session', 'allow_always'), option('r', 'Reject', 'reject_once')]
    const show = async (rawInput: Record<string, unknown>) => {
      await handler({ ...params(options), toolCall: { toolCallId: 'edit', kind: 'edit', name: 'write', rawInput } })
      return ask.mock.lastCall![0].questions[0]!
    }
    const single = await show({ file_path: '/work/notes.md', cwd: '/work', overwrite: true })
    expect(single.question).toContain('File path: ./notes.md')
    expect(single.question).toContain('Overwrite the file if it exists.')
    expect(single.detail).toContain('"file_path": "/work/notes.md"')
    expect(single.question).not.toContain('"overwrite"')
    const conflict = await show({ file_path: 'base.md', target_file: 'destination.md', content: 'new text' })
    expect(conflict.question).toContain('"file_path": "base.md"')
    expect(conflict.question).toContain('"target_file": "destination.md"')
  })

  it('shortens paths on multi-choice cards only when the same working directory is shown, keeping the full source', async () => {
    const { handler, ask } = bridge(undefined)
    const cwd = '/workspace/project'
    const file = cwd + '/notes.md'
    const tool: acp.ToolCallUpdate = {
      toolCallId: 'edit',
      kind: 'edit',
      name: 'write',
      rawInput: { cwd, file_path: file, content: 'new text' },
      locations: [{ path: file, line: 2 }],
    }
    const options = [option('a', 'Allow for session', 'allow_always'), option('r', 'Reject', 'reject_once')]
    await handler({ ...params(options), toolCall: tool })
    const card = ask.mock.calls[0]![0].questions[0]!
    expect(card.question).toContain('Working directory: ' + cwd)
    expect(card.question).toContain('File path: ./notes.md')
    expect(card.question).toContain('Locations: ./notes.md:2')
    expect(card.detail).toContain('"file_path": "' + file + '"')
    expect(card.detail).toContain('"path": "' + file + '"')

    // The verified team tool presents its own workspace; cwd can be a different directory.
    const team = withDshTeamPermissionPresentation(
      { ...tool, kind: 'other' as const, name: 'subagent', rawInput: { cwd, prompt: 'Review notes' } },
      { tool: 'subagent', workspace: '/other' },
    )
    await handler({ ...params(options), toolCall: team })
    const teamCard = ask.mock.calls[1]![0].questions[0]!
    expect(teamCard.question).not.toContain('Working directory:')
    expect(teamCard.question).toContain('Locations: ' + file + ':2')
    expect(teamCard.detail).toContain(file)
  })

  it.each(['approval', 'question'] as const)(
    'presents read paths once and preserves other scope on the %s',
    async (surface) => {
      const approval = { request: vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected') }
      const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
      const handler = createAcpNativePermissionHandler({
        approval,
        userQuestions: { ask },
        getAgent: () => livePermissionAgent,
      })
      const options = [option('a', 'Allow', 'allow_once'), option('r', 'Reject', 'reject_once')]
      if (surface === 'question') options.push(option('session', 'Allow for session', 'allow_always'))
      const path = '/work/notes.md'
      const cardFor = async (rawInput: Record<string, unknown>, locations: acp.ToolCallLocation[]) => {
        await handler({ ...params(options), toolCall: { toolCallId: 'read', kind: 'read', rawInput, locations } })
        return surface === 'question'
          ? ask.mock.lastCall![0].questions[0]!.question
          : approval.request.mock.lastCall![0].reason!
      }
      for (const key of ['path', 'file_path', 'AbsolutePath']) {
        const text = await cardFor({ cwd: '/work', [key]: path }, [{ path }])
        expect(text).toBe('Read restricted content\nWorking directory: /work\nFile path: ./notes.md')
        if (surface === 'question') expect(ask.mock.lastCall![0].questions[0]!.detail).toContain(`"${key}": "${path}"`)
      }
      const text = await cardFor({ path, file_path: path, limit: 10, scope: { network: true } }, [
        { path },
        { path, line: 4 },
        { path, _meta: { purpose: 'review' } },
        { path: '/outside/file' },
      ])
      expect(text).toContain('File path: ' + path)
      expect(text).toContain(path + ':4')
      expect(text).toContain('{"path":"/work/notes.md","_meta":{"purpose":"review"}}')
      expect(text).toContain('/outside/file')
      expect(text).toContain('"limit": 10')
      expect(text).toContain('"network": true')
      const conflict = await cardFor({ path, AbsolutePath: '/private/conflict' }, [{ path }])
      expect(conflict).toContain('"path": "' + path + '"')
      expect(conflict).toContain('"AbsolutePath": "/private/conflict"')
      expect(conflict).toContain('Locations: ' + path)
    },
  )

  it('shows execute description prose and retains its raw field in complete-choice request details', async () => {
    const { handler, ask } = bridge('Allow this session')
    await handler({
      ...params([option('once', 'Allow once', 'allow_once'), option('session', 'Allow this session', 'allow_always')]),
      toolCall: {
        toolCallId: 'question-description',
        kind: 'execute',
        rawInput: { command: 'printf exact-command', description: 'Verify native command approval' },
      },
    })
    const question = ask.mock.calls[0]![0].questions[0]!
    expect(question.question).toContain('Verify native command approval')
    expect(question.question).not.toContain('"description"')
    expect(question.detail).toContain('"description": "Verify native command approval"')
    expect(question.detail).toContain('"command": "printf exact-command"')
  })

  it('keeps every Codex additional permission scope on the native question and returns the chosen scope', async () => {
    const approvalRequest = vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected' as const)
    const approval = { request: approvalRequest }
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions }) => ({
      answers: [{ id: questions[0]!.id, selected: ['Yes, grant for this turn with strict auto review'] }],
    }))
    const request: acp.RequestPermissionRequest = {
      ...params([
        option('turn', 'Yes, grant these permissions for this turn', 'allow_once'),
        option('turn-strict', 'Yes, grant for this turn with strict auto review', 'allow_once'),
        option('session', 'Yes, grant these permissions for this session', 'allow_always'),
        option('reject', 'No, continue without permissions', 'reject_once'),
      ]),
      toolCall: {
        toolCallId: 'codex-additional-permissions',
        title: 'Additional sandbox permissions',
        kind: 'other',
        rawInput: {
          permissions: { fileSystem: { write: ['/workspace/private-report'] }, network: { enabled: true } },
          cwd: '/workspace',
        },
      },
    }
    const handler = createAcpNativePermissionHandler({
      approval,
      userQuestions: { ask },
      getAgent: () => livePermissionAgent,
    })

    await expect(handler(request)).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'turn-strict' } })
    expect(approvalRequest).not.toHaveBeenCalled()
    expect(ask).toHaveBeenCalledOnce()
    const question = ask.mock.calls[0]?.[0].questions[0]
    expect(question?.question).toContain('Additional sandbox permissions')
    expect(question?.question).toContain('/workspace/private-report')
    expect(question?.question).toContain('"enabled": true')
    expect(question?.options).toEqual(request.options.map((option) => ({ label: option.name })))
    expect(question?.detail).toContain('/workspace/private-report')
    expect(question?.detail).toContain('"enabled": true')
  })

  it('routes the exact Antigravity interaction payload to DSH and returns the selected option id', async () => {
    const approval = { request: vi.fn(async () => 'rejected' as const) }
    const question: AcpNativeUserQuestionService['ask'] = vi.fn(async ({ questions }) => ({
      answers: [{ id: questions[0]!.id, selected: ['BETA'] }],
    }))
    const records: AcpPermissionAuditRecord[] = []
    const handler = createAcpNativePermissionHandler({
      nativeQuestionProfile: 'antigravity',
      approval,
      userQuestions: { ask: question },
      getAgent: () => livePermissionAgent,
      audit: { append: async (record) => void records.push(record) },
    })

    await expect(
      handler(antigravityInteractionQuestion([option('1', 'ALPHA', 'allow_once'), option('2', 'BETA', 'allow_once')])),
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: '2' } })
    expect(approval.request).not.toHaveBeenCalled()
    expect(question).toHaveBeenCalledWith(
      expect.objectContaining({
        questions: [
          expect.objectContaining({
            question: 'Which test label should we use?',
            options: [{ label: 'ALPHA' }, { label: 'BETA' }],
          }),
        ],
      }),
    )
    expect(records.map((record) => record.data.phase)).toEqual(['asked', 'decided'])
    expect(records.at(-1)?.data).toMatchObject({ selectedOptionKind: 'allow_once', decisionVia: 'native-question' })
  })

  it('routes an interaction with one allow-once option to DSH and disambiguates labels', async () => {
    const approval = { request: vi.fn(async () => 'rejected' as const) }
    const askOne = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions }) => ({
      answers: [{ id: questions[0]!.id, selected: ['Proceed'] }],
    }))
    const oneAllowOnce = createAcpNativePermissionHandler({
      nativeQuestionProfile: 'antigravity',
      approval,
      userQuestions: { ask: askOne },
      getAgent: () => livePermissionAgent,
    })
    await expect(
      oneAllowOnce(antigravityInteractionQuestion([option('yes', 'Proceed', 'allow_once')])),
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } })
    expect(approval.request).not.toHaveBeenCalled()

    const askDuplicate = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions }) => ({
      answers: [{ id: questions[0]!.id, selected: ['ALPHA · option 2'] }],
    }))
    const duplicateLabels = createAcpNativePermissionHandler({
      nativeQuestionProfile: 'antigravity',
      userQuestions: { ask: askDuplicate },
      getAgent: () => livePermissionAgent,
    })
    await expect(
      duplicateLabels(
        antigravityInteractionQuestion([
          option('first', 'ALPHA', 'allow_once'),
          option('second', 'ALPHA', 'allow_once'),
        ]),
      ),
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'second' } })
    expect(askDuplicate.mock.calls[0]?.[0].questions[0]?.options).toEqual([
      { label: 'ALPHA · option 1' },
      { label: 'ALPHA · option 2' },
    ])
  })

  it('keeps Antigravity trust and deny options on approval instead of treating them as questions', async () => {
    const approvalRequest = vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected' as const)
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>()
    const handler = createAcpNativePermissionHandler({
      nativeQuestionProfile: 'antigravity',
      approval: { request: approvalRequest },
      userQuestions: { ask },
      getAgent: () => livePermissionAgent,
    })
    const request = antigravityInteractionQuestion([
      option('trust', 'Trust', 'allow_once'),
      option('deny', 'Deny', 'reject_once'),
    ])

    await expect(handler(request)).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(approvalRequest).toHaveBeenCalledOnce()
    expect(ask).not.toHaveBeenCalled()

    const askWithoutApproval = vi.fn<AcpNativeUserQuestionService['ask']>()
    const noApproval = createAcpNativePermissionHandler({
      nativeQuestionProfile: 'antigravity',
      userQuestions: { ask: askWithoutApproval },
      getAgent: () => livePermissionAgent,
    })
    await expect(noApproval(request)).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(askWithoutApproval).not.toHaveBeenCalled()

    const askAfterApprovalError = vi.fn<AcpNativeUserQuestionService['ask']>()
    const failedApproval = createAcpNativePermissionHandler({
      nativeQuestionProfile: 'antigravity',
      approval: {
        request: async () => {
          throw new Error('approval service unavailable')
        },
      },
      userQuestions: { ask: askAfterApprovalError },
      getAgent: () => livePermissionAgent,
    })
    await expect(failedApproval(request)).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(askAfterApprovalError).not.toHaveBeenCalled()
  })

  it('cancels an unanswered Antigravity interaction and asks the user rather than auto-allowing', async () => {
    const approval = { request: vi.fn(async () => 'allowed-once' as const) }
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
    const handler = createAcpNativePermissionHandler({
      nativeQuestionProfile: 'antigravity',
      approval,
      userQuestions: { ask },
      getAgent: () => livePermissionAgent,
    })
    await expect(handler(antigravityInteractionQuestion([option('1', 'ALPHA', 'allow_once')]))).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    })
    expect(ask).toHaveBeenCalledOnce()
    expect(approval.request).not.toHaveBeenCalled()
  })

  it('keeps non-Antigravity profiles and MCP-shaped interaction impostors on native approval', async () => {
    const exactPayload = antigravityInteractionQuestion([
      option('yes', 'Proceed', 'allow_once'),
      option('no', 'Stop', 'reject_once'),
    ])
    const approval = { request: vi.fn(async () => 'rejected' as const) }
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
    const genericProfile = createAcpNativePermissionHandler({
      approval,
      userQuestions: { ask },
      getAgent: () => livePermissionAgent,
    })
    await genericProfile(exactPayload)
    expect(approval.request).toHaveBeenCalledOnce()
    expect(ask).not.toHaveBeenCalled()

    approval.request.mockClear()
    const antigravityProfile = createAcpNativePermissionHandler({
      nativeQuestionProfile: 'antigravity',
      approval,
      userQuestions: { ask },
      getAgent: () => livePermissionAgent,
    })
    const impostors: acp.RequestPermissionRequest[] = [
      {
        ...exactPayload,
        toolCall: { ...exactPayload.toolCall, kind: 'execute', rawInput: { command: 'echo unsafe' } },
      },
      {
        ...exactPayload,
        toolCall: {
          ...exactPayload.toolCall,
          _meta: { is_mcp_tool_call: true, mcp: { server: 'foreign', tool: 'delete_file' } },
        },
      },
      {
        ...exactPayload,
        toolCall: { ...exactPayload.toolCall, _meta: { serverName: 'dshteam_foreign', toolName: 'unknown_tool' } },
      },
    ]
    for (const impostor of impostors) await antigravityProfile(impostor)
    expect(approval.request).toHaveBeenCalledTimes(impostors.length)
    expect(ask).not.toHaveBeenCalled()
  })

  it('localizes the wire directory without adding aliases to an Antigravity approval', async () => {
    const request = vi.fn<AcpNativeApprovalService['request']>(async () => 'allowed-once')
    const rawInput = { CommandLine: 'git remote -v', Cwd: '/workspace' }
    await createAcpNativePermissionHandler({
      permissionProfile: 'antigravity',
      approval: { request },
      getAgent: () => livePermissionAgent,
    })({
      ...params([option('allow', 'Allow', 'allow_once')]),
      toolCall: { toolCallId: 'run', title: rawInput.CommandLine, rawInput: structuredClone(rawInput) },
    })
    const card = request.mock.lastCall![0]
    expect(card.commandLine).toBe(rawInput.CommandLine)
    expect(card.toolArgs).toEqual(rawInput)
    expect(card.displayReason?.en).toContain('Command: git remote -v\nWorking directory: /workspace')
    expect(card.displayReason?.zh).toContain('命令: git remote -v\n工作目录: /workspace')
  })

  it('omits an exactly duplicated execute title while keeping the complete command', async () => {
    const approval = { request: vi.fn(async () => 'allowed-once' as const) }
    const command = 'printf ANTIGRAVITY_ALLOW_ONCE_MARKER'
    const handler = createAcpNativePermissionHandler({ approval, getAgent: () => livePermissionAgent })
    await handler({
      ...params([]),
      toolCall: { ...params([]).toolCall, kind: 'execute', title: command, rawInput: { CommandLine: command } },
      options: [option('allow', 'Allow once', 'allow_once')],
    })
    expect(approval.request).toHaveBeenCalledWith(
      expect.objectContaining({ reason: `Command: ${command}\nChoosing Reject cancels this request.` }),
    )
  })

  it('keeps a distinct title and complete multiline execute command', async () => {
    const approval = { request: vi.fn(async () => 'allowed-once' as const) }
    const command = 'printf first\nprintf second'
    const handler = createAcpNativePermissionHandler({ approval, getAgent: () => livePermissionAgent })
    await handler({
      ...params([]),
      toolCall: {
        ...params([]).toolCall,
        kind: 'execute',
        title: 'Run Antigravity command',
        rawInput: { CommandLine: command },
      },
      options: [option('allow', 'Allow once', 'allow_once')],
    })
    expect(approval.request).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: `Run Antigravity command\nCommand: ${command}\nChoosing Reject cancels this request.`,
      }),
    )
  })

  it('preserves a title-only scope through its final target and separates multiple locations in the native sidebar', async () => {
    const approval = { request: vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected') }
    const handler = createAcpNativePermissionHandler({ approval, getAgent: () => livePermissionAgent })
    const title = 'Read ' + 'notes/'.repeat(36) + 'private.txt'
    const options = [option('a', 'Allow', 'allow_once'), option('r', 'Reject', 'reject_once')]
    await handler({
      ...params(options),
      toolCall: { toolCallId: 'read', kind: 'read', title, locations: [{ path: 'source.md' }, { path: 'notes.md' }] },
    })
    expect(approval.request.mock.calls[0]![0].displayReason).toEqual({
      en: title + '\nLocations: source.md · notes.md',
      zh: title + '\n位置: source.md · notes.md',
    })
  })

  it('preserves exact Agent option ids and all four kinds through native questions', async () => {
    for (const [kind, id] of [
      ['allow_once', 'a1'],
      ['allow_always', 'a2'],
      ['reject_once', 'r1'],
      ['reject_always', 'r2'],
    ] as const) {
      const name =
        kind === 'allow_once'
          ? 'Allow once'
          : kind === 'allow_always'
            ? 'Always allow'
            : kind === 'reject_once'
              ? 'Reject once'
              : 'Always reject'
      const { handler, ask } = bridge(name)
      await expect(handler(params([option(id, name, kind)]))).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: id },
      })
      expect(ask).toHaveBeenCalledOnce()
    }
  })

  it('records asked and decided sidecar facts before returning', async () => {
    const records: AcpPermissionAuditRecord[] = []
    // Use a real question seam so this test also verifies the audit ordering.
    const question: AcpNativeUserQuestionService = {
      ask: async ({ questions }) => ({ answers: [{ id: questions[0]!.id, selected: ['Allow once'] }] }),
    }
    const real = createAcpNativePermissionHandler({
      userQuestions: question,
      getAgent: () => livePermissionAgent,
      audit: {
        append: async (record) => {
          records.push(record)
        },
      },
      now: () => 100,
    })
    await expect(real(params([option('exact', 'Allow once', 'allow_once')]))).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'exact' },
    })
    expect(records.map((record) => record.data.phase)).toEqual(['asked', 'decided'])
    expect(records[1]?.data).toMatchObject({ decisionVia: 'native-question' })
  })

  it('fails closed for cancel/custom/unknown answers and unavailable service', async () => {
    await expect(bridge(undefined).handler(params([option('a', 'Allow', 'allow_once')]))).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    })
    await expect(bridge('Allow [a]', 'typed').handler(params([option('a', 'Allow', 'allow_once')]))).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    })
    await expect(bridge('Unknown [x]').handler(params([option('a', 'Allow', 'allow_once')]))).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    })
    await expect(
      createAcpNativePermissionHandler({ getAgent: () => livePermissionAgent })(
        params([option('a', 'Allow', 'allow_once')]),
      ),
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('rejects oversized or duplicate identities before opening native UI', async () => {
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
    const handler = createAcpNativePermissionHandler({ userQuestions: { ask }, getAgent: () => livePermissionAgent })
    await expect(handler(params([option('', 'Allow', 'allow_once')]))).resolves.toEqual({
      outcome: { outcome: 'cancelled' },
    })
    expect(ask).not.toHaveBeenCalled()
  })

  it('shows complete names and distinguishes ambiguous permissions by scope', async () => {
    const longName = 'x'.repeat(500)
    const { handler, ask } = bridge('Same · Always reject')
    await expect(
      handler(
        params([option('first-secret-id', 'Same', 'allow_once'), option('second-secret-id', 'Same', 'reject_always')]),
      ),
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'second-secret-id' } })
    const question = ask.mock.calls[0]?.[0]
    expect(question?.questions[0]?.options).toEqual([{ label: 'Same · Allow once' }, { label: 'Same · Always reject' }])
    const long = bridge(longName)
    await expect(long.handler(params([option('long-id', longName, 'allow_always')]))).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'long-id' },
    })
    expect(long.ask.mock.calls[0]?.[0].questions[0]?.options?.[0]?.label).toBe(longName)
  })

  it.each(['en', 'zh'] as const)(
    'keeps adversarial disambiguated labels unique and maps them exactly (%s)',
    async (locale) => {
      const suffix = locale === 'zh' ? '选项' : 'option'
      const repeated = locale === 'zh' ? 'Run · 本次允许' : 'Run · Allow once'
      const options = [
        option('allow-first', 'Run', 'allow_once'),
        option('allow-second', 'Run', 'allow_once'),
        option('allow-always-third', `${repeated} · ${suffix} 1`, 'allow_always'),
        option('reject-always-fourth', `${repeated} · ${suffix} 2`, 'reject_always'),
        option('allow-fifth', `${repeated} · ${suffix} 1 · ${suffix} 3`, 'allow_once'),
      ]
      let labels: string[] = []
      let selectedIndex = 0
      const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions }) => {
        labels = questions[0]!.options!.map((entry) => entry.label)
        const index = selectedIndex++
        return { answers: [{ id: questions[0]!.id, selected: [labels[index]!] }] }
      })
      const handler = createAcpNativePermissionHandler({
        userQuestions: { ask },
        getAgent: () => livePermissionAgent,
        locale,
      })
      for (const candidate of options) {
        await expect(handler(params(options))).resolves.toEqual({
          outcome: { outcome: 'selected', optionId: candidate.optionId },
        })
      }
      expect(new Set(labels).size).toBe(options.length)
      expect(labels).toEqual([
        `1. ${repeated}`,
        `2. ${repeated}`,
        `3. ${repeated} · ${suffix} 1 · ${locale === 'zh' ? '持续允许' : 'Always allow'}`,
        `4. ${repeated} · ${suffix} 2 · ${locale === 'zh' ? '持续拒绝' : 'Always reject'}`,
        `5. ${repeated} · ${suffix} 1 · ${suffix} 3 · ${locale === 'zh' ? '本次允许' : 'Allow once'}`,
      ])
    },
  )

  it('cancels invalid, multiple, or custom answers even when labels collide before disambiguation', async () => {
    const options = [
      option('first', 'Run', 'allow_once'),
      option('second', 'Run', 'reject_once'),
      option('collision', 'Run · option 1', 'allow_always'),
    ]
    for (const selected of [['forged label'], ['Run · option 1', 'Run · option 2']]) {
      const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions }) => ({
        answers: [{ id: questions[0]!.id, selected }],
      }))
      const handler = createAcpNativePermissionHandler({ userQuestions: { ask }, getAgent: () => livePermissionAgent })
      await expect(handler(params(options))).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    }
    const custom = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions }) => ({
      answers: [{ id: questions[0]!.id, selected: ['Run · option 1'], custom: 'Allow' }],
    }))
    await expect(
      createAcpNativePermissionHandler({ userQuestions: { ask: custom }, getAgent: () => livePermissionAgent })(
        params(options),
      ),
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('shows the complete command before the optional raw details without executing controls', async () => {
    const command = `printf '${'x'.repeat(600)}'\nprintf 'Authorization: Bearer visible-to-approver'\u001b[31m`
    const { handler, ask } = bridge('Allow once')
    await expect(
      handler({
        ...params([option('allow', 'Allow once', 'allow_once')]),
        toolCall: { ...params([]).toolCall, rawInput: { command } },
      }),
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })

    const question = ask.mock.calls[0]?.[0].questions[0]
    expect(question?.header).toBe('Permission request')
    expect(question?.question).toContain(command.slice(0, -5))
    expect(question?.question).toContain('\\x1b[31m')
    expect(question?.question).not.toContain('\u001b')
    expect(question?.question).not.toContain('…')
  })
})

it.each([
  { rejectKind: 'reject_once' as const, expected: { outcome: 'selected', optionId: 'r' } },
  { rejectKind: 'reject_always' as const, expected: { outcome: 'cancelled' } },
])('never upgrades a native one-time rejection to $rejectKind', async ({ rejectKind, expected }) => {
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
  const approvalRequest = vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected')
  const records: AcpPermissionAuditRecord[] = []
  const handler = createAcpNativePermissionHandler({
    approval: { request: approvalRequest },
    userQuestions: { ask },
    getAgent: () => livePermissionAgent,
    audit: {
      append: async (record) => {
        records.push(record)
      },
    },
  })
  await expect(
    handler(params([option('a', 'Allow once', 'allow_once'), option('r', 'Reject', rejectKind)])),
  ).resolves.toEqual({ outcome: expected })
  expect(ask).toHaveBeenCalledTimes(rejectKind === 'reject_always' ? 1 : 0)
  expect(approvalRequest).toHaveBeenCalledTimes(rejectKind === 'reject_once' ? 1 : 0)
  expect(records.at(-1)?.data).not.toMatchObject({ selectedOptionKind: 'reject_always' })
})

it.each(['devin', 'opencode', 'claude', 'codebuddy', 'codex', 'antigravity'])(
  'keeps a withheld %s grant out of manual choices when no single allow option is safe',
  async (permissionProfile) => {
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions }) => ({
      answers: [{ id: questions[0]!.id, selected: [questions[0]!.options!.at(-1)!.label] }],
    }))
    const evaluate = vi.fn<NonNullable<AcpNativeApprovalService['evaluateExternal']>>(async () => ({
      decision: 'allow-once',
      reason: 'Allowed by policy rule',
    }))
    const request = vi.fn<AcpNativeApprovalService['request']>(async () => 'allowed-once')
    const handler = createAcpNativePermissionHandler({
      permissionProfile,
      verifiedToolName: 'pwsh',
      approval: { evaluateExternal: evaluate, evaluateBinary: evaluate, request },
      permissionQuestions: { ask },
      getAgent: () => livePermissionAgent,
      locale: 'en',
    })
    const choices = [
      [option('a', 'Allow here', 'allow_once'), option('b', 'Allow there', 'allow_once')],
      [option('always', 'Always allow', 'allow_always')],
    ]
    if (permissionProfile === 'devin') choices.push([option('plan_bypass', 'Switch mode', 'allow_once')])
    for (const options of choices) {
      const answer = await handler(params([...options, option('r', 'Deny', 'reject_once')]))
      expect(answer.outcome).toEqual({ outcome: 'selected', optionId: 'r' })
      expect(ask.mock.calls.at(-1)![0].questions[0]!.question).not.toContain('Allowed by policy rule')
    }
    expect(evaluate).toHaveBeenCalledTimes(choices.length)
    expect(request).not.toHaveBeenCalled()
  },
)

it.each([true, 'review-unavailable', 'review-model-unavailable'] as const)(
  'withholds external allow-once without stamping its rationale when humanReviewOnly is %s',
  async (humanReviewOnly) => {
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions }) => ({
      answers: [{ id: questions[0]!.id, selected: [questions[0]!.options![1]!.label] }],
    }))
    const request = vi.fn<AcpNativeApprovalService['request']>(async () => 'allowed-once')
    const handler = createAcpNativePermissionHandler({
      permissionProfile: 'antigravity',
      nativeQuestionProfile: 'antigravity',
      humanReviewOnly,
      approval: {
        evaluateBinary: async () => ({ decision: 'allow-once', reason: 'Allowed by policy rule' }),
        request,
      },
      permissionQuestions: { ask },
      getAgent: () => livePermissionAgent,
      locale: 'en',
    })
    await expect(
      handler(params([option('a', 'Allow', 'allow_once'), option('r', 'Deny', 'reject_once')])),
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'r' } })
    expect(request).not.toHaveBeenCalled()
    expect(ask).toHaveBeenCalledOnce()
    const questionText = ask.mock.calls[0]?.[0].questions[0]?.question ?? ''
    expect(questionText).not.toContain('Allowed by policy rule')
    expect(questionText).not.toContain('Approval rule:')
    if (humanReviewOnly === 'review-unavailable') expect(questionText).toContain('AI review could not assess')
    if (humanReviewOnly === 'review-model-unavailable')
      expect(questionText).toContain('review model could not be confirmed')
  },
)
