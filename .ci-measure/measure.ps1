param([Parameter(Mandatory=$true)][string]$AuditRoot)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or $identity.Name -notlike '*\dsh-acp-ci') {
  throw 'The comparison requires the ordinary CI account'
}
if ((Split-Path -Leaf $AuditRoot) -notmatch '^dsh-acp-user-[0-9a-f]{32}$') { throw 'Unexpected test directory' }
if ($env:WINDSURF_API_KEY -or $env:DEEPSEEK_API_KEY -or $env:OPENAI_API_KEY -or $env:ANTHROPIC_API_KEY) {
  throw 'This test must run without provider credentials'
}

. (Join-Path $PSScriptRoot 'windows-ci-job.ps1')
$env:GITHUB_STEP_SUMMARY = Join-Path $AuditRoot 'summary.md'
$repo = (Get-Location).Path
$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
$env:HOME = $env:USERPROFILE
$env:APPDATA = [Environment]::GetFolderPath('ApplicationData')
$env:LOCALAPPDATA = [Environment]::GetFolderPath('LocalApplicationData')
$scratch = Join-Path $AuditRoot 'tmp'
$env:TEMP = $scratch
$env:TMP = $scratch
$env:NPM_CONFIG_CACHE = Join-Path $AuditRoot 'npm-cache'
$env:NPM_CONFIG_USERCONFIG = Join-Path $AuditRoot '.npmrc'
$env:PNPM_HOME = Join-Path $AuditRoot 'pnpm-home'
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $AuditRoot 'browser'
$env:DSH_UPSTREAM_CHECKOUT = Join-Path $repo 'h'
$env:DSH_E2E_LONG_FLOW_EVIDENCE = Join-Path $scratch 'raw'
$env:DSH_E2E_LONG_FLOW = '1'
$env:DSH_SNAPSHOT = 'replay'
$env:CI = 'true'
$manager = Join-Path $AuditRoot 'pm10'
$hostManager = Join-Path $AuditRoot 'pm11'
$env:PATH = (Join-Path $AuditRoot 'node') + ';' + (Join-Path $manager 'node_modules\.bin') + ';' + $env:PATH
$out = Join-Path $repo 'results'
New-Item -ItemType Directory -Path $out | Out-Null
New-Item -ItemType Directory -Path $scratch, $env:PNPM_HOME | Out-Null
Set-Content -LiteralPath $env:NPM_CONFIG_USERCONFIG -Value ''
try {
  foreach ($project in @($repo, $env:DSH_UPSTREAM_CHECKOUT)) {
    git config --global --add safe.directory ($project.Replace('\', '/'))
  }
  $hostRevision = git -C h rev-parse HEAD
  if ($hostRevision -cne '741a7ae1a55f760398cf93ae3fd9dbd97cb07e90' -or (git -C h describe --tags --exact-match HEAD) -cne 'dsh-v0.3.0-alpha.1') {
    throw 'Unexpected DSH revision or tag'
  }
  $adapter = Get-Content -Raw -LiteralPath package.json | ConvertFrom-Json
  $upstream = Get-Content -Raw -LiteralPath h/package.json | ConvertFrom-Json
  if ($adapter.engines.dsh -cne '0.3.0-alpha.1' -or $upstream.version -cne $adapter.engines.dsh -or
      $adapter.packageManager -cne 'pnpm@10.34.9' -or $upstream.packageManager -cne 'pnpm@11.28.5') {
    throw 'Unexpected target or package manager'
  }
  @{
    adapter = (git rev-parse HEAD)
    version = $adapter.version
    dsh = $hostRevision
    node = (node --version)
    workload = 'DSH Web native-control and scripted acp-devin, 100 turns each, then continuation'
    testSha256 = (Get-FileHash -LiteralPath test/e2e/long-conversation.e2e.ts -Algorithm SHA256).Hash
  } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $out 'metadata.json') -Encoding utf8NoBOM

  npm install --prefix $manager --ignore-scripts --no-audit --no-fund pnpm@10.34.9
  pnpm install --frozen-lockfile --package-import-method=copy --store-dir (Join-Path $AuditRoot 'pn10store')
  pnpm build
  npm install --prefix $hostManager --ignore-scripts --no-audit --no-fund pnpm@11.28.5
  $pn11 = Join-Path $hostManager 'node_modules\.bin\pnpm.cmd'
  $previousPath = $env:PATH
  $env:PATH = (Split-Path $pn11) + ';' + $previousPath
  Push-Location $env:DSH_UPSTREAM_CHECKOUT
  try {
    & $pn11 install --frozen-lockfile --package-import-method=copy --store-dir (Join-Path $AuditRoot 'pn11store')
    & $pn11 run build:artifacts
    & $pn11 --dir apps/web exec playwright install chromium
  } finally {
    Pop-Location
    $env:PATH = $previousPath
  }
  # Keep the ordinary test entry point, including the source tag and type checks.
  pnpm test:e2e test/e2e/long-conversation.e2e.ts
  if (!(Test-Path -LiteralPath (Join-Path $env:DSH_E2E_LONG_FLOW_EVIDENCE 'comparison-100.json'))) {
    throw 'The 100-turn test produced no comparison'
  }
} finally {
  try {
    # Keep session IDs, event payloads, DOM dumps and mock logs in the scratch directory.
    @'
import fs from 'node:fs'
import path from 'node:path'
const [source, dest] = process.argv.slice(2)
if (!fs.existsSync(source)) process.exit(0)
const save = (name, value) => fs.writeFileSync(path.join(dest, name), JSON.stringify(value, null, 2))
for (const name of fs.readdirSync(source)) {
  const file = path.join(source, name)
  if (!fs.lstatSync(file).isFile()) continue
  if (/^(?:(?:native-control|acp-devin)-[a-z0-9-]+|failure-100)\.png$/.test(name)) {
    fs.copyFileSync(file, path.join(dest, name))
  } else if (/^(native-control|acp-devin)-render-counts\.json$/.test(name)) {
    const { earlyRenderCounts, renderCounts, renderDuringTail } = JSON.parse(fs.readFileSync(file, 'utf8'))
    save(name, { earlyRenderCounts, renderCounts, renderDuringTail })
  } else if (name === 'failure-100.json') {
    const { run = {}, consoleErrors = [] } = JSON.parse(fs.readFileSync(file, 'utf8'))
    save(name, { phase: run.phase, provider: run.provider, turn: run.turn, consoleErrorCount: consoleErrors.length })
  } else if (name === 'comparison-100.json') {
    const { runs, errors } = JSON.parse(fs.readFileSync(file, 'utf8'))
    const observations = runs.map(({ provider, turns, checkpoints, earlyRenderCounts, renderDuringTail,
      historyScroll, performanceBaseline, limitations, toolKinds, snapshots, events }) => ({
      provider, turns, checkpoints, earlyRenderCounts, renderDuringTail, historyScroll, performanceBaseline,
      limitations, eventCount: events.length,
      tools: Object.fromEntries(Object.entries(toolKinds).map(([name, t]) => [name, { visible: t.visible, isError: t.isError }])),
      snapshots: Object.fromEntries(Object.entries(snapshots).map(([key, file]) => [key, path.basename(file)])),
    }))
    save(name, { runs: observations, consoleErrorCount: errors.length })
    if (errors.length || observations.length !== 2 ||
        observations.some((r, i) => r.provider !== ['native-control','acp-devin'][i] ||
          r.turns !== 100 || r.checkpoints.at(-1)?.turns !== 100 || !r.historyScroll || !r.snapshots.reloaded)) {
      throw Error('Incomplete 100-turn comparison')
    }
  }
}
'@ | node --input-type=module - $env:DSH_E2E_LONG_FLOW_EVIDENCE $out
  } finally {
    $env:TEMP = $AuditRoot
    $env:TMP = $AuditRoot
    node -e "require('node:fs/promises').rm(process.argv[1], { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(e => console.warn('Pending parent cleanup', e.code, e.syscall))" $scratch
  }
}
