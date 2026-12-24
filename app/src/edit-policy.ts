/**
 * Correcting a recorded entry: which fields may change, and the change itself.
 *
 * An edit used to delete the row and insert a new one. The new row had no
 * `pair_id`, no `from_bill`, no tags and no split comments, it started again as
 * uncleared, and every other row of its pair was deleted with the old one: a
 * memo on a coupon took its sweep to the bank away. The agent tools refused
 * those rows and the form did not. Now there is one rule, asked by the form
 * (what to offer), the agent tools (what to propose) and the write itself:
 *
 *   1. **An edit says what changed.** A field left out, or given with the value
 *      it has, changes nothing, and everything not named stays as stored: ids,
 *      links, tags, cleared states, split comments. The rows are updated in
 *      place, never deleted.
 *   2. **What may change follows from the whole group** (entry-group.ts), read
 *      again inside the write transaction. Payee and memo always may. Figures,
 *      dates and accounts only where the other rows can follow, or do not have
 *      to. A locked field given another value is refused, with the reason and
 *      the way to correct it, whoever sends it.
 *   3. **A trade's total is computed when its figures change, and only then.**
 *      Brokers round, so an imported total can be a cent away from quantity ×
 *      price; saving a memo must not move it.
 *   4. **A number means what it was recorded as.** An amount is not carried over
 *      to an account in another currency, a received amount that is not on
 *      record is not taken for the amount sent, and an estimate stays marked as
 *      one until its amount is corrected.
 *
 * Nothing here invents a missing row or guesses that two unlinked rows belong
 * together.
 */
import { createHash } from 'node:crypto';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { entryGroup, isLoanAccount, type EntryGroup, type EntryRow, type SplitRow, type TradeRow } from './entry-group.js';
import {
  TRADE_KINDS,
  amountError,
  dateError,
  fundingError,
  isTradeAccount,
  payeeIdFor,
  resolveCategory,
  tradeAmount,
  tradeError,
  transferError,
  transferReceives,
  typedMinor,
  typedNumber,
  writeError,
  writeFundingLeg,
  type EntryInput,
  type EntryResult,
  type TradeInput,
} from './entry.js';
import { LOCALES, listSep, t, tc, tn, withLocale } from './i18n/index.js';
import { correctedLegMemo, fundPurchase, fundPurchaseMemo, joinLegMemo, splitLegMemo } from './recurring.js';
import { DISTRIBUTION_ROLES, ROLE_BY_KEY, roleCategoryIds, type Role } from './roles.js';

/** The fields of an entry an edit can name, called what the entry form calls them. */
export const EDIT_FIELDS = [
  'type', 'date', 'amount', 'accountId', 'toAccountId', 'transferAmount', 'categoryName', 'payeeId', 'comment',
  'tradeType', 'securityId', 'quantity', 'price', 'commission', 'fundingAccountId',
] as const;
export type EditField = (typeof EDIT_FIELDS)[number];

/** A correction: the entry's id and the fields it gives. One left out keeps what is stored. */
export interface EntryEdit extends Partial<Omit<EntryInput, 'id' | 'trade' | 'state'>> {
  id: number;
  /** By name, instead of `categoryId` / `payeeId`. A new payee is created, a new category is not. */
  categoryName?: string | null;
  payee?: string | null;
  /** null: the entry carries no trade (removes one it has). */
  trade?: Partial<TradeInput> | null;
  /** EditPolicy.rev of the entry as the user saw it; the edit is refused when it has changed since. */
  rev?: string | null;
}

/**
 * What the row is, for the rule and for its explanation. A `funded` trade and a
 * `purchase` have a cash side (`cash-of-trade`, `debit`); `funded-fixed` is a
 * trade whose cash side is in another currency or another amount.
 * `purchase-fixed` is either row of a fund purchase whose debit does not say
 * what arrived, so nothing tells whether another figure is a typo.
 */
export type EditShape =
  | 'template' | 'plain' | 'split' | 'trade' | 'bank-trade'
  | 'funded' | 'funded-fixed' | 'cash-of-trade' | 'posting' | 'linked'
  | 'bill' | 'purchase' | 'debit' | 'purchase-fixed' | 'mortgage' | 'bill-broken';

export interface EditPolicy {
  shape: EditShape;
  row: EntryRow;
  splits: SplitRow[];
  trade: TradeRow | null;
  group: EntryGroup;
  /** The fields an edit may change. */
  allowed: ReadonlySet<EditField>;
  /** What the entry is, why the other fields are locked and how to correct those; '' when nothing is locked. */
  why: string;
  /** The memo a user can change: all of it but `estimate`. */
  memo: string;
  /**
   * On a loan account, the words in the memo that say the amount is this app's
   * estimate (recurring.ts splitLegMemo). They stay until the amount is
   * corrected, whatever is typed as the memo: the next payment's interest is
   * worked out from what is not an estimate.
   */
  estimate: string | null;
  /** Changes when the entry, or the figures of a row it is linked to, change. */
  rev: string;
}

