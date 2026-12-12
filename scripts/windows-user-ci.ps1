param([Parameter(Mandatory=$true)][string]$AuditRoot, [string]$DevinTestModel, [string]$DevinTestCostBase64, [string]$WorkflowRunId, [string]$WorkflowRunAttempt, [switch]$Live, [switch]$DevinAccount)
$ErrorActionPreference = 'Stop'
$liveToken = $env:WINDSURF_API_KEY
Remove-Item Env:WINDSURF_API_KEY -ErrorAction SilentlyContinue
if (($Live -or $DevinAccount) -and !$liveToken) { throw 'Missing DEVIN_CLI_TOKEN Secret in ordinary-user process' }
$PSNativeCommandUseErrorActionPreference = $true
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Package CI must not run as administrator' }
. (Join-Path $PSScriptRoot 'windows-ci-job.ps1')
Write-Output "Ordinary-user CI: $($identity.Name)"
$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
$env:HOME = $env:USERPROFILE
$env:APPDATA = [Environment]::GetFolderPath('ApplicationData')
$env:LOCALAPPDATA = [Environment]::GetFolderPath('LocalApplicationData')
$env:TEMP = Join-Path $AuditRoot 'tmp'
$env:TMP = $env:TEMP
$env:NPM_CONFIG_CACHE = Join-Path $AuditRoot 'npm-cache'
$env:NPM_CONFIG_USERCONFIG = Join-Path $AuditRoot '.npmrc'
$env:PNPM_HOME = Join-Path $AuditRoot 'pnpm-home'
# Report locally; the bootstrap account forwards it to the runner-owned summary.
$env:GITHUB_STEP_SUMMARY = Join-Path $AuditRoot 'summary.md'
$failedChecks = [Collections.Generic.List[string]]::new()
function Invoke-PackageCheck([string]$Name, [scriptblock]$Check) {
  $result = 'passed'
  try { & $Check } catch {
    $failedChecks.Add($Name)
    $result = 'failed'
    Write-Warning "$Name failed. $($_.Exception.Message)"
  }
  Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value "- $Name — $result"
}
$manager = Join-Path $AuditRoot 'package-manager'
$env:PATH = (Join-Path $AuditRoot 'node') + ';' + (Join-Path $manager 'node_modules\.bin') + ';' + $env:PATH
New-Item -ItemType Directory -Force $env:TEMP, $env:PNPM_HOME | Out-Null
Set-Content -Path $env:NPM_CONFIG_USERCONFIG -Value ''
git config --global --add safe.directory (Get-Location).Path
try {
if (!$Live -and !$DevinAccount) {
npm install --prefix $manager --ignore-scripts --no-audit --no-fund pnpm@10.34.9
# Keep TypeScript declaration paths under node_modules. A Windows hardlink can
# resolve to its extensionless content-store path during Typert analysis.
pnpm install --frozen-lockfile --package-import-method=copy --store-dir (Join-Path $AuditRoot 'pnpm-store')
# A private npm prefix with spaces exercises the official Windows .cmd launcher.
$openCodePrefix = Join-Path $AuditRoot 'OpenCode CLI'
New-Item -ItemType Directory -Path $openCodePrefix | Out-Null
Set-Content -LiteralPath (Join-Path $openCodePrefix 'package.json') -Value '{"private":true,"allowScripts":{"@opencode/cli@2.4.5":true}}'
npm install --prefix $openCodePrefix --no-audit --no-fund --strict-allow-scripts "@opencode/cli@2.4.5"
# postinstall replaces the tarball's text placeholder with the native PE binary.
$openCodeExe = Join-Path $openCodePrefix 'node_modules\@opencode\cli\bin\opencode.exe'
if ((& $openCodeExe --version | Out-String).Trim() -notmatch '^(?:opencode v)?2\.4\.5$') { throw 'OpenCode postinstall did not supply the pinned native executable' }
$env:DSH_TEST_OPENCODE_PACKAGE_COMMAND = Join-Path $openCodePrefix 'node_modules\.bin\opencode.cmd'
pnpm build
Invoke-PackageCheck 'Type checks and Vitest' { pnpm ci:published-checks }
}
$devinExe = node scripts/install-ci-devin.mjs $AuditRoot
if ($DevinAccount) {
  try {
    $env:WINDSURF_API_KEY = $liveToken
    $liveToken = $null
    node scripts/check-devin-account.mjs $devinExe
  } finally {
    Remove-Item Env:WINDSURF_API_KEY -ErrorAction SilentlyContinue
  }
  return
}
if ($Live) {
  if ($DevinTestModel -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\z') { throw 'Missing configured Devin test model in ordinary-user process' }
  if ($WorkflowRunId -notmatch '^\d{1,15}$' -or $WorkflowRunAttempt -notmatch '^\d{1,15}$') { throw 'Missing safe Devin live workflow metadata' }
  $env:DEVIN_LIVE_WORKFLOW_RUN = $WorkflowRunId
  $env:DEVIN_LIVE_WORKFLOW_ATTEMPT = $WorkflowRunAttempt
  $env:DEVIN_LIVE_TRACE_DIR = Join-Path $AuditRoot 'devin-live-diagnostics'
  New-Item -ItemType Directory -Path $env:DEVIN_LIVE_TRACE_DIR -Force | Out-Null
  $env:DEVIN_LIVE_ALLOW_USAGE = '1'
  $env:DEVIN_TEST_COST = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($DevinTestCostBase64))
  $env:DEVIN_TEST_MODEL = $DevinTestModel
  try {
    $env:WINDSURF_API_KEY = $liveToken
    $liveToken = $null
    node scripts/check-devin-live.ts $devinExe
  } finally {
    Remove-Item Env:WINDSURF_API_KEY -ErrorAction SilentlyContinue
  }
} else {
  node scripts/check-devin-mcp.ts $devinExe ([Environment]::GetFolderPath('ApplicationData'))
  $packed = @(npm pack --ignore-scripts --json | Out-String | ConvertFrom-Json)
  if ($packed.Count -ne 1) { throw 'Expected one packed adapter' }
  # The .4.2 and .4.3 releases have identical runtime dependencies. Keep them
  # separate from the candidate's Host, including the baseline pnpm version.
  $releasedProject = Join-Path $AuditRoot 'old'
  Invoke-PackageCheck 'Install the released Windows Host as an ordinary user' {
    $legacyManager = Join-Path $AuditRoot 'pnpm-old'
    New-Item -ItemType Directory -Path $releasedProject | Out-Null
    foreach ($file in 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml') {
      Copy-Item -LiteralPath (Join-Path '.local/upgrade-baseline' $file) -Destination $releasedProject
    }
    npm install --prefix $legacyManager --ignore-scripts --no-audit --no-fund pnpm@10.7.0
    $legacyPnpm = Join-Path $legacyManager 'node_modules/pnpm/bin/pnpm.cjs'
    Push-Location $releasedProject
    try {
      $manifest = Get-Content -Raw -LiteralPath 'package.json' | ConvertFrom-Json
      $managerVersion = (node $legacyPnpm --version | Out-String).Trim()
      if ($manifest.version -cne '0.2.3-alpha.4.2' -or $manifest.packageManager -cne "pnpm@$managerVersion") {
        throw 'Unexpected Windows baseline or pnpm version'
      }
      node $legacyPnpm install --frozen-lockfile --package-import-method=copy --store-dir (Join-Path $AuditRoot 'pnpm-store')
    } finally {
      Pop-Location
    }
  }
  Invoke-PackageCheck 'Compact and restore sidecar history across published plugin versions' {
    $baseline = @(npm pack --ignore-scripts --json --pack-destination $AuditRoot "@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.3" | Out-String | ConvertFrom-Json)
    if ($baseline.Count -ne 1) { throw 'Expected one released adapter for the sidecar upgrade test' }
    node scripts/verify-sidecar-upgrade.mjs (Join-Path $AuditRoot $baseline[0].filename) $packed[0].filename $releasedProject
  }
  Invoke-PackageCheck 'Upgrade and resume the original Windows session' {
    $previous = @(npm pack --ignore-scripts --json --pack-destination $AuditRoot "@zaimokuza/dsh-acp-adapter@0.2.3-alpha.4.2" | Out-String | ConvertFrom-Json)
    if ($previous.Count -ne 1) { throw 'Expected one released adapter for the Windows upgrade test' }
    node scripts/verify-legacy-preset-upgrade.mjs --windows-state (Join-Path $AuditRoot $previous[0].filename) $packed[0].filename $releasedProject
  }
  Invoke-PackageCheck 'Official Windows Agent catalog launchers' { node scripts/check-windows-agent-catalog.mjs $AuditRoot }
  $script:verifiedSignedOutCli = $null
  Invoke-PackageCheck 'Official Windows Antigravity command' {
    $script:verifiedSignedOutCli = & "$PSScriptRoot/check-windows-agy.ps1" -AuditRoot $AuditRoot
  }
  Invoke-PackageCheck 'Packed DSH quota, official signed-out panel and desktop checks' {
    $env:DSH_E2E_BROWSER_CHANNEL = 'msedge'
    if (!$script:verifiedSignedOutCli) {
      node scripts/check-agy-account.mjs --tgz $packed[0].filename
      throw 'Fixture and desktop checks passed; official signed-out panel could not run without a verified CLI'
    }
    node scripts/check-agy-account.mjs --tgz $packed[0].filename --signed-out-cli $script:verifiedSignedOutCli
  }
  if ($failedChecks.Count) { throw "Failed Windows checks: $($failedChecks -join ', ')" }
}
} finally {
  # Browser and CLI scratch files can be accessible only to this account.
  # The parent separately checks removal of the entire per-run directory.
  $scratch = Join-Path $AuditRoot 'tmp'
  if ($identity.Name -like '*\dsh-acp-ci' -and (Split-Path -Leaf $AuditRoot) -match '^dsh-acp-user-[0-9a-f]{32}$' -and $scratch -eq $env:TEMP) {
    $env:TEMP = $AuditRoot
    $env:TMP = $AuditRoot
    node -e "require('node:fs/promises').rm(process.argv[1], { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(e => console.warn('Pending parent cleanup', e.code, e.syscall))" $scratch
  }
}
