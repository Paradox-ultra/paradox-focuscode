<#
.SYNOPSIS
  Install paradox-focuscode.exe for the current user (no administrator rights).
.DESCRIPTION
  Copies the executable to %LOCALAPPDATA%\Programs\ParadoxFocusCode. PATH and Start Menu changes are
  made ONLY when you pass -AddToPath / -StartMenuShortcut.
.PARAMETER AddToPath
  Append the install folder to your user PATH (not the system PATH).
.PARAMETER StartMenuShortcut
  Create a Start Menu shortcut for the current user.
#>
param([switch]$AddToPath, [switch]$StartMenuShortcut)
. "$PSScriptRoot\_common.ps1"

$source = Join-Path (Split-Path -Parent $PSScriptRoot) 'paradox-focuscode.exe'
if (-not (Test-Path $source)) { $source = Join-Path (Split-Path -Parent $PSScriptRoot) 'dist\paradox-focuscode.exe' }
if (-not (Test-Path $source)) { Write-Host 'paradox-focuscode.exe not found next to this script.' -ForegroundColor Red; exit 2 }

$target = Join-Path $env:LOCALAPPDATA 'Programs\ParadoxFocusCode'
Write-Step "Installing to $target"
if (-not (Test-Path $target)) { New-Item -ItemType Directory -Path $target | Out-Null }
Copy-Item -LiteralPath $source -Destination (Join-Path $target 'paradox-focuscode.exe') -Force
Write-Info 'Copied paradox-focuscode.exe'

if ($AddToPath) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @()
    if ($userPath) { $parts = $userPath -split ';' | Where-Object { $_ -ne '' } }
    if ($parts -contains $target) {
        Write-Info 'Install folder is already on your user PATH.'
    } else {
        Write-Step "Adding $target to your USER PATH (you asked for -AddToPath)"
        [Environment]::SetEnvironmentVariable('Path', (($parts + $target) -join ';'), 'User')
        Write-Info 'Open a new terminal for the PATH change to take effect.'
    }
} else {
    Write-Info "PATH not changed. Run it as: & '$target\paradox-focuscode.exe'  (or re-run with -AddToPath)"
}

if ($StartMenuShortcut) {
    $lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Paradox FocusCode.lnk'
    Write-Step "Creating Start Menu shortcut $lnk (you asked for -StartMenuShortcut)"
    $shell = New-Object -ComObject WScript.Shell
    $sc = $shell.CreateShortcut($lnk)
    $sc.TargetPath = Join-Path $target 'paradox-focuscode.exe'
    $sc.WorkingDirectory = $env:USERPROFILE
    $sc.Save()
}
Write-Step 'Installed. Next: paradox-focuscode doctor'
exit 0
