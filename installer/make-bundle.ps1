# Builds a self-contained install bundle for another monitored PC:
#   dist\LanUrlReview-install.zip
# It holds the agent, the registry service prebuilt for win-x64 and win-arm64 (no .NET needed on
# the target), the unpacked dev extension, and the installer scripts. No secrets: each PC creates
# its own token and certificate when install.ps1 runs there.
# Needs the .NET SDK here (on the dev machine). Run: .\installer\make-bundle.ps1
$ErrorActionPreference = 'Stop'
$root = Resolve-Path "$PSScriptRoot\.."
$out = Join-Path $root 'dist'
$stage = Join-Path $out 'LanUrlReview-install'

& node "$root\extension\tools\build.mjs" | Out-Host
foreach ($rid in @('win-x64', 'win-arm64')) {
    Write-Host "==> Publishing registry service for $rid"
    & dotnet publish "$root\registry-service\RegistryService.csproj" -c Release -r $rid --self-contained `
        -p:PublishSingleFile=true -p:DebugType=none -o "$root\registry-service\publish\$rid" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "dotnet publish $rid failed" }
}

Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path "$stage\agent\src", "$stage\agent\native-host", "$stage\installer", "$stage\extension" | Out-Null
Copy-Item "$root\agent\package.json" "$stage\agent\"
Copy-Item "$root\agent\src\*.js" "$stage\agent\src\"
Copy-Item "$root\agent\native-host\host.js", "$root\agent\native-host\package.json", "$root\agent\native-host\host-config.json" "$stage\agent\native-host\"
Copy-Item "$root\installer\install.ps1", "$root\installer\uninstall.ps1", "$root\installer\common.ps1" "$stage\installer\"
Copy-Item "$root\extension\dist\dev" "$stage\extension\dev" -Recurse
foreach ($rid in @('win-x64', 'win-arm64')) {
    New-Item -ItemType Directory -Force -Path "$stage\registry-service\publish\$rid" | Out-Null
    Copy-Item "$root\registry-service\publish\$rid\LanUrlReview.RegistryService.exe" "$stage\registry-service\publish\$rid\"
}
Copy-Item "$root\README.md" "$stage\"

$zip = Join-Path $out 'LanUrlReview-install.zip'
Remove-Item $zip -Force -ErrorAction SilentlyContinue
Compress-Archive -Path "$stage\*" -DestinationPath $zip
Write-Host "Bundle: $zip ($([math]::Round((Get-Item $zip).Length / 1MB)) MB)"
