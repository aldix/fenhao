/**
 * Correcting recorded entries (src/edit-policy.ts), through the entry form and
 * through the agent tools.
 *
 * A synthetic household with every kind of entry the app writes or imports:
 * plain ones, splits, trades with and without a cash leg, dividends, coupons,
 * recurring postings of one, two and three rows, and groups that are damaged.
 * For each: a memo saved on any row changes that memo and nothing else; what the
 * rule locks is refused, also when it is sent anyway; what it allows changes the
 * columns listed here and no others. "Nothing else" is every column of every
 * table (ledger-diff.ts), so a lost link, tag or cleared state needs no check of
 * its own.
 *
 * The form is used the way a browser uses it (form-page.ts): its page, its script
 * with a remembered bank, and its submission to a running server. All of it runs
 * in both UI languages.
 *
 *   npx tsx scripts/check-edits.ts     alone, in a temporary home
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEGACY_DB, open, type DB } from '../src/db.js';
import { initDatabase } from '../src/init.js';
import { ledgerToday } from '../src/today.js';
import { saveAccount } from '../src/accounts.js';
import { saveSecurity } from '../src/securities.js';
import { addEntry, createCategory, resolveCategory } from '../src/entry.js';
import { saveBondTerms } from '../src/bonds.js';
import { postCoupon } from '../src/coupons.js';
import { postDividend } from '../src/dividends.js';
import { saveLoan } from '../src/loans.js';
import { companionLegs, deleteBill, listBills, postBill, saveBill, skipBill } from '../src/recurring.js';
import { assignRole, postingCategory, type Role } from '../src/roles.js';
import { cashBalances } from '../src/networth.js';
import { cutBaseline } from '../src/baseline.js';
import { commitBook, defaultMapping, planBook, undoBookBatch } from '../src/book-import.js';
import { readBook } from '../src/book-file.js';
import { DEFAULT_MAPPING, commitImport, planImport, undoBatch } from '../src/csv-import.js';
import { confirmDraft, storeDraft, undoAgentBatch } from '../src/mcp/drafts.js';
import { proposeDelete, proposeEdit, type EditProposal } from '../src/mcp/changes.js';
import type { Principal } from '../src/mcp/tokens.js';
import * as D from '../src/decimal.js';
import { withLocale, type Locale } from '../src/i18n/index.js';
import { gnucashXml, qifFixture } from './book-fixtures.js';
import { FormPage } from './form-page.js';
import { changes, look, type Look } from './ledger-diff.js';
import { changeFile, importChanges, legacyBook, legacyFile } from './legacy-fixture.js';
import { drop, must, onlyChanges, serve, unrecord } from './posting-ledger.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every field of the entry form, in the order it has them. */
const FIELDS = [
  'type', 'date', 'amount', 'accountId', 'toAccountId', 'transferAmount', 'categoryName', 'payeeId', 'comment',
  'tradeType', 'securityId', 'quantity', 'price', 'commission', 'fundingAccountId',
];
const TRADE_FIELDS = new Set(['tradeType', 'securityId', 'quantity', 'price', 'commission', 'fundingAccountId']);
const ID_FIELDS = new Set(['accountId', 'toAccountId', 'payeeId', 'securityId', 'fundingAccountId']);
const SCRIPT: Array<[string, string]> = [['/* ==== 記一筆', '/* ==== 週期收支 edit form']];
const CJK = /[\u3400-\u9fff\uff00-\uffef]/;
/** The words by which a mortgage leg's memo says that its amount is an estimate. */
const ESTIMATE = /本金\/利息為推算，.*?；非銀行帳單|Principal\/interest derived, .*?; not a bank statement/;

interface Row {
  id: number; date: string; type: string; amount: number; transfer_amount: number | null; comment: string | null;
  account_id: number; to_account_id: number | null; payee_id: number | null; origin: string; pair_id: number | null; from_bill: number | null;
}

/** Entries of one kind. */
interface Kind {
  what: string;
  ids: number[];
  /** The fields the form offers on its rows, besides payee and memo. */
  open: string;
  /** Words of the page's reason for the rest, in Chinese and in English. */
  why?: [string, string];
}

