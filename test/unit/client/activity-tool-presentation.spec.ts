import { describe, expect, it, vi } from 'vitest'
import { useContext, type ReactElement, type ReactNode } from 'react'
import type { AcpActivityView } from '../../../src/contract/remote.ts'
import { nativeActivityToolBlock, renderNativeActivityTool } from '../../../src/client/ui/AcpActivityNode.ts'
import { NativeTerminalOutputNotice, type NativeToolOwner } from '../../../src/client/ui/native-tool-renderer.ts'
import { en, zh, type AcpLocaleKey } from '../../../src/client/ui/locales.ts'

const t = (key: AcpLocaleKey, params: Record<string, string | number> = {}) =>
  en[key].replace(/\{([^}]+)\}/g, (_match, name: string) => String(params[name] ?? ''))
const row: AcpActivityView = {
  dshSessionId: 'view',
  ownerDshSessionId: 'owner',
  promptAnchorMessageId: 'prompt',
  activityId: 'mixed',
  activitySeq: 1,
  revisionSeq: 2,
  time: 42,
  kind: 'tool',
  status: 'completed',
  presentation: 'Export report',
}
const content = [
  { type: 'content', content: { type: 'text', text: 'Report ready' } },
  {
    type: 'content',
    content: { type: 'resource_link', name: 'Report A', uri: 'https://example.test/a?token=private' },
  },
  { type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'PRIVATE_BASE64' } },
]
const withDetail = (detail: unknown, patch: Partial<AcpActivityView> = {}): AcpActivityView => ({
  ...row,
  ...patch,
  rawDetail: JSON.stringify(detail),
})
const render = (element: ReactElement): ReactNode => {
  if (typeof element.type === 'function')
    return (element.type as (props: typeof element.props) => ReactNode)(element.props)
  // Match the scoped Context behavior of the React element-tree stub. A
  // Provider is not a component function; its value applies only to children.
  const provider = element.type as unknown as {
    $$typeof?: symbol
    _context: { _currentValue: unknown }
  }
  if (provider.$$typeof === Symbol.for('react.provider')) {
    const previous = provider._context._currentValue
    const props = element.props as { value: unknown; children: ReactElement }
    provider._context._currentValue = props.value
    try {
      return render(props.children)
    } finally {
      provider._context._currentValue = previous
    }
  }
  throw new Error('Expected a component or Context Provider in this render step')
}

