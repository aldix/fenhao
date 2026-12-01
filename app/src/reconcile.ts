/**
 * Reconcile a credit-card statement against the ledger.
 *
 * The split of labour matters: parsing a statement needs judgement (fourteen
 * issuers, PDFs, Big5 CSVs, instalments written six different ways) and belongs
 * with a human or an assistant reading it. Matching needs to be deterministic
 * and repeatable, and belongs here. So the input is a plain list of
 * {date, amount, description} and this module never guesses at formats.
 *
 * Matching is greedy on closeness, not exact-only. A card statement dates a
 * purchase by when the merchant cleared it, while a person writes down the day
 * the money was spent, so a two-to-five day gap is normal and an exact-date-only
 * matcher would report half the statement as missing.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { t, tn } from './i18n/index.js';

export interface StatementLine {
  /** Transaction date as printed on the statement (消費日 if given, else 入帳日). */
  date: string;
  /** Positive = a charge, negative = a refund or credit. */
  amount: string;
  description: string;
  /** Foreign-currency purchases: the original amount, for the report only. */
  foreign?: string;
}

export interface Match {
  line: StatementLine;
  txId: number;
  txDate: string;
  txAmount: D.Dec;
  category: string | null;
  comment: string | null;
  dayGap: number;
  /** Non-zero when the ledger amount differs from the statement. */
  delta: D.Dec;
}

export interface ReconcileResult {
  card: string;
  from: string;
  to: string;
  matched: Match[];
  /** On the statement, nothing in the ledger -- almost always a missed entry. */
  missing: StatementLine[];
  /** In the ledger, not on the statement -- wrong card, wrong date, or duplicated. */
  extra: Array<{ id: number; date: string; amount: D.Dec; category: string | null; comment: string | null }>;
  /** Matched but the amounts differ. */
  mismatched: Match[];
  /**
   * A missing line and an extra ledger row on the same date, too far apart in
   * amount to pair automatically. Reported together because "this one charge is
   * 120 off" is one problem, and splitting it across two lists reads as two.
   */
  hints: Array<{ line: StatementLine; row: ReconcileResult['extra'][number]; delta: D.Dec }>;
  statementTotal: D.Dec;
  ledgerTotal: D.Dec;
  /** statementTotal - ledgerTotal. Zero means the period balances. */
  difference: D.Dec;
}

const dayGap = (a: string, b: string) => Math.abs(Math.round((Date.parse(a) - Date.parse(b)) / 86400_000));
const abs = (d: D.Dec) => (d < 0n ? -d : d);

// ---------------------------------------------------------------------------
// The matching core, shared by the JSON reconcile below and the statement
// importer (statement-import.ts). Both sides speak "positive = charge".

/** A ledger row on a card account, signed the way a statement prints it. */
export interface LedgerRow {
  id: number;
  accountId: number;
  date: string;
  /** Positive = charge (the card owes more), negative = credit. */
  amount: D.Dec;
  /** 'payment' = a transfer into the card; 'entry' = everything with the card as account_id. */
  kind: 'entry' | 'payment';
  type: 'expense' | 'income' | 'transfer';
  category: string | null;
  comment: string | null;
  payee: string | null;
}

/**
 * Card rows between two dates, in statement sign. Expenses and income on the
 * card flip (an expense is stored negative and is a charge); a transfer out of
 * the card is a charge too (paying for a group dinner and booking the
 * friends' repayment as card -> bank: the card side is a real statement line);
 * a transfer into the card is a payment, in the card's own currency
 * (`transfer_amount`). Templates are not entries (`bill_id IS NULL`).
 */
