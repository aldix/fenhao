/**
 * Taishin International Bank (台新銀行) credit-card statements.
 *
 * Header lines: 「帳單結帳日 115/09/28」, 「繳款截止日」, 「上期應繳總額」,
 * 「-已繳退款總額」, 「+本期新增款項」, 「=本期累計應繳金額」, 「本期最低應繳金額」
 * (ROC dates). One statement covers every card of the holder: a line
 * 「<card name> (卡號末四碼:NNNN)」 starts each card's block; payments come
 * before the first. A detail line is `txn-date post-date description
 * TWD-amount [fx-date MMDD] [country] [currency foreign-amount]`; a long
 * description is printed above and below an empty description column.
 * Instalments read 「第06/12期」 and the plan table at the end gives each plan's
 * total and unbilled principal (「分期總金額」「未到期本金」).
 */
import type { ParsedStatement, StatementLine, StatementParser } from './types.js';
import { amount, cells, classify, instalmentPeriod, normalize, slashDate } from './text.js';
import { N_, t } from '../i18n/index.js';

const ROC = String.raw`\d{3}/\d{2}/\d{2}`;
const MAIN = new RegExp(String.raw`^\s*(${ROC})\s+(${ROC})(.*)$`);
const CARD = /\(卡號末四碼[:：]\s*(\d{4})\)/;
const PLAN = new RegExp(String.raw`^\s*(\d{4})\s+(${ROC})\s+(.+?)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+[\d,]+\s+[\d,]+\s+[\d.]+%\s*$`);

function labelled(text: string, label: string): string | null {
  const m = new RegExp(String.raw`(?:^|\n)\s*[-+=]?${label}\s+(-?[\d,/]+)`).exec(text);
  return m ? m[1]! : null;
}

export const taishin: StatementParser = {
  id: 'taishin',
  name: N_('台新銀行'),
  detect: (text) => /台新/.test(text) && /信用卡電子帳單/.test(text) && /帳單結帳日/.test(text),
  parse(text) {
    const warnings: string[] = [];
    // i18n-ignore-start: labels printed on the statement
    const closingDate = slashDate(labelled(text, '帳單結帳日') ?? '');
    // i18n-ignore-end
    if (!closingDate) throw new Error(t('台新帳單：找不到帳單結帳日'));
    // i18n-ignore-start
    const dueDate = slashDate(labelled(text, '繳款截止日') ?? '');
    const prev = labelled(text, '上期應繳總額');
    const total = labelled(text, '本期累計應繳金額');
    // i18n-ignore-end
    if (!total) throw new Error(t('台新帳單：找不到本期累計應繳金額'));
    const minimum = labelled(text, '本期最低應繳金額'); // i18n-ignore
    const inst = /未到期本金總餘額合計為新臺幣\s*([\d,]+)\s*元/.exec(text);

    const rows = text.split('\n');
    const plans = rows
      .map((r) => PLAN.exec(r))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ card: m[1]!, date: slashDate(m[2]!)!, original: amount(m[4]!), next: amount(m[5]!), outstanding: amount(m[6]!) }));

    const isMain = (r: string) => MAIN.test(r);
    const textOnly = (r: string) => r.trim() !== '' && !isMain(r) && !CARD.test(r) && !/消費日|入帳起息日/.test(r);
    const lines: StatementLine[] = [];
    let card: string | null = null;
    const labels = new Map<string, string | null>();
    let inDetail = false;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      if (/消費日\s+入帳起息日/.test(r)) {
        inDetail = true;
        continue;
      }
      if (!inDetail) continue;
      const c = CARD.exec(r);
      if (c && !isMain(r)) {
        card = c[1]!;
        labels.set(card, normalize(r.replace(CARD, '')) || null);
        continue;
      }
      const m = MAIN.exec(r);
      if (!m) continue;
      const cs = cells(m[3]!);
      const at = cs.findIndex((x) => /^-?[\d,]+(\s+\d{4})?$/.test(x));
      if (at < 0) continue;
      const [amtS] = cs[at]!.split(/\s+/);
      const amt = amount(amtS!);
      let description = cs.slice(0, at).join(' ');
      const tail = cs.slice(at + 1);
      let foreign: StatementLine['foreign'] = null;
      for (let k = 0; k < tail.length; k++) {
        if (/^[A-Z]{3}$/.test(tail[k]!) && tail[k + 1] && /^[\d,.]+$/.test(tail[k + 1]!)) foreign = { currency: tail[k]!, amount: tail[k + 1]! };
        const both = /^([A-Z]{3})\s+([\d,.]+)$/.exec(tail[k]!);
        if (both) foreign = { currency: both[1]!, amount: both[2]! };
      }
      if (!description) {
        const above = i > 0 && textOnly(rows[i - 1]!) ? rows[i - 1]!.trim() : '';
        const below = i + 1 < rows.length && textOnly(rows[i + 1]!) ? rows[i + 1]!.trim() : '';
        description = `${above} ${below}`;
      }
      description = normalize(description);
      const kind = classify(description, amt);
      const date = slashDate(m[1]!)!;
      const period = instalmentPeriod(description);
      let instalment: StatementLine['instalment'] = null;
      if (kind === 'instalment') {
        const plan = plans.find((p) => p.card === card && p.date === date && p.next === amt) ?? plans.find((p) => p.card === card && p.date === date);
        instalment = {
          period: period?.period ?? null,
          of: period?.of ?? null,
          outstanding: plan ? plan.outstanding : period && period.period === period.of ? 0n : null,
          original: plan ? plan.original : null,
        };
      }
      lines.push({
        index: lines.length,
        cardLast4: kind === 'payment' ? null : card,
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
    const cards = [...new Set(lines.map((l) => l.cardLast4).filter((x): x is string => x !== null))].map((last4) => ({
      last4,
      label: labels.get(last4) ?? null,
      subtotal: null,
    }));
    return {
      issuer: 'taishin',
      issuerName: N_('台新銀行'),
      currency: 'TWD',
      closingDate,
      dueDate,
      periodStart: '',
      previousBalance: prev ? amount(prev) : null,
      closingBalance: amount(total),
      minimumDue: minimum ? amount(minimum) : null,
      instalmentOutstanding: inst ? amount(inst[1]!) : null,
      cards,
      lines,
      warnings,
    } satisfies ParsedStatement;
  },
};