describe('DSH program calls in ACP work details', () => {
  const calls = [
    { parentCallId: 'root', callId: 'first', name: 'read', seq: 11, time: 10, isError: false },
    { parentCallId: 'root', callId: 'second', name: 'run_code', seq: 13, time: 12, isError: false },
    { parentCallId: 'second', callId: 'nested', name: 'edit', seq: 12, time: 11, isError: true },
  ]
  it.each(['completed', 'failed'] as const)('explains a failed subcall independently of its %s program', (status) => {
    const activity = withDetail(
      {
        toolName: 'run_code',
        rawOutput: 'Program output',
        hostProgramCalls: {
          rootCallId: 'root',
          calls: [
            { ...calls[0], daemonIncompatible: true },
            { ...calls[1], name: 'grep', isError: true, daemonIncompatible: true },
            { ...calls[2], daemonIncompatible: 'PRIVATE_TEXT' },
          ],
        },
      },
      { status },
    )
    for (const [locale, phrase] of [
      [en, 'incompatible'],
      [zh, '不兼容'],
    ] as const) {
      const block = nativeActivityToolBlock(activity, undefined, undefined, (key) => locale[key])
      expect(block).toMatchObject({
        isError: status === 'failed',
        content: [{ type: 'text', text: 'Program output' }],
        subCalls: [
          { isError: false, content: [] },
          {
            isError: true,
            content: [{ type: 'text', text: expect.stringContaining(phrase) }],
            subCalls: [{ isError: true, content: [] }],
          },
        ],
      })
      expect(JSON.stringify(block)).not.toContain('PRIVATE_TEXT')
    }
  })

  it('explains a caught file error on its own child without assuming a program reader', () => {
    const block = nativeActivityToolBlock(
      withDetail({
        toolName: 'run_code',
        hostProgramCalls: {
          rootCallId: 'root',
          calls: [
            { ...calls[0], fileVersionIssue: 'conflict' },
            { ...calls[1], isError: true, fileVersionIssue: 'PRIVATE_TEXT' },
            { ...calls[2], fileVersionIssue: 'unread' },
          ],
        },
      }),
      undefined,
      undefined,
      (key) => zh[key],
    )
    expect(block).toMatchObject({
      isError: false,
      subCalls: [
        { content: [] },
        { content: [], subCalls: [{ content: [{ text: expect.stringContaining('检查程序内') }] }] },
      ],
    })
  })

  it('shows the program result without copying Host receipt metadata or image bytes into the output', () => {
    const rawOutput = {
      result: {
        content: [
          { type: 'text', text: 'Error: code run failed (exception): ToolCallError: test guard denied skill' },
          { type: 'image', mimeType: 'image/png', data: 'PRIVATE_BASE64' },
        ],
        structuredContent: null,
        _meta: { 'zaimokuza.dsh/program-call': '5e62499e-f0db-44d5-ac5c-97fc0f70f4ae' },
      },
      error: null,
    }
    const detail = { toolName: 'run_code', hostProgramCalls: { rootCallId: 'root', calls }, rawOutput }
    const activity = withDetail(detail, { status: 'failed' })
    const block = nativeActivityToolBlock(activity, undefined, undefined, t)
    expect(block).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Error: code run failed (exception): ToolCallError: test guard denied skill\nThis image cannot be previewed in this tool record. image/png',
        },
      ],
    })
    expect(block.subCalls).toHaveLength(2)
    expect(JSON.stringify(nativeActivityToolBlock(activity))).not.toMatch(/PRIVATE_BASE64|zaimokuza.dsh/)
    expect(activity.rawDetail).toBe(JSON.stringify(detail))
  })
  it('does not use receipt-shaped metadata as proof or discard other metadata on a confirmed program', () => {
    const receipt = { 'zaimokuza.dsh/program-call': 'unconfirmed' }
    for (const confirmed of [false, true]) {
      const rawOutput = {
        result: {
          content: [{ type: 'text', text: 'Inspect result' }],
          _meta: confirmed ? { ...receipt, cursor: 'next' } : receipt,
        },
        error: null,
      }
      const activity = withDetail({
        toolName: 'run_code',
        ...(confirmed && { hostProgramCalls: { rootCallId: 'root', calls } }),
        rawOutput,
      })
      const block = nativeActivityToolBlock(activity, undefined, undefined, t)
      expect(block.subCalls).toHaveLength(confirmed ? 2 : 0)
      expect(block).toMatchObject({ content: [{ type: 'text', text: JSON.stringify(rawOutput) }] })
    }
  })
  it.each([false, true])(
    'keeps unrelated metadata and transport errors without exposing media in the raw fallback (translated=%s)',
    (translated) => {
      const rawOutput = {
        result: {
          content: [
            { type: 'image', mimeType: 'image/png', data: 'PRIVATE_BASE64' },
            { type: 'audio', mimeType: 'audio/wav', data: 'PRIVATE_AUDIO' },
            {
              type: 'resource_link',
              name: 'Report',
              uri: 'https://example.test/report?ticket=PRIVATE_QUERY',
              description: 'Download from https://example.test/report?ticket=PRIVATE_DESCRIPTION',
              icons: [{ src: 'data:image/png;base64,PRIVATE_ICON' }],
            },
            { type: 'resource', resource: { uri: 'file:///tmp/data', blob: 'PRIVATE_BLOB' } },
          ],
          _meta: { cursor: 'next' },
        },
        error: { message: 'connection failed' },
      }
      const detail = { toolName: 'run_code', hostProgramCalls: { rootCallId: 'root', calls }, rawOutput }
      const activity = withDetail(detail, { status: 'failed' })
      const block = nativeActivityToolBlock(activity, undefined, undefined, translated ? t : undefined)
      const text = JSON.stringify(block)
      expect(text).toContain('connection failed')
      expect(text).toContain('cursor')
      expect(text).toContain('image/png')
      expect(text).toContain('Download from https://example.test/report')
      expect(text).toContain('https://example.test/report')
      expect(text).not.toContain('PRIVATE_')
      expect(activity.rawDetail).toBe(JSON.stringify(detail))
    },
  )
  it('renders a single ACP root with the original nested DSH identities and outcomes', () => {
    const block = nativeActivityToolBlock(
      withDetail({ toolName: 'run_code', hostProgramCalls: { rootCallId: 'root', calls } }),
    )
    expect(block.callId).toBe(nativeActivityToolBlock(withDetail({ toolName: 'run_code' })).callId)
    expect(block.subCalls).toMatchObject([
      { callId: 'first', name: 'read', isError: false, subCalls: [] },
      { callId: 'second', name: 'run_code', subCalls: [{ callId: 'nested', name: 'edit', isError: true }] },
    ])
  })
  it.each([false, true])(
    'keeps business data resembling media intact in a structured result (enveloped=%s)',
    (enveloped) => {
      const data = { type: 'image', data: 'an image classification', score: 0.9 }
      const rawOutput = {
        result: enveloped ? { content: [{ type: 'text', text: 'Findings' }], structuredContent: data } : data,
        error: null,
      }
      const activity = withDetail({ rawOutput })
      expect(nativeActivityToolBlock(activity, undefined, undefined, t)).toMatchObject({
        content: [{ type: 'text', text: JSON.stringify(rawOutput) }],
      })
    },
  )
  it('keeps two independent disclosure owners for a program without subcalls', () => {
    const useDisclosure = vi.fn(() => ({ expanded: false, toggle() {}, setExpanded() {} }))
    const renderFactorySlot = vi.fn((_name: string, _props: NativeToolOwner) => 'native-program')
    const owner = { node: { kind: 'assistant-step', key: 'assistant', data: {} }, useDisclosure, renderFactorySlot }
    const result = render(
      renderNativeActivityTool(
        owner as never,
        withDetail({
          toolName: 'run_code',
          rawInput: { code: 'inspect(1)' },
        }),
        t,
      ) as ReactElement,
    )
    expect(result).toBe('native-program')
    expect(renderFactorySlot.mock.calls[0]![1].useDisclosure).toBe(useDisclosure)
    expect(useDisclosure).not.toHaveBeenCalled()
  })
  it('projects basename-only labels beyond child 32 and explains omissions outside the native tree', () => {
    const many = Array.from({ length: 33 }, (_, i) => ({ ...calls[0]!, callId: String(i), file: 'sample.ts' }))
    const useDisclosure = vi.fn()
    const renderFactorySlot = vi.fn((_name: string, _props: NativeToolOwner) => 'native-program')
    const owner = { node: { kind: 'assistant-step', key: 'assistant', data: {} }, useDisclosure, renderFactorySlot }
    const detail = { toolName: 'run_code', hostProgramCalls: { rootCallId: 'root', calls: many, omitted: 10 } }
    const result = render(renderNativeActivityTool(owner as never, withDetail(detail), t) as ReactElement)
    const subs = renderFactorySlot.mock.calls[0]![1].node.data.root.subCalls
    expect(subs).toHaveLength(33)
    expect(subs[32]!.args.text('file_path')).toBe('sample.ts')
    expect(JSON.stringify(result)).toContain('10 more subcalls')
    many[0]!.file = '/outside/sample.ts'
    expect(nativeActivityToolBlock(withDetail(detail)).subCalls[0]!.args.text('file_path')).toBeUndefined()
  })
  it('ignores detached trees and Agent-supplied raw output', () => {
    expect(nativeActivityToolBlock(withDetail({ hostProgramCalls: { rootCallId: 'other', calls } })).subCalls).toEqual(
      [],
    )
    expect(
      nativeActivityToolBlock(withDetail({ rawOutput: { hostProgramCalls: { rootCallId: 'root', calls } } })).subCalls,
    ).toEqual([])
  })
})

