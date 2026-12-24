/**
 * Generic CSV import: any bank or card export, mapped column by column.
 *
 * The flow is upload -> map -> preview -> commit, and every step but the last
 * is read-only:
 *
 *   decodeCsv     bytes -> text. UTF-8 (with or without BOM) or Big5, which is
 *                 what most Taiwanese bank exports still are. `auto` tries
 *                 strict UTF-8 first and falls back to Big5.
 *   parseCsv      text -> cells (RFC 4180 quoting, `,` `;` tab or `|`).
 *   planImport    cells + mapping -> one planned entry per row, with the parse
 *                 error, the category it resolves to and whether it duplicates
 *                 an entry already in the account.
 *   commitImport  writes the planned rows through `addEntry` (origin 'app', the
 *                 same path the entry form uses), all in one transaction, and
 *                 tags each with an `import_batches` id so the batch can be
 *                 listed and undone as a unit.
 *
 * Rules kept from the rest of the app:
 *   - amounts never pass through a float: they are cleaned as text and parsed
 *     by decimal.ts;
 *   - sign convention: an expense is negative, income positive, whatever the
 *     file's own convention (that is what `sign` and the debit/credit mode map);
 *   - an unknown category is not invented: the row stays uncategorised unless
 *     the user asks for missing categories to be created;
 *   - nothing is written for a row that does not parse.
 *
 * Transfers are not imported: a bank file shows one side of a transfer and
 * cannot say where the money went. Such rows come in as income/expense and can
 * be edited into transfers afterwards.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { addEntry, createCategory, deleteEntry, payeeIdFor } from './entry.js';
import { ledgerHome } from './paths.js';
import { t } from './i18n/index.js';

export type Encoding = 'auto' | 'utf-8' | 'big5';
export type DateFormat = 'ymd' | 'mdy' | 'dmy' | 'roc';

export interface CsvMapping {
  accountId: number;
  encoding: Encoding;
  /** `auto`, or the delimiter itself. */
  delimiter: 'auto' | ',' | ';' | '\t' | '|';
  header: boolean;
  /** Lines to drop before the header (bank exports often start with a title block). */
  skipRows: number;
  dateCol: number;
  dateFormat: DateFormat;
  amountMode: 'single' | 'split';
  amountCol: number;
  /** Money out of the account (split mode). */
  debitCol: number;
  /** Money into the account (split mode). */
  creditCol: number;
  /** single mode: `normal` = positive is money in; `inverted` = positive is money out (most card exports). */
  sign: 'normal' | 'inverted';
  decimal: '.' | ',';
  thousands: ',' | '.' | ' ' | "'" | 'none';
  payeeCol: number;
  memoCol: number;
  categoryCol: number;
  createCategories: boolean;
}

/** -1 means "no such column". */
export const NO_COL = -1;

export const DEFAULT_MAPPING: CsvMapping = {
  accountId: 0,
  encoding: 'auto',
  delimiter: 'auto',
  header: true,
  skipRows: 0,
  dateCol: 0,
  dateFormat: 'ymd',
  amountMode: 'single',
  amountCol: 1,
  debitCol: NO_COL,
  creditCol: NO_COL,
  sign: 'normal',
  decimal: '.',
  thousands: ',',
  payeeCol: NO_COL,
  memoCol: NO_COL,
  categoryCol: NO_COL,
  createCategories: false,
};

/** Upload cap for the CSV route (the server's general body limit is 64 KB). */
export const MAX_CSV_BYTES = 5 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Decoding and parsing

export function decodeCsv(bytes: Uint8Array, encoding: Encoding = 'auto'): { text: string; encoding: 'utf-8' | 'big5' } {
  const strip = (s: string) => s.replace(/^﻿/, '');
  if (encoding === 'big5') return { text: strip(new TextDecoder('big5').decode(bytes)), encoding: 'big5' };
  if (encoding === 'utf-8') return { text: strip(new TextDecoder('utf-8').decode(bytes)), encoding: 'utf-8' };
  try {
    return { text: strip(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), encoding: 'utf-8' };
  } catch {
    return { text: strip(new TextDecoder('big5').decode(bytes)), encoding: 'big5' };
  }
}

