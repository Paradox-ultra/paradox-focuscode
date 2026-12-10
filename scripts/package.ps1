<#
.SYNOPSIS
  Package a release: portable ZIP, standalone EXE, SBOM and SHA256SUMS.txt in release\.
  Run scripts\build.ps1 first.
#>
. "$PSScriptRoot\_common.ps1"
Push-Location $RepoRoot
try {
    $exe = Join-Path $RepoRoot 'dist\paradox-focuscode.exe'
    if (-not (Test-Path $exe)) { Write-Host 'dist\paradox-focuscode.exe not found. Run scripts\build.ps1 first.' -ForegroundColor Red; exit 2 }
    $version = (Get-Content (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json).version
    $release = Join-Path $RepoRoot 'release'
    $stage = Join-Path $release "paradox-focuscode-$version-win-x64"

    Write-Step "Preparing release folder $release"
    if (Test-Path $stage) { Remove-Item -LiteralPath $stage -Recurse }
    New-Item -ItemType Directory -Path (Join-Path $stage 'scripts') -Force | Out-Null

    Write-Step 'Copying files'
    Copy-Item -LiteralPath $exe -Destination $stage
    foreach ($f in @('README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md')) {
        Copy-Item -LiteralPath (Join-Path $RepoRoot $f) -Destination $stage
    }
    foreach ($f in @('install.ps1', 'uninstall.ps1', 'doctor.ps1')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $f) -Destination (Join-Path $stage 'scripts')
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '_common.ps1') -Destination (Join-Path $stage 'scripts')

    Write-Step 'Generating SBOM (CycloneDX)'
    Invoke-Checked 'bun' @('run', 'scripts/sbom.ts', (Join-Path $release 'sbom.cdx.json'))

    $zip = Join-Path $release "paradox-focuscode-$version-win-x64.zip"
    $releaseExe = Join-Path $release 'paradox-focuscode.exe'
    if (Test-Path $zip) { Remove-Item -LiteralPath $zip }
    Write-Step "Creating $zip"
    Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip
    Copy-Item -LiteralPath $exe -Destination $releaseExe -Force

    Write-Step 'Writing SHA256SUMS.txt'
    $lines = foreach ($file in @($releaseExe, $zip, (Join-Path $release 'sbom.cdx.json'))) {
        $h = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
        "$h  $(Split-Path -Leaf $file)"
    }
    $sums = Join-Path $release 'SHA256SUMS.txt'
    [System.IO.File]::WriteAllText($sums, (($lines -join "`n") + "`n"))
    Get-Content $sums | ForEach-Object { Write-Info $_ }
    Remove-Item -LiteralPath $stage -Recurse
    Write-Step 'Release artifacts ready in release\'
    exit 0
} finally {
    Pop-Location
}
