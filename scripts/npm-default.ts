#!/usr/bin/env node
/** The default install follows the published DSH host. This script never publishes or writes tags. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { releaseChannel } from './release-channel.ts'
import pkg from '../package.json' with { type: 'json' }
import { npmTarballFilename, validatePublished, type Manifest, type Packument } from './github-release.ts'

type Entry = Manifest & { deprecated?: string }
type Registry = Packument & { name: string; 'dist-tags': Record<string, string>; versions: Record<string, Entry> }
const hostName = '@deepseek-ai/dsh'

async function registry(name: string) {
  const response = await fetch('https://registry.npmjs.org/' + encodeURIComponent(name), {
    headers: { 'cache-control': 'no-cache' },
    signal: AbortSignal.timeout(30_000),
  })
  assert.ok(response.ok, `npm registry returned HTTP ${response.status} for ${name}`)
  const data = (await response.json()) as Registry
  assert.equal(data.name, name)
  return data
}

function current(data: Registry) {
  const version = data['dist-tags'].latest
  assert.ok(version && data.versions[version]?.version === version, `Missing latest for ${data.name}`)
  return version
}

// Recompute exactly the fields used by the read-only plan after environment approval.
// No project dependencies or install hooks run with OIDC access.
export function defaultState(source: Manifest, host: Registry, adapter: Registry) {
  const target = current(host)
  const previous = current(adapter)
  const candidate = adapter.versions[source.version]
  assert.ok(
    ['next', 'stable'].includes(releaseChannel(target) ?? '') && !host.versions[target]?.deprecated,
    'DSH latest must be a supported RC or stable build',
  )
  assert.equal(source.engines?.dsh, target, 'This release does not target DSH latest')
  assert.equal(releaseChannel(source.version), releaseChannel(target), 'Release channel does not match DSH latest')
  assert.ok(
    candidate && !candidate.deprecated && candidate.dist?.integrity,
    'Missing, deprecated or unverifiable release',
  )
  assert.equal(candidate.name, source.name)
  assert.equal(candidate.version, source.version)
  assert.equal(candidate.engines?.dsh, target)
  const compatible = Object.keys(adapter.versions)
    .filter((v) => {
      const item = adapter.versions[v]!
      return !item.deprecated && item.engines?.dsh === target && releaseChannel(v) === releaseChannel(target)
    })
    .sort()
  const state = { target, previous, version: source.version, integrity: candidate.dist.integrity, compatible }
  return { ...state, fingerprint: createHash('sha256').update(JSON.stringify(state)).digest('hex') }
}

export async function planDefault(state: ReturnType<typeof defaultState>) {
  const { gt, valid } = await import('semver')
  const { target, previous, version, compatible } = state
  assert.ok(
    [target, previous, ...compatible].every((v) => valid(v) === v),
    'Invalid registry version',
  )
  assert.ok(!compatible.some((v) => gt(v, version)), 'A newer compatible adapter is already published')
  if (previous === version) return false
  assert.ok(gt(version, previous), 'Refusing to downgrade latest')
  return true
}

async function main() {
  const action = process.argv[2]
  const tag = 'v' + pkg.version
  assert.equal(process.env.GITHUB_REF, 'refs/tags/' + tag, 'Select the verified release tag')
  const sha = process.env.GITHUB_SHA
  assert.ok(sha && /^[0-9a-f]{40}$/.test(sha))
  const [host, adapter] = await Promise.all([registry(hostName), registry(pkg.name)])
  const state = defaultState(pkg, host, adapter)
  if (action === 'recheck') {
    assert.equal(state.fingerprint, process.env.APPROVED_PLAN, 'Registry changed during approval. Run a new plan.')
    return
  }
  if (action === 'verify') {
    let actual = state
    for (let attempt = 0; actual.previous !== pkg.version && attempt < 32; attempt++) {
      assert.equal(actual.previous, process.env.PREVIOUS_LATEST, 'Unexpected change to latest')
      await wait(15_000)
      actual = defaultState(pkg, ...(await Promise.all([registry(hostName), registry(pkg.name)])))
    }
    assert.equal(actual.previous, pkg.version, 'npm latest has not propagated. Inspect the registry before retrying.')
    assert.equal(await planDefault(actual), false)
    assert.equal(actual.integrity, process.env.EXPECTED_INTEGRITY, 'Published package changed')
    return
  }
  assert.equal(action, 'plan')
  const asset = readFileSync('dist/npm/' + npmTarballFilename(pkg.name, pkg.version))
  validatePublished(tag, pkg, adapter, sha, asset)
  const change = await planDefault(state)
  const summary = `DSH ${state.target} · ${pkg.name} latest ${state.previous} → ${pkg.version} (${change ? 'promotion' : 'already current'})`
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n')
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `change=${change}\nprevious=${state.previous}\nplan=${state.fingerprint}\nintegrity=${state.integrity}\n`,
    )
}

if (import.meta.main) await main()
