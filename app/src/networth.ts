/**
 * Total net worth and asset allocation.
 *
 * Everything is read from the app's own ledger now. Two things AceMoney could
 * not do: one number for "what am I worth" that actually subtracts the
 * mortgages, and a breakdown by an asset class that exists as data rather than
 * as a naming convention.
 *
 * Every query takes an optional `asOf`, because the net-worth curve is the same
 * calculation repeated over history rather than a separate code path.
 */
import { ledgerMemo } from './memo.js';
import type { DB } from './db.js';
import { open } from './db.js';
import * as D from './decimal.js';
import { bondMarketValues } from './bonds.js';
import { policyMarks } from './insurance.js';
import { pensionMarks } from './pension.js';
import { allLoans, outstanding } from './loans.js';
import { balanceAt, mortgageBalanceSeries, mortgageSeriesCurrency } from './mortgage-history.js';
import { propertyValues } from './property.js';
import { baseCurrency } from './base-currency.js';
import { t } from './i18n/index.js';


const SHARE_SIGN: Record<string, number> = {
  buy: 1,
  sell: -1,
  dividend: 0,
  add_shares: 1,
  remove_shares: -1,
};

export interface Position {
  accountId: number | null;
  account: string;
  assetClass: string;
  currency: string;
  cash: D.Dec;
  holdings: D.Dec;
  native: D.Dec;
  base: D.Dec;
  priced: boolean;
  staleDate?: string;
}

export interface NetWorth {
  positions: Position[];
  /** Native-currency value that could not be converted, per currency. */
  unconverted: Array<{ currency: string; native: D.Dec; accounts: number }>;
  byClass: Array<{ code: string; name: string; kind: string; base: D.Dec; share: D.Dec }>;
  assets: D.Dec;
  liabilities: D.Dec;
  total: D.Dec;
  missingFx: string[];
}

export interface RateInfo {
  rate: D.Dec;
  date: string;
  source: string;
}

/**
 * Latest rate per currency into the base currency (`baseCurrency`), with the date and source it came from.
 *
 * Every converted figure in the app leans on these; showing the number without
 * saying which rate produced it makes it impossible to check.
 */
export function fxDetail(db: DB, asOf?: string): Map<string, RateInfo> {
  const BASE = baseCurrency(db);
  const out = new Map<string, RateInfo>([[BASE, { rate: D.parse('1'), date: '', source: t('基準幣別') }]]);
  // One indexed lookup per currency rather than one correlated MAX(date) per
  // rate row. The primary key leads with date, so `MAX(date) WHERE base = ?
  // AND date <= ?` walked every earlier date for each of the 37k rows, and
  // `(? IS NULL OR ...)` kept SQLite from planning around it at all: 19 s for a
  // 2020 snapshot, twice (fxTable too), against a few ms here. Walking the key
  // down from `asOf` stops at the first row of the pair, which for daily rates
  // is a day or two back.
  const bases = db.prepare('SELECT DISTINCT base FROM fx_rates WHERE quote = ?').pluck().all(BASE) as string[];
  const latest = asOf
    ? db.prepare(
        `SELECT rate, date, source FROM fx_rates
          WHERE base = ? AND quote = ? AND date <= ? ORDER BY date DESC LIMIT 1`,
      )
    : db.prepare(
        `SELECT rate, date, source FROM fx_rates
          WHERE base = ? AND quote = ? ORDER BY date DESC LIMIT 1`,
      );
  for (const base of bases) {
    const r = (asOf ? latest.get(base, BASE, asOf) : latest.get(base, BASE)) as
      | { rate: string; date: string; source: string }
      | undefined;
    if (r) out.set(base, { rate: D.parse(r.rate), date: r.date, source: r.source });
  }
  return out;
}

/** Latest rate per currency into the base currency, at or before `asOf`. */
export function fxTable(db: DB, asOf?: string): Map<string, D.Dec> {
  return new Map([...fxDetail(db, asOf)].map(([c, r]) => [c, r.rate]));
}

