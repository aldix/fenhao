/**
 * Which rows are one act, and what that act was.
 *
 * Much of what a user records is several rows: a buy and the cash that paid for
 * it, a coupon with its tax and its sweep to the bank, a mortgage payment with
 * its principal and interest. The rows are tied together by links written when
 * they were, and by nothing else: two rows that merely look alike (same day,
 * same amount) are two entries, and no link is guessed from that. The links are
 * `pair_id` and, for what a recurring bill posted, the list of rows kept with
 * the posting (`bill_posting_rows`, migration 10). Postings from before that
 * list have only their bill and their day, `from_bill` and `date`.
 *
 * Editing (edit-policy.ts), deleting (entry.ts, recurring.ts) and agent journals
 * (mcp/changes.ts) ask here, so "what belongs together" has one answer. A group
 * is described by all of its rows, trades and posting links. The id a caller
 * holds may be any of them, and `pair_id` may name any of them: the app names a
 * pair after its first row, but older ledgers hold postings named after their
 * last one.
 */
import { createHash } from 'node:crypto';
import type { DB } from './db.js';
import { APP_ID_BASE, isTradeAccount } from './entry.js';
import { roleCategoryIds, roleIds } from './roles.js';
import { listSep, t } from './i18n/index.js';

export interface EntryRow {
  id: number;
  uid: string | null;
  date: string;
  type: 'income' | 'expense' | 'transfer';
  /** Minor units, ledger sign. */
  amount: number;
  /** What a transfer adds to the account it goes to. Null: not on record, and every balance counts nothing. */
  transfer_amount: number | null;
  comment: string | null;
  account_id: number;
  state: string | null;
  to_account_id: number | null;
  to_state: string | null;
  payee_id: number | null;
  bill_id: number | null;
  from_bill: number | null;
  origin: string;
  adopted: number;
  import_batch: number | null;
  pair_id: number | null;
}

export interface SplitRow {
  id: number;
  transaction_id: number;
  category_id: number | null;
  amount: number;
  comment: string | null;
}

export interface TradeRow {
  transaction_id: number;
  security_id: number;
  type: string;
  quantity: string | null;
  price: string | null;
  commission: string | null;
  dividend: string | null;
}

/**
 * - `template`: a recurring bill's template, not an entry.
 * - `single`: one row with no links.
 * - `funded`: a buy or a sell and the one transfer that moved its cash.
 * - `posting`: a coupon or dividend: income, and any fee, sweep and bonus shares.
 * - `linked`: any other set of paired rows (a reinvested dividend from a book
 *   file, a trade whose cash leg lost its link).
 * - `bill`: one row posted from a recurring bill.
 * - `bill-fund`: a monthly fund purchase: the debit and the buy it paid for.
 * - `mortgage`: a mortgage payment: the transfer, its principal and its interest.
 * - `bill-broken`: rows of a posting that has parts missing, parts too many or
 *   parts that cannot be told from another posting's.
 */
export type GroupKind = 'template' | 'single' | 'funded' | 'posting' | 'linked' | 'bill' | 'bill-fund' | 'mortgage' | 'bill-broken';

/** What each row of a posting is. */
export type PostingPart = 'payment' | 'principal' | 'interest' | 'purchase';

/** A row of `bill_postings`: one period of a schedule that was posted or skipped (recurring.ts writes them). */
export interface PostingRecord {
  id: number;
  bill_id: number;
  kind: 'post' | 'skip';
  /** The date it was scheduled for. The entry keeps the day it was paid. */
  period: string;
  /** How many rows it wrote. */
  entries: number;
  frequency: string | null;
  /** The schedule before and after. No dates: it moved nothing (it replaced an undone posting). */
  next_before: string | null;
  payments_before: number | null;
  next_after: string | null;
  payments_after: number | null;
  created_at: string;
  undone_at: string | null;
  /** Undone, and the schedule went back to before it. */
  returned: number;
}

export interface EntryGroup {
  kind: GroupKind;
  /** Every row of the group, the one asked about included, lowest id first. */
  rows: EntryRow[];
  splits: Map<number, SplitRow[]>;
  trades: Map<number, TradeRow>;
  /** The posting these rows were written by. Absent for anything else, and for postings from before records were kept. */
  record?: PostingRecord;
  /** The transfer: `funded`, `bill-fund` and `mortgage`. */
  cash?: EntryRow;
  /** The buy or sell: `funded` and `bill-fund`. */
  trade?: EntryRow;
  /** `mortgage`. */
  principal?: EntryRow;
  interest?: EntryRow;
}

