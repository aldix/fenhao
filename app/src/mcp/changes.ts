/**
 * Agent writes beyond plain entries: investment trades, dividends and coupons,
 * and edits and deletes of existing entries. Same two phases as drafts.ts:
 * propose runs the real write function inside a rolled-back transaction,
 * confirm runs it again inside the batch transaction with the baseline check.
 *
 * Every write goes through the function the web form uses, never a copy:
 *
 *   propose_trade     addEntry with a trade (the 記一筆 form's investment panel),
 *                     including its 資金來源 funding leg
 *   propose_dividend  postDividend (配息 page) / postCoupon (債券 page)
 *   propose_edit      addEntry with an id (the edit form), so what may change is
 *                     the form's rule (edit-policy.ts), and an imported row is
 *                     adopted exactly as the form adopts it
 *   propose_delete    deleteEntry (every delete button), so a posted bill is
 *                     unposted, a pair goes as a pair, an imported row is
 *                     remembered in deleted_imports
 *
 * ## Undo
 *
 * Trades and dividends add rows: the batch tags the first row, and undo deletes
 * it through deleteEntry, which takes its pair with it (as for bill postings).
 *
 * Edits and deletes change rows that already exist, so there is nothing new to
 * delete. Confirm keeps a journal with the batch (import_batches.mapping): every
 * row of the affected group (transactions, splits, trades, tags) as it was, as
 * it is after the write, the deleted_imports records the write added and, for an
 * unposted bill, the record of the posting before and after and, when the
 * schedule moved, the bill row too. Undo puts the old rows back
 * with their own ids (a split under a new one when its own is in use) and
 * removes those deleted_imports records -- but only if
 * nothing changed since: if the rows (or the bill) no longer match the "after"
 * picture, someone edited them later and undo refuses rather than overwrite it.
 * It also refuses to put a row back among rows it did not belong to (`crowded`),
 * a posting whose period has another one by now, or a trade on a day of which an
 * AceMoney import since has left no telling what came first (`misplaced`).
 *
 * ## The price of a fund buy
 *
 * A proposal that records a fund buy, or moves one to another day, compares its
 * price with the fund's own quote as the web form does (src/fund-price.ts). The
 * comparison is in the preview (`price_check`), as a warning where the price is
 * far off or was not compared, and its key is kept with the draft: confirm
 * compares again and refuses a draft for which the comparison is another one.
 */
import { getMeta, type DB } from '../db.js';
import * as D from '../decimal.js';
import {
  addEntry,
  APP_ID_BASE,
  deleteEntry,
  payeeIdFor,
  resolveCategory,
  TRADE_ACCOUNT_CLASSES,
  TRADE_KINDS,
  tradeAmount,
  type EntryInput,
} from '../entry.js';
import { editChanges, editPolicy, mortgageGap, type EditField, type EditPolicy, type EntryEdit } from '../edit-policy.js';
import { entryGroup, removeRows } from '../entry-group.js';
import { ownUid, undoPlan, type Stays, type UndoPlan } from '../recurring.js';
import { fundPrice, newFundPrice, type FundPrice } from '../fund-price.js';
import { postDividend } from '../dividends.js';
import { postCoupon } from '../coupons.js';
import { cashBalances, shareCounts } from '../networth.js';
import { amt, findAccount, qty, today, type ToolResult } from './read.js';
import type { Principal } from './tokens.js';
import { balancesOf, baselineDate, CONFIRM_HINT, cleanAmount, DraftError, dryRun, NAMELESS, storeDraft } from './drafts.js';

export type ChangeKind = 'trade' | 'dividend' | 'edit' | 'delete';
const KINDS: ChangeKind[] = ['trade', 'dividend', 'edit', 'delete'];
export const isChangeKind = (k: string): k is ChangeKind => (KINDS as string[]).includes(k);

type Row = Record<string, unknown>;

/** Every row of a group of transactions, as stored. */
interface Snapshot {
  transactions: Row[];
  splits: Row[];
  trades: Row[];
  tags: Row[];
  /** coupon_postings naming these rows; absent when there are none (and in journals written before it existed). */
  coupons?: Row[];
  /** bill_posting_rows naming these rows; absent as above. */
  posted?: Row[];
}

export interface Journal {
  kind: 'edit' | 'delete';
  before: Snapshot;
  after: Snapshot;
  /** The records this write added to deleted_imports (an imported row deleted, EntryResult.remembered). Journals from before migration 11 name the uid. */
  deleted_imports: Array<number | string>;
  /** A posted bill's schedule, when deleting the posting moved it (in older journals also when it did not). */
  bill: { id: number; before: Row; after: Row } | null;
  /** What a deleted posting was posted from: the schedule, told by its uid too, and the posting's record. Absent in older journals. */
  posting?: { bill: { id: number; uid: unknown }; record: { before: Row; after: Row } | null };
  /** What stood beside a trade in `before`, under the numbers of that time (`besides`). Absent when nothing did, and in older journals. */
  beside?: Beside[];
  /** The date of the last AceMoney import before this. Absent in older journals. */
  imported?: string | null;
}

/** A trade of an AceMoney file on the day of trade `of`, in its account and of its security. */
interface Beside {
  of: number;
  id: number;
  uid: string | null;
}

export const journalSize = (j: Journal): number => j.before.transactions.length;

const QTY = /^\d+(\.\d+)?$/;

function snapshot(db: DB, ids: number[]): Snapshot {
  const list = [...new Set(ids)].sort((a, b) => a - b);
  if (!list.length) return { transactions: [], splits: [], trades: [], tags: [] };
  const marks = list.map(() => '?').join(', ');
  const all = (sql: string) => db.prepare(sql).all(...list) as Row[];
  const coupons = all(`SELECT * FROM coupon_postings WHERE transaction_id IN (${marks}) ORDER BY account_id, coupon_date`);
  const posted = all(`SELECT * FROM bill_posting_rows WHERE transaction_id IN (${marks}) ORDER BY transaction_id`);
  return {
    transactions: all(`SELECT * FROM transactions WHERE id IN (${marks}) ORDER BY id`),
    splits: all(`SELECT * FROM transaction_splits WHERE transaction_id IN (${marks}) ORDER BY id`),
    trades: all(`SELECT * FROM trades WHERE transaction_id IN (${marks}) ORDER BY transaction_id`),
    tags: all(`SELECT * FROM transaction_tags WHERE transaction_id IN (${marks}) ORDER BY transaction_id, tag_id`),
    // Only when there are some, so a journal written before these tables
    // existed still compares equal to the rows it describes.
    ...(coupons.length ? { coupons } : {}),
    ...(posted.length ? { posted } : {}),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The rows that go together with `id`: what deleteEntry deletes, and what a journal has to hold. */
const groupOf = (db: DB, id: number): number[] => entryGroup(db, id)?.rows.map((r) => r.id) ?? [];

const TABLE_COLUMNS = new Map<string, Set<string>>();
function columnsOf(db: DB, table: string): Set<string> {
  let c = TABLE_COLUMNS.get(table);
  if (!c) {
    c = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((x) => x.name));
    TABLE_COLUMNS.set(table, c);
  }
  return c;
}

function knownColumns(db: DB, table: string, row: Row): string[] {
  const known = columnsOf(db, table);
  const cols = Object.keys(row);
  for (const c of cols) if (!known.has(c)) throw new DraftError(`journal names an unknown column ${table}.${c}; refusing to restore`);
  return cols;
}

function insertRow(db: DB, table: string, row: Row): void {
  const cols = knownColumns(db, table, row);
  db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c] as never));
}

