/**
 * Pull fresh quotes for every auto-priced security, plus FX for every currency
 * actually held. Taiwan listings come from one bulk call each, so the 40-odd TW
 * holdings cost two requests, not forty.
 */
import { createHash } from 'node:crypto';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { open, openLegacy, setMeta } from './db.js';
import { refreshBondPrices } from './bonds.js';
import { fillUnderlyingCloses } from './history.js';
import { fetchFt, fetchFx, fetchYahoo, sleep } from './market.js';
import { refreshDividendsAll } from './dividends.js';
import { fxTable, netWorthFrom } from './networth.js';
import { summarizeChange, type ChangeSummary } from './movers.js';
import { missingDays, refreshReferenceRates } from './rates.js';
import { INTRADAY, runLog } from './runlog.js';
import { H10_LABEL, h10Covers, refreshH10Fx } from './h10.js';
import { refreshListings } from './seed.js';
import { disabledFeedFor, isSourceDisabled, sourceEnabled, UNOFFICIAL_SOURCES, type UnofficialSource, errorText } from './sources.js';
import { baseCurrency } from './base-currency.js';
import { listSep, t, tn } from './i18n/index.js';

export interface RefreshResult {
  listings: number;
  quoted: number;
  skipped: number;
  /** Items fetched successfully a few minutes ago and left as they are (runlog.ts). */
  reused: number;
  /** Listed on their board but not traded that day: the last close stands. `date` is that close's. */
  untraded: Array<{ name: string; symbol: string; date: string | null }>;
  failed: Array<{ name: string; source: string; symbol: string | null; error: string }>;
  fx: number;
  /** The base currency every FX quote below is into. */
  baseCurrency: string;
  /**
   * What actually came back, so the banner can show it rather than just a count.
   * `previous` is the last close we held *before* this one, which is what makes
   * the list worth reading -- a column of numbers says nothing, a column of
   * moves says which holding did something today.
   */
  quotes: Array<{
    name: string;
    symbol: string;
    source: string;
    currency: string;
    price: string;
    date: string;
    previous: string | null;
    intraday?: boolean;
  }>;
  /** `source` is 'yahoo' or an `h10:...` series id (see h10.ts). */
  fxQuotes: Array<{ currency: string; rate: string; date: string; previous: string | null; source: string }>;
  /**
   * Set when a Taiwan board's bulk feed is behind the other one, or behind the
   * session date of the TAIEX itself (both boards can lag at once), with how many
   * holdings had to fall back to Yahoo. TWSE's OpenAPI can still be serving
   * Friday's close at 20:25 on Monday while TPEx has the same day's -- the
   * refresh looked successful and a TWSE holding stayed a day out of date.
   */
  lagging: Array<{ board: string; feedDate: string; expected: string; fellBack: number; yahooOff?: boolean }>;
  /**
   * What was not fetched because its source is an unofficial one that is not
   * enabled (FENHAO_UNOFFICIAL_QUOTES). Not failures: nothing was requested.
   * Those prices and rates stay at their last stored date.
   */
  disabled: Array<{ source: UnofficialSource; label: string; subjects: string[] }>;
  bonds: { updated: number; manual: number; failed: number };
  /** The change in net worth split into FX and per-market price moves. See movers.ts. */
  change: ChangeSummary;
  /**
   * Net worth either side of this run, so the banner can answer the question the
   * per-security list cannot: what did all of that add up to. Both computed with
   * the same asOf (today), so the only thing that moved between them is the
   * prices and rates this run wrote.
   *
   * Assets and liabilities are carried separately, not just the total: a bond
   * repriced downwards and a mortgage mark arriving are both "net worth fell",
   * and they are not the same event.
   */
  netWorth: {
    before: { assets: D.Dec; liabilities: D.Dec; total: D.Dec };
    after: { assets: D.Dec; liabilities: D.Dec; total: D.Dec };
    unconvertedBefore: number;
    unconvertedAfter: number;
  };
  /** `invented`: the demo ledger's made-up series, left alone on purpose. */
  rates: { observed: number; estimated: number; invented?: boolean } | null;
  dividends: { yahoo: number; announced: number } | null;
}

