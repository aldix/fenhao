/**
 * Outstanding travel reimbursements.
 *
 * Claims are typically filed every month or two, so a month-by-month comparison of
 * flights against reimbursements never lines up -- the only meaningful figure
 * is the running gap. Receipts are matched against expenses oldest-first, and
 * whatever is left is money the company still owes.
 *
 * The claimable pool is flights *and* hotels, not flights alone. A traveller who
 * later gets a company-provided apartment stops booking hotels, but until then
 * the hotels went on the same claim. The pool self-corrects: hotels stop
 * appearing once they stop being booked, so no cut-off date has to be invented.
 *
 * Everything else in the travel tree is personal spending and is never
 * claimable, which is why the pool is an explicit list rather than the whole
 * category tree: the categories with the `reimbursable` role, matched against
 * receipts in the `reimbursement` role (roles.ts).
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { fxTable } from './networth.js';
import { baseCurrency } from './base-currency.js';
import { roleIds, unmappedMessage, isMapped, type Role } from './roles.js';
import { ledgerToday } from './today.js';


export interface ClaimItem {
  id: number;
  date: string;
  account: string;
  currency: string;
  /** Amount in the original currency. */
  amount: D.Dec;
  /** Converted to base, which is what the running match uses. */
  base: D.Dec;
  /** Base-currency portion not yet covered by a reimbursement. */
  outstanding: D.Dec;
  category: string;
  comment: string | null;
}

export interface Reimbursement {
  date: string;
  amount: D.Dec;
  comment: string | null;
}

export interface ClaimStatus {
  claimed: D.Dec;
  spent: D.Dec;
  outstanding: D.Dec;
  items: ClaimItem[];
  receipts: Reimbursement[];
  /** Oldest expense still unreimbursed, and how long it has been waiting. */
  oldest: { date: string; days: number } | null;
  /** Currencies with no rate -- never silently treated as zero. */
  unconverted: string[];
  /**
   * 「未對應」 messages for the roles this needs and nobody assigned. With
   * either missing the figures would be wrong (everything outstanding, or
   * nothing to match), so the page shows these instead.
   */
  unmapped: string[];
}

/**
 * Match receipts to expenses oldest-first.
 *
 * A card refund inside a claimable category (a hotel chargeback) is a
 * negative expense and reduces the pool rather than counting as a receipt --
 * the company never paid it, the hotel did.
 */
export function claimStatus(db: DB, from = '2026-01-01', today?: string): ClaimStatus {
  const now = today ?? ledgerToday();
  const fx = fxTable(db);
  const BASE = baseCurrency(db);
  const unconverted = new Set<string>();
  const conv = (v: D.Dec, cur: string): D.Dec => {
    if (cur === BASE) return v;
    const r = fx.get(cur);
    if (!r) {
      unconverted.add(cur);
      return D.ZERO;
    }
    return D.mul(v, r);
  };

  const unmapped = (['reimbursable', 'reimbursement'] as Role[]).filter((r) => !isMapped(db, r)).map(unmappedMessage);
  const rows = db
    .prepare(
      `SELECT t.id, t.date, t.amount, t.type, t.comment, a.name AS account, a.currency, c.full_name AS category
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         JOIN transaction_splits s ON s.transaction_id = t.id
         JOIN categories c ON c.id = s.category_id
        WHERE s.category_id IN ${roleIds(['reimbursable'])} AND t.bill_id IS NULL AND t.date >= ?
        ORDER BY t.date, t.id`,
    )
    .all(from) as Array<{
    id: number;
    date: string;
    amount: number;
    type: string;
    comment: string | null;
    account: string;
    currency: string;
    category: string;
  }>;

  const items: ClaimItem[] = rows.map((r) => {
    // Expenses are negative, refunds inside the category are positive; flip so
    // a claim is a positive number and a chargeback subtracts from the pool.
    const amount = -D.fromMinor(r.amount);
    const base = conv(amount, r.currency);
    return {
      id: r.id,
      date: r.date,
      account: r.account,
      currency: r.currency,
      amount,
      base,
      outstanding: base,
      category: r.category,
      comment: r.comment,
    };
  });

  const receipts = (
    db
      .prepare(
        `SELECT t.date, t.amount, t.comment FROM transactions t
           JOIN transaction_splits s ON s.transaction_id = t.id
          WHERE s.category_id IN ${roleIds(['reimbursement'])} AND t.bill_id IS NULL AND t.date >= ?
          ORDER BY t.date`,
      )
      .all(from) as Array<{ date: string; amount: number; comment: string | null }>
  ).map((r) => ({ date: r.date, amount: D.fromMinor(r.amount), comment: r.comment }));

  let pool = receipts.reduce((s, r) => s + r.amount, D.ZERO);
  for (const it of items) {
    if (pool <= 0n) break;
    // A refund carries a negative outstanding; it hands money back to the pool.
    if (it.outstanding < 0n) {
      pool -= it.outstanding;
      it.outstanding = D.ZERO;
      continue;
    }
    const take = pool < it.outstanding ? pool : it.outstanding;
    it.outstanding -= take;
    pool -= take;
  }

  const spent = items.reduce((s, i) => s + i.base, D.ZERO);
  const claimed = receipts.reduce((s, r) => s + r.amount, D.ZERO);
  const open = items.filter((i) => i.outstanding > 0n);
  const oldest = open[0]
    ? { date: open[0].date, days: Math.round((Date.parse(now) - Date.parse(open[0].date)) / 86400_000) }
    : null;

  return {
    claimed,
    spent,
    outstanding: open.reduce((s, i) => s + i.outstanding, D.ZERO),
    items,
    receipts,
    oldest,
    unconverted: [...unconverted],
    unmapped,
  };
}
