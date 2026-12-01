/**
 * The ledger's UI language: `meta.ui_locale` ('zh-TW' | 'en').
 *
 * A ledger without the key is zh-TW -- every ledger made before the setting
 * existed -- so their pages are unchanged. `npm run init -- --locale en` and
 * `npm run demo -- --locale en` set it on a new ledger; /settings changes it
 * (`setLedgerLocale` in init.ts, which also renames the fixed asset classes).
 *
 * The server needs the locale before it has opened the ledger for a request
 * (the login page, a 404, a POST), so `ledgerLocaleAt` reads it from the file
 * and keeps the answer until the file changes, like memo.ts does.
 */
import Database from 'better-sqlite3';
import { statSync } from 'node:fs';
import type { DB } from './db.js';
import { DEFAULT_LOCALE, isLocale, type Locale } from './i18n/index.js';

export const LOCALE_KEY = 'ui_locale';

/** The ledger's UI locale. */
export function ledgerLocale(db: DB): Locale {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(LOCALE_KEY) as { value: string } | undefined;
  return isLocale(row?.value) ? row.value : DEFAULT_LOCALE;
}

let cached: { path: string; stamp: string; locale: Locale } | undefined;

/** Same change detector as memo.ts: the file, and the WAL only when it holds frames. */
function stampOf(path: string): string {
  const s = (p: string) => {
    try {
      const st = statSync(p);
      return st.size ? `${st.size}:${st.mtimeMs}` : '0';
    } catch {
      return '0';
    }
  };
  return `${s(path)}|${s(`${path}-wal`)}`;
}

/**
 * The UI locale of the ledger file at `path`, cached until the file (or its
 * WAL) changes. A missing file, or one without a `meta` table yet, is zh-TW.
 * Opened without running migrations: this only reads one row.
 */
export function ledgerLocaleAt(path: string): Locale {
  const stamp = stampOf(path);
  if (cached && cached.path === path && cached.stamp === stamp) return cached.locale;
  let l: Locale = DEFAULT_LOCALE;
  try {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      l = ledgerLocale(db);
    } finally {
      db.close();
    }
  } catch {
    // No ledger yet, or no meta table: the default.
  }
  cached = { path, stamp, locale: l };
  return l;
}
