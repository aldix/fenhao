/**
 * Reference interest rates, for range-accrual products.
 *
 * A range-accrual note pays, say, 6.00% x (days the USD SOFR CMS 10Y sat at or
 * below 4.00% / days in the period). That means the coupon is not a fact about the product, it is a
 * fact about a rate series -- so the series has to be tracked daily or the
 * "expected income" number is fiction.
 *
 * Two sources, deliberately kept apart in the `source` column:
 *
 *   bluegamma  -- the actual 10Y SOFR swap rate. Authoritative, but the public
 *                 page only carries the last ten business days. Unofficial
 *                 source, opt-in (FENHAO_UNOFFICIAL_QUOTES=bluegamma).
 *   estimated  -- 10Y Treasury (FRED DGS10, free and complete) plus the swap
 *                 spread measured on the days where both are known.
 *
 * The estimate exists because a coupon period is months long and ten business
 * days does not reach back that far. It is NOT presented as observed: when the
 * rate oscillates within a few basis points of the strike, a five-basis-point
 * error flips a day from accruing to not. Days
 * are reported as observed / estimated / unknown separately, and the coupon is
 * given as a range rather than a single number.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { isInventedSeries, requireSource, errorText } from './sources.js';
import { t } from './i18n/index.js';

export const SOFR_CMS_10Y = 'USD_SOFR_CMS_10Y';

/**
 * Keyed on the first three letters, lower-cased, because that is the only part
 * of a month name that is stable.
 *
 * bluegamma writes 「17 Sept 2026」 -- four letters. September is the one month
 * whose common abbreviation is not three, and it is what `Intl.DateTimeFormat`
 * with en-GB emits, so the page had been parsing fine all year and stopped on
 * 1 September. Matching a 3-9 letter word and looking up its prefix takes
 * Sep / Sept / September, and every full month name, without another table.
 */
const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

export interface RatePoint {
  date: string;
  rate: D.Dec;
}

/**
 * The last ten business days of the 10Y SOFR swap rate.
 *
 * The page is server-rendered, so the daily table is in the HTML: rows read
 * `17 Sept 2026` / `4.56%` / `-6 bp`. Parsing pairs rather than a table
 * structure keeps this working through markup changes -- but not through a
 * change in how the date itself is written, which is what broke it (see MONTHS).
 */
