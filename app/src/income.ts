/**
 * Investment income: what has been received, and what is scheduled next.
 *
 * Two very different kinds of forecast live here, and they are deliberately
 * labelled differently rather than blended into one number:
 *
 *   contracted -- bond coupons. The rate, frequency and maturity are known, so
 *                 the dates and amounts are arithmetic, not prediction.
 *   projected  -- fund and equity distributions. Nothing is promised; the only
 *                 honest basis is the trailing twelve months repeating.
 *
 * A step-up note whose coupon schedule is not on file has its forecast repeat
 * the current rate, flagged as such.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { couponDates, creditDate, creditLags } from './coupons.js';
import { DISTRIBUTION_CATEGORY_IDS, attributedIncomeSql, attributedRows } from './attribution.js';
import { NOT_DISTRIBUTION_ROLES, roleIds } from './roles.js';
import { couponSteps, stepRateFor } from './bonds.js';
import { accruedIncomeSql } from './insurance.js';
import { accrual, accrualCoupon } from './rates.js';
import { fxTable, rateLookup } from './networth.js';
import { t, tn } from './i18n/index.js';
import { ledgerToday } from './today.js';

export interface IncomeEvent {
  date: string;
  source: string;
  currency: string;
  amount: D.Dec;
  /** In the base currency at today's rate; null when the currency has no rate (rule 2: never zero). */
  base: D.Dec | null;
  basis: 'contracted' | 'projected';
  /**
   * False when the money is credited inside the product instead of arriving in
   * a spendable account -- a savings policy's annual 3.75% compounds in the policy.
   * It is still return; it is not cash this year.
   */
  cash: boolean;
  caveat?: string;
  /** A step-up coupon: the rate changes later. Readers test this, not the translated caveat. */
  stepUp?: boolean;
  /** How the shown date relates to the contractual one. Bonds only. */
  lagNote?: string;
  /** A bond coupon and the bond's account: `source` is a display name, this is what identifies it. */
  bondAccountId?: number;
}

export interface IncomeHistoryRow {
  period: string;
  currency: string;
  amount: D.Dec;
  /** Null when the currency has no rate: the period total is then incomplete, not smaller. */
  base: D.Dec | null;
}

