#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Installs the LAN URL Review agent on a monitored Windows machine (x64 or ARM64).

.DESCRIPTION
  - Copies the agent (Node) to C:\Program Files\LanUrlReview and creates
    C:\ProgramData\LanUrlReview (readable only by SYSTEM and Administrators).
  - Generates the API token, the registry-service secret and a self-signed TLS certificate.
  - Registers the native messaging host for Edge and Chrome (all users).
  - Force-installs the extension through ExtensionInstallForcelist (store IDs only).
  - Installs the elevated registry service (Windows service, LocalSystem, loopback only).
  - Runs the agent at boot as a SYSTEM scheduled task.
  - Adds an inbound firewall rule for the API port, limited to the LAN subnet.

  Re-running upgrades in place and keeps the token, certificate and log.

.EXAMPLE
  .\install.ps1 -EdgeExtensionId abcdefghijklmnopabcdefghijklmnop -ChromeExtensionId ponmlkjihgfedcbaponmlkjihgfedcba

.EXAMPLE
  # Testing with the unpacked dev extension (load it yourself in each browser profile):
  .\install.ps1 -DevExtensionId gkphmfkmbfkodeiakgphodiebijgpjbk
#>
[CmdletBinding()]
param(
    [ValidatePattern('^[a-p]{32}$')][string]$EdgeExtensionId,
    [ValidatePattern('^[a-p]{32}$')][string]$ChromeExtensionId,
    [ValidatePattern('^[a-p]{32}$')][string]$DevExtensionId,
    [string]$Subnet,
    [ValidateRange(1, 65535)][int]$ApiPort = 47810,
    [ValidateRange(0, 3650)][int]$RetentionDays = 90,
    [ValidateSet('Private', 'Domain', 'Private,Domain')][string]$FirewallProfile = 'Private',
    [switch]$NewCertificate
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\common.ps1"

$RepoRoot = Resolve-Path "$PSScriptRoot\.."
$InstallDir = Join-Path $env:ProgramFiles 'LanUrlReview'
$DataDir = Join-Path $env:ProgramData 'LanUrlReview'
$ServiceName = 'LanUrlReviewRegistry'
$TaskName = 'LanUrlReview Agent'
$FirewallRuleName = 'LanUrlReview-API'
$IngestPort = 47811
$RegistryPort = 47812

function Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }

if (-not ($EdgeExtensionId -or $ChromeExtensionId -or $DevExtensionId)) {
    throw 'Give at least one extension ID: -EdgeExtensionId / -ChromeExtensionId (store) or -DevExtensionId (unpacked testing).'
}

# ------------------------------------------------------------------ prerequisites
Step 'Checking prerequisites'
$osArch = (Get-CimInstance Win32_OperatingSystem).OSArchitecture   # e.g. "ARM 64-bit Processor" or "64-bit"
$isArm = $osArch -match 'ARM'
$rid = if ($isArm) { 'win-arm64' } else { 'win-x64' }
$NodeExe = Find-NodeExe
$nodeInfo = (& $NodeExe -p "process.version + ' ' + process.arch").Trim()
$nodeVersion, $nodeArch = $nodeInfo.Split(' ')
if ([version]($nodeVersion.TrimStart('v')) -lt [version]'22.13.0') { throw "Node $nodeVersion is too old; install Node 22.13 or newer." }
if ($isArm -and $nodeArch -ne 'arm64') { Write-Warning "Node is $nodeArch on an ARM64 PC (it runs emulated). Install the ARM64 build of Node for native speed." }
Write-Host "    OS: $osArch, Node: $nodeInfo ($NodeExe), registry service build: $rid"

if (-not $Subnet) {
    $lan = Get-LanSubnet
    $Subnet = $lan.Cidr
    Write-Host "    Detected LAN: $Subnet on '$($lan.InterfaceAlias)' (this PC: $($lan.Address), network profile: $($lan.NetworkCategory))"
    if ($lan.NetworkCategory -eq 'Public' -and $FirewallProfile -notmatch 'Public') {
        Write-Warning "This network is set to 'Public'. The firewall rule applies to the '$FirewallProfile' profile only, so viewers cannot connect until you set this network to Private (Settings > Network & internet > your network > Private network)."
    }
}
if (-not (Test-PrivateCidr $Subnet)) { throw "Subnet $Subnet is not a private (RFC 1918) range. Refusing to expose the API to it." }