function household(db: DB) {
  const account = (name: string, currency = 'TWD', assetClass = 'cash') => must(saveAccount(db, { name, currency, assetClass, initialBalance: assetClass === 'cash' ? '500000' : '0' })).id!;
  const acc = { bank: account('Example Bank'), second: account('Second Bank'), dollars: account('Dollar Bank', 'USD'), old: account('Old Bank'), loan: account('Home loan', 'TWD', 'loan'), loan2: account('Second home loan', 'TWD', 'loan') };
  const security = (name: string, assetClass: string, currency = 'TWD') => {
    const r = must(saveSecurity(db, { name, assetClass, currency, quoteSource: 'manual', createAccount: true, accountName: `${name} account` }));
    return { id: r.id!, acc: r.accountId! };
  };
  const share = security('Example Share', 'equity'), other = security('Other Share', 'equity'), fund = security('Example Fund', 'fund'), bond = security('Example Bond', 'bond', 'USD');
  // Categories that say nothing about what the money is, and those that do.
  const [food, fun, travel] = db
    .prepare('SELECT id, full_name AS name FROM categories WHERE parent_id IS NOT NULL AND id NOT IN (SELECT category_id FROM category_role_members) ORDER BY id LIMIT 3')
    .all() as [{ id: number; name: string }, { id: number; name: string }, { id: number; name: string }];
  const role = (r: Role) => postingCategory(db, r)!;
  const payee = (id: number, name: string) => db.prepare('INSERT INTO payees (id, uid, name) VALUES (?, NULL, ?)').run(id, name) && id;
  const shop = payee(1, 'Corner Grocer'), cafe = payee(2, 'Example Cafe');
  db.prepare("INSERT INTO tags (id, uid, name, color) VALUES (1, NULL, 'trip', NULL), (2, NULL, 'shared', NULL)").run();
  const sql = (s: string, ...a: unknown[]) => db.prepare(s).run(...a);
  const add = (e: Partial<Parameters<typeof addEntry>[1]>) => must(addEntry(db, { type: 'expense', accountId: acc.bank, amount: '', ...e } as Parameters<typeof addEntry>[1])).id!;
  const pairOf = (id: number) => (db.prepare('SELECT id FROM transactions WHERE pair_id = ? AND id != ?').all(id, id) as Array<{ id: number }>).map((r) => r.id);
  const imported = (id: number, uid: string) => sql("UPDATE transactions SET origin = 'acemoney', uid = ? WHERE id = ?", uid, id);
  const kinds: Kind[] = [];
  const kind = (what: string, open: string, ids: number | number[], why?: [string, string]) => {
    const list = [ids].flat();
    kinds.push({ what, ids: list, open: `${open} payeeId comment`, why });
    return list[0]!;
  };
  const all = FIELDS.join(' ');

  // ---- one row
  const plain = kind('a plain expense', all, add({ date: '2026-02-03', amount: '1250', categoryId: food.id, payeeId: shop, comment: 'lunch' }));
  sql("UPDATE transaction_splits SET comment = 'half of it' WHERE transaction_id = ?", plain);
  // Imports hold refunds as positive expenses, and rows of nothing that are only a memo.
  const refund = kind('an imported refund', all, add({ date: '2026-02-04', amount: '500', categoryId: food.id }));
  sql('UPDATE transactions SET amount = 50000 WHERE id = ?', refund);
  sql('UPDATE transaction_splits SET amount = 50000 WHERE transaction_id = ?', refund);
  imported(refund, 'T-REFUND');
  const nothing = kind('an entry of 0', all, add({ date: '2026-02-05', amount: '1', comment: 'paid by someone else' }));
  sql('UPDATE transactions SET amount = 0 WHERE id = ?', nothing);
  const onClosed = kind('an entry on a closed account', all, add({ date: '2026-02-06', amount: '80', accountId: acc.old, categoryId: food.id }));
  sql('UPDATE accounts SET is_closed = 1 WHERE id = ?', acc.old);
  const moved = kind('a transfer', all, add({ date: '2026-02-07', type: 'transfer', amount: '5000', toAccountId: acc.second }));
  const cross = kind('a transfer between currencies', all, add({ date: '2026-02-08', type: 'transfer', amount: '3200', toAccountId: acc.dollars, transferAmount: '100' }));
  const oneSided = kind('a transfer imported with one amount', all, add({ date: '2026-02-09', type: 'transfer', amount: '2000', toAccountId: acc.second }));
  sql('UPDATE transactions SET transfer_amount = NULL WHERE id = ?', oneSided);
  const split = kind('an entry in two categories', 'date', add({ date: '2026-02-10', amount: '900', categoryId: food.id }), ['分在 2 個分類', 'split across 2 categories']);
  sql("UPDATE transaction_splits SET amount = -60000, comment = 'food' WHERE transaction_id = ?", split);
  sql("INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, -30000, 'tickets')", split, fun.id);
  const part = kind('an entry categorised in part', 'date', add({ date: '2026-02-11', amount: '700', categoryId: food.id }), ['分在 1 個分類', 'for a part of its amount']);
  sql('UPDATE transaction_splits SET amount = -40000 WHERE transaction_id = ?', part);

  // ---- trades
  const deal = (tradeType: string, quantity: string, price: string, commission: string, date: string, fundingAccountId: number | null = null, s = share) =>
    add({ date, type: ['buy', 'remove_shares'].includes(tradeType) ? 'expense' : 'income', accountId: s.acc, trade: { tradeType, securityId: s.id, quantity, price, commission, fundingAccountId } });
  // 100 x 12.345 + 20 = 1254.50; the broker charged a cent more.
  const cent = kind('an imported buy a cent off its figures', all, deal('buy', '100', '12.345', '20', '2026-02-20'));
  sql('UPDATE transactions SET amount = -125451 WHERE id = ?', cent);
  sql('INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, NULL, -125451, NULL)', cent);
  imported(cent, 'T-CENT');
  kind('shares moved in', all, deal('add_shares', '3', '', '', '2026-02-21'));
  const buy = deal('buy', '100', '50', '20', '2026-03-02', acc.bank);
  const buyCash = pairOf(buy)[0]!;
  const funded = 'date accountId categoryName securityId quantity price commission fundingAccountId';
  kind('a buy paid from the bank', funded, buy, [`和資金轉帳 #${buyCash} 是一起的`, `its funding transfer #${buyCash} go together`]);
  kind('the cash of a buy', 'date', buyCash, [`這是買賣 #${buy} 的資金轉帳`, `the funding transfer of trade #${buy}`]);
  const sell = deal('sell', '50', '20.1', '15', '2026-06-10', acc.bank);
  // 50 x 20.1 - 15 = 990.00; a cent more arrived, on both rows.
  sql('UPDATE transactions SET amount = 99001, transfer_amount = CASE WHEN transfer_amount IS NULL THEN NULL ELSE 99001 END WHERE pair_id = ?', sell);
  const proceeds = pairOf(sell)[0]!;
  const abroad = deal('buy', '10', '30', '0', '2026-03-04', acc.bank);
  sql('UPDATE transactions SET account_id = ?, amount = 1000 WHERE id = ?', acc.dollars, pairOf(abroad)[0]);
  kind('a buy paid in another currency', 'date categoryName securityId', abroad, ['兩邊金額不同', 'differ (two currencies']);
  kind('the cash of a buy in another currency', 'date', pairOf(abroad), [`這是買賣 #${abroad} 的資金轉帳`, `the funding transfer of trade #${abroad}`]);
  const atBank = kind('a dividend paid to the bank', 'date amount accountId categoryName', add({ date: '2026-03-06', type: 'income', amount: '990', categoryId: role('dividend').id }), ['記著一筆投資交易（Example Share）', 'carries an investment trade (Example Share)']);
  sql("INSERT INTO trades (transaction_id, security_id, type, quantity, price, commission, dividend) VALUES (?, ?, 'dividend', '0', '0', '0', '990.0000')", atBank, share.id);

  // ---- postings of several rows
  const dividend = must(postDividend(db, { securityId: share.id, exDate: '2026-04-01', date: '2026-04-20', gross: '1000', fee: '10', toAccountId: acc.bank, bonusShares: '5' })).ids!;
  assert.equal(dividend.length, 4);
  const posting = (n: number): [string, string] => [`配息或票息的入帳（共 ${n} 列`, `dividend or coupon posting (${n} rows`];
  kind('a dividend with a fee and bonus shares', '', dividend, posting(4));
  must(saveBondTerms(db, { accountId: bond.acc, issuer: 'Example Issuer', faceValue: '10000', couponRate: '4', couponFrequency: '2', maturityDate: '2031-03-15' }));
  add({ date: '2025-09-20', accountId: bond.acc, trade: { tradeType: 'buy', securityId: bond.id, quantity: '100', price: '100', commission: '0', fundingAccountId: acc.dollars } });
  const coupon = (couponDate: string, date: string) => must(postCoupon(db, { accountId: bond.acc, couponDate, date, gross: '200', fee: '20', toAccountId: acc.dollars })).ids!;
  const spring = coupon('2026-03-15', '2026-03-17');
  assert.equal(spring.length, 3);
  assert(db.prepare('SELECT 1 FROM coupon_postings WHERE transaction_id = ?').get(spring[0]), 'the coupon names its period');
  kind('a coupon', '', spring, posting(3));
  // Older ledgers hold postings named after their last row.
  const autumn = coupon('2026-09-15', '2026-09-16');
  sql('UPDATE transactions SET pair_id = ? WHERE pair_id = ?', autumn.at(-1), autumn[0]);
  kind('a coupon named after its last row', '', autumn, posting(3));
  const late = must(postDividend(db, { securityId: share.id, exDate: '2026-07-01', date: '2026-07-20', gross: '700', fee: '10', toAccountId: acc.bank, bonusShares: '' })).ids!;
  sql('UPDATE transactions SET pair_id = ? WHERE pair_id = ?', late.at(-1), late[0]);
  kind('a dividend named after its last row', '', late, posting(3));
  const orphan = deal('buy', '10', '40', '0', '2026-03-09', acc.bank);
  sql('DELETE FROM transactions WHERE id = ?', pairOf(orphan)[0]);
  kind('a buy whose cash row is gone', '', orphan, ['那個連結不在了', 'That link is gone']);

  // ---- recurring
  const bill = (b: Partial<Parameters<typeof saveBill>[1]>) => must(saveBill(db, { type: 'expense', accountId: acc.bank, amount: '', nextDate: '2026-03-08', frequency: 'monthly', ...b })).id!;
  const post = (id: number, o: Parameters<typeof postBill>[2] = {}) => {
    const first = must(postBill(db, id, o)).id!;
    return (db.prepare('SELECT id FROM transactions WHERE from_bill = ? AND id >= ? ORDER BY id').all(id, first) as Array<{ id: number }>).map((r) => r.id);
  };
  const oneRow = 'date amount accountId toAccountId transferAmount categoryName';
  const power = bill({ amount: '1399', categoryId: food.id, payeeId: shop, comment: 'power' });
  const ofBill: [string, string] = ['是週期收支過帳的', 'was posted from a recurring bill'];
  const march = kind('a recurring expense', oneRow, post(power), ofBill);
  const april = post(power)[0]!;
  const water = post(bill({ amount: '300', categoryId: food.id, nextDate: '2026-03-20', comment: 'water' }))[0]!;
  const saving = kind('a recurring transfer', oneRow, post(bill({ type: 'transfer', amount: '3000', toAccountId: acc.second, nextDate: '2026-03-10' })), ofBill);
  const payout = kind('a recurring payout', oneRow, post(bill({ type: 'income', amount: '456', categoryId: role('dividend').id, securityId: fund.id, nextDate: '2026-03-12' })), ofBill);
  add({ date: '2026-01-10', accountId: fund.acc, trade: { tradeType: 'buy', securityId: fund.id, quantity: '100', price: '30', fundingAccountId: acc.bank } });
  const monthly = bill({ type: 'transfer', amount: '3000', toAccountId: fund.acc, nextDate: '2026-03-25', comment: 'monthly fund' });
  const units = { quantity: '100', price: '29.9', commission: '10' };
  const purchase = post(monthly, units);
  assert.equal(purchase.length, 2);
  kind('the debit of a monthly fund purchase', '', purchase[0]!, [`買進是 #${purchase[1]}`, `its purchase is #${purchase[1]}`]);
  kind('a monthly fund purchase', 'quantity price commission', purchase[1]!, [`扣款是 #${purchase[0]}`, `its debit is #${purchase[0]}`]);
  kind('a monthly debit without a purchase', oneRow, post(monthly), ofBill);
  must(saveLoan(db, { name: 'Example mortgage', currency: 'TWD', principal: '2400000', termMonths: '240', annualRate: '2.4', firstPaymentDate: '2026-01-05', drawnDate: '2025-12-05', monthlyPayment: '15000', accountId: acc.loan }));
  const mortgage = bill({ type: 'transfer', amount: '15000', toAccountId: acc.loan, nextDate: '2026-01-05', comment: 'mortgage' });
  const january = post(mortgage);
  assert.equal(january.length, 3);
  const threeRows: [string, string] = ['房貸過帳的三列之一', 'one of the three rows of a mortgage payment'];
  kind('the transfer of a mortgage payment', 'amount transferAmount', january[0]!, threeRows);
  kind('the principal and interest of a mortgage payment', 'amount', january.slice(1), threeRows);
  // Before postings said which bill they came from, only the memo of a leg told that it was an estimate.
  const derived = (db.prepare('SELECT comment AS c FROM transactions WHERE id = ?').get(january[2]) as { c: string }).c;
  const early = ['2025-12-05', '2025-12-20'].map((date) => add({ date, accountId: acc.loan, amount: '4850', categoryId: role('mortgage_interest').id, comment: derived }));
  kind('an old mortgage interest without its bill', all, early);
  const february = post(mortgage);
  drop(db, february[2]!);
  kind('a mortgage payment with a row missing', '', february.slice(0, 2), ['找到 2 列', '2 rows found']);

  // ---- and those posted before the rows of a posting were listed with it, which are told by their bill and day
  const older = kind('an older recurring expense', oneRow, unrecord(db, post(bill({ amount: '250', categoryId: food.id, payeeId: shop, nextDate: '2026-03-21' }))), ofBill);
  const [debit, bought] = unrecord(db, post(bill({ type: 'transfer', amount: '3000', toAccountId: fund.acc, nextDate: '2026-02-24' }), units));
  kind('the debit of an older fund purchase', '', debit!, [`買進是 #${bought}`, `its purchase is #${bought}`]);
  kind('an older fund purchase', 'quantity price commission', bought!, [`扣款是 #${debit}`, `its debit is #${debit}`]);
  must(saveLoan(db, { name: 'Older mortgage', currency: 'TWD', principal: '1200000', termMonths: '240', annualRate: '2.4', firstPaymentDate: '2026-01-07', drawnDate: '2025-12-07', monthlyPayment: '7000', accountId: acc.loan2 }));
  const three = unrecord(db, post(bill({ type: 'transfer', amount: '7000', toAccountId: acc.loan2, nextDate: '2026-01-07' })));
  assert.equal(three.length, 3);
  kind('the transfer of an older mortgage payment', 'amount transferAmount', three[0]!, threeRows);
  kind('the principal and interest of an older mortgage payment', 'amount', three.slice(1), threeRows);

  // ---- what a book file brings: reinvested dividends, buys with a fee, splits with a transfer
  const book = readBook(Buffer.from(qifFixture()), {});
  must(commitBook(db, planBook(db, book, defaultMapping(db, book))));

  // Something to lose on every row.
  sql("UPDATE transactions SET state = 'reconciled', to_state = CASE WHEN to_account_id IS NULL THEN NULL ELSE 'cleared' END WHERE bill_id IS NULL");
  sql('INSERT INTO transaction_tags (transaction_id, tag_id) SELECT id, 1 FROM transactions WHERE bill_id IS NULL');
  return {
    acc, share, other, fund, bond, food, fun, travel, shop, cafe, kinds, role, post, deal,
    plain, refund, moved, cross, oneSided, split, cent, buy, buyCash, abroad, sell, proceeds, atBank, spring, orphan, onClosed,
    power, march, april, water, older, saving, payout, monthly, units, mortgage, january, february, early,
  };
}

/** Every problem goes to `fail`; the run goes on, so one mistake does not hide the next. */
export async function checkEdits(home: string, fail: (what: string) => void): Promise<void> {
  console.log('\n▸ correcting recorded entries (form and agent tools)');
  let problems = 0;
  const no = (what: string) => {
    problems++;
    fail(`edits: ${what}`);
  };
  const kinds = await Promise.all(
    (['zh-TW', 'en'] as const).map((l) =>
      withLocale(l, () => {
        const dir = join(home, `edits-${l}`);
        mkdirSync(dir, { recursive: true });
        return corrections(dir, l, (what) => no(`[${l}] ${what}`));
      }),
    ),
  );
  imports(home, no);
  if (problems) return;
  console.log(`  ✓ a memo saved on any entry (${kinds[0]} kinds, with and without the page script, a remembered bank) changes that memo and nothing else`);
  console.log('  ✓ what an entry locks is refused on the form, forged or not, and by the engine; what it allows changes exactly its own columns');
  console.log('  ✓ an estimated mortgage split stays an estimate until its amount is corrected; a received amount that is not on record stays so until it is given; no amount is carried into another currency');
  console.log('  ✓ a trade keeps a total stored a cent off until a figure changes, its cash row, settlement day and each day\'s balances');
  console.log('  ✓ a refusal keeps the entry and what was typed (422, not cached); a retry saves once, with a new category or without; an edit of nothing or of a changed entry writes nothing');
  console.log('  ✓ agent edits follow the same rule: dry run, stale groups, history guard, undo row for row and never onto another posting of the bill');
  console.log('  ✓ a second AceMoney import, a CSV undo and a book undo respect corrections and what was added with them');
  console.log('  ✓ that import leaves the schedules posted, edited, skipped or deleted here and the bond terms entered here; one that fails, or a seed file with a mistake in it, changes nothing');
}

