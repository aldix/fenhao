/**
 * Recurring income and expenses.
 *
 * A "bill" is a `bills` row plus one transaction carrying its `bill_id`. That
 * transaction is a *template*, not a ledger entry: it names the account, the
 * amount, the category and (for transfers) the destination. Every balance
 * query in the app filters `bill_id IS NULL`, which is what keeps templates out
 * of the books -- break that filter and every balance in the app shifts.
 *
 * AceMoney owns the eleven imported bills. Anything added here gets
 * `origin = 'app'` and an id above 900,000 so re-importing the ledger leaves it
 * alone, the same arrangement as accounts and transactions.
 *
 * Posting a period, or skipping it, moves the schedule on and uses one of its
 * remaining payments. Each time that is written down (`bill_postings`: the
 * period, the rows, the schedule before and after), and an undo goes by that
 * record alone. It is not worked out from the entry: the day it was paid is not
 * the day it was due, and what was skipped or edited since leaves no trace there.
 */
import { createHash } from 'node:crypto';
import { getMeta, setMeta, type DB } from './db.js';
import { couponSteps } from './bonds.js';
import { allLoans, outstanding, rateAt } from './loans.js';
import * as D from './decimal.js';
import { APP_ID_BASE, dateError, isTradeAccount, transferReceives, writeError } from './entry.js';
import { entryGroup, groupKey, postingProblem, rememberDeletion, removeRows, type PostingPart, type PostingRecord } from './entry-group.js';
import { investmentIncomeSql } from './income.js';
import { rateLookup } from './networth.js';
import { postingCategory, roleIds, unmappedMessage } from './roles.js';
import { listSep, t } from './i18n/index.js';
import { ledgerToday } from './today.js';

/** AceMoney's bill ids are two digits; nothing it produces can reach this. */
export const APP_BILL_BASE = 900_000;

/**
 * How much notice a recurring payment gets.
 *
 * Three days, because the point is to have time to move money. A large bill
 * due on the 15th or a rent payment due on the 1st: finding out on the day is
 * finding out too late if the account is short, and an inter-bank transfer does
 * not always clear same-day.
 */
export const DUE_LOOKAHEAD_DAYS = 3;

export interface Frequency {
  key: string;
  label: string;
  /** Month-stepped frequencies keep their day-of-month; day-stepped ones drift. */
  months?: number;
  days?: number;
}

export const FREQUENCIES: Frequency[] = [
  { key: 'monthly', get label() { return t('每月'); }, months: 1 },
  { key: 'twice_a_month', get label() { return t('每月兩次'); }, days: 15 },
  { key: 'bimonthly', get label() { return t('每兩個月'); }, months: 2 },
  { key: 'quarterly', get label() { return t('每季'); }, months: 3 },
  { key: 'four_monthly', get label() { return t('每四個月'); }, months: 4 },
  { key: 'semiannually', get label() { return t('每半年'); }, months: 6 },
  { key: 'yearly', get label() { return t('每年'); }, months: 12 },
  { key: 'biennially', get label() { return t('每兩年'); }, months: 24 },
  { key: 'weekly', get label() { return t('每週'); }, days: 7 },
  { key: 'biweekly', get label() { return t('每兩週'); }, days: 14 },
  { key: 'three_weekly', get label() { return t('每三週'); }, days: 21 },
  { key: 'four_weekly', get label() { return t('每四週'); }, days: 28 },
  { key: 'daily', get label() { return t('每天'); }, days: 1 },
];

const FREQ = new Map(FREQUENCIES.map((f) => [f.key, f]));

export const freqLabel = (key: string): string => FREQ.get(key)?.label ?? key;

/** Goes by months, on its day of the month (scheduleDay). The others go by days. */
const byMonths = (key: string): boolean => !!FREQ.get(key)?.months;

