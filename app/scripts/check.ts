/**
 * `npm test`: the whole app against the synthetic demo ledger, offline.
 *
 *   1. typecheck
 *   2. build the demo ledger in a throwaway LEDGER_HOME (`npm run demo`)
 *   3. cut a balance baseline and run `verify` against it
 *   4. start the server and GET every route -- plus one URL per account, class,
 *      bill and card -- expecting 200 and no NaN / undefined / Infinity in the
 *      rendered text
 *   5. sanity-check the numbers the dashboard shows (positive net worth,
 *      mortgage below the property's value, nothing unconverted)
 *   6. unofficial quote sources: off by default, refused before any request,
 *      and named on the dashboard as disabled
 *   7. official FX (Federal Reserve H.10) and Treasury rates, against fixtures (fetch mocked)
 *   8. CSV import: decoding, parsing, plan, commit, duplicates, undo; QIF and
 *      GnuCash import: every fixture reconciles with the file, re-import =
 *      duplicates, undo byte for byte, the web flow; card statements: every
 *      issuer's fixture adds up to its own totals, the reconciling matcher,
 *      commit and undo, the balance offer, the web flow and the CLI
 *   9. schema migrations: stamp, pre-migration backup, refusals, rollback,
 *      older JSON dumps migrated on restore
 *  10. export: JSON restored into an empty ledger (baseline green, tables
 *      identical), CSV complete, Beancount structurally valid, downloads
 *  11. PWA (manifest, icons, worker that never stores a page, offline page),
 *      every nav destination in the header, and a quick entry saved and refused
 *  12. configuration: the example seed files load, the loan engine's grace /
 *      rate-change / equal-principal schedules settle, app edits survive a
 *      re-seed; then each editor over HTTP (loans, property, policy marks,
 *      pension statements, bond terms, structured notes, manual prices):
 *      refusal re-displays the input (422), create / edit / delete, and the
 *      computed outputs (schedule, value on a date, XIRR, YTM, a note's
 *      buffer and status) equal what the seed-file path gives for the same inputs
 *
 * Nothing touches the network: FENHAO_OFFLINE=1 makes every fetch fail fast.
 *
 *   npm test                       full run
 *   npm test -- --keep             keep the temporary LEDGER_HOME for a look
 *   npm test -- --smoke URL        only step 4, against a server already running
 *                                  (its LEDGER_HOME must be in the environment)
 *   npm test -- --i18n             only the English crawl (englishUi): the demo in English, every
 *                                  page and variant, no Chinese anywhere (docs/i18n.md)
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { routePaths, entityUrls } from './crawl-paths.js';
import { ledgerToday } from '../src/today.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const smokeOnly = args.includes('--smoke') ? args[args.indexOf('--smoke') + 1] : undefined;
const i18nOnly = args.includes('--i18n');

let failures = 0;
const fail = (msg: string) => {
  failures++;
  console.log(`  ✗ ${msg}`);
};
const ok = (msg: string) => console.log(`  ✓ ${msg}`);

/**
 * Run `fn` with the clock at noon on `iso`, where the tests run: Date.now() and new Date()
 * only, until it returns or the promise it returns settles.
 */
function withClock<T>(iso: string, fn: () => T): T {
  const Real = Date;
  const at = Real.parse(`${iso}T12:00:00`);
  class Fixed extends Real {
    constructor(...a: unknown[]) {
      if (a.length === 0) super(at);
      else if (a.length === 1) super(a[0] as string);
      else super(...(a as [number, number]));
    }
    static override now(): number {
      return at;
    }
  }
  const back = () => {
    globalThis.Date = Real;
  };
  globalThis.Date = Fixed as DateConstructor;
  let r: T;
  try {
    r = fn();
  } catch (e) {
    back();
    throw e;
  }
  if (r instanceof Promise) return r.finally(back) as T;
  back();
  return r;
}

function run(title: string, cmd: string, cmdArgs: string[], env: NodeJS.ProcessEnv): string {
  console.log(`\n▸ ${title}`);
  const r = spawnSync(cmd, cmdArgs, { cwd: APP, env, encoding: 'utf8' });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  if (r.status !== 0) {
    console.log(out);
    fail(`${title} exited ${r.status}`);
  } else ok(title);
  return out;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

/**
 * The same pages in the states a redirect or a link puts them in: every route
 * with an error and with the flash parameters its POST handlers redirect with
 * (each page reads only its own), the report's presets and chart, an account's
 * chart ranges, the entry form preset to each kind of trade, the tax page for
 * a couple. Text that appears only in these states is checked too.
 */
async function variantUrls(dbPath?: string): Promise<string[]> {
  const { open } = await import('../src/db.js');
  const { PRESETS } = await import('../src/report.js');
  const { TRADE_KINDS } = await import('../src/entry.js');
  const db = open(dbPath);
  try {
    const one = (sql: string) => (db.prepare(sql).get() as { v: string | number } | undefined)?.v;
    const held = one('SELECT t.account_id AS v FROM trades tr JOIN transactions t ON t.id = tr.transaction_id GROUP BY t.account_id ORDER BY COUNT(*) DESC LIMIT 1');
    const top = one("SELECT name AS v FROM categories WHERE parent_id IS NULL ORDER BY id LIMIT 1");
    const month = one('SELECT substr(MAX(date), 1, 7) AS v FROM transactions WHERE bill_id IS NULL');
    const flash = 'saved=1&deleted=x&created=x&done=1&undone=1&removed=1&n=1&skipped=1&cats=x&kept=x&revoked=1&asserted=1&posted=x&changed=USD&derived=1&pc=changed';
    return [
      ...routePaths().flatMap((r) => [`${r}?error=x`, `${r}?${flash}`]),
      ...PRESETS.flatMap((p) => [`/report?preset=${p.key}`, `/report?preset=${p.key}&chart=1&scope=all`]),
      ...(top ? [`/report?preset=all&into=${encodeURIComponent(String(top))}`] : []),
      ...(held ? ['1m', '6m', 'ytd', '1y', '5y', 'max', 'all'].map((r) => `/account?id=${held}&range=${r}`) : []),
      ...Object.keys(TRADE_KINDS).map((k) => `/new?trade=${k}${held ? `&account=${held}` : ''}`),
      '/tax?people=2&married=1',
      ...(month ? [`/income?month=${month}`, `/transactions?month=${month}`] : []),
      '/settings?pcerror=x',
      '/settings?pc=changed',
    ];
  } finally {
    db.close();
  }
}

/**
 * Inline code the CSP would refuse: a <script> without src, an on*= handler
 * attribute, a <style> element, a javascript: URL. User text is HTML-escaped,
 * so none of these can appear in it as markup.
 */
const INLINE_CODE = /<script\b(?![^>]*\bsrc=)[^>]*>|<[a-z][^>]*\son[a-z]+\s*=[^>]*>|<style[\s>]|\b(?:href|src|action)\s*=\s*["']?\s*javascript:/i;

/** Visible text only: inline scripts legitimately say `undefined`. */
function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
}

/**
 * A session cookie when the server has a passcode, so `--smoke` checks the real
 * pages of a protected server -- a Docker container always has one -- rather
 * than ninety copies of the login form. The passcode is only stored hashed, so
 * it has to come from LEDGER_PASSCODE (as the CI container is started), or from
 * a hand-typed `.passcode` the server has not hashed yet.
 */
async function login(base: string): Promise<string | undefined> {
  const { passcodeStatus, passcodeFile, parseRecord } = await import('../src/passcode.js');
  if (!passcodeStatus().set) return undefined;
  let passcode = process.env.LEDGER_PASSCODE?.trim();
  if (!passcode) {
    const line = readFileSync(passcodeFile(), 'utf8').split('\n')[0]!.trim();
    if (parseRecord(line)) {
      fail('the passcode is stored hashed: set LEDGER_PASSCODE to log in for --smoke');
      return undefined;
    }
    passcode = line;
  }
  const res = await fetch(base + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ passcode }).toString(),
  });
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) fail(`login with the passcode failed: HTTP ${res.status}`);
  else ok('logged in with the passcode');
  return cookie;
}

async function smoke(base: string, dbPath?: string, pageCheck?: (url: string, text: string) => void): Promise<void> {
  console.log(`\n▸ GET every route on ${base}`);
  const urls = [...routePaths(), ...(await entityUrls(dbPath)), ...(await variantUrls(dbPath))];
  const cookie = await login(base);
  const headers: Record<string, string> = cookie ? { cookie } : {};
  let n = 0;
  for (const u of urls) {
    let res: Response;
    try {
      res = await fetch(base + u, { redirect: 'manual', headers });
    } catch (e) {
      fail(`${u}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    const html = await res.text();
    n++;
    if (res.status !== 200) {
      fail(`${u}: HTTP ${res.status}`);
      continue;
    }
    if (/name="passcode"/.test(html)) {
      fail(`${u}: got the login page (set LEDGER_PASSCODE or LEDGER_HOME to the server's)`);
      continue;
    }
    // The CSP refuses inline script (security.ts); a page that still carried one
    // would silently lose that behaviour in the browser.
    const inline = INLINE_CODE.exec(html);
    if (inline) fail(`${u}: inline code in the page: ${inline[0].slice(0, 80)}`);
    if (n === 1) {
      const csp = res.headers.get('content-security-policy') ?? '';
      if (!/script-src 'self';/.test(csp) || /script-src[^;]*unsafe-inline/.test(csp) || !/style-src 'self';/.test(csp))
        fail(`CSP still allows inline script or style elements: ${csp}`);
    }
    const text = visibleText(html);
    pageCheck?.(u, text);
    const bad = /\bNaN\b|\bundefined\b|\bInfinity\b|這一頁出錯了/.exec(text);
    if (bad) {
      const at = text.indexOf(bad[0]);
      fail(`${u}: "${bad[0]}" in page: …${text.slice(Math.max(0, at - 60), at + 40).replace(/\s+/g, ' ')}…`);
    }
  }
  ok(`${n} pages fetched`);
}

/** Numbers that would mean the engine or the generator is wrong. */
async function sanity(): Promise<void> {
  console.log('\n▸ sanity');
  const { open } = await import('../src/db.js');
  const { netWorthFrom } = await import('../src/networth.js');
  const D = await import('../src/decimal.js');
  const db = open();
  try {
    const nw = netWorthFrom(db);
    if (nw.unconverted.length) fail(`unconverted currencies: ${nw.unconverted.map((u) => u.currency).join(', ')}`);
    if (nw.total <= D.ZERO) fail(`net worth not positive: ${D.format(nw.total, 0)}`);
    const property = D.sum(nw.positions.filter((p) => p.assetClass === 'real_estate').map((p) => p.base));
    const mortgage = -D.sum(nw.positions.filter((p) => p.assetClass === 'loan').map((p) => p.base));
    if (mortgage > property) fail(`mortgage ${D.format(mortgage, 0)} exceeds property ${D.format(property, 0)}`);
    for (const p of nw.positions)
      if (p.assetClass === 'cash' && p.native < D.ZERO) fail(`${p.account} is overdrawn: ${D.format(p.native, 2)}`);
    const unpriced = nw.positions.filter((p) => !p.priced);
    if (unpriced.length) fail(`unpriced: ${unpriced.map((p) => p.account).join(', ')}`);
    ok(`net worth ${D.format(nw.total, 0)} (property ${D.format(property, 0)}, mortgage ${D.format(mortgage, 0)})`);

    // The account page's 配息 tile and its yearly table come from the same rows,
    // and the tiles decompose 總報酬 exactly.
    const { positionDistributions, positionPerformance } = await import('../src/performance.js');
    const { accountPage } = await import('../src/web/pages3.js');
    const dist = positionDistributions(db);
    let paying = 0;
    for (const p of positionPerformance(db)) {
      const rows = dist.get(p.accountId) ?? [];
      const sum = D.sum(rows.filter((r) => r.amount !== null).map((r) => r.amount!));
      if (p.income !== D.ZERO && sum !== p.income) fail(`${p.account}: 配息 ${D.format(p.income, 2)} but its rows sum to ${D.format(sum, 2)}`);
      if (p.realised + p.unrealised + p.income !== p.totalGain) fail(`${p.account}: realised + unrealised + income ≠ total gain`);
      if (p.income === D.ZERO || paying++) continue;
      const html = accountPage(db, new URLSearchParams({ id: String(p.accountId) }));
      if (!html.includes('每年配息') || !html.includes(`<b>${D.format(p.income, 0)}</b>`))
        fail(`${p.account}: the account page has no yearly distributions totalling ${D.format(p.income, 0)}`);
    }
    if (!paying) fail('no demo holding has distributions, so the yearly table is untested');
    else ok(`${paying} holdings with distributions: rows sum to 配息, tiles sum to 總報酬`);
  } finally {
    db.close();
  }
}

/**
 * Unofficial quote sources are opt-in: off by default, refused before any
 * request, and reported on the dashboard as disabled rather than as zero.
 */
async function sourceGating(): Promise<void> {
  console.log('\n▸ unofficial sources are opt-in');
  const S = await import('../src/sources.js');
  const { fetchYahoo, fetchFt, fetchFx } = await import('../src/market.js');
  const { fetchSofrSwap10Y } = await import('../src/rates.js');
  const { fetchBondQuote } = await import('../src/bonds.js');
  const { fetchYahooHistory } = await import('../src/history.js');
  const { fetchYahooDividends } = await import('../src/dividends.js');
  const saved = { list: process.env[S.ENV_VAR], offline: process.env.FENHAO_OFFLINE };
  try {
    delete process.env[S.ENV_VAR];
    if (S.enabledUnofficial().size) fail('an unofficial source is enabled by default');
    process.env[S.ENV_VAR] = 'yahoo, FT';
    if ([...S.enabledUnofficial()].sort().join() !== 'ft,yahoo') fail(`list parsing: ${[...S.enabledUnofficial()]}`);
    process.env[S.ENV_VAR] = 'all';
    if (S.enabledUnofficial().size !== Object.keys(S.UNOFFICIAL_SOURCES).length) fail('`all` does not enable every source');
    delete process.env[S.ENV_VAR];

    // Every fetcher refuses before touching the network (the error is not the offline one).
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['fetchYahoo', () => fetchYahoo('AAPL')],
      ['fetchFx', () => fetchFx('USD', 'TWD')],
      ['fetchFt', () => fetchFt('LU0000000000:USD')],
      ['fetchSofrSwap10Y', () => fetchSofrSwap10Y()],
      ['fetchBondQuote', () => fetchBondQuote('https://example.invalid/bond-000000000')],
      ['fetchYahooHistory', () => fetchYahooHistory('AAPL')],
      ['fetchYahooDividends', () => fetchYahooDividends('2330.TW', 0)],
    ];
    for (const [name, call] of calls) {
      const e = await call().then(
        () => null,
        (err: unknown) => err,
      );
      if (!S.isSourceDisabled(e)) fail(`${name} did not refuse with SourceDisabledError: ${String(e)}`);
    }

    // The demo holds USD, whose rate comes from the official H.10 file, so
    // Yahoo being off does not hold it back. A currency H.10 does not publish
    // would still need Yahoo, and the dashboard would say so.
    delete process.env.FENHAO_OFFLINE;
    const { open } = await import('../src/db.js');
    const { dashboard } = await import('../src/web/pages.js');
    const { h10Covers } = await import('../src/h10.js');
    if (!h10Covers('USD', 'TWD') || !h10Covers('JPY', 'TWD') || h10Covers('PHP', 'TWD') || !h10Covers('TWD', 'USD') || !h10Covers('EUR', 'GBP')) fail('h10Covers is wrong about USD / JPY / PHP');
    const db = open();
    try {
      const needs = S.disabledNeeds(db);
      if (needs.some((n) => n.currencies.includes('USD')))
        fail(`disabledNeeds still sends USD to Yahoo: ${JSON.stringify(needs)}`);
      if (needs.length && !dashboard(db).includes('價格來源未啟用')) fail('dashboard does not say the price source is disabled');
    } finally {
      db.close();
    }
    ok('off by default, refused before any request, shown as disabled');
  } finally {
    if (saved.list === undefined) delete process.env[S.ENV_VAR];
    else process.env[S.ENV_VAR] = saved.list;
    if (saved.offline === undefined) delete process.env.FENHAO_OFFLINE;
    else process.env.FENHAO_OFFLINE = saved.offline;
  }
}

/**
 * The official FX source (h10.ts), against a made-up release file instead of the
 * network: quote direction of each series, the cross through USD, holidays skipped
 * (never zero, the last known rate carries), provenance, revisions, and precedence
 * over other sources' rows. Then the Treasury CSV the 10-year rate comes from.
 */
async function officialRates(home: string): Promise<void> {
  console.log('\n▸ official FX and Treasury rates (fixtures)');
  const { open } = await import('../src/db.js');
  const { refreshH10Fx, H10_URL } = await import('../src/h10.js');
  const { fetchTreasury10Y, parseTreasuryCsv } = await import('../src/rates.js');
  const { fxTable, fxDetail } = await import('../src/networth.js');
  const D = await import('../src/decimal.js');
  const { h10Xml, h10Zip, zip } = await import('./h10-fixture.js');
  const { crc32 } = await import('../src/unzip.js');
  const TWD: Array<[string, string | null]> = [
    ['2026-06-01', '30.0000'],
    ['2026-09-01', '31.0000'],
    ['2026-10-08', '32.0000'],
    ['2026-10-09', '32.5000'],
    ['2026-10-12', null], // a US holiday
    ['2026-10-13', '32.4000'],
  ];
  const file = {
    // The monthly series sits next to the daily one; the name tells them apart.
    'RXI_N.M.TA': [['2026-10-31', '99.0000']] as typeof TWD,
    'RXI_N.B.TA': TWD,
    'RXI_N.B.JA': [['2026-10-08', '150.00'], ['2026-10-09', null], ['2026-10-13', '160.00']] as typeof TWD,
    // USD per EUR: the other direction.
    'RXI$US_N.B.EU': [['2026-10-08', '1.1000'], ['2026-10-09', '1.2000'], ['2026-10-13', '1.1500']] as typeof TWD,
  };
  let answer: () => Response = () => new Response(h10Zip(file));
  const requested: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    requested.push(String(input));
    return answer();
  }) as typeof fetch;
  const db = open(join(home, 'h10-check.sqlite'));
  try {
    for (const c of ['TWD', 'USD', 'JPY', 'EUR', 'GBP', 'XAU'])
      db.prepare('INSERT OR IGNORE INTO currencies (code, name) VALUES (?, ?)').run(c, c);
    const seed = db.prepare("INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, ?, 'TWD', ?, ?)");
    // A rate another source wrote for the same date is left alone. What FRED wrote stays
    // as it is when the Board says the same, and gives way when the Board revised it.
    seed.run('2026-10-13', 'EUR', '40', 'yahoo');
    seed.run('2026-10-08', 'EUR', '35.200000', 'fred:DEXTAUS/DEXUSEU');
    seed.run('2026-10-09', 'EUR', '38.000000', 'fred:DEXTAUS/DEXUSEU');
    const all = () => JSON.stringify(db.prepare('SELECT * FROM fx_rates ORDER BY base, quote, date').all());

    // A file that cannot be read whole writes nothing and says why for each currency.
    const good = h10Zip(file);
    const before = all();
    if (crc32(Buffer.from('123456789')) !== 0xcbf43926) fail('CRC-32 is not the ZIP one');
    const xml = h10Xml(file);
    const withXml = (text: string) => () => new Response(zip({ 'H10_data.xml': text }));
    const altered = zip({ 'H10_data.xml': xml }, true);
    altered.write('39', altered.indexOf('32.5000'), 'latin1');
    // Same length, another checksum in the directory.
    const mismatched = Buffer.from(good);
    mismatched.writeUInt32LE(1, mismatched.lastIndexOf('PK\x01\x02', undefined, 'latin1') + 16);
    const twdOnly = (obs: string) => `<?xml version="1.0"?><m:G><kf:Series SERIES_NAME="RXI_N.B.TA">${obs}</kf:Series></m:G>`;
    const obsTag = (date: string, value: string) => `<frb:Obs OBS_STATUS="A" OBS_VALUE="${value}" TIME_PERIOD="${date}" />`;
    const broken: Array<[string, () => Response]> = [
      ['one digit changed', () => new Response(altered)],
      ['a wrong checksum', () => new Response(mismatched)],
      // TWD runs into JPY: 150 yen would be filed as the dollar's price in Taiwan dollars.
      ['a lost closing tag', withXml(xml.replace(/(RXI_N\.B\.TA"[\s\S]*?)<\/kf:Series>/, '$1'))],
      ['an empty base series before another', withXml(xml.replace(/(SERIES_NAME="RXI_N\.B\.TA"[^>]*)>[\s\S]*?<\/kf:Series>/, '$1/>'))],
      ['no end of the document', withXml(xml.replace('</message:MessageGroup>', ''))],
      ['a rate inside a comment', withXml(twdOnly(`<!-- ${obsTag('2026-10-08', '39')} -->${obsTag('2026-10-09', '32')}`))],
      ['a base series twice', withXml(xml.replace(/<kf:Series [^>]*RXI_N\.B\.TA[\s\S]*?<\/kf:Series>/, '$&$&'))],
      ['two values for one day', withXml(twdOnly(obsTag('2026-10-08', '32') + obsTag('2026-10-08', '150')))],
      ['a day that does not exist', withXml(twdOnly(obsTag('2026-02-30', '32')))],
      ['a value that is not a number', withXml(twdOnly(obsTag('2026-10-08', 'x')))],
      ['an error page', () => new Response('<html>', { status: 406 })],
      ['HTML with status 200', () => new Response('<html>'.repeat(50))],
      ['a cut-off archive', () => new Response(good.subarray(0, good.length - 60))],
      ['an archive without the data', () => new Response(zip({ 'other.xml': 'x' }))],
      ['data that stops in the middle', () => new Response(zip({ 'H10_data.xml': '<kf:Series SERIES_NAME="RXI_N.B.TA"><frb:Obs OBS_STATUS="A" OBS_VALUE="1" TIME_PERIOD="2026-10-08" />' }))],
      ['a file without the base currency', () => new Response(h10Zip({ 'RXI_N.B.JA': file['RXI_N.B.JA'] }))],
    ];
    for (const [what, res] of broken) {
      answer = res;
      const r = await refreshH10Fx(db, ['USD', 'JPY'], { from: '2026-10-01' });
      if (r.pairs.length || r.failed.length !== 2 || r.failed.some((f) => !f.error)) fail(`H.10, ${what}: ${JSON.stringify(r)}`);
      if (all() !== before) fail(`H.10, ${what}: rates were written`);
    }
    answer = () => new Response(h10Zip(file));

    requested.length = 0;
    const r = await refreshH10Fx(db, ['USD', 'JPY', 'EUR', 'GBP', 'XAU'], { from: '2026-10-01' });
    const expect = (c: string, d: string, want: string | null, source?: string) => {
      const got = db.prepare("SELECT rate, source FROM fx_rates WHERE base = ? AND quote = 'TWD' AND date = ?").get(c, d) as { rate: string; source: string } | undefined;
      if ((got?.rate ?? null) !== want) fail(`H.10 ${c} ${d}: got ${got?.rate ?? 'none'}, want ${want ?? 'none'}`);
      if (source && got && got.source !== source) fail(`H.10 ${c} ${d}: source ${got.source}, want ${source}`);
    };
    expect('USD', '2026-10-09', '32.500000', 'h10:RXI_N.B.TA');
    expect('USD', '2026-10-12', null);
    expect('USD', '2026-10-31', null);
    expect('USD', '2026-09-01', null);
    expect('JPY', '2026-10-08', D.toString(D.div(D.parse('32'), D.parse('150')), 6), 'h10:RXI_N.B.TA/RXI_N.B.JA');
    expect('JPY', '2026-10-09', null);
    expect('EUR', '2026-10-08', '35.200000', 'fred:DEXTAUS/DEXUSEU');
    expect('EUR', '2026-10-09', '39.000000', 'h10:RXI_N.B.TA/RXI$US_N.B.EU');
    expect('EUR', '2026-10-13', '40', 'yahoo');
    // What the refresh shows is what the ledger holds, not what was downloaded and turned down.
    const eur = r.pairs.find((p) => p.currency === 'EUR')!;
    if (JSON.stringify([eur.latest, eur.points, eur.previous]) !== JSON.stringify([{ date: '2026-10-13', rate: '40', source: 'yahoo' }, 1, '39.000000'])) fail(`H.10 result beside a Yahoo rate: ${JSON.stringify(eur)}`);
    if (!r.unsupported.includes('XAU')) fail(`XAU not reported unsupported: ${JSON.stringify(r)}`);
    if (r.failed.map((f) => f.currency).join() !== 'GBP') fail(`a series the file lacks is not reported as failed: ${JSON.stringify(r.failed)}`);
    if (requested.join() !== H10_URL) fail(`one file should serve every currency: ${requested}`);
    // The holiday carries the last known rate; it never reads as zero or missing.
    const onHoliday = fxTable(db, '2026-10-12').get('USD');
    if (onHoliday !== D.parse('32.5')) fail(`USD on the holiday: ${onHoliday === undefined ? 'missing' : D.toString(onHoliday)}`);
    if (fxDetail(db).get('USD')?.date !== '2026-10-13') fail('fxDetail does not carry the rate date');
    // A later run takes over what the Board revised in the last two months, and no more.
    TWD[0]![1] = '30.5000';
    TWD[1]![1] = '31.5000';
    TWD[3]![1] = '32.6000';
    await refreshH10Fx(db, ['USD']);
    expect('USD', '2026-06-01', null);
    expect('USD', '2026-09-01', '31.500000');
    expect('USD', '2026-10-09', '32.600000');
    // Pairs with nothing to store are failures, whoever asks.
    answer = () => new Response(h10Zip({ 'RXI_N.B.TA': [['2026-10-08', '0.0000001'], ['2026-10-13', '32.4000']], 'RXI_N.B.JA': [['2026-10-09', '150.00']] }));
    const snapshot = all();
    const none = await refreshH10Fx(db, ['USD', 'JPY'], { from: '2026-10-01' });
    if (none.pairs.length || none.failed.length !== 2 || all() !== snapshot) fail(`H.10, a rate of zero or none: ${JSON.stringify(none)}`);
    // Multiplied before dividing: 1400 x 1.1005, by hand. And a base quoted the other way round.
    db.prepare("INSERT OR IGNORE INTO currencies (code, name) VALUES ('KRW', 'KRW')").run();
    const based = async (base: string, c: string, data: Parameters<typeof h10Zip>[0]) => {
      db.prepare("INSERT INTO meta (key, value) VALUES ('base_currency', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(base);
      answer = () => new Response(h10Zip(data));
      return (await refreshH10Fx(db, [c], { from: '2026-10-01' })).pairs[0]?.latest.rate;
    };
    const legs = { 'RXI_N.B.KO': [['2026-10-08', '1400.00']], 'RXI$US_N.B.EU': [['2026-10-08', '1.1005']], 'RXI$US_N.B.UK': [['2026-10-08', '1.3206']] } as Parameters<typeof h10Zip>[0];
    const crosses = [await based('KRW', 'EUR', legs), await based('EUR', 'GBP', legs), await based('EUR', 'USD', legs), await based('EUR', 'KRW', legs)];
    // 1 / 142.44 is just under 0.0070205: rounded once, not through nine places.
    const jpy = await based('USD', 'JPY', { 'RXI_N.B.JA': [['2026-10-08', '142.44']] });
    if (jpy !== '0.007020') fail(`H.10, rounded twice: ${jpy}`);

    // What FRED supplied: kept when the Board says the same, by the old arithmetic or the
    // new, and replaced when the Board changed it, even by one in the last place.
    const supplied = async (what: string, base: string, c: string, rate: string, data: Parameters<typeof h10Zip>[0], want: [rate: string, kept: boolean]) => {
      const row = () => db.prepare("SELECT rate, source FROM fx_rates WHERE base = ? AND quote = ? AND date = '2026-10-08'").get(c, base) as { rate: string; source: string };
      db.prepare('DELETE FROM fx_rates WHERE base = ? AND quote = ?').run(c, base);
      db.prepare("INSERT INTO fx_rates (date, base, quote, rate, source) VALUES ('2026-10-08', ?, ?, ?, 'fred:OLD')").run(c, base, rate);
      for (const points of [want[1] ? 0 : 1, 0]) {
        db.prepare("INSERT INTO meta (key, value) VALUES ('base_currency', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(base);
        answer = () => new Response(h10Zip(data));
        const ran = (await refreshH10Fx(db, [c], { from: '2026-10-01' })).pairs[0]!;
        const got = row();
        if (got.rate !== want[0] || got.source.startsWith('fred:') !== want[1] || ran.points !== points || ran.latest.rate !== got.rate || ran.latest.source !== got.source)
          fail(`FRED row, ${what} (${points}): ${JSON.stringify([got, ran])}`);
      }
    };
    const yen = (v: string) => ({ 'RXI_N.B.JA': [['2026-10-08', v]] }) as Parameters<typeof h10Zip>[0];
    await supplied('unchanged', 'USD', 'JPY', '0.006667', yen('150.00'), ['0.006667', true]);
    await supplied('a small revision', 'USD', 'JPY', '0.006667', yen('149.98'), ['0.006668', false]);
    await supplied('a small revision, the other way', 'JPY', 'USD', '150.000000', yen('149.98'), ['149.980000', false]);
    await supplied('the same number written shorter', 'TWD', 'EUR', '35.2', { 'RXI_N.B.TA': [['2026-10-08', '32.0000']], 'RXI$US_N.B.EU': [['2026-10-08', '1.1000']] }, ['35.2', true]);
    await supplied('the old rounding', 'KRW', 'EUR', '1540.699999', legs, ['1540.699999', true]);

    // Another process stores a rate just before the write: it stands, and is what is reported.
    const other = open(join(home, 'h10-check.sqlite'));
    const begin = db.transaction.bind(db);
    other.pragma('busy_timeout = 0');
    for (const [what, before, theirs] of [['an empty day', null, 'yahoo'], ['a planned revision', 'fred:OLD', 'yahoo'], ['a planned revision', 'fred:OLD', 'manual']] as const) {
      db.prepare("DELETE FROM fx_rates WHERE base = 'JPY' AND quote = 'USD'").run();
      if (before) db.prepare("INSERT INTO fx_rates (date, base, quote, rate, source) VALUES ('2026-10-08', 'JPY', 'USD', '0.005000', ?)").run(before);
      await based('USD', 'GBP', legs);
      answer = () => new Response(h10Zip(yen('150.00')));
      db.transaction = ((f: () => unknown) => {
        other.prepare("INSERT INTO fx_rates (date, base, quote, rate, source) VALUES ('2026-10-08', 'JPY', 'USD', '0.0071', ?) ON CONFLICT DO UPDATE SET rate = excluded.rate, source = excluded.source").run(theirs);
        return begin(() => {
          // Locked from the first read: nobody else can write until this commits.
          let locked = false;
          try {
            other.exec('BEGIN IMMEDIATE; ROLLBACK');
          } catch {
            locked = true;
          }
          if (!locked) fail('H.10 reads the stored rates before it holds the write lock');
          return f();
        });
      }) as typeof db.transaction;
      const raced = (await refreshH10Fx(db, ['JPY'], { from: '2026-10-01' })).pairs[0];
      db.transaction = begin as typeof db.transaction;
      const row = db.prepare("SELECT rate, source FROM fx_rates WHERE base = 'JPY' AND quote = 'USD'").all();
      if (JSON.stringify(row) !== JSON.stringify([{ rate: '0.0071', source: theirs }]) || raced?.points !== 0 || raced.latest.source !== theirs || raced.latest.rate !== '0.0071')
        fail(`H.10, ${what} taken by another process: ${JSON.stringify([row, raced])}`);
    }
    other.close();
    db.prepare("DELETE FROM fx_rates WHERE quote = 'USD'").run();
    if (crosses.join() !== '1540.700000,1.200000,0.908678,0.000649') fail(`H.10 crosses: ${crosses}`);
    answer = () => new Response(h10Zip(file));
    db.prepare("INSERT INTO meta (key, value) VALUES ('base_currency', 'USD') ON CONFLICT(key) DO UPDATE SET value = 'USD'").run();
    await refreshH10Fx(db, ['EUR', 'JPY'], { from: '2026-10-08' });
    const usd = db.prepare("SELECT base, rate, source FROM fx_rates WHERE quote = 'USD' AND date = '2026-10-08' ORDER BY base").all();
    if (JSON.stringify(usd) !== JSON.stringify([{ base: 'EUR', rate: '1.100000', source: 'h10:RXI$US_N.B.EU' }, { base: 'JPY', rate: '0.006667', source: 'h10:RXI_N.B.JA' }])) fail(`H.10 with a USD base: ${JSON.stringify(usd)}`);

    // Treasury: the column is found by name, because years differ in which ones they have.
    const csv: Record<string, string> = {
      2025: 'Date,"1 Mo","1.5 Month","10 Yr","30 Yr"\n12/31/2025,3.74,3.75,4.18,4.84\n12/30/2025,3.70,,4.14,4.81',
      2026: 'Date,"1 Mo","10 Yr"\n01/05/2026,3.70,4.20\n01/02/2026,3.72,',
    };
    globalThis.fetch = (async (input: unknown) => {
      const y = new URL(String(input)).searchParams.get('field_tdr_date_value')!;
      return new Response(csv[y] ?? 'not found', { status: csv[y] ? 200 : 404 });
    }) as typeof fetch;
    const got = async (from: string, today: string) => (await fetchTreasury10Y(from, today)).map((p) => `${p.date} ${D.toString(p.rate, 4)}`).join();
    const want = '2025-12-31 0.0418,2026-01-05 0.0420';
    if ((await got('2025-12-31', '2026-03-01')) !== want) fail(`Treasury: ${await got('2025-12-31', '2026-03-01')}`);
    if ((await got('2026-01-03', '2027-01-04')) !== '2026-01-05 0.0420') fail('Treasury: a new year without a file yet is not an error');
    if ((await got('2026-01-03', '2027-03-01').catch((e: Error) => e.message)) !== 'HTTP 404') fail('Treasury: a missing year was passed over');
    if ((await got('2026-01-03', '2027-01-07').catch((e: Error) => e.message)) !== '2026-01-05 0.0420') fail('Treasury: the seventh of January is still the first week');
    if ((await got('2026-01-03', '2027-01-08').catch((e: Error) => e.message)) !== 'HTTP 404') fail('Treasury: a year without a file after its first week was passed over');
    if ((await got('2024-12-31', '2026-01-05').catch((e: Error) => e.message)) !== 'HTTP 404') fail('Treasury: a missing earlier year was passed over in January');
    // Last year's file sent for the new year is not the new year's: refused, in its first week too.
    csv[2027] = csv[2026]!;
    for (const today of ['2027-01-01', '2027-01-08'])
      if (!/01\/05\/2026/.test(await got('2026-01-03', today).catch((e: Error) => e.message))) fail(`Treasury: the 2026 file was taken for 2027 on ${today}`);
    delete csv[2027];
    csv[2025] = 'Date,"1 Mo","10 Yr"';
    if (!/2025/.test(await got('2025-12-31', '2026-03-01').catch((e: Error) => e.message))) fail('Treasury: an empty earlier year was passed over');
    const head = 'Date,"1 Mo","10 Yr","30 Yr"\n';
    const bad: Array<[string, string]> = [
      ['a page that is not the CSV', '<!doctype html>'],
      ['a row with one cell missing', `${head}03/16/2026,4.10,4.80`],
      ['a column twice', 'Date,"10 Yr","10 Yr"\n03/16/2026,4.10,4.80'],
      ['a day that does not exist', `${head}02/30/2026,3.7,4.1,4.8`],
      ['another year', `${head}03/16/2025,3.7,4.1,4.8`],
      ['a day to come', `${head}03/18/2026,3.7,4.1,4.8`],
      ['two values for one day', `${head}03/16/2026,3.7,4.1,4.8\n03/16/2026,3.7,4.2,4.8`],
      ['a value that is not a number', `${head}03/16/2026,3.7,x,4.8`],
    ];
    for (const [what, text] of bad) {
      let read = true;
      try {
        parseTreasuryCsv(text, 2026, '2026-03-17');
      } catch {
        read = false;
      }
      if (read) fail(`Treasury: ${what} was accepted`);
    }
    ok('quote directions, USD cross, holidays, provenance, revisions, precedence, broken files, Treasury years');
  } finally {
    globalThis.fetch = realFetch;
    db.close();
  }
}

/**
 * Which elapsed days of a range accrual have a fixing: a weekend takes the Friday before
 * it, also while that Friday is the newest one; a weekday without a fixing is missing, and
 * so is every day after it. Fixed dates, so it holds whatever day the check runs on.
 */
async function accrualFixings(): Promise<void> {
  console.log('\n▸ range accrual fixings over a weekend');
  const { open } = await import('../src/db.js');
  const { accrual, SOFR_CMS_10Y } = await import('../src/rates.js');
  const before = failures;
  // 2026-12-10 is a Thursday, 12-18 a Friday. Friday's rate is above the strike, so a
  // weekend that takes it is resolved and does not accrue.
  const week: Array<[string, string]> = [
    ...['10', '11', '14', '15', '16', '17'].map((d): [string, string] => [`2026-12-${d}`, '0.039']),
    ['2026-12-18', '0.041'],
  ];
  const expect = (what: string, fixings: Array<[string, string]>, today: string, want: [observed: number, estimated: number, accruing: number, unknown: number], firstCoupon = '2026-12-10', source = 'synthetic:check') => {
    const db = open(':memory:');
    try {
      const put = db.prepare('INSERT INTO reference_rates (series, date, rate, source) VALUES (?, ?, ?, ?)');
      for (const [date, rate] of fixings) put.run(SOFR_CMS_10Y, date, rate, source);
      const a = accrual(db, { strike: '0.04', firstCoupon, frequency: 4, today });
      const got = [a.observedDays, a.estimatedDays, a.accruingDays, a.unknownDays];
      if (got.join() !== want.join()) fail(`accrual, ${what}: observed/estimated/accruing/unknown ${got.join('/')}, expected ${want.join('/')}`);
      if (a.observedDays + a.estimatedDays + a.unknownDays + a.futureDays !== a.totalDays) fail(`accrual, ${what}: the days do not add up to ${a.totalDays}`);
    } finally {
      db.close();
    }
  };
  const noFriday = week.slice(0, -1);
  expect('Friday', week, '2026-12-18', [9, 0, 8, 0]);
  expect('Saturday', week, '2026-12-19', [10, 0, 8, 0]);
  expect('Sunday', week, '2026-12-20', [11, 0, 8, 0]);
  expect('Monday without a fixing', week, '2026-12-21', [11, 0, 8, 1]);
  expect('Tuesday, still none since Friday', week, '2026-12-22', [11, 0, 8, 2]);
  expect('the next weekend, still none since Friday', week, '2026-12-27', [11, 0, 8, 7]);
  expect('Monday with its fixing', [...week, ['2026-12-21', '0.039']], '2026-12-21', [12, 0, 9, 0]);
  expect('Sunday after a Friday without a fixing', noFriday, '2026-12-20', [8, 0, 8, 3]);
  expect('Sunday after an estimated Friday', week, '2026-12-20', [0, 11, 8, 0], '2026-12-10', 'estimated:UST10Y+15.0bp');
  expect('a period opening on the weekend', week, '2026-12-20', [2, 0, 0, 0], '2026-12-19');
  expect('no fixing at all', [], '2026-12-20', [0, 0, 0, 11]);
  if (failures === before) ok("a weekend takes Friday's fixing (observed or estimated) while it is the newest; a missing weekday and the days after it stay unknown");
}

/**
 * The demo's invented data stays apart from everything else: it refuses a ledger
 * holding anyone's securities or rates before writing a row, and a refresh neither
 * extends its made-up reference rate nor calibrates an estimate on it.
 */
async function demoIsolation(home: string, env: NodeJS.ProcessEnv): Promise<void> {
  console.log('\n▸ demo data stays apart');
  const { open } = await import('../src/db.js');
  const { initDatabase } = await import('../src/init.js');
  const { generateDemo } = await import('../src/demo.js');
  const { refreshReferenceRates, SOFR_CMS_10Y } = await import('../src/rates.js');
  const { disabledNeeds, ENV_VAR } = await import('../src/sources.js');
  const { saveAccount } = await import('../src/accounts.js');
  type Db = ReturnType<typeof open>;
  const tables = (db: Db) =>
    JSON.stringify(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((t) => [
        t.name,
        db.prepare(`SELECT * FROM "${t.name}"`).all(),
      ]),
    );
  const rates = (db: Db) => db.prepare('SELECT series, date, rate, source FROM reference_rates ORDER BY series, date').all() as Array<{ date: string; rate: string; source: string }>;
  const addSecurity = (db: Db, symbol: string) => {
    const id = db
      .prepare("INSERT INTO securities (name, asset_class, currency, quote_symbol, quote_source, auto_quote) VALUES (?, 'equity', 'USD', ?, 'yahoo', 1)")
      .run(`Existing ${symbol}`, symbol).lastInsertRowid;
    db.prepare("INSERT INTO security_prices (security_id, date, price, source) VALUES (?, '2026-11-05', '10', 'manual')").run(id);
  };
  const occupied: Array<[string, (db: Db) => void]> = [
    ['a security with a demo symbol', (db) => addSecurity(db, 'DEMO-SMT')],
    ['an unrelated DEMO- security', (db) => addSecurity(db, 'DEMO-OTHER')],
    ['a stored reference rate', (db) => void db.prepare("INSERT INTO reference_rates (series, date, rate, source) VALUES (?, '2026-11-05', '0.04', 'bluegamma')").run(SOFR_CMS_10Y)],
    ['a property', (db) => void db.prepare("INSERT INTO properties (name, currency, acquired_date, purchase_price) VALUES ('Existing flat', 'TWD', '2020-01-01', 100)").run()],
    ['a loan', (db) => void db.prepare("INSERT INTO loans (name, currency, principal, term_months, annual_rate, first_payment_date, monthly_payment) VALUES ('Existing loan', 'TWD', 120000, 12, '0.02', '2026-01-05', 10109)").run()],
    ['a cash account', (db) => void saveAccount(db, { name: 'Existing cash', currency: 'TWD', assetClass: 'cash' })],
  ];
  for (const [what, seed] of occupied) {
    const db = open(':memory:');
    try {
      initDatabase(db);
      seed(db);
      const before = tables(db);
      let error = '';
      try {
        generateDemo(db, { today: '2026-11-06', base: 'USD' });
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      if (!error.startsWith('refusing to write demo data')) fail(`demo over ${what}: ${error || 'not refused'}`);
      if (tables(db) !== before) fail(`demo over ${what} changed the ledger`);
    } finally {
      db.close();
    }
  }

  // The same through the command, which runs init (settings, seeds) before the demo.
  // Not spawnSync: dozens of runs would block this process past the test server's
  // keep-alive, and the next check's first request would go out on a closed socket.
  const cli = async (dir: string, flags: string[], today = '2026-11-06') => {
    const cliEnv: NodeJS.ProcessEnv = { ...env, LEDGER_HOME: dir, DEMO_TODAY: today };
    delete cliEnv.LEDGER_DB;
    const p = spawn(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'demo', ...flags], { cwd: APP, env: cliEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    p.stderr.setEncoding('utf8').on('data', (d: string) => (out += d));
    const status = await new Promise<number | null>((resolve, reject) => p.once('error', reject).once('close', resolve));
    return { status, out };
  };
  const read = <T>(path: string, f: (db: Db) => T): T => {
    const db = open(path);
    try {
      return f(db);
    } finally {
      db.close();
    }
  };
  for (const [i, [what, seed]] of occupied.entries()) {
    const dir = join(home, `demo-occupied-${i}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'ledger.sqlite');
    const before = read(path, (db) => {
      initDatabase(db);
      seed(db);
      return tables(db);
    });
    for (const flags of [[], ['--base', 'USD', '--locale', 'en']]) {
      const r = await cli(dir, flags);
      const label = `npm run demo ${flags.join(' ')} over ${what}`;
      if (r.status !== 1 || !r.out.includes('refusing to write demo data')) fail(`${label}: exit ${r.status}\n${r.out}`);
      if (read(path, tables) !== before) fail(`${label} changed the ledger`);
    }
  }
  // Somebody's seed file, whatever it says about the demo, and flags that make no
  // sense: refused with every file as it was, on an empty ledger and with none yet.
  const mark = 'Written by the fenhao demo generator.'; // how demos of early November 2026 signed theirs
  const line = { code: 'X', name: 'Test', symbol: 'XYZ', initial: '10', date: '2026-01-01' };
  const refusals: Array<{ what: string; says: string; file?: string; seed?: unknown; flags?: string[]; today?: string }> = [
    { what: 'a structured.json', says: 'next to', file: 'structured.json', seed: { products: [], underlyings: [line] } },
    { what: 'a marked loans.json', says: 'next to', file: 'loans.json', seed: [{ _comment: mark, name: 'Demo mortgage' }, { name: 'Mine' }] },
    { what: 'a marked insurance.json with a mark added', says: 'next to', file: 'insurance.json', seed: { _comment: mark, marks: [{ account: 'Mine', date: '2026-01-01', value: '12345', source: 'Annual statement' }], adjustmentIds: [] } },
    { what: 'a marked insurance.json with adjustments', says: 'next to', file: 'insurance.json', seed: { _comment: mark, marks: [], adjustmentIds: [1] } },
    { what: 'a pension.json', says: 'next to', file: 'pension.json', seed: [] },
    { what: 'a structured.JSON', says: 'next to', file: 'structured.JSON', seed: { products: [], underlyings: [line] } },
    { what: 'a marked insurance.JsOn', says: 'next to', file: 'insurance.JsOn', seed: { _comment: mark, marks: [], adjustmentIds: [1] } },
    { what: 'a blank --base', says: 'TWD and USD only', flags: ['--base', '   ', '--locale', 'en'] },
    { what: '--base without a value', says: 'TWD and USD only', flags: ['--base', '--locale', 'en'] },
    { what: 'an unknown --locale', says: 'unknown locale', flags: ['--base', 'USD', '--locale', 'fr'] },
    { what: 'a date that does not exist', says: 'DEMO_TODAY', today: '2026-02-30' },
  ];
  for (const [i, c] of refusals.entries())
    for (const fresh of [true, false]) {
      const dir = join(home, `demo-refused-${i}-${fresh ? 'fresh' : 'empty'}`);
      const path = join(dir, 'ledger.sqlite');
      mkdirSync(join(dir, 'seed'), { recursive: true });
      const before = fresh ? '' : read(path, (db) => (initDatabase(db), tables(db)));
      const file = c.file ? join(dir, 'seed', c.file) : null;
      const bytes = JSON.stringify(c.seed);
      if (file) writeFileSync(file, bytes);
      for (const flags of c.flags ? [c.flags] : [[], ['--base', 'USD', '--locale', 'en']]) {
        const r = await cli(dir, flags, c.today);
        const label = `demo with ${c.what} (${fresh ? 'no ledger' : 'empty ledger'}, flags "${flags.join(' ')}")`;
        if (r.status !== 1 || !r.out.includes(c.says)) fail(`${label}: exit ${r.status}\n${r.out}`);
        if (file && (!existsSync(file) || readFileSync(file, 'utf8') !== bytes)) fail(`${label} changed the seed file`);
        if (fresh ? existsSync(path) : read(path, tables) !== before) fail(`${label} ${fresh ? 'made' : 'changed'} the ledger`);
      }
    }
  {
    // An initialised, empty ledger is still welcome, beside an empty seed folder
    // too, and the flags take effect.
    const dir = join(home, 'demo-empty');
    mkdirSync(join(dir, 'seed'), { recursive: true });
    const path = join(dir, 'ledger.sqlite');
    read(path, (db) => initDatabase(db));
    const r = await cli(dir, ['--base', 'USD']);
    const base = read(path, (db) => db.prepare("SELECT value FROM meta WHERE key = 'base_currency'").get() as { value: string } | undefined);
    if (r.status !== 0 || base?.value !== 'USD') fail(`demo on an empty ledger: exit ${r.status}, base ${base?.value}\n${r.out}`);
  }

  // Treasury and bluegamma fixtures; a request the case does not expect shows in `requested`.
  // As the Treasury does it: one file a year, with that year's days up to today, and no
  // file before the first of them.
  const treasury = [['2026-11-05', '3.99'], ['2026-11-06', '4.00'], ['2026-11-09', '4.01'], ['2027-01-04', '4.05'], ['2027-01-05', '4.06']] as const;
  const requested: string[] = [];
  const realFetch = globalThis.fetch;
  const savedSources = process.env[ENV_VAR];
  globalThis.fetch = (async (input: unknown) => {
    const { hostname, searchParams } = new URL(String(input));
    requested.push(hostname);
    if (hostname === 'home.treasury.gov') {
      const [year, today] = [searchParams.get('field_tdr_date_value')!, ledgerToday()];
      const rows = treasury.filter(([d]) => d.startsWith(year) && d <= today).map(([d, y]) => `${d.slice(5, 7)}/${d.slice(8)}/${year},${y}\n`);
      return rows.length ? new Response(`Date,"10 Yr"\n${rows.reverse().join('')}`) : new Response('not found', { status: 404 });
    }
    if (hostname === 'www.bluegamma.io') return new Response('<td>6 Nov 2026</td><td>3.80%</td>');
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  const demo = open(':memory:');
  try {
    initDatabase(demo);
    generateDemo(demo, { today: '2026-11-06' });
    const off = demo.prepare("SELECT COUNT(*) AS n FROM securities WHERE quote_symbol IN ('DEMO-SMT', 'DEMO-LKS', 'DEMO-ORC') AND auto_quote = 0").get() as { n: number };
    if (off.n !== 3) fail(`demo underlyings with quotes off: ${off.n}, want 3`);
    const invented = JSON.stringify(rates(demo));
    for (const sources of ['', 'bluegamma']) {
      process.env[ENV_VAR] = sources;
      const r = await refreshReferenceRates(demo);
      if (!r.invented || r.observed || r.estimated) fail(`demo rate refresh with sources "${sources}": ${r.observed} observed, ${r.estimated} estimated`);
      if (requested.length) fail(`demo rate refresh asked ${requested}`);
      if (JSON.stringify(rates(demo)) !== invented) fail(`demo rate refresh with sources "${sources}" changed the invented series`);
      if (disabledNeeds(demo).some((n) => n.source === 'bluegamma')) fail('the demo asks for bluegamma');

      // An ordinary ledger: its stored observation (3.90%) or the fetched one (3.80%) sets the spread.
      // The same on every day it runs: the last day of the year, the first of the next (which has
      // no file yet) and after its first week (which must have one).
      for (const [today, years, newYear] of [['2026-11-11', 1, null], ['2026-12-31', 1, null], ['2027-01-01', 2, null], ['2027-01-08', 2, '4.05']] as const) {
        requested.length = 0;
        const own = open(':memory:');
        try {
          own.prepare("INSERT INTO reference_rates (series, date, rate, source) VALUES (?, '2026-11-06', '0.039', 'bluegamma')").run(SOFR_CMS_10Y);
          const o = await withClock(today, () => refreshReferenceRates(own));
          const on = (date: string) => rates(own).find((x) => x.date === date);
          const monday = on('2026-11-09');
          const want = sources ? '0.038100' : '0.039100';
          if (o.invented || o.treasuryError || o.observed !== (sources ? 1 : 0) || monday?.rate !== want || !monday.source.startsWith('estimated:UST10Y'))
            fail(`ordinary rate refresh on ${today} with sources "${sources}": ${JSON.stringify(monday)}, ${o.observed} observed, ${o.treasuryError ?? 'Treasury read'}`);
          const january = on('2027-01-04')?.rate ?? null;
          if (january !== (newYear && (sources ? '0.038500' : '0.039500'))) fail(`ordinary rate refresh on ${today} with sources "${sources}": 2027-01-04 is ${january}`);
          const files = requested.filter((h) => h === 'home.treasury.gov').length;
          if (files !== years) fail(`ordinary rate refresh on ${today}: ${files} Treasury files asked for, expected ${years}`);
        } finally {
          own.close();
        }
      }
      requested.length = 0;
    }
  } finally {
    globalThis.fetch = realFetch;
    if (savedSources === undefined) delete process.env[ENV_VAR];
    else process.env[ENV_VAR] = savedSources;
    demo.close();
  }
  ok('demo, called directly or as a command, refuses an occupied ledger and leaves it untouched; refresh leaves its invented rate alone, ordinary ledgers still refresh, on both sides of New Year');
}

/**
 * Generic CSV import (csv-import.ts), in process against a copy of the demo
 * ledger: decoding (UTF-8 BOM, Big5 including a 0x5C trail byte), quoting,
 * dates (ROC calendar too), amounts, layout guesses, then plan -> commit ->
 * duplicates on a second pass -> undo, with balances back where they were.
 */
async function csvImport(home: string): Promise<void> {
  console.log('\n▸ CSV import');
  const C = await import('../src/csv-import.js');
  const { parseMultipart } = await import('../src/web/multipart.js');
  const { open } = await import('../src/db.js');
  const { cashBalances } = await import('../src/networth.js');
  const D = await import('../src/decimal.js');
  const eq = (label: string, got: unknown, want: unknown) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  };

  // Decoding. 「餐」 is C0 5C in Big5: a trail byte that is ASCII backslash.
  const big5 = Buffer.from(
    'b162b8b93a203030300aa4e9b4c12cbba1a9fa2caaf7c3422ca4c0c3fe0a3131352f31302f30352cb657b0d32c2d3132302cb6bcadb93aa6adc05c0a',
    'hex',
  );
  const dec = C.decodeCsv(big5);
  eq('Big5 auto-detect', dec.encoding, 'big5');
  if (!dec.text.includes('超商,-120,飲食:早餐')) fail(`Big5 text: ${JSON.stringify(dec.text)}`);
  eq('UTF-8 BOM stripped', C.decodeCsv(Buffer.from('\uFEFFa,b\n', 'utf8')).text, 'a,b\n');
  eq('guessSkipRows', C.guessSkipRows(big5), 1);

  // Parsing.
  eq('quoted CSV', C.parseCsv('a,"b ""q"", c",d\r\n\n"x\ny",2\n', ','), [['a', 'b "q", c', 'd'], ['x\ny', '2']]);
  eq('delimiter', C.detectDelimiter('a;b;c\n1;2;3\n'), ';');
  eq('ROC date', C.parseDate('115/11/05', 'roc'), '2026-11-05');
  eq('ROC compact', C.parseDate('1151105', 'roc'), '2026-11-05');
  eq('ymd', C.parseDate('2026/1/5 13:45', 'ymd'), '2026-01-05');
  eq('compact ymd', C.parseDate('20261105', 'ymd'), '2026-11-05');
  eq('mdy', C.parseDate('11/05/2026', 'mdy'), '2026-11-05');
  eq('dmy', C.parseDate('05.11.2026', 'dmy'), '2026-11-05');
  eq('impossible date', C.parseDate('2026/02/30', 'ymd'), null);
  const amt = (raw: string, d: '.' | ',' = '.', t: ',' | '.' | 'none' = ',') => {
    const v = C.parseAmount(raw, d, t);
    return v === null ? null : D.toString(v, 2);
  };
  eq('parentheses', amt('(1,234.50)'), '-1234.50');
  eq('comma decimal', amt('1.234,56', ',', '.'), '1234.56');
  eq('trailing minus', amt('120-'), '-120.00');
  eq('currency text', amt('NT$ 1,000'), '1000.00');
  eq('blank amount', amt(''), null);
  let threw = false;
  try {
    C.parseAmount('12abc3x.4.5', '.', ',');
  } catch {
    threw = true;
  }
  if (!threw) fail('a malformed amount did not throw');
  const g = C.guessMapping(['交易日期', '摘要', '支出金額', '存入金額', '備註'], [['2026/10/01', 'x', '1,234.50', '', '']]);
  eq('guessMapping', [g.dateCol, g.payeeCol, g.debitCol, g.creditCol, g.memoCol, g.amountMode, g.dateFormat], [0, 1, 2, 3, 4, 'split', 'ymd']);

  // Multipart keeps the file's bytes as they are.
  const boundary = '----x';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="profile"\r\n\r\nBank A\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\n`),
    big5,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const mp = parseMultipart(`multipart/form-data; boundary=${boundary}`, body);
  eq('multipart field', mp.fields.get('profile'), 'Bank A');
  if (!mp.files.get('file')?.data.equals(big5)) fail('multipart file bytes changed');

  // Plan, commit, re-plan, undo -- on a copy of the demo ledger.
  const src = open();
  const copy = join(home, 'csv-check.sqlite');
  src.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
  src.close();
  const db = open(copy);
  try {
    const acc = db.prepare("SELECT id FROM accounts WHERE asset_class = 'cash' AND currency = 'TWD' ORDER BY id LIMIT 1").get() as { id: number };
    const before = cashBalances(db).get(acc.id)!;
    const cat = db.prepare('SELECT full_name FROM categories WHERE parent_id IS NOT NULL ORDER BY id LIMIT 1').get() as { full_name: string };
    const file = Buffer.from(
      '\uFEFF日期,說明,支出,存入,分類\n' +
        `2031/01/02,Check Cafe,"1,234.50",,${cat.full_name}\n` +
        '2031/01/03,Check Salary,,"85,000.00",\n' +
        '2031/01/03,Check Salary,,"85,000.00",\n' +
        '2031/01/04,Bad,abc,,\n' +
        '2031/01/05,Check Shop,10,,Nowhere:Unknown\n',
      'utf8',
    );
    const m = { ...C.DEFAULT_MAPPING, accountId: acc.id, amountMode: 'split' as const, debitCol: 2, creditCol: 3, payeeCol: 1, categoryCol: 4 };
    const plan = C.planImport(db, file, m);
    eq('plan counts', [plan.counts.total, plan.counts.ok, plan.counts.errors, plan.counts.duplicates], [5, 4, 1, 0]);
    eq('signed amounts', plan.rows.map((r) => (r.amount === null ? null : D.toString(r.amount, 2))), ['-1234.50', '85000.00', '85000.00', null, '-10.00']);
    eq('category statuses', plan.rows.map((r) => r.categoryStatus), ['ok', 'none', 'none', 'none', 'missing']);
    const nCats = (db.prepare('SELECT COUNT(*) AS n FROM categories').get() as { n: number }).n;
    const r = C.commitImport(db, plan, m, { fileName: 'check.csv' });
    if (!r.ok) fail(`commit: ${r.error}`);
    eq('written', r.written, 4);
    eq('no category invented', (db.prepare('SELECT COUNT(*) AS n FROM categories').get() as { n: number }).n, nCats);
    const after = cashBalances(db).get(acc.id)!;
    eq('balance moved by the file', D.toString(after - before, 2), D.toString(D.parse('-1234.50') + D.parse('170000') - D.parse('10'), 2));
    const rows = db.prepare('SELECT origin, type, amount FROM transactions WHERE import_batch = ? ORDER BY id').all(r.batchId) as Array<{ origin: string; type: string; amount: number }>;
    eq('rows written through addEntry', rows.map((x) => `${x.origin}:${x.type}:${x.amount}`), ['app:expense:-123450', 'app:income:8500000', 'app:income:8500000', 'app:expense:-1000']);

    // The same file again: everything that went in is now a duplicate, one to one.
    const again = C.planImport(db, file, m);
    eq('second pass', [again.counts.ok, again.counts.duplicates], [0, 4]);
    // A third salary row in a new file is one more than the ledger holds: not a duplicate.
    const three = C.planImport(db, Buffer.concat([file, Buffer.from('2031/01/03,Check Salary,,"85,000.00",\n')]), m);
    eq('one-to-one matching', [three.counts.ok, three.counts.duplicates], [1, 4]);

    const u = C.undoBatch(db, r.batchId!);
    eq('undo removed', u.removed, 4);
    eq('balance after undo', D.toString(cashBalances(db).get(acc.id)!, 2), D.toString(before, 2));

    // Profiles round-trip through the DB.
    C.saveProfile(db, 'Check', m);
    eq('profile', C.getProfile(db, 'Check'), m);
    const params = new URLSearchParams(C.mappingToParams({ ...m, delimiter: '\t' }));
    eq('mapping params round-trip', C.mappingFromParams(params), { ...m, delimiter: '\t' });
    ok('decode, parse, guess, plan, commit, duplicates, undo, profiles');
  } finally {
    db.close();
  }
}

/**
 * Card statements (statements/, statement-import.ts, web/statement-page.ts),
 * on synthetic statements from scripts/statement-fixtures.ts:
 *   - every issuer's fixture parses and its lines add up to the statement's own
 *     totals (and per-card subtotals); the files match the generator;
 *   - the matcher on a ledger built for the scenario statement: tolerance edge
 *     (5 days matches, 6 does not), one to one (two identical lines, one row),
 *     a refund, one line = two rows, a near amount reported not accepted, a
 *     payment split over two cards, 消費轉分期, instalments by original amount
 *     and by the card's plan, a missing plan proposed whole, offsetting fee and
 *     waiver, a same-amount entry under another date left unticked, a category
 *     from the payee's history; commit, re-plan (nothing left to add, the gap
 *     is the one mismatch), undo byte for byte;
 *   - the balance offer: a one-card statement that reconciles records an
 *     assertion that holds; the PDF reader never puts a password in an error;
 *   - the web flow on the demo ledger (upload, page, commit, undo byte for
 *     byte, a typed password never kept) and the CLI dry run.
 */
async function statementImport(home: string, env: NodeJS.ProcessEnv, base: string): Promise<void> {
  console.log('\n▸ Card statements');
  const f0 = failures;
  // Each request on a connection of its own: the server closes one that was idle while this
  // process waited for the commands below, and the next request would still go out on it.
  const fetch = (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('connection', 'close');
    return globalThis.fetch(url, { ...init, headers });
  };
  const { existsSync, readdirSync, writeFileSync } = await import('node:fs');
  const D = await import('../src/decimal.js');
  const { open } = await import('../src/db.js');
  const ST = await import('../src/statements/index.js');
  const T = await import('../src/statements/text.js');
  const S = await import('../src/statement-import.js');
  const F = await import('./statement-fixtures.js');
  const { addEntry, deleteEntry } = await import('../src/entry.js');
  const { saveAccount } = await import('../src/accounts.js');
  const { saveInstalment } = await import('../src/cards.js');
  const { saveAssertion, checkAssertions } = await import('../src/assertions.js');
  const A = await import('../src/autopay.js');
  const R = await import('../src/recurring.js');
  const { pdfText } = await import('../src/pdf.js');
  const eq = (label: string, got: unknown, want: unknown) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  };
  const dumpOf = (db: import('../src/db.js').DB) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('import_batches') ORDER BY name").all() as Array<{ name: string }>)
      .map(({ name }) => `${name}\n${JSON.stringify(db.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`).all())}`)
      .join('\n');

  // Readers.
  eq('ROC date', T.slashDate('115/07/07'), '2026-07-07');
  eq('ROC compact', T.rocCompact('1150308'), '2026-03-08');
  eq('month/day across new year', T.monthDay('12/28', '2031-01-10'), '2030-12-28');
  eq('month/day same year', T.monthDay('01/05', '2031-01-10'), '2031-01-05');
  eq('instalment period', T.instalmentPeriod('3- 1 期 :X'), { period: 1, of: 3 });
  eq('kinds', ['國外交易 服務費', '本行自動扣繳', '信用卡年費減免', '2%回饋', '消費轉分期'].map((d, i) => T.classify(d, D.parse(i === 1 || i === 2 || i === 3 ? '-1' : '1'))), ['fx-fee', 'payment', 'adjustment', 'cashback', 'conversion']);
  let threw = false;
  try {
    ST.parseStatementText('not a statement');
  } catch {
    threw = true;
  }
  if (!threw) fail('an unknown text was parsed as a statement');

  // Every issuer's fixture: generator = file, detected, totals hold.
  const issuers: Record<string, string> = { 'ctbc.txt': 'ctbc', 'taishin.txt': 'taishin', 'dbs.txt': 'dbs', 'sinopac.txt': 'sinopac', 'sinopac-app.txt': 'sinopac', 'cathay.txt': 'cathay', 'fubon.txt': 'fubon', 'hncb.txt': 'hncb', 'scenario.txt': 'sinopac' };
  for (const [name, make] of Object.entries(F.FIXTURE_FILES)) {
    const path = join(F.STATEMENT_FIXTURES, name);
    const text = make();
    if (!existsSync(path) || readFileSync(path, 'utf8') !== text) fail(`${name} drifted from scripts/statement-fixtures.ts (run npx tsx scripts/statement-fixtures.ts)`);
    const s = ST.parseStatementText(text);
    if (s.issuer !== issuers[name]) fail(`${name}: detected as ${s.issuer}`);
    const checks = ST.checkTotals(s);
    if (!checks.length || !checks.every((c) => c.ok)) fail(`${name}: totals ${JSON.stringify(checks.map((c) => [c.label, D.toString(c.expected, 0), D.toString(c.actual, 0)]))}`);
    if (s.warnings.length) fail(`${name}: warnings ${s.warnings.join('; ')}`);
  }
  for (const p of ST.PARSERS) if (!Object.values(issuers).includes(p.id)) fail(`parser ${p.id} has no fixture`);
  const ctbc = ST.parseStatementText(F.ctbcFixture());
  eq('CTBC instalments', ctbc.lines.map((l) => [l.kind, l.instalment?.period ?? null, l.instalment?.original ? D.toString(l.instalment.original, 0) : null]), [['payment', null, null], ['instalment', null, null], ['instalment', 4, '24000'], ['instalment', 1, '12345'], ['purchase', null, null]]);
  eq('CTBC unbilled principal', D.toString(ctbc.instalmentOutstanding!, 0), '18285');
  const dbsS = ST.parseStatementText(F.dbsFixture());
  eq('DBS wrapped description and foreign amount', [dbsS.lines[2]!.description.endsWith('長名字分店 / TW New'), dbsS.lines[6]!.foreign], [true, { currency: 'JPY', amount: '2100.00' }]);
  // Fubon: two offsetting rows the column rule cannot read leave the net total intact,
  // so they must surface as warnings; a signed foreign refund keeps its sign.
  const fubonRows = F.fubonFixture().split('\n');
  const fubonEnd = fubonRows.findIndex((r) => r.includes('本期應繳金額'));
  const offsetting = [...fubonRows.slice(0, fubonEnd), ' 119/10/15 EXAMPLE 退貨重刷                                    119/10/16             TWD                          -200元', ' 119/10/15 EXAMPLE 退貨重刷                                    119/10/16             TWD                           200元', ...fubonRows.slice(fubonEnd)].join('\n');
  const fubonOff = ST.parseStatementText(offsetting);
  eq('Fubon offsetting unreadable rows', [fubonOff.lines.length, fubonOff.warnings.length, ST.checkTotals(fubonOff).every((c) => c.ok)], [4, 2, true]);
  const unpadded = ST.parseStatementText(offsetting.replace(/^ 119\/10\/15 /gm, ' 119/10/5 '));
  eq('Fubon offsetting rows with unpadded dates', [unpadded.lines.length, unpadded.warnings.length, ST.checkTotals(unpadded).every((c) => c.ok)], [4, 2, true]);
  const refund = F.fubonFixture()
    .replace(/^ (\S+) EXAMPLE BOOKS\s+(\S+)\s+TWD\s+650$/m, ' $1 EXAMPLE STORE REFUND                               $2             USD          -20.00     US               -650')
    .replace(/5,645/g, '4,345');
  const fubonRefund = ST.parseStatementText(refund);
  const usd = fubonRefund.lines.find((l) => l.description === 'EXAMPLE STORE REFUND');
  eq('Fubon signed foreign refund', [usd?.kind, usd ? D.toString(usd.amount, 0) : null, usd?.foreign, fubonRefund.warnings, ST.checkTotals(fubonRefund).every((c) => c.ok)], ['refund', '-650', { currency: 'USD', amount: '-20.00' }, [], true]);

  // Hua Nan (the layout of a real statement, invented figures): every line as modelled,
  // across a page break with the header repeated and a card block continued, cross-year dates.
  {
    const want = F.HNCB_MODEL.lines.map((l) => [l.card ?? null, l.date, l.post, T.normalize(l.desc), String(l.amount), null]);
    const got = (text: string) => ST.parseStatementText(text).lines.map((l) => [l.cardLast4, l.date, l.postDate, l.description, D.toString(l.amount, 0), l.foreign]);
    eq('HNCB lines', got(F.hncbFixture()), want);
    for (let k = 1; k <= F.HNCB_MODEL.lines.length + 1; k++) eq(`HNCB page break after ${k} rows`, got(F.hncbStatement(F.HNCB_MODEL, k)), want);
    const h = ST.parseStatementText(F.hncbFixture());
    eq('HNCB statement', [h.closingDate, h.dueDate, h.periodStart, D.toString(h.previousBalance!, 0), D.toString(h.closingBalance, 0), D.toString(h.minimumDue!, 0), h.cards.map((c) => [c.last4, c.label, D.toString(c.subtotal!, 0)])], ['2031-01-20', '2031-02-07', '2030-12-21', '7350', '2780', '1000', [['0601', '範例現金回饋卡', '1630'], ['0602', '範例鈦金卡', '1150']]]);
    eq('HNCB kinds', h.lines.map((l) => l.kind), ['payment', 'adjustment', 'purchase', 'purchase', 'refund', 'purchase', 'purchase']);
    // Detection needs the bank and the card statement's own structure: another issuer naming
    // a Hua Nan autopay account stays that issuer's, a Hua Nan deposit statement is nobody's.
    eq('HNCB autopay account on a Fubon statement', ST.parseStatementText(F.fubonFixture().replace('自動扣繳帳號', '自動扣繳帳號(華南銀行)')).issuer, 'fubon');
    eq('HNCB detect', [ST.detectIssuer('華南商業銀行 存款對帳單 本期應繳總額 交易日 入帳日 交易摘要')?.id ?? null, ST.detectIssuer('華南銀行')?.id ?? null, ST.detectIssuer(F.hncbFixture())?.id], [null, null, 'hncb']);
    // A parser marked unverified says so in the issuer list and the preview; Hua Nan no longer is.
    ST.PARSERS.push({ id: 'unverified-test', name: '測試銀行', unverified: true, detect: () => false, parse: () => { throw new Error('unused'); } });
    try {
      eq('unverified parser marked', [ST.issuerNames().at(-1)!.includes('未經真實帳單驗證'), ST.unverifiedNote('unverified-test') !== null, ST.unverifiedNote('hncb'), ST.issuerNames().some((x) => x.startsWith('華南銀行（'))], [true, true, null, false]);
    } finally {
      ST.PARSERS.pop();
    }
    // Every incomplete or ambiguous statement is refused, never read with a warning.
    const M = F.HNCB_MODEL;
    const variant = (lines: typeof M.lines, cards = M.cards) => F.hncbStatement({ ...M, lines, cards });
    const base = F.hncbFixture();
    const rowsOf = base.split('\n');
    const editRow = (find: RegExp, edit: (r: string) => string) => rowsOf.map((r) => (find.test(r) ? edit(r) : r)).join('\n');
    const sumAt = rowsOf.findIndex((r) => /本期最低應繳金額/.test(r)) + 1;
    const editSummary = (edit: (r: string) => string) => rowsOf.map((r, i) => (i === sumAt ? edit(r) : r)).join('\n');
    const insertRows = (rows: string[]) => base.replace(/^(\s*＊＊＊消費小計＊＊＊\s+1,630)$/m, `${rows.join('\n')}\n$1`);
    const row = (a: string, b: string, desc: string, amt: string, tail = 'TW') => `    ${a}              ${b}          ${desc.padEnd(60)}${amt.padStart(34)}             ${tail}`;
    const refusals: Array<[string, string, RegExp]> = [
      ['summary row missing', editSummary(() => ''), /應繳總額列不是六個金額/],
      ['summary row inconsistent', editSummary((r) => r.replace(/2,780(\s+1,000\s*)$/, '2,980$1')), /自己對不起來/],
      ['a line misread (subtotal disagrees)', base.replace(/(EXAMPLE 書店\s+)450/, '$1540'), /對不起來/],
      ['offsetting rows with unpadded dates', insertRows([row('120/1/10', '120/1/11', 'EXAMPLE 退貨重刷', '-200'), row('120/1/10', '120/1/11', 'EXAMPLE 退貨重刷', '200')]), /第 \d+ 行看起來是交易明細/],
      ['year-less dates', insertRows([row('01/10', '01/11', 'EXAMPLE 商店', '200')]), /第 \d+ 行看起來是交易明細/],
      ['amount with a trailing minus', insertRows([row('120/01/10', '120/01/11', 'EXAMPLE 商店', '200-')]), /讀不到新臺幣金額/],
      ['an unknown row with an amount', insertRows(['                    ＊＊＊其他小計＊＊＊                 200']), /有金額，但不是認得的列/],
      ['a foreign-currency row', insertRows([row('120/01/10', '120/01/11', 'EXAMPLE STREAMING', '330', 'US   120/01/12   USD   10.49')]), /外幣明細/],
      ['a date outside the period', variant([...M.lines, { date: '2029-12-01', post: '2029-12-02', desc: 'EXAMPLE OLD', amount: 10, card: '0601' }]), /不在這期帳單的範圍/],
      ['a refund printed as a charge', variant(M.lines.map((l) => (l.desc.startsWith('退款') ? { ...l, amount: 280 } : l))), /看起來是退款/],
      ['a payment printed as a charge', variant(M.lines.map((l) => (l.card ? l : { ...l, amount: 7350 }))), /看起來是繳款/],
      ['a charge outside every card', variant([...M.lines, { date: '2031-01-10', post: '2031-01-11', desc: 'EXAMPLE 商店', amount: 100 }]), /不在任何一張卡/],
      ['one last4 on two cards', variant(M.lines.map((l) => (l.card === '0602' ? { ...l, card: '0601' } : l)), [M.cards[0]!, { last4: '0601', label: '另一張卡' }]), /分不出是哪一張/],
      ['a card without its subtotal', base.replace(/^\s*＊＊＊消費小計＊＊＊\s+1,150$/m, ''), /沒有小計/],
      ['an instalment line', variant([...M.lines, { date: '2030-12-02', post: '2031-01-11', desc: '分期 第2/6期 EXAMPLE TV', amount: 1000, card: '0602' }]), /分期明細還不支援/],
      ['a charge and a credit both read 100 too high', base.replace(/(EXAMPLE 超市 台北\s+)1,280/, '$11,380').replace(/(退款 EXAMPLE 超市 台北\s+)-280/, '$1-380'), /本期新增款項對不起來/],
      ['a posting date before the transaction date', variant([...M.lines, { date: '2031-01-15', post: '2031-01-04', desc: 'EXAMPLE 早入帳', amount: 10, card: '0601' }]), /入帳日 2031-01-04 早於交易日 2031-01-15/],
      ['a posting date outside the period', variant([...M.lines, { date: '2030-10-10', post: '2030-10-12', desc: 'EXAMPLE 舊入帳', amount: 10, card: '0601' }]), /入帳日 2030-10-12 不在這期帳單的範圍/],
      ['an unknown detail header', base.replace(/新臺幣金額/g, '金額'), /找不到明細表頭/],
      // A page of details missing: the second card's block and the closing row are gone.
      ['the detail table cut short', [...rowsOf.slice(0, rowsOf.findIndex((r) => r.includes('範例鈦金卡'))), ...rowsOf.slice(rowsOf.findIndex((r) => /結\s+束/.test(r)))].join('\n'), /找不到明細最後|有金額，但不是認得的列/],
      ['the closing row missing', editRow(/^\s*本期應繳總額：/, () => ''), /找不到明細最後|有金額，但不是認得的列/],
      ['the previous-balance row disagrees', editRow(/上期應繳總額：/, (r) => r.replace(/7,350$/, '7,530')), /上期應繳總額和應繳總額列不一致/],
      ['the statement month disagrees', base.replace(/^120年 01 月份/m, '120年 02 月份'), /帳單月份/],
      ['no closing date', editRow(/^\s+\d{3}\/\d{2}\/\d{2}\s+\d{3}\/\d{2}\/\d{2}\s+100,000/, () => ''), /找不到結帳日/],
    ];
    // An old purchase posted in this period (a delayed charge) is read.
    eq('HNCB old purchase posted this period', ST.parseStatementText(variant([...M.lines, { date: '2030-10-10', post: '2031-01-10', desc: 'EXAMPLE 延遲請款', amount: 10, card: '0601' }])).lines.find((l) => l.description === 'EXAMPLE 延遲請款')?.postDate, '2031-01-10');
    for (const [label, text, why] of refusals) {
      try {
        ST.parseStatementText(text);
        fail(`HNCB ${label}: parsed, want a refusal`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!/^華南帳單：/.test(msg) || !why.test(msg)) fail(`HNCB ${label}: ${msg}`);
        if (/EXAMPLE/.test(msg)) fail(`HNCB ${label}: the refusal repeats the row: ${msg}`);
      }
    }
  }

  // The scenario, on a copy of the demo ledger.
  const src = open();
  const copy = join(home, 'statement-check.sqlite');
  src.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
  src.close();
  const db = open(copy);
  try {
    const must = <T extends { ok: boolean; error?: string }>(what: string, r: T): T => {
      if (!r.ok) throw new Error(`${what}: ${r.error}`);
      return r;
    };
    const acct = (name: string) => must(name, saveAccount(db, { name, currency: 'TWD', assetClass: 'credit' })).id!;
    const cardS = acct('Card S 測試');
    const cardT = acct('Card T 測試');
    const bank = (db.prepare("SELECT id FROM accounts WHERE asset_class = 'cash' AND currency = 'TWD' ORDER BY id LIMIT 1").get() as { id: number }).id;
    const add = (date: string, type: 'expense' | 'income' | 'transfer', accountId: number, amount: string, extra: Record<string, unknown> = {}) =>
      must(`entry ${date} ${amount}`, addEntry(db, { date, type, accountId, amount, ...extra })).id!;
    // The previous statement (20,000 = 12,000 on S, Y's first period 5,000 and 3,000 on T) and its payment.
    add('2031-02-01', 'expense', cardS, '12000');
    const yRow = add('2031-01-15', 'expense', cardT, '15000', { comment: 'school Y, 3 periods' });
    add('2031-02-05', 'expense', cardT, '3000');
    must('plan Y', saveInstalment(db, { accountId: cardT, purchaseDate: '2031-01-15', original: '15000', periods: 3, firstDueDate: '2031-02-27' }));
    const payS = add('2031-02-27', 'transfer', bank, '12000', { toAccountId: cardS });
    const payT = add('2031-02-27', 'transfer', bank, '8000', { toAccountId: cardT });
    const corner = (db.prepare("SELECT id FROM payees WHERE name = 'Corner Market'").get() as { id: number }).id;
    const l1 = add('2031-02-20', 'expense', cardS, '1250', { payeeId: corner });
    const l2 = add('2031-02-25', 'expense', cardS, '480');
    const l3 = add('2031-02-26', 'expense', cardS, '300');
    const l4 = add('2031-03-01', 'expense', cardS, '99');
    const l5 = add('2031-03-05', 'income', cardS, '200');
    const l6 = add('2031-03-06', 'expense', cardS, '240');
    const l7 = add('2031-03-06', 'transfer', cardS, '1600', { toAccountId: bank, comment: 'friends paid back' });
    const l8 = add('2031-03-07', 'expense', cardS, '1037');
    const l9 = add('2031-03-02', 'expense', cardT, '30000');

    const statement = ST.parseStatementText(F.scenarioFixture());
    const guessed = S.planStatement(db, statement);
    eq('cards guessed from the ledger', guessed.cards.map((c) => [c.last4, c.accountId, c.source]), [['0011', cardS, 'guessed'], ['0022', cardT, 'guessed']]);
    const plan = S.planStatement(db, statement, { accounts: { '0011': cardS, '0022': cardT } });
    const at = (i: number) => plan.lines[i]!;
    eq('statuses', plan.lines.map((p) => p.status), [
      'matched', 'matched', 'matched', 'missing', 'matched', 'missing', 'matched', 'matched', 'mismatch', 'info',
      'offset', 'offset', 'missing', 'converted', 'converted', 'instalment', 'instalment', 'missing',
    ]);
    eq('payment over two cards', [at(0).how, [...at(0).rows].sort()], ['group', [payS, payT].sort()]);
    eq('exact', at(1).rows, [l1]);
    eq('5 days apart still matches', [at(2).rows, at(2).dayGap], [[l3], 5]);
    if (at(3).proposal?.ticked !== false || !at(3).note?.includes(`#${l2}`)) fail('6 days apart: should be proposed unticked, pointing at the same-amount entry');
    eq('one to one', [at(4).rows, at(5).rows, at(5).proposal?.ticked], [[l4], [], true]);
    eq('refund', at(6).rows, [l5]);
    eq('one line = two rows', [at(7).how, [...at(7).rows].sort()], ['group', [l6, l7].sort()]);
    eq('near amount', [at(8).rows, D.toString(at(8).delta!, 0), at(8).proposal], [[l8], '1', null]);
    eq('fee and waiver offset, unticked', [at(10).proposal?.ticked, at(11).proposal?.ticked], [false, false]);
    if (!at(12).proposal?.category || !at(12).proposal?.categoryWhy) fail('no category suggested from the payee history');
    eq('instalment by original amount', at(15).rows, [l9]);
    eq('instalment by the card plan', at(16).rows, [yRow]);
    eq('missing plan proposed whole', [D.toString(at(17).proposal!.amount, 0), at(17).proposal!.ticked, at(17).proposal!.date], ['6000', true, '2031-03-11']);
    eq('payments are never proposed', plan.lines.filter((p) => p.line.kind === 'payment' && p.proposal).length, 0);
    eq('ledger only', plan.extra.map((e) => [e.id, e.hint]), [[l2, 'old']]);
    const b = plan.balance!;
    eq('balance', [b.assertable, D.toString(b.expected, 0), D.toString(b.residual, 0)], [false, D.toString(-(statement.closingBalance + D.parse('30000')), 0), '0']);

    const before = dumpOf(db);
    const take = plan.lines.filter((p) => p.proposal?.ticked).map((p) => p.line.index);
    eq('ticked by default', take, [5, 12, 17]);
    const r = S.commitStatement(db, plan, { take, fileName: 'scenario.txt' });
    if (!r.ok) throw new Error(`commit: ${r.error}`);
    const rows = db.prepare('SELECT t.origin, t.type, t.amount, t.account_id, p.name AS payee FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id WHERE t.import_batch = ? ORDER BY t.id').all(r.batchId) as Array<Record<string, unknown>>;
    eq('written through addEntry', rows.map((x) => [x.origin, x.type, x.amount, x.account_id === cardS ? 'S' : 'T', x.payee]), [
      ['app', 'expense', -9900, 'S', 'EXAMPLE VENDING'],
      ['app', 'expense', -52000, 'S', 'Lucky Noodle House'],
      ['app', 'expense', -600000, 'T', '6- 1 期 :EXAMPLE GADGET'],
    ]);
    eq('mappings remembered', (db.prepare('SELECT card_last4, account_id FROM card_statement_accounts ORDER BY 1').all() as Array<{ card_last4: string; account_id: number }>).map((m) => [m.card_last4, m.account_id]), [['0011', cardS], ['0022', cardT]]);
    const again = S.planStatement(db, statement);
    eq('after commit: saved mappings, nothing ticked', [again.cards.map((c) => c.source), again.lines.filter((p) => p.proposal?.ticked).length], [['saved', 'saved'], 0]);
    eq('after commit: the gap is the one mismatch', D.toString(again.balance!.difference, 0), '1');
    const u = S.undoStatementBatch(db, r.batchId!);
    if (!u.ok || u.removed !== 3) fail(`undo: ${JSON.stringify(u)}`);
    if (dumpOf(db) !== before) fail('undoing the statement batch did not restore every table byte for byte');
    if (S.undoStatementBatch(db, r.batchId!).ok) fail('a batch was undone twice');

    // One card that reconciles: the offered assertion holds.
    const cardC = acct('Card C 測試');
    add('2030-09-01', 'expense', cardC, '6000');
    add('2030-10-06', 'transfer', bank, '6000', { toAccountId: cardC });
    add('2030-09-15', 'expense', cardC, '23456');
    add('2030-09-20', 'expense', cardC, '8000');
    const cat = S.planStatement(db, ST.parseStatementText(F.cathayFixture()), { prefer: cardC });
    eq('one-card statement', [cat.cards[0]!.source, cat.lines.map((p) => p.status), cat.balance!.assertable, D.toString(cat.balance!.difference, 0)], ['chosen', ['matched', 'matched', 'matched'], true, '0']);
    const a = saveAssertion(db, { accountId: cardC, date: cat.balance!.date, balance: D.toString(cat.balance!.expected, 2), source: 'test' });
    if (!a.ok || !checkAssertions(db, { accountId: cardC }).all.every((x) => x.ok)) fail('the offered balance assertion does not hold');

    // Autopay: the amount due carried into the card's 週期收支 transfer.
    {
      const tmpl = (billId: number) => (db.prepare('SELECT transfer_amount AS x FROM transactions WHERE bill_id = ?').get(billId) as { x: number }).x;
      const next = (billId: number) => (db.prepare('SELECT next_date AS d FROM bills WHERE id = ?').get(billId) as { d: string }).d;
      const bill = (to: number, amount: string, nextDate: string) =>
        must(`autopay ${to}`, R.saveBill(db, { type: 'transfer', accountId: bank, toAccountId: to, amount, nextDate, frequency: 'monthly', automatic: true })).id!;
      const changes = (p: ReturnType<typeof A.planAutopay>) => (p.kind === 'change' ? p.changes.map((c) => [c.action, D.toString(c.amount, 0)]) : p.kind);
      eq('no autopay for the card', A.planAutopay(db, cat).kind, 'none');
      // No autopay into the card: the offer to create one, from the statement's own due date and
      // amount due (autopay.ts autopayOffer / createAutopay), only for a confirmed card.
      {
        const { autopayConfirmed } = await import('../src/web/statement-page.js');
        eq('offer: the upload link alone is not a confirmed card', A.autopayOffer(db, cat, autopayConfirmed(db, cat, new Set()))?.kind, 'unconfirmed');
        const ok = autopayConfirmed(db, cat, new Set(['0401']));
        const o = A.autopayOffer(db, cat, ok);
        eq(
          'offer: the card, its last payer, the due date and 本期應繳; card accounts never pay',
          o?.kind === 'offer' ? [o.offer.cards.map((c) => c.accountId), o.offer.from, o.offer.date, D.toString(o.offer.amount, 0), o.offer.payers.some((p) => p.id === cardC)] : o?.kind,
          [[cardC], bank, '2030-11-02', '31456', false],
        );
        eq('offer: no due date printed', A.autopayOffer(db, { ...cat, statement: { ...cat.statement, dueDate: null } }, ok)?.kind, 'nodue');
        eq('offer: totals that do not add up offer nothing', A.autopayOffer(db, { ...cat, totalsOk: false }, ok), null);
        const part = add('2030-10-25', 'transfer', bank, '30000', { toAccountId: cardC });
        const op = A.autopayOffer(db, cat, ok);
        eq('offer: paid in part by hand this period, the rest', op?.kind === 'offer' ? [D.toString(op.offer.amount, 0), D.toString(op.offer.paid, 0)] : op?.kind, ['1456', '30000']);
        // Created for the rest, the statement read again (commit, 套用對應, a new upload) keeps the rest:
        // the updater counts the payment by hand too.
        const rest = A.createAutopay(db, cat, ok, { card: cardC, from: bank });
        if (!rest.ok) fail(`create autopay for the rest: ${rest.error}`);
        else {
          const restAmount = () => (db.prepare('SELECT transfer_amount AS x FROM transactions WHERE bill_id = ?').get(rest.id) as { x: number }).x;
          eq('created for the rest after a part payment by hand', restAmount(), 145600);
          eq('the statement read again: the rest stays', [changes(A.planAutopay(db, cat)), A.applyAutopay(db, cat).applied ?? false, A.syncAutopay(db, cat, null)?.applied ?? false, restAmount()], [[['same', '1456']], false, false, 145600]);
          must('delete the autopay for the rest', R.deleteBill(db, rest.id));
        }
        must('remove the part payment', deleteEntry(db, part));
        // A schedule funded in another currency already pays the card: the updater leaves it
        // alone (none), but a second schedule would pay the card twice.
        const usd = must('USD bank', saveAccount(db, { name: 'Bank U 測試', currency: 'USD', assetClass: 'cash' })).id!;
        const usdBill = must('USD autopay', R.saveBill(db, { type: 'transfer', accountId: usd, toAccountId: cardC, amount: '1000', transferAmount: '31456', nextDate: '2030-11-02', frequency: 'monthly', automatic: true })).id!;
        const ux = A.autopayOffer(db, cat, ok);
        eq('another-currency schedule: not updated, not offered, not created', [A.planAutopay(db, cat).kind, ux?.kind, A.createAutopay(db, cat, ok, { card: cardC, from: bank }).ok], ['none', 'exists', false]);
        eq('another-currency schedule: the only one, as it was', (db.prepare('SELECT COUNT(*) AS n, MAX(t.transfer_amount) AS x FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE t.to_account_id = ?').get(cardC) as { n: number; x: number }), { n: 1, x: 3145600 });
        must('delete the USD autopay', R.deleteBill(db, usdBill));
        // A remembered mapping whose account is no longer a card (reclassified since): not confirmed.
        const notCard = must('bank Z', saveAccount(db, { name: 'Bank Z 測試', currency: 'TWD', assetClass: 'cash' })).id!;
        const stale = { ...cat, cards: cat.cards.map((c) => ({ ...c, accountId: notCard, account: 'Bank Z 測試', source: 'saved' as const })) };
        eq(
          'a remembered mapping to a non-card account: not confirmed, not offered, not created',
          [[...autopayConfirmed(db, stale, new Set())], A.autopayOffer(db, stale, new Set(['0401']))?.kind, A.createAutopay(db, stale, new Set(['0401']), { card: notCard, from: bank }).ok],
          [[], 'unconfirmed', false],
        );
        const whole = add('2030-10-25', 'transfer', bank, '31456', { toAccountId: cardC });
        eq('offer: already paid in full by hand this period', A.autopayOffer(db, cat, ok)?.kind, 'paid');
        must('remove the hand payment', deleteEntry(db, whole));
        eq('create: a card account as payer refused', A.createAutopay(db, cat, ok, { card: cardC, from: cardC }).ok, false);
        eq('create: a card that is not on the statement refused', A.createAutopay(db, cat, ok, { card: cardS, from: bank }).ok, false);
        eq('create: unconfirmed card refused', A.createAutopay(db, cat, new Set(), { card: cardC, from: bank }).ok, false);
        eq('refused creates wrote nothing', A.planAutopay(db, cat).kind, 'none');
        const made = A.createAutopay(db, cat, ok, { card: cardC, from: bank });
        if (!made.ok) fail(`create autopay: ${made.error}`);
        else {
          const row = db
            .prepare('SELECT b.frequency, b.next_date AS d, b.origin, b.automatic AS auto, t.account_id AS a, t.to_account_id AS b2, t.transfer_amount AS x FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE b.id = ?')
            .get(made.id) as { frequency: string; d: string; origin: string; auto: number; a: number; b2: number; x: number };
          eq('created: monthly automatic debit, bank to card, 本期應繳 from the due date', [row.frequency, row.d, row.origin, row.auto, row.a === bank, row.b2 === cardC, row.x], ['monthly', '2030-11-02', 'app', 1, true, true, 3145600]);
          eq('created: the statement now plans it as it is', changes(A.planAutopay(db, cat)), [['same', '31456']]);
          eq('created: no second offer, and a second create refused', [A.autopayOffer(db, cat, ok), A.createAutopay(db, cat, ok, { card: cardC, from: bank }).ok], [null, false]);
          must('delete the created autopay', R.deleteBill(db, made.id));
        }
        eq('deleted again: no autopay for the card', A.planAutopay(db, cat).kind, 'none');
      }
      const billC = bill(cardC, '40000', '2030-11-02');
      eq('one autopay: planned at 本期應繳', changes(A.planAutopay(db, cat)), [['update', '31456']]);
      eq('one autopay: written', [A.applyAutopay(db, cat).applied, tmpl(billC), next(billC)], [true, 3145600, '2030-11-02']);
      eq('the same amount again: nothing written', [A.applyAutopay(db, cat).applied ?? false, changes(A.planAutopay(db, cat))], [false, [['same', '31456']]]);
      const zero = { ...cat, statement: { ...cat.statement, closingBalance: D.ZERO } };
      eq('nothing owed: the occurrence is skipped, the amount kept', [A.applyAutopay(db, zero).applied, next(billC), tmpl(billC)], [true, '2030-12-02', 3145600]);
      eq('after the skip, a statement that does owe: nothing paid in the period, said so', A.planAutopay(db, cat).kind, 'uncovered');
      eq('the same statement read again: no second skip', [A.applyAutopay(db, zero).kind, next(billC)], ['posted', '2030-12-02']);
      db.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run('2030-10-02', billC);
      eq('an earlier occurrence still unposted', A.planAutopay(db, cat).kind, 'overdue');
      db.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run('2030-11-02', billC);
      eq('totals that do not add up', A.planAutopay(db, { ...cat, totalsOk: false }).kind, 'unverified');
      eq('a guessed card mapping is enough', A.planAutopay(db, { ...cat, cards: cat.cards.map((c) => ({ ...c, source: 'guessed' as const })) }).kind, 'change');
      eq('a card without an account', A.planAutopay(db, { ...cat, cards: cat.cards.map((c) => ({ ...c, accountId: null, account: null, source: 'none' as const })) }).kind, 'unmapped');
      eq('one card: a row not read does not matter, the printed total does', A.planAutopay(db, { ...cat, statement: { ...cat.statement, warnings: ['unread row'] } }).kind, 'change');
      // A schedule that comes round twice in the period: neither occurrence is this statement's,
      // and reading it twice must not use up two (weekly, six payments left).
      db.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run('2031-01-02', billC);
      const weekly = must('weekly autopay', R.saveBill(db, { type: 'transfer', accountId: bank, toAccountId: cardC, amount: '700', nextDate: '2030-11-02', frequency: 'weekly', automatic: true, numberOfPayments: 6 })).id!;
      const payments = (billId: number) => (db.prepare('SELECT number_of_payments AS n FROM bills WHERE id = ?').get(billId) as { n: number | null }).n;
      A.applyAutopay(db, zero);
      eq('weekly: read twice, nothing skipped or changed', [A.applyAutopay(db, zero).kind, next(weekly), payments(weekly), tmpl(weekly)], ['repeats', '2030-11-02', 6, 70000]);
      must('drop the weekly autopay', R.deleteBill(db, weekly));
      db.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run('2030-11-02', billC);
      const stale = bill(cardC, '100', '2031-06-02');
      eq('a second schedule for the same card, outside the period: still the whole amount', changes(A.planAutopay(db, cat)), [['same', '31456']]);
      must('drop the stale autopay', R.deleteBill(db, stale));
      const dup = bill(cardC, '100', '2030-11-01');
      eq('two autopays for one card in the period', A.planAutopay(db, cat).kind, 'several');
      must('drop the second autopay', R.deleteBill(db, dup));
      // One autopay per card: each takes its card's own lines, when they add up to 本期應繳
      // (the previous statement paid in full); a card printed with no lines is skipped, and a
      // card of the issuer that is not on this statement is left alone.
      const cardU = acct('Card U 測試');
      const cardV = acct('Card V 測試');
      db.prepare("INSERT INTO card_statement_accounts (issuer, card_last4, account_id, updated_at) VALUES ('sinopac', '0044', ?, '2031-01-01')").run(cardV);
      const billV = bill(cardV, '400', '2031-03-27');
      const planned = S.planStatement(db, statement, { accounts: { '0011': cardS, '0022': cardT } });
      const sc = { ...planned, cards: [...planned.cards, { last4: '0033', label: null, accountId: cardU, account: 'Card U 測試', source: 'chosen' as const, guess: null }] };
      const billS = bill(cardS, '100', '2031-03-27');
      const billT = bill(cardT, '200', '2031-03-27');
      const billU = bill(cardU, '300', '2031-03-27');
      const own = (id: number) => sc.lines.filter((p) => p.line.kind !== 'payment' && p.accountId === id).reduce((a, p) => a + p.line.amount, D.ZERO);
      eq('per card: the cards\' lines add up to 本期應繳', D.toString(own(cardS) + own(cardT), 0), D.toString(statement.closingBalance, 0));
      eq('per card: planned', changes(A.planAutopay(db, sc)), [['update', D.toString(own(cardS), 0)], ['update', D.toString(own(cardT), 0)], ['skip', '0']]);
      eq('per card: written', [A.applyAutopay(db, sc).applied, tmpl(billS), tmpl(billT), tmpl(billU), next(billU), tmpl(billV), next(billV)], [true, Number(D.toMinor(own(cardS))), Number(D.toMinor(own(cardT))), 30000, '2031-04-27', 40000, '2031-03-27']);
      // Refusals change nothing: the templates are put back to old amounts first, so that
      // a refusal that wrote anyway would show.
      const setT = (billId: number, minor: number) => db.prepare('UPDATE transactions SET amount = ?, transfer_amount = ? WHERE bill_id = ?').run(minor, minor, billId);
      const setNext = (billId: number, date: string) => db.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run(date, billId);
      const held = (p: Parameters<typeof A.applyAutopay>[1]) => [A.applyAutopay(db, p).kind, tmpl(billS), tmpl(billT)];
      setT(billS, 10000);
      setT(billT, 20000);
      eq('per card, previous statement not paid in full: unchanged', held({ ...sc, statement: { ...statement, closingBalance: statement.closingBalance + D.parse('1') } }), ['unsplit', 10000, 20000]);
      // Rows the parser could not read may sit on either card: totals that still add up
      // (two dropped rows offsetting across cards) do not make the split trustworthy.
      const shift = D.parse('50');
      const firstOf = (id: number) => sc.lines.find((p) => p.line.kind !== 'payment' && p.accountId === id)!.line.index;
      const [iS, iT] = [firstOf(cardS), firstOf(cardT)];
      const offset = {
        ...sc,
        statement: { ...statement, warnings: ['unread row'] },
        lines: sc.lines.map((p) => (p.line.index === iS ? { ...p, line: { ...p.line, amount: p.line.amount + shift } } : p.line.index === iT ? { ...p, line: { ...p.line, amount: p.line.amount - shift } } : p)),
      };
      eq('per card, unread rows offsetting across cards: unchanged', [...held(offset), (A.planAutopay(db, offset) as { reason?: string }).reason], ['unsplit', 10000, 20000, 'warnings']);
      // Mixed dates: one card's earlier occurrence unposted holds back every card.
      setNext(billT, '2031-02-27');
      eq('per card, one card overdue: unchanged', held(sc), ['overdue', 10000, 20000]);
      // A card that owes something with its occurrence after the period, nothing posted in it.
      setNext(billT, '2031-05-27');
      eq('per card, one card owing with no autopay in the period: unchanged', held(sc), ['uncovered', 10000, 20000]);
      // ... unless that card's occurrence was posted in the period: its share is settled.
      setNext(billT, '2031-03-27');
      must('post T', R.postBill(db, billT, { amount: D.toString(own(cardT), 2) }));
      eq('per card, one card posted in the period: the others still change', [changes(A.planAutopay(db, sc)), A.applyAutopay(db, sc).applied, tmpl(billS), tmpl(billT)], [[['update', D.toString(own(cardS), 0)]], true, Number(D.toMinor(own(cardS))), 20000]);
      const postedT = (db.prepare('SELECT id FROM transactions WHERE from_bill = ?').get(billT) as { id: number }).id;
      must('unpost T', R.unpostBill(db, postedT));
      // A printed card that owes something with no autopay at all.
      setT(billS, 10000);
      must('drop T', R.deleteBill(db, billT));
      eq('per card, a printed card owing with no autopay: unchanged', [A.applyAutopay(db, sc).kind, tmpl(billS)], ['uncovered', 10000]);
      db.prepare("DELETE FROM card_statement_accounts WHERE card_last4 = '0044'").run();
      for (const id of [billU, billV]) must('drop autopay', R.deleteBill(db, id));
      for (const id of [billC, billS]) must('drop autopay', R.deleteBill(db, id));
    }
  } catch (e) {
    fail(`statement scenario: ${e instanceof Error ? e.stack : String(e)}`);
  } finally {
    db.close();
  }

  // A password never reaches an error message (Node's own message has the command line).
  const notPdf = join(home, 'not-a.pdf');
  writeFileSync(notPdf, 'plain text');
  try {
    pdfText(notPdf, 'TOPSECRET-pw-123');
    fail('pdftotext accepted a text file');
  } catch (e) {
    if (String(e instanceof Error ? `${e.message}${e.stack}` : e).includes('TOPSECRET')) fail('the PDF password appeared in an error');
  }

  // The web flow on the demo ledger.
  const demo = () => {
    const d = open();
    try {
      return dumpOf(d);
    } finally {
      d.close();
    }
  };
  const cardA = (() => {
    const d = open();
    try {
      return (d.prepare("SELECT id FROM accounts WHERE asset_class = 'credit' ORDER BY id LIMIT 1").get() as { id: number }).id;
    } finally {
      d.close();
    }
  })();
  const before = demo();
  const fd = new FormData();
  fd.append('file', new Blob([F.cathayFixture()]), 'cathay.txt');
  fd.append('password', 'TOPSECRET-typed-456');
  fd.append('account', String(cardA));
  const up = await fetch(`${base}/import/statement/upload`, { method: 'POST', body: fd, redirect: 'manual' });
  const sid = /s=([0-9a-f]{16})/.exec(up.headers.get('location') ?? '')?.[1];
  if (up.status !== 303 || !sid) return fail(`/import/statement/upload: ${up.status} ${up.headers.get('location')}`);
  const page = await (await fetch(`${base}/import/statement?s=${sid}`)).text();
  if (!page.includes('帳單有、帳本沒有：2 筆') || !page.includes('繳款未記') || INLINE_CODE.test(page)) fail('/import/statement page');
  const stage = join(home, 'import');
  for (const f of readdirSync(stage)) if (readFileSync(join(stage, f), 'utf8').includes('TOPSECRET')) fail('a typed password was written to the staging folder');
  if (page.includes('TOPSECRET')) fail('a typed password was echoed');
  const post = (path: string, fields: Array<[string, string]>) => fetch(base + path, { method: 'POST', redirect: 'manual', body: new URLSearchParams(fields) });
  const done = await post('/import/statement/commit', [['s', sid], ['acct_0401', String(cardA)], ['take', '1'], ['take', '2'], ['cat_1', ''], ['cat_2', '']]);
  const batch = Number(/done=(\d+)/.exec(done.headers.get('location') ?? '')?.[1]);
  if (done.status !== 303 || !batch) return fail(`/import/statement/commit: ${done.status} ${done.headers.get('location')}`);
  const after = await (await fetch(base + done.headers.get('location'))).text();
  if (!after.includes('已新增') || !after.includes('帳單有、帳本沒有：0 筆')) fail('/import/statement after commit');
  const un = await post('/import/statement/undo', [['batch', String(batch)], ['back', '/import/statement']]);
  if (un.status !== 303 || !/undone=/.test(un.headers.get('location') ?? '')) fail(`/import/statement/undo: ${un.headers.get('location')}`);
  if (demo() !== before) fail('undoing the web statement import did not restore the demo ledger byte for byte');
  // Hua Nan: a refused statement stages nothing and writes nothing, on the web
  // (no entries, autopay or assertion) and in the CLI; an accepted one commits, a second
  // run adds nothing, undo restores the ledger byte for byte.
  {
    const refusedText = F.hncbFixture().replace(/(EXAMPLE 書店\s+)450/, '$1540');
    const staged = () => (existsSync(stage) ? readdirSync(stage).sort().join(',') : '');
    const stagedBefore = staged();
    const bad = new FormData();
    bad.append('file', new Blob([refusedText]), 'hncb-bad.txt');
    bad.append('account', String(cardA));
    const rb = await fetch(`${base}/import/statement/upload`, { method: 'POST', body: bad, redirect: 'manual' });
    if (!decodeURIComponent(rb.headers.get('location') ?? '').includes('華南帳單')) fail(`refused HNCB upload: ${rb.status} ${rb.headers.get('location')}`);
    if (staged() !== stagedBefore || demo() !== before) fail('a refused HNCB upload staged a file or changed the ledger');
    const badFile = join(home, 'hncb-bad.txt');
    writeFileSync(badFile, refusedText);
    const cliBad = spawnSync(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'statement', badFile, '--account', String(cardA)], { cwd: APP, env, encoding: 'utf8' });
    if (cliBad.status === 0 || !cliBad.stderr.includes('華南帳單') || demo() !== before) fail(`refused HNCB in the CLI: ${cliBad.status} ${cliBad.stdout}${cliBad.stderr}`);

    // Without an account nothing was compared yet, and neither list says that all is well.
    const nf = new FormData();
    nf.append('file', new Blob([F.hncbFixture()]), 'hncb.txt');
    const nu = await fetch(`${base}/import/statement/upload`, { method: 'POST', body: nf, redirect: 'manual' });
    const np = await (await fetch(base + nu.headers.get('location'))).text();
    const said = ['還沒跟帳上比對', '帳單上的每一筆帳上都有了', '帳單期間內帳上的每一筆都在帳單上'].map((x) => np.split(x).length - 1).join();
    if (said !== '2,0,0') fail(`HNCB without an account: "not compared", "every line is in the ledger", "every entry is on the statement" shown ${said} times, want 2,0,0`);
    const hf = new FormData();
    hf.append('file', new Blob([F.hncbFixture()]), 'hncb.txt');
    hf.append('account', String(cardA));
    const hu = await fetch(`${base}/import/statement/upload`, { method: 'POST', body: hf, redirect: 'manual' });
    const hs = /s=([0-9a-f]{16})/.exec(hu.headers.get('location') ?? '')?.[1];
    if (hu.status !== 303 || !hs) return fail(`HNCB upload: ${hu.status} ${hu.headers.get('location')}`);
    const hp = await (await fetch(`${base}/import/statement?s=${hs}&acct_0601=${cardA}&acct_0602=${cardA}`)).text();
    if (!hp.includes('帳單有、帳本沒有：5 筆') || !hp.includes('繳款未記') || hp.includes('還沒用真實帳單驗證過') || INLINE_CODE.test(hp)) fail('HNCB /import/statement page');
    const take = [2, 3, 4, 5, 6];
    const hd = await post('/import/statement/commit', [['s', hs], ['acct_0601', String(cardA)], ['acct_0602', String(cardA)], ...take.flatMap((i) => [['take', String(i)], [`cat_${i}`, '']] as Array<[string, string]>)]);
    const hb = Number(/done=(\d+)/.exec(hd.headers.get('location') ?? '')?.[1]);
    if (hd.status !== 303 || !hb) return fail(`HNCB commit: ${hd.status} ${decodeURIComponent(hd.headers.get('location') ?? '')}`);
    const again = await (await fetch(`${base}/import/statement?s=${hs}&acct_0601=${cardA}&acct_0602=${cardA}`)).text();
    if (!again.includes('帳單有、帳本沒有：0 筆')) fail('HNCB after commit: lines still missing');
    if (!again.includes('還沒對上的列在「需要處理」') || again.includes('帳單上的每一筆帳上都有了')) fail('HNCB after commit: the page says that every line is in the ledger, and the payment is not');
    const rerun = await post('/import/statement/commit', [['s', hs], ['acct_0601', String(cardA)], ['acct_0602', String(cardA)], ['take', '2'], ['cat_2', '']]);
    if (/done=/.test(rerun.headers.get('location') ?? '')) fail('HNCB: committing the same line twice was accepted');
    const hun = await post('/import/statement/undo', [['batch', String(hb)], ['back', '/import/statement']]);
    if (!/undone=/.test(hun.headers.get('location') ?? '')) fail(`HNCB undo: ${hun.headers.get('location')}`);
    if (demo() !== before) fail('undoing the HNCB web import did not restore the demo ledger byte for byte');

    const hncbFile = join(F.STATEMENT_FIXTURES, 'hncb.txt');
    const run = () => spawnSync(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'statement', hncbFile, '--account', String(cardA)], { cwd: APP, env, encoding: 'utf8' });
    const c1 = run();
    const cb = Number(/第 (\d+) 批/.exec(c1.stdout)?.[1]);
    if (c1.status !== 0 || !c1.stdout.includes('已新增 5 筆') || !cb) fail(`HNCB CLI import: ${c1.status} ${c1.stdout}${c1.stderr}`);
    const c2 = run();
    if (c2.status !== 0 || !c2.stdout.includes('沒有要新增的明細')) fail(`HNCB CLI re-run: ${c2.status} ${c2.stdout}${c2.stderr}`);
    const cu = spawnSync(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'statement', '--undo', String(cb)], { cwd: APP, env, encoding: 'utf8' });
    if (cu.status !== 0 || demo() !== before) fail(`HNCB CLI undo did not restore the demo ledger: ${cu.status} ${cu.stdout}${cu.stderr}`);
  }
  // A card with no autopay on the web: 建立自扣 is offered only once the card's account is named
  // on the page (not by the upload link alone), creates one monthly bank -> card transfer at
  // 本期應繳 from the due date, and is not offered or accepted twice. Own card account, removed again.
  {
    const { deleteAccount } = await import('../src/accounts.js');
    const d0 = open();
    let cardN = 0;
    let bankN = 0;
    try {
      cardN = saveAccount(d0, { name: 'Card N 自扣測試', currency: 'TWD', assetClass: 'credit' }).id!;
      bankN = (d0.prepare("SELECT id FROM accounts WHERE asset_class = 'cash' AND currency = 'TWD' AND is_closed = 0 ORDER BY id LIMIT 1").get() as { id: number }).id;
    } finally {
      d0.close();
    }
    const nf = new FormData();
    nf.append('file', new Blob([F.cathayFixture()]), 'cathay.txt');
    nf.append('account', String(cardN));
    const nu = await fetch(`${base}/import/statement/upload`, { method: 'POST', body: nf, redirect: 'manual' });
    const ns = /s=([0-9a-f]{16})/.exec(nu.headers.get('location') ?? '')?.[1];
    const form = 'action="/import/statement/autopay"';
    if (!ns) fail(`建立自扣 upload: ${nu.status} ${nu.headers.get('location')}`);
    else {
      const p1 = await (await fetch(`${base}/import/statement?s=${ns}`)).text();
      if (!p1.includes('沒有轉入這張卡的週期收支') || !p1.includes('要建立自扣，先在') || p1.includes(form)) fail('建立自扣: offered for a card named only by the upload link');
      const refused = await post('/import/statement/autopay', [['s', ns], ['card', String(cardN)], ['from', String(bankN)]]);
      if (/autopay=/.test(refused.headers.get('location') ?? '')) fail('建立自扣: accepted for a card named only by the upload link');
      const p2 = await (await fetch(`${base}/import/statement?s=${ns}&acct_0401=${cardN}`)).text();
      if (!p2.includes(form) || !p2.includes(`name="acct_0401" value="${cardN}"`) || INLINE_CODE.test(p2)) fail('建立自扣: no form once the card is named');
      const fields: Array<[string, string]> = [['s', ns], ['acct_0401', String(cardN)], ['card', String(cardN)], ['from', String(bankN)]];
      const made = await post('/import/statement/autopay', fields);
      const loc = made.headers.get('location') ?? '';
      const billId = Number(/autopay=(\d+)/.exec(loc)?.[1]);
      if (made.status !== 303 || !billId) fail(`建立自扣: ${made.status} ${decodeURIComponent(loc)}`);
      else {
        const p3 = await (await fetch(base + loc)).text();
        if (!p3.includes('已建立自扣') || p3.includes(form) || !p3.includes('不用改')) fail('建立自扣: page after creating');
        const twice = await post('/import/statement/autopay', fields);
        if (/autopay=/.test(twice.headers.get('location') ?? '')) fail('建立自扣: a second autopay was created');
        const d1 = open();
        try {
          const row = d1
            .prepare('SELECT COUNT(*) AS n, b.frequency AS f, b.automatic AS auto, b.next_date AS d, t.account_id AS a, t.transfer_amount AS x FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE t.to_account_id = ?')
            .get(cardN) as { n: number; f: string; auto: number; d: string; a: number; x: number };
          eq('建立自扣 on the web: one monthly automatic transfer from the bank at 本期應繳 on the due date', [row.n, row.f, row.auto, row.d, row.a === bankN, row.x], [1, 'monthly', 1, '2030-11-02', true, 3145600]);
          if (!R.deleteBill(d1, billId).ok) fail('建立自扣: delete the created schedule');
          // What stays of a deleted schedule is its number, so that no other one gets it.
          eq('建立自扣: the number of the deleted schedule', d1.prepare("DELETE FROM meta WHERE key = 'last_deleted_bill' RETURNING value").pluck().get(), String(billId));
        } finally {
          d1.close();
        }
      }
    }
    const d2 = open();
    try {
      if (!deleteAccount(d2, cardN).ok) fail('建立自扣: delete the card account');
    } finally {
      d2.close();
    }
    if (demo() !== before) fail('the 建立自扣 check did not leave the demo ledger as it was');
  }
  // An imported (AceMoney) schedule the autopay changed is the app's from then on: importing
  // the AceMoney file again keeps the new amount and the skipped occurrence, and still
  // replaces the schedules it owns (every template shares one uid). Synthetic file, own ledger.
  {
    const { LEGACY_DB } = await import('../src/db.js');
    const { importLedger } = await import('../src/import-ledger.js');
    const { legacyTables } = await import('./legacy-fixture.js');
    const { upsertAssetClasses, ensureCurrencies } = await import('../src/init.js');
    const Database = (await import('better-sqlite3')).default;
    if (existsSync(LEGACY_DB)) fail(`an AceMoney file is already at ${LEGACY_DB}; the re-import check would replace it`);
    else {
      const z = '00000000-0000-0000-0000-000000000000';
      const legacy = new Database(LEGACY_DB);
      legacyTables(legacy);
      legacy.exec(`
        INSERT INTO currencies VALUES (1, 'TWD');
        INSERT INTO account_groups VALUES (1, 'g1', 'Bank'), (2, 'g2', 'Card');
        INSERT INTO accounts VALUES (1, 'a1', '銀行_範例', 1, NULL, 1, 0, 0, NULL), (2, 'a2', '信用卡_範例A', 2, NULL, 1, 0, 0, NULL), (3, 'a3', '信用卡_範例B', 2, NULL, 1, 0, 0, NULL), (4, 'a4', '銀行_範例二', 1, NULL, 1, 0, 0, NULL);
        INSERT INTO categories VALUES (1, 'c1', '薪水', '薪水', NULL, NULL);
        INSERT INTO bills VALUES (11, 'b11', '2030-11-02', 'monthly', 1, 0), (12, 'b12', '2030-11-02', 'monthly', 1, 5), (13, 'b13', '2030-11-05', 'monthly', 1, 0);
        INSERT INTO transactions VALUES
          (21, '${z}', '2030-11-02', 'transfer', 400000, 400000, NULL, 1, NULL, 2, NULL, NULL, NULL, 11),
          (22, '${z}', '2030-11-02', 'transfer', 300000, 300000, NULL, 1, NULL, 3, NULL, NULL, NULL, 12),
          (23, '${z}', '2030-11-05', 'income', 5000000, NULL, NULL, 1, NULL, NULL, NULL, 1, NULL, 13),
          (31, 't31', '2030-10-01', 'expense', -100000, NULL, NULL, 2, NULL, NULL, NULL, NULL, NULL, NULL);`);
      legacy.close();
      const rdb = open(join(home, 'reimport.sqlite'));
      try {
        upsertAssetClasses(rdb);
        ensureCurrencies(rdb);
        importLedger(rdb);
        const plan = (accountId: number, owed: string) =>
          ({
            statement: { issuer: 'test', issuerName: 'test', currency: 'TWD', periodStart: '2030-09-19', closingDate: '2030-10-18', dueDate: '2030-11-02', closingBalance: D.parse(owed), warnings: [], lines: [] },
            totalsOk: true,
            cards: [{ last4: '0001', label: null, accountId, account: String(accountId), source: 'chosen', guess: null }],
            lines: [],
          }) as unknown as Parameters<typeof A.applyAutopay>[1];
        const state = () =>
          rdb
            .prepare(
              `SELECT b.id, b.origin, b.next_date AS next, b.number_of_payments AS n, t.amount, t.origin AS tOrigin
                 FROM bills b JOIN transactions t ON t.bill_id = b.id ORDER BY b.id, t.id`,
            )
            .all();
        // The upload maps the card to A (2): A is written and taken over.
        const r1 = A.syncAutopay(rdb, plan(2, '31456'), null);
        if (!r1?.applied) fail(`autopay on an imported schedule: ${JSON.stringify(state())}`);
        eq('autopay on an imported schedule', state(), [
          { id: 11, origin: 'app', next: '2030-11-02', n: null, amount: 3145600, tOrigin: 'app' },
          { id: 12, origin: 'acemoney', next: '2030-11-02', n: 5, amount: 300000, tOrigin: 'acemoney' },
          { id: 13, origin: 'acemoney', next: '2030-11-05', n: null, amount: 5000000, tOrigin: 'acemoney' },
        ]);
        // The commit names B (3), which owes nothing: A is put back, ownership included, and B's occurrence skipped.
        A.syncAutopay(rdb, plan(3, '0'), A.autopayToJson(r1!) as Parameters<typeof A.syncAutopay>[2]);
        const want = [
          { id: 11, origin: 'acemoney', next: '2030-11-02', n: null, amount: 400000, tOrigin: 'acemoney' },
          { id: 12, origin: 'app', next: '2030-12-02', n: 4, amount: 300000, tOrigin: 'app' },
          { id: 13, origin: 'acemoney', next: '2030-11-05', n: null, amount: 5000000, tOrigin: 'acemoney' },
        ];
        eq('another card chosen: the first put back as imported, the second taken over', state(), want);
        // The AceMoney file changes A since: the import brings that in, and leaves B as the autopay set it.
        const src = new Database(LEGACY_DB);
        src.prepare('UPDATE transactions SET amount = 410000, transfer_amount = 410000 WHERE id = 21').run();
        src.close();
        importLedger(rdb);
        want[0]!.amount = 410000;
        eq('imported again: the autopay changes stay, the rest is replaced once', [state(), (rdb.prepare("SELECT COUNT(*) AS n FROM transactions WHERE uid = 't31'").get() as { n: number }).n], [want, 1]);
        // Deleting the taken-over schedule is remembered by its uid, so the import does not bring it back.
        if (!R.deleteBill(rdb, 12).ok) fail('delete the taken-over schedule');
        importLedger(rdb);
        eq('a taken-over schedule deleted stays deleted, the others imported once', state(), [want[0], want[2]]);
        // Taken over again, then edited by hand to another funding account with the amount
        // left as written: another card chosen later keeps it, and so does the import.
        const r4 = A.syncAutopay(rdb, plan(2, '31456'), null);
        if (!R.saveBill(rdb, { id: 11, type: 'transfer', accountId: 4, toAccountId: 2, amount: '31456', nextDate: '2030-11-02', frequency: 'monthly', automatic: true }).ok) fail('edit the taken-over schedule');
        const r5 = A.syncAutopay(rdb, plan(3, '0'), A.autopayToJson(r4!) as Parameters<typeof A.syncAutopay>[2]);
        const funding = () => (rdb.prepare('SELECT account_id AS a FROM transactions WHERE bill_id = 11').get() as { a: number }).a;
        const edited = { id: 11, origin: 'app', next: '2030-11-02', n: null, amount: 3145600, tOrigin: 'app' };
        eq('edited after the write, same amount: kept on a remap', [r5?.kept?.map((w) => w.billId), r5?.reverted ?? [], state()[0], funding()], [[11], [], edited, 4]);
        importLedger(rdb);
        eq('and kept by the import', [state()[0], funding()], [edited, 4]);
      } finally {
        rdb.close();
        rmSync(LEGACY_DB, { force: true });
      }
    }
  }
  // Multi-card arrangements against postings, earlier writes and refusals, on a ledger of its own.
  {
    const { upsertAssetClasses, ensureCurrencies } = await import('../src/init.js');
    const pdb = open(join(home, 'autopay-probe.sqlite'));
    try {
      upsertAssetClasses(pdb);
      ensureCurrencies(pdb);
      type Plan = Parameters<typeof A.applyAutopay>[1];
      type Prior = Parameters<typeof A.syncAutopay>[2];
      const acc = (name: string, assetClass: string) => {
        const r = saveAccount(pdb, { name, currency: 'TWD', assetClass });
        if (!r.ok) throw new Error(`${name}: ${r.error}`);
        return r.id!;
      };
      const bankP = acc('Bank P', 'cash');
      const [cA, cB, cC] = [acc('Card PA', 'credit'), acc('Card PB', 'credit'), acc('Card PC', 'credit')];
      const billP = (to: number, amount: string, nextDate: string, numberOfPayments?: number) => {
        const r = R.saveBill(pdb, { type: 'transfer', accountId: bankP, toAccountId: to, amount, nextDate, frequency: 'monthly', automatic: true, numberOfPayments });
        if (!r.ok) throw new Error(`bill: ${r.error}`);
        return r.id!;
      };
      const tm = (billId: number) => (pdb.prepare('SELECT transfer_amount AS x FROM transactions WHERE bill_id = ?').get(billId) as { x: number }).x;
      const setT = (billId: number, minor: number) => pdb.prepare('UPDATE transactions SET amount = ?, transfer_amount = ? WHERE bill_id = ?').run(minor, minor, billId);
      const setNext = (billId: number, date: string) => pdb.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run(date, billId);
      const post = (billId: number, amount: string) => {
        const r = R.postBill(pdb, billId, { amount });
        if (!r.ok) throw new Error(`post: ${r.error}`);
        return (pdb.prepare('SELECT MAX(id) AS id FROM transactions WHERE from_bill = ?').get(billId) as { id: number }).id;
      };
      const unpost = (id: number) => {
        if (!R.unpostBill(pdb, id).ok) throw new Error('unpost');
      };
      const changes = (p: ReturnType<typeof A.planAutopay>) => (p.kind === 'change' ? p.changes.map((c) => [c.action, D.toString(c.amount, 0)]) : p.kind);
      const pplan = (cards: Array<[string, number]>, lines: Array<[number, string]>, owed: string) =>
        ({
          statement: { issuer: 'test', issuerName: 'test', currency: 'TWD', periodStart: '2030-09-19', closingDate: '2030-10-18', dueDate: '2030-11-02', closingBalance: D.parse(owed), warnings: [], lines: [] },
          totalsOk: true,
          cards: cards.map(([last4, accountId]) => ({ last4, label: null, accountId, account: `card ${accountId}`, source: 'chosen', guess: null })),
          lines: lines.map(([accountId, amount], index) => ({ line: { index, kind: 'purchase', amount: D.parse(amount), date: '2030-10-01', description: 'x' }, accountId })),
        }) as unknown as Plan;
      const AB = pplan([['0001', cA], ['0002', cB]], [[cA, '100'], [cB, '50']], '150');
      const AC = pplan([['0001', cA], ['0002', cC]], [[cA, '100'], [cC, '50']], '150');
      const json = (r: ReturnType<typeof A.syncAutopay>) => A.autopayToJson(r!) as Prior;

      // B's last payment, posted in this period, finished its schedule: still one autopay per card.
      const bA = billP(cA, '40', '2030-11-02');
      const bFinal = billP(cB, '50', '2030-11-02', 1);
      const finalPost = post(bFinal, '50');
      eq('a card paid off this period by a finished schedule: the other card takes its own share', [changes(A.planAutopay(pdb, AB)), A.applyAutopay(pdb, AB).applied, tm(bA)], [[['update', '100']], true, 10000]);
      eq('read again: nothing more', A.applyAutopay(pdb, AB).applied ?? false, false);
      pdb.prepare('UPDATE transactions SET date = ? WHERE id = ?').run('2030-10-01', finalPost);
      eq('finished before this period: one autopay pays the whole statement', changes(A.planAutopay(pdb, AB)), [['update', '150']]);
      pdb.prepare('UPDATE transactions SET date = ? WHERE id = ?').run('2030-11-02', finalPost);
      // ... whose final posting went to another account: B is still owed, and A is not given the lot.
      pdb.prepare('UPDATE transactions SET to_account_id = ? WHERE id = ?').run(cC, finalPost);
      const misdirected = A.planAutopay(pdb, AB);
      eq('a finished schedule posted elsewhere: B still owes, A unchanged', [misdirected.kind, misdirected.kind === 'uncovered' ? misdirected.cards.map((c) => [c.account, D.toString(c.owed, 0), D.toString(c.paid, 0)]) : null, A.applyAutopay(pdb, AB).applied ?? false, tm(bA)], ['uncovered', [[`card ${cB}`, '50', '0']], false, 10000]);
      pdb.prepare('UPDATE transactions SET to_account_id = ? WHERE id = ?').run(cB, finalPost);
      // A replacement schedule into B due in the same period takes only what the final one left.
      const bNew = billP(cB, '50', '2030-11-02');
      eq('final payment in full, replacement due: the replacement skipped', [changes(A.planAutopay(pdb, AB)), A.applyAutopay(pdb, AB).applied, (pdb.prepare('SELECT next_date AS d FROM bills WHERE id = ?').get(bNew) as { d: string }).d], [[['same', '100'], ['skip', '0']], true, '2030-12-02']);
      eq('second read after the skip: nothing more', [A.applyAutopay(pdb, AB).applied ?? false, (pdb.prepare('SELECT next_date AS d FROM bills WHERE id = ?').get(bNew) as { d: string }).d], [false, '2030-12-02']);
      setNext(bNew, '2030-11-02');
      pdb.prepare('UPDATE transactions SET transfer_amount = 3000, amount = 3000 WHERE id = ?').run(finalPost);
      eq('final payment in part, replacement due: the replacement takes the rest', [changes(A.planAutopay(pdb, AB)), A.applyAutopay(pdb, AB).applied, tm(bNew)], [[['same', '100'], ['update', '20']], true, 2000]);
      eq('second read: unchanged', [A.applyAutopay(pdb, AB).applied ?? false, tm(bNew)], [false, 2000]);
      if (!R.deleteBill(pdb, bNew).ok) fail('drop the replacement');
      // Nothing due at all: A posted its 100 and B's final instalment paid 1 of 50.
      pdb.prepare('UPDATE transactions SET transfer_amount = 100, amount = 100 WHERE id = ?').run(finalPost);
      const postA = post(bA, '100');
      const short = A.planAutopay(pdb, AB);
      eq('everything posted, B short: named, nothing changed', [short.kind, short.kind === 'uncovered' ? short.cards.map((c) => [c.account, D.toString(c.owed, 0), D.toString(c.paid, 0)]) : null, A.applyAutopay(pdb, AB).applied ?? false, tm(bA)], ['uncovered', [[`card ${cB}`, '50', '1']], false, 10000]);
      pdb.prepare('UPDATE transactions SET transfer_amount = 5000, amount = 5000 WHERE id = ?').run(finalPost);
      eq('everything posted in full: posted, nothing changed', [A.planAutopay(pdb, AB).kind, A.applyAutopay(pdb, AB).applied ?? false, tm(bA)], ['posted', false, 10000]);
      unpost(postA);
      unpost(finalPost);
      if (!R.deleteBill(pdb, bFinal).ok) fail('drop the finished schedule');

      // B's share settled by what its postings in the period credited to B, not by any posting.
      const bB = billP(cB, '20', '2030-11-02');
      setT(bA, 4000);
      let pB = post(bB, '50');
      eq('B posted its whole share: A changes', changes(A.planAutopay(pdb, AB)), [['update', '100']]);
      unpost(pB);
      pB = post(bB, '1');
      const partial = A.planAutopay(pdb, AB);
      eq('B posted part of its share: nothing changes', [partial.kind, partial.kind === 'uncovered' ? partial.cards.map((c) => [c.account, D.toString(c.owed, 0), D.toString(c.paid, 0)]) : null], ['uncovered', [[`card ${cB}`, '50', '1']]]);
      unpost(pB);
      pB = post(bB, '50');
      pdb.prepare('UPDATE transactions SET to_account_id = ? WHERE id = ?').run(cC, pB);
      eq('B posted to another account: nothing changes', A.planAutopay(pdb, AB).kind, 'uncovered');
      unpost(pB);
      eq('after the unposts', [tm(bA), tm(bB)], [4000, 2000]);

      // The upload maps the second card to B and writes A and B. A is then edited by hand, and
      // the commit maps it to C, whose earlier occurrence is still unposted: B is put back, A
      // kept, nothing else written. Once that occurrence is dealt with, applying again on the
      // same statement writes C -- and never A -- and a third press does nothing.
      const bC = billP(cC, '30', '2030-10-02');
      setNext(bC, '2031-01-02');
      const r1 = A.syncAutopay(pdb, AB, null);
      eq('first mapping written', [r1?.applied, tm(bA), tm(bB)], [true, 10000, 5000]);
      setT(bA, 777700);
      setNext(bC, '2030-10-02');
      const r2 = A.syncAutopay(pdb, AC, json(r1));
      eq('remap onto an unposted occurrence: B put back, A kept, nothing written', [r2?.kind, r2?.applied ?? false, r2?.reverted?.map((w) => w.billId), r2?.kept?.map((w) => w.billId), tm(bA), tm(bB), tm(bC)], ['overdue', false, [bB], [bA], 777700, 2000, 3000]);
      setNext(bC, '2030-11-02');
      const r3 = A.syncAutopay(pdb, AC, json(r2));
      eq('the same statement applied again once that is dealt with: C written, A held', [r3 ? changes(r3) : null, r3?.applied, r3?.kept?.map((w) => w.billId), tm(bA), tm(bC)], [[['held', '100'], ['update', '50']], true, [bA], 777700, 5000]);
      eq('and again: nothing', [A.syncAutopay(pdb, AC, json(r3)), tm(bA), tm(bC), (pdb.prepare('SELECT next_date AS d FROM bills WHERE id = ?').get(bC) as { d: string }).d], [null, 777700, 5000, '2030-11-02']);
      for (const id of [bA, bB, bC]) if (!R.deleteBill(pdb, id).ok) fail('drop probe schedule');

      // Credits netted for one payment destination too, and by where each posting went.
      const [cD, cE, cF] = [acc('Card PD', 'credit'), acc('Card PE', 'credit'), acc('Card PF', 'credit')];
      const nextOf = (billId: number) => (pdb.prepare('SELECT next_date AS d FROM bills WHERE id = ?').get(billId) as { d: string }).d;
      const DE = pplan([['0004', cD], ['0005', cE]], [[cD, '100'], [cE, '50']], '150');
      const DOnly = pplan([['0004', cD]], [[cD, '100']], '100');
      const finD = billP(cD, '100', '2030-11-02', 1);
      const finDPost = post(finD, '100');
      const repD = billP(cD, '30', '2030-11-02');
      eq('one card, final payment in full, replacement due: skipped', [changes(A.planAutopay(pdb, DOnly)), A.applyAutopay(pdb, DOnly).applied, nextOf(repD), tm(repD)], [[['skip', '0']], true, '2030-12-02', 3000]);
      eq('one card, read again: paid, nothing more', [A.planAutopay(pdb, DOnly).kind, A.applyAutopay(pdb, DOnly).applied ?? false, nextOf(repD)], ['posted', false, '2030-12-02']);
      setNext(repD, '2030-11-02');
      pdb.prepare('UPDATE transactions SET amount = 4000, transfer_amount = 4000 WHERE id = ?').run(finDPost);
      eq('one card, final payment in part: the replacement takes the rest', [changes(A.planAutopay(pdb, DOnly)), A.applyAutopay(pdb, DOnly).applied, tm(repD), A.applyAutopay(pdb, DOnly).applied ?? false], [[['update', '60']], true, 6000, false]);
      eq('two printed cards, one destination: the total less what was paid', [changes(A.planAutopay(pdb, DE)), A.applyAutopay(pdb, DE).applied, tm(repD), A.applyAutopay(pdb, DE).applied ?? false, nextOf(repD)], [[['update', '110']], true, 11000, false, '2030-11-02']);
      // The schedule that paid is deleted: its payment still counts for the period.
      eq('paying schedule still there: the replacement takes the rest', changes(A.planAutopay(pdb, DOnly)), [['update', '60']]);
      if (!R.deleteBill(pdb, finD).ok) fail('delete the paying schedule');
      eq('paying schedule deleted: the replacement still takes the rest', changes(A.planAutopay(pdb, DOnly)), [['update', '60']]);
      pdb.prepare('UPDATE transactions SET amount = 10000, transfer_amount = 10000 WHERE id = ?').run(finDPost);
      eq('paying schedule deleted, paid in full: nothing more scheduled', changes(A.planAutopay(pdb, DOnly)), [['skip', '0']]);
      pdb.prepare('UPDATE transactions SET amount = 4000, transfer_amount = 4000 WHERE id = ?').run(finDPost);
      unpost(finDPost);
      for (const id of [finD, repD]) if (!R.deleteBill(pdb, id).ok) fail('drop probe schedule');
      if (pdb.prepare('SELECT 1 FROM bills WHERE id = ?').get(finD)) fail('a deleted schedule with no postings left is still stored');
      // E's final 50 went to D; both have a replacement due: each takes its share less what reached it.
      const finE = billP(cE, '50', '2030-11-02', 1);
      const finEPost = post(finE, '50');
      pdb.prepare('UPDATE transactions SET to_account_id = ? WHERE id = ?').run(cD, finEPost);
      const bD = billP(cD, '90', '2030-11-02');
      const bE = billP(cE, '20', '2030-11-02');
      eq('a posting to the other printed card counts there', [changes(A.planAutopay(pdb, DE)), A.applyAutopay(pdb, DE).applied, tm(bD), tm(bE), nextOf(bD), nextOf(bE)], [[['update', '50'], ['update', '50']], true, 5000, 5000, '2030-11-02', '2030-11-02']);
      pdb.prepare('UPDATE transactions SET to_account_id = ? WHERE id = ?').run(cF, finEPost);
      eq('a posting to a card the statement does not print settles nothing', [changes(A.planAutopay(pdb, DE)), A.applyAutopay(pdb, DE).applied, tm(bD), tm(bE)], [[['update', '100'], ['same', '50']], true, 10000, 5000]);
      pdb.prepare('UPDATE transactions SET to_account_id = ? WHERE id = ?').run(cE, finEPost);
      unpost(finEPost);
      if (!R.deleteBill(pdb, finE).ok) fail('drop probe schedule');
      // Nothing due, nothing paid, split not trustworthy: not "posted".
      setNext(bD, '2030-12-02');
      setNext(bE, '2030-12-02');
      const unread = { ...DE, statement: { ...DE.statement, warnings: ['unread row'] } } as Plan;
      const unreconciled = { ...DE, statement: { ...DE.statement, closingBalance: D.parse('151') } } as Plan;
      const kindOf = (p: Plan) => {
        const r = A.planAutopay(pdb, p);
        return [r.kind, (r as { reason?: string }).reason ?? null, A.applyAutopay(pdb, p).applied ?? false];
      };
      eq('nothing due or paid, unread rows / unreconciled split: not posted, nothing written', [kindOf(unread), kindOf(unreconciled), tm(bD), tm(bE), nextOf(bD), nextOf(bE)], [['unsplit', 'warnings', false], ['unsplit', 'lines', false], 10000, 5000, '2030-12-02', '2030-12-02']);
      const pD = (() => {
        const r = R.postBill(pdb, bD, { amount: '100', date: '2030-11-02', period: '2030-12-02' });
        if (!r.ok) throw new Error(`post: ${r.error}`);
        return (pdb.prepare('SELECT MAX(id) AS id FROM transactions WHERE from_bill = ?').get(bD) as { id: number }).id;
      })();
      const pE = (() => {
        const r = R.postBill(pdb, bE, { amount: '50', date: '2030-11-02', period: '2030-12-02' });
        if (!r.ok) throw new Error(`post: ${r.error}`);
        return (pdb.prepare('SELECT MAX(id) AS id FROM transactions WHERE from_bill = ?').get(bE) as { id: number }).id;
      })();
      eq('the same with the period paid in full: posted', [kindOf(unread)[0], tm(bD), tm(bE)], ['posted', 10000, 5000]);
      unpost(pD);
      unpost(pE);
      for (const id of [bD, bE]) if (!R.deleteBill(pdb, id).ok) fail('drop probe schedule');

      // A credit read from the posting, not from the schedule as it is now: the schedule that
      // paid G 100 was edited since to pay another card from next month on.
      const [cG, cH] = [acc('Card PG', 'credit'), acc('Card PH', 'credit')];
      const GOnly = pplan([['0007', cG]], [[cG, '100']], '100');
      const oldG = billP(cG, '100', '2030-11-02');
      const pG = post(oldG, '100');
      if (!R.saveBill(pdb, { id: oldG, type: 'transfer', accountId: bankP, toAccountId: cH, amount: '100', nextDate: '2030-12-02', frequency: 'monthly', automatic: true }).ok) fail('retarget the old schedule');
      const repG = billP(cG, '30', '2030-11-02');
      eq('paid before the schedule was retargeted: the replacement skipped', [changes(A.planAutopay(pdb, GOnly)), A.applyAutopay(pdb, GOnly).applied, nextOf(repG), tm(repG)], [[['skip', '0']], true, '2030-12-02', 3000]);
      eq('read again: posted, nothing written', [A.planAutopay(pdb, GOnly).kind, A.applyAutopay(pdb, GOnly).applied ?? false, nextOf(repG), tm(repG)], ['posted', false, '2030-12-02', 3000]);
      setNext(repG, '2030-11-02');
      pdb.prepare('UPDATE transactions SET amount = 4000, transfer_amount = 4000 WHERE id = ?').run(pG);
      eq('paid in part before the retarget: the replacement takes the rest', [changes(A.planAutopay(pdb, GOnly)), A.applyAutopay(pdb, GOnly).applied, tm(repG), A.applyAutopay(pdb, GOnly).applied ?? false, nextOf(repG)], [[['update', '60']], true, 6000, false, '2030-11-02']);
      pdb.prepare('UPDATE transactions SET to_account_id = ? WHERE id = ?').run(cH, pG);
      eq('that payment went to a card the statement does not print: the whole amount', [changes(A.planAutopay(pdb, GOnly)), A.applyAutopay(pdb, GOnly).applied, tm(repG)], [[['update', '100']], true, 10000]);
      pdb.prepare('UPDATE transactions SET to_account_id = ? WHERE id = ?').run(cG, pG);
      unpost(pG);
      for (const id of [oldG, repG]) if (!R.deleteBill(pdb, id).ok) fail('drop probe schedule');

      // One bank debit of 150 booked per card, J owing 20 and K 130; 50 already reached J.
      // Skipping J and scheduling K's 130 would pay 180: refused, nothing written.
      const [cJ, cK] = [acc('Card PJ', 'credit'), acc('Card PK', 'credit')];
      const JK = pplan([['0008', cJ], ['0009', cK]], [[cJ, '20'], [cK, '130']], '150');
      const finJ = billP(cJ, '50', '2030-11-02', 1);
      const pJ = post(finJ, '50');
      const bJ = billP(cJ, '15', '2030-11-02');
      const bK = billP(cK, '120', '2030-11-02');
      const held2 = () => [tm(bJ), tm(bK), nextOf(bJ), nextOf(bK)];
      const over = A.planAutopay(pdb, JK);
      eq('J credited more than its share, J due: refused, nothing written', [over.kind, over.kind === 'overpaid' ? over.cards.map((c) => [c.account, D.toString(c.owed, 0), D.toString(c.paid, 0)]) : null, A.applyAutopay(pdb, JK).applied ?? false, ...held2()], ['overpaid', [[`card ${cJ}`, '20', '50']], false, 1500, 12000, '2030-11-02', '2030-11-02']);
      if (!R.deleteBill(pdb, bJ).ok) fail('drop J');
      eq('J credited more than its share, only its finished schedule: refused, nothing written', [A.planAutopay(pdb, JK).kind, A.applyAutopay(pdb, JK).applied ?? false, tm(bK), nextOf(bK)], ['overpaid', false, 12000, '2030-11-02']);
      unpost(pJ);
      for (const id of [finJ, bK]) if (!R.deleteBill(pdb, id).ok) fail('drop probe schedule');

      // M owes 100 and N 50, each with its own schedule; N's posted 20 leaves it 30 short. Editing
      // only N's schedule to pay another card from next month must not make M's the one for the
      // whole statement: still uncovered, M untouched, also on a fresh upload.
      const [cM, cN, cO] = [acc('Card PM', 'credit'), acc('Card PN', 'credit'), acc('Card PO', 'credit')];
      const MN = pplan([['0010', cM], ['0011', cN]], [[cM, '100'], [cN, '50']], '150');
      const bM = billP(cM, '15', '2030-11-02');
      const bN = billP(cN, '50', '2030-11-02');
      const pN = post(bN, '20');
      const shortN = () => {
        const r = A.planAutopay(pdb, MN);
        return [r.kind, r.kind === 'uncovered' ? r.cards.map((c) => [c.account, D.toString(c.owed, 0), D.toString(c.paid, 0)]) : null];
      };
      eq('N short, its schedule as it was: uncovered, M untouched', [...shortN(), A.applyAutopay(pdb, MN).applied ?? false, tm(bM), nextOf(bM)], ['uncovered', [[`card ${cN}`, '50', '20']], false, 1500, '2030-11-02']);
      if (!R.saveBill(pdb, { id: bN, type: 'transfer', accountId: bankP, toAccountId: cO, amount: '50', nextDate: '2030-12-02', frequency: 'monthly', automatic: true }).ok) fail('retarget N');
      eq('N short, its schedule since edited to pay another card: still uncovered, M untouched', [...shortN(), A.applyAutopay(pdb, MN).applied ?? false, tm(bM), nextOf(bM)], ['uncovered', [[`card ${cN}`, '50', '20']], false, 1500, '2030-11-02']);
      // A fresh upload writes nothing (null), and the page plans afresh: uncovered again.
      eq('and on a fresh upload', [A.syncAutopay(pdb, MN, null), ...shortN(), tm(bM), nextOf(bM)], [null, 'uncovered', [[`card ${cN}`, '50', '20']], 1500, '2030-11-02']);
      unpost(pN);
      if (!R.deleteBill(pdb, bN).ok) fail('drop N');
      // M's schedule alone pays the lot: a genuinely consolidated debit, less what it already paid.
      eq('one schedule for both cards: the total', [changes(A.planAutopay(pdb, MN)), A.applyAutopay(pdb, MN).applied, tm(bM), nextOf(bM)], [[['update', '150']], true, 15000, '2030-11-02']);
      // That consolidated schedule's earlier posting this period went to N: which card it paid cannot
      // be told from the schedule, so the split decides -- and N credited past its share is refused.
      const bM0 = billP(cM, '60', '2030-11-02', 1);
      const pM0 = post(bM0, '60');
      pdb.prepare('UPDATE transactions SET to_account_id = ? WHERE id = ?').run(cN, pM0);
      eq('a consolidated posting that reached the other printed card: refused, M untouched', [A.planAutopay(pdb, MN).kind, A.applyAutopay(pdb, MN).applied ?? false, tm(bM), nextOf(bM)], ['overpaid', false, 15000, '2030-11-02']);
      unpost(pM0);
      for (const id of [bM0, bM]) if (!R.deleteBill(pdb, id).ok) fail('drop probe schedule');
    } finally {
      pdb.close();
    }
  }
  // On upload the autopay takes the amount due at once. Choosing another account afterwards --
  // on the commit, or on 套用對應 alone when nothing is left to add -- puts back what the
  // upload wrote, unless the schedule changed since, and writes the chosen card's instead.
  // A card with no account (the demo cannot guess this one) waits for one, and undoing the
  // batch leaves the autopay as it is.
  {
    // The demo's card payment schedule has no amount of its own: the statement decides it.
    const d = open();
    const demoBill = d
      .prepare("SELECT b.id, b.next_date, t.amount, t.transfer_amount, t.account_id FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE t.type = 'transfer' AND t.to_account_id = ?")
      .all(cardA) as Array<{ id: number; next_date: string; amount: number; transfer_amount: number; account_id: number }>;
    if (demoBill.length !== 1) fail(`demo card payment schedule: ${JSON.stringify(demoBill)}`);
    const billA = demoBill[0]!.id;
    const setT = (billId: number, minor: number) => d.prepare('UPDATE transactions SET amount = ?, transfer_amount = ? WHERE bill_id = ?').run(minor, minor, billId);
    const tmpl = (billId = billA) => (d.prepare('SELECT transfer_amount AS x FROM transactions WHERE bill_id = ?').get(billId) as { x: number }).x;
    const counts = () => JSON.stringify(d.prepare('SELECT (SELECT COUNT(*) FROM transactions) AS t, (SELECT COUNT(*) FROM import_batches) AS b').get());
    const upload = async (account?: number) => {
      const f = new FormData();
      f.append('file', new Blob([F.cathayFixture()]), 'cathay.txt');
      if (account) f.append('account', String(account));
      const u = await fetch(`${base}/import/statement/upload`, { method: 'POST', body: f, redirect: 'manual' });
      return /s=([0-9a-f]{16})/.exec(u.headers.get('location') ?? '')?.[1] ?? '';
    };
    const view = async (r: Response) => (await fetch(base + r.headers.get('location'))).text();
    d.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run('2030-11-02', billA);
    setT(billA, 4000000);
    const must = <T extends { ok: boolean; error?: string; id?: number }>(what: string, r: T): T => {
      if (!r.ok) throw new Error(`${what}: ${r.error}`);
      return r;
    };
    const cardB = must('card B', saveAccount(d, { name: 'Card B 自扣測試', currency: 'TWD', assetClass: 'credit' })).id!;
    const billB = must('autopay B', R.saveBill(d, { type: 'transfer', accountId: demoBill[0]!.account_id, toAccountId: cardB, amount: '12345', nextDate: '2030-11-02', frequency: 'monthly', automatic: true })).id!;
    let committed = 0;
    const batches: number[] = [];
    try {
      const s1 = await upload(cardA);
      const p1 = await (await fetch(`${base}/import/statement?s=${s1}`)).text();
      if (tmpl() !== 3145600 || !p1.includes('已把 2030-11-02 的自扣')) fail(`autopay on upload: template ${tmpl()}, page says it: ${p1.includes('已把 2030-11-02 的自扣')}`);
      // The commit names card B: A is put back, B takes the amount.
      const c1 = await post('/import/statement/commit', [['s', s1], ['acct_0401', String(cardB)], ['take', '1'], ['cat_1', '']]);
      const b1 = Number(/done=(\d+)/.exec(c1.headers.get('location') ?? '')?.[1]);
      batches.push(b1);
      const after1 = await view(c1);
      if (!b1 || tmpl() !== 4000000 || tmpl(billB) !== 3145600 || !after1.includes('已經改回原本的樣子'))
        fail(`autopay, commit to another card: batch ${b1}, A ${tmpl()}, B ${tmpl(billB)}, put back said: ${after1.includes('已經改回原本的樣子')}`);
      await post('/import/statement/undo', [['batch', String(b1)], ['back', '/import/statement']]);
      if (tmpl(billB) !== 3145600) fail('undoing the batch put the old autopay amount back');
      // No account for the card: nothing written; 套用對應 alone writes it and adds nothing.
      const s2 = await upload();
      const p2 = await (await fetch(`${base}/import/statement?s=${s2}`)).text();
      if (tmpl() !== 4000000 || !p2.includes('自扣金額會跟著本期應繳更新')) fail(`autopay with no account for the card: template ${tmpl()}`);
      const n2 = counts();
      const m2 = await post('/import/statement/map', [['s', s2], ['acct_0401', String(cardA)]]);
      const after2 = await view(m2);
      if (m2.status !== 303 || tmpl() !== 3145600 || counts() !== n2 || !after2.includes('已把 2030-11-02 的自扣'))
        fail(`autopay on 套用對應: ${m2.status}, template ${tmpl()}, rows ${n2} -> ${counts()}`);
      // Every line added on A, then a fresh read: nothing left to add, and the upload's guess
      // writes A at once. 套用對應 to B with A edited since leaves A alone.
      const c3 = await post('/import/statement/commit', [['s', s2], ['acct_0401', String(cardA)], ['take', '1'], ['take', '2'], ['cat_1', ''], ['cat_2', '']]);
      committed = Number(/done=(\d+)/.exec(c3.headers.get('location') ?? '')?.[1]);
      batches.push(committed);
      d.prepare('DELETE FROM card_statement_accounts WHERE account_id = ?').run(cardA);
      setT(billA, 4000000);
      setT(billB, 1234500);
      const s3 = await upload();
      const p3 = await (await fetch(`${base}/import/statement?s=${s3}`)).text();
      if (!committed || p3.includes('id="stmt-commit"') || !p3.includes('action="/import/statement/map"') || tmpl() !== 3145600)
        fail(`autopay, everything already added: batch ${committed}, commit form ${p3.includes('id="stmt-commit"')}, template ${tmpl()}`);
      setT(billA, 5000000);
      const n3 = counts();
      const m3 = await post('/import/statement/map', [['s', s3], ['acct_0401', String(cardB)]]);
      const after3 = await view(m3);
      if (tmpl() !== 5000000 || tmpl(billB) !== 3145600 || counts() !== n3 || !after3.includes('沒有改回'))
        fail(`autopay, 套用對應 to another card after an edit: A ${tmpl()}, B ${tmpl(billB)}, rows ${n3} -> ${counts()}, kept said: ${after3.includes('沒有改回')}`);
      const m4 = await post('/import/statement/map', [['s', s3], ['acct_0401', String(cardB)]]);
      if (m4.status !== 303 || tmpl(billB) !== 3145600 || counts() !== n3) fail('套用對應 again with the same card changed something');
    } finally {
      if (committed) await post('/import/statement/undo', [['batch', String(committed)], ['back', '/import/statement']]);
      // Test-only audit rows, like the account they name.
      for (const id of batches) d.prepare('DELETE FROM import_batches WHERE id = ?').run(id);
      R.deleteBill(d, billB);
      d.prepare('DELETE FROM accounts WHERE id = ?').run(cardB);
      d.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run(demoBill[0]!.next_date, billA);
      d.prepare('UPDATE transactions SET amount = ?, transfer_amount = ? WHERE bill_id = ?').run(demoBill[0]!.amount, demoBill[0]!.transfer_amount, billA);
      d.close();
    }
  }
  // The CLI follows the statement's autopay like a web upload: --dry-run says what it would change
  // and writes nothing; a card with no account changes nothing; an import sets it, a re-run that
  // adds nothing finds it set already, and undoing the batch leaves it (as on the web).
  {
    const d = open();
    const demoBill = d
      .prepare("SELECT b.id, b.next_date, t.amount, t.transfer_amount FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE t.type = 'transfer' AND t.to_account_id = ?")
      .get(cardA) as { id: number; next_date: string; amount: number; transfer_amount: number };
    const billA = demoBill.id;
    const tmpl = () => (d.prepare('SELECT transfer_amount AS x FROM transactions WHERE bill_id = ?').get(billA) as { x: number }).x;
    const txCount = () => (d.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n;
    const file = join(home, 'cathay-cli.txt');
    writeFileSync(file, F.cathayFixture());
    const cli = (...args: string[]) => spawnSync(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'statement', file, ...args], { cwd: APP, env, encoding: 'utf8' });
    d.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run('2030-11-02', billA);
    d.prepare('UPDATE transactions SET amount = ?, transfer_amount = ? WHERE bill_id = ?').run(4000000, 4000000, billA);
    const tx0 = txCount();
    const maps0 = d.prepare('SELECT * FROM card_statement_accounts').all() as Array<Record<string, unknown>>;
    let batch = 0;
    try {
      const dry = cli('--account', `0401=${cardA}`, '--dry-run');
      if (dry.status !== 0 || !dry.stdout.includes('不加 --dry-run 時，會把 2030-11-02 的自扣') || !dry.stdout.includes('31,456') || tmpl() !== 4000000 || txCount() !== tx0)
        fail(`CLI --dry-run autopay: ${dry.status} template ${tmpl()} ${dry.stdout}${dry.stderr}`);
      const unsettled = '末四碼 0401 沒有用 --account 指定帳戶，自扣沒有更新';
      const none = cli();
      if (none.status !== 0 || !none.stdout.includes(unsettled) || tmpl() !== 4000000 || txCount() !== tx0)
        fail(`CLI with an unmapped card changed the autopay or the ledger: ${none.status} template ${tmpl()} ${none.stdout}${none.stderr}`);
      // A guess matches lines by date and amount, not the card: one of the statement's charges already
      // on another card makes the CLI guess that card. The first run adds the other charge there and
      // remembers the guess; the second (and its --dry-run) adds nothing. No run moves either autopay.
      {
        const cardG = saveAccount(d, { name: 'Card G 推測測試', currency: 'TWD', assetClass: 'credit' }).id!;
        const from = (d.prepare('SELECT account_id AS a FROM transactions WHERE bill_id = ?').get(billA) as { a: number }).a;
        const billG = R.saveBill(d, { type: 'transfer', accountId: from, toAccountId: cardG, amount: '40000', nextDate: '2030-11-02', frequency: 'monthly', automatic: true }).id!;
        const planted = [addEntry(d, { date: '2030-09-15', type: 'expense', accountId: cardG, amount: '23456' }).id!];
        let gBatch = 0;
        const tmplG = () => (d.prepare('SELECT transfer_amount AS x FROM transactions WHERE bill_id = ?').get(billG) as { x: number }).x;
        try {
          const txG = txCount();
          const g1 = cli();
          gBatch = Number(/第 (\d+) 批/.exec(g1.stdout)?.[1]);
          const savedG = d.prepare('SELECT 1 FROM card_statement_accounts WHERE card_last4 = ? AND account_id = ?').get('0401', cardG) !== undefined;
          if (g1.status !== 0 || !g1.stdout.includes('推測') || !gBatch || txCount() !== txG + 1 || !savedG || !g1.stdout.includes(unsettled) || tmplG() !== 4000000 || tmpl() !== 4000000)
            fail(`CLI with a guessed card account, first run: ${g1.status} batch ${gBatch} remembered ${savedG} G ${tmplG()} A ${tmpl()} rows ${txG} -> ${txCount()} ${g1.stdout}${g1.stderr}`);
          for (const args of [['--dry-run'], []]) {
            const g = cli(...args);
            if (g.status !== 0 || !g.stdout.includes(unsettled) || tmplG() !== 4000000 || tmpl() !== 4000000 || txCount() !== txG + 1)
              fail(`CLI with a remembered guess ${args.join(' ')}: ${g.status} G ${tmplG()} A ${tmpl()} rows ${txG + 1} -> ${txCount()} ${g.stdout}${g.stderr}`);
          }
        } finally {
          if (gBatch) spawnSync(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'statement', '--undo', String(gBatch)], { cwd: APP, env, encoding: 'utf8' });
          for (const id of planted) deleteEntry(d, id);
          R.deleteBill(d, billG);
          d.prepare('DELETE FROM card_statement_accounts WHERE account_id = ?').run(cardG);
          d.prepare('DELETE FROM accounts WHERE id = ?').run(cardG);
        }
      }
      const run = cli('--account', `0401=${cardA}`);
      batch = Number(/第 (\d+) 批/.exec(run.stdout)?.[1]);
      if (run.status !== 0 || !batch || txCount() === tx0 || tmpl() !== 3145600 || !run.stdout.includes('已把 2030-11-02 的自扣'))
        fail(`CLI import did not set the autopay: ${run.status} batch ${batch} template ${tmpl()} ${run.stdout}${run.stderr}`);
      const again = cli('--account', `0401=${cardA}`);
      if (again.status !== 0 || !again.stdout.includes('沒有要新增的明細') || !again.stdout.includes('已經是 31,456') || tmpl() !== 3145600)
        fail(`CLI re-run: ${again.status} template ${tmpl()} ${again.stdout}${again.stderr}`);
      // A stale autopay with nothing left to add: a run naming the card sets it.
      d.prepare('UPDATE transactions SET amount = ?, transfer_amount = ? WHERE bill_id = ?').run(4000000, 4000000, billA);
      const txS = txCount();
      const stale = cli('--account', `0401=${cardA}`);
      if (stale.status !== 0 || !stale.stdout.includes('沒有要新增的明細') || !stale.stdout.includes('已把 2030-11-02 的自扣') || tmpl() !== 3145600 || txCount() !== txS)
        fail(`CLI re-run with a stale autopay: ${stale.status} template ${tmpl()} rows ${txS} -> ${txCount()} ${stale.stdout}${stale.stderr}`);
      const undo = spawnSync(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'statement', '--undo', String(batch)], { cwd: APP, env, encoding: 'utf8' });
      if (undo.status !== 0 || txCount() !== tx0 || tmpl() !== 3145600) fail(`CLI undo: ${undo.status} rows ${txCount()} template ${tmpl()}`);
      batch = 0;
    } finally {
      if (batch) spawnSync(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'statement', '--undo', String(batch)], { cwd: APP, env, encoding: 'utf8' });
      d.prepare("DELETE FROM import_batches WHERE kind = 'statement' AND file_name = 'cathay-cli.txt'").run();
      d.prepare('DELETE FROM card_statement_accounts').run();
      for (const r of maps0) d.prepare(`INSERT INTO card_statement_accounts (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`).run(...(Object.values(r) as Array<string | number | null>));
      d.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run(demoBill.next_date, billA);
      d.prepare('UPDATE transactions SET amount = ?, transfer_amount = ? WHERE bill_id = ?').run(demoBill.amount, demoBill.transfer_amount, billA);
      d.close();
    }
  }
  // Hua Nan: card accounts must be confirmed. The upload only previews; an account from the upload
  // link or a guess is never confirmed, so 新增勾選的明細 is refused (nothing written, nothing
  // remembered) and 套用對應 with 「未對應」 leaves the autopay. 套用對應 naming every card's
  // account confirms it and sets the autopay; the lines then add without touching the autopay.
  // Every form is posted as the page renders it. A one-card statement and the demo's card
  // schedule, moved into the statement's period.
  {
    const d = open();
    const bill = d
      .prepare("SELECT b.id, b.next_date, t.amount, t.transfer_amount FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE t.type = 'transfer' AND t.to_account_id = ?")
      .get(cardA) as { id: number; next_date: string; amount: number; transfer_amount: number };
    const tmpl = () => (d.prepare('SELECT transfer_amount AS x FROM transactions WHERE bill_id = ?').get(bill.id) as { x: number }).x;
    const setT = (minor: number) => d.prepare('UPDATE transactions SET amount = ?, transfer_amount = ? WHERE bill_id = ?').run(minor, minor, bill.id);
    const txCount = () => (d.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n;
    const remembered = () => JSON.stringify(d.prepare("SELECT card_last4, account_id FROM card_statement_accounts WHERE issuer = 'hncb'").all());
    const oneCard = F.hncbStatement({ ...F.HNCB_MODEL, cards: [F.HNCB_MODEL.cards[0]!], lines: F.HNCB_MODEL.lines.filter((l) => l.card !== '0602') });
    // The fields a browser would send for the page's form posting to `action`; `set` changes a field as a user would.
    const formFields = (html: string, action: string, set: Record<string, string> = {}): Array<[string, string]> => {
      const at = html.indexOf(`action="${action}"`);
      if (at < 0) return [];
      const form = html.slice(at, html.indexOf('</form>', at));
      const attr = (tag: string, a: string) => new RegExp(`\\s${a}="([^"]*)"`).exec(tag)?.[1] ?? null;
      const unesc = (v: string) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      const out: Array<[string, string]> = [];
      for (const [tag] of form.matchAll(/<input\b[^>]*>/g)) {
        const name = attr(tag, 'name');
        if (!name || / disabled/.test(tag) || (attr(tag, 'type') === 'checkbox' && !/ checked/.test(tag))) continue;
        out.push([name, unesc(attr(tag, 'value') ?? '')]);
      }
      for (const [, name, body] of form.matchAll(/<select name="([^"]+)">([\s\S]*?)<\/select>/g)) out.push([name!, unesc(/<option value="([^"]*)" selected>/.exec(body!)?.[1] ?? '')]);
      return out.map(([k, v]) => [k, k in set ? set[k]! : v]);
    };
    d.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run('2031-02-05', bill.id);
    setT(4000000);
    const batches: number[] = [];
    const planted: number[] = [];
    const must = <T extends { ok: boolean; error?: string }>(what: string, r: T): T => {
      if (!r.ok) throw new Error(`${what}: ${r.error}`);
      return r;
    };
    try {
      const up = async (text: string, account?: number) => {
        const f = new FormData();
        f.append('file', new Blob([text]), 'hncb.txt');
        if (account) f.append('account', String(account));
        const u = await fetch(`${base}/import/statement/upload`, { method: 'POST', body: f, redirect: 'manual' });
        return /s=([0-9a-f]{16})/.exec(u.headers.get('location') ?? '')?.[1] ?? '';
      };
      const pageOf = async (path: string) => (await fetch(base + path)).text();
      const tx0 = txCount();
      const mem0 = remembered();

      // From the card's own page: previewed, the account preselected but not confirmed.
      const s1 = await up(oneCard, cardA);
      const p1 = await pageOf(`/import/statement?s=${s1}`);
      if (!s1 || tmpl() !== 4000000 || txCount() !== tx0) fail(`HNCB upload from the card page changed the autopay or the ledger: template ${tmpl()}`);
      if (p1.includes('已把 2031-02-05 的自扣') || !p1.includes('預覽：末四碼 0601 的帳戶還沒確認') || !/<button type="submit" class="primary" disabled>/.test(p1)) fail('HNCB upload page does not hold the lines as a preview');
      // Its commit form, sent anyway: refused, nothing written or remembered.
      const c1 = await post('/import/statement/commit', formFields(p1, '/import/statement/commit'));
      if (/done=/.test(c1.headers.get('location') ?? '') || txCount() !== tx0 || remembered() !== mem0 || tmpl() !== 4000000) fail(`HNCB commit with the upload link's account was accepted: ${c1.headers.get('location')}`);
      // 套用對應 with the select turned to 「未對應」: the autopay stays.
      const m0 = await post('/import/statement/map', formFields(p1, '/import/statement/map', { acct_0601: '' }));
      if (m0.status !== 303 || tmpl() !== 4000000) fail(`HNCB 套用對應 with 未對應 changed the autopay: ${tmpl()}`);

      // A guess from 2 of the card's 4 lines already in the ledger: previewed only, never added or remembered.
      for (const [date, amount] of [['2030-12-24', '180'], ['2030-12-30', '1280']] as const) planted.push(must(`plant ${amount}`, addEntry(d, { date, type: 'expense', accountId: cardA, amount })).id!);
      const s2 = await up(oneCard);
      const p2 = await pageOf(`/import/statement?s=${s2}`);
      if (!p2.includes('推測') || !p2.includes('預覽：末四碼 0601 的帳戶還沒確認')) fail('HNCB: the guessed account is not shown as an unconfirmed guess');
      const tx1 = txCount();
      const c2 = await post('/import/statement/commit', formFields(p2, '/import/statement/commit'));
      if (/done=/.test(c2.headers.get('location') ?? '') || txCount() !== tx1 || remembered() !== mem0) fail(`HNCB commit with a guessed account was accepted or remembered: ${c2.headers.get('location')}, ${remembered()}`);
      // The balance assertion is a preview too until the account is confirmed: no form to save it.
      const assertForm = 'action="/assertion/save"';
      if (p1.includes(assertForm) || p2.includes(assertForm) || !p2.includes('這裡只是試算')) fail('HNCB: the statement page offers to save a balance assertion for an unconfirmed account');

      // The CLI shares the rule (commitStatement): the same guess without --account is previewed and
      // refused, nothing written or remembered; --dry-run writes nothing; --account naming an account
      // that is not a card account confirms nothing. --account 0601=<card> adds, a re-run adds 0, undo restores.
      const oneFile = join(home, 'hncb-one.txt');
      writeFileSync(oneFile, oneCard);
      const batchCount = () => (d.prepare('SELECT COUNT(*) AS n FROM import_batches').get() as { n: number }).n;
      let nb = batchCount();
      const cli = (...args: string[]) => spawnSync(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'statement', ...args], { cwd: APP, env, encoding: 'utf8' });
      const unchanged = () => txCount() === tx1 && remembered() === mem0 && batchCount() === nb && tmpl() === 4000000;
      const g1 = cli(oneFile);
      if (g1.status === 0 || !g1.stdout.includes('推測') || !g1.stderr.includes('末四碼 0601 的帳戶還沒確認') || !unchanged()) fail(`HNCB CLI with a guessed account: ${g1.status} ${g1.stderr}, remembered ${remembered()}`);
      const g2 = cli(oneFile, '--dry-run');
      if (g2.status !== 0 || !unchanged()) fail(`HNCB CLI --dry-run: ${g2.status} ${g2.stderr}`);
      const bank = (d.prepare("SELECT id FROM accounts WHERE asset_class <> 'credit' ORDER BY id LIMIT 1").get() as { id: number }).id;
      const g3 = cli(oneFile, '--account', `0601=${bank}`);
      if (g3.status === 0 || g3.stdout.includes('已新增') || !unchanged()) fail(`HNCB CLI with a non-card account: ${g3.status} ${g3.stdout}${g3.stderr}`);
      const g4 = cli(oneFile, '--account', `0601=${cardA}`);
      const gb = Number(/第 (\d+) 批/.exec(g4.stdout)?.[1]);
      if (g4.status !== 0 || !g4.stdout.includes('已新增 2 筆') || !gb || txCount() !== tx1 + 2 || remembered() !== JSON.stringify([{ card_last4: '0601', account_id: cardA }]) || tmpl() !== 4000000)
        fail(`HNCB CLI with --account 0601: ${g4.status} ${g4.stdout}${g4.stderr}, remembered ${remembered()}`);
      const g5 = cli(oneFile, '--account', `0601=${cardA}`);
      if (g5.status !== 0 || !g5.stdout.includes('沒有要新增的明細') || txCount() !== tx1 + 2) fail(`HNCB CLI re-run: ${g5.status} ${g5.stdout}${g5.stderr}`);
      const g6 = cli('--undo', String(gb));
      if (g6.status !== 0 || txCount() !== tx1 || remembered() !== mem0) fail(`HNCB CLI undo: ${g6.status} ${g6.stdout}${g6.stderr}, remembered ${remembered()}`);
      nb = batchCount(); // the undone batch row stays, stamped undone_at
      // The whole statement or nothing: a card that is neither named, remembered nor guessable, or one
      // of two cards left unnamed, refuses the run (exit 1, the card named) with nothing written;
      // --dry-run still previews and says which card is missing.
      const only0602 = F.hncbStatement({ ...F.HNCB_MODEL, cards: [F.HNCB_MODEL.cards[1]!], lines: F.HNCB_MODEL.lines.filter((l) => l.card !== '0601') });
      const file0602 = join(home, 'hncb-0602.txt');
      writeFileSync(file0602, only0602);
      const g7 = cli(file0602);
      if (g7.status === 0 || g7.stdout.includes('沒有要新增的明細') || !g7.stderr.includes('末四碼 0602 的帳戶還沒確認') || !unchanged()) fail(`HNCB CLI with an unmapped card: ${g7.status} ${g7.stdout}${g7.stderr}`);
      const twoFile = join(home, 'hncb-two.txt');
      writeFileSync(twoFile, F.hncbFixture());
      const g8 = cli(twoFile, '--account', `0601=${cardA}`);
      if (g8.status === 0 || g8.stdout.includes('已新增') || !g8.stderr.includes('末四碼 0602 的帳戶還沒確認') || !unchanged()) fail(`HNCB CLI with one of two cards named: ${g8.status} ${g8.stdout}${g8.stderr}`);
      const g9 = cli(twoFile, '--account', `0601=${cardA}`, '--dry-run');
      if (g9.status !== 0 || !g9.stdout.includes('末四碼 0602 的帳戶還沒確認') || !unchanged()) fail(`HNCB CLI --dry-run with one of two cards named: ${g9.status} ${g9.stdout}${g9.stderr}`);
      // The guess confirmed on 套用對應 (the page's own form): the autopay follows, the lines then add.
      const m1 = await post('/import/statement/map', formFields(p2, '/import/statement/map'));
      const p3 = await pageOf(m1.headers.get('location') ?? '');
      if (tmpl() !== 163000 || !p3.includes('已把 2031-02-05 的自扣') || p3.includes('預覽：末四碼')) fail(`HNCB 套用對應 confirming the account: template ${tmpl()}`);
      // Confirmed: the page's balance-assertion form saves it (removed again right away).
      const fa = formFields(p3, '/assertion/save');
      const ra = fa.length ? await post('/assertion/save', fa) : null;
      const saved = d.prepare('SELECT id FROM balance_assertions WHERE account_id = ? AND date = ?').get(cardA, F.HNCB_MODEL.closing) as { id: number } | undefined;
      if (saved) d.prepare('DELETE FROM balance_assertions WHERE id = ?').run(saved.id);
      if (!ra || ra.status !== 303 || !saved || p3.includes('這裡只是試算')) fail(`HNCB: the balance assertion of a confirmed account was not saved: ${ra?.status} ${JSON.stringify(fa)}`);
      setT(4000000);
      const c3 = await post('/import/statement/commit', formFields(p3, '/import/statement/commit'));
      const b3 = Number(/done=(\d+)/.exec(c3.headers.get('location') ?? '')?.[1]);
      if (b3) batches.push(b3);
      if (!b3 || txCount() !== tx1 + 2 || tmpl() !== 4000000 || remembered() !== JSON.stringify([{ card_last4: '0601', account_id: cardA }])) fail(`HNCB commit after 套用對應: batch ${b3}, rows ${tx1} -> ${txCount()}, template ${tmpl()}, remembered ${remembered()}`);

      // Remembered from that confirmed import: the next upload's commit form carries it and adds the
      // lines, still without touching the autopay; two cards with one named on 套用對應 change nothing.
      deleteEntry(d, planted.shift()!);
      const s4 = await up(oneCard);
      const p4 = await pageOf(`/import/statement?s=${s4}`);
      const f4 = formFields(p4, '/import/statement/commit');
      if (p4.includes('預覽：末四碼') || !f4.some(([k, v]) => k === 'acct_0601' && v === String(cardA))) fail(`HNCB: a remembered account is not treated as confirmed: ${JSON.stringify(f4)}`);
      const tx4 = txCount();
      const c4 = await post('/import/statement/commit', f4);
      const b4 = Number(/done=(\d+)/.exec(c4.headers.get('location') ?? '')?.[1]);
      if (b4) batches.push(b4);
      if (!b4 || txCount() !== tx4 + 1 || tmpl() !== 4000000) fail(`HNCB commit with a remembered account: batch ${b4}, rows ${tx4} -> ${txCount()}, template ${tmpl()}`);
      const s5 = await up(F.hncbFixture(), cardA);
      const half = await post('/import/statement/map', [['s', s5], ['acct_0601', String(cardA)]]);
      if (half.status !== 303 || tmpl() !== 4000000) fail(`HNCB 套用對應 with one card not named changed the autopay: ${tmpl()}`);
      // One of two cards confirmed: the whole statement's balance is no balance of that card's account.
      const ph = await pageOf(half.headers.get('location') ?? '');
      if (ph.includes(assertForm) || !ph.includes('這裡只是試算')) fail('HNCB: with one of two cards confirmed, the whole balance can be saved to its account');
      // Both cards confirmed to the same account: it can (the autopay this 套用對應 sets is put back).
      const full = await post('/import/statement/map', [['s', s5], ['acct_0601', String(cardA)], ['acct_0602', String(cardA)]]);
      const pf = await pageOf(full.headers.get('location') ?? '');
      setT(4000000);
      if (!pf.includes(assertForm) || pf.includes('這裡只是試算')) fail('HNCB: both cards confirmed to one account, but no balance assertion form');
    } finally {
      for (const b of batches.reverse()) await post('/import/statement/undo', [['batch', String(b)], ['back', '/import/statement']]);
      for (const id of [...batches]) d.prepare('DELETE FROM import_batches WHERE id = ?').run(id);
      for (const id of planted) deleteEntry(d, id);
      d.prepare("DELETE FROM card_statement_accounts WHERE issuer = 'hncb'").run();
      d.prepare('UPDATE bills SET next_date = ? WHERE id = ?').run(bill.next_date, bill.id);
      d.prepare('UPDATE transactions SET amount = ?, transfer_amount = ? WHERE bill_id = ?').run(bill.amount, bill.transfer_amount, bill.id);
      d.close();
    }
  }
  const junk = new FormData();
  junk.append('file', new Blob([Buffer.from('hello')]), 'x.txt');
  const r2 = await fetch(`${base}/import/statement/upload`, { method: 'POST', body: junk, redirect: 'manual' });
  if (!/error=/.test(r2.headers.get('location') ?? '')) fail('an unreadable statement upload was staged');
  const misplaced = new FormData();
  misplaced.append('file', new Blob([Buffer.from('%PDF-1.4\n')]), '永豐金證券2026年11月17日當日成交回報.pdf');
  const r3 = await fetch(`${base}/import/statement/upload`, { method: 'POST', body: misplaced, redirect: 'manual' });
  if (!decodeURIComponent(r3.headers.get('location') ?? '').includes('成交回報')) fail('a trade report dropped on the statement upload was not pointed to /import');

  // Trade-report upload on /import: only a readable report is kept in export/.
  const exportFolder = join(home, 'export');
  const listed = () => (existsSync(exportFolder) ? readdirSync(exportFolder).sort().join(',') : '');
  const kept = listed();
  for (const [label, bytes] of [['not a PDF', Buffer.from('hello')], ['an unreadable PDF', Buffer.from('%PDF-1.4\n')]] as const) {
    const u = new FormData();
    u.append('file', new Blob([bytes]), '永豐金證券2026年11月17日當日成交回報.pdf');
    const r = await fetch(`${base}/import/sinopac/upload`, { method: 'POST', body: u, redirect: 'manual' });
    if (r.status !== 303 || !/^\/import\?error=/.test(r.headers.get('location') ?? '')) fail(`/import/sinopac/upload accepted ${label}: ${r.headers.get('location')}`);
    if (listed() !== kept) fail(`/import/sinopac/upload left a file behind for ${label}: ${listed()}`);
  }
  if (!(await (await fetch(`${base}/import`)).text()).includes('action="/import/sinopac/upload"')) fail('/import has no trade-report upload form');

  // CLI dry run.
  const cli = spawnSync(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'statement', join(F.STATEMENT_FIXTURES, 'dbs.txt'), '--dry-run'], { cwd: APP, env, encoding: 'utf8' });
  if (cli.status !== 0 || !cli.stdout.includes('星展銀行') || !cli.stdout.includes('✓ 明細合計') || !cli.stdout.includes('卡片 → 帳戶') || cli.stdout.includes('還沒用真實帳單驗證過')) fail(`npm run statement --dry-run: ${cli.status} ${cli.stdout}${cli.stderr}`);

  if (failures === f0)
    ok('statements: every issuer parses to its own totals; matching (tolerance, 1:1, refunds, groups, near amounts, split payments, 轉分期, instalments by amount and by plan, offsets, wrong-date guard), commit, re-plan, undo byte for byte, assertion offer; password never in errors or staging; web flow and CLI; the autopay follows the amount due (one card, per card by its own lines, nothing owed skipped once however often read; posted/overdue/unverified/unmapped/several/weekly/unread rows/uncovered card left alone, what was paid in the period netted first, read from the postings by where each went, for one card or several, a card credited more than its share refused; on upload, on the commit or on 套用對應 alone, another card chosen later puts back what the schedule still shows, kept on undo; imported schedules it changed survive a re-import); payments by hand count as paid too; a card with no autopay is offered one (monthly automatic from its last payer at 本期應繳 less what was paid by hand, kept when the statement is read again, from the due date; only for a card named on the page or remembered and still a card, never a guess or the upload link; card accounts never pay; not when another-currency schedule pays the card; not twice; web form and route); a trade report dropped there is pointed to /import, whose upload keeps nothing it cannot read');
}

/**
 * Schema migrations (migrations.ts): a pre-versioning database at the current
 * shape is stamped with no change and no backup; an older one is backed up and
 * brought up to date; a failed backup refuses to migrate; a newer database is
 * refused; a later migration runs in its own transaction after a backup, and a
 * failing one rolls back; import-json takes an older dump through the same
 * migrations and refuses a newer one.
 */
/**
 * QIF and GnuCash import (book-import.ts, qif.ts, gnucash.ts): the parsers'
 * dates, amounts and encodings; then each synthetic fixture (QIF, GnuCash XML,
 * GnuCash SQLite) into a fresh ledger -- every account and every holding must
 * reconcile with the file (file balance = ledger change + listed skips),
 * transfers written once, a re-import all duplicates, undo restoring every
 * table byte for byte -- the XML and SQLite books giving the same plan, and
 * the web flow (upload, preview, mapping, commit, reconciliation, undo) on the
 * demo ledger.
 */
async function bookImport(home: string, base: string): Promise<void> {
  console.log('\n▸ QIF and GnuCash import');
  const { mkdirSync, readFileSync } = await import('node:fs');
  const { open } = await import('../src/db.js');
  const { initDatabase } = await import('../src/init.js');
  const D = await import('../src/decimal.js');
  const B = await import('../src/book-import.js');
  const Q = await import('../src/qif.js');
  const { readBook } = await import('../src/book-file.js');
  const { cashBalances } = await import('../src/networth.js');
  const F = await import('./book-fixtures.js');
  const f0 = failures;
  const eq = (label: string, got: unknown, want: unknown) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  };
  const dumpOf = (db: import('../src/db.js').DB) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('import_batches') ORDER BY name").all() as Array<{ name: string }>)
      .map(({ name }) => `${name}\n${JSON.stringify(db.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`).all())}`)
      .join('\n');

  // Dates, amounts, encodings.
  eq("QIF date M/D'YY", Q.qifDate("1/5'26", 'mdy'), '2026-01-05');
  eq('QIF date M/D/YYYY', Q.qifDate('01/05/2026', 'mdy'), '2026-01-05');
  eq('QIF date D/M/YYYY', Q.qifDate('5/1/2026', 'dmy'), '2026-01-05');
  eq('QIF date with spaces', Q.qifDate(" 1/ 5'26", 'mdy'), '2026-01-05');
  eq('QIF date Y-M-D', Q.qifDate('2026-01-05', 'mdy'), '2026-01-05');
  eq('QIF two-digit 19xx', Q.qifDate('12/31/98', 'mdy'), '1998-12-31');
  eq('QIF impossible date', Q.qifDate('2/30/2026', 'mdy'), null);
  eq('detect D/M/Y', Q.detectDateFormat(['1/2/2026', '13/1/2026']), { format: 'dmy', ambiguous: false });
  eq('detect M/D/Y', Q.detectDateFormat(['1/13/2026']), { format: 'mdy', ambiguous: false });
  eq('ambiguous dates', Q.detectDateFormat(['1/2/2026', '3/4/2026']), { format: 'mdy', ambiguous: true });
  const amt = (s: string, d: '.' | ',' = '.') => D.toString(Q.qifAmount(s, d)!, 2);
  eq('QIF thousands', amt('-1,234.56'), '-1234.56');
  eq('QIF comma decimal', amt('1.234,56', ','), '1234.56');
  eq('QIF fraction price', amt('101 1/2'), '101.50');
  // 超商 / 飲食:早餐 in Big5; 「Café」 in Windows-1252.
  const big5 = Buffer.concat([
    Buffer.from("!Type:Bank\nD1/5'26\nT-120\nP"),
    Buffer.from('b657b0d3', 'hex'),
    Buffer.from('\nL'),
    Buffer.from('b6bcadb93aa6adc05c', 'hex'),
    Buffer.from('\n^\n'),
  ]);
  const b5 = readBook(big5, { accountName: 'Cash' });
  eq('QIF Big5 detected', b5.detected.encoding, 'big5');
  eq('QIF Big5 payee and category', [b5.entries[0]?.payee, b5.categories[0]?.path], ['超商', '飲食:早餐']);
  const w1252 = readBook(Buffer.from("!Type:Cash\nD1/5'26\nT-4.50\nPCaf\xe9\n^\n", 'latin1'));
  eq('QIF Windows-1252', [w1252.detected.encoding, w1252.entries[0]?.payee, w1252.accounts[0]?.name], ['windows-1252', 'Café', 'QIF 匯入']);
  for (const bad of [Buffer.from('date,amount\n1,2\n'), Buffer.from('<gnc-v2><gnc:book>')])
    try {
      readBook(bad);
      fail(`a broken file was read: ${bad.toString().slice(0, 20)}`);
    } catch {
      // refused, as it should be
    }

  // Compare source content: gzip headers encode the host OS, and compression
  // output can differ across zlib versions without changing the XML fixture.
  const { gunzipSync, gzipSync } = await import('node:zlib');
  const fixtureMatches = (name: string, stored: Buffer, generated: Buffer): boolean =>
    name.endsWith('.gnucash')
      ? gunzipSync(stored).equals(gunzipSync(generated))
      : stored.equals(generated);
  const generated = F.fixtureFiles();
  const compressed = generated['household.gnucash']!;
  const otherOS = Buffer.from(compressed);
  otherOS[9] = compressed[9] === 3 ? 19 : 3; // Unix / macOS gzip OS header.
  eq('GnuCash fixture tolerates a different gzip OS header', fixtureMatches('household.gnucash', otherOS, compressed), true);
  const changedXml = gzipSync(Buffer.from(F.gnucashXml().replace('Example Tech Co', 'Changed Fixture Co')));
  eq('GnuCash fixture still detects changed XML', fixtureMatches('household.gnucash', changedXml, compressed), false);
  for (const [name, bytes] of Object.entries(generated))
    if (!fixtureMatches(name, readFileSync(join(F.FIXTURES, name)), bytes)) fail(`scripts/fixtures/${name} differs from what scripts/book-fixtures.ts writes (run it)`);

  // Each fixture into a fresh ledger.
  const dir = join(home, 'book-import');
  mkdirSync(dir, { recursive: true });
  F.writeGnucashSqlite(join(dir, 'household.sqlite.gnucash'));
  const files: Array<[string, Buffer]> = [
    ['QIF', readFileSync(join(F.FIXTURES, 'household.qif'))],
    ['GnuCash XML', readFileSync(join(F.FIXTURES, 'household.gnucash'))],
    ['GnuCash SQLite', readFileSync(join(dir, 'household.sqlite.gnucash'))],
  ];
  const plans: string[] = [];
  for (const [label, bytes] of files) {
    const path = join(dir, `${label.replace(/\s/g, '-')}.sqlite`);
    const db = open(path);
    try {
      initDatabase(db);
      const empty = dumpOf(db);
      const book = readBook(bytes);
      const plan = B.planBook(db, book, B.defaultMapping(db, book));
      if (plan.errors.length) fail(`${label}: plan refused: ${plan.errors.join('; ')}`);
      if (!book.skipped.length || book.skipped.some((s) => !s.reason)) fail(`${label}: the unsupported record is not listed with a reason`);
      if (label !== 'QIF') plans.push(JSON.stringify({ e: book.entries, s: book.skipped, a: book.accounts, c: book.categories }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
      const r = B.commitBook(db, plan, { fileName: label });
      if (!r.ok) {
        fail(`${label}: commit: ${r.error}`);
        continue;
      }
      const recon = r.reconciliation ?? [];
      const bad = recon.filter((l) => !l.ok);
      if (recon.length < 5 || bad.length) fail(`${label}: reconciliation ${bad.map((l) => `${l.account}/${l.security}: file ${l.file} ledger ${l.ledger} skipped ${l.skipped}`).join('; ') || 'too few lines'}`);
      if (recon.some((l) => l.stated !== null && l.stated !== l.file)) fail(`${label}: a QIF stated balance differs from its register`);
      const bal = (name: string) => {
        const id = (db.prepare('SELECT id FROM accounts WHERE name = ?').get(name) as { id: number } | undefined)?.id;
        return id === undefined ? null : D.toString(cashBalances(db).get(id)!, 2);
      };
      if (label === 'QIF') {
        eq('QIF balances', [bal('Checking'), bal('Savings'), bal('Visa Card'), bal('Brokerage')], ['4662.61', '1709.20', '154.90', '1163.70']);
        const transfers = (db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type = 'transfer' AND import_batch = ?").get(r.batchId) as { n: number }).n;
        eq('QIF transfers written once', transfers, 8);
        eq('QIF opening balances as initial balances', (db.prepare("SELECT SUM(initial_balance) AS s FROM accounts WHERE name IN ('Checking', 'Savings')").get() as { s: number }).s, 600000);
        eq('QIF split paycheck', (db.prepare("SELECT COUNT(*) AS n FROM transaction_splits s JOIN transactions t ON t.id = s.transaction_id WHERE t.import_batch = ? AND t.comment IS NULL AND t.amount = 340000").get(r.batchId) as { n: number }).n, 2);
      } else {
        eq(`${label} balances`, [bal('Checking Account'), bal('Euro Account'), bal('Credit Card'), bal('Investments')], ['6472.60', '60.00', '154.90', '112.50']);
        eq(`${label} USD -> EUR transfer`, db.prepare("SELECT amount, transfer_amount FROM transactions WHERE type = 'transfer' AND import_batch = ? AND transfer_amount != amount").get(r.batchId), { amount: 11000, transfer_amount: 10000 });
        eq(`${label} 3-level category`, !!db.prepare("SELECT 1 FROM categories WHERE full_name = 'Auto:Fuel / Premium'").get(), true);
        eq(`${label} prices and FX`, [(db.prepare("SELECT COUNT(*) AS n FROM security_prices WHERE source = 'gnucash'").get() as { n: number }).n, (db.prepare("SELECT rate FROM fx_rates WHERE base = 'EUR' AND quote = 'USD'").get() as { rate: string } | undefined)?.rate], [2, '1.1']);
      }
      const trades = db.prepare('SELECT tr.type, COUNT(*) AS n FROM trades tr JOIN transactions t ON t.id = tr.transaction_id WHERE t.import_batch = ? GROUP BY 1 ORDER BY 1').all(r.batchId);
      if (!(trades as unknown[]).length) fail(`${label}: no trades`);
      const again = B.planBook(db, readBook(bytes), B.defaultMapping(db, readBook(bytes)));
      if (again.counts.write !== 0 || again.counts.duplicates !== again.counts.entries || again.errors.length) fail(`${label}: re-import not flagged as duplicates: ${JSON.stringify(again.counts)} ${again.errors.join('; ')}`);
      if (B.commitBook(db, again).ok) fail(`${label}: a re-import of nothing but duplicates was written`);
      const u = B.undoBookBatch(db, r.batchId!);
      if (!u.ok || u.kept?.length) fail(`${label}: undo ${u.error ?? ''} kept ${u.kept?.join(', ')}`);
      if (dumpOf(db) !== empty) fail(`${label}: undo did not restore every table byte for byte`);
      if (B.undoBookBatch(db, r.batchId!).ok) fail(`${label}: undone twice`);
    } finally {
      db.close();
    }
  }
  if (plans.length === 2 && plans[0] !== plans[1]) fail('GnuCash XML and SQLite give different books');

  // The web flow, on the demo ledger: upload, preview, mapping, commit, reconciliation, undo.
  const demo = () => {
    const db = open();
    try {
      return dumpOf(db);
    } finally {
      db.close();
    }
  };
  const before = demo();
  const fd = new FormData();
  fd.append('file', new Blob([readFileSync(join(F.FIXTURES, 'household.qif'))]), 'household.qif');
  const up = await fetch(`${base}/import/book/upload`, { method: 'POST', body: fd, redirect: 'manual' });
  const id = /f=([0-9a-f]{16})/.exec(up.headers.get('location') ?? '')?.[1];
  if (up.status !== 303 || !id) return fail(`/import/book/upload: ${up.status} ${up.headers.get('location')}`);
  const page = await (await fetch(`${base}/import/book?f=${id}`)).text();
  if (!page.includes('會寫入') || !page.includes('Checking') || !page.includes('StkSplit') || INLINE_CODE.test(page)) fail('/import/book preview');
  const post = (path: string, fields: Record<string, string>) => fetch(base + path, { method: 'POST', redirect: 'manual', body: new URLSearchParams(fields) });
  // Map the file's Groceries onto the demo's own category; rename an account.
  const opt = await post('/import/book/options', { f: id, m: '1', format: 'qif', dateFormat: 'auto', a0_target: 'new', a0_name: 'Imported checking', a0_class: 'cash', a0_currency: 'USD', c0: '飲食:食材' });
  if (opt.status !== 303) fail(`/import/book/options: ${opt.status}`);
  const page2 = await (await fetch(`${base}/import/book?f=${id}`)).text();
  if (!page2.includes('value="Imported checking"') || !page2.includes('value="飲食:食材"')) fail('/import/book mapping not kept');
  const done = await post('/import/book/commit', { f: id });
  const batch = Number(/done=(\d+)/.exec(done.headers.get('location') ?? '')?.[1]);
  if (done.status !== 303 || !batch) return fail(`/import/book/commit: ${done.status} ${done.headers.get('location')}`);
  const report = await (await fetch(`${base}/import/book?done=${batch}`)).text();
  if (!report.includes('全部相符') || !report.includes('Imported checking')) fail('/import/book does not show the reconciliation');
  const mapped = (() => {
    const db = open();
    try {
      return db.prepare("SELECT c.full_name, a.currency FROM transactions t JOIN transaction_splits s ON s.transaction_id = t.id JOIN categories c ON c.id = s.category_id JOIN accounts a ON a.id = t.account_id WHERE t.import_batch = ? AND t.date = '2026-01-05'").get(batch);
    } finally {
      db.close();
    }
  })();
  eq('mapped category and currency', mapped, { full_name: '飲食:食材', currency: 'USD' });
  const un = await post('/import/book/undo', { batch: String(batch) });
  if (un.status !== 303 || !/undone=/.test(un.headers.get('location') ?? '')) fail(`/import/book/undo: ${un.headers.get('location')}`);
  if (demo() !== before) fail('undoing the web import did not restore the demo ledger byte for byte');
  const junk = new FormData();
  junk.append('file', new Blob([Buffer.from('hello')]), 'x.txt');
  const r2 = await fetch(`${base}/import/book/upload`, { method: 'POST', body: junk, redirect: 'manual' });
  if (!/error=/.test(r2.headers.get('location') ?? '')) fail('an unreadable book upload was staged');
  if (failures === f0)
    ok('QIF (dates, amounts, Big5/1252) and GnuCash XML + SQLite: every account and holding reconciles with the file, transfers once, re-import = duplicates, undo byte for byte; web upload, mapping, commit and undo');
}

async function migrations(home: string): Promise<void> {
  console.log('\n▸ schema migrations');
  const { open } = await import('../src/db.js');
  const M = await import('../src/migrations.js');
  const { exportJson, importJson } = await import('../src/export.js');
  const { existsSync, mkdirSync, readdirSync, writeFileSync } = await import('node:fs');
  const Database = (await import('better-sqlite3')).default;
  const dir = join(home, 'migrations');
  const bk = join(dir, 'backups');
  const savedBackupDir = process.env.BACKUP_DIR;
  process.env.BACKUP_DIR = bk;
  const backups = () => (existsSync(bk) ? readdirSync(bk).sort() : []);
  const master = (p: string) => {
    const d = new Database(p, { readonly: true });
    try {
      return JSON.stringify(d.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all());
    } finally {
      d.close();
    }
  };
  const raw = (p: string, sql: string) => {
    const d = new Database(p);
    try {
      d.exec(sql);
    } finally {
      d.close();
    }
  };
  const uv = (p: string) => {
    const d = new Database(p, { readonly: true });
    try {
      return M.userVersion(d);
    } finally {
      d.close();
    }
  };
  try {
    if (M.SCHEMA_VERSION !== M.MIGRATIONS[M.MIGRATIONS.length - 1]!.version) fail('SCHEMA_VERSION is not the last migration');
    const { SCHEMA_VERSION: fromDb } = await import('../src/db.js');
    if (fromDb !== M.SCHEMA_VERSION) fail('db.ts and migrations.ts disagree on SCHEMA_VERSION');

    // A fresh file: migrated from 0, no backup (there is nothing to lose).
    const fresh = join(dir, 'fresh.sqlite');
    open(fresh).close();
    if (uv(fresh) !== M.SCHEMA_VERSION) fail(`fresh database at user_version ${uv(fresh)}`);
    if (backups().length) fail('a fresh database was backed up');
    const want = master(fresh);

    // Pre-versioning databases can only ever have migration 1's shape.
    const v1 = M.MIGRATIONS.slice(0, 1);
    const want1 = (() => {
      const p = join(dir, 'fresh-v1.sqlite');
      open(p, { migrations: v1 }).close();
      return master(p);
    })();

    // Pre-versioning, baseline shape: stamped, unchanged, no backup.
    const stamped = join(dir, 'stamped.sqlite');
    open(stamped, { migrations: v1 }).close();
    raw(stamped, 'PRAGMA user_version = 0');
    open(stamped, { migrations: v1 }).close();
    if (uv(stamped) !== 1 || master(stamped) !== want1) fail('a pre-versioning database at the baseline shape was not just stamped');
    if (backups().length) fail('stamping took a backup');
    // ...and the later migrations then run on it like on any other ledger (backup first).
    open(stamped).close();
    if (uv(stamped) !== M.SCHEMA_VERSION || master(stamped) !== want) fail('a stamped database did not reach the current shape');
    const bStamped = backups();
    if (bStamped.length !== 1 || !bStamped[0]!.startsWith(`pre-migration-${M.SCHEMA_VERSION}-`)) fail(`expected one pre-migration-${M.SCHEMA_VERSION} backup, got ${bStamped}`);
    for (const f of bStamped) rmSync(join(bk, f));

    // Migration 2 imports pension statements from the seed file once, by account name.
    {
      const p = join(dir, 'pension-v1.sqlite');
      const d1 = open(p, { migrations: v1 });
      d1.pragma('foreign_keys = OFF');
      d1.exec("INSERT INTO accounts (id, name, currency, asset_class) VALUES (1, 'Pension_Check', 'TWD', 'pension')");
      d1.close();
      const seedDir = join(home, 'seed');
      mkdirSync(seedDir, { recursive: true });
      const file = join(seedDir, 'pension.json');
      const had = existsSync(file);
      if (had) fail('demo ledger unexpectedly has a pension seed file');
      writeFileSync(file, JSON.stringify([{ account: 'Pension_Check', asOf: '2025-12-31', contributions: '120000', earnings: '8000.5', seniorityMonths: 24, source: 'check' }, { account: 'Not_There', asOf: '2025-12-31', contributions: '1', earnings: '0', seniorityMonths: 1, source: 'check' }]));
      try {
        open(p).close();
      } finally {
        rmSync(file);
      }
      const d2 = new Database(p, { readonly: true });
      const rows = d2.prepare('SELECT account_id, as_of, contributions, earnings, seniority_months, source FROM pension_statements').all();
      d2.close();
      if (JSON.stringify(rows) !== JSON.stringify([{ account_id: 1, as_of: '2025-12-31', contributions: '120000', earnings: '8000.5', seniority_months: 24, source: 'check' }]))
        fail(`migration 2 pension import: ${JSON.stringify(rows)}`);
      for (const f of backups()) rmSync(join(bk, f));
    }

    // Pre-versioning, older shape: backed up, then brought to the baseline.
    const older = join(dir, 'older.sqlite');
    open(older, { migrations: v1 }).close();
    raw(older, "PRAGMA user_version = 0; DROP TABLE csv_profiles; ALTER TABLE structured_products DROP COLUMN observation_start; INSERT INTO meta VALUES ('k', 'v')");
    const olderShape = master(older);
    const missing = (p: string) => {
      const d = new Database(p, { readonly: true });
      try {
        return M.missingFromBaseline(d);
      } finally {
        d.close();
      }
    };
    if (missing(older).length !== 2) fail(`missingFromBaseline: ${missing(older)}`);
    // ...but not when the backup cannot be written: refused, file untouched.
    const blocker = join(dir, 'not-a-dir');
    writeFileSync(blocker, '');
    let refused: unknown = null;
    process.env.BACKUP_DIR = blocker;
    try {
      open(older, { migrations: v1 }).close();
    } catch (e) {
      refused = e;
    }
    process.env.BACKUP_DIR = bk;
    if (!(refused instanceof M.MigrationError) || !/備份/.test(refused.message)) fail(`a failed backup did not refuse the migration: ${String(refused)}`);
    if (uv(older) !== 0 || master(older) !== olderShape) fail('a refused migration changed the database');
    open(older, { migrations: v1 }).close();
    const b1 = backups();
    if (b1.length !== 1 || !/^pre-migration-1-\d{4}-\d\d-\d\dT[\d-]+\.sqlite$/.test(b1[0]!)) fail(`expected one pre-migration-1 backup, got ${b1}`);
    else if (uv(join(bk, b1[0]!)) !== 0 || master(join(bk, b1[0]!)) !== olderShape) fail('the pre-migration backup is not the database as it was');
    if (uv(older) !== 1 || missing(older).length) fail('the older database was not brought to the baseline');

    // Written by a newer version: refused.
    const newer = join(dir, 'newer.sqlite');
    open(newer).close();
    raw(newer, `PRAGMA user_version = ${M.SCHEMA_VERSION + 1}`);
    let newerErr: unknown = null;
    try {
      open(newer).close();
    } catch (e) {
      newerErr = e;
    }
    if (!(newerErr instanceof M.MigrationError)) fail('a database from a newer version was opened');

    // A later migration on a copy of the demo ledger: backup, own transaction, data converted.
    const next = M.SCHEMA_VERSION + 1;
    const plus: import('../src/migrations.js').Migration[] = [
      ...M.MIGRATIONS,
      {
        version: next,
        name: 'check: accounts.check_label',
        up: (d) => d.exec("ALTER TABLE accounts ADD COLUMN check_label TEXT; UPDATE accounts SET check_label = name || '!'"),
      },
    ];
    const demo = open();
    const copy = join(dir, 'demo-copy.sqlite');
    demo.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
    const dump = exportJson(demo);
    demo.close();
    const before = backups().length;
    const m2 = open(copy, { migrations: plus });
    const labels = m2.prepare("SELECT COUNT(*) AS n FROM accounts WHERE check_label = name || '!'").get() as { n: number };
    const accounts = m2.prepare('SELECT COUNT(*) AS n FROM accounts').get() as { n: number };
    m2.close();
    if (!accounts.n || labels.n !== accounts.n) fail(`migration ${next} did not convert every account (${labels.n}/${accounts.n})`);
    const b2 = backups().slice(before);
    if (b2.length !== 1 || !b2[0]!.startsWith(`pre-migration-${next}-`)) fail(`expected a pre-migration-${next} backup, got ${b2}`);
    if (uv(copy) !== next) fail(`demo copy at user_version ${uv(copy)}`);
    // A failing migration rolls back whole and names the backup.
    const broken = [...plus, { version: next + 1, name: 'check: fails halfway', up: (d: import('../src/db.js').DB) => d.exec("UPDATE accounts SET check_label = 'x'; SELECT * FROM no_such_table") }];
    let failed: unknown = null;
    try {
      open(copy, { migrations: broken }).close();
    } catch (e) {
      failed = e;
    }
    if (!(failed instanceof M.MigrationError) || !/pre-migration-/.test(failed.message)) fail(`a failing migration: ${String(failed)}`);
    const after = new Database(copy, { readonly: true });
    const stillLabelled = after.prepare("SELECT COUNT(*) AS n FROM accounts WHERE check_label = name || '!'").get() as { n: number };
    after.close();
    if (uv(copy) !== next || stillLabelled.n !== accounts.n) fail('a failing migration was not rolled back');

    // import-json: an older dump goes through the migrations; a newer one is refused.
    const target = open(join(dir, 'restore-v2.sqlite'), { migrations: plus });
    try {
      const r = importJson(target, dump, { migrations: plus, writeSeeds: false });
      if (r.migratedFrom !== M.SCHEMA_VERSION) fail(`import-json did not report the migration (migratedFrom ${r.migratedFrom})`);
      const n = target.prepare("SELECT COUNT(*) AS n FROM accounts WHERE check_label = name || '!'").get() as { n: number };
      if (n.n !== accounts.n) fail(`an older dump was not migrated on restore (${n.n}/${accounts.n})`);
    } finally {
      target.close();
    }
    const plain = open(join(dir, 'restore-newer.sqlite'));
    try {
      let err: unknown = null;
      try {
        importJson(plain, { ...dump, schemaVersion: M.SCHEMA_VERSION + 1 }, { writeSeeds: false });
      } catch (e) {
        err = e;
      }
      if (!(err instanceof Error) || !/新/.test(err.message)) fail('import-json accepted a dump from a newer schema');
    } finally {
      plain.close();
    }
    ok('stamp, backup-then-migrate, refused backup, newer refused, rollback, import-json up-migration');
  } finally {
    if (savedBackupDir === undefined) delete process.env.BACKUP_DIR;
    else process.env.BACKUP_DIR = savedBackupDir;
  }
}

/**
 * Full export (export.ts): the JSON dump restores into an empty ledger with
 * every table identical and the baseline green; the CSV carries every split;
 * the Beancount passes the structural check above. Run through the CLI, as a
 * user would, plus the web downloads.
 */
async function exportRoundTrip(home: string, env: NodeJS.ProcessEnv, base: string): Promise<void> {
  console.log('\n▸ export and restore');
  const tsx = join(APP, 'node_modules/.bin/tsx');
  const D = await import('../src/decimal.js');
  const dump = join(home, 'dump.json');
  run('export json', tsx, ['src/cli.ts', 'export', '--format', 'json', '--out', dump], env);
  run('export csv', tsx, ['src/cli.ts', 'export', '--format', 'csv', '--out', join(home, 'tx.csv')], env);
  run('export beancount', tsx, ['src/cli.ts', 'export', '--format', 'beancount', '--out', join(home, 'ledger.beancount')], env);

  const home2 = join(home, 'restored');
  const env2: NodeJS.ProcessEnv = { ...env, LEDGER_HOME: home2 };
  run('import-json into an empty ledger', tsx, ['src/cli.ts', 'import-json', dump], env2);
  const v = run('verify the restored ledger', tsx, ['src/cli.ts', 'verify'], env2);
  if (!/基準對帳.*：\d+ 個相符，0 個不符/.test(v)) fail(`restored ledger does not match the baseline:\n${v}`);
  const again = spawnSync(tsx, ['src/cli.ts', 'import-json', dump], { cwd: APP, env: env2, encoding: 'utf8' });
  if (again.status === 0) fail('import-json into a non-empty ledger was not refused');
  run('export the restored ledger', tsx, ['src/cli.ts', 'export', '--format', 'json', '--out', join(home, 'dump2.json')], env2);
  const a = JSON.parse(readFileSync(dump, 'utf8'));
  const b = JSON.parse(readFileSync(join(home, 'dump2.json'), 'utf8'));
  for (const t of Object.keys(a.tables))
    if (JSON.stringify(a.tables[t]) !== JSON.stringify(b.tables[t])) fail(`table ${t} differs after a round trip`);
  if (JSON.stringify(a.seedFiles) !== JSON.stringify(b.seedFiles)) fail('seed files differ after a round trip');
  if (a.format !== 'fenhao-ledger' || typeof a.schemaVersion !== 'number') fail('JSON export is missing its format header');

  // Net worth agrees, computed independently on both databases.
  const { open } = await import('../src/db.js');
  const { netWorthFrom } = await import('../src/networth.js');
  const d1 = open(join(home, 'ledger.sqlite'));
  const d2 = open(join(home2, 'ledger.sqlite'));
  try {
    const n1 = netWorthFrom(d1).total;
    const n2 = netWorthFrom(d2).total;
    if (n1 !== n2) fail(`net worth after restore ${D.format(n2)} != ${D.format(n1)}`);

    // CSV: one line per split (or per unsplit entry), amounts summing to the ledger's.
    const csv = readFileSync(join(home, 'tx.csv'), 'utf8');
    if (!csv.startsWith('\uFEFFid,date,type,account')) fail('CSV export header');
    const { parseCsv } = await import('../src/csv-import.js');
    const rows = parseCsv(csv.replace(/^\uFEFF/, ''), ',').slice(1);
    const want = (d1.prepare(
      `SELECT COUNT(*) AS n FROM transactions t LEFT JOIN transaction_splits s ON s.transaction_id = t.id WHERE t.bill_id IS NULL`,
    ).get() as { n: number }).n;
    if (rows.length !== want) fail(`CSV rows ${rows.length}, expected ${want}`);
    const splitSum = D.sum(rows.map((r) => D.parse(r[11] || '0')));
    const dbSplit = (d1.prepare(
      'SELECT COALESCE(SUM(s.amount), 0) AS n FROM transaction_splits s JOIN transactions t ON t.id = s.transaction_id WHERE t.bill_id IS NULL',
    ).get() as { n: number }).n;
    if (splitSum !== D.fromMinor(dbSplit)) fail(`CSV split amounts sum to ${D.toString(splitSum)}, ledger ${dbSplit}`);
  } finally {
    d1.close();
    d2.close();
  }

  const bean = readFileSync(join(home, 'ledger.beancount'), 'utf8');
  const { checkBeancount } = await import('./beancount-lint.js');
  const errors = checkBeancount(bean, D);
  for (const e of errors) fail(`beancount ${e}`);
  if (!/ \{\{/.test(bean) || !/ \{\} @ /.test(bean) || !/ @@ /.test(bean)) fail('beancount export lacks lots, sales or cross-currency transfers');

  // The same three files over HTTP.
  for (const [path, type] of [
    ['/export/ledger.json', 'application/json'],
    ['/export/transactions.csv', 'text/csv'],
    ['/export/ledger.beancount', 'text/plain'],
  ] as const) {
    const res = await fetch(base + path);
    const body = await res.text();
    if (res.status !== 200 || !(res.headers.get('content-type') ?? '').startsWith(type) || !/attachment/.test(res.headers.get('content-disposition') ?? ''))
      fail(`${path}: HTTP ${res.status} ${res.headers.get('content-type')}`);
    if (body.length < 1000) fail(`${path}: only ${body.length} bytes`);
  }
  ok(`JSON round trip identical, CSV ${'complete'}, Beancount ${bean.split('\n').length} lines structurally valid`);
}

/**
 * Installable app and quick entry: the manifest and everything it names are
 * served (and same-origin), the worker never stores a page, every nav
 * destination is in the header, and /quick saves through addEntry -- an
 * expense negative, a new payee created, nothing left behind by a refusal.
 */
async function pwaAndQuick(base: string): Promise<void> {
  console.log('\n▸ PWA and quick entry');
  const { open } = await import('../src/db.js');
  const { NAV } = await import('../src/web/layout.js');
  const get = async (path: string) => {
    const res = await fetch(base + path, { redirect: 'manual' });
    return { res, body: Buffer.from(await res.arrayBuffer()) };
  };
  const m = await get('/manifest.webmanifest');
  if (m.res.status !== 200 || !(m.res.headers.get('content-type') ?? '').startsWith('application/manifest+json'))
    fail(`/manifest.webmanifest: HTTP ${m.res.status} ${m.res.headers.get('content-type')}`);
  const manifest = JSON.parse(m.body.toString('utf8'));
  if (manifest.short_name !== '分毫' || !manifest.name || manifest.display !== 'standalone' || !manifest.theme_color)
    fail(`manifest fields: ${JSON.stringify(manifest).slice(0, 200)}`);
  if (!manifest.shortcuts?.some((x: { url: string }) => x.url === '/quick')) fail('manifest has no /quick shortcut');
  const icons: Array<{ src: string; type: string; purpose?: string }> = manifest.icons ?? [];
  if (!icons.some((i) => i.purpose === 'maskable') || !icons.some((i) => i.type === 'image/png')) fail('manifest icons lack a PNG or a maskable one');
  for (const i of [...icons, { src: '/icons/apple-touch-icon.png', type: 'image/png' }]) {
    if (!i.src.startsWith('/')) fail(`icon ${i.src} is not same-origin`);
    const r = await get(i.src);
    if (r.res.status !== 200 || r.res.headers.get('content-type') !== i.type) fail(`${i.src}: HTTP ${r.res.status} ${r.res.headers.get('content-type')}`);
    if (i.type === 'image/png' && r.body.subarray(1, 4).toString() !== 'PNG') fail(`${i.src} is not a PNG`);
  }
  const sw = await get('/sw.js');
  const swText = sw.body.toString('utf8');
  if (sw.res.status !== 200 || !/javascript/.test(sw.res.headers.get('content-type') ?? '')) fail('/sw.js not served as JavaScript');
  // The worker may only ever store its precache list: no cache.put, and pages go to the network.
  if (/\.put\(/.test(swText) || !/mode === 'navigate'/.test(swText) || !/fetch\(req\)\.catch/.test(swText))
    fail('service worker caches responses or does not fall back to the offline page');
  const offline = await get('/offline.html');
  if (offline.res.status !== 200 || !offline.body.toString('utf8').includes('離線')) fail('/offline.html');
  const home = (await get('/')).body.toString('utf8');
  if (!home.includes('<link rel="manifest" href="/manifest.webmanifest">')) fail('pages do not link the manifest');
  // The page script is a same-origin file (the CSP refuses inline script): the
  // page links it by its hashed URL, and the file registers the worker.
  const js = /<script src="(\/static\/app\.js\?v=[0-9a-f]{12})"><\/script>/.exec(home)?.[1];
  const css = /<link rel="stylesheet" href="(\/static\/app\.css\?v=[0-9a-f]{12})">/.exec(home)?.[1];
  if (!js || !css) fail('pages do not link /static/app.js and /static/app.css by hashed URL');
  else {
    const a = await get(js);
    if (a.res.status !== 200 || !/javascript/.test(a.res.headers.get('content-type') ?? '') || !/immutable/.test(a.res.headers.get('cache-control') ?? ''))
      fail(`${js}: ${a.res.status} ${a.res.headers.get('content-type')} ${a.res.headers.get('cache-control')}`);
    if (!/serviceWorker\.register\('\/sw\.js'\)/.test(a.body.toString('utf8'))) fail('app.js does not register the service worker');
    if ((await get(css)).res.status !== 200) fail(`${css} not served`);
    const stale = await get('/static/app.js?v=000000000000');
    if (stale.res.headers.get('cache-control') !== 'no-cache') fail('an asset URL with an old hash is cached as immutable');
  }
  if ((await get('/static/offline.css')).res.status !== 200 || !swText.includes('/static/offline.css')) fail('offline.css is not served or not precached');
  if ((await get('/static/../server.ts')).res.status === 200 || (await get('/static/server.ts')).res.status === 200) fail('the asset route serves a file it does not list');
  const header = home.slice(home.indexOf('<header class="top">'), home.indexOf('</header>'));
  for (const n of NAV) if (!header.includes(`href="${n.href}"`)) fail(`nav: ${n.href} is not reachable from the header`);
  if (!header.includes('<details class="more"')) fail('nav: no 更多 menu');

  // Quick entry, through the form as a phone would send it.
  const db = open();
  const acc = db.prepare("SELECT id FROM accounts WHERE asset_class = 'cash' AND currency = 'TWD' AND is_closed = 0 ORDER BY id LIMIT 1").get() as { id: number };
  const cat = db.prepare("SELECT full_name FROM categories WHERE hidden = 0 AND parent_id IS NOT NULL ORDER BY id LIMIT 1").get() as { full_name: string };
  db.close();
  const post = (fields: Record<string, string>) =>
    fetch(base + '/quick', { method: 'POST', redirect: 'manual', body: new URLSearchParams(fields) });
  const payee = `Check Quick Payee ${Date.now()}`;
  const ok1 = await post({ type: 'expense', amount: '1,234.5', accountId: String(acc.id), category: cat.full_name, payee, date: '2031-02-03', comment: 'quick check' });
  const loc = ok1.headers.get('location') ?? '';
  const saved = /saved=(\d+)/.exec(loc)?.[1];
  if (ok1.status !== 303 || !saved || !loc.includes(`a=${acc.id}`) || !loc.includes('t=expense')) fail(`/quick POST: ${ok1.status} ${loc}`);
  const bad = await post({ type: 'expense', amount: 'abc', accountId: String(acc.id), payee: `${payee} (refused)` });
  if (!/error=/.test(bad.headers.get('location') ?? '') || !/amount=abc/.test(bad.headers.get('location') ?? '')) fail(`/quick refusal: ${bad.headers.get('location')}`);
  const page = await (await fetch(base + `/quick?${new URLSearchParams({ t: 'expense', a: String(acc.id), saved: saved ?? '0' })}`)).text();
  if (!page.includes('已記下') || !page.includes(payee)) fail('/quick does not confirm the saved entry');
  const d2 = open();
  try {
    const row = d2
      .prepare(
        `SELECT t.type, t.amount, t.date, t.origin, t.comment, p.name AS payee, c.full_name AS category
           FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id
           LEFT JOIN transaction_splits s ON s.transaction_id = t.id LEFT JOIN categories c ON c.id = s.category_id
          WHERE t.id = ?`,
      )
      .get(Number(saved)) as { type: string; amount: number; date: string; origin: string; comment: string; payee: string; category: string } | undefined;
    const want = { type: 'expense', amount: -123450, date: '2031-02-03', origin: 'app', comment: 'quick check', payee, category: cat.full_name };
    if (JSON.stringify(row) !== JSON.stringify(want)) fail(`/quick wrote ${JSON.stringify(row)}, want ${JSON.stringify(want)}`);
    const orphan = d2.prepare('SELECT COUNT(*) AS n FROM payees WHERE name = ?').get(`${payee} (refused)`) as { n: number };
    if (orphan.n) fail('a refused quick entry left its new payee behind');
    if (saved) d2.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(Number(saved));
    if (saved) d2.prepare('DELETE FROM transactions WHERE id = ?').run(Number(saved));
  } finally {
    d2.close();
  }
  ok('manifest, icons, worker (static only), offline page, nav reachability, quick entry');
}

/**
 * Configuration (loans, property, policy marks, pension, bond terms) seeded from
 * the example seed files into a scratch ledger: the loan engine's invariants,
 * then edits through the save functions surviving a re-seed (adoption), and a
 * deleted seeded loan staying deleted. Returns the scratch ledger's path, which
 * `configForms` compares the web forms' results against.
 */
interface SeedRefs {
  loan: import('../src/loans.js').Loan;
  propertyVals: import('../src/property.js').Valuation[];
  policyVals: import('../src/property.js').Valuation[];
  pension: import('../src/pension.js').PensionValue;
  bond: import('../src/bonds.js').BondView;
  /** The example structured note as the seed path stores it, and what the engine makes of it. */
  note: { product: import('../src/structured.js').StructuredProduct; legs: import('../src/structured.js').StoredUnderlying[]; risk: string };
}

/** Prices and a balance that make the example note (examples/seed/structured.example.json) computable. */
const NOTE_PRICES: Array<[symbol: string, date: string, price: string]> = [
  ['EXA', '2026-01-02', '101'],
  ['EXA', '2026-02-02', '92'],
  ['EXA', '2026-03-02', '85'],
  ['EXB', '2026-03-02', '40'],
];

function noteFixture(db: import('../src/db.js').DB, accountId: number, addEntry: typeof import('../src/entry.js').addEntry): void {
  const r = addEntry(db, { date: '2026-01-01', type: 'income', accountId, amount: '10000', comment: 'note principal (check)' });
  if (!r.ok) throw new Error(`note principal: ${r.error}`);
  const put = db.prepare(
    "INSERT OR REPLACE INTO security_prices (security_id, date, price, source) SELECT id, ?, ?, 'check' FROM securities WHERE quote_symbol = ?",
  );
  for (const [sym, d, px] of NOTE_PRICES) put.run(d, px, sym);
}

/**
 * A structured note's computed risk, as comparable text (bigints as strings).
 * The FX rate is left out (the seed-path ledger has none), the product's
 * decimal terms are compared by value ("0.70" and "0.7" are one level), and of a
 * security's number, which is another one in each ledger, only that there is one.
 */
function noteRiskJson(db: import('../src/db.js').DB, R: typeof import('../src/risk.js'), accountId: number): string {
  const n = R.structuredRisk(db).notes.find((x) => x.product.account_id === accountId);
  if (!n) return 'null';
  return JSON.stringify({ ...n, rate: undefined, principalBase: undefined, product: normalTerms({ ...n.product, account_id: 0 }) }, (k, v) => (typeof v === 'bigint' ? v.toString() : k === 'securityId' ? v !== null : v));
}

/** Structured terms with decimal strings in canonical form, for comparing two notes by value. */
function normalTerms<T extends Record<string, unknown>>(p: T): T {
  const out: Record<string, unknown> = { ...p };
  for (const k of ['coupon_rate', 'conversion_level', 'knockout_level', 'accrual_strike'])
    if (typeof out[k] === 'string') out[k] = String(out[k]).includes('.') ? String(out[k]).replace(/0+$/, '').replace(/\.$/, '') : out[k];
  return out as T;
}

async function configSeed(home: string): Promise<SeedRefs> {
  console.log('\n▸ configuration: seed files, engine, adoption');
  const { copyFileSync, mkdirSync } = await import('node:fs');
  const { open } = await import('../src/db.js');
  const { initDatabase } = await import('../src/init.js');
  const { saveAccount } = await import('../src/accounts.js');
  const L = await import('../src/loans.js');
  const P = await import('../src/property.js');
  const I = await import('../src/insurance.js');
  const PE = await import('../src/pension.js');
  const B = await import('../src/bonds.js');
  const D = await import('../src/decimal.js');
  const cfgHome = join(home, 'config-seed');
  mkdirSync(join(cfgHome, 'seed'), { recursive: true });
  for (const m of ['loans', 'property', 'insurance', 'pension', 'bonds', 'structured', 'manual-prices'])
    copyFileSync(join(APP, '..', 'examples', 'seed', `${m}.example.json`), join(cfgHome, 'seed', `${m}.json`));
  const saved = process.env.LEDGER_HOME;
  process.env.LEDGER_HOME = cfgHome;
  const path = join(cfgHome, 'ledger.sqlite');
  const db = open(path);
  let refs: SeedRefs | undefined;
  try {
    initDatabase(db);
    for (const [name, currency, assetClass] of [
      ['Mortgage', 'USD', 'loan'],
      ['Policy_Example Life', 'USD', 'insurance'],
      ['Pension_Example', 'TWD', 'pension'],
      ['Bond_Example Corp 2035', 'USD', 'bond'],
      ['Note_EX01', 'USD', 'structured'],
    ] as const) {
      const r = saveAccount(db, { name, currency, assetClass });
      if (!r.ok) fail(`account ${name}: ${r.error}`);
    }
    // Holdings the manual-price example matches by name.
    for (const [name, currency] of [['Example Private Co Shares', 'CNY'], ['Example Policy Fund A', 'USD'], ['Example Listed Co', 'USD']])
      db.prepare("INSERT INTO securities (name, asset_class, currency, quote_source, auto_quote) VALUES (?, 'equity', ?, 'manual', 0)").run(name, currency);
    // The accounts exist now; seed again, as `npm run seed` would.
    initDatabase(db);
    const loan = L.allLoans(db)[0];
    if (!loan || loan.id !== 1 || L.allLoans(db).length !== 1) throw new Error('loans.example.json did not seed one loan with id 1');
    const marks = I.policyValuations(db, (db.prepare("SELECT id FROM accounts WHERE name = 'Policy_Example Life'").get() as { id: number }).id);
    const pension = PE.pensionValues(db, '2026-06-30');
    const bond = B.bondViews(db)[0];
    if (P.allProperties(db).length !== 1 || marks.length !== 2 || pension.length !== 1 || !bond)
      fail(`seeded: ${P.allProperties(db).length} properties, ${marks.length} marks, ${pension.length} pension, ${bond ? 1 : 0} bonds`);
    if (pension[0] && pension[0].statement !== D.parse('57500')) fail(`pension statement ${D.toString(pension[0].statement, 2)}`);
    // What the seed-file path produced, before anything is edited: the web forms must reproduce it.
    // Structured note: the seed path, then a balance and prices so the engine has something to say.
    const S = await import('../src/structured.js');
    const R = await import('../src/risk.js');
    const { addEntry } = await import('../src/entry.js');
    const noteId = (db.prepare("SELECT id FROM accounts WHERE name = 'Note_EX01'").get() as { id: number }).id;
    noteFixture(db, noteId, addEntry);
    const sp = S.structuredProduct(db, noteId);
    const risk = noteRiskJson(db, R, noteId);
    if (!sp || sp.legs.length !== 2 || !/"status":"unpriced"/.test(risk) || !/"bufferToConversion":"176470588"/.test(risk))
      fail(`seeded structured note: ${JSON.stringify(sp)} ${risk}`);
    const { legs, ...product } = sp!;
    refs = { loan, propertyVals: P.valuations(db, 1), policyVals: marks, pension: pension[0]!, bond: bond!, note: { product, legs, risk } };

    // Manual prices: the example's two annual values and one quote, with their notes.
    const MP = await import('../src/manual-prices.js');
    const secId = (n: string) => (db.prepare('SELECT id FROM securities WHERE name = ?').get(n) as { id: number }).id;
    const priv = secId('Example Private Co Shares');
    const fund = secId('Example Policy Fund A');
    const pr = MP.priceRows(db, priv);
    if (pr.map((r) => `${r.date}=${r.price}`).join() !== '2026-04-01=12.50,2025-04-01=10.00' || !pr.every((r) => r.source === 'user' && /4 月 1 日/.test(r.note ?? '')))
      fail(`seeded annual valuations: ${JSON.stringify(pr)}`);
    if (MP.priceRows(db, fund)[0]?.note !== 'Insurer app, unit price') fail('seeded quote lost its note');

    // Engine: a plain loan amortises to zero with the stored payment; the
    // annuity formula reproduces that payment; grace, rate changes and equal
    // principal each settle exactly and keep principal + interest consistent.
    const sch = L.schedule(loan);
    if (sch.length !== 360 || sch.at(-1)!.closing > D.parse('1') || sch.at(-1)!.closing < D.ZERO) fail(`plain schedule ends at ${D.toString(sch.at(-1)!.closing, 2)} after ${sch.length}`);
    if (D.toMinor(L.annuityPayment(D.fromMinor(loan.principal), D.parse(loan.annual_rate), 360)) !== BigInt(loan.monthly_payment))
      fail(`annuityPayment ${D.toString(L.annuityPayment(D.fromMinor(loan.principal), D.parse(loan.annual_rate), 360), 2)} != ${loan.monthly_payment / 100}`);
    const variants: Array<[string, Partial<import('../src/loans.js').Loan>]> = [
      ['grace', { grace_months: 24, monthly_payment: Number(D.toMinor(L.annuityPayment(D.fromMinor(loan.principal), D.parse('0.03'), 336))) }],
      ['rate changes', { rates: [{ from_date: '2025-02-15', annual_rate: '0.035', source: 'check' }, { from_date: '2027-02-15', annual_rate: '0.0225', source: 'check' }] }],
      ['equal principal', { repayment: 'equal_principal', grace_months: 6 }],
    ];
    for (const [label, change] of variants) {
      const v = { ...loan, ...change } as import('../src/loans.js').Loan;
      const rows = L.schedule(v);
      const paid = D.sum(rows.map((r) => r.principal));
      if (rows.length !== 360 || rows.at(-1)!.closing !== D.ZERO || paid !== D.fromMinor(loan.principal)) fail(`${label}: ${rows.length} rows, closing ${D.toString(rows.at(-1)!.closing, 2)}, principal repaid ${D.toString(paid, 2)}`);
      if (rows.some((r) => r.opening - r.principal !== r.closing)) fail(`${label}: a row does not add up`);
      if ((v.grace_months ?? 0) && rows.slice(0, v.grace_months).some((r) => r.principal !== D.ZERO)) fail(`${label}: principal paid during grace`);
      if (label === 'rate changes') {
        const at = (d: string) => rows.find((r) => r.date === d)!;
        const before = at('2025-01-15');
        const after = at('2025-02-15');
        if (after.rate !== D.parse('0.035') || before.principal + before.interest === after.principal + after.interest) fail('rate changes: instalment not re-levelled at the change');
        const relevel = L.annuityPayment(after.opening, D.parse('0.035'), 360 - 12);
        if (after.principal + after.interest !== relevel) fail(`rate changes: instalment ${D.toString(after.principal + after.interest, 2)} != ${D.toString(relevel, 2)}`);
      }
      if (label === 'equal principal') {
        const level = rows[6]!.principal;
        if (rows.slice(6, -1).some((r) => r.principal !== level)) fail('equal principal: principal not level');
      }
    }

    // A bond price fetched after the file's date is kept whole -- date, yield and source with
    // it -- however often the file is read again; an older one gives way whole.
    const mark = () => JSON.stringify(db.prepare('SELECT market_price, market_price_date, market_ytm, price_source FROM bond_terms').all());
    const fetched = db.prepare("UPDATE bond_terms SET market_price = '99.1', market_ytm = '0.0511', market_price_date = ?, price_source = 'public.com'");
    const fileMark = mark();
    fetched.run('2026-02-27');
    const liveMark = mark();
    initDatabase(db);
    initDatabase(db);
    if (mark() !== liveMark) fail(`a seed took a fetched bond price apart: ${mark()}`);
    fetched.run('2026-01-30');
    initDatabase(db);
    if (mark() !== fileMark) fail(`a fetched bond price older than the file's was kept: ${mark()}`);

    // Edits adopt; a re-seed leaves them alone. A deleted seeded loan stays deleted.
    const loanEdit = L.saveLoan(db, {
      id: 1, name: 'Example mortgage', lender: 'Example Bank', currency: 'USD', principal: '200,000', termMonths: '360',
      annualRate: '3', firstPaymentDate: '2024-02-15', drawnDate: '2024-01-15', monthlyPayment: '843.21', account: 'Mortgage',
      note: '', rates: [{ from: '2026-02-15', rate: '2.5', source: '' }],
    });
    if (!loanEdit.ok) fail(`saveLoan: ${loanEdit.error}`);
    const polId = (db.prepare("SELECT id FROM accounts WHERE name = 'Policy_Example Life'").get() as { id: number }).id;
    const penId = (db.prepare("SELECT id FROM accounts WHERE name = 'Pension_Example'").get() as { id: number }).id;
    const bondId = bond!.account_id;
    const edits = [
      P.saveValuation(db, { propertyId: 1, date: '2026-01-01', value: '290000', source: 'Agent estimate' }),
      I.savePolicyMark(db, { accountId: polId, date: '2026-01-01', value: '11300', source: '' }),
      PE.savePensionStatement(db, { accountId: penId, asOf: '2026-01-31', contributions: '50000', earnings: '9000', seniorityMonths: '60', source: '' }),
      B.saveBondTerms(db, { accountId: bondId, issuer: 'Example Corp', faceValue: '10000', couponRate: '5', couponFrequency: '2', maturityDate: '2035-06-15', marketPrice: '97', marketPriceDate: '2026-02-28', source: 'check', steps: [] }),
    ];
    for (const e of edits) if (!e.ok) fail(`edit refused: ${e.error}`);
    initDatabase(db);
    const l1 = L.allLoans(db).find((l) => l.id === 1);
    if (!l1 || l1.rates.length !== 1 || !/^使用者輸入 \d{4}-\d{2}-\d{2}$/.test(l1.note ?? '')) fail(`edited loan not kept: ${JSON.stringify(l1)}`);
    const pv = P.valuations(db, 1).find((v) => v.date === '2026-01-01');
    if (pv?.value !== D.parse('290000') || pv.source !== 'Agent estimate') fail('edited property valuation reverted by the seed');
    if (I.policyValuations(db, polId).find((v) => v.date === '2026-01-01')?.value !== D.parse('11300')) fail('edited policy mark reverted by the seed');
    if (PE.pensionValues(db, '2026-06-30')[0]?.earnings !== D.parse('9000')) fail('edited pension statement reverted by the seed');
    const bt = B.bondTerms(db, bondId);
    if (bt?.market_price !== '97' || bt.steps.length || bt.coupon_stepped) fail(`edited bond terms reverted by the seed: ${JSON.stringify(bt)}`);
    if (!L.deleteLoan(db, 1).ok) fail('deleteLoan');
    initDatabase(db);
    if (L.allLoans(db).length) fail('a deleted seeded loan came back on the next seed');

    // A structured note edited in the app survives a re-seed; deleted, it stays deleted.
    {
      const S = await import('../src/structured.js');
      const MP = await import('../src/manual-prices.js');
      const noteId = (db.prepare("SELECT id FROM accounts WHERE name = 'Note_EX01'").get() as { id: number }).id;
      const p0 = S.structuredProduct(db, noteId)!;
      const edit = S.saveStructured(db, {
        accountId: noteId, code: 'EX01', name: 'Edited in the app', kind: 'fcn', currency: 'USD', notional: '10000',
        couponRate: '9', couponFrequency: '12', conversionLevel: '65', knockoutLevel: '100', sourceDocument: '',
        underlyings: [{ name: 'Example Co A', symbol: 'exa', initial: '100', date: '2026-01-01', source: '' }],
      });
      if (!edit.ok) fail(`saveStructured: ${edit.error}`);
      const bad = S.saveStructured(db, { accountId: noteId, code: 'EX01', name: 'x', kind: 'fcn', notional: '1', couponRate: '9', couponFrequency: '12', underlyings: [{ symbol: 'EXA' }] });
      if (bad.ok || !/轉換價/.test(bad.error)) fail('an FCN without a conversion level was accepted');
      initDatabase(db);
      const p1 = S.structuredProduct(db, noteId)!;
      if (p1.name !== 'Edited in the app' || p1.coupon_rate !== '0.09' || p1.legs.length !== 1 || p1.legs[0]!.symbol !== 'EXA' || !/^使用者輸入 /.test(p1.source_document ?? ''))
        fail(`edited structured note reverted by the seed: ${JSON.stringify(p1)}`);
      if (p0.name === p1.name) fail('structured edit did not change the name');
      if (!S.deleteStructured(db, noteId).ok) fail('deleteStructured');
      initDatabase(db);
      if (S.structuredProduct(db, noteId)) fail('a deleted seeded structured note came back on the next seed');

      // Manual prices: a price typed in the app adopts the security; the seed's sweep no longer removes it.
      const priv = (db.prepare("SELECT id FROM securities WHERE name = 'Example Private Co Shares'").get() as { id: number }).id;
      const fund = (db.prepare("SELECT id FROM securities WHERE name = 'Example Policy Fund A'").get() as { id: number }).id;
      if (!MP.saveManualPrice(db, { securityId: priv, date: '2026-06-30', price: '13.1', source: 'AGM notice' }).ok) fail('saveManualPrice');
      if (MP.saveManualPrice(db, { securityId: priv, date: '2999-01-01', price: '1' }).ok) fail('a manual price dated in the future was accepted');
      if (MP.saveManualPrice(db, { securityId: priv, date: '2026-06-30', price: '-1' }).ok) fail('a negative manual price was accepted');
      // The un-adopted fund: a stray hand-entered row is still swept, as before.
      db.prepare("INSERT INTO security_prices (security_id, date, price, source) VALUES (?, '2025-12-31', '9', 'user')").run(fund);
      initDatabase(db);
      const pr = MP.priceRows(db, priv);
      if (pr[0]?.date !== '2026-06-30' || pr[0].price !== '13.1' || pr[0].note !== 'AGM notice') fail(`manual price lost on re-seed: ${JSON.stringify(pr)}`);
      if (MP.priceRows(db, fund).some((r) => r.date === '2025-12-31')) fail('the seed no longer sweeps undeclared marks of a security it owns');
      if (!MP.deleteManualPrice(db, priv, '2025-04-01').ok || MP.deleteManualPrice(db, priv, '2025-04-01').ok) fail('deleteManualPrice');
      initDatabase(db);
      if (MP.priceRows(db, priv).some((r) => r.date === '2025-04-01')) fail('a deleted seeded manual price came back on the next seed');
      ok('structured notes and manual prices: example seeds load with provenance, app edits and deletes survive a re-seed, the seed still sweeps what it owns');
    }
    db.exec("DELETE FROM seed_adopted WHERE module = 'loans'");
    initDatabase(db);
    if (L.allLoans(db)[0]?.id !== 1) fail('handing a loan back to the seed file did not re-seed it');
    ok('example seeds load; plain, grace, rate-change and equal-principal schedules settle; app edits survive a re-seed');
  } finally {
    db.close();
    if (saved === undefined) delete process.env.LEDGER_HOME;
    else process.env.LEDGER_HOME = saved;
  }
  if (!refs) throw new Error('configSeed produced no reference values');
  return refs;
}

/**
 * The configuration editors over HTTP, as a browser would post them: create,
 * refuse (422 with the input re-displayed, nothing written), preview (nothing
 * written), edit and delete. Where the same inputs exist as an example seed file,
 * the engine's output for the form-made row must equal the seeded row's.
 */
async function configForms(base: string, refs: SeedRefs): Promise<void> {
  console.log('\n▸ configuration: web forms');
  const { open } = await import('../src/db.js');
  const L = await import('../src/loans.js');
  const D = await import('../src/decimal.js');
  const post = (path: string, fields: Record<string, string | string[]>) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
    return fetch(base + path, { method: 'POST', redirect: 'manual', body });
  };
  const withDb = <T>(fn: (db: import('../src/db.js').DB) => T): T => {
    const db = open();
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  // ---- a range accrual's coupon form: only a typed 0 closes the period.
  {
    const { saveAccount } = await import('../src/accounts.js');
    const { saveStructured } = await import('../src/structured.js');
    const [note, bank] = withDb((db) => {
      const acc = (name: string, assetClass: string) => {
        const r = saveAccount(db, { name, currency: 'USD', assetClass, initialBalance: '0', ...(assetClass === 'cash' ? { deposit: true } : {}) });
        if (!r.ok || !r.id) throw new Error(r.error);
        return r.id;
      };
      const ids = [acc('Check zero note', 'structured'), acc('Check zero bank', 'cash')] as const;
      const r = saveStructured(db, { accountId: ids[0], code: 'ZC01', name: 'Check zero note', kind: 'range_accrual', currency: 'USD', notional: '1000', couponRate: '4', couponFrequency: '4', accrualStrike: '4', issueDate: '2024-01-15', firstCouponDate: '2024-04-15', maturityDate: '2034-01-15' } as Parameters<typeof saveStructured>[1]);
      if (!r.ok) throw new Error(r.error);
      return ids;
    });
    const form = { accountId: String(note), couponDate: '2024-04-15', date: '2024-04-16', fee: '0', toAccountId: String(bank), back: '/structured' };
    const closed = () => withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM coupon_skips WHERE account_id = ?').get(note) as { n: number }).n);
    for (const [what, fields] of [['omitted', form], ['blank', { ...form, gross: '' }]] as const) {
      const to = (await post('/bonds/coupon', fields)).headers.get('location') ?? '';
      if (!to.startsWith('/structured?error=') || closed() !== 0) fail(`coupon form, amount ${what}: ${to}, ${closed()} closed`);
    }
    const to = (await post('/bonds/coupon', { ...form, gross: '0.00' })).headers.get('location');
    if (to !== '/structured?zero=1#skipped' || closed() !== 1) fail(`coupon form, amount 0.00: ${to}, ${closed()} closed`);
    withDb((db) => {
      for (const q of ['DELETE FROM coupon_skips WHERE account_id = ?', 'DELETE FROM structured_products WHERE account_id = ?', 'DELETE FROM accounts WHERE id = ?']) db.prepare(q).run(note);
      db.prepare('DELETE FROM accounts WHERE id = ?').run(bank);
    });
  }

  // ---- loans: the example loan typed into the form schedules exactly like the seeded one.
  const ref = refs.loan;
  const loanFields = {
    name: 'Check form loan', lender: 'Example Bank', currency: 'USD', principal: '200,000.00', annualRate: '3',
    termMonths: '360', drawnDate: '2024-01-15', firstPaymentDate: '2024-02-15', monthlyPayment: '843.21',
    repayment: 'annuity', graceMonths: '', accountId: '', statedOutstanding: '', statedAsOf: '', note: '',
    rateFrom: ['', ''], rateValue: ['', ''], rateSource: ['', ''],
  };
  const countLoans = () => withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM loans').get() as { n: number }).n);
  const before = countLoans();
  const bad = await post('/loans/save', { ...loanFields, annualRate: '3..1', action: 'save' });
  const badHtml = await bad.text();
  if (bad.status !== 422 || !badHtml.includes('年利率') || !badHtml.includes('value="200,000.00"')) fail(`/loans/save refusal: HTTP ${bad.status}`);
  const pv = await post('/loans/save', { ...loanFields, action: 'preview' });
  if (pv.status !== 200 || !(await pv.text()).includes('預覽')) fail(`/loans/save preview: HTTP ${pv.status}`);
  if (countLoans() !== before) fail('a refused or previewed loan was written');
  const made = await post('/loans/save', { ...loanFields, action: 'save' });
  const id = Number(/id=(\d+)/.exec(made.headers.get('location') ?? '')?.[1]);
  if (made.status !== 303 || !(id >= 900_000)) return fail(`/loans/save: ${made.status} ${made.headers.get('location')}`);
  const mine = withDb((db) => L.getLoan(db, id))!;
  const a = L.schedule(mine);
  const b = L.schedule(ref);
  if (a.length !== b.length || a.some((r, i) => r.closing !== b[i]!.closing || r.interest !== b[i]!.interest || r.date !== b[i]!.date))
    fail('form-made loan does not amortise like the seeded one');
  if (L.outstanding(mine, '2026-06-30') !== L.outstanding(ref, '2026-06-30')) fail('outstanding differs from the seed path');
  if (!/^使用者輸入 \d{4}-\d{2}-\d{2}$/.test(mine.note ?? '')) fail(`loan provenance not defaulted: ${mine.note}`);
  // Edit: a rate change re-levels from that instalment; the old balance up to it is unchanged.
  const ed = await post('/loans/save', { ...loanFields, id: String(id), rateFrom: ['2026-02-15', ''], rateValue: ['3.5', ''], rateSource: ['notice', ''], action: 'save' });
  if (ed.status !== 303) fail(`/loans/save edit: HTTP ${ed.status}`);
  const edited = withDb((db) => L.getLoan(db, id))!;
  if (edited.rates.length !== 1 || edited.rates[0]!.annual_rate !== '0.035' || edited.rates[0]!.source !== 'notice') fail(`rate change not saved: ${JSON.stringify(edited.rates)}`);
  if (L.outstanding(edited, '2026-01-31') !== L.outstanding(ref, '2026-01-31') || L.outstanding(edited, '2026-06-30') === L.outstanding(ref, '2026-06-30'))
    fail('a rate change moved the past or did not move the future');
  const page = await (await fetch(`${base}/loans/edit?id=${id}`)).text();
  if (!page.includes('攤還表') || !page.includes('負債帳戶')) fail('/loans/edit does not show the schedule');
  const del = await post('/loans/delete', { id: String(id) });
  if (del.status !== 303 || countLoans() !== before) fail(`/loans/delete: HTTP ${del.status}`);
  ok(`loan: refused (422, input kept), preview writes nothing, created schedule = seed path (${a.length} rows, ${D.format(L.outstanding(mine, '2026-06-30'), 2)} at 2026-06-30), rate change, delete`);

  // ---- property: same purchase and marks as property.example.json value the same on every date.
  {
    const P = await import('../src/property.js');
    const refP = { v: refs.propertyVals };
    const fields = { name: 'Check form flat', currency: 'USD', acquiredDate: '2020-05-01', purchasePrice: '250000', note: '' };
    const badP = await post('/property/save', { ...fields, acquiredDate: '2020-02-30' });
    if (badP.status !== 422 || !(await badP.text()).includes('value="Check form flat"')) fail(`/property/save refusal: HTTP ${badP.status}`);
    const madeP = await post('/property/save', fields);
    const pid = Number(/id=(\d+)/.exec(madeP.headers.get('location') ?? '')?.[1]);
    if (madeP.status !== 303 || !(pid >= 900_000)) return fail(`/property/save: ${madeP.status} ${madeP.headers.get('location')}`);
    const badV = await post('/property/valuation/save', { propertyId: String(pid), date: '2026-01-01', value: '-5', source: 'x' });
    if (badV.status !== 422 || !(await badV.text()).includes('value="-5"')) fail(`/property/valuation/save refusal: HTTP ${badV.status}`);
    const goodV = await post('/property/valuation/save', { propertyId: String(pid), date: '2026-01-01', value: '280,000', source: "Owner's estimate" });
    if (goodV.status !== 303) fail(`/property/valuation/save: HTTP ${goodV.status}`);
    const mineV = withDb((db) => P.valuations(db, pid));
    for (const d of ['2020-05-01', '2021-03-17', '2023-08-08', '2026-01-01', '2030-01-01']) {
      const x = P.propertyValueAt(mineV, d);
      const y = P.propertyValueAt(refP.v, d);
      if (x?.value !== y?.value || x?.interpolated !== y?.interpolated) fail(`property value on ${d}: form ${x && D.toString(x.value, 2)} vs seed ${y && D.toString(y.value, 2)}`);
    }
    if (mineV[0]?.source !== '購入價') fail('the purchase was not recorded as the first mark');
    // Link a loan; the property page then shows equity.
    const loanId = withDb((db) => (db.prepare('SELECT id FROM loans ORDER BY id LIMIT 1').get() as { id: number } | undefined)?.id);
    if (loanId) {
      const linked = await post('/property/save', { ...fields, id: String(pid), loanId: String(loanId) });
      if (linked.status !== 303 || withDb((db) => P.propertyLoanIds(db, pid)).join() !== String(loanId)) fail('property loan link not saved');
      if (!(await (await fetch(`${base}/property/edit?id=${pid}`)).text()).includes('淨值')) fail('/property/edit does not show equity');
    }
    const delV = await post('/property/valuation/delete', { propertyId: String(pid), date: '2026-01-01' });
    if (delV.status !== 303 || withDb((db) => P.valuations(db, pid)).length !== 1) fail('/property/valuation/delete');
    const delP = await post('/property/delete', { id: String(pid) });
    if (delP.status !== 303 || withDb((db) => P.allProperties(db).some((x) => x.id === pid) || P.valuations(db, pid).length || P.propertyLoanIds(db, pid).length))
      fail('/property/delete left rows behind');
    ok('property: refused (422, input kept), created + marked = seed path on 5 dates, loan link, valuation and property delete');
  }

  // ---- insurance: the demo policy's marks removed and typed back in through the form give the same XIRR.
  {
    const I = await import('../src/insurance.js');
    const pol = withDb((db) => db.prepare("SELECT id FROM accounts WHERE asset_class = 'insurance' ORDER BY id LIMIT 1").get() as { id: number } | undefined);
    if (!pol) return fail('demo ledger has no policy');
    const perf = () => withDb((db) => I.policyPerformance(db, '2026-06-30').find((p) => p.accountId === pol.id)!);
    const before = perf();
    const marks = withDb((db) => I.policyValuations(db, pol.id));
    const badM = await post('/insurance/mark/save', { accountId: String(pol.id), date: '2026-13-01', value: '1000', source: '' });
    if (badM.status !== 422 || !(await badM.text()).includes('value="2026-13-01"')) fail(`/insurance/mark/save refusal: HTTP ${badM.status}`);
    const cash = withDb((db) => (db.prepare("SELECT id FROM accounts WHERE asset_class = 'cash' LIMIT 1").get() as { id: number }).id);
    const wrong = await post('/insurance/mark/save', { accountId: String(cash), date: '2026-01-01', value: '1', source: '' });
    if (wrong.status !== 422) fail('a policy mark was accepted on a cash account');
    for (const m of marks) await post('/insurance/mark/delete', { accountId: String(pol.id), date: m.date });
    const bare = perf();
    if (bare.valueBasis !== '帳戶餘額') fail(`with no marks the policy should fall back to its balance, got ${bare.valueBasis}`);
    for (const m of marks) {
      const r = await post('/insurance/mark/save', { accountId: String(pol.id), date: m.date, value: D.toString(m.value, 2), source: m.source });
      if (r.status !== 303) fail(`/insurance/mark/save ${m.date}: HTTP ${r.status}`);
    }
    const after = perf();
    if (after.xirr !== before.xirr || after.value !== before.value || after.gain !== before.gain)
      fail(`policy XIRR through the form ${after.xirr} vs seed path ${before.xirr}`);
    // The example policy's two marks, typed in, give the values the seed path gave.
    const exp = refs.policyVals.map((v) => D.toString(v.value, 2)).join();
    if (exp !== '10000.00,11250.50') fail(`seed path policy marks ${exp}`);
    const page = await (await fetch(`${base}/insurance/edit?account=${pol.id}`)).text();
    const nowX = withDb((db) => I.policyPerformance(db).find((p) => p.accountId === pol.id)!.xirr!);
    if (!page.includes(`${(nowX * 100).toFixed(2)}%`)) fail('/insurance/edit does not show the XIRR');
    ok(`insurance: refused (422), wrong account class refused, ${marks.length} marks deleted and re-entered give the same XIRR (${(before.xirr! * 100).toFixed(2)}%)`);
  }

  // ---- pension: the example statement typed into the form values the account like the seed path.
  {
    const PE = await import('../src/pension.js');
    const { saveAccount, deleteAccount } = await import('../src/accounts.js');
    const acc = withDb((db) => saveAccount(db, { name: 'Check pension (form)', currency: 'TWD', assetClass: 'pension' }));
    if (!acc.ok || !acc.id) return fail(`pension account: ${acc.error}`);
    const st = { accountId: String(acc.id), asOf: '2026-01-31', contributions: '50,000', earnings: '7500', seniorityMonths: '60', source: '' };
    const badS = await post('/pension/statement/save', { ...st, earnings: 'seven' });
    if (badS.status !== 422 || !(await badS.text()).includes('value="seven"')) fail(`/pension/statement/save refusal: HTTP ${badS.status}`);
    const madeS = await post('/pension/statement/save', st);
    if (madeS.status !== 303) fail(`/pension/statement/save: HTTP ${madeS.status}`);
    const val = (on: string) => withDb((db) => PE.pensionValues(db, on).find((p) => p.accountId === acc.id));
    const v = val('2026-06-30');
    const r = refs.pension;
    if (!v || v.statement !== r.statement || v.value !== r.value || v.contributions !== r.contributions || v.earnings !== r.earnings || v.seniorityMonths !== r.seniorityMonths)
      fail(`pension through the form ${v && D.toString(v.value, 2)} vs seed path ${D.toString(r.value, 2)}`);
    if (!/^使用者輸入 /.test(v?.source ?? '')) fail(`pension provenance not defaulted: ${v?.source}`);
    // A later statement supersedes it from its own date on, not before.
    await post('/pension/statement/save', { ...st, asOf: '2026-07-31', contributions: '56000', earnings: '7000', source: 'statement' });
    if (val('2026-06-30')?.value !== D.parse('57500') || val('2026-08-31')?.value !== D.parse('63000') || val('2025-12-31'))
      fail('pension: the statement in force is not the latest on or before the date');
    if (withDb((db) => deleteAccount(db, acc.id!)).ok) fail('an account with pension statements was deleted from under them');
    for (const asOf of ['2026-01-31', '2026-07-31']) await post('/pension/statement/delete', { accountId: String(acc.id), asOf });
    if (val('2026-08-31')) fail('/pension/statement/delete');
    if (!withDb((db) => deleteAccount(db, acc.id!)).ok) fail('pension account could not be deleted after its statements');
    ok('pension: refused (422, input kept), statement = seed path, latest statement in force by date, account delete guarded');
  }

  // ---- bonds: the demo bond's terms removed and typed back in give the same mark, income and YTM.
  {
    const B = await import('../src/bonds.js');
    const view = () => withDb((db) => B.bondViews(db)[0]);
    const before = view();
    if (!before) return fail('demo ledger has no bond');
    const t = withDb((db) => B.bondTerms(db, before.account_id))!;
    const fields = {
      accountId: String(before.account_id), issuer: t.issuer, identifier: t.identifier ?? '',
      faceValue: D.toString(D.fromMinor(t.face_value), 2), couponRate: D.toString(D.mul(D.parse(t.coupon_rate!), D.parse('100')), 4),
      couponFrequency: String(t.coupon_frequency), maturityDate: t.maturity_date ?? '', marketPrice: t.market_price ?? '',
      marketPriceDate: t.market_price_date ?? '', marketYtm: '', quoteUrl: '', source: t.source, note: t.note ?? '',
      stepFrom: ['', ''], stepRate: ['', ''],
    };
    const badB = await post('/bonds/terms/save', { ...fields, quoteUrl: 'javascript:alert(1)' });
    if (badB.status !== 422 || !(await badB.text()).includes('報價網址')) fail(`/bonds/terms/save refusal: HTTP ${badB.status}`);
    const delB = await post('/bonds/terms/delete', { accountId: fields.accountId });
    if (delB.status !== 303 || withDb((db) => B.bondTerms(db, before.account_id))) fail('/bonds/terms/delete');
    if (!(await (await fetch(`${base}/bonds`)).text()).includes('還沒有條件的債券帳戶')) fail('/bonds does not offer to set the missing terms');
    const madeB = await post('/bonds/terms/save', fields);
    if (madeB.status !== 303) fail(`/bonds/terms/save: HTTP ${madeB.status}`);
    const after = view()!;
    for (const k of ['marketValue', 'annualIncome', 'ytm', 'currentYield', 'face', 'unrealised'] as const)
      if (after[k] !== before[k]) fail(`bond ${k} through the form ${String(after[k])} vs seed path ${String(before[k])}`);
    const stepped = await post('/bonds/terms/save', { ...fields, stepFrom: ['2030-09-15', '2024-09-15'], stepRate: ['3', '4.5'] });
    const steps = withDb((db) => B.bondTerms(db, before.account_id))!;
    if (stepped.status !== 303 || steps.steps.map((x) => `${x.from_date}:${x.rate}`).join() !== '2024-09-15:0.045,2030-09-15:0.03' || !steps.coupon_stepped)
      fail(`coupon steps: ${JSON.stringify(steps.steps)}`);
    await post('/bonds/terms/save', fields);
    if (refs.bond.coupon_rate !== '0.05' || refs.bond.face !== D.parse('10000')) fail('seed path bond terms');
    ok('bonds: refused (422), terms deleted and re-entered give the same value, income and YTM; coupon steps saved in order');
  }
}

/**
 * Agent access over MCP (src/mcp/), through the official SDK client:
 *   - stdio (`npm run --silent mcp`): every read tool answers, amounts are
 *     decimal strings, no write tool without --allow-write;
 *   - HTTP /mcp: token shown once; a read token cannot write; a write token's
 *     propose writes nothing, confirm writes one batch with the baseline green,
 *     a re-proposal is flagged as a duplicate, undo restores every balance
 *     exactly; a backdated draft needs allow_history_change; a bill posts and
 *     unposts; single-use, expired and foreign drafts are refused;
 *   - 401 without a token or with a revoked one, 421 for a foreign Host, 403 for
 *     browser cross-site markers, 405 for GET.
 */
async function mcpAgents(home: string, env: NodeJS.ProcessEnv, base: string): Promise<void> {
  console.log('\n▸ MCP agent access');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const { open } = await import('../src/db.js');
  const { cashBalances } = await import('../src/networth.js');
  const { createToken } = await import('../src/mcp/tokens.js');
  const { listBills } = await import('../src/recurring.js');
  const { request } = await import('node:http');
  type Res = { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ type: string; text?: string }> };

  const READ_TOOLS: Array<[string, Record<string, unknown>]> = [
    ['net_worth', {}],
    ['list_accounts', { include_closed: true }],
    ['search_transactions', { limit: 20, type: 'expense' }],
    ['holdings', {}],
    ['spending_by_category', { from: `${new Date().getFullYear() - 1}-01-01`, to: `${new Date().getFullYear() - 1}-12-31` }],
    ['income', {}],
    ['recurring_due', { days: 60 }],
    ['cash_forecast', {}],
    ['ledger_health', {}],
    ['list_assertions', {}],
    ['list_categories', {}],
    ['list_payees', {}],
    ['structured_notes', {}],
    ['bonds', {}],
    ['allocation', {}],
  ];
  const WRITE_TOOLS = ['propose_entry', 'propose_entries', 'propose_bill_post', 'propose_trade', 'propose_dividend', 'propose_edit', 'propose_delete', 'confirm_draft', 'discard_draft', 'list_agent_batches', 'undo_batch'];
  // Money fields must be decimal strings (or null): never a JSON number.
  const MONEY = /^(amount|total|assets|liabilities|balance|cash|holdings_value|value_in_base|native|income|expense|net|contracted|projected|before|after|change|cost_basis|market_value|market_value_base|unrealised|top_up_needed|trigger_amount|balance_before|balance_after|amount_stored|to_amount_stored|to_amount|expected|actual|delta|extra|principal|principal_base|total_principal_base|loss_base|direct_base|linked_base|total_base|face|cost|annual_coupon|coupons_received|coupon_cap|coupon_min|coupon_max|coupon_likely|native_assets|native_liabilities|native_net|net_worth|net_worth_change|foreign_net|market_total|direct_base_known_part|total_base_known_part)$/;
  const shapeErrors = (v: unknown, path: string, out: string[]) => {
    if (typeof v === 'number' && !Number.isInteger(v)) out.push(`${path} is a float (${v})`);
    if (Array.isArray(v)) v.forEach((x, i) => shapeErrors(x, `${path}[${i}]`, out));
    else if (v && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        if (MONEY.test(k) && x !== null && typeof x !== 'object' && !(typeof x === 'string' && /^-?\d+\.\d{2}$/.test(x)))
          out.push(`${path}.${k} = ${JSON.stringify(x)} is not a decimal string`);
        shapeErrors(x, `${path}.${k}`, out);
      }
  };
  const call = async (c: InstanceType<typeof Client>, name: string, args: Record<string, unknown>): Promise<Res> =>
    (await c.callTool({ name, arguments: args })) as Res;
  const refused = async (c: InstanceType<typeof Client>, name: string, args: Record<string, unknown>, why: RegExp, what: string) => {
    let text = '';
    try {
      const r = await call(c, name, args);
      if (!r.isError) return fail(`${what}: ${name} was not refused`);
      text = (r.content ?? []).map((x) => x.text ?? '').join(' ');
    } catch (e) {
      text = e instanceof Error ? e.message : String(e);
    }
    if (!why.test(text)) fail(`${what}: ${name} refused for another reason: ${text.slice(0, 200)}`);
  };

  // --- stdio, read-only, against the demo ledger.
  const stdioEnv = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>;
  const ro = new Client({ name: 'check', version: '1' });
  await ro.connect(new StdioClientTransport({ command: 'npm', args: ['run', '--silent', 'mcp'], cwd: APP, env: stdioEnv, stderr: 'pipe' }));
  try {
    const names = (await ro.listTools()).tools.map((t) => t.name);
    for (const [n] of READ_TOOLS) if (!names.includes(n)) fail(`stdio: ${n} not listed`);
    if (names.some((n) => WRITE_TOOLS.includes(n))) fail('stdio without --allow-write lists write tools');
    for (const [n, a] of READ_TOOLS) {
      const r = await call(ro, n, a);
      if (r.isError || !r.structuredContent) {
        fail(`stdio ${n}: ${(r.content ?? []).map((x) => x.text).join(' ').slice(0, 200)}`);
        continue;
      }
      const errs: string[] = [];
      shapeErrors(r.structuredContent, n, errs);
      for (const e of errs.slice(0, 5)) fail(`stdio ${e}`);
      if (!r.content?.[0]?.text) fail(`stdio ${n}: no summary`);
    }
    const nw = (await call(ro, 'net_worth', {})).structuredContent!;
    if (nw.incomplete !== false || !/^\d+\.\d{2}$/.test(String(nw.total))) fail(`stdio net_worth: ${JSON.stringify(nw).slice(0, 200)}`);
    const st = (await call(ro, 'search_transactions', { limit: 5 })).structuredContent!;
    if ((st.transactions as unknown[]).length !== 5 || !st.next_cursor) fail('search_transactions paging');
    const st2 = (await call(ro, 'search_transactions', { limit: 5, cursor: st.next_cursor })).structuredContent!;
    if ((st2.offset as number) !== 5) fail('search_transactions cursor');
    const health = (await call(ro, 'ledger_health', {})).structuredContent!;
    if ((health.baseline as { status: string }).status !== 'ok') fail(`ledger_health baseline: ${JSON.stringify(health.baseline)}`);
    await refused(ro, 'propose_entry', { type: 'expense', account: '1', amount: '1' }, /not found|read-only|Tool/i, 'stdio read-only');
    if ((await ro.listPrompts()).prompts.length < 2) fail('stdio: prompts missing');
  } finally {
    await ro.close();
  }
  const rw = new Client({ name: 'check', version: '1' });
  await rw.connect(new StdioClientTransport({ command: 'npm', args: ['run', '--silent', 'mcp', '--', '--allow-write'], cwd: APP, env: stdioEnv, stderr: 'pipe' }));
  try {
    const names = (await rw.listTools()).tools.map((t) => t.name);
    for (const n of WRITE_TOOLS) if (!names.includes(n)) fail(`stdio --allow-write: ${n} not listed`);
  } finally {
    await rw.close();
  }
  ok(`stdio: ${READ_TOOLS.length} read tools, amounts as decimal strings, write tools only with --allow-write`);

  // --- HTTP: a write token through the page (shown once), a read token directly.
  const made = await fetch(base + '/agents/token/create', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ label: 'check write', scope: 'write' }) });
  const shown = made.headers.get('location') ?? '';
  const page1 = await (await fetch(base + shown)).text();
  const writeToken = /(fh_[A-Za-z0-9_-]{43})/.exec(page1)?.[1] ?? '';
  if (!writeToken || !shown.startsWith('/agents?created=')) fail(`token creation: ${made.status} ${shown}`);
  if ((await (await fetch(base + shown)).text()).includes(writeToken)) fail('the token was shown twice');
  const db = open();
  const readToken = createToken(db, 'check read', 'read');
  const otherToken = createToken(db, 'check other', 'write');
  const stored = db.prepare('SELECT token_hash FROM agent_tokens').all() as Array<{ token_hash: string }>;
  db.close();
  if (!readToken.ok || !otherToken.ok) return fail('createToken');
  if (stored.some((r) => r.token_hash.includes('fh_'))) fail('a token is stored in the clear');
  const httpClient = async (token: string) => {
    const c = new Client({ name: 'check', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return c;
  };

  const reader = await httpClient(readToken.token);
  try {
    const names = (await reader.listTools()).tools.map((t) => t.name);
    if (names.some((n) => WRITE_TOOLS.includes(n)) || !names.includes('net_worth')) fail(`read token tools: ${names}`);
    await refused(reader, 'propose_entry', { type: 'expense', account: '1', amount: '1' }, /not found|read-only|Tool/i, 'read token');
    if ((await call(reader, 'list_accounts', {})).isError) fail('read token cannot read');
  } finally {
    await reader.close();
  }

  // Investment tools: the same figures the 結構型商品, 債券 and 資產配置 pages show, row by row and with their signs,
  // and every gap (no price, no rate, no terms, no fixing) reported as incomplete rather than as a figure.
  {
    const D = await import('../src/decimal.js');
    const R = await import('../src/mcp/read.js');
    const money0 = (v: string) => D.format(D.parse(v), 0);
    /** `a` is `b` up to rounding: the figures compared here were each rounded before they were shown. */
    const near = (a: string, b: string, tolerance: string) => {
      const diff = D.parse(a) - D.parse(b);
      return (diff < 0n ? -diff : diff) <= D.parse(tolerance);
    };
    const pc1 = (v: string) => `${(Number(v) * 100).toFixed(1)}%`;
    const problems: string[] = [];
    const need = (cond: unknown, what: string) => {
      if (!cond) problems.push(what);
    };
    /** The HTML of one table row (or card) that contains `key`. */
    const rowOf = (html: string, key: string, open = '<tr', close = '</tr>') => {
      const at = html.indexOf(key);
      if (at < 0) return '';
      const from = html.lastIndexOf(open, at);
      const to = html.indexOf(close, at);
      return from < 0 || to < 0 ? '' : html.slice(from, to);
    };
    type Und = { symbol: string; priced: boolean; buffer_to_conversion: string | null };
    type Fcn = { code: string; status: string; principal: string; worst_underlying: string | null; buffer_to_conversion: string | null; underlyings: Und[] };
    type Cp = { coupon_min: string; coupon_max: string; coupon_likely: string | null; accruing_days: number; total_days: number; elapsed_days_without_fixing: number };
    type Ra = { code: string; account: { id: number }; current_period: Cp | null };
    type Sn = {
      incomplete: boolean;
      fcns: Fcn[];
      range_accruals: Ra[];
      range_accruals_missing_fixings: string[];
      stress_test: Array<{ shock: string; breached: string[]; loss_base: string }>;
      underlying_exposure: Array<{ symbol: string; direct_base: string | null; linked_base: string; total_base: string | null; linked_notes_without_rate: string[] }>;
      total_principal_base: string;
    };
    type Bond = { account: { id: number; name: string }; market_value: string | null; ytm: string | null; annual_coupon: string | null; coupon_rate: string | null; missing: string[]; next_12m_coupons: { total: string; payments: Array<{ amount: string }> } | null };
    type Bd = { incomplete: boolean; bonds: Bond[]; accounts_without_terms: Array<{ id: number }>; totals_by_currency: Array<{ currency: string; annual_coupon: string; market_value: string }> };
    type Al = {
      incomplete: boolean;
      unpriced: Array<{ security: string }>;
      assets: string;
      fx_sensitivity: { foreign_net: string; base_currency_rises: Array<{ rise: string; net_worth_change: string }> };
      top_positions: unknown[];
    };
    const inv = await httpClient(readToken.token);
    try {
      const sn = (await call(inv, 'structured_notes', {})).structuredContent as Sn;
      const sPage = await (await fetch(base + '/structured')).text();
      need(sn.fcns.length === 2 && sn.range_accruals.length === 1, `demo notes: ${sn.fcns.length} FCN, ${sn.range_accruals.length} range accrual`);
      need(sn.incomplete === false && sn.range_accruals_missing_fixings.length === 0, `structured_notes on the full demo is incomplete: ${JSON.stringify(sn.range_accruals_missing_fixings)}`);
      for (const n of sn.fcns) {
        need(n.status !== 'unpriced' && n.buffer_to_conversion !== null && n.worst_underlying, `${n.code}: status ${n.status}, buffer ${n.buffer_to_conversion}`);
        const card = rowOf(sPage, `<h2>${n.code}`, '<section', '</section>') || rowOf(sPage, n.code, '<section', '</section>');
        need(card.includes(money0(n.principal)), `${n.code} principal ${n.principal} not on its card`);
        for (const u of n.underlyings) {
          need(u.priced && u.buffer_to_conversion !== null, `${n.code} ${u.symbol} unpriced`);
          const row = rowOf(card, u.symbol);
          const b = Number(u.buffer_to_conversion);
          need(b > 0 ? row.includes(`可再跌 ${pc1(u.buffer_to_conversion!)}`) : row.includes('已跌破'), `${n.code} ${u.symbol} buffer ${u.buffer_to_conversion} vs its page row`);
        }
      }
      for (const st of sn.stress_test) {
        const label = st.shock === '0.00' ? '維持現價' : `${(Number(st.shock) * 100).toFixed(0)}%`;
        const row = rowOf(sPage, `">${label}</td>`);
        need(row, `stress row ${label} not found`);
        need(st.loss_base === '0.00' ? st.breached.length === 0 : row.includes(`−${money0(st.loss_base)}`), `stress ${st.shock}: ${st.loss_base} vs ${row.replace(/<[^>]+>/g, ' ').trim()}`);
        for (const code of st.breached) need(row.includes(code), `stress ${st.shock}: ${code} not breached on the page`);
      }
      need(sn.stress_test.some((st) => st.breached.length > 0), 'no stress row breaches anything: the comparison proves nothing');
      for (const e of sn.underlying_exposure) {
        need(e.total_base !== null && e.direct_base !== null, `exposure ${e.symbol} unknown on the full demo`);
        if (e.total_base) need(rowOf(sPage.slice(sPage.indexOf('標的合併曝險')), `${e.symbol}</span>`).includes(`<b>${money0(e.total_base)}</b>`), `exposure ${e.symbol} total ${e.total_base}`);
      }
      for (const r of sn.range_accruals) {
        const cp = r.current_period;
        need(cp && cp.coupon_likely !== null, `range accrual ${r.code}: ${JSON.stringify(cp)}`);
        if (!cp) continue;
        const aPage = await (await fetch(base + `/account?id=${r.account.id}`)).text();
        need(aPage.includes(`${money0(cp.coupon_min)}–${money0(cp.coupon_max)}`), `range accrual estimate ${money0(cp.coupon_min)}–${money0(cp.coupon_max)}`);
        need(aPage.includes(`${cp.accruing_days}<span class="hero-cur">/ ${cp.total_days}`), `range accrual days ${cp.accruing_days}/${cp.total_days}`);
      }

      const bd = (await call(inv, 'bonds', {})).structuredContent as Bd;
      const bPage = await (await fetch(base + '/bonds')).text();
      need(bd.bonds.length === 1 && bd.incomplete === false && bd.accounts_without_terms.length === 0, `demo bonds: ${JSON.stringify({ n: bd.bonds.length, incomplete: bd.incomplete })}`);
      for (const b of bd.bonds) {
        need(b.market_value && b.ytm && b.annual_coupon && b.next_12m_coupons, `bond ${b.account.name} has nulls on the full demo`);
        const row = rowOf(bPage, `/bonds/edit?account=${b.account.id}"`);
        if (b.market_value) need(row.includes(money0(b.market_value)), `bond ${b.account.name} market value ${b.market_value} vs its row`);
        if (b.ytm) need(row.includes(`${(Number(b.ytm) * 100).toFixed(2)}%`), `bond ytm ${b.ytm} vs its row`);
        if (b.next_12m_coupons && b.annual_coupon) need(b.next_12m_coupons.payments.length === 2 && b.next_12m_coupons.total === b.annual_coupon, `bond 12-month coupons ${JSON.stringify(b.next_12m_coupons)}`);
      }
      for (const t of bd.totals_by_currency) {
        const row = rowOf(bPage, `<b>${t.currency}</b>`);
        need(row.includes(money0(t.annual_coupon)) && row.includes(money0(t.market_value)), `bond totals ${t.currency} vs the 合計 row`);
      }

      const al = (await call(inv, 'allocation', { top: 5 })).structuredContent as Al;
      const aPage = await (await fetch(base + '/allocation')).text();
      need(al.incomplete === false && al.unpriced.length === 0, 'allocation incomplete on the full demo');
      const fn = D.parse(al.fx_sensitivity.foreign_net);
      need(fn > D.ZERO, `foreign net ${al.fx_sensitivity.foreign_net} should be positive on the demo`);
      for (const r of al.fx_sensitivity.base_currency_rises) {
        const expected = D.toString(-D.mul(fn, D.parse(r.rise)), 2);
        need(near(r.net_worth_change, expected, '0.01'), `fx rise ${r.rise}: ${r.net_worth_change}, expected ${expected} (signed)`);
      }
      // The page rounds the exact loss to whole units, the tool to cents: 0.5 apart at most, plus the cent's own rounding.
      const rises = al.fx_sensitivity.base_currency_rises;
      const shown = (new RegExp(Array(rises.length).fill('<b>(-?[\\d,]+)</b>').join(' / ')).exec(aPage) ?? []).slice(1).map((v) => v.replaceAll(',', ''));
      const shownNet = /外幣淨曝險 <b>(-?[\d,]+) /.exec(aPage)?.[1]?.replaceAll(',', '');
      need(shownNet !== undefined && near(shownNet, al.fx_sensitivity.foreign_net, '0.505'), `foreign net ${al.fx_sensitivity.foreign_net} vs ${shownNet} on /allocation`);
      need(rises.length > 0 && shown.length === rises.length && rises.every((r, i) => near(shown[i]!, D.toString(-D.parse(r.net_worth_change), 2), '0.505')),
        `fx sensitivity ${rises.map((r) => r.net_worth_change).join(' / ')} vs ${shown.join(' / ')} on /allocation`);
      need(al.top_positions.length === 5, `allocation top=5 gave ${al.top_positions.length}`);
    } finally {
      await inv.close();
    }

    // Gaps, each in a transaction rolled back afterwards (no cache, so nothing stale leaks out).
    const { open: openDb } = await import('../src/db.js');
    const ROLLBACK = new Error('rollback');
    const RK = await import('../src/risk.js');
    const prevNoCache = process.env.FENHAO_NO_CACHE;
    process.env.FENHAO_NO_CACHE = '1';
    const scenario = <T,>(what: string, fn: (db: ReturnType<typeof openDb>) => T): T | undefined => {
      const db = openDb();
      let out: T | undefined;
      try {
        db.transaction(() => {
          out = fn(db);
          throw ROLLBACK;
        })();
      } catch (e) {
        if (e !== ROLLBACK) problems.push(`${what}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        db.close();
      }
      return out;
    };
    try {
      // AI-01: one held security without a price (FX intact), then a currency without a rate.
      scenario('unpriced holding', (db) => {
        const before = R.allocation(db, {}).data as unknown as Al;
        const sid = (db.prepare("SELECT s.id FROM securities s JOIN trades tr ON tr.security_id = s.id WHERE s.currency = 'USD' GROUP BY s.id ORDER BY s.id LIMIT 1").get() as { id: number }).id;
        db.prepare('DELETE FROM security_prices WHERE security_id = ?').run(sid);
        const al = R.allocation(db, {});
        const d = al.data as unknown as Al;
        need(d.incomplete === true && d.unpriced.length >= 1 && /INCOMPLETE: \d+ holding/.test(al.summary), `unpriced holding not reported: ${al.summary}`);
        need(D.parse(d.assets) < D.parse(before.assets), 'unpriced holding: assets did not shrink (test proves nothing)');
      });
      scenario('no USD rate', (db) => {
        db.prepare("DELETE FROM fx_rates WHERE base = 'USD'").run();
        const d = R.allocation(db, {}).data as unknown as Al & { unconverted: string[] };
        need(d.incomplete === true && d.unconverted.includes('USD'), `no USD rate: ${JSON.stringify(d.unconverted)}`);
        const sn = R.structuredNotes(db).data as unknown as Sn;
        need(sn.incomplete === true && sn.underlying_exposure.every((e) => e.total_base === null && e.linked_notes_without_rate.length > 0), 'no USD rate: structured exposure still claims a total');
      });
      // AI-02: bond terms gone; coupon rate unknown; a real zero coupon.
      scenario('bond without terms', (db) => {
        db.prepare('DELETE FROM bond_coupon_steps').run();
        db.prepare('DELETE FROM bond_terms').run();
        const r = R.bonds(db);
        const d = r.data as unknown as Bd;
        need(d.incomplete === true && d.accounts_without_terms.length === 1 && /no terms yet/.test(r.summary), `bond without terms: ${r.summary}`);
      });
      scenario('bond coupon rate unknown', (db) => {
        db.prepare('UPDATE bond_terms SET coupon_rate = NULL').run();
        const d = R.bonds(db).data as unknown as Bd;
        const b = d.bonds[0]!;
        need(d.incomplete === true && b.annual_coupon === null && b.next_12m_coupons === null && b.missing.includes('coupon_rate'), `coupon rate unknown: ${JSON.stringify(b).slice(0, 300)}`);
      });
      scenario('zero-coupon bond', (db) => {
        db.prepare("UPDATE bond_terms SET coupon_rate = '0'").run();
        const d = R.bonds(db).data as unknown as Bd;
        const b = d.bonds[0]!;
        need(d.incomplete === false && b.annual_coupon === '0.00' && b.missing.length === 0 && b.next_12m_coupons !== null, `zero coupon: ${JSON.stringify(b).slice(0, 300)}`);
      });
      // AI-04: a payment of another kind under the bond's display name never counts as the bond's.
      scenario('same-name payment', (db) => {
        const before = (R.bonds(db).data as unknown as Bd).bonds[0]!;
        const bondName = before.account.name;
        const note = db.prepare("SELECT a.id FROM structured_products s JOIN accounts a ON a.id = s.account_id WHERE s.kind = 'fcn' LIMIT 1").get() as { id: number };
        db.prepare('UPDATE accounts SET name = ? WHERE id = ?').run(bondName, note.id);
        const after = (R.bonds(db).data as unknown as Bd).bonds[0]!;
        need(after.next_12m_coupons?.total === before.next_12m_coupons?.total, `same-name payment entered the bond: ${before.next_12m_coupons?.total} -> ${after.next_12m_coupons?.total}`);
      });
      // AI-03: no fixing at all, and a fixing gap inside the period.
      const raSeries = (db: ReturnType<typeof openDb>) =>
        (db.prepare("SELECT COALESCE(accrual_series, 'USD_SOFR_CMS_10Y') AS s FROM structured_products WHERE kind = 'range_accrual'").get() as { s: string }).s;
      scenario('no fixings', (db) => {
        db.prepare('DELETE FROM reference_rates WHERE series = ?').run(raSeries(db));
        const r = R.structuredNotes(db);
        const cp = (r.data as unknown as Sn).range_accruals[0]!.current_period!;
        need(cp.coupon_likely === null && (r.data as unknown as Sn).incomplete === true && /lack reference-rate fixings/.test(r.summary), `no fixings: likely ${cp.coupon_likely}, ${r.summary}`);
      });
      scenario('fixing gap', (db) => {
        const s = raSeries(db);
        const last = (db.prepare('SELECT MAX(date) AS d FROM reference_rates WHERE series = ?').get(s) as { d: string }).d;
        // A whole week, so five weekdays go missing whichever day it is run on.
        const cut = new Date(Date.parse(last) - 7 * 86400_000).toISOString().slice(0, 10);
        const pre = (R.structuredNotes(db).data as unknown as Sn).range_accruals[0]!.current_period!;
        db.prepare('DELETE FROM reference_rates WHERE series = ? AND date > ?').run(s, cut);
        const sn = R.structuredNotes(db).data as unknown as Sn;
        const cp = sn.range_accruals[0]!.current_period!;
        need(cp.elapsed_days_without_fixing >= 5 && cp.coupon_likely !== null && sn.range_accruals_missing_fixings.length === 1, `fixing gap: ${JSON.stringify(cp)}`);
        need(pre.elapsed_days_without_fixing === 0, `fixing gap: the full demo already lacked fixings (${pre.elapsed_days_without_fixing})`);
      });
      // AI-07: an FCN with one unpriced leg sits out every stress row; the rest is the fully priced subset's loss.
      const priceAt = (db: ReturnType<typeof openDb>, symbol: string, price: string) => {
        const sid = (db.prepare('SELECT id FROM securities WHERE quote_symbol = ?').get(symbol) as { id: number }).id;
        const day = ledgerToday();
        db.prepare('DELETE FROM security_prices WHERE security_id = ? AND date >= ?').run(sid, day);
        db.prepare("INSERT INTO security_prices (security_id, date, price, source) VALUES (?, ?, ?, 'check')").run(sid, day, price);
      };
      scenario('one unpriced leg', (db) => {
        const sid = (db.prepare("SELECT id FROM securities WHERE quote_symbol = 'DEMO-ORC'").get() as { id: number }).id;
        db.prepare('DELETE FROM security_prices WHERE security_id = ?').run(sid);
        const sn = R.structuredNotes(db).data as unknown as Sn & { stress_test_excluded: Array<{ code: string; reason: string }>; partly_priced_notes: string[] };
        need(sn.partly_priced_notes.includes('DEMO-FCN-B') && sn.stress_test_excluded.some((x) => x.code === 'DEMO-FCN-B' && x.reason === 'unpriced'), `unpriced leg: ${JSON.stringify(sn.stress_test_excluded)}`);
        const risk = RK.structuredRisk(db);
        for (const st of sn.stress_test) {
          need(!st.breached.includes('DEMO-FCN-B'), `unpriced leg: DEMO-FCN-B breached at ${st.shock}`);
          let expected = D.ZERO;
          for (const n of risk.notes.filter((x) => x.unpricedLegs.length === 0 && x.rate && x.worst?.ratio && x.product.conversion_level))
            expected += D.mul(RK.conversionLoss(n.principal, D.mul(n.worst!.ratio!, D.parse(String(1 + Number(st.shock)))), D.parse(n.product.conversion_level!)), n.rate!);
          need(st.loss_base === D.toString(expected, 2), `unpriced leg: loss at ${st.shock} ${st.loss_base}, fully priced subset ${D.toString(expected, 2)}`);
        }
        // Without the exclusion the remaining leg alone would breach B somewhere: the test bites.
        const smt = risk.notes.find((n) => n.product.code === 'DEMO-FCN-B')!.underlyings.find((u) => u.ratio !== null)!;
        need(D.mul(smt.ratio!, D.parse('0.6')) < D.parse('0.68'), 'unpriced leg: the remaining underlying would never breach, the test proves nothing');
      });
      // AI-09: exclusions go by account: a second note with B's code, fully priced, keeps every loss it had.
      type Ex = { accountId: number; code: string; reason: string };
      scenario('shared product code', (db) => {
        const sid = (db.prepare("SELECT id FROM securities WHERE quote_symbol = 'DEMO-ORC'").get() as { id: number }).id;
        db.prepare('DELETE FROM security_prices WHERE security_id = ?').run(sid);
        const before = R.structuredNotes(db).data as unknown as Sn & { stress_test_excluded: Ex[] };
        const bId = (db.prepare("SELECT account_id FROM structured_products WHERE code = 'DEMO-FCN-B'").get() as { account_id: number }).account_id;
        db.prepare("UPDATE structured_products SET code = 'DEMO-FCN-B' WHERE code = 'DEMO-FCN-A'").run();
        const after = R.structuredNotes(db).data as unknown as Sn & { stress_test_excluded: Ex[] };
        need(JSON.stringify(after.stress_test_excluded.map((x) => [x.accountId, x.reason])) === JSON.stringify([[bId, 'unpriced']]), `shared code: excluded ${JSON.stringify(after.stress_test_excluded)}`);
        need(after.stress_test.map((x) => x.loss_base).join() === before.stress_test.map((x) => x.loss_base).join(), `shared code: losses ${after.stress_test.map((x) => x.loss_base)} vs ${before.stress_test.map((x) => x.loss_base)}`);
        need(before.stress_test.some((x) => x.loss_base !== '0.00'), 'shared code: no loss to lose, the test proves nothing');
      });
      // AI-10: no conversion level is its own reason, with no false quote warning; principal and exposure unchanged.
      scenario('no conversion level', (db) => {
        const before = R.structuredNotes(db).data as unknown as Sn;
        db.prepare("UPDATE structured_products SET conversion_level = NULL WHERE code = 'DEMO-FCN-B'").run();
        const r = R.structuredNotes(db);
        const d = r.data as unknown as Sn & { stress_test_excluded: Ex[]; partly_priced_notes: string[]; notes_without_conversion_level: string[] };
        const b = d.fcns.find((n) => n.code === 'DEMO-FCN-B')!;
        need(d.stress_test_excluded.length === 1 && d.stress_test_excluded[0]!.reason === 'no_conversion_level', `no conversion level: excluded ${JSON.stringify(d.stress_test_excluded)}`);
        need(d.partly_priced_notes.length === 0 && !/without a price/.test(r.summary) && /no conversion level/.test(r.summary) && d.incomplete === true, `no conversion level: ${r.summary}`);
        need(b.status === 'no_conversion_level' && b.underlyings.every((u) => u.priced), `no conversion level: B ${b.status}`);
        need(d.total_principal_base === before.total_principal_base && JSON.stringify(d.underlying_exposure) === JSON.stringify(before.underlying_exposure), 'no conversion level: principal or exposure changed');
        need(!d.stress_test.some((x) => x.breached.includes('DEMO-FCN-B')), 'no conversion level: B still stressed');
      });
      // AI-11: an FCN whose terms list no underlying: excluded by account, incomplete, principal kept, not blamed on the conversion level.
      scenario('no underlyings', (db) => {
        const before = R.structuredNotes(db).data as unknown as Sn;
        const bId = (db.prepare("SELECT account_id FROM structured_products WHERE code = 'DEMO-FCN-B'").get() as { account_id: number }).account_id;
        db.prepare('DELETE FROM structured_underlyings WHERE account_id = ?').run(bId);
        const r = R.structuredNotes(db);
        const d = r.data as unknown as Sn & { stress_test_excluded: Ex[]; notes_without_conversion_level: string[]; notes_without_underlyings: Array<{ account_id: number }> };
        const b = d.fcns.find((n) => n.code === 'DEMO-FCN-B')!;
        need(b.status === 'no_underlyings' && d.incomplete === true && /list no underlyings/.test(r.summary), `no underlyings: ${b.status}, ${r.summary}`);
        need(JSON.stringify(d.stress_test_excluded.map((x) => [x.accountId, x.reason])) === JSON.stringify([[bId, 'no_underlyings']]), `no underlyings: excluded ${JSON.stringify(d.stress_test_excluded)}`);
        need(d.notes_without_conversion_level.length === 0 && d.notes_without_underlyings.length === 1 && d.notes_without_underlyings[0]!.account_id === bId, 'no underlyings: blamed on something else');
        need(d.total_principal_base === before.total_principal_base, 'no underlyings: principal changed');
        const risk = RK.structuredRisk(db);
        for (const st of d.stress_test) {
          let expected = D.ZERO;
          for (const n of risk.notes.filter((x) => x.underlyings.length && x.unpricedLegs.length === 0 && x.rate && x.worst?.ratio && x.product.conversion_level))
            expected += D.mul(RK.conversionLoss(n.principal, D.mul(n.worst!.ratio!, D.parse(String(1 + Number(st.shock)))), D.parse(n.product.conversion_level!)), n.rate!);
          need(st.loss_base === D.toString(expected, 2) && !st.breached.includes('DEMO-FCN-B'), `no underlyings: loss at ${st.shock} ${st.loss_base}, priced subset ${D.toString(expected, 2)}`);
        }
      });
      // AI-08: the breach wording, below, at and above the conversion price (initial 80 x 0.68 = 54.40).
      for (const [price, says] of [
        ['43.52', /DEMO-ORC is 20\.0% below its conversion price/],
        ['54.4', /DEMO-ORC is at its conversion price/],
        ['57.6', /DEMO-ORC can fall 5\.6% before reaching its conversion price/],
      ] as const)
        scenario(`DEMO-ORC at ${price}`, (db) => {
          priceAt(db, 'DEMO-ORC', price);
          const r = R.structuredNotes(db);
          const b = (r.data as unknown as { fcns: Array<{ code: string; below_conversion: string | null }> }).fcns.find((n) => n.code === 'DEMO-FCN-B')!;
          need(says.test(r.summary), `DEMO-ORC at ${price}: ${r.summary}`);
          need(price === '43.52' ? b.below_conversion === '0.200000' : b.below_conversion === null, `DEMO-ORC at ${price}: below_conversion ${b.below_conversion}`);
        });
      // AI-05: a net foreign liability turns the sign of every FX change.
      scenario('net foreign liability', (db) => {
        db.prepare("INSERT INTO accounts (name, currency, asset_class, initial_balance) VALUES ('Check USD loan', 'USD', 'loan', -100000000)").run();
        const d = R.allocation(db, {}).data as unknown as Al;
        const fn = D.parse(d.fx_sensitivity.foreign_net);
        need(fn < D.ZERO, `net foreign liability: foreign net ${d.fx_sensitivity.foreign_net}`);
        for (const r of d.fx_sensitivity.base_currency_rises)
          need(near(r.net_worth_change, D.toString(-D.mul(fn, D.parse(r.rise)), 2), '0.01') && D.parse(r.net_worth_change) > D.ZERO, `net liability rise ${r.rise}: ${r.net_worth_change}`);
      });
    } finally {
      if (prevNoCache === undefined) delete process.env.FENHAO_NO_CACHE;
      else process.env.FENHAO_NO_CACHE = prevNoCache;
    }
    for (const m of problems.slice(0, 12)) fail(`investment tools: ${m}`);
    if (!problems.length)
      ok('investment tools: FCN buffers, stress rows, exposure, range-accrual estimate, bond rows, totals and signed FX changes match their pages row by row; unpriced holdings, missing rates, bond terms and fixings are reported as incomplete, a zero coupon is not, and a same-name payment stays out of a bond');
  }

  const d0 = open();
  const acc = d0.prepare("SELECT id, name FROM accounts WHERE asset_class = 'cash' AND currency = 'TWD' AND is_closed = 0 ORDER BY id LIMIT 1").get() as { id: number; name: string };
  const acc2 = d0.prepare("SELECT id, name FROM accounts WHERE asset_class = 'cash' AND currency = 'TWD' AND is_closed = 0 AND id != ? ORDER BY id LIMIT 1").get(acc.id) as { id: number; name: string };
  const cat = (d0.prepare("SELECT full_name FROM categories WHERE hidden = 0 AND parent_id IS NOT NULL ORDER BY id LIMIT 1").get() as { full_name: string }).full_name;
  const baseAsOf = (d0.prepare("SELECT value FROM meta WHERE key = 'baseline_as_of'").get() as { value: string }).value;
  const bill = listBills(d0).find((b) => b.type === 'expense' && b.amount !== 0n) ?? listBills(d0)[0]!;
  d0.close();
  const snapshot = () => {
    const d = open();
    try {
      return {
        n: (d.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n,
        payees: (d.prepare('SELECT COUNT(*) AS n FROM payees').get() as { n: number }).n,
        balances: JSON.stringify([...cashBalances(d)].map(([k, v]) => [k, v.toString()])),
        nextDate: (d.prepare('SELECT next_date FROM bills WHERE id = ?').get(bill.id) as { next_date: string }).next_date,
      };
    } finally {
      d.close();
    }
  };

  const writer = await httpClient(writeToken);
  const other = await httpClient(otherToken.token);
  try {
    const before = snapshot();
    const entry = { type: 'expense', account: acc.name, amount: '123.45', date: ledgerToday(), category: cat, payee: 'Check MCP Payee', memo: 'mcp check' };
    const p1 = await call(writer, 'propose_entry', entry);
    const d1 = p1.structuredContent as { draft_id: string; written: boolean; entries: Array<{ amount_stored: string }>; balances: Array<{ balance_before: string; balance_after: string }> };
    if (p1.isError || !d1?.draft_id) return fail(`propose_entry: ${JSON.stringify(p1).slice(0, 300)}`);
    if (d1.written !== false || d1.entries[0]!.amount_stored !== '-123.45') fail(`propose preview: ${JSON.stringify(d1).slice(0, 300)}`);
    const delta = BigInt(d1.balances[0]!.balance_after.replace('.', '')) - BigInt(d1.balances[0]!.balance_before.replace('.', ''));
    if (delta !== -12345n) fail(`preview balance moves by ${delta}`);
    if (JSON.stringify(snapshot()) !== JSON.stringify(before)) fail('propose_entry changed the database');
    await refused(other, 'confirm_draft', { draft_id: d1.draft_id }, /no draft/, 'foreign token');
    const c1 = await call(writer, 'confirm_draft', { draft_id: d1.draft_id });
    const r1 = c1.structuredContent as { batch_id: number; transaction_ids: number[]; verify: { baseline: string } };
    if (c1.isError || !r1?.batch_id) return fail(`confirm_draft: ${JSON.stringify(c1).slice(0, 300)}`);
    if (r1.verify.baseline !== 'ok') fail(`confirm verify: ${JSON.stringify(r1.verify)}`);
    const d2 = open();
    const row = d2.prepare('SELECT amount, origin, import_batch FROM transactions WHERE id = ?').get(r1.transaction_ids[0]) as { amount: number; origin: string; import_batch: number };
    const kind = (d2.prepare('SELECT kind FROM import_batches WHERE id = ?').get(r1.batch_id) as { kind: string }).kind;
    d2.close();
    if (row.amount !== -12345 || row.origin !== 'app' || row.import_batch !== r1.batch_id || kind !== 'agent') fail(`confirmed row: ${JSON.stringify(row)} ${kind}`);
    if (snapshot().n !== before.n + 1) fail('confirm did not write exactly one row');
    await refused(writer, 'confirm_draft', { draft_id: d1.draft_id }, /already/, 'single use');

    const p2 = await call(writer, 'propose_entry', entry);
    const w2 = (p2.structuredContent as { warnings: string[]; draft_id: string }).warnings;
    if (!w2.some((w) => /possible duplicate of entry #/.test(w))) fail(`re-proposal not flagged as duplicate: ${w2}`);
    await call(writer, 'discard_draft', { draft_id: (p2.structuredContent as { draft_id: string }).draft_id });

    const u1 = await call(writer, 'undo_batch', { batch_id: r1.batch_id });
    if (u1.isError || (u1.structuredContent as { removed: number }).removed !== 1) fail(`undo_batch: ${JSON.stringify(u1).slice(0, 200)}`);
    const after = snapshot();
    if (after.n !== before.n || after.balances !== before.balances) fail('undo did not restore every balance exactly');
    await refused(writer, 'undo_batch', { batch_id: r1.batch_id }, /already undone/, 'undo twice');
    const lb = (await call(writer, 'list_agent_batches', {})).structuredContent as { batches: Array<{ batch_id: number; undone_at: string | null }> };
    if (!lb.batches.some((b) => b.batch_id === r1.batch_id && b.undone_at)) fail('list_agent_batches');

    // Several entries, one a transfer; refused entries name themselves; nothing invented.
    await refused(writer, 'propose_entry', { ...entry, category: 'No Such:Category' }, /找不到分類/, 'unknown category');
    await refused(writer, 'propose_entry', { ...entry, amount: '1.234' }, /two decimals/, 'three decimals');
    await refused(writer, 'propose_entry', { ...entry, currency: 'USD' }, /not USD/, 'currency check');
    const pm = await call(writer, 'propose_entries', {
      entries: [entry, { type: 'transfer', account: acc.name, to_account: acc2.name, amount: '50', memo: 'mcp check transfer' }],
    });
    const dm = pm.structuredContent as { draft_id: string; entries: Array<{ amount_stored: string; to_amount_stored: string | null }> };
    if (pm.isError || dm.entries[1]!.amount_stored !== '50.00' || dm.entries[1]!.to_amount_stored !== '50.00') fail(`propose_entries: ${JSON.stringify(pm).slice(0, 300)}`);
    const cm = await call(writer, 'confirm_draft', { draft_id: dm.draft_id });
    const rm = cm.structuredContent as { batch_id: number; transaction_ids: number[] };
    if (cm.isError || rm.transaction_ids.length !== 2) fail(`confirm two entries: ${JSON.stringify(cm).slice(0, 200)}`);
    await call(writer, 'undo_batch', { batch_id: rm.batch_id });
    if (snapshot().balances !== before.balances) fail('undo of a two-entry batch did not restore balances');

    // History: dated on the baseline day, so it needs allow_history_change and may only move its own account.
    const ph = await call(writer, 'propose_entry', { ...entry, date: baseAsOf, payee: undefined });
    const dh = ph.structuredContent as { draft_id: string; requires_allow_history_change: boolean };
    if (!dh?.requires_allow_history_change) fail('a backdated draft is not flagged');
    await refused(writer, 'confirm_draft', { draft_id: dh.draft_id }, /allow_history_change/, 'history without approval');
    const ch = await call(writer, 'confirm_draft', { draft_id: dh.draft_id, allow_history_change: true });
    const rh = ch.structuredContent as { batch_id: number; verify: { baseline: string; changed_by_this_write: string[] } };
    if (ch.isError || rh.verify.baseline !== 'changed' || rh.verify.changed_by_this_write.join() !== acc.name) fail(`history confirm: ${JSON.stringify(ch).slice(0, 300)}`);
    const uh = await call(writer, 'undo_batch', { batch_id: rh.batch_id });
    if ((uh.structuredContent as { verify: { baseline: string } }).verify.baseline !== 'ok') fail('undoing the backdated batch did not turn the baseline green');

    // A recurring bill: posted as the 過帳 button would, unposted by undo with next_date restored.
    const pb = await call(writer, 'propose_bill_post', { bill_id: bill.id, ...(bill.amount === 0n ? { amount: '100' } : {}) });
    const db2 = pb.structuredContent as { draft_id: string; legs: unknown[] };
    if (pb.isError || !db2.legs.length) fail(`propose_bill_post: ${JSON.stringify(pb).slice(0, 300)}`);
    if (snapshot().nextDate !== before.nextDate) fail('propose_bill_post moved next_date');
    const cb = await call(writer, 'confirm_draft', { draft_id: db2.draft_id, allow_history_change: true });
    const rb = cb.structuredContent as { batch_id: number; transaction_ids: number[] };
    if (cb.isError || rb.transaction_ids.length !== db2.legs.length || snapshot().nextDate === before.nextDate) fail(`bill confirm: ${JSON.stringify(cb).slice(0, 300)}`);
    await call(writer, 'undo_batch', { batch_id: rb.batch_id });
    const afterBill = snapshot();
    if (afterBill.nextDate !== before.nextDate || afterBill.balances !== before.balances) fail('undoing a bill post did not restore next_date and balances');

    // Expired.
    const pe = await call(writer, 'propose_entry', entry);
    const de = (pe.structuredContent as { draft_id: string }).draft_id;
    const d3 = open();
    d3.prepare("UPDATE agent_drafts SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(de);
    d3.close();
    await refused(writer, 'confirm_draft', { draft_id: de }, /expired/, 'expired draft');
    if (snapshot().n !== before.n) fail('the refused drafts wrote something');

    await mcpChanges(writer, call, refused);
  } finally {
    await writer.close();
    await other.close();
  }

  // --- the HTTP boundary.
  const raw = (headers: Record<string, string>, method = 'POST') =>
    new Promise<number>((resolve, reject) => {
      const u = new URL(base + '/mcp');
      const r = request({ host: u.hostname, port: u.port, path: '/mcp', method, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      r.on('error', reject);
      r.end(method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) : undefined);
    });
  const expect = async (want: number, headers: Record<string, string>, what: string, method = 'POST') => {
    const got = await raw(headers, method);
    if (got !== want) fail(`${what}: HTTP ${got}, want ${want}`);
  };
  await expect(401, {}, 'no token');
  await expect(401, { authorization: 'Bearer fh_wrong' }, 'unknown token');
  await expect(421, { host: 'evil.example', authorization: `Bearer ${readToken.token}` }, 'foreign Host');
  await expect(403, { origin: 'https://evil.example', authorization: `Bearer ${readToken.token}` }, 'cross-site Origin');
  await expect(403, { 'sec-fetch-site': 'cross-site', authorization: `Bearer ${readToken.token}` }, 'Sec-Fetch-Site cross-site');
  await expect(405, { authorization: `Bearer ${readToken.token}` }, 'GET', 'GET');
  await expect(200, { authorization: `Bearer ${readToken.token}` }, 'read token, raw tools/list');
  const d4 = open();
  const tid = (d4.prepare("SELECT id FROM agent_tokens WHERE label = 'check read'").get() as { id: number }).id;
  d4.close();
  const rv = await fetch(base + '/agents/token/revoke', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ id: String(tid) }) });
  if (!(rv.headers.get('location') ?? '').includes('revoked=1')) fail('revoke via the page');
  await expect(401, { authorization: `Bearer ${readToken.token}` }, 'revoked token');

  const d5 = open();
  const calls = d5.prepare('SELECT status, COUNT(*) AS n FROM agent_calls GROUP BY status').all() as Array<{ status: string; n: number }>;
  d5.close();
  if (!calls.some((c) => c.status === 'ok') || !calls.some((c) => c.status === 'refused')) fail(`agent_calls: ${JSON.stringify(calls)}`);
  const log = readFileSync(join(home, 'access.log'), 'utf8');
  if (log.includes(writeToken) || log.includes(readToken.token)) fail('a token reached access.log');
  const agents = await (await fetch(base + '/agents')).text();
  if (!agents.includes('check write') || !agents.includes('mcpServers')) fail('/agents page content');
  ok('HTTP: token once, scopes, propose/confirm/undo exact, history gate, bill post, refusals, 401/421/403/405');
}

type McpCall = (c: any, name: string, args: Record<string, unknown>) => Promise<{ isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ type: string; text?: string }> }>;

/**
 * propose_trade / propose_dividend / propose_edit / propose_delete over HTTP
 * with a write token, on the demo ledger. Each: propose changes nothing (a dump
 * of every ledger table is identical), confirm has the effect (trades rows,
 * balances, holdings, income attribution, adoption, deleted_imports, a bill's
 * schedule), undo puts every table back byte for byte. Plus the refusals:
 * selling more than held, an unknown security, an unmapped role, a stale
 * draft, history without approval, an undo over a later change.
 */
async function mcpChanges(writer: unknown, call: McpCall, refused: (c: any, name: string, args: Record<string, unknown>, why: RegExp, what: string) => Promise<void>): Promise<void> {
  const { open } = await import('../src/db.js');
  const { cashBalances, shareCounts } = await import('../src/networth.js');
  const D = await import('../src/decimal.js');
  const { listBills } = await import('../src/recurring.js');
  const TABLES = ['transactions', 'transaction_splits', 'trades', 'transaction_tags', 'deleted_imports', 'bills', 'payees', 'categories', 'category_roles'];
  const dump = () => {
    const d = open();
    try {
      return TABLES.map((t) => `${t}\n${JSON.stringify(d.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all())}`).join('\n');
    } finally {
      d.close();
    }
  };
  const q = <T,>(sql: string, ...a: unknown[]): T => {
    const d = open();
    try {
      return d.prepare(sql).get(...a) as T;
    } finally {
      d.close();
    }
  };
  const exec = (sql: string, ...a: unknown[]) => {
    const d = open();
    try {
      d.prepare(sql).run(...a);
    } finally {
      d.close();
    }
  };
  const held = (acc: number, sec: number) => {
    const d = open();
    try {
      return shareCounts(d).get(acc)?.get(sec) ?? D.ZERO;
    } finally {
      d.close();
    }
  };
  const cash = (acc: number) => {
    const d = open();
    try {
      return cashBalances(d).get(acc) ?? D.ZERO;
    } finally {
      d.close();
    }
  };
  type Data = Record<string, any>;
  const propose = async (tool: string, args: Record<string, unknown>, what: string): Promise<Data | null> => {
    const before = dump();
    const r = await call(writer, tool, args);
    if (r.isError || !r.structuredContent?.draft_id) {
      fail(`${what}: ${tool} ${(r.content ?? []).map((x) => x.text).join(' ').slice(0, 300)}`);
      return null;
    }
    if (dump() !== before) fail(`${what}: ${tool} changed the database`);
    return r.structuredContent as Data;
  };
  const confirm = async (draft: Data, what: string, extra: Record<string, unknown> = {}): Promise<Data | null> => {
    const r = await call(writer, 'confirm_draft', { draft_id: draft.draft_id, ...extra });
    if (r.isError) {
      fail(`${what}: confirm ${(r.content ?? []).map((x) => x.text).join(' ').slice(0, 300)}`);
      return null;
    }
    return r.structuredContent as Data;
  };
  const undo = async (batch: number, what: string) => {
    const r = await call(writer, 'undo_batch', { batch_id: batch });
    if (r.isError) fail(`${what}: undo ${(r.content ?? []).map((x) => x.text).join(' ').slice(0, 300)}`);
    return r.structuredContent as Data;
  };
  const today = ledgerToday();

  const twEquity = q<{ aid: number; sid: number; name: string }>(
    `SELECT t.account_id AS aid, tr.security_id AS sid, a.name FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
       JOIN accounts a ON a.id = t.account_id WHERE a.asset_class = 'equity' AND a.currency = 'TWD' AND tr.type = 'buy' ORDER BY t.account_id LIMIT 1`,
  );
  const sec = q<{ id: number; name: string }>('SELECT id, name FROM securities WHERE id = ?', twEquity.sid);
  const bank = q<{ id: number; name: string }>("SELECT id, name FROM accounts WHERE asset_class = 'cash' AND currency = 'TWD' AND is_closed = 0 ORDER BY id LIMIT 1");
  const usdBank = q<{ id: number; name: string }>("SELECT id, name FROM accounts WHERE asset_class = 'cash' AND currency = 'USD' ORDER BY id LIMIT 1");
  const bond = q<{ id: number; name: string }>("SELECT id, name FROM accounts WHERE asset_class = 'bond' ORDER BY id LIMIT 1");
  // The edit checks below need an expense after the baseline. The baseline is the
  // end of last month, so on the 1st (UTC) the demo has none yet: cut it the day
  // before the latest expense instead. Balances stay those of the ledger.
  const latestExpense = q<{ date: string }>(
    `SELECT MAX(t.date) AS date FROM transactions t JOIN transaction_splits s ON s.transaction_id = t.id
      WHERE t.type = 'expense' AND t.bill_id IS NULL AND t.from_bill IS NULL AND t.pair_id IS NULL`,
  ).date;
  if (latestExpense <= q<{ value: string }>("SELECT value FROM meta WHERE key = 'baseline_as_of'").value) {
    const { cutBaseline } = await import('../src/baseline.js');
    const d = open();
    try {
      cutBaseline(d, { asOf: new Date(Date.parse(latestExpense) - 86400_000).toISOString().slice(0, 10), note: 'check: no expense after the month-end baseline' });
    } finally {
      d.close();
    }
  }
  const start = dump();
  const heldBefore = held(twEquity.aid, sec.id);

  // --- buy with funding: trade row, funding leg, holdings up, bank down, container cash unchanged.
  const bankBefore = cash(bank.id);
  const accCashBefore = cash(twEquity.aid);
  const pb = await propose('propose_trade', { account: twEquity.name, security: sec.name, action: 'buy', quantity: '1000', price: '50.5', fee: '72', date: today, funding_account: bank.name }, 'buy');
  if (pb) {
    if (pb.holding.quantity_after !== D.toString(heldBefore + D.parse('1000')).replace(/\.?0+$/, '') || pb.funding_leg !== bank.name || pb.entries.length !== 2)
      fail(`buy preview: ${JSON.stringify(pb).slice(0, 400)}`);
    const c = await confirm(pb, 'buy');
    if (c) {
      const tr = q<{ type: string; quantity: string; price: string; commission: string; amount: number; pair_id: number }>(
        'SELECT tr.type, tr.quantity, tr.price, tr.commission, t.amount, t.pair_id FROM trades tr JOIN transactions t ON t.id = tr.transaction_id WHERE t.id = ?',
        c.transaction_ids[0],
      );
      if (!tr || tr.type !== 'buy' || tr.quantity !== '1000' || tr.amount !== -5057200 || tr.pair_id !== c.transaction_ids[0]) fail(`buy row: ${JSON.stringify(tr)}`);
      if (c.transaction_ids.length !== 2) fail(`buy wrote ${c.transaction_ids.length} rows, want trade + funding leg`);
      if (held(twEquity.aid, sec.id) !== heldBefore + D.parse('1000')) fail('buy did not move the holding');
      if (bankBefore - cash(bank.id) !== D.parse('50572')) fail(`buy moved the bank by ${D.toString(bankBefore - cash(bank.id))}`);
      if (cash(twEquity.aid) !== accCashBefore) fail('a funded buy left cash in the investment account');
      await undo(c.batch_id, 'buy');
      if (dump() !== start) fail('undoing a buy did not restore every table byte for byte');
    }
  }

  // --- the double-debit trap: money already moved in, so the funding leg is dropped.
  const tIn = await propose('propose_entry', { type: 'transfer', account: bank.name, to_account: twEquity.name, amount: '20000', date: today, memo: 'check: cash into the broker' }, 'transfer in');
  const cIn = tIn ? await confirm(tIn, 'transfer in') : null;
  const pd = await propose('propose_trade', { account: twEquity.name, security: sec.name, action: 'buy', quantity: '100', price: '100', date: today, funding_account: bank.name }, 'buy from held cash');
  if (pd) {
    if (pd.funding_leg !== null || pd.entries.length !== 1 || !(pd.warnings as string[]).some((w) => /NO funding transfer/.test(w))) fail(`held cash: funding leg not dropped: ${JSON.stringify(pd).slice(0, 400)}`);
    const pf = await propose('propose_trade', { account: twEquity.name, security: sec.name, action: 'buy', quantity: '100', price: '100', date: today, funding_account: bank.name, force_funding: true }, 'forced funding');
    if (pf && (pf.funding_leg !== bank.name || pf.entries.length !== 2)) fail('force_funding did not keep the funding leg');
    if (pf) await call(writer, 'discard_draft', { draft_id: pf.draft_id });
    const c = await confirm(pd, 'buy from held cash');
    if (c && c.transaction_ids.length !== 1) fail('buy from held cash wrote a funding leg');
    if (c) await undo(c.batch_id, 'buy from held cash');
  }
  if (cIn) await undo(cIn.batch_id, 'transfer in');
  if (dump() !== start) fail('undoing the held-cash buy and its transfer did not restore every table');

  // --- sell with proceeds to the bank; add_shares at zero cost.
  const ps = await propose('propose_trade', { account: twEquity.name, security: sec.id, action: 'sell', quantity: '10', price: '60', fee: '1', tax: '1.8', funding_account: bank.name, date: today }, 'sell');
  if (ps) {
    const c = await confirm(ps, 'sell');
    if (c) {
      const row = q<{ amount: number; commission: string }>('SELECT t.amount, tr.commission FROM transactions t JOIN trades tr ON tr.transaction_id = t.id WHERE t.id = ?', c.transaction_ids[0]);
      if (row.amount !== 59720 || D.parse(row.commission) !== D.parse('2.8')) fail(`sell row: ${JSON.stringify(row)}`);
      if (held(twEquity.aid, sec.id) !== heldBefore - D.parse('10')) fail('sell did not reduce the holding');
      await undo(c.batch_id, 'sell');
    }
  }
  const pa = await propose('propose_trade', { account: twEquity.name, security: sec.name, action: 'add_shares', quantity: '25', date: today }, 'add_shares');
  if (pa) {
    const c = await confirm(pa, 'add_shares');
    if (c) {
      const row = q<{ amount: number; type: string }>('SELECT t.amount, tr.type FROM transactions t JOIN trades tr ON tr.transaction_id = t.id WHERE t.id = ?', c.transaction_ids[0]);
      if (row.amount !== 0 || row.type !== 'add_shares' || held(twEquity.aid, sec.id) !== heldBefore + D.parse('25')) fail(`add_shares: ${JSON.stringify(row)}`);
      await undo(c.batch_id, 'add_shares');
    }
  }
  if (dump() !== start) fail('undoing sell and add_shares did not restore every table');

  await refused(writer, 'propose_trade', { account: twEquity.name, security: sec.name, action: 'sell', quantity: D.toString(heldBefore + D.parse('1')).replace(/\.?0+$/, ''), price: '1', date: today }, /insufficient shares/, 'oversell');
  await refused(writer, 'propose_trade', { account: twEquity.name, security: 'No Such Security Co', action: 'buy', quantity: '1', price: '1' }, /unknown security/, 'unknown security');
  await refused(writer, 'propose_trade', { account: bank.name, security: sec.name, action: 'buy', quantity: '1', price: '1' }, /investment account/, 'trade into a bank');
  await refused(writer, 'propose_trade', { account: twEquity.name, security: sec.name, action: 'buy', quantity: '1', price: '1', funding_account: usdBank.name }, /cross-currency/, 'funding across currencies');

  // --- dividend: income with a dividend trade, the fee, the sweep; counted as investment income.
  const incomeOf = async () => {
    const r = (await call(writer, 'income', {})).structuredContent as Data;
    return (r.received_12m.by_holding as Array<{ holding: string; total: string }>).find((h) => h.holding === sec.name || h.holding === twEquity.name)?.total ?? '0.00';
  };
  const inc0 = await incomeOf();
  const bank0 = cash(bank.id);
  const pv = await propose('propose_dividend', { kind: 'dividend', security: sec.name, gross: '1234', fee: '26', to_account: bank.name, date: today }, 'dividend');
  if (pv) {
    const c = await confirm(pv, 'dividend');
    if (c) {
      const kinds = (c.transaction_ids as number[]).map((id) => q<{ type: string }>('SELECT type FROM transactions WHERE id = ?', id).type).join();
      const dtr = q<{ n: number }>("SELECT COUNT(*) AS n FROM trades WHERE transaction_id = ? AND type = 'dividend'", c.transaction_ids[0]);
      if (kinds !== 'income,expense,transfer' || dtr.n !== 1) fail(`dividend rows: ${kinds}`);
      if (cash(bank.id) - bank0 !== D.parse('1208')) fail(`dividend reached the bank as ${D.toString(cash(bank.id) - bank0)}`);
      const inc1 = await incomeOf();
      if (D.parse(inc1) - D.parse(inc0) !== D.parse('1234')) fail(`dividend not attributed as investment income: ${inc0} -> ${inc1}`);
      await undo(c.batch_id, 'dividend');
      if ((await incomeOf()) !== inc0) fail('undoing the dividend did not restore income');
    }
  }
  // An unmapped role is refused with 未對應, never posted uncategorised.
  const roles = (() => {
    const d = open();
    try {
      return d.prepare("SELECT * FROM category_roles WHERE role = 'dividend'").all() as Array<Record<string, unknown>>;
    } finally {
      d.close();
    }
  })();
  exec("DELETE FROM category_roles WHERE role = 'dividend'");
  await refused(writer, 'propose_dividend', { kind: 'dividend', security: sec.name, gross: '100', to_account: bank.name }, /未對應/, 'unmapped dividend role');
  {
    const d = open();
    try {
      for (const r of roles) d.prepare(`INSERT INTO category_roles (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r) as never[]);
    } finally {
      d.close();
    }
  }
  // Coupon on the bond, into the USD bank.
  const far = new Date(Date.now() + 400 * 86_400_000).toISOString().slice(0, 10);
  const pc = await propose('propose_dividend', { kind: 'coupon', account: bond.name, gross: '225', fee: '0', to_account: usdBank.name, date: far, coupon_date: far }, 'coupon');
  if (pc) {
    const c = await confirm(pc, 'coupon');
    if (c) {
      if ((c.transaction_ids as number[]).length !== 2) fail(`coupon rows: ${c.transaction_ids}`);
      await undo(c.batch_id, 'coupon');
    }
  }
  await refused(writer, 'propose_dividend', { kind: 'coupon', account: bond.name, gross: '225', to_account: bank.name, date: far }, /pays in USD/, 'coupon into another currency');
  if (dump() !== start) fail('undoing dividend and coupon did not restore every table');

  // --- edit: amount, category, payee, memo; undo restores the old version exactly.
  const ex = q<{ id: number; amount: number; account_id: number }>(
    `SELECT t.id, t.amount, t.account_id FROM transactions t JOIN transaction_splits s ON s.transaction_id = t.id
      WHERE t.type = 'expense' AND t.bill_id IS NULL AND t.from_bill IS NULL AND t.pair_id IS NULL AND t.date > (SELECT value FROM meta WHERE key = 'baseline_as_of')
      ORDER BY t.date DESC, t.id DESC LIMIT 1`,
  );
  const otherCat = q<{ full_name: string }>("SELECT full_name FROM categories WHERE parent_id IS NOT NULL AND id != (SELECT category_id FROM transaction_splits WHERE transaction_id = ?) ORDER BY id LIMIT 1", ex.id).full_name;
  const payee = q<{ name: string }>('SELECT name FROM payees ORDER BY id LIMIT 1').name;
  const bal0 = cash(ex.account_id);
  const pe = await propose('propose_edit', { id: ex.id, amount: '4321.5', category: otherCat, payee, memo: 'check: edited by an agent' }, 'edit');
  if (pe) {
    if ((pe.before as unknown[]).length !== 1 || (pe.after as Array<{ amount_stored: string }>)[0]!.amount_stored !== '-4321.50') fail(`edit preview: ${JSON.stringify(pe).slice(0, 300)}`);
    const c = await confirm(pe, 'edit');
    if (c) {
      const row = q<{ amount: number; comment: string; cat: string }>('SELECT t.amount, t.comment, c.full_name AS cat FROM transactions t JOIN transaction_splits s ON s.transaction_id = t.id JOIN categories c ON c.id = s.category_id WHERE t.id = ?', ex.id);
      if (row.amount !== -432150 || row.cat !== otherCat || row.comment !== 'check: edited by an agent') fail(`edited row: ${JSON.stringify(row)}`);
      if (cash(ex.account_id) - bal0 !== D.fromMinor(-432150 - ex.amount)) fail('edit did not move the balance by the difference');
      // A later change blocks the undo instead of being overwritten.
      exec("UPDATE transactions SET comment = 'changed by hand' WHERE id = ?", ex.id);
      await refused(writer, 'undo_batch', { batch_id: c.batch_id }, /changed after this batch/, 'undo over a later edit');
      exec("UPDATE transactions SET comment = 'check: edited by an agent' WHERE id = ?", ex.id);
      await undo(c.batch_id, 'edit');
      if (dump() !== start) fail('undoing an edit did not restore every table byte for byte');
    }
  }
  // Stale: the row changed between propose and confirm.
  const ps2 = await propose('propose_edit', { id: ex.id, memo: 'check: stale' }, 'stale edit');
  if (ps2) {
    exec("UPDATE transactions SET comment = 'meanwhile' WHERE id = ?", ex.id);
    await refused(writer, 'confirm_draft', { draft_id: ps2.draft_id }, /changed since the proposal/, 'stale edit');
    exec('UPDATE transactions SET comment = ? WHERE id = ?', (JSON.parse(start.split('\n')[1]!) as Array<{ id: number; comment: string | null }>).find((r) => r.id === ex.id)!.comment, ex.id);
  }
  if (dump() !== start) fail('the stale-edit check left a change behind');

  // --- an imported row: edit adopts it, delete records deleted_imports; undo reverses both.
  exec("UPDATE transactions SET origin = 'acemoney', uid = 'check-imported-1' WHERE id = ?", ex.id);
  const imported = dump();
  const pi = await propose('propose_edit', { id: ex.id, memo: 'check: adopted' }, 'edit imported');
  if (pi) {
    if (!(pi.warnings as string[]).some((w) => /adopts it/.test(w))) fail('editing an imported row does not warn about adoption');
    const c = await confirm(pi, 'edit imported');
    if (c) {
      const r = q<{ origin: string; adopted: number; uid: string }>('SELECT origin, adopted, uid FROM transactions WHERE id = ?', ex.id);
      if (r.origin !== 'app' || r.adopted !== 1 || r.uid !== 'check-imported-1') fail(`edit did not adopt the imported row: ${JSON.stringify(r)}`);
      await undo(c.batch_id, 'edit imported');
      if (dump() !== imported) fail('undoing the adoption did not restore the imported row exactly');
    }
  }
  const pdl = await propose('propose_delete', { id: ex.id }, 'delete imported');
  if (pdl) {
    const c = await confirm(pdl, 'delete imported');
    if (c) {
      if (q<{ n: number }>('SELECT COUNT(*) AS n FROM transactions WHERE id = ?', ex.id).n !== 0) fail('delete did not delete');
      if (!q<{ uid: string } | undefined>("SELECT uid FROM deleted_imports WHERE uid = 'check-imported-1'")) fail('deleting an imported row did not record deleted_imports');
      await undo(c.batch_id, 'delete imported');
      if (q<{ n: number } | undefined>("SELECT COUNT(*) AS n FROM deleted_imports WHERE uid = 'check-imported-1'")!.n !== 0) fail('undo left the deleted_imports record');
      if (dump() !== imported) fail('undoing a delete did not bring the row back exactly (same id)');
    }
  }
  exec("UPDATE transactions SET origin = 'app', uid = NULL WHERE id = ?", ex.id);
  if (dump() !== start) fail('the imported-row checks left a change behind');

  // --- delete a posted bill (every leg, schedule back), undo (legs back, schedule forward).
  const bill = (() => {
    const d = open();
    try {
      const all = listBills(d);
      return all.find((b) => b.type === 'expense' && b.amount !== 0n) ?? all[0]!;
    } finally {
      d.close();
    }
  })();
  const pp = await propose('propose_bill_post', { bill_id: bill.id, ...(bill.amount === 0n ? { amount: '100' } : {}) }, 'bill post');
  const cp = pp ? await confirm(pp, 'bill post', { allow_history_change: true }) : null;
  if (cp) {
    const posted = dump();
    const nextAfterPost = q<{ next_date: string }>('SELECT next_date FROM bills WHERE id = ?', bill.id).next_date;
    const pdel = await propose('propose_delete', { id: cp.transaction_ids[0] }, 'delete a bill posting');
    if (pdel) {
      if ((pdel.deletes as unknown[]).length !== (cp.transaction_ids as number[]).length) fail('delete of a bill posting does not take every leg');
      const c = await confirm(pdel, 'delete a bill posting', { allow_history_change: true });
      if (c) {
        if (q<{ next_date: string }>('SELECT next_date FROM bills WHERE id = ?', bill.id).next_date === nextAfterPost) fail('deleting the posting did not move the schedule back');
        await undo(c.batch_id, 'delete a bill posting');
        if (dump() !== posted) fail('undoing the deleted posting did not restore legs and schedule exactly');
      }
    }
    await undo(cp.batch_id, 'bill post');
  }
  if (dump() !== start) fail('the bill-posting checks left a change behind');

  // --- history: an edit before the baseline needs allow_history_change.
  const old = q<{ id: number }>(
    `SELECT t.id FROM transactions t WHERE t.type = 'expense' AND t.bill_id IS NULL AND t.from_bill IS NULL AND t.pair_id IS NULL
       AND (SELECT COUNT(*) FROM transaction_splits s WHERE s.transaction_id = t.id) = 1
       AND t.date <= (SELECT value FROM meta WHERE key = 'baseline_as_of') ORDER BY t.date DESC LIMIT 1`,
  );
  const ph = await propose('propose_edit', { id: old.id, amount: '1.23' }, 'history edit');
  if (ph) {
    if (!ph.requires_allow_history_change) fail('an edit before the baseline is not flagged');
    await refused(writer, 'confirm_draft', { draft_id: ph.draft_id }, /allow_history_change/, 'history edit without approval');
    const c = await confirm(ph, 'history edit', { allow_history_change: true });
    if (c && (c.verify as Data).baseline !== 'changed') fail(`history edit verify: ${JSON.stringify(c.verify)}`);
    if (c) {
      const u = await undo(c.batch_id, 'history edit');
      if ((u.verify as Data).baseline !== 'ok') fail('undoing the history edit did not turn the baseline green');
    }
  }
  await refused(writer, 'propose_edit', { id: 999_999_999, memo: 'x' }, /no entry/, 'edit of a missing entry');
  if (dump() !== start) fail('after every propose/confirm/undo the ledger is not byte for byte what it was');
  ok('agent trades (buy/sell/add_shares, funding leg and the held-cash trap), dividend and coupon, edit and delete (adoption, deleted_imports, bill schedule): propose writes nothing, undo restores every table byte for byte; refusals for oversell, unknown security, unmapped role, stale draft, history, undo over a later change');
}

/**
 * Category roles and ledger health.
 *
 *   - the starter tree carries every role it names, and the demo needs no role
 *     it lacks; the demo is all green on the health page;
 *   - migration 4 maps a schema-3 ledger's legacy names to the same roles the
 *     old literal matching implied (prefix subtrees, exact names, leaf names,
 *     data-driven drawdowns) and flags its 銀行… accounts as deposits;
 *   - an AceMoney import gives roles to the categories it adds, and only those;
 *   - a feature whose role is unmapped says 未對應 instead of computing zero;
 *   - a failing balance assertion turns verify red, shows on /health with the
 *     gap and a link to the rows, and clears when deleted.
 */
async function rolesAndHealth(home: string, env: NodeJS.ProcessEnv, base: string): Promise<void> {
  console.log('\n▸ category roles and ledger health');
  const { open } = await import('../src/db.js');
  const M = await import('../src/migrations.js');
  const R = await import('../src/roles.js');
  const { CATEGORY_TREE, initDatabase } = await import('../src/init.js');
  const { ledgerHealth } = await import('../src/health.js');
  const { postDividend } = await import('../src/dividends.js');
  const { postCoupon } = await import('../src/coupons.js');
  const { listBills, postBill } = await import('../src/recurring.js');
  const { taxPage } = await import('../src/web/pages5.js');
  const { incomePage } = await import('../src/web/pages.js');
  const { checkAssertions } = await import('../src/assertions.js');
  const { mkdirSync } = await import('node:fs');
  const dir = join(home, 'roles');
  mkdirSync(dir, { recursive: true });

  // --- vocabulary and the starter tree.
  const starter = new Set(CATEGORY_TREE.flatMap(([p, kids]) => [p, ...kids.map((k) => `${p}:${k}`)]));
  for (const [full] of R.STARTER_ROLES) if (!starter.has(full)) fail(`STARTER_ROLES names ${full}, which the starter tree lacks`);
  if (new Set(R.ROLES.map((r) => r.key)).size !== R.ROLES.length) fail('duplicate role keys');
  for (const r of R.ROLES) if (!r.label || !r.explain || !r.usedBy.length) fail(`role ${r.key} lacks a label, explanation or usedBy`);

  // --- the demo: every needed role mapped, every check green.
  {
    const db = open();
    try {
      const un = R.unmappedRoles(db);
      if (un.length) fail(`demo: unmapped roles ${un.map((r) => r.key)}`);
      const h = ledgerHealth(db);
      const notOk = h.items.filter((i) => i.status !== 'ok');
      if (notOk.length) fail(`demo health not all green: ${notOk.map((i) => `${i.key}=${i.status} ${i.summary}`).join('; ')}`);
      if (h.assertions.checked < 3 || h.assertions.failing.length) fail(`demo assertions: ${h.assertions.checked} checked, ${h.assertions.failing.length} failing`);
    } finally {
      db.close();
    }
  }

  // --- migration 4 on a schema-3 ledger with AceMoney-era names.
  {
    const p = join(dir, 'legacy.sqlite');
    const v3 = open(p, { migrations: M.MIGRATIONS.slice(0, 3) });
    v3.exec(`
      INSERT INTO currencies (code, name, minor_units) VALUES ('TWD', 'TWD', 2);
      INSERT INTO asset_classes (code, name, kind, sort) VALUES ('cash', '現金', 'asset', 1), ('loan', '貸款', 'liability', 2);
      INSERT INTO accounts (id, name, currency, asset_class) VALUES (1, '銀行_範例', 'TWD', 'cash'), (2, '現金_錢包', 'TWD', 'cash'), (3, '房貸', 'TWD', 'loan');
      INSERT INTO categories (id, name, full_name, parent_id) VALUES
        (10, '工資與薪水', '工資與薪水', NULL), (11, '獎金', '工資與薪水:獎金', 10), (12, '出差', '工資與薪水:出差', 10),
        (20, '投資收入', '投資收入', NULL), (21, '紅利,股息', '投資收入:紅利,股息', 20), (22, '債卷', '投資收入:債卷', 20),
        (23, '利息', '投資收入:利息', 20), (24, '股票', '投資收入:股票', 20), (25, '其他', '投資收入:其他', 20),
        (30, '房子', '房子', NULL), (31, '貸款利息', '房子:貸款利息', 30), (32, '貸款本金', '房子:貸款本金', 30),
        (33, '增貸', '房子:增貸', 30), (34, '租金收入', '房子:租金收入', 30), (35, '房貸本金', '房子:房貸本金', 30),
        (40, '出差', '出差', NULL), (41, '機票', '出差:機票', 40), (42, 'Hotel', '出差:Hotel', 40), (43, '交通', '出差:交通', 40),
        (50, '銀行手續費', '銀行手續費', NULL), (51, '證卷交易手續費', '銀行手續費:證卷交易手續費', 50);
      INSERT INTO transactions (id, date, type, amount, account_id) VALUES (100, '2020-01-01', 'income', 500000000, 1), (101, '2020-02-01', 'income', 480000, 1);
      INSERT INTO transaction_splits (transaction_id, category_id, amount) VALUES (100, 33, 500000000), (101, 34, 480000);
    `);
    v3.close();
    const db = open(p);
    try {
      if (M.userVersion(db) !== M.SCHEMA_VERSION) fail('legacy fixture not migrated');
      const got = new Map<string, string[]>();
      for (const a of R.roleAssignments(db)) got.set(a.role, [...(got.get(a.role) ?? []), `${a.fullName}${a.subtree ? '/*' : ''}`]);
      const want: Record<string, string[]> = {
        salary: ['工資與薪水/*'],
        investment_income: ['投資收入/*'],
        dividend: ['投資收入:紅利,股息'],
        bond_coupon: ['投資收入:債卷'],
        trading_income: ['投資收入:股票'],
        bank_interest: ['投資收入:利息'],
        investment_fee: ['銀行手續費:證卷交易手續費'],
        reimbursement: ['工資與薪水:出差'],
        reimbursable: ['出差:機票', '出差:Hotel'],
        mortgage_interest: ['房子:貸款利息'],
        mortgage_principal: ['房子:貸款本金', '房子:房貸本金'],
        loan_drawdown: ['房子:增貸'],
      };
      for (const [role, list] of Object.entries(want))
        if (JSON.stringify(got.get(role) ?? []) !== JSON.stringify(list)) fail(`migration 4 ${role}: ${JSON.stringify(got.get(role))}, want ${JSON.stringify(list)}`);
      for (const role of got.keys()) if (!(role in want)) fail(`migration 4 assigned unexpected role ${role}`);
      const salary = R.roleCategoryIds(db, 'salary');
      if (![10, 11, 12].every((id) => salary.has(id)) || salary.size !== 3) fail(`salary subtree: ${[...salary]}`);
      if (R.postingCategory(db, 'mortgage_principal')?.id !== 32) fail('mortgage principal posts to the leaf-name match first');
      const dep = db.prepare('SELECT id FROM accounts WHERE deposit = 1').all() as Array<{ id: number }>;
      if (dep.length !== 1 || dep[0]!.id !== 1) fail(`deposit flags: ${JSON.stringify(dep)}`);
    } finally {
      db.close();
    }
  }

  // --- the import gives roles to the categories it adds, only those.
  {
    const p = join(dir, 'import.sqlite');
    const db = open(p);
    try {
      initDatabase(db);
      const before = R.roleAssignments(db).length;
      db.exec(`INSERT INTO categories (id, name, full_name, parent_id) VALUES
        (7001, '債卷', '投資收入:債卷', (SELECT id FROM categories WHERE full_name = '投資收入')),
        (7002, '津貼', '工資與薪水:津貼', (SELECT id FROM categories WHERE full_name = '工資與薪水')),
        (7003, '旅費', '雜項:旅費', NULL)`);
      db.prepare("DELETE FROM category_roles WHERE role = 'dividend'").run();
      const n = R.applyImportRoles(db, new Set([7001, 7002, 7003]));
      const roles = R.roleAssignments(db);
      if (n !== 1 || roles.length !== before) fail(`import roles: ${n} added, ${roles.length} rows (had ${before}, one removed)`);
      if (!roles.some((r) => r.role === 'bond_coupon' && r.categoryId === 7001)) fail('imported 投資收入:債卷 did not get bond_coupon');
      if (R.postingCategory(db, 'bond_coupon')?.fullName !== '投資收入:債券') fail('the starter category stays the posting target');
      if (roles.some((r) => r.role === 'dividend')) fail('the import put back a role removed from an existing category');
      if (!R.roleCategoryIds(db, 'salary').has(7002)) fail('a new child of the salary root is not salary');
    } finally {
      db.close();
    }
  }

  // --- unmapped roles: on a copy of the demo, every feature says 未對應.
  {
    const p = join(dir, 'unmapped.sqlite');
    const src = open();
    src.exec(`VACUUM INTO '${p.replace(/'/g, "''")}'`);
    src.close();
    const db = open(p);
    try {
      db.exec("DELETE FROM category_roles WHERE role IN ('dividend', 'bond_coupon', 'structured_coupon', 'insurance_payout', 'salary', 'mortgage_principal')");
      const un = R.unmappedRoles(db).map((r) => r.key).sort();
      if (JSON.stringify(un) !== JSON.stringify(['bond_coupon', 'dividend', 'insurance_payout', 'mortgage_principal', 'salary', 'structured_coupon']))
        fail(`unmapped roles: ${un}`);
      const sec = db.prepare("SELECT id FROM securities WHERE name = 'Demo Island 50 ETF'").get() as { id: number };
      const bank = db.prepare("SELECT id FROM accounts WHERE name = 'Bank A 活存'").get() as { id: number };
      const usd = db.prepare("SELECT id FROM accounts WHERE name = 'Bank A 外幣 USD'").get() as { id: number };
      const bond = db.prepare("SELECT id FROM accounts WHERE asset_class = 'bond'").get() as { id: number };
      const n0 = (db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n;
      const d = postDividend(db, { securityId: sec.id, exDate: '2031-01-01', date: '2031-01-20', gross: '100', fee: '0', toAccountId: bank.id, bonusShares: '' });
      if (d.ok || !/未對應.*股利/.test(d.error ?? '')) fail(`postDividend without a dividend role: ${JSON.stringify(d)}`);
      const c = postCoupon(db, { accountId: bond.id, couponDate: '2031-03-15', date: '2031-03-19', gross: '10', fee: '0', toAccountId: usd.id });
      if (c.ok || !/未對應.*債券票息/.test(c.error ?? '')) fail(`postCoupon without a coupon role: ${JSON.stringify(c)}`);
      const mortgage = listBills(db).find((b) => b.toAssetClass === 'loan');
      if (mortgage) {
        const m = postBill(db, mortgage.id);
        if (m.ok || !/未對應.*房貸本金/.test(m.error ?? '')) fail(`mortgage posting without a principal role: ${JSON.stringify(m)}`);
      } else fail('demo has no mortgage bill');
      if ((db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n !== n0) fail('a refused posting wrote rows');
      if (!/未對應/.test(taxPage(db, new URLSearchParams()))) fail('tax page without a salary role does not say 未對應');
      if (!/未對應/.test(incomePage(db))) fail('income page without distribution roles does not say 未對應');
      const h = ledgerHealth(db);
      if (h.items.find((i) => i.key === 'roles')?.status !== 'fail') fail('health does not flag unmapped roles');
    } finally {
      db.close();
    }
  }

  // --- roles page and its forms (on the demo, restored afterwards).
  const post = (path: string, body: Record<string, string>) =>
    fetch(base + path, { method: 'POST', redirect: 'manual', body: new URLSearchParams(body) });
  {
    const page = await (await fetch(base + '/roles')).text();
    for (const r of R.ROLES) if (!page.includes(`id="${r.key}"`)) fail(`/roles lacks a section for ${r.key}`);
    const db = open();
    const extra = db.prepare("SELECT id, full_name FROM categories WHERE full_name = '其他收入:禮金'").get() as { id: number; full_name: string };
    db.close();
    const a = await post('/roles/assign', { role: 'dividend', category: extra.full_name });
    if (!(a.headers.get('location') ?? '').startsWith('/roles#dividend')) fail(`assign: ${a.headers.get('location')}`);
    const bad = await post('/roles/assign', { role: 'dividend', category: '沒有這個:分類' });
    if (!(bad.headers.get('location') ?? '').includes('error=')) fail('assigning an unknown category was not refused');
    await post('/roles/posting', { role: 'dividend', categoryId: String(extra.id) });
    const db2 = open();
    const target = R.postingCategory(db2, 'dividend')?.id;
    db2.close();
    if (target !== extra.id) fail('posting target not moved');
    await post('/roles/remove', { role: 'dividend', categoryId: String(extra.id) });
    const db3 = open();
    const back = R.postingCategory(db3, 'dividend')?.fullName;
    db3.close();
    if (back !== '投資收入:紅利,股息') fail(`posting target after removal: ${back}`);
  }

  // --- a failing assertion: verify red, /health shows the gap, delete clears it.
  {
    const db = open();
    const acct = db.prepare("SELECT id, name FROM accounts WHERE name = 'Bank A 活存'").get() as { id: number; name: string };
    db.close();
    const on = '2025-06-30';
    const r = await post('/assertion/save', { accountId: String(acct.id), date: on, balance: '1', source: 'check', back: `/account?id=${acct.id}#assert` });
    const loc = r.headers.get('location') ?? '';
    const id = /asserted=(\d+)/.exec(loc)?.[1];
    if (!id) fail(`assertion save: ${loc}`);
    const acc = await (await fetch(base + loc)).text();
    if (!/帳本是 [\d,.-]+，差/.test(visibleText(acc))) fail('the account page does not report the new assertion as failing');
    const refusedSave = await post('/assertion/save', { accountId: String(acct.id), date: '2025-13-01', balance: 'abc', back: '/health' });
    if (!(refusedSave.headers.get('location') ?? '').includes('assertError=')) fail('an invalid assertion was not refused');
    const health = visibleText(await (await fetch(base + '/health')).text());
    if (!health.includes('1 筆對不上') || !health.includes('查這段交易')) fail('/health does not show the failing assertion');
    const db2 = open();
    const s = checkAssertions(db2);
    db2.close();
    const f = s.failing.find((x) => String(x.id) === id);
    if (!f || f.expected !== 1_000_000_000n || f.delta !== f.actual - f.expected) fail('assertion arithmetic');
    const v = spawnSync(join(APP, 'node_modules/.bin/tsx'), ['src/cli.ts', 'verify'], { cwd: APP, env, encoding: 'utf8' });
    const red = String(v.stdout ?? '');
    if (v.status === 0 || !/餘額核對（對帳單）：\d+ 筆相符，1 筆不符/.test(red))
      fail(`verify with a failing assertion did not exit non-zero with it (status ${v.status}): ${red.slice(0, 300)}`);
    await post('/assertion/delete', { id: id ?? '0', back: '/health' });
    const db3 = open();
    const after = checkAssertions(db3);
    db3.close();
    if (after.failing.length) fail('assertion delete');
  }
  ok('roles: starter tree, migration 4 legacy mapping, import, 未對應 everywhere, roles page; assertions: verify red, /health gap, delete');
}

/**
 * Structured note and manual price editors over HTTP, on the demo ledger: the
 * example note typed into the form (with the same balance and prices) gives the
 * same engine output as the seed-file path; refusals re-display the input; a
 * manual price becomes the latest mark and its deletion restores the old one.
 * Everything made here is removed again, so later checks see the demo as built.
 */
async function structuredAndPriceForms(base: string, refs: SeedRefs): Promise<void> {
  console.log('\n▸ configuration: structured notes and manual prices');
  const { open } = await import('../src/db.js');
  const { saveAccount, deleteAccount } = await import('../src/accounts.js');
  const { addEntry, deleteEntry } = await import('../src/entry.js');
  const R = await import('../src/risk.js');
  const S = await import('../src/structured.js');
  const MP = await import('../src/manual-prices.js');
  const { asPercent, minorField } = await import('../src/edits.js');
  const { latestPrices } = await import('../src/networth.js');
  const post = (path: string, fields: Record<string, string | string[]>) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
    return fetch(base + path, { method: 'POST', redirect: 'manual', body });
  };
  const withDb = <T,>(fn: (db: import('../src/db.js').DB) => T): T => {
    const db = open();
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  // ---- structured: the seed's note re-entered through the form.
  const f0 = failures;
  const acc = withDb((db) => saveAccount(db, { name: 'Note_EX01 (check)', currency: 'USD', assetClass: 'structured' }));
  if (!acc.ok || !acc.id) return fail(`structured account: ${acc.error}`);
  const id = acc.id;
  const p = refs.note.product;
  const fields: Record<string, string | string[]> = {
    accountId: String(id), code: p.code, name: p.name, kind: p.kind, issuer: p.issuer ?? '', guarantor: p.guarantor ?? '',
    distributor: p.distributor ?? '', isin: p.isin ?? '', currency: p.currency, notional: minorField(p.notional),
    unitSize: minorField(p.unit_size), couponRate: asPercent(p.coupon_rate), couponFrequency: String(p.coupon_frequency ?? ''),
    couponCondition: p.coupon_condition ?? '', accrualSeries: p.accrual_series ?? '', accrualStrike: asPercent(p.accrual_strike),
    observationStart: p.observation_start ?? '', conversionLevel: asPercent(p.conversion_level), knockoutLevel: asPercent(p.knockout_level),
    knockoutObservation: p.knockout_observation ?? '', underlyingsText: p.underlyings ?? '', tradeDate: p.trade_date ?? '',
    issueDate: p.issue_date ?? '', maturityDate: p.maturity_date ?? '', firstCouponDate: p.first_coupon_date ?? '',
    riskRating: String(p.risk_rating ?? ''), sourceDocument: p.source_document ?? '', note: p.note ?? '',
    ...(p.coupon_conditional ? { couponConditional: '1' } : {}), ...(p.principal_protected ? { principalProtected: '1' } : {}),
    uName: [...refs.note.legs.map((u) => u.name), ''], uSymbol: [...refs.note.legs.map((u) => u.symbol), ''],
    uInitial: [...refs.note.legs.map((u) => u.initial_price ?? ''), ''], uDate: [...refs.note.legs.map((u) => u.initial_date ?? ''), ''],
    uSource: [...refs.note.legs.map((u) => u.initial_source ?? ''), ''],
  };
  const bad = await post('/structured/save', { ...fields, conversionLevel: '' });
  const badHtml = await bad.text();
  if (bad.status !== 422 || !badHtml.includes('轉換價') || !badHtml.includes(`value="${p.name}"`)) fail(`/structured/save refusal: HTTP ${bad.status}`);
  if (withDb((db) => S.structuredProduct(db, id))) fail('a refused structured note was written');
  const made = await post('/structured/save', fields);
  if (made.status !== 303 || !/\/structured\/edit\?account=\d+&saved=1/.test(made.headers.get('location') ?? '')) fail(`/structured/save: HTTP ${made.status}`);
  withDb((db) => noteFixture(db, id, addEntry));
  const stored = withDb((db) => S.structuredProduct(db, id))!;
  const { legs, ...product } = stored;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(normalTerms({ ...product, account_id: 0 }), normalTerms({ ...refs.note.product, account_id: 0 }))) fail(`structured terms through the form differ:\n${JSON.stringify(product)}\n${JSON.stringify(refs.note.product)}`);
  if (!same(legs, refs.note.legs)) fail(`structured underlyings through the form differ: ${JSON.stringify(legs)}`);
  const risk = withDb((db) => noteRiskJson(db, R, id));
  const refRisk = refs.note.risk;
  if (risk === 'null' || risk !== refRisk) fail(`structured risk through the form ${risk}\n vs seed path ${refRisk}`);
  const page = await (await fetch(`${base}/structured/edit?account=${id}`)).text();
  if (!page.includes('缺期初價或報價') || !page.includes('EXA')) fail('/structured/edit does not show the computed status');
  if (!(await (await fetch(`${base}/structured`)).text()).includes(p.code)) fail('/structured does not list the note made in the form');
  const del = await post('/structured/delete', { accountId: String(id) });
  if (del.status !== 303 || withDb((db) => S.structuredProduct(db, id))) fail('/structured/delete');
  if (!(await (await fetch(`${base}/structured`)).text()).includes('還沒有條款的結構型商品帳戶')) fail('/structured does not offer to fill in the missing terms');
  withDb((db) => {
    const tx = db.prepare('SELECT id FROM transactions WHERE account_id = ?').all(id) as Array<{ id: number }>;
    for (const t of tx) deleteEntry(db, t.id);
    db.prepare("DELETE FROM security_prices WHERE security_id IN (SELECT id FROM securities WHERE quote_symbol IN ('EXA', 'EXB'))").run();
    db.prepare("DELETE FROM securities WHERE quote_symbol IN ('EXA', 'EXB')").run();
    db.prepare("DELETE FROM seed_adopted WHERE module = 'structured' AND entity_id = ?").run(id);
    if (!deleteAccount(db, id).ok) fail('the structured account could not be deleted after its terms');
  });
  if (failures === f0) ok('structured: refused (422, input kept), the example note through the form = seed path (terms, underlyings, computed risk), deleted');

  // ---- manual prices: the demo's manual fund.
  const fund = withDb((db) => db.prepare("SELECT id FROM securities WHERE quote_source = 'manual' ORDER BY id LIMIT 1").get() as { id: number } | undefined);
  if (!fund) return fail('demo ledger has no manual-quote security');
  const today = ledgerToday();
  const before = withDb((db) => latestPrices(db, today).get(fund.id));
  const original = withDb((db) => db.prepare('SELECT * FROM security_prices WHERE security_id = ? ORDER BY date DESC LIMIT 1').get(fund.id) as Record<string, unknown>);
  const badP = await post('/prices/save', { securityId: String(fund.id), date: '2999-01-01', price: '12.5', source: 'kept' });
  const badPHtml = await badP.text();
  if (badP.status !== 422 || !badPHtml.includes('未來') || !badPHtml.includes('value="kept"')) fail(`/prices/save refusal: HTTP ${badP.status}`);
  const savedP = await post('/prices/save', { securityId: String(fund.id), date: String(original.date), price: '99.125', source: 'Statement (check)' });
  const after = withDb((db) => latestPrices(db, today).get(fund.id));
  if (savedP.status !== 303 || !after || after.price !== (await import('../src/decimal.js')).parse('99.125')) fail(`/prices/save: HTTP ${savedP.status}`);
  const rows = withDb((db) => MP.priceRows(db, fund.id));
  if (rows[0]?.source !== 'user' || rows[0].note !== 'Statement (check)') fail(`manual price provenance: ${JSON.stringify(rows[0])}`);
  if (!(await (await fetch(`${base}/prices`)).text()).includes('Statement (check)')) fail('/prices does not show the manual mark');
  const delP = await post('/prices/delete', { securityId: String(fund.id), date: String(original.date) });
  if (delP.status !== 303 || withDb((db) => MP.priceRows(db, fund.id)).some((r) => r.date === original.date)) fail('/prices/delete');
  withDb((db) => {
    db.prepare('INSERT INTO security_prices (security_id, date, price, source, note) VALUES (@security_id, @date, @price, @source, @note)').run(original);
    db.prepare("DELETE FROM seed_adopted WHERE module = 'manual-prices' AND entity_id = ?").run(fund.id);
  });
  const restored = withDb((db) => latestPrices(db, today).get(fund.id));
  if (restored?.price !== before?.price) fail('manual price check did not restore the demo price');
  ok('manual prices: refused (422, input kept), a statement price becomes the latest mark with its source, deleted');
}

/**
 * The demo's printed next steps keep the ledger it was made in (cli.ts, ledger-env.ts):
 * LEDGER_HOME and LEDGER_DB each repeated when non-empty, quoted on its own, in both
 * languages. Each case is replayed in a fresh shell (sh, bash, zsh where present) with
 * nothing else in the environment: the variables arrive as given, and with both set the
 * database is the explicit one while the passcode stays under the explicit home. The
 * case with neither only reads the environment; nothing opens a default ledger.
 */
async function demoNextSteps(home: string, demoOut: string): Promise<void> {
  console.log('\n▸ demo next steps keep the ledger environment');
  const { ledgerEnvPrefix } = await import('../src/ledger-env.js');
  const { t, withLocale } = await import('../src/i18n/index.js');
  const cmds = ['npm run baseline', 'npm run verify', 'FENHAO_OFFLINE=1 npm start'];
  // The run's own home, quoted as the CLI quotes it (a temp dir may hold spaces or apostrophes).
  const own = ledgerEnvPrefix({ LEDGER_HOME: home });
  if (cmds.every((c) => demoOut.includes(own + c))) ok('the demo run prints its own LEDGER_HOME in every next step');
  else fail(`the demo run did not repeat its LEDGER_HOME (${own.trim()}) in every next step`);

  const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  const dir = join(home, 'next-steps');
  mkdirSync(dir, { recursive: true });
  const probe = join(dir, 'probe.mts');
  writeFileSync(probe, [
    'const out: Record<string, unknown> = { home: process.env.LEDGER_HOME ?? null, db: process.env.LEDGER_DB ?? null };',
    "if (process.argv[2] === 'paths') {",
    `  out.appDb = (await import(${JSON.stringify(join(APP, 'src/db.ts'))})).APP_DB;`,
    `  out.passcode = (await import(${JSON.stringify(join(APP, 'src/passcode.ts'))})).passcodeFile();`,
    '}',
    'console.log(JSON.stringify(out));',
  ].join('\n'));
  const odd = join(dir, "it's a home");
  const oddDb = join(dir, 'db dir', "o'brien ledger.sqlite");
  const cases: Array<[string, NodeJS.ProcessEnv]> = [
    ['neither', {}],
    ['HOME only', { LEDGER_HOME: odd }],
    ['DB only', { LEDGER_DB: oddDb }],
    ['both', { LEDGER_HOME: odd, LEDGER_DB: oddDb }],
    ['both, plain paths', { LEDGER_HOME: join(dir, 'plain'), LEDGER_DB: join(dir, 'plain.sqlite') }],
    ['empty HOME beside DB', { LEDGER_HOME: '', LEDGER_DB: oddDb }],
    ['empty DB beside HOME', { LEDGER_HOME: odd, LEDGER_DB: '' }],
    ['both empty', { LEDGER_HOME: '', LEDGER_DB: '' }],
  ];
  const shells = ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((sh) => existsSync(sh));
  const key = '全部是虛構資料。接著：{env}npm run baseline && {env}npm run verify，然後 {env}FENHAO_OFFLINE=1 npm start';
  for (const [name, caseEnv] of cases) {
    const prefix = ledgerEnvPrefix(caseEnv);
    const want = { home: caseEnv.LEDGER_HOME || null, db: caseEnv.LEDGER_DB || null };
    const bad: string[] = [];
    if (!want.home && !want.db && prefix !== '') bad.push(`prefix ${prefix}`);
    for (const lang of ['zh-TW', 'en'] as const) {
      const line = withLocale(lang, () => t(key, { env: prefix }));
      if (cmds.some((c) => line.split(prefix + c).length !== 2) || (prefix && line.split(prefix).length !== 4)) bad.push(`${lang}: ${line}`);
    }
    // The printed prefix, then the probe in place of npm: what each command would start with.
    const cmd = `${prefix}${q(join(APP, 'node_modules/.bin/tsx'))} ${q(probe)}${want.home || want.db ? ' paths' : ''}`;
    for (const sh of shells) {
      const r = spawnSync(sh, ['-c', cmd], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir } });
      let got: Record<string, unknown> = {};
      try {
        got = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
      } catch {
        bad.push(`${sh}: ${r.stderr}`);
        continue;
      }
      if (got.home !== want.home) bad.push(`${sh}: LEDGER_HOME ${String(got.home)}`);
      if (got.db !== want.db) bad.push(`${sh}: LEDGER_DB ${String(got.db)}`);
      if (want.db && got.appDb !== want.db) bad.push(`${sh}: APP_DB ${String(got.appDb)}`);
      if (want.home && !String(got.passcode ?? '').startsWith(want.home + '/')) bad.push(`${sh}: passcode ${String(got.passcode)}`);
    }
    if (bad.length) fail(`next steps, ${name}: ${bad.join('; ')}`);
    else ok(`next steps, ${name}: ${prefix ? prefix.trim() : '(no prefix)'} in both languages and ${shells.map((s) => s.split('/').pop()).join(', ')}`);
  }
}

/**
 * `npm run try` (src/try.ts): the demo in `<os.tmpdir()>/fenhao-try`, whatever
 * LEDGER_HOME / LEDGER_DB say, started offline. TMPDIR (TEMP / TMP on Windows)
 * points os.tmpdir() at a scratch folder per case.
 *
 * Reuse: a second run serves the same ledger without an error or a second demo;
 * --locale en switches it and later plain runs stay English; the phone hint
 * (HOST=0.0.0.0 npm start, which would open the caller's own ledger) is never
 * printed. Ownership: a ledger without a marker, a replaced ledger beside a
 * valid old marker, and a linked ledger are refused before any server starts,
 * byte for byte unchanged. Building: two first runs at once both serve one
 * demo; a forced failure removes only what the run made (files added before
 * and during it survive) and a retry then builds. A WAL or journal without its
 * ledger, and a lock that is a folder or a link, are refused at once and left
 * as they are. app/data is never written.
 */
async function tryCommand(home: string): Promise<void> {
  console.log('\n▸ npm run try');
  const pkg = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  if (pkg.scripts.try === 'tsx src/try.ts') ok('package.json: "try" runs src/try.ts, no VAR=x shell prefix');
  else fail(`package.json "try" is ${JSON.stringify(pkg.scripts.try)}`);

  const Database = (await import('better-sqlite3')).default;
  const { createHash } = await import('node:crypto');
  const tsx = join(APP, 'node_modules/.bin/tsx');
  const dataDir = join(APP, 'data');
  const snapshot = (dir: string): string => {
    if (!existsSync(dir)) return '(none)';
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else {
          const s = statSync(p);
          out.push(`${p}:${s.size}:${s.mtimeMs}`);
        }
      }
    };
    walk(dir);
    return out.sort().join('\n');
  };
  const dataBefore = snapshot(dataDir);
  const decoyHome = join(home, 'try-decoy-home');
  const decoyDb = join(home, 'try-decoy.sqlite');
  const count = (db: string) => {
    const h = new Database(db, { readonly: true });
    try {
      return (h.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n;
    } finally {
      h.close();
    }
  };
  const hash = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
  const phoneHint = /HOST=0\.0\.0\.0/;
  const stack = /\n\s+at |Error:/;
  let n = 0;
  const scratch = () => {
    const d = join(home, `try-tmp-${++n}`);
    mkdirSync(d);
    return d;
  };
  const tryDir = (tmp: string) => join(tmp, 'fenhao-try');
  const leftovers = (tmp: string) => (existsSync(tryDir(tmp)) ? readdirSync(tryDir(tmp)).filter((f) => f.startsWith('.try-')) : []);

  type Run = { out: string; status: number | null; exit: number | null };
  /** Start one run; `done` waits for its closing lines, GETs /, then stops it the way a terminal's kill would. */
  const launch = async (tmp: string, extra: string[] = [], envExtra: NodeJS.ProcessEnv = {}) => {
    const port = await freePort();
    const child = spawn(tsx, ['src/try.ts', ...extra], {
      cwd: APP,
      env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, LEDGER_HOME: decoyHome, LEDGER_DB: decoyDb, BACKUP_DIR: decoyHome, PORT: String(port), ...envExtra },
      stdio: 'pipe',
    });
    let out = '';
    child.stdout?.on('data', (b: Buffer) => (out += b.toString()));
    child.stderr?.on('data', (b: Buffer) => (out += b.toString()));
    const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    const done = async (): Promise<Run> => {
      let status: number | null = null;
      const deadline = Date.now() + 90_000;
      while (!/Ctrl\+C/.test(out) && child.exitCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      if (/Ctrl\+C/.test(out)) {
        try {
          status = (await fetch(`http://127.0.0.1:${port}/`)).status;
        } catch {
          status = -1;
        }
        child.kill('SIGTERM');
      } else if (child.exitCode === null) child.kill('SIGKILL');
      const exit = await exited;
      // The server is a child of try: stopping try must stop it too.
      let closed = false;
      for (let i = 0; i < 50 && !closed; i++) {
        try {
          await fetch(`http://127.0.0.1:${port}/`);
          await new Promise((r) => setTimeout(r, 100));
        } catch {
          closed = true;
        }
      }
      if (!closed) fail(`npm run try left its server running on port ${port}`);
      return { out, status, exit };
    };
    return { done };
  };
  const tryRun = async (tmp: string, extra: string[] = [], envExtra: NodeJS.ProcessEnv = {}) => (await launch(tmp, extra, envExtra)).done();

  // Build, reuse, language.
  const tmp = scratch();
  const tryLedger = join(tryDir(tmp), 'ledger.sqlite');
  const first = await tryRun(tmp);
  if (first.status === 200 && existsSync(tryLedger) && first.out.includes(tryLedger)) ok(`first run builds the demo in the temporary folder and serves / (200): ${tryLedger}`);
  else fail(`first npm run try: status ${first.status}, ledger ${existsSync(tryLedger)}:\n${first.out}`);
  if (!existsSync(decoyHome) && !existsSync(decoyDb)) ok('LEDGER_HOME, LEDGER_DB and BACKUP_DIR from the environment are ignored');
  else fail('npm run try wrote to the LEDGER_HOME / LEDGER_DB it was given');
  if (/http:\/\/localhost:\d+/.test(first.out) && /虛構資料/.test(first.out) && first.out.includes('docs/zh/install.md')) ok('it prints the URL, the ledger and that the data is made up');
  else fail(`npm run try output lacks the URL or the made-up-data note:\n${first.out}`);
  if (!leftovers(tmp).length) ok('no staging folder or lock is left behind');
  else fail(`npm run try left ${leftovers(tmp).join(', ')}`);
  const n1 = existsSync(tryLedger) ? count(tryLedger) : -1;

  const second = await tryRun(tmp);
  if (second.status === 200 && /沿用上次建立的示範帳本/.test(second.out) && !stack.test(second.out)) ok('second run reuses the demo, no error');
  else fail(`second npm run try: status ${second.status}:\n${second.out}`);
  if (existsSync(tryLedger) && count(tryLedger) === n1 && n1 > 0) ok(`the reused demo is not written again (${n1} transactions)`);
  else fail(`the reused demo changed: ${n1} -> ${existsSync(tryLedger) ? count(tryLedger) : 'missing'}`);

  const noCjk = (s: string) => !/[㐀-鿿]/.test(s.replace(/^.*Fenhao 分毫.*$/m, ''));
  const english = await tryRun(tmp, ['--locale', 'en']);
  const plainAfter = await tryRun(tmp);
  if (english.status === 200 && /Reusing the demo ledger/.test(english.out) && noCjk(english.out)) ok('--locale en switches the reused demo and its messages to English');
  else fail(`npm run try -- --locale en:\n${english.out}`);
  if (plainAfter.status === 200 && /Reusing the demo ledger/.test(plainAfter.out) && noCjk(plainAfter.out)) ok('a later plain run stays in English (docs/install.md: later runs remember the language)');
  else fail(`plain npm run try after --locale en:\n${plainAfter.out}`);
  const back = await tryRun(tmp, ['--locale', 'zh-TW']);
  if (back.status === 200 && /沿用上次建立的示範帳本/.test(back.out)) ok('--locale zh-TW switches back');
  else fail(`npm run try -- --locale zh-TW:\n${back.out}`);
  if (![first, second, english, plainAfter, back].some((r) => phoneHint.test(r.out))) ok('neither language prints the phone hint (HOST=0.0.0.0 npm start)');
  else fail('npm run try printed HOST=0.0.0.0 npm start, which would open the caller\'s own ledger');

  // Ownership. `refusedUntouched`: exit 1, the refusal, no stack, no server, the ledger byte for byte.
  const refusedUntouched = async (what: string, tmpDir: string, file: string, extra: string[] = []) => {
    const before = hash(file);
    const r = await tryRun(tmpDir, extra);
    const msg = /對不上 npm run try 留下的標記|does not match the marker npm run try left/;
    if (r.exit === 1 && r.status === null && msg.test(r.out) && !/\n\s+at /.test(r.out) && !/http:\/\/localhost/.test(r.out) && hash(file) === before)
      ok(`${what}: refused before any server, unchanged`);
    else fail(`${what}: exit ${r.exit}, status ${r.status}, unchanged ${hash(file) === before}:\n${r.out}`);
  };

  const foreignTmp = scratch();
  mkdirSync(tryDir(foreignTmp));
  const foreign = join(tryDir(foreignTmp), 'ledger.sqlite');
  writeFileSync(foreign, 'not a demo');
  await refusedUntouched('a ledger without a marker', foreignTmp, foreign);

  // TRY-01: the marker stays, the ledger beside it is replaced by an unrelated, freshly made one.
  const swapTmp = scratch();
  const swapped = join(tryDir(swapTmp), 'ledger.sqlite');
  const built = await tryRun(swapTmp, ['--locale', 'en']);
  if (built.status !== 200) fail(`replaced-ledger setup did not build:\n${built.out}`);
  rmSync(swapped);
  for (const f of ['ledger.sqlite-wal', 'ledger.sqlite-shm']) rmSync(join(tryDir(swapTmp), f), { force: true });
  run('replaced-ledger setup: init an unrelated ledger beside the old marker', tsx, ['src/cli.ts', 'init'], { ...process.env, LEDGER_HOME: tryDir(swapTmp), FENHAO_OFFLINE: '1', LEDGER_DB: '' });
  const localeOf = (db: string) => {
    const h = new Database(db, { readonly: true });
    try {
      return (h.prepare("SELECT value FROM meta WHERE key = 'ui_locale'").get() as { value: string } | undefined)?.value ?? null;
    } finally {
      h.close();
    }
  };
  const swappedLocale = localeOf(swapped);
  await refusedUntouched('a replaced ledger beside a valid old marker (--locale en)', swapTmp, swapped, ['--locale', 'en']);
  if (localeOf(swapped) === swappedLocale && count(swapped) === 0) ok(`the replaced ledger keeps its language (${swappedLocale ?? 'unset'}) and its 0 transactions`);
  else fail(`the replaced ledger changed: locale ${swappedLocale} -> ${localeOf(swapped)}`);

  if (process.platform !== 'win32') {
    const linkTmp = scratch();
    mkdirSync(tryDir(linkTmp));
    copyFileSync(join(tryDir(tmp), 'fenhao-try.json'), join(tryDir(linkTmp), 'fenhao-try.json'));
    symlinkSync(tryLedger, join(tryDir(linkTmp), 'ledger.sqlite'));
    await refusedUntouched('a linked ledger with its matching marker', linkTmp, tryLedger);
  }

  // TRY-02: two first runs at once.
  const raceTmp = scratch();
  const a = await launch(raceTmp);
  const b = await launch(raceTmp);
  const [ra, rb] = await Promise.all([a.done(), b.done()]);
  const builtBy = [ra, rb].filter((r) => /示範帳本建好了/.test(r.out)).length;
  const reusedBy = [ra, rb].filter((r) => /沿用上次建立的示範帳本/.test(r.out)).length;
  if (ra.status === 200 && rb.status === 200 && builtBy === 1 && reusedBy === 1 && count(join(tryDir(raceTmp), 'ledger.sqlite')) === n1 && !leftovers(raceTmp).length)
    ok('two first runs at once: one builds, the other waits and reuses, both serve');
  else fail(`simultaneous first runs: ${ra.status}/${rb.status}, built ${builtBy}, reused ${reusedBy}, left ${leftovers(raceTmp).join(', ')}:\n${ra.out}\n---\n${rb.out}`);

  // TRY-02: a forced failure (an invalid DEMO_TODAY) keeps files that were there before and that arrived during it.
  const failTmp = scratch();
  mkdirSync(tryDir(failTmp));
  writeFileSync(join(tryDir(failTmp), 'before.txt'), 'before');
  const failing = await launch(failTmp, [], { DEMO_TODAY: 'not-a-date' });
  await new Promise((r) => setTimeout(r, 300));
  writeFileSync(join(tryDir(failTmp), 'during.txt'), 'during');
  const failed = await failing.done();
  const kept = readdirSync(tryDir(failTmp)).sort().join(',');
  if (failed.exit === 1 && /建立示範帳本失敗/.test(failed.out) && !/\n\s+at /.test(failed.out) && kept === 'before.txt,during.txt')
    ok('a failed build removes only what it made: other files survive, no ledger, marker, staging or lock');
  else fail(`forced build failure: exit ${failed.exit}, folder now ${kept}:\n${failed.out}`);
  const retry = await tryRun(failTmp);
  if (retry.status === 200 && /示範帳本建好了/.test(retry.out) && existsSync(join(tryDir(failTmp), 'before.txt'))) ok('a retry after the failure builds and serves');
  else fail(`retry after a failed build:\n${retry.out}`);

  // TRY-05: a WAL left without its ledger would be replayed into a new demo and migrated.
  const listing = (dir: string) =>
    readdirSync(dir)
      .sort()
      .map((f) => {
        const p = join(dir, f);
        const st = lstatSync(p);
        return `${f}:${st.isSymbolicLink() ? 'link' : st.isFile() ? hash(p) : 'dir'}`;
      })
      .join(',');
  const walTmp = scratch();
  mkdirSync(tryDir(walTmp));
  const walSource = join(walTmp, 'unrelated.sqlite');
  const unrelated = new Database(walSource);
  unrelated.pragma('journal_mode = WAL');
  unrelated.exec("CREATE TABLE unrelated (v TEXT); INSERT INTO unrelated VALUES ('synthetic')");
  // Copied while the connection is open, so the frames are still in the WAL.
  copyFileSync(`${walSource}-wal`, join(tryDir(walTmp), 'ledger.sqlite-wal'));
  unrelated.close();
  const walBefore = listing(tryDir(walTmp));
  const walRun = await tryRun(walTmp);
  if (walRun.exit === 1 && /ledger\.sqlite-wal/.test(walRun.out) && !/http:\/\/localhost/.test(walRun.out) && !/\n\s+at /.test(walRun.out) && listing(tryDir(walTmp)) === walBefore)
    ok('an orphan WAL is refused before any build or server: no ledger, marker, backup or sidecar change');
  else fail(`orphan WAL: exit ${walRun.exit}, folder ${listing(tryDir(walTmp))} (was ${walBefore}):\n${walRun.out}`);

  // TRY-06: a lock entry that is not a regular file is refused at once, not spun on.
  const lockCases: Array<[string, (p: string) => void]> = [['a folder', (p) => mkdirSync(p)]];
  if (process.platform !== 'win32') lockCases.push(['a dangling link', (p) => symlinkSync(join(home, 'no-such-lock-target'), p)]);
  if (process.platform !== 'win32') {
    const journalTmp = scratch();
    mkdirSync(tryDir(journalTmp));
    symlinkSync(join(home, 'no-such-journal'), join(tryDir(journalTmp), 'ledger.sqlite-journal'));
    const jBefore = listing(tryDir(journalTmp));
    const jRun = await tryRun(journalTmp);
    if (jRun.exit === 1 && /ledger\.sqlite-journal/.test(jRun.out) && listing(tryDir(journalTmp)) === jBefore) ok('a linked journal without its ledger is refused and left as it is');
    else fail(`linked journal: exit ${jRun.exit}:\n${jRun.out}`);
  }
  for (const [what, make] of lockCases) {
    const lockTmp = scratch();
    mkdirSync(tryDir(lockTmp));
    make(join(tryDir(lockTmp), '.try-lock'));
    const before = listing(tryDir(lockTmp));
    const started = Date.now();
    const r = await tryRun(lockTmp);
    const secs = (Date.now() - started) / 1000;
    if (r.exit === 1 && secs < 15 && /\.try-lock/.test(r.out) && listing(tryDir(lockTmp)) === before) ok(`a lock that is ${what} is refused in ${secs.toFixed(1)} s and left as it is`);
    else fail(`lock as ${what}: exit ${r.exit} after ${secs.toFixed(1)} s:\n${r.out}`);
  }

  if (snapshot(dataDir) === dataBefore) ok('app/data is not written');
  else fail('npm run try wrote to app/data');
}

async function main(): Promise<void> {
  // Children inherit it; this process itself only ever fetches localhost.
  process.env.FENHAO_OFFLINE = '1';

  if (smokeOnly) {
    await smoke(smokeOnly.replace(/\/$/, ''));
    await sanity();
    return finish();
  }

  const home = mkdtempSync(join(process.env.FENHAO_CHECK_TMP ?? tmpdir(), 'fenhao-check-'));
  const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: home, FENHAO_OFFLINE: '1' };
  delete env.LEDGER_DB;
  process.env.LEDGER_HOME = home;
  delete process.env.LEDGER_DB;
  console.log(`LEDGER_HOME=${home}`);

  if (i18nOnly) {
    try {
      await englishUi(home, env);
    } finally {
      if (!keep) rmSync(home, { recursive: true, force: true });
    }
    return finish();
  }

  const tsx = join(APP, 'node_modules/.bin/tsx');
  run('typecheck', join(APP, 'node_modules/.bin/tsc'), ['--noEmit', '-p', '.'], env);
  const demoOut = run('demo ledger', tsx, ['src/cli.ts', 'demo'], env);
  await demoNextSteps(home, demoOut);
  await tryCommand(home);
  run('baseline', tsx, ['src/cli.ts', 'baseline'], env);
  const verify = run('verify', tsx, ['src/cli.ts', 'verify'], env);
  if (/不符/.test(verify) && !/0 個不符/.test(verify)) fail('verify reported mismatches');

  const port = await freePort();
  const server = spawn(tsx, ['src/web/server.ts'], { cwd: APP, env: { ...env, PORT: String(port) }, stdio: 'pipe' });
  let log = '';
  server.stdout?.on('data', (b: Buffer) => (log += b.toString()));
  server.stderr?.on('data', (b: Buffer) => (log += b.toString()));
  try {
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        await fetch(base + '/');
        break;
      } catch {
        if (Date.now() > deadline) throw new Error(`server did not start:\n${log}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    await smoke(base);
    await sanity();
    await sourceGating();
    await (await import('./check-opening.js')).checkOpening(home, base);
    (await import('./check-today.js')).checkToday(home);
    (await import('./check-search.js')).checkSearch(home);
    (await import('./check-fixed-ledger.js')).checkFixedLedger(home);
    (await import('./check-distributions.js')).checkDistributions(home);
    await (await import('./check-edits.js')).checkEdits(home, fail);
    await (await import('./check-postings.js')).checkPostings(home, fail);
    await (await import('./check-schedules.js')).checkSchedules(home, fail);
    await (await import('./check-deletes.js')).checkDeletes(home, fail);
    await (await import('./check-fund-price.js')).checkFundPrice(home, fail);
    await (await import('./check-agent-batches.js')).checkAgentBatches(home, fail);
    await (await import('./check-reimport.js')).checkReimport(home, fail);
    (await import('./check-import-numbers.js')).checkImportNumbers(fail);
    (await import('./check-reimport-random.js')).checkReimportRandom(home, fail);
    await officialRates(home);
    await accrualFixings();
    await demoIsolation(home, env);
    console.log('\n▸ quote refresh (canned answers)');
    {
      const problems = await (await import('./check-refresh.js')).checkRefresh(home, APP, env);
      for (const p of problems) fail(`refresh: ${p}`);
      if (!problems.length) ok('time limit on every request, quick re-run asks only what failed, force, untraded stock, reference-rate gaps');
    }
    await csvImport(home);
    await bookImport(home, base);
    await statementImport(home, env, base);
    await (await import('./check-statement-story.js')).checkStatementStory(base);
    await (await import('./check-tdcc.js')).checkTdcc(home, APP, env, base);
    run('static demo (root and subpath)', tsx, ['scripts/export-static-demo.ts', '--check'], env);
    await (await import('./check-static-interrupt.js')).checkStaticInterrupt(env);
    await migrations(home);
    await exportRoundTrip(home, env, base);
    await pwaAndQuick(base);
    await allocationHistory(home, base);
    await structuredCoupons(home);
    await dividendAnnouncements(home);
    await mortgageSpending(home);
    await deletePostedBill(home);
    const seeded = await configSeed(home);
    await configForms(base, seeded);
    await structuredAndPriceForms(base, seeded);
    await rolesAndHealth(home, env, base);
    await demoDates();
    await baseCurrency(home, env);
    await englishUi(home, env);
    await loanLinks(home);
    await cardAutopayShortfall(home);
    await passcodeAuth(home, env);
    await mcpAgents(home, env, base);
    if (/Error|error:/.test(log)) fail(`server logged errors:\n${log}`);
  } finally {
    server.kill();
    if (!keep) rmSync(home, { recursive: true, force: true });
    else console.log(`\nkept ${home}`);
  }
  finish();
}

/**
 * 總覽: the allocation card follows the pointer on 淨值走勢 (app.js). The page
 * carries every month-end's ring as data-hist, one entry per chart column; the
 * last one is today's curve point and must read exactly like the card as
 * served. Each month's shares add up to 100% of what is left after excluding,
 * and an excluded class reads — in every month.
 *
 * Then a small ledger of its own, with app.js's allocMonth run as shipped:
 * 1.49 cash and 0.51 fund (both shown as 1, the ring 74.5/25.5, not halves),
 * 0.40 cash beside 100 fund (a row showing 0 with a share of 0.4%), and both
 * spent to nothing, so today has no ring but the past still has one to show.
 *
 * A held month links each class to /class as of its month-end, and that page
 * adds up to the legend's amount for the month: the served ledger at up to six
 * months, the small one at both of its months, with today or a date that does
 * not exist read as today. Valued and filed as the curve does: ten shares
 * bought 01-02 and first quoted at 10 on 02-01 are 100 on 01-31, estimated, on
 * both sides; ten fund units in a brokerage account, quoted on the day, are a
 * fund on both sides, not equity on the chart and fund on the page. And a snapshot years back is as quick as today's:
 * 30k rates walked once per rate row took seconds per lookup.
 */
type AllocMonth = [string, string, string, string, Array<number | null>, Array<number | null>, string, string];
type AllocData = { g: number[]; s: number[]; m: AllocMonth[] };
const unescapeAttr = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function allocMonthJs(): (data: AllocData, i: number, labels: string[]) => {
  rows: Array<{ hidden: boolean; amt: string; pct: string }>;
  arcs: Array<{ slot: number; frac: number; title: string }>;
  on: string;
} {
  const js = readFileSync(join(APP, 'src/web/static/app.js'), 'utf8');
  const from = js.indexOf('function allocMonth(');
  const to = js.indexOf('(function(){', from);
  if (from < 0 || to < 0) throw new Error('app.js no longer has allocMonth');
  const ctx: Record<string, unknown> = {};
  runInNewContext(js.slice(from, to) + '\nthis.allocMonth = allocMonth;', ctx);
  return ctx.allocMonth as ReturnType<typeof allocMonthJs>;
}

function readAlloc(html: string, label: string) {
  const strip = (s: string) => unescapeAttr(s.replace(/<[^>]*>/g, ''));
  const attr = /<div id="alloc-hist" data-hist="([^"]*)"/.exec(html)?.[1];
  if (!attr) throw new Error(`${label}: no data-hist on the allocation card`);
  const data = JSON.parse(unescapeAttr(attr)) as AllocData;
  const chart = html.slice(html.indexOf('id="nw"'), html.indexOf('</svg>', html.indexOf('id="nw"')));
  const cols = chart.split('<g class="hov">').length - 1;
  const rows = [...html.matchAll(/<li data-k="([^"]*)"([^>]*)>([\s\S]*?)<\/li>/g)].map((m) => ({
    key: m[1]!,
    attrs: m[2]!,
    hidden: /\shidden/.test(m[2]!),
    label: strip(/<span class="lg-label">([\s\S]*?)<\/span>/.exec(m[3]!)?.[1] ?? ''),
    amt: strip(/<span class="lg-amt">([\s\S]*?)<\/span>/.exec(m[3]!)?.[1] ?? ''),
    pct: strip(/<span class="lg-pct">([\s\S]*?)<\/span>/.exec(m[3]!)?.[1] ?? ''),
  }));
  const centre = strip(/<text[^>]*class="donut-value"[^>]*>([\s\S]*?)<\/text>/.exec(html)?.[1] ?? '');
  return { html, data, cols, rows, centre };
}

async function allocationHistory(home: string, base: string): Promise<void> {
  console.log('\n▸ allocation along the net worth chart');
  const allocMonth = allocMonthJs();
  const before = failures;
  const sums = (label: string, d: ReturnType<typeof readAlloc>, off: Set<string>) => {
    d.data.m.forEach((m, i) => {
      const shares = m[5].filter((p, j): p is number => m[4][j] !== null && p !== null && !off.has(d.rows[j]!.key));
      const total = shares.reduce((a, p) => a + p, 0);
      if (shares.length && Math.abs(total - 100) > 0.05 * shares.length + 0.01) fail(`${label} ${m[0]}: shares add up to ${total.toFixed(2)}%`);
      m[5].forEach((p, j) => {
        if (off.has(d.rows[j]!.key) !== (p === null)) fail(`${label} ${m[0]}: ${d.rows[j]!.key} share ${p}, excluded ${off.has(d.rows[j]!.key)}`);
        if (m[4][j] === null && p) fail(`${label} ${m[0]}: ${d.rows[j]!.key} holds nothing but has a share of ${p}`);
      });
      // The ring is the legend's shares, re-based over what is drawn.
      const v = allocMonth(d.data, i, d.rows.map((r) => r.label));
      const drawn = v.arcs.reduce((a, x) => a + x.frac, 0);
      if (v.arcs.length && Math.abs(drawn - 1) > 1e-9) fail(`${label} ${m[0]}: the ring's slices add up to ${drawn}`);
    });
  };

  const d = readAlloc(await (await fetch(base + '/')).text(), '/');
  if (d.cols !== d.data.m.length || d.cols < 2) fail(`/: ${d.cols} chart columns but ${d.data.m.length} months of allocation`);
  if (d.data.s.length !== d.rows.length || d.data.m.some((m) => m[4].length !== d.rows.length || m[5].length !== d.rows.length))
    fail(`/: ${d.rows.length} legend rows, data-hist rows do not match`);
  const today = allocMonth(d.data, d.data.m.length - 1, d.rows.map((r) => r.label));
  d.rows.forEach((r, j) => {
    const want = today.rows[j]!;
    if (r.hidden !== want.hidden || (!r.hidden && (want.amt !== r.amt || want.pct !== r.pct)))
      fail(`/: today's ${r.key} reads ${r.amt} ${r.pct} on the card, ${want.amt} ${want.pct} from data-hist`);
  });
  if (d.data.m[d.data.m.length - 1]![1] !== d.centre) fail(`/: the ring's centre is ${d.centre} today, ${d.data.m[d.data.m.length - 1]![1]} in data-hist`);
  sums('/', d, new Set());
  // The largest class out: what is left is re-based, month by month.
  const big = d.rows.find((r) => !r.hidden)!.key;
  const ex = readAlloc(await (await fetch(base + `/?ex=${encodeURIComponent(big)}`)).text(), `/?ex=${big}`);
  if (ex.cols !== ex.data.m.length) fail(`/?ex=${big}: ${ex.cols} chart columns but ${ex.data.m.length} months`);
  sums(`/?ex=${big}`, ex, new Set([big]));
  if (!/<div data-now><div class="note">/.test(ex.html)) fail(`/?ex=${big}: the exclusion note is not marked as today only`);
  // A held month's legend opens /class as of that month-end, and the page adds
  // up to the amount the legend showed.
  const tileTotal = (html: string) => {
    const v = /<div class="tile-num [^"]*">([^<]*)<\/div>/.exec(html)?.[1];
    return v === undefined ? null : Math.round(Number(v.replace(/[^\d.-]/g, '')));
  };
  const past = d.data.m.slice(0, -1);
  for (const i of [...new Set([0, 1, 2, 3, 4, 5].map((n) => Math.floor((n * (past.length - 1)) / 5)))]) {
    const m = past[i];
    if (!m) continue;
    if (allocMonth(d.data, i, d.rows.map((r) => r.label)).on !== m[7] || !/^\d{4}-\d{2}-\d{2}$/.test(m[7]))
      fail(`/ ${m[0]}: the month carries ${m[7]} for its class links`);
    for (const [j, r] of d.rows.entries()) {
      if (m[4][j] === null) continue;
      const html = await (await fetch(base + `/class?code=${encodeURIComponent(r.key)}&on=${m[7]}`)).text();
      const got = tileTotal(html);
      if (got !== m[4][j]) fail(`/class?code=${r.key}&on=${m[7]}: adds up to ${got}, the legend showed ${m[4][j]}`);
      if (!html.includes(m[7]) || !html.includes(`href="/class?code=${encodeURIComponent(r.key)}"`))
        fail(`/class?code=${r.key}&on=${m[7]}: does not say which date it is, or has no way back to today`);
    }
  }
  // The static snapshot keeps neither the status line nor rows only a past month shows.
  if (!/<p class="tiny dim alloc-when" hidden data-static-omit>/.test(d.html)) fail('/: the month status line is kept in the static snapshot');

  // A ledger of its own.
  const { open } = await import('../src/db.js');
  const { initDatabase } = await import('../src/init.js');
  const { saveAccount } = await import('../src/accounts.js');
  const { addEntry } = await import('../src/entry.js');
  const { dashboard, classPage } = await import('../src/web/pages.js');
  const { fxDetail } = await import('../src/networth.js');
  const D = await import('../src/decimal.js');
  const db = open(join(home, 'alloc-history.sqlite'));
  try {
    initDatabase(db, { base: 'TWD' });
    const account = (name: string, assetClass: string) => {
      const r = saveAccount(db, { name, currency: 'TWD', assetClass, initialBalance: '0' });
      if (!r.ok || !r.id) throw new Error(r.error);
      return r.id;
    };
    const cash = account('Alloc history cash', 'cash');
    const fund = account('Alloc history fund', 'fund');
    for (const [date, type, accountId, amount] of [
      ['2025-01-10', 'income', cash, '1.49'],
      ['2025-01-10', 'income', fund, '0.51'],
      ['2025-02-10', 'expense', cash, '1.09'],
      ['2025-02-10', 'income', fund, '99.49'],
      ['2025-03-10', 'expense', cash, '0.40'],
      ['2025-03-10', 'expense', fund, '100.00'],
    ] as const) {
      const r = addEntry(db, { date, type, accountId, amount });
      if (!r.ok) throw new Error(r.error);
    }
    const page = (q: string) => readAlloc(dashboard(db, new URLSearchParams(q)), `synthetic /?${q}`);
    const p = page('');
    if (!/<p class="empty">/.test(p.html)) fail('synthetic: today should have no ring');
    const k = (key: string) => p.rows.findIndex((r) => r.key === key);
    const [ic, ifund] = [k('cash'), k('fund')];
    if (ic < 0 || ifund < 0 || !p.rows.every((r) => r.hidden && /data-static-omit/.test(r.attrs)))
      fail(`synthetic: past-only rows should be there, hidden and left out of the static snapshot: ${JSON.stringify(p.rows.map((r) => [r.key, r.attrs]))}`);
    const month = (label: string, q: ReturnType<typeof readAlloc>, ym: string) => {
      const i = q.data.m.findIndex((m) => m[0] === ym);
      if (i < 0) throw new Error(`${label}: no ${ym}`);
      return allocMonth(q.data, i, q.rows.map((r) => r.label));
    };
    const jan = month('synthetic', p, '2025-01');
    const show = (v: ReturnType<typeof allocMonth>, j: number) => `${v.rows[j]!.hidden ? 'hidden' : v.rows[j]!.amt + ' ' + v.rows[j]!.pct}`;
    if (show(jan, ic) !== '1 74.5%' || show(jan, ifund) !== '1 25.5%') fail(`synthetic 2025-01: legend ${show(jan, ic)} / ${show(jan, ifund)}`);
    const fr = jan.arcs.map((a) => a.frac.toFixed(3) + ' ' + a.title.replace(/^.*: /, '')).sort().join(', ');
    if (fr !== '0.255 25.5%, 0.745 74.5%') fail(`synthetic 2025-01: ring ${fr}, expected 74.5/25.5 like the legend`);
    const feb = month('synthetic', p, '2025-02');
    if (show(feb, ic) !== '0 0.4%' || show(feb, ifund) !== '100 99.6%') fail(`synthetic 2025-02: legend ${show(feb, ic)} / ${show(feb, ifund)}`);
    if (feb.arcs.length !== 2) fail(`synthetic 2025-02: ${feb.arcs.length} slices, expected the 0.4% one too`);
    const mar = month('synthetic', p, '2025-03');
    if (mar.rows.some((r) => !r.hidden) || mar.arcs.length) fail('synthetic 2025-03: nothing is held, yet the month shows something');
    // Excluding the fund: cash is all of January, the fund's 1 struck through.
    const x = page('ex=fund');
    const xjan = month('synthetic ex=fund', x, '2025-01');
    if (show(xjan, ic) !== '1 100.0%' || show(xjan, ifund) !== '1 —' || xjan.arcs.length !== 1)
      fail(`synthetic ex=fund 2025-01: ${show(xjan, ic)} / ${show(xjan, ifund)}, ${xjan.arcs.length} slices`);

    // Each class as of a month-end, against the legend's amounts.
    const at = (q: string) => classPage(db, new URLSearchParams(q));
    const totals = (q: string) => /<div class="tile-num [^"]*">([^<]*)<\/div>/.exec(at(q))?.[1] ?? 'not found';
    // 合計 is in whole TWD; the member row has the exact balance.
    const want: Array<[string, string, string?]> = [
      ['code=cash&on=2025-01-31', '1 TWD', '1.49'],
      ['code=fund&on=2025-01-31', '1 TWD', '0.51'],
      ['code=cash&on=2025-02-28', '0 TWD', '0.40'],
      ['code=fund&on=2025-02-28', '100 TWD', '100.00'],
      // Nothing held then or now; a date past today, or not a date, is today.
      ['code=fund&on=2025-03-31', 'not found'],
      ['code=fund&on=2999-01-31', 'not found'],
      ['code=fund&on=2025-02-30', 'not found'],
    ];
    for (const [q, total, exact] of want)
      if (totals(q) !== total || (exact && !at(q).includes(`">${exact}</span> <span class="dim tiny">TWD`)))
        fail(`synthetic /class?${q}: 合計 ${totals(q)}, expected ${total}${exact ? ` with a member of ${exact}` : ''}`);
    const feb28 = p.data.m.find((m) => m[0] === '2025-02')?.[7];
    if (feb28 !== '2025-02-28') fail(`synthetic 2025-02: class links go to ${feb28}, not the month-end`);
    if (!at('code=fund&on=2025-02-28').includes('截至 2025-02-28') || at('code=fund&on=2999-01-31').includes('截至'))
      fail('synthetic /class: a past date is not named on the page, or a future one is');

    // Twenty-seven years of daily rates for three currencies.
    const ins = db.prepare(`INSERT OR IGNORE INTO currencies (code, name) VALUES (?, ?)`);
    const rate = db.prepare(`INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, ?, 'TWD', ?, 'check')`);
    db.transaction(() => {
      for (const c of ['USD', 'EUR', 'JPY']) ins.run(c, c);
      for (let ms = Date.UTC(2000, 0, 1); ms <= Date.UTC(2026, 11, 31); ms += 86_400_000) {
        const day = new Date(ms).toISOString().slice(0, 10);
        rate.run(day, 'USD', day < '2001-01-01' ? '31' : '32');
        rate.run(day, 'EUR', '35');
        rate.run(day, 'JPY', '0.2');
      }
    })();
    const t0 = performance.now();
    const fx = fxDetail(db, '2000-06-15');
    const ms = performance.now() - t0;
    if (String(fx.get('USD')?.rate) !== String(D.parse('31')) || fx.get('USD')?.date !== '2000-06-15' || fx.get('EUR')?.date !== '2000-06-15')
      fail(`fxDetail 2000-06-15: ${JSON.stringify([...fx].map(([c, r]) => [c, String(r.rate), r.date]))}`);
    if (ms > 1000) fail(`fxDetail as of 2000-06-15 took ${ms.toFixed(0)} ms over ${3 * 9862} rates`);
  } finally {
    db.close();
  }

  // The link's two sides, on a ledger with a late first quote and fund units
  // in an equity account.
  const { saveSecurity } = await import('../src/securities.js');
  const db2 = open(join(home, 'alloc-class.sqlite'));
  try {
    initDatabase(db2, { base: 'TWD' });
    const acct = (name: string, assetClass: string) => {
      const r = saveAccount(db2, { name, currency: 'TWD', assetClass, initialBalance: '0' });
      if (!r.ok || !r.id) throw new Error(r.error);
      return r.id;
    };
    const sec = (name: string, assetClass: string) => {
      const r = saveSecurity(db2, { name, assetClass, currency: 'TWD', quoteSource: 'manual' });
      if (!r.ok || !r.id) throw new Error(r.error);
      return r.id;
    };
    const bank = acct('Class link bank', 'cash');
    const broker = acct('Class link broker', 'equity');
    const late = sec('Class link late quote', 'equity');
    const units = sec('Class link fund units', 'fund');
    const price = db2.prepare(`INSERT INTO security_prices (security_id, date, price, source) VALUES (?, ?, '10', 'manual')`);
    price.run(late, '2025-02-01');
    price.run(units, '2025-01-02');
    for (const r of [
      addEntry(db2, { date: '2025-01-01', type: 'income', accountId: bank, amount: '1000' }),
      ...[late, units].map((securityId) =>
        addEntry(db2, {
          date: '2025-01-02',
          type: 'expense',
          accountId: broker,
          amount: '100',
          trade: { tradeType: 'buy', securityId, quantity: '10', price: '10', fundingAccountId: bank },
        }),
      ),
    ])
      if (!r.ok) throw new Error(r.error);
    const q = readAlloc(dashboard(db2, new URLSearchParams()), 'class link /');
    const jan = q.data.m.find((m) => m[0] === '2025-01');
    if (!jan) throw new Error('class link: no 2025-01');
    const legend = Object.fromEntries(q.rows.map((r, j) => [r.key, jan[4][j]]));
    if (legend.equity !== 100 || legend.fund !== 100 || !/往回推估/.test(jan[6]))
      fail(`class link 2025-01 legend: ${JSON.stringify(legend)}, notes "${jan[6]}"; expected equity 100 (estimated) and fund 100`);
    for (const [code, name, estimated] of [
      ['equity', 'Class link late quote', true],
      ['fund', 'Class link fund units', false],
    ] as const) {
      const html = classPage(db2, new URLSearchParams(`code=${code}&on=${jan[7]}`));
      const total = /<div class="tile-num [^"]*">([^<]*)<\/div>/.exec(html)?.[1] ?? 'not found';
      if (total !== '100 TWD' || !html.includes(name) || /往回推估/.test(html) !== estimated)
        fail(`class link /class?code=${code}&on=${jan[7]}: ${total}, ${html.includes(name) ? '' : 'without '}${name}, estimate ${!estimated ? 'shown' : 'not shown'}`);
    }
    // Today has its own quote for both: nothing borrowed, nothing flagged.
    if (/往回推估/.test(classPage(db2, new URLSearchParams('code=equity'))))
      fail('class link /class?code=equity today: a quote that exists is called an estimate');
    const { computeAllocation } = await import('../src/allocation.js');
    if (computeAllocation(db2, '2025-01-31').byClass.some((c) => c.key === 'equity'))
      fail('class link: computeAllocation as of 2025-01-31 borrowed the February quote without being asked');
  } finally {
    db2.close();
  }
  if (failures === before)
    ok(`${d.cols} chart months carry the allocation, today's matches the card, shares re-based with ${big} excluded; ` +
      'ring from the shares (1.49/0.51 as 74.5/25.5, 0.40 shown as 0 at 0.4%), and a past to show when today has none; ' +
      'a held month opens /class as of its month-end with the same totals (a late first quote estimated, fund units in a brokerage account a fund, on both sides), and a 2000 rate lookup is instant');
}

/**
 * Mortgage interest is spending wherever it is booked; principal never is and is
 * shown on its own. Hand-computed synthetic ledgers, one per representation:
 *
 * - three legs: salary 100,000, food 1,000, a 30,000 instalment posted as a
 *   transfer plus 25,000 principal and 5,000 interest on the loan account, and
 *   a 2,000 principal prepayment booked on the bank. Spending 6,000, principal
 *   27,000, cash identity 100,000 - 6,000 - 27,000 = 67,000.
 * - imported split: one 30,000 bank debit with two splits, principal 25,000 and
 *   interest 5,000. Spending 5,000, principal 25,000, no cash gap.
 * - USD loan: TWD 30,000 sent as USD 1,000 at 30, USD 900 principal and USD 100
 *   interest on the loan. Interest TWD 3,000, principal 27,000, cash -30,000.
 * - 排程收支 comparison, last month: the 30,000 instalment as three legs and as
 *   two bank expenses each read as 2,500 a month paid (principal plus interest),
 *   and actual spending there leaves the interest out (food 1,200 = 100 a month).
 */
/**
 * Deleting a recurring bill that was posted keeps what it posted, still grouped:
 * an agent's three-leg mortgage posting undoes whole after the schedule is gone.
 * On a copy of the demo ledger.
 */
async function deletePostedBill(home: string): Promise<void> {
  console.log('\n▸ deleting a posted recurring bill');
  const { open } = await import('../src/db.js');
  const R = await import('../src/recurring.js');
  const { proposeBillPost, confirmDraft, undoAgentBatch } = await import('../src/mcp/drafts.js');
  const { recurringPage } = await import('../src/web/pages4.js');
  const before = failures;
  const path = join(home, 'delete-posted-bill.sqlite');
  const src = open(join(home, 'ledger.sqlite'));
  src.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  src.close();
  const db = open(path);
  try {
    const p = { id: 'stdio', label: 'check', canWrite: true, transport: 'stdio' as const };
    const mortgage = R.listBills(db).find((b) => b.toAssetClass === 'loan');
    if (!mortgage) throw new Error('demo has no mortgage bill');
    const balances = () => JSON.stringify(db.prepare('SELECT account_id, SUM(amount) AS s FROM transactions WHERE bill_id IS NULL GROUP BY account_id ORDER BY account_id').all());
    const start = balances();
    const draft = proposeBillPost(db, p, { bill_id: mortgage.id }).data as { draft_id: string };
    const done = confirmDraft(db, p, draft.draft_id, { allow_history_change: true }).data as { batch_id: number; transaction_ids: number[] };
    const ids = done.transaction_ids;
    const alive = () => ids.filter((id) => db.prepare('SELECT 1 FROM transactions WHERE id = ?').get(id)).length;
    if (ids.length !== 3) fail(`agent mortgage posting wrote ${ids.length} rows, want 3`);
    const posted = (db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE from_bill = ?').get(mortgage.id) as { n: number }).n;
    // The recent-postings row for this posting: before the delete it moves the
    // schedule back; after it the schedule is gone and the copy must say so.
    const recent = () => R.recentPosts(db, 200).find((r) => r.id === Math.min(...ids));
    const unpostForm = () => {
      const page = recurringPage(db, new URLSearchParams());
      const at = page.indexOf(`<input type="hidden" name="id" value="${Math.min(...ids)}">`);
      return at < 0 ? '' : page.slice(page.lastIndexOf('<tr', at), at);
    };
    const r0 = recent();
    if (r0?.backTo?.date !== mortgage.nextDate || r0.stays || !unpostForm().includes(`排程會退回過帳前的樣子：下次 ${mortgage.nextDate}`))
      fail('the latest posting of a live bill should say the schedule moves back');
    if (!R.deleteBill(db, mortgage.id).ok) fail('delete the posted mortgage bill');
    const r1 = recent();
    const form = unpostForm();
    if (!r1 || r1.backTo || r1.stays !== 'deleted') fail(`recentPosts after the delete: ${JSON.stringify(r1)}, want a deleted schedule and no schedule move`);
    if (!form.includes('>排程已刪除<') || !form.includes('這個排程已刪除') || form.includes('排程會退回過帳前的樣子'))
      fail('the recent-postings row of a deleted bill still says the schedule moves back');
    if (R.listBills(db).some((b) => b.id === mortgage.id) || R.duePosts(db, { lookaheadDays: 400 }).some((d) => d.bill.id === mortgage.id))
      fail('a deleted bill is still listed or comes due');
    if (recurringPage(db, new URLSearchParams()).includes(`name="id" value="${mortgage.id}"`)) fail('a deleted bill still has a row on 週期收支');
    if ((db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE from_bill = ?').get(mortgage.id) as { n: number }).n !== posted || alive() !== 3)
      fail('deleting the bill dropped or unlinked entries it had posted');
    if (R.postBill(db, mortgage.id).ok) fail('a deleted bill can still be posted');
    const u = undoAgentBatch(db, p, done.batch_id).data as { removed: number };
    if (u.removed !== 1 || alive() !== 0) fail(`undo after the bill was deleted left ${alive()} of 3 legs`);
    if (balances() !== start) fail('undo after the bill was deleted did not restore the balances');
  } finally {
    db.close();
    rmSync(path, { force: true });
  }
  if (failures === before)
    ok('deleting a posted bill: gone from 週期收支, due and posting; its entries stay linked, the recent postings say the bill is deleted instead of moving it back, and an agent mortgage posting undoes all three legs afterwards');
}

async function mortgageSpending(home: string): Promise<void> {
  console.log('\n▸ mortgage interest in spending');
  const { open } = await import('../src/db.js');
  const { initDatabase } = await import('../src/init.js');
  const { saveAccount } = await import('../src/accounts.js');
  const { addEntry } = await import('../src/entry.js');
  const { postingCategory, removeRole } = await import('../src/roles.js');
  const { buildReport, principalRepaid, actualCashflow } = await import('../src/report.js');
  const { spendingPage, transactionsPage } = await import('../src/web/pages2.js');
  const { recurringPage } = await import('../src/web/pages4.js');
  const D = await import('../src/decimal.js');
  const before = failures;
  const m = (d: bigint) => D.toString(d, 0);

  const ledger = (name: string, loanCurrency = 'TWD') => {
    const db = open(join(home, `mortgage-${name}.sqlite`));
    initDatabase(db, { base: 'TWD' });
    const account = (n: string, assetClass: string, currency = 'TWD') => {
      const r = saveAccount(db, { name: n, currency, assetClass, initialBalance: '0', ...(assetClass === 'cash' ? { deposit: true } : {}) });
      if (!r.ok || !r.id) throw new Error(r.error);
      return r.id;
    };
    const bank = account('Example bank', 'cash');
    const loan = account('Example mortgage', 'loan', loanCurrency);
    const role = (r: 'salary' | 'mortgage_interest' | 'mortgage_principal') => {
      const c = postingCategory(db, r);
      if (!c) throw new Error(`starter tree has no ${r}`);
      return c.id;
    };
    const add = (date: string, type: 'expense' | 'income' | 'transfer', accountId: number, amount: string, extra: Record<string, unknown> = {}) => {
      const r = addEntry(db, { date, type, accountId, amount, ...extra });
      if (!r.ok || !r.id) throw new Error(r.error);
      return r.id;
    };
    return { db, bank, loan, role, add };
  };

  // Three legs, plus principal booked on the bank.
  {
    const { db, bank, loan, role, add } = ledger('legs');
    try {
      add('2030-03-01', 'income', bank, '100000', { categoryId: role('salary') });
      add('2030-03-02', 'expense', bank, '1000', { comment: 'food (check)' });
      add('2030-03-05', 'transfer', bank, '30000', { toAccountId: loan });
      add('2030-03-05', 'expense', loan, '25000', { categoryId: role('mortgage_principal'), comment: 'principal leg (check)' });
      add('2030-03-05', 'expense', loan, '5000', { categoryId: role('mortgage_interest'), comment: 'interest leg (check)' });
      add('2030-03-20', 'expense', bank, '2000', { categoryId: role('mortgage_principal'), comment: 'prepayment on bank (check)' });

      const report = buildReport(db, { from: '2030-01-01', to: '2030-12-31' });
      if (m(report.expense) !== '6000' || m(report.income) !== '100000')
        fail(`three legs, report cashflow: income ${m(report.income)} expense ${m(report.expense)}, want 100000 / 6000`);
      const all = buildReport(db, { from: '2030-01-01', to: '2030-12-31', scope: 'all' });
      if (m(all.expense) !== '33000') fail(`three legs, report all scope: expense ${m(all.expense)}, want 33000 (every expense row)`);
      const p = principalRepaid(db, '2030-01-01', '2030-12-31');
      if (m(p.total) !== '27000' || p.rows !== 2) fail(`three legs, principalRepaid: ${m(p.total)} over ${p.rows} rows, want 27000 over 2`);
      const drill = transactionsPage(db, new URLSearchParams({ scope: 'cashflow', type: 'expense', from: '2030-01-01', to: '2030-12-31' }));
      if (!drill.includes('interest leg (check)') || !drill.includes('food (check)')) fail('three legs: cashflow drill-down misses the interest leg or the food row');
      if (drill.includes('principal leg (check)') || drill.includes('prepayment on bank (check)')) fail('three legs: cashflow drill-down lists mortgage principal');
      const page = spendingPage(db, new URLSearchParams({ year: '2030' }));
      if (!page.includes('2030 房貸還本') || !/>27,000</.test(page)) fail('three legs: spending page does not show 27,000 principal on its own');
      if (!/>6,000</.test(page)) fail('three legs: spending page total spending is not 6,000');
      if (/未對應/.test(page)) fail('spending page says 未對應 with both mortgage roles mapped');
      const c = actualCashflow(db, { today: '2030-05-15', months: 12 });
      if (m(c.expense) !== '6000' || m(c.mortgage) !== '27000' || m(c.mortgageInterest) !== '5000')
        fail(`three legs, actualCashflow: expense ${m(c.expense)} principal ${m(c.mortgage)} interest ${m(c.mortgageInterest)}, want 6000 / 27000 / 5000`);
      if (m(c.net) !== '67000' || m(c.cashChange) !== '67000' || c.gap !== 0n || c.baseOnlyGap !== 0n)
        fail(`three legs, actualCashflow identity: net ${m(c.net)} cash ${m(c.cashChange)} gap ${m(c.gap)} base gap ${m(c.baseOnlyGap)}`);
      // A ledger with a loan and no principal category says so instead of a 0.
      const r = removeRole(db, 'mortgage_principal', role('mortgage_principal'));
      if (!r.ok) throw new Error(r.error);
      if (!/未對應/.test(spendingPage(db, new URLSearchParams({ year: '2030' })))) fail('spending page with a loan and no principal role does not say 未對應');
    } finally {
      db.close();
    }
  }

  // One imported bank debit split into principal and interest, as book-import writes it.
  {
    const { db, bank, role } = ledger('split');
    try {
      const tx = Number(
        db.prepare("INSERT INTO transactions (date, type, amount, comment, account_id) VALUES ('2030-03-05', 'expense', ?, 'split instalment (check)', ?)")
          .run(-3000000, bank).lastInsertRowid,
      );
      const split = db.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)');
      split.run(tx, role('mortgage_principal'), -2500000);
      split.run(tx, role('mortgage_interest'), -500000);
      const report = buildReport(db, { from: '2030-01-01', to: '2030-12-31' });
      if (m(report.expense) !== '5000') fail(`imported split: report spending ${m(report.expense)}, want 5000`);
      const all = buildReport(db, { from: '2030-01-01', to: '2030-12-31', scope: 'all' });
      if (m(all.expense) !== '30000') fail(`imported split: report all scope ${m(all.expense)}, want 30000 (the debit once)`);
      const p = principalRepaid(db, '2030-01-01', '2030-12-31');
      if (m(p.total) !== '25000') fail(`imported split: principalRepaid ${m(p.total)}, want 25000`);
      const page = spendingPage(db, new URLSearchParams({ year: '2030' }));
      if (!/>5,000</.test(page) || !/>25,000</.test(page)) fail('imported split: spending page does not show 5,000 spending and 25,000 principal');
      const drill = transactionsPage(db, new URLSearchParams({ scope: 'cashflow', type: 'expense', from: '2030-01-01', to: '2030-12-31' }));
      if (!drill.includes('-5,000.00') || drill.includes('-30,000.00') || drill.includes('-25,000.00'))
        fail('imported split: the cashflow drill-down does not list the interest split alone at 5,000');
      const c = actualCashflow(db, { today: '2030-05-15', months: 12 });
      if (m(c.expense) !== '5000' || m(c.mortgage) !== '25000' || m(c.mortgageInterest) !== '5000' || c.gap !== 0n || m(c.cashChange) !== '-30000')
        fail(`imported split, actualCashflow: expense ${m(c.expense)} principal ${m(c.mortgage)} interest ${m(c.mortgageInterest)} cash ${m(c.cashChange)} gap ${m(c.gap)}`);
    } finally {
      db.close();
    }
  }

  // A USD loan paid from a TWD bank at 30.
  {
    const { db, bank, loan, role, add } = ledger('usd', 'USD');
    try {
      db.prepare("INSERT INTO fx_rates (date, base, quote, rate, source) VALUES ('2030-01-01', 'USD', 'TWD', '30', 'synthetic:check')").run();
      add('2030-03-05', 'transfer', bank, '30000', { toAccountId: loan, transferAmount: '1000' });
      add('2030-03-05', 'expense', loan, '900', { categoryId: role('mortgage_principal') });
      add('2030-03-05', 'expense', loan, '100', { categoryId: role('mortgage_interest') });
      const p = principalRepaid(db, '2030-01-01', '2030-12-31');
      const report = buildReport(db, { from: '2030-01-01', to: '2030-12-31' });
      const c = actualCashflow(db, { today: '2030-05-15', months: 12 });
      if (m(report.expense) !== '3000' || m(p.total) !== '27000') fail(`USD loan: spending ${m(report.expense)} principal ${m(p.total)}, want 3000 / 27000`);
      if (m(c.mortgage) !== '27000' || m(c.mortgageInterest) !== '3000' || m(c.cashChange) !== '-30000' || c.gap !== 0n || c.baseOnlyGap !== 0n)
        fail(`USD loan, actualCashflow: principal ${m(c.mortgage)} interest ${m(c.mortgageInterest)} cash ${m(c.cashChange)} gap ${m(c.gap)} base gap ${m(c.baseOnlyGap)}`);
    } finally {
      db.close();
    }
  }

  // 排程收支's comparison, in the window it reads (the last 12 whole months).
  const [year, month] = ledgerToday().split('-').map(Number) as [number, number];
  const lastMonth = new Date(Date.UTC(year, month - 2, 5)).toISOString().slice(0, 10);
  for (const shape of ['legs', 'bank'] as const) {
    const { db, bank, loan, role, add } = ledger(`recurring-${shape}`);
    try {
      add(lastMonth, 'expense', bank, '1200');
      if (shape === 'legs') {
        add(lastMonth, 'transfer', bank, '30000', { toAccountId: loan });
        add(lastMonth, 'expense', loan, '25000', { categoryId: role('mortgage_principal') });
        add(lastMonth, 'expense', loan, '5000', { categoryId: role('mortgage_interest') });
      } else {
        add(lastMonth, 'expense', bank, '25000', { categoryId: role('mortgage_principal') });
        add(lastMonth, 'expense', bank, '5000', { categoryId: role('mortgage_interest') });
      }
      const c = actualCashflow(db);
      if (m(c.mortgage + c.mortgageInterest) !== '30000' || m(c.expense - c.mortgageInterest) !== '1200' || c.gap !== 0n)
        fail(`排程收支 ${shape}: paid ${m(c.mortgage + c.mortgageInterest)} spending without interest ${m(c.expense - c.mortgageInterest)} gap ${m(c.gap)}, want 30000 / 1200 / 0`);
      const page = recurringPage(db, new URLSearchParams());
      if (!page.includes('房貸實付（本金加利息）2,500') || !page.includes('排程把整期房貸算在貸款還款）100'))
        fail(`排程收支 ${shape}: the comparison does not read 2,500 a month paid and 100 a month spending`);
    } finally {
      db.close();
    }
  }

  // A currency without a rate: the comparison says that it is incomplete, and does not call the
  // difference a conversion. An account in it with nothing in it leaves nothing out.
  {
    const { db, bank, add } = ledger('recurring-no-rate');
    try {
      const usd = saveAccount(db, { name: 'Example USD bank', currency: 'USD', assetClass: 'cash', initialBalance: '0' });
      if (!usd.ok || !usd.id) throw new Error(usd.error);
      const says = () => {
        const page = recurringPage(db, new URLSearchParams());
        return [actualCashflow(db).unconverted.join(), page.includes('<b>這些數字不完整</b>：USD 沒有匯率'), page.includes('恆等式：')].join(' ');
      };
      add(lastMonth, 'expense', bank, '1200');
      const whole = says();
      add(lastMonth, 'expense', usd.id, '100');
      const partial = says();
      if (whole !== ' false true' || partial !== 'USD true false') fail(`排程收支 without a USD rate: "${whole}" before the USD entry, "${partial}" after it`);
    } finally {
      db.close();
    }
  }

  // Schedules and their postings in one ledger: food 1,200 and a mortgage paid
  // from the bank as two expense bills, principal 25,000 and interest 5,000,
  // each posted on schedule for the last 12 whole months. The mortgage bills
  // are 貸款還款 on the schedule side as they are on the actual side, so the
  // comparison reads 1,200 against 1,200 and 30,000 against 30,000.
  {
    const R = await import('../src/recurring.js');
    const { db, bank, role } = ledger('recurring-bills');
    try {
      const first = new Date(Date.UTC(year, month - 13, 5)).toISOString().slice(0, 10);
      const bill = (amount: string, categoryId: number | null) => {
        const r = R.saveBill(db, { type: 'expense', accountId: bank, amount, categoryId, nextDate: first, frequency: 'monthly' });
        if (!r.ok || !r.id) throw new Error(r.error);
        return r.id;
      };
      const ids = [bill('1200', null), bill('25000', role('mortgage_principal')), bill('5000', role('mortgage_interest'))];
      for (const id of ids)
        for (let i = 0; i < 12; i++) {
          const r = R.postBill(db, id);
          if (!r.ok) throw new Error(r.error);
        }
      const buckets = R.listBills(db).map((b) => `${D.toString(-b.amount, 0)} ${b.bucket}`).sort().join('; ');
      if (buckets !== '1200 spending; 25000 debt; 5000 debt') fail(`mortgage expense bills: buckets ${buckets}, want food spending and both mortgage bills debt`);
      const c = actualCashflow(db);
      if (m(c.mortgage + c.mortgageInterest) !== '360000' || m(c.expense - c.mortgageInterest) !== '14400' || c.gap !== 0n)
        fail(`mortgage expense bills, actualCashflow: paid ${m(c.mortgage + c.mortgageInterest)} spending without interest ${m(c.expense - c.mortgageInterest)} gap ${m(c.gap)}, want 360000 / 14400 / 0`);
      const page = recurringPage(db, new URLSearchParams());
      if (!page.includes('「固定支出」每月 1,200') || !page.includes('排程把整期房貸算在貸款還款）1,200') || !page.includes('差 0 多半'))
        fail('mortgage expense bills: 排程收支 does not compare 1,200 scheduled with 1,200 actual spending');
      if (!page.includes('房貸實付（本金加利息）30,000／月，排程的貸款還款 30,000'))
        fail('mortgage expense bills: 排程收支 does not compare 30,000 paid with 30,000 scheduled loan payments');
      // An imported bill gets the same delete button as one made here, and
      // deleting it is remembered so a re-import does not bring it back.
      db.prepare("UPDATE bills SET origin = 'import', uid = 'check-imported-bill' WHERE id = ?").run(ids[0]);
      const form = `<input type="hidden" name="id" value="${ids[0]}">`;
      if (!recurringPage(db, new URLSearchParams()).includes(form)) fail('imported bill: 週期收支 has no delete button for it');
      // It has been posted twelve times: those entries stay, no longer tied to it.
      const posted = () => (db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE bill_id IS NULL AND amount = -120000").get() as { n: number }).n;
      const before = posted();
      if (!R.deleteBill(db, ids[0]!).ok || db.prepare("SELECT uid FROM deleted_imports WHERE uid = 'check-imported-bill'").get() === undefined)
        fail('imported bill: delete did not record deleted_imports');
      if (before !== 12 || posted() !== 12) fail(`posted bill: delete should keep its 12 entries (had ${before}, now ${posted()})`);
      if (recurringPage(db, new URLSearchParams()).includes(form)) fail('imported bill: still listed after delete');
    } finally {
      db.close();
    }
  }

  if (failures === before)
    ok('mortgage in spending: interest counted wherever booked and principal on its own, for three legs, an imported split debit (split amounts, drill-down line) and a USD loan (cash side of the transfer); the cash identity exact in each; 排程收支 compares the instalment paid (principal plus all interest) and spending without interest, three legs and bank-booked alike, and with mortgage expense bills posted on schedule both sides match; an imported bill has a delete button, deleting a posted bill keeps its entries and its delete is remembered; an unmapped role named');
}

/**
 * 除權除息預告表 rows that pay nothing -- the 除權 of a cash capital increase --
 * stay off 台股配息行事曆; a 息 whose amount is not announced yet stays on, also
 * after a later table no longer lists it. Synthetic codes and amounts, no network.
 */
async function dividendAnnouncements(home: string): Promise<void> {
  console.log('\n▸ dividend announcements');
  const { open } = await import('../src/db.js');
  const { initDatabase } = await import('../src/init.js');
  const { saveAccount } = await import('../src/accounts.js');
  const { addEntry } = await import('../src/entry.js');
  const { parseAnnounced, refreshDividends, dividendCalendar } = await import('../src/dividends.js');
  const D = await import('../src/decimal.js');
  const before = failures;

  const twse: Array<Record<string, string>> = [
    { Date: '1200304', Code: '1111', Exdividend: '權', StockDividendRatio: '', SubscriptionRatio: '0.10000000', SubscriptionPricePerShare: '20.0000', CashDividend: '0' },
    { Date: '1200305', Code: '2222', Exdividend: '息', StockDividendRatio: '', SubscriptionRatio: '', CashDividend: '' },
    { Date: '1200306', Code: '3333', Exdividend: '權息', StockDividendRatio: '0.05000000', SubscriptionRatio: '', CashDividend: '1.5' },
    // Held 上市 rows for the second refresh: confirmed rights, a 權 with no
    // subscription ratio, a cash amount with no type, and a bare code and date.
    { Date: '1200304', Code: '8101', Exdividend: '權', StockDividendRatio: '', SubscriptionRatio: '0.08000000', SubscriptionPricePerShare: '30.0000', CashDividend: '0' },
    { Date: '1200313', Code: '8102', Exdividend: '權', StockDividendRatio: '', SubscriptionRatio: '', CashDividend: '0' },
    { Date: '1200312', Code: '8103', CashDividend: '1.5' },
    { Date: '1200314', Code: '8104' },
  ];
  const tpex: Array<Record<string, string>> = [
    { ExRrightsExDividendDate: '1200304', SecuritiesCompanyCode: '4444', ExRrightsExDividend: '除權', StockDividendRatio: '0.00000000', SubscriptionRatioToNewSharesIssued: '0.16000000', SubscriptionPricePerShare: '10.00', CashDividend: '0.00000000' },
    { ExRrightsExDividendDate: '1200305', SecuritiesCompanyCode: '5555', ExRrightsExDividend: '除權', StockDividendRatio: '0.02000000', SubscriptionRatioToNewSharesIssued: '0.00000000', SubscriptionPricePerShare: '0.00', CashDividend: '0.00000000' },
    { ExRrightsExDividendDate: '1200410', SecuritiesCompanyCode: '6666', ExRrightsExDividend: '除息', StockDividendRatio: '0.00000000', SubscriptionRatioToNewSharesIssued: '0.00000000', SubscriptionPricePerShare: '0.00', CashDividend: '尚未公告' },
    // 7777's pending 息 again, as a bare code and date; 7778 with a cash amount and no type.
    { ExRrightsExDividendDate: '1200310', SecuritiesCompanyCode: '7777' },
    { ExRrightsExDividendDate: '1200311', SecuritiesCompanyCode: '7778', CashDividend: '0.80000000' },
  ];
  const later = parseAnnounced(twse, tpex);
  const fmt = (xs: Array<{ code: string; exDate: string; source: string; cash?: bigint; stock?: bigint }>) =>
    xs.map((a) => [a.code, a.exDate, ...(a.cash === undefined ? [] : [D.toString(a.cash, 2), D.toString(a.stock!, 2)]), a.source].join(' ')).join('; ');
  const want =
    '2222 2031-03-05 0.00 0.00 twse-forecast; 3333 2031-03-06 1.50 0.50 twse-forecast; ' +
    '8103 2031-03-12 1.50 0.00 twse-forecast; ' +
    '5555 2031-03-05 0.00 0.20 tpex-forecast; 6666 2031-04-10 0.00 0.00 tpex-forecast; 7778 2031-03-11 0.80 0.00 tpex-forecast';
  if (fmt(later.events) !== want) fail(`parseAnnounced events: ${fmt(later.events)}`);
  if (fmt(later.rights) !== '1111 2031-03-04 twse-forecast; 8101 2031-03-04 twse-forecast; 4444 2031-03-04 tpex-forecast')
    fail(`parseAnnounced rights: ${fmt(later.rights)}`);
  // An earlier table: 7777 goes ex on 03-10 with its cash amount not announced
  // yet. The later table above no longer lists it.
  const earlier = parseAnnounced([], [
    { ExRrightsExDividendDate: '1200310', SecuritiesCompanyCode: '7777', ExRrightsExDividend: '除息', StockDividendRatio: '0.00000000', SubscriptionRatioToNewSharesIssued: '0.00000000', SubscriptionPricePerShare: '0.00', CashDividend: '尚未公告' },
  ]);

  // Three held 上櫃 stocks. 4444: capital-increase rights stored as a zero
  // forecast by the old parser, an older zero forecast nothing identifies, and
  // a past Yahoo dividend. 6666: an upcoming 息 without an amount. 7777: a
  // pending 息 without an amount that a later table drops.
  const db = open(join(home, 'dividend-announcements.sqlite'));
  const saved = process.env.FENHAO_UNOFFICIAL_QUOTES;
  try {
    initDatabase(db, { base: 'TWD' });
    const account = (name: string, assetClass: string) => {
      const r = saveAccount(db, { name, currency: 'TWD', assetClass, initialBalance: '0', ...(assetClass === 'cash' ? { deposit: true } : {}) });
      if (!r.ok || !r.id) throw new Error(r.error);
      return r.id;
    };
    const bank = account('Example bank', 'cash');
    const hold = (code: string, board = 'tpex') => {
      const acct = account(`Example holding ${code} ${board}`, 'equity');
      const sid = Number(
        db.prepare("INSERT INTO securities (name, asset_class, currency, quote_symbol, quote_source, auto_quote) VALUES (?, 'equity', 'TWD', ?, ?, 0)")
          .run(`Example ${code}`, code, board).lastInsertRowid,
      );
      const r = addEntry(db, { date: '2030-06-01', type: 'transfer', accountId: acct, toAccountId: bank, amount: '1' });
      if (!r.ok || !r.id) throw new Error(r.error);
      db.prepare("INSERT INTO trades (transaction_id, security_id, type, quantity) VALUES (?, ?, 'buy', '1000')").run(r.id, sid);
      return sid;
    };
    const rights = hold('4444');
    hold('6666');
    hold('7777');
    const put = db.prepare('INSERT INTO dividend_events (security_id, ex_date, cash_per_share, stock_per_share, source) VALUES (?, ?, ?, ?, ?)');
    put.run(rights, '2031-03-04', '0.000000', '0.000000', 'tpex-forecast');
    // Zero forecasts stored earlier for the rows the second table names: a
    // legacy rights row (8101) and pending 息 without an amount (the rest).
    put.run(hold('8101', 'twse'), '2031-03-04', '0.000000', '0.000000', 'twse-forecast');
    put.run(hold('8102', 'twse'), '2031-03-13', '0.000000', '0.000000', 'twse-forecast');
    put.run(hold('8103', 'twse'), '2031-03-12', '0.000000', '0.000000', 'twse-forecast');
    put.run(hold('8104', 'twse'), '2031-03-14', '0.000000', '0.000000', 'twse-forecast');
    put.run(hold('7778'), '2031-03-11', '0.000000', '0.000000', 'tpex-forecast');
    const stored = () =>
      (db.prepare(
        `SELECT s.quote_symbol AS code, e.ex_date, e.cash_per_share AS cash, e.source FROM dividend_events e
           JOIN securities s ON s.id = e.security_id WHERE s.quote_symbol IN ('7777', '7778', '8101', '8102', '8103', '8104')
          ORDER BY s.quote_symbol, e.ex_date`,
      ).all() as Array<{ code: string; ex_date: string; cash: string; source: string }>)
        .map((e) => `${e.code} ${e.ex_date} ${D.toString(D.parse(String(e.cash)), 2)} ${e.source}`).join('; ');
    put.run(rights, '2030-09-01', '0.000000', '0.000000', 'tpex-forecast');
    put.run(rights, '2030-08-01', '1.000000', '0', 'yahoo');
    const calendar = () => dividendCalendar(db, { today: '2031-03-20' }).map((r) => `${r.symbol} ${r.exDate} ${r.status}`).join('; ');

    process.env.FENHAO_UNOFFICIAL_QUOTES = 'none';
    let r = await refreshDividends(db, { announced: earlier });
    if (r.announced !== 1) fail(`first refresh stored ${r.announced} announcements, expected 1 (7777)`);
    const first = calendar();
    if (!first.includes('4444 2031-03-04') || !first.includes('4444 2030-09-01') || !first.includes('7777 2031-03-10 in_flight'))
      fail(`calendar after the first table: ${first}`);
    // A failed fetch and a successful empty table both leave stored rows alone.
    await refreshDividends(db, { announced: null });
    await refreshDividends(db, { announced: { events: [], rights: [] } });
    if (calendar() !== first) fail(`a failed or empty forecast table changed stored rows: ${calendar()}`);
    r = await refreshDividends(db, { announced: later });
    if (r.announced !== 3) fail(`second refresh stored ${r.announced} announcements for held stocks, expected 3 (6666, 7778, 8103)`);
    // Confirmed rights on either board go; a 權 without a subscription ratio
    // and a bare code and date change nothing; a cash amount without a type is
    // a dividend and updates the row.
    const want2 =
      '7777 2031-03-10 0.00 tpex-forecast; 7778 2031-03-11 0.80 tpex-forecast; 8102 2031-03-13 0.00 twse-forecast; ' +
      '8103 2031-03-12 1.50 twse-forecast; 8104 2031-03-14 0.00 twse-forecast';
    if (stored() !== want2) fail(`stored forecasts after the second table: ${stored()}`);
    const second = calendar();
    if (second.includes('4444 2031-03-04')) fail(`capital-increase rights named by the table stayed on the calendar: ${second}`);
    if (!second.includes('7777 2031-03-10 in_flight')) fail(`a pending 息 the later table omits was removed: ${second}`);
    if (!second.includes('4444 2030-09-01')) fail(`an unidentified zero forecast was removed: ${second}`);
    if (!second.includes('4444 2030-08-01') || !second.includes('6666 2031-04-10 upcoming')) fail(`calendar after the second table: ${second}`);

    // A forecast beside what Yahoo observed on the same day: the cash Yahoo saw stands,
    // the shares only the board reports are taken. One code on both boards, in either
    // order of creation, goes to its own board; a holding that moved boards is still found.
    const [tseFirst, otcSecond] = [hold('9001', 'twse'), hold('9001', 'tpex')];
    const [otcFirst, tseSecond] = [hold('9002', 'tpex'), hold('9002', 'twse')];
    const moved = hold('9003', 'twse');
    for (const sid of [tseFirst, tseSecond]) put.run(sid, '2031-03-18', '2.000000', '0', 'yahoo');
    const row = (code: string, date: string, cash: string, board = 'twse') =>
      ({ code, exDate: date, cash: D.parse(cash), stock: D.parse('0.5'), source: `${board}-forecast` }) as (typeof later.events)[number];
    await refreshDividends(db, { announced: { rights: [], events: [
      row('9001', '2031-03-18', '1.5'), row('9002', '2031-03-18', '1.5'),
      row('9001', '2031-03-19', '3'), row('9002', '2031-03-19', '4', 'tpex'), row('9003', '2031-03-19', '5', 'tpex'),
    ] } });
    const rowsOf = (sid: number) => (db.prepare('SELECT ex_date, cash_per_share, stock_per_share, source FROM dividend_events WHERE security_id = ? ORDER BY ex_date').raw().all(sid) as string[][]).map((x) => x.join(' ')).join('; ');
    const seen = '2031-03-18 2.000000 0.500000 yahoo';
    for (const [what, sid, expected] of [
      ['listed, lower id', tseFirst, `${seen}; 2031-03-19 3.000000 0.500000 twse-forecast`],
      ['its namesake on the other board', otcSecond, ''],
      ['listed, higher id', tseSecond, seen],
      ['OTC, lower id', otcFirst, '2031-03-19 4.000000 0.500000 tpex-forecast'],
      ['moved boards', moved, '2031-03-19 5.000000 0.500000 tpex-forecast'],
    ] as const)
      if (rowsOf(sid) !== expected) fail(`forecast beside an observed dividend, ${what}: ${rowsOf(sid)}`);
    const paid = dividendCalendar(db, { today: '2031-03-20' }).find((r) => r.securityId === tseFirst && r.exDate === '2031-03-18');
    if (!paid || D.toString(paid.cash, 2) !== '2000.00' || D.toString(paid.bonusShares, 0) !== '50') fail(`calendar amounts beside a forecast: ${paid && [D.toString(paid.cash, 2), D.toString(paid.bonusShares, 0)]}`);

    // Yahoo reads the day later, when the board no longer lists it: its cash, the announced shares.
    db.prepare("UPDATE securities SET quote_source = 'manual' WHERE id <> ?").run(moved);
    const realFetch = globalThis.fetch;
    process.env.FENHAO_UNOFFICIAL_QUOTES = 'yahoo';
    globalThis.fetch = (async () => Response.json({ chart: { result: [{ events: { dividends: { a: { date: Date.UTC(2031, 2, 19, 1) / 1000, amount: 4.8 } } } }] } })) as typeof fetch;
    try {
      await refreshDividends(db, { announced: null });
    } finally {
      globalThis.fetch = realFetch;
    }
    if (rowsOf(moved) !== '2031-03-19 4.800000 0.500000 yahoo') fail(`observed dividend over a forecast with shares: ${rowsOf(moved)}`);
  } finally {
    if (saved === undefined) delete process.env.FENHAO_UNOFFICIAL_QUOTES;
    else process.env.FENHAO_UNOFFICIAL_QUOTES = saved;
    db.close();
  }
  if (failures === before)
    ok('dividend announcements: only rows with a 權 type and a subscription ratio count as rights, and only the zero forecast they name is removed (both boards); a cash amount without a type is a dividend; ambiguous rows, a pending 息 a later table omits, an unidentified zero forecast and a stock dividend leave stored rows alone; failed and empty fetches change nothing');
}

/**
 * Structured note coupons on the coupon to-do (coupons.ts), on a ledger of its
 * own. An FCN of 150,000 USD at 7.2% monthly owes 900.00 a period from its
 * first coupon date; the money goes back to the account that paid for the note
 * until it has paid out once. Posting writes income under 投資收入:結構型商品,
 * not the bond category, and takes the period off the list; posting it again
 * is refused. A range accrual of 80,000 at 5.4% quarterly, with the reference
 * rate in range for 46 of the period's 92 days, is offered at half its 1,080.00
 * and says it is an estimate. Nothing past maturity, nothing for a closed note,
 * and the bond page lists none of it.
 *
 * A coupon credited late keeps its period: 03-31 posted on 04-13 leaves the
 * list, cannot be posted again, and leaves 04-30 due; one booked by hand still
 * settles its period by date, and a posting on record for one period does not
 * settle the next. Deleting the posting puts the period back. A monthly range
 * accrual from 01-31 estimates 03-31 over 02-28..03-31 (28 of 31 days: 108.39
 * on 12,000 at 12%), the period the schedule pays for.
 *
 * An agent that leaves coupon_date out (propose, confirm) posts the one open
 * period near the credit date, so 05-02 settles 04-30 once and 05-31 stays
 * due. And a posting from a second connection that commits just as this one
 * opens its transaction is seen inside it: one income, one sweep. One credited
 * outside the window of any scheduled date (03-31 on 04-13) is refused until
 * the agent names the period, then posts once and keeps its date.
 */
async function structuredCoupons(home: string): Promise<void> {
  console.log('\n▸ structured note coupons');
  const { open } = await import('../src/db.js');
  const { initDatabase } = await import('../src/init.js');
  const { saveAccount } = await import('../src/accounts.js');
  const { addEntry, deleteEntry } = await import('../src/entry.js');
  const { saveStructured } = await import('../src/structured.js');
  const { couponPeriod } = await import('../src/rates.js');
  const { dueCoupons, postCoupon, skipCoupon, listCouponSkips } = await import('../src/coupons.js');
  const { couponCards } = await import('../src/web/pages.js');
  const pagesFive = await import('../src/web/pages5.js');
  const { accountPage: accountPageFn } = await import('../src/web/pages3.js');
  const D = await import('../src/decimal.js');
  const before = failures;
  const db = open(join(home, 'structured-coupons.sqlite'));
  try {
    initDatabase(db, { base: 'TWD' });
    db.prepare("INSERT INTO fx_rates (date, base, quote, rate, source) VALUES ('2031-01-01', 'USD', 'TWD', '30', 'synthetic:check')").run();
    const account = (name: string, assetClass: string) => {
      const r = saveAccount(db, { name, currency: 'USD', assetClass, initialBalance: '0', ...(assetClass === 'cash' ? { deposit: true } : {}) });
      if (!r.ok || !r.id) throw new Error(r.error);
      return r.id;
    };
    const bank = account('Example USD bank', 'cash');
    const other = account('Example other USD bank', 'cash');
    const fcn = account('Example FCN', 'structured');
    const ra = account('Example range accrual', 'structured');
    const terms = (accountId: number, extra: Record<string, unknown>) => {
      const r = saveStructured(db, { accountId, currency: 'USD', couponFrequency: '12', ...extra } as Parameters<typeof saveStructured>[1]);
      if (!r.ok) throw new Error(`terms: ${r.error}`);
    };
    terms(fcn, { code: 'FX01', name: 'Example FCN', kind: 'fcn', notional: '150000', couponRate: '7.2', conversionLevel: '75', underlyings: [{ name: 'Example Co', symbol: 'EXA', initial: '100', date: '2030-12-15', source: 'synthetic' }], firstCouponDate: '2031-01-25', maturityDate: '2031-04-25', issueDate: '2030-12-20' });
    terms(ra, { code: 'RA01', name: 'Example range accrual', kind: 'range_accrual', notional: '80000', couponRate: '5.4', couponFrequency: '4', accrualStrike: '4', firstCouponDate: '2031-03-18', maturityDate: '2038-03-18', issueDate: '2030-12-18' });
    // Paid for from `bank`; `other` pays the range accrual's previous coupon out.
    for (const [to, from, date] of [[fcn, bank, '2030-12-20'], [ra, bank, '2030-12-18']] as const) {
      const r = addEntry(db, { date, type: 'transfer', accountId: from, toAccountId: to, amount: '1000' });
      if (!r.ok) throw new Error(r.error);
    }
    const r1 = addEntry(db, { date: '2031-03-20', type: 'transfer', accountId: ra, toAccountId: other, amount: '1' });
    if (!r1.ok) throw new Error(r1.error);
    // In range (≤ 4%) from 03-17, out of it from 05-03 to the end of the period: 46 of 92 days.
    for (const [date, rate] of [['2031-03-17', '0.03'], ['2031-05-03', '0.05'], ['2031-06-20', '0.05']])
      db.prepare("INSERT INTO reference_rates (series, date, rate, source) VALUES ('USD_SOFR_CMS_10Y', ?, ?, 'synthetic:check')").run(date, rate);

    const due = (today: string) => dueCoupons(db, { today, lookaheadDays: 45 });
    const feb = due('2031-02-26').filter((c) => c.accountId === fcn);
    const f = feb.find((c) => c.date === '2031-02-25');
    if (!f || f.kind !== 'structured' || D.format(f.amount, 2) !== '900.00' || f.sweepAccountId !== bank || f.note !== null)
      fail(`FCN 2031-02-25: ${JSON.stringify(f && { ...f, amount: D.format(f.amount, 2) })}`);
    if (feb.some((c) => c.date === '2031-01-25')) fail('FCN: a coupon more than a period back is still offered');
    if (!feb.some((c) => c.date === '2031-03-25')) fail('FCN: the next coupon inside the look-ahead is missing');
    if (due('2031-04-20').some((c) => c.accountId === fcn && c.date > '2031-04-25')) fail('FCN: a coupon after maturity is offered');

    const p = postCoupon(db, { accountId: fcn, couponDate: '2031-02-25', date: '2031-02-26', gross: '900', fee: '0', toAccountId: bank });
    if (!p.ok || p.ids?.length !== 2) fail(`FCN post: ${JSON.stringify(p)}`);
    else {
      const cat = db
        .prepare(`SELECT c.name FROM transaction_splits s JOIN categories c ON c.id = s.category_id WHERE s.transaction_id = ?`)
        .get(p.ids[0]) as { name: string } | undefined;
      const want = db
        .prepare(`SELECT c.name FROM category_roles r JOIN categories c ON c.id = r.category_id WHERE r.role = 'structured_coupon'`)
        .get() as { name: string } | undefined;
      if (!want || cat?.name !== want.name) fail(`FCN post: income under ${cat?.name}, expected the structured_coupon category ${want?.name}`);
      const sweep = db.prepare('SELECT to_account_id AS to_, amount FROM transactions WHERE id = ?').get(p.ids[1]) as { to_: number; amount: number };
      if (sweep.to_ !== bank || sweep.amount !== 90000) fail(`FCN post: sweep ${JSON.stringify(sweep)}`);
    }
    if (due('2031-02-26').some((c) => c.accountId === fcn && c.date === '2031-02-25')) fail('FCN: a posted coupon is still offered');
    const again = postCoupon(db, { accountId: fcn, couponDate: '2031-02-25', date: '2031-02-27', gross: '900', fee: '0', toAccountId: bank });
    if (again.ok) fail('FCN: the same period posted twice');

    // The next coupon date on 結構型商品 (FCN card, range accrual table) and on
    // each note's own account page, as of 2031-04-01.
    withClock('2031-04-01', () => {
      const { structuredPage } = pagesFive;
      const html = structuredPage(db);
      const raTable = html.slice(html.indexOf('區間計息型'));
      const raRow = raTable.slice(raTable.indexOf('>RA01<'), raTable.indexOf('</tr>', raTable.indexOf('>RA01<')));
      if (!raRow.includes('2031-06-18')) fail(`結構型商品: range accrual row has no next coupon 2031-06-18: ${raRow.replace(/<[^>]+>/g, ' ').slice(0, 160)}`);
      if (!/下一期配息<\/div><div class="tile-num ?">[^<]*<span class="hero-cur">2031-04-25/.test(html)) fail('結構型商品: FCN card lost its next coupon date');
      for (const [id, date] of [[ra, '2031-06-18'], [fcn, '2031-04-25']] as const) {
        const page = accountPageFn(db, new URLSearchParams({ id: String(id) }));
        if (!page.includes(`<div class="tile-label">下一期配息</div><div class="tile-num">${date}</div>`)) fail(`account ${id}: no 下一期配息 ${date} on the terms card`);
      }
    });
    // The account tile only while the note is held, in a ledger of its own:
    // quarterly notes from 2031-03-15 to 2032-03-15, funded with 1,000.
    // Called in full on 03-20 -> —; half redeemed -> still the date; no first
    // coupon date -> —; matured (as of 2032-04-01) -> —.
    {
      const tdb = open(join(home, 'structured-tile.sqlite'));
      try {
        initDatabase(tdb, { base: 'TWD' });
        const acc = (name: string, assetClass: string) => {
          const x = saveAccount(tdb, { name, currency: 'USD', assetClass, initialBalance: '0' });
          if (!x.ok || !x.id) throw new Error(x.error);
          return x.id;
        };
        const tbank = acc('Tile bank', 'cash');
        const note = (code: string, firstCouponDate?: string) => {
          const id = acc(`Tile ${code}`, 'structured');
          const x = saveStructured(tdb, { accountId: id, code, name: `Tile ${code}`, kind: 'other', currency: 'USD', notional: '1000', couponRate: '4', couponFrequency: '4', maturityDate: '2032-03-15', issueDate: '2030-12-15', ...(firstCouponDate ? { firstCouponDate } : {}) } as Parameters<typeof saveStructured>[1]);
          if (!x.ok) throw new Error(`terms ${code}: ${x.error}`);
          const f = addEntry(tdb, { date: '2030-12-15', type: 'transfer', accountId: tbank, toAccountId: id, amount: '1000' });
          if (!f.ok) throw new Error(f.error);
          return id;
        };
        const back = (id: number, amount: string) => {
          const x = addEntry(tdb, { date: '2031-03-20', type: 'transfer', accountId: id, toAccountId: tbank, amount });
          if (!x.ok) throw new Error(x.error);
        };
        const called = note('CL01', '2031-03-15');
        back(called, '1000');
        const partial = note('PR01', '2031-03-15');
        back(partial, '500');
        const undated = note('ND01');
        const tile = (id: number) =>
          /<div class="tile-label">下一期配息<\/div><div class="tile-num">([^<]*)<\/div>/.exec(accountPageFn(tdb, new URLSearchParams({ id: String(id) })))?.[1];
        const got = withClock('2031-04-01', () => [tile(called), tile(partial), tile(undated)]);
        if (JSON.stringify(got) !== JSON.stringify(['—', '2031-06-15', '—'])) fail(`account tile 2031-04-01 (called, half redeemed, no first date): ${JSON.stringify(got)}`);
        const late = withClock('2032-04-01', () => tile(partial));
        if (late !== '—') fail(`account tile after maturity: ${late}`);
      } finally {
        tdb.close();
      }
    }
    const r = due('2031-06-20').find((c) => c.accountId === ra && c.date === '2031-06-18');
    if (!r || D.format(r.amount, 2) !== '540.00' || !r.note || r.sweepAccountId !== other)
      fail(`range accrual 2031-06-18: ${JSON.stringify(r && { ...r, amount: D.format(r.amount, 2) })}`);

    // A range accrual with no day in range pays 0: closed without a row, and
    // it can be put back. A fixed coupon of 0 and a period not yet due are refused.
    {
      const rows = () => (db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n;
      const n0 = rows();
      const offered = () => due('2031-06-20').some((c) => c.accountId === ra && c.date === '2031-06-18');
      const zero = (accountId: number, couponDate: string | null, date: string, fee = '0') => withClock('2031-06-20', () => postCoupon(db, { accountId, couponDate, date, gross: '0.00', fee, toAccountId: bank }));
      const { unskipCoupon } = await import('../src/coupons.js');
      if (zero(fcn, '2031-03-25', '2031-03-26').ok) fail('a fixed FCN coupon of 0 was accepted');
      if (zero(ra, '2031-06-18', '2031-06-17').ok) fail('a zero coupon was closed before its date');
      if (zero(ra, null, '2031-06-20').ok) fail('a zero coupon without a period was accepted');
      if (zero(ra, '2031-06-18', '2031-06-20', '1').ok) fail('a zero coupon with a fee was accepted');
      if (zero(ra, '2031-06-01', '2031-06-20').ok) fail('a zero coupon on an unscheduled date was accepted');
      if (zero(ra, '2031-09-18', '2031-09-18').ok) fail('a zero coupon was closed before its date by dating it ahead');
      if (postCoupon(db, { accountId: ra, couponDate: '2031-06-18', date: '2031-06-20', gross: '', fee: '0', toAccountId: bank }).ok) fail('a blank coupon amount was accepted');
      if (!offered()) fail('a refused zero coupon left the list');
      const bond = account('Example zero bond', 'bond');
      db.prepare("INSERT INTO bond_terms (account_id, issuer, face_value, coupon_rate, coupon_frequency, maturity_date, source) VALUES (?, 'Example Co', 100000, '0.05', 2, '2035-06-18', 'synthetic')").run(bond);
      if (!due('2031-06-20').some((c) => c.accountId === bond) || zero(bond, '2031-06-18', '2031-06-20').ok) fail('a bond coupon of 0 was accepted');
      db.prepare('DELETE FROM bond_terms WHERE account_id = ?').run(bond);
      // No day in range at all: the list itself offers 0.00.
      const out = account('Example all out of range', 'structured');
      terms(out, { code: 'RA09', name: 'Example all out of range', kind: 'range_accrual', notional: '80000', couponRate: '5.4', couponFrequency: '4', accrualStrike: '2', firstCouponDate: '2031-03-18', maturityDate: '2038-03-18', issueDate: '2030-12-18' });
      const none = due('2031-06-20').find((c) => c.accountId === out && c.date === '2031-06-18');
      if (!none || D.toString(none.amount, 2) !== '0.00' || !zero(out, '2031-06-18', '2031-06-20').zero) fail(`a range accrual with no day in range: ${none && D.toString(none.amount, 2)}`);
      const z = zero(ra, '2031-06-18', '2031-06-20');
      const kept = listCouponSkips(db).find((k) => k.accountId === ra && k.couponDate === '2031-06-18');
      if (!z.ok || !z.zero || z.ids?.length || rows() !== n0 || offered() || kept?.reason !== '這一期利息為 0')
        fail(`zero range-accrual coupon: ${JSON.stringify({ z, rows: rows() - n0, offered: offered(), kept })}`);
      if (!couponCards(db, 'structured', new URLSearchParams({ zero: '1' })).includes('已結清')) fail('/structured: no message after a zero coupon');
      // Closed means closed: a second 0 keeps the record, a real amount needs the
      // period put back first, named or inferred, from the page or an agent.
      const pay = (couponDate: string | null) => postCoupon(db, { accountId: ra, couponDate, date: '2031-06-20', gross: '540', fee: '0', toAccountId: bank });
      const { proposeDividend } = await import('../src/mcp/changes.js');
      const { confirmDraft } = await import('../src/mcp/drafts.js');
      const who = { id: 'stdio', label: 'check', canWrite: true, transport: 'stdio' as const };
      const ask = () => proposeDividend(db, who, { kind: 'coupon', account: 'Example range accrual', gross: '540', date: '2031-06-20', to_account: 'Example USD bank' } as Parameters<typeof proposeDividend>[2]);
      const refusal = (fn: () => unknown) => { try { fn(); return ''; } catch (e) { return e instanceof Error ? e.message : String(e); } };
      db.prepare("UPDATE coupon_skips SET reason = 'kept reason' WHERE account_id = ? AND coupon_date = '2031-06-18'").run(ra);
      const twice = [zero(ra, '2031-06-18', '2031-06-20'), pay('2031-06-18'), pay(null)];
      const reason = listCouponSkips(db).find((k) => k.accountId === ra)?.reason;
      if (twice.some((x) => x.ok || !/kept reason.*請先放回/.test(x.error ?? '')) || reason !== 'kept reason' || rows() !== n0)
        fail(`posting over a closed period: ${JSON.stringify({ twice, reason, rows: rows() - n0 })}`);
      if (!/請先放回/.test(refusal(ask))) fail('an agent may post over a closed period');
      unskipCoupon(db, ra, '2031-06-18');
      if (!offered()) fail('a zero coupon put back is not offered again');
      // Proposed while open, closed on the page before the agent confirms.
      const draft = (ask().data as { draft_id: string }).draft_id;
      if (!zero(ra, '2031-06-18', '2031-06-20').ok) fail('closing a period again after putting it back');
      if (!/請先放回/.test(refusal(() => confirmDraft(db, who, draft))) || rows() !== n0) fail('a draft was confirmed over a period closed meanwhile');
      unskipCoupon(db, ra, '2031-06-18');
      const paid = pay('2031-06-18');
      const after = zero(ra, '2031-06-18', '2031-06-20');
      if (!paid.ok || after.ok || !/已經記過了/.test(after.error ?? '') || listCouponSkips(db).some((k) => k.accountId === ra))
        fail(`put back, paid, then zero: ${JSON.stringify({ paid, after })}`);
      if (paid.ids?.length) deleteEntry(db, paid.ids[0]!);
      if (rows() !== n0 || !offered()) fail('deleting the payment does not put the period back');
      db.prepare('UPDATE structured_products SET coupon_conditional = 1 WHERE account_id = ?').run(fcn);
      const c = zero(fcn, '2031-03-25', '2031-03-26');
      if (!c.ok || !c.zero) fail(`a conditional FCN coupon of 0 was refused: ${c.error}`);
      unskipCoupon(db, fcn, '2031-03-25');
      const posted = zero(fcn, '2031-02-25', '2031-02-26');
      if (posted.ok || !/已經記過了/.test(posted.error ?? '') || listCouponSkips(db).some((k) => k.accountId === fcn)) fail(`a posted period was closed as zero: ${JSON.stringify(posted)}`);
      db.prepare('UPDATE structured_products SET coupon_conditional = 0 WHERE account_id = ?').run(fcn);
    }

    const sk = skipCoupon(db, { accountId: fcn, couponDate: '2031-03-25', reason: 'synthetic: exited early' });
    if (!sk.ok || listCouponSkips(db).find((k) => k.couponDate === '2031-03-25')?.kind !== 'structured') fail('skipping an FCN coupon is not filed under structured');
    if (due('2031-03-27').some((c) => c.accountId === fcn && c.date === '2031-03-25')) fail('FCN: a skipped coupon is still offered');

    // Late credit, by hand, and the next period.
    const late = account('Example late FCN', 'structured');
    terms(late, { code: 'FX02', name: 'Example late FCN', kind: 'fcn', notional: '12000', couponRate: '12', conversionLevel: '70', underlyings: [{ name: 'Example Co', symbol: 'EXA', initial: '100', date: '2030-12-15', source: 'synthetic' }], firstCouponDate: '2031-01-31', maturityDate: '2031-12-31', issueDate: '2030-12-31' });
    const lateDue = (today: string) => due(today).filter((c) => c.accountId === late).map((c) => c.date);
    const post = (couponDate: string, date: string) => postCoupon(db, { accountId: late, couponDate, date, gross: '120', fee: '0', toAccountId: bank });
    const rowsOf = () => db.prepare("SELECT type, COUNT(*) AS n FROM transactions WHERE account_id = ? GROUP BY type ORDER BY type").all(late) as Array<{ type: string; n: number }>;
    const mar = post('2031-03-31', '2031-04-13');
    if (!mar.ok) fail(`late FCN: posting 03-31 on 04-13 refused: ${mar.error}`);
    if (lateDue('2031-04-14').includes('2031-03-31')) fail('late FCN: 03-31 posted on 04-13 is still offered');
    if (!lateDue('2031-04-14').includes('2031-04-30')) fail('late FCN: 04-30 is no longer due after 03-31 was posted late');
    if (post('2031-03-31', '2031-04-13').ok) fail('late FCN: 03-31 posted twice');
    if (JSON.stringify(rowsOf()) !== JSON.stringify([{ type: 'income', n: 1 }, { type: 'transfer', n: 1 }]))
      fail(`late FCN: rows after a refused repeat ${JSON.stringify(rowsOf())}`);
    // By hand, two days after 04-30: settles 04-30 by its date.
    if (!addEntry(db, { date: '2031-05-02', type: 'income', accountId: late, amount: '120' }).ok) fail('late FCN: hand entry');
    if (lateDue('2031-05-03').includes('2031-04-30')) fail('late FCN: an income booked by hand two days after 04-30 does not settle it');
    // 05-31 posted on 06-20, inside 06-30's window: on record as May's, so June stays due.
    if (!post('2031-05-31', '2031-06-20').ok) fail('late FCN: posting 05-31 on 06-20');
    if (!lateDue('2031-07-01').includes('2031-06-30')) fail("late FCN: May's late posting settled June too");
    // Deleting the March posting puts March back.
    if (mar.ok && !deleteEntry(db, mar.ids![0]!).ok) fail('late FCN: deleting the 03-31 posting');
    if (!lateDue('2031-04-14').includes('2031-03-31')) fail('late FCN: deleting the 03-31 posting does not put it back');
    if (db.prepare("SELECT 1 FROM coupon_postings WHERE account_id = ? AND coupon_date = '2031-03-31'").get(late)) fail('late FCN: the deleted posting is still on record');

    // A monthly range accrual from a month-end: the period ends where the schedule does.
    const p0 = couponPeriod('2031-01-31', 12, '2031-03-30');
    if (p0.start !== '2031-02-28' || p0.end !== '2031-03-31') fail(`couponPeriod from 01-31 at 03-30: ${p0.start}..${p0.end}`);
    const ra2 = account('Example month-end accrual', 'structured');
    terms(ra2, { code: 'RA02', name: 'Example month-end accrual', kind: 'range_accrual', notional: '12000', couponRate: '12', accrualStrike: '4', firstCouponDate: '2031-01-31', maturityDate: '2033-01-31', issueDate: '2030-12-31' });
    db.prepare("UPDATE structured_products SET accrual_series = 'SYNTHETIC_CHECK' WHERE account_id = ?").run(ra2);
    for (const [date, rate] of [['2031-02-28', '0.03'], ['2031-03-28', '0.05'], ['2031-04-01', '0.05']])
      db.prepare("INSERT INTO reference_rates (series, date, rate, source) VALUES ('SYNTHETIC_CHECK', ?, ?, 'synthetic:check')").run(date, rate);
    const m31 = due('2031-04-02').find((c) => c.accountId === ra2 && c.date === '2031-03-31');
    if (!m31 || D.format(m31.amount, 2) !== '108.39') fail(`month-end accrual 03-31: ${m31 ? D.format(m31.amount, 2) : 'not offered'}, expected 108.39 (28/31 of 120)`);

    // An agent posting without coupon_date.
    const { proposeDividend } = await import('../src/mcp/changes.js');
    const { confirmDraft } = await import('../src/mcp/drafts.js');
    const agent = { id: 'stdio', label: 'check', canWrite: true, transport: 'stdio' as const };
    const agentFcn = account('Example agent FCN', 'structured');
    terms(agentFcn, { code: 'FX03', name: 'Example agent FCN', kind: 'fcn', notional: '12000', couponRate: '12', conversionLevel: '70', underlyings: [{ name: 'Example Co', symbol: 'EXA', initial: '100', date: '2030-12-15', source: 'synthetic' }], firstCouponDate: '2031-01-30', maturityDate: '2031-12-30', issueDate: '2030-12-30' });
    const ap = proposeDividend(db, agent, { kind: 'coupon', account: 'Example agent FCN', gross: '120', date: '2031-05-02', to_account: 'Example USD bank' } as Parameters<typeof proposeDividend>[2]);
    confirmDraft(db, agent, (ap.data as { draft_id: string }).draft_id);
    const agentDue = due('2031-05-03').filter((c) => c.accountId === agentFcn).map((c) => c.date);
    const rec = db.prepare('SELECT coupon_date AS d FROM coupon_postings WHERE account_id = ?').all(agentFcn) as Array<{ d: string }>;
    if (agentDue.includes('2031-04-30') || !agentDue.includes('2031-05-30') || JSON.stringify(rec) !== '[{"d":"2031-04-30"}]')
      fail(`agent coupon credited 05-02 without coupon_date: due ${agentDue.join(', ')}, recorded ${JSON.stringify(rec)}`);
    const webAgain = postCoupon(db, { accountId: agentFcn, couponDate: '2031-04-30', date: '2031-05-02', gross: '120', fee: '0', toAccountId: bank });
    const incomes = (db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE account_id = ? AND type = 'income'").get(agentFcn) as { n: number }).n;
    if (webAgain.ok || incomes !== 1) fail(`04-30 posted again from the list after the agent posted it (${incomes} incomes)`);

    // Credited past the window of every scheduled date, period omitted: ask for it, write nothing.
    const lateAgent = account('Example late agent FCN', 'structured');
    terms(lateAgent, { code: 'FX04', name: 'Example late agent FCN', kind: 'fcn', notional: '12000', couponRate: '12', conversionLevel: '70', underlyings: [{ name: 'Example Co', symbol: 'EXA', initial: '100', date: '2030-12-15', source: 'synthetic' }], firstCouponDate: '2031-01-31', maturityDate: '2031-12-31', issueDate: '2030-12-31' });
    const count = () => (db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?').get(lateAgent) as { n: number }).n;
    let asked = '';
    try {
      proposeDividend(db, agent, { kind: 'coupon', account: 'Example late agent FCN', gross: '120', date: '2031-04-13', to_account: 'Example USD bank' } as Parameters<typeof proposeDividend>[2]);
    } catch (e) {
      asked = e instanceof Error ? e.message : String(e);
    }
    if (!/請指定這筆是哪一期|name the period/.test(asked) || count() !== 0)
      fail(`agent coupon credited 04-13 without coupon_date: ${asked || 'accepted'}, ${count()} rows written`);
    const named = proposeDividend(db, agent, { kind: 'coupon', account: 'Example late agent FCN', gross: '120', date: '2031-04-13', coupon_date: '2031-03-31', to_account: 'Example USD bank' } as Parameters<typeof proposeDividend>[2]);
    confirmDraft(db, agent, (named.data as { draft_id: string }).draft_id);
    const lateAgentDue = due('2031-04-14').filter((c) => c.accountId === lateAgent).map((c) => c.date);
    const repost = postCoupon(db, { accountId: lateAgent, couponDate: '2031-03-31', date: '2031-04-13', gross: '120', fee: '0', toAccountId: bank });
    const kept = db.prepare('SELECT type, date FROM transactions WHERE account_id = ? ORDER BY id').all(lateAgent) as Array<{ type: string; date: string }>;
    if (lateAgentDue.includes('2031-03-31') || !lateAgentDue.includes('2031-04-30') || repost.ok ||
        JSON.stringify(kept) !== JSON.stringify([{ type: 'income', date: '2031-04-13' }, { type: 'transfer', date: '2031-04-13' }]))
      fail(`agent coupon 03-31 named, credited 04-13: due ${lateAgentDue.join(', ')}, repost ${repost.ok}, rows ${JSON.stringify(kept)}`);

    // A second connection commits the same period just as this one opens its transaction.
    const second = open(join(home, 'structured-coupons.sqlite'));
    try {
      const realTx = db.transaction.bind(db);
      let raced: { ok: boolean; ids?: number[] } | null = null;
      const race = () => {
        if (raced) return;
        raced = postCoupon(second, { accountId: agentFcn, couponDate: '2031-07-30', date: '2031-07-31', gross: '120', fee: '0', toAccountId: bank });
      };
      (db as unknown as { transaction: unknown }).transaction = (fn: (...a: unknown[]) => unknown) => {
        const tx = realTx(fn);
        const wrap = Object.assign((...a: unknown[]) => (race(), tx(...a)), {
          immediate: (...a: unknown[]) => (race(), tx.immediate(...a)),
          deferred: (...a: unknown[]) => (race(), tx.deferred(...a)),
          exclusive: (...a: unknown[]) => (race(), tx.exclusive(...a)),
        });
        return wrap;
      };
      const mine = postCoupon(db, { accountId: agentFcn, couponDate: '2031-07-30', date: '2031-07-31', gross: '120', fee: '0', toAccountId: bank });
      (db as unknown as { transaction: unknown }).transaction = realTx;
      const r = raced as { ok: boolean; ids?: number[] } | null;
      const july = db.prepare("SELECT type, COUNT(*) AS n FROM transactions WHERE account_id = ? AND date = '2031-07-31' GROUP BY type ORDER BY type").all(agentFcn);
      const recJul = db.prepare("SELECT transaction_id AS id FROM coupon_postings WHERE account_id = ? AND coupon_date = '2031-07-30'").get(agentFcn) as { id: number } | undefined;
      if (!r?.ok || mine.ok || JSON.stringify(july) !== JSON.stringify([{ type: 'income', n: 1 }, { type: 'transfer', n: 1 }]) || recJul?.id !== r.ids?.[0])
        fail(`concurrent posting of 07-30: other ${JSON.stringify(r)}, this ${JSON.stringify(mine)}, rows ${JSON.stringify(july)}, record ${JSON.stringify(recJul)}`);
    } finally {
      second.close();
    }

    // Pages: the bond page lists none of it; the structured page posts back to itself, amount editable.
    const now = ledgerToday();
    db.prepare("UPDATE structured_products SET first_coupon_date = ?, maturity_date = '2099-01-01' WHERE account_id = ?").run(now, fcn);
    const sHtml = couponCards(db, 'structured');
    const bHtml = couponCards(db, 'bond');
    if (!sHtml.includes(`name="couponDate" value="${now}"`) || !/name="back" value="\/structured"/.test(sHtml) || !/type="text" name="gross"/.test(sHtml))
      fail('/structured: the FCN coupon form is missing, does not come back to /structured, or the amount is not editable');
    if (bHtml.includes('Example FCN')) fail('/bonds lists a structured note coupon');
    db.prepare('UPDATE accounts SET is_closed = 1 WHERE id = ?').run(fcn);
    if (dueCoupons(db, { lookaheadDays: 45 }).some((c) => c.accountId === fcn)) fail('a closed note is still offered');
  } finally {
    db.close();
  }
  if (failures === before)
    ok('FCN 900.00 from its first coupon to maturity, back to the account that paid for it, posted as a structured coupon once; range accrual 540.00 (46/92) as an estimate; skips, closed notes, the bond page; ' +
      'a late credit keeps its period (03-31 on 04-13: once, 04-30 still due, delete puts it back), hand entries by date; month-end accrual 108.39 over 02-28..03-31; ' +
      'an agent without coupon_date settles the open period (05-02 -> 04-30, once) and is asked for one outside every window (04-13); a second connection racing the same period leaves one posting');
}

/**
 * Passcode and sessions (passcode.ts, web/auth.ts), on a second server with a
 * passcode of its own:
 *   - a hand-typed `.passcode` is replaced by its scrypt hash on start (0600),
 *     a short one keeps working and is flagged on /health;
 *   - the session secret is random, 0600, and not created without a passcode;
 *   - the cookie: v2, HttpOnly, SameSite=Strict, 30 days, Secure only behind a
 *     trusted HTTPS proxy; a tampered or expired one is refused;
 *   - changing the passcode ends other sessions and keeps this one; 登出所有裝置
 *     ends all; LEDGER_PASSCODE gives the same session key across restarts;
 *   - failed /mcp bearer attempts and failed logins share one per-address slowdown.
 */
async function passcodeAuth(home: string, env: NodeJS.ProcessEnv): Promise<void> {
  console.log('\n▸ passcode and sessions');
  const { existsSync, statSync, writeFileSync, mkdirSync } = await import('node:fs');
  const P = await import('../src/passcode.js');
  const A = await import('../src/web/auth.js');

  // The main server has no passcode: it made no secret, and loopback needs none.
  if (existsSync(join(home, '.session-secret'))) fail('a session secret was created on an instance without a passcode');

  // Records.
  const rec = P.hashPasscode('correct horse');
  const line = P.formatRecord(rec);
  const back = P.parseRecord(line);
  if (!back || P.formatRecord(back) !== line || rec.weak) fail(`record round trip: ${line}`);
  if (!(await P.verifyPasscode('correct horse', rec)) || (await P.verifyPasscode('correct horsf', rec))) fail('verifyPasscode');
  if (!P.hashPasscode('short').weak) fail('a 5-character passcode is not flagged weak');
  if (P.parseRecord('scrypt$1$N=1073741824,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$' + 'A'.repeat(43))) fail('parseRecord accepts absurd parameters');
  if (P.setPasscode('seven77', join(home, 'unused-passcode')).ok) fail('a 7-character new passcode was accepted');

  // LEDGER_PASSCODE: hashed in memory, same record (and so same sessions) after a restart.
  const savedEnv = { pc: process.env.LEDGER_PASSCODE, home: process.env.LEDGER_HOME, trust: process.env.FENHAO_TRUST_PROXY };
  const envHome = join(home, 'auth-env');
  mkdirSync(envHome, { recursive: true });
  try {
    process.env.LEDGER_HOME = envHome;
    process.env.LEDGER_PASSCODE = 'env passcode 123';
    const a1 = A.loadAuth(() => undefined)!;
    const a2 = A.loadAuth(() => undefined)!;
    if (!a1 || a1.fp !== a2.fp || a1.source !== 'env') fail('LEDGER_PASSCODE does not give a stable session key');
    if (!(await A.passcodeMatches('env passcode 123', a1))) fail('LEDGER_PASSCODE does not verify');
    if (existsSync(join(envHome, '.passcode'))) fail('LEDGER_PASSCODE was written to disk');
    // Secure only when a trusted proxy says https.
    const req = (h: Record<string, string>) => ({ headers: h }) as unknown as import('node:http').IncomingMessage;
    delete process.env.FENHAO_TRUST_PROXY;
    if (A.viaHttps(req({ 'x-forwarded-proto': 'https' }))) fail('X-Forwarded-Proto believed without FENHAO_TRUST_PROXY');
    process.env.FENHAO_TRUST_PROXY = '1';
    if (!A.viaHttps(req({ 'x-forwarded-proto': 'https, http' })) || A.viaHttps(req({ 'x-forwarded-proto': 'http' }))) fail('viaHttps with a trusted proxy');
    if (!/; Secure$/.test(A.makeCookie(a1, true)) || /Secure/.test(A.makeCookie(a1, false))) fail('Secure flag');
  } finally {
    for (const [k, v] of [['LEDGER_PASSCODE', savedEnv.pc], ['LEDGER_HOME', savedEnv.home], ['FENHAO_TRUST_PROXY', savedEnv.trust]] as const)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }

  // A server with a hand-typed short passcode.
  const pcHome = join(home, 'auth');
  mkdirSync(pcHome, { recursive: true });
  const tsx = join(APP, 'node_modules/.bin/tsx');
  const childEnv: NodeJS.ProcessEnv = { ...env, LEDGER_HOME: pcHome };
  delete childEnv.LEDGER_PASSCODE;
  const init = spawnSync(tsx, ['src/cli.ts', 'init'], { cwd: APP, env: childEnv, encoding: 'utf8' });
  if (init.status !== 0) return fail(`init for the passcode server: ${init.stderr}`);
  writeFileSync(join(pcHome, '.passcode'), 'abc123\n', { mode: 0o644 });
  const port = await freePort();
  const server = spawn(tsx, ['src/web/server.ts'], { cwd: APP, env: { ...childEnv, PORT: String(port) }, stdio: 'pipe' });
  let log = '';
  server.stdout?.on('data', (b: Buffer) => (log += b.toString()));
  server.stderr?.on('data', (b: Buffer) => (log += b.toString()));
  const base = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        await fetch(base + '/login');
        break;
      } catch {
        if (Date.now() > deadline) throw new Error(`passcode server did not start:\n${log}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const stored = readFileSync(join(pcHome, '.passcode'), 'utf8');
    const mode = (f: string) => statSync(f).mode & 0o777;
    if (!/^scrypt\$1\$N=32768,r=8,p=1,weak=1\$/.test(stored) || stored.includes('abc123')) fail(`the plaintext passcode was not replaced by its hash: ${stored}`);
    if (mode(join(pcHome, '.passcode')) !== 0o600) fail(`.passcode mode ${mode(join(pcHome, '.passcode')).toString(8)}`);
    if (!/改存成 scrypt 雜湊/.test(log)) fail('the passcode migration was not logged');
    const secretFile = join(pcHome, '.session-secret');
    if (!existsSync(secretFile) || mode(secretFile) !== 0o600 || !/^[0-9a-f]{64}\n$/.test(readFileSync(secretFile, 'utf8'))) fail('session secret missing, not 0600 or not 32 random bytes');

    const get = (path: string, cookie?: string) => fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
    const post = (path: string, body: Record<string, string>, cookie?: string, headers: Record<string, string> = {}) =>
      fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}), ...headers }, body: new URLSearchParams(body).toString() });
    const isLogin = async (r: Response) => /name="passcode"/.test(await r.text());
    const loginHtml = await (await get('/')).text();
    if (!/name="passcode"/.test(loginHtml)) fail('no login page without a cookie');
    if (INLINE_CODE.test(loginHtml) || !/\/static\/login\.css\?v=/.test(loginHtml)) fail('the login page carries inline code or lacks its stylesheet');
    if ((await get('/static/login.css')).status !== 200) fail('login.css is not served before login');

    if (!(await isLogin(await post('/login', { passcode: 'wrong one' })))) fail('a wrong passcode logged in');
    const ok1 = await post('/login', { passcode: 'abc123' });
    const sc = ok1.headers.get('set-cookie') ?? '';
    if (ok1.status !== 303 || !/^ledger_auth=v2\.\d+\.[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/.test(sc)) fail(`login cookie: ${ok1.status} ${sc}`);
    const c1 = sc.split(';')[0]!;
    if (await isLogin(await get('/', c1))) fail('the session cookie is not accepted');
    const tampered = c1.slice(0, -1) + (c1.endsWith('A') ? 'B' : 'A');
    if (!(await isLogin(await get('/', tampered)))) fail('a tampered cookie was accepted');
    const oldFormat = `ledger_auth=${Date.now() + 86_400_000}.${'0'.repeat(64)}`;
    if (!(await isLogin(await get('/', oldFormat)))) fail('an old-format cookie was accepted');
    // Expired: signed with the real secret, dated 31 days ago.
    process.env.LEDGER_HOME = pcHome;
    let state: ReturnType<typeof A.loadAuth>;
    try {
      state = A.loadAuth(() => undefined);
    } finally {
      if (savedEnv.home === undefined) delete process.env.LEDGER_HOME;
      else process.env.LEDGER_HOME = savedEnv.home;
    }
    const expired = A.makeCookie(state!, false, Date.now() - 31 * 86_400_000).split(';')[0]!;
    const fresh = A.makeCookie(state!, false).split(';')[0]!;
    if (!(await isLogin(await get('/', expired)))) fail('an expired cookie was accepted');
    if (await isLogin(await get('/', fresh))) fail('a cookie made with the stored secret is refused');

    const health = await (await get('/health', c1)).text();
    if (!/少於 8 個字/.test(health)) fail('/health does not flag the short passcode');
    if (!/通行碼與登入/.test(await (await get('/settings', c1)).text())) fail('/settings has no passcode section');

    // Cross-site POSTs to the session settings are refused like any other.
    if ((await post('/settings/logout-all', {}, c1, { 'sec-fetch-site': 'cross-site' })).status !== 403) fail('cross-site logout-all not refused');

    // Change: wrong current, too short, mismatch -> refused; then a real change.
    const refusedWith = async (body: Record<string, string>, re: RegExp, what: string) => {
      const r = await post('/settings/passcode', body, c1);
      const loc = decodeURIComponent(r.headers.get('location') ?? '');
      if (!re.test(loc)) fail(`${what}: ${r.status} ${loc}`);
    };
    await refusedWith({ current: 'nope', next: 'long passcode 1', confirm: 'long passcode 1' }, /pcerror=目前的通行碼不對/, 'wrong current passcode');
    await refusedWith({ current: 'abc123', next: 'short', confirm: 'short' }, /pcerror=通行碼至少要 8 個字/, 'short new passcode');
    await refusedWith({ current: 'abc123', next: 'long passcode 1', confirm: 'long passcode 2' }, /pcerror=兩次輸入/, 'mismatched confirmation');
    const ch = await post('/settings/passcode', { current: 'abc123', next: 'long passcode 1', confirm: 'long passcode 1' }, c1);
    const c2 = (ch.headers.get('set-cookie') ?? '').split(';')[0]!;
    if (ch.status !== 303 || !c2.startsWith('ledger_auth=v2.')) fail(`passcode change: ${ch.status} ${ch.headers.get('location')}`);
    if (!(await isLogin(await get('/', c1)))) fail('the old session survived a passcode change');
    if (await isLogin(await get('/', c2))) fail('the changing device was signed out');
    if (/weak=1/.test(readFileSync(join(pcHome, '.passcode'), 'utf8'))) fail('the new passcode is still flagged weak');
    if (/少於 8 個字/.test(await (await get('/health', c2)).text())) fail('/health still flags the passcode after the change');
    if (!(await isLogin(await post('/login', { passcode: 'abc123' })))) fail('the old passcode still logs in');

    // Log out everywhere: every cookie, this one included.
    const secretBefore = readFileSync(secretFile, 'utf8');
    const lo = await post('/settings/logout-all', {}, c2);
    if (lo.status !== 303 || !/Max-Age=0/.test(lo.headers.get('set-cookie') ?? '')) fail(`logout-all: ${lo.status}`);
    if (!(await isLogin(await get('/', c2)))) fail('a session survived 登出所有裝置');
    if (readFileSync(secretFile, 'utf8') === secretBefore) fail('登出所有裝置 did not replace the session secret');
    const c3 = ((await post('/login', { passcode: 'long passcode 1' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    if (await isLogin(await get('/', c3))) fail('cannot log in after 登出所有裝置');

    // Shared slowdown: five free failures, then a second per extra one -- /mcp bearer and login alike.
    const mcp = (token: string) =>
      fetch(base + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    // Earlier wrong passcodes on this address count too (the wrong logins and the wrong current one above).
    const timed = async (fn: () => Promise<Response>) => {
      const t = Date.now();
      const r = await fn();
      await r.text();
      return { ms: Date.now() - t, status: r.status };
    };
    let first: { ms: number; status: number } | null = null;
    for (let i = 0; i < 6; i++) {
      const r = await timed(() => mcp('fh_' + 'x'.repeat(43)));
      if (r.status !== 401) fail(`bad bearer ${i}: HTTP ${r.status}`);
      first ??= r;
    }
    const slowed = await timed(() => mcp('fh_' + 'y'.repeat(43)));
    const slowLogin = await timed(() => post('/login', { passcode: 'still wrong' }));
    if (slowed.ms < 900) fail(`bad bearer tokens are not slowed down (${slowed.ms} ms)`);
    if (slowLogin.ms < 900) fail(`a login after failed bearer tokens is not slowed down (${slowLogin.ms} ms): the throttle is not shared`);
    if (/Error|error:/.test(log)) fail(`passcode server logged errors:\n${log}`);
    ok(`hash on start (0600, weak flagged), secret 0600, cookie v2 Strict/HttpOnly/30d, tamper/expiry refused, change and logout-all end sessions, /mcp and login share the slowdown (${slowed.ms}/${slowLogin.ms} ms)`);
  } finally {
    server.kill();
  }
}

/**
 * The demo on several dates. Its fund purchases once rounded the units half-up,
 * which overspent the 5,000 debit whenever the day's NAV put a 5 in the fifth
 * decimal, so `npm run demo` failed on some DEMO_TODAYs (2026-11-06) and not
 * others. Built in memory, about a second each.
 */
async function demoDates(): Promise<void> {
  console.log('\n▸ demo ledger on several dates');
  const { open } = await import('../src/db.js');
  const { initDatabase } = await import('../src/init.js');
  const { generateDemo } = await import('../src/demo.js');
  const { netWorthFrom } = await import('../src/networth.js');
  const { allStructured, underlyings } = await import('../src/structured.js');
  const { balanceOn } = await import('../src/assertions.js');
  const D = await import('../src/decimal.js');

  // 5000 / 3 = 1666.66666...: half-up gives 1666.6667, which costs 5000.0001.
  if (D.divDown(D.parse('5000'), D.parse('3'), 4) !== D.parse('1666.6666')) fail('divDown 5000 / 3');
  if (D.mul(D.divDown(D.parse('5000'), D.parse('10.4567'), 4), D.parse('10.4567')) > D.parse('5000')) fail('divDown overspends');
  if (D.divDown(D.parse('-1'), D.parse('3'), 2) !== D.parse('-0.34')) fail('divDown floors negatives');

  const dates = ['2026-11-06', '2026-11-05', '2026-02-28', '2025-07-04', '2024-02-29', '2027-01-01', '2028-12-31'];
  for (const today of dates) {
    const db = open(':memory:');
    try {
      initDatabase(db);
      generateDemo(db, { today });
      const nw = netWorthFrom(db, today);
      if (nw.total <= D.ZERO || nw.unconverted.length) fail(`demo ${today}: net worth ${D.format(nw.total, 0)}, unconverted ${nw.unconverted.length}`);
      // The two FCNs always tell apart, and neither has met its early-exit terms.
      const room = allStructured(db).filter((p) => p.kind === 'fcn').map((p) => {
        const us = underlyings(db, p);
        if (us.every((u) => u.locked)) fail(`demo ${today}: ${p.code} would have been called early`);
        if (balanceOn(db, p.account_id, today) !== D.fromMinor(p.notional)) fail(`demo ${today}: ${p.code} holds ${D.format(balanceOn(db, p.account_id, today), 2)}`);
        return Math.min(...us.map((u) => 1 - Number(p.conversion_level) / Number(D.toString(u.ratio!, 6))));
      });
      if (room.length !== 2 || !(room[0]! > 0.3) || !(room[1]! > 0 && room[1]! < 0.1)) fail(`demo ${today}: room above the conversion prices ${room}`);
    } catch (e) {
      fail(`demo with DEMO_TODAY=${today}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      db.close();
    }
  }
  ok(`demo builds on ${dates.length} dates (${dates.join(', ')})`);
}

/**
 * The base (reporting) currency:
 *   - `demo --base USD`: every page 200, converted labels say USD (the tax page
 *     stays TWD on purpose), net worth equals the TWD demo's at the demo rate,
 *     health green;
 *   - changing the base of a populated ledger: refused without confirm, cross
 *     rates derived, the same net worth, and switching back is lossless;
 *     a missing rate history shows on /health.
 */
async function baseCurrency(home: string, env: NodeJS.ProcessEnv): Promise<void> {
  console.log('\n▸ base currency');
  const { open } = await import('../src/db.js');
  const { netWorthFrom, fxTable } = await import('../src/networth.js');
  const BC = await import('../src/base-currency.js');
  const { ledgerHealth } = await import('../src/health.js');
  const D = await import('../src/decimal.js');
  const { mkdirSync } = await import('node:fs');
  const dir = join(home, 'base');
  mkdirSync(dir, { recursive: true });

  // --- a USD-base demo, same household, same day: same net worth at the demo rate.
  const twdDb = open();
  const demoToday = (twdDb.prepare("SELECT value FROM meta WHERE key = 'demo_today'").get() as { value: string }).value;
  const twdNw = netWorthFrom(twdDb).total;
  const usdTwd = fxTable(twdDb).get('USD')!;
  twdDb.close();
  const usdHome = join(dir, 'usd');
  const usdEnv: NodeJS.ProcessEnv = { ...env, LEDGER_HOME: usdHome, DEMO_TODAY: demoToday };
  const tsx = join(APP, 'node_modules/.bin/tsx');
  run('demo --base USD', tsx, ['src/cli.ts', 'demo', '--base', 'USD'], usdEnv);
  run('baseline (USD)', tsx, ['src/cli.ts', 'baseline'], usdEnv);
  const v = run('verify (USD)', tsx, ['src/cli.ts', 'verify'], usdEnv);
  if (/不符/.test(v) && !/0 個不符/.test(v)) fail('verify (USD) reported mismatches');
  const usdPath = join(usdHome, 'ledger.sqlite');
  {
    const db = open(usdPath);
    try {
      if (BC.baseCurrency(db) !== 'USD') fail(`USD demo base is ${BC.baseCurrency(db)}`);
      const nw = netWorthFrom(db);
      if (nw.total <= D.ZERO || nw.unconverted.length) fail(`USD demo: net worth ${D.format(nw.total, 0)}, unconverted ${nw.unconverted.map((u) => u.currency)}`);
      const back = D.mul(nw.total, usdTwd);
      const diff = back > twdNw ? back - twdNw : twdNw - back;
      if (diff > D.parse('1')) fail(`USD demo net worth ${D.format(nw.total, 2)} USD x ${D.toString(usdTwd, 4)} = ${D.format(back, 2)}, TWD demo ${D.format(twdNw, 2)}`);
      const h = ledgerHealth(db);
      const notOk = h.items.filter((i) => i.status !== 'ok');
      if (notOk.length) fail(`USD demo health: ${notOk.map((i) => `${i.key}=${i.status} ${i.summary}`).join('; ')}`);
      ok(`USD demo: net worth ${D.format(nw.total, 0)} USD = ${D.format(back, 0)} TWD at ${D.toString(usdTwd, 4)} (TWD demo ${D.format(twdNw, 0)}), health green`);
    } finally {
      db.close();
    }
  }
  {
    const port = await freePort();
    const server = spawn(tsx, ['src/web/server.ts'], { cwd: APP, env: { ...usdEnv, PORT: String(port) }, stdio: 'pipe' });
    let log = '';
    server.stdout?.on('data', (b: Buffer) => (log += b.toString()));
    server.stderr?.on('data', (b: Buffer) => (log += b.toString()));
    try {
      const base = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 20_000;
      for (;;) {
        try {
          await fetch(base + '/');
          break;
        } catch {
          if (Date.now() > deadline) throw new Error(`USD server did not start:\n${log}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      }
      // A converted figure labelled TWD on a USD ledger is the bug this looks for.
      // The tax page is TWD by law; the TW dividend calendar is TWD by market.
      const leak = /換算\s*TWD|換算為\s*TWD|TWD\s*總資產|金額\s*TWD|淨資產\s*[\d,]+\s*TWD|小計\s*[\d,]+\s*TWD/;
      let leaks = 0;
      await smoke(base, usdPath, (u, text) => {
        // /tax is TWD by law; /loans totals each loan currency separately, by design.
        if (u.startsWith('/tax') || u.startsWith('/loans')) return;
        const m = leak.exec(text.replace(/台股配息行事曆[\s\S]*$/, ''));
        if (m) {
          leaks++;
          fail(`${u}: TWD label on a USD ledger: …${text.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\s+/g, ' ')}…`);
        }
      });
      const dash = visibleText(await (await fetch(base + '/')).text());
      if (!/全部換算為 USD/.test(dash)) fail('USD dashboard does not say 全部換算為 USD');
      const tax = visibleText(await (await fetch(base + '/tax')).text());
      if (!/本頁金額一律是\s*TWD/.test(tax)) fail('USD tax page does not say it is in TWD');
      const settings = await (await fetch(base + '/settings')).text();
      if (!settings.includes('value="USD" selected')) fail('/settings does not show USD selected');
      if (!leaks) ok('USD ledger: no converted figure labelled TWD (tax page TWD by design)');
      if (/Error|error:/.test(log)) fail(`USD server logged errors:\n${log}`);
    } finally {
      server.kill();
    }
  }

  // --- changing the base of a populated ledger, and back.
  {
    const p = join(dir, 'rebase.sqlite');
    const src = open();
    await src.backup(p);
    src.close();
    const db = open(p);
    try {
      const before = netWorthFrom(db).total;
      let refused = false;
      try {
        BC.setBaseCurrency(db, 'USD');
      } catch {
        refused = true;
      }
      if (!refused || BC.baseCurrency(db) !== 'TWD') fail('base change on a populated ledger was not refused without confirm');
      const r = BC.setBaseCurrency(db, 'USD', { confirm: true });
      if (r.derived === 0 || BC.baseCurrency(db) !== 'USD') fail(`rebase derived ${r.derived} rates`);
      const src2 = db.prepare("SELECT COUNT(*) AS n FROM fx_rates WHERE quote = 'USD' AND source = 'cross:TWD'").get() as { n: number };
      if (src2.n !== r.derived) fail('derived rates not tagged cross:TWD');
      const usd = netWorthFrom(db);
      if (usd.unconverted.length) fail(`after rebase: unconverted ${usd.unconverted.map((u) => u.currency)}`);
      const back = D.mul(usd.total, fxTable(db).get('USD') ?? D.ZERO);
      if (fxTable(db).get('USD') !== D.parse('1')) fail('base USD rate is not 1');
      const rateTwd = fxTable(db).get('TWD')!;
      const asTwd = D.div(usd.total, rateTwd);
      const diff = asTwd > before ? asTwd - before : before - asTwd;
      if (diff > D.parse('1')) fail(`rebased net worth ${D.format(asTwd, 2)} TWD vs ${D.format(before, 2)}`);
      if (r.gaps.length) fail(`rebase gaps: ${JSON.stringify(r.gaps)}`);
      void back;
      BC.setBaseCurrency(db, 'TWD', { confirm: true });
      if (netWorthFrom(db).total !== before) fail('switching back to TWD changed net worth');
      // A rate history that starts late is a gap /health names.
      BC.setBaseCurrency(db, 'USD', { confirm: true });
      db.prepare("DELETE FROM fx_rates WHERE base = 'TWD' AND quote = 'USD' AND date < (SELECT date(MIN(date), '+400 days') FROM fx_rates WHERE base = 'TWD' AND quote = 'USD')").run();
      const gaps = BC.fxHistoryGaps(db);
      if (!gaps.some((g) => g.currency === 'TWD')) fail(`no TWD gap after deleting early rates: ${JSON.stringify(gaps)}`);
      const item = ledgerHealth(db).items.find((i) => i.key === 'fx_history');
      if (item?.status !== 'warn' || !item.summary.includes('TWD')) fail(`fx_history health item: ${JSON.stringify(item)}`);
      ok(`base change: refused without confirm, ${r.derived} cross rates (cross:TWD), same net worth in USD, back to TWD unchanged, gap on /health`);
    } finally {
      db.close();
    }
  }

}

/** A loan follows its liability account through a rename (migration 6): /loans and the 3-leg posting. */
/**
 * A card that pays itself from a bank account, set only on 信用卡 (autopay, pay
 * from, due day), warns before the debit takes the bank below zero -- with no
 * 週期收支 and no pre-entered payment. Dated from the real today, like the walk.
 * Invented round amounts: bank 1,000, card owes 20,000, short 19,000 on the due day.
 *
 *   - Payments only lower what is owed: the previous debit landing a day late,
 *     a token 500 yesterday (still 17,500 short), the rest paid (nothing).
 *   - Only this occurrence's coverage counts: a transfer or a 週期收支 into the
 *     card dated weeks after the due day leaves the warning and its amount alone;
 *     one on the due day is the flow (full) or comes off the estimate (partial).
 *   - A closing day uses the statement: purchases after it are not this debit.
 *   - Autopay off says nothing.
 *   - A USD card paid from a TWD bank: no rate is a gap, not a shortfall of the
 *     wrong size (and shown on 總覽 and in the MCP forecast); at 30 it is 3,000.
 */
async function cardAutopayShortfall(home: string): Promise<void> {
  console.log('\n▸ card autopay shortfall');
  const { open } = await import('../src/db.js');
  const { initDatabase } = await import('../src/init.js');
  const { saveAccount } = await import('../src/accounts.js');
  const { addEntry } = await import('../src/entry.js');
  const { saveBill } = await import('../src/recurring.js');
  const { saveCard, nextDueDate, dueOccurrence } = await import('../src/cards.js');
  const { shortfalls, forecastGaps, pendingActions } = await import('../src/actions.js');
  const { cashForecast } = await import('../src/mcp/read.js');
  const D = await import('../src/decimal.js');
  const day = (n: number) => new Date(Date.parse(ledgerToday()) + n * 86400_000).toISOString().slice(0, 10);
  const offset = (iso: string, n: number) => new Date(Date.parse(iso) + n * 86400_000).toISOString().slice(0, 10);
  const today = day(0);
  const dueDay = Math.min(28, Number(day(10).slice(8)));
  const due = dueOccurrence(dueDay, today).debit;
  const previousDue = nextDueDate(dueDay, offset(due, -35));
  let n = 0;
  const fresh = (opts: { autopay?: boolean; currency?: string; owed?: string; closingDay?: number } = {}) => {
    const db = open(join(home, `card-autopay-${++n}.sqlite`));
    initDatabase(db, { base: 'TWD' });
    const id = (name: string, assetClass: string, currency = 'TWD', initialBalance = '0') => {
      const r = saveAccount(db, { name, currency, assetClass, initialBalance });
      if (!r.ok || !r.id) throw new Error(r.error);
      return r.id;
    };
    const ids = { bank: id('Bank', 'cash', 'TWD', '1000'), other: id('Other bank', 'cash', opts.currency ?? 'TWD', '100000'), card: id('Example Card', 'credit', opts.currency ?? 'TWD') };
    const add = (input: Parameters<typeof addEntry>[1]) => {
      const r = addEntry(db, input);
      if (!r.ok) throw new Error(r.error);
    };
    add({ date: day(-10), type: 'expense', accountId: ids.card, amount: opts.owed ?? '20000' });
    const c = saveCard(db, { accountId: ids.card, dueDay, closingDay: opts.closingDay ?? null, payFromId: ids.bank, autopay: opts.autopay ?? true });
    if (!c.ok) throw new Error(c.error);
    const pay = (date: string, amount: string, from = ids.other) => add({ date, type: 'transfer', accountId: from, toAccountId: ids.card, amount });
    return { db, ids, add, pay };
  };
  const bankShort = (db: import('../src/db.js').DB, bank: number) => shortfalls(db).find((x) => x.accountId === bank);
  const expect = (what: string, db: import('../src/db.js').DB, bank: number, short: string | null, opts: { autopay?: boolean; trigger?: string } = {}) => {
    const s = bankShort(db, bank);
    const got = s ? `${D.toString(s.short, 2)} on ${s.date}${opts.trigger !== undefined ? ` (${D.toString(s.triggerAmount, 2)})` : ''}` : 'none';
    const want = short === null ? 'none' : `${short} on ${due}${opts.trigger !== undefined ? ` (${opts.trigger})` : ''}`;
    if (got !== want) fail(`${what}: ${got}, want ${want}`);
    if (s && opts.autopay !== undefined && s.trigger.includes('自動扣繳') !== opts.autopay) fail(`${what}: trigger 「${s.trigger}」`);
  };

  {
    const { db, ids, pay } = fresh();
    try {
      expect('card terms only', db, ids.bank, '19000.00', { autopay: true, trigger: '-20000.00' });
      if (!bankShort(db, ids.bank)!.trigger.includes('Example Card') || !bankShort(db, ids.bank)!.trigger.includes('沒有結帳日')) fail('the estimate does not say what it is');
      pay(offset(previousDue, 1) < today ? offset(previousDue, 1) : day(-1), '1000');
      expect('previous debit a day late', db, ids.bank, '18000.00');
      pay(day(-1), '500');
      expect('token payment yesterday', db, ids.bank, '17500.00');
      pay(day(-1), '18500');
      expect('paid in full', db, ids.bank, null);
    } finally {
      db.close();
    }
  }
  {
    const { db, ids, pay } = fresh();
    try {
      pay(offset(due, 35), '10');
      expect('a transfer weeks after the due day', db, ids.bank, '19000.00', { autopay: true, trigger: '-20000.00' });
      const b = saveBill(db, { type: 'transfer', accountId: ids.other, toAccountId: ids.card, amount: '10', nextDate: offset(due, 35), frequency: 'monthly' });
      if (!b.ok) throw new Error(b.error);
      expect('a 週期收支 starting weeks after the due day', db, ids.bank, '19000.00', { autopay: true, trigger: '-20000.00' });
    } finally {
      db.close();
    }
  }
  {
    const { db, ids, pay } = fresh();
    try {
      pay(due, '20000', ids.bank);
      expect('pre-entered payment', db, ids.bank, '19000.00', { autopay: false });
    } finally {
      db.close();
    }
  }
  {
    const { db, ids, pay } = fresh();
    try {
      pay(due, '5000', ids.bank);
      const autopay = shortfalls(db).find((x) => x.accountId === ids.bank);
      expect('pre-entered partial payment', db, ids.bank, '19000.00');
      if (!autopay) fail('pre-entered partial payment: no shortfall');
    } finally {
      db.close();
    }
  }
  {
    const { db, ids } = fresh();
    try {
      const b = saveBill(db, { type: 'transfer', accountId: ids.bank, toAccountId: ids.card, amount: '20000', nextDate: due, frequency: 'monthly' });
      if (!b.ok) throw new Error(b.error);
      expect('週期收支 into the card on the due day', db, ids.bank, '19000.00', { autopay: false });
    } finally {
      db.close();
    }
  }
  {
    const closingDay = Math.min(28, Number(day(-3).slice(8)));
    const { db, ids, add } = fresh({ closingDay });
    try {
      add({ date: day(-1), type: 'expense', accountId: ids.card, amount: '3000' });
      expect('closing day: purchases after it are not this debit', db, ids.bank, '19000.00', { trigger: '-20000.00' });
      if (!bankShort(db, ids.bank)!.trigger.includes('結帳的欠款')) fail(`closing day label: ${bankShort(db, ids.bank)!.trigger}`);
    } finally {
      db.close();
    }
  }
  {
    const { db, ids } = fresh({ autopay: false });
    try {
      expect('autopay off', db, ids.bank, null);
    } finally {
      db.close();
    }
  }
  {
    const { db, ids } = fresh({ currency: 'USD', owed: '100' });
    try {
      expect('USD card, no rate', db, ids.bank, null);
      const g = forecastGaps(db);
      if (g.length !== 1 || g[0]!.accountId !== ids.bank || D.toString(g[0]!.amount, 2) !== '100.00' || g[0]!.cardCurrency !== 'USD' || g[0]!.date !== due)
        fail(`USD card, no rate: gaps ${JSON.stringify(g.map((x) => ({ ...x, amount: D.toString(x.amount, 2) })))}`);
      if (pendingActions(db).gaps.length !== 1 || pendingActions(db).empty) fail('USD card, no rate: not on the action card');
      const f = cashForecast(db, {});
      if (!/Incomplete: Bank has a 100(\.00)? USD debit/.test(f.summary) || (f.data as { incomplete: unknown[] }).incomplete.length !== 1) fail(`USD card, no rate: MCP forecast ${f.summary}`);
      db.prepare("INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, 'USD', 'TWD', '30', 'synthetic:card-autopay')").run(day(-1));
      expect('USD card at 30', db, ids.bank, '2000.00', { trigger: '-3000.00' });
      if (forecastGaps(db).length) fail('USD card at 30: still a gap');
    } finally {
      db.close();
    }
  }
  // The closing-day cycle on a fixed clock (2026, Dec 20 is a Sunday so the debit is the 21st):
  // bank 500, card closes on the 5th, due on the 20th.
  const { saveInstalment, cardStatuses } = await import('../src/cards.js');
  const { cardsPage } = await import('../src/web/pages4.js');
  const cycle = (name: string, closingDay = 5, dueDay = 20) => {
    const db = open(join(home, `card-cycle-${name}.sqlite`));
    initDatabase(db, { base: 'TWD' });
    const bank = saveAccount(db, { name: 'Bank', currency: 'TWD', assetClass: 'cash', initialBalance: '500' }).id!;
    const card = saveAccount(db, { name: 'Cycle Card', currency: 'TWD', assetClass: 'credit' }).id!;
    if (!saveCard(db, { accountId: card, closingDay, dueDay, payFromId: bank, autopay: true }).ok) throw new Error('card terms');
    const spend = (date: string, amount: string) => {
      const r = addEntry(db, { date, type: 'expense', accountId: card, amount });
      if (!r.ok) throw new Error(r.error);
    };
    const plan = (purchaseDate: string, original: string, firstDueDate: string) => {
      const r = saveInstalment(db, { accountId: card, purchaseDate, original, periods: 3, firstDueDate });
      if (!r.ok) throw new Error(r.error);
    };
    return { db, bank, card, spend, plan };
  };
  const cycleShort = (what: string, at: string, db: import('../src/db.js').DB, bank: number, short: string, label: RegExp, on = '2026-12-21') =>
    withClock(at, () => {
      const s = shortfalls(db).find((x) => x.accountId === bank);
      const got = s ? `${D.toString(s.short, 2)} on ${s.date}` : 'none';
      if (got !== `${short} on ${on}` || !label.test(s!.trigger)) fail(`${what}: ${got} 「${s?.trigger}」, want ${short} on ${on} ${label}`);
    });
  {
    const { db, bank, spend, plan } = cycle('a');
    try {
      spend('2026-11-28', '2000');
      cycleShort('Dec 1, before the Dec 5 closing', '2026-12-01', db, bank, '1500.00', /估計：2026-12-05 結帳前/);
      cycleShort('Dec 8, after the Dec 5 closing', '2026-12-08', db, bank, '1500.00', /2026-12-05 結帳的欠款/);
      spend('2026-12-07', '6000');
      plan('2026-12-07', '6000', '2027-01-20');
      cycleShort('Dec 8, plan bought after the closing', '2026-12-08', db, bank, '1500.00', /2026-12-05 結帳的欠款/);
    } finally {
      db.close();
    }
  }
  {
    const { db, bank, spend, plan } = cycle('b');
    try {
      spend('2026-11-28', '2000');
      spend('2026-11-20', '3000');
      plan('2026-11-20', '3000', '2026-12-20');
      cycleShort('Dec 8, plan bought before the closing: one period of 1,000', '2026-12-08', db, bank, '2500.00', /2026-12-05 結帳的欠款/);
    } finally {
      db.close();
    }
  }
  {
    // Due on the 31st, closing on the 15th: October 31, 2026 is a Saturday, so its
    // debit is November 2. One period of the plan (1,000) against a bank of 500,
    // seen before the weekend and on the Sunday in between.
    const { db, bank, spend, plan } = cycle('c', 15, 31);
    try {
      spend('2026-10-10', '3000');
      plan('2026-10-10', '3000', '2026-10-31');
      cycleShort('Oct 30, debit shifted into November', '2026-10-30', db, bank, '500.00', /2026-10-15 結帳的欠款/, '2026-11-02');
      cycleShort('Nov 1, the October occurrence still ahead', '2026-11-01', db, bank, '500.00', /2026-10-15 結帳的欠款/, '2026-11-02');
      cycleShort('Nov 2, the debit day itself', '2026-11-02', db, bank, '500.00', /2026-10-15 結帳的欠款/, '2026-11-02');
      cycleShort('Nov 3, on to the November occurrence', '2026-11-03', db, bank, '1500.00', /估計：2026-11-15 結帳前/, '2026-11-30');
      // The card page reads the same occurrence: its date and 下次應繳, in the
      // status and in the rendered row.
      for (const [at, date, amount] of [
        ['2026-10-30', '2026-11-02', '1,000'],
        ['2026-11-01', '2026-11-02', '1,000'],
        ['2026-11-02', '2026-11-02', '1,000'],
        ['2026-11-03', '2026-11-30', '2,000'],
      ] as const)
        withClock(at, () => {
          const c = cardStatuses(db, { all: true }).find((x) => x.name === 'Cycle Card');
          const html = cardsPage(db, new URLSearchParams());
          const row = html.slice(html.indexOf('Cycle Card'), html.indexOf('</tr>', html.indexOf('Cycle Card')));
          const got = `${c?.nextDue} ${c?.nextPayment === null || c?.nextPayment === undefined ? '—' : D.format(c.nextPayment, 0)}`;
          if (got !== `${date} ${amount}` || !row.includes(`<b>${date}</b>`) || !row.includes(`<b>${amount}</b>`))
            fail(`card page on ${at}: ${got}, want ${date} ${amount} (row has date ${row.includes(`<b>${date}</b>`)}, amount ${row.includes(`<b>${amount}</b>`)})`);
        });
    } finally {
      db.close();
    }
  }
  {
    // 信用卡, the planned payments on 帳戶 and the reminder say one thing of the debit of
    // December 21: 2,000 on the statement of the 5th, not the 6,000 bought since.
    const { db, bank, card, spend } = cycle('d');
    const { accountsPage, upcomingFlows } = await import('../src/web/pages3.js');
    const cell = (html: string, from: string) => html.slice(html.indexOf(from) + 1, html.indexOf('</tr>', html.indexOf(from))).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const says = (what: string, want: { payment: string; planned: string[]; card?: RegExp; notCard?: RegExp; accounts: RegExp; short: string }, at = '2026-12-08') =>
      withClock(at, () => {
        const c = cardStatuses(db, { all: true })[0]!, s = shortfalls(db).find((x) => x.accountId === bank);
        const flows = upcomingFlows(db).filter((f) => f.accountId === card).map((f) => `${f.date} ${f.amount === null ? 'open' : D.format(f.amount, 0)}${f.estimate ? ' estimated' : ''}`);
        const out = upcomingFlows(db).filter((f) => f.accountId === bank).map((f) => `${f.date} ${f.amount === null ? 'open' : D.format(-f.amount, 0)}${f.estimate ? ' estimated' : ''}`);
        const got = { payment: D.format(c.nextPayment!, 0), planned: flows, short: s ? `${D.toString(s.short, 0)} on ${s.date}` : 'none' };
        const wanted = { payment: want.payment, planned: want.planned, short: want.short };
        if (JSON.stringify(got) !== JSON.stringify(wanted) || JSON.stringify(out) !== JSON.stringify(flows)) fail(`one figure for a card debit, ${what}: ${JSON.stringify(got)}, want ${JSON.stringify(wanted)}`);
        const cards = cell(cardsPage(db, new URLSearchParams()), 'Cycle Card</a>');
        const accounts = accountsPage(db, new URLSearchParams()), list = accounts.slice(accounts.indexOf('近期排程扣款'));
        const planned = cell(list, `>${want.planned[0]?.slice(0, 10)}<`);
        if ((want.card && !want.card.test(cards)) || want.notCard?.test(cards)) fail(`the card page, ${what}: ${cards}`);
        if (!want.accounts.test(planned)) fail(`the planned payments, ${what}: ${planned}`);
      });
    const schedule = (amount: string, id?: number) => {
      const b = saveBill(db, { id, type: 'transfer', accountId: bank, toAccountId: card, amount, nextDate: '2026-12-20', frequency: 'monthly' });
      if (!b.ok) throw new Error(b.error);
      return b.id!;
    };
    try {
      spend('2026-11-28', '2000');
      spend('2026-12-07', '6000');
      const b = schedule('0');
      const january = '2027-01-20 open';
      says('a schedule without an amount', { payment: '2,000', planned: ['2026-12-20 2,000 estimated', january], card: /2,000 12-05 結帳的欠款/, notCard: /排了/, accounts: /約 -2,000/, short: '1500 on 2026-12-21' });
      schedule('500', b);
      says('a schedule with another amount', { payment: '2,000', planned: ['2026-12-20 500', '2027-01-20 500'], card: /週期收支 排了 500/, accounts: / -500/, short: '1500 on 2026-12-21' });
      schedule('2000', b);
      says('a schedule with that amount', { payment: '2,000', planned: ['2026-12-20 2,000', '2027-01-20 2,000'], notCard: /排了/, accounts: / -2,000/, short: '1500 on 2026-12-20' });
      // Who pays it is not in the card's terms: then it is the schedule that the reminder counts.
      schedule('0', b);
      if (!saveCard(db, { accountId: card, closingDay: 5, dueDay: 20, payFromId: bank, autopay: false }).ok) throw new Error('card terms');
      says('without autopay', { payment: '2,000', planned: ['2026-12-20 2,000 estimated', january], accounts: /約 -2,000/, short: '1500 on 2026-12-20' });
      // The next cycle, once this debit is past: everything owed until the closing of January 5.
      says('the day after the debit', { payment: '8,000', planned: ['2027-01-20 8,000 estimated'], notCard: /結帳的欠款/, accounts: /約 -8,000/, short: '7500 on 2027-01-20' }, '2026-12-22');
      const paid = addEntry(db, { date: '2026-12-08', type: 'transfer', accountId: bank, toAccountId: card, amount: '2000' });
      if (!paid.ok) throw new Error(paid.error);
      says('paid already', { payment: '0', planned: ['2026-12-20 0 estimated', january], card: / 0 12-05 結帳的欠款/, accounts: /約 0/, short: '1500 on 2026-12-08' });
      // Nothing says what a schedule without an amount will be, where it pays no card.
      const phone = saveBill(db, { type: 'expense', accountId: bank, amount: '0', nextDate: '2026-12-12', frequency: 'yearly' });
      if (!phone.ok) throw new Error(phone.error);
      withClock('2026-12-08', () => {
        const row = cell(accountsPage(db, new URLSearchParams()).split('近期排程扣款')[1]!, '>2026-12-12<');
        if (!/待填/.test(row) || / 0 /.test(row)) fail(`a schedule without an amount on 帳戶: ${row}`);
      });
    } finally {
      db.close();
    }
  }
  ok(`due ${due}: short 19,000 from the card terms alone; payments lower what is owed (late debit, token, full); later transfers and 週期收支 cancel nothing, ones on the due day are not counted twice; closing day uses the statement; autopay off; USD without a rate is a gap (總覽, MCP), at 30 it is 3,000; closing-day cycle by due date (Dec 1 estimate, Dec 8 statement 1,500), a plan bought after the closing leaves it alone, one bought before bills one period; a month-end due day shifted into the next month is still its own occurrence and month (500 on Nov 2, seen Oct 30, Nov 1 and Nov 2; Nov 30 from Nov 3), and the card page shows the same date and 下次應繳 (Nov 2 1,000 through Nov 2, Nov 30 2,000 on Nov 3)`);
}

async function loanLinks(home: string): Promise<void> {
  console.log('\n▸ loan links');
  const { open } = await import('../src/db.js');
  const { mkdirSync } = await import('node:fs');
  const dir = join(home, 'loans');
  mkdirSync(dir, { recursive: true });
  // Migration 6 links existing loans by their account's name, a loan-class account first.
  {
    const M = await import('../src/migrations.js');
    const p = join(dir, 'v5.sqlite');
    const v5 = open(p, { migrations: M.MIGRATIONS.slice(0, 5) });
    v5.exec(`
      INSERT INTO currencies (code, name, minor_units) VALUES ('TWD', 'TWD', 2);
      INSERT INTO asset_classes (code, name, kind, sort) VALUES ('cash', '現金', 'asset', 1), ('loan', '貸款', 'liability', 2);
      INSERT INTO accounts (id, name, currency, asset_class) VALUES (1, 'Mortgage', 'TWD', 'cash'), (2, 'Mortgage', 'TWD', 'loan'), (3, 'Car loan', 'TWD', 'loan');
      INSERT INTO loans (id, name, currency, principal, term_months, annual_rate, first_payment_date, monthly_payment, legacy_account) VALUES
        (1, 'House', 'TWD', 100000, 12, '0.02', '2020-02-01', 8500, 'Mortgage'),
        (2, 'Car', 'TWD', 100000, 12, '0.02', '2020-02-01', 8500, 'Car loan'),
        (3, 'Gone', 'TWD', 100000, 12, '0.02', '2020-02-01', 8500, 'Renamed long ago'),
        (4, 'Unlinked', 'TWD', 100000, 12, '0.02', '2020-02-01', 8500, NULL);
    `);
    v5.close();
    const db = open(p);
    try {
      const got = (db.prepare('SELECT id, account_id FROM loans ORDER BY id').all() as Array<{ id: number; account_id: number | null }>).map((r) => r.account_id);
      if (JSON.stringify(got) !== JSON.stringify([2, 3, null, null])) fail(`migration 6 links: ${JSON.stringify(got)}, want [2,3,null,null]`);
    } finally {
      db.close();
    }
  }
  {
    const p = join(dir, 'loans.sqlite');
    const src = open();
    await src.backup(p);
    src.close();
    const db = open(p);
    try {
      const L = await import('../src/loans.js');
      const { saveAccount } = await import('../src/accounts.js');
      const { listBills, postBill } = await import('../src/recurring.js');
      const { loansPage } = await import('../src/web/pages.js');
      const loan = L.allLoans(db).find((l) => l.account_id !== null);
      if (!loan) return fail('demo has no loan linked to an account');
      const acc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(loan.account_id) as { id: number; name: string; currency: string; asset_class: string };
      const renamed = `${acc.name}（改名）`;
      const r = saveAccount(db, { id: acc.id, name: renamed, currency: acc.currency, assetClass: acc.asset_class });
      if (!r.ok) return fail(`rename: ${r.error}`);
      if (L.getLoan(db, loan.id)?.account_id !== acc.id) fail('rename cut the loan link');
      if (L.loanAccount(db, loan)?.name !== renamed) fail('loanAccount does not show the new name');
      if (!loansPage(db).includes(`/account?id=${acc.id}`)) fail('/loans lost the account link after a rename');
      const bill = listBills(db).find((b) => b.toAccountId === acc.id);
      if (!bill) return fail('demo has no mortgage bill');
      const ROLLBACK = new Error('rollback');
      let legs = -1;
      let error: string | undefined;
      try {
        db.transaction(() => {
          const res = postBill(db, bill.id);
          if (!res.ok) error = res.error;
          legs = (db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE from_bill = ? AND date = ?').get(bill.id, bill.nextDate) as { n: number }).n;
          throw ROLLBACK;
        })();
      } catch (e) {
        if (e !== ROLLBACK) throw e;
      }
      if (error || legs !== 3) fail(`mortgage posting after rename: ${error ?? `${legs} legs`}`);
      ok(`migration 6 links by name (loan-class first); a loan survives a rename of its account: /loans link, 3-leg posting (${legs} legs)`);
      // Interest calibration on synthetic histories dated after the demo's (2031 on): the anchor is the
      // latest bank charge, read from the interest splits by date; its period runs back to the charge
      // before it; this instalment's days run from the latest charge of any kind. Every expectation is
      // worked out here from fixed dates and day counts.
      const R0 = await import('../src/recurring.js');
      const { companionLegs } = R0;
      const D = await import('../src/decimal.js');
      const eq = (label: string, got: unknown, want: unknown) => {
        if (JSON.stringify(got) === JSON.stringify(want)) ok(label);
        else fail(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
      };
      const { postingCategory } = await import('../src/roles.js');
      const interestCat = postingCategory(db, 'mortgage_interest')!.id;
      const principalCat = postingCategory(db, 'mortgage_principal')!.id;
      const loanBill = listBills(db).find((b) => b.id === bill.id)!;
      const loansHere = L.allLoans(db).filter((l) => l.account_id === acc.id);
      const B = (on: string) => D.sum(loansHere.map((l) => L.outstanding(l, on)));
      const DERIVED = '本金/利息為推算，x；非銀行帳單';
      const BANK = 'per the Example Bank 2031/01 statement';
      let nextTx = (db.prepare('SELECT MAX(id) AS m FROM transactions').get() as { m: number }).m + 1;
      const entry = (date: string, parts: Array<[number, number]>, comment: string, account = acc.id) => {
        const id = nextTx++;
        db.prepare(
          `INSERT INTO transactions (id, uid, date, type, amount, comment, account_id, state, origin) VALUES (?, NULL, ?, 'expense', ?, ?, ?, 'uncleared', 'app')`,
        ).run(id, date, parts.reduce((a, [, m]) => a + m, 0), comment, account);
        for (const [cat, m] of parts) db.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)').run(id, cat, m);
      };
      // Separate principal and interest entries, as the schedule posts them.
      const sep = (date: string, interestMinor: number, comment: string) => {
        entry(date, [[principalCat, -5000000]], comment);
        entry(date, [[interestCat, -interestMinor]], comment);
      };
      const legsAt = (setup: () => void, date: string, inside?: () => number) => {
        let out: { interest: number | null; comment: string; error?: string; want?: number } = { interest: null, comment: '' };
        try {
          db.transaction(() => {
            setup();
            const want = inside?.();
            const r = companionLegs(db, loanBill, date, D.parse('61234'));
            const leg = r?.legs.find((l) => l.categoryId === interestCat);
            out = { interest: leg ? Number(D.toMinor(-leg.amount)) : null, comment: leg?.comment ?? '', error: r?.error, want };
            throw ROLLBACK;
          })();
        } catch (e) {
          if (e !== ROLLBACK) throw e;
        }
        return out;
      };
      const expect = (post: string, anchor: string, chargedMinor: number, thisDays: number, priorDays: number) =>
        Number(D.toMinor(D.mul(D.mul(B(addDaysIso(post, -1)), D.div(D.fromMinor(chargedMinor), B(addDaysIso(anchor, -1)))), D.div(D.parse(String(thisDays)), D.parse(String(priorDays))))));
      const addDaysIso = (iso: string, n: number) => new Date(Date.parse(iso) + n * 86_400_000).toISOString().slice(0, 10);
      // A derived charge on 2032-01-10, the bank's 14,000 on 2032-02-10 (31 days), posting 2032-03-10 (29 days, leap year).
      const want = expect('2032-03-10', '2032-02-10', 1400000, 29, 31);
      const separate = legsAt(() => {
        sep('2032-01-10', 1500000, DERIVED);
        sep('2032-02-10', 1400000, BANK);
      }, '2032-03-10');
      const combined = legsAt(() => {
        entry('2032-01-10', [[principalCat, -5000000], [interestCat, -1500000]], DERIVED);
        entry('2032-02-10', [[principalCat, -5000000], [interestCat, -1400000]], BANK);
      }, '2032-03-10');
      // Two loans' interest on one date: in one entry, or in two -- one charge either way.
      const twoInOne = legsAt(() => {
        sep('2032-01-10', 1500000, DERIVED);
        entry('2032-02-10', [[principalCat, -5000000], [interestCat, -1000000], [interestCat, -400000]], BANK);
      }, '2032-03-10');
      const twoRows = legsAt(() => {
        sep('2032-01-10', 1500000, DERIVED);
        entry('2032-02-10', [[interestCat, -1000000]], BANK);
        entry('2032-02-10', [[interestCat, -400000]], BANK);
      }, '2032-03-10');
      // A refund in the interest category after the bank's charge: not a charge, no new period.
      const refund = legsAt(() => {
        sep('2032-01-10', 1500000, DERIVED);
        sep('2032-02-10', 1400000, BANK);
        entry('2032-02-25', [[interestCat, 50000]], 'interest refund');
      }, '2032-03-10');
      eq(
        'mortgage interest: separate, combined, two splits, two rows and a later refund all calibrate on the bank charge over 29/31 days',
        [separate.interest, combined.interest, twoInOne.interest, twoRows.interest, refund.interest, separate.comment.includes('2032-02-10') && separate.comment.includes('（29 天）'), refund.comment.includes('（29 天）')],
        [want, want, want, want, want, true, true],
      );
      // The bank's charge followed by a derived one: anchored on the bank, days from the derived charge.
      const followed = legsAt(() => {
        sep('2032-01-10', 1500000, DERIVED);
        sep('2032-02-10', 1400000, BANK);
        sep('2032-03-10', 1450000, DERIVED);
      }, '2032-04-10');
      eq('mortgage interest: bank charge then a derived one -> bank anchor, 31 days from the derived charge', [followed.interest, followed.comment.includes('2032-02-10') && followed.comment.includes('（31 天）')], [expect('2032-04-10', '2032-02-10', 1400000, 31, 31), true]);
      // The bank's charge 40 periods back, derived ones since (more than any fixed window of rows).
      const long = legsAt(() => {
        sep('2031-12-10', 1500000, DERIVED);
        sep('2032-01-10', 1400000, BANK);
        for (let k = 1; k <= 40; k++) sep(new Date(Date.UTC(2032, k, 10)).toISOString().slice(0, 10), 1400000, DERIVED);
      }, '2035-06-10');
      eq('mortgage interest: bank charge 40 periods back -> still the anchor (31/31 days)', [long.interest, long.comment.includes('2032-01-10') && long.comment.includes('（31 天）')], [expect('2035-06-10', '2032-01-10', 1400000, 31, 31), true]);
      // The same history with the contractual rate changed from the first day of this period: the
      // old bank charge is not comparable, so the stated rate over the balance (1/12 a year) is used.
      const longHistory = () => {
        sep('2031-12-10', 1500000, DERIVED);
        sep('2032-01-10', 1400000, BANK);
        for (let k = 1; k <= 40; k++) sep(new Date(Date.UTC(2032, k, 10)).toISOString().slice(0, 10), 1400000, DERIVED);
      };
      const atRate = (rate: string) =>
        legsAt(
          () => {
            longHistory();
            for (const l of loansHere) db.prepare("INSERT INTO loan_rates (loan_id, from_date, annual_rate, source) VALUES (?, '2035-05-11', ?, 'test')").run(l.id, rate);
          },
          '2035-06-10',
          () => {
            const now = L.allLoans(db).filter((l) => l.account_id === acc.id);
            return Number(D.toMinor(D.sum(now.map((l) => D.mul(L.outstanding(l, '2035-06-09'), D.div(D.parse(rate), D.parse('12')))))));
          },
        );
      const [low, high] = [atRate('0.015'), atRate('0.039')];
      eq(
        'mortgage interest: rate changed this period -> the stated rate, not the old bank charge (1.50% and 3.90%; the demo loan is at 1.95%)',
        [low.interest === low.want, high.interest === high.want, low.interest !== high.interest, low.comment.includes('校準') || high.comment.includes('校準')],
        [true, true, true, false],
      );
      // A 0% loan repays principal only: the whole payment is principal, interest 0, one occurrence.
      {
        let zero: unknown = null;
        try {
          db.transaction(() => {
            const bankCur = (db.prepare('SELECT currency FROM accounts WHERE id = ?').get(loanBill.accountId) as { currency: string }).currency;
            const zAcc = saveAccount(db, { name: 'Zero-rate loan', currency: bankCur, assetClass: 'loan' });
            if (!zAcc.ok) throw new Error(`zero account: ${zAcc.error}`);
            const zLoan = L.saveLoan(db, {
              name: 'Zero-rate loan', lender: 'Example Bank', currency: bankCur, principal: '12,000', termMonths: '120', annualRate: '0',
              firstPaymentDate: '2032-01-15', drawnDate: '2031-12-15', monthlyPayment: '100', accountId: zAcc.id!, note: '', rates: [],
            });
            if (!zLoan.ok) throw new Error(`zero loan: ${zLoan.error}`);
            const { saveBill } = R0;
            const zb = saveBill(db, { type: 'transfer', accountId: loanBill.accountId, toAccountId: zAcc.id!, amount: '100', nextDate: '2032-01-15', frequency: 'monthly', automatic: true });
            if (!zb.ok) throw new Error(`zero bill: ${zb.error}`);
            const res = postBill(db, zb.id!);
            const legs = db
              .prepare("SELECT s.category_id AS cat, t.amount FROM transactions t JOIN transaction_splits s ON s.transaction_id = t.id WHERE t.from_bill = ? AND t.type = 'expense' ORDER BY s.category_id")
              .all(zb.id!) as Array<{ cat: number; amount: number }>;
            const next = (db.prepare('SELECT next_date AS d FROM bills WHERE id = ?').get(zb.id!) as { d: string }).d;
            zero = [res.ok, res.error ?? null, legs.find((l) => l.cat === principalCat)?.amount, legs.find((l) => l.cat === interestCat)?.amount, next];
            throw ROLLBACK;
          })();
        } catch (e) {
          if (e !== ROLLBACK) throw e;
        }
        eq('a 0% loan posts: principal the whole payment, interest 0, schedule one month on', zero, [true, null, -10000, 0, '2032-02-15']);
      }
      // The rate falls from 12% to 0% on 2032-02-14: the bank's 2032-02-15 charge of 1,000 is mostly
      // interest at 12%, and both payment dates being at 0% does not make it comparable. The March
      // payment of 2,000 is all principal, and the schedule moves once, to April.
      {
        let cut: unknown = null;
        try {
          db.transaction(() => {
            const bankCur = (db.prepare('SELECT currency FROM accounts WHERE id = ?').get(loanBill.accountId) as { currency: string }).currency;
            const cAcc = saveAccount(db, { name: 'Rate-cut loan', currency: bankCur, assetClass: 'loan' });
            if (!cAcc.ok) throw new Error(`cut account: ${cAcc.error}`);
            const cLoan = L.saveLoan(db, {
              name: 'Rate-cut loan', lender: 'Example Bank', currency: bankCur, principal: '24,000', termMonths: '12', annualRate: '12',
              firstPaymentDate: '2032-01-15', drawnDate: '2031-12-15', monthlyPayment: '2000', accountId: cAcc.id!, note: '',
              rates: [{ from: '2032-02-14', rate: '0', source: 'test' }],
            });
            if (!cLoan.ok) throw new Error(`cut loan: ${cLoan.error}`);
            entry('2032-01-15', [[principalCat, -175000], [interestCat, -25000]], BANK, cAcc.id!);
            entry('2032-02-15', [[principalCat, -100000], [interestCat, -100000]], BANK, cAcc.id!);
            const cb = R0.saveBill(db, { type: 'transfer', accountId: loanBill.accountId, toAccountId: cAcc.id!, amount: '2000', nextDate: '2032-03-15', frequency: 'monthly', automatic: true });
            if (!cb.ok) throw new Error(`cut bill: ${cb.error}`);
            const res = postBill(db, cb.id!);
            const legs = db
              .prepare("SELECT s.category_id AS cat, t.amount FROM transactions t JOIN transaction_splits s ON s.transaction_id = t.id WHERE t.from_bill = ? AND t.type = 'expense'")
              .all(cb.id!) as Array<{ cat: number; amount: number }>;
            const next = (db.prepare('SELECT next_date AS d FROM bills WHERE id = ?').get(cb.id!) as { d: string }).d;
            const posted = (db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE from_bill = ?').get(cb.id!) as { n: number }).n;
            cut = [res.ok, res.error ?? null, legs.find((l) => l.cat === principalCat)?.amount, legs.find((l) => l.cat === interestCat)?.amount, next, posted];
            throw ROLLBACK;
          })();
        } catch (e) {
          if (e !== ROLLBACK) throw e;
        }
        eq('a rate cut to 0% just before the bank charge: March interest 0, principal 2,000, schedule to April once', cut, [true, null, -200000, 0, '2032-04-15', 3]);
      }
      // Only a refund as the bank's latest row: no bank charge to calibrate on, never a credit.
      const onlyRefund = legsAt(() => {
        sep('2032-01-10', 1500000, DERIVED);
        sep('2032-02-10', 1400000, DERIVED);
        entry('2032-02-20', [[interestCat, 50000]], 'interest refund');
      }, '2032-03-10');
      if (onlyRefund.error || onlyRefund.interest === null || onlyRefund.interest <= 0 || onlyRefund.comment.includes('校準'))
        fail(`mortgage interest after a refund with no bank charge: ${JSON.stringify(onlyRefund)}`);
      // The sentence that marks an estimate, in either language, apart from what the user wrote around it.
      const EN = 'Principal/interest derived, x; not a bank statement';
      eq(
        'a leg\'s memo: the estimate\'s sentence and the user\'s words',
        [DERIVED, EN, BANK, null, '', `${DERIVED} left 1,234,567`, `left 1,234,567 · ${EN}`, `a · ${DERIVED} · b · ${EN}`, '本金/利息為推算'].map((c) => Object.values(R0.splitLegMemo(c))),
        [[DERIVED, ''], [EN, ''], [null, BANK], [null, ''], [null, ''], [DERIVED, 'left 1,234,567'], [EN, 'left 1,234,567'], [DERIVED, 'a b'], ['本金/利息為推算', '']],
      );
    } finally {
      db.close();
    }
  }
}

/**
 * The English UI (docs/i18n.md): the demo built with `--locale en` has English
 * account, category and payee names, so any CJK character on its pages is text
 * the code still writes in Chinese. Every route and entity page is crawled; the
 * Chinese left per route is written to a report file and summarised, and any
 * of it fails the run (EN_CJK_ALLOWED is the only exception). Also: one English
 * per dictionary key, <html lang="en">, the language setting round trip, and
 * the login and offline pages in English.
 *
 * Every page in the English crawl must show no Chinese: routes, entity pages and
 * their variants. Allowed only here, one entry per route with the reason, for
 * text that is genuinely the user's (none in the English demo, whose data is
 * English). Pages that are not routes are named in brackets.
 */
const EN_CJK_ALLOWED: Record<string, string> = {};
const EN_EXTRA_PAGES = ['(404)', '(login)', '/offline.html', '/manifest.webmanifest'];
const CJK_CHARS = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff60]/g;

/** What a reader sees: text, plus attribute values shown as tooltips, placeholders, labels and dialogs. */
function readableText(html: string): string {
  const attrs = [...html.matchAll(/\s(?:title|placeholder|aria-label|alt|label|data-confirm|data-prompt)="([^"]*)"/g)].map((m) => m[1]);
  // The script's strings: their values are shown, their keys are the Chinese source text.
  const i18n = [...html.matchAll(/\sdata-i18n="([^"]*)"/g)].flatMap((m) =>
    Object.values(JSON.parse(m[1]!.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')) as Record<string, string>),
  );
  const page = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\sdata-i18n="[^"]*"/g, '')
    // The language picker names each language in itself.
    .replace(/<option value="zh-TW"[^>]*>繁體中文<\/option>/g, '')
    .replace(/<span class="hint">繁體中文<\/span>/g, '');
  return [visibleText(page), ...attrs, ...i18n].join(' ');
}

/**
 * Number signs on an English page: .up / .down (flipped by locale), never .pos / .neg
 * (fixed red / green, also used for status). The portfolio footers are rewritten in
 * the browser when a holding is excluded, so the real app.js handler runs here against
 * the rendered rows: a GET-only crawl never sees what it writes.
 */
async function signColours(base: string): Promise<void> {
  const { runInNewContext } = await import('node:vm');
  const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const SIGN = new Set(['up', 'down', 'pos', 'neg']);
  const signs = (html: string) =>
    [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1]!.split(/\s+/)).filter((c) => SIGN.has(c)).join(' ');

  const html = await (await fetch(base + '/portfolio')).text();
  const js = readFileSync(join(APP, 'src/web/static/app.js'), 'utf8');
  const cut = (from: string, to: string) => {
    const a = js.indexOf(from), b = js.indexOf(to, a);
    if (a < 0 || b < 0) throw new Error(`app.js no longer has the section "${from}"`);
    return js.slice(a, b);
  };
  const listeners: ((e: unknown) => void)[] = [];
  runInNewContext(cut('function i18n(', '/* ==== Layout') + cut('/* ==== 投資組合', '/* ==== 新增投資標的'), {
    document: { addEventListener: (type: string, fn: (e: unknown) => void) => type === 'click' && listeners.push(fn) },
  });

  let tables = 0;
  const before = failures;
  for (const seg of html.split('<table').slice(1).map((s) => s.slice(0, s.indexOf('</table>')))) {
    if (!seg.includes('class="excl"')) continue;
    const foot = seg.slice(seg.indexOf('<tfoot'));
    const cellsHtml = foot.split('<span data-t="').slice(1).map((s) => {
      const k = s.slice(0, s.indexOf('"'));
      // A cell's markup runs to the next cell's tag (tags in between, such as A/B, carry no sign).
      return { k, html: s.slice(s.indexOf('>') + 1) };
    });
    const cells = cellsHtml.map((c) => ({ dataset: { t: c.k }, innerHTML: '' }));
    const rows: { classList: { toggle(c: string): void; contains(c: string): boolean }; querySelector(): unknown; btn: unknown }[] = [];
    const table = {
      querySelectorAll: (sel: string) => (sel === 'tbody tr' ? rows : sel === 'tfoot [data-t]' ? cells : []),
    };
    for (const m of seg.matchAll(/<button type="button" class="excl"([^>]*)>/g)) {
      const attrs = Object.fromEntries([...m[1]!.matchAll(/\s([\w-]+)="([^"]*)"/g)].map((a) => [a[1]!, unescape(a[2]!)]));
      const dataset = Object.fromEntries(Object.entries(attrs).filter(([n]) => n.startsWith('data-') && n !== 'data-i18n').map(([n, v]) => [n.slice(5), v]));
      const cls = new Set<string>();
      const row = {
        classList: { toggle: (c: string) => (cls.has(c) ? cls.delete(c) : cls.add(c)), contains: (c: string) => cls.has(c) },
        querySelector: () => btn,
        btn: undefined as unknown,
      };
      const btn: Record<string, unknown> = {
        dataset,
        textContent: '',
        title: '',
        getAttribute: (n: string) => attrs[n] ?? null,
        closest: (sel: string) => (sel === 'button.excl' || sel === '[data-i18n]' ? btn : sel === 'tr' ? row : sel === 'table' ? table : null),
      };
      row.btn = btn;
      rows.push(row);
    }
    if (!rows.length) continue;
    tables++;
    const click = (r: (typeof rows)[number]) => listeners.forEach((fn) => fn({ target: r.btn }));
    const label = `portfolio table ${tables}`;
    const ssr = cellsHtml.map((c) => signs(c.html.split('<span data-t="')[0]!));
    if (ssr.some((s) => /pos|neg/.test(s))) fail(`${label}: the server-rendered footer uses pos/neg (${ssr.join(' | ')})`);

    click(rows[0]!);
    // After excluding the first holding: each footer sign follows the sum of what is left.
    const left = rows.slice(1).map((r) => (r.btn as { dataset: Record<string, string> }).dataset);
    const sum = (k: string) => left.reduce((t, d) => t + (parseFloat(d[k]!) || 0), 0);
    const want = (n: number) => (n > 0 ? 'up' : n < 0 ? 'down' : '');
    for (const c of cells) {
      const got = signs(c.innerHTML);
      if (/pos|neg/.test(got)) fail(`${label}: excluding a holding wrote ${got} into the ${c.dataset.t} total`);
      const expect = c.dataset.t === 'inc' ? (sum('inc') ? 'up' : '') : ['rea', 'unr'].includes(c.dataset.t) ? want(sum(c.dataset.t)) : null;
      if (expect !== null && got !== expect) fail(`${label}: ${c.dataset.t} total of ${sum(c.dataset.t)} coloured "${got}", expected "${expect}"`);
    }
    click(rows[0]!);
    // Every holding back: the same colours the server printed.
    const back = cells.map((c) => signs(c.innerHTML));
    if (back.join('|') !== ssr.join('|'))
      fail(`${label}: after adding every holding back the footer reads ${back.join(' | ')}, the server printed ${ssr.join(' | ')}`);
  }
  if (!tables) fail('the English portfolio has no table with exclude buttons to test');
  else if (failures === before) ok(`portfolio exclude/re-include keeps English sign colours on ${tables} table(s), and they match the server's`);

  // Server-rendered numeric tiles that once kept the fixed colours.
  const tileClass = (page: string, label: RegExp) =>
    [...page.matchAll(new RegExp(`<div class="tile-label">${label.source}</div><div class="tile-num ([^"]*)">`, 'g'))].map((m) => m[1]!);
  const problems: string[] = [];
  const income = tileClass(await (await fetch(base + '/report')).text(), /Income/);
  if (income.join() !== 'up') problems.push(`/report income tile is "${income.join()}", expected up`);
  // The status tiles beside them (scheduled, to handle) keep their own colours.
  const owed = tileClass(await (await fetch(base + '/cards')).text(), /Outstanding [A-Z]{3}/);
  if (!owed.length || owed.some((c) => c !== 'down')) problems.push(`/cards outstanding totals are "${owed.join(', ')}", expected down`);
  // Not /carry's FX tile: the demo has no carry configuration, so the page shows none.
  for (const p of problems) fail(p);
  if (!problems.length) ok(`report income (up) and card outstanding (${owed.length}× down) tiles`);
}

async function englishUi(home: string, env: NodeJS.ProcessEnv): Promise<void> {
  console.log('\n▸ English UI');
  {
    // One English per key: the catalogue is merged, so two files disagreeing means one silently loses.
    const { conflictingKeys } = await import('./i18n.js');
    const conflicts = conflictingKeys();
    if (conflicts.length) fail(`${conflicts.length} key(s) translated differently in two dictionaries (use tc() for a second form):\n    ${conflicts.join('\n    ')}`);
    else ok('dictionaries agree: no key has two English translations');
  }
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const tsx = join(APP, 'node_modules/.bin/tsx');
  const enHome = join(home, 'en');
  mkdirSync(enHome, { recursive: true });
  // Dated today, like the main demo: the server reads the real clock, and a demo that ended a
  // year ago has nothing left in its last twelve months.
  const enEnv: NodeJS.ProcessEnv = { ...env, LEDGER_HOME: enHome };
  run('demo --locale en', tsx, ['src/cli.ts', 'demo', '--locale', 'en'], enEnv);
  const enPath = join(enHome, 'ledger.sqlite');
  {
    // The English starter tree: every node named, the same roles as the Chinese one, the demo healthy.
    const { CATEGORY_TREE, CATEGORY_EN } = await import('../src/init.js');
    const R = await import('../src/roles.js');
    const { open } = await import('../src/db.js');
    const { ledgerHealth } = await import('../src/health.js');
    const { withLocale } = await import('../src/i18n/index.js');
    const unnamed = CATEGORY_TREE.flatMap(([p, kids]) => [p, ...kids.map((k) => `${p}:${k}`)]).filter((f) => !CATEGORY_EN[f]);
    if (unnamed.length) fail(`CATEGORY_EN lacks ${unnamed.join(', ')}`);
    const db = open(enPath);
    try {
      const roles = db.prepare('SELECT COUNT(*) AS n FROM category_roles').get() as { n: number };
      if (roles.n < R.STARTER_ROLES.length) fail(`English starter tree has ${roles.n} role assignments, expected ${R.STARTER_ROLES.length}`);
      const cjk = db
        .prepare("SELECT name FROM categories UNION ALL SELECT name FROM accounts UNION ALL SELECT name FROM payees UNION ALL SELECT name FROM asset_classes UNION ALL SELECT COALESCE(comment, '') FROM transactions")
        .all()
        .map((r) => (r as { name: string }).name)
        .filter((n) => /[\u3400-\u9fff]/.test(n));
      if (cjk.length) fail(`English demo data holds Chinese: ${[...new Set(cjk)].slice(0, 5).join(' | ')}`);
      const demoToday = (db.prepare("SELECT value FROM meta WHERE key = 'demo_today'").get() as { value: string }).value;
      const notOk = withLocale('en', () => ledgerHealth(db, { today: demoToday }).items.filter((i) => i.status !== 'ok' && i.status !== 'info'));
      if (notOk.length) fail(`English demo health: ${notOk.map((i) => `${i.key}: ${i.summary}`).join('; ')}`);
      if (!unnamed.length && roles.n >= R.STARTER_ROLES.length && !cjk.length && !notOk.length)
        ok('English demo: starter tree named and given its roles, no Chinese in names or memos, health green');
    } finally {
      db.close();
    }
  }
  {
    // The demo on a fixed day, on a ledger of its own whatever day this runs: FCN B's worst name
    // can fall about 5.6% before its conversion price (the AI docs quote it).
    const PINNED = '2026-11-06';
    const { open } = await import('../src/db.js');
    const { initDatabase } = await import('../src/init.js');
    const { generateDemo } = await import('../src/demo.js');
    const { withLocale } = await import('../src/i18n/index.js');
    const { structuredNotes } = await import('../src/mcp/read.js');
    const db = open(':memory:');
    try {
      withLocale('en', () => initDatabase(db, { locale: 'en' }));
      generateDemo(db, { today: PINNED });
      const sn = withClock(PINNED, () => withLocale('en', () => structuredNotes(db))).data as {
        fcns: Array<{ code: string; status: string; worst_underlying: string; buffer_to_conversion: string }>;
      };
      const b = sn.fcns.find((n) => n.code === 'DEMO-FCN-B');
      if (!b || b.status !== 'danger' || (Number(b.buffer_to_conversion) * 100).toFixed(1) !== '5.6' || b.worst_underlying !== 'DEMO-ORC')
        fail(`structured_notes on the pinned demo: ${JSON.stringify(b)}`);
      else ok(`structured_notes on the pinned demo: DEMO-FCN-B ${b.status}, DEMO-ORC can fall 5.6% before its conversion price`);
    } finally {
      db.close();
    }
  }

  const port = await freePort();
  const server = spawn(tsx, ['src/web/server.ts'], { cwd: APP, env: { ...enEnv, PORT: String(port) }, stdio: 'pipe' });
  let log = '';
  server.stdout?.on('data', (b: Buffer) => (log += b.toString()));
  server.stderr?.on('data', (b: Buffer) => (log += b.toString()));
  const perRoute = new Map<string, { pages: number; chars: number; worst: string; worstN: number; snippets: Map<string, number> }>();
  const note = (route: string, url: string, text: string) => {
    const r = perRoute.get(route) ?? { pages: 0, chars: 0, worst: '', worstN: 0, snippets: new Map<string, number>() };
    r.pages++;
    const n = (text.match(CJK_CHARS) ?? []).length;
    if (n > r.worstN) {
      r.worst = url;
      r.worstN = n;
    }
    r.chars += n;
    for (const m of text.matchAll(/[^\s<>]{0,12}[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff60][^<>]{0,24}/g)) {
      const k = m[0].replace(/\s+/g, ' ').trim();
      r.snippets.set(k, (r.snippets.get(k) ?? 0) + 1);
    }
    perRoute.set(route, r);
  };
  try {
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        await fetch(base + '/');
        break;
      } catch {
        if (Date.now() > deadline) throw new Error(`English server did not start:\n${log}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const urls = [...routePaths(), ...(await entityUrls(enPath)), ...(await variantUrls(enPath))];
    let langOk = true;
    for (const u of urls) {
      const res = await fetch(base + u, { redirect: 'manual' });
      const html = await res.text();
      if (res.status !== 200) {
        fail(`en ${u}: HTTP ${res.status}`);
        continue;
      }
      if (!/<html lang="en">/.test(html)) langOk = false;
      note(u.split('?')[0]!, u, readableText(html));
    }
    {
      const res = await fetch(base + '/no-such-page');
      if (res.status !== 404) fail(`en 404 page: HTTP ${res.status}`);
      note('(404)', '/no-such-page', readableText(await res.text()));
      for (const p of ['/offline.html', '/manifest.webmanifest']) note(p, p, readableText(await (await fetch(base + p)).text()));
    }
    if (!langOk) fail('en pages without <html lang="en">');
    // The login page, rendered as the server would for this ledger.
    {
      const { withLocale } = await import('../src/i18n/index.js');
      const { loginPage } = await import('../src/web/auth.js');
      note('(login)', '(login)', readableText(withLocale('en', () => loginPage('x'))));
    }
    // The language setting: switching to zh-TW renames the asset classes and the pages follow; back again.
    {
      const post = (locale: string) =>
        fetch(base + '/settings/locale', {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
          body: new URLSearchParams({ locale }).toString(),
        });
      const r1 = await post('zh-TW');
      const zh = await (await fetch(base + '/')).text();
      const { open } = await import('../src/db.js');
      const db = open(enPath);
      const cls = (db.prepare("SELECT name FROM asset_classes WHERE code = 'cash'").get() as { name: string }).name;
      db.close();
      const r2 = await post('en');
      const en = await (await fetch(base + '/')).text();
      if (r1.status !== 303 || r2.status !== 303 || !/<html lang="zh-Hant">/.test(zh) || !zh.includes('淨資產') || cls !== '現金' || !/<html lang="en">/.test(en))
        fail(`language setting: ${r1.status}/${r2.status}, zh page ${/<html lang="zh-Hant">/.test(zh)}, cash class "${cls}", back to en ${/<html lang="en">/.test(en)}`);
      else ok('language setting: en → zh-TW (pages and asset class names follow) → en');
      if ((await post('xx')).headers.get('location')?.includes('error=') !== true) fail('an unknown locale was not refused');
    }
    // The change card: refresh stores its bucket labels as Chinese keys (movers.ts) and the
    // page translates them, so a ledger refreshed in either language reads in the current one.
    {
      const { open, setMeta } = await import('../src/db.js');
      const db = open(enPath);
      const labels = ['台股', '美股', '港股', '其他股票', '基金', '債券', '結構型商品', '保險', '退休金', '貸款', '不動產', '其他'];
      setMeta(db, 'last_refresh_change', JSON.stringify({
        at: '2026-11-06T09:00:00.000Z', before: '1000000', after: '1012345',
        buckets: [{ label: 'USD 匯率', kind: 'fx', amount: '2345' }, ...labels.map((label) => ({ label, kind: 'market', amount: '1000' }))],
        movers: [{ name: 'Stock A', label: '台股', amount: '1000' }],
        notes: [],
      }));
      db.close();
      const html = await (await fetch(base + '/')).text();
      if (!html.includes('class="rft"')) fail('the change card is not on the English dashboard');
      note('/', '/ (change card)', readableText(html));
    }
    await signColours(base);
    // The states the demo never reaches, where engine text shows up that a healthy ledger
    // hides: every category role unmapped (未對應), quote sources that are off, a security
    // without prices, no FX rates at all (incomplete totals). Every page again.
    {
      const { open } = await import('../src/db.js');
      const db = open(enPath);
      db.exec(`DELETE FROM category_roles;
               UPDATE securities SET quote_symbol = 'DEMO' || id WHERE quote_source IN ('yahoo', 'ft', 'public');
               DELETE FROM security_prices WHERE security_id = (SELECT MIN(id) FROM securities);
               DELETE FROM fx_rates;`);
      db.close();
      for (const u of [...routePaths(), ...(await entityUrls(enPath))]) {
        const res = await fetch(base + u, { redirect: 'manual' });
        const html = await res.text();
        if (res.status !== 200) fail(`en (degraded ledger) ${u}: HTTP ${res.status}`);
        else note(u.split('?')[0]!, `${u} (degraded ledger)`, readableText(html));
      }
    }
    if (/Error|error:/.test(log)) fail(`English server logged errors:\n${log}`);
  } finally {
    server.kill();
  }

  const rows = [...perRoute].sort((a, b) => b[1].chars - a[1].chars);
  const total = rows.reduce((a, [, r]) => a + r.chars, 0);
  const lines = [
    `# Chinese characters left on English pages (npm test -- --i18n), ${new Date().toISOString()}`,
    `# route  pages  cjk-chars  worst-url`,
    ...rows.map(([route, r]) => `${route}\t${r.pages}\t${r.chars}\t${r.worst}`),
    '',
    ...rows
      .filter(([, r]) => r.chars)
      .flatMap(([route, r]) => [
        `## ${route}`,
        ...[...r.snippets].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, n]) => `  ${n}×  ${k}`),
        '',
      ]),
  ];
  const reportPath = process.env.FENHAO_I18N_REPORT ?? join(process.env.FENHAO_CHECK_TMP ?? tmpdir(), 'fenhao-i18n-report.txt');
  writeFileSync(reportPath, lines.join('\n'));
  const left = rows.filter(([, r]) => r.chars);
  console.log(`  ${left.length} of ${rows.length} routes still show Chinese, ${total} characters in all (report: ${reportPath})`);
  for (const [route, r] of left.slice(0, 12)) console.log(`    ${route.padEnd(24)} ${String(r.chars).padStart(6)}`);
  if (left.length > 12) console.log(`    … ${left.length - 12} more in the report`);
  const required = [...new Set([...routePaths(), ...EN_EXTRA_PAGES])];
  for (const route of required) if (!perRoute.get(route)) fail(`English crawl did not reach ${route}`);
  const leaks = rows.filter(([route, r]) => r.chars && !(route in EN_CJK_ALLOWED));
  for (const [route, r] of leaks) fail(`${route} shows Chinese in English (${r.worst}): ${[...r.snippets.keys()].slice(0, 5).join(' | ')}`);
  if (!leaks.length) ok(`no Chinese on any English page: ${rows.reduce((a, [, r]) => a + r.pages, 0)} pages, ${rows.length} routes`);
}

function finish(): void {
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exitCode = failures ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
