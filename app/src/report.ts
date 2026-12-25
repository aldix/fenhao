/**
 * Income and expense over an arbitrary date range -- AceMoney's report tab.
 *
 * Two decisions shape every number here.
 *
 * **Which accounts count.** By default only `cash` and `credit`, because that
 * is household cash flow, plus mortgage interest wherever it is booked (the
 * three-leg posting puts it on the loan account), and never mortgage principal,
 * which pays down a debt rather than spending money (`cashflowScopeSql`). An investment account books sale proceeds as income
 * and a stock purchase as an expense; folding those in would report a stock
 * disposal as that month's income and make the totals meaningless. The wider view
 * is available with `scope: 'all'` for the months when the question really is
 * "everything that moved".
 *
 * **Which rate.** Each transaction is converted at the rate on *its own date*,
 * not today's. A 2019 HKD expense reported at the 2026 rate would silently
 * restate seven years of history every time the currency moved.
 *
 * Transfers never appear. Moving money between your own accounts is not income
 * and not spending, and counting it would double every mortgage payment.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { adjustmentIds } from './insurance.js';
import { fxTable, rateLookup } from './networth.js';
import { baseCurrency } from './base-currency.js';
import { attributedRows } from './attribution.js';
import { roleAssignments, roleIds } from './roles.js';
import { investmentIncomeSql } from './income.js';
import { positionPerformance } from './performance.js';
import { t } from './i18n/index.js';
import { ledgerToday } from './today.js';

export type Scope = 'cashflow' | 'all';

export interface CategoryLine {
  /** Full path, e.g. `飲食:餐廳`. */
  name: string;
  /** First segment, the level the summary groups on. */
  top: string;
  total: D.Dec;
  count: number;
  share: D.Dec;
  /** Same category in the comparison period, when one was computed. */
  previous: D.Dec | null;
}

export interface Group {
  top: string;
  total: D.Dec;
  count: number;
  share: D.Dec;
  previous: D.Dec | null;
  children: CategoryLine[];
}

export interface Report {
  from: string;
  to: string;
  scope: Scope;
  income: D.Dec;
  expense: D.Dec;
  net: D.Dec;
  incomeGroups: Group[];
  expenseGroups: Group[];
  monthly: Array<{ month: string; income: D.Dec; expense: D.Dec }>;
  /** Top counterparties by spend, which AceMoney reported separately. */
  payees: Array<{ name: string; total: D.Dec; count: number }>;
  /** The equally-long window immediately before `from`, when comparing. */
  compare: { from: string; to: string; income: D.Dec; expense: D.Dec } | null;
  /** Currencies with no rate at all -- reported, never treated as zero. */
  unconverted: string[];
}

/**
 * Label for rows with no category, shared with the drill-down filter. A key, not
 * display text: pages show it through `categoryLabel`.
 */
export const UNCATEGORISED = '（未分類）'; // i18n-ignore

/**
 * Category label for a distribution the ledger identified but never categorised.
 *
 * Synthetic, so no such row exists in `categories` -- the drill-down has to
 * resolve it back to the holding rather than look it up, which is what
 * `distributionHolding` is for. Without that the link returned 0 筆 while the
 * report showed a non-zero total.
 */
export const distributionLabel = (top: string, holding: string) => `${top}:配息（${holding}）`; // i18n-ignore (a key, see categoryLabel)

/** A report category as shown: the synthetic labels above in the current language, any other name as it is. */
export function categoryLabel(label: string, top: string): string {
  if (label === UNCATEGORISED) return t('（未分類）');
  const holding = distributionHolding(label, top);
  return holding === null ? label : t('{top}:配息（{holding}）', { top, holding });
}

/**
 * Top-level group the synthetic labels fall under: the top of the first
 * category with the `investment_income` role (roles.ts). A ledger that has not
 * assigned the role still gets a readable group name.
 */
export function distributionTop(db: DB): string {
  const first = roleAssignments(db, 'investment_income')[0];
  return first ? first.fullName.split(':')[0]! : t('投資收入');
}

/** The holding inside a `distributionLabel`, or null if this is a real category. */
export function distributionHolding(label: string, top: string): string | null {
  // i18n-ignore-start (the key distributionLabel writes)
  const head = `${top}:配息（`;
  return label.startsWith(head) && label.endsWith('）') && label.length > head.length + 1
    ? label.slice(head.length, -1)
    : null;
  // i18n-ignore-end
}

/** Transactions carrying a synthetic distribution label, for the drill-down. */
export function attributedIds(db: DB): number[] {
  return attributedRows(db)
    .filter((r) => {
      const has = db
        .prepare('SELECT 1 AS x FROM transaction_splits WHERE transaction_id = ? LIMIT 1')
        .get(r.transactionId) as { x: number } | undefined;
      // Only the ones the report relabels: a row already categorised keeps its
      // own category and is found the ordinary way.
      return !has;
    })
    .map((r) => r.transactionId);
}


