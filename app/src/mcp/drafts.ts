/**
 * Agent writes, in two phases: propose (nothing written) and confirm.
 *
 * Why it is safe to let an agent near the ledger:
 *
 *   1. **Propose runs the real write and rolls it back.** `proposeEntries` calls
 *      `addEntry` -- the function behind the entry form, the quick-entry page and
 *      the CSV import -- inside a transaction that is always rolled back. So the
 *      validation is the form's own, not a copy that could drift (rule 10), and
 *      the preview shows the row exactly as it would be stored (signs included)
 *      and each account's balance after it. Nothing persists but the draft.
 *   2. **Confirm is single-use, expires, and is bound to whoever proposed.** The
 *      draft lives in `agent_drafts` (so stdio and HTTP behave the same) and is
 *      closed in the same transaction that writes the entries.
 *   3. **Every confirmed draft is one batch** in `import_batches` (kind
 *      'agent'), the mechanism the CSV import uses, so it is listed and undone
 *      as a unit; edits keep the batch tag (`addEntry`).
 *   4. **Confirm verifies before it commits.** The balance baseline is checked
 *      before and after the write, inside the transaction. A draft dated after
 *      the baseline cannot move a baselined balance; if it did anyway, the write
 *      is rolled back. A draft dated on or before the baseline date is a
 *      deliberate change of history: it is flagged at propose time and needs
 *      `allow_history_change`, and even then may only move the accounts it names.
 */
import { randomBytes } from 'node:crypto';
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { addEntry, payeeIdFor, resolveCategory, type EntryInput } from '../entry.js';
import { duplicatePool, listBatches, takeDuplicate, undoBatch } from '../csv-import.js';
import { cashBalances } from '../networth.js';
import { checkBaseline, baselineInfo } from '../baseline.js';
import { duePosts, listBills, postBill } from '../recurring.js';
import { amt, findAccount, InputError, today, type ToolResult } from './read.js';
import type { Principal } from './tokens.js';
import { applyChange, isChangeKind, journalSize, restoreJournal, type Journal } from './changes.js';

/** How long a proposal stays confirmable. */
export const DRAFT_TTL_MINUTES = 30;
/** Most entries in one draft (one batch). */
export const MAX_ENTRIES = 50;

export class DraftError extends InputError {
  override name = 'DraftError';
}

class Rollback extends Error {}

