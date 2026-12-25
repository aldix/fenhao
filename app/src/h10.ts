/**
 * Official FX rates: the Federal Reserve Board's H.10 daily series, from the file
 * the Board puts on its release page (public domain, no API key).
 *
 * FRED used to carry them here. On 2026-12-14 it stopped answering Node, and its
 * terms do not allow its content to be kept in a database, which is what a ledger
 * does. The figures are the same: FRED republishes this file. The Board's other
 * download (the Data Download Program's CSV) closes on 2027-07-01; this file stays.
 *
 * Every H.10 series is quoted against USD, in one of two directions:
 *
 *   per-usd   RXI_N.B.TA = TWD per 1 USD, RXI_N.B.JA = JPY per 1 USD, ...
 *   usd-per   RXI$US_N.B.EU = USD per 1 EUR, RXI$US_N.B.UK = USD per 1 GBP, ...
 *
 * A rate X -> BASE is crossed through USD on the same date:
 *
 *   BASE per X = (BASE per USD) / (X per USD)      (X per USD = 1 / (USD per X))
 *
 * Only dates on which both legs were published produce a rate. A holiday has no
 * rate (the file says so with a status and a -9999), and no rate is not a zero:
 * lookups take the last known rate at or before a date (fxTable / rateLookup), the
 * same as for every other source.
 *
 * H.10 lags. It is released weekly (Mondays) for the previous week, so the
 * newest rate is typically 4-10 days old. The rate date is stored and shown
 * wherever the rate is; the dashboard flags it when it gets old.
 *
 * Precedence, decided per row in `fx_rates`:
 *   - H.10 never overwrites a row from another source (yahoo, yahoo-history,
 *     demo, manual). It does overwrite its own rows, because H.10 is revised.
 *   - A row FRED supplied (`fred:...`, before 2026-12) is the same published
 *     figure. It keeps its source unless the Board has since revised it.
 *   - Yahoo, when enabled, overwrites anything for the same date: it is the
 *     fresher close, and keeping its behaviour unchanged was the point.
 *   - In `refresh`, H.10 is the FX source when Yahoo is off (the default), and
 *     the fallback for any currency Yahoo failed on when Yahoo is on.
 *
 * Provenance: `source` is `h10:<series>` for USD itself and
 * `h10:<base series>/<currency series>` for a cross, so every stored rate says
 * which published numbers it came from.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { baseCurrency } from './base-currency.js';
import { fetchBytes } from './market.js';
import { errorText } from './sources.js';
import { unzipEntry } from './unzip.js';
import { N_, t } from './i18n/index.js';
import { ledgerToday } from './today.js';

export type Direction = 'per-usd' | 'usd-per';

/**
 * H.10 daily series by currency. Left out: the bolivar, redenominated several times,
 * so its old rates are in other units. The file's own FX attribute is not used to
 * find a series: it calls the rand ZAL.
 */
export const H10_FX: Record<string, { series: string; direction: Direction }> = {
  TWD: { series: 'RXI_N.B.TA', direction: 'per-usd' },
  JPY: { series: 'RXI_N.B.JA', direction: 'per-usd' },
  CNY: { series: 'RXI_N.B.CH', direction: 'per-usd' },
  HKD: { series: 'RXI_N.B.HK', direction: 'per-usd' },
  SGD: { series: 'RXI_N.B.SI', direction: 'per-usd' },
  KRW: { series: 'RXI_N.B.KO', direction: 'per-usd' },
  CAD: { series: 'RXI_N.B.CA', direction: 'per-usd' },
  CHF: { series: 'RXI_N.B.SZ', direction: 'per-usd' },
  INR: { series: 'RXI_N.B.IN', direction: 'per-usd' },
  THB: { series: 'RXI_N.B.TH', direction: 'per-usd' },
  MYR: { series: 'RXI_N.B.MA', direction: 'per-usd' },
  SEK: { series: 'RXI_N.B.SD', direction: 'per-usd' },
  NOK: { series: 'RXI_N.B.NO', direction: 'per-usd' },
  DKK: { series: 'RXI_N.B.DN', direction: 'per-usd' },
  MXN: { series: 'RXI_N.B.MX', direction: 'per-usd' },
  BRL: { series: 'RXI_N.B.BZ', direction: 'per-usd' },
  ZAR: { series: 'RXI_N.B.SF', direction: 'per-usd' },
  LKR: { series: 'RXI_N.B.SL', direction: 'per-usd' },
  EUR: { series: 'RXI$US_N.B.EU', direction: 'usd-per' },
  GBP: { series: 'RXI$US_N.B.UK', direction: 'usd-per' },
  AUD: { series: 'RXI$US_N.B.AL', direction: 'usd-per' },
  NZD: { series: 'RXI$US_N.B.NZ', direction: 'usd-per' },
};

