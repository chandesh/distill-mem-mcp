import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { humanBytes, projectStats } from '../src/core/stats.js';
import { closeDb, getDb, openDb } from '../src/db/index.js';

describe('humanBytes', () => {
  it('rounds bytes and scales to the largest fitting unit', () => {
    expect(humanBytes(0)).toBe('0 B');
    expect(humanBytes(512)).toBe('512 B');
    expect(humanBytes(1023)).toBe('1023 B');
    expect(humanBytes(1024)).toBe('1.0 KB');
    expect(humanBytes(1536)).toBe('1.5 KB');
    expect(humanBytes(1024 * 1024 * 3)).toBe('3.0 MB');
  });

  it('promotes a value that rounds up to 1024 of the current unit', () => {
    expect(humanBytes(1024 * 1024 - 1)).toBe('1.0 MB');
    expect(humanBytes(1024 * 1024 * 1024 - 1)).toBe('1.0 GB');
  });
});

describe('projectStats', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'distill-'));
    openDb({ path: join(dir, 'test.db') });
  });

  afterEach(() => {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  function addEntity(db: ReturnType<typeof getDb>, project: string, name: string): number {
    const now = new Date().toISOString();
    const row = db
      .prepare(
        `INSERT INTO entities (name, entity_type, project, created_at, updated_at, importance, pinned)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(name, 'concept', project, now, now, 0.5, 0) as { id: number };
    return row.id;
  }

  it('merges entity counts with ledger tokens and sorts by project', () => {
    const db = getDb();
    const now = new Date().toISOString();
    const alphaA = addEntity(db, 'alpha', 'A');
    addEntity(db, 'alpha', 'B');
    addEntity(db, 'gamma', 'G');
    db.prepare(
      `INSERT INTO observations (entity_id, content, source, created_at, importance, content_hash)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(alphaA, 'hello', 'manual', now, 0.5, 'hash-alpha');
    db.prepare(
      'INSERT INTO token_ledger (project, kind, tokens_in, tokens_out) VALUES (?, ?, ?, ?)',
    ).run('alpha', 'capture', 10, 3);
    db.prepare(
      'INSERT INTO token_ledger (project, kind, tokens_in, tokens_out) VALUES (?, ?, ?, ?)',
    ).run('beta', 'capture', 5, 1);

    const stats = projectStats(db);
    expect(stats.map((p) => p.projectName)).toEqual(['alpha', 'beta', 'gamma']);
    expect(stats[0]).toMatchObject({
      count: 2,
      tokenIn: 10,
      tokenOut: 3,
      tokenSaved: 7,
      approxMemSize: '5 B',
    });
    expect(stats[1]).toMatchObject({
      count: 0,
      tokenIn: 5,
      tokenOut: 1,
      tokenSaved: 4,
      approxMemSize: '0 B',
    });
    expect(stats[2]).toMatchObject({ count: 1, tokenIn: 0, approxMemSize: '0 B' });

    expect(projectStats(db, 'beta').map((p) => p.projectName)).toEqual(['beta']);
  });
});
