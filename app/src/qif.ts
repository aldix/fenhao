/**
 * QIF (Quicken Interchange Format), as written by Quicken, MS Money and most
 * programs that export "to Quicken": a line-per-field text file.
 *
 *   !Type:Bank / Cash / CCard / Oth A / Oth L    one register's transactions
 *   !Type:Invst                                  an investment register (actions)
 *   !Account                                     names the register that follows,
 *                                                or (inside !Option:AutoSwitch) lists accounts
 *   !Type:Cat / Security / Prices                category list, securities, prices
 *   !Type:Class / Memorized                      classes, memorized templates (not entries)
 *
 * Each record is a run of lines, one field per line (first character is the
 * field code), ended by `^`. Splits are `S` (category or [account]), `E`
 * (memo) and `$` (amount) triples.
 *
 * What the format leaves open, and what is done about it:
 *   - Dates: `1/5'26` (Quicken: an apostrophe means 20xx), `01/05/2026`,
 *     `5/1/2026` (day first), `2026-01-05`. The order is detected when one
 *     component is over 12; otherwise M/D/Y is assumed and the preview says the
 *     order could not be detected. A two-digit year after `/` is 19xx from 70
 *     up, else 20xx.
 *   - Amounts: thousands separators, a comma decimal (detected or chosen).
 *   - Encoding: UTF-8, Big5 or Windows-1252 (detected or chosen).
 *   - Currency: QIF has none; each account gets the ledger's base currency
 *     unless the preview says otherwise.
 *   - A transfer is in both registers (`L[Savings]` in Checking and
 *     `L[Checking]` in Savings). The two are matched (same date, opposite
 *     amount; then same date and direction when the currencies differ) and
 *     written once.
 */
import { createHash } from 'node:crypto';
import * as D from './decimal.js';
import { parseAmount } from './csv-import.js';
import {
  categoryName,
  decodeText,
  pseudoCategory,
  type Book,
  type Effect,
  type Expected,
  type Row,
  type SkippedEntry,
  type SrcAccount,
  type SrcCategory,
  type SrcEntry,
  type SrcSecurity,
  type TextEncoding,
} from './book-import.js';
import { N_, t, tc, tn } from './i18n/index.js';

export type QifDateFormat = 'auto' | 'mdy' | 'dmy' | 'ymd';

export interface QifOptions {
  encoding?: TextEncoding;
  dateFormat?: QifDateFormat;
  decimal?: 'auto' | '.' | ',';
  /** Name for the register of a file that does not name its account (single-account exports). */
  accountName?: string;
}

interface Rec {
  line: number;
  fields: Array<[string, string]>;
}

interface Register {
  account: string;
  type: string;
  recs: Rec[];
}

const BANK_TYPES: Record<string, { cls: string; deposit: boolean }> = {
  bank: { cls: 'cash', deposit: true },
  cash: { cls: 'cash', deposit: false },
  ccard: { cls: 'credit', deposit: false },
  'oth a': { cls: 'other', deposit: false },
  'oth l': { cls: 'loan', deposit: false },
};
const INVEST_TYPES = new Set(['invst', 'port', '401(k)/403(b)', '401(k)', 'mutual']);

// ---------------------------------------------------------------------------
// Dates and amounts

interface RawDate {
  parts: [number, number, number];
  apostrophe: boolean;
  ymd: boolean;
  yearDigits: number;
}

function splitDate(raw: string): RawDate | null {
  const s = raw.trim().replace(/\s+/g, '');
  const apostrophe = s.includes("'");
  const m = /^(\d{1,4})[/.\-'](\d{1,2})[/.\-'](\d{1,4})$/.exec(s);
  if (!m) return null;
  const a = m[1]!;
  return {
    parts: [Number(a), Number(m[2]), Number(m[3])],
    apostrophe,
    ymd: a.length === 4,
    yearDigits: a.length === 4 ? 4 : m[3]!.length,
  };
}

/** M/D/Y, D/M/Y or Y-M-D -> YYYY-MM-DD, or null. */
export function qifDate(raw: string, fmt: Exclude<QifDateFormat, 'auto'>): string | null {
  const r = splitDate(raw);
  if (!r) return null;
  let [y, m, d] = [0, 0, 0];
  if (r.ymd || fmt === 'ymd') [y, m, d] = r.parts;
  else if (fmt === 'mdy') [m, d, y] = r.parts;
  else [d, m, y] = r.parts;
  if (y < 100) y += r.apostrophe ? 2000 : y >= 70 ? 1900 : 2000;
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1) return null;
  if (d > new Date(Date.UTC(y, m, 0)).getUTCDate()) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** The order the dates are written in: decided by any component over 12, else M/D/Y and ambiguous. */
