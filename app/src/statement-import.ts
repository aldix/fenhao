/**
 * Credit-card statement import that reconciles.
 *
 * Most card spending is already in the ledger, typed by hand the day it
 * happened, so importing a statement line by line would count it twice. This
 * reads a parsed statement (statements/), matches every line against the card
 * account's entries, and proposes only what is missing:
 *
 *   matched            on the statement and in the ledger (one to one)
 *   statement only     proposed new entries, with a category from history
 *   ledger only        in the statement period but not on it: a duplicate,
 *                      the wrong card, or not yet posted
 *
 * What the user ticks is written through addEntry as one undoable import
 * batch. Then the statement's closing balance is compared with the ledger
 * balance at the closing date, which can be recorded as a balance assertion.
 *
 * Rules that shaped it:
 *
 *   - **Payments are never written.** A payment line matches a transfer into
 *     the card from a bank. Recording one here would mean writing to the bank
 *     account, and when a card does not reconcile the bank is right: only the
 *     card side changes. A missing payment is reported, not proposed.
 *   - **Instalments are recorded whole.** The ledger books an instalment
 *     purchase once, for its full amount, on the purchase day; the statement
 *     bills one period at a time. A period line matches that purchase (by the
 *     original amount when the statement prints it, by the card's instalment
 *     plans, or by an amount that splits into this period's), and a missing
 *     plan is proposed at its original amount, never at the period's.
 *   - **Bookkeeping pairs net to zero.** 「消費轉分期」 cancels the purchase it
 *     converts; an annual fee and its waiver, or a ±1 adjustment, offset each
 *     other. They are shown, not proposed by default.
 *   - Zero-amount lines (rewards paid into a bank account) are information.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { exportDir } from './paths.js';
import { readPdfWithPasswords } from './pdf.js';
import { balanceOn } from './assertions.js';
import { cardInstalments } from './cards.js';
import { undoBatch } from './csv-import.js';
import { addEntry, payeeIdFor } from './entry.js';
import { ledgerRows, matchLines, similarity, textKey, type LedgerRow, type MatchInput } from './reconcile.js';
import { checkTotals, parseStatementText, PARSERS, unverifiedNote, type ParsedStatement, type StatementLine, type TotalsCheck } from './statements/index.js';
import { addDays, dayGap } from './statements/text.js';
import { listSep, t, tn, N_ } from './i18n/index.js';

export type LineStatus =
  /** Paired with ledger row(s). */
  | 'matched'
  /** Paired with a ledger row whose amount differs: never accepted, shown. */
  | 'mismatch'
  /** An instalment period whose whole purchase is in the ledger. */
  | 'instalment'
  /** A purchase and the 「消費轉分期」 credit that converts it: net zero. */
  | 'converted'
  /** A charge and a credit of the same amount on the same card, both missing: net zero. */
  | 'offset'
  /** Zero amount: a reward paid elsewhere. */
  | 'info'
  /** Not in the ledger: proposed. */
  | 'missing'
  /** A payment with no transfer into the card: reported, never written. */
  | 'payment-missing'
  /** An instalment period with no purchase found and no original amount to propose. */
  | 'instalment-unknown'
  /** The line's card is not mapped to a ledger account. */
  | 'unmapped';

const STATUS_LABELS: Record<LineStatus, string> = {
  'matched': N_('對上'),
  'mismatch': N_('金額不符'),
  'instalment': N_('分期（整筆已記）'),
  'converted': N_('轉分期抵銷'),
  'offset': N_('互相抵銷'),
  'info': N_('資訊'),
  'missing': N_('帳本沒有'),
  'payment-missing': N_('繳款未記'),
  'instalment-unknown': N_('分期找不到原始消費'),
  'unmapped': N_('未對應帳戶'),
};
export function statementStatus(status: LineStatus): string { return t(STATUS_LABELS[status]); }

export interface Proposal {
  type: 'expense' | 'income';
  date: string;
  /** Magnitude, positive. */
  amount: D.Dec;
  categoryId: number | null;
  category: string | null;
  /** Why this category was suggested. */
  categoryWhy: string | null;
  payee: string | null;
  memo: string | null;
  /** Ticked by default. */
  ticked: boolean;
}

export interface PlanLine {
  line: StatementLine;
  accountId: number | null;
  status: LineStatus;
  /** Ledger rows this line is explained by. */
  rows: number[];
  dayGap: number | null;
  /** mismatch: statement − ledger. */
  delta: D.Dec | null;
  how: 'exact' | 'group' | 'split' | null;
  note: string | null;
  proposal: Proposal | null;
}

export interface CardMapping {
  /** Card number's last four digits as printed, or '*' when the statement prints none. */
  last4: string;
  label: string | null;
  accountId: number | null;
  account: string | null;
  source: 'chosen' | 'saved' | 'guessed' | 'none';
  /** guessed: how many of the card's lines matched that account. */
  guess: { hits: number; of: number } | null;
}

export interface ExtraRow extends LedgerRow {
  account: string;
  /**
   * payment: a transfer into the card the statement does not show;
   * recent: dated in the last two weeks of the period -- usually posted after
   * the closing date and on the next statement; old: older than that -- a
   * duplicate, the wrong card or the wrong date.
   */
  hint: 'payment' | 'recent' | 'old';
}

export interface BalanceCheck {
  accountIds: number[];
  date: string;
  /** 本期應繳 as printed (owed positive). */
  statement: D.Dec;
  instalmentOutstanding: D.Dec | null;
  /** What the ledger should hold at the closing date, in its own sign (owed negative). */
  expected: D.Dec;
  actual: D.Dec;
  /** actual − expected. */
  difference: D.Dec;
  /** The ledger balance after the ticked proposals dated on or before the closing date. */
  afterTicked: D.Dec;
  /** The ledger-only rows' total (statement sign): explained differences, not errors. */
  extraTotal: D.Dec;
  /** The statement lines without a ledger counterpart, in statement sign (a missing plan at its original amount). */
  missingTotal: D.Dec;
  /** Matched but different amounts: statement − ledger. */
  mismatchTotal: D.Dec;
  /**
   * What none of the lists explains: difference − missing + ledger-only −
   * mismatches. Zero means the gap is exactly the lines shown; anything else
   * is older than this statement (an earlier period that did not reconcile)
   * or an instalment whose original amount is unknown.
   */
  residual: D.Dec;
  /** One ledger account: the figure can be recorded as a balance assertion. */
  assertable: boolean;
}

