/**
 * An AceMoney file imported again after something was deleted here
 * (src/import-ledger.ts, deleteEntry in src/entry.ts).
 *
 * What was deleted stays deleted and the rest stays as it is: also an entry that
 * was edited here first, a trade given a cash leg here and deleted by either
 * side, and what an agent deleted, until that is undone. That goes by a uid which
 * nothing else has. Where the uid of an entry or a schedule that was changed here
 * is missing, that of all templates, or another one's too, the file is refused,
 * whether something moved in it or not. The numbers in the file move with every
 * entry that comes or goes there, and what is here keeps the one it has
 * (src/import-numbers.ts). Each step has a ledger of its own and
 * imports the file two more times, for what one import leaves behind is what the
 * next one finds. After each of them every column of every table is what it was
 * (ledger-diff.ts), and the balances and the units held are those worked out by
 * hand. The refusals are read in both UI languages.
 *
 *   npx tsx scripts/check-reimport.ts     alone, in a temporary home
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveAccount } from '../src/accounts.js';
import { applyCorrections } from '../src/corrections.js';
import { LEGACY_DB, open, setMeta } from '../src/db.js';
import * as D from '../src/decimal.js';
import { addEntry, createCategory, deleteEntry, deleteKey } from '../src/entry.js';
import { importLedger } from '../src/import-ledger.js';
import { initDatabase } from '../src/init.js';
import { proposeDelete, proposeEdit } from '../src/mcp/changes.js';
import { confirmDraft, proposeBillPost, undoAgentBatch } from '../src/mcp/drafts.js';
import { MIGRATIONS, SCHEMA_VERSION, userVersion } from '../src/migrations.js';
import { cashBalances, shareCounts } from '../src/networth.js';
import { heldCost } from '../src/performance.js';
import { deleteBill, postBill, saveBill, skipBill, ZERO_UID } from '../src/recurring.js';
import { withLocale, type Locale } from '../src/i18n/index.js';
import { newEntryPage } from '../src/web/pages3.js';
import { recurringEditPage, recurringPage } from '../src/web/pages4.js';
import { changeFile, importChanges, legacyBook } from './legacy-fixture.js';
import { changes, look } from './ledger-diff.js';
import { AGENT, agent, draftOf, must, onlyChanges, refused, said, type Line, type Row } from './posting-ledger.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function checkReimport(home: string, fail: (what: string) => void): Promise<void> {
  console.log('\n▸ an AceMoney file imported again');
  let problems = 0;
  // One after the other: there is one place for the file.
  for (const l of ['zh-TW', 'en'] as const) {
    const dir = join(home, `reimport-${l}`);
    mkdirSync(dir, { recursive: true });
    await withLocale(l, () =>
      reimport(dir, l, (what) => {
        problems++;
        fail(`import again: [${l}] ${what}`);
      }),
    );
  }
  if (problems) return;
  console.log('  ✓ what was deleted here stays deleted, edited before or not, by either row of a funded trade, by a page or an agent, whose undo brings back the whole of it; twice over, with the rest of the ledger as it was');
  console.log('  ✓ what is here keeps its number, whatever the file gives it; what is new gets one that is free, never one that an agent can bring back, and has its own category, tags, units and template with it');
  console.log('  ✓ an entry or a schedule changed here whose uid is missing, is that of all templates or is another one\'s too: the file is refused, unchanged or not, twice, and nothing is written; what was not changed here needs none');
  console.log('  ✓ what it costs to change one without a uid is said before, on the pages and to an agent; untouched it is deleted in AceMoney, and once edited it can be deleted here; the import itself takes none of them over');
  console.log('  ✓ an entry of the file is known as that under any number, a file with one under a number of the app\'s is refused, or with a schedule that has such a number and no uid, and a payout recorded here that an older version marked is not the file\'s');
  console.log('  ✓ a schedule with a tag can be edited, keeps the tag through that and two imports, and loses it only when it is deleted');
  console.log('  ✓ two deletions of one uid, of entries or of an entry and a schedule, in either order: undoing the one leaves the record of the other, and the file is refused; journals and records from before are kept as they were');
  console.log('  ✓ a buy and a sale of one day stay in the order that they have in AceMoney, and what is held keeps its cost, with one of them edited here, new, or turned round by an older version; a file that does not say which was first is refused, and so is one for which no number is left');
  console.log('  ✓ an agent\'s deletion or move of such a trade, undone after an import: back in its place with the cost as before, or refused with nothing changed where another one has moved past it, is new or has no uid');
}

type Book = ReturnType<typeof openBook>;

/** The balance of the bank, that of the investment account, and the units held there. */
type Standing = [bank: string, invested: string, units: string];

/** The file of legacy-fixture.ts, and one more lunch, whose category is written after those of the entries that go. */
function openBook(path: string) {
  const { db, importAgain, done } = legacyBook(path);
  changeFile(LEGACY_DB, "INSERT INTO transactions VALUES (71, 't71', '2026-02-05', 'expense', -3000, NULL, 'another lunch', 1, 'cleared', NULL, NULL, 1, NULL, NULL)");
  importAgain();
  const by = (uid: string) => db.prepare('SELECT * FROM transactions WHERE uid = ?').get(uid) as Row | undefined;
  const standing = (): Standing => {
    const cash = cashBalances(db);
    return [D.toString(cash.get(1)!, 2), D.toString(cash.get(2)!, 2), D.toString(shareCounts(db).get(2)?.get(1) ?? D.ZERO, 0)];
  };
  /** The file two more times: the ledger stays as it is, and this is on it. */
  const twice = (want: Standing) => {
    const before = look(db);
    assert.deepEqual(standing(), want);
    for (const which of ['the first import', 'the second import']) {
      importAgain();
      assert.deepEqual(importChanges(before, look(db)), [], which);
      assert.deepEqual(standing(), want, which);
    }
  };
  /** The entries of the file under other numbers, as tools/convert.py gives them when some were added or deleted before them. */
  const renumber = (to: Record<number, number>) => {
    const now = (col: string) => `CASE ${col} ${Object.entries(to).map(([a, b]) => `WHEN ${a} THEN ${b}`).join(' ')} ELSE ${col} END`;
    changeFile(
      LEGACY_DB,
      `CREATE TEMP TABLE moved AS SELECT * FROM transactions; UPDATE moved SET id = ${now('id')}; DELETE FROM transactions; INSERT INTO transactions SELECT * FROM moved;
       UPDATE transaction_tags SET transaction_id = ${now('transaction_id')}; UPDATE investment_transactions SET transaction_id = ${now('transaction_id')};`,
    );
  };
  /** As if the file, as it is now, were the first that this ledger imports: every entry has the number of the file. */
  const asFirst = () => {
    for (const t of ['trades', 'transaction_tags', 'transaction_splits', 'transactions', 'bills']) db.prepare(`DELETE FROM ${t}`).run();
    importAgain();
  };
  /** Another memo, as an edit form sends it. */
  const edit = (uid: string) => must(addEntry(db, { id: by(uid)!.id, comment: 'edited here' } as never));
  /** What the ledger loses with these entries: every row that is theirs. */
  const gone = (ids: number[]): Line[] => [...look(db)].filter(([k, r]) => ids.includes((k.startsWith('transactions ') ? r.id : r.transaction_id) as number)).map(([k]) => `- ${k}`);
  return { db, done, importAgain, by, standing, twice, renumber, asFirst, edit, gone, only: onlyChanges(db) };
}

const AS_IMPORTED: Standing = ['-1100.00', '-100.51', '10'];
const warnings = (p: { data: unknown }): string[] => (p.data as { warnings: string[] }).warnings;
/** The two ways to delete something. An agent says beforehand whether the file has it, and that nothing says so any more. */
const DELETE: Record<string, (b: Book, id: number, imported?: boolean | 'without a uid') => number | null> = {
  'on a page': ({ db }, id) => (must(deleteEntry(db, id, { key: deleteKey(db, id)! })), null),
  'by an agent': ({ db }, id, imported = true) => {
    const p = proposeDelete(db, AGENT, { id });
    const says = [/^imported entry: the uid goes to deleted_imports/, /^imported entry without a uid of its own, edited here before: /].map((w) => warnings(p).filter((x) => w.test(x)).length);
    assert.deepEqual(says, [imported === true ? 1 : 0, imported === 'without a uid' ? 1 : 0], warnings(p).join('\n'));
    return confirmed(db, p);
  },
};
const confirmed = (db: Book['db'], p: { data: unknown }): number => (confirmDraft(db, AGENT, draftOf(p), { allow_history_change: true }).data as { batch_id: number }).batch_id;