/** The delimiter that splits the first few lines most consistently. */
export function detectDelimiter(text: string): ',' | ';' | '\t' | '|' {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 10);
  let best: ',' | ';' | '\t' | '|' = ',';
  let bestScore = -1;
  for (const d of [',', ';', '\t', '|'] as const) {
    const counts = lines.map((l) => parseCsv(l, d)[0]?.length ?? 1);
    const max = Math.max(...counts, 1);
    // Columns found, weighted by how many lines agree on the most common count.
    const mode = counts.filter((c) => c === max).length;
    const score = max > 1 ? max * mode : 0;
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

/** RFC 4180: quoted fields, doubled quotes, newlines inside quotes. Blank lines dropped. */
export function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const pushRow = () => {
    row.push(cell);
    cell = '';
    if (row.some((c) => c.trim() !== '')) rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell.trim() === '') {
      quoted = true;
      cell = '';
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      pushRow();
      if (ch === '\r' && text[i + 1] === '\n') i++;
    } else cell += ch;
    i++;
  }
  if (cell !== '' || row.length) pushRow();
  return rows;
}

// ---------------------------------------------------------------------------
// Field parsing

/**
 * A date in the mapped format, as YYYY-MM-DD, or null.
 *
 * Separators can be `-`, `/`, `.` or none (20261105). `roc` is the Republic of
 * China calendar Taiwanese banks print: 115/11/05 or 1151105 is 2026-11-05.
 * A time after the date (`2026/11/05 13:45`) is ignored.
 */
export function parseDate(raw: string, fmt: DateFormat): string | null {
  const s = raw.trim().split(/[\sT]/)[0] ?? '';
  let y: number, m: number, d: number;
  const parts = s.split(/[-/.]/);
  if (parts.length === 3) {
    const [a, b, c] = parts.map((p) => p.trim());
    if (![a, b, c].every((p) => /^\d+$/.test(p!))) return null;
    if (fmt === 'ymd' || fmt === 'roc') [y, m, d] = [Number(a), Number(b), Number(c)];
    else if (fmt === 'mdy') [m, d, y] = [Number(a), Number(b), Number(c)];
    else [d, m, y] = [Number(a), Number(b), Number(c)];
  } else if (/^\d{7,8}$/.test(s)) {
    if (fmt === 'roc') [y, m, d] = [Number(s.slice(0, -4)), Number(s.slice(-4, -2)), Number(s.slice(-2))];
    else if (fmt === 'ymd' && s.length === 8) [y, m, d] = [Number(s.slice(0, 4)), Number(s.slice(4, 6)), Number(s.slice(6))];
    else if (fmt === 'mdy' && s.length === 8) [m, d, y] = [Number(s.slice(0, 2)), Number(s.slice(2, 4)), Number(s.slice(4))];
    else if (fmt === 'dmy' && s.length === 8) [d, m, y] = [Number(s.slice(0, 2)), Number(s.slice(2, 4)), Number(s.slice(4))];
    else return null;
  } else return null;
  if (fmt === 'roc') {
    if (y < 1 || y > 300) return null;
    y += 1911;
  } else if (y < 100) y += 2000;
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1) return null;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (d > last) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * An amount as a signed decimal, or null when the cell is blank.
 * Throws on anything that is not a number once separators are removed.
 *
 * Accepts a leading or trailing minus, a leading plus, parentheses for a
 * negative, currency symbols and codes around the number, and the decimal /
 * thousands separators the mapping names.
 */
export function parseAmount(raw: string, decimal: '.' | ',', thousands: CsvMapping['thousands']): D.Dec | null {
  let s = raw.trim();
  if (!s || s === '-' || s === '--') return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1).trim();
  }
  // Currency symbols and codes, wherever they sit, and every space (a space
  // inside a number is a thousands separator in some locales, and nothing else).
  s = s.replace(/[A-Za-z$€£¥￥元圓]/g, '').replace(/[\s\u00a0]/g, '');
  if (s.startsWith('-')) {
    neg = !neg;
    s = s.slice(1);
  } else if (s.startsWith('+')) s = s.slice(1);
  if (s.endsWith('-')) {
    neg = !neg;
    s = s.slice(0, -1);
  }
  if (thousands !== 'none') s = s.split(thousands).join('');
  if (decimal === ',') s = s.replace(',', '.');
  if (!/^\d+(\.\d+)?$|^\.\d+$/.test(s)) throw new Error(t('金額看不懂：「{raw}」', { raw: raw.trim() }));
  const v = D.parse(s);
  return neg ? -v : v;
}