describe('Host terminal outcome presentation', () => {
  const originalOutput = { type: 'text', text: 'Exited with code 2. Final output:\n\nshell syntax error\n' }
  const content = [{ type: 'terminal', terminalId: 'known-terminal' }]
  const hostTerminalOutcome = {
    source: 'acp-client-terminal',
    dshSessionId: row.ownerDshSessionId,
    acpSessionId: 'owned-agent',
    terminalId: 'known-terminal',
    exitCode: 2,
    signal: null,
  }

  it.each([
    { exitCode: 2, signal: null, failed: true, suffix: '[exit code: 2]' },
    { exitCode: 0, signal: null, failed: false, suffix: '[exit code: 0]' },
    { exitCode: null, signal: 'SIGTERM', failed: true, suffix: '[killed by signal: SIGTERM]' },
  ])('uses the exact Host result while preserving completed vendor state (%j)', (result) => {
    const detail = {
      toolKind: 'execute',
      rawInput: { command: 'original command' },
      rawOutput: originalOutput,
      content,
      hostTerminalOutcome: { ...hostTerminalOutcome, exitCode: result.exitCode, signal: result.signal },
    }
    const before = JSON.stringify(detail)
    const activity = withDetail(detail)
    const block = nativeActivityToolBlock(activity)
    expect(block).toMatchObject({ kind: 'tool-result', name: 'bash', isError: result.failed })
    expect(JSON.stringify(block)).toContain(result.suffix)
    expect(JSON.stringify(block)).toContain('shell syntax error')
    expect(activity.status).toBe('completed')
    expect(activity.rawDetail).toBe(before)
    expect(JSON.stringify(detail)).toBe(before)
  })

  it.each(['absent', 'foreign', 'unknown-reference', 'multiple-references'])(
    'does not parse multi-line output or guess an outcome for %s',
    (scenario) => {
      const detail = {
        toolKind: 'execute',
        rawInput: { command: 'original command' },
        rawOutput: originalOutput,
        content:
          scenario === 'unknown-reference'
            ? [{ type: 'terminal', terminalId: 'unknown' }]
            : scenario === 'multiple-references'
              ? [...content, ...content]
              : content,
        ...(scenario === 'absent'
          ? {}
          : {
              hostTerminalOutcome: {
                ...hostTerminalOutcome,
                ...(scenario === 'foreign' ? { dshSessionId: 'another-owner' } : {}),
              },
            }),
      }
      const block = nativeActivityToolBlock(withDetail(detail))
      expect(block).toMatchObject({ kind: 'tool-result', isError: false })
      expect(JSON.stringify(block)).not.toContain('[exit code: 2]')
      expect(JSON.stringify(block)).toContain('shell syntax error')
    },
  )
})

