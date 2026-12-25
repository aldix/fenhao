/**
 * One box that looks everywhere.
 *
 * `/transactions` already had a search, but it only reached four columns on one
 * table -- comment, account, category, payee -- and only from that page. The
 * things actually hunted for in a ledger are wider than that:
 *
 *   - an amount. Reconciliation usually starts from one: missing bank interest,
 *     a duplicated charge abroad, an adjustment.
 *     Searching text for a number that lives in an integer column found nothing.
 *   - the other side of a transfer. A fund account that is only ever a
 *     to_account made its purchases invisible when searching from the bank's side.
 *   - a security name. The trade rows carry it; the transaction does not.
 *   - a period. 「2026-08」 is how you ask for a month.
 *
 * Results are grouped by what was found rather than merged into one list: an
 * account and a transaction that happen to share a word are different answers to
 * the question, and ranking them against each other would be inventing a
 * relevance that is not there.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { t, tc } from './i18n/index.js';

export interface SearchHit {
  /** Where clicking goes. */
  href: string;
  title: string;
  /** Secondary line: date, account, whatever identifies it. */
  detail: string;
  /** Right-aligned figure, already formatted. Empty when the row has no amount. */
  amount: string;
  /** Signed, for colouring. Null when there is no amount. */
  sign: number | null;
}

export interface SearchGroup {
  key: string;
  label: string;
  hits: SearchHit[];
  /** Total matches, which may exceed hits.length. */
  total: number;
  /** Set when there are more, pointing at the page that lists them all. */
  moreHref?: string;
}

const PER_GROUP = 25;

/** A bare number, with or without separators or a decimal part. */
function asAmountMinor(q: string): number | null {
  const raw = q.replace(/[, ]/g, '');
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;
  return Number(D.toMinor(D.parse(raw)));
}

/** 2026, 2026-08 and 2026-08-15 are all ways of naming a period. */
function asDatePrefix(q: string): string | null {
  return /^\d{4}(-\d{2}(-\d{2})?)?$/.test(q.trim()) ? q.trim() : null;
}

/**
 * The entries a search finds: for the box that looks everywhere, and for the list
 * that its 看全部 opens, so that what was counted is what is listed. SQL over the
 * tables as both of them join them: t, a, ta (the other side of a transfer), c, p, sec.
 */
export function entryMatch(query: string): { sql: string; args: Array<string | number> } {
  const q = query.trim();
  const text = ['t.comment', 'a.name', 'ta.name', 'c.full_name', 'p.name', 'sec.name'];
  const sql = text.map((column) => `${column} LIKE ?`);
  const args: Array<string | number> = text.map(() => `%${q}%`);
  const minor = asAmountMinor(q);
  if (minor !== null) {
    sql.push('ABS(t.amount) = ?', 'ABS(t.transfer_amount) = ?');
    args.push(minor, minor);
  }
  // The start of the date rather than any part of it: '2026-08' should mean
  // August, not "any row whose comment happens to contain 2026-08".
  const datePrefix = asDatePrefix(q);
  if (datePrefix) {
    sql.push('t.date LIKE ?');
    args.push(`${datePrefix}%`);
  }
  return { sql: `(${sql.join(' OR ')})`, args };
}

