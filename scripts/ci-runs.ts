import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import pkg from '../package.json' with { type: 'json' }
import { E2E_SHARD_COUNT } from './e2e-shards.ts'

export const repository = 'zaimokuza-yoshiteru/dsh-acp-adapter'
export type Read = <T>(path: string, jq?: string) => T

export function get<T>(path: string, jq?: string): T {
  const url = 'repos/' + repository + (path ? '/' + path : '')
  const args = ['api', '--hostname', 'github.com', '--method', 'GET', url]
  if (jq) args.push('--jq', jq)
  try {
    const response = execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 30000,
    })
    return JSON.parse(response)
  } catch {
    throw new Error(`Unable to read ${path || 'repository'} with gh. Check access and connectivity.`)
  }
}

type Run = { id: number; head_branch: string; head_sha: string; event: string; status: string; conclusion: string }

export function successfulPush(read: Read, branch: string, sha: string) {
  const { workflow_runs } = read<{ workflow_runs: Run[] }>(
    `actions/workflows/ci.yml/runs?branch=${branch}&event=push&head_sha=${sha}&per_page=1`,
  )
  const run = workflow_runs[0]
  if (
    run?.head_sha === sha &&
    run.head_branch === branch &&
    run.event === 'push' &&
    run.status === 'completed' &&
    run.conclusion === 'success' &&
    Number.isSafeInteger(run.id) &&
    run.id > 0
  ) {
    return run.id
  }
}

export const developmentBranches: readonly string[] = ['0.3.0-alpha', '0.4.0-alpha', '0.4.1-alpha']

export function developmentBranch(target: unknown, tag: string) {
  const line = typeof target === 'string' && /^(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(target)
  assert(
    line && (tag === 'v' + line[1] || tag.startsWith('v' + line[1] + '-')),
    'Expected an exact DSH target on the release line',
  )
  const branch = line[1] + '-alpha'
  assert(developmentBranches.includes(branch), 'No CI workflow for this development branch')
  return branch
}

// A green documentation run or a manual Intel check cannot qualify a release.
// "latest" includes successful jobs retained from earlier attempts of this run.
export function requireFullPush(read: Read, branch: string, sha: string) {
  const id = successfulPush(read, branch, sha)
  assert(id, 'No successful push CI for this development commit')
  type Job = { name: string; head_sha: string; conclusion: string; labels: string[] }
  const { jobs } = read<{ jobs: Job[] }>(`actions/runs/${id}/jobs?filter=latest&per_page=100`)
  const passed = jobs.filter((job) => job.head_sha === sha && job.conclusion === 'success')
  for (const os of ['ubuntu-24.04', 'macos-15', 'windows-2022']) {
    const name = `DSH npm compatibility (${os})`
    assert(
      passed.some((job) => job.name === name && job.labels.includes(os)),
      `Missing push CI on ${os}`,
    )
  }
  for (const name of [
    'Install the verified CI tarball (Linux)',
    ...Array.from({ length: E2E_SHARD_COUNT }, (_, i) => `Native UI (${i + 1})`),
    'Native UI parity (exact source scaffold)',
  ]) {
    assert(
      passed.some((job) => job.name === name),
      `Missing push CI job: ${name}`,
    )
  }
}

if (import.meta.main) {
  // A tag may be annotated. Check the commit actually being packed, even
  // when the development branch has advanced since the tag was created.
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const branch = developmentBranch(pkg.engines.dsh, `v${pkg.version}`)
  requireFullPush(get, branch, sha)
  console.log(`Verified full push CI on ${branch} for ${sha}`)
}
