import { expect, it } from 'vitest'
import { hasActiveTree, hasEmptyReport } from '../../../src/client/ui/timeline.ts'

it('requires the active tree rendered by the native Timeline dock', () => {
  const trees = [{ id: 'a', tasks: [] }]
  expect(hasActiveTree({ trees, activeTreeId: 'a' })).toBe(true)
  for (const view of [
    undefined,
    null,
    { trees },
    { trees, activeTreeId: 'removed' },
    { trees: [null], activeTreeId: 'a' },
  ])
    expect(hasActiveTree(view)).toBe(false)
})

it('explains only base reports with work time but no counted calls', () => {
  const empty = { level: 0, source: 'no-activity', toolCount: 0, workMs: 60000 }
  expect(hasEmptyReport({ reports: [empty] })).toBe(true)
  expect(hasEmptyReport(undefined)).toBe(false)
  expect(
    hasEmptyReport({
      reports: [
        null,
        { ...empty, level: 1 },
        { ...empty, workMs: 0 },
        { ...empty, workMs: '60000' },
        { ...empty, source: 'model' },
        { ...empty, toolCount: 1 },
      ],
    }),
  ).toBe(false)
})
