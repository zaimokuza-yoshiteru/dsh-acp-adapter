import { execFileSync } from 'node:child_process'
import pkg from '../package.json' with { type: 'json' }
import { developmentBranches, get, repository, successfulPush, type Read } from './ci-runs.ts'
import { E2E_SHARD_COUNT } from './e2e-shards.ts'

// Only edits to existing guidance qualify. Renames, mode changes and
// changes to the in-app detail can affect packaging or rendering.
const guidance = [
  /^(?:README(?:\.en)?|AGENTS)\.md$/,
  /^\.agents\/skills\/[\w-]+\/SKILL\.md$/,
  /^docs\/(?:agent-compatibility|native-reuse|permission-policy|policy-plugins)(?:\.en)?\.md$/,
  /^docs\/(?:releasing|storage-maintenance)\.md$/,
  /^test\/e2e\/(?:README|windows-desktop)\.md$/,
]

type Git = (...args: string[]) => string
const git: Git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' })

export function ciShards(env: NodeJS.ProcessEnv, run: Git = git, read: Read = get): (string | number)[] {
  const full = Array.from({ length: E2E_SHARD_COUNT }, (_, index) => index + 1)
  const { GITHUB_EVENT_NAME: event, BASE_SHA: base } = env
  const pr = event === 'pull_request'
  const branch = pr ? env.GITHUB_BASE_REF : env.GITHUB_REF_NAME
  if (env.GITHUB_REPOSITORY !== repository || (pr ? env.PR_HEAD_REPO !== repository : event !== 'push')) return full
  if (!branch || !developmentBranches.includes(branch)) return full
  if (!base || !/^[0-9a-f]{40}$/.test(base)) return full
  try {
    if (run('rev-parse', 'HEAD^1').trim() !== base) return full
    const diff = run('diff', '--raw', '-z', '--no-renames', '--no-ext-diff', base, 'HEAD', '--').split('\0')
    if (diff.pop() !== '' || !diff.length || diff.length % 2) return full
    for (let i = 0; i < diff.length; i += 2) {
      if (!/^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/.test(diff[i]!)) return full
      if (!guidance.some((rule) => rule.test(diff[i + 1]!))) return full
    }
    if (!pr) {
      // A docs push can cancel a code run. Require a green direct parent and
      // a published version so no pending release loses platform coverage.
      if (!successfulPush(read, branch, base)) return full
      const tag = 'v' + pkg.version
      const release = read<{ tag_name: string; draft: boolean; published_at: string | null }>(`releases/tags/${tag}`)
      if (release.tag_name !== tag || release.draft !== false || !release.published_at) return full
    }
    return ['docs']
  } catch {
    console.warn('Could not verify the documentation change. Running full CI.')
    return full
  }
}

if (import.meta.main) console.log(JSON.stringify(ciShards(process.env)))
