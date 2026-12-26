// Compare independently cloned DSH release trees, including backfilled guides.
// Only read committed Git objects. No checkout changes or plugin code execution.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const [before, after] = process.argv.slice(2)
if (!before || !after) throw new Error('Usage: node upstream-delta.mjs OLD_DSH_DIR NEW_DSH_DIR')

function git(cwd, args, input) {
  return execFileSync('git', args, { cwd, input, maxBuffer: 64 * 1024 * 1024 })
}

function snapshot(dir) {
  const id = git(dir, ['rev-parse', 'HEAD']).toString().trim()
  const files = new Map()
  const ids = []
  for (const row of git(dir, ['ls-tree', '-rz', id]).toString().split('\0')) {
    if (!row) continue
    const [meta, ...rest] = row.split('\t')
    const path = rest.join('\t')
    files.set(path, meta)
    if (/^(?:packages\/[^/]+|apps|vendor(?:\/im)?)\/[^/]+\/package\.json$/.test(path))
      ids.push([path, meta.split(' ')[2]])
  }
  if (!ids.length || !files.has('packages/core/agent/package.json')) throw new Error('Expected a DSH repository')
  const manifests = new Map()
  const batch = git(dir, ['cat-file', '--batch'], ids.map(([, oid]) => oid + '\n').join(''))
  let offset = 0
  for (const [path, oid] of ids) {
    const start = batch.indexOf(10, offset) + 1
    const [sha, kind, bytes] = batch.toString('utf8', offset, start - 1).split(' ')
    if (sha !== oid || kind !== 'blob') throw new Error('Missing manifest ' + path)
    manifests.set(path.slice(0, -13), JSON.parse(batch.toString('utf8', start, start + Number(bytes))))
    offset = start + Number(bytes) + 1
  }
  return { id, files, manifests }
}

const a = snapshot(before)
const b = snapshot(after)
const own = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'))
const dependencies = new Set([
  ...Object.keys(own.dependencies ?? {}),
  ...Object.keys(own.devDependencies ?? {}),
  ...Object.keys(own.peerDependencies ?? {}),
])
const packages = new Map()
for (const path of new Set([...a.manifests.keys(), ...b.manifests.keys()])) {
  const prior = a.manifests.get(path),
    current = b.manifests.get(path)
  packages.set(path, {
    name: current?.name ?? prior.name,
    declared: dependencies.has(prior?.name) || dependencies.has(current?.name),
    status: !prior ? 'added' : !current ? 'removed' : prior.name !== current.name ? 'renamed' : 'present',
    exportsChanged: JSON.stringify(prior?.exports) !== JSON.stringify(current?.exports),
    source: [],
    other: 0,
  })
}

const guides = {}
const roots = {}
const counts = { added: 0, changed: 0, removed: 0 }
for (const path of new Set([...a.files.keys(), ...b.files.keys()])) {
  if (a.files.get(path) === b.files.get(path)) continue
  const status = !a.files.has(path) ? 'added' : !b.files.has(path) ? 'removed' : 'changed'
  counts[status]++
  const parts = path.split('/')
  const [root, domain] = parts
  const depth = root === 'packages' || (root === 'vendor' && domain === 'im') ? 3 : 2
  roots[root] = (roots[root] ?? 0) + 1
  const pkg = packages.get(parts.slice(0, depth).join('/'))
  if (pkg) {
    if (parts[depth] === 'src') pkg.source.push({ status, path })
    else pkg.other++
  }
  if (/^docs\/upgrade-guide\/.*\/guide(\.zh)?\.md$/.test(path)) guides[path] = status
}
console.log(
  JSON.stringify({ before: a.id, after: b.id, counts, roots, guides, packages: Object.fromEntries(packages) }, null, 2),
)
