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
- Optional LLM consolidation runs on the server through any OpenAI-compatible endpoint (`POST /drain`); clients never call the model directly.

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

The background observer runs on the server: the plugin only talks to distill-mem,
and the server calls whichever OpenAI-compatible endpoint `DISTILL_MEM_LLM_URL`
names. No LLM variable is needed in the shell that starts OpenCode. If you set
`DISTILL_API_KEY`, export it in that shell too — the plugin sends it as
`x-api-key`, and the server rejects every route except `/health` without it.

Point the server at the local model in `.env`:

```bash
DISTILL_MEM_LLM_URL=http://host.docker.internal:3838/v1   # default inside Docker
DISTILL_MEM_LLM_MODEL=gemma-4-e4b                          # optional; else first model served
```

Any remote OpenAI-compatible provider works too — set its URL, model, and
`DISTILL_MEM_LLM_API_KEY`. When the endpoint is unreachable, the server returns
503 and the plugin falls back to the OpenCode session model for five minutes.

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
# DISTILL_MEM_LLM_HOST=0.0.0.0
# DISTILL_MEM_LLM_PORT=3838
# DISTILL_MEM_LLM_ENABLED=true
# DISTILL_MEM_LLM_BIN=/path/to/llama-server
```

| Variable | Required | Default |
|---|---|---|
| `DISTILL_MEM_LLM_MODEL_PATH` | yes, when enabled | none |
| `DISTILL_MEM_LLM_HOST` | no | `0.0.0.0` (bind) |
| `DISTILL_MEM_LLM_PORT` | no | `3838` |
| `DISTILL_MEM_LLM_ENABLED` | no | `true` when the model path is set |
| `DISTILL_MEM_LLM_BIN` | no | local build or `llama-server` on `PATH` |
| `DISTILL_MEM_LLM_URL` | no | `http://host.docker.internal:3838/v1` (server-side) |
| `DISTILL_MEM_LLM_MODEL` | no | first model from `GET /models` |
| `DISTILL_MEM_LLM_API_KEY` | no | none (sent as `Authorization: Bearer`) |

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

`make logs` follows both streams with a prefix: `[mcp]` for distill-mem and
`[llm]` for the model server. The server logs the observer path at `info`
(`drain start`, `llm request model=… chars=…`, `llm response … ms=…`,
`drain done …`) and per-request detail at `debug` (`ingest …`, `llm chat …`).
Set `DISTILL_LOG_LEVEL=debug` in `.env` to see every request, then
`docker compose up -d` to apply it.

The MCP container cannot start a host model server, so with Docker use the Make
targets on the host. The container reaches it through `host.docker.internal`, so
the launcher binds `0.0.0.0` by default. Because that endpoint has no auth, keep
it on a trusted machine/network. No shell export is required — the server owns
the connection.

Troubleshooting (invalid model path, port in use, `localhost`/IPv6, old
`llama.cpp` builds) is in [`local-llm/README.md`](local-llm/README.md).

## Development

```bash
make dev        # hot reload
make test
make check
```