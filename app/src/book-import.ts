/**
 * Importing a whole book from another program: QIF (Quicken, MS Money) and
 * GnuCash (XML or SQLite).
 *
 * The two parsers (`qif.ts`, `gnucash.ts`) turn a file into a `Book`: the
 * file's accounts, categories, securities and prices, and its transactions
 * already decomposed into Fenhao-shaped rows (income/expense with category
 * splits, transfers, trades inside an investment account). Everything after
 * that is shared and lives here:
 *
 *   defaultMapping  each source account onto a new or an existing account,
 *                   each source category onto an existing or a new category
 *   planBook        read-only: what would be written, what is a duplicate,
 *                   what is refused, and each account's resulting balance
 *   commitBook      one transaction, one `import_batches` row (kind 'qif' or
 *                   'gnucash'), a journal of everything it created, and the
 *                   reconciliation against the file
 *   undoBookBatch   removes the batch's rows and whatever it created that
 *                   nothing else uses
 *
 * The correctness story is the reconciliation. Each parser computes, from the
 * raw file and independently of the decomposition, what the file says every
 * account holds (QIF: the register totals; GnuCash: the sum of split
 * quantities). After the commit, for every account and every security held,
 *
 *   file balance = change in the ledger + rows skipped (listed, with reasons)
 *
 * and any difference is shown, never absorbed. Nothing in the file is dropped
 * without a line in the skipped list.
 *
 * Rules kept from the rest of the app: amounts are BigInt decimals (rule 1);
 * expense negative, income positive, transfer positive out of `account_id`
 * (rule 3); a buy is a transfer into the investment account plus a purchase
 * inside it (rule 7); written rows are `origin = 'app'` with a `uid` that names
 * the file's own id (`qif:` / `gnucash:`), which is how a re-import knows what
 * it already wrote.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { saveAccount, deleteAccount } from './accounts.js';
import { APP_ID_BASE, createCategory, payeeIdFor } from './entry.js';
import { removeRows } from './entry-group.js';
import { duplicatePool, takeDuplicate } from './csv-import.js';
import { cashBalances, shareCounts } from './networth.js';
import { baseCurrency } from './base-currency.js';
import { postingCategory, type Role } from './roles.js';
import { N_, t } from './i18n/index.js';

export type BookFormat = 'qif' | 'gnucash';
export type TradeType = 'buy' | 'sell' | 'dividend' | 'add_shares' | 'remove_shares';
export type TextEncoding = 'auto' | 'utf-8' | 'big5' | 'windows-1252';

/** Upload cap for QIF and GnuCash files (see SECURITY.md: a GnuCash SQLite book is not compressed). */
export const MAX_BOOK_BYTES = 64 * 1024 * 1024;
/** What a gzip-compressed GnuCash XML may expand to before it is refused. */
export const MAX_BOOK_EXPANDED_BYTES = 256 * 1024 * 1024;

export interface SrcAccount {
  /** QIF transfer destination without a register in this file. */
  referencedOnly?: boolean;
  key: string;
  /** Proposed Fenhao name. */
  name: string;
  /** The file's own full name, for display. */
  path: string;
  /** The file's account type (Bank, CCard, Invst / BANK, CREDIT, STOCK...). */
  type: string;
  assetClass: string;
  /** Null when the file does not say (QIF): the ledger's base currency is proposed. */
  currency: string | null;
  deposit: boolean;
  /** A balance the file itself states (QIF `!Account` B line), shown next to the computed one. */
  stated: D.Dec | null;
}

export interface SrcCategory {
  key: string;
  path: string;
  /** Proposed Fenhao full name ("Parent:Child"), or '' for uncategorised. */
  proposed: string;
  income: boolean | null;
  /** A pseudo category the importer made (dividends, interest...), proposed from a category role. */
  role?: Role;
}

export interface SrcSecurity {
  key: string;
  name: string;
  symbol: string | null;
  /** Exchange or namespace (NASDAQ, NYSE, FUND...). */
  exchange: string | null;
  currency: string | null;
  fund: boolean;
}

export type Row =
  | { kind: 'cat'; account: string; amount: D.Dec; splits: Array<{ category: string | null; amount: D.Dec; memo: string | null }> }
  | { kind: 'transfer'; from: string; to: string; amount: D.Dec; toAmount: D.Dec; memo: string | null }
  | {
      kind: 'trade';
      account: string;
      security: string;
      type: TradeType;
      quantity: D.Dec;
      price: D.Dec;
      commission: D.Dec;
      /** Signed effect on the account's cash (a buy is negative). */
      amount: D.Dec;
      category: string | null;
    }
  | { kind: 'opening'; account: string; amount: D.Dec };

export interface SrcEntry {
  /** Where to find it in the file ("Checking, line 120"). */
  ref: string;
  /** Stable id from the file, so a re-import can recognise it. */
  uid: string;
  date: string;
  payee: string | null;
  memo: string | null;
  rows: Row[];
  /** Rows belong together like a buy and its funding: deleting one deletes all (pair_id). */
  pair: boolean;
}

export interface Effect {
  account: string;
  cash: D.Dec;
  security?: string;
  shares?: D.Dec;
}

export interface SkippedEntry {
  ref: string;
  date: string | null;
  reason: string;
  /** What the skipped record does to balances in the file (empty when nothing). */
  effects: Effect[];
  /** Securities whose share count this record changes by an amount that cannot be known. */
  unknownShares?: Array<{ account: string; security: string }>;
}

export interface Expected {
  cash: D.Dec;
  shares: Map<string, D.Dec>;
  unknownShares: Set<string>;
}