export interface StatementPlan {
  statement: ParsedStatement;
  checks: TotalsCheck[];
  totalsOk: boolean;
  cards: CardMapping[];
  lines: PlanLine[];
  extra: ExtraRow[];
  window: { from: string; to: string };
  balance: BalanceCheck | null;
  slack: number;
}

export interface PlanOptions {
  /** last4 (or '*') -> account id; '*' applies to every card without its own entry. */
  accounts?: Record<string, number>;
  /** Used for a one-card statement that has no saved mapping. */
  prefer?: number | null;
  /** Days between a statement date and a ledger date that still match (default 5). */
  slack?: number;
}

const cardKey = (l: { cardLast4: string | null }) => l.cardLast4 ?? '*';
const abs = (d: D.Dec) => (d < 0n ? -d : d);
const WHOLE = D.parse('1');

/** Statement lines in the matcher's shape. */
const asInput = (pl: PlanLine): MatchInput => ({
  key: pl.line.index,
  date: pl.line.date,
  postDate: pl.line.postDate,
  amount: pl.line.amount,
  description: pl.line.description,
});

/**
 * The payee to record for a line: the description without the location suffix
 * some issuers append (「 / TW Taipei」). Fees and adjustments get none -- the
 * description goes in the memo.
 */
export function payeeName(l: StatementLine): string | null {
  if (l.kind === 'fx-fee' || l.kind === 'fee' || l.kind === 'adjustment' || l.kind === 'cashback') return null;
  const name = l.description.split(' / ')[0]!.trim();
  return name ? name.slice(0, 120) : null;
}

function memoFor(l: StatementLine, s: ParsedStatement): string {
  const parts: string[] = [];
  if (!payeeName(l) && l.description) parts.push(l.description);
  if (l.foreign) parts.push(`${l.foreign.currency} ${l.foreign.amount}`);
  if (l.instalment) {
    const p = l.instalment.period && l.instalment.of ? t('第 {period}/{of} 期', { period: l.instalment.period, of: l.instalment.of }) : t('分期');
    parts.push(t('{period}，帳單本期 {amount}', { period: p, amount: D.format(l.amount, 0) }));
  }
  parts.push(t('{issuer} {date} 帳單', { issuer: t(s.issuerName), date: s.closingDate }));
  return parts.join(t('；'));
}

/** Card accounts the statement can map to: open credit accounts in its currency. */
export function cardAccounts(db: DB, currency: string): Array<{ id: number; name: string }> {
  return db
    .prepare(
      `SELECT id, name FROM accounts WHERE asset_class = 'credit' AND currency = ? ORDER BY is_closed, name`,
    )
    .all(currency) as Array<{ id: number; name: string }>;
}

export function savedMapping(db: DB, issuer: string, last4: string): number | null {
  const r = db
    .prepare(
      `SELECT m.account_id FROM card_statement_accounts m JOIN accounts a ON a.id = m.account_id
        WHERE m.issuer = ? AND m.card_last4 = ?`,
    )
    .get(issuer, last4) as { account_id: number } | undefined;
  return r?.account_id ?? null;
}

/** The issuer's parser asks for card accounts to be confirmed before anything is written (`autopayOnConfirm`). */
export function confirmOnly(plan: StatementPlan): boolean {
  return PARSERS.find((p) => p.id === plan.statement.issuer)?.autopayOnConfirm === true;
}

/** Whether an account can take a card's lines: a card account in the statement's currency. */
function validCardAccount(db: DB, id: number | null, currency: string): boolean {
  if (id === null) return false;
  return db.prepare(`SELECT 1 FROM accounts WHERE id = ? AND asset_class = 'credit' AND currency = ?`).get(id, currency) !== undefined;
}

/**
 * The cards whose account the caller names itself (`accounts`, last4 or '*' ->
 * account id: the web form's `acct_` fields, the CLI's --account) and the plan
 * uses, when that is a card account in the statement's currency. Not the
 * account an upload link brought, not a guess, not an empty 「未對應」.
 */
export function namedCards(db: DB, plan: StatementPlan, accounts: Record<string, number>): Set<string> {
  const out = new Set<string>();
  for (const c of plan.cards) {
    const v = accounts[c.last4] ?? accounts['*'];
    if (v !== undefined && c.accountId === v && validCardAccount(db, v, plan.statement.currency)) out.add(c.last4);
  }
  return out;
}

/**
 * The cards whose account is confirmed: named by the caller (`named`), or a
 * mapping a confirmed import remembered that still points at a card account
 * in the statement's currency. For an issuer that does not ask, every card.
 */
export function confirmedCards(db: DB, plan: StatementPlan, named: ReadonlySet<string>): Set<string> {
  if (!confirmOnly(plan)) return new Set(plan.cards.map((c) => c.last4));
  return new Set(
    plan.cards
      .filter((c) => named.has(c.last4) || (c.source === 'saved' && validCardAccount(db, c.accountId, plan.statement.currency)))
      .map((c) => c.last4),
  );
}

/**
 * The cards that need an account: those with a line to book (not a payment,
 * not zero). On a one-card statement every such line is that card's.
 */
function cardsNeedingAccount(cards: CardMapping[], lines: Array<{ line: StatementLine }>): CardMapping[] {
  const booked = lines.filter((p) => p.line.kind !== 'payment' && p.line.amount !== 0n);
  return cards.filter((c) => booked.some((p) => cards.length === 1 || cardKey(p.line) === c.last4));
}

/**
 * For an issuer that asks for confirmation, the cards of the whole statement
 * that need an account and whose account is not confirmed: an automatic
 * import (the CLI) adds nothing while any is left.
 */
export function unconfirmedCards(db: DB, plan: StatementPlan, named: ReadonlySet<string>): string[] {
  if (!confirmOnly(plan)) return [];
  const ok = confirmedCards(db, plan, named);
  return cardsNeedingAccount(plan.cards, plan.lines).filter((c) => !ok.has(c.last4)).map((c) => c.last4);
}

/**
 * For an issuer that asks for confirmation, why the chosen lines cannot be
 * added yet (a card whose account is not confirmed), or null.
 */