const ALWAYS: EditField[] = ['payeeId', 'comment'];
/** What a trade's amount is worked out from. */
const FIGURES: EditField[] = ['tradeType', 'quantity', 'price', 'commission'];
const TRADE_FIELDS: EditField[] = [...FIGURES, 'securityId', 'fundingAccountId'];

const FIELDS: Record<EditShape, readonly EditField[]> = {
  template: [],
  plain: EDIT_FIELDS,
  split: ['date', ...ALWAYS],
  trade: EDIT_FIELDS,
  // The entry form has no trade panel for a bank account: a payout paid into one keeps the trade that says whose it is.
  'bank-trade': ['date', 'accountId', 'categoryName', ...ALWAYS],
  funded: ['date', 'accountId', 'categoryName', 'securityId', 'quantity', 'price', 'commission', 'fundingAccountId', ...ALWAYS],
  'funded-fixed': ['date', 'categoryName', 'securityId', ...ALWAYS],
  'cash-of-trade': ['date', ...ALWAYS],
  posting: ALWAYS,
  linked: ALWAYS,
  bill: ['date', 'amount', 'accountId', 'toAccountId', 'transferAmount', 'categoryName', ...ALWAYS],
  purchase: ['quantity', 'price', 'commission', ...ALWAYS],
  debit: ALWAYS,
  'purchase-fixed': ALWAYS,
  mortgage: ['amount', 'transferAmount', ...ALWAYS],
  'bill-broken': ALWAYS,
};

const account = (db: DB, id: number | null) =>
  id === null ? undefined : (db.prepare('SELECT id, name, currency, asset_class AS class FROM accounts WHERE id = ?').get(id) as { id: number; name: string; currency: string; class: string } | undefined);

/** The account a funded trade's cash comes from or goes to. */
const cashAccount = (g: EntryGroup): number | null =>
  g.kind !== 'funded' ? null : g.trades.get(g.trade!.id)!.type === 'buy' ? g.cash!.account_id : g.cash!.to_account_id;

/**
 * What a mortgage payment's transfer brought to the loan and its principal and
 * interest do not account for. Correcting one leg leaves the others as they
 * are, so this is where the statement still has to be followed.
 */
export const mortgageGap = (g: EntryGroup): D.Dec =>
  g.kind !== 'mortgage' ? D.ZERO : D.fromMinor((g.cash!.transfer_amount ?? 0) + g.principal!.amount + g.interest!.amount);

function shapeOf(db: DB, g: EntryGroup, row: EntryRow, splits: SplitRow[], trade: TradeRow | null): EditShape {
  // One category for the whole amount is all the form can hold.
  const partial = splits.length > 1 || (splits.length === 1 && splits[0]!.amount !== row.amount);
  switch (g.kind) {
    case 'single':
      return partial ? 'split' : !trade ? 'plain' : isTradeAccount(account(db, row.account_id)?.class) ? 'trade' : 'bank-trade';
    case 'bill':
      return partial ? 'split' : 'bill';
    case 'funded': {
      if (row === g.cash) return 'cash-of-trade';
      const cash = g.cash!;
      return cash.amount === cash.transfer_amount && account(db, cash.account_id)?.currency === account(db, cash.to_account_id)?.currency ? 'funded' : 'funded-fixed';
    }
    case 'bill-fund':
      return g.cash!.transfer_amount === null ? 'purchase-fixed' : row === g.cash ? 'debit' : 'purchase';
    case 'template':
    case 'posting':
    case 'linked':
    case 'mortgage':
    case 'bill-broken':
      return g.kind;
  }
}

