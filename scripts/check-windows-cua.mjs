import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertFixtureImage, captureDesktopIssue, prepareWindowsCua } from './windows-capture.ts'

async function report(message) {
  console.log(message)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, '- ' + message + '\n')
}

// The RC helper calls this WinRT method on an unlocked desktop. Run it outside
// DSH in the same account and .NET Framework runtime, without taking a capture.
function probeCapture() {
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = `
    $ErrorActionPreference = 'Stop'
    $capture = [Windows.Graphics.Capture.GraphicsCaptureSession, Windows.Graphics.Capture, ContentType=WindowsRuntime]
    try {
      @{ supported = $capture::IsSupported() } | ConvertTo-Json -Compress
    } catch {
      $failure = $_.Exception.GetBaseException()
      @{ exception = $failure.GetType().FullName; hresult = $failure.HResult.ToString('X8') } | ConvertTo-Json -Compress
    }
  `
  return JSON.parse(
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Mta', '-Command', script], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    }),
  )
}

function helperLogPath() {
  const hostRequire = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
  const webRequire = createRequire(hostRequire.resolve('@deepseek-ai/dsh-web-app/package.json'))
  const pkg = webRequire.resolve('@deepseek-ai/dsh-cua-windows/package.json')
  return join(dirname(pkg), 'native', 'bin', 'win-' + process.arch, 'dsh-cua-windows.log')
}

