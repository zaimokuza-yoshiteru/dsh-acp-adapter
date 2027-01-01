#!/usr/bin/env node
/** Verify the installed direct packages and the DSH peers their consumers actually load. */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import lt from 'semver/functions/lt.js'
import satisfies from 'semver/functions/satisfies.js'
import { DSH_SOURCE_VERSION } from './dsh-target.ts'

interface InstalledPackage {
  name: string
  version: string
  main?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

const isDsh = (name: string) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')
const isFramework = (name: string) =>
  name === '@deepseek-ai/cordis' ||
  name.startsWith('@deepseek-ai/cordis-plugin-') ||
  name === '@deepseek-ai/schemastery' ||
  name === '@deepseek-ai/cosmokit'

/** Include every locked copy, even when a correct top-level pin hides an old transitive package. */
export function verifySourceVersions(locked: Iterable<string>, sources: ReadonlyMap<string, string>) {
  let host = 0
  let framework = 0
  for (const key of locked) {
    const separator = key.lastIndexOf('@')
    const name = key.slice(0, separator)
    if (isDsh(name)) host++
    else if (isFramework(name)) framework++
    else continue
    const source = sources.get(name)
    if (source !== key.slice(separator + 1)) {
      throw new Error(`pnpm-lock.yaml contains ${key}, but the DSH checkout has ${source ?? 'no matching package'}`)
    }
  }
  if (!host || !framework) throw new Error('Expected both DSH and Cordis packages in pnpm-lock.yaml')
  return host + framework
}

const readPackage = (directory: string): InstalledPackage =>
  JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))

// Not every package exports its manifest. Walk Node's search paths from the
// real importer so a private copy wins even with a hoisted install.
function resolvePackage(consumer: string, name: string) {
  const require = createRequire(join(consumer, 'package.json'))
  for (const base of require.resolve.paths(name) ?? []) {
    const path = join(base, name)
    if (existsSync(join(path, 'package.json'))) return realpathSync(path)
  }
}

/** DSH can retain an older transitive version shared with a second plugin.
 * Check the SDK's own resolution, not the unrelated copies in that profile. */
export function verifyMcpDependencies(root: string, currentVersion?: string) {
  const { version, dependencies: pins = {} } = readPackage(root)
  if (currentVersion !== undefined && lt(version, currentVersion)) {
    // Releases predating the transport pins have none. A partial set is still an error.
    if (!['cross-spawn', 'hono', '@hono/node-server'].some((name) => Object.hasOwn(pins, name))) return
  }
  function check(consumer: string, dependency: string) {
    const dir = resolvePackage(consumer, dependency)
    const actual = dir && readPackage(dir).version
    if (!dir || !pins[dependency] || actual !== pins[dependency])
      throw new Error(
        `${readPackage(consumer).name} resolves ${dependency}@${actual ?? 'missing'}, expected ${pins[dependency] ?? 'a direct pin'}`,
      )
    return dir
  }
  const client = check(root, '@modelcontextprotocol/client')
  const node = check(root, '@modelcontextprotocol/node')
  // pnpm can install a mismatched server peer with only a warning.
  // ACP's server integration is optional, but must be compatible when resolved.
  const server = '@modelcontextprotocol/server'
  for (const name of ['@modelcontextprotocol/node', '@agentclientprotocol/sdk']) {
    if (!pins[name]) continue
    const consumer = name === '@modelcontextprotocol/node' ? node : check(root, name)
    const sdk = readPackage(consumer)
    const range = sdk.peerDependencies?.[server]
    if (!range) continue
    const resolved = resolvePackage(consumer, server)
    if (!resolved && sdk.peerDependenciesMeta?.[server]?.optional) continue
    const actual = resolved && readPackage(resolved).version
    if (!actual || !satisfies(actual, range))
      throw new Error(`${name} requires ${server}@${range}, resolved ${actual ?? 'missing'}`)
  }
  check(client, 'cross-spawn')
  check(node, 'hono')
  // The actual hono/ws importer has its own peer resolution under pnpm.
  check(check(node, '@hono/node-server'), 'hono')
}

/** Check reachable instances from each consumer's real location, including its private peer resolution. */
export function verifyDevelopmentInstall(root: string, target: string): number {
  const installedRoot = realpathSync(join(root, 'node_modules'))
  const { dependencies = {}, devDependencies: dev } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies: Record<string, string>
  }
  const visited = new Set<string>()
  // Published framework edges use ranges. Enforce root pins and require every
  // consumer of a transitive-only framework package to agree on its version.
  const frameworkVersions = new Map(Object.entries(dev).filter(([name]) => isFramework(name)))
  function check(directory: string, name: string, version: string, consumer: string): void {
    const location = realpathSync(directory)
    if (!location.startsWith(installedRoot + sep))
      throw new Error(`${name} resolves outside installed dependencies: ${location}`)
    if (isDsh(name) && version !== target)
      throw new Error(`${consumer} declares ${name}@${version}, expected ${target}`)
    const manifest = readPackage(location)
    const framework = isFramework(name)
    if (manifest.name !== name || !(framework ? satisfies(manifest.version, version) : manifest.version === version))
      throw new Error(`${consumer} requires ${name}@${version}, resolved ${manifest.name}@${manifest.version}`)
    if (framework) {
      const pinned = frameworkVersions.get(name)
      if (pinned !== undefined && pinned !== manifest.version)
        throw new Error(`${consumer} resolves ${name}@${manifest.version}, expected shared version ${pinned}`)
      frameworkVersions.set(name, manifest.version)
    }
    if (visited.has(location)) return
    visited.add(location)
    if (manifest.main && !existsSync(join(location, manifest.main)))
      throw new Error(`${name} is missing its published entry ${manifest.main}`)
    if (!isDsh(name) && !framework) return
    const visit = (dependency: string, expected: string, optional: boolean) => {
      if (!isDsh(dependency) && !isFramework(dependency)) return
      const path = resolvePackage(location, dependency)
      if (path) return check(path, dependency, expected, name)
      if (!optional) throw new Error(`${name} requires missing ${dependency}@${expected}`)
    }
    for (const [dependency, expected] of Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies }))
      visit(dependency, expected, Object.hasOwn(manifest.optionalDependencies ?? {}, dependency))
    for (const [peer, expected] of Object.entries(manifest.peerDependencies ?? {}))
      visit(peer, expected, manifest.peerDependenciesMeta?.[peer]?.optional === true)
  }
  for (const [section, packages] of Object.entries({ dependencies, devDependencies: dev })) {
    for (const [name, version] of Object.entries(packages)) {
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
        throw new Error(`${name} must pin a published version: ${version}`)
      check(join(installedRoot, name), name, version, section)
    }
  }
  if (dependencies['@modelcontextprotocol/client']) verifyMcpDependencies(root)
  return Object.keys(dependencies).length + Object.keys(dev).length
}

if (import.meta.main) {
  const count = verifyDevelopmentInstall(dirname(dirname(fileURLToPath(import.meta.url))), DSH_SOURCE_VERSION)
  console.log(`Verified ${count} exact direct packages and their DSH dependency graph (DSH ${DSH_SOURCE_VERSION})`)
}