/** Run `fn` inside a transaction that is always rolled back; return what it returned. */
export function dryRun<T>(db: DB, fn: () => T): T {
  let out: T | undefined;
  let ran = false;
  try {
    db.transaction(() => {
      out = fn();
      ran = true;
      throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  if (!ran) throw new Error('dry run did not complete');
  return out as T;
}

const AMOUNT = /^\d+(\.\d{1,2})?$/;

export function cleanAmount(v: string | undefined, what: string): string {
  const s = (v ?? '').replace(/[, ]/g, '');
  if (!AMOUNT.test(s)) throw new DraftError(`${what} must be a positive decimal string with at most two decimals, like "1200" or "35.50" (got ${JSON.stringify(v ?? '')})`);
  if (D.parse(s) === D.ZERO) throw new DraftError(`${what} must be greater than zero`);
  return s;
}

export interface EntryProposal {
  type: 'expense' | 'income' | 'transfer';
  account: string;
  amount: string;
  date?: string;
  to_account?: string;
  to_amount?: string;
  category?: string;
  payee?: string;
  memo?: string;
  /** Optional check: the account's currency must be this. */
  currency?: string;
}

interface StoredEntry {
  input: EntryInput;
  payee: string | null;
}

export interface DraftPayload {
  entries?: StoredEntry[];
  /** Trades, dividends, edits and deletes (changes.ts); its shape is the kind's own. */
  change?: unknown;
  bill?: { billId: number; nextDate: string; date: string; amount: string | null; quantity: string | null; price: string | null; commission: string | null };
  /** Dated on or before the baseline: confirming needs allow_history_change. */
  history: boolean;
  /** Account names the draft writes to; the only ones a history change may move. */
  touches: string[];
}

function newDraftId(): string {
  return 'd_' + randomBytes(16).toString('hex');
}

export function baselineDate(db: DB): string | null {
  return baselineInfo(db)?.asOf ?? null;
}

/** Balance of each account as of `on`, in its own currency. */
export function balancesOf(db: DB, ids: number[], on: string): Map<number, D.Dec> {
  const all = cashBalances(db, on);
  return new Map(ids.map((id) => [id, all.get(id) ?? D.ZERO]));
}

/**
 * An amount far outside what this category (or, without one, this account and
 * type) usually sees: more than three times the largest of at least three
 * entries in the last two years, in the same currency. A slipped decimal is the
 * mistake this catches; a genuinely large purchase only costs a second look.
 */
function unusualAmount(db: DB, e: EntryInput, currency: string, magnitude: bigint): string | null {
  const rows = (
    e.categoryId
      ? db
          .prepare(
            `SELECT ABS(t.amount) AS m FROM transactions t
               JOIN transaction_splits s ON s.transaction_id = t.id
               JOIN accounts a ON a.id = t.account_id
              WHERE s.category_id = ? AND a.currency = ? AND t.bill_id IS NULL AND t.date >= date('now', '-24 months')`,
          )
          .all(e.categoryId, currency)
      : db
          .prepare(
            `SELECT ABS(t.amount) AS m FROM transactions t
              WHERE t.account_id = ? AND t.type = ? AND t.bill_id IS NULL AND t.date >= date('now', '-24 months')`,
          )
          .all(e.accountId, e.type)
  ) as Array<{ m: number }>;
  if (rows.length < 3) return null;
  const max = BigInt(Math.max(...rows.map((r) => r.m)));
  if (magnitude > max * 3n)
    return `unusual amount: more than three times the largest of ${rows.length} similar entries in the last two years (${amt(D.fromMinor(max))} ${currency}); check for a slipped decimal`;
  return null;
}

export function storeDraft(db: DB, p: Principal, kind: string, payload: DraftPayload, preview: unknown): { id: string; expiresAt: string } {
  // Expired drafts are closed lazily; nothing about them is worth keeping long.
  db.prepare("DELETE FROM agent_drafts WHERE created_at < datetime('now', '-7 days')").run();
  const id = newDraftId();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + DRAFT_TTL_MINUTES * 60_000).toISOString();
  db.prepare(
    'INSERT INTO agent_drafts (id, principal, kind, payload, preview, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, p.id, kind, JSON.stringify(payload), JSON.stringify(preview), now.toISOString(), expiresAt);
  return { id, expiresAt };
}

export const CONFIRM_HINT =
  'Nothing has been written. Show this preview to the user (date, account, signed amount, category, payee, balance after, every warning) and call confirm_draft only after they explicitly approve it; otherwise call discard_draft.';

// ---------------------------------------------------------------------------
// Proposing entries

export function proposeEntries(db: DB, p: Principal, list: EntryProposal[]): ToolResult {
  if (!list.length) throw new DraftError('no entries');
  if (list.length > MAX_ENTRIES) throw new DraftError(`at most ${MAX_ENTRIES} entries per draft`);
  const errors: string[] = [];
  const prepared: Array<{ input: EntryInput; payee: string | null; account: ReturnType<typeof findAccount>; to: ReturnType<typeof findAccount> | null; category: string | null }> = [];
  list.forEach((e, i) => {
    const n = list.length > 1 ? `entry ${i + 1}: ` : '';
    try {
      if (!['expense', 'income', 'transfer'].includes(e.type)) throw new DraftError('type must be expense, income or transfer');
      const account = findAccount(db, e.account);
      if (e.currency && e.currency.trim().toUpperCase() !== account.currency)
        throw new DraftError(`account ${account.name} is in ${account.currency}, not ${e.currency}`);
      const amount = cleanAmount(e.amount, 'amount');
      const date = e.date?.trim() || today();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new DraftError('date must be YYYY-MM-DD');
      let to: ReturnType<typeof findAccount> | null = null;
      let toAmount: string | null = null;
      if (e.type === 'transfer') {
        if (!e.to_account) throw new DraftError('a transfer needs to_account');
        to = findAccount(db, e.to_account);
        if (e.category) throw new DraftError('a transfer has no category (the destination account says where the money went)');
        if (e.to_amount) toAmount = cleanAmount(e.to_amount, 'to_amount');
      } else if (e.to_account || e.to_amount) throw new DraftError('to_account and to_amount are only for transfers');
      const cat = e.type === 'transfer' ? { id: null } : resolveCategory(db, e.category);
      if (cat.error) throw new DraftError(`${cat.error} (list_categories; unknown categories are never created)`);
      const input: EntryInput = {
        date,
        type: e.type,
        accountId: account.id,
        amount,
        toAccountId: to?.id ?? null,
        transferAmount: toAmount,
        categoryId: cat.id,
        comment: e.memo?.trim() || null,
      };
      prepared.push({ input, payee: e.payee?.trim() || null, account, to, category: e.category?.trim() || null });
    } catch (err) {
      errors.push(n + (err instanceof Error ? err.message : String(err)));
    }
  });
  if (errors.length) throw new DraftError(errors.join('\n'));

  const touched = [...new Set(prepared.flatMap((x) => [x.account.id, ...(x.to ? [x.to.id] : [])]))];
  const horizon = [today(), ...prepared.map((x) => x.input.date)].sort().at(-1)!;
  const before = balancesOf(db, touched, horizon);
  const knownPayees = new Set(
    (db.prepare('SELECT name FROM payees').all() as Array<{ name: string }>).map((r) => r.name),
  );

  // The real write, rolled back: same validation as the form, and the rows as stored.
  const dry = dryRun(db, () => {
    const out: Array<{ ok: boolean; error?: string; amount?: number; transfer?: number | null }> = [];
    for (const x of prepared) {
      const r = addEntry(db, { ...x.input, payeeId: payeeIdFor(db, x.payee) });
      if (!r.ok || !r.id) {
        out.push({ ok: false, error: r.error });
        continue;
      }
      const row = db.prepare('SELECT amount, transfer_amount FROM transactions WHERE id = ?').get(r.id) as { amount: number; transfer_amount: number | null };
      out.push({ ok: true, amount: row.amount, transfer: row.transfer_amount });
    }
    return { rows: out, after: balancesOf(db, touched, horizon) };
  });
  const refused = dry.rows.map((r, i) => (r.ok ? '' : `${list.length > 1 ? `entry ${i + 1}: ` : ''}${r.error}`)).filter(Boolean);
  if (refused.length) throw new DraftError(refused.join('\n'));

  // Warnings, against the ledger as it is.
  const base = baselineDate(db);
  const pools = new Map<number, ReturnType<typeof duplicatePool>>();
  const pool = (accountId: number) => {
    let pl = pools.get(accountId);
    if (!pl) {
      const ds = prepared.map((x) => x.input.date).sort();
      pl = duplicatePool(db, accountId, ds[0]!, ds.at(-1)!);
      pools.set(accountId, pl);
    }
    return pl;
  };
  const warnings: string[] = [];
  let history = false;
  const entries = prepared.map((x, i) => {
    const stored = dry.rows[i]!;
    const w: string[] = [];
    const effect = x.input.type === 'transfer' ? -BigInt(stored.amount!) : BigInt(stored.amount!);
    const dup = takeDuplicate(pool(x.account.id), x.input.date, effect, x.payee);
    if (dup !== null) w.push(`possible duplicate of entry #${dup} (same account, date and amount${x.payee ? ', compatible payee' : ''})`);
    if (x.to && stored.transfer !== null && stored.transfer !== undefined) {
      const dupTo = takeDuplicate(pool(x.to.id), x.input.date, BigInt(stored.transfer), null);
      if (dupTo !== null && dupTo !== dup) w.push(`possible duplicate of entry #${dupTo} on ${x.to.name}`);
    }
    const unusual = unusualAmount(db, x.input, x.account.currency, BigInt(Math.abs(stored.amount!)));
    if (unusual) w.push(unusual);
    if (x.input.date > today()) w.push(`dated in the future (${x.input.date}); it will not count in today's balances until then`);
    if (base && x.input.date <= base) {
      history = true;
      w.push(`dated on or before the balance baseline (${base}): it changes a frozen historical balance, so confirm_draft needs allow_history_change=true`);
    }
    if (x.account.is_closed) w.push(`account ${x.account.name} is closed`);
    if (x.to?.is_closed) w.push(`account ${x.to.name} is closed`);
    if (x.payee && !knownPayees.has(x.payee)) w.push(`new payee "${x.payee}" will be created`);
    if (x.input.type !== 'transfer' && !x.category) w.push('no category');
    for (const m of w) warnings.push(`${list.length > 1 ? `entry ${i + 1}: ` : ''}${m}`);
    return {
      type: x.input.type,
      date: x.input.date,
      account: { id: x.account.id, name: x.account.name, currency: x.account.currency },
      amount_stored: amt(D.fromMinor(stored.amount!)),
      currency: x.account.currency,
      to_account: x.to ? { id: x.to.id, name: x.to.name, currency: x.to.currency } : null,
      to_amount_stored: x.to && stored.transfer !== null && stored.transfer !== undefined ? amt(D.fromMinor(stored.transfer)) : null,
      category: x.category,
      payee: x.payee,
      memo: x.input.comment ?? null,
      warnings: w,
    };
  });
  const accounts = touched.map((id) => {
    const a = findAccount(db, id);
    return { id, name: a.name, currency: a.currency, balance_before: amt(before.get(id)!), balance_after: amt(dry.after.get(id)!), as_of: horizon };
  });
  const preview = { entries, balances: accounts, warnings };
  const payload: DraftPayload = {
    entries: prepared.map((x) => ({ input: x.input, payee: x.payee })),
    history,
    touches: accounts.map((a) => a.name),
  };
  const d = storeDraft(db, p, 'entries', payload, preview);
  const lines = entries.map(
    (e) =>
      `${e.date} ${e.type} ${e.account.name} ${e.amount_stored} ${e.currency}` +
      (e.to_account ? ` -> ${e.to_account.name}${e.to_amount_stored ? ` ${e.to_amount_stored} ${e.to_account.currency}` : ''}` : '') +
      (e.category ? ` [${e.category}]` : '') +
      (e.payee ? ` ${e.payee}` : ''),
  );
  return {
    summary:
      `Draft ${d.id} (expires ${d.expiresAt}): ${lines.join('; ')}. ` +
      `Balance after: ${accounts.map((a) => `${a.name} ${a.balance_before} -> ${a.balance_after} ${a.currency}`).join('; ')}.` +
      (warnings.length ? ` WARNINGS: ${warnings.join(' | ')}.` : ' No warnings.') +
      ` ${CONFIRM_HINT}`,
    data: { draft_id: d.id, expires_at: d.expiresAt, requires_allow_history_change: history, ...preview, written: false },
  };
}

// ---------------------------------------------------------------------------
// Proposing a recurring-bill posting

export function proposeBillPost(
  db: DB,
  p: Principal,
  args: { bill_id: number; date?: string; amount?: string; quantity?: string; price?: string; commission?: string },
): ToolResult {
  const bill = listBills(db).find((b) => b.id === args.bill_id);
  if (!bill) throw new DraftError(`no recurring bill ${args.bill_id} (recurring_due lists the due ones)`);
  const amount = args.amount ? cleanAmount(args.amount, 'amount') : null;
  const date = args.date?.trim() || bill.nextDate;
  const opts = { amount, date, quantity: args.quantity ?? null, price: args.price ?? null, commission: args.commission ?? null };
  const touched = [bill.accountId, ...(bill.toAccountId ? [bill.toAccountId] : [])];
  const horizon = [today(), date].sort().at(-1)!;
  const before = balancesOf(db, touched, horizon);
  const dry = dryRun(db, () => {
    const r = postBill(db, bill.id, opts);
    if (!r.ok || !r.id) return { error: r.error ?? 'refused' };
    const legs = db
      .prepare(
        `SELECT t.id, t.type, t.amount, t.transfer_amount, t.comment, a.name AS account, a.currency, ta.name AS to_account,
                c.full_name AS category
           FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN accounts ta ON ta.id = t.to_account_id
           LEFT JOIN transaction_splits s ON s.transaction_id = t.id LEFT JOIN categories c ON c.id = s.category_id
          WHERE t.from_bill = ? AND t.date = ? AND t.id >= ? ORDER BY t.id`,
      )
      .all(bill.id, date, r.id) as Array<{ id: number; type: string; amount: number; transfer_amount: number | null; comment: string | null; account: string; currency: string; to_account: string | null; category: string | null }>;
    return { legs, after: balancesOf(db, touched, horizon) };
  });
  if ('error' in dry) throw new DraftError(dry.error ?? 'refused');
  const warnings: string[] = [];
  const due = duePosts(db, { lookaheadDays: 400 }).find((d) => d.bill.id === bill.id);
  if (due?.maybeAlreadyRecorded)
    warnings.push(`possibly already recorded by hand: entry #${due.maybeAlreadyRecorded.id} on ${due.maybeAlreadyRecorded.date} (${amt(due.maybeAlreadyRecorded.amount)})`);
  if (due && due.days > 3) warnings.push(`not due until ${bill.nextDate} (${due.days} days)`);
  const base = baselineDate(db);
  const history = !!base && date <= base;
  if (history) warnings.push(`dated on or before the balance baseline (${base}): confirm_draft needs allow_history_change=true`);
  if (date > today()) warnings.push(`dated in the future (${date})`);
  const accounts = touched.map((id) => {
    const a = findAccount(db, id);
    return { id, name: a.name, currency: a.currency, balance_before: amt(before.get(id)!), balance_after: amt(dry.after.get(id)!), as_of: horizon };
  });
  const legs = dry.legs.map((l) => ({
    type: l.type,
    account: l.account,
    amount_stored: amt(D.fromMinor(l.amount)),
    currency: l.currency,
    to_account: l.to_account,
    to_amount_stored: l.to_account && l.transfer_amount !== null ? amt(D.fromMinor(l.transfer_amount)) : null,
    category: l.category,
    memo: l.comment,
  }));
  const preview = {
    bill: { id: bill.id, description: bill.comment ?? bill.target, next_date: bill.nextDate, frequency: bill.frequency },
    date,
    legs,
    next_date_after: 'advances one period (posting the same period twice is impossible)',
    balances: accounts,
    warnings,
  };
  const d = storeDraft(db, p, 'bill', { bill: { billId: bill.id, nextDate: bill.nextDate, ...opts }, history, touches: accounts.map((a) => a.name) }, preview);
  return {
    summary:
      `Draft ${d.id} (expires ${d.expiresAt}): post "${preview.bill.description}" on ${date} as ${legs.length} entr${legs.length === 1 ? 'y' : 'ies'}: ` +
      legs.map((l) => `${l.account} ${l.amount_stored} ${l.currency}${l.to_account ? ` -> ${l.to_account}` : ''}${l.category ? ` [${l.category}]` : ''}`).join('; ') +
      `. Balance after: ${accounts.map((a) => `${a.name} ${a.balance_before} -> ${a.balance_after} ${a.currency}`).join('; ')}.` +
      (warnings.length ? ` WARNINGS: ${warnings.join(' | ')}.` : ' No warnings.') +
      ` ${CONFIRM_HINT}`,
    data: { draft_id: d.id, expires_at: d.expiresAt, requires_allow_history_change: history, ...preview, written: false },
  };
}

// ---------------------------------------------------------------------------
// Confirming, discarding, undoing

interface DraftRow {
  id: string;
  principal: string;
  kind: string;
  payload: string;
  preview: string;
  expires_at: string;
  closed_at: string | null;
  outcome: string | null;
}

function loadDraft(db: DB, p: Principal, id: string): DraftRow {
  const row = db.prepare('SELECT * FROM agent_drafts WHERE id = ?').get(id) as DraftRow | undefined;
  // A draft made by another client is reported exactly like one that does not exist.
  if (!row || row.principal !== p.id) throw new DraftError(`no draft ${id} for this client (drafts can only be confirmed by the client that proposed them)`);
  if (row.closed_at) throw new DraftError(`draft ${id} is already ${row.outcome?.startsWith('{') ? 'confirmed' : (row.outcome ?? 'closed')}; propose again if needed`);
  if (row.expires_at < new Date().toISOString()) {
    db.prepare("UPDATE agent_drafts SET closed_at = ?, outcome = 'expired' WHERE id = ?").run(new Date().toISOString(), id);
    throw new DraftError(`draft ${id} expired at ${row.expires_at}; propose it again`);
  }
  return row;
}

/** Accounts whose baselined balance differs, with the balance it differs at. */
function baselineState(db: DB): { status: 'ok' | 'changed' | 'none'; asOf: string | null; diff: Map<string, string> } {
  const b = checkBaseline(db);
  if (!b) return { status: 'none', asOf: null, diff: new Map() };
  const diff = new Map<string, string>(b.mismatched.map((m) => [m.account, amt(m.actual)]));
  for (const m of b.missing) diff.set(m, 'missing');
  return { status: diff.size ? 'changed' : 'ok', asOf: b.info.asOf, diff };
}

export function confirmDraft(db: DB, p: Principal, id: string, opts: { allow_history_change?: boolean } = {}): ToolResult {
  const row = loadDraft(db, p, id);
  const payload = JSON.parse(row.payload) as DraftPayload;
  if (payload.history && !opts.allow_history_change)
    throw new DraftError(
      `draft ${id} is dated on or before the balance baseline and changes history; ask the user, then call confirm_draft again with allow_history_change=true`,
    );
  let ids: number[] = [];
  let batchId = 0;
  let written = '';
  let verify: { status: string; asOf: string | null; changedAccounts: string[]; preexisting: number } = { status: 'none', asOf: null, changedAccounts: [], preexisting: 0 };
  db.transaction(() => {
    const pre = baselineState(db);
    const closed = db
      .prepare("UPDATE agent_drafts SET closed_at = ?, outcome = 'confirming' WHERE id = ? AND closed_at IS NULL")
      .run(new Date().toISOString(), id);
    if (!closed.changes) throw new DraftError(`draft ${id} was confirmed or discarded meanwhile`);
    const first = payload.entries?.[0]?.input.accountId ?? null;
    batchId = Number(
      db
        .prepare(
          `INSERT INTO import_batches (created_at, kind, account_id, file_name, profile, rows, mapping)
           VALUES (?, 'agent', ?, ?, ?, 0, ?)`,
        )
        .run(new Date().toISOString(), first, p.label, p.id, JSON.stringify({ draft: id, kind: row.kind, transport: p.transport }))
        .lastInsertRowid,
    );
    const tag = db.prepare('UPDATE transactions SET import_batch = ? WHERE id = ?');
    if (row.kind === 'entries') {
      for (const e of payload.entries ?? []) {
        const r = addEntry(db, { ...e.input, payeeId: payeeIdFor(db, e.payee) });
        if (!r.ok || !r.id) throw new DraftError(`refused at confirm: ${r.error ?? 'unknown error'}`);
        tag.run(batchId, r.id);
        ids.push(r.id);
      }
    } else if (row.kind === 'bill' && payload.bill) {
      const b = payload.bill;
      const bill = listBills(db).find((x) => x.id === b.billId);
      if (!bill) throw new DraftError('the recurring bill no longer exists');
      // Someone posted (or skipped) this period since the proposal: the preview is stale.
      if (bill.nextDate !== b.nextDate) throw new DraftError(`the bill's next date moved from ${b.nextDate} to ${bill.nextDate} since the proposal; propose again`);
      const r = postBill(db, b.billId, b);
      if (!r.ok || !r.id) throw new DraftError(`refused at confirm: ${r.error ?? 'unknown error'}`);
      // Only the first leg is tagged: deleting it unposts every leg (deleteEntry -> unpostBill).
      tag.run(batchId, r.id);
      ids = (db.prepare('SELECT id FROM transactions WHERE from_bill = ? AND date = ? AND id >= ? ORDER BY id').all(b.billId, b.date, r.id) as Array<{ id: number }>).map((x) => x.id);
    } else if (isChangeKind(row.kind)) {
      // Trades and dividends are new rows (the head is tagged; deleting it removes
      // its pair). Edits and deletes change rows that exist: they are undone from a
      // journal of the rows as they were, kept with the batch.
      const r = applyChange(db, row.kind, payload.change);
      for (const t of r.tag) tag.run(batchId, t);
      ids = r.ids;
      written = r.summary;
      if (r.journal) {
        const m = JSON.parse((db.prepare('SELECT mapping FROM import_batches WHERE id = ?').get(batchId) as { mapping: string }).mapping) as Record<string, unknown>;
        db.prepare('UPDATE import_batches SET mapping = ? WHERE id = ?').run(JSON.stringify({ ...m, journal: r.journal }), batchId);
      }
    } else throw new DraftError(`unknown draft kind ${row.kind}`);
    db.prepare('UPDATE import_batches SET rows = ? WHERE id = ?').run(ids.length, batchId);

    // Verify inside the transaction: a write that moves a frozen balance it was
    // not allowed to move never commits.
    const post = baselineState(db);
    const changed = [...post.diff].filter(([a, v]) => pre.diff.get(a) !== v).map(([a]) => a);
    const allowed = new Set(payload.history ? payload.touches : []);
    const unexpected = changed.filter((a) => !allowed.has(a));
    if (unexpected.length)
      throw new DraftError(`verify failed: the write would change the baselined balance of ${unexpected.join(', ')} (baseline ${post.asOf}); nothing was written`);
    verify = { status: post.status, asOf: post.asOf, changedAccounts: changed, preexisting: pre.diff.size };
    db.prepare('UPDATE agent_drafts SET outcome = ? WHERE id = ?').run(JSON.stringify({ batch: batchId, ids }), id);
  })();
  const preview = JSON.parse(row.preview) as { balances?: Array<{ id: number; name: string; currency: string; as_of: string }> };
  const balances = (preview.balances ?? []).map((a) => ({ ...a, balance: amt(cashBalances(db, a.as_of).get(a.id) ?? D.ZERO) }));
  return {
    summary:
      (written
        ? `${written} Agent batch ${batchId}; undo_batch(${batchId}) reverses it. `
        : `Written: ${ids.length} entr${ids.length === 1 ? 'y' : 'ies'} (#${ids.join(', #')}) as agent batch ${batchId}; undo_batch(${batchId}) removes them. `) +
      `Verify: baseline ${verify.status}${verify.changedAccounts.length ? ` (history changed as approved: ${verify.changedAccounts.join(', ')})` : ''}` +
      `${verify.preexisting && !verify.changedAccounts.length ? ` (${verify.preexisting} difference(s) predate this write)` : ''}.`,
    data: {
      written: true,
      batch_id: batchId,
      transaction_ids: ids,
      verify: { baseline: verify.status, baseline_as_of: verify.asOf, changed_by_this_write: verify.changedAccounts, preexisting_differences: verify.preexisting },
      balances: balances.map((b) => ({ id: b.id, name: b.name, currency: b.currency, balance: b.balance, as_of: b.as_of })),
    },
  };
}

export function discardDraft(db: DB, p: Principal, id: string): ToolResult {
  loadDraft(db, p, id);
  db.prepare("UPDATE agent_drafts SET closed_at = ?, outcome = 'discarded' WHERE id = ? AND closed_at IS NULL").run(new Date().toISOString(), id);
  return { summary: `Draft ${id} discarded; nothing was written.`, data: { draft_id: id, discarded: true } };
}

/** Agent batches; for a principal, only its own (the web page passes none and sees all). */
export function agentBatches(db: DB, p: Principal | null, limit = 20) {
  return listBatches(db, p ? 500 : limit, 'agent')
    .filter((b) => !p || b.profile === p.id)
    .slice(0, limit)
    .map((b) => {
      // An edit or delete leaves nothing tagged with the batch; what undo would
      // put back is its journal.
      const journal = batchJournal(db, b.id);
      return {
        batch_id: b.id,
        created_at: b.createdAt,
        by: b.fileName,
        principal: b.profile,
        kind: journal ? journal.kind : 'add',
        rows: b.rows,
        remaining: journal ? (b.undoneAt ? 0 : journalSize(journal)) : b.remaining,
        undone_at: b.undoneAt,
      };
    });
}

/** The edit/delete journal kept with an agent batch, if it has one. */
function batchJournal(db: DB, batchId: number): Journal | null {
  const r = db.prepare('SELECT mapping FROM import_batches WHERE id = ?').get(batchId) as { mapping: string | null } | undefined;
  if (!r?.mapping) return null;
  try {
    return ((JSON.parse(r.mapping) as { journal?: Journal }).journal ?? null);
  } catch {
    return null;
  }
}

export function listAgentBatches(db: DB, p: Principal, limit = 20): ToolResult {
  const batches = agentBatches(db, p, Math.min(Math.max(1, limit), 100));
  return {
    summary: `${batches.length} batch(es) written by this client, newest first.`,
    data: { batches },
  };
}

/** Undo one agent batch (same semantics as undoing a CSV import), then verify. */
export function undoAgentBatch(db: DB, p: Principal | null, batchId: number): ToolResult {
  const b = db.prepare("SELECT id, profile, undone_at FROM import_batches WHERE id = ? AND kind = 'agent'").get(batchId) as
    | { id: number; profile: string | null; undone_at: string | null }
    | undefined;
  if (!b || (p && b.profile !== p.id)) throw new DraftError(`no agent batch ${batchId} written by this client`);
  if (b.undone_at) throw new DraftError(`batch ${batchId} was already undone at ${b.undone_at}`);
  const journal = batchJournal(db, batchId);
  if (journal) {
    let restored = 0;
    db.transaction(() => {
      restored = restoreJournal(db, journal);
      db.prepare('UPDATE import_batches SET undone_at = ? WHERE id = ?').run(new Date().toISOString(), batchId);
    })();
    const v = baselineState(db);
    return {
      summary: `Batch ${batchId} undone: the ${journal.kind === 'edit' ? 'edited entry is back as it was' : 'deleted entries are back with their ids'} (${restored} row(s) restored). Verify: baseline ${v.status}.`,
      data: { batch_id: batchId, removed: 0, restored, verify: { baseline: v.status, baseline_as_of: v.asOf, differences: [...v.diff.keys()] } },
    };
  }
  const r = undoBatch(db, batchId);
  if (!r.ok) throw new DraftError(r.error ?? 'undo failed');
  const v = baselineState(db);
  return {
    summary: `Batch ${batchId} undone: ${r.removed ?? 0} entr${r.removed === 1 ? 'y' : 'ies'} removed. Verify: baseline ${v.status}.`,
    data: { batch_id: batchId, removed: r.removed ?? 0, verify: { baseline: v.status, baseline_as_of: v.asOf, differences: [...v.diff.keys()] } },
  };
}

/** Open drafts, for the web page. */
export function openDrafts(db: DB): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM agent_drafts WHERE closed_at IS NULL AND expires_at > ?").get(new Date().toISOString()) as { n: number }).n;
}
