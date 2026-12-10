<#
.SYNOPSIS
  Check prerequisites and run `paradox-focuscode doctor`.
#>
. "$PSScriptRoot\_common.ps1"
Write-Step 'Prerequisites'
Write-Info "PowerShell $($PSVersionTable.PSVersion)"
foreach ($cmd in @('git', 'opencode', 'bun')) {
    $c = Get-Command $cmd -ErrorAction SilentlyContinue
    if ($c) { Write-Info "found ${cmd}: $($c.Source)" } else { Write-Info "not found: $cmd" }
}

$candidates = @(
    (Join-Path $RepoRoot 'paradox-focuscode.exe'),
    (Join-Path $RepoRoot 'dist\paradox-focuscode.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\ParadoxFocusCode\paradox-focuscode.exe')
)
$exe = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($exe) {
    Write-Step "Running $exe doctor"
    & $exe doctor
    exit $LASTEXITCODE
}
if (Get-Command bun -ErrorAction SilentlyContinue) {
    Write-Step 'Running doctor from source'
    Push-Location $RepoRoot
    try { & bun run src/cli/index.ts doctor; exit $LASTEXITCODE } finally { Pop-Location }
}
Write-Host 'Neither a built executable nor Bun was found.' -ForegroundColor Red
exit 3