/** `day`: of the month, where it is not the date's own; a shorter month ends before it. */
export function addMonths(iso: string, n: number, day?: number): string {
  const [y, m, own] = iso.split('-').map(Number) as [number, number, number];
  const t = y * 12 + (m - 1) + n;
  const yy = Math.floor(t / 12);
  const mm = (t % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(day ?? own, last)).padStart(2, '0')}`;
}

/**
 * The day of the month a schedule is for. Its template keeps the date that was
 * typed, while `next_date` moves on and stops at the end of a shorter month: on
 * February 28 that tells one due on the 31st from one due on the 28th. A next
 * date on any other day was set since, and stands for itself.
 */
export function scheduleDay(nextDate: string, typed: string): number {
  const day = Number(typed.slice(8));
  return addMonths(nextDate, 0, day) === nextDate ? day : Number(nextDate.slice(8));
}

const addDays = (iso: string, n: number) => new Date(Date.parse(iso) + n * 86400_000).toISOString().slice(0, 10);

/** Payments per year -- the basis for every "per month" figure on the page. */
export function perYear(frequency: string): number {
  const f = FREQ.get(frequency);
  if (!f) return 12;
  return f.months ? 12 / f.months : 365.25 / (f.days ?? 30);
}

/** What this bill costs per month, whatever its actual cadence. */
export function monthlyEquivalent(amount: D.Dec, frequency: string): D.Dec {
  return D.div(D.mul(amount, D.parse(String(perYear(frequency)))), D.parse('12'));
}

/**
 * Every occurrence in `[from, to]`.
 *
 * Month-stepped frequencies advance by months so a bill due on the 25th stays
 * on the 25th; day-stepped ones advance by days. The previous version treated
 * every non-month frequency as one-off, so a weekly bill contributed a single
 * payment to a 45-day cash projection instead of six.
 *
 * `remaining`: payments left, counted from next_date. A 15-period rosca on its
 * 14th instalment owes two more, not one a month until the heat death of the
 * universe -- without this the cash projection and the monthly totals carry an
 * obligation that has already ended. `day`: scheduleDay().
 */
export function occurrences(
  nextDate: string,
  frequency: string,
  from: string,
  to: string,
  remaining: number | null = null,
  day?: number,
): string[] {
  const f = FREQ.get(frequency);
  const out: string[] = [];
  // Each one is counted from next_date, not from the one before: that may have
  // been cut short by its month. A next_date that has slipped into the past
  // still recurs, and is walked forward rather than dropped.
  for (let k = 0; k < Math.min(remaining ?? Infinity, 800); k++) {
    const d = f?.months ? addMonths(nextDate, f.months * k, day) : addDays(nextDate, (f?.days ?? 30) * k);
    if (d > to) break;
    if (d >= from) out.push(d);
  }
  return out;
}

/**
 * A bill with no instalments left is over. It stays on the 週期收支 page as
 * history, but must not be projected, counted, or offered for posting.
 */
export function isFinished(b: { numberOfPayments: number | null }): boolean {
  return b.numberOfPayments !== null && b.numberOfPayments <= 0;
}

export interface Bill {
  id: number;
  origin: string;
  nextDate: string;
  /** The day of the month it is for, also while nextDate is the last day of a shorter one (scheduleDay). */
  day: number;
  frequency: string;
  automatic: boolean;
  /** Holding this distribution pays out of, when it is one. */
  securityId: number | null;
  numberOfPayments: number | null;
  transactionId: number;
  type: 'income' | 'expense' | 'transfer';
  /** Signed, exactly as stored: expense negative, income and transfers positive. */
  amount: D.Dec;
  transferAmount: D.Dec | null;
  accountId: number;
  account: string;
  /** The obligation's currency -- the bill's own if set, else the account's. */
  currency: string;
  /** True when the bill is denominated differently from the account it is paid from. */
  foreign: boolean;
  accountCurrency: string;
  toAccountId: number | null;
  toAccount: string | null;
  toCurrency: string | null;
  categoryId: number | null;
  category: string | null;
  /** The category is in the investment-income group (category role `investment_income`). */
  investmentIncome: boolean;
  payeeId: number | null;
  payee: string | null;
  comment: string | null;
  /** Where it goes: the destination account, or the category. */
  target: string;
  toAssetClass: string | null;
  /**
   * What this obligation *is*, which is not the same as its transaction type.
   * The mortgage and the rosca are transfers in the ledger but money leaving
   * the household every month as far as the user is concerned, and the fund purchases are
   * savings rather than spending. Grouping by destination answers "how much
   * must go out this month" without mislabelling any of them as expenses. An
   * expense bill filed under a mortgage role (principal or interest paid
   * straight from the bank) is a loan payment too, and goes with the debt.
   */
  bucket: 'income' | 'spending' | 'debt' | 'saving' | 'other';
  /** Signed monthly equivalent in the bill's own currency. */
  perMonth: D.Dec;
}

/** AceMoney gives every bill template transaction this same uid. */
export const ZERO_UID = '00000000-0000-0000-0000-000000000000';

/** This uid tells one entry or schedule of an AceMoney file from the others. Without one, or with the zeros, nothing does. */
export const ownUid = (uid: string | null): uid is string => !!uid && uid !== ZERO_UID;

/** This schedule is of an AceMoney file. One that was made here has no uid, and a number of the app's. */
export const isImportedBill = (b: { id: number; uid: string | null }): boolean => b.uid !== null || b.id < APP_BILL_BASE;

/**
 * SQL: the schedules that something was done to here, by the row that is left of
 * it: a posting, also an undone one, a skip, or the template as the form saved
 * it. What a card statement did marks the schedule itself (`takeOver`).
 */
export const CHANGED_BILLS = `SELECT from_bill FROM transactions WHERE from_bill IS NOT NULL
  UNION SELECT bill_id FROM transactions WHERE bill_id IS NOT NULL AND origin = 'app' UNION SELECT bill_id FROM bill_postings`;

/**
 * The schedules that came from an AceMoney file without a uid of their own, and
 * that nothing was done to. Once something is, there is no telling which one of
 * a file it is, and none can be imported any more (`passedOver` in
 * import-ledger.ts): to be said before.
 */
export const namelessBills = (db: DB): Set<number> =>
  new Set(
    (db.prepare(`SELECT id, uid FROM bills WHERE origin = 'acemoney' AND id NOT IN (${CHANGED_BILLS})`).all() as Array<{ id: number; uid: string | null }>)
      .filter((b) => !ownUid(b.uid))
      .map((b) => b.id),
  );

const SAVING_CLASSES = new Set(['equity', 'fund', 'bond', 'structured', 'insurance', 'pension', 'rosca']);

export function listBills(db: DB): Bill[] {
  const rows = db
    .prepare(
      `SELECT b.id, b.origin, b.next_date, b.frequency, b.automatic, b.number_of_payments, b.currency AS billCurrency,
              b.security_id AS securityId,
              t.id AS tid, t.date AS typed, t.type, t.amount, t.transfer_amount, t.comment,
              t.account_id, t.to_account_id, t.payee_id,
              a.name AS account, a.currency, ta.name AS toAccount, ta.currency AS toCurrency, ta.asset_class AS toClass,
              s.category_id, c.full_name AS category, p.name AS payee,
              s.category_id IN ${roleIds(['investment_income'])} AS inv,
              s.category_id IN ${roleIds(['mortgage_interest', 'mortgage_principal'])} AS loanCost
         FROM bills b
         JOIN transactions t ON t.bill_id = b.id
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN accounts ta ON ta.id = t.to_account_id
         LEFT JOIN transaction_splits s ON s.transaction_id = t.id
         LEFT JOIN categories c ON c.id = s.category_id
         LEFT JOIN payees p ON p.id = t.payee_id
        ORDER BY b.next_date, b.id`,
    )
    .all() as Array<Record<string, never>>;

  return (rows as unknown as Array<{
    id: number;
    origin: string;
    next_date: string;
    frequency: string;
    automatic: number;
    number_of_payments: number | null;
    billCurrency: string | null;
    securityId: number | null;
    tid: number;
    typed: string;
    type: Bill['type'];
    amount: number;
    transfer_amount: number | null;
    comment: string | null;
    account_id: number;
    to_account_id: number | null;
    payee_id: number | null;
    account: string;
    currency: string;
    toAccount: string | null;
    toCurrency: string | null;
    toClass: string | null;
    category_id: number | null;
    category: string | null;
    payee: string | null;
    inv: number | null;
    loanCost: number | null;
  }>).map((r) => {
    const amount = D.fromMinor(r.amount);
    const bucket: Bill['bucket'] =
      r.type === 'income'
        ? 'income'
        : r.type === 'expense'
          ? r.loanCost
            ? 'debt'
            : 'spending'
          : r.toClass === 'loan' || r.toClass === 'credit'
            ? 'debt'
            : SAVING_CLASSES.has(r.toClass ?? '')
              ? 'saving'
              : 'other';
    return {
      id: r.id,
      origin: r.origin,
      nextDate: r.next_date,
      day: byMonths(r.frequency) ? scheduleDay(r.next_date, r.typed) : Number(r.next_date.slice(8)),
      frequency: r.frequency,
      automatic: !!r.automatic,
      securityId: r.securityId,
      numberOfPayments: r.number_of_payments,
      transactionId: r.tid,
      type: r.type,
      amount,
      transferAmount: r.transfer_amount === null ? null : D.fromMinor(r.transfer_amount),
      accountId: r.account_id,
      account: r.account,
      currency: r.billCurrency ?? r.currency,
      foreign: !!r.billCurrency && r.billCurrency !== r.currency,
      accountCurrency: r.currency,
      toAccountId: r.to_account_id,
      toAccount: r.toAccount,
      toCurrency: r.toCurrency,
      categoryId: r.category_id,
      category: r.category,
      investmentIncome: r.inv === 1,
      payeeId: r.payee_id,
      payee: r.payee,
      comment: r.comment,
      target: r.toAccount ?? r.category ?? t('（未分類）'),
      toAssetClass: r.toClass,
      bucket,
      // A transfer is neither income nor expense at the household level, so its
      // monthly equivalent is reported but excluded from the income/expense
      // totals -- see `summarise`.
      perMonth: monthlyEquivalent(amount, r.frequency),
    };
  });
}

export interface BillInput {
  id?: number | null;
  type: Bill['type'];
  accountId: number;
  amount: string;
  toAccountId?: number | null;
  transferAmount?: string | null;
  categoryId?: number | null;
  payeeId?: number | null;
  comment?: string | null;
  nextDate: string;
  frequency: string;
  automatic?: boolean;
  /** Set on a fund or bond distribution so posting can tag the holding. */
  securityId?: number | null;
  numberOfPayments?: number | null;
  /** Set only when the obligation is denominated other than in the account's currency. */
  currency?: string | null;
  /** billRev() of the schedule the form was filled from. */
  rev?: string | null;
}

export interface BillResult {
  ok: boolean;
  id?: number;
  error?: string;
}

/**
 * A schedule as a form, a draft or a statement saw it. Whatever is written from
 * that carries it along, and is refused when the schedule has moved on or was
 * changed since: a page sent twice, or a second window, must not count as the
 * next payment.
 */
export interface Seen {
  /** The occurrence it is about: the next date as it stood. */
  period?: string | null;
  /** billRev() as it stood. */
  rev?: string | null;
}

/** A schedule and its template in one word, to tell whether either has changed since someone looked. */
export function billRev(db: DB, id: number): string | null {
  const row = db
    .prepare(
      `SELECT b.uid, b.next_date, b.frequency, b.automatic, b.number_of_payments, b.currency, b.security_id,
              t.id, t.type, t.amount, t.transfer_amount, t.comment, t.account_id, t.to_account_id, t.payee_id,
              (SELECT json_group_array(json_array(category_id, amount)) FROM transaction_splits WHERE transaction_id = t.id)
         FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE b.id = ?`,
    )
    .raw()
    .get(id);
  return row ? createHash('sha256').update(JSON.stringify([id, row])).digest('hex').slice(0, 16) : null;
}

/** Why nothing can be written from what the caller saw; null while the schedule still stands there. */
function movedOn(db: DB, id: number, next: string, seen: Seen): string | null {
  if (seen.period && seen.period !== next) {
    const since = db
      .prepare('SELECT kind FROM bill_postings WHERE bill_id = ? AND period = ? AND undone_at IS NULL ORDER BY id DESC LIMIT 1')
      .get(id, seen.period) as { kind: PostingRecord['kind'] } | undefined;
    if (since)
      return since.kind === 'post'
        ? t('{period} 這一期已經過帳了，沒有再寫一次。排程現在的下一期是 {next}。', { period: seen.period, next })
        : t('{period} 這一期已經跳過了，這次什麼都沒有寫。排程現在的下一期是 {next}。', { period: seen.period, next });
  }
  if ((seen.period ?? next) !== next || (seen.rev && seen.rev !== billRev(db, id)))
    return t('這個排程在你打開之後變過了，這次什麼都沒有寫。請重新整理，看過現在的內容再做一次（現在的下一期是 {next}）。', { next });
  return null;
}

const finishedError = () => t('這個排程的期數已經用完，沒有下一期了。要繼續的話，請到排程的修改頁改「剩餘期數」。');

function toMinor(v: string): bigint {
  return D.toMinor(D.parse(v.replace(/[, ]/g, '')));
}

export function validateBill(input: BillInput): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.nextDate)) return t('下次日期格式須為 YYYY-MM-DD');
  if (!FREQ.has(input.frequency)) return t('週期不正確');
  if (!['income', 'expense', 'transfer'].includes(input.type)) return t('類型不正確');
  if (!input.accountId) return t('請選擇帳戶');
  const raw = (input.amount ?? '').replace(/[, ]/g, '');
  if (!/^\d+(\.\d+)?$/.test(raw)) return t('金額必須是數字');
  if (Number(raw) < 0) return t('金額不可為負，用「支出」表示付款');
  if (input.type === 'transfer') {
    if (!input.toAccountId) return t('轉帳需要選擇轉入帳戶');
    if (input.toAccountId === input.accountId) return t('轉出與轉入不能是同一個帳戶');
  }
  // No limit is blank. Zero is a schedule that is over, which only one that ran can be.
  const left = input.numberOfPayments ?? null;
  if (left !== null && (!Number.isInteger(left) || left < (input.id ? 0 : 1)))
    return input.id ? t('剩餘期數要是整數；沒有期限就留空') : t('剩餘期數要是 1 以上的整數；沒有期限就留空');
  return null;
}

/** `meta`: the highest id a deleted schedule had. */
const LAST_BILL = 'last_deleted_bill';

/**
 * Create or update a bill and its template transaction together.
 *
 * Imported bills stay editable. One edited here is the app's from then on, like
 * an edited entry: the next import leaves it as it is (import-ledger.ts).
 */
export function saveBill(db: DB, input: BillInput): BillResult {
  const err = validateBill(input);
  if (err) return { ok: false, error: err };

  const magnitude = toMinor(input.amount);
  const amount = input.type === 'expense' ? -magnitude : magnitude;

  try {
    // Immediate: the schedule that is compared with the form is the one that is overwritten.
    return db.transaction((): BillResult => {
      // With no amount there is nothing to exchange yet: both are filled in each time.
      const arrives = input.type !== 'transfer' ? null : magnitude === 0n && !input.transferAmount?.trim() ? { minor: 0n } : transferReceives(db, input.accountId, input.toAccountId!, magnitude, input.transferAmount);
      if (arrives && 'error' in arrives) return { ok: false, error: arrives.error };
      const transferAmount = arrives?.minor ?? null;
      let id: number;
      let tid: number;
      let typed = input.nextDate;
      if (input.id) {
        const row = db.prepare('SELECT b.id, b.next_date, b.frequency, t.id AS tid, t.date AS typed FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE b.id = ?')
          .get(input.id) as { id: number; next_date: string; frequency: string; tid: number; typed: string } | undefined;
        if (!row) return { ok: false, error: t('找不到這筆週期收支') };
        const moved = movedOn(db, row.id, row.next_date, { rev: input.rev });
        if (moved) return { ok: false, error: moved };
        id = row.id;
        tid = row.tid;
        // The date left as it was: still for the day it was for (scheduleDay), also every quarter from now on.
        if (row.next_date === input.nextDate && byMonths(row.frequency) && byMonths(input.frequency)) typed = row.typed;
      } else {
        const nb = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM bills').get() as { m: number };
        const nt = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM transactions').get() as { m: number };
        // Never an id that was used before: agent journals keep the number of a schedule that may be gone.
        id = Math.max(APP_BILL_BASE, nb.m + 1, Number(getMeta(db, LAST_BILL) ?? 0) + 1);
        tid = Math.max(APP_ID_BASE, nt.m + 1);
      }
      if (input.id) {
        db.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(tid);
        db.prepare(
          'UPDATE bills SET next_date = ?, frequency = ?, automatic = ?, number_of_payments = ?, currency = ?, security_id = ? WHERE id = ?',
        ).run(
          input.nextDate, input.frequency, input.automatic ? 1 : 0, input.numberOfPayments ?? null,
          input.currency?.trim() || null, input.securityId ?? null, id,
        );
      } else {
        db.prepare(
          `INSERT INTO bills (id, uid, next_date, frequency, automatic, number_of_payments, origin, currency, security_id)
           VALUES (?, NULL, ?, ?, ?, ?, 'app', ?, ?)`,
        ).run(
          id, input.nextDate, input.frequency, input.automatic ? 1 : 0, input.numberOfPayments ?? null,
          input.currency?.trim() || null, input.securityId ?? null,
        );
      }
      // The template there is keeps its row, and with it the tags it was imported with, which the form does not show.
      db.prepare(
        `INSERT INTO transactions
           (id, uid, date, type, amount, transfer_amount, comment, account_id, state,
            to_account_id, to_state, payee_id, bill_id, origin)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'uncleared', ?, ?, ?, ?, 'app')
         ON CONFLICT(id) DO UPDATE SET
           uid = excluded.uid, date = excluded.date, type = excluded.type, amount = excluded.amount, transfer_amount = excluded.transfer_amount,
           comment = excluded.comment, account_id = excluded.account_id, state = excluded.state, to_account_id = excluded.to_account_id,
           to_state = excluded.to_state, payee_id = excluded.payee_id, origin = excluded.origin`,
      ).run(
        tid,
        typed,
        input.type,
        Number(amount),
        transferAmount === null ? null : Number(transferAmount),
        input.comment?.trim() || null,
        input.accountId,
        input.toAccountId ?? null,
        input.type === 'transfer' ? 'uncleared' : null,
        input.payeeId ?? null,
        id,
      );
      if (input.type !== 'transfer' && input.categoryId) {
        db.prepare(
          'INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)',
        ).run(tid, input.categoryId, Number(amount));
      }
      return { ok: true, id };
    }).immediate();
  } catch (e) {
    return { ok: false, error: writeError(e) };
  }
}

/**
 * An imported schedule changed in the app is the app's from then on: the next
 * AceMoney import would put the old amount back, or a date that was skipped
 * here. The import passes over it by its uid, which stays. A posting and an edit
 * need no mark, because they leave a row that says as much (import-ledger.ts).
 */
export function takeOver(db: DB, billId: number): void {
  db.prepare("UPDATE bills SET origin = 'app' WHERE id = ?").run(billId);
  db.prepare("UPDATE transactions SET origin = 'app' WHERE bill_id = ?").run(billId);
}

/**
 * Move one occurrence past without writing anything.
 *
 * The month a bill genuinely did not happen -- the rosca someone else won, a
 * card with nothing on it -- has no honest ledger entry, so posting a zero is
 * wrong and leaving it due is a reminder that never clears. This is the third
 * option. It uses one of the remaining payments like a posting does: a skipped
 * rosca month is still a month of the rosca gone. Returns the record of it.
 */
export function skipBill(db: DB, id: number, seen: Seen = {}): BillResult & { record?: number } {
  try {
    return db.transaction((): BillResult & { record?: number } => {
      const b = db
        .prepare('SELECT b.next_date, b.frequency, b.number_of_payments AS n, t.date AS typed FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE b.id = ?')
        .get(id) as { next_date: string; frequency: string; n: number | null; typed: string } | undefined;
      if (!b) return { ok: false, error: t('找不到這筆週期收支') };
      const refused = movedOn(db, id, b.next_date, seen) ?? (b.n !== null && b.n <= 0 ? finishedError() : null);
      if (refused) return { ok: false, error: refused };
      takeOver(db, id);
      return { ok: true, id, record: advance(db, { id, nextDate: b.next_date, day: scheduleDay(b.next_date, b.typed), frequency: b.frequency, numberOfPayments: b.n }, 'skip', 0) };
    }).immediate();
  } catch (e) {
    return { ok: false, error: writeError(e) };
  }
}

/** Write down that a period was posted or skipped. `moved`: null when the schedule stays where it is. */
function recordPeriod(
  db: DB,
  billId: number,
  kind: PostingRecord['kind'],
  period: string,
  entries: number,
  moved: { frequency: string; before: number | null; next: string; after: number | null } | null,
): number {
  return Number(
    db
      .prepare(
        `INSERT INTO bill_postings (bill_id, kind, period, entries, frequency, next_before, payments_before, next_after, payments_after, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(billId, kind, period, entries, moved?.frequency ?? null, moved ? period : null, moved?.before ?? null, moved?.next ?? null, moved?.after ?? null, new Date().toISOString())
      .lastInsertRowid,
  );
}

