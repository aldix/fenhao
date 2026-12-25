/**
 * Credit cards: when each one gets paid, and how much is outstanding.
 *
 * Thirty-four cards, fourteen still live. Purchases are expenses on the card
 * account and payments are transfers from a bank account into it, so the
 * account balance *is* the outstanding balance -- negative means owed.
 *
 * The due day is derived, not asked for. Two years of payment history puts each
 * issuer on a fixed day of the month (one on the 12th, another on the 25th) with
 * the odd shift when it lands on a Sunday, which is exactly what a direct debit
 * looks like. Deriving it means a dozen cards cost no typing and stay right
 * when a card is added; `due_day_source` records which figures came from the
 * ledger and which the user set by hand, and a manual value is never overwritten.
 *
 * The closing day cannot be derived -- nothing in the ledger marks a statement
 * boundary -- so it stays null until told, and the page says so rather than
 * guessing a number that would silently mis-assign every purchase near the end
 * of the month.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { t } from './i18n/index.js';
import { occurrences, scheduleDay } from './recurring.js';
import { ledgerToday } from './today.js';

export interface CardTerms {
  accountId: number;
  name: string;
  currency: string;
  closingDay: number | null;
  dueDay: number | null;
  dueDaySource: string | null;
  /** How many of the observed payments landed on the derived day. */
  dueConfidence: { hits: number; total: number } | null;
  payFromId: number | null;
  payFrom: string | null;
  autopay: boolean;
  note: string | null;
}

export interface Instalment {
  id: number;
  accountId: number;
  purchaseDate: string;
  original: D.Dec;
  periods: number;
  firstDueDate: string;
  rate: string | null;
  source: string | null;
  note: string | null;
  /** Derived: due date and amount of every period. */
  schedule: Array<{ index: number; dueDate: string; amount: D.Dec; billed: boolean }>;
  /** Principal not yet billed. */
  outstanding: D.Dec;
  remainingPeriods: number;
}

export interface CardStatus extends CardTerms {
  /** Positive = owed. The ledger stores card balances negative. */
  outstanding: D.Dec;
  /** Next debit date: the due occurrence still to come (dueOccurrence), weekend-shifted forward. */
  nextDue: string | null;
  /** The last day a payment is still one for that debit (nextDebit). */
  payUntil: string | null;
  daysToDue: number | null;
  /** A payment already recorded on or after today -- typically entered when the statement arrives. */
  scheduled: { date: string; amount: D.Dec; from: string } | null;
  lastPayments: Array<{ date: string; amount: D.Dec }>;
  lastActivity: string | null;
  instalments: Instalment[];
  /** Instalment principal not yet billed -- part of `outstanding` but not due next. */
  instalmentOutstanding: D.Dec;
  /** What is still to be paid at the next debit (nextDebit). Null when the due day is unknown. */
  nextPayment: D.Dec | null;
  /** The closing date of the statement that debit settles. Null without a closing day; still ahead, nextPayment goes by what is owed today. */
  nextClosing: string | null;
  /** What 週期收支 with an amount of their own pay into the card for that debit. */
  planned: D.Dec;
}

