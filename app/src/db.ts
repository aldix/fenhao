import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Migration, migrate } from './migrations.js';
import { APP_DIR, REPO_DIR, statePath } from './paths.js';

/** The faithful AceMoney import produced by tools/convert.py (formerly at the repo root). */
export const LEGACY_DB = statePath('acemoney.sqlite', join(REPO_DIR, 'acemoney.sqlite'));
/**
 * The live ledger: `$LEDGER_HOME/ledger.sqlite` (formerly `app/ledger.sqlite`),
 * unless LEDGER_DB says otherwise.
 *
 * The override exists so the demo database can be run against without any risk
 * of the real one being opened by mistake -- and productisation needs it anyway,
 * because one file per user is the simplest form of isolation there is.
 */
export const APP_DB = process.env.LEDGER_DB
  ? process.env.LEDGER_DB
  : statePath('ledger.sqlite', join(APP_DIR, 'ledger.sqlite'));

export type DB = Database.Database;

/** Version of the table layout: the last migration's (migrations.ts). JSON exports carry it. */
export { SCHEMA_VERSION } from './migrations.js';

export interface OpenOptions {
  /** Tests only: a migration list other than MIGRATIONS. */
  migrations?: readonly Migration[];
}

/**
 * Open a ledger and bring its schema up to date (migrations.ts). A database
 * that needs a migration is copied to the backups directory first; if that
 * copy fails, or a migration fails, this throws and the file is left as it was.
 */
export function open(path: string = APP_DB, opts: OpenOptions = {}): DB {
  // A fresh LEDGER_HOME does not exist yet; SQLite will not create the directory.
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    const r = migrate(db, { migrations: opts.migrations });
    // A new, empty file is just created; only say something when a ledger changed.
    // i18n-ignore-next-line
    if (r.backup) console.warn(`資料表已從第 ${r.from} 版升級到第 ${r.to} 版（${path}）；升級前的備份：${r.backup}`);
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

export function openLegacy(): DB {
  const db = new Database(LEGACY_DB, { readonly: true });
  return db;
}

export function getMeta(db: DB, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

export function setMeta(db: DB, key: string, value: string): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}
