import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = join(process.cwd(), 'scripts/local-llm.sh');

const FAKE_SERVER = `#!/usr/bin/env node
const http = require('node:http')
const args = process.argv.slice(2)
const value = (name) => args[args.indexOf(name) + 1]
const port = Number(value('--port'))
const host = value('--host') === 'localhost' ? '127.0.0.1' : value('--host')
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200)
    res.end('ok')
    return
  }
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'fake' }] }))
    return
  }
  res.writeHead(404)
  res.end()
})
server.listen(port, host)
const stop = () => server.close(() => process.exit(0))
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
`;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

describe('local LLM lifecycle script', () => {
  let dir: string;
  let model: string;
  let bin: string;
  let state: string;
  let port: number;

  function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      ...process.env,
      DISTILL_MEM_LLM_MODEL_PATH: model,
      DISTILL_MEM_LLM_BIN: bin,
      DISTILL_MEM_LLM_HOST: '127.0.0.1',
      DISTILL_MEM_LLM_PORT: String(port),
      DISTILL_MEM_LLM_STATE_DIR: state,
      DISTILL_MEM_LLM_READY_TIMEOUT: '15',
      ...overrides,
    };
  }

  function run(args: string[], overrides: Record<string, string> = {}) {
    return spawnSync(SCRIPT, args, { env: env(overrides), encoding: 'utf8', timeout: 30_000 });
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'distill-llm-'));
    model = join(dir, 'model.gguf');
    bin = join(dir, 'fake-llama-server.cjs');
    state = join(dir, 'state');
    writeFileSync(model, 'fake');
    writeFileSync(bin, FAKE_SERVER);
    chmodSync(bin, 0o755);
    port = await freePort();
  });

  afterEach(() => {
    run(['stop']);
    rmSync(dir, { recursive: true, force: true });
  });

  it('starts, reuses, reports, and stops the server', () => {
    const started = run(['start']);
    expect(started.status).toBe(0);
    expect(started.stdout).toContain('local LLM ready');

    const status = run(['status']);
    expect(status.stdout).toContain('ready');
    expect(status.stdout).toContain('owned pid');

    const again = run(['start']);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('reused');

    const stopped = run(['stop']);
    expect(stopped.status).toBe(0);
    expect(run(['status']).stdout).toContain('down');
  });

  it('rotates the previous log instead of erasing it', () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'llm.log'), 'previous run\n');
    const started = run(['start']);
    expect(started.status).toBe(0);
    expect(readFileSync(join(state, 'llm.log.1'), 'utf8')).toContain('previous run');
  });

  it('does nothing when disabled', () => {
    const result = run(['start'], { DISTILL_MEM_LLM_ENABLED: 'false' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('disabled');
  });

  it('fails clearly when the model path is missing', () => {
    const result = run(['start'], { DISTILL_MEM_LLM_MODEL_PATH: join(dir, 'missing.gguf') });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('model not found');
  });

  it('rejects an out-of-range port', () => {
    const result = run(['start'], { DISTILL_MEM_LLM_PORT: '70000' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('1-65535');
  });

  it('refuses to spawn over an unhealthy process on the port', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));
    try {
      const result = run(['start']);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('in use');
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  }, 20_000);

  it('llm-build skips when DISTILL_MEM_LLM_BIN is executable', () => {
    const result = spawnSync(
      'make',
      [
        '--no-print-directory',
        'llm-build',
        `DISTILL_MEM_LLM_BIN=${bin}`,
        `LLAMA_BIN=${join(dir, 'missing-llama-server')}`,
      ],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('using DISTILL_MEM_LLM_BIN');
  });
});