async function reimport(home: string, l: Locale, fail: (what: string) => void): Promise<void> {
  let books = 0;
  const step = async (what: string, fn: (b: Book) => unknown): Promise<void> => {
    let b: Book | undefined;
    try {
      b = openBook(join(home, `${++books}.sqlite`));
      await fn(b);
    } catch (e) {
      fail(`${what}: ${(e instanceof Error ? e.message : String(e)).slice(0, 1500)}`);
    } finally {
      b?.done();
    }
  };

  // ---------------------------------------------------------------- deleted here
  /** Deleted this way, `ids` are gone, the file's entry is remembered as it was, and it stays so. An agent's undo brings back what there was. */
  const deleted = async (b: Book, way: string, id: number, ids: number[], uid: string, left: Standing) => {
    const { db } = b;
    const before = look(db);
    const { account_id, date, amount, comment } = b.by(uid)!;
    const batch = await b.only([...b.gone(ids), new RegExp(`^\\+ deleted_imports \\d+ .*"uid":"${uid}"`), ...(way === 'by an agent' ? [/^\+ import_batches /] : [])], () => DELETE[way]!(b, id));
    const remembered = () => db.prepare('SELECT uid, account, date, amount, note FROM deleted_imports').all();
    assert.deepEqual(remembered(), [{ uid, account: ['Example Bank', 'Example Share'][account_id - 1], date, amount, note: comment }]);
    b.twice(left);
    if (batch === null) return;
    undoAgentBatch(db, AGENT, batch);
    assert.deepEqual(importChanges(before, look(db)).filter((x) => !x.startsWith('+ import_batches ')), [], 'the undo');
    b.importAgain();
    assert.deepEqual([importChanges(before, look(db)).filter((x) => !x.startsWith('+ import_batches ')), remembered()], [[], []], 'an import after the undo');
  };
  interface Entry { uid: string; left: Standing; file?: string }
  const ENTRIES: Record<string, Entry> = {
    'a tagged entry': { uid: 't31', left: ['-100.00', '-100.51', '10'] },
    'a tagged trade': { uid: 't41', left: ['-1100.00', '0.00', '0'] },
    'a trade without a tag': { uid: 't41', left: ['-1100.00', '0.00', '0'], file: 'DELETE FROM transaction_tags WHERE transaction_id = 41' },
    'an entry with neither': { uid: 't51', left: ['-1030.00', '-100.51', '10'] },
  };
  for (const [what, { uid, left, file }] of Object.entries(ENTRIES))
    for (const edited of [false, true])
      for (const way of Object.keys(DELETE))
        await step(`${what}${edited ? ', edited here' : ''}, deleted ${way}`, async (b) => {
          if (file) changeFile(LEGACY_DB, file);
          b.importAgain();
          if (edited) b.edit(uid);
          b.twice(AS_IMPORTED);
          const { id } = b.by(uid)!;
          await deleted(b, way, id, [id], uid, left);
        });
  /** The account holds shares, and the bank paid for the buy: a cash leg that the file has not. */
  const fund = (b: Book): [trade: number, cash: number] => {
    must(saveAccount(b.db, { id: 2, name: 'Example Share', currency: 'TWD', assetClass: 'equity', confirmOpeningChange: true }));
    // The security takes the class of its account.
    b.importAgain();
    const trade = b.by('t41')!.id;
    must(addEntry(b.db, { id: trade, trade: { fundingAccountId: 1 } } as never));
    b.twice(['-1200.51', '0.00', '10']);
    return [trade, b.db.prepare('SELECT id FROM transactions WHERE pair_id = ? AND id <> ?').pluck().get(trade, trade) as number];
  };
  for (const side of ['the trade', 'its cash leg'] as const)
    for (const way of Object.keys(DELETE))
      await step(`a trade given a cash leg here, deleted ${way} by ${side}`, async (b) => {
        const rows = fund(b);
        await deleted(b, way, rows[side === 'the trade' ? 0 : 1], rows, 't41', ENTRIES['a tagged trade']!.left);
      });
  // `npm run seed` gives distributions without a category one, right after the import: that is an edit of the file's entry, and nothing to do with the file where it was recorded here.
  for (const older of [false, true])
    for (const way of Object.keys(DELETE))
      await step(`distributions that were given a category${older ? ' by an older version' : ''}, deleted ${way}`, async (b) => {
        const { db } = b;
        must(saveAccount(db, { id: 1, name: 'Example Bank', currency: 'TWD', assetClass: 'cash', confirmOpeningChange: true }));
        changeFile(LEGACY_DB, "INSERT INTO transactions VALUES (81, 't81', '2026-02-06', 'income', 2500, NULL, 'as imported', 1, 'cleared', NULL, NULL, NULL, NULL, NULL); INSERT INTO investment_transactions VALUES (81, 7, 'dividend', '0', '0', '0', NULL)");
        b.importAgain();
        const here = must(addEntry(db, { date: '2026-02-07', type: 'income', accountId: 1, amount: '30', trade: { tradeType: 'dividend', securityId: 1 } })).id!;
        await b.only(['transactions 81 origin: "acemoney" -> "app"', 'transactions 81 adopted: 0 -> 1', /^\+ transaction_splits /, /^\+ transaction_splits /], () => applyCorrections(db));
        // It was marked like the file's own.
        if (older) db.prepare('UPDATE transactions SET adopted = 1 WHERE id = ?').run(here);
        b.twice(['-1045.00', '-100.51', '10']);
        await b.only([...b.gone([here]), ...(way === 'by an agent' ? [/^\+ import_batches /] : [])], () => DELETE[way]!(b, here, false));
        b.twice(['-1075.00', '-100.51', '10']);
        await deleted(b, way, 81, [81], 't81', AS_IMPORTED);
      });
  await step('edited and then deleted by an agent, and both undone', (b) => {
    const before = look(b.db);
    const id = b.by('t31')!.id;
    const edit = confirmed(b.db, proposeEdit(b.db, AGENT, { id, memo: 'edited here' }));
    const gone = DELETE['by an agent']!(b, id)!;
    b.twice(ENTRIES['a tagged entry']!.left);
    for (const batch of [gone, edit]) undoAgentBatch(b.db, AGENT, batch);
    assert.deepEqual(importChanges(before, look(b.db)).filter((x) => !x.startsWith('+ import_batches ')), []);
    b.twice(AS_IMPORTED);
  });
  /** The journal of an agent's deletion as it was before each deletion had a record of its own: it names the uid. */
  const byItsUid = ({ db }: Book, batch: number, uids: string[]) =>
    assert.equal(db.prepare("UPDATE import_batches SET mapping = json_set(mapping, '$.journal.deleted_imports', json(?)) WHERE id = ?").run(JSON.stringify(uids), batch).changes, 1);
  await step('a deletion that was remembered before is not forgotten with the undo', async (b) => {
    b.edit('t41');
    b.db.prepare("INSERT INTO deleted_imports (uid, deleted_at) VALUES ('t41', '2026-01-01T00:00:00.000Z')").run();
    const before = look(b.db);
    undoAgentBatch(b.db, AGENT, DELETE['by an agent']!(b, b.by('t41')!.id)!);
    assert.deepEqual(changes(before, look(b.db)).filter((x) => !x.startsWith('+ import_batches ')), []);
    b.twice(AS_IMPORTED);
  });
  await step('an agent\'s deletion from before every one had a record of its own, undone', (b) => {
    const { db } = b;
    const records = () => db.prepare('SELECT uid, note FROM deleted_imports ORDER BY id').all();
    const before = look(db);
    const [lunch, share] = ['t31', 't41'].map((uid) => DELETE['by an agent']!(b, b.by(uid)!.id)!) as [number, number];
    byItsUid(b, lunch, ['t31']);
    // That version wrote none when the uid had one already.
    byItsUid(b, share, []);
    // Another one with that uid since. Its record is not that of the journal.
    db.prepare("INSERT INTO deleted_imports (uid, deleted_at, note) VALUES ('t31', '2026-03-01T00:00:00.000Z', 'later')").run();
    undoAgentBatch(db, AGENT, lunch);
    assert.deepEqual(records(), [{ uid: 't41', note: 'as imported' }, { uid: 't31', note: 'later' }]);
    undoAgentBatch(db, AGENT, share);
    assert.deepEqual(records(), [{ uid: 't41', note: 'as imported' }, { uid: 't31', note: 'later' }]);
    assert.deepEqual(changes(before, look(db)).filter((x) => !/^\+ (import_batches|deleted_imports) /.test(x)), []);
  });

  // ---------------------------------------------------------------- schedules whose template has a tag
  const TAGGED = 'INSERT INTO transaction_tags VALUES (21, 1), (22, 1)';
  const tags = (b: Book, id: number) => b.db.prepare('SELECT tag_id FROM transaction_tags WHERE transaction_id = ?').pluck().all(id);
  const schedules = (b: Book) => b.db.prepare('SELECT bill_id FROM transactions WHERE bill_id IS NOT NULL ORDER BY 1').pluck().all();
  await step('a schedule with a tag, deleted', (b) => {
    changeFile(LEGACY_DB, TAGGED);
    b.importAgain();
    must(deleteBill(b.db, 11));
    b.twice(AS_IMPORTED);
    assert.deepEqual([tags(b, 21), tags(b, 22)], [[], [1]]);
    // By its own uid: all templates of a file have one between them.
    assert.deepEqual(b.db.prepare('SELECT uid FROM deleted_imports').pluck().all(), ['b11']);
  });
  await step('a schedule with a tag, posted', (b) => {
    changeFile(LEGACY_DB, TAGGED);
    b.importAgain();
    must(postBill(b.db, 11));
    // It is the app's now, which the import writes down.
    b.importAgain();
    b.twice(['-2200.00', '-100.51', '10']);
    assert.deepEqual([tags(b, 21), tags(b, 22)], [[1], [1]]);
  });

  await step('a schedule with a tag, edited, and then deleted', async (b) => {
    const { db } = b;
    // AceMoney schedules trades too; the template has one. Nor does the form show that.
    changeFile(LEGACY_DB, `${TAGGED}; INSERT INTO investment_transactions VALUES (21, 7, 'buy', '1', '11', '0', NULL)`);
    b.importAgain();
    b.importAgain();
    const form = { id: 11, type: 'expense', accountId: 1, amount: '1300', categoryId: 1, comment: 'schedule 11', nextDate: '2030-11-20', frequency: 'monthly', automatic: true, numberOfPayments: 5 } as const;
    const why = l === 'en' ? /^An account, security, category or payee used here no longer exists/ : /已經不存在，這次沒有存檔/;
    refused(await b.only([], () => said(saveBill(db, { ...form, categoryId: 999 }))), why, 'a category that is gone');
    await b.only(
      ['bills 11 next_date: "2030-11-01" -> "2030-11-20"', 'bills 11 number_of_payments: null -> 5', 'transactions 21 date: "2030-11-01" -> "2030-11-20"', 'transactions 21 amount: -110000 -> -130000',
        `transactions 21 uid: "${ZERO_UID}" -> null`, 'transactions 21 state: null -> "uncleared"', 'transactions 21 origin: "acemoney" -> "app"', /^- transaction_splits /, /^\+ transaction_splits .*"transaction_id":21,"category_id":1,"amount":-130000/],
      () => must(saveBill(db, form)),
    );
    b.importAgain();
    b.twice(AS_IMPORTED);
    assert.deepEqual([tags(b, 21), tags(b, 22), schedules(b)], [[1], [1], [11, 12, 13, 14]]);
    // As an expense, a transfer and back: every column is what the form says.
    const payeeId = Number(db.prepare("INSERT INTO payees (name) VALUES ('Example Payee')").run().lastInsertRowid);
    must(saveBill(db, { ...form, type: 'transfer', toAccountId: 3, categoryId: null, comment: '', payeeId }));
    const template = () => db.prepare('SELECT type, amount, transfer_amount, comment, account_id, state, to_account_id, to_state, payee_id, bill_id FROM transactions WHERE id = 21').get();
    assert.deepEqual(template(), { type: 'transfer', amount: 130000, transfer_amount: 130000, comment: null, account_id: 1, state: 'uncleared', to_account_id: 3, to_state: 'uncleared', payee_id: payeeId, bill_id: 11 });
    must(saveBill(db, { ...form, accountId: 2 }));
    assert.deepEqual(template(), { type: 'expense', amount: -130000, transfer_amount: null, comment: 'schedule 11', account_id: 2, state: 'uncleared', to_account_id: null, to_state: null, payee_id: null, bill_id: 11 });
    b.twice(AS_IMPORTED);
    assert.deepEqual([tags(b, 21), tags(b, 22)], [[1], [1]]);
    must(deleteBill(db, 11));
    b.twice(AS_IMPORTED);
    assert.deepEqual([tags(b, 21), tags(b, 22), schedules(b), db.prepare('SELECT 1 FROM trades WHERE transaction_id = 21').get()], [[], [1], [12, 13, 14], undefined]);
  });

  // ---------------------------------------------------------------- the entries have other numbers in the file
  // What is here keeps its number, whatever the file gives it.
  await step('entries under other numbers, one of them deleted here', (b) => {
    must(deleteEntry(b.db, b.by('t31')!.id));
    b.renumber({ 31: 41, 41: 51, 51: 61 });
    b.twice(ENTRIES['a tagged entry']!.left);
  });
  await step('a trade deleted here, under the number of an entry that was edited', (b) => {
    // Its tag and its units are not that one's.
    must(deleteEntry(b.db, b.by('t41')!.id));
    b.edit('t51');
    b.renumber({ 41: 51, 51: 41 });
    b.twice(ENTRIES['a tagged trade']!.left);
  });
  await step('a tagged trade, edited here, keeps what it has', (b) => {
    b.edit('t41');
    b.twice(AS_IMPORTED);
  });
  const says = (zh: string, en: string) => new RegExp(l === 'en' ? `^${en}[^\\u3400-\\u9fff]*$` : `^${zh}`);
  /** Refused with the reason, both times, and nothing is changed. */
  const refuses = (b: Book, why: RegExp) => {
    const before = look(b.db);
    for (const which of ['the first import', 'the second import']) {
      assert.throws(b.importAgain, (e: Error) => why.test(e.message) || assert.fail(`${which}: ${e.message}`), `${which} was accepted`);
      assert.deepEqual(changes(before, look(b.db)), [], which);
    }
  };
  const POSTED: Standing = ['-2200.00', '-100.51', '10'];
  const MOVED: Record<string, [change: (b: Book) => unknown, to: Record<number, number>, standing: Standing]> = {
    'of an entry that was edited here': [(b) => b.edit('t51'), { 31: 51, 51: 31 }, AS_IMPORTED],
    'of a trade that was edited here': [(b) => b.edit('t41'), { 41: 40, 51: 41 }, AS_IMPORTED],
    'of a schedule that was posted here': [(b) => must(postBill(b.db, 11)), { 21: 51, 51: 21 }, POSTED],
  };
  for (const [whose, [change, to, standing]] of Object.entries(MOVED))
    await step(`an entry has got the number ${whose}`, (b) => {
      change(b);
      b.importAgain();
      b.renumber(to);
      b.twice(standing);
    });
  /** The file once more: this is all that it changes, and the next time nothing. */
  const brings = (b: Book, want: RegExp[], standing: Standing) => {
    const before = look(b.db);
    b.importAgain();
    const got = importChanges(before, look(b.db));
    assert.deepEqual([want.filter((w) => got.filter((g) => w.test(g)).length !== 1), got.length], [[], want.length], got.join('\n'));
    b.twice(standing);
  };
  /** An entry added in AceMoney, with a category and a tag, and one with units, under this number in the file. */
  const ADD = {
    lunch: (n: number) => `INSERT INTO transactions VALUES (${n}, 'new', '2026-02-10', 'expense', -900, NULL, 'a new one', 1, 'cleared', NULL, NULL, 1, NULL, NULL); INSERT INTO transaction_tags VALUES (${n}, 1)`,
    trade: (n: number, type = 'buy', date = '2026-02-10') =>
      `INSERT INTO transactions VALUES (${n}, 'new', '${date}', '${type === 'buy' ? 'expense' : 'income'}', ${type === 'buy' ? -6000 : 6000}, NULL, 'a new one', 2, 'cleared', NULL, NULL, NULL, NULL, NULL); INSERT INTO investment_transactions VALUES (${n}, 7, '${type}', '5', '12', '0', NULL)`,
  };
  /** The rows of the two, under the number they get here. */
  const ROWS = {
    lunch: (n: number) => [new RegExp(`^\\+ transactions ${n} .*"uid":"new"`), new RegExp(`^\\+ transaction_tags ${n}/1 `), new RegExp(`^\\+ split .*"transaction_id":${n},"category_id":1,"amount":-900`)],
    trade: (n: number) => [new RegExp(`^\\+ transactions ${n} .*"uid":"new"`), new RegExp(`^\\+ trades ${n} .*"security_id":1,"type":"buy","quantity":"5","price":"12"`)],
  };
  for (const [what, standing] of [['lunch', ['-1109.00', '-100.51', '10']], ['trade', ['-1100.00', '-160.51', '15']]] as Array<['lunch' | 'trade', Standing]>) {
    await step(`a new ${what} in the file under a number that is free`, (b) => {
      changeFile(LEGACY_DB, ADD[what](33));
      brings(b, ROWS[what](33), standing);
    });
    await step(`a new ${what} in the file, and those after it have moved, one of them edited here`, (b) => {
      b.edit('t51');
      b.renumber({ 51: 52 });
      changeFile(LEGACY_DB, ADD[what](51));
      // The next one after all that there are.
      brings(b, ROWS[what](72), standing);
    });
    await step(`a new ${what} in the file, and those after it have moved, none of them changed here`, (b) => {
      b.renumber({ 51: 71, 71: 72 });
      changeFile(LEGACY_DB, ADD[what](51));
      brings(b, ROWS[what](72), standing);
    });
    // What an agent deleted can come back, so its number is not given to another one. What was deleted on a page cannot.
    for (const way of Object.keys(DELETE))
      await step(`a new ${what} in the file under the number of an entry deleted ${way}`, (b) => {
        const batch = DELETE[way]!(b, 51);
        b.renumber({ 51: 52 });
        changeFile(LEGACY_DB, ADD[what](51));
        const [bank, ...rest] = standing;
        const without: Standing = [D.toString(D.parse(bank) + D.parse('70'), 2), ...rest];
        brings(b, ROWS[what](batch === null ? 51 : 72), without);
        if (batch === null) return;
        undoAgentBatch(b.db, AGENT, batch);
        assert.equal(b.by('t51')!.id, 51);
        b.twice(standing);
      });
  }
  await step('a new schedule in the file, and the templates after it have moved, one of them of a schedule posted here', (b) => {
    must(postBill(b.db, 11));
    b.importAgain();
    b.renumber({ 21: 22, 22: 23, 23: 24, 24: 25 });
    changeFile(LEGACY_DB, `INSERT INTO bills VALUES (10, 'b10', '2030-10-10', 'weekly', 1, 7); INSERT INTO transactions VALUES (21, '${ZERO_UID}', '2030-10-10', 'expense', -900, NULL, 'a new one', 1, NULL, NULL, NULL, 1, NULL, 10); INSERT INTO transaction_tags VALUES (21, 1)`);
    brings(b, [/^\+ bills 10 .*"uid":"b10","next_date":"2030-10-10","frequency":"weekly","automatic":1,"number_of_payments":7/, /^\+ transactions 72 .*"amount":-900,.*"bill_id":10,/, /^\+ transaction_tags 72\/1 /, /^\+ split .*"transaction_id":72,"category_id":1,"amount":-900/], POSTED);
  });
  await step('the schedules have other numbers in the file, and one of them another amount', (b) => {
    changeFile(LEGACY_DB, 'UPDATE bills SET id = -id - 1; UPDATE bills SET id = -id; UPDATE transactions SET bill_id = bill_id + 1 WHERE bill_id IS NOT NULL; UPDATE transactions SET amount = -700 WHERE id = 22');
    brings(b, [/^transactions 22 amount: -120000 -> -700$/, /^- split .*"transaction_id":22,/, /^\+ split .*"transaction_id":22,"category_id":1,"amount":-700/], AS_IMPORTED);
  });
  await step('entries in a category that was made here before the file had it', (b) => {
    const { id } = must(createCategory(b.db, 'Pastime:Cinema'));
    const film = (n: number, uid: string) => `INSERT INTO transactions VALUES (${n}, ${uid}, '2026-02-06', 'expense', -3000, NULL, 'as imported', 1, 'cleared', NULL, NULL, 5, NULL, NULL)`;
    changeFile(LEGACY_DB, `INSERT INTO categories VALUES (4, 'c4', 'Pastime', 'Pastime', NULL, NULL), (5, 'c5', 'Cinema', 'Pastime:Cinema', 4, NULL); ${film(81, "'t81'")}; ${film(82, 'NULL')}`);
    brings(b, [81, 82].flatMap((n) => [new RegExp(`^\\+ transactions ${n} `), new RegExp(`^\\+ split .*"transaction_id":${n},"category_id":${id},"amount":-3000`)]), ['-1160.00', '-100.51', '10']);
    b.renumber({ 81: 82, 82: 83 });
    b.twice(['-1160.00', '-100.51', '10']);
  });
  await step('schedules and entries taken out of the file, and those after them have moved, some of them changed here', (b) => {
    must(postBill(b.db, 13));
    b.edit('t51');
    b.importAgain();
    changeFile(LEGACY_DB, 'DELETE FROM transactions WHERE id IN (22, 31); DELETE FROM transaction_tags WHERE transaction_id = 31; DELETE FROM bills WHERE id = 12');
    b.renumber({ 23: 22, 24: 23, 41: 31, 51: 41, 71: 51 });
    brings(b, [/^- bills 12$/, /^- transactions 22$/, /^- transactions 31$/, /^- transaction_tags 31\/1$/, /^- split .*"transaction_id":22,/, /^- split .*"transaction_id":31,/], ['-1400.00', '-100.51', '10']);
  });

  // ---------------------------------------------------------------- which of a day's trades came first
  /** A sale of five on the day of the buy of ten: at its average, half of the 100.50 is left. Before the buy it would leave all of it. */
  const SOLD = "INSERT INTO transactions VALUES (42, 't42', '2026-02-02', 'income', 6000, NULL, 'as imported', 2, 'cleared', NULL, NULL, NULL, NULL, NULL); INSERT INTO investment_transactions VALUES (42, 7, 'sell', '5', '12', '0', NULL)";
  const cost = (b: Book, account = 2) => D.toString(heldCost(b.db).get(account)!.cost, 2);
  /** `there`: the file still has the one that was edited here, but not as it is here. */
  const unknown = (n: number, k: number, there: boolean) =>
    says(
      `檔案裡的第 ${n} 筆和這裡的第 ${k} 筆，是同一天（2026-02-0[23]）.*${there ? '和檔案裡的不一樣' : '檔案裡已經沒有它'}，看不出哪一筆在前，所以什麼都沒有匯入。`,
      `Entry ${n} of the file and entry ${k} here are trades .* the same day \\(2026-02-0[23]\\), .* ${there ? 'has another date, account or investment in the file' : 'is not in the file any more'}, so there is no telling which was first, and nothing was imported\\.`,
    );
  interface Day {
    /** Which one is edited here. */
    edited?: string;
    /** What the file is like at first, besides the sale, and what becomes of it. */
    file?: string;
    then?: string;
    to?: Record<number, number>;
    /** Refused, for these two: the one in the file and the one here, which the file has no more. */
    no?: [number, number];
    /** What is on the ledger and what the rest has cost, and that after `then`, where it is not the same. */
    was?: [Standing, cost: string];
    is?: [Standing, cost: string];
  }
  const HALF: Standing = ['-1100.00', '-40.51', '5'];
  const NO_UID = 'UPDATE transactions SET uid = NULL WHERE id = 42';
  const NO_BUY = 'DELETE FROM transactions WHERE id = 41';
  const NO_SALE = 'DELETE FROM investment_transactions WHERE transaction_id = 42; DELETE FROM transactions WHERE id = 42';
  const GIVEN = "UPDATE investment_transactions SET type = CASE transaction_id WHEN 41 THEN 'add_shares' ELSE 'remove_shares' END";
  /** A sale of five recorded here on that day. */
  const sell = (b: Book) => must(addEntry(b.db, { date: '2026-02-02', type: 'income', accountId: 2, amount: '60', trade: { tradeType: 'sell', securityId: 1, quantity: '5', price: '12' } } as never)).id!;
  /** Ten more, bought at 20 on the day before. */
  const EARLIER = "INSERT INTO transactions VALUES (32, 't32', '2026-02-01', 'expense', -20000, NULL, 'as imported', 2, 'cleared', NULL, NULL, NULL, NULL, NULL); INSERT INTO investment_transactions VALUES (32, 7, 'buy', '10', '20', '0', NULL)";
  const DAYS: Record<string, Day> = {
    'the buy was edited here, and the sale moves down past it': { edited: 't41', to: { 41: 39, 42: 40 } },
    'the sale was edited here, and the buy moves up past it': { edited: 't42', to: { 41: 43, 42: 44 } },
    'the buy was edited here, and they move the other way': { edited: 't41', to: { 41: 43, 42: 44 } },
    'the sale was edited here, and they move the other way': { edited: 't42', to: { 41: 39, 42: 40 } },
    'the sale has no uid, and moves down past the buy that was edited here': { edited: 't41', file: NO_UID, to: { 41: 39, 42: 40 } },
    'units given and taken without money': { edited: 't41', file: GIVEN, to: { 41: 39, 42: 40 }, was: [HALF, '0.00'] },
    // The buy is not in the file any more. They stood here in this order.
    'the buy was edited here and is gone from the file, where the sale moves down past it': { edited: 't41', then: NO_BUY, to: { 42: 40 } },
    'the buy was edited here and is gone from the file, where the sale moves up': { edited: 't41', then: NO_BUY, to: { 42: 43 } },
    'the sale has no uid, and the buy that was edited here is gone from the file': { edited: 't41', file: NO_UID, then: NO_BUY, to: { 42: 40 } },
    'the sale has the uid of another entry, and the buy that was edited here is gone from the file': { edited: 't41', file: "UPDATE transactions SET uid = 't51' WHERE id = 42", then: NO_BUY, to: { 42: 40 } },
    // Of these nothing says in which.
    'the sale is another one than before, and the buy that was edited here is gone from the file': { edited: 't41', then: `${NO_BUY}; UPDATE transactions SET uid = 'new' WHERE id = 42`, no: [42, 41] },
    'the sale has no uid and got another price, and the buy that was edited here is gone from the file': { edited: 't41', file: NO_UID, then: `${NO_BUY}; UPDATE investment_transactions SET price = '12.5' WHERE transaction_id = 42`, no: [42, 41] },
    // One is new, and the file says where it belongs.
    'the sale is another one than before': { edited: 't41', then: "UPDATE transactions SET uid = 'new' WHERE id = 42" },
    'the sale is another one than before, and moves down past the buy that was edited here': { edited: 't41', then: "UPDATE transactions SET uid = 'new' WHERE id = 42", to: { 41: 39, 42: 40 } },
    'the sale was edited here, and a new buy comes before it': { edited: 't42', then: ADD.trade(99, 'buy', '2026-02-02'), to: { 42: 43, 99: 42 }, is: [AS_IMPORTED, '107.00'] },
    'the sale was edited here, and a new buy comes after it': { edited: 't42', then: ADD.trade(99, 'buy', '2026-02-02'), to: { 99: 43 }, is: [AS_IMPORTED, '110.25'] },
    'the buy was edited here, and a new sale comes before it': { edited: 't41', file: EARLIER, then: ADD.trade(99, 'sell', '2026-02-02'), to: { 41: 42, 42: 43, 99: 41 }, was: [['-1100.00', '-240.51', '15'], '225.38'], is: [['-1100.00', '-180.51', '10'], '133.67'] },
    'the buy was edited here, and a new sale comes after it': { edited: 't41', file: EARLIER, then: ADD.trade(99, 'sell', '2026-02-02'), to: { 42: 43, 99: 42 }, was: [['-1100.00', '-240.51', '15'], '225.38'], is: [['-1100.00', '-180.51', '10'], '150.25'] },
    // Nobody changed any of them here: they are as the file has them.
    'they have changed places in AceMoney': { to: { 41: 42, 42: 41 }, is: [HALF, '100.50'] },
    'a new buy comes before the sale': { then: ADD.trade(99, 'buy', '2026-02-02'), to: { 42: 43, 99: 42 }, is: [AS_IMPORTED, '107.00'] },
    // The rest of these do not depend on what comes first.
    'two buys': { edited: 't41', file: "UPDATE investment_transactions SET type = 'buy' WHERE transaction_id = 42", to: { 41: 39, 42: 40 }, was: [['-1100.00', '-40.51', '15'], '160.50'] },
    'two buys, one of them another one than before, and that which was edited here is gone from the file': { edited: 't41', file: "UPDATE investment_transactions SET type = 'buy' WHERE transaction_id = 42", then: `${NO_BUY}; UPDATE transactions SET uid = 'new' WHERE id = 42`, was: [['-1100.00', '-40.51', '15'], '160.50'] },
    'a dividend, which moves down past the sale that was edited here': { edited: 't42', file: "INSERT INTO transactions VALUES (43, 't43', '2026-02-02', 'income', 100, NULL, 'as imported', 2, 'cleared', NULL, NULL, NULL, NULL, NULL); INSERT INTO investment_transactions VALUES (43, 7, 'dividend', '0', '0', '0', NULL)", to: { 41: 39, 42: 40, 43: 41 }, was: [['-1100.00', '-39.51', '5'], '50.25'] },
    'a sale on the next day': { edited: 't41', file: "UPDATE transactions SET date = '2026-02-03' WHERE id = 42", to: { 41: 39, 42: 40 } },
    'a sale in another account': { edited: 't41', file: 'UPDATE transactions SET account_id = 3 WHERE id = 42', to: { 41: 39, 42: 40 }, was: [AS_IMPORTED, '100.50'] },
    'a new sale in another account, and the buy that was edited here is gone from the file': { edited: 't41', file: 'UPDATE transactions SET account_id = 3 WHERE id = 42', then: `${NO_BUY}; UPDATE transactions SET uid = 'new' WHERE id = 42`, was: [AS_IMPORTED, '100.50'] },
    'a new dividend, and the sale that was edited here is gone from the file': { edited: 't42', then: `${NO_SALE}; ${ADD.trade(43, 'dividend', '2026-02-02')}`, is: [['-1100.00', '19.49', '5'], '50.25'] },
  };
  for (const [what, day] of Object.entries(DAYS))
    await step(`a buy and a sale on one day: ${what}`, (b) => {
      changeFile(LEGACY_DB, `${SOLD}; ${day.file ?? ''}`);
      b.importAgain();
      const was = day.was ?? [HALF, '50.25'], is = day.is ?? was;
      if (day.edited) b.edit(day.edited);
      b.twice(was[0]);
      assert.equal(cost(b), was[1]);
      if (day.then) changeFile(LEGACY_DB, day.then);
      if (day.to) b.renumber(day.to);
      if (day.no) {
        refuses(b, unknown(...day.no, false));
        // Its way out is in the message too: the buy is deleted here as well, and entered in AceMoney once more.
        must(deleteEntry(b.db, day.no[1]));
        b.importAgain();
        b.twice(['-1100.00', '60.00', '-5']);
        changeFile(LEGACY_DB, "INSERT INTO transactions VALUES (40, 'again', '2026-02-02', 'expense', -10051, NULL, 'as imported', 2, 'cleared', NULL, NULL, NULL, NULL, NULL); INSERT INTO investment_transactions VALUES (40, 7, 'buy', '10', '10.05', '0', NULL)");
      }
      // Where nothing came or went but the numbers in the file, not one row is another one here.
      if (day.then || day.is) b.importAgain();
      b.twice(is[0]);
      assert.equal(cost(b), is[1]);
    });
  await step('a buy and a sale on one day that an older version turned round', (b) => {
    const { db } = b;
    changeFile(LEGACY_DB, SOLD);
    b.importAgain();
    b.edit('t41');
    b.renumber({ 41: 39, 42: 40 });
    // It wrote the sale under its number in the file, and the buy had kept its own.
    db.transaction(() => db.exec('PRAGMA defer_foreign_keys = ON; UPDATE transactions SET id = 40 WHERE id = 42; UPDATE trades SET transaction_id = 40 WHERE transaction_id = 42'))();
    assert.equal(cost(b), '100.50');
    b.importAgain();
    b.twice(HALF);
    assert.equal(cost(b), '50.25');
  });
  await step('a new buy before a sale that was edited here, and every number before that is in use', (b) => {
    changeFile(LEGACY_DB, SOLD);
    b.renumber({ 21: 1, 22: 2, 23: 3, 24: 4, 31: 5, 41: 6, 42: 7, 51: 8, 71: 9 });
    b.asFirst();
    b.edit('t42');
    b.renumber({ 7: 8, 8: 9, 9: 10 });
    changeFile(LEGACY_DB, ADD.trade(7, 'buy', '2026-02-02'));
    b.importAgain();
    // The lunch has another number now, and its category and its tag have gone with it.
    const numbers = () => b.db.prepare('SELECT uid, id FROM transactions WHERE bill_id IS NULL ORDER BY id').raw().all();
    assert.deepEqual(numbers(), [['t41', 5], ['new', 6], ['t42', 7], ['t51', 8], ['t71', 9], ['t31', 10]]);
    assert.deepEqual([tags(b, 10), tags(b, 5), b.db.prepare('SELECT transaction_id, category_id FROM transaction_splits WHERE transaction_id > 4 ORDER BY 1').raw().all()], [[1], [1], [[9, 1], [10, 1]]]);
    b.twice(AS_IMPORTED);
    assert.equal(cost(b), '107.00');
  });
  // Its way out is in the message too: what comes after it that day is recorded here once more.
  const noNumber = (n: number) => says(`檔案裡第 ${n} 筆分錄（2026-02-02）沒有編號可以用，所以什麼都沒有匯入。`, `Entry ${n} of the file \\(2026-02-02\\) can have no number here, so nothing was imported\\.`);
  await step('a new buy before a sale that was edited here, which has the first number of all', (b) => {
    changeFile(LEGACY_DB, SOLD);
    b.renumber({ 42: 1 });
    b.asFirst();
    b.edit('t42');
    b.renumber({ 1: 2 });
    changeFile(LEGACY_DB, ADD.trade(1, 'buy', '2026-02-02'));
    refuses(b, noNumber(1));
    must(deleteEntry(b.db, 1));
    sell(b);
    b.importAgain();
    b.twice(AS_IMPORTED);
    assert.equal(cost(b), '107.00');
  });
  await step('a new sale between a buy and a sale that were edited here, whose numbers follow each other', (b) => {
    changeFile(LEGACY_DB, `${SOLD}; ${EARLIER}`);
    b.importAgain();
    for (const uid of ['t41', 't42']) b.edit(uid);
    b.renumber({ 42: 43 });
    changeFile(LEGACY_DB, ADD.trade(42, 'sell', '2026-02-02'));
    refuses(b, noNumber(42));
    must(deleteEntry(b.db, 42));
    sell(b);
    b.importAgain();
    // Ten at 20 and ten at 10.05, less five of them twice.
    b.twice(['-1100.00', '-180.51', '10']);
    assert.equal(cost(b), '150.25');
  });
  // An agent took one of the two away and undoes that after another import: it comes back under its number.
  interface Undone {
    /** Which one (the uid is '' for a sale of five that is recorded here), and whether it was deleted or only moved to another day, or its memo changed. */
    uid: string;
    by: 'delete' | 'move' | 'memo';
    /** The file before that, besides the sale, and what becomes of it. */
    file?: string;
    then?: string;
    to?: Record<number, number>;
    /** Done here before the agent's change, before the file changes, and after that was imported. */
    before?: (b: Book) => number;
    here?: (b: Book) => unknown;
    after?: (b: Book) => unknown;
    /** No import in between. */
    still?: boolean;
    /** Refused, for this one that stands beside it. */
    no?: number;
    cost?: string;
    standing?: Standing;
  }
  /** A journal from before what stood beside was kept, a second after the import. */
  const older = ({ db }: Book) => {
    db.prepare("UPDATE meta SET value = strftime('%Y-%m-%dT%H:%M:%fZ', value, '-1 second') WHERE key = 'seeded_at'").run();
    assert.equal(db.prepare("UPDATE import_batches SET mapping = json_remove(mapping, '$.journal.beside', '$.journal.imported') WHERE json_extract(mapping, '$.journal.beside') IS NOT NULL").run().changes, 1);
  };
  const NEW_SALE = "UPDATE transactions SET uid = 'new' WHERE id = 42";
  const TWO_BUYS = ADD.trade(43, 'buy', '2026-02-02').replace("'new'", "'t43'");
  const UNDONE: Record<string, Undone> = {
    'the buy was deleted, and the sale moves down past it': { uid: 't41', by: 'delete', to: { 41: 39, 42: 40 } },
    'the buy was moved to another day, and the sale moves down past it': { uid: 't41', by: 'move', to: { 41: 39, 42: 40 } },
    'the sale was deleted, and the buy moves up past it': { uid: 't42', by: 'delete', to: { 41: 43, 42: 44 } },
    'the sale was moved to another day, and the buy moves up past it': { uid: 't42', by: 'move', to: { 41: 43, 42: 44 } },
    'the buy was deleted, and they move the other way': { uid: 't41', by: 'delete', to: { 41: 43, 42: 44 } },
    'the sale was deleted, and they move the other way': { uid: 't42', by: 'delete', to: { 41: 39, 42: 40 } },
    'the buy was deleted, and the file is as it was': { uid: 't41', by: 'delete' },
    'the buy was moved, and the file is as it was': { uid: 't41', by: 'move' },
    'the buy got another memo, and the file is as it was': { uid: 't41', by: 'memo' },
    'the buy got another memo, the sale has no uid, and the file is as it was': { uid: 't41', by: 'memo', file: NO_UID },
    'the buy was deleted, and the sale is another one than before': { uid: 't41', by: 'delete', then: NEW_SALE, no: 42 },
    'the buy was deleted, and the sale has no uid': { uid: 't41', by: 'delete', file: NO_UID, no: 42 },
    'the buy was deleted, the sale has no uid, and nothing was imported since': { uid: 't41', by: 'delete', file: NO_UID, still: true },
    // The two buys have changed places in the file, and with them the sale between them its side of each.
    'the sale was deleted, and the buys around it have changed places': { uid: 't42', by: 'delete', file: TWO_BUYS, to: { 41: 43, 43: 41 }, no: 41, cost: '110.25', standing: AS_IMPORTED },
    'the sale was deleted, and the buys around it have moved': { uid: 't42', by: 'delete', file: TWO_BUYS, to: { 41: 43, 42: 44, 43: 45 }, cost: '110.25', standing: AS_IMPORTED },
    'the buy was deleted by an older version': { uid: 't41', by: 'delete', here: older, no: 42 },
    'the buy was deleted by an older version, and nothing was imported since': { uid: 't41', by: 'delete', here: older, still: true },
    'the buy was deleted, and the sale was edited here before it moved': { uid: 't41', by: 'delete', here: (b) => b.edit('t42'), to: { 41: 39, 42: 40 } },
    'the buy was deleted, and the sale edited here after it moved': { uid: 't41', by: 'delete', to: { 41: 39, 42: 40 }, after: (b) => b.edit('t42') },
    'units given and taken without money': { uid: 't41', by: 'delete', file: GIVEN, to: { 41: 39, 42: 40 }, cost: '0.00' },
    'units given and taken without money, and those taken are others than before': { uid: 't41', by: 'delete', file: GIVEN, then: NEW_SALE, no: 42, cost: '0.00' },
    // The rest of these do not depend on what comes first.
    'two buys': { uid: 't41', by: 'delete', file: "UPDATE investment_transactions SET type = 'buy' WHERE transaction_id = 42", to: { 41: 39, 42: 40 }, cost: '160.50', standing: ['-1100.00', '-40.51', '15'] },
    'a sale on the next day': { uid: 't41', by: 'delete', file: "UPDATE transactions SET date = '2026-02-03' WHERE id = 42", to: { 41: 39, 42: 40 } },
    'a sale in another account': { uid: 't41', by: 'delete', file: 'UPDATE transactions SET account_id = 3 WHERE id = 42', to: { 41: 39, 42: 40 }, cost: '100.50', standing: ['-1100.00', '-100.51', '10'] },
    'a sale of another security': { uid: 't41', by: 'delete', file: 'UPDATE investment_transactions SET investment_id = 8 WHERE transaction_id = 42', to: { 41: 39, 42: 40 }, cost: '100.50', standing: ['-1100.00', '-40.51', '10'] },
    'the sale was deleted, and a dividend moves down past it': { uid: 't42', by: 'delete', file: "UPDATE transactions SET date = '2026-02-01' WHERE id = 41; INSERT INTO transactions VALUES (43, 't43', '2026-02-02', 'income', 100, NULL, 'as imported', 2, 'cleared', NULL, NULL, NULL, NULL, NULL); INSERT INTO investment_transactions VALUES (43, 7, 'dividend', '0', '0', '0', NULL)", to: { 41: 39, 42: 40, 43: 41 }, standing: ['-1100.00', '-39.51', '5'] },
    // Recorded here it comes after those of the file, whatever numbers they have.
    'the buy was deleted, and the sale was recorded here': { uid: 't41', by: 'delete', file: NO_SALE, before: sell },
    'the sale was recorded here and deleted, and the buy is another one than before': { uid: '', by: 'delete', file: NO_SALE, before: sell, then: "UPDATE transactions SET uid = 'new' WHERE id = 41" },
  };
  for (const [what, c] of Object.entries(UNDONE))
    await step(`an agent's change undone after an import: ${what}`, async (b) => {
      const { db } = b;
      db.prepare("INSERT INTO securities (legacy_id, name, asset_class, currency) VALUES (8, 'Another Share', 'equity', 'TWD')").run();
      changeFile(LEGACY_DB, `${SOLD}; ${c.file ?? ''}`);
      b.importAgain();
      const recorded = c.before?.(b);
      const standing = c.standing ?? HALF, left = c.cost ?? '50.25';
      assert.deepEqual([b.standing(), cost(b)], [standing, left]);
      const id = c.uid ? b.by(c.uid)!.id : recorded!;
      const batch = confirmed(db, c.by === 'delete' ? proposeDelete(db, AGENT, { id }) : proposeEdit(db, AGENT, c.by === 'move' ? { id, date: '2026-02-20' } : { id, memo: 'by an agent' }));
      c.here?.(b);
      if (c.then) changeFile(LEGACY_DB, c.then);
      if (c.to) b.renumber(c.to);
      if (!c.still) b.importAgain();
      c.after?.(b);
      if (c.no !== undefined)
        return void refused(await b.only([], () => agent(() => undoAgentBatch(db, AGENT, batch))), new RegExp(`trade #${id} would come back beside #${c.no}, .* Nothing was changed\\.`));
      undoAgentBatch(db, AGENT, batch);
      assert.deepEqual([b.standing(), cost(b)], [standing, left], 'after the undo');
      b.importAgain();
      b.twice(standing);
      assert.equal(cost(b), left);
    });
  await step('a buy and a sale: moved here to the day of the other', (b) => {
    changeFile(LEGACY_DB, `${SOLD}; UPDATE transactions SET date = '2026-02-03' WHERE id = 42`);
    b.importAgain();
    must(addEntry(b.db, { id: 41, date: '2026-02-03' } as never));
    b.twice(HALF);
    b.renumber({ 41: 39, 42: 40 });
    b.twice(HALF);
    assert.equal(cost(b), '50.25');
  });
  // Both ways out that the message has, for one that is to stay and one that is not.
  const WAYS_OUT: Record<string, { out: (b: Book) => unknown; standing: Standing; cost: string }> = {
    'it is moved in AceMoney too': { out: () => changeFile(LEGACY_DB, "UPDATE transactions SET date = '2026-02-03' WHERE id = 41"), standing: ['-1100.00', '19.49', '0'], cost: '0.00' },
    'it is deleted here': { out: (b) => must(deleteEntry(b.db, 41)), standing: ['-1100.00', '-140.00', '5'], cost: '100.00' },
  };
  for (const [what, { out, standing, cost: left }] of Object.entries(WAYS_OUT))
    await step(`a buy moved here to a day with a new sale: refused until ${what}`, (b) => {
      changeFile(LEGACY_DB, what === 'it is deleted here' ? EARLIER : 'SELECT 1');
      b.importAgain();
      must(addEntry(b.db, { id: 41, date: '2026-02-03' } as never));
      changeFile(LEGACY_DB, ADD.trade(43, 'sell', '2026-02-03'));
      if (what === 'it is moved in AceMoney too') changeFile(LEGACY_DB, ADD.trade(44, 'sell', '2026-02-03').replace("'new'", "'newer'"));
      refuses(b, unknown(43, 41, true));
      out(b);
      b.importAgain();
      b.twice(standing);
      assert.equal(cost(b), left);
    });
  // The same with another account or security: what was edited here, and that in AceMoney. Of the new sale: where it is, and what is left with it alone.
  const ELSEWHERE: Record<string, { here: object; there: string; sale: string; account?: number; standing: Standing; alone: Standing }> = {
    account: {
      here: { accountId: 3 }, there: 'UPDATE transactions SET account_id = 3 WHERE id = 41', sale: 'UPDATE transactions SET account_id = 3 WHERE id = 43', account: 3,
      standing: ['-1100.00', '0.00', '0'], alone: ['-1100.00', '0.00', '0'],
    },
    security: {
      here: { trade: { securityId: 2 } }, there: 'UPDATE investment_transactions SET investment_id = 8 WHERE transaction_id = 41', sale: 'UPDATE investment_transactions SET investment_id = 8 WHERE transaction_id = 43',
      standing: ['-1100.00', '-40.51', '0'], alone: ['-1100.00', '60.00', '0'],
    },
  };
  for (const [what, { here, there, sale, account, standing, alone }] of Object.entries(ELSEWHERE))
    for (const stays of [true, false])
      await step(`a buy given the ${what} of a new sale here: refused until ${stays ? 'it is in AceMoney too' : 'it is deleted here'}`, (b) => {
        b.db.prepare("INSERT INTO securities (legacy_id, name, asset_class, currency) VALUES (8, 'Another Share', 'equity', 'TWD')").run();
        // The trades of an account that holds shares can be changed here.
        must(saveAccount(b.db, { id: 2, name: 'Example Share', currency: 'TWD', assetClass: 'equity', confirmOpeningChange: true }));
        must(addEntry(b.db, { id: 41, ...here } as never));
        changeFile(LEGACY_DB, `${ADD.trade(43, 'sell', '2026-02-02')}; ${sale}`);
        refuses(b, unknown(43, 41, true));
        if (stays) changeFile(LEGACY_DB, there);
        else must(deleteEntry(b.db, 41));
        b.importAgain();
        b.twice(stays ? standing : alone);
        assert.equal(cost(b, account), stays ? '50.25' : '0.00');
      });
  await step('a sale recorded here comes after the buys of the file, also after a new one', (b) => {
    sell(b);
    changeFile(LEGACY_DB, "INSERT INTO transactions VALUES (42, 't42', '2026-02-02', 'expense', -6000, NULL, 'as imported', 2, 'cleared', NULL, NULL, NULL, NULL, NULL); INSERT INTO investment_transactions VALUES (42, 7, 'buy', '5', '12', '0', NULL)");
    b.importAgain();
    b.twice(['-1100.00', '-100.51', '10']);
    // Two thirds of 160.50.
    assert.equal(cost(b), '107.00');
  });
  await step('a buy and a sale: another security of the account', (b) => {
    b.db.prepare("INSERT INTO securities (legacy_id, name, asset_class, currency) VALUES (8, 'Another Share', 'equity', 'TWD')").run();
    changeFile(LEGACY_DB, `${SOLD}; UPDATE investment_transactions SET investment_id = 8 WHERE transaction_id = 42`);
    b.importAgain();
    b.edit('t41');
    b.renumber({ 41: 39, 42: 40 });
    b.importAgain();
    b.twice(['-1100.00', '-40.51', '10']);
    assert.equal(cost(b), '100.50');
  });

  // ---------------------------------------------------------------- a uid that does not say which one it is
  const NONE = { 'no uid': 'NULL', 'an empty uid': "''", 'the uid of the templates': `'${ZERO_UID}'` };
  const nameless = (what: 'entry' | 'schedule', n: number) =>
    says(`這裡的第 ${n} ${what === 'entry' ? '筆分錄' : '個排程'}（.*沒有自己的識別碼.*什麼都沒有匯入。`, `${what === 'entry' ? 'Entry' : 'Schedule'} ${n} here \\(.* has no identifier .* nothing was imported\\.`);
  const several = (what: 'entry' | 'schedule', n: number) =>
    says(`檔案裡第 ${n} ${what === 'entry' ? '筆分錄' : '個排程'}（.*不只一筆在用.*什麼都沒有匯入：`, `${what === 'entry' ? 'Entry' : 'Schedule'} ${n} of the file \\(.* used more than once, .* nothing was imported:`);
  for (const [what, uid] of Object.entries(NONE)) {
    await step(`entries with ${what}, none of them changed here`, async (b) => {
      changeFile(LEGACY_DB, `UPDATE transactions SET uid = ${uid} WHERE id IN (31, 51)`);
      b.importAgain();
      // What others have does not matter to one with a uid of its own.
      b.edit('t71');
      b.twice(AS_IMPORTED);
      // They are known by all that they say.
      b.renumber({ 31: 41, 41: 51, 51: 61 });
      b.twice(AS_IMPORTED);
      must(deleteBill(b.db, 11));
      must(postBill(b.db, 12));
      b.importAgain();
      b.twice(['-2300.00', '-100.51', '10']);
      assert.deepEqual(schedules(b), [12, 13, 14]);
      must(deleteEntry(b.db, b.by('t71')!.id));
      b.twice(['-2270.00', '-100.51', '10']);
    });
    await step(`an entry with ${what}, edited here`, async (b) => {
      changeFile(LEGACY_DB, `UPDATE transactions SET uid = ${uid} WHERE id IN (31, 51)`);
      b.importAgain();
      must(addEntry(b.db, { id: 51, comment: 'edited here' } as never));
      refuses(b, nameless('entry', 51));
      // It was the fourth of the file and is the third now: one that nobody touched stands in its place.
      changeFile(LEGACY_DB, 'DELETE FROM transactions WHERE id = 31; DELETE FROM transaction_tags WHERE transaction_id = 31');
      b.renumber({ 41: 31, 51: 41, 71: 51 });
      refuses(b, nameless('entry', 51));
      // It is not in the file any more, or has got a uid since.
      changeFile(LEGACY_DB, "UPDATE transactions SET uid = 'new ' || id WHERE bill_id IS NULL");
      refuses(b, nameless('entry', 51));
    });
    await step(`an entry with ${what}, as it was imported: it is deleted in AceMoney, not here`, async (b) => {
      const { db } = b;
      changeFile(LEGACY_DB, `UPDATE transactions SET uid = ${uid} WHERE id IN (31, 41)`);
      b.importAgain();
      const why = l === 'en' ? /^This entry was imported from AceMoney and has no identifier .* Delete it in AceMoney and import again\./ : /^這筆是從 AceMoney 匯入的，沒有自己的識別碼.*請在 AceMoney 刪掉，再重新匯入。/;
      for (const id of [31, 41]) {
        refused(await b.only([], () => said(deleteEntry(db, id))), why);
        refused(await b.only([], () => agent(() => proposeDelete(db, AGENT, { id }))), why);
      }
      changeFile(LEGACY_DB, 'DELETE FROM transaction_tags WHERE transaction_id = 31; DELETE FROM transactions WHERE id = 31');
      b.importAgain();
      b.twice(ENTRIES['a tagged entry']!.left);
    });
    // Once it was edited no file is taken any more, so the deletion need not be kept from one.
    for (const way of Object.keys(DELETE))
      for (const side of ['the trade', 'its cash leg'] as const)
        await step(`a trade with ${what} that was given a cash leg here, deleted ${way} by ${side}`, async (b) => {
          const { db } = b;
          const rows = fund(b);
          db.prepare(`UPDATE transactions SET uid = ${uid} WHERE id = ?`).run(rows[0]);
          const before = look(db);
          refuses(b, nameless('entry', rows[0]));
          const batch = await b.only([...b.gone(rows), /^\+ deleted_imports \d+ .*"uid":null,.*"account":"Example Share","date":"2026-02-02","amount":-10051,"note":"as imported"/, ...(way === 'by an agent' ? [/^\+ import_batches /] : [])], () =>
            DELETE[way]!(b, rows[side === 'the trade' ? 0 : 1], 'without a uid'),
          );
          const gone = says('在這裡刪掉的一筆（2026-02-02）.*沒有自己的識別碼.*什麼都沒有匯入。', 'One that was deleted here \\(2026-02-02\\) .* has no identifier .* nothing was imported\\.');
          refuses(b, gone);
          // Whether the file still has it nothing says either.
          changeFile(LEGACY_DB, 'DELETE FROM transaction_tags WHERE transaction_id = 41; DELETE FROM investment_transactions; DELETE FROM transactions WHERE id = 41');
          refuses(b, gone);
          if (batch === null) return;
          undoAgentBatch(db, AGENT, batch);
          assert.deepEqual(changes(before, look(db)).filter((x) => !x.startsWith('+ import_batches ')), []);
          refuses(b, nameless('entry', rows[0]));
        });
  }
  await step('two entries without a uid that say the same, and one of them is taken out of the file', (b) => {
    const same = "INSERT INTO transactions SELECT 61, uid, date, type, amount, transfer_amount, comment, account_id, state, to_account_id, to_state, category_id, payee_id, bill_id FROM transactions WHERE id = 51";
    changeFile(LEGACY_DB, `UPDATE transactions SET uid = NULL WHERE id = 51; ${same}`);
    b.importAgain();
    b.twice(['-1170.00', '-100.51', '10']);
    b.renumber({ 51: 61, 61: 71, 71: 72 });
    b.twice(['-1170.00', '-100.51', '10']);
    changeFile(LEGACY_DB, 'DELETE FROM transactions WHERE id = 71');
    brings(b, [/^- transactions (51|61)$/], AS_IMPORTED);
  });
  await step('what it costs to change one without a uid is said before, and only then', (b) => {
    const { db } = b;
    changeFile(LEGACY_DB, 'UPDATE transactions SET uid = NULL WHERE id IN (31, 51); UPDATE bills SET uid = NULL WHERE id IN (11, 13)');
    b.importAgain();
    const costs = l === 'en' ? 'no AceMoney file can be imported into this ledger any more' : '這本帳從此不能再匯入 AceMoney 的檔案';
    const page = (id: number) => newEntryPage(db, new URLSearchParams({ edit: String(id) })).includes(costs);
    const edits = (id: number) => warnings(proposeEdit(db, AGENT, { id, memo: 'by an agent' })).filter((w) => /^imported entry without a uid of its own: once it is edited here/.test(w)).length;
    const form = (id: number) => recurringEditPage(db, new URLSearchParams({ id: String(id) })).includes(costs);
    const posts = (id: number) => warnings(proposeBillPost(db, AGENT, { bill_id: id })).filter((w) => /^imported schedule without a uid of its own: once it is posted here/.test(w)).length;
    /** The schedules named on the page that has the buttons. */
    const named = () => [11, 12, 13, 14].filter((id) => (new RegExp(`<div class="note">(?:(?!</div>).)*${costs}`, 's').exec(recurringPage(db, new URLSearchParams()))?.[0] ?? '').includes(`schedule ${id}`));
    assert.deepEqual([[31, 41, 51].map(page), [31, 41, 51].map(edits)], [[true, false, true], [1, 0, 1]]);
    assert.deepEqual([[11, 12, 13].map(form), [11, 12, 13].map(posts), named()], [[true, false, true], [1, 0, 1], [11, 13]]);
    // It is done: there is nothing left to warn of.
    must(addEntry(db, { id: 51, comment: 'edited here' } as never));
    must(skipBill(db, 11));
    assert.deepEqual([[31, 41, 51].map(page), [31, 41, 51].map(edits)], [[true, false, false], [1, 0, 0]]);
    assert.deepEqual([[11, 12, 13].map(form), [11, 12, 13].map(posts), named()], [[false, false, true], [0, 0, 1], [13]]);
    const { id } = must(postBill(db, 13));
    assert.deepEqual([[11, 12, 13].map(form), named()], [[false, false, false], []]);
    // Undone, the record of it is left, and by that the import knows.
    must(deleteEntry(db, id!));
    assert.deepEqual([[11, 12, 13].map(form), named()], [[false, false, false], []]);
    refuses(b, nameless('entry', 51));
  });
  await step('a payout without a uid that the import itself gives a category stays the file\'s', (b) => {
    const { db } = b;
    must(saveAccount(db, { id: 1, name: 'Example Bank', currency: 'TWD', assetClass: 'cash', confirmOpeningChange: true }));
    const payout = (id: number, uid: string) => `INSERT INTO transactions VALUES (${id}, ${uid}, '2026-02-06', 'income', 2500, NULL, 'as imported', 1, 'cleared', NULL, NULL, NULL, NULL, NULL); INSERT INTO investment_transactions VALUES (${id}, 7, 'dividend', '0', '0', '0', NULL)`;
    changeFile(LEGACY_DB, `${payout(81, 'NULL')}; ${payout(82, "''")}; ${payout(83, `'${ZERO_UID}'`)}; ${payout(84, "'t84'")}`);
    // What `npm run seed` does, in this order.
    const seed = () => (b.importAgain(), applyCorrections(db).categorised);
    const filed = () => db.prepare('SELECT t.id, t.origin, t.adopted, (SELECT COUNT(*) FROM transaction_splits s WHERE s.transaction_id = t.id AND s.category_id IS NOT NULL) AS filed FROM transactions t WHERE t.id > 80 AND t.id < 90 ORDER BY 1').all();
    assert.equal(seed(), 4);
    const want = [81, 82, 83].map((id) => ({ id, origin: 'acemoney', adopted: 0, filed: 1 })).concat({ id: 84, origin: 'app', adopted: 1, filed: 1 });
    assert.deepEqual(filed(), want);
    const before = look(db);
    for (const which of ['the first import', 'the second import', 'with other numbers in the file']) {
      if (which.startsWith('with')) b.renumber({ 81: 82, 82: 83, 83: 84, 84: 85 });
      assert.equal(seed(), 3, which);
      assert.deepEqual([importChanges(before, look(db)), filed()], [[], want], which);
    }
  });
  await step('an entry deleted by an older version, remembered by the uid of the templates', (b) => {
    b.db.prepare("INSERT INTO deleted_imports (uid, deleted_at, account, date, amount) VALUES (?, '2026-01-01T00:00:00.000Z', 'Example Bank', '2026-02-04', -500)").run(ZERO_UID);
    refuses(b, says('在這裡刪掉的一筆（2026-02-04）.*沒有自己的識別碼.*什麼都沒有匯入。', 'One that was deleted here \\(2026-02-04\\) .* has no identifier .* nothing was imported\\.'));
  });
  const TWIN = "INSERT INTO transactions VALUES (81, 't51', '2026-02-06', 'expense', -3000, NULL, 'another entry', 1, 'cleared', NULL, NULL, NULL, NULL, NULL)";
  await step('two entries with one uid, neither changed here', (b) => {
    changeFile(LEGACY_DB, TWIN);
    b.importAgain();
    b.twice(['-1130.00', '-100.51', '10']);
  });
  const TOUCH: Record<string, (b: Book) => unknown> = {
    'edited here': (b) => b.edit('t51'),
    'deleted here': (b) => must(deleteEntry(b.db, 51)),
    'edited here and then deleted': (b) => (b.edit('t51'), must(deleteEntry(b.db, 51))),
  };
  for (const [what, change] of Object.entries(TOUCH)) {
    await step(`an entry ${what}, and another one with its uid added in the file`, (b) => {
      change(b);
      changeFile(LEGACY_DB, TWIN);
      refuses(b, several('entry', 51));
    });
    await step(`two entries with one uid, one of them ${what}`, (b) => {
      changeFile(LEGACY_DB, TWIN);
      b.importAgain();
      change(b);
      refuses(b, several('entry', 51));
      // Only the other one is left in the file, and nobody touched that.
      changeFile(LEGACY_DB, 'DELETE FROM transactions WHERE id = 51');
      refuses(b, several('entry', 81));
      // With both gone from it there is nothing to mix up.
      changeFile(LEGACY_DB, 'DELETE FROM transactions WHERE id = 81');
      b.importAgain();
      b.twice([what === 'edited here' ? '-1100.00' : '-1030.00', '-100.51', '10']);
    });
  }

  await step('the records of schema 10, which had one to a uid, are all kept', (b) => {
    const path = join(home, 'schema-10.sqlite');
    const ten = open(path, { migrations: MIGRATIONS.slice(0, 10) });
    initDatabase(ten, { base: 'TWD', locale: l });
    ten.exec(`INSERT INTO deleted_imports (uid, deleted_at, account, date, amount, note) VALUES
      ('t51', '2026-03-02T00:00:00.000Z', 'Example Bank', '2026-02-03', -7000, 'later'), ('b11', '2026-03-01T00:00:00.000Z', NULL, '2030-11-01', NULL, NULL)`);
    const rows = (db: Book['db']) => db.prepare('SELECT uid, deleted_at, account, date, amount, note FROM deleted_imports ORDER BY deleted_at').all();
    const [had, before] = [rows(ten), look(ten)];
    ten.close();
    const db = open(path);
    try {
      assert.deepEqual([userVersion(db), rows(db), db.prepare('SELECT id, uid FROM deleted_imports ORDER BY id').all()], [SCHEMA_VERSION, had, [{ id: 1, uid: 'b11' }, { id: 2, uid: 't51' }]]);
      assert.deepEqual(changes(before, look(db)).filter((x) => !/^[-+] deleted_imports /.test(x)), []);
      importLedger(db);
      assert.deepEqual(db.prepare('SELECT uid FROM transactions WHERE bill_id IS NULL ORDER BY id').pluck().all(), ['t31', 't41', 't71']);
      assert.deepEqual(db.prepare('SELECT id FROM bills ORDER BY id').pluck().all(), [12, 13, 14]);
    } finally {
      db.close();
    }
  });

  // ---------------------------------------------------------------- two deletions of one uid, one of them undone
  const TWIN_OF_51 = "INSERT INTO transactions VALUES (52, 't51', '2026-02-03', 'expense', -2000, NULL, 'its twin', 1, 'cleared', NULL, NULL, NULL, NULL, NULL)";
  /** What else has the uid of the entry that the agent deletes, how that goes, and what the ledger is once the entry is back. */
  const OTHER: Record<string, { file: string; go: (b: Book) => unknown; bank: string; schedules: number[] }> = {
    'another entry': { file: TWIN_OF_51, go: (b) => must(deleteEntry(b.db, 52)), bank: '-1100.00', schedules: [11, 12, 13, 14] },
    'another entry, edited here': { file: TWIN_OF_51, go: (b) => (must(addEntry(b.db, { id: 52, comment: 'edited here' } as never)), must(deleteEntry(b.db, 52))), bank: '-1100.00', schedules: [11, 12, 13, 14] },
    'a schedule': { file: "UPDATE bills SET uid = 't51' WHERE id = 11", go: (b) => must(deleteBill(b.db, 11)), bank: '-1100.00', schedules: [12, 13, 14] },
    'a schedule that was posted': { file: "UPDATE bills SET uid = 't51' WHERE id = 11", go: (b) => (must(postBill(b.db, 11)), must(deleteBill(b.db, 11))), bank: '-2200.00', schedules: [12, 13, 14] },
  };
  for (const [what, other] of Object.entries(OTHER))
    for (const first of ['the entry', what])
      await step(`an entry and ${what} with one uid, both deleted, ${first} first, and only that of the entry undone`, (b) => {
        changeFile(LEGACY_DB, other.file);
        b.importAgain();
        if (first === what) other.go(b);
        const batch = DELETE['by an agent']!(b, 51)!;
        if (first !== what) other.go(b);
        const gone = look(b.db);
        undoAgentBatch(b.db, AGENT, batch);
        // Which of the two came back the file cannot say, so it is refused. Nothing comes back with it.
        const back = () => {
          refuses(b, several('entry', 51));
          assert.deepEqual([b.standing(), schedules(b)], [[other.bank, '-100.51', '10'], other.schedules]);
        };
        back();
        // Deleted again, the ledger is what it was before the undo.
        must(deleteEntry(b.db, 51));
        assert.deepEqual(changes(gone, look(b.db)).filter((x) => !/^([-+] )?(deleted_imports|import_batches) /.test(x)), []);
        refuses(b, several('entry', 51));
      });
  await step('two entries with one uid, both deleted by an agent, and both undone', (b) => {
    const { db } = b;
    changeFile(LEGACY_DB, TWIN_OF_51);
    b.importAgain();
    b.twice(['-1120.00', '-100.51', '10']);
    const before = look(db);
    const [mine, twin] = [51, 52].map((id) => DELETE['by an agent']!(b, id)!) as [number, number];
    refuses(b, several('entry', 51));
    undoAgentBatch(db, AGENT, mine);
    refuses(b, several('entry', 51));
    undoAgentBatch(db, AGENT, twin);
    assert.deepEqual(changes(before, look(db)).filter((x) => !x.startsWith('+ import_batches ')), []);
    b.twice(['-1120.00', '-100.51', '10']);
  });

  // Once: the command waits a few seconds for the list of stocks that it cannot get.
  if (l === 'en') await step('npm run seed says so and nothing more, and what it does before the entries is not kept either', (b) => {
    b.edit('t51');
    // What the command reads besides: names of currencies, and the investments with their quotes.
    changeFile(
      LEGACY_DB,
      `${TWIN}; ALTER TABLE currencies ADD COLUMN name TEXT; UPDATE currencies SET name = 'renamed in the file';
       CREATE TABLE investments (id INTEGER PRIMARY KEY, name TEXT, symbol TEXT, auto_download INTEGER, currency_id INTEGER);
       CREATE TABLE investment_prices (investment_id INTEGER, date TEXT, price TEXT);
       INSERT INTO investments VALUES (7, 'renamed in the file', NULL, 0, 1); INSERT INTO investment_prices VALUES (7, '2026-02-02', '10.05');`,
    );
    setMeta(b.db, 'ui_locale', l);
    const before = look(b.db);
    const seed = () => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'seed'], { cwd: APP, env: { ...process.env, LEDGER_DB: b.db.name, FENHAO_OFFLINE: '1' }, encoding: 'utf8' });
    const changed = () => changes(before, look(b.db));
    const no = seed();
    assert.deepEqual([no.status, changed()], [1, []], no.stderr);
    assert.match(no.stderr.trim(), several('entry', 51));
    assert.doesNotMatch(no.stderr, /Error|\n\s+at /);
    // The same without the other entry: it was that alone.
    changeFile(LEGACY_DB, 'DELETE FROM transactions WHERE id = 81');
    const yes = seed();
    assert.deepEqual([yes.status, yes.stderr], [0, '']);
    assert(changed().length > 0);
  });

  /** Every way to make a schedule the app's, or to be rid of it. */
  const CHANGE: Record<string, (b: Book, n?: number) => unknown> = {
    posted: ({ db }, n = 11) => must(postBill(db, n)),
    skipped: ({ db }, n = 11) => must(skipBill(db, n)),
    edited: ({ db }, n = 11) => must(saveBill(db, { id: n, type: 'expense', accountId: 1, amount: '1300', nextDate: '2030-11-01', frequency: 'monthly', numberOfPayments: null })),
    deleted: ({ db }, n = 11) => must(deleteBill(db, n)),
    'posted and then deleted': ({ db }, n = 11) => (must(postBill(db, n)), must(deleteBill(db, n))),
    'edited and then deleted': (b, n) => (CHANGE.edited!(b, n), CHANGE.deleted!(b, n)),
  };
  await step('schedules without a uid, none of them changed here', (b) => {
    changeFile(LEGACY_DB, `UPDATE bills SET uid = CASE id WHEN 11 THEN NULL WHEN 12 THEN '' ELSE '${ZERO_UID}' END`);
    b.importAgain();
    // One that was made here never has any, and is none of the file's.
    const { id } = must(saveBill(b.db, { type: 'expense', accountId: 1, amount: '5', nextDate: '2030-11-01', frequency: 'monthly', numberOfPayments: null }));
    b.twice(AS_IMPORTED);
    assert.deepEqual(schedules(b), [11, 12, 13, 14, id]);
  });
  await step('two schedules without a uid that only their templates tell apart, and the first is taken out of the file', (b) => {
    changeFile(LEGACY_DB, "UPDATE bills SET uid = NULL, next_date = '2030-11-01' WHERE id IN (11, 12)");
    b.importAgain();
    b.twice(AS_IMPORTED);
    changeFile(LEGACY_DB, 'DELETE FROM transactions WHERE bill_id = 11; DELETE FROM bills WHERE id = 11; UPDATE bills SET id = 11 WHERE id = 12; UPDATE transactions SET bill_id = 11 WHERE bill_id = 12');
    brings(b, [/^- bills 11$/, /^- transactions 21$/, /^- split .*"transaction_id":21,/], AS_IMPORTED);
  });
  for (const [how, change] of Object.entries(CHANGE)) {
    for (const [what, uid] of Object.entries(NONE))
      await step(`a schedule with ${what}, ${how} here`, (b) => {
        changeFile(LEGACY_DB, `UPDATE bills SET uid = ${uid} WHERE id IN (11, 12)`);
        b.importAgain();
        change(b);
        refuses(b, nameless('schedule', 11));
        assert.deepEqual(schedules(b), how.endsWith('deleted') ? [12, 13, 14] : [11, 12, 13, 14]);
      });
    await step(`two schedules with one uid, one of them ${how} here`, (b) => {
      changeFile(LEGACY_DB, "UPDATE bills SET uid = 'b11' WHERE id = 12");
      b.importAgain();
      b.twice(AS_IMPORTED);
      change(b);
      refuses(b, several('schedule', 11));
      changeFile(LEGACY_DB, 'DELETE FROM transactions WHERE bill_id = 11; DELETE FROM bills WHERE id = 11');
      refuses(b, several('schedule', 12));
    });
    await step(`a schedule ${how} here, whose number is another one's in the file`, (b) => {
      changeFile(LEGACY_DB, TAGGED);
      b.importAgain();
      change(b);
      b.importAgain();
      changeFile(LEGACY_DB, "UPDATE bills SET uid = 'b99' WHERE id = 11");
      const standing = how.startsWith('posted') ? POSTED : AS_IMPORTED;
      // Of one that was deleted and never posted no number is left, and of one that was deleted no template.
      const left = how.endsWith('deleted'), [bill, entry] = [left && how !== 'posted and then deleted' ? 11 : 15, left ? 21 : 72];
      brings(b, [new RegExp(`^\\+ bills ${bill} .*"uid":"b99"`), new RegExp(`^\\+ transactions ${entry} .*"amount":-110000,.*"bill_id":${bill},`), new RegExp(`^\\+ transaction_tags ${entry}/1 `), new RegExp(`^\\+ split .*"transaction_id":${entry},"category_id":1,"amount":-110000`)], standing);
      assert.deepEqual(schedules(b), left ? [bill, 12, 13, 14].sort() : [11, 12, 13, 14, 15]);
    });
  }
  // The numbers of schedules made here begin at 900000. One of the file's that has such a number and no uid passes for one of them.
  const looksLocal = (n: number) => says(`檔案裡的第 ${n} 個排程沒有識別碼.*什麼都沒有匯入：`, `Schedule ${n} of the file has no identifier .* nothing was imported:`);
  /** Schedule 11 under this number, in the file and, as an older version imported it, here. */
  const numbered = (b: Book, n: number, uid: string) => {
    const sql = `UPDATE transactions SET bill_id = NULL WHERE bill_id = 11; UPDATE bills SET id = ${n}, uid = ${uid} WHERE id = 11; UPDATE transactions SET bill_id = ${n} WHERE id = 21`;
    changeFile(LEGACY_DB, sql);
    b.db.exec(sql);
  };
  for (const [how, change] of Object.entries(CHANGE)) {
    for (const n of [900_000, 900_001])
      await step(`schedule ${n} without a uid, ${how} here`, (b) => {
        numbered(b, n, 'NULL');
        refuses(b, looksLocal(n));
        change(b, n);
        refuses(b, looksLocal(n));
        const left = how.endsWith('deleted') ? [12, 13, 14] : [12, 13, 14, n];
        assert.deepEqual(schedules(b), left);
        // Gone from the file, there is nothing to mix up. What was changed here stays, what was deleted stays away.
        changeFile(LEGACY_DB, `DELETE FROM transactions WHERE bill_id = ${n}; DELETE FROM bills WHERE id = ${n}`);
        b.importAgain();
        b.twice(how.startsWith('posted') ? ['-2200.00', '-100.51', '10'] : AS_IMPORTED);
        assert.deepEqual(schedules(b), left);
      });
    await step(`schedule 899999 without a uid, ${how} here`, (b) => {
      numbered(b, 899_999, 'NULL');
      b.twice(AS_IMPORTED);
      change(b, 899_999);
      refuses(b, nameless('schedule', 899_999));
      assert.deepEqual(schedules(b), how.endsWith('deleted') ? [12, 13, 14] : [12, 13, 14, 899_999]);
    });
    // The next import gives it a number of the file's, unless it was changed before.
    for (const [when, n] of [['', 900_000], [', after another import', 15]] as const)
      await step(`schedule 900000 with a uid of its own, ${how} here${when}`, (b) => {
        numbered(b, 900_000, "'b900000'");
        if (when) {
          b.importAgain();
          b.twice(AS_IMPORTED);
          assert.deepEqual(schedules(b), [12, 13, 14, 15]);
        }
        change(b, n);
        b.importAgain();
        b.twice(how.startsWith('posted') ? POSTED : AS_IMPORTED);
        assert.deepEqual(schedules(b), how.endsWith('deleted') ? [12, 13, 14] : [12, 13, 14, n]);
      });
    await step(`a schedule made here, ${how}`, (b) => {
      const { id } = must(saveBill(b.db, { type: 'expense', accountId: 1, amount: '1100', nextDate: '2030-11-01', frequency: 'monthly', numberOfPayments: null }));
      assert.equal(id, 900_000);
      change(b, id);
      b.twice(how.startsWith('posted') ? ['-2200.00', '-100.51', '10'] : AS_IMPORTED);
      assert.deepEqual(schedules(b), how.endsWith('deleted') ? [11, 12, 13, 14] : [11, 12, 13, 14, id]);
    });
  }
  await step('templates with uids of their own, one of them that of an entry edited here', (b) => {
    b.edit('t51');
    changeFile(LEGACY_DB, "UPDATE transactions SET uid = CASE id WHEN 21 THEN 't51' ELSE 'template ' || id END WHERE bill_id IS NOT NULL");
    b.importAgain();
    b.twice(AS_IMPORTED);
    assert.deepEqual(schedules(b), [11, 12, 13, 14]);
  });
  await step('an entry with the uid of a schedule: what was posted or edited here says which of the two it was, a deletion does not', (b) => {
    changeFile(LEGACY_DB, "UPDATE transactions SET uid = 'b11' WHERE id = 51; UPDATE transactions SET uid = 'b12' WHERE id = 31");
    must(skipBill(b.db, 11));
    b.importAgain();
    b.twice(AS_IMPORTED);
    must(addEntry(b.db, { id: 31, comment: 'edited here' } as never));
    b.twice(AS_IMPORTED);
    assert.deepEqual(schedules(b), [11, 12, 13, 14]);
    must(deleteBill(b.db, 11));
    refuses(b, several('entry', 51));
    // There is one record to a uid. This one is not on it, and must not come back.
    must(deleteEntry(b.db, 51));
    refuses(b, several('entry', 51));
    changeFile(LEGACY_DB, 'DELETE FROM transactions WHERE bill_id = 11; DELETE FROM bills WHERE id = 11');
    b.importAgain();
    b.twice(ENTRIES['an entry with neither']!.left);
    assert.deepEqual(schedules(b), [12, 13, 14]);
  });
  await step('an entry with the uid of a schedule that was deleted here and is not in the file any more', (b) => {
    changeFile(LEGACY_DB, "UPDATE transactions SET uid = 'b11' WHERE id = 51");
    b.importAgain();
    must(deleteBill(b.db, 11));
    changeFile(LEGACY_DB, 'DELETE FROM transactions WHERE bill_id = 11; DELETE FROM bills WHERE id = 11');
    refuses(b, several('entry', 51));
  });

  // ---------------------------------------------------------------- where the numbers of the app's own entries begin
  const LAST = 999_999, FIRST = 1_000_000;
  const tooMany = says(`檔案裡有編號 ${FIRST} 的分錄.*什麼都沒有匯入。`, `The file has an entry numbered ${FIRST}, .* so nothing was\\.`);
  for (const way of Object.keys(DELETE)) {
    await step(`the entry with the last number there is for the file, edited and deleted ${way}`, async (b) => {
      b.renumber({ 51: LAST });
      b.asFirst();
      b.edit('t51');
      b.twice(AS_IMPORTED);
      assert.equal(b.by('t51')!.id, LAST);
      await deleted(b, way, LAST, [LAST], 't51', ENTRIES['an entry with neither']!.left);
    });
    // Older versions imported such a file, and the entry still is the file's, also when it looks like a payout recorded here.
    for (const [what, file, standing] of [
      ['an expense', '', AS_IMPORTED],
      ['income', "UPDATE transactions SET type = 'income', amount = 7000 WHERE id = 51", ['-960.00', '-100.51', '10']],
    ] as Array<[string, string, Standing]>)
      await step(`${what} under the first number of the app's, edited by an older version and deleted ${way}`, async (b) => {
        changeFile(LEGACY_DB, file);
        b.importAgain();
        b.db.prepare('UPDATE transactions SET id = ? WHERE uid = ?').run(FIRST, 't51');
        b.edit('t51');
        b.twice(standing);
        await deleted(b, way, FIRST, [FIRST], 't51', ENTRIES['an entry with neither']!.left);
      });
  }
  await step('new entries, and the last number there is for the file is in use', (b) => {
    b.renumber({ 51: LAST });
    b.asFirst();
    b.renumber({ 41: 51, 71: 72 });
    // One stands where the trade was, the other where the lunch was. The numbers that are free begin below the last one.
    changeFile(LEGACY_DB, `${ADD.trade(41)}; ${ADD.lunch(71).replace("'new'", "'newer'")}`);
    b.importAgain();
    assert.deepEqual([b.by('new')!.id, b.by('newer')!.id, tags(b, LAST - 2)], [LAST - 1, LAST - 2, [1]]);
    b.twice(['-1109.00', '-160.51', '15']);
  });
  await step('a file with an entry under the first number of the app\'s', (b) => {
    b.renumber({ 51: FIRST });
    refuses(b, tooMany);
    b.edit('t51');
    refuses(b, tooMany);
  });
  await step('entries recorded here that an older version marked as the file\'s', async (b) => {
    const { db } = b;
    const here = (o: Record<string, unknown>) => {
      const id = must(addEntry(db, { date: '2026-02-07', type: 'expense', accountId: 1, amount: '30', ...o } as never)).id!;
      db.prepare('UPDATE transactions SET adopted = 1 WHERE id = ?').run(id);
      return id;
    };
    // A payout, and what came with another import: neither is of this file, and both can go without a trace.
    const payout = here({ type: 'income' });
    const other = here({});
    db.prepare("UPDATE transactions SET import_batch = 1, uid = 'gnucash:0a#0' WHERE id = ?").run(other);
    b.twice(AS_IMPORTED);
    for (const id of [payout, other]) await b.only(b.gone([id]), () => DELETE['on a page']!(b, id));
    b.twice(['-1100.00', '-100.51', '10']);
    // Of these nothing says so: no payout is an expense, a transfer, or less than nothing. No file is imported over them, nor once they are deleted.
    for (const o of [{}, { type: 'transfer', toAccountId: 2 }, { type: 'income' }]) {
      const unknown = here(o);
      if (o.type === 'income') db.prepare('UPDATE transactions SET amount = -3000 WHERE id = ?').run(unknown);
      refuses(b, nameless('entry', unknown));
      await b.only([...b.gone([unknown]), /^\+ deleted_imports \d+ .*"uid":null/], () => DELETE['on a page']!(b, unknown));
      refuses(b, says('在這裡刪掉的一筆（2026-02-07）.*什麼都沒有匯入。', 'One that was deleted here \\(2026-02-07\\) .* nothing was imported\\.'));
      db.prepare('DELETE FROM deleted_imports').run();
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = process.env.FENHAO_REIMPORT_HOME;
  if (home) {
    let problems = 0;
    await checkReimport(home, (what) => {
      problems++;
      console.error(`  ✗ ${what}`);
    });
    if (problems) console.log(`\n${problems} problem(s)`);
    process.exitCode = problems ? 1 : 0;
  } else {
    // The home has to be set before src/ is loaded, so the check runs in a child.
    const dir = mkdtempSync(join(tmpdir(), 'fenhao-reimport-'));
    const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: dir, FENHAO_REIMPORT_HOME: dir, FENHAO_OFFLINE: '1' };
    delete env.LEDGER_DB;
    process.exitCode = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], { cwd: APP, env, stdio: 'inherit' }).status ?? 1;
    rmSync(dir, { recursive: true, force: true });
  }
}
