/**
 * Backfill daily history for FX and quotes.
 *
 * AceMoney kept only the current rate per currency pair, so valuing a 2012
 * USD balance at today's rate would silently mix seventeen years of currency
 * moves into the net-worth curve. Yahoo's chart endpoint (an unofficial source,
 * opt-in via FENHAO_UNOFFICIAL_QUOTES=yahoo) serves the whole
 * series in one call, which is also why the daily refresh and this backfill are
 * separate code paths: refresh wants one number, this wants the lot.
 *
 * FX is fetched as USD -> X for every currency, then crossed through USD to get
 * X -> base (the ledger's base currency, `base-currency.ts`). Cross pairs like HKDTWD=X exist but their history is patchy;
 * USD-based pairs go back decades and always resolve.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { sleep } from './market.js';
import { disabledReason, requireSource, sourceEnabled } from './sources.js';
import { baseCurrency } from './base-currency.js';
import { ledgerCurrencies, refreshFredFx } from './fred.js';
import { t } from './i18n/index.js';

export interface Series {
  date: string;
  close: string;
}

/** Before the earliest ledger this was built for; a little earlier gives the curve a clean run-up. */
export const HISTORY_FROM = Date.UTC(2009, 0, 1) / 1000;

/**
 * Daily close series from Yahoo.
 *
 * Explicit period1/period2 rather than `range=max`: with `range=max` Yahoo
 * silently downsamples to monthly (a few hundred points for three decades of 2330.TW), while
 * the same request bounded by epochs returns thousands of daily points.
 */
export async function fetchYahooHistory(symbol: string, from = HISTORY_FROM): Promise<Series[]> {
  const to = Math.floor(Date.now() / 1000);
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=1d&period1=${Math.floor(from)}&period2=${to}`;
  requireSource('yahoo');
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${symbol}`);
  const body = (await res.json()) as {
    chart?: {
      result?: Array<{
        timestamp?: number[];
        meta?: { gmtoffset?: number };
        indicators?: { quote?: Array<{ close?: Array<number | null> }> };
      }>;
    };
  };
  const r = body.chart?.result?.[0];
  const ts = r?.timestamp ?? [];
  const close = r?.indicators?.quote?.[0]?.close ?? [];
  const offset = Number(r?.meta?.gmtoffset ?? 0);
  const out: Series[] = [];
  for (let i = 0; i < ts.length; i++) {
    const c = close[i];
    if (c === null || c === undefined || !Number.isFinite(c) || c <= 0) continue;
    out.push({ date: new Date((ts[i]! + offset) * 1000).toISOString().slice(0, 10), close: String(c) });
  }
  return out;
}

export interface BackfillResult {
  fxPairs: Array<{ currency: string; points: number }>;
  securities: Array<{ name: string; points: number }>;
  failed: Array<{ subject: string; error: string }>;
  /** Set when Yahoo, the only history source, is not enabled: nothing was fetched. */
  disabled?: string;
}

export async function backfillFx(db: DB, verbose = false): Promise<BackfillResult['fxPairs']> {
  const BASE = baseCurrency(db);
  const currencies = (
    db
      .prepare(
        `SELECT DISTINCT currency AS c FROM accounts WHERE is_closed = 0
         UNION SELECT DISTINCT currency FROM securities
         UNION SELECT DISTINCT currency FROM loans`,
      )
      .all() as Array<{ c: string }>
  )
    .map((r) => r.c)
    .filter((c) => c !== BASE);

  // USD -> base anchors every cross. With a USD base there is nothing to
  // fetch: the anchor is 1 on every date.
  const usdBase = BASE === 'USD';
  const usdToBase = new Map<string, D.Dec>();
  if (!usdBase) {
    for (const p of await fetchYahooHistory(`${BASE}=X`)) usdToBase.set(p.date, D.parse(p.close));
    await sleep(900);
  }

  const put = db.prepare(
    `INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, ?, ?, ?, 'yahoo-history')
     ON CONFLICT(date, base, quote) DO NOTHING`,
  );
  const out: BackfillResult['fxPairs'] = [];

  // The base's own series is the USD row; store it directly.
  if (!usdBase) {
    db.transaction(() => {
      for (const [date, rate] of usdToBase) put.run(date, 'USD', BASE, D.toString(rate, 6));
    })();
    out.push({ currency: 'USD', points: usdToBase.size });
    if (verbose) console.log(`  ✓ USD/${BASE}  ${usdToBase.size} 點`); // i18n-ignore: terminal
  }

  for (const c of currencies) {
    if (c === 'USD') continue;
    const series = await fetchYahooHistory(`${c}=X`);
    await sleep(900);
    let n = 0;
    db.transaction(() => {
      for (const p of series) {
        const anchor = usdBase ? D.parse('1') : usdToBase.get(p.date);
        const usdToC = D.parse(p.close);
        if (!anchor || usdToC === D.ZERO) continue;
        put.run(p.date, c, BASE, D.toString(D.div(anchor, usdToC), 6));
        n++;
      }
    })();
    out.push({ currency: c, points: n });
    if (verbose) console.log(`  ✓ ${c}/${BASE}  ${n} 點`); // i18n-ignore: terminal
  }
  return out;
}