function explain(db: DB, shape: EditShape, g: EntryGroup, splits: SplitRow[], trade: TradeRow | null): string {
  const n = g.rows.length;
  switch (shape) {
    case 'plain':
    case 'trade':
      return '';
    case 'template':
      return t('這是週期收支的樣板，請到「週期收支」頁修改');
    case 'split':
      return tn('這筆分在 {n} 個分類。這裡能改日期、收付款人與備註；金額、帳戶、類型與分類不能改，因為表單一次只能填一個分類。要改那些，請刪除這筆，再按分類各記一筆。', splits.length);
    case 'bank-trade':
      return t('這筆記著一筆投資交易（{security}），程式靠它知道錢是哪個標的的，在這裡修改會保留它。標的、交易類型、股數與單價不能在這裡改，請刪除這筆，再重新入帳。', {
        security: (db.prepare('SELECT name FROM securities WHERE id = ?').get(trade!.security_id) as { name: string } | undefined)?.name ?? `#${trade!.security_id}`,
      });
    case 'funded':
      return t('這筆買賣和資金轉帳 #{id} 是一起的：股數、單價、手續費或帳戶改了，轉帳會一起改；轉帳在另一天（例如交割日）時，日期保留。金額由股數、單價與手續費算出。買進和賣出不能互換，請刪除整組再重新記錄。', { id: g.cash!.id });
    case 'funded-fixed':
      return t('這筆買賣的資金轉帳 #{id} 兩邊金額不同（跨幣別，或途中扣了費用），程式算不出另一邊的新金額。這裡能改日期、標的、分類、收付款人與備註。股數、單價、手續費或帳戶要改，請刪除整組再重新記錄。', { id: g.cash!.id });
    case 'cash-of-trade':
      return t('這是買賣 #{id} 的資金轉帳。這裡能改日期（例如改成交割日）、收付款人與備註。金額與帳戶跟著那筆買賣：請改 #{id}，這裡會一起更新。', { id: g.trade!.id });
    case 'posting':
      return tn('這是一次配息或票息的入帳（共 {n} 列，一起記、一起刪）。這裡只能改收付款人與備註。金額、日期或帳戶要改，請刪除這次入帳（刪任何一列都會整組刪除），再重新入帳。', n);
    case 'linked':
      return n === 1
        ? t('這筆原本連著另一筆（例如買賣的資金轉帳），現在那個連結不在了，程式不會猜是哪一筆。這裡只能改收付款人與備註。其他要改，請刪除這筆和原本連著的那筆，再重新記錄。')
        : tn('這筆和其他列是一起記的（共 {n} 列，例如再投入的配息，或帶手續費的買賣）。這裡只能改收付款人與備註。其他要改，請刪除整組（刪任何一列都會整組刪除），再重新記錄。', n);
    case 'bill':
      return t('這筆是週期收支過帳的。金額、日期、帳戶與分類可以更正，它仍然是這一期的過帳；類型不能改。');
    case 'purchase':
      return t('這是定期定額的買進，扣款是 #{id}。這裡能改股數、單價、手續費、收付款人與備註，扣款不會跟著動。日期、帳戶或標的要改，請復原這次過帳，再重新過帳。', { id: g.cash!.id });
    case 'debit':
      return t('這是定期定額的扣款，買進是 #{id}。這裡只能改收付款人與備註；股數、單價與手續費請改 #{id}。扣款金額、日期或帳戶要改，請復原這次過帳，再重新過帳。', { id: g.trade!.id });
    case 'purchase-fixed':
      return t('這是定期定額過帳的兩列之一：扣款 #{cash}、買進 #{trade}。扣款沒有記下「轉入金額」，不知道投資帳戶實際收到多少，就檢查不了買進金額有沒有打錯，所以這裡只能改收付款人與備註。其他要改，請復原這次過帳，再重新過帳，或分成轉帳和買進兩筆重記，這樣就會有轉入金額。', { cash: g.cash!.id, trade: g.trade!.id });
    case 'mortgage':
      return t('這是房貸過帳的三列之一：轉帳 #{cash}、本金 #{principal}、利息 #{interest}。每一列的金額都可以照銀行帳單更正，另外兩列不會跟著改。日期、帳戶或分類要改，請復原這次過帳，再重新過帳。', { cash: g.cash!.id, principal: g.principal!.id, interest: g.interest!.id });
    case 'bill-broken':
      return tn('這次過帳的列對不起來（找到 {n} 列）：房貸要有轉帳、本金、利息三列，定期定額要有扣款、買進兩列。程式不會猜缺了或多了哪一筆，所以這裡只能改收付款人與備註。金額要更正，請另外記一筆差額。', n);
  }
}

/** What may be changed on this entry, or null when there is none with this id. */
export function editPolicy(db: DB, id: number): EditPolicy | null {
  const group = entryGroup(db, id);
  if (!group) return null;
  const row = group.rows.find((r) => r.id === id)!;
  const splits = group.splits.get(id)!;
  const trade = group.trades.get(id) ?? null;
  const shape = shapeOf(db, group, row, splits, trade);
  const allowed = new Set(FIELDS[shape]);
  // A payout's amount is typed; that of a buy or sell is its figures'.
  if (shape === 'bank-trade' && trade!.type === 'dividend') allowed.add('amount');
  if (shape === 'mortgage' && row !== group.cash) allowed.delete('transferAmount');
  const others = group.rows.filter((r) => r !== row).map((r) => [r.id, r.date, r.type, r.amount, r.transfer_amount, r.account_id, r.to_account_id]);
  // A leg of a mortgage payment stays one when its account was made another kind of account.
  const leg = (group.kind === 'mortgage' && row !== group.cash) || isLoanAccount(db, row.account_id);
  const memo = leg ? splitLegMemo(row.comment) : { estimate: null, text: row.comment ?? '' };
  return {
    shape,
    row,
    splits,
    trade,
    group,
    allowed,
    why: explain(db, shape, group, splits, trade),
    memo: memo.text,
    estimate: memo.estimate,
    rev: createHash('sha256').update(JSON.stringify([row, splits, trade, others])).digest('hex').slice(0, 16),
  };
}