/** A period that was posted or skipped is taken back, and the schedule stands on it again (`returned`) or stays where it is. */
export function returnPeriod(db: DB, record: number, returned = true): void {
  db.prepare('UPDATE bill_postings SET undone_at = ?, returned = ? WHERE id = ? AND undone_at IS NULL').run(new Date().toISOString(), returned ? 1 : 0, record);
}

/** Use one payment: the schedule goes on to its next date, and what it was is written down. */
function advance(db: DB, b: Pick<Bill, 'id' | 'nextDate' | 'day' | 'frequency' | 'numberOfPayments'>, kind: PostingRecord['kind'], entries: number): number {
  const next = nextOccurrence(b.nextDate, b.frequency, b.day);
  const after = b.numberOfPayments === null ? null : b.numberOfPayments - 1;
  const id = recordPeriod(db, b.id, kind, b.nextDate, entries, { frequency: b.frequency, before: b.numberOfPayments, next, after });
  db.prepare('UPDATE bills SET next_date = ?, number_of_payments = ? WHERE id = ?').run(next, after, b.id);
  return id;
}

/**
 * Delete a schedule outright.
 *
 * Imported bills used to be refused here, on the grounds that the next import
 * would bring them straight back. That was true when it was written and is the
 * same problem `deleted_imports` already solves for transactions, so it is
 * solved the same way: the bill's uid is recorded, and import-ledger skips both
 * the bill and the template transaction that points at it.
 *
 * It has to be the *bill's* uid. Every imported transaction carries a real GUID
 * except the 11 bill templates, which all share
 * 00000000-0000-0000-0000-000000000000 -- putting that in deleted_imports would
 * silently drop every template on the next import.
 */
export function deleteBill(db: DB, id: number): BillResult {
  const row = db.prepare('SELECT origin, uid, next_date FROM bills WHERE id = ?').get(id) as
    | { origin: string; uid: string | null; next_date: string }
    | undefined;
  if (!row) return { ok: false, error: t('找不到這筆週期收支') };
  const label = (db.prepare(
    `SELECT COALESCE(t.comment, ta.name, a.name, '') AS s FROM transactions t
       JOIN accounts a ON a.id = t.account_id LEFT JOIN accounts ta ON ta.id = t.to_account_id
      WHERE t.bill_id = ? LIMIT 1`,
  ).get(id) as { s: string } | undefined)?.s ?? '';
  db.transaction(() => {
    // By uid, not origin: an imported bill the statement autopay took over is
    // origin 'app' but keeps its uid, and the importer would bring it back.
    if (ownUid(row.uid)) rememberDeletion(db, { uid: row.uid, account: null, date: row.next_date, amount: null, note: t('週期收支：{label}', { label: label.slice(0, 80) }) });
    removeRows(db, (db.prepare('SELECT id FROM transactions WHERE bill_id = ?').all(id) as Array<{ id: number }>).map((r) => r.id));
    // A bill that was ever posted keeps its row, without a template: listBills,
    // duePosts, postBill and autopay all start from the template, so it no
    // longer shows or comes due, while the entries posted from it keep their
    // from_bill. That link is what groups a posting's legs for unpost and agent
    // undo, and what tells autopay a period was already paid -- clearing it
    // broke both. Only a bill with no postings is removed outright. Origin
    // 'app': a re-import neither deletes the row under those entries nor, with
    // its uid recorded above, brings the schedule back. An imported bill without
    // a uid of its own keeps its row too: nothing else says that it was deleted,
    // and by that the import knows to refuse the file.
    const posted = db
      .prepare(
        `SELECT 1 FROM transactions WHERE from_bill = ?
         UNION ALL SELECT 1 FROM bill_posting_rows m JOIN bill_postings p ON p.id = m.posting_id WHERE p.bill_id = ? LIMIT 1`,
      )
      .get(id, id);
    if (posted || (isImportedBill({ id, uid: row.uid }) && !ownUid(row.uid))) db.prepare("UPDATE bills SET origin = 'app' WHERE id = ?").run(id);
    else {
      // With it go the records of what was skipped, or posted and undone.
      db.prepare('DELETE FROM bills WHERE id = ?').run(id);
      setMeta(db, LAST_BILL, String(Math.max(id, Number(getMeta(db, LAST_BILL) ?? 0))));
    }
  })();
  return { ok: true, id };
}

export interface Summary {
  income: D.Dec;
  spending: D.Dec;
  debt: D.Dec;
  saving: D.Dec;
  other: D.Dec;
  /** Income less everything that actually leaves the household. */
  net: D.Dec;
  /** Currencies with no rate -- reported, never silently treated as zero. */
  unconverted: string[];
}

export const BUCKET_LABEL: Record<Bill['bucket'], string> = {
  get income() {
    return t('固定收入');
  },
  get spending() {
    return t('固定支出');
  },
  get debt() {
    return t('貸款還款');
  },
  get saving() {
    return t('定期投資與儲蓄');
  },
  get other() {
    return t('帳戶間調度（不計入結餘）');
  },
};

/**
 * Monthly totals per bucket, in base currency.
 *
 * Outflows are returned as positive magnitudes because that is how they read on
 * the page. Savings are subtracted on purpose -- the money genuinely leaves the
 * current account on the 25th whether or not it is still yours afterwards --
 * but `other` is not: a standing transfer from Bank X to Bank Y moves money
 * between two of the user's own current accounts and reduces nothing.
 */
