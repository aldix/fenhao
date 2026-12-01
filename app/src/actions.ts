/**
 * Everything waiting on a decision, in one place.
 *
 * Three things in this app need the user to do something, and each grew up on its
 * own page: a cash account about to go negative (`/accounts`), a recurring bill
 * that has come due and not been posted (`/recurring`), a dividend that has gone
 * ex and not arrived (`/income`). Nothing is automatic on purpose -- posting is
 * always a confirmation -- but that only works if the things needing confirming
 * are somewhere you actually look, and the page opened first is 總覽.
 *
 * This module answers "what needs me?" and nothing else. It does not render, and
 * it does not duplicate any of the three underlying rules: the shortfall walk is
 * the same one `/accounts` uses, the bills come from `duePosts`, the dividends
 * from `dividendCalendar`. A second copy of any of them would drift, and the
 * copy on the front page is exactly the one you would stop checking.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { cashBalances, fxTable } from './networth.js';
import { cardInstalments, cardStatuses, dueOccurrence } from './cards.js';
import { DUE_LOOKAHEAD_DAYS, duePosts, occurrences, type DuePost } from './recurring.js';
import { dividendCalendar, type CalendarRow } from './dividends.js';
import { dueCoupons, type DueCoupon } from './coupons.js';
import { upcomingFlows } from './web/pages3.js';
import { t } from './i18n/index.js';

export interface Shortfall {
  accountId: number;
  account: string;
  currency: string;
  /** The day the balance first goes negative. */
  date: string;
  /** How much has to be there by then. */
  short: D.Dec;
  /** The scheduled item that tips it over, and its amount. */
  trigger: string;
  triggerAmount: D.Dec;
  /** Balance the morning of, after everything scheduled before it. */
  before: D.Dec;
  days: number;
  /**
   * It gets worse later. `extra` is what has to arrive on top of `short`, by
   * `date` -- a separate deadline, not part of the first one.
   *
   * Example: an account needs 1,000 by the 18th and another 5,000 by the 25th
   * when a card is debited. Rolling both into the first date would say 6,000 is
   * due by the 18th -- a bill that does not have to be paid yet.
   */
  worse: { date: string; extra: D.Dec; days: number } | null;
}

export interface PendingActions {
  shortfalls: Shortfall[];
  bills: DuePost[];
  dividends: CalendarRow[];
  /** Bond coupons whose date has passed with nothing booked against it. */
  coupons: DueCoupon[];
  /** Card debits the shortfall walk could not convert: the forecast for those accounts is incomplete. */
  gaps: ForecastGap[];
  /** Nothing waiting. Lets a caller skip the card entirely. */
  empty: boolean;
  /** Days until the soonest thing, for deciding how loudly to say it. */
  soonest: number | null;
}

/**
 * Cash accounts that run out before a scheduled payment lands.
 *
 * Walks each account's own flows in date order and reports the first day the
 * running balance goes negative. 「將短缺 12,345」 on its own does not tell you
 * when to act, and the item that tips it over is the thing to go and look at.
 *
 * Only cash accounts: a credit card going negative is what a credit card is for.
 */
