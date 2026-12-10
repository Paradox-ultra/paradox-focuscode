<#
.SYNOPSIS
  Run Paradox FocusCode from source. Any arguments are forwarded to the CLI.
.EXAMPLE
  .\scripts\dev.ps1 status
#>
. "$PSScriptRoot\_common.ps1"
Assert-Command 'bun' 'Install Bun from https://bun.sh (no administrator rights needed).'
Push-Location $RepoRoot
try {
    if (-not (Test-Path (Join-Path $RepoRoot 'node_modules'))) {
        Write-Step 'Installing dependencies from the lockfile'
        Invoke-Checked 'bun' @('install', '--frozen-lockfile')
    }
    Write-Step "Running from source: paradox-focuscode $($args -join ' ')"
    & bun run src/cli/index.ts @args
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