// ---------------------------------------------------------------------------
// Mapping guesses

const GUESS: Array<[keyof CsvMapping, RegExp]> = [
  ['dateCol', /日期|交易日|入帳日|記帳日|date|posted/i],
  ['debitCol', /支出|提款|支取|扣款|debit|withdraw|money out/i],
  ['creditCol', /存入|收入|存款|入帳金額|credit|deposit|money in/i],
  ['amountCol', /金額|amount|交易金額|新臺幣|台幣/i],
  ['payeeCol', /摘要|說明|商店|特店|對象|收款人|payee|description|merchant|name/i],
  ['memoCol', /備註|附言|memo|note|reference|ref/i],
  ['categoryCol', /分類|類別|category/i],
];

/**
 * A first guess from the header names and a sample of rows: which column is
 * which, debit/credit or a single amount, and the date format. Only a guess --
 * the preview is where it is checked.
 */
export function guessMapping(header: string[], sample: string[][]): Partial<CsvMapping> {
  const out: Partial<CsvMapping> = {};
  const used = new Set<number>();
  for (const [key, re] of GUESS) {
    const i = header.findIndex((h, n) => !used.has(n) && re.test(h));
    if (i >= 0) {
      (out as Record<string, number>)[key] = i;
      used.add(i);
    }
  }
  if (out.debitCol !== undefined && out.creditCol !== undefined) out.amountMode = 'split';
  const dc = out.dateCol ?? 0;
  const dates = sample.map((r) => r[dc] ?? '').filter(Boolean);
  for (const f of ['ymd', 'roc', 'dmy', 'mdy'] as const) {
    if (dates.length && dates.every((d) => parseDate(d, f))) {
      out.dateFormat = f;
      break;
    }
  }
  // 1.234,56 style: a comma decimal somewhere and never a dot decimal.
  const amountCols = [out.amountCol, out.debitCol, out.creditCol].filter((x): x is number => x !== undefined);
  const amounts = sample.flatMap((r) => amountCols.map((c) => (r[c] ?? '').trim())).filter(Boolean);
  const commaDec = amounts.some((a) => /\d,\d{1,2}\)?-?$/.test(a));
  const dotDec = amounts.some((a) => /\d\.\d{1,2}\)?-?$/.test(a));
  if (commaDec && !dotDec) {
    out.decimal = ',';
    out.thousands = '.';
  }
  return out;
}

/**
 * Lines before the table proper. Bank exports often open with an account
 * number or a title; the table is where the most common column count starts.
 */
export function guessSkipRows(bytes: Uint8Array, encoding: Encoding = 'auto'): number {
  const { text } = decodeCsv(bytes, encoding);
  const lines = text.split(/\r?\n/).slice(0, 200);
  const d = detectDelimiter(text);
  const widths = lines.map((l) => (l.trim() ? (parseCsv(l, d)[0]?.length ?? 0) : 0));
  const freq = new Map<number, number>();
  for (const w of widths) if (w > 1) freq.set(w, (freq.get(w) ?? 0) + 1);
  const mode = [...freq].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
  if (mode === undefined) return 0;
  const first = widths.findIndex((w) => w === mode);
  return first > 0 && first <= 100 ? first : 0;
}

// ---------------------------------------------------------------------------
// Planning

export interface PlannedRow {
  /** 1-based line in the file, for the user to find it. */
  line: number;
  cells: string[];
  date: string | null;
  /** Signed: negative is money out of the account. */
  amount: D.Dec | null;
  payee: string;
  memo: string;
  category: string;
  categoryId: number | null;
  categoryStatus: 'none' | 'ok' | 'missing' | 'create' | 'invalid';
  error: string | null;
  /** 'ledger': matches an entry already in the account; 'file': repeats a row above it beyond what the ledger holds. */
  duplicate: 'ledger' | null;
  duplicateOf: number | null;
}

export interface ImportPlan {
  encoding: 'utf-8' | 'big5';
  delimiter: string;
  header: string[];
  columns: number;
  rows: PlannedRow[];
  account: { id: number; name: string; currency: string } | null;
  counts: { total: number; ok: number; errors: number; duplicates: number; uncategorised: number; createCategories: string[] };
}

