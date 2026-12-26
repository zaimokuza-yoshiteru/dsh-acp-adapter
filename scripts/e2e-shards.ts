import { execFileSync } from 'node:child_process'
import { globSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const E2E_SHARD_COUNT = 4
export const NATIVE_PARITY_FILE = 'test/e2e/native-parity.e2e.ts'
export const NATIVE_PARITY_PROFILES = ['claude', 'codex', 'devin'] as const

// Approximate CI runtime of the slowest fixtures, rounded to 5s. Weights
// only affect placement. Live suites still enter the inventory but are opt-in.
const parityWeights = { devin: 250, codex: 180, claude: 190 }
const fileWeights: Record<string, number> = {
  'acp-model-switch': 165,
  'agent-controls': 135,
  'session-handoff': 125,
  'parent-permission-options': 110,
  'agent-teams': 105,
  'permission-lifecycle': 100,
  'stream-segments': 70,
  'native-work-details': 65,
  'terminal-jobs': 65,
  'creator-flow': 55,
  settlement: 55,
  'team-approvals': 55,
  'optional-host-tools': 50,
  'team-management': 50,
  'acp-preset': 45,
  'product-controls': 45,
  'schedule-tools': 45,
  'teams-boundaries': 45,
  'fork-approval-contracts': 40,
  'optional-input-ui': 40,
  'plugin-panel': 40,
  'permission-isolation': 35,
  'native-fork': 35,
  'removed-agent-draft': 35,
  'approval-cost': 30,
  'long-conversation': 30,
  'account-plan': 30,
  'hover-responsive': 30,
}

function fixtureWeight(file: string): number {
  const name = file.slice('test/e2e/'.length, -'.e2e.ts'.length)
  return fileWeights[name] ?? (name.startsWith('live-') ? 1 : 16)
}

export interface E2eShard {
  files: string[]
  nativeParityProfiles: string[]
  estimatedSeconds: number
}

export function nativeParityProfiles(value: string | undefined): string[] {
  if (value === undefined) return [...NATIVE_PARITY_PROFILES]
  const selected = value.split(',')
  if (
    selected.length === 0 ||
    new Set(selected).size !== selected.length ||
    selected.some((profile) => !NATIVE_PARITY_PROFILES.some((known) => known === profile))
  ) {
    throw new Error('Native parity profiles must be a nonempty, unique subset of claude,codex,devin')
  }
  return selected
}

export function createE2eShards(files: readonly string[]): E2eShard[] {
  if (new Set(files).size !== files.length || !files.includes(NATIVE_PARITY_FILE))
    throw new Error('E2E inventory must contain unique files and the native parity fixture')
  const units = files.flatMap<{ file: string; profile: string | undefined; weight: number }>((file) =>
    file === NATIVE_PARITY_FILE
      ? NATIVE_PARITY_PROFILES.map((profile) => ({ file, profile, weight: parityWeights[profile] }))
      : [{ file, profile: undefined, weight: fixtureWeight(file) }],
  )
  units.sort(
    (left, right) =>
      Number(right.profile !== undefined) - Number(left.profile !== undefined) ||
      right.weight - left.weight ||
      `${left.file}:${left.profile ?? ''}`.localeCompare(`${right.file}:${right.profile ?? ''}`),
  )
  const shards: E2eShard[] = Array.from({ length: E2E_SHARD_COUNT }, () => ({
    files: [],
    nativeParityProfiles: [],
    estimatedSeconds: 0,
  }))
  for (const unit of units) {
    const shard = shards.reduce((lightest, item) =>
      item.estimatedSeconds < lightest.estimatedSeconds ? item : lightest,
    )
    if (!shard.files.includes(unit.file)) shard.files.push(unit.file)
    if (unit.profile !== undefined) shard.nativeParityProfiles.push(unit.profile)
    shard.estimatedSeconds += unit.weight
  }
  // An empty list would invoke Vitest without filters and run the whole suite.
  if (shards.some((shard) => !shard.files.length)) throw new Error('E2E inventory leaves an empty shard')
  for (const shard of shards) shard.files.sort()
  return shards
}

export function selectE2eShard(value: string, files: readonly string[]): E2eShard {
  const match = /^(\d+)\/(\d+)$/.exec(value)
  const index = Number(match?.[1])
  if (Number(match?.[2]) !== E2E_SHARD_COUNT || index < 1 || index > E2E_SHARD_COUNT || !Number.isInteger(index))
    throw new Error(`E2E shard must be 1/${E2E_SHARD_COUNT} through ${E2E_SHARD_COUNT}/${E2E_SHARD_COUNT}`)
  return createE2eShards(files)[index - 1]!
}

export function e2eInventory(root: string): string[] {
  return [...globSync('test/e2e/**/*.e2e.ts', { cwd: root })].map((file) => file.replaceAll('\\', '/')).sort()
}

// Only edits to existing guidance qualify. Renames, mode changes and
// changes to the in-app detail can affect packaging or rendering.
const guidance = [
  /^(?:README(?:\.en)?|AGENTS)\.md$/,
  /^\.agents\/skills\/[\w-]+\/SKILL\.md$/,
  /^docs\/(?:agent-compatibility|native-reuse|permission-policy|policy-plugins)(?:\.en)?\.md$/,
  /^docs\/(?:releasing|storage-maintenance)\.md$/,
  /^test\/e2e\/(?:README|windows-desktop)\.md$/,
]

export function ciUiShards(base: string | undefined, git: (...args: string[]) => string): (string | number)[] {
  const full = Array.from({ length: E2E_SHARD_COUNT }, (_, index) => index + 1)
  if (!base || !/^[0-9a-f]{40}$/.test(base)) return full
  try {
    if (git('rev-parse', 'HEAD^1').trim() !== base) return full
    const diff = git('diff', '--raw', '-z', '--no-renames', '--no-ext-diff', base, 'HEAD', '--').split('\0')
    if (diff.pop() !== '' || !diff.length || diff.length % 2) return full
    for (let i = 0; i < diff.length; i += 2) {
      if (!/^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/.test(diff[i]!)) return full
      if (!guidance.some((rule) => rule.test(diff[i + 1]!))) return full
    }
    return ['docs']
  } catch {
    console.warn('Unable to verify the comparison. Running the full UI suite.')
    return full
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  if (process.argv[2] === '--ci-plan') {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    console.log(JSON.stringify(ciUiShards(process.env.BASE_SHA, git)))
  } else console.log(JSON.stringify(createE2eShards(e2eInventory(root)), null, 2))
}
