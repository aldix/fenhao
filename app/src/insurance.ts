/**
 * Policy account values, dated.
 *
 * An investment-linked policy has no ticker and no daily feed: the only marks
 * that exist are the ones on the statement. AceMoney has no way to express
 * that, so a policy's value tends to be maintained as a *single editable
 * expense* -- one row years in the past, its amount overwritten (and its comment
 * set to the statement date) whenever a statement arrives. That keeps the
 * balance right today and puts a cliff into the month of that row, where nothing
 * happened. A policy that pays out monthly does not lose a quarter of its value
 * in one month; it drifts down over a decade while paying out every month.
 *
 * So policies get the same treatment as the house: dated marks, straight-line
 * between them, and the adjustment rows are excluded from the walk. Anything
 * without a mark falls back to its ledger balance, unchanged.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { array, date, dec, int, loadSeed, object, str, type Spec } from './seedfile.js';
import { adopt, adoptedIds, attempt, FormError, parseDate, parseMinor, sourceOrDefault } from './edits.js';
import { attributedRows, distributionsByAccount } from './attribution.js';
import { xirr } from './performance.js';
import { propertyValueAt, type Valuation } from './property.js';
import { t, tc } from './i18n/index.js';

export interface PolicyMark {
  account: string;
  date: string;
  value: string;
  source: string;
}

const INSURANCE_SEED: Spec<{ marks: PolicyMark[]; adjustmentIds: number[] }> = object({
  marks: array(object({ account: str, date: date, value: dec, source: str })),
  adjustmentIds: array(int),
});

/**
 * Policy marks and adjustment rows, from `$LEDGER_HOME/seed/insurance.json`.
 *
 * `marks` are dated account values per policy, as stated by the insurer -- the
 * same treatment as a house: dated points, straight-line between them.
 */
export function loadInsuranceSeed(): { marks: PolicyMark[]; adjustmentIds: number[] } {
  return loadSeed('insurance', INSURANCE_SEED, { marks: [], adjustmentIds: [] });
}

/**
 * Ledger rows that exist only to force an account balance to a valuation.
 *
 * Identified by transaction id because there is no property of the row that
 * marks it: it looks like an ordinary expense. Excluding it is what stops the
 * curve from showing a cliff, and it must also be excluded from any spending
 * report -- a balance adjustment is not something anyone spent.
 */
export function adjustmentIds(): number[] {
  return loadInsuranceSeed().adjustmentIds;
}

/**
 * Seed policy marks from the file (upsert per account and date). A policy
 * account adopted in the app -- any mark added, changed or deleted there -- is
 * skipped entirely.
 */
export function seedInsuranceValuations(db: DB): number {
  const ids = new Map(
    (db.prepare("SELECT id, name FROM accounts WHERE asset_class = 'insurance'").all() as Array<{
      id: number;
      name: string;
    }>).map((a) => [a.name, a.id]),
  );
  const adopted = adoptedIds(db, 'insurance');
  const put = db.prepare(
    `INSERT INTO insurance_valuations (account_id, date, value, source) VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, date) DO UPDATE SET value = excluded.value, source = excluded.source`,
  );
  let n = 0;
  db.transaction(() => {
    for (const m of loadInsuranceSeed().marks) {
      const id = ids.get(m.account);
      if (!id || adopted.has(id)) continue;
      put.run(id, m.date, Number(D.toMinor(D.parse(m.value))), m.source);
      n++;
    }
  })();
  return n;
}

/** A policy account by id, or why it cannot hold marks. */
function policyAccount(db: DB, accountId: number): { id: number; name: string; currency: string } {
  const a = db.prepare('SELECT id, name, currency, asset_class FROM accounts WHERE id = ?').get(accountId) as
    | { id: number; name: string; currency: string; asset_class: string }
    | undefined;
  if (!a) throw new FormError(t('找不到這個帳戶'));
  if (a.asset_class !== 'insurance') throw new FormError(t('「{name}」不是保險類帳戶', { name: a.name }));
  return a;
}

/**
 * Add or replace the policy value stated on one date (a statement, a cash-value
 * table row). The source is required provenance, defaulted to 使用者輸入.
 */
