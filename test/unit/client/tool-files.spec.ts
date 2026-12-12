import type { ReactElement, ReactNode } from 'react'
import { expect, it } from 'vitest'
import { AcpToolFiles, acpToolFilesDefinition as definition } from '../../../src/client/ui/AcpToolFiles.ts'
import { toolFilesRecord, type ToolFiles } from '../../../src/contract/tool-files.ts'

const record = (files: string[]) => ({ type: toolFilesRecord, data: { turn: 7, files }, ignorable: true })
function update(state: ToolFiles | null, event: unknown) {
  return definition.update({ state } as never, { event } as never)
}

it('only admits bounded relative display labels from ignorable records', () => {
  const handlers = definition.match
  if (typeof handlers === 'function') throw new Error('Missing event handlers')
  const match = handlers[toolFilesRecord]!
  expect(match(record(['src/sample.ts']) as never)).toEqual({ id: '7', role: 'start' })
  for (const file of [
    '/etc/file',
    '..',
    '../file',
    'C:\\work\\sample.ts',
    'https://example.org',
    'a\nb',
    'sk-' + 'A'.repeat(24),
  ])
    expect(match(record([file]) as never)).toBeNull()
  expect(match({ ...record(['src/file']), ignorable: false } as never)).toBeNull()
  expect(match(record(Array(33).fill('sample.ts')) as never)).toBeNull()
})

it('merges only one turn, prevents duplicate rows and yields to the native workspace summary in either order', () => {
  const event = record(['src/file.ts'])
  const start = definition.start({} as never, { event } as never, {} as never)
  expect(start).toEqual(event.data)
  expect(update(start, event)).toBe(start)
  const state = update(start, record(['src/file.ts', 'test/file.ts']))
  expect(state).toEqual({ turn: 7, files: ['src/file.ts', 'test/file.ts'] })
  const context = { state } as never
  const data = definition.buildLocationData!(context, 'turn', null)
  expect(data).toEqual({ kind: 'turn', key: 'acp-tool-files', turn: 7, value: state })
  expect(definition.buildLocationData!(context, 'turn', data)).toBe(data)
  expect(definition.buildLocationData!(context, 'step', null)).toBeNull()
  const native = { type: 'workspace/changes', data: { turn: 7 } }
  expect(update(state, native)).toBeNull()
  expect(update(definition.start({} as never, { event: native } as never, {} as never), event)).toBeNull()
  const truncated = update(state, record(Array.from({ length: 32 }, (_, i) => String(i))))
  expect(truncated?.truncated).toBe(true)
  expect(truncated?.files).toHaveLength(32)
})

it('honors the shared Coding Tools switch and has no file opening action', () => {
  const data = record(['src/file.ts']).data
  const render = (enabled: boolean) => {
    const element = AcpToolFiles({
      turn: { data: new Map([['acp-tool-files', data]]) },
      t: (id: string, params: { file: string }) => id + ' ' + params.file,
      useShowCodeDiff: () => enabled,
    } as never) as ReactElement
    return (element.type as (props: unknown) => ReactNode)(element.props)
  }
  expect(render(false)).toBeNull()
  const card = render(true) as ReactElement<{ children: ReactElement<{ title: string; expandable: boolean }> }>
  expect(card.props.children.props).toMatchObject({ title: 'activity.fileChange src/file.ts', expandable: false })
  expect(card.props.children.props).not.toHaveProperty('onOpenFile')
})
