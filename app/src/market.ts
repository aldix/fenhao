/**
 * Price and FX sources.
 *
 *   twse / tpex -- official Taiwan listings (OpenAPI, open government data).
 *                  Always on. They also publish the Chinese company name, which
 *                  is how holdings imported with no symbol are resolved.
 *   yahoo       -- US and HK equities, plus FX pairs.        Unofficial, opt-in.
 *   ft          -- offshore fund NAVs from FT tearsheets.    Unofficial, opt-in.
 *                  AceMoney fund symbols are already FT-shaped (`<ISIN>:USD`).
 *
 * Unofficial sources are off unless `FENHAO_UNOFFICIAL_QUOTES` names them; see
 * sources.ts. Their fetchers check that before making any request.
 *
 * Requests carry the runtime's default headers plus an `Accept` for the content
 * type expected. No source here needs anything else to answer a plain request.
 */
import { t } from './i18n/index.js';
import { errorText, fetchInTime, isTimeout, requireSource } from './sources.js';

const JSON_HEADERS: Record<string, string> = { Accept: 'application/json' };

/** Headers for the HTML pages (FT tearsheets, public.com bond pages). */
export const PAGE_HEADERS: Record<string, string> = {
  Accept: 'text/html,application/xhtml+xml',
};

/**
 * A dropped connection gets a short wait, not the caller's throttle schedule.
 *
 * The schedules the callers pass in are sized for 429, where the server is
 * telling you to go away for a while and anything under ten seconds is wasted.
 * A cut-off stream is the opposite: nobody asked for a pause, the socket just
 * died. Measured on TPEx -- one attempt threw, the immediate next five all
 * returned the full 4.2 MB.
 *
 * Keeping the two apart also bounds the bad case. With the network off every one
 * of the 45 symbols throws, and on the throttle schedule that is 13 s of
 * sleeping each: about twelve minutes of a refresh doing nothing.
 */
const DROP_BACKOFF = [500, 2000];

/**
 * The one retry loop, shared by the JSON and HTML fetchers below.
 *
 * There are two ways a fetch fails, and until 2026-09-08 only one of them could
 * ever be retried.
 *
 * A bad HTTP status is a response that arrived: you can read the number and
 * decide. A *thrown* fetch is not. Undici raises `TypeError: terminated`
 * (cause `read ECONNRESET`) when the response stream is cut off mid-flight, and
 * that is the failure this app actually meets -- TPEx's daily quotes are 4.2 MB
 * against TWSE's 0.3 MB, and the big one gets hung up on. Measured: one attempt
 * threw, the next five in a row returned all 4,183,501 bytes.
 *
 * Both old loops were shaped so that exact failure escaped them:
 *   - `await fetch(...)` sat outside any try, so a thrown request left the
 *     function immediately no matter what `attempts` said;
 *   - `return res.json()` handed back the body promise **unawaited**, so a
 *     stream cut off while being read rejected in the caller, after the loop had
 *     already exited.
 * Reading the body inside the try is the whole fix. `attempts` now means what it
 * says.
 */
async function fetchWith<T>(
  url: string,
  read: (res: Response) => Promise<T>,
  attempts: number,
  headers: Record<string, string>,
  backoff: number[],
  retry404: boolean,
): Promise<T> {
  let lastError = '';
  for (let i = 0; i < attempts; i++) {
    let wait = backoff;
    try {
      const res = await fetchInTime(url, { headers });
      if (res.ok) return await read(res);
      lastError = `HTTP ${res.status}`;
      const retryable = res.status === 429 || res.status >= 500 || (retry404 && res.status === 404);
      if (!retryable) break;
    } catch (e) {
      // A throw here is a dropped connection, never a refusal -- always worth
      // another go. An abort is the exception: somebody asked us to stop.
      if (e instanceof Error && e.name === 'AbortError') throw e;
      // Nor is a host that let the whole time limit pass: asking again costs the same wait.
      if (isTimeout(e)) throw e;
      lastError = errorText(e);
      wait = DROP_BACKOFF;
    }
    // Math.min already keeps this in range; the `??` is only there because the
    // compiler cannot see that.
    if (i < attempts - 1) await sleep(wait[Math.min(i, wait.length - 1)] ?? 2000);
  }
  throw new Error(lastError);
}

