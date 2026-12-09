/**
 * TDCC passbook check (集保存摺核對): read the two PDFs a broker's app exports
 * from the TDCC e-passbook -- holdings (證券存摺庫存資料) and movements
 * (證券存摺登摺資料) -- and compare them with the ledger. Read-only: nothing
 * here writes to the ledger.
 *
 * The PDFs carry a diagonal watermark that scrambles `pdftotext -layout`, so
 * they are read as `pdftotext -bbox` word boxes: words taller than the body
 * text are the watermark and are dropped, the rest are grouped into rows by
 * their y position, and each number is put in the column whose header it sits
 * under (right-aligned, so the nearest header right edge). A file is accepted
 * only if it passes its own arithmetic: the holdings' market values add up to
 * every printed 累計市值 and the items are numbered 1..n; per security, each
 * movement takes the previous balance to the printed one. Otherwise the whole
 * file is refused, never half-read.
 *
 * docs/tdcc-passbook.md has the method.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { t } from './i18n/index.js';
import { sharesBySecurity } from './brokers.js';
import { readPdfWithPasswords } from './pdf.js';

export class PassbookError extends Error {}

export interface PassbookHolding {
  item: number;
  code: string;
  name: string;
  quantity: string;
  price: string | null;
  priceDate: string | null;
  value: string | null;
}

export interface PassbookMovement {
  date: string;
  code: string;
  name: string;
  memo: string;
  /** Shares in (存入數額) or out (提出數額), positive. */
  direction: 'in' | 'out';
  quantity: string;
  balance: string;
}

export interface Passbook {
  kind: 'holdings' | 'movements';
  broker: string | null;
  brokerCode: string | null;
  /** 檔案產製時間, ISO date. */
  generated: string | null;
  /** 交易明細查詢期間 (movements only). */
  period: { from: string; to: string } | null;
  holdings: PassbookHolding[];
  movements: PassbookMovement[];
  /** The self-checks that passed, for the page to show. */
  checks: string[];
}

interface Word {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  text: string;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s: string): string {
  return s.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Pages of rows of words, watermark removed, rows top to bottom, words left to right. */
export function bboxRows(html: string): Word[][][] {
  const pages = html.split(/<page\b/).slice(1);
  const parsed = pages.map((p) => {
    const words: Word[] = [];
    for (const m of p.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)<\/word>/g))
      words.push({ x0: Number(m[1]), y0: Number(m[2]), x1: Number(m[3]), y1: Number(m[4]), text: decode(m[5]!) });
    return words;
  });
  // The body text is the smallest size used more than a few times. The watermark's
  // rotated glyphs have taller boxes, and there can be more of them than body words.
  const heights = new Map<string, number>();
  for (const w of parsed.flat()) {
    const h = (w.y1 - w.y0).toFixed(1);
    heights.set(h, (heights.get(h) ?? 0) + 1);
  }
  const common = [...heights].filter(([, n]) => n >= 5).map(([h]) => Number(h));
  const body = common.length ? Math.min(...common) : 0;
  return parsed.map((words) => {
    const kept = words.filter((w) => w.y1 - w.y0 <= body * 1.3 && w.text.trim() !== '').sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const rows: Word[][] = [];
    let top = -Infinity;
    for (const w of kept) {
      if (w.y0 - top > 3) {
        rows.push([]);
        top = w.y0;
      }
      rows[rows.length - 1]!.push(w);
    }
    return rows.map((r) => r.sort((a, b) => a.x0 - b.x0));
  });
}

// The parse matches the passbook's own Chinese labels: not UI text.
// i18n-ignore-start
const NUMBER = /^-?[\d,]+(\.\d+)?$/;
const CODE = /^[0-9A-Z]{4,6}$/;
/** An ISO date if it exists on the calendar (no 02-30, no 05-32), else null. */
function isoDate(y: number, m: number, d: number): string | null {
  const at = new Date(Date.UTC(y, m - 1, d));
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== m - 1 || at.getUTCDate() !== d) return null;
  return at.toISOString().slice(0, 10);
}

const rocDate = (y: string, m: string, d: string): string | null =>
  /^\d{2,3}$/.test(y) && /^\d{1,2}$/.test(m) && /^\d{1,2}$/.test(d) ? isoDate(Number(y) + 1911, Number(m), Number(d)) : null;

