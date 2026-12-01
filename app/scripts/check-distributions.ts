/**
 * Independent distribution oracle for positionDistributions / positionPerformance.
 *
 * A small synthetic ledger with hand-computed answers. Every expected amount below
 * is a literal worked out by hand (the arithmetic is in the comments), never a
 * figure produced by the functions under test. Amounts are compared as fixed-point
 * values at full precision (scale 9), not as formatted strings.
 *
 * Base TWD. FX rows (rate = TWD per unit):
 *   USD 2026-02-01 31    2026-05-01 32
 *   CNY 2026-02-01 4.4   2026-05-01 4
 *   GBP none at all (the "no rate" case)
 * The engine takes the latest rate on or before each payment's own date and
 * converts USD -> CNY through TWD: amount × USD / CNY, rounded half-up at 9 places.
 *
 * Holding H (equity, CNY) owns security S. Holding F (fund, TWD) owns security G.
 *
 *   #  date        booked on   amount       kind                         in H's CNY
 *   1  2026-03-10  H           50.25 CNY    income on the holding        50.25
 *   2  2026-02-15  USD bank    100 USD      dividend tagged S            100×31/4.4 = 704.5454545454… -> 704.545454545
 *   3  2026-05-20  USD bank    80 USD       dividend tagged S            80×32/4 = 640
 *   4  2026-06-01  GBP bank    10 GBP       dividend tagged S            no rate -> null
 *   5  2026-07-01  USD bank    5 USD        dividend tagged S            5×32/4 = 40
 *   6  2026-07-15  H           20 CNY       income on the holding        20
 *   -  2026-04-01  H           1000 CNY     sale (sell trade)            excluded
 *   -  2026-04-02  H           300 CNY      salary-role category         excluded
 *   -  2026-04-03  H           333 CNY      comment contains 賣           excluded
 *   -  2026-03-01  H           777 CNY      recurring template           excluded (bill_id)
 *   7  2026-03-05  TWD bank    12.34 TWD    dividend tagged G -> F       12.34 (same currency)
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { open } from '../src/db.js';
import { initDatabase } from '../src/init.js';
import { saveAccount } from '../src/accounts.js';
import { saveSecurity } from '../src/securities.js';
import { addEntry } from '../src/entry.js';
import { saveBill } from '../src/recurring.js';
import { positionDistributions, positionPerformance } from '../src/performance.js';
import * as D from '../src/decimal.js';
import { withLocale } from '../src/i18n/index.js';
import { accountPage } from '../src/web/pages3.js';

const v = (s: string) => D.parse(s);

export function checkDistributions(home: string): void {
  console.log('\n▸ hand-computed distributions');
  const db = open(join(home, 'distributions.sqlite'));
  try {
    initDatabase(db, { base: 'TWD' });
    const account = (name: string, currency: string) => {
      const r = saveAccount(db, { name, currency, assetClass: 'cash', initialBalance: '0' });
      assert(r.ok && r.id, r.error);
      return r.id!;
    };
    const usd = account('Oracle USD bank', 'USD');
    const gbp = account('Oracle GBP bank', 'GBP');
    const twd = account('Oracle TWD bank', 'TWD');
    const security = (name: string, assetClass: string, currency: string) => {
      const r = saveSecurity(db, { name, assetClass, currency, quoteSource: 'manual', createAccount: true });
      assert(r.ok && r.id && r.accountId, r.error);
      return { sid: r.id!, aid: r.accountId! };
    };
    const S = security('Oracle Share S', 'equity', 'CNY');
    const G = security('Oracle Fund G', 'fund', 'TWD');

    const fx = db.prepare("INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, ?, 'TWD', ?, 'synthetic:distribution-oracle')");
    for (const [date, base, rate] of [
      ['2026-02-01', 'USD', '31'], ['2026-05-01', 'USD', '32'],
      ['2026-02-01', 'CNY', '4.4'], ['2026-05-01', 'CNY', '4'],
    ]) fx.run(date, base, rate);

    const add = (input: Parameters<typeof addEntry>[1]) => {
      const r = addEntry(db, input);
      assert(r.ok && r.id, r.error);
      return r.id!;
    };
    const tagDividend = (transactionId: number, securityId: number) =>
      db.prepare("INSERT INTO trades (transaction_id, security_id, type) VALUES (?, ?, 'dividend')").run(transactionId, securityId);

    // Positions, so each security maps to its holding account. F is funded by a
    // transfer: a position with no money in and only bank-paid distributions has
    // no flows, and positionPerformance leaves it out.
    add({ date: '2026-01-09', type: 'transfer', accountId: twd, amount: '500', toAccountId: G.aid, transferAmount: '500' });
    add({ date: '2026-01-10', type: 'expense', accountId: S.aid, amount: '100',
      trade: { tradeType: 'buy', securityId: S.sid, quantity: '10', price: '10' } });
    add({ date: '2026-01-10', type: 'expense', accountId: G.aid, amount: '500',
      trade: { tradeType: 'buy', securityId: G.sid, quantity: '50', price: '10' } });

    const ids = {
      r1: add({ date: '2026-03-10', type: 'income', accountId: S.aid, amount: '50.25', comment: 'distribution on the holding' }),
      r2: add({ date: '2026-02-15', type: 'income', accountId: usd, amount: '100' }),
      r3: add({ date: '2026-05-20', type: 'income', accountId: usd, amount: '80' }),
      r4: add({ date: '2026-06-01', type: 'income', accountId: gbp, amount: '10' }),
      r5: add({ date: '2026-07-01', type: 'income', accountId: usd, amount: '5' }),
      r6: add({ date: '2026-07-15', type: 'income', accountId: S.aid, amount: '20' }),
      r7: add({ date: '2026-03-05', type: 'income', accountId: twd, amount: '12.34' }),
    };
    for (const id of [ids.r2, ids.r3, ids.r4, ids.r5]) tagDividend(id, S.sid);
    tagDividend(ids.r7, G.sid);

    // Income on the holding that is not a distribution.
    add({ date: '2026-04-01', type: 'income', accountId: S.aid, amount: '1000',
      trade: { tradeType: 'sell', securityId: S.sid, quantity: '1', price: '1000' } });
    const salary = (db.prepare("SELECT category_id AS id FROM category_role_members WHERE role = 'salary' LIMIT 1").get() as { id: number }).id;
    add({ date: '2026-04-02', type: 'income', accountId: S.aid, amount: '300', categoryId: salary });
    add({ date: '2026-04-03', type: 'income', accountId: S.aid, amount: '333', comment: '賣出零股' });
    const template = saveBill(db, { type: 'income', accountId: S.aid, amount: '777', nextDate: '2026-03-01', frequency: 'monthly' });
    assert(template.ok, template.error);

    type Row = [number, string, string | null, string, string, boolean];
    const rows = (asOf: string | undefined, aid: number): Row[] =>
      (positionDistributions(db, asOf).get(aid) ?? []).map((r) => [r.transactionId, r.date, r.amount === null ? null : D.toString(r.amount, 9), D.toString(r.original, 9), r.currency, r.paidOut]);

    const ALL_H: Row[] = [
      [ids.r2, '2026-02-15', '704.545454545', '100.000000000', 'USD', true],
      [ids.r1, '2026-03-10', '50.250000000', '50.250000000', 'CNY', false],
      [ids.r3, '2026-05-20', '640.000000000', '80.000000000', 'USD', true],
      [ids.r4, '2026-06-01', null, '10.000000000', 'GBP', true],
      [ids.r5, '2026-07-01', '40.000000000', '5.000000000', 'USD', true],
      [ids.r6, '2026-07-15', '20.000000000', '20.000000000', 'CNY', false],
    ];
    assert.deepEqual(rows(undefined, S.aid), ALL_H, 'every distribution of H, in date order');
    // asOf includes its own date and excludes the day after.
    assert.deepEqual(rows('2026-05-19', S.aid), ALL_H.slice(0, 2), 'asOf 2026-05-19');
    assert.deepEqual(rows('2026-05-20', S.aid), ALL_H.slice(0, 3), 'asOf 2026-05-20 includes that day');
    assert.deepEqual(rows(undefined, G.aid), [[ids.r7, '2026-03-05', '12.340000000', '12.340000000', 'TWD', true]], 'same-currency payout');
    for (const aid of [usd, gbp, twd]) assert.equal(positionDistributions(db).get(aid), undefined, 'bank accounts are not positions');

    const perf = (asOf?: string) => {
      const p = positionPerformance(db, asOf);
      return { H: p.find((x) => x.accountId === S.aid)!, F: p.find((x) => x.accountId === G.aid)! };
    };
    // Known subtotal only; the GBP row is named, not counted as zero.
    // 704.545454545 + 50.25 + 640 + 40 + 20 = 1454.795454545
    const all = perf();
    assert.equal(all.H.income, v('1454.795454545'));
    assert.equal(all.H.paidOut, v('1384.545454545')); // 704.545454545 + 640 + 40
    assert.deepEqual(all.H.unconvertedIncome, ['GBP→CNY']);
    assert.equal(all.F.income, v('12.34'));
    assert.deepEqual(all.F.unconvertedIncome, []);
    // 704.545454545 + 50.25 = 754.795454545
    const early = perf('2026-05-19');
    assert.equal(early.H.income, v('754.795454545'));
    assert.deepEqual(early.H.unconvertedIncome, []);
    // + 640 = 1394.795454545; the GBP row (2026-06-01) is still in the future.
    assert.equal(perf('2026-05-20').H.income, v('1394.795454545'));
    assert.deepEqual(perf('2026-06-01').H.unconvertedIncome, ['GBP→CNY']);
    for (const p of [all.H, all.F, early.H]) assert.equal(p.realised + p.unrealised + p.income, p.totalGain);

    // The account page never shows a missing rate as 0. Three shapes:
    //   H  mixed: 2026 has five converted rows and the GBP one
    //   P  all missing, with performance flows (tile and table)
    //   Q  no flows at all, so no performance (table only)
    const P = security('Oracle Fund P', 'fund', 'TWD');
    const Q = security('Oracle Share Q', 'equity', 'TWD');
    add({ date: '2026-01-09', type: 'transfer', accountId: twd, amount: '100', toAccountId: P.aid, transferAmount: '100' });
    add({ date: '2026-01-10', type: 'expense', accountId: P.aid, amount: '100',
      trade: { tradeType: 'buy', securityId: P.sid, quantity: '10', price: '10' } });
    tagDividend(add({ date: '2026-08-01', type: 'income', accountId: gbp, amount: '3' }), P.sid);
    add({ date: '2026-01-10', type: 'expense', accountId: Q.aid, amount: '50',
      trade: { tradeType: 'buy', securityId: Q.sid, quantity: '5', price: '10' } });
    tagDividend(add({ date: '2026-09-01', type: 'income', accountId: twd, amount: '7' }), Q.sid);
    const listed = positionPerformance(db).map((x) => x.accountId);
    assert(listed.includes(P.aid), 'P has flows, so it has performance');
    assert(!listed.includes(Q.aid), 'Q has no flows, so positionPerformance leaves it out');

    const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const page = (locale: 'zh-TW' | 'en', aid: number) =>
      withLocale(locale, () => accountPage(db, new URLSearchParams({ id: String(aid) })));
    // Last cell of each row of the yearly table: [year, distributions].
    const yearly = (html: string, title: string) => {
      const at = html.indexOf(`<h2>${title}</h2>`);
      assert(at >= 0, `no ${title} card`);
      const body = html.slice(at, html.indexOf('</tbody>', at));
      return [...body.matchAll(/<tr>(.*?)<\/tr>/g)].slice(1).map((m) => {
        const cells = [...m[1]!.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((c) => text(c[1]!));
        return [cells[0]!, cells[cells.length - 1]!];
      });
    };
    const tile = (html: string, label: string) => {
      const m = html.match(new RegExp(`<div class="tile-label">${label}</div>([\\s\\S]*?)</div></div>`));
      return m ? text(m[1]! + '</div>') : null;
    };
    const L = {
      'zh-TW': { card: '每年配息', tile: '配息', total: '合計', partial: '1,455 已知小計，1 筆缺匯率', none: '— 1 筆缺匯率', incomplete: '不完整' },
      en: { card: 'Distributions by year', tile: 'Distributions', total: 'Total', partial: '1,455 known subtotal, 1 without an FX rate', none: '— 1 without an FX rate', incomplete: 'Incomplete' },
    } as const;
    for (const locale of ['zh-TW', 'en'] as const) {
      const l = L[locale];
      // 1454.795454545 rounds to 1,455; the GBP row is named, not added as 0.
      const h = page(locale, S.aid);
      assert.deepEqual(yearly(h, l.card), [['2026', l.partial], [l.total, l.partial]], `${locale}: H yearly`);
      assert.equal(tile(h, l.tile), `1,455 ${l.incomplete}`, `${locale}: H tile`);
      const pp = page(locale, P.aid);
      assert.deepEqual(yearly(pp, l.card), [['2026', l.none], [l.total, l.none]], `${locale}: P yearly`);
      assert.equal(tile(pp, l.tile), `— ${l.incomplete}`, `${locale}: P tile`);
      // Converted amounts are still shown as numbers, and a complete holding is not flagged.
      const q = page(locale, Q.aid);
      assert.deepEqual(yearly(q, l.card), [['2026', '7'], [l.total, '7']], `${locale}: Q yearly without performance`);
      assert.equal(tile(q, l.tile), null, `${locale}: Q has no performance tiles`);
      const f = page(locale, G.aid);
      assert.equal(tile(f, l.tile), '12', `${locale}: F tile, complete`);
    }
    console.log('  ✓ holding and bank-paid rows, FX on two dates, no-rate row named, asOf boundary, sale/salary/賣/template excluded, full precision');
    console.log('  ✓ account page: missing rates shown as — or a known subtotal, never 0 (zh-TW, en), table without performance');
  } finally {
    db.close();
  }
}
