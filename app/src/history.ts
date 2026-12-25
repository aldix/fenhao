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
import { disabledReason, errorText, fetchInTime, requireSource, sourceEnabled } from './sources.js';
import type { RunLog } from './runlog.js';
import type { RefreshResult } from './refresh.js';
import { structuredRisk } from './risk.js';
import { baseCurrency } from './base-currency.js';
import { ledgerCurrencies, refreshH10Fx } from './h10.js';
import { t } from './i18n/index.js';

export interface Series {
  date: string;
  close: string;
}

/** Before the earliest ledger this was built for; a little earlier gives the curve a clean run-up. */
export const HISTORY_FROM = Date.UTC(2009, 0, 1) / 1000;

/** Yahoo carries Taiwan's listings too, under .TW / .TWO. */
const yahooSymbol = (s: { symbol: string; source: string }): string =>
  s.source === 'twse' ? `${s.symbol}.TW` : s.source === 'tpex' ? `${s.symbol}.TWO` : s.symbol;

/** Yahoo sends the history's closes as 32-bit floats: 95.42 arrives as 95.41999816894531. The shortest decimal that is the same one. */
function fromFloat32(n: number): string {
  for (let digits = 1; digits <= 9; digits++) {
    const short = Number(n.toPrecision(digits));
    if (Math.fround(short) === n) return String(short);
  }
  return String(n);
}

/**
 * Daily bars from Yahoo: one per session that is over, with null where it has no close for it.
 *
 * Explicit period1/period2 rather than `range=max`: with `range=max` Yahoo
 * silently downsamples to monthly (a few hundred points for three decades of 2330.TW), while
 * the same request bounded by epochs returns thousands of daily points.
 */
async function fetchYahooBars(symbol: string, from: number): Promise<Array<{ date: string; close: string | null }>> {
  const to = Math.floor(Date.now() / 1000);
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=1d&period1=${Math.floor(from)}&period2=${to}`;
  requireSource('yahoo');
  const res = await fetchInTime(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${symbol}`);
  const body = (await res.json()) as {
    chart?: {
      result?: Array<{
        timestamp?: number[];
        meta?: { gmtoffset?: number; currentTradingPeriod?: { regular?: { start: number; end: number } } };
        indicators?: { quote?: Array<{ close?: Array<number | null> }> };
      }>;
    };
  };
  const r = body.chart?.result?.[0];
  const ts = r?.timestamp ?? [];
  const close = r?.indicators?.quote?.[0]?.close ?? [];
  const offset = Number(r?.meta?.gmtoffset ?? 0);
  // The bar of a session still open holds the latest price.
  const session = r?.meta?.currentTradingPeriod?.regular;
  const over = session && to < session.end ? session.start : Infinity;
  return ts.flatMap((at, i) => {
    const c = close[i];
    return at < over ? [{ date: new Date((at + offset) * 1000).toISOString().slice(0, 10), close: Number.isFinite(c) && c! > 0 ? fromFloat32(c!) : null }] : [];
  });
}

/** Daily close series from Yahoo. */
export async function fetchYahooHistory(symbol: string, from = HISTORY_FROM): Promise<Series[]> {
  return (await fetchYahooBars(symbol, from)).filter((b): b is Series => b.close !== null);
}

/**
 * The closes without which it cannot be told whether an underlying of a note in
 * force has locked (missingCloses in structured.ts). A refresh stores the newest
 * price only, so a day nobody ran one is a gap, and so is a day whose only refresh
 * found the market open. One request per underlying that has gaps, and only those
 * days are written. A day the answer goes past without a session was a holiday:
 * the log keeps it, and it does not count as missing again.
 */
export async function fillUnderlyingCloses(db: DB, log: RunLog): Promise<RefreshResult['failed']> {
  const failed: RefreshResult['failed'] = [];
  if (!sourceEnabled('yahoo')) return failed;
  const missing = new Map<number, Set<string>>();
  for (const u of structuredRisk(db).notes.flatMap((n) => n.underlyings))
    // With no close after them, the last of those days may not be over yet where it trades.
    if (u.securityId !== null && u.observedTo && u.missingCloses.length)
      missing.set(u.securityId, new Set([...(missing.get(u.securityId) ?? []), ...u.missingCloses]));
  const quoted = db.prepare(
    `SELECT name, quote_symbol AS symbol, quote_source AS source FROM securities
      WHERE id = ? AND auto_quote = 1 AND quote_source IN ('yahoo', 'twse', 'tpex')`,
  );
  const put = db.prepare(
    `INSERT INTO security_prices (security_id, date, price, source) VALUES (?, ?, ?, 'yahoo-history')
     ON CONFLICT(security_id, date) DO UPDATE SET price = excluded.price, source = excluded.source, note = NULL`,
  );
  for (const [id, gaps] of missing) {
    const s = quoted.get(id) as { name: string; symbol: string; source: string } | undefined;
    if (!s) continue;
    const days = [...gaps].sort();
    const subject = `closes:${id}`;
    // Asked for minutes ago, from this day or an earlier one: what is missing still, Yahoo does not have.
    const then = JSON.parse(log.recent('yahoo', subject)?.detail ?? '[]') as string[];
    if (then[0] === s.symbol && then[1]! <= days[0]!) {
      log.reuse();
      continue;
    }
    const symbol = yahooSymbol(s);
    try {
      // From a few sessions before: what lies outside the answer is not known to be a holiday.
      const bars = await fetchYahooBars(symbol, Date.parse(days[0]!) / 1000 - 10 * 86400);
      const closes = new Map(bars.map((b) => [b.date, b.close]));
      const holidays = days.filter((d) => !closes.has(d) && bars.length && bars[0]!.date < d && d < bars.at(-1)!.date);
      db.transaction(() => {
        for (const d of days) if (closes.get(d)) put.run(id, d, closes.get(d));
        log.ok('yahoo', subject, JSON.stringify([s.symbol, days[0], ...holidays]));
      })();
    } catch (e) {
      const error = errorText(e);
      failed.push({ name: t('{name} 缺的收盤價', { name: s.name }), source: 'yahoo', symbol, error });
      log.fail('yahoo', subject, error);
    }
    await sleep(900);
  }
  return failed;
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
  // official source: H.10 from the ledger's first entry on (h10.ts).
  if (!sourceEnabled('yahoo')) {
    const r = await refreshH10Fx(db, ledgerCurrencies(db));
    // i18n-ignore (terminal)
    if (verbose) for (const p of r.pairs) console.log(`  ✓ ${p.currency}/${baseCurrency(db)}  ${p.points} 點（${p.source}）`);
    return {
      fxPairs: r.pairs.map((p) => ({ currency: p.currency, points: p.points })),
      securities: [],
      failed: [
        ...r.failed.map((f) => ({ subject: `FX ${f.currency}`, error: f.error })),
        ...r.unsupported.map((c) => ({ subject: `FX ${c}`, error: t('聯準會 H.10 沒有這個幣別') })),
      ],
      disabled: t('{reason}；匯率改用聯準會 H.10 回補', { reason: disabledReason('yahoo') }),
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
    const symbol = yahooSymbol(s);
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
      const msg = errorText(e);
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
  const series = await fetchYahooHistory(yahooSymbol({ symbol: s.symbol, source: s.source }));
  const put = db.prepare(
    `INSERT INTO security_prices (security_id, date, price, source) VALUES (?, ?, ?, 'yahoo-history')
     ON CONFLICT(security_id, date) DO NOTHING`,
  );
  db.transaction(() => {
    for (const p of series) put.run(securityId, p.date, p.close);
  })();
  return series.length;
}