export function shortfalls(db: DB, days = 30): Shortfall[] {
  const today = new Date().toISOString().slice(0, 10);
  const horizon = new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);

  // The opening balance must stop at today. `cashBalances(db)` has no date
  // bound, so it already includes rows dated in the future -- and card payments
  // are often pre-entered the moment the statement arrives. An account holding
  // 500 then reads -9,000 because three future-dated card debits have been
  // subtracted from "today". Starting from that number hid the breach,
  // because the walk only reports a balance that goes negative *after* a flow
  // and this one began negative.
  const balances = cashBalances(db, today);

  // Scheduled bills are not the whole story either. A payment already written
  // into the ledger with a future date is at least as certain as a bill -- more
  // so, it has an amount the user typed. Both belong on the same timeline.
  const scheduled = upcomingFlows(db, days + 15).map((f) => ({
    accountId: f.accountId,
    date: f.date,
    amount: f.amount,
    label: f.label,
  }));
  const entered = (
    db
      .prepare(
        `SELECT t.date, t.account_id AS accountId, t.to_account_id AS toId,
                t.type, t.amount, t.transfer_amount AS transferAmount,
                COALESCE(ta.name, c.full_name, t.comment, ?) AS label
           FROM transactions t
           LEFT JOIN accounts ta ON ta.id = t.to_account_id
           LEFT JOIN transaction_splits s ON s.transaction_id = t.id
           LEFT JOIN categories c ON c.id = s.category_id
          WHERE t.bill_id IS NULL AND t.date > ? AND t.date <= ?`,
      )
      .all(t('已登記的交易'), today, horizon) as Array<{
      date: string;
      accountId: number;
      toId: number | null;
      type: string;
      amount: number;
      transferAmount: number | null;
      label: string;
    }>
  ).flatMap((r) => {
    const out: Array<{ accountId: number; date: string; amount: D.Dec; label: string }> = [];
    // Same sign convention as the ledger: a transfer leaves account_id and
    // arrives at to_account_id, which is two entries on this timeline.
    out.push({
      accountId: r.accountId,
      date: r.date,
      amount: r.type === 'transfer' ? -D.fromMinor(r.amount) : D.fromMinor(r.amount),
      label: r.type === 'transfer' ? t('轉出至 {account}', { account: r.label }) : r.label,
    });
    if (r.toId !== null && r.transferAmount !== null) {
      out.push({
        accountId: r.toId,
        date: r.date,
        amount: D.fromMinor(r.transferAmount),
        label: t('已登記的轉入'),
      });
    }
    return out;
  });
  const flows = [...scheduled, ...entered, ...cardAutopayForecast(db, today, horizon).flows];

  const accounts = db
    .prepare("SELECT id, name, currency FROM accounts WHERE asset_class = 'cash' AND is_closed = 0")
    .all() as Array<{ id: number; name: string; currency: string }>;

  const out: Shortfall[] = [];
  for (const a of accounts) {
    const mine = flows
      .filter((f) => f.accountId === a.id && f.date >= today && f.date <= horizon)
      .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
    let run = balances.get(a.id) ?? D.ZERO;
    // Already overdrawn before anything else lands. Not a hypothetical: this is
    // the case the previous version could not express at all.
    if (run < D.ZERO) {
      out.push({
        accountId: a.id,
        account: a.name,
        currency: a.currency,
        date: today,
        short: -run,
        trigger: t('目前就已經是負的'),
        triggerAmount: D.ZERO,
        before: run,
        days: 0,
        worse: null,
      });
      continue;
    }
    // The deadline is the first day it goes negative, and the amount is what is
    // missing *at the end of that day* -- every flow landing on it counts, which
    // matters when several card debits share a date: stopping at the first
    // understates what has to be there by the end of the day.
    //
    // Anything deeper afterwards is a different deadline. Rolling it in would
    // put the whole need on the first date instead of a small amount by the 18th
    // and the rest by the 25th -- overstating a deadline is its own kind of wrong.
    let breach: { date: string; before: D.Dec; trigger: string; triggerAmount: D.Dec } | null = null;
    let atBreachEnd = D.ZERO;
    let deepest = D.ZERO;
    let deepestDate = '';
    for (const f of mine) {
      const before = run;
      run += f.amount;
      if (run < D.ZERO && !breach) {
        breach = { date: f.date, before, trigger: f.label, triggerAmount: f.amount };
      }
      if (!breach) continue;
      // Still on the breach date: keep absorbing what lands the same day.
      if (f.date === breach.date) atBreachEnd = run;
      if (run < deepest) {
        deepest = run;
        deepestDate = f.date;
      }
      // Back in the black: later dips are a separate episode.
      if (run >= D.ZERO) break;
    }
    if (breach) {
      const extra = atBreachEnd - deepest;
      out.push({
        accountId: a.id,
        account: a.name,
        currency: a.currency,
        date: breach.date,
        short: -atBreachEnd,
        trigger: breach.trigger,
        triggerAmount: breach.triggerAmount,
        before: breach.before,
        days: Math.round((Date.parse(breach.date) - Date.parse(today)) / 86400_000),
        worse:
          extra > D.ZERO && deepestDate && deepestDate !== breach.date
            ? {
                date: deepestDate,
                extra,
                days: Math.round((Date.parse(deepestDate) - Date.parse(today)) / 86400_000),
              }
            : null,
      });
    }
  }
  return out.sort((x, y) => x.days - y.days);
}

/** A card debit the walk could not place, because its amount has no rate into the paying account's currency. */
export interface ForecastGap {
  accountId: number;
  account: string;
  currency: string;
  card: string;
  cardCurrency: string;
  date: string;
  /** In the card's currency. */
  amount: D.Dec;
  days: number;
}

type Flow = { accountId: number; date: string; amount: D.Dec; label: string };