export function savePolicyMark(
  db: DB,
  input: { accountId: number; date?: string | null; value?: string | null; source?: string | null },
): { ok: true } | { ok: false; error: string } {
  return attempt(() => {
    const a = policyAccount(db, input.accountId);
    const date = parseDate(input.date, t('對帳單日期'));
    const value = parseMinor(input.value, t('保單價值'));
    db.transaction(() => {
      db.prepare(
        `INSERT INTO insurance_valuations (account_id, date, value, source) VALUES (?, ?, ?, ?)
         ON CONFLICT(account_id, date) DO UPDATE SET value = excluded.value, source = excluded.source`,
      ).run(a.id, date, value, sourceOrDefault(input.source));
      adopt(db, 'insurance', a.id);
    })();
    return {};
  });
}

export function deletePolicyMark(db: DB, accountId: number, date: string): { ok: boolean; error?: string } {
  const r = db.prepare('DELETE FROM insurance_valuations WHERE account_id = ? AND date = ?').run(accountId, date);
  if (!r.changes) return { ok: false, error: t('找不到這筆保單價值') };
  adopt(db, 'insurance', accountId);
  return { ok: true };
}

export function policyValuations(db: DB, accountId: number): Valuation[] {
  return (
    db
      .prepare('SELECT date, value, source FROM insurance_valuations WHERE account_id = ? ORDER BY date')
      .all(accountId) as Array<{ date: string; value: number; source: string }>
  ).map((r) => ({ date: r.date, value: D.fromMinor(r.value), source: r.source }));
}

export interface PolicyValue {
  accountId: number;
  name: string;
  currency: string;
  value: D.Dec;
  interpolated: boolean;
  basis: string;
  /** Earliest mark -- before this the policy did not exist. */
  from: string;
}

/**
 * Every policy that has marks, valued at `asOf`.
 *
 * Policies with no marks are absent from the result; callers fall back to the
 * ledger balance for those, which is what they did before this existed.
 */
export function policyValues(db: DB, asOf?: string): PolicyValue[] {
  const on = asOf ?? new Date().toISOString().slice(0, 10);
  const out: PolicyValue[] = [];
  for (const a of db
    .prepare(
      `SELECT DISTINCT a.id, a.name, a.currency FROM accounts a
         JOIN insurance_valuations v ON v.account_id = a.id ORDER BY a.id`,
    )
    .all() as Array<{ id: number; name: string; currency: string }>) {
    const vals = policyValuations(db, a.id);
    if (!vals.length) continue;
    if (on < vals[0]!.date) continue;
    const v = propertyValueAt(vals, on);
    if (!v) continue;
    out.push({
      accountId: a.id,
      name: a.name,
      currency: a.currency,
      value: v.value,
      interpolated: v.interpolated,
      basis: v.interpolated
        ? t('兩次對帳單之間，直線內插')
        : ([...vals].reverse().find((x) => x.date <= on)?.source ?? ''),
      from: vals[0]!.date,
    });
  }
  return out;
}

/**
 * Income booked on a policy account always accrues; it is never cash.
 *
 * This started life as a hand-maintained list of accruing policies, which was
 * solving the wrong problem. The ledger already says it, and says it for every
 * policy:
 *
 *   balance = premiums in + income on the account - transfers out
 *
 * That identity holds for every policy that has any income (checked by
 * `checkPolicyIdentity`). If a credit shows up in the balance, it stayed in the
 * policy. When money actually leaves, it leaves as a transfer -- a maturity
 * payout transferred to the bank, say.
 *
 * Treating policy-account income as cash double-counted it against the transfer
 * that paid it out: a 3-year endowment read as 1,300 received on 1,000 of
 * premium when it actually returned 1,150, and a 20-year policy still mid-way
 * through its payment plan, having received nothing, read as money received.
 *
 * The one thing that cannot be inferred: a policy whose distributions land in a
 * *bank* account pays cash. Those come from `attribution.ts`, not here.
 */
export function accruedIncomeSql(): string {
  return "a.asset_class = 'insurance'";
}

export interface IdentityCheck {
  name: string;
  premiums: D.Dec;
  income: D.Dec;
  /** Costs charged inside the policy, negative. */
  expenses: D.Dec;
  transfersOut: D.Dec;
  balance: D.Dec;
  /** premiums + income + expenses - transfersOut - balance. Zero means it holds. */
  gap: D.Dec;
  /** True when the value comes from a dated mark, so the arithmetic need not tie. */
  marked: boolean;
}

/**
 * Verify the identity the accrual rule rests on.
 *
 * If this stops holding for a policy, the rule is no longer safe for it and the
 * XIRR for that policy is wrong -- better to be told than to keep reporting it.
 */