/** A file from an official publisher, as bytes; a dropped connection or a 5xx gets one more try. */
export function fetchBytes(url: string, accept: string): Promise<Buffer> {
  return fetchWith(url, async (res) => Buffer.from(await res.arrayBuffer()), 2, { Accept: accept }, [2000], false);
}

/**
 * HTML sibling of `getJson`, so there is one retry policy rather than two.
 *
 * `retry404` exists for public.com only. A 404 is normally permanent and worth
 * failing fast on, which is why the shared loop breaks out on it -- but
 * public.com returns 404 when it is throttling, and the shape gives it away:
 * eight bonds requested in a row, the first one fine and the rest 404, all of
 * of them available again seconds later.
 */
export function fetchHtml(
  url: string,
  attempts = 1,
  headers = PAGE_HEADERS,
  retry404 = false,
): Promise<string> {
  // Backoff for the retryable statuses; a dropped stream uses DROP_BACKOFF.
  return fetchWith(url, (res) => res.text(), attempts, headers, [2000, 6000, 15000], retry404);
}

export type Board = 'TWSE' | 'TPEx';
export type Source = 'twse' | 'tpex' | 'yahoo' | 'ft' | 'manual';

export interface Listing {
  code: string;
  board: Board;
  name: string;
  /** Null when nobody traded it that day. */
  close: string | null;
  /** The table's session. Null when the row's close could not be read: then it says nothing about any day. */
  quoteDate: string | null;
}

export interface Quote {
  price: string;
  date: string;
  currency?: string;
  name?: string;
  /**
   * The session was still open when this was fetched, so `price` is not the
   * day's close. An evening refresh in Taiwan once stored a US stock's price seven
   * minutes after the US open as that day's close; the day's fall only showed up
   * after the weekend.
   */
  intraday?: boolean;
}

async function getJson(url: string, attempts = 1, headers = JSON_HEADERS): Promise<unknown> {
  try {
    // Rate limits (429) last minutes, not seconds, so this schedule is measured
    // in tens of seconds to be worth anything.
    return await fetchWith(url, (res) => res.json(), attempts, headers, [3000, 10000, 30000], false);
  } catch (e) {
    // The host, not the whole URL: 'terminated' on its own does not say who hung
    // up, and these failures are read in a one-line banner where a 90-character
    // openapi path pushes everything else off the end.
    throw new Error(`${errorText(e)} for ${new URL(url).host}`, isTimeout(e) ? { cause: e } : undefined);
  }
}

/** Minguo calendar `1150731` -> `2026-07-31`. */
export function rocToIso(d: string): string | null {
  const m = /^(\d{2,3})(\d{2})(\d{2})$/.exec(d.trim());
  if (!m) return null;
  return `${Number(m[1]) + 1911}-${m[2]}-${m[3]}`;
}

function cleanNumber(s: unknown): string | null {
  if (typeof s !== 'string' && typeof s !== 'number') return null;
  // A price: no sign, commas only between digits.
  const t = String(s).trim();
  if (!/^\d[\d,]*(\.\d+)?$/.test(t) || /,(?!\d{3})/.test(t) || !/[1-9]/.test(t)) return null;
  return t.replace(/,/g, '');
}

/**
 * A board row's close and session. Nobody traded it: TWSE leaves the field empty, TPEx
 * prints dashes. A field that is missing, zero or not a number is neither a price nor a quiet day.
 */
function boardClose(close: unknown, date: unknown): Pick<Listing, 'close' | 'quoteDate'> {
  const price = cleanNumber(close);
  const quiet = typeof close === 'string' && /^[\s-]*$/.test(close);
  return { close: price, quoteDate: price || quiet ? rocToIso(String(date ?? '')) : null };
}

/**
 * The rows that name a stock. A table without one dated price among them is a changed
 * format, not a day without trades, and must not touch what the last good one stored.
 */
function readable(all: Listing[], host: string): Listing[] {
  const rows = all.filter((r) => r.code && r.name);
  if (!rows.some((r) => r.close && r.quoteDate)) throw new Error(t('名錄裡讀不到任何收盤價（{host}）', { host }));
  return rows;
}

/**
 * Three attempts, not one. Both directories are a single large JSON body from a
 * government host, which is the shape that gets cut off mid-stream -- and until
 * the shared loop was fixed, `attempts` could not retry that anyway. TPEx is
 * 4.2 MB and is the one that actually drops; TWSE gets the same number because
 * there is no reason to think it never will.
 */
