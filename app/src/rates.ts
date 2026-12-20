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
 *   estimated  -- 10Y Treasury (the US Treasury's own par yield curve, official
 *                 and complete) plus the swap spread measured on the days where
 *                 both are known.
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
import { fetchBytes } from './market.js';
import { fetchInTime, isInventedSeries, requireSource, errorText } from './sources.js';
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
  const res = await fetchInTime('https://www.bluegamma.io/usd-swap-rates/10-year-sofr-swap-rate', {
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

const TREASURY_CSV = 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv';
/** The par yield curve starts here; an earlier year is a 404. */
const TREASURY_FIRST_YEAR = 1990;

/**
 * The 10-year column of the Treasury's par yield curve CSV for one year, newest day first:
 * `Date,"1 Mo",...,"10 Yr",...` then `12/15/2026,4.30,...`. The columns have changed
 * over the years, so the header says which one it is. A holiday has no row.
 *
 * A row that does not fit the header rejects the file: with one cell missing, the next
 * maturity's yield would be read as the 10-year one.
 */
export function parseTreasuryCsv(text: string, year: number, today: string): RatePoint[] {
  const cells = (row: string) => row.split(',').map((c) => c.trim().replace(/^"(.*)"$/, '$1').trim());
  const [first, ...rows] = text.trim().split(/\r?\n/);
  const head = cells(first!);
  const col = head.indexOf('10 Yr');
  if (head[0] !== 'Date' || col < 0 || new Set(head).size !== head.length) throw new Error(t('美國財政部的 CSV 裡沒有 10 年期欄位'));
  const out = new Map<string, D.Dec>();
  for (const row of rows) {
    const bad = () => new Error(t('美國財政部的 CSV 有讀不懂的資料列：{row}', { row: row.slice(0, 40) }));
    const c = cells(row);
    const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(c[0]!);
    if (c.length !== head.length || !d) throw bad();
    const date = iso(Number(d[3]), Number(d[1]) - 1, Number(d[2]));
    if (date !== `${d[3]}-${d[1]}-${d[2]}` || Number(d[3]) !== year || date > today) throw bad();
    // Published without this maturity (2002 to 2006 had no 30-year, for one).
    if (c[col] === '' || c[col] === 'N/A') continue;
    if (!/^-?\d+(\.\d+)?$/.test(c[col]!)) throw bad();
    const rate = D.div(D.parse(c[col]!), D.parse('100'));
    if (out.has(date) && out.get(date) !== rate) throw bad();
    out.set(date, rate);
  }
  return [...out].map(([date, rate]) => ({ date, rate })).sort((a, b) => (a.date < b.date ? -1 : 1));
}

/**
 * 10Y constant-maturity Treasury, daily from `from` on, from the Treasury itself (the
 * Fed's DGS10 series is this column). One request per calendar year.
 */
export async function fetchTreasury10Y(from: string, today = new Date().toISOString().slice(0, 10)): Promise<RatePoint[]> {
  const out: RatePoint[] = [];
  const thisYear = Number(today.slice(0, 4));
  const newYear = today.slice(5) <= '01-07';
  for (let y = Math.max(TREASURY_FIRST_YEAR, Number(from.slice(0, 4))); y <= thisYear; y++) {
    const url = `${TREASURY_CSV}/${y}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${y}&page&_format=csv`;
    try {
      const points = parseTreasuryCsv((await fetchBytes(url, 'text/csv')).toString('utf8'), y, today);
      if (!points.length && !(y === thisYear && newYear)) throw new Error(t('美國財政部的 CSV 沒有 {year} 年的資料', { year: y }));
      out.push(...points);
    } catch (e) {
      // A year has no file until its first trading day is published.
      if (y === thisYear && newYear && errorText(e) === 'HTTP 404') continue;
      throw e;
    }
  }
  return out.filter((p) => p.date >= from);
}

export interface RateRefreshResult {
  observed: number;
  estimated: number;
  spread: D.Dec | null;
  latest: RatePoint | null;
  /** Set when bluegamma could not be read and stored rates were used instead. */
  swapError?: string;
  /** Set when days are missing and the Treasury series that would estimate them could not be read. */
  treasuryError?: string;
  /** The Treasury series was read, so the days still missing are ones it does not have. */
  treasuryRead?: boolean;
  /** The series is the demo ledger's invented one: nothing was fetched or written. */
  invented?: boolean;
}

/**
 * How many days the swap spread is measured on: the newest stored observations that have
 * a Treasury rate. Taken from the ledger, never from today's answer, so a run that has
 * to retry the Treasury arrives at the same estimates as one that got both at once.
 */
const SPREAD_DAYS = 10;

/** Median, so one bad print cannot move the spread. */
function median(xs: D.Dec[]): D.Dec {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : D.div(s[mid - 1]! + s[mid]!, D.parse('2'));
}

const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);

/** Closed for one day, by no rule: Hurricane Sandy, and a day of mourning. */
const ONE_OFF_CLOSURES = ['2012-10-30', '2018-12-05'];

/**
 * Weekdays without a Treasury rate: none is missing on them. Checked against every
 * 10-year rate the Treasury published from 2005 to 2026-12-14, with no difference. (Columbus
 * Day 2010 has a row in its file, and no 10-year rate in it.)
 */
export function bondHolidays(y: number): Set<string> {
  const dow = (m: number, d: number) => new Date(Date.UTC(y, m, d)).getUTCDay();
  // On a Sunday, kept on Monday. On a Saturday, only Independence Day and Christmas close the Friday.
  const fixed = (m: number, d: number, friday = false) => iso(y, m, d + (dow(m, d) === 0 ? 1 : friday && dow(m, d) === 6 ? -1 : 0));
  const nth = (m: number, weekday: number, n: number) => iso(y, m, 1 + ((weekday - dow(m, 1) + 7) % 7) + 7 * (n - 1));
  const lastMonday = (m: number) => iso(y, m + 1, -((new Date(Date.UTC(y, m + 1, 0)).getUTCDay() + 6) % 7));
  // Easter Sunday (Gregorian, anonymous algorithm); Good Friday is two days before.
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const k = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
  const goodFriday = iso(y, Math.floor(k / 31) - 1, (k % 31) + 1 - 2);
  const out = new Set([
    fixed(0, 1), nth(0, 1, 3), nth(1, 1, 3), lastMonday(4), fixed(6, 4, true),
    nth(8, 1, 1), nth(9, 1, 2), fixed(10, 11), nth(10, 4, 4), fixed(11, 25, true),
    ...ONE_OFF_CLOSURES.filter((d) => d.startsWith(`${y}-`)),
  ]);
  // The first Friday of April is the jobs report, and the market opens for it.
  if (goodFriday < iso(y, 3, 1) || goodFriday > iso(y, 3, 7)) out.add(goodFriday);
  if (y >= 2022) out.add(fixed(5, 19));
  return out;
}

/**
 * Earliest date any live accrual period needs, so the backfill covers exactly
 * what the coupon calculation will ask for.
 */
function accrualStart(db: DB): string | null {
  return (
    db
      .prepare(
        `SELECT MIN(date) AS d FROM (
           SELECT first_coupon_date AS date FROM structured_products WHERE kind = 'range_accrual'
           UNION SELECT MIN(date) FROM reference_rates WHERE series = ?)`,
      )
      .get(SOFR_CMS_10Y) as { d: string | null }
  ).d;
}

/**
 * Market days that have no rate, observed or estimated. The last two days are left
 * out: neither source has published them yet.
 */
export function missingDays(db: DB, start = accrualStart(db)): string[] {
  if (!start) return [];
  const have = new Set((db.prepare('SELECT date FROM reference_rates WHERE series = ?').all(SOFR_CMS_10Y) as Array<{ date: string }>).map((r) => r.date));
  const out: string[] = [];
  const end = Date.now() - 2 * 86400_000;
  for (let t = Date.parse(start); t <= end; t += 86400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6 && !have.has(d) && !bondHolidays(Number(d.slice(0, 4))).has(d)) out.push(d);
  }
  return out;
}