export function checkPolicyIdentity(db: DB): IdentityCheck[] {
  const marked = new Set(
    (db.prepare('SELECT DISTINCT account_id AS id FROM insurance_valuations').all() as Array<{ id: number }>).map(
      (r) => r.id,
    ),
  );
  return (
    db
      // i18n-ignore-start: a SQL comment, not UI text
      .prepare(
        `SELECT a.id, a.name,
                COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                           WHERE t.to_account_id = a.id AND t.bill_id IS NULL), 0) AS prem,
                COALESCE((SELECT SUM(t.amount) FROM transactions t
                           WHERE t.account_id = a.id AND t.type = 'income' AND t.bill_id IS NULL), 0) AS inc,
                -- Investment-linked policies charge the cost of insurance
                -- against the account, booked as an expense (e.g. under
                -- 保險:保費) on the policy account itself. Leaving expenses out of the identity
                -- made a correctly-recorded policy look broken.
                COALESCE((SELECT SUM(t.amount) FROM transactions t
                           WHERE t.account_id = a.id AND t.type = 'expense' AND t.bill_id IS NULL), 0) AS exp,
                COALESCE((SELECT SUM(t.amount) FROM transactions t
                           WHERE t.account_id = a.id AND t.type = 'transfer' AND t.bill_id IS NULL), 0) AS out,
                a.initial_balance
                  + COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END)
                                FROM transactions t WHERE t.account_id = a.id AND t.bill_id IS NULL), 0)
                  + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                               WHERE t.to_account_id = a.id AND t.bill_id IS NULL), 0) AS bal
           FROM accounts a WHERE a.asset_class = 'insurance' ORDER BY a.id`,
      )
      // i18n-ignore-end
      .all() as Array<{ id: number; name: string; prem: number; inc: number; exp: number; out: number; bal: number }>
  ).map((r) => {
    const premiums = D.fromMinor(r.prem);
    const income = D.fromMinor(r.inc);
    const expenses = D.fromMinor(r.exp);
    const transfersOut = D.fromMinor(r.out);
    const balance = D.fromMinor(r.bal);
    return {
      name: r.name,
      premiums,
      income,
      expenses,
      transfersOut,
      balance,
      gap: premiums + income + expenses - transfersOut - balance,
      marked: marked.has(r.id),
    };
  });
}

export interface PolicyPerformance {
  accountId: number;
  name: string;
  currency: string;
  /** Total premiums paid in, positive. */
  premiums: D.Dec;
  /** Cash actually received out of the policy (distributions), positive. */
  received: D.Dec;
  /** Return credited inside the policy and still there, positive. */
  accrued: D.Dec;
  /** Current value: a dated mark if there is one, otherwise the ledger balance. */
  value: D.Dec;
  valueBasis: string;
  /** value + received - premiums. */
  gain: D.Dec;
  /** gain / premiums. Ignores timing entirely. */
  simple: D.Dec;
  /**
   * Money-weighted return. The honest headline: premiums paid over six years
   * are not the same as one lump sum, and a 3.75% credited rate says nothing
   * about what the *investor* earned.
   */
  xirr: number | null;
  firstPremium: string;
  lastPremium: string;
  flows: Array<{ date: string; amount: D.Dec; label: string }>;
}

/**
 * Money-weighted return per policy.
 *
 * The flows are deliberately narrow: premiums out, cash distributions in, and
 * the current value as a closing receipt. Credits that compound inside the
 * policy are *not* flows -- they never left, so they are already inside the
 * closing value and counting them twice would inflate the return.
 *
 * A savings policy that credits, say, 3.75% a year credits it on the accumulated
 * reserve, not on premiums from the day they were paid. An endowment's early
 * years carry the acquisition cost, so the investor's own return is lower than
 * the credited rate -- often by about a percentage point. Reporting 3.75% as the
 * return would be repeating the insurer's framing, not measuring the outcome.
 */
