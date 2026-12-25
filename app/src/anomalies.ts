/**
 * Things in the ledger that are probably wrong, or about to be.
 *
 * Two kinds, both first found by hand:
 *
 *   amount drift      a monthly-distribution fund paid 300.00 instead of 275.00
 *                     -- it raised its payout per unit. The recurring template
 *                     kept saying 275.00, and the 12-month forecast is built
 *                     from it.
 *   possible duplicate a −310 dinner on one card, dated 10-12 and again 10-15.
 *
 * Duplicates are only ever suggested. Two identical charges a day apart are
 * often real (two subway rides, two foreign-fee lines on a statement), so the
 * rule is narrow and every suggestion can be dismissed for good.
 */
import type { DB } from './db.js';
import { getMeta, setMeta } from './db.js';
import * as D from './decimal.js';
import { listBills, saveBill, type Bill } from './recurring.js';
import { t } from './i18n/index.js';
import { ledgerToday } from './today.js';

export interface AmountDrift {
  bill: Bill;
  template: D.Dec;
  last: D.Dec;
  lastDate: string;
  change: D.Dec;
  /** Distribution per unit, before and after, when the bill names its holding. */
  perUnit: { before: D.Dec; after: D.Dec; units: D.Dec } | null;
}

export interface Duplicate {
  a: { id: number; date: string };
  b: { id: number; date: string };
  account: string;
  accountId: number;
  amount: D.Dec;
  comment: string;
  key: string;
}

const DRIFT = D.parse('0.03');

/**
 * Income templates whose latest posting moved away from a stable history.
 *
 * "Stable" matters: an insurance policy's monthly payout can differ every month by design,
 * and flagging it every month would teach the reader to ignore the card. So a
 * drift needs the postings before the latest one to have matched the template.
 */
export function amountDrifts(db: DB): AmountDrift[] {
  const posts = db.prepare(
    `SELECT date, amount FROM transactions WHERE from_bill = ? AND bill_id IS NULL ORDER BY date DESC, id DESC LIMIT 4`,
  );
  const units = db.prepare(
    `SELECT tr.type, tr.quantity FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
      WHERE tr.security_id = ? AND t.bill_id IS NULL AND t.date <= ?`,
  );
  const out: AmountDrift[] = [];
  for (const b of listBills(db)) {
    if (b.type !== 'income' || b.amount <= D.ZERO) continue;
    const ps = (posts.all(b.id) as Array<{ date: string; amount: number }>).map((p) => ({
      date: p.date,
      amount: D.fromMinor(p.amount),
    }));
    if (ps.length < 2) continue;
    const [last, ...earlier] = ps as [{ date: string; amount: D.Dec }, ...Array<{ date: string; amount: D.Dec }>];
    if (last.amount === b.amount) continue;
    if (!earlier.every((p) => p.amount === b.amount)) continue;
    const change = D.div(last.amount - b.amount, b.amount);
    if ((change < D.ZERO ? -change : change) < DRIFT) continue;
    let perUnit: AmountDrift['perUnit'] = null;
    if (b.securityId) {
      let q = D.ZERO;
      for (const r of units.all(b.securityId, last.date) as Array<{ type: string; quantity: string | null }>) {
        if (!r.quantity) continue;
        const v = D.parse(r.quantity);
        if (r.type === 'buy' || r.type === 'add_shares') q += v;
        else if (r.type === 'sell' || r.type === 'remove_shares') q -= v;
      }
      if (q > D.ZERO) perUnit = { before: D.div(b.amount, q), after: D.div(last.amount, q), units: q };
    }
    out.push({ bill: b, template: b.amount, last: last.amount, lastDate: last.date, change, perUnit });
  }
  return out;
}

