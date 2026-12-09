# Exercise the official command without using an account or starting an ACP session.
param([Parameter(Mandatory=$true)][string]$AuditRoot)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$release = '1.5.25'
$archive = Join-Path $AuditRoot 'agy_cli_windows_x64.zip'
$directory = Join-Path $AuditRoot 'google-agy'
Invoke-WebRequest -ConnectionTimeoutSeconds 30 -OperationTimeoutSeconds 180 -Uri "https://github.com/google-antigravity/antigravity-cli/releases/download/$release/agy_cli_windows_x64.zip" -OutFile $archive
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne 'de7196fff446bd7cc853f14b31f7cb6976fd67efec94a8fc9ee16d92f7581093') { throw 'Antigravity download did not match the pinned release' }
Expand-Archive -LiteralPath $archive -DestinationPath $directory
# The pinned ZIP contains antigravity.exe. Google's Windows installer puts the CLI
# on PATH as agy.exe (https://antigravity.google/cli/install.ps1).
$releaseExe = Join-Path $directory 'antigravity.exe'
$exe = Join-Path $directory 'agy.exe'
Move-Item -LiteralPath $releaseExe -Destination $exe
if ((& $exe --version | Out-String).Trim() -notmatch '(?<![0-9.])1\.5\.25(?![0-9.])') { throw 'Unexpected Antigravity CLI version' }
# This release writes subcommand help to stderr even when it exits successfully.
$usageHelp = (& $exe usage --help 2>&1 | Out-String)
if ($usageHelp -notmatch '(?im)^\s*Usage:\s+agy(?:\.exe)?\s+usage\b' -or $usageHelp -notmatch '(?m)^\s*--json\b') { throw 'Missing Antigravity usage subcommand' }
# The caller gives this exact executable to DSH for the signed-out usage query.
Write-Host "Official Windows Antigravity $release passed checksum, version and usage help"
return $exe