export function ledgerRows(db: DB, accountIds: number[], from: string, to: string): LedgerRow[] {
  if (!accountIds.length) return [];
  const q = accountIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT t.id, t.date, t.type, t.amount, t.transfer_amount, t.account_id, t.to_account_id, t.comment,
              p.name AS payee,
              (SELECT c.full_name FROM transaction_splits s JOIN categories c ON c.id = s.category_id
                WHERE s.transaction_id = t.id ORDER BY s.rowid LIMIT 1) AS category
         FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id
        WHERE t.bill_id IS NULL AND t.date >= ? AND t.date <= ?
          AND (t.account_id IN (${q}) OR (t.type = 'transfer' AND t.to_account_id IN (${q})))
        ORDER BY t.date, t.id`,
    )
    .all(from, to, ...accountIds, ...accountIds) as Array<{
    id: number;
    date: string;
    type: string;
    amount: number;
    transfer_amount: number | null;
    account_id: number;
    to_account_id: number | null;
    comment: string | null;
    payee: string | null;
    category: string | null;
  }>;
  const mine = new Set(accountIds);
  return rows.map((r) => {
    const out = mine.has(r.account_id);
    return {
      id: r.id,
      accountId: out ? r.account_id : r.to_account_id!,
      date: r.date,
      amount: out
        ? r.type === 'transfer'
          ? D.fromMinor(r.amount)
          : -D.fromMinor(r.amount)
        : -D.fromMinor(r.transfer_amount ?? r.amount),
      kind: out ? 'entry' : 'payment',
      type: r.type as LedgerRow['type'],
      category: r.category,
      comment: r.comment,
      payee: r.payee,
    };
  });
}

/** Lower-case, NFKC, letters, digits and CJK only: how two descriptions are compared. */
export function textKey(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Dice coefficient over character bigrams of the two keys, 0..1. */
export function similarity(a: string, b: string): number {
  const x = textKey(a);
  const y = textKey(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return x.includes(y) || y.includes(x) ? 0.5 : 0;
  const grams = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) {
    const g = x.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  let hit = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const g = y.slice(i, i + 2);
    const n = grams.get(g) ?? 0;
    if (n > 0) {
      hit++;
      grams.set(g, n - 1);
    }
  }
  return (2 * hit) / (x.length - 1 + y.length - 1);
}

export interface MatchInput {
  key: number;
  date: string;
  /** A second date the ledger may have used (the statement's posting date). */
  postDate?: string | null;
  amount: D.Dec;
  description: string;
}

export interface MatchPair {
  line: number;
  rows: number[];
  dayGap: number;
  /** exact: one line, one row. group: one line, several rows. split: several lines, one row (`lines`). */
  how: 'exact' | 'group' | 'split';
  /** For 'split': every line the row covers (including `line`). */
  lines?: number[];
}

export interface MatchResult {
  pairs: MatchPair[];
  /** Same date-ish, amount close but not equal: never accepted, reported. */
  near: Array<{ line: number; row: number; dayGap: number; delta: D.Dec }>;
  lines: number[];
  rows: number[];
}

export interface MatchOptions {
  /** Days a line and a row may be apart (default 5). */
  slack?: number;
  /** The largest amount gap still reported as "near"; null = no near stage. */
  nearTolerance?: ((line: MatchInput) => D.Dec) | null;
  /** Try one line = 2-4 rows, and 2-4 lines = one row, dated within a day of each other (default true). */
  groups?: boolean;
  /** Groups may mix charges and credits (a payment net of a refund booked as a transfer). */
  mixedSigns?: boolean;
}

/** The gap the existing JSON reconcile has always used: 2% or 50 units, whichever is larger. */
export const DEFAULT_NEAR = (l: MatchInput): D.Dec => {
  const abs = l.amount < 0n ? -l.amount : l.amount;
  const pct = D.div(D.mul(abs, D.parse('2')), D.parse('100'));
  return pct > D.parse('50') ? pct : D.parse('50');
};

/**
 * Pair statement lines with ledger rows, one to one: a row is never used twice.
 *
 *   1. Same amount, dates within `slack` (against the transaction date or the
 *      posting date, whichever is closer). Every candidate pair is ranked
 *      globally by day gap, then by description similarity, and taken in that
 *      order, so a line never steals the row a later line fits better.
 *   2. One line = two or three rows of the same day (a dinner paid on the card
 *      and booked as the user's share plus the friends' transfers), and two or
 *      three lines of the same day = one row (a purchase and its foreign-
 *      transaction fee booked together).
 *   3. Near amounts, reported and never accepted: a small gap is usually an FX
 *      spread, but it can be a typo, and finding typos is the point.
 */
export function matchLines(lines: MatchInput[], rows: LedgerRow[], opts: MatchOptions = {}): MatchResult {
  const slack = opts.slack ?? 5;
  const gap = (l: MatchInput, r: LedgerRow) =>
    Math.min(dayGap(l.date, r.date), l.postDate ? dayGap(l.postDate, r.date) : Number.MAX_SAFE_INTEGER);
  const usedLine = new Set<number>();
  const usedRow = new Set<number>();
  const pairs: MatchPair[] = [];
  const text = (r: LedgerRow) => [r.payee, r.comment, r.category?.split(':').pop()].filter(Boolean).join(' ');

  // 1. Exact amounts, best pairs first.
  const cands: Array<{ l: MatchInput; r: LedgerRow; g: number; score: number }> = [];
  for (const l of lines)
    for (const r of rows) {
      if (r.amount !== l.amount) continue;
      const g = gap(l, r);
      if (g > slack) continue;
      cands.push({ l, r, g, score: g * 100 - Math.round(similarity(l.description, text(r)) * 150) });
    }
  cands.sort((a, b) => a.score - b.score || a.l.key - b.l.key || a.r.id - b.r.id);
  for (const c of cands) {
    if (usedLine.has(c.l.key) || usedRow.has(c.r.id)) continue;
    usedLine.add(c.l.key);
    usedRow.add(c.r.id);
    pairs.push({ line: c.l.key, rows: [c.r.id], dayGap: c.g, how: 'exact' });
  }

  // 2. Groups, on what is left: small subsets of items dated within a day of
  // each other (a split booked on the day of the purchase and the day after).
  if (opts.groups !== false) {
    const sameSign = (a: D.Dec, b: D.Dec) => opts.mixedSigns || (a > 0n) === (b > 0n);
    const best = <T>(items: T[], date: (x: T) => string, amount: (x: T) => D.Dec, want: D.Dec, g: (x: T) => number): T[] | null => {
      const pool = items.sort((a, b) => g(a) - g(b)).slice(0, 30);
      let top: { set: T[]; rank: number } | null = null;
      const consider = (set: T[]) => {
        if (set.reduce((a, x) => a + amount(x), D.ZERO) !== want) return;
        const ds = set.map(date).sort();
        const span = dayGap(ds[0]!, ds[ds.length - 1]!);
        if (span > 1) return;
        const rank = span * 1000 + Math.min(...set.map(g)) * 10 + set.length;
        if (!top || rank < top.rank) top = { set, rank };
      };
      const n = pool.length;
      for (let i = 0; i < n; i++)
        for (let j = i + 1; j < n; j++) {
          consider([pool[i]!, pool[j]!]);
          for (let k = j + 1; k < n; k++) {
            consider([pool[i]!, pool[j]!, pool[k]!]);
            if (n <= 16) for (let m = k + 1; m < n; m++) consider([pool[i]!, pool[j]!, pool[k]!, pool[m]!]);
          }
        }
      return top ? (top as { set: T[] }).set : null;
    };
    const bySize = (a: MatchInput, b: MatchInput) => (abs(b.amount) > abs(a.amount) ? 1 : abs(b.amount) < abs(a.amount) ? -1 : a.key - b.key);
    for (const l of [...lines].sort(bySize)) {
      if (usedLine.has(l.key)) continue;
      const near = rows.filter((r) => !usedRow.has(r.id) && gap(l, r) <= slack && sameSign(r.amount, l.amount));
      const set = best(near, (r) => r.date, (r) => r.amount, l.amount, (r) => gap(l, r));
      if (!set) continue;
      usedLine.add(l.key);
      for (const r of set) usedRow.add(r.id);
      pairs.push({ line: l.key, rows: set.map((r) => r.id), dayGap: Math.min(...set.map((r) => gap(l, r))), how: 'group' });
    }
    for (const r of rows) {
      if (usedRow.has(r.id)) continue;
      const near = lines.filter((l) => !usedLine.has(l.key) && gap(l, r) <= slack && sameSign(r.amount, l.amount));
      const set = best(near, (l) => l.date, (l) => l.amount, r.amount, (l) => gap(l, r));
      if (!set) continue;
      usedRow.add(r.id);
      for (const l of set) usedLine.add(l.key);
      const keys = set.map((l) => l.key);
      for (const k of keys) pairs.push({ line: k, rows: [r.id], dayGap: Math.min(...set.map((l) => gap(l, r))), how: 'split', lines: keys });
    }
  }

  // 3. Near amounts.
  const near: MatchResult['near'] = [];
  if (opts.nearTolerance !== null) {
    const tolOf = opts.nearTolerance ?? DEFAULT_NEAR;
    for (const l of lines) {
      if (usedLine.has(l.key)) continue;
      const tol = tolOf(l);
      const hit = rows
        .filter((r) => {
          if (usedRow.has(r.id) || gap(l, r) > slack) return false;
          const d = r.amount - l.amount;
          return (d < 0n ? -d : d) <= tol && (r.amount > 0n) === (l.amount > 0n);
        })
        .sort((a, b) => gap(l, a) - gap(l, b) || a.id - b.id)[0];
      if (!hit) continue;
      usedLine.add(l.key);
      usedRow.add(hit.id);
      near.push({ line: l.key, row: hit.id, dayGap: gap(l, hit), delta: l.amount - hit.amount });
    }
  }

  return {
    pairs,
    near,
    lines: lines.filter((l) => !usedLine.has(l.key)).map((l) => l.key),
    rows: rows.filter((r) => !usedRow.has(r.id)).map((r) => r.id),
  };
}

/**
 * Pair statement lines with ledger rows.
 *
 * Equal amounts first, closest date wins; each ledger row is consumed once so
 * two identical charges on the same day cannot both match the same entry. Only
 * after every exact-amount pairing is exhausted are near-amount pairs
 * considered, and those are reported as mismatches rather than silently
 * accepted -- a 30 TWD difference is usually a foreign-exchange markup, but it
 * can equally be a typo, and the point of the exercise is to find typos.
 */
export function reconcile(
  db: DB,
  opts: { accountId: number; from: string; to: string; lines: StatementLine[]; slack?: number },
): ReconcileResult {
  const slack = opts.slack ?? 5;
  const card = (db.prepare('SELECT name FROM accounts WHERE id = ?').get(opts.accountId) as { name: string } | undefined)
    ?.name ?? `#${opts.accountId}`;

  // Widen the ledger window by the date slack so a purchase the user dated a few
  // days before the statement period still gets the chance to match. Incoming
  // payments are not statement lines here (the JSON lists charges and refunds).
  const pad = (iso: string, n: number) => new Date(Date.parse(iso) + n * 86400_000).toISOString().slice(0, 10);
  const rows = ledgerRows(db, [opts.accountId], pad(opts.from, -slack), pad(opts.to, slack)).filter((r) => r.kind === 'entry');
  const byId = new Map(rows.map((r) => [r.id, r]));

  const pairs = opts.lines.map((line) => ({ line, amount: D.parse(line.amount.replace(/[, ]/g, '')) }));
  const res = matchLines(
    pairs.map((p, key) => ({ key, date: p.line.date, amount: p.amount, description: p.line.description })),
    rows,
    { slack, groups: false },
  );
  const toMatch = (key: number, id: number, gapDays: number, delta: D.Dec): Match => {
    const hit = byId.get(id)!;
    return {
      line: pairs[key]!.line,
      txId: hit.id,
      txDate: hit.date,
      txAmount: hit.amount,
      category: hit.category,
      comment: hit.comment,
      dayGap: gapDays,
      delta,
    };
  };
  const used = new Set<number>([...res.pairs.flatMap((p) => p.rows), ...res.near.map((n) => n.row)]);
  const matched: Match[] = res.pairs.map((p) => toMatch(p.line, p.rows[0]!, p.dayGap, D.ZERO));
  const mismatched: Match[] = res.near.map((n) => toMatch(n.line, n.row, n.dayGap, n.delta));
  const missing: StatementLine[] = res.lines.map((k) => pairs[k]!.line);

  // Anything left in the ledger inside the *actual* period is unexplained. Rows
  // in the padding are excluded: they belong to a neighbouring statement.
  const extra = rows
    .filter((r) => !used.has(r.id) && r.date >= opts.from && r.date <= opts.to)
    .map((r) => ({ id: r.id, date: r.date, amount: r.amount, category: r.category, comment: r.comment }));

  // Cross-reference the leftovers. Nothing is consumed -- both sides stay in
  // their lists -- but the pairing tells the user where to look first.
  const hints: ReconcileResult['hints'] = [];
  const claimed = new Set<number>();
  for (const line of missing) {
    const amount = D.parse(line.amount.replace(/[, ]/g, ''));
    const near = extra
      .filter((e) => !claimed.has(e.id) && dayGap(e.date, line.date) <= slack)
      .sort((a, b) => dayGap(a.date, line.date) - dayGap(b.date, line.date));
    const hit = near[0];
    if (!hit) continue;
    claimed.add(hit.id);
    hints.push({ line, row: hit, delta: amount - hit.amount });
  }

  const statementTotal = pairs.reduce((s, p) => s + p.amount, D.ZERO);
  const ledgerTotal =
    matched.reduce((s, m) => s + m.txAmount, D.ZERO) +
    mismatched.reduce((s, m) => s + m.txAmount, D.ZERO) +
    extra.reduce((s, e) => s + e.amount, D.ZERO);

  return {
    card,
    from: opts.from,
    to: opts.to,
    matched,
    missing,
    extra,
    mismatched,
    hints,
    statementTotal,
    ledgerTotal,
    difference: statementTotal - ledgerTotal,
  };
}

