#!/usr/bin/env node
/** Owner-side check only. No Git writes or ruleset credentials in Actions. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { assertRemoteTagMatchesLocal } from './github-release.ts'

type Read = <T>(path: string, jq?: string) => T
type Rule = {
  id: number
  target: string
  enforcement: string
  conditions: { ref_name: { include: string[]; exclude: string[] } }
  rules: { type: string }[]
  bypass_actors?: { actor_type: string; actor_id: number; bypass_mode: string }[]
}

function protections(read: Read, owner: number) {
  const refs = read<Pick<Rule, 'id' | 'enforcement'>[]>('rulesets?targets=tag&per_page=100')
  const active = refs.filter((r) => r.enforcement === 'active').map(({ id }) => read<Rule>(`rulesets/${id}`))
  // GitHub omits bypass_actors without ruleset write access. Missing is never equivalent to [].
  const matching = active.filter(
    (r) =>
      r.target === 'tag' &&
      r.enforcement === 'active' &&
      r.conditions.ref_name.include.includes('refs/tags/v*') &&
      !r.conditions.ref_name.exclude.length,
  )
  const creators = matching.filter((r) => r.rules.some((rule) => rule.type === 'creation'))
  const creation = creators[0]
  const actor = creation?.bypass_actors?.[0]
  assert(
    creators.length === 1 &&
      creation?.rules.length === 1 &&
      creation.bypass_actors?.length === 1 &&
      actor?.actor_type === 'User' &&
      actor.actor_id === owner &&
      actor.bypass_mode === 'always',
    'Expected a creation-only rule with exactly one audited owner exception',
  )
  const lock = matching.find(
    (r) =>
      r.bypass_actors?.length === 0 &&
      ['update', 'deletion'].every((type) => r.rules.some((rule) => rule.type === type)),
  )
  assert(lock && lock.id !== creation.id, 'Expected separate update and deletion protection without exceptions')
  return { creation, lock }
}

type Suite = {
  id: number
  ref: string
  before_sha: string
  after_sha: string
  actor_id: number
  result: string
  rule_evaluations: { enforcement: string; rule_type: string; result: string; rule_source: { id?: number } }[]
}

export function checkReleaseTag(args: string[], read: Read = get) {
  const [mode, tag, sha] = args
  assert(
    args.length === 3 &&
      (mode === 'preflight' || mode === 'audit') &&
      tag &&
      /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag) &&
      sha &&
      /^[a-f0-9]{40}$/.test(sha),
    'Usage: node scripts/check-release-tag.ts <preflight|audit> v<version> <trusted commit SHA>',
  )
  const ref = `refs/tags/${tag}`
  const { owner } = read<{ owner: { type: string; id: number } }>('')
  assert(owner.type === 'User' && Number.isSafeInteger(owner.id) && owner.id > 0, 'Expected a personal repository')
  const file = read<{ content: string }>(`contents/package.json?ref=${sha}`)
  const manifest = JSON.parse(Buffer.from(file.content, 'base64').toString())
  assert(
    manifest.name === '@zaimokuza/dsh-acp-adapter' && tag === `v${manifest.version}`,
    'Tag/package version mismatch',
  )
  const { creation, lock } = protections(read, owner.id)
  const tags = read<{ ref: string; object: { sha: string } }[]>(`git/matching-refs/tags/${tag}`)
  const current = tags.find((t) => t.ref === ref)
  if (mode === 'preflight') {
    assert(!current, 'Release tag already exists. Do not recreate or move it.')
    const target = manifest.engines?.dsh
    const line = typeof target === 'string' && /^(\d+\.\d+)\.\d+(?:-[0-9A-Za-z.-]+)?$/.exec(target)
    assert(line && tag.startsWith(`v${line[1]}.`), 'Expected an exact DSH target on the release line')
    const branch = `${line[1]}.0-alpha`
    const runs = read<{
      workflow_runs: { head_branch: string; head_sha: string; event: string; status: string; conclusion: string }[]
    }>(`actions/workflows/ci.yml/runs?branch=${branch}&event=push&head_sha=${sha}&per_page=1`)
    const run = runs.workflow_runs[0]
    assert(
      run?.head_sha === sha &&
        run.head_branch === branch &&
        run.event === 'push' &&
        run.status === 'completed' &&
        run.conclusion === 'success',
      'No successful push CI for this development commit',
    )
    assert(
      read<{ object: { sha: string } }>(`git/ref/heads/${branch}`).object.sha === sha,
      'Remote development branch moved',
    )
    return
  }
  assert(current && /^[a-f0-9]{40}$/.test(current.object.sha), 'Missing remote release tag')
  // An annotated tag has its own object SHA in the rule suite. Compare the peeled commit separately.
  assertRemoteTagMatchesLocal(ref, sha, (path, _body, jq) => read(path, jq))
  const history = read<Pick<Suite, 'id' | 'result'>[]>(
    `rulesets/rule-suites?ref=${encodeURIComponent(ref)}&evaluate_status=active&per_page=100`,
  )
  const accepted = history.filter((s) => s.result !== 'fail')
  assert(
    history.length < 100 && accepted.length === 1 && accepted[0]?.result === 'bypass',
    'Expected a single recorded creation',
  )
  const suite = read<Suite>(`rulesets/rule-suites/${accepted[0].id}`)
  assert(
    suite.ref === ref &&
      suite.actor_id === owner.id &&
      suite.result === 'bypass' &&
      suite.before_sha === '0'.repeat(40) &&
      suite.after_sha === current.object.sha,
    'Unexpected tag creator or ref change',
  )
  const active = suite.rule_evaluations.filter((e) => e.enforcement === 'active')
  const failed = active.filter((e) => e.result !== 'pass')
  assert(
    failed.length === 1 &&
      failed[0]?.rule_type === 'creation' &&
      failed[0].result === 'fail' &&
      failed[0].rule_source.id === creation.id,
    'Unexpected ruleset bypass',
  )
  assert(
    ['update', 'deletion'].every((type) =>
      active.some((e) => e.rule_type === type && e.rule_source.id === lock.id && e.result === 'pass'),
    ),
    'Update and deletion protection not confirmed',
  )
}

function get<T>(path: string, jq?: string): T {
  const url = 'repos/zaimokuza-yoshiteru/dsh-acp-adapter' + (path ? '/' + path : '')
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

if (import.meta.main) {
  const args = process.argv.slice(2)
  try {
    checkReleaseTag(args)
    console.log(`[release tag] ${args[0]} passed for ${args[1]} at ${args[2]}`)
  } catch (error) {
    console.error(
      error instanceof assert.AssertionError || (error instanceof Error && error.constructor === Error)
        ? error.message
        : 'Invalid GitHub metadata. Stop and check the release tag.',
    )
    process.exitCode = 1
  }
}
