/**
 * A card statement's amount due, carried into the card's autopay schedule.
 *
 * An autopay is a 週期收支 transfer from a bank account into the card account.
 * Its template amount is what the shortfall warnings and the 過帳 form use, and
 * every month it is a different number: left alone it keeps last month's, and
 * the warnings name a debit the statement no longer asks for. So reading a
 * statement sets the autopay due for it to what is owed, and an autopay with
 * nothing owed skips that occurrence (left at the old amount, a card with no
 * new charges would be paid a second time when posted).
 *
 * The occurrence is the one whose next_date falls after the closing date and
 * no later than a week past the due date. With autopays into one card only, it
 * takes 本期應繳. Several cards on one statement are often booked as one
 * transfer per card while the bank debits one total: each card's share is then
 * its own lines on the statement (charges, this period's instalments and fees,
 * less refunds), which add up to 本期應繳 exactly when the previous statement
 * was paid in full and every row was read. A card printed with no lines owes
 * nothing that period, and its occurrence is skipped. Nothing is changed, and
 * the page says why, when the shares cannot be trusted, when a card that owes
 * something has no occurrence in the period, when an earlier occurrence is
 * still unposted, or when a schedule comes round twice in the period (which of
 * a weekly schedule's occurrences a statement pays cannot be told, and a skip
 * would leave the next one for the next read to skip again).
 *
 * The page records what it wrote, with the card mapping it used: a later
 * choice of other accounts puts those writes back (when nothing has touched
 * the schedule since) before writing again. Undoing a statement batch does not
 * put old amounts back: the batch is the entries it added, and what is owed is
 * still what the statement says.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import type { StatementPlan } from './statement-import.js';
import { addDays } from './statements/text.js';
import { nextOccurrence, returnPeriod, saveBill, scheduleDay, skipBill, takeOver } from './recurring.js';
import { listSep, t } from './i18n/index.js';

export interface AutopayBill {
  billId: number;
  templateId: number;
  accountId: number;
  date: string;
  /** scheduleDay() */
  day: number;
  from: string;
  to: string;
  amount: D.Dec;
  frequency: string;
  payments: number | null;
  origin: string;
}

export interface AutopayChange {
  bill: AutopayBill;
  /** What is owed: the new template amount, or 0 or less for a skipped occurrence. */
  amount: D.Dec;
  /** held: a schedule changed elsewhere after an earlier write for this statement, not overwritten. */
  action: 'update' | 'same' | 'skip' | 'held';
  /** The template amount before (set once written). */
  previous?: D.Dec;
}

export type AutopayPlan =
  /** Totals did not check out: the amount due may be misread. */
  | { kind: 'unverified' }
  /** A card on the statement has no account. */
  | { kind: 'unmapped' }
  | { kind: 'none' }
  | { kind: 'change'; changes: AutopayChange[] }
  /**
   * One autopay per card, and the cards' own lines cannot be trusted to split
   * 本期應繳: they do not add up to it (lines), or some rows were not read (warnings).
   */
  | { kind: 'unsplit'; bills: AutopayBill[]; owed: D.Dec; reason: 'lines' | 'warnings' }
  /** Cards that owe something with no autopay in the period, and less than that posted to them in it. */
  | { kind: 'uncovered'; cards: Array<{ account: string; owed: D.Dec; paid: D.Dec }> }
  /** Cards credited more than their share in the period: where the excess belongs is unknown. */
  | { kind: 'overpaid'; cards: Array<{ account: string; owed: D.Dec; paid: D.Dec }> }
  /** A schedule that comes round more than once in the period. */
  | { kind: 'repeats'; bill: AutopayBill }
  /** Two occurrences for one card in the window: which is this period is unclear. */
  | { kind: 'several'; bills: AutopayBill[] }
  /** The next occurrence is a later period: this one was already posted. */
  | { kind: 'posted'; bill: AutopayBill }
  /** An occurrence before this statement is still unposted. */
  | { kind: 'overdue'; bill: AutopayBill };

/** A schedule's state, before and after a write: enough to put it back. */
export interface BillState {
  amount: number;
  transferAmount: number | null;
  nextDate: string;
  payments: number | null;
  /** The bill's and the template's origin: an imported schedule becomes the app's when written. */
  origin: string;
  templateOrigin: string;
  /**
   * Everything else that makes the schedule what it is -- funding account,
   * destination, frequency, memo, payee, ... -- so an edit that kept the amount
   * still reads as an edit, and is not put back.
   */
  identity: string;
}