/** The row with this id, every column as in the journal. */
function updateRow(db: DB, table: string, row: Row): void {
  const cols = knownColumns(db, table, row).filter((c) => c !== 'id');
  db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => row[c] as never), row.id as never);
}

/**
 * One day of a bill holds one posting: that is how the rows of an older one are
 * found, and the app writes no other. The rows of a pair are found by its pair
 * id. A row that goes back to a day another posting of the bill has taken in the
 * meantime could not be told from that one, and the next delete would refuse or
 * remove both. Only rows that get another link than they have now are looked at:
 * what already stood side by side may stay so.
 */
function crowded(db: DB, j: Journal): string | null {
  const now = new Map(j.after.transactions.map((r) => [r.id, r]));
  const mine = JSON.stringify([...j.before.transactions, ...j.after.transactions].map((r) => r.id));
  const moves = (r: Row, ...cols: string[]) => !now.has(r.id) || cols.some((c) => now.get(r.id)![c] !== r[c]);
  const other = (where: string, ...a: unknown[]) =>
    (db.prepare(`SELECT id FROM transactions WHERE ${where} AND bill_id IS NULL AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY id`).get(...a, mine) as { id: number } | undefined)?.id;
  for (const r of j.before.transactions) {
    const onDay = r.from_bill !== null && moves(r, 'from_bill', 'date') ? other('from_bill = ? AND date = ?', r.from_bill, r.date) : undefined;
    if (onDay !== undefined)
      return `recurring bill ${r.from_bill} has another posting on ${r.date} now (#${onDay}); with #${r.id} back on that day the two could not be told apart, and deleting one would delete both. Move or delete #${onDay} first, then undo again.`;
    const inPair = r.pair_id !== null && moves(r, 'pair_id') ? other('pair_id = ?', r.pair_id) : undefined;
    if (inPair !== undefined) return `entry #${inPair} is linked to the rows this would restore (pair ${r.pair_id}) and was not before; delete it first, then undo again.`;
  }
  return null;
}

/**
 * The trades of AceMoney files beside those of `s` that are of one too. What was
 * recorded here has a higher number than all of them, and keeps it.
 */
function besides(db: DB, s: Snapshot): Array<Beside & { sale: boolean }> {
  const day = db.prepare(
    `SELECT t.id, t.uid, d.type FROM trades d JOIN transactions t ON t.id = d.transaction_id
      WHERE t.date = ? AND t.account_id = ? AND d.security_id = ? AND d.type <> 'dividend' AND t.bill_id IS NULL
        AND t.id < ${APP_ID_BASE} AND t.id NOT IN (SELECT value FROM json_each(?)) ORDER BY t.id`,
  );
  const mine = JSON.stringify(s.transactions.map((r) => r.id));
  const out = (type: unknown) => type === 'sell' || type === 'remove_shares';
  return s.trades.flatMap((d) => {
    const r = s.transactions.find((x) => x.id === d.transaction_id)!;
    const of = Number(r.id);
    if (of >= APP_ID_BASE || d.type === 'dividend') return [];
    return (day.all(r.date, r.account_id, d.security_id, mine) as Array<{ id: number; uid: string | null; type: string }>).map((x) => ({
      of,
      id: x.id,
      uid: x.uid,
      sale: out(x.type) || out(d.type),
    }));
  });
}

const lastImport = (db: DB): string | null => getMeta(db, 'seeded_at') ?? null;

/** For the journal of a change to `s`, before it is made: where its trades stand, for `misplaced`. */
const standsWhere = (db: DB, s: Snapshot): Pick<Journal, 'beside' | 'imported'> => {
  const beside = besides(db, s).map(({ of, id, uid }) => ({ of, id, uid }));
  return beside.length ? { beside, imported: lastImport(db) } : { imported: lastImport(db) };
};

/**
 * Which of a day's trades came first goes by the number as well, and where one of
 * them is a sale, so does the cost of what is left (import-numbers.ts). A row
 * comes back under the number it had. An import since then may have brought others
 * to that day, or given other numbers to those it stood beside: with a uid of its
 * own a trade is the one that stood there, and on which side. `written`: when the
 * batch was.
 */
function misplaced(db: DB, j: Journal, written: string): string | null {
  const imported = lastImport(db);
  if (j.imported === undefined ? !imported || imported < written : imported === j.imported) return null;
  const place = (s: Snapshot, id: number) => {
    const r = s.transactions.find((x) => x.id === id), d = s.trades.find((x) => x.transaction_id === id);
    return [r?.date, r?.account_id, d?.security_id, d?.type];
  };
  for (const x of besides(db, j.before)) {
    // One that was edited where it stands was there for every import, which looks at this itself.
    if (!x.sale || same(place(j.before, x.of), place(j.after, x.of))) continue;
    const was = (j.beside ?? []).filter((b) => b.of === x.of && ownUid(b.uid) && b.uid === x.uid);
    if (was.length !== 1 || was[0]!.id < x.of !== x.id < x.of)
      return `trade #${x.of} would come back beside #${x.id}, of the same day, account and security, and AceMoney entries were imported since this batch was written: which of the two came first is not known any more, or would be turned round, and the cost of what is still held depends on it. Nothing was changed. If it is wanted, record it in the web UI.`;
  }
  return null;
}

