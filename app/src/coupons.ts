/**
 * Bond coupons that are due but not yet in the books.
 *
 * Bonds are the one distribution the ledger can compute rather than guess: the
 * face value, rate, frequency and maturity are contractual, so the date and the
 * amount are both known in advance. Stock dividends need an announcement and a
 * fee; fund distributions vary every month. A coupon does not.
 *
 * Deliberately *not* written automatically. CLAUDE.md rule 1: 排程不自動進帳本.
 * The contract amount and the amount that lands differ -- an issuer can pay
 * 250.20 against a contractual 250.00, and foreign bonds have withholding tax
 * and custody fees the contract says nothing about. So this produces a to-do
 * with the contract amount prefilled, and `postCoupon` writes only what is
 * confirmed.
 *
 * Structured notes go on the same list. An FCN's coupon is as contractual as a
 * bond's (notional × rate ÷ frequency, monthly from its first coupon date), and
 * it was being typed in by hand as the same two rows a bond coupon writes. A
 * range accrual pays only for the days its reference rate stayed in range, so
 * its amount is the accrual engine's estimate and says so. Neither is certain
 * the way a bond is -- an early exit prorates the last coupon and ends the
 * schedule -- which is why the amount is editable and the list stops at a
 * closed account.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { addMonths } from './recurring.js';
import { couponSteps, stepRateFor } from './bonds.js';
import { accrual } from './rates.js';
import { postingCategory, unmappedMessage } from './roles.js';
import { t } from './i18n/index.js';

/** Coupon dates on or before `to` and on or after `from`, counted back from maturity. */
export function couponDates(maturity: string, frequency: number, from: string, to: string): string[] {
  const step = Math.round(12 / frequency);
  const out: string[] = [];
  for (let k = 0; k <= 400; k++) {
    const d = addMonths(maturity, -step * k);
    if (d < from) break;
    if (d <= to) out.push(d);
  }
  return out.reverse();
}

/**
 * A structured note's coupon dates in [from, to], counted forward from its first
 * coupon (the term sheets give that date, not a back-count from maturity) and
 * never past maturity. Each date is `first + k periods`, not the previous date
 * plus one, so a 31st does not drift to the 28th for good after February.
 */
export function structuredCouponDates(
  first: string,
  frequency: number,
  maturity: string | null,
  from: string,
  to: string,
): string[] {
  const step = Math.round(12 / frequency);
  const out: string[] = [];
  for (let k = 0; k <= 600; k++) {
    const d = addMonths(first, step * k);
    if (d > to || (maturity && d > maturity)) break;
    if (d >= from) out.push(d);
  }
  return out;
}

interface Scheduled {
  id: number;
  /** Coupon dates in [from, to]. */
  dates: (from: string, to: string) => string[];
}

/** Every bond and structured note with a coupon schedule, open or closed. */
function schedules(db: DB): Scheduled[] {
  const bonds = (
    db
      .prepare(
        `SELECT a.id, bt.maturity_date AS maturity, bt.coupon_frequency AS freq
           FROM bond_terms bt JOIN accounts a ON a.id = bt.account_id
          WHERE bt.coupon_rate IS NOT NULL AND bt.maturity_date IS NOT NULL`,
      )
      .all() as Array<{ id: number; maturity: string; freq: number }>
  )
    .filter((b) => b.freq)
    .map((b) => ({ id: b.id, dates: (from: string, to: string) => couponDates(b.maturity, b.freq, from, to) }));
  const notes = (
    db
      .prepare(
        `SELECT account_id AS id, first_coupon_date AS first, coupon_frequency AS freq, maturity_date AS maturity
           FROM structured_products
          WHERE coupon_rate IS NOT NULL AND coupon_frequency IS NOT NULL AND first_coupon_date IS NOT NULL`,
      )
      .all() as Array<{ id: number; first: string; freq: number; maturity: string | null }>
  )
    .filter((n) => n.freq)
    .map((n) => ({ id: n.id, dates: (from: string, to: string) => structuredCouponDates(n.first, n.freq, n.maturity, from, to) }));
  return [...bonds, ...notes];
}