/** Plain-text report, for the CLI and for pasting back into a conversation. In the ledger's language. */
export function formatReconcile(r: ReconcileResult): string {
  const m = (d: D.Dec) => D.format(d, 0).padStart(10);
  const amt = (s: string) => m(D.parse(s.replace(/[, ]/g, '')));
  const out: string[] = [];
  out.push(`\n${r.card}   ${r.from} → ${r.to}`);
  out.push('─'.repeat(64));
  out.push(t('帳單合計 {statement}     帳本合計 {ledger}     差額 {difference}', { statement: m(r.statementTotal), ledger: m(r.ledgerTotal), difference: m(r.difference) }));
  out.push(
    t('對上 {matched} 筆 · 金額不符 {mismatched} 筆 · 帳本漏記 {missing} 筆 · 帳本多出 {extra} 筆', {
      matched: r.matched.length, mismatched: r.mismatched.length, missing: r.missing.length, extra: r.extra.length,
    }),
  );

  if (r.hints.length) {
    out.push('\n' + t('【可能是同一筆】日期相同但金額差很多 — 先查這些'));
    for (const h of r.hints)
      out.push(
        `  ${h.line.date}  ` + t('帳單 {statement}  帳本 {ledger} (#{id} {date})  差 {delta}', { statement: amt(h.line.amount), ledger: m(h.row.amount), id: h.row.id, date: h.row.date, delta: m(h.delta) }) + '\n' +
          '              ' + t('帳單：{text}', { text: h.line.description }) + '\n' +
          '              ' + t('帳本：{category} {comment}', { category: h.row.category ?? '', comment: h.row.comment ?? '' }),
      );
  }
  if (r.missing.length) {
    out.push('\n' + t('【帳本漏記】帳單上有，帳本沒有 — 需要補記'));
    for (const l of r.missing) out.push(`  ${l.date}  ${amt(l.amount)}  ${l.description}`);
  }
  if (r.mismatched.length) {
    out.push('\n' + t('【金額不符】對到了但數字不一樣 — 可能是分期、外幣結匯或打錯'));
    for (const x of r.mismatched)
      out.push(
        `  ${x.line.date}  ` + t('帳單 {statement}  帳本 {ledger} (#{id} {date})  差 {delta}', { statement: amt(x.line.amount), ledger: m(x.txAmount), id: x.txId, date: x.txDate, delta: m(x.delta) }) + `  ${x.line.description}`,
      );
  }
  if (r.extra.length) {
    out.push('\n' + t('【帳本多出】帳本有，帳單沒有 — 記錯卡、日期跨期、或重複記'));
    for (const e of r.extra)
      out.push(`  ${e.date}  ${m(e.amount)}  #${e.id}  ${e.category ?? ''} ${e.comment ?? ''}`);
  }
  if (r.matched.length) {
    const drifted = r.matched.filter((x) => x.dayGap > 0);
    if (drifted.length) out.push('\n' + tn('（另有 {n} 筆金額相符但日期差 1–{days} 天，屬正常）', drifted.length, { days: Math.max(...drifted.map((d) => d.dayGap)) }));
  }
  return out.join('\n');
}


