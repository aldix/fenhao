/**
 * Allocation and concentration.
 *
 * The unit of concentration risk is the *issuer*, not the account. AceMoney
 * only ever showed accounts, which hides two things: a security held in more
 * than one account looks like two small positions, and a corporate bond looks
 * like cash rather than credit exposure to one company.
 *
 * So exposures here are built from securities aggregated across accounts, plus
 * every non-security account that carries value in its own right -- the bonds,
 * structured products, insurance policies and 跟會 that a ledger records as parked
 * cash. A bond account named `債卷_Acme` is exposure to Acme Corp whatever the
 * ledger calls it.
 */
import { ledgerMemo } from './memo.js';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { cashBalances, fxDetail, fxTable, latestPrices, shareCounts } from './networth.js';
import { bondMarketValues } from './bonds.js';
import { policyValues } from './insurance.js';
import { pensionMarks } from './pension.js';
import { allLoans, outstanding } from './loans.js';
import { propertyValues } from './property.js';
import { t } from './i18n/index.js';

export interface Exposure {
  key: string;
  label: string;
  detail?: string;
  base: D.Dec;
  share: D.Dec;
  /** Register to open for this exposure, when it maps to a single account. */
  accountId?: number | null;
}

/**
 * Currency is the one dimension where netting matters: a TWD mortgage funding
 * USD assets is a real position, and showing only the asset side hides it.
 */
export interface CurrencyExposure {
  currency: string;
  /** Amounts in the currency's own units -- what is actually held. */
  nativeAssets: D.Dec;
  nativeLiabilities: D.Dec;
  nativeNet: D.Dec;
  /** The same amounts converted to the base currency. */
  assets: D.Dec;
  liabilities: D.Dec;
  net: D.Dec;
  rate: D.Dec;
  rateDate: string;
  rateSource: string;
  shareOfAssets: D.Dec;
  shareOfNetWorth: D.Dec;
}

export interface Concentration {
  /** Herfindahl index over gross asset exposures, 0..1. */
  hhi: D.Dec;
  /** 1/HHI -- how many equally sized positions this portfolio behaves like. */
  effectiveN: D.Dec;
  top1: D.Dec;
  top5: D.Dec;
  top10: D.Dec;
}

/**
 * One line inside an asset class.
 *
 * The class totals come from four different places -- security market value,
 * account cash, property valuations, loan balances -- so a "what is in this
 * class" page cannot just re-query accounts by `asset_class`: it would miss
 * property, miss loans, and value securities differently. Emitting the members
 * from the same pass that builds the totals is the only way the drill-down
 * adds up to the headline.
 */
export interface ClassMember {
  classKey: string;
  kind: 'security' | 'cash' | 'property' | 'loan';
  label: string;
  detail: string;
  /** Amount in its own currency. */
  native: D.Dec;
  currency: string;
  /** Converted to base. Sums to the class total. */
  base: D.Dec;
  accountId: number | null;
  securityId: number | null;
  /** Share of the class, not of total assets. */
  share: D.Dec;
  /** Priced by carrying this, its earliest quote, back (`earliestPrice`). */
  estimatedFrom?: string;
}

export interface Allocation {
  asOf: string;
  assets: D.Dec;
  byClass: Exposure[];
  byCurrency: CurrencyExposure[];
  netWorth: D.Dec;
  /**
   * Traded securities only, with its own denominator. "Market" is meaningless
   * for an insurance policy or a 跟會, and folding them in would make the
   * percentages answer a question nobody asked.
   */
  byMarket: Exposure[];
  marketTotal: D.Dec;
  /** Currencies held but with no rate: left out of every figure above (rule 2), named so the page can say so. */
  unconverted: string[];
  /** Holdings with no price on `asOf`: left out of every figure above (rule 2), named so the page can say so. */
  unpriced: Array<{ securityId: number; security: string; accountId: number; account: string; quantity: D.Dec; currency: string }>;
  exposures: Exposure[];
  concentration: Concentration;
  /** Every line behind `byClass`, so a class can be opened up. */
  members: ClassMember[];
  /** Holdings valued at their earliest quote, after it (`earliestPrice` only). */
  estimated: number;
}