export interface AutopayWrite {
  billId: number;
  templateId: number;
  date: string;
  from: string;
  to: string;
  before: BillState;
  after: BillState;
  /** The record of the skipped occurrence, when that is what was written (bill_postings). */
  skip?: number;
}

export type AutopayResult = AutopayPlan & {
  applied?: boolean;
  writes?: AutopayWrite[];
  /** The card -> account mapping the plan used (mappingKey). */
  mapping?: string;
  /** Earlier writes for another mapping: put back, or left because the schedule changed since. */
  reverted?: AutopayWrite[];
  kept?: AutopayWrite[];
};

/**
 * The card accounts the statement prints. Not the issuer's other saved cards:
 * one on a statement of its own has no lines here, and would read as owing
 * nothing -- skipping an autopay that is due.
 */
function cardAccountIds(plan: StatementPlan): number[] {
  return [...new Set(plan.cards.map((c) => c.accountId).filter((x): x is number => x !== null))];
}

const change = (bill: AutopayBill, amount: D.Dec, protect: ReadonlySet<number>): AutopayChange => {
  const action = amount <= 0n ? 'skip' : amount === bill.amount ? 'same' : 'update';
  return { bill, amount, action: action !== 'same' && protect.has(bill.billId) ? 'held' : action };
};

/**
 * What was transferred into each of `accounts` from a non-card account after
 * `closing` and up to `last`: scheduled postings and payments entered by hand
 * alike, so an autopay never asks again for what was already paid (and one
 * created for the rest keeps the rest when the statement is read again).
 * Read from the posted rows themselves, not from the schedules as they are
 * now: a schedule edited since to pay another card must not make what it
 * already paid disappear. `reached`: the cards a scheduled posting (from_bill)
 * went to, which shapes the one-card-or-per-card arrangement; a payment by
 * hand says nothing about how the autopays are arranged.
 */
function paidInPeriod(db: DB, closing: string, last: string, accounts: number[]): { credited: Map<number, D.Dec>; reached: Set<number> } {
  const credited = new Map(accounts.map((id) => [id, D.ZERO]));
  const reached = new Set<number>();
  if (!accounts.length) return { credited, reached };
  for (const r of db
    .prepare(
      `SELECT t.to_account_id AS id, COALESCE(SUM(t.transfer_amount), 0) AS n, MAX(t.from_bill IS NOT NULL) AS scheduled
         FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE t.type = 'transfer' AND t.bill_id IS NULL
          AND t.date > ? AND t.date <= ? AND a.asset_class <> 'credit'
          AND t.to_account_id IN (${accounts.map(() => '?').join(',')})
        GROUP BY t.to_account_id`,
    )
    .all(closing, last, ...accounts) as Array<{ id: number; n: number; scheduled: number }>)
  {
    credited.set(r.id, D.fromMinor(r.n));
    if (r.scheduled) reached.add(r.id);
  }
  return { credited, reached };
}

/**
 * The autopay change this statement calls for (reads only). protect: schedules
 * not to overwrite (changed elsewhere after an earlier write for this statement).
 */
