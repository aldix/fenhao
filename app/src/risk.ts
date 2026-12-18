/**
 * How exposed the live structured notes are, together.
 *
 * Each note's own page answers 「這一檔會不會出場」. What no page answered is the
 * book as a whole: several worst-of FCNs often reference the same few names, and
 * those names may also be held directly -- one bad week in one sector touches all
 * of it at once. This module puts the notes side by side, stresses them together,
 * and adds the direct holdings of each underlying.
 *
 * Loss on conversion (physical delivery) is the standard FCN payoff: the note
 * delivers notional ÷ (conversion level × initial) shares of the worst name, worth
 *
 *   notional × (final ÷ initial) ÷ conversion level
 *
 * so the loss is notional × (1 − ratio ÷ conversion level). That is the value on
 * the delivery day -- the shares can recover afterwards, or not.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { cashBalances, fxTable, latestPrices, shareCounts } from './networth.js';
import { allStructured, periodCoupon, underlyings, type StructuredProduct, type Underlying } from './structured.js';

export interface NoteRisk {
  product: StructuredProduct;
  /** Principal still in the note, in its currency (the account balance). */
  principal: D.Dec;
  rate: D.Dec | null;
  /** Principal in the base currency; null without a rate (rule 2). */
  principalBase: D.Dec | null;
  underlyings: Underlying[];
  /** Per underlying, in the same order: how far it can fall before the conversion price (null when unpriced). */
  buffers: Array<D.Dec | null>;
  worst: Underlying | null;
  /** Fall from here before the worst name reaches the conversion price (positive = room left). */
  bufferToConversion: D.Dec | null;
  /** How far the worst name sits below its conversion price, as a share of that price (positive = below); null when not below or unknown. */
  belowConversion: D.Dec | null;
  nextCoupon: { date: string; amount: D.Dec } | null;
  /**
   * no_underlyings: the terms list no underlying (imported terms can); unpriced: an underlying has
   * no price; no_conversion_level: every leg priced but the terms lack the conversion level.
   */
  status: 'safe' | 'watch' | 'danger' | 'breached' | 'unpriced' | 'no_conversion_level' | 'no_underlyings';
  /** Symbols of underlyings with no price (initial or latest). */
  unpricedLegs: string[];
}

export interface StressRow {
  shock: number;
  /** Notes whose worst name would sit below the conversion price. */
  breached: string[];
  /** Delivery-day loss in TWD summed over the breached notes. */
  lossBase: D.Dec;
}

export interface Exposure {
  symbol: string;
  name: string;
  /** Market value held directly, TWD. */
  directBase: D.Dec;
  /** Principal of notes referencing this name, TWD. Worst-of: each note counts in full for every name. */
  linkedBase: D.Dec;
  /** directBase + linkedBase. */
  totalBase: D.Dec;
  notes: string[];
  /** Notes referencing this name whose currency has no rate: not in linkedBase. */
  linkedUnconverted: string[];
  /** Shares of this name are held but have no price or rate: not in directBase, which is then a floor, not "none". */
  directUnknown: boolean;
}

export interface StructuredRisk {
  notes: NoteRisk[];
  /** `nextCoupon` is the date only: the amount depends on days not yet observed. */
  rangeAccruals: Array<{ product: StructuredProduct; principal: D.Dec; rate: D.Dec | null; principalBase: D.Dec | null; nextCoupon: string | null }>;
  stress: StressRow[];
  /** Notes left out of every stress row, with why: a missing price makes the worst name unknown, a missing rate the loss unconvertible. */
  stressExcluded: Array<{ accountId: number; code: string; reason: 'no_underlyings' | 'unpriced' | 'no_rate' | 'no_conversion_level' }>;
  exposure: Exposure[];
  totalPrincipalBase: D.Dec;
  /** Currencies with no rate: those notes and holdings are left out of every TWD figure (rule 2). */
  unconverted: string[];
}

const ONE = D.parse('1');

