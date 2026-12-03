import { statSync } from 'node:fs';
import type Database from 'better-sqlite3';
import express from 'express';
import { getConfig } from '../config.js';
import { cleanHookPayload, deriveProject } from '../core/capture.js';
import { generateText, LlmUnavailableError, llmEnabled } from '../core/llm.js';
import { applyObserverText, drainPendingEvents, listPendingEvents } from '../core/observe.js';
import { buildContextMarkdown, logTokenLedger } from '../core/retrieve.js';
import { estimateTokens } from '../core/tokens.js';
import { createLogger } from '../log.js';

export function createRouter(db: Database.Database, dbPath: string): express.Router {
  const router = express.Router();
  const config = getConfig();
  const log = createLogger(config);

  function authMiddleware(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ): void {
    const key = config.DISTILL_API_KEY;
    if (!key || req.path === '/health') {
      next();
      return;
    }
    const provided =
      req.header('x-api-key') ?? req.header('authorization')?.replace(/^Bearer\s+/i, '');
    if (provided !== key) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  }

  router.use(authMiddleware);

  router.get('/health', (_req, res) => {
    res.json({ status: 'ok', version: '0.1.0', db: dbPath });
  });

  router.post('/ingest', (req, res) => {
    const start = Date.now();
    try {
      const raw = (req.body ?? {}) as Record<string, unknown>;
      const cleaned = cleanHookPayload(raw, config.DISTILL_INGEST_OUTPUT_CAP);
      if (!cleaned) {
        res.json({ accepted: false, dropped: true, ms: Date.now() - start });
        return;
      }
      const project = deriveProject(typeof raw.cwd === 'string' ? raw.cwd : undefined);
      const sessionId = typeof raw.session_id === 'string' ? raw.session_id : null;
      // Dedupe by hash + project + kind within recent events.
      const dup = db
        .prepare(`SELECT id FROM events WHERE project = ? AND kind = ? AND payload LIKE ? LIMIT 1`)
        .get(project, cleaned.kind, `%${cleaned.hash.slice(0, 16)}%`) as { id: number } | undefined;
      if (dup) {
        res.json({ accepted: false, duplicate: true, id: dup.id, ms: Date.now() - start });
        return;
      }
      const info = db
        .prepare(
          `INSERT INTO events (project, session_id, kind, payload, consolidated) VALUES (?, ?, ?, ?, 0)`,
        )
        .run(
          project,
          sessionId,
          cleaned.kind,
          JSON.stringify({ ...cleaned.payload, _hash: cleaned.hash }),
        );
      // Retention: trim oldest beyond cap.
      db.prepare(
        `DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT ?)`,
      ).run(config.DISTILL_EVENT_RETENTION);
      const rawTokens = estimateTokens(JSON.stringify(raw));
      const cleanedTokens = estimateTokens(JSON.stringify(cleaned.payload));
      const savedTokens = Math.max(0, rawTokens - cleanedTokens);
      logTokenLedger(db, {
        project,
        kind: 'capture',
        tokensIn: rawTokens,
        tokensOut: cleanedTokens,
        note: `ingest cleaning (${cleaned.kind})`,
      });
      log('debug', `ingest project=${project} kind=${cleaned.kind} id=${info.lastInsertRowid}`);
      res.json({
        accepted: true,
        id: Number(info.lastInsertRowid),
        ms: Date.now() - start,
        rawTokens,
        cleanedTokens,
        savedTokens,
      });
    } catch (err) {
      log('error', `ingest failed: ${String(err)}`);
      res.status(500).json({ error: String(err), ms: Date.now() - start });
    }
  });

  router.get('/events/pending', (req, res) => {
    const project = req.query.project ? String(req.query.project) : undefined;
    const events = listPendingEvents(db, project).map((row) => {
      let payload: unknown = row.payload;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        payload = row.payload;
      }
      return { ...row, payload };
    });
    res.json({ events });
  });

  router.post('/observe', (req, res) => {
    const body = (req.body ?? {}) as { project?: unknown; eventIds?: unknown; text?: unknown };
    const project = typeof body.project === 'string' ? body.project : '';
    const text = typeof body.text === 'string' ? body.text : '';
    const eventIds = Array.isArray(body.eventIds)
      ? body.eventIds.filter((id): id is number => typeof id === 'number')
      : [];
    if (!project || eventIds.length === 0) {
      res.status(400).json({ error: 'project and eventIds required' });
      return;
    }
    const result = applyObserverText(db, project, eventIds, text);
    res.json(result);
  });

  // The server own the LLM connection; clients only ask it to consolidate.
  let draining = false;

  router.post('/drain', async (_req, res) => {
    if (!llmEnabled(config)) {
      log('debug', 'drain skipped: llm endpoint not configured');
      res.status(503).json({ error: 'llm endpoint not configured' });
      return;
    }
    if (draining) {
      log('debug', 'drain skipped: already running');
      res.status(409).json({ error: 'drain already running' });
      return;
    }
    draining = true;
    log('info', 'drain start');
    try {
      const result = await drainPendingEvents(db, (prompt, timeoutMs) =>
        generateText(prompt, {
          ...config,
          DISTILL_MEM_LLM_TIMEOUT_MS: Math.min(timeoutMs, config.DISTILL_MEM_LLM_TIMEOUT_MS),
        }),
      );
      log(
        'info',
        `drain done projects=${result.projects} events=${result.events} ` +
          `stored=${result.stored} unparsed=${result.unparsed} rejected=${result.rejected}` +
          `${result.timedOut ? ' timedOut' : ''}`,
      );
      res.json(result);
    } catch (err) {
      if (err instanceof LlmUnavailableError) {
        log('error', `drain unavailable: ${String(err)}`);
        res.status(503).json({ error: 'llm endpoint not reachable' });
        return;
      }
      log('error', `drain failed: ${String(err)}`);
      res.status(502).json({ error: String(err) });
    } finally {
      draining = false;
    }
  });

  // Session summaries: the client sends the prompt, the server talks to the LLM.
  router.post('/llm/chat', async (req, res) => {
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
    if (!prompt) {
      res.status(400).json({ error: 'prompt required' });
      return;
    }
    if (!llmEnabled(config)) {
      log('debug', 'llm chat skipped: llm endpoint not configured');
      res.status(503).json({ error: 'llm endpoint not configured' });
      return;
    }
    try {
      log('debug', `llm chat prompt_chars=${prompt.length}`);
      res.json({ text: await generateText(prompt, config) });
    } catch (err) {
      if (err instanceof LlmUnavailableError) {
        log('error', `llm chat unavailable: ${String(err)}`);
        res.status(503).json({ error: 'llm endpoint not reachable' });
        return;
      }
      log('error', `llm chat failed: ${String(err)}`);
      res.status(502).json({ error: String(err) });
    }
  });

  router.get('/context', (req, res) => {
    const project = String(req.query.project ?? 'default');
    const budget = Number(req.query.budget ?? config.DISTILL_DEFAULT_BUDGET);
    const safeBudget = Number.isFinite(budget)
      ? Math.min(Math.max(100, budget), 100000)
      : config.DISTILL_DEFAULT_BUDGET;
    const { markdown, tokens } = buildContextMarkdown(db, project, safeBudget);
    logTokenLedger(db, {
      project,
      kind: 'injection',
      tokensIn: tokens,
      tokensOut: tokens,
      note: 'session-start context',
    });
    res.type('text/markdown').send(markdown);
  });

  router.get('/stats', (req, res) => {
    const project = req.query.project ? String(req.query.project) : undefined;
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
    const dbSzeGB = dbSize / 1024 / 1024 / 1024;
    res.json({
      entities: entityCount,
      observations: obsCount,
      relations: relCount,
      events: eventCount,
      dbSzeGB,
      ledger,
      tokensSaved: savedRow.s,
    });
  });

  return router;
}