export function planAutopay(db: DB, plan: StatementPlan, protect: ReadonlySet<number> = new Set()): AutopayPlan {
  const s = plan.statement;
  if (!plan.totalsOk) return { kind: 'unverified' };
  if (plan.cards.some((c) => c.accountId === null)) return { kind: 'unmapped' };
  const accounts = cardAccountIds(plan);
  if (!accounts.length) return { kind: 'unmapped' };
  const all = (
    db
      .prepare(
        `SELECT b.id AS billId, t.id AS templateId, t.to_account_id AS accountId, b.next_date AS date, t.date AS typed,
                a.name AS "from", ta.name AS "to", t.transfer_amount AS amount, b.frequency,
                b.number_of_payments AS payments, b.origin
           FROM bills b
           JOIN transactions t ON t.bill_id = b.id
           JOIN accounts a ON a.id = t.account_id
           JOIN accounts ta ON ta.id = t.to_account_id
          WHERE t.type = 'transfer' AND t.to_account_id IN (${accounts.map(() => '?').join(',')})
            AND a.asset_class <> 'credit' AND a.currency = ? AND ta.currency = ?
            AND (b.currency IS NULL OR b.currency = ?)
          ORDER BY b.next_date, b.id`,
      )
      .all(...accounts, s.currency, s.currency, s.currency) as Array<Omit<AutopayBill, 'amount' | 'day'> & { amount: number | null; typed: string }>
  ).map(({ typed, ...r }) => ({ ...r, amount: D.fromMinor(r.amount ?? 0), day: scheduleDay(r.date, typed) }));
  const last = addDays(s.dueDate ?? addDays(s.closingDate, 30), 7);
  // A finished schedule (no payments left) still shapes the arrangement when it
  // posted in this period, wherever that posting went: a card paid off by it
  // this month is one of the per-card transfers, not a sign the others pay the
  // whole statement. How much reached the card is a separate question (credited, below).
  const postedHere = db.prepare('SELECT 1 FROM transactions WHERE from_bill = ? AND date > ? AND date <= ? LIMIT 1');
  const bills = all.filter((b) => b.payments === null || b.payments > 0);
  const finished = all.filter((b) => !bills.includes(b) && postedHere.get(b.billId, s.closingDate, last) !== undefined);
  if (!bills.length && !finished.length) return { kind: 'none' };
  const posted: AutopayPlan = { kind: 'posted', bill: bills[0] ?? finished[0]! };
  // Any card's earlier occurrence still unposted: writing now would change what that one posts.
  const early = bills.find((b) => b.date <= s.closingDate);
  if (early) return { kind: 'overdue', bill: early };
  const due = bills.filter((b) => b.date <= last);
  const twice = due.find((b) => b.payments !== 1 && nextOccurrence(b.date, b.frequency, b.day) <= last);
  if (twice) return { kind: 'repeats', bill: twice };
  if (new Set(due.map((b) => b.accountId)).size < due.length) return { kind: 'several', bills: due };
  // What payments already put on the statement's cards in the period, by where
  // each one actually went: a final instalment, a replaced schedule's last
  // payment, one posted to the other printed card, a payment entered by hand.
  // A payment that went to an account the statement does not print settles
  // nothing here. `reached`: cards a scheduled payment reached (below).
  const { credited, reached } = paidInPeriod(db, s.closingDate, last, accounts);
  const paidTotal = [...credited.values()].reduce((a, v) => a + v, D.ZERO);
  // Autopays into one card only: that one pays the whole statement, whatever the
  // rows say -- less what was already paid in the period. A card a scheduled
  // payment reached this period counts as paid separately even when its
  // schedule has since been edited to pay elsewhere: next month's destination
  // must not turn this month's per-card payments into one for the lot. (A
  // consolidated schedule's posting that went to another printed card is then
  // read per card too, and refused there unless the shares bear it out.)
  if (new Set([...bills.map((b) => b.accountId), ...finished.map((b) => b.accountId), ...reached]).size === 1) {
    const left = s.closingBalance - paidTotal;
    if (due.length) return { kind: 'change', changes: [change(due[0]!, left, protect)] };
    return left > 0n ? { kind: 'uncovered', cards: [{ account: (bills[0] ?? finished[0]!).to, owed: s.closingBalance, paid: paidTotal }] } : posted;
  }
  // One per card: each card's own lines. A row the parser could not read may
  // belong to any card, a line printed without a card cannot be placed, and a
  // card whose lines net to a credit is not a transfer. With nothing due and
  // shares that cannot be trusted, only the total can say the period was paid.
  const share = new Map(accounts.map((id) => [id, D.ZERO]));
  let placed = true;
  for (const pl of plan.lines) {
    if (pl.line.kind === 'payment' || pl.line.amount === 0n) continue;
    if (pl.accountId === null || !share.has(pl.accountId)) placed = false;
    else share.set(pl.accountId, share.get(pl.accountId)! + pl.line.amount);
  }
  const owed = [...share.values()].reduce((a, v) => a + v, D.ZERO);
  const untrusted: 'warnings' | 'lines' | null = s.warnings.length
    ? 'warnings'
    : !placed || owed !== s.closingBalance || [...share.values()].some((v) => v < 0n)
      ? 'lines'
      : null;
  if (untrusted) return !due.length && paidTotal >= s.closingBalance ? posted : { kind: 'unsplit', bills: due.length ? due : bills, owed, reason: untrusted };
  // Each card's share less what was already credited to it: a due occurrence takes only that remainder, so what was paid and what is
  // scheduled never add up to more than the share. A card still owing with no
  // occurrence due holds back every card.
  // A card already credited more than its share: the excess belongs to some
  // other card, or to nothing, and which cannot be told -- skipping this card
  // and scheduling the others in full would pay the statement more than once.
  const cardName = (id: number) => plan.cards.find((c) => c.accountId === id)?.account ?? String(id);
  const excess = accounts.filter((id) => credited.get(id)! > share.get(id)!).map((id) => ({ account: cardName(id), owed: share.get(id)!, paid: credited.get(id)! }));
  if (excess.length) return { kind: 'overpaid', cards: excess };
  const changes: AutopayChange[] = [];
  const uncovered: Array<{ account: string; owed: D.Dec; paid: D.Dec }> = [];
  for (const id of accounts) {
    const paid = credited.get(id)!;
    const left = share.get(id)! - paid;
    const mine = due.find((b) => b.accountId === id);
    if (mine) changes.push(change(mine, left, protect));
    else if (left > 0n) uncovered.push({ account: cardName(id), owed: share.get(id)!, paid });
  }
  if (uncovered.length) return { kind: 'uncovered', cards: uncovered };
  return changes.length ? { kind: 'change', changes } : posted;
}

