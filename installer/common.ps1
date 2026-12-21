# Shared helpers for install.ps1, uninstall.ps1 and the agent's dev-setup.ps1.
# Dot-source this file:  . "$PSScriptRoot\common.ps1"

Set-StrictMode -Version Latest

$script:NativeHostName = 'com.lanurlreview.host'

function New-RandomSecret {
    param([int]$Bytes = 32)
    $buf = New-Object byte[] $Bytes
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buf)
    # base64url, no padding
    return [Convert]::ToBase64String($buf).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Write-SecretFile {
    param([string]$Path, [string]$Value)
    [System.IO.File]::WriteAllText($Path, $Value, (New-Object System.Text.UTF8Encoding $false))
}

# Folder readable only by SYSTEM and Administrators (inheritance removed).
function Set-AdminOnlyAcl {
    param([string]$Path)
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $prop = [System.Security.AccessControl.PropagationFlags]::None
    foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {   # SYSTEM, BUILTIN\Administrators
        $id = New-Object System.Security.Principal.SecurityIdentifier $sid
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($id, 'FullControl', $inherit, $prop, 'Allow')
        $acl.AddAccessRule($rule)
    }
    Set-Acl -Path $Path -AclObject $acl
}

# Returns the CIDR of the first IPv4 interface that has a default gateway, e.g. 192.168.1.0/24.
function Get-LanSubnet {
    $cfg = Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } | Select-Object -First 1
    if (-not $cfg) { throw 'No connected network adapter with a default gateway was found. Pass -Subnet explicitly.' }
    $ip = $cfg.IPv4Address | Select-Object -First 1
    $bits = [int]$ip.PrefixLength
    $bytes = ([System.Net.IPAddress]::Parse($ip.IPAddress)).GetAddressBytes()
    # Mask byte by byte: each byte keeps min(8, bits left) leading bits.
    $net = for ($i = 0; $i -lt 4; $i++) {
        $keep = [Math]::Min(8, [Math]::Max(0, $bits - 8 * $i))
        $bytes[$i] -band (256 - [int][Math]::Pow(2, 8 - $keep))
    }
    return [pscustomobject]@{
        Cidr         = "$($net -join '.')/$bits"
        Address      = $ip.IPAddress
        InterfaceAlias = $cfg.InterfaceAlias
        NetworkCategory = (Get-NetConnectionProfile -InterfaceIndex $cfg.InterfaceIndex -ErrorAction SilentlyContinue).NetworkCategory
    }
}

function Test-PrivateCidr {
    param([string]$Cidr)
    $ip, $bits = $Cidr.Split('/')
    $b = ([System.Net.IPAddress]::Parse($ip)).GetAddressBytes()
    $bits = [int]$bits
    return (($b[0] -eq 10 -and $bits -ge 8) -or
            ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31 -and $bits -ge 12) -or
            ($b[0] -eq 192 -and $b[1] -eq 168 -and $bits -ge 16))
}

# Self-signed TLS certificate for the agent API. Writes tls.pfx + tls.pass into $OutDir and
# returns the SHA-256 fingerprint (AA:BB:.. form) that the viewer pins.
function New-AgentCertificate {
    param(
        [string]$OutDir,
        [string[]]$DnsNames,
        [string[]]$IpAddresses = @(),
        [ValidateSet('CurrentUser', 'LocalMachine')][string]$Store = 'LocalMachine'
    )
    $san = (@($DnsNames | ForEach-Object { "DNS=$_" }) + @($IpAddresses | ForEach-Object { "IPAddress=$_" })) -join '&'
    # CertSign: Electron (BoringSSL) only accepts a pinned self-signed cert as a trust anchor
    # when it may sign certificates. It is self-signed and its key never leaves the agent.
    $cert = New-SelfSignedCertificate -Subject "CN=$($DnsNames[0]) LAN URL Review agent" `
        -TextExtension @("2.5.29.17={text}$san", '2.5.29.37={text}1.3.6.1.5.5.7.3.1') `
        -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 `
        -KeyExportPolicy Exportable -KeyUsage DigitalSignature, KeyEncipherment, CertSign `
        -NotAfter (Get-Date).AddYears(5) -CertStoreLocation "Cert:\$Store\My"
    try {
        $pass = New-RandomSecret 24
        $secure = ConvertTo-SecureString $pass -AsPlainText -Force
        Export-PfxCertificate -Cert $cert -FilePath (Join-Path $OutDir 'tls.pfx') -Password $secure -CryptoAlgorithmOption AES256_SHA256 | Out-Null
        Write-SecretFile (Join-Path $OutDir 'tls.pass') $pass
        $sha = [System.Security.Cryptography.SHA256]::Create().ComputeHash($cert.RawData)
        return (($sha | ForEach-Object { $_.ToString('X2') }) -join ':')
    } finally {
        # The PFX file is the only copy the agent needs; do not leave the key in the cert store.
        Remove-Item -Path "Cert:\$Store\My\$($cert.Thumbprint)" -DeleteKey -ErrorAction SilentlyContinue
    }
}

# Registers the native messaging host for Edge and Chrome.
# Scope Machine = HKLM (all users, needs admin). Scope User = HKCU (dev).
function Register-NativeHost {
    param(
        [string]$HostDir,           # folder that holds host.js
        [string]$OutDir,            # where host.bat and the host manifest are written
        [string]$NodeExe,
        [string[]]$ExtensionIds,
        [ValidateSet('Machine', 'User')][string]$Scope = 'Machine'
    )
    $bat = Join-Path $OutDir 'lan-url-review-host.bat'
    $hostJs = Join-Path $HostDir 'host.js'
    Set-Content -Path $bat -Encoding ASCII -Value @(
        '@echo off',
        "`"$NodeExe`" `"$hostJs`" %*"
    )
    $manifest = [ordered]@{
        name            = $script:NativeHostName
        description     = 'LAN URL Review native messaging host'
        path            = $bat
        type            = 'stdio'
        allowed_origins = @($ExtensionIds | Where-Object { $_ } | ForEach-Object { "chrome-extension://$_/" })
    }
    $manifestPath = Join-Path $OutDir "$($script:NativeHostName).json"
    [System.IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))

    $root = if ($Scope -eq 'Machine') { 'HKLM:' } else { 'HKCU:' }
    foreach ($browserKey in @('SOFTWARE\Google\Chrome\NativeMessagingHosts', 'SOFTWARE\Microsoft\Edge\NativeMessagingHosts')) {
        $key = Join-Path "$root\$browserKey" $script:NativeHostName
        New-Item -Path $key -Force | Out-Null
        Set-ItemProperty -Path $key -Name '(default)' -Value $manifestPath
    }
    return $manifestPath
}

function Unregister-NativeHost {
    param([ValidateSet('Machine', 'User')][string]$Scope = 'Machine')
    $root = if ($Scope -eq 'Machine') { 'HKLM:' } else { 'HKCU:' }
    foreach ($browserKey in @('SOFTWARE\Google\Chrome\NativeMessagingHosts', 'SOFTWARE\Microsoft\Edge\NativeMessagingHosts')) {
        Remove-Item -Path (Join-Path "$root\$browserKey" $script:NativeHostName) -Force -ErrorAction SilentlyContinue
    }
}

function Find-NodeExe {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $default = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if (Test-Path $default) { return $default }
    throw 'node.exe not found. Install Node.js 22.13+ (ARM64 build on ARM64 PCs).'
}
