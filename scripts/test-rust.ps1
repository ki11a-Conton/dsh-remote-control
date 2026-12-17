param(
    [switch]$Debug,
    [string]$RustupHome = $env:DSH_RUST_HOME,
    [string]$DlltoolShimDir = $env:DSH_DLLTOOL_SHIM_DIR
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'rust-env.ps1')
$envInfo = Initialize-RustBuildEnv -PluginRoot $root -RustupHome $RustupHome -DlltoolShimDir $DlltoolShimDir

$cargoArgs = @('test', '--manifest-path', 'Cargo.toml')
if (-not $Debug) { $cargoArgs += '--release' }
Push-Location (Join-Path $root 'core')
try {
    & $envInfo.CargoExe @cargoArgs
    if ($LASTEXITCODE -ne 0) { throw "cargo test failed ($LASTEXITCODE)" }
} finally { Pop-Location }