function addMonthsIso(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const t = y * 12 + (m - 1) + n;
  const yy = Math.floor(t / 12);
  const mm = (t % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/**
 * Split an instalment plan into its periods.
 *
 * The remainder goes in the first period, not the last: 10,000 over three is
 * 3,334 then 3,333 x 2, which is how Taiwanese issuers actually bill -- checked
 * against every plan on a real statement.
 */
export function instalmentSchedule(
  original: D.Dec,
  periods: number,
  firstDue: string,
  today: string,
): Instalment['schedule'] {
  const n = BigInt(Math.max(1, periods));
  // Banks bill whole currency units, so the split is floored to whole units and
  // the remainder lands in the first period -- 10,000 over three is
  // 3,334 / 3,333 / 3,333, not three equal thirds of 3,333.33. Dividing the
  // raw fixed-point value gave 3,333.333333333 and understated the first debit.
  const unit = D.parse('1');
  const per = (original / n / unit) * unit;
  const first = original - per * (n - 1n);
  const out: Instalment['schedule'] = [];
  for (let k = 0; k < periods; k++) {
    const dueDate = addMonthsIso(firstDue, k);
    out.push({ index: k + 1, dueDate, amount: k === 0 ? first : per, billed: dueDate <= today });
  }
  return out;
}

export function cardInstalments(db: DB, accountId?: number, today?: string): Instalment[] {
  const now = today ?? ledgerToday();
  const rows = db
    .prepare(`SELECT * FROM card_instalments ${accountId ? 'WHERE account_id = ?' : ''} ORDER BY purchase_date, id`)
    .all(...(accountId ? [accountId] : [])) as Array<{
    id: number;
    account_id: number;
    purchase_date: string;
    original: number;
    periods: number;
    first_due_date: string;
    rate: string | null;
    source: string | null;
    note: string | null;
  }>;
  return rows.map((r) => {
    const original = D.fromMinor(r.original);
    const schedule = instalmentSchedule(original, r.periods, r.first_due_date, now);
    const open = schedule.filter((s) => !s.billed);
    return {
      id: r.id,
      accountId: r.account_id,
      purchaseDate: r.purchase_date,
      original,
      periods: r.periods,
      firstDueDate: r.first_due_date,
      rate: r.rate,
      source: r.source,
      note: r.note,
      schedule,
      outstanding: open.reduce((s, x) => s + x.amount, D.ZERO),
      remainingPeriods: open.length,
    };
  });
}

export function saveInstalment(
  db: DB,
  input: {
    id?: number | null;
    accountId: number;
    purchaseDate: string;
    original: string;
    periods: number;
    firstDueDate: string;
    rate?: string | null;
    note?: string | null;
  },
): { ok: boolean; error?: string } {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (!iso.test(input.purchaseDate)) return { ok: false, error: t('消費日格式須為 YYYY-MM-DD') };
  if (!iso.test(input.firstDueDate)) return { ok: false, error: t('首期扣款日格式須為 YYYY-MM-DD') };
  if (!(input.periods >= 1 && input.periods <= 36)) return { ok: false, error: t('期數必須是 1–36') };
  const raw = input.original.replace(/[, ]/g, '');
  if (!/^\d+(\.\d+)?$/.test(raw)) return { ok: false, error: t('金額必須是數字') };
  const minor = Number(D.toMinor(D.parse(raw)));
  const args = [
    input.accountId, input.purchaseDate, minor, input.periods, input.firstDueDate,
    input.rate?.trim() || null, input.note?.trim() || null,
  ];
  if (input.id) {
    db.prepare(
      `UPDATE card_instalments SET account_id = ?, purchase_date = ?, original = ?, periods = ?,
              first_due_date = ?, rate = ?, note = ?, source = 'manual' WHERE id = ?`,
    ).run(...args, input.id);
  } else {
    db.prepare(
      `INSERT INTO card_instalments (account_id, purchase_date, original, periods, first_due_date, rate, note, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'manual')`,
    ).run(...args);
  }
  return { ok: true };
}

export function deleteInstalment(db: DB, id: number): { ok: boolean } {
  db.prepare('DELETE FROM card_instalments WHERE id = ?').run(id);
  return { ok: true };
}

const dow = (iso: string) => new Date(iso + 'T00:00:00Z').getUTCDay();
const addDays = (iso: string, n: number) => new Date(Date.parse(iso) + n * 86400_000).toISOString().slice(0, 10);

/** Sunday and Saturday push a direct debit to the next business day. */
function shiftToBusinessDay(iso: string): string {
  const d = dow(iso);
  return d === 0 ? addDays(iso, 1) : d === 6 ? addDays(iso, 2) : iso;
}

function onDay(year: number, month: number, day: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
}

/**
 * The next due occurrence still to be debited: its nominal date (which names the
 * cycle -- closing date, instalment month) and the business-day shifted debit
 * date, the first on or after `today`. Starts a month back, because a due day
 * at the end of a month can be debited in the next one: October 31, 2026 is a
 * Saturday, so on November 1 the October occurrence is still to come, on the 2nd.
 */
export function dueOccurrence(day: number, today: string): { nominal: string; debit: string } {
  const [y, m] = today.split('-').map(Number) as [number, number];
  for (let k = -1; k <= 2; k++) {
    const t = y * 12 + (m - 1) + k;
    const nominal = onDay(Math.floor(t / 12), (t % 12) + 1, day);
    const debit = shiftToBusinessDay(nominal);
    if (debit >= today) return { nominal, debit };
  }
  throw new Error(`no due occurrence for day ${day} after ${today}`);
}

/** The latest date before `due` whose day of month is `day` (clamped to the month's length). */
function closingBefore(day: number, due: string): string {
  const [y, m] = due.split('-').map(Number) as [number, number];
  const here = onDay(y, m, day);
  return here < due ? here : onDay(m === 1 ? y - 1 : y, m === 1 ? 12 : m - 1, day);
}

interface NextDebit {
  date: string;
  /** A week past it: a payment up to here is one for this debit (banks debit on the next business day), a later one is for the next. */
  until: string;
  closing: string | null;
  amount: D.Dec;
  planned: D.Dec;
}

/**
 * A card's next debit: when, and what is still owed for it. One figure for
 * 信用卡, the planned payments on 帳戶 and the shortfall reminder.
 *
 *   - Owed as of today. The balance of the account runs to the last row, so a
 *     payment or purchase entered with a later date would already be in it.
 *   - With a closing day, the cycle is the one this due date settles (the last
 *     closing date before it). Once that date has passed the evidence is the
 *     statement: the balance at the closing, less what has been paid into the
 *     card since. Before it, or with no closing day, it is an estimate:
 *     everything owed today. Instalment periods after this due month come off,
 *     for plans bought by the date the balance is taken.
 *   - A payment already made only lowers what is owed. A date says nothing about
 *     settlement: a token payment leaves the rest due, a full one leaves nothing,
 *     and the previous debit landing a day late is just a payment.
 *   - Payments entered after today come off too, up to `until`. 週期收支 that pay
 *     into the card by then are `planned`; one without an amount adds nothing.
 */
function nextDebit(db: DB, card: { id: number; dueDay: number; closingDay: number | null }, plans: Instalment[], today: string): NextDebit {
  // The nominal due date names the cycle (closing date, instalment month); the
  // shifted one is when the bank actually debits.
  const { nominal, debit } = dueOccurrence(card.dueDay, today);
  const until = addDays(debit, 7);
  const closing = card.closingDay ? closingBefore(card.closingDay, nominal) : null;
  const basis = closing !== null && closing <= today ? closing : today;
  const { minor } = db
    .prepare(
      `SELECT -a.initial_balance
              - COALESCE((SELECT SUM(CASE WHEN type = 'transfer' THEN -amount ELSE amount END) FROM transactions
                           WHERE account_id = a.id AND bill_id IS NULL AND date <= @basis), 0)
              - COALESCE((SELECT SUM(transfer_amount) FROM transactions
                           WHERE to_account_id = a.id AND bill_id IS NULL AND date <= @basis), 0)
              - COALESCE((SELECT SUM(transfer_amount) FROM transactions
                           WHERE to_account_id = a.id AND bill_id IS NULL AND type = 'transfer' AND date > @basis AND date <= @until), 0) AS minor
         FROM accounts a WHERE a.id = @card`,
    )
    .get({ card: card.id, basis, until }) as { minor: number };
  // A plan's purchase sits in that balance at its whole amount once it is
  // bought by the basis date, but only periods up to this due month are billed
  // now. Periods after it come off -- for those purchases only: a plan bought
  // after the closing was never in the balance, and taking its principal off
  // would cancel unrelated debt.
  const later = D.sum(
    plans
      .filter((p) => p.purchaseDate <= basis)
      .flatMap((p) => p.schedule.filter((x) => x.dueDate.slice(0, 7) > nominal.slice(0, 7)).map((x) => x.amount)),
  );
  const bills = db
    .prepare(
      `SELECT b.next_date AS next, b.frequency, b.number_of_payments AS n, t.date AS typed, COALESCE(t.transfer_amount, t.amount) AS minor
         FROM bills b JOIN transactions t ON t.bill_id = b.id
        WHERE t.to_account_id = ? AND t.type = 'transfer'`,
    )
    .all(card.id) as Array<{ next: string; frequency: string; n: number | null; typed: string; minor: number }>;
  const planned = D.sum(
    bills.map((b) => D.fromMinor(b.minor) * BigInt(occurrences(b.next, b.frequency, today, until, b.n, scheduleDay(b.next, b.typed)).length)),
  );
  return { date: debit, until, closing, amount: D.fromMinor(minor) - later, planned };
}

/** The next occurrence of `day`, business-day shifted, strictly after `today`. */
export function nextDueDate(day: number, today: string): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  for (const [yy, mm] of [
    [y, m],
    [m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1],
  ] as Array<[number, number]>) {
    const d = shiftToBusinessDay(onDay(yy, mm, day));
    if (d >= today) return d;
  }
  return shiftToBusinessDay(onDay(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, day));
}

interface Derived {
  dueDay: number;
  hits: number;
  total: number;
  payFromId: number | null;
}

/**
 * Modal day-of-month of the payments into each card, since `from`.
 *
 * Payments that fell on a weekend are pulled back to the nominal day before
 * counting, so a Sunday-shifted debit reinforces the pattern instead of
 * blurring it.
 */
export function derivePaymentDays(db: DB, from = '2024-01-01'): Map<number, Derived> {
  const rows = db
    .prepare(
      `SELECT ta.id AS card, t.date, t.account_id AS payFrom
         FROM transactions t JOIN accounts ta ON ta.id = t.to_account_id
        WHERE ta.asset_class = 'credit' AND t.bill_id IS NULL AND t.date >= ?
        ORDER BY t.date`,
    )
    .all(from) as Array<{ card: number; date: string; payFrom: number }>;

  const byCard = new Map<number, { days: number[]; sources: number[] }>();
  for (const r of rows) {
    // Undo the business-day shift: a payment on Monday the 13th when the 12th
    // was a Sunday is a 12th payment.
    let day = Number(r.date.slice(8));
    const d = dow(r.date);
    if (d === 1) {
      const back2 = addDays(r.date, -2);
      const back1 = addDays(r.date, -1);
      if (back2.slice(0, 7) === r.date.slice(0, 7)) day = Number(back2.slice(8));
      else if (back1.slice(0, 7) === r.date.slice(0, 7)) day = Number(back1.slice(8));
    }
    const e = byCard.get(r.card) ?? { days: [], sources: [] };
    e.days.push(day);
    e.sources.push(r.payFrom);
    byCard.set(r.card, e);
  }

  const out = new Map<number, Derived>();
  for (const [card, e] of byCard) {
    if (e.days.length < 3) continue;
    const mode = <T>(xs: T[]): T => {
      const c = new Map<T, number>();
      for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1);
      return [...c].sort((a, b) => b[1] - a[1])[0]![0];
    };
    // Monday-shift undoing leaves a ±1 spread; count a day as a hit if it is
    // within one of the mode, which is the real precision available here.
    const dueDay = mode(e.days);
    const hits = e.days.filter((d) => Math.abs(d - dueDay) <= 1).length;
    out.set(card, { dueDay, hits, total: e.days.length, payFromId: mode(e.sources) });
  }
  return out;
}