/**
 * Store observed rates, then fill the gap behind them from Treasuries.
 *
 * An observed value always wins; an estimate only ever overwrites another
 * estimate. So once bluegamma has been polled for long enough, the estimates
 * age out on their own and nothing has to be cleaned up.
 *
 * `skip` names what a run minutes ago already read (refresh.ts): the swap rates then
 * come from the ledger, and the Treasury is not asked for days it did not have.
 */
export async function refreshReferenceRates(
  db: DB,
  from?: string,
  skip: { swap?: boolean; treasury?: boolean } = {},
): Promise<RateRefreshResult> {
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
  // What previous runs stored: same series, same source column, just not fetched today.
  const remembered = (): RatePoint[] =>
    (
      db
        .prepare(
          `SELECT date, rate FROM reference_rates
            WHERE series = ? AND source NOT LIKE 'estimated%' ORDER BY date`,
        )
        .all(SOFR_CMS_10Y) as Array<{ date: string; rate: string }>
    ).map((r) => ({ date: r.date, rate: D.parse(r.rate) }));
  let swap: RatePoint[] = [];
  let swapError: string | undefined;
  let observed = 0;
  try {
    if (skip.swap) swap = remembered();
    else {
      swap = await fetchSofrSwap10Y();
      observed = swap.length;
      db.transaction(() => {
        for (const p of swap) put.run(SOFR_CMS_10Y, p.date, D.toString(p.rate, 6), 'bluegamma');
      })();
    }
  } catch (e) {
    swapError = errorText(e);
    swap = remembered();
    if (!swap.length) throw e;
  }

  const start = from ?? accrualStart(db) ?? swap[0]!.date;

  // Treasuries are only there to fill days without a rate. Asking for them on
  // every refresh made a ledger with nothing missing wait on a second host.
  const latest = swap.at(-1) ?? null;
  if (skip.treasury || !missingDays(db, start).length) return { observed, estimated: 0, spread: null, latest, swapError };
  let treasury: RatePoint[];
  try {
    treasury = await fetchTreasury10Y(start);
  } catch (e) {
    // The observed rates above are stored; what is missing stays missing, and is said so.
    return { observed, estimated: 0, spread: null, latest, swapError, treasuryError: errorText(e) };
  }
  const tsy = new Map(treasury.map((p) => [p.date, p.rate]));
  const spreads = remembered()
    .filter((p) => tsy.has(p.date))
    .slice(-SPREAD_DAYS)
    .map((p) => p.rate - tsy.get(p.date)!);
  if (!spreads.length) {
    const treasuryError = t('公債利率和參考利率沒有共同的日期，缺漏日無法推估');
    return { observed, estimated: 0, spread: null, latest, swapError, treasuryError };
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
  const label = `estimated:UST10Y${spread < 0n ? '' : '+'}${D.toString(D.mul(spread, D.parse('10000')), 1)}bp`;
  db.transaction(() => {
    for (const p of treasury) {
      if (p.date < start || observedDates.has(p.date)) continue;
      put.run(SOFR_CMS_10Y, p.date, D.toString(p.rate + spread, 6), label);
      estimated++;
    }
  })();

  // observed counts what was fetched today, so a fallback run reports 0 observed
  // rather than claiming it re-read ten days it only remembered.
  return { observed, estimated, spread, latest, swapError, treasuryRead: true };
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
  /** Resolved days (observed or estimated) on which the rate was above the strike. */
  nonAccruingDays: number;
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

/**
 * The last day a fixing still speaks for: its own, or the Sunday when only weekend days
 * follow it. No fixing is ever published for those, so none is missing. A weekday
 * without one is missing, and so is every day after it, until a rate arrives.
 */
function fixingReaches(date: string): string {
  let reach = date;
  for (;;) {
    const next = new Date(Date.parse(reach) + 86400_000);
    if (next.getUTCDay() !== 0 && next.getUTCDay() !== 6) return reach;
    reach = next.toISOString().slice(0, 10);
  }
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

/** A range accrual's coupon this period: floor (resolved days only), ceiling (every unresolved day accrues), and the measured hit rate. */
export interface AccrualCoupon {
  min: D.Dec;
  max: D.Dec;
  /**
   * The cap scaled by the share of resolved days that accrued; null when no
   * day of the period is resolved yet -- there is no hit rate to scale by,
   * and the ceiling is not an estimate.
   */
  likely: D.Dec | null;
  /** Elapsed days of the period with no fixing to carry: the range is wider than it needs to be until the rates arrive. */
  missingFixings: number;
}

/** The coupon range for `cap` (the full period coupon) given an accrual. The 區間計息 page, the income forecast and the MCP tool all read it here. */
export function accrualCoupon(cap: D.Dec, a: Accrual): AccrualCoupon {
  const resolved = a.observedDays + a.estimatedDays;
  return {
    min: D.mul(cap, a.minFraction),
    max: D.mul(cap, a.maxFraction),
    likely: resolved ? D.mul(cap, a.likelyFraction) : null,
    missingFixings: a.unknownDays,
  };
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
  const knownTo = rows.length ? fixingReaches(rows.at(-1)!.date) : null;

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
    // Past the last published fixing (and the weekend after it) there is nothing to carry.
    if (!carried || (knownTo !== null && date > knownTo)) {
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
    nonAccruingDays: observedDays + estimatedDays - accruingDays,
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
