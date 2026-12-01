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
 *   propose_edit      addEntry with an id (the edit form), so an imported row is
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
 * it is after the write, the deleted_imports uids the write added and, for an
 * unposted bill, the bill row before and after. Undo puts the old rows back
 * with their own ids and removes those deleted_imports records -- but only if
 * nothing changed since: if the rows (or the bill) no longer match the "after"
 * picture, someone edited them later and undo refuses rather than overwrite it.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import {
  addEntry,
  deleteEntry,
  payeeIdFor,
  resolveCategory,
  TRADE_ACCOUNT_CLASSES,
  TRADE_KINDS,
  tradeAmount,
  type EntryInput,
} from '../entry.js';
import { postDividend } from '../dividends.js';
import { postCoupon } from '../coupons.js';
import { cashBalances, shareCounts } from '../networth.js';
import { amt, findAccount, qty, today, type ToolResult } from './read.js';
import type { Principal } from './tokens.js';
import { balancesOf, baselineDate, CONFIRM_HINT, cleanAmount, DraftError, dryRun, storeDraft } from './drafts.js';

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
}

export interface Journal {
  kind: 'edit' | 'delete';
  before: Snapshot;
  after: Snapshot;
  /** uids this write added to deleted_imports (an imported row deleted). */
  deleted_imports: string[];
  /** A posted bill's schedule, when deleting the posting moved it. */
  bill: { id: number; before: Row; after: Row } | null;
}

export const journalSize = (j: Journal): number => j.before.transactions.length;

const QTY = /^\d+(\.\d+)?$/;

function snapshot(db: DB, ids: number[]): Snapshot {
  const list = [...new Set(ids)].sort((a, b) => a - b);
  if (!list.length) return { transactions: [], splits: [], trades: [], tags: [] };
  const marks = list.map(() => '?').join(', ');
  const all = (sql: string) => db.prepare(sql).all(...list) as Row[];
  const coupons = all(`SELECT * FROM coupon_postings WHERE transaction_id IN (${marks}) ORDER BY account_id, coupon_date`);
  return {
    transactions: all(`SELECT * FROM transactions WHERE id IN (${marks}) ORDER BY id`),
    splits: all(`SELECT * FROM transaction_splits WHERE transaction_id IN (${marks}) ORDER BY id`),
    trades: all(`SELECT * FROM trades WHERE transaction_id IN (${marks}) ORDER BY transaction_id`),
    tags: all(`SELECT * FROM transaction_tags WHERE transaction_id IN (${marks}) ORDER BY transaction_id, tag_id`),
    // Only when there are some, so a journal written before coupon_postings
    // existed still compares equal to the rows it describes.
    ...(coupons.length ? { coupons } : {}),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The rows that go together with `id`, the way deleteEntry groups them: every
 * leg of a bill posting (same bill, same date), every row of a pair (a trade
 * and its funding leg, a dividend's income, fee and sweep), or the row alone.
 */
function groupOf(db: DB, id: number): number[] {
  const r = db.prepare('SELECT from_bill, date, pair_id FROM transactions WHERE id = ?').get(id) as
    | { from_bill: number | null; date: string; pair_id: number | null }
    | undefined;
  if (!r) return [];
  const ids = (sql: string, ...a: unknown[]) => (db.prepare(sql).all(...a) as Array<{ id: number }>).map((x) => x.id);
  if (r.from_bill !== null) return ids('SELECT id FROM transactions WHERE from_bill = ? AND date = ? ORDER BY id', r.from_bill, r.date);
  if (r.pair_id !== null) return ids('SELECT id FROM transactions WHERE pair_id = ? ORDER BY id', r.pair_id);
  return [id];
}

const TABLE_COLUMNS = new Map<string, Set<string>>();
function columnsOf(db: DB, table: string): Set<string> {
  let c = TABLE_COLUMNS.get(table);
  if (!c) {
    c = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((x) => x.name));
    TABLE_COLUMNS.set(table, c);
  }
  return c;
}

function insertRow(db: DB, table: string, row: Row): void {
  const known = columnsOf(db, table);
  const cols = Object.keys(row);
  for (const c of cols) if (!known.has(c)) throw new DraftError(`journal names an unknown column ${table}.${c}; refusing to restore`);
  db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c] as never));
}