/**
 * Write derived terms for cards that have none.
 *
 * Anything the user set by hand (`due_day_source = 'manual'`) is left alone, the
 * same rule as `accounts.name_overridden`.
 */
export function seedCardTerms(db: DB): number {
  const derived = derivePaymentDays(db);
  const ins = db.prepare(
    `INSERT INTO credit_cards (account_id, due_day, due_day_source, due_hits, due_total, pay_from_id, autopay)
     VALUES (?, ?, 'derived', ?, ?, ?, 1)
     ON CONFLICT(account_id) DO UPDATE SET
       due_day     = CASE WHEN credit_cards.due_day_source = 'manual' THEN credit_cards.due_day ELSE excluded.due_day END,
       due_hits    = excluded.due_hits,
       due_total   = excluded.due_total,
       pay_from_id = CASE WHEN credit_cards.due_day_source = 'manual' THEN credit_cards.pay_from_id ELSE excluded.pay_from_id END`,
  );
  let n = 0;
  db.transaction(() => {
    for (const [card, d] of derived) {
      ins.run(card, d.dueDay, d.hits, d.total, d.payFromId);
      n++;
    }
  })();
  return n;
}

export interface SaveCardInput {
  accountId: number;
  closingDay?: number | null;
  dueDay?: number | null;
  payFromId?: number | null;
  autopay?: boolean;
  note?: string | null;
}