/** Rewrite the template to the amount that was actually paid. Everything else stays. */
export function adoptLastAmount(db: DB, billId: number): { ok: boolean; error?: string } {
  const d = amountDrifts(db).find((x) => x.bill.id === billId);
  if (!d) return { ok: false, error: t('這筆週期收支沒有偵測到金額變動') };
  const b = d.bill;
  const r = saveBill(db, {
    id: b.id,
    type: b.type,
    accountId: b.accountId,
    amount: D.toString(d.last, 2),
    toAccountId: b.toAccountId,
    transferAmount: b.transferAmount === null ? null : D.toString(b.transferAmount, 2),
    categoryId: b.categoryId,
    payeeId: b.payeeId,
    comment:
      (b.comment ?? '') +
      t('（{month} 起改為 {amount}', { month: d.lastDate.slice(0, 7), amount: D.format(d.last, 2) }) +
      (d.perUnit ? t('，每單位 {before} → {after}', { before: D.toString(d.perUnit.before, 4), after: D.toString(d.perUnit.after, 4) }) : '') +
      t('）'),
    nextDate: b.nextDate,
    frequency: b.frequency,
    automatic: b.automatic,
    securityId: b.securityId,
    numberOfPayments: b.numberOfPayments,
    currency: b.foreign ? b.currency : null,
  });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

function dismissed(db: DB): Set<string> {
  try {
    return new Set(JSON.parse(getMeta(db, 'dismissed_duplicates') ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}

export function dismissDuplicate(db: DB, key: string): void {
  const s = dismissed(db);
  s.add(key);
  setMeta(db, 'dismissed_duplicates', JSON.stringify([...s]));
}

/**
 * Same account, type, amount, destination and comment, at most three days
 * apart, in the last 60 days -- and the combination appears exactly twice in a
 * year either side. The last condition is what keeps a −3 metro fare (dozens a
 * month) and a −100 gym visit out: a habit is not a duplicate. An empty comment is
 * never enough on its own; −40 on a card twice in a week says nothing.
 */
export function possibleDuplicates(db: DB, days = 60): Duplicate[] {
  const skip = dismissed(db);
  const rows = db
    .prepare(
      `SELECT a.id AS aid, a.date AS adate, b.id AS bid, b.date AS bdate, ac.id AS accountId, ac.name AS account,
              a.amount, a.comment
         FROM transactions a
         JOIN transactions b ON b.account_id = a.account_id AND b.type = a.type AND b.amount = a.amount
                            AND COALESCE(b.to_account_id, 0) = COALESCE(a.to_account_id, 0)
                            AND b.id > a.id AND ABS(julianday(b.date) - julianday(a.date)) <= 3
                            AND COALESCE(b.comment, '') = COALESCE(a.comment, '')
         JOIN accounts ac ON ac.id = a.account_id
        WHERE a.bill_id IS NULL AND b.bill_id IS NULL AND a.from_bill IS NULL AND b.from_bill IS NULL
          AND COALESCE(a.comment, '') <> ''
          AND a.date >= date(?, ?)
          AND NOT EXISTS (SELECT 1 FROM trades WHERE transaction_id IN (a.id, b.id))
          AND (SELECT COUNT(*) FROM transactions x
                WHERE x.account_id = a.account_id AND x.amount = a.amount AND x.bill_id IS NULL
                  AND COALESCE(x.comment, '') = COALESCE(a.comment, '')
                  AND x.date BETWEEN date(a.date, '-365 days') AND date(a.date, '+365 days')) = 2
        ORDER BY a.date DESC`,
    )
    .all(ledgerToday(), `-${days} days`) as Array<{
    aid: number;
    adate: string;
    bid: number;
    bdate: string;
    accountId: number;
    account: string;
    amount: number;
    comment: string;
  }>;
  return rows
    .map((r) => ({
      a: { id: r.aid, date: r.adate },
      b: { id: r.bid, date: r.bdate },
      account: r.account,
      accountId: r.accountId,
      amount: D.fromMinor(r.amount),
      comment: r.comment,
      key: `${r.aid}-${r.bid}`,
    }))
    .filter((d) => !skip.has(d.key));
}
