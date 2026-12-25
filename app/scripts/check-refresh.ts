/**
 * The quote refresh against canned answers: what is asked for, what a quick second
 * run leaves alone, and how a silent host or an untraded stock is reported.
 *
 * `refresh()` works on the ledger LEDGER_HOME names, so this file runs itself as a
 * child process with a scratch home and no network.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Series } from './h10-fixture.js';

export async function checkRefresh(home: string, app: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const childEnv: NodeJS.ProcessEnv = { ...env, LEDGER_HOME: join(home, 'refresh'), FENHAO_UNOFFICIAL_QUOTES: 'yahoo,bluegamma' };
  delete childEnv.LEDGER_DB;
  const p = spawn(join(app, 'node_modules/.bin/tsx'), [fileURLToPath(import.meta.url), 'run'], { cwd: app, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
  p.stderr.setEncoding('utf8').on('data', (d: string) => (out += d));
  const status = await new Promise<number | null>((resolve, reject) => p.once('error', reject).once('close', resolve));
  return status === 0 ? [] : out.trim().split('\n');
}

const realFetch = globalThis.fetch;

async function main(): Promise<void> {
  // A clock the test moves, and no real pauses. Wednesday 2026-03-18, 15:00 in Taipei.
  const RealDate = Date;
  let clock = RealDate.parse('2026-03-18T07:00:00Z');
  globalThis.Date = class extends RealDate {
    constructor(...a: unknown[]) {
      if (a.length) super(...(a as [string]));
      else super(clock);
    }
    static override now() {
      return clock;
    }
  } as DateConstructor;
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((f: () => void) => realTimeout(f, 0)) as unknown as typeof setTimeout;
  const at = (iso: string) => void (clock = RealDate.parse(iso));
  const minutes = (n: number) => void (clock += n * 60_000);

  const { mkdirSync } = await import('node:fs');
  mkdirSync(process.env.LEDGER_HOME!, { recursive: true });
  const { open } = await import('../src/db.js');
  const { initDatabase } = await import('../src/init.js');
  const { saveAccount } = await import('../src/accounts.js');
  const { saveSecurity } = await import('../src/securities.js');
  const { addEntry } = await import('../src/entry.js');
  const { saveStructured } = await import('../src/structured.js');
  const { saveBondTerms } = await import('../src/bonds.js');
  const { bondHolidays } = await import('../src/rates.js');
  const { fetchInTime, FETCH_TIMEOUT_MS } = await import('../src/sources.js');
  const { refresh } = await import('../src/refresh.js');
  const { h10Zip } = await import('./h10-fixture.js');
  const problems: string[] = [];
  const expect = (what: string, got: unknown, want: unknown) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  };
  const must = <T extends { ok: boolean; error?: string }>(r: T): T => {
    if (!r.ok) throw new Error(r.error);
    return r;
  };
  type DB = ReturnType<typeof open>;
  const withDb = <T>(f: (d: DB) => T): T => {
    const d = open();
    try {
      return f(d);
    } finally {
      d.close();
    }
  };

  // Dates the Treasury published a rate on, or did not: from its own yearly files.
  const closed = [
    '2010-12-24', '2012-10-30', '2015-07-03', '2010-10-11', '2018-12-05', '2021-12-24', '2022-04-15', '2022-06-20', '2024-03-29',
    '2026-01-01', '2026-01-19', '2026-02-16', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-10-12', '2026-11-11', '2026-11-26',
  ];
  const opened = ['2010-12-31', '2021-04-02', '2021-06-18', '2021-12-31', '2023-04-07', '2023-11-10', '2026-04-03', '2026-11-27'];
  const isHoliday = (d: string) => bondHolidays(Number(d.slice(0, 4))).has(d);
  expect('days without a Treasury rate', closed.filter((d) => !isHoliday(d)), []);
  expect('days with a Treasury rate', opened.filter(isHoliday), []);

  // What each source says, changed as the test goes along.
  type Row = [code: string, close: string | undefined];
  const down = new Set<string>();
  const twse = { date: '2026-03-18', rows: [['1111', '10'], ['2222', '']] as Row[] };
  const tpex = { date: '2026-03-18', rows: [['4444', '40'], ['9999', ' ---']] as Row[] };
  const yahoo: Record<string, { price: number; at: string; open?: boolean } | 'timeout' | 'drop once'> = {
    'TWD=X': { price: 32, at: '2026-03-18T06:59:00Z', open: true },
    '1111.TW': { price: 10, at: '2026-03-18T05:30:00Z' },
    '2222.TW': { price: 9, at: '2026-03-16T05:30:00Z' },
    '4444.TWO': { price: 40, at: '2026-03-18T05:30:00Z' },
  };
  /** Daily closes, for a request with a start; null: a session without one. */
  const history: Record<string, Record<string, number | null>> = {};
  let treasury: string[] | 'timeout' = 'timeout';
  /** 10-year yields other than 4.00. */
  const yields: Record<string, string> = {};
  const broken = new Set<string>();
  let bondPrice = '98.50';
  let nameless = false;
  let h10: Series | 'timeout' = 'timeout';
  let announced: Array<Record<string, string>> = [];
  let asked: string[] = [];
  const timeout = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const roc = (d: string) => `${Number(d.slice(0, 4)) - 1911}${d.slice(5, 7)}${d.slice(8)}`;
  const answer = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const last = decodeURIComponent(url.pathname.split('/').pop()!);
    const host = url.hostname === 'home.treasury.gov' ? 'treasury' : url.hostname.split('.').slice(-2, -1)[0]!;
    const name = url.hostname.includes('yahoo') ? `${url.hostname.split('.')[0]} ${last}${url.searchParams.has('events') ? ' div' : url.searchParams.has('period1') ? ' closes' : ''}` : `${url.hostname.includes('twse') ? 'twse' : url.hostname.includes('tpex') ? 'tpex' : host} ${last}`;
    asked.push(name);
    if (!init?.signal) problems.push(`no time limit on ${url.href}`);
    if (down.has(name)) throw timeout();
    if (broken.has(name)) return new Response('[]', { status: 503 });
    const json = (v: unknown) => new Response(JSON.stringify(v));
    if (last === 'STOCK_DAY_ALL') return json(twse.rows.map(([Code, ClosingPrice]) => ({ Code, Name: nameless ? undefined : 'N', ClosingPrice, Date: roc(twse.date) })));
    if (last === 'tpex_mainboard_daily_close_quotes')
      return json(tpex.rows.map(([SecuritiesCompanyCode, Close]) => ({ SecuritiesCompanyCode, CompanyName: nameless ? undefined : 'N', Close, Date: roc(tpex.date) })));
    if (last === 'TWT48U_ALL') return json(announced);
    if (url.hostname.includes('yahoo')) {
      if (url.searchParams.has('events')) return json({ chart: { result: [{}] } });
      if (url.searchParams.has('period1')) {
        const bars = Object.entries(history[last] ?? {}).map(([d, close]) => [RealDate.parse(`${d}T13:30:00Z`) / 1000, close === null ? null : Math.fround(close)] as const);
        const within = bars.filter(([t]) => t >= Number(url.searchParams.get('period1')) && t <= clock / 1000);
        const day = RealDate.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) / 1000;
        return json({
          chart: {
            result: [{
              meta: { gmtoffset: 0, currentTradingPeriod: { regular: { start: day + 13.5 * 3600, end: day + 20 * 3600 } } },
              timestamp: within.map(([t]) => t),
              indicators: { quote: [{ close: within.map(([, c]) => c) }] },
            }],
          },
        });
      }
      const q = yahoo[last];
      if (!q) return new Response('', { status: 404 });
      if (q === 'timeout') throw timeout();
      if (q === 'drop once') {
        yahoo[last] = { price: 10, at: new Date().toISOString() };
        throw new TypeError('terminated');
      }
      const t = RealDate.parse(q.at) / 1000;
      const now = clock / 1000;
      return json({ chart: { result: [{ meta: { regularMarketPrice: q.price, regularMarketTime: t, gmtoffset: 0, currentTradingPeriod: { regular: q.open ? { start: now - 60, end: now + 60 } : { start: now - 120, end: now - 60 } } } }] } });
    }
    if (url.hostname === 'www.bluegamma.io') return new Response('<td>16 Mar 2026</td><td>3.90%</td>');
    if (url.hostname === 'home.treasury.gov') {
      if (treasury === 'timeout') throw timeout();
      const year = url.searchParams.get('field_tdr_date_value')!;
      const days = treasury.filter((d) => d.startsWith(year)).sort().reverse();
      return new Response(`Date,"1 Mo","10 Yr"\n${days.map((d) => `${d.slice(5, 7)}/${d.slice(8)}/${year},3.70,${yields[d] ?? '4.00'}`).join('\n')}`);
    }
    if (url.hostname === 'www.federalreserve.gov') {
      if (h10 === 'timeout') throw timeout();
      return new Response(h10Zip(h10));
    }
    if (url.hostname === 'public.com') return new Response('<span class="x_value">$' + bondPrice + '<');
    return json([]);
  }) as typeof fetch;
  globalThis.fetch = answer;

  const buy = (d: DB, securityId: number, accountId: number, fundingAccountId: number) =>
    must(addEntry(d, { date: '2026-01-05', type: 'expense', accountId, amount: '0', trade: { tradeType: 'buy', securityId, quantity: '10', price: '9', commission: '0', fundingAccountId } }));
  const stock = (d: DB, quoteSymbol: string, quoteSource: string, currency = 'TWD') =>
    must(saveSecurity(d, { name: `Stock ${quoteSymbol}`, assetClass: 'equity', currency, quoteSymbol, quoteSource, autoQuote: true } as Parameters<typeof saveSecurity>[1])).id!;
  const ids: Record<string, number> = {};
  const db = open();
  initDatabase(db);
  const cash = must(saveAccount(db, { name: 'Cash', currency: 'TWD', assetClass: 'cash' })).id!;
  must(saveAccount(db, { name: 'Cash USD', currency: 'USD', assetClass: 'cash' }));
  const broker = must(saveAccount(db, { name: 'Broker', currency: 'TWD', assetClass: 'equity' })).id!;
  for (const [symbol, source] of [['1111', 'twse'], ['2222', 'twse'], ['3333', 'twse'], ['4444', 'tpex']] as const) {
    ids[symbol] = stock(db, symbol, source);
    buy(db, ids[symbol]!, broker, cash);
    db.prepare("INSERT OR REPLACE INTO security_prices (security_id, date, price, source) VALUES (?, '2026-03-16', '9', ?)").run(ids[symbol], source);
  }
  const note = must(saveAccount(db, { name: 'Note', currency: 'USD', assetClass: 'structured' })).id!;
  must(saveStructured(db, {
    accountId: note, name: 'Note', code: 'RA', kind: 'range_accrual', notional: '1000', unitSize: '1000', couponRate: '6', couponFrequency: '4',
    couponConditional: true, principalProtected: true, accrualStrike: '4', tradeDate: '2026-02-20', issueDate: '2026-02-25', firstCouponDate: '2026-03-02', maturityDate: '2028-03-02', underlyings: [],
  }));
  // Observed rates for every market day but 03-04: the gap the Treasury rate is needed for.
  for (const d of ['02', '03', '05', '06', '09', '10', '11', '12', '13'])
    db.prepare("INSERT INTO reference_rates (series, date, rate, source) VALUES ('USD_SOFR_CMS_10Y', ?, '0.039', 'bluegamma')").run(`2026-03-${d}`);
  db.close();

  const price = (symbol: string) =>
    withDb((d) => {
      const r = d.prepare('SELECT date, price FROM security_prices WHERE security_id = ? ORDER BY date DESC LIMIT 1').get(ids[symbol]) as { date: string; price: string };
      return `${r.date} ${r.price}`;
    });
  const rate = (date: string) =>
    withDb((d) => (d.prepare('SELECT source FROM reference_rates WHERE date = ?').get(date) as { source: string } | undefined)?.source ?? null);
  const lastRefresh = () => withDb((d) => (d.prepare("SELECT value FROM meta WHERE key = 'last_refresh'").get() as { value: string }).value);
  const go = async (force = false) => {
    minutes(1);
    asked = [];
    const r = await refresh({ force });
    return { r, asked: [...asked].sort(), failed: r.failed.map((f) => `${f.source}: ${f.error}`) };
  };
  const unlisted = (s: string) => `twse: ${s} 不在今日名錄（可能停牌或已下市）`;
  const SILENT = '20 秒內沒有回應';

  // ---- what a quick second run asks for
  const first = await go();
  expect('first run: failures', first.failed, [unlisted('3333'), `treasury: ${SILENT}`]);
  expect('first run: untraded', first.r.untraded, [{ name: 'Stock 2222', symbol: '2222', date: '2026-03-16' }]);
  expect('first run: prices', [price('1111'), price('2222'), price('4444')], ['2026-03-18 10', '2026-03-16 9', '2026-03-18 40']);
  expect('first run: observed rates stored', first.r.rates?.observed, 1);
  expect('first run: reused', first.r.reused, 0);

  const second = await go();
  expect('second run asks only what failed', second.asked, ['treasury all']);
  expect('second run: failures', second.failed, first.failed);

  treasury = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05'];
  const third = await go();
  expect('third run: the gap is estimated', [third.r.rates?.estimated, rate('2026-03-04')], [1, 'estimated:UST10Y-10.0bp']);
  withDb((d) => d.prepare("UPDATE securities SET auto_quote = 0 WHERE quote_symbol = '3333'").run());

  const before = lastRefresh();
  const idle = await go();
  expect('a run with nothing to do', [idle.asked, idle.failed, lastRefresh() === before], [[], [], true]);

  const forced = await go(true);
  expect('a forced run asks again', [forced.r.reused, forced.asked.includes('query1 TWD=X'), forced.asked.includes('twse STOCK_DAY_ALL')], [0, true, true]);
  expect('no gap, no Treasury', forced.asked.some((x) => x.includes('treasury')), false);
  minutes(11);
  expect('after the window', (await go()).asked, forced.asked);

  // ---- an older note needs days that were never asked for, and its first try fails
  withDb((d) => {
    const older = must(saveAccount(d, { name: 'Older note', currency: 'USD', assetClass: 'structured' })).id!;
    must(saveStructured(d, {
      accountId: older, name: 'Older note', code: 'RB', kind: 'range_accrual', notional: '1000', unitSize: '1000', couponRate: '6', couponFrequency: '4',
      couponConditional: true, principalProtected: true, accrualStrike: '4', tradeDate: '2026-02-10', issueDate: '2026-02-12', firstCouponDate: '2026-02-26', maturityDate: '2028-02-26', underlyings: [],
    }));
  });
  treasury = 'timeout';
  expect('older note, forced: failure', (await go(true)).failed, [`treasury: ${SILENT}`]);
  treasury = ['2026-04-01'];
  expect('a day to come is refused', (await go()).failed, ['treasury: 美國財政部的 CSV 有讀不懂的資料列：04/01/2026,3.70,4.00']);
  treasury = ['2026-02-27'];
  expect('no common date is a failure', (await go()).failed, ['treasury: 公債利率和參考利率沒有共同的日期，缺漏日無法推估']);
  treasury = ['2026-02-27', '2026-03-02', '2026-03-03'];
  const retry = await go();
  expect('older note: the ordinary retry asks the Treasury only', retry.asked, ['treasury all']);
  expect('older note: filled as far as the source goes', [rate('2026-02-27')?.slice(0, 9), rate('2026-02-26')], ['estimated', null]);
  expect('a day the source does not have is not asked for again', (await go()).asked, []);

  treasury = ['02-27', '03-02', '03-16', '03-17', '03-18', '03-19', '03-20'].map((d) => `2026-${d}`);

  // ---- the same estimates whether the Treasury answers at once or on the second try
  const RATES = 'SELECT date, rate, source FROM reference_rates ORDER BY date';
  const stored = withDb((d) => d.prepare('SELECT * FROM reference_rates').all()) as Array<Record<string, string>>;
  const restore = () =>
    withDb((d) => {
      d.prepare('DELETE FROM reference_rates').run();
      d.prepare("UPDATE quote_runs SET ok = 0 WHERE source IN ('bluegamma', 'treasury')").run();
      for (const r of stored) if (r.date !== '2026-03-04') d.prepare(`INSERT INTO reference_rates (${Object.keys(r).join()}) VALUES (${Object.keys(r).map(() => '?').join()})`).run(Object.values(r));
    });
  Object.assign(yields, { '2026-03-02': '3.70', '2026-03-03': '3.70' });
  treasury = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-16'];
  restore();
  await go();
  const atOnce = withDb((d) => d.prepare(RATES).all());
  restore();
  const answers = treasury;
  treasury = 'timeout';
  await go();
  treasury = answers;
  await go();
  expect('estimates after a retry', withDb((d) => d.prepare(RATES).all()), atOnce);
  expect('the gap was filled both times', (atOnce as Array<{ date: string; rate: string }>).find((r) => r.date === '2026-03-04')?.rate, '0.042000');

  // ---- the spread: the median of the ten newest days both have, and no older one
  withDb((d) => {
    d.prepare('DELETE FROM reference_rates').run();
    d.prepare("UPDATE quote_runs SET ok = 0 WHERE source IN ('bluegamma', 'treasury')").run();
  });
  const sample = ['02', '03', '04', '05', '06', '09', '10', '11', '12', '13'].map((x) => `2026-03-${x}`);
  // 02-27 alone is +200 bp; from 03-02 on, five days at +10 and five at +20, so the median is +15. With it, +20.
  withDb((d) => {
    for (const [i, x] of ['2026-02-27', ...sample].entries())
      d.prepare("INSERT INTO reference_rates (series, date, rate, source) VALUES ('USD_SOFR_CMS_10Y', ?, ?, 'manual')").run(x, i === 0 ? '0.06' : i <= 5 ? '0.041' : '0.042');
  });
  for (const k of Object.keys(yields)) delete yields[k];
  // The page's own day, 03-16, has no Treasury rate: it must not use up one of the ten.
  treasury = ['2026-02-26', '2026-02-27', ...sample];
  await go();
  expect('spread over the ten newest common days', withDb((d) => d.prepare("SELECT rate, source FROM reference_rates WHERE date = '2026-02-26'").get()), { rate: '0.041500', source: 'estimated:UST10Y+15.0bp' });

  // ---- next day, 08:58: yesterday's tables. 09:02: the session is open
  at('2026-03-19T00:57:00Z');
  await go();
  withDb((d) => {
    ids.ABC = stock(d, 'ABC', 'yahoo', 'USD');
    buy(d, ids.ABC, broker, cash);
  });
  yahoo.ABC = { price: 70, at: '2026-03-18T20:00:00Z' };
  await go();
  yahoo['^TWII'] = { price: 100, at: '2026-03-19T01:01:00Z', open: true };
  yahoo['1111.TW'] = 'timeout';
  yahoo['2222.TW'] = { price: 9.5, at: '2026-03-19T01:01:00Z', open: true };
  yahoo['4444.TWO'] = { price: 41, at: '2026-03-19T01:01:00Z', open: true };
  at('2026-03-19T01:02:00Z');
  const opening = await go();
  expect('open session: no close is reused', [price('2222'), price('4444')], ['2026-03-19 9.5', '2026-03-19 41']);
  expect('open session: one request to a silent host, and it is named', [opening.asked.filter((x) => x.includes('1111.TW') && !x.includes('div')), opening.failed], [['query1 1111.TW'], [`twse: ${SILENT} for query1.finance.yahoo.com`]]);
  expect('open session: a settled foreign price is still reused', opening.asked.includes('query1 ABC'), false);
  expect('open session: the board close stands meanwhile', price('1111'), '2026-03-18 10');
  yahoo['1111.TW'] = 'drop once';
  const dropped = await go();
  expect('a dropped connection is retried', [dropped.failed, price('1111')], [[], '2026-03-19 10']);

  // ---- after the close: TPEx has today, TWSE is a day behind and blank for 2222
  at('2026-03-19T06:00:00Z');
  tpex.date = '2026-03-19';
  tpex.rows = [['4444', '42'], ['9999', '1']];
  yahoo['^TWII'] = { price: 100, at: '2026-03-19T05:30:00Z' };
  yahoo['1111.TW'] = { price: 11, at: '2026-03-19T05:25:00Z', open: true };
  yahoo['2222.TW'] = { price: 9.6, at: '2026-03-19T05:25:00Z', open: true };
  const closing = await go();
  expect('lagging board: still marked intraday', closing.r.quotes.filter((q) => q.intraday).map((q) => q.symbol), ['1111', '2222']);
  yahoo['1111.TW'] = { price: 12, at: '2026-03-19T05:30:00Z' };
  yahoo['2222.TW'] = { price: 9.7, at: '2026-03-19T05:30:00Z' };
  const final = await go();
  expect('the final price replaces the intraday one of the same day', [price('1111'), price('2222'), final.r.untraded], ['2026-03-19 12', '2026-03-19 9.7', []]);
  expect('and is then left alone', (await go()).asked, []);

  // ---- a blank close, then the next session's real one within the window
  at('2026-03-20T06:30:00Z');
  twse.date = '2026-03-20';
  twse.rows = [['1111', '13'], ['2222', '']];
  yahoo['^TWII'] = { price: 100, at: '2026-03-20T05:30:00Z' };
  down.add('tpex tpex_mainboard_daily_close_quotes');
  yahoo['4444.TWO'] = { price: 43, at: '2026-03-20T05:30:00Z' };
  yahoo['2222.TW'] = 'timeout';
  const blankDown = await go();
  expect('blank close, Yahoo silent: a failure, not a quiet day', [blankDown.r.untraded, blankDown.failed.filter((f) => f.startsWith('twse'))], [[], [`twse: ${SILENT} for query1.finance.yahoo.com`]]);
  expect('a silent board is not retried', blankDown.asked.filter((x) => x.startsWith('tpex tpex_main')).length, 1);
  yahoo['2222.TW'] = { price: 9.7, at: '2026-03-19T05:30:00Z' };
  const blank = await go();
  expect('blank close: the last one stands', [blank.r.untraded, price('2222')], [[{ name: 'Stock 2222', symbol: '2222', date: '2026-03-19' }], '2026-03-19 9.7']);
  expect('one board failed: only that one is asked again', blank.asked.filter((x) => x.startsWith('twse STOCK') || x.startsWith('tpex tpex_main')), ['tpex tpex_mainboard_daily_close_quotes']);
  withDb((d) => d.prepare("UPDATE quote_runs SET ok = 0 WHERE source = 'twse' AND subject = 'listings'").run());
  twse.rows = [['1111', '13'], ['2222', '9.9']];
  await go();
  expect('a corrected close is taken within the window', price('2222'), '2026-03-20 9.9');

  // ---- rows the table dropped or garbled
  down.clear();
  at('2026-03-23T06:30:00Z');
  twse.date = tpex.date = '2026-03-23';
  yahoo['^TWII'] = { price: 100, at: '2026-03-23T05:30:00Z' };
  tpex.rows = [['4444', '44']];
  twse.rows = [['1111', '14'], ['2222', '']];
  yahoo['2222.TW'] = { price: 9.9, at: '2026-03-20T05:30:00Z' };
  await go(true);
  at('2026-03-24T06:30:00Z');
  twse.date = tpex.date = '2026-03-24';
  yahoo['^TWII'] = { price: 100, at: '2026-03-24T05:30:00Z' };
  twse.rows = [['1111', '15']];
  const omitted = await go(true);
  expect('an old blank does not hide a stock the table dropped', [omitted.r.untraded, omitted.failed], [[], [unlisted('2222')]]);
  twse.rows = [['1111', '15'], ['2222', '']];
  expect('a blank in the table again', (await go(true)).failed, []);
  twse.rows = [['1111', '15']];
  expect('dropped from a second table of the same day', [(await go(true)).failed, (await go()).failed], [[unlisted('2222')], [unlisted('2222')]]);
  twse.rows = [['1111', '15'], ['2222', '9.8']];
  await go(true);
  twse.rows = [['1111', '15']];
  expect('the same for a stock that had a close', (await go(true)).failed, [unlisted('2222')]);
  down.add('twse STOCK_DAY_ALL');
  twse.rows = [['1111', '15'], ['2222', '']];
  await go(true);
  expect('a failed board drops nothing', withDb((d) => (d.prepare("SELECT quote_date AS q FROM tw_listings WHERE code = '1111'").get() as { q: string }).q), '2026-03-24');
  down.clear();
  const names = () => withDb((d) => d.prepare('SELECT code, board, close, quote_date FROM tw_listings ORDER BY 1, 2').all());
  const good = names();
  nameless = true;
  expect('a table that lost its names is a failed board', (await go(true)).failed.filter((f) => f.includes('名錄裡讀不到')).length, 2);
  expect('and leaves the last good one alone', names(), good);
  nameless = false;
  for (const bad of ['0.00', 'n/a', '-9.8', '9+8', undefined]) {
    twse.rows = [['1111', '15'], ['2222', bad]];
    const garbled = await go(true);
    expect(`close ${bad} is not a quiet day`, [garbled.r.untraded, garbled.failed], [[], ['twse: 2222 在名錄裡的收盤價讀不出來']]);
  }
  twse.rows = [['1111', undefined], ['2222', '']];
  expect('a table without prices is a failed board', (await go(true)).failed.includes('twse: 名錄裡讀不到任何收盤價（openapi.twse.com.tw）'), true);
  twse.rows = [['1111', '15'], ['2222', '10']];
  await go(true);

  // ---- the same question is not the same target
  withDb((d) => {
    ids['EURUSD=X'] = stock(d, 'EURUSD=X', 'yahoo', 'USD');
    buy(d, ids['EURUSD=X']!, broker, cash);
    must(saveAccount(d, { name: 'Cash EUR', currency: 'EUR', assetClass: 'cash' }));
  });
  yahoo['EURUSD=X'] = { price: 1.1, at: '2026-03-24T06:00:00Z' };
  yahoo['EURTWD=X'] = { price: 35, at: '2026-03-24T06:00:00Z' };
  yahoo['TWDUSD=X'] = { price: 0.031, at: '2026-03-24T06:00:00Z' };
  announced = [{ Code: '1111', Date: roc('2026-04-10'), Exdividend: '息', CashDividend: '1' }, { Code: '5555', Date: roc('2026-04-13'), Exdividend: '息', CashDividend: '2' }];
  await go();
  withDb((d) => {
    d.prepare("UPDATE meta SET value = 'USD' WHERE key = 'base_currency'").run();
    if (!d.prepare("SELECT 1 FROM meta WHERE key = 'base_currency'").get()) d.prepare("INSERT INTO meta (key, value) VALUES ('base_currency', 'USD')").run();
  });
  const rebased = await go();
  expect('a new base currency needs its own rates', rebased.r.fxQuotes.map((f) => f.currency).sort(), ['EUR', 'TWD']);
  withDb((d) => d.prepare("UPDATE meta SET value = 'TWD' WHERE key = 'base_currency'").run());
  expect('back to the first base: reused', (await go()).asked, []);

  withDb((d) => {
    twse.rows.push(['5555', '50']);
    d.prepare("UPDATE quote_runs SET ok = 0 WHERE source = 'twse' AND subject = 'listings'").run();
    ids['5555'] = stock(d, '5555', 'twse');
    buy(d, ids['5555']!, broker, cash);
  });
  const bought = await go();
  expect('a new holding is priced and gets its announced dividend', [price('5555'), withDb((d) => (d.prepare('SELECT ex_date FROM dividend_events WHERE security_id = ?').get(ids['5555']) as { ex_date: string } | undefined)?.ex_date), bought.asked.includes('twse TWT48U_ALL')], ['2026-03-24 50', '2026-04-13', true]);

  // Announcements read but not stored, or not read at all, are asked for again.
  withDb((d) => d.exec("CREATE TRIGGER block BEFORE INSERT ON dividend_events BEGIN SELECT RAISE(ABORT, 'blocked'); END"));
  expect('a failed write is a failure', (await go(true)).failed, ['yahoo-div: blocked']);
  withDb((d) => d.exec('DROP TRIGGER block'));
  expect('and is retried', (await go()).asked, ['tpex tpex_exright_prepost', 'twse TWT48U_ALL']);
  broken.add('tpex tpex_exright_prepost');
  expect('an error page that parses is a failure', (await go(true)).failed, ['yahoo-div: HTTP 503 for www.tpex.org.tw']);
  expect('and is retried too', (await go()).asked.includes('tpex tpex_exright_prepost'), true);
  broken.clear();
  down.add('twse TWT48U_ALL');
  expect('a silent table is reported', (await go(true)).failed, [`yahoo-div: ${SILENT}`]);
  down.clear();

  // A bond's corrected page is a new question.
  process.env.FENHAO_UNOFFICIAL_QUOTES = 'yahoo,bluegamma,public';
  withDb((d) => {
    const id = must(saveAccount(d, { name: 'Bond', currency: 'USD', assetClass: 'bond' })).id!;
    must(saveBondTerms(d, { accountId: id, issuer: 'Issuer', faceValue: '1000', couponRate: '5', couponFrequency: '2', maturityDate: '2030-01-15', quoteUrl: 'https://public.com/bonds/one' }));
  });
  const bonds = async () => (await go()).asked.filter((x) => x.startsWith('public'));
  const mark = () => withDb((d) => (d.prepare('SELECT market_price AS p FROM bond_terms').get() as { p: string | null }).p);
  const page = (name: string) => withDb((d) => d.prepare('UPDATE bond_terms SET quote_url = ?').run(`https://public.com/bonds/${name}`));
  expect('bond', [await bonds(), await bonds(), mark()], [['public one'], [], '98.50']);
  page('two');
  bondPrice = '105.00';
  expect('bond with a corrected page', [await bonds(), mark()], [['public two'], '105.00']);
  page('one');
  bondPrice = '98.50';
  expect('bond back on its first page', [await bonds(), mark()], [['public one'], '98.50']);
  withDb((d) => d.prepare('UPDATE bond_terms SET market_price = NULL, market_price_date = NULL').run());
  expect('bond with its price cleared', [await bonds(), mark()], [['public one'], '98.50']);

  // The same for a security: another symbol and back, or a price typed over the fetched one.
  const symbol = (id: number, to: string) => withDb((d) => d.prepare('UPDATE securities SET quote_symbol = ? WHERE id = ?').run(to, id));
  const was = price('ABC');
  yahoo.DEF = { price: 5, at: '2026-03-18T20:00:00Z' };
  symbol(ids.ABC!, 'DEF');
  await go();
  const other = price('ABC');
  symbol(ids.ABC!, 'ABC');
  await go();
  expect('a symbol changed and changed back', [was, other, price('ABC')], ['2026-03-18 70', '2026-03-18 5', '2026-03-18 70']);
  withDb((d) => d.prepare("UPDATE security_prices SET price = '1' WHERE security_id = ?").run(ids.ABC));
  expect('a fetched price that was overwritten', [(await go()).asked, price('ABC')], [['query1 ABC'], '2026-03-18 70']);

  // ---- official sources only: the rates still arrive, from one Federal Reserve file
  process.env.FENHAO_UNOFFICIAL_QUOTES = '';
  const fed = (asked: string[]) => asked.filter((x) => !/^(twse|tpex|treasury) /.test(x));
  const TWD: Series[string] = [['2026-03-12', '31.9000'], ['2026-03-13', '32.1000']];
  const FILE = 'federalreserve FRB_h10_xml.zip';
  const silent = await go();
  expect('silent Federal Reserve: asked once, every pair a failure', [fed(silent.asked), silent.failed], [[FILE], [`h10: ${SILENT}`, `h10: ${SILENT}`]]);
  // EUR published on other days than TWD: both series are there, and no pair of the two.
  h10 = { 'RXI_N.B.TA': TWD, 'RXI$US_N.B.EU': [['2026-03-11', '1.1000']] };
  const partly = await go();
  expect('no usable rate is a failure, the other pair arrives', [partly.r.fxQuotes.map((f) => [f.currency, f.rate, f.date, f.source]), partly.failed], [[['USD', '32.100000', '2026-03-13', 'h10:RXI_N.B.TA']], ['h10: 沒有可用的匯率（h10:RXI_N.B.TA/RXI$US_N.B.EU）']]);
  h10 = { 'RXI_N.B.TA': TWD, 'RXI$US_N.B.EU': [['2026-03-13', '1.1000']] };
  const whole = await go();
  expect('only that pair is asked for again', [fed(whole.asked), whole.r.fxQuotes.map((f) => [f.currency, f.rate]), whole.failed], [[FILE], [['EUR', '35.310000']], []]);
  expect('official only: nothing left to ask', fed((await go()).asked), []);
  process.env.FENHAO_UNOFFICIAL_QUOTES = 'yahoo,bluegamma,public';

  // ---- whether a note's underlying has locked: from closes only, and not to be told while one is missing
  const { accountPage } = await import('../src/web/pages3.js');
  const { structuredPage } = await import('../src/web/pages5.js');
  const { priceEditPage, structuredEditPage } = await import('../src/web/config-pages.js');
  const { structuredNotes } = await import('../src/mcp/read.js');
  const { backfillSecurity } = await import('../src/history.js');
  // The exchange was closed on Friday 04-03. TOUCH closed at its level, to the cent, on 03-31 only; QUIET never did.
  history.TOUCH = { '2026-03-27': 89, '2026-03-30': 90, '2026-03-31': 95.42, '2026-04-01': 91, '2026-04-02': 92, '2026-04-06': 93, '2026-04-07': 94 };
  history.QUIET = { '2026-03-27': 89, '2026-03-30': 90, '2026-03-31': 91, '2026-04-01': 92, '2026-04-02': 93, '2026-04-06': 94, '2026-04-07': 95, '2026-04-08': 96, '2026-04-09': null, '2026-04-10': 97 };
  const id = (d: DB, symbol: string) => (d.prepare('SELECT id FROM securities WHERE quote_symbol = ?').get(symbol) as { id: number }).id;
  const store = (d: DB, symbol: string, date: string, price: number, source = 'yahoo') =>
    void d.prepare('INSERT INTO security_prices (security_id, date, price, source) VALUES (?, ?, ?, ?)').run(id(d, symbol), date, String(price), source);
  const closeOf = (symbol: string, date: string) => withDb((d) => d.prepare('SELECT price, source FROM security_prices WHERE security_id = ? AND date = ?').get(id(d, symbol), date));
  const fcn = withDb((d) => {
    const account = must(saveAccount(d, { name: 'FCN', currency: 'USD', assetClass: 'structured', initialBalance: '10000', confirmOpeningChange: true })).id!;
    must(saveStructured(d, {
      accountId: account, name: 'FCN', code: 'FC', kind: 'fcn', notional: '10000', unitSize: '10000', couponRate: '10', couponFrequency: '12', knockoutLevel: '100', conversionLevel: '60',
      tradeDate: '2026-02-26', issueDate: '2026-02-27', firstCouponDate: '2026-03-30', observationStart: '2026-03-30', maturityDate: '2027-02-26',
      underlyings: [{ name: 'Touch', symbol: 'TOUCH', initial: '95.42', date: '2026-02-26' }, { name: 'Quiet', symbol: 'QUIET', initial: '100', date: '2026-02-26' }],
    }));
    // What refreshes on some of the days left behind.
    for (const x of ['2026-03-30', '2026-04-01', '2026-04-02']) store(d, 'TOUCH', x, history.TOUCH![x]!);
    for (const x of ['2026-03-30', '2026-03-31', '2026-04-01', '2026-04-02']) store(d, 'QUIET', x, history.QUIET![x]!);
    return account;
  });
  /** What an agent is told: knocked out, since when, and the days without a close. */
  const lock = (symbol: string) =>
    withDb((d) => {
      const { fcns } = structuredNotes(d).data as { fcns: Array<{ underlyings: Array<{ symbol: string; knocked_out: boolean | null; knocked_out_on: string | null; days_without_close: string[] }> }> };
      const u = fcns[0]!.underlyings.find((x) => x.symbol === symbol)!;
      return [u.knocked_out, u.knocked_out_on, u.days_without_close];
    });
  /** The pages whose row of that underlying does not say so. */
  const unsaid = (name: string, words: string) =>
    withDb((d) => {
      const pages = {
        account: accountPage(d, new URLSearchParams({ id: String(fcn) })),
        terms: structuredEditPage(d, new URLSearchParams({ account: String(fcn) })),
        notes: structuredPage(d),
      };
      return Object.entries(pages).filter(([, html]) => !html.split('<tr').some((row) => row.includes(name) && row.includes(words))).map(([page]) => page);
    });
  const closes = async () => {
    const r = await go();
    return { asked: r.asked.filter((x) => x.endsWith(' closes')), failed: r.failed };
  };

  at('2026-04-07T02:00:00Z');
  yahoo.TOUCH = { price: 93, at: '2026-04-06T20:00:00Z' };
  yahoo.QUIET = { price: 94, at: '2026-04-06T20:00:00Z' };
  down.add('query1 TOUCH closes');
  expect('days without a close: one request per underlying', await closes(), { asked: ['query1 QUIET closes', 'query1 TOUCH closes'], failed: [`yahoo: ${SILENT}`] });
  expect('the touching close is not here: that cannot be told', lock('TOUCH'), [null, null, ['2026-03-31', '2026-04-03']]);
  expect('and every page says so', unsaid('Touch', '無法判斷：缺 03-31、04-03 的收盤價'), []);
  expect('a day without a session is not missing', lock('QUIET'), [false, null, []]);
  down.clear();
  expect('only what failed is asked for again', await closes(), { asked: ['query1 TOUCH closes'], failed: [] });
  expect('the close arrived: locked on its day', [lock('TOUCH'), closeOf('TOUCH', '2026-03-31')], [[true, '2026-03-31', []], { price: '95.42', source: 'yahoo-history' }]);
  expect('and every page says so', unsaid('Touch', '已鎖定 2026-03-31'), []);
  minutes(11);
  expect('nothing is missing, so nothing is asked for', (await closes()).asked, []);

  // QUIET trades above its level during the session and closes below it. The next refresh is a session later.
  at('2026-04-07T15:00:00Z');
  yahoo.QUIET = { price: 101, at: '2026-04-07T14:59:00Z', open: true };
  await go();
  expect('a price from an open session locks nothing', [lock('QUIET'), closeOf('QUIET', '2026-04-07')], [[false, null, []], { price: '101', source: 'yahoo' }]);
  at('2026-04-09T02:00:00Z');
  yahoo.QUIET = { price: 96, at: '2026-04-08T20:00:00Z' };
  down.add('query1 QUIET closes');
  await go();
  expect('and is not the close of its day', [lock('QUIET'), unsaid('Quiet', '無法判斷：缺 04-07 的收盤價')], [[null, null, ['2026-04-07']], []]);
  const listed = withDb((d) => priceEditPage(d, new URLSearchParams({ security: String(id(d, 'QUIET')) }))).split('<tr');
  expect('nor listed as one', listed.filter((row) => row.includes('盤中價，不是收盤價')).map((row) => /\d{4}-\d\d-\d\d/.exec(row)?.[0]), ['2026-04-07']);
  down.clear();
  process.env.FENHAO_UNOFFICIAL_QUOTES = '';
  expect('with Yahoo off it is not asked', (await closes()).asked, []);
  process.env.FENHAO_UNOFFICIAL_QUOTES = 'yahoo,bluegamma,public';
  await go();
  expect('until the close replaces it', [lock('QUIET'), closeOf('QUIET', '2026-04-07')], [[false, null, []], { price: '95', source: 'yahoo-history' }]);

  // A session Yahoo has no close for. TOUCH has gaps of its own by now, but it has locked.
  at('2026-04-11T02:00:00Z');
  yahoo.TOUCH = yahoo.QUIET = { price: 97, at: '2026-04-10T20:00:00Z' };
  expect('a session without a close: asked for', (await closes()).asked, ['query1 QUIET closes']);
  expect('and still missing', lock('QUIET'), [null, null, ['2026-04-09']]);
  expect('not again within minutes', (await closes()).asked, []);
  minutes(11);
  expect('but later', (await closes()).asked, ['query1 QUIET closes']);
  withDb((d) => store(d, 'QUIET', '2026-04-09', 96.5, 'user'));
  expect('entered by hand', [lock('QUIET'), (await closes()).asked], [[false, null, []], []]);
  at('2026-04-15T02:00:00Z');
  expect('closes that are old: as of when', withDb((d) => accountPage(d, new URLSearchParams({ id: String(fcn) }))).includes('到 04-10 為止未鎖定'), true);

  // The whole history, loaded during a session.
  at('2026-04-08T15:00:00Z');
  const d = open();
  d.prepare('DELETE FROM security_prices WHERE security_id = ?').run(id(d, 'QUIET'));
  await backfillSecurity(d, id(d, 'QUIET'));
  d.close();
  expect('the session that is not over has no close', [closeOf('QUIET', '2026-04-07'), closeOf('QUIET', '2026-04-08')], [{ price: '95', source: 'yahoo-history' }, undefined]);

  // The limit itself, on a real socket: headers arrive, the body never does.
  expect('time limit', FETCH_TIMEOUT_MS, 20_000);
  const { createServer } = await import('node:http');
  const { fetchBondQuote } = await import('../src/bonds.js');
  const server = createServer((_, res) => void res.writeHead(200, { 'Content-Length': '10' }).write('x'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  let requests = 0;
  server.on('request', () => requests++);
  const realLimit = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => realLimit.call(AbortSignal, ms / 100);
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realTimeout;
  const stalled = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const name = await fetchInTime(stalled).then((r) => r.text()).then(() => 'answered', (e: Error) => e.name);
  expect('the limit covers the body', name, 'TimeoutError');
  requests = 0;
  expect('a stalled body is not retried', [await fetchBondQuote(stalled).then(() => '', (e: Error) => e.name), requests], ['TimeoutError', 1]);
  server.closeAllConnections();
  server.close();

  if (problems.length) {
    console.log(problems.join('\n'));
    process.exitCode = 1;
  }
}

if (process.argv[2] === 'run' && process.argv[1] === fileURLToPath(import.meta.url)) await main();
