import { describe, expect, it } from 'vitest'
import {
  agentControlFooter,
  bypassChoice,
  expandedAgentControlGroups,
  agentControlLabel,
  agentControlMenuGroups,
  agentControlSummary,
  showAgentToggleName,
  formatContextTokenCount,
  lastSuccessfulModelChoice,
  primaryAgentControlGroup,
  firstTurnIntentKey,
} from '../../../src/client/ui/agent-session-controls.ts'
import type { AcpAgentSessionSnapshotView } from '../../../src/client/data/acp-remote.ts'
import { createComposerReview } from '../../../src/client/data/stores/composer-review.ts'
import { ApprovalReviewBadge } from '../../../src/client/ui/ApprovalReviewBadge.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'
import {
  beginFirstTurnIntent,
  confirmsFirstTurnIntent,
  finishFirstTurnIntent,
  readFirstTurnIntent,
} from '../../../src/client/data/first-turn-intent.ts'

const t = (key: string, params?: Record<string, unknown>): string => `${key}:${JSON.stringify(params ?? {})}`
const snapshot = (overrides: Partial<AcpAgentSessionSnapshotView> = {}): AcpAgentSessionSnapshotView => ({
  sessionId: 's',
  profileId: 'claude',
  freshness: 'live',
  editable: true,
  configOptions: null,
  modes: [{ id: 'plan', name: 'Plan' }],
  currentModeId: 'plan',
  contextUsage: null,
  note: null,
  ...overrides,
})

