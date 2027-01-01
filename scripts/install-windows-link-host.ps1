#requires -Version 7.4
param([Parameter(Mandatory=$true)][string]$Root)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# The per-user installer also writes registry entries. Use only a disposable hosted VM.
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_ARCH -ne 'X64' -or !$env:RUNNER_TEMP) {
  throw 'DSH Desktop installation requires a GitHub-hosted Windows x64 runner'
}
$temp = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($env:RUNNER_TEMP))
$directory = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Root))
if (!$directory.StartsWith($temp + '\', [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Use a dedicated directory under RUNNER_TEMP'
}
for ($parent = [IO.DirectoryInfo]::new($directory); $parent.FullName -ne $temp; $parent = $parent.Parent) {
  if ($parent.Exists -and ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The Desktop test directory must not follow a link or junction'
  }
}

# Pinned from https://download.deepseek.com/dsh-desk/feeds/win-x64/develop.yml
$version = '0.4.1-alpha.1'
$expected = 'yHfvSULQ7LdMuwCmP2XJSi5NIQfPGYMTr/EddCQ46YGD3YJv1xXiNAi1oeAGOAyry5Gpmy6NQpvBo1y7PtCAkA=='
$manifest = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../package.json') | ConvertFrom-Json
if ($manifest.engines.dsh -cne $version) { throw 'Refresh the pinned Windows installer for this DSH target' }
$null = [IO.Directory]::CreateDirectory($directory)
$stage = (New-Item -ItemType Directory -Path (Join-Path $directory 'desktop-host')).FullName
$installer = Join-Path $stage 'installer.exe'
$uri = "https://download.deepseek.com/dsh-desk/bin/win-x64/develop/deepseek-harness-${version}-win-x64.exe"
$null = Invoke-WebRequest -Uri $uri -OutFile $installer -MaximumRedirection 0 -ConnectionTimeoutSeconds 30 -OperationTimeoutSeconds 180
if ((Get-Item -LiteralPath $installer).Length -ne 313638304) { throw 'Unexpected DSH installer length' }
if ((Get-FileHash -LiteralPath $installer -Algorithm SHA512).Hash -ne [Convert]::ToHexString([Convert]::FromBase64String($expected))) {
  throw 'DSH installer SHA-512 did not match the pinned release'
}
$signature = Get-AuthenticodeSignature -LiteralPath $installer
if ($signature.Status -ne 'Valid' -or !$signature.SignerCertificate -or !$signature.TimeStamperCertificate) {
  throw 'DSH installer requires a valid Authenticode signature and timestamp'
}

# Match upstream apps/desktop/tests/packaged-chat/desktop.mjs. NSIS requires /D last and unquoted.
$destination = Join-Path $stage 'installed Desktop'
$setup = Start-Process -FilePath $installer -WorkingDirectory $stage -ArgumentList "/S /D=$destination" -PassThru -RedirectStandardOutput (Join-Path $stage 'setup.log')
try {
  if (!$setup.WaitForExit(180000)) {
    $setup.Kill($true)
    throw 'DSH Desktop installation timed out'
  }
  if ($setup.ExitCode -ne 0) { throw "DSH Desktop installer exited with $($setup.ExitCode)" }
} finally {
  $setup.Dispose()
}
$apps = @(Get-ChildItem -LiteralPath $destination -File -Filter '*.exe' | Where-Object { $_.Name -notmatch 'uninstall' })
if ($apps.Count -ne 1) { throw 'Expected a single installed DSH Desktop executable' }
return $apps[0].FullName