/** Cells of a file, after the skipped lines and the header. */
export function readTable(bytes: Uint8Array, m: CsvMapping): {
  encoding: 'utf-8' | 'big5';
  delimiter: string;
  header: string[];
  body: Array<{ line: number; cells: string[] }>;
} {
  const { text, encoding } = decodeCsv(bytes, m.encoding);
  const lines = text.split(/\r?\n/);
  const rest = lines.slice(Math.max(0, m.skipRows)).join('\n');
  const delimiter = m.delimiter === 'auto' ? detectDelimiter(rest) : m.delimiter;
  const cells = parseCsv(rest, delimiter).map((r) => r.map((c) => c.trim()));
  const header = m.header ? (cells[0] ?? []) : [];
  const start = m.header ? 1 : 0;
  const offset = m.skipRows + (m.header ? 1 : 0);
  return {
    encoding,
    delimiter,
    header,
    body: cells.slice(start).map((c, i) => ({ line: offset + i + 1, cells: c })),
  };
}

function cell(cells: string[], i: number): string {
  return i >= 0 ? (cells[i] ?? '').trim() : '';
}

/** Two-level category name the way createCategory wants it ("a:b"), or null. */
function categoryName(raw: string): string {
  return raw.trim().replace(/\s*[:：>／/]\s*/g, ':');
}

export function planImport(db: DB, bytes: Uint8Array, m: CsvMapping): ImportPlan {
  const tbl = readTable(bytes, m);
  const account =
    (db.prepare('SELECT id, name, currency FROM accounts WHERE id = ?').get(m.accountId) as ImportPlan['account']) ?? null;
  const columns = Math.max(tbl.header.length, ...tbl.body.map((r) => r.cells.length), 0);

  const catByName = new Map(
    (db.prepare('SELECT id, full_name FROM categories').all() as Array<{ id: number; full_name: string }>).map((c) => [
      c.full_name,
      c.id,
    ]),
  );

  const rows: PlannedRow[] = tbl.body.map(({ line, cells }) => {
    const r: PlannedRow = {
      line,
      cells,
      date: null,
      amount: null,
      payee: cell(cells, m.payeeCol),
      memo: cell(cells, m.memoCol),
      category: categoryName(cell(cells, m.categoryCol)),
      categoryId: null,
      categoryStatus: 'none',
      error: null,
      duplicate: null,
      duplicateOf: null,
    };
    try {
      const rawDate = cell(cells, m.dateCol);
      r.date = parseDate(rawDate, m.dateFormat);
      if (!r.date) throw new Error(rawDate ? t('日期看不懂：「{raw}」', { raw: rawDate }) : t('沒有日期'));
      if (m.amountMode === 'single') {
        const v = parseAmount(cell(cells, m.amountCol), m.decimal, m.thousands);
        if (v === null) throw new Error(t('沒有金額'));
        r.amount = m.sign === 'inverted' ? -v : v;
      } else {
        const out = parseAmount(cell(cells, m.debitCol), m.decimal, m.thousands);
        const inn = parseAmount(cell(cells, m.creditCol), m.decimal, m.thousands);
        if (out === null && inn === null) throw new Error(t('支出與存入都是空的'));
        // Some exports sign the debit column too; the column says the direction.
        const abs = (x: D.Dec | null) => (x === null ? D.ZERO : x < 0n ? -x : x);
        r.amount = abs(inn) - abs(out);
      }
      if (r.amount === D.ZERO) throw new Error(t('金額為 0'));
      // Stored in hundredths: a third decimal would be rounded away silently.
      if (D.fromMinor(D.toMinor(r.amount)) !== r.amount) throw new Error(t('金額超過兩位小數：「{amount}」', { amount: D.toString(r.amount) }));
    } catch (e) {
      r.error = e instanceof Error ? e.message : String(e);
    }
    if (r.category) {
      const id = catByName.get(r.category);
      if (id !== undefined) {
        r.categoryId = id;
        r.categoryStatus = 'ok';
      } else if (m.createCategories) {
        r.categoryStatus = r.category.split(':').length === 2 && r.category.split(':').every((p) => p) ? 'create' : 'invalid';
      } else r.categoryStatus = 'missing';
    }
    return r;
  });

  if (account) markDuplicates(db, account.id, rows);

  const usable = rows.filter((r) => !r.error);
  return {
    encoding: tbl.encoding,
    delimiter: tbl.delimiter,
    header: tbl.header,
    columns,
    rows,
    account,
    counts: {
      total: rows.length,
      ok: usable.filter((r) => !r.duplicate).length,
      errors: rows.length - usable.length,
      duplicates: usable.filter((r) => r.duplicate).length,
      uncategorised: usable.filter((r) => r.categoryStatus === 'none' || r.categoryStatus === 'missing' || r.categoryStatus === 'invalid').length,
      createCategories: [...new Set(usable.filter((r) => r.categoryStatus === 'create').map((r) => r.category))],
    },
  };
}