/** Cash balance per account id, in the account's own currency. */
export function cashBalances(db: DB, asOf?: string): Map<number, D.Dec> {
  const out = new Map<number, D.Dec>();
  const rows = db
    .prepare(
      `SELECT a.id,
              a.initial_balance
              + COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END)
                            FROM transactions t
                           WHERE t.account_id = a.id AND t.bill_id IS NULL
                             AND (? IS NULL OR t.date <= ?)), 0)
              + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                           WHERE t.to_account_id = a.id AND t.bill_id IS NULL
                             AND (? IS NULL OR t.date <= ?)), 0) AS minor
         FROM accounts a`,
    )
    .all(asOf ?? null, asOf ?? null, asOf ?? null, asOf ?? null) as Array<{ id: number; minor: number }>;
  for (const r of rows) out.set(r.id, D.fromMinor(r.minor));
  return out;
}

/** Share count per account, per security. */
export function shareCounts(db: DB, asOf?: string): Map<number, Map<number, D.Dec>> {
  const out = new Map<number, Map<number, D.Dec>>();
  const rows = db
    .prepare(
      `SELECT t.account_id AS aid, tr.security_id AS sid, tr.type, tr.quantity
         FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
        WHERE t.bill_id IS NULL AND (? IS NULL OR t.date <= ?)`,
    )
    .all(asOf ?? null, asOf ?? null) as Array<{ aid: number; sid: number; type: string; quantity: string | null }>;
  for (const r of rows) {
    const sign = SHARE_SIGN[r.type] ?? 0;
    if (!sign) continue;
    const per = out.get(r.aid) ?? new Map<number, D.Dec>();
    per.set(r.sid, (per.get(r.sid) ?? D.ZERO) + BigInt(sign) * D.parse(r.quantity));
    out.set(r.aid, per);
  }
  return out;
}

/** Most recent quote per security at or before `asOf`. */
export function latestPrices(db: DB, asOf?: string): Map<number, { price: D.Dec; date: string }> {
  const out = new Map<number, { price: D.Dec; date: string }>();
  // Two statements rather than one with `(? IS NULL OR q.date <= ?)`. SQLite
  // cannot know at plan time whether that parameter is null, so it gave up on
  // the (security_id, date) primary key and scanned every price row for every
  // security: about ten times slower with a date than without. The report page
  // takes two as-of snapshots, so that alone took seconds.
  const rows = (
    asOf
      ? db.prepare(
          `SELECT security_id, price, date FROM security_prices p
            WHERE date = (SELECT MAX(date) FROM security_prices q
                           WHERE q.security_id = p.security_id AND q.date <= ?)`,
        ).all(asOf)
      : db.prepare(
          `SELECT security_id, price, date FROM security_prices p
            WHERE date = (SELECT MAX(date) FROM security_prices q
                           WHERE q.security_id = p.security_id)`,
        ).all()
  ) as Array<{ security_id: number; price: string; date: string }>;
  for (const r of rows) out.set(r.security_id, { price: D.parse(r.price), date: r.date });
  return out;
}

export function computeNetWorth(asOf?: string): NetWorth {
  const db = open();
  try {
    return netWorthFrom(db, asOf);
  } finally {
    db.close();
  }
}

