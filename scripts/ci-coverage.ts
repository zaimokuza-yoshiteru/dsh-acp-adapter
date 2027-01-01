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

// Shared session state and activity rendering affect where a reply opens a file,
// even when the link handler itself is untouched. Keep account/catalog edits out.
const windowsInputs = [
  /^(?:package\.json|pnpm-(?:workspace|lock)\.yaml|\.nvmrc|cordis\.patch\.yml|tsdown\.config\.ts)$/,
  /^\.github\/workflows\/(?:ci|manual-checks|publish|windows-file-links)\.yml$/,
  /^scripts\/(?:check-windows-file-links|install-windows-link-host|ci-coverage|dsh-target)\./,
  /^src\/(?:index\.ts|runtime\/|protocol\/|remote\/|persistence\/|host\/composition\/|client\/(?:index\.ts|coordinator\/))/,
  /^(?:src|test)\/.*(?:session|conversation|chat|activit(?:y|ies)|stream|message|reply|replies|timeline|turn-|assistant|composer)/i,
  /^(?:src|test)\/.*(?:fork|handoff|replay|history|continuity|working-directory|workspace)/i,
  /^(?:src|test)\/.*(?:file|preview|path|resource|markdown|native-tool)/i,
  /^test\/(?:mock-agent\/|contracts\/(?:ci|release)-workflow\.)/,
]

export function ciCoverage(env: NodeJS.ProcessEnv, run: Git = git, read: Read = get) {
  const shards = Array.from({ length: E2E_SHARD_COUNT }, (_, index) => index + 1)
  const full = { shards, windowsLinks: true }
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
    let docs = true
    for (let i = 0; i < diff.length; i += 2) {
      const path = diff[i + 1]!
      if (!/^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/.test(diff[i]!) || !path || /[\r\n]/.test(path)) return full
      if (windowsInputs.some((rule) => rule.test(path))) return full
      if (!guidance.some((rule) => rule.test(path))) docs = false
    }
    // A later push can cancel a session change still awaiting the Windows check.
    if (!pr && !successfulPush(read, branch, base)) return full
    if (!docs) return { shards, windowsLinks: false }
    if (!pr) {
      // A pending release must not lose platform coverage on a documentation push.
      const tag = 'v' + pkg.version
      const release = read<{ tag_name: string; draft: boolean; published_at: string | null }>(`releases/tags/${tag}`)
      if (release.tag_name !== tag || release.draft !== false || !release.published_at) return full
    }
    return { shards: ['docs'], windowsLinks: false }
  } catch {
    console.warn('Could not verify the change. Running full CI.')
    return full
  }
}

if (import.meta.main) {
  const { shards, windowsLinks } = ciCoverage(process.env)
  console.log('shards=' + JSON.stringify(shards))
  console.log('windows_links=' + windowsLinks)
}