export function detectDateFormat(raws: string[]): { format: Exclude<QifDateFormat, 'auto'>; ambiguous: boolean } {
  let dayFirst = false;
  let monthFirst = false;
  let anyNonYmd = false;
  for (const raw of raws) {
    const r = splitDate(raw);
    if (!r || r.ymd) continue;
    anyNonYmd = true;
    if (r.parts[0] > 12) dayFirst = true;
    if (r.parts[1] > 12) monthFirst = true;
  }
  if (!anyNonYmd) return { format: 'ymd', ambiguous: false };
  if (dayFirst && !monthFirst) return { format: 'dmy', ambiguous: false };
  if (monthFirst && !dayFirst) return { format: 'mdy', ambiguous: false };
  return { format: 'mdy', ambiguous: !(dayFirst && monthFirst) ? true : true };
}

/** QIF amount: thousands separators, a leading minus; old files write fractions as "12 1/2". */
export function qifAmount(raw: string, decimal: '.' | ','): D.Dec | null {
  const s = raw.trim();
  if (!s) return null;
  const frac = /^(-?)(\d+) (\d+)\/(\d+)$/.exec(s);
  if (frac) {
    const whole = D.parse(frac[2]!) + D.div(D.parse(frac[3]!), D.parse(frac[4]!));
    return frac[1] ? -whole : whole;
  }
  return parseAmount(s, decimal, decimal === '.' ? ',' : '.');
}

function detectDecimal(raws: string[]): '.' | ',' {
  const comma = raws.some((a) => /\d,\d{1,2}$/.test(a.trim()));
  const dot = raws.some((a) => /\d\.\d{1,2}$/.test(a.trim()));
  return comma && !dot ? ',' : '.';
}

// ---------------------------------------------------------------------------
// Reading the file into sections

interface Scan {
  registers: Register[];
  accountList: Map<string, { type: string; stated: string | null; desc: string }>;
  cats: Map<string, boolean | null>;
  securities: Array<{ name: string; symbol: string | null; type: string }>;
  prices: Array<{ line: number; cells: string[] }>;
  memorized: number;
  classes: number;
  otherSections: Map<string, number>;
}

function scan(text: string, defaultAccount: string): Scan {
  const out: Scan = { registers: [], accountList: new Map(), cats: new Map(), securities: [], prices: [], memorized: 0, classes: 0, otherSections: new Map() };
  const lines = text.split(/\r\n|\r|\n/);
  let section = '';
  let autoSwitch = false;
  let current: { name: string; type: string } | null = null;
  let reg: Register | null = null;
  let rec: Rec | null = null;
  const flush = () => {
    if (!rec) return;
    const r = rec;
    rec = null;
    if (!r.fields.length) return;
    const f = (c: string) => r.fields.find(([k]) => k === c)?.[1] ?? '';
    switch (section) {
      case 'account': {
        const name = f('N').trim();
        if (!name) return;
        const prev = out.accountList.get(name);
        out.accountList.set(name, { type: f('T').trim() || prev?.type || '', stated: f('B').trim() || prev?.stated || null, desc: f('D') });
        if (!autoSwitch) current = { name, type: f('T').trim() };
        return;
      }
      case 'cat': {
        const name = f('N').trim();
        if (name) out.cats.set(name, r.fields.some(([k]) => k === 'I') ? true : r.fields.some(([k]) => k === 'E') ? false : null);
        return;
      }
      case 'security':
        out.securities.push({ name: f('N').trim(), symbol: f('S').trim() || null, type: f('T').trim() });
        return;
      case 'memorized':
        out.memorized++;
        return;
      case 'class':
        out.classes++;
        return;
      case 'register':
        reg!.recs.push(r);
        return;
      default:
        out.otherSections.set(section, (out.otherSections.get(section) ?? 0) + 1);
    }
  };
  lines.forEach((raw, i) => {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) return;
    if (line.startsWith('!')) {
      flush();
      const h = line.slice(1).trim().toLowerCase();
      if (h === 'option:autoswitch') {
        autoSwitch = true;
        return;
      }
      if (h === 'clear:autoswitch') {
        autoSwitch = false;
        return;
      }
      if (h === 'account') {
        section = 'account';
        return;
      }
      const t = /^type:(.*)$/.exec(h)?.[1]?.trim() ?? h;
      if (BANK_TYPES[t] || INVEST_TYPES.has(t)) {
        section = 'register';
        const acc = current ?? { name: defaultAccount, type: t };
        reg = { account: acc.name, type: t, recs: [] };
        out.registers.push(reg);
      } else if (t === 'cat') section = 'cat';
      else if (t === 'class') section = 'class';
      else if (t === 'memorized') section = 'memorized';
      else if (t === 'security') section = 'security';
      else if (t === 'prices') section = 'prices';
      else section = `!${line.slice(1).trim()}`;
      return;
    }
    if (line.trim() === '^') {
      flush();
      return;
    }
    if (section === 'prices') {
      // "SYMBOL",12.50,"1/5'26"
      const cells = [...line.matchAll(/"([^"]*)"|([^,]+)/g)].map((m) => (m[1] ?? m[2] ?? '').trim());
      out.prices.push({ line: i + 1, cells });
      return;
    }
    if (!rec) rec = { line: i + 1, fields: [] };
    rec.fields.push([line[0]!, line.slice(1)]);
  });
  flush();
  return out;
}

