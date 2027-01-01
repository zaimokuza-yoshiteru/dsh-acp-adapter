import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { activityDiffsOf } from '../../../src/contract/activity-diffs.ts'
import { FileDiffReceipts } from '../../../src/host/tools/file-diff-receipts.ts'
import { confirmedToolFiles } from '../../../src/host/tools/tool-files.ts'
import { ProgramCallReceipts } from '../../../src/host/tools/program-call-receipts.ts'
import { maxProgramCalls } from '../../../src/contract/program-calls.ts'
import { activitiesForNotification } from '../../../src/host/composition/notification-activities.ts'

const workspace = path.resolve('fixture')
const file = path.join(workspace, 'src', 'sample.ts')
const diff = { path: file, oldText: 'old', newText: 'new' }
const meta = { path: file, diffs: [diff] }
function settled(index: number, attributes: Record<string, unknown> = {}): SessionEvent {
  return {
    type: 'tool/ptc-dispatch',
    seq: SessionSeq(index),
    time: 12,
    data: {
      rootCallId: ToolCallId('root'),
      parentCallId: ToolCallId('root'),
      subCallId: ToolCallId('call-' + index),
      name: 'edit',
      arguments: { file_path: file, old_string: 'PRIVATE_INPUT' },
      meta,
      isError: false,
      content: [{ type: 'text', text: 'PRIVATE_OUTPUT' }],
      ...attributes,
    },
  }
}

describe('confirmed DSH file changes', () => {
  it('keeps workspace-relative paths from successful outcomes, including creations with no old side', () => {
    const files = { turn: 7, files: ['src/sample.ts'] }
    expect(confirmedToolFiles(7, workspace, 'edit', { meta }, 'root', undefined)).toEqual(files)
    expect(
      confirmedToolFiles(
        7,
        workspace,
        'write',
        {
          meta: { operation: 'create', path: file, diffs: [] },
        },
        'root',
        undefined,
      ),
    ).toEqual(files)
    expect(
      confirmedToolFiles(
        7,
        workspace,
        'apply_patch',
        {
          meta: {
            diffs: [
              diff,
              diff,
              { ...diff, path: path.join(workspace, 'test', 'sample.ts') },
              { ...diff, path: path.join(workspace, '..', 'outside.ts') },
              { ...diff, path: path.join(workspace, 'sk-' + 'X'.repeat(24)) },
            ],
          },
        },
        'root',
        undefined,
      ),
    ).toEqual({ turn: 7, files: ['src/sample.ts', 'test/sample.ts'] })
  })

  it('uses the direct DSH patch commit for new files omitted from presentation diffs', () => {
    const change = { path: file, before: null, after: 'PRIVATE_CONTENT' }
    const operation = { kind: 'add', index: 0, patchLine: 2, path: file, status: 'completed', changes: [change] }
    const value = { phase: 'commit', cancelled: false, operations: [operation], affectedPaths: [file] }
    const outcome = { isError: false, meta: { stopped: false, diffs: [] }, value }
    const receipt = (result: Parameters<typeof confirmedToolFiles>[3]) =>
      confirmedToolFiles(7, workspace, 'apply_patch', result, 'root', undefined)
    expect(receipt(outcome)).toEqual({ turn: 7, files: ['src/sample.ts'] })
    const other = path.join(workspace, 'other.ts')
    expect(receipt({ ...outcome, meta: { stopped: false, diffs: [diff, { ...diff, path: other }] } })).toEqual({
      turn: 7,
      files: ['src/sample.ts', 'other.ts'],
    })
    for (const invalid of [
      { ...outcome, isError: true },
      { value, meta: outcome.meta },
      { ...outcome, value: undefined },
      { ...outcome, meta: { stopped: true, diffs: [] } },
      { ...outcome, meta: { diffs: [] } },
      { ...outcome, value: { ...value, phase: 'preflight' } },
      { ...outcome, value: { ...value, cancelled: true } },
      { ...outcome, value: { ...value, affectedPaths: [other] } },
    ])
      expect(receipt(invalid)).toBeUndefined()
    for (const modified of [
      { ...operation, kind: 'delete' },
      { ...operation, path: other },
      { ...operation, changes: [] },
      { ...operation, changes: [{ ...change, before: 'previous' }] },
      { ...operation, changes: [{ ...change, after: null }] },
    ])
      expect(receipt({ ...outcome, value: { ...value, operations: [modified] } })).toBeUndefined()
    for (const status of ['failed', 'unknown', 'skipped']) {
      expect(
        receipt({ ...outcome, value: { ...value, operations: [operation, { ...operation, status }] } }),
      ).toBeUndefined()
    }
    for (const target of [
      'relative.ts',
      path.resolve(workspace, '../outside.ts'),
      path.join(workspace, 'sk-' + 'X'.repeat(24)),
    ]) {
      const op = { ...operation, path: target, changes: [{ ...change, path: target }] }
      expect(receipt({ ...outcome, value: { ...value, affectedPaths: [target], operations: [op] } })).toBeUndefined()
    }
    // Neither a nested event nor model-visible content can supply a direct commit.
    const nested = settled(1, {
      name: 'apply_patch',
      ...outcome,
      content: [{ type: 'text', text: JSON.stringify(value) }],
    })
    expect(confirmedToolFiles(7, workspace, 'run_code', {}, 'root', [nested])).toBeUndefined()
  })

  it('excludes failed, stopped, empty, mismatched or unrelated results', () => {
    for (const result of [
      { isError: true, meta },
      { meta: { ...meta, stopped: true } },
      { meta: { path: file, diffs: [] } },
      { meta: { ...meta, path: path.join(workspace, 'other') } },
      { meta: { ...meta, diffs: [{ ...diff, newText: 'old' }] } },
    ])
      expect(confirmedToolFiles(7, workspace, 'edit', result, 'root', undefined)).toBeUndefined()
    expect(confirmedToolFiles(7, workspace, 'read', { meta }, 'root', undefined)).toBeUndefined()
    expect(
      confirmedToolFiles(7, workspace, 'run_code', {}, 'root', [
        settled(1, { rootCallId: 'other' }),
        settled(2, { isError: true }),
        settled(3, { name: 'read' }),
      ]),
    ).toBeUndefined()
    expect(confirmedToolFiles(7, workspace, 'run_code', { isError: true }, 'root', [settled(1), settled(2)])).toEqual({
      turn: 7,
      files: ['src/sample.ts'],
    })
  })

  it('caps a large patch and never persists diff text or the absolute directory', () => {
    const diffs = Array.from({ length: 40 }, (_, i) => ({ ...diff, path: path.join(workspace, String(i)) }))
    const result = confirmedToolFiles(7, workspace, 'apply_patch', { meta: { diffs } }, 'root', undefined)
    expect(result).toEqual({ turn: 7, files: Array.from({ length: 32 }, (_, i) => String(i)), truncated: true })
  })
})