const addDays = (iso: string, n: number) => new Date(Date.parse(iso) + n * 86400_000).toISOString().slice(0, 10);
const dayCount = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400_000) + 1;

const lastDayOf = (ym: string) => {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

/**
 * The period immediately before this one.
 *
 * A whole number of calendar months shifts by that many months; anything else
 * steps back by the same number of days. Without the first case, July (31
 * days) is compared against 05-31 to 06-30, which is arithmetically right and
 * completely useless.
 */
/** Earliest posted transaction, so a range covering everything has no "before". */
function ledgerStart(db: DB): string {
  const r = db.prepare('SELECT MIN(date) AS d FROM transactions WHERE bill_id IS NULL').get() as { d: string | null };
  return r.d ?? '1970-01-01';
}

export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const wholeMonths = from.endsWith('-01') && to === lastDayOf(to.slice(0, 7));
  if (wholeMonths) {
    const [fy, fm] = from.slice(0, 7).split('-').map(Number) as [number, number];
    const [ty, tm] = to.slice(0, 7).split('-').map(Number) as [number, number];
    const span = ty * 12 + tm - (fy * 12 + fm) + 1;
    const shift = (ym: string, n: number) => {
      const [y, m] = ym.split('-').map(Number) as [number, number];
      const t = y * 12 + (m - 1) - n;
      return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
    };
    const pf = shift(from.slice(0, 7), span);
    const pt = shift(to.slice(0, 7), span);
    return { from: `${pf}-01`, to: lastDayOf(pt) };
  }
  const days = dayCount(from, to);
  const pTo = addDays(from, -1);
  return { from: addDays(pTo, -(days - 1)), to: pTo };
}

interface Row {
  date: string;
  type: string;
  amount: number;
  currency: string;
  category: string;
  payee: string | null;
}

/**
 * The amount a row contributes, with `t` the transaction and `s` one of its
 * `transaction_splits` rows (LEFT JOINed): the split's own signed amount, or the
 * transaction's when it has no split. An imported entry can carry several
 * splits -- one bank debit filed as principal and interest -- and charging each
 * the whole debit counted the payment twice, once under each category.
 */
export const ROW_AMOUNT_SQL = 'COALESCE(s.amount, t.amount)';

/**
 * The `cashflow` scope as a WHERE condition, with `a` the row's account and `s`
 * its `transaction_splits` row. Household income and spending are the rows on
 * cash and card accounts, plus mortgage interest wherever it is booked -- a
 * mortgage payment posts its interest on the loan account, and that interest is
 * what the house costs to live in. Mortgage principal never counts: it moves
 * money from the bank into the debt and leaves net worth where it was
 * (`principalRepaid` reports it on its own). One definition for the report,
 * its drill-down and the spending page.
 */
export function cashflowScopeSql(): string {
  return (
    `((a.asset_class IN ('cash', 'credit') OR s.category_id IN ${roleIds(['mortgage_interest'])})` +
    ` AND (s.category_id IS NULL OR s.category_id NOT IN ${roleIds(['mortgage_principal'])}))`
  );
}

/**
 * Mortgage principal repaid in a date range, in the base currency, each row at
 * its own date's rate. Not spending (see `cashflowScopeSql`), but money that
 * left the household's hands, so the spending page shows it beside the total.
 */
export function principalRepaid(db: DB, from: string, to: string): { total: D.Dec; rows: number; unconverted: string[] } {
  const rate = rateLookup(db);
  const unconverted = new Set<string>();
  let total = D.ZERO;
  const rows = db
    .prepare(
      `SELECT t.date, ${ROW_AMOUNT_SQL} AS amount, a.currency
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         JOIN transaction_splits s ON s.transaction_id = t.id
        WHERE t.bill_id IS NULL AND t.type = 'expense'
          AND s.category_id IN ${roleIds(['mortgage_principal'])}
          AND t.id NOT IN (${adjustmentIds().join(',') || '-1'})
          AND t.date >= ? AND t.date <= ?`,
    )
    .all(from, to) as Array<{ date: string; amount: number; currency: string }>;
  for (const r of rows) {
    const rr = rate(r.currency, r.date);
    if (rr === null) {
      unconverted.add(r.currency);
      continue;
    }
    total += -D.mul(D.fromMinor(r.amount), rr);
  }
  return { total, rows: rows.length, unconverted: [...unconverted] };
}