// ---------------------------------------------------------------------------
// Categories and transfers in an L / S field

function parseL(raw: string): { transfer: string | null; category: string | null; hasClass: boolean } {
  let s = raw.trim();
  if (!s || s === '--Split--') return { transfer: null, category: null, hasClass: false };
  // `/Class` follows the category or the bracket.
  let hasClass = false;
  const br = /^\[([^\]]*)\](?:\/(.*))?$/.exec(s);
  if (br) return { transfer: br[1]!.trim(), category: null, hasClass: !!br[2] };
  const slash = s.indexOf('/');
  if (slash >= 0) {
    hasClass = true;
    s = s.slice(0, slash);
  }
  return { transfer: null, category: s.trim() || null, hasClass };
}

// ---------------------------------------------------------------------------
// Investment actions

interface ActionSpec {
  /** Sign of T on the investment account's cash (the file's own balance). */
  cash: -1 | 0 | 1;
  /** Sign of Q on the holding; 'unknown' for a split the file does not quantify. */
  shares: -1 | 0 | 1 | 'unknown';
  /** For the X variants: does the money come in from (+1) or go out to (-1) the linked account. */
  link?: -1 | 1;
  supported: boolean;
  reason?: string;
}

const ACTIONS: Record<string, ActionSpec> = {
  buy: { cash: -1, shares: 1, supported: true },
  buyx: { cash: 0, shares: 1, link: 1, supported: true },
  sell: { cash: 1, shares: -1, supported: true },
  sellx: { cash: 0, shares: -1, link: -1, supported: true },
  div: { cash: 1, shares: 0, supported: true },
  divx: { cash: 0, shares: 0, link: -1, supported: true },
  intinc: { cash: 1, shares: 0, supported: true },
  intincx: { cash: 0, shares: 0, link: -1, supported: true },
  cglong: { cash: 1, shares: 0, supported: true },
  cglongx: { cash: 0, shares: 0, link: -1, supported: true },
  cgshort: { cash: 1, shares: 0, supported: true },
  cgshortx: { cash: 0, shares: 0, link: -1, supported: true },
  cgmid: { cash: 1, shares: 0, supported: true },
  cgmidx: { cash: 0, shares: 0, link: -1, supported: true },
  miscinc: { cash: 1, shares: 0, supported: true },
  miscincx: { cash: 0, shares: 0, link: -1, supported: true },
  miscexp: { cash: -1, shares: 0, supported: true },
  miscexpx: { cash: 0, shares: 0, link: 1, supported: true },
  margint: { cash: -1, shares: 0, supported: true },
  margintx: { cash: 0, shares: 0, link: 1, supported: true },
  rtrncap: { cash: 1, shares: 0, supported: true },
  rtrncapx: { cash: 0, shares: 0, link: -1, supported: true },
  xin: { cash: 1, shares: 0, supported: true },
  contrib: { cash: 1, shares: 0, supported: true },
  xout: { cash: -1, shares: 0, supported: true },
  withdrwl: { cash: -1, shares: 0, supported: true },
  cash: { cash: 1, shares: 0, supported: true },
  reinvdiv: { cash: 0, shares: 1, supported: true },
  reinvint: { cash: 0, shares: 1, supported: true },
  reinvlg: { cash: 0, shares: 1, supported: true },
  reinvsh: { cash: 0, shares: 1, supported: true },
  reinvmd: { cash: 0, shares: 1, supported: true },
  shrsin: { cash: 0, shares: 1, supported: true },
  shrsout: { cash: 0, shares: -1, supported: true },
  stksplit: { cash: 0, shares: 'unknown', supported: false, reason: N_('股票分割（StkSplit）：QIF 沒有一致的比例寫法，請匯入後用「增加股數」補上') },
  shtsell: { cash: 1, shares: -1, supported: false, reason: N_('放空（ShtSell）：分毫沒有空頭部位') },
  cvrshrt: { cash: -1, shares: 1, supported: false, reason: N_('回補（CvrShrt）：分毫沒有空頭部位') },
  grant: { cash: 0, shares: 0, supported: false, reason: N_('員工認股權授予（Grant）：不是持股') },
  vest: { cash: 0, shares: 0, supported: false, reason: N_('認股權既得（Vest）：不是持股') },
  exercise: { cash: 0, shares: 0, supported: false, reason: N_('履約（Exercise）：請匯入後記成買進') },
  expire: { cash: 0, shares: 0, supported: false, reason: N_('認股權失效（Expire）') },
  reminder: { cash: 0, shares: 0, supported: false, reason: N_('提醒（Reminder）：不是交易') },
};