export function saveCard(db: DB, input: SaveCardInput): { ok: boolean; error?: string } {
  const day = (v: number | null | undefined) => (v && v >= 1 && v <= 31 ? v : null);
  if (input.dueDay != null && !day(input.dueDay)) return { ok: false, error: t('繳款日必須是 1–31') };
  if (input.closingDay != null && !day(input.closingDay)) return { ok: false, error: t('結帳日必須是 1–31') };
  db.prepare(
    `INSERT INTO credit_cards (account_id, closing_day, due_day, due_day_source, pay_from_id, autopay, note)
     VALUES (?, ?, ?, 'manual', ?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       closing_day = excluded.closing_day, due_day = excluded.due_day,
       due_day_source = 'manual', pay_from_id = excluded.pay_from_id,
       autopay = excluded.autopay, note = excluded.note`,
  ).run(
    input.accountId,
    day(input.closingDay),
    day(input.dueDay),
    input.payFromId ?? null,
    input.autopay === false ? 0 : 1,
    input.note?.trim() || null,
  );
  return { ok: true };
}

/**
 * Live status of every card that is still in use.
 *
 * "In use" means open with activity in the last year -- twenty of the thirty-four
 * are historical and listing them would bury the ones that matter.
 */
export function cardStatuses(db: DB, opts: { today?: string; all?: boolean } = {}): CardStatus[] {
  const today = opts.today ?? ledgerToday();
  const cutoff = `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;

  const rows = db
    .prepare(
      `SELECT a.id, a.name, a.currency, a.initial_balance,
              cc.closing_day, cc.due_day, cc.due_day_source, cc.due_hits, cc.due_total,
              cc.pay_from_id, cc.autopay, cc.note,
              pf.name AS payFrom,
              COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END)
                          FROM transactions t WHERE t.account_id = a.id AND t.bill_id IS NULL), 0) AS out_minor,
              COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                         WHERE t.to_account_id = a.id AND t.bill_id IS NULL), 0) AS in_minor,
              (SELECT MAX(t.date) FROM transactions t
                WHERE (t.account_id = a.id OR t.to_account_id = a.id) AND t.bill_id IS NULL) AS lastActivity
         FROM accounts a
         LEFT JOIN credit_cards cc ON cc.account_id = a.id
         LEFT JOIN accounts pf ON pf.id = cc.pay_from_id
        WHERE a.asset_class = 'credit' AND a.is_closed = 0`,
    )
    .all() as Array<{
    id: number;
    name: string;
    currency: string;
    initial_balance: number;
    closing_day: number | null;
    due_day: number | null;
    due_day_source: string | null;
    due_hits: number | null;
    due_total: number | null;
    pay_from_id: number | null;
    autopay: number | null;
    note: string | null;
    payFrom: string | null;
    out_minor: number;
    in_minor: number;
    lastActivity: string | null;
  }>;

  const scheduledStmt = db.prepare(
    `SELECT t.date, t.transfer_amount AS minor, a.name AS fromName
       FROM transactions t JOIN accounts a ON a.id = t.account_id
      WHERE t.to_account_id = ? AND t.bill_id IS NULL AND t.date >= ?
      ORDER BY t.date LIMIT 1`,
  );
  const lastStmt = db.prepare(
    `SELECT t.date, t.transfer_amount AS minor FROM transactions t
      WHERE t.to_account_id = ? AND t.bill_id IS NULL AND t.date < ?
      ORDER BY t.date DESC LIMIT 3`,
  );

  const allPlans = cardInstalments(db, undefined, today);

  return rows
    .filter((r) => opts.all || (r.lastActivity !== null && r.lastActivity >= cutoff))
    .map((r) => {
      const balance = D.fromMinor(r.initial_balance + r.out_minor + r.in_minor);
      const plans = allPlans.filter((p) => p.accountId === r.id);
      const next = r.due_day ? nextDebit(db, { id: r.id, dueDay: r.due_day, closingDay: r.closing_day }, plans, today) : null;
      const sch = scheduledStmt.get(r.id, today) as { date: string; minor: number; fromName: string } | undefined;
      return {
        accountId: r.id,
        name: r.name,
        currency: r.currency,
        closingDay: r.closing_day,
        dueDay: r.due_day,
        dueDaySource: r.due_day_source,
        dueConfidence: r.due_total ? { hits: r.due_hits ?? 0, total: r.due_total } : null,
        payFromId: r.pay_from_id,
        payFrom: r.payFrom,
        autopay: r.autopay !== 0,
        note: r.note,
        // Owed is stored negative; report it the way a statement does, so a
        // negative outstanding means the card is in credit.
        outstanding: -balance,
        instalments: plans,
        instalmentOutstanding: D.sum(plans.map((p) => p.outstanding)),
        nextPayment: next?.amount ?? null,
        nextClosing: next?.closing ?? null,
        planned: next?.planned ?? D.ZERO,
        nextDue: next?.date ?? null,
        payUntil: next?.until ?? null,
        daysToDue: next ? Math.round((Date.parse(next.date) - Date.parse(today)) / 86400_000) : null,
        scheduled: sch
          ? { date: sch.date, amount: D.fromMinor(sch.minor), from: sch.fromName }
          : null,
        lastPayments: (lastStmt.all(r.id, today) as Array<{ date: string; minor: number }>).map((p) => ({
          date: p.date,
          amount: D.fromMinor(p.minor),
        })),
        lastActivity: r.lastActivity,
      };
    })
    .sort((a, b) => {
      if (a.nextDue && b.nextDue) return a.nextDue < b.nextDue ? -1 : a.nextDue > b.nextDue ? 1 : 0;
      return a.nextDue ? -1 : b.nextDue ? 1 : a.name < b.name ? -1 : 1;
    });
}