function deleteRows(db: DB, ids: number[]): void {
  for (const id of ids) {
    db.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(id);
    db.prepare('DELETE FROM transaction_tags WHERE transaction_id = ?').run(id);
    db.prepare('DELETE FROM trades WHERE transaction_id = ?').run(id);
    db.prepare('DELETE FROM coupon_postings WHERE transaction_id = ?').run(id);
  }
  for (const id of ids) db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
}

/** Undo an edit or delete from its journal (see the file comment). Returns rows restored. */
export function restoreJournal(db: DB, j: Journal): number {
  const afterIds = j.after.transactions.map((r) => Number(r.id));
  const beforeIds = j.before.transactions.map((r) => Number(r.id));
  if (!same(snapshot(db, afterIds), j.after))
    throw new DraftError(
      `entr${afterIds.length === 1 ? 'y' : 'ies'} #${afterIds.join(', #')} changed after this batch was written; undoing it would overwrite that change. Correct it in the web UI instead.`,
    );
  const taken = beforeIds.filter((id) => !afterIds.includes(id) && db.prepare('SELECT 1 FROM transactions WHERE id = ?').get(id));
  if (taken.length) throw new DraftError(`entry id #${taken.join(', #')} is in use again; the deleted rows cannot come back with their ids`);
  if (j.bill) {
    const now = db.prepare('SELECT * FROM bills WHERE id = ?').get(j.bill.id) as Row | undefined;
    if (!same(now, j.bill.after))
      throw new DraftError(`recurring bill ${j.bill.id} was posted, skipped or edited since; restoring the deleted posting could post a period twice`);
  }
  // A coupon period posted again since: bringing the old posting back would settle it twice.
  const reposted = (j.before.coupons ?? []).filter((c) =>
    db
      .prepare('SELECT 1 FROM coupon_postings WHERE account_id = ? AND coupon_date = ? AND transaction_id NOT IN (' + (afterIds.length ? afterIds.map(() => '?').join(', ') : 'NULL') + ')')
      .get(c.account_id as never, c.coupon_date as never, ...(afterIds as never[])),
  );
  if (reposted.length)
    throw new DraftError(`coupon ${reposted.map((c) => String(c.coupon_date)).join(', ')} was posted again since; restoring the deleted posting would post it twice`);
  deleteRows(db, afterIds);
  for (const r of j.before.transactions) insertRow(db, 'transactions', r);
  for (const r of j.before.splits) insertRow(db, 'transaction_splits', r);
  for (const r of j.before.trades) insertRow(db, 'trades', r);
  for (const r of j.before.tags) insertRow(db, 'transaction_tags', r);
  for (const r of j.before.coupons ?? []) insertRow(db, 'coupon_postings', r);
  for (const uid of j.deleted_imports) db.prepare('DELETE FROM deleted_imports WHERE uid = ?').run(uid);
  if (j.bill) {
    const cols = Object.keys(j.bill.before).filter((c) => c !== 'id');
    const known = columnsOf(db, 'bills');
    if (cols.some((c) => !known.has(c))) throw new DraftError('journal names an unknown bills column; refusing to restore');
    db.prepare(`UPDATE bills SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => j.bill!.before[c] as never), j.bill.id);
  }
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

/** Rows as a preview shows them. */
function describeRows(db: DB, ids: number[]): Array<Record<string, unknown>> {
  if (!ids.length) return [];
  return (
    db
      .prepare(
        `SELECT t.id, t.date, t.type, t.amount, t.transfer_amount, t.comment, a.name AS account, a.currency,
                ta.name AS to_account, ta.currency AS to_currency, c.full_name AS category, p.name AS payee,
                tr.type AS trade, tr.quantity, tr.price, tr.commission, s.name AS security, t.origin, t.adopted
           FROM transactions t JOIN accounts a ON a.id = t.account_id
           LEFT JOIN accounts ta ON ta.id = t.to_account_id
           LEFT JOIN transaction_splits sp ON sp.transaction_id = t.id
           LEFT JOIN categories c ON c.id = sp.category_id
           LEFT JOIN payees p ON p.id = t.payee_id
           LEFT JOIN trades tr ON tr.transaction_id = t.id
           LEFT JOIN securities s ON s.id = tr.security_id
          WHERE t.id IN (${ids.map(() => '?').join(', ')}) GROUP BY t.id ORDER BY t.id`,
      )
      .all(...ids) as Array<{
      id: number; date: string; type: string; amount: number; transfer_amount: number | null; comment: string | null;
      account: string; currency: string; to_account: string | null; to_currency: string | null; category: string | null;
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
    category: r.category,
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
    };
  });
  if ('error' in dry) throw new DraftError(dry.error ?? 'refused');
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
    balances: balancePreview(db, touched, horizon, dry.after, before),
    warnings,
  };
  const change: TradeChange = { input, payee };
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
  input: EntryInput;
  payee: string | null;
  before: Snapshot;
}

/**
 * The input the edit form would submit for this row unchanged: the same fields
 * it prefills, the funding account recovered from the pair (pages3.ts does the
 * same so a save does not drop the transfer), and the row's own cleared state.
 */
function currentInput(db: DB, id: number): { input: EntryInput; payee: string | null; row: Row } {
  const t = db.prepare('SELECT * FROM transactions WHERE id = ?').get(id) as Row | undefined;
  if (!t) throw new DraftError(`no entry #${id} (search_transactions shows ids)`);
  if (t.bill_id !== null) throw new DraftError(`#${id} is a recurring-bill template, not an entry; templates are edited on the 週期收支 page`); // i18n-ignore: agent-facing English, names the page as the UI does
  if (t.from_bill !== null)
    throw new DraftError(`#${id} was posted from recurring bill ${t.from_bill} with ${groupOf(db, id).length} leg(s); editing one leg would detach it. propose_delete it (unposts every leg) and post it again with propose_bill_post.`);
  const trade = db.prepare('SELECT * FROM trades WHERE transaction_id = ?').get(id) as Row | undefined;
  if (t.pair_id !== null && (t.pair_id !== t.id || !trade || trade.type === 'dividend'))
    throw new DraftError(
      t.pair_id !== t.id
        ? `#${id} is the funding leg of trade #${t.pair_id}; edit #${t.pair_id} instead`
        : `#${id} is part of a dividend or coupon posting (${groupOf(db, id).length} rows); propose_delete it and post it again with propose_dividend`,
    );
  const splits = db.prepare('SELECT category_id FROM transaction_splits WHERE transaction_id = ?').all(id) as Array<{ category_id: number | null }>;
  if (splits.length > 1) throw new DraftError(`#${id} is split across ${splits.length} categories; the edit form (and this tool) would merge them into one. Edit it in the web UI.`);
  const payeeName = t.payee_id ? ((db.prepare('SELECT name FROM payees WHERE id = ?').get(t.payee_id) as { name: string } | undefined)?.name ?? null) : null;
  const funding = trade
    ? ((db
        .prepare(
          `SELECT CASE WHEN x.account_id = ? THEN x.to_account_id ELSE x.account_id END AS aid
             FROM transactions x WHERE x.pair_id = ? AND x.type = 'transfer' AND x.id != ?`,
        )
        .get(t.account_id, t.id, t.id) as { aid: number } | undefined)?.aid ?? null)
    : null;
  const amount = Number(t.amount);
  const transfer = t.transfer_amount === null ? null : Number(t.transfer_amount);
  const input: EntryInput = {
    id,
    date: String(t.date),
    type: t.type as EntryInput['type'],
    accountId: Number(t.account_id),
    amount: D.toString(D.fromMinor(Math.abs(amount)), 2),
    toAccountId: t.to_account_id === null ? null : Number(t.to_account_id),
    transferAmount: transfer !== null && t.type === 'transfer' ? D.toString(D.fromMinor(Math.abs(transfer)), 2) : null,
    categoryId: splits[0]?.category_id ?? null,
    comment: (t.comment as string | null) ?? null,
    state: (t.state as EntryInput['state']) ?? undefined,
    trade: trade
      ? {
          tradeType: String(trade.type),
          securityId: Number(trade.security_id),
          quantity: (trade.quantity as string | null) ?? null,
          price: (trade.price as string | null) ?? null,
          commission: (trade.commission as string | null) ?? null,
          fundingAccountId: funding,
        }
      : null,
  };
  return { input, payee: payeeName, row: t };
}

export function proposeEdit(db: DB, p: Principal, a: EditProposal): ToolResult {
  const changes = (['date', 'amount', 'to_amount', 'category', 'payee', 'memo'] as const).filter((k) => a[k] !== undefined);
  if (!changes.length) throw new DraftError('nothing to change: give date, amount, to_amount, category, payee or memo');
  const { input: cur, payee: curPayee, row } = currentInput(db, a.id);
  const input: EntryInput = { ...cur };
  let payee = curPayee;
  if (a.date !== undefined) input.date = checkDate(a.date);
  if (a.amount !== undefined) {
    if (cur.trade && TRADE_KINDS[cur.trade.tradeType]?.amountFromQty)
      throw new DraftError(`#${a.id} is a ${cur.trade.tradeType}: its amount is quantity x price ± fee. Delete it and propose_trade again with the right figures.`);
    if (cur.trade && TRADE_KINDS[cur.trade.tradeType]?.sign === 0) throw new DraftError(`#${a.id} moves shares without cash; it has no amount to change`);
    input.amount = cleanAmount(a.amount, 'amount');
  }
  if (a.to_amount !== undefined) {
    if (cur.type !== 'transfer') throw new DraftError('to_amount is only for transfers');
    input.transferAmount = cleanAmount(a.to_amount, 'to_amount');
  } else if (a.amount !== undefined && cur.type === 'transfer' && cur.toAccountId) {
    // Same currency: both sides move together. Across currencies the landed amount must be restated.
    const cross = findAccount(db, cur.accountId).currency !== findAccount(db, cur.toAccountId).currency;
    if (cross) throw new DraftError('this transfer is between currencies: give to_amount (the amount received) together with amount');
    input.transferAmount = null;
  }
  if (a.category !== undefined) {
    if (cur.type === 'transfer') throw new DraftError('a transfer has no category');
    const c = resolveCategory(db, a.category);
    if (c.error) throw new DraftError(`${c.error} (list_categories; unknown categories are never created)`);
    input.categoryId = c.id;
  }
  if (a.payee !== undefined) payee = a.payee.trim() || null;
  if (a.memo !== undefined) input.comment = a.memo.trim() || null;

  const group = groupOf(db, a.id);
  const before = snapshot(db, group);
  const beforeRows = describeRows(db, group);
  const touchedBefore = accountsOf(before.transactions);
  const touched = [...new Set([...touchedBefore, input.accountId, ...(input.toAccountId ? [input.toAccountId] : [])])];
  const horizon = [today(), String(row.date), input.date].sort().at(-1)!;
  const balBefore = balancesOf(db, touched, horizon);
  const knownPayees = new Set((db.prepare('SELECT name FROM payees').all() as Array<{ name: string }>).map((r) => r.name));
  const dry = dryRun(db, () => {
    const r = addEntry(db, { ...input, payeeId: payeeIdFor(db, payee) });
    if (!r.ok || !r.id) return { error: r.error ?? 'refused' };
    const ids = groupOf(db, r.id);
    return { rows: describeRows(db, ids), after: balancesOf(db, touched, horizon) };
  });
  if ('error' in dry) throw new DraftError(dry.error ?? 'refused');

  const warnings: string[] = [];
  const old = beforeRows.find((r) => r.id === a.id)!;
  const neu = dry.rows.find((r) => r.id === a.id)!;
  if (a.amount === undefined && old.amount_stored !== neu.amount_stored)
    warnings.push(`saving re-derives the amount from the trade: ${old.amount_stored} -> ${neu.amount_stored}`);
  if (row.origin !== 'app')
    warnings.push(
      'imported entry: saving adopts it (origin becomes app, adopted=1, its uid is kept so a re-import skips it)' +
        (a.amount !== undefined || a.date !== undefined || a.to_amount !== undefined ? '; the AceMoney reconciliation in verify will show this as a difference, which is expected' : ''),
    );
  if (payee && !knownPayees.has(payee)) warnings.push(`new payee "${payee}" will be created`);
  if (input.date > today()) warnings.push(`dated in the future (${input.date})`);
  const history = historyWarning(db, [String(row.date), input.date], warnings);
  const preview = {
    entry_id: a.id,
    changed: changes,
    before: beforeRows,
    after: dry.rows,
    balances: balancePreview(db, touched, horizon, dry.after, balBefore),
    warnings,
  };
  const change: EditChange = { id: a.id, input, payee, before };
  return finish(db, p, 'edit', change, preview, history, `edit #${a.id} (${changes.join(', ')}): ${line(old)} => ${line(neu)}.`);
}

// ---------------------------------------------------------------------------
// Deletes

interface DeleteChange {
  id: number;
  before: Snapshot;
}

export function proposeDelete(db: DB, p: Principal, a: { id: number }): ToolResult {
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
  const bill = t.from_bill !== null ? (db.prepare('SELECT next_date FROM bills WHERE id = ?').get(t.from_bill) as { next_date: string } | undefined) : undefined;
  const dry = dryRun(db, () => {
    const r = deleteEntry(db, a.id);
    if (!r.ok) return { error: r.error ?? 'refused' };
    return {
      after: balancesOf(db, touched, horizon),
      nextDate: t.from_bill !== null ? ((db.prepare('SELECT next_date FROM bills WHERE id = ?').get(t.from_bill) as { next_date: string } | undefined)?.next_date ?? null) : null,
    };
  });
  if ('error' in dry) throw new DraftError(dry.error ?? 'refused');
  const warnings: string[] = [];
  if (group.length > 1) warnings.push(`removes ${group.length} rows together (#${group.join(', #')}): ${t.from_bill !== null ? 'every leg of a recurring-bill posting' : 'a trade with its funding leg, or a dividend/coupon posting'}`);
  if (t.from_bill !== null && bill && dry.nextDate !== bill.next_date) warnings.push(`recurring bill ${t.from_bill}'s next date moves back from ${bill.next_date} to ${dry.nextDate}, so this period is due again`);
  const imported = before.transactions.filter((r) => r.origin !== 'app');
  if (imported.length) warnings.push(`imported entr${imported.length === 1 ? 'y' : 'ies'}: the uid goes to deleted_imports so a re-import does not bring it back (undo removes that record)`);
  if (before.trades.length) warnings.push('removes a trade: the holding quantity and cost basis change');
  const history = historyWarning(db, dates, warnings);
  const preview = {
    entry_id: a.id,
    deletes: rows,
    balances: balancePreview(db, touched, horizon, dry.after, balBefore),
    warnings,
  };
  const change: DeleteChange = { id: a.id, before };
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
    if (!same(before, c.before)) throw new DraftError(`entry #${c.id} changed since the proposal; propose the edit again`);
    const r = addEntry(db, { ...c.input, payeeId: payeeIdFor(db, c.payee) });
    if (!r.ok || !r.id) throw new DraftError(`refused at confirm: ${r.error ?? 'unknown error'}`);
    const after = snapshot(db, groupOf(db, r.id));
    return { ids: [r.id], tag: [], summary: `Edited #${r.id}.`, journal: { kind: 'edit', before, after, deleted_imports: [], bill: null } };
  }
  const c = raw as DeleteChange;
  const group = groupOf(db, c.id);
  const before = snapshot(db, group);
  if (!same(before, c.before)) throw new DraftError(`entry #${c.id} changed since the proposal; propose the delete again`);
  const billId = before.transactions.find((r) => r.from_bill !== null)?.from_bill as number | undefined;
  const billBefore = billId !== undefined ? (db.prepare('SELECT * FROM bills WHERE id = ?').get(billId) as Row) : null;
  const uids = before.transactions.filter((r) => r.origin !== 'app' && r.uid).map((r) => String(r.uid));
  const known = new Set(
    uids.filter((u) => db.prepare('SELECT 1 FROM deleted_imports WHERE uid = ?').get(u)),
  );
  const r = deleteEntry(db, c.id);
  if (!r.ok) throw new DraftError(`refused at confirm: ${r.error ?? 'unknown error'}`);
  const added = uids.filter((u) => !known.has(u) && db.prepare('SELECT 1 FROM deleted_imports WHERE uid = ?').get(u));
  const billAfter = billId !== undefined ? (db.prepare('SELECT * FROM bills WHERE id = ?').get(billId) as Row) : null;
  return {
    ids: group,
    tag: [],
    summary: `Deleted #${group.join(', #')}.`,
    journal: {
      kind: 'delete',
      before,
      after: snapshot(db, []),
      deleted_imports: added,
      bill: billId !== undefined && billBefore && billAfter ? { id: billId, before: billBefore, after: billAfter } : null,
    },
  };
}