function netWorthUncached(db: DB, asOf?: string): NetWorth {
  // Default to today rather than "everything in the table". Credit-card payments
  // are often entered ahead of time, dated up to a week out, and without a
  // cut-off this page spent that money early -- less cash and less card debt
  // than the owner actually has. The total was unaffected (both sides of a transfer
  // cancel), which is precisely why it went unnoticed.
  asOf = asOf ?? new Date().toISOString().slice(0, 10);
  const on = asOf ?? new Date().toISOString().slice(0, 10);
  const fx = fxTable(db, asOf);
  const cash = cashBalances(db, asOf);
  const shares = shareCounts(db, asOf);
  const prices = latestPrices(db, asOf);

  const bondMarks = bondMarketValues(db, asOf);
  // A policy mark beats the ledger balance: the balance is maintained by an
  // editable adjustment row, the mark is what the statement said.
  // Same idea for the 勞退 accounts: 勞保局 is the only source, and the ledger
  // typically has neither the recent employer contributions nor any of the
  // returns the fund has earned.
  const polMarks = new Map([...policyMarks(db, asOf), ...pensionMarks(db, asOf)]);
  // Closed accounts are included when they still hold something -- a dormant
  // policy, an old loan to a friend, leftover holiday cash, the fund dust. Filtering them out kept the position list tidy
  // and made this page disagree with its own net-worth curve, which never
  // filtered them. Money that is recorded is money you have; a closed flag is
  // about whether the account is in use, not about whether it is empty.
  const accounts = (
    db.prepare('SELECT id, name, currency, asset_class, is_closed FROM accounts').all() as Array<{
      id: number;
      name: string;
      currency: string;
      asset_class: string;
      is_closed: number;
    }>
  ).filter(
    (a) =>
      !a.is_closed ||
      (polMarks.get(a.id) ?? bondMarks.get(a.id) ?? cash.get(a.id) ?? D.ZERO) !== D.ZERO ||
      (shares.get(a.id)?.size ?? 0) > 0,
  );

  const positions: Position[] = [];
  const missingFx = new Set<string>();

  for (const a of accounts) {
    // A marked bond is worth its mark, not what it cost.
    const c = polMarks.get(a.id) ?? bondMarks.get(a.id) ?? cash.get(a.id) ?? D.ZERO;
    let held = D.ZERO;
    let priced = true;
    let staleDate: string | undefined;
    for (const [sid, qty] of shares.get(a.id) ?? []) {
      if (qty === D.ZERO) continue;
      const px = prices.get(sid);
      if (!px) {
        priced = false;
        continue;
      }
      held += D.mul(qty, px.price);
      if (!staleDate || px.date < staleDate) staleDate = px.date;
    }
    const rate = fx.get(a.currency);
    if (!rate) missingFx.add(a.currency);
    const native = c + held;
    positions.push({
      accountId: a.id,
      account: a.name,
      assetClass: a.asset_class,
      currency: a.currency,
      cash: c,
      holdings: held,
      native,
      base: rate ? D.mul(native, rate) : D.ZERO,
      priced,
      staleDate,
    });
  }

  // Property: the asset AceMoney never carried at all. Without it the balance
  // sheet shows the mortgage but not the house it bought.
  for (const p of propertyValues(db, asOf)) {
    const rate = fx.get(p.property.currency);
    if (!rate) missingFx.add(p.property.currency);
    positions.push({
      accountId: null,
      account: p.property.name,
      assetClass: 'real_estate',
      currency: p.property.currency,
      cash: p.value,
      holdings: D.ZERO,
      native: p.value,
      base: rate ? D.mul(p.value, rate) : D.ZERO,
      priced: true,
      staleDate: p.interpolated ? undefined : undefined,
    });
  }

  // Mortgages: the debt AceMoney never carried a balance for.
  //
  // The bank's own figure beats the amortisation schedule -- balances typed into
  // payment comments are observations. The curve already preferred them; this
  // page did not, so the two disagreed. Only by a little, but they are two answers to one question, and the schedule is the derived
  // one. Per-loan detail lives on `/loans`, which has the schedule anyway.
  // The observed figures are in the loan accounts' currency, converted like any other.
  const mortgageCurrency = mortgageSeriesCurrency(db);
  const observed = mortgageCurrency ? balanceAt(mortgageBalanceSeries(db), on.slice(0, 7)) : null;
  if (mortgageCurrency && observed && observed.total > 0n) {
    const rate = fx.get(mortgageCurrency);
    if (!rate) missingFx.add(mortgageCurrency);
    positions.push({
      accountId: null,
      account: observed.observed ? t('房貸（銀行回報）') : t('房貸（由已還本金推算）'),
      assetClass: 'loan',
      currency: mortgageCurrency,
      cash: -observed.total,
      holdings: D.ZERO,
      native: -observed.total,
      base: rate ? D.mul(-observed.total, rate) : D.ZERO,
      priced: true,
    });
  } else {
    for (const loan of allLoans(db)) {
      const owed = outstanding(loan, on);
      if (owed === D.ZERO) continue;
      const rate = fx.get(loan.currency);
      if (!rate) missingFx.add(loan.currency);
      positions.push({
        accountId: null,
        account: loan.name,
        assetClass: 'loan',
        currency: loan.currency,
        cash: -owed,
        holdings: D.ZERO,
        native: -owed,
        base: rate ? D.mul(-owed, rate) : D.ZERO,
        priced: true,
      });
    }
  }

  const classes = db.prepare('SELECT code, name, kind FROM asset_classes ORDER BY sort').all() as Array<{
    code: string;
    name: string;
    kind: string;
  }>;
  const totals = new Map<string, D.Dec>();
  for (const p of positions) totals.set(p.assetClass, (totals.get(p.assetClass) ?? D.ZERO) + p.base);

  const assets = D.sum(positions.filter((p) => p.base > 0n).map((p) => p.base));
  const liabilities = D.sum(positions.filter((p) => p.base < 0n).map((p) => p.base));

  // A missing rate is a data gap, not a zero. Left unreported it silently
  // removes every foreign holding from the total -- an empty fx_rates table
  // once turned a positive net worth into -19M without a single error.
  const unconvertedBy = new Map<string, { native: D.Dec; accounts: number }>();
  for (const p of positions) {
    if (fx.has(p.currency) || p.native === D.ZERO) continue;
    const e = unconvertedBy.get(p.currency) ?? { native: D.ZERO, accounts: 0 };
    e.native += p.native;
    e.accounts++;
    unconvertedBy.set(p.currency, e);
  }
  const unconverted = [...unconvertedBy].map(([currency, v]) => ({ currency, ...v }));

  const byClass = classes
    .filter((c) => totals.has(c.code))
    .map((c) => {
      const base = totals.get(c.code) ?? D.ZERO;
      // Share of gross assets, not of net worth: with 25M of mortgage against
      // 53M of assets, percentages of net worth read as nonsense.
      return { code: c.code, name: c.name, kind: c.kind, base, share: assets !== 0n ? D.div(base, assets) : D.ZERO };
    })
    .sort((x, y) => (y.base > x.base ? 1 : y.base < x.base ? -1 : 0));

  return { positions, unconverted, byClass, assets, liabilities, total: assets + liabilities, missingFx: [...missingFx] };
}

