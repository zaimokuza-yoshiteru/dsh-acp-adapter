import { afterEach, expect, it, vi } from 'vitest'
import { auditRegistryIcons, validateIconSources } from '../../../scripts/agent-icons.ts'
import icons from '../../../assets/agent-icons/icons.json' with { type: 'json' }
import sources from '../../../assets/agent-icons/sources.json' with { type: 'json' }

afterEach(() => vi.unstubAllGlobals())

it('requires a reviewed digest for every packaged icon and resolves aliases locally', () => {
  validateIconSources()
  expect(() => validateIconSources({ ...icons, devin: icons.cline })).toThrow(/Unreviewed.*devin/)
  expect(() => validateIconSources({ ...icons, extra: icons.devin })).toThrow(/provenance.*extra/)
  expect(() => validateIconSources({ ...icons, kimchi: icons.kimchi + '!' })).toThrow(/Invalid PNG encoding/)
  expect(() => validateIconSources(icons, { ...sources, kimi: { ...sources.kimi, aliasOf: 'unknown' } })).toThrow(
    /alias/,
  )
})

it('checks each ACP ID independently and only hashes bounded responses from the fixed CDN', async () => {
  const base = 'https://cdn.agentclientprotocol.com/registry/v1/latest/'
  const request = vi.fn(async (url: string, _options: RequestInit) => {
    if (url.endsWith('devin.svg')) throw new Error('offline')
    if (url.endsWith('kimchi.svg')) return new Response('x'.repeat(65537))
    return new Response('<svg/>')
  })
  vi.stubGlobal('fetch', request)
  const agents = ['opencode', 'opencode-v2', 'kimchi', 'devin', 'constructor', 'gemini'].map((id) => ({
    id,
    icon: id === 'gemini' ? 'https://example.invalid/icon.svg' : base + id + '.svg',
  }))
  const report = await auditRegistryIcons(agents, true)
  expect(await auditRegistryIcons(agents, true, report.hashes)).toEqual(report)
  expect(request).toHaveBeenCalledTimes(4)
  for (const [url, options] of request.mock.calls) {
    expect(url.startsWith(base)).toBe(true)
    expect(options.redirect).toBe('error')
  }
  expect(report.review).toMatchObject({
    opencode: 'changed artwork',
    'opencode-v2': 'changed artwork',
    kimchi: 'unavailable',
    devin: 'unavailable',
    constructor: 'no reviewed icon',
    gemini: 'unexpected icon URL',
    cline: 'absent from catalog',
  })
  expect(Object.keys(report.hashes).sort()).toEqual(['opencode', 'opencode-v2'])
})

it('keeps unresolved brands on their existing marks without any offline network requests', async () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  const agents = ['devin', 'nova'].map((id) => ({
    id,
    icon: 'https://cdn.agentclientprotocol.com/registry/v1/latest/' + id + '.svg',
  }))
  const offline = await auditRegistryIcons(agents, false)
  expect(offline.hashes).toEqual({})
  const frozen = await auditRegistryIcons(agents, true, {
    devin: sources.devin.registrySha256,
    nova: sources.nova.registrySha256,
  })
  expect(request).not.toHaveBeenCalled()
  expect(frozen.unconfirmed).toEqual(['nova'])
  expect(frozen.review).not.toHaveProperty('nova')
  expect(frozen.review).not.toHaveProperty('devin')
})