/**
 * How long after the contractual coupon date the money actually lands.
 *
 * The contractual date is rarely the credit date. Across a couple of dozen
 * receipts in one ledger, not one arrived on its scheduled day: the median is +3, and the shape
 * says why -- a Wednesday coupon credits Thursday, a Friday one credits Monday.
 * That is the next business day plus the custodian's own settlement.
 *
 * And it is not a constant. Bonds sharing a mid-February coupon date can all be
 * late by a week or more in a year when that date falls just before Taiwan's
 * Lunar New Year and the banks are shut.
 * A fixed offset would be wrong in exactly the months that matter.
 *
 * So the offset is read from each bond's own history rather than assumed, which
 * is the same reason the mortgage balances come from the payment comments: the owner's
 * record of what happened beats anything derived from the terms.
 */
export interface CreditLag {
  /** Median observed delay in days. The prediction uses this. */
  median: number;
  min: number;
  max: number;
  /** How many receipts it was measured over. 0 means there is no history. */
  n: number;
}

/** Business days only, so a coupon dated Saturday does not predict Saturday. */
function nextBusinessDay(iso: string): string {
  const d = new Date(iso + 'T00:00:00Z');
  do {
    d.setUTCDate(d.getUTCDate() + 1);
  } while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(a) - Date.parse(b)) / 86_400_000);
}

/**
 * Observed lag per bond account, matched by nearest scheduled date.
 *
 * MATCH_DAYS is reused as the matching window: a receipt further than that from
 * any scheduled date is not that coupon, and pairing it would poison the median.
 */
