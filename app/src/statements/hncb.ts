/**
 * Hua Nan Bank (華南銀行, HNCB) credit-card e-statements.
 *
 * Checked against one real statement (one card, TWD purchases and a
 * zero-amount notice line); see docs/card-statements.md for what that sample
 * did and did not show. The layout, as `pdftotext -layout` gives it:
 *
 * - first line 「NNN年 MM 月份信用卡電子帳單 … 第 N 頁共 N頁」 (the statement
 *   month, checked against the closing date);
 * - under 「帳單結帳日 繳款截止日 信用額度 …」 a row starting with the two ROC dates;
 * - under 「上期應繳總額 - 繳款金額 - 調整/退貨金額 + 本期新增款項 = 本期應繳總額
 *   本期最低應繳金額」 six numbers (payments and adjustments printed positive);
 * - the detail table under 「交易日 入帳日 交易摘要 新臺幣金額 交易國家或地區
 *   外幣折算日 幣別 外幣金額」: a 「上期應繳總額：」 row, then per card a header
 *   「<card name> ： NNNN********NNNN」, rows `date date description amount
 *   [country]` (ROC dates with the year), and 「＊＊＊消費小計＊＊＊ amount」;
 *   dashed rules between blocks; the table ends at 「本期應繳總額： amount」.
 *
 * Not in the sample, read by the same rules and checked by the totals only:
 * payment and refund rows (a leading minus), several cards, a table running
 * over a page. Refused until a real statement shows them: foreign-currency
 * rows (anything after the country column), instalments and 消費轉分期.
 *
 * This parser refuses (throws) rather than warns, so a refused statement is
 * never staged and nothing is written (no entries, autopay or assertion):
 * a missing or inconsistent total, a card subtotal, the payments or the lines
 * not matching the printed figures, any dated row or amount-bearing row it
 * does not recognise (so two offsetting misses cannot pass), out-of-period
 * dates, a sign that contradicts the wording, a charge outside every card, one
 * last-four on two differently named cards, a posting date outside the
 * period or before the transaction date. New charges and credits are checked apart (本期新增款項,
 * 調整/退貨金額), so two misreads that cancel out are refused too. The upload
 * only previews: lines are added only for cards whose account was confirmed,
 * and the autopay changes on 套用對應 alone (`autopayOnConfirm`). Messages name the line number of
 * the extracted text, never the row.
 */
import * as D from '../decimal.js';
import type { ParsedStatement, StatementCard, StatementLine, StatementParser } from './types.js';
import { addDays, amount, cells, classify, normalize, slashDate } from './text.js';
import { N_, t } from '../i18n/index.js';

const ROC = String.raw`\d{3}\/\d{2}\/\d{2}`;
const NUM = /^-?[\d,]+(\.\d+)?$/;
const TITLE = /(\d{3})年\s*(\d{1,2})\s*月份信用卡電子帳單/;
const SUMMARY_LABEL = /上期應繳總額\s+-\s*繳款金額\s+-\s*調整\/退貨金額\s+\+\s*本期新增款項\s+=\s*本期應繳總額\s+本期最低應繳金額/;
const HEADER = /^\s*交易日\s+入帳日\s+交易摘要\s+新臺幣金額/;
const ROW = new RegExp(String.raw`^\s*(${ROC})\s+(${ROC})\s{2,}(.+)$`);
const PREVIOUS = /^\s*\d{3}\/\d{2}\/\d{2}\s+上期應繳總額[：:]\s+(-?[\d,]+)\s*$/;
const END = /^\s*本期應繳總額[：:]\s+(-?[\d,]+)\s*$/;
const CARD = /^\s*(\S.*?)\s*[：:]\s*\d{4}\*{8}(\d{4})\s*$/;
const SUBTOTAL = /^\s*[＊*]{3}消費小計[＊*]{3}\s+(-?[\d,]+)\s*$/;
const PAGE = /信用卡電子帳單\s+第\s*\d+\s*頁共\s*\d+\s*頁/;
const RULE = /^\s*-{20,}\s*$/;
/** Anything that starts like a dated row: one not read is refused, never dropped. */
const DATED = /^\s*\d{1,4}\/\d{1,2}(?:\/\d{1,2})?(?!\d)/;
/** A row ending in an amount that none of the rules above recognised. */
const AMOUNT_AT_END = /(?:^|\s)-?[\d,]*\d(?:\.\d+)?-?\s*$/;

const at = (i: number) => i + 1;
const refuse = (msg: string): never => {
  throw new Error(t('華南帳單：{why}', { why: msg }));
};

/** The first non-blank row after the one matching `label`. */
function rowAfter(rows: string[], label: RegExp): string | null {
  const k = rows.findIndex((r) => label.test(r));
  if (k < 0) return null;
  return rows.slice(k + 1, k + 4).find((r) => r.trim() !== '') ?? null;
}

