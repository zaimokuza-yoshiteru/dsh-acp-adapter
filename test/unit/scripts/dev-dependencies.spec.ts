import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  verifyDevelopmentInstall,
  verifyMcpDependencies,
  verifySourceVersions,
} from '../../../scripts/verify-dev-dependencies.ts'

const target = '0.2.2-rc.3'
const entry = '@deepseek-ai/dsh-fixture-entry'
const consumer = '@deepseek-ai/dsh-fixture-consumer'
const peer = '@deepseek-ai/dsh-fixture-error'
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function manifest(directory: string, value: object) {
  const path = join(directory, 'package.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}
function fixture(optional = false) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-installed-peers-'))
  roots.push(root)
  const modules = join(root, 'node_modules')
  const direct = join(modules, entry)
  const indirect = join(direct, 'node_modules', consumer)
  manifest(root, { devDependencies: { [entry]: target, ...(optional ? {} : { [peer]: target }) } })
  manifest(direct, { name: entry, version: target, dependencies: { [consumer]: target } })
  manifest(indirect, {
    name: consumer,
    version: target,
    peerDependencies: { [peer]: target },
    ...(optional ? { peerDependenciesMeta: { [peer]: { optional: true } } } : {}),
  })
  if (!optional) manifest(join(modules, peer), { name: peer, version: target })
  return { root, privatePeer: join(indirect, 'node_modules', peer) }
}

it('also verifies the runtime SDK used in development against the exact published pin', () => {
  const { root } = fixture()
  const sdk = '@agentclientprotocol/sdk'
  const write = (version: string) =>
    manifest(root, { devDependencies: { [entry]: target, [peer]: target }, dependencies: { [sdk]: version } })
  manifest(join(root, 'node_modules', sdk), { name: sdk, version: '2.13.2' })
  write('2.13.1')
  expect(() => verifyDevelopmentInstall(root, target)).toThrow('resolved @agentclientprotocol/sdk@2.13.2')
  write('^2.13.2')
  expect(() => verifyDevelopmentInstall(root, target)).toThrow('must pin')
  write('2.13.2')
  expect(verifyDevelopmentInstall(root, target)).toBe(3)
})

it('allows missing transport pins only for a spec that resolves to an older release', () => {
  const { root } = fixture()
  const current = '0.4.0-rc.1.4'
  const install = (version: string, dependencies = {}) => manifest(root, { name: 'adapter', version, dependencies })
  install('0.4.0-rc.1.3')
  verifyMcpDependencies(root, current)
  expect(() => verifyMcpDependencies(root)).toThrow('expected a direct pin')
  install('0.4.0-rc.1.3', { hono: '4.13.28' })
  expect(() => verifyMcpDependencies(root, current)).toThrow('expected a direct pin')
  for (const version of [current, current + '+build', '0.4.0-rc.1.10', '0.4.0', 'invalid']) {
    install(version)
    expect(() => verifyMcpDependencies(root, current)).toThrow()
  }
})

function mcpFixture() {
  const { root } = fixture()
  const modules = join(root, 'node_modules')
  const plugin = join(modules, 'adapter')
  const client = '@modelcontextprotocol/client'
  const node = '@modelcontextprotocol/node'
  const pins = { 'cross-spawn': '7.1.2', hono: '4.13.28', '@hono/node-server': '2.2.0' }
  const packages = {
    ...pins,
    [client]: '2.5.0',
    [node]: '2.1.2',
    '@modelcontextprotocol/server': '2.5.0',
    '@agentclientprotocol/sdk': '2.13.2',
  }
  for (const [name, version] of Object.entries(packages)) manifest(join(modules, name), { name, version })
  manifest(plugin, { name: 'adapter', version: '0.4.0-rc.1.4', dependencies: packages })
  return { modules, plugin, pins, packages, node }
}

it('checks MCP transport dependencies at the consumer even with a correct top-level version', () => {
  const { modules, plugin, pins, node } = mcpFixture()
  manifest(join(modules, 'another-plugin/node_modules/hono'), { name: 'hono', version: '4.13.7' })
  verifyMcpDependencies(plugin)
  const privateHono = join(modules, '@hono/node-server/node_modules/hono')
  manifest(privateHono, { name: 'hono', version: '4.13.7' })
  expect(() => verifyMcpDependencies(plugin, '0.4.0-rc.1.5')).toThrow('@hono/node-server resolves hono@4.13.7')
  manifest(privateHono, { name: 'hono', version: pins.hono })
  manifest(join(modules, node, 'node_modules/hono'), { name: 'hono', version: '4.13.7' })
  expect(() => verifyMcpDependencies(plugin)).toThrow(`${node} resolves hono@4.13.7`)
})

it.each(['@modelcontextprotocol/node', '@agentclientprotocol/sdk'] as const)(
  'rejects an incompatible MCP server peer used by %s',
  (name) => {
    const { modules, plugin, packages } = mcpFixture()
    const server = '@modelcontextprotocol/server'
    const sdk = join(modules, name)
    const optional = name === '@agentclientprotocol/sdk'
    manifest(sdk, {
      name,
      version: packages[name],
      peerDependencies: { [server]: '^2.4.0' },
      peerDependenciesMeta: { [server]: { optional } },
    })
    verifyMcpDependencies(plugin)
    manifest(join(sdk, 'node_modules', server), { name: server, version: '2.2.0' })
    expect(() => verifyMcpDependencies(plugin)).toThrow(`${name} requires ${server}@^2.4.0, resolved 2.2.0`)
  },
)

it('rejects a consumer resolving its own stale peer even when the root has the exact target', () => {
  const { root, privatePeer } = fixture()
  expect(verifyDevelopmentInstall(root, target)).toBe(2)
  manifest(privatePeer, { name: peer, version: '0.2.2-rc.2' })
  expect(() => verifyDevelopmentInstall(root, target)).toThrow(
    `${consumer} requires ${peer}@${target}, resolved ${peer}@0.2.2-rc.2`,
  )
})

it('allows an absent optional peer and checks its installed version when present', () => {
  const { root, privatePeer } = fixture(true)
  expect(verifyDevelopmentInstall(root, target)).toBe(1)
  manifest(privatePeer, { name: peer, version: '0.2.2-rc.2' })
  expect(() => verifyDevelopmentInstall(root, target)).toThrow('0.2.2-rc.2')
})

it('identifies the consumer that cannot resolve a required transitive peer', () => {
  const { root } = fixture()
  rmSync(join(root, 'node_modules', peer), { recursive: true })
  expect(() => verifyDevelopmentInstall(root, target)).toThrow(`${consumer} requires missing ${peer}@${target}`)
})

it('checks framework ranges and the exact installed pins from the Loader consumer', () => {
  const { root } = fixture()
  const modules = join(root, 'node_modules')
  const loader = '@deepseek-ai/cordis-plugin-loader'
  const cordis = '@deepseek-ai/cordis'
  const schema = '@deepseek-ai/schemastery'
  const pins = { [entry]: target, [loader]: '1.2.0-alpha.2', [cordis]: '4.2.0-alpha.2', [schema]: '3.20.0-alpha.2' }
  manifest(root, { devDependencies: pins })
  manifest(join(modules, entry), { name: entry, version: target, dependencies: { [loader]: '~1.2.0-alpha.2' } })
  manifest(join(modules, loader), {
    name: loader,
    version: pins[loader],
    dependencies: { [schema]: '~3.20.0-alpha.2' },
    peerDependencies: { [cordis]: '~4.2.0-alpha.1' },
  })
  for (const name of [cordis, schema] as const) manifest(join(modules, name), { name, version: pins[name] })
  expect(verifyDevelopmentInstall(root, target)).toBe(4)

  const privateModules = join(modules, loader, 'node_modules')
  manifest(join(privateModules, cordis), { name: cordis, version: '4.1.0' })
  expect(() => verifyDevelopmentInstall(root, target)).toThrow(`${loader} requires ${cordis}@~4.2.0-alpha.1`)
  manifest(join(privateModules, cordis), { name: cordis, version: pins[cordis] })
  manifest(join(privateModules, schema), { name: schema, version: '3.20.0-alpha.3' })
  expect(() => verifyDevelopmentInstall(root, target)).toThrow(`expected shared version ${pins[schema]}`)
})

it('rejects divergent compatible versions of a framework plugin without a root pin', () => {
  const { root } = fixture()
  const modules = join(root, 'node_modules')
  const include = '@deepseek-ai/cordis-plugin-include'
  const declaration = { [include]: '~1.2.0-alpha.2' }
  manifest(root, { devDependencies: { [entry]: target, [consumer]: target } })
  manifest(join(modules, entry), { name: entry, version: target, dependencies: declaration })
  manifest(join(modules, consumer), { name: consumer, version: target, peerDependencies: declaration })
  manifest(join(modules, include), { name: include, version: '1.2.0-alpha.2' })
  expect(verifyDevelopmentInstall(root, target)).toBe(2)
  manifest(join(modules, consumer, 'node_modules', include), { name: include, version: '1.2.0-alpha.3' })
  expect(() => verifyDevelopmentInstall(root, target)).toThrow(`${consumer} resolves ${include}@1.2.0-alpha.3`)
})

it('compares transitive DSH packages and independently versioned Cordis against the checkout', () => {
  const framework = '@deepseek-ai/cordis'
  const host = `${entry}@${target}`
  const cordis = `${framework}@4.3.1`
  const locked = [host, cordis, '@deepseek-ai/libreoffice@1.0.0']
  const sources = new Map([
    [entry, target],
    [framework, '4.3.1'],
  ])
  expect(verifySourceVersions(locked, sources)).toBe(2)
  expect(() => verifySourceVersions([...locked, `${entry}@0.1.0`], sources)).toThrow('0.1.0')
  expect(() => verifySourceVersions([...locked, `${consumer}@${target}`], sources)).toThrow('no matching package')
  expect(() => verifySourceVersions([host], sources)).toThrow('both')
})
