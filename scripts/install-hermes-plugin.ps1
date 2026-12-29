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
#   4. Raises Hermes's 30 second hook limit, so an approval can be waited for.
#   5. Writes the hooks block from hermes_config_snippet.yaml to
#      $env:USERPROFILE\.hermes\config.yaml, or brings an older block up to date.
#   6. Prints the env-var checklist the user must complete.

[CmdletBinding()]
param(
    [switch]$Force,
    [ValidateSet('symlink','copy')]
    [string]$Mode = 'symlink'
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

# Runs a program and returns its exit code and last line of output. Windows
# PowerShell 5 turns anything a program writes to stderr into a terminating
# error when $ErrorActionPreference is 'Stop', so it is relaxed in here only.
function Invoke-Native {
    param([scriptblock]$Command)
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $output = & $Command 2>$null
    return [pscustomobject]@{ Code = $LASTEXITCODE; Text = "$($output | Select-Object -Last 1)".Trim() }
}

# The hooks run as `python <script>`. Windows can have a `python` that only
# opens the Microsoft Store, so the command has to prove that it runs.
function Find-Python {
    foreach ($candidate in @('python', 'py', 'python3')) {
        if (-not (Get-Command $candidate -ErrorAction SilentlyContinue)) { continue }
        $check = Invoke-Native { & $candidate -c 'import sys; sys.exit(sys.version_info < (3, 9))' }
        if ($check.Code -eq 0) { return $candidate }
    }
    throw 'Python 3.9 or newer is required to run the DashClaw hooks. Install it and run this script again.'
}

$python = Find-Python
$repoRoot = Resolve-RepoRoot
$hermesHome = Get-HermesHome
$pluginSource = Join-Path $repoRoot 'plugins\dashclaw\.hermes-plugin'
$skillsSource = Join-Path $repoRoot 'plugins\dashclaw\skills'
$snippetPath = Join-Path $pluginSource 'hermes_config_snippet.yaml'

if (-not (Test-Path $pluginSource)) {
    throw "Plugin source not found at $pluginSource. Are you running this from inside the DashClaw checkout?"
}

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

Write-Host "`nStep 2: place skills (auto-discovery path)"
Place-Item -Source $skillsSource `
           -Destination (Join-Path $hermesHome 'skills\dashclaw') `
           -ItemMode $Mode | Out-Null

Write-Host "`nStep 3: write hooks to config.yaml"
$configPath = Join-Path $hermesHome 'config.yaml'

# Done before the block is added, so that the `plugins:` key Hermes writes does
# not end up inside it.
$hookLimit = 330
$limitSet = $false
if (Get-Command hermes -ErrorAction SilentlyContinue) {
    $answer = Invoke-Native { hermes config get plugins.hook_callback_timeout }
    $current = 0.0
    $isNumber = $false
    if ($answer.Code -eq 0 -and $answer.Text) {
        $isNumber = [double]::TryParse($answer.Text, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$current)
    }
    if ($isNumber -and ([int][math]::Floor($current) -eq 0 -or $current -ge $hookLimit)) {
        $limitSet = $true
        Write-Host "  = plugins.hook_callback_timeout is $current"
    } elseif ((Invoke-Native { hermes config set plugins.hook_callback_timeout $hookLimit }).Code -eq 0) {
        $limitSet = $true
        Write-Host "  + set plugins.hook_callback_timeout to $hookLimit so an approval can be waited for"
    }
}
if (-not $limitSet) {
    Write-Host "  ! Could not raise Hermes's 30 second hook limit. Approvals that take longer are refused." -ForegroundColor Yellow
    Write-Host "    Run: hermes config set plugins.hook_callback_timeout $hookLimit"
}

# The same script as on macOS and Linux. An older block keeps its old matcher,
# and with it the tools that were never checked, so it has to be replaced.
& $python (Join-Path $PSScriptRoot 'hermes_config_block.py') $configPath $snippetPath $repoRoot $python
if ($LASTEXITCODE -ne 0) {
    throw "The hooks block was not written. Hermes is not governed until this is fixed."
}

Write-Host "`nStep 4: env-var checklist" -ForegroundColor Cyan
$missing = @()
if (-not $env:DASHCLAW_BASE_URL) { $missing += 'DASHCLAW_BASE_URL' }
if (-not $env:DASHCLAW_API_KEY)  { $missing += 'DASHCLAW_API_KEY' }
if ($missing.Count -gt 0) {
    Write-Host "  ! Missing: $($missing -join ', ')" -ForegroundColor Yellow
    Write-Host "    Set them in your shell or in $(Join-Path $hermesHome '.env')."
} else {
    Write-Host "  = DASHCLAW_BASE_URL and DASHCLAW_API_KEY are set"
}

Write-Host "`nNext steps:" -ForegroundColor Cyan
Write-Host "  hermes plugins enable dashclaw"
Write-Host "  hermes                    # asks you to accept each hook, once"
Write-Host "  hermes dashclaw doctor    # checks that the hooks are accepted and cover every tool"
Write-Host "`nUntil you accept them, Hermes skips the hooks and runs every tool call unchecked." -ForegroundColor Yellow
Write-Host "A gateway, a cron job or any other session without a terminal never asks. Accept"
Write-Host "the hooks in a terminal session first."
