import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyObserverText, drainPendingEvents, parseObserverOutput } from '../src/core/observe.js';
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
    expect(result).toEqual({ stored: 0, parsed: false, rejected: 0 });
    const row = getDb().prepare('SELECT consolidated FROM events WHERE id = ?').get(id) as {
      consolidated: number;
    };
    expect(row.consolidated).toBe(0);
  });

  it('marks events done when the model returns an empty array', () => {
    const id = seedEvent('p');
    const result = applyObserverText(getDb(), 'p', [id], '[]');
    expect(result).toEqual({ stored: 0, parsed: true, rejected: 0 });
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

  it('reports rejected rows instead of treating them as an empty answer', () => {
    const output = parseObserverOutput(
      '[{"type":"insight","title":"Not a real type","fact":"dropped"}]',
    );
    expect(output).toEqual({ facts: [], parsed: true, rejected: 1 });
  });

  it('leaves events pending when every fact was rejected', () => {
    const id = seedEvent('p');
    const result = applyObserverText(
      getDb(),
      'p',
      [id],
      '[{"type":"insight","title":"x","fact":"y"}]',
    );
    expect(result).toEqual({ stored: 0, parsed: true, rejected: 1 });
    const row = getDb().prepare('SELECT consolidated FROM events WHERE id = ?').get(id) as {
      consolidated: number;
    };
    expect(row.consolidated).toBe(0);
  });

  it('rolls back all writes when one fact fails', () => {
    const db = getDb();
    db.exec(`CREATE TRIGGER fail_boom BEFORE INSERT ON observations
             WHEN NEW.content = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    const id = seedEvent('p');
    const text = JSON.stringify([
      { type: 'decision', title: 'ok', fact: 'a fine fact' },
      { type: 'decision', title: 'bad', fact: 'boom' },
    ]);
    expect(() => applyObserverText(db, 'p', [id], text)).toThrow();
    const observations = db.prepare('SELECT COUNT(*) AS c FROM observations').get() as {
      c: number;
    };
    expect(observations.c).toBe(0);
    const entities = db
      .prepare(`SELECT COUNT(*) AS c FROM entities WHERE name LIKE 'fact: %'`)
      .get() as { c: number };
    expect(entities.c).toBe(0);
    const event = db.prepare('SELECT consolidated FROM events WHERE id = ?').get(id) as {
      consolidated: number;
    };
    expect(event.consolidated).toBe(0);
  });

  it('stops draining at the budget and leaves the rest pending', async () => {
    const first = seedEvent('p1');
    const second = seedEvent('p2');
    const calls: Array<number> = [];
    const result = await drainPendingEvents(
      getDb(),
      async (_prompt, timeoutMs) => {
        calls.push(timeoutMs);
        return '[]';
      },
      { budgetMs: 0 },
    );
    expect(result.timedOut).toBe(true);
    expect(result.projects).toBe(0);
    expect(calls).toHaveLength(0);
    const pending = getDb()
      .prepare('SELECT id FROM events WHERE consolidated = 0 ORDER BY id')
      .all() as Array<{ id: number }>;
    expect(pending.map((row) => row.id)).toEqual([first, second]);
  });

  it('passes at most the remaining budget to each call', async () => {
    seedEvent('p1');
    let seen = 0;
    await drainPendingEvents(
      getDb(),
      async (_prompt, timeoutMs) => {
        seen = timeoutMs;
        return '[]';
      },
      { budgetMs: 5000 },
    );
    expect(seen).toBeGreaterThan(0);
    expect(seen).toBeLessThanOrEqual(5000);
  });

  it('keeps rejected batches pending and counts them as unparsed', async () => {
    const id = seedEvent('p');
    const result = await drainPendingEvents(
      getDb(),
      async () => '[{"type":"insight","title":"x","fact":"y"}]',
    );
    expect(result.rejected).toBe(1);
    expect(result.unparsed).toBe(1);
    const row = getDb().prepare('SELECT consolidated FROM events WHERE id = ?').get(id) as {
      consolidated: number;
    };
    expect(row.consolidated).toBe(0);
  });
});