/** Undo an edit or delete from its journal (see the file comment), which was written at `written`. Returns rows restored. Run it in an immediate transaction. */
export function restoreJournal(db: DB, j: Journal, written: string): number {
  const afterIds = j.after.transactions.map((r) => Number(r.id));
  const beforeIds = j.before.transactions.map((r) => Number(r.id));
  // A split is told by what it says. Its id is given out again once the row is
  // gone, and an import writes the splits of its own entries anew.
  const said = (s: Snapshot) => ({ ...s, splits: s.splits.map(({ id: _, ...r }) => r) });
  if (!same(said(snapshot(db, afterIds)), said(j.after)))
    throw new DraftError(
      `entr${afterIds.length === 1 ? 'y' : 'ies'} #${afterIds.join(', #')} changed after this batch was written; undoing it would overwrite that change. Correct it in the web UI instead.`,
    );
  const returning = j.before.transactions.filter((r) => !afterIds.includes(Number(r.id)));
  const taken = returning.map((r) => Number(r.id)).filter((id) => db.prepare('SELECT 1 FROM transactions WHERE id = ?').get(id));
  if (taken.length) throw new DraftError(`entry id #${taken.join(', #')} is in use again; the deleted rows cannot come back with their ids`);
  // Undone means that nothing of a batch is on the ledger, and it is not undone twice.
  for (const r of returning)
    if (r.import_batch && db.prepare('SELECT 1 FROM import_batches WHERE id = ? AND undone_at IS NOT NULL').get(r.import_batch as number))
      throw new DraftError(
        `entry #${r.id} was written by batch ${r.import_batch}, which was undone after this one deleted it; it does not come back, because batch ${r.import_batch} could not be undone again. Nothing was changed. If the entry is wanted after all, record it anew`,
      );
  const { bill, record } = j.posting ?? { bill: null, record: null };
  if (bill) {
    const uid = db.prepare('SELECT uid FROM bills WHERE id = ?').pluck().get(bill.id);
    if (uid === undefined || uid !== bill.uid) throw new DraftError(`recurring bill ${bill.id} was deleted since; its posting cannot come back without it`);
  }
  if (j.bill) {
    const now = db.prepare('SELECT * FROM bills WHERE id = ?').get(j.bill.id) as Row | undefined;
    if (!same(now, j.bill.after))
      throw new DraftError(`recurring bill ${j.bill.id} was posted, skipped or edited since; restoring the deleted posting could post a period twice`);
  }
  if (bill && record) {
    const { id, period } = record.before as { id: number; period: string };
    const standing = db
      .prepare(
        `SELECT m.transaction_id FROM bill_postings p JOIN bill_posting_rows m ON m.posting_id = p.id
          WHERE p.bill_id = ? AND p.period = ? AND p.kind = 'post' AND p.undone_at IS NULL ORDER BY m.transaction_id LIMIT 1`,
      )
      .pluck()
      .get(bill.id, period);
    if (standing !== undefined) throw new DraftError(`the ${period} payment of recurring bill ${bill.id} was posted again since (#${standing}); restoring the deleted posting would post it twice`);
    if (!same(db.prepare('SELECT * FROM bill_postings WHERE id = ?').get(id), record.after))
      throw new DraftError(`the record of the ${period} posting of recurring bill ${bill.id} changed since; refusing to restore`);
  }
  // A coupon period posted again since: bringing the old posting back would settle it twice.
  const reposted = (j.before.coupons ?? []).filter((c) =>
    db
      .prepare('SELECT 1 FROM coupon_postings WHERE account_id = ? AND coupon_date = ? AND transaction_id NOT IN (' + (afterIds.length ? afterIds.map(() => '?').join(', ') : 'NULL') + ')')
      .get(c.account_id as never, c.coupon_date as never, ...(afterIds as never[])),
  );
  if (reposted.length)
    throw new DraftError(`coupon ${reposted.map((c) => String(c.coupon_date)).join(', ')} was posted again since; restoring the deleted posting would post it twice`);
  const elsewhere = crowded(db, j) ?? misplaced(db, j, written);
  if (elsewhere) throw new DraftError(elsewhere);
  removeRows(db, afterIds);
  for (const r of j.before.transactions) insertRow(db, 'transactions', r);
  // With their ids, or in the same order under new ones when another entry has one of them by now.
  const inUse = j.before.splits.some((r) => db.prepare('SELECT 1 FROM transaction_splits WHERE id = ?').get(r.id as number));
  for (const { id, ...r } of j.before.splits) insertRow(db, 'transaction_splits', inUse ? r : { id, ...r });
  for (const r of j.before.trades) insertRow(db, 'trades', r);
  for (const r of j.before.tags) insertRow(db, 'transaction_tags', r);
  for (const r of j.before.coupons ?? []) insertRow(db, 'coupon_postings', r);
  for (const r of j.before.posted ?? []) insertRow(db, 'bill_posting_rows', r);
  if (j.posting?.record) updateRow(db, 'bill_postings', j.posting.record.before);
  // Its own record: another deletion can be of the same uid. An older journal means the one there was then, the first with that uid.
  for (const r of j.deleted_imports)
    db.prepare(`DELETE FROM deleted_imports WHERE id = ${typeof r === 'number' ? '?' : '(SELECT MIN(id) FROM deleted_imports WHERE uid = ?)'}`).run(r);
  if (j.bill) updateRow(db, 'bills', j.bill.before);
  return j.before.transactions.length;
}

// ---------------------------------------------------------------------------
// Lookups

/** A security by id, quote symbol or exact name. */
export function findSecurity(db: DB, ref: string | number): { id: number; name: string; currency: string; symbol: string | null } {
  const s = String(ref).trim();
  const q = 'SELECT id, name, currency, quote_symbol AS symbol FROM securities WHERE ';
  type Sec = { id: number; name: string; currency: string; symbol: string | null };
  const hit =
    (/^\d+$/.test(s) ? (db.prepare(q + 'id = ?').get(Number(s)) as Sec | undefined) : undefined) ??
    (db.prepare(q + 'name = ?').get(s) as Sec | undefined) ??
    (db.prepare(q + 'UPPER(quote_symbol) = UPPER(?) ORDER BY id').all(s) as Sec[]).at(0);
  if (hit) return hit;
  const near = (db.prepare('SELECT name FROM securities WHERE name LIKE ? OR quote_symbol LIKE ? ORDER BY name LIMIT 5').all(`%${s}%`, `%${s}%`) as Array<{ name: string }>).map((r) => r.name);
  throw new DraftError(`unknown security ${JSON.stringify(ref)}${near.length ? `; did you mean: ${near.join(', ')}` : ''} (holdings lists what is held; new securities are added in the web UI)`);
}

/** A fee or tax: like an amount, but zero is fine. */
function cleanFee(v: string | undefined, what: string): string {
  const raw = (v ?? '').replace(/[, ]/g, '');
  if (!raw || /^0*(\.0*)?$/.test(raw)) return '0';
  return cleanAmount(raw, what);
}

function cleanQty(v: string | undefined, what: string): string {
  const s = (v ?? '').replace(/[, ]/g, '');
  if (!QTY.test(s) || D.parse(s) === D.ZERO) throw new DraftError(`${what} must be a positive decimal string, like "1000" or "12.3456" (got ${JSON.stringify(v ?? '')})`);
  return s;
}

function checkDate(v: string | undefined): string {
  const d = v?.trim() || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw new DraftError('date must be YYYY-MM-DD');
  return d;
}

/** Rows as a preview shows them. An entry in several categories has them all in `split`, and no `category`. */
function describeRows(db: DB, ids: number[]): Array<Record<string, unknown>> {
  if (!ids.length) return [];
  const splits = new Map<number, Array<{ category: string | null; amount: string; memo: string | null }>>();
  for (const x of db
    .prepare(
      `SELECT sp.transaction_id AS id, c.full_name AS category, sp.amount, sp.comment AS memo
         FROM transaction_splits sp LEFT JOIN categories c ON c.id = sp.category_id
        WHERE sp.transaction_id IN (${ids.map(() => '?').join(', ')}) ORDER BY sp.id`,
    )
    .all(...ids) as Array<{ id: number; category: string | null; amount: number; memo: string | null }>)
    splits.set(x.id, [...(splits.get(x.id) ?? []), { category: x.category, amount: amt(D.fromMinor(x.amount)), memo: x.memo }]);
  return (
    db
      .prepare(
        `SELECT t.id, t.date, t.type, t.amount, t.transfer_amount, t.comment, a.name AS account, a.currency,
                ta.name AS to_account, ta.currency AS to_currency, p.name AS payee,
                tr.type AS trade, tr.quantity, tr.price, tr.commission, s.name AS security, t.origin, t.adopted
           FROM transactions t JOIN accounts a ON a.id = t.account_id
           LEFT JOIN accounts ta ON ta.id = t.to_account_id
           LEFT JOIN payees p ON p.id = t.payee_id
           LEFT JOIN trades tr ON tr.transaction_id = t.id
           LEFT JOIN securities s ON s.id = tr.security_id
          WHERE t.id IN (${ids.map(() => '?').join(', ')}) ORDER BY t.id`,
      )
      .all(...ids) as Array<{
      id: number; date: string; type: string; amount: number; transfer_amount: number | null; comment: string | null;
      account: string; currency: string; to_account: string | null; to_currency: string | null;
      payee: string | null; trade: string | null; quantity: string | null; price: string | null; commission: string | null;
      security: string | null; origin: string; adopted: number;
    }>
  ).map((r) => ({
    id: r.id,
    date: r.date,
    type: r.type,
    account: r.account,
    amount_stored: amt(D.fromMinor(r.amount)),
    currency: r.currency,
    to_account: r.to_account,
    to_amount_stored: r.to_account && r.transfer_amount !== null ? amt(D.fromMinor(r.transfer_amount)) : null,
    category: splits.get(r.id)?.length === 1 ? splits.get(r.id)![0]!.category : null,
    ...((splits.get(r.id)?.length ?? 0) > 1 ? { split: splits.get(r.id) } : {}),
    payee: r.payee,
    memo: r.comment,
    trade: r.trade ? { type: r.trade, security: r.security, quantity: r.quantity, price: r.price, commission: r.commission } : null,
    origin: r.origin,
    adopted: r.adopted === 1,
  }));
}

