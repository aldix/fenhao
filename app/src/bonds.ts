/**
 * Fixed income: terms, mark-to-market, yield and the maturity ladder.
 *
 * Provenance matters here, so every field records where it came from:
 *   - coupon rates are DERIVED from the ledger's own payments. Two consecutive
 *     equal coupons pin the rate exactly, and the method was validated against
 *     custodian statements that do quote a rate, and by checking that a derived
 *     rate plus a stated maturity together identify a single real bond.
 *   - maturities and identifiers are LOOKED UP, because the ledger cannot know
 *     them and custodian statements often omit them.
 *   - a step-up note that is privately distributed has no public data. Its current coupon is known from the payments; its
 *     maturity is not, and is left null rather than guessed.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { addMonths } from './recurring.js';
import { PAGE_HEADERS, fetchHtml } from './market.js';
import { errorText, requireSource, sourceEnabled } from './sources.js';
import type { RunLog } from './runlog.js';
import { array, bool, date, dec, int, loadSeed, nullable, object, optional, str, type Spec } from './seedfile.js';
import {
  adopt,
  adoptedIds,
  attempt,
  FormError,
  optionalDate,
  optionalDecimal,
  parseDate,
  parseInteger,
  parseMinor,
  parsePercent,
  sourceOrDefault,
  trimDec,
} from './edits.js';
import { t, tc } from './i18n/index.js';

export interface BondTerms {
  account_id: number;
  issuer: string;
  identifier: string | null;
  face_value: number;
  coupon_rate: string | null;
  coupon_frequency: number;
  maturity_date: string | null;
  market_price: string | null;
  market_price_date: string | null;
  market_ytm: string | null;
  price_source: string | null;
  quote_url: string | null;
  source: string;
  note: string | null;
  /**
   * The coupon steps over the bond's life and the later rates are unknown.
   *
   * Deliberately not inferred from a missing maturity date. A distributor can
   * supply the maturity while still owing the step schedule, so for such a bond
   * the end date is a fact and the rate is a guess. Keying the
   * caveat off the maturity would have made that coupon read as contracted the
   * moment the date arrived.
   */
  coupon_stepped?: boolean;
  /**
   * The actual step schedule, once the prospectus turns up. Each entry is the
   * annualised rate from `from` (inclusive) until the next entry. Present means
   * the coupons are contracted, not guessed -- `coupon_stepped` stays true
   * because the structure is still a step, but the caveat comes off.
   */
  coupon_steps?: Array<{ from: string; rate: string }>;
}

export interface BondView extends BondTerms {
  account: string;
  currency: string;
  /** Ledger balance -- for these accounts that is purchase cost. */
  cost: D.Dec;
  face: D.Dec;
  marketValue: D.Dec | null;
  unrealised: D.Dec | null;
  couponsReceived: D.Dec;
  /** Face x coupon rate; null when the rate is unknown (rule 2: not a zero coupon). */
  annualIncome: D.Dec | null;
  currentYield: D.Dec | null;
  ytm: D.Dec | null;
  yearsToMaturity: number | null;
}

export type BondSeed = Omit<BondTerms, 'account_id'> & { account: string };

const BOND_SEED: Spec<BondSeed[]> = array(
  object({
    account: str,
    issuer: str,
    identifier: nullable(str),
    face_value: int,
    coupon_rate: nullable(dec),
    coupon_frequency: int,
    maturity_date: nullable(date),
    market_price: nullable(dec),
    market_price_date: nullable(date),
    market_ytm: nullable(dec),
    price_source: nullable(str),
    quote_url: nullable(str),
    source: str,
    note: nullable(str),
    coupon_stepped: optional(bool),
    coupon_steps: optional(array(object({ from: date, rate: dec }))),
  }),
);

/** Bond terms keyed by account name, from `$LEDGER_HOME/seed/bonds.json`. */
export function loadBondSeed(): BondSeed[] {
  return loadSeed('bonds', BOND_SEED, []);
}

