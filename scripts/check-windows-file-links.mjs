// Exercise a packed plugin with the same ACP conversation in DSH Web and the signed desktop application.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'
import { initProfile, loadLayeredEnv, loadProfileDirectory } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'

const { values } = parseArgs({
  options: { tgz: { type: 'string' }, desktop: { type: 'string' }, output: { type: 'string' } },
})
const desktop = values.desktop
const surface = desktop ? 'desktop' : 'web'
const repo = resolve(import.meta.dirname, '..')
const output = resolve(values.output ?? join(repo, '.local', 'windows-links'), surface)
const plugin = '@zaimokuza/dsh-acp-adapter'
const manifest = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const requireHost = createRequire(manifest)
const version = requireHost('./package.json').version
const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-link-')))
const profile = join(home, 'profiles', surface)
const documents = join(home, '项目 Documents')
const cwd = join(documents, 'deepseek-harness', 'default-workspace')
const file = join(cwd, 'release notes.txt')
const uri = pathToFileURL(file).href + '#L10-L20'
const content = Array.from({ length: 24 }, (_, i) => 'Release note ' + (i + 1)).join('\n')
const report = { surface, version, platform: process.platform, checks: [], passed: false }
const local = join(repo, '.local')
await mkdir(local, { recursive: true })
const stage = await mkdtemp(join(local, 'link-package-'))
let browser, host, app, page
function step(name) {
  report.stage = name
  console.log(surface, name)
}
const screenshot = (name) =>
  page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', timeout: 8000 })

async function prepare() {
  await mkdir(output, { recursive: true })
  const archive = resolve(values.tgz)
  report.sha256 = createHash('sha256')
    .update(await readFile(archive))
    .digest('hex')
  report.commit = process.env.GITHUB_SHA
  execFileSync('tar', ['-xzf', archive, '-C', stage])
  const candidate = join(stage, 'package')
  const pkg = JSON.parse(await readFile(join(candidate, 'package.json'), 'utf8'))
  assert.equal(pkg.name, plugin)
  assert.equal(pkg.engines.dsh, version)
  report.adapter = pkg.version
  assert.equal(pkg.version, JSON.parse(await readFile(join(repo, 'package.json'), 'utf8')).version)
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
  if (desktop) bundles.push('@deepseek-ai/dsh-desktop-host')
  initProfile(profile, [...bundles, plugin])
  const path = join(profile, 'package.json')
  const data = JSON.parse(await readFile(path, 'utf8'))
  data.dependencies[plugin] = 'file:' + candidate
  await writeFile(path, JSON.stringify(data))
  // Desktop supplies its own built-ins from app.asar.
  for (const name of desktop ? [plugin] : [...bundles, plugin]) {
    const dest = join(profile, 'node_modules', name)
    await mkdir(dirname(dest), { recursive: true })
    await symlink(name === plugin ? candidate : dirname(requireHost.resolve(name + '/package.json')), dest, 'junction')
  }
  const agent = {
    name: 'Antigravity fixture',
    command: process.execPath,
    args: [join(repo, 'test/mock-agent/mock-agent.ts')],
    env: { HOME: home, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'antigravity' },
  }
  await writeFile(
    join(profile, 'cordis.patch.yml'),
    JSON.stringify([
      { id: 'web-runtime', config: { openBrowser: false, printUrl: false, surfaceContext: true } },
      { id: 'ui-settings-general', config: { welcomeNoticeVersion: '2026-09-28.1' } },
      { id: 'ui-settings-models', config: { credentialOnboarding: false } },
      { id: 'ui-plugin-manager', config: { registryProbeEnabled: false } },
      {
        id: 'workspace-controller',
        config: { documentsDirectory: documents, ...(desktop && { installationDirectory: dirname(desktop) }) },
      },
      { id: 'dsh-acp-adapter', config: { agents: { antigravity: agent } } },
      { id: 'agent-default-model', config: { provider: 'acp-antigravity', model: 'mock-model-a' } },
    ]),
  )
  await mkdir(cwd, { recursive: true })
  await writeFile(file, content)
  await writeFile(join(cwd, '..', 'other.txt'), 'This file must not open.')
  process.env.DSH_HOME = home
  process.env.DSH_TELEMETRY_DISABLED = '1'
  delete process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:1'
}

