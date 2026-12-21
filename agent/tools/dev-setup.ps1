# Development setup for the agent (no admin needed). Creates agent\.devdata with:
#   agent.json (API on 127.0.0.1 only), api-token, service-secret, tls.pfx/tls.pass
# and registers the native host for the current user (HKCU) with the dev extension ID.
# Re-running keeps existing secrets and the DB.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\..\..\installer\common.ps1"

$agentDir = Resolve-Path "$PSScriptRoot\.."
$dev = Join-Path $agentDir '.devdata'
New-Item -ItemType Directory -Force -Path $dev | Out-Null

$configPath = Join-Path $dev 'agent.json'
if (-not (Test-Path $configPath)) {
    $cfg = [ordered]@{ dataDir = '.'; devLoopback = $true; apiPort = 47810; ingestPort = 47811; registryServicePort = 47812; retentionDays = 90 }
    [System.IO.File]::WriteAllText($configPath, ($cfg | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))
}
foreach ($name in @('api-token', 'service-secret')) {
    $p = Join-Path $dev $name
    if (-not (Test-Path $p)) { Write-SecretFile $p (New-RandomSecret) }
}
$fpFile = Join-Path $dev 'tls.fingerprint'
if (-not (Test-Path (Join-Path $dev 'tls.pfx'))) {
    $fp = New-AgentCertificate -OutDir $dev -DnsNames @('localhost', $env:COMPUTERNAME) -IpAddresses @('127.0.0.1') -Store CurrentUser
    Write-SecretFile $fpFile $fp
}

$idFile = Join-Path $agentDir '..\extension\dist\dev-extension-id.txt'
if (-not (Test-Path $idFile)) { throw 'Build the extension first: cd extension; node tools/build.mjs' }
$devId = (Get-Content $idFile -Raw).Trim()
$manifest = Register-NativeHost -HostDir (Join-Path $agentDir 'native-host') -OutDir $dev -NodeExe (Find-NodeExe) -ExtensionIds @($devId) -Scope User

Write-Host "Dev data:        $dev"
Write-Host "Native host:     $manifest (HKCU, extension $devId)"
Write-Host "API:             https://127.0.0.1:47810  (dev, loopback only)"
Write-Host "API token:       $(Get-Content (Join-Path $dev 'api-token') -Raw)"
Write-Host "TLS fingerprint: $(Get-Content $fpFile -Raw)"