function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const t = y * 12 + (m - 1) + n;
  const yy = Math.floor(t / 12);
  const mm = (t % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/**
 * An `income` row is only investment income if it is not a disposal.
 *
 * AceMoney records a stock sale as income on the holding account, so a naive
 * sum counts a stock's sale proceeds as that month's dividend and inflates the
 * month several-fold. Coupons and fund distributions have no `sell` trade
 * attached; sales always do, and accounts kept as free-text narrative spell it
 * out in the comment (「賣 1000股 *100= 100000」).
 */
/**
 * The one definition of "this is an investment distribution".
 *
 * Exported because it was not, and the app grew a second one. `performance.ts`
 * counted income on holding accounts plus the attributed rows; this counted the
 * same thing a different way; the report card counted a third. They agreed on most
 * rows and disagreed on dozens -- all of them wrong here, from a stale copy of the
 * attribution rules. A rule this fiddly can only exist once.
 */
export function investmentIncomeSql(db: DB): string {
  return INVESTMENT_INCOME(db);
}

/** Income that is never a distribution: salary and trading income (roles.ts). */
export const NOT_DISTRIBUTION_IDS = roleIds(NOT_DISTRIBUTION_ROLES);

// i18n-ignore: 賣 matches imported AceMoney sale memos (data, not UI)
const INVESTMENT_INCOME = (db: DB) => `
  t.type = 'income' AND t.bill_id IS NULL AND t.amount > 0
  AND NOT EXISTS (SELECT 1 FROM trades tr WHERE tr.transaction_id = t.id AND tr.type = 'sell')
  AND COALESCE(t.comment, '') NOT LIKE '%賣%'
  -- Salary is not a distribution (role salary). Employee-grant accounts may
  -- book their proceeds as income categorised as a bonus -- the grant being
  -- recognised as compensation, not the holding paying anything out. Without
  -- this, rows whose amounts are really grant proceeds read as large dividends
  -- on a holding that has paid almost nothing in its life.
  -- Trading income (role trading_income) is deliberately distinct from
  -- dividends in the category tree -- such a row may carry a comment like
  -- 「(42.7 + 50.5) - 36 * 2」, which is a profit calculation.
  AND NOT EXISTS (
    SELECT 1 FROM transaction_splits xps
     WHERE xps.transaction_id = t.id
       AND xps.category_id IN ${NOT_DISTRIBUTION_IDS}
  )
  AND (
    -- 'pension' is deliberately absent. A 勞退 account's income row is typically
    -- a manual note of the employer's cumulative contributions (a comment like
    -- 「累積到某年某月」) -- principal, not a distribution, and it can read as
    -- one of the largest dividends in a ledger. The fund's actual return is
    -- knowable only from the 勞保局 statement, which pension.ts owns; nothing is paid out until retirement, so it has no place in a
    -- distribution calendar either. (No backticks in here: this is inside a
    -- template literal, and one would end the string.)
    a.asset_class IN ('equity', 'fund', 'bond', 'structured', 'insurance', 'rosca')
    -- Monthly fund distributions paid into a bank account with no category and
    -- no comment; identified by AceMoney's own dividend tag in attribution.ts.
    OR (${attributedIncomeSql(db)})
    -- The user's own filing, taken at face value. Categories with a
    -- distribution role mean "a holding paid this out" and nothing else does;
    -- bank interest, card rewards, fee rebates, lottery wins and loans often sit
    -- under the same parent and are not distributions.
    --
    -- This is what catches a dividend paid into a bank that no rule knows about:
    -- stock dividends that land in a bank account with the stock name in the
    -- comment and the right category would otherwise be counted nowhere.
    OR EXISTS (
      SELECT 1 FROM transaction_splits ds
       WHERE ds.transaction_id = t.id
         AND ds.category_id IN ${DISTRIBUTION_CATEGORY_IDS}
    )
  )
`;

export function incomeHistory(db: DB, months = 24): IncomeHistoryRow[] {
  // Converted at each payment's own date, not today's. This history runs back to
  // 2009: a 2012 USD dividend restated at the 2026 rate is a number about the
  // exchange rate, not about the dividend -- the same reason `report.ts` does it
  // this way, and the reason the two pages used to disagree by thousands a
  // month on the identical set of rows.
  const rate = rateLookup(db);
  const rows = db
    .prepare(
      `SELECT t.date, substr(t.date, 1, 7) AS period, a.currency, SUM(t.amount) AS minor
         FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE ${INVESTMENT_INCOME(db)}
        GROUP BY t.id ORDER BY 1 DESC`,
    )
    .all() as Array<{ date: string; period: string; currency: string; minor: number }>;
  const periods = [...new Set(rows.map((r) => r.period))].slice(0, months);
  const keep = new Set(periods);
  const by = new Map<string, IncomeHistoryRow>();
  for (const r of rows) {
    if (!keep.has(r.period)) continue;
    const k = `${r.period}|${r.currency}`;
    const amount = D.fromMinor(r.minor);
    const rr = rate(r.currency, r.date);
    const e: IncomeHistoryRow = by.get(k) ?? { period: r.period, currency: r.currency, amount: D.ZERO, base: D.ZERO };
    e.amount += amount;
    e.base = rr === null || e.base === null ? null : e.base + D.mul(amount, rr);
    by.set(k, e);
  }
  return [...by.values()].sort((a, b) => (a.period < b.period ? 1 : -1));
}

export interface ReceivedRow {
  id: number;
  date: string;
  accountId: number;
  account: string;
  currency: string;
  amount: D.Dec;
  /** Converted at the payment's own date; null when no rate exists (left out of totals, reported). */
  base: D.Dec | null;
  /** What paid it: the holding account, or the attributed holding for a row paid into a bank. */
  holding: string;
  holdingAccountId: number | null;
  comment: string | null;
}

/**
 * The rows behind 「過去 12 個月實收」, one per payment. Same filter, same
 * periods (the newest `months` months that had any income) and same per-date
 * conversion as `incomeHistory`, so the list always adds up to the tile.
 */
export function incomeReceived(
  db: DB,
  months = 12,
): { periods: string[]; rows: ReceivedRow[]; unconverted: string[] } {
  const rate = rateLookup(db);
  const all = db
    .prepare(
      `SELECT t.id, t.date, substr(t.date, 1, 7) AS period, a.id AS accountId, a.name AS account,
              a.currency, a.asset_class, t.amount AS minor, t.comment
         FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE ${INVESTMENT_INCOME(db)}
        GROUP BY t.id ORDER BY t.date DESC, t.id DESC`,
    )
    .all() as Array<{
    id: number;
    date: string;
    period: string;
    accountId: number;
    account: string;
    currency: string;
    asset_class: string;
    minor: number;
    comment: string | null;
  }>;
  const periods = [...new Set(all.map((r) => r.period))].slice(0, months);
  const keep = new Set(periods);
  const owner = new Map(attributedRows(db).map((a) => [a.transactionId, a]));
  const accountByName = new Map(
    (db.prepare('SELECT id, name FROM accounts').all() as Array<{ id: number; name: string }>).map((a) => [a.name, a.id]),
  );
  const rows = all
    .filter((r) => keep.has(r.period))
    .map((r) => {
      const amount = D.fromMinor(r.minor);
      const rr = rate(r.currency, r.date);
      const a = r.asset_class === 'cash' ? owner.get(r.id) : undefined;
      const holding = a?.holding ?? r.account;
      return {
        id: r.id,
        date: r.date,
        accountId: r.accountId,
        account: r.account,
        currency: r.currency,
        amount,
        base: rr === null ? null : D.mul(amount, rr),
        holding,
        holdingAccountId: a ? (a.holdingAccountId ?? accountByName.get(holding) ?? null) : r.accountId,
        comment: r.comment,
      };
    });
  const unconverted = [...new Set(rows.filter((r) => r.base === null).map((r) => r.currency))];
  return { periods, rows, unconverted };
}

/** The forecast's coupons for each bond account, by `bondAccountId`, never by name. */
export function bondCouponForecast(events: IncomeEvent[]): Map<number, { total: D.Dec; payments: IncomeEvent[] }> {
  const out = new Map<number, { total: D.Dec; payments: IncomeEvent[] }>();
  for (const e of events) {
    if (e.bondAccountId === undefined) continue;
    const r = out.get(e.bondAccountId) ?? { total: D.ZERO, payments: [] };
    r.total += e.amount;
    r.payments.push(e);
    out.set(e.bondAccountId, r);
  }
  return out;
}

export function incomeForecast(db: DB, months = 12): IncomeEvent[] {
  const today = ledgerToday();
  const lags = creditLags(db);
  const horizon = addMonths(today, months);
  const fx = fxTable(db);
  const events: IncomeEvent[] = [];
  const conv = (v: D.Dec, cur: string): D.Dec | null => {
    const r = fx.get(cur);
    return r ? D.mul(v, r) : null;
  };

  // Contracted: bond coupons.
  const allSteps = couponSteps(db);
  for (const b of db
    .prepare(
      `SELECT b.account_id, a.name, a.currency, b.face_value, b.coupon_rate, b.coupon_frequency,
              b.maturity_date, b.coupon_stepped, b.note
         FROM bond_terms b JOIN accounts a ON a.id = b.account_id WHERE b.coupon_rate IS NOT NULL`,
    )
    .all() as Array<{
    account_id: number;
    name: string;
    currency: string;
    face_value: number;
    coupon_rate: string;
    coupon_frequency: number;
    maturity_date: string | null;
    coupon_stepped: number;
    note: string | null;
  }>) {
    const face = D.fromMinor(b.face_value);
    const freq = D.parse(String(b.coupon_frequency));
    const flat = D.div(D.mul(face, D.parse(b.coupon_rate)), freq);
    const steps = allSteps.get(b.account_id) ?? [];
    if (b.maturity_date) {
      // A known maturity fixes the *dates*, not the *rate*. Those are separate
      // facts and can arrive separately: a bank may report the maturity first
      // and the prospectus with the actual rates only afterwards. While the
      // rates were missing this had to read as an estimate, or a guess would
      // have been promoted to a promise the day the date landed.
      //
      // With a schedule in hand the coupons are contracted again -- but only as
      // far as the issuer's call: a callable step-down note may be bought back at
      // par on each call date, which is typically exactly when the rate drops. So the far end of this stream is a right they hold, not a
      // certainty, and the caveat says so rather than disappearing.
      const stepped = b.coupon_stepped === 1;
      const known = stepped && steps.length > 0;
      // The schedule is generated a fortnight early and then shifted, because a
      // coupon contractually due just before `today` may still be on its way --
      // dropping it would hide money that is about to arrive.
      const lag = lags.get(b.account_id);
      for (const due of couponDates(b.maturity_date, b.coupon_frequency, addMonths(today, -1), horizon)) {
        const date = creditDate(due, lag);
        if (date < today || date > horizon) continue;
        const per = known
          ? D.div(D.mul(face, stepRateFor(steps, date, b.coupon_frequency, D.parse(b.coupon_rate))), freq)
          : flat;
        // The contractual date is not the credit date: custodians commonly credit
        // a coupon some days after its scheduled day. So the date shown is the
        // observed one and the contractual day is stated next to it, rather than
        // printing a day that is usually wrong.
        const lagNote = lag
          ? t('契約付息日 {due}，這檔歷史上晚 {days} 天', { due, days: lag.min === lag.max ? `${lag.min}` : `${lag.min}~${lag.max}` }) +
            tn('（{n} 次觀測，取中位 {median}）', lag.n, { median: String(lag.median) })
          : t('契約付息日 {due}，這檔還沒有入帳紀錄，先以次一營業日估', { due });
        events.push({
          date,
          source: b.name,
          bondAccountId: b.account_id,
          currency: b.currency,
          amount: per,
          base: conv(per, b.currency),
          basis: stepped && !known ? 'projected' : 'contracted',
          cash: true,
          lagNote,
          ...(stepped
            ? {
                stepUp: true,
                caveat: known
                  ? t('步階票息，利率依說明書排程；發行機構可能在贖回日按面額提前買回')
                  : t('步階票息，後續各階段利率未知，按現行利率推估'),
              }
            : {}),
        });
      }
    } else {
      const per = flat;
      // No maturity known: fall back to the observed cadence from the ledger.
      const last = db
        .prepare(
          `SELECT MAX(t.date) AS d FROM transactions t JOIN accounts a ON a.id = t.account_id
            WHERE a.name = ? AND ${INVESTMENT_INCOME(db)}`,
        )
        .get(b.name) as { d: string | null };
      if (last.d) {
        const step = Math.round(12 / b.coupon_frequency);
        for (let k = 1; ; k++) {
          const date = addMonths(last.d, step * k);
          if (date > horizon) break;
          events.push({
            date,
            source: b.name,
            bondAccountId: b.account_id,
            currency: b.currency,
            amount: per,
            base: conv(per, b.currency),
            basis: 'projected',
            cash: true,
            stepUp: true,
            caveat: t('步階票息，後續各階段利率未知，按現行利率推估'),
          });
        }
      }
    }
  }

  // Structured products. An FCN can knock out on any daily observation, which
  // ends the coupon stream, so only the next scheduled payment is forecast --
  // projecting all twelve would quietly assume it never exits.
  for (const sp of db
    .prepare(
      `SELECT a.name, a.currency, s.notional, s.coupon_rate, s.coupon_frequency, s.kind,
              s.first_coupon_date, s.maturity_date, s.coupon_conditional,
              s.accrual_series, s.accrual_strike
         FROM structured_products s JOIN accounts a ON a.id = s.account_id
        WHERE s.coupon_rate IS NOT NULL AND s.coupon_frequency IS NOT NULL
          -- An early-exited product still has a future maturity_date on paper, so
          -- without this the forecast keeps projecting coupons that will never
          -- arrive. A note that exited in one month was still showing next month's coupon.
          -- Same filter coupons.ts already applies to bonds.
          AND a.is_closed = 0`,
    )
    .all() as Array<{
    name: string;
    currency: string;
    notional: number;
    coupon_rate: string;
    coupon_frequency: number;
    kind: string;
    first_coupon_date: string | null;
    maturity_date: string | null;
    coupon_conditional: number;
    accrual_series: string | null;
    accrual_strike: string | null;
  }>) {
    const cap = D.div(D.mul(D.fromMinor(sp.notional), D.parse(sp.coupon_rate)), D.parse(String(sp.coupon_frequency)));
    const step = Math.round(12 / sp.coupon_frequency);
    const anchor = sp.first_coupon_date;
    if (!anchor) continue;

    // A range accrual's headline rate is a ceiling it only reaches if the
    // reference rate never leaves the range. Forecasting the ceiling would
    // overstate such a note badly, so the forecast uses the hit rate
    // measured so far this period.
    let per = cap;
    let accrualNote: string | null = null;
    if (sp.kind === 'range_accrual' && sp.accrual_strike) {
      const a = accrual(db, {
        series: sp.accrual_series ?? undefined,
        strike: sp.accrual_strike,
        firstCoupon: anchor,
        frequency: sp.coupon_frequency,
      });
      const c = accrualCoupon(cap, a);
      // No resolved day yet: the forecast keeps the cap it always used, and the note says 0 of 0.
      per = c.likely ?? cap;
      accrualNote =
        t('區間累息：本期已確定 {days} 天中 {accruing} 天計息，按此比例推估。可能落在 {min}–{max} {currency}', {
          days: a.observedDays + a.estimatedDays,
          accruing: a.accruingDays,
          min: D.format(c.min, 0),
          max: D.format(c.max, 0),
          currency: sp.currency,
        });
    }
    // How many periods are left at all, so the row can say what it is leaving out.
    let remaining = 0;
    for (let k = 0; k < 600; k++) {
      const d = addMonths(anchor, step * k);
      if (d <= today) continue;
      if (sp.maturity_date && d > sp.maturity_date) break;
      remaining++;
    }
    for (let k = 0; k < 60; k++) {
      const date = addMonths(anchor, step * k);
      if (date <= today) continue;
      if (sp.maturity_date && date > sp.maturity_date) break;
      if (date > horizon) break;
      events.push({
        date,
        source: sp.name,
        currency: sp.currency,
        amount: per,
        base: conv(per, sp.currency),
        basis: sp.coupon_conditional ? 'projected' : 'contracted',
        cash: true,
        // Say that the rest are missing. A monthly FCN appearing once in a
        // twelve-month calendar reads as a bug unless the page admits the cap --
        // silent truncation looks identical to "this is everything".
        caveat:
          (accrualNote ?? t('固定配息，但可能提前出場而終止')) +
          (remaining > 1
            ? tn('。只列下一期，這檔到到期前還有 {n} 期 —— ', remaining - 1) +
              // Two products, two reasons. A range accrual's later periods cannot
              // be estimated at all (no rate history yet); an FCN's can, but every
              // observation day may end the series -- some end on the first.
              (sp.kind === 'range_accrual'
                ? t('後面幾期要看利率走勢，現在沒有可推的依據')
                : t('每個觀察日都可能提前出場（有的在首日就出場），全列出來會高估'))
            : ''),
      });
      // One payment only: an FCN can be called away at any observation, and a
      // range accrual's later periods have no rate history to accrue from.
      break;
    }
  }

  // A rosca pays out once per cycle, not monthly. The comment on each payment
  // carries the position -- 「13/15期」 -- which is the only place the cycle
  // length is recorded, so the payout date is derived from it rather than from
  // the trailing twelve months (which would spread one 100,000 payout across
  // every month and be wrong twelve times over).
  for (const r of db
    .prepare(
      // i18n-ignore: 期 matches the rosca memo (data)
      `SELECT a.id, a.name, a.currency, t.date, t.comment, t.transfer_amount AS amount
         FROM transactions t JOIN accounts a ON a.id = t.to_account_id
        WHERE a.asset_class = 'rosca' AND t.bill_id IS NULL
          AND t.comment LIKE '%期%'
        ORDER BY t.date DESC LIMIT 1`,
    )
    .all() as Array<{ id: number; name: string; currency: string; date: string; comment: string; amount: number }>) {
    const m = /(\d+)\s*\/\s*(\d+)\s*期/.exec(r.comment);
    if (!m) continue;
    const [paid, total] = [Number(m[1]), Number(m[2])];
    const left = total - paid;
    if (left < 0) continue;
    // The pot is every member's contribution for the full cycle. Taking the
    // last slot means collecting it once the final payment is made.
    const per = D.fromMinor(r.amount);
    const pot = D.mul(per, D.parse(String(total)));
    const date = addMonths(r.date, left + 1);
    if (date > today && date <= horizon) {
      events.push({
        date,
        source: r.name,
        currency: r.currency,
        amount: pot,
        base: conv(pot, r.currency),
        basis: 'projected',
        cash: true,
        caveat: tn('目前 {paid}/{total} 期，還要繳 {n} 期。領標金額為 {total} × {per}，未計標金', left, { paid, total, per: D.format(per, 0) }),
      });
    }
  }

  // Projected: funds and equities, from the trailing twelve months.
  //
  // Anything already forecast from its own terms is excluded, or it is counted
  // twice. An FCN showed four coupons instead of the one the FCN rule emits,
  // because its three previous coupons were still in the trailing window and got
  // projected forward on top -- four times the right figure.
  const termedAccounts = new Set(
    (
      db
        .prepare(
          `SELECT a.name FROM bond_terms b JOIN accounts a ON a.id = b.account_id
            UNION SELECT a.name FROM structured_products s JOIN accounts a ON a.id = s.account_id
            UNION SELECT name FROM accounts WHERE asset_class = 'rosca'`,
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name),
  );
  const cutoff = addMonths(today, -12);
  // transactionId -> the holding that actually paid it, for the rows where the
  // receiving account is a bank rather than the product.
  const attributed = new Map(attributedRows(db).map((r) => [r.transactionId, r]));

  // Only what is still held can pay again. Repeating last year's receipts
  // without asking kept stocks already sold in next year's calendar, and funds
  // already redeemed paying every month: their distributions land in a bank
  // account, which is open, so the closed-account filter below never saw them.
  //
  // Held is decided by shares, summed in decimal: a full redemption leaves
  // residues like -2e-9 units, and a float compare against zero calls that held.
  const bySecurity = new Map<number, D.Dec>();
  const byAccount = new Map<number, Map<number, D.Dec>>();
  for (const q of db
    .prepare(
      `SELECT t.account_id, tr.security_id, tr.type, tr.quantity
         FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
        WHERE t.bill_id IS NULL AND tr.type IN ('buy', 'sell', 'add_shares', 'remove_shares')`,
    )
    .all() as Array<{ account_id: number; security_id: number; type: string; quantity: string | null }>) {
    const n = D.parse(q.quantity ?? '0');
    const signed = q.type === 'buy' || q.type === 'add_shares' ? n : -n;
    bySecurity.set(q.security_id, (bySecurity.get(q.security_id) ?? D.ZERO) + signed);
    const acc = byAccount.get(q.account_id) ?? new Map<number, D.Dec>();
    acc.set(q.security_id, (acc.get(q.security_id) ?? D.ZERO) + signed);
    byAccount.set(q.account_id, acc);
  }
  const dust = D.parse('0.000001');
  const holds = (q: D.Dec | undefined) => q !== undefined && q > dust;
  // By account, not by the dividend's own security: a dividend trade can name
  // an old listing that was replaced by a new code -- the holding continued under a new line.
  const accountHolds = (id: number) => [...(byAccount.get(id)?.values() ?? [])].some(holds);

  for (const r of db
    .prepare(
      `SELECT t.id, a.id AS account_id, a.asset_class AS cls, a.name, a.currency, t.date, t.amount,
              CASE WHEN ${accruedIncomeSql()} THEN 1 ELSE 0 END AS accrued
         FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE ${INVESTMENT_INCOME(db)} AND a.is_closed = 0
          AND t.date > ? AND t.date <= ?
          AND (a.asset_class IN ('fund', 'equity', 'structured', 'rosca', 'insurance')
               OR (${attributedIncomeSql(db)}))
        ORDER BY t.date`,
    )
    .all(cutoff, today) as Array<{
    id: number;
    account_id: number;
    cls: string;
    name: string;
    currency: string;
    date: string;
    amount: number;
    accrued: number;
  }>) {
    if (termedAccounts.has(r.name)) continue;
    const attr = attributed.get(r.id);
    const gone = attr
      ? attr.securityId !== null && !holds(bySecurity.get(attr.securityId))
      : (r.cls === 'equity' || r.cls === 'fund') && !accountHolds(r.account_id);
    if (gone) continue;
    // Label by what pays, not by what receives.
    //
    // A monthly fund distribution lands in a bank account with no comment and no
    // category, and attribution.ts recovers the owner from the account plus the
    // within-month ordering -- dozens of payments for a single fund.
    // This forecast then threw that away and filed them under the bank account,
    // so looking for the fund in the calendar found nothing while the money was
    // sitting there under the bank's name.
    const holding = attr?.holding;
    events.push({
      date: addMonths(r.date, 12),
      source: holding ?? r.name,
      currency: r.currency,
      amount: D.fromMinor(r.amount),
      base: conv(D.fromMinor(r.amount), r.currency),
      basis: 'projected',
      cash: !r.accrued,
      caveat:
        (r.accrued
          ? t('複利計入保單，不出金 —— 是報酬但今年拿不到現金')
          : t('依過去 12 個月的實際配息推估，非承諾')) +
        (holding && holding !== r.name ? t('。配息發到 {name}，不經過基金帳戶', { name: r.name }) : ''),
    });
  }

  return events.filter((e) => e.date > today && e.date <= horizon).sort((a, b) => (a.date < b.date ? -1 : 1));
}

export function forecastByMonth(events: IncomeEvent[]): Array<{
  month: string;
  contracted: D.Dec;
  projected: D.Dec;
  total: D.Dec;
  /** Of `total`, the part that arrives as spendable cash. */
  cash: D.Dec;
  /** Currencies of events left out of this month's figures for want of a rate. */
  unconverted: string[];
}> {
  const m = new Map<string, { contracted: D.Dec; projected: D.Dec; cash: D.Dec; unconverted: string[] }>();
  for (const e of events) {
    const k = e.date.slice(0, 7);
    const cur = m.get(k) ?? { contracted: D.ZERO, projected: D.ZERO, cash: D.ZERO, unconverted: [] };
    m.set(k, cur);
    if (e.base === null) {
      if (!cur.unconverted.includes(e.currency)) cur.unconverted.push(e.currency);
      continue;
    }
    if (e.basis === 'contracted') cur.contracted += e.base;
    else cur.projected += e.base;
    if (e.cash) cur.cash += e.base;
  }
  return [...m]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([month, v]) => ({ month, ...v, total: v.contracted + v.projected }));
}

/** Currencies that some event could not be converted from (rule 2: report, never zero). */
export function unconvertedCurrencies(rows: Array<{ base: D.Dec | null; currency: string }>): string[] {
  return [...new Set(rows.filter((r) => r.base === null).map((r) => r.currency))];
}

/** Sum of the converted values; rows without a rate are left out (and reported by the caller). */
export function sumBase(rows: Array<{ base: D.Dec | null }>): D.Dec {
  return D.sum(rows.flatMap((r) => (r.base === null ? [] : [r.base])));
}