export function summarise(bills: Bill[], fx: Map<string, D.Dec>): Summary {
  const t: Record<Bill['bucket'], D.Dec> = {
    income: D.ZERO, spending: D.ZERO, debt: D.ZERO, saving: D.ZERO, other: D.ZERO,
  };
  const unconverted = new Set<string>();
  for (const b of bills) {
    if (isFinished(b)) continue;
    // Investment income belongs to the investment side of this page, not to
    // 固定收入. `expectedInvestmentIncome` already counts every distribution
    // that reached a spendable account, straight from the ledger -- so a fund
    // distribution modelled as a bill as well would be added twice. Same
    // reasoning as the bond exclusion there: whichever side owns it, only one
    // side may count it.
    if (b.type === 'income' && b.investmentIncome) continue;
    const rate = fx.get(b.currency);
    if (!rate) {
      unconverted.add(b.currency);
      continue;
    }
    // perMonth is signed; outflows are accumulated as magnitudes.
    const v = D.mul(b.perMonth, rate);
    t[b.bucket] += b.bucket === 'income' ? v : v < 0n ? -v : v;
  }
  return {
    ...t,
    net: t.income - t.spending - t.debt - t.saving,
    unconverted: [...unconverted],
  };
}


export interface DuePost {
  bill: Bill;
  /** Occurrence date being posted -- the bill's `next_date`. */
  date: string;
  /** How many periods are due, if it has been left unposted for a while. */
  periodsDue: number;
  /** Already recorded by hand? A same-month entry on the same account+category. */
  /** `count` is how many rows matched, not just the one being shown. */
  maybeAlreadyRecorded: { id: number; date: string; amount: D.Dec; count: number } | null;
  /**
   * Days until it is due. Negative means overdue, 0 today, positive still ahead.
   *
   * A bill you find out about on the due date is a bill you have already missed
   * if the account is short -- a large bill on the 15th or the rent on the 1st
   * both need a couple of days' notice to move money.
   */
  days: number;
}

/**
 * Bills whose date has arrived and that have not been posted yet.
 *
 * Posting or skipping moves `next_date` on by one period, so what is due is
 * read from there; that no period is posted twice is postBill's own check.
 * Nothing posts on its own -- an amount that drifts (a phone bill that varies month to month) would
 * otherwise write a confident wrong number into the ledger and the error would
 * only surface at reconciliation, with nothing to point at.
 */