/**
 * Reconcile an instalment statement.
 *
 * A 0% instalment statement cannot be matched line by line: the statement bills
 * one instalment of each plan, while the ledger records the whole purchase once
 * on the day it happened. A statement with eleven instalment lines matches
 * eleven ledger purchases spread over six months -- the line
 * matcher would call every one of them a mismatch.
 *
 * What does line up, exactly, is different and stronger:
 *
 *   1. each plan's original amount is a purchase in the ledger
 *   2. the plans' unbilled principal equals the card's ledger balance
 *   3. this period's instalments add up to the amount due
 *
 * (2) is the real check. It says every purchase was recorded and every payment
 * was recorded, in one number, without caring how the bank chose to spread them.
 */
export interface InstalmentPlan {
  /** 授權日 -- the original purchase. */
  purchaseDate: string;
  original: string;
  remainingPeriods: number;
  /** 未到期金額 -- principal not yet billed. */
  outstanding: string;
  rate?: string;
}

export interface InstalmentResult {
  card: string;
  /** Plans paired with the ledger purchase that created them. */
  matched: Array<{ plan: InstalmentPlan; txId: number; txDate: string; comment: string | null; dayGap: number }>;
  /** A plan with no purchase behind it -- the ledger is missing the original. */
  unbacked: InstalmentPlan[];
  /** A ledger purchase in the window with no plan and no instalment line. */
  unexplained: Array<{ id: number; date: string; amount: D.Dec; comment: string | null }>;
  planOutstanding: D.Dec;
  statedOutstanding: D.Dec | null;
  ledgerBalance: D.Dec;
  /** planOutstanding - ledgerBalance. Zero means everything reconciles. */
  difference: D.Dec;
  instalmentTotal: D.Dec | null;
  statementTotal: D.Dec | null;
}

