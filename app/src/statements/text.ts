/**
 * Small readers shared by the statement parsers: dates in the forms Taiwanese
 * issuers print (民國 115/07/07, 1150308, 2026/10/12, month/day with the year
 * left out), amounts through decimal.ts, and the line-kind keywords.
 */
import * as D from '../decimal.js';
import type { InstalmentInfo, LineKind } from './types.js';
import { t } from '../i18n/index.js';

const pad = (n: number) => String(n).padStart(2, '0');

function valid(y: number, m: number, d: number): string | null {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= last ? `${y}-${pad(m)}-${pad(d)}` : null;
}

/** `115/07/07` (ROC year) or `2026/07/07` -> ISO; null when it is not a date. */
export function slashDate(s: string): string | null {
  const m = /^(\d{3,4})\/(\d{1,2})\/(\d{1,2})$/.exec(s.trim());
  if (!m) return null;
  const y = Number(m[1]);
  return valid(y < 1911 ? y + 1911 : y, Number(m[2]), Number(m[3]));
}

/** `1150308` (ROC, compact) -> 2026-03-08. */
export function rocCompact(s: string): string | null {
  const m = /^(\d{3})(\d{2})(\d{2})$/.exec(s.trim());
  return m ? valid(Number(m[1]) + 1911, Number(m[2]), Number(m[3])) : null;
}

/**
 * `09/29` with the year left out: the year that puts the date on or before
 * the closing date and less than a year before it. Statements list purchases
 * from before the closing date only (an instalment's purchase can be months
 * earlier, still within the year).
 */
export function monthDay(s: string, closing: string): string | null {
  const m = /^(\d{1,2})\/(\d{1,2})$/.exec(s.trim());
  if (!m) return null;
  const cy = Number(closing.slice(0, 4));
  const mm = Number(m[1]);
  const dd = Number(m[2]);
  const same = valid(cy, mm, dd);
  // A payment or reward can post a few days after the closing date is printed.
  if (same && same <= addDays(closing, 10)) return same;
  return valid(cy - 1, mm, dd);
}

export function addDays(iso: string, n: number): string {
  return new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400_000).toISOString().slice(0, 10);
}

export function dayGap(a: string, b: string): number {
  return Math.abs(Math.round((Date.parse(a) - Date.parse(b)) / 86400_000));
}

/** `1,234` / `-1,234` / `+12,345` / `$1,234` / `NT$1,234` -> Dec. Throws on anything else. */
export function amount(s: string): D.Dec {
  const v = s.replace(/NT\$|\$|\s/g, '').replace(/^\+/, '');
  if (!/^-?[\d,]+(\.\d+)?$/.test(v)) throw new Error(t('金額格式不明：{raw}', { raw: JSON.stringify(s) }));
  return D.parse(v);
}

/** NFKC (full-width letters and digits to ASCII) and single spaces: how descriptions are compared and stored. */
export function normalize(s: string): string {
  return s.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

/**
 * The kind of a line from its description and sign. Issuers word these
 * differently, so this is a keyword list rather than a rule; a parser that
 * knows better sets the kind itself.
 */
export function classify(description: string, amt: D.Dec): LineKind {
  // Wrapped descriptions put spaces inside words (「國外交易 服務費」).
  const d = normalize(description).replace(/\s/g, '');
  if (/轉分期/.test(d)) return 'conversion';
  if (/第\s*\d+\s*\/\s*\d+\s*期|\d+\s*-\s*\d+\s*期|分期/.test(d)) return 'instalment';
  if (/國外交易(服務|手續)費|海外交易(服務|手續)費|FOREIGN TRANSACTION FEE/i.test(d)) return 'fx-fee';
  if (/自動扣繳|自扣|扣繳|繳款|已入帳.*謝謝|PAYMENT|感謝您的付款/i.test(d) && amt < 0n) return 'payment';
  if (/回饋|現金積點|紅利折抵|CASHBACK|REBATE/i.test(d)) return 'cashback';
  if (/減免|帳務調整|調整|折讓/.test(d)) return 'adjustment';
  if (/年費|手續費|違約金|循環利息|利息|滯納金|服務費/.test(d)) return amt < 0n ? 'adjustment' : 'fee';
  if (/退款|退貨|退費|REFUND/i.test(d) || amt < 0n) return 'refund';
  return 'purchase';
}

/** "第06/12期" or "3- 1 期" -> {period, of}. */
export function instalmentPeriod(description: string): Pick<InstalmentInfo, 'period' | 'of'> | null {
  const d = normalize(description);
  let m = /第\s*(\d+)\s*\/\s*(\d+)\s*期/.exec(d);
  if (m) return { period: Number(m[1]), of: Number(m[2]) };
  // SinoPac prints "3- 1 期": plan of 3, period 1.
  m = /(\d+)\s*-\s*(\d+)\s*期/.exec(d);
  if (m) return { period: Number(m[2]), of: Number(m[1]) };
  return null;
}

/** Split a layout line into cells on runs of two or more spaces. */
export function cells(line: string): string[] {
  return line.trim().split(/\s{2,}/).filter(Boolean);
}

/** The first match of `re` in the text, or null. */
export function find(text: string, re: RegExp): RegExpExecArray | null {
  return re.exec(text);
}
