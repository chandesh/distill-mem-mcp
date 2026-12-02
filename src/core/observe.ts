import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

const FACT_TYPES = new Set(['decision', 'change', 'gotcha']);

export interface ObserverFact {
  type: 'decision' | 'change' | 'gotcha';
  title: string;
  fact: string;
}

export interface ObserverOutput {
  facts: ObserverFact[];
  parsed: boolean;
}

export function parseObserverOutput(text: string): ObserverOutput {
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return { facts: [], parsed: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return { facts: [], parsed: false };
  }
  if (!Array.isArray(parsed)) return { facts: [], parsed: false };
  const facts: ObserverFact[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const type = String(row.type ?? '').toLowerCase();
    const title = String(row.title ?? '')
      .trim()
      .slice(0, 120);
    const fact = String(row.fact ?? '')
      .trim()
      .slice(0, 300);
    if (!FACT_TYPES.has(type) || !title || !fact) continue;
    facts.push({ type: type as ObserverFact['type'], title, fact });
    if (facts.length === 5) break;
  }
  return { facts, parsed: true };
}

export function parseObserverFacts(text: string): ObserverFact[] {
  return parseObserverOutput(text).facts;
}

export function listPendingEvents(
  db: Database.Database,
  project?: string,
  limit = 20,
): Array<{ id: number; project: string; kind: string; payload: string }> {
  const cap = Math.min(Math.max(1, limit), 20);
  if (project) {
    return db
      .prepare(
        `SELECT id, project, kind, payload FROM events
         WHERE consolidated = 0 AND project = ?
         ORDER BY id ASC LIMIT ?`,
      )
      .all(project, cap) as Array<{ id: number; project: string; kind: string; payload: string }>;
  }
  return db
    .prepare(
      `SELECT id, project, kind, payload FROM events
       WHERE consolidated = 0
       ORDER BY id ASC LIMIT ?`,
    )
    .all(cap) as Array<{ id: number; project: string; kind: string; payload: string }>;
}

/** Write parsed facts and mark the given events done, even when no fact survived parsing. */
export function applyObserverText(
  db: Database.Database,
  project: string,
  eventIds: number[],
  text: string,
): { stored: number; parsed: boolean } {
  const now = new Date().toISOString();
  const { facts, parsed } = parseObserverOutput(text);
  let stored = 0;
  const find = db.prepare('SELECT id FROM entities WHERE name = ? AND project = ?');
  const insertEntity = db.prepare(
    `INSERT INTO entities (name, entity_type, project, created_at, updated_at, importance, pinned)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
  );
  const updateEntity = db.prepare(
    `UPDATE entities SET entity_type = ?, importance = ?, updated_at = ? WHERE id = ?`,
  );
  const insertObs = db.prepare(
    `INSERT OR IGNORE INTO observations (entity_id, content, source, created_at, importance, content_hash)
     VALUES (?, ?, 'observer', ?, ?, ?)`,
  );

  for (const fact of facts) {
    const importance = fact.type === 'change' ? 0.5 : 0.9;
    const hash = createHash('sha256').update(fact.fact).digest('hex');
    // Namespaced per fact: never collides with a project or a manual entity.
    const name = `fact: ${fact.title} #${hash.slice(0, 6)}`;
    const existing = find.get(name, project) as { id: number } | undefined;
    let entityId: number;
    if (existing) {
      updateEntity.run(fact.type, importance, now, existing.id);
      entityId = existing.id;
    } else {
      const res = insertEntity.run(name, fact.type, project, now, now, importance);
      entityId = Number(res.lastInsertRowid);
    }
    const written = insertObs.run(entityId, fact.fact, now, importance, hash);
    if (written.changes > 0) stored += 1;
  }

  if (parsed) {
    const mark = db.prepare(
      'UPDATE events SET consolidated = 1 WHERE id = ? AND project = ? AND consolidated = 0',
    );
    for (const id of eventIds) mark.run(id, project);
  }
  return { stored, parsed };
}

export const OBSERVER_PROMPT =
  'Turn these tool events into memory facts. Return ONLY a JSON array of up to 5 objects ' +
  '{type, title, fact}. type is "decision", "change", or "gotcha". title is under 12 words. ' +
  'fact is one sentence. Omit reads, searches, and anything git history would show. ' +
  'If nothing is worth keeping, return [].';

export interface DrainResult {
  projects: number;
  events: number;
  stored: number;
  unparsed: number;
}

/**
 * One consolidation pass over up to `limit` pending events. The caller owns the
 * LLM so the server can swap endpoints without touching clients.
 */
export async function drainPendingEvents(
  db: Database.Database,
  generate: (prompt: string) => Promise<string>,
  limit = 20,
): Promise<DrainResult> {
  const rows = listPendingEvents(db, undefined, limit);
  const byProject = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = byProject.get(row.project) ?? [];
    group.push(row);
    byProject.set(row.project, group);
  }
  const result: DrainResult = { projects: 0, events: 0, stored: 0, unparsed: 0 };
  for (const [project, group] of byProject) {
    const transcript = group
      .map((row) => `${row.kind} ${row.payload.slice(0, 500)}`)
      .join('\n')
      .slice(0, 6000);
    const text = await generate(`${OBSERVER_PROMPT}\n\n${transcript}`);
    const applied = applyObserverText(
      db,
      project,
      group.map((row) => row.id),
      text,
    );
    result.projects += 1;
    result.events += group.length;
    result.stored += applied.stored;
    if (!applied.parsed) result.unparsed += 1;
  }
  return result;
}