async function corrections(home: string, l: Locale, fail: (what: string) => void): Promise<number> {
  const en = l === 'en';
  const db = open(join(home, 'ledger.sqlite'));
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    initDatabase(db, { base: 'TWD', locale: l });
    const h = household(db);
    const { acc } = h;
    server = await serve(home);
    const { base } = server;

    // ---- the tools of this check
    const step = async (what: string, fn: () => unknown): Promise<void> => {
      try {
        await fn();
      } catch (e) {
        fail(`${what}: ${(e instanceof Error ? e.message : String(e)).slice(0, 1500)}`);
      }
    };
    const row = (id: number) => db.prepare('SELECT * FROM transactions WHERE id = ?').get(id) as Row;
    const what = (id: number) => `#${id} (${h.kinds.find((k) => k.ids.includes(id))?.what ?? row(id)?.type ?? 'gone'})`;
    const splitId = (id: number) => (db.prepare('SELECT id FROM transaction_splits WHERE transaction_id = ?').get(id) as { id: number }).id;
    const count = () => (db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as { n: number }).n;
    const only = onlyChanges(db);
    const col = (id: number, c: string, was: unknown, now: unknown) => `transactions ${id} ${c}: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`;
    const splitCol = (id: number, c: string, was: unknown, now: unknown) => `transaction_splits ${splitId(id)} ${c}: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`;
    const adopts = (id: number) => (row(id).origin === 'app' ? [] : [col(id, 'origin', row(id).origin, 'app'), col(id, 'adopted', 0, 1)]);

    const speaks = (p: FormPage): FormPage => {
      if (en && CJK.test(p.text)) throw new Error(`Chinese on an English page: ${[...p.text.matchAll(/.{0,30}[\u3400-\u9fff]+.{0,30}/g)][0]?.[0]}`);
      return p;
    };
    /** Another bank than any entry here uses: whatever fills it in is seen. */
    const remembers = () => new Map([['lastAccount', String(acc.second)], ['lastFunding', String(acc.second)]]);
    const page = async (url: string, script = true, storage = remembers()): Promise<FormPage> => {
      const res = await fetch(base + url);
      const p = speaks(new FormPage(await res.text(), 'form#ef'));
      assert.equal(res.status, 200);
      return script && p.hasForm ? p.script(SCRIPT, storage) : p;
    };
    const send = async (form: URLSearchParams) => {
      const res = await fetch(`${base}/new`, { method: 'POST', redirect: 'manual', body: form });
      return { status: res.status, to: res.headers.get('location'), cache: res.headers.get('cache-control'), page: speaks(new FormPage(await res.text(), 'form#ef')) };
    };
    type Sent = Awaited<ReturnType<typeof send>>;
    /** Open the edit page, change these fields as a person would, save. `anyway` is sent beside what the form holds. */
    const edit = async (id: number, set: Record<string, string>, o: { script?: boolean; anyway?: Record<string, string> } = {}): Promise<Sent> => {
      const p = await page(`/new?edit=${id}`, o.script);
      for (const [k, v] of Object.entries(set)) p.set(k, v);
      const form = p.submit();
      for (const [k, v] of Object.entries(o.anyway ?? {})) form.set(k, v);
      return send(form);
    };
    const saved = (r: Sent, id: number, note = '') => {
      assert.equal(r.status, 303, `refused: ${r.page.text.slice(0, 400)}`);
      assert.equal(r.to, `/new?saved=${row(id).account_id}&entry=${id}${note}`);
    };
    /** Refused, on the form itself: nothing goes into a URL, nothing is cached. */
    const refused = (r: Sent, why?: RegExp) => {
      assert.equal(r.status, 422);
      assert.equal(r.to, null);
      assert.match(r.cache ?? '', /no-store/);
      if (why) assert.match(r.page.text, why);
      assert.doesNotMatch(r.page.text, /SQLITE|FOREIGN KEY|constraint|undefined|NaN/i);
    };
    /** A correction that saves, and changes exactly this. */
    const corrects = (id: number, set: Record<string, string>, want: () => string[], o?: Parameters<typeof edit>[2]) =>
      step(`${Object.entries(set).map(([k, v]) => `${k} = ${v}`).join(', ')} on ${what(id)}`, async () => {
        saved(await only(want(), () => edit(id, set, o)), id);
      });
    const at = (date: string, ...ids: number[]) => ids.map((a) => D.toString(cashBalances(db, date).get(a) ?? D.ZERO, 2));
    /** What a memo typed on this entry is stored as: the words that mark an estimate stay beside it. */
    const noted = (id: number, memo: string): string | null => [memo, ESTIMATE.exec(row(id).comment ?? '')?.[0]].filter(Boolean).join(' · ') || null;
    /** The principal and interest of the next mortgage payment, and what they are worked out from. */
    const next = () => {
      const b = listBills(db).find((x) => x.id === h.mortgage)!;
      return companionLegs(db, b, b.nextDate, b.amount)!.legs.map((x) => `${x.category} ${D.toString(x.amount, 2)} ${x.comment}`);
    };
    const mark = (id: number) => ESTIMATE.test(row(id).comment ?? '');
    /** The rows of a bill's next payment; ids of nothing when it cannot be posted. */
    const posts = async (...a: Parameters<typeof h.post>): Promise<[number, number, number]> => {
      let ids: number[] = [];
      await step('the next payment of a bill', () => void (ids = h.post(...a)));
      return [ids[0] ?? 0, ids[1] ?? 0, ids[2] ?? 0];
    };

    // ---------------------------------------------------------------- a memo is a memo
    //
    // On every row there is, twice: with the page's script and a remembered bank,
    // then without a script. An imported row is adopted the first time. On an
    // estimate the words that call it one stay, so next month's is worked out as before.
    for (const { id } of db.prepare('SELECT id FROM transactions WHERE bill_id IS NULL ORDER BY id').all() as Array<{ id: number }>)
      for (const script of [true, false])
        await step(`only the memo of ${what(id)}, ${script ? 'with' : 'without'} the page script`, async () => {
          const memo = `${script ? 'one' : 'two'} <b>"&' ${id}`, planned = next();
          const r = await only([col(id, 'comment', row(id).comment, noted(id, memo)), ...adopts(id)], () => edit(id, { comment: memo }, { script }));
          saved(r, id);
          assert.deepEqual(next(), planned, 'the next mortgage payment');
        });
    const estimated = [...h.january.slice(1), ...h.early, h.february[1]!];
    for (const id of estimated)
      await step(`an estimate stays one: ${what(id)}`, async () => {
        const words = ESTIMATE.exec(row(id).comment!)?.[0] ?? '(gone)', planned = next();
        const p = await page(`/new?edit=${id}`);
        assert(!p.value('comment')!.includes(words) && p.text.includes(words), 'the page shows the words apart from the memo field');
        // Cleared; put back with the whole old memo, as from a page opened before; another payee.
        saved(await only([col(id, 'comment', row(id).comment, words)], () => edit(id, { comment: '' })), id);
        must(await only([col(id, 'comment', words, `left 1,234,567 · ${words}`)], () => addEntry(db, { id, comment: `${words} left 1,234,567` } as never)));
        saved(await only([col(id, 'payee_id', null, h.cafe)], () => edit(id, { payeeId: String(h.cafe) })), id);
        assert.deepEqual(next(), planned);
        // A copy is typed by hand: it is no estimate.
        assert.equal((await page(`/new?from=${id}`)).value('comment'), 'left 1,234,567');
      });

    // ---------------------------------------------------------------- what each kind offers, and what is refused
    const another = (id: number): Record<string, string> => {
      const r = row(id);
      return {
        type: r.type === 'income' ? 'expense' : 'income', date: '2026-05-19', amount: '77.77', accountId: String(r.account_id === acc.second ? acc.bank : acc.second),
        toAccountId: String(r.to_account_id === acc.dollars ? acc.bank : acc.dollars), transferAmount: '55.55', categoryName: h.travel.name, tradeType: 'remove_shares', securityId: String(h.other.id),
        quantity: '999', price: '9.87', commission: '3.21', fundingAccountId: String(acc.second),
      };
    };
    for (const k of h.kinds)
      for (const id of k.ids) {
        const locked = FIELDS.filter((f) => !k.open.split(' ').includes(f));
        await step(`${k.what} (#${id}): what the form offers`, async () => {
          const p = await page(`/new?edit=${id}`);
          assert.deepEqual(FIELDS.filter((f) => p.locked(f)), locked);
          // Nothing that looks like a choice where there is none.
          assert.equal(p.byId('tradebox')!.hidden, p.value('tradeType') === '' && (locked.includes('tradeType') || row(id).account_id !== h.share.acc));
          assert.equal(p.form.querySelectorAll('.chip').length === 0, locked.includes('categoryName'));
          for (const f of locked) assert.equal(p.form.querySelector(`[name=${f}]`)!.placeholder.replace(/^.*(列在上面|listed above).*$/, ''), '', f);
          assert.equal(locked.length > 0, !!k.why);
          // The cursor would take a phone's screen past what is said above the form.
          const r = row(id), said = k.why || mark(id) || r.origin !== 'app' || (r.type === 'transfer' && r.transfer_amount === null);
          assert.equal(p.cursor, said ? undefined : p.value('tradeType') ? 'quantity' : 'amount');
          if (!k.why) return;
          // Why, and the other rows it goes with.
          assert(p.text.includes(k.why[en ? 1 : 0]), `the page does not say "${k.why[en ? 1 : 0]}"`);
          if (k.ids.length > 1) for (const other of k.ids) assert(p.text.includes(`#${other}`), `the page does not name #${other}`);
        });
        for (const f of locked)
          await step(`${k.what} (#${id}): ${f} sent anyway`, async () => {
            const v = ID_FIELDS.has(f) ? Number(another(id)[f]) : another(id)[f];
            const change = TRADE_FIELDS.has(f) ? { id, trade: { [f]: v } } : { id, [f]: v };
            const r = await only([], () => addEntry(db, change as never));
            assert(!r.ok && r.error, 'it was accepted');
            // The way a form says that there is no trade does not hide the rest of what it sends.
            if (TRADE_FIELDS.has(f) && f !== 'tradeType')
              refused(await only([], () => send(new URLSearchParams({ id: String(id), comment: 'not saved', tradeType: '', [f]: another(id)[f]! }))));
          });
        if (locked.length)
          await step(`${k.what} (#${id}): everything it locks, sent beside a memo`, async () => {
            const r = await only([], () => edit(id, { comment: 'kept & shown' }, { anyway: Object.fromEntries(locked.map((f) => [f, another(id)[f]!])) }));
            refused(r, en ? /cannot be changed here/ : /不能改/);
            assert.equal(r.page.value('comment'), 'kept & shown');
            assert.equal(r.page.value('id'), String(id));
          });
      }

    // ---------------------------------------------------------------- plain entries, splits, transfers
    await corrects(h.plain, { date: '2026-02-04', amount: '1,300.50', accountId: String(acc.second), categoryName: h.fun.name, payeeId: String(h.cafe) }, () => [
      col(h.plain, 'date', '2026-02-03', '2026-02-04'), col(h.plain, 'amount', -125000, -130050), col(h.plain, 'account_id', acc.bank, acc.second), col(h.plain, 'payee_id', h.shop, h.cafe),
      splitCol(h.plain, 'category_id', h.food.id, h.fun.id), splitCol(h.plain, 'amount', -125000, -130050),
    ]);
    await corrects(h.plain, { type: 'income' }, () => [col(h.plain, 'type', 'expense', 'income'), col(h.plain, 'amount', -130050, 130050), splitCol(h.plain, 'amount', -130050, 130050)]);
    await corrects(h.plain, { type: 'transfer', toAccountId: String(acc.bank) }, () => [
      col(h.plain, 'type', 'income', 'transfer'), col(h.plain, 'to_account_id', null, acc.bank), col(h.plain, 'transfer_amount', null, 130050), col(h.plain, 'to_state', null, 'uncleared'),
      `- transaction_splits ${splitId(h.plain)}`,
    ]);
    await corrects(h.plain, { type: 'expense' }, () => [
      col(h.plain, 'type', 'transfer', 'expense'), col(h.plain, 'amount', 130050, -130050), col(h.plain, 'to_account_id', acc.bank, null), col(h.plain, 'transfer_amount', 130050, null), col(h.plain, 'to_state', 'uncleared', null),
    ]);
    await corrects(h.refund, { amount: '600' }, () => [col(h.refund, 'amount', 50000, 60000), splitCol(h.refund, 'amount', 50000, 60000)]);
    await corrects(h.moved, { amount: '5100' }, () => [col(h.moved, 'amount', 500000, 510000), col(h.moved, 'transfer_amount', 500000, 510000)]);
    await step('a transfer with no received amount on record, as its page shows it', async () => {
      const p = await page(`/new?edit=${h.oneSided}`);
      assert.match(p.text, en ? /has no received amount on record, so the balance of “Second Bank” does not include it/ : /沒有記錄轉入金額，所以「Second Bank」的餘額沒有算進這筆錢/);
      assert.deepEqual([p.value('transferAmount'), p.byId('tfamt')!.placeholder], ['', en ? 'not on record' : '沒有記錄']);
    });
    await step('a transfer with no received amount on record', async () => {
      const id = h.oneSided, day = '2026-02-28';
      const both = () => at(day, acc.bank, acc.second);
      const moves = async (what: string, sent: number, got: number, fn: () => Promise<unknown>) => {
        const was = both();
        await fn();
        assert.deepEqual(both(), [D.toString(D.parse(was[0]!) - D.fromMinor(sent), 2), D.toString(D.parse(was[1]!) + D.fromMinor(got), 2)], what);
      };
      const none = () => db.prepare('UPDATE transactions SET transfer_amount = NULL WHERE id = ?').run(id);
      const sends = (was: number, now: number) => col(id, 'amount', was, now), gets = (now: number) => col(id, 'transfer_amount', null, now);
      // What is sent can be corrected without a word about what arrived.
      await moves('the amount alone', 10000, 0, async () => saved(await only([sends(200000, 210000)], () => edit(id, { amount: '2100' })), id));
      // What was typed is recorded, also when it is the amount sent, and counts from then on.
      for (const script of [true, false]) {
        await moves('what arrived, the same as was sent', 0, 210000, async () => saved(await only([gets(210000)], () => edit(id, { transferAmount: '2,100.00' }, { script })), id));
        none();
      }
      await moves('both amounts', 10000, 215000, async () => saved(await only([sends(210000, 220000), gets(215000)], () => edit(id, { amount: '2200', transferAmount: '2150' })), id));
      none();
      await moves('from another program', 0, 200000, async () => must(await only([gets(200000)], () => addEntry(db, { id, transferAmount: '2000' } as never))));
      none();
    });
    await step('the same between currencies', async () => {
      const id = h.cross;
      db.prepare('UPDATE transactions SET transfer_amount = NULL WHERE id = ?').run(id);
      saved(await only([col(id, 'comment', row(id).comment, 'a memo')], () => edit(id, { comment: 'a memo' })), id);
      saved(await only([col(id, 'amount', 320000, 321000)], () => edit(id, { amount: '3210' })), id);
      // Another account in that currency is another question: how much arrived there?
      const usd = must(saveAccount(db, { name: 'Other Dollar Bank', currency: 'USD', assetClass: 'cash', initialBalance: '0' })).id!;
      refused(await only([], () => send(new URLSearchParams({ id: String(id), toAccountId: String(usd) }))), /USD/);
      saved(await only([col(id, 'amount', 321000, 320000), col(id, 'transfer_amount', null, 10000)], () => edit(id, { amount: '3200', transferAmount: '100' })), id);
    });
    await corrects(h.cross, { amount: '3300', transferAmount: '103' }, () => [col(h.cross, 'amount', 320000, 330000), col(h.cross, 'transfer_amount', 10000, 10300)]);
    await step('one side of a transfer between currencies, without the other', async () => {
      const r = await only([], () => addEntry(db, { id: h.cross, amount: '3400' } as never));
      assert.match(r.error ?? '', en ? /Amount received/ : /轉入金額/);
    });
    // A number belongs to the currency of its account: it is not carried over to an account in
    // another one, by a form with fields left out or by another program.
    await step('an account in another currency, and the amounts for it', async () => {
      const given = (id: number, x: Record<string, string>) => send(new URLSearchParams({ id: String(id), ...x }));
      const to = { toAccountId: String(acc.dollars) }, from = { accountId: String(acc.dollars) };
      for (const x of [to, { ...to, transferAmount: '' }, { ...to, transferAmount: 'abc' }, from, { ...from, amount: '5100' }, { ...from, amount: '155' }, { ...from, transferAmount: '5100' }]) refused(await only([], () => given(h.moved, x)), /USD/);
      for (const x of [{ toAccountId: acc.dollars }, { accountId: acc.dollars }, { accountId: acc.dollars, amount: '5100' }]) assert.match((await only([], () => addEntry(db, { id: h.moved, ...x } as never))).error ?? '', /USD/);
      // The full form sends what it shows: the amount, and a blank for what arrived.
      refused(await only([], () => edit(h.moved, to, { script: false })), /USD/);
      const was = at('2026-02-28', acc.second, acc.dollars);
      saved(await only([col(h.moved, 'to_account_id', acc.second, acc.dollars), col(h.moved, 'transfer_amount', 510000, 15500)], () => given(h.moved, { ...to, transferAmount: '155' })), h.moved);
      assert.deepEqual(at('2026-02-28', acc.second, acc.dollars), [D.toString(D.parse(was[0]!) - D.parse('5100'), 2), D.toString(D.parse(was[1]!) + D.parse('155'), 2)]);
      refused(await only([], () => given(h.moved, { toAccountId: String(acc.second) })), /TWD/);
      saved(await only([col(h.moved, 'to_account_id', acc.dollars, acc.second), col(h.moved, 'transfer_amount', 15500, 510000)], () => given(h.moved, { toAccountId: String(acc.second), transferAmount: '' })), h.moved);
      // In the same currency the amounts stand.
      saved(await only([col(h.moved, 'to_account_id', acc.second, acc.old)], () => given(h.moved, { toAccountId: String(acc.old) })), h.moved);
      saved(await only([col(h.moved, 'to_account_id', acc.old, acc.second)], () => given(h.moved, { toAccountId: String(acc.second) })), h.moved);
      for (const id of [h.plain, h.march, h.atBank]) refused(await only([], () => given(id, from)), /USD/);
      saved(await only([col(h.plain, 'account_id', row(h.plain).account_id, acc.dollars), col(h.plain, 'amount', row(h.plain).amount, -4000)], () => given(h.plain, { ...from, amount: '40' })), h.plain);
      saved(await only([col(h.plain, 'account_id', acc.dollars, acc.bank), col(h.plain, 'amount', -4000, -130050)], () => given(h.plain, { accountId: String(acc.bank), amount: '1300.50' })), h.plain);
    });
    await step('a received amount that is no number', async () => {
      for (const v of ['abc', '-5', '1e3']) {
        refused(await only([], () => edit(h.moved, { transferAmount: v })), en ? /must be a number/ : /必須是數字/);
        refused(await only([], async () => send((await page('/new')).set('type', 'transfer').set('amount', '7').set('toAccountId', String(acc.bank)).set('transferAmount', v).submit())), en ? /must be a number/ : /必須是數字/);
      }
    });
    await corrects(h.split, { date: '2026-02-12' }, () => [col(h.split, 'date', '2026-02-10', '2026-02-12')]);
    await step('the categories of a split, each with its memo and amount', async () => {
      const { text } = await page(`/new?edit=${h.split}`);
      for (const s of [h.food.name, h.fun.name, 'tickets', '-600.00', '-300.00']) assert(text.includes(s), `the page does not show ${s}`);
    });

    // ---------------------------------------------------------------- trades: the total follows the figures, and only them
    await step('the same figures written another way', async () => {
      const r = await only([col(h.cent, 'comment', row(h.cent).comment, 'same')], () =>
        edit(h.cent, { comment: 'same' }, { script: false, anyway: { quantity: '100.000', price: '12.34500', commission: '20.00', amount: '1,254.51' } }));
      saved(r, h.cent);
    });
    await step('an amount that contradicts the figures', async () => refused(await only([], () => edit(h.cent, {}, { script: false, anyway: { amount: '1300' } })), /1,254\.51/));
    const cent = (was: string, now: string, from: number, to: number) => [`trades ${h.cent} price: "${was}" -> "${now}"`, col(h.cent, 'amount', from, to), splitCol(h.cent, 'amount', from, to)];
    await corrects(h.cent, { price: '12.35' }, () => cent('12.345', '12.35', -125451, -125500));
    // Without the script the form still sends the old total; the figures decide.
    await corrects(h.cent, { price: '12.36' }, () => cent('12.35', '12.36', -125500, -125600), { script: false });

    // A sale settles two days later; then its price is corrected, then its fee.
    // The rows stay one pair, and each day keeps its own balance.
    const days = () => ['2026-06-09', '2026-06-10', '2026-06-12'].map((d) => at(d, acc.bank, h.share.acc));
    const [eve] = days();
    const plus = (a: string[], bank: string, held: string) => [D.toString(D.parse(a[0]!) + D.parse(bank), 2), D.toString(D.parse(a[1]!) + D.parse(held), 2)];
    const settles = async (what: string, id: number, set: Record<string, string>, want: string[], cash: string) =>
      step(what, async () => {
        const memo = `${what}, noted`;
        saved(await only([...want, col(id, 'comment', row(id).comment, memo)], () => edit(id, { ...set, comment: memo })), id);
        assert.deepEqual([row(h.sell).pair_id, row(h.proceeds).pair_id], [h.sell, h.sell]);
        assert.deepEqual(days(), [eve, plus(eve!, '0', cash), plus(eve!, cash, '0')]);
      });
    const sold = (from: number, to: number) => [col(h.sell, 'amount', from, to), col(h.proceeds, 'amount', from, to), col(h.proceeds, 'transfer_amount', from, to)];
    await settles('the cash of a sale moved to its settlement day', h.proceeds, { date: '2026-06-12' }, [col(h.proceeds, 'date', '2026-06-10', '2026-06-12')], '990.01');
    await settles('then its price', h.sell, { price: '20.2' }, [`trades ${h.sell} price: "20.1" -> "20.2"`, ...sold(99001, 99500)], '995');
    await settles('then its fee', h.sell, { commission: '16' }, [`trades ${h.sell} commission: "15" -> "16"`, ...sold(99500, 99400)], '994');
    await corrects(h.buy, { date: '2026-03-03', fundingAccountId: String(acc.second), accountId: String(h.other.acc) }, () => [
      col(h.buy, 'date', '2026-03-02', '2026-03-03'), col(h.buyCash, 'date', '2026-03-02', '2026-03-03'), col(h.buy, 'account_id', h.share.acc, h.other.acc),
      col(h.buyCash, 'account_id', acc.bank, acc.second), col(h.buyCash, 'to_account_id', h.share.acc, h.other.acc),
    ]);
    await step('a buy moved to a bank account, or paid from one in another currency', async () => {
      refused(await only([], () => edit(h.cent, { accountId: String(acc.bank) })), /Example Bank/);
      refused(await only([], () => edit(h.buy, { fundingAccountId: String(acc.dollars) })), en ? /\(TWD, USD\), and the converted amount is not known. Delete both rows/ : /（TWD、USD），程式不知道換匯後的金額。請刪除整組/);
      refused(await only([], () => edit(h.buy, { accountId: String(h.bond.acc), fundingAccountId: String(acc.dollars) })), en ? /\(USD, TWD\), and the converted amount is not known/ : /（USD、TWD），程式不知道換匯後的金額/);
      refused(await only([], () => edit(h.cent, { fundingAccountId: String(acc.dollars) })), en ? /Choose “No funding”/ : /資金來源請選「不撥款」/);
      refused(await only([], () => edit(h.buy, { fundingAccountId: '' })), en ? /cannot be blank/ : /不能留空/);
    });
    await step('a cash row is given to a trade that has none, when asked for', async () => {
      const lone = h.deal('buy', '2', '10', '0', '2026-03-11');
      const r = await only([/^\+ transactions \d+ .*"date":"2026-03-11","type":"transfer","amount":2000,"transfer_amount":2000/, col(lone, 'pair_id', null, lone)], () => edit(lone, { fundingAccountId: String(acc.bank) }));
      saved(r, lone);
    });

    // A payout is known by its trade and by the role of its category.
    await corrects(h.atBank, { amount: '1000' }, () => [col(h.atBank, 'amount', 99000, 100000), splitCol(h.atBank, 'amount', 99000, 100000), `trades ${h.atBank} dividend: "990.0000" -> "1000.0000"`]);
    await step('a dividend given a category that is not one', async () => refused(await only([], () => edit(h.atBank, { categoryName: h.travel.name }))));
    must(assignRole(db, { role: 'dividend', categoryId: h.fun.id }));
    await corrects(h.atBank, { categoryName: h.fun.name }, () => [splitCol(h.atBank, 'category_id', h.role('dividend').id === h.fun.id ? h.food.id : h.role('dividend').id, h.fun.id)]);
    await step('money known by its role, given a category with another one', async () => {
      const coupon = h.role('bond_coupon').fullName, says = en ? /has the role “Dividends?”/i : /原本的分類是「股利」/;
      refused(await only([], () => edit(h.atBank, { categoryName: coupon })), says);
      refused(await only([], () => edit(h.payout, { categoryName: coupon })), says);
      // A mortgage leg is known by its account too, also where no bill says so.
      const leg = h.early[0]!;
      for (const c of [h.travel.name, h.role('mortgage_principal').fullName, coupon, '']) refused(await only([], () => edit(leg, { categoryName: c })));
      const other = must(createCategory(db, 'Home:Interest at the other bank'));
      must(assignRole(db, { role: 'mortgage_interest', categoryId: other.id! }));
      saved(await only([splitCol(leg, 'category_id', h.role('mortgage_interest').id, other.id)], () => edit(leg, { categoryName: other.fullName! })), leg);
      saved(await only([splitCol(leg, 'category_id', other.id, h.role('mortgage_interest').id)], () => edit(leg, { categoryName: h.role('mortgage_interest').fullName })), leg);
    });

    // ---------------------------------------------------------------- recurring postings keep their bill
    await corrects(h.march, { amount: '1234', accountId: String(acc.second), date: '2026-03-10' }, () => [
      col(h.march, 'date', '2026-03-08', '2026-03-10'), col(h.march, 'amount', -139900, -123400), col(h.march, 'account_id', acc.bank, acc.second), splitCol(h.march, 'amount', -139900, -123400),
    ]);
    await step('a posting moved onto the day of the same bill\'s next one', async () => refused(await only([], () => edit(h.march, { date: '2026-04-08' })), new RegExp(`#${h.april}\\b`)));
    // Another bill's posting that day has nothing to do with it.
    await corrects(h.march, { date: row(h.water).date }, () => [col(h.march, 'date', '2026-03-10', row(h.water).date)]);
    await step('a posting that would become a mortgage payment or a fund purchase', async () => {
      for (const to of [acc.loan, h.fund.acc]) refused(await only([], () => edit(h.saving, { toAccountId: String(to) })));
    });
    await step('a payout keeps its role', async () => refused(await only([], () => edit(h.payout, { categoryName: h.travel.name }))));

    const [debit, bought] = await posts(h.monthly, h.units);
    await step('a fund purchase corrected to the units the bank confirms', async () => {
      const memo = row(bought).comment!;
      assert.match(memo, /29\.9/);
      const r = await only([`trades ${bought} quantity: "100" -> "99"`, `trades ${bought} price: "29.9" -> "30"`, `trades ${bought} commission: "10" -> "12"`, col(bought, 'amount', -300000, -298200), new RegExp(`^transactions ${bought} comment: `)], () =>
        edit(bought, { quantity: '99', price: '30', commission: '12' }));
      // This fund has no quote: the page also says that the price was not checked (check-fund-price.ts).
      saved(r, bought, `&bought=${bought}`);
      // The memo it was posted with states the figures, so it follows them. The debit is what the bank took.
      assert(row(bought).comment!.includes('30') && !row(bought).comment!.includes('29.9'), row(bought).comment!);
      assert.equal(row(debit).amount, 300000);
    });
    await step('a purchase of more than three times what arrived', async () => refused(await only([], () => edit(bought, { quantity: '990' }))));

    const [paid, principal, interest] = await posts(h.mortgage);
    await step('a mortgage payment corrected row by row', async () => {
      const gap = async (id: number) => (await page(`/new?saved=1&entry=${id}`)).text;
      const says = en ? /does not add up/ : /對不起來/;
      const was = [row(principal).amount, row(interest).amount] as const;
      assert.equal(was[0] + was[1], -1500000);
      const derived = row(interest).comment!;
      assert.match(derived, en ? /derived/ : /推算/);
      const r = await only([col(interest, 'amount', was[1], -400000), splitCol(interest, 'amount', was[1], -400000), new RegExp(`^transactions ${interest} comment: `)], () => edit(interest, { amount: '4000' }));
      saved(r, interest);
      // Its memo no longer calls the figure an estimate, and the page says what is left to correct.
      assert.doesNotMatch(row(interest).comment!, /derived|推算/);
      const left = await gap(interest);
      assert.match(left, says);
      assert(left.includes(D.format(D.fromMinor(1500000 + was[0] - 400000), 2)), `the difference is not shown: ${left.slice(0, 500)}`);
      saved(await only([col(principal, 'amount', was[0], -1100000), splitCol(principal, 'amount', was[0], -1100000), new RegExp(`^transactions ${principal} comment: `)], () => edit(principal, { amount: '11000' })), principal);
      assert.doesNotMatch(await gap(principal), says);
      saved(await only([col(paid, 'amount', 1500000, 1510000), col(paid, 'transfer_amount', 1500000, 1510000)], () => edit(paid, { amount: '15100' })), paid);
      assert.match(await gap(paid), says);
      // The next month is worked out from the corrected charge, whatever its memo then says.
      const calibrated = next();
      assert.match(calibrated[1]!, en ? /calibrated on the actual interest 4,000 of/ : /實際利息 4,000 校準/);
      saved(await only([col(interest, 'comment', row(interest).comment, null)], () => edit(interest, { comment: '' })), interest);
      assert.deepEqual(next(), calibrated);
      // A month without interest is still a mortgage payment.
      saved(await only([col(interest, 'amount', -400000, 0), splitCol(interest, 'amount', -400000, 0)], () => edit(interest, { amount: '0' })), interest);
      assert.equal((await page(`/new?edit=${principal}`)).locked('amount'), false);
    });

    // ---------------------------------------------------------------- a refusal gives the form back
    await step('a category that does not exist, then the one that was meant', async () => {
      const typed = { categoryName: 'No such:thing', comment: 'typed <i>&"', amount: '1301', date: '2026-02-14' };
      const r = await only([], () => edit(h.plain, typed));
      refused(r, /No such:thing/);
      for (const [k, v] of Object.entries(typed)) assert.equal(r.page.value(k), v, k);
      assert(!r.page.html.includes('typed <i>'), 'what was typed is not escaped');
      const again = r.page.script(SCRIPT, remembers()).set('categoryName', h.food.name).submit();
      const was = row(h.plain);
      const ok = await only(
        [col(h.plain, 'date', was.date, '2026-02-14'), col(h.plain, 'amount', was.amount, -130100), col(h.plain, 'comment', was.comment, typed.comment), new RegExp(`^\\+ transaction_splits \\d+ .*"transaction_id":${h.plain},"category_id":${h.food.id},"amount":-130100,"comment":null`)],
        () => send(again),
      );
      saved(ok, h.plain);
      // Sent a second time (a double click, a reload): it has those values, so nothing happens.
      await only([], () => send(again));
    });
    await step('a category that does not exist, made from the form that names it', async () => {
      const id = h.plain, name = 'New group:new thing';
      const typed = { categoryName: 'New group : new thing', comment: 'typed & kept', amount: '1,302', date: '2026-02-16', payeeId: String(h.shop) };
      const r = await only([], () => edit(id, typed));
      refused(r, en ? /Add this category and save/ : /新增這個分類並存檔/);
      assert(!r.page.byId('newcat'), 'a form that leaves the page stands beside what was typed');
      // Enter saves, and only the button creates.
      refused(await only([], () => send(r.page.submit())), /New group/);
      // A save that is refused creates no category; nor does a name that cannot be one.
      refused(await only([], () => send(r.page.set('amount', 'abc').submit('newCategory'))), en ? /must be a number/ : /必須是數字/);
      const one = await only([], () => send(r.page.set('amount', '1302').set('categoryName', 'thing').submit('newCategory')));
      refused(one, en ? /two levels/ : /分兩層/);
      assert.deepEqual([one.page.value('comment'), one.page.value('date'), one.page.value('categoryName')], ['typed & kept', '2026-02-16', 'thing']);
      // Somebody else corrects the entry in the meantime.
      const mine = one.page.set('categoryName', typed.categoryName).submit('newCategory');
      must(addEntry(db, { id, comment: 'by someone else' } as never));
      const stale = await only([], () => send(mine));
      refused(stale, en ? /changed after you opened it/ : /被改過了/);
      const was = row(id);
      const press = stale.page.submit('newCategory');
      const ok = await only(
        [
          /^\+ categories \d+ .*"full_name":"New group"/, /^\+ categories \d+ .*"full_name":"New group:new thing"/,
          col(id, 'date', was.date, '2026-02-16'), col(id, 'amount', was.amount, -130200), col(id, 'comment', was.comment, 'typed & kept'), ...(was.payee_id === h.shop ? [] : [col(id, 'payee_id', was.payee_id, h.shop)]),
          splitCol(id, 'amount', was.amount, -130200), new RegExp(`^transaction_splits ${splitId(id)} category_id: `),
        ],
        () => send(press),
      );
      saved(ok, id);
      assert.equal((db.prepare('SELECT c.full_name AS n FROM transaction_splits s JOIN categories c ON c.id = s.category_id WHERE s.transaction_id = ?').get(id) as { n: string }).n, name);
      await only([], () => send(press));
      // A new entry the same way: one category, one entry.
      const p = (await page('/new')).set('accountId', String(acc.bank)).set('amount', '9').set('categoryName', 'New group:another').set('comment', 'new');
      const back = await only([], () => send(p.submit()));
      refused(back, /New group:another/);
      const made = await only([/^\+ categories .*"full_name":"New group:another"/, /^\+ transactions .*"amount":-900,.*"comment":"new"/, /^\+ transaction_splits .*"amount":-900/], () => send(back.page.submit('newCategory')));
      assert.deepEqual([made.status, made.to], [303, `/new?saved=${acc.bank}`]);
    });
    await step('the category form of the entry page', async () => {
      assert((await page('/new')).byId('newcat') && !(await page(`/new?edit=${h.plain}`)).byId('newcat'), 'where the form for a new category is');
      const create = async (fullName: string) => {
        const res = await fetch(`${base}/category/create`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ fullName }) });
        return { status: res.status, to: res.headers.get('location'), page: speaks(new FormPage(await res.text(), 'form[action="/category/create"]')) };
      };
      const bad = await only([], () => create('only <one> level'));
      assert.deepEqual([bad.status, bad.to, bad.page.value('fullName')], [422, null, 'only <one> level']);
      const ok = await only([/^\+ categories .*"full_name":"New group:third"/], () => create('New group:third'));
      assert.deepEqual([ok.status, ok.to], [303, `/new?cat=${resolveCategory(db, 'New group:third').id}`]);
      assert((await page(ok.to!)).text.includes('New group:third'), 'the new category is not shown');
    });
    await step('a new entry refused, then saved once', async () => {
      const p = (await page('/new')).set('accountId', String(h.share.acc)).set('tradeType', 'buy').set('fundingAccountId', '').set('quantity', '3').set('price', '7').set('categoryName', 'No such:thing');
      assert.equal(p.value('amount'), '21');
      const r = await only([], () => send(p.submit()));
      refused(r, /No such:thing/);
      // The page comes back with the remembered bank in reach; the blank that was sent stays blank.
      const back = r.page.script(SCRIPT, remembers());
      assert.deepEqual([back.value('fundingAccountId'), back.value('quantity'), back.value('price'), back.value('tradeType'), back.cursor], ['', '3', '7', 'buy', undefined]);
      const n = count();
      const ok = await send(back.set('categoryName', h.food.name).submit());
      assert.equal(ok.status, 303);
      assert.equal(ok.to, `/new?saved=${h.share.acc}`);
      assert.equal(count(), n + 1, 'one entry, without a funding transfer');
    });
    const template = (db.prepare('SELECT id FROM transactions WHERE bill_id = ?').get(h.power) as { id: number }).id;
    const gone = must(addEntry(db, { date: '2026-02-15', type: 'expense', accountId: acc.bank, amount: '5' })).id!;
    await step('an edit of nothing never becomes a new entry', async () => {
      const form = (await page(`/new?edit=${gone}`)).set('comment', 'typed for nothing').submit();
      db.prepare('DELETE FROM transactions WHERE id = ?').run(gone);
      for (const id of [String(gone), '', 'abc', '999999999', String(template)]) {
        form.set('id', id);
        const r = await only([], () => send(form));
        refused(r, /typed for nothing/);
        assert(!r.page.hasForm, `id "${id}" still offers a form`);
        const p = await page(`/new?edit=${id}`);
        assert(!p.hasForm, `/new?edit=${id} offers a form`);
      }
    });
    await step('an entry changed by someone else in the meantime', async () => {
      const mine = (await page(`/new?edit=${h.april}`)).set('amount', '1500').submit();
      must(addEntry(db, { id: h.april, amount: '1600' } as never));
      const r = await only([], () => send(mine));
      refused(r, en ? /changed after you opened it/ : /被改過了/);
      assert(r.page.text.includes('1600') && r.page.text.includes('1500'), 'both amounts are shown');
      saved(await only([col(h.april, 'amount', -160000, -150000), splitCol(h.april, 'amount', -160000, -150000)], () => send(r.page.submit())), h.april);
      // The cash of a trade counts too: its trade was corrected after the page was opened.
      const settle = (await page(`/new?edit=${h.proceeds}`)).set('date', '2026-06-13').submit();
      must(addEntry(db, { id: h.sell, trade: { commission: '17' } } as never));
      refused(await only([], () => send(settle)));
    });
    await step('names that do not exist', async () => {
      refused(await only([], () => edit(h.plain, {}, { anyway: { payeeId: '123456' } })));
      refused(await only([], () => edit(h.plain, {}, { anyway: { accountId: '123456' } })));
      refused(await only([], () => edit(h.cent, {}, { anyway: { securityId: '123456' } })));
    });

    // ---------------------------------------------------------------- the page script
    await step('a new trade still starts from what the browser remembers', async () => {
      const p = await page(`/new?trade=buy&account=${h.share.acc}`);
      assert.deepEqual([p.value('type'), p.value('securityId'), p.value('fundingAccountId'), p.cursor], ['expense', String(h.share.id), String(acc.second), 'quantity']);
      const n = count();
      assert.equal((await send(p.set('quantity', '4').set('price', '2.5').submit())).status, 303);
      assert.equal(count(), n + 2, 'the buy and its cash');
      assert.equal((await page('/new')).value('accountId'), String(acc.second));
      const copy = await page(`/new?from=${h.buy}`);
      assert.deepEqual([copy.value('date'), copy.value('fundingAccountId'), copy.value('amount')], [ledgerToday(), String(acc.second), '5020']);
    });
    await step('a new trade is not paid from an account in another currency', async () => {
      const why = en ? /\(TWD, USD\), and the converted amount is not known. Choose “No funding”/ : /（TWD、USD），程式不知道換匯後的金額。資金來源請選「不撥款」/;
      // The remembered bank is offered to an account in its currency, and to no other.
      const p = (await page('/new')).set('accountId', String(h.bond.acc)).set('tradeType', 'buy');
      assert.equal(p.value('fundingAccountId'), '');
      assert.equal(p.set('accountId', String(h.share.acc)).value('fundingAccountId'), String(acc.second));
      // One chosen on the page is left alone; the page says at once what is wrong with it.
      p.set('fundingAccountId', String(acc.dollars)).set('quantity', '3').set('price', '7');
      assert.match(p.byId('tr-cashhint')!.textContent, en ? /different currencies \(TWD, USD\)/ : /幣別不同（TWD、USD）/);
      assert.doesNotMatch(p.byId('tr-calc')!.textContent, /Dollar Bank/);
      const r = await only([], () => send(p.submit()));
      refused(r, why);
      assert.deepEqual(['accountId', 'fundingAccountId', 'quantity', 'price'].map((f) => r.page.value(f)), [String(h.share.acc), String(acc.dollars), '3', '7']);
      // A copy of a trade that was paid across currencies is no different, nor is any other caller.
      refused(await only([], async () => send((await page(`/new?from=${h.abroad}`)).submit())), why);
      for (const [tradeType, type] of [['buy', 'expense'], ['sell', 'income'], ['dividend', 'income']] as const)
        for (const [fundingAccountId, says] of [[acc.dollars, why], [h.share.acc, en ? /cannot be the same/ : /不能是同一個帳戶/], [123456, en ? /account/i : /找不到這個帳戶/]] as const)
          await only([], async () => {
            const x = addEntry(db, { date: '2026-03-12', type, accountId: h.share.acc, amount: '21', trade: { tradeType, securityId: h.share.id, quantity: '1', price: '21', fundingAccountId } });
            assert(!x.ok && says.test(x.error ?? ''), `${tradeType}: ${JSON.stringify(x)}`);
          });
      // What the message says to do.
      const n = count();
      assert.equal((await send(r.page.script(SCRIPT, remembers()).set('fundingAccountId', '').submit())).status, 303);
      assert.equal(count(), n + 1, 'the buy, and no transfer');
    });
    await step('a dividend is not paid into an account in another currency', async () => {
      const paid = { securityId: h.share.id, exDate: '2026-10-01', date: '2026-10-20', gross: '1000', fee: '10', bonusShares: '' };
      await only([], () => {
        const x = postDividend(db, { ...paid, toAccountId: acc.dollars });
        assert(!x.ok && (en ? /dividend is in TWD but the account is in USD/ : /配息是 TWD，匯入帳戶是 USD/).test(x.error ?? ''), JSON.stringify(x));
      });
      // Shares alone move no cash, so the account is never paid.
      const n = count();
      assert.equal(must(postDividend(db, { ...paid, gross: '0', fee: '0', bonusShares: '7', toAccountId: acc.dollars })).ids!.length, 1);
      assert.equal(count(), n + 1);
    });
    await step('the total on the page is the stored one until a figure changes', async () => {
      const off = (n: number) => {
        db.prepare('UPDATE transactions SET amount = amount + ? WHERE id = ?').run(n, h.cent);
        db.prepare('UPDATE transaction_splits SET amount = amount + ? WHERE transaction_id = ?').run(n, h.cent);
      };
      off(-1);
      const p = await page(`/new?edit=${h.cent}`);
      assert.equal(p.value('amount'), '1256.01');
      assert.equal(p.set('quantity', '200').value('amount'), '2492');
      assert.equal(p.set('quantity', '100.0').value('amount'), '1256.01');
      off(1);
    });
    await step('correcting an entry leaves what the browser remembers for new ones', async () => {
      const kept = remembers();
      (await page(`/new?edit=${h.cent}`, true, kept)).set('comment', 'x').submit();
      assert.deepEqual(kept, remembers());
    });

    // ---------------------------------------------------------------- the agent tools ask the same rule
    const agent: Principal = { id: 'stdio', label: 'check', canWrite: true, transport: 'stdio' };
    const propose = (a: EditProposal) => only([], () => proposeEdit(db, agent, a).data as { draft_id: string; warnings: string[]; changed: string[]; before: Array<Record<string, unknown>>; after: Array<Record<string, unknown>> });
    const confirm = (draft: string, o = {}) => (confirmDraft(db, agent, draft, o).data as { batch_id: number }).batch_id;
    const BATCH = /^\+ import_batches /;
    /** Proposed, confirmed, undone: writes exactly this, and then nothing is left of it but the batch. */
    const agentDoes = (a: EditProposal, want: () => Array<string | RegExp>, o: { warns?: RegExp; history?: boolean; stays?: RegExp[]; meanwhile?: () => void } = {}) =>
      step(`an agent corrects ${Object.keys(a).slice(1).join(', ')} of ${what(a.id)}`, async () => {
        await only([BATCH, ...(o.stays ?? [])], async () => {
          const d = await propose(a);
          if (o.warns) assert.match(d.warnings.join(' '), o.warns);
          let batch = 0;
          await only([BATCH, ...want()], () => (batch = confirm(d.draft_id, { allow_history_change: o.history })));
          o.meanwhile?.();
          undoAgentBatch(db, agent, batch);
        });
      });
    for (const k of h.kinds)
      for (const id of k.ids)
        for (const memo of mark(id) ? ['by the agent', ''] : ['by the agent']) {
          const planned = next();
          await agentDoes({ id, memo }, () => [col(id, 'comment', row(id).comment, noted(id, memo))], {
            ...(mark(id) ? { warns: /is an estimate, and the memo keeps the words/ } : {}),
            meanwhile: () => assert.deepEqual(next(), planned),
          });
        }
    await agentDoes({ id: h.proceeds, date: '2026-06-14' }, () => [col(h.proceeds, 'date', '2026-06-12', '2026-06-14')]);
    await agentDoes({ id: h.split, date: '2026-02-13', payee: 'Example Cafe' }, () => [col(h.split, 'date', '2026-02-12', '2026-02-13'), col(h.split, 'payee_id', null, h.cafe)]);
    await agentDoes({ id: h.april, amount: '1499', category: h.travel.name }, () => [
      col(h.april, 'amount', -150000, -149900), splitCol(h.april, 'amount', -150000, -149900), splitCol(h.april, 'category_id', h.food.id, h.travel.id),
    ]);
    await agentDoes({ id: principal, amount: '10900' }, () => [col(principal, 'amount', -1100000, -1090000), splitCol(principal, 'amount', -1100000, -1090000)], { warns: /does not add up/ });
    // The interest of the latest payment, corrected to nothing and back; and one the bank reports for the first time.
    const [, , due] = await posts(h.mortgage);
    const zero = row(due)?.amount;
    const guess = next();
    await agentDoes({ id: due, amount: '0' }, () => [col(due, 'amount', zero, 0), splitCol(due, 'amount', zero, 0), new RegExp(`^transactions ${due} comment: `)], { warns: /does not add up/ });
    await agentDoes({ id: due, amount: '3900' }, () => [col(due, 'amount', zero, -390000), splitCol(due, 'amount', zero, -390000), new RegExp(`^transactions ${due} comment: `)], {
      meanwhile: () => assert.match(next()[1]!, en ? /calibrated on the actual interest 3,900 of/ : /實際利息 3,900 校準/),
    });
    await step('an undone correction leaves the estimate as it was', () => assert.deepEqual(next(), guess));
    // A field given with the value it has is no change, on whatever it is.
    await agentDoes({ id: h.spring[0]!, date: row(h.spring[0]!).date, amount: D.toString(D.fromMinor(row(h.spring[0]!).amount), 2), memo: 'the same day' }, () => [col(h.spring[0]!, 'comment', row(h.spring[0]!).comment, 'the same day')]);
    await agentDoes({ id: h.sell, amount: D.toString(D.fromMinor(row(h.sell).amount), 2), memo: 'the same total' }, () => [col(h.sell, 'comment', row(h.sell).comment, 'the same total')]);
    // What arrived, where nothing is on record: given, it is written; not given, the draft says so.
    await agentDoes({ id: h.oneSided, to_amount: '2200' }, () => [col(h.oneSided, 'transfer_amount', null, 220000)]);
    await agentDoes({ id: h.oneSided, amount: '2300', to_amount: '2250' }, () => [col(h.oneSided, 'amount', 220000, 230000), col(h.oneSided, 'transfer_amount', null, 225000)]);
    await agentDoes({ id: h.oneSided, amount: '2300' }, () => [col(h.oneSided, 'amount', 220000, 230000)], { warns: /no received amount is on record.*Second Bank is credited nothing/ });
    // A payee made on the way stays, like those of an import: other entries may use it by now.
    await agentDoes({ id: h.april, payee: 'A new name' }, () => [/^\+ payees \d+ .*"name":"A new name"/, new RegExp(`^transactions ${h.april} payee_id: `)], { warns: /stays in the payee list/, stays: [/^\+ payees \d+ .*"name":"A new name"/] });
    // Undone, a posting goes back to its day. Another posting of the same bill may stand there by now: together
    // they would be one posting, and deleting either would delete both. Another bill's has nothing to do with it.
    for (const way of ['moved', 'deleted'])
      await step(`an agent's ${way} posting, whose day has been taken since`, async () => {
        const home = row(h.march).date, own = row(h.april).date;
        assert.equal(row(h.water).date, home);
        const undone = (batch: number) => (db.prepare('SELECT undone_at AS u FROM import_batches WHERE id = ?').get(batch) as { u: string | null }).u !== null;
        const draft = way === 'moved' ? proposeEdit(db, agent, { id: h.march, date: '2026-03-11' }) : proposeDelete(db, agent, { id: h.march });
        const before = look(db);
        const batch = confirm((draft.data as { draft_id: string }).draft_id);
        saved(await edit(h.april, { date: home }), h.april);
        await only([], () => assert.throws(() => undoAgentBatch(db, agent, batch), new RegExp(`#${h.april}\\b.*Move or delete #${h.april} first`)));
        assert(!undone(batch), 'a refused undo can be tried again');
        saved(await edit(h.april, { date: own }), h.april);
        undoAgentBatch(db, agent, batch);
        assert.deepEqual(changes(before, look(db)).filter((x) => !BATCH.test(x)), []);
        assert(undone(batch), 'the batch is not marked as undone');
      });
    await step('an agent sees every category of a split', async () => {
      const d = await propose({ id: h.split, memo: 'seen' });
      assert.deepEqual((d.after[0]!.split as Array<{ category: string; amount: string }>).map((s) => [s.category, s.amount]), [[h.food.name, '-600.00'], [h.fun.name, '-300.00']]);
      assert.equal(d.after[0]!.category, null);
    });
    await step('an agent is told what to do instead', async () => {
      const no = async (a: EditProposal, why: RegExp) => {
        const said = await propose(a).then(() => 'accepted', (e: Error) => e.message);
        if (!why.test(said)) fail(`an agent proposing ${JSON.stringify(a)} is told: ${said}`);
      };
      await no({ id: h.spring[0]!, amount: '201' }, /amount cannot be changed here.*propose_delete.*propose_dividend/);
      await no({ id: h.spring[2]!, date: '2026-03-18' }, /date cannot be changed here/);
      await no({ id: h.sell, amount: '1000' }, /quantity x price/);
      await no({ id: h.proceeds, amount: '1000' }, new RegExp(`cash side of trade #${h.sell}`));
      await no({ id: h.split, category: h.travel.name }, /split across 2 categories/);
      await no({ id: h.january[1]!, date: '2026-01-06' }, /mortgage payment/);
      await no({ id: h.february[1]!, amount: '1' }, /not guessed.*difference/);
      await no({ id: h.orphan, amount: '1' }, /link is gone/);
      await no({ id: h.april, date: row(h.march).date }, new RegExp(`#${h.march}\\b`));
      await no({ id: h.april, amount: '0' }, en ? /greater than 0|more than 0|above 0/ : /大於 0/);
      await no({ id: h.april, amount: '-5' }, /positive decimal/);
      await no({ id: h.oneSided, to_amount: '0' }, /greater than zero/);
      await no({ id: h.april, amount: D.toString(D.fromMinor(-row(h.april).amount), 2) }, /nothing to change/);
      await no({ id: template, memo: 'x' }, /template/);
      await no({ id: 999999999, memo: 'x' }, /no entry/);
    });
    await step('an agent draft whose group changed is refused', async () => {
      const d = await propose({ id: h.sell, memo: 'about the sale as proposed' });
      must(addEntry(db, { id: h.proceeds, date: '2026-06-15' } as never));
      await only([], () => assert.throws(() => confirm(d.draft_id), /changed since the proposal/));
    });
    await step('an agent undo does not overwrite a later correction', async () => {
      const batch = confirm((await propose({ id: h.sell, memo: 'agent' })).draft_id);
      must(addEntry(db, { id: h.proceeds, date: '2026-06-16' } as never));
      await only([], () => assert.throws(() => undoAgentBatch(db, agent, batch), /changed after this batch/));
    });
    await step('a draft from before this version still means what it said', async () => {
      const r = row(h.older);
      const rows = (t: string, k = 'transaction_id') => db.prepare(`SELECT * FROM ${t} WHERE ${k} = ?`).all(r.id);
      const input = { id: r.id, date: r.date, type: r.type, accountId: r.account_id, amount: '1450', toAccountId: null, transferAmount: null, categoryId: h.food.id, comment: 'old draft', trade: null };
      const before = { transactions: rows('transactions', 'id'), splits: rows('transaction_splits'), trades: [], tags: rows('transaction_tags') };
      const d = storeDraft(db, agent, 'edit', { change: { id: r.id, input, payee: 'Corner Grocer', before }, history: false, touches: [] }, {});
      await only([BATCH, col(r.id, 'amount', r.amount, -145000), splitCol(r.id, 'amount', r.amount, -145000), col(r.id, 'comment', r.comment, 'old draft')], () => confirm(d.id));
    });
    // Last: a frozen history. The cash of the sale is dated after it, the coupon before.
    await step('an agent asks before it changes history', async () => {
      cutBaseline(db, { asOf: '2026-05-31' });
      const d = await propose({ id: h.spring[1]!, memo: 'in history' });
      assert.match(d.warnings.join(' '), /allow_history_change/);
      await only([], () => assert.throws(() => confirm(d.draft_id), /allow_history_change/));
      await only([BATCH, col(h.spring[1]!, 'comment', row(h.spring[1]!).comment, 'in history')], () => confirm(d.draft_id, { allow_history_change: true }));
      assert.doesNotMatch((await propose({ id: h.proceeds, memo: 'after it' })).warnings.join(' '), /allow_history_change/);
    });
    return h.kinds.length;
  } finally {
    await server?.stop();
    db.close();
  }
}