const SHARE_SIGN: Record<string, number> = {
  buy: 1,
  sell: -1,
  dividend: 0,
  add_shares: 1,
  remove_shares: -1,
};

/**
 * Securities with a non-zero share count -- the only ones worth quoting.
 *
 * Read from this app's own `trades`, not from the AceMoney file. The previous
 * version asked the legacy database and matched on `legacy_id`, which meant a
 * security created *here* had no legacy row, failed the filter, and was never
 * quoted. Stocks bought in the app landed with no price at all and the balance
 * sheet carried them at zero.
 *
 * AceMoney is retired, so the ledger in front of us is the authority on what is
 * held; it also carries every imported trade, so this is the same set for the
 * old holdings and a correct one for the new.
 */
function heldSecurityIds(db: DB): Set<number> {
  // Summed in decimal, like income.ts: a float sum of 9-dp share counts leaves
  // residues that an epsilon has to guess around.
  const qty = new Map<number, D.Dec>();
  for (const r of db
    .prepare('SELECT security_id AS sid, type, quantity FROM trades')
    .all() as Array<{ sid: number; type: string; quantity: string | null }>) {
    const sign = SHARE_SIGN[r.type] ?? 0;
    if (sign) qty.set(r.sid, (qty.get(r.sid) ?? D.ZERO) + BigInt(sign) * D.parse(r.quantity ?? '0'));
  }
  // Same cut-off as before (|q| > 1e-9, i.e. more than one unit at scale 9):
  // imported ledgers carry -2e-9 residues after a full redemption.
  return new Set([...qty].filter(([, q]) => (q < 0n ? -q : q) > 1n).map(([sid]) => sid));
}

