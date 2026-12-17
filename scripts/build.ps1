param(
    [switch]$Debug,
    [string]$RustupHome = $env:DSH_RUST_HOME,
    [string]$DlltoolShimDir = $env:DSH_DLLTOOL_SHIM_DIR
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'rust-env.ps1')
$envInfo = Initialize-RustBuildEnv -PluginRoot $root -RustupHome $RustupHome -DlltoolShimDir $DlltoolShimDir

New-Item -ItemType Directory -Force -Path (Join-Path $root 'bin') | Out-Null
$cargoArgs = @('build', '--manifest-path', 'Cargo.toml')
if (-not $Debug) { $cargoArgs += '--release' }
Push-Location (Join-Path $root 'core')
try {
    & $envInfo.CargoExe @cargoArgs
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed ($LASTEXITCODE)" }
} finally { Pop-Location }

$bin = if ($Debug) {
    Join-Path $root 'core\target\debug\dsh-remote-core.exe'
} else {
    Join-Path $root 'core\target\release\dsh-remote-core.exe'
}
if (-not (Test-Path -LiteralPath $bin)) { throw "built binary not found: $bin" }
$destination = Join-Path $root 'bin\dsh-remote-core.exe'
Copy-Item -LiteralPath $bin -Destination $destination -Force
Write-Host "copied $destination (mode: $($envInfo.BuildMode))"