export async function fetchSofrSwap10Y(): Promise<RatePoint[]> {
  requireSource('bluegamma');
  const res = await fetch('https://www.bluegamma.io/usd-swap-rates/10-year-sofr-swap-rate', {
    headers: { Accept: 'text/html' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from bluegamma`);
  const text = (await res.text()).replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, '\n');
  const out: RatePoint[] = [];
  const seen = new Set<string>();
  const re = /(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})[\s\S]{0,60}?(\d\.\d{1,3})%/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const mm = MONTHS[m[2]!.slice(0, 3).toLowerCase()];
    // A 3-9 letter word between a day and a year that is not a month: not a date.
    if (!mm) continue;
    const date = `${m[3]}-${mm}-${m[1]!.padStart(2, '0')}`;
    if (seen.has(date)) continue;
    seen.add(date);
    // The page quotes percent; store the decimal fraction.
    out.push({ date, rate: D.div(D.parse(m[4]!), D.parse('100')) });
  }
  if (!out.length) throw new Error(t('bluegamma 頁面沒有解析到任何利率'));
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** 10Y constant-maturity Treasury, daily, complete history, no key needed. */
export async function fetchTreasury10Y(): Promise<RatePoint[]> {
  const res = await fetch('https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10', {
    headers: { Accept: 'text/csv' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from FRED`);
  const out: RatePoint[] = [];
  for (const line of (await res.text()).split('\n').slice(1)) {
    const [date, value] = line.trim().split(',');
    // FRED writes `.` for holidays.
    if (!date || !value || value === '.' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    out.push({ date, rate: D.div(D.parse(value), D.parse('100')) });
  }
  return out;
}

export interface RateRefreshResult {
  observed: number;
  estimated: number;
  spread: D.Dec | null;
  latest: RatePoint | null;
  /** Set when bluegamma could not be read and stored rates were used instead. */
  swapError?: string;
  /** The series is the demo ledger's invented one: nothing was fetched or written. */
  invented?: boolean;
}

/** Median, so one bad print cannot move the spread. */
function median(xs: D.Dec[]): D.Dec {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : D.div(s[mid - 1]! + s[mid]!, D.parse('2'));
}

/**
 * Store observed rates, then fill the gap behind them from Treasuries.
 *
 * An observed value always wins; an estimate only ever overwrites another
 * estimate. So once bluegamma has been polled for long enough, the estimates
 * age out on their own and nothing has to be cleaned up.
 */
export async function refreshReferenceRates(db: DB, from?: string): Promise<RateRefreshResult> {
  if (isInventedSeries(db, SOFR_CMS_10Y)) return { observed: 0, estimated: 0, spread: null, latest: null, invented: true };

  const put = db.prepare(
    `INSERT INTO reference_rates (series, date, rate, source) VALUES (?, ?, ?, ?)
     ON CONFLICT(series, date) DO UPDATE SET rate = excluded.rate, source = excluded.source
      WHERE reference_rates.source LIKE 'estimated%' OR excluded.source NOT LIKE 'estimated%'`,
  );

  // bluegamma supplies the observed series, but the estimate does not need it to
  // be reachable *today* -- the spread can be measured against rates already
  // stored. Letting a scrape failure abort the whole function meant one flaky
  // page also stopped the Treasury backfill, and a range-accrual coupon is computed from
  // that series: no update reads as "nothing accrued", which is not a smaller
  // answer than the truth, it is a different one.
  let swap: RatePoint[] = [];
  let swapError: string | undefined;
  try {
    swap = await fetchSofrSwap10Y();
    db.transaction(() => {
      for (const p of swap) put.run(SOFR_CMS_10Y, p.date, D.toString(p.rate, 6), 'bluegamma');
    })();
  } catch (e) {
    swapError = errorText(e);
    // Fall back to what previous runs stored. Same series, same source column,
    // just not fetched today.
    swap = (
      db
        .prepare(
          `SELECT date, rate FROM reference_rates
            WHERE series = ? AND source NOT LIKE 'estimated%' ORDER BY date`,
        )
        .all(SOFR_CMS_10Y) as Array<{ date: string; rate: string }>
    ).map((r) => ({ date: r.date, rate: D.parse(r.rate) }));
    if (!swap.length) throw e;
  }

  // Earliest date any live accrual period needs, so the backfill covers exactly
  // what the coupon calculation will ask for.
  const start =
    from ??
    ((db.prepare(`SELECT MIN(date) AS d FROM (
           SELECT first_coupon_date AS date FROM structured_products WHERE kind = 'range_accrual'
           UNION SELECT MIN(date) FROM reference_rates WHERE series = ?)`).get(SOFR_CMS_10Y) as { d: string | null })
      .d ?? swap[0]!.date);

  const treasury = await fetchTreasury10Y();
  const tsy = new Map(treasury.map((p) => [p.date, p.rate]));
  const spreads = swap.filter((p) => tsy.has(p.date)).map((p) => p.rate - tsy.get(p.date)!);
  if (!spreads.length) {
    return { observed: swapError ? 0 : swap.length, estimated: 0, spread: null, latest: swap.at(-1) ?? null, swapError };
  }
  const spread = median(spreads);

  const observedDates = new Set(
    (
      db
        .prepare(`SELECT date FROM reference_rates WHERE series = ? AND source NOT LIKE 'estimated%'`)
        .all(SOFR_CMS_10Y) as Array<{ date: string }>
    ).map((r) => r.date),
  );
  let estimated = 0;
  const label = `estimated:DGS10${spread < 0n ? '' : '+'}${D.toString(D.mul(spread, D.parse('10000')), 1)}bp`;
  db.transaction(() => {
    for (const p of treasury) {
      if (p.date < start || observedDates.has(p.date)) continue;
      put.run(SOFR_CMS_10Y, p.date, D.toString(p.rate + spread, 6), label);
      estimated++;
    }
  })();

  // observed counts what was fetched today, so a fallback run reports 0 observed
  // rather than claiming it re-read ten days it only remembered.
  return { observed: swapError ? 0 : swap.length, estimated, spread, latest: swap.at(-1) ?? null, swapError };
}

export interface AccrualDay {
  date: string;
  rate: D.Dec;
  estimated: boolean;
  accrues: boolean;
}

export interface Accrual {
  periodStart: string;
  periodEnd: string;
  /** Calendar days in the period -- the denominator in the coupon formula. */
  totalDays: number;
  observedDays: number;
  estimatedDays: number;
  accruingDays: number;
  /** Days already elapsed for which no rate is available at all. */
  unknownDays: number;
  /** Days not yet elapsed. */
  futureDays: number;
  /** Everything already resolved: accruingDays / totalDays. */
  minFraction: D.Dec;
  /** Resolved plus every unresolved day accruing. */
  maxFraction: D.Dec;
  /** Unresolved days behaving like the resolved ones. */
  likelyFraction: D.Dec;
  strike: D.Dec;
  latest: AccrualDay | null;
  days: AccrualDay[];
}

function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const t = y * 12 + (m - 1) + n;
  const yy = Math.floor(t / 12);
  const mm = (t % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

const dayCount = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400_000);

/**
 * The coupon period containing `today`, counting forward from the first one.
 *
 * Every boundary is `first + k periods` from the first coupon, the way the
 * coupon schedule (coupons.ts structuredCouponDates) dates the payments. Stepping
 * from the previous boundary instead let a month-end clamp stick: from 01-31,
 * February's 02-28 led to 03-28, and the 03-31 coupon was estimated over
 * 03-28..04-28, a period that is not the one it pays for.
 */
export function couponPeriod(firstCoupon: string, frequency: number, today: string): { start: string; end: string } {
  const step = Math.round(12 / frequency);
  let k = 0;
  while (addMonths(firstCoupon, step * k) <= today) k++;
  return { start: addMonths(firstCoupon, step * (k - 1)), end: addMonths(firstCoupon, step * k) };
}

/**
 * How much of the current coupon has accrued.
 *
 * Calendar days, with each non-business day taking the last published fixing --
 * the market convention, and confirmed by a real first payment: it came to
 * exactly 91/92 of the maximum coupon, over a 92-calendar-day period with one
 * non-accruing day.
 */
export function accrual(
  db: DB,
  opts: { series?: string; strike: string; firstCoupon: string; frequency: number; today?: string },
): Accrual {
  const series = opts.series ?? SOFR_CMS_10Y;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const strike = D.parse(opts.strike);
  const { start, end } = couponPeriod(opts.firstCoupon, opts.frequency, today);

  const rows = db
    .prepare('SELECT date, rate, source FROM reference_rates WHERE series = ? ORDER BY date')
    .all(series) as Array<{ date: string; rate: string; source: string }>;
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const lastKnown = rows.at(-1)?.date ?? null;

  const totalDays = dayCount(start, end);
  const days: AccrualDay[] = [];
  let carried: { rate: string; source: string } | null = null;
  // Seed the carry from the last fixing before the period, so a period opening
  // on a weekend is not counted as unknown.
  for (const r of rows) {
    if (r.date < start) carried = r;
    else break;
  }

  let observedDays = 0;
  let estimatedDays = 0;
  let accruingDays = 0;
  let unknownDays = 0;
  let futureDays = 0;

  for (let i = 0; i < totalDays; i++) {
    const date = new Date(Date.parse(start) + i * 86400_000).toISOString().slice(0, 10);
    if (date > today) {
      futureDays++;
      continue;
    }
    const hit = byDate.get(date);
    if (hit) carried = hit;
    // Past the last published fixing there is nothing to carry forward from.
    if (!carried || (lastKnown !== null && date > lastKnown)) {
      unknownDays++;
      continue;
    }
    const rate = D.parse(carried.rate);
    const estimated = carried.source.startsWith('estimated');
    const accrues = rate <= strike;
    if (estimated) estimatedDays++;
    else observedDays++;
    if (accrues) accruingDays++;
    days.push({ date, rate, estimated, accrues });
  }

  const resolved = observedDays + estimatedDays;
  const unresolved = unknownDays + futureDays;
  const n = D.parse(String(totalDays));
  const minFraction = D.div(D.parse(String(accruingDays)), n);
  const maxFraction = D.div(D.parse(String(accruingDays + unresolved)), n);
  const likelyFraction = resolved
    ? D.div(D.parse(String(accruingDays)), D.parse(String(resolved)))
    : maxFraction;

  return {
    periodStart: start,
    periodEnd: end,
    totalDays,
    observedDays,
    estimatedDays,
    accruingDays,
    unknownDays,
    futureDays,
    minFraction,
    maxFraction,
    likelyFraction,
    strike,
    latest: days.at(-1) ?? null,
    days,
  };
}
