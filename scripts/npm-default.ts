#!/usr/bin/env node
/** The default install follows the published DSH host. This script never publishes or writes tags. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { releaseChannel } from './release-channel.ts'
import pkg from '../package.json' with { type: 'json' }
import {
  NPM_PROPAGATION_TIMEOUT_MS,
  npmTarballFilename,
  readRegistry,
  validatePublished,
  type Manifest,
  type Packument,
} from './github-release.ts'

type Entry = Manifest & { deprecated?: string; dist?: { tarball?: string } }
type Registry = Packument & { name: string; 'dist-tags': Record<string, string>; versions: Record<string, Entry> }
const hostName = '@deepseek-ai/dsh'
const pollMs = 15_000
const retries = Math.ceil(NPM_PROPAGATION_TIMEOUT_MS / pollMs)

// Retry transient reads only. Never replay a dist-tag write on an ambiguous response.
async function npmRead(url: string, init: RequestInit, fetcher: typeof fetch = fetch) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetcher(url, { ...init, signal: AbortSignal.timeout(30_000) })
      if (attempt >= 2 || (response.status !== 429 && response.status < 500)) return response
      await response.body?.cancel()
    } catch (error) {
      if (attempt >= 2) throw error
    }
    await wait(1000 * (attempt + 1))
  }
}

async function registry(name: string, compact = false, fetcher: typeof fetch = fetch) {
  const response = await npmRead(
    'https://registry.npmjs.org/' + encodeURIComponent(name),
    {
      headers: {
        'cache-control': 'no-cache',
        accept: compact ? 'application/vnd.npm.install-v1+json' : 'application/json',
      },
    },
    fetcher,
  )
  assert.ok(response.ok, `npm registry returned HTTP ${response.status} for ${name}`)
  const data = (await response.json()) as Registry
  assert.equal(data.name, name)
  return data
}

// npm can expose version metadata before the installation index or the tarball reaches the same edge.
export async function waitForDownload(
  source: Manifest,
  asset: Buffer,
  fetcher: typeof fetch = fetch,
  pause: (ms: number) => Promise<void> = wait,
) {
  assert.equal(source.name, pkg.name)
  const url = `https://registry.npmjs.org/${source.name}/-/${source.name.split('/')[1]}-${source.version}.tgz`
  const integrity = 'sha512-' + createHash('sha512').update(asset).digest('base64')
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await pause(pollMs)
    const index = await registry(pkg.name, true, fetcher)
    const entry = index.versions[source.version]
    if (!entry) continue
    assert.equal(entry.dist?.integrity, integrity, 'Installation index integrity mismatch')
    assert.equal(entry.dist?.tarball, url, 'Unexpected npm tarball location')
    const response = await npmRead(url, { redirect: 'error' }, fetcher)
    if (response.status === 404) continue
    assert.ok(response.ok, `npm download returned HTTP ${response.status}`)
    assert.ok(asset.equals(new Uint8Array(await response.arrayBuffer())), 'npm download differs from the release asset')
    return
  }
  throw new Error('Package not yet downloadable. Retry npm-default only.')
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
  const baseline = adapter.versions[previous]
  const previousHost = baseline?.engines?.dsh
  assert.ok(previousHost && releaseChannel(previousHost) && baseline.dist?.integrity, 'Unverifiable upgrade baseline')
  const compatible = Object.keys(adapter.versions)
    .filter((v) => {
      const item = adapter.versions[v]!
      return !item.deprecated && item.engines?.dsh === target && releaseChannel(v) === releaseChannel(target)
    })
    .sort()
  const state = {
    target,
    previous,
    previousHost,
    previousIntegrity: baseline.dist.integrity,
    channelVersion: adapter['dist-tags'][releaseChannel(source.version)!],
    version: source.version,
    integrity: candidate.dist.integrity,
    compatible,
  }
  return { ...state, fingerprint: createHash('sha256').update(JSON.stringify(state)).digest('hex') }
}

// The package index may still be cached after a maintainer moves a tag.
class StaleIndex extends Error {}

export async function confirmedRegistry(
  name: string,
  channel: string,
  fetcher: typeof fetch = fetch,
  pause: (ms: number) => Promise<void> = wait,
) {
  for (let attempt = 0; ; attempt++) {
    const data = await registry(name, false, fetcher)
    try {
      await confirmTags(data, channel, fetcher)
      return data
    } catch (error) {
      if (!(error instanceof StaleIndex) || attempt >= 2) throw error
      await pause(pollMs)
    }
  }
}

export async function confirmTags(data: Registry, channel: string, fetcher: typeof fetch = fetch) {
  const response = await npmRead(
    `https://registry.npmjs.org/-/package/${encodeURIComponent(data.name)}/dist-tags`,
    { headers: { 'cache-control': 'no-cache' } },
    fetcher,
  )
  assert.ok(response.ok, `Could not confirm tags for ${data.name}`)
  const tags = (await response.json()) as Record<string, string>
  for (const tag of ['latest', channel]) {
    if (tags[tag] !== data['dist-tags'][tag]) throw new StaleIndex(`Registry and live ${tag} disagree for ${data.name}`)
  }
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

function report(summary: string, outputs: string) {
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n')
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, outputs)
}

async function main() {
  const action = process.argv[2]
  const tag = 'v' + pkg.version
  assert.equal(process.env.GITHUB_REF, 'refs/tags/' + tag, 'Select the verified release tag')
  const sha = process.env.GITHUB_SHA
  assert.ok(sha && /^[0-9a-f]{40}$/.test(sha))
  const channel = releaseChannel(pkg.version)
  assert.ok(channel === 'next' || channel === 'stable', 'Only an RC or stable release can be the default')
  const host = action === 'recheck' ? await registry(hostName) : await confirmedRegistry(hostName, channel)
  if (action === 'plan' && channel === 'next' && current(host) !== pkg.engines.dsh) {
    report(
      `Skipped RC for DSH ${pkg.engines.dsh}. DSH latest is ${current(host)}. Retry npm-default when they match.`,
      'change=skip\n',
    )
    return
  }
  const adapter =
    action === 'plan'
      ? ((await readRegistry(pkg.version)) as Registry)
      : action === 'recheck'
        ? await registry(pkg.name)
        : await confirmedRegistry(pkg.name, channel)
  assert.equal(adapter.name, pkg.name)
  const state = defaultState(pkg, host, adapter)
  if (action === 'recheck') {
    assert.equal(state.fingerprint, process.env.APPROVED_PLAN, 'Registry changed during approval. Run a new plan.')
    await Promise.all([confirmTags(host, channel), confirmTags(adapter, channel)])
    return
  }
  if (action === 'verify') {
    let actual = state
    for (let attempt = 0; ; attempt++) {
      const versions = [actual.previous, current(await registry(pkg.name, true))]
      if (versions.every((value) => value === pkg.version)) break
      assert.ok(
        versions.every((value) => value === pkg.version || value === process.env.PREVIOUS_LATEST),
        'Unexpected change to latest',
      )
      assert.ok(attempt < retries, 'npm latest has not propagated. Inspect the registry before retrying.')
      await wait(pollMs)
      actual = defaultState(
        pkg,
        ...(await Promise.all([confirmedRegistry(hostName, channel), confirmedRegistry(pkg.name, channel)])),
      )
    }
    assert.equal(await planDefault(actual), false)
    assert.equal(actual.integrity, process.env.EXPECTED_INTEGRITY, 'Published package changed')
    return
  }
  assert.equal(action, 'plan')
  const asset = readFileSync('dist/npm/' + npmTarballFilename(pkg.name, pkg.version))
  validatePublished(tag, pkg, adapter, sha, asset)
  const change = await planDefault(state)
  await waitForDownload(pkg, asset)
  const summary = `DSH ${state.target} · ${pkg.name} latest ${state.previous} → ${pkg.version} (${change ? 'promotion' : 'already current'})`
  report(
    summary,
    `change=${change}\nprevious=${state.previous}\npreviousHost=${state.previousHost}\ntarget=${state.target}\nplan=${state.fingerprint}\nintegrity=${state.integrity}\n`,
  )
}

if (import.meta.main) await main()
