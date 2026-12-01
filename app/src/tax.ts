/**
 * Income tax estimate for one calendar year, from the ledger.
 *
 * Three questions that the ledger can answer and nobody computes by hand until
 * May:
 *
 *   1. 海外所得 -- does it reach 100 萬, and with it, does the 最低稅負制 bite?
 *      Structured-note coupons (the issuers are typically offshore entities),
 *      foreign bond coupons, offshore fund distributions and US/HK/CN dividends
 *      are all overseas income, and together they can cross 100 萬 well before
 *      year end.
 *   2. 股利 8.5% 抵減 vs 28% 分開計稅 -- the better one depends on the marginal
 *      rate, which depends on salary.
 *   3. 二代健保 補充保費 -- 2.11% on any single domestic dividend or interest
 *      payment of 20,000 or more.
 *
 * It is an estimate and says so. Statutory amounts are the 2025 income-year
 * figures (filed May 2026) unless updated below -- the 2026 figures are
 * published by 財政部 at year end. Household size and deductions are the
 * single-filer defaults; every assumption is listed on the page. Rule 5 of
 * CLAUDE.md: a derived number carries its source.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { distributionRows } from './report.js';
import { incomeForecast } from './income.js';
import { rateLookup } from './networth.js';
import { baseCurrency } from './base-currency.js';
import { labelUnderRole, roleIds } from './roles.js';
import { N_, t } from './i18n/index.js';

/** 財政部 2025 年度（115 年 5 月申報）綜所稅額度。 */
export const TAX_TABLE = {
  year: 2025,
  exemption: 97_000,
  standardSingle: 131_000,
  standardMarried: 262_000,
  salarySpecial: 218_000,
  savingsSpecial: 270_000,
  brackets: [
    { upTo: 590_000, rate: 0.05 },
    { upTo: 1_330_000, rate: 0.12 },
    { upTo: 2_660_000, rate: 0.2 },
    { upTo: 4_980_000, rate: 0.3 },
    { upTo: Infinity, rate: 0.4 },
  ],
  dividendCreditRate: 0.085,
  dividendCreditCap: 80_000,
  dividendSeparateRate: 0.28,
  amtExemption: 7_500_000,
  amtRate: 0.2,
  overseasThreshold: 1_000_000,
  nhiRate: 0.0211,
  nhiSingleFloor: 20_000,
  mealAllowanceMonthly: 3_000,
};

export interface TaxLine {
  label: string;
  amount: D.Dec;
  count: number;
  note?: string;
}

export interface TaxInput {
  year: number;
  /** People claimed for 免稅額 (filer + spouse + dependants). */
  people: number;
  married: boolean;
  /** Include forecast income to year end, not just what has been booked. */
  projectRest: boolean;
}

export interface TaxEstimate {
  input: TaxInput;
  asOf: string;
  salary: TaxLine[];
  salaryTotal: D.Dec;
  salaryExcluded: TaxLine[];
  overseas: TaxLine[];
  overseasTotal: D.Dec;
  overseasCounted: boolean;
  domesticDividends: D.Dec;
  domesticInterest: D.Dec;
  otherInterest: D.Dec;
  excluded: TaxLine[];
  /** 綜合所得淨額 and tax under each dividend option. */
  options: Array<{
    key: 'combined' | 'separate';
    label: string;
    netIncome: D.Dec;
    progressiveTax: D.Dec;
    dividendTax: D.Dec;
    credit: D.Dec;
    payable: D.Dec;
    marginal: number;
  }>;
  best: 'combined' | 'separate';
  amt: { basicIncome: D.Dec; basicTax: D.Dec; regularTax: D.Dec; extra: D.Dec };
  nhi: Array<{ date: string; label: string; amount: D.Dec; premium: D.Dec }>;
  /**
   * Rows left out of every total above because their currency has no rate.
   * Rule 2: a missing rate is reported, never counted as zero -- a smaller
   * salary total would quietly understate the tax.
   */
  unconverted: Array<{ currency: string; rows: number; native: D.Dec }>;
  assumptions: string[];
}

const T = TAX_TABLE;
const n = (v: number) => D.parse(String(v));

export function progressiveTax(net: D.Dec): { tax: D.Dec; marginal: number } {
  let tax = D.ZERO;
  let lower = D.ZERO;
  let marginal = T.brackets[0]!.rate;
  for (const b of T.brackets) {
    if (net <= lower) break;
    const upper = b.upTo === Infinity ? net : n(b.upTo);
    const slice = (net < upper ? net : upper) - lower;
    if (slice > D.ZERO) {
      tax += D.mul(slice, n(b.rate));
      marginal = b.rate;
    }
    lower = upper;
  }
  return { tax, marginal };
}