export interface AllocationOptions {
  /**
   * A holding with no quote at or before `asOf` takes its earliest quote, as
   * the net worth curve values it (curve.ts atOrEarliest), and its member says
   * so. For /class opened from a month of that curve, which must add up to the
   * month it came from. Off elsewhere: an as-of report does not borrow a
   * future price without being asked.
   */
  earliestPrice?: boolean;
}

const MARKET_LABEL: Record<string, string> = {
  get tw() {
    return t('台股');
  },
  get us() {
    return t('美股');
  },
  get hk() {
    return t('港股');
  },
  get fund() {
    return t('境外基金');
  },
  get other() {
    return t('其他/未上市');
  },
};

/** Where a security actually trades, inferred from how we price it. */
export function marketOf(source: string, symbol: string | null): string {
  if (source === 'twse' || source === 'tpex') return 'tw';
  if (source === 'ft') return 'fund';
  if (source === 'yahoo') {
    if (/\.HK$/i.test(symbol ?? '')) return 'hk';
    if (/\.(TW|TWO)$/i.test(symbol ?? '')) return 'tw';
    return 'us';
  }
  return 'other';
}

function rank(items: Array<Omit<Exposure, 'share'>>, denom: D.Dec): Exposure[] {
  return items
    .filter((i) => i.base !== D.ZERO)
    .map((i) => ({ ...i, share: denom !== 0n ? D.div(i.base, denom) : D.ZERO }))
    .sort((a, b) => (b.base > a.base ? 1 : b.base < a.base ? -1 : 0));
}