describe('prompt-local DSH file diff receipts', () => {
  const args = { file_path: 'src/sample.ts', old_string: 'old', new_string: 'new' }
  const content = [{ type: 'text', text: 'Edited sample.ts' }]
  const applied = { ...meta, diffs: [{ path: file, oldText: 'context\nold', newText: 'context\nnew' }] }
  const alive = () => true
  function fixture() {
    const receipts = new FileDiffReceipts('dsh')
    const _meta = receipts.issue(workspace, 'edit', args, applied, content)
    expect(_meta).toBeDefined()
    return { receipts, reply: { content, isError: false, _meta } }
  }
  it('shows actual applied context only in a matched, settled activity, never in the MCP response', () => {
    const { receipts, reply } = fixture()
    expect(JSON.stringify(reply)).not.toMatch(/context|old_string|new_string|fixture/)
    const hostFileDiff = receipts.claim('id', { result: reply, error: null }, undefined, alive)!
    const project = (extra: Record<string, unknown>) =>
      activitiesForNotification(
        { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'id' } },
        'fallback',
        { callId: 'id', status: 'completed', kind: 'edit', rawInput: args, rawOutput: reply, hostFileDiff, ...extra },
      )[0]!
    expect(project({}).display?.diffs).toEqual(applied.diffs)
    expect(project({}).display?.hostFileTool).toBe('edit')
    expect(project({ rawInput: { server: 'dsh', tool: 'edit', arguments: args } }).display?.diffs).toEqual(
      applied.diffs,
    )
    expect(project({ content: [{ type: 'diff', ...diff }] }).display?.diffs).toEqual([diff])
    for (const altered of [
      { status: 'cancelled' },
      { status: 'failed' },
      { status: 'running' },
      { rawInput: { ...args, new_string: 'other' } },
      { name: 'bash' },
      { kind: 'read' },
      { locations: [{ path: 'other' }] },
      { hostFileDiff: null },
      { rawInput: { server: 'foreign', tool: 'edit', arguments: args } },
    ]) {
      expect(project(altered).display).toBeUndefined()
    }
  })
  it('keeps empty confirmed creations distinct from unverified writes and unchanged overwrites', () => {
    const receipts = new FileDiffReceipts('dsh')
    const rawInput = { file_path: file, content: '' }
    const create = { path: file, operation: 'create', diffs: [] }
    const commit = { path: file, operation: 'create', before: null, after: '' }
    expect(receipts.issue(workspace, 'write', rawInput, create, content)).toBeUndefined()
    expect(
      receipts.issue(workspace, 'write', rawInput, create, content, { ...commit, before: 'existing' }),
    ).toBeUndefined()
    expect(
      receipts.issue(workspace, 'write', rawInput, { ...create, operation: 'update' }, content, commit),
    ).toBeUndefined()
    const _meta = receipts.issue(workspace, 'write', rawInput, create, content, commit)
    expect(receipts.claim('id', { content, isError: false, _meta }, 'write', alive)?.diffs).toEqual([
      { path: file, oldText: null, newText: '' },
    ])
    expect(activityDiffsOf({ toolKind: 'edit', rawInput })).toEqual([])
  })
  it('accepts complete ACP diffs, including an omitted old side, and never coerces invalid or secret sides', () => {
    const create = { type: 'diff', path: file, newText: '' }
    expect(activityDiffsOf(create)).toEqual([{ path: file, oldText: null, newText: '' }])
    for (const invalid of [
      { oldText: 42 },
      { path: ' ' },
      { newText: '[truncated]' },
      { oldText: 'password=fixture' },
      { newText: 'Bearer <redacted>' },
    ])
      expect(activityDiffsOf({ content: [create, { ...create, ...invalid }] })).toEqual([])
  })
  it('rejects changed, forged, expired and cross-call receipts, including late identity conflicts', () => {
    const { receipts, reply } = fixture()
    expect(receipts.claim('wrong-name', reply, 'write', alive)).toBeUndefined()
    expect(receipts.claim('revoked', reply, 'edit', () => false)).toBeUndefined()
    for (const bad of [
      { ...reply, isError: true },
      { ...reply, content: [] },
      { ...reply, _meta: { ...reply._meta, foreign: true } },
      { result: reply, error: null, isError: true },
      { ...reply, _meta: {} },
      { ...reply, error: 'failure' },
    ])
      expect(receipts.claim('bad', bad, 'edit', alive)).toBeUndefined()
    expect(receipts.claim('first', reply, 'edit', alive)).toBeDefined()
    expect(receipts.claim('second', reply, 'edit', alive)).toBeUndefined()
    expect(receipts.claim('first', undefined, null, alive)).toBeNull()
    expect(receipts.claim('first', reply, 'edit', alive)).toBeUndefined()
    receipts.clear()
    expect(receipts.claim('first', reply, 'edit', alive)).toBeUndefined()
  })
  it('never clips a hunk, mixes targets or includes sensitive context', () => {
    const receipts = new FileDiffReceipts('dsh')
    for (const invalid of [
      { path: path.join(workspace, 'other.ts') },
      { oldText: 42 },
      { newText: 'password=example' },
      { oldText: '[truncated]' },
      { newText: 'a'.repeat(65537) },
    ]) {
      expect(
        receipts.issue(workspace, 'edit', args, { ...meta, diffs: [diff, { ...diff, ...invalid }] }, content),
      ).toBeUndefined()
    }
    expect(receipts.issue(workspace, 'edit', { ...args, file_path: '../other.ts' }, meta, content)).toBeUndefined()
    expect(receipts.issue(workspace, 'edit', args, { ...meta, stopped: true }, content)).toBeUndefined()
    expect(
      receipts.issue(
        workspace,
        'write',
        { file_path: file, content: 'new' },
        { ...meta, operation: 'update' },
        content,
      ),
    ).toBeDefined()
  })
})