describe('ACP Agent control presentation', () => {
  it.each(['permission_mode', 'approval-mode', 'permissionMode', 'approvalMode'])(
    'preserves bypass warnings for uncategorized %s choices',
    (id) => {
      const option = {
        type: 'select' as const,
        id,
        name: 'Permissions',
        currentValue: 'bypassPermissions',
        options: [
          { value: 'bypassPermissions', name: 'Always allow' },
          { value: 'default', name: 'Bypass' },
        ],
      }
      const groups = agentControlMenuGroups(snapshot({ configOptions: [option] }), t)
      const primary = primaryAgentControlGroup(groups)!
      expect(primary.id).toBe('config:' + id)
      expect(bypassChoice(primary, primary.choices[0])).toBe(true)
      expect(bypassChoice(primary, primary.choices[1])).toBe(false)
      expect(bypassChoice({ ...primary, id: 'config:network' }, primary.choices[0])).toBe(false)
    },
  )

  it('shows the selected secondary value, follows Agent resets and never borrows another model’s speed', () => {
    const model = {
      type: 'select' as const,
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: 'luna',
      options: [],
    }
    const speed = {
      type: 'select' as const,
      id: 'speed',
      name: 'Speed',
      category: 'model_config',
      currentValue: 'fast',
      options: [
        { value: 'standard', name: 'Standard' },
        { value: 'fast', name: 'Fast' },
      ],
    }
    const input = snapshot({ configOptions: [model, speed] })
    const summarize = (value: AcpAgentSessionSnapshotView, target = 'luna') => {
      const groups = agentControlMenuGroups(value, t, target)
      return agentControlSummary(groups, primaryAgentControlGroup(groups), [], 'config:speed')
    }
    expect(summarize(input)).toMatchObject({ visible: { current: 'Fast' }, details: ['Speed · Fast'], more: 0 })
    expect(summarize(input, 'flash').visible).toBeUndefined()
    expect(
      summarize({ ...input, configOptions: [model, { ...speed, currentValue: 'standard' }] }).visible?.current,
    ).toBe('Standard')
    expect(summarize({ ...input, configOptions: [model] }).visible).toBeUndefined()
    const groups = agentControlMenuGroups(input, t, 'luna')
    const primary = primaryAgentControlGroup(groups)
    expect(showAgentToggleName(groups.find(({ id }) => id === 'config:speed')!)).toBe(false)
    const fast = agentControlMenuGroups(
      snapshot({
        configOptions: [
          {
            ...speed,
            id: 'fast-mode',
            name: 'Fast mode',
            currentValue: 'disabled',
            options: [
              { value: 'enabled', name: 'On' },
              { value: 'disabled', name: 'Off' },
            ],
          },
        ],
      }),
      t,
    ).find(({ id }) => id === 'config:fast-mode')!
    expect(showAgentToggleName(fast)).toBe(true)
    expect(agentControlSummary(groups, primary, expandedAgentControlGroups(groups, primary)).visible).toBeUndefined()
  })

  it.each([
    ['codex', ['collaboration_mode', 'fast-mode']],
    ['claude', ['fast']],
    ['codebuddy', ['sandbox', 'multitask']],
    ['devin', ['speed']],
    ['opencode', []],
    ['antigravity', []],
  ] as const)('keeps %s control groups available in compact mode', (profileId, ids) => {
    const groups = agentControlMenuGroups(
      snapshot({ profileId, configOptions: ids.map((id) => ({ type: 'boolean', id, name: id, currentValue: false })) }),
      (key) => zh[key],
    )
    const summary = agentControlSummary(groups, primaryAgentControlGroup(groups), [], ids[0] && 'config:' + ids[0])
    expect(summary.details).toEqual(ids.map((id) => id + ' · ' + zh.agentControlOff))
    expect(summary.more).toBe(Math.max(0, ids.length - 1))
    expect(summary.visible?.name).toBe(ids[0])
    expect(summary.visible?.current).toBe(ids.length ? zh.agentControlOff : undefined)
  })

  it('expands reported settings without duplicating the primary control or leaving an empty menu', () => {
    const settings = ['mode', 'one', 'two', 'three'].map((id) => ({
      kind: 'config' as const,
      id,
      name: id,
      current: 'on',
      choices: [
        { id, label: 'On', current: true, disabled: false, write: { kind: 'config' as const, id, value: 'on' } },
      ],
    }))
    const [first] = settings
    expect(expandedAgentControlGroups(settings, first).map((group) => group.id)).toEqual(['one', 'two'])
    expect(expandedAgentControlGroups(settings).map((group) => group.id)).toEqual(['mode'])
    expect(expandedAgentControlGroups(settings.slice(0, 1))).toEqual([])
    expect(expandedAgentControlGroups([{ ...first!, choices: [] }, ...settings.slice(1, 2)])).toEqual([])
  })
  it.each([en, zh])('distinguishes unsupported sessions from a temporarily unavailable reviewer', (copy) => {
    for (const [view, label] of [
      [{ state: 'ready', model: 'test' }, copy.reviewBadgeReady],
      [{ state: 'reviewing', model: 'test' }, copy.reviewBadgeReviewing],
      [{ state: 'manual', reason: 'agent' }, copy.reviewBadgeUnsupported],
      [{ state: 'manual', reason: 'claude-opt-in' }, copy.reviewBadgeClaudeOptIn],
      [{ state: 'manual', reason: 'environment' }, copy.reviewBadgeUnsupported],
      [{ state: 'manual', reason: 'reconnect' }, copy.reviewBadgeUnavailable],
      [{ state: 'manual', reason: 'version', version: '2.99.0' }, copy.reviewBadgeUnavailable],
    ] as const) {
      const action = () => {}
      const interactive = ApprovalReviewBadge({ view, t: (key) => copy[key], onOpen: action })
      expect(interactive.props).toMatchObject({
        openOnClick: true,
        children: { props: { 'aria-haspopup': 'dialog', onClick: action } },
      })
      const badge = ApprovalReviewBadge({ view, t: (key) => copy[key] })
      expect(badge.props).toMatchObject({
        label,
        openOnClick: true,
        children: { type: 'button', props: { type: 'button', 'aria-label': label } },
      })
    }
  })

  it('keeps review status with its session when another view of that session changes or unmounts', () => {
    const session = createComposerReview()
    const otherSession = createComposerReview()
    const ready = { state: 'ready', model: 'reviewer' } as const
    const releaseFirst = session.publish('acp-local', ready)
    const releaseSecond = session.publish('acp-other', { state: 'manual', reason: 'agent' })
    expect(otherSession.store.getSnapshot()).toBeNull()
    releaseSecond()
    expect(session.store.getSnapshot()).toEqual({ provider: 'acp-local', view: ready })
    const releaseCurrent = session.publish('acp-local', { state: 'model-unavailable' })
    releaseFirst()
    expect(session.store.getSnapshot()?.view.state).toBe('model-unavailable')
    releaseCurrent()
    expect(session.store.getSnapshot()).toBeNull()
  })

  it('isolates a relay viewer’s pending send to its admitted share on the same mount', () => {
    const sessionId = 'same-session'
    const key = (shareId?: string) =>
      firstTurnIntentKey(
        sessionId,
        'acp-agent',
        'https://relay.example/mount/?shareId=untrusted&token=private',
        shareId ? { basePath: '/mount', shareId, sessionId } : undefined,
      )
    const first = key('first-share')
    const intent = beginFirstTurnIntent(first, 0, { kind: 'mode', id: 'plan' })
    try {
      expect(readFirstTurnIntent(key())).toBeNull()
      expect(first).not.toMatch(/untrusted|private/)
      expect(readFirstTurnIntent(key('other-share'))).toBeNull()
      finishFirstTurnIntent(key('other-share'), intent)
      expect(readFirstTurnIntent(key('first-share'))).toBe(intent)
    } finally {
      finishFirstTurnIntent(first, intent)
    }
  })
  it('keeps pending sends separate across same-origin Host mounts and reuses them on a reconnect', () => {
    const key = (path: string) => firstTurnIntentKey('same-session', 'acp-agent', 'https://dsh.example' + path)
    const source = key('/first/')
    const reconnected = key('/first/index.html?token=private#session')
    const other = key('/second/')
    const intent = beginFirstTurnIntent(source, 0, { kind: 'mode', id: 'plan' })
    try {
      expect(reconnected).toBe(source)
      expect(reconnected).not.toContain('private')
      expect(readFirstTurnIntent(other)).toBeNull()
      finishFirstTurnIntent(other, intent)
      expect(readFirstTurnIntent(reconnected)).toBe(intent)
    } finally {
      finishFirstTurnIntent(source, intent)
    }
  })
  it('reconciles an unknown write only against a newer Host revision with the same intent', () => {
    const key = firstTurnIntentKey('session', 'acp-test')
    const other = firstTurnIntentKey('other', 'acp-test')
    const choice = { kind: 'config' as const, id: 'approval', value: 'ask' }
    const intent = beginFirstTurnIntent(key, 2, choice)
    expect(confirmsFirstTurnIntent(snapshot(), intent)).toBe(false)
    expect(confirmsFirstTurnIntent(snapshot({ firstPromptCommitted: true }), intent)).toBe(true)
    expect(confirmsFirstTurnIntent(snapshot({ freshness: 'stale' }), intent)).toBe(false)
    expect(readFirstTurnIntent(other)).toBeNull()
    expect(confirmsFirstTurnIntent(snapshot({ preselectionRevision: 2, preselected: [choice] }), intent)).toBe(false)
    expect(
      confirmsFirstTurnIntent(
        snapshot({ preselectionRevision: 3, preselected: [{ ...choice, value: 'code' }] }),
        intent,
      ),
    ).toBe(false)
    expect(confirmsFirstTurnIntent(snapshot({ preselectionRevision: 3, preselected: [choice] }), intent)).toBe(true)
    const clear = beginFirstTurnIntent(key, 3, null)
    finishFirstTurnIntent(key, intent)
    expect(readFirstTurnIntent(key)).toBe(clear)
    expect(confirmsFirstTurnIntent(snapshot({ preselectionRevision: 4, preselected: [choice] }), clear)).toBe(false)
    expect(confirmsFirstTurnIntent(snapshot({ preselectionRevision: 4 }), clear)).toBe(true)
    finishFirstTurnIntent(key, clear)
    expect(readFirstTurnIntent(key)).toBeNull()
  })
  it('prefers the Agent permission option to its mode and enables only editable first-turn discovery', () => {
    const permission = {
      type: 'select' as const,
      id: 'approval-mode',
      name: 'Tool approvals',
      currentValue: 'ask',
      options: [
        { value: 'ask', name: 'Ask before use' },
        { value: 'edit', name: 'Allow edits' },
      ],
    }
    const discovery = snapshot({ preselection: true, freshness: 'stale', configOptions: [permission] })
    const primary = primaryAgentControlGroup(agentControlMenuGroups(discovery, t))
    expect(primary?.choices.map((choice) => [choice.label, choice.disabled])).toEqual([
      ['Ask before use', false],
      ['Allow edits', false],
    ])
    expect(agentControlFooter(discovery, t)).toEqual([])
    const stale = snapshot({ freshness: 'stale', editable: false, configOptions: [permission] })
    expect(primaryAgentControlGroup(agentControlMenuGroups(stale, t))?.choices.every((choice) => choice.disabled)).toBe(
      true,
    )
    expect(
      primaryAgentControlGroup(
        agentControlMenuGroups({ ...discovery, configOptions: [{ ...permission, options: [] }] }, t),
      )?.kind,
    ).toBe('mode')
    expect(
      primaryAgentControlGroup(
        agentControlMenuGroups({ ...discovery, modes: null, configOptions: [{ ...permission, id: 'theme' }] }, t),
      ),
    ).toBeUndefined()
  })
  it('retains the advertised legacy modes when a different option uses the id mode', () => {
    const unrelated = [
      { id: 'mode', category: 'model', type: 'select' as const, name: 'Model', currentValue: 'm', options: [] },
      { id: 'mode', category: 'display', type: 'boolean' as const, name: 'Show details', currentValue: false },
    ]
    for (const option of unrelated) {
      const groups = agentControlMenuGroups(snapshot({ configOptions: [option] }), t)
      expect(primaryAgentControlGroup(groups)).toMatchObject({ id: 'mode', current: 'Plan' })
      expect(groups.map((group) => group.kind)).toEqual(option.type === 'boolean' ? ['mode', 'config'] : ['mode'])
    }
  })

  it('enables only exact deferred mode writes and keeps other cold settings read-only', () => {
    const value = snapshot({
      freshness: 'stale',
      editable: false,
      modeWritable: true,
      configOptions: [
        {
          type: 'select',
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          currentValue: 'plan',
          options: [{ value: 'plan', name: 'Auto review' }],
        },
        {
          type: 'select',
          id: 'theme',
          name: 'Theme',
          currentValue: 'plan',
          options: [{ value: 'plan', name: 'Dark' }],
        },
        { type: 'boolean', id: 'flag', name: 'Flag', currentValue: true },
      ],
    })
    const groups = agentControlMenuGroups(value, t)
    expect(groups.map((group) => group.choices.map((choice) => choice.disabled))).toEqual([
      [false],
      [true],
      [true, true],
    ])
    expect(agentControlLabel(value, t)).toBe('agentControlTitle:{} · Auto review')
    expect(
      agentControlMenuGroups({ ...value, modeWritable: false }, t).every((group) =>
        group.choices.every((choice) => choice.disabled),
      ),
    ).toBe(true)
  })

  it('leaves model and reasoning in the native picker, including on old Agent-managed conversations', () => {
    const value = snapshot({
      managedModel: { optionId: 'engine', confirmed: 'large' },
      configOptions: [
        {
          type: 'select',
          id: 'engine',
          name: 'Engine',
          currentValue: 'large',
          options: [{ value: 'large', name: 'Large' }],
        },
        {
          type: 'select',
          id: 'depth',
          category: 'thought_level',
          name: 'Depth',
          currentValue: 'high',
          options: [{ value: 'high', name: 'High' }],
        },
      ],
    })
    for (const dictionary of [en, zh]) {
      const t = (key: keyof typeof zh) => dictionary[key]
      expect(agentControlLabel(value, t)).toBe(`${dictionary.agentControlTitle} · Plan`)
      expect(agentControlMenuGroups(value, t).map(({ kind }) => kind)).toEqual(['mode'])
    }
  })

  it('offers only the previous delivered model for recovery and preserves its capacity warning and unambiguous label', () => {
    const value = snapshot({
      freshness: 'stale',
      editable: false,
      managedModel: {
        optionId: 'engine',
        confirmed: null,
        lastSuccessfulModel: 'flash-free',
        capacityRisks: [{ model: 'flash-free', lastUsed: 16280, targetSize: 12288 }],
      },
      configOptions: [
        {
          type: 'select',
          id: 'engine',
          name: 'Engine',
          currentValue: 'flash',
          options: [
            { value: 'flash-free', name: 'Flash' },
            { value: 'flash', name: 'Flash' },
          ],
        },
      ],
    })
    expect(lastSuccessfulModelChoice(value)).toMatchObject({
      label: 'Flash · flash-free',
      write: { kind: 'config', id: 'engine', value: 'flash-free' },
      current: false,
      disabled: false,
      capacityRisk: { lastUsed: 16280, targetSize: 12288 },
    })
    expect(lastSuccessfulModelChoice({ ...value, configOptions: [] })).toBeUndefined()
    expect(
      lastSuccessfulModelChoice({ ...value, managedModel: { optionId: 'engine', confirmed: 'flash' } }),
    ).toBeUndefined()
  })

  it('labels config-only modes and prefers canonical config updates over a legacy mode snapshot', () => {
    const value = {
      sessionId: 's',
      profileId: 'generic',
      freshness: 'live' as const,
      editable: false,
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          type: 'select' as const,
          currentValue: 'plan',
          options: [{ value: 'plan', name: 'Plan' }],
        },
      ],
      modes: null,
      currentModeId: null,
      contextUsage: null,
      note: null,
    }
    expect(agentControlLabel(value, (key) => key)).toBe('agentControlTitle · Plan')
    expect(
      agentControlLabel({ ...value, modes: [{ id: 'code', name: 'Code' }], currentModeId: 'code' }, (key) => key),
    ).toBe('agentControlTitle · Plan')
  })

  it('shows Agent mode separately from DSH permissions and context/cumulative cost', () => {
    const value = snapshot({
      contextUsage: { used: 12, size: 100, percent: 12, cost: { amount: 0.42, currency: 'USD' } },
    })
    expect(agentControlLabel(value, t)).toBe('agentControlTitle:{} · Plan')
    expect(agentControlFooter(value, t).map((item) => item.text)).toEqual([
      'agentContextUsage:{"used":"0.012k","size":"0.1k","percent":12}',
      'agentSessionCost:{"amount":0.42,"currency":"USD"}',
    ])
  })

  it('localizes adapter-owned boolean and fallback labels while preserving Agent names', () => {
    for (const dictionary of [zh, en]) {
      const translate = (key: keyof typeof zh) => dictionary[key]
      const value = snapshot({
        modes: [],
        currentModeId: null,
        configOptions: [{ type: 'boolean', id: 'flag', name: 'Agent supplied label', currentValue: true }],
      })
      expect(agentControlLabel(value, translate)).toBe(
        `${dictionary.agentControlTitle} · ${dictionary.agentControlDefault}`,
      )
      expect(agentControlMenuGroups(value, translate)[0]).toMatchObject({
        name: 'Agent supplied label',
        current: dictionary.agentControlOn,
      })
      expect(
        agentControlMenuGroups(
          {
            ...value,
            configOptions: [{ type: 'boolean', id: 'flag', name: 'Agent supplied label', currentValue: false }],
          },
          translate,
        )[0],
      ).toMatchObject({ name: 'Agent supplied label', current: dictionary.agentControlOff })
    }
  })

  it('formats ACP context counts with k as the minimum unit and m from one million', () => {
    expect(formatContextTokenCount(0)).toBe('0k')
    expect(formatContextTokenCount(12)).toBe('0.012k')
    expect(formatContextTokenCount(999)).toBe('0.999k')
    expect(formatContextTokenCount(1_000)).toBe('1k')
    expect(formatContextTokenCount(14_259)).toBe('14.3k')
    expect(formatContextTokenCount(999_999)).toBe('1000k')
    expect(formatContextTokenCount(1_000_000)).toBe('1m')
    expect(formatContextTokenCount(1_048_576)).toBe('1m')
    expect(formatContextTokenCount(1_250_000)).toBe('1.3m')
  })

  it('marks stale last-reported state and omits cost when Agent did not report it', () => {
    const value = snapshot({ freshness: 'stale', contextUsage: { used: 1, size: 2, percent: 50, cost: null } })
    expect(agentControlFooter(value, t).map((item) => item.id)).toEqual(['context-usage', 'stale'])
  })

  it('prefers configOptions.mode over the duplicate legacy modes roster', () => {
    const value = snapshot({
      modes: [
        { id: 'accept-edits', name: 'Code' },
        { id: 'ask', name: 'Ask' },
      ],
      currentModeId: 'accept-edits',
      configOptions: [
        {
          type: 'select',
          id: 'mode',
          name: 'Session Mode',
          category: 'mode',
          currentValue: 'accept-edits',
          options: [
            { value: 'accept-edits', name: 'Code' },
            { value: 'ask', name: 'Ask' },
          ],
        },
      ],
    })
    expect(agentControlMenuGroups(value, t).flatMap((group) => group.choices.map((item) => item.id))).toEqual([
      'config:mode:accept-edits',
      'config:mode:ask',
    ])
  })

  it('keeps legacy modes as the fallback when no mode config option exists', () => {
    const value = snapshot({
      modes: [
        { id: 'plan', name: 'Plan' },
        { id: 'ask', name: 'Ask' },
      ],
      configOptions: [],
    })
    expect(agentControlMenuGroups(value, t).flatMap((group) => group.choices.map((item) => item.id))).toEqual([
      'mode:plan',
      'mode:ask',
    ])
  })

  it('keeps independent settings grouped, selected and read-only when stale', () => {
    const groups = agentControlMenuGroups(
      snapshot({
        freshness: 'stale',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'm',
            options: [{ value: 'm', name: 'Model' }],
          },
          {
            id: 'collaboration',
            name: 'Collaboration mode',
            type: 'select',
            currentValue: 'plan',
            options: [
              {
                group: 'work',
                name: 'Work modes',
                options: [{ value: 'plan', name: 'Plan', description: 'Plan before acting' }],
              },
            ],
          },
          { id: 'fast', name: 'Fast mode', type: 'boolean', currentValue: false },
        ],
      }),
      (key) => en[key],
    )
    expect(groups.map((group) => group.name)).toEqual(['Mode', 'Collaboration mode', 'Fast mode'])
    expect(groups[1]?.choices[0]).toMatchObject({
      current: true,
      disabled: true,
      group: 'Work modes',
      description: 'Plan before acting',
    })
    expect(showAgentToggleName(groups[2]!)).toBe(true)
    expect(groups[2]?.choices).toMatchObject([
      { label: 'Off', current: true, write: { kind: 'config', id: 'fast', value: false } },
      { label: 'On', current: false, write: { kind: 'config', id: 'fast', value: true } },
    ])
  })

  it.each([undefined, 'vendor-choice'])(
    'keeps generic model-named controls visible without a known category (%s)',
    (category) => {
      const groups = agentControlMenuGroups(
        snapshot({
          modes: [],
          configOptions: [
            {
              id: 'model',
              name: 'Vendor choice',
              type: 'select',
              ...(category === undefined ? {} : { category }),
              currentValue: 'one',
              options: [
                { value: 'one', name: 'One' },
                { value: 'two', name: 'Two' },
              ],
            },
          ],
        }),
        (key) => en[key],
      )
      expect(groups).toMatchObject([
        {
          name: 'Vendor choice',
          choices: [
            { current: true, disabled: false, write: { kind: 'config', id: 'model', value: 'one' } },
            { current: false, disabled: false, write: { kind: 'config', id: 'model', value: 'two' } },
          ],
        },
      ])
    },
  )
})
