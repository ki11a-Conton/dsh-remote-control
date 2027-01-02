#!/usr/bin/env bash
# Keep a reverse SSH tunnel alive for dsh-remote-control on Linux/macOS.
#
#   127.0.0.1:<RemotePort> on the server -> 127.0.0.1:<remote-control port> here
#
# The server side is any HTTPS reverse proxy (nginx/Caddy/...) that forwards
# to 127.0.0.1:<RemotePort>. Requirements: an ssh alias with key login, for
# example:
#
#   Host my-vps
#       HostName <server>
#       User <user>
#       IdentityFile ~/.ssh/id_ed25519
#
# The plugin starts this script with  -ParentPid <Rust core pid>  and kills
# the whole process tree when the plugin/DSH shuts down. The script also
# watches ParentPid itself and reconnects SSH after failures.
#
# Configure in remote-control/config.json:
#   "tunnelScript": "/absolute/path/to/start-tunnel.sh",
#   "tunnelPwsh": "",
#   "publicBaseUrls": ["https://remote.example.com"]

SSH_TARGET="${DSH_TUNNEL_SSH_TARGET:-my-vps}"   # SSH alias or user@host
REMOTE_PORT="${DSH_TUNNEL_REMOTE_PORT:-18766}" # 127.0.0.1:<this> on the server
LOCAL_HOST="${DSH_TUNNEL_LOCAL_HOST:-127.0.0.1}"
RECONNECT_DELAY="${DSH_TUNNEL_RECONNECT_DELAY:-5}"
SSH_BIN="${DSH_TUNNEL_SSH_BIN:-ssh}"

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
LOG_FILE="$LOG_DIR/tunnel-linux.log"

log() { printf '%s %s\n' "$(date -Iseconds)" "$*" >> "$LOG_FILE" 2>/dev/null || true; }

parent_alive() {
  [ "$PARENT_PID" -le 0 ] && return 0
  kill -0 "$PARENT_PID" 2>/dev/null
}

get_port() {
  # The core injects the bound port; it stays authoritative when a configured
  # port falls back to another one. Older cores do not set it.
  if [ -n "${DSH_REMOTE_EFFECTIVE_PORT:-}" ] && [ "$DSH_REMOTE_EFFECTIVE_PORT" -gt 0 ] 2>/dev/null; then
    printf '%s\n' "$DSH_REMOTE_EFFECTIVE_PORT"
    return
  fi
  local dsh_home="${DSH_HOME:-$HOME/.dsh}"
  local cfg="${DSH_REMOTE_CONFIG_PATH:-$dsh_home/remote-control/config.json}"
  if [ -z "${DSH_REMOTE_CONFIG_PATH:-}" ] && [ ! -f "$cfg" ]; then
    cfg="$dsh_home/remote-control-config.json" # a home that has not migrated yet
  fi
  if [ -f "$cfg" ] && command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const c=j.config||j;const p=Number(c.port);if(p>0)console.log(p);}catch{}' "$cfg" 2>/dev/null
  fi
}

log "starting Linux SSH tunnel supervisor (parent pid $PARENT_PID, target $SSH_TARGET)"
while parent_alive; do
  PORT="$(get_port)"
  [ -n "$PORT" ] || PORT=18765
  STAMP="$(date +%Y%m%d-%H%M%S)"
  OUT_FILE="$LOG_DIR/ssh-$STAMP.out.log"
  ERR_FILE="$LOG_DIR/ssh-$STAMP.err.log"
  log "connecting: $SSH_TARGET 127.0.0.1:$REMOTE_PORT -> $LOCAL_HOST:$PORT"
  "$SSH_BIN" -N -T \
    -o BatchMode=yes -o ConnectTimeout=15 \
    -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o ExitOnForwardFailure=yes \
    -R "127.0.0.1:$REMOTE_PORT:$LOCAL_HOST:$PORT" \
    "$SSH_TARGET" >"$OUT_FILE" 2>"$ERR_FILE" &
  SSH_PID=$!
  while kill -0 "$SSH_PID" 2>/dev/null; do
    sleep 5
    if ! parent_alive; then
      log "parent process $PARENT_PID exited; stopping SSH tunnel"
      kill "$SSH_PID" 2>/dev/null || true
      wait "$SSH_PID" 2>/dev/null || true
      exit 0
    fi
    NEW_PORT="$(get_port)"
    [ -n "$NEW_PORT" ] || NEW_PORT=18765
    if [ "$NEW_PORT" != "$PORT" ]; then
      log "remote-control port changed $PORT -> $NEW_PORT; reconnecting"
      kill "$SSH_PID" 2>/dev/null || true
      wait "$SSH_PID" 2>/dev/null || true
      break
    fi
  done
  log "ssh exited; retrying in ${RECONNECT_DELAY}s"
  sleep "$RECONNECT_DELAY"
done
