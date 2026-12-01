/**
 * Taipei Fubon Bank (台北富邦) credit-card statements.
 *
 * The header prints one row under 「帳單年月 信用額度 … 帳單結帳日 繳款截止日 …」:
 * `119/10 limit cash-limit 119/10/18 119/11/03 rate rate interest`, and the
 * summary one row under 「前期應繳總額 - 繳(退)金額 - 本期調整金額 + 本期新增 =
 * 本期應繳總額 最低應繳金額 結帳日循環信用本金」: seven numbers in that order.
 *
 * Detail lines (ROC dates, year included) are
 * `消費日期 description 入帳日期 [fx-date/currency] [foreign amount/place] TWD-amount`,
 * after a 「前期應繳總額」 row and grouped under a card header such as
 * 「MASTER鈦金正卡末４碼1234」, ending at 「本期應繳金額」.
 *
 * Only purchases in TWD have been seen in a real statement so far; payments,
 * refunds and foreign purchases are read by the same column rule. The net
 * totals check cannot prove every row was read (two offsetting rows cancel),
 * so a dated row in the detail block that the rule does not read, or a
 * foreign currency without its amount, is a warning rather than skipped.
 */
import type { ParsedStatement, StatementLine, StatementParser } from './types.js';
import { amount, cells, classify, instalmentPeriod, normalize, slashDate } from './text.js';
import { N_, t } from '../i18n/index.js';

const ROC = String.raw`\d{3}\/\d{2}\/\d{2}`;
const MAIN = new RegExp(String.raw`^\s*(${ROC})\s+(.+?)\s+(${ROC})(?:\s+(.*?))?\s+(-?[\d,]+)\s*$`);
const CARD = /^\s*(.*?)末\s*[4４]\s*碼\s*(\d{4})\s*$/;
/**
 * A row that starts like a transaction: one that MAIN does not read is
 * reported, never dropped. Looser than MAIN on purpose (unpadded months and
 * days, Gregorian years), so a layout the parser does not accept still warns.
 */
const DATED = /^\s*\d{2,4}\/\d{1,2}\/\d{1,2}(?!\d)/;

/** The first line after the one matching `label` that `row` matches. */
function rowAfter(rows: string[], label: RegExp, row: RegExp): RegExpExecArray | null {
  const at = rows.findIndex((r) => label.test(r));
  if (at < 0) return null;
  for (const r of rows.slice(at + 1, at + 6)) {
    const m = row.exec(r);
    if (m) return m;
  }
  return null;
}

export const fubon: StatementParser = {
  id: 'fubon',
  name: N_('台北富邦'),
  detect: (text) => /台北富邦/.test(text) && /本期應繳總額/.test(text) && /消費日期/.test(text) && /帳單結帳日/.test(text),
  parse(text) {
    const warnings: string[] = [];
    const rows = text.split('\n');

    const head = rowAfter(rows, /帳單結帳日.*繳款截止日/, new RegExp(String.raw`^\s*\d{3}\/\d{2}\s+[\d,]+\s+[\d,]+\s+(${ROC})\s+(${ROC})`));
    const closingDate = head ? slashDate(head[1]!) : null;
    if (!closingDate) throw new Error(t('富邦帳單：找不到結帳日'));
    const dueDate = slashDate(head![2]!);

    const sum = rowAfter(rows, /前期應繳總額.*本期應繳總額/, /^\s*((?:-?[\d,]+\s+){6}-?[\d,]+)\s*$/);
    if (!sum) throw new Error(t('富邦帳單：找不到應繳總額列'));
    const n = sum[1]!.trim().split(/\s+/).map(amount);

    const start = rows.findIndex((r) => /消費日期/.test(r) && /台幣金額/.test(r));
    const lines: StatementLine[] = [];
    const cards: Array<{ last4: string; label: string | null; subtotal: null }> = [];
    let card: string | null = null;
    for (let i = Math.max(0, start); i < rows.length; i++) {
      const r = rows[i]!;
      if (/本期應繳金額/.test(r)) break;
      const c = CARD.exec(r);
      if (c) {
        card = c[2]!;
        if (!cards.some((x) => x.last4 === card)) cards.push({ last4: card, label: normalize(c[1]!) || null, subtotal: null });
        continue;
      }
      const m = MAIN.exec(r);
      if (!m) {
        if (DATED.test(r)) warnings.push(t('看不懂的明細列，沒有讀進來：{row}', { row: normalize(r) }));
        continue;
      }
      const date = slashDate(m[1]!);
      if (!date) {
        warnings.push(t('看不懂的日期：{date}', { date: m[1]! }));
        continue;
      }
      const amt = amount(m[5]!);
      const description = normalize(m[2]!);
      const tail = cells(m[4] ?? '');
      const cur = tail.findIndex((x) => /(?:^|\/)[A-Z]{3}$/.test(x));
      const currency = cur >= 0 ? /([A-Z]{3})$/.exec(tail[cur]!)![1]! : 'TWD';
      const fxAmount = cur >= 0 ? tail.slice(cur + 1).find((x) => /^-?[\d,]+(\.\d+)?$/.test(x)) : undefined;
      if (currency !== 'TWD' && !fxAmount) warnings.push(t('{date} {description}：有幣別 {currency} 但讀不到外幣金額', { date, description, currency }));
      const kind = classify(description, amt);
      lines.push({
        index: lines.length,
        cardLast4: kind === 'payment' ? null : card,
        date,
        postDate: slashDate(m[3]!),
        description,
        amount: amt,
        kind,
        foreign: currency !== 'TWD' && fxAmount ? { currency, amount: fxAmount.replace(/,/g, '') } : null,
        instalment: kind === 'instalment' ? { ...(instalmentPeriod(description) ?? { period: null, of: null }), outstanding: null, original: null } : null,
      });
    }
    if (!lines.length) warnings.push(t('沒有讀到任何交易明細'));
    return {
      issuer: 'fubon',
      issuerName: N_('台北富邦'),
      currency: 'TWD',
      closingDate,
      dueDate,
      periodStart: '',
      previousBalance: n[0]!,
      closingBalance: n[4]!,
      minimumDue: n[5]!,
      instalmentOutstanding: null,
      cards,
      lines,
      warnings,
    } satisfies ParsedStatement;
  },
};