export function seedBondTerms(db: DB): number {
  const idByName = new Map(
    (db.prepare('SELECT id, name FROM accounts').all() as Array<{ id: number; name: string }>).map((a) => [
      a.name,
      a.id,
    ]),
  );
  const ins = db.prepare(
    `INSERT INTO bond_terms (account_id, issuer, identifier, face_value, coupon_rate, coupon_frequency,
                             maturity_date, market_price, market_price_date, market_ytm, price_source,
                             quote_url, source, note, coupon_stepped)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       issuer = excluded.issuer, identifier = excluded.identifier, face_value = excluded.face_value,
       coupon_rate = excluded.coupon_rate, coupon_frequency = excluded.coupon_frequency,
       maturity_date = excluded.maturity_date,
       quote_url = excluded.quote_url, source = excluded.source, note = excluded.note,
       coupon_stepped = excluded.coupon_stepped,
       -- a live mark already fetched beats the seeded snapshot: all of it, or none
       ${['market_price', 'market_price_date', 'market_ytm', 'price_source']
         .map(
           (c) => `${c} = CASE WHEN bond_terms.price_source = 'public.com'
                             AND bond_terms.market_price_date > COALESCE(excluded.market_price_date, '')
                           THEN bond_terms.${c} ELSE excluded.${c} END`,
         )
         .join(', ')}`,
  );
  const clearSteps = db.prepare('DELETE FROM bond_coupon_steps WHERE account_id = ?');
  const insStep = db.prepare(
    'INSERT INTO bond_coupon_steps (account_id, from_date, rate) VALUES (?, ?, ?)',
  );
  const adopted = adoptedIds(db, 'bonds');
  let n = 0;
  db.transaction(() => {
    for (const b of loadBondSeed()) {
      const id = idByName.get(b.account);
      // Terms edited in the app win over the file (see edits.ts).
      if (!id || adopted.has(id)) continue;
      // Rewritten wholesale: the schedule is small and comes from one document,
      // so a partial update would be harder to reason about than a replace.
      clearSteps.run(id);
      for (const st of b.coupon_steps ?? []) insStep.run(id, st.from, st.rate);
      ins.run(
        id,
        b.issuer,
        b.identifier,
        b.face_value,
        b.coupon_rate,
        b.coupon_frequency,
        b.maturity_date,
        b.market_price,
        b.market_price_date,
        b.market_ytm,
        b.price_source,
        b.quote_url,
        b.source,
        b.note,
        b.coupon_stepped ? 1 : 0,
      );
      n++;
    }
  })();
  return n;
}

// ------------------------------------------------------------------ editing in the app

/** Labels by payments per year; getters, so each read is in the request's language. */
export const COUPON_FREQUENCIES: Record<number, string> = {
  get 1() {
    return t('每年');
  },
  get 2() {
    return t('半年');
  },
  get 4() {
    return t('每季');
  },
  get 12() {
    return t('每月');
  },
};

export interface BondTermsInput {
  accountId: number;
  issuer?: string | null;
  identifier?: string | null;
  faceValue?: string | null;
  couponRate?: string | null; // percent, blank = unknown
  couponFrequency?: string | null;
  maturityDate?: string | null;
  marketPrice?: string | null; // clean price per 100
  marketPriceDate?: string | null;
  marketYtm?: string | null; // percent
  quoteUrl?: string | null;
  source?: string | null;
  note?: string | null;
  couponStepped?: boolean;
  steps?: Array<{ from?: string | null; rate?: string | null }>;
}

/** Bond terms for one bond account as stored, or undefined when it has none yet. */
export function bondTerms(db: DB, accountId: number): (BondTerms & { steps: Array<{ from_date: string; rate: string }> }) | undefined {
  const row = db.prepare('SELECT * FROM bond_terms WHERE account_id = ?').get(accountId) as (Omit<BondTerms, 'coupon_stepped'> & { coupon_stepped: number }) | undefined;
  if (!row) return undefined;
  return { ...row, coupon_stepped: !!row.coupon_stepped, steps: couponSteps(db).get(accountId) ?? [] };
}

/**
 * Create or replace a bond's terms from the form. Adopts the account, so the
 * seed file no longer overwrites them. A typed market price is a statement
 * mark (`price_source = 'statement'`); with a quote URL, `refresh` re-fetches it.
 */
