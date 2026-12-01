/**
 * Borrowed money put to work: is it earning more than it costs?
 *
 * The shape this tracks (configured in seed/carry.json): a mortgage top-up is
 * converted to a foreign currency on one date at one rate, parked briefly in a
 * deposit, then rolled through structured notes -- an FCN knocked out is
 * re-invested in the next one, and a range-accrual note holds the rest. Money
 * added to those note accounts later from elsewhere is not part of the carry.
 *
 * Answering it once by hand is easy; this keeps the answer current: interest is
 * the mortgage-interest rows (category role `mortgage_interest`) on the loan account plus what has accrued since the last
 * payment; income is every distribution on the note accounts plus the deposit's interest row, each at
 * its own day's rate; FX is reported separately because it is unrealised and
 * can reverse.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { array, date, dec, int, loadSeed, object, str, type Spec } from './seedfile.js';
import { allLoans, outstanding } from './loans.js';
import { investmentIncomeSql } from './income.js';
import { cashBalances, fxTable, rateLookup } from './networth.js';
import { allStructured } from './structured.js';
import { roleIds } from './roles.js';

export interface CarryConfig {
  title: string;
  loanId: number;
  loanAccount: string;
  converted: { date: string; twd: string; foreign: string; currency: string; rate: string };
  incomeAccounts: string[];
  /** Income rows outside those accounts that belong to this money. */
  extraIncomeIds: number[];
  note: string;
}

const CARRY_SEED: Spec<CarryConfig> = object({
  title: str,
  loanId: int,
  loanAccount: str,
  converted: object({ date: date, twd: dec, foreign: dec, currency: str, rate: dec }),
  incomeAccounts: array(str),
  extraIncomeIds: array(int),
  note: str,
});

/** The borrowed-money position to track, from `$LEDGER_HOME/seed/carry.json`; null when not set up. */
export function loadCarrySeed(): CarryConfig | null {
  return loadSeed<CarryConfig | null>('carry', CARRY_SEED, null);
}

export interface CarryMonth {
  month: string;
  interest: D.Dec;
  income: D.Dec;
}

export interface CarryResult {
  config: CarryConfig;
  asOf: string;
  loanName: string;
  rate: string;
  principal: D.Dec;
  outstanding: D.Dec;
  interestPaid: D.Dec;
  interestAccrued: D.Dec;
  interest: D.Dec;
  /** Share of the loan that was actually converted and invested. */
  investedShare: D.Dec;
  income: D.Dec;
  incomeForeign: D.Dec;
  /** `base` is null when the row's currency has no rate; it is then left out of `income` (rule 2). */
  rows: Array<{ id: number; date: string; account: string; foreign: D.Dec; base: D.Dec | null }>;
  /** Rows left out of `income` for want of a rate. Non-zero means `income` and `net` are incomplete. */
  unconverted: number;
  net: D.Dec;
  /** Unrealised: foreign principal × (spot − conversion rate). Null with no spot rate, not zero. */
  fx: D.Dec | null;
  spot: D.Dec | null;
  /** Income on the converted principal, annualised over the days since conversion. */
  incomeYield: number;
  months: CarryMonth[];
  /** A year at the notes' coupon rates on current principal (low: fixed coupons only) vs a year of interest. */
  forward: { low: D.Dec; high: D.Dec; interest: D.Dec };
}