export function creditLags(db: DB): Map<number, CreditLag> {
  const out = new Map<number, CreditLag>();
  for (const b of schedules(db)) {
    const rows = db
      .prepare(
        `SELECT t.date, cp.coupon_date AS period FROM transactions t
           LEFT JOIN coupon_postings cp ON cp.transaction_id = t.id AND cp.account_id = t.account_id
          WHERE t.account_id = ? AND t.type = 'income' AND t.bill_id IS NULL ORDER BY t.date`,
      )
      .all(b.id) as Array<{ date: string; period: string | null }>;
    const got = rows.map((r) => r.date);
    if (!got.length) continue;
    // Widened past the receipts at both ends. Bounding the schedule by the first
    // receipt dropped that receipt's own coupon date -- a receipt on the 18th for
    // a coupon due on the 15th opened the window on the 18th, excluded the 15th and
    // undercounted the bond's receipts. Every lag is positive, so the near end
    // needs the slack.
    const pad = (iso: string, days: number): string => {
      const d = new Date(iso + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };
    const sched = b.dates(pad(got[0]!, -MATCH_DAYS - 5), pad(got[got.length - 1]!, MATCH_DAYS + 5));
    const lags: number[] = [];
    for (const { date: g, period } of rows) {
      // Posted from the list: the period it settled is on record, however late.
      if (period) {
        lags.push(dayDiff(g, period));
        continue;
      }
      let best = Infinity;
      for (const p of sched) {
        const d = dayDiff(g, p);
        if (Math.abs(d) < Math.abs(best)) best = d;
      }
      if (Math.abs(best) <= MATCH_DAYS) lags.push(best);
    }
    if (!lags.length) continue;
    const sorted = [...lags].sort((x, y) => x - y);
    out.set(b.id, {
      median: sorted[Math.floor(sorted.length / 2)]!,
      min: sorted[0]!,
      max: sorted[sorted.length - 1]!,
      n: lags.length,
    });
  }
  return out;
}

/**
 * When the money is expected to show up, as opposed to when it is owed.
 *
 * With no history, the next business day -- which is the floor every one of the
 * 25 observations respected. Never the contractual date itself: that answer has
 * been wrong every single time.
 */
export function creditDate(contractual: string, lag: CreditLag | undefined): string {
  const floor = nextBusinessDay(contractual);
  if (!lag || lag.n === 0) return floor;
  const d = new Date(contractual + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + Math.max(0, lag.median));
  const shifted = d.toISOString().slice(0, 10);
  return shifted > floor ? shifted : floor;
}

export interface DueCoupon {
  /** Which list it belongs on: the bonds page or the structured notes page. */
  kind: 'bond' | 'structured';
  accountId: number;
  account: string;
  currency: string;
  /** The scheduled coupon date. */
  date: string;
  /** Contract amount for this period, before tax or fees. */
  amount: D.Dec;
  /** Annualised rate in force for this period -- differs across a step schedule. */
  rate: D.Dec;
  /** When the money is expected, from this bond's own history. */
  expected: string;
  /** Days late against `expected`, not against `date`. Negative means not yet. */
  days: number;
  /** Where the cash usually gets swept, from the last time this bond paid. */
  sweepAccountId: number | null;
  sweepAccount: string | null;
  /** Why the amount is only an estimate (a range accrual's day count), if it is. */
  note: string | null;
}

/**
 * Idempotency: a coupon counts as posted when the bond account already has an
 * income row within a few days of the scheduled date.
 *
 * A window, not an exact match, because the money lands late -- a 03-05 coupon
 * booked on 03-06, a 09-05 one on 09-08. Matching
 * the date exactly would offer every past coupon again forever.
 */
const MATCH_DAYS = 12;

/**
 * The income row that settled one coupon period, or undefined.
 *
 * A coupon posted from the list says which period it was (coupon_postings), so
 * that period is settled whatever date the money landed on. Income booked any
 * other way -- typed in by hand, imported -- still counts by the window above,
 * but not a row already on record as another period's: a March coupon posted
 * on 04-20 must not also settle April's.
 */
function settlement(db: DB): (accountId: number, couponDate: string) => { id: number } | undefined {
  const recorded = db.prepare(
    `SELECT t.id FROM coupon_postings cp JOIN transactions t ON t.id = cp.transaction_id
      WHERE cp.account_id = ? AND cp.coupon_date = ?
        AND t.account_id = cp.account_id AND t.type = 'income' AND t.bill_id IS NULL`,
  );
  const near = db.prepare(
    `SELECT t.id FROM transactions t
      WHERE t.account_id = ? AND t.type = 'income' AND t.bill_id IS NULL
        AND t.date BETWEEN date(?, '-${MATCH_DAYS} day') AND date(?, '+${MATCH_DAYS} day')
        AND NOT EXISTS (SELECT 1 FROM coupon_postings cp WHERE cp.transaction_id = t.id AND cp.account_id = t.account_id)
      ORDER BY t.date LIMIT 1`,
  );
  return (accountId, couponDate) =>
    (recorded.get(accountId, couponDate) ?? near.get(accountId, couponDate, couponDate)) as { id: number } | undefined;
}

export interface CouponSkip {
  kind: 'bond' | 'structured';
  accountId: number;
  account: string;
  currency: string;
  couponDate: string;
  reason: string;
  skippedAt: string;
}

/**
 * Pass over one coupon period.
 *
 * Not a delete: the calendar is derived from the bond's own terms, so the
 * period still exists and still shows in the forecast -- this only takes it off
 * the 待入帳 list, and says why.
 */
export function skipCoupon(
  db: DB,
  input: { accountId: number; couponDate: string; reason: string },
): { ok: boolean; error?: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.couponDate)) return { ok: false, error: t('配息日格式須為 YYYY-MM-DD') };
  const reason = (input.reason ?? '').trim();
  if (!reason) return { ok: false, error: t('請寫一句原因 —— 半年後要看得出這一期為什麼沒有') };
  if (!db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(input.accountId)) {
    return { ok: false, error: t('找不到這個帳戶') };
  }
  db.prepare(
    `INSERT INTO coupon_skips (account_id, coupon_date, reason, skipped_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, coupon_date) DO UPDATE SET reason = excluded.reason, skipped_at = excluded.skipped_at`,
  ).run(input.accountId, input.couponDate, reason, new Date().toISOString());
  return { ok: true };
}

/**
 * Why a period cannot be posted because it was passed over or closed at 0, or
 * null. It has to be put back first: posted on top, the page would list the
 * same period as paid and as never paid.
 */
function closedError(db: DB, accountId: number, couponDate: string): string | null {
  const s = db.prepare('SELECT reason FROM coupon_skips WHERE account_id = ? AND coupon_date = ?').get(accountId, couponDate) as
    | { reason: string }
    | undefined;
  return s ? t('{date} 這一期已經結清或跳過了（{reason}），要重新過帳請先放回待入帳', { date: couponDate, reason: s.reason }) : null;
}

/** Put a skipped period back on the list. */
export function unskipCoupon(db: DB, accountId: number, couponDate: string): { ok: boolean } {
  db.prepare('DELETE FROM coupon_skips WHERE account_id = ? AND coupon_date = ?').run(accountId, couponDate);
  return { ok: true };
}

