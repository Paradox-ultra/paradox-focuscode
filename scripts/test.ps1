<#
.SYNOPSIS
  Run quality gates: typecheck, lint and the full test suite.
#>
. "$PSScriptRoot\_common.ps1"
Assert-Command 'bun' 'Install Bun from https://bun.sh.'
Push-Location $RepoRoot
try {
    Write-Step 'Installing dependencies from the lockfile'
    Invoke-Checked 'bun' @('install', '--frozen-lockfile')
    Write-Step 'Typecheck'
    Invoke-Checked 'bun' @('run', 'typecheck')
    Write-Step 'Lint'
    Invoke-Checked 'bun' @('run', 'lint')
    Write-Step 'Tests'
    Invoke-Checked 'bun' @('test')
    Write-Step 'All quality gates passed'
    exit 0
} finally {
    Pop-Location
}
