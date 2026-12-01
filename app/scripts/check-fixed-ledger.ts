/**
 * Independent accounting oracle: 16 posted entries plus one unposted template.
 *
 * Expected balances below are hand-computed literals, never derived by the engine,
 * a fresh cutBaseline(), or a second implementation of the balance algorithm.
 * See docs/fixed-ledger-fixture.md for the arithmetic and scope.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { open, setMeta } from '../src/db.js';
import { initDatabase } from '../src/init.js';
import { saveAccount } from '../src/accounts.js';
import { addEntry, type EntryInput } from '../src/entry.js';
import { saveBill } from '../src/recurring.js';
import { cashBalances, netWorthFrom } from '../src/networth.js';
import { netWorthCurve } from '../src/curve.js';
import { balanceOn, saveAssertion, checkAssertions } from '../src/assertions.js';
import { checkBaseline } from '../src/baseline.js';
import * as D from '../src/decimal.js';

type Account = 'bank' | 'wallet' | 'card' | 'usd';
const ACCOUNTS: Array<[Account, string, string, string]> = [
  ['bank', 'TWD', 'cash', '1000.25'],
  ['wallet', 'TWD', 'cash', '50.00'],
  ['card', 'TWD', 'credit', '-200.00'],
  ['usd', 'USD', 'cash', '10.01'],
];

// date, bank TWD, wallet TWD, card TWD, USD account, total net worth TWD.
const EXPECTED = [
  ['2025-12-31', '1000.25', '50.00', '-200.00', '10.01', '1150.55'],
  ['2026-01-01', '1375.15', '150.00', '-230.55', '10.01', '1594.90'],
  ['2026-01-02', '965.15', '150.00', '-130.55', '16.69', '1501.99'],
  ['2026-01-30', '965.15', '150.00', '-130.55', '16.69', '1501.99'],
  ['2026-01-31', '966.16', '100.00', '-130.54', '16.68', '1469.38'],
  ['2026-02-01', '1040.16', '90.00', '-130.56', '14.68', '1484.04'],
  ['2026-02-28', '1040.16', '90.00', '-130.56', '14.68', '1484.04'],
  ['2026-03-01', '2039.16', '90.00', '-130.56', '14.68', '2497.72'],
] as const;

export function checkFixedLedger(home: string): void {
  console.log('\n▸ hand-computed fixed ledger');
  const db = open(join(home, 'fixed-ledger.sqlite'));
  try {
    initDatabase(db, { base: 'TWD' });
    const ids = {} as Record<Account, number>;
    for (const [name, currency, assetClass, initialBalance] of ACCOUNTS) {
      const r = saveAccount(db, { name, currency, assetClass, initialBalance });
      assert(r.ok && r.id, r.error);
      ids[name] = r.id;
    }
    const fx = db.prepare("INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, 'USD', 'TWD', ?, 'synthetic:fixed-oracle')");
    for (const [date, rate] of [
      ['2025-12-31', '30'], ['2026-01-02', '31'], ['2026-01-31', '32'],
      ['2026-02-01', '33'], ['2026-03-01', '34'],
    ]) fx.run(date, rate);

    const entries: Array<[string, EntryInput['type'], Account, string, Account?, string?]> = [
      ['2026-01-01', 'income', 'bank', '500'],
      ['2026-01-01', 'expense', 'bank', '25.10'],
      ['2026-01-01', 'transfer', 'bank', '100', 'wallet', '100'],
      ['2026-01-01', 'expense', 'card', '30.55'],
      ['2026-01-02', 'income', 'usd', '0.01'],
      ['2026-01-02', 'transfer', 'bank', '310', 'usd', '10'],
      ['2026-01-02', 'expense', 'usd', '3.33'],
      ['2026-01-02', 'transfer', 'bank', '100', 'card', '100'],
      ['2026-01-31', 'expense', 'wallet', '49.995'],
      ['2026-01-31', 'income', 'card', '0.005'],
      ['2026-01-31', 'income', 'bank', '1.005'],
      ['2026-01-31', 'expense', 'usd', '0.005'],
      ['2026-02-01', 'transfer', 'usd', '2', 'bank', '64'],
      ['2026-02-01', 'transfer', 'wallet', '10', 'bank', '10'],
      ['2026-02-01', 'expense', 'card', '0.015'],
      ['2026-03-01', 'income', 'bank', '999'],
    ];
    const transactionIds: number[] = [];
    for (const [date, type, account, amount, destination, transferAmount] of entries) {
      const r = addEntry(db, { date, type, accountId: ids[account], amount,
        toAccountId: destination ? ids[destination] : undefined, transferAmount });
      assert(r.ok && r.id, r.error);
      transactionIds.push(r.id);
    }
    const template = saveBill(db, { type: 'expense', accountId: ids.bank, amount: '777',
      nextDate: '2026-01-01', frequency: 'monthly' });
    assert(template.ok, template.error);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n, 17);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE bill_id IS NOT NULL').get() as { n: number }).n, 1);

    // Check persisted signed cents directly, independently of formatting and balance sums.
    const stored = db.prepare('SELECT amount, transfer_amount FROM transactions WHERE id = ?');
    assert.deepEqual(transactionIds.map(id => stored.get(id)), [
      { amount: 50000, transfer_amount: null }, { amount: -2510, transfer_amount: null },
      { amount: 10000, transfer_amount: 10000 }, { amount: -3055, transfer_amount: null },
      { amount: 1, transfer_amount: null }, { amount: 31000, transfer_amount: 1000 },
      { amount: -333, transfer_amount: null }, { amount: 10000, transfer_amount: 10000 },
      { amount: -5000, transfer_amount: null }, { amount: 1, transfer_amount: null },
      { amount: 101, transfer_amount: null }, { amount: -1, transfer_amount: null },
      { amount: 200, transfer_amount: 6400 }, { amount: 1000, transfer_amount: 1000 },
      { amount: -2, transfer_amount: null }, { amount: 99900, transfer_amount: null },
    ]);
    for (const [raw, cents] of [['0.004', 0n], ['0.005', 1n], ['0.006', 1n], ['-0.004', 0n], ['-0.005', -1n], ['-0.006', -1n]] as const)
      assert.equal(D.toMinor(D.parse(raw)), cents, `rounding ${raw}`);

    for (const [date, bank, wallet, card, usd, total] of EXPECTED) {
      const expected = { bank, wallet, card, usd };
      const balances = cashBalances(db, date);
      for (const [account] of ACCOUNTS) {
        assert.equal(D.toString(balances.get(ids[account])!, 2), expected[account], `${date} cashBalances ${account}`);
        assert.equal(D.toString(balanceOn(db, ids[account], date), 2), expected[account], `${date} assertion balance ${account}`);
        const assertion = saveAssertion(db, { accountId: ids[account], date, balance: expected[account], source: 'Hand-computed synthetic oracle' });
        assert(assertion.ok && assertion.check?.ok, `${date} saveAssertion ${account}`);
      }
      const nw = netWorthFrom(db, date);
      assert.equal(nw.total, D.parse(total), `${date} full-precision net worth`);
      assert.equal(D.toString(nw.total, 2), total, `${date} net worth`);
      assert.equal(D.toString(nw.liabilities, 2), card, `${date} credit liability`);
      assert.equal(nw.unconverted.length, 0);
    }
    assert.deepEqual(netWorthCurve(db, { to: '2026-03-01' }).map(p => [p.date, D.toString(p.total, 2)]), [
      ['2026-01-31', '1469.38'], ['2026-02-28', '1484.04'], ['2026-03-01', '2497.72'],
    ]);

    // Seed the frozen oracle directly: never use cutBaseline to generate these expectations.
    for (const [account, minor] of [['bank', 96616], ['wallet', 10000], ['card', -13054], ['usd', 1668]] as const)
      db.prepare('INSERT INTO balance_baseline (account, minor) VALUES (?, ?)').run(account, minor);
    setMeta(db, 'baseline_as_of', '2026-01-31');
    setMeta(db, 'baseline_cut_at', '2026-02-01T00:00:00.000Z');
    assert.equal(checkBaseline(db)?.checked, 4);
    assert.deepEqual(checkBaseline(db)?.mismatched, []);
    assert.deepEqual(checkBaseline(db)?.added, []);
    assert.deepEqual(checkBaseline(db)?.missing, []);
    assert.equal(checkAssertions(db).failing.length, 0);

    // A one-cent error must fail the frozen oracle, even though a freshly cut baseline would pass.
    db.transaction(() => {
      db.prepare('UPDATE transactions SET amount = amount + 1 WHERE id = ?').run(transactionIds[0]);
      assert.equal(checkBaseline(db)?.mismatched.length, 1);
      assert.equal(checkBaseline(db)?.mismatched[0]?.account, 'bank');
      assert.equal(D.toString(checkBaseline(db)!.mismatched[0]!.delta, 2), '0.01');
      assert.equal(checkAssertions(db).failing.length, 7);
      db.prepare('UPDATE transactions SET amount = amount - 1 WHERE id = ?').run(transactionIds[0]);
    })();
    assert.equal(checkBaseline(db)?.mismatched.length, 0);
    assert.equal(checkAssertions(db).failing.length, 0);
    console.log('  ✓ 17 rows, eight dates, signed cents, FX history, card debt, template exclusion, rounding, fixed baseline and one-cent fault detection');
  } finally { db.close(); }
}