async function startWeb() {
  const resolved = loadProfileDirectory(surface, profile, manifest)
  assert.deepEqual(resolved.skippedBundles, [])
  host = await runProfile({
    environment: loadLayeredEnv(surface),
    profile: surface,
    resolvedProfile: { profile: resolved, installAnchor: manifest },
    patchFiles: [],
    args: ['--host', '127.0.0.1', '--port', '0', '--no-open'],
  })
  browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome', headless: true })
  page = await browser.newPage({ viewport: { width: 1480, height: 950 }, locale: 'en-US' })
  const advertised = new URL(host.ctx.webApp.getAdvertisedUrl())
  const entries = []
  host.ctx.emit(host.ctx.webServer, 'webserver/entry-url', advertised.href, entries)
  const signed = entries.filter((item) => {
    const url = new URL(item.url)
    return url.origin === advertised.origin && url.pathname === advertised.pathname && !!url.searchParams.get('token')
  })
  assert.equal(signed.length, 1)
  await page.goto(signed[0].url).catch(() => {
    throw Error('Web bootstrap failed')
  })
}

async function startDesktop() {
  assert.equal(process.platform, 'win32')
  const userData = join(home, 'electron')
  const env = { ...process.env, DSH_DESKTOP_USER_DATA_DIR: userData }
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key]
  app = spawn(desktop, ['--remote-debugging-port=0', '--user-data-dir=' + userData, '--lang=en-US'], {
    cwd: home,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const lines = createInterface({ input: app.stderr })
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('No Desktop renderer within 90 seconds')), 90000)
    app.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    app.once('exit', (code) => {
      clearTimeout(timer)
      reject(Error('Desktop exited: ' + code))
    })
    lines.on('line', (line) => {
      const match = /^DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)$/.exec(line.trim())
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
  })
  lines.close()
  app.stderr.resume()
  browser = await chromium.connectOverCDP(endpoint, { timeout: 15000 })
  // Desktop preloads the workspace before it shows the welcome window.
  // Chromium can already see the composer while the native window is hidden.
  step('continue without an account in the Desktop welcome window')
  const context = browser.contexts()[0]
  const stop = Date.now() + 90000
  while (true) {
    assert.ok(Date.now() < stop, 'Desktop welcome window did not open')
    const welcome = context.pages().find((p) => p.url().endsWith('/renderer/welcome.html'))
    if (!welcome) {
      await delay(250)
      continue
    }
    await welcome.locator('#api-key').click()
    await Promise.all([welcome.waitForEvent('close', { timeout: 30000 }), welcome.locator('#skip-key').click()])
    break
  }
  step('verify the product workspace is in the foreground')
  page = context.pages().find((p) => p.url().startsWith('dsh-app://app/'))
  assert.ok(page, 'Missing DSH workspace')
  await page.bringToFront()
  await page.waitForFunction(
    () => document.visibilityState === 'visible' && document.hasFocus() && !!window.dshDesktop?.deviceInfo,
    undefined,
    { timeout: 20000 },
  )
  report.checks.push('desktop workspace with product preload and focus')
}

// Finish the functional checks even if the runner cannot capture a frame.
const missing = []
async function capture(name) {
  try {
    await screenshot(name)
  } catch (error) {
    missing.push(name)
    console.warn('Screenshot failed', name, error.name)
  }
}

