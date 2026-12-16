IMAGE ?= distill-mem-mcp
CONTAINER ?= distill-mem
VOLUME ?= distill_data
DATA_DIR ?= ./data  # local `make dev` DB only

-include .env

ifndef PORT
  ifdef DISTILL_PORT
    PORT := $(DISTILL_PORT)
  else
    PORT := 8181
  endif
endif

LLM := ./scripts/local-llm.sh
LLM_LOG_FILE ?= $(if $(DISTILL_MEM_LLM_STATE_DIR),$(DISTILL_MEM_LLM_STATE_DIR),local-llm)/llm.log

# Local llama.cpp build used by the optional observer.
LLAMA_DIR ?= local-llm/llama.cpp
LLAMA_BIN ?= $(LLAMA_DIR)/build/bin/llama-server
LLAMA_REPO ?= https://github.com/ggml-org/llama.cpp
UNAME_S := $(shell uname -s)
ifeq ($(UNAME_S),Darwin)
LLAMA_GPU := -DGGML_METAL=ON
else
LLAMA_GPU := -DGGML_METAL=OFF
endif

# Pass local-LLM settings from .env through to the lifecycle script.
export DISTILL_MEM_LLM_MODEL_PATH DISTILL_MEM_LLM_HOST DISTILL_MEM_LLM_PORT
export DISTILL_MEM_LLM_ENABLED DISTILL_MEM_LLM_BIN DISTILL_MEM_LLM_NGL
export DISTILL_MEM_LLM_CTX DISTILL_MEM_LLM_PARALLEL DISTILL_MEM_LLM_READY_TIMEOUT DISTILL_MEM_LLM_STATE_DIR

.DEFAULT_GOAL := help

.PHONY: help init build up start down restart rebuild logs ps status shell health dev test lint typecheck check db-shell backup restore stats mcp-add mcp-add-stdio mcp-inspect hooks-print install-plugin clean nuke llm-build llm-start llm-stop llm-status llm-logs llm-warn

install-plugin: ## Install the OpenCode session-capture plugin into ~/.config/opencode/plugins
	@scripts/install-opencode-plugin.sh

help: ## Show this help
	@grep -hE '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

llm-build: ## Clone and build llama.cpp for the local LLM (skips when already available)
	@set -e; \
	if [ -n "$(DISTILL_MEM_LLM_BIN)" ]; then \
	  [ -x "$(DISTILL_MEM_LLM_BIN)" ] || { echo "DISTILL_MEM_LLM_BIN is not executable: $(DISTILL_MEM_LLM_BIN)" >&2; exit 1; }; \
	  echo "using DISTILL_MEM_LLM_BIN=$(DISTILL_MEM_LLM_BIN)"; \
	elif [ -x "$(LLAMA_BIN)" ]; then \
	  echo "llama-server already built at $(LLAMA_BIN)"; \
	else \
	  command -v git >/dev/null 2>&1 || { echo "git is required to build llama.cpp" >&2; exit 1; }; \
	  command -v cmake >/dev/null 2>&1 || { echo "cmake is required; install it (brew install cmake / apt install cmake)" >&2; exit 1; }; \
	  if [ ! -f "$(LLAMA_DIR)/CMakeLists.txt" ]; then git clone --depth 1 $(LLAMA_REPO) $(LLAMA_DIR); fi; \
	  cmake -S $(LLAMA_DIR) -B $(LLAMA_DIR)/build -DCMAKE_BUILD_TYPE=Release $(LLAMA_GPU) -DLLAMA_OPENSSL=OFF; \
	  cmake --build $(LLAMA_DIR)/build --config Release -j; \
	  [ -x "$(LLAMA_BIN)" ] || { echo "build did not produce $(LLAMA_BIN)" >&2; exit 1; }; \
	fi

llm-start: ## Start the local LLM (reuses a healthy server)
	@$(LLM) start

llm-stop: ## Stop the local LLM if this repo started it
	@$(LLM) stop