export function saveBondTerms(db: DB, input: BondTermsInput): { ok: true } | { ok: false; error: string } {
  return attempt(() => {
    const acc = db.prepare('SELECT id, name, asset_class FROM accounts WHERE id = ?').get(input.accountId) as
      | { id: number; name: string; asset_class: string }
      | undefined;
    if (!acc) throw new FormError(t('找不到這個帳戶'));
    if (acc.asset_class !== 'bond') throw new FormError(t('「{name}」不是債券類帳戶', { name: acc.name }));
    const issuer = (input.issuer ?? '').trim();
    if (!issuer) throw new FormError(t('請填發行人'));
    const face = parseMinor(input.faceValue, tc('label', '面額'), { positive: true });
    const coupon = (input.couponRate ?? '').trim() ? parsePercent(input.couponRate, tc('label', '票面利率'), D.parse('50')) : null;
    const freq = parseInteger(input.couponFrequency, tc('label', '配息頻率'), 1, 12);
    if (!COUPON_FREQUENCIES[freq]) throw new FormError(t('配息頻率只能是每年、半年、每季或每月'));
    const maturity = optionalDate(input.maturityDate, tc('label', '到期日'));
    const price = optionalDecimal(input.marketPrice, tc('label', '市價'), { positive: true });
    const priceDate = optionalDate(input.marketPriceDate, tc('label', '市價日期'));
    if (price !== null && !priceDate) throw new FormError(t('填了市價就要填市價日期'));
    if (price === null && priceDate) throw new FormError(t('填了市價日期卻沒有市價'));
    const ytm = (input.marketYtm ?? '').trim() ? parsePercent(input.marketYtm, tc('label', '殖利率'), D.parse('100')) : null;
    const url = (input.quoteUrl ?? '').trim() || null;
    if (url && !/^https:\/\/[^\s"'<>]+$/.test(url)) throw new FormError(t('報價網址必須是 https:// 開頭的完整網址'));
    const steps: Array<{ from: string; rate: string }> = [];
    for (const [i, st] of (input.steps ?? []).entries()) {
      if (![st.from, st.rate].some((x) => (x ?? '').trim())) continue;
      const from = parseDate(st.from, t('第 {n} 段票息的起始日', { n: i + 1 }));
      const rate = parsePercent(st.rate, t('第 {n} 段票息的利率', { n: i + 1 }), D.parse('50'));
      if (steps.some((x) => x.from === from)) throw new FormError(t('{date} 有兩段票息', { date: from }));
      steps.push({ from, rate });
    }
    const existing = bondTerms(db, acc.id);
    db.transaction(() => {
      db.prepare('DELETE FROM bond_coupon_steps WHERE account_id = ?').run(acc.id);
      const insStep = db.prepare('INSERT INTO bond_coupon_steps (account_id, from_date, rate) VALUES (?, ?, ?)');
      for (const st of steps) insStep.run(acc.id, st.from, st.rate);
      // A mark left as it was keeps its source (a public.com refresh stays one);
      // a price typed here is a statement mark.
      const unchanged = price !== null && existing?.market_price === trimDec(price) && existing.market_price_date === priceDate;
      const priceSource = price === null ? null : unchanged ? existing!.price_source : 'statement';
      db.prepare(
        `INSERT INTO bond_terms (account_id, issuer, identifier, face_value, coupon_rate, coupon_frequency,
                                 maturity_date, market_price, market_price_date, market_ytm, price_source,
                                 quote_url, source, note, coupon_stepped)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           issuer = excluded.issuer, identifier = excluded.identifier, face_value = excluded.face_value,
           coupon_rate = excluded.coupon_rate, coupon_frequency = excluded.coupon_frequency,
           maturity_date = excluded.maturity_date, market_price = excluded.market_price,
           market_price_date = excluded.market_price_date, market_ytm = excluded.market_ytm,
           price_source = excluded.price_source, quote_url = excluded.quote_url, source = excluded.source,
           note = excluded.note, coupon_stepped = excluded.coupon_stepped`,
      ).run(
        acc.id,
        issuer,
        (input.identifier ?? '').trim() || null,
        face,
        coupon,
        freq,
        maturity,
        price === null ? null : trimDec(price),
        priceDate,
        ytm,
        priceSource,
        url,
        sourceOrDefault(input.source),
        (input.note ?? '').trim() || null,
        input.couponStepped || steps.length ? 1 : 0,
      );
      adopt(db, 'bonds', acc.id);
    })();
    return {};
  });
}

/** Remove a bond's terms (the account and its transactions stay). Coupon skips stay too. */
export function deleteBondTerms(db: DB, accountId: number): { ok: boolean; error?: string } {
  if (!db.prepare('SELECT 1 FROM bond_terms WHERE account_id = ?').get(accountId)) return { ok: false, error: t('這個帳戶沒有債券條件') };
  db.transaction(() => {
    db.prepare('DELETE FROM bond_coupon_steps WHERE account_id = ?').run(accountId);
    db.prepare('DELETE FROM bond_terms WHERE account_id = ?').run(accountId);
    adopt(db, 'bonds', accountId);
  })();
  return { ok: true };
}

/**
 * The annualised rate in force for the coupon paid on `payDate`.
 *
 * Keyed on the *start* of the accrual period, not the pay date -- a step that
 * begins on a coupon date belongs to the following quarter, not the one being
 * settled that day. Falls back to `fallback` when the bond has no schedule.
 */
export function stepRateFor(
  steps: Array<{ from_date: string; rate: string }>,
  payDate: string,
  frequency: number,
  fallback: D.Dec,
): D.Dec {
  if (!steps.length) return fallback;
  const periodStart = addMonths(payDate, -Math.round(12 / frequency));
  let hit: string | null = null;
  for (const s of steps) if (s.from_date <= periodStart) hit = s.rate;
  // Before the first step: the bond had not been issued, so the first rate is
  // the only sensible reading.
  return D.parse(hit ?? steps[0]!.rate);
}

/** Every bond's step schedule, oldest first, keyed by account. */
export function couponSteps(db: DB): Map<number, Array<{ from_date: string; rate: string }>> {
  const out = new Map<number, Array<{ from_date: string; rate: string }>>();
  for (const r of db
    .prepare('SELECT account_id, from_date, rate FROM bond_coupon_steps ORDER BY account_id, from_date')
    .all() as Array<{ account_id: number; from_date: string; rate: string }>) {
    const list = out.get(r.account_id);
    if (list) list.push(r);
    else out.set(r.account_id, [r]);
  }
  return out;
}

/**
 * Market value per account, for the bonds that have a mark.
 *
 * The ledger holds these at purchase cost, so without this every bond is
 * carried at what it was bought for. A bond trading at a discount then makes the
 * portfolio look richer than it is.
 *
 * Only applied from the mark's own date onwards: a 2026 broker quote says
 * nothing about what the bond was worth in 2024, and the net-worth curve is
 * better off with cost for those months than with an anachronism.
 */
export function bondMarketValues(db: DB, asOf?: string): Map<number, D.Dec> {
  const out = new Map<number, D.Dec>();
  for (const r of db
    .prepare(
      'SELECT account_id, face_value, market_price, market_price_date FROM bond_terms WHERE market_price IS NOT NULL',
    )
    .all() as Array<{ account_id: number; face_value: number; market_price: string; market_price_date: string | null }>) {
    if (asOf && r.market_price_date && asOf < r.market_price_date) continue;
    out.set(r.account_id, D.div(D.mul(D.fromMinor(r.face_value), D.parse(r.market_price)), D.parse('100')));
  }
  return out;
}

function yearsBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / (365.2425 * 86400_000);
}

/**
 * Yield to maturity by bisection on the discounted cash flows. Clean price is
 * used as-is: precision beyond a basis point is meaningless when the price
 * itself is an indicative broker mark.
 */
export function yieldToMaturity(
  cleanPrice: number,
  couponRate: number,
  frequency: number,
  years: number,
): number | null {
  if (!(years > 0) || !(cleanPrice > 0)) return null;
  const n = Math.max(1, Math.round(years * frequency));
  const c = (couponRate * 100) / frequency;
  const pv = (y: number) => {
    const r = y / frequency;
    let sum = 0;
    for (let i = 1; i <= n; i++) sum += c / (1 + r) ** i;
    return sum + 100 / (1 + r) ** n;
  };
  let lo = -0.5;
  let hi = 1.0;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (pv(mid) > cleanPrice) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function bondViews(db: DB, asOf?: string): BondView[] {
  const on = asOf ?? new Date().toISOString().slice(0, 10);
  const rows = db
    .prepare(
      `SELECT b.*, a.name AS account, a.currency,
              a.initial_balance
              + COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END)
                            FROM transactions t WHERE t.account_id = a.id AND t.bill_id IS NULL), 0)
              + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                           WHERE t.to_account_id = a.id AND t.bill_id IS NULL), 0) AS cost_minor,
              COALESCE((SELECT SUM(t.amount) FROM transactions t
                         WHERE t.account_id = a.id AND t.type = 'income' AND t.bill_id IS NULL), 0) AS coupons_minor
         FROM bond_terms b JOIN accounts a ON a.id = b.account_id
        ORDER BY b.maturity_date IS NULL, b.maturity_date`,
    )
    .all() as Array<BondTerms & { account: string; currency: string; cost_minor: number; coupons_minor: number }>;

  return rows.map((r) => {
    const face = D.fromMinor(r.face_value);
    const cost = D.fromMinor(r.cost_minor);
    const price = r.market_price ? D.parse(r.market_price) : null;
    const marketValue = price ? D.div(D.mul(face, price), D.parse('100')) : null;
    const annualIncome = r.coupon_rate === null || r.coupon_rate === '' ? null : D.mul(face, D.parse(r.coupon_rate));
    const years = r.maturity_date ? yearsBetween(on, r.maturity_date) : null;
    const ytmNum =
      price && years !== null && r.coupon_rate
        ? yieldToMaturity(Number(D.toString(price, 4)), Number(r.coupon_rate), r.coupon_frequency, years)
        : null;
    return {
      ...r,
      face,
      cost,
      marketValue,
      unrealised: marketValue ? marketValue - cost : null,
      couponsReceived: D.fromMinor(r.coupons_minor),
      annualIncome,
      currentYield: annualIncome !== null && marketValue && marketValue !== 0n ? D.div(annualIncome, marketValue) : null,
      ytm: ytmNum === null ? null : D.parse(ytmNum.toFixed(6)),
      yearsToMaturity: years,
    };
  });
}

export interface BondTotals {
  cost: D.Dec;
  /** Market value, a bond without a price counted at cost (`priced` says how many had one). */
  mv: D.Dec;
  /** mv - cost: carries the same at-cost fallback. */
  unrealised: D.Dec;
  /** Annual coupons of the bonds whose rate is known (`withCoupon` says how many). */
  income: D.Dec;
  coupons: D.Dec;
  bonds: number;
  priced: number;
  withCoupon: number;
}

/** What a bond's terms still lack, as BondTerms field names: the page's 待補 list and the MCP tool's `missing`. */
export function bondMissing(b: BondView): Array<'maturity_date' | 'market_price' | 'coupon_rate'> {
  const out: Array<'maturity_date' | 'market_price' | 'coupon_rate'> = [];
  if (!b.maturity_date) out.push('maturity_date');
  if (!b.market_price) out.push('market_price');
  if (b.annualIncome === null) out.push('coupon_rate');
  return out;
}

/** Every bond-class account, open first. */
export function bondAccounts(db: DB): Array<{ id: number; name: string; currency: string }> {
  return db
    .prepare("SELECT id, name, currency FROM accounts WHERE asset_class = 'bond' ORDER BY is_closed, name")
    .all() as Array<{ id: number; name: string; currency: string }>;
}

/** Bond accounts with no terms yet: absent from bondViews, so every caller must say they are missing. */
export function bondAccountsWithoutTerms(db: DB): Array<{ id: number; name: string; currency: string }> {
  return bondAccounts(db).filter((a) => !bondTerms(db, a.id));
}

/** The 債券 page's 合計 card, per currency: one rule for the page and the MCP `bonds` tool. */
export function bondTotals(bs: BondView[]): Map<string, BondTotals> {
  const byCur = new Map<string, BondTotals>();
  for (const b of bs) {
    const e = byCur.get(b.currency) ?? { cost: D.ZERO, mv: D.ZERO, unrealised: D.ZERO, income: D.ZERO, coupons: D.ZERO, bonds: 0, priced: 0, withCoupon: 0 };
    e.cost += b.cost;
    e.mv += b.marketValue ?? b.cost;
    e.unrealised = e.mv - e.cost;
    if (b.annualIncome !== null) {
      e.income += b.annualIncome;
      e.withCoupon++;
    }
    e.coupons += b.couponsReceived;
    e.bonds++;
    if (b.marketValue !== null) e.priced++;
    byCur.set(b.currency, e);
  }
  return byCur;
}

/**
 * Scrape a clean price and yield off a public.com bond page.
 *
 * Corporate bonds have no Yahoo-style API, but the price sits in the rendered
 * HTML and the yield is in the page title. Cross-checked against custodian
 * marks: the prices differed by less than the bid/ask spread (e.g. 89.70 vs
 * 89.85), and the yields agreed to a basis point.
 */
export async function fetchBondQuote(url: string): Promise<{ price: string; ytm: string | null }> {
  // Unofficial source: opt-in (FENHAO_UNOFFICIAL_QUOTES=public). Three
  // attempts, with 404 retried, because public.com answers 404 when rate-limiting.
  requireSource('public');
  const html = await fetchHtml(url, 3, PAGE_HEADERS, true);
  const price = bondPriceFromHtml(html, url);
  if (!price) throw new Error(t('頁面上找不到價格'));
  const ytm = /<title[^>]*>[^<]*? at ([\d.]+)% - Public\.com/.exec(html);
  return { price, ytm: ytm ? (Number(ytm[1]) / 100).toFixed(6) : null };
}

/**
 * The price, as a percentage of par, from a public.com bond page.
 *
 * The rendered HTML was the only source until 2026-10-27, when the price div's
 * CSS-module class went from `…__value` to `Rn6txG_value` and every bond failed
 * with 「頁面上找不到價格」 for days. The Next.js page data carries the same
 * number as a fraction of par (0.86865274 → 86.87 shown), keyed by CUSIP, and
 * does not depend on class names -- so that comes first, checked against the
 * CUSIP at the end of the URL so a "similar bonds" entry can never be taken
 * for this one. The HTML match stays as a fallback, loosened to any `_value`.
 */
export function bondPriceFromHtml(html: string, url: string): string | null {
  const cusip = /-([0-9a-z]{9})\/?$/i.exec(url)?.[1]?.toUpperCase() ?? null;
  const data = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (data && cusip) {
    try {
      const pp = (JSON.parse(data[1]!) as { props?: { pageProps?: Record<string, any> } }).props?.pageProps ?? {};
      const q = pp.bondQuoteData;
      const inst = pp.bondInstrumentData;
      const frac =
        q && String(q.symbol ?? '').toUpperCase() === `${cusip}-BOND` && q.last
          ? String(q.last)
          : inst && String(inst.cusip ?? '').toUpperCase() === cusip && inst.currentPrice
            ? String(inst.currentPrice)
            : null;
      if (frac && /^\d+(\.\d+)?$/.test(frac) && Number(frac) > 0) return D.toString(D.mul(D.parse(frac), D.parse('100')), 2);
    } catch {
      // Malformed page data: fall through to the rendered HTML.
    }
  }
  const shown = /_value">\$(\d+(?:\.\d+)?)</.exec(html);
  return shown ? shown[1]! : null;
}

export interface BondRefreshResult {
  updated: Array<{ account: string; price: string; ytm: string | null }>;
  failed: Array<{ account: string; error: string }>;
  /** Bonds priced from a statement, with no URL to refresh from. */
  manual: string[];
  /** Bonds with a quote URL whose source (public.com) is not enabled. */
  disabled: string[];
}

export async function refreshBondPrices(db: DB, log?: RunLog): Promise<BondRefreshResult> {
  const today = new Date().toISOString().slice(0, 10);
  const rows = db
    .prepare('SELECT b.account_id, b.quote_url, b.market_price, b.market_price_date, a.name FROM bond_terms b JOIN accounts a ON a.id = b.account_id')
    .all() as Array<{ account_id: number; quote_url: string | null; market_price: string | null; market_price_date: string | null; name: string }>;
  const put = db.prepare(
    `UPDATE bond_terms SET market_price = ?, market_ytm = ?, market_price_date = ?, price_source = 'public.com'
      WHERE account_id = ?`,
  );
  const out: BondRefreshResult = { updated: [], failed: [], manual: [], disabled: [] };
  const enabled = sourceEnabled('public');
  for (const r of rows) {
    if (!r.quote_url) {
      out.manual.push(r.name);
      continue;
    }
    if (!enabled) {
      out.disabled.push(r.name);
      continue;
    }
    // Reused only while the bond still shows what this page said: a changed address, a
    // cleared or a typed price is a reason to ask again.
    const subject = String(r.account_id);
    const wrote = (price: string | null, date: string | null) => JSON.stringify([r.quote_url, price, date]);
    if (log?.recent('public.com', subject)?.detail === wrote(r.market_price, r.market_price_date)) {
      log!.reuse();
      continue;
    }
    try {
      const q = await fetchBondQuote(r.quote_url);
      put.run(q.price, q.ytm, today, r.account_id);
      log?.ok('public.com', subject, wrote(q.price, today));
      out.updated.push({ account: r.name, price: q.price, ytm: q.ytm });
    } catch (e) {
      const error = errorText(e);
      log?.fail('public.com', subject, error);
      out.failed.push({ account: r.name, error });
    }
    // Two to three seconds between requests to one host: 600 ms was fast
    // enough to hit its rate limit.
    await new Promise((res) => setTimeout(res, 2000 + Math.random() * 1000));
  }
  return out;
}

export interface CouponCheck {
  account: string;
  currency: string;
  face: D.Dec;
  expected: D.Dec;
  received: D.Dec[];
  /** Payments that are not the expected amount. */
  odd: D.Dec[];
  derivedRate: boolean;
}

/**
 * Face x rate / frequency against the coupons actually received.
 *
 * Most coupon rates are reverse-engineered from the payments, so this is the
 * only thing standing between a wrong face value and a wrong yield, a wrong
 * market value and a wrong 未實現. A first coupon is often odd (a long or short
 * first period: say 900 against a steady 800) -- the custodian's own cumulative
 * figure includes it, so it is not a mis-entry, but it is flagged rather than
 * rounded away.
 */
export function checkCoupons(db: DB): CouponCheck[] {
  return (
    db
      .prepare(
        `SELECT a.name, a.currency, bt.face_value AS fv, bt.coupon_rate AS cr,
                bt.coupon_frequency AS f, bt.source
           FROM bond_terms bt JOIN accounts a ON a.id = bt.account_id ORDER BY a.name`,
      )
      .all() as Array<{ name: string; currency: string; fv: number; cr: string | null; f: number; source: string }>
  ).map((b) => {
    const expected = b.cr
      ? D.div(D.mul(D.fromMinor(b.fv), D.parse(b.cr)), D.parse(String(b.f)))
      : D.ZERO;
    const received = (
      db
        .prepare(
          `SELECT t.amount AS m FROM transactions t JOIN accounts a ON a.id = t.account_id
            WHERE a.name = ? AND t.type = 'income' AND t.amount > 0 AND t.bill_id IS NULL
            ORDER BY t.date`,
        )
        .all(b.name) as Array<{ m: number }>
    ).map((r) => D.fromMinor(r.m));
    const tol = D.parse('0.51');
    return {
      account: b.name,
      currency: b.currency,
      face: D.fromMinor(b.fv),
      expected,
      received,
      odd: received.filter((v) => (v > expected ? v - expected : expected - v) > tol),
      derivedRate: /反推/.test(b.source),
    };
  });
}