export function reconcileInstalments(
  db: DB,
  opts: {
    accountId: number;
    plans: InstalmentPlan[];
    /** 未到期總額 as printed, when the statement gives it. */
    statedOutstanding?: string;
    /** 本期各期款, for the arithmetic cross-check. */
    instalments?: string[];
    /** 本期應繳總金額. */
    statementTotal?: string;
    slack?: number;
  },
): InstalmentResult {
  const slack = opts.slack ?? 5;
  const card =
    (db.prepare('SELECT name FROM accounts WHERE id = ?').get(opts.accountId) as { name: string } | undefined)?.name ??
    `#${opts.accountId}`;

  const rows = (
    db
      .prepare(
        `SELECT t.id, t.date, t.amount, t.comment
           FROM transactions t
          WHERE t.account_id = ? AND t.bill_id IS NULL AND t.type = 'expense'
          ORDER BY t.date, t.id`,
      )
      .all(opts.accountId) as Array<{ id: number; date: string; amount: number; comment: string | null }>
  ).map((r) => ({ id: r.id, date: r.date, amount: -D.fromMinor(r.amount), comment: r.comment }));

  const used = new Set<number>();
  const matched: InstalmentResult['matched'] = [];
  const unbacked: InstalmentPlan[] = [];
  for (const p of opts.plans) {
    const want = D.parse(p.original.replace(/[, ]/g, ''));
    const hit = rows
      .filter((r) => !used.has(r.id) && r.amount === want && dayGap(r.date, p.purchaseDate) <= slack)
      .sort((a, b) => dayGap(a.date, p.purchaseDate) - dayGap(b.date, p.purchaseDate))[0];
    if (!hit) {
      unbacked.push(p);
      continue;
    }
    used.add(hit.id);
    matched.push({
      plan: p,
      txId: hit.id,
      txDate: hit.date,
      comment: hit.comment,
      dayGap: dayGap(hit.date, p.purchaseDate),
    });
  }

  // Only purchases inside the span the plans cover can be judged; older ones
  // belong to plans that have already finished and are no longer printed.
  const from = opts.plans.map((p) => p.purchaseDate).sort()[0] ?? '9999';
  const unexplained = rows.filter((r) => !used.has(r.id) && r.date >= from);

  const planOutstanding = opts.plans.reduce((s, p) => s + D.parse(p.outstanding.replace(/[, ]/g, '')), D.ZERO);

  const bal = db
    .prepare(
      `SELECT a.initial_balance
              + COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END)
                            FROM transactions t WHERE t.account_id = a.id AND t.bill_id IS NULL), 0)
              + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                           WHERE t.to_account_id = a.id AND t.bill_id IS NULL), 0) AS minor
         FROM accounts a WHERE a.id = ?`,
    )
    .get(opts.accountId) as { minor: number };
  // Owed is negative in the ledger; compare it the way the statement prints it.
  const ledgerBalance = -D.fromMinor(bal.minor);

  return {
    card,
    matched,
    unbacked,
    unexplained,
    planOutstanding,
    statedOutstanding: opts.statedOutstanding ? D.parse(opts.statedOutstanding.replace(/[, ]/g, '')) : null,
    ledgerBalance,
    difference: planOutstanding - ledgerBalance,
    instalmentTotal: opts.instalments
      ? opts.instalments.reduce((s, v) => s + D.parse(v.replace(/[, ]/g, '')), D.ZERO)
      : null,
    statementTotal: opts.statementTotal ? D.parse(opts.statementTotal.replace(/[, ]/g, '')) : null,
  };
}

