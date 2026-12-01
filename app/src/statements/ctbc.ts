/**
 * CTBC Bank (中國信託) credit-card statements.
 *
 * The e-statement embeds Type 3 fonts with no Unicode map, so text extraction
 * loses every CJK character -- labels and merchant names alike -- but keeps
 * every number, which is enough to reconcile. What is recognised by position:
 *
 *   - the summary row `closing-date previous new 0 paid 0 +total` (ROC dates);
 *   - right below it, the detail lines `[txn-date] post-date [description]
 *     amount [card-last4] [country] [currency foreign-amount]`; a payment has
 *     no transaction date and no card;
 *   - the instalment table `YYYMMDD YYY/MM original remaining-periods fee
 *     outstanding rate%` (purchase date, first billing month, ...).
 *
 * An instalment period is printed as an ordinary line dated on the original
 * purchase; it is recognised by that date matching a plan, or (a plan that
 * ended this period is no longer in the table) by a purchase date far before
 * the statement period. The due date is the first date after the closing date.
 */
import type { ParsedStatement, StatementLine, StatementParser } from './types.js';
import { addDays, amount, cells, classify, normalize, rocCompact, slashDate } from './text.js';
import { N_, t } from '../i18n/index.js';

const ROC = String.raw`\d{3}/\d{2}/\d{2}`;
const SUMMARY = new RegExp(String.raw`^\s*(?:\S+\s+)?(${ROC})\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+\+?(-?[\d,]+)\s*$`);
const MAIN = new RegExp(String.raw`^\s*(?:(${ROC})\s+)?(${ROC})\s+(.*)$`);
const PLAN = new RegExp(String.raw`^\s*(\d{7})\s+(\d{3}/\d{2})\s+([\d,]+)\s+(\d+)\s+([\d,]+)\s+([\d,]+)\s+([\d.]+%)\s*$`);

/** How far `original` is from a whole multiple of `per`: 0 when it splits evenly. */
function offWhole(original: bigint, per: bigint): number {
  if (per <= 0n) return Number.MAX_SAFE_INTEGER;
  const rem = original % per;
  return Number(rem < per - rem ? rem : per - rem);
}

export const ctbc: StatementParser = {
  id: 'ctbc',
  name: N_('中國信託'),
  detect: (text) => /ctbc\.tw|中國信託/i.test(text) && SUMMARY.test(text.split('\n').find((r) => SUMMARY.test(r)) ?? ''),
  parse(text) {
    const warnings: string[] = [];
    const rows = text.split('\n');
    const at = rows.findIndex((r) => SUMMARY.test(r));
    if (at < 0) throw new Error(t('中信帳單：找不到帳務摘要列'));
    const s = SUMMARY.exec(rows[at]!)!;
    const closingDate = slashDate(s[1]!)!;
    const previous = amount(s[2]!);
    const total = amount(s[7]!);

    const plans = rows
      .map((r) => PLAN.exec(r))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({
        date: rocCompact(m[1]!)!,
        original: amount(m[3]!),
        remaining: Number(m[4]),
        outstanding: amount(m[6]!),
        used: false,
      }));

    const lines: StatementLine[] = [];
    for (let i = at + 1; i < rows.length; i++) {
      const r = rows[i]!;
      if (!r.trim()) continue;
      const m = MAIN.exec(r);
      if (!m) break;
      const cs = cells(m[3]!);
      const k = cs.findIndex((x) => /^-?[\d,]+$/.test(x));
      if (k < 0) break;
      const amt = amount(cs[k]!);
      let description = normalize(cs.slice(0, k).join(' '));
      let last4: string | null = null;
      let foreign: StatementLine['foreign'] = null;
      const tail = cs.slice(k + 1).join(' ').split(/\s+/).filter(Boolean);
      for (let j = 0; j < tail.length; j++) {
        const t = tail[j]!;
        if (/^\d{4}$/.test(t) && !last4) last4 = t;
        else if (/^[A-Z]{3}$/.test(t) && tail[j + 1] && /^[\d,.]+$/.test(tail[j + 1]!)) {
          foreign = { currency: t, amount: tail[j + 1]! };
          j++;
        }
      }
      const date = m[1] ? slashDate(m[1])! : slashDate(m[2]!)!;
      let kind = classify(description, amt);
      if (!m[1] && !last4 && amt < 0n) {
        kind = 'payment';
        description ||= t('繳款');
      }
      let instalment: StatementLine['instalment'] = null;
      // Which plan this period belongs to: same purchase date, and the
      // amounts add up -- period 1 is the rest of the original, later ones
      // the unbilled principal split evenly. Two plans bought the same day
      // differ in amount, so the date alone is not enough.
      const same = kind === 'payment' ? [] : plans.filter((p) => !p.used && p.date === date);
      const plan =
        same.find((p) => amt + p.outstanding === p.original) ??
        same.find((p) => p.remaining > 0 && amt * BigInt(p.remaining) === p.outstanding) ??
        same.sort((a, b) => offWhole(a.original, amt) - offWhole(b.original, amt))[0];
      if (plan) {
        plan.used = true;
        kind = 'instalment';
        const first = amt + plan.outstanding === plan.original;
        const per = plan.remaining > 0 && !first ? plan.outstanding / BigInt(plan.remaining) : amt;
        const of = first ? plan.remaining + 1 : Number(plan.original / per);
        instalment = { period: of - plan.remaining, of, outstanding: plan.outstanding, original: plan.original };
      } else if (kind === 'purchase' && !description && date < addDays(closingDate, -45)) {
        // A plan that ended this period is gone from the table; its last
        // period still bills, dated on a purchase months ago.
        kind = 'instalment';
        instalment = { period: null, of: null, outstanding: 0n, original: null };
      }
      lines.push({
        index: lines.length,
        cardLast4: kind === 'payment' ? null : last4,
        date,
        postDate: slashDate(m[2]!),
        description,
        amount: amt,
        kind,
        foreign,
        instalment,
      });
    }
    if (!lines.length) warnings.push(t('沒有讀到任何交易明細'));
    if (plans.some((p) => !p.used && p.remaining > 0)) warnings.push(t('分期表裡有方案在明細找不到本期的那一期'));

    // The due date: the first date printed after the closing date.
    const after = [...text.matchAll(new RegExp(ROC, 'g'))]
      .map((x) => slashDate(x[0]))
      .filter((d): d is string => d !== null && d > closingDate && d <= addDays(closingDate, 40))
      .sort();
    const cards = [...new Set(lines.map((l) => l.cardLast4).filter((x): x is string => x !== null))].map((last4) => ({
      last4,
      label: null,
      subtotal: null,
    }));
    return {
      issuer: 'ctbc',
      issuerName: N_('中國信託'),
      currency: 'TWD',
      closingDate,
      dueDate: after[0] ?? null,
      periodStart: '',
      previousBalance: previous,
      closingBalance: total,
      minimumDue: null,
      instalmentOutstanding: plans.length ? plans.reduce((a, p) => a + p.outstanding, 0n) : null,
      cards,
      lines,
      warnings,
    } satisfies ParsedStatement;
  },
};
