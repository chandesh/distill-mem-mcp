import { statSync } from 'node:fs';
import type Database from 'better-sqlite3';

export interface ProjectStats {
  projectName: string;
  count: number;
  tokenIn: number;
  tokenOut: number;
  tokenSaved: number;
  approxMemSize: string;
}

export interface StatsSnapshot {
  entities: number;
  observations: number;
  relations: number;
  events: number;
  dbSize: string;
  ledger: Array<{ kind: string; tokenIn: number; tokenOut: number }>;
  tokensSaved: number;
  countByProjects: ProjectStats[];
}

function blankProject(project: string): ProjectStats {
  return {
    projectName: project,
    count: 0,
    tokenIn: 0,
    tokenOut: 0,
    tokenSaved: 0,
    approxMemSize: humanBytes(0),
  };
}

/** Byte count as a short human string, e.g. "36.7 KB". */
export function humanBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  // Rounding can reach 1024.0 ("1024.0 KB"); promote to the next unit.
  if (i > 0 && i < units.length - 1 && Number(n.toFixed(1)) >= 1024) {
    n /= 1024;
    i += 1;
  }
  return `${i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/** Per-project memory count plus token ledger totals, sorted by project name. */
export function projectStats(db: Database.Database, project?: string): ProjectStats[] {
  const where = project ? 'WHERE project = ?' : '';
  const args = project ? [project] : [];
  const counts = db
    .prepare(
      `SELECT e.project AS project,
              COUNT(DISTINCT e.id) AS count,
              COALESCE(SUM(LENGTH(o.content)), 0) AS approxBytes
       FROM entities e
       LEFT JOIN observations o ON o.entity_id = e.id
       ${project ? 'WHERE e.project = ?' : ''}
       GROUP BY e.project`,
    )
    .all(...args) as Array<{ project: string; count: number; approxBytes: number }>;
  const tokens = db
    .prepare(
      `SELECT project,
              COALESCE(SUM(tokens_in), 0) AS tokenIn,
              COALESCE(SUM(tokens_out), 0) AS tokenOut,
              COALESCE(SUM(tokens_in - tokens_out), 0) AS tokenSaved
       FROM token_ledger ${where} GROUP BY project`,
    )
    .all(...args) as Array<{
    project: string;
    tokenIn: number;
    tokenOut: number;
    tokenSaved: number;
  }>;

  const byProject = new Map<string, ProjectStats>();
  for (const row of counts) {
    byProject.set(row.project, {
      ...blankProject(row.project),
      count: row.count,
      approxMemSize: humanBytes(row.approxBytes),
    });
  }
  for (const row of tokens) {
    const entry = byProject.get(row.project);
    if (entry) {
      entry.tokenIn = row.tokenIn;
      entry.tokenOut = row.tokenOut;
      entry.tokenSaved = row.tokenSaved;
    } else {
      byProject.set(row.project, {
        ...blankProject(row.project),
        tokenIn: row.tokenIn,
        tokenOut: row.tokenOut,
        tokenSaved: row.tokenSaved,
      });
    }
  }
  return [...byProject.values()].sort((a, b) => a.projectName.localeCompare(b.projectName));
}

/** Everything `GET /stats` and the MCP `stats` tool return. */
export function statsSnapshot(
  db: Database.Database,
  dbPath: string,
  project?: string,
): StatsSnapshot {
  const scope = project ? 'WHERE project = ?' : '';
  const args = project ? [project] : [];
  const entityCount = (
    db.prepare(`SELECT COUNT(*) AS c FROM entities ${scope}`).get(...args) as { c: number }
  ).c;
  const obsCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM observations o JOIN entities e ON e.id=o.entity_id ${project ? 'WHERE e.project = ?' : ''}`,
      )
      .get(...args) as { c: number }
  ).c;
  const relCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM relations r JOIN entities e ON e.id=r.from_entity_id ${project ? 'WHERE e.project = ?' : ''}`,
      )
      .get(...args) as { c: number }
  ).c;
  const eventCount = (
    db.prepare(`SELECT COUNT(*) AS c FROM events ${scope}`).get(...args) as { c: number }
  ).c;
  let dbSize = 0;
  try {
    dbSize = statSync(dbPath).size;
  } catch {
    dbSize = 0;
  }
  const ledger = db
    .prepare(
      `SELECT kind, SUM(tokens_in) AS tokenIn, SUM(tokens_out) AS tokenOut FROM token_ledger ${scope} GROUP BY kind`,
    )
    .all(...args) as Array<{ kind: string; tokenIn: number; tokenOut: number }>;
  const savedRow = db
    .prepare(`SELECT COALESCE(SUM(tokens_in - tokens_out), 0) AS s FROM token_ledger ${scope}`)
    .get(...args) as { s: number };
  return {
    entities: entityCount,
    observations: obsCount,
    relations: relCount,
    events: eventCount,
    dbSize: humanBytes(dbSize),
    ledger,
    tokensSaved: savedRow.s,
    countByProjects: projectStats(db, project),
  };
}
