# distill-mem-mcp

An MCP server that helps lower token cost for agent memory. Free, open source, runs entirely on your machine. Follows the `@modelcontextprotocol/server-memory` data model (entities, relations, observations) with compression, ranking, decay, and a strict token budget.

## Quickstart

```bash
make init
make up
make health
make mcp-add
make hooks-print
```

Then merge the printed hook snippet into your agentic tool settings (for example Claude Code or OpenCode).

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for diagrams and flow.

- Single Node process, HTTP on `localhost:8181` (container binds `0.0.0.0:8181`, published localhost-only).
- SQLite (WAL) persisted in the `distill_data` Docker volume. Do not open the live file from the host; use `make backup` and `make db-shell`.
- MCP endpoint at `/mcp`. REST: `/health`, `/ingest`, `/events/pending`, `/observe`, `/context`, `/stats`.

## Token-cost philosophy

- Hot path makes no LLM calls.
- `search` returns a compact index only; full details via `get`.
- `/context` hard-enforces a token budget (default 1200), truncating by rank.
- Optional LLM consolidation is stubbed (`make consolidate`).

## Tools

`remember`, `relate`, `search`, `get`, `supersede`, `forget`, `stats`.

## Backup / restore

Backups are consistent SQLite copies taken inside the container, so they work while the server runs.

```bash
make backup
make restore FILE=./backups/distill-<timestamp>.db
```

## Stdio mode

```bash
docker run -i --rm -v distill_data:/data distill-mem-mcp --transport stdio
```

## Troubleshooting

- Docker not running: start Docker Desktop.
- Port in use: set `DISTILL_PORT` in `.env`.
- DB locked: stop container (`make down`) before editing.
- Data persists in the `distill_data` Docker volume; `make nuke` deletes it (with confirmation).
- Never bind-mount the DB into the container. SQLite WAL over Docker Desktop's shared file layer corrupts under concurrent host access; the named volume is local to the Docker engine (macOS and Linux).

## Client setup examples

### Claude Code
```bash
claude mcp add --transport http distill-mem http://localhost:8181/mcp
```
Merge `make hooks-print` output into `.claude/settings.json`.

### OpenCode
Add to `opencode.json`:
```json
{
  "mcp": {
    "distill-mem": {
      "type": "remote",
      "url": "http://localhost:8181/mcp"
    }
  }
}
```

For automatic capture, install the session-capture plugin — it records a
`session-<date>-<id>` entity whenever an OpenCode session goes idle:

```bash
make install-plugin   # copies opencode-plugin/distill-capture.ts into ~/.config/opencode/plugins/
```

The background observer uses the session model by default. To keep it off the
coding model (and off a free quota), set a local model before starting OpenCode.
For an OpenAI-compatible endpoint:

```bash
export DISTILL_OBSERVER_URL=http://localhost:3838/v1
export DISTILL_OBSERVER_MODEL=gemma-4-e4b   # optional; else the first model served is used
```

For an Ollama model through OpenCode:

```bash
export DISTILL_OBSERVER_MODEL=ollama/qwen2.5-coder:7b
```

### VS Code
Add to `.vscode/mcp.json`:
```json
{
  "servers": {
    "distill-mem": {
      "type": "http",
      "url": "http://localhost:8181/mcp"
    }
  }
}
```

### Antigravity
Configure an MCP server entry with URL `http://localhost:8181/mcp` and transport `http`.

## Local LLM (optional)

The observer can use a local `llama.cpp` server instead of the OpenCode session
model. The launcher lives in [`local-llm/`](local-llm/README.md); model weights
and the `llama.cpp` build are not committed.

Add to `.env`:

```bash
DISTILL_MEM_LLM_MODEL_PATH=/absolute/path/to/model.gguf
# DISTILL_MEM_LLM_HOST=localhost
# DISTILL_MEM_LLM_PORT=3838
# DISTILL_MEM_LLM_ENABLED=true
# DISTILL_MEM_LLM_BIN=/path/to/llama-server
```

| Variable | Required | Default |
|---|---|---|
| `DISTILL_MEM_LLM_MODEL_PATH` | yes, when enabled | none |
| `DISTILL_MEM_LLM_HOST` | no | `localhost` |
| `DISTILL_MEM_LLM_PORT` | no | `3838` |
| `DISTILL_MEM_LLM_ENABLED` | no | `true` when the model path is set |
| `DISTILL_MEM_LLM_BIN` | no | local build or `llama-server` on `PATH` |

`make start`, `make up`, `make restart`, and `make dev` start it best-effort. If
it fails, the stack still starts, prints a warning with the next checks, and the
observer falls back to the OpenCode model. `make init` builds `llama.cpp` when
the model path is set; `make llm-build` builds it on demand, and setting
`DISTILL_MEM_LLM_BIN` to an existing binary skips the build.

```bash
make llm-start    # start or reuse
make llm-status   # health and ownership
make llm-logs     # last 40 lines
make llm-stop     # stop only a server this repo started
```

`make down` leaves an externally started server alone; `KEEP_LLM=1 make down`
leaves even an owned one running. Set `DISTILL_MEM_LLM_ENABLED=false` to opt out.

The MCP container cannot start a host model server, so with Docker use the Make
targets on the host. Point the plugin at the endpoint in the environment that
starts OpenCode:

```bash
export DISTILL_OBSERVER_URL=http://localhost:3838/v1
opencode service restart
```

Troubleshooting (invalid model path, port in use, `localhost`/IPv6, old
`llama.cpp` builds) is in [`local-llm/README.md`](local-llm/README.md).

## Development

```bash
make dev        # hot reload
make test
make check
```