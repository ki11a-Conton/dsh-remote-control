#requires -Version 7.6
<#
  Optional Cloudflare Tunnel supervisor for dsh-remote-control.

  Keeps a Cloudflare Named Tunnel alive so that a stable HTTPS hostname
  (for example https://dsh.example.com) reaches this computer's phone-remote
  port without opening any inbound port.

      phone -> Cloudflare edge (TLS) -> cloudflared (this PC) -> 127.0.0.1:<port>

  Setup (one-time):
    1. Domain DNS is hosted on Cloudflare (nameservers switched to the two
       assigned by Cloudflare; the chosen hostname must be a publicly
       registrable domain / PSL-listed suffix).
    2. cloudflared tunnel login
    3. cloudflared tunnel create dsh-remote-control
    4. cloudflared tunnel route dns dsh-remote-control dsh.example.com
    5. Write a config.yml:

         tunnel: <tunnel-uuid>
         credentials-file: <path-to-<uuid>.json>
         ingress:
           - hostname: dsh.example.com
             service: http://127.0.0.1:18765
           - service: http_status:404

       Use --config <path-to-config.yml> (or set -ConfigPath) because the
       default lookup path is the cloudflared home directory.

  The plugin starts this script as a child process with -ParentPid <Rust core
  pid> and kills the whole process tree when the plugin/DSH shuts down. This
  script also watches ParentPid itself and restarts cloudflared after failures.

  Settings below are placeholders/parameters; override with -ConfigPath,
  -Cloudflared, -ReconnectDelaySeconds. Paths may contain spaces/non-ASCII
  characters - the config argument is quoted when passed on.
#>
param(
    [int]$ParentPid = 0,
    [string]$ConfigPath = '',
    [string]$Cloudflared = '',
    [int]$ReconnectDelaySeconds = 5
)
$ErrorActionPreference = 'Stop'

if ($PSVersionTable.PSVersion.ToString() -ne '7.6.5') {
    throw "This script must run on PowerShell 7.6.5 (found $($PSVersionTable.PSVersion))."
}

# ----------------------------- settings ------------------------------------
if (-not $ConfigPath) {
    $ConfigPath = Join-Path $env:USERPROFILE '.cloudflared\config.yml'
}
if (-not $Cloudflared) {
    $candidates = @(
        (Get-Command cloudflared.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source),
        (Join-Path $env:ProgramFiles 'cloudflared\cloudflared.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe')
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
    if (-not $candidates) { throw 'cloudflared.exe not found (install it or pass -Cloudflared).' }
    $Cloudflared = $candidates | Select-Object -First 1
}
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'logs'))) {
    New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot 'logs') | Out-Null
}
# ---------------------------------------------------------------------------

if (-not (Test-Path -LiteralPath $Cloudflared)) {
    throw "cloudflared not found at $Cloudflared"
}
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "Cloudflare tunnel config not found at $ConfigPath"
}

$logDir = Join-Path $PSScriptRoot 'logs'
$logFile = Join-Path $logDir 'cf-tunnel.log'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-Log([string]$message) {
    try {
        Add-Content -LiteralPath $logFile -Value "$(Get-Date -Format o) $message" -Encoding utf8
    } catch { }
}

function Test-ParentAlive {
    if ($ParentPid -le 0) { return $true }
    try { return $null -ne (Get-Process -Id $ParentPid -ErrorAction Stop) } catch { return $false }
}

function Remove-OldLogs {
    try {
        Get-ChildItem -LiteralPath $logDir -Filter 'cf-run-*.log' -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending |
            Select-Object -Skip 16 |
            Remove-Item -Force -ErrorAction SilentlyContinue
    } catch { }
}

function Stop-ChildProcess([System.Diagnostics.Process]$child) {
    if (-not $child) { return }
    try {
        if (-not $child.HasExited) {
            & taskkill.exe /PID $child.Id /T /F 2>&1 | Out-Null
        }
    } catch { }
    try { $child.WaitForExit(5000) | Out-Null } catch { }
}

# Only one Cloudflare tunnel supervisor per Windows session.
$mutex = New-Object System.Threading.Mutex($false, 'Local\DshCfRelayTunnel')
if (-not $mutex.WaitOne(0)) {
    Write-Log 'another Cloudflare tunnel supervisor is already running; exiting'
    exit 0
}

try {
    Write-Log "starting Cloudflare tunnel supervisor (parent pid $ParentPid, config $ConfigPath)"
    $stopRequested = $false
    while (-not $stopRequested) {
        if (-not (Test-ParentAlive)) {
            Write-Log "parent process $ParentPid exited; stopping Cloudflare tunnel"
            break
        }
        Remove-OldLogs
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
        $outFile = Join-Path $logDir "cf-run-$stamp.out.log"
        $errFile = Join-Path $logDir "cf-run-$stamp.err.log"
        # Start-Process joins -ArgumentList with spaces without quoting, so the
        # config path must carry its own quotes (paths may contain spaces and
        # non-ASCII characters).
        $argLine = 'tunnel --no-autoupdate --config "' + $ConfigPath + '" run'
        Write-Log "starting: $Cloudflared $argLine"
        $child = $null
        try {
            $child = Start-Process -FilePath $Cloudflared -ArgumentList $argLine -WindowStyle Hidden -PassThru `
                -RedirectStandardError $errFile -RedirectStandardOutput $outFile
            while (-not $child.HasExited) {
                Start-Sleep -Seconds 2
                if (-not (Test-ParentAlive)) {
                    Write-Log "parent process $ParentPid exited; stopping Cloudflare tunnel"
                    Stop-ChildProcess $child
                    $stopRequested = $true
                    break
                }
            }
            if ($stopRequested) { break }
            if ($child.HasExited) {
                Write-Log "cloudflared exited with $($child.ExitCode); retrying in $ReconnectDelaySeconds s"
            }
        } catch {
            Write-Log "cloudflared supervisor error: $($_.Exception.Message)"
            Stop-ChildProcess $child
        }
        Start-Sleep -Seconds $ReconnectDelaySeconds
    }
} finally {
    try { $mutex.ReleaseMutex() } catch { }
    $mutex.Dispose()
}