/** Whether H.10 can price `currency` into `base` (the ledger's base currency) at all. */
export function h10Covers(currency: string, base: string): boolean {
  if (currency === base) return true;
  const legOk = (c: string) => c === 'USD' || c in H10_FX;
  return legOk(currency) && legOk(base);
}

/** A translation key: show it with t(H10_LABEL). */
export const H10_LABEL = N_('聯準會 H.10');

/** A stored rate that came from H.10, directly or through FRED as it did before 2026-12. */
export const isH10 = (source: string): boolean => /^(h10|fred):/.test(source);

export interface Observation {
  date: string;
  value: D.Dec;
}

export const H10_URL = 'https://www.federalreserve.gov/releases/h10/data/FRB_h10_xml.zip';
const H10_FILE = 'H10_data.xml';
/** The file is 24 MB in 2026 and grows by a few hundred KB a year. */
const H10_MAX_BYTES = 200 * 1024 * 1024;

const attribute = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];

/** A day that exists: `2026-02-30` parses as a date in JavaScript and is none. */
const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(Date.parse(d)).toISOString().slice(0, 10) === d;

/**
 * The named daily series out of the Board's SDMX file. A series the file does not
 * have is missing from the result. Only observations with status A (normal) count:
 * a holiday is there too, as status ND with the value -9999.
 *
 * Anything that leaves open which series a number belongs to is an error for the whole
 * file: one lost closing tag would file yen under Taiwan dollars, with a valid checksum.
 */