/** What a corrected entry is to the import it came from. */
function imports(home: string, fail: (what: string) => void): void {
  const step = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      fail(`${what}: ${(e instanceof Error ? e.message : String(e)).slice(0, 1500)}`);
    }
  };
  const since = (db: DB, before: Look): string[] => importChanges(before, look(db));
  step('a corrected imported entry is imported once and stays as corrected', () => {
    const { db, importAgain, done } = legacyBook(join(home, 'edits-reimport.sqlite'));
    try {
      const by = (uid: string) => db.prepare('SELECT * FROM transactions WHERE uid = ?').get(uid) as Row & { adopted: number };
      const cat = (id: number) => (db.prepare('SELECT category_id AS c FROM transaction_splits WHERE transaction_id = ?').get(id) as { c: number }).c;
      // Every field as it is, and another memo: what an edit form sends back.
      const lunch = by('t31'), buy = by('t41');
      must(addEntry(db, { id: lunch.id, date: lunch.date, type: 'expense', accountId: lunch.account_id, amount: '1000', categoryId: cat(lunch.id), comment: 'corrected' } as never));
      const t = db.prepare('SELECT * FROM trades WHERE transaction_id = ?').get(buy.id) as { security_id: number; quantity: string; price: string; commission: string };
      must(addEntry(db, { id: buy.id, date: buy.date, type: 'expense', accountId: buy.account_id, amount: '100.51', comment: 'corrected', trade: { tradeType: 'buy', securityId: t.security_id, quantity: t.quantity, price: t.price, commission: t.commission } } as never));
      assert.deepEqual([by('t31').amount, by('t41').amount, by('t31').adopted, by('t41').adopted], [-100000, -10051, 1, 1]);
      const before = look(db);
      importAgain();
      assert.deepEqual(since(db, before), [], 'importing the same file again changes nothing');
    } finally {
      done();
    }
  });
  step('a second import leaves the schedules changed here, and the bond terms', () => {
    const { db, importAgain, done } = legacyBook(join(home, 'edits-schedules.sqlite'));
    try {
      must(postBill(db, 11, {}));
      must(saveBill(db, { id: 12, type: 'expense', accountId: 1, categoryId: 1, amount: '125', nextDate: '2030-11-20', frequency: 'weekly', automatic: true, comment: 'edited here' }));
      must(skipBill(db, 13));
      must(saveBondTerms(db, { accountId: 3, issuer: 'Example Co', faceValue: '10000', couponRate: '5', couponFrequency: '2' }));
      const schedules = () => listBills(db).map((b) => `${b.id} ${b.nextDate} ${D.toString(b.amount, 2)} ${b.numberOfPayments}`).sort();
      const mine = ['11 2030-12-01 -1100.00 null', '12 2030-11-20 -125.00 null', '13 2030-12-03 -1300.00 2'];
      assert.deepEqual(schedules(), [...mine, '14 2030-11-04 -1400.00 3']);
      let before = look(db);
      // AceMoney goes on: its version of every schedule costs twice as much now.
      changeFile(LEGACY_DB, 'UPDATE transactions SET amount = amount * 2 WHERE bill_id IS NOT NULL');
      importAgain();
      const owned = (row: string) => `${row} origin: "acemoney" -> "app"`;
      const split = (amount: number) => `split ${JSON.stringify({ transaction_id: 24, category_id: 1, amount, comment: null })}`;
      assert.deepEqual(since(db, before), [`+ ${split(-280000)}`, `- ${split(-140000)}`, owned('bills 11'), owned('bills 12'), owned('transactions 21'), 'transactions 24 amount: -140000 -> -280000']);
      assert.deepEqual(schedules(), [...mine, '14 2030-11-04 -2800.00 3']);
      before = look(db);
      importAgain();
      assert.deepEqual(since(db, before), []);
      // Deleted here, with a posting on it: neither comes back, and the posting stays.
      must(deleteBill(db, 11));
      before = look(db);
      importAgain();
      assert.deepEqual(since(db, before), []);
    } finally {
      done();
    }
  });
  step('an import that fails changes nothing', () => {
    const { db, importAgain, done } = legacyBook(join(home, 'edits-failed-import.sqlite'));
    try {
      const before = look(db);
      changeFile(LEGACY_DB, "INSERT INTO transactions VALUES (61, 't61', '2026-02-04', 'expense', -100, NULL, 'on an account the file does not have', 99, NULL, NULL, NULL, NULL, NULL, NULL)");
      assert.throws(importAgain);
      assert.deepEqual(changes(before, look(db)), []);
    } finally {
      done();
    }
  });
  step('the command that imports it is all or nothing too', () => {
    const own = join(home, 'edits-seed'), file = join(own, 'acemoney.sqlite'), loans = join(own, 'seed', 'loans.json');
    mkdirSync(dirname(loans), { recursive: true });
    legacyFile(file);
    changeFile(file, `ALTER TABLE currencies ADD COLUMN name TEXT; UPDATE currencies SET name = code;
      CREATE TABLE investments (id INTEGER PRIMARY KEY, name TEXT, symbol TEXT, auto_download INTEGER, currency_id INTEGER);
      CREATE TABLE investment_prices (investment_id INTEGER, date TEXT, price TEXT);
      INSERT INTO investments VALUES (7, 'Example Share', NULL, 0, 1);`);
    const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: own, FENHAO_OFFLINE: '1' };
    delete env.LEDGER_DB;
    const seed = () => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'seed'], { cwd: APP, encoding: 'utf8', env });
    const first = seed();
    assert.equal(first.status, 0, first.stderr);
    const db = open(join(own, 'ledger.sqlite'));
    try {
      must(saveBondTerms(db, { accountId: 3, issuer: 'Example Co', faceValue: '10000', couponRate: '5', couponFrequency: '2' }));
      const before = look(db);
      changeFile(file, "INSERT INTO transactions VALUES (61, 't61', '2026-02-04', 'expense', -100, NULL, 'recorded since', 1, NULL, NULL, NULL, NULL, NULL, NULL)");
      writeFileSync(loans, '{"a mistake": true}');
      const wrong = seed();
      assert.notEqual(wrong.status, 0);
      assert.match(wrong.stderr, /loans/);
      assert.deepEqual(changes(before, look(db)), []);
      writeFileSync(loans, '[]');
      const right = seed();
      assert.equal(right.status, 0, right.stderr);
      assert.deepEqual(since(db, before).map((x) => x.split(' {')[0]), ['+ transactions 61']);
    } finally {
      db.close();
    }
  });
  for (const [what, file] of [['QIF', qifFixture()], ['GnuCash', gnucashXml()]] as const)
    step(`a cash row given to an imported buy goes with its batch (${what})`, () => {
      const db = open(join(home, `edits-book-${what}.sqlite`));
      try {
        initDatabase(db, { base: 'TWD' });
        const banks = ['TWD', 'USD', 'EUR'].map((currency) => must(saveAccount(db, { name: `${currency} bank`, currency, assetClass: 'cash', initialBalance: '10000' })).id!);
        const before = look(db);
        const book = readBook(Buffer.from(file), {});
        const { batchId } = must(commitBook(db, planBook(db, book, defaultMapping(db, book))));
        const buys = db
          .prepare(
            `SELECT t.id, t.amount, b.id AS bank FROM transactions t JOIN trades tr ON tr.transaction_id = t.id JOIN accounts a ON a.id = t.account_id
               JOIN accounts b ON b.currency = a.currency AND b.id IN (${banks.join(', ')}) WHERE t.import_batch = ? AND tr.type = 'buy' AND t.pair_id IS NULL`,
          )
          .all(batchId) as Array<{ id: number; amount: number; bank: number }>;
        assert(buys.length, 'the fixture has a buy on its own');
        const { id, amount, bank } = buys[0]!;
        const held = () => D.toMinor(cashBalances(db).get(bank)!);
        const start = held();
        must(addEntry(db, { id, trade: { fundingAccountId: bank } } as never));
        assert.equal(held(), start + BigInt(amount), 'the bank paid for it');
        const undone = must(undoBookBatch(db, batchId!));
        assert.deepEqual(undone.kept, []);
        assert.deepEqual(changes(before, look(db)).filter((x) => !x.startsWith('+ import_batches')), []);
        assert.equal(held(), start);
      } finally {
        db.close();
      }
    });
  step('a corrected CSV row is still removed with its batch', () => {
    const db = open(join(home, 'edits-csv.sqlite'));
    try {
      initDatabase(db, { base: 'TWD' });
      const bank = must(saveAccount(db, { name: 'CSV bank', currency: 'TWD', assetClass: 'cash', initialBalance: '0' })).id!;
      const before = look(db);
      const m = { ...DEFAULT_MAPPING, accountId: bank, memoCol: 2 };
      const r = must(commitImport(db, planImport(db, Buffer.from('date,amount,memo\n2026-02-01,-10,a\n2026-02-02,-20,b\n2026-02-03,30,c\n'), m), m));
      const ids = (db.prepare('SELECT id FROM transactions WHERE import_batch = ? ORDER BY id').all(r.batchId!) as Array<{ id: number }>).map((x) => x.id);
      must(addEntry(db, { id: ids[1]!, date: '2026-02-02', type: 'expense', accountId: bank, amount: '25', comment: 'corrected' } as never));
      assert.equal(must(undoBatch(db, r.batchId!)).removed, 3);
      assert.deepEqual(changes(before, look(db)).filter((x) => !x.startsWith('+ import_batches')), []);
    } finally {
      db.close();
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = process.env.FENHAO_EDITS_HOME;
  if (home) {
    let problems = 0;
    await checkEdits(home, (what) => {
      problems++;
      console.error(`  ✗ ${what}`);
    });
    if (problems) console.log(`\n${problems} problem(s)`);
    process.exitCode = problems ? 1 : 0;
  } else {
    // The home has to be set before src/ is loaded, so the check runs in a child.
    const dir = mkdtempSync(join(tmpdir(), 'fenhao-edits-'));
    const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: dir, FENHAO_EDITS_HOME: dir, FENHAO_OFFLINE: '1' };
    delete env.LEDGER_DB;
    process.exitCode = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], { cwd: APP, env, stdio: 'inherit' }).status ?? 1;
    rmSync(dir, { recursive: true, force: true });
  }
}
