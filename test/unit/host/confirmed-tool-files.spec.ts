import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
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

describe('bounded program receipts', () => {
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
