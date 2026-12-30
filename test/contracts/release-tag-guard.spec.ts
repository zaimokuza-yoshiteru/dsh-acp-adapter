import { execFileSync } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { developmentBranch } from '../../scripts/ci-runs.ts'
import { checkReleaseTag } from '../../scripts/check-release-tag.ts'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))

const tag = 'v0.4.0-alpha.1.1'
const sha = 'a'.repeat(40)
const ref = `refs/tags/${tag}`
const object = { sha: 'b'.repeat(40) }

it('keeps parallel DSH release lines on their own full push runs', () => {
  expect(developmentBranch('0.3.0-rc.5', 'v0.3.0-rc.5.2')).toBe('0.3.0-alpha')
  expect(developmentBranch('0.4.0-rc.2', 'v0.4.0-rc.2.2')).toBe('0.4.0-alpha')
  expect(developmentBranch('0.4.1-alpha.1', 'v0.4.1-alpha.1.1')).toBe('0.4.1-alpha')
  expect(() => developmentBranch('0.4.1-alpha.1', 'v0.4.0-rc.2.2')).toThrow()
  expect(() => developmentBranch('0.4.1-alpha.1', 'v0.4.10-alpha.1.1')).toThrow()
  expect(() => developmentBranch('0.4.2-alpha.1', 'v0.4.2-alpha.1.1')).toThrow()
})

function fixture() {
  const base = {
    target: 'tag',
    enforcement: 'active',
    conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } },
  }
  const actor = { actor_type: 'User', actor_id: 7, bypass_mode: 'always' }
  const creation = { ...base, id: 1, rules: [{ type: 'creation' }], bypass_actors: [actor] }
  const lock = {
    ...base,
    id: 2,
    rules: [{ type: 'update' }, { type: 'deletion' }],
    bypass_actors: [] as (typeof actor)[],
  }
  const run = {
    id: 11,
    head_branch: '0.4.0-alpha',
    event: 'push',
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
  }
  const jobs = [
    ...['ubuntu-24.04', 'macos-15', 'windows-2022'].map((os) => ({
      name: `DSH npm compatibility (${os})`,
      labels: [os],
    })),
    ...[
      'Install the verified CI tarball (Linux)',
      'Native UI (1)',
      'Native UI (2)',
      'Native UI (3)',
      'Native UI (4)',
      'Native UI parity (exact source scaffold)',
    ].map((name) => ({ name, labels: ['ubuntu-24.04'] })),
  ].map((job) => ({ ...job, head_sha: sha, conclusion: 'success' }))
  const evaluate = (type: string, id: number, result = 'pass') => ({
    enforcement: 'active',
    rule_type: type,
    rule_source: { id },
    result,
  })
  const suite = {
    id: 3,
    ref,
    actor_id: 7,
    before_sha: '0'.repeat(40),
    after_sha: object.sha,
    result: 'bypass',
    rule_evaluations: [evaluate('creation', 1, 'fail'), evaluate('update', 2), evaluate('deletion', 2)],
  }
  const data: Record<string, unknown> = {
    '': { owner: { type: 'User', id: 7 } },
    [`contents/package.json?ref=${sha}`]: {
      content: Buffer.from(
        JSON.stringify({
          name: '@zaimokuza/dsh-acp-adapter',
          version: tag.slice(1),
          engines: { dsh: '0.4.0-alpha.1' },
        }),
      ).toString('base64'),
    },
    'rulesets?targets=tag&per_page=100': [creation, lock],
    'rulesets/1': creation,
    'rulesets/2': lock,
    [`git/matching-refs/tags/${tag}`]: [{ ref, object }],
    [`commits/${ref}`]: { sha },
    [`rulesets/rule-suites?ref=${encodeURIComponent(ref)}&evaluate_status=active&per_page=100`]: [suite],
    'rulesets/rule-suites/3': suite,
    [`actions/workflows/ci.yml/runs?branch=0.4.0-alpha&event=push&head_sha=${sha}&per_page=1`]: {
      workflow_runs: [run],
    },
    'git/ref/heads/0.4.0-alpha': { object: { sha } },
    'actions/runs/11/jobs?filter=latest&per_page=100': { jobs },
  }
  const check = (mode: string) => checkReleaseTag([mode, tag, sha], <T>(path: string) => data[path] as T)
  return { actor, creation, lock, run, jobs, suite, data, check }
}

it('projects the tag commit to its SHA in gh before a large patch can overflow the Node buffer', () => {
  const { data } = fixture()
  const repo = 'repos/zaimokuza-yoshiteru/dsh-acp-adapter'
  const gh = vi.mocked(execFileSync).mockImplementation((_file, args) => {
    const url = args?.find((arg) => arg.startsWith(repo))
    if (!url) throw new Error('Unexpected gh request')
    return JSON.stringify(data[url.slice(repo.length + 1)])
  })
  checkReleaseTag(['audit', tag, sha])
  expect(gh).toHaveBeenCalledWith(
    'gh',
    ['api', '--hostname', 'github.com', '--method', 'GET', repo + '/commits/' + ref, '--jq', '{sha: .sha}'],
    expect.anything(),
  )
})

