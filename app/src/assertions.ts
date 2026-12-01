/**
 * Balance assertions: "on this date the bank said this account held this much".
 *
 * Two checks look alike and answer different questions:
 *
 *   - The balance baseline (baseline.ts) freezes what the *ledger* said at a
 *     month-end and asks "did a code change or an edit move history?". It is
 *     the regression test: 程式沒有改壞歷史.
 *   - An assertion is a figure from *outside* the ledger -- a bank statement,
 *     a card bill, an app screenshot -- and asks "does the ledger agree with the
 *     bank?": 帳跟銀行對得上. It is how a missing or doubled entry is found,
 *     and the date range between the last passing and the first failing
 *     assertion is where to look.
 *
 * The balance compared is the ledger balance at the end of the day (entries
 * dated that day included): the same arithmetic as the baseline
 * (`BALANCE_AT_SQL`), in the account's own currency and sign convention -- a
 * card that owes money is negative. For an investment account that is its
 * cash, not the market value of what it holds.
 *
 * Plain Text Accounting calls these balance assertions; the Beancount export
 * already ends with one per account. These are the user's own, kept in the
 * ledger (`balance_assertions`, migration 5), checked by `npm run verify`, the
 * 帳本健康度 page and the MCP `ledger_health` tool.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { BALANCE_AT_SQL } from './baseline.js';
import { FormError, isDate, parseDecimal, sourceOrDefault } from './edits.js';
import { t } from './i18n/index.js';

export interface AssertionCheck {
  id: number;
  accountId: number;
  account: string;
  currency: string;
  assetClass: string;
  date: string;
  expected: D.Dec;
  actual: D.Dec;
  /** actual − expected: positive means the ledger shows more than the bank. */
  delta: D.Dec;
  ok: boolean;
  source: string;
  note: string | null;
  createdAt: string;
  /** The latest passing assertion on the same account before this one: the gap is after it. */
  lastGoodDate: string | null;
}

export interface AssertionSummary {
  checked: number;
  passing: number;
  failing: AssertionCheck[];
  all: AssertionCheck[];
}

/** Every assertion, recomputed against the ledger now. Oldest first per account. */
export function checkAssertions(db: DB, opts: { accountId?: number } = {}): AssertionSummary {
  // One balance query per assertion: the date is the assertion's own.
  const list = db
    .prepare(
      `SELECT b.id, b.account_id, b.date, b.balance, b.source, b.note, b.created_at,
              a.name, a.currency, a.asset_class
         FROM balance_assertions b JOIN accounts a ON a.id = b.account_id
        WHERE (? IS NULL OR b.account_id = ?)
        ORDER BY a.name, b.date`,
    )
    .all(opts.accountId ?? null, opts.accountId ?? null) as Array<{
    id: number;
    account_id: number;
    date: string;
    balance: number;
    source: string;
    note: string | null;
    created_at: string;
    name: string;
    currency: string;
    asset_class: string;
  }>;
  const bal = db.prepare(`SELECT ${BALANCE_AT_SQL} AS minor FROM accounts a WHERE a.id = ?`);
  const out: AssertionCheck[] = [];
  const lastGood = new Map<number, string>();
  for (const r of list) {
    const actual = D.fromMinor((bal.get(r.date, r.date, r.account_id) as { minor: number }).minor);
    const expected = D.fromMinor(r.balance);
    const ok = actual === expected;
    out.push({
      id: r.id,
      accountId: r.account_id,
      account: r.name,
      currency: r.currency,
      assetClass: r.asset_class,
      date: r.date,
      expected,
      actual,
      delta: actual - expected,
      ok,
      source: r.source,
      note: r.note,
      createdAt: r.created_at,
      lastGoodDate: lastGood.get(r.account_id) ?? null,
    });
    if (ok) lastGood.set(r.account_id, r.date);
  }
  const failing = out.filter((a) => !a.ok);
  return { checked: out.length, passing: out.length - failing.length, failing, all: out };
}

/** The ledger balance of one account at the end of `date`. */
export function balanceOn(db: DB, accountId: number, date: string): D.Dec {
  const r = db.prepare(`SELECT ${BALANCE_AT_SQL} AS minor FROM accounts a WHERE a.id = ?`).get(date, date, accountId) as
    | { minor: number }
    | undefined;
  return r ? D.fromMinor(r.minor) : D.ZERO;
}

export interface AssertionInput {
  accountId: number;
  date: string;
  /** As typed: commas allowed, negative for money owed. */
  balance: string;
  source?: string | null;
  note?: string | null;
}

export interface AssertionResult {
  ok: boolean;
  id?: number;
  error?: string;
  /** Whether it holds right now, so the form can say so at once. */
  check?: AssertionCheck;
}

/**
 * Add (or replace: one assertion per account and day) an assertion. Writes no
 * transaction and moves no balance; a failing assertion is recorded as typed --
 * the point is to see the gap, not to refuse it.
 */
export function saveAssertion(db: DB, input: AssertionInput): AssertionResult {
  try {
    const acc = db.prepare('SELECT id FROM accounts WHERE id = ?').get(input.accountId) as { id: number } | undefined;
    if (!acc) throw new FormError(t('找不到這個帳戶'));
    const date = (input.date ?? '').trim();
    if (!isDate(date)) throw new FormError(t('日期「{date}」不是有效的日期（格式 YYYY-MM-DD）', { date }));
    const v = parseDecimal(input.balance, t('對帳單餘額'), { allowNegative: true });
    const minor = D.toMinor(v);
    if (D.fromMinor(minor) !== v) throw new FormError(t('對帳單餘額最多兩位小數'));
    if (minor > BigInt(Number.MAX_SAFE_INTEGER) || -minor > BigInt(Number.MAX_SAFE_INTEGER))
      throw new FormError(t('對帳單餘額太大了'));
    db.prepare(
      `INSERT INTO balance_assertions (account_id, date, balance, source, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, date) DO UPDATE SET balance = excluded.balance, source = excluded.source,
         note = excluded.note, created_at = excluded.created_at`,
    ).run(acc.id, date, Number(minor), sourceOrDefault(input.source), input.note?.trim() || null, new Date().toISOString());
    const id = (db.prepare('SELECT id FROM balance_assertions WHERE account_id = ? AND date = ?').get(acc.id, date) as {
      id: number;
    }).id;
    return { ok: true, id, check: checkAssertions(db, { accountId: acc.id }).all.find((a) => a.id === id) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function deleteAssertion(db: DB, id: number): AssertionResult {
  const r = db.prepare('DELETE FROM balance_assertions WHERE id = ?').run(id);
  return r.changes ? { ok: true, id } : { ok: false, error: t('找不到這筆核對') };
}

/**
 * Where to look for a failing assertion: the account's entries from the last
 * passing assertion (or a month before) to the asserted day, oldest first.
 */
export function gapHref(a: AssertionCheck): string {
  const from = a.lastGoodDate
    ? new Date(Date.parse(a.lastGoodDate) + 86400_000).toISOString().slice(0, 10)
    : new Date(Date.parse(a.date) - 31 * 86400_000).toISOString().slice(0, 10);
  const p = new URLSearchParams({ account: a.account, from, to: a.date, sort: 'date', dir: 'asc' });
  return `/transactions?${p.toString()}`;
}