/** What the form calls the field. */
export function fieldLabel(f: EditField): string {
  switch (f) {
    case 'type': return t('類型');
    case 'date': return t('日期');
    case 'amount': return t('金額');
    case 'accountId': return tc('field', '帳戶');
    case 'toAccountId': return t('轉入帳戶');
    case 'transferAmount': return t('轉入金額');
    case 'categoryName': return t('分類');
    case 'payeeId': return t('收付款人');
    case 'comment': return t('備註');
    case 'tradeType': return t('交易類型');
    case 'securityId': return t('標的');
    case 'quantity': return t('股數');
    case 'price': return t('單價');
    case 'commission': return t('手續費');
    case 'fundingAccountId': return t('資金來源／入帳帳戶');
  }
}

/** The edit cannot be made as asked. Nothing was written, and the message says why. */
class Refusal extends Error {
  constructor(message: string, readonly stale = false) {
    super(message);
  }
}
function refuse(message: string): never {
  throw new Refusal(message);
}
const check = (error: string | null): void => {
  if (error) refuse(error);
};

/** Apply an edit, or refuse it and leave every row as it was. Never creates an entry. */
export function editEntry(db: DB, e: EntryEdit): EntryResult {
  try {
    // Immediate: the rows the rule is judged on are the rows it writes, also with another writer about.
    return { ok: true, id: db.transaction(() => apply(db, e)).immediate() };
  } catch (err) {
    if (!(err instanceof Refusal)) return { ok: false, error: writeError(err) };
    return { ok: false, error: err.message, ...(err.stale ? { stale: true } : {}) };
  }
}

/** A one-line text field drops line breaks, so they are no difference between what was shown and what came back. */
const oneLine = (v: string | null | undefined): string => (v ?? '').replace(/[\r\n]+/g, '').trim();

const NUMBER = /^\d+(\.\d+)?$/;

/** The same number, however it is written: 1000, 1,000.00 and (for nothing) blank or 0. */
function sameNumber(typed: string | null | undefined, stored: string | null): boolean {
  const s = typedNumber(typed) || '0';
  return NUMBER.test(s) && D.parse(s) === D.parse(stored);
}
const sameAmount = (typed: string, minor: number | null): boolean => minor !== null && NUMBER.test(typed) && typedMinor(typed) === BigInt(minor);

/** An edit read against the entry as it is: the value of every field afterwards, and which of them are new. */
interface Asked {
  want: Set<EditField>;
  type: EntryRow['type'];
  date: string;
  accountId: number;
  toAccountId: number | null;
  payee: string | null;
  memo: string;
  /** The amounts as typed, without separators: '' is blank, undefined not given. */
  amount: string | undefined;
  arrived: string | undefined;
  trade: TradeInput | null;
  /** The amount follows from the trade's figures (or is none). */
  worked: boolean;
}

/**
 * A field the form hides for the type chosen (the category of a transfer, the
 * destination of an expense, the figures of an entry that is no trade) says
 * nothing. On an entry where that field is locked it was not the form that sent
 * it, and it is refused like any other.
 */
