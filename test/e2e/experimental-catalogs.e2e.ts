import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import type { OptionalToolRecord } from '../mock-agent/optional-tools-turn.ts'
import { callResult, launchOptionalToolWorld } from './optional-tool-world.ts'
import { required } from './required.ts'
import { optionalBundleName } from './scaffold.ts'

function directory(records: OptionalToolRecord[]) {
  return required(records.find((record) => record.kind === 'directory'))
}

it('replaces the DSH badge catalog on enable and disable independently of a same-named ACP command', async () => {
  const world = await launchOptionalToolWorld(['badge-skill-bundle'])
  try {
    const owner = await world.create()
    const service = world.ctx.get('dshAcp') as AcpRemoteService
    const name = 'dsh-badge'
    const load = async (label: string, enabled: boolean) => {
      const records = await world.run(owner, {
        label,
        nativeCommand: name,
        calls: [{ name: 'skill', arguments: { name }, directMcp: true }],
      })
      expect(directory(records).catalogIncludesCommand).toBe(enabled)
      expect((await service.agentSessionSnapshot(owner.id)).nativeCommands?.commands).toContainEqual(
        expect.objectContaining({ name, description: 'Agent command' }),
      )
      const result = callResult(records, 'skill')
      expect(result.isError).toBe(!enabled)
      if (enabled) {
        expect(result.text).toContain('<skill_content name="dsh-badge">')
        expect(result.text).toContain('dsh-badge.png')
      } else {
        expect(result.text).toContain('unknown or no longer available')
        expect(result.text).not.toContain('dsh-badge.png')
      }
    }
    await load('badge-initial', true)
    for (const enabled of [false, true]) {
      const changed = await world.ctx.pluginManager.setBundleEnabled(optionalBundleName('badge-skill-bundle'), enabled)
      expect(changed.application).toBe('applied')
      await load(enabled ? 'badge-restored' : 'badge-disabled', enabled)
    }
  } finally {
    await world.close()
  }
})

it('keeps custom plugin indexes read-only and Creator-scoped across source and bundle changes', async () => {
  const world = await launchOptionalToolWorld(['plugin-market-bundle'])
  // No package operations. DSH reads only this disposable loopback index.
  const hits: string[] = []
  const server = createServer((request, response) => {
    hits.push(request.url ?? '')
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(
      JSON.stringify({
        format: 1,
        title: 'Local index',
        plugins: [
          {
            name: 'catalog-fixture',
            versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm' } }],
          },
        ],
      }),
    )
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Loopback fixture is unavailable')
    const target = `http://127.0.0.1:${address.port}/index.json`
    const market: { setIndexes(urls: string[]): Promise<void> } = world.ctx.get('pluginMarket', false)
    await market.setIndexes([target])
    await expect(market.setIndexes([target, target])).rejects.toThrow('Index source listed twice')
    const standard = await world.create()
    const name = 'plugin_market'
    expect(directory(await world.run(standard, { label: 'standard-index', calls: [] })).names).not.toContain(name)
    const { sessionId } = await world.ctx.sessionController.create({ cwd: world.workspaceCwd, agentPreset: 'cordis' })
    const resolved = await world.ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw new Error(resolved.error.message)
    const creator = resolved.agent
    const query = async (label: string, args: Record<string, string>) =>
      callResult(await world.run(creator, { label, calls: [{ name, arguments: args, directMcp: true }] }), name)
    const indexes = await query('active-index', { action: 'list_indexes' })
    expect(JSON.parse(indexes.text).indexes).toEqual([expect.objectContaining({ url: target })])
    expect(hits).toEqual([])
    const browse = { action: 'list_plugins', target }
    expect((await query('unlisted-index', { ...browse, target: target + '.other' })).isError).toBe(true)
    expect((await query('attempt-change', { action: 'set_indexes', target })).isError).toBe(true)
    expect(hits).toEqual([])
    const listing = await query('browse-index', browse)
    expect(JSON.parse(listing.text)).toMatchObject({
      index: 'Local index',
      entries: [{ name: 'catalog-fixture', defaultVersion: { version: '1.0.0' } }],
    })
    await market.setIndexes([])
    expect((await query('revoked-index', browse)).isError).toBe(true)
    expect(hits).toEqual(['/index.json'])
    const bundle = optionalBundleName('plugin-market-bundle')
    expect((await world.ctx.pluginManager.setBundleEnabled(bundle, false)).application).toBe('applied')
    const disabled = await world.run(creator, { label: 'disabled-index', calls: [] })
    expect(directory(disabled).names).not.toContain(name)
    expect((await world.ctx.pluginManager.setBundleEnabled(bundle, true)).application).toBe('applied')
    const restored = await query('restored-index', { action: 'list_indexes' })
    expect(JSON.parse(restored.text)).toEqual({ indexes: [] })
    expect(world.nativeCalls.some((call) => call.name === 'plugin_manager')).toBe(false)
  } finally {
    server.close()
    await world.close()
  }
})