/** Historical rate for one currency on one date, falling back to the spot. */
export function rateLookup(db: DB): (currency: string, date: string) => D.Dec | null {
  const BASE = baseCurrency(db);
  const series = new Map<string, Array<[string, D.Dec]>>();
  for (const r of db
    .prepare('SELECT base, date, rate FROM fx_rates WHERE quote = ? ORDER BY base, date')
    .all(BASE) as Array<{ base: string; date: string; rate: string }>) {
    const list = series.get(r.base) ?? [];
    list.push([r.date, D.parse(r.rate)]);
    series.set(r.base, list);
  }
  const spot = fxTable(db);
  const one = D.parse('1');
  return (currency, date) => {
    if (currency === BASE) return one;
    const list = series.get(currency);
    if (!list?.length) return spot.get(currency) ?? null;
    let lo = 0;
    let hi = list.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid]![0] <= date) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    // Before the series starts, the earliest known rate beats no rate at all.
    return found >= 0 ? list[found]![1] : list[0]![1];
  };
}

/** Net worth on a date (default today), cached until the ledger changes. */
export function netWorthFrom(db: DB, asOf?: string): NetWorth {
  const on = asOf ?? new Date().toISOString().slice(0, 10);
  return ledgerMemo(db, `networth:${on}`, () => netWorthUncached(db, on));
}
