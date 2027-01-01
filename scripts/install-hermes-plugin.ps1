# Install the DashClaw plugin into a local Hermes Agent installation.
#
# Usage:
#   .\scripts\install-hermes-plugin.ps1
#   .\scripts\install-hermes-plugin.ps1 -Force          # overwrite an existing install
#   .\scripts\install-hermes-plugin.ps1 -Mode copy      # copy instead of symlink
#
# What it does:
#   1. Resolves the DashClaw checkout root (this repo).
#   2. Symlinks (or copies) plugins/dashclaw/.hermes-plugin into
#      $env:USERPROFILE\.hermes\plugins\dashclaw .
#   3. Symlinks (or copies) plugins/dashclaw/skills into
#      $env:USERPROFILE\.hermes\skills (with dashclaw/ prefix preserved).
#   4. Runs scripts/hermes_install_config.py, which writes the DashClaw URL and
#      key to $env:USERPROFILE\.hermes\.env, the hooks block to config.yaml and
#      the hook consent entries. Needs Python 3.9+ and a URL and key
#      (-Endpoint/-Key or DASHCLAW_BASE_URL/DASHCLAW_API_KEY).

[CmdletBinding()]
param(
    [switch]$Force,
    [ValidateSet('symlink','copy')]
    [string]$Mode = 'symlink',
    [string]$Endpoint = '',
    [string]$Key = ''
)

$ErrorActionPreference = 'Stop'

function Resolve-RepoRoot {
    # Script lives at <repo>/scripts/, so the repo root is one level up.
    return (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
}

function Get-HermesHome {
    if ($env:HERMES_HOME) { return $env:HERMES_HOME }
    return (Join-Path $env:USERPROFILE '.hermes')
}

function Ensure-Directory {
    param([string]$Path)
    if (-not (Test-Path $Path)) {
        New-Item -ItemType Directory -Path $Path -Force | Out-Null
    }
}

function Place-Item {
    param(
        [string]$Source,
        [string]$Destination,
        [string]$ItemMode
    )

    if (Test-Path $Destination) {
        if ($Force) {
            Remove-Item -Recurse -Force $Destination
        } else {
            Write-Host "  ! $Destination already exists. Re-run with -Force to replace." -ForegroundColor Yellow
            return $false
        }
    }

    if ($ItemMode -eq 'symlink') {
        try {
            New-Item -ItemType SymbolicLink -Path $Destination -Target $Source -Force | Out-Null
            Write-Host "  + symlink $Destination -> $Source"
            return $true
        } catch {
            Write-Host "  ! symlink failed ($($_.Exception.Message)); falling back to copy" -ForegroundColor Yellow
        }
    }

    Copy-Item -Recurse -Force $Source $Destination
    Write-Host "  + copied $Source -> $Destination"
    return $true
}

$repoRoot = Resolve-RepoRoot
$hermesHome = Get-HermesHome
$pluginSource = Join-Path $repoRoot 'plugins\dashclaw\.hermes-plugin'
$skillsSource = Join-Path $repoRoot 'plugins\dashclaw\skills'
$configScript = Join-Path $repoRoot 'scripts\hermes_install_config.py'

if (-not (Test-Path $pluginSource)) {
    throw "Plugin source not found at $pluginSource. Are you running this from inside the DashClaw checkout?"
}

$python = $null
foreach ($candidate in @('python3', 'python')) {
    if (Get-Command $candidate -ErrorAction SilentlyContinue) {
        # The Microsoft Store alias exists but runs nothing, so run a check.
        try {
            & $candidate -c "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)" 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { $python = $candidate; break }
        } catch { }
    }
}
if (-not $python) {
    Write-Host "Error: Python 3.9 or newer was not found (tried python3 and python). The DashClaw hooks are Python scripts, so nothing was installed. Install Python 3 and run this again." -ForegroundColor Red
    exit 1
}

# PowerShell 5 drops empty native arguments, so only pass flags that have a value.
$configArgs = @('--repo', $repoRoot, '--hermes-home', $hermesHome, '--python', $python)
if ($Endpoint) { $configArgs += @('--endpoint', $Endpoint) }
# Through the environment, so the key does not show in the process list.
if ($Key) { $env:DASHCLAW_API_KEY = $Key }
# Fail before writing anything when the hooks could not govern.
& $python $configScript check @configArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "DashClaw -> Hermes Agent plugin install" -ForegroundColor Cyan
Write-Host "  repo root  : $repoRoot"
Write-Host "  hermes home: $hermesHome"
Write-Host "  mode       : $Mode"

Ensure-Directory (Join-Path $hermesHome 'plugins')
Ensure-Directory (Join-Path $hermesHome 'skills')

Write-Host "`nStep 1: place plugin"
Place-Item -Source $pluginSource `
           -Destination (Join-Path $hermesHome 'plugins\dashclaw') `
           -ItemMode $Mode | Out-Null
# A copy cannot find its way back to the hooks and skills in this checkout.
# Windows ends up here often: a symlink needs developer mode or an admin.
$pluginTarget = Get-Item -Force (Join-Path $hermesHome 'plugins\dashclaw')
if (-not ($pluginTarget.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    [IO.File]::WriteAllText((Join-Path $pluginTarget.FullName 'repo-root.txt'), "$repoRoot`n")
}

Write-Host "`nStep 2: place skills (auto-discovery path)"
Place-Item -Source $skillsSource `
           -Destination (Join-Path $hermesHome 'skills\dashclaw') `
           -ItemMode $Mode | Out-Null

Write-Host "`nStep 3: credentials, hooks and hook consent"
& $python $configScript configure @configArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if (-not (Get-Command hermes -ErrorAction SilentlyContinue)) {
    Write-Host "  ! hermes is not on PATH yet. It reads the files above once installed." -ForegroundColor Yellow
}

Write-Host "`nNext steps:" -ForegroundColor Cyan
Write-Host "  hermes plugins enable dashclaw"
Write-Host "  hermes hooks list    # every dashclaw hook should read as allowed"
Write-Host "  hermes               # starts a session; the dashclaw hooks are active"
