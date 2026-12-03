# Architecture

## Overview

```mermaid
flowchart LR
  A[Agentic tool] -- MCP /mcp --> S[distill-mem-mcp]
  A -- hooks --> H[capture.sh / session-start.sh]
  H -- HTTP --> S
  P[OpenCode plugin] -- /mcp /ingest /drain /llm/chat /context --> S
  S --> DB[(SQLite WAL\n/data/distill.db\nDocker volume)]
  S --> L[Token ledger]
  S -- OpenAI-compatible HTTP --> M[Observer LLM\nllama.cpp or remote]
  W[scripts/local-llm.sh] -. starts and owns .-> M
```

The server owns the model connection. Clients — the OpenCode plugin, hooks, MCP
clients — only talk to distill-mem. The model is optional: the server, the MCP
endpoint, and the REST API all start and serve without it.

## Memory loop

1. **Capture.** The OpenCode plugin posts each non-noise tool result to
   `/ingest`; Claude Code hooks post the same shape. `src/core/capture.ts`
   cleans, hashes, and dedupes; `src/http/routes.ts` stores the event and trims
   old rows by `DISTILL_EVENT_RETENTION`.
2. **Consolidate.** The plugin asks `POST /drain`. The server takes a bounded
   batch of pending events, sends one transcript per project to the configured
   endpoint, and parses up to five typed facts (`decision`, `change`, `gotcha`)
   from the reply. `src/core/observe.ts` upserts `fact: …` entities and their
   observations in one transaction, then marks the events consolidated.
   - A reply that is not parseable, or that contains invalid rows, leaves the
     batch pending. The next drain retries it instead of losing events.
   - One drain run has its own budget and gives each model call only the time
     that remains, so the client timeout is a backstop rather than the normal
     way a batch ends.
   - Only one drain runs at a time; a concurrent request gets `409`.
3. **Inject.** At session start and after compaction, the plugin fetches
   `/context?project=…&budget=…`. `src/core/retrieve.ts` builds a compact
   markdown index from pinned facts, ranked entities, and the latest session
   summary, then enforces the token budget by rank. The model expands a row with
   `get` only when the task needs detail.
4. **Session summary.** When a session goes idle — or a staleness sweep sees it
   quiet for two minutes — the plugin stores a `session-<date>-<id>` entity. It
   asks the server via `POST /llm/chat`; on `503` or a server error it uses the
   OpenCode session model for five minutes before retrying.

## Request flow

```mermaid
sequenceDiagram
  participant AT as Agentic tool
  participant P as OpenCode plugin
  participant S as distill-mem-mcp
  participant DB as SQLite
  participant M as Observer LLM

  P->>S: POST /ingest (tool result)
  S->>DB: clean, dedupe, insert event
  P->>S: POST /drain
  S->>DB: read pending events (bounded batch)
  S->>M: POST /chat/completions (fact extraction)
  M-->>S: JSON facts
  S->>DB: upsert fact entities + observations
  Note over S: mark events consolidated only when the batch parsed
  P->>S: GET /context?project&budget
  S->>DB: pinned + ranked index + summary
  S->>S: enforce token budget
  S-->>P: markdown index
  P->>AT: inject context
  AT->>S: MCP tools (remember/search/get)
  S->>DB: read/write
```

Session summaries take a separate path: `P->>S: POST /llm/chat`, the server
calls the same endpoint, and `503` makes the plugin fall back to the OpenCode
model. `/drain` and `/llm/chat` are the only model callers.

## Components

- **Entrypoint** `src/server.ts`: transport selection (http/stdio), startup log.
- **MCP tools** `src/mcp/tools.ts`: remember, relate, search, get, supersede, forget, stats.
- **REST** `src/http/routes.ts`: health, ingest, events/pending, observe, drain, llm/chat, context, stats. Enforces `DISTILL_API_KEY` on every route except `/health`.
- **DB** `src/db`: schema, migrations, FTS5. Tables cover entities, observations, relations, events, session summaries, and the token ledger.
- **Core** `src/core`:
  - `capture.ts` — hook cleaning, hashing, project derivation.
  - `retrieve.ts` — ranking, index rendering, context budget, ledger.
  - `tokens.ts`, `decay.ts` — estimation and time decay.
  - `observe.ts` — fact parsing, transactional apply, bounded drain.
  - `stats.ts` — `/stats` snapshot: counts, DB sizing, per-project memory and token breakdown.
  - `llm.ts` — OpenAI-compatible client, model discovery, availability errors.
- **Logging** `src/log.ts`: level-filtered stderr only (`DISTILL_LOG_LEVEL`). Stdio mode keeps stdout protocol-only.
- **Host lifecycle** `scripts/local-llm.sh`: builds/starts/stops the optional
  `llama.cpp` server, reuses a healthy one, and never kills a process it did not
  start. `local-llm/run_llm_locally.sh` is the exec wrapper.

## Failure modes

| Condition | Behaviour |
|---|---|
| No `DISTILL_MEM_LLM_URL` or `DISTILL_MEM_LLM_ENABLED` not truthy | Server runs normally; `/drain` and `/llm/chat` return `503`; events stay pending. |
| Endpoint down | `LlmUnavailableError` → `503`; the plugin backs off five minutes. Slow responses stay `502`. |
| Model reply unparseable or containing invalid rows | Batch stays pending and is retried; stored facts are not duplicated. |
| Drain slower than the client | Server stops between projects at its own deadline and returns partial counts with `timedOut`. A single model call that exceeds its slice is a `502`. |
| Already draining | Second request gets `409`; the plugin retries in 15 seconds. |
| `DISTILL_API_KEY` mismatch | `401` on REST routes; `/health` stays open. `/mcp` is not key-protected. |
| Local LLM exits or is misconfigured | `make start`/`restart` still start the container and print checks. |

## Data flow for memory injection

1. Hooks or the plugin capture events → `/ingest` (clean, dedupe, store).
2. Session start or compaction → `/context` builds markdown from pinned facts,
   the ranked entity index, and the latest summary.
3. Budget enforced by the token estimator; truncation by rank.
4. Ledger logs injection tokens.

## Deployment shape

- One Node process, HTTP `localhost:8181`. Docker publishes `127.0.0.1:8181`
  while the process binds `0.0.0.0` inside the container.
- SQLite (WAL) lives in the `distill_data` Docker volume. Never bind-mount it
  from the host.
- The container reaches a host model through `host.docker.internal`; the
  launcher binds `0.0.0.0` by default for that reason. The model endpoint has no
  auth and is intended for a trusted machine/network only.
- `make logs` follows the container as `[mcp]` and `local-llm/llm.log` as
  `[llm]`. The launcher rotates the previous log to `llm.log.1` on start.

## Supported agentic tools

Claude Code, OpenCode, and other MCP-compatible clients. Claude Code uses hooks;
OpenCode uses the capture plugin.
