/**
 * Official FX rates: the Federal Reserve's H.10 daily series, via FRED.
 *
 * Yahoo (unofficial, opt-in) used to be the only FX source, so a default install
 * showed every foreign balance as unconverted. H.10 is published by the Board of
 * Governors as open data and FRED serves each series as a plain CSV with no API
 * key -- the same `fredgraph.csv` endpoint `rates.ts` already reads DGS10 from.
 *
 * Every H.10 series is quoted against USD, in one of two directions:
 *
 *   per-usd   DEXTAUS = TWD per 1 USD, DEXJPUS = JPY per 1 USD, ...
 *   usd-per   DEXUSEU = USD per 1 EUR, DEXUSUK = USD per 1 GBP, ...
 *
 * A rate X -> BASE is crossed through USD on the same date:
 *
 *   BASE per X = (BASE per USD) / (X per USD)      (X per USD = 1 / (USD per X))
 *
 * Only dates on which both legs were published produce a rate. A holiday is a
 * missing row, not a zero: lookups take the last known rate at or before a date
 * (fxTable / rateLookup), the same as for every other source.
 *
 * H.10 lags. It is released weekly (Mondays) for the previous week, so the
 * newest rate is typically 4-10 days old. The rate date is stored and shown
 * wherever the rate is; the dashboard flags it when it gets old.
 *
 * Precedence, decided per row in `fx_rates`:
 *   - FRED never overwrites a row from another source (yahoo, yahoo-history,
 *     demo, manual). It does overwrite its own rows, because H.10 is revised.
 *   - Yahoo, when enabled, overwrites anything for the same date: it is the
 *     fresher close, and keeping its behaviour unchanged was the point.
 *   - In `refresh`, FRED is the FX source when Yahoo is off (the default), and
 *     the fallback for any currency Yahoo failed on when Yahoo is on.
 *
 * Provenance: `source` is `fred:<series>` for USD itself and
 * `fred:<base series>/<currency series>` for a cross, so every stored rate says
 * which published numbers it came from.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { baseCurrency } from './base-currency.js';
import { N_, t } from './i18n/index.js';

export type Direction = 'per-usd' | 'usd-per';

/**
 * H.10 daily series by currency. Discontinued series (VEF, the pre-euro
 * currencies) are left out: an old rate would be read as a current one.
 */
export const FRED_FX: Record<string, { series: string; direction: Direction }> = {
  TWD: { series: 'DEXTAUS', direction: 'per-usd' },
  JPY: { series: 'DEXJPUS', direction: 'per-usd' },
  CNY: { series: 'DEXCHUS', direction: 'per-usd' },
  HKD: { series: 'DEXHKUS', direction: 'per-usd' },
  SGD: { series: 'DEXSIUS', direction: 'per-usd' },
  KRW: { series: 'DEXKOUS', direction: 'per-usd' },
  CAD: { series: 'DEXCAUS', direction: 'per-usd' },
  CHF: { series: 'DEXSZUS', direction: 'per-usd' },
  INR: { series: 'DEXINUS', direction: 'per-usd' },
  THB: { series: 'DEXTHUS', direction: 'per-usd' },
  MYR: { series: 'DEXMAUS', direction: 'per-usd' },
  SEK: { series: 'DEXSDUS', direction: 'per-usd' },
  NOK: { series: 'DEXNOUS', direction: 'per-usd' },
  DKK: { series: 'DEXDNUS', direction: 'per-usd' },
  MXN: { series: 'DEXMXUS', direction: 'per-usd' },
  BRL: { series: 'DEXBZUS', direction: 'per-usd' },
  ZAR: { series: 'DEXSFUS', direction: 'per-usd' },
  LKR: { series: 'DEXSLUS', direction: 'per-usd' },
  EUR: { series: 'DEXUSEU', direction: 'usd-per' },
  GBP: { series: 'DEXUSUK', direction: 'usd-per' },
  AUD: { series: 'DEXUSAL', direction: 'usd-per' },
  NZD: { series: 'DEXUSNZ', direction: 'usd-per' },
};

/** Whether FRED can price `currency` into `base` (the ledger's base currency) at all. */
export function fredCovers(currency: string, base: string): boolean {
  if (currency === base) return true;
  const legOk = (c: string) => c === 'USD' || c in FRED_FX;
  return legOk(currency) && legOk(base);
}

/** A translation key: show it with t(FRED_LABEL). */
export const FRED_LABEL = N_('FRED（美國聯準會 H.10）');

/** How old an H.10 rate normally gets before the next weekly release. */
export const FRED_NORMAL_LAG_DAYS = 10;

export interface Observation {
  date: string;
  value: D.Dec;
}

/**
 * Parse a fredgraph.csv body: a header (`observation_date,<ID>` or
 * `DATE,<ID>`), then one row per business day. FRED writes `.` -- or, in
 * multi-series downloads, an empty cell -- for a day with no observation;
 * both are skipped, never read as zero.
 */
export function parseFredCsv(text: string): Observation[] {
  const out: Observation[] = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    const [date, value] = line.trim().split(',');
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (!value || value === '.' || !/^\d+(\.\d+)?$/.test(value)) continue;
    const v = D.parse(value);
    if (v === D.ZERO) continue;
    out.push({ date, value: v });
  }
  return out;
}

/**
 * One series from `from` on. One request per series: with several ids in one
 * request FRED applies `cosd` to the first series only and returns the others
 * from 1971 (checked against the live endpoint, 2026-11).
 */