export function carry(db: DB, cfg: CarryConfig | null = loadCarrySeed()): CarryResult | null {
  if (!cfg) return null;
  const loan = allLoans(db).find((l) => l.id === cfg.loanId);
  if (!loan) return null;
  const asOf = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const since = loan.drawn_date ?? cfg.converted.date;
  const rate = rateLookup(db);

  const interestRows = db
    .prepare(
      `SELECT t.date, -s.amount AS minor FROM transactions t
         JOIN transaction_splits s ON s.transaction_id = t.id
         JOIN accounts a ON a.id = t.account_id
        WHERE a.name = ? AND s.category_id IN ${roleIds(['mortgage_interest'])}
          AND t.bill_id IS NULL AND t.date BETWEEN ? AND ?
        ORDER BY t.date`,
    )
    .all(cfg.loanAccount, since, asOf) as Array<{ date: string; minor: number }>;
  const interestPaid = D.sum(interestRows.map((r) => D.fromMinor(r.minor)));
  const lastPaid = interestRows.length ? interestRows[interestRows.length - 1]!.date : since;
  const owed = outstanding(loan, asOf);
  const days = Math.max(0, Math.round((Date.parse(asOf) - Date.parse(lastPaid)) / 86400_000));
  const interestAccrued = D.div(D.mul(D.mul(owed, D.parse(loan.annual_rate)), D.parse(String(days))), D.parse('365'));
  const interest = interestPaid + interestAccrued;

  const ph = cfg.incomeAccounts.map(() => '?').join(',');
  const ids = cfg.extraIncomeIds.length ? cfg.extraIncomeIds.join(',') : '-1';
  const incomeRows = db
    .prepare(
      `SELECT t.id, t.date, a.name AS account, a.currency, t.amount AS minor
         FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE t.date BETWEEN ? AND ?
          AND ((a.name IN (${ph}) AND ${investmentIncomeSql(db)}) OR t.id IN (${ids}))
        GROUP BY t.id ORDER BY t.date`,
    )
    .all(since, asOf, ...cfg.incomeAccounts) as Array<{
    id: number;
    date: string;
    account: string;
    currency: string;
    minor: number;
  }>;
  const rows = incomeRows.map((r) => {
    const foreign = D.fromMinor(r.minor);
    const rr = rate(r.currency, r.date);
    return { id: r.id, date: r.date, account: r.account, foreign, base: rr ? D.mul(foreign, rr) : null };
  });
  const unconverted = rows.filter((r) => r.base === null).length;
  const income = D.sum(rows.flatMap((r) => (r.base === null ? [] : [r.base])));
  const incomeForeign = D.sum(rows.map((r) => r.foreign));

  const principal = D.fromMinor(loan.principal);
  const foreign = D.parse(cfg.converted.foreign);
  const spot = fxTable(db).get(cfg.converted.currency) ?? null;
  const fx = spot ? D.mul(foreign, spot - D.parse(cfg.converted.rate)) : null;
  const heldDays = Math.max(1, (Date.parse(asOf) - Date.parse(cfg.converted.date)) / 86400_000);
  const incomeYield = (Number(D.toString(incomeForeign, 4)) / Number(cfg.converted.foreign)) * (365 / heldDays);

  // Month by month, for the cumulative chart.
  const byMonth = new Map<string, CarryMonth>();
  const m = (d: string) => {
    const k = d.slice(0, 7);
    const e = byMonth.get(k) ?? { month: k, interest: D.ZERO, income: D.ZERO };
    byMonth.set(k, e);
    return e;
  };
  for (let d = since.slice(0, 7); d <= asOf.slice(0, 7); ) {
    m(`${d}-01`);
    const [y, mo] = d.split('-').map(Number) as [number, number];
    d = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
  }
  for (const r of interestRows) m(r.date).interest += D.fromMinor(r.minor);
  m(asOf).interest += interestAccrued;
  for (const r of rows) if (r.base !== null) m(r.date).income += r.base;
  const months = [...byMonth.values()].sort((a, b) => (a.month < b.month ? -1 : 1));

  // Forward: a year at the notes' own coupon rates, on what is in them now. The
  // income forecast lists only each FCN's next coupon (any observation day can
  // end it), so it cannot answer a 12-month question. This assumes the money stays
  // invested -- re-rolled into the next FCN on knock-out -- and gives a range-accrual
  // note as a range because its coupon counts days inside a rate band.
  const spotAll = fxTable(db);
  const cash = cashBalances(db, asOf);
  let low = D.ZERO;
  let high = D.ZERO;
  for (const p of allStructured(db)) {
    const name = (db.prepare('SELECT name FROM accounts WHERE id = ?').get(p.account_id) as { name: string } | undefined)?.name;
    if (!name || !cfg.incomeAccounts.includes(name) || !p.coupon_rate) continue;
    const bal = cash.get(p.account_id) ?? D.ZERO;
    const r = spotAll.get(p.currency);
    if (bal <= D.ZERO || !r) continue;
    const year = D.mul(D.mul(bal, D.parse(p.coupon_rate)), r);
    if (!p.coupon_conditional) low += year;
    high += year;
  }
  const forward = { low, high, interest: D.mul(owed, D.parse(loan.annual_rate)) };

  return {
    config: cfg,
    asOf,
    loanName: loan.name,
    rate: loan.annual_rate,
    principal,
    outstanding: owed,
    interestPaid,
    interestAccrued,
    interest,
    investedShare: D.div(D.parse(cfg.converted.twd), principal),
    income,
    incomeForeign,
    rows,
    unconverted,
    net: income - interest,
    fx,
    spot,
    incomeYield,
    months,
    forward,
  };
}
