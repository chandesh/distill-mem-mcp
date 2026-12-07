#!/usr/bin/env bash
# Serve a local GGUF model with llama.cpp on an OpenAI-compatible endpoint.
# Configuration comes from the DISTILL_MEM_LLM_* variables (see .env.example).
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
MODEL="${DISTILL_MEM_LLM_MODEL_PATH:-}"
HOST="${DISTILL_MEM_LLM_HOST:-0.0.0.0}"
PORT="${DISTILL_MEM_LLM_PORT:-3838}"
CTX="${DISTILL_MEM_LLM_CTX:-8192}"
PARALLEL="${DISTILL_MEM_LLM_PARALLEL:-4}"
BIN="${DISTILL_MEM_LLM_BIN:-}"

if [ -z "$MODEL" ]; then
  echo "DISTILL_MEM_LLM_MODEL_PATH is required" >&2
  exit 1
fi

if [ -z "$BIN" ]; then
  if [ -x "$ROOT/local-llm/llama.cpp/build/bin/llama-server" ]; then
    BIN="$ROOT/local-llm/llama.cpp/build/bin/llama-server"
  else
    BIN="$(command -v llama-server || true)"
  fi
fi

if [ -z "$BIN" ] || [ ! -x "$BIN" ]; then
  echo "llama-server not found. Set DISTILL_MEM_LLM_BIN or build local-llm/llama.cpp." >&2
  exit 1
fi

exec "$BIN" \
  -m "$MODEL" \
  --host "$HOST" \
  --port "$PORT" \
  -ngl "${DISTILL_MEM_LLM_NGL:-99}" \
  -c "$((CTX * PARALLEL))" \
  -np "$PARALLEL" \
  --jinja
