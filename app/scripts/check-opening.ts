/** Opening balances: independent examples and protection of loan pass-through accounts. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { open } from '../src/db.js';
import { initDatabase } from '../src/init.js';
import { saveAccount, deleteAccount } from '../src/accounts.js';
import { addEntry, deleteEntry } from '../src/entry.js';
import { saveLoan, seedLoans } from '../src/loans.js';
import { saveBill, postBill } from '../src/recurring.js';
import { ledgerHealth } from '../src/health.js';
import { loanAccountBalances, openingImportWarning, hasPastEntries, ledgerToday } from '../src/opening.js';
import { cashBalances } from '../src/networth.js';
import { netWorthCurve } from '../src/curve.js';
import { accountEditPage } from '../src/web/pages3.js';
import { healthPage } from '../src/web/health-page.js';
import { readBook } from '../src/book-file.js';
import { planBook, defaultMapping, commitBook, undoBookBatch } from '../src/book-import.js';
import * as D from '../src/decimal.js';

export async function checkOpening(home: string, base: string): Promise<void> {
  const db = open(join(home, 'opening-check.sqlite'));
  const today = '2026-11-13';
  const rowCount = () => (db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n;
  try {
    initDatabase(db);
    assert(!accountEditPage(db, new URLSearchParams()).includes('data-opening-warning'));
    const bankInput = { name: 'Opening bank', currency: 'TWD', assetClass: 'cash', initialBalance: '1000.25' };
    const bank = saveAccount(db, bankInput); assert(bank.ok && bank.id);
    assert(!saveAccount(db, bankInput).ok, 'repeat create must not duplicate');
    assert.equal(rowCount(), 0);
    assert(openingImportWarning(db, [bank.id]));
    assert.equal(D.toString(cashBalances(db, today).get(bank.id)!, 2), '1000.25');
    assert.equal(netWorthCurve(db, { to: today }).length, 1, 'no invented earlier months');
    for (const value of ['1.001', '-900719925474099.99', 'NaN', ''])
      assert(!saveAccount(db, { ...bankInput, name: 'Invalid opening value', initialBalance: value }).ok);
    assert(!deleteAccount(db, bank.id).ok);
    assert(!saveAccount(db, { ...bankInput, id: bank.id, initialBalance: '2000' }).ok);
    const edit = { ...bankInput, id: bank.id, initialBalance: '2000', originalInitialBalance: '1000.25', confirmOpeningChange: true };
    assert(saveAccount(db, edit).ok); assert(saveAccount(db, edit).ok);
    assert(!saveAccount(db, { ...edit, initialBalance: '3000' }).ok, 'stale edit');
    assert(saveAccount(db, { id: bank.id, name: bankInput.name, currency: 'TWD', assetClass: 'cash' }).ok);
    assert.equal(D.toString(cashBalances(db).get(bank.id)!, 2), '2000.00');
    db.prepare("UPDATE accounts SET origin = 'acemoney' WHERE id = ?").run(bank.id);
    assert(!saveAccount(db, { ...edit, originalInitialBalance: '2000', initialBalance: '0' }).ok);
    assert(accountEditPage(db, new URLSearchParams({ id: String(bank.id) })).includes(' readonly'));
    db.prepare("UPDATE accounts SET origin = 'app' WHERE id = ?").run(bank.id);

    const loanAccount = saveAccount(db, { name: 'Loan clearing', currency: 'TWD', assetClass: 'loan' });
    assert(loanAccount.ok && loanAccount.id);
    const loanInput = { name: 'Synthetic mortgage', currency: 'TWD', principal: '12000', termMonths: '12', annualRate: '12', drawnDate: '2026-01-01', firstPaymentDate: '2026-02-01', accountId: loanAccount.id };
    assert(saveLoan(db, loanInput).ok);
    assert(!saveAccount(db, { id: loanAccount.id, name: 'Loan clearing', currency: 'TWD', assetClass: 'loan', initialBalance: '-12000', confirmOpeningChange: true }).ok);
    const nonzero = saveAccount(db, { name: 'Nonzero loan', currency: 'TWD', assetClass: 'loan', initialBalance: '-100' });
    assert(nonzero.ok && nonzero.id);
    assert(!saveLoan(db, { ...loanInput, name: 'Refused mortgage', accountId: nonzero.id }).ok);
    const wrongClass = saveLoan(db, { ...loanInput, name: 'Wrong class', accountId: bank.id });
    assert(!wrongClass.ok); assert.match(wrongClass.error, /不是貸款/);
    const wrongCurrency = saveLoan(db, { ...loanInput, name: 'Wrong currency', currency: 'USD', accountId: nonzero.id });
    assert(!wrongCurrency.ok); assert.match(wrongCurrency.error, /貸款是 USD/);
    const seedHome = mkdtempSync(join(home, 'loan-seed-'));
    const previousHome = process.env.LEDGER_HOME;
    const warn = console.warn;
    const warnings: string[] = [];
    try {
      process.env.LEDGER_HOME = seedHome;
      mkdirSync(join(seedHome, 'seed'));
      writeFileSync(join(seedHome, 'seed/loans.json'), JSON.stringify([{
        name: 'Seed mortgage', lender: null, currency: 'TWD', principal: 10000,
        term_months: 12, annual_rate: '0.12', drawn_date: '2026-01-01',
        first_payment_date: '2026-02-01', monthly_payment: 900,
        stated_outstanding: null, stated_asof: null, legacy_account: 'Nonzero loan', note: null,
      }]));
      console.warn = (...args) => warnings.push(args.join(' '));
      seedLoans(db);
      const seededLink = () => (db.prepare('SELECT account_id FROM loans WHERE id = 1').get() as { account_id: number | null }).account_id;
      assert.equal(seededLink(), null);
      assert(warnings[0]?.includes('Nonzero loan'));
      db.prepare('UPDATE accounts SET initial_balance = 0 WHERE id = ?').run(nonzero.id);
      seedLoans(db); assert.equal(seededLink(), nonzero.id);
      db.prepare("UPDATE accounts SET name = 'Renamed seed loan', initial_balance = -100 WHERE id = ?").run(nonzero.id);
      seedLoans(db); assert.equal(seededLink(), null, 'renamed fallback also checks opening');
      assert.equal(warnings.length, 2);
    } finally {
      console.warn = warn;
      if (previousHome === undefined) delete process.env.LEDGER_HOME; else process.env.LEDGER_HOME = previousHome;
      rmSync(seedHome, { recursive: true, force: true });
    }
    assert.equal(ledgerToday(new Date('2026-11-14T00:30:00+08:00')), '2026-11-13');
    assert.equal(hasPastEntries(db, today), false);

    const loanWarnings = (date = today) => ledgerHealth(db, { today: date }).items.filter(i => i.key.startsWith('loan_balance:'));
    assert.equal(loanWarnings().length, 0);
    assert.equal(openingImportWarning(db, [loanAccount.id]), null);
    const single = addEntry(db, { type: 'transfer', date: '2026-02-01', accountId: bank.id, toAccountId: loanAccount.id, amount: '1100', transferAmount: '1100' });
    assert(single.ok && single.id);
    const warning = loanWarnings()[0]; assert(warning && warning.status === 'warn');
    assert(warning.href.includes('/transactions?account=Loan%20clearing'));
    assert(warning.summary.includes('1100.00') && warning.editHref?.includes('opening'));
    assert(healthPage(db, new URLSearchParams()).includes(warning.editHref!));
    assert.equal(loanWarnings('2026-01-31').length, 0, 'future transfer excluded');
    assert(deleteEntry(db, single.id).ok);
    const bill = saveBill(db, { type: 'transfer', accountId: bank.id, toAccountId: loanAccount.id, amount: '1100', transferAmount: '1100', nextDate: '2026-02-01', frequency: 'monthly' });
    assert(bill.ok && bill.id);
    assert.equal(loanWarnings().length, 0, 'template excluded');
    const count = rowCount();
    const posted = postBill(db, bill.id); assert(posted.ok, posted.error);
    assert.equal(rowCount() - count, 3, 'actual repayment posts three legs');
    assert.equal(loanAccountBalances(db, today).find(a => a.id === loanAccount.id)?.minor, 0);
    assert.equal(loanWarnings().length, 0, 'complete repayment balances');
    db.prepare('UPDATE accounts SET initial_balance = -100 WHERE id = ?').run(loanAccount.id);
    assert.equal(loanWarnings().length, 1, 'legacy opening conflict warns');
    assert(saveAccount(db, { id: loanAccount.id, name: 'Loan clearing', currency: 'TWD', assetClass: 'loan', initialBalance: '0', originalInitialBalance: '-1', confirmOpeningChange: true }).ok);
    const html = accountEditPage(db, new URLSearchParams({ id: String(bank.id) }));
    assert(html.includes('data-opening-warning>') && html.includes('/new?type=transfer'));

    const book = readBook(Buffer.from("!Type:Bank\nD1/1'26\nT100\nPOpening Balance\nL[Imported opening]\n^\nD1/2'26\nT-10\nPShop\n^\n"), { accountName: 'Imported opening' });
    const plan = planBook(db, book, defaultMapping(db, book));
    assert.equal(plan.errors.length, 0);
    const committed = commitBook(db, plan); assert(committed.ok && committed.batchId, committed.error);
    assert(planBook(db, book, defaultMapping(db, book)).entries.every(e => e.status === 'duplicate'));
    const incrementalText = "!Type:Bank\nD1/1'26\nT100\nPOpening Balance\nL[Imported opening]\n^\nD1/2'26\nT-10\nPShop\n^\nD1/3'26\nT-5\nPNew Shop\n^\n";
    const incremental = readBook(Buffer.from(incrementalText), { accountName: 'Imported opening' });
    const incrementalPlan = planBook(db, incremental, defaultMapping(db, incremental));
    assert.deepEqual(incrementalPlan.errors, []);
    assert.equal(incrementalPlan.counts.write, 1);
    const added = commitBook(db, incrementalPlan); assert(added.ok && added.batchId, added.error);
    assert(undoBookBatch(db, added.batchId).ok);
    const deltaOnly = readBook(Buffer.from("!Type:Bank\nD1/4'26\nT-6\nPDelta\n^\n"), { accountName: 'Imported opening' });
    assert.deepEqual(planBook(db, deltaOnly, defaultMapping(db, deltaOnly)).errors, [], 'known opening also permits exports without its opening row');
    const counterparty = readBook(Buffer.from("!Type:Bank\nD1/5'26\nT-7\nL[Opening bank]\n^\nD1/6'26\nT8\nL[Opening bank]\n^\n"), { accountName: 'Transfer source' });
    assert.deepEqual(planBook(db, counterparty, defaultMapping(db, counterparty)).errors, [], 'incoming and outgoing counterparts must not trigger opening conflicts');
    const unknown = readBook(Buffer.from("!Type:Bank\nD1/5'26\nT-7\nPUnknown\n^\nD1/6'26\nT-8\nPUnknown\n^\n"), { accountName: 'Opening bank' });
    assert.equal(planBook(db, unknown, defaultMapping(db, unknown)).errors.length, 1, 'one error per conflicting account');

    assert(!commitBook(db, plan).ok, 'stale plan must revalidate');
    const imported = db.prepare("SELECT id FROM accounts WHERE name = 'Imported opening'").get() as { id: number };
    db.prepare('UPDATE accounts SET initial_balance = 20000 WHERE id = ?').run(imported.id);
    const beforeUndo = rowCount(); assert(!undoBookBatch(db, committed.batchId).ok); assert.equal(rowCount(), beforeUndo);
    db.prepare('UPDATE accounts SET initial_balance = 10000 WHERE id = ?').run(imported.id);
    const conflictBook = readBook(Buffer.from("!Type:Bank\nD1/1'25\nT50\nPOpening Balance\nL[Imported opening]\n^\n"), { accountName: 'Imported opening' });
    assert(planBook(db, conflictBook, defaultMapping(db, conflictBook)).errors.length);
    assert(undoBookBatch(db, committed.batchId).ok);
    // Late openings cannot fall back to ordinary income, including on a fresh target.
    const lateBook = readBook(Buffer.from("!Type:Bank\nD1/1'26\nT-10\nPShop\n^\nD1/2'26\nT100\nPOpening Balance\nL[Late opening]\n^\n"), { accountName: 'Late opening' });
    const latePlan = planBook(db, lateBook, defaultMapping(db, lateBook));
    assert(latePlan.errors.some(e => e.includes('Late opening'))); assert(!commitBook(db, latePlan).ok);
    const legacyPlan = planBook(db, book, defaultMapping(db, book));
    const legacy = commitBook(db, legacyPlan); assert(legacy.ok && legacy.batchId);
    const legacyRow = db.prepare('SELECT mapping FROM import_batches WHERE id = ?').get(legacy.batchId) as { mapping: string };
    const journal = JSON.parse(legacyRow.mapping); delete journal.openingBalances;
    db.prepare('UPDATE import_batches SET mapping = ? WHERE id = ?').run(JSON.stringify(journal), legacy.batchId);
    const oldUndo = undoBookBatch(db, legacy.batchId);
    assert(oldUndo.ok && oldUndo.removed === 1 && oldUndo.kept?.some(k => k.includes('期初')));
    assert.equal((db.prepare("SELECT initial_balance FROM accounts WHERE name = 'Imported opening'").get() as { initial_balance: number }).initial_balance, 10000);
    // A preview made against a zero opening must not bypass a subsequent change.
    const historyBook = readBook(Buffer.from("!Type:Bank\nD1/1'25\nT1\nPShop\n^\n"), { accountName: 'Loan clearing' });
    const zeroPlan = planBook(db, historyBook, defaultMapping(db, historyBook));
    assert.equal(zeroPlan.errors.length, 0);
    db.prepare('UPDATE accounts SET initial_balance = 100 WHERE id = ?').run(loanAccount.id);
    const beforeRefusal = rowCount();
    assert(!commitBook(db, zeroPlan).ok); assert.equal(rowCount(), beforeRefusal);

  } finally { db.close(); }

  // HTTP validation must retain the rejected input and not write an account.
  const form = new URLSearchParams({ name: 'Rejected opening HTTP', currency: 'USD', assetClass: 'cash', initialBalance: '1.001', comment: 'Retain this value', deposit: '1' });
  const r = await fetch(`${base}/account/save`, { method: 'POST', body: form, redirect: 'manual' });
  assert.equal(r.status, 422);
  const html = await r.text();
  assert(html.includes('value="USD" selected') && /name="deposit" value="1" checked/.test(html));
  assert(html.includes('value="1.001"') && html.includes('Retain this value') && html.includes('Rejected opening HTTP'));
  console.log('  ✓ opening balances: guards, history, loan single/three-leg health, import conflicts and undo, HTTP input retention');
}