export const hncb: StatementParser = {
  id: 'hncb',
  name: N_('華南銀行'),
  autopayOnConfirm: true,
  // The bank's name alone is not enough (another issuer's statement can name a
  // Hua Nan account as its autopay source): the card statement's own title,
  // summary row and detail header must be there too.
  detect: (text) => /華南(商業)?銀行/.test(text) && TITLE.test(text) && SUMMARY_LABEL.test(text) && /交易日\s+入帳日\s+交易摘要/.test(text),
  parse(text) {
    const rows = text.split('\n');

    const head = rowAfter(rows, /帳單結帳日\s+繳款截止日/);
    const dates = head ? new RegExp(String.raw`^\s*(${ROC})\s+(${ROC})\s`).exec(head) : null;
    const closingDate = dates ? slashDate(dates[1]!) : null;
    const dueDate = dates ? slashDate(dates[2]!) : null;
    if (!closingDate || !dueDate) return refuse(t('找不到結帳日和繳款截止日'));
    const title = TITLE.exec(text)!;
    if (Number(title[1]) + 1911 !== Number(closingDate.slice(0, 4)) || Number(title[2]) !== Number(closingDate.slice(5, 7)))
      return refuse(t('帳單月份和結帳日 {date} 不一致', { date: closingDate }));

    const sumRow = rowAfter(rows, SUMMARY_LABEL);
    const nums = sumRow?.trim().split(/\s+/) ?? [];
    if (nums.length !== 6 || !nums.every((x) => NUM.test(x))) return refuse(t('應繳總額列不是六個金額'));
    const [previous, paid, adjusted, added, closingBalance, minimumDue] = nums.map(amount) as [D.Dec, D.Dec, D.Dec, D.Dec, D.Dec, D.Dec];
    if (previous - paid - adjusted + added !== closingBalance)
      return refuse(t('應繳總額列自己對不起來：{previous} − {paid} − {adjusted} + {added} ≠ {closing}', { previous: D.format(previous, 0), paid: D.format(paid, 0), adjusted: D.format(adjusted, 0), added: D.format(added, 0), closing: D.format(closingBalance, 0) }));

    const start = rows.findIndex((r) => HEADER.test(r));
    if (start < 0) return refuse(t('找不到明細表頭'));

    const lines: StatementLine[] = [];
    const cards: StatementCard[] = [];
    let card: StatementCard | null = null;
    let sawPrevious = false;
    let end: D.Dec | null = null;
    for (let i = start + 1; i < rows.length; i++) {
      const r = rows[i]!;
      if (!r.trim() || HEADER.test(r) || PAGE.test(r) || RULE.test(r) || r.trim() === '\f') continue;
      const e = END.exec(r);
      if (e) {
        end = amount(e[1]!);
        break;
      }
      const p = PREVIOUS.exec(r);
      if (p) {
        if (amount(p[1]!) !== previous) return refuse(t('明細裡的上期應繳總額和應繳總額列不一致'));
        sawPrevious = true;
        continue;
      }
      const c = CARD.exec(r);
      if (c) {
        const label = normalize(c[1]!) || null;
        const seen = cards.find((x) => x.last4 === c[2]);
        if (seen && seen.label !== label) return refuse(t('卡號末四碼 {last4} 出現在兩張名稱不同的卡上，分不出是哪一張', { last4: c[2]! }));
        if (seen && seen.subtotal !== null) return refuse(t('卡號末四碼 {last4} 小計之後又出現明細', { last4: c[2]! }));
        // The same card again (its block continued on the next page): carry on.
        card = seen ?? { last4: c[2]!, label, subtotal: null };
        if (!seen) cards.push(card);
        continue;
      }
      const sub = SUBTOTAL.exec(r);
      if (sub) {
        if (!card) return refuse(t('第 {n} 行：小計不屬於任何一張卡', { n: at(i) }));
        card.subtotal = amount(sub[1]!);
        card = null;
        continue;
      }
      const m = ROW.exec(r);
      if (!m) {
        if (DATED.test(r)) return refuse(t('第 {n} 行看起來是交易明細，但讀不懂（日期或欄位不合）', { n: at(i) }));
        if (AMOUNT_AT_END.test(r)) return refuse(t('第 {n} 行有金額，但不是認得的列', { n: at(i) }));
        continue;
      }
      const date = slashDate(m[1]!);
      const postDate = slashDate(m[2]!);
      if (!date || !postDate) return refuse(t('第 {n} 行：日期不合法', { n: at(i) }));
      if (date > addDays(closingDate, 10) || date < addDays(closingDate, -366)) return refuse(t('第 {n} 行：日期 {date} 不在這期帳單的範圍', { n: at(i), date }));
      // A line is posted in the period the statement covers (a month, give or take), however
      // long before that the purchase was made.
      if (postDate > addDays(closingDate, 10) || postDate < addDays(closingDate, -40)) return refuse(t('第 {n} 行：入帳日 {date} 不在這期帳單的範圍', { n: at(i), date: postDate }));
      if (postDate < date) return refuse(t('第 {n} 行：入帳日 {post} 早於交易日 {date}', { n: at(i), post: postDate, date }));

      // description cells, the TWD amount, then at most a two-letter country.
      const cs = cells(m[3]!);
      const k = cs.findIndex((x, j) => j > 0 && NUM.test(x));
      if (k < 0) return refuse(t('第 {n} 行：讀不到新臺幣金額', { n: at(i) }));
      const rest = cs.slice(k + 1).join(' ').split(/\s+/).filter(Boolean);
      if (rest.length > 1 || (rest.length === 1 && !/^[A-Z]{2}$/.test(rest[0]!)))
        return refuse(t('第 {n} 行：外幣明細的欄位還沒用真實帳單確認過，不匯入', { n: at(i) }));
      const amt = amount(cs[k]!);
      const description = normalize(cs.slice(0, k).join(' '));

      const kind = classify(description, amt);
      if (kind === 'instalment' || kind === 'conversion') return refuse(t('第 {n} 行：分期明細還不支援（原始金額與來源交易無法確認）', { n: at(i) }));
      const d = description.replace(/\s/g, '');
      if (/繳款|自動扣繳|PAYMENT/i.test(d) && amt > 0n) return refuse(t('第 {n} 行：看起來是繳款，金額卻是正數', { n: at(i) }));
      if (/退款|退貨|退費|REFUND/i.test(d) && amt > 0n) return refuse(t('第 {n} 行：看起來是退款，金額卻是正數', { n: at(i) }));
      if (kind !== 'payment' && amt !== 0n && !card) return refuse(t('第 {n} 行：不在任何一張卡的明細裡，不知道是哪張卡', { n: at(i) }));

      lines.push({
        index: lines.length,
        cardLast4: kind === 'payment' ? null : (card?.last4 ?? null),
        date,
        postDate,
        description,
        amount: amt,
        kind,
        foreign: null,
        instalment: null,
      });
    }
    if (end === null) return refuse(t('找不到明細最後的本期應繳總額列，明細可能不完整'));
    if (end !== closingBalance) return refuse(t('明細最後的本期應繳總額和應繳總額列不一致'));
    if (!sawPrevious) return refuse(t('明細裡找不到上期應繳總額列'));
    if (card) return refuse(t('卡號末四碼 {last4} 沒有小計', { last4: card.last4 }));
    for (const c of cards) if (c.subtotal === null) return refuse(t('卡號末四碼 {last4} 沒有小計', { last4: c.last4 }));

    // The statement's own figures, every one: a line missed or misread fails here.
    const sum = (xs: StatementLine[]) => xs.reduce((a, l) => a + l.amount, D.ZERO);
    const mismatch = (what: string, printed: D.Dec, read: D.Dec) =>
      refuse(t('{what}對不起來：帳單 {printed}，明細 {read}', { what, printed: D.format(printed, 0), read: D.format(read, 0) }));
    const payments = sum(lines.filter((l) => l.kind === 'payment'));
    if (payments !== -paid) return mismatch(t('繳款金額'), -paid, payments);
    // Charges and credits separately: a charge read 100 too high and a credit 100 too
    // high leave every net figure intact, but not these two.
    const charges = sum(lines.filter((l) => l.kind !== 'payment' && l.amount > 0n));
    if (charges !== added) return mismatch(t('本期新增款項'), added, charges);
    const credits = sum(lines.filter((l) => l.kind !== 'payment' && l.amount < 0n));
    if (credits !== -adjusted) return mismatch(t('調整/退貨金額'), -adjusted, credits);
    if (sum(lines) !== closingBalance - previous) return mismatch(t('明細合計 = 本期應繳 − 上期應繳'), closingBalance - previous, sum(lines));
    for (const c of cards) {
      const s = sum(lines.filter((l) => l.cardLast4 === c.last4 && l.kind !== 'payment'));
      if (s !== c.subtotal) return mismatch(t('卡號末四碼 {last4} 小計', { last4: c.last4 }), c.subtotal!, s);
    }

    return {
      issuer: 'hncb',
      issuerName: N_('華南銀行'),
      currency: 'TWD',
      closingDate,
      dueDate,
      periodStart: '',
      previousBalance: previous,
      closingBalance,
      minimumDue,
      instalmentOutstanding: null,
      cards,
      lines,
      warnings: [],
    } satisfies ParsedStatement;
  },
};