export function listCouponSkips(db: DB): CouponSkip[] {
  return (
    db
      .prepare(
        `SELECT CASE WHEN sp.account_id IS NULL THEN 'bond' ELSE 'structured' END AS kind,
                s.account_id AS accountId, a.name AS account, a.currency,
                s.coupon_date AS couponDate, s.reason, s.skipped_at AS skippedAt
           FROM coupon_skips s JOIN accounts a ON a.id = s.account_id
           LEFT JOIN structured_products sp ON sp.account_id = s.account_id
          ORDER BY s.coupon_date DESC`,
      )
      .all() as CouponSkip[]
  );
}

export function dueCoupons(db: DB, opts: { today?: string; lookaheadDays?: number } = {}): DueCoupon[] {
  const lags = creditLags(db);
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const ahead = opts.lookaheadDays ?? 0;
  const horizon = new Date(Date.parse(today) + ahead * 86400_000).toISOString().slice(0, 10);
  const allSteps = couponSteps(db);

  const bonds = db
    .prepare(
      `SELECT bt.account_id AS id, a.name, a.currency, bt.face_value AS fv, bt.coupon_rate AS cr,
              bt.coupon_frequency AS freq, bt.maturity_date AS maturity
         FROM bond_terms bt JOIN accounts a ON a.id = bt.account_id
        WHERE bt.coupon_rate IS NOT NULL AND bt.maturity_date IS NOT NULL AND a.is_closed = 0
        ORDER BY a.name`,
    )
    .all() as Array<{
    id: number;
    name: string;
    currency: string;
    fv: number;
    cr: string;
    freq: number;
    maturity: string;
  }>;

  // Income already booked against each period, and where that cash was swept.
  const settled = settlement(db);
  const lastSweep = db.prepare(
    `SELECT t.to_account_id AS id, a.name FROM transactions t JOIN accounts a ON a.id = t.to_account_id
      WHERE t.account_id = ? AND t.type = 'transfer' AND t.bill_id IS NULL AND t.to_account_id IS NOT NULL
      ORDER BY t.date DESC LIMIT 1`,
  );
  // Before its first payout a holding has swept nowhere yet. The account that
  // paid for it is where the bank sends its coupons, nine times out of ten.
  const funder = db.prepare(
    `SELECT t.account_id AS id, a.name FROM transactions t JOIN accounts a ON a.id = t.account_id
      WHERE t.to_account_id = ? AND t.type = 'transfer' AND t.bill_id IS NULL
      ORDER BY t.date DESC LIMIT 1`,
  );
  const sweepFor = (id: number) =>
    (lastSweep.get(id) ?? funder.get(id)) as { id: number; name: string } | undefined;

  // Periods deliberately passed over. Read once rather than per coupon date.
  const skipped = new Set(
    (db.prepare('SELECT account_id AS a, coupon_date AS d FROM coupon_skips').all() as Array<{
      a: number;
      d: string;
    }>).map((r) => `${r.a}|${r.d}`),
  );

  const out: DueCoupon[] = [];
  for (const b of bonds) {
    const face = D.fromMinor(b.fv);
    const freq = D.parse(String(b.freq));
    const steps = allSteps.get(b.id) ?? [];
    const sweep = sweepFor(b.id);

    // Look back far enough to catch one missed period, forward to the horizon.
    const from = addMonths(today, -Math.round(12 / b.freq));
    const lag = lags.get(b.id);
    for (const date of couponDates(b.maturity, b.freq, from, horizon)) {
      if (settled(b.id, date)) continue;
      if (skipped.has(`${b.id}|${date}`)) continue;
      const rate = stepRateFor(steps, date, b.freq, D.parse(b.cr));
      out.push({
        kind: 'bond',
        accountId: b.id,
        account: b.name,
        currency: b.currency,
        date,
        amount: D.div(D.mul(face, rate), freq),
        rate,
        // Late relative to when the money is expected to arrive, not to when it
        // is contractually owed. Coupons commonly arrive some days after their
        // scheduled day, so counting from the contract made the dashboard report
        // a coupon overdue days before it could plausibly have shown up, against
        // its own history of landing later.
        expected: creditDate(date, lag),
        days: dayDiff(today, creditDate(date, lag)),
        sweepAccountId: sweep?.id ?? null,
        sweepAccount: sweep?.name ?? null,
        note: null,
      });
    }
  }

  const notes = db
    .prepare(
      `SELECT sp.account_id AS id, a.name, a.currency, sp.notional, sp.coupon_rate AS cr,
              sp.coupon_frequency AS freq, sp.kind, sp.first_coupon_date AS first,
              sp.maturity_date AS maturity, sp.accrual_series AS series, sp.accrual_strike AS strike
         FROM structured_products sp JOIN accounts a ON a.id = sp.account_id
        WHERE sp.coupon_rate IS NOT NULL AND sp.coupon_frequency IS NOT NULL
          AND sp.first_coupon_date IS NOT NULL AND a.is_closed = 0
        ORDER BY a.name`,
    )
    .all() as Array<{
    id: number;
    name: string;
    currency: string;
    notional: number;
    cr: string;
    freq: number;
    kind: string;
    first: string;
    maturity: string | null;
    series: string | null;
    strike: string | null;
  }>;
  for (const n of notes) {
    if (!n.freq) continue;
    const rate = D.parse(n.cr);
    const full = D.div(D.mul(D.fromMinor(n.notional), rate), D.parse(String(n.freq)));
    const sweep = sweepFor(n.id);
    const lag = lags.get(n.id);
    const from = addMonths(today, -Math.round(12 / n.freq));
    for (const date of structuredCouponDates(n.first, n.freq, n.maturity, from, horizon)) {
      if (settled(n.id, date)) continue;
      if (skipped.has(`${n.id}|${date}`)) continue;
      let amount = full;
      let note: string | null = null;
      if (n.kind === 'range_accrual' && n.strike) {
        // The period that ends on this coupon date: the engine takes the period
        // containing its `today`, so ask as of the day before.
        const a = accrual(db, {
          series: n.series ?? undefined,
          strike: n.strike,
          firstCoupon: n.first,
          frequency: n.freq,
          today: new Date(Date.parse(date) - 86400_000).toISOString().slice(0, 10),
        });
        amount = D.mul(full, a.likelyFraction);
        note = t('區間計息：已知 {known} 天中 {accruing} 天計息，全期 {days} 天，金額是估計 —— 請照銀行入帳金額改', {
          known: a.observedDays + a.estimatedDays,
          accruing: a.accruingDays,
          days: a.totalDays,
        });
      }
      out.push({
        kind: 'structured',
        accountId: n.id,
        account: n.name,
        currency: n.currency,
        date,
        amount,
        rate,
        expected: creditDate(date, lag),
        days: dayDiff(today, creditDate(date, lag)),
        sweepAccountId: sweep?.id ?? null,
        sweepAccount: sweep?.name ?? null,
        note,
      });
    }
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

export interface PostCouponInput {
  accountId: number;
  /**
   * The scheduled coupon date -- names which period is being settled. Omitted
   * (an agent that only knows when the money landed): the one unsettled period
   * of this account's schedule within the matching window of `date`, refused
   * when there is none; only an account with no schedule posts without one.
   */
  couponDate?: string | null;
  /** The day the money actually landed; may be days after the coupon date. */
  date: string;
  /** Gross coupon. Editable: an issuer may pay 250.20 against a contract 250.00. */
  gross: string;
  /** Withholding tax and custody charges, deducted at source. Often 0 here. */
  fee: string;
  /** Bank the net is swept to. */
  toAccountId: number;
  comment?: string | null;
}

export interface PostCouponResult {
  ok: boolean;
  ids?: number[];
  /** The period paid nothing: closed on record (coupon_skips), no rows written. */
  zero?: boolean;
  error?: string;
}

/**
 * Write one coupon: the income on the bond, the fee if any, and the sweep.
 *
 * Three rows at most, for the same reason a mortgage payment is three: the gross
 * coupon, what was taken off it, and what actually reached the bank. Netting
 * them into one row would lose the tax, which is the figure needed at year end.
 *
 * A range accrual (or any conditional coupon) can pay exactly 0: no day in
 * range, no interest. No money moved, so no row is written; the period is
 * closed in coupon_skips with that reason, and can be put back from there. A
 * fixed coupon of 0 is a typing mistake and stays refused.
 */
export function postCoupon(db: DB, input: PostCouponInput): PostCouponResult {
  const num = (v: string) => /^\d+(\.\d+)?$/.test((v ?? '').replace(/[, ]/g, ''));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return { ok: false, error: t('日期格式須為 YYYY-MM-DD') };
  if (!num(input.gross)) return { ok: false, error: t('票息金額必須是數字') };
  if (input.fee && !num(input.fee)) return { ok: false, error: t('稅費必須是數字') };
  if (!input.toAccountId) return { ok: false, error: t('請選擇撥入的銀行帳戶') };

  const gross = D.parse(input.gross.replace(/[, ]/g, ''));
  const fee = input.fee ? D.parse(input.fee.replace(/[, ]/g, '')) : D.ZERO;
  const terms = db
    .prepare('SELECT kind, coupon_conditional AS conditional FROM structured_products WHERE account_id = ?')
    .get(input.accountId) as { kind: string; conditional: number } | undefined;
  const mayBeZero = !!terms && (terms.kind === 'range_accrual' || terms.conditional === 1);
  if (gross === D.ZERO && !mayBeZero) return { ok: false, error: t('票息金額不可為 0') };
  if (fee > gross) return { ok: false, error: t('稅費不可以大於票息') };

  const acc = db.prepare('SELECT name, currency FROM accounts WHERE id = ?').get(input.accountId) as
    | { name: string; currency: string }
    | undefined;
  if (!acc) return { ok: false, error: t('找不到債券帳戶') };
  const bank = db.prepare('SELECT currency FROM accounts WHERE id = ?').get(input.toAccountId) as
    | { currency: string }
    | undefined;
  if (!bank) return { ok: false, error: t('找不到撥入帳戶') };
  // Cross-currency would need the landed amount as a second figure; a coupon is
  // paid in the bond's own currency, so this is a mis-selection rather than a
  // case to support.
  if (bank.currency !== acc.currency) {
    return { ok: false, error: t('票息是 {a}，撥入帳戶是 {b} —— 請選同幣別的帳戶', { a: acc.currency, b: bank.currency }) };
  }

  const given = (input.couponDate ?? '').trim();
  if (given && !/^\d{4}-\d{2}-\d{2}$/.test(given)) return { ok: false, error: t('配息日格式須為 YYYY-MM-DD') };

  if (gross === D.ZERO) {
    if (!given) return { ok: false, error: t('利息為 0 時請指定是哪一期') };
    const today = new Date().toISOString().slice(0, 10);
    if (given > input.date || given > today) return { ok: false, error: t('配息日還沒到') };
    const sched = schedules(db).find((x) => x.id === input.accountId);
    if (!sched?.dates(given, given).length) return { ok: false, error: t('{date} 不是這一檔排定的配息日', { date: given }) };
    return db
      .transaction((): PostCouponResult => {
        const dup = settlement(db)(input.accountId, given);
        if (dup) return { ok: false, error: t('這一期（{date}）看起來已經記過了，見交易 #{id}', { date: given, id: dup.id }) };
        // Also a second submit: the reason already on record is kept.
        const closed = closedError(db, input.accountId, given);
        if (closed) return { ok: false, error: closed };
        const r = skipCoupon(db, { accountId: input.accountId, couponDate: given, reason: input.comment?.trim() || t('這一期利息為 0') });
        return r.ok ? { ok: true, ids: [], zero: true } : r;
      })
      .immediate();
  }

  // A structured note's coupon is income of its own kind (投資收入:結構型商品 in
  // the imported ledger), which is where the hand-typed ones went.
  const structured = !!terms;
  const role = structured ? 'structured_coupon' : 'bond_coupon';
  const incomeCat = postingCategory(db, role)?.id ?? null;
  const feeCat = postingCategory(db, 'investment_fee')?.id ?? null;
  if (incomeCat === null) return { ok: false, error: unmappedMessage(role) };
  if (fee !== D.ZERO && feeCat === null) return { ok: false, error: unmappedMessage('investment_fee') };

  const ids: number[] = [];
  try {
    // IMMEDIATE: the settled test and the writes hold the write lock together.
    // Checked before the transaction, a posting from another connection (the
    // stdio agent beside the web server) could commit in between, and both
    // went through for the same period.
    db.transaction(() => {
      // Which period, and whether it is settled already: the test dueCoupons
      // uses, so posting twice is refused rather than silently doubling the income.
      const settled = settlement(db);
      let couponDate: string | null = given || null;
      if (!couponDate) {
        const sched = schedules(db).find((x) => x.id === input.accountId);
        const shift = (n: number) => new Date(Date.parse(input.date) + n * 86400_000).toISOString().slice(0, 10);
        const near = sched ? sched.dates(shift(-MATCH_DAYS), shift(MATCH_DAYS)) : [];
        const open = near.filter((d) => !settled(input.accountId, d));
        if (open.length > 1) throw new Error(t('{date} 前後有 {periods} 這幾期，請指定這筆是哪一期', { date: input.date, periods: open.join(', ') }));
        if (near.length && !open.length) {
          const hit = settled(input.accountId, near[0]!)!;
          throw new Error(t('這一期（{date}）看起來已經記過了，見交易 #{id}', { date: near[0]!, id: hit.id }));
        }
        // A schedule with no date this close: a coupon credited late (03-31 on
        // 04-13). Posted without its period it would settle nothing on the
        // list, and 03-31 could be posted again from there.
        if (sched && !open.length)
          throw new Error(t('{date} 前後 {days} 天內沒有排定的配息日，請指定這筆是哪一期', { date: input.date, days: MATCH_DAYS }));
        couponDate = open[0] ?? null;
      }
      // No schedule to name a period from: matched by its own date, as before.
      const dup = settled(input.accountId, couponDate ?? input.date);
      if (dup) throw new Error(t('這一期（{date}）看起來已經記過了，見交易 #{id}', { date: couponDate ?? input.date, id: dup.id }));
      const closed = couponDate ? closedError(db, input.accountId, couponDate) : null;
      if (closed) throw new Error(closed);
      const label = couponDate ?? input.date;
      const note = input.comment?.trim() || (structured ? t('{date} 配息', { date: label }) : t('{date} 票息', { date: label }));

      const next = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM transactions').get() as { m: number };
      let id = Math.max(1_000_000, next.m + 1);
      const put = db.prepare(
        `INSERT INTO transactions (id, uid, date, type, amount, transfer_amount, comment, account_id,
                                   state, to_account_id, to_state, payee_id, bill_id, origin)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'uncleared', ?, ?, NULL, NULL, 'app')`,
      );
      const split = db.prepare(
        'INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)',
      );

      put.run(id, input.date, 'income', Number(D.toMinor(gross)), null, note, input.accountId, null, null);
      split.run(id, incomeCat, Number(D.toMinor(gross)));
      ids.push(id);

      if (fee !== D.ZERO) {
        id++;
        put.run(id, input.date, 'expense', Number(D.toMinor(-fee)), null, t('{note} 稅費', { note }), input.accountId, null, null);
        split.run(id, feeCat, Number(D.toMinor(-fee)));
        ids.push(id);
      }

      const net = gross - fee;
      id++;
      put.run(
        id, input.date, 'transfer', Number(D.toMinor(net)), Number(D.toMinor(net)),
        t('{note} 入帳', { note }), input.accountId, input.toAccountId, 'uncleared',
      );
      ids.push(id);

      // One coupon is two or three rows (income, optional tax, the sweep to the
      // bank). pair_id ties them together so deleteEntry removes the posting and
      // not one leg of it -- leaving the sweep behind would strand cash in the
      // bond account with nothing to explain it. Same convention as entry.ts:
      // the group is named after its first row.
      const pair = ids[0];
      for (const i of ids) db.prepare('UPDATE transactions SET pair_id = ? WHERE id = ?').run(pair, i);
      // Which period this settled, so a late credit is not offered again. A
      // record left by a posting since deleted settles nothing (the test above
      // passed) and is replaced. Without a period nothing is recorded, and the
      // income settles by its date like one typed in by hand.
      if (couponDate)
        db.prepare(
          `INSERT INTO coupon_postings (account_id, coupon_date, transaction_id, posted_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(account_id, coupon_date) DO UPDATE SET transaction_id = excluded.transaction_id, posted_at = excluded.posted_at`,
        ).run(input.accountId, couponDate, ids[0], new Date().toISOString());
    }).immediate();
    return { ok: true, ids };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
