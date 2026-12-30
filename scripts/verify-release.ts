#!/usr/bin/env node
/**
 * npm 发布引用门：只允许从与 package.json 版本完全匹配的 Git tag 发布。
 * 先发布到独立通道。完成安装验收后，匹配 DSH 的 RC 或正式版才能单独设为 latest。
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseChannel } from './release-channel.ts'
import { DSH_SOURCE_VERSION } from './dsh-target.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as typeof import('../package.json')
const version = String(pkg.version ?? '')
const refType = process.env.GITHUB_REF_TYPE

function exactHeadTag() {
  try {
    return execFileSync('git', ['describe', '--tags', '--exact-match', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch {
    return undefined
  }
}

const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME ?? exactHeadTag()

const distTag = releaseChannel(version)
if (!distTag) {
  throw new Error(`package.json version 必须是正式版或带数字序号的 rc、alpha 版本: ${version || '<empty>'}`)
}
if (refType !== undefined && refType !== 'tag') {
  throw new Error(`发布工作流必须从 Git tag 运行，当前 ref type: ${refType}`)
}

const expectedTag = `v${version}`
if (tag !== expectedTag) {
  throw new Error(`发布 tag 必须等于 ${expectedTag}，当前值: ${tag ?? '<missing>'}`)
}

const hostDevDependencies = Object.entries(pkg.devDependencies ?? {}).filter(
  ([name]) => name.startsWith('@deepseek-ai/dsh-') || name === '@deepseek-ai/dsh',
)
if (
  hostDevDependencies.length === 0 ||
  hostDevDependencies.some(([, version]) => version !== DSH_SOURCE_VERSION) ||
  Object.values(pkg.devDependencies ?? {}).some((version) => /^(?:link:|file:|workspace:)/.test(version))
) {
  throw new Error(
    `Release target ${DSH_SOURCE_VERSION} has not passed the published-package lane; finish the published development dependency migration before publishing`,
  )
}

const tarball = `${String(pkg.name).replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`
const output = process.env.GITHUB_OUTPUT
if (output) {
  appendFileSync(output, `dist-tag=${distTag}\ntarball=${tarball}\n`)
}

console.log(`[release] ${expectedTag} -> npm ${distTag}; tarball=${tarball}`)
