import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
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
const workflow = parse(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'))

describe('CI coverage and isolation', () => {
  it('uses a fixed offline Registry checkpoint across manual attempts with read-only permissions', () => {
    expect(workflow.on.workflow_dispatch.inputs.registry_checkpoint).toMatchObject({ type: 'boolean', default: false })
    const job = workflow.jobs['registry-checkpoint']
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

  it('runs one candidate workflow and skips tag/feature pushes without skipping main validation', () => {
    expect(workflow.on.push).toEqual({ branches: ['main'] })
    expect(workflow.on).toHaveProperty('pull_request')
    expect(workflow.on).toHaveProperty('workflow_dispatch')
    expect(workflow.concurrency).toEqual({
      group: 'ci-${{ github.event.pull_request.number || github.ref }}',
      'cancel-in-progress': true,
    })
    const publish = parse(readFileSync(new URL('../../.github/workflows/publish.yml', import.meta.url), 'utf8'))
    expect(publish.concurrency['cancel-in-progress']).toBe(false)
  })

  it('keeps the existing required check and fails it when any independent runner does not succeed', () => {
    const shards = workflow.jobs['native-ui-shards']
    expect(shards.strategy.matrix.shard).toEqual(Array.from({ length: E2E_SHARD_COUNT }, (_, index) => index + 1))
    expect(shards.strategy['fail-fast']).toBe(false)
    const evidence = shards.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'))
    expect(evidence.if).toBe('failure()')
    expect(evidence.with.name).toBe(
      'native-ui-failures-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}',
    )
    expect(shards.steps.filter((step: { run?: string }) => step.run === 'pnpm typecheck:e2e')).toMatchObject([
      { if: 'matrix.shard == 1' },
    ])
    expect(shards.steps).toContainEqual(
      expect.objectContaining({
        run: 'node scripts/test-e2e.mjs --ci-shard "${{ matrix.shard }}/3"',
      }),
    )
    const required = workflow.jobs['native-ui']
    expect(required.name).toBe('Native UI parity (exact source scaffold)')
    expect(required.needs).toBe('native-ui-shards')
    expect(required.if).toBe('always()')
    expect(required.steps[0].env.SHARD_RESULT).toBe('${{ needs.native-ui-shards.result }}')
    expect(required.steps[0].run).toBe('test "$SHARD_RESULT" = success')
    const config = readFileSync(new URL('../../test/e2e/vitest.config.mjs', import.meta.url), 'utf8')
    expect(config).toContain('fileParallelism: false')
    expect(config).toContain('retry: 0')
  })

  it('caches only dependency content and browser binaries, keyed by lock and toolchain', () => {
    for (const job of [workflow.jobs['published-compatibility'], workflow.jobs['native-ui-shards']]) {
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
    const script = readFileSync(new URL('../../scripts/windows-user-ci.ps1', import.meta.url), 'utf8')
    expect(script).toContain("Join-Path '.local/upgrade-baseline' $file")
    expect(script).toContain('pnpm@10.7.0')
    expect(script).toContain('Push-Location $releasedProject')
    const install = 'node $legacyPnpm install --frozen-lockfile --package-import-method=copy'
    expect(script).toContain(install)
    for (const command of [
      'verify-legacy-preset-upgrade.mjs --windows-state (Join-Path $AuditRoot $previous[0].filename)',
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
    const upgrade = steps.find((step: { run?: string }) => step.run?.includes('node scripts/verify-cli-upgrade.mjs'))
    expect(steps.indexOf(upgrade)).toBeGreaterThan(steps.indexOf(baseline))
    expect(upgrade.env.TARBALL).toBe('${{ steps.verified.outputs.tarball }}')
    expect(upgrade.run).toContain('cd "$baseline" && pnpm install --frozen-lockfile')
    expect(upgrade.run).toContain('@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.5')
    expect(upgrade.run).toContain('node scripts/verify-cli-upgrade.mjs "$RUNNER_TEMP/$release" "$TARBALL" "$baseline"')
  })

  it.each([
    ['verify-legacy-preset-upgrade.mjs', ['--windows-state'], '0.2.3-alpha.4'],
    ['verify-legacy-preset-upgrade.mjs', [], '0.2.3-alpha.3'],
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
    expect(new Set(ordinary).size).toBe(ordinary.length)
    expect(shards.flatMap((shard) => shard.nativeParityProfiles).sort()).toEqual([...NATIVE_PARITY_PROFILES].sort())
    expect(
      shards.every((shard) => shard.nativeParityProfiles.length > 0 && shard.files.includes(NATIVE_PARITY_FILE)),
    ).toBe(true)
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
    for (const value of ['0/3', '4/3', '1/2', '1/3extra', '', '1'])
      expect(() => selectE2eShard(value, files)).toThrow('E2E shard')
    expect(selectE2eShard('2/3', files)).toEqual(createE2eShards(files)[1])
    expect(nativeParityProfiles(undefined)).toEqual([...NATIVE_PARITY_PROFILES])
    expect(nativeParityProfiles('devin,codex')).toEqual(['devin', 'codex'])
    for (const value of ['', 'devin,devin', 'unknown', 'devin,'])
      expect(() => nativeParityProfiles(value)).toThrow('nonempty, unique subset')
  })
})
