/**
 * Copy the whole ledger out of the AceMoney import into the app database.
 *
 * An entry that is here already keeps its id, so a re-import is idempotent and
 * anything already pointing at a transaction keeps pointing at the same one; a new
 * one gets that of the file where it can (import-numbers.ts). Categories
 * arrive as a single category_id per transaction; they land in
 * `transaction_splits` because that is where categories live from here on, and
 * a one-line split is just the degenerate case.
 */
import type { DB } from './db.js';
import { openLegacy, setMeta } from './db.js';
import { isImported, type EntryRow } from './entry-group.js';
import { APP_ID_BASE } from './entry.js';
import { numbersFor, type Numbered, type Numbering, type Stays, type Traded } from './import-numbers.js';
import { APP_BILL_BASE, CHANGED_BILLS, isImportedBill, ownUid } from './recurring.js';
import { classFromQuoteSource, classify } from './seed.js';
import { applyImportRoles } from './roles.js';
import { t } from './i18n/index.js';

/** Group pins the class for everything except 投資, where the name decides. */
export function accountAssetClass(name: string, group: string): string {
  // i18n-ignore-start: AceMoney group names in the imported file, not UI text
  if (group === '現金' || group === '銀行') return 'cash';
  if (group === '信用卡') return 'credit';
  if (group === '貸款') return 'loan';
  if (group === '保險') return /勞退/.test(name) ? 'pension' : 'insurance';
  // i18n-ignore-end
  return classify(name);
}

export interface ImportCounts {
  accounts: number;
  categories: number;
  /** Imported categories mapped onto an existing one with the same full path. */
  categoriesMerged: number;
  /** Category roles given to categories this run added (roles.ts). */
  roles: number;
  transactions: number;
  splits: number;
  trades: number;
  tags: number;
  bills: number;
  /** Imported rows skipped because they were edited here. */
  adopted: number;
  /** Imported rows deleted here on purpose and therefore not re-created. */
  deleted: number;
}

/** Why a file was not imported. Nothing of it was: the ledger is as it was before. */
export class ImportRefused extends Error {}

/** `what` was edited, posted or deleted here, and has no uid that says which one of the file it is. */
const nameless = (what: string): Error =>
  new ImportRefused(
    t(
      '{what}是從 AceMoney 匯入的，後來在這裡動過（修改、過帳或刪除），但它沒有自己的識別碼（UID），看不出是檔案裡的哪一筆，所以什麼都沒有匯入。匯出檔的編號會隨著 AceMoney 裡的新增和刪除移動，照編號對會漏掉一筆，或讓同一筆出現兩次。目前不能再把 AceMoney 的檔案匯入這本帳。',
      { what },
    ),
  );

/** `what`, of the file, has the uid of something edited, posted or deleted here, and is not the only one that has it. */
const oneOfSeveral = (what: string): Error =>
  new ImportRefused(
    t(
      '{what}的識別碼（UID）在檔案或這本帳裡不只一筆在用，其中一筆在這裡動過（修改、過帳或刪除），看不出是不是這一筆，所以什麼都沒有匯入：照樣匯入會漏掉一筆。',
      { what },
    ),
  );

/**
 * Trade `n` of the file and trade `k` here are of one day, and `k` was changed here. The file has not both on that
 * day, so nothing says which was first. `there`: it has `k`, but on another day, in another account or of another security.
 */
const orderUnknown = (n: number, k: number, date: string, there: boolean): Error => {
  const which = { n, k, date };
  return new ImportRefused(
    there
      ? t('檔案裡的第 {n} 筆和這裡的第 {k} 筆，是同一天（{date}）同一檔投資的買賣，哪一筆在前，會影響剩下部位的成本。這裡的第 {k} 筆改過，日期、帳戶或投資和檔案裡的不一樣，看不出哪一筆在前，所以什麼都沒有匯入。第 {k} 筆要留著的話，在 AceMoney 也改成和這裡一樣，再匯出一次；不要了，就在這裡刪掉。', which)
      : t('檔案裡的第 {n} 筆和這裡的第 {k} 筆，是同一天（{date}）同一檔投資的買賣，哪一筆在前，會影響剩下部位的成本。這裡的第 {k} 筆改過，檔案裡已經沒有它，看不出哪一筆在前，所以什麼都沒有匯入。要匯入的話，在這裡把第 {k} 筆刪掉；還要它的話，刪掉以後在 AceMoney 重新記一次，再匯出。', which),
  );
};