/**
 * The direct debit a card's own terms promise: autopay on, a pay-from account
 * and a due day, as set (or derived) on 信用卡.
 *
 * Without this a card that pays itself was invisible here unless someone had
 * also made a 週期收支 for it or pre-entered the payment -- the terms the cards
 * page shows were never read, and a bank account could be debited past zero
 * with nothing said the day before.
 *
 * One debit, on the next due day, for what is still owed for it:
 *
 *   - Owed as of today. The card page's balance runs to the last row, so a
 *     payment or purchase entered with a later date would already be in it.
 *   - With a closing day, the cycle is the one this due date settles (the last
 *     closing date before it). Once that date has passed the evidence is the
 *     statement: the balance at the closing, less what has been paid into the
 *     card since. Before it, or with no closing day, it is an estimate --
 *     everything owed today -- and the label says so. Instalment periods after
 *     this due month come off, for plans bought by the date the balance is taken.
 *   - A payment already made only lowers what is owed. A date says nothing about
 *     settlement: a token payment leaves the rest due, a full one leaves nothing,
 *     and the previous debit landing a day late is just a payment.
 *   - What is already on the timeline for this occurrence comes off: payments
 *     into the card entered after today and 週期收支 occurrences into it, up to a
 *     week past the due day (banks debit on the next business day). Anything
 *     later belongs to a later occurrence and cancels nothing here.
 *
 * A card in another currency is converted like a bill in upcomingFlows. With no
 * rate the debit is not placed at the wrong size: it is returned as a gap, and
 * the forecast says it is incomplete.
 */
function cardAutopayForecast(db: DB, today: string, horizon: string): { flows: Flow[]; gaps: ForecastGap[] } {
  const flows: Flow[] = [];
  const gaps: ForecastGap[] = [];
  const payers = new Map(
    (db.prepare("SELECT id, name, currency FROM accounts WHERE asset_class = 'cash' AND is_closed = 0").all() as Array<{ id: number; name: string; currency: string }>).map(
      (a) => [a.id, a],
    ),
  );
  const fx = fxTable(db);
  const addDays = (iso: string, n: number): string => new Date(Date.parse(iso) + n * 86400_000).toISOString().slice(0, 10);
  const balanceOn = db.prepare(
    `SELECT a.initial_balance
            + COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END) FROM transactions t
                         WHERE t.account_id = a.id AND t.bill_id IS NULL AND t.date <= ?), 0)
            + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                         WHERE t.to_account_id = a.id AND t.bill_id IS NULL AND t.date <= ?), 0) AS minor
       FROM accounts a WHERE a.id = ?`,
  );
  const paidIn = db.prepare(
    `SELECT COALESCE(SUM(transfer_amount), 0) AS minor FROM transactions
      WHERE to_account_id = ? AND bill_id IS NULL AND type = 'transfer' AND date > ? AND date <= ?`,
  );
  const billsIn = db.prepare(
    `SELECT b.next_date, b.frequency, b.number_of_payments, COALESCE(t.transfer_amount, t.amount) AS minor
       FROM bills b JOIN transactions t ON t.bill_id = b.id
      WHERE t.to_account_id = ? AND t.type = 'transfer'`,
  );
  const owedOn = (card: number, date: string): D.Dec =>
    -D.fromMinor((balanceOn.get(date, date, card) as { minor: number }).minor);
  for (const c of cardStatuses(db, { today, all: true })) {
    if (!c.autopay || c.payFromId === null || !c.dueDay) continue;
    // The nominal due date names the cycle (closing date, instalment month); the
    // shifted one is when the bank actually debits. Not c.nextDue: that starts in
    // today's month and skips a month-end occurrence debited early next month.
    const { nominal, debit } = dueOccurrence(c.dueDay, today);
    if (debit > horizon) continue;
    const payer = payers.get(c.payFromId);
    if (!payer) continue;
    // The cycle this due date settles closes on the last closing date before it.
    // Until that date has passed the statement does not exist yet, and what is
    // owed today is the estimate; afterwards it is the balance at the closing,
    // less what has been paid in since.
    const closing = c.closingDay ? closingBefore(c.closingDay, nominal) : null;
    const closed = closing !== null && closing <= today;
    const basis = closed ? closing : today;
    const owed = closed
      ? owedOn(c.accountId, closing) - D.fromMinor((paidIn.get(c.accountId, closing, today) as { minor: number }).minor)
      : owedOn(c.accountId, today);
    // A plan's purchase sits in that balance at its whole amount once it is
    // bought by the basis date, but only periods up to this due month are billed
    // now. Periods after it come off -- for those purchases only: a plan bought
    // after the closing was never in the balance, and taking its principal off
    // would cancel unrelated debt.
    const later = cardInstalments(db, c.accountId, today)
      .filter((plan) => plan.purchaseDate <= basis)
      .reduce((sum, plan) => sum + D.sum(plan.schedule.filter((x) => x.dueDate.slice(0, 7) > nominal.slice(0, 7)).map((x) => x.amount)), D.ZERO);
    let due = owed - later;
    const coverEnd = addDays(debit, 7);
    due -= D.fromMinor((paidIn.get(c.accountId, today, coverEnd) as { minor: number }).minor);
    for (const b of billsIn.all(c.accountId) as Array<{ next_date: string; frequency: string; number_of_payments: number | null; minor: number }>) {
      if (b.number_of_payments !== null && b.number_of_payments <= 0) continue;
      due -= D.fromMinor(b.minor) * BigInt(occurrences(b.next_date, b.frequency, today, coverEnd, 400, b.number_of_payments).length);
    }
    if (due <= D.ZERO) continue;
    const days = Math.round((Date.parse(debit) - Date.parse(today)) / 86400_000);
    let amount = due;
    if (c.currency !== payer.currency) {
      const from = fx.get(c.currency);
      const to = fx.get(payer.currency);
      if (!from || !to) {
        gaps.push({ accountId: payer.id, account: payer.name, currency: payer.currency, card: c.name, cardCurrency: c.currency, date: debit, amount: due, days });
        continue;
      }
      amount = D.div(D.mul(due, from), to);
    }
    flows.push({
      accountId: c.payFromId,
      date: debit,
      amount: -amount,
      label: closed
        ? t('{card} 自動扣繳（{date} 結帳的欠款）', { card: c.name, date: closing })
        : closing
          ? t('{card} 自動扣繳（估計：{date} 結帳前的帳上欠款）', { card: c.name, date: closing })
          : t('{card} 自動扣繳（估計：帳上欠款，沒有結帳日）', { card: c.name }),
    });
  }
  return { flows, gaps };
}