function ask(db: DB, p: EditPolicy, e: EntryEdit): Asked {
  const { row, group, trade } = p;
  const may = (f: EditField) => p.allowed.has(f);
  const want = new Set<EditField>();
  const mark = (f: EditField, changed: boolean) => {
    if (changed) want.add(f);
  };

  const type = e.type ?? row.type;
  const date = e.date === undefined ? row.date : e.date.trim();
  const accountId = e.accountId ?? row.account_id;
  const toTransfer = type === 'transfer';
  const toAccountId = e.toAccountId === undefined ? row.to_account_id : e.toAccountId || null;
  mark('type', type !== row.type);
  mark('date', date !== row.date);
  mark('accountId', accountId !== row.account_id);
  if (toTransfer || !may('toAccountId')) mark('toAccountId', toAccountId !== row.to_account_id);

  const memo = e.comment === undefined ? p.memo : p.estimate === null ? (e.comment ?? '') : splitLegMemo(e.comment).text;
  mark('comment', oneLine(memo) !== oneLine(p.memo));

  const payee = e.payee?.trim() || null;
  if (e.payee !== undefined) {
    const now = db.prepare('SELECT name FROM payees WHERE id = ?').get(row.payee_id) as { name: string } | undefined;
    mark('payeeId', payee !== (now?.name ?? null));
  } else if (e.payeeId !== undefined) mark('payeeId', (e.payeeId || null) !== row.payee_id);

  const received = row.transfer_amount === null ? null : Math.abs(row.transfer_amount);
  const arrived = e.transferAmount === undefined ? undefined : typedNumber(e.transferAmount);
  // Blank means "the same amount", which is a change only where the two sides differ. Where no
  // received amount is on record the page says so, and blank leaves it at that.
  if (arrived !== undefined && (toTransfer || !may('transferAmount')))
    mark('transferAmount', arrived === '' ? received !== null && received !== Math.abs(row.amount) : !sameAmount(arrived, received));

  if (!toTransfer || !may('categoryName')) {
    const split = p.splits.length === 1 ? p.splits[0]! : null;
    const named = split?.category_id ? (db.prepare('SELECT full_name AS n FROM categories WHERE id = ?').get(split.category_id) as { n: string } | undefined)?.n : undefined;
    // Several categories: one name is never "what it has", whichever of them it is.
    if (e.categoryName !== undefined) mark('categoryName', p.splits.length > 1 || (e.categoryName?.trim() ?? '') !== (named ?? ''));
    else if (e.categoryId !== undefined) mark('categoryName', p.splits.length > 1 || (e.categoryId || null) !== (split?.category_id ?? null));
  }

  const given = e.trade ?? {};
  const none = e.trade === null || given.tradeType === '';
  const tradeType = none ? '' : (given.tradeType ?? trade?.type ?? '');
  mark('tradeType', tradeType !== (trade?.type ?? ''));
  const says = (f: EditField) => !none || !may(f);
  const figure = (f: 'quantity' | 'price' | 'commission') => {
    const same = given[f] === undefined || sameNumber(given[f], trade?.[f] ?? null);
    if (says(f)) mark(f, !same);
    return same ? (trade?.[f] ?? null) : given[f]!;
  };
  const cash = cashAccount(group);
  const securityId = given.securityId === undefined ? (trade?.security_id ?? 0) : given.securityId || 0;
  // Shares that move without cash have no cash side, and the form hides the choice.
  const fundingAccountId = TRADE_KINDS[tradeType]?.sign === 0 && may('fundingAccountId') ? null : given.fundingAccountId === undefined ? cash : given.fundingAccountId || null;
  let after: TradeInput | null = { tradeType, securityId, quantity: figure('quantity'), price: figure('price'), commission: figure('commission'), fundingAccountId };
  if (says('securityId')) mark('securityId', securityId !== (trade?.security_id ?? 0));
  if (says('fundingAccountId')) mark('fundingAccountId', fundingAccountId !== cash);
  if (none || (!trade && !TRADE_FIELDS.some((f) => want.has(f)))) after = null;

  // The amount of a buy or a sell is worked out, and the form shows it. Beside new
  // figures it is read back below, as a check; it is not something the user asked to change.
  const kind = after ? TRADE_KINDS[after.tradeType] : undefined;
  const worked = !!kind && (kind.amountFromQty || kind.sign === 0) && may('quantity');
  const amount = e.amount === undefined ? undefined : typedNumber(e.amount);
  if (amount !== undefined && !(worked && (amount === '' || FIGURES.some((f) => want.has(f))))) mark('amount', !sameAmount(amount, Math.abs(row.amount)));
  return { want, type, date, accountId, toAccountId, payee, memo, amount, arrived, trade: after, worked };
}

/** The fields of the entry that the edit would give another value, before anything is said about whether it may. */
export const editChanges = (db: DB, p: EditPolicy, e: EntryEdit): ReadonlySet<EditField> => ask(db, p, e).want;

