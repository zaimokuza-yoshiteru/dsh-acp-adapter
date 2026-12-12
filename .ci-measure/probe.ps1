param([Parameter(Mandatory=$true)][string]$AuditRoot)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.Name -notlike '*\dsh-acp-ci') { throw "Unexpected test account" }
if ((Get-Content .ci-measure/probe.txt -Raw).Trim() -eq 'scoped') {
  . (Join-Path $PWD '.ci-measure/start-job.ps1')
  $proc = Start-Process (Join-Path $AuditRoot 'node/node.exe') -ArgumentList '-e "setTimeout(()=>{},60000)"' -PassThru -NoNewWindow
  Write-Host "Test child started: $($proc.ProcessName)"
}
Write-Host 'Probe finished'
exit 0
