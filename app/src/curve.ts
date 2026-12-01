/**
 * Net worth over time.
 *
 * Walks the ledger once in date order, carrying running cash per account and
 * running share counts per (account, security), and snapshots at each period
 * end. The naive alternative -- calling the point-in-time net worth query once
 * per month -- would rescan every transaction for every month.
 *
 * Each snapshot values holdings at that date's close and converts at that
 * date's FX. Using today's rate for a 2012 USD balance would fold seventeen
 * years of currency drift into what is supposed to be an asset-return curve.
 */
import { ledgerMemo } from './memo.js';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { allLoans, outstanding, type Loan } from './loans.js';
import { balanceAt, mortgageBalanceSeries, mortgageSeriesCurrency } from './mortgage-history.js';
import { adjustmentIds, policyValues } from './insurance.js';
import { pensionMarks } from './pension.js';
import { bondMarketValues } from './bonds.js';
import { propertyValues } from './property.js';
import { baseCurrency } from './base-currency.js';

const SHARE_SIGN: Record<string, number> = {
  buy: 1,
  sell: -1,
  dividend: 0,
  add_shares: 1,
  remove_shares: -1,
};

export interface CurvePoint {
  date: string;
  assets: D.Dec;
  liabilities: D.Dec;
  total: D.Dec;
  byClass: Map<string, D.Dec>;
  /** Positions held on this date with no quote at or before it. */
  unpriced: number;
  /** Non-zero positions left out because their currency had no rate on this date (rule 2). */
  unconverted: number;
  /** Positions valued by carrying their earliest known mark backwards. */
  estimated: number;
}

/** Sorted (date, value) pairs supporting "latest at or before". */
class Timeline {
  private readonly dates: string[] = [];
  private readonly values: D.Dec[] = [];

  push(date: string, value: D.Dec): void {
    this.dates.push(date);
    this.values.push(value);
  }

  at(date: string): D.Dec | undefined {
    let lo = 0;
    let hi = this.dates.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.dates[mid]! <= date) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found >= 0 ? this.values[found] : undefined;
  }

  /**
   * Value at `date`, falling back to the earliest mark ever recorded.
   *
   * An unlisted holding is priced by hand, and its first recorded mark can come
   * a year after the position was acquired. Treating those months as zero can
   * erase a position worth more than the rest of the equity book and put a fake
   * multi-point hole in the allocation history. Holding the earliest
   * known valuation flat is the standard treatment for an unquoted asset, and
   * the caller is told when it happened.
   */
  atOrEarliest(date: string): { value: D.Dec; estimated: boolean } | undefined {
    const exact = this.at(date);
    if (exact !== undefined) return { value: exact, estimated: false };
    const first = this.values[0];
    return first !== undefined ? { value: first, estimated: true } : undefined;
  }
}

function loadTimelines<K extends string | number>(
  rows: Array<{ key: K; date: string; value: string }>,
): Map<K, Timeline> {
  const out = new Map<K, Timeline>();
  for (const r of rows) {
    let tl = out.get(r.key);
    if (!tl) {
      tl = new Timeline();
      out.set(r.key, tl);
    }
    tl.push(r.date, D.parse(r.value));
  }
  return out;
}

function monthEnds(from: string, to: string): string[] {
  const out: string[] = [];
  const [fy, fm] = from.split('-').map(Number) as [number, number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number, number];
  for (let t = fy * 12 + (fm - 1); t <= ty * 12 + (tm - 1); t++) {
    const y = Math.floor(t / 12);
    const m = (t % 12) + 1;
    out.push(`${y}-${String(m).padStart(2, '0')}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`);
  }
  if (out.length && out[out.length - 1]! > to) out[out.length - 1] = to;
  return out;
}