# ------------------------------------------------------------------ stop old instance (upgrade)
Step 'Stopping any previous installation'
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -like "*LanUrlReview\agent\src\service.js*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
if (Get-Service $ServiceName -ErrorAction SilentlyContinue) { Stop-Service $ServiceName -Force -ErrorAction SilentlyContinue }

# ------------------------------------------------------------------ files
Step "Copying program files to $InstallDir"
New-Item -ItemType Directory -Force -Path "$InstallDir\agent\src", "$InstallDir\agent\native-host" | Out-Null
Copy-Item "$RepoRoot\agent\package.json" "$InstallDir\agent\" -Force
Copy-Item "$RepoRoot\agent\src\*.js" "$InstallDir\agent\src\" -Force
Copy-Item "$RepoRoot\agent\native-host\host.js", "$RepoRoot\agent\native-host\package.json" "$InstallDir\agent\native-host\" -Force
[System.IO.File]::WriteAllText("$InstallDir\agent\native-host\host-config.json", (@{ ingestPort = $IngestPort } | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))

$prebuilt = Join-Path $RepoRoot "registry-service\publish\$rid"
if (-not (Test-Path "$prebuilt\LanUrlReview.RegistryService.exe")) {
    if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
        throw "No prebuilt registry service at $prebuilt and no .NET SDK here. On a dev machine run: dotnet publish registry-service -c Release -r $rid --self-contained -p:PublishSingleFile=true -o registry-service\publish\$rid"
    }
    Step "Building the registry service ($rid, self-contained)"
    & dotnet publish "$RepoRoot\registry-service\RegistryService.csproj" -c Release -r $rid --self-contained -p:PublishSingleFile=true -o $prebuilt | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'dotnet publish failed' }
}
New-Item -ItemType Directory -Force -Path "$InstallDir\registry-service" | Out-Null
Copy-Item "$prebuilt\*" "$InstallDir\registry-service\" -Recurse -Force
$ServiceExe = "$InstallDir\registry-service\LanUrlReview.RegistryService.exe"

# ------------------------------------------------------------------ data folder and secrets
Step "Preparing $DataDir (SYSTEM and Administrators only)"
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
Set-AdminOnlyAcl $DataDir
foreach ($name in @('api-token', 'service-secret')) {
    $p = Join-Path $DataDir $name
    if (-not (Test-Path $p)) { Write-SecretFile $p (New-RandomSecret) }
}
$fpFile = Join-Path $DataDir 'tls.fingerprint'
if ($NewCertificate -or -not (Test-Path (Join-Path $DataDir 'tls.pfx'))) {
    Step 'Creating the self-signed TLS certificate'
    $ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' } | ForEach-Object IPAddress)
    $fp = New-AgentCertificate -OutDir $DataDir -DnsNames @($env:COMPUTERNAME) -IpAddresses $ips -Store LocalMachine
    Write-SecretFile $fpFile $fp
}

$config = [ordered]@{
    dataDir             = $DataDir
    subnet              = $Subnet
    apiPort             = $ApiPort
    ingestPort          = $IngestPort
    registryServicePort = $RegistryPort
    retentionDays       = $RetentionDays
    devLoopback         = $false
}
[System.IO.File]::WriteAllText("$DataDir\agent.json", ($config | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))
$installInfo = [ordered]@{ edgeExtensionId = $EdgeExtensionId; chromeExtensionId = $ChromeExtensionId; devExtensionId = $DevExtensionId; subnet = $Subnet; apiPort = $ApiPort; nodeExe = $NodeExe }
[System.IO.File]::WriteAllText("$DataDir\install.json", ($installInfo | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))