export function parseH10(xml: string, series: Iterable<string>): Map<string, Observation[]> {
  const broken = (what: string) => new Error(t('H.10 檔案內容不對（{what}）', { what }));
  const root = /^\s*(?:<\?xml[^>]*\?>\s*)?<([\w:]+)[\s>]/.exec(xml)?.[1];
  if (!root || !xml.trimEnd().endsWith(`</${root}>`)) throw new Error(t('H.10 檔案不完整'));
  // The tags are read without an XML parser, which would skip these; the file has none.
  if (/<!--|<!\[CDATA\[/.test(xml)) throw broken('<!');
  const wanted = new Set(series);
  const out = new Map<string, Observation[]>();
  // Walked as a flat list of opening and closing tags, so one cannot be missed between two others.
  let open: { id: string; from: number } | null = null;
  for (const m of xml.matchAll(/<(\/?)(?:\w+:)?Series\b([^>]*)>/g)) {
    if (m[1]) {
      if (!open) throw broken('Series');
      if (wanted.has(open.id)) out.set(open.id, observations(xml.slice(open.from, m.index), open.id));
      open = null;
      continue;
    }
    const id = attribute(m[2]!, 'SERIES_NAME') ?? '';
    if (open) throw broken(open.id || 'Series');
    if (wanted.has(id) && out.has(id)) throw broken(id);
    if (!m[2]!.endsWith('/')) open = { id, from: m.index + m[0].length };
    else if (wanted.has(id)) out.set(id, []);
  }
  if (open) throw new Error(t('H.10 檔案不完整'));
  return out;

  function observations(body: string, id: string): Observation[] {
    const byDate = new Map<string, D.Dec>();
    for (const [, tag] of body.matchAll(/<(?:\w+:)?Obs\b([^>]*)>/g)) {
      if (attribute(tag!, 'OBS_STATUS') !== 'A') continue;
      const date = attribute(tag!, 'TIME_PERIOD') ?? '';
      const value = attribute(tag!, 'OBS_VALUE') ?? '';
      if (!isDay(date) || !/^\d+(\.\d+)?$/.test(value)) throw broken(`${id} ${date}`);
      const v = D.parse(value);
      if (v === D.ZERO || (byDate.has(date) && byDate.get(date) !== v)) throw broken(`${id} ${date}`);
      byDate.set(date, v);
    }
    return [...byDate].map(([date, value]) => ({ date, value }));
  }
}

/** Every series comes in the one file, with its whole history (TWD from 1983). */
export async function fetchH10(series: Iterable<string>): Promise<Map<string, Observation[]>> {
  // The server picks by Accept and has nothing to offer for plain application/zip.
  const zip = await fetchBytes(H10_URL, 'application/x-zip-compressed');
  return parseH10(unzipEntry(zip, H10_FILE, H10_MAX_BYTES).toString('utf8'), series);
}

/**
 * BASE per X from the two published numbers, each in its own direction, as stored: six
 * places, rounded once. Both products come first and one division last. Inverting a leg
 * on its own rounds it (1400 won per dollar at 1.1005 dollars per euro came out as
 * 1540.699999), and so does rounding to nine places on the way to six.
 */
function cross(base: string, baseValue: D.Dec, x: string, xValue: D.Dec): string {
  let num = D.parse('1');
  let den = D.parse('1');
  if (base !== 'USD') {
    if (H10_FX[base]!.direction === 'per-usd') num = baseValue;
    else den = baseValue;
  }
  if (x !== 'USD') {
    if (H10_FX[x]!.direction === 'per-usd') den = D.mul(den, xValue);
    else num = D.mul(num, xValue);
  }
  // Half-up on positive numbers; the two share their scale, so it cancels out.
  const millionths = (2n * num * 1_000_000n + den) / (2n * den);
  return D.toString(millionths * 1000n, 6);
}

/**
 * The same rate by the arithmetic that stored the `fred:` rows: each leg turned into X per
 * USD at nine places, then divided. Only for telling a revision from a rounding.
 */
function crossAsStoredBefore(base: string, baseValue: D.Dec, x: string, xValue: D.Dec): string {
  const perUsd = (c: string, v: D.Dec) => (c === 'USD' || H10_FX[c]!.direction === 'per-usd' ? v : D.div(D.parse('1'), v));
  return D.toString(x === 'USD' ? perUsd(base, baseValue) : D.div(perUsd(base, baseValue), perUsd(x, xValue)), 6);
}

export interface H10FxResult {
  /**
   * `points` counts the rates written. `latest` is what the ledger holds for the newest
   * H.10 date, with that row's own source: another source's rate for the day stands.
   */
  pairs: Array<{ currency: string; points: number; latest: { date: string; rate: string; source: string }; previous: string | null; source: string }>;
  failed: Array<{ currency: string; error: string }>;
  /** Currencies H.10 does not publish: they still need another source. */
  unsupported: string[];
}

const DAY = 86400_000;
const shift = (date: string, days: number) => new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);

/** How far back a refresh looks for revisions. November 2026 was published wrong and corrected on 12-08. */
const REVISION_DAYS = 60;

/**
 * The first date to store: REVISION_DAYS before the last H.10 rate already there for
 * that currency, or the ledger's first transaction when there is none, so the first
 * run also fills the history the net-worth curve needs. `from` overrides both.
 */
function startFor(db: DB, currency: string, from?: string): string {
  if (from) return from;
  const last = db
    .prepare(`SELECT MAX(date) AS d FROM fx_rates WHERE base = ? AND quote = ? AND (source LIKE 'h10:%' OR source LIKE 'fred:%')`)
    .get(currency, baseCurrency(db)) as { d: string | null };
  if (last.d) return shift(last.d, -REVISION_DAYS);
  const first = db.prepare('SELECT MIN(date) AS d FROM transactions WHERE bill_id IS NULL').get() as { d: string | null };
  return first.d ? shift(first.d, -31) : shift(ledgerToday(), -366);
}

/**
 * Fetch the file and store X -> BASE for each currency H.10 covers.
 *
 * A currency whose series is missing does not stop the others; without the file, or
 * BASE's own series (it anchors every cross), they all fail. Rows from other sources
 * are never overwritten; see the module comment.
 */
export async function refreshH10Fx(db: DB, currencies: string[], opts: { from?: string } = {}): Promise<H10FxResult> {
  const base = baseCurrency(db);
  const result: H10FxResult = { pairs: [], failed: [], unsupported: [] };
  const wanted = [...new Set(currencies)].filter((c) => c !== base);
  const covered = wanted.filter((c) => h10Covers(c, base));
  result.unsupported = wanted.filter((c) => !h10Covers(c, base));
  if (!covered.length) return result;

  const put = db.prepare(
    `INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(date, base, quote) DO UPDATE SET rate = excluded.rate, source = excluded.source`,
  );
  const held = db.prepare('SELECT date, rate, source FROM fx_rates WHERE base = ? AND quote = ? AND date >= ?');
  const prev = db.prepare(
    'SELECT rate FROM fx_rates WHERE base = ? AND quote = ? AND date < ? ORDER BY date DESC LIMIT 1',
  );

  const idOf = (c: string) => H10_FX[c]!.series;
  const USD_LEG = D.parse('1');
  let seriesOf: (c: string) => Map<string, D.Dec>;
  let baseLeg: Map<string, D.Dec> | null = null;
  try {
    const file = await fetchH10([base, ...covered].filter((c) => c !== 'USD').map(idOf));
    seriesOf = (c) => {
      const obs = file.get(idOf(c));
      if (!obs?.length) throw new Error(t('H.10 檔案裡沒有 {series} 的資料', { series: idOf(c) }));
      return new Map(obs.map((o) => [o.date, o.value]));
    };
    if (base !== 'USD') baseLeg = seriesOf(base);
  } catch (e) {
    const msg = errorText(e);
    for (const c of covered) result.failed.push({ currency: c, error: msg });
    return result;
  }

  for (const c of covered) {
    try {
      const from = startFor(db, c, opts.from);
      const source = `h10:${[base, c].filter((x) => x !== 'USD').map(idOf).join('/')}`;
      const leg = c === 'USD' ? null : seriesOf(c);
      const rates: Array<{ date: string; rate: string; before: string }> = [];
      for (const date of [...(leg ?? baseLeg!).keys()].filter((d) => d >= from).sort()) {
        const b = baseLeg ? baseLeg.get(date) : USD_LEG;
        if (!b) continue;
        const x = leg ? leg.get(date)! : USD_LEG;
        const rate = cross(base, b, c, x);
        // Too small for six places. Zero would say the currency is worth nothing.
        if (D.parse(rate) === D.ZERO) throw new Error(t('{pair} 在 {date} 的匯率小到無法儲存', { pair: `${c}/${base}`, date }));
        rates.push({ date, rate, before: crossAsStoredBefore(base, b, c, x) });
      }
      const last = rates.at(-1)?.date;
      if (!last) throw new Error(t('沒有可用的匯率（{source}）', { source }));
      // Read, decided and written under one write lock: a rate Yahoo or the user stores
      // from another process meanwhile is either seen here or written after this.
      const stored = db.transaction(() => {
        const rows = new Map((held.all(c, base, from) as Array<{ date: string; rate: string; source: string }>).map((r) => [r.date, r]));
        let points = 0;
        for (const { date, rate, before } of rates) {
          const row = rows.get(date);
          const same = (r: string) => D.parse(row!.rate) === D.parse(r);
          const write = !row
            ? true
            : row.source.startsWith('h10:')
              ? row.rate !== rate || row.source !== source
              : // A figure FRED supplied stands until the Board publishes another one.
                row.source.startsWith('fred:') && !same(rate) && !same(before);
          if (!write) continue;
          put.run(date, c, base, rate, source);
          rows.set(date, { date, rate, source });
          points++;
        }
        // After writing, so a movement is measured from the revised figure too.
        const was = prev.get(c, base, last) as { rate: string } | undefined;
        const now = rows.get(last)!;
        return { points, latest: { date: last, rate: now.rate, source: now.source }, previous: was?.rate ?? null };
      }).immediate();
      result.pairs.push({ currency: c, ...stored, source });
    } catch (e) {
      result.failed.push({ currency: c, error: errorText(e) });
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