llm-status: ## Show local LLM health and ownership
	@$(LLM) status

llm-logs: ## Show the last 40 lines of the local LLM log
	@$(LLM) logs

llm-warn:
	@echo ""
	@echo "WARNING: local LLM did not start; the observer will fall back to the OpenCode model."
	@echo "  make llm-status   # health, pid, ownership"
	@echo "  make llm-logs     # last 40 lines of the local LLM log"
	@echo "  Check DISTILL_MEM_LLM_MODEL_PATH and DISTILL_MEM_LLM_PORT in .env"
	@echo ""

init: ## Copy .env.example to .env if missing, install deps, build the local LLM when configured
	@if [ ! -f .env ]; then cp .env.example .env; echo "Created .env"; fi
	npm ci
	@case "$(DISTILL_MEM_LLM_ENABLED)" in false|0|no|off) llm_off=1 ;; *) llm_off= ;; esac; \
	if [ -z "$$llm_off" ] && [ -n "$(DISTILL_MEM_LLM_MODEL_PATH)" ]; then \
	  $(MAKE) --no-print-directory llm-build || echo "WARNING: local LLM build failed; fix the error above and run 'make llm-build'"; \
	else \
	  echo "Skipping local LLM build (disabled or no model path; run 'make llm-build' to force)"; \
	fi

build: ## Build the Docker image
	docker build -t $(IMAGE) .

up: ## Start the local LLM (best-effort) and the stack, then wait for healthcheck
	@$(LLM) start || $(MAKE) --no-print-directory llm-warn
	docker compose up -d --build
	@echo "Waiting for healthcheck..."
	@for i in $$(seq 1 30); do \
	  if curl -sf http://localhost:$(PORT)/health >/dev/null 2>&1; then echo "healthy"; exit 0; fi; \
	  sleep 1; \
	done; \
	echo "Server did not become healthy"; exit 1

start: ## Start the stack and show the HTTP endpoint
	$(MAKE) up
	@echo "HTTP endpoint: http://localhost:$(PORT)"
	@echo "MCP endpoint:  http://localhost:$(PORT)/mcp"

down: ## Stop the stack, keep data (KEEP_LLM=1 leaves the local LLM running)
	docker compose down
	@if [ "$(KEEP_LLM)" = "1" ]; then echo "KEEP_LLM=1: leaving the local LLM running"; else $(LLM) stop; fi

restart: ## Recreate the container so .env changes apply (no rebuild)
	@$(LLM) start || $(MAKE) --no-print-directory llm-warn
	docker compose up -d --force-recreate
	@for i in $$(seq 1 30); do \
	  if curl -sf http://localhost:$(PORT)/health >/dev/null 2>&1; then \
	    echo "HTTP endpoint: http://localhost:$(PORT)"; \
	    echo "MCP endpoint:  http://localhost:$(PORT)/mcp"; \
	    exit 0; \
	  fi; \
	  sleep 1; \
	done; \
	echo "Server did not become healthy"; exit 1

rebuild: ## Rebuild the image and recreate the container
	$(MAKE) down
	$(MAKE) build
	$(MAKE) up

logs: ## Follow distill-mem [mcp] and local LLM [llm] logs
	@if [ -t 1 ]; then c1='\033[36m'; c2='\033[35m'; c0='\033[0m'; else c1=; c2=; c0=; fi; \
	docker compose logs -f --tail=20 --no-log-prefix 2>/dev/null | while IFS= read -r line; do printf "$${c1}[mcp]$${c0} %s\n" "$$line"; done & \
	tail -n 20 -F "$(LLM_LOG_FILE)" 2>/dev/null | while IFS= read -r line; do printf "$${c2}[llm]$${c0} %s\n" "$$line"; done & \
	wait

ps: ## Show container status
	docker compose ps

status: ## Show distill-mem container and local LLM status
	@docker compose ps
	@$(LLM) status

shell: ## Open a shell in the running container
	docker compose exec distill-mem sh

