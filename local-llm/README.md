# Local LLM for the observer (optional)

The distill-mem observer can turn captured tool events into memory facts with a
local model instead of the OpenCode session model. This directory holds the
launcher; the model and the `llama.cpp` build stay out of git.

## Prerequisites

- A `llama.cpp` build with support for your model architecture (Gemma 4 needs a
  build from April 2026 or newer; older builds fail with
  `unknown model architecture: 'gemma4'`).
- A GGUF model file on disk.
- `curl` on the host.

## Build llama.cpp

`make init` builds it automatically when `DISTILL_MEM_LLM_MODEL_PATH` is set.
Run `make llm-build` to build on demand. If you already have a `llama-server`
binary, set `DISTILL_MEM_LLM_BIN` and the build is skipped.

To build manually:

```bash
git clone https://github.com/ggml-org/llama.cpp local-llm/llama.cpp
cmake -S local-llm/llama.cpp -B local-llm/llama.cpp/build \
  -DCMAKE_BUILD_TYPE=Release -DGGML_METAL=ON -DLLAMA_OPENSSL=OFF
cmake --build local-llm/llama.cpp/build --config Release -j
```

Drop `-DGGML_METAL=ON` on non-macOS hosts. The launcher finds
`local-llm/llama.cpp/build/bin/llama-server` automatically, or use
`DISTILL_MEM_LLM_BIN` / a `llama-server` on `PATH`.

## Configure

Add to the repo `.env` (see `.env.example`):

```bash
DISTILL_MEM_LLM_MODEL_PATH=/absolute/path/to/model.gguf
# DISTILL_MEM_LLM_HOST=0.0.0.0
# DISTILL_MEM_LLM_PORT=3838
# DISTILL_MEM_LLM_ENABLED=true
# DISTILL_MEM_LLM_BIN=/path/to/llama-server
```

The launcher binds `0.0.0.0:${DISTILL_MEM_LLM_PORT}` so the distill-mem container
can reach it through `host.docker.internal`. The server-side client URL is
`DISTILL_MEM_LLM_URL` (default `http://host.docker.internal:3838/v1`).

## Run

```bash
make llm-start    # start (reuses a healthy server)
make llm-status   # health and ownership
make llm-logs     # last 40 log lines
make llm-stop     # stop only a server this repo started
```

`make start`, `make up`, `make restart`, and `make dev` also start it
best-effort. If it fails, the stack still starts and prints a warning; the
session summary falls back to the OpenCode model, and consolidation retries
after its five-minute backoff.

The server, not the OpenCode plugin, calls the endpoint. Set it in `.env` (the
container reads it from there):

```bash
DISTILL_MEM_LLM_URL=http://host.docker.internal:3838/v1
DISTILL_MEM_LLM_MODEL=gemma-4-12b-it-qat   # optional; else the first model from /v1/models
```

No shell export or `opencode service restart` is needed; the plugin only talks
to distill-mem.

## Behaviour

- If something is already healthy on the port, it is reused and never killed.
- If the port is held by an unhealthy or unknown process, startup fails with a
  clear message instead of spawning a second server.
- `make down` stops the LLM only when this repo started it; `KEEP_LLM=1 make down`
  leaves it running.
- The server binds the configured host only (`0.0.0.0` by default, so the
  container can reach it) and has no auth. Do not expose it on the network.

## Troubleshooting

- **Model path invalid** — `make llm-start` prints `model not found` or
  `model is not readable`; fix `DISTILL_MEM_LLM_MODEL_PATH`.
- **Port in use** — something else holds the port. `make llm-status`; stop the
  other process or change `DISTILL_MEM_LLM_PORT`.
- **`localhost` mismatch** — `localhost` can resolve to `::1` first. The health
  check tries `localhost`, `127.0.0.1`, and `::1`, but if the server binds one
  family only, set `DISTILL_MEM_LLM_HOST=127.0.0.1`.
- **Unknown model architecture** — rebuild `llama.cpp` (see above).
- **Docker** — the MCP container cannot start a host model server. Use the Make
  targets on the host; the container is only the memory server.
