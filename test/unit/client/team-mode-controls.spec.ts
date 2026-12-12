import { expect, it } from 'vitest'
import { teamActionSummary } from '../../../src/client/ui/team-action-summary.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'
import { teamModeLabel, teamModeChoices } from '../../../src/contract/session-modes.ts'
import type { AcpAgentSessionSnapshotView } from '../../../src/client/data/acp-remote.ts'
const snapshot = (patch: Partial<AcpAgentSessionSnapshotView> = {}): AcpAgentSessionSnapshotView => ({
  sessionId: 'a',
  profileId: 'devin',
  freshness: 'live',
  editable: true,
  configOptions: null,
  modes: [
    { id: 'code', name: 'Code' },
    { id: 'plan', name: 'Plan' },
  ],
  currentModeId: 'code',
  contextUsage: null,
  note: null,
  ...patch,
})
it('limits the menu to canonical modes, without model, reasoning or unrelated settings', () => {
  const choices = teamModeChoices(
    snapshot({
      configOptions: [
        { id: 'model', type: 'select', name: 'Model', currentValue: 'm', options: [{ value: 'm', name: 'Model' }] },
        {
          id: 'custom-mode',
          category: 'mode',
          type: 'select',
          name: 'Session Mode',
          currentValue: 'code',
          options: [{ value: 'plan', name: 'Plan' }],
        },
      ],
    }),
  )
  expect(choices).toEqual([
    {
      id: 'plan',
      name: 'Plan',
      label: 'Session Mode: Plan',
      current: false,
      write: { kind: 'config', id: 'custom-mode', value: 'plan' },
    },
  ])
})
it('uses the legacy member mode RPC when a separate setting named mode is categorized as a model', () => {
  const view = snapshot({
    configOptions: [
      {
        type: 'select',
        category: 'model',
        id: 'mode',
        name: 'Model',
        currentValue: 'small',
        options: [{ value: 'small', name: 'Small' }],
      },
    ],
  })
  expect(teamModeLabel(view, 'Unknown')).toBe('Code')
  expect(teamModeChoices(view).map(({ write }) => write)).toEqual([
    { kind: 'mode', id: 'code' },
    { kind: 'mode', id: 'plan' },
  ])
})
it('labels pending modes first while preserving confirmed values outside the advertised roster', () => {
  expect(teamModeLabel(snapshot({ pendingModeId: 'plan' }), 'Unknown')).toBe('Plan')
  expect(teamModeLabel(snapshot({ pendingModeId: 'removed' }), 'Unknown')).toBe('Code')
  expect(teamModeLabel(snapshot({ currentModeId: 'confirmed', modes: [] }), 'Unknown')).toBe('confirmed')
  expect(
    teamModeLabel(
      snapshot({
        configOptions: [{ id: 'mode', type: 'select', name: 'Mode', currentValue: 'confirmed', options: [] }],
        modes: null,
        currentModeId: null,
      }),
      'Unknown',
    ),
  ).toBe('confirmed')
})
it.each([
  [{ accepted: 1, skipped: 0, failed: 0 }, 'Interrupt requested for 1 member.', '已向 1 位成员发送中断请求。'],
  [
    { accepted: 1, skipped: 2, failed: 1 },
    'Interrupt requested for 1 member. 2 skipped. 1 failed.',
    '已向 1 位成员发送中断请求。 已跳过 2 位。 1 位操作失败。',
  ],
  [{ accepted: 0, skipped: 1, failed: 0 }, '1 skipped.', '已跳过 1 位。'],
  [{ accepted: 0, skipped: 0, failed: 0 }, 'No members needed changes.', '没有需要处理的成员。'],
] as const)('reports affected members without zero counts for %j', (result, english, chinese) => {
  for (const [dictionary, expected] of [
    [en, english],
    [zh, chinese],
  ] as const)
    expect(teamActionSummary((key, args) => dictionary[key].replace('{count}', String(args?.count)), result)).toBe(
      expected,
    )
})