/** The cards and accounts a plan used, to tell a later choice of other accounts. */
export function mappingKey(plan: StatementPlan): string {
  return JSON.stringify(plan.cards.map((c) => [c.last4, c.accountId]).sort());
}

function stateOf(db: DB, billId: number): BillState | null {
  return (
    (db
      .prepare(
        `SELECT t.amount, t.transfer_amount AS transferAmount, b.next_date AS nextDate, b.number_of_payments AS payments,
                b.origin, t.origin AS templateOrigin,
                json_array(t.id, t.type, t.account_id, t.to_account_id, t.comment, t.payee_id, t.state, t.to_state,
                           b.frequency, b.automatic, b.currency, b.security_id,
                           (SELECT json_group_array(json_array(category_id, amount)) FROM transaction_splits WHERE transaction_id = t.id)) AS identity
           FROM bills b JOIN transactions t ON t.bill_id = b.id WHERE b.id = ?`,
      )
      .get(billId) as BillState | undefined) ?? null
  );
}

const sameState = (a: BillState | null, b: BillState) =>
  !!a &&
  a.amount === b.amount &&
  a.transferAmount === b.transferAmount &&
  a.nextDate === b.nextDate &&
  a.payments === b.payments &&
  a.origin === b.origin &&
  a.templateOrigin === b.templateOrigin &&
  a.identity === b.identity;

/** Carry out planAutopay's changes: set each template amount, or skip the occurrence. */
export function applyAutopay(db: DB, plan: StatementPlan, protect: ReadonlySet<number> = new Set()): AutopayResult {
  const p = planAutopay(db, plan, protect);
  if (p.kind !== 'change' || p.changes.every((c) => c.action === 'same' || c.action === 'held')) return p;
  const setAmount = db.prepare('UPDATE transactions SET amount = ?, transfer_amount = ? WHERE id = ? AND bill_id = ?');
  const writes: AutopayWrite[] = [];
  for (const c of p.changes) {
    c.previous = c.bill.amount;
    if (c.action === 'same' || c.action === 'held') continue;
    const before = stateOf(db, c.bill.billId)!;
    let skip: number | undefined;
    takeOver(db, c.bill.billId);
    if (c.action === 'update') {
      const minor = Number(D.toMinor(c.amount));
      setAmount.run(minor, minor, c.bill.templateId, c.bill.billId);
    } else {
      const r = skipBill(db, c.bill.billId, { period: c.bill.date });
      if (!r.ok) throw new Error(r.error);
      skip = r.record;
    }
    const { billId, templateId, date, from, to } = c.bill;
    writes.push({ billId, templateId, date, from, to, before, after: stateOf(db, billId)!, ...(skip === undefined ? {} : { skip }) });
  }
  return { ...p, applied: true, writes };
}

/** An earlier write as stored with the staged statement. */
export interface StoredAutopay {
  mapping?: string;
  writes?: AutopayWrite[];
  reverted?: AutopayWrite[];
  kept?: AutopayWrite[];
}