/**
 * Flag rows that are already in the account: same date, same signed effect on
 * the account, and the same payee (or no payee on either side -- an entry typed
 * by hand often has none).
 *
 * Matching is one to one. Two identical coffees on one day in the file against
 * one in the ledger flags the first and keeps the second, so importing an
 * overlapping statement twice adds nothing, while a genuine second purchase
 * still comes in.
 */
function markDuplicates(db: DB, accountId: number, rows: PlannedRow[]): void {
  const dates = rows.map((r) => r.date).filter((d): d is string => !!d).sort();
  if (!dates.length) return;
  const pool = duplicatePool(db, accountId, dates[0]!, dates.at(-1)!);
  for (const r of rows) {
    if (r.error || !r.date || r.amount === null) continue;
    const hit = takeDuplicate(pool, r.date, D.toMinor(r.amount), r.payee);
    if (hit === null) continue;
    r.duplicate = 'ledger';
    r.duplicateOf = hit;
  }
}

/**
 * The entries already in an account between two dates, keyed by date and their
 * effect on the account in minor units (a transfer counts with its direction).
 * The duplicate rule, shared by the CSV import and agent drafts (mcp/), so the
 * two cannot disagree about what "already recorded" means.
 */
export type DuplicatePool = Map<string, Array<{ id: number; payee: string }>>;

export function duplicatePool(db: DB, accountId: number, from: string, to: string): DuplicatePool {
  const existing = db
    .prepare(
      `SELECT t.id, t.date, t.type, t.amount, t.transfer_amount, t.account_id, t.to_account_id, p.name AS payee
         FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id
        WHERE t.bill_id IS NULL AND (t.account_id = ? OR t.to_account_id = ?) AND t.date BETWEEN ? AND ?`,
    )
    .all(accountId, accountId, from, to) as Array<{
    id: number;
    date: string;
    type: string;
    amount: number;
    transfer_amount: number | null;
    account_id: number;
    to_account_id: number | null;
    payee: string | null;
  }>;
  const pool: DuplicatePool = new Map();
  for (const e of existing) {
    // The entry's effect on this account, in minor units.
    const minor =
      e.type !== 'transfer' ? e.amount : e.account_id === accountId ? -e.amount : (e.transfer_amount ?? e.amount);
    const key = `${e.date}|${minor}`;
    const list = pool.get(key) ?? [];
    list.push({ id: e.id, payee: (e.payee ?? '').trim().toLowerCase() });
    pool.set(key, list);
  }
  return pool;
}

/**
 * The id of an entry in `pool` that a new one (same date, same signed effect,
 * same payee or no payee on either side) duplicates, removed from the pool so
 * matching stays one to one; null when there is none.
 */
export function takeDuplicate(pool: DuplicatePool, date: string, effectMinor: bigint, payee: string | null | undefined): number | null {
  const list = pool.get(`${date}|${effectMinor}`);
  if (!list?.length) return null;
  const p = (payee ?? '').trim().toLowerCase();
  const i = list.findIndex((e) => !p || !e.payee || e.payee === p);
  if (i < 0) return null;
  const id = list[i]!.id;
  list.splice(i, 1);
  return id;
}

// ---------------------------------------------------------------------------
// Committing and undoing

export interface CommitResult {
  ok: boolean;
  error?: string;
  batchId?: number;
  written?: number;
  skipped?: number;
  categoriesCreated?: string[];
}

/**
 * Write every usable row: not an error, and not a duplicate unless its line is
 * in `force`. All or nothing -- a failure on row 300 leaves no rows 1-299.
 */
