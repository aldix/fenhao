/**
 * TDCC passbook check (src/tdcc.ts): the bbox parse under a watermark, the
 * self-checks that refuse a file whole, the holdings and movements
 * reconciliation on a small synthetic ledger with hand-written answers, the
 * CLI, and the web flow on the demo ledger (which it must not change).
 *
 * The ledger, ROC year 119 = 2030:
 *   A 7101 (twse): buy 1000 on 02-27; buy 300 + 200 on 05-06 (one fill booked as two); sell 500 on 06-10
 *   B 7102 (tpex): buy 2000 on 04-01
 *   C 7103 (twse): buy 300 on 03-15, 100 on 05-01, 100 on 05-06 -> ledger only (500); the 100s also test matching the most rows
 *   (7104 is in the passbook, not in the ledger)
 * The passbook:
 *   holdings  7101 1,000 · 7102 2,100 · 7104 50
 *   movements 03-02 7101 in 1000 (ledger 3 days earlier: matched)
 *             04-29 7102 in 2000 (ledger 28 days earlier: outside the window, named as a likely wrong date)
 *             05-06 7101 in 500  (two ledger trades of that day: matched as a split)
 *             06-10 7101 out 500 (matched)
 *             07-01 7102 in 100  劃撥配發 (not in the ledger, no near trade)
 *             07-02 7104 in 50   (no such security)
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { open } from '../src/db.js';
import { initDatabase } from '../src/init.js';
import { saveAccount } from '../src/accounts.js';
import { saveSecurity } from '../src/securities.js';
import { addEntry } from '../src/entry.js';
import { checkHoldings, checkMovements, formatPassbookCheck, parsePassbook, passbookFromBytes, PassbookError } from '../src/tdcc.js';
import { holdingsFixture, movementsFixture, type FixtureHolding, type FixtureMovement } from './tdcc-fixtures.js';

const HOLDINGS: FixtureHolding[] = [
  { code: '7101', name: '範例電子', qty: 1000, price: '50.5', value: 50500 },
  { code: '7102', name: '範例光電', qty: 2100, price: '12.35', value: 25935 },
  { code: '7104', name: '範例化工', qty: 50, price: '200', value: 10000 },
];

// Newest first, as the real file lists them.
const MOVEMENTS: FixtureMovement[] = [
  { date: '119/07/02', code: '7104', name: '範例化工', memo: '買進', in: 50, balance: 50 },
  { date: '119/07/01', code: '7102', name: '範例光電', memo: '劃撥配發', in: 100, balance: 2100 },
  { date: '119/06/10', code: '7101', name: '範例電子', memo: '賣出', out: 500, balance: 1000 },
  { date: '119/05/06', code: '7101', name: '範例電子', memo: '買進', in: 500, balance: 1500 },
  { date: '119/04/29', code: '7102', name: '範例光電', memo: '買進', in: 2000, balance: 2000 },
  { date: '119/03/02', code: '7101', name: '範例電子', memo: '買進', in: 1000, balance: 1000 },
];

// A refusal names a position, never the file's content: it travels in the redirect URL and so
// into the access log. Every fixture name starts with 範例, every quantity has a comma or is 50+.
const refused = (html: string, why: RegExp, what: string) =>
  assert.throws(
    () => parsePassbook(html),
    (e: unknown) => e instanceof PassbookError && why.test(e.message) && !/範例|71\?|[0-9],[0-9]{3}|買進|賣出/.test(e.message),
    what,
  );

export async function checkTdcc(home: string, app: string, env: NodeJS.ProcessEnv, base: string): Promise<void> {
  console.log('\n▸ TDCC passbook check');

  // Parse: three holdings over two pages plus an empty credit section, under a watermark.
  const hHtml = holdingsFixture(HOLDINGS);
  const h = parsePassbook(hHtml);
  assert.equal(h.kind, 'holdings');
  assert.equal(h.generated, '2030-07-15');
  assert.equal(h.broker, '範例證券總公司');
  assert.equal(h.brokerCode, '9Z99');
  assert.deepEqual(
    h.holdings.map((x) => [x.item, x.code, x.name, x.quantity, x.price, x.priceDate, x.value]),
    [
      [1, '7101', '範例電子', '1000', '50.5', '2030-07-14', '50500'],
      [2, '7102', '範例光電', '2100', '12.35', '2030-07-14', '25935'],
      [3, '7104', '範例化工', '50', '200', '2030-07-14', '10000'],
    ],
  );
  assert.equal(h.checks.length, 2);
  const mHtml = movementsFixture(MOVEMENTS);
  const m = parsePassbook(mHtml);
  assert.equal(m.kind, 'movements');
  assert.deepEqual(m.period, { from: '2030-01-01', to: '2030-07-15' });
  // Oldest first after the parse; the direction comes from the column, not the memo.
  assert.deepEqual(
    m.movements.map((x) => [x.date, x.code, x.direction, x.quantity, x.balance, x.memo]),
    [
      ['2030-03-02', '7101', 'in', '1000', '1000', '買進'],
      ['2030-04-29', '7102', 'in', '2000', '2000', '買進'],
      ['2030-05-06', '7101', 'in', '500', '1500', '買進'],
      ['2030-06-10', '7101', 'out', '500', '1000', '賣出'],
      ['2030-07-01', '7102', 'in', '100', '2100', '劃撥配發'],
      ['2030-07-02', '7104', 'in', '50', '50', '買進'],
    ],
  );
  // The same file in ascending order reads the same.
  assert.deepEqual(parsePassbook(movementsFixture([...MOVEMENTS].reverse())).movements, m.movements);
  console.log('  ✓ holdings and movements read from word boxes under a watermark taller and more numerous than the text, over several pages');

  // Self-checks: each refuses the whole file.
  refused(holdingsFixture(HOLDINGS, { printedTotals: [76435, 86436] }), /^第 2 頁印的累計市值/, 'a running total one off');
  refused(holdingsFixture(HOLDINGS.map((x, i) => (i === 1 ? { ...x, value: (x.value as number) + 1 } : x)), { printedTotals: [76435, 86435] }), /^第 1 頁印的累計市值/, 'a market value one off');
  refused(holdingsFixture(HOLDINGS, { items: [1, 3, 4] }), /項次跳號/, 'a skipped item number (a row the parse lost)');
  refused(
    movementsFixture(MOVEMENTS.map((x) => (x.date === '119/05/06' ? { ...x, balance: 1501 } : x))),
    /^第 4 筆異動的餘額/,
    'a balance that does not carry',
  );
  refused(movementsFixture([MOVEMENTS[2]!, MOVEMENTS[0]!, MOVEMENTS[1]!]), /順序/, 'movements out of date order');
  // A data row that cannot be read refuses the file, alone or among readable rows.
  const badCode = (x: FixtureMovement) => ({ ...x, code: '71?1' });
  refused(movementsFixture([badCode(MOVEMENTS[5]!)]), /^第 1 筆異動（第 1 頁）讀不出來/, 'the only movement unreadable');
  refused(movementsFixture(MOVEMENTS.map((x, i) => (i === 3 ? badCode(x) : x))), /^第 4 筆異動（第 1 頁）讀不出來/, 'one unreadable movement among readable ones');
  refused(holdingsFixture(HOLDINGS.map((x, i) => (i === 2 ? { ...x, code: '71?4' } : x))), /第 3 項.*讀不出來/, 'an unreadable holding code');
  refused(holdingsFixture(HOLDINGS, { generated: '' }), /產製時間/, 'holdings without a generation date');
  // Dates: an unreadable movement date is still a movement (found by its amounts), and a
  // date must exist on the calendar, in a row, a holdings snapshot or a query period.
  const badDate = (x: FixtureMovement) => ({ ...x, date: '119/0?/06' });
  refused(movementsFixture([badDate(MOVEMENTS[5]!)]), /讀不出來/, 'the only movement with an unreadable date');
  refused(movementsFixture(MOVEMENTS.map((x, i) => (i === 5 ? badDate(x) : x))), /^第 6 筆異動（第 2 頁）讀不出來/, 'an unreadable date among readable movements, on page 2');
  refused(movementsFixture(MOVEMENTS.map((x, i) => (i === 0 ? { ...x, date: '119/05/32' } : x)).slice(0, 1)), /讀不出來/, 'a movement on 05-32');
  refused(holdingsFixture(HOLDINGS, { generated: '119年02月30日' }), /產製時間/, 'holdings generated on 02-30');
  refused(movementsFixture(MOVEMENTS, { period: '119年01月01日至119年02月30日' }), /查詢期間/, 'a query period ending on 02-30');
  // A damaged figure (letter O for zero) is refused by position; the parse error that would
  // quote it never surfaces.
  for (const [html, why, what] of [
    [movementsFixture([{ ...MOVEMENTS[5]!, balance: '1,00O' }]), /^第 1 筆異動（第 1 頁）有一個數字讀不出來/, 'a damaged balance'],
    [movementsFixture([{ ...MOVEMENTS[5]!, in: '1,O00' }]), /^第 1 筆異動（第 1 頁）有一個數字讀不出來/, 'a damaged quantity'],
    [holdingsFixture(HOLDINGS.map((x, i) => (i === 1 ? { ...x, value: '25,93S' } : x)), { printedTotals: [50500, 60500] }), /^第 2 項有一個數字讀不出來/, 'a damaged market value'],
  ] as const) {
    refused(html, why, what);
    assert.throws(() => parsePassbook(html), (e: unknown) => !/O0|0O|93S/.test((e as Error).message), `${what}: the figure is quoted`);
  }
  // A movements file with no rows is a real answer for a quiet period.
  assert.equal(parsePassbook(movementsFixture([])).movements.length, 0, 'an empty movements file');
  refused('<doc><page><word xMin="1" yMin="1" xMax="2" yMax="13">hello</word></page></doc>', /不是集保/, 'not a passbook');
  assert.throws(() => passbookFromBytes(Buffer.from('%PDF-1.4 not really')), (e: unknown) => e instanceof Error && !(e instanceof PassbookError), 'a broken PDF');
  console.log('  ✓ refused whole: a running total or a market value one off, a skipped item, a balance that does not carry, mixed date order, an unreadable row or date (alone or among others), a damaged quantity, balance or market value (by position, never quoted), dates not on the calendar (row, snapshot, period), holdings without a date, not a passbook; an empty movements file reads as empty');

  // Reconcile against a small synthetic ledger.
  const path = join(home, 'tdcc.sqlite');
  const db = open(path);
  try {
    initDatabase(db, { base: 'TWD' });
    const acct = (name: string, assetClass: string) => {
      const r = saveAccount(db, { name, currency: 'TWD', assetClass, initialBalance: '0' });
      if (!r.ok || !r.id) throw new Error(r.error);
      return r.id;
    };
    const sec = (name: string, code: string, quoteSource: string) => {
      const r = saveSecurity(db, { name, assetClass: 'equity', currency: 'TWD', quoteSource, quoteSymbol: code });
      if (!r.ok || !r.id) throw new Error(r.error);
      return r.id;
    };
    const bank = acct('TDCC bank', 'cash');
    const broker = acct('TDCC broker', 'equity');
    const A = sec('Example A', '7101', 'twse');
    const B = sec('Example B', '7102', 'tpex');
    const C = sec('Example C', '7103', 'twse');
    const ids: Record<string, number> = {};
    const trade = (key: string, date: string, securityId: number, tradeType: 'buy' | 'sell', quantity: string) => {
      const r = addEntry(db, {
        date,
        type: tradeType === 'buy' ? 'expense' : 'income',
        accountId: broker,
        amount: '1000',
        trade: { tradeType, securityId, quantity, price: '1', fundingAccountId: bank },
      });
      if (!r.ok || !r.id) throw new Error(r.error);
      ids[key] = r.id;
    };
    trade('a1', '2030-02-27', A, 'buy', '1000');
    trade('a2', '2030-05-06', A, 'buy', '300');
    trade('a3', '2030-05-06', A, 'buy', '200');
    trade('a4', '2030-06-10', A, 'sell', '500');
    trade('b1', '2030-04-01', B, 'buy', '2000');
    trade('c1', '2030-03-15', C, 'buy', '300');
    trade('c2', '2030-05-01', C, 'buy', '100');
    trade('c3', '2030-05-06', C, 'buy', '100');

    const hr = checkHoldings(db, h);
    assert.equal(hr.asOf, '2030-07-15');
    assert.deepEqual(hr.match.map((x) => [x.code, x.passbook, x.ledger]), [['7101', '1000', '1000']]);
    assert.deepEqual(hr.mismatch.map((x) => [x.code, x.passbook, x.ledger, x.securityId]), [
      ['7102', '2100', '2000', B],
      ['7104', '50', '0', null],
    ]);
    assert.deepEqual(hr.ledgerOnly.map((x) => [x.code, x.ledger]), [['7103', '500']]);

    const mr = checkMovements(db, m);
    const got = (x: (typeof mr.matched)[number]) => [x.date, x.code, x.match!.map((t) => t.transactionId).sort((p, q) => p - q)];
    assert.deepEqual(mr.matched.map(got), [
      ['2030-03-02', '7101', [ids.a1]],
      ['2030-05-06', '7101', [ids.a2, ids.a3].sort((p, q) => p! - q!)],
      ['2030-06-10', '7101', [ids.a4]],
    ]);
    assert.deepEqual(
      mr.missing.map((x) => [x.date, x.code, x.securityId, x.near?.transactionId ?? null]),
      [
        ['2030-04-29', '7102', B, ids.b1],
        ['2030-07-01', '7102', B, null],
        ['2030-07-02', '7104', null, null],
      ],
    );
    // The most rows first: 05-06 must not take the 05-06 trade (gap 0) when that leaves 05-10
    // with nothing; 05-01 → 05-06 (+5) and 05-06 → 05-10 (+4) match both, each trade once.
    const both = checkMovements(
      db,
      parsePassbook(
        movementsFixture([
          { date: '119/05/10', code: '7103', name: '範例紡織', memo: '買進', in: 100, balance: 500 },
          { date: '119/05/06', code: '7103', name: '範例紡織', memo: '買進', in: 100, balance: 400 },
        ]),
      ),
    );
    assert.deepEqual(
      both.matched.map((x) => [x.date, x.match!.map((t) => t.transactionId)]),
      [
        ['2030-05-06', [ids.c2]],
        ['2030-05-10', [ids.c3]],
      ],
    );
    assert.equal(both.missing.length, 0);
    // One to one: a second identical passbook row finds nothing left.
    const twice = parsePassbook(
      movementsFixture([
        { date: '119/03/03', code: '7101', name: '範例電子', memo: '買進', in: 1000, balance: 2000 },
        { date: '119/03/02', code: '7101', name: '範例電子', memo: '買進', in: 1000, balance: 1000 },
      ]),
    );
    const tw = checkMovements(db, twice);
    assert.equal(tw.matched.length, 1);
    assert.equal(tw.matched[0]!.date, '2030-03-02', 'the nearer date takes the trade');
    assert.equal(tw.missing.length, 1);

    const report = formatPassbookCheck(db, [h, m]);
    assert.equal(report.ok, false);
    assert.match(report.text, /1 支相符、2 支不符/);
    assert.match(report.text, /6 筆異動，帳上找到 3 筆，缺 3 筆/);
    assert.ok(!/NaN|undefined/.test(report.text), 'report text');
  } finally {
    db.close();
  }
  console.log('  ✓ holdings: match, mismatch, unknown code as 0, ledger-only; movements: within the window, the most rows before the nearest dates, one fill booked as two, one to one, a wrong date named, unknown security');

  // CLI, on the synthetic ledger: exits non-zero when anything disagrees, writes nothing.
  const hFile = join(home, 'tdcc-holdings.html');
  const mFile = join(home, 'tdcc-movements.html');
  writeFileSync(hFile, hHtml);
  writeFileSync(mFile, mHtml);
  const dumpOf = (p: string) => {
    const d = open(p);
    try {
      return (d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
        .map(({ name }) => `${name}\n${JSON.stringify(d.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`).all())}`)
        .join('\n');
    } finally {
      d.close();
    }
  };
  const synthBefore = dumpOf(path);
  const cli = spawnSync(join(app, 'node_modules/.bin/tsx'), ['src/cli.ts', 'tdcc', hFile, mFile], {
    cwd: app,
    env: { ...env, LEDGER_DB: path },
    encoding: 'utf8',
  });
  assert.equal(cli.status, 1, `CLI exit: ${cli.stdout}${cli.stderr}`);
  assert.match(cli.stdout, /缺 3 筆/);
  assert.match(cli.stdout, /7102.*日期可能記錯/);
  const undated = join(home, 'tdcc-undated.html');
  writeFileSync(undated, holdingsFixture(HOLDINGS, { generated: '' }));
  const cliUndated = spawnSync(join(app, 'node_modules/.bin/tsx'), ['src/cli.ts', 'tdcc', undated], { cwd: app, env: { ...env, LEDGER_DB: path }, encoding: 'utf8' });
  assert.equal(cliUndated.status, 1, 'CLI on undated holdings');
  assert.match(cliUndated.stderr, /產製時間/, `CLI on undated holdings: ${cliUndated.stdout}${cliUndated.stderr}`);
  assert.ok(!/相符/.test(cliUndated.stdout), 'CLI compared undated holdings');
  rmSync(undated, { force: true });
  const badDateFile = join(home, 'tdcc-bad-date.html');
  writeFileSync(badDateFile, movementsFixture([{ ...MOVEMENTS[5]!, date: '119/0?/06' }]));
  const cliBadDate = spawnSync(join(app, 'node_modules/.bin/tsx'), ['src/cli.ts', 'tdcc', badDateFile], { cwd: app, env: { ...env, LEDGER_DB: path }, encoding: 'utf8' });
  assert.equal(cliBadDate.status, 1, 'CLI on an unreadable movement date');
  assert.match(cliBadDate.stderr, /讀不出來/, `CLI on an unreadable movement date: ${cliBadDate.stdout}${cliBadDate.stderr}`);
  assert.ok(!/筆異動/.test(cliBadDate.stdout), 'CLI reconciled a file with an unreadable date');
  rmSync(badDateFile, { force: true });
  assert.equal(dumpOf(path), synthBefore, 'the CLI changed the ledger');
  rmSync(path, { force: true });
  console.log('  ✓ npm run tdcc: both files, exit 1 on a difference, undated holdings and an unreadable date refused, ledger unchanged');

  // Web, on the demo ledger (no TW codes there: every security is unknown). Nothing may change.
  const demo = join(home, 'ledger.sqlite');
  const demoBefore = dumpOf(demo);
  const post = (files: Array<[string, string]>) => {
    const fd = new FormData();
    files.forEach(([name, text], i) => fd.append(i ? 'file_b' : 'file_a', new Blob([text]), name));
    return fetch(`${base}/import/tdcc/upload`, { method: 'POST', body: fd, redirect: 'manual' });
  };
  const up = await post([['holdings.html', hHtml], ['movements.html', mHtml]]);
  const sid = /s=([0-9a-f]{16})/.exec(up.headers.get('location') ?? '')?.[1];
  assert.ok(up.status === 303 && sid, `/import/tdcc/upload: ${up.status} ${up.headers.get('location')}`);
  const page = await (await fetch(`${base}/import/tdcc?s=${sid}`)).text();
  for (const s of ['庫存核對', '異動核對', '0 支相符、3 支不符', '6 筆異動，帳上找到 0 筆，缺 6 筆', '帳上沒有這個證券', '市值合計 86,435 等於檔案印的累計市值'])
    assert.ok(page.includes(s), `/import/tdcc page lacks ${s}`);
  assert.ok(!/NaN|undefined|Infinity/.test(page), '/import/tdcc page text');
  const bad = await post([['bad.html', holdingsFixture(HOLDINGS, { items: [1, 3, 4] })]]);
  assert.match(decodeURIComponent(bad.headers.get('location') ?? ''), /error=.*項次跳號/, 'a refused file goes back with the reason');
  const two = await post([['a.html', hHtml], ['b.html', hHtml]]);
  assert.match(decodeURIComponent(two.headers.get('location') ?? ''), /兩份都是/, 'two holdings files');
  const undatedUp = await post([['undated.html', holdingsFixture(HOLDINGS, { generated: '' })]]);
  assert.match(decodeURIComponent(undatedUp.headers.get('location') ?? ''), /error=.*產製時間/, 'undated holdings on the web');
  // The refused row must not reach the redirect URL or the access log: a marker in its memo.
  const MARK = 'ZQMARKERX';
  const badDateUp = await post([['bad-date-9Z99000ACCT.html', movementsFixture([{ ...MOVEMENTS[5]!, date: '119/0?/06', memo: MARK, in: 4321, balance: 4321 }])]]);
  const badLocation = badDateUp.headers.get('location') ?? '';
  assert.match(decodeURIComponent(badLocation), /error=第 1 份檔案讀不了：第 1 筆異動（第 1 頁）讀不出來/, 'an unreadable movement date on the web');
  const shown = await (await fetch(base + badLocation)).text();
  assert.ok(shown.includes('第 1 筆異動（第 1 頁）讀不出來'), 'the refusal is shown on the page');
  const log = readFileSync(join(home, 'access.log'), 'utf8');
  const safeDecode = (x: string) => {
    try {
      return decodeURIComponent(x);
    } catch {
      return x;
    }
  };
  assert.ok(log.includes('/import/tdcc?error='), 'the access log has the redirected GET (else the next check proves nothing)');
  // The same for a damaged figure, and for an error the parser did not raise (a broken PDF):
  // that one gets a fixed message, whatever it said.
  const damaged = await post([['damaged-9Z99000ACCT.html', movementsFixture([{ ...MOVEMENTS[5]!, memo: MARK, balance: '67,89O' }])]]);
  const damagedLocation = damaged.headers.get('location') ?? '';
  assert.match(decodeURIComponent(damagedLocation), /error=第 1 份檔案讀不了：第 1 筆異動（第 1 頁）有一個數字讀不出來/, 'a damaged balance on the web');
  assert.ok((await (await fetch(base + damagedLocation)).text()).includes('有一個數字讀不出來'), 'the damaged-figure refusal is shown');
  const broken = await post([['broken-9Z99000ACCT.pdf', `%PDF-1.4 ${MARK} 67,89O`]]);
  const brokenLocation = broken.headers.get('location') ?? '';
  assert.match(decodeURIComponent(brokenLocation), /error=第 1 份檔案讀不了：不是集保存摺，或檔案損壞/, 'a broken PDF on the web');
  await fetch(base + brokenLocation);
  const logAfter = readFileSync(join(home, 'access.log'), 'utf8');
  for (const loc of [damagedLocation, brokenLocation]) assert.ok(logAfter.includes(loc.slice(0, 40)), 'the refusal GETs are logged');
  for (const leak of ['67,89O', '6789O', '89O', MARK, '9Z99000ACCT'])
    for (const where of [damagedLocation, brokenLocation, logAfter])
      assert.ok(!where.includes(leak) && !safeDecode(where).includes(leak), `${leak} reached a redirect URL or the access log`);
  for (const leak of [MARK, '4321', '4,321', '9Z99000ACCT'])
    assert.ok(!decodeURIComponent(badLocation).includes(leak) && !log.includes(leak) && !safeDecode(log).includes(leak), `a refused row's ${leak} reached the URL or access log`);
  const none = await post([]);
  assert.match(decodeURIComponent(none.headers.get('location') ?? ''), /沒有選擇檔案/, 'no file');
  const expired = await (await fetch(`${base}/import/tdcc?s=0000000000000000`)).text();
  assert.ok(expired.includes('這次上傳已過期'), 'an unknown upload id');
  assert.equal(dumpOf(demo), demoBefore, 'the TDCC page changed the demo ledger');
  // Only parsed rows are staged; drop ours.
  const stage = join(home, 'import');
  if (existsSync(stage)) for (const f of readdirSync(stage)) if (f.startsWith(sid!)) rmSync(join(stage, f), { force: true });
  rmSync(hFile, { force: true });
  rmSync(mFile, { force: true });
  console.log('  ✓ /import/tdcc: upload, both checks on one page, a refused file, undated holdings, an unreadable date, a damaged figure and a broken PDF (no row content, figure or file name reaches the URL or access log), two of a kind, no file, an expired id; demo ledger unchanged');
}
