import { expect, it } from 'vitest'
import { localFileTarget } from '../../../src/client/ui/acp-file-links.ts'

it('decodes local Markdown targets once and uses the first line of a DSH range', () => {
  expect(localFileTarget('file:///D:/project/README.md#L10-L20', 'D:\\project')).toEqual({
    path: 'D:/project/README.md',
    line: 10,
  })
  expect(localFileTarget('file:///repo/%E7%A4%BA%E4%BE%8B%20%23%3F%2520.txt#L4', '/repo/')).toEqual({
    path: '/repo/示例 #?%20.txt',
    line: 4,
  })
  expect(localFileTarget('file:///repo/doc.md', '/repo')).toEqual({ path: '/repo/doc.md' })
})

it.each([
  'https://example.org/repo/f',
  'file://server/repo/f',
  'file:////server/repo/f',
  'file://localhost/repo/f',
  'file:///repo-copy/f',
  'file:///Repo/f',
  'file:///repo/../other/f',
  'file:///repo/%2e%2E/f',
  'file:///repo/a%2Fb',
  'file:///repo/a%5Cb',
  'file:///repo/a%00b',
  'file:///repo/doc%GG',
  'file:///repo/doc?key=value',
  'file:///repo/doc#section',
  'file:///repo/doc#L0',
  'file:///repo/doc#L10-L9',
  'file:///repo/doc#L9007199254740992',
])('rejects ambiguous or out-of-scope targets: %s', (href) => {
  expect(localFileTarget(href, '/repo')).toBeUndefined()
})

it('keeps a literal backslash in a POSIX directory distinct from a separator', () => {
  expect(localFileTarget('file:///tmp/client/notes/readme.md', '/tmp/client\\notes')).toBeUndefined()
})

it('rejects a missing local directory, UNC roots and ambiguous Windows paths', () => {
  expect(localFileTarget('file:///project/f', undefined)).toBeUndefined()
  expect(localFileTarget('file:///server/share/f', '\\\\server\\share')).toBeUndefined()
  for (const file of ['E:/project/f', 'D:/project/a:stream', 'D:/project/..%20/f', 'D:/project/..\\f'])
    expect(localFileTarget('file:///' + file, 'D:\\project')).toBeUndefined()
})