export function commitImport(
  db: DB,
  plan: ImportPlan,
  m: CsvMapping,
  opts: { force?: Set<number>; fileName?: string | null; profile?: string | null } = {},
): CommitResult {
  if (!plan.account) return { ok: false, error: t('請選擇帳戶') };
  const accountId = plan.account.id;
  const take = plan.rows.filter((r) => !r.error && (!r.duplicate || opts.force?.has(r.line)));
  if (!take.length) return { ok: false, error: t('沒有可以匯入的列') };
  const created: string[] = [];
  let batchId = 0;
  try {
    db.transaction(() => {
      batchId = Number(
        db
          .prepare(
            `INSERT INTO import_batches (created_at, kind, account_id, file_name, profile, rows, mapping)
             VALUES (?, 'csv', ?, ?, ?, 0, ?)`,
          )
          .run(new Date().toISOString(), accountId, opts.fileName ?? null, opts.profile ?? null, JSON.stringify(m))
          .lastInsertRowid,
      );
      const payeeId = (name: string): number | null => payeeIdFor(db, name);
      const catIds = new Map<string, number>();
      const tag = db.prepare('UPDATE transactions SET import_batch = ? WHERE id = ?');
      for (const r of take) {
        let categoryId = r.categoryId;
        if (r.categoryStatus === 'create') {
          categoryId = catIds.get(r.category) ?? null;
          if (categoryId === null) {
            const c = createCategory(db, r.category);
            if (c.ok && c.id) {
              categoryId = c.id;
              created.push(r.category);
            } else {
              const again = db.prepare('SELECT id FROM categories WHERE full_name = ?').get(r.category) as { id: number } | undefined;
              categoryId = again?.id ?? null;
            }
            if (categoryId !== null) catIds.set(r.category, categoryId);
          }
        }
        const amount = r.amount!;
        const res = addEntry(db, {
          date: r.date!,
          type: amount < 0n ? 'expense' : 'income',
          accountId,
          amount: D.toString(amount < 0n ? -amount : amount, 2),
          categoryId,
          payeeId: payeeId(r.payee),
          comment: r.memo || null,
        });
        if (!res.ok || !res.id) throw new Error(t('第 {line} 行：{error}', { line: r.line, error: res.error ?? t('寫入失敗') }));
        tag.run(batchId, res.id);
      }
      db.prepare('UPDATE import_batches SET rows = ? WHERE id = ?').run(take.length, batchId);
    })();
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, batchId, written: take.length, skipped: plan.rows.length - take.length, categoriesCreated: created };
}

export interface BatchRow {
  id: number;
  createdAt: string;
  account: string | null;
  accountId: number | null;
  fileName: string | null;
  profile: string | null;
  rows: number;
  /** Rows still carrying the batch id (edits keep it; deletions remove the row). */
  remaining: number;
  undoneAt: string | null;
}

/** Batches of one kind: 'csv' (this file) or 'agent' (entries confirmed through MCP, mcp/drafts.ts). */
export function listBatches(db: DB, limit = 20, kind = 'csv'): BatchRow[] {
  return (
    db
      .prepare(
        `SELECT b.id, b.created_at, b.account_id, a.name AS account, b.file_name, b.profile, b.rows, b.undone_at,
                (SELECT COUNT(*) FROM transactions t WHERE t.import_batch = b.id) AS remaining
           FROM import_batches b LEFT JOIN accounts a ON a.id = b.account_id
          WHERE b.kind = ?
          ORDER BY b.id DESC LIMIT ?`,
      )
      .all(kind, limit) as Array<{
      id: number;
      created_at: string;
      account_id: number | null;
      account: string | null;
      file_name: string | null;
      profile: string | null;
      rows: number;
      undone_at: string | null;
      remaining: number;
    }>
  ).map((b) => ({
    id: b.id,
    createdAt: b.created_at,
    account: b.account,
    accountId: b.account_id,
    fileName: b.file_name,
    profile: b.profile,
    rows: b.rows,
    remaining: b.remaining,
    undoneAt: b.undone_at,
  }));
}

/**
 * Remove every entry the batch wrote and that still exists, through
 * `deleteEntry` (dependent rows first). Payees and categories it created stay:
 * other entries may use them by now, and an unused one costs nothing.
 *
 * All of them or none. An entry that cannot be deleted refuses the whole undo,
 * and the batch stays as it is, to be undone once that is sorted out. Whether it
 * was undone already is read under the write lock: of two requests, one undoes it.
 */