/** `what`, of the file, has no number that it can have here. */
const noNumber = (what: string): Error =>
  new ImportRefused(
    t(
      '{what}沒有編號可以用，所以什麼都沒有匯入。同一天同一檔投資的買賣照編號分先後，在這裡改過的會留著原來的編號，而它該排的位置已經沒有空的編號。要匯入的話，在這裡把那一天排在它後面的買賣刪掉，照順序重新記一次，再匯入。',
      { what },
    ),
  );

export function importLedger(db: DB): ImportCounts {
  const legacy = openLegacy();
  try {
    // All of it or none: a step that fails after the clearing would leave the
    // ledger without a single imported entry.
    return db
      .transaction(() => {
        const counts = rebuild(db, legacy);
        // From here on entries can have other numbers: an agent's undo goes by this (`misplaced` in mcp/changes.ts).
        setMeta(db, 'seeded_from', 'acemoney.sqlite');
        setMeta(db, 'seeded_at', new Date().toISOString());
        return counts;
      })
      .immediate();
  } finally {
    legacy.close();
  }
}

/** Entries and schedules of the file that are passed over: by the number each has in it, the one it has here. NULL when it is gone from here. */
interface Numbers {
  entries: Map<number, number | null>;
  bills: Map<number, number | null>;
}
type Kind = keyof Numbers;
/** An entry or a schedule, of the file or here. */
interface Named {
  id: number;
  uid: string | null;
  date: string;
}

/**
 * What is not taken from the file: the entries and schedules that were edited or
 * posted here, for importing them would put back the very value that was
 * corrected, and those that were deleted here, whose row is gone, so that only
 * `deleted_imports` says so.
 *
 * The uid says which one of the file that is, the number does not:
 * tools/convert.py counts the entries, so one added or deleted in AceMoney moves
 * those that follow. And it says so only when no other one has it, neither in the
 * file nor among what the last import left here. Where it does not, the file is
 * refused. To pass over whatever has that uid, or stands where the entry once
 * stood, loses an entry that nobody touched; to pass over nothing brings one in
 * twice. That goes for a file that looks unchanged too: where the entry stood
 * there can be another one now.
 */