/** Where a distribution's holding account puts it for tax. */
function taxClass(assetClass: string, currency: string): 'overseas' | 'domesticDividend' | 'otherInterest' | 'exempt' {
  if (assetClass === 'insurance') return 'exempt';
  if (assetClass === 'rosca') return 'otherInterest';
  if (assetClass === 'equity' && currency === 'TWD') return 'domesticDividend';
  // Structured notes, bonds, offshore funds and non-TWD equity are all offshore.
  return 'overseas';
}

const OVERSEAS_LABEL: Record<string, string> = {
  structured: N_('境外結構型商品配息'),
  bond: N_('海外債券票息'),
  fund: N_('境外基金配息'),
  equity: N_('海外股票股利'),
};

export function taxEstimate(db: DB, input: TaxInput): TaxEstimate {
  const from = `${input.year}-01-01`;
  const to = `${input.year}-12-31`;
  const asOf = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  // Taiwan's income tax is assessed in TWD, so every figure here is TWD
  // whatever the ledger's base currency: X -> TWD is X -> base over TWD -> base
  // on the same date (identity on a TWD ledger).
  const base = baseCurrency(db);
  const toBase = rateLookup(db);
  const one = D.parse('1');
  const rate = (cur: string, date: string): D.Dec | null => {
    if (base === 'TWD') return toBase(cur, date);
    if (cur === 'TWD') return one;
    const x = toBase(cur, date);
    const tw = toBase('TWD', date);
    return x && tw ? D.div(x, tw) : null;
  };
  const unconvertedBy = new Map<string, { rows: number; native: D.Dec }>();
  const miss = (cur: string, native: D.Dec) => {
    const e = unconvertedBy.get(cur) ?? { rows: 0, native: D.ZERO };
    e.rows++;
    e.native += native;
    unconvertedBy.set(cur, e);
  };
  /** Null when there is no rate; the row is then recorded in `unconverted` and skipped. */
  const conv = (minor: number, cur: string, date: string): D.Dec | null => {
    const r = rate(cur, date);
    if (r) return D.mul(D.fromMinor(minor), r);
    miss(cur, D.fromMinor(minor));
    return null;
  };

  // ---- salary, by category (role salary). Reimbursements (role reimbursement)
  // are not income, and a meal allowance (role meal_allowance) is exempt up to
  // 3,000 a month.
  const sal = db
    .prepare(
      `SELECT c.full_name AS cat, a.currency, t.date, s.amount AS minor,
              s.category_id IN ${roleIds(['reimbursement'])} AS reimb,
              s.category_id IN ${roleIds(['meal_allowance'])} AS meal
         FROM transactions t JOIN transaction_splits s ON s.transaction_id = t.id
         JOIN categories c ON c.id = s.category_id JOIN accounts a ON a.id = t.account_id
        WHERE t.bill_id IS NULL AND t.type = 'income' AND s.category_id IN ${roleIds(['salary'])}
          AND t.date BETWEEN ? AND ?`,
    )
    .all(from, to) as Array<{ cat: string; currency: string; date: string; minor: number; reimb: number; meal: number }>;
  const salBy = new Map<string, TaxLine>();
  const exBy = new Map<string, TaxLine>();
  const mealLabels = new Set<string>();
  const reimbLabels = new Set<string>();
  for (const r of sal) {
    const label = labelUnderRole(db, 'salary', r.cat, t('薪資'));
    const exempt = r.reimb === 1 || r.meal === 1;
    if (r.meal === 1) mealLabels.add(label);
    else if (r.reimb === 1) reimbLabels.add(label);
    const m = exempt ? exBy : salBy;
    const v = conv(r.minor, r.currency, r.date);
    if (v === null) continue;
    const e = m.get(label) ?? { label, amount: D.ZERO, count: 0 };
    e.amount += v;
    e.count++;
    m.set(label, e);
  }
  for (const ml of mealLabels) {
    const meal = exBy.get(ml);
    if (!meal) continue;
    const cap = n(T.mealAllowanceMonthly * 12);
    meal.note = t('每月 {cap} 以內免稅', { cap: T.mealAllowanceMonthly.toLocaleString() });
    if (meal.amount > cap) {
      const over = meal.amount - cap;
      const overLabel = t('{label}（超過免稅額）', { label: ml });
      salBy.set(overLabel, { label: overLabel, amount: over, count: meal.count });
      meal.amount = cap;
    }
  }
  for (const rl of reimbLabels) {
    const ex = exBy.get(rl);
    if (ex) ex.note = t('報帳款，不是所得');
  }
  const salary = [...salBy.values()].sort((a, b) => (b.amount > a.amount ? 1 : -1));
  const salaryTotal = D.sum(salary.map((s) => s.amount));

  // ---- distributions, classified by the holding they belong to.
  const accounts = new Map(
    (db.prepare('SELECT id, name, asset_class AS cls, currency FROM accounts').all() as Array<{
      id: number;
      name: string;
      cls: string;
      currency: string;
    }>).map((a) => [a.id, a]),
  );
  const overseasBy = new Map<string, TaxLine>();
  const excludedBy = new Map<string, TaxLine>();
  let domesticDividends = D.ZERO;
  let otherInterest = D.ZERO;
  const nhi: TaxEstimate['nhi'] = [];
  const addTo = (m: Map<string, TaxLine>, label: string, v: D.Dec, note?: string) => {
    const e = m.get(label) ?? { label, amount: D.ZERO, count: 0, note };
    e.amount += v;
    e.count++;
    m.set(label, e);
  };
  for (const r of distributionRows(db, from, to)) {
    const h = accounts.get(r.holdingId);
    const cls = h?.cls ?? r.assetClass;
    const cur = h?.currency ?? r.currency;
    const v = conv(r.minor, r.currency, r.date);
    if (v === null) continue;
    const k = taxClass(cls, cur);
    if (k === 'overseas') addTo(overseasBy, t(OVERSEAS_LABEL[cls] ?? N_('其他海外所得')), v);
    else if (k === 'domesticDividend') {
      domesticDividends += v;
      if (v >= n(T.nhiSingleFloor))
        nhi.push({ date: r.date, label: h?.name ?? '', amount: v, premium: D.mul(v, n(T.nhiRate)) });
    } else if (k === 'otherInterest') otherInterest += v;
    else addTo(excludedBy, t('保險給付／保單配息'), v, t('要保人與受益人同一人，不計入所得'));
  }

  // ---- bank interest. Simplification: CNY deposits are assumed to be held at a bank in
  // China (overseas); every other currency at a bank in Taiwan (domestic). Listed in assumptions.
  let domesticInterest = D.ZERO;
  for (const r of db
    .prepare(
      `SELECT t.date, a.currency, s.amount AS minor, a.name
         FROM transactions t JOIN transaction_splits s ON s.transaction_id = t.id
         JOIN accounts a ON a.id = t.account_id
        WHERE t.bill_id IS NULL AND t.type = 'income' AND s.category_id IN ${roleIds(['bank_interest'])}
          AND t.date BETWEEN ? AND ?`,
    )
    .all(from, to) as Array<{ date: string; currency: string; minor: number; name: string }>) {
    const v = conv(r.minor, r.currency, r.date);
    if (v === null) continue;
    if (r.currency === 'CNY') addTo(overseasBy, t('中國銀行存款利息'), v);
    else domesticInterest += v;
  }

  // ---- the rest of the year, from the forecast (contracted coupons, projected distributions).
  if (input.projectRest && asOf <= to) {
    const byName = new Map<string, { cls: string; currency: string }>();
    for (const a of accounts.values()) byName.set(a.name, { cls: a.cls, currency: a.currency });
    for (const s of db.prepare('SELECT name, asset_class AS cls, currency FROM securities').all() as Array<{
      name: string;
      cls: string;
      currency: string;
    }>)
      if (!byName.has(s.name)) byName.set(s.name, { cls: s.cls, currency: s.currency });
    for (const e of incomeForecast(db, 14)) {
      if (e.date <= asOf || e.date > to || !e.cash) continue;
      // The forecast is in the base currency at today's rate; in TWD here.
      const r = base === 'TWD' ? one : rate(e.currency, asOf);
      const v = e.base === null || r === null ? null : base === 'TWD' ? e.base : D.mul(e.amount, r);
      if (v === null) {
        miss(e.currency, e.amount);
        continue;
      }
      if (v === D.ZERO) continue;
      const h = byName.get(e.source) ?? { cls: 'other', currency: e.currency };
      const k = taxClass(h.cls, h.currency);
      if (k === 'overseas') addTo(overseasBy, t('{label}（預估）', { label: t(OVERSEAS_LABEL[h.cls] ?? N_('其他海外所得')) }), v);
      else if (k === 'domesticDividend') domesticDividends += v;
      else if (k === 'otherInterest') otherInterest += v;
      else addTo(excludedBy, t('保險給付／保單配息（預估）'), v, t('要保人與受益人同一人，不計入所得'));
    }
  }

  const overseas = [...overseasBy.values()].sort((a, b) => (b.amount > a.amount ? 1 : -1));
  const overseasTotal = D.sum(overseas.map((o) => o.amount));
  const overseasCounted = overseasTotal >= n(T.overseasThreshold);

  // ---- the two dividend options.
  const exemptions = n(T.exemption * input.people);
  const standard = n(input.married ? T.standardMarried : T.standardSingle);
  const salarySpecial = salaryTotal < n(T.salarySpecial) ? salaryTotal : n(T.salarySpecial);
  const savings = domesticInterest < n(T.savingsSpecial) ? domesticInterest : n(T.savingsSpecial);
  const baseGross = salaryTotal + domesticInterest + otherInterest;
  const options: TaxEstimate['options'] = (['combined', 'separate'] as const).map((key) => {
    const gross = baseGross + (key === 'combined' ? domesticDividends : D.ZERO);
    let net = gross - exemptions - standard - salarySpecial - savings;
    if (net < D.ZERO) net = D.ZERO;
    const { tax, marginal } = progressiveTax(net);
    const dividendTax = key === 'separate' ? D.mul(domesticDividends, n(T.dividendSeparateRate)) : D.ZERO;
    let credit = D.ZERO;
    if (key === 'combined') {
      credit = D.mul(domesticDividends, n(T.dividendCreditRate));
      if (credit > n(T.dividendCreditCap)) credit = n(T.dividendCreditCap);
    }
    return {
      key,
      label: key === 'combined' ? t('股利併入綜合所得，8.5% 抵減') : t('股利 28% 分開計稅'),
      netIncome: net,
      progressiveTax: tax,
      dividendTax,
      credit,
      payable: tax + dividendTax - credit,
      marginal,
    };
  });
  const best = options[0]!.payable <= options[1]!.payable ? 'combined' : 'separate';
  const chosen = options.find((o) => o.key === best)!;

  // ---- 最低稅負制. 一般所得稅額 excludes the dividend credit (it is not 投資抵減).
  const regularTax = chosen.progressiveTax + chosen.dividendTax;
  const basicIncome = chosen.netIncome + (overseasCounted ? overseasTotal : D.ZERO);
  const over = basicIncome - n(T.amtExemption);
  const basicTax = over > D.ZERO ? D.mul(over, n(T.amtRate)) : D.ZERO;
  const extra = basicTax > regularTax ? basicTax - regularTax : D.ZERO;

  return {
    input,
    asOf,
    salary,
    salaryTotal,
    salaryExcluded: [...exBy.values()],
    overseas,
    overseasTotal,
    overseasCounted,
    domesticDividends,
    domesticInterest,
    otherInterest,
    excluded: [...excludedBy.values()],
    options,
    best,
    amt: { basicIncome, basicTax, regularTax, extra },
    nhi,
    unconverted: [...unconvertedBy].map(([currency, v]) => ({ currency, ...v })),
    assumptions: [
      t('「預估應納稅額」是全年的稅，還沒扣掉薪資已預扣的稅款；實際要補或退，要拿扣繳憑單上的已扣繳稅額相減。'),
      t('額度採 {y} 年度（{filed} 年 5 月申報）標準；{year} 年度若有調整，以財政部年底公告為準。', { y: T.year, filed: T.year + 1, year: input.year }),
      input.married
        ? t('免稅額 {people} 人、夫妻標準扣除額；沒有列舉扣除、沒有其他特別扣除（幼兒學前、長照、房租等）。', { people: input.people })
        : t('免稅額 {people} 人、單身標準扣除額；沒有列舉扣除、沒有其他特別扣除（幼兒學前、長照、房租等）。', { people: input.people }),
      t('外幣按每筆入帳日的匯率換算。'),
      t('美股股利帳上記的是被美國預扣 30% 之後的實收，所以海外所得略為低估；境外已納稅額可以扣抵基本稅額，這裡沒有扣，所以基本稅額略為高估。'),
      t('海外證券交易的已實現損益（賣美股的價差）沒有計入海外所得。'),
      t('國內發行的 ETF（包括追蹤海外指數的）配息以國內股利計；其中屬於海外來源的部分，實際申報可能不同。'),
      t('人民幣存款視為存在中國境內的銀行，利息算海外所得；其他外幣存款視為存在台灣的銀行（含外商在台分行），利息算國內利息。'),
      input.projectRest ? t('{asOf} 之後到年底的配息，用「未來 12 個月配息」的預測補上（標「預估」）。薪資只算已入帳的。', { asOf }) : t('只算已入帳的金額。'),
    ],
  };
}
