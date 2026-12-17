// Run before granting the disposable CI account workspace access. This independent
// control imports no packages and only captures the window created in its own process.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertCaptureSurface, captureDesktopIssue, captureProbeIssue } from './windows-capture.ts'

assert.equal(process.platform, 'win32', 'Use a Windows desktop with the Windows SDK')
const dir = await mkdtemp(join(tmpdir(), 'dsh-wgc-'))
try {
  const exe = join(dir, 'control.exe')
  const source = fileURLToPath(new URL('../test/e2e/fixtures/cua-window.c', import.meta.url))
  execFileSync(
    'clang++',
    [
      '-x',
      'c++',
      '-std=c++20',
      '-DNOMINMAX',
      '-DDSH_CAPTURE_CONTROL',
      source,
      '-o',
      exe,
      '-luser32',
      '-lgdi32',
      '-lwtsapi32',
      '-ladvapi32',
      '-lsecur32',
      '-ld3d11',
      '-lwindowsapp',
    ],
    { cwd: dir, stdio: 'inherit', timeout: 120_000 },
  )
  const run = (...args) =>
    JSON.parse(
      execFileSync(exe, args, { cwd: dir, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'inherit'] }),
    )
  const desktop = run('--desktop-status')
  let issue = captureDesktopIssue(desktop)
  let result
  if (!issue) {
    result = run()
    if (result.stage) issue = captureProbeIssue(result.stage, result.hresult)
    else assertCaptureSurface(result)
  }
  const status = issue
    ? 'Runner WGC control unverified. ' + issue + '.'
    : `Runner WGC control verified both fixture colors. Content ${result.frameWidth}×${result.frameHeight}, surface ${result.width}×${result.height}.`
  console.log(issue && process.env.GITHUB_ACTIONS ? '::warning::' + status : status)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, '- ' + status + '\n')
  if (issue && !process.env.GITHUB_ACTIONS) process.exitCode = 1
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
}