function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const t = y * 12 + (m - 1) + n;
  const yy = Math.floor(t / 12);
  const mm = (t % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** Next scheduled coupon on or after today, from the first coupon date stepped by the frequency. */
export function nextCouponDate(p: StructuredProduct, today: string): string | null {
  if (!p.first_coupon_date || !p.coupon_frequency) return null;
  const step = Math.round(12 / p.coupon_frequency);
  for (let i = 0; i < 600; i++) {
    const d = addMonths(p.first_coupon_date, i * step);
    if (p.maturity_date && d > p.maturity_date) return null;
    if (d >= today) return d;
  }
  return null;
}

/** How far an underlying at `ratio` of its initial price can fall before reaching `conversionLevel` (positive = room left). */
export function bufferToConversion(ratio: D.Dec | null, conversionLevel: D.Dec | null): D.Dec | null {
  return ratio && conversionLevel ? ONE - D.div(conversionLevel, ratio) : null;
}

/** The worst name's discount to its conversion price: 1 - ratio / conversion level when below it, else null. */
export function belowConversion(ratio: D.Dec | null, conversionLevel: D.Dec | null): D.Dec | null {
  if (!ratio || !conversionLevel || ratio >= conversionLevel) return null;
  return ONE - D.div(ratio, conversionLevel);
}

/** Delivery-day loss of one note if its worst name ends at `ratio` of its initial price. */
export function conversionLoss(principal: D.Dec, ratio: D.Dec, conversionLevel: D.Dec): D.Dec {
  if (ratio >= conversionLevel) return D.ZERO;
  return D.mul(principal, ONE - D.div(ratio, conversionLevel));
}

export function structuredRisk(db: DB, shocks = [0, -0.1, -0.2, -0.3, -0.4]): StructuredRisk {
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const cash = cashBalances(db, today);
  const fx = fxTable(db);
  const notes: NoteRisk[] = [];
  const rangeAccruals: StructuredRisk['rangeAccruals'] = [];
  let totalPrincipalBase = D.ZERO;
  const unconverted = new Set<string>();

  for (const p of allStructured(db)) {
    const principal = cash.get(p.account_id) ?? D.ZERO;
    // An exited note keeps its row and its history; with nothing left in the
    // account it carries no risk. A note that was called early looks like this.
    if (principal <= D.ZERO) continue;
    const rate = fx.get(p.currency) ?? null;
    if (rate) totalPrincipalBase += D.mul(principal, rate);
    else unconverted.add(p.currency);
    if (p.kind !== 'fcn') {
      rangeAccruals.push({ product: p, principal, rate, principalBase: rate ? D.mul(principal, rate) : null, nextCoupon: nextCouponDate(p, today) });
      continue;
    }
    const us = underlyings(db, p, p.observation_start ?? p.issue_date ?? '2100-01-01');
    const priced = us.filter((u) => u.ratio !== null);
    const worst = priced.length ? priced.reduce((a, b) => (b.ratio! < a.ratio! ? b : a)) : null;
    const conv = p.conversion_level ? D.parse(p.conversion_level) : null;
    const buffer = bufferToConversion(worst?.ratio ?? null, conv);
    const unpricedLegs = us.filter((u) => u.ratio === null).map((u) => u.symbol);
    let status: NoteRisk['status'] = !us.length ? 'no_underlyings' : unpricedLegs.length ? 'unpriced' : 'no_conversion_level';
    if (buffer !== null && us.length && !unpricedLegs.length) {
      status = buffer <= D.ZERO ? 'breached' : buffer < D.parse('0.1') ? 'danger' : buffer < D.parse('0.2') ? 'watch' : 'safe';
    }
    const nd = nextCouponDate(p, today);
    const pc = periodCoupon(p);
    // periodCoupon is on the original notional; scale to what is still in the note.
    const amount = pc && p.notional ? D.div(D.mul(pc, principal), D.fromMinor(p.notional)) : null;
    notes.push({
      product: p,
      principal,
      rate,
      principalBase: rate ? D.mul(principal, rate) : null,
      underlyings: us,
      buffers: us.map((u) => bufferToConversion(u.ratio, conv)),
      worst,
      bufferToConversion: buffer,
      belowConversion: belowConversion(worst?.ratio ?? null, conv),
      nextCoupon: nd && amount ? { date: nd, amount } : null,
      status,
      unpricedLegs,
    });
  }

  // A note with an unpriced underlying has no known worst name: the best of
  // the priced ones would understate its loss, so it sits out the stress test
  // whole, and says so. Its principal and exposure still count.
  const stressExcluded: StructuredRisk['stressExcluded'] = [];
  for (const n of notes) {
    const reason = !n.underlyings.length ? 'no_underlyings' : n.unpricedLegs.length ? 'unpriced' : !n.product.conversion_level ? 'no_conversion_level' : !n.rate ? 'no_rate' : null;
    if (reason) stressExcluded.push({ accountId: n.product.account_id, code: n.product.code, reason });
  }
  // By account: product codes are labels, two notes could share one.
  const excluded = new Set(stressExcluded.map((x) => x.accountId));
  const stress: StressRow[] = shocks.map((shock) => {
    const breached: string[] = [];
    let lossBase = D.ZERO;
    const factor = D.parse(String(1 + shock));
    for (const n of notes) {
      if (excluded.has(n.product.account_id) || !n.worst?.ratio || !n.product.conversion_level || !n.rate) continue;
      const r = D.mul(n.worst.ratio, factor);
      const loss = conversionLoss(n.principal, r, D.parse(n.product.conversion_level));
      if (loss > D.ZERO) {
        breached.push(n.product.code);
        lossBase += D.mul(loss, n.rate);
      }
    }
    return { shock, breached, lossBase };
  });

  // Look-through: direct shares of each underlying plus every note that references it.
  const symbols = new Map<string, Exposure>();
  for (const n of notes)
    for (const u of n.underlyings) {
      const e = symbols.get(u.symbol) ?? { symbol: u.symbol, name: u.name, directBase: D.ZERO, linkedBase: D.ZERO, totalBase: D.ZERO, notes: [], linkedUnconverted: [], directUnknown: false };
      if (n.rate) e.linkedBase += D.mul(n.principal, n.rate);
      else e.linkedUnconverted.push(n.product.code);
      e.notes.push(n.product.code);
      symbols.set(u.symbol, e);
    }
  if (symbols.size) {
    const secs = db
      .prepare(
        `SELECT id, quote_symbol AS symbol, currency FROM securities
          WHERE quote_symbol IN (${[...symbols.keys()].map(() => '?').join(',')})`,
      )
      .all(...symbols.keys()) as Array<{ id: number; symbol: string; currency: string }>;
    const qty = new Map<number, D.Dec>();
    for (const m of shareCounts(db, today).values()) for (const [sid, q] of m) qty.set(sid, (qty.get(sid) ?? D.ZERO) + q);
    const px = latestPrices(db, today);
    for (const s of secs) {
      const q = qty.get(s.id);
      const p = px.get(s.id);
      const r = fx.get(s.currency);
      if (!q || q <= D.ZERO) continue;
      if (!p) {
        symbols.get(s.symbol)!.directUnknown = true;
        continue;
      }
      if (!r) {
        unconverted.add(s.currency);
        symbols.get(s.symbol)!.directUnknown = true;
        continue;
      }
      symbols.get(s.symbol)!.directBase += D.mul(D.mul(q, p.price), r);
    }
  }
  for (const e of symbols.values()) e.totalBase = e.directBase + e.linkedBase;
  const exposure = [...symbols.values()].sort((a, b) =>
    b.directBase + b.linkedBase > a.directBase + a.linkedBase ? 1 : -1,
  );

  return { notes, rangeAccruals, stress, stressExcluded, exposure, totalPrincipalBase, unconverted: [...unconverted] };
}