export function unconfirmedCommit(db: DB, plan: StatementPlan, take: number[], named: ReadonlySet<string>): string | null {
  if (!confirmOnly(plan)) return null;
  const ok = confirmedCards(db, plan, named);
  const cards = new Set(plan.lines.filter((p) => take.includes(p.line.index)).map((p) => cardKey(p.line)));
  const missing = plan.cards.filter((c) => (cards.has(c.last4) || (plan.cards.length === 1 && cards.has('*'))) && !ok.has(c.last4)).map((c) => c.last4);
  return missing.length ? t('末四碼 {cards} 的帳戶還沒確認：先在「卡片 → 帳戶」選好帳戶並按「套用對應」，再新增明細。', { cards: missing.join(listSep()) }) : null;
}

/** Whether `total` could be an instalment plan one of whose periods is `period` (whole units, remainder first). */
function splitsInto(total: D.Dec, period: D.Dec): boolean {
  if (period <= 0n || total <= period) return false;
  for (let n = 2n; n <= 36n; n++) {
    const per = (total / n / WHOLE) * WHOLE;
    if (per === period || total - per * (n - 1n) === period) return true;
  }
  return false;
}

/**
 * Which account each card on the statement goes to: the caller's choice, then
 * the saved mapping, then a guess -- the open card account whose entries match
 * the most of that card's lines (at least a third of them, and strictly more
 * than any other account).
 */