export function search(db: DB, query: string): SearchGroup[] {
  const q = query.trim();
  if (q.length < 1) return [];
  const like = `%${q}%`;
  const out: SearchGroup[] = [];
  // The full-width space between detail fields; a middle dot in English.
  const sep = t('　');

  // --- 交易 -----------------------------------------------------------------
  const match = entryMatch(q);
  const txFrom = `
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN accounts ta ON ta.id = t.to_account_id
    LEFT JOIN transaction_splits s ON s.transaction_id = t.id
    LEFT JOIN categories c ON c.id = s.category_id
    LEFT JOIN payees p ON p.id = t.payee_id
    LEFT JOIN trades tr ON tr.transaction_id = t.id
    LEFT JOIN securities sec ON sec.id = tr.security_id
   WHERE t.bill_id IS NULL AND ${match.sql}`;
  const txTotal = (
    db.prepare(`SELECT COUNT(DISTINCT t.id) AS n ${txFrom}`).get(...match.args) as { n: number }
  ).n;
  if (txTotal) {
    const rows = db
      .prepare(
        `SELECT DISTINCT t.id, t.date, t.type, t.amount, t.comment,
                a.name AS account, ta.name AS toAccount, c.full_name AS category,
                p.name AS payee, a.currency, sec.name AS security
           ${txFrom}
           ORDER BY t.date DESC, t.id DESC LIMIT ${PER_GROUP}`,
      )
      .all(...match.args) as Array<{
      id: number;
      date: string;
      type: string;
      amount: number;
      comment: string | null;
      account: string;
      toAccount: string | null;
      category: string | null;
      payee: string | null;
      currency: string;
      security: string | null;
    }>;
    out.push({
      key: 'tx',
      label: tc('group', '交易'),
      total: txTotal,
      hits: rows.map((r) => ({
        href: `/new?edit=${r.id}`,
        title: r.comment || r.security || r.category || r.payee || t('（無備註）'),
        detail:
          `${r.date}${sep}${r.account}` +
          (r.toAccount ? ` → ${r.toAccount}` : '') +
          (r.category ? `${sep}${r.category}` : '') +
          (r.payee ? `${sep}${r.payee}` : ''),
        amount: `${D.format(D.fromMinor(Math.abs(r.amount)), 2)} ${r.currency}`,
        sign: r.type === 'income' ? 1 : r.type === 'expense' ? -1 : 0,
      })),
      moreHref: txTotal > PER_GROUP ? `/transactions?q=${encodeURIComponent(q)}` : undefined,
    });
  }

  // --- 帳戶 -----------------------------------------------------------------
  const accounts = db
    .prepare(
      `SELECT id, name, currency, asset_class, is_closed, comment
         FROM accounts WHERE name LIKE ? OR COALESCE(comment, '') LIKE ?
        ORDER BY is_closed, name LIMIT ?`,
    )
    .all(like, like, PER_GROUP) as Array<{
    id: number;
    name: string;
    currency: string;
    asset_class: string;
    is_closed: number;
    comment: string | null;
  }>;
  if (accounts.length) {
    out.push({
      key: 'account',
      label: tc('group', '帳戶'),
      total: accounts.length,
      hits: accounts.map((a) => ({
        href: `/account?id=${a.id}`,
        title: a.name + (a.is_closed ? t('（已關閉）') : ''),
        detail: `${a.asset_class}${sep}${a.currency}` + (a.comment ? `${sep}${a.comment.slice(0, 60)}` : ''),
        amount: '',
        sign: null,
      })),
    });
  }

  // --- 標的 -----------------------------------------------------------------
  const secs = db
    .prepare(`SELECT id, name, currency FROM securities WHERE name LIKE ? ORDER BY name LIMIT ?`)
    .all(like, PER_GROUP) as Array<{ id: number; name: string; currency: string }>;
  if (secs.length) {
    out.push({
      key: 'security',
      label: tc('group', '標的'),
      total: secs.length,
      hits: secs.map((s) => ({
        // The portfolio page anchors each holding by security id.
        href: `/portfolio#px${s.id}`,
        title: s.name,
        detail: s.currency,
        amount: '',
        sign: null,
      })),
    });
  }

  // --- 分類與收付款人 --------------------------------------------------------
  const cats = db
    .prepare(`SELECT id, full_name FROM categories WHERE full_name LIKE ? ORDER BY full_name LIMIT ?`)
    .all(like, PER_GROUP) as Array<{ id: number; full_name: string }>;
  if (cats.length) {
    out.push({
      key: 'category',
      label: tc('group', '分類'),
      total: cats.length,
      hits: cats.map((c) => ({
        href: `/transactions?category=${encodeURIComponent(c.full_name)}`,
        title: c.full_name,
        detail: t('看這個分類的交易'),
        amount: '',
        sign: null,
      })),
    });
  }

  const payees = db
    .prepare(`SELECT id, name FROM payees WHERE name LIKE ? ORDER BY name LIMIT ?`)
    .all(like, PER_GROUP) as Array<{ id: number; name: string }>;
  if (payees.length) {
    out.push({
      key: 'payee',
      label: tc('group', '收付款人'),
      total: payees.length,
      hits: payees.map((p) => ({
        href: `/transactions?q=${encodeURIComponent(p.name)}`,
        title: p.name,
        detail: t('看這個收付款人的交易'),
        amount: '',
        sign: null,
      })),
    });
  }

  // --- 週期收支 --------------------------------------------------------------
  // Matched on the template row, which is where a bill's comment actually lives.
  const bills = db
    .prepare(
      `SELECT b.id, b.next_date, b.frequency, t.comment, t.amount, a.name AS account, a.currency
         FROM bills b JOIN transactions t ON t.bill_id = b.id
         JOIN accounts a ON a.id = t.account_id
        WHERE COALESCE(t.comment, '') LIKE ? OR a.name LIKE ?
        ORDER BY b.next_date LIMIT ?`,
    )
    .all(like, like, PER_GROUP) as Array<{
    id: number;
    next_date: string;
    frequency: string;
    comment: string | null;
    amount: number;
    account: string;
    currency: string;
  }>;
  if (bills.length) {
    out.push({
      key: 'bill',
      label: tc('group', '週期收支'),
      total: bills.length,
      hits: bills.map((b) => ({
        href: `/recurring/edit?id=${b.id}`,
        title: b.comment || b.account,
        detail: t('下次 {date}', { date: b.next_date }) + `${sep}${b.frequency}${sep}${b.account}`,
        amount: `${D.format(D.fromMinor(Math.abs(b.amount)), 0)} ${b.currency}`,
        sign: b.amount < 0 ? -1 : 1,
      })),
    });
  }

  return out;
}
