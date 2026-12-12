# Exercise the official command without using an account or starting an ACP session.
param([Parameter(Mandatory=$true)][string]$AuditRoot)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$release = '1.5.30'
$archive = Join-Path $AuditRoot 'agy_cli_windows_x64.zip'
$directory = Join-Path $AuditRoot 'google-agy'
Invoke-WebRequest -ConnectionTimeoutSeconds 30 -OperationTimeoutSeconds 180 -Uri "https://github.com/google-antigravity/antigravity-cli/releases/download/$release/agy_cli_windows_x64.zip" -OutFile $archive
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne 'dfb2ba062dfe808a1ff698070e568a7cab2a999b1fc04afb5550d181aa7b37bf') { throw 'Antigravity download did not match the pinned release' }
Expand-Archive -LiteralPath $archive -DestinationPath $directory
# The pinned ZIP contains antigravity.exe. Google's Windows installer puts the CLI
# on PATH as agy.exe (https://antigravity.google/cli/install.ps1).
$releaseExe = Join-Path $directory 'antigravity.exe'
$exe = Join-Path $directory 'agy.exe'
Move-Item -LiteralPath $releaseExe -Destination $exe
if ((& $exe --version | Out-String).Trim() -notmatch '(?<![0-9.])1\.5\.30(?![0-9.])') { throw 'Unexpected Antigravity CLI version' }

Write-Output $exe