it('requires an unused version on the verified development branch tip', () => {
  const { data, run, check } = fixture()
  const verify = () => check('preflight')
  expect(verify).toThrow('already exists')
  data[`git/matching-refs/tags/${tag}`] = [{ ref: ref + '0', object }]
  verify()
  for (const change of [
    { event: 'pull_request' },
    { head_sha: object.sha },
    { conclusion: 'failure' },
    { head_branch: 'main' },
    { head_branch: '0.3.0-alpha' },
  ]) {
    const original = { ...run }
    Object.assign(run, change)
    expect(verify).toThrow('push CI')
    Object.assign(run, original)
  }
  data['git/ref/heads/0.4.0-alpha'] = { object }
  expect(verify).toThrow('branch moved')
  for (const dsh of ['0.3.0-rc.5', '^0.4.0', undefined]) {
    const body = { name: '@zaimokuza/dsh-acp-adapter', version: tag.slice(1), engines: { dsh } }
    data[`contents/package.json?ref=${sha}`] = { content: Buffer.from(JSON.stringify(body)).toString('base64') }
    expect(verify).toThrow('exact DSH target')
  }
  data[`contents/package.json?ref=${sha}`] = { content: Buffer.from('{}').toString('base64') }
  expect(verify).toThrow('version mismatch')
})

it('rejects green documentation runs, Intel substitution and missing or unrelated release checks', () => {
  const { data, jobs, check } = fixture()
  data[`git/matching-refs/tags/${tag}`] = []
  const verify = () => check('preflight')
  for (const job of jobs) {
    job.conclusion = 'skipped'
    expect(verify).toThrow('Missing push CI')
    job.conclusion = 'success'
  }
  const mac = jobs.find((job) => job.labels.includes('macos-15'))!
  mac.labels = ['macos-15-intel']
  expect(verify).toThrow('macos-15')
  mac.labels = ['macos-15']
  mac.head_sha = object.sha
  expect(verify).toThrow('macos-15')
  data['actions/runs/11/jobs?filter=latest&per_page=100'] = { jobs: [{ ...jobs[0], name: 'Native UI (docs)' }] }
  expect(verify).toThrow('Missing push CI')
})

it('rejects missing or broadened protections and silent exemptions', () => {
  const { actor, creation, lock, check } = fixture()
  const verify = () => check('audit')
  actor.actor_type = 'RepositoryRole'
  expect(verify).toThrow('owner exception')
  actor.actor_type = 'User'
  creation.bypass_actors.push(actor)
  expect(verify).toThrow('owner exception')
  creation.bypass_actors.pop()
  actor.bypass_mode = 'exempt'
  expect(verify).toThrow('owner exception')
  actor.bypass_mode = 'always'
  lock.bypass_actors.push(actor)
  expect(verify).toThrow('without exceptions')
  Reflect.deleteProperty(lock, 'bypass_actors')
  expect(verify).toThrow('without exceptions')
})

it('binds the creation record to the tag object and independently verifies its commit', () => {
  const { data, check, suite } = fixture()
  const verify = () => check('audit')
  const history = `rulesets/rule-suites?ref=${encodeURIComponent(ref)}&evaluate_status=active&per_page=100`
  data[history] = [suite, suite]
  expect(verify).toThrow('single recorded creation')
  data[history] = [{ result: 'fail' }, suite]
  verify()
  for (const change of [{ actor_id: 8 }, { before_sha: sha }, { after_sha: sha }]) {
    data['rulesets/rule-suites/3'] = { ...suite, ...change }
    expect(verify).toThrow('creator or ref change')
  }
  data['rulesets/rule-suites/3'] = suite
  suite.rule_evaluations.push({ ...suite.rule_evaluations[0]!, rule_type: 'other' })
  expect(verify).toThrow('Unexpected ruleset bypass')
  suite.rule_evaluations.splice(2)
  expect(verify).toThrow('protection not confirmed')
  data[`commits/${ref}`] = object
  expect(verify).toThrow('tag commits differ')
})

it.each(['v1.0.0-latest.1', 'v1.2.3-rc.03', 'v1.2.3-beta.1'])(
  'rejects unsupported tag %s before contacting GitHub',
  (tag) => {
    const read = vi.fn()
    expect(() => checkReleaseTag(['preflight', tag, sha], read)).toThrow('Usage')
    expect(read).not.toHaveBeenCalled()
  },
)