describe('bounded program receipts', () => {
  it('records file recovery only on the affected program child and discards error details', () => {
    const receipts = new ProgramCallReceipts()
    const error = { name: 'HarnessError', code: 'ACP_FILE_UNOBSERVED', reason: 'PRIVATE_REASON' }
    const issued = receipts.issue('run_code', 'root', [
      settled(1, { isError: true, error }),
      settled(2, { isError: true, error: { name: 'FsError', code: 'FS_STALE_VERSION' } }),
      settled(3, { isError: false, error }),
      settled(4, { isError: true, name: 'grep', error }),
    ])
    const calls = receipts.claim('id', { _meta: issued }, 'run_code')!.program.calls
    expect(calls.map((call) => call.fileVersionIssue)).toEqual(['unread', 'conflict', undefined, undefined])
    expect(JSON.stringify(calls)).not.toMatch(/PRIVATE_|FS_STALE_VERSION|ACP_FILE_UNOBSERVED/)
  })

  it('retains only a verified daemon mismatch flag for failed calls belonging to this program', () => {
    const receipts = new ProgramCallReceipts()
    const error = { name: 'ExecHostError', code: 'EXEC_HOST_PROTOCOL_UNSUPPORTED', reason: 'PRIVATE_REASON' }
    const failure = { name: 'grep', isError: true, error }
    const issued = receipts.issue('run_code', 'root', [
      settled(1, failure),
      settled(2, { ...failure, rootCallId: 'another' }),
      settled(3, { ...failure, isError: false }),
      settled(4, { ...failure, error: { ...error, name: 'Error' } }),
      settled(5, { ...failure, error: { name: 'FsError', code: 'FS_IO_ERROR', reason: error.code } }),
      settled(6, { ...failure, error: { name: 'AutoReviewDeniedError', code: 'AUTO_REVIEW_DENIED' } }),
    ])
    const calls = receipts.claim('id', { _meta: issued }, 'run_code')!.program.calls
    expect(calls).toHaveLength(5)
    expect(calls[0]).toMatchObject({ callId: 'call-1', daemonIncompatible: true })
    for (const other of calls.slice(1)) expect(other).not.toHaveProperty('daemonIncompatible')
    expect(JSON.stringify(calls)).not.toMatch(/PRIVATE_|EXEC_HOST|AUTO_REVIEW/)
    expect(JSON.stringify(issued)).not.toMatch(/daemon|PRIVATE_|EXEC_HOST|AUTO_REVIEW/)
  })

  it.each([33, 90])(
    'keeps a settled prefix from %i calls even when the root output exceeds the journal envelope',
    (count) => {
      const receipts = new ProgramCallReceipts()
      const name = count === 33 ? 'cua_run_code' : 'run_code'
      const issued = receipts.issue(
        name,
        'root',
        Array.from({ length: count }, (_, i) => settled(i + 1)),
      )
      const program = receipts.claim('tool-id', { _meta: issued })?.program
      expect(program?.calls).toHaveLength(Math.min(count, maxProgramCalls))
      expect(program?.omitted ?? 0).toBe(Math.max(0, count - maxProgramCalls))
      expect(program?.calls[0]).toMatchObject({ file: 'sample.ts', name: 'edit' })
      expect(JSON.stringify(program)).not.toMatch(/PRIVATE_|fixture|oldText|newText/)
      const [row] = activitiesForNotification(
        { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-id' } },
        'fallback',
        {
          callId: 'tool-id',
          status: 'completed',
          name,
          hostProgramCalls: program!,
          rawInput: { code: 'inspect(1)' },
          rawOutput: Array(10).fill('x'.repeat(4000)),
        },
      )
      expect(row?.rawDetail?.length).toBeLessThanOrEqual(16_384)
      expect(JSON.parse(row!.rawDetail!)).toMatchObject({
        toolName: name,
        hostProgramCalls: program,
        rawInput: { code: 'inspect(1)' },
        detailsOmitted: true,
      })
    },
  )

  it.each(['run_code', 'cua_run_code'] as const)('does not transfer a %s receipt to another root tool', (name) => {
    const receipts = new ProgramCallReceipts()
    const reply = { _meta: receipts.issue(name, 'root', [settled(1, { name: 'cua' })]) }
    expect(receipts.claim('other', reply, name === 'run_code' ? 'cua_run_code' : 'run_code')).toBeUndefined()
    expect(receipts.claim('other', reply, 'bash')).toBeUndefined()
    expect(receipts.claim('right', reply, name)?.toolName).toBe(name)
    expect(receipts.claim('other', reply, name)).toBeUndefined()
    expect(receipts.claim('right', reply)?.toolName).toBe(name)
  })

  it('retains only safe filenames and limits encoded size independently of count', () => {
    const receipts = new ProgramCallReceipts()
    const events = Array.from({ length: 60 }, (_, i) => settled(i + 1, { meta: { path: 'x'.repeat(250) } }))
    events[0] = settled(1, { name: 'read', meta: null, arguments: { file_path: 'C:\\work\\report.ts' } })
    events[1] = settled(2, { meta: { path: 'sk-' + 'a'.repeat(24) } })
    const program = receipts.claim('tool-id', { _meta: receipts.issue('run_code', 'root', events) })!.program
    expect(program.calls[0]?.file).toBe('report.ts')
    expect(program.calls[1]?.file).toBeUndefined()
    expect(program.omitted).toBeGreaterThan(0)
    expect(program.calls.length + program.omitted!).toBe(60)
    expect(JSON.stringify(program.calls).length).toBeLessThanOrEqual(12_289)
  })
})