function passedOver(db: DB, legacy: DB): Record<'kept' | 'deleted', Numbers> {
  const last = legacy.prepare('SELECT COALESCE(MAX(id), 0) FROM transactions').pluck().get() as number;
  if (last >= APP_ID_BASE)
    throw new ImportRefused(
      t('檔案裡有編號 {n} 的分錄，而從 {base} 開始是在這裡記的帳的編號。目前不能匯入這麼大的檔案，所以什麼都沒有匯入。', { n: last, base: APP_ID_BASE }),
    );
  // It would pass for one made here (`isImportedBill`) as soon as it is changed here, and come back once it is deleted.
  const local = legacy.prepare('SELECT MIN(id) FROM bills WHERE uid IS NULL AND id >= ?').pluck().get(APP_BILL_BASE) as number | null;
  if (local !== null)
    throw new ImportRefused(
      t(
        '檔案裡的第 {n} 個排程沒有識別碼（UID），編號又和在這裡建立的排程一樣從 {base} 開始，所以什麼都沒有匯入：在這裡改過或刪掉它之後，會看不出它是檔案裡的那一個，刪掉的又會回來。',
        { n: local, base: APP_BILL_BASE },
      ),
    );

  // The template of a schedule is not an entry. It goes with its schedule, and has the uid that all of them have.
  const SQL: Record<Kind, string> = { entries: 'SELECT id, uid, date FROM transactions WHERE bill_id IS NULL', bills: 'SELECT id, uid, next_date AS date FROM bills WHERE 1' };
  const byUid = (from: DB, kind: Kind, and = ''): Map<string, Named[]> => {
    const m = new Map<string, Named[]>();
    for (const r of from.prepare(SQL[kind] + and).all() as Named[]) if (ownUid(r.uid)) m.set(r.uid, [...(m.get(r.uid) ?? []), r]);
    return m;
  };
  const inFile = { entries: byUid(legacy, 'entries'), bills: byUid(legacy, 'bills') };
  const LAST = " AND origin = 'acemoney'";
  const untouched = { entries: byUid(db, 'entries', LAST), bills: byUid(db, 'bills', LAST) };
  /** Add the one of the file that has this uid to `to`; it may be gone from there. `here`: what has it here, and `id` its number. */
  const find = (to: Numbers, uid: string | null, kinds: Kind[], here: string, id: number | null): void => {
    if (!ownUid(uid)) throw nameless(here);
    const there = kinds.flatMap((kind) => (inFile[kind].get(uid) ?? []).map((r) => ({ kind, r })));
    const [one] = there;
    if (!one) return;
    if (there.length > 1 || kinds.some((kind) => untouched[kind].has(uid))) throw oneOfSeveral(ofFile[one.kind](one.r));
    to[one.kind].set(one.r.id, id);
  };

  const kept: Numbers = { entries: new Map(), bills: new Map() };
  for (const r of (db.prepare("SELECT * FROM transactions WHERE origin = 'app' AND adopted = 1 AND bill_id IS NULL").all() as EntryRow[]).filter(isImported))
    find(kept, r.uid, ['entries'], t('這裡的第 {n} 筆分錄（{date}）', { n: r.id, date: r.date }), r.id);
  for (const b of (db.prepare(`${SQL.bills} AND origin = 'app'`).all() as Named[]).filter(isImportedBill))
    find(kept, b.uid, ['bills'], t('這裡的第 {n} 個排程（{date}）', { n: b.id, date: b.date }), b.id);
  const deleted: Numbers = { entries: new Map(), bills: new Map() };
  // The record does not say whether it was an entry or a schedule. One from before migration 11 can stand for both.
  for (const d of db.prepare('SELECT uid, date FROM deleted_imports').all() as Array<{ uid: string; date: string | null }>)
    find(deleted, d.uid, ['entries', 'bills'], t('在這裡刪掉的一筆（{date}）', { date: d.date ?? '?' }), null);
  return { kept, deleted };
}

/** How a refusal names one of the file. */
const ofFile: Record<Kind, (r: { id: number; date: string }) => string> = {
  entries: (r) => t('檔案裡第 {n} 筆分錄（{date}）', { n: r.id, date: r.date }),
  bills: (r) => t('檔案裡第 {n} 個排程（{date}）', { n: r.id, date: r.date }),
};

/** A schedule of the file, or as the last import wrote it here. */
interface Schedule {
  id: number;
  uid: string | null;
  next_date: string;
  frequency: string;
  automatic: number;
  number_of_payments: number | null;
}
interface Trade {
  security_id: number;
  type: string;
  quantity: string | null;
  price: string | null;
  commission: string | null;
  dividend: string | null;
}
/** The same for an entry or the template of a schedule, with all that hangs on it. */
interface Entry {
  id: number;
  uid: string | null;
  date: string;
  type: string;
  amount: number;
  transfer_amount: number | null;
  comment: string | null;
  account_id: number;
  state: string | null;
  to_account_id: number | null;
  to_state: string | null;
  payee_id: number | null;
  bill_id: number | null;
  category_id: number | null;
  tags: number[];
  trade: Trade | null;
}

interface Contents {
  bills: Schedule[];
  entries: Entry[];
}