health: ## Curl /health and pretty-print
	curl -s http://localhost:$(PORT)/health | python3 -m json.tool

dev: ## Run locally with hot reload using ./data DB
	@$(LLM) start || $(MAKE) --no-print-directory llm-warn
	mkdir -p $(DATA_DIR)
	DISTILL_DB_PATH=$(DATA_DIR)/distill.db DISTILL_HOST=localhost DISTILL_PORT=$(PORT) npx tsx watch src/server.ts

test: ## Run tests
	npm test

lint: ## Run lint
	npm run lint

typecheck: ## Run typecheck
	npm run typecheck

check: ## Run tests, lint, and typecheck
	$(MAKE) test
	$(MAKE) lint
	$(MAKE) typecheck

db-shell: ## Open SQLite CLI against the DB (safe: local Docker volume)
	docker run --rm -it -v $(VOLUME):/data alpine:latest sh -c "apk add --no-cache sqlite >/dev/null 2>&1 && sqlite3 /data/distill.db"

backup: ## Write a timestamped DB backup to ./backups/
	@mkdir -p backups
	@docker compose up -d $(CONTAINER) >/dev/null 2>&1 || true
	@docker exec $(CONTAINER) node -e "const D=require('better-sqlite3');const db=new D('/data/distill.db');db.backup('/tmp/distill-backup.db').then(()=>{db.close()}).catch(e=>{console.error(e);process.exit(1)})"
	@docker cp $(CONTAINER):/tmp/distill-backup.db "./backups/distill-$$(date +%Y-%m-%dT%H-%M-%S).db"
	@docker exec $(CONTAINER) rm -f /tmp/distill-backup.db

restore: ## Restore from a backup: make restore FILE=./backups/x.db
	@if [ -z "$(FILE)" ]; then echo "Usage: make restore FILE=./backups/x.db"; exit 1; fi
	@read -p "Restore $(FILE) to the $(VOLUME) volume? [y/N] " ans; \
	if [ "$$ans" = "y" ] || [ "$$ans" = "Y" ]; then \
	  docker compose stop $(CONTAINER); \
	  docker run --rm -v $(VOLUME):/data -v "$(abspath $(FILE)):/src.db:ro" alpine:latest sh -c "cp /src.db /data/distill.db && chown 10001:10001 /data/distill.db && rm -f /data/distill.db-wal /data/distill.db-shm"; \
	  docker compose start $(CONTAINER); \
	  echo "Restored."; \
	else echo "Aborted."; fi

stats: ## Curl /stats, formatted
	curl -s http://localhost:$(PORT)/stats | python3 -m json.tool

mcp-add: ## Print the claude mcp add command (HTTP)
	@echo "claude mcp add --transport http distill-mem http://localhost:$(PORT)/mcp"

mcp-add-stdio: ## Print the claude mcp add command (stdio via docker)
	@echo "claude mcp add distill-mem -- docker run -i --rm -v $(VOLUME):/data $(IMAGE) --transport stdio"

mcp-inspect: ## Run MCP inspector against the HTTP endpoint
	npx @modelcontextprotocol/inspector http://localhost:$(PORT)/mcp

hooks-print: ## Print hook settings snippet with absolute paths filled in
	@sed 's#__HOOKS_DIR__#$(PWD)/hooks#g' hooks/settings.snippet.json

clean: ## Remove build artifacts (backs up DB first)
	@$(MAKE) backup >/dev/null 2>&1 || true
	rm -rf dist coverage .vitest

nuke: ## Remove containers and the data volume (with confirmation)
	@read -p "This will delete containers and the $(VOLUME) volume. Continue? [y/N] " ans; \
	if [ "$$ans" = "y" ] || [ "$$ans" = "Y" ]; then \
	  $(MAKE) backup >/dev/null 2>&1 || true; \
	  $(LLM) stop; \
	  docker compose down --volumes --remove-orphans 2>/dev/null || true; \
	  echo "Nuked."; \
	else echo "Aborted."; fi

