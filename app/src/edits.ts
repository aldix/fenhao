/**
 * Configuration edited in the app: loans, property, policy marks, pension
 * statements, bond terms, structured notes and manual prices.
 *
 * These used to be reachable only through `$LEDGER_HOME/seed/*.json`. The
 * tables they seed into are now also written by forms, so the database is the
 * source of truth and the seed files are an import path (see app/README.md,
 * "Configuration: tables first, seed files as import").
 *
 * The one rule that makes the two coexist is the same one the ledger import
 * follows (rule 6, "re-importing must not overwrite app edits"): **an entity
 * edited or deleted in the app is adopted**, and from then on the seed step
 * skips it. Adoption is recorded per module and entity id in `seed_adopted`:
 *
 *   loans      loans.id         (seeded loans keep id = position in the file + 1)
 *   property   properties.id    (same)
 *   insurance  accounts.id      (all marks of that policy account)
 *   pension    accounts.id      (all statements of that pension account)
 *   bonds      accounts.id      (terms and coupon steps of that bond account)
 *   structured accounts.id      (a structured note's terms and its underlyings)
 *   manual-prices securities.id (every hand-supplied price of that security)
 *
 * Entities created in the app take ids from APP_ID_FLOOR up, so they can never
 * collide with a seeded position, and the seed step never touches them.
 *
 * Also here: the form-value parsers every editor uses, so "a decimal", "a date"
 * and "a rate in percent" mean the same thing on every form, with the same
 * Chinese error messages.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { t } from './i18n/index.js';

export type SeedModule = 'loans' | 'property' | 'insurance' | 'pension' | 'bonds' | 'structured' | 'manual-prices';

/** App-created loans and properties start here (the app's accounts and bills do the same). */
export const APP_ID_FLOOR = 900_000;

export function adopt(db: DB, module: SeedModule, id: number): void {
  db.prepare(
    `INSERT INTO seed_adopted (module, entity_id, adopted_at) VALUES (?, ?, ?)
     ON CONFLICT(module, entity_id) DO NOTHING`,
  ).run(module, id, new Date().toISOString());
}

export function adoptedIds(db: DB, module: SeedModule): Set<number> {
  return new Set(
    (db.prepare('SELECT entity_id AS id FROM seed_adopted WHERE module = ?').all(module) as Array<{ id: number }>).map(
      (r) => r.id,
    ),
  );
}

export function isAdopted(db: DB, module: SeedModule, id: number): boolean {
  return !!db.prepare('SELECT 1 FROM seed_adopted WHERE module = ? AND entity_id = ?').get(module, id);
}

/** Next id for an app-created row: never below APP_ID_FLOOR, never reused. */
export function nextAppId(db: DB, table: 'loans' | 'properties'): number {
  const r = db.prepare(`SELECT MAX(id) AS m FROM ${table} WHERE id >= ?`).get(APP_ID_FLOOR) as { m: number | null };
  return Math.max(APP_ID_FLOOR, (r.m ?? APP_ID_FLOOR - 1) + 1);
}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** What a figure typed into a form says about where it came from, when the user says nothing. */
export function userSource(on = today()): string {
  return t('使用者輸入 {on}', { on });
}

/** The provenance to store: what the user wrote, or `使用者輸入 <today>`. Never empty (rule 9). */
export function sourceOrDefault(raw: string | null | undefined): string {
  const s = (raw ?? '').trim();
  return s || userSource();
}

/** A failed form: the message, shown above the form, which is re-displayed with the input. */
export class FormError extends Error {}

const clean = (raw: string | null | undefined): string => (raw ?? '').trim().replace(/[,\s]/g, '').replace(/，/g, '');

/** A real calendar date, YYYY-MM-DD. */
export function isDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ms = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

export function parseDate(raw: string | null | undefined, label: string): string {
  const s = (raw ?? '').trim();
  if (!s) throw new FormError(t('請填{label}', { label }));
  if (!isDate(s)) throw new FormError(t('{label}「{s}」不是有效的日期（格式 YYYY-MM-DD）', { label, s }));
  return s;
}

export function optionalDate(raw: string | null | undefined, label: string): string | null {
  return (raw ?? '').trim() ? parseDate(raw, label) : null;
}

