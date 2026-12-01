#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pinned = readFileSync(join(root, '.nvmrc'), 'utf8').trim()
const node = process.versions.node
const [major, minor, patch] = node.split('.').map(Number)
const inEngines =
  (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
  (major === 26 && (minor > 13 || (minor === 13 && patch >= 1))) ||
  major > 26
const ua = process.env.npm_config_user_agent ?? ''
const pnpm = ua.match(/pnpm\/([\d.]+)/)?.[1] ?? null

console.log(`[toolchain] node=${node} pnpm=${pnpm ?? 'n/a'} pinned-node=${pinned}`)

if (!inEngines) {
  console.error(`[toolchain] FAIL: node ${node} 不在 engines 范围 ^24.22.3 || >=26.13.1`)
  process.exit(1)
}
if (node !== pinned) {
  console.warn(`[toolchain] WARN: node ${node} !== 开发固定版本 ${pinned}（.nvmrc）；测试通过不代表发布工具链一致`)
}