/** The rows that go together with `id`, or null when there is no such row. */
export function entryGroup(db: DB, id: number): EntryGroup | null {
  const row = db.prepare('SELECT * FROM transactions WHERE id = ?').get(id) as EntryRow | undefined;
  if (!row) return null;
  const linked = new Map<number, EntryRow>([[row.id, row]]);
  let posting: number | undefined;
  if (row.bill_id === null) {
    // A template can carry no link, and no link reaches one.
    const byPair = db.prepare('SELECT * FROM transactions WHERE pair_id = ? AND bill_id IS NULL');
    const postingOf = db.prepare('SELECT posting_id FROM bill_posting_rows WHERE transaction_id = ?').pluck();
    const byPosting = db.prepare('SELECT t.* FROM bill_posting_rows m JOIN transactions t ON t.id = m.transaction_id WHERE m.posting_id = ?');
    // Rows of that day which no posting lists: an older posting, found the only way there is.
    // Next to one that is listed they should not be, and then it is not known to be whole.
    const byBill = db.prepare(
      `SELECT * FROM transactions t WHERE from_bill = ? AND date = ? AND bill_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM bill_posting_rows m WHERE m.transaction_id = t.id)`,
    );
    // The map grows while it is walked, so a row reached by one link is followed by its other one.
    for (const r of linked.values()) {
      const listed = postingOf.get(r.id) as number | undefined;
      posting ??= listed;
      for (const x of [
        ...((r.pair_id === null ? [] : byPair.all(r.pair_id)) as EntryRow[]),
        ...((listed === undefined ? [] : byPosting.all(listed)) as EntryRow[]),
        ...((r.from_bill === null ? [] : byBill.all(r.from_bill, r.date)) as EntryRow[]),
      ])
        if (!linked.has(x.id)) linked.set(x.id, x);
    }
  }
  const rows = [...linked.values()].sort((a, b) => a.id - b.id);
  const marks = rows.map(() => '?').join(', ');
  const ids = rows.map((r) => r.id);
  const splits = new Map<number, SplitRow[]>(ids.map((x) => [x, []]));
  for (const s of db.prepare(`SELECT * FROM transaction_splits WHERE transaction_id IN (${marks}) ORDER BY id`).all(...ids) as SplitRow[])
    splits.get(s.transaction_id)!.push(s);
  const trades = new Map(
    (db.prepare(`SELECT * FROM trades WHERE transaction_id IN (${marks})`).all(...ids) as TradeRow[]).map((x) => [x.transaction_id, x]),
  );
  const coupon = !!db.prepare(`SELECT 1 FROM coupon_postings WHERE transaction_id IN (${marks})`).get(...ids);
  const all = { rows, splits, trades };
  if (row.bill_id !== null) return { kind: 'template', ...all };
  const paired = rows.some((r) => r.pair_id !== null);
  if (posting !== undefined) {
    const record = db.prepare('SELECT * FROM bill_postings WHERE id = ?').get(posting) as PostingRecord;
    return paired || coupon ? { kind: 'linked', ...all, record } : recordedGroup(db, record, all);
  }
  if (rows.some((r) => r.from_bill !== null)) return paired || coupon ? { kind: 'linked', ...all } : billGroup(db, row, all);
  if (coupon) return { kind: 'posting', ...all };
  return paired ? pairGroup(db, all) : { kind: 'single', ...all };
}

/** A recurring bill posted these rows: taking them back is unpostBill's (recurring.ts), which knows about the schedule. */
export const fromBill = (g: EntryGroup): boolean => !!g.record || g.rows.some((r) => r.from_bill !== null);

/**
 * These rows and what hangs on them, in one word: what a page showed. Their ids
 * do not say it. A new entry takes the highest id plus one, so that of an entry
 * just deleted can be another one's a moment later. `also`: what else was shown.
 */
export const groupKey = (g: EntryGroup, also: unknown = null): string =>
  createHash('sha256').update(JSON.stringify([also, g.rows, [...g.splits], [...g.trades]])).digest('hex').slice(0, 16);

/**
 * The AceMoney file has this row too: it was imported, also when it was edited
 * here since (`adopted`). Deleted, it comes back with the next import, unless
 * that is on record (`rememberDeletion`).
 *
 * In older ledgers some rows that were recorded here are marked as adopted too:
 * corrections.ts did that to the payouts it gave a category. No file has them.
 * Those that came with another import, or from an agent, have a batch. The rest
 * is told by all that such a row is: a number of the app's, no uid, and income.
 * Any other row with the mark is taken for the file's, whatever its number is.
 */