function fetchRows(db: DB, from: string, to: string, scope: Scope): Row[] {
  // Rows AceMoney tagged as a distribution but never categorised. They are not
  // unknown -- `attribution.ts` names the holding each one came from -- and
  // showing fund payouts as 「（未分類）」 hides income the app can already
  // account for. Labelled rather than dropped: the money is real, and the label
  // says the app inferred it rather than that the user filed it.
  const attributed = new Map<number, string>();
  for (const r of attributedRows(db)) attributed.set(r.transactionId, r.holding);
  const top = distributionTop(db);

  return (db
    .prepare(
      // i18n-ignore (UNCATEGORISED)
      `SELECT t.id, t.date, t.type, ${ROW_AMOUNT_SQL} AS amount, a.currency,
              COALESCE(c.full_name, '（未分類）') AS category, p.name AS payee
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN transaction_splits s ON s.transaction_id = t.id
         LEFT JOIN categories c ON c.id = s.category_id
         LEFT JOIN payees p ON p.id = t.payee_id
        WHERE t.bill_id IS NULL AND t.type IN ('income', 'expense')
          -- Valuation adjustments are not spending. A row that marks a policy
          -- down to its statement value would otherwise be the largest single
          -- "expense" of its year, filed under whatever category it happened to carry.
          AND t.id NOT IN (${adjustmentIds().join(',') || '-1'})
          AND t.date >= ? AND t.date <= ?
          ${scope === 'cashflow' ? `AND ${cashflowScopeSql()}` : ''}
        ORDER BY t.date`,
    )
    .all(from, to) as Array<Row & { id: number }>).map((r) => {
    if (r.category !== UNCATEGORISED) return r;
    const holding = attributed.get(r.id);
    return holding ? { ...r, category: distributionLabel(top, holding) } : r;
  });
}

export function buildReport(
  db: DB,
  opts: { from: string; to: string; scope?: Scope; compare?: boolean },
): Report {
  const scope = opts.scope ?? 'cashflow';
  const rate = rateLookup(db);
  const unconverted = new Set<string>();

  const conv = (minor: number, currency: string, date: string): D.Dec => {
    const r = rate(currency, date);
    if (r === null) {
      unconverted.add(currency);
      return D.ZERO;
    }
    return D.mul(D.fromMinor(minor), r);
  };

  const totals = (rows: Row[]) => {
    let income = D.ZERO;
    let expense = D.ZERO;
    for (const r of rows) {
      const v = conv(r.amount, r.currency, r.date);
      if (r.type === 'income') income += v;
      else expense += -v;
    }
    return { income, expense };
  };

  const rows = fetchRows(db, opts.from, opts.to, scope);
  // 「全部」 reaches back past the first entry, so its "previous period" is empty
  // by construction. Reporting 上一期淨額 0 there is not a comparison, it is noise.
  const comparable = opts.compare && opts.from > ledgerStart(db);
  const { income, expense } = totals(rows);

  // The preceding window. Whole calendar months shift by months, so July is
  // compared with June rather than with "the 31 days before July", which for a
  // 31-day month reaches back into May and reads as an error.
  let compare: Report['compare'] = null;
  let prevByCat = new Map<string, D.Dec>();
  if (comparable) {
    const { from: pFrom, to: pTo } = previousPeriod(opts.from, opts.to);
    const pRows = fetchRows(db, pFrom, pTo, scope);
    const pt = totals(pRows);
    compare = { from: pFrom, to: pTo, income: pt.income, expense: pt.expense };
    for (const r of pRows) {
      const v = conv(r.amount, r.currency, r.date);
      const key = `${r.type}:${r.category}`;
      prevByCat.set(key, (prevByCat.get(key) ?? D.ZERO) + (r.type === 'income' ? v : -v));
    }
  }

  const byCat = new Map<string, { total: D.Dec; count: number }>();
  const monthly = new Map<string, { income: D.Dec; expense: D.Dec }>();
  const payees = new Map<string, { total: D.Dec; count: number }>();
  for (const r of rows) {
    const v = conv(r.amount, r.currency, r.date);
    const signed = r.type === 'income' ? v : -v;
    const key = `${r.type}:${r.category}`;
    const e = byCat.get(key) ?? { total: D.ZERO, count: 0 };
    e.total += signed;
    e.count++;
    byCat.set(key, e);

    const m = r.date.slice(0, 7);
    const mm = monthly.get(m) ?? { income: D.ZERO, expense: D.ZERO };
    if (r.type === 'income') mm.income += v;
    else mm.expense += -v;
    monthly.set(m, mm);

    if (r.type === 'expense' && r.payee) {
      const p = payees.get(r.payee) ?? { total: D.ZERO, count: 0 };
      p.total += -v;
      p.count++;
      payees.set(r.payee, p);
    }
  }

  const build = (kind: 'income' | 'expense', denom: D.Dec): Group[] => {
    const lines: CategoryLine[] = [];
    for (const [key, e] of byCat) {
      if (!key.startsWith(`${kind}:`)) continue;
      const name = key.slice(kind.length + 1);
      lines.push({
        name,
        top: name.split(':')[0] ?? name,
        total: e.total,
        count: e.count,
        share: denom === D.ZERO ? D.ZERO : D.div(e.total, denom),
        previous: comparable ? (prevByCat.get(key) ?? D.ZERO) : null,
      });
    }
    const groups = new Map<string, Group>();
    for (const l of lines) {
      const g =
        groups.get(l.top) ??
        ({ top: l.top, total: D.ZERO, count: 0, share: D.ZERO, previous: comparable ? D.ZERO : null, children: [] } as Group);
      g.total += l.total;
      g.count += l.count;
      if (g.previous !== null) g.previous += l.previous ?? D.ZERO;
      g.children.push(l);
      groups.set(l.top, g);
    }
    return [...groups.values()]
      .map((g) => ({
        ...g,
        share: denom === D.ZERO ? D.ZERO : D.div(g.total, denom),
        children: g.children.sort((a, b) => (b.total > a.total ? 1 : b.total < a.total ? -1 : 0)),
      }))
      .sort((a, b) => (b.total > a.total ? 1 : b.total < a.total ? -1 : 0));
  };

  return {
    from: opts.from,
    to: opts.to,
    scope,
    income,
    expense,
    net: income - expense,
    incomeGroups: build('income', income),
    expenseGroups: build('expense', expense),
    monthly: [...monthly]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([month, v]) => ({ month, ...v })),
    payees: [...payees]
      .map(([name, v]) => ({ name, ...v }))
      .sort((a, b) => (b.total > a.total ? 1 : b.total < a.total ? -1 : 0))
      .slice(0, 20),
    compare,
    unconverted: [...unconverted],
  };
}