/**
 * Bring the autopay in line with this plan, given what earlier reads of the
 * same staged statement did (prior). Writes already made for the same mapping
 * stand (null: nothing to do) -- reading again must not skip a second
 * occurrence -- but a refusal that wrote nothing is planned again, since what
 * held it back (an unposted occurrence, say) may be dealt with now. Other
 * accounts chosen since: each earlier write is put back, origin included,
 * when its schedule is exactly as that write left it; one changed since is
 * kept, listed, and not overwritten by this or any later plan for the
 * statement. Call inside a transaction.
 */
export function syncAutopay(db: DB, plan: StatementPlan, prior: StoredAutopay | null): AutopayResult | null {
  const mapping = mappingKey(plan);
  const same = prior?.mapping === mapping;
  if (same && prior?.writes?.length) return null;
  const reverted: AutopayWrite[] = same ? [...(prior?.reverted ?? [])] : [];
  const kept: AutopayWrite[] = [...(prior?.kept ?? [])];
  if (!same)
    for (const w of prior?.writes ?? []) {
      if (!sameState(stateOf(db, w.billId), w.after)) {
        kept.push(w);
        continue;
      }
      db.prepare('UPDATE transactions SET amount = ?, transfer_amount = ?, origin = ? WHERE id = ? AND bill_id = ?').run(
        w.before.amount,
        w.before.transferAmount,
        w.before.templateOrigin,
        w.templateId,
        w.billId,
      );
      db.prepare('UPDATE bills SET next_date = ?, number_of_payments = ?, origin = ? WHERE id = ?').run(w.before.nextDate, w.before.payments, w.before.origin, w.billId);
      if (w.skip !== undefined) returnPeriod(db, w.skip);
      reverted.push(w);
    }
  const r = applyAutopay(db, plan, protectedBills(kept));
  if (!r.applied && !prior) return null;
  return { ...r, mapping, ...(reverted.length ? { reverted } : {}), ...(kept.length ? { kept } : {}) };
}

/** Schedules not to overwrite for this statement: kept earlier writes. */
export function protectedBills(kept: Array<{ billId: number }> | undefined): Set<number> {
  return new Set((kept ?? []).map((w) => w.billId));
}

/** For the staged metadata (JSON): amounts as strings. */
export function autopayToJson(r: AutopayResult): unknown {
  return JSON.parse(JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? D.toString(v, 2) : v)));
}

/**
 * A new autopay for a statement whose cards have none: one monthly transfer
 * from a bank account into one card account, first due on the statement's
 * due date, for what is still owed. One schedule pays the whole statement
 * (planAutopay's one-card rule then carries 本期應繳 into it every month).
 *
 * Offered only when planAutopay finds no schedule into any printed card, the
 * totals check out, every card's account is confirmed (`confirmed`: named on
 * the page or remembered by a confirmed import -- never a guess or the upload
 * link, which could be the wrong card), the statement prints a due date, and
 * something is still owed after what was already transferred into those
 * cards in the period (a payment made by hand would otherwise be paid twice).
 */
export interface AutopayOffer {
  cards: Array<{ last4: string; accountId: number; account: string }>;
  /** Bank accounts in the statement's currency that may pay. */
  payers: Array<{ id: number; name: string }>;
  /** The account that last paid one of these cards (or another card of the issuer), if any. */
  from: number | null;
  date: string;
  /** 本期應繳 less what was already transferred into the cards in the period. */
  amount: D.Dec;
  paid: D.Dec;
}

export type AutopayOfferResult =
  | { kind: 'offer'; offer: AutopayOffer }
  | { kind: 'unconfirmed' }
  | { kind: 'nodue' }
  | { kind: 'paid'; paid: D.Dec }
  /** A schedule the updater cannot use (funded in another currency) already pays a card. */
  | { kind: 'exists'; bills: Array<{ date: string; from: string; to: string }> };

