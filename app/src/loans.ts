/**
 * Amortising debt.
 *
 * Mortgages can be reconstructed rather than read off a contract.
 * Only the payment, original amount and term were known; the rate came from
 * inverting the annuity formula, and the origination month came from asking
 * which start date makes the ledger's own cumulative principal match the
 * balance the bank reports. See `docs/mortgage-reconstruction.md` at the repository root.
 */
import type { DB } from './db.js';
import { loanOpeningError } from './opening.js';
import * as D from './decimal.js';
import { array, date, dec, hasSeed, int, loadSeed, nullable, object, optional, SeedFileError, str, type Spec } from './seedfile.js';
import {
  adopt,
  adoptedIds,
  APP_ID_FLOOR,
  attempt,
  FormError,
  nextAppId,
  optionalDate,
  parseDate,
  parseInteger,
  parseMinor,
  parsePercent,
  sourceOrDefault,
} from './edits.js';
import { t, tc } from './i18n/index.js';

export type Repayment = 'annuity' | 'equal_principal';

/** Getters, so each read is in the request's language. */
export const REPAYMENTS: Record<Repayment, string> = {
  get annuity() {
    return t('本息平均攤還');
  },
  get equal_principal() {
    return t('本金平均攤還');
  },
};

/** A rate in force from the instalment dated `from_date` (inclusive) on. */
export interface RateChange {
  from_date: string;
  annual_rate: string;
  source: string;
}

export interface Loan {
  id: number;
  name: string;
  lender: string | null;
  currency: string;
  principal: number; // minor units
  term_months: number;
  drawn_date: string | null;
  annual_rate: string;
  first_payment_date: string;
  monthly_payment: number; // minor units
  stated_outstanding: number | null;
  stated_asof: string | null;
  /** The liability account's name when the loan was linked, and the seed file's key. Display uses the account's current name. */
  legacy_account: string | null;
  /** The liability account the payments post to (migration 6): the link, kept across renames. */
  account_id: number | null;
  note: string | null;
  /** Interest-only instalments at the start (寬限期). */
  grace_months: number;
  repayment: Repayment;
  /** Later rates, oldest first. Empty for a fixed-rate loan. */
  rates: RateChange[];
}

export interface ScheduleRow {
  n: number;
  date: string;
  opening: D.Dec;
  interest: D.Dec;
  principal: D.Dec;
  closing: D.Dec;
  /** Annual rate this instalment's interest was charged at. */
  rate: D.Dec;
}