function rocDateIn(s: string): string | null {
  const m = /(\d{2,3})年(\d{1,2})月(\d{1,2})日/.exec(s);
  return m ? rocDate(m[1]!, m[2]!, m[3]!) : null;
}

function header(text: string): Pick<Passbook, 'broker' | 'brokerCode' | 'generated' | 'period'> {
  const period = /交易明細查詢期間[:：]\s*(\d{2,3}年\d{1,2}月\d{1,2}日)\s*至\s*(\d{2,3}年\d{1,2}月\d{1,2}日)/.exec(text);
  const from = period ? rocDateIn(period[1]!) : null;
  const to = period ? rocDateIn(period[2]!) : null;
  if (period && (!from || !to)) throw new PassbookError(t('查詢期間的日期不存在，整份不採用'));
  return {
    broker: /證券商名稱[:：]\s*(\S+)/.exec(text)?.[1] ?? null,
    brokerCode: /證商代號[:：]\s*(\w+)/.exec(text)?.[1] ?? null,
    generated: rocDateIn(/檔案產製時間[:：]\s*(\S+)/.exec(text)?.[1] ?? ''),
    period: from && to ? { from, to } : null,
  };
}

/** The column whose header's right edge is nearest the word's right edge. */
function column<K extends string>(w: Word, anchors: Array<{ key: K; x1: number }>): K | null {
  let best: { key: K; d: number } | null = null;
  for (const a of anchors) {
    const d = Math.abs(a.x1 - w.x1);
    if (!best || d < best.d) best = { key: a.key, d };
  }
  return best && best.d < 40 ? best.key : null;
}

const num = (s: string) => D.toString(D.parse(s.replace(/,/g, '')), 0);
const plain = (s: string) => s.replace(/,/g, '');

/** Parse the `pdftotext -bbox` output of either passbook PDF. Throws PassbookError if it fails a self-check. */
export function parsePassbook(html: string): Passbook {
  const pages = bboxRows(html);
  const allText = pages.map((p) => p.map((r) => r.map((w) => w.text).join(' ')).join('\n')).join('\n');
  const kind = allText.includes('證券存摺庫存資料') ? 'holdings' : allText.includes('證券存摺登摺資料') ? 'movements' : null;
  if (!kind) throw new PassbookError(t('不是集保證券存摺的庫存資料或登摺資料'));
  const pb: Passbook = { kind, ...header(allText), holdings: [], movements: [], checks: [] };
  if (kind === 'holdings') {
    // Holdings are compared with the ledger as of this date: without it there is nothing to compare with.
    if (!pb.generated) throw new PassbookError(t('讀不到庫存資料的檔案產製時間，無法決定跟帳上哪一天比，整份不採用'));
    parseHoldings(pages, pb);
  }
  else parseMovements(pages, pb);
  return pb;
}

/**
 * A passbook from its bytes: the PDF (decrypted with the typed password or a
 * password file, like a card statement), or the `pdftotext -bbox` output of
 * one. The PDF goes to a private temporary directory and is deleted at once.
 */