function computeNetWorthCurve(db: DB, opts: { to?: string } = {}): CurvePoint[] {
  const to = opts.to ?? new Date().toISOString().slice(0, 10);

  const accounts = new Map<number, { currency: string; assetClass: string; initial: D.Dec }>();
  for (const a of db.prepare('SELECT id, currency, asset_class, initial_balance FROM accounts').all() as Array<{
    id: number;
    currency: string;
    asset_class: string;
    initial_balance: number;
  }>) {
    accounts.set(a.id, {
      currency: a.currency,
      assetClass: a.asset_class,
      initial: D.fromMinor(a.initial_balance),
    });
  }

  const BASE = baseCurrency(db);
  const fx = loadTimelines(
    db
      .prepare('SELECT base AS key, date, rate AS value FROM fx_rates WHERE quote = ? ORDER BY base, date')
      .all(BASE) as Array<{ key: string; date: string; value: string }>,
  );
  // fx_rates holds no base->base row, and without an identity entry every
  // account and loan in the base currency silently drops out of the curve.
  const identity = new Timeline();
  identity.push('1900-01-01', D.parse('1'));
  fx.set(BASE, identity);
  const prices = loadTimelines(
    db
      .prepare('SELECT security_id AS key, date, price AS value FROM security_prices ORDER BY security_id, date')
      .all() as Array<{ key: number; date: string; value: string }>,
  );
  const securities = new Map<number, { currency: string; assetClass: string }>(
    (db.prepare('SELECT id, currency, asset_class FROM securities').all() as Array<{
      id: number;
      currency: string;
      asset_class: string;
    }>).map((s) => [s.id, { currency: s.currency, assetClass: s.asset_class }]),
  );

  interface Event {
    date: string;
    apply: () => void;
  }
  const cash = new Map<number, D.Dec>();
  const shares = new Map<string, D.Dec>(); // `${accountId}:${securityId}`
  for (const [id, a] of accounts) cash.set(id, a.initial);

  const events: Event[] = [];
  for (const t of db
    .prepare(
      `SELECT id, date, type, amount, transfer_amount, account_id, to_account_id
         FROM transactions WHERE bill_id IS NULL
           AND id NOT IN (${adjustmentIds().join(',') || '-1'})
         ORDER BY date, id`,
    )
    .all() as Array<{
    id: number;
    date: string;
    type: string;
    amount: number;
    transfer_amount: number | null;
    account_id: number;
    to_account_id: number | null;
  }>) {
    events.push({
      date: t.date,
      apply: () => {
        const amt = D.fromMinor(t.amount);
        if (t.type === 'transfer') {
          cash.set(t.account_id, (cash.get(t.account_id) ?? D.ZERO) - amt);
          if (t.to_account_id !== null) {
            cash.set(
              t.to_account_id,
              (cash.get(t.to_account_id) ?? D.ZERO) + D.fromMinor(t.transfer_amount ?? 0),
            );
          }
        } else {
          cash.set(t.account_id, (cash.get(t.account_id) ?? D.ZERO) + amt);
        }
      },
    });
  }
  for (const tr of db
    .prepare(
      `SELECT t.date, t.account_id, tr.security_id, tr.type, tr.quantity
         FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
        WHERE t.bill_id IS NULL ORDER BY t.date, t.id`,
    )
    .all() as Array<{
    date: string;
    account_id: number;
    security_id: number;
    type: string;
    quantity: string | null;
  }>) {
    const sign = SHARE_SIGN[tr.type] ?? 0;
    if (!sign) continue;
    const key = `${tr.account_id}:${tr.security_id}`;
    events.push({
      date: tr.date,
      apply: () => shares.set(key, (shares.get(key) ?? D.ZERO) + BigInt(sign) * D.parse(tr.quantity)),
    });
  }
  events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const first = events[0]?.date ?? to;
  const loans: Loan[] = allLoans(db);
  // Observed balances beat a reconstructed schedule, and they reach back to
  // 2016 -- the years the loan table knows nothing about but the house is
  // already on the books.
  const mortgageCurrency = mortgageSeriesCurrency(db);
  const mortgageSeries = mortgageCurrency ? mortgageBalanceSeries(db) : [];
  const points: CurvePoint[] = [];
  let cursor = 0;

  for (const end of monthEnds(first.slice(0, 7) + '-01', to)) {
    while (cursor < events.length && events[cursor]!.date <= end) events[cursor++]!.apply();

    const byClass = new Map<string, D.Dec>();
    let unpriced = 0;
    let unconverted = 0;
    let estimated = 0;
    const add = (cls: string, v: D.Dec) => byClass.set(cls, (byClass.get(cls) ?? D.ZERO) + v);

    // Policies with dated marks are valued from the marks, not from the cash
    // walk. Their transfers-in are the cost basis and stay in the walk; the
    // mark replaces the result. Excluding the adjustment row above is what
    // makes this consistent -- otherwise the walk and the mark would disagree
    // by exactly that adjustment.
    const policyAt = new Map(policyValues(db, end).map((p) => [p.accountId, p]));
    // 勞退: before the statement date the ledger walk stands, after it the
    // statement plus later contributions replaces it -- so the curve steps up
    // once, on the month 勞保局's figures start applying, rather than
    // back-dating the fund's returns across the decades they were earned over.
    const pensionAt = pensionMarks(db, end);
    // Bonds are held in the ledger at purchase cost. The mark applies from its
    // own quote date onward -- before that the cost stands, because a 2026 broker
    // quote says nothing about 2024. The curve had the first half of that rule
    // and not the second: it carried every bond at cost forever, so its endpoint
    // sat far above the 淨資產 tile on the same page.
    const bondAt = bondMarketValues(db, end);
    for (const [id, meta] of accounts) {
      const rate = fx.get(meta.currency)?.at(end);
      if (!rate) {
        const held = policyAt.has(id) || pensionAt.has(id) || bondAt.has(id) || (cash.get(id) ?? D.ZERO) !== D.ZERO;
        if (held) unconverted++;
        continue;
      }
      const pol = policyAt.get(id);
      if (pol) {
        add(meta.assetClass, D.mul(pol.value, rate));
        continue;
      }
      const pen = pensionAt.get(id);
      if (pen !== undefined) {
        add(meta.assetClass, D.mul(pen, rate));
        continue;
      }
      const bond = bondAt.get(id);
      if (bond !== undefined) {
        add(meta.assetClass, D.mul(bond, rate));
        continue;
      }
      const c = cash.get(id) ?? D.ZERO;
      if (c !== D.ZERO) add(meta.assetClass, D.mul(c, rate));
    }
    for (const [key, qty] of shares) {
      if (qty === D.ZERO) continue;
      const [aid, sid] = key.split(':').map(Number) as [number, number];
      const meta = accounts.get(aid);
      const px = prices.get(sid)?.atOrEarliest(end);
      if (!px) {
        unpriced++;
        continue;
      }
      if (px.estimated) estimated++;
      const cur = securities.get(sid)?.currency ?? meta?.currency ?? BASE;
      const rate = fx.get(cur)?.at(end);
      if (!meta) continue;
      if (!rate) {
        unconverted++;
        continue;
      }
      // Under the security's class, as allocation.ts files it: fund units in a
      // brokerage account are a fund. Filed under the account, the month's
      // legend said equity and the class page it links to said fund.
      add(securities.get(sid)?.assetClass ?? meta.assetClass, D.mul(D.mul(qty, px.value), rate));
    }
    for (const p of propertyValues(db, end)) {
      const rate = fx.get(p.property.currency)?.at(end);
      if (rate) add('real_estate', D.mul(p.value, rate));
      else unconverted++;
    }
    const observedMortgage = balanceAt(mortgageSeries, end.slice(0, 7));
    if (mortgageCurrency && observedMortgage && observedMortgage.total > 0n) {
      // In the loan accounts' currency, like every other figure here.
      const rate = fx.get(mortgageCurrency)?.at(end);
      if (rate) add('loan', D.mul(-observedMortgage.total, rate));
      else unconverted++;
    } else {
      for (const loan of loans) {
        const owed = outstanding(loan, end);
        if (owed === D.ZERO) continue;
        const rate = fx.get(loan.currency)?.at(end);
        if (rate) add('loan', D.mul(-owed, rate));
        else unconverted++;
      }
    }

    const assets = D.sum([...byClass.values()].filter((v) => v > 0n));
    const liabilities = D.sum([...byClass.values()].filter((v) => v < 0n));
    points.push({ date: end, assets, liabilities, total: assets + liabilities, byClass, unpriced, unconverted, estimated });
  }

  return points;
}

/** Month-end net worth from the first entry to `to` (cached until the ledger changes). */
export function netWorthCurve(db: DB, opts: { to?: string } = {}): CurvePoint[] {
  const to = opts.to ?? new Date().toISOString().slice(0, 10);
  return ledgerMemo(db, `curve:${to}`, () => computeNetWorthCurve(db, { to }));
}
