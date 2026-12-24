// Run a packed adapter under the published DSH web profile. The live option uses the
// current user's CLI without copying credentials or writing private quota values to logs.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mock } from 'node:test'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'
import { initProfile, loadLayeredEnv, loadProfileDirectory } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import { openAcpPluginDetail } from '../test/e2e/plugin-panel.helpers.ts'

const {
  values: { tgz, live, 'signed-out-cli': signedOutCli, 'require-windows-capture': requireCapture },
} = parseArgs({
  options: {
    tgz: { type: 'string' },
    live: { type: 'string' },
    'signed-out-cli': { type: 'string' },
    'require-windows-capture': { type: 'boolean' },
  },
})
assert.ok(tgz && existsSync(tgz), 'Pass --tgz <packed plugin>')
if (requireCapture)
  assert.ok(process.platform === 'win32' && !live, '--require-windows-capture needs Windows fixture mode')
if (live) assert.ok(isAbsolute(live) && existsSync(live), '--live requires the absolute path of an installed agy')
if (signedOutCli) {
  assert.ok(!live, 'Choose one account mode')
  assert.ok(isAbsolute(signedOutCli) && existsSync(signedOutCli), '--signed-out-cli requires an absolute CLI path')
}
const tarball = resolve(tgz)
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const home = await mkdtemp(join(tmpdir(), 'dsh-agy-account-'))
const local = join(repo, '.local')
await mkdir(local, { recursive: true })
const extraction = await mkdtemp(join(local, 'agy-account-package-'))
const profileName = 'agy-check'
const manifest = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const requireHost = createRequire(manifest)
const plugin = '@zaimokuza/dsh-acp-adapter'
const profileDir = join(home, 'profiles', profileName)
const resetTime = new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString()
const fixtureData = {
  groups: [
    {
      name: 'Gemini Models',
      buckets: [
        { id: 'gemini-5h', window: '5h', remaining_fraction: 0.75, reset_time: resetTime },
        { id: 'count-only', remaining_amount: 7 },
      ],
    },
  ],
}
const cliReply = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: fixtureData } })
const marker = join(home, 'usage-calls.txt')
const originalCwd = process.cwd()
let host
let browser
let usage
let completed = false

function nativeQuota(exe) {
  const exec = (args) =>
    spawnSync(exe, args, {
      cwd: tmpdir(),
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  const version = exec(['--version'])
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version.stdout ?? '')
  assert.ok(version.status === 0 && match, 'Existing agy version is unavailable')
  const [major, minor, patch] = match.slice(1).map(Number)
  assert.ok(
    major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 22))),
    'Live comparison needs agy 1.5.22 or later',
  )
  const usage = exec(['usage', '--json'])
  // Some account errors include identifiers; never forward stdout, stderr or JSON parse errors.
  assert.ok(usage.status === 0, 'The native quota query failed for this login before DSH was tested')
  let reply
  try {
    reply = JSON.parse(usage.stdout)
  } catch {
    throw new Error('The native quota query did not return JSON')
  }
  assert.ok(
    reply?.status === 'SUCCESS' && reply.command?.name === 'usage' && Array.isArray(reply.command.data?.groups),
    'The native quota query returned no model groups',
  )
  return reply.command.data
}

function checkQuota(native, view) {
  assert.ok(view.status === 'ready' && view.provider === 'antigravity', 'DSH did not return a ready Antigravity view')
  const buckets = native.groups.flatMap((group) => group.buckets ?? [])
  assert.ok(buckets.length > 0 && buckets.length === view.windows.length, 'Native and DSH quota window counts differ')
  for (const bucket of buckets) {
    const item = view.windows.find((window) => window.key === bucket.id)
    assert.ok(item, 'DSH did not return a native quota window')
    if (typeof bucket.remaining_fraction === 'number') {
      assert.ok(
        item.remainingPercent ===
          (Math.round(bucket.remaining_fraction * 10000) / 100 || bucket.remaining_fraction * 100),
        'Quota percentages differ',
      )
    } else {
      assert.ok(
        Number.isSafeInteger(bucket.remaining_amount) && item.remainingCount === bucket.remaining_amount,
        'Quota counts differ',
      )
    }
    const reset = Date.parse(bucket.reset_time)
    assert.ok(item.resetsAt === (Number.isFinite(reset) ? reset : null), 'Quota reset times differ')
  }
  if (native.plan_tier) assert.ok(native.plan_tier === view.plan, 'Native and DSH plan names differ')
}