export interface Preset {
  key: string;
  label: string;
  range: (today: string) => { from: string; to: string };
}

const monthStart = (iso: string) => `${iso.slice(0, 7)}-01`;
const monthEnd = (ym: string) => {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};
const shiftMonth = (ym: string, n: number) => {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};

export const PRESETS: Preset[] = [
  { key: 'this_month', get label() { return t('本月'); }, range: (t) => ({ from: monthStart(t), to: t }) },
  {
    key: 'last_month',
    get label() { return t('上個月'); },
    range: (t) => {
      const ym = shiftMonth(t.slice(0, 7), -1);
      return { from: `${ym}-01`, to: monthEnd(ym) };
    },
  },
  { key: 'last_3m', get label() { return t('近三個月'); }, range: (t) => ({ from: `${shiftMonth(t.slice(0, 7), -2)}-01`, to: t }) },
  { key: 'last_12m', get label() { return t('近十二個月'); }, range: (t) => ({ from: `${shiftMonth(t.slice(0, 7), -11)}-01`, to: t }) },
  { key: 'this_year', get label() { return t('今年'); }, range: (t) => ({ from: `${t.slice(0, 4)}-01-01`, to: t }) },
  {
    key: 'last_year',
    get label() { return t('去年'); },
    range: (t) => ({ from: `${Number(t.slice(0, 4)) - 1}-01-01`, to: `${Number(t.slice(0, 4)) - 1}-12-31` }),
  },
  {
    key: 'all',
    get label() { return t('全部'); },
    // A fixed bound before the ledger's first row. Hard-coding it rather than
    // querying for the minimum keeps `range` a pure function of the date, which
    // is what lets the presets be a plain table -- and any date before the first
    // row gives the same answer.
    range: (t) => ({ from: '2009-01-01', to: t }),
  },
];


export interface ActualCashflow {
  from: string;
  to: string;
  months: number;
  income: D.Dec;
  /**
   * Positive magnitude, the `cashflow` scope: includes mortgage interest, never
   * principal or transfers.
   */
  expense: D.Dec;
  /**
   * Mortgage principal paid, prepayments included: what went into the loans
   * minus the interest already counted in `expense`. Adding the two back gives
   * the instalments as paid.
   */
  mortgage: D.Dec;
  /** All mortgage interest counted in `expense`, wherever it was booked. */
  mortgageInterest: D.Dec;
  /** Transfers out to investment/insurance/rosca, net of what came back. */
  netInvested: D.Dec;
  net: D.Dec;
  /** Observed change in cash + credit balances -- the identity's ground truth. */
  cashChange: D.Dec;
  /**
   * net - cashChange. Not an error: flows are converted at each transaction's
   * own rate while the endpoint balances use the endpoint rates, so holding
   * foreign cash across a period where the rate moved produces a translation
   * difference. Verified by `baseOnlyGap`, which excludes currency entirely.
   */
  gap: D.Dec;
  /** The same identity restricted to accounts in the base currency. Must be zero. */
  baseOnlyGap: D.Dec;
  /**
   * Single entries big enough to distort a monthly average -- a mortgage
   * top-up, a car. Listed rather than filtered: which ones count as one-off is
   * a judgement, and the page should not make it silently.
   */
  oneOffs: Array<{ date: string; label: string; amount: D.Dec; kind: 'income' | 'expense' }>;
  /** Currencies without a rate: their entries and balances are in none of these figures. */
  unconverted: string[];
}

/**
 * What actually happened, as opposed to what the schedule says.
 *
 * The recurring page totals its own bills and calls the remainder a monthly
 * surplus. That can read as a healthy surplus while real spending is several
 * times larger, because only a small part of it was ever set up as a bill. Every figure here comes
 * from the ledger instead, and the identity is checked: income minus spending
 * minus mortgage principal minus net investment must equal the observed change
 * in cash. Spending carries the mortgage interest (`cashflowScopeSql`), so the
 * principal line is the money into the loans less that interest.
 */