export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const total = (y * 12 + (m - 1)) + n;
  const yy = Math.floor(total / 12);
  const mm = (total % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** Payments due on or before `asOf`, counting the first payment as one. */
export function paymentsMade(loan: Loan, asOf: string): number {
  let n = 0;
  while (n < loan.term_months && addMonths(loan.first_payment_date, n) <= asOf) n++;
  return n;
}

/** The annual rate charged on the instalment dated `date`: the latest change on or before it. */
export function rateAt(loan: Pick<Loan, 'annual_rate' | 'rates'>, date: string): D.Dec {
  let r = loan.annual_rate;
  for (const c of loan.rates ?? []) if (c.from_date <= date) r = c.annual_rate;
  return D.parse(r);
}

/**
 * Level instalment that repays `balance` over `months` at `annualRate`:
 * P·r / (1 − (1+r)^−n), rounded half-up to the cent. (1+r)^n is built by
 * repeated multiplication in fixed point; no float touches it.
 */
export function annuityPayment(balance: D.Dec, annualRate: D.Dec, months: number): D.Dec {
  if (months <= 0) return balance;
  const r = D.div(annualRate, D.parse('12'));
  if (r === D.ZERO) return D.fromMinor(D.toMinor(D.div(balance, D.parse(String(months)))));
  let grow = D.parse('1');
  for (let i = 0; i < months; i++) grow = D.mul(grow, D.parse('1') + r);
  return D.fromMinor(D.toMinor(D.div(D.mul(D.mul(balance, r), grow), grow - D.parse('1'))));
}

/**
 * A loan with one rate, no grace period and level instalments: the shape every
 * loan had before rate changes existed. Its schedule is computed exactly as it
 * always was -- the stored `monthly_payment` throughout -- so no existing
 * balance moves by a cent.
 */
function isPlain(loan: Loan): boolean {
  return !(loan.rates ?? []).length && !loan.grace_months && (loan.repayment ?? 'annuity') === 'annuity';
}

/**
 * The amortisation schedule.
 *
 * - 本息平均攤還 (annuity): the instalment is `monthly_payment` (the level
 *   payment after any grace period, at the opening rate). When the rate
 *   changes, the lender re-levels the instalment over the months left, which is
 *   what Taiwanese floating-rate mortgages do; the new instalment is rounded to
 *   the cent like the original.
 * - 本金平均攤還 (equal principal): the same principal every month, the
 *   balance after grace divided by the months left; interest on top.
 * - 寬限期: the first `grace_months` instalments are interest only.
 * The last instalment settles whatever is left.
 */
export function schedule(loan: Loan, upTo?: string): ScheduleRow[] {
  if (isPlain(loan)) {
    const rate = D.parse(loan.annual_rate);
    const r = D.div(rate, D.parse('12'));
    const pay = D.fromMinor(loan.monthly_payment);
    const rows: ScheduleRow[] = [];
    let bal = D.fromMinor(loan.principal);
    for (let n = 0; n < loan.term_months && bal > 0n; n++) {
      const date = addMonths(loan.first_payment_date, n);
      if (upTo && date > upTo) break;
      const interest = D.mul(bal, r);
      // Final instalment settles whatever is left rather than overshooting.
      const principal = pay - interest > bal ? bal : pay - interest;
      const closing = bal - principal;
      rows.push({ n: n + 1, date, opening: bal, interest, principal, closing, rate });
      bal = closing;
    }
    return rows;
  }
  const grace = Math.min(loan.grace_months, loan.term_months - 1);
  const rows: ScheduleRow[] = [];
  let bal = D.fromMinor(loan.principal);
  let pay = D.fromMinor(loan.monthly_payment);
  let level: D.Dec | null = null; // equal-principal amount, fixed when grace ends
  // The rate the current instalment was levelled at: `monthly_payment` is at the opening rate.
  let payRate = D.parse(loan.annual_rate);
  for (let n = 0; n < loan.term_months && bal > 0n; n++) {
    const date = addMonths(loan.first_payment_date, n);
    if (upTo && date > upTo) break;
    const rate = rateAt(loan, date);
    const interest = D.mul(bal, D.div(rate, D.parse('12')));
    const left = loan.term_months - n;
    let principal: D.Dec;
    if (n < grace) principal = D.ZERO;
    else if (loan.repayment === 'equal_principal') {
      level ??= D.fromMinor(D.toMinor(D.div(bal, D.parse(String(left)))));
      principal = level;
    } else {
      // Re-levelled over the months left whenever the rate in force is not the
      // one the instalment was set at (a change during grace applies when it ends).
      if (rate !== payRate) {
        pay = annuityPayment(bal, rate, left);
        payRate = rate;
      }
      principal = pay - interest;
    }
    if (principal > bal || n === loan.term_months - 1) principal = bal;
    const closing = bal - principal;
    rows.push({ n: n + 1, date, opening: bal, interest, principal, closing, rate });
    bal = closing;
  }
  return rows;
}

/** Outstanding principal at `asOf`, preferring the lender's own figure. */
export function outstanding(loan: Loan, asOf: string): D.Dec {
  // Before the money was drawn there is no debt. Without this the net-worth
  // curve carries the full principal all the way back to 2009.
  if (loan.drawn_date && asOf < loan.drawn_date) return D.ZERO;
  if (loan.stated_outstanding !== null && loan.stated_asof && loan.stated_asof <= asOf) {
    const since = schedule(loan, asOf).filter((row) => row.date > loan.stated_asof!);
    let bal = D.fromMinor(loan.stated_outstanding);
    if (isPlain(loan)) {
      const r = D.div(D.parse(loan.annual_rate), D.parse('12'));
      const pay = D.fromMinor(loan.monthly_payment);
      for (let i = 0; i < since.length && bal > 0n; i++) {
        const interest = D.mul(bal, r);
        bal -= pay - interest > bal ? bal : pay - interest;
      }
      return bal;
    }
    // Same instalments as the schedule, interest recomputed on the stated balance.
    for (const row of since) {
      if (bal <= 0n) break;
      const interest = D.mul(bal, D.div(row.rate, D.parse('12')));
      let principal =
        row.n <= loan.grace_months
          ? D.ZERO
          : loan.repayment === 'equal_principal'
            ? row.principal
            : row.principal + row.interest - interest;
      if (principal > bal || row.n === loan.term_months) principal = bal;
      bal -= principal;
    }
    return bal;
  }
  const rows = schedule(loan, asOf);
  return rows.length ? rows[rows.length - 1]!.closing : D.fromMinor(loan.principal);
}

export function allLoans(db: DB): Loan[] {
  const rates = new Map<number, RateChange[]>();
  for (const r of db
    .prepare('SELECT loan_id, from_date, annual_rate, source FROM loan_rates ORDER BY loan_id, from_date')
    .all() as Array<RateChange & { loan_id: number }>) {
    const list = rates.get(r.loan_id) ?? [];
    list.push({ from_date: r.from_date, annual_rate: r.annual_rate, source: r.source });
    rates.set(r.loan_id, list);
  }
  return (db.prepare('SELECT * FROM loans ORDER BY id').all() as Array<Omit<Loan, 'rates'>>).map((l) => ({
    ...l,
    rates: rates.get(l.id) ?? [],
  }));
}

export function getLoan(db: DB, id: number): Loan | undefined {
  return allLoans(db).find((l) => l.id === id);
}

export type LoanSeed = Omit<Loan, 'id' | 'rates' | 'grace_months' | 'repayment' | 'account_id'> & {
  grace_months?: number;
  repayment?: Repayment;
  rate_changes?: Array<{ from: string; annual_rate: string; source?: string }>;
};

const repayment: Spec<Repayment> = (v, at) => {
  if (v === 'annuity' || v === 'equal_principal') return v;
  throw new SeedFileError(`${at}: expected "annuity" or "equal_principal"`);
};

/**
 * Loan terms from the seed file. When the contracts are lost they can be derived
 * and cross-checked against the ledger; every figure is reproducible from `npm run loans`.
 */
const LOAN_SEED: Spec<LoanSeed[]> = array(
  object({
    name: str,
    lender: nullable(str),
    currency: str,
    principal: int,
    term_months: int,
    annual_rate: dec,
    drawn_date: nullable(date),
    first_payment_date: date,
    monthly_payment: int,
    stated_outstanding: nullable(int),
    stated_asof: nullable(date),
    legacy_account: nullable(str),
    note: nullable(str),
    grace_months: optional(int),
    repayment: optional(repayment),
    rate_changes: optional(array(object({ from: date, annual_rate: dec, source: optional(str) }))),
  }),
);

/** Loan terms from `$LEDGER_HOME/seed/loans.json`. Amounts are integer minor units. */
export function loadLoanSeed(): LoanSeed[] {
  return loadSeed('loans', LOAN_SEED, []);
}

const UPSERT = `INSERT INTO loans (id, name, lender, currency, principal, term_months, annual_rate,
                    drawn_date, first_payment_date, monthly_payment, stated_outstanding,
                    stated_asof, legacy_account, account_id, note, grace_months, repayment)
 VALUES (@id, @name, @lender, @currency, @principal, @term_months, @annual_rate,
         @drawn_date, @first_payment_date, @monthly_payment, @stated_outstanding,
         @stated_asof, @legacy_account, @account_id, @note, @grace_months, @repayment)
 ON CONFLICT(id) DO UPDATE SET name = excluded.name, lender = excluded.lender, currency = excluded.currency,
   principal = excluded.principal, term_months = excluded.term_months, annual_rate = excluded.annual_rate,
   drawn_date = excluded.drawn_date, first_payment_date = excluded.first_payment_date,
   monthly_payment = excluded.monthly_payment, stated_outstanding = excluded.stated_outstanding,
   stated_asof = excluded.stated_asof, legacy_account = excluded.legacy_account, account_id = excluded.account_id,
   note = excluded.note, grace_months = excluded.grace_months, repayment = excluded.repayment`;

/**
 * The account a seed file's `legacy_account` names (a loan-class one first).
 * When nothing has that name -- the account was renamed in the app -- the
 * link the loan already has is kept: a name in a JSON file must not cut it.
 */
function seedAccountId(db: DB, id: number, name: string | null): number | null {
  if (!name) return null;
  const a = db
    .prepare("SELECT id FROM accounts WHERE name = ? ORDER BY asset_class = 'loan' DESC, id LIMIT 1")
    .get(name) as { id: number } | undefined;
  const accountId = a?.id ?? (db.prepare('SELECT account_id FROM loans WHERE id = ?').get(id) as { account_id: number | null } | undefined)?.account_id ?? null;
  if (accountId !== null) {
    const error = loanOpeningError(db, accountId);
    if (error) {
      console.warn(t('貸款種子未連結帳戶「{name}」：{error}', { name, error }));
      return null;
    }
  }
  return accountId;
}

/** The liability account linked to a loan, under its current name. */
export function loanAccount(db: DB, loan: Pick<Loan, 'account_id'>): { id: number; name: string; currency: string } | null {
  if (loan.account_id === null) return null;
  return (db.prepare('SELECT id, name, currency FROM accounts WHERE id = ?').get(loan.account_id) as
    | { id: number; name: string; currency: string }
    | undefined) ?? null;
}

/** Dependent rows first (rule 5): rate changes and property links reference the loan. */
function removeLoan(db: DB, id: number): void {
  db.prepare('DELETE FROM loan_rates WHERE loan_id = ?').run(id);
  db.prepare('DELETE FROM property_loans WHERE loan_id = ?').run(id);
  db.prepare('DELETE FROM loans WHERE id = ?').run(id);
}

function writeRates(db: DB, id: number, rates: RateChange[]): void {
  db.prepare('DELETE FROM loan_rates WHERE loan_id = ?').run(id);
  const ins = db.prepare('INSERT INTO loan_rates (loan_id, from_date, annual_rate, source) VALUES (?, ?, ?, ?)');
  for (const r of rates) ins.run(id, r.from_date, r.annual_rate, r.source);
}

/**
 * Seed loans from the file. The file, when present, is the whole list of
 * *seeded* loans: the loan at position i keeps id i + 1 (as it always had, so
 * `carry.json`'s `loanId` still points at it), a loan dropped from the file is
 * removed. Loans adopted in the app (edited or deleted there) and loans created
 * there (ids from APP_ID_FLOOR) are never touched. Without a file there is
 * nothing to seed.
 */
export function seedLoans(db: DB): number {
  if (!hasSeed('loans')) return 0;
  const loans = loadLoanSeed();
  const adopted = adoptedIds(db, 'loans');
  let n = 0;
  db.transaction(() => {
    for (const { id } of db.prepare('SELECT id FROM loans WHERE id > ? AND id < ?').all(loans.length, APP_ID_FLOOR) as Array<{ id: number }>)
      if (!adopted.has(id)) removeLoan(db, id);
    const up = db.prepare(UPSERT);
    loans.forEach((l, i) => {
      const id = i + 1;
      if (adopted.has(id)) return;
      const { rate_changes, ...row } = l;
      up.run({
        ...row,
        id,
        account_id: seedAccountId(db, id, row.legacy_account),
        grace_months: l.grace_months ?? 0,
        repayment: l.repayment ?? 'annuity',
      });
      writeRates(
        db,
        id,
        (rate_changes ?? []).map((c) => ({ from_date: c.from, annual_rate: c.annual_rate, source: c.source ?? 'loans.json' })),
      );
      n++;
    });
  })();
  return n;
}

// ------------------------------------------------------------------ editing in the app

/** What the loan form posts. Everything is the raw string the user typed. */
export interface LoanInput {
  id?: number | null;
  name?: string | null;
  lender?: string | null;
  currency?: string | null;
  principal?: string | null;
  termMonths?: string | null;
  annualRate?: string | null; // percent
  drawnDate?: string | null;
  firstPaymentDate?: string | null;
  monthlyPayment?: string | null; // blank = computed
  statedOutstanding?: string | null;
  statedAsOf?: string | null;
  /** Liability account id, as the form posts it. */
  accountId?: string | number | null;
  /** Liability account by name (seed-style callers); used when accountId is absent. */
  account?: string | null;
  graceMonths?: string | null;
  repayment?: string | null;
  note?: string | null;
  rates?: Array<{ from?: string | null; rate?: string | null; source?: string | null }>;
}

/**
 * Validate a loan form into the row the engine would use -- without writing it,
 * so the same function drives the preview and the save. Throws FormError.
 */
export function loanFromInput(db: DB, input: LoanInput): Loan {
  const id = input.id ?? 0;
  const name = (input.name ?? '').trim();
  if (!name) throw new FormError(t('請填貸款名稱'));
  const dup = db.prepare('SELECT id FROM loans WHERE name = ? AND id != ?').get(name, id) as { id: number } | undefined;
  if (dup) throw new FormError(t('已經有一筆叫「{name}」的貸款', { name }));
  const currency = (input.currency ?? '').trim().toUpperCase();
  if (!db.prepare('SELECT 1 FROM currencies WHERE code = ?').get(currency)) throw new FormError(t('不認得幣別「{currency}」', { currency }));
  const principal = parseMinor(input.principal, tc('label', '貸款金額'), { positive: true });
  const term = parseInteger(input.termMonths, tc('label', '期數（月）'), 1, 600);
  const annual_rate = parsePercent(input.annualRate, tc('label', '年利率'), D.parse('30'));
  const first = parseDate(input.firstPaymentDate, tc('label', '首次還款日'));
  const drawn = optionalDate(input.drawnDate, tc('label', '撥款日'));
  if (drawn && drawn > first) throw new FormError(t('撥款日不可以晚於首次還款日'));
  const grace = (input.graceMonths ?? '').trim() ? parseInteger(input.graceMonths, tc('label', '寬限期（月）'), 0, term - 1) : 0;
  const rep = (input.repayment ?? 'annuity') as Repayment;
  if (!(rep in REPAYMENTS)) throw new FormError(t('還款方式只能是本息平均攤還或本金平均攤還'));

  const statedRaw = (input.statedOutstanding ?? '').trim();
  const statedAsOf = optionalDate(input.statedAsOf, tc('label', '銀行回報餘額的日期'));
  const stated = statedRaw ? parseMinor(statedRaw, tc('label', '銀行回報的餘額')) : null;
  if ((stated === null) !== (statedAsOf === null)) throw new FormError(t('銀行回報的餘額和日期要一起填（或都留空）'));
  if (statedAsOf && statedAsOf < (drawn ?? first))
    throw new FormError(t('銀行回報餘額的日期早於貸款開始'));

  type Acc = { id: number; name: string; asset_class: string; currency: string };
  const byId = String(input.accountId ?? '').trim();
  const byName = (input.account ?? '').trim();
  let acc: Acc | null = null;
  if (byId) {
    acc = (db.prepare('SELECT id, name, asset_class, currency FROM accounts WHERE id = ?').get(Number(byId)) as Acc | undefined) ?? null;
    if (!acc) throw new FormError(t('找不到帳戶 #{id}', { id: byId }));
  } else if (byName) {
    acc =
      (db
        .prepare("SELECT id, name, asset_class, currency FROM accounts WHERE name = ? ORDER BY asset_class = 'loan' DESC, id LIMIT 1")
        .get(byName) as Acc | undefined) ?? null;
    if (!acc) throw new FormError(t('找不到帳戶「{name}」', { name: byName }));
  }
  if (acc) {
    if (acc.asset_class !== 'loan') throw new FormError(t('帳戶「{name}」不是貸款類帳戶', { name: acc.name }));
    if (acc.currency !== currency) throw new FormError(t('帳戶「{name}」是 {accountCurrency}，貸款是 {currency}', { name: acc.name, accountCurrency: acc.currency, currency }));
    const previous = input.id ? getLoan(db, input.id) : undefined;
    const openingError = loanOpeningError(db, acc.id);
    if (openingError && previous?.account_id !== acc.id) throw new FormError(openingError);
  }

  const rates: RateChange[] = [];
  for (const [i, r] of (input.rates ?? []).entries()) {
    if (![r.from, r.rate, r.source].some((x) => (x ?? '').trim())) continue;
    const from_date = parseDate(r.from, t('第 {n} 筆利率調整的生效日', { n: i + 1 }));
    const rate = parsePercent(r.rate, t('第 {n} 筆利率調整的年利率', { n: i + 1 }), D.parse('30'));
    if (rates.some((x) => x.from_date === from_date)) throw new FormError(t('{date} 有兩筆利率調整', { date: from_date }));
    rates.push({ from_date, annual_rate: rate, source: sourceOrDefault(r.source) });
  }
  rates.sort((a, b) => (a.from_date < b.from_date ? -1 : 1));

  const loan: Loan = {
    id,
    name,
    lender: (input.lender ?? '').trim() || null,
    currency,
    principal,
    term_months: term,
    annual_rate,
    drawn_date: drawn,
    first_payment_date: first,
    monthly_payment: 0,
    stated_outstanding: stated,
    stated_asof: statedAsOf,
    legacy_account: acc?.name ?? null,
    account_id: acc?.id ?? null,
    note: sourceOrDefault(input.note),
    grace_months: grace,
    repayment: rep,
    rates,
  };
  const firstInterest = D.mul(D.fromMinor(principal), D.div(D.parse(annual_rate), D.parse('12')));
  const typed = (input.monthlyPayment ?? '').trim();
  if (rep === 'equal_principal') {
    if (typed) throw new FormError(t('本金平均攤還每月金額不同，月付金由系統計算，請留空'));
  } else if (typed) {
    loan.monthly_payment = parseMinor(typed, tc('label', '月付金'), { positive: true });
    if (D.fromMinor(loan.monthly_payment) <= firstInterest)
      throw new FormError(
        t('月付金 {payment} 不夠付第一期利息 {interest}，本金永遠還不完', {
          payment: D.format(D.fromMinor(loan.monthly_payment), 2),
          interest: D.format(firstInterest, 2),
        }),
      );
  } else {
    loan.monthly_payment = Number(D.toMinor(annuityPayment(D.fromMinor(principal), D.parse(annual_rate), term - grace)));
  }
  if (rep === 'equal_principal') {
    // Shown as 月付金: the first full instalment after grace.
    const row = schedule({ ...loan, monthly_payment: 0 }).find((r) => r.n === grace + 1);
    loan.monthly_payment = row ? Number(D.toMinor(row.principal + row.interest)) : 0;
  }
  return loan;
}

/** Create or update a loan from the form. Editing a seeded loan adopts it. */
export function saveLoan(db: DB, input: LoanInput): { ok: true; id: number } | { ok: false; error: string } {
  if (input.id && !db.prepare('SELECT 1 FROM loans WHERE id = ?').get(input.id)) return { ok: false, error: t('找不到這筆貸款') };
  return attempt(() => {
    const loan = loanFromInput(db, input);
    const id = input.id || nextAppId(db, 'loans');
    db.transaction(() => {
      const { rates, ...row } = loan;
      db.prepare(UPSERT).run({ ...row, id });
      writeRates(db, id, rates);
      if (id < APP_ID_FLOOR) adopt(db, 'loans', id);
    })();
    return { id };
  });
}

/** Delete a loan and its rate changes and property links. A seeded one stays deleted on the next seed. */
export function deleteLoan(db: DB, id: number): { ok: boolean; error?: string } {
  if (!db.prepare('SELECT 1 FROM loans WHERE id = ?').get(id)) return { ok: false, error: t('找不到這筆貸款') };
  db.transaction(() => {
    removeLoan(db, id);
    if (id < APP_ID_FLOOR) adopt(db, 'loans', id);
  })();
  return { ok: true };
}
