import { activityStreamFactory } from '../../support/activity-stream.ts'
import { describe, expect, it, vi } from 'vitest'
import {
  activityJournalSessionId,
  activityRowElement,
  reviewActivityElement,
  ActivityRow,
  completedProjectedChild,
  nativeActivityToolBlock,
  usesNativeActivityToolProjection,
  visibleActivityRows,
} from '../../../src/client/ui/AcpActivityNode.ts'
import { createAcpActivityDefinition as activityInput } from '../../../src/client/ui/activity-definitions.ts'
import { AcpActivityJournalStore, activityJournalFeedback } from '../../../src/client/data/activity-journal.ts'
import { AcpActivityJournalHub } from '../../../src/client/data/activity-journal.ts'
import { acpReplayPayloadOf } from '../../../src/client/data/acp-replay-payload.ts'
import { acpReplayPayloadOf as hostReplayPayloadOf } from '../../../src/domain/session/acp-replay-payload.ts'
import type { ConversationLocation, ConversationMatchHandler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ReactElement } from 'react'
import { en, zh } from '../../../src/client/ui/locales.ts'
import type { AcpActivityView } from '../../../src/contract/remote.ts'

// Exercise the individual handlers here. The source harness drives DSH's registry and routing.
function createAcpActivityDefinition(...args: Parameters<typeof activityInput>) {
  const definition = activityInput(...args)
  const { match } = definition
  if (typeof match === 'function') throw new Error('expected event-specific ACP matchers')
  const dispatch: ConversationMatchHandler = (event) => match[event.type]?.(event) ?? null
  return { ...definition, match: dispatch }
}

const activityTranslate = (locale: 'en' | 'zh') =>
  ((key, params) => {
    let text: string = (locale === 'zh' ? zh : en)[key]
    for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
    return text
  }) as Parameters<typeof activityRowElement>[0]['t']

const payload = {
  kind: 'dsh-acp' as const,
  version: 1 as const,
  ownerDshSessionId: 'dsh-1',
  profileId: 'codex',
  profileGeneration: 1,
  agentSessionId: 'acp-1',
  bindingEpoch: 1,
  launchFingerprint: 'fp',
  committedPromptOrdinal: 3,
  committedActivitySeq: 4,
  activityAnchorMessageId: 'user-3',
}

function stepLocation(turn: number, step: number): ConversationLocation {
  const locationData = {
    get: () => undefined,
    source: () => ({ getSnapshot: () => undefined, subscribe: () => () => undefined }),
  } as never
  return {
    kind: 'step',
    turn: { turn, start: undefined, end: undefined, status: 'open', steps: [], data: locationData },
    step: { turn, step, start: undefined, end: undefined, status: 'open', data: locationData },
  } as ConversationLocation
}

function assistantEvent() {
  return {
    type: 'assistant/message',
    seq: 10,
    time: 10,
    data: { message: { source: { replayState: { response: payload } } } },
  } as never
}

const journalRow = (revisionSeq: number) => ({
  dshSessionId: 'dsh-1',
  ownerDshSessionId: 'dsh-1',
  promptAnchorMessageId: 'anchor',
  activityId: `a-${String(revisionSeq)}`,
  activitySeq: revisionSeq,
  revisionSeq,
  time: revisionSeq,
  kind: 'tool' as const,
  status: 'completed' as const,
  presentation: `A${String(revisionSeq)}`,
})

describe('MCP approval diagnostics', () => {
  const message = 'user rejected MCP tool call'
  const code = "const s = await tools.skill({name:'dsh-doc'}); inspect(s);"
  const rawInput = { server: 'dshteam_0867544f17003968', tool: 'run_code', arguments: { code } }
  const envelope = { result: null, error: { message } }
  const text = (value: string) => ({ type: 'content', content: { type: 'text', text: value } })
  function render(
    detail: object,
    status: AcpActivityView['status'] = 'failed',
    locale: 'en' | 'zh' = 'en',
    display?: AcpActivityView['display'],
  ) {
    const rawDetail = JSON.stringify({ toolName: 'run_code', rawInput, rawOutput: envelope, ...detail })
    const row = { ...journalRow(1), status, rawDetail, ...(display && { display }) }
    const t = activityTranslate(locale)
    const result = ActivityRow({
      row,
      t,
      openFile: vi.fn(),
      renderTool: (current) => JSON.stringify(nativeActivityToolBlock(current, undefined, undefined, t)),
      useDisclosure: () => ({ expanded: false, toggle() {}, setExpanded() {} }),
    }) as ReactElement<{ children: [string, ReactElement<{ children: string }> | undefined] }>
    expect(row.rawDetail).toBe(rawDetail)
    const [native, notice] = result.props.children
    return { native, hint: notice?.props.children }
  }

  it.each([
    ['declined', 'declined', '拒绝'],
    ['dismissed', 'cancelled', '取消'],
    ['interrupted', 'could not complete', '未能完成'],
    ['invalid', 'did not match', '不匹配'],
  ] as const)('shows the matching %s explanation only on the failed MCP row', (mcpApproval, english, chinese) => {
    const rawOutput = { result: null, error: { message: 'user cancelled MCP tool call' } }
    const result = render({ rawOutput }, 'failed', 'en', { mcpApproval })
    expect(result.hint).toContain(english)
    expect(JSON.parse(result.native).content[0].text).toBe(JSON.stringify(rawOutput))
    expect(render({}, 'failed', 'zh', { mcpApproval }).hint).toContain(chinese)
    expect(render({ rawOutput }, 'completed', 'en', { mcpApproval }).hint).toBeUndefined()
    expect(
      render({ rawInput: { ...rawInput, server: 'foreign' } }, 'failed', 'en', { mcpApproval }).hint,
    ).toBeUndefined()
    expect(render({ mcpApproval }, 'failed', 'en').hint).toContain('reply may not have arrived')
  })

  // codex-acp 2.14.1 returns the same failed tool update for selecting its
  // reject_once option ("cancel") and answering with outcome "cancelled".
  it.each([
    ['en', 'declined', 'interrupted', en.auditCategoryPermission],
    ['zh', '拒绝', '中断', zh.auditCategoryPermission],
  ] as const)(
    'explains both meanings of a cancelled approval in %s without changing the copied result',
    (locale, declined, interrupted, permission) => {
      const rawOutput = { result: null, error: { message: 'user cancelled MCP tool call' } }
      const { native, hint } = render({ toolName: undefined, toolKind: 'execute', rawOutput }, 'failed', locale)
      expect(JSON.parse(native)).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(rawOutput) }],
      })
      expect(hint).toContain(declined)
      expect(hint).toContain(interrupted)
      expect(hint).toContain(permission)
    },
  )

  it.each([
    {},
    { rawOutput: `error: ${message}` },
    { rawInput: { code }, rawOutput: null, content: [text(`error: ${message}`)] },
    { toolName: 'cua_run_code', rawInput: { code, description: 'Inspect the tool', timeoutMs: 2500 } },
    { toolName: 'read', rawInput: { ...rawInput, tool: 'read', arguments: { file_path: 'a.txt' } } },
  ])('explains failed approval without changing the native output (%j)', (detail) => {
    const { native, hint } = render(detail)
    expect(native).toContain(message)
    expect(native).not.toContain('MCP approval failed')
    expect(hint).toContain('reply may not have arrived')
    expect(hint).not.toContain('dshteam_')
  })

  it.each(['completed', 'running', 'cancelled'] as const)('ignores a %s activity', (status) => {
    expect(render({}, status).hint).toBeUndefined()
  })

  it.each([
    { rawInput: { ...rawInput, server: 'foreign' } },
    { rawInput: { ...rawInput, toolName: 'mcp__foreign__run_code', params: { code } } },
    { rawInput: { code, ServerName: 'foreign', ToolName: 'run_code', Arguments: { code } } },
    { rawInput: { code, command: 'print-diagnostic' }, rawOutput: `error: ${message}` },
    { toolName: 'bash', rawInput: { command: code }, rawOutput: `error: ${message}` },
    { rawOutput: { result: { content: [text(message)] }, error: null } },
    { rawOutput: { ...envelope, result: { content: [] } } },
    { rawOutput: { ...envelope, error: { message, code: 42 } } },
    {
      rawOutput: 'Error: code run failed (exception): ToolCallError: skill "dsh-doc" is unknown or no longer available',
    },
    { rawOutput: 'Error: code run failed (exception): ToolCallError: test guard denied skill' },
    { rawOutput: `error: ${message}\nmore output` },
    { content: [text('Different failure')] },
    { content: [text(message), text('more output')] },
    { hostProgramCalls: { rootCallId: 'run', calls: [] } },
  ])('does not infer approval from an unrelated or ambiguous tool result (%j)', (detail) => {
    expect(render(detail).hint).toBeUndefined()
  })
})