export function undoBatch(db: DB, batchId: number): { ok: boolean; removed?: number; error?: string } {
  try {
    const removed = db
      .transaction(() => {
        const b = db.prepare('SELECT undone_at FROM import_batches WHERE id = ?').get(batchId) as { undone_at: string | null } | undefined;
        if (!b) throw new Error(t('找不到這批匯入'));
        if (b.undone_at) throw new Error(t('這批已經撤銷過了'));
        const ids = (db.prepare('SELECT id FROM transactions WHERE import_batch = ?').all(batchId) as Array<{ id: number }>).map((r) => r.id);
        for (const id of ids) {
          const r = deleteEntry(db, id);
          if (!r.ok) throw new Error(r.error ?? t('無法刪除 #{id}', { id }));
        }
        db.prepare('UPDATE import_batches SET undone_at = ? WHERE id = ?').run(new Date().toISOString(), batchId);
        return ids.length;
      })
      .immediate();
    return { ok: true, removed };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------------------------------------------------------------------------
// Profiles

export function listProfiles(db: DB): Array<{ name: string; mapping: CsvMapping; updatedAt: string }> {
  return (db.prepare('SELECT name, mapping, updated_at FROM csv_profiles ORDER BY name').all() as Array<{
    name: string;
    mapping: string;
    updated_at: string;
  }>).map((p) => ({ name: p.name, mapping: { ...DEFAULT_MAPPING, ...(JSON.parse(p.mapping) as Partial<CsvMapping>) }, updatedAt: p.updated_at }));
}

export function getProfile(db: DB, name: string): CsvMapping | null {
  const r = db.prepare('SELECT mapping FROM csv_profiles WHERE name = ?').get(name) as { mapping: string } | undefined;
  return r ? { ...DEFAULT_MAPPING, ...(JSON.parse(r.mapping) as Partial<CsvMapping>) } : null;
}

export function saveProfile(db: DB, name: string, m: CsvMapping): { ok: boolean; error?: string } {
  const n = name.trim();
  if (!n) return { ok: false, error: t('請輸入設定名稱') };
  if (n.length > 60) return { ok: false, error: t('名稱太長') };
  db.prepare(
    `INSERT INTO csv_profiles (name, mapping, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET mapping = excluded.mapping, updated_at = excluded.updated_at`,
  ).run(n, JSON.stringify(m), new Date().toISOString());
  return { ok: true };
}

export function deleteProfile(db: DB, name: string): void {
  db.prepare('DELETE FROM csv_profiles WHERE name = ?').run(name);
}

// ---------------------------------------------------------------------------
// Mapping <-> form fields

const int = (v: string | null, d: number) => (v !== null && /^-?\d+$/.test(v) ? Number(v) : d);

/** Read a mapping from query or form fields; anything absent keeps `base`. */
export function mappingFromParams(p: URLSearchParams, base: CsvMapping = DEFAULT_MAPPING): CsvMapping {
  const pick = <T extends string>(k: string, allowed: readonly T[], d: T): T => {
    const v = p.get(k);
    return v !== null && (allowed as readonly string[]).includes(v) ? (v as T) : d;
  };
  const rawDelim = p.get('delimiter');
  const delimiter: CsvMapping['delimiter'] =
    rawDelim === null
      ? base.delimiter
      : rawDelim === 'tab'
        ? '\t'
        : ([',', ';', '|', 'auto'] as const).find((d) => d === rawDelim) ?? base.delimiter;
  return {
    accountId: int(p.get('account'), base.accountId),
    encoding: pick('encoding', ['auto', 'utf-8', 'big5'] as const, base.encoding),
    delimiter,
    header: p.has('m') ? p.get('header') === '1' : base.header,
    skipRows: Math.max(0, Math.min(100, int(p.get('skip'), base.skipRows))),
    dateCol: int(p.get('dateCol'), base.dateCol),
    dateFormat: pick('dateFormat', ['ymd', 'mdy', 'dmy', 'roc'] as const, base.dateFormat),
    amountMode: pick('amountMode', ['single', 'split'] as const, base.amountMode),
    amountCol: int(p.get('amountCol'), base.amountCol),
    debitCol: int(p.get('debitCol'), base.debitCol),
    creditCol: int(p.get('creditCol'), base.creditCol),
    sign: pick('sign', ['normal', 'inverted'] as const, base.sign),
    decimal: pick('decimal', ['.', ','] as const, base.decimal),
    thousands: pick('thousands', [',', '.', ' ', "'", 'none'] as const, base.thousands),
    payeeCol: int(p.get('payeeCol'), base.payeeCol),
    memoCol: int(p.get('memoCol'), base.memoCol),
    categoryCol: int(p.get('categoryCol'), base.categoryCol),
    createCategories: p.has('m') ? p.get('createCategories') === '1' : base.createCategories,
  };
}

export function mappingToParams(m: CsvMapping): Array<[string, string]> {
  return [
    ['m', '1'],
    ['account', String(m.accountId)],
    ['encoding', m.encoding],
    ['delimiter', m.delimiter === '\t' ? 'tab' : m.delimiter],
    ['header', m.header ? '1' : '0'],
    ['skip', String(m.skipRows)],
    ['dateCol', String(m.dateCol)],
    ['dateFormat', m.dateFormat],
    ['amountMode', m.amountMode],
    ['amountCol', String(m.amountCol)],
    ['debitCol', String(m.debitCol)],
    ['creditCol', String(m.creditCol)],
    ['sign', m.sign],
    ['decimal', m.decimal],
    ['thousands', m.thousands],
    ['payeeCol', String(m.payeeCol)],
    ['memoCol', String(m.memoCol)],
    ['categoryCol', String(m.categoryCol)],
    ['createCategories', m.createCategories ? '1' : '0'],
  ];
}

// ---------------------------------------------------------------------------
// Staged uploads
//
// The file is uploaded once and kept under $LEDGER_HOME/import/ while it is
// mapped and previewed (each preview is a plain GET carrying the mapping), then
// removed on commit. Ids are random hex, so a request can never name a path.

const STAGE_TTL_MS = 24 * 3600_000;

export type StageKind = 'csv' | 'book' | 'statement' | 'tdcc';

function stageDir(): string {
  return join(ledgerHome(), 'import');
}

export function stageUpload(bytes: Uint8Array, filename: string, ext: StageKind = 'csv'): string {
  const dir = stageDir();
  mkdirSync(dir, { recursive: true });
  // Leftovers from previews that were never committed.
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    try {
      if (Date.now() - statSync(p).mtimeMs > STAGE_TTL_MS) rmSync(p, { force: true });
    } catch {
      // Gone already.
    }
  }
  const id = randomBytes(8).toString('hex');
  writeFileSync(join(dir, `${id}.${ext}`), bytes, { mode: 0o600 });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ filename: basename(filename).slice(0, 200) }), { mode: 0o600 });
  return id;
}

