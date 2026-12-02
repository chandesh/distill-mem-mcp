#!/usr/bin/env bash
# Start, stop, and inspect the optional local LLM used by the distill-mem observer.
# Usage: scripts/local-llm.sh start|stop|status|logs
set -u

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
STATE_DIR="${DISTILL_MEM_LLM_STATE_DIR:-$ROOT/local-llm}"
PID_FILE="$STATE_DIR/llm.pid"
LOG_FILE="$STATE_DIR/llm.log"
MODEL="${DISTILL_MEM_LLM_MODEL_PATH:-}"
HOST="${DISTILL_MEM_LLM_HOST:-0.0.0.0}"
PORT="${DISTILL_MEM_LLM_PORT:-3838}"
READY_TIMEOUT="${DISTILL_MEM_LLM_READY_TIMEOUT:-120}"
# 0.0.0.0 is a bind address, not a reachable one; health-check via loopback.
if [ "$HOST" = "0.0.0.0" ] || [ "$HOST" = "::" ]; then
  PROBE_HOST="localhost"
else
  PROBE_HOST="$HOST"
fi
BASE_URL="http://$PROBE_HOST:$PORT/v1"

die() {
  echo "error: $*" >&2
  exit 1
}

http_code() {
  # $1 = host:port, $2 = path
  curl -s -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 2 \
    "http://$1$2" 2>/dev/null || true
}

healthy_at() {
  [ "$(http_code "$1" /health)" = "200" ] && return 0
  [ "$(http_code "$1" /v1/models)" = "200" ] && return 0
  return 1
}

healthy_any() {
  healthy_at "$PROBE_HOST:$PORT" && return 0
  if [ "$PROBE_HOST" = "localhost" ]; then
    healthy_at "127.0.0.1:$PORT" && return 0
    healthy_at "[::1]:$PORT" && return 0
  fi
  return 1
}

port_busy() {
  local hp code
  for hp in "$PROBE_HOST:$PORT" "127.0.0.1:$PORT" "[::1]:$PORT"; do
    code="$(http_code "$hp" /health)"
    if [ -n "$code" ] && [ "$code" != "000" ]; then
      return 0
    fi
  done
  return 1
}

is_enabled() {
  local flag="${DISTILL_MEM_LLM_ENABLED:-}"
  if [ -z "$flag" ]; then
    [ -n "$MODEL" ]
    return
  fi
  case "$flag" in
    true | 1 | yes | on) return 0 ;;
    false | 0 | no | off) return 1 ;;
    *) die "DISTILL_MEM_LLM_ENABLED must be true or false (got '$flag')" ;;
  esac
}

validate() {
  command -v curl >/dev/null 2>&1 || die "curl is required"
  case "$PORT" in
    '' | *[!0-9]*) die "DISTILL_MEM_LLM_PORT must be a number (got '$PORT')" ;;
  esac
  [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "DISTILL_MEM_LLM_PORT must be 1-65535"
  [ -n "$MODEL" ] || die "DISTILL_MEM_LLM_MODEL_PATH is required when the local LLM is enabled"
  [ -f "$MODEL" ] || die "model not found: $MODEL"
  [ -r "$MODEL" ] || die "model is not readable: $MODEL"
  case "$READY_TIMEOUT" in
    '' | *[!0-9]*) die "DISTILL_MEM_LLM_READY_TIMEOUT must be a number of seconds" ;;
  esac
}

owned_pid() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  case "$pid" in
    '' | *[!0-9]*) rm -f "$PID_FILE"; return 1 ;;
  esac
  if ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$PID_FILE"
    return 1
  fi
  printf '%s\n' "$pid"
}

cmd_start() {
  if ! is_enabled; then
    echo "local LLM disabled (set DISTILL_MEM_LLM_MODEL_PATH to enable)"
    exit 0
  fi
  validate

  if healthy_any; then
    echo "local LLM already healthy at $BASE_URL (reused, not owned)"
    exit 0
  fi

  if port_busy; then
    die "port $PORT is in use by an unhealthy or unknown service; not starting another server"
  fi

  mkdir -p "$STATE_DIR"
  # Keep the previous run's log for after-the-fact debugging instead of truncating it.
  if [ -f "$LOG_FILE" ]; then mv -f "$LOG_FILE" "$LOG_FILE.1"; fi
  nohup "$ROOT/local-llm/run_llm_locally.sh" >>"$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" >"$PID_FILE"

  local waited=0
  while [ "$waited" -lt "$READY_TIMEOUT" ]; do
    if healthy_any; then
      echo "local LLM ready at $BASE_URL (pid $pid)"
      exit 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "local LLM exited during startup; last log lines:" >&2
      tail -n 20 "$LOG_FILE" >&2 || true
      rm -f "$PID_FILE"
      exit 1
    fi
    sleep 1
    waited=$((waited + 1))
  done

  echo "local LLM did not become healthy within ${READY_TIMEOUT}s; last log lines:" >&2
  tail -n 20 "$LOG_FILE" >&2 || true
  kill -TERM "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  exit 1
}

cmd_stop() {
  local pid cmd
  pid="$(owned_pid)" || {
    echo "local LLM not running (no owned process)"
    exit 0
  }
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  if ! printf '%s' "$cmd" | grep -Fq -- "$ROOT/local-llm/run_llm_locally.sh" &&
    ! printf '%s' "$cmd" | grep -q 'llama-server'; then
    echo "pid $pid does not look like the local LLM; not killing it" >&2
    rm -f "$PID_FILE"
    exit 1
  fi

  kill -TERM "$pid" 2>/dev/null || true
  local waited=0
  while [ "$waited" -lt 20 ] && kill -0 "$pid" 2>/dev/null; do
    sleep 0.5
    waited=$((waited + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
  echo "local LLM stopped (pid $pid)"
}

cmd_status() {
  local pid
  if healthy_any; then
    echo "local LLM: ready at $BASE_URL"
  else
    echo "local LLM: down at $BASE_URL"
  fi
  if pid="$(owned_pid)"; then
    echo "owned pid: $pid"
  else
    echo "owned pid: none (an externally started server is left untouched)"
  fi
}

cmd_logs() {
  if [ -f "$LOG_FILE" ]; then
    tail -n 40 "$LOG_FILE"
  else
    echo "no log yet at $LOG_FILE"
  fi
}

case "${1:-}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  *)
    echo "usage: $0 start|stop|status|logs" >&2
    exit 2
    ;;
esac
