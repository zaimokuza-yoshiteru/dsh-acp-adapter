#!/usr/bin/env node
// Verify the local DSH source reference used by the compatibility lane.
// This intentionally does not alter package.json, pnpm-lock.yaml, or install
// anything from a file/link dependency.
import { execFileSync } from 'node:child_process'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse } from 'yaml'
import { verifySourceVersions } from './verify-dev-dependencies.ts'
import { DSH_SOURCE_TAG } from './dsh-target.ts'
import { verifyPlatformSource } from './dsh-platform-source.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const reference = process.env.DSH_UPSTREAM_CHECKOUT ?? join(root, '..', 'reference', 'deepseek-harness')
const expectedTag = DSH_SOURCE_TAG
const platformSource = 'packages/client/web/src/platform.ts'
// The clean-install gate invokes the bundled CLI (not the TypeScript source)
// and the web profile serves the frontend build. A source-only checkout is not
// enough; fail here instead of letting a pre-existing build in a developer's
// tree mask an incomplete CI build.
const requiredBuildArtifacts = ['apps/cli/lib/bin.js', 'apps/web/dist/index.html']

if (!existsSync(join(reference, '.git'))) {
  throw new Error(`DSH reference is missing: ${reference}`)
}

const tag = execFileSync('git', ['describe', '--tags', '--exact-match', 'HEAD'], {
  cwd: reference,
  encoding: 'utf8',
}).trim()
if (tag !== expectedTag) {
  throw new Error(`DSH reference must be checked out at ${expectedTag}; found ${tag || 'detached/unmatched HEAD'}`)
}

const sources = new Map<string, string>()
for (const relative of globSync(['apps/*/package.json', 'packages/*/*/package.json', 'vendor/*/package.json'], {
  cwd: reference,
})) {
  const { name, version } = JSON.parse(readFileSync(join(reference, relative), 'utf8'))
  sources.set(name, version)
}
const lock = parse(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'))
const verified = verifySourceVersions(Object.keys(lock.packages), sources)

for (const relative of requiredBuildArtifacts) {
  if (!existsSync(join(reference, relative))) {
    throw new Error(
      `DSH reference is not fully built: missing ${relative}; run pnpm run build:artifacts in the reference checkout first`,
    )
  }
}

verifyPlatformSource(readFileSync(join(reference, platformSource), 'utf8'))

const llm = await import(pathToFileURL(join(reference, 'packages/llm/llm/lib/index.js')).href)
if (typeof llm.AssistantStreamAccumulator !== 'function') {
  throw new Error('DSH reference has stale pre-v2 runtime artifacts; rebuild the exact source tag')
}
const session = await import(pathToFileURL(join(reference, 'packages/core/session/lib/index.js')).href)
if (session.SESSION_FORMAT_VERSION !== 4) {
  throw new Error('DSH reference has stale pre-v4 Session artifacts; rebuild the exact source tag')
}
const store = await import(pathToFileURL(join(reference, 'packages/core/session-store/lib/index.js')).href)
const data = await import(pathToFileURL(join(reference, 'packages/core/session-data/lib/index.js')).href)
if (typeof store.Session?.fromData !== 'function' || typeof data.ArraySessionData !== 'function') {
  throw new Error('DSH reference is missing the Session Store/Data runtime; rebuild the exact source tag')
}
console.log(`DSH source reference verified: ${expectedTag} (${verified} locked DSH and Cordis packages)`)
