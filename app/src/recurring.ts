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
 */
import type { DB } from './db.js';
import { couponSteps } from './bonds.js';
import { allLoans, outstanding, rateAt } from './loans.js';
import * as D from './decimal.js';
import { APP_ID_BASE } from './entry.js';
import { investmentIncomeSql } from './income.js';
import { rateLookup } from './networth.js';
import { postingCategory, roleIds, unmappedMessage } from './roles.js';
import { listSep, t } from './i18n/index.js';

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

export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const t = y * 12 + (m - 1) + n;
  const yy = Math.floor(t / 12);
  const mm = (t % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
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
 */
export function occurrences(
  nextDate: string,
  frequency: string,
  from: string,
  to: string,
  cap = 400,
  remaining: number | null = null,
): string[] {
  const f = FREQ.get(frequency);
  const out: string[] = [];
  let d = nextDate;
  // Payments left, counted from next_date. A 15-period rosca on its 14th
  // instalment owes two more, not one a month until the heat death of the
  // universe -- without this the cash projection and the monthly totals carry
  // an obligation that has already ended.
  let left = remaining;
  if (left !== null && left <= 0) return out;
  // A bill whose next_date has slipped into the past still recurs; walk it
  // forward rather than dropping it.
  for (let k = 0; k < cap && d < from; k++) {
    d = f?.months ? addMonths(nextDate, f.months * (k + 1)) : addDays(d, f?.days ?? 30);
    if (left !== null && --left <= 0) return out;
  }
  for (let k = 0; k < cap; k++) {
    if (d > to) break;
    if (d >= from) out.push(d);
    if (left !== null && --left <= 0) break;
    const base = f?.months ? addMonths(d, f.months) : addDays(d, f?.days ?? 30);
    if (base === d) break;
    d = base;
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

const SAVING_CLASSES = new Set(['equity', 'fund', 'bond', 'structured', 'insurance', 'pension', 'rosca']);

export function listBills(db: DB): Bill[] {
  const rows = db
    .prepare(
      `SELECT b.id, b.origin, b.next_date, b.frequency, b.automatic, b.number_of_payments, b.currency AS billCurrency,
              b.security_id AS securityId,
              t.id AS tid, t.type, t.amount, t.transfer_amount, t.comment,
              t.account_id, t.to_account_id, t.payee_id,
              a.name AS account, a.currency, ta.name AS toAccount, ta.asset_class AS toClass,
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
}

export interface BillResult {
  ok: boolean;
  id?: number;
  error?: string;
}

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
  return null;
}

/**
 * Create or update a bill and its template transaction together.
 *
 * Imported bills stay editable: AceMoney is still recording alongside this app,
 * so a bill whose amount changed there would otherwise need editing in two
 * places. The edit is overwritten on the next import, which is the right
 * outcome -- AceMoney remains the source of truth for what it owns.
 */
export function saveBill(db: DB, input: BillInput): BillResult {
  const err = validateBill(input);
  if (err) return { ok: false, error: err };

  const magnitude = toMinor(input.amount);
  const amount = input.type === 'expense' ? -magnitude : magnitude;
  const transferAmount =
    input.type === 'transfer'
      ? input.transferAmount && input.transferAmount.trim()
        ? toMinor(input.transferAmount)
        : magnitude
      : null;

  let id: number;
  let tid: number;
  if (input.id) {
    const row = db.prepare('SELECT b.id, t.id AS tid FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE b.id = ?')
      .get(input.id) as { id: number; tid: number } | undefined;
    if (!row) return { ok: false, error: t('找不到這筆週期收支') };
    id = row.id;
    tid = row.tid;
  } else {
    const nb = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM bills').get() as { m: number };
    const nt = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM transactions').get() as { m: number };
    id = Math.max(APP_BILL_BASE, nb.m + 1);
    tid = Math.max(APP_ID_BASE, nt.m + 1);
  }

  try {
    db.transaction(() => {
      if (input.id) {
        db.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(tid);
        db.prepare('DELETE FROM transactions WHERE id = ?').run(tid);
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
      db.prepare(
        `INSERT INTO transactions
           (id, uid, date, type, amount, transfer_amount, comment, account_id, state,
            to_account_id, to_state, payee_id, bill_id, origin)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'uncleared', ?, ?, ?, ?, 'app')`,
      ).run(
        tid,
        input.nextDate,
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
    })();
    return { ok: true, id };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Move one occurrence past without writing anything.
 *
 * The month a bill genuinely did not happen -- the rosca someone else won, a
 * card with nothing on it -- has no honest ledger entry, so posting a zero is
 * wrong and leaving it due is a reminder that never clears. This is the third
 * option, and it touches next_date only.
 */
export function skipBill(db: DB, id: number): BillResult {
  const b = db.prepare('SELECT next_date, frequency, number_of_payments AS n FROM bills WHERE id = ?').get(id) as
    | { next_date: string; frequency: string; n: number | null }
    | undefined;
  if (!b) return { ok: false, error: t('找不到這筆週期收支') };
  // Counted against the instalments too: a skipped rosca month is still a month
  // of the rosca gone, and not decrementing would run the schedule a period long.
  db.prepare('UPDATE bills SET next_date = ?, number_of_payments = ? WHERE id = ?').run(
    nextOccurrence(b.next_date, b.frequency),
    b.n !== null ? Math.max(0, b.n - 1) : null,
    id,
  );
  return { ok: true, id };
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
    if (row.uid && row.uid !== ZERO_UID) {
      db.prepare(
        `INSERT INTO deleted_imports (uid, deleted_at, account, date, amount, note)
         VALUES (?, ?, NULL, ?, NULL, ?)
         ON CONFLICT(uid) DO NOTHING`,
      ).run(row.uid, new Date().toISOString(), row.next_date, t('週期收支：{label}', { label: label.slice(0, 80) }));
    }
    const rows = db.prepare('SELECT id FROM transactions WHERE bill_id = ?').all(id) as Array<{ id: number }>;
    for (const r of rows) {
      db.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(r.id);
      db.prepare('DELETE FROM trades WHERE transaction_id = ?').run(r.id);
      db.prepare('DELETE FROM transaction_tags WHERE transaction_id = ?').run(r.id);
      db.prepare('DELETE FROM transactions WHERE id = ?').run(r.id);
    }
    // A bill that was ever posted keeps its row, without a template: listBills,
    // duePosts, postBill and autopay all start from the template, so it no
    // longer shows or comes due, while the entries posted from it keep their
    // from_bill. That link is what groups a posting's legs for unpost and agent
    // undo, and what tells autopay a period was already paid -- clearing it
    // broke both. Only a bill with no postings is removed outright. Origin
    // 'app': a re-import neither deletes the row under those entries nor, with
    // its uid recorded above, brings the schedule back.
    const posted = db.prepare('SELECT 1 FROM transactions WHERE from_bill = ? LIMIT 1').get(id);
    if (posted) db.prepare("UPDATE bills SET origin = 'app' WHERE id = ?").run(id);
    else db.prepare('DELETE FROM bills WHERE id = ?').run(id);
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
 * `next_date` is the whole idempotency mechanism: posting advances it by one
 * period, so a bill can never post the same occurrence twice. Nothing posts on
 * its own -- an amount that drifts (a phone bill that varies month to month) would
 * otherwise write a confident wrong number into the ledger and the error would
 * only surface at reconciliation, with nothing to point at.
 */
export function duePosts(db: DB, opts: { today?: string; lookaheadDays?: number } | string = {}): DuePost[] {
  // The old signature took a date string; keep it working.
  const o = typeof opts === 'string' ? { today: opts } : opts;
  const on = o.today ?? new Date().toISOString().slice(0, 10);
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
        : occurrences(b.nextDate, b.frequency, b.nextDate, on, 400, b.numberOfPayments).length;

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

/** Advance a date by one period of the given frequency. */
export function nextOccurrence(date: string, frequency: string): string {
  const f = FREQ.get(frequency);
  return f?.months ? addMonths(date, f.months) : addDays(date, f?.days ?? 30);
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
  /**
   * Set when the leg is a purchase inside the destination account rather than a
   * category split -- a 定期定額 fund buy. Without the trades row the money just
   * leaves the account and no position ever appears.
   */
  trade?: { securityId: number; quantity: string; price: string; commission: string };
}

/** What the user has to supply for an investment post: the bill knows the debit,
 *  not how many units it bought. */
export interface TradeInput {
  quantity?: string | null;
  price?: string | null;
  commission?: string | null;
}

/** Asset classes where the transfer is funding a purchase, not paying a debt. */
const INVEST_CLASSES = new Set(['equity', 'fund', 'bond', 'structured']);

export function companionLegs(
  db: DB,
  bill: Bill,
  date: string,
  magnitude: D.Dec,
  trade?: TradeInput,
): { legs: CompanionLeg[]; error?: string } | null {
  if (bill.type !== 'transfer' || !bill.toAccountId) return null;
  const dest = db.prepare('SELECT asset_class FROM accounts WHERE id = ?').get(bill.toAccountId) as
    | { asset_class: string | null }
    | undefined;

  // A 定期定額 is two rows and the post only ever wrote one: the bank debit. The
  // buy had to be entered separately, and the entry form defaults its 資金來源 to
  // a bank -- so it wrote the debit a second time: a fund was charged once by
  // the bill and again by the form for one purchase. Writing both legs here
  // removes the step where that can happen.
  //
  // The units are not derivable: the bill knows how much leaves the bank, not what
  // NAV it bought at. So they come from the form, and with none supplied this
  // posts the debit alone exactly as before -- no silent guess at a share count.
  if (dest && INVEST_CLASSES.has(dest.asset_class ?? '')) {
    const qty = (trade?.quantity ?? '').replace(/[, ]/g, '');
    const price = (trade?.price ?? '').replace(/[, ]/g, '');
    const fee = (trade?.commission ?? '').replace(/[, ]/g, '') || '0';
    if (!qty || !price) return null;
    if (!/^\d+(\.\d+)?$/.test(qty) || Number(qty) <= 0) return { legs: [], error: t('股數必須是正數') };
    if (!/^\d+(\.\d+)?$/.test(price) || Number(price) <= 0) return { legs: [], error: t('單價必須是正數') };
    if (!/^\d+(\.\d+)?$/.test(fee)) return { legs: [], error: t('手續費格式不對') };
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
    if (!sec) return { legs: [], error: t('這個帳戶沒有過往交易，抓不到標的 —— 請先手動記一筆買進') };
    // D.mul, not a hand-rolled shift. These are 9dp fixed-point bigints and
    // getting the scaling wrong by one decade is exactly the class of bug
    // decimal.ts exists to prevent.
    const cost = D.mul(D.parse(qty), D.parse(price)) + D.parse(fee);
    // No check that the cost fits inside the debit. The first version refused
    // that and it was wrong: the account carries a running cash balance, so the
    // buy floats either side of the fixed monthly debit. In real 定期定額 history
    // the buy exceeds the debit in roughly one month in four, by a small amount
    // (say a 200.00 debit buying 201.50, the difference covered by leftover cash).
    // Refusing that made the feature unusable for exactly the months it was built for.
    //
    // What is worth catching is a mistyped price, because a wrong cost basis is
    // silent. Three times the debit is far outside anything observed (observed ratios
    // stay within about 1%) and far below a decade-sized typo.
    if (cost > magnitude * 3n)
      return {
        legs: [],
        error:
          t('買進金額 {cost} 是扣款金額 {debit} 的三倍以上，請確認股數與單價有沒有打錯', { cost: D.format(cost, 2), debit: D.format(magnitude, 2) }),
      };
    return {
      legs: [
        {
          categoryId: null,
          category: t('買進'),
          amount: -cost,
          comment: t('定期定額買進 {qty} 單位 @ {price}', { qty, price }) + (Number(fee) ? t('，手續費 {fee}', { fee }) : ''),
          trade: { securityId: sec.id, quantity: qty, price, commission: fee },
        },
      ],
    };
  }

  if (dest?.asset_class !== 'loan') return null;

  const name = db.prepare('SELECT name FROM accounts WHERE id = ?').get(bill.toAccountId) as { name: string };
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
  if (!loans.length) return { legs: [], error: t('找不到 {name} 對應的貸款資料，無法拆本金/利息', { name: name.name }) };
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
      { categoryId: principalCat, category: principal0.fullName.split(':').pop()!, amount: -principal, comment: provenance },
      { categoryId: interestCat, category: interest0.fullName.split(':').pop()!, amount: -interest, comment: provenance },
    ],
  };
}

// i18n-ignore-next-line: matches what companionLegs wrote, in zh-TW or en (data)
const DERIVED_MARKS = ['本金/利息為推算', 'Principal/interest derived'] as const;

/**
 * A mortgage interest split this app derived rather than read off a bank
 * statement: its provenance comment, in either language it may have been
 * written in.
 */
export function isDerivedSplit(comment: string | null): boolean {
  return !!comment && DERIVED_MARKS.some((m) => comment.includes(m));
}

export interface PostResult {
  ok: boolean;
  id?: number;
  error?: string;
}

/**
 * Turn one occurrence of a bill into a real ledger entry.
 *
 * The amount can be overridden at post time, which is the point: the schedule
 * knows the shape of the payment, only the bank knows this month's figure.
 */
export function postBill(
  db: DB,
  billId: number,
  opts: { amount?: string | null; date?: string | null } & TradeInput = {},
): PostResult {
  const bill = listBills(db).find((b) => b.id === billId);
  if (!bill) return { ok: false, error: t('找不到這筆週期收支') };
  const date = opts.date?.trim() || bill.nextDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: t('日期格式須為 YYYY-MM-DD') };

  const raw = (opts.amount ?? '').replace(/[, ]/g, '');
  const magnitude =
    raw && /^\d+(\.\d+)?$/.test(raw) ? D.toMinor(D.parse(raw)) : D.toMinor(bill.amount < 0n ? -bill.amount : bill.amount);
  const amount = bill.type === 'expense' ? -magnitude : magnitude;

  // A bill can carry no amount on purpose. A fee might be small one
  // month and many times larger the next, so there is no figure worth pre-filling and a
  // wrong one is worse than none -- the schedule is there to say "this is due",
  // not to guess.
  //
  // What must not happen is posting the placeholder. A zero row records nothing,
  // yet next_date still advances, so that month's reminder disappears and the
  // payment is silently never entered. Refusing here rather than in the page,
  // because the CLI and any future caller reach this too.
  if (magnitude === 0n)
    return { ok: false, error: t('這筆排程沒有預設金額（本來就要每期自己填），請填入這次實際金額再過帳') };

  const companions = companionLegs(db, bill, date, D.fromMinor(magnitude), {
    quantity: opts.quantity,
    price: opts.price,
    commission: opts.commission,
  });
  if (companions?.error) return { ok: false, error: companions.error };

  try {
    let id = 0;
    db.transaction(() => {
      const next = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM transactions').get() as { m: number };
      id = Math.max(APP_ID_BASE, next.m + 1);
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
        bill.type === 'transfer' ? Number(magnitude) : null,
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
        ).run(id, bill.securityId, D.toString(D.fromMinor(magnitude), 4));
      }
      for (const leg of companions?.legs ?? []) {
        const lid = ++nextId;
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

      // Advancing next_date is what makes posting idempotent.
      db.prepare('UPDATE bills SET next_date = ?, number_of_payments = ? WHERE id = ?').run(
        nextOccurrence(bill.nextDate, bill.frequency),
        bill.numberOfPayments !== null ? Math.max(0, bill.numberOfPayments - 1) : null,
        billId,
      );
    })();
    return { ok: true, id };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Undo a post: delete the entry and roll `next_date` back one period. */
export function unpostBill(db: DB, transactionId: number): PostResult {
  const row = db.prepare('SELECT from_bill AS b, date FROM transactions WHERE id = ?').get(transactionId) as
    | { b: number | null; date: string }
    | undefined;
  if (!row?.b) return { ok: false, error: t('這筆不是由週期收支產生的') };
  const bill = db.prepare('SELECT frequency, next_date FROM bills WHERE id = ?').get(row.b) as
    | { frequency: string; next_date: string }
    | undefined;
  db.transaction(() => {
    // A mortgage post is three rows; removing only the transfer would leave the
    // principal and interest legs behind with nothing funding them.
    const ids = (
      db
        .prepare('SELECT id FROM transactions WHERE from_bill = ? AND date = ?')
        .all(row.b, row.date) as Array<{ id: number }>
    ).map((r) => r.id);
    for (const i of ids) {
      db.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(i);
      // trades references the transaction and foreign_keys is ON, so it has to go
      // first. A 定期定額 post now carries one, and without this unposting one
      // failed on 'FOREIGN KEY constraint failed' -- the same ordering mistake
      // that made trade rows uneditable in entry.ts.
      db.prepare('DELETE FROM trades WHERE transaction_id = ?').run(i);
      db.prepare('DELETE FROM transaction_tags WHERE transaction_id = ?').run(i);
      db.prepare('DELETE FROM transactions WHERE id = ?').run(i);
    }
    // Rolling next_date back to the deleted occurrence is right only when that
    // occurrence was the latest one. Unpost an old posting while a newer one
    // stands and this would make an already-posted period due again -- press
    // 過帳 and the newer month gets written a second time. Nothing had ever hit
    // this because no page linked to unpost until now.
    const newer = db
      .prepare('SELECT COUNT(*) AS n FROM transactions WHERE from_bill = ? AND date > ?')
      .get(row.b, row.date) as { n: number };
    if (bill && newer.n === 0) db.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run(row.date, row.b);
  })();
  return { ok: true, id: transactionId };
}

export interface PostedEntry {
  /** The row to hand back to unpostBill. */
  id: number;
  billId: number;
  date: string;
  label: string;
  account: string;
  accountId: number;
  currency: string;
  amount: D.Dec;
  /** Rows this one posting wrote. A mortgage writes three. */
  legs: number;
  /** False when a newer posting of the same bill exists, so next_date stays put. */
  movesSchedule: boolean;
  /** The bill was deleted after this posting (its row is kept, its template is not). */
  billDeleted: boolean;
}

/**
 * What has been posted, newest first.
 *
 * One posting is not one row -- a mortgage writes the transfer plus principal
 * and interest, a 定期定額 writes the debit plus the purchase -- so these are
 * grouped by (bill, date), which is exactly the grouping unpostBill deletes by.
 * Showing the rows individually would offer three delete buttons that all do the
 * same thing.
 */
export function recentPosts(db: DB, limit = 24): PostedEntry[] {
  return (
    db
      .prepare(
        `SELECT MIN(t.id) AS id, t.from_bill AS billId, t.date,
                COUNT(*) AS legs, a.name AS account, a.currency, t.account_id AS accountId,
                COALESCE(bt.comment, ta.name, a.name) AS label,
                (SELECT tx.amount FROM transactions tx
                  WHERE tx.from_bill = t.from_bill AND tx.date = t.date
                  ORDER BY tx.id LIMIT 1) AS amount,
                (SELECT COUNT(*) FROM transactions n
                  WHERE n.from_bill = t.from_bill AND n.date > t.date) AS newer,
                NOT EXISTS (SELECT 1 FROM transactions tpl WHERE tpl.bill_id = t.from_bill) AS deleted
           FROM transactions t
           JOIN accounts a ON a.id = t.account_id
           LEFT JOIN transactions bt ON bt.bill_id = t.from_bill
           LEFT JOIN accounts ta ON ta.id = t.to_account_id
          WHERE t.from_bill IS NOT NULL
          GROUP BY t.from_bill, t.date
          ORDER BY t.date DESC, id DESC
          LIMIT ?`,
      )
      .all(limit) as Array<{
      id: number;
      billId: number;
      date: string;
      legs: number;
      account: string;
      currency: string;
      accountId: number;
      label: string | null;
      amount: number;
      newer: number;
      deleted: number;
    }>
  ).map((r) => ({
    id: r.id,
    billId: r.billId,
    date: r.date,
    legs: r.legs,
    account: r.account,
    accountId: r.accountId,
    currency: r.currency,
    label: (r.label ?? '').trim() || r.account,
    amount: D.fromMinor(r.amount),
    // A deleted bill has no schedule left to move back: deleteBill keeps its
    // row only so these postings stay grouped.
    movesSchedule: r.newer === 0 && !r.deleted,
    billDeleted: r.deleted === 1,
  }));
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
  const today = new Date().toISOString().slice(0, 10);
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
          AND t.date > date('now', '-${months} months')`,
    )
    .all() as Array<{ acct: string; cur: string; cls: string; minor: number; date: string; swept: number }>;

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
