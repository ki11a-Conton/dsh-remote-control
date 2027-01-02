#requires -Version 7.0
<#
  Optional tunnel supervisor for dsh-remote-control.

  Keeps an SSH reverse tunnel alive so that a public HTTPS reverse proxy (nginx,
  Caddy, ...) on your own server can reach this computer's Remote Control port:

     127.0.0.1:<RemotePort> on the server  ->  127.0.0.1:<remote-control port> here

  Any server works: this script only needs an SSH target with key-based login.
  The defaults below (my-vps, port 18766, remote.example.com) are placeholders;
  your VPS provider, region, Linux distribution, domain and ports are up to you.

  The plugin starts this script as a child process with
      -ParentPid <Rust core pid>
  and kills the whole process tree when the plugin/DSH shuts down. When started
  by the plugin it reads DSH_REMOTE_EFFECTIVE_PORT and DSH_REMOTE_CONFIG_PATH
  first (falling back to polling remote-control/config.json, then the pre-layout
  remote-control-config.json), and reconnects SSH after failures.

  Before using it:
    1. Set up key-based SSH for $SshTarget (for example an alias in
       %USERPROFILE%\.ssh\config). Verify with:  ssh -N -T my-vps
    2. Edit the settings block below ($SshTarget, $RemotePort, ...).
    3. In remote-control/config.json (in %USERPROFILE%\.dsh or $env:DSH_HOME):
         "tunnelScript": "C:\\path\\to\\examples\\start-tunnel.ps1",
         "tunnelPwsh": "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
         "publicBaseUrls": ["https://remote.example.com"]
       Older config files that use "hkTunnelScript" / "hkTunnelPwsh" keep
       working; those names are compatibility aliases for the fields above.
    4. In the remote control panel click "Apply changes" after editing the
       config (or restart DSH), then check tunnel status.
#>
param(
    [int]$ParentPid = 0
)

# ----------------------------- settings ------------------------------------
$SshTarget = 'my-vps'               # SSH alias or user@host
$RemotePort = 18766                 # 127.0.0.1:<this port> on the server
$LocalHost = '127.0.0.1'            # remote-control listener on this computer
$SshOptions = @(
    '-N', '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ExitOnForwardFailure=yes'
)
$ReconnectDelaySeconds = 5
# ---------------------------------------------------------------------------

$ErrorActionPreference = 'Stop'

$ssh = (Get-Command ssh.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $ssh) { $ssh = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh.exe' }
if (-not (Test-Path -LiteralPath $ssh)) { throw "OpenSSH client not found (looked for ssh.exe)." }

$logDir = Join-Path $PSScriptRoot 'logs'
$logFile = Join-Path $logDir 'tunnel.log'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-Log([string]$message) {
    try {
        Add-Content -LiteralPath $logFile -Value "$(Get-Date -Format o) $message" -Encoding utf8
    } catch { }
}

function Get-RemoteControlPort {
    # The core injects the bound port; it stays authoritative when a configured
    # port falls back to another one. Older cores do not set it.
    if ($env:DSH_REMOTE_EFFECTIVE_PORT) {
        $effective = 0
        if ([int]::TryParse($env:DSH_REMOTE_EFFECTIVE_PORT, [ref]$effective) -and $effective -gt 0) {
            return $effective
        }
    }
    if ($env:DSH_REMOTE_CONFIG_PATH) {
        $configFile = $env:DSH_REMOTE_CONFIG_PATH
    } else {
        $dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
        $configFile = Join-Path $dshHome 'remote-control/config.json'
        if (-not (Test-Path -LiteralPath $configFile)) {
            # A home that has not migrated yet still keeps the pre-layout file.
            $configFile = Join-Path $dshHome 'remote-control-config.json'
        }
    }
    if (Test-Path -LiteralPath $configFile) {
        try {
            $json = Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json
            $configured = if ($json.config -and $json.config.port) { $json.config.port } elseif ($json.port) { $json.port } else { $null }
            if ($configured -and [int]$configured -gt 0) { return [int]$configured }
        } catch {
            Write-Log "could not read port from config: $($_.Exception.Message)"
        }
    }
    return 18765
}

function Test-ParentAlive {
    if ($ParentPid -le 0) { return $true }
    try { return $null -ne (Get-Process -Id $ParentPid -ErrorAction Stop) } catch { return $false }
}

# Only one supervisor per Windows session.
$mutex = New-Object System.Threading.Mutex($false, 'Local\DshRemoteControlTunnel')
if (-not $mutex.WaitOne(0)) {
    Write-Log 'another tunnel supervisor is already running; exiting'
    exit 0
}

try {
    $stopRequested = $false
    while (-not $stopRequested) {
        if (-not (Test-ParentAlive)) {
            Write-Log "parent process $ParentPid exited; stopping tunnel"
            break
        }
        $port = Get-RemoteControlPort
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
        $errFile = Join-Path $logDir "ssh-$stamp.err.log"
        $outFile = Join-Path $logDir "ssh-$stamp.out.log"
        $sshArgs = @(
            $SshOptions
            '-R', "127.0.0.1:${RemotePort}:${LocalHost}:$port",
            $SshTarget
        )
        Write-Log "connecting: $SshTarget 127.0.0.1:$RemotePort -> ${LocalHost}:$port (parent pid $ParentPid)"
        $child = $null
        try {
            $child = Start-Process -FilePath $ssh -ArgumentList $sshArgs -WindowStyle Hidden -PassThru `
                -RedirectStandardError $errFile -RedirectStandardOutput $outFile
            while (-not $child.HasExited) {
                Start-Sleep -Seconds 5
                if (-not (Test-ParentAlive)) {
                    Write-Log "parent process $ParentPid exited; stopping tunnel"
                    try { $child.Kill() } catch { }
                    try { $child.WaitForExit(3000) | Out-Null } catch { }
                    $stopRequested = $true
                    break
                }
                $current = Get-RemoteControlPort
                if ($current -ne $port) {
                    Write-Log "remote-control port changed $port -> $current; reconnecting tunnel"
                    try { $child.Kill() } catch { }
                    try { $child.WaitForExit(3000) | Out-Null } catch { }
                    break
                }
            }
            if ($stopRequested) { break }
            if ($child.HasExited) {
                Write-Log "ssh exited with $($child.ExitCode); retrying in ${ReconnectDelaySeconds}s"
            }
        } catch {
            Write-Log "ssh supervisor error: $($_.Exception.Message)"
            if ($child -and -not $child.HasExited) {
                try { $child.Kill() } catch { }
            }
        }
        Start-Sleep -Seconds $ReconnectDelaySeconds
    }
} finally {
    try { $mutex.ReleaseMutex() } catch { }
    $mutex.Dispose()
}