export async function backfillPrices(db: DB, verbose = false): Promise<BackfillResult> {
  // Without Yahoo there is no price history, but FX history still has an
  // official source: H.10 from the ledger's first entry on (fred.ts).
  if (!sourceEnabled('yahoo')) {
    const r = await refreshFredFx(db, ledgerCurrencies(db));
    // i18n-ignore (terminal)
    if (verbose) for (const p of r.pairs) console.log(`  ✓ ${p.currency}/${baseCurrency(db)}  ${p.points} 點（${p.source}）`);
    return {
      fxPairs: r.pairs.map((p) => ({ currency: p.currency, points: p.points })),
      securities: [],
      failed: [
        ...r.failed.map((f) => ({ subject: `FX ${f.currency}`, error: f.error })),
        ...r.unsupported.map((c) => ({ subject: `FX ${c}`, error: t('FRED H.10 沒有這個幣別') })),
      ],
      disabled: t('{reason}；匯率改用 FRED H.10 回補', { reason: disabledReason('yahoo') }),
    };
  }
  const fxPairs = await backfillFx(db, verbose);
  const failed: BackfillResult['failed'] = [];
  const securities: BackfillResult['securities'] = [];

  // Yahoo carries daily history for TW listings too, under .TW / .TWO. The bulk
  // board feed is better for the daily refresh but only ever serves today.
  const rows = db
    .prepare(
      `SELECT s.id, s.name, s.quote_symbol AS symbol, s.quote_source AS source
         FROM securities s
        WHERE s.quote_symbol IS NOT NULL AND s.quote_source != 'manual'
          AND (EXISTS (SELECT 1 FROM trades t WHERE t.security_id = s.id)
               OR EXISTS (SELECT 1 FROM structured_underlyings u WHERE u.symbol = s.quote_symbol))
        ORDER BY s.id`,
    )
    .all() as Array<{ id: number; name: string; symbol: string; source: string }>;

  const put = db.prepare(
    `INSERT INTO security_prices (security_id, date, price, source) VALUES (?, ?, ?, ?)
     ON CONFLICT(security_id, date) DO NOTHING`,
  );

  for (const s of rows) {
    // FT has no machine-readable history; those securities keep whatever
    // AceMoney recorded.
    if (s.source === 'ft') continue;
    const symbol = s.source === 'twse' ? `${s.symbol}.TW` : s.source === 'tpex' ? `${s.symbol}.TWO` : s.symbol;
    try {
      const series = await fetchYahooHistory(symbol);
      let n = 0;
      db.transaction(() => {
        for (const p of series) {
          put.run(s.id, p.date, p.close, 'yahoo-history');
          n++;
        }
      })();
      securities.push({ name: s.name, points: n });
      if (verbose) console.log(`  ✓ ${s.name.slice(0, 24).padEnd(26)} ${symbol.padEnd(12)} ${n} 點`); // i18n-ignore: terminal
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      failed.push({ subject: `${s.name} (${symbol})`, error: msg });
      if (verbose) console.log(`  ✗ ${s.name.slice(0, 24).padEnd(26)} ${symbol.padEnd(12)} ${msg}`);
    }
    await sleep(900);
  }

  return { fxPairs, securities, failed };
}

/**
 * Daily history for one security -- what a newly bought stock needs for its
 * chart. `backfillPrices` re-walks every security and FX pair, which is minutes
 * of paced requests; a broker import only ever adds one or two names.
 */
export async function backfillSecurity(db: DB, securityId: number): Promise<number> {
  const s = db
    .prepare('SELECT quote_symbol AS symbol, quote_source AS source FROM securities WHERE id = ?')
    .get(securityId) as { symbol: string | null; source: string } | undefined;
  if (!s?.symbol || s.source === 'ft' || s.source === 'manual' || !sourceEnabled('yahoo')) return 0;
  const symbol = s.source === 'twse' ? `${s.symbol}.TW` : s.source === 'tpex' ? `${s.symbol}.TWO` : s.symbol;
  const series = await fetchYahooHistory(symbol);
  const put = db.prepare(
    `INSERT INTO security_prices (security_id, date, price, source) VALUES (?, ?, ?, 'yahoo-history')
     ON CONFLICT(security_id, date) DO NOTHING`,
  );
  db.transaction(() => {
    for (const p of series) put.run(securityId, p.date, p.close);
  })();
  return series.length;
}
