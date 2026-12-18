import { expect, it } from 'vitest'
import { AgentIcon, profileIcon } from '../../../src/client/ui/AgentIcon.ts'
import sources from '../../../assets/agent-icons/sources.json' with { type: 'json' }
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

it('uses the same local artwork for aliases declared in the source list', () => {
  for (const [id, source] of Object.entries(sources)) {
    if ('aliasOf' in source) expect(AgentIcon({ id }).props).toEqual(AgentIcon({ id: source.aliasOf }).props)
  }
})

it('packages only static SVGs with local paint references or small inline PNGs', () => {
  for (const [id, svg] of Object.entries(artwork)) {
    if (svg.startsWith('data:image/png;base64,')) {
      const bytes = Buffer.from(svg.split(',')[1]!, 'base64')
      expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      expect(bytes.readUInt32BE(16)).toBe(bytes.readUInt32BE(20))
      expect(bytes.readUInt32BE(16)).toBeLessThanOrEqual(192)
      expect(AgentIcon({ id }).props).toMatchObject({ 'data-acp-agent-icon': id, src: svg, alt: '' })
      continue
    }
    expect(svg, id).toMatch(/^<svg\b/)
    expect(svg, id).not.toMatch(
      /<(!|\?|script|style|image|use|foreignObject|animate|set\b)|\bon\w+\s*=|href\s*=|url\((?!#)/i,
    )
    expect(AgentIcon({ id }).props).toMatchObject({ 'data-acp-agent-icon': id })
  }
})
