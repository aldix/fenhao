/**
 * The base (reporting) currency: the one every converted figure is in.
 *
 * Stored in `meta` under `base_currency`. A ledger without the key is a TWD
 * ledger -- every ledger made before the setting existed -- so the default
 * keeps their output unchanged. `fx_rates` rows are read with `quote = base`;
 * rates into any other currency are kept but not used.
 *
 * Changing the base on a populated ledger is allowed, but every converted
 * figure in its history needs a rate X -> new base on that date. `rebaseFx`
 * derives those from the rates the ledger already holds (X -> old and
 * new -> old on the same date, so X -> new = (X -> old) / (new -> old)),
 * stored with `source = 'cross:<old>'` so the derivation stays visible
 * (rule 9). Whatever cannot be derived stays missing, and `fxHistoryGaps`
 * (shown on /health) names it: missing is never 1:1 (rule 2).
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { t } from './i18n/index.js';

export const DEFAULT_BASE = 'TWD';
const KEY = 'base_currency';

const stmts = new WeakMap<DB, { get: { get(): unknown } }>();

/** The ledger's base currency (ISO 4217). */
export function baseCurrency(db: DB): string {
  let s = stmts.get(db);
  if (!s) {
    s = { get: db.prepare(`SELECT value FROM meta WHERE key = '${KEY}'`) };
    stmts.set(db, s);
  }
  const row = s.get.get() as { value: string } | undefined;
  return row?.value || DEFAULT_BASE;
}

/** How a base currency is named in running text: 台幣 for TWD (as the UI always said; TWD in English), else its code. */
export function baseName(code: string): string {
  return code === 'TWD' ? t('台幣') : code;
}

export interface BaseChange {
  from: string;
  to: string;
  /** Whether the ledger had accounts or transactions when it changed. */
  populated: boolean;
  /** Cross rates written by `rebaseFx`. */
  derived: number;
  gaps: FxGap[];
}

/**
 * Set the base currency. On a ledger with accounts or transactions this needs
 * `confirm`, and derives cross rates for the new base from the ones already
 * held; the gaps that remain are returned (and stay on /health until filled).
 */
export function setBaseCurrency(db: DB, code: string, opts: { confirm?: boolean } = {}): BaseChange {
  const to = code.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(to)) throw new Error(t('基準幣別要是三個字母的 ISO 4217 代碼，收到「{code}」', { code }));
  const known = db.prepare('SELECT 1 FROM currencies WHERE code = ?').get(to);
  if (!known) throw new Error(t('幣別 {code} 不在這個帳本的幣別表裡', { code: to }));
  const from = baseCurrency(db);
  const populated =
    (db.prepare('SELECT (SELECT COUNT(*) FROM accounts) + (SELECT COUNT(*) FROM transactions) AS n').get() as { n: number }).n > 0;
  if (to === from) return { from, to, populated, derived: 0, gaps: fxHistoryGaps(db) };
  if (populated && !opts.confirm)
    // needsConfirm: callers decide how to ask (the CLI adds its flag) without
    // reading the message, which is translated.
    throw Object.assign(
      new Error(
        t('這個帳本已經有帳戶或交易。改基準幣別（{from} → {to}）後，每個外幣在每個日期都要有對 {to} 的匯率；現有的匯率會交叉換算一次，換不出來的會列在帳本健康度。確定要改請加上確認。', { from, to }),
      ),
      { needsConfirm: true },
    );
  let derived = 0;
  db.transaction(() => {
    db.prepare(`INSERT INTO meta (key, value) VALUES ('${KEY}', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(to);
    derived = rebaseFx(db, from, to);
  })();
  return { from, to, populated, derived, gaps: fxHistoryGaps(db) };
}

/**
 * Write X -> `to` for every date where X -> `from` and `to` -> `from` are both
 * known (and `from` -> `to` itself). Never overwrites a stored rate: a fetched
 * rate beats a derived one. Returns the number of rows written.
 */
export function rebaseFx(db: DB, from: string, to: string): number {
  if (from === to) return 0;
  const anchor = new Map(
    (db.prepare('SELECT date, rate FROM fx_rates WHERE base = ? AND quote = ?').all(to, from) as Array<{ date: string; rate: string }>).map(
      (r) => [r.date, D.parse(r.rate)] as const,
    ),
  );
  if (!anchor.size) return 0;
  const put = db.prepare(
    `INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(date, base, quote) DO NOTHING`,
  );
  const source = `cross:${from}`;
  const one = D.parse('1');
  let n = 0;
  // from -> to is the anchor inverted.
  for (const [date, r] of anchor) if (r !== D.ZERO) n += put.run(date, from, to, D.toString(D.div(one, r), 9), source).changes;
  const rows = db
    .prepare('SELECT date, base, rate FROM fx_rates WHERE quote = ? AND base != ?')
    .all(from, to) as Array<{ date: string; base: string; rate: string }>;
  for (const r of rows) {
    const a = anchor.get(r.date);
    if (!a || a === D.ZERO) continue;
    n += put.run(r.date, r.base, to, D.toString(D.div(D.parse(r.rate), a), 9), source).changes;
  }
  return n;
}

export interface FxGap {
  currency: string;
  /** First date the ledger holds or moves this currency. */
  firstUse: string;
  /** First rate into the base, or null when there is none at all. */
  firstRate: string | null;
}

/**
 * Currencies used in the ledger whose rate history into the base starts more
 * than a month after their first use (or does not exist). Before the first
 * rate the net-worth curve leaves those positions out (counted as
 * unconverted) and per-row conversions (`rateLookup`) borrow the earliest
 * rate, so such a gap makes old figures incomplete or approximate.
 */
export function fxHistoryGaps(db: DB): FxGap[] {
  const base = baseCurrency(db);
  const firstUse = db
    .prepare(
      `SELECT c, MIN(d) AS d FROM (
         SELECT a.currency AS c, MIN(t.date) AS d FROM transactions t JOIN accounts a ON a.id = t.account_id
          WHERE t.bill_id IS NULL GROUP BY a.currency
         UNION ALL
         SELECT a.currency, MIN(t.date) FROM transactions t JOIN accounts a ON a.id = t.to_account_id
          WHERE t.bill_id IS NULL GROUP BY a.currency
         UNION ALL
         SELECT s.currency, MIN(t.date) FROM trades tr JOIN securities s ON s.id = tr.security_id
           JOIN transactions t ON t.id = tr.transaction_id WHERE t.bill_id IS NULL GROUP BY s.currency
         UNION ALL
         SELECT currency, MIN(COALESCE(drawn_date, first_payment_date)) FROM loans GROUP BY currency
       ) WHERE c IS NOT NULL AND d IS NOT NULL AND c != ? GROUP BY c ORDER BY c`,
    )
    .all(base) as Array<{ c: string; d: string }>;
  const firstRate = db.prepare('SELECT MIN(date) AS d FROM fx_rates WHERE base = ? AND quote = ?');
  const out: FxGap[] = [];
  for (const u of firstUse) {
    const r = (firstRate.get(u.c, base) as { d: string | null }).d;
    const grace = new Date(Date.parse(u.d) + 31 * 86400_000).toISOString().slice(0, 10);
    if (!r || r > grace) out.push({ currency: u.c, firstUse: u.d, firstRate: r });
  }
  return out;
}