/** The latest date before `due` whose day of month is `day` (clamped to the month's length). */
function closingBefore(day: number, due: string): string {
  const [y, m] = due.split('-').map(Number) as [number, number];
  const on = (yy: number, mm: number) => {
    const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
  };
  const here = on(y, m);
  return here < due ? here : on(m === 1 ? y - 1 : y, m === 1 ? 12 : m - 1);
}

/** Card debits within `days` that could not be converted into the paying account's currency. */
export function forecastGaps(db: DB, days = 30): ForecastGap[] {
  const today = new Date().toISOString().slice(0, 10);
  const horizon = new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);
  return cardAutopayForecast(db, today, horizon).gaps;
}

export function pendingActions(db: DB): PendingActions {
  const s = shortfalls(db);
  const bills = duePosts(db, { lookaheadDays: DUE_LOOKAHEAD_DAYS });
  // Already ex-dividend, nothing in the ledger yet: the cash is owed and the
  // row is postable. Upcoming ones are not actionable -- there is nothing to
  // confirm until the money exists.
  const dividends = dividendCalendar(db).filter((r) => r.status === 'in_flight');
  // Only coupons whose date has already passed. A contracted amount is not the
  // same as money in the bank, and there is nothing to confirm before the date.
  const coupons = dueCoupons(db).filter((c) => c.days >= 0);
  const gaps = forecastGaps(db);

  const today = new Date().toISOString().slice(0, 10);
  const dayGap = (d: string) => Math.round((Date.parse(d) - Date.parse(today)) / 86400_000);
  const candidates = [
    ...s.map((x) => x.days),
    // An overdue bill is already late; one still ahead carries its own countdown.
    ...bills.map((b) => Math.min(0, b.days)),
    ...dividends.map((d) => Math.min(0, d.estimatedPayDate ? dayGap(d.estimatedPayDate) : 0)),
    ...coupons.map((c) => -c.days),
    ...gaps.map((g) => g.days),
  ];
  return {
    shortfalls: s,
    bills,
    dividends,
    coupons,
    gaps,
    empty: !s.length && !bills.length && !dividends.length && !coupons.length && !gaps.length,
    soonest: candidates.length ? Math.min(...candidates) : null,
  };
}

/** Unconverted total of what the dividends are worth, for the card's summary. */
export function dividendTotal(rows: CalendarRow[]): D.Dec {
  return D.sum(rows.map((r) => r.cash));
}
