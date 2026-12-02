import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyObserverText } from '../src/core/observe.js';
import { closeDb, getDb, openDb } from '../src/db/index.js';

describe('observer facts', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'distill-'));
    openDb({ path: join(dir, 'test.db') });
  });

  afterEach(() => {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  function seedEvent(project: string): number {
    const db = getDb();
    const res = db
      .prepare(`INSERT INTO events (project, kind, payload, consolidated) VALUES (?, ?, ?, 0)`)
      .run(project, 'PostToolUse:edit', JSON.stringify({ file: 'a.ts' }));
    return Number(res.lastInsertRowid);
  }

  it('leaves events pending when the model output is not JSON', () => {
    const id = seedEvent('p');
    const result = applyObserverText(getDb(), 'p', [id], 'I cannot help with that');
    expect(result).toEqual({ stored: 0, parsed: false });
    const row = getDb().prepare('SELECT consolidated FROM events WHERE id = ?').get(id) as {
      consolidated: number;
    };
    expect(row.consolidated).toBe(0);
  });

  it('marks events done when the model returns an empty array', () => {
    const id = seedEvent('p');
    const result = applyObserverText(getDb(), 'p', [id], '[]');
    expect(result).toEqual({ stored: 0, parsed: true });
    const row = getDb().prepare('SELECT consolidated FROM events WHERE id = ?').get(id) as {
      consolidated: number;
    };
    expect(row.consolidated).toBe(1);
  });

  it('does not retype a project entity with a same-named fact', () => {
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO entities (name, entity_type, project, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
    ).run('p', 'project', 'p', now, now);
    const id = seedEvent('p');
    const text = JSON.stringify([
      { type: 'decision', title: 'p', fact: 'A separate fact about p.' },
    ]);
    applyObserverText(db, 'p', [id], text);
    const project = db
      .prepare(`SELECT entity_type FROM entities WHERE name = 'p' AND project = 'p'`)
      .get() as { entity_type: string };
    expect(project.entity_type).toBe('project');
    const facts = db
      .prepare(
        `SELECT COUNT(*) AS c FROM entities WHERE project = 'p' AND entity_type = 'decision'`,
      )
      .get() as { c: number };
    expect(facts.c).toBe(1);
  });
});