/** All of the file, or of what the last import wrote here, in the order of the numbers. */
function contents(from: DB, file: boolean): Contents {
  const [last, category, trades] = file
    ? ['', 'category_id', 'SELECT transaction_id, investment_id AS security_id, type, count AS quantity, price, commission, dividend FROM investment_transactions']
    : [
        " WHERE origin = 'acemoney'",
        '(SELECT category_id FROM transaction_splits s WHERE s.transaction_id = transactions.id) AS category_id',
        'SELECT transaction_id, security_id, type, quantity, price, commission, dividend FROM trades',
      ];
  const tradeOf = new Map((from.prepare(trades).all() as Array<Trade & { transaction_id: number }>).map(({ transaction_id, ...r }) => [transaction_id, r]));
  const tagsOf = new Map<number, number[]>();
  for (const r of from.prepare('SELECT transaction_id, tag_id FROM transaction_tags ORDER BY tag_id').all() as Array<{ transaction_id: number; tag_id: number }>)
    tagsOf.set(r.transaction_id, [...(tagsOf.get(r.transaction_id) ?? []), r.tag_id]);
  return {
    // AceMoney writes 0 for "no end date"; this app writes NULL, and reads 0
    // as "no instalments left". Carrying its 0 across would retire every
    // imported bill on sight -- both mortgages, the salary, the rosca.
    bills: from
      .prepare(`SELECT id, uid, next_date, frequency, automatic, NULLIF(number_of_payments, 0) AS number_of_payments FROM bills${last} ORDER BY id`)
      .all() as Schedule[],
    entries: (
      from
        .prepare(
          `SELECT id, uid, date, type, amount, transfer_amount, comment, account_id, state,
                  to_account_id, to_state, payee_id, bill_id, ${category} FROM transactions${last} ORDER BY id`,
        )
        .all() as Entry[]
    ).map((e) => ({ ...e, tags: tagsOf.get(e.id) ?? [], trade: tradeOf.get(e.id) ?? null })),
  };
}

/** For the trades of one day, account and security it matters which was first. A dividend moves no units. */
const traded = (date: string, account: number, trade: { security_id: number; type: string } | null): Traded | null =>
  trade && trade.type !== 'dividend' ? { day: `${date} ${account} ${trade.security_id}`, out: trade.type === 'sell' || trade.type === 'remove_shares' } : null;

const byUid = (uid: string | null): string | null => (ownUid(uid) ? `uid ${uid}` : null);
/** All that one says but for its number, and that without the category, which can be from here (corrections.ts). */
const says = ({ id: _, bill_id: _b, category_id, ...e }: Entry): [string, string] => [JSON.stringify([e, category_id]), JSON.stringify(e)];

/** `schedule`: the number that the schedule of a template has here. */
const numberedEntry = (e: Entry, schedule: number | null): Numbered => ({
  id: e.id,
  // All templates have one uid.
  name: e.bill_id === null ? byUid(e.uid) : `template of ${schedule}`,
  says: says(e),
  trade: e.bill_id === null ? traded(e.date, e.account_id, e.trade) : null,
});
function numberedBills({ bills, entries }: Contents): Numbered[] {
  const template = new Map(entries.filter((e) => e.bill_id !== null).map((e) => [e.bill_id, says(e)]));
  return bills.map(({ id, ...b }) => ({ id, name: byUid(b.uid), says: [0, 1].map((k) => JSON.stringify([b, template.get(id)?.[k]])) as [string, string], trade: null }));
}

/** The entries that an agent changed or deleted. An undo brings them back under the number that they had (the journal of mcp/changes.ts). */
const CAN_RETURN = `SELECT r.value ->> 'id' FROM import_batches b, json_each(b.mapping, '$.journal.before.transactions') r WHERE b.kind = 'agent' AND b.undone_at IS NULL`;

/**
 * The numbers here for `write`, which is `file` without what is passed over. Now
 * only what stays is on the ledger: `kept` has the entries of the file among
 * that, and `before` is what the last import wrote and this one has cleared.
 */