export const isImported = (r: EntryRow): boolean =>
  r.origin !== 'app' ||
  (r.adopted === 1 && r.import_batch === null && !(r.id >= APP_ID_BASE && r.uid === null && r.type === 'income' && r.amount > 0));

/**
 * Put on record that an imported entry or schedule was deleted here. The row has
 * nothing left to carry a flag, so an import goes by this (`passedOver` in
 * import-ledger.ts). One record for each deletion, also of a uid that has one:
 * an undo takes out its own, by the id this returns, and no other.
 */
export const rememberDeletion = (db: DB, r: { uid: string | null; account: number | null; date: string; amount: number | null; note: string | null }): number =>
  Number(
    db
      .prepare('INSERT INTO deleted_imports (uid, deleted_at, account, date, amount, note) VALUES (?, ?, (SELECT name FROM accounts WHERE id = ?), ?, ?, ?)')
      .run(r.uid, new Date().toISOString(), r.account, r.date, r.amount, r.note).lastInsertRowid,
  );

type Rows = Pick<EntryGroup, 'rows' | 'splits' | 'trades'>;

function classOf(db: DB, accountId: number | null): string | null {
  if (accountId === null) return null;
  return (db.prepare('SELECT asset_class AS c FROM accounts WHERE id = ?').get(accountId) as { c: string } | undefined)?.c ?? null;
}

/** No category, or one for the whole amount. */
const oneCategory = (g: Rows, r: EntryRow): boolean => g.splits.get(r.id)!.length === 0 || (g.splits.get(r.id)!.length === 1 && g.splits.get(r.id)![0]!.amount === r.amount);

function pairGroup(db: DB, g: Rows): EntryGroup {
  const isDeal = (r: EntryRow) => ['buy', 'sell'].includes(g.trades.get(r.id)?.type ?? '');
  const trade = g.rows.find(isDeal);
  const cash = g.rows.find((r) => r.type === 'transfer' && !g.trades.has(r.id));
  if (g.rows.length === 2 && trade && cash && isTradeAccount(classOf(db, trade.account_id)) && oneCategory(g, trade)) {
    // A pair with a trade in it need not be a funded one. This is: the cash goes
    // the way the trade says, and what crosses the account is the trade's total.
    const buy = g.trades.get(trade.id)!.type === 'buy';
    const inner = buy ? cash.to_account_id : cash.account_id;
    const crossed = buy ? cash.transfer_amount : cash.amount;
    if (trade.type === (buy ? 'expense' : 'income') && inner === trade.account_id && crossed === Math.abs(trade.amount))
      return { kind: 'funded', ...g, trade, cash };
  }
  return { kind: g.rows.some((r) => r.type === 'income') && !g.rows.some(isDeal) ? 'posting' : 'linked', ...g };
}

/** What a recurring bill posted, by the list kept with the posting: all of its rows are there, and no others, or it is `bill-broken`. */
function recordedGroup(db: DB, record: PostingRecord, g: Rows): EntryGroup {
  const listed = db.prepare('SELECT transaction_id AS id, part FROM bill_posting_rows WHERE posting_id = ?').all(record.id) as Array<{ id: number; part: PostingPart }>;
  const whole = listed.length === record.entries && g.rows.length === record.entries;
  const at = (part: PostingPart) => g.rows.find((r) => listed.some((l) => l.id === r.id && l.part === part));
  const [cash, trade, principal, interest] = [at('payment'), at('purchase'), at('principal'), at('interest')];
  const all = { ...g, record };
  if (whole && cash) {
    if (record.entries === 1) return { kind: 'bill', ...all };
    if (record.entries === 2 && trade && g.trades.get(trade.id)?.type === 'buy') return { kind: 'bill-fund', ...all, cash, trade };
    if (record.entries === 3 && principal && interest) return { kind: 'mortgage', ...all, cash, principal, interest };
  }
  return { kind: 'bill-broken', ...all };
}

/**
 * An account that a loan is kept on: its class says so, or a loan is linked to
 * it. Either can be changed without the other.
 */
export const isLoanAccount = (db: DB, accountId: number | null): boolean =>
  classOf(db, accountId) === 'loan' || !!db.prepare('SELECT 1 FROM loans WHERE account_id = ?').get(accountId);

type MortgagePart = Exclude<PostingPart, 'purchase'>;

/** Which row of a mortgage payment this could be. */
function mortgagePart(db: DB): (r: EntryRow, splits: SplitRow[]) => MortgagePart | null {
  const [principal, interest] = [roleCategoryIds(db, 'mortgage_principal'), roleCategoryIds(db, 'mortgage_interest')];
  return (r, splits) => {
    const has = (role: Set<number>) => r.type === 'expense' && splits.some((s) => role.has(s.category_id ?? -1));
    return r.type === 'transfer' ? 'payment' : has(principal) ? 'principal' : has(interest) ? 'interest' : null;
  };
}

