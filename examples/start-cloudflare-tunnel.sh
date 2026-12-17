#!/usr/bin/env bash
# Keep a Cloudflare Named Tunnel alive for dsh-remote-control on Linux/macOS.
#
#   cloudflared tunnel --no-autoupdate --config <config.yml> run
#
# Prerequisites (one-time):
#   cloudflared tunnel login
#   cloudflared tunnel create dsh-remote-control
#   cloudflared tunnel route dns dsh-remote-control dsh.example.com
# and a config.yml (usually ~/.cloudflared/config.yml):
#
#   tunnel: <tunnel-uuid>
#   credentials-file: /home/<you>/.cloudflared/<tunnel-uuid>.json
#   ingress:
#     - hostname: dsh.example.com
#       service: http://127.0.0.1:18765
#     - service: http_status:404
#
# Configure in remote-control-config.json:
#   "publicBaseUrls": ["https://dsh.example.com"],
#   "publicLabels": { "dsh.example.com": "Cloudflare Tunnel" },
#   "tunnels": [
#     { "name": "cloudflare", "script": "/absolute/path/to/start-cloudflare-tunnel.sh", "pwsh": "" }
#   ]

CLOUDFLARED_BIN="${DSH_CF_CLOUDFLARED:-cloudflared}"
CF_CONFIG="${DSH_CF_CONFIG:-$HOME/.cloudflared/config.yml}"
RECONNECT_DELAY="${DSH_CF_RECONNECT_DELAY:-5}"

PARENT_PID=0
while [ $# -gt 0 ]; do
  case "$1" in
    -ParentPid|--ParentPid) PARENT_PID="${2:-0}"; shift 2 ;;
    --ParentPid=*) PARENT_PID="${1#*=}"; shift ;;
    *) shift ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG_DIR="$SCRIPT_DIR/logs"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/cf-tunnel-linux.log"

log() { printf '%s %s\n' "$(date -Iseconds)" "$*" >> "$LOG_FILE" 2>/dev/null || true; }

parent_alive() {
  [ "$PARENT_PID" -le 0 ] && return 0
  kill -0 "$PARENT_PID" 2>/dev/null
}

command -v "$CLOUDFLARED_BIN" >/dev/null 2>&1 || { log "cloudflared not found: $CLOUDFLARED_BIN"; exit 1; }
[ -f "$CF_CONFIG" ] || { log "Cloudflare tunnel config not found: $CF_CONFIG"; exit 1; }

log "starting Linux Cloudflare tunnel supervisor (parent pid $PARENT_PID, config $CF_CONFIG)"
while parent_alive; do
  STAMP="$(date +%Y%m%d-%H%M%S)"
  OUT_FILE="$LOG_DIR/cf-run-$STAMP.out.log"
  ERR_FILE="$LOG_DIR/cf-run-$STAMP.err.log"
  log "starting: $CLOUDFLARED_BIN tunnel --no-autoupdate --config $CF_CONFIG run"
  "$CLOUDFLARED_BIN" tunnel --no-autoupdate --config "$CF_CONFIG" run >"$OUT_FILE" 2>"$ERR_FILE" &
  CF_PID=$!
  while kill -0 "$CF_PID" 2>/dev/null; do
    sleep 2
    if ! parent_alive; then
      log "parent process $PARENT_PID exited; stopping Cloudflare tunnel"
      kill "$CF_PID" 2>/dev/null || true
      wait "$CF_PID" 2>/dev/null || true
      exit 0
    fi
  done
  wait "$CF_PID" 2>/dev/null
  log "cloudflared exited; retrying in ${RECONNECT_DELAY}s"
  sleep "$RECONNECT_DELAY"
done