function mapCards(db: DB, s: ParsedStatement, opts: PlanOptions, slack: number): CardMapping[] {
  const keys = s.cards.length ? s.cards.map((c) => c.last4) : ['*'];
  // A line with no card on a one-card statement belongs to that card.
  const lineKeys = new Set(s.lines.filter((l) => l.kind !== 'payment').map(cardKey));
  for (const k of lineKeys) if (!keys.includes(k) && !(k === '*' && keys.length === 1)) keys.push(k);
  const candidates = cardAccounts(db, s.currency);
  const name = (id: number | null) => (id === null ? null : candidates.find((c) => c.id === id)?.name ?? (db.prepare('SELECT name FROM accounts WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? null);

  let rowsByAccount: Map<number, LedgerRow[]> | null = null;
  const guess = (key: string): { id: number; hits: number; of: number } | null => {
    const lines = s.lines.filter((l) => l.kind !== 'payment' && l.amount !== 0n && (cardKey(l) === key || (keys.length === 1 && l.cardLast4 === null)));
    if (!lines.length || !candidates.length) return null;
    if (!rowsByAccount) {
      const from = addDays(lines.reduce((m, l) => (l.date < m ? l.date : m), s.periodStart), -slack - 1);
      rowsByAccount = new Map();
      for (const r of ledgerRows(db, candidates.map((c) => c.id), addDays(from, -400), addDays(s.closingDate, slack))) {
        if (r.kind !== 'entry') continue;
        rowsByAccount.set(r.accountId, [...(rowsByAccount.get(r.accountId) ?? []), r]);
      }
    }
    const score = (rows: LedgerRow[]) =>
      lines.filter((l) => {
        const want = l.kind === 'instalment' ? l.instalment?.original ?? null : l.amount;
        return rows.some(
          (r) =>
            dayGap(r.date, l.date) <= slack &&
            (want !== null ? r.amount === want : l.kind === 'instalment' ? splitsInto(r.amount, l.amount) : false),
        );
      }).length;
    const ranked = candidates
      .map((c) => ({ id: c.id, hits: score(rowsByAccount!.get(c.id) ?? []) }))
      .sort((a, b) => b.hits - a.hits);
    const [best, second] = ranked;
    if (!best || best.hits === 0 || best.hits * 3 < lines.length || (second && second.hits === best.hits)) return null;
    return { id: best.id, hits: best.hits, of: lines.length };
  };

  return keys.map((last4) => {
    const label = s.cards.find((c) => c.last4 === last4)?.label ?? null;
    const chosen = opts.accounts?.[last4] ?? opts.accounts?.['*'];
    if (chosen) return { last4, label, accountId: chosen, account: name(chosen), source: 'chosen' as const, guess: null };
    const saved = savedMapping(db, s.issuer, last4);
    if (saved) return { last4, label, accountId: saved, account: name(saved), source: 'saved' as const, guess: null };
    if (opts.prefer && keys.length === 1) return { last4, label, accountId: opts.prefer, account: name(opts.prefer), source: 'chosen' as const, guess: null };
    const g = guess(last4);
    if (g) return { last4, label, accountId: g.id, account: name(g.id), source: 'guessed' as const, guess: { hits: g.hits, of: g.of } };
    return { last4, label, accountId: null, account: null, source: 'none' as const, guess: null };
  });
}

/** Category suggestions: this statement's own matches first, then the payee and memo history. */
function suggester(db: DB, plan: PlanLine[], rowsById: Map<number, LedgerRow>, closing: string) {
  const bump = (m: Map<string, Map<string, number>>, k: string, cat: string, n = 1) => {
    if (!k) return;
    const inner = m.get(k) ?? new Map<string, number>();
    inner.set(cat, (inner.get(cat) ?? 0) + n);
    m.set(k, inner);
  };
  const top = (inner: Map<string, number> | undefined) => (inner ? [...inner].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0] ?? null : null);
  const byDesc = new Map<string, Map<string, number>>();
  const byKind = new Map<string, Map<string, number>>();
  for (const pl of plan) {
    if (pl.status !== 'matched' || pl.rows.length !== 1) continue;
    const cat = rowsById.get(pl.rows[0]!)?.category;
    if (!cat) continue;
    bump(byDesc, textKey(pl.line.description.split(' / ')[0]), cat);
    bump(byKind, pl.line.kind, cat);
  }
  // History: payee names and short memos with their categories, the most
  // recently used pairs first (a ledger of decades has more than enough).
  const hist = db
    .prepare(
      `SELECT COALESCE(p.name, t.comment) AS text, c.full_name AS category, COUNT(*) AS n, MAX(t.date) AS last
         FROM transactions t
         JOIN transaction_splits s ON s.transaction_id = t.id
         JOIN categories c ON c.id = s.category_id
         LEFT JOIN payees p ON p.id = t.payee_id
        WHERE t.bill_id IS NULL AND t.type IN ('expense', 'income') AND t.date <= ?
          AND COALESCE(p.name, t.comment) IS NOT NULL AND length(COALESCE(p.name, t.comment)) <= 60
        GROUP BY 1, 2 ORDER BY last DESC LIMIT 5000`,
    )
    .all(closing) as Array<{ text: string; category: string; n: number }>;
  const histByKey = new Map<string, Map<string, number>>();
  const histTexts: Array<{ key: string; text: string }> = [];
  for (const h of hist) {
    const k = textKey(h.text);
    if (!k) continue;
    if (!histByKey.has(k)) histTexts.push({ key: k, text: h.text });
    bump(histByKey, k, h.category, h.n);
  }
  return (l: StatementLine): { category: string; why: string } | null => {
    const key = textKey(l.description.split(' / ')[0]);
    const own = top(byDesc.get(key));
    if (own) return { category: own[0], why: t('這份帳單裡同一商家已記的分類') };
    const exact = top(histByKey.get(key));
    if (exact) return { category: exact[0], why: tn('過去同名的 {n} 筆', exact[1]) };
    if (l.kind === 'purchase' || l.kind === 'refund') {
      let best: { key: string; text: string; sim: number } | null = null;
      for (const h of histTexts) {
        const sim = similarity(key, h.key);
        if (sim >= 0.6 && (!best || sim > best.sim)) best = { ...h, sim };
      }
      if (best) {
        const hit = top(histByKey.get(best.key))!;
        return { category: hit[0], why: t('與過去的「{text}」相似', { text: best.text }) };
      }
    }
    const kind = top(byKind.get(l.kind));
    if (kind && l.kind !== 'purchase') return { category: kind[0], why: t('這份帳單裡同類明細已記的分類') };
    return null;
  };
}

/** Plan the import of a parsed statement: read-only. */
export function planStatement(db: DB, s: ParsedStatement, opts: PlanOptions = {}): StatementPlan {
  const slack = opts.slack ?? 5;
  const checks = checkTotals(s);
  const cards = mapCards(db, s, opts, slack);
  const accountOf = (l: StatementLine): number | null => {
    const k = cardKey(l);
    const hit = cards.find((c) => c.last4 === k) ?? (cards.length === 1 ? cards[0] : undefined);
    return hit?.accountId ?? null;
  };
  const accountIds = [...new Set(cards.map((c) => c.accountId).filter((x): x is number => x !== null))];

  const lines: PlanLine[] = s.lines.map((line) => ({
    line,
    accountId: line.kind === 'payment' ? null : accountOf(line),
    status: 'missing',
    rows: [],
    dayGap: null,
    delta: null,
    how: null,
    note: null,
    proposal: null,
  }));

  // The ledger side: the statement period padded by the slack, and back to the
  // earliest transaction date printed (a purchase posted late).
  const regular = lines.filter((p) => p.line.kind !== 'instalment' && p.line.kind !== 'payment');
  const earliest = regular.reduce((m, p) => (p.line.date < m ? p.line.date : m), s.periodStart);
  const window = { from: addDays(earliest, -slack), to: addDays(s.closingDate, slack) };
  const rows = ledgerRows(db, accountIds, window.from, window.to);
  const rowsById = new Map(rows.map((r) => [r.id, r]));
  const used = new Set<number>();
  const take = (pl: PlanLine, status: LineStatus, ids: number[], extra: Partial<PlanLine> = {}) => {
    pl.status = status;
    pl.rows = ids;
    for (const id of ids) used.add(id);
    Object.assign(pl, extra);
  };

  // 0. Lines that need nothing, or cannot be placed.
  for (const pl of lines) {
    if (pl.line.amount === 0n) take(pl, 'info', [], { note: t('金額為 0（回饋入其他帳戶等），不需記帳') });
    else if (pl.line.kind !== 'payment' && pl.accountId === null) take(pl, 'unmapped', [], { note: t('這張卡還沒對應到帳本的帳戶') });
  }
  const open = (pl: PlanLine) => pl.status === 'missing';

  // 1. Payments: transfers into any of the statement's cards.
  {
    const pays = lines.filter((p) => open(p) && p.line.kind === 'payment');
    // One payment often settles several card accounts (one debit, booked as a
    // transfer into each), or comes net of a credit booked as a transfer out.
    // The debit can cover a card of this issuer that has no line this time:
    // its saved mapping still says where its share was booked.
    const others = (db.prepare('SELECT DISTINCT account_id FROM card_statement_accounts WHERE issuer = ?').all(s.issuer) as Array<{ account_id: number }>)
      .map((r) => r.account_id)
      .filter((id) => !accountIds.includes(id));
    const payRows = [...rows, ...ledgerRows(db, others, window.from, window.to)];
    for (const r of payRows) if (!rowsById.has(r.id)) rowsById.set(r.id, r);
    const res = matchLines(
      pays.map(asInput),
      payRows.filter((r) => r.kind === 'payment' || r.type === 'transfer'),
      {
        slack,
        mixedSigns: true,
        nearTolerance: (l) => D.div(D.mul(abs(l.amount), D.parse('2')), D.parse('100')),
      },
    );
    for (const pr of res.pairs) take(lines[pr.line]!, 'matched', pr.rows, { dayGap: pr.dayGap, how: pr.how });
    for (const n of res.near)
      take(lines[n.line]!, 'mismatch', [n.row], {
        dayGap: n.dayGap,
        delta: n.delta,
        note: t('繳款金額不同：帳單 {stmt}，帳上 #{id} {ledger}。銀行扣多少就是多少：請改帳上那筆轉帳的金額', {
          stmt: D.format(-lines[n.line]!.line.amount, 0),
          id: n.row,
          ledger: D.format(-rowsById.get(n.row)!.amount, 0),
        }),
      });
    for (const k of res.lines)
      take(lines[k]!, 'payment-missing', [], {
        note: t('帳本裡找不到這筆繳款的轉帳。繳款請從銀行帳戶記一筆轉入這張卡的轉帳（這裡不會動銀行帳戶）'),
      });
  }

  // 2. 「消費轉分期」 and the purchase it converts.
  for (const conv of lines.filter((p) => open(p) && p.line.kind === 'conversion')) {
    const buy = lines.find(
      (p) => open(p) && p !== conv && p.line.kind === 'purchase' && p.line.amount === -conv.line.amount && cardKey(p.line) === cardKey(conv.line),
    );
    if (!buy) continue;
    const note = t('消費轉分期：原消費與轉分期互相抵銷，分期另列');
    take(conv, 'converted', [], { note });
    take(buy, 'converted', [], { note });
  }

  // 3. Instalment periods: matched to the whole purchase.
  for (const pl of lines.filter((p) => open(p) && (p.line.kind === 'instalment' || p.line.kind === 'conversion'))) {
    if (pl.line.kind === 'conversion') continue;
    const acct = pl.accountId!;
    const inst = pl.line.instalment;
    let original = inst?.original ?? null;
    let date = pl.line.date;
    if (original === null) {
      const plan = cardInstalments(db, acct).find(
        (p) => dayGap(p.purchaseDate, pl.line.date) <= slack && p.schedule.some((x) => x.amount === pl.line.amount),
      );
      if (plan) {
        original = plan.original;
        date = plan.purchaseDate;
      }
    }
    const near = ledgerRows(db, [acct], addDays(date, -slack), addDays(date, slack))
      .filter((r) => r.kind === 'entry' && !used.has(r.id))
      .sort((a, b) => dayGap(a.date, date) - dayGap(b.date, date) || a.id - b.id);
    const hit = original !== null ? near.find((r) => r.amount === original) : near.find((r) => splitsInto(r.amount, pl.line.amount));
    const period = inst?.period && inst.of ? t('第 {period}/{of} 期', { period: inst.period, of: inst.of }) : t('分期');
    if (hit) {
      take(pl, 'instalment', [hit.id], {
        dayGap: dayGap(hit.date, date),
        note: t('{period}；原始消費 {amount} 已在帳上（#{id} {date}）', { period, amount: D.format(hit.amount, 0), id: hit.id, date: hit.date }),
      });
    } else if (original !== null) {
      pl.note = t('{period}；帳上找不到原始消費 {amount}，建議照原始金額記一筆（帳本記整筆、不記每期）', { period, amount: D.format(original, 0) });
      pl.proposal = {
        type: 'expense',
        date,
        amount: original,
        categoryId: null,
        category: null,
        categoryWhy: null,
        payee: payeeName(pl.line),
        memo: memoFor(pl.line, s),
        ticked: inst?.period === 1 || (inst?.period == null && date >= s.periodStart),
      };
    } else {
      take(pl, 'instalment-unknown', [], {
        note: t('{period}；帳上找不到原始消費，帳單也沒印原始金額。請在信用卡頁設定分期方案，或手動記整筆', { period }),
      });
    }
  }

  // 4. Everything else, per account.
  for (const acct of accountIds) {
    const mine = lines.filter((p) => open(p) && !p.proposal && p.accountId === acct && p.line.kind !== 'payment');
    const res = matchLines(
      mine.map(asInput),
      rows.filter((r) => r.kind === 'entry' && r.accountId === acct && !used.has(r.id)),
      {
        slack,
        nearTolerance: (l) => {
          const fx = lines[l.key]!.line.foreign !== null;
          const pct = D.div(D.mul(abs(l.amount), D.parse(fx ? '5' : '2')), D.parse('100'));
          const floor = D.parse(fx ? '5' : '2');
          return pct > floor ? pct : floor;
        },
      },
    );
    for (const pr of res.pairs) take(lines[pr.line]!, 'matched', pr.rows, { dayGap: pr.dayGap, how: pr.how });
    for (const n of res.near)
      take(lines[n.line]!, 'mismatch', [n.row], {
        dayGap: n.dayGap,
        delta: n.delta,
        note: t('帳上 #{id} 金額差 {delta}：可能是外幣結匯差或打錯，請到帳上修正', { id: n.row, delta: D.format(n.delta, 0) }),
      });
  }

  // 5. Offsetting pairs among what is still missing.
  for (const a of lines) {
    if (!open(a) || a.proposal || a.line.amount <= 0n) continue;
    const b = lines.find(
      (x) => open(x) && !x.proposal && x !== a && x.accountId === a.accountId && x.line.amount === -a.line.amount && cardKey(x.line) === cardKey(a.line),
    );
    if (!b) continue;
    const note = t('與另一筆 {amount} 互相抵銷（例如年費與減免、帳務調整），合計為 0', { amount: D.format(-a.line.amount, 0) });
    for (const x of [a, b]) {
      x.status = 'offset';
      x.note = note;
    }
  }

  // 6. A missing line whose amount is on the card a few weeks off is most
  // likely that entry under the wrong date: say so and leave it unticked, or
  // adding it would count the purchase twice.
  const sameAmount = new Map<number, LedgerRow>();
  for (const acct of accountIds) {
    const wide = ledgerRows(db, [acct], addDays(window.from, -31), addDays(window.to, 31)).filter((r) => r.kind === 'entry' && !used.has(r.id));
    const claimed = new Set<number>();
    for (const pl of lines) {
      if (pl.status !== 'missing' || pl.proposal || pl.accountId !== acct) continue;
      const hit = wide
        .filter((r) => !claimed.has(r.id) && r.amount === pl.line.amount && dayGap(r.date, pl.line.date) <= 31)
        .sort((a, b) => dayGap(a.date, pl.line.date) - dayGap(b.date, pl.line.date))[0];
      if (!hit) continue;
      claimed.add(hit.id);
      sameAmount.set(pl.line.index, hit);
      pl.note = t('帳上 #{id}（{date}）金額相同，可能是同一筆記錯日期：先看那筆，確定不是才勾選', { id: hit.id, date: hit.date });
    }
  }

  // 7. Proposals for the rest.
  const suggest = suggester(db, lines, rowsById, s.closingDate);
  const catId = db.prepare('SELECT id FROM categories WHERE full_name = ?');
  for (const pl of lines) {
    if (pl.status !== 'missing' && pl.status !== 'offset') continue;
    if (!pl.proposal) {
      const amt = pl.line.amount;
      pl.proposal = {
        type: amt > 0n ? 'expense' : 'income',
        date: pl.line.date,
        amount: abs(amt),
        categoryId: null,
        category: null,
        categoryWhy: null,
        payee: payeeName(pl.line),
        memo: memoFor(pl.line, s),
        ticked: pl.status === 'missing' && !sameAmount.has(pl.line.index),
      };
    }
    const sug = suggest(pl.line);
    if (sug) {
      const id = (catId.get(sug.category) as { id: number } | undefined)?.id ?? null;
      if (id !== null) Object.assign(pl.proposal, { categoryId: id, category: sug.category, categoryWhy: sug.why });
    }
  }

  // The ledger side nobody claimed, inside the statement period itself.
  const names = new Map(cards.filter((c) => c.accountId !== null).map((c) => [c.accountId!, c.account ?? '']));
  const extra: ExtraRow[] = rows
    .filter((r) => !used.has(r.id) && r.date >= s.periodStart && r.date <= s.closingDate)
    .map((r) => ({
      ...r,
      account: names.get(r.accountId) ?? '',
      hint: r.kind === 'payment' ? ('payment' as const) : r.date >= addDays(s.closingDate, -14) ? ('recent' as const) : ('old' as const),
    }));

  let balance: BalanceCheck | null = null;
  if (accountIds.length) {
    const actual = accountIds.reduce((a, id) => a + balanceOn(db, id, s.closingDate), D.ZERO);
    const expected = -(s.closingBalance + (s.instalmentOutstanding ?? D.ZERO));
    const ticked = lines
      .filter((p) => p.proposal?.ticked && p.proposal.date <= s.closingDate && p.accountId !== null)
      .reduce((a, p) => a + (p.proposal!.type === 'expense' ? -p.proposal!.amount : p.proposal!.amount), D.ZERO);
    // actual − expected = Σ unmatched lines − Σ ledger-only rows + Σ mismatches + residual,
    // all in statement sign (a charge the ledger lacks leaves it less negative).
    const extraTotal = extra.reduce((a, r) => a + r.amount, D.ZERO);
    const missingTotal = lines
      .filter((p) => ['missing', 'offset', 'payment-missing', 'unmapped', 'instalment-unknown'].includes(p.status))
      .reduce((a, p) => a + (p.proposal ? (p.proposal.type === 'expense' ? p.proposal.amount : -p.proposal.amount) : p.line.amount), D.ZERO);
    const mismatchTotal = lines.filter((p) => p.status === 'mismatch').reduce((a, p) => a + (p.delta ?? D.ZERO), D.ZERO);
    balance = {
      extraTotal,
      missingTotal,
      mismatchTotal,
      residual: actual - expected - missingTotal + extraTotal - mismatchTotal,
      accountIds,
      date: s.closingDate,
      statement: s.closingBalance,
      instalmentOutstanding: s.instalmentOutstanding,
      expected,
      actual,
      difference: actual - expected,
      afterTicked: actual + ticked,
      // The whole statement's balance is one account's only when every card with lines maps to it.
      assertable: accountIds.length === 1 && cardsNeedingAccount(cards, lines).every((c) => c.accountId !== null),
    };
  }

  return { statement: s, checks, totalsOk: checks.every((c) => c.ok), cards, lines, extra, window, balance, slack };
}

// ---------------------------------------------------------------------------
// Writing and undoing

export interface CommitOptions {
  /** Line indexes to write; each must carry a proposal. */
  take: number[];
  /** Line index -> category full name typed or chosen on the page ('' = none). Missing = the suggestion. */
  categories?: Map<number, string>;
  fileName?: string | null;
  /**
   * The cards whose account the caller names itself (`namedCards`). For an
   * issuer that asks for confirmation, nothing is written unless every chosen
   * line's card is named or has a confirmed mapping, and only those cards'
   * mappings are remembered.
   */
  named?: ReadonlySet<string>;
}

export interface CommitResult {
  ok: boolean;
  error?: string;
  batchId?: number;
  written?: number;
}

interface Journal {
  issuer: string;
  closingDate: string;
  /** Mappings this commit saved, with what was there before (null = nothing). */
  mappings: Array<{ last4: string; accountId: number; previous: number | null; previousAt: string | null }>;
  /** Payees this commit created. */
  payees: number[];
  lines: number[];
}

/**
 * Write the chosen proposals through addEntry, as one `import_batches` row of
 * kind 'statement', and remember the card mappings. All or nothing.
 */
export function commitStatement(db: DB, plan: StatementPlan, opts: CommitOptions): CommitResult {
  const byIndex = new Map(plan.lines.map((p) => [p.line.index, p]));
  const chosen = [...new Set(opts.take)].map((i) => byIndex.get(i));
  if (!chosen.length) return { ok: false, error: t('沒有勾選要新增的明細') };
  for (const [k, pl] of chosen.entries()) {
    if (!pl) return { ok: false, error: t('第 {n} 筆不在這份帳單裡', { n: opts.take[k]! }) };
    // Already in the ledger is the usual reason (a re-submit, or Back after adding):
    // say so plainly, so it reads as "nothing duplicated", not as a failure.
    if (pl.status === 'matched')
      return { ok: false, error: t('「{text}」已經在帳上（{status}），這次沒有再新增', { text: pl.line.description, status: statementStatus('matched') }) };
    if (!pl.proposal || pl.accountId === null) return { ok: false, error: t('「{text}」不能新增（{why}）', { text: pl.line.description, why: pl.note ?? statementStatus(pl.status) }) };
  }
  const unconfirmed = unconfirmedCommit(db, plan, [...new Set(opts.take)], opts.named ?? new Set());
  if (unconfirmed) return { ok: false, error: unconfirmed };
  const confirmed = confirmedCards(db, plan, opts.named ?? new Set());
  const journal: Journal = { issuer: plan.statement.issuer, closingDate: plan.statement.closingDate, mappings: [], payees: [], lines: [] };
  const accounts = [...new Set(chosen.map((p) => p!.accountId!))];
  let batchId = 0;
  try {
    db.transaction(() => {
      batchId = Number(
        db
          .prepare(
            `INSERT INTO import_batches (created_at, kind, account_id, file_name, profile, rows, mapping)
             VALUES (?, 'statement', ?, ?, ?, 0, '{}')`,
          )
          .run(new Date().toISOString(), accounts.length === 1 ? accounts[0]! : null, opts.fileName ?? null, plan.statement.issuer)
          .lastInsertRowid,
      );
      const now = new Date().toISOString();
      for (const c of plan.cards) {
        if (c.accountId === null || c.source === 'saved' || !confirmed.has(c.last4)) continue;
        const prev = db
          .prepare('SELECT account_id, updated_at FROM card_statement_accounts WHERE issuer = ? AND card_last4 = ?')
          .get(plan.statement.issuer, c.last4) as { account_id: number; updated_at: string } | undefined;
        journal.mappings.push({ last4: c.last4, accountId: c.accountId, previous: prev?.account_id ?? null, previousAt: prev?.updated_at ?? null });
        db.prepare(
          `INSERT INTO card_statement_accounts (issuer, card_last4, account_id, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(issuer, card_last4) DO UPDATE SET account_id = excluded.account_id, updated_at = excluded.updated_at`,
        ).run(plan.statement.issuer, c.last4, c.accountId, now);
      }
      const payeeExists = db.prepare('SELECT 1 FROM payees WHERE name = ?');
      const catId = db.prepare('SELECT id FROM categories WHERE full_name = ?');
      const tag = db.prepare('UPDATE transactions SET import_batch = ? WHERE id = ?');
      for (const pl of chosen as PlanLine[]) {
        const p = pl.proposal!;
        let categoryId = p.categoryId;
        const typed = opts.categories?.get(pl.line.index);
        if (typed !== undefined) {
          const name = typed.trim();
          if (!name) categoryId = null;
          else {
            const hit = catId.get(name) as { id: number } | undefined;
            if (!hit) throw new Error(t('沒有「{name}」這個分類（{text}）', { name, text: pl.line.description }));
            categoryId = hit.id;
          }
        }
        let payeeId: number | null = null;
        if (p.payee) {
          const existed = payeeExists.get(p.payee) !== undefined;
          payeeId = payeeIdFor(db, p.payee);
          if (!existed && payeeId !== null) journal.payees.push(payeeId);
        }
        const res = addEntry(db, {
          date: p.date,
          type: p.type,
          accountId: pl.accountId!,
          amount: D.toString(p.amount, 2),
          categoryId,
          payeeId,
          comment: p.memo,
        });
        if (!res.ok || !res.id) throw new Error(t('「{text}」：{error}', { text: pl.line.description, error: res.error ?? t('寫入失敗') }));
        tag.run(batchId, res.id);
        journal.lines.push(pl.line.index);
      }
      db.prepare('UPDATE import_batches SET rows = ?, mapping = ? WHERE id = ?').run(chosen.length, JSON.stringify(journal), batchId);
    })();
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, batchId, written: chosen.length };
}

/**
 * Undo a statement batch: its entries (through deleteEntry), the payees it
 * created that nothing else uses, and the card mappings it saved (put back as
 * they were). The batch row stays, stamped `undone_at`.
 */
export function undoStatementBatch(db: DB, batchId: number): { ok: boolean; removed?: number; error?: string } {
  const b = db.prepare("SELECT mapping, undone_at FROM import_batches WHERE id = ? AND kind = 'statement'").get(batchId) as
    | { mapping: string | null; undone_at: string | null }
    | undefined;
  if (!b) return { ok: false, error: t('找不到這批帳單匯入') };
  if (b.undone_at) return { ok: false, error: t('這批已經撤銷過了') };
  let journal: Journal | null = null;
  try {
    journal = JSON.parse(b.mapping ?? 'null') as Journal | null;
  } catch {
    journal = null;
  }
  let removed = 0;
  try {
    db.transaction(() => {
      const r = undoBatch(db, batchId);
      if (!r.ok) throw new Error(r.error ?? t('撤銷失敗'));
      removed = r.removed ?? 0;
      if (!journal) return;
      for (const id of journal.payees) {
        const n = (db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE payee_id = ?').get(id) as { n: number }).n;
        if (n === 0) db.prepare('DELETE FROM payees WHERE id = ?').run(id);
      }
      for (const m of journal.mappings) {
        if (m.previous === null) db.prepare('DELETE FROM card_statement_accounts WHERE issuer = ? AND card_last4 = ? AND account_id = ?').run(journal.issuer, m.last4, m.accountId);
        else
          db.prepare('UPDATE card_statement_accounts SET account_id = ?, updated_at = ? WHERE issuer = ? AND card_last4 = ?').run(
            m.previous,
            m.previousAt,
            journal.issuer,
            m.last4,
          );
      }
    })();
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, removed };
}

// ---------------------------------------------------------------------------
// Staging and serialising a parsed statement (the web page parses once, then
// re-plans from the staged copy on every view).

export function statementToJson(s: ParsedStatement): string {
  return JSON.stringify(s, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
}

export function statementFromJson(json: string): ParsedStatement {
  return JSON.parse(json, (_k, v) => (typeof v === 'string' && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)) as ParsedStatement;
}

// ---------------------------------------------------------------------------
// Plain-text report, for the CLI (terminal output, in the ledger's language like cli.ts).

const LABEL: Record<LineStatus, string> = {
  matched: N_('對上'),
  mismatch: N_('金額不符'),
  instalment: N_('分期（整筆已記）'),
  converted: N_('轉分期抵銷'),
  offset: N_('互相抵銷'),
  info: N_('資訊'),
  missing: N_('帳本沒有'),
  'payment-missing': N_('繳款未記'),
  'instalment-unknown': N_('分期（找不到原始消費）'),
  unmapped: N_('未對應帳戶'),
};

export function formatPlan(plan: StatementPlan): string {
  const s = plan.statement;
  const m = (d: D.Dec) => D.format(d, 0).padStart(10);
  const out: string[] = [];
  out.push('\n' + t('{issuer}  結帳日 {closing}  繳款截止 {due}  期間 {from} → {closing}', { issuer: t(s.issuerName), closing: s.closingDate, due: s.dueDate ?? '—', from: s.periodStart }));
  out.push('─'.repeat(72));
  out.push(
    t('本期應繳 {amount}', { amount: m(s.closingBalance) }) +
      (s.previousBalance !== null ? '   ' + t('上期 {amount}', { amount: m(s.previousBalance) }) : '') +
      (s.instalmentOutstanding !== null ? '   ' + t('未到期分期 {amount}', { amount: m(s.instalmentOutstanding) }) : ''),
  );
  for (const c of plan.checks) out.push(`${c.ok ? '✓' : '✗'} ` + t('{label}：帳單 {expected}，明細 {actual}', { label: c.label, expected: D.format(c.expected, 0), actual: D.format(c.actual, 0) }));
  for (const w of s.warnings) out.push(`⚠ ${w}`);
  const unverified = unverifiedNote(s.issuer);
  if (unverified) out.push(`⚠ ${unverified}`);
  out.push('\n' + t('卡片 → 帳戶'));
  const src = { chosen: N_('指定'), saved: N_('已記住'), guessed: N_('推測'), none: N_('未對應') } as const;
  for (const c of plan.cards)
    out.push(
      `  ${c.last4 === '*' ? t('（未印卡號）') : t('末四碼 {last4}', { last4: c.last4 })}${c.label ? ` ${c.label}` : ''} → ${c.account ?? '—'} #${c.accountId ?? '—'}` +
        t('（{source}{guess}）', { source: t(src[c.source]), guess: c.guess ? ' ' + t('{hits}/{of} 筆對上', { hits: c.guess.hits, of: c.guess.of }) : '' }),
    );

  const group = (title: string, items: PlanLine[], show: (p: PlanLine) => string) => {
    if (!items.length) return;
    out.push('\n' + tn('【{title}】{n} 筆', items.length, { title }));
    for (const p of items) out.push(show(p));
  };
  const line = (p: PlanLine) => `  ${p.line.date}  ${m(p.line.amount)}  ${p.line.cardLast4 ?? '    '}  ${p.line.description}`;
  const missing = plan.lines.filter((p) => p.proposal);
  group(t('帳單有、帳本沒有：建議新增'), missing, (p) =>
    `${line(p)}\n      ${p.proposal!.ticked ? '[x]' : '[ ]'} ${p.proposal!.type === 'expense' ? t('支出') : t('收入')} ${D.format(p.proposal!.amount, 0)} ${p.proposal!.date}` +
    '  ' + t('分類 {category}', { category: p.proposal!.category ?? t('（未分類）') }) + (p.proposal!.categoryWhy ? t('（{reason}）', { reason: p.proposal!.categoryWhy }) : '') + (p.note ? `\n      ${p.note}` : ''),
  );
  group(t('需要處理'), plan.lines.filter((p) => ['mismatch', 'payment-missing', 'instalment-unknown', 'unmapped'].includes(p.status)), (p) => `${line(p)}\n      ${t(LABEL[p.status])}${t('：')}${p.note ?? ''}`);
  if (plan.extra.length) {
    out.push('\n' + tn('【帳本有、帳單沒有（期間內）】{n} 筆：重複記帳、記錯卡，或還沒入帳', plan.extra.length));
    for (const e of plan.extra)
      out.push(`  ${e.date}  ${m(e.amount)}  #${e.id} ${e.account}${e.kind === 'payment' ? ' ' + t('繳款') : ''} ${e.category ?? ''} ${e.comment ?? ''}`.trimEnd());
  }
  const ok = plan.lines.filter((p) => ['matched', 'instalment', 'converted', 'info', 'offset'].includes(p.status) && !p.proposal);
  group(t('已對上'), ok, (p) => `${line(p)}  → ${t(LABEL[p.status])}${p.rows.length ? ` #${p.rows.join(' + #')}` : ''}${p.dayGap ? tn('（差 {n} 天）', p.dayGap) : ''}`);

  if (plan.balance) {
    const b = plan.balance;
    out.push('\n' + t('餘額（{date}）', { date: b.date }));
    out.push('  ' + t('帳單應有 {amount}（本期應繳{instalments}，帳本記欠款為負）', { amount: m(b.expected), instalments: b.instalmentOutstanding ? t(' + 未到期分期') : '' }));
    out.push('  ' + t('帳本現在 {actual}   差額 {difference}', { actual: m(b.actual), difference: m(b.difference) }));
    out.push('  ' + t('新增勾選的明細後 {after}   差額 {difference}', { after: m(b.afterTicked), difference: m(b.afterTicked - b.expected) }));
    out.push(
      '  ' + t('差額 = 帳單有帳本沒有 {missing} − 帳本有帳單沒有 {extra} + 金額不符 {mismatch}', { missing: D.format(b.missingTotal, 0), extra: D.format(b.extraTotal, 0), mismatch: D.format(b.mismatchTotal, 0) }) +
        (b.residual === 0n ? t('：完全由上面的清單解釋') : t(' + 其他 {amount}（上期以前就沒對上的部分）', { amount: D.format(b.residual, 0) })),
    );
    if (!b.assertable) out.push('  ' + t('（這份帳單對應到多個帳戶，無法記成單一帳戶的餘額核對）'));
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Reading a statement file.

/** Upload cap for a statement (a card statement PDF is well under 2 MB). */
export const MAX_STATEMENT_BYTES = 10 * 1024 * 1024;

/**
 * Parse a statement from its bytes: a PDF (decrypted with the typed password
 * or a password file, see pdf.ts) or the text pdftotext made of one. The PDF
 * goes to a private temporary directory for pdftotext and is deleted at once;
 * nothing of it is kept.
 */
export function statementFromBytes(bytes: Uint8Array, typedPassword?: string | null): { statement: ParsedStatement; via: string } {
  const isPdf = Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-';
  if (!isPdf) return { statement: parseStatementText(new TextDecoder('utf-8').decode(bytes)), via: 'text' };
  const dir = mkdtempSync(join(tmpdir(), 'fenhao-stmt-'));
  try {
    const path = join(dir, 'statement.pdf');
    writeFileSync(path, bytes, { mode: 0o600 });
    const r = readPdfWithPasswords(path, typedPassword);
    return { statement: parseStatementText(r.text), via: r.via };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** PDFs in `$LEDGER_HOME/export/`, newest first: the statements the page offers to read. */
export function exportPdfs(): Array<{ name: string; mtime: string }> {
  const dir = exportDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.pdf$/i.test(f))
    .map((f) => {
      try {
        return { name: f, mtime: statSync(join(dir, f)).mtime.toISOString() };
      } catch {
        return null;
      }
    })
    .filter((x): x is { name: string; mtime: string } => x !== null)
    .sort((a, b) => (a.mtime < b.mtime ? 1 : -1))
    .slice(0, 80);
}

/** The bytes of one PDF in the export folder, by exact name (never a path from the request). */
export function readExportPdf(name: string): Buffer {
  if (!exportPdfs().some((f) => f.name === name)) throw new Error(t('匯出資料夾裡沒有「{name}」', { name }));
  return readFileSync(join(exportDir(), name));
}