function apply(db: DB, e: EntryEdit): number {
  const p = editPolicy(db, e.id) ?? refuse(t('找不到這筆交易'));
  if (p.shape === 'template') refuse(p.why);
  const { row, group, trade } = p;
  const { want, type, date, accountId, toAccountId, trade: after, worked, ...typed } = ask(db, p, e);
  const may = (f: EditField) => p.allowed.has(f);
  const wants = (...f: EditField[]) => f.some((x) => want.has(x));
  const kind = after ? TRADE_KINDS[after.tradeType] : undefined;
  const toTransfer = type === 'transfer';
  const split = p.splits.length === 1 ? p.splits[0]! : null;
  const sent = Math.abs(row.amount);
  /** What the destination was credited; null when that is not on record, and then every balance counts nothing. */
  const arrived = row.type !== 'transfer' || row.transfer_amount === null ? null : Math.abs(row.transfer_amount);

  // ---------------------------------------------------------------- may it?
  const figures = wants(...FIGURES);
  if (want.size && e.rev && e.rev !== p.rev) throw new Refusal(t('這筆在你打開之後被改過了。請對照帳本現在的內容，確認要改成你填的再存一次。'), true);
  const locked = EDIT_FIELDS.filter((f) => want.has(f) && !may(f));
  if (locked.length) refuse(t('這裡不能改{fields}。', { fields: locked.map(fieldLabel).join(listSep()) }) + p.why);

  if (want.has('type') && !['income', 'expense', 'transfer'].includes(type)) refuse(t('類型不正確'));
  if (want.has('date')) check(dateError(date));
  const exists = (id: number | null | undefined) => account(db, id ?? null) ?? refuse(t('找不到這個帳戶'));
  if (want.has('accountId')) {
    if (!accountId) refuse(t('請選擇帳戶'));
    exists(accountId);
  }
  if (group.kind === 'bill') {
    if (want.has('date')) {
      const other = db.prepare('SELECT id FROM transactions WHERE from_bill = ? AND date = ? AND id != ? AND bill_id IS NULL').get(row.from_bill, date, row.id) as { id: number } | undefined;
      if (other) refuse(t('同一個週期收支在 {date} 已經有另一次過帳（#{id}），兩次不能記在同一天。', { date, id: other.id }));
    }
    // A transfer into a loan has a principal and an interest, one into a fund can have a buy:
    // another account must not make the row a part of something that is not there.
    const sort = (id: number | null) => (isLoanAccount(db, id) ? 'loan' : isTradeAccount(account(db, id)?.class));
    if (sort(accountId) !== sort(row.account_id) || (toTransfer && sort(toAccountId) !== sort(row.to_account_id)))
      refuse(t('改成這個帳戶，這次過帳就會變成另一種交易（例如繳房貸或買基金）。請復原這次過帳，改好週期收支再過帳。'));
  }
  if (after && (!kind || figures || wants('securityId', 'type'))) {
    check(tradeError(after, type));
    if (want.has('securityId') && !db.prepare('SELECT 1 FROM securities WHERE id = ?').get(after.securityId)) refuse(t('找不到這個標的'));
  }
  // Moving a buy to a bank account would take the holding away from the account that has it.
  if (after && wants('accountId', 'tradeType') && after.tradeType !== 'dividend' && !isTradeAccount(account(db, accountId)?.class))
    refuse(t('買賣要記在投資帳戶，「{name}」不是。', { name: account(db, accountId)?.name ?? '' }));

  // ---------------------------------------------------------------- the amounts
  //
  // An amount is in the currency of its account. Carried over to an account in
  // another one, it would be an exchange rate of 1 that nobody gave.
  const exchanged = (field: 'amount' | 'transferAmount', given: string | undefined, was: number | null, now: number | null): boolean => {
    const [a, b] = [account(db, was), account(db, now)];
    if (!a || !b || a.currency === b.currency) return false;
    if (given === undefined)
      refuse(t('「{name}」是 {b} 帳戶，帳上的金額是 {a}，不能照用。請一起填 {b} 的「{field}」。', { name: b.name, a: a.currency, b: b.currency, field: fieldLabel(field) }));
    return true;
  };
  // (The two sides of a funded trade are looked at together, below.)
  const newRate = group.kind !== 'funded' && exchanged('amount', typed.amount, row.account_id, accountId);
  if (toTransfer && arrived !== null) exchanged('transferAmount', typed.arrived, row.to_account_id, toAccountId);
  let total = BigInt(sent);
  if (want.has('amount') && !worked) {
    // The bank can charge no interest for a month; no other row is worth recording at zero.
    const zeroLeg = group.kind === 'mortgage' && row !== group.cash && sameAmount(typed.amount!, 0);
    if (!zeroLeg) check(amountError(e.amount));
    total = typedMinor(e.amount);
  }
  if (worked) {
    if (group.kind === 'bill-fund' && figures) {
      const buy = fundPurchase(after!, D.fromMinor(Math.abs(group.cash!.transfer_amount!))) ?? refuse(t('股數必須是數字'));
      if ('error' in buy) refuse(buy.error);
      total = D.toMinor(buy.cost);
    } else if (kind!.amountFromQty && figures) total = D.toMinor(tradeAmount(after!)!);
    else if (kind!.sign === 0 && want.has('tradeType')) total = 0n;
    if (group.kind === 'funded' && total <= 0n) refuse(t('金額必須大於 0'));
    // The amount shown is the stored one until the figures change, then the new
    // one, within a cent: the page works in floating point. Another amount
    // contradicts the figures, and which of them is right is not ours to say.
    if (typed.amount) {
      const near = NUMBER.test(typed.amount) && [-1n, 0n, 1n].includes(typedMinor(typed.amount) - total);
      if (!sameAmount(typed.amount, sent) && !(figures && near))
        refuse(
          kind!.sign === 0
            ? t('只有股數變動的交易沒有金額。')
            : t('這筆的金額由股數、單價與手續費算出，是 {total}，和填的 {amount} 不同。請改股數、單價或手續費。', { total: D.format(D.fromMinor(total), 2), amount: typed.amount }),
        );
    }
  }
  if (!want.size) return row.id;

  // Expense negative, income and transfer positive; a row stored the other way round keeps its sign.
  const sign = type === row.type && row.amount !== 0 ? Math.sign(row.amount) : type === 'expense' ? -1 : 1;
  const amount = type === row.type && total === BigInt(sent) ? row.amount : sign * Number(total) || 0;

  const set: Partial<EntryRow> = { date, type, amount, account_id: accountId };
  if (toTransfer) {
    if (wants('type', 'accountId', 'toAccountId')) {
      check(transferError(accountId, toAccountId));
      exists(toAccountId);
      set.to_account_id = toAccountId;
    }
    if (wants('type', 'amount', 'accountId', 'toAccountId', 'transferAmount')) {
      let given = typed.arrived;
      if (given === undefined && arrived !== null) {
        const other = want.has('amount') || newRate;
        if (other && arrived !== sent) refuse(t('這筆轉帳兩邊的金額不同，改了「金額」就要一起填「轉入金額」。'));
        given = other ? '' : D.toString(D.fromMinor(arrived), 2);
      }
      // Nothing on record and nothing given: it stays that way, whatever else is corrected.
      const none = row.type === 'transfer' && arrived === null && !given;
      if (!none || wants('accountId', 'toAccountId')) {
        const got = transferReceives(db, accountId, toAccountId!, total, given);
        if ('error' in got) refuse(got.error);
        if (!none && got.minor !== (arrived === null ? null : BigInt(arrived))) set.transfer_amount = (row.transfer_amount ?? 0) < 0 ? -Number(got.minor) : Number(got.minor);
      }
    }
    if (want.has('type')) set.to_state = 'uncleared';
  } else if (want.has('type')) Object.assign(set, { to_account_id: null, transfer_amount: null, to_state: null });

  // ---------------------------------------------------------------- its trade, and the cash that goes with it
  const fund = after?.fundingAccountId ?? null;
  if (after && wants('fundingAccountId', 'accountId') && (fund !== null || group.kind === 'funded')) {
    if (fund === null) refuse(t('這筆買賣連著一筆資金轉帳，資金帳戶不能留空。要拿掉轉帳，請刪除整組再重新記錄。'));
    const apart = t('請刪除整組，把買賣和轉帳分開記。');
    check(group.kind === 'funded' ? fundingError(db, accountId, fund, apart) : fundingError(db, accountId, fund));
    // Both sides moved to another currency: the figures are still those of the old one.
    const [now, was] = [account(db, accountId)!, account(db, row.account_id)!];
    if (group.kind === 'funded' && now.currency !== was.currency)
      refuse(t('「{holding}」和「{bank}」幣別不同（{a}、{b}），程式不知道換匯後的金額。', { holding: now.name, bank: was.name, a: now.currency, b: was.currency }) + apart);
  }
  if (group.kind === 'funded' && row === group.trade) {
    const cash = group.cash!;
    const buy = trade!.type === 'buy';
    const leg: Partial<EntryRow> = figures ? { amount: Number(total), transfer_amount: Number(total) } : {};
    if (cash.date === row.date) leg.date = date;
    leg[buy ? 'to_account_id' : 'account_id'] = accountId;
    leg[buy ? 'account_id' : 'to_account_id'] = fund!;
    write(db, cash, leg);
  }
  if (trade && !after) db.prepare('DELETE FROM trades WHERE transaction_id = ?').run(row.id);
  else if (after) {
    const text = (v: string | null | undefined, f: EditField, stored: string | null | undefined) => (trade && !want.has(f) ? (stored ?? null) : typedNumber(v) || '0');
    let dividend = want.has('tradeType') ? null : (trade?.dividend ?? null);
    // What the trade says was paid, where it says the whole amount (book files can hold a rate instead).
    if (dividend !== null && amount !== row.amount && D.parse(dividend) === D.fromMinor(sent)) dividend = D.toString(D.fromMinor(total), 4);
    db.prepare(
      `INSERT INTO trades (transaction_id, security_id, type, quantity, price, commission, dividend) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(transaction_id) DO UPDATE SET security_id = excluded.security_id, type = excluded.type, quantity = excluded.quantity,
         price = excluded.price, commission = excluded.commission, dividend = excluded.dividend`,
    ).run(
      row.id, after.securityId, after.tradeType,
      text(after.quantity, 'quantity', trade?.quantity), text(after.price, 'price', trade?.price), text(after.commission, 'commission', trade?.commission),
      dividend,
    );
  }

  // ---------------------------------------------------------------- category, payee, memo
  let categoryId = split?.category_id ?? null;
  if (want.has('categoryName')) {
    if (e.categoryName !== undefined) {
      const c = resolveCategory(db, e.categoryName);
      if (c.error) refuse(c.error);
      categoryId = c.id;
    } else categoryId = e.categoryId || null;
    if (row.from_bill !== null || trade?.type === 'dividend' || isLoanAccount(db, row.account_id)) keepRole(db, split?.category_id ?? null, categoryId);
  }
  if (toTransfer && want.has('type')) db.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(row.id);
  else if (split && categoryId === null && want.has('categoryName') && !split.comment) db.prepare('DELETE FROM transaction_splits WHERE id = ?').run(split.id);
  // A category that covers only a part of the amount keeps that part (such an entry's amount is locked).
  else if (split) db.prepare('UPDATE transaction_splits SET category_id = ?, amount = ? WHERE id = ?').run(categoryId, split.amount === row.amount ? amount : split.amount, split.id);
  else if (!p.splits.length && categoryId !== null)
    db.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)').run(row.id, categoryId, amount);

  if (want.has('payeeId')) set.payee_id = e.payee !== undefined ? payeeIdFor(db, typed.payee) : e.payeeId || null;
  if (p.estimate !== null && want.has('amount')) set.comment = correctedLegMemo(typed.memo);
  else if (want.has('comment')) set.comment = joinLegMemo(typed.memo, p.estimate);
  else if (group.kind === 'bill-fund' && figures) set.comment = purchaseMemo(row.comment, trade!, after!);

  write(db, row, set, true);
  // Asked for in this edit, on a trade that had no cash leg: the same one a new entry gets.
  if (group.kind === 'single' && after && fund !== null)
    writeFundingLeg(db, { tradeId: row.id, tradeType: after.tradeType, date, holding: accountId, funding: fund, magnitude: total });
  return row.id;
}