describe('native mixed ACP tool presentation', () => {
  it('scopes missing-output copy to the native card without changing its output or leaking to another render', () => {
    const notices: (string | undefined)[] = []
    const renderFactorySlot = vi.fn((_name: string, _props: NativeToolOwner) => {
      notices.push(useContext(NativeTerminalOutputNotice))
      return 'native-tool'
    })
    const owner = {
      node: { kind: 'assistant-step', key: 'assistant', data: {} },
      useDisclosure: () => ({ expanded: true, toggle() {}, setExpanded() {} }),
      renderFactorySlot,
    }
    for (const output of [undefined, ''] as const) {
      const component = render(
        renderNativeActivityTool(
          owner as never,
          withDetail(
            {
              toolKind: 'execute',
              rawInput: { command: 'command' },
              content: [{ type: 'content', content: { type: 'text', text: 'Exited with code 17' } }],
              ...(output === undefined ? {} : { rawOutput: output }),
            },
            { status: 'failed' },
          ),
          t,
        ) as ReactElement,
      ) as ReactElement
      const rendered = render(component) as ReactElement<{ children: ReactNode[] }>
      expect(rendered.props.children[0]).toBe('native-tool')
      expect(useContext(NativeTerminalOutputNotice)).toBeUndefined()
      expect(renderFactorySlot.mock.calls.at(-1)![1].node.data.root).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: '\n[exit code: 17]' }],
      })
    }
    expect(notices).toEqual(['Output was not provided in this tool record.', undefined])
  })
  it('puts safe ordered mixed output in the generic native tool, without a second disclosure', () => {
    const useDisclosure = vi.fn(() => ({ expanded: false, toggle() {}, setExpanded() {} }))
    const renderFactorySlot = vi.fn((_name: string, _props: NativeToolOwner) => 'native-tool')
    const owner = { node: { kind: 'assistant-step', key: 'assistant', data: {} }, useDisclosure, renderFactorySlot }
    const result = render(
      renderNativeActivityTool(owner as never, withDetail({ toolName: 'export_report', content }), t) as ReactElement,
    ) as ReactElement
    expect(useDisclosure).not.toHaveBeenCalled()
    expect((render(result) as ReactElement<{ children: ReactNode[] }>).props.children[0]).toBe('native-tool')
    expect(useDisclosure).toHaveBeenCalledTimes(1)
    const props = renderFactorySlot.mock.calls[0]![1]
    expect(props.useDisclosure().expanded).toBe(false)
    expect(props.inspectCall).toBeUndefined()
    const block = props.node.data.root
    expect(block).toMatchObject({
      name: 'export_report',
      subCalls: [],
      content: [{ type: 'text', text: expect.stringContaining('Report ready\nThis tool record') }],
    })
    expect(JSON.stringify(block)).toContain('image/png')
    expect(JSON.stringify(block)).not.toMatch(/PRIVATE_BASE64|token=private/)
  })

  it('keeps shell mixed descriptions in the terminal output and emits one native exit status', () => {
    const block = nativeActivityToolBlock(
      withDetail({
        toolKind: 'execute',
        rawInput: { command: 'export report' },
        content: [...content, { type: 'content', content: { type: 'text', text: 'Exited with code 0' } }],
      }),
      undefined,
      undefined,
      t,
    )
    expect(block).toMatchObject({
      name: 'bash',
      content: [{ type: 'text', text: expect.stringContaining('Report A') }],
    })
    expect('kind' in block && block.content).toEqual([
      { type: 'text', text: expect.stringMatching(/image\/png\n\[exit code: 0\]$/) },
    ])
    expect(JSON.stringify(block)).not.toContain('Exited with code')
    expect(JSON.stringify(block).match(/exit code: 0/g)).toHaveLength(1)
  })

  it('retains canonical shell stdout when display text is a different caption', () => {
    const block = nativeActivityToolBlock(
      withDetail({
        toolKind: 'execute',
        rawInput: { command: 'export report' },
        rawOutput: { formatted_output: 'ACTUAL_STDOUT', exit_code: 0 },
        content,
      }),
      undefined,
      undefined,
      t,
    )
    expect(block).toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('ACTUAL_STDOUT\nReport ready\nThis tool record') }],
    })
    expect(JSON.stringify(block).match(/ACTUAL_STDOUT/g)).toHaveLength(1)
  })

  it('shares one native disclosure result with the diff supplement and preserves captions without duplicate diff text', () => {
    let expanded = false
    const toggle = vi.fn(() => {
      expanded = !expanded
    })
    const useDisclosure = vi.fn(() => ({
      expanded,
      toggle,
      setExpanded: (value: boolean) => {
        expanded = value
      },
    }))
    const renderFactorySlot = vi.fn((_name: string, _props: NativeToolOwner) => 'native-tool')
    const owner = { node: { kind: 'assistant-step', key: 'assistant', data: {} }, useDisclosure, renderFactorySlot }
    const mixed = withDetail(
      { content: [...content, { type: 'diff', path: 'report.md', oldText: 'old', newText: 'new' }] },
      {
        display: { diffs: [{ path: 'report.md', oldText: 'old', newText: 'new' }] },
      },
    )
    const supplement = render(renderNativeActivityTool(owner as never, mixed, t) as ReactElement) as ReactElement
    expect(useDisclosure).not.toHaveBeenCalled()
    const closed = render(supplement) as ReactElement<{ children: ReactNode[] }>
    expect(useDisclosure).toHaveBeenCalledTimes(1)
    expect(closed.props.children[1]).toBeNull()
    const shared = renderFactorySlot.mock.calls.at(-1)![1].useDisclosure
    expect(shared().expanded).toBe(false)
    shared().toggle()
    const opened = render(supplement) as ReactElement<{ children: ReactNode[] }>
    expect(useDisclosure).toHaveBeenCalledTimes(2)
    expect(renderFactorySlot.mock.calls.at(-1)![1].useDisclosure().expanded).toBe(true)
    const text = JSON.stringify(opened.props.children[1])
    expect(text).toContain('Report ready')
    expect(text).toContain('Report A')
    expect(text).not.toContain('File difference:')
    expect(text).not.toContain('PRIVATE_BASE64')
    // Model a native turn reset; no adapter state can retain an obsolete open bit.
    expanded = false
    expect((render(supplement) as ReactElement<{ children: ReactNode[] }>).props.children[1]).toBeNull()
    expect(renderFactorySlot.mock.calls.at(-1)![1].useDisclosure().expanded).toBe(false)
  })

  it.each([
    {
      label: 'authored display caption',
      detail: {
        content: [{ type: 'content', content: { type: 'text', text: 'Check the migration before deployment.' } }],
      },
      supplement: true,
    },
    { label: 'raw-only success output', detail: { rawOutput: 'Wrote report.md' }, supplement: false },
  ])('preserves $label according to its source beside a native diff', ({ detail, supplement }) => {
    const owner = {
      node: { kind: 'assistant-step', key: 'assistant', data: {} },
      useDisclosure: () => ({ expanded: true, toggle() {}, setExpanded() {} }),
      renderFactorySlot: () => 'native-tool',
    }
    const mixed = withDetail(detail, { display: { diffs: [{ path: 'report.md', oldText: 'old', newText: 'new' }] } })
    const component = render(renderNativeActivityTool(owner as never, mixed, t) as ReactElement) as ReactElement
    const result = render(component) as ReactElement<{ children: ReactNode[] }>
    expect(result.props.children[1] !== null).toBe(supplement)
    if (supplement) expect(JSON.stringify(result)).toContain('Check the migration before deployment.')
  })

  it.each([
    { status: 'failed' as const, rawInput: {} },
    { status: 'completed' as const, rawInput: { replace_all: 'invalid' } },
  ])('keeps supplementary output alongside applied hunks only for a $status call', ({ status, rawInput }) => {
    const useDisclosure = vi.fn(() => ({ expanded: true, toggle() {}, setExpanded() {} }))
    const renderFactorySlot = vi.fn(() => 'native-tool')
    const owner = { node: { kind: 'assistant-step', key: 'assistant', data: {} }, useDisclosure, renderFactorySlot }
    const mixed = withDetail(
      { content, rawInput },
      { status, display: { diffs: [{ path: 'report.md', oldText: 'old', newText: 'new' }] } },
    )
    const component = render(renderNativeActivityTool(owner as never, mixed, t) as ReactElement) as ReactElement
    const result = render(component) as ReactElement<{ children: ReactNode[] }>
    expect(result.props.children[0]).toBe('native-tool')
    if (status === 'completed') expect(JSON.stringify(result.props.children[1])).toContain('Report A')
    else expect(result.props.children[1]).toBeNull()
  })
})