function numbersHere(db: DB, file: Contents, write: Contents, before: Contents, kept: Numbers['entries']): Record<Kind, Map<number, number>> {
  const inUse = (sql: string) => db.prepare(sql).pluck().all() as number[];
  const found = (kind: Kind, r: Numbering): Map<number, number> => {
    if ('numbers' in r) return r.numbers;
    const n = r.item.id;
    const date = kind === 'bills' ? write.bills.find((b) => b.id === n)!.next_date : write.entries.find((e) => e.id === n)!.date;
    throw r.beside ? orderUnknown(n, r.beside.id, date, !!r.beside.inFile) : noNumber(ofFile[kind]({ id: n, date }));
  };
  const bills = found('bills', numbersFor(numberedBills(write), numberedBills(before), [], inUse('SELECT id FROM bills'), APP_BILL_BASE));

  const inFile = new Map(file.entries.map((e) => [e.id, numberedEntry(e, e.bill_id === null ? null : (bills.get(e.bill_id) ?? null))]));
  const keptAs = new Map([...kept].map(([n, id]) => [id, inFile.get(n)]));
  const stays = (
    db.prepare('SELECT t.*, d.security_id, d.type AS trade FROM trades d JOIN transactions t ON t.id = d.transaction_id WHERE t.bill_id IS NULL').all() as Array<
      EntryRow & { security_id: number; trade: string }
    >
  ).flatMap((r): Stays[] => {
    // What was recorded here has a higher number than all of the file, and came after them.
    const trade = isImported(r) ? traded(r.date, r.account_id, { security_id: r.security_id, type: r.trade }) : null;
    return trade ? [{ id: r.id, trade, inFile: keptAs.get(r.id) }] : [];
  });
  const entries = found(
    'entries',
    numbersFor(
      write.entries.map((e) => inFile.get(e.id)!),
      before.entries.map((e) => numberedEntry(e, e.bill_id)),
      stays,
      inUse(`SELECT id FROM transactions UNION ${CAN_RETURN}`),
      APP_ID_BASE,
    ),
  );
  return { bills, entries };
}

