import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

async function report(message) {
  console.log(message)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, '- ' + message + '\n')
}

// Run the identical packaged --serve entry point outside of DSH, under the same
// user and cwd. EOF releases its lease if startup unexpectedly succeeds.
async function diagnoseStartup(home, desktop, failure) {
  const hostRequire = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
  const bundleRequire = createRequire(hostRequire.resolve('@deepseek-ai/dsh-cua-bundle/package.json'))
  const pkg = bundleRequire.resolve('@deepseek-ai/dsh-cua-windows/package.json')
  const exe = join(dirname(pkg), 'native', 'bin', 'win-' + process.arch, 'dsh-cua-windows.exe')
  const runtimeKey = createHash('sha256')
    .update(await readFile(exe))
    .digest('hex')
  const diagnostic = spawnSync(
    exe,
    [
      '--serve',
      '--instance-id',
      randomUUID().replaceAll('-', ''),
      '--runtime-key',
      runtimeKey,
      '--connect-timeout-ms',
      '10000',
      '--grace-ms',
      '1000',
    ],
    { cwd: home, encoding: 'utf8', input: '', windowsHide: true, timeout: 18_000, maxBuffer: 65_536 },
  )
  const stderr = (diagnostic.stderr ?? '').trim().replace(/\s+/g, ' ').slice(0, 600)
  const status = diagnostic.error?.code ?? diagnostic.status
  await report(
    `DSH Windows CUA getCapabilities: ${failure.message}; direct native --serve: ${status}, ${stderr || 'no stderr'}; helper SHA-256 ${runtimeKey}.`,
  )
  const transportFailed = failure.info?.code === 'NATIVE_IO' || /^NATIVE_IO\b/.test(failure.message)
  const failedInBroker = /^LAUNCH_FAILED: Windows Explorer could not confirm launch/i.test(stderr)
  // FindWindowSW may return S_FALSE without a desktop object. The pinned .NET
  // broker dereferences that object and may also report Marshal.IsComObject(null).
  const missingDispatch =
    desktop.shellCom === '00000000' &&
    desktop.desktopLookup === '00000001' &&
    /^NATIVE_STARTUP: (Object reference not set|Value cannot be null)/i.test(stderr)
  if (!diagnostic.error && diagnostic.status !== 0 && transportFailed && desktop.desktopDispatch === false) {
    const brokerAccessDenied =
      desktop.wtsState === 0 &&
      desktop.inputDesktop === 'default' &&
      desktop.shellWindow === true &&
      desktop.shellCom === '80070005' &&
      desktop.desktopLookup === '8000000a' &&
      /^NATIVE_STARTUP: .*CLSID \{9BA05972-F6A8-11CF-A442-00A0C90A8F39\}.*0x80070005 \(E_ACCESSDENIED\)/i.test(stderr)
    if (brokerAccessDenied) {
      await report(
        'Windows CUA capture unverified: the input desktop is active and default. Both the desktop probe and the official helper report E_ACCESSDENIED for the Explorer ShellWindows COM class under this ordinary user.',
      )
      return
    }
    if (failedInBroker || missingDispatch) {
      await report(
        'Windows CUA capture unverified: the ordinary-user session has no usable Explorer desktop broker. The official helper failed before it could report sessionLocked.',
      )
      return
    }
  }
  throw new Error('Windows CUA startup failure did not match the independently observed Explorer broker limitation')
}

// The UI uses its session-only approval for one disposable executable. No global input is sent.
export async function verifyWindowsCua({ host, page, home, sessionId }) {
  const agent = host.ctx.agents.get(sessionId)
  assert.ok(agent && host.ctx.tools.get('cua', agent), 'Windows DSH did not register the native CUA tool')
  const exe = join(home, 'dsh-cua-fixture.exe')
  const source = fileURLToPath(new URL('../test/e2e/fixtures/cua-window.c', import.meta.url))
  execFileSync('clang', [source, '-o', exe, '-luser32', '-lgdi32', '-lwtsapi32', '-lole32', '-loleaut32', '-luuid'], {
    stdio: 'inherit',
  })
  const desktop = JSON.parse(execFileSync(exe, ['--desktop-status'], { encoding: 'utf8', timeout: 30_000 }))
  await report('Windows CUA ordinary-user desktop and Explorer probe: ' + JSON.stringify(desktop))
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
  const result = await execute('getCapabilities')
  if (result.isError) {
    await diagnoseStartup(home, desktop, result.error ?? { message: 'missing tool error details' })
    return
  }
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
    return
  }
  assert.ok(Array.isArray(await call('listApps')), 'Windows app discovery failed')
  const child = spawn(exe, [], { stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    const [data] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(15_000) })
    assert.equal(data.toString().trim(), 'ready')
    const [app] = await Promise.all([
      call('getApp', { selector: exe }),
      page
        .locator('[data-approval-key]')
        .filter({ hasText: /dsh-cua-fixture/i })
        .getByRole('button', { name: 'Allow for this session', exact: true })
        .click({ timeout: 40_000 }),
    ])
    assert.equal(app.running, true)
    const windows = await call('listWindows', { appHandle: app.appHandle })
    const owned = windows.find((window) => window.title === 'DSH ACP fixture colors')
    assert.ok(owned, 'Windows CUA did not discover the owned fixture window')
    const target = { appHandle: app.appHandle, windowId: owned.windowId }
    const state = await call('getState', target)
    assert.equal(state.windowId, owned.windowId)
    if (!capability.permissions.screenRecording) {
      await report(
        'Windows CUA window discovery, session-only approval and accessibility passed. Screenshot unverified: the native helper reports screenRecording=false.',
      )
      return
    }
    const shot = await call('screenshot', target)
    assert.equal(shot.windowId, owned.windowId)
    assert.ok(shot.pixelWidth > 0 && shot.pixelHeight > 0)
    const colors = await page.evaluate(
      async ({ data, mimeType }) => {
        const blob = new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: mimeType })
        const bitmap = await createImageBitmap(blob)
        const canvas = document.createElement('canvas')
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        const ctx = canvas.getContext('2d')
        ctx.drawImage(bitmap, 0, 0)
        return [0.25, 0.75].map((fraction) =>
          Array.from(
            ctx.getImageData(Math.floor(canvas.width * fraction), Math.floor(canvas.height * 0.6), 1, 1).data,
          ).slice(0, 3),
        )
      },
      { data: shot.data, mimeType: shot.mimeType },
    )
    for (const [i, expected] of [
      [210, 35, 190],
      [25, 190, 70],
    ].entries()) {
      assert.ok(
        expected.every((value, channel) => Math.abs(colors[i][channel] - value) <= 12),
        'Capture did not contain the fixture colors',
      )
    }
    await report(
      'Windows CUA passed application discovery, session-only consent, accessibility and a verified ' +
        shot.pixelWidth +
        '×' +
        shot.pixelHeight +
        ' capture of the fixture window.',
    )
  } finally {
    child.kill()
  }
}