describe('ACP activity conversation node', () => {
  it.each([
    {
      kind: 'terminal' as const,
      suffix: 'terminal',
      rawDetail: '{"type":"terminal","terminalId":"t1"}',
      title: '终端活动',
    },
    { kind: 'resource' as const, suffix: 'resource', rawDetail: '{"type":"resource"}', title: 'Agent 资源' },
    { kind: 'other' as const, suffix: 'content', rawDetail: '{"type":"content"}', title: '工具输出' },
    {
      kind: 'diff' as const,
      suffix: 'diff',
      rawDetail: '{"type":"diff","path":"C:\\\\work\\\\示例.ts"}',
      title: '文件变更 · 示例.ts',
    },
  ])(
    'localizes adapter-owned $kind content from its identity without matching English text',
    ({ kind, suffix, rawDetail, title }) => {
      const row: AcpActivityView = {
        dshSessionId: 's',
        ownerDshSessionId: 's',
        promptAnchorMessageId: 'u',
        activityId: `u:part:call:0:${suffix}`,
        activitySeq: 1,
        revisionSeq: 1,
        time: 1,
        kind,
        status: 'completed',
        presentation: 'Persisted legacy caption',
        rawDetail,
      }
      const render = (locale: 'en' | 'zh', value = row) =>
        activityRowElement({ row: value, t: activityTranslate(locale) }) as ReactElement<{ title: string }>
      expect(render('zh').props.title).toBe(title)
      expect(render('en').props.title).not.toBe(title)
      expect(render('zh', { ...row, activityId: 'unrecognized-content' }).props.title).toBe(row.presentation)
      expect(render('zh', { ...row, kind: 'tool' }).props.title).toBe(row.presentation)
    },
  )

  it('uses deferred structured paths for file titles and preserves Agent-authored English titles', () => {
    const base: AcpActivityView = {
      dshSessionId: 's',
      ownerDshSessionId: 's',
      promptAnchorMessageId: 'u',
      activityId: 'u:part:edit:0:diff',
      activitySeq: 1,
      revisionSeq: 1,
      time: 1,
      kind: 'diff',
      status: 'completed',
      presentation: 'File change · obsolete.ts',
      detailDeferred: true,
      detailPaths: ['/work/实际.ts'],
    }
    const render = (row: AcpActivityView) =>
      activityRowElement({ row, t: activityTranslate('zh') }) as ReactElement<{ title: string }>
    expect(render(base).props.title).toBe('文件变更 · 实际.ts')
    for (const presentation of ['Agent tool activity', 'Terminal activity', 'File change · example.ts']) {
      const real = { ...base, kind: 'tool' as const, activityId: 'u:tool:real', presentation, rawDetail: '{}' }
      expect(render(real).props.title).toBe(presentation)
      expect(visibleActivityRows([real])).toEqual([real])
    }
    expect(
      render({ ...base, kind: 'tool', rawDetail: '{"titleSource":"adapter-fallback","rawOutput":"kept"}' }).props.title,
    ).toBe('Agent 工具活动')
    const truncated = {
      ...base,
      kind: 'tool' as const,
      activityId: 'u:tool:truncated',
      presentation: 'Agent tool activity',
      rawDetail: '{"titleSource":"adapter-fallback","rawOutput":"truncated',
    }
    expect(render(truncated).props.title).toBe('Agent tool activity')
    expect(visibleActivityRows([truncated])).toEqual([truncated])
  })

  it('localizes native fallback presentation without translating a declared tool name or Agent title', () => {
    const row: AcpActivityView = {
      dshSessionId: 's',
      ownerDshSessionId: 's',
      promptAnchorMessageId: 'u',
      activityId: 'u:tool:unnamed',
      activitySeq: 1,
      revisionSeq: 1,
      time: 1,
      kind: 'tool',
      status: 'completed',
      presentation: 'Agent tool activity',
    }
    const project = (detail: unknown) =>
      nativeActivityToolBlock(
        { ...row, rawDetail: JSON.stringify(detail) },
        undefined,
        undefined,
        activityTranslate('zh'),
      )
    expect(project({ titleSource: 'adapter-fallback', rawOutput: 'Done' }).name).toBe('Agent 工具活动')
    expect(project({ rawOutput: 'Done' }).name).toBe('Agent tool activity')
    expect(project({ titleSource: 'adapter-fallback', toolName: 'Terminal activity', rawOutput: 'Done' }).name).toBe(
      'Terminal activity',
    )
    const shell = project({
      titleSource: 'adapter-fallback',
      rawInput: { command: 'echo ok' },
      rawOutput: { output: 'ok', exit_code: 0 },
    })
    expect(shell).toMatchObject({
      name: 'bash',
      call: { argsRaw: expect.stringContaining('"description":"Agent 工具活动"') },
    })
  })

  it('silences the typed first-binding wait, not a message match or a lost established binding', () => {
    const pending = Object.assign(new Error('binding is not committed yet'), {
      code: 'dsh-acp/activity-binding-pending',
    })
    const state = { ready: false, stableFailure: false, retrying: false }
    expect(activityJournalFeedback({ ...state, error: pending })).toBe('quiet')
    expect(activityJournalFeedback({ ...state, error: new Error(pending.message) })).toBe('initial-read-retrying')
    expect(activityJournalFeedback({ ...state, ready: true, error: pending })).toBe('reconnecting')
  })

  it.each([
    { kind: 'plan' as const, rawDetail: JSON.stringify([{ content: 'Review changes', status: 'pending' }]) },
    { kind: 'other' as const, rawDetail: JSON.stringify({ detail: 'Agent activity detail' }) },
    { kind: 'other' as const, detailDeferred: true as const },
  ])('follows native disclosure resets for $kind cards with deferred=$detailDeferred', (detail) => {
    let expanded = false
    const toggle = vi.fn(() => {
      expanded = !expanded
    })
    const setExpanded = vi.fn((value: boolean) => {
      expanded = value
    })
    const useDisclosure = vi.fn(() => ({ expanded, toggle, setExpanded }))
    const props: Parameters<typeof ActivityRow>[0] = {
      row: {
        dshSessionId: 's',
        ownerDshSessionId: 's',
        promptAnchorMessageId: 'u',
        activityId: 'activity-1',
        activitySeq: 1,
        revisionSeq: 1,
        time: 1,
        status: 'completed',
        presentation: 'Agent activity',
        ...detail,
      },
      t: (key) => key,
      openFile: () => {},
      useDisclosure,
    }
    const render = () => ActivityRow(props) as ReactElement<{ open: boolean; onToggle: () => void }>
    expect(render().props.open).toBe(false)
    render().props.onToggle()
    expect(toggle).toHaveBeenCalledExactlyOnceWith()
    expect(render().props.open).toBe(true)
    // A native presentation change leaves the disclosure snapshot intact.
    expect(render().props.open).toBe(true)
    // The enclosing native Turn publishes a closed snapshot only after it hides.
    expanded = false
    expect(render().props.open).toBe(false)
    expect(setExpanded).not.toHaveBeenCalled()
  })

  it.each(['write', 'edit', undefined] as const)(
    'keeps deferred %s tool previews accurate without retrieving the file',
    (operation) => {
      const renderTool = vi.fn((_row: AcpActivityView) => null)
      const openFile = vi.fn()
      ActivityRow({
        row: {
          ...journalRow(1),
          kind: 'tool',
          status: 'completed',
          detailDeferred: true,
          detailPaths: ['dir/sample.ts'],
          ...(operation && { detailOperation: operation }),
        },
        t: activityTranslate('en'),
        openFile,
        renderTool,
        useDisclosure: () => ({ expanded: false, toggle() {}, setExpanded() {} }),
      })
      const preview = renderTool.mock.calls[0]![0]
      expect(JSON.parse(preview.rawDetail!)).toMatchObject({
        toolName: operation ?? 'File change · sample.ts',
        rawInput: { description: 'dir/sample.ts' },
      })
      expect(nativeActivityToolBlock(preview).args.has('file_path')).toBe(false)
      expect(openFile).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['src/file.ts', ['/old/src/file.ts'], '/old/src/file.ts'],
    ['src/file.ts', ['C:\\old\\src\\file.ts'], 'C:\\old\\src\\file.ts'],
    ['src/file.ts', ['/old/lib/file.ts'], undefined],
    ['src/file.ts', ['/a/src/file.ts', '/b/src/file.ts'], undefined],
    ['src/file.ts', ['src/file.ts'], undefined],
    ['src/../file.ts', ['/old/file.ts'], undefined],
    ['/old/src/file.ts', [], '/old/src/file.ts'],
  ] as const)(
    'preserves only the original target of a deferred root %s with locations %j',
    (path, locations, expected) => {
      const renderTool = vi.fn((_row: AcpActivityView) => null)
      ActivityRow({
        row: {
          ...journalRow(1),
          kind: 'tool',
          status: 'completed',
          detailDeferred: true,
          detailPaths: [path],
          detailOperation: 'edit',
          rawDetail: JSON.stringify({ locations: locations.map((path) => ({ path })), rawOutput: 'private output' }),
        },
        t: activityTranslate('en'),
        openFile: vi.fn(),
        renderTool,
        useDisclosure: () => ({ expanded: false, toggle() {}, setExpanded() {} }),
      })
      const preview = renderTool.mock.calls[0]![0]
      expect(preview.rawDetail).not.toContain('private output')
      const block = nativeActivityToolBlock(preview)
      expect(block.name).toBe('edit')
      if (expected === undefined) {
        expect(block.args.text('description')).toBe(path)
        expect(block.args.has('file_path')).toBe(false)
        expect(block.args.has('path')).toBe(false)
      } else {
        expect(block.args.text('file_path')).toBe(path)
        if (path !== expected) expect(block).toMatchObject({ meta: { path: expected } })
      }
    },
  )

  it('renders identified Markdown through the native Markdown disclosure and keeps its label on deferred snapshots', () => {
    const row: AcpActivityView = {
      ...journalRow(1),
      kind: 'plan',
      activityId: 'acp-plan-key',
      presentation: 'Verification',
      display: { planMarkdown: '## Full plan' },
    }
    const props: Parameters<typeof ActivityRow>[0] = {
      row,
      t: activityTranslate('en'),
      openFile: () => {},
      useDisclosure: () => ({ expanded: true, toggle: () => {}, setExpanded: () => {} }),
    }
    const render = (row: AcpActivityView) =>
      ActivityRow({ ...props, row }) as ReactElement<{
        title: string
        expandOnRowClick: boolean
        children: ReactElement<{ text: string; omitHtml: boolean }>
      }>
    const element = render(row)
    expect(element.props.title).toBe('Plan · Verification')
    expect(element.props.expandOnRowClick).toBe(true)
    expect(element.props.children.props).toMatchObject({ text: '## Full plan', omitHtml: true })
    const { display: _display, ...deferred } = row
    expect(render({ ...deferred, detailDeferred: true }).props).toMatchObject({
      title: 'Plan · Verification',
      expandOnRowClick: true,
    })
  })

  it('keeps unfinished tools in the generic activity surface without a native tool result', () => {
    expect(usesNativeActivityToolProjection({ kind: 'tool', status: 'unfinished' })).toBe(false)
    expect(usesNativeActivityToolProjection({ kind: 'tool', status: 'completed' })).toBe(true)
    expect(usesNativeActivityToolProjection({ kind: 'other', status: 'unfinished' })).toBe(false)
  })

  it('does not compare file sides from truncated legacy audit records', () => {
    const rendered = JSON.stringify(
      activityRowElement({
        row: {
          dshSessionId: 's',
          ownerDshSessionId: 's',
          promptAnchorMessageId: 'u',
          activityId: 'diff',
          activitySeq: 1,
          revisionSeq: 1,
          time: 1,
          kind: 'diff',
          status: 'completed',
          presentation: 'File change',
          rawDetail: JSON.stringify({
            type: 'diff',
            path: 'a',
            oldText: 'prefix… [truncated]',
            newText: 'prefix… [truncated]',
          }),
        },
        t: (key) => key,
        open: true,
      }),
    )
    expect(rendered).not.toContain('"diffs"')
  })
  it('only matches durable ACP replay evidence, never native assistant messages', () => {
    const definition = createAcpActivityDefinition(() => false)
    expect(definition.match(assistantEvent())).toEqual({ id: 'answer:["dsh-1","codex",1,1,"acp-1",3]', role: 'start' })
    expect(definition.match({ type: 'assistant/message', seq: 11, time: 11, data: {} } as never)).toBeNull()
  })

  it('reads the same DSH replay envelope from events and derived messages without exposing Host-only fields', () => {
    const response = { ...payload, directTextDigest: '1234567890abcdef' }
    const message = { source: { replayState: { response } } }
    for (const data of [{ message }, message]) {
      const event = { type: 'assistant/message', data }
      expect(hostReplayPayloadOf(event)).toEqual(response)
      expect(acpReplayPayloadOf(event)).toEqual(payload)
    }
  })

  it('does not attach activities from markers outside the replay envelope', () => {
    const definition = createAcpActivityDefinition(() => false)
    for (const data of [
      { replayState: payload },
      { message: { replayState: { response: payload } } },
      { message: {}, replayState: { response: payload } },
      { message: { source: { replayState: payload } } },
    ]) {
      const event = { type: 'assistant/message', data }
      expect(hostReplayPayloadOf(event)).toBeUndefined()
      expect(acpReplayPayloadOf(event)).toBeUndefined()
      expect(definition.match(event as never)).toBeNull()
    }
  })

  it.each([108, null, {}, ['wrong']])(
    'rejects an invalid activity anchor %j without falling back to a different replay',
    (activityAnchorMessageId) => {
      const event = {
        type: 'assistant/message',
        data: {
          message: {
            source: { replayState: { response: { ...payload, activityAnchorMessageId } } },
            replayState: payload,
          },
        },
      }
      expect(acpReplayPayloadOf(event)).toBeUndefined()
      expect(createAcpActivityDefinition(() => false).match(event as never)).toBeNull()
    },
  )

  it('rejects invalid event type, marker version, kind, and required field types', () => {
    expect(
      acpReplayPayloadOf({
        type: 'user/message',
        data: { message: { source: { replayState: { response: payload } } } },
      }),
    ).toBeUndefined()
    expect(
      acpReplayPayloadOf({
        type: 'assistant/message',
        data: { message: { source: { replayState: { response: { ...payload, version: 2 } } } } },
      }),
    ).toBeUndefined()
    expect(
      acpReplayPayloadOf({
        type: 'assistant/message',
        data: { message: { source: { replayState: { response: { ...payload, kind: 'other' } } } } },
      }),
    ).toBeUndefined()
    expect(
      acpReplayPayloadOf({
        type: 'assistant/message',
        data: { message: { source: { replayState: { response: { ...payload, bindingEpoch: '1' } } } } },
      }),
    ).toBeUndefined()
    expect(
      acpReplayPayloadOf({
        type: 'assistant/message',
        data: { message: { source: { replayState: { response: { ...payload, profileId: 3 } } } } },
      }),
    ).toBeUndefined()
    const { ownerDshSessionId: _owner, ...missing } = payload
    expect(
      acpReplayPayloadOf({
        type: 'assistant/message',
        data: { message: { source: { replayState: { response: missing } } } },
      }),
    ).toBeUndefined()
  })

  it('settles by stable identity even when migration shifts the old request sequence', () => {
    const definition = createAcpActivityDefinition(() => true)
    const old = assistantEvent() as unknown as {
      data: {
        message: { source: { replayState: { response: typeof payload & { activityRequestHeaderSeq?: number } } } }
      }
    }
    old.data.message.source.replayState.response = { ...payload, activityRequestHeaderSeq: 42 }
    expect(definition.match(old as never)).toEqual(definition.match(assistantEvent()))
    const location = {
      kind: 'step',
      turn: { turn: 1 },
      step: { step: 1, data: { get: (key: string) => key === 'acp-activity' } },
    }
    const state = definition.start({} as never, { event: old, location } as never, { previous: () => undefined })
    const { seq: _seq, location: _location, ...data } = state
    expect(definition.buildLocationData!({ state } as never, 'step', null)).toEqual({
      kind: 'step',
      turn: 1,
      step: 1,
      key: definition.kind,
      value: data,
    })
    expect(definition.buildViewNode!({ state } as never)).toMatchObject({ data: { settled: true } })
    const live = definition.start(
      {} as never,
      {
        event: { type: 'request/header', seq: 44, data: { header: { config: { provider: 'acp-codex' } } } },
        location,
      } as never,
      { previous: () => undefined },
    )
    // The native Step store notifies the live renderer; the assembler does not
    // rebuild unrelated nodes when another context publishes Location data.
    expect(definition.buildViewNode!({ state: live } as never)).toMatchObject({ visibility: 'visible' })
    expect(definition.buildViewNode!({ state: live } as never)?.data).not.toHaveProperty('settled')
  })

  it('starts immediately for an exact managed request route and ignores another plugin route', () => {
    const definition = createAcpActivityDefinition((provider) => provider === 'acp-codex')
    expect(
      definition.match({
        type: 'request/header',
        seq: 42,
        time: 42,
        data: { header: { config: { provider: 'acp-codex', model: 'GPT-5' } } },
      } as never),
    ).toEqual({ id: 'request:42', role: 'start' })
    expect(
      definition.match({
        type: 'request/header',
        seq: 43,
        time: 43,
        data: { header: { config: { provider: 'acp-third-party', model: 'x' } } },
      } as never),
    ).toBeNull()
  })

  it('anchors finalized ACP activity at the answer boundary so stock process folding cannot hide it', () => {
    const definition = createAcpActivityDefinition((provider) => provider === 'acp-codex')
    const location = { kind: 'session' }
    const started = definition.start(
      {} as never,
      {
        event: {
          type: 'request/header',
          seq: 42,
          time: 42,
          data: { header: { config: { provider: 'acp-codex', model: 'GPT-5' } } },
        },
        location,
      } as never,
      { previous: () => undefined } as never,
    )
    const finalized = definition.start(
      {} as never,
      {
        event: {
          type: 'assistant/message',
          seq: 93,
          time: 93,
          data: { message: { source: { replayState: { response: { ...payload, activityRequestHeaderSeq: 42 } } } } },
        },
        location,
      } as never,
      { previous: () => ({ state: started }) } as never,
    )
    const node = definition.buildViewNode!({ key: 'activity', id: 'request:42', state: finalized } as never)
    expect((node as { readonly anchorSeq: number } | null)?.anchorSeq).toBe(93)
  })

  it('keeps cancelled tool activity visible at the interrupted assistant boundary', () => {
    const definition = createAcpActivityDefinition((provider) => provider === 'acp-devin')
    const location = stepLocation(1, 1)
    const request = {
      event: {
        type: 'request/header',
        seq: 42,
        time: 42,
        data: { header: { config: { provider: 'acp-devin', model: 'deepseek-v4-flash-low' } } },
      },
      location,
    } as never
    const started = definition.start({} as never, request, { previous: () => undefined } as never)
    const interruptedEvent = {
      type: 'assistant/message',
      seq: 93,
      time: 93,
      data: {
        interrupted: true,
        message: { source: { kind: 'model', provider: 'acp-devin', model: 'deepseek-v4-flash-low' } },
      },
    }
    const interrupted = {
      event: interruptedEvent,
      location,
    } as never
    expect(definition.match(interruptedEvent as never)).toEqual({ id: 'interrupted:93', role: 'start' })
    const finalized = definition.start({} as never, interrupted, {
      previous: (kind: string) => (kind === 'acp-activity' ? { state: started } : undefined),
    } as never)
    const node = definition.buildViewNode!({
      key: 'cancelled-activity',
      id: 'interrupted:93',
      state: finalized,
    } as never)
    expect((node as { readonly anchorSeq: number } | null)?.anchorSeq).toBe(93)
    expect(
      (node as { readonly data: { readonly promptAnchorMessageId: string } } | null)?.data.promptAnchorMessageId,
    ).toBe(started.promptAnchorMessageId)
  })

  it('does not finalize interrupted activity for a native or foreign provider', () => {
    const definition = createAcpActivityDefinition((provider) => provider === 'acp-devin')
    const event = (provider: string) =>
      ({
        type: 'assistant/message',
        seq: 93,
        time: 93,
        data: { interrupted: true, message: { source: { kind: 'model', provider } } },
      }) as never
    expect(definition.match(event('deepseek'))).toBeNull()
    expect(definition.match(event('acp-third-party'))).toBeNull()
  })

  it('uses a historical route only as a settled, same-step journal lookup and never as a live card', () => {
    const definition = createAcpActivityDefinition(
      () => false,
      (id) => id === 'acp-retired',
    )
    const step = stepLocation(2, 1)
    const event = {
      type: 'assistant/message',
      seq: 20,
      data: { interrupted: true, message: { source: { kind: 'model', provider: 'acp-retired' } } },
    }
    expect(definition.match(event as never)).toEqual({ id: 'interrupted:20', role: 'start' })
    expect(
      definition.match({
        type: 'request/header',
        seq: 10,
        data: { header: { config: { provider: 'acp-retired' } } },
      } as never),
    ).toBeNull()
    for (const location of [step, stepLocation(1, 1)]) {
      const state = definition.start(
        {} as never,
        { event, location: step } as never,
        {
          previous: (kind: string) =>
            kind === 'acp-prompt-anchor' ? { state: { location, anchorMessageId: 'old-user' } } : undefined,
        } as never,
      )
      expect(definition.buildViewNode!({ state } as never)).toBeNull()
      const data = definition.buildLocationData!({ state } as never, 'step', null)
      if (location === step)
        expect(data?.value).toMatchObject({ historicalLookup: true, settled: true, promptAnchorMessageId: 'old-user' })
      else expect(data).toBeNull()
    }
  })

  it.each([
    undefined,
    { settled: true, profileId: 'devin', promptAnchorMessageId: 'old-prompt', location: stepLocation(1, 1) },
    { profileId: 'acp-devin', promptAnchorMessageId: 'old-prompt', location: stepLocation(1, 1) },
  ])('replays an interrupted answer without borrowing an earlier prompt: %j', (previous) => {
    const definition = createAcpActivityDefinition((provider) => provider === 'acp-devin')
    const location = stepLocation(2, 1)
    const match = {
      event: {
        type: 'assistant/message',
        seq: 93,
        data: { interrupted: true, message: { source: { kind: 'model', provider: 'acp-devin' } } },
      },
      location,
    }
    const state = definition.start(
      {} as never,
      match as never,
      {
        previous: (kind: string) =>
          kind === 'acp-prompt-anchor'
            ? { state: { anchorMessageId: 'cancelled-prompt', location } }
            : previous === undefined
              ? undefined
              : { state: previous },
      } as never,
    )
    expect(state).toMatchObject({
      settled: true,
      profileId: 'acp-devin',
      promptAnchorMessageId: 'cancelled-prompt',
      committedActivitySeq: 0,
      seq: 93,
    })
  })

  it('does not borrow an ACP input anchor from a prior step for interrupted activity', () => {
    const definition = createAcpActivityDefinition((provider) => provider === 'acp-devin')
    const previousLocation = stepLocation(1, 1)
    const location = stepLocation(1, 2)
    const state = definition.start(
      {} as never,
      {
        event: {
          type: 'assistant/message',
          seq: 93,
          data: { interrupted: true, message: { source: { kind: 'model', provider: 'acp-devin' } } },
        },
        location,
      } as never,
      {
        previous: (kind: string) =>
          kind === 'acp-prompt-anchor'
            ? { state: { anchorMessageId: 'old-step-prompt', location: previousLocation } }
            : undefined,
      } as never,
    )
    expect(state).toMatchObject({
      settled: true,
      profileId: 'acp-devin',
      promptAnchorMessageId: 'request:93',
      seq: 93,
    })
  })

  it('leaves projected child pages to the native message renderers', () => {
    const definition = createAcpActivityDefinition(() => false)
    expect(
      definition.match({
        type: 'subagent/descriptor',
        seq: 0,
        time: 1,
        data: { version: 3, mode: 'one-shot', provider: 'dsh-acp-adapter', label: 'Research' },
      } as never),
    ).toBeNull()
    expect(
      definition.match({
        type: 'subagent/descriptor',
        seq: 0,
        time: 1,
        data: { version: 3, mode: 'one-shot', provider: 'another-plugin', label: 'Research' },
      } as never),
    ).toBeNull()
  })

  it('keeps activity order stable while replacing a running row in place', () => {
    const store = new AcpActivityJournalStore()
    store.replace(2, [
      {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'b',
        activitySeq: 2,
        revisionSeq: 2,
        time: 2,
        kind: 'tool',
        status: 'running',
        presentation: 'B',
      },
      {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'a',
        activitySeq: 1,
        revisionSeq: 1,
        time: 1,
        kind: 'tool',
        status: 'running',
        presentation: 'A',
      },
    ])
    store.append({
      dshSessionId: 'dsh-1',
      ownerDshSessionId: 'dsh-1',
      promptAnchorMessageId: 'user-3',
      activityId: 'a',
      activitySeq: 1,
      revisionSeq: 3,
      time: 3,
      kind: 'tool',
      status: 'completed',
      presentation: 'A done',
    })
    expect(store.values('dsh-1', 'user-3').map((row) => `${row.activityId}:${row.status}`)).toEqual([
      'a:completed',
      'b:running',
    ])
  })

  it('refreshes the native subagent catalog only after the projected child is durable', () => {
    const row = {
      dshSessionId: 'dsh-1',
      ownerDshSessionId: 'dsh-1',
      promptAnchorMessageId: 'user-3',
      activityId: 'external-subagent-record',
      activitySeq: 1,
      revisionSeq: 1,
      time: 1,
      kind: 'delegated' as const,
      status: 'running' as const,
      presentation: 'Helper',
      rawDetail: JSON.stringify({ childSessionId: 'child-1', parentDshSessionId: 'dsh-1' }),
    }
    expect(completedProjectedChild(row)).toBeUndefined()
    expect(completedProjectedChild({ ...row, status: 'completed', revisionSeq: 2 })).toEqual({
      parentSessionId: 'dsh-1',
      childSessionId: 'child-1',
    })
  })

  it('updates one anchor without scanning or mutating another anchor index', () => {
    const store = new AcpActivityJournalStore()
    const row = (anchor: string, id: string, revisionSeq: number) => ({
      dshSessionId: 'dsh-1',
      ownerDshSessionId: 'dsh-1',
      promptAnchorMessageId: anchor,
      activityId: id,
      activitySeq: 1,
      revisionSeq,
      time: revisionSeq,
      kind: 'tool' as const,
      status: 'running' as const,
      presentation: id,
    })
    store.replace(2, [row('anchor-a', 'a', 1), row('anchor-b', 'b', 2)])
    const indexes = store as unknown as { readonly rowsByAnchor: Map<string, Map<string, unknown>> }
    const bIndex = indexes.rowsByAnchor.get('dsh-1\u0000anchor-b')
    store.append({ ...row('anchor-a', 'a', 3), status: 'completed' })
    expect(indexes.rowsByAnchor.get('dsh-1\u0000anchor-b')).toBe(bIndex)
    expect(store.values('dsh-1', 'anchor-b').map((item) => item.activityId)).toEqual(['b'])
  })

  it('renders a native disclosure summary, status, and read-only detail', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'tool-1',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'delegated',
        status: 'completed',
        presentation: 'Spawned helper',
        rawDetail: JSON.stringify({ secret: 'must stay in audit' }),
      },
      t: (key) => (key === 'activity.kind.delegated' ? 'Subagent details' : key),
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('Spawned helper')
    expect(rendered).toContain('activity.status.completed')
    expect(rendered).toContain('Subagent details')
    expect(rendered).toContain('must stay in audit')
    expect(rendered).toContain('"expandable":true')
  })

  it('does not offer an empty disclosure for absent tool details', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'tool-empty',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'tool',
        status: 'completed',
        presentation: 'Editing files',
        rawDetail: JSON.stringify({ rawInput: {}, rawOutput: {}, content: [] }),
      },
      t: (key) => key,
    })
    expect(JSON.stringify(element)).toContain('"expandable":false')
  })

  it('projects formatted command output through the native TerminalBlock', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'tool-terminal',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'tool',
        status: 'completed',
        presentation: 'sed -n 1,2p example.ts',
        rawDetail: JSON.stringify({
          toolKind: 'execute',
          rawInput: { command: 'sed -n 1,2p example.ts', cwd: '/workspace' },
          rawOutput: { formatted_output: 'line one\nline two', exit_code: 0, signal: 'SIGTERM' },
        }),
      },
      t: (key) => key,
      open: true,
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('"command":"sed -n 1,2p example.ts"')
    expect(rendered).toContain('"cwd":"/workspace"')
    expect(rendered).toContain('"output":"line one\\nline two"')
    expect(rendered).toContain('"exitCode":0')
    expect(rendered).toContain('"signal":"SIGTERM"')
    expect(rendered).toContain('"running":false')
    expect(rendered).not.toContain('formatted_output')
  })

  it('projects the captured Devin nested exit text as terminal status, not JSON output', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'tool-devin-terminal',
        activitySeq: 1,
        revisionSeq: 4,
        time: 4,
        kind: 'tool',
        status: 'completed',
        presentation: 'Ran printf',
        rawDetail: JSON.stringify({
          content: [{ content: { text: 'Exited with code 0', type: 'text' }, type: 'content' }],
        }),
      },
      t: (key) => key,
      open: true,
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('"command":"Ran printf"')
    expect(rendered).toContain('"exitCode":0')
    expect(rendered).toContain('"running":false')
    expect(rendered).not.toContain('Exited with code 0')
    expect(rendered).not.toContain('"type":"text"')
    expect(rendered).toContain('"noOutput":"activity.terminal.outputNotProvided"')
  })

  it.each([
    { rawOutput: '' },
    { rawOutput: { formatted_output: '' } },
    { content: [{ type: 'content', content: { type: 'text', text: '' } }] },
  ])('keeps explicitly empty terminal output distinct from missing output: %j', (output) => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'tool-explicit-empty',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'tool',
        status: 'completed',
        presentation: 'silent command',
        rawDetail: JSON.stringify({ toolKind: 'execute', rawInput: { command: 'true' }, ...output }),
      },
      t: (key) => key,
      open: true,
    })
    expect(JSON.stringify(element)).toContain('"output":""')
    expect(JSON.stringify(element)).toContain('"noOutput":"activity.terminal.noOutput"')
  })

  it('keeps other Devin nested content readable as settled terminal output', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'tool-devin-output',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'tool',
        status: 'completed',
        presentation: 'Ran printf',
        rawDetail: JSON.stringify({
          toolKind: 'execute',
          rawInput: { command: 'printf DEVIN_TOOL_OK', cwd: '/workspace' },
          content: [{ content: { text: 'DEVIN_TOOL_OK', type: 'text' }, type: 'content' }],
        }),
      },
      t: (key) => key,
      open: true,
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('"output":"DEVIN_TOOL_OK"')
    expect(rendered).toContain('"running":false')
    expect(rendered).not.toContain('"type":"text"')
  })

  it('marks an in-progress execute shape as a running native terminal', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'tool-devin-running',
        activitySeq: 1,
        revisionSeq: 1,
        time: 1,
        kind: 'tool',
        status: 'running',
        presentation: 'Ran printf',
        rawDetail: JSON.stringify({ toolKind: 'execute', rawInput: { command: 'printf DEVIN_TOOL_OK' } }),
      },
      t: (key) => key,
      open: true,
    })
    expect(JSON.stringify(element)).toContain('"running":true')
  })

  it('leaves unknown non-terminal detail on the JsonTree path', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'tool-custom',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'tool',
        status: 'completed',
        presentation: 'Custom tool',
        rawDetail: JSON.stringify({ content: [{ type: 'custom', payload: 'kept in JSON' }] }),
      },
      t: (key) => key,
      open: true,
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('kept in JSON')
    expect(rendered).toContain('activity.kind.tool')
  })

  it('projects protocol diff content through the native DiffBlock primitive', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'diff-1',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'diff',
        status: 'completed',
        presentation: 'File change · example.ts',
        rawDetail: JSON.stringify({ type: 'diff', path: '/workspace/example.ts', oldText: 'old', newText: 'new' }),
      },
      t: (key) => key,
      open: true,
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('/workspace/example.ts')
    expect(rendered).toContain('old')
    expect(rendered).toContain('new')
    expect(rendered).toContain('activity.copy')
  })

  it('preserves the input and result of an unverified write without inventing a whole-file diff', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'generic-write',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'tool',
        status: 'completed',
        presentation: 'Write fixture',
        rawDetail: JSON.stringify({
          toolKind: 'edit',
          rawInput: { path: '/workspace/generic.txt', content: 'FILE_WRITE_OK\n' },
          rawOutput: 'Wrote 16 bytes to /workspace/generic.txt',
        }),
      },
      t: (key) => key,
      open: true,
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('/workspace/generic.txt')
    expect(rendered).toContain('FILE_WRITE_OK')
    expect(rendered).toContain('Wrote 16 bytes')
    expect(rendered).not.toContain('"diffs"')
  })

  it('preserves generic numbered read output when the total file length is unknown', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'generic-read',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'tool',
        status: 'completed',
        presentation: 'Read fixture',
        rawDetail: JSON.stringify({
          toolKind: 'read',
          rawInput: { path: '/workspace/fixture.ts' },
          rawOutput: '41\tconst marker = true\n42\texport { marker }',
        }),
      },
      t: (key) => key,
      open: true,
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('/workspace/fixture.ts')
    expect(rendered).toContain('41\\tconst marker = true')
    expect(rendered).toContain('const marker = true')
    expect(rendered).toContain('rawOutput')
    expect(rendered).not.toContain('totalLines')
  })

  it('preserves the original numbered read window and provider status without claiming a total', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'generic-read-status',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'tool',
        status: 'completed',
        presentation: 'Read fixture',
        rawDetail: JSON.stringify({
          toolKind: 'read',
          rawInput: { path: '/workspace/fixture.txt' },
          rawOutput: '7\tvisible\n8\tcontent\n<system>status metadata</system>\n',
        }),
      },
      t: (key) => key,
      open: true,
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('7\\tvisible')
    expect(rendered).toContain('visible')
    expect(rendered).toContain('status metadata')
    expect(rendered).not.toContain('totalLines')
  })

  it('does not misclassify generic Grep or malformed line windows as file reads', () => {
    const row = (rawInput: Record<string, unknown>, rawOutput: string) =>
      activityRowElement({
        row: {
          dshSessionId: 'dsh-1',
          ownerDshSessionId: 'dsh-1',
          promptAnchorMessageId: 'user-3',
          activityId: 'generic-read-shape',
          activitySeq: 1,
          revisionSeq: 2,
          time: 2,
          kind: 'tool',
          status: 'completed',
          presentation: 'Read-shaped tool',
          rawDetail: JSON.stringify({ toolKind: 'read', rawInput, rawOutput }),
        },
        t: (key) => key,
        open: true,
      })
    expect(JSON.stringify(row({ path: '/workspace', pattern: 'needle' }, '1\tmatch'))).toContain('pattern')
    expect(JSON.stringify(row({ path: '/workspace/file' }, '1\tone\n3\tthree'))).toContain('rawOutput')
  })

  it('never presents an empty generic write or local replacement input as an applied diff', () => {
    const render = (rawInput: Record<string, unknown>) =>
      JSON.stringify(
        activityRowElement({
          row: {
            dshSessionId: 'dsh-1',
            ownerDshSessionId: 'dsh-1',
            promptAnchorMessageId: 'user-3',
            activityId: 'generic-edit-shape',
            activitySeq: 1,
            revisionSeq: 2,
            time: 2,
            kind: 'tool',
            status: 'completed',
            presentation: 'Edit fixture',
            rawDetail: JSON.stringify({ toolKind: 'edit', rawInput }),
          },
          t: (key) => key,
          open: true,
        }),
      )
    const empty = render({ path: '/workspace/empty.txt', content: '' })
    expect(empty).toContain('/workspace/empty.txt')
    expect(empty).toContain('"content":""')
    expect(empty).not.toContain('"diffs"')
    expect(render({ path: '/workspace/file.txt', old_string: 'old', new_string: 'new' })).toContain('old_string')
  })

  it('keeps an unrecognized read payload on the lossless JsonTree path', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'dsh-1',
        ownerDshSessionId: 'dsh-1',
        promptAnchorMessageId: 'user-3',
        activityId: 'custom-read',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'tool',
        status: 'completed',
        presentation: 'Read custom resource',
        rawDetail: JSON.stringify({
          toolKind: 'read',
          rawInput: { uri: 'custom://item' },
          rawOutput: { value: 'kept' },
        }),
      },
      t: (key) => key,
      open: true,
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('custom://item')
    expect(rendered).toContain('kept')
  })

  it('renders external task and summary as read-only Agent-provided text', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'child',
        ownerDshSessionId: 'child',
        promptAnchorMessageId: 'external-subagent-record',
        activityId: 'external-subagent-record',
        activitySeq: 1,
        revisionSeq: 2,
        time: 2,
        kind: 'delegated',
        status: 'completed',
        presentation: 'Research',
        rawDetail: JSON.stringify({
          kind: 'dsh-acp-external-subagent',
          task: { text: 'Find evidence' },
          result: { text: 'Found it', completeness: 'summary' },
        }),
      },
      t: (key) => key,
    })
    const rendered = JSON.stringify(element)
    expect(rendered).toContain('Find evidence')
    expect(rendered).toContain('Found it')
    expect(rendered).toContain('subagent.summary')
  })

  it('offers a direct read-only record entry only when the parent activity proves a projected child', () => {
    const element = activityRowElement({
      row: {
        dshSessionId: 'parent',
        ownerDshSessionId: 'parent',
        promptAnchorMessageId: 'user-1',
        activityId: 'delegated-record:child-1',
        activitySeq: 1,
        revisionSeq: 1,
        time: 1,
        kind: 'delegated',
        status: 'completed',
        presentation: 'Research',
        rawDetail: JSON.stringify({ projectedChildSessionId: 'child-1' }),
      },
      t: (key) => key,
      onOpenProjectedChild: () => undefined,
    })
    expect(JSON.stringify(element)).toContain('subagent.openRecord')
  })

  it('keeps the source delegation tool and hides its duplicate projection metadata', () => {
    const base = {
      dshSessionId: 'parent',
      ownerDshSessionId: 'parent',
      promptAnchorMessageId: 'user-1',
      revisionSeq: 1,
      time: 1,
      status: 'completed' as const,
    }
    const rows = visibleActivityRows([
      { ...base, activityId: 'tool:call-1', activitySeq: 1, kind: 'tool', presentation: 'Compute 2+2' },
      { ...base, activityId: 'tool:call-1:0:content', activitySeq: 2, kind: 'other', presentation: 'Tool output' },
      {
        ...base,
        activityId: 'delegated-record:child-1',
        activitySeq: 3,
        kind: 'delegated',
        presentation: 'Compute 2+2',
        rawDetail: JSON.stringify({ projectedChildSessionId: 'child-1', sourceToolCallId: 'call-1' }),
      },
    ])
    expect(rows.map((row) => row.activityId)).toEqual(['tool:call-1'])
    expect(rows[0]?.projectedChild).toEqual({ parentSessionId: 'parent', childSessionId: 'child-1' })
  })

  it('collapses the prompt-anchored tool ids written by the production sidecar', () => {
    const base = {
      dshSessionId: 'parent',
      ownerDshSessionId: 'parent',
      promptAnchorMessageId: 'user-1',
      revisionSeq: 1,
      time: 1,
      status: 'completed' as const,
    }
    const rows = visibleActivityRows([
      { ...base, activityId: 'user-1:tool:call-1', activitySeq: 1, kind: 'tool', presentation: 'Compute 2+2' },
      {
        ...base,
        activityId: 'user-1:tool:call-1:0:content',
        activitySeq: 2,
        kind: 'other',
        presentation: 'Tool output',
      },
      {
        ...base,
        activityId: 'user-1:delegated-record:child-1',
        activitySeq: 3,
        kind: 'delegated',
        presentation: 'Compute 2+2',
        rawDetail: JSON.stringify({ projectedChildSessionId: 'child-1', sourceToolCallId: 'call-1' }),
      },
    ])
    expect(rows.map((row) => row.activityId)).toEqual(['user-1:tool:call-1'])
    expect(rows[0]?.projectedChild).toEqual({ parentSessionId: 'parent', childSessionId: 'child-1' })
  })

  it.each(['running', 'failed'] as const)('does not link a %s child projection before durable completion', (status) => {
    const base = {
      dshSessionId: 'parent',
      ownerDshSessionId: 'parent',
      promptAnchorMessageId: 'user-1',
      revisionSeq: 1,
      time: 1,
      status: 'completed' as const,
    }
    const rows = visibleActivityRows([
      { ...base, activityId: 'user-1:tool:call-1', activitySeq: 1, kind: 'tool', presentation: 'Research' },
      {
        ...base,
        activityId: 'user-1:delegated-record:child-1',
        activitySeq: 2,
        kind: 'delegated',
        presentation: 'Research',
        status,
        rawDetail: JSON.stringify({ projectedChildSessionId: 'child-1', sourceToolCallId: 'call-1' }),
      },
    ])
    expect(rows.map((row) => row.activityId)).toEqual(['user-1:tool:call-1'])
    expect(rows[0]?.projectedChild).toBeUndefined()
  })

  it('keeps one delegation row while suppressing real normalized content and failed projection metadata', () => {
    const base = {
      dshSessionId: 'parent',
      ownerDshSessionId: 'parent',
      promptAnchorMessageId: 'user-1',
      revisionSeq: 1,
      time: 1,
      status: 'completed' as const,
    }
    const rows = visibleActivityRows([
      {
        ...base,
        activityId: 'user-1:tool:delegate-1',
        activitySeq: 5,
        kind: 'tool',
        presentation: 'Ran explore subagent',
      },
      { ...base, activityId: 'user-1:tool:edit-1', activitySeq: 6, kind: 'tool', presentation: 'Edited fixture' },
      {
        ...base,
        activityId: 'user-1:tool:child-root',
        activitySeq: 8,
        kind: 'tool',
        presentation: 'Agent tool activity',
        rawDetail: '{"titleSource":"adapter-fallback"}',
      },
      {
        ...base,
        activityId: 'user-1:tool:child-root:0:content',
        activitySeq: 9,
        kind: 'other',
        presentation: 'Tool output',
      },
      {
        ...base,
        activityId: 'user-1:delegated-record:child-1',
        activitySeq: 10,
        kind: 'delegated',
        presentation: 'Research',
        status: 'failed' as const,
        rawDetail: JSON.stringify({ projection: 'unavailable', sourceToolCallId: 'child-root' }),
      },
    ])
    expect(rows.map((row) => row.activityId)).toEqual(['user-1:tool:delegate-1', 'user-1:tool:edit-1'])
  })

  it('keeps one top-level row for an ordinary tool and absorbs all content children', () => {
    const base = {
      dshSessionId: 'parent',
      ownerDshSessionId: 'parent',
      promptAnchorMessageId: 'user-1',
      revisionSeq: 1,
      time: 1,
      status: 'completed' as const,
    }
    const rows = visibleActivityRows([
      { ...base, activityId: 'tool:call-1', activitySeq: 1, kind: 'tool', presentation: 'Ran printf' },
      { ...base, activityId: 'tool:call-1:0:content', activitySeq: 2, kind: 'other', presentation: 'Tool output' },
      {
        ...base,
        activityId: 'tool:call-1:1:terminal',
        activitySeq: 3,
        kind: 'terminal',
        presentation: 'Terminal activity',
      },
    ])
    expect(rows.map((row) => row.activityId)).toEqual(['tool:call-1'])
  })

  it('hides an id-only Agent placeholder before delegation metadata arrives', () => {
    const base = {
      dshSessionId: 'parent',
      ownerDshSessionId: 'parent',
      promptAnchorMessageId: 'user-1',
      activitySeq: 1,
      revisionSeq: 1,
      time: 1,
      status: 'running' as const,
    }
    const rows = visibleActivityRows([
      {
        ...base,
        activityId: 'user-1:tool:opaque-child',
        kind: 'tool',
        presentation: 'Agent tool activity',
        rawDetail: '{"titleSource":"adapter-fallback"}',
      },
      {
        ...base,
        activityId: 'user-1:tool:real-call',
        activitySeq: 2,
        kind: 'tool',
        presentation: 'Read file',
        rawDetail: '{"toolKind":"read","rawInput":{"file_path":"/w/a.ts"}}',
      },
    ])
    expect(rows.map((row) => row.activityId)).toEqual(['user-1:tool:real-call'])
  })

  it('also hides legacy projection rows without replacing their source tool', () => {
    const base = {
      dshSessionId: 'parent',
      ownerDshSessionId: 'parent',
      promptAnchorMessageId: 'user-1',
      revisionSeq: 1,
      time: 1,
      status: 'completed' as const,
    }
    const rows = visibleActivityRows([
      { ...base, activityId: 'tool:call-1', activitySeq: 1, kind: 'tool', presentation: 'Research' },
      { ...base, activityId: 'tool:call-1:0:content', activitySeq: 2, kind: 'other', presentation: 'Tool output' },
      {
        ...base,
        activityId: 'delegated-record:child-1',
        activitySeq: 3,
        kind: 'delegated',
        presentation: 'Research',
        rawDetail: JSON.stringify({ projectedChildSessionId: 'child-1' }),
      },
    ])
    expect(rows.map((row) => row.activityId)).toEqual(['tool:call-1'])
  })

  it('shares one live stream while lazily loading only visible turns and retaining newer live results', async () => {
    let finishPage!: () => void
    const pageGate = new Promise<void>((resolve) => {
      finishPage = resolve
    })
    let advanceHidden!: () => void
    const hiddenUpdates = new Promise<void>((resolve) => {
      advanceHidden = resolve
    })
    let head = 10
    let streams = 0
    let disposals = 0
    const requests: string[] = []
    const remote = {
      activityFollow: async function* (_sessionId: string, request: { liveOnly?: boolean }, signal: AbortSignal) {
        expect(request.liveOnly).toBe(true)
        streams++
        yield { type: 'opened' as const, cursor: 10, head: 10, activities: [] }
        yield {
          type: 'entry' as const,
          activity: {
            ...journalRow(11),
            activityId: 'same',
            activitySeq: 1,
            promptAnchorMessageId: 'one',
            status: 'completed' as const,
          },
        }
        await hiddenUpdates
        head = 13
        yield {
          type: 'entry' as const,
          activity: {
            ...journalRow(12),
            activitySeq: 1,
            activityId: 'same',
            promptAnchorMessageId: 'one',
            status: 'failed' as const,
          },
        }
        yield {
          type: 'entry' as const,
          activity: {
            ...journalRow(13),
            activitySeq: 2,
            activityId: 'other',
            promptAnchorMessageId: 'two',
            status: 'completed' as const,
          },
        }
        if (signal.aborted) return
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityCurrentPage: async (
        _session: string,
        request: { promptAnchorMessageId: string; snapshotHead?: number },
      ) => {
        requests.push(request.promptAnchorMessageId)
        const watermark = request.snapshotHead ?? head
        await pageGate
        return {
          ok: true as const,
          value: {
            sessionId: 'dsh-1',
            head: watermark,
            nextActivitySeq: null,
            activities: [
              {
                ...journalRow(watermark === 13 ? 12 : 5),
                activityId: request.promptAnchorMessageId === 'one' ? 'same' : 'other',
                activitySeq: request.promptAnchorMessageId === 'one' ? 1 : 2,
                promptAnchorMessageId: request.promptAnchorMessageId,
                status: watermark === 13 ? ('failed' as const) : ('running' as const),
              },
            ],
          },
        }
      },
    }
    const hub = new AcpActivityJournalHub(
      remote as never,
      activityStreamFactory({
        dispose: () => {
          disposals++
        },
      }) as never,
    )
    const first = hub.acquire('dsh-1', 'dsh-1', 'one', () => undefined)
    const second = hub.acquire('dsh-1', 'dsh-1', 'two', () => undefined)
    try {
      await vi.waitFor(() => expect(requests).toEqual(['one', 'two']))
      expect(first.ready()).toBe(false)
      finishPage()
      await vi.waitFor(() => expect(first.ready() && second.ready()).toBe(true))
      expect(streams).toBe(1)
      expect(first.snapshot()).toMatchObject([{ revisionSeq: 11, status: 'completed' }])
      expect(second.snapshot()).toMatchObject([{ promptAnchorMessageId: 'two' }])
      first.release()
      expect(first.snapshot()).toEqual([])
      expect(disposals).toBe(0)
      advanceHidden()
      await vi.waitFor(() => expect(second.snapshot()).toMatchObject([{ revisionSeq: 13 }]))
      const remounted = hub.acquire('dsh-1', 'dsh-1', 'one', () => undefined)
      try {
        await vi.waitFor(() => expect(remounted.ready()).toBe(true))
        expect(remounted.snapshot()).toMatchObject([{ activityId: 'same', revisionSeq: 12, status: 'failed' }])
        expect(streams).toBe(1)
      } finally {
        remounted.release()
      }
    } finally {
      advanceHidden()
      finishPage()
      first.release()
      second.release()
    }
    await vi.waitFor(() => expect(disposals).toBe(1))
  })

  it('batches mounted turns by owner, keeps a shared read alive across a release, and continues only a deep turn', async () => {
    const gate = Promise.withResolvers<void>()
    const signals: AbortSignal[] = []
    const groups: Array<[string, readonly string[]]> = []
    const continuations = vi.fn(
      async (
        _session: string,
        request: { ownerDshSessionId: string; promptAnchorMessageId: string; snapshotHead: number },
      ) => ({
        ok: true,
        value: { sessionId: 'dsh-1', head: request.snapshotHead, activities: [], nextActivitySeq: null },
      }),
    )
    const remote = {
      activityFollow: async function* (_session: string, _request: unknown, signal: AbortSignal) {
        yield { type: 'opened', cursor: 20, head: 20, activities: [] }
        if (!signal.aborted)
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityCurrentWindows: async (
        _session: string,
        request: { ownerDshSessionId: string; promptAnchorMessageIds: readonly string[] },
        signal: AbortSignal,
      ) => {
        groups.push([request.ownerDshSessionId, request.promptAnchorMessageIds])
        signals.push(signal)
        await gate.promise
        return {
          ok: true,
          value: {
            sessionId: 'dsh-1',
            head: 20,
            windows: request.promptAnchorMessageIds.map((anchor) => ({
              promptAnchorMessageId: anchor,
              activities: [
                {
                  ...journalRow(1),
                  ownerDshSessionId: request.ownerDshSessionId,
                  promptAnchorMessageId: anchor,
                  activityId: request.ownerDshSessionId + anchor,
                },
              ],
              nextActivitySeq: anchor === 'deep' ? 1 : null,
            })),
          },
        }
      },
      activityCurrentPage: continuations,
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const acquire = (owner: string, anchor: string) => hub.acquire('dsh-1', owner, anchor, () => {})
    const anchors = ['deep', ...Array.from({ length: 24 }, (_, i) => `turn-${i}`)]
    const nodes = anchors.map((anchor) => acquire('parent', anchor))
    const members = [acquire('child', 'one'), acquire('child', 'two')]
    try {
      await vi.waitFor(() =>
        expect(groups).toEqual([
          ['parent', anchors.slice(0, 16)],
          ['parent', anchors.slice(16)],
          ['child', ['one', 'two']],
        ]),
      )
      nodes[1]!.release()
      members.forEach((member) => member.release())
      expect(signals.map((s) => s.aborted)).toEqual([false, false, true])
      gate.resolve()
      await vi.waitFor(() => expect(nodes[0]!.ready()).toBe(true))
      expect(continuations).toHaveBeenCalledExactlyOnceWith(
        'dsh-1',
        expect.objectContaining({
          ownerDshSessionId: 'parent',
          promptAnchorMessageId: 'deep',
          afterActivitySeq: 1,
          afterActivityId: 'parentdeep',
          snapshotHead: 20,
        }),
        expect.any(AbortSignal),
      )
      expect(nodes[1]!.snapshot()).toEqual([])
      expect(nodes[2]!.snapshot()).toMatchObject([{ ownerDshSessionId: 'parent', promptAnchorMessageId: 'turn-1' }])
    } finally {
      gate.resolve()
      for (const view of [...nodes, ...members]) view.release()
    }
  })

  it('reopens the full legacy stream when a mounted client method has no HTTP endpoint on the Host', async () => {
    const requests: Array<{ liveOnly?: boolean }> = []
    const missing = (method: string) => ({
      ok: false,
      error: {
        code: 'gateway/internal',
        message: `client api: dshAcp/${method} failed: transport failure for /api/dshAcp/${method}: HTTP 404`,
      },
    })
    const remote = {
      activityFollow: async function* (_session: string, request: { liveOnly?: boolean }, signal: AbortSignal) {
        requests.push(request)
        yield { type: 'opened', cursor: 1, head: 1, activities: [journalRow(1)] }
        if (!signal.aborted)
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityCurrentPage: vi.fn(async () => missing('activityCurrentPage')),
      activityCurrentWindows: vi.fn(async () => missing('activityCurrentWindows')),
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const row = journalRow(1)
    const first = hub.acquire('dsh-1', row.ownerDshSessionId, row.promptAnchorMessageId, () => {})
    const second = hub.acquire('dsh-1', row.ownerDshSessionId, 'older', () => {})
    try {
      await vi.waitFor(() => expect(requests).toEqual([{ limit: 200, liveOnly: true }, { limit: 200 }]))
      await vi.waitFor(() => expect(first.ready() && second.ready()).toBe(true))
      expect(first.snapshot()).toEqual([row])
      expect(remote.activityCurrentWindows).toHaveBeenCalledTimes(1)
      expect(remote.activityCurrentPage).toHaveBeenCalledTimes(2)
    } finally {
      first.release()
      second.release()
    }
  })

  it('uses the Gateway reconnecting stream and disposes it when the last node releases', async () => {
    let starts = 0
    let accepted = 0
    let disposed = 0
    let requestLimit: number | undefined
    let releaseStream: (() => void) | undefined
    const remote = {
      activityFollow: async function* (_sessionId: string, request: { readonly limit?: number }, signal: AbortSignal) {
        requestLimit = request.limit
        starts += 1
        yield { type: 'opened' as const, cursor: 0, head: 0, activities: [] }
        await new Promise<void>((resolve) => {
          releaseStream = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }
    const factory = activityStreamFactory({
      accept: () => {
        accepted += 1
      },
      dispose: () => {
        disposed += 1
        releaseStream?.()
      },
    })
    const hub = new AcpActivityJournalHub(remote as never, factory as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'user-1', () => undefined)
    expect(handle.ready()).toBe(false)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(handle.ready()).toBe(true)
    expect(starts).toBe(1)
    expect(requestLimit).toBe(200)
    expect(accepted).toBe(1)
    handle.release()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(disposed).toBe(1)
  })

  it('exposes a stable authorization failure instead of reporting an empty successful window', async () => {
    const failure = Object.assign(new Error('not authorized'), { code: 'dsh-acp/user-rejected' })
    let notifications = 0
    const remote = {
      activityFollow: async function* () {
        throw failure
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'user-1', () => {
      notifications += 1
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(handle.error()).toBe(failure)
      expect(handle.ready()).toBe(false)
      expect(handle.loading()).toBe(false)
      expect(handle.canRetry()).toBe(true)
      expect(handle.feedback()).toBe('unavailable')
      expect(notifications).toBeGreaterThan(0)
    } finally {
      handle.release()
    }
  })

  it('retries an initial binding race and clears the error when the journal opens', async () => {
    let starts = 0
    let releaseStream: (() => void) | undefined
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        starts += 1
        if (starts === 1)
          throw Object.assign(new Error('binding is not committed yet'), { code: 'dsh-acp/activity-binding-pending' })
        yield { type: 'opened' as const, cursor: 0, head: 0, activities: [] }
        await new Promise<void>((resolve) => {
          releaseStream = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'user-1', () => undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(handle.loading()).toBe(true)
    expect((handle.error() as { code?: string } | undefined)?.code).toBe('dsh-acp/activity-binding-pending')
    expect(handle.feedback()).toBe('quiet')
    for (let attempt = 0; attempt < 50 && starts < 2; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(starts).toBe(2)
    expect(handle.error()).toBeUndefined()
    expect(handle.ready()).toBe(true)
    expect(handle.feedback()).toBe('quiet')
    handle.release()
    releaseStream?.()
  })

  it('shows a first-read network failure while automatically retrying and clears it on open', async () => {
    vi.useFakeTimers()
    let starts = 0
    const failure = Object.assign(new Error('activity transport unavailable'), { code: 'gateway/internal' })
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        if (++starts === 1) throw failure
        yield { type: 'opened' as const, cursor: 0, head: 0, activities: [] }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'user-1', () => undefined)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(handle.loading()).toBe(true)
      expect(handle.ready()).toBe(false)
      expect(handle.error()).toBe(failure)
      expect(handle.feedback()).toBe('initial-read-retrying')
      await vi.advanceTimersByTimeAsync(100)
      expect(starts).toBe(2)
      expect(handle.ready()).toBe(true)
      expect(handle.feedback()).toBe('quiet')
    } finally {
      handle.release()
      vi.useRealTimers()
    }
  })

  it('retries a temporary ownership failure quietly, then offers a bounded manual retry', async () => {
    vi.useFakeTimers()
    let reads = 0
    let available = false
    const remote = {
      async *activityFollow(_sessionId: string, _request: unknown, signal: AbortSignal) {
        reads++
        if (!available)
          throw Object.assign(new Error('storage unavailable'), { code: 'dsh-acp/activity-owner-unavailable' })
        yield { type: 'opened' as const, cursor: 1, head: 1, activities: [journalRow(1)] }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'anchor', () => undefined)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(handle.feedback()).toBe('quiet')
      await vi.advanceTimersByTimeAsync(30_000)
      expect(reads).toBe(4)
      expect(handle.snapshot()).toEqual([])
      expect(handle.canRetry()).toBe(true)
      expect(handle.feedback()).toBe('unavailable')
      available = true
      handle.retry()
      await vi.advanceTimersByTimeAsync(0)
      expect(handle.feedback()).toBe('quiet')
      expect(handle.snapshot().map((row) => row.activityId)).toEqual(['a-1'])
    } finally {
      handle.release()
      vi.useRealTimers()
    }
  })

  it('shows a new read failure after manually retrying a stable first-open failure', async () => {
    vi.useFakeTimers()
    let starts = 0
    const failure = Object.assign(new Error('not authorized'), { code: 'dsh-acp/user-rejected' })
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        starts++
        if (starts === 1) throw failure
        if (starts === 2) throw new Error('activity transport unavailable')
        yield { type: 'opened' as const, cursor: 0, head: 0, activities: [] }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'user-1', () => undefined)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(handle.feedback()).toBe('unavailable')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(starts).toBe(1)
      handle.retry()
      expect(handle.retrying()).toBe(true)
      expect(handle.feedback()).toBe('quiet')
      await vi.advanceTimersByTimeAsync(0)
      expect(handle.loading()).toBe(true)
      expect(handle.feedback()).toBe('initial-read-retrying')
      await vi.advanceTimersByTimeAsync(100)
      expect(starts).toBe(3)
      expect(handle.feedback()).toBe('quiet')
      expect(handle.ready()).toBe(true)
    } finally {
      handle.release()
      vi.useRealTimers()
    }
  })

  it('keeps waiting for a slow Agent binding beyond thirty seconds while subscribed', async () => {
    vi.useFakeTimers()
    let starts = 0
    let releaseStream: (() => void) | undefined
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        starts += 1
        if (starts < 12)
          throw Object.assign(new Error('binding is not committed yet'), { code: 'dsh-acp/activity-binding-pending' })
        yield { type: 'opened' as const, cursor: 0, head: 0, activities: [] }
        await new Promise<void>((resolve) => {
          releaseStream = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'user-1', () => undefined)
    try {
      await vi.advanceTimersByTimeAsync(30_000)
      expect(handle.ready()).toBe(false)
      expect(handle.feedback()).toBe('quiet')
      await vi.advanceTimersByTimeAsync(15_000)
      expect(starts).toBe(12)
      expect(handle.ready()).toBe(true)
      expect(handle.canRetry()).toBe(false)
      expect(handle.feedback()).toBe('quiet')
    } finally {
      handle.release()
      releaseStream?.()
      vi.useRealTimers()
    }
  })

  it('reopens a terminal temporary read failure and replaces rows without duplicates', async () => {
    let starts = 0
    let disposed = 0
    const temporaryFailure = Object.assign(new Error('temporary activity page read failure'), {
      code: 'gateway/internal',
    })
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        starts += 1
        if (starts === 1) {
          yield { type: 'opened' as const, cursor: 1, head: 1, activities: [journalRow(1)] }
          yield { type: 'entry' as const, activity: journalRow(3) }
        } else
          yield {
            type: 'opened' as const,
            cursor: 3,
            head: 3,
            activities: [journalRow(1), journalRow(2), journalRow(3)],
          }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityPage: async () => ({ ok: false as const, error: temporaryFailure }),
    }
    const factory = activityStreamFactory({ dispose: () => (disposed += 1) })
    const hub = new AcpActivityJournalHub(remote as never, factory as never)
    const feedback: string[] = []
    let handle!: ReturnType<AcpActivityJournalHub['acquire']>
    handle = hub.acquire('dsh-1', 'dsh-1', 'anchor', () => feedback.push(handle.feedback()))
    try {
      for (let attempt = 0; attempt < 100 && starts < 2; attempt += 1)
        await new Promise((resolve) => setTimeout(resolve, 10))
      expect(starts).toBe(2)
      expect(disposed).toBe(1)
      expect(handle.ready()).toBe(true)
      expect(handle.error()).toBeUndefined()
      expect(feedback).toContain('reconnecting')
      expect(feedback).not.toContain('initial-read-retrying')
      expect(handle.feedback()).toBe('quiet')
      expect(handle.snapshot().map((activity) => activity.activityId)).toEqual(['a-1', 'a-2', 'a-3'])
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(starts).toBe(2)
    } finally {
      handle.release()
    }
  })

  it('increases backoff across opened journals that fail their first repair read', async () => {
    vi.useFakeTimers()
    let starts = 0
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        starts += 1
        yield { type: 'opened' as const, cursor: 1, head: 1, activities: [journalRow(1)] }
        yield { type: 'entry' as const, activity: journalRow(3) }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityPage: async () => ({
        ok: false as const,
        error: Object.assign(new Error('temporary Host page failure'), { code: 'gateway/internal' }),
      }),
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'anchor', () => undefined)
    const flush = async (): Promise<void> => {
      for (let turn = 0; turn < 12; turn += 1) await Promise.resolve()
      await vi.advanceTimersByTimeAsync(0)
    }
    try {
      await flush()
      expect(starts).toBe(1)
      await vi.advanceTimersByTimeAsync(99)
      expect(starts).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      await flush()
      expect(starts).toBe(2)
      await vi.advanceTimersByTimeAsync(199)
      expect(starts).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      await flush()
      expect(starts).toBe(3)
    } finally {
      handle.release()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(starts).toBe(3)
      vi.useRealTimers()
    }
  })

  it('cancels the initial retry wait when the last subscriber releases', async () => {
    let starts = 0
    const remote = {
      activityFollow: async function* () {
        starts += 1
        throw Object.assign(new Error('binding is not committed yet'), { code: 'dsh-acp/activity-binding-pending' })
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'user-1', () => undefined)
    try {
      for (let attempt = 0; attempt < 20 && handle.error() === undefined; attempt += 1)
        await new Promise((resolve) => setTimeout(resolve, 5))
      expect(starts).toBe(1)
    } finally {
      handle.release()
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(starts).toBe(1)
  })

  it('does not automatically retry an authorization failure', async () => {
    let starts = 0
    const failure = Object.assign(new Error('not authorized'), { code: 'dsh-acp/user-rejected' })
    const remote = {
      activityFollow: async function* () {
        starts += 1
        throw failure
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'user-1', () => undefined)
    try {
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(starts).toBe(1)
      expect(handle.error()).toBe(failure)
      expect(handle.loading()).toBe(false)
      expect(handle.canRetry()).toBe(true)
    } finally {
      handle.release()
    }
  })

  it('repairs a 2→4 gap through every page before delivering revision 4', async () => {
    const pages: number[] = []
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        yield { type: 'opened' as const, cursor: 2, head: 4, activities: [journalRow(1), journalRow(2)] }
        yield { type: 'entry' as const, activity: journalRow(4) }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityPage: async (
        _sessionId: string,
        request: { readonly afterRevision: number; readonly snapshotHead: number },
      ) => {
        pages.push(request.afterRevision)
        expect(request.snapshotHead).toBe(4)
        return {
          ok: true as const,
          value: {
            sessionId: 'dsh-1',
            head: 4,
            activities: [journalRow(request.afterRevision + 1)],
            nextCursor: request.afterRevision === 2 ? 3 : null,
            hasMore: request.afterRevision === 2,
          },
        }
      },
    }
    const factory = activityStreamFactory()
    const hub = new AcpActivityJournalHub(remote as never, factory as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'anchor', () => undefined)
    for (let attempt = 0; attempt < 50 && handle.snapshot().length < 4; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(pages).toEqual([2, 3])
    expect(handle.snapshot().map((activity) => activity.revisionSeq)).toEqual([1, 2, 3, 4])
    handle.release()
  })

  it('keeps the mounted snapshot when a repair page violates the durable revision contract', async () => {
    let starts = 0
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        starts += 1
        yield { type: 'opened' as const, cursor: 2, head: 4, activities: [journalRow(1), journalRow(2)] }
        yield { type: 'entry' as const, activity: journalRow(4) }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityPage: async () => ({
        ok: true as const,
        value: {
          sessionId: 'dsh-1',
          cursor: 2,
          head: 4,
          activities: [journalRow(4)],
          nextCursor: null,
          hasMore: false,
        },
      }),
    }
    const factory = activityStreamFactory()
    const hub = new AcpActivityJournalHub(remote as never, factory as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'anchor', () => undefined)
    for (let attempt = 0; attempt < 100 && !handle.canRetry(); attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(starts).toBe(1)
    expect(handle.error()).toBeInstanceOf(Error)
    expect(handle.canRetry()).toBe(true)
    expect(handle.ready()).toBe(true)
    expect(handle.loading()).toBe(false)
    expect(handle.snapshot().map((activity) => activity.revisionSeq)).toEqual([1, 2])
    handle.release()
  })

  it('notifies only the listener for the entry anchor', async () => {
    const entry = {
      dshSessionId: 'dsh-1',
      ownerDshSessionId: 'dsh-1',
      promptAnchorMessageId: 'anchor-a',
      activityId: 'a',
      activitySeq: 1,
      revisionSeq: 1,
      time: 1,
      kind: 'tool' as const,
      status: 'completed' as const,
      presentation: 'A',
    }
    let releaseEntry: (() => void) | undefined
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        yield { type: 'opened' as const, cursor: 0, head: 0, activities: [] }
        await new Promise<void>((resolve) => {
          releaseEntry = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        if (signal.aborted) return
        yield { type: 'entry' as const, activity: entry }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    }
    const factory = activityStreamFactory()
    const hub = new AcpActivityJournalHub(remote as never, factory as never)
    let a = 0
    let b = 0
    const first = hub.acquire('dsh-1', 'dsh-1', 'anchor-a', () => {
      a += 1
    })
    const second = hub.acquire('dsh-1', 'dsh-1', 'anchor-b', () => {
      b += 1
    })
    for (let attempt = 0; attempt < 20 && releaseEntry === undefined; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 5))
    const beforeA = a
    const beforeB = b
    releaseEntry?.()
    for (let attempt = 0; attempt < 20 && a < beforeA + 1; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(a).toBe(beforeA + 1)
    expect(b).toBe(beforeB)
    first.release()
    second.release()
  })

  it('reads forked activity from the replay owner while keeping child activity separate', async () => {
    const parent = 'dsh-parent'
    const child = 'dsh-child'
    const data = { ownerDshSessionId: parent }
    const requests: string[] = []
    const parentActivity = {
      dshSessionId: parent,
      ownerDshSessionId: parent,
      promptAnchorMessageId: 'user-parent-1',
      activityId: 'parent-tool',
      activitySeq: 1,
      revisionSeq: 1,
      time: 1,
      kind: 'tool' as const,
      status: 'completed' as const,
      presentation: 'Ran pwd',
    }
    const childActivity = {
      ...parentActivity,
      dshSessionId: child,
      ownerDshSessionId: child,
      activityId: 'child-tool',
    }
    const remote = {
      activityFollow: async function* (sessionId: string, _request: unknown, signal: AbortSignal) {
        requests.push(sessionId)
        yield { type: 'opened' as const, cursor: 2, head: 2, activities: [parentActivity, childActivity] }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    }
    const factory = activityStreamFactory()
    const hub = new AcpActivityJournalHub(remote as never, factory as never)
    const handle = hub.acquire(activityJournalSessionId(data), parent, 'user-parent-1', () => undefined)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(requests).toEqual([parent])
    expect(handle.snapshot().map((row) => row.activityId)).toEqual(['parent-tool'])
    handle.release()
    // The child route will use child as owner on its own replay payload.
    expect(activityJournalSessionId({ ownerDshSessionId: child })).toBe(child)
  })
})

it.each(['zh', 'en'] as const)(
  'keeps review receipts in the originating session and discloses only the recorded facts (%s)',
  (language) => {
    const row: AcpActivityView = {
      dshSessionId: 'owner',
      ownerDshSessionId: 'owner',
      promptAnchorMessageId: 'anchor',
      activityId: 'receipt',
      activitySeq: 5,
      revisionSeq: 6,
      time: 300,
      kind: 'review-decision',
      status: 'completed',
      presentation: 'allow_once',
      rawDetail: JSON.stringify({
        judgment: 'not_high',
        scope: 'within_scope',
        operation: 'execute',
        detail: { argv: ['git', 'status', 'docs/user guide.md', ''], paths: ['docs/user guide.md', 'README.md'] },
        reason: 'secret reason',
        alternative: 'secret alternative',
        rawInput: { token: 'secret token' },
      }),
    }
    const t = activityTranslate(language)
    const tree = (item: AcpActivityView, open: boolean) => JSON.stringify(reviewActivityElement(item, t, open, vi.fn()))
    expect(visibleActivityRows([row], 'unrelated')).toEqual([])
    expect(visibleActivityRows([row], 'owner')).toEqual([row])
    expect(tree(row, false)).toContain(t('reviewChatAllowed'))
    const preview = tree(row, false)
    expect(preview).toContain(JSON.stringify('git status "docs/user guide.md" ""').slice(1, -1))
    expect(preview).not.toContain('README.md')
    const open = tree(row, true)
    expect(open).not.toContain(t('reviewFinalReply'))
    expect(open).toContain('README.md')
    expect(open).toContain(t('auditRiskNotHigh'))
    expect(open).toContain(t('auditScopeAuthorized'))
    expect(open).not.toContain('secret')
    const withdrawn = tree({ ...row, presentation: 'withdrawn' }, true)
    expect(withdrawn).toContain(t('reviewWithdrawnInChat'))
    expect(withdrawn).not.toContain(t('reviewAllowedInChat'))
    expect(withdrawn).not.toContain('secret')
    const old = { ...row, kind: 'review-decline' as const, presentation: 'Legacy reason' }
    expect(tree({ ...old, rawDetail: '{}' }, false)).toContain(t('reviewDeclinedInChat'))
    expect(tree(old, true)).toContain('Legacy reason')
    expect(tree({ ...row, rawDetail: 'invalid JSON' }, false)).toContain('"expandable":false')
    const declined = {
      ...row,
      presentation: 'reject_once',
      rawDetail: JSON.stringify({
        reason: 'Access exceeds the task.',
        alternative: 'Read the guide first.',
        detail: { command: 'git status', token: 'secret token' },
      }),
    }
    expect(tree(declined, false)).not.toContain('Access exceeds')
    expect(tree(declined, true)).toContain(t('reviewChatReason'))
    expect(tree(declined, true)).toContain('Read the guide first.')
    expect(tree(declined, true)).not.toContain('secret token')
    expect(visibleActivityRows([old], 'other')).toEqual([])
  },
)
