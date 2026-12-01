/**
 * Historical mortgage balances, anchored on what the bank actually reported.
 *
 * The outstanding balance the bank reports is often typed into the comment of
 * the mortgage payment (`12,345,678.90`, `12345678`, …). Those are observations,
 * not estimates, and
 * they beat any amortisation schedule reconstructed from a payment amount.
 *
 * Before the earliest observation the balance is walked backwards: each month's
 * recorded principal payment is added back, and each drawdown is removed on its
 * own date. That reaches back to the purchase, which matters because the house is
 * on the balance sheet from then -- carrying the asset without the mortgage that bought it
 * overstated net worth by more than the earlier omission understated it.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { roleIds } from './roles.js';

/** A balance figure typed into a comment, e.g. `12,345,678.90` or `12345678`. */
export function parseBalanceComment(comment: string | null): D.Dec | null {
  if (!comment) return null;
  const m = /(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{7,}(?:\.\d+)?)/.exec(comment.trim());
  if (!m) return null;
  const v = D.parse(m[1]!.replace(/,/g, ''));
  // Mortgage balances here run to eight figures; anything smaller is a note.
  return v >= D.parse('1000000') ? v : null;
}

export interface BalancePoint {
  date: string;
  total: D.Dec;
  observed: boolean;
}

/**
 * Monthly total mortgage balance across every loan account.
 *
 * Per account: observed points are used as-is; gaps before the first observation
 * are reconstructed backwards from principal payments and drawdowns; after the
 * last observation the recorded principal payments carry it forward.
 */
type PerAccount = Map<number, Map<string, { balance: D.Dec; observed: boolean }>>;

/**
 * Each loan account's balance by month, from the figures typed into the
 * principal row's comment after every bank debit.
 *
 * Shared by the net-worth series and by the accounts page: two readings of the
 * same hand-entered observations, and they must not be allowed to drift.
 */
function perAccountBalances(db: DB): PerAccount {
  const accounts = db
    .prepare("SELECT id, name FROM accounts WHERE asset_class = 'loan'")
    .all() as Array<{ id: number; name: string }>;

  // Drawdowns land as income on a *bank* account, so they are found by
  // category (role loan_drawdown) rather than on the loan account itself.
  // This used to be "income over 1,000,000 anywhere under 房子" -- and before
  // that over a still larger threshold, which missed a smaller top-up and left every
  // earlier balance overstated by exactly that amount, enough to put the
  // original mortgage above the purchase price of the house. A role says what
  // the row is, so no threshold has to guess it.
  const drawdowns = (
    db
      .prepare(
        `SELECT t.date, t.amount FROM transactions t
           JOIN transaction_splits s ON s.transaction_id = t.id
          WHERE t.type = 'income' AND t.amount > 0 AND t.bill_id IS NULL
            AND s.category_id IN ${roleIds(['loan_drawdown'])}
          ORDER BY t.date`,
      )
      .all() as Array<{ date: string; amount: number }>
  ).map((r) => ({ date: r.date, amount: D.fromMinor(r.amount) }));

  const perAccount = new Map<number, Map<string, { balance: D.Dec; observed: boolean }>>();

  for (const acc of accounts) {
    const rows = db
      .prepare(
        `SELECT t.date, t.comment,
                COALESCE(SUM(CASE WHEN s.category_id IN ${roleIds(['mortgage_principal'])} THEN -t.amount END), 0) AS principal_minor
           FROM transactions t
           LEFT JOIN transaction_splits s ON s.transaction_id = t.id
          WHERE t.account_id = ? AND t.bill_id IS NULL AND t.type = 'expense'
          GROUP BY t.id ORDER BY t.date`,
      )
      .all(acc.id) as Array<{ date: string; comment: string | null; principal_minor: number }>;
    if (!rows.length) continue;

    const months = new Map<string, { principal: D.Dec; observed: D.Dec | null }>();
    for (const r of rows) {
      const key = r.date.slice(0, 7);
      const e = months.get(key) ?? { principal: D.ZERO, observed: null };
      e.principal += D.fromMinor(r.principal_minor);
      const obs = parseBalanceComment(r.comment);
      if (obs !== null) e.observed = obs;
      months.set(key, e);
    }

    const keys = [...months.keys()].sort();
    const firstObsIdx = keys.findIndex((k) => months.get(k)!.observed !== null);
    const out = new Map<string, { balance: D.Dec; observed: boolean }>();
    if (firstObsIdx === -1) continue;

    // Forward from the first observation.
    let bal = months.get(keys[firstObsIdx]!)!.observed!;
    out.set(keys[firstObsIdx]!, { balance: bal, observed: true });
    for (let i = firstObsIdx + 1; i < keys.length; i++) {
      const m = months.get(keys[i]!)!;
      bal = m.observed ?? bal - m.principal;
      out.set(keys[i]!, { balance: bal, observed: m.observed !== null });
    }

    // Backwards from it: undo each month's principal, and undo any drawdown
    // that happened in that month.
    let back = months.get(keys[firstObsIdx]!)!.observed!;
    for (let i = firstObsIdx - 1; i >= 0; i--) {
      const later = months.get(keys[i + 1]!)!;
      back = back + later.principal;
      // Match on the interval, not the exact month: there may be no payment in
      // the month a top-up is drawn, so an equality test never fires and every
      // earlier balance stays too high by the whole top-up -- which can put the
      // original mortgage above the purchase price of the house.
      for (const d of drawdowns) {
        const m = d.date.slice(0, 7);
        if (m > keys[i]! && m <= keys[i + 1]!) back -= d.amount;
      }
      out.set(keys[i]!, { balance: back > 0n ? back : D.ZERO, observed: false });
    }
    perAccount.set(acc.id, out);
  }
  return perAccount;
}