export function actualCashflow(
  db: DB,
  opts: { months?: number; today?: string; oneOffOver?: string } = {},
): ActualCashflow {
  const months = opts.months ?? 12;
  const today = opts.today ?? ledgerToday();
  // Whole months only, ending with the last complete one.
  const to = addDays(`${today.slice(0, 7)}-01`, -1);
  const [ty, tm] = to.slice(0, 7).split('-').map(Number) as [number, number];
  const t0 = ty * 12 + (tm - 1) - (months - 1);
  const from = `${Math.floor(t0 / 12)}-${String((t0 % 12) + 1).padStart(2, '0')}-01`;
  const threshold = D.parse(opts.oneOffOver ?? '500000');

  const rate = rateLookup(db);
  const unconverted = new Set<string>();
  const conv = (minor: number, cur: string, date: string) => {
    const r = rate(cur, date);
    if (r !== null) return D.mul(D.fromMinor(minor), r);
    // An account that is empty on both ends of the period leaves nothing out.
    if (minor !== 0) unconverted.add(cur);
    return D.ZERO;
  };

  let income = D.ZERO;
  let expense = D.ZERO;
  for (const r of fetchRows(db, from, to, 'cashflow')) {
    const v = conv(r.amount, r.currency, r.date);
    if (r.type === 'income') income += v;
    else expense += -v;
  }

  const move = (sql: string) =>
    (db.prepare(sql).all(from, to) as Array<{ date: string; currency: string; minor: number }>).reduce(
      (s, r) => s + conv(r.minor, r.currency, r.date),
      D.ZERO,
    );

  // The cash side of the payment: what left the paying account, in its own
  // currency. transfer_amount is the loan's side, in the loan's currency.
  const intoLoans = move(
    `SELECT t.date, a.currency, t.amount AS minor FROM transactions t
       JOIN accounts a ON a.id = t.account_id JOIN accounts ta ON ta.id = t.to_account_id
      WHERE ta.asset_class = 'loan' AND t.bill_id IS NULL AND t.date >= ? AND t.date <= ?`,
  );
  // The scope moved two kinds of row across the cash-account line: interest on
  // a loan account now counts as spending, principal on a bank or card no
  // longer does. Shift both into the principal line so the identity still
  // compares like with like. Each is the negative expense amount, so negated.
  const roleRows = (role: 'mortgage_interest' | 'mortgage_principal', onCash: boolean | null) =>
    -move(
      `SELECT t.date, a.currency, ${ROW_AMOUNT_SQL} AS minor FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         JOIN transaction_splits s ON s.transaction_id = t.id
        WHERE t.type = 'expense' AND t.bill_id IS NULL
          AND s.category_id IN ${roleIds([role])}
          AND (${onCash === null ? '1' : `${onCash ? '' : 'NOT '}a.asset_class IN ('cash', 'credit')`})
          AND t.id NOT IN (${adjustmentIds().join(',') || '-1'})
          AND t.date >= ? AND t.date <= ?`,
    );
  const mortgage = intoLoans - roleRows('mortgage_interest', false) + roleRows('mortgage_principal', true);
  // For comparing with the schedule, which counts a whole instalment as 貸款還款
  // and none of it as spending: principal plus this is the instalment as paid.
  const mortgageInterest = roleRows('mortgage_interest', null);
  const netInvested =
    move(
      `SELECT t.date, a.currency, t.amount AS minor FROM transactions t
         JOIN accounts a ON a.id = t.account_id JOIN accounts ta ON ta.id = t.to_account_id
        WHERE t.type = 'transfer' AND a.asset_class IN ('cash', 'credit')
          AND ta.asset_class NOT IN ('cash', 'credit', 'loan')
          AND t.bill_id IS NULL AND t.date >= ? AND t.date <= ?`,
    ) -
    move(
      `SELECT t.date, ta.currency, t.transfer_amount AS minor FROM transactions t
         JOIN accounts a ON a.id = t.account_id JOIN accounts ta ON ta.id = t.to_account_id
        WHERE t.type = 'transfer' AND ta.asset_class IN ('cash', 'credit')
          AND a.asset_class NOT IN ('cash', 'credit', 'loan')
          AND t.bill_id IS NULL AND t.date >= ? AND t.date <= ?`,
    );

  const balAt = (on: string) =>
    (
      db
        .prepare(
          `SELECT a.currency, a.initial_balance
                  + COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END)
                                FROM transactions t WHERE t.account_id = a.id AND t.bill_id IS NULL AND t.date <= ?), 0)
                  + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                               WHERE t.to_account_id = a.id AND t.bill_id IS NULL AND t.date <= ?), 0) AS minor
             FROM accounts a WHERE a.asset_class IN ('cash', 'credit')`,
        )
        .all(on, on) as Array<{ currency: string; minor: number }>
    ).reduce((s, r) => s + conv(r.minor, r.currency, on), D.ZERO);

  const net = income - expense - mortgage - netInvested;
  const oneOffs = (
    db
      .prepare(
        // i18n-ignore (UNCATEGORISED)
        `SELECT t.date, t.type, ${ROW_AMOUNT_SQL} AS amount, a.currency, COALESCE(c.full_name, '（未分類）') AS label
           FROM transactions t JOIN accounts a ON a.id = t.account_id
           LEFT JOIN transaction_splits s ON s.transaction_id = t.id
           LEFT JOIN categories c ON c.id = s.category_id
          WHERE t.bill_id IS NULL AND t.type IN ('income', 'expense')
            AND ${cashflowScopeSql()} AND t.date >= ? AND t.date <= ?
          ORDER BY ABS(${ROW_AMOUNT_SQL}) DESC LIMIT 40`,
      )
      .all(from, to) as Array<{ date: string; type: string; amount: number; currency: string; label: string }>
  )
    .map((r) => ({
      date: r.date,
      label: r.label,
      amount: conv(Math.abs(r.amount), r.currency, r.date),
      kind: r.type as 'income' | 'expense',
    }))
    .filter((r) => r.amount >= threshold);

  const cashChange = balAt(to) - balAt(addDays(from, -1));

  // The same identity with currency taken out of the picture. If this is not
  // zero the arithmetic is genuinely wrong; if only the all-currency gap is
  // non-zero, it is FX translation and nothing is missing.
  const twd = (sql: string) =>
    D.fromMinor((db.prepare(sql).get(from, to) as { n: number }).n);
  // The base code goes into the SQL text: it is a validated ISO code from meta.
  const B = baseCurrency(db).replace(/[^A-Z]/g, '');
  const CASH_BASE = `a.asset_class IN ('cash','credit') AND a.currency = '${B}'`;
  const tIn = twd(`SELECT COALESCE(SUM(t.amount),0) n FROM transactions t JOIN accounts a ON a.id=t.account_id
    WHERE ${CASH_BASE} AND t.type='income' AND t.bill_id IS NULL AND t.date>=? AND t.date<=?`);
  const tEx = twd(`SELECT COALESCE(SUM(t.amount),0) n FROM transactions t JOIN accounts a ON a.id=t.account_id
    WHERE ${CASH_BASE} AND t.type='expense' AND t.bill_id IS NULL AND t.date>=? AND t.date<=?`);
  const tOut = twd(`SELECT COALESCE(SUM(t.amount),0) n FROM transactions t JOIN accounts a ON a.id=t.account_id
    JOIN accounts ta ON ta.id=t.to_account_id
    WHERE ${CASH_BASE} AND NOT (ta.asset_class IN ('cash','credit') AND ta.currency='${B}')
      AND t.type='transfer' AND t.bill_id IS NULL AND t.date>=? AND t.date<=?`);
  const tBack = twd(`SELECT COALESCE(SUM(t.transfer_amount),0) n FROM transactions t JOIN accounts a ON a.id=t.account_id
    JOIN accounts ta ON ta.id=t.to_account_id
    WHERE ta.asset_class IN ('cash','credit') AND ta.currency='${B}'
      AND NOT (a.asset_class IN ('cash','credit') AND a.currency='${B}')
      AND t.type='transfer' AND t.bill_id IS NULL AND t.date>=? AND t.date<=?`);
  const tBal = (on: string) =>
    D.fromMinor(
      (db.prepare(`SELECT COALESCE(SUM(x),0) n FROM (
        SELECT a.initial_balance
          + COALESCE((SELECT SUM(CASE WHEN t.type='transfer' THEN -t.amount ELSE t.amount END)
                        FROM transactions t WHERE t.account_id=a.id AND t.bill_id IS NULL AND t.date<=?),0)
          + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                       WHERE t.to_account_id=a.id AND t.bill_id IS NULL AND t.date<=?),0) AS x
        FROM accounts a WHERE ${CASH_BASE})`).get(on, on) as { n: number }).n,
    );
  const baseOnlyGap = tIn + tEx - tOut + tBack - (tBal(to) - tBal(addDays(from, -1)));

  return {
    from, to, months, income, expense, mortgage, mortgageInterest, netInvested, net, cashChange,
    gap: net - cashChange, baseOnlyGap, oneOffs, unconverted: [...unconverted],
  };
}

