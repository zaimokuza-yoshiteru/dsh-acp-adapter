import { expect, it } from 'vitest'
import { AgentIcon, profileIcon } from '../../../src/client/ui/AgentIcon.ts'
import artwork from '../../../assets/agent-icons/icons.json' with { type: 'json' }

function renderProfile(id: string, config: Parameters<typeof profileIcon>[1]) {
  return AgentIcon(profileIcon(id, config).props)
}

it('keeps the Agent identity across renames, runtime aliases and duplicate model names', () => {
  for (const [id, key] of [
    ['devin', 'devin'],
    ['codex', 'codex-acp'],
    ['claude', 'claude-acp'],
    ['opencode-v2', 'opencode'],
  ] as const)
    expect(renderProfile(id, {}).props).toMatchObject({ 'data-acp-agent-icon': key, 'aria-hidden': true })
  const profile = { runtime: 'antigravity' as const, name: 'Renamed', env: { TOKEN: 'private' }, command: 'private' }
  expect(renderProfile('work', profile).props).toMatchObject({
    'data-acp-agent-icon': 'antigravity-acp',
    alt: '',
  })
  expect(JSON.stringify(profileIcon('work', profile))).not.toContain('private')
  expect(renderProfile('work', { catalogId: 'codebuddy-code' }).props).toMatchObject({
    'data-acp-agent-icon': 'codebuddy-code',
  })
  expect(renderProfile('work', { catalogId: 'opencode' }).props).toMatchObject({
    style: { backgroundColor: 'currentColor', mask: expect.stringContaining('data:image/svg+xml,') },
  })
})

it('never guesses a brand from a missing or restricted profile with a built-in name', () => {
  expect(renderProfile('devin', { runtime: 'codex' }).props).toMatchObject({ 'data-acp-agent-icon': 'codex-acp' })
  expect(renderProfile('devin', undefined).props).toMatchObject({ 'data-acp-agent-icon': 'custom' })
})

it('falls back for unknown ids, hostile keys and external sources', () => {
  for (const key of ['constructor', '__proto__', 'new-agent', 'https://example.invalid/icon.svg']) {
    const { props } = renderProfile('devin', { catalogId: key })
    expect(props).toMatchObject({ 'data-acp-agent-icon': 'custom', 'aria-hidden': true })
    expect(props).not.toHaveProperty('src')
  }
})

it('packages static SVGs with only local paint references', () => {
  for (const [id, svg] of Object.entries(artwork)) {
    expect(svg, id).toMatch(/^<svg\b/)
    expect(svg, id).not.toMatch(
      /<(!|\?|script|style|image|use|foreignObject|animate|set\b)|\bon\w+\s*=|href\s*=|url\((?!#)/i,
    )
    expect(AgentIcon({ id }).props).toMatchObject({ 'data-acp-agent-icon': id })
  }
})
