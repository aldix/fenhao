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
  underlyings: Underlying[];
  worst: Underlying | null;
  /** Fall from here before the worst name reaches the conversion price (positive = room left). */
  bufferToConversion: D.Dec | null;
  nextCoupon: { date: string; amount: D.Dec } | null;
  status: 'safe' | 'watch' | 'danger' | 'breached' | 'unpriced';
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
  notes: string[];
}

export interface StructuredRisk {
  notes: NoteRisk[];
  /** `nextCoupon` is the date only: the amount depends on days not yet observed. */
  rangeAccruals: Array<{ product: StructuredProduct; principal: D.Dec; rate: D.Dec | null; nextCoupon: string | null }>;
  stress: StressRow[];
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
      rangeAccruals.push({ product: p, principal, rate, nextCoupon: nextCouponDate(p, today) });
      continue;
    }
    const us = underlyings(db, p, p.observation_start ?? p.issue_date ?? '2100-01-01');
    const priced = us.filter((u) => u.ratio !== null);
    const worst = priced.length ? priced.reduce((a, b) => (b.ratio! < a.ratio! ? b : a)) : null;
    const conv = p.conversion_level ? D.parse(p.conversion_level) : null;
    const buffer = worst?.ratio && conv ? ONE - D.div(conv, worst.ratio) : null;
    let status: NoteRisk['status'] = 'unpriced';
    if (buffer !== null && priced.length === us.length) {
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
      underlyings: us,
      worst,
      bufferToConversion: buffer,
      nextCoupon: nd && amount ? { date: nd, amount } : null,
      status,
    });
  }

  const stress: StressRow[] = shocks.map((shock) => {
    const breached: string[] = [];
    let lossBase = D.ZERO;
    const factor = D.parse(String(1 + shock));
    for (const n of notes) {
      if (!n.worst?.ratio || !n.product.conversion_level || !n.rate) continue;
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
      const e = symbols.get(u.symbol) ?? { symbol: u.symbol, name: u.name, directBase: D.ZERO, linkedBase: D.ZERO, notes: [] };
      if (n.rate) e.linkedBase += D.mul(n.principal, n.rate);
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
      if (!q || q <= D.ZERO || !p) continue;
      if (!r) {
        unconverted.add(s.currency);
        continue;
      }
      symbols.get(s.symbol)!.directBase += D.mul(D.mul(q, p.price), r);
    }
  }
  const exposure = [...symbols.values()].sort((a, b) =>
    b.directBase + b.linkedBase > a.directBase + a.linkedBase ? 1 : -1,
  );

  return { notes, rangeAccruals, stress, exposure, totalPrincipalBase, unconverted: [...unconverted] };
}
