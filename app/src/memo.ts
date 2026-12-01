/**
 * Results that depend only on the ledger's contents (and the date), kept until the
 * ledger changes.
 *
 * The dashboard recomputed the whole net-worth curve, the allocation and the health
 * checks on every visit -- about a second on a long-kept ledger -- although nothing had
 * changed since the last one. Any write, from this process or another (CLI, backup,
 * an agent), touches the database file or its WAL, so their size and mtime are a
 * complete change detector: no table list to keep in sync, nothing to invalidate by
 * hand. In-memory databases (tests) are never cached.
 *
 * Callers get a structured clone by default, so sorting or editing a result cannot
 * leak into the next caller's copy.
 */
import { statSync } from 'node:fs';
import type { DB } from './db.js';
import { locale } from './i18n/index.js';

const MAX = 64;
const store = new Map<string, unknown>();

function fileStamp(path: string): string {
  const stat = (p: string) => {
    try {
      return statSync(p);
    } catch {
      return null;
    }
  };
  const main = stat(path);
  const wal = stat(`${path}-wal`);
  // An empty or missing WAL means "no frames": the server opens a connection per
  // request, and closing the last one checkpoints and deletes the WAL, so its mere
  // presence changes on every request. Only a WAL holding frames carries changes
  // that are not in the main file yet; once checkpointed they move the main file.
  const frames = wal && wal.size > 0 ? `${wal.size}:${wal.mtimeMs}` : '0';
  return `${main ? `${main.size}:${main.mtimeMs}` : '-'}|${frames}`;
}

/** Whether a database is a file that can be watched this way. */
function cacheable(db: DB): boolean {
  return !db.memory && !!db.name && db.name !== ':memory:';
}

/**
 * `clone: false` hands out the cached object itself -- for results that hold
 * functions (structuredClone refuses those) and that no caller modifies.
 */
export function ledgerMemo<T>(db: DB, key: string, compute: () => T, opts: { clone?: boolean } = {}): T {
  const copy = opts.clone === false ? (v: T) => v : (v: T) => structuredClone(v);
  if (!cacheable(db) || process.env.FENHAO_NO_CACHE === '1') return compute();
  // Results may carry user-facing text (health items, notes, labels), so the UI
  // locale is part of every key: the same ledger in two languages is two results.
  const lk = `${key}\u0000${locale()}`;
  const k = `${db.name}\u0000${lk}\u0000${fileStamp(db.name)}`;
  if (store.has(k)) return copy(store.get(k) as T);
  const value = compute();
  // Stamp again: if the ledger changed while computing, don't keep a result that
  // may mix before and after.
  if (`${db.name}\u0000${lk}\u0000${fileStamp(db.name)}` === k) {
    if (store.size >= MAX) store.delete(store.keys().next().value as string);
    store.set(k, value);
  }
  return copy(value);
}