/** The new-autopay offer for this statement, or null when it already has a schedule (or cannot be read). */
export function autopayOffer(db: DB, plan: StatementPlan, confirmed: ReadonlySet<string>): AutopayOfferResult | null {
  if (planAutopay(db, plan).kind !== 'none') return null;
  const s = plan.statement;
  if (s.closingBalance <= 0n) return null;
  // Confirmed, and still an open card account in the statement's currency: a remembered
  // mapping may point at an account reclassified or closed since.
  const isCard = db.prepare(`SELECT 1 FROM accounts WHERE id = ? AND asset_class = 'credit' AND currency = ? AND is_closed = 0`);
  if (plan.cards.some((c) => c.accountId === null || !confirmed.has(c.last4) || isCard.get(c.accountId, s.currency) === undefined)) return { kind: 'unconfirmed' };
  const cards: AutopayOffer['cards'] = [];
  for (const c of plan.cards)
    if (!cards.some((x) => x.accountId === c.accountId)) cards.push({ last4: c.last4, accountId: c.accountId!, account: c.account ?? String(c.accountId) });
  const ids = cards.map((c) => c.accountId);
  const marks = ids.map(() => '?').join(',');
  // planAutopay only sees schedules it could update (funded in the statement's currency):
  // one funded in another currency still pays the card, and a second would pay it twice.
  const other = db
    .prepare(
      `SELECT b.next_date AS date, a.name AS "from", ta.name AS "to"
         FROM bills b JOIN transactions t ON t.bill_id = b.id
         JOIN accounts a ON a.id = t.account_id JOIN accounts ta ON ta.id = t.to_account_id
        WHERE t.type = 'transfer' AND t.to_account_id IN (${marks})
          AND (b.number_of_payments IS NULL OR b.number_of_payments > 0)
        ORDER BY b.next_date, b.id`,
    )
    .all(...ids) as Array<{ date: string; from: string; to: string }>;
  if (other.length) return { kind: 'exists', bills: other };
  if (!s.dueDate) return { kind: 'nodue' };
  const last = addDays(s.dueDate, 7);
  const paid = [...paidInPeriod(db, s.closingDate, last, ids).credited.values()].reduce((a, v) => a + v, D.ZERO);
  const amount = s.closingBalance - paid;
  if (amount <= 0n) return { kind: 'paid', paid };
  const payers = db
    .prepare(`SELECT id, name FROM accounts WHERE asset_class = 'cash' AND currency = ? AND is_closed = 0 ORDER BY name`)
    .all(s.currency) as Array<{ id: number; name: string }>;
  const lastPayer = (where: string, ...args: unknown[]) =>
    (
      db
        .prepare(
          `SELECT t.account_id AS id FROM transactions t JOIN accounts a ON a.id = t.account_id
            WHERE t.type = 'transfer' AND t.bill_id IS NULL AND a.asset_class = 'cash' AND a.currency = ? AND a.is_closed = 0
              AND ${where}
            ORDER BY t.date DESC, t.id DESC LIMIT 1`,
        )
        .get(s.currency, ...args) as { id: number } | undefined
    )?.id ?? null;
  const from =
    lastPayer(`t.to_account_id IN (${marks})`, ...ids) ??
    lastPayer('t.to_account_id IN (SELECT account_id FROM card_statement_accounts WHERE issuer = ?)', s.issuer);
  return { kind: 'offer', offer: { cards, payers, from, date: s.dueDate, amount, paid } };
}

/**
 * Create the offered autopay: `card` and `from` must be among the offer's
 * cards and payers, checked again here against the ledger as it is now.
 */
export function createAutopay(
  db: DB,
  plan: StatementPlan,
  confirmed: ReadonlySet<string>,
  input: { card: number; from: number },
): { ok: true; id: number; date: string; amount: D.Dec } | { ok: false; error: string } {
  let out: { ok: true; id: number; date: string; amount: D.Dec } | { ok: false; error: string } = { ok: false, error: '' };
  db.transaction(() => {
    const r = autopayOffer(db, plan, confirmed);
    if (!r) return void (out = { ok: false, error: t('這份帳單的卡已經有自扣（或帳單合計對不上），沒有新建') });
    if (r.kind === 'unconfirmed') return void (out = { ok: false, error: t('卡片的帳戶還沒確認：先在「卡片對應的帳戶」選好並按「套用對應」') });
    if (r.kind === 'exists') return void (out = { ok: false, error: t('這張卡已經有轉入它的週期收支，沒有新建') });
    if (r.kind === 'nodue') return void (out = { ok: false, error: t('帳單上沒有繳款截止日，請到週期收支手動新增') });
    if (r.kind === 'paid') return void (out = { ok: false, error: t('這期已經轉入 {paid}，沒有要扣的', { paid: D.toString(r.paid, 0) }) });
    const o = r.offer;
    const card = o.cards.find((c) => c.accountId === input.card);
    if (!card) return void (out = { ok: false, error: t('要繳的卡不在這份帳單上') });
    if (!o.payers.some((p) => p.id === input.from)) return void (out = { ok: false, error: t('請選擇扣款的銀行帳戶') });
    const saved = saveBill(db, {
      type: 'transfer',
      accountId: input.from,
      toAccountId: card.accountId,
      amount: D.toString(o.amount, 2),
      nextDate: o.date,
      frequency: 'monthly',
      // The bank debits it by itself: an autopay, not a payment to make by hand.
      automatic: true,
      comment: t('{issuer}信用卡自扣（從帳單建立）', { issuer: t(plan.statement.issuerName) }),
    });
    if (!saved.ok || !saved.id) throw new Error(saved.error ?? 'saveBill');
    out = { ok: true, id: saved.id, date: o.date, amount: o.amount };
  })();
  return out;
}

