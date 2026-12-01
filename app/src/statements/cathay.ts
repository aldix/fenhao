/**
 * Cathay United Bank (國泰世華) credit-card statements.
 *
 * The header's labels are drawn in a font that does not extract, but the
 * numbers do: the first two ROC dates are the closing and due dates. The
 * detail section starts with one row per currency,
 * `新臺幣TWD previous paid new interest fee other total`, then lines
 * `MM/DD MM/DD description amount [card-last4] [wallet-last4] [country]
 * [currency] [foreign-amount] [fx-date]` (year left out) between subtotal
 * rows that carry no date, and ends at 「-----END-----」.
 */
import type { ParsedStatement, StatementLine, StatementParser } from './types.js';
import { addDays, amount, cells, classify, instalmentPeriod, monthDay, normalize, slashDate } from './text.js';
import { N_, t } from '../i18n/index.js';

const MAIN = /^\s*(\d{2}\/\d{2})\s+(\d{2}\/\d{2})\s+(.*)$/;

export const cathay: StatementParser = {
  id: 'cathay',
  name: N_('國泰世華'),
  detect: (text) => /國泰世華/.test(text) && /本期應繳總額/.test(text) && /消費明細/.test(text),
  parse(text) {
    const warnings: string[] = [];
    const dates = [...text.matchAll(/\b(\d{3}\/\d{2}\/\d{2})\b/g)].map((m) => slashDate(m[1]!)).filter((d): d is string => d !== null);
    const closingDate = dates[0];
    if (!closingDate) throw new Error(t('國泰世華帳單：找不到結帳日'));
    const dueDate = dates.find((d) => d > closingDate && d <= addDays(closingDate, 40)) ?? null;
    const row = /^\s*新臺幣\s*TWD((?:\s+-?[\d,]+){7})\s*$/m.exec(text);
    if (!row) throw new Error(t('國泰世華帳單：找不到新臺幣帳務列'));
    const n = row[1]!.trim().split(/\s+/).map(amount);

    const rows = text.split('\n');
    const start = rows.findIndex((r) => /消費明細如下/.test(r));
    const lines: StatementLine[] = [];
    for (let i = Math.max(0, start); i < rows.length; i++) {
      const r = rows[i]!;
      if (/-{5,}\s*END\s*-{5,}/.test(r)) break;
      const m = MAIN.exec(r);
      if (!m) continue;
      const cs = cells(m[3]!);
      const k = cs.findIndex((x) => /^-?[\d,]+$/.test(x));
      if (k < 0) continue;
      const amt = amount(cs[k]!);
      const description = normalize(cs.slice(0, k).join(' '));
      const tail = cs.slice(k + 1).join(' ').split(/\s+/).filter(Boolean);
      const last4 = tail.find((t) => /^\d{4}$/.test(t)) ?? null;
      const cur = tail.findIndex((t) => /^[A-Z]{3}$/.test(t));
      const fxAmount = cur >= 0 ? tail.slice(cur + 1).find((t) => /^[\d,]+\.\d+$|^[\d,]+$/.test(t) && !/^\d{4}$/.test(t)) : undefined;
      const foreign = cur >= 0 && tail[cur] !== 'TWD' && fxAmount ? { currency: tail[cur]!, amount: fxAmount } : null;
      const date = monthDay(m[1]!, closingDate);
      if (!date) {
        warnings.push(t('看不懂的日期：{date}', { date: m[1]! }));
        continue;
      }
      const kind = classify(description, amt);
      lines.push({
        index: lines.length,
        cardLast4: kind === 'payment' ? null : last4,
        date,
        postDate: monthDay(m[2]!, closingDate),
        description,
        amount: amt,
        kind,
        foreign,
        instalment: kind === 'instalment' ? { ...(instalmentPeriod(description) ?? { period: null, of: null }), outstanding: null, original: null } : null,
      });
    }
    if (!lines.length) warnings.push(t('沒有讀到任何交易明細'));
    const cards = [...new Set(lines.map((l) => l.cardLast4).filter((x): x is string => x !== null))].map((last4) => ({
      last4,
      label: null,
      subtotal: null,
    }));
    return {
      issuer: 'cathay',
      issuerName: N_('國泰世華'),
      currency: 'TWD',
      closingDate,
      dueDate,
      periodStart: '',
      previousBalance: n[0]!,
      closingBalance: n[6]!,
      minimumDue: null,
      instalmentOutstanding: null,
      cards,
      lines,
      warnings,
    } satisfies ParsedStatement;
  },
};
