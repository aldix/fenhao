/**
 * Card-statement parsers: the registry, issuer detection and the totals check.
 *
 * Adding an issuer: write `<issuer>.ts` exporting a `StatementParser` (see
 * types.ts and any parser here), add it to PARSERS, and add a synthetic
 * fixture in `scripts/statement-fixtures.ts`. `npm test` parses every fixture
 * and requires its lines to add up to the statement's own totals.
 */
import * as D from '../decimal.js';
import { cathay } from './cathay.js';
import { ctbc } from './ctbc.js';
import { dbs } from './dbs.js';
import { fubon } from './fubon.js';
import { hncb } from './hncb.js';
import { sinopac } from './sinopac.js';
import { taishin } from './taishin.js';
import type { ParsedStatement, StatementParser } from './types.js';
import { addDays } from './text.js';
import { listSep, t } from '../i18n/index.js';

function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const t = y * 12 + (m - 1) + n;
  const yy = Math.floor(t / 12);
  const mm = (t % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

export type { LineKind, ParsedStatement, StatementCard, StatementLine, StatementParser } from './types.js';

/** Order matters only when two parsers could claim the same text; detection is specific enough that none do. */
export const PARSERS: StatementParser[] = [ctbc, taishin, dbs, sinopac, cathay, fubon, hncb];

/** The caution shown with a statement read by a parser built from synthetic statements only; null otherwise. */
export function unverifiedNote(issuer: string): string | null {
  return PARSERS.find((p) => p.id === issuer)?.unverified
    ? t('這家的帳單版面還沒用真實帳單驗證過：只在測試帳本試，先別匯入正式帳本。')
    : null;
}

/** The issuers as shown to the user, an unverified layout marked as such. */
export function issuerNames(): string[] {
  return PARSERS.map((p) => t(p.name) + (p.unverified ? t('（版面未經真實帳單驗證）') : ''));
}

export function detectIssuer(text: string): StatementParser | null {
  return PARSERS.find((p) => p.detect(text)) ?? null;
}

/**
 * Some issuers embed fonts whose text comes out as glyph names
 * (`/UNIC0031/UNIC0035`); those are code points.
 */
export function cleanText(text: string): string {
  return text.replace(/\/UNIC([0-9A-Fa-f]{4})/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16))).replace(/\r/g, '');
}

export function parseStatementText(text: string): ParsedStatement {
  const clean = cleanText(text);
  const p = detectIssuer(clean);
  if (!p) throw new Error(t('認不出是哪一家的信用卡帳單（支援：{issuers}）', { issuers: issuerNames().join(listSep()) }));
  const s = p.parse(clean);
  // Not every issuer prints the period: it starts the day after the previous closing date.
  if (!s.periodStart) s.periodStart = addDays(addMonths(s.closingDate, -1), 1);
  return s;
}

export interface TotalsCheck {
  label: string;
  expected: D.Dec;
  actual: D.Dec;
  ok: boolean;
}

/**
 * The parse checked against the statement itself: the lines must add up to
 * the change in balance (本期應繳 − 上期應繳), and each card's lines to the
 * subtotal printed for it. A failing check means a line was missed or misread,
 * so nothing from that parse should be trusted blindly.
 */
export function checkTotals(s: ParsedStatement): TotalsCheck[] {
  const out: TotalsCheck[] = [];
  const sum = (xs: Array<{ amount: D.Dec }>) => xs.reduce((a, l) => a + l.amount, D.ZERO);
  if (s.previousBalance !== null) {
    const expected = s.closingBalance - s.previousBalance;
    const actual = sum(s.lines);
    out.push({ label: t('明細合計 = 本期應繳 − 上期應繳'), expected, actual, ok: expected === actual });
  }
  for (const c of s.cards) {
    if (c.subtotal === null) continue;
    const actual = sum(s.lines.filter((l) => l.cardLast4 === c.last4 && l.kind !== 'payment'));
    out.push({ label: t('卡號末四碼 {last4} 小計', { last4: c.last4 }), expected: c.subtotal, actual, ok: actual === c.subtotal });
  }
  return out;
}