export function readStaged(id: string, ext: StageKind = 'csv'): { bytes: Buffer; filename: string } | null {
  if (!/^[0-9a-f]{16}$/.test(id)) return null;
  const p = join(stageDir(), `${id}.${ext}`);
  if (!existsSync(p)) return null;
  let filename = ext === 'csv' ? 'upload.csv' : 'upload';
  try {
    filename = (JSON.parse(readFileSync(join(stageDir(), `${id}.json`), 'utf8')) as { filename: string }).filename;
  } catch {
    // The name is only a label.
  }
  return { bytes: readFileSync(p), filename };
}

/** The staged file's metadata (its name, and for a book import the chosen options and mapping). */
export function readStagedMeta<T extends object>(id: string): ({ filename: string } & Partial<T>) | null {
  if (!/^[0-9a-f]{16}$/.test(id)) return null;
  try {
    return JSON.parse(readFileSync(join(stageDir(), `${id}.json`), 'utf8')) as { filename: string } & Partial<T>;
  } catch {
    return null;
  }
}

export function writeStagedMeta(id: string, meta: object): void {
  if (!/^[0-9a-f]{16}$/.test(id)) return;
  writeFileSync(join(stageDir(), `${id}.json`), JSON.stringify(meta), { mode: 0o600 });
}

export function dropStaged(id: string, ext: StageKind = 'csv'): void {
  if (!/^[0-9a-f]{16}$/.test(id)) return;
  rmSync(join(stageDir(), `${id}.${ext}`), { force: true });
  rmSync(join(stageDir(), `${id}.json`), { force: true });
}