function computeAllocationUncached(db: DB, asOf?: string, opts: AllocationOptions = {}): Allocation {
  const on = asOf ?? new Date().toISOString().slice(0, 10);
  const fx = fxTable(db, asOf);
  const rates = fxDetail(db, asOf);
  const cash = cashBalances(db, asOf);
  const shares = shareCounts(db, asOf);
  const prices: Map<number, { price: D.Dec; date: string; estimated?: boolean }> = latestPrices(db, asOf);
  if (opts.earliestPrice) {
    const earliest = db.prepare('SELECT price, date FROM security_prices WHERE security_id = ? ORDER BY date LIMIT 1');
    for (const per of shares.values())
      for (const [sid, qty] of per) {
        if (qty === D.ZERO || prices.has(sid)) continue;
        const r = earliest.get(sid) as { price: string; date: string } | undefined;
        if (r) prices.set(sid, { price: D.parse(r.price), date: r.date, estimated: true });
      }
  }

  // Every account, closed or not. A closed flag says the account is no longer in
  // use, not that it is empty -- a dormant policy, an old loan to a friend, the
  // leftover foreign cash from a trip, the fund dust: a dozen closed accounts can
  // still hold value, counted in net worth and missing here. networth.ts made
  // exactly this fix and says so; this copy kept `WHERE is_closed = 0`, so the
  // overview's allocation legend summed to less than the 總資產 printed under it -- invisible while the legend
  // showed only percentages, obvious the moment it showed amounts.
  //
  // No second copy of the "has value" test: both loops below already skip an
  // account whose cash and share count are zero, so a closed empty account still
  // contributes nothing.
  const accounts = new Map<number, { name: string; currency: string; assetClass: string }>();
  for (const a of db
    .prepare('SELECT id, name, currency, asset_class FROM accounts')
    .all() as Array<{ id: number; name: string; currency: string; asset_class: string }>) {
    accounts.set(a.id, { name: a.name, currency: a.currency, assetClass: a.asset_class });
  }

  const securities = new Map<
    number,
    { name: string; currency: string; assetClass: string; source: string; symbol: string | null }
  >();
  for (const s of db
    .prepare('SELECT id, name, currency, asset_class, quote_source, quote_symbol FROM securities')
    .all() as Array<{
    id: number;
    name: string;
    currency: string;
    asset_class: string;
    quote_source: string;
    quote_symbol: string | null;
  }>) {
    securities.set(s.id, {
      name: s.name,
      currency: s.currency,
      assetClass: s.asset_class,
      source: s.quote_source,
      symbol: s.quote_symbol,
    });
  }

  // A missing rate contributes nothing to the converted figures and is recorded
  // in `unconverted`, so the page can say the shares are of an incomplete total.
  const unconverted = new Set<string>();
  const conv = (v: D.Dec, currency: string): D.Dec => {
    const rate = fx.get(currency);
    if (rate) return D.mul(v, rate);
    if (v !== D.ZERO) unconverted.add(currency);
    return D.ZERO;
  };

  const byClass = new Map<string, D.Dec>();
  const curAssets = new Map<string, D.Dec>();
  const curLiabs = new Map<string, D.Dec>();
  // Native totals alongside the converted ones: "USD 100,000" is the fact,
  // "3,200,000 TWD" is a derived view of it at one particular rate.
  const natAssets = new Map<string, D.Dec>();
  const natLiabs = new Map<string, D.Dec>();
  const bumpNative = (v: D.Dec, cur: string) =>
    (v >= 0n ? natAssets : natLiabs).set(cur, ((v >= 0n ? natAssets : natLiabs).get(cur) ?? D.ZERO) + v);
  const byMarket = new Map<string, D.Dec>();
  const members: Array<Omit<ClassMember, 'share'>> = [];
  const exposures = new Map<string, Omit<Exposure, 'share'>>();
  const bump = (m: Map<string, D.Dec>, k: string, v: D.Dec) => m.set(k, (m.get(k) ?? D.ZERO) + v);

  // Securities, aggregated across every account that holds them.
  const heldValue = new Map<number, D.Dec>();
  const heldNative = new Map<number, D.Dec>();
  const heldQty = new Map<number, D.Dec>();
  // A security can sit in more than one account; link to whichever holds most.
  const primaryAccount = new Map<number, { accountId: number; value: D.Dec }>();
  const unpriced: Allocation['unpriced'] = [];
  for (const [aid, per] of shares) {
    const acc = accounts.get(aid);
    if (!acc) continue;
    for (const [sid, qty] of per) {
      if (qty === D.ZERO) continue;
      const sec = securities.get(sid);
      const px = prices.get(sid);
      if (sec && !px) unpriced.push({ securityId: sid, security: sec.name, accountId: aid, account: acc.name, quantity: qty, currency: sec.currency });
      if (!sec || !px) continue;
      const native = D.mul(qty, px.price);
      bumpNative(native, sec.currency);
      const value = conv(native, sec.currency);
      heldValue.set(sid, (heldValue.get(sid) ?? D.ZERO) + value);
      heldNative.set(sid, (heldNative.get(sid) ?? D.ZERO) + native);
      heldQty.set(sid, (heldQty.get(sid) ?? D.ZERO) + qty);
      const cur = primaryAccount.get(sid);
      if (!cur || value > cur.value) primaryAccount.set(sid, { accountId: aid, value });
    }
  }
  for (const [sid, value] of heldValue) {
    const sec = securities.get(sid)!;
    const market = marketOf(sec.source, sec.symbol);
    bump(byClass, sec.assetClass, value);
    bump(value >= 0n ? curAssets : curLiabs, sec.currency, value);
    bump(byMarket, market, value);
    exposures.set(`sec:${sid}`, {
      key: `sec:${sid}`,
      label: sec.name,
      detail: `${MARKET_LABEL[market]} · ${sec.currency}${sec.symbol ? ` · ${sec.symbol}` : ''}`,
      base: value,
      accountId: primaryAccount.get(sid)?.accountId ?? null,
    });
    members.push({
      classKey: sec.assetClass,
      kind: 'security',
      label: sec.name,
      detail:
        `${MARKET_LABEL[market]}${sec.symbol ? ` · ${sec.symbol}` : ''}` +
        t(' · {qty} 股 × {price}', { qty: D.format(heldQty.get(sid) ?? D.ZERO, 0), price: D.format(prices.get(sid)!.price, 2) }),
      native: heldNative.get(sid) ?? D.ZERO,
      currency: sec.currency,
      base: value,
      accountId: primaryAccount.get(sid)?.accountId ?? null,
      securityId: sid,
      ...(prices.get(sid)!.estimated ? { estimatedFrom: prices.get(sid)!.date } : {}),
    });
  }

  // Account cash. For accounts whose whole value is parked cash -- bonds,
  // structured products, insurance, 跟會 -- that cash *is* the exposure.
  const bondMarks = bondMarketValues(db, asOf);
  // A policy mark beats the ledger balance: the balance is maintained by an
  // editable adjustment row, the mark is what the statement said.
  const policies = new Map(policyValues(db, asOf).map((p) => [p.accountId, p]));
  const polMarks = new Map<number, D.Dec>([
    ...[...policies].map(([id, p]) => [id, p.value] as [number, D.Dec]),
    ...pensionMarks(db, asOf),
  ]);
  for (const [aid, acc] of accounts) {
    const c = polMarks.get(aid) ?? bondMarks.get(aid) ?? cash.get(aid) ?? D.ZERO;
    if (c === D.ZERO) continue;
    const value = conv(c, acc.currency);
    bumpNative(c, acc.currency);
    bump(byClass, acc.assetClass, value);
    bump(value >= 0n ? curAssets : curLiabs, acc.currency, value);
    members.push({
      classKey: acc.assetClass,
      kind: 'cash',
      label: acc.name,
      // Only say something when it adds information: "帳戶餘額" next to a
      // kind column that already reads 帳戶餘額 is noise.
      detail: policies.has(aid)
        ? `${policies.get(aid)!.interpolated ? t('估值內插') : t('對帳單實測')} · ${policies.get(aid)!.basis}`
        : bondMarks.has(aid)
          ? t('按市價評價，非帳面成本')
          : '',
      native: c,
      currency: acc.currency,
      base: value,
      accountId: aid,
      securityId: null,
    });
    if (acc.assetClass !== 'cash' && acc.assetClass !== 'credit' && value > 0n) {
      exposures.set(`acc:${aid}`, {
        key: `acc:${aid}`,
        label: acc.name,
        detail: `${acc.currency}`,
        base: value,
        accountId: aid,
      });
    }
  }

  for (const p of propertyValues(db, asOf)) {
    const value = conv(p.value, p.property.currency);
    bumpNative(p.value, p.property.currency);
    bump(byClass, 'real_estate', value);
    bump(curAssets, p.property.currency, value);
    members.push({
      classKey: 'real_estate',
      kind: 'property',
      label: p.property.name,
      detail: p.interpolated ? `${t('估值內插')} · ${p.basis}` : p.basis,
      native: p.value,
      currency: p.property.currency,
      base: value,
      accountId: null,
      securityId: null,
    });
    exposures.set(`prop:${p.property.id}`, {
      key: `prop:${p.property.id}`,
      label: p.property.name,
      detail: `${t('不動產')} · ${p.property.currency}${p.interpolated ? ` · ${t('內插估值')}` : ''}`,
      base: value,
    });
  }

  for (const loan of allLoans(db)) {
    const owed = outstanding(loan, on);
    if (owed === D.ZERO) continue;
    bump(byClass, 'loan', conv(-owed, loan.currency));
    bump(curLiabs, loan.currency, conv(-owed, loan.currency));
    bumpNative(-owed, loan.currency);
    members.push({
      classKey: 'loan',
      kind: 'loan',
      label: loan.name,
      detail: t('未償餘額 · 利率 {rate}%', { rate: (Number(loan.annual_rate) * 100).toFixed(2) }) + (loan.lender ? ` · ${loan.lender}` : ''),
      native: -owed,
      currency: loan.currency,
      base: conv(-owed, loan.currency),
      accountId: null,
      securityId: null,
    });
  }

  const assets = D.sum([...curAssets.values()]);
  const netWorth = assets + D.sum([...curLiabs.values()]);
  const marketTotal = D.sum([...byMarket.values()]);

  const classNames = new Map(
    (db.prepare('SELECT code, name FROM asset_classes').all() as Array<{ code: string; name: string }>).map((c) => [
      c.code,
      c.name,
    ]),
  );

  const exposureList = rank([...exposures.values()], assets);
  const shareOf = (n: number) => D.sum(exposureList.slice(0, n).map((e) => e.share));
  const hhi = D.sum(exposureList.map((e) => D.mul(e.share, e.share)));

  return {
    asOf: on,
    assets,
    byClass: rank(
      [...byClass].map(([k, v]) => ({ key: k, label: classNames.get(k) ?? k, base: v })),
      assets,
    ),
    byCurrency: [...new Set([...curAssets.keys(), ...curLiabs.keys()])]
      .map((currency) => {
        const a = curAssets.get(currency) ?? D.ZERO;
        const l = curLiabs.get(currency) ?? D.ZERO;
        const na = natAssets.get(currency) ?? D.ZERO;
        const nl = natLiabs.get(currency) ?? D.ZERO;
        const info = rates.get(currency);
        return {
          currency,
          nativeAssets: na,
          nativeLiabilities: nl,
          nativeNet: na + nl,
          rate: info?.rate ?? D.ZERO,
          rateDate: info?.date ?? '',
          rateSource: info?.source ?? '',
          assets: a,
          liabilities: l,
          net: a + l,
          shareOfAssets: assets !== 0n ? D.div(a, assets) : D.ZERO,
          shareOfNetWorth: netWorth !== 0n ? D.div(a + l, netWorth) : D.ZERO,
        };
      })
      .sort((x, y) => (y.assets > x.assets ? 1 : y.assets < x.assets ? -1 : 0)),
    netWorth,
    byMarket: rank(
      [...byMarket].map(([k, v]) => ({ key: k, label: MARKET_LABEL[k] ?? k, base: v })),
      marketTotal,
    ),
    marketTotal,
    unconverted: [...unconverted],
    unpriced,
    estimated: members.filter((m) => m.estimatedFrom && m.base !== D.ZERO).length,
    exposures: exposureList,
    members: members
      .filter((m) => m.base !== D.ZERO)
      .map((m) => {
        const total = byClass.get(m.classKey) ?? D.ZERO;
        // Share of the class it sits in, so a drill-down reads 100% overall.
        return { ...m, share: total === D.ZERO ? D.ZERO : D.div(m.base, total) };
      })
      .sort((a, b) => {
        const av = a.base < 0n ? -a.base : a.base;
        const bv = b.base < 0n ? -b.base : b.base;
        return bv > av ? 1 : bv < av ? -1 : 0;
      }),
    concentration: {
      hhi,
      effectiveN: hhi !== 0n ? D.div(D.parse('1'), hhi) : D.ZERO,
      top1: shareOf(1),
      top5: shareOf(5),
      top10: shareOf(10),
    },
  };
}