export function policyPerformance(db: DB, asOf?: string): PolicyPerformance[] {
  const on = asOf ?? new Date().toISOString().slice(0, 10);
  const marks = new Map(policyValues(db, on).map((p) => [p.accountId, p]));
  const dist = distributionsByAccount(db);

  const out: PolicyPerformance[] = [];
  for (const a of db
    .prepare("SELECT id, name, currency FROM accounts WHERE asset_class = 'insurance' ORDER BY id")
    .all() as Array<{ id: number; name: string; currency: string }>) {
    const premiums = (
      db
        .prepare(
          `SELECT t.date, t.transfer_amount AS amount FROM transactions t
            WHERE t.to_account_id = ? AND t.bill_id IS NULL AND t.transfer_amount > 0
            ORDER BY t.date`,
        )
        .all(a.id) as Array<{ date: string; amount: number }>
    ).map((r) => ({ date: r.date, amount: D.fromMinor(r.amount) }));
    if (!premiums.length) continue;

    // Maturity and surrender proceeds leave as *transfers*, not income:
    // a policy's maturity payout arrives as transfers back to the bank.
    // Counting only income treated a policy that returned more than its premium
    // as a near-total loss -- a number so wrong it was the reason
    // this was checked at all.
    const returned = (
      db
        .prepare(
          `SELECT t.date, t.amount FROM transactions t
            WHERE t.account_id = ? AND t.type = 'transfer' AND t.bill_id IS NULL
              AND t.amount > 0
            ORDER BY t.date`,
        )
        .all(a.id) as Array<{ date: string; amount: number }>
    ).map((r) => ({ date: r.date, amount: D.fromMinor(r.amount) }));

    // Income booked on the policy account itself. For an accruing policy this
    // is the credited return and stays inside; for anything else it is cash the
    // policy handed over.
    const internal = (
      db
        .prepare(
          `SELECT t.date, t.amount FROM transactions t
            WHERE t.account_id = ? AND t.type = 'income' AND t.bill_id IS NULL
              AND t.id NOT IN (${adjustmentIds().join(',') || '-1'})
            ORDER BY t.date`,
        )
        .all(a.id) as Array<{ date: string; amount: number }>
    ).map((r) => ({ date: r.date, amount: D.fromMinor(r.amount) }));

    const paidOut = dist.get(a.id);

    const mark = marks.get(a.id);
    const value =
      mark?.value ??
      (() => {
        const r = db
          .prepare(
            `SELECT a.initial_balance
                    + COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END)
                                  FROM transactions t WHERE t.account_id = a.id AND t.bill_id IS NULL), 0)
                    + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                                 WHERE t.to_account_id = a.id AND t.bill_id IS NULL), 0) AS minor
               FROM accounts a WHERE a.id = ?`,
          )
          .get(a.id) as { minor: number };
        return D.fromMinor(r.minor);
      })();

    const totalPremiums = D.sum(premiums.map((p) => p.amount));
    // Cash out is transfers plus distributions paid into a bank account.
    // Income on the policy account is never cash -- see accruedIncomeSql.
    const received = D.sum(returned.map((r) => r.amount)) + (paidOut?.total ?? D.ZERO);
    const accrued = D.sum(internal.map((r) => r.amount));

    const flows: PolicyPerformance['flows'] = [
      ...premiums.map((p) => ({ date: p.date, amount: -p.amount, label: tc('flow', '保費') })),
      ...returned.map((r) => ({ date: r.date, amount: r.amount, label: t('解約/到期領回') })),
      // Individual dates matter for the timing, so distributions come from the
      // attribution rows rather than as one lump.
      ...attributedRows(db)
        .filter((r) => r.holdingAccountId === a.id)
        .map((r) => ({ date: r.date, amount: r.amount, label: t('撥回') })),
      // A closed policy has no closing value; adding a zero receipt would just
      // add a meaningless flow.
      ...(value === D.ZERO ? [] : [{ date: on, amount: value, label: t('目前價值') }]),
    ].sort((x, y) => (x.date < y.date ? -1 : 1));

    out.push({
      accountId: a.id,
      name: a.name,
      currency: a.currency,
      premiums: totalPremiums,
      received,
      accrued,
      value,
      valueBasis: mark ? (mark.interpolated ? t('估值內插') : mark.basis) : t('帳戶餘額'),
      gain: value + received - totalPremiums,
      simple: totalPremiums === D.ZERO ? D.ZERO : D.div(value + received - totalPremiums, totalPremiums),
      xirr: xirr(flows.map((f) => ({ date: f.date, amount: Number(D.toString(f.amount, 6)) }))),
      firstPremium: premiums[0]!.date,
      lastPremium: premiums.at(-1)!.date,
      flows,
    });
  }
  return out;
}

/** Account id -> value at `asOf`, for the balance lookups. */
export function policyMarks(db: DB, asOf?: string): Map<number, D.Dec> {
  return new Map(policyValues(db, asOf).map((p) => [p.accountId, p.value]));
}