/** `force` asks every source again, even for what arrived a few minutes ago. */
export async function refresh(opts: { verbose?: boolean; all?: boolean; force?: boolean } = {}): Promise<RefreshResult> {
  const db: DB = open();
  const failed: RefreshResult['failed'] = [];
  const disabled: RefreshResult['disabled'] = [];
  const skip = (source: UnofficialSource, subject: string) => {
    let d = disabled.find((x) => x.source === source);
    if (!d) disabled.push((d = { source, label: UNOFFICIAL_SOURCES[source].label, subjects: [] }));
    d.subjects.push(subject);
  };
  const yahooOn = sourceEnabled('yahoo');

  // Snapshot before a single price is written. Taken here rather than from the
  // curve because the curve is rebuilt from these same prices -- comparing it
  // with itself would always read as no change.
  const nwBefore = netWorthFrom(db);
  const fxBefore = fxTable(db);

  // Same reasoning as the bond stage below: TWSE and TPEx are two more hosts that
  // can hang up mid-response, and losing the whole refresh because the listings
  // directory did is out of proportion to what it feeds (a name lookup).
  //
  // refreshListings settles the two boards separately and reports which one
  // dropped, so this reports per board too. 「台股名錄：terminated」 named neither
  // the board nor the host, which made a routine dropped connection look like
  // the whole directory had gone.
  let listings = 0;
  const log = runLog(db, opts.force);
  const LISTINGS = 'listings';
  const boards = (['twse', 'tpex'] as const).filter((b) => !log.recent(b, LISTINGS));
  if (boards.length < 2) log.reuse();
  if (boards.length) try {
    const r = await refreshListings(db, boards.map((b) => (b === 'twse' ? 'TWSE' : 'TPEx')));
    listings = r.count;
    for (const source of boards) {
      const f = r.failed.find((x) => (x.board === 'TWSE' ? 'twse' : 'tpex') === source);
      if (!f) {
        log.ok(source, LISTINGS);
        continue;
      }
      log.fail(source, LISTINGS, f.error);
      failed.push({ name: t('台股名錄 {board}', { board: f.board }), source, symbol: null, error: f.error });
    }
  } catch (e) {
    failed.push({
      name: t('台股名錄'),
      source: 'twse/tpex',
      symbol: null,
      error: errorText(e),
    });
  }

  // The note tells a price from an open session from that day's close (underlyings in structured.ts).
  const putPrice = db.prepare(
    `INSERT INTO security_prices (security_id, date, price, source, note) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(security_id, date) DO UPDATE SET price = excluded.price, source = excluded.source, note = excluded.note`,
  );
  // Strictly earlier than the incoming date: refreshing twice in one day
  // overwrites the same row, and comparing a close against itself reads as
  // "nothing moved" on a day when plenty did.
  const prevPrice = db.prepare(
    'SELECT price FROM security_prices WHERE security_id = ? AND date < ? ORDER BY date DESC LIMIT 1',
  );
  const prevFx = db.prepare(
    'SELECT rate FROM fx_rates WHERE base = ? AND quote = ? AND date < ? ORDER BY date DESC LIMIT 1',
  );
  const quotes: RefreshResult['quotes'] = [];
  const fxQuotes: RefreshResult['fxQuotes'] = [];
  const untraded: RefreshResult['untraded'] = [];
  const priceOn = db.prepare('SELECT date, price FROM security_prices WHERE security_id = ? AND date = ?');
  const lastPrice = db.prepare('SELECT date, price FROM security_prices WHERE security_id = ? ORDER BY date DESC LIMIT 1');

  const all = db
    .prepare(
      `SELECT id, name, quote_symbol AS symbol, quote_source AS source, currency, legacy_id, auto_quote
         FROM securities WHERE auto_quote = 1 AND quote_symbol IS NOT NULL ORDER BY id`,
    )
    .all() as Array<{
    id: number;
    name: string;
    symbol: string;
    source: string;
    currency: string;
    legacy_id: number | null;
    auto_quote: number;
  }>;

  // Closed positions keep their history but need no new quotes -- and three of
  // them carry FT symbols that FT has since retired, so quoting them only
  // manufactures failures.
  // Structured-product underlyings are not held, but their prices decide
  // whether the note knocks out -- so they are quoted regardless.
  const underlyingSymbols = new Set(
    (db.prepare('SELECT DISTINCT symbol FROM structured_underlyings').all() as Array<{ symbol: string }>).map(
      (r) => r.symbol,
    ),
  );
  const held = opts.all ? null : heldSecurityIds(db);
  const securities = held
    ? all.filter((s) => held.has(s.id) || underlyingSymbols.has(s.symbol))
    : all;
  const skipped = all.length - securities.length;

  // The two boards trade on the same calendar, so the newer feed date is the
  // session both should be reporting. A board behind that is lagging, not
  // closed, and its holdings need a different source.
  const boardDates = db
    .prepare('SELECT board, MAX(quote_date) AS d FROM tw_listings GROUP BY board')
    .all() as Array<{ board: string; d: string | null }>;
  // Taiwan boards: one bulk table already fetched into tw_listings. Rows are never
  // removed, so one dated before its board's table is a stock the table no longer lists.
  interface BoardRow { board: string; close: string | null; date: string | null; current: boolean }
  const boardRows = new Map<string, BoardRow[]>();
  for (const r of db.prepare('SELECT code, board, close, quote_date FROM tw_listings').all() as Array<{
    code: string;
    board: string;
    close: string | null;
    quote_date: string | null;
  }>) {
    const current = !!r.quote_date && r.quote_date === boardDates.find((b) => b.board === r.board)?.d;
    boardRows.set(r.code, [...(boardRows.get(r.code) ?? []), { board: r.board, close: r.close, date: r.quote_date, current }]);
  }
  /** The security's own board first, unless only the other one still lists it (a stock that moved). */
  const boardRow = (source: string, code: string): BoardRow | undefined => {
    const own = source === 'twse' ? 'TWSE' : 'TPEx';
    const rank = (r: BoardRow) => (r.current ? 0 : 2) + (r.board === own ? 0 : 1);
    return [...(boardRows.get(code) ?? [])].sort((a, b) => rank(a) - rank(b))[0];
  };

  let expected = boardDates.reduce<string | null>((a, b) => (b.d && (!a || b.d > a) ? b.d : a), null);
  // Comparing the boards with each other misses the day both are behind: on
  // 2026-10-15 a 14:29 refresh found TWSE and TPEx still on 10-14, wrote
  // yesterday's closes without a word, and a day the market fell read as a
  // gain. The index's own session date settles what "today" is -- holidays
  // included, which a weekday check would get wrong. Only after the 13:30 close,
  // so an intraday price is never stored as the day's close.
  //
  // During the session the feeds still hold yesterday, and until 2026-10-30
  // that is what got written: an 11:35 refresh on a day 台股 fell showed no 台股
  // movement at all, while HK and US holdings moved on Yahoo's intraday prices.
  // So while ^TWII says the session is live, TW holdings take Yahoo's intraday
  // price too, flagged like the others, and the after-close refresh overwrites it.
  // Both of these need Yahoo; without it the official feeds stand as they are.
  const twNow = new Date(Date.now() + 8 * 3600_000).toISOString();
  let twLive = false;
  if (yahooOn && expected && twNow.slice(0, 10) > expected && twNow.slice(11, 16) >= '09:00') {
    try {
      const probe = await fetchYahoo('^TWII');
      if (probe.date > expected) {
        if (probe.intraday) twLive = true;
        else if (twNow.slice(11, 16) >= '13:30') expected = probe.date;
      }
    } catch {
      // No probe, no change: the feeds are still the best information there is.
    }
  }
  const lagging: RefreshResult['lagging'] = boardDates
    .filter((b) => b.d && expected && b.d < expected)
    .map((b) => ({ board: b.board, feedDate: b.d!, expected: expected!, fellBack: 0, yahooOff: !yahooOn || undefined }));

  let quoted = 0;
  for (const s of securities) {
    const off = disabledFeedFor({ quote_source: s.source, quote_symbol: s.symbol, auto_quote: s.auto_quote });
    if (off) {
      skip(off, s.name);
      continue;
    }
    const tw = s.source === 'twse' || s.source === 'tpex';
    const hit = tw ? boardRow(s.source, s.symbol) : undefined;
    const subject = String(s.id);
    const prior = log.recent(s.source, subject);
    const stored = lastPrice.get(s.id) as { date: string; price: string } | undefined;
    // What the answer rests on: the symbol and, for a board, the same row with no newer
    // session known since. Then what it wrote, which has to be what the ledger still says.
    const basis = [s.symbol, ...(tw ? [hit?.board, hit?.date, hit?.close, expected, yahooOn] : [])];
    const wrote = (p: { date: string; price: string } | undefined) => JSON.stringify([...basis, p?.date, p?.price]);
    const then = prior?.detail?.startsWith('[') ? (JSON.parse(prior.detail) as unknown[]).at(-2) : null;
    const still = typeof then === 'string' ? (priceOn.get(s.id, then) as { date: string; price: string } | undefined) : undefined;
    // An intraday price is never reused: the next refresh may be the one that has the
    // close. Nor is any board price while the session is open.
    if (still && prior!.detail === wrote(still) && !(tw && twLive)) {
      log.reuse();
      continue;
    }
    try {
      let price: string;
      let date: string;
      let intraday = false;
      let noTrade = false;
      let quietSettled = false;
      if (tw) {
        const unlisted = () => new Error(t('{symbol} 不在今日名錄（可能停牌或已下市）', { symbol: s.symbol }));
        if (!hit) throw unlisted();
        const close = hit.current && hit.close ? { price: hit.close, date: hit.date! } : null;
        const quiet = hit.current && !hit.close;
        // Bulk feed behind the session: Yahoo carries the same close under
        // .TW/.TWO and is authoritative enough to stand in for a day. It also has
        // the last trade of a stock nobody traded in the board's session.
        const behind = expected !== null && hit.date !== null && hit.date < expected;
        let q: { price: string; date: string; intraday?: boolean } | null = close;
        if (yahooOn && (twLive || behind || !close)) {
          try {
            q = await fetchYahoo(`${s.symbol}${hit.board === 'TWSE' ? '.TW' : '.TWO'}`);
          } catch (e) {
            // The board's own close is still worth having, under its own date. The
            // newer one is missing all the same, and the next refresh has to ask again.
            if (close) putPrice.run(s.id, close.date, close.price, s.source, null);
            throw e;
          } finally {
            await sleep(900);
          }
          const l = lagging.find((x) => x.board === hit.board);
          if (behind && !twLive && l) l.fellBack++;
          if (behind && !twLive && opts.verbose)
            // i18n-ignore (terminal)
            console.log(`  ↻ ${s.name.slice(0, 24).padEnd(26)} ${s.symbol.padEnd(10)} 名錄停在 ${hit.date}，改用 Yahoo ${q.price}`);
        }
        if (!hit.current && (!q || (expected && q.date < expected)))
          throw hit.date !== null ? unlisted() : new Error(t('{symbol} 在名錄裡的收盤價讀不出來', { symbol: s.symbol }));
        noTrade = quiet && (!q || q.date < hit.date!);
        // Without a trade, the blank itself has to be from the newest session.
        quietSettled = noTrade && !behind;
        if (noTrade) {
          // Never priced at all is a gap in the ledger, not a quiet day.
          if (!q && !stored) throw new Error(t('{symbol} 當天沒有成交，也沒有更早的收盤價', { symbol: s.symbol }));
          const newer = q && (!stored || q.date > stored.date || (q.date === stored.date && D.parse(q.price) !== D.parse(stored.price)));
          untraded.push({ name: s.name, symbol: s.symbol, date: newer ? q!.date : stored!.date });
          if (!newer) {
            log.ok(s.source, subject, quietSettled ? wrote(stored) : null);
            continue;
          }
        }
        ({ price, date, intraday = false } = q!);
      } else if (s.source === 'ft') {
        ({ price, date } = await fetchFt(s.symbol));
        // One request every 2-3 s to this host, as for public.com.
        await sleep(2000 + Math.random() * 1000);
      } else {
        ({ price, date, intraday = false } = await fetchYahoo(s.symbol));
        await sleep(900);
      }
      const was = prevPrice.get(s.id, date) as { price: string } | undefined;
      putPrice.run(s.id, date, price, s.source, intraday ? INTRADAY : null);
      // A board price older than the session it should be from is not settled: ask again.
      const settled = !tw || (noTrade ? quietSettled : !expected || date >= expected);
      log.ok(s.source, subject, intraday ? INTRADAY : settled ? wrote({ date, price }) : null);
      quotes.push({
        name: s.name, symbol: s.symbol, source: s.source, currency: s.currency,
        price, date, previous: was?.price ?? null, intraday,
      });
      quoted++;
      if (opts.verbose && !(s.source === 'twse' || s.source === 'tpex') )
        console.log(`  ✓ ${s.name.slice(0, 26).padEnd(28)} ${s.symbol.padEnd(16)} ${price}`);
      else if (opts.verbose && date === expected)
        console.log(`  ✓ ${s.name.slice(0, 26).padEnd(28)} ${s.symbol.padEnd(16)} ${price}`);
    } catch (e) {
      const msg = errorText(e);
      failed.push({ name: s.name, source: s.source, symbol: s.symbol, error: msg });
      log.fail(s.source, subject, msg);
      if (opts.verbose) console.log(`  ✗ ${s.name.slice(0, 26).padEnd(28)} ${s.symbol.padEnd(16)} ${msg}`);
    }
  }
  // After the last closes: what is missing before them now stays missing.
  failed.push(...(await fillUnderlyingCloses(db, log)));

  // Every currency that carries value, not just the ones on securities: the
  // a bond denominated in a currency no security uses can sit on a plain cash
  // account, so
  // a securities-only sweep silently valued it at zero.
  //
  // Closed accounts count too. This used to filter them out, which was the same
  // `is_closed = 0` that kept them off the balance sheet -- and once the balance
  // sheet started valuing them (it should: a closed account can still hold a small
  // foreign-currency balance), the page had a balance in a currency nothing ever fetched a rate
  // for. One filter in two places is one place too many.
  const currencies = [
    ...new Set([
      ...(db.prepare('SELECT DISTINCT currency AS c FROM securities').all() as Array<{ c: string }>).map((r) => r.c),
      ...(db.prepare('SELECT DISTINCT currency AS c FROM accounts').all() as Array<{ c: string }>).map((r) => r.c),
    ]),
  ];
  // Yahoo's close wins over anything stored for the same date, and the row says
  // so: this used to update the rate alone, which left a Yahoo number labelled
  // with whatever source had written that date first.
  const putFx = db.prepare(
    `INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, ?, ?, ?, 'yahoo')
     ON CONFLICT(date, base, quote) DO UPDATE SET rate = excluded.rate, source = excluded.source`,
  );
  let fx = 0;
  // Official H.10 rates (h10.ts) are the default; Yahoo, when enabled, keeps
  // its old role and H.10 only stands in for a currency it failed on.
  const viaH10: string[] = [];
  const BASE_CURRENCY = baseCurrency(db);
  // A currency trades round the clock, so every Yahoo rate is "intraday" and there is
  // no close to wait for: unlike a share price, a rate minutes old is reused.
  const pair = (c: string) => `fx:${c}/${BASE_CURRENCY}`;
  const anyFx = db.prepare('SELECT 1 FROM fx_rates WHERE base = ? AND quote = ? LIMIT 1');
  for (const c of currencies) {
    if (c === BASE_CURRENCY) continue;
    if (log.recent(yahooOn ? 'yahoo' : 'h10', pair(c)) && anyFx.get(c, BASE_CURRENCY)) {
      log.reuse();
      continue;
    }
    if (!yahooOn) {
      if (h10Covers(c, BASE_CURRENCY)) viaH10.push(c);
      else skip('yahoo', t('匯率 {pair}（{h10} 沒有這個幣別）', { pair: `${c}/${BASE_CURRENCY}`, h10: t(H10_LABEL) }));
      continue;
    }
    try {
      const q = await fetchFx(c, BASE_CURRENCY);
      const was = prevFx.get(c, BASE_CURRENCY, q.date) as { rate: string } | undefined;
      putFx.run(q.date, c, BASE_CURRENCY, q.price);
      fxQuotes.push({ currency: c, rate: q.price, date: q.date, previous: was?.rate ?? null, source: 'yahoo' });
      log.ok('yahoo', pair(c));
      fx++;
      if (opts.verbose) console.log(`  ✓ FX ${c}/${BASE_CURRENCY} ${q.price}`);
      await sleep(900);
    } catch (e) {
      const msg = errorText(e);
      failed.push({ name: `FX ${c}/${BASE_CURRENCY}`, source: 'yahoo', symbol: null, error: msg });
      log.fail('yahoo', pair(c), msg);
      if (h10Covers(c, BASE_CURRENCY)) viaH10.push(c);
    }
  }
  if (viaH10.length) {
    try {
      const r = await refreshH10Fx(db, viaH10);
      for (const p of r.pairs) {
        log.ok('h10', pair(p.currency), p.source);
        fxQuotes.push({ currency: p.currency, rate: p.latest.rate, date: p.latest.date, previous: p.previous, source: p.latest.source });
        fx++;
        // i18n-ignore (terminal)
        if (opts.verbose) console.log(`  ✓ FX ${p.currency}/${BASE_CURRENCY} ${p.latest.rate} (${p.latest.date}, ${p.latest.source}；H.10 寫入 ${p.points} 點)`);
      }
      for (const f of r.failed) {
        failed.push({ name: `FX ${f.currency}/${BASE_CURRENCY}`, source: 'h10', symbol: null, error: f.error });
        log.fail('h10', pair(f.currency), f.error);
      }
    } catch (e) {
      failed.push({ name: `FX ${viaH10.join(listSep())}`, source: 'h10', symbol: null, error: errorText(e) });
    }
  }

  // Reference rates: a range-accrual coupon is a function of this series, so a
  // stale rate silently turns its forecast into the maximum coupon it can never hit.
  // Only a ledger holding a range-accrual note needs the series at all.
  let rates: RefreshResult['rates'] = null;
  const rangeAccrual = (
    db.prepare("SELECT COUNT(*) AS n FROM structured_products WHERE kind = 'range_accrual'").get() as { n: number }
  ).n;
  const RATE = 'USD_SOFR_CMS_10Y';
  const swapOn = sourceEnabled('bluegamma');
  // Two questions, reused separately: the observed rates, and the estimates for days
  // without one. Days that appear later (an older note added) are a new question.
  const gapKey = () => {
    const d = missingDays(db);
    return `${d.length} ${createHash('sha256').update(d.join()).digest('hex')}`;
  };
  const swapDone = swapOn && log.recent('bluegamma', RATE) !== null;
  const gapsDone = rangeAccrual > 0 && log.recent('treasury', RATE)?.detail === gapKey();
  if (rangeAccrual && (swapDone || gapsDone)) log.reuse();
  if (rangeAccrual && !(swapDone && (gapsDone || !missingDays(db).length))) {
    try {
      const r = await refreshReferenceRates(db, undefined, { swap: swapDone, treasury: gapsDone });
      rates = { observed: r.observed, estimated: r.estimated, invented: r.invented };
      // A run that fell back to stored rates still updated the estimate, but it did
      // not read the source -- report that rather than let it pass as a clean run.
      if (r.invented) {
        // Nothing was requested, so there is no run to log.
      } else if (r.swapError && !swapOn) {
        skip('bluegamma', t('參考利率 USD SOFR CMS 10Y（以已存的觀測值與美國公債利率推估）'));
      } else if (r.swapError) {
        failed.push({ name: t('參考利率 USD SOFR CMS 10Y（改用已存的觀測值推估）'), source: 'bluegamma', symbol: null, error: r.swapError });
        log.fail('bluegamma', RATE, r.swapError);
      } else if (!swapDone) log.ok('bluegamma', RATE);
      if (r.treasuryRead) log.ok('treasury', RATE, gapKey());
      // Two hosts: name the one that failed, so a silent Treasury is not read as bluegamma's.
      if (r.treasuryError) {
        failed.push({ name: t('參考利率缺漏日的推估（美國財政部 10 年期）'), source: 'treasury', symbol: null, error: r.treasuryError });
        log.fail('treasury', RATE, r.treasuryError);
      }
      // i18n-ignore (terminal)
      if (opts.verbose && r.latest) console.log(`  ✓ 參考利率 10Y SOFR swap ${D.toString(D.mul(r.latest.rate, D.parse('100')), 2)}% (${r.latest.date})`);
    } catch (e) {
      const msg = errorText(e);
      if (isSourceDisabled(e)) skip('bluegamma', t('參考利率 USD SOFR CMS 10Y'));
      else {
        failed.push({ name: t('參考利率 USD SOFR CMS 10Y'), source: 'bluegamma', symbol: null, error: msg });
        log.fail('bluegamma', RATE, msg);
      }
    }
  }

  // Ex-dividend dates: the only way the calendar knows what is coming.
  let dividends: RefreshResult['dividends'] = null;
  try {
    const d = await refreshDividendsAll(db, { verbose: opts.verbose, log });
    dividends = { yahoo: d.yahoo, announced: d.announced };
    if (d.yahooDisabled) skip('yahoo', tn('除息紀錄（{n} 檔台股；除權息預告表照常更新）', d.yahooDisabled));
    for (const f of d.failed) failed.push({ name: f.subject, source: 'yahoo-div', symbol: null, error: f.error });
  } catch (e) {
    failed.push({ name: t('除息事件'), source: 'yahoo-div', symbol: null, error: errorText(e) });
  }

  // Wrapped, like every other stage. This one was not, and it scrapes public.com
  // -- the flakiest source here, already good for 「頁面上找不到價格」 on
  // several bonds. On 2026-08-26 it threw 'terminated' (undici's word for a response
  // stream cut off mid-flight) after every quote had already been fetched and
  // written, and the banner reported the whole refresh as failed. The prices were
  // in the database; only the verdict was wrong.
  let bondResult: Awaited<ReturnType<typeof refreshBondPrices>> = { updated: [], manual: [], failed: [], disabled: [] };
  try {
    bondResult = await refreshBondPrices(db, log);
  } catch (e) {
    failed.push({
      name: t('債券市價'),
      source: 'public.com',
      symbol: null,
      error: errorText(e),
    });
  }
  for (const b of bondResult.updated)
    if (opts.verbose) console.log(`  ✓ 債券 ${b.account} ${b.price}`); // i18n-ignore: terminal
  for (const b of bondResult.disabled) skip('public', b);
  for (const b of bondResult.failed) failed.push({ name: b.account, source: 'public.com', symbol: null, error: b.error });

  // Nothing asked for, nothing new: the last run's time and summary still describe the prices.
  const idle = log.reused > 0 && log.written === 0;
  if (!idle) setMeta(db, 'last_refresh', log.ranAt);
  const nwAfter = netWorthFrom(db);
  const notes: string[] = [];
  const live = quotes.filter((q) => q.intraday);
  if (live.length)
    notes.push(
      tn('{n} 檔是盤中價（{symbols}），還沒收盤 —— 收盤後再刷新一次，數字才是當天收盤', live.length, {
        symbols: live.slice(0, 4).map((q) => q.symbol).join(listSep()) + (live.length > 4 ? '…' : ''),
      }),
    );
  for (const l of lagging)
    if (l.yahooOff) notes.push(t('{board} 名錄還停在 {date}（最近交易日 {expected}）；Yahoo 未啟用，沿用名錄收盤', { board: l.board, date: String(l.feedDate), expected: String(l.expected) }));
    else if (l.fellBack) notes.push(tn('{board} 名錄還停在 {date}，{n} 檔改用 Yahoo 取 {expected} 收盤', l.fellBack, { board: l.board, date: String(l.feedDate), expected: String(l.expected) }));
  const change = summarizeChange(nwBefore, nwAfter, fxBefore, fxTable(db), notes);
  if (!idle) setMeta(db, 'last_refresh_change', JSON.stringify(change));
  db.close();
  return {
    netWorth: {
      before: { assets: nwBefore.assets, liabilities: nwBefore.liabilities, total: nwBefore.total },
      after: { assets: nwAfter.assets, liabilities: nwAfter.liabilities, total: nwAfter.total },
      unconvertedBefore: nwBefore.unconverted.length,
      unconvertedAfter: nwAfter.unconverted.length,
    },
    listings,
    quoted,
    skipped,
    reused: log.reused,
    untraded,
    failed,
    fx,
    quotes,
    fxQuotes,
    baseCurrency: BASE_CURRENCY,
    lagging,
    disabled,
    rates,
    dividends,
    bonds: { updated: bondResult.updated.length, manual: bondResult.manual.length, failed: bondResult.failed.length },
    change,
  };
}