/**
 * The currency the observed balances are in: the loan accounts' own. Null when
 * loan accounts use more than one currency -- their balances cannot be summed
 * into one series, and callers fall back to the per-loan schedules.
 */
export function mortgageSeriesCurrency(db: DB): string | null {
  const cs = db.prepare("SELECT DISTINCT currency AS c FROM accounts WHERE asset_class = 'loan'").all() as Array<{ c: string }>;
  return cs.length === 1 ? cs[0]!.c : null;
}

export function mortgageBalanceSeries(db: DB): BalancePoint[] {
  const perAccount = perAccountBalances(db);
  const allMonths = [...new Set([...perAccount.values()].flatMap((m) => [...m.keys()]))].sort();

  // Carry each loan forward into months where it has no payment of its own.
  //
  // Loans are paid on different days -- say one on the 11th and another on the
  // 23rd -- so for part of every month only the first has a row. Summing just
  // the accounts present in the month drops the other loan entirely and the
  // debt reads too small by its whole balance: net worth jumps the moment the
  // month's first mortgage payment is posted.
  //
  // A loan with no payment recorded this month has not been repaid; its balance
  // is simply the last one known. Before a loan's first payment it has no entry
  // at all and contributes nothing, which is right -- it did not exist yet.
  const sortedKeys = new Map(
    [...perAccount.entries()].map(([id, m]) => [id, [...m.keys()].sort()] as const),
  );
  return allMonths.map((month) => {
    let total = D.ZERO;
    let observed = false;
    for (const [id, m] of perAccount) {
      const exact = m.get(month);
      if (exact) {
        total += exact.balance;
        // Only a reading taken *this* month counts as observed -- a carried
        // forward figure is an assumption, however good.
        observed ||= exact.observed;
        continue;
      }
      const keys = sortedKeys.get(id)!;
      let prev: string | null = null;
      for (const k of keys) {
        if (k > month) break;
        prev = k;
      }
      if (prev) total += m.get(prev)!.balance;
    }
    return { date: month, total, observed };
  });
}

/** Lookup helper: latest balance at or before a month. */
export function balanceAt(series: BalancePoint[], month: string): BalancePoint | null {
  let found: BalancePoint | null = null;
  for (const p of series) {
    if (p.date > month) break;
    found = p;
  }
  return found;
}

/**
 * Latest known balance per loan account, signed negative -- a liability.
 *
 * The accounts page walked loan accounts through the ledger like any other and
 * got 0.00 for each: the payments net out inside the account, and the debt
 * itself was never a transaction. So the dashboard showed the full mortgage
 * while 帳戶 showed nothing at all. Same override the bonds, policies
 * and pension already use, from the same numbers the net-worth curve reads.
 */
export function mortgageMarks(db: DB): Map<number, D.Dec> {
  const out = new Map<number, D.Dec>();
  for (const [id, months] of perAccountBalances(db)) {
    let last: string | null = null;
    for (const k of [...months.keys()].sort()) last = k;
    if (last) out.set(id, -months.get(last)!.balance);
  }
  return out;
}
