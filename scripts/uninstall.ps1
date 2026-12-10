<#
.SYNOPSIS
  Remove Paradox FocusCode installed by install.ps1. Only Paradox FocusCode-owned paths are touched.
.PARAMETER RemoveData
  Also erase Paradox FocusCode's own settings, logs, checkpoints and backups
  (%APPDATA%\ParadoxFocusCode and %LOCALAPPDATA%\ParadoxFocusCode). OpenCode is never touched.
.PARAMETER WhatIf
  Show what would be removed without removing anything.
#>
param([switch]$RemoveData, [switch]$WhatIf)
. "$PSScriptRoot\_common.ps1"

$installDir = Join-Path $env:LOCALAPPDATA 'Programs\ParadoxFocusCode'
$exe = Join-Path $installDir 'paradox-focuscode.exe'
$lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Paradox FocusCode.lnk'
$dataDirs = @((Join-Path $env:APPDATA 'ParadoxFocusCode'), (Join-Path $env:LOCALAPPDATA 'ParadoxFocusCode'))

# Exact, app-specific paths only. No wildcards, no parent directories.
$targets = @($exe, $lnk)
if ($RemoveData) { $targets += $dataDirs }

Write-Step 'Paradox FocusCode uninstall'
foreach ($t in $targets) {
    if (Test-Path -LiteralPath $t) { Write-Info "will remove: $t" } else { Write-Info "not present: $t" }
}
Write-Info 'OpenCode (install, config, credentials) will NOT be touched.'
if ($WhatIf) { Write-Step 'WhatIf: nothing removed.'; exit 0 }

$answer = Read-Host 'Type UNINSTALL to continue'
if ($answer -ne 'UNINSTALL') { Write-Host 'Cancelled.'; exit 4 }

foreach ($t in $targets) {
    if (Test-Path -LiteralPath $t) {
        Remove-Item -LiteralPath $t -Recurse -Force
        Write-Info "removed: $t"
    }
}
if ((Test-Path -LiteralPath $installDir) -and -not (Get-ChildItem -LiteralPath $installDir -Force)) {
    Remove-Item -LiteralPath $installDir
    Write-Info "removed empty folder: $installDir"
}

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($userPath -and (($userPath -split ';') -contains $installDir)) {
    $new = ($userPath -split ';' | Where-Object { $_ -ne '' -and $_ -ne $installDir }) -join ';'
    [Environment]::SetEnvironmentVariable('Path', $new, 'User')
    Write-Info 'Removed install folder from user PATH.'
}
Write-Step 'Done.'
exit 0
