# Shared build/test environment bootstrap for build.ps1 and test-rust.ps1.
# Dot-source this file, then call Initialize-RustBuildEnv with -PluginRoot.
# Keeping this in one place makes the two scripts behave identically.

function Initialize-RustBuildEnv {
    param(
        [Parameter(Mandatory = $true)][string]$PluginRoot,
        [string]$RustupHome = $env:DSH_RUST_HOME,
        [string]$DlltoolShimDir = $env:DSH_DLLTOOL_SHIM_DIR
    )
    $ErrorActionPreference = 'Stop'
    $workspaceRoot = Split-Path -Parent $PluginRoot
    $tmpDir = Join-Path $workspaceRoot 'tmp'
    $targetDir = Join-Path $PluginRoot 'core\target'
    New-Item -ItemType Directory -Force -Path $tmpDir, $targetDir | Out-Null

    # Keep Cargo's temp files and build output inside the workspace.
    $env:TEMP = $tmpDir
    $env:TMP = $tmpDir
    $env:NO_PROXY = '*'
    $env:no_proxy = '*'
    $env:CARGO_TARGET_DIR = $targetDir
    # Reuse a workspace-local crate cache when present so nothing is downloaded
    # to the user profile; otherwise leave CARGO_HOME to Cargo's default.
    if (-not $env:CARGO_HOME -and (Test-Path -LiteralPath (Join-Path $workspaceRoot '.cargo'))) {
        $env:CARGO_HOME = Join-Path $workspaceRoot '.cargo'
    }
    if ($RustupHome) { $env:RUSTUP_HOME = $RustupHome }

    $cargoExe = ''
    $toolchain = ''
    if ($RustupHome) {
        $direct = Join-Path $RustupHome 'toolchains\stable-x86_64-pc-windows-gnu'
        if (Test-Path -LiteralPath (Join-Path $direct 'bin\cargo.exe')) {
            $toolchain = $direct
            $cargoExe = Join-Path $direct 'bin\cargo.exe'
        } elseif (Test-Path -LiteralPath (Join-Path $RustupHome 'bin\cargo.exe')) {
            $cargoExe = Join-Path $RustupHome 'bin\cargo.exe'
        }
    }
    if (-not $cargoExe) {
        $cmd = Get-Command cargo.exe -ErrorAction SilentlyContinue
        if ($cmd) { $cargoExe = $cmd.Source }
    }
    if (-not $cargoExe) {
        throw 'cargo.exe not found. Install Rust with the x86_64-pc-windows-gnu toolchain, or pass -RustupHome <rustup home> (or set DSH_RUST_HOME).'
    }

    # rustc must be callable by name: some dependencies run build scripts that
    # invoke rustc directly.
    $pathParts = @()
    if ($toolchain) { $pathParts += (Join-Path $toolchain 'bin') }
    if ($RustupHome) {
        $toolchainsDir = Join-Path $RustupHome 'toolchains'
        if (Test-Path -LiteralPath $toolchainsDir) {
            foreach ($dir in Get-ChildItem -LiteralPath $toolchainsDir -Directory) {
                $binDir = Join-Path $dir.FullName 'bin'
                if (Test-Path -LiteralPath (Join-Path $binDir 'rustc.exe')) { $pathParts += $binDir }
            }
        }
        $rustupBin = Join-Path $RustupHome 'bin'
        if (Test-Path -LiteralPath $rustupBin) { $pathParts += $rustupBin }
    }
    if (-not $toolchain) { $pathParts += (Split-Path -Parent $cargoExe) }
    $prefix = ($pathParts | Select-Object -Unique) -join ';'
    if ($prefix) { $env:PATH = "$prefix;$env:PATH" }

    # Release binaries must not carry this machine's layout: panic messages keep
    # the paths a crate was compiled from, so both the checkout and the cargo
    # home are remapped to neutral ones whatever the path looks like.
    $flags = @("--remap-path-prefix=$workspaceRoot=C:\dsh-remote-control")
    if ($RustupHome) { $flags += "--remap-path-prefix=$RustupHome=C:\rust" }
    if ($env:CARGO_HOME) { $flags += "--remap-path-prefix=$env:CARGO_HOME=C:\rust" }

    # MinGW's dlltool cannot handle non-ASCII paths (common with localized
    # Windows user folders). When the checkout lives under such a path:
    #   - link with rust-lld instead of mingw-gcc
    #   - route dlltool through a small Node shim that runs the real tool with
    #     a Unicode working directory and ASCII basenames
    $nonAsciiPath = $workspaceRoot -match '[^\x00-\x7F]'
    $buildMode = 'native'
    if ($nonAsciiPath) {
        if (-not $DlltoolShimDir) {
            throw 'The repository path contains non-ASCII characters and MinGW dlltool cannot handle it. Move the checkout to an ASCII-only path, or pass -DlltoolShimDir <ASCII directory> (or set DSH_DLLTOOL_SHIM_DIR).'
        }
        if (-not $toolchain) {
            throw 'Building under a non-ASCII path requires the GNU toolchain found through -RustupHome (stable-x86_64-pc-windows-gnu).'
        }
        $linker = Join-Path $toolchain 'lib\rustlib\x86_64-pc-windows-gnu\bin\rust-lld.exe'
        if (-not (Test-Path -LiteralPath $linker)) { throw "rust-lld not found at $linker" }
        $realDlltool = (Get-Command dlltool.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
        if (-not $realDlltool) {
            throw 'MinGW dlltool.exe not found on PATH. Install MinGW-w64 (for example WinLibs) and add its bin directory to PATH.'
        }
        New-Item -ItemType Directory -Force -Path $DlltoolShimDir | Out-Null
        $shimJs = Join-Path $DlltoolShimDir 'dlltool-shim.mjs'
        Copy-Item -LiteralPath (Join-Path $PluginRoot 'scripts\dlltool-shim.mjs') -Destination $shimJs -Force
        $shimCmd = Join-Path $DlltoolShimDir 'dlltool.cmd'
        Set-Content -LiteralPath $shimCmd -Value "@echo off`r`nnode `"$shimJs`" %*" -Encoding ASCII
        $env:DSH_REAL_DLLTOOL = $realDlltool

        $flags = @('-C', "linker=$linker", '-C', "dlltool=$shimCmd") + $flags
        if ($DlltoolShimDir -ne $RustupHome) {
            $flags += "--remap-path-prefix=$DlltoolShimDir=C:\rust"
        }
        $buildMode = 'rust-lld-shim'
    }
    $env:CARGO_ENCODED_RUSTFLAGS = $flags -join [char]0x1F
    Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue

    return [pscustomobject]@{
        CargoExe = $cargoExe
        Toolchain = $toolchain
        BuildMode = $buildMode
        NonAsciiPath = $nonAsciiPath
    }
}