/* ------------------------------------------------------------ 投資的貢獻 */

export interface DistributionRow {
  id: number;
  date: string;
  minor: number;
  currency: string;
  assetClass: string;
  /** The holding it belongs to -- the paying account when nothing claims it. */
  holdingId: number;
}

/**
 * The period's distributions, each attributed to a holding.
 *
 * Shared by `investmentResult` and the drill-down so a line in the breakdown and
 * the transactions behind it cannot disagree: the same rows, resolved the same
 * way, or the detail would not be evidence for the number above it.
 */
export function distributionRows(db: DB, from: string, to: string): DistributionRow[] {
  const rows = db
    .prepare(
      `SELECT t.id, t.date, t.amount AS minor, t.account_id AS own, a.currency, a.asset_class AS cls
         FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE ${investmentIncomeSql(db)} AND t.date >= ? AND t.date <= ?
        GROUP BY t.id`,
    )
    .all(from, to) as Array<{
    id: number;
    date: string;
    minor: number;
    own: number;
    currency: string;
    cls: string;
  }>;
  const secAccount = attributionAccountOf(db);
  const holdingOf = new Map<number, number>();
  for (const r of attributedRows(db)) {
    const aid = r.holdingAccountId ?? (r.securityId !== null ? secAccount.get(r.securityId) : undefined);
    if (aid !== undefined) holdingOf.set(r.transactionId, aid);
  }
  return rows.map((r) => ({
    id: r.id,
    date: r.date,
    minor: r.minor,
    currency: r.currency,
    assetClass: r.cls,
    holdingId: holdingOf.get(r.id) ?? r.own,
  }));
}

