/**
 * Copy the whole ledger out of the AceMoney import into the app database.
 *
 * Ids are carried across unchanged so a re-import is idempotent and so anything
 * already pointing at a transaction keeps pointing at the same one. Categories
 * arrive as a single category_id per transaction; they land in
 * `transaction_splits` because that is where categories live from here on, and
 * a one-line split is just the degenerate case.
 */
import type { DB } from './db.js';
import { openLegacy } from './db.js';
import { classFromQuoteSource, classify } from './seed.js';
import { applyImportRoles } from './roles.js';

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

export function importLedger(db: DB): ImportCounts {
  const legacy = openLegacy();

  // Child-first, so foreign keys never dangle mid-rebuild. bond_terms points at
  // accounts, so it has to go before them and be re-seeded afterwards.
  //
  // Only AceMoney-sourced transactions are cleared. Anything entered in this app
  // stays -- re-importing must never eat the entries made since the last export.
  db.exec(`
    DELETE FROM trades WHERE transaction_id IN (SELECT id FROM transactions WHERE origin = 'acemoney');
    DELETE FROM transaction_tags WHERE transaction_id IN (SELECT id FROM transactions WHERE origin = 'acemoney');
    DELETE FROM transaction_splits WHERE transaction_id IN (SELECT id FROM transactions WHERE origin = 'acemoney');
    DELETE FROM transactions WHERE origin = 'acemoney';
    DELETE FROM bills WHERE origin = 'acemoney'; DELETE FROM bond_terms;`)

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

    const insBill = db.prepare(
      `INSERT INTO bills (id, uid, next_date, frequency, automatic, number_of_payments, origin)
       VALUES (?, ?, ?, ?, ?, ?, 'acemoney')`,
    );
    // Bills deleted here on purpose, by the same rule as transactions: the row
    // is gone, so the decision can only live in its uid.
    const deletedBillUids = new Set(
      (db.prepare('SELECT uid FROM deleted_imports').all() as Array<{ uid: string }>).map((r) => r.uid),
    );
    // Imported bills the app has since taken over (the statement autopay sets
    // their amount or skips an occurrence): origin 'app', uid kept. The delete
    // above left them, and importing them again would collide on their id or
    // put back what was changed -- so they, and their templates, are skipped.
    const keptBillUids = new Set(
      (db.prepare("SELECT uid FROM bills WHERE origin = 'app' AND uid IS NOT NULL").all() as Array<{ uid: string }>).map((r) => r.uid),
    );
    const skippedBillIds = new Set<number>();
    const keptBillIds = new Set<number>();
    for (const b of legacy
      .prepare('SELECT id, uid, next_date, frequency, automatic, number_of_payments FROM bills')
      .all() as Array<{
      id: number;
      uid: string;
      next_date: string;
      frequency: string;
      automatic: number;
      number_of_payments: number;
    }>) {
      if (keptBillUids.has(b.uid)) {
        keptBillIds.add(b.id);
        continue;
      }
      if (deletedBillUids.has(b.uid)) {
        // Its template transaction has to go too, and cannot be matched on uid:
        // every template shares 00000000-0000-0000-0000-000000000000. Collect
        // the legacy bill id and skip by bill_id below -- otherwise the insert
        // hits the bill_id foreign key and aborts the whole import.
        skippedBillIds.add(b.id);
        continue;
      }
      // AceMoney writes 0 for "no end date"; this app writes NULL, and reads 0
      // as "no instalments left". Carrying its 0 across would retire every
      // imported bill on sight -- both mortgages, the salary, the rosca.
      insBill.run(b.id, b.uid, b.next_date, b.frequency, b.automatic, b.number_of_payments || null);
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
    // Rows edited in this app were adopted: they kept their AceMoney uid but
    // are app-owned now. Re-importing them would restore the very value that
    // was corrected, so they are skipped and counted separately.
    const adoptedUids = new Set(
      (
        db.prepare("SELECT uid FROM transactions WHERE adopted = 1 AND uid IS NOT NULL").all() as Array<{
          uid: string;
        }>
      ).map((r) => r.uid),
    );
    const adoptedIds = new Set(
      (db.prepare('SELECT id FROM transactions WHERE adopted = 1').all() as Array<{ id: number }>).map((r) => r.id),
    );
    // Rows deleted here on purpose. The row itself is gone, so the only place
    // the decision can live is its uid -- restoring it would make the deletion
    // look like it had silently undone itself.
    const deletedUids = new Set(
      (db.prepare('SELECT uid FROM deleted_imports').all() as Array<{ uid: string }>).map((r) => r.uid),
    );
    for (const t of legacy
      .prepare(
        `SELECT id, uid, date, type, amount, transfer_amount, comment, account_id, state,
                to_account_id, to_state, category_id, payee_id, bill_id FROM transactions`,
      )
      .all() as Array<{
      id: number;
      uid: string;
      date: string;
      type: string;
      amount: number;
      transfer_amount: number | null;
      comment: string | null;
      account_id: number;
      state: string | null;
      to_account_id: number | null;
      to_state: string | null;
      category_id: number | null;
      payee_id: number | null;
      bill_id: number | null;
    }>) {
      if (t.bill_id !== null && keptBillIds.has(t.bill_id)) {
        counts.adopted++;
        adoptedIds.add(t.id);
        continue;
      }
      if (deletedUids.has(t.uid) || (t.bill_id !== null && skippedBillIds.has(t.bill_id))) {
        counts.deleted++;
        continue;
      }
      if (adoptedUids.has(t.uid) || adoptedIds.has(t.id)) {
        counts.adopted++;
        continue;
      }
      insTx.run(
        t.id,
        t.uid,
        t.date,
        t.type,
        t.amount,
        t.transfer_amount,
        t.comment,
        t.account_id,
        t.state,
        t.to_account_id,
        t.to_state,
        t.payee_id,
        t.bill_id,
      );
      counts.transactions++;
      if (t.category_id !== null) {
        insSplit.run(t.id, categoryId.get(t.category_id) ?? t.category_id, t.amount);
        counts.splits++;
      }
    }

    const insTxTag = db.prepare('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)');
    for (const r of legacy.prepare('SELECT transaction_id, tag_id FROM transaction_tags').all() as Array<{
      transaction_id: number;
      tag_id: number;
    }>) {
      // Same reason as the trades below: an adopted row keeps its tags too.
      if (adoptedIds.has(r.transaction_id)) continue;
      insTxTag.run(r.transaction_id, r.tag_id);
    }

    const insTrade = db.prepare(
      'INSERT INTO trades (transaction_id, security_id, type, quantity, price, commission, dividend) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const r of legacy
      .prepare('SELECT transaction_id, investment_id, type, count, price, commission, dividend FROM investment_transactions')
      .all() as Array<{
      transaction_id: number;
      investment_id: number;
      type: string;
      count: string | null;
      price: string | null;
      commission: string | null;
      dividend: string | null;
    }>) {
      const sid = securityByLegacy.get(r.investment_id);
      if (!sid) continue;
      // The transaction was adopted, so it -- and its trade -- were kept. The
      // delete above only clears trades belonging to `origin = 'acemoney'` rows,
      // and an adopted row is `origin = 'app'`, so re-inserting here collided on
      // the primary key and aborted the whole import. It only took editing a
      // transaction that had a trade attached, which is an ordinary thing to do.
      if (adoptedIds.has(r.transaction_id)) continue;
      insTrade.run(r.transaction_id, sid, r.type, r.count, r.price, r.commission, r.dividend);
      counts.trades++;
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

  legacy.close();
  return counts;
}