/** Rises of the base currency the 幣別曝險 card prices: 5%, 10%, 20%. */
export const FX_SHOCKS = ['0.05', '0.10', '0.20'] as const;

export interface FxSensitivity {
  /** Net worth held in currencies other than the base, converted (liabilities netted). */
  foreignNet: D.Dec;
  /** foreignNet as a share of net worth; null when net worth is zero. */
  shareOfNetWorth: D.Dec | null;
  /** How much net worth falls if the base currency rises by `rise` against every other one. */
  drops: Array<{ rise: string; loss: D.Dec }>;
}

/**
 * What a stronger base currency costs: the foreign net position times the
 * rise, the figure the 資產配置 page states under its currency table. A
 * currency without a rate is not in `byCurrency` amounts (it is in
 * `unconverted`), so it is left out here too.
 */
export function fxSensitivity(a: Allocation, base: string): FxSensitivity {
  const own = a.byCurrency.find((c) => c.currency === base);
  const foreignNet = a.netWorth - (own?.net ?? D.ZERO);
  return {
    foreignNet,
    shareOfNetWorth: a.netWorth === D.ZERO ? null : D.div(foreignNet, a.netWorth),
    drops: FX_SHOCKS.map((rise) => ({ rise, loss: D.mul(foreignNet, D.parse(rise)) })),
  };
}

/** Allocation by class and holding (cached until the ledger changes). */
export function computeAllocation(db: DB, asOf?: string, opts: AllocationOptions = {}): Allocation {
  const on = asOf ?? new Date().toISOString().slice(0, 10);
  return ledgerMemo(db, `allocation:${asOf ?? ''}:${on}:${opts.earliestPrice ? 'earliest' : ''}`, () =>
    computeAllocationUncached(db, asOf, opts),
  );
}
