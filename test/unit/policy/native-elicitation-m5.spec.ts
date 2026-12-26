import { describe, expect, it, vi } from 'vitest'
import type * as acp from '@agentclientprotocol/sdk'
import { isOpenCodeQuestion } from '../../../src/agents/compatibility.ts'
import { questionTextIn } from '../../../src/contract/permission-question.ts'
import { openCodeQuestionFixture } from '../../fixtures/opencode-question.ts'
import {
  createAcpNativeElicitationHandler,
  type AcpNativeUserQuestionService,
} from '../../../src/domain/policy/elicitation.ts'

const owner = { id: 'root-agent' }
const getAgent = () => owner

const form = (
  properties: Record<string, unknown>,
  required: string[] = Object.keys(properties),
  message = 'Please provide the release settings.',
): acp.CreateElicitationRequest =>
  ({
    mode: 'form',
    message,
    requestedSchema: { type: 'object', properties, required },
  }) as acp.CreateElicitationRequest

describe('native ACP form elicitation bridge (M5c)', () => {
  it('uses DSH native optionless questions for free text and consumes the custom answer channel', async () => {
    let question: { readonly options?: readonly unknown[] } | undefined
    const handler = createAcpNativeElicitationHandler({
      userQuestions: {
        ask: async ({ questions }) => {
          question = questions[0]
          return { answers: [{ id: 'summary', selected: [], custom: 'multi\nline' }] }
        },
      },
      getAgent,
    })

    await expect(handler(form({ summary: { type: 'string' } }))).resolves.toEqual({
      action: 'accept',
      content: { summary: 'multi\nline' },
    })
    expect(question?.options).toBeUndefined()
  })

  it.each([
    { enabled: true, label: 'Yes', ratio: 1.5, count: 2 },
    { enabled: false, label: 'No', ratio: 0, count: 0 },
  ])('maps typed answers to ACP content, preserving false and zero: %j', async ({ enabled, label, ratio, count }) => {
    const agent = { id: 'root-agent' }
    const requests: unknown[] = []
    const userQuestions: AcpNativeUserQuestionService = {
      ask: async (request) => {
        requests.push(request)
        return {
          answers: [
            { id: 'name', selected: [], custom: 'release-1' },
            { id: 'channel', selected: ['stable'] },
            { id: 'enabled', selected: [label] },
            { id: 'ratio', selected: [], custom: String(ratio) },
            { id: 'count', selected: [], custom: String(count) },
            { id: 'tags', selected: ['one', 'two'] },
          ],
        }
      },
    }
    const handler = createAcpNativeElicitationHandler({ userQuestions, getAgent: () => agent })
    const response = await handler(
      form({
        name: { type: 'string' },
        channel: { type: 'string', enum: ['stable', 'canary'] },
        enabled: { type: 'boolean' },
        ratio: { type: 'number', minimum: 0, maximum: 2 },
        count: { type: 'integer', minimum: 0, maximum: 3 },
        tags: { type: 'array', items: { type: 'string', enum: ['one', 'two', 'three'] }, minItems: 1 },
      }),
    )
    expect(response).toEqual({
      action: 'accept',
      content: {
        name: 'release-1',
        channel: 'stable',
        enabled,
        ratio,
        count,
        tags: ['one', 'two'],
      },
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ agent })
    const questions = (requests[0] as { questions: { id: string; detail?: string; multiSelect?: boolean }[] }).questions
    expect(questions.map((item) => item.id)).toEqual(['name', 'channel', 'enabled', 'ratio', 'count', 'tags'])
    expect(questions[0]).toMatchObject({ id: 'name', detail: 'Please provide the release settings.' })
    expect(questions.at(-1)).toMatchObject({ id: 'tags', multiSelect: true })
  })

  it('removes only exact trimmed duplicates from question detail and preserves other fields', async () => {
    const message = '请确认本地改动应该如何处理，并说明选择依据。'
    const questions: { id: string; question: string; detail?: string }[] = []
    const handler = createAcpNativeElicitationHandler({
      userQuestions: {
        ask: async ({ questions: requested }) => {
          questions.push(...requested)
          return {
            answers: requested.map((item) => ({ id: item.id, selected: [], custom: `value:${item.id}` })),
          }
        },
      },
      getAgent,
    })

    const response = await handler(
      form(
        {
          local_action: {
            type: 'string',
            title: '本地改动',
            description: `  ${message}\n`,
          },
          follow_up: {
            type: 'string',
            title: '补充说明',
            description: '第二项的独立说明必须保留。',
          },
        },
        ['local_action', 'follow_up'],
        message,
      ),
    )

    expect(questions).toEqual([
      { id: 'local_action', question: '本地改动', detail: message },
      { id: 'follow_up', question: '补充说明', detail: '第二项的独立说明必须保留。' },
    ])
    expect(response).toEqual({
      action: 'accept',
      content: { local_action: `value:local_action`, follow_up: `value:follow_up` },
    })
  })

  it('does not repeat detail that matches the question title after trimming', async () => {
    const sameText = '本地改动应该如何处理？'
    let requested: { id: string; question: string; detail?: string } | undefined
    const handler = createAcpNativeElicitationHandler({
      userQuestions: {
        ask: async ({ questions }) => {
          requested = questions[0]
          return { answers: [{ id: 'local_action', selected: [], custom: '保留' }] }
        },
      },
      getAgent,
    })

    const response = await handler(
      form(
        { local_action: { type: 'string', title: sameText, description: ` ${sameText} ` } },
        ['local_action'],
        sameText,
      ),
    )

    expect(requested).toEqual({ id: 'local_action', question: sameText })
    expect(response).toEqual({ action: 'accept', content: { local_action: '保留' } })
  })

  it('keeps distinct request and field details complete and ordered', async () => {
    const message = '请先说明本次操作的总体目标。'
    const description = `${message} 此字段还补充了不同的额外条件。`
    let requested: { id: string; question: string; detail?: string } | undefined
    const handler = createAcpNativeElicitationHandler({
      userQuestions: {
        ask: async ({ questions }) => {
          requested = questions[0]
          return { answers: [{ id: 'reason', selected: [], custom: '已确认' }] }
        },
      },
      getAgent,
    })

    await handler(form({ reason: { type: 'string', title: message, description } }, ['reason'], message))

    expect(requested).toEqual({ id: 'reason', question: message, detail: description })
  })

  it('declines URL and unsupported, nested, sensitive or malformed schemas before asking', async () => {
    const ask = vi.fn(async () => ({ answers: [] }))
    const userQuestions = { ask } as unknown as AcpNativeUserQuestionService
    const handler = createAcpNativeElicitationHandler({ userQuestions, getAgent })
    await expect(
      handler({ mode: 'url', message: 'login', url: 'https://example.com/login' } as acp.CreateElicitationRequest),
    ).resolves.toEqual({ action: 'cancel' })
    await expect(handler(form({ secret: { type: 'string' } }))).resolves.toEqual({ action: 'cancel' })
    await expect(handler(form({ nested: { type: 'object', properties: {} } }))).resolves.toEqual({ action: 'cancel' })
    await expect(
      handler(form({ value: { type: 'string', enum: ['a'], oneOf: [{ const: 'a', title: 'A' }] } })),
    ).resolves.toEqual({ action: 'cancel' })
    expect(ask).not.toHaveBeenCalled()
  })

  it.each([{ isSecret: true }, { _meta: { codex: { isSecret: true } } }])(
    'does not present a marked secret even with neutral labels %j',
    async (marker) => {
      const ask = vi.fn(async () => ({ answers: [] }))
      const handler = createAcpNativeElicitationHandler({ userQuestions: { ask }, getAgent })
      const item = { type: 'string', title: 'Your input', ...marker }
      await expect(handler(form({ plan: { type: 'string' }, plan_note: item }, ['plan']))).resolves.toEqual({
        action: 'cancel',
      })
      expect(ask).not.toHaveBeenCalled()
    },
  )

  it('fails closed without the host service/Agent and never opens a URL', async () => {
    const params = form({ value: { type: 'string' } })
    await expect(createAcpNativeElicitationHandler({ getAgent })(params)).resolves.toEqual({
      action: 'cancel',
    })
    await expect(
      createAcpNativeElicitationHandler({
        userQuestions: { ask: async () => ({ answers: [] }) },
        getAgent: () => undefined,
      })(params),
    ).resolves.toEqual({ action: 'cancel' })
  })

  it('propagates the prompt signal, and abort/throw/no answerer become cancel', async () => {
    const controller = new AbortController()
    let received: AbortSignal | undefined
    const service: AcpNativeUserQuestionService = {
      ask: async (request) => {
        received = request.signal
        return { answers: [{ id: 'value', selected: [], custom: 'ok' }] }
      },
    }
    const handler = createAcpNativeElicitationHandler({ userQuestions: service, getAgent })
    await expect(handler(form({ value: { type: 'string' } }), controller.signal)).resolves.toEqual({
      action: 'accept',
      content: { value: 'ok' },
    })
    expect(received).toBe(controller.signal)
    controller.abort()
    await expect(handler(form({ value: { type: 'string' } }), controller.signal)).resolves.toEqual({ action: 'cancel' })
    const throwing = createAcpNativeElicitationHandler({
      userQuestions: {
        ask: async () => {
          throw new Error('no provider')
        },
      },
      getAgent,
    })
    await expect(throwing(form({ value: { type: 'string' } }))).resolves.toEqual({ action: 'cancel' })
  })

  it.each(['replaced', 'removed', 'aborted'] as const)(
    'discards a late form answer when its owner or prompt is %s',
    async (scenario) => {
      const controller = new AbortController()
      let live: typeof owner | undefined = owner
      const reply = Promise.withResolvers<Awaited<ReturnType<AcpNativeUserQuestionService['ask']>>>()
      const ask = vi.fn(() => reply.promise)
      const handler = createAcpNativeElicitationHandler({
        getAgent: () => live,
        userQuestions: { ask },
      })
      const pending = handler(form({ value: { type: 'string' } }), controller.signal)
      expect(ask).toHaveBeenCalledOnce()
      if (scenario === 'aborted') controller.abort()
      else live = scenario === 'replaced' ? { ...owner } : undefined
      reply.resolve({ answers: [{ id: 'value', selected: [], custom: 'private' }] })
      await expect(pending).resolves.toEqual({ action: 'cancel' })
    },
  )

  it('keeps concurrent requests isolated', async () => {
    const answers = ['first', 'second']
    const service: AcpNativeUserQuestionService = {
      ask: vi.fn(async () => {
        const custom = answers.shift() ?? ''
        return { answers: [{ id: 'value', selected: [], custom }] }
      }),
    }
    const handler = createAcpNativeElicitationHandler({ userQuestions: service, getAgent })
    const [first, second] = await Promise.all([
      handler(form({ value: { type: 'string' } })),
      handler(form({ value: { type: 'string' } })),
    ])
    expect(first).toEqual({ action: 'accept', content: { value: 'first' } })
    expect(second).toEqual({ action: 'accept', content: { value: 'second' } })
    expect(service.ask).toHaveBeenCalledTimes(2)
  })
  describe('opt-in Codex MCP form policy', () => {
    const request = (scopes = ['once', 'session', 'always']) => ({
      ...form({ persist: { type: 'string', enum: scopes } }),
      _meta: { codex_approval_kind: 'mcp_tool_call' },
    })
    const agent = { id: 'test' }
    const ask = vi.fn(async () => ({ answers: [{ id: 'persist', selected: ['Allow for this session'] }] }))
    it.each([
      ['allow-once', { action: 'accept', content: { persist: 'once' } }],
      ['deny-once', { action: 'decline' }],
      ['failed', { action: 'cancel' }],
      ['cancelled', { action: 'cancel' }],
    ] as const)('delivers the %s answer without a human or persistent grant', async (decision, expected) => {
      ask.mockClear()
      const evaluateOnce = vi.fn(async () => decision)
      const handler = createAcpNativeElicitationHandler({
        getAgent: () => agent,
        hostToolName: 'list_subagent_models',
        userQuestions: { ask },
        evaluateOnce,
        humanQuestionAllowed: () => false,
      })
      expect(await handler(request())).toEqual(expected)
      expect(evaluateOnce).toHaveBeenCalledExactlyOnceWith(agent)
      expect(ask).not.toHaveBeenCalled()
    })
    it.each(['absent', 'no-once', 'free-text', 'extra-field', 'unverified', 'deferred', 'unattended'] as const)(
      'preserves native human and delegation boundaries (%s)',
      async (scenario) => {
        ask.mockClear()
        const evaluateOnce = vi.fn(async () => 'not-applicable' as const)
        const handler = createAcpNativeElicitationHandler({
          getAgent: () => agent,
          userQuestions: { ask },
          ...(scenario !== 'unverified' && { hostToolName: 'list_subagent_models' }),
          ...(scenario !== 'absent' && { evaluateOnce }),
          humanQuestionAllowed: () => scenario !== 'unattended',
        })
        const params = request(scenario === 'no-once' ? ['session', 'always'] : undefined)
        const fields =
          scenario === 'free-text'
            ? { persist: { type: 'string' } }
            : scenario === 'extra-field'
              ? { persist: { type: 'string', enum: ['once', 'session'] }, other: { type: 'string' } }
              : undefined
        const result = await handler(fields ? { ...form(fields), _meta: params._meta } : params)
        expect(evaluateOnce).toHaveBeenCalledTimes(scenario === 'deferred' || scenario === 'unattended' ? 1 : 0)
        expect(ask).toHaveBeenCalledTimes(scenario === 'unattended' ? 0 : 1)
        if (scenario === 'deferred')
          expect(ask).toHaveBeenCalledWith(
            expect.objectContaining({
              questions: [expect.objectContaining({ acpScopes: ['allow_once', 'allow_session', 'allow_always'] })],
            }),
          )
        if (scenario === 'unverified')
          expect(ask).toHaveBeenCalledWith(
            expect.objectContaining({ questions: [expect.not.objectContaining({ acpScopes: expect.anything() })] }),
          )
        if (scenario === 'unattended') expect(result.action).toBe('cancel')
        if (scenario === 'deferred') expect(result).toEqual({ action: 'accept', content: { persist: 'session' } })
      },
    )
    it('keeps policy errors out of the delegated human-question fallback', async () => {
      const approveDelegatedOnce = vi.fn(async () => true)
      const handler = createAcpNativeElicitationHandler({
        getAgent: () => agent,
        hostToolName: 'test',
        userQuestions: { ask },
        evaluateOnce: async () => {
          throw Object.assign(new Error('policy interrupted'), { code: 'DELEGATED_CALLER' })
        },
        approveDelegatedOnce,
      })
      expect(await handler(request(['once']))).toEqual({ action: 'cancel' })
      expect(approveDelegatedOnce).not.toHaveBeenCalled()
    })
    it('discards a human permission choice after replacement by a new Agent with the same id', async () => {
      let live = agent
      const permission = vi.fn(async () => {
        live = { ...agent }
        return { answers: [{ id: 'persist', selected: ['Allow once'] }] }
      })
      const handler = createAcpNativeElicitationHandler({
        getAgent: () => live,
        userQuestions: { ask },
        permissionQuestions: { ask: permission },
        hostToolName: 'bash',
      })
      await expect(handler(request())).resolves.toEqual({ action: 'cancel' })
      expect(permission).toHaveBeenCalledOnce()
    })
    it('withdraws a pending policy grant after request cancellation', async () => {
      const abort = new AbortController()
      const asked = Promise.withResolvers<void>()
      const policy = Promise.withResolvers<'allow-once'>()
      const handler = createAcpNativeElicitationHandler({
        getAgent: () => agent,
        hostToolName: 'test',
        userQuestions: { ask },
        evaluateOnce: async () => {
          asked.resolve()
          return policy.promise
        },
      })
      const response = handler(request(), abort.signal)
      await asked.promise
      abort.abort()
      policy.resolve('allow-once')
      expect(await response).toEqual({ action: 'cancel' })
    })
  })
  it.each(['zh-CN', 'en'])(
    'normalizes Codex scope labels in %s and returns the exact selected scope',
    async (locale) => {
      const params = {
        ...form({
          persist: {
            type: 'string',
            title: 'Approval scope',
            oneOf: [
              { const: 'once', title: 'Allow once' },
              { const: 'session', title: 'Allow for this session' },
              { const: 'always', title: "Allow and don't ask again" },
            ],
          },
        }),
        _meta: { codex_approval_kind: 'mcp_tool_call' },
      }
      for (const [index, scope] of ['once', 'session', 'always'].entries()) {
        const handler = createAcpNativeElicitationHandler({
          locale,
          hostToolName: 'glob',
          getAgent,
          userQuestions: {
            ask: async ({ questions }) => {
              expect(questions[0]?.header).toBeUndefined()
              expect(questions[0]?.question).toBe(locale === 'en' ? 'Approval scope' : '授权范围')
              expect(questions[0]?.detail).toContain('glob')
              expect(questions[0]?.options?.map((option) => option.label)).not.toContain('persist')
              return { answers: [{ id: 'persist', selected: [questions[0]!.options![index]!.label] }] }
            },
          },
        })
        expect(await handler(params)).toEqual({ action: 'accept', content: { persist: scope } })
      }
    },
  )

  it.each([
    [
      'bash',
      'command',
      'node inspect.mjs --password fixture-credential',
      'Command: node inspect.mjs',
      '命令: node inspect.mjs',
    ],
    ['read', 'file_path', '订单/甲.json', 'Read file: 订单/甲.json', '读取文件: 订单/甲.json'],
    ['grep', 'pattern', 'invoice.*', 'Search contents: invoice.*', '搜索内容: invoice.*'],
  ] as const)(
    'shows the matching %s operation, not a neighbouring call or its credentials',
    async (tool, key, value, en, zh) => {
      const args = { [key]: value, cwd: '/fixture', env: { API_KEY: 'fixture-secret' }, extraScope: 'workspace' }
      const hostToolCall = {
        toolCallId: 'caller',
        _meta: { is_mcp_tool_call: true },
        rawInput: { tool, server: 'dshteam_fixture', arguments: args },
      }
      const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async ({ questions: [question] }) => ({
        answers: [{ id: question!.id, selected: [question!.options!.find((o) => o.label === 'Allow once')!.label] }],
      }))
      const handler = createAcpNativeElicitationHandler({
        getAgent,
        hostToolName: tool,
        hostToolCall,
        userQuestions: { ask },
        permissionQuestions: { ask },
      })
      const request = {
        ...form({ persist: { type: 'string', enum: ['always', 'once', 'session'] } }),
        toolCallId: 'caller',
        _meta: { codex_approval_kind: 'mcp_tool_call' },
      }
      await expect(handler(request)).resolves.toEqual({ action: 'accept', content: { persist: 'once' } })
      const question = ask.mock.calls[0]![0].questions[0]!
      expect(question.question).toContain(en)
      expect(question.question).toContain('Working directory: /fixture')
      expect(question.question).toContain('workspace')
      expect(questionTextIn(question, 'zh').question).toContain(zh)
      expect(questionTextIn(question, 'zh').options?.[1]?.label).toBe('仅允许一次')
      expect(JSON.stringify(question)).not.toMatch(/fixture-credential|fixture-secret|dshteam_fixture/)
      expect(args.env.API_KEY).toBe('fixture-secret')
      await handler({ ...request, toolCallId: 'neighbour' })
      expect(ask.mock.calls[1]![0].questions[0]!.question).not.toContain('/fixture')
      const single = { ...request, ...form({ persist: { type: 'string', enum: ['once'] } }) }
      await expect(handler(single)).resolves.toEqual({ action: 'accept', content: { persist: 'once' } })
      const native = ask.mock.calls[2]![0].questions[0]!
      expect(native.id).toBe('persist')
      expect(native.detail).toContain(en)
      expect(native.detail).not.toMatch(/fixture-credential|fixture-secret|dshteam_fixture/)
    },
  )

  it('hides only the verified Codex bridge route and preserves arguments, extra scope and external identities', async () => {
    const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
    const show = async (tool: string, payload: Record<string, unknown>, local = true) => {
      const server = local ? 'dshteam_fixture' : 'dshteam_external'
      const message = `Allow the ${server} MCP server to run tool "${tool}"?`
      const rawInput = { server, tool, ...payload }
      const handler = createAcpNativeElicitationHandler({
        getAgent,
        ...(local && {
          hostToolName: tool,
          hostToolCall: { toolCallId: 'caller', _meta: { is_mcp_tool_call: true }, rawInput },
        }),
        userQuestions: { ask },
        permissionQuestions: { ask },
      })
      await handler({
        ...form({ persist: { type: 'string', enum: ['once', 'session'] } }),
        message,
        toolCallId: 'caller',
        _meta: { codex_approval_kind: 'mcp_tool_call' },
      })
      expect(rawInput).toEqual({ server, tool, ...payload })
      const question = ask.mock.calls.at(-1)![0].questions[0]!
      expect(JSON.stringify(question)).not.toMatch(/dshteam_fixture|fixture-secret/)
      return question
    }
    const empty = await show('custom', { arguments: {} })
    expect(empty.question).toBe('Allow the Agent to use the DSH tool "custom"?')
    expect(empty.detail).toBeUndefined()
    const files = [{ path: 'delivery.txt' }, { path: 'sales.xlsx', description: 'Sales report' }]
    const present = await show('present', { arguments: { files, token: 'fixture-secret' } })
    expect(present.question).toContain('File path: "delivery.txt"')
    expect(questionTextIn(present, 'zh').question).toContain('文件路径: "sales.xlsx" · "Sales report"')
    const other = await show('present', { arguments: { files: [...files, { path: 'draft', target: 'external' }] } })
    expect(other.question).toContain('delivery.txt')
    expect(other.question).toContain('"target": "external"')
    const extended = await show('forward', { arguments: { server: 'other-mcp', tool: 'export' }, scope: 'team' })
    expect(extended.question).toContain('other-mcp')
    expect(extended.question).toContain('export')
    expect(extended.question).toContain('team')
    expect((await show('custom', {}, false)).detail).toContain('dshteam_external')
  })

  it('preserves titled options/descriptions, disambiguates collisions and maps arrays back to values', async () => {
    const oneOf = [
      { const: 'a', title: 'Same', description: 'First' },
      { const: 'b', title: 'Same' },
      { const: 'c', title: 'Same (a)' },
    ]
    const handler = createAcpNativeElicitationHandler({
      getAgent,
      userQuestions: {
        ask: async ({ questions }) => {
          const options = questions[0]!.options!
          expect(new Set(options.map((option) => option.label)).size).toBe(3)
          expect(options[0]?.description).toBe('First')
          return { answers: [{ id: 'choices', selected: [options[0]!.label, options[2]!.label] }] }
        },
      },
    })
    expect(
      await handler(form({ choices: { type: 'array', title: 'Choose', items: { type: 'string', oneOf } } })),
    ).toEqual({ action: 'accept', content: { choices: ['a', 'c'] } })
  })

  it.each([{ selected: [], custom: 'always' }, { selected: ['always'] }, { selected: ['Allow once', 'Always allow'] }])(
    'does not guess enum values from free text or ambiguous selections: %j',
    async (answer) => {
      const handler = createAcpNativeElicitationHandler({
        getAgent,
        userQuestions: {
          ask: async () => ({ answers: [{ id: 'persist', ...answer }] }),
        },
      })
      expect(
        await handler(
          form({
            persist: {
              type: 'string',
              oneOf: [
                { const: 'once', title: 'Allow once' },
                { const: 'always', title: 'Always allow' },
              ],
            },
          }),
        ),
      ).toEqual({ action: 'cancel' })
    },
  )

  it.each([true, false])(
    'uses child-owned approval for a singleton once scope after delegated rejection (allowed=%s)',
    async (allowed) => {
      const controller = new AbortController()
      const approveDelegatedOnce = vi.fn(async (signal?: AbortSignal) => {
        expect(signal).toBe(controller.signal)
        return allowed
      })
      const handler = createAcpNativeElicitationHandler({
        getAgent,
        hostToolName: 'bash',
        approveDelegatedOnce,
        userQuestions: {
          ask: async () => {
            throw Object.assign(new Error('owned child'), { code: 'DELEGATED_CALLER' })
          },
        },
      })
      const params = {
        ...form({ persist: { type: 'string', enum: ['once'] } }),
        _meta: { codex_approval_kind: 'mcp_tool_call' },
      }
      expect(await handler(params, controller.signal)).toEqual(
        allowed ? { action: 'accept', content: { persist: 'once' } } : { action: 'cancel' },
      )
      expect(approveDelegatedOnce).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    'unverified',
    'ordinary-form',
    'extra-field',
    'persistent-only',
    'multiple-scopes',
    'other-error',
    'aborted',
    'approval-error',
    'late-abort',
    'replaced-before-approval',
    'replaced-during-approval',
  ])('fails closed for delegated approval: %s', async (scenario) => {
    let live = owner
    const controller = new AbortController()
    const approveDelegatedOnce = vi.fn(async () => {
      if (scenario === 'approval-error') throw new Error('offline')
      if (scenario === 'late-abort') controller.abort()
      if (scenario === 'replaced-during-approval') live = { ...owner }
      return true
    })
    const handler = createAcpNativeElicitationHandler({
      getAgent: () => live,
      ...(scenario === 'unverified' ? {} : { hostToolName: 'bash' }),
      approveDelegatedOnce,
      userQuestions: {
        ask: async () => {
          if (scenario === 'aborted') controller.abort()
          if (scenario === 'replaced-before-approval') live = { ...owner }
          throw Object.assign(new Error('question rejected'), {
            code: scenario === 'other-error' ? 'NO_PROVIDER' : 'DELEGATED_CALLER',
          })
        },
      },
    })
    const params = {
      ...form({
        persist: {
          type: 'string',
          enum:
            scenario === 'persistent-only'
              ? ['session', 'always']
              : scenario === 'multiple-scopes'
                ? ['once', 'always']
                : ['once'],
        },
        ...(scenario === 'extra-field' ? { note: { type: 'string' } } : {}),
      }),
      ...(scenario === 'ordinary-form' ? {} : { _meta: { codex_approval_kind: 'mcp_tool_call' } }),
    }
    expect(await handler(params, controller.signal)).toEqual({ action: 'cancel' })
    expect(approveDelegatedOnce).toHaveBeenCalledTimes(
      ['approval-error', 'late-abort', 'replaced-during-approval'].includes(scenario) ? 1 : 0,
    )
  })

  it.each([
    ['B', { action: 'accept', content: { plan: 'one' } }],
    ['A', { action: 'accept', content: { plan: 'two' } }],
    ['A (Recommended)', { action: 'cancel' }],
  ] as const)('uses the wire value only for a unique submitted title alongside %s', async (other, expected) => {
    const handler = createAcpNativeElicitationHandler({
      getAgent,
      userQuestions: { ask: async () => ({ answers: [{ id: 'plan', selected: ['A'] }] }) },
    })
    const oneOf = [
      { const: 'one', title: 'A（推荐）' },
      { const: 'two', title: other },
    ]
    expect(await handler(form({ plan: { type: 'string', oneOf } }))).toEqual(expected)
  })

  it.each([
    { host: true, codex: false },
    { host: false, codex: true },
    { host: true, codex: true },
  ])('requires the exact permission title (host=$host, codex=$codex)', async ({ host, codex }) => {
    const title = 'Other (Recommended)'
    const oneOf = [
      { const: 'once', title: 'Once' },
      { const: 'other', title },
    ]
    const request = {
      ...form({ persist: { type: 'string', oneOf } }),
      ...(codex ? { _meta: { codex_approval_kind: 'mcp_tool_call' } } : {}),
    }
    const answer = (label: string) =>
      createAcpNativeElicitationHandler({
        getAgent,
        ...(host ? { hostToolName: 'glob' } : {}),
        userQuestions: { ask: async () => ({ answers: [{ id: 'persist', selected: [label] }] }) },
      })(request)
    expect(await answer('Other')).toEqual({ action: 'cancel' })
    expect(await answer(title)).toEqual({ action: 'accept', content: { persist: 'other' } })
  })

  describe('OpenCode question tool (#75)', () => {
    it.each([
      ['single choice', false, ['B'], undefined, { q0: 'B' }],
      ['single custom', false, [], 'My plan', { q0_custom: 'My plan' }],
      ['multiple choices and custom', true, ['A', 'B'], 'Another plan', { q0: ['A', 'B'], q0_custom: 'Another plan' }],
      ['custom multi-select only', true, [], 'My plan', { q0_custom: 'My plan' }],
      ['skipped', false, [], undefined, {}],
    ] as const)('keeps %s on one native question', async (_name, multiple, selected, custom, content) => {
      const { tool, request } = openCodeQuestionFixture(multiple)
      expect(isOpenCodeQuestion('OpenCode', request, tool)).toBe(true)
      const handler = createAcpNativeElicitationHandler({
        getAgent,
        pairedQuestion: 'opencode',
        userQuestions: {
          ask: async ({ questions }) => {
            expect(questions.map((q) => q.id)).toEqual(['q0'])
            expect(questions[0]?.multiSelect === true).toBe(multiple)
            return { answers: [{ id: 'q0', selected, ...(custom === undefined ? {} : { custom }) }] }
          },
        },
      })
      await expect(handler(request)).resolves.toEqual({ action: 'accept', content })
    })

    it.each([
      ['A（推荐）', false],
      ['A (Recommended)', false],
      ['A (RECOMMENDED)', true],
    ] as const)('restores %s and omits the skipped second question (multi=%s)', async (label, multi) => {
      const first = openCodeQuestionFixture(multi, label)
      const second = openCodeQuestionFixture()
      const tool = {
        ...first.tool,
        rawInput: { questions: [...first.tool.rawInput.questions, ...second.tool.rawInput.questions] },
      }
      const request = {
        ...first.request,
        requestedSchema: {
          ...first.request.requestedSchema,
          properties: {
            ...first.request.requestedSchema.properties,
            q1: second.request.requestedSchema.properties.q0,
            q1_custom: second.request.requestedSchema.properties.q0_custom,
          },
        },
      }
      expect(isOpenCodeQuestion('OpenCode', request, tool)).toBe(true)
      const handler = createAcpNativeElicitationHandler({
        getAgent,
        pairedQuestion: 'opencode',
        userQuestions: {
          ask: async ({ questions }) => {
            expect(questions.map((q) => q.id)).toEqual(['q0', 'q1'])
            return {
              answers: [
                { id: 'q0', selected: multi ? ['A', 'B'] : ['A'] },
                { id: 'q1', selected: [] },
              ],
            }
          },
        },
      })
      await expect(handler(request)).resolves.toEqual({
        action: 'accept',
        content: { q0: multi ? [label, 'B'] : label },
      })
    })

    it('requires the live OpenCode call, its original input and the whole generated schema', () => {
      const { tool, request } = openCodeQuestionFixture()
      expect(isOpenCodeQuestion('another-agent', request, tool)).toBe(false)
      expect(isOpenCodeQuestion('OpenCode', request, undefined)).toBe(false)
      expect(isOpenCodeQuestion('OpenCode', request, { ...tool, name: 'another-tool' })).toBe(false)
      expect(isOpenCodeQuestion('OpenCode', request, { ...tool, toolCallId: 'another-call' })).toBe(false)
      expect(isOpenCodeQuestion('OpenCode', request, { ...tool, rawInput: {} })).toBe(false)
      const properties = request.requestedSchema.properties
      for (const requestedSchema of [
        {},
        { properties: null },
        { properties: [] },
        { ...request.requestedSchema, properties: { ...properties, notes: { type: 'string' as const } } },
        {
          ...request.requestedSchema,
          properties: { ...properties, q0_custom: { ...properties.q0_custom, maxLength: 10 } },
        },
        { ...request.requestedSchema, properties: { ...properties, q0: { ...properties.q0, title: 'New plan' } } },
        { ...request.requestedSchema, required: ['q0_custom'] },
      ]) {
        expect(isOpenCodeQuestion('OpenCode', { ...request, requestedSchema }, tool)).toBe(false)
      }
    })
  })

  describe('optional fields without inferred companion relationships (#75)', () => {
    type Answer = { id: string; selected: string[]; custom?: string }
    const ask = (answers: (ids: readonly string[]) => Answer[]) => {
      const seen: Parameters<AcpNativeUserQuestionService['ask']>[0]['questions'][] = []
      const handler = createAcpNativeElicitationHandler({
        getAgent,
        userQuestions: {
          ask: async ({ questions }) => {
            seen.push([...questions])
            return { answers: answers(questions.map((question) => question.id)) }
          },
        },
      })
      return { handler, seen }
    }
    // A generic form can legitimately name an independent text field "(other)".
    const single = (required: string[] = []) =>
      form(
        {
          pick: {
            type: 'string',
            title: 'Repro',
            oneOf: [
              { const: 'a', title: 'Option A' },
              { const: 'b', title: 'Option B' },
            ],
          },
          pick_custom: { type: 'string', title: 'Repro (other)', description: 'Type your own answer' },
        },
        required,
      )

    it.each([
      ['a listed choice', ['Option A'], undefined, { pick: 'a' }],
      ['the independent text answer', [], 'my own', { pick_custom: 'my own' }],
      ['both fields', ['Option B'], 'deployment notes', { pick: 'b', pick_custom: 'deployment notes' }],
      ['Skip', [], undefined, {}],
    ] as const)('preserves both questions and accepts %s', async (_name, selected, custom, content) => {
      const { handler, seen } = ask(() => [
        { id: 'pick', selected: [...selected] },
        { id: 'pick_custom', selected: [], ...(custom === undefined ? {} : { custom }) },
      ])
      await expect(handler(single())).resolves.toEqual({ action: 'accept', content })
      expect(seen[0]!.map((question) => question.id)).toEqual(['pick', 'pick_custom'])
      expect(seen[0]!.map((question) => question.header)).toEqual(['Optional', 'Optional'])
      expect(seen[0]![1]).toMatchObject({ question: 'Repro (other)', detail: 'Type your own answer' })
    })

    it('preserves an independent optional field whose name ends in _custom', async () => {
      const { handler, seen } = ask(() => [
        { id: 'plan', selected: ['pro'] },
        { id: 'plan_custom', selected: [], custom: 'Use our existing deployment' },
      ])
      await expect(
        handler(
          form(
            {
              plan: { type: 'string', enum: ['basic', 'pro'] },
              plan_custom: {
                type: 'string',
                title: 'Custom deployment notes',
                description: 'Describe changes needed for the selected plan',
              },
            },
            [],
          ),
        ),
      ).resolves.toEqual({ action: 'accept', content: { plan: 'pro', plan_custom: 'Use our existing deployment' } })
      expect(seen[0]![1]).toMatchObject({
        id: 'plan_custom',
        question: 'Custom deployment notes',
        detail: 'Describe changes needed for the selected plan',
      })
    })

    it('parses a titled anyOf multi-select and preserves the separate text field', async () => {
      const { handler, seen } = ask(() => [
        { id: 'tags', selected: ['One', 'Two'] },
        { id: 'tags_custom', selected: [], custom: 'three' },
      ])
      const params = form(
        {
          tags: {
            type: 'array',
            items: {
              anyOf: [
                { const: 'one', title: 'One' },
                { const: 'two', title: 'Two' },
              ],
            },
          },
          tags_custom: { type: 'string', description: 'Add your own answer' },
        },
        [],
      )
      await expect(handler(params)).resolves.toEqual({
        action: 'accept',
        content: { tags: ['one', 'two'], tags_custom: 'three' },
      })
      expect(seen[0]).toHaveLength(2)
      expect(seen[0]![0]!.multiSelect).toBe(true)
    })

    it('rejects a multi-select declaring both oneOf and anyOf', async () => {
      const { handler, seen } = ask(() => [])
      const choices = [{ const: 'one', title: 'One' }]
      await expect(
        handler(form({ tags: { type: 'array', items: { oneOf: choices, anyOf: choices } } })),
      ).resolves.toEqual({ action: 'cancel' })
      expect(seen).toHaveLength(0)
    })

    it('preserves a required choice and omits the skipped optional text field', async () => {
      const { handler, seen } = ask(() => [
        { id: 'pick', selected: ['Option B'] },
        { id: 'pick_custom', selected: [] },
      ])
      await expect(handler(single(['pick']))).resolves.toEqual({ action: 'accept', content: { pick: 'b' } })
      expect(seen[0]!.map((question) => question.id)).toEqual(['pick', 'pick_custom'])
      expect(seen[0]!.map((question) => question.header)).toEqual([undefined, 'Optional'])
    })

    it.each([
      ['a required companion', { a: { type: 'string', enum: ['x'] }, a_custom: { type: 'string' } }, ['a_custom']],
      [
        'a companion that is not adjacent',
        { a: { type: 'string', enum: ['x'] }, note: { type: 'string' }, a_custom: { type: 'string' } },
        [],
      ],
      ['a text field without choices', { a: { type: 'string' }, a_custom: { type: 'string' } }, []],
    ] as const)('does not merge %s', async (_name, properties, required) => {
      const { handler, seen } = ask((ids) => ids.map((id) => ({ id, selected: [] })))
      await handler(form(properties, [...required]))
      expect(seen[0]!.map((question) => question.id)).toEqual(Object.keys(properties))
    })

    it.each([false, true])('refuses enum free text regardless of a following _custom field: %s', async (withCustom) => {
      const { handler } = ask(() => [{ id: 'pick', selected: [], custom: 'anything' }])
      await expect(
        handler(
          form(
            { pick: { type: 'string', enum: ['a', 'b'] }, ...(withCustom ? { pick_custom: { type: 'string' } } : {}) },
            [],
          ),
        ),
      ).resolves.toEqual({ action: 'cancel' })
    })

    it('omits skipped optional enum, number, boolean and constrained text fields', async () => {
      const { handler } = ask((ids) => ids.map((id) => ({ id, selected: [] })))
      const params = form(
        {
          choice: { type: 'string', enum: ['a', 'b'] },
          count: { type: 'integer', minimum: 1 },
          enabled: { type: 'boolean' },
          code: { type: 'string', minLength: 3 },
          tags: { type: 'array', minItems: 1, items: { enum: ['one'] } },
        },
        [],
      )
      await expect(handler(params)).resolves.toEqual({ action: 'accept', content: {} })
    })

    it.each([
      { type: 'string' },
      { type: 'string', enum: ['a', 'b'] },
      { type: 'number' },
      { type: 'boolean' },
      { type: 'array', items: { enum: ['a'] } },
    ])('cancels when a required field is missing or skipped: %j', async (field) => {
      for (const answers of [[], [{ id: 'value', selected: [] }]]) {
        const { handler } = ask(() => answers)
        await expect(handler(form({ value: field }))).resolves.toEqual({ action: 'cancel' })
      }
    })

    it('validates the independent text field constraints', async () => {
      const { handler } = ask(() => [{ id: 'pick_custom', selected: [], custom: 'x' }])
      const params = single()
      ;(params as any).requestedSchema.properties.pick_custom.minLength = 3
      await expect(handler(params)).resolves.toEqual({ action: 'cancel' })
    })
  })

  it.each([
    ['missing', []],
    ['skipped', [{ id: 'persist', selected: [] }]],
    ['blank', [{ id: 'persist', selected: [], custom: '  ' }]],
  ] as const)('cancels an optional permission scope when its answer is %s', async (_name, answers) => {
    const handler = createAcpNativeElicitationHandler({
      getAgent,
      hostToolName: 'bash',
      userQuestions: { ask: async () => ({ answers }) },
    })
    for (const choices of [['once'], ['once', 'session', 'always']]) {
      const params = {
        ...form({ persist: { type: 'string', enum: choices } }, []),
        _meta: { codex_approval_kind: 'mcp_tool_call' },
      }
      await expect(handler(params)).resolves.toEqual({ action: 'cancel' })
    }
  })

  it('accepts an explicitly selected optional permission scope without answering it on the user behalf', async () => {
    const handler = createAcpNativeElicitationHandler({
      getAgent,
      hostToolName: 'bash',
      userQuestions: {
        ask: async ({ questions }) => {
          expect(questions[0]?.header).toBeUndefined()
          return { answers: [{ id: 'persist', selected: [questions[0]!.options![1]!.label] }] }
        },
      },
    })
    await expect(
      handler({
        ...form({ persist: { type: 'string', enum: ['once', 'session', 'always'] } }, []),
        _meta: { codex_approval_kind: 'mcp_tool_call' },
      }),
    ).resolves.toEqual({ action: 'accept', content: { persist: 'session' } })
  })
})