export function duePosts(db: DB, opts: { today?: string; lookaheadDays?: number } | string = {}): DuePost[] {
  // The old signature took a date string; keep it working.
  const o = typeof opts === 'string' ? { today: opts } : opts;
  const on = o.today ?? ledgerToday();
  const ahead = o.lookaheadDays ?? 0;
  const horizon = new Date(Date.parse(on) + ahead * 86400_000).toISOString().slice(0, 10);
  const out: DuePost[] = [];
  for (const b of listBills(db)) {
    if (isFinished(b)) continue;
    if (b.nextDate > horizon) continue;
    const days = Math.round((Date.parse(b.nextDate) - Date.parse(on)) / 86400_000);
    // Count how many occurrences have come and gone. Nothing has for a bill that
    // is still ahead, so it is one upcoming payment, not zero.
    const periodsDue =
      days > 0
        ? 1
        : occurrences(b.nextDate, b.frequency, b.nextDate, on, b.numberOfPayments, b.day).length;

    // A hand-entered row for the same thing, same month, same direction, and a
    // similar amount is almost certainly this payment. The band matters: a
    // 1,000 row is not a 10,000 mortgage instalment, and a warning that fires on
    // anything nearby is a warning you learn to click past.
    //
    // A bill with no amount has no band to be near: 15% of zero is zero, so the
    // test 「差距 <= 0」 only ever matched another zero and the hint quietly did
    // nothing. That is backwards -- an amount-less bill is exactly the one whose
    // payment gets typed in by hand off the statement, so it needs the hint most.
    // For those, account + category + month + direction is the whole match, and
    // the most recent row is the one to point at.
    const magnitude = b.amount < 0n ? -b.amount : b.amount;
    const anyAmount = magnitude === D.ZERO ? 1 : 0;
    const band = D.toMinor(D.mul(magnitude, D.parse('0.15')));
    const dup = db
      .prepare(
        // COUNT(*) OVER () is evaluated before LIMIT, so it counts every match
        // and not the one row that comes back. It matters for the amount-less
        // bills: two school-fee bills can share the same card and category, so
        // one hand-entered row would light up both reminders, and 「可能已手動記過」
        // on the one that has not been paid is worse than no hint at all.
        // Saying 「本月已有 1 筆」 against two due bills is a question; saying
        // 「已有一筆」 twice is an answer, and a wrong one.
        `SELECT t.id, t.date, t.amount, COUNT(*) OVER () AS n FROM transactions t
          WHERE t.account_id = ? AND t.bill_id IS NULL AND t.from_bill IS NULL
            AND t.type = ? AND substr(t.date, 1, 7) = substr(?, 1, 7)
            AND (? IS NULL OR t.to_account_id = ?)
            AND (? = 1 OR ABS(ABS(t.amount) - ?) <= ?)
            AND (? IS NULL OR EXISTS (
                  SELECT 1 FROM transaction_splits s
                   WHERE s.transaction_id = t.id AND s.category_id = ?))
          ORDER BY CASE WHEN ? = 1 THEN 0 ELSE ABS(ABS(t.amount) - ?) END, t.date DESC LIMIT 1`,
      )
      .get(
        b.accountId,
        b.type,
        b.nextDate,
        b.toAccountId,
        b.toAccountId,
        anyAmount,
        Number(D.toMinor(magnitude)),
        Number(band),
        b.categoryId,
        b.categoryId,
        anyAmount,
        Number(D.toMinor(magnitude)),
      ) as { id: number; date: string; amount: number; n: number } | undefined;

    out.push({
      bill: b,
      date: b.nextDate,
      periodsDue,
      maybeAlreadyRecorded: dup
        ? { id: dup.id, date: dup.date, amount: D.fromMinor(dup.amount), count: dup.n }
        : null,
      days,
    });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** Advance a date by one period of the given frequency. `day`: scheduleDay(). */
export function nextOccurrence(date: string, frequency: string, day?: number): string {
  const f = FREQ.get(frequency);
  return f?.months ? addMonths(date, f.months, day) : addDays(date, f?.days ?? 30);
}

/**
 * The other half of a mortgage payment.
 *
 * A recorded instalment is not one entry but three: the transfer out of the
 * bank, then principal and interest booked as expenses on the loan account. The
 * transfer alone leaves the loan account holding a phantom +instalment that never
 * clears and a debt that never shrinks, so posting one leg without the others
 * would be worse than typing the whole thing by hand.
 *
 * The split is derived, not billed: interest is each loan's outstanding balance
 * times its own rate, and the remainder is principal. Against a real bank
 * statement this lands within about a hundred of the bank's own figure -- close enough
 * to keep the balance honest, not close enough to pass off as an observation,
 * which is why every posted leg says where the number came from.
 */
export interface CompanionLeg {
  categoryId: number | null;
  category: string;
  amount: D.Dec;
  comment: string;
  part: Exclude<PostingPart, 'payment'>;
  /**
   * Set when the leg is a purchase inside the destination account rather than a
   * category split -- a 定期定額 fund buy. Without the trades row the money just
   * leaves the account and no position ever appears.
   */
  trade?: { securityId: number; quantity: string; price: string; commission: string };
}

/** What the user has to supply for an investment post: the bill knows the debit,
 *  not how many units it bought. All of it (the fee may be blank), or nothing. */
export interface TradeInput {
  quantity?: string | null;
  price?: string | null;
  commission?: string | null;
}

/** The memo of a fund purchase posted from a bill: its figures, in words. */
export function fundPurchaseMemo(quantity: string, price: string, commission: string): string {
  return t('定期定額買進 {qty} 單位 @ {price}', { qty: quantity, price }) + (Number(commission) ? t('，手續費 {fee}', { fee: commission }) : '');
}

/**
 * The buy a monthly debit paid for, from the figures the user typed; null when
 * they typed none (only the debit is known then). Some of them, a fee alone
 * included, is a purchase with a part missing and not a debit on its own: posted
 * as one, the purchase would be gone and no page would say so. `received`: what
 * the debit brought to the account the buy is in. What was sent can be another
 * figure, in another currency or before a fee.
 */
export function fundPurchase(
  trade: TradeInput | undefined,
  received: D.Dec,
): { quantity: string; price: string; commission: string; cost: D.Dec } | { error: string } | null {
  const quantity = (trade?.quantity ?? '').replace(/[, ]/g, '');
  const price = (trade?.price ?? '').replace(/[, ]/g, '');
  const fee = (trade?.commission ?? '').replace(/[, ]/g, '');
  if (!quantity && !price && !fee) return null;
  if (!quantity || !price) {
    const missing = [...(quantity ? [] : [t('股數')]), ...(price ? [] : [t('單價')])];
    return { error: t('買進的資料不完整，還缺：{fields}。要一併記下買進就補上；只記扣款的話，買進的欄位要全部留空。', { fields: missing.join(listSep()) }) };
  }
  const commission = fee || '0';
  if (!/^\d+(\.\d+)?$/.test(quantity) || Number(quantity) <= 0) return { error: t('股數必須是正數') };
  if (!/^\d+(\.\d+)?$/.test(price) || Number(price) <= 0) return { error: t('單價必須是正數') };
  if (!/^\d+(\.\d+)?$/.test(commission)) return { error: t('手續費格式不對') };
  // D.mul, not a hand-rolled shift. These are 9dp fixed-point bigints and
  // getting the scaling wrong by one decade is exactly the class of bug
  // decimal.ts exists to prevent.
  const cost = D.mul(D.parse(quantity), D.parse(price)) + D.parse(commission);
  // No check that the cost fits inside what arrived. The first version refused
  // that and it was wrong: the account carries a running cash balance, so the
  // buy floats either side of the fixed monthly debit. In real 定期定額 history
  // the buy exceeds the debit in roughly one month in four, by a small amount
  // (say a 200.00 debit buying 201.50, the difference covered by leftover cash).
  // Refusing that made the feature unusable for exactly the months it was built for.
  //
  // What is worth catching is a mistyped price, because a wrong cost basis is
  // silent. Three times what arrived is far outside anything observed (observed ratios
  // stay within about 1%) and far below a decade-sized typo.
  if (cost > received * 3n)
    return {
      error: t('買進金額 {cost} 超過轉入金額 {received} 的三倍，請確認股數與單價有沒有打錯', { cost: D.format(cost, 2), received: D.format(received, 2) }),
    };
  return { quantity, price, commission, cost };
}

/**
 * `magnitude`: what the payment adds to the account it goes to. `purchase` on a
 * refusal: it is about the figures typed for the buy.
 */
export function companionLegs(
  db: DB,
  bill: Bill,
  date: string,
  magnitude: D.Dec,
  trade?: TradeInput,
): { legs: CompanionLeg[]; error?: string; purchase?: true } | null {
  const dest = (bill.type === 'transfer' && bill.toAccountId ? db.prepare('SELECT name, asset_class FROM accounts WHERE id = ?').get(bill.toAccountId) : undefined) as
    | { name: string; asset_class: string | null }
    | undefined;
  const buy = fundPurchase(trade, magnitude);
  const refused = (error: string) => ({ legs: [], error, purchase: true as const });

  // A 定期定額 is two rows and the post only ever wrote one: the bank debit. The
  // buy had to be entered separately, and the entry form defaults its 資金來源 to
  // a bank -- so it wrote the debit a second time: a fund was charged once by
  // the bill and again by the form for one purchase. Writing both legs here
  // removes the step where that can happen.
  //
  // The units are not derivable: the bill knows how much leaves the bank, not what
  // NAV it bought at. So they come from the form, and with none supplied this
  // posts the debit alone exactly as before -- no silent guess at a share count.
  if (dest && isTradeAccount(dest.asset_class)) {
    if (!buy) return null;
    if ('error' in buy) return refused(buy.error);
    // One holding per fund account, so the security is the one this account has
    // been trading. Refused rather than guessed when there is no history -- a
    // trades row pointing at the wrong security corrupts every cost basis.
    const sec = db
      .prepare(
        `SELECT tr.security_id AS id FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
          WHERE t.account_id = ? AND tr.quantity IS NOT NULL AND tr.quantity != '0'
          ORDER BY t.date DESC LIMIT 1`,
      )
      .get(bill.toAccountId) as { id: number } | undefined;
    if (!sec) return refused(t('這個帳戶沒有過往交易，抓不到標的 —— 請先手動記一筆買進'));
    return {
      legs: [
        {
          categoryId: null,
          category: t('買進'),
          amount: -buy.cost,
          comment: fundPurchaseMemo(buy.quantity, buy.price, buy.commission),
          part: 'purchase',
          trade: { securityId: sec.id, quantity: buy.quantity, price: buy.price, commission: buy.commission },
        },
      ],
    };
  }

  // Figures of a purchase, and no account to hold it: the account was an investment one when they were
  // asked for, or they were meant for another schedule. Left out, they would not be missed.
  if (buy) return refused(t('這筆排程的錢不是轉到投資帳戶，填的買進沒有地方記。請檢查週期收支或帳戶的類別；只記這筆付款的話，買進的欄位要全部留空。'));

  if (dest?.asset_class !== 'loan') return null;
  // By id (migration 6): renaming the liability account keeps the link.
  const loans = allLoans(db).filter((l) => l.account_id === bill.toAccountId);
  // The categories come from roles (mortgage_principal / mortgage_interest),
  // not names, so the tree can be renamed without the meaning changing.
  const principal0 = postingCategory(db, 'mortgage_principal');
  const interest0 = postingCategory(db, 'mortgage_interest');
  const principalCat = principal0?.id ?? null;
  const interestCat = interest0?.id ?? null;

  // Missing data is not zero. Without the loan terms the split cannot be
  // computed, and guessing it would put a wrong balance on the mortgage page
  // with nothing to flag it -- refuse instead.
  if (!loans.length) return { legs: [], error: t('找不到 {name} 對應的貸款資料，無法拆本金/利息', { name: dest.name }) };
  if (!principal0 || !interest0)
    return { legs: [], error: unmappedMessage(principal0 ? 'mortgage_interest' : 'mortgage_principal') };

  // The balance *before* this instalment: asking as of the payment date would
  // apply the payment first and understate the interest by a month.
  const dayBefore = addDays(date, -1);
  const balanceOn = (on: string) => D.sum(loans.map((l) => outstanding(l, on)));
  const balance = balanceOn(dayBefore);
  const rates = loans.map((l) => `${l.name} ${D.toString(D.mul(rateAt(l, date), D.parse('100')), 3)}%`);

  // Calibrate on the last interest the bank actually charged rather than on the
  // stored rate. The stored rates were reverse-engineered from the monthly
  // payment, and the bank charges by actual days, not a flat twelfth -- the plain
  // 1/12 figure can come out a few hundred above one loan's real charge and below
  // another's in the same month. Anchoring on the observation absorbs both errors, and the day
  // count is carried across so a 31-day month is not billed as a 30-day one.
  //
  // The observations are the interest splits, by date: the interest category's
  // own amounts, not the parent's total (an entry may carry principal and interest
  // together, or two loans' interest in one), summed per day so two rows on one
  // date are one charge and never a zero-day period. Only a charge counts: a
  // refund in the interest category is not interest charged and does not start
  // a new accrual period.
  //
  // Which charge is the bank's is told by the comment, not by from_bill: a posted
  // split corrected from the statement keeps from_bill, and legs posted before
  // they carried from_bill are derived ones without it. Once a derived charge
  // anchored the calibration while the corrected one was skipped -- with the days
  // counted from that older charge, two months of interest for one instalment.
  const charges = db
    .prepare(
      `SELECT t.date, -SUM(s.amount) AS charged,
              MAX(CASE WHEN t.comment LIKE '%' || ? || '%' OR t.comment LIKE '%' || ? || '%' THEN 1 ELSE 0 END) AS derived
         FROM transactions t
         JOIN transaction_splits s ON s.transaction_id = t.id
        WHERE t.account_id = ? AND t.bill_id IS NULL AND s.amount < 0
          AND s.category_id IN ${roleIds(['mortgage_interest'])} AND t.date < ?
        GROUP BY t.date
        ORDER BY t.date DESC`,
    )
    .all(...DERIVED_MARKS, bill.toAccountId, date) as Array<{ date: string; charged: number; derived: number }>;

  const days = (from: string, to: string) =>
    Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

  let interest: D.Dec | null = null;
  let basis = '';
  // The latest charge the bank set, over the period since the charge before it
  // (any kind). This instalment's days run from the latest charge of any kind:
  // that is what the bank charges from.
  // A bank charge at another contractual rate says nothing about this one: when
  // the rate changes anywhere from the start of the charge's own period up to
  // this payment, the stated rates are used instead. Comparing the two payment
  // dates alone is not enough: a cut just before the charge's date leaves part
  // of that charge at the old rate.
  const at = charges.findIndex((r, i) => i + 1 < charges.length && !r.derived);
  const comparable =
    at >= 0 &&
    loans.every((l) => {
      const from = charges[at + 1]!.date;
      const r0 = rateAt(l, from);
      return (l.rates ?? []).every((c) => c.from_date <= from || c.from_date > date || D.parse(c.annual_rate) === r0);
    });
  if (at >= 0 && comparable && balance > 0n) {
    const last = charges[at]!;
    const before = charges[at + 1]!;
    const charged = D.fromMinor(last.charged);
    const lastBalance = balanceOn(addDays(last.date, -1));
    const priorDays = days(before.date, last.date);
    const thisDays = days(charges[0]!.date, date);
    if (lastBalance > 0n && priorDays > 0 && thisDays > 0) {
      interest = D.mul(
        D.mul(balance, D.div(charged, lastBalance)),
        D.div(D.parse(String(thisDays)), D.parse(String(priorDays))),
      );
      basis = t('以 {date} 實際利息 {amount} 校準（{days} 天）', { date: last.date, amount: D.format(charged, 0), days: thisDays });
    }
  }
  if (interest === null) {
    interest = D.sum(loans.map((l) => D.mul(outstanding(l, dayBefore), D.div(rateAt(l, date), D.parse('12')))));
    basis = t('年利率 {rates}', { rates: rates.join(listSep()) });
  }
  // Round to whole cents so the two legs sum back to the payment exactly.
  interest = D.fromMinor(D.toMinor(interest));
  // An estimate of interest is never a credit: the split would put the principal
  // above the payment. Zero is fine (a 0% loan repays principal only).
  if (interest < 0n) return { legs: [], error: t('推算利息是負數，貸款資料可能過期') };
  if (interest > magnitude) return { legs: [], error: t('推算利息大於繳款金額，貸款資料可能過期') };
  const principal = magnitude - interest;

  // No comma-grouped or seven-digit number here: `parseBalanceComment` reads
  // those as a balance the bank reported, and a derived figure must never be
  // mistaken for one.
  const provenance = t('本金/利息為推算，{basis}；非銀行帳單', { basis });
  return {
    legs: [
      { categoryId: principalCat, category: principal0.fullName.split(':').pop()!, amount: -principal, comment: provenance, part: 'principal' },
      { categoryId: interestCat, category: interest0.fullName.split(':').pop()!, amount: -interest, comment: provenance, part: 'interest' },
    ],
  };
}

// i18n-ignore-next-line: matches what companionLegs wrote, in zh-TW or en (data)
const DERIVED_MARKS = ['本金/利息為推算', 'Principal/interest derived'] as const;
// The whole sentence companionLegs writes. Where only its beginning is left, that is what counts.
// i18n-ignore-next-line: matches what companionLegs wrote, in zh-TW or en (data)
const DERIVED_SENTENCE = /本金\/利息為推算，[\s\S]*?；非銀行帳單|Principal\/interest derived, [\s\S]*?; not a bank statement|本金\/利息為推算|Principal\/interest derived/;

/**
 * A mortgage leg's memo in its two parts. `estimate` is the sentence by which
 * this app knows that it worked the amount out itself (null when there is none),
 * in either language it may have been written in; `text` is the rest, the user's.
 *
 * They are kept apart because they mean different things: next month's interest
 * is calibrated on the latest charge that is not an estimate, so a memo typed
 * over the sentence would turn a guess into a bank figure.
 */
export function splitLegMemo(comment: string | null): { estimate: string | null; text: string } {
  let text = comment ?? '';
  let estimate: string | null = null;
  for (let m = DERIVED_SENTENCE.exec(text); m; m = DERIVED_SENTENCE.exec(text)) {
    estimate ??= m[0];
    const [before, after] = [text.slice(0, m.index).replace(/[\s·；;，,]+$/, ''), text.slice(m.index + m[0].length).replace(/^[\s·；;，,]+/, '')];
    text = [before, after].filter(Boolean).join(' ');
  }
  return { estimate, text };
}

/** The two parts as one memo. */
export const joinLegMemo = (text: string, estimate: string | null): string | null => [text.trim(), estimate].filter(Boolean).join(' · ') || null;

/**
 * The memo of a mortgage leg once its amount was set by hand: the sentence that
 * calls it an estimate is no longer true, and while it stands the next month's
 * interest is not calibrated on this one. Anything else in the memo, such as the
 * remaining principal typed from the statement, stays. No figure is added:
 * `parseBalanceComment` reads large numbers here as that remaining principal.
 */
export const correctedLegMemo = (text: string): string => joinLegMemo(text, t('依銀行帳單更正'))!;

export interface PostResult {
  ok: boolean;
  id?: number;
  /** Every row a posting wrote, `id` first. */
  ids?: number[];
  error?: string;
  /** The refusal is about the purchase that was typed, which a form gives back to be corrected. */
  purchase?: true;
}

export interface PostInput extends TradeInput, Seen {
  amount?: string | null;
  /** What a transfer adds to the account it goes to, where that is another figure. */
  transferAmount?: string | null;
  /** The day it was paid; the period itself when left out. */
  date?: string | null;
  /** The undone posting this one stands in for (`undonePeriods`): it uses no payment and moves no date. */
  replaces?: number | null;
}

/**
 * The schedule's own figures, as far as they can be posted as they are: null
 * where there is none, and one has to be filled in. `arrives` is there when what
 * a transfer adds to the other account is not simply the same amount.
 *
 * An amount in one currency is no figure in another. A bill denominated in CNY
 * and paid by a TWD card says what is owed, not what the card is charged. And
 * the same number on both sides of a transfer between currencies is what a
 * schedule was given that was saved without the second one, not a rate.
 */
export function plannedFigures(bill: Bill): { sent: D.Dec | null; arrives?: D.Dec | null } {
  const own = bill.amount < 0n ? -bill.amount : bill.amount;
  const sent = own === D.ZERO || bill.foreign ? null : own;
  if (bill.type !== 'transfer') return { sent };
  const across = bill.toCurrency !== bill.accountCurrency;
  if (!across && (bill.transferAmount === null || bill.transferAmount === own)) return { sent };
  return { sent, arrives: sent === null || !bill.transferAmount || (across && bill.transferAmount === own) ? null : bill.transferAmount };
}

/** What a posting moves, in minor units: the figures typed, and the schedule's own where they can stand in. */
function postAmounts(db: DB, bill: Bill, o: PostInput): { sent: bigint; arrives: bigint } | { error: string } {
  const typed = (v: string | null | undefined): bigint | null | undefined => {
    const raw = (v ?? '').replace(/[, ]/g, '');
    return !raw ? null : /^\d+(\.\d+)?$/.test(raw) ? D.toMinor(D.parse(raw)) : undefined;
  };
  const planned = plannedFigures(bill);
  const amount = typed(o.amount);
  const received = typed(o.transferAmount);
  if (amount === undefined) return { error: t('金額必須是數字') };
  const sent = amount ?? (planned.sent === null ? 0n : D.toMinor(planned.sent));
  // A bill can carry no amount on purpose. A fee might be small one
  // month and many times larger the next, so there is no figure worth pre-filling and a
  // wrong one is worse than none -- the schedule is there to say "this is due",
  // not to guess.
  //
  // What must not happen is posting the placeholder. A zero row records nothing,
  // yet next_date still advances, so that month's reminder disappears and the
  // payment is silently never entered. Refusing here rather than in the page,
  // because the CLI and any future caller reach this too.
  if (sent === 0n)
    return {
      error: bill.foreign && amount === null
        ? t('這筆排程以 {a} 計價，請填入實際從帳戶扣的 {b} 金額再過帳', { a: bill.currency, b: bill.accountCurrency })
        : t('這筆排程沒有預設金額（本來就要每期自己填），請填入這次實際金額再過帳'),
    };
  if (bill.type !== 'transfer') return { sent, arrives: sent };
  if (received === 0n) return { error: t('「轉入金額」必須大於 0') };
  // The schedule's second figure belongs to its first: another amount leaving means another amount arriving.
  if (received === null && planned.arrives && planned.sent !== null && sent === D.toMinor(planned.sent)) return { sent, arrives: D.toMinor(planned.arrives) };
  if (received === null && planned.arrives !== undefined && bill.toCurrency === bill.accountCurrency)
    return { error: t('這個排程轉出和轉入的金額不同，改了「金額」就要一起填「轉入金額」。') };
  const arrives = transferReceives(db, bill.accountId, bill.toAccountId!, sent, o.transferAmount);
  return 'error' in arrives ? arrives : { sent, arrives: arrives.minor };
}

/** A posting that was undone while the schedule stayed where it was: its period can be posted again. */
export interface UndonePeriod {
  /** Hand this to postBill as `replaces`. */
  id: number;
  period: string;
  undoneAt: string;
  bill: Bill;
}

/**
 * SQL: once the posting `p` of schedule `b` is undone and the schedule stays, its
 * period is open to be posted again without using a payment. Not from the
 * schedule's next date on: a period the schedule itself still comes to, or was
 * set back to, is posted as what is due. Not when the period was posted or
 * skipped another time. And not without a template to post from: the schedule
 * was deleted.
 */
const OPEN_AGAIN = `p.period < b.next_date
  AND EXISTS (SELECT 1 FROM transactions WHERE bill_id = b.id)
  AND NOT EXISTS (SELECT 1 FROM bill_postings o WHERE o.bill_id = p.bill_id AND o.period = p.period AND o.id <> p.id AND (o.id > p.id OR o.undone_at IS NULL))`;

/** The periods that used a payment and have no entry any more, newest first: what was posted and undone, never what was skipped. */
export function undonePeriods(db: DB, billId?: number): UndonePeriod[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.bill_id AS billId, p.period, p.undone_at AS undoneAt
         FROM bill_postings p JOIN bills b ON b.id = p.bill_id
        WHERE p.kind = 'post' AND p.undone_at IS NOT NULL AND p.returned = 0 AND (? IS NULL OR p.bill_id = ?) AND ${OPEN_AGAIN}
        ORDER BY p.period DESC, p.id DESC`,
    )
    .all(billId ?? null, billId ?? null) as Array<Omit<UndonePeriod, 'bill'> & { billId: number }>;
  if (!rows.length) return [];
  const bills = new Map(listBills(db).map((b) => [b.id, b]));
  return rows.map(({ billId: of, ...r }) => ({ ...r, bill: bills.get(of)! }));
}

/** Which period a posting is for, or why it cannot be written. */
function periodOf(db: DB, bill: Bill, o: PostInput): { period: string } | { error: string } {
  if (o.replaces) {
    const slot = undonePeriods(db, bill.id).find((p) => p.id === o.replaces);
    if (!slot || (o.period && o.period !== slot.period))
      return { error: t('這一期不能補過帳：可能已經補過，或排程改過、會自己再走到這一期。請重新整理，看過現在的內容。') };
    const changed = movedOn(db, bill.id, bill.nextDate, { rev: o.rev });
    return changed ? { error: changed } : { period: slot.period };
  }
  const moved = movedOn(db, bill.id, bill.nextDate, o);
  if (moved) return { error: moved };
  const date = o.date?.trim();
  // A payment is made early or late, and an old page is sent again; the day alone does not tell which.
  if (!o.period && date && date !== bill.nextDate)
    return { error: t('{date} 不是這個排程的下一期（{next}），分不出這筆付款是哪一期的。請指明是哪一期再過帳。', { date, next: bill.nextDate }) };
  if (isFinished(bill)) return { error: finishedError() };
  return { period: bill.nextDate };
}

/**
 * Turn one occurrence of a bill into a real ledger entry.
 *
 * The amount can be overridden at post time, which is the point: the schedule
 * knows the shape of the payment, only the bank knows this month's figure.
 *
 * One period is posted once. Which one it is, that it has not been, and that a
 * payment is left are settled under the same write lock as the rows are written.
 */
export function postBill(db: DB, billId: number, opts: PostInput = {}): PostResult {
  try {
    return db.transaction((): PostResult => {
      const bill = listBills(db).find((b) => b.id === billId);
      if (!bill) return { ok: false, error: t('找不到這筆週期收支') };
      const due = periodOf(db, bill, opts);
      if ('error' in due) return { ok: false, error: due.error };
      const { period } = due;
      const date = opts.date?.trim() || period;
      const bad = dateError(date);
      if (bad) return { ok: false, error: bad };
      // Set back by hand to a period that still has its entry.
      const again = db
        .prepare(
          `SELECT m.transaction_id AS id FROM bill_postings p JOIN bill_posting_rows m ON m.posting_id = p.id
            WHERE p.bill_id = ? AND p.period = ? AND p.kind = 'post' AND p.undone_at IS NULL ORDER BY m.transaction_id LIMIT 1`,
        )
        .get(billId, period) as { id: number } | undefined;
      if (again) return { ok: false, error: t('{period} 這一期已經有過帳（#{id}），沒有再寫一次。要重記請先刪掉那一次，不用付就跳過這一期。', { period, id: again.id }) };
      const sameDay = db.prepare('SELECT id FROM transactions WHERE from_bill = ? AND date = ? AND bill_id IS NULL ORDER BY id LIMIT 1').get(billId, date) as
        | { id: number }
        | undefined;
      if (sameDay)
        return { ok: false, error: t('這個排程在 {date} 已經有一次過帳（#{id}），同一天不能有兩次。真的付了兩次的話，把這次的日期改成前一天或後一天。', { date, id: sameDay.id }) };

      const figures = postAmounts(db, bill, opts);
      if ('error' in figures) return { ok: false, error: figures.error };
      const { sent, arrives } = figures;
      const amount = bill.type === 'expense' ? -sent : sent;
      const companions = companionLegs(db, bill, date, D.fromMinor(arrives), {
        quantity: opts.quantity,
        price: opts.price,
        commission: opts.commission,
      });
      if (companions?.error) return { ok: false, error: companions.error, ...(companions.purchase ? { purchase: true } : {}) };

      const next = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM transactions').get() as { m: number };
      const id = Math.max(APP_ID_BASE, next.m + 1);
      const parts: Array<[id: number, part: PostingPart]> = [[id, 'payment']];
      let nextId = id;
      db.prepare(
        `INSERT INTO transactions
           (id, uid, date, type, amount, transfer_amount, comment, account_id, state,
            to_account_id, to_state, payee_id, bill_id, origin, from_bill)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'uncleared', ?, ?, ?, NULL, 'app', ?)`,
      ).run(
        id,
        date,
        bill.type,
        Number(amount),
        bill.type === 'transfer' ? Number(arrives) : null,
        bill.comment,
        bill.accountId,
        bill.toAccountId,
        bill.type === 'transfer' ? 'uncleared' : null,
        bill.payeeId,
        billId,
      );
      if (bill.type !== 'transfer' && bill.categoryId) {
        db.prepare(
          'INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)',
        ).run(id, bill.categoryId, Number(amount));
      }
      // A distribution posted without this is income that no rule can tie back to
      // the holding: attribution.ts recognises a payout by the `dividend` trade
      // sitting on the bank row, and a bill had no way to say which security it
      // came from. Months of payouts were counted in the income total yet missing
      // from the fund itself, which is how a 40% return reads as 9%.
      //
      // Quantity 0: cash changed hands, the position did not -- same shape
      // postDividend writes, so one rule reads both.
      if (bill.type === 'income' && bill.securityId) {
        db.prepare(
          `INSERT INTO trades (transaction_id, security_id, type, quantity, price, commission, dividend)
           VALUES (?, ?, 'dividend', '0', '0', '0', ?)`,
        ).run(id, bill.securityId, D.toString(D.fromMinor(sent), 4));
      }
      for (const leg of companions?.legs ?? []) {
        const lid = ++nextId;
        parts.push([lid, leg.part]);
        db.prepare(
          `INSERT INTO transactions
             (id, uid, date, type, amount, comment, account_id, state, payee_id, bill_id, origin, from_bill)
           VALUES (?, NULL, ?, 'expense', ?, ?, ?, 'uncleared', NULL, NULL, 'app', ?)`,
        // leg.amount already carries its sign -- the mortgage legs return
        // -principal and -interest. Negating here flipped them positive, which is
        // the shape CLAUDE.md warns puts a fake instalment on the loan account every
        // month. The investment leg returns a negative cost for the same reason.
        ).run(lid, date, Number(D.toMinor(leg.amount)), leg.comment, bill.toAccountId, billId);
        if (leg.categoryId !== null) {
          db.prepare(
            'INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)',
          ).run(lid, leg.categoryId, Number(D.toMinor(leg.amount)));
        }
        if (leg.trade) {
          db.prepare(
            `INSERT INTO trades (transaction_id, security_id, type, quantity, price, commission, dividend)
             VALUES (?, ?, 'buy', ?, ?, ?, NULL)`,
          ).run(lid, leg.trade.securityId, leg.trade.quantity, leg.trade.price, leg.trade.commission);
        }
      }

      const record = opts.replaces ? recordPeriod(db, billId, 'post', period, parts.length, null) : advance(db, bill, 'post', parts.length);
      const list = db.prepare('INSERT INTO bill_posting_rows (transaction_id, posting_id, part) VALUES (?, ?, ?)');
      for (const [row, part] of parts) list.run(row, record, part);
      return { ok: true, id, ids: parts.map(([row]) => row) };
    }).immediate();
  } catch (e) {
    return { ok: false, error: writeError(e) };
  }
}

/** Where a schedule stands: its next date and the payments left (null: no limit). */
export interface Standing {
  date: string;
  left: number | null;
}

/**
 * Why a schedule stays where it is when a posting is taken back:
 * - `newer`, `skipped`: a later period was posted, or skipped.
 * - `edited`: its date, count or frequency was changed since.
 * - `replacement`: the posting stood in for an undone one and never moved it.
 * - `deleted`: it is gone.
 * - `unrecorded`: the latest posting is from before the schedule was written down
 *   with each one, so what it was before cannot be known.
 */
export type Stays = 'newer' | 'skipped' | 'edited' | 'replacement' | 'deleted' | 'unrecorded';

/** What taking a posting back does. */
export interface UndoPlan {
  billId: number;
  /** Exactly these rows go. */
  rows: number[];
  /** Why it is refused: rows are missing, or cannot be told from another entry's. */
  problem: string | null;
  /** The period it was for; null when that was not written down. */
  period: string | null;
  /** The schedule now; null when it was deleted. */
  now: Standing | null;
  /** What the schedule goes back to; null when it stays as it is. */
  backTo: Standing | null;
  /** Why it stays, when it does. */
  stays: Stays | null;
  /** Its period can then be posted again without using a payment (undonePeriods). */
  again: boolean;
  /**
   * Only the entries can go, and only when that is what was asked for: for a
   * posting that may well have been the latest, "undo" would promise more.
   */
  entriesOnly: boolean;
  /** Its row in bill_postings; null for one from before there were any. */
  record: number | null;
  /**
   * This plan in one word: the rows that go, where the schedule stands, what it
   * goes back to or why it stays, and whether the period can be posted again. An
   * undo that carries another one is refused, for one of these is not what was
   * shown. No page shows them all, but one key does for all of them.
   */
  key: string;
}

/**
 * What taking back the posting `id` belongs to would do, or null when it was not
 * posted from a bill. Asked by the undo itself, under its write lock, and by
 * everything that says beforehand what will happen, so the words and the write
 * cannot differ.
 */
export function undoPlan(db: DB, id: number): UndoPlan | null {
  const group = entryGroup(db, id);
  const record = group?.record;
  const billId = record?.bill_id ?? group?.rows.find((r) => r.from_bill !== null)?.from_bill;
  if (!group || billId === undefined || billId === null) return null;
  const rows = group.rows.map((r) => r.id);
  const problem = postingProblem(db, group);
  const bill = db
    .prepare('SELECT next_date, frequency, number_of_payments AS n FROM bills WHERE id = ? AND EXISTS (SELECT 1 FROM transactions WHERE bill_id = bills.id)')
    .get(billId) as { next_date: string; frequency: string; n: number | null } | undefined;
  const now = bill ? { date: bill.next_date, left: bill.n } : null;

  // A period that was used after this one and not given back. It is looked up,
  // not read off the schedule: that may have been edited to look as if.
  const later = db
    .prepare(
      `SELECT kind FROM bill_postings
        WHERE bill_id = ? AND id > ? AND next_after IS NOT NULL AND (undone_at IS NULL OR returned = 0) ORDER BY id LIMIT 1`,
    )
    .get(billId, record?.id ?? 0) as { kind: PostingRecord['kind'] } | undefined;
  const stays = ((): Stays | null => {
    if (!bill) return 'deleted';
    if (record && !record.next_after) return 'replacement';
    if (later) return later.kind === 'skip' ? 'skipped' : 'newer';
    if (record) return bill.next_date === record.next_after && bill.n === record.payments_after && bill.frequency === record.frequency ? null : 'edited';
    // No record: at least an entry written later shows that this was not the latest.
    return db.prepare('SELECT 1 FROM transactions WHERE from_bill = ? AND id > ? LIMIT 1').get(billId, rows.at(-1)) ? 'newer' : 'unrecorded';
  })();
  const backTo = !problem && record && stays === null ? { date: record.next_before!, left: record.payments_before } : null;
  const again = !!record && stays !== null && !!db.prepare(`SELECT 1 FROM bill_postings p JOIN bills b ON b.id = p.bill_id WHERE p.id = ? AND ${OPEN_AGAIN}`).get(record.id);
  // Whether it can be taken back at all is part of it: without that nothing is said of what goes.
  const key = groupKey(group, [record?.id ?? null, problem !== null, now, backTo, stays, again]);
  return { billId, rows, problem, period: record?.period ?? null, now, backTo, stays, again, entriesOnly: stays === 'unrecorded', record: record?.id ?? null, key };
}

export interface UndoChoice {
  /**
   * What was shown and agreed to: `deleteKey` (entry.ts). It has to be what the
   * entry is now, and a page always gives one: an id alone may be another
   * entry's since. Left out by callers that have read the entry themselves.
   */
  key?: string;
  /** Remove the entries and leave the schedule alone, where that is all that can be done (UndoPlan.entriesOnly). */
  entriesOnly?: boolean;
}

/**
 * Undo a post: delete every row it wrote and, when it was the latest one and the
 * schedule has not been touched since, put that back exactly as it was. All of
 * its rows or none: a mortgage posting is three, and one with a row missing is
 * refused (postingProblem says what was found).
 */
export function unpostBill(db: DB, transactionId: number, choice: UndoChoice = {}): PostResult {
  try {
    // Immediate: the rows that are judged are the rows that go, also with another writer about.
    return db.transaction((): PostResult => {
      const plan = undoPlan(db, transactionId);
      if (!plan) return { ok: false, error: t('這筆不是由週期收支產生的') };
      if (plan.problem) return { ok: false, error: plan.problem };
      if ((choice.key !== undefined && choice.key !== plan.key) || (choice.entriesOnly && plan.backTo))
        return { ok: false, error: t('這次過帳或它的排程在你打開之後變過了，所以什麼都沒有刪。請重新整理，看過現在會刪掉什麼再決定。') };
      if (plan.entriesOnly && !choice.entriesOnly)
        return {
          ok: false,
          error: t('這次過帳是在程式開始記下排程變動之前寫的，過帳前排程停在哪一天、還剩幾期都查不到，所以沒有刪，也不會用猜的退回。可以在這筆的修改頁選「只刪這次過帳的帳目」，排程會留在 {next}；要讓這一期再次到期，再到排程的修改頁把下次日期和剩餘期數改回去。', { next: plan.now!.date }),
        };
      removeRows(db, plan.rows);
      if (plan.record !== null) returnPeriod(db, plan.record, plan.backTo !== null);
      if (plan.backTo) db.prepare('UPDATE bills SET next_date = ?, number_of_payments = ? WHERE id = ?').run(plan.backTo.date, plan.backTo.left, plan.billId);
      return { ok: true, id: transactionId };
    }).immediate();
  } catch (e) {
    return { ok: false, error: writeError(e, true) };
  }
}

export interface PostedEntry extends UndoPlan {
  /** The row to hand back to unpostBill. */
  id: number;
  date: string;
  label: string;
  account: string;
  accountId: number;
  currency: string;
  amount: D.Dec;
}

/**
 * What has been posted, newest first.
 *
 * One posting is not one row -- a mortgage writes the transfer plus principal
 * and interest, a 定期定額 writes the debit plus the purchase -- so these are the
 * groups unpostBill deletes, each with what undoing it would do. Showing the rows
 * individually would offer three delete buttons that all do the same thing.
 */
export function recentPosts(db: DB, limit = 24): PostedEntry[] {
  const days = db
    .prepare(
      `SELECT from_bill AS bill, date FROM transactions WHERE from_bill IS NOT NULL
        GROUP BY from_bill, date ORDER BY date DESC, MIN(id) DESC LIMIT ?`,
    )
    .all(limit) as Array<{ bill: number; date: string }>;
  const ids = db.prepare('SELECT id FROM transactions WHERE from_bill = ? AND date = ? ORDER BY id');
  const head = db.prepare(
    `SELECT t.id, t.date, t.amount, t.account_id AS accountId, a.name AS account, a.currency,
            COALESCE(bt.comment, ta.name, a.name) AS label
       FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       LEFT JOIN transactions bt ON bt.bill_id = t.from_bill
       LEFT JOIN accounts ta ON ta.id = t.to_account_id
      WHERE t.id = ?`,
  );
  const out: PostedEntry[] = [];
  for (const d of days) {
    const seen = new Set<number>();
    const day: PostedEntry[] = [];
    for (const { id } of ids.all(d.bill, d.date) as Array<{ id: number }>) {
      if (seen.has(id)) continue;
      const plan = undoPlan(db, id)!;
      for (const x of plan.rows) seen.add(x);
      const r = head.get(id) as { id: number; date: string; amount: number; accountId: number; account: string; currency: string; label: string | null };
      day.unshift({ ...plan, ...r, label: (r.label ?? '').trim() || r.account, amount: D.fromMinor(r.amount) });
    }
    out.push(...day);
  }
  return out.slice(0, limit);
}

/** How many postings there are: what `recentPosts` would list without a limit. */
export function countPosts(db: DB): number {
  // A day of one bill is one posting, unless each of its rows is one (entry-group.ts).
  // That can only be so where no purchase and no payment to a loan is among them.
  const days = db
    .prepare(
      `SELECT MIN(t.id) AS id, COUNT(*) AS n,
              MAX(EXISTS (SELECT 1 FROM trades tr WHERE tr.transaction_id = t.id AND tr.type <> 'dividend')
                  OR EXISTS (SELECT 1 FROM accounts a WHERE a.id = t.to_account_id AND a.asset_class = 'loan')) AS whole
         FROM transactions t WHERE t.from_bill IS NOT NULL GROUP BY t.from_bill, t.date`,
    )
    .all() as Array<{ id: number; n: number; whole: number }>;
  return days.reduce((sum, d) => sum + (d.n > 1 && !d.whole && undoPlan(db, d.id)!.rows.length === 1 ? d.n : 1), 0);
}

/**
 * Money the investments are expected to put into a spendable account each month.
 *
 * The schedule above only knows about bills the user typed in, so tile A counts
 * the salary and misses every coupon and distribution -- for an investment-heavy
 * book, a large share of real inflow that the cash-flow picture simply did not have.
 *
 * Two rules, because the two halves are knowable to different degrees, and
 * pretending otherwise would launder an estimate into a fact:
 *
 *  - Bonds are contractual. face_value x coupon_rate / 12, straight out of
 *    bond_terms. Nothing is inferred.
 *  - Everything else is a trailing average of what actually arrived. Fund
 *    distributions are not promised and vary with the payout, so history is the
 *    only honest source.
 *
 * ## Only money that can pay a bill
 *
 * An investment account is a container: a coupon is booked as income on the bond
 * and transferred to the bank the same day, two rows for one event. Counting the
 * income row alone says nothing about whether the cash is reachable, and reading
 * only the first row is how this function's first draft concluded that no coupon
 * ever reached a bank -- wrong by the entire coupon income. So a payment counts only if it
 * was booked on a cash or credit account, or the holding moved at least as much
 * out to one on the same day.
 *
 * Savings-policy accretion and the rosca are excluded outright: they are returns,
 * but you cannot spend them without surrendering the policy.
 */
export interface ExpectedIncomeLine {
  account: string;
  monthly: D.Dec;
  /** How this line was arrived at -- shown, never dropped. */
  source: string;
  /** One payment dominates the year, so the monthly figure is an average of a lump. */
  lumpy: boolean;
}

export interface ExpectedInvestmentIncome {
  bonds: ExpectedIncomeLine[];
  other: ExpectedIncomeLine[];
  total: D.Dec;
  months: number;
  /** Things the reader has to know before trusting the total. */
  caveats: string[];
}

export function expectedInvestmentIncome(db: DB, months = 12): ExpectedInvestmentIncome {
  const rate = rateLookup(db);
  const today = ledgerToday();
  const caveats: string[] = [];

  const bonds: ExpectedIncomeLine[] = [];
  const allSteps = couponSteps(db);
  for (const b of db
    .prepare(
      `SELECT bt.account_id, bt.issuer, bt.face_value, bt.coupon_rate, bt.coupon_frequency,
              bt.maturity_date, bt.coupon_stepped, bt.note, a.name, a.currency, a.is_closed
         FROM bond_terms bt JOIN accounts a ON a.id = bt.account_id`,
    )
    .all() as Array<{
    issuer: string;
    face_value: number;
    coupon_rate: string;
    coupon_frequency: number;
    maturity_date: string | null;
    coupon_stepped: number;
    note: string | null;
    name: string;
    currency: string;
    is_closed: number;
    account_id: number;
  }>) {
    if (b.is_closed || (b.maturity_date && b.maturity_date < today)) continue;
    const fx = rate(b.currency, today);
    if (fx === null) {
      caveats.push(t('{name}：找不到 {currency} 的匯率，沒有計入', { name: b.name, currency: b.currency }));
      continue;
    }
    // A stepped bond pays whatever step it is standing in *today* -- that is what
    // makes this a run rate rather than an average of a rate it does not pay.
    // The step ahead is not folded in; it is called out below instead, with its
    // date and its size, because a number that quietly blends two regimes is
    // wrong on both sides of the change.
    const steps = allSteps.get(b.account_id) ?? [];
    let nowRate = D.parse(b.coupon_rate);
    let next: { from_date: string; rate: string } | null = null;
    for (const st of steps) {
      if (st.from_date <= today) nowRate = D.parse(st.rate);
      else if (!next) next = st;
    }
    const face = D.fromMinor(b.face_value);
    const annual = D.mul(face, nowRate);
    const asPct = (v: D.Dec) => D.format(D.mul(v, D.parse('100')), 3).replace(/0+$/, '').replace(/\.$/, '');
    const monthly = D.mul(D.div(annual, D.parse('12')), fx);
    bonds.push({
      account: b.name,
      monthly,
      source: t('契約：面額 {face} {currency} × {rate}% ÷ 12', { face: D.format(face, 0), currency: b.currency, rate: asPct(nowRate) }),
      lumpy: false,
    });
    // Keyed off the step flag, not the maturity date. A bank statement can supply
    // a step-up bond's maturity without its step schedule, so the date stopped being
    // unknown while the rate did not -- and the caveat had to survive that.
    // Now the schedule exists the warning changes shape: not "we do not know"
    // but "here is exactly when this figure halves".
    if (b.coupon_stepped === 1) {
      if (next) {
        const after = D.mul(D.div(D.mul(face, D.parse(next.rate)), D.parse('12')), fx);
        caveats.push(
          t('{name} 是步階票息：{date} 起從 {from}% 降為 {to}%，這一項每月會從 {before} 變成 {after}', {
            name: b.name,
            date: next.from_date,
            from: asPct(nowRate),
            to: asPct(D.parse(next.rate)),
            before: D.format(monthly, 0),
            after: D.format(after, 0),
          }),
        );
      } else if (!steps.length) {
        caveats.push(t('{name} 是步階票息 —— 到期日 {date}，但後續各階段利率未取得，用目前這一階推估', { name: b.name, date: b.maturity_date ?? t('未知') }));
      }
    }
  }

  // Everything else, from the ledger. Bonds are excluded because the contract
  // side already owns them; insurance and rosca because they never become cash.
  const rows = db
    .prepare(
      `SELECT a.name AS acct, a.currency AS cur, a.asset_class AS cls, t.date, t.amount AS minor,
              (SELECT COALESCE(SUM(x.amount), 0) FROM transactions x
                 JOIN accounts xa ON xa.id = x.to_account_id
                WHERE x.account_id = a.id AND x.type = 'transfer' AND x.date = t.date
                  AND xa.asset_class IN ('cash', 'credit')) AS swept
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
        WHERE ${investmentIncomeSql(db)}
          AND a.asset_class NOT IN ('bond', 'insurance', 'rosca')
          AND t.date > date(?, '-${months} months')`,
    )
    .all(ledgerToday()) as Array<{ acct: string; cur: string; cls: string; minor: number; date: string; swept: number }>;

  const totals = new Map<string, { sum: D.Dec; largest: D.Dec }>();
  const unpriced = new Set<string>();
  for (const r of rows) {
    const reachable = r.cls === 'cash' || r.cls === 'credit' || Number(r.swept) >= Number(r.minor);
    if (!reachable) continue;
    const fx = rate(r.cur, r.date);
    if (fx === null) {
      unpriced.add(r.cur);
      continue;
    }
    // Each payment at its own date, never today's -- a 2025 USD dividend
    // restated at the 2026 rate is a number about the exchange rate.
    const v = D.mul(D.fromMinor(r.minor), fx);
    const cur = totals.get(r.acct) ?? { sum: D.ZERO, largest: D.ZERO };
    cur.sum += v;
    if (v > cur.largest) cur.largest = v;
    totals.set(r.acct, cur);
  }
  if (unpriced.size) caveats.push(t('找不到 {currencies} 的匯率，那些筆沒有計入', { currencies: [...unpriced].join(listSep()) }));

  const other: ExpectedIncomeLine[] = [...totals.entries()]
    .filter(([, v]) => v.sum > D.ZERO)
    .map(([account, v]) => {
      // One payment carrying most of the year means the monthly figure is an
      // average of a lump, not a monthly receipt -- e.g. a holding that pays once a year.
      // Plain 2n, not D.parse('2'): Dec is scaled, so multiplying by a parsed
      // 2 scales by two billion and flags every account as lumpy.
      const lumpy = v.largest * 2n > v.sum;
      return {
        account,
        monthly: D.div(v.sum, D.parse(String(months))),
        source: lumpy
          ? t('過去 {months} 個月實收 {sum} 的月均 —— 但主要是一次進帳，不是每月都有', { months, sum: D.format(v.sum, 0) })
          : t('過去 {months} 個月實收 {sum} 的月均', { months, sum: D.format(v.sum, 0) }),
        lumpy,
      };
    })
    .sort((a, b) => (b.monthly > a.monthly ? 1 : -1));

  const total = D.sum([...bonds, ...other].map((l) => l.monthly));
  return { bonds, other, total, months, caveats };
}