# ------------------------------------------------------------------ native messaging host
Step 'Registering the native messaging host for Edge and Chrome (all users)'
$manifest = Register-NativeHost -HostDir "$InstallDir\agent\native-host" -OutDir "$InstallDir\agent\native-host" -NodeExe $NodeExe `
    -ExtensionIds @($EdgeExtensionId, $ChromeExtensionId, $DevExtensionId) -Scope Machine
Write-Host "    $manifest"

# ------------------------------------------------------------------ force-install the extension
function Add-ForceInstall($policyKey, $id, $updateUrl) {
    $key = "HKLM:\SOFTWARE\Policies\$policyKey\ExtensionInstallForcelist"
    New-Item -Path $key -Force | Out-Null
    $entry = "$id;$updateUrl"
    $props = Get-ItemProperty -Path $key
    $names = @($props.PSObject.Properties | Where-Object { $_.Name -match '^\d+$' })
    if ($names | Where-Object { $_.Value -like "$id;*" }) { return }
    $next = 1
    while ($names.Name -contains "$next") { $next++ }
    Set-ItemProperty -Path $key -Name "$next" -Value $entry -Type String
}
if ($EdgeExtensionId) {
    Step 'Force-installing the extension in Edge (Edge Add-ons)'
    Add-ForceInstall 'Microsoft\Edge' $EdgeExtensionId 'https://edge.microsoft.com/extensionwebstorebase/v1/crx'
}
if ($ChromeExtensionId) {
    Step 'Force-installing the extension in Chrome (Chrome Web Store)'
    Add-ForceInstall 'Google\Chrome' $ChromeExtensionId 'https://clients2.google.com/service/update2/crx'
}
if ($DevExtensionId -and -not ($EdgeExtensionId -or $ChromeExtensionId)) {
    Write-Warning 'Only a dev extension ID was given: load the unpacked extension (extension\dev in the install bundle, extension\dist\dev in the repo) in each browser profile (Developer mode).'
}

# ------------------------------------------------------------------ registry service
Step "Installing the registry service ($ServiceName, LocalSystem, 127.0.0.1:$RegistryPort)"
$binPath = "`"$ServiceExe`" --data-dir `"$DataDir`" --port $RegistryPort"
if (Get-Service $ServiceName -ErrorAction SilentlyContinue) {
    & sc.exe config $ServiceName binPath= $binPath start= auto | Out-Null
} else {
    New-Service -Name $ServiceName -BinaryPathName $binPath -DisplayName 'LAN URL Review - Browser Policy Service' `
        -Description 'Turns browser incognito/InPrivate mode on or off for the LAN URL Review agent. Loopback only.' -StartupType Automatic | Out-Null
}
& sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/5000/restart/30000 | Out-Null
Start-Service $ServiceName

# ------------------------------------------------------------------ agent scheduled task
Step "Registering the agent to run at boot as SYSTEM ('$TaskName')"
$action = New-ScheduledTaskAction -Execute $NodeExe -Argument "`"$InstallDir\agent\src\service.js`" --config `"$DataDir\agent.json`"" -WorkingDirectory "$InstallDir\agent"
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'LAN URL Review agent: browsing log store and LAN API.' -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

# ------------------------------------------------------------------ firewall
Step "Firewall: allow TCP $ApiPort from $Subnet only (profile: $FirewallProfile)"
Remove-NetFirewallRule -Name $FirewallRuleName -ErrorAction SilentlyContinue
New-NetFirewallRule -Name $FirewallRuleName -DisplayName 'LAN URL Review agent API (LAN only)' `
    -Direction Inbound -Action Allow -Protocol TCP -LocalPort $ApiPort -RemoteAddress $Subnet `
    -Program $NodeExe -Profile ($FirewallProfile -split ',') | Out-Null

# ------------------------------------------------------------------ verify
Step 'Waiting for the agent to listen'
$listening = $null
for ($i = 0; $i -lt 20 -and -not $listening; $i++) {
    Start-Sleep -Seconds 1
    $listening = Get-NetTCPConnection -State Listen -LocalPort $ApiPort -ErrorAction SilentlyContinue | Select-Object -First 1
}
if ($listening) {
    if ($listening.LocalAddress -in @('0.0.0.0', '::')) { Write-Warning "The API is listening on all interfaces ($($listening.LocalAddress)); expected the LAN address only." }
    Write-Host "    Listening on $($listening.LocalAddress):$ApiPort" -ForegroundColor Green
} else {
    Write-Warning "The agent is not listening yet. Check $DataDir\agent.log"
}

Write-Host ''
Write-Host 'Installed. Add this machine in the viewer (Machines... > Add a machine):' -ForegroundColor Green
Write-Host "  Name:        $env:COMPUTERNAME"
Write-Host "  Host or IP:  $(if ($listening) { $listening.LocalAddress } else { '<this PC''s LAN IP>' })"
Write-Host "  Port:        $ApiPort"
Write-Host "  API token:   $(Get-Content (Join-Path $DataDir 'api-token') -Raw)"
Write-Host "  Fingerprint: $(Get-Content $fpFile -Raw)"
Write-Host ''
Write-Host 'Treat the token like a password. To show it again later (as admin):'
Write-Host "  Get-Content '$DataDir\api-token'; Get-Content '$DataDir\tls.fingerprint'"
