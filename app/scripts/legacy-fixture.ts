/**
 * A synthetic AceMoney file, as tools/convert.py writes it, for checks of what a
 * second import does to entries that were corrected in the app.
 */
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { LEGACY_DB, open, type DB } from '../src/db.js';
import { locale } from '../src/i18n/index.js';
import { importLedger } from '../src/import-ledger.js';
import { initDatabase } from '../src/init.js';
import { changes, type Look } from './ledger-diff.js';

/** The tables of the file, empty. It is there for one check, and need not outlive a crash. */
export function legacyTables(legacy: Database.Database): void {
  legacy.pragma('journal_mode = OFF');
  legacy.pragma('synchronous = OFF');
  legacy.exec(`
    CREATE TABLE currencies (id INTEGER PRIMARY KEY, code TEXT);
    CREATE TABLE account_groups (id INTEGER PRIMARY KEY, uid TEXT, name TEXT);
    CREATE TABLE banks (id INTEGER PRIMARY KEY, uid TEXT, name TEXT);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, uid TEXT, name TEXT, group_id INTEGER, bank_id INTEGER, currency_id INTEGER, initial_balance INTEGER, is_closed INTEGER, comment TEXT);
    CREATE TABLE categories (id INTEGER PRIMARY KEY, uid TEXT, name TEXT, full_name TEXT, parent_id INTEGER, budget_period TEXT);
    CREATE TABLE payees (id INTEGER PRIMARY KEY, uid TEXT, name TEXT);
    CREATE TABLE tags (id INTEGER PRIMARY KEY, uid TEXT, name TEXT, color INTEGER);
    CREATE TABLE bills (id INTEGER PRIMARY KEY, uid TEXT, next_date TEXT, frequency TEXT, automatic INTEGER, number_of_payments INTEGER);
    CREATE TABLE transactions (id INTEGER PRIMARY KEY, uid TEXT, date TEXT, type TEXT, amount INTEGER, transfer_amount INTEGER, comment TEXT, account_id INTEGER,
                               state TEXT, to_account_id INTEGER, to_state TEXT, category_id INTEGER, payee_id INTEGER, bill_id INTEGER);
    CREATE TABLE transaction_tags (transaction_id INTEGER, tag_id INTEGER);
    CREATE TABLE investment_transactions (transaction_id INTEGER, investment_id INTEGER, type TEXT, count TEXT, price TEXT, commission TEXT, dividend TEXT);`);
}

/** Change such a file, as recording on in AceMoney does. */
export function changeFile(file: string, sql: string): void {
  const f = new Database(file);
  f.exec(sql);
  f.close();
}

/**
 * One such file: a tagged, reconciled lunch (uid t31), a buy a cent off its
 * figures (t41) and an entry nobody touches (t51); four monthly schedules (11 to
 * 14, three payments left on the last two) and a bond account (3).
 */
export function legacyFile(path: string): void {
  const legacy = new Database(path);
  legacyTables(legacy);
  legacy.exec(`
    INSERT INTO currencies VALUES (1, 'TWD');
    INSERT INTO account_groups VALUES (1, 'g1', 'Bank'), (2, 'g2', 'Stock');
    INSERT INTO accounts VALUES (1, 'a1', 'Example Bank', 1, NULL, 1, 0, 0, NULL), (2, 'a2', 'Example Share', 2, NULL, 1, 0, 0, NULL), (3, 'a3', '債券_Example', 2, NULL, 1, 0, 0, NULL);
    INSERT INTO categories VALUES (1, 'c1', 'Lunch', 'Lunch', NULL, NULL);
    INSERT INTO tags VALUES (1, 'x1', 'trip', 0);
    INSERT INTO bills VALUES (11, 'b11', '2030-11-01', 'monthly', 1, 0), (12, 'b12', '2030-11-02', 'monthly', 1, 0), (13, 'b13', '2030-11-03', 'monthly', 1, 3), (14, 'b14', '2030-11-04', 'monthly', 1, 3);
    INSERT INTO transactions SELECT id + 10, '00000000-0000-0000-0000-000000000000', next_date, 'expense', -10000 * id, NULL, 'schedule ' || id, 1, NULL, NULL, NULL, 1, NULL, id FROM bills;
    INSERT INTO transactions VALUES
      (31, 't31', '2026-02-01', 'expense', -100000, NULL, 'as imported', 1, 'reconciled', NULL, NULL, 1, NULL, NULL),
      (41, 't41', '2026-02-02', 'expense', -10051, NULL, 'as imported', 2, 'cleared', NULL, NULL, NULL, NULL, NULL),
      (51, 't51', '2026-02-03', 'expense', -7000, NULL, 'as imported', 1, 'cleared', NULL, NULL, NULL, NULL, NULL);
    INSERT INTO transaction_tags VALUES (31, 1), (41, 1);
    INSERT INTO investment_transactions VALUES (41, 7, 'buy', '10', '10.05', '0', NULL);`);
  legacy.close();
}

/** What a second import changed. It writes the categories of its own rows anew, under other ids: those are compared by what they say. */
export function importChanges(before: Look, after: Look): string[] {
  const says = (l: Look) => [...l].filter(([k]) => k.startsWith('transaction_splits ')).map(([, { id: _, ...r }]) => JSON.stringify(r)).sort();
  const [was, is] = [says(before), says(after)];
  /** What `a` has and `b` has not, also when it is there twice and only once in `b`. */
  const only = (a: string[], b: string[]) => {
    const rest = [...b];
    return a.filter((x) => (rest.includes(x) ? !rest.splice(rest.indexOf(x), 1) : true));
  };
  return [
    ...changes(before, after).filter((x) => !/^(meta|([-+] )?transaction_splits) /.test(x)),
    ...only(was, is).map((x) => `- split ${x}`),
    ...only(is, was).map((x) => `+ split ${x}`),
  ].sort();
}

/** The first such ledger in each language. The next ones are copies of it. */
const first = new Map<string, string>();

/** A ledger that imported that file. */
export function legacyBook(path: string): { db: DB; importAgain: () => void; done: () => void } {
  if (existsSync(LEGACY_DB)) throw new Error(`an AceMoney file is already at ${LEGACY_DB}; this check would replace it`);
  legacyFile(LEGACY_DB);
  const made = first.get(locale());
  if (made && existsSync(made)) copyFileSync(made, path);
  const db = open(path);
  if (!made || !existsSync(made)) {
    initDatabase(db, { base: 'TWD' });
    db.prepare("INSERT INTO securities (legacy_id, name, asset_class, currency) VALUES (7, 'Example Share', 'equity', 'TWD')").run();
    importLedger(db);
    db.pragma('wal_checkpoint(TRUNCATE)');
    copyFileSync(path, `${path}.first`);
    first.set(locale(), `${path}.first`);
  }
  return {
    db,
    importAgain: () => void importLedger(db),
    done: () => {
      db.close();
      rmSync(LEGACY_DB, { force: true });
    },
  };
}