export interface Book {
  format: BookFormat;
  accounts: SrcAccount[];
  categories: SrcCategory[];
  securities: SrcSecurity[];
  prices: Array<{ security: string; date: string; price: D.Dec }>;
  fx: Array<{ date: string; base: string; quote: string; rate: D.Dec }>;
  entries: SrcEntry[];
  skipped: SkippedEntry[];
  /** Things worth saying that are not skipped money (classes ignored, memorized transactions...). */
  notes: string[];
  /** Per source account, what the file says it holds, computed from the raw file. */
  expected: Map<string, Expected>;
  detected: { encoding?: string; dateFormat?: string; dateAmbiguous?: boolean; decimal?: string };
}

// ---------------------------------------------------------------------------
// Shared parsing helpers

/**
 * Bytes -> text. `auto`: strict UTF-8 (BOM stripped), else strict Big5, else
 * Windows-1252, which decodes any byte. A Latin-1 accent followed by a space is
 * not valid Big5, so Western files land on 1252 and Taiwanese ones on Big5.
 */
export function decodeText(bytes: Uint8Array, encoding: TextEncoding = 'auto'): { text: string; encoding: Exclude<TextEncoding, 'auto'> } {
  const strip = (s: string) => s.replace(/^﻿/, '');
  if (encoding !== 'auto') return { text: strip(new TextDecoder(encoding).decode(bytes)), encoding };
  for (const enc of ['utf-8', 'big5'] as const) {
    try {
      return { text: strip(new TextDecoder(enc, { fatal: true }).decode(bytes)), encoding: enc };
    } catch {
      // next
    }
  }
  return { text: strip(new TextDecoder('windows-1252').decode(bytes)), encoding: 'windows-1252' };
}

/** A rational "num/denom" (GnuCash) or a decimal, exactly when the denominator is a power of ten. */
export function parseRational(s: string): D.Dec {
  const v = s.trim();
  const m = /^(-?\d+)\/(\d+)$/.exec(v);
  if (!m) return D.parse(v);
  const num = BigInt(m[1]!);
  const den = BigInt(m[2]!);
  if (den === 0n) throw new Error(t('分母為 0：{value}', { value: v }));
  return D.div(num * 10n ** BigInt(D.SCALE), den * 10n ** BigInt(D.SCALE));
}

