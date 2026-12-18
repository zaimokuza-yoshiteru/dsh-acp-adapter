import { existsSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, relative as relativePath, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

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

// Both contracts inspect one dry-run manifest from this test process.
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
  it('publishes one concise Chinese README with an English companion', () => {
    const pkg = JSON.parse(read('package.json')) as { description?: string; files?: string[] }
    expect(pkg.files).toContain('README.md')
    expect(pkg.files).toContain('README.en.md')
    expect(pkg.files).not.toContain('docs/**/*.md')
    expect(pkg.files?.some((path) => path.startsWith('SECURITY'))).toBe(false)
    expect(read('README.md')).toContain('[English](README.en.md)')
    expect(read('README.en.md')).toContain('[中文](README.md)')
  })

  it('keeps the published install versions aligned in Chinese and English', () => {
    const zh = read('README.md')
    const en = read('README.en.md')
    const { name } = JSON.parse(read('package.json'))
    const installSpecs = (guide: string) =>
      [...guide.matchAll(/@zaimokuza\/dsh-acp-adapter@([\w.-]+)/g)].map((match) => match[1]).sort()
    expect(installSpecs(zh)).toEqual(installSpecs(en))
    expect(installSpecs(zh).length).toBeGreaterThanOrEqual(2)
    for (const spec of installSpecs(zh)) expect(spec).toMatch(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
    expect(zh).toContain('插件 → 添加插件')
    expect(zh).toContain('显示预发布版本')
    expect(en).toContain('Plugins → Add plugin')
    expect(en).toContain('Show prereleases')
    const commands = (guide: string) => guide.match(/^(?:npx @deepseek-ai\/dsh@\S+|dsh) plugin --profile .+$/gm)
    expect(commands(zh)).toEqual(commands(en))
    for (const guide of [zh, en]) {
      for (const agent of ['Devin', 'Codex', 'Claude']) expect(guide).toContain(agent)
      expect(guide).toContain(name)
      expect(guide).toContain('`latest`')
      expect(guide).not.toMatch(/\badd\s+@zaimokuza\/dsh-acp-adapter(?:\s|$)/m)
    }
  })

  it('ships localized in-app guidance independently of the repository README', () => {
    const packed = packedPaths()
    const pkg = JSON.parse(read('package.json')) as { name: string; version: string; engines: { dsh: string } }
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
      'docs/releasing.md',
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
        if (/^(?:https?:|mailto:|#)/.test(link)) continue
        const target = link.split('#', 1)[0]!
        expect(existsSync(resolve(dirname(resolve(rootPath, path)), target)), `${path} -> ${link}`).toBe(true)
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
