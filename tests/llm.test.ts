import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { generateText, llmEnabled, resetLlmCache } from '../src/core/llm.js';
import { closeDb, getDb, openDb } from '../src/db/index.js';
import { createRouter } from '../src/http/routes.js';

const FACT_JSON =
  '[{"type":"decision","title":"Use the server LLM","fact":"Plugins ask distill-mem, not the endpoint."}]';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

describe('server-side llm', () => {
  let dir: string;
  let dbPath: string;
  let llm: ReturnType<typeof createServer>;
  let llmUrl: string;
  let lastAuth: string | undefined;
  let lastBody: Record<string, unknown> | undefined;
  let discoveredId = 'discovered-model';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'distill-llm-'));
    dbPath = join(dir, 'test.db');

    llm = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        lastAuth = req.headers.authorization;
        if (req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: discoveredId }] }));
          return;
        }
        lastBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: FACT_JSON } }] }));
      });
    });
    await new Promise<void>((resolve) => llm.listen(0, '127.0.0.1', resolve));
    const address = llm.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    llmUrl = `http://127.0.0.1:${port}/v1`;
    openDb({ path: dbPath });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => llm.close(() => resolve()));
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  it('honours the enabled flag', () => {
    expect(llmEnabled(loadConfig({ DISTILL_MEM_LLM_URL: llmUrl } as never))).toBe(true);
    expect(
      llmEnabled(
        loadConfig({ DISTILL_MEM_LLM_URL: llmUrl, DISTILL_MEM_LLM_ENABLED: 'off' } as never),
      ),
    ).toBe(false);
    expect(llmEnabled(loadConfig({ DISTILL_MEM_LLM_URL: '' } as never))).toBe(false);
    expect(
      llmEnabled(
        loadConfig({ DISTILL_MEM_LLM_URL: llmUrl, DISTILL_MEM_LLM_ENABLED: 'on' } as never),
      ),
    ).toBe(true);
    expect(
      llmEnabled(
        loadConfig({ DISTILL_MEM_LLM_URL: llmUrl, DISTILL_MEM_LLM_ENABLED: 'flase' } as never),
      ),
    ).toBe(false);
    expect(
      llmEnabled(
        loadConfig({ DISTILL_MEM_LLM_URL: llmUrl, DISTILL_MEM_LLM_ENABLED: 'tru' } as never),
      ),
    ).toBe(false);
  });

  it('sends the configured model and the api key', async () => {
    const config = loadConfig({
      DISTILL_MEM_LLM_URL: llmUrl,
      DISTILL_MEM_LLM_MODEL: 'stub-model',
      DISTILL_MEM_LLM_API_KEY: 'secret-key',
    } as never);
    const text = await generateText('hello', config);
    expect(text).toBe(FACT_JSON);
    expect(lastBody?.model).toBe('stub-model');
    expect(lastBody?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(lastAuth).toBe('Bearer secret-key');
  });

  it('discovers the model when none is configured', async () => {
    resetLlmCache();
    discoveredId = 'discovered-model';
    const config = loadConfig({
      DISTILL_MEM_LLM_URL: llmUrl,
      DISTILL_MEM_LLM_MODEL: undefined,
    } as never);
    await generateText('hello', config);
    expect(lastBody?.model).toBe('discovered-model');
  });

  it('rediscovers the model after the cache expires', async () => {
    resetLlmCache();
    discoveredId = 'model-a';
    const config = loadConfig({
      DISTILL_MEM_LLM_URL: llmUrl,
      DISTILL_MEM_LLM_MODEL: undefined,
    } as never);
    const t0 = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      await generateText('hello', config);
      expect(lastBody?.model).toBe('model-a');
      discoveredId = 'model-b';
      now.mockReturnValue(t0 + 6 * 60_000);
      await generateText('hello', config);
      expect(lastBody?.model).toBe('model-b');
    } finally {
      now.mockRestore();
      resetLlmCache();
    }
  });

  it('drains pending events through the endpoint', async () => {
    loadConfig({
      DISTILL_DB_PATH: dbPath,
      DISTILL_MEM_LLM_URL: llmUrl,
      DISTILL_MEM_LLM_MODEL: 'stub-model',
    } as never);
    const db = getDb();
    const app = express();
    app.use(express.json());
    app.use(createRouter(db, dbPath));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    try {
      await fetch(`${baseUrl}/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          hook_event_name: 'PostToolUse',
          tool_name: 'edit',
          tool_input: { file: 'src/a.ts' },
          tool_response: 'changed',
          cwd: '/tmp/drainproj',
        }),
      });
      const drained = await fetch(`${baseUrl}/drain`, { method: 'POST' });
      expect(drained.status).toBe(200);
      const result = (await drained.json()) as { events: number; stored: number };
      expect(result.events).toBeGreaterThan(0);
      expect(result.stored).toBe(1);

      const pending = await fetch(`${baseUrl}/events/pending?project=drainproj`);
      expect(((await pending.json()).events as unknown[]).length).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns 503 on /drain and /llm/chat without an endpoint', async () => {
    loadConfig({ DISTILL_DB_PATH: dbPath, DISTILL_MEM_LLM_URL: undefined } as never);
    const app = express();
    app.use(express.json());
    app.use(createRouter(getDb(), dbPath));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    try {
      expect((await fetch(`${baseUrl}/drain`, { method: 'POST' })).status).toBe(503);
      const chat = await fetch(`${baseUrl}/llm/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hi' }),
      });
      expect(chat.status).toBe(503);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns 503 when the endpoint is unreachable', async () => {
    const port = await freePort();
    loadConfig({
      DISTILL_DB_PATH: dbPath,
      DISTILL_MEM_LLM_URL: `http://127.0.0.1:${port}/v1`,
    } as never);
    const app = express();
    app.use(express.json());
    app.use(createRouter(getDb(), dbPath));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    try {
      const chat = await fetch(`${baseUrl}/llm/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hi' }),
      });
      expect(chat.status).toBe(503);
      expect(await chat.json()).toEqual({ error: 'llm endpoint not reachable' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