/**
 * planAutopay's or applyAutopay's result as plain text, for the CLI: what was
 * changed (`applied`), or what a run without --dry-run would change. Anything
 * the planner holds back is named with its reason; the decision itself is
 * planAutopay's alone.
 */
export function formatAutopay(r: AutopayResult, due: D.Dec, dryRun: boolean): string {
  const m = (d: D.Dec) => D.format(d, 0);
  const name = (b: AutopayBill) => ({ date: b.date, from: b.from, to: b.to });
  const cards = (cs: Array<{ account: string; owed: D.Dec; paid: D.Dec }>) =>
    cs.map((c) => (c.paid > 0n ? t('{account} 欠 {owed}（這期已轉入 {paid}）', { account: c.account, owed: m(c.owed), paid: m(c.paid) }) : `${c.account} ${m(c.owed)}`)).join(listSep());
  const held = (why: string) => t('自扣沒有自動改：{why}。請到週期收支照帳單改。', { why });
  switch (r.kind) {
    case 'change':
      return r.changes
        .map((c) => {
          const v = { ...name(c.bill), previous: m(c.bill.amount), amount: m(c.amount) };
          if (c.action === 'same') return t('{date} 的自扣（{from} → {to}）已經是 {amount}，不用改。', v);
          if (c.action === 'held') return held(t('{date} 的自扣（{from} → {to}）在別處改過', v));
          if (c.action === 'skip')
            return dryRun || !r.applied
              ? t('{to} 這期欠 {amount}，不會扣款：不加 --dry-run 時會跳過 {date} 那期自扣（{from} → {to}）。', v)
              : t('{to} 這期欠 {amount}，不會扣款：已跳過 {date} 那期自扣（{from} → {to}）。', v);
          return dryRun || !r.applied
            ? t('不加 --dry-run 時，會把 {date} 的自扣（{from} → {to}）從 {previous} 改成 {amount}。', v)
            : t('已把 {date} 的自扣（{from} → {to}）從 {previous} 改成 {amount}。', v);
        })
        .join('\n');
    case 'unverified':
      return held(t('帳單合計對不上'));
    case 'unmapped':
      return t('卡片還沒對應到帳戶，自扣沒有更新：用 --account 指定。');
    case 'none':
      return t('沒有轉入這張卡的週期收支（自扣），沒有要更新的。');
    case 'posted':
      return t('{to} 的自扣下一期是 {date}，這期應該已經過帳，沒有改。', name(r.bill));
    case 'overdue':
      return held(t('{to} 的自扣 {date} 那期還沒過帳（比這份帳單早）', name(r.bill)));
    case 'repeats':
      return held(t('{to} 的自扣在這期會扣兩次以上', name(r.bill)));
    case 'several':
      return held(t('同一張卡有兩筆以上的自扣落在這期'));
    case 'unsplit':
      return held(
        r.reason === 'warnings'
          ? t('帳單有讀不進來的明細列，各卡的金額分不準')
          : t('各卡明細合計 {owed}，跟本期應繳 {due} 不一樣', { owed: m(r.owed), due: m(due) }),
      );
    case 'uncovered':
      return held(t('{cards} 這期有欠款，卻沒有落在這期的自扣', { cards: cards(r.cards) }));
    case 'overpaid':
      return held(t('{cards} 這期已轉入的比帳單上這張卡的金額多', { cards: cards(r.cards) }));
  }
}
