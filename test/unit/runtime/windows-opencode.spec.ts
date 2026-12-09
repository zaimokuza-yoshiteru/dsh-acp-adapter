import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { windowsOpenCodeExecutable } from '../../../src/runtime/process/windows-npm-launch.ts'
import { accountUsageLinks } from '../../../src/contract/account-usage.ts'
import { supportsOpenCodeProjectTools } from '../../../src/contract/opencode-project-tools.ts'
import { approvalReviewAgent } from '../../../src/contract/approval-review.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function install(global: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'open code npm '))
  roots.push(root)
  const pkg = join(root, 'node_modules', '@opencode', 'cli')
  const bin = global ? root : join(root, 'node_modules', '.bin')
  await mkdir(join(pkg, 'bin'), { recursive: true })
  await mkdir(bin, { recursive: true })
  const binary = join(pkg, 'bin', 'opencode.exe')
  await writeFile(binary, '')
  const manifest = { name: '@opencode/cli', bin: { opencode: './bin/opencode.exe' } }
  await writeFile(join(pkg, 'package.json'), JSON.stringify(manifest))
  const shim = join(bin, 'opencode.cmd')
  const content = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '"%dp0%\\' + (global ? 'node_modules' : '..') + '\\@opencode\\cli\\bin\\opencode.exe"   %*',
    '',
  ].join('\r\n')
  await writeFile(shim, content)
  const seam = { localExecution: true as const, resolveExecutable: vi.fn(async () => shim), spawn: vi.fn() }
  return { binary: await realpath(binary), shim, content, pkg, seam }
}

it.each([false, true])('resolves only the standard local or global npm native launcher (global=%s)', async (global) => {
  const f = await install(global)
  for (const command of [f.shim, 'opencode', 'opencode.cmd'])
    expect(await windowsOpenCodeExecutable(command, {}, f.seam, undefined, 'win32')).toBe(f.binary)
  await writeFile(
    join(f.pkg, 'package.json'),
    JSON.stringify({ name: '@opencode/cli', bin: { opencode: 'bin/opencode.exe' } }),
  )
  expect(await windowsOpenCodeExecutable(f.shim, {}, f.seam, undefined, 'win32')).toBe(f.binary)
  for (const text of [f.content + 'echo custom\r\n', f.content.replace('opencode.exe', 'other.exe')]) {
    await writeFile(f.shim, text)
    await expect(windowsOpenCodeExecutable(f.shim, {}, f.seam, undefined, 'win32')).rejects.toThrow(
      'Unsupported OpenCode',
    )
  }
  await writeFile(f.shim, f.content)
  await writeFile(
    join(f.pkg, 'package.json'),
    JSON.stringify({ name: 'local-wrapper', bin: { opencode: 'bin/opencode.exe' } }),
  )
  await expect(windowsOpenCodeExecutable(f.shim, {}, f.seam, undefined, 'win32')).rejects.toThrow(
    'Unsupported OpenCode',
  )
  await writeFile(
    join(f.pkg, 'package.json'),
    JSON.stringify({ name: '@opencode/cli', bin: { opencode: './other/opencode.exe' } }),
  )
  await expect(windowsOpenCodeExecutable(f.shim, {}, f.seam, undefined, 'win32')).rejects.toThrow(
    'Unsupported OpenCode',
  )
  expect(f.seam.spawn).not.toHaveBeenCalled()
})

it('preserves the configured argv when executable lookup resolves an ordinary binary', async () => {
  const seam = { localExecution: true as const, resolveExecutable: vi.fn(async () => process.execPath), spawn: vi.fn() }
  expect(await windowsOpenCodeExecutable('opencode', {}, seam, undefined, 'win32')).toBe('opencode')
})

it('keeps a remote command in its own execution environment', async () => {
  const f = await install(false)
  const remote = { spawn: f.seam.spawn, resolveExecutable: f.seam.resolveExecutable }
  expect(await windowsOpenCodeExecutable(f.shim, {}, remote, undefined, 'win32')).toBe(f.shim)
  expect(await windowsOpenCodeExecutable(f.shim, {}, f.seam, undefined, 'linux')).toBe(f.shim)
  expect(f.seam.resolveExecutable).not.toHaveBeenCalled()
})

it('recognizes the Windows profile for billing and project settings without enabling a reviewer by suffix', () => {
  const config = { name: 'OpenCode', command: 'C:\\OpenCode CLI\\opencode.cmd', args: ['acp'], env: {} }
  expect(accountUsageLinks('custom', config, 'opencode/model')).toMatchObject([
    { url: 'https://opencode.ai/docs/console/billing/' },
  ])
  expect(supportsOpenCodeProjectTools('custom', config)).toBe(true)
  expect(supportsOpenCodeProjectTools('custom', { ...config, args: ['acp', 'other'] })).toBe(false)
  expect(supportsOpenCodeProjectTools('custom', config, false)).toBe(false)
  expect(approvalReviewAgent('custom', config)).toBeUndefined()
})
