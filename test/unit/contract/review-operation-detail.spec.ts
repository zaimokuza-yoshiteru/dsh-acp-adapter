import { expect, it } from 'vitest'
import { commandField } from '../../../src/contract/operation-fields.ts'
import {
  readReviewOperationDetail,
  reviewOperationDetail,
  safeReviewExplanation,
} from '../../../src/contract/review-operation-detail.ts'

const privateValue = 'fixture-private-value'
const hidden = '<redacted>'

it('keeps non-shell command and argv fields out of review history while retaining paths', () => {
  expect(
    reviewOperationDetail({
      kind: 'other',
      rawInput: { command: 'data', argv: ['also data'], path: 'one', file_path: 'two' },
    }),
  ).toEqual({ paths: ['two', 'one'] })
})

it('uses command_line only for Antigravity review details', () => {
  const rawInput = { command_line: 'echo A', argv: 'echo B' }
  expect(commandField(rawInput, 'devin')).toBe('echo B')
  expect(commandField(rawInput, 'antigravity')).toBe('echo A')
  expect(reviewOperationDetail({ kind: 'execute', rawInput })).toEqual({ command: 'echo <redacted>' })
  const call = { kind: 'execute', rawInput: { command_line: 'git status', argv: 'git diff' } }
  expect(reviewOperationDetail(call)).toEqual({ command: 'git diff' })
  expect(reviewOperationDetail(call, 'antigravity')).toEqual({ command: 'git status' })
  expect(reviewOperationDetail({ kind: 'execute', rawInput: { command_line: 'git status' } })).toBeUndefined()
  expect(reviewOperationDetail({ kind: 'execute', rawInput: { command: [privateValue] } })).toBeUndefined()
})

it('keeps the approved command, the boundaries of its argv and explicit paths on a second read', () => {
  const call = {
    kind: 'execute',
    rawInput: { command: '/bin/rm', args: ['-f', './A B.txt', './私有目录/旧文件.txt'], env: { FOO: privateValue } },
    locations: [{ path: './A B.txt', line: 34 }],
    title: privateValue,
    rawOutput: privateValue,
  }
  const detail = reviewOperationDetail(call)
  expect(detail).toEqual({
    command: '/bin/rm',
    argv: ['/bin/rm', '-f', './A B.txt', './私有目录/旧文件.txt'],
    paths: ['./A B.txt'],
  })
  expect(readReviewOperationDetail(detail)).toEqual(detail)
  expect(reviewOperationDetail({ kind: 'execute', rawInput: { CommandLine: 'rm -rf "./A B.txt"' } })).toEqual({
    command: 'rm -rf "./A B.txt"',
  })
})

it('keeps delete and move targets, including already recorded Agent locations; ignores titles, contents and patches', () => {
  expect(
    reviewOperationDetail({
      kind: 'delete',
      rawInput: { file_path: 'notes/a.txt', content: privateValue, source: privateValue },
      locations: [{ path: 'notes/a.txt' }],
      content: [
        { type: 'diff', path: 'notes/b.txt', oldText: privateValue },
        { type: 'content', resource: privateValue },
      ],
    }),
  ).toEqual({ paths: ['notes/a.txt', 'notes/b.txt'] })
  expect(reviewOperationDetail({ kind: 'move', rawInput: { from: 'a', to: 'b' } })).toEqual({ paths: ['a', 'b'] })
  expect(
    reviewOperationDetail({
      kind: 'delete',
      title: privateValue,
      rawInputSummary: privateValue,
      env: { ANY: privateValue },
    }),
  ).toBeUndefined()
  expect(reviewOperationDetail({ kind: 'delete', rawInput: 'docs/旧文件.txt' })).toEqual({ paths: ['docs/旧文件.txt'] })
})

