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
$binary = @(Get-ChildItem -LiteralPath $directory -Filter agy.exe -Recurse -File)
if ($binary.Count -ne 1) { throw 'Expected exactly one official agy.exe' }
$exe = $binary[0].FullName
if ((& $exe --version | Out-String).Trim() -notmatch '(?<![0-9.])1\.5\.25(?![0-9.])') { throw 'Unexpected Antigravity CLI version' }
$usageHelp = (& $exe usage --help | Out-String)
if ($usageHelp -notmatch '(?im)agy(?:\.exe)?\s+usage\b' -or $usageHelp -notmatch '--json') { throw 'Missing Antigravity usage subcommand' }
Write-Output 'Official Windows Antigravity 1.5.25: checksum, version and usage --help passed'