/** Plain-text instalment report, for the CLI, in the ledger's language. */
export function formatInstalments(r: InstalmentResult): string {
  const m = (d: D.Dec) => D.format(d, 0).padStart(10);
  const amt = (s: string) => m(D.parse(s.replace(/[, ]/g, '')));
  const out: string[] = [];
  out.push(`\n${r.card}   ` + t('分期帳單對帳'));
  out.push('─'.repeat(70));
  out.push(t('分期未到期合計 {plans}     帳本餘額 {ledger}     差額 {difference}', { plans: m(r.planOutstanding), ledger: m(r.ledgerBalance), difference: m(r.difference) }));
  if (r.statedOutstanding !== null && r.statedOutstanding !== r.planOutstanding)
    out.push(t('⚠ 帳單印的未到期總額 {amount} 與各期加總不符', { amount: m(r.statedOutstanding) }));
  if (r.instalmentTotal !== null && r.statementTotal !== null)
    out.push(
      t('本期各期款加總 {instalments}     帳單應繳 {statement}', { instalments: m(r.instalmentTotal), statement: m(r.statementTotal) }) +
        (r.instalmentTotal === r.statementTotal ? '     ✓' : '     ' + t('⚠ 不符')),
    );
  out.push(t('分期方案 {matched} 筆對到原始消費 · 找不到原始消費 {unbacked} 筆 · 帳本多出 {extra} 筆', { matched: r.matched.length, unbacked: r.unbacked.length, extra: r.unexplained.length }));

  if (r.matched.length) {
    out.push('\n' + t('【已對上】'));
    for (const x of r.matched)
      out.push(
        `  ${x.plan.purchaseDate}  ${amt(x.plan.original)}  ` +
          t('剩 {n} 期  未到期 {amount}', { n: String(x.plan.remainingPeriods).padStart(2), amount: amt(x.plan.outstanding) }) +
          `  #${x.txId} ${x.comment ?? ''}`,
      );
  }
  if (r.unbacked.length) {
    out.push('\n' + t('【帳本漏記原始消費】帳單有分期方案，帳本找不到那筆消費'));
    for (const p of r.unbacked)
      out.push(`  ${p.purchaseDate}  ${amt(p.original)}  ` + t('剩 {n} 期', { n: p.remainingPeriods }));
  }
  if (r.unexplained.length) {
    out.push('\n' + t('【帳本多出】期間內的消費，帳單上沒有對應的分期方案（可能已繳完）'));
    for (const e of r.unexplained) out.push(`  ${e.date}  ${m(e.amount)}  #${e.id}  ${e.comment ?? ''}`);
  }
  return out.join('\n');
}
