param([Parameter(Mandatory=$true)][string]$AuditRoot, [string]$DevinTestModel, [string]$DevinTestCostBase64, [string]$WorkflowRunId, [string]$WorkflowRunAttempt, [switch]$Live, [switch]$DevinAccount)
$ErrorActionPreference = 'Stop'
$liveToken = $env:WINDSURF_API_KEY
Remove-Item Env:WINDSURF_API_KEY -ErrorAction SilentlyContinue
if (($Live -or $DevinAccount) -and !$liveToken) { throw 'Missing DEVIN_CLI_TOKEN Secret in ordinary-user process' }
$PSNativeCommandUseErrorActionPreference = $true
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Package CI must not run as administrator' }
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
$manager = Join-Path $AuditRoot 'package-manager'
$env:PATH = (Join-Path $AuditRoot 'node') + ';' + (Join-Path $manager 'node_modules\.bin') + ';' + $env:PATH
New-Item -ItemType Directory -Force $env:TEMP, $env:PNPM_HOME | Out-Null

$repo=(Get-Location).Path
$env:FLOW_AGENT=(Get-Content .ci-flow/selected.txt -Raw).Trim()
$env:DSH_UPSTREAM_CHECKOUT=Join-Path $repo 'h'
$env:DSH_SNAPSHOT='replay'
$env:PLAYWRIGHT_BROWSERS_PATH=Join-Path $AuditRoot 'browser'
$env:FLOW_MODEL_ROOT=Join-Path $AuditRoot 'inference'
npm install --prefix $manager --ignore-scripts --no-audit --no-fund pnpm@10.34.9
pnpm install --frozen-lockfile --package-import-method=copy --store-dir (Join-Path $AuditRoot 'pn10store')
pnpm build
$pm11=Join-Path $AuditRoot 'pm11'
npm install --prefix $pm11 --ignore-scripts --no-audit --no-fund pnpm@11.28.5
$pn11=Join-Path $pm11 'node_modules/.bin/pnpm.cmd'
$before=$env:PATH
$env:PATH=(Split-Path $pn11)+';'+$before
Push-Location h
try {
 & $pn11 install --frozen-lockfile --package-import-method=copy --store-dir (Join-Path $AuditRoot 'pn11store')
 & $pn11 run build:artifacts
 & $pn11 --dir apps/web exec playwright install chromium
} finally { Pop-Location; $env:PATH=$before }
New-Item -ItemType Directory -Path results -Force | Out-Null
$electron=Join-Path $AuditRoot 'electron.zip'
$desktop=Join-Path $AuditRoot 'electron'
curl.exe -fsSL --retry 3 --max-time 360 --output $electron https://github.com/electron/electron/releases/download/v44.11.5/electron-v44.11.5-win32-x64.zip
if ((Get-FileHash $electron -Algorithm SHA256).Hash -ne '2938040ee81382bb8a99954425a316fee17f23d55f5be0ef413275f7e793c8af') {throw 'Mismatched Electron binary'}
Expand-Archive -LiteralPath $electron -DestinationPath $desktop
$env:DSH_E2E_ELECTRON=Join-Path $desktop 'electron.exe'
Copy-Item .ci-flow/flow.e2e.ts test/e2e/flow.e2e.ts
if ($env:FLOW_AGENT -eq 'devin') {
  if (!$DevinAccount -or !$liveToken) {throw 'Missing account'}
  $env:FLOW_DEVIN_EXE=node scripts/install-ci-devin.mjs $AuditRoot
} else {
  if ($liveToken -or $DevinAccount) { throw 'Unexpected account' }
  npm install --prefix $env:FLOW_MODEL_ROOT --ignore-scripts --no-audit --no-fund node-llama-cpp@3.22.4
  $weights=Join-Path $env:FLOW_MODEL_ROOT 'local.gguf'
  curl.exe -fLsS --max-time 330 --retry 3 --output $weights 'https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF/resolve/7be6f65f1db715fe5dc5a4634c0d459b4eed42ec/SmolLM2-360M-Instruct-Q4_K_M.gguf'
  if ((Get-FileHash $weights -Algorithm SHA256).Hash -ne '2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2') {throw 'Model SHA mismatch'}
  if ($env:FLOW_AGENT -eq 'antigravity') {
    $env:FLOW_AGY_EXE=(& ./.ci-flow/agy.ps1 -AuditRoot $AuditRoot | Select-Object -Last 1)
  }
}
try {
 if ($DevinAccount) { $env:WINDSURF_API_KEY=$liveToken; $liveToken=$null }
 $capturePassed=$true
 try { node .ci-flow/win.mjs $AuditRoot } catch { $capturePassed=$false; Write-Warning "See Electron receipt" }
 Remove-Item Env:DSH_E2E_ELECTRON
 $env:DSH_E2E_SCREENSHOTS=Join-Path $repo 'results'
 $env:DSH_E2E_EVIDENCE_DIR=Join-Path $repo 'results'
 node h/node_modules/vitest/vitest.mjs run --config test/e2e/vitest.config.mjs --reporter=verbose test/e2e/native-file-path.e2e.ts test/e2e/team-card-layout.e2e.ts test/e2e/team-management.e2e.ts test/e2e/product-controls.e2e.ts test/e2e/session-reference.e2e.ts test/e2e/session-handoff.e2e.ts
 if (!$capturePassed) { throw "Electron case failed" }
}
finally {
 Remove-Item Env:WINDSURF_API_KEY -ErrorAction SilentlyContinue
 # Ask the original non-admin file owner to dispose per-CLI temporary objects.
 # Leave final cleanup and independent directory-existence checks to the parent.
 $sandbox=Join-Path $AuditRoot 'tmp'
 if ($sandbox -ne $env:TEMP -or (Split-Path -Leaf $AuditRoot) -notmatch '^dsh-acp-user-[0-9a-f]{32}$') { throw 'Unexpected test directory' }
 $env:TEMP=$AuditRoot
 $env:TMP=$AuditRoot
 node -e "require('node:fs/promises').rm(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300}).then(()=>console.log('Temporary files removed by original owner'),e=>console.log('Pending owner cleanup',e.code,e.syscall,require('node:path').basename(e.path)))" $sandbox
}