/** A decimal typed by a person: commas allowed, never through a float. */
export function parseDecimal(
  raw: string | null | undefined,
  label: string,
  opts: { min?: D.Dec; positive?: boolean; allowNegative?: boolean } = {},
): D.Dec {
  const s = clean(raw);
  if (!s) throw new FormError(t('請填{label}', { label }));
  if (!/^-?\d+(\.\d+)?$/.test(s) && !/^-?\.\d+$/.test(s)) throw new FormError(t('{label}「{s}」不是數字', { label, s: (raw ?? '').trim() }));
  const v = D.parse(s);
  if (!opts.allowNegative && v < D.ZERO) throw new FormError(t('{label}不可以是負數', { label }));
  if (opts.positive && v <= D.ZERO) throw new FormError(t('{label}必須大於 0', { label }));
  if (opts.min !== undefined && v < opts.min) throw new FormError(t('{label}不可以小於 {min}', { label, min: D.toString(opts.min, 2) }));
  return v;
}

export function optionalDecimal(
  raw: string | null | undefined,
  label: string,
  opts: Parameters<typeof parseDecimal>[2] = {},
): D.Dec | null {
  return clean(raw) ? parseDecimal(raw, label, opts) : null;
}

/** Money as integer minor units (cents), the way the configuration tables store it. */
export function parseMinor(raw: string | null | undefined, label: string, opts: Parameters<typeof parseDecimal>[2] = {}): number {
  const v = parseDecimal(raw, label, opts);
  const minor = D.toMinor(v);
  if (D.fromMinor(minor) !== v) throw new FormError(t('{label}最多兩位小數', { label }));
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new FormError(t('{label}太大了', { label }));
  return Number(minor);
}

export function parseInteger(raw: string | null | undefined, label: string, min: number, max: number): number {
  const s = clean(raw);
  if (!s) throw new FormError(t('請填{label}', { label }));
  if (!/^\d+$/.test(s)) throw new FormError(t('{label}「{s}」必須是整數', { label, s: (raw ?? '').trim() }));
  const n = Number(s);
  if (n < min || n > max) throw new FormError(t('{label}必須在 {min} 到 {max} 之間', { label, min, max }));
  return n;
}

/**
 * An annual rate typed as a percentage ("2.185", "2.185%") -> the decimal
 * fraction string the engine stores ("0.02185"). Exact: divided by 100 in
 * BigInt, trailing zeros trimmed.
 */
export function parsePercent(raw: string | null | undefined, label: string, max = D.parse('100')): string {
  const s = clean(raw).replace(/%$/, '');
  if (!s) throw new FormError(t('請填{label}', { label }));
  if (!/^\d+(\.\d+)?$/.test(s)) throw new FormError(t('{label}「{s}」不是百分比數字（例如 2.185）', { label, s: (raw ?? '').trim() }));
  const pct = D.parse(s);
  if (pct > max) throw new FormError(t('{label} {s}% 不合理（上限 {max}%）', { label, s, max: D.toString(max, 0) }));
  return trimDec(D.div(pct, D.parse('100')));
}

/** "0.021850000" -> "0.02185"; "1.000000000" -> "1". */
export function trimDec(d: D.Dec): string {
  const s = D.toString(d);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/** A stored decimal fraction shown as a percentage for a form field: "0.02185" -> "2.185". */
export function asPercent(rate: string | null | undefined): string {
  if (rate === null || rate === undefined || rate === '') return '';
  return trimDec(D.mul(D.parse(rate), D.parse('100')));
}

/** Integer minor units shown in a form field without grouping: 1200000000 -> "12000000". */
export function minorField(minor: number | null | undefined): string {
  if (minor === null || minor === undefined) return '';
  return trimDec(D.fromMinor(minor));
}

/** Run a form action, turning a FormError into `{ ok: false, error }`. */
export function attempt<T extends object>(fn: () => T): ({ ok: true } & T) | { ok: false; error: string } {
  try {
    return { ok: true, ...fn() };
  } catch (e) {
    if (e instanceof FormError) return { ok: false, error: e.message };
    throw e;
  }
}