async function helperLog() {
  return readFile(helperLogPath(), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
}

async function verifyCaptureFailure(desktop, failure, offset) {
  const log = (await helperLog()).slice(offset)
  // Never publish the helper log, which may contain local file names.
  const frames = [...new Set(log.match(/(?:[\w]+\.)+(?:\w+Exception|\w+(?=\())/g) ?? [])].slice(-30)
  const control = probeCapture()
  await report(
    'Windows CUA getCapabilities: ' +
      failure.message +
      '. WinRT control: ' +
      JSON.stringify(control) +
      '. Helper: ' +
      frames.join(', '),
  )
  assert.equal(desktop.wtsState, 0)
  assert.equal(desktop.inputDesktop, 'default')
  assert.equal(desktop.sameUser, false, 'Expected a CI account sharing another user’s desktop')
  assert.match(failure.message, /^NATIVE_OPERATION: Windows operation failed \(0x8007000E\); observe before retrying$/)
  assert.equal(control.hresult, '8007000E')
  assert.equal(control.exception, 'System.OutOfMemoryException')
  assert.ok(
    frames.some(
      (frame) =>
        frame.endsWith('GraphicsCaptureSession.IsSupported') || frame.endsWith('WindowCapture.get_IsSupported'),
    ),
    'The helper did not fail in the capture capability check',
  )
  await report(
    'Windows capture capability unverified. The ordinary user and DSH both failed in GraphicsCaptureSession.IsSupported on another user’s desktop. Continuing with non-capture checks.',
  )
}

async function allowFixtureOnce(page) {
  const deadline = Date.now() + 40_000
  // Playwright concatenates the status, subject and heading when matching the whole card.
  const subject = page.locator('[data-approval-scroll] strong').filter({ hasText: /^dsh-cua-fixture(?:\.exe)?$/i })
  const card = page.locator('[data-approval-key]').filter({ has: subject })
  const notice = page.locator('[data-cua-first-use]')
  await card.or(notice).first().waitFor({ timeout: 40_000 })
  if (await notice.isVisible()) {
    // This acknowledgement only dismisses onboarding. Check the fixture identity again below.
    await notice.getByRole('button', { name: /^Got it(?: \(\d+s\))?$/ }).click({ timeout: 5_000 })
  }
  await card.waitFor({ timeout: Math.max(1, deadline - Date.now()) })
  const remember = card.getByRole('checkbox', { name: 'Remember my choice for this app', exact: true })
  const persistent = (await remember.count()) !== 0
  if (persistent) assert.equal(await remember.isChecked(), false)
  await card
    .getByRole('button', { name: persistent ? 'Allow' : 'Allow for this session', exact: true })
    .click({ timeout: 10_000 })
}

// The UI uses its session-only approval for one disposable executable. No global input is sent.
export async function verifyWindowsCua({ host, page, home, sessionId }) {
  const agent = host.ctx.agents.get(sessionId)
  assert.ok(agent, 'No active Agent in the Office fixture session')
  await prepareWindowsCua(host.ctx, agent)
  const exe = join(home, 'dsh-cua-fixture.exe')
  const source = fileURLToPath(new URL('../test/e2e/fixtures/cua-window.c', import.meta.url))
  execFileSync('clang', [source, '-o', exe, '-luser32', '-lgdi32', '-lwtsapi32', '-ladvapi32', '-lsecur32'], {
    stdio: 'inherit',
  })
  const desktop = JSON.parse(execFileSync(exe, ['--desktop-status'], { encoding: 'utf8', timeout: 30_000 }))
  await report('Windows CUA ordinary-user input desktop: ' + JSON.stringify(desktop))
  let sequence = 0
  async function execute(method, params = {}) {
    const batch = await host.ctx.tools.execute({
      agent,
      signal: AbortSignal.timeout(45_000),
      calls: [
        {
          type: 'tool-call',
          id: 'windows-cua-' + ++sequence,
          name: 'cua',
          arguments: JSON.stringify({ method, params }),
        },
      ],
    })
    return batch.results[0].result
  }
  async function call(method, params) {
    const result = await execute(method, params)
    if (result.isError) throw new Error('Windows CUA ' + method + ' failed: ' + (result.error?.message ?? 'tool error'))
    return result.value
  }
  const offset = (await helperLog()).length
  const result = await execute('getCapabilities')
  let canCapture = false
  if (result.isError) {
    await verifyCaptureFailure(desktop, result.error, offset)
  } else {
    const capability = result.value
    assert.equal(capability.platform, 'windows')
    assert.ok(capability.methods.includes('screenshot'))
    assert.ok(Object.hasOwn(capability, 'sessionLocked'))
    assert.equal(typeof capability.permissions?.screenRecording, 'boolean')
    if (capability.sessionLocked !== false) {
      const discovery = await execute('listApps')
      assert.equal(discovery.isError, true, 'Windows helper should refuse discovery without an interactive desktop')
      assert.match(JSON.stringify(discovery), /SESSION_LOCKED|unlock windows|interactive desktop/i)
      await report(
        'Windows CUA helper is running. Window capture unverified: no unlocked input desktop (sessionLocked=' +
          capability.sessionLocked +
          '); listApps returned the native lock refusal.',
      )
      return false
    }
    canCapture = capability.permissions.screenRecording
  }
  assert.ok(Array.isArray(await call('listApps')), 'Windows app discovery failed')
  const child = spawn(exe, [], { stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    const [data] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(15_000) })
    assert.equal(data.toString().trim(), 'ready')
    const [app] = await Promise.all([call('getApp', { selector: exe }), allowFixtureOnce(page)])
    assert.equal(app.running, true)
    const windows = await call('listWindows', { appHandle: app.appHandle })
    const owned = windows.find((window) => window.title === 'DSH ACP fixture colors')
    assert.ok(owned, 'Windows CUA did not discover the owned fixture window')
    const target = { appHandle: app.appHandle, windowId: owned.windowId }
    const state = await call('getState', target)
    assert.equal(state.windowId, owned.windowId)
    const issue = captureDesktopIssue(desktop) ?? (!canCapture ? 'screen recording unavailable' : undefined)
    if (issue) {
      await report(
        'Windows CUA discovery, session-only approval and accessibility passed. Screenshot unverified. ' + issue + '.',
      )
      return false
    }
    const shot = await call('screenshot', target)
    assert.equal(shot.windowId, owned.windowId)
    const sample = await page.evaluate(
      async ({ data, mimeType }) => {
        const blob = new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: mimeType })
        const bitmap = await createImageBitmap(blob)
        const canvas = document.createElement('canvas')
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        const ctx = canvas.getContext('2d')
        ctx.drawImage(bitmap, 0, 0)
        const colors = [0.25, 0.75].map((fraction) =>
          Array.from(
            ctx.getImageData(Math.floor(canvas.width * fraction), Math.floor(canvas.height * 0.6), 1, 1).data,
          ).slice(0, 3),
        )
        return { width: bitmap.width, height: bitmap.height, colors }
      },
      { data: shot.data, mimeType: shot.mimeType },
    )
    assertFixtureImage(sample, shot.pixelWidth, shot.pixelHeight)
    await report(
      'Windows CUA passed application discovery, session-only consent, accessibility and a verified ' +
        shot.pixelWidth +
        '×' +
        shot.pixelHeight +
        ' capture of the fixture window.',
    )
    return true
  } finally {
    child.kill()
  }
}