/** The account a mortgage payment has this row on: the transfer goes to it, the principal and the interest are booked there. */
const loanSide = (r: EntryRow): number | null => (r.type === 'transfer' ? r.to_account_id : r.type === 'expense' ? r.account_id : null);

/** That day's rows on this account that carry no link and could be a part of a mortgage payment. They are named, never taken for one. */
function looseParts(db: DB, accountId: number, date: string): Array<{ row: EntryRow; splits: SplitRow[]; part: MortgagePart }> {
  const part = mortgagePart(db);
  const splitsOf = db.prepare('SELECT * FROM transaction_splits WHERE transaction_id = ? ORDER BY id');
  return (
    db
      .prepare(
        `SELECT * FROM transactions t
          WHERE date = ? AND ((type = 'transfer' AND to_account_id = ?) OR (type = 'expense' AND account_id = ?))
            AND from_bill IS NULL AND pair_id IS NULL AND bill_id IS NULL AND NOT EXISTS (SELECT 1 FROM bill_posting_rows m WHERE m.transaction_id = t.id) ORDER BY id`,
      )
      .all(date, accountId, accountId) as EntryRow[]
  ).flatMap((row) => {
    const splits = splitsOf.all(row.id) as SplitRow[];
    const is = part(row, splits);
    return is ? [{ row, splits, part: is }] : [];
  });
}

/**
 * The account of the mortgage payment that these rows of one bill are, or are a
 * part of; null when nothing says so. It is asked where no list was kept of what
 * was posted together, and most of what could tell can have been changed since:
 * the class of the account, the loan linked to it, the bill itself. So none of
 * it is taken alone. Any of these will do:
 *   - two of: it is a loan's account, the bill has booked a principal or an
 *     interest there, the bill has sent money there; now or on any day;
 *   - a principal and an interest among the rows;
 *   - the three rows of a payment on the one day, some of them without a link.
 */
function mortgageAccount(db: DB, g: Rows): number | null {
  const part = mortgagePart(db);
  const bill = g.rows[0]!.from_bill;
  const signs = db.prepare(
    `SELECT EXISTS (SELECT 1 FROM transactions t JOIN transaction_splits s ON s.transaction_id = t.id
                     WHERE t.from_bill = @bill AND t.type = 'expense' AND t.account_id = @at AND s.category_id IN ${roleIds(['mortgage_principal', 'mortgage_interest'])})
          + EXISTS (SELECT 1 FROM transactions WHERE type = 'transfer' AND to_account_id = @at AND (from_bill = @bill OR bill_id = @bill))`,
  ).pluck();
  for (const at of new Set(g.rows.map(loanSide))) {
    if (at === null) continue;
    const rows = g.rows.filter((r) => loanSide(r) === at);
    if ((signs.get({ bill, at }) as number) + (isLoanAccount(db, at) ? 1 : 0) > 1) return at;
    const parts = new Set(rows.map((r) => part(r, g.splits.get(r.id)!)));
    if (parts.has('principal') && parts.has('interest')) return at;
    for (const x of looseParts(db, at, rows[0]!.date)) parts.add(x.part);
    if (parts.has('payment') && parts.has('principal') && parts.has('interest')) return at;
  }
  return null;
}

/**
 * What a recurring bill posted before postings were listed: a fund purchase of
 * two rows, a mortgage payment of three, or one row. The first two are told by
 * what the rows hold: where the transfer goes, what was bought there, the roles
 * of the categories. Never by names, nor by what the account and the bill are
 * now: that says what the next posting will be.
 *
 * Any other rows are a posting each only when nothing says that they are part of
 * one of those two. Then something is missing, or there are rows of two postings
 * and nothing says which belong together: `bill-broken`.
 */