async function checkLinks() {
  step('wait for ACP composer')
  page.setDefaultTimeout(30000)
  const composer = page.locator('[data-composer-input][contenteditable=true]:visible').last()
  await composer.waitFor()
  report.engine = await page.evaluate(() => navigator.userAgent.match(/(?:Electron|Edg|Chrome)\/[\d.]+/g))
  if (desktop) {
    assert.ok(page.url().startsWith('dsh-app://app/'))
    assert.ok(report.engine.some((item) => item.startsWith('Electron/')))
  } else if (process.platform === 'win32') assert.ok(report.engine.some((item) => item.startsWith('Edg/')))
  if (process.platform === 'win32') assert.match(uri, /^file:\/\/\/[A-Z]:\//i)
  await page.getByText('Mock Model A', { exact: true }).first().waitFor()
  await composer.click()
  await page.keyboard.type('E2E_FILE_URI')
  await page.keyboard.press('Enter')
  step('verify a streamed link and wait for the completed reply')
  const link = page.getByRole('link', { name: 'Release notes', exact: true })
  let popup = false
  page.on('popup', () => {
    popup = true
  })
  const tab = page.locator('[data-sidebar-right-open] [data-sidebar-right-tab]:visible')
  // Observe trusted gestures after DSH handles them. Do not intercept the link or call the preview API.
  const observeClicks = async () =>
    page.evaluate(() => {
      window.checkedLinks = []
      window.addEventListener('click', (e) => {
        if (e.target.closest('a[href^="file:"]')) window.checkedLinks.push(e.isTrusted && e.defaultPrevented)
      })
    })
  await observeClicks()
  // Opening a native tab is asynchronous. Observe both rejected clicks through
  // the settled render and screenshot, including an open followed by a close.
  await page.evaluate(() => {
    const selector = '[data-sidebar-right-open], [data-textpreview-path]'
    let opened = !!document.querySelector(selector)
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (
          record.type === 'attributes' ||
          [...record.addedNodes].some(
            (node) => node instanceof Element && (node.matches(selector) || node.querySelector(selector)),
          )
        )
          opened = true
      }
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ['data-sidebar-right-open', 'data-textpreview-path'],
    })
    window.finishPreviewCheck = () => {
      observer.disconnect()
      return opened || !!document.querySelector(selector)
    }
  })
  try {
    await link.waitFor()
    assert.equal(await link.getAttribute('href'), uri)
    await link.click()
  } finally {
    await writeFile(join(cwd, 'settle'), '')
  }
  await page.locator('[data-turn-tail]').last().waitFor()
  await page.getByRole('link', { name: 'Other workspace', exact: true }).click()
  await capture('01-reply')
  assert.equal(await page.evaluate(() => window.finishPreviewCheck()), false, 'Unexpected native preview')
  assert.deepEqual(await page.evaluate(() => window.checkedLinks), [true, true])
  assert.equal(popup, false)
  report.checks.push('streaming and outside links blocked')
  step('click file URI and verify the file path and line')
  await link.locator('strong').click()
  const verifyLine = async (n) => {
    const marked = tab.locator('[data-code-viewer-mark="' + n + '"]:visible')
    const { path, text } = await marked.evaluate((line) => ({
      path: line.closest('[data-sidebar-right-tab]').querySelector('[data-textpreview-path]').textContent,
      text: line.textContent,
    }))
    assert.equal(text, 'Release note ' + n)
    assert.equal(resolve(path), file)
  }
  await verifyLine(10)
  assert.deepEqual(await page.evaluate(() => window.checkedLinks), [true, true, true])
  report.checks.push('click to line 10')
  await capture('02-line-10')
  await page.getByRole('button', { name: 'Native', exact: true }).click()
  await verifyLine(3)
  report.checks.push('relative path to line 3')
  step('reload and re-open via Enter')
  await page.reload()
  await link.waitFor()
  await observeClicks()
  await link.press('Enter')
  await verifyLine(10)
  assert.deepEqual(await page.evaluate(() => window.checkedLinks), [true])
  assert.equal(popup, false)
  assert.equal(await readFile(file, 'utf8'), content)
  report.checks.push('Enter to line 10 after reload', 'unchanged file')
  await capture('03-keyboard')
  assert.deepEqual(missing, [], 'Failed to capture some workspace screenshots')
  step('checks completed')
}

try {
  step('prepare packed adapter')
  await prepare()
  step('start host')
  if (desktop) await startDesktop()
  else await startWeb()
  await checkLinks()
} catch (error) {
  if (page && !page.isClosed()) await screenshot('failure').catch(() => {})
  throw error
} finally {
  try {
    if (app?.pid && app.exitCode === null && app.signalCode === null) {
      try {
        execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' })
      } catch (error) {
        if (app.exitCode === null) throw error
      }
    }
    await browser?.close().catch(() => {})
    await host?.shutdown.shutdown(0)
    for (const dir of [home, stage]) await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
    if (report.stage === 'checks completed') {
      report.passed = true
      step('passed')
    }
  } finally {
    await writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2))
  }
}