export function passbookFromBytes(bytes: Uint8Array, typedPassword?: string | null): Passbook {
  const isPdf = Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-';
  if (!isPdf) return parsePassbook(new TextDecoder('utf-8').decode(bytes));
  const dir = mkdtempSync(join(tmpdir(), 'fenhao-tdcc-'));
  try {
    const path = join(dir, 'passbook.pdf');
    writeFileSync(path, bytes, { mode: 0o600 });
    return parsePassbook(readPdfWithPasswords(path, typedPassword, 'bbox').text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A holding's close date (yyyy/mm/dd); a printed one that is not a real date refuses the file. */
function westernDate(s: string, item: string): string {
  const m = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(s);
  const iso = m ? isoDate(Number(m[1]), Number(m[2]), Number(m[3])) : null;
  if (!iso) throw new PassbookError(t('第 {item} 項的收盤價日期讀不出來，整份不採用', { item }));
  return iso;
}

type HoldKey = 'qty' | 'ctrl' | 'repo' | 'ccy' | 'price' | 'pdate' | 'value';

function parseHoldings(pages: Word[][][], pb: Passbook): void {
  let section: 'custody' | 'credit' | null = null;
  let anchors: Array<{ key: HoldKey; x1: number }> = [];
  let nameEnd = 0;
  let running = D.ZERO;
  let totals = 0;
  pages.forEach((rows, pageIndex) => {
    const page = pageIndex + 1;
    rows.forEach((row, i) => {
      const texts = row.map((w) => w.text);
      if (texts.includes('項次')) {
        if (texts.includes('授信別')) {
          section = 'credit';
          return;
        }
        section = 'custody';
        // The column titles take up to three lines around this one.
        const near = rows.slice(Math.max(0, i - 2), i + 3).flat();
        const find = (p: (s: string) => boolean) => near.find((w) => p(w.text));
        const pick: Array<[HoldKey, Word | undefined]> = [
          ['qty', find((s) => s.startsWith('餘額'))],
          ['ctrl', find((s) => s.startsWith('受控管數額') || s.startsWith('借入控管數額'))],
          ['repo', find((s) => s.startsWith('債券附條件'))],
          ['ccy', find((s) => s === '幣別')],
          ['price', find((s) => s === '收盤價')],
          ['pdate', find((s) => s === '收盤價日期')],
          ['value', find((s) => s === '市值')],
        ];
        if (!pick[0]![1] || !pick[6]![1]) throw new PassbookError(t('庫存資料的欄位標題認不出來'));
        anchors = pick.filter((p) => p[1]).map(([key, w]) => ({ key, x1: w!.x1 }));
        nameEnd = pick[0]![1]!.x0;
        return;
      }
      const totalAt = texts.findIndex((s) => s.startsWith('累計市值'));
      if (totalAt >= 0) {
        const v = texts.slice(totalAt + 1).find((s) => NUMBER.test(s)) ?? /累計市值[:：]?\s*([\d,]+)/.exec(texts[totalAt]!)?.[1];
        if (!v) throw new PassbookError(t('累計市值讀不到數字'));
        const printed = D.parse(plain(v));
        const sum = section === 'credit' ? D.ZERO : running;
        if (printed !== sum)
          throw new PassbookError(t('第 {page} 頁印的累計市值跟各項市值的合計不符，整份不採用', { page }));
        if (section === 'custody') totals++;
        return;
      }
      // A row that starts with an item number is a holding: one that cannot be read refuses the
      // file, never drops out of it.
      if (!section || !/^\d+$/.test(texts[0] ?? '') || row.length < 3) return;
      if (!CODE.test(texts[1]!)) throw new PassbookError(t('第 {item} 項的證券代號讀不出來，整份不採用', { item: texts[0]! }));
      if (section === 'credit') throw new PassbookError(t('信用帳戶有庫存：這一版只核對集保庫存'));
      const name: string[] = [];
      const cols: Partial<Record<HoldKey, string>> = {};
      for (const w of row.slice(2)) {
        if (w.x1 <= nameEnd) {
          name.push(w.text);
          continue;
        }
        const key = column(w, anchors);
        if (!key || cols[key] !== undefined) throw new PassbookError(t('第 {item} 項有一個數字對不到欄位', { item: texts[0]! }));
        cols[key] = w.text;
      }
      if (!cols.qty || !NUMBER.test(cols.qty)) throw new PassbookError(t('第 {item} 項讀不到股數', { item: texts[0]! }));
      const item = Number(texts[0]);
      if (item !== pb.holdings.length + 1)
        throw new PassbookError(t('項次跳號（第 {item} 項前面少了 {n} 項），整份不採用', { item, n: item - pb.holdings.length - 1 }));
      // A printed price or value that is not a number refuses the file (by position: a parse
      // error would quote the text).
      for (const k of ['price', 'value'] as const)
        if (cols[k] !== undefined && !NUMBER.test(cols[k]!))
          throw new PassbookError(t('第 {item} 項有一個數字讀不出來，整份不採用', { item: texts[0]! }));
      const value = cols.value ? plain(cols.value) : null;
      if (value) running += D.parse(value);
      pb.holdings.push({
        item,
        code: texts[1]!,
        name: name.join(' '),
        quantity: num(cols.qty),
        price: cols.price ? plain(cols.price) : null,
        priceDate: cols.pdate ? westernDate(cols.pdate, texts[0]!) : null,
        value,
      });
    });
  });
  if (!totals) throw new PassbookError(t('找不到累計市值，無法驗算，整份不採用'));
  pb.checks.push(
    t('{n} 項庫存，項次連號', { n: pb.holdings.length }),
    t('市值合計 {sum} 等於檔案印的累計市值', { sum: D.format(running, 0) }),
  );
}

type MoveKey = 'out' | 'in' | 'balance';

function parseMovements(pages: Word[][][], pb: Passbook): void {
  let anchors: Array<{ key: MoveKey | 'other'; x1: number }> = [];
  let memo: Word | null = null;
  pages.forEach((rows, pageIndex) => {
    const page = pageIndex + 1;
    rows.forEach((row) => {
      const texts = row.map((w) => w.text);
      if (texts.includes('摘要') && texts.includes('提出數額')) {
        memo = row.find((w) => w.text === '摘要')!;
        anchors = row
          .filter((w) => w.x0 > memo!.x1)
          .map((w) => ({ key: w.text === '提出數額' ? 'out' : w.text === '存入數額' ? 'in' : w.text === '餘額' ? 'balance' : 'other', x1: w.x1 }));
        if (!['out', 'in', 'balance'].every((k) => anchors.some((a) => a.key === k)))
          throw new PassbookError(t('登摺資料的欄位標題認不出來'));
        return;
      }
      if (!memo) return;
      const m = memo as Word;
      // A movement is a row that starts with a ROC year, month and day, or one with a number
      // under the out, in or balance column (an unreadable date must not hide it). Either
      // must read in full, with a date on the calendar, or the file is refused.
      const startsWithDate = /^\d{2,3}$/.test(texts[0] ?? '') && /^\d{1,2}$/.test(texts[1] ?? '') && /^\d{1,2}$/.test(texts[2] ?? '');
      const hasAmount = row.some((w) => w.x0 > m.x1 && NUMBER.test(w.text) && ['out', 'in', 'balance'].includes(column(w, anchors) ?? ''));
      if (!startsWithDate && !hasAmount) return;
      const date = row.length >= 6 && CODE.test(texts[3] ?? '') ? rocDate(texts[0]!, texts[1]!, texts[2]!) : null;
      // Refusals name a position, never the row's content: the message travels in the redirect
      // URL and so into the access log.
      const at = { page, n: pb.movements.length + 1 };
      if (!date) throw new PassbookError(t('第 {n} 筆異動（第 {page} 頁）讀不出來，整份不採用', at));
      const name: string[] = [];
      const memoWords: string[] = [];
      const cols: Partial<Record<MoveKey, string>> = {};
      for (const w of row.slice(4)) {
        if (w.x1 < m.x0) name.push(w.text);
        else if (w.x0 <= m.x1 + 4 && !NUMBER.test(w.text)) memoWords.push(w.text);
        else {
          const key = column(w, anchors);
          if (key === 'other' && !NUMBER.test(w.text)) continue; // a remark column, text only
          if (!key || key === 'other' || cols[key] !== undefined)
            throw new PassbookError(t('第 {n} 筆異動（第 {page} 頁）有一個數字對不到欄位，整份不採用', at));
          cols[key] = w.text;
        }
      }
      if ([cols.in, cols.out, cols.balance].some((v) => v !== undefined && !NUMBER.test(v)))
        throw new PassbookError(t('第 {n} 筆異動（第 {page} 頁）有一個數字讀不出來，整份不採用', at));
      if (!cols.balance || (cols.in === undefined) === (cols.out === undefined))
        throw new PassbookError(t('第 {n} 筆異動（第 {page} 頁）讀不到存入或提出數額，整份不採用', at));
      pb.movements.push({
        date,
        code: texts[3]!,
        name: name.join(' '),
        memo: memoWords.join(''),
        direction: cols.in !== undefined ? 'in' : 'out',
        quantity: num((cols.in ?? cols.out)!),
        balance: num(cols.balance),
      });
    });
  });
  if (!memo) throw new PassbookError(t('登摺資料的欄位標題認不出來'));
  // Balance chain, oldest first. The file lists either order; mixed is refused.
  const dates = pb.movements.map((r) => r.date);
  const asc = dates.every((d, i) => i === 0 || dates[i - 1]! <= d);
  const desc = dates.every((d, i) => i === 0 || dates[i - 1]! >= d);
  if (!asc && !desc) throw new PassbookError(t('登摺資料的日期順序亂了，整份不採用'));
  const chrono = asc && !desc ? pb.movements : [...pb.movements].reverse();
  const last = new Map<string, D.Dec>();
  chrono.forEach((r, i) => {
    const before = last.get(r.code);
    const q = D.parse(r.quantity);
    // The row's number in the file as printed, not its content (see above).
    const n = chrono === pb.movements ? i + 1 : chrono.length - i;
    if (before !== undefined && before + (r.direction === 'in' ? q : -q) !== D.parse(r.balance))
      throw new PassbookError(t('第 {n} 筆異動的餘額跟同一支證券的前一筆接不上，整份不採用', { n }));
    last.set(r.code, D.parse(r.balance));
  });
  pb.movements = chrono;
  pb.checks.push(t('{n} 筆異動，每支證券的餘額前後接得上', { n: pb.movements.length }));
}

// i18n-ignore-end

// ---------------------------------------------------------------- reconcile

export interface HoldingLine {
  code: string;
  name: string;
  passbook: string;
  ledger: string;
  securityId: number | null;
  value: string | null;
}

export interface HoldingsCheck {
  asOf: string;
  match: HoldingLine[];
  mismatch: HoldingLine[];
  /** Listed TW securities the ledger holds that this broker's file does not list. */
  ledgerOnly: HoldingLine[];
}

/** A ledger trade (one per transaction: `trades` is keyed by `transaction_id`). */
export interface LedgerTrade {
  transactionId: number;
  accountId: number;
  date: string;
  type: string;
  quantity: string;
}

export interface MovementLine extends PassbookMovement {
  securityId: number | null;
  /** The ledger trades it matched (one, or several on one day that add up to it); null when the ledger lacks it. */
  match: LedgerTrade[] | null;
  /** For a row the ledger lacks: an unmatched ledger trade of the same quantity and direction further away, likely a wrong date. */
  near: LedgerTrade | null;
}

export interface MovementsCheck {
  matched: MovementLine[];
  missing: MovementLine[];
}

const securityByCode = (db: DB, code: string) =>
  db
    .prepare("SELECT id, name FROM securities WHERE quote_symbol = ? AND quote_source IN ('twse', 'tpex') ORDER BY id LIMIT 1")
    .get(code) as { id: number; name: string } | undefined;

const IN_TYPES = ['buy', 'add_shares'];
const OUT_TYPES = ['sell', 'remove_shares'];

export function checkHoldings(db: DB, pb: Passbook): HoldingsCheck {
  // The passbook books a trade on its trade day, as the ledger does. parsePassbook refuses
  // holdings without a generation date, so there is no fallback to today.
  if (!pb.generated) throw new PassbookError(t('讀不到庫存資料的檔案產製時間，無法決定跟帳上哪一天比，整份不採用'));
  const asOf = pb.generated;
  const shares = sharesBySecurity(db, asOf);
  const res: HoldingsCheck = { asOf, match: [], mismatch: [], ledgerOnly: [] };
  const seen = new Set<number>();
  // The same code twice (never seen, but cheap to allow) adds up.
  const byCode = new Map<string, PassbookHolding & { total: D.Dec }>();
  for (const h of pb.holdings) {
    const prev = byCode.get(h.code);
    byCode.set(h.code, { ...h, total: (prev?.total ?? D.ZERO) + D.parse(h.quantity) });
  }
  for (const h of byCode.values()) {
    const sec = securityByCode(db, h.code);
    if (sec) seen.add(sec.id);
    const ledger = sec ? (shares.get(sec.id) ?? D.ZERO) : D.ZERO;
    const line: HoldingLine = {
      code: h.code,
      name: sec?.name ?? h.name,
      passbook: D.toString(h.total, 0),
      ledger: D.toString(ledger, 0),
      securityId: sec?.id ?? null,
      value: h.value,
    };
    (ledger === h.total ? res.match : res.mismatch).push(line);
  }
  for (const s of db
    .prepare("SELECT id, name, quote_symbol AS code FROM securities WHERE quote_source IN ('twse', 'tpex') AND quote_symbol IS NOT NULL ORDER BY quote_symbol")
    .all() as Array<{ id: number; name: string; code: string }>) {
    const q = shares.get(s.id);
    if (seen.has(s.id) || !q || q === D.ZERO) continue;
    res.ledgerOnly.push({ code: s.code, name: s.name, passbook: '0', ledger: D.toString(q, 0), securityId: s.id, value: null });
  }
  return res;
}

const dayNumber = (iso: string) => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / 86400000;
const shift = (iso: string, days: number) => new Date((dayNumber(iso) + days) * 86400000).toISOString().slice(0, 10);

/** How far the passbook date may lie from the ledger's trade date, in days (passbook − ledger). */
export const MATCH_WINDOW = { before: 3, after: 5 } as const;
/** How far to look for a same-quantity trade to suggest as a wrong date. */
const NEAR_DAYS = 31;

/**
 * Rows to columns, one to one: the most pairs first, then the smallest total cost.
 * `cost[i][j]` is null where row i may not take column j. Hungarian method on a
 * square matrix, where a forbidden or padded cell costs more than any set of allowed
 * pairs could, so a pair is never given up to save cost. Returns each row's column or null.
 */
export function assign(cost: Array<Array<number | null>>): Array<number | null> {
  const rows = cost.length;
  const cols = cost[0]?.length ?? 0;
  const n = Math.max(rows, cols);
  if (!n) return [];
  const maxAllowed = Math.max(0, ...cost.flat().filter((c): c is number => c !== null));
  const big = (maxAllowed + 1) * (n + 1);
  const c = (i: number, j: number) => (i < rows && j < cols ? (cost[i]![j] ?? big) : big);
  // e-maxx formulation, 1-based.
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(n + 1).fill(0);
  const p = new Array<number>(n + 1).fill(0);
  const way = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(n + 1).fill(Infinity);
    const usedCol = new Array<boolean>(n + 1).fill(false);
    do {
      usedCol[j0] = true;
      const i0 = p[j0]!;
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (usedCol[j]) continue;
        const cur = c(i0 - 1, j - 1) - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (usedCol[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else minv[j] = minv[j]! - delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0);
  }
  const out = new Array<number | null>(rows).fill(null);
  for (let j = 1; j <= n; j++) {
    const i = p[j]! - 1;
    if (i < rows && j - 1 < cols && cost[i]![j - 1] !== null && cost[i]![j - 1] !== undefined) out[i] = j - 1;
  }
  return out;
}

/** A subset of `items` (at most 12 tried) whose quantities add up to `target`, or null. */
function subsetSum(items: LedgerTrade[], target: D.Dec): LedgerTrade[] | null {
  const xs = items.slice(0, 12);
  for (let mask = 1; mask < 1 << xs.length; mask++) {
    let sum = D.ZERO;
    const pick: LedgerTrade[] = [];
    xs.forEach((x, i) => {
      if (mask & (1 << i)) {
        sum += D.parse(x.quantity);
        pick.push(x);
      }
    });
    if (sum === target) return pick;
  }
  return null;
}

/**
 * Each passbook movement against the ledger's trades: same security, same
 * direction (in: buy / add_shares; out: sell / remove_shares), passbook date
 * within −3..+5 days of the ledger date. First one to one on equal quantity:
 * the most rows matched, then the nearest dates (the passbook dates a trade on
 * its trade day); then a row still open may take several ledger trades of one
 * day that add up to it (one fill booked as two). A row left over names the nearest unmatched
 * same-quantity trade within a month, if any: most likely a wrong date.
 */
export function checkMovements(db: DB, pb: Passbook): MovementsCheck {
  const lines: MovementLine[] = pb.movements.map((m) => ({ ...m, securityId: securityByCode(db, m.code)?.id ?? null, match: null, near: null }));
  const tradesOf = db.prepare(
    `SELECT t.id AS transactionId, t.account_id AS accountId, t.date, tr.type, tr.quantity FROM trades tr
       JOIN transactions t ON t.id = tr.transaction_id
      WHERE t.bill_id IS NULL AND tr.security_id = ? AND t.date BETWEEN ? AND ? AND tr.quantity IS NOT NULL
        AND tr.type IN ('buy', 'sell', 'add_shares', 'remove_shares')
      ORDER BY t.date, t.id`,
  );
  const candidates = (line: MovementLine, before: number, after: number): LedgerTrade[] =>
    line.securityId === null
      ? []
      : (tradesOf.all(line.securityId, shift(line.date, -after), shift(line.date, before)) as LedgerTrade[]).filter((r) =>
          (line.direction === 'in' ? IN_TYPES : OUT_TYPES).includes(r.type),
        );
  const gap = (line: MovementLine, r: LedgerTrade) => Math.abs(dayNumber(line.date) - dayNumber(r.date));
  const used = new Set<number>();

  // 1. One to one, equal quantity: as many rows as possible, then the smallest total date gap.
  // Rows of one security, direction and quantity compete only with each other.
  const groups = new Map<string, { rows: MovementLine[]; trades: Map<number, LedgerTrade> }>();
  for (const line of lines) {
    if (line.securityId === null) continue;
    const key = `${line.securityId}:${line.direction}:${D.parse(line.quantity)}`;
    const g = groups.get(key) ?? { rows: [], trades: new Map<number, LedgerTrade>() };
    g.rows.push(line);
    for (const r of candidates(line, MATCH_WINDOW.before, MATCH_WINDOW.after))
      if (D.parse(r.quantity) === D.parse(line.quantity)) g.trades.set(r.transactionId, r);
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    const trades = [...g.trades.values()];
    if (!trades.length) continue;
    const inWindow = (line: MovementLine, r: LedgerTrade) => {
      const d = dayNumber(line.date) - dayNumber(r.date);
      return d >= -MATCH_WINDOW.before && d <= MATCH_WINDOW.after;
    };
    const pick = assign(g.rows.map((line) => trades.map((r) => (inWindow(line, r) ? gap(line, r) : null))));
    pick.forEach((j, i) => {
      if (j === null) return;
      g.rows[i]!.match = [trades[j]!];
      used.add(trades[j]!.transactionId);
    });
  }

  // 2. Several trades of one day adding up to one row, nearest day first.
  for (const line of lines) {
    if (line.match) continue;
    const open = candidates(line, MATCH_WINDOW.before, MATCH_WINDOW.after).filter((r) => !used.has(r.transactionId));
    const days = [...new Set(open.map((r) => r.date))].sort((a, b) => gap(line, { date: a } as LedgerTrade) - gap(line, { date: b } as LedgerTrade));
    for (const day of days) {
      const pick = subsetSum(
        open.filter((r) => r.date === day),
        D.parse(line.quantity),
      );
      if (!pick || pick.length < 2) continue;
      line.match = pick;
      for (const r of pick) used.add(r.transactionId);
      break;
    }
  }

  // 3. Hints for what is left.
  for (const line of lines) {
    if (line.match) continue;
    line.near =
      candidates(line, NEAR_DAYS, NEAR_DAYS)
        .filter((r) => !used.has(r.transactionId) && D.parse(r.quantity) === D.parse(line.quantity))
        .sort((a, b) => gap(line, a) - gap(line, b))[0] ?? null;
  }
  return { matched: lines.filter((l) => l.match), missing: lines.filter((l) => !l.match) };
}

/** The CLI's report: both checks as text, and whether everything agreed. */
export function formatPassbookCheck(db: DB, books: Passbook[]): { text: string; ok: boolean } {
  const out: string[] = [];
  let ok = true;
  const q = (s: string) => D.format(D.parse(s), 0);
  for (const pb of books) {
    out.push(pb.kind === 'holdings' ? t('== 集保庫存資料 ==') : t('== 集保登摺資料 =='));
    for (const c of pb.checks) out.push(`✓ ${c}`);
    if (pb.kind === 'holdings') {
      const r = checkHoldings(db, pb);
      out.push(t('{asOf} 為止，{match} 支相符、{mismatch} 支不符', { asOf: r.asOf, match: r.match.length, mismatch: r.mismatch.length }));
      for (const l of r.mismatch) out.push(`✗ ${t('{code} {name}：存摺 {passbook} 股，帳上 {ledger} 股', { code: l.code, name: l.name, passbook: q(l.passbook), ledger: q(l.ledger) })}`);
      for (const l of r.ledgerOnly) out.push(`· ${t('{code} {name}：帳上 {ledger} 股，這份存摺沒有', { code: l.code, name: l.name, ledger: q(l.ledger) })}`);
      if (r.mismatch.length) ok = false;
    } else {
      const r = checkMovements(db, pb);
      out.push(t('{n} 筆異動，帳上找到 {matched} 筆，缺 {missing} 筆', { n: pb.movements.length, matched: r.matched.length, missing: r.missing.length }));
      for (const l of r.missing) {
        const what = `${l.date} ${l.code} ${l.name} ${l.memo} ${l.direction === 'in' ? '+' : '−'}${q(l.quantity)}`;
        out.push(
          `✗ ${what}  ` +
            (l.securityId === null
              ? t('帳上沒有這個證券')
              : l.near
                ? t('帳上 {date} 有股數相同的一筆（#{id}），日期可能記錯', { date: l.near.date, id: l.near.transactionId })
                : t('沒記')),
        );
      }
      if (r.missing.length) ok = false;
    }
  }
  return { text: out.join('\n'), ok };
}