/**
 * Disposals in the period, per holding -- the rows behind 已實現.
 *
 * `remove_shares` counts, not just `sell`: a monthly-distribution fund redeems
 * units to pay the payout and books no sale, so filtering on `sell` alone sent
 * every fund's 已實現 link to an empty page.
 */
export function disposalIds(db: DB, accountId: number, from: string, to: string): number[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT t.id FROM transactions t
           JOIN trades tr ON tr.transaction_id = t.id
          WHERE t.account_id = ? AND tr.type IN ('sell', 'remove_shares') AND t.bill_id IS NULL
            AND t.date >= ? AND t.date <= ?`,
      )
      .all(accountId, from, to) as Array<{ id: number }>
  ).map((r) => r.id);
}

/** Every disposal in the period, for the summary figure's drill-down. */
export function allDisposalIds(db: DB, from: string, to: string): number[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT t.id FROM transactions t
           JOIN trades tr ON tr.transaction_id = t.id
          WHERE tr.type IN ('sell', 'remove_shares') AND t.bill_id IS NULL
            AND t.date >= ? AND t.date <= ?`,
      )
      .all(from, to) as Array<{ id: number }>
  ).map((r) => r.id);
}

/** How many disposal rows each holding has in the period, for deciding what to link. */
function disposalCounts(db: DB, from: string, to: string): Map<number, number> {
  const m = new Map<number, number>();
  for (const r of db
    .prepare(
      `SELECT t.account_id AS aid, COUNT(DISTINCT t.id) AS n FROM transactions t
         JOIN trades tr ON tr.transaction_id = t.id
        WHERE tr.type IN ('sell', 'remove_shares') AND t.bill_id IS NULL
          AND t.date >= ? AND t.date <= ?
        GROUP BY 1`,
    )
    .all(from, to) as Array<{ aid: number; n: number }>)
    m.set(r.aid, r.n);
  return m;
}

/** security → the investment account that holds it, for attributing bank-paid income. */
function attributionAccountOf(db: DB): Map<number, number> {
  const m = new Map<number, number>();
  for (const r of db
    .prepare(
      `SELECT DISTINCT tr.security_id AS sid, t.account_id AS aid
         FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
         JOIN accounts a ON a.id = t.account_id
        WHERE a.asset_class IN ('equity', 'fund', 'bond', 'structured')`,
    )
    .all() as Array<{ sid: number; aid: number }>)
    m.set(r.sid, r.aid);
  return m;
}

export interface InvestmentResult {
  from: string;
  to: string;
  /** Gain closed out by disposals in the period. */
  realised: D.Dec;
  /** Distributions received in the period, wherever they landed. */
  distributions: D.Dec;
  /** realised + distributions -- what the portfolio actually contributed. */
  total: D.Dec;
  /**
   * The part paid into a bank, so it is already inside the report's income and
   * must not be added to it twice.
   */
  paidToBank: D.Dec;
  /** The rest: gains closed out and distributions kept inside the holding. */
  notInReport: D.Dec;
  /** Rate date used for the position-currency → base step. */
  rateDate: string;
  /** Currencies with no rate; their gains and distributions are left out of every figure (rule 2). */
  unconverted: string[];
  /**
   * Every position that moved, for showing the work. All three amounts are in
   * the base currency -- an original-currency column was the whole reason the earlier
   * version needed a paragraph telling the reader not to add it up.
   */
  lines: Array<{
    account: string;
    accountId: number;
    assetClass: string;
    currency: string;
    realised: D.Dec;
    distributions: D.Dec;
    amount: D.Dec;
    /**
     * Disposal rows behind `realised`. Zero means the change came from the
     * average-cost book being recomputed rather than from anything the user did --
     * there is nothing to click through to, and a link to an empty page is worse
     * than no link.
     */
    disposals: number;
    /** Rows behind `distributions`. */
    payments: number;
  }>;
}

