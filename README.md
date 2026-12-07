# distill-mem-mcp

An MCP server that helps lower token cost for agent memory. Free, open source, runs entirely on your machine. Follows the `@modelcontextprotocol/server-memory` data model (entities, relations, observations) with compression, ranking, decay, and a strict token budget. Captured tool events are consolidated into short facts by an optional background observer.

## Quickstart

```bash
make init
make up
make health
make mcp-add
make hooks-print
```

Then merge the printed hook snippet into your agentic tool settings (for example Claude Code). For OpenCode, run `make install-plugin` and add the MCP entry below — the plugin is the capture path there.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for diagrams and flow.

- Single Node process, HTTP on `localhost:8181` (container binds `0.0.0.0:8181`; Docker publishes it on `127.0.0.1` only).
- SQLite (WAL) persisted in the `distill_data` Docker volume. Do not open the live file from the host; use `make backup` and `make db-shell`.
- MCP endpoint at `/mcp`. REST endpoints:

| Route | Purpose |
|---|---|
| `GET /health` | Liveness and DB path. Never behind `DISTILL_API_KEY`. |
| `POST /ingest` | Clean, dedupe, and store one tool or hook payload as an event. |
| `GET /events/pending` | List stored events that have not been consolidated. |
| `POST /observe` | Apply supplied model text to specific events. Used by tests and manual repair. |
| `POST /drain` | Run one bounded consolidation pass: pending events → model → facts. |
| `POST /llm/chat` | Proxy one prompt to the server-side OpenAI-compatible endpoint. |
| `GET /context` | Build the budgeted markdown index for a project. |
| `GET /stats` | Row counts, DB size (`dbSize`, e.g. `3.2 MB`), pending events, token-ledger totals, and a per-project breakdown (`countByProjects`) of memory count, token in/out/saved, and a human-readable memory size (`approxMemSize`, e.g. `36.7 KB`). |

When `DISTILL_API_KEY` is set, every REST route except `/health` requires it as `x-api-key` (or `Authorization: Bearer`). The MCP endpoint at `/mcp` is not currently key-protected; Docker publishes the port on `127.0.0.1` only, so keep the endpoint local.

## Token-cost philosophy

- The hot path (`search`, `get`, MCP tools, `/context`) makes no LLM calls.
- `search` returns a compact index only; full details via `get`.
- `/context` hard-enforces a token budget (default 1200), truncating by rank.
- Optional consolidation runs in the background on the server through any OpenAI-compatible endpoint (`POST /drain`); clients never call the model directly.

## Memory loop

1. **Capture** — the OpenCode plugin posts each useful tool call to `/ingest`; Claude Code hooks do the same. Cleaning, dedupe, and retention happen before anything is stored.
2. **Consolidate** — the plugin asks `/drain`; the server sends pending events to `DISTILL_MEM_LLM_URL`, parses short facts, and stores them as `fact: …` entities. One pass is time-bounded. A batch the model returns in an unparseable shape stays pending and is retried instead of being dropped.
3. **Inject** — at session start the plugin fetches `/context?project=…&budget=1200` and injects the compact index (pinned facts, ranked entities, latest summary). The model expands a row with `get` only when it matters.
4. **Session summary** — when an OpenCode session goes idle, or has been quiet for two minutes, the plugin stores a `session-<date>-<id>` entity. It asks the server (`/llm/chat`) first and falls back to the OpenCode session model if the server has no usable endpoint.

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
- `401` from the plugin or REST calls: `DISTILL_API_KEY` is set on the server but not exported in the shell that starts OpenCode. Export the same value there.
- Observer does nothing: check `make llm-status` and `make logs`. `/drain` returns `503` when the server cannot reach `DISTILL_MEM_LLM_URL`; pending events stay queued and the plugin retries every five minutes.
- `DISTILL_MEM_LLM_ENABLED` rejects a typo: the launcher refuses unknown values, and the server treats anything other than `true`/`1`/`yes`/`on` as off.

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

For automatic capture, install the session-capture plugin:

```bash
make install-plugin   # copies opencode-plugin/distill-capture.ts into ~/.config/opencode/plugins/
```

The plugin keeps memory current without blocking the agent:

- Posts each non-noise tool result to `/ingest`.
- Runs a consolidation pass through `/drain` shortly after tool activity.
- Injects the `/context` index at session start and after compaction.
- Stores a `session-<date>-<id>` entity when a session goes idle, or when a
  staleness sweep sees it quiet for two minutes.
- Skips subagent sessions and sessions with fewer than two user messages.

The background observer runs on the server: the plugin only talks to distill-mem,
and the server calls whichever OpenAI-compatible endpoint `DISTILL_MEM_LLM_URL`
names. No LLM variable is needed in the shell that starts OpenCode. If you set
`DISTILL_API_KEY`, export it in that shell too — the plugin sends it as
`x-api-key` for its REST calls, and the server rejects REST routes except
`/health` without it.

Point the server at the local model in `.env`:

```bash
DISTILL_MEM_LLM_URL=http://host.docker.internal:3838/v1   # default inside Docker
DISTILL_MEM_LLM_MODEL=gemma-4-e4b                          # optional; else first model served
```

Any remote OpenAI-compatible provider works too — set its URL, model, and
`DISTILL_MEM_LLM_API_KEY`. When the endpoint is unreachable, `/drain` and
`/llm/chat` return 503; the plugin backs off for five minutes, and the session
summary uses the OpenCode model instead. The observer loop can be disabled
entirely with `DISTILL_MEM_LLM_ENABLED=false`.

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
| `DISTILL_MEM_LLM_ENABLED` | no | `true` when the model path or URL is set; only `true`/`1`/`yes`/`on` enable it |
| `DISTILL_MEM_LLM_BIN` | no | local build or `llama-server` on `PATH` |
| `DISTILL_MEM_LLM_CTX` | no | `8192` tokens per request |
| `DISTILL_MEM_LLM_PARALLEL` | no | `4` slots (KV budget = `CTX` × slots) |
| `DISTILL_MEM_LLM_URL` | no | `http://host.docker.internal:3838/v1` (server-side) |
| `DISTILL_MEM_LLM_MODEL` | no | first model from `GET /models` |
| `DISTILL_MEM_LLM_API_KEY` | no | none (sent as `Authorization: Bearer`) |
| `DISTILL_MEM_LLM_TIMEOUT_MS` | no | `120000` |

`make start`, `make up`, `make restart`, and `make dev` start it best-effort. If
it fails, the stack still starts and prints a warning with the next checks. The
session summary then falls back to the OpenCode model, and consolidation retries
after the five-minute backoff. `make init` builds `llama.cpp` when the model path
is set; `make llm-build` builds it on demand, and setting `DISTILL_MEM_LLM_BIN`
to an existing binary skips the build.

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
Set `DISTILL_LOG_LEVEL=debug` in `.env`, then run `make restart` to apply it —
`restart` recreates the container so `.env` changes take effect. The launcher
rotates the previous log to `local-llm/llm.log.1` on each start, so `make
llm-logs` always shows the current run.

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