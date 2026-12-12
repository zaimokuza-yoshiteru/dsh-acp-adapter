param([switch]$Live, [switch]$DevinAccount)
# CI bootstrap only. All package commands run in the unprivileged child account.
$ErrorActionPreference = 'Stop'
$liveToken = $env:WINDSURF_API_KEY
Remove-Item Env:WINDSURF_API_KEY -ErrorAction SilentlyContinue
if ($Live -and $DevinAccount) { throw 'Choose a single Devin test mode' }
$usesLogin = $Live -or $DevinAccount
if ($usesLogin -and !$liveToken) { throw 'Missing DEVIN_CLI_TOKEN Secret' }
if ($Live -and $env:DEVIN_TEST_MODEL -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\z') { throw 'Live Windows CI requires the configured Devin test model' }
if ($Live -and ($env:GITHUB_RUN_ID -notmatch '^\d{1,15}$' -or $env:GITHUB_RUN_ATTEMPT -notmatch '^\d{1,15}$')) { throw 'Live Windows CI requires numeric workflow run metadata' }
$auditUser = 'dsh-acp-ci'
$auditRoot = Join-Path $env:RUNNER_TEMP ('dsh-acp-user-' + [guid]::NewGuid().ToString('N'))
$runnerTraceDirectory = $env:DEVIN_LIVE_TRACE_DIR
$workspace = (Get-Location).Path
$developerKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock'
$developerProperty = 'AllowDevelopmentWithoutDevLicense'
$previousDeveloperMode = Get-ItemPropertyValue -Path $developerKey -Name $developerProperty -ErrorAction SilentlyContinue
$createdUser = $false
$createdProfileSid = $null
$child = $null
$grantedWorkspace = $false
$traceCopyFailed = $false
$traceRunSucceeded = $false
$primaryFailure = $null
$cleanupFailures = [System.Collections.Generic.List[string]]::new()
function Invoke-AuditCleanup([string]$Operation, [scriptblock]$Action) {
  try {
    & $Action
    Write-Host "Audit cleanup ${Operation}: succeeded"
  } catch {
    $cleanupFailures.Add("${Operation}: $($_.Exception.Message)")
    Write-Warning "Audit cleanup ${Operation}: failed: $($_.Exception.Message)"
  }
}
try {
  New-Item -ItemType Directory -Path $auditRoot | Out-Null
  if ($Live) {
    if (!$runnerTraceDirectory) { throw 'Live Windows CI requires a dedicated trace output directory' }
    New-Item -ItemType Directory -Path (Join-Path $auditRoot 'devin-live-diagnostics') -Force | Out-Null
    New-Item -ItemType Directory -Path $runnerTraceDirectory -Force | Out-Null
  }
  # Include npm so the ordinary user can install its own pinned pnpm without
  # relying on an administrator's package-manager installation or cache.
  Copy-Item (Split-Path (Get-Command node).Source) (Join-Path $auditRoot 'node') -Recurse
  $auditPassword = ConvertTo-SecureString ('Aa1!' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
  $account = New-LocalUser -Name $auditUser -Password $auditPassword -AccountNeverExpires -PasswordNeverExpires
  $createdUser = $true
  if ($usesLogin) {
    $sid = $account.SID.Value
    if (Get-CimInstance -ClassName Win32_UserProfile -Filter "SID='$sid'") { throw 'CI requires a fresh ordinary-user profile' }
    $createdProfileSid = $sid
  }
  $usersGroup = Get-LocalGroup -SID 'S-1-5-32-545'
  if (!(Get-LocalGroupMember -Group $usersGroup | Where-Object { $_.SID -eq $account.SID })) {
    Add-LocalGroupMember -Group $usersGroup -Member $account
  }
  if (Get-LocalGroupMember -Group (Get-LocalGroup -SID 'S-1-5-32-544') | Where-Object { $_.SID -eq $account.SID }) { throw 'CI account must not be an administrator' }
  # One inheritable ACE covers existing and newly created children. Explicitly
  # stamping every descendant would require traversing pnpm's long paths again
  # at cleanup, including paths that did not exist when access was granted.
  & icacls $auditRoot /grant ('*' + $account.SID.Value + ':(OI)(CI)M') /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Failed to grant toolchain directory access' }
  # Revoke even when a grant fails after partially applying its change.
  $grantedWorkspace = $true
  & icacls $workspace /grant ('*' + $account.SID.Value + ':(OI)(CI)M') /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Failed to grant workspace access' }
  if (!(Test-Path $developerKey)) { New-Item -Path $developerKey -Force | Out-Null }
  New-ItemProperty -Path $developerKey -Name $developerProperty -Value 0 -PropertyType DWord -Force | Out-Null
  $credentials = [pscredential]::new(($env:COMPUTERNAME + '\' + $auditUser), $auditPassword)
  $stdout = Join-Path $auditRoot 'stdout.log'
  $stderr = Join-Path $auditRoot 'stderr.log'
  $arguments = '-NoLogo -NoProfile -NonInteractive -File "' + (Join-Path $workspace 'scripts/windows-user-ci.ps1') + '" -AuditRoot "' + $auditRoot + '"'
  if ($Live) {
    if ([string]::IsNullOrWhiteSpace($env:DEVIN_TEST_COST) -or $env:DEVIN_TEST_COST.Length -gt 512) { throw 'Missing or invalid authorized Devin price' }
    $costBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($env:DEVIN_TEST_COST))
    $arguments += ' -Live -DevinTestModel ' + $env:DEVIN_TEST_MODEL + ' -DevinTestCostBase64 ' + $costBase64 + ' -WorkflowRunId ' + $env:GITHUB_RUN_ID + ' -WorkflowRunAttempt ' + $env:GITHUB_RUN_ATTEMPT
  }
  if ($DevinAccount) { $arguments += ' -DevinAccount' }
  $childEnvironment = @{}
  if ($usesLogin) { $childEnvironment.WINDSURF_API_KEY = $liveToken }
  $liveToken = $null
  try {
    $child = Start-Process -FilePath (Get-Command pwsh).Source -ArgumentList $arguments -WorkingDirectory $workspace -Credential $credentials -LoadUserProfile -RedirectStandardOutput $stdout -RedirectStandardError $stderr -Environment $childEnvironment -PassThru
  } finally {
    $childEnvironment.Clear()
  }
  $timeoutMs = if ($Live) { 9 * 60000 } else { 48 * 60000 }
  if (!$child.WaitForExit($timeoutMs)) { throw 'Ordinary-user CI timed out' }
  $child.WaitForExit()
  Write-Host "Ordinary-user CI exit code: $($child.ExitCode)"
  Get-Content $stdout
  Get-Content $stderr
  $summary = Join-Path $auditRoot 'summary.md'
  if ($env:GITHUB_STEP_SUMMARY -and (Test-Path $summary)) {
    Get-Content -Raw $summary | Add-Content -Path $env:GITHUB_STEP_SUMMARY
  }
  if ($child.ExitCode -ne 0) { throw "Ordinary-user CI failed: $($child.ExitCode)" }
  $traceRunSucceeded = $true
} catch {
  $primaryFailure = $_
} finally {
  if ($child) {
    Invoke-AuditCleanup 'ordinary-user process' {
      try {
        if (!$child.HasExited) {
          $child.Kill($true)
          if (!$child.WaitForExit(10000)) { throw 'Ordinary-user process did not exit' }
        }
      } finally {
        $child.Dispose()
      }
    }
  }
  if ($Live) {
    try {
      $childTraceDirectory = Join-Path $auditRoot 'devin-live-diagnostics'
      $safeTraceFiles = @(Get-ChildItem -LiteralPath $childTraceDirectory -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^real-devin-live-[a-f0-9]{24}\.jsonl$' })
      foreach ($traceFile in $safeTraceFiles) {
        Copy-Item -LiteralPath $traceFile.FullName -Destination (Join-Path $runnerTraceDirectory $traceFile.Name) -Force
      }
      if ($safeTraceFiles.Count -eq 0) {
        $traceCopyFailed = $true
        Write-Warning 'No safe Devin live JSONL trace was produced by the ordinary-user process'
      }
    } catch {
      $traceCopyFailed = $true
      Write-Warning 'Could not copy the safe Devin live JSONL trace before audit cleanup'
    }
  }
  Invoke-AuditCleanup 'developer mode' {
    if ($null -eq $previousDeveloperMode) {
      if (Get-ItemProperty -Path $developerKey -Name $developerProperty -ErrorAction SilentlyContinue) {
        Remove-ItemProperty -Path $developerKey -Name $developerProperty
      }
    } else {
      Set-ItemProperty -Path $developerKey -Name $developerProperty -Value $previousDeveloperMode
    }
  }
  if ($grantedWorkspace) {
    Invoke-AuditCleanup 'workspace access' {
      & icacls $workspace /remove:g ('*' + $account.SID.Value) /Q | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Failed to revoke workspace access: icacls exit $LASTEXITCODE" }
      $remaining = (Get-Acl -LiteralPath $workspace).Access | Where-Object {
        $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $account.SID.Value
      }
      if ($remaining) { throw 'Audit account still has a workspace access entry after revocation' }
    }
  }
  if ($createdUser) {
    Invoke-AuditCleanup 'per-run tools' {
      # Only descendants left by the fresh local user created above.
      $temporarySid=$account.SID.Value
      Start-Sleep -Seconds 3
      # Chromium may also own a crash handler or an isolated extension utility.
      # Only collect processes under this run's non-reused disposable identity.
      if ($auditUser -ne 'dsh-acp-ci' -or !$temporarySid -or $temporarySid -ne (Get-LocalUser -Name $auditUser).SID.Value) { throw 'Unexpected profile' }
      foreach ($p in @(Get-CimInstance Win32_Process)) {
        $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction SilentlyContinue
        if ($owner -and $owner.Sid -eq $temporarySid) {
          Write-Host "Closing test-only $($p.Name)"
          Invoke-CimMethod -InputObject $p -MethodName Terminate -ErrorAction SilentlyContinue | Out-Null
        }
      }
      Start-Sleep -Seconds 3
    }
  }
  if ($createdProfileSid) {
    # The CLI can resolve Known Folders even after its parent is killed. Remove only the profile created by this run.
    Invoke-AuditCleanup 'ordinary-user profile' {
      $filter = "SID='$createdProfileSid'"
      $deadline = [DateTime]::UtcNow.AddSeconds(75)
      do {
        $ownedProfile = Get-CimInstance -ClassName Win32_UserProfile -Filter $filter
        if (!$ownedProfile) { break }
        if ($ownedProfile.SID -ne $createdProfileSid -or $ownedProfile.Special) { throw 'Unexpected CI profile owner' }
        if (!$ownedProfile.Loaded) {
          $profileDirectory = $ownedProfile.LocalPath
          Remove-CimInstance -InputObject $ownedProfile
          if ((Get-CimInstance -ClassName Win32_UserProfile -Filter $filter) -or (Test-Path -LiteralPath $profileDirectory)) { throw 'CI profile still exists' }
          break
        }
        if ([DateTime]::UtcNow -ge $deadline) { throw 'CI profile still loaded' }
        Start-Sleep -Milliseconds 500
      } while ($true)
    }
  }
  if ($createdUser) { Invoke-AuditCleanup 'ordinary-user account' { Remove-LocalUser -SID $account.SID } }
  Invoke-AuditCleanup 'audit directory' {
    # Windows can briefly report ENOTEMPTY or a sharing violation as handles close.
    # Use the runner's Node so the cleanup process itself is outside the audit directory.
    node -e "require('node:fs/promises').rm(process.argv[1],{recursive:true,force:true,maxRetries:12,retryDelay:300}).catch(e=>{console.error(e.code,e.syscall,require('node:path').basename(e.path));process.exitCode=1})" $auditRoot
    if ($LASTEXITCODE -ne 0 -or (Test-Path -LiteralPath $auditRoot)) { throw 'Could not remove the audit directory' }
  }
  if ($Live -and $traceRunSucceeded -and $traceCopyFailed) {
    $cleanupFailures.Add('Failed to preserve safe Devin live diagnostics')
  }
}
if ($null -ne $primaryFailure) { throw $primaryFailure }
if ($cleanupFailures.Count -gt 0) { throw ('Audit cleanup failed: ' + ($cleanupFailures -join '; ')) }
