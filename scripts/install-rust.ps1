#requires -Version 7.0
<#
  Installs the Rust GNU toolchain that scripts/build.ps1 expects.

  You do not need this for normal use: bin/dsh-remote-core.exe is prebuilt.
  To rebuild from source you also need MinGW-w64 (gcc.exe and dlltool.exe) on
  PATH; install it with your package manager (for example WinLibs, MSYS2, or
  winget) and open a new terminal.

  RUSTUP_HOME defaults to the standard %USERPROFILE%\.rustup. Use
  -RustupHome / -CargoHome (or DSH_RUST_HOME / CARGO_HOME) to keep the
  toolchain elsewhere.
#>
param(
    [string]$RustupHome = $env:DSH_RUST_HOME,
    [string]$CargoHome = $env:CARGO_HOME
)
$ErrorActionPreference = 'Stop'
if (-not $RustupHome) { $RustupHome = Join-Path $env:USERPROFILE '.rustup' }
$env:RUSTUP_HOME = $RustupHome
if ($CargoHome) { $env:CARGO_HOME = $CargoHome }

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dsh-remote-rustup-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$installer = Join-Path $tmp 'rustup-init.exe'
try {
    Invoke-WebRequest -Uri 'https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-gnu/rustup-init.exe' -OutFile $installer -UseBasicParsing
    & $installer -y --default-host x86_64-pc-windows-gnu --profile minimal --no-modify-path
    if ($LASTEXITCODE -ne 0) { throw "rustup-init failed ($LASTEXITCODE)" }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "Rust installed under $RustupHome"
Write-Host 'Next: make sure MinGW-w64 (gcc.exe, dlltool.exe) is on PATH, then run scripts/build.ps1.'
Write-Host 'If cargo is not on PATH, set DSH_RUST_HOME to the rustup home when running the build script.'
