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
$openCodePrefix = Join-Path $AuditRoot 'OpenCode CLI'
New-Item -ItemType Directory -Path $openCodePrefix | Out-Null
Set-Content -LiteralPath (Join-Path $openCodePrefix 'package.json') -Value '{"private":true,"allowScripts":{"@opencode/cli@2.4.5":true}}'
npm install --prefix $openCodePrefix --no-audit --no-fund --strict-allow-scripts "@opencode/cli@2.4.5"
# postinstall replaces the tarball's text placeholder with the native PE binary.
$openCodeExe = Join-Path $openCodePrefix 'node_modules\@opencode\cli\bin\opencode.exe'
if ((& $openCodeExe --version | Out-String).Trim() -notmatch '^(?:opencode v)?2\.4\.5$') { throw 'OpenCode postinstall did not supply the pinned native executable' }
$env:DSH_TEST_OPENCODE_PACKAGE_COMMAND = Join-Path $openCodePrefix 'node_modules\.bin\opencode.cmd'
try {
 pnpm exec vitest run --no-file-parallelism --reporter=verbose test/unit/host/opencode-project-probe.spec.ts test/unit/host/edited-launch.spec.ts test/integration/process/opencode-package.spec.ts test/unit/client/reference-scope.spec.ts test/unit/client/team-member-state.spec.ts test/unit/client/session-handoff.spec.ts test/unit/host/confirmed-tool-files.spec.ts test/unit/client/ui-contracts.spec.ts test/contracts/architecture.spec.ts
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