/**
 * What the investments contributed over a period, as a net figure.
 *
 * Neither scope answers this. `cashflow` sees only the distributions that were
 * paid into a bank and none of the gains closed out inside an investment account.
 * `all` adds the gross buys and sells instead -- millions of "income" against
 * millions of "expenses" in a busy year -- which is the container churn: the
 * same shares changing hands, not household income. The honest number is
 * realised gain plus distributions.
 *
 * Computed as the difference between two as-of snapshots, so it uses exactly the
 * same average-cost book as the portfolio page rather than a second definition
 * of what a realised gain is.
 */
export function investmentResult(db: DB, from: string, to: string): InvestmentResult {
  const spot = fxTable(db);
  const unconverted = new Set<string>();
  const conv = (v: D.Dec, cur: string) => {
    const r = spot.get(cur);
    if (r) return D.mul(v, r);
    if (v !== D.ZERO) unconverted.add(cur);
    return D.ZERO;
  };
  const snapshot = (on: string) => {
    const m = new Map<
      number,
      {
        name: string;
        assetClass: string;
        currency: string;
        realised: D.Dec;
        income: D.Dec;
        paidOut: D.Dec;
        realisedNative: D.Dec;
        incomeNative: D.Dec;
      }
    >();
    for (const p of positionPerformance(db, on))
      m.set(p.accountId, {
        name: p.account,
        assetClass: p.assetClass,
        currency: p.currency,
        realised: conv(p.realised, p.currency),
        income: conv(p.income, p.currency),
        paidOut: conv(p.paidOut, p.currency),
        realisedNative: p.realised,
        incomeNative: p.income,
      });
    return m;
  };
  const before = snapshot(addDays(from, -1));
  const after = snapshot(to);

  let realised = D.ZERO;
  const realisedOf = new Map<number, { realised: D.Dec; name: string; cls: string; cur: string }>();
  for (const [id, now] of after) {
    const was = before.get(id);
    const dr = now.realised - (was?.realised ?? D.ZERO);
    realised += dr;
    realisedOf.set(id, { realised: dr, name: now.name, cls: now.assetClass, cur: now.currency });
  }
  // Distributions come from the one canonical rule (`income.ts`), summed at each
  // payment's own date -- not from the snapshot deltas.
  //
  // The snapshots convert a position's cumulative income at today's rate, which
  // for a CNY-priced holding paying a USD dividend means USD→CNY at the payout
  // date and then CNY→TWD today: a few percent away from what the 收支表 shows
  // for the same dividend, with nothing on the page to account for it. And the snapshot's own
  // per-account income set turned out to be a third definition of "distribution".
  const rows = distributionRows(db, from, to);
  const rate = rateLookup(db);
  let distributions = D.ZERO;
  let paidToBank = D.ZERO;
  const perAccountIncome = new Map<number, D.Dec>();
  for (const r of rows) {
    const rr = rate(r.currency, r.date);
    if (rr === null) {
      unconverted.add(r.currency);
      continue;
    }
    const v = D.mul(D.fromMinor(r.minor), rr);
    distributions += v;
    // Landed somewhere spendable, so the 收支表 already counts it.
    if (r.assetClass === 'cash' || r.assetClass === 'credit') paidToBank += v;
    perAccountIncome.set(r.holdingId, (perAccountIncome.get(r.holdingId) ?? D.ZERO) + v);
  }

  const total = realised + distributions;
  const meta = (id: number) => {
    const r = realisedOf.get(id);
    if (r) return { name: r.name, cls: r.cls, cur: r.cur };
    const a = db.prepare('SELECT name, asset_class AS c, currency FROM accounts WHERE id = ?').get(id) as {
      name: string;
      c: string;
      currency: string;
    };
    return { name: a.name, cls: a.c, cur: a.currency };
  };
  const disposals = disposalCounts(db, from, to);
  const payments = new Map<number, number>();
  for (const r of rows) payments.set(r.holdingId, (payments.get(r.holdingId) ?? 0) + 1);
  const lines: InvestmentResult['lines'] = [];
  for (const id of new Set([...realisedOf.keys(), ...perAccountIncome.keys()])) {
    const r = realisedOf.get(id);
    const inc = perAccountIncome.get(id) ?? D.ZERO;
    const amount = (r?.realised ?? D.ZERO) + inc;
    if (amount === D.ZERO && (r?.realised ?? D.ZERO) === D.ZERO) continue;
    const m = meta(id);
    lines.push({
      account: m.name,
      accountId: id,
      assetClass: m.cls,
      currency: m.cur,
      realised: r?.realised ?? D.ZERO,
      distributions: inc,
      amount,
      disposals: disposals.get(id) ?? 0,
      payments: payments.get(id) ?? 0,
    });
  }
  lines.sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));
  return {
    from,
    to,
    realised,
    distributions,
    total,
    paidToBank,
    notInReport: total - paidToBank,
    rateDate: to,
    unconverted: [...unconverted],
    lines,
  };
}