const line = (e: Record<string, unknown>) =>
  `#${e.id} ${e.date} ${e.type} ${e.account} ${e.amount_stored} ${e.currency}` +
  (e.to_account ? ` -> ${e.to_account}${e.to_amount_stored ? ` ${e.to_amount_stored}` : ''}` : '') +
  (e.trade ? ` [${(e.trade as { type: string }).type} ${(e.trade as { quantity: string }).quantity} ${(e.trade as { security: string }).security}]` : '') +
  (e.category ? ` [${e.category}]` : '') +
  (e.split ? ` [${(e.split as Array<{ category: string | null; amount: string }>).map((x) => `${x.category ?? 'no category'} ${x.amount}`).join(' + ')}]` : '') +
  (e.payee ? ` ${e.payee}` : '') +
  (e.memo ? ` "${e.memo}"` : '');

function accountsOf(rows: Row[]): number[] {
  return [...new Set(rows.flatMap((r) => [Number(r.account_id), ...(r.to_account_id ? [Number(r.to_account_id)] : [])]))];
}

function balancePreview(db: DB, ids: number[], horizon: string, after: Map<number, D.Dec>, before: Map<number, D.Dec>) {
  return ids.map((id) => {
    const a = findAccount(db, id);
    return { id, name: a.name, currency: a.currency, balance_before: amt(before.get(id) ?? D.ZERO), balance_after: amt(after.get(id) ?? D.ZERO), as_of: horizon };
  });
}

function historyWarning(db: DB, dates: string[], warnings: string[]): boolean {
  const base = baselineDate(db);
  if (base && dates.some((d) => d <= base)) {
    warnings.push(`dated on or before the balance baseline (${base}): it changes a frozen historical balance, so confirm_draft needs allow_history_change=true`);
    return true;
  }
  return false;
}

/** The comparison as a preview shows it. */
export const priceCheck = (p: FundPrice | null) =>
  p && {
    fund: { id: p.securityId, name: p.fund },
    date: p.date,
    units: qty(p.units),
    price: qty(p.price),
    currency: p.currency,
    result: { near: 'near_quote', far: 'far_from_quote', 'no-quote': 'no_quote', 'other-currency': 'other_currency' }[p.verdict],
    quote: p.quote && { price: qty(p.quote.price), currency: p.quotedIn, date: p.quote.date, source: p.quote.source, note: p.quote.note },
    same_buys: p.same,
  };

