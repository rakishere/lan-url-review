#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Removes the LAN URL Review agent from this machine.

.DESCRIPTION
  Stops and removes the agent task, the registry service, the firewall rule, the native host
  registration and the extension force-install entries, then deletes the program folder.
  By default it also deletes the log store and secrets (C:\ProgramData\LanUrlReview) and
  removes the incognito/guest-mode policies this tool manages, so private browsing is allowed
  again. Use -KeepData or -KeepPolicies to keep either.
#>
[CmdletBinding()]
param(
    [switch]$KeepData,
    [switch]$KeepPolicies
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\common.ps1"

$InstallDir = Join-Path $env:ProgramFiles 'LanUrlReview'
$DataDir = Join-Path $env:ProgramData 'LanUrlReview'
$ServiceName = 'LanUrlReviewRegistry'
$TaskName = 'LanUrlReview Agent'
$FirewallRuleName = 'LanUrlReview-API'

function Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }

$info = $null
if (Test-Path "$DataDir\install.json") { $info = Get-Content "$DataDir\install.json" -Raw | ConvertFrom-Json }

Step 'Stopping and removing the agent task'
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -like "*LanUrlReview\agent\src\service.js*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Step 'Stopping and removing the registry service'
if (Get-Service $ServiceName -ErrorAction SilentlyContinue) {
    Stop-Service $ServiceName -Force -ErrorAction SilentlyContinue
    & sc.exe delete $ServiceName | Out-Null
}

Step 'Removing the firewall rule'
Remove-NetFirewallRule -Name $FirewallRuleName -ErrorAction SilentlyContinue

Step 'Unregistering the native messaging host'
Unregister-NativeHost -Scope Machine

Step 'Removing extension force-install entries'
$ids = @()
if ($info) { $ids = @($info.edgeExtensionId, $info.chromeExtensionId) | Where-Object { $_ } }
foreach ($policyKey in @('Microsoft\Edge', 'Google\Chrome')) {
    $key = "HKLM:\SOFTWARE\Policies\$policyKey\ExtensionInstallForcelist"
    if (-not (Test-Path $key)) { continue }
    $props = (Get-ItemProperty -Path $key).PSObject.Properties | Where-Object { $_.Name -match '^\d+$' }
    foreach ($p in $props) {
        foreach ($id in $ids) {
            if ($p.Value -like "$id;*") { Remove-ItemProperty -Path $key -Name $p.Name }
        }
    }
}

if (-not $KeepPolicies) {
    Step 'Allowing incognito/InPrivate again (removing the policies this tool manages)'
    $values = @(
        @('SOFTWARE\Policies\Google\Chrome', 'IncognitoModeAvailability'),
        @('SOFTWARE\Policies\Google\Chrome', 'BrowserGuestModeEnabled'),
        @('SOFTWARE\Policies\Microsoft\Edge', 'InPrivateModeAvailability'),
        @('SOFTWARE\Policies\Microsoft\Edge', 'BrowserGuestModeEnabled')
    )
    $roots = @('HKLM:') + @(Get-ChildItem 'Registry::HKEY_USERS' | Where-Object { $_.PSChildName -match '^S-1-5-21(-\d+){4}$' } | ForEach-Object { "Registry::HKEY_USERS\$($_.PSChildName)" })
    foreach ($root in $roots) {
        foreach ($v in $values) {
            Remove-ItemProperty -Path (Join-Path $root $v[0]) -Name $v[1] -ErrorAction SilentlyContinue
        }
    }
    Write-Host '    Users who were signed out keep their per-user setting until this is re-run while they are signed in.'
}

Step "Removing $InstallDir"
Remove-Item $InstallDir -Recurse -Force -ErrorAction SilentlyContinue

if ($KeepData) {
    Write-Host "Kept $DataDir (log store, token, certificate)."
} else {
    Step "Deleting $DataDir (log store, token, certificate)"
    Remove-Item $DataDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host 'Uninstalled. Restart Edge and Chrome to unload the extension. Per-user spool files, if any, are in %LOCALAPPDATA%\LanUrlReview.' -ForegroundColor Green
