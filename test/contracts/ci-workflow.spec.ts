import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadWorkflow } from '../support/workflows.ts'
import { ciCoverage } from '../../scripts/ci-coverage.ts'
import { developmentBranches, repository } from '../../scripts/ci-runs.ts'
import {
  createE2eShards,
  e2eInventory,
  E2E_SHARD_COUNT,
  nativeParityProfiles,
  NATIVE_PARITY_FILE,
  NATIVE_PARITY_PROFILES,
  selectE2eShard,
} from '../../scripts/e2e-shards.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const workflow = loadWorkflow('ci')
const manual = loadWorkflow('manual-checks')

describe('CI coverage and isolation', () => {
  it('uses a fixed offline Registry checkpoint across manual attempts with read-only permissions', () => {
    expect(manual.on.workflow_dispatch.inputs.registry_checkpoint).toMatchObject({ type: 'boolean', default: false })
    const job = manual.jobs['registry-checkpoint']
    expect(job.if).toBe("github.event_name == 'workflow_dispatch' && inputs.registry_checkpoint")
    expect(job.permissions).toEqual({ contents: 'read', actions: 'read' })
    expect(job.needs).toBeUndefined()
    const action = (name: string) => job.steps.find((step: { uses?: string }) => step.uses?.startsWith(`${name}@`))
    const upload = action('actions/upload-artifact')
    expect(upload).toMatchObject({
      if: "steps.checkpoint.outputs.result != 'true'",
      with: { name: 'release-registry-snapshot', path: '.local/registry-release/', 'include-hidden-files': true },
    })
    expect(action('actions/download-artifact')).toMatchObject({
      if: "steps.checkpoint.outputs.result == 'true'",
      with: { name: upload.with.name, path: '.local/registry-release' },
    })
    expect(action('actions/github-script').with.script).toContain(
      "!checkpoint && process.env.GITHUB_RUN_ATTEMPT !== '1'",
    )
    const freeze = job.steps.find((step: { env?: { RESTORED?: string } }) => step.env?.RESTORED)
    expect(freeze.run).toContain('globalThis.fetch = () => { throw new Error')
    expect(freeze.run).toContain('node --import "$RUNNER_TEMP/offline.mjs" scripts/sync-release-registry.ts')
    expect(freeze.run).toContain('--require-frozen')
    expect(freeze.run).toContain('sha256sum -c "$RUNNER_TEMP/restored.sha256"')
  })

  it('checks all pull requests and restricts push CI to main and the shared Alpha and RC development branch', () => {
    expect(workflow.on.push).toEqual({ branches: ['main', ...developmentBranches] })
    expect(workflow.on).toHaveProperty('pull_request', null)
    expect(workflow.on.workflow_dispatch.inputs.macos_intel).toMatchObject({ type: 'boolean', default: false })
    expect(workflow.concurrency).toEqual({
      group: 'ci-${{ github.event_name }}-${{ github.event.pull_request.number || github.ref }}',
      'cancel-in-progress': true,
    })
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(workflow.jobs['published-compatibility'].name).toBe('DSH npm compatibility (${{ matrix.os }})')
    expect(workflow.jobs['published-compatibility'].strategy.matrix.os).toEqual([
      'ubuntu-24.04',
      'macos-15',
      'windows-2022',
    ])
    const compatibility = workflow.jobs['published-compatibility']
    expect(compatibility['runs-on']).toBe('${{ matrix.macos || matrix.os }}')
    const [mac] = compatibility.strategy.matrix.include
    expect(mac.os).toBe('macos-15')
    const runner = mac.macos
    expect(runner).toContain("github.ref == 'refs/heads/main'")
    expect(runner).toContain("github.event_name == 'pull_request' && github.base_ref == 'main'")
    expect(runner).toContain(developmentBranches.map((name) => "github.head_ref == '" + name + "'").join(' || '))
    expect(runner).toContain('github.event.pull_request.head.repo.full_name == github.repository')
    expect(runner).toContain("github.event_name == 'workflow_dispatch' && inputs.macos_intel")
    expect(runner).toContain("'macos-15-intel' || 'macos-15'")
    expect(runner).not.toContain('run_attempt')
    expect(JSON.stringify(workflow)).not.toContain('secrets.')
    expect(loadWorkflow('publish').concurrency['cancel-in-progress']).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('rejects mismatched macOS machines and translated Node processes', () => {
    const steps = workflow.jobs['published-compatibility'].steps
    const guard = steps.find((step: { env?: { MACOS_RUNNER?: string } }) => step.env?.MACOS_RUNNER)
    expect(guard.if).toBe("matrix.os == 'macos-15'")
    expect(guard.env.MACOS_RUNNER).toBe('${{ matrix.macos }}')
    const check = (label: string, arch: string, nodeArch: string) =>
      spawnSync('bash', ['-e', '-c', 'node() { echo "$TEST_ARCH"; }\n' + guard.run], {
        env: {
          MACOS_RUNNER: label,
          RUNNER_OS: 'macOS',
          RUNNER_ARCH: arch,
          TEST_ARCH: nodeArch,
          GITHUB_STEP_SUMMARY: '/dev/null',
        },
      }).status
    expect(check('macos-15', 'ARM64', 'arm64')).toBe(0)
    expect(check('macos-15-intel', 'X64', 'x64')).toBe(0)
    expect(check('macos-15', 'ARM64', 'x64')).toBe(1)
    expect(check('macos-15', 'X64', 'x64')).toBe(1)
    expect(check('macos-15-intel', 'ARM64', 'arm64')).toBe(1)
  })

  it('isolates the account comparison and requires explicit authorization for live Devin usage', () => {
    expect(Object.keys(manual.on)).toEqual(['workflow_dispatch'])
    expect(manual.on.workflow_dispatch.inputs.devin_account).toMatchObject({ type: 'boolean', default: false })
    const live = loadWorkflow('devin-e2e')
    expect(Object.keys(live.on)).toEqual(['workflow_dispatch'])
    expect(live.on.workflow_dispatch.inputs.allow_model_usage).toMatchObject({ type: 'boolean', default: false })
    for (const [job, flag] of [
      [manual.jobs['windows-devin-account'], 'inputs.devin_account'],
      [live.jobs['real-devin'], 'inputs.allow_model_usage == true'],
    ]) {
      expect(job.environment).toBe('devin-e2e')
      expect(job.if).toBe(
        `github.event_name == 'workflow_dispatch' && ${flag} && github.repository == 'zaimokuza-yoshiteru/dsh-acp-adapter'`,
      )
    }
  })

  const ciShards = (...args: Parameters<typeof ciCoverage>) => ciCoverage(...args).shards
  const base = 'a'.repeat(40)
  const branch = '0.4.0-alpha'
  const all = Array.from({ length: E2E_SHARD_COUNT }, (_, i) => i + 1)
  const edit = (path: string, change = '100644 100644 abc def M') => `:${change}\0${path}\0`
  const pr = {
    GITHUB_REPOSITORY: repository,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_BASE_REF: branch,
    PR_HEAD_REPO: repository,
    BASE_SHA: base,
  }
  const git = (command: string) => (command === 'rev-parse' ? base : edit('README.md'))

  it('selects only the catalog for verified guidance edits and defaults to every shard', () => {
    const plan = (diff: string, parent = base) => ciShards(pr, (command) => (command === 'rev-parse' ? parent : diff))
    const docs = edit('README.md') + edit('README.en.md') + edit('.agents/skills/adapter-review/SKILL.md')
    for (const name of developmentBranches) expect(ciShards({ ...pr, GITHUB_BASE_REF: name }, git)).toEqual(['docs'])
    expect(plan(docs)).toEqual(['docs'])
    expect(plan(docs, 'b'.repeat(40))).toEqual(all)
    for (const overrides of [
      { BASE_SHA: undefined },
      { GITHUB_BASE_REF: 'main' },
      { GITHUB_BASE_REF: 'feature' },
      { PR_HEAD_REPO: 'fork/repo' },
      { GITHUB_REPOSITORY: 'fork/repo', PR_HEAD_REPO: 'fork/repo' },
    ])
      expect(ciShards({ ...pr, ...overrides }, git)).toEqual(all)
    for (const path of [
      'src/index.ts',
      'pnpm-lock.yaml',
      'package.json',
      'CHANGELOG.md',
      'docs/plugin-detail.md',
      'docs/new.md',
      'test/e2e/registry-catalog.e2e.ts',
      '.github/workflows/ci.yml',
      'src/index.ts\nREADME.md',
    ]) {
      expect(plan(docs + edit(path))).toEqual(all)
    }
    for (const change of [
      '100644 120000 abc def T',
      '000000 100644 000 def A',
      '100644 000000 abc 000 D',
      '100644 100755 abc def M',
    ]) {
      expect(plan(edit('README.md', change))).toEqual(all)
    }
    expect(plan('')).toEqual(all)
    expect(plan(docs.slice(0, -1))).toEqual(all)
  })

  it('checks session, preview and package changes on Windows but skips unrelated edits', () => {
    const plan = (diff: string, env = pr) => ciCoverage(env, (command) => (command === 'rev-parse' ? base : diff))
    const other = edit('src/client/ui/AccountUsageRow.ts')
    expect(plan(other)).toEqual({ shards: all, windowsLinks: false })
    expect(plan(edit('README.md'))).toEqual({ shards: ['docs'], windowsLinks: false })
    for (const path of [
      'src/client/ui/AcpAssistantStream.ts',
      'src/client/ui/native-tool-renderer.ts',
      'src/client/ui/acp-file-links.ts',
      'src/client/index.ts',
      'src/runtime/session/continuity.ts',
      'src/host/composition/session-audience.ts',
      'src/domain/session/assistant-content.ts',
      'src/persistence/activity-preview.ts',
      'src/persistence/sidecar.ts',
      'src/host/composition/working-directory-guard.ts',
      'src/contract/windows-path.ts',
      'test/mock-agent/regression-turn.ts',
      'test/e2e/acp-file-links.e2e.ts',
      'scripts/install-windows-link-host.ps1',
      'scripts/check-windows-file-links.mjs',
      '.github/workflows/windows-file-links.yml',
      'package.json',
      'pnpm-lock.yaml',
    ]) {
      expect(plan(other + edit(path)), path).toEqual({ shards: all, windowsLinks: true })
    }
    expect(plan(edit('src/old.ts', '100644 000000 abc 000 D')).windowsLinks).toBe(true)
    expect(plan(other, { ...pr, GITHUB_EVENT_NAME: 'workflow_dispatch' }).windowsLinks).toBe(true)
    expect(plan(other, { ...pr, BASE_SHA: 'b'.repeat(40) }).windowsLinks).toBe(true)
    expect(plan(other.slice(0, -1)).windowsLinks).toBe(true)
  })

  it('uses one read-only Windows check for CI, release and standalone runs', () => {
    const links = loadWorkflow('windows-file-links')
    const uses = './.github/workflows/windows-file-links.yml'
    expect(Object.keys(links.on)).toEqual(['workflow_call'])
    expect(links.on.workflow_call.inputs.build.default).toBe(false)
    expect(links.permissions).toEqual({ contents: 'read' })
    expect(JSON.stringify(links)).not.toMatch(/secrets\.|id-token|continue-on-error/)
    expect(manual.jobs['windows-file-links']).toEqual({
      name: 'Windows file links (Edge and packaged DSH Desktop)',
      if: "github.event_name == 'workflow_dispatch' && inputs.windows_file_links",
      uses,
      with: { build: true },
    })
    expect(workflow.jobs['ui-plan'].outputs.windows_links).toBe('${{ steps.plan.outputs.windows_links }}')
    expect(workflow.jobs['windows-file-links']).toEqual({
      needs: ['ui-plan', 'published-compatibility'],
      if: "needs.ui-plan.outputs.windows_links == 'true'",
      uses,
      with: {
        artifact: 'npm-release-tarball-${{ github.run_id }}-${{ needs.published-compatibility.outputs.linux-attempt }}',
        sha256: '${{ needs.published-compatibility.outputs.linux-sha256 }}',
      },
    })
    const installer = readFileSync(new URL('../../scripts/install-windows-link-host.ps1', import.meta.url), 'utf8')
    const target = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).engines.dsh
    expect(installer).toContain(`$version = '${target}'`)
    const check = links.jobs.check
    expect(check['runs-on']).toBe('windows-2022')
    const steps: { id?: string; run?: string; uses?: string; if?: string; with?: Record<string, string> }[] =
      check.steps
    const download = steps.find((step) => step.uses?.startsWith('actions/download-artifact@'))
    expect(download).toMatchObject({
      if: '${{ !inputs.build }}',
      with: { name: '${{ inputs.artifact }}', path: 'dist/npm' },
    })
    const prepare = steps.find((step) => step.id === 'package')!
    expect(prepare.run).toContain('$actual -ne $env:EXPECTED_SHA256')
    const tests = steps.filter((step) =>
      step.run?.includes('node scripts/check-windows-file-links.mjs --tgz $env:PLUGIN_TGZ'),
    )
    expect(tests).toHaveLength(2)
    expect(tests[0]!.if).toBeUndefined()
    expect(tests[1]!.run).toContain('install-windows-link-host.ps1')
    expect(tests[1]!.run).toContain('--desktop $exe')
    expect(tests[1]!.if).toBe("${{ !cancelled() && steps.package.outcome == 'success' }}")
    expect(steps.at(-1)!.with?.path?.trim().split('\n')).toEqual([
      '.local/windows-links/*/*.png',
      '.local/windows-links/*/result.json',
    ])
  })

  it.skipIf(process.platform === 'win32')(
    'rejects failed shards or Windows checks skipped contrary to the plan',
    () => {
      const run = workflow.jobs['native-ui'].steps[0].run
      const gate = (planned: string, actual: string, shards = 'success') =>
        spawnSync('bash', ['-e', '-c', run], {
          env: { WINDOWS_PLANNED: planned, WINDOWS_RESULT: actual, SHARD_RESULT: shards },
        }).status
      expect(gate('true', 'success')).toBe(0)
      expect(gate('false', 'skipped')).toBe(0)
      for (const result of ['failure', 'cancelled', 'skipped']) expect(gate('true', result)).toBe(1)
      expect(gate('', 'skipped')).toBe(1)
      expect(gate('false', 'skipped', 'failure')).toBe(1)
    },
  )

  it('never narrows a push over a cancelled or unverified parent, a release candidate, main or a dispatch', () => {
    const push = { GITHUB_REPOSITORY: repository, GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: branch, BASE_SHA: base }
    const run = {
      id: 9,
      event: 'push',
      head_sha: base,
      head_branch: branch,
      status: 'completed',
      conclusion: 'success',
    }
    const plan = (env = {}, previous = {}, release = {}) =>
      ciShards({ ...push, ...env }, git, <T>(path: string) => {
        if (path === `actions/workflows/ci.yml/runs?branch=${branch}&event=push&head_sha=${base}&per_page=1`) {
          return { workflow_runs: [{ ...run, ...previous }] } as T
        }
        return { tag_name: path.split('/').at(-1), draft: false, published_at: '2026-12-27', ...release } as T
      })
    expect(plan()).toEqual(['docs'])
    expect(plan({ GITHUB_EVENT_NAME: 'workflow_dispatch' })).toEqual(all)
    expect(plan({ GITHUB_REF_NAME: 'main' })).toEqual(all)
    for (const previous of [
      { conclusion: 'cancelled' },
      { status: 'in_progress' },
      { head_branch: 'main' },
      { head_sha: 'b'.repeat(40) },
      { event: 'pull_request' },
    ]) {
      expect(plan({}, previous)).toEqual(all)
    }
    for (const release of [{ draft: true }, { published_at: null }, { tag_name: 'v0.0.0' }]) {
      expect(plan({}, {}, release)).toEqual(all)
    }
    expect(
      ciShards(push, git, () => {
        throw new Error('Unavailable')
      }),
    ).toEqual(all)
  })

  it('keeps the existing required check and fails it when any independent runner does not succeed', () => {
    const shards = workflow.jobs['native-ui-shards']
    expect(shards.needs).toBe('ui-plan')
    expect(shards.strategy.matrix.shard).toBe('${{ fromJSON(needs.ui-plan.outputs.shards) }}')
    const planner = workflow.jobs['ui-plan']
    expect(planner.outputs.shards).toBe('${{ steps.plan.outputs.shards }}')
    const plan = planner.steps.find((step: { id?: string }) => step.id === 'plan')
    expect(planner.permissions).toEqual({ contents: 'read', actions: 'read' })
    expect(plan.env.BASE_SHA).toBe('${{ github.event.pull_request.base.sha || github.event.before }}')
    expect(plan.env.GH_TOKEN).toBe("${{ github.event_name == 'push' && github.token || '' }}")
    expect(plan.env.PR_HEAD_REPO).toBe('${{ github.event.pull_request.head.repo.full_name }}')
    expect(plan.run).toContain('node scripts/ci-coverage.ts')
    expect(workflow.jobs['published-compatibility']).toMatchObject({
      needs: 'ui-plan',
      if: `needs.ui-plan.outputs.shards != '["docs"]'`,
    })
    expect(workflow.jobs['install-transferred-tarball'].needs).toBe('published-compatibility')
    const docs = shards.steps.find((step: { run?: string }) => step.run?.includes('documentation.spec.ts'))
    expect(docs.if).toBe("matrix.shard == 'docs'")
    expect(docs.run).toContain('pnpm format:check')
    expect(shards.strategy['fail-fast']).toBe(false)
    const evidence = shards.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'))
    expect(evidence.if).toBe('failure()')
    expect(evidence.with.name).toBe(
      'native-ui-failures-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}',
    )
    expect(shards.steps.filter((step: { run?: string }) => step.run === 'pnpm typecheck:e2e')).toMatchObject([
      { if: 'matrix.shard == 1' },
    ])
    expect(shards.steps.filter((step: { run?: string }) => step.run?.includes('scripts/test-e2e.mjs'))).toMatchObject([
      { if: "matrix.shard == 'docs'", run: 'node scripts/test-e2e.mjs test/e2e/registry-catalog.e2e.ts' },
      {
        if: "matrix.shard != 'docs'",
        run: 'node scripts/test-e2e.mjs --ci-shard "${{ matrix.shard }}/${{ strategy.job-total }}"',
      },
    ])
    const required = workflow.jobs['native-ui']
    for (const job of [planner, shards, required]) {
      expect(job['continue-on-error']).toBeUndefined()
      for (const step of job.steps) expect(step['continue-on-error']).toBeUndefined()
    }
    expect(required.name).toBe('Native UI parity (exact source scaffold)')
    expect(required.needs).toEqual(['ui-plan', 'native-ui-shards', 'windows-file-links'])
    expect(required.if).toBe('always()')
    expect(required.steps[0].env.SHARD_RESULT).toBe('${{ needs.native-ui-shards.result }}')
    expect(required.steps[0].env.WINDOWS_PLANNED).toBe('${{ needs.ui-plan.outputs.windows_links }}')
    expect(required.steps[0].env.WINDOWS_RESULT).toBe('${{ needs.windows-file-links.result }}')
    const config = readFileSync(new URL('../../test/e2e/vitest.config.mjs', import.meta.url), 'utf8')
    expect(config).toContain('fileParallelism: false')
    expect(config).toContain('retry: 0')
  })

  it('caches only dependency content and browser binaries, keyed by lock and toolchain', () => {
    for (const job of [
      workflow.jobs['published-compatibility'],
      workflow.jobs['native-ui-shards'],
      workflow.jobs['install-transferred-tarball'],
    ]) {
      const caches = job.steps.filter((step: { uses?: string }) => step.uses?.startsWith('actions/cache@'))
      expect(caches.length).toBeGreaterThan(0)
      for (const cache of caches) {
        expect(cache.with.path).toMatch(
          /^(?:\$\{\{ runner.temp \}\}\/pnpm-store-(?:host|plugin)|~\/\.cache\/ms-playwright)$/,
        )
        expect(cache.with.key).toContain(
          '${{ runner.os }}-${{ runner.arch }}-node${{ steps.node.outputs.node-version }}',
        )
        expect(cache.with.key).toContain('hashFiles(')
        expect(cache.with).not.toHaveProperty('restore-keys')
      }
    }
    const installGate = readFileSync(new URL('../../scripts/install-gate.ts', import.meta.url), 'utf8')
    expect(installGate).toContain("npm_config_store_dir: join(tempRoot, 'pnpm-store')")
  })

  it('installs the frozen Windows upgrade baseline before both old readers run as the ordinary user', () => {
    const steps = workflow.jobs['published-compatibility'].steps
    const baseline = steps.find((step: { with?: { path?: string } }) => step.with?.path === '.local/upgrade-baseline')
    expect(baseline).toMatchObject({
      if: "runner.os == 'Windows'",
      with: {
        ref: '94784c3e7193ee0ed3c3d42361a27d64d9f98ff1',
        'persist-credentials': false,
        'sparse-checkout-cone-mode': false,
        'sparse-checkout': '/package.json\n/pnpm-lock.yaml\n/pnpm-workspace.yaml\n',
      },
    })
    const ordinary = steps.findIndex((step: { run?: string }) => step.run === './scripts/run-windows-user-ci.ps1')
    expect(ordinary).toBeGreaterThan(steps.indexOf(baseline))
    const capture = steps.findIndex((step: { run?: string }) => step.run === 'node scripts/check-windows-capture.mjs')
    expect(capture).toBeGreaterThan(-1)
    expect(capture).toBeLessThan(ordinary)
    expect(steps[capture].if).toContain("runner.os == 'Windows'")
    expect(steps[capture].if).toContain("github.event_name == 'push' || github.event_name == 'workflow_dispatch'")
    expect(steps[capture].if).not.toContain('pull_request')
    const script = readFileSync(new URL('../../scripts/windows-user-ci.ps1', import.meta.url), 'utf8')
    expect(script).toContain("Join-Path '.local/upgrade-baseline' $file")
    expect(script).toContain('pnpm@10.7.0')
    expect(script).toContain('Push-Location $releasedProject')
    const install = 'node $legacyPnpm install --frozen-lockfile --package-import-method=copy'
    expect(script).toContain(install)
    for (const command of [
      'verify-session-upgrade.mjs --windows-state (Join-Path $AuditRoot $previous[0].filename)',
      'verify-sidecar-upgrade.mjs (Join-Path $AuditRoot $baseline[0].filename)',
    ]) {
      const check = 'node scripts/' + command + ' $packed[0].filename $releasedProject'
      expect(script.indexOf(check)).toBeGreaterThan(script.indexOf(install))
    }
  })

  it('upgrades from the pinned release using the Linux tarball verified after transfer', () => {
    const steps = workflow.jobs['install-transferred-tarball'].steps
    const baseline = steps.find((step: { with?: { path?: string } }) => step.with?.path === '.local/upgrade-baseline')
    expect(baseline).toMatchObject({
      with: {
        ref: 'b760457d3e45d66bef82976c5b900c515b2fedea',
        'persist-credentials': false,
        'sparse-checkout-cone-mode': false,
        'sparse-checkout': '/package.json\n/pnpm-lock.yaml\n/pnpm-workspace.yaml\n',
      },
    })
    const verify = steps.find((step: { id?: string }) => step.id === 'verified')
    expect(verify.env.EXPECTED_SHA256).toBe('${{ needs.published-compatibility.outputs.linux-sha256 }}')
    expect(verify.run).toContain('sha256sum -c "$manifest"')
    const upgrade = steps.find((step: { run?: string }) => step.run?.includes('node scripts/verify-cli-upgrade.mjs'))
    expect(steps.indexOf(upgrade)).toBeGreaterThan(steps.indexOf(baseline))
    expect(upgrade.env.TARBALL).toBe('${{ steps.verified.outputs.tarball }}')
    expect(upgrade.run).toContain('cd "$baseline" && pnpm install --frozen-lockfile')
    expect(upgrade.run).toContain('@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.5')
    expect(upgrade.run).toContain('node scripts/verify-cli-upgrade.mjs "$RUNNER_TEMP/$release" "$TARBALL" "$baseline"')
  })

  it.each([
    ['verify-session-upgrade.mjs', ['--windows-state'], '0.2.3-alpha.4'],
    ['verify-session-upgrade.mjs', [], '0.2.3-alpha.3'],
    ['verify-sidecar-upgrade.mjs', [], '0.2.3-alpha.4'],
    ['verify-cli-upgrade.mjs', [], '0.2.3-alpha.4'],
  ] as const)(
    'rejects an omitted or mismatched released project before unpacking in %s %j',
    (script, options, version) => {
      const run = (...args: string[]) => {
        const result = spawnSync(process.execPath, ['scripts/' + script, ...options, 'old.tgz', 'new.tgz', ...args], {
          cwd: root,
          encoding: 'utf8',
        })
        expect(result.status).toBe(1)
        return result.stderr
      }
      expect(run()).toContain('Expected RELEASED.tgz CANDIDATE.tgz RELEASED_PROJECT')
      expect(run(root)).toContain('Expected DSH ' + version + ' in ')
    },
  )

  it('covers every fixture once and every native parity profile once across all shards', () => {
    const files = e2eInventory(root)
    const shards = createE2eShards(files)
    expect(shards).toHaveLength(E2E_SHARD_COUNT)
    const ordinary = shards.flatMap((shard) => shard.files.filter((file) => file !== NATIVE_PARITY_FILE))
    expect(ordinary.sort()).toEqual(files.filter((file) => file !== NATIVE_PARITY_FILE).sort())
    expect(shards.flatMap((shard) => shard.nativeParityProfiles).sort()).toEqual([...NATIVE_PARITY_PROFILES].sort())
    for (const shard of shards) {
      expect(shard.files.length).toBeGreaterThan(0)
      expect(shard.files.includes(NATIVE_PARITY_FILE)).toBe(shard.nativeParityProfiles.length > 0)
    }
    expect(shards.filter((shard) => !shard.nativeParityProfiles.length)).toHaveLength(1)
    expect(createE2eShards([...files].reverse())).toEqual(shards)
    const added = 'test/e2e/future-regression.e2e.ts'
    expect(
      createE2eShards([...files, added])
        .flatMap((shard) => shard.files)
        .filter((file) => file === added),
    ).toHaveLength(1)
  })

  it('rejects an invalid inventory or shard instead of silently narrowing required coverage', () => {
    const files = e2eInventory(root)
    expect(() => createE2eShards([...files, files[0]!])).toThrow('unique files')
    expect(() => createE2eShards(files.filter((file) => file !== NATIVE_PARITY_FILE))).toThrow('native parity')
    expect(() => createE2eShards([NATIVE_PARITY_FILE])).toThrow('empty shard')
    for (const value of ['0/4', '5/4', '1/3', '1/4extra', '', '1'])
      expect(() => selectE2eShard(value, files)).toThrow('E2E shard')
    expect(selectE2eShard('4/4', files)).toEqual(createE2eShards(files)[3])
    expect(nativeParityProfiles(undefined)).toEqual([...NATIVE_PARITY_PROFILES])
    expect(nativeParityProfiles('devin,codex')).toEqual(['devin', 'codex'])
    for (const value of ['', 'devin,devin', 'unknown', 'devin,'])
      expect(() => nativeParityProfiles(value)).toThrow('nonempty, unique subset')
  })
})