/** What to tell the user about it, when there is something to tell. */
export function priceWarnings(p: FundPrice | null): string[] {
  if (!p) return [];
  if (p.verdict === 'far')
    return [
      `UNUSUAL PRICE: ${qty(p.units)} units of ${p.fund} at ${qty(p.price)} ${p.currency}, while its last quote is ${qty(p.quote!.price)} ${p.quotedIn} (${p.quote!.date}, ${p.quote!.source}). ` +
        'Below half or above twice the quote, units and price are usually the wrong way round, or the figures of another fund. Show the user both prices and have them checked against the statement before confirming' +
        (p.same.length ? `. The same buy is on record already (${p.same.map((id) => `#${id}`).join(', ')})` : ''),
    ];
  if (p.verdict === 'no-quote') return [`the price was not checked: there is no quote of ${p.fund} on or before ${p.date}`];
  if (p.verdict === 'other-currency') return [`the price was not checked: ${p.fund} is quoted in ${p.quotedIn}, this account is in ${p.currency}`];
  return [];
}

/** Whoever approved the draft saw one comparison; with another one it is a new question. */
export function samePrice(now: FundPrice | null, key: string | null | undefined): void {
  if ((now?.key ?? null) !== (key ?? null))
    throw new DraftError('refused at confirm: what the price of this fund buy is compared with changed since the proposal (a quote, or a buy like it recorded meanwhile); nothing was written, propose it again');
}

function finish(db: DB, p: Principal, kind: ChangeKind, change: unknown, preview: Record<string, unknown> & { balances: Array<{ name: string; balance_before: string; balance_after: string; currency: string }>; warnings: string[] }, history: boolean, headline: string): ToolResult {
  const d = storeDraft(db, p, kind, { change, history, touches: preview.balances.map((b) => b.name) }, preview);
  return {
    summary:
      `Draft ${d.id} (expires ${d.expiresAt}): ${headline} ` +
      `Balance after: ${preview.balances.map((a) => `${a.name} ${a.balance_before} -> ${a.balance_after} ${a.currency}`).join('; ')}.` +
      (preview.warnings.length ? ` WARNINGS: ${preview.warnings.join(' | ')}.` : ' No warnings.') +
      ` ${CONFIRM_HINT}`,
    data: { draft_id: d.id, expires_at: d.expiresAt, requires_allow_history_change: history, ...preview, written: false },
  };
}

// ---------------------------------------------------------------------------
// Trades

export interface TradeProposal {
  account: string;
  security: string | number;
  action: 'buy' | 'sell' | 'add_shares' | 'remove_shares';
  quantity: string;
  price?: string;
  fee?: string;
  tax?: string;
  date?: string;
  funding_account?: string;
  force_funding?: boolean;
  category?: string;
  payee?: string;
  memo?: string;
}

interface TradeChange {
  input: EntryInput;
  payee: string | null;
  /** The key of the price comparison in the preview, when there is one. */
  price?: string | null;
}

export function proposeTrade(db: DB, p: Principal, a: TradeProposal): ToolResult {
  const kind = TRADE_KINDS[a.action];
  if (!kind || a.action === ('dividend' as string)) throw new DraftError('action must be buy, sell, add_shares or remove_shares (dividends: propose_dividend)');
  const account = findAccount(db, a.account);
  if (!(TRADE_ACCOUNT_CLASSES as readonly string[]).includes(account.asset_class))
    throw new DraftError(`${account.name} is a ${account.asset_class} account; trades go into an investment account (${TRADE_ACCOUNT_CLASSES.join(', ')}). The cash side is funding_account.`);
  const sec = findSecurity(db, a.security);
  const date = checkDate(a.date);
  const quantity = cleanQty(a.quantity, 'quantity');
  const priced = kind.amountFromQty;
  let price = '0';
  if (priced) price = cleanQty(a.price, 'price');
  else if (a.price) price = cleanQty(a.price, 'price');
  if (!priced && (cleanFee(a.fee, 'fee') !== '0' || cleanFee(a.tax, 'tax') !== '0')) throw new DraftError(`${a.action} moves shares without cash: no fee or tax`);
  const fee = D.parse(cleanFee(a.fee, 'fee'));
  const tax = D.parse(cleanFee(a.tax, 'tax'));
  // trades has one commission column; a sell's transaction tax is deducted from the proceeds the same way.
  const commission = fee + tax;
  const warnings: string[] = [];

  // Shares out: refuse more than is held on that date.
  const held = shareCounts(db, date).get(account.id)?.get(sec.id) ?? D.ZERO;
  const heldNow = shareCounts(db).get(account.id)?.get(sec.id) ?? D.ZERO;
  const out = a.action === 'sell' || a.action === 'remove_shares';
  if (out && D.parse(quantity) > held)
    throw new DraftError(`insufficient shares: ${account.name} holds ${qty(held)} of ${sec.name} on ${date}, cannot ${a.action === 'sell' ? 'sell' : 'remove'} ${quantity}`);
  if (out && D.parse(quantity) > heldNow) warnings.push(`after this, later entries leave ${qty(heldNow - D.parse(quantity))} shares of ${sec.name} (negative): check later sells`);
  if (sec.currency !== account.currency) warnings.push(`${sec.name} is priced in ${sec.currency} but ${account.name} is a ${account.currency} account`);

  const gross = tradeAmount({ tradeType: a.action, securityId: sec.id, quantity, price, commission: D.toString(commission) }) ?? D.ZERO;
  if (priced && gross <= D.ZERO) throw new DraftError('quantity x price less the fee is not positive');

  // Funding: the 資金來源 path of the form. A buy whose account already holds the
  // cash is the double-debit CLAUDE.md warns about (a 定期定額 whose bill post
  // already moved the money): the funding leg is dropped unless forced.
  let funding: ReturnType<typeof findAccount> | null = null;
  if (a.funding_account) {
    if (!priced) throw new DraftError(`${a.action} moves no cash: no funding_account`);
    funding = findAccount(db, a.funding_account);
    if (funding.id === account.id) throw new DraftError('funding_account is the investment account itself');
    if ((TRADE_ACCOUNT_CLASSES as readonly string[]).includes(funding.asset_class)) throw new DraftError(`funding_account ${funding.name} is an investment account; name the bank or cash account`);
    if (funding.currency !== account.currency)
      throw new DraftError(`funding_account ${funding.name} is in ${funding.currency}, ${account.name} in ${account.currency}: move the money with a cross-currency propose_entry transfer first, then trade without funding_account`);
  }
  const cash = cashBalances(db, [today(), date].sort().at(-1)!).get(account.id) ?? D.ZERO;
  if (a.action === 'buy') {
    const need = D.fromMinor(D.toMinor(gross));
    if (funding && cash >= need && !a.force_funding) {
      warnings.push(
        `${account.name} already holds ${amt(cash)} ${account.currency} in cash, enough for this buy (${amt(need)}): NO funding transfer from ${funding.name} will be written, so the bank is not debited twice. If new money really moves for this buy, propose again with force_funding=true.`,
      );
      funding = null;
    } else if (funding && cash >= need) warnings.push(`${account.name} already holds ${amt(cash)} ${account.currency}; force_funding writes a second transfer from ${funding.name} anyway`);
    else if (!funding && cash < need)
      warnings.push(`${account.name} holds ${amt(cash)} ${account.currency}, less than this buy (${amt(need)}): its cash goes negative. Pass funding_account to transfer the money in the same draft.`);
  }
  if (a.force_funding && !a.funding_account) throw new DraftError('force_funding needs funding_account');

  const cat = resolveCategory(db, a.category);
  if (cat.error) throw new DraftError(`${cat.error} (list_categories; unknown categories are never created)`);
  const input: EntryInput = {
    date,
    type: kind.txType,
    accountId: account.id,
    amount: '0',
    categoryId: cat.id,
    comment: a.memo?.trim() || null,
    trade: { tradeType: a.action, securityId: sec.id, quantity, price, commission: D.toString(commission), fundingAccountId: funding?.id ?? null },
  };
  const payee = a.payee?.trim() || null;

  const touched = [account.id, ...(funding ? [funding.id] : [])];
  const horizon = [today(), date].sort().at(-1)!;
  const before = balancesOf(db, touched, horizon);
  const dry = dryRun(db, () => {
    const r = addEntry(db, { ...input, payeeId: payeeIdFor(db, payee) });
    if (!r.ok || !r.id) return { error: r.error ?? 'refused' };
    return {
      rows: describeRows(db, groupOf(db, r.id)),
      after: balancesOf(db, touched, horizon),
      held: shareCounts(db).get(account.id)?.get(sec.id) ?? D.ZERO,
      price: fundPrice(db, r.id),
    };
  });
  if ('error' in dry) throw new DraftError(dry.error ?? 'refused');
  warnings.push(...priceWarnings(dry.price));
  if (date > today()) warnings.push(`dated in the future (${date})`);
  if (account.is_closed) warnings.push(`account ${account.name} is closed`);
  const history = historyWarning(db, [date], warnings);
  if (commission !== D.ZERO && tax !== D.ZERO) warnings.push(`fee ${amt(fee)} and tax ${amt(tax)} are stored together as the trade's commission (${D.toString(commission).replace(/\.?0+$/, '')})`);
  const preview = {
    action: a.action,
    security: { id: sec.id, name: sec.name, currency: sec.currency, symbol: sec.symbol },
    entries: dry.rows,
    holding: { account: account.name, security: sec.name, quantity_before: qty(heldNow), quantity_after: qty(dry.held) },
    funding_leg: funding ? funding.name : null,
    ...(dry.price ? { price_check: priceCheck(dry.price) } : {}),
    balances: balancePreview(db, touched, horizon, dry.after, before),
    warnings,
  };
  const change: TradeChange = { input, payee, price: dry.price?.key ?? null };
  return finish(
    db,
    p,
    'trade',
    change,
    preview,
    history,
    `${a.action} ${quantity} ${sec.name} in ${account.name}${priced ? ` at ${price}` : ''}: ${dry.rows.map(line).join('; ')}. Holding ${qty(heldNow)} -> ${qty(dry.held)}.`,
  );
}

// ---------------------------------------------------------------------------
// Dividends, coupons

export interface DividendProposal {
  kind: 'dividend' | 'coupon' | 'interest';
  security?: string | number;
  account?: string;
  gross: string;
  fee?: string;
  bonus_shares?: string;
  date?: string;
  ex_date?: string;
  coupon_date?: string;
  to_account: string;
}

type DividendChange =
  | { fn: 'dividend'; input: Parameters<typeof postDividend>[1] }
  | { fn: 'coupon'; input: Parameters<typeof postCoupon>[1] };

function runDividend(db: DB, c: DividendChange): { ok: boolean; ids?: number[]; error?: string } {
  return c.fn === 'dividend' ? postDividend(db, c.input) : postCoupon(db, c.input);
}

export function proposeDividend(db: DB, p: Principal, a: DividendProposal): ToolResult {
  const date = checkDate(a.date);
  const to = findAccount(db, a.to_account);
  if ((TRADE_ACCOUNT_CLASSES as readonly string[]).includes(to.asset_class)) throw new DraftError(`to_account ${to.name} is an investment account; name the bank account the money reached`);
  const fee = cleanFee(a.fee, 'fee');
  let change: DividendChange;
  let holding: ReturnType<typeof findAccount>;
  let label: string;
  if (a.kind === 'dividend') {
    if (!a.security) throw new DraftError('a dividend needs security');
    const sec = findSecurity(db, a.security);
    const bonus = a.bonus_shares ? cleanQty(a.bonus_shares, 'bonus_shares') : '0';
    // A stock dividend alone (配股) has no cash: gross "0" with bonus_shares.
    const cashless = bonus !== '0' && /^0*(\.0*)?$/.test((a.gross ?? '').replace(/[, ]/g, '') || '0');
    const gross = cashless ? '0' : cleanAmount(a.gross, 'gross');
    // The holding account is the one postDividend picks: where the security last traded.
    const h = db
      .prepare(
        `SELECT tx.account_id AS id FROM trades tr JOIN transactions tx ON tx.id = tr.transaction_id
          WHERE tr.security_id = ? ORDER BY tx.date DESC LIMIT 1`,
      )
      .get(sec.id) as { id: number } | undefined;
    if (!h) throw new DraftError(`${sec.name} has never been traded in any account, so there is no holding to post to`);
    holding = findAccount(db, h.id);
    if (a.account && findAccount(db, a.account).id !== holding.id) throw new DraftError(`${sec.name} is held in ${holding.name}, not ${a.account}`);
    change = { fn: 'dividend', input: { securityId: sec.id, exDate: a.ex_date?.trim() || date, date, gross, fee, toAccountId: to.id, bonusShares: bonus } };
    label = `dividend of ${sec.name}`;
  } else {
    // A bond's interest is its coupon: postCoupon, the 債券 page's 入帳 button.
    // Bank interest is an ordinary income entry (propose_entry).
    holding = a.account ? findAccount(db, a.account) : (() => {
      if (!a.security) throw new DraftError('a coupon needs account (the bond account) or security');
      const sec = findSecurity(db, a.security);
      const h = db.prepare(`SELECT tx.account_id AS id FROM trades tr JOIN transactions tx ON tx.id = tr.transaction_id WHERE tr.security_id = ? ORDER BY tx.date DESC LIMIT 1`).get(sec.id) as { id: number } | undefined;
      if (!h) throw new DraftError(`${sec.name} has never been traded in any account`);
      return findAccount(db, h.id);
    })();
    if (holding.asset_class !== 'bond' && holding.asset_class !== 'structured')
      throw new DraftError(`${holding.name} is not a bond or structured-note account; a stock or fund distribution is kind=dividend, bank interest is propose_entry`);
    const gross = cleanAmount(a.gross, 'gross');
    // No coupon_date: postCoupon finds the period from the schedule, never the credit date.
    change = { fn: 'coupon', input: { accountId: holding.id, couponDate: a.coupon_date?.trim() || null, date, gross, fee, toAccountId: to.id } };
    label = `coupon of ${holding.name}`;
  }
  if (to.currency !== holding.currency)
    throw new DraftError(`${holding.name} pays in ${holding.currency} but ${to.name} is a ${to.currency} account; name a ${holding.currency} account (convert afterwards with a propose_entry transfer)`);

  const touched = [holding.id, to.id];
  const horizon = [today(), date].sort().at(-1)!;
  const before = balancesOf(db, touched, horizon);
  const dry = dryRun(db, () => {
    const r = runDividend(db, change);
    if (!r.ok || !r.ids?.length) return { error: r.error ?? 'refused' };
    return { rows: describeRows(db, r.ids), after: balancesOf(db, touched, horizon) };
  });
  // An unmapped role comes back as postDividend's own 「未對應」 message.
  if ('error' in dry) throw new DraftError(dry.error ?? 'refused');
  const warnings: string[] = [];
  if (change.fn === 'dividend') {
    const dup = db
      .prepare(
        `SELECT t.id, t.date FROM transactions t JOIN trades tr ON tr.transaction_id = t.id
          WHERE tr.security_id = ? AND tr.type = 'dividend' AND t.bill_id IS NULL
            AND t.date BETWEEN date(?, '-10 day') AND date(?, '+10 day') LIMIT 1`,
      )
      .get(change.input.securityId, date, date) as { id: number; date: string } | undefined;
    if (dup) warnings.push(`possible duplicate of dividend entry #${dup.id} on ${dup.date}`);
  }
  if (date > today()) warnings.push(`dated in the future (${date})`);
  const history = historyWarning(db, [date], warnings);
  const preview = {
    kind: a.kind,
    holding_account: holding.name,
    entries: dry.rows,
    balances: balancePreview(db, touched, horizon, dry.after, before),
    warnings,
  };
  return finish(db, p, 'dividend', change, preview, history, `${label} on ${date}, ${dry.rows.length} row(s): ${dry.rows.map(line).join('; ')}.`);
}

// ---------------------------------------------------------------------------
// Edits

export interface EditProposal {
  id: number;
  date?: string;
  amount?: string;
  to_amount?: string;
  category?: string;
  payee?: string;
  memo?: string;
}

interface EditChange {
  id: number;
  /** Only the fields the proposal named. */
  input: EntryEdit;
  /** Drafts proposed by an older version: the payee beside an input with every field, unchanged ones included. */
  payee?: string | null;
  before: Snapshot;
  /** The key of the price comparison in the preview, when the edit moves a fund buy to another day. */
  price?: string | null;
}

/** This tool's fields, and what the edit rule calls them. */
const EDITS = { date: 'date', amount: 'amount', to_amount: 'transferAmount', category: 'categoryName', payee: 'payeeId', memo: 'comment' } as const satisfies Record<string, EditField>;
type EditArg = keyof typeof EDITS;

/** For an agent: why the rule locks a field on this entry, and which tools correct it. */
function correction(p: EditPolicy): string {
  const { row, group, trade } = p;
  const rows = group.rows.map((r) => `#${r.id}`).join(', ');
  const again = `propose_delete #${row.id}, which removes ${group.rows.length === 1 ? 'it' : `all ${group.rows.length} rows (${rows})`}`;
  const computed = `its amount is quantity x price ± fee, which this tool does not change. Correct those in the web UI's edit form, or ${again}, and propose_trade it again.`;
  switch (p.shape) {
    case 'split':
      return `it is split across ${p.splits.length} categories; date, payee and memo can change. For the rest, ${again}, and propose one entry per category.`;
    case 'trade':
    case 'funded':
    case 'funded-fixed':
      return TRADE_KINDS[trade!.type]?.sign === 0 ? 'it moves shares without cash; it has no amount to change.' : `it is a ${trade!.type}: ${computed}`;
    case 'bank-trade':
      return `it carries a ${trade!.type} trade that says which security the money belongs to; its amount follows from that trade.`;
    case 'cash-of-trade':
      return `it is the cash side of trade #${group.trade!.id}; date, payee and memo can change. Its amount and accounts follow the trade: ${again}, and propose_trade it again, or correct #${group.trade!.id} in the web UI, which updates both.`;
    case 'posting':
      return `it is one row of a dividend or coupon posting (${rows}); payee and memo can change. For the rest, ${again}, and post it again with propose_dividend.`;
    case 'linked':
      return group.rows.length === 1
        ? `it was linked to another entry and that link is gone, so what belongs to it is not known; payee and memo can change. For the rest, delete both entries and record them again.`
        : `it was recorded together with other rows (${rows}); payee and memo can change. For the rest, ${again}, and record them again.`;
    case 'purchase':
    case 'debit':
      return `it is part of a monthly fund purchase (${rows}); payee and memo can change. Quantity, price and fee are corrected in the web UI's edit form of #${group.trade!.id}. For the rest, ${again}, and propose_bill_post it again.`;
    case 'purchase-fixed':
      return `it is part of a monthly fund purchase (${rows}) whose debit has no received amount on record, so nothing tells whether another cost is a typo; payee and memo can change. For the rest, ${again}, and propose_bill_post it again (or propose a transfer with to_amount and a buy), so that what arrived is on record.`;
    case 'mortgage':
      return `it is one of the three rows of a mortgage payment (${rows}); amount, payee and memo can change on each. For the rest, ${again}, and propose_bill_post it again.`;
    case 'bill-broken':
      return `the rows of this bill posting (${rows}) do not add up to a whole one and the missing part is not guessed; payee and memo can change. To correct an amount, propose_entry the difference.`;
    case 'template':
    case 'plain':
    case 'bill':
      return p.why;
  }
}

export function proposeEdit(db: DB, p: Principal, a: EditProposal): ToolResult {
  const given = (Object.keys(EDITS) as EditArg[]).filter((k) => a[k] !== undefined);
  if (!given.length) throw new DraftError('nothing to change: give date, amount, to_amount, category, payee or memo');
  const policy = editPolicy(db, a.id);
  if (!policy) throw new DraftError(`no entry #${a.id} (search_transactions shows ids)`);
  if (policy.shape === 'template') throw new DraftError(`#${a.id} is a recurring-bill template, not an entry; templates are edited on the 週期收支 page`); // i18n-ignore: agent-facing English, names the page as the UI does
  const { row, trade } = policy;
  const input: EntryEdit = { id: a.id };
  if (a.date !== undefined) input.date = checkDate(a.date);
  // Zero is for the rule to judge: the bank can charge no interest for a month.
  if (a.amount !== undefined) input.amount = cleanAmount(a.amount, 'amount', true);
  if (a.to_amount !== undefined) {
    if (row.type !== 'transfer') throw new DraftError('to_amount is only for transfers');
    input.transferAmount = cleanAmount(a.to_amount, 'to_amount');
  }
  if (a.category !== undefined) {
    if (row.type === 'transfer') throw new DraftError('a transfer has no category');
    const c = resolveCategory(db, a.category);
    if (c.error) throw new DraftError(`${c.error} (list_categories; unknown categories are never created)`);
    input.categoryName = a.category;
  }
  if (a.payee !== undefined) input.payee = a.payee;
  if (a.memo !== undefined) input.comment = a.memo;
  // The rule decides, and says which of these are a change at all: a field given
  // with the value it has is none. What the rule is known to refuse is said here
  // in the agent's terms.
  const asked = editChanges(db, policy, input);
  const changes = given.filter((k) => asked.has(EDITS[k]));
  if (!changes.length) throw new DraftError(`nothing to change: #${a.id} already has ${given.length === 1 ? 'that value' : 'those values'}`);
  const locked = changes.filter((k) => !policy.allowed.has(EDITS[k]) || (k === 'amount' && trade && trade.type !== 'dividend'));
  if (locked.length) throw new DraftError(`#${a.id}: ${locked.join(', ')} cannot be changed here: ${correction(policy)}`);
  if (changes.includes('amount') && a.to_amount === undefined && row.type === 'transfer') {
    const cross = findAccount(db, row.account_id).currency !== findAccount(db, row.to_account_id!).currency;
    if (cross) throw new DraftError('this transfer is between currencies: give to_amount (the amount received) together with amount');
    if (row.transfer_amount !== null && row.transfer_amount !== row.amount) throw new DraftError('the two sides of this transfer differ: give to_amount (the amount received) together with amount');
  }

  const group = policy.group.rows.map((r) => r.id);
  const before = snapshot(db, group);
  const beforeRows = describeRows(db, group);
  const touched = accountsOf(before.transactions);
  const horizon = [today(), row.date, input.date ?? row.date].sort().at(-1)!;
  const balBefore = balancesOf(db, touched, horizon);
  const payee = input.payee?.trim() || null;
  const newPayee = payee !== null && !db.prepare('SELECT 1 FROM payees WHERE name = ?').get(payee);
  const priceBefore = fundPrice(db, a.id);
  const dry = dryRun(db, () => {
    const r = addEntry(db, input);
    if (!r.ok || !r.id) return { error: r.error ?? 'refused' };
    const now = entryGroup(db, r.id)!;
    return {
      group: now,
      rows: describeRows(db, now.rows.map((x) => x.id)),
      stored: snapshot(db, group),
      after: balancesOf(db, touched, horizon),
      price: newFundPrice(priceBefore, fundPrice(db, r.id)),
    };
  });
  if ('error' in dry) throw new DraftError(dry.error ?? 'refused');

  const warnings: string[] = priceWarnings(dry.price);
  if (row.origin !== 'app' && !ownUid(row.uid)) warnings.push(NAMELESS('entry', 'edited', 'correct it'));
  else if (row.origin !== 'app')
    warnings.push(
      'imported entry: saving adopts it (origin becomes app, adopted=1, its uid is kept so a re-import skips it)' +
        (changes.some((k) => ['date', 'amount', 'to_amount'].includes(k)) ? '; the AceMoney reconciliation in verify will show this as a difference, which is expected' : ''),
    );
  if (newPayee) warnings.push(`new payee "${payee}" will be created, and stays in the payee list if this edit is undone`);
  if (policy.estimate !== null && changes.includes('memo') && !changes.includes('amount'))
    warnings.push(`this amount is an estimate, and the memo keeps the words that say so ("${policy.estimate}"); they go when the amount is corrected from the bank statement`);
  const now = dry.group.rows.find((r) => r.id === a.id)!;
  if (now.type === 'transfer' && now.transfer_amount === null)
    warnings.push(`no received amount is on record for this transfer, so ${findAccount(db, now.to_account_id!).name} is credited nothing; give to_amount to record it`);
  if (input.date && input.date > today()) warnings.push(`dated in the future (${input.date})`);
  const gap = mortgageGap(dry.group);
  if (gap !== D.ZERO) {
    const { cash, principal, interest } = dry.group;
    warnings.push(
      `this mortgage payment does not add up: the transfer #${cash!.id} brings ${amt(D.fromMinor(cash!.transfer_amount ?? 0))}, principal #${principal!.id} and interest #${interest!.id} take ${amt(D.fromMinor(-principal!.amount - interest!.amount))}, difference ${amt(gap)}; the other rows are not changed for you, so check them against the statement too`,
    );
  }
  // Every row this moves counts, not only the one named: a trade's cash leg can be dated before the baseline.
  const moved = before.transactions.filter((r, i) => !same(r, dry.stored.transactions[i]));
  const history = historyWarning(db, [...moved, ...dry.stored.transactions.filter((_, i) => !same(before.transactions[i], dry.stored.transactions[i]))].map((r) => String(r.date)).concat(row.date), warnings);
  const old = beforeRows.find((r) => r.id === a.id)!;
  const neu = dry.rows.find((r) => r.id === a.id)!;
  const preview = {
    entry_id: a.id,
    changed: changes,
    before: beforeRows,
    after: dry.rows,
    ...(dry.price ? { price_check: priceCheck(dry.price) } : {}),
    balances: balancePreview(db, touched, horizon, dry.after, balBefore),
    warnings,
  };
  const change: EditChange = { id: a.id, input, before, price: dry.price?.key ?? null };
  return finish(db, p, 'edit', change, preview, history, `edit #${a.id} (${changes.join(', ')}): ${line(old)} => ${line(neu)}.`);
}

// ---------------------------------------------------------------------------
// Deletes

interface DeleteChange {
  id: number;
  before: Snapshot;
  /** For a posting: UndoPlan.key of what was proposed, and whether only its entries were asked for. */
  key?: string;
  entriesOnly?: boolean;
}

/** Where a schedule stands, for an agent. */
export const standing = (s: { date: string; left: number | null } | null) => (s ? { next_date: s.date, payments_left: s.left } : null);

/** Why a schedule stays where it is. */
const STAYS: Record<Stays, string> = {
  newer: 'a later period was posted after it',
  skipped: 'a later period was skipped after it',
  edited: 'its date, frequency or remaining payments were changed since',
  replacement: 'this posting stood in for an undone one and never moved it',
  deleted: 'it was deleted',
  unrecorded: 'what it was before this posting was not recorded',
};

const at = (s: { date: string; left: number | null }) => `${s.date}${s.left === null ? '' : ` with ${s.left} payment(s) left`}`;

/** What taking a posting back does to its schedule, in words. */
export function scheduleWords(plan: UndoPlan): string {
  const bill = `recurring bill ${plan.billId}`;
  if (!plan.now) return `${bill} was deleted since and does not come back`;
  if (plan.backTo) return `${bill} goes back from ${at(plan.now)} to ${at(plan.backTo)}, so its ${plan.period} payment is due again`;
  return (
    `${bill} stays at ${at(plan.now)}, because ${STAYS[plan.stays!]}` +
    (plan.again ? `; its ${plan.period} payment can be posted again without using another one (propose_bill_post with that period)` : '')
  );
}

/** For a posting that can only lose its entries, when that is not what was asked for. */
export const entriesOnlyError = (plan: UndoPlan): string =>
  `${plan.rows.length === 1 ? `entry #${plan.rows[0]} was` : `entries #${plan.rows.join(', #')} were`} posted from recurring bill ${plan.billId} before the app kept a record of its schedule, so what that was before is unknown and is not guessed. ` +
  `Ask the user whether to remove only the ${plan.rows.length === 1 ? 'entry' : 'entries'} and leave the schedule at ${at(plan.now!)}; if so, propose_delete with entries_only=true. The next date and the payments left can then be set on the schedule's form in the app.`;

export function proposeDelete(db: DB, p: Principal, a: { id: number; entries_only?: boolean }): ToolResult {
  const t = db.prepare('SELECT * FROM transactions WHERE id = ?').get(a.id) as Row | undefined;
  if (!t) throw new DraftError(`no entry #${a.id} (search_transactions shows ids)`);
  if (t.bill_id !== null) throw new DraftError(`#${a.id} is a recurring-bill template; delete the bill on the 週期收支 page`); // i18n-ignore: agent-facing English, names the page as the UI does
  const group = groupOf(db, a.id);
  const before = snapshot(db, group);
  const rows = describeRows(db, group);
  const touched = accountsOf(before.transactions);
  const dates = before.transactions.map((r) => String(r.date));
  const horizon = [today(), ...dates].sort().at(-1)!;
  const balBefore = balancesOf(db, touched, horizon);
  const plan = undoPlan(db, a.id);
  if (a.entries_only && !plan) throw new DraftError(`#${a.id} was not posted from a recurring bill; entries_only is for those`);
  if (plan?.entriesOnly && !plan.problem && !a.entries_only) throw new DraftError(entriesOnlyError(plan));
  if (a.entries_only && plan!.backTo) throw new DraftError(`undoing #${a.id} moves its schedule: ${scheduleWords(plan!)}. Propose the delete without entries_only`);
  const dry = dryRun(db, () => {
    const r = deleteEntry(db, a.id, plan ? { key: plan.key, entriesOnly: a.entries_only } : undefined);
    if (!r.ok) return { error: r.error ?? 'refused' };
    const uids = (r.remembered ?? []).map((id) => db.prepare('SELECT uid FROM deleted_imports WHERE id = ?').pluck().get(id) as string | null);
    return { after: balancesOf(db, touched, horizon), uids };
  });
  if ('error' in dry) throw new DraftError(dry.error ?? 'refused');
  const warnings: string[] = [];
  if (group.length > 1) warnings.push(`removes ${group.length} rows together (#${group.join(', #')}): ${plan ? 'every leg of a recurring-bill posting' : 'a trade with its funding leg, or a dividend/coupon posting'}`);
  if (plan) warnings.push(scheduleWords(plan));
  if (dry.uids.includes(null))
    warnings.push('imported entry without a uid of its own, edited here before: since then no AceMoney file can be imported into this ledger, and deleting it does not change that');
  else if (dry.uids.length) warnings.push('imported entry: the uid goes to deleted_imports so a re-import does not bring it back (undo removes that record)');
  if (before.trades.length) warnings.push('removes a trade: the holding quantity and cost basis change');
  const history = historyWarning(db, dates, warnings);
  const preview = {
    entry_id: a.id,
    deletes: rows,
    ...(plan ? { schedule: { bill_id: plan.billId, period: plan.period, before: standing(plan.now), after: standing(plan.backTo ?? plan.now) } } : {}),
    balances: balancePreview(db, touched, horizon, dry.after, balBefore),
    warnings,
  };
  const change: DeleteChange = { id: a.id, before, ...(plan ? { key: plan.key, entriesOnly: a.entries_only } : {}) };
  return finish(db, p, 'delete', change, preview, history, `delete ${rows.map(line).join('; ')}.`);
}

// ---------------------------------------------------------------------------
// Confirm

/** Write a confirmed change inside confirmDraft's transaction. */
export function applyChange(db: DB, kind: ChangeKind, raw: unknown): { ids: number[]; tag: number[]; summary: string; journal?: Journal } {
  if (kind === 'trade') {
    const c = raw as TradeChange;
    const r = addEntry(db, { ...c.input, payeeId: payeeIdFor(db, c.payee) });
    if (!r.ok || !r.id) throw new DraftError(`refused at confirm: ${r.error ?? 'unknown error'}`);
    samePrice(fundPrice(db, r.id), c.price);
    const ids = groupOf(db, r.id);
    return { ids, tag: [r.id], summary: `Written: trade #${r.id}${ids.length > 1 ? ` with funding leg #${ids.filter((x) => x !== r.id).join(', #')}` : ''}.` };
  }
  if (kind === 'dividend') {
    const c = raw as DividendChange;
    const r = runDividend(db, c);
    if (!r.ok || !r.ids?.length) throw new DraftError(`refused at confirm: ${r.error ?? 'unknown error'}`);
    // The first row names the pair; deleting it (undo) removes the posting.
    return { ids: r.ids, tag: [r.ids[0]!], summary: `Written: ${r.ids.length} row(s) #${r.ids.join(', #')}.` };
  }
  if (kind === 'edit') {
    const c = raw as EditChange;
    const group = groupOf(db, c.id);
    const before = snapshot(db, group);
    const where = standsWhere(db, before);
    if (!same(before, c.before)) throw new DraftError(`entry #${c.id} changed since the proposal; propose the edit again`);
    const was = fundPrice(db, c.id);
    const r = addEntry(db, c.payee === undefined ? c.input : { ...c.input, payee: c.payee });
    if (!r.ok || !r.id) throw new DraftError(`refused at confirm: ${r.error ?? 'unknown error'}`);
    samePrice(newFundPrice(was, fundPrice(db, r.id)), c.price);
    const after = snapshot(db, group);
    return { ids: [r.id], tag: [], summary: `Edited #${r.id}.`, journal: { kind: 'edit', before, after, deleted_imports: [], bill: null, ...where } };
  }
  const c = raw as DeleteChange;
  const group = groupOf(db, c.id);
  const before = snapshot(db, group);
  const where = standsWhere(db, before);
  if (!same(before, c.before)) throw new DraftError(`entry #${c.id} changed since the proposal; propose the delete again`);
  const plan = undoPlan(db, c.id);
  const billRow = () => (plan ? (db.prepare('SELECT * FROM bills WHERE id = ?').get(plan.billId) as Row) : null);
  const recordRow = () => (plan && plan.record !== null ? (db.prepare('SELECT * FROM bill_postings WHERE id = ?').get(plan.record) as Row) : null);
  const [billBefore, recordBefore] = [billRow(), recordRow()];
  const r = deleteEntry(db, c.id, { key: c.key, entriesOnly: c.entriesOnly });
  if (!r.ok) throw new DraftError(`refused at confirm: ${r.error ?? 'unknown error'}`);
  const billAfter = billRow();
  return {
    ids: group,
    tag: [],
    summary: `Deleted #${group.join(', #')}.${plan ? ` Schedule: ${scheduleWords(plan)}.` : ''}`,
    journal: {
      kind: 'delete',
      before,
      after: snapshot(db, []),
      deleted_imports: r.remembered ?? [],
      // Not when it stayed: what happens to the schedule from here on is then no reason to refuse the undo.
      bill: plan && !same(billBefore, billAfter) ? { id: plan.billId, before: billBefore!, after: billAfter! } : null,
      ...(plan ? { posting: { bill: { id: plan.billId, uid: billBefore!.uid }, record: recordBefore && { before: recordBefore, after: recordRow()! } } } : {}),
      ...where,
    },
  };
}
