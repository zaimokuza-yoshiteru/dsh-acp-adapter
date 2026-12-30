import { existsSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, relative as relativePath, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { valid } from 'semver'
import { describe, expect, it } from 'vitest'
import { developmentBranch } from '../../scripts/ci-runs.ts'

const root = new URL('../..', import.meta.url)
const rootPath = fileURLToPath(root)

function read(path: string): string {
  return readFileSync(new URL(path, root), 'utf8')
}

function documentationLinks(path: string): string[] {
  const contents = read(path)
  return [
    ...[...contents.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1]!),
    ...[...contents.matchAll(/<(?:img|a)\b[^>]*\b(?:src|href)="([^"]+)"/g)].map((match) => match[1]!),
  ]
}

// All package checks share one dry-run manifest.
let manifest: Set<string> | undefined
function packedPaths(): Set<string> {
  if (manifest) return manifest
  const cache = mkdtempSync(resolve(tmpdir(), 'dsh-acp-doc-pack-'))
  try {
    const output = execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['--cache', cache, 'pack', '--dry-run', '--json', '--ignore-scripts'],
      {
        cwd: rootPath,
        env: { ...process.env, npm_config_update_notifier: 'false' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        timeout: 30_000,
      },
    )
    const parsed: unknown = JSON.parse(output)
    const tarball = Array.isArray(parsed)
      ? parsed[0]
      : parsed !== null && typeof parsed === 'object'
        ? Object.values(parsed)[0]
        : undefined
    if (tarball === undefined || tarball === null || typeof tarball !== 'object' || !('files' in tarball)) {
      throw new Error('npm pack --dry-run returned an unsupported manifest shape')
    }
    const files = (tarball as { files: unknown }).files
    if (
      !Array.isArray(files) ||
      !files.every(
        (file): file is { path: string } =>
          file !== null && typeof file === 'object' && 'path' in file && typeof file.path === 'string',
      )
    ) {
      throw new Error('npm pack --dry-run manifest has no valid file list')
    }
    manifest = new Set(files.map((file) => file.path.replaceAll('\\', '/')))
    return manifest
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
}

describe('public documentation contract', () => {
  const pkg = JSON.parse(read('package.json')) as { name: string; version: string; engines: { dsh: string } }

  it('ships both READMEs and keeps contributor-only instructions out of the package', () => {
    const packed = packedPaths()
    expect(packed.has('README.md')).toBe(true)
    expect(packed.has('README.en.md')).toBe(true)
    expect(packed.has('docs/releasing.md')).toBe(false)
    expect([...packed].some((path) => path.startsWith('SECURITY'))).toBe(false)
    expect(read('README.md')).toContain('[English](README.en.md)')
    expect(read('README.en.md')).toContain('[中文](README.md)')
  }, 45_000)

  it('matches the package, target host and CI branch in both README install guides', () => {
    const zh = read('README.md')
    const en = read('README.en.md')
    const installPairs = (guide: string) =>
      [...guide.matchAll(/^\|\s*([^|\s]+)\s*\|\s*`@zaimokuza\/dsh-acp-adapter@([^`]+)`\s*\|/gm)].map(
        ([, dsh, adapter]) => ({ dsh, adapter }),
      )
    const pairs = installPairs(zh)
    expect(pairs).toEqual(installPairs(en))
    expect(pairs.length).toBeGreaterThanOrEqual(2)
    for (const { dsh, adapter } of pairs) {
      expect(valid(dsh)).toBe(dsh)
      expect(valid(adapter)).toBe(adapter)
    }
    expect(zh).toContain('插件 → 添加插件')
    expect(zh).toContain('显示预发布版本')
    expect(en).toContain('Plugins → Add plugin')
    expect(en).toContain('Show prereleases')
    const current = pairs.find(({ adapter }) => adapter === pkg.version)
    expect(current?.dsh).toBe(pkg.engines.dsh)
    for (const guide of [zh, en]) {
      for (const agent of ['Devin', 'Codex', 'Claude Agent', 'OpenCode', 'Antigravity', 'CodeBuddy'])
        expect(guide).toContain(agent)
      expect(guide).toContain(`/releases/tag/dsh-v${pkg.engines.dsh}`)
      expect(guide).toContain(`badge.svg?branch=${developmentBranch(pkg.engines.dsh, 'v' + pkg.version)}&`)
      expect(guide).not.toMatch(/尚未发布|is unpublished|\.tgz`/)
      const bare = '\n' + pkg.name + '\n'
      expect(guide).toContain(bare)
      expect(guide.indexOf(bare)).toBeLessThan(guide.indexOf('| DSH'))
      expect(guide).toContain('`latest`')
      expect(guide).not.toMatch(/\badd\s+@zaimokuza\/dsh-acp-adapter(?:\s|$)/m)
    }
  })

  it('ships localized in-app guidance independently of the repository README', () => {
    const packed = packedPaths()
    for (const language of ['zh', 'en']) {
      const metadata = JSON.parse(read(`locale/${language}.json`)) as { meta: { detail: string } }
      expect(metadata.meta.detail).not.toMatch(/^README/)
      expect(packed.has(metadata.meta.detail), `${language} detail must ship with the plugin`).toBe(true)
      const readme = language === 'zh' ? 'README.md' : 'README.en.md'
      for (const scene of ['conversation', 'agents']) {
        expect(documentationLinks(readme)).toContain(`docs/images/${scene}-${language}.png`)
      }
      const anchor = language === 'zh' ? '连接-agent' : 'connect-an-agent'
      const packageSpec = `${pkg.name}@${pkg.version}`
      for (const guide of [read(metadata.meta.detail), read(readme)]) expect(guide).toContain(packageSpec)
      expect(read(metadata.meta.detail)).toContain(pkg.engines.dsh)
      expect(documentationLinks(metadata.meta.detail).filter((link) => link.includes(`/${readme}#`))).toEqual([
        `https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v${pkg.version}/${readme}#${anchor}`,
      ])
    }
  }, 45_000)

  it('keeps user and contributor guide links resolvable', () => {
    for (const path of [
      'README.md',
      'README.en.md',
      'AGENTS.md',
      ...globSync('docs/*.md', { cwd: rootPath }).map((path) => path.replaceAll('\\', '/')),
      'test/e2e/README.md',
      'test/e2e/windows-desktop.md',
      ...globSync('.agents/skills/*/SKILL.md', { cwd: rootPath }).map((path) => path.replaceAll('\\', '/')),
    ]) {
      for (const link of documentationLinks(path)) {
        const githubBlob = link.match(
          /^https:\/\/github\.com\/zaimokuza-yoshiteru\/dsh-acp-adapter\/blob\/main\/([^?#]+)/,
        )
        if (githubBlob) {
          const repoTarget = decodeURIComponent(githubBlob[1]!)
          expect(existsSync(resolve(rootPath, repoTarget)), `${path} -> ${link}`).toBe(true)
          continue
        }
        if (/^(?:https?:|mailto:)/.test(link)) continue
        const target = new URL(link, new URL(path, root))
        expect(existsSync(target), `${path} -> ${link}`).toBe(true)
        if (target.hash && target.pathname.endsWith('.md')) {
          const headings = [...readFileSync(target, 'utf8').matchAll(/^#{1,6} (.+)$/gm)].map(([, title]) =>
            title!.trim().toLowerCase().replaceAll(' ', '-'),
          )
          expect(headings, `${path} -> ${link}`).toContain(decodeURIComponent(target.hash.slice(1)))
        }
      }
    }
  })

  it('keeps relative links from every shipped guide available in the published tarball', () => {
    const packed = packedPaths()
    for (const path of packed) {
      if (!path.endsWith('.md')) continue
      for (const link of documentationLinks(path)) {
        if (/^(?:https?:|mailto:|#)/.test(link)) continue
        const target = link.split('#', 1)[0]!
        const relative = resolve(dirname(resolve(rootPath, path)), target)
        const packagePath = relativePath(rootPath, relative).replaceAll('\\', '/')
        expect(packed.has(packagePath), `${path} -> ${link} (${packagePath})`).toBe(true)
      }
    }
  }, 45_000)
})