/**
 * Update a row in place, only what differs. An imported row that is edited is
 * adopted: its origin becomes 'app', so the next import leaves it alone, and it
 * keeps the uid by which the import knows to skip it; `adopted` keeps it in
 * `verify`'s reconciliation. `also` when the edit changed the row's split or trade.
 */
function write(db: DB, row: EntryRow, set: Partial<EntryRow>, also = false): void {
  const cols = (Object.keys(set) as Array<keyof EntryRow>).filter((c) => set[c] !== row[c]);
  if (!cols.length && !also) return;
  db.prepare(
    `UPDATE transactions SET ${[...cols.map((c) => `${c} = ?`), "adopted = CASE WHEN origin = 'app' THEN adopted ELSE 1 END", "origin = 'app'"].join(', ')} WHERE id = ?`,
  ).run(...cols.map((c) => set[c]!), row.id);
}

/** Roles by which a recurring payout, a dividend and a mortgage leg are told from other money. */
const KNOWN_BY: Role[] = [...DISTRIBUTION_ROLES, 'mortgage_principal', 'mortgage_interest'];

/**
 * Such a row can move to another category with the same role, which is a
 * correction. Without the role the pages that count this money would lose it,
 * and with another one of these it would be counted as something else.
 */
function keepRole(db: DB, was: number | null, now: number | null): void {
  for (const r of was === null ? [] : KNOWN_BY) {
    const ids = roleCategoryIds(db, r);
    if (ids.has(was!) && (now === null || !ids.has(now)))
      refuse(t('原本的分類是「{role}」，程式靠它認得這筆錢。換上的分類也要有這個角色，可以在「分類設定」指定。', { role: ROLE_BY_KEY.get(r)!.label }));
  }
}

/** The memo a fund purchase was posted with states its figures: it follows them while it is still that memo. */
function purchaseMemo(memo: string | null, was: TradeRow, now: TradeInput): string | null {
  for (const l of LOCALES) {
    const words = (x: { quantity?: string | null; price?: string | null; commission?: string | null }) =>
      withLocale(l, () => fundPurchaseMemo(typedNumber(x.quantity), typedNumber(x.price), typedNumber(x.commission) || '0'));
    if (memo === words(was)) return words(now);
  }
  return memo;
}