export async function fetchTwseListings(): Promise<Listing[]> {
  const rows = (await getJson(
    'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL',
    3,
  )) as Array<Record<string, string>>;
  return readable(rows.map((r) => ({
    code: (r.Code ?? '').trim(),
    board: 'TWSE' as const,
    name: (r.Name ?? '').trim(),
    ...boardClose(r.ClosingPrice, r.Date),
  })), 'openapi.twse.com.tw');
}

export async function fetchTpexListings(): Promise<Listing[]> {
  const rows = (await getJson(
    'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes',
    3,
  )) as Array<Record<string, string>>;
  return readable(rows.map((r) => ({
    code: (r.SecuritiesCompanyCode ?? '').trim(),
    board: 'TPEx' as const,
    name: (r.CompanyName ?? '').trim(),
    ...boardClose(r.Close, r.Date),
  })), 'www.tpex.org.tw');
}

export async function fetchYahoo(symbol: string): Promise<Quote> {
  const path = `/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
  let body: { chart?: { result?: Array<{ meta?: Record<string, unknown> }> } };
  requireSource('yahoo');
  try {
    body = (await getJson(`https://query1.finance.yahoo.com${path}`, 3)) as typeof body;
  } catch (e) {
    // The mirror is for a refusal or a dropped connection; a silent host is silent on both names.
    if (isTimeout(e)) throw e;
    body = (await getJson(`https://query2.finance.yahoo.com${path}`, 2)) as typeof body;
  }
  const meta = body.chart?.result?.[0]?.meta;
  const price = cleanNumber(meta?.regularMarketPrice as number | undefined);
  if (!meta || price === null) throw new Error(`no quote for ${symbol}`);
  const epoch = Number(meta.regularMarketTime ?? 0);
  const offset = Number(meta.gmtoffset ?? 0);
  const date = epoch
    ? new Date((epoch + offset) * 1000).toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const regular = (meta.currentTradingPeriod as { regular?: { start?: number; end?: number } } | undefined)?.regular;
  const nowSec = Date.now() / 1000;
  const intraday = !!(regular?.start && regular?.end && nowSec >= regular.start && nowSec < regular.end);
  return {
    price,
    date,
    currency: typeof meta.currency === 'string' ? meta.currency : undefined,
    name: typeof meta.longName === 'string' ? meta.longName : undefined,
    intraday,
  };
}

/**
 * FT publishes fund NAV in a labelled span pair:
 *   <span class="mod-ui-data-list__label" ...>Price (USD)</span>
 *   <span class="mod-ui-data-list__value">8.53</span>
 */
export async function fetchFt(symbol: string): Promise<Quote> {
  requireSource('ft');
  const url = `https://markets.ft.com/data/funds/tearsheet/summary?s=${encodeURIComponent(symbol)}`;
  // A dropped connection ("fetch failed", no HTTP status) has been seen on a few funds
  // per run; one slower retry is enough. HTTP errors are not retried.
  let res: Response;
  try {
    res = await fetchInTime(url, { headers: PAGE_HEADERS });
  } catch (e) {
    if (isTimeout(e)) throw e;
    await new Promise((r) => setTimeout(r, 5000));
    res = await fetchInTime(url, { headers: PAGE_HEADERS });
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${symbol}`);
  const html = await res.text();
  const m = /Price\s*\(([A-Z]{3})\)<\/span>\s*<span class="mod-ui-data-list__value">([\d.,]+)</.exec(html);
  const price = m ? cleanNumber(m[2]) : null;
  if (!price) throw new Error(`no NAV on FT tearsheet for ${symbol}`);
  const asOf = /As of ([A-Z][a-z]{2} \d{1,2} \d{4})/.exec(html);
  const date = asOf ? new Date(`${asOf[1]} UTC`).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
  const title = /<title>(.*?),\s*[^,]*summary<\/title>/s.exec(html);
  return { price, date, currency: m?.[1], name: title?.[1]?.trim() };
}

/** Rate for 1 unit of `base` expressed in `quote`, via Yahoo's FX pairs (opt-in). */
export async function fetchFx(base: string, quote: string): Promise<Quote> {
  if (base === quote) return { price: '1', date: new Date().toISOString().slice(0, 10) };
  requireSource('yahoo');
  const symbol = base === 'USD' ? `${quote}=X` : `${base}${quote}=X`;
  return fetchYahoo(symbol);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
