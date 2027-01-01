import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadWorkflow } from '../support/workflows.ts'

const root = new URL('../..', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
type Step = { id?: string; uses?: string; run?: string; if?: string; with?: Record<string, string> }
type Job = { uses?: string; steps?: Step[]; permissions?: Record<string, string> }

function verifyRelease(version: string, refType = 'tag', devDependencies = pkg.devDependencies) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-acp-release-'))
  const output = join(directory, 'output')
  try {
    mkdirSync(join(directory, 'scripts'))
    for (const file of ['verify-release.ts', 'dsh-target.ts', 'release-channel.ts'])
      cpSync(new URL(`scripts/${file}`, root), join(directory, 'scripts', file))
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ ...pkg, version, devDependencies }))
    execFileSync(process.execPath, [join(directory, 'scripts/verify-release.ts')], {
      stdio: 'pipe',
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: `v${version}` },
    })
    return readFileSync(output, 'utf8')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('npm release contract', () => {
  it.each([
    ['1.2.3-alpha.1', 'alpha'],
    ['1.2.3-rc.1', 'next'],
    ['1.2.3', 'stable'],
  ])('routes release %s to %s', (version, distTag) => {
    const output = verifyRelease(version)
    expect(output).toContain(`dist-tag=${distTag}\n`)
    expect(output).toContain(`tarball=zaimokuza-dsh-acp-adapter-${version}.tgz`)
  })

  it.each(['1.2.3-latest.1', '1.2.3-beta.2', '1.2.3-rc.latest', '1.2.3-rc.02', '01.2.3'])(
    'rejects an unrecognized release channel %s',
    (version) => {
      expect(() => verifyRelease(version)).toThrow('package.json version')
    },
  )

  it('blocks local source dependencies from publishing', () => {
    expect(() =>
      verifyRelease(pkg.version, 'tag', { ...pkg.devDependencies, '@deepseek-ai/dsh-llm': 'link:../source' }),
    ).toThrow('has not passed the published-package lane')
  })

  it('rejects a branch ref even when its name resembles the expected tag', () => {
    expect(() => verifyRelease(pkg.version, 'branch')).toThrow('ref type: branch')
  })

  const workflow = loadWorkflow('publish')
  const { pack, publish, 'github-release': release, 'registry-notification': notification } = workflow.jobs

  const defaults = loadWorkflow('npm-default')
  const plan = defaults.jobs['plan-default']
  const promote = defaults.jobs['promote-default']
  const verify = defaults.jobs['verify-default']
  const commands = (job: Job) => job.steps?.map((step) => step.run).join('\n') ?? ''

  it('dispatches the same tag only after a successful RC release, outside both OIDC jobs', () => {
    const queue = workflow.jobs['queue-default']
    expect(queue).toMatchObject({
      needs: ['pack', 'github-release'],
      if: "github.ref_type == 'tag' && needs.pack.outputs.dist-tag == 'next'",
      permissions: { actions: 'write' },
    })
    expect(queue.steps).toHaveLength(1)
    expect(queue.steps[0].env).toEqual({ GH_TOKEN: '${{ github.token }}' })
    expect(commands(queue)).toContain('actions/workflows/npm-default.yml/dispatches')
    expect(commands(queue)).toContain('-f ref="$GITHUB_REF_NAME"')
    expect(commands(queue)).toContain('inputs[install_verified]=true')
    expect(commands(queue)).not.toMatch(/run watch|npm (publish|dist-tag)/)
    for (const job of Object.values<Job>(workflow.jobs)) {
      if (job !== queue) expect(job.permissions?.actions).not.toBe('write')
    }
  })

  it('retains manual preview and verifies both installation paths before requesting approval', () => {
    expect(defaults.concurrency).toEqual(workflow.concurrency)
    expect(defaults.concurrency).toMatchObject({ group: 'npm-publish', queue: 'max', 'cancel-in-progress': false })
    expect(Object.keys(defaults.on)).toEqual(['workflow_dispatch'])
    expect(JSON.stringify(defaults)).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|npm publish/)
    expect([plan, verify].every((job) => job.permissions?.['id-token'] === undefined)).toBe(true)
    expect(defaults.on.workflow_dispatch.inputs.install_verified.default).toBe(false)
    expect(plan.if).toBe("github.ref_type == 'tag'")
    expect(commands(plan)).toContain('node scripts/ci-runs.ts')
    expect(commands(plan)).toContain('gh release download')
    expect(commands(plan)).toContain('node scripts/npm-default.ts plan')
    expect(commands(plan)).toContain('install-gate.ts --spec "@zaimokuza/dsh-acp-adapter@${GITHUB_REF_NAME#v}"')
    const upgrade = plan.steps.find((s: Step) => s.run?.includes('--update-spec'))
    expect(upgrade.if).toBe("steps.plan.outputs.change == 'true'")
    expect(upgrade.env).toEqual({
      PREVIOUS: '${{ steps.plan.outputs.previous }}',
      PREVIOUS_DSH: '${{ steps.plan.outputs.previousHost }}',
      TARGET_DSH: '${{ steps.plan.outputs.target }}',
    })
    expect(upgrade.run).toContain('"@deepseek-ai/dsh@$PREVIOUS_DSH"')
    expect(upgrade.run).toContain('--baseline-host-root "$baseline"')
    expect(upgrade.run).toContain('--spec "@zaimokuza/dsh-acp-adapter@$PREVIOUS"')
    expect(upgrade.run).toContain('--update-spec "@zaimokuza/dsh-acp-adapter@${GITHUB_REF_NAME#v}"')
    expect(upgrade).not.toHaveProperty('continue-on-error')
    expect(promote).toMatchObject({
      needs: 'plan-default',
      environment: 'npm-publish',
      permissions: { contents: 'read', 'id-token': 'write' },
    })
    expect(promote.if).toBe("inputs.install_verified && needs.plan-default.outputs.change == 'true'")
    expect(commands(promote)).toContain('npm_config_fetch_retries=0')
    expect(commands(promote)).toMatch(/npm-default\.ts recheck\s+[^\n]*dist-tag add [^\n]+ latest/)
    expect(commands(promote)).not.toMatch(/pnpm install|npm publish/)
    expect(verify.needs).toEqual(['plan-default', 'promote-default'])
    expect(commands(verify)).toContain('node scripts/install-gate.ts --spec @zaimokuza/dsh-acp-adapter\n')
    expect(commands(plan) + commands(verify)).not.toMatch(/dist-tag add|npm publish/)
  })

  it('publishes a verified tag with OIDC only in the protected npm job', () => {
    expect(workflow.on.push).toEqual({ tags: ['v*'] })
    expect(workflow.on).toHaveProperty('workflow_dispatch')
    expect(workflow.permissions).toEqual({ contents: 'read', actions: 'read' })
    expect(pack.outputs.sha256).toBe('${{ steps.digest.outputs.sha256 }}')
    expect(pack.steps.find((s: Step) => s.id === 'digest').run).toContain('sha256sum')
    expect(workflow.jobs['windows-file-links']).toEqual({
      needs: 'pack',
      uses: './.github/workflows/windows-file-links.yml',
      with: { artifact: 'npm-release-tarball', sha256: '${{ needs.pack.outputs.sha256 }}' },
    })
    expect(publish).toMatchObject({
      needs: ['pack', 'windows-file-links'],
      environment: 'npm-publish',
      permissions: { 'id-token': 'write', contents: 'read' },
    })
    expect(JSON.stringify(workflow)).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|corepack/)
    expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/)
    const manager = pack.steps.find((s: Step) => s.uses?.startsWith('pnpm/action-setup@'))
    expect(manager).toBeDefined()
    expect(manager.with?.version).toBeUndefined()
    for (const job of Object.values<Job>(workflow.jobs)) {
      if (job !== publish) expect(job.permissions?.['id-token']).toBeUndefined()
      if (job !== release) expect(job.permissions?.contents).not.toBe('write')
      if (job !== notification) expect(job.permissions?.issues).not.toBe('write')
    }
  })

  it('pins external actions consistently across workflows', () => {
    const pins = new Map<string, string>()
    for (const file of readdirSync(new URL('.github/workflows/', root)).filter((name) => /\.ya?ml$/.test(name))) {
      const jobs = loadWorkflow(file).jobs
      for (const job of Object.values<Job>(jobs)) {
        for (const { uses } of [job, ...(job.steps ?? [])]) {
          if (!uses || uses.startsWith('./')) continue
          expect(uses, file).toMatch(/^[\w./-]+@[a-f0-9]{40}$/)
          const action = uses.split('@')[0]!
          expect(uses, file).toBe(pins.get(action) ?? uses)
          pins.set(action, uses)
        }
      }
    }
    expect(pins.has('actions/checkout')).toBe(true)
  })

  it('validates the tag, freezes the Registry and tests the exact packed artifact before upload', () => {
    expect(pack['runs-on']).toBe('ubuntu-24.04')
    expect(pack.steps.find((step: Step) => step.run === 'node scripts/ci-runs.ts')).toMatchObject({
      env: { GH_TOKEN: '${{ github.token }}' },
    })
    const steps: Step[] = pack.steps
    const commands = steps.map((step) =>
      (step.run ?? '')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('#'))
        .join('\n'),
    )
    const order = [
      'node scripts/verify-release.ts',
      'node scripts/ci-runs.ts',
      "node scripts/sync-release-registry.ts --reuse ${{ steps.registry-checkpoint.outputs.result == 'true' && '--require-frozen' || '' }}",
      'pnpm install --frozen-lockfile',
      'npm pack --pack-destination dist/npm',
      'node scripts/install-gate.ts --tgz "dist/npm/${{ steps.release.outputs.tarball }}"',
    ]
    let previous = -1
    for (const command of order) {
      const index = commands.findIndex((run) => run.includes(command))
      expect(index, command).toBeGreaterThan(previous)
      expect(steps[index]?.if).toBeUndefined()
      expect(steps[index]).not.toHaveProperty('continue-on-error')
      previous = index
    }
    expect(pack.if).toBeUndefined()
    expect(pack['continue-on-error']).toBeUndefined()
    expect(pkg.scripts.prepack).toBe('pnpm run ci:published')
    expect(commands.filter((run) => run.includes('npm pack '))).toHaveLength(1)
    expect(commands.join('\n')).not.toMatch(/--ignore-scripts|pnpm (?:typecheck|test|build)/)
    const upload = steps.findIndex(
      (step) => step.uses?.startsWith('actions/upload-artifact@') && step.with?.name === 'npm-release-tarball',
    )
    expect(upload).toBeGreaterThan(previous)
    expect(steps[upload]?.with?.path).toBe('dist/npm/${{ steps.release.outputs.tarball }}')
    for (const job of [publish, release])
      expect(job.steps).toContainEqual(
        expect.objectContaining({
          uses: expect.stringMatching(/^actions\/download-artifact@/),
          with: { name: 'npm-release-tarball', path: 'dist/npm' },
        }),
      )
    expect(
      publish.steps.some((step: Step) =>
        step.run?.includes(
          'npm publish "dist/npm/${{ needs.pack.outputs.tarball }}" --access public --tag "${{ needs.pack.outputs.dist-tag }}"',
        ),
      ),
    ).toBe(true)
  })

  it('restores the frozen snapshot and keeps fallback reporting independent of publication', () => {
    expect(pack.steps.find((s: Step) => s.id === 'registry-checkpoint').with.script).toContain(
      "item.name === 'release-registry-snapshot'",
    )
    expect(pack.steps.find((s: Step) => s.uses?.startsWith('actions/download-artifact@'))).toMatchObject({
      if: "steps.registry-checkpoint.outputs.result == 'true'",
      with: { name: 'release-registry-snapshot', path: '.local/registry-release' },
    })
    expect(notification).toMatchObject({
      needs: 'pack',
      if: "always() && needs.pack.outputs.registry-status == 'fallback'",
      'continue-on-error': true,
      permissions: { issues: 'write' },
    })
  })

  it('gates GitHub writes on successful npm publication', () => {
    expect(release.if).toBeUndefined()
    expect(publish.if).toBeUndefined()
    expect(release.needs).toEqual(['pack', 'publish'])
    expect(release.permissions).toEqual({ contents: 'write' })
    const commands = release.steps.map((s: Step) => s.run)
    expect(commands).toContain(
      'node scripts/github-release.ts --tarball "dist/npm/${{ needs.pack.outputs.tarball }}" --write',
    )
    expect(commands.join('\n')).not.toMatch(/npm publish|--backfill/)
  })

  it('derives the exact UI host checkout from the manifest', () => {
    const steps: Step[] = loadWorkflow('ci').jobs['native-ui-shards'].steps
    expect(steps.find((s) => s.id === 'dsh-target')?.run).toContain(
      'import { DSH_SOURCE_TAG } from "./scripts/dsh-target.ts"',
    )
    expect(steps.find((s) => s.with?.repository === 'deepseek-ai/deepseek-harness')?.with?.ref).toBe(
      '${{ steps.dsh-target.outputs.tag }}',
    )
  })
})