export async function fetchFredSeries(series: string, from?: string): Promise<Observation[]> {
  const url =
    `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(series)}` +
    (from ? `&cosd=${encodeURIComponent(from)}` : '');
  const res = await fetch(url, { headers: { Accept: 'text/csv' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from FRED (${series})`);
  return parseFredCsv(await res.text());
}

/** X per USD on each date, from one series in its own direction. */
function perUsd(c: string, obs: Observation[]): Map<string, D.Dec> {
  const dir = FRED_FX[c]!.direction;
  const one = D.parse('1');
  return new Map(obs.map((o) => [o.date, dir === 'per-usd' ? o.value : D.div(one, o.value)]));
}

export interface FredFxResult {
  pairs: Array<{ currency: string; points: number; latest: { date: string; rate: string } | null; previous: string | null; source: string }>;
  failed: Array<{ currency: string; error: string }>;
  /** Currencies H.10 does not publish: they still need another source. */
  unsupported: string[];
}

const DAY = 86400_000;
const shift = (date: string, days: number) => new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);

/**
 * Where each fetch starts: two weeks before the last FRED rate already stored
 * for that currency (H.10 revisions land within days), or the ledger's first
 * transaction when there is none, so the first run also fills the history the
 * net-worth curve needs. `from` overrides both.
 */
function startFor(db: DB, currency: string, from?: string): string {
  if (from) return from;
  const last = db
    .prepare(`SELECT MAX(date) AS d FROM fx_rates WHERE base = ? AND quote = ? AND source LIKE 'fred:%'`)
    .get(currency, baseCurrency(db)) as { d: string | null };
  if (last.d) return shift(last.d, -14);
  const first = db.prepare('SELECT MIN(date) AS d FROM transactions WHERE bill_id IS NULL').get() as { d: string | null };
  return first.d ? shift(first.d, -31) : shift(new Date().toISOString().slice(0, 10), -366);
}

/**
 * Fetch and store X -> BASE for each currency H.10 covers.
 *
 * Series are fetched once each (BASE's own series anchors every cross), and a
 * failure on one currency does not stop the others. Rows from other sources are
 * never overwritten; see the module comment.
 */
export async function refreshFredFx(
  db: DB,
  currencies: string[],
  opts: { from?: string; pause?: number } = {},
): Promise<FredFxResult> {
  const base = baseCurrency(db);
  const result: FredFxResult = { pairs: [], failed: [], unsupported: [] };
  const wanted = [...new Set(currencies)].filter((c) => c !== base);
  const covered = wanted.filter((c) => fredCovers(c, base));
  result.unsupported = wanted.filter((c) => !fredCovers(c, base));
  if (!covered.length) return result;

  const put = db.prepare(
    `INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(date, base, quote) DO UPDATE SET rate = excluded.rate, source = excluded.source
      WHERE fx_rates.source LIKE 'fred:%'`,
  );
  const prev = db.prepare(
    'SELECT rate FROM fx_rates WHERE base = ? AND quote = ? AND date < ? ORDER BY date DESC LIMIT 1',
  );
  const pause = opts.pause ?? 300;
  const cache = new Map<string, Promise<Observation[]>>();
  const series = async (c: string, from: string): Promise<Map<string, D.Dec>> => {
    const id = FRED_FX[c]!.series;
    const key = `${id}@${from}`;
    let p = cache.get(key);
    if (!p) {
      if (cache.size && pause) await new Promise((r) => setTimeout(r, pause));
      p = fetchFredSeries(id, from);
      cache.set(key, p);
    }
    return perUsd(c, await p);
  };

  // One start date for the anchor: the earliest any currency needs.
  const starts = new Map(covered.map((c) => [c, startFor(db, c, opts.from)]));
  const anchorFrom = [...starts.values()].sort()[0]!;
  let basePerUsd: Map<string, D.Dec> | null = null;
  if (base !== 'USD') {
    try {
      basePerUsd = await series(base, anchorFrom);
      if (!basePerUsd.size) throw new Error(t('FRED {series} 沒有資料', { series: FRED_FX[base]!.series }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      for (const c of covered) result.failed.push({ currency: c, error: msg });
      return result;
    }
  }

  for (const c of covered) {
    try {
      const from = starts.get(c)!;
      const rates: Array<[string, D.Dec]> = [];
      let source: string;
      if (c === 'USD') {
        source = `fred:${FRED_FX[base]!.series}`;
        for (const [d, v] of basePerUsd!) if (d >= from) rates.push([d, v]);
      } else {
        const xPerUsd = await series(c, from);
        if (base === 'USD') {
          source = `fred:${FRED_FX[c]!.series}`;
          for (const [d, v] of xPerUsd) rates.push([d, D.div(D.parse('1'), v)]);
        } else {
          source = `fred:${FRED_FX[base]!.series}/${FRED_FX[c]!.series}`;
          for (const [d, x] of xPerUsd) {
            const b = basePerUsd!.get(d);
            if (b) rates.push([d, D.div(b, x)]);
          }
        }
      }
      rates.sort((a, b) => (a[0] < b[0] ? -1 : 1));
      const last = rates.at(-1);
      const was = last ? (prev.get(c, base, last[0]) as { rate: string } | undefined) : undefined;
      db.transaction(() => {
        for (const [d, r] of rates) put.run(d, c, base, D.toString(r, 6), source);
      })();
      result.pairs.push({
        currency: c,
        points: rates.length,
        latest: last ? { date: last[0], rate: D.toString(last[1], 6) } : null,
        previous: was?.rate ?? null,
        source,
      });
    } catch (e) {
      result.failed.push({ currency: c, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return result;
}

/** Currencies that carry value somewhere in the ledger, other than the base. */
export function ledgerCurrencies(db: DB): string[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT currency AS c FROM accounts
         UNION SELECT DISTINCT currency FROM securities
         UNION SELECT DISTINCT currency FROM loans ORDER BY 1`,
      )
      .all() as Array<{ c: string }>
  )
    .map((r) => r.c)
    .filter((c) => c !== baseCurrency(db));
}