try {
  // Extracting under the checkout reuses the locked test dependencies. The Loader
  // imports the tarball's bundle, including its browser entry, and never imports src/.
  execFileSync('tar', ['-xzf', tarball, '-C', extraction])
  const candidate = join(extraction, 'package')
  const pkg = JSON.parse(await readFile(join(candidate, 'package.json'), 'utf8'))
  assert.equal(pkg.name, plugin)
  assert.equal(pkg.engines.dsh, requireHost('./package.json').version)
  const checkWindowsDesktop = process.platform === 'win32' && !live
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', plugin]
  initProfile(profileDir, bundles)
  // The native Plugins inventory discovers installed packages through the profile manifest.
  const profileManifestPath = join(profileDir, 'package.json')
  const profileManifest = JSON.parse(await readFile(profileManifestPath, 'utf8'))
  profileManifest.dependencies[plugin] = 'file:' + candidate
  await writeFile(profileManifestPath, JSON.stringify(profileManifest))
  for (const name of bundles) {
    const dest = join(profileDir, 'node_modules', name)
    await mkdir(dirname(dest), { recursive: true })
    await symlink(name === plugin ? candidate : dirname(requireHost.resolve(name + '/package.json')), dest, 'junction')
  }

  const profiles = {}
  let expected = fixtureData
  if (live) {
    expected = nativeQuota(live)
    profiles.antigravity = { name: 'Antigravity', command: live, args: ['acp'], env: {} }
  } else {
    const directory = join(home, 'Agent 工具')
    const exe = join(directory, process.platform === 'win32' ? 'agy.exe' : 'agy')
    await mkdir(directory)
    // Let Node place the completed binary into its non-ASCII path, independent of
    // the system code page used by a specific Windows compiler/linker pair.
    const binary = join(home, process.platform === 'win32' ? 'fixture.exe' : 'fixture')
    execFileSync(
      process.platform === 'win32' ? 'clang' : 'cc',
      [join(repo, 'test/e2e/fixtures/agy-usage.c'), '-o', binary],
      { stdio: 'inherit' },
    )
    await rename(binary, exe)
    const env = { DSH_TEST_AGY_VERSION: '1.5.25', DSH_TEST_AGY_MARKER: marker, DSH_TEST_AGY_OUTPUT: cliReply }
    profiles.antigravity = { name: 'Antigravity', command: exe, args: ['acp'], env }
    profiles.region = {
      name: 'Eligibility',
      command: 'agy',
      args: ['acp'],
      env: {
        ...env,
        PATH: directory + delimiter + process.env.PATH,
        DSH_TEST_AGY_ERROR:
          'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
      },
    }
    profiles.signedout = {
      name: 'Signed out',
      command: signedOutCli ?? exe,
      args: ['acp'],
      env: signedOutCli
        ? {
            CI: 'true',
            BROWSER:
              process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'where.exe') : '/usr/bin/false',
          }
        : { ...env, DSH_TEST_AGY_ERROR: 'Please sign in to view account usage.' },
    }
    profiles.timeout = { name: 'Timeout', command: exe, args: ['acp'], env: { ...env, DSH_TEST_AGY_HANG: '1' } }
    if (process.platform === 'win32') {
      profiles.old = { name: 'Older CLI', command: exe, args: ['acp'], env: { ...env, DSH_TEST_AGY_VERSION: '1.5.21' } }
    }
  }
  process.env.DSH_HOME = home
  process.env.DSH_TELEMETRY_DISABLED = '1'
  // This account test never needs the launching user's DSH model credentials.
  delete process.env.DEEPSEEK_API_KEY
  process.chdir(home)
  await writeFile(
    join(profileDir, 'cordis.patch.yml'),
    JSON.stringify([
      { id: 'web-runtime', config: { openBrowser: false, printUrl: false, surfaceContext: true } },
      { id: 'ui-plugin-manager', config: { registryProbeEnabled: false } },
      { id: 'workspace-controller', config: { documentsDirectory: join(home, 'Documents') } },
      ...(checkWindowsDesktop
        ? [
            { id: 'ui-cua', config: { enabled: true } },
            {
              id: 'cua-windows',
              config: { agentPreset: false, screenshotTarget: { longEdge: 512, maxBytes: 524288 } },
            },
          ]
        : []),
      { id: 'dsh-acp-adapter', config: { agents: profiles } },
    ]),
  )
  const profile = loadProfileDirectory(profileName, profileDir, manifest)
  host = await runProfile({
    environment: loadLayeredEnv(profileName),
    profile: profileName,
    resolvedProfile: { profile, installAnchor: manifest },
    patchFiles: [],
    args: ['--host', '127.0.0.1', '--port', '0', '--no-open'],
  })
  // Mirror the pinned Web scaffold's pre-acknowledgement in this disposable host.
  await host.ctx.settings.mutate('ui-settings-general', [
    { op: 'set', path: ['welcomeNoticeVersion'], value: '2026-09-28.1' },
  ])
  browser = await chromium.launch({ channel: process.env.DSH_E2E_BROWSER_CHANNEL ?? 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1480, height: 950 }, locale: 'en-US', timezoneId: 'UTC' })
  const advertised = new URL(host.ctx.webApp.getAdvertisedUrl())
  const entries = []
  host.ctx.emit(host.ctx.webServer, 'webserver/entry-url', advertised.href, entries)
  const signed = entries.filter((item) => {
    const url = new URL(item.url)
    return (
      url.origin === advertised.origin && url.pathname === advertised.pathname && Boolean(url.searchParams.get('token'))
    )
  })
  assert.equal(signed.length, 1, 'DSH Web must supply one authenticated startup URL')
  // Never include the authenticated URL or private account content in exceptions.
  assert.ok(Number.isInteger(host.ctx.webServer.port), 'DSH Web did not bind a port')
  try {
    await page.goto(signed[0].url)
  } catch (error) {
    const networkCode = /net::ERR_[A-Z_]+/.exec(String(error))?.[0] ?? 'navigation error'
    throw new Error('DSH Web bootstrap failed (' + networkCode + ')')
  }
  // Passive reads do not return Antigravity quotas. Observe the exact RPC triggered
  // by the click without starting a second CLI query or changing the Host response.
  usage = mock.method(Object.getPrototypeOf(host.ctx.get('dshAcp')), 'accountUsage')
  const clickedUsage = async (id) => {
    const reads = usage.mock.calls.filter(({ arguments: [agent, refresh] }) => agent === id && refresh === true)
    assert.equal(reads.length, 1, 'Expected one explicit account query for the selected profile')
    return await reads[0].result
  }
  const detail = await openAcpPluginDetail(page)
  const open = async (id) => {
    const row = detail.locator('[data-dsh-acp-account="' + id + '"]')
    await row.getByRole('button', { name: 'View plan and quota' }).click()
    return row
  }
  if (!live) assert.ok(!existsSync(marker), 'Opening plugin details queried quota before user action')
  const row = await open('antigravity')
  await row.locator('li').first().waitFor({ timeout: 40_000 })
  const view = await clickedUsage('antigravity')
  checkQuota(expected, view)
  assert.equal(await row.locator('li').count(), view.windows.length)
  for (const [index, item] of view.windows.entries()) {
    const line = row.locator('li').nth(index)
    const progress = line.getByRole('progressbar')
    const text = await line.innerText()
    if (item.remainingPercent !== null) {
      assert.ok(Number(await progress.getAttribute('value')) === item.remainingPercent, 'Displayed percentage differs')
    } else {
      assert.ok(
        (await progress.count()) === 0 &&
          text.includes(new Intl.NumberFormat('en-US').format(item.remainingCount) + ' remaining'),
        'Displayed count differs',
      )
    }
    if (item.resetsAt !== null) {
      const date = new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC',
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(item.resetsAt)
      assert.ok(text.replaceAll(/\s/g, ' ').includes(date.replaceAll(/\s/g, ' ')), 'Displayed reset time differs')
    }
  }
  if (view.plan) assert.ok((await row.locator('dd').allTextContents()).includes(view.plan), 'Displayed plan differs')
  else await row.getByText('The CLI did not report a plan name', { exact: true }).waitFor()
  if (!live) {
    const evidence = join(local, 'windows-account-e2e')
    await mkdir(evidence, { recursive: true })
    await row
      .locator('[data-dsh-acp-account-details]')
      .screenshot({ path: join(evidence, 'fixture-quota.png'), animations: 'disabled' })
    assert.equal((await readFile(marker, 'utf8')).trim(), 'usage', 'Only the selected profile should run usage')
    await (
      await open('region')
    )
      .getByText(
        'Antigravity CLI could not retrieve quota due to a regional restriction. This check does not test chat access.',
      )
      .waitFor()
    const signedOutRow = await open('signedout')
    await signedOutRow
      .getByText('No signed-in account found in the Agent CLI', { exact: true })
      .waitFor({ timeout: 35_000 })
    const signedOut = await clickedUsage('signedout')
    assert.ok(
      signedOut.provider === 'antigravity' && signedOut.status === 'signin-required',
      'Unexpected signed-out account state',
    )
    if (signedOutCli) {
      await signedOutRow
        .locator('[data-dsh-acp-account-details]')
        .screenshot({ path: join(evidence, 'official-signedout.png'), animations: 'disabled' })
      console.log('Signed-out CLI: packed DSH returned signin-required and the browser displayed the sign-in notice')
    }
    await (
      await open('timeout')
    )
      .getByText('Account information is temporarily unavailable')
      .waitFor({ timeout: 40_000 })
    if (process.platform === 'win32') {
      await (await open('old')).getByText('Update Antigravity CLI to 1.5.22 or later to view quota.').waitFor()
    }
    assert.equal(
      (await readFile(marker, 'utf8')).trim().split(/\r?\n/).length,
      signedOutCli ? 3 : 4,
      'Unexpected fixture quota query count',
    )
  }
  console.log(
    'Antigravity quota: packed plugin, published DSH Web, browser panel and ' +
      (live ? 'existing Google account' : 'native CLI fixture') +
      ' passed',
  )
  if (!live && (process.platform === 'win32' || process.env.DSH_E2E_OFFICE_PREVIEW === '1')) {
    const { verifyOfficePreviews } = await import('./check-office-preview.mjs')
    const captured = await verifyOfficePreviews({ host, page, home })
    if (requireCapture) assert.equal(captured, true, 'DSH did not verify a same-user fixture screenshot')
  }
  completed = true
} finally {
  usage?.mock.restore()
  try {
    await browser?.close()
  } finally {
    try {
      await host?.shutdown.shutdown(0)
    } finally {
      process.chdir(originalCwd)
      // Windows may retain directory handles briefly after the browser exits.
      // Report cleanup failures without replacing an earlier assertion failure.
      const cleanup = await Promise.allSettled(
        [extraction, home].map((path) => rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })),
      )
      for (const item of cleanup) {
        if (item.status === 'rejected') {
          if (completed) throw item.reason
          console.warn('Account check cleanup failed', item.reason.code)
        }
      }
    }
  }
}
