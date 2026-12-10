import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = new URL('../..', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
const verifyRelease = fileURLToPath(new URL('scripts/verify-release.ts', root))
const actionUseLine = /^\s*(?:-\s*)?uses:.*$/gm
const pinnedExternalAction = /^\s*(?:-\s*)?uses:\s*[\w.-]+\/[\w.-]+@[a-f0-9]{40}\s+#\s*v\d+(?:\.\d+){0,2}\s*$/

function unpinnedActions(workflow: string): string[] {
  return (workflow.match(actionUseLine) ?? []).filter((line) => !pinnedExternalAction.test(line))
}

describe('npm release contract', () => {
  it.each([
    ['1.2.3-alpha.1', 'alpha'],
    ['1.2.3-rc.1', 'next'],
    ['1.2.3', 'latest'],
  ])('routes release %s to %s', (version, distTag) => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-acp-release-'))
    const output = join(directory, 'output')
    try {
      mkdirSync(join(directory, 'scripts'))
      for (const file of ['verify-release.ts', 'dsh-target.ts'])
        cpSync(new URL(`scripts/${file}`, root), join(directory, 'scripts', file))
      writeFileSync(join(directory, 'package.json'), JSON.stringify({ ...pkg, version }))
      execFileSync(process.execPath, [join(directory, 'scripts/verify-release.ts'), `v${version}`], {
        encoding: 'utf8',
        stdio: 'pipe',
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          GITHUB_REF_TYPE: 'tag',
          GITHUB_REF_NAME: `v${version}`,
        },
      })
      expect(readFileSync(output, 'utf8')).toContain(`dist-tag=${distTag}\n`)
      expect(readFileSync(output, 'utf8')).toContain(`tarball=zaimokuza-dsh-acp-adapter-${version}.tgz`)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('still blocks local source dependencies from publishing', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-acp-source-release-'))
    try {
      mkdirSync(join(directory, 'scripts'))
      for (const file of ['verify-release.ts', 'dsh-target.ts'])
        cpSync(new URL(`scripts/${file}`, root), join(directory, 'scripts', file))
      writeFileSync(
        join(directory, 'package.json'),
        JSON.stringify({
          ...pkg,
          devDependencies: { ...pkg.devDependencies, '@deepseek-ai/dsh-llm': 'link:../source' },
        }),
      )
      expect(() =>
        execFileSync(process.execPath, [join(directory, 'scripts/verify-release.ts'), `v${pkg.version}`], {
          stdio: 'pipe',
          env: { ...process.env, GITHUB_REF_TYPE: 'tag' },
        }),
      ).toThrow('has not passed the published-package lane')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('rejects a branch ref even when its name resembles the expected tag', () => {
    expect(() =>
      execFileSync(process.execPath, [verifyRelease], {
        stdio: 'pipe',
        env: { ...process.env, GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: `v${pkg.version}` },
      }),
    ).toThrow()
  })

  it('uses OIDC and never wires a long-lived npm token into the workflow', () => {
    const workflow = readFileSync(new URL('.github/workflows/publish.yml', root), 'utf8').replaceAll('\r\n', '\n')
    expect(workflow).toContain("tags:\n      - 'v*'")
    expect(workflow).toContain('workflow_dispatch:')
    // The root checkout supplies the pnpm version from its manifest, as in CI.
    expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/)
    expect(workflow).toMatch(/uses: pnpm\/action-setup@[^\n]+\n      - name:/)
    expect(workflow).not.toContain('corepack')
    expect(workflow).toContain('id-token: write')
    expect(workflow).toContain('environment: npm-publish')
    expect(workflow).toContain('npm publish "dist/npm/${{ needs.pack.outputs.tarball }}"')
    expect(workflow).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/)
  })

  it('pins every external action to a reviewed commit and documents its release tag', () => {
    const workflow = readFileSync(new URL('.github/workflows/publish.yml', root), 'utf8').replaceAll('\r\n', '\n')
    const matchedSteps = workflow.match(actionUseLine) ?? []
    expect(matchedSteps.length).toBeGreaterThan(0)
    expect(unpinnedActions(workflow)).toEqual([])

    const floatingCheckout = workflow.replace(
      'actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0',
      'actions/checkout@v6 # v6.1.0',
    )
    expect(unpinnedActions(floatingCheckout)).toEqual([expect.stringContaining('actions/checkout@v6 # v6.1.0')])
  })

  it('uses the rehearsed cache, pnpm and artifact pins in each consuming workflow', () => {
    const pinsIn = (file: string) =>
      readFileSync(new URL(`.github/workflows/${file}.yml`, root), 'utf8').match(
        /(?:pnpm\/action-setup|actions\/(?:cache|upload-artifact|download-artifact))@[^\s]+/g,
      ) ?? []
    const rehearsed = new Set(pinsIn('ci'))
    expect(rehearsed.size).toBe(4)
    for (const file of ['publish', 'devin-e2e', 'registry-sync']) {
      const pins = pinsIn(file)
      expect(pins.length).toBeGreaterThan(0)
      for (const pin of pins) expect(rehearsed.has(pin), `${file}: ${pin}`).toBe(true)
    }
  })

  it('checks release eligibility before installing development dependencies', () => {
    const workflow = readFileSync(new URL('.github/workflows/publish.yml', root), 'utf8')
    expect(workflow).not.toContain('if: ${{ false }}')
    expect(workflow).not.toContain('alpha-release-block')
    expect(workflow).toContain('pnpm install --frozen-lockfile')
    expect(workflow.indexOf('node scripts/verify-release.ts')).toBeLessThan(
      workflow.indexOf('pnpm install --frozen-lockfile'),
    )
  })

  it('runs validation through prepack once and gates the same tarball before publishing', () => {
    const workflow = readFileSync(new URL('.github/workflows/publish.yml', root), 'utf8')
    expect(pkg.scripts.prepack).toBe('pnpm run ci:published')
    expect(workflow).toContain('npm pack --pack-destination dist/npm')
    expect(workflow).not.toMatch(/--ignore-scripts|pnpm (?:typecheck|test|build)/)
    expect(workflow).toContain('node scripts/install-gate.ts --tgz "dist/npm/${{ steps.release.outputs.tarball }}"')
    expect(workflow.indexOf('npm pack --pack-destination')).toBeLessThan(
      workflow.indexOf('node scripts/install-gate.ts'),
    )
    expect(workflow).toContain('needs: pack')
  })

  it('derives the CI host checkout from the manifest instead of a second version declaration', () => {
    const workflow = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8')
    expect(workflow).toContain('ref: ${{ steps.dsh-target.outputs.tag }}')
    expect(workflow).toContain('import { DSH_SOURCE_TAG } from "./scripts/dsh-target.ts"')
    expect(workflow).not.toMatch(/ref: dsh-v/)
  })

  it('freezes optional Registry inputs before packing and keeps issue reporting outside the publish dependency', () => {
    const workflow = readFileSync(new URL('.github/workflows/publish.yml', root), 'utf8')
    expect(workflow).toContain('node scripts/sync-release-registry.ts --reuse')
    expect(workflow.indexOf('node scripts/sync-release-registry.ts')).toBeLessThan(
      workflow.indexOf('npm pack --pack-destination'),
    )
    expect(workflow).toContain("item.name === 'release-registry-snapshot'")
    expect(workflow).toContain("if: steps.registry-checkpoint.outputs.result == 'true'")
    expect(workflow).toContain(
      "node scripts/sync-release-registry.ts --reuse ${{ steps.registry-checkpoint.outputs.result == 'true' && '--require-frozen' || '' }}",
    )
    const notification = workflow.split('  registry-notification:')[1]!.split('  publish:')[0]!
    expect(notification).toContain("if: always() && needs.pack.outputs.registry-status == 'fallback'")
    expect(notification).toContain('continue-on-error: true')
    expect(notification).toContain('issues: write')
    const publish = workflow.split('  publish:')[1]!
    expect(publish).toContain('needs: pack')
    expect(publish).not.toContain('registry-notification')
    expect(publish).not.toContain('issues: write')
  })
})
