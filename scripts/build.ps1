<#
.SYNOPSIS
  Build the standalone Windows x64 executable at dist\paradox-focuscode.exe.
.PARAMETER SkipTests
  Skip the quality gates (not recommended for releases).
#>
param([switch]$SkipTests)
. "$PSScriptRoot\_common.ps1"
Assert-Command 'bun' 'Install Bun from https://bun.sh.'
Push-Location $RepoRoot
try {
    if (-not $SkipTests) {
        & "$PSScriptRoot\test.ps1"
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } else {
        Invoke-Checked 'bun' @('install', '--frozen-lockfile')
    }
    $dist = Join-Path $RepoRoot 'dist'
    $exe = Join-Path $dist 'paradox-focuscode.exe'
    if (-not (Test-Path $dist)) { New-Item -ItemType Directory -Path $dist | Out-Null }
    if (Test-Path $exe) {
        Write-Step "Removing previous build: $exe"
        Remove-Item -LiteralPath $exe
    }
    Write-Step 'Compiling standalone executable (bun-windows-x64)'
    Invoke-Checked 'bun' @('build', 'src/cli/index.ts', '--compile', '--target=bun-windows-x64', '--minify',
        '--sourcemap=none', '--windows-title=Paradox FocusCode', '--windows-publisher=Paradox FocusCode contributors',
        '--windows-version=0.1.0.0', '--windows-description=Control layer for OpenCode',
        '--windows-copyright=MIT License', '--outfile', $exe)
    Write-Step 'Smoke test'
    $v = & $exe --version
    if ($LASTEXITCODE -ne 0) { Write-Host 'Built executable failed to run' -ForegroundColor Red; exit 1 }
    Write-Info "paradox-focuscode --version -> $v"
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLowerInvariant()
    Write-Info "SHA-256: $hash"
    Write-Step "Built $exe"
    exit 0
} finally {
    Pop-Location
}
