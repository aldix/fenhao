/**
 * DBS Taiwan (星展銀行) credit-card statements.
 *
 * Layout (`pdftotext -layout`): a header block with the statement period
 * (`YYYY/MM/DD` alone on a line, then `- YYYY/MM/DD`), a line starting with
 * the closing and due dates and the credit limit, and a row of five amounts:
 * previous balance, payments and credits, new charges, total due, minimum due.
 * The detail section repeats on each page under 「您本期的消費明細如下」;
 * payments come first, then one block per card headed
 * 「以下為<card name>（卡號末4碼 NNNN）新增消費小計  <subtotal>」. A line is
 * `txn-date post-date description [fx-date amount/CCY] TWD-amount`, with long
 * descriptions wrapped onto the next line.
 */
import type { ParsedStatement, StatementCard, StatementLine, StatementParser } from './types.js';
import { amount, classify, instalmentPeriod, normalize, slashDate } from './text.js';
import { N_, t } from '../i18n/index.js';

const DATE = String.raw`\d{4}/\d{2}/\d{2}`;
const LINE = new RegExp(
  String.raw`^\s*(${DATE}) (${DATE}) (.+?)\s{2,}(?:(${DATE})\s+([\d,.]+)\/([A-Z]{3})\s+)?(-?[\d,]+)\s*$`,
);
const CARD = /以下為(.+?)[（(]卡號末4碼\s*(\d{4})[）)]\s*新增消費小計\s+(-?[\d,]+)/;

export const dbs: StatementParser = {
  id: 'dbs',
  name: N_('星展銀行'),
  detect: (text) => /星展/.test(text) && /信用卡帳單/.test(text) && /您本期的消費明細如下/.test(text),
  parse(text) {
    const rows = text.split('\n');
    const warnings: string[] = [];
    let closingDate: string | null = null;
    let dueDate: string | null = null;
    let periodStart: string | null = null;
    let summary: string[] | null = null;
    for (let i = 0; i < rows.length && !summary; i++) {
      const r = rows[i]!;
      const head = new RegExp(String.raw`^\s*(${DATE})\s+(${DATE})\s+[\d,]+`).exec(r);
      if (head && !closingDate) {
        closingDate = slashDate(head[1]!);
        dueDate = slashDate(head[2]!);
        // The period's first day sits alone on a line just above.
        for (let k = i - 1; k >= Math.max(0, i - 4); k--) {
          const lone = new RegExp(String.raw`^\s*(${DATE})\s*$`).exec(rows[k]!);
          if (lone) {
            periodStart = slashDate(lone[1]!);
            break;
          }
        }
        continue;
      }
      if (closingDate) {
        const nums = r.trim().split(/\s+/);
        if (nums.length === 5 && nums.every((n) => /^-?[\d,]+$/.test(n))) summary = nums;
      }
    }
    if (!closingDate) throw new Error(t('星展帳單：找不到結帳日'));
    if (!summary) throw new Error(t('星展帳單：找不到帳務明細的金額列'));

    const lines: StatementLine[] = [];
    const cards: StatementCard[] = [];
    let card: string | null = null;
    let inDetail = false;
    for (const r of rows) {
      if (/您本期的消費明細如下/.test(r)) {
        inDetail = true;
        continue;
      }
      if (!inDetail) continue;
      if (/注意事項/.test(r)) {
        inDetail = false;
        continue;
      }
      const c = CARD.exec(r);
      if (c) {
        card = c[2]!;
        cards.push({ last4: card, label: normalize(c[1]!), subtotal: amount(c[3]!) });
        continue;
      }
      const m = LINE.exec(r);
      if (m) {
        const description = normalize(m[3]!);
        const amt = amount(m[7]!);
        const kind = classify(description, amt);
        const period = instalmentPeriod(description);
        lines.push({
          index: lines.length,
          cardLast4: kind === 'payment' ? null : card,
          date: slashDate(m[1]!)!,
          postDate: slashDate(m[2]!),
          description,
          amount: amt,
          kind,
          foreign: m[6] ? { currency: m[6], amount: m[5]! } : null,
          instalment: kind === 'instalment' ? { period: period?.period ?? null, of: period?.of ?? null, outstanding: null, original: null } : null,
        });
        continue;
      }
      // A wrapped description: text only, indented under the description column.
      const last = lines[lines.length - 1];
      const t = r.trim();
      if (last && t && /^\s{6,}\S/.test(r) && !/續下頁|消費日|^[-_]+$/.test(t) && !/\d[\d,]*\s*$/.test(t) && t.length < 40)
        last.description = normalize(`${last.description} ${t}`);
    }
    if (!lines.length) warnings.push(t('沒有讀到任何交易明細'));
    const [prev, , , total, minimum] = summary.map((s) => amount(s)) as [bigint, bigint, bigint, bigint, bigint];
    return {
      issuer: 'dbs',
      issuerName: N_('星展銀行'),
      currency: 'TWD',
      closingDate,
      dueDate,
      periodStart: periodStart ?? closingDate,
      previousBalance: prev,
      closingBalance: total,
      minimumDue: minimum,
      instalmentOutstanding: null,
      cards,
      lines,
      warnings,
    } satisfies ParsedStatement;
  },
};
