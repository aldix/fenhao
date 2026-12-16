/**
 * What each refresh asked for and whether it worked (`quote_runs`), and the rule
 * built on it: an item fetched successfully a few minutes ago is not asked for
 * again. Pressing refresh after one source failed then retries that source only,
 * instead of spending minutes on fifty prices that just arrived.
 */
import type { DB } from './db.js';

/** How long a successful fetch is good for. Counted from the start of the run that made it. */
export const REUSE_MINUTES = 10;

/** `detail` of a successful row: the session was still open, so it is not the day's close. */
export const INTRADAY = 'intraday';

/**
 * `subject` names the place the answer is written to (a security, a bond, a currency
 * pair), not the label or the address asked: going from page A to B and back must find
 * B's run last. `detail` of a successful row is what the answer depended on (the symbol
 * or page, the board's row, the holdings, the days still missing) and what it wrote;
 * the caller compares both with the ledger before reusing anything.
 */
export interface RunLog {
  ranAt: string;
  ok(source: string, subject: string, detail?: string | null): void;
  fail(source: string, subject: string, error: string): void;
  /** The last attempt, if it succeeded within REUSE_MINUTES. Always null when forced. */
  recent(source: string, subject: string): { detail: string | null } | null;
  /** Counts an item left as it is because of `recent`. */
  reuse(): void;
  reused: number;
  /** Rows written by this run: 0 with `reused` > 0 means nothing was requested. */
  written: number;
}

export function runLog(db: DB, force = false): RunLog {
  const ranAt = new Date().toISOString();
  const since = new Date(Date.parse(ranAt) - REUSE_MINUTES * 60_000).toISOString();
  const put = db.prepare('INSERT INTO quote_runs (ran_at, source, subject, ok, detail) VALUES (?, ?, ?, ?, ?)');
  const last = db.prepare(
    `SELECT ok, detail FROM quote_runs WHERE source = ? AND subject = ? AND ran_at >= ? AND ran_at < ?
      ORDER BY ran_at DESC, rowid DESC LIMIT 1`,
  );
  const log: RunLog = {
    ranAt,
    reused: 0,
    written: 0,
    ok(source, subject, detail = null) {
      put.run(ranAt, source, subject, 1, detail);
      log.written++;
    },
    fail(source, subject, error) {
      put.run(ranAt, source, subject, 0, error);
      log.written++;
    },
    recent(source, subject) {
      if (force) return null;
      const r = last.get(source, subject, since, ranAt) as { ok: number; detail: string | null } | undefined;
      return r?.ok ? { detail: r.detail } : null;
    },
    reuse() {
      log.reused++;
    },
  };
  return log;
}