function incomeCategory(action: string): string {
  if (/^(cg|reinvlg|reinvsh|reinvmd)/.test(action)) return '@capgain';
  if (/^(intinc|reinvint)/.test(action)) return '@interest';
  return '@dividend';
}

// ---------------------------------------------------------------------------
// The parser

interface Leg {
  entry: SrcEntry;
  /** The register the leg is in. */
  account: string;
  other: string;
  /** Signed effect on `account`. */
  amount: D.Dec;
  date: string;
  memo: string | null;
  matched: boolean;
  /** The transfer row this leg became or was merged into. */
  row: Row | null;
}

export function parseQif(bytes: Uint8Array, opts: QifOptions = {}): Book {
  const { text, encoding } = decodeText(bytes, opts.encoding ?? 'auto');
  if (!/^\s*!/m.test(text)) throw new Error(t('這不是 QIF 檔：找不到任何 !Type 或 !Account 標頭'));
  const defaultAccount = (opts.accountName ?? '').trim() || t('QIF 匯入');
  const s = scan(text, defaultAccount);
  if (!s.registers.length) throw new Error(t('QIF 檔裡沒有任何帳戶的交易（!Type:Bank、!Type:Invst…）'));

  const allDates = s.registers.flatMap((r) => r.recs.map((x) => x.fields.find(([k]) => k === 'D')?.[1] ?? ''));
  const det = detectDateFormat(allDates);
  const dateFormat = opts.dateFormat && opts.dateFormat !== 'auto' ? opts.dateFormat : det.format;
  const amounts = s.registers.flatMap((r) => r.recs.flatMap((x) => x.fields.filter(([k]) => 'TU$IQO'.includes(k)).map(([, v]) => v)));
  const decimal = opts.decimal && opts.decimal !== 'auto' ? opts.decimal : detectDecimal(amounts);

  const notes: string[] = [];
  const skipped: SkippedEntry[] = [];
  const entries: SrcEntry[] = [];
  const legs: Leg[] = [];
  const expected = new Map<string, Expected>();
  const exp = (acc: string): Expected => {
    if (!expected.has(acc)) expected.set(acc, { cash: D.ZERO, shares: new Map(), unknownShares: new Set() });
    return expected.get(acc)!;
  };
  const registerNames = new Set(s.registers.map((r) => r.account));
  const referenced = new Set<string>();
  const catUse = new Map<string, D.Dec>();
  const categories = new Map<string, SrcCategory>();
  const securities = new Map<string, SrcSecurity>();
  const pseudo = new Set<string>();
  let classes = 0;
  let zero = 0;
  const uidCount = new Map<string, number>();
  const uidFor = (parts: unknown[]) => {
    const h = createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 20);
    const n = uidCount.get(h) ?? 0;
    uidCount.set(h, n + 1);
    return `qif:${h}:${n}`;
  };
  const useCat = (path: string | null, amount: D.Dec): string | null => {
    if (!path) return null;
    if (path.startsWith('@')) {
      pseudo.add(path);
      return path;
    }
    const key = `cat:${path}`;
    catUse.set(key, (catUse.get(key) ?? D.ZERO) + amount);
    if (!categories.has(key)) categories.set(key, { key, path, proposed: '', income: s.cats.get(path) ?? null });
    return key;
  };
  const security = (y: string, invAccount: string): string => {
    const key = `sec:${y}`;
    if (!securities.has(key)) {
      const listed = s.securities.find((x) => x.name === y || (x.symbol && x.symbol === y));
      securities.set(key, {
        key,
        name: listed?.name || y,
        symbol: listed?.symbol ?? null,
        exchange: null,
        currency: null,
        fund: /fund|基金/i.test(listed?.type ?? ''),
      });
    }
    void invAccount;
    return key;
  };

  for (const reg of s.registers) {
    const invest = INVEST_TYPES.has(reg.type);
    const A = reg.account;
    exp(A);
    for (const r of reg.recs) {
      const f = (c: string) => r.fields.find(([k]) => k === c)?.[1] ?? '';
      const ref = t('{account}，第 {line} 行', { account: A, line: r.line });
      const date = qifDate(f('D'), dateFormat);
      if (!date) {
        skipped.push({ ref, date: null, reason: f('D').trim() ? t('日期看不懂：「{raw}」（日期格式 {format}）', { raw: f('D').trim(), format: dateFormat.toUpperCase() }) : t('沒有日期'), effects: [] });
        continue;
      }
      const num = (c: string) => {
        const v = f(c);
        try {
          return v.trim() ? qifAmount(v, decimal) : null;
        } catch {
          return null;
        }
      };
      const payee = f('P').trim() || null;
      const memo = f('M').trim() || null;
      if (!invest) {
        const total = num('T') ?? num('U');
        if (total === null) {
          skipped.push({ ref, date, reason: f('T').trim() ? t('金額看不懂：「{raw}」', { raw: f('T').trim() }) : t('沒有金額'), effects: [] });
          continue;
        }
        // Raw expected: the register total, plus what it says a referenced-only account received.
        exp(A).cash += total;
        type Piece = { cat: ReturnType<typeof parseL>; amount: D.Dec; memo: string | null };
        const pieces: Piece[] = [];
        let cur: Piece | null = null;
        for (const [k, v] of r.fields) {
          if (k === 'S') {
            cur = { cat: parseL(v), amount: D.ZERO, memo: null };
            pieces.push(cur);
          } else if (k === 'E' && cur) cur.memo = v.trim() || null;
          else if (k === '$' && cur) {
            try {
              cur.amount = qifAmount(v, decimal) ?? D.ZERO;
            } catch {
              cur.amount = D.ZERO;
            }
          }
        }
        if (!pieces.length) pieces.push({ cat: parseL(f('L')), amount: total, memo: null });
        else {
          const rest = total - D.sum(pieces.map((p) => p.amount));
          if (rest !== D.ZERO) {
            pieces.push({ cat: { transfer: null, category: null, hasClass: false }, amount: rest, memo: t('分割合計與總額的差額') });
            notes.push(t('{ref}：分割加總與總額差 {diff}，差額記成未分類', { ref, diff: D.toString(rest, 2) }));
          }
        }
        for (const p of pieces) {
          if (p.cat.hasClass) classes++;
          if (p.cat.transfer && p.cat.transfer !== A && !registerNames.has(p.cat.transfer)) {
            referenced.add(p.cat.transfer);
            exp(p.cat.transfer).cash -= p.amount;
          }
        }
        if (total === D.ZERO && pieces.every((p) => p.amount === D.ZERO)) {
          zero++;
          continue;
        }
        const entry: SrcEntry = {
          ref,
          uid: uidFor([A, date, D.toString(total), payee, memo, f('N'), r.fields.filter(([k]) => 'LS$E'.includes(k))]),
          date,
          payee,
          memo,
          rows: [],
          pair: false,
        };
        const catPieces = pieces.filter((p) => !p.cat.transfer);
        if (catPieces.length) {
          entry.rows.push({
            kind: 'cat',
            account: A,
            amount: D.sum(catPieces.map((p) => p.amount)),
            splits: catPieces.map((p) => ({ category: useCat(p.cat.category, p.amount), amount: p.amount, memo: p.memo })),
          });
        }
        for (const p of pieces.filter((x) => x.cat.transfer)) {
          if (p.cat.transfer === A) entry.rows.push({ kind: 'opening', account: A, amount: p.amount });
          else legs.push({ entry, account: A, other: p.cat.transfer!, amount: p.amount, date, memo: p.memo, matched: false, row: null });
        }
        entries.push(entry);
        continue;
      }

      // Investment register.
      const actionRaw = f('N').trim();
      const action = actionRaw.toLowerCase();
      const spec = ACTIONS[action];
      const T = num('T') ?? num('U') ?? D.ZERO;
      const q = num('Q') ?? D.ZERO;
      const price = num('I');
      const c = num('O') ?? D.ZERO;
      const y = f('Y').trim();
      const L = parseL(f('L'));
      if (L.hasClass) classes++;
      const xfer = num('$') ?? T;
      const sec = y ? security(y, A) : null;
      // Raw expected, from the action table alone.
      if (spec) {
        exp(A).cash += BigInt(spec.cash) * T;
        if (sec && spec.shares === 'unknown') exp(A).unknownShares.add(sec);
        else if (sec && spec.shares !== 0) exp(A).shares.set(sec, (exp(A).shares.get(sec) ?? D.ZERO) + BigInt(spec.shares) * q);
        if (spec.link && L.transfer && L.transfer !== A && !registerNames.has(L.transfer)) {
          referenced.add(L.transfer);
          exp(L.transfer).cash -= BigInt(spec.link) * xfer;
        }
        if (['xin', 'xout', 'contrib', 'withdrwl', 'cash'].includes(action) && L.transfer && L.transfer !== A && !registerNames.has(L.transfer)) {
          referenced.add(L.transfer);
          exp(L.transfer).cash -= BigInt(spec.cash) * T;
        }
      }
      if (!spec || !spec.supported) {
        const effects: Effect[] = [];
        if (spec) {
          if (spec.cash) effects.push({ account: A, cash: BigInt(spec.cash) * T });
          if (sec && typeof spec.shares === 'number' && spec.shares) effects.push({ account: A, cash: D.ZERO, security: sec, shares: BigInt(spec.shares) * q });
        }
        skipped.push({
          ref,
          date,
          reason: spec?.reason ? t(spec.reason) : t('不認得的投資動作「{action}」，沒有匯入', { action: actionRaw || t('（空白）') }),
          effects,
          unknownShares: sec && spec?.shares === 'unknown' ? [{ account: A, security: sec }] : undefined,
        });
        continue;
      }
      const needsSec = ['buy', 'buyx', 'sell', 'sellx', 'shrsin', 'shrsout'].includes(action) || action.startsWith('reinv');
      if (needsSec && !sec) {
        skipped.push({ ref, date, reason: t('{action} 沒有標的（Y 欄）', { action: actionRaw }), effects: spec.cash ? [{ account: A, cash: BigInt(spec.cash) * T }] : [] });
        continue;
      }
      if (spec.link && !L.transfer) {
        skipped.push({ ref, date, reason: t('{action} 沒有寫轉出入的帳戶（L 欄應是 [帳戶]）', { action: actionRaw }), effects: spec.cash ? [{ account: A, cash: BigInt(spec.cash) * T }] : [] });
        continue;
      }
      const entry: SrcEntry = {
        ref,
        uid: uidFor([A, date, actionRaw, y, D.toString(T), D.toString(q), payee, memo, f('L'), f('$')]),
        date,
        payee,
        memo,
        rows: [],
        pair: true,
      };
      const base = action.replace(/x$/, '');
      const px = (gross: D.Dec) => (price !== null && price > 0n ? price : q !== D.ZERO ? D.div(gross, q) : D.ZERO);
      const income = (cat: string) => {
        const key = useCat(cat, T);
        if (sec) entry.rows.push({ kind: 'trade', account: A, security: sec, type: 'dividend', quantity: D.ZERO, price: D.ZERO, commission: D.ZERO, amount: T, category: key });
        else entry.rows.push({ kind: 'cat', account: A, amount: T, splits: [{ category: key, amount: T, memo: null }] });
      };
      const catOrNull = () => (L.transfer ? null : L.category);
      switch (base) {
        case 'buy':
          entry.rows.push({ kind: 'trade', account: A, security: sec!, type: 'buy', quantity: q, price: px(T - c), commission: c, amount: -T, category: null });
          break;
        case 'sell':
          entry.rows.push({ kind: 'trade', account: A, security: sec!, type: 'sell', quantity: q, price: px(T + c), commission: c, amount: T, category: null });
          break;
        case 'div':
        case 'cglong':
        case 'cgshort':
        case 'cgmid':
        case 'intinc':
          income(incomeCategory(action));
          break;
        case 'rtrncap':
          entry.rows.push({ kind: 'cat', account: A, amount: T, splits: [{ category: useCat('@rtrncap', T), amount: T, memo: null }] });
          break;
        case 'miscinc':
          entry.rows.push({ kind: 'cat', account: A, amount: T, splits: [{ category: useCat(catOrNull(), T), amount: T, memo: null }] });
          break;
        case 'miscexp':
        case 'margint':
          entry.rows.push({ kind: 'cat', account: A, amount: -T, splits: [{ category: useCat(catOrNull(), -T), amount: -T, memo: null }] });
          break;
        case 'reinvdiv':
        case 'reinvint':
        case 'reinvlg':
        case 'reinvsh':
        case 'reinvmd':
          income(incomeCategory(action));
          entry.rows.push({ kind: 'trade', account: A, security: sec!, type: 'buy', quantity: q, price: px(T - c), commission: c, amount: -T, category: null });
          break;
        case 'shrsin':
          entry.rows.push({ kind: 'trade', account: A, security: sec!, type: 'add_shares', quantity: q, price: price ?? D.ZERO, commission: D.ZERO, amount: D.ZERO, category: null });
          notes.push(t('{ref}：ShrsIn 記成「增加股數」，成本為 0（分毫的 add_shares 沒有成本；原始成本 {cost}）', { ref, cost: D.toString(T, 2) }));
          break;
        case 'shrsout':
          entry.rows.push({ kind: 'trade', account: A, security: sec!, type: 'remove_shares', quantity: q, price: price ?? D.ZERO, commission: D.ZERO, amount: D.ZERO, category: null });
          break;
        case 'xin':
        case 'contrib':
        case 'xout':
        case 'withdrwl':
        case 'cash': {
          const signed = BigInt(spec.cash) * T;
          if (L.transfer === A) entry.rows.push({ kind: 'opening', account: A, amount: signed });
          else if (L.transfer) legs.push({ entry, account: A, other: L.transfer, amount: signed, date, memo: null, matched: false, row: null });
          else entry.rows.push({ kind: 'cat', account: A, amount: signed, splits: [{ category: useCat(L.category, signed), amount: signed, memo: null }] });
          entry.pair = false;
          break;
        }
      }
      if (spec.link && L.transfer) {
        if (L.transfer === A) entry.rows.push({ kind: 'opening', account: A, amount: BigInt(spec.link) * xfer });
        else legs.push({ entry, account: A, other: L.transfer, amount: BigInt(spec.link) * xfer, date, memo: null, matched: false, row: null });
      }
      entries.push(entry);
    }
  }

  // Match transfer legs across registers: first same date and opposite amount,
  // then (different currencies) same date and opposite direction when unique.
  const open = (l: Leg, m: Leg) => !m.matched && m !== l && m.account === l.other && m.other === l.account && m.date === l.date;
  for (const exact of [true, false]) {
    for (const l of legs) {
      if (l.matched || !registerNames.has(l.other)) continue;
      const cands = legs.filter((m) => open(l, m) && (exact ? m.amount === -l.amount : m.amount !== D.ZERO && m.amount < 0n !== l.amount < 0n));
      if (!cands.length || (!exact && cands.length !== 1)) continue;
      const m = cands[0]!;
      l.matched = m.matched = true;
      // The row lives with the trade when one side is a trade (BuyX and its funding), else with the first leg.
      const ownerLeg = m.entry.rows.some((r) => r.kind === 'trade') && !l.entry.rows.some((r) => r.kind === 'trade') ? m : l;
      const otherLeg = ownerLeg === l ? m : l;
      const out = l.amount < 0n ? l : m;
      const inn = out === l ? m : l;
      const row: Row = { kind: 'transfer', from: out.account, to: inn.account, amount: -out.amount, toAmount: inn.amount, memo: ownerLeg.memo ?? otherLeg.memo };
      ownerLeg.entry.rows.push(row);
      ownerLeg.row = otherLeg.row = row;
    }
  }
  let unmatched = 0;
  for (const l of legs) {
    if (l.matched) continue;
    if (registerNames.has(l.other)) unmatched++;
    const row: Row =
      l.amount < 0n
        ? { kind: 'transfer', from: l.account, to: l.other, amount: -l.amount, toAmount: -l.amount, memo: l.memo }
        : { kind: 'transfer', from: l.other, to: l.account, amount: l.amount, toAmount: l.amount, memo: l.memo };
    l.entry.rows.push(row);
    l.row = row;
  }
  if (unmatched)
    notes.push(tn('{n} 筆轉帳在對方帳戶的明細裡找不到對應的一筆：照這一邊匯入，對方帳戶的對帳會顯示差額', unmatched));
  // An entry whose only content was a leg merged into another entry has nothing left to write.
  const kept = entries.filter((e) => e.rows.length);

  // Categories: income/expense from the category list, else from how they were used.
  for (const [key, c] of categories) {
    const income = c.income ?? (catUse.get(key) ?? D.ZERO) > 0n;
    c.income = income;
    c.proposed = categoryName(c.path.split(':'), income ? tc('root', '收入') : tc('root', '支出'));
  }
  const cats = [...categories.values(), ...[...pseudo].map((k) => pseudoCategory(k))];

  // Accounts: registers, then accounts only named in brackets.
  const accounts: SrcAccount[] = [];
  const seen = new Set<string>();
  for (const name of [...s.registers.map((r) => r.account), ...referenced]) {
    if (seen.has(name)) continue;
    seen.add(name);
    const listed = s.accountList.get(name);
    const regType = s.registers.find((r) => r.account === name)?.type ?? (listed?.type ?? '').toLowerCase();
    const ty = (listed?.type || regType || '').toLowerCase();
    const bank = BANK_TYPES[ty] ?? BANK_TYPES[regType];
    const invest = INVEST_TYPES.has(ty) || INVEST_TYPES.has(regType);
    let stated: D.Dec | null = null;
    try {
      stated = listed?.stated ? qifAmount(listed.stated, decimal) : null;
    } catch {
      stated = null;
    }
    accounts.push({
      key: name,
      referencedOnly: !registerNames.has(name),
      name: name.slice(0, 60),
      path: registerNames.has(name) ? name : t('{name}（只出現在轉帳裡）', { name }),
      type: listed?.type || regType || t('轉帳對象'),
      assetClass: invest ? 'equity' : bank?.cls ?? 'cash',
      currency: null,
      deposit: bank?.deposit ?? false,
      stated,
    });
    exp(name);
  }
  for (const [name] of s.accountList) if (!seen.has(name)) notes.push(t('帳戶「{name}」列在帳戶清單裡但沒有任何交易，沒有建立', { name }));

  // Prices: "SYMBOL", price, date.
  const prices: Book['prices'] = [];
  let unmatchedPrices = 0;
  for (const p of s.prices) {
    const [sym = '', px = '', d = ''] = p.cells;
    const sec = [...securities.values()].find((x) => x.symbol === sym || x.name === sym);
    const date = qifDate(d, dateFormat);
    let price: D.Dec | null = null;
    try {
      price = qifAmount(px, decimal);
    } catch {
      price = null;
    }
    if (!sec || !date || price === null) {
      unmatchedPrices++;
      continue;
    }
    prices.push({ security: sec.key, date, price });
  }
  if (unmatchedPrices) notes.push(tn('{n} 筆價格對不到有交易的標的或看不懂，沒有匯入（價格不影響餘額）', unmatchedPrices));
  if (classes) notes.push(tn('{n} 個欄位帶有 Class（/類別）：分毫沒有 Class，只用分類', classes));
  if (s.memorized) notes.push(tn('{n} 筆記憶交易（Memorized）是範本，不是帳，沒有匯入', s.memorized));
  if (s.classes) notes.push(tn('Class 清單 {n} 筆沒有匯入', s.classes));
  if (zero) notes.push(tn('{n} 筆金額為 0 的交易沒有匯入（不影響餘額）', zero));
  for (const [sec, n] of s.otherSections) notes.push(tn('{section} 區段 {n} 筆沒有匯入（分毫不認得這種內容）', n, { section: sec }));

  return {
    format: 'qif',
    accounts,
    categories: cats,
    securities: [...securities.values()],
    prices,
    fx: [],
    entries: kept,
    skipped,
    notes,
    expected,
    detected: { encoding, dateFormat, dateAmbiguous: (!opts.dateFormat || opts.dateFormat === 'auto') && det.ambiguous, decimal },
  };
}