function rebuild(db: DB, legacy: DB): ImportCounts {
  // A schedule with a row of the app's -- a posting, the record of one that was
  // undone, or the template that was edited here -- is the app's now,
  // as one is that was skipped or set by a card statement (recurring.ts takeOver).
  // The file would bring back the old amount and the dates already paid, and the
  // row under a posting cannot be taken away.
  db.exec(`
    UPDATE bills SET origin = 'app' WHERE origin = 'acemoney' AND id IN (${CHANGED_BILLS});
    UPDATE transactions SET origin = 'app' WHERE origin = 'acemoney' AND bill_id IN (SELECT id FROM bills WHERE origin = 'app');`);

  // While what the last import wrote is still here.
  const { kept, deleted } = passedOver(db, legacy);
  const before = contents(db, false);

  // Then child-first, so foreign keys never dangle. Only AceMoney-sourced rows are
  // cleared. Anything entered in this app stays -- re-importing must never eat
  // the entries made since the last export.
  db.exec(`
    DELETE FROM trades WHERE transaction_id IN (SELECT id FROM transactions WHERE origin = 'acemoney');
    DELETE FROM transaction_tags WHERE transaction_id IN (SELECT id FROM transactions WHERE origin = 'acemoney');
    DELETE FROM transaction_splits WHERE transaction_id IN (SELECT id FROM transactions WHERE origin = 'acemoney');
    DELETE FROM transactions WHERE origin = 'acemoney';
    DELETE FROM bills WHERE origin = 'acemoney';`);

  const currencyById = new Map<number, string>(
    (legacy.prepare('SELECT id, code FROM currencies').all() as Array<{ id: number; code: string }>).map((c) => [
      c.id,
      c.code,
    ]),
  );
  const securityByLegacy = new Map<number, number>(
    (
      db.prepare('SELECT id, legacy_id FROM securities WHERE legacy_id IS NOT NULL').all() as Array<{
        id: number;
        legacy_id: number;
      }>
    ).map((s) => [s.legacy_id, s.id]),
  );

  const counts: ImportCounts = {
    accounts: 0,
    categories: 0,
    categoriesMerged: 0,
    roles: 0,
    transactions: 0,
    splits: 0,
    trades: 0,
    tags: 0,
    bills: 0,
    adopted: 0,
    deleted: 0,
  };

  /** AceMoney category id -> the id it is stored under here. */
  const categoryId = new Map<number, number>();
  /** Categories this run inserted (not upserted): they get roles by name, below. */
  const newCategories = new Set<number>();

  db.transaction(() => {
    const groups = legacy.prepare('SELECT id, uid, name FROM account_groups').all() as Array<{
      id: number;
      uid: string;
      name: string;
    }>;
    const insGroup = db.prepare(
      `INSERT INTO account_groups (id, uid, name) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET uid=excluded.uid, name=excluded.name`,
    );
    for (const g of groups) insGroup.run(g.id, g.uid, g.name);
    const groupName = new Map(groups.map((g) => [g.id, g.name]));

    const insBank = db.prepare(
      `INSERT INTO banks (id, uid, name) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET uid=excluded.uid, name=excluded.name`,
    );
    for (const b of legacy.prepare('SELECT id, uid, name FROM banks').all() as Array<{
      id: number;
      uid: string;
      name: string;
    }>) {
      insBank.run(b.id, b.uid, b.name);
    }

    // Upserted rather than deleted: app-entered transactions point at these ids.
    const insAcc = db.prepare(
      `INSERT INTO accounts (id, uid, name, group_id, bank_id, currency, asset_class,
                             initial_balance, is_closed, comment, import_name, deposit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET uid=excluded.uid, group_id=excluded.group_id,
         bank_id=excluded.bank_id, currency=excluded.currency,
         initial_balance=excluded.initial_balance, comment=excluded.comment,
         -- Fields the user has edited here win over the import, permanently.
         name = CASE WHEN accounts.name_overridden = 1 THEN accounts.name ELSE excluded.name END,
         -- Closing an account here has to stick too. A structured note that matures
         -- after the last AceMoney export is still open in that frozen file, so without this guard
         -- "npm run seed" would quietly reopen a settled product.
         -- (No backticks in here: this SQL lives in a template literal.)
         is_closed = CASE WHEN accounts.closed_overridden = 1
                          THEN accounts.is_closed ELSE excluded.is_closed END,
         asset_class = CASE WHEN accounts.class_overridden = 1
                            THEN accounts.asset_class ELSE excluded.asset_class END,
         import_name = excluded.import_name`,
    );
    for (const a of legacy
      .prepare('SELECT id, uid, name, group_id, bank_id, currency_id, initial_balance, is_closed, comment FROM accounts')
      .all() as Array<{
      id: number;
      uid: string;
      name: string;
      group_id: number;
      bank_id: number | null;
      currency_id: number;
      initial_balance: number;
      is_closed: number;
      comment: string | null;
    }>) {
      const cls = accountAssetClass(a.name, groupName.get(a.group_id) ?? '');
      insAcc.run(
        a.id,
        a.uid,
        a.name,
        a.group_id,
        a.bank_id,
        currencyById.get(a.currency_id) ?? 'TWD',
        cls,
        a.initial_balance,
        a.is_closed,
        a.comment,
        a.name,
        // Set on first import only (the upsert leaves it alone afterwards), from
        // the naming convention AceMoney ledgers used for bank accounts; the
        // account form changes it.
        cls === 'cash' && a.name.startsWith('銀行') ? 1 : 0, // i18n-ignore
      );
      counts.accounts++;
    }

    const insCat = db.prepare(
      `INSERT INTO categories (id, uid, name, full_name, parent_id, budget_period) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET uid=excluded.uid, name=excluded.name, full_name=excluded.full_name,
         parent_id=excluded.parent_id, budget_period=excluded.budget_period`,
    );
    // Parents before children, so the self-reference resolves as we go.
    const cats = (
      legacy.prepare('SELECT id, uid, name, full_name, parent_id, budget_period FROM categories').all() as Array<{
        id: number;
        uid: string;
        name: string;
        full_name: string;
        parent_id: number | null;
        budget_period: string | null;
      }>
    ).sort((a, b) => a.full_name.length - b.full_name.length);
    // A category that already exists under the same full path -- the starter
    // tree from `npm run init`, or one made in the app -- is reused instead of
    // getting an AceMoney twin beside it: two 飲食:餐廳 would split every
    // report in half.
    //
    // An AceMoney id that is already in the table (an earlier import) keeps
    // being upserted as before, so re-importing never moves rows between
    // categories; and only rows that are not one of this file's ids are merge
    // targets. The target row is left untouched -- no uid is written into it,
    // because uids mean "imported" (see createCategory) -- and the mapping is
    // found again by path on every run. createCategory refuses a duplicate full
    // name, so a ledger that was only ever imported has nothing to merge.
    const legacyIds = new Set(cats.map((c) => c.id));
    const present = new Set<number>();
    const existingByPath = new Map<string, number>();
    for (const r of db.prepare('SELECT id, full_name FROM categories ORDER BY id').all() as Array<{
      id: number;
      full_name: string;
    }>) {
      present.add(r.id);
      if (!legacyIds.has(r.id) && !existingByPath.has(r.full_name)) existingByPath.set(r.full_name, r.id);
    }
    for (const c of cats) {
      const existing = present.has(c.id) ? undefined : existingByPath.get(c.full_name);
      if (existing !== undefined) {
        categoryId.set(c.id, existing);
        counts.categoriesMerged++;
        continue;
      }
      const parent = c.parent_id === null ? null : (categoryId.get(c.parent_id) ?? c.parent_id);
      insCat.run(c.id, c.uid, c.name, c.full_name, parent, c.budget_period);
      if (!present.has(c.id)) newCategories.add(c.id);
      categoryId.set(c.id, c.id);
      counts.categories++;
    }

    const insPayee = db.prepare(
      `INSERT INTO payees (id, uid, name) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET uid=excluded.uid, name=excluded.name`,
    );
    for (const p of legacy.prepare('SELECT id, uid, name FROM payees').all() as Array<{
      id: number;
      uid: string;
      name: string;
    }>) {
      insPayee.run(p.id, p.uid, p.name);
    }

    const insTag = db.prepare(
      `INSERT INTO tags (id, uid, name, color) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET uid=excluded.uid, name=excluded.name, color=excluded.color`,
    );
    for (const t of legacy.prepare('SELECT id, uid, name, color FROM tags').all() as Array<{
      id: number;
      uid: string;
      name: string;
      color: number;
    }>) {
      insTag.run(t.id, t.uid, t.name, t.color);
      counts.tags++;
    }

    // The file as it is written here, but for the numbers. A trade in something that is no security here is left out.
    const inFile = contents(legacy, true);
    const file: Contents = {
      bills: inFile.bills,
      entries: inFile.entries.map((e) => {
        const security = e.trade && securityByLegacy.get(e.trade.security_id);
        return {
          ...e,
          category_id: e.category_id === null ? null : (categoryId.get(e.category_id) ?? e.category_id),
          trade: security ? { ...e.trade!, security_id: security } : null,
        };
      }),
    };
    // The template of a schedule goes by that: all of them have the same uid.
    const has = (x: Numbers, e: Entry) => (e.bill_id === null ? x.entries.has(e.id) : x.bills.has(e.bill_id));
    const write: Contents = {
      bills: file.bills.filter((b) => !kept.bills.has(b.id) && !deleted.bills.has(b.id)),
      entries: file.entries.filter((e) => {
        if (has(kept, e)) counts.adopted++;
        else if (has(deleted, e)) counts.deleted++;
        else return true;
        return false;
      }),
    };
    const number = numbersHere(db, file, write, before, kept.entries);

    const insBill = db.prepare(
      `INSERT INTO bills (id, uid, next_date, frequency, automatic, number_of_payments, origin)
       VALUES (?, ?, ?, ?, ?, ?, 'acemoney')`,
    );
    for (const b of write.bills) {
      insBill.run(number.bills.get(b.id), b.uid, b.next_date, b.frequency, b.automatic, b.number_of_payments);
      counts.bills++;
    }

    const insTx = db.prepare(
      `INSERT INTO transactions (id, uid, date, type, amount, transfer_amount, comment,
                                 account_id, state, to_account_id, to_state, payee_id, bill_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insSplit = db.prepare(
      'INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)',
    );
    const insTxTag = db.prepare('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)');
    const insTrade = db.prepare(
      'INSERT INTO trades (transaction_id, security_id, type, quantity, price, commission, dividend) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const e of write.entries) {
      const id = number.entries.get(e.id)!;
      insTx.run(
        id,
        e.uid,
        e.date,
        e.type,
        e.amount,
        e.transfer_amount,
        e.comment,
        e.account_id,
        e.state,
        e.to_account_id,
        e.to_state,
        e.payee_id,
        e.bill_id === null ? null : (number.bills.get(e.bill_id) ?? e.bill_id),
      );
      counts.transactions++;
      if (e.category_id !== null) {
        insSplit.run(id, e.category_id, e.amount);
        counts.splits++;
      }
      // Tags and trades go with the entry that is written, and with no other. An
      // adopted one still has its own, which the clearing above leaves alone, and
      // one deleted here has no row to put them on.
      for (const tag of e.tags) insTxTag.run(id, tag);
      if (e.trade) {
        insTrade.run(id, e.trade.security_id, e.trade.type, e.trade.quantity, e.trade.price, e.trade.commission, e.trade.dividend);
        counts.trades++;
      }
    }
  })();

  // Two passes that need the trades to exist first.
  //
  // 1. Accounts the name rules could not place (a bare ticker, or a fund named without its class prefix) are
  //    settled by how their holdings are priced.
  // 2. Securities then inherit the class of the account holding them, so a
  //    security and its account can never disagree.
  const reclassified = db.transaction(() => {
    let n = 0;
    const setClass = db.prepare('UPDATE accounts SET asset_class = ? WHERE id = ?');
    for (const r of db
      .prepare(
        `SELECT a.id, s.quote_source AS source, COUNT(*) AS n
           FROM accounts a
           JOIN transactions t ON t.account_id = a.id
           JOIN trades tr ON tr.transaction_id = t.id
           JOIN securities s ON s.id = tr.security_id
          WHERE a.asset_class = 'other'
          GROUP BY a.id, s.quote_source
          ORDER BY a.id, n DESC`,
      )
      .all() as Array<{ id: number; source: string; n: number }>) {
      const cls = classFromQuoteSource(r.source);
      if (cls) {
        setClass.run(cls, r.id);
        n++;
      }
    }
    // A security belongs to the account that holds it, decided by the trades that
    // move shares -- not by row count over every trade type.
    //
    // A `dividend` trade sits on the *bank* the payment landed in and moves no
    // shares. Counting those, a monthly-distribution fund with one buy on its fund
    // account and five years of dividends paid into a bank account scores 60 to 1
    // for the bank, and the whole fund is filed as cash -- inflating the one number
    // that says how much is actually free to deploy. Every fund that pays out to
    // a bank goes the same way.
    db.exec(
      `UPDATE securities SET asset_class = COALESCE((
         SELECT a.asset_class FROM trades tr
           JOIN transactions t ON t.id = tr.transaction_id
           JOIN accounts a ON a.id = t.account_id
          WHERE tr.security_id = securities.id
            AND tr.type IN ('buy', 'sell', 'add_shares', 'remove_shares')
          GROUP BY a.id ORDER BY COUNT(*) DESC LIMIT 1
       ), asset_class)`,
    );
    return n;
  })();
  void reclassified;

  // Categories this import added get the roles their AceMoney names imply
  // (salary, distributions, mortgage legs, ...). Existing categories keep the
  // roles they have, so a role removed in the app stays removed.
  counts.roles = applyImportRoles(db, newCategories);
  return counts;
}
