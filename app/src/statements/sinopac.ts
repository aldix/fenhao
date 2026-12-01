/**
 * Bank SinoPac (永豐銀行) credit-card statements, in both layouts seen:
 *
 *   - the e-mail statement: 「結帳日  YYYY/MM/DD」, 「繳款截止日」, 「上期應繳總金額」,
 *     「已繳款金額」, 「本期金額合計」, 「本期應繳總金額」, 「本期最低應繳金額」 one per line;
 *   - the downloaded statement: 「• 結帳日：YYYY/MM/DD」 and one row
 *     `臺幣 previous paid new interest late-fee total minimum`.
 *
 * Detail lines are `MM/DD MM/DD [card-last4] description TWD-amount
 * [fx-date] [CCYamount] [instalment-outstanding]`, the year left out. A long
 * description is printed above and below an otherwise empty description
 * column, and in the downloaded layout the foreign currency sits above the
 * line and the foreign amount below it. Instalment lines read
 * 「3- 1 期 :merchant」 (plan of 3, period 1) with the unbilled principal in the
 * last column; rewards paid into a bank account are printed as zero-amount lines.
 */
import type { ParsedStatement, StatementLine, StatementParser } from './types.js';
import { amount, cells, classify, instalmentPeriod, monthDay, normalize, slashDate } from './text.js';
import { N_, t } from '../i18n/index.js';

const MAIN = /^\s*(\d{2}\/\d{2})\s+(\d{2}\/\d{2})\s+(?:(\d{4})\s+)?(.*)$/;
const AMT = /^-?[\d,]+$/;
/** Text that starts this far right is in the foreign-currency columns. */
const FX_COLUMN = 85;

function labelled(text: string, label: RegExp): string | null {
  const m = new RegExp(String.raw`(?:^|\n)[\s•]*${label.source}[\s：:（）註一]*([\d/,\-]+)`).exec(text); // i18n-ignore: statement text
  return m ? m[1]! : null;
}

export const sinopac: StatementParser = {
  id: 'sinopac',
  name: N_('永豐銀行'),
  detect: (text) => /永豐/.test(text) && /信用卡/.test(text) && /結帳日/.test(text) && /(本期應繳總金額|本期應繳金額合計)/.test(text),
  parse(text) {
    const warnings: string[] = [];
    const closingDate = slashDate(labelled(text, /結帳日/) ?? '');
    if (!closingDate) throw new Error(t('永豐帳單：找不到結帳日'));
    const dueDate = slashDate(labelled(text, /繳款截止日/) ?? '');

    let previous: bigint | null = null;
    let total: bigint | null = null;
    let minimum: bigint | null = null;
    const prevS = labelled(text, /上期應繳總金額/);
    const totalS = labelled(text, /本期應繳總金額/);
    if (prevS && totalS) {
      previous = amount(prevS);
      total = amount(totalS);
      const minS = labelled(text, /本期最低應繳金額/);
      minimum = minS ? amount(minS) : null;
    } else {
      const row = /^\s*臺幣((?:\s+-?[\d,]+){7})\s*$/m.exec(text);
      if (row) {
        const n = row[1]!.trim().split(/\s+/).map(amount);
        previous = n[0]!;
        total = n[5]!;
        minimum = n[6]!;
      }
    }
    if (total === null) {
      const t = /本期應繳金額合計\s+(-?[\d,]+)/.exec(text);
      if (t) total = amount(t[1]!);
    }
    if (total === null) throw new Error(t('永豐帳單：找不到本期應繳總金額'));
    const inst = /分期交易未清償餘額\s*"?\s*尚餘\s+(-?[\d,]+)/.exec(text);

    const rows = text.split('\n');
    const lines: StatementLine[] = [];
    const isMain = (r: string) => MAIN.test(r) && /\S\s+-?[\d,]+(\s|$)/.test(r);
    const textOnly = (r: string) => r.trim() !== '' && !isMain(r) && !/^\s*\d+\s*\/\s*\d+\s*$/.test(r);
    let start = rows.findIndex((r) => /消費日/.test(r) || /消費明細/.test(r));
    if (start < 0) start = 0;
    for (let i = start; i < rows.length; i++) {
      const r = rows[i]!;
      if (/您的正卡，本期應繳金額合計|帳單分期說明/.test(r)) break;
      const m = MAIN.exec(r);
      if (!m || !isMain(r)) continue;
      const cs = cells(m[4]!);
      const at = cs.findIndex((c) => AMT.test(c));
      if (at < 0) continue;
      let description = cs.slice(0, at).join(' ');
      const amt = amount(cs[at]!);
      let foreign: StatementLine['foreign'] = null;
      let outstanding: bigint | null = null;
      for (const c of cs.slice(at + 1)) {
        if (/^\d{2}\/\d{2}$/.test(c)) continue;
        const fx = /^([A-Z]{3})\s*([\d,.]+)$/.exec(c);
        if (fx) foreign = { currency: fx[1]!, amount: fx[2]! };
        else if (AMT.test(c)) outstanding = amount(c);
      }
      // Wrapped text above and below: description parts, or the foreign
      // currency (above) and foreign amount (below) in the downloaded layout.
      const above = i > 0 && textOnly(rows[i - 1]!) ? rows[i - 1]! : null;
      const below = i + 1 < rows.length && textOnly(rows[i + 1]!) ? rows[i + 1]! : null;
      const col = (s: string) => s.search(/\S/);
      if (above && col(above) >= FX_COLUMN && below && col(below) >= FX_COLUMN && !foreign) {
        const cur = above.trim();
        const val = below.trim();
        if (/^[A-Z]{3}$/.test(cur) && /^[\d,.]+$/.test(val)) foreign = { currency: cur, amount: val };
      }
      if (!description) {
        const parts = [above, below].filter((s): s is string => s !== null && col(s) < FX_COLUMN).map((s) => s.trim());
        description = parts.join(' ');
      }
      description = normalize(description);
      const kind = classify(description, amt);
      const period = instalmentPeriod(description);
      const date = monthDay(m[1]!, closingDate);
      if (!date) {
        warnings.push(t('看不懂的日期：{date}', { date: m[1]! }));
        continue;
      }
      lines.push({
        index: lines.length,
        cardLast4: m[3] ?? null,
        date,
        postDate: monthDay(m[2]!, closingDate),
        description,
        amount: amt,
        kind: kind === 'instalment' && !period ? 'purchase' : kind,
        foreign,
        instalment:
          kind === 'instalment' && period
            ? {
                period: period.period,
                of: period.of,
                outstanding: outstanding ?? (period.period === period.of ? 0n : null),
                original: period.period === 1 && outstanding !== null ? amt + outstanding : null,
              }
            : null,
      });
    }
    if (!lines.length) warnings.push(t('沒有讀到任何交易明細'));
    const cards = [...new Set(lines.map((l) => l.cardLast4).filter((c): c is string => c !== null))].map((last4) => ({
      last4,
      label: null,
      subtotal: null,
    }));
    return {
      issuer: 'sinopac',
      issuerName: N_('永豐銀行'),
      currency: 'TWD',
      closingDate,
      dueDate,
      periodStart: '',
      previousBalance: previous,
      closingBalance: total,
      minimumDue: minimum,
      instalmentOutstanding: inst ? amount(inst[1]!) : null,
      cards,
      lines,
      warnings,
    } satisfies ParsedStatement;
  },
};