/** Decimal text without trailing zeros ("12.500000000" -> "12.5"). */
export function decText(d: D.Dec): string {
  const s = D.toString(d);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

const two = (d: D.Dec) => D.fromMinor(D.toMinor(d));

/** Effects of one row on cash and share counts. */
export function rowEffects(r: Row): Effect[] {
  switch (r.kind) {
    case 'cat':
    case 'opening':
      return [{ account: r.account, cash: r.amount }];
    case 'transfer':
      return [
        { account: r.from, cash: -r.amount },
        { account: r.to, cash: r.toAmount },
      ];
    case 'trade': {
      const sign = r.type === 'buy' || r.type === 'add_shares' ? 1n : r.type === 'sell' || r.type === 'remove_shares' ? -1n : 0n;
      return [{ account: r.account, cash: r.amount, security: r.security, shares: sign * r.quantity }];
    }
  }
}

/** Fenhao category full name from a path of names: two levels, deeper ones joined into the second. */
export function categoryName(parts: string[], rootIfOne: string): string {
  const clean = parts.map((p) => p.replace(/:/g, '-').trim()).filter(Boolean);
  if (!clean.length) return '';
  if (clean.length === 1) return `${rootIfOne}:${clean[0]}`;
  return `${clean[0]}:${clean.slice(1).join(' / ')}`.slice(0, 60);
}

/**
 * The importer's own categories for investment actions, proposed from the roles that carry them.
 * `path` and `fallback` are translation keys (N_), translated by pseudoCategory().
 */
export const PSEUDO_CATEGORIES: Record<string, { path: string; role?: Role; fallback: string; income: boolean }> = {
  '@dividend': { path: N_('配息（投資帳戶）'), role: 'dividend', fallback: '', income: true },
  '@capgain': { path: N_('資本利得分配（投資帳戶）'), role: 'dividend', fallback: '', income: true },
  '@interest': { path: N_('利息（投資帳戶）'), role: 'bank_interest', fallback: '', income: true },
  '@rtrncap': { path: N_('資本返還（投資帳戶）'), fallback: N_('其他收入:資本返還'), income: true },
  '@fee': { path: N_('費用（投資帳戶）'), role: 'investment_fee', fallback: '', income: false },
};

export function pseudoCategory(key: string): SrcCategory {
  const p = PSEUDO_CATEGORIES[key]!;
  return { key, path: t(p.path), proposed: p.fallback ? t(p.fallback) : '', income: p.income, role: p.role };
}

// ---------------------------------------------------------------------------
// Mapping

export interface AccountChoice {
  /** 'new' or the id of an existing account. */
  target: 'new' | number;
  name: string;
  assetClass: string;
  currency: string;
}

export interface BookMapping {
  accounts: Record<string, AccountChoice>;
  /** Source category key -> Fenhao full name; '' = uncategorised. */
  categories: Record<string, string>;
  /** Write rows that look like ones already in an existing account (same date, amount, payee). */
  includePossibleDuplicates: boolean;
}

export function defaultMapping(db: DB, book: Book): BookMapping {
  const base = baseCurrency(db);
  const existing = db.prepare('SELECT id, name, currency FROM accounts').all() as Array<{ id: number; name: string; currency: string }>;
  const byName = new Map(existing.map((a) => [a.name, a]));
  const taken = new Set(existing.map((a) => a.name));
  const accounts: Record<string, AccountChoice> = {};
  for (const a of book.accounts) {
    const currency = a.currency ?? base;
    const same = byName.get(a.name);
    if (same && same.currency === currency) {
      accounts[a.key] = { target: same.id, name: a.name, assetClass: a.assetClass, currency };
      continue;
    }
    let name = a.name.slice(0, 60);
    for (let i = 2; taken.has(name); i++) name = `${a.name.slice(0, 54)} (${i})`;
    taken.add(name);
    accounts[a.key] = { target: 'new', name, assetClass: a.assetClass, currency };
  }
  const categories: Record<string, string> = {};
  for (const c of book.categories) {
    if (c.role) {
      categories[c.key] = postingCategory(db, c.role)?.fullName ?? c.proposed;
      continue;
    }
    categories[c.key] = c.proposed;
  }
  return { accounts, categories, includePossibleDuplicates: false };
}

/** Read a mapping posted by the preview form over a base mapping. */
export function mappingFromForm(book: Book, form: URLSearchParams, base: BookMapping): BookMapping {
  const out: BookMapping = {
    accounts: { ...base.accounts },
    categories: { ...base.categories },
    includePossibleDuplicates: form.has('m') ? form.get('includePossibleDuplicates') === '1' : base.includePossibleDuplicates,
  };
  book.accounts.forEach((a, i) => {
    const cur = out.accounts[a.key];
    if (!cur) return;
    const t = form.get(`a${i}_target`);
    out.accounts[a.key] = {
      target: t === null ? cur.target : t === 'new' ? 'new' : Number(t) || 'new',
      name: (form.get(`a${i}_name`) ?? cur.name).trim(),
      assetClass: form.get(`a${i}_class`) ?? cur.assetClass,
      currency: form.get(`a${i}_currency`) ?? cur.currency,
    };
  });
  book.categories.forEach((c, i) => {
    const v = form.get(`c${i}`);
    if (v !== null) out.categories[c.key] = v.trim().replace(/\s*[:：]\s*/g, ':');
  });
  return out;
}

// ---------------------------------------------------------------------------
// Planning

export interface PlannedAccount {
  src: SrcAccount;
  choice: AccountChoice;
  existing: { id: number; name: string; currency: string; asset_class: string } | null;
  error: string | null;
  /** Cash balance now (0 for a new account). */
  before: D.Dec;
  /** Cash change the importable rows make. */
  change: D.Dec;
  /** What the file says the account holds. */
  file: D.Dec;
}

export interface PlannedCategory {
  src: SrcCategory;
  target: string;
  existingId: number | null;
  create: boolean;
  error: string | null;
  uses: number;
}

export interface PlannedSecurity {
  src: SrcSecurity;
  existingId: number | null;
  existingName: string | null;
}

export interface PlannedEntry {
  entry: SrcEntry;
  status: 'new' | 'duplicate' | 'possible-duplicate';
  duplicateOf: number | null;
}

export interface BookPlan {
  book: Book;
  mapping: BookMapping;
  accounts: PlannedAccount[];
  categories: PlannedCategory[];
  securities: PlannedSecurity[];
  entries: PlannedEntry[];
  /** Anything that blocks the commit. */
  errors: string[];
  counts: { entries: number; write: number; duplicates: number; possible: number; skipped: number; rows: number };
}

function categoryOk(name: string): string | null {
  if (!name) return null;
  const parts = name.split(':');
  if (parts.length !== 2 || parts.some((p) => !p.trim())) return t('分類「{name}」要剛好兩層（例如「飲食:餐廳」）', { name });
  if (name.length > 60) return t('分類「{name}」太長', { name });
  return null;
}

export function planBook(db: DB, book: Book, mapping: BookMapping): BookPlan {
  const errors: string[] = [];
  const balances = cashBalances(db);
  const classes = new Set((db.prepare('SELECT code FROM asset_classes').all() as Array<{ code: string }>).map((r) => r.code));
  const existingAcc = new Map(
    (db.prepare('SELECT id, name, currency, asset_class FROM accounts').all() as Array<{ id: number; name: string; currency: string; asset_class: string }>).map(
      (a) => [a.id, a],
    ),
  );
  const names = new Map([...existingAcc.values()].map((a) => [a.name, a.id]));
  const newNames = new Set<string>();
  const accounts: PlannedAccount[] = book.accounts.map((src) => {
    const choice = mapping.accounts[src.key]!;
    let error: string | null = null;
    let existing: PlannedAccount['existing'] = null;
    if (choice.target === 'new') {
      const n = choice.name.trim();
      if (!n) error = t('請填帳戶名稱');
      else if (n.length > 60) error = t('帳戶名稱太長');
      else if (names.has(n)) error = t('已經有一個叫「{name}」的帳戶（要併入它就選它）', { name: n });
      else if (newNames.has(n)) error = t('「{name}」重複了', { name: n });
      newNames.add(n);
      if (!classes.has(choice.assetClass)) error = t('資產類別不正確');
      if (!/^[A-Z]{3}$/.test(choice.currency)) error = t('幣別必須是三個大寫字母');
    } else {
      existing = existingAcc.get(choice.target) ?? null;
      if (!existing) error = t('找不到要併入的帳戶');
      else if (src.currency && existing.currency !== src.currency)
        error = t('檔案裡是 {file}，「{name}」是 {currency}：幣別不同不能併入', { file: src.currency, name: existing.name, currency: existing.currency });
    }
    if (error) errors.push(t('{where}：{error}', { where: src.path, error }));
    return {
      src,
      choice,
      existing,
      error,
      before: existing ? (balances.get(existing.id) ?? D.ZERO) : D.ZERO,
      change: D.ZERO,
      file: book.expected.get(src.key)?.cash ?? D.ZERO,
    };
  });
  const accByKey = new Map(accounts.map((a) => [a.src.key, a]));

  const catIds = new Map(
    (db.prepare('SELECT id, full_name FROM categories').all() as Array<{ id: number; full_name: string }>).map((c) => [c.full_name, c.id]),
  );
  const uses = new Map<string, number>();
  for (const e of book.entries)
    for (const r of e.rows) {
      if (r.kind === 'cat') for (const s of r.splits) if (s.category) uses.set(s.category, (uses.get(s.category) ?? 0) + 1);
      if (r.kind === 'trade' && r.category) uses.set(r.category, (uses.get(r.category) ?? 0) + 1);
    }
  const categories: PlannedCategory[] = book.categories.map((src) => {
    const target = mapping.categories[src.key] ?? '';
    const existingId = target ? (catIds.get(target) ?? null) : null;
    const error = existingId === null ? categoryOk(target) : null;
    if (error) errors.push(error);
    return { src, target, existingId, create: !!target && existingId === null, error, uses: uses.get(src.key) ?? 0 };
  });

  const securities = book.securities.map((src) => {
    const hit = findSecurity(db, src);
    return { src, existingId: hit?.id ?? null, existingName: hit?.name ?? null };
  });

  // Duplicates: rows this importer wrote before (uid), and, on accounts that
  // already existed, rows that look the same as one already there.
  const uidSeen = new Set(
    (db.prepare("SELECT uid FROM transactions WHERE uid LIKE 'qif:%' OR uid LIKE 'gnucash:%'").all() as Array<{ uid: string }>).map((r) => r.uid),
  );
  // Opening balances that became a new account's initial balance have no row to carry their uid.
  for (const b of db.prepare("SELECT mapping FROM import_batches WHERE kind IN ('qif', 'gnucash') AND undone_at IS NULL").all() as Array<{ mapping: string | null }>)
    for (const u of (b.mapping ? (JSON.parse(b.mapping) as Partial<BookJournal>).absorbed : undefined) ?? []) uidSeen.add(u);
  const dates = book.entries.map((e) => e.date).sort();
  const pools = new Map<number, ReturnType<typeof duplicatePool>>();
  const pool = (id: number) => {
    if (!pools.has(id)) pools.set(id, duplicatePool(db, id, dates[0] ?? '0000-00-00', dates.at(-1) ?? '9999-99-99'));
    return pools.get(id)!;
  };
  const entries: PlannedEntry[] = book.entries.map((entry) => {
    if (entry.rows.some((_, i) => uidSeen.has(`${entry.uid}#${i}`))) return { entry, status: 'duplicate', duplicateOf: null };
    const lead = entry.rows[0];
    if (lead) {
      const eff = rowEffects(lead)[0]!;
      const acc = accByKey.get(eff.account);
      if (acc?.existing && lead.kind !== 'opening') {
        const hit = takeDuplicate(pool(acc.existing.id), entry.date, D.toMinor(eff.cash), entry.payee);
        if (hit !== null) return { entry, status: 'possible-duplicate', duplicateOf: hit };
      }
    }
    return { entry, status: 'new', duplicateOf: null };
  });

  const openings = new Map((db.prepare('SELECT id, initial_balance FROM accounts').all() as Array<{ id: number; initial_balance: number }>).map(a => [a.id, a.initial_balance]));
  const accepted = entries.filter(p => p.status === 'new' || (p.status === 'possible-duplicate' && mapping.includePossibleDuplicates));
  // A known absorbed opening permits incremental exports. Match the saved amount
  // as well: a later manual edit must not silently acquire imported provenance.
  const knownOpenings = new Set<number>();
  for (const b of db.prepare("SELECT mapping FROM import_batches WHERE kind IN ('qif', 'gnucash') AND undone_at IS NULL").all() as Array<{ mapping: string | null }>) {
    const journal = b.mapping ? JSON.parse(b.mapping) as Partial<BookJournal> : null;
    if (journal?.absorbed?.length) for (const [id, amount] of journal.openingBalances ?? [])
      if (openings.get(id) === amount) knownOpenings.add(id);
  }
  for (const entry of book.entries) entry.rows.forEach((row, i) => {
    if (row.kind !== 'opening' || !uidSeen.has(`${entry.uid}#${i}`)) return;
    const id = accByKey.get(row.account)?.existing?.id;
    if (id !== undefined && BigInt(openings.get(id) ?? 0) === D.toMinor(row.amount)) knownOpenings.add(id);
  });
  const conflicts = new Set<number>();
  const late = new Set<string>();
  for (const p of accepted) for (const row of p.entry.rows) for (const effect of rowEffects(row)) {
    const target = accByKey.get(effect.account);
    if (!target) continue;
    if (target.existing && !target.src.referencedOnly &&
        (row.kind === 'opening' || (openings.get(target.existing.id) !== 0 && !knownOpenings.has(target.existing.id))) &&
        !conflicts.has(target.existing.id)) {
      conflicts.add(target.existing.id);
      errors.push(t('帳戶「{name}」的期初可能重複，請改在空帳本匯入核對', { name: target.existing.name }));
    }
    if (row.kind === 'opening' && !late.has(effect.account) && accepted.some(other => other.entry.date < p.entry.date && other.entry.rows.some(r => r.kind !== 'opening' && rowEffects(r).some(e => e.account === effect.account)))) {
      late.add(effect.account);
      errors.push(t('帳戶「{name}」的期初餘額晚於帳戶交易，不能當成收支匯入', { name: target.src.name }));
    }
  }
  const writes = (p: PlannedEntry) => p.status === 'new' || (p.status === 'possible-duplicate' && mapping.includePossibleDuplicates);
  let rows = 0;
  for (const p of entries) {
    if (!writes(p)) continue;
    rows += p.entry.rows.length;
    for (const r of p.entry.rows) for (const e of rowEffects(r)) {
      const a = accByKey.get(e.account);
      if (a) a.change += e.cash;
    }
  }
  return {
    book,
    mapping,
    accounts,
    categories,
    securities,
    entries,
    errors,
    counts: {
      entries: entries.length,
      write: entries.filter(writes).length,
      duplicates: entries.filter((p) => p.status === 'duplicate').length,
      possible: entries.filter((p) => p.status === 'possible-duplicate').length,
      skipped: book.skipped.length,
      rows,
    },
  };
}

function findSecurity(db: DB, s: SrcSecurity): { id: number; name: string } | undefined {
  if (s.symbol) {
    const hit = db
      .prepare('SELECT id, name FROM securities WHERE UPPER(quote_symbol) = UPPER(?) AND (? IS NULL OR currency = ?) ORDER BY id LIMIT 1')
      .get(s.symbol, s.currency, s.currency) as { id: number; name: string } | undefined;
    if (hit) return hit;
  }
  return db.prepare('SELECT id, name FROM securities WHERE name = ? ORDER BY id LIMIT 1').get(s.name) as { id: number; name: string } | undefined;
}

// ---------------------------------------------------------------------------
// Commit

export interface ReconLine {
  account: string;
  currency: string;
  /** Empty for the cash line; the security's name for a share line. */
  security: string;
  file: string;
  ledger: string;
  skipped: string;
  diff: string;
  ok: boolean;
  /** Why this line cannot be checked (a stock split the file does not quantify). */
  unchecked: string | null;
  /** A balance the file states for the account, when it states one. */
  stated: string | null;
}

export interface BookJournal {
  format: BookFormat;
  accounts: number[];
  categories: number[];
  payees: number[];
  securities: number[];
  currencies: string[];
  prices: Array<[number, string]>;
  fx: Array<[string, string, string]>;
  /** uids of opening balances written into a new account's initial balance (no row carries them). */
  absorbed: string[];
  openingBalances?: Array<[number, number]>;
  reconciliation: ReconLine[];
  skipped: Array<{ ref: string; reason: string }>;
  counts: BookPlan['counts'];
}

export interface BookCommitResult {
  ok: boolean;
  error?: string;
  batchId?: number;
  written?: number;
  reconciliation?: ReconLine[];
}

const US_EXCHANGES = new Set(['NASDAQ', 'NYSE', 'AMEX', 'ARCA', 'NYSEARCA', 'BATS', 'NYSE MKT']);

/** Write the plan as one import batch. All or nothing. */
export function commitBook(db: DB, plan: BookPlan, opts: { fileName?: string | null } = {}): BookCommitResult {
  if (plan.errors.length) return { ok: false, error: plan.errors[0] };
  let writes = plan.entries.filter((p) => p.status === 'new' || (p.status === 'possible-duplicate' && plan.mapping.includePossibleDuplicates));
  if (!writes.length) return { ok: false, error: t('沒有可以匯入的交易（全部是重複或略過的）') };
  const ids = (sql: string) => new Set((db.prepare(sql).all() as Array<{ id: number | string }>).map((r) => r.id));
  let batchId = 0;
  let written = 0;
  let recon: ReconLine[] = [];
  try {
    db.transaction(() => {
      plan = planBook(db, plan.book, plan.mapping);
      if (plan.errors.length) throw new Error(plan.errors[0]);
      writes = plan.entries.filter(p => p.status === 'new' || (p.status === 'possible-duplicate' && plan.mapping.includePossibleDuplicates));
      if (!writes.length) throw new Error(t('沒有可以匯入的交易（全部是重複或略過的）'));
      const before = {
        accounts: ids('SELECT id FROM accounts'),
        categories: ids('SELECT id FROM categories'),
        payees: ids('SELECT id FROM payees'),
        securities: ids('SELECT id FROM securities'),
        currencies: ids('SELECT code AS id FROM currencies'),
      };
      const cashBefore = cashBalances(db);
      const sharesBefore = shareCounts(db);
      batchId = Number(
        db
          .prepare(`INSERT INTO import_batches (created_at, kind, account_id, file_name, profile, rows, mapping) VALUES (?, ?, NULL, ?, NULL, 0, NULL)`)
          .run(new Date().toISOString(), plan.book.format, opts.fileName ?? null).lastInsertRowid,
      );

      // Currencies the ledger does not know yet.
      const addCcy = db.prepare("INSERT INTO currencies (code, name, minor_units) VALUES (?, ?, 2) ON CONFLICT(code) DO NOTHING");
      for (const c of new Set([...plan.accounts.map((a) => a.choice.currency), ...plan.securities.map((s) => s.src.currency).filter((x): x is string => !!x)]))
        addCcy.run(c, c);

      // Accounts.
      const accId = new Map<string, number>();
      const created = new Set<number>();
      for (const a of plan.accounts) {
        if (a.existing) {
          accId.set(a.src.key, a.existing.id);
          continue;
        }
        const r = saveAccount(db, {
          name: a.choice.name,
          currency: a.choice.currency,
          assetClass: a.choice.assetClass,
          deposit: a.choice.assetClass === 'cash' ? a.src.deposit : undefined,
          comment: t('{format} 匯入：{path}', { format: plan.book.format === 'qif' ? 'QIF' : 'GnuCash', path: a.src.path }).slice(0, 200),
        });
        if (!r.ok || !r.id) throw new Error(t('帳戶「{name}」：{error}', { name: a.choice.name, error: r.error ?? t('建立失敗') }));
        accId.set(a.src.key, r.id);
        created.add(r.id);
      }
      const currencyOf = new Map(plan.accounts.map((a) => [a.src.key, a.existing?.currency ?? a.choice.currency]));

      // Categories.
      const catId = new Map<string, number | null>();
      const byFull = (n: string) => (db.prepare('SELECT id FROM categories WHERE full_name = ?').get(n) as { id: number } | undefined)?.id ?? null;
      for (const c of plan.categories) {
        if (!c.target) {
          catId.set(c.src.key, null);
          continue;
        }
        let id = c.existingId ?? byFull(c.target);
        if (id === null) {
          const r = createCategory(db, c.target);
          if (!r.ok || !r.id) throw new Error(t('分類「{name}」：{error}', { name: c.target, error: r.error ?? t('建立失敗') }));
          id = r.id;
        }
        catId.set(c.src.key, id);
      }
      const cat = (key: string | null) => (key ? (catId.get(key) ?? null) : null);

      // Securities.
      const secId = new Map<string, number>();
      const insSec = db.prepare(
        `INSERT INTO securities (name, asset_class, currency, quote_symbol, quote_source, auto_quote, note) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const holderCurrency = new Map<string, string>();
      for (const e of plan.book.entries)
        for (const r of e.rows) if (r.kind === 'trade' && !holderCurrency.has(r.security)) holderCurrency.set(r.security, currencyOf.get(r.account) ?? baseCurrency(db));
      for (const s of plan.securities) {
        if (s.existingId !== null) {
          secId.set(s.src.key, s.existingId);
          continue;
        }
        const us = !!s.src.symbol && US_EXCHANGES.has((s.src.exchange ?? '').toUpperCase());
        const currency = s.src.currency ?? holderCurrency.get(s.src.key) ?? baseCurrency(db);
        addCcy.run(currency, currency);
        const r = insSec.run(
          s.src.name.slice(0, 120),
          s.src.fund ? 'fund' : 'equity',
          currency,
          s.src.symbol,
          us ? 'yahoo' : 'manual',
          us ? 1 : 0,
          t('{format} 匯入', { format: plan.book.format === 'qif' ? 'QIF' : 'GnuCash' }) + (s.src.exchange ? t('（{exchange}）', { exchange: s.src.exchange }) : ''),
        );
        secId.set(s.src.key, Number(r.lastInsertRowid));
      }

      // Entries.
      let nextId = Math.max(APP_ID_BASE, (db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM transactions').get() as { m: number }).m + 1);
      const insTx = db.prepare(
        `INSERT INTO transactions (id, uid, date, type, amount, transfer_amount, comment, account_id, state, to_account_id, to_state,
                                   payee_id, bill_id, origin, adopted, pair_id, import_batch)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'uncleared', ?, ?, ?, NULL, 'app', 0, NULL, ?)`,
      );
      const insSplit = db.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, ?)');
      const insTrade = db.prepare(
        'INSERT INTO trades (transaction_id, security_id, type, quantity, price, commission, dividend) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const setPair = db.prepare('UPDATE transactions SET pair_id = ? WHERE id = ?');
      const addOpening = db.prepare('UPDATE accounts SET initial_balance = initial_balance + ? WHERE id = ?');
      // An opening balance becomes the new account's initial balance when nothing in it is older.
      const firstDate = new Map<string, string>();
      for (const p of writes)
        for (const r of p.entry.rows)
          for (const e of rowEffects(r)) if (r.kind !== 'opening' && (!firstDate.has(e.account) || p.entry.date < firstDate.get(e.account)!)) firstDate.set(e.account, p.entry.date);
      const minor = (d: D.Dec) => Number(D.toMinor(d));
      const absorbed: string[] = [];
      for (const p of writes) {
        const e = p.entry;
        const payee = payeeIdFor(db, e.payee);
        const rowIds: number[] = [];
        let tradeId: number | null = null;
        e.rows.forEach((r, i) => {
          const uid = `${e.uid}#${i}`;
          if (r.kind === 'opening') {
            const id = accId.get(r.account)!;
            const first = firstDate.get(r.account);
            if (created.has(id) && (!first || e.date <= first)) {
              addOpening.run(minor(r.amount), id);
              absorbed.push(uid);
              return;
            }
            throw new Error(t('期初餘額晚於帳戶交易，不能當成收支匯入'));
          }
          const txId = nextId++;
          rowIds.push(txId);
          if (r.kind === 'cat') {
            const id = accId.get(r.account)!;
            insTx.run(txId, uid, e.date, r.amount < 0n ? 'expense' : 'income', minor(r.amount), null, e.memo, id, null, null, payee, batchId);
            const real = r.splits.filter((s) => s.category || s.memo || r.splits.length > 1);
            for (const s of real) insSplit.run(txId, cat(s.category), minor(s.amount), s.memo);
          } else if (r.kind === 'transfer') {
            insTx.run(txId, uid, e.date, 'transfer', minor(r.amount), minor(r.toAmount), r.memo ?? e.memo, accId.get(r.from)!, accId.get(r.to)!, 'uncleared', payee, batchId);
          } else {
            const id = accId.get(r.account)!;
            const type = r.type === 'buy' || r.type === 'remove_shares' ? 'expense' : 'income';
            insTx.run(txId, uid, e.date, type, minor(r.amount), null, e.memo, id, null, null, payee, batchId);
            const c = cat(r.category);
            if (c !== null && r.type === 'dividend') insSplit.run(txId, c, minor(r.amount), null);
            insTrade.run(
              txId,
              secId.get(r.security)!,
              r.type,
              decText(r.quantity),
              decText(r.price),
              decText(r.commission),
              r.type === 'dividend' ? decText(r.amount) : null,
            );
            if (tradeId === null) tradeId = txId;
          }
        });
        if (e.pair && rowIds.length > 1) {
          const pid = tradeId ?? rowIds[0]!;
          for (const id of rowIds) setPair.run(pid, id);
        }
        written += rowIds.length;
      }

      // Prices and FX: never over a price already there.
      const prices: Array<[number, string]> = [];
      const insPrice = db.prepare(
        `INSERT OR IGNORE INTO security_prices (security_id, date, price, source, note) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const p of plan.book.prices) {
        const sid = secId.get(p.security);
        if (sid === undefined || p.price <= 0n) continue;
        if (insPrice.run(sid, p.date, decText(p.price), plan.book.format, t('{file} 的價格', { file: opts.fileName ?? plan.book.format })).changes) prices.push([sid, p.date]);
      }
      const fx: Array<[string, string, string]> = [];
      const insFx = db.prepare('INSERT OR IGNORE INTO fx_rates (date, base, quote, rate, source) VALUES (?, ?, ?, ?, ?)');
      for (const r of plan.book.fx) {
        addCcy.run(r.base, r.base);
        addCcy.run(r.quote, r.quote);
        if (insFx.run(r.date, r.base, r.quote, decText(r.rate), plan.book.format).changes) fx.push([r.date, r.base, r.quote]);
      }

      // Reconciliation against the file.
      recon = reconcile(db, plan, accId, secId, cashBefore, sharesBefore, writes);

      const after = (sql: string, was: Set<number | string>) => [...ids(sql)].filter((x) => !was.has(x));
      const journal: BookJournal = {
        format: plan.book.format,
        accounts: after('SELECT id FROM accounts', before.accounts) as number[],
        categories: after('SELECT id FROM categories', before.categories) as number[],
        payees: after('SELECT id FROM payees', before.payees) as number[],
        securities: after('SELECT id FROM securities', before.securities) as number[],
        currencies: after('SELECT code AS id FROM currencies', before.currencies) as string[],
        prices,
        fx,
        absorbed,
        openingBalances: [...created].map(id => [id, (db.prepare('SELECT initial_balance FROM accounts WHERE id = ?').get(id) as { initial_balance: number }).initial_balance]),
        reconciliation: recon,
        skipped: [
          ...plan.book.skipped.map((s) => ({ ref: s.ref, reason: s.reason })),
          ...plan.entries
            .filter((p) => !writes.includes(p))
            .map((p) => ({ ref: p.entry.ref, reason: p.status === 'duplicate' ? t('已經匯入過（同一筆）') : t('帳本裡已有相同的一筆（#{id}）', { id: String(p.duplicateOf) }) })),
        ].slice(0, 2000),
        counts: plan.counts,
      };
      db.prepare('UPDATE import_batches SET rows = ?, mapping = ? WHERE id = ?').run(written, JSON.stringify(journal), batchId);
    })();
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, batchId, written, reconciliation: recon };
}

/**
 * File balance against the ledger's change, per account (cash) and per
 * security held (shares). Several source accounts merged into one ledger
 * account are compared as one.
 */
function reconcile(
  db: DB,
  plan: BookPlan,
  accId: Map<string, number>,
  secId: Map<string, number>,
  cashBefore: Map<number, D.Dec>,
  sharesBefore: Map<number, Map<number, D.Dec>>,
  writes: PlannedEntry[],
): ReconLine[] {
  const cashAfter = cashBalances(db);
  const sharesAfter = shareCounts(db);
  const acc = db.prepare('SELECT name, currency FROM accounts WHERE id = ?');
  const secName = db.prepare('SELECT name FROM securities WHERE id = ?');
  type Agg = { file: D.Dec; skipped: D.Dec; stated: D.Dec | null; shares: Map<number, { file: D.Dec; skipped: D.Dec; unknown: boolean }> };
  const by = new Map<number, Agg>();
  const agg = (id: number): Agg => {
    if (!by.has(id)) by.set(id, { file: D.ZERO, skipped: D.ZERO, stated: null, shares: new Map() });
    return by.get(id)!;
  };
  const share = (a: Agg, sid: number) => {
    if (!a.shares.has(sid)) a.shares.set(sid, { file: D.ZERO, skipped: D.ZERO, unknown: false });
    return a.shares.get(sid)!;
  };
  for (const a of plan.accounts) {
    const id = accId.get(a.src.key)!;
    const g = agg(id);
    const exp = plan.book.expected.get(a.src.key);
    if (exp) {
      g.file += exp.cash;
      for (const [k, q] of exp.shares) {
        const sid = secId.get(k);
        if (sid !== undefined) share(g, sid).file += q;
      }
      for (const k of exp.unknownShares) {
        const sid = secId.get(k);
        if (sid !== undefined) share(g, sid).unknown = true;
      }
    }
    if (a.src.stated !== null) g.stated = (g.stated ?? D.ZERO) + a.src.stated;
  }
  const skip = (e: Effect) => {
    const id = accId.get(e.account);
    if (id === undefined) return;
    const g = agg(id);
    g.skipped += e.cash;
    const sid = e.security !== undefined ? secId.get(e.security) : undefined;
    if (sid !== undefined && e.shares !== undefined) share(g, sid).skipped += e.shares;
  };
  for (const s of plan.book.skipped) {
    for (const e of s.effects) skip(e);
    for (const u of s.unknownShares ?? []) {
      const id = accId.get(u.account);
      const sid = secId.get(u.security);
      if (id !== undefined && sid !== undefined) share(agg(id), sid).unknown = true;
    }
  }
  const written = new Set(writes);
  for (const p of plan.entries) if (!written.has(p)) for (const r of p.entry.rows) for (const e of rowEffects(r)) skip(e);

  const out: ReconLine[] = [];
  const s = (d: D.Dec) => decText(d);
  for (const [id, g] of by) {
    const a = acc.get(id) as { name: string; currency: string };
    const delta = (cashAfter.get(id) ?? D.ZERO) - (cashBefore.get(id) ?? D.ZERO);
    const diff = g.file - delta - g.skipped;
    out.push({ account: a.name, currency: a.currency, security: '', file: s(g.file), ledger: s(delta), skipped: s(g.skipped), diff: s(two(diff)), ok: two(diff) === D.ZERO, unchecked: null, stated: g.stated === null ? null : s(g.stated) });
    for (const [sid, q] of g.shares) {
      const d = (sharesAfter.get(id)?.get(sid) ?? D.ZERO) - (sharesBefore.get(id)?.get(sid) ?? D.ZERO);
      const diff2 = q.file - d - q.skipped;
      out.push({
        account: a.name,
        currency: a.currency,
        security: (secName.get(sid) as { name: string } | undefined)?.name ?? `#${sid}`,
        file: s(q.file),
        ledger: s(d),
        skipped: s(q.skipped),
        diff: s(diff2),
        ok: q.unknown || diff2 === D.ZERO,
        unchecked: q.unknown ? t('檔案裡有股票分割（拆股）紀錄，股數無法從檔案算出') : null,
        stated: null,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Batches and undo

export interface BookBatch {
  id: number;
  kind: string;
  createdAt: string;
  fileName: string | null;
  rows: number;
  remaining: number;
  undoneAt: string | null;
  journal: BookJournal | null;
}

/**
 * The rows a batch's undo takes out: those it wrote, and those paired with one
 * of them since. The transfer that paid for an imported buy, added when the buy
 * was corrected, goes with it as it does when the buy is deleted
 * (`deleteEntry`); left behind it would be money gone from the bank for a trade
 * that is no longer there.
 */
const batchRows = (batch: string) => `SELECT id FROM transactions WHERE import_batch = ${batch}
  UNION SELECT id FROM transactions WHERE pair_id IN (SELECT pair_id FROM transactions WHERE import_batch = ${batch})`;

export function bookBatches(db: DB, limit = 20): BookBatch[] {
  return (
    db
      .prepare(
        `SELECT b.id, b.kind, b.created_at, b.file_name, b.rows, b.undone_at, b.mapping,
                (SELECT COUNT(*) FROM (${batchRows('b.id')})) AS remaining
           FROM import_batches b WHERE b.kind IN ('qif', 'gnucash') ORDER BY b.id DESC LIMIT ?`,
      )
      .all(limit) as Array<{ id: number; kind: string; created_at: string; file_name: string | null; rows: number; undone_at: string | null; mapping: string | null; remaining: number }>
  ).map((b) => ({
    id: b.id,
    kind: b.kind,
    createdAt: b.created_at,
    fileName: b.file_name,
    rows: b.rows,
    remaining: b.remaining,
    undoneAt: b.undone_at,
    journal: b.mapping ? (JSON.parse(b.mapping) as BookJournal) : null,
  }));
}

/**
 * Take a QIF / GnuCash import back out: its rows (dependents first), its
 * prices and rates, then the accounts, categories, payees, securities and
 * currencies it created -- each only if nothing else uses it by now (a foreign
 * key says so), newest first. What is kept is reported.
 */
export function undoBookBatch(db: DB, batchId: number): { ok: boolean; removed?: number; kept?: string[]; error?: string } {
  const b = db.prepare("SELECT mapping FROM import_batches WHERE id = ? AND kind IN ('qif', 'gnucash')").get(batchId) as
    | { mapping: string | null }
    | undefined;
  if (!b) return { ok: false, error: t('找不到這批匯入') };
  const j = b.mapping ? (JSON.parse(b.mapping) as BookJournal) : null;
  const kept: string[] = [];
  let removed = 0;
  try {
    db.transaction(() => {
      const { undone_at: undone } = db.prepare('SELECT undone_at FROM import_batches WHERE id = ?').get(batchId) as { undone_at: string | null };
      if (undone) throw new Error(t('這批已經撤銷過了'));
      for (const id of j?.openingBalances ? j.accounts : []) {
        const current = db.prepare('SELECT initial_balance FROM accounts WHERE id = ?').get(id) as { initial_balance: number } | undefined;
        if (!current) continue;
        const expected = j?.openingBalances?.find(([aid]) => aid === id)?.[1];
        if ((expected === undefined && current.initial_balance !== 0) || (expected !== undefined && current.initial_balance !== expected))
          throw new Error(t('期初餘額已修改或缺少原始紀錄，不能安全撤銷這批匯入'));
      }
      const tx = (db.prepare(batchRows('@batch')).all({ batch: batchId }) as Array<{ id: number }>).map((r) => r.id);
      removeRows(db, tx);
      removed = tx.length;
      if (j) {
        for (const [d, base, quote] of j.fx) db.prepare('DELETE FROM fx_rates WHERE date = ? AND base = ? AND quote = ?').run(d, base, quote);
        for (const [sid, d] of j.prices) db.prepare('DELETE FROM security_prices WHERE security_id = ? AND date = ?').run(sid, d);
        // Nested transaction = savepoint: a delete refused by a foreign key rolls back alone.
        const tryDelete = (label: string, sql: string, ...args: unknown[]) => {
          try {
            db.transaction(() => db.prepare(sql).run(...args))();
          } catch {
            kept.push(label);
          }
        };
        for (const id of [...j.securities].sort((x, y) => y - x)) {
          if (db.prepare('SELECT 1 FROM trades WHERE security_id = ?').get(id)) {
            kept.push(t('標的 #{id}', { id }));
            continue;
          }
          db.prepare('DELETE FROM security_prices WHERE security_id = ?').run(id);
          tryDelete(t('標的 #{id}', { id }), 'DELETE FROM securities WHERE id = ?', id);
        }
        for (const id of [...j.categories].sort((x, y) => y - x)) tryDelete(t('分類 #{id}', { id }), 'DELETE FROM categories WHERE id = ?', id);
        for (const id of [...j.payees].sort((x, y) => y - x)) tryDelete(t('收付款人 #{id}', { id }), 'DELETE FROM payees WHERE id = ?', id);
        for (const id of [...j.accounts].sort((x, y) => y - x)) {
          if (!j.openingBalances) {
            if (db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(id))
              kept.push(t('帳戶 #{id}（舊匯入沒有期初快照，保留帳戶與期初）', { id }));
            continue;
          }
          const r = deleteAccount(db, id, j.openingBalances?.find(([aid]) => aid === id)?.[1]);
          if (!r.ok) kept.push(t('帳戶 #{id}（{error}）', { id, error: String(r.error) }));
        }
        for (const c of j.currencies) tryDelete(t('幣別 {code}', { code: c }), 'DELETE FROM currencies WHERE code = ?', c);
      }
      db.prepare('UPDATE import_batches SET undone_at = ? WHERE id = ?').run(new Date().toISOString(), batchId);
    }).immediate();
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, removed, kept };
}