function billGroup(db: DB, row: EntryRow, g: Rows): EntryGroup {
  const transfers = g.rows.filter((r) => r.type === 'transfer');
  const cash = transfers[0];
  // What was posted with a transfer is an expense on the account it goes to.
  const beside = g.rows.filter((r) => r.type === 'expense' && transfers.some((x) => x.to_account_id === r.account_id));
  if (cash && transfers.length === 1 && beside.length === g.rows.length - 1 && beside.every((r) => oneCategory(g, r))) {
    const [a, b] = beside;
    if (beside.length === 1 && g.trades.get(a!.id)?.type === 'buy') return { kind: 'bill-fund', ...g, cash, trade: a };
    if (beside.length === 2 && beside.every((r) => !g.trades.has(r.id))) {
      const [p, i] = [roleCategoryIds(db, 'mortgage_principal'), roleCategoryIds(db, 'mortgage_interest')];
      const is = (r: EntryRow, role: Set<number>) => role.has(g.splits.get(r.id)![0]?.category_id ?? -1);
      if (is(a!, p) && is(b!, i)) return { kind: 'mortgage', ...g, cash, principal: a, interest: b };
      if (is(b!, p) && is(a!, i)) return { kind: 'mortgage', ...g, cash, principal: b, interest: a };
    }
  }
  const deal = (r: EntryRow) => g.trades.has(r.id) && g.trades.get(r.id)!.type !== 'dividend';
  if (beside.length || g.rows.some(deal) || mortgageAccount(db, g) !== null) return { kind: 'bill-broken', ...g };
  return { kind: 'bill', rows: [row], splits: new Map([[row.id, g.splits.get(row.id)!]]), trades: new Map(g.trades.has(row.id) ? [[row.id, g.trades.get(row.id)!]] : []) };
}

/**
 * Why the rows of a recurring posting cannot be taken back as one, for whoever
 * has to sort it out; null when they are all there and nothing else is with
 * them. Taking back part of a mortgage payment leaves the rest on the loan as a
 * debt nobody has, and which row is missing, or is one too many, is not guessed:
 * the rows found are named, and those of the same day that carry no link to them.
 */
export function postingProblem(db: DB, g: EntryGroup): string | null {
  if (!fromBill(g) || (g.kind !== 'bill-broken' && g.kind !== 'linked')) return null;
  const part = mortgagePart(db);
  const purchase = g.rows.some((r) => g.trades.get(r.id)?.type === 'buy');
  const name = (r: EntryRow, splits: SplitRow[]) => {
    const is = part(r, splits);
    return is === 'payment'
      ? purchase
        ? t('扣款 #{id}', { id: r.id })
        : t('轉帳 #{id}', { id: r.id })
      : g.trades.get(r.id)?.type === 'buy'
        ? t('買進 #{id}', { id: r.id })
        : is === 'principal'
          ? t('本金 #{id}', { id: r.id })
          : is === 'interest'
            ? t('利息 #{id}', { id: r.id })
            : t('其他 #{id}', { id: r.id });
  };
  const found = g.rows.map((r) => name(r, g.splits.get(r.id)!)).join(listSep());
  // A list says what it was written for. Without one, the rows have to.
  const loan = g.kind === 'linked' ? null : !g.record ? mortgageAccount(db, g) : g.record.entries === 3 ? loanSide(g.rows[0]!) : null;
  const what =
    g.kind === 'linked'
      ? t('這次過帳的列還連著別的紀錄，分不出哪些該一起刪：{found}。', { found })
      : loan !== null
        ? t('房貸過帳要有轉帳、本金、利息各一列，這次找到的是：{found}。', { found })
        : purchase
          ? t('定期定額過帳要有扣款、買進各一列，這次找到的是：{found}。', { found })
          : t('同一天有好幾列，分不出是一次過帳還是好幾次：{found}。', { found });
  // Older postings of a mortgage carry the bill on their transfer only.
  const loose = loan === null ? [] : looseParts(db, loan, g.rows.find((r) => loanSide(r) === loan)!.date);
  return (
    t('這次過帳的列對不起來，所以一列都沒有刪，排程也沒有動。') +
    what +
    (loose.length ? t('同一天貸款帳戶上還有沒連在一起的{rows}，程式不會猜是不是這一期的；那些可以各自修改或刪除。', { rows: loose.map((x) => name(x.row, x.splits)).join(listSep()) }) : '') +
    t('這次付款如果要沖銷，請另外記一筆相反的紀錄；只是金額不對，請另外記一筆差額。')
  );
}

/**
 * Delete these rows and everything that hangs on them. Dependent rows first:
 * foreign keys are on, and a trade or a posting record outlives no entry. Which
 * rows go together is the caller's business (`entryGroup`). Run it in a transaction.
 */
export function removeRows(db: DB, ids: number[]): void {
  for (const table of ['transaction_splits', 'transaction_tags', 'trades', 'coupon_postings', 'bill_posting_rows']) {
    const del = db.prepare(`DELETE FROM ${table} WHERE transaction_id = ?`);
    for (const id of ids) del.run(id);
  }
  const del = db.prepare('DELETE FROM transactions WHERE id = ?');
  for (const id of ids) del.run(id);
}