it.each([
  {
    argv: [
      'curl',
      '-H',
      `X-Arbitrary: ${privateValue}`,
      '--user',
      'user:' + privateValue,
      '-d',
      privateValue,
      'https://user:' + privateValue + '@example.org/signed/' + privateValue + '?x=' + privateValue,
    ],
  },
  { command: 'curl', argv: ['-H', 'X-Arbitrary: ' + privateValue, '--silent'] },
  {
    command: `FOO="two words ${privateValue}" curl --password='${privateValue}' -H 'X-Header: ${privateValue}' https://example.test/${privateValue}`,
  },
  {
    argv: [
      'custom',
      '--token',
      privateValue,
      '--api-key=' + privateValue,
      '--password ' + privateValue,
      '--prompt',
      privateValue,
    ],
  },
  { argv: ['python', '-c', 'print("' + privateValue + '")'] },
  { argv: ['node', '-e' + privateValue] },
  { argv: ['powershell.exe', '-EncodedCommand', privateValue] },
  { argv: ['sed', '-i', privateValue, 'file'] },
  { argv: ['custom', '--password', '--token', privateValue] },
  { command: `"ec""ho" ${privateValue}`, paths: ['safe.txt'] },
  { command: `c'ur'l -H '${privateValue}'`, paths: ['safe.txt'] },
  { argv: ['sh', '-lc', `printf "${privateValue}"`] },
  { argv: ['bash', '-c', `printf %s x >${privateValue}`] },
  { argv: ['env', 'ANY=' + privateValue, 'devin', 'chat', privateValue] },
  { argv: ['codex', 'exec', privateValue] },
  { argv: ['tool', 'Bearer', privateValue] },
  { argv: ['tool', '--token', '-----BEGIN PRIVATE KEY-----' + privateValue] },
  { command: `cat << EOF\n${privateValue}\nEOF`, paths: ['/tmp/visible'] },
])('applies the same privacy projection to current and previously stored details %#', (record) => {
  const detail = readReviewOperationDetail(record)
  const text = JSON.stringify(detail)
  expect(text).not.toContain(privateValue)
  expect(readReviewOperationDetail(detail)).toEqual(detail)
})

it('retains simple arguments inside shell -c and drops script bodies it cannot safely describe', () => {
  expect(readReviewOperationDetail({ argv: ['/bin/bash', '-lc', 'rm -f ./old.txt'] })).toEqual({
    argv: ['/bin/bash', '-lc', 'rm -f ./old.txt'],
  })
  expect(readReviewOperationDetail({ command: `sh -c 'rm -f old.txt'` })).toEqual({ command: `sh -c 'rm -f old.txt'` })
  expect(readReviewOperationDetail({ argv: ['bash', '-lc', `cat <<EOF\n${privateValue}\nEOF`] })).toEqual({
    argv: ['bash', '-lc', hidden],
  })
})

it('bounds arbitrary historical data and strips credentials/control characters from explanations', () => {
  const reason = '删除工作区文件，超出了本次只读任务。'
  expect(safeReviewExplanation(reason)).toBe(reason)
  for (const unsafe of [
    `Uses --password "two words ${privateValue}"`,
    `用户口令是${privateValue}`,
    `URI https://name:${privateValue}@example.org/${privateValue}?s=${privateValue}`,
    `Header: Bearer ${privateValue}`,
    `The token is ${privateValue}`,
    `PRIVATE=${privateValue}`,
  ]) {
    const text = safeReviewExplanation(unsafe)
    expect(text).toBeDefined()
    expect(text).not.toContain(privateValue)
    expect(safeReviewExplanation(text)).toBe(text)
  }
  expect(safeReviewExplanation('test\n\u202eok')).toBe('test  ok')
  expect(safeReviewExplanation('x'.repeat(4097))).toBeUndefined()
  expect(readReviewOperationDetail({ argv: ['', ''] })).toBeUndefined()
  expect(readReviewOperationDetail({ argv: Array(3) })).toBeUndefined()
  expect(readReviewOperationDetail({ argv: Array(32).fill('a'.repeat(256)) })).toBeUndefined()
  expect(readReviewOperationDetail({ argv: Array(33).fill('x') })).toBeUndefined()
  expect(readReviewOperationDetail({ argv: ['agent', { token: privateValue }] })).toBeUndefined()
  expect(readReviewOperationDetail({ argv: ['agent', 'x'.repeat(1200)] })).toEqual({ argv: ['agent', hidden] })
  expect(readReviewOperationDetail({ paths: ['x'.repeat(513), { secret: privateValue }] })).toBeUndefined()
  expect(
    reviewOperationDetail({ kind: 'read', rawInput: { env: { key: privateValue }, content: privateValue } }),
  ).toBeUndefined()
})
