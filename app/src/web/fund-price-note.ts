/**
 * What the pages say about the price of a fund buy (src/fund-price.ts): the
 * question before one far from the fund's quote is recorded and, after saving,
 * that there was nothing to compare a price with.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { trimDec } from '../edits.js';
import { fundPrice, type FundPrice } from '../fund-price.js';
import { priceSource } from '../manual-prices.js';
import { listSep, t } from '../i18n/index.js';
import { esc } from './charts.js';
import { note } from './layout.js';

/** A figure with the decimals it was typed with. */
const plain = (d: D.Dec): string => D.format(d, trimDec(d).split('.')[1]?.length ?? 0);

/** The two prices, one line under the other. `what` says that nothing is recorded yet, `how` what to do on this page. */
export function priceQuestion(p: FundPrice, what: string, how: string): string {
  const at = (price: D.Dec) => `<b class="nb">${esc(plain(price))} ${esc(p.currency)}</b>`;
  const day = (date: string) => `<span class="nb">${esc(date)}</span>`;
  return note(
    `<div>${what}</div><div style="margin:8px 0">` +
      `<div>${t('這筆買進：{price} × {units} 股（{date}）', { price: at(p.price), units: `<b>${esc(plain(p.units))}</b>`, date: day(p.date) })}</div>` +
      `<div>${t('基金的報價：{price}（{date}，來源：{source}）', { price: at(p.quote!.price), date: day(p.quote!.date), source: esc(priceSource(p.quote!)) })}</div>` +
      `</div><div>${t('單價不到報價的一半，或超過兩倍，會先問一次。常見的原因是股數和單價填反了，或填成另一檔基金的數字。')}</div>` +
      (p.same.length
        ? `<div>${t('<b>帳上已經有一樣的買進</b>（{list}），再存就會多一筆。', { list: p.same.map((id) => `<a href="/new?edit=${id}">#${id}</a>`).join(listSep()) })}</div>`
        : '') +
      `<div>${how}</div>`,
  );
}

/** Of an entry just saved: that its price was not compared, and why. Nothing when it was, or when it is no fund buy. */
export function priceNote(db: DB, id: number): string {
  const p = fundPrice(db, id);
  if (!p || p.quote) return '';
  const fund = esc(p.fund);
  return note(
    `<div>${
      p.verdict === 'no-quote'
        ? t('<b>單價沒有核對</b>：「{fund}」在 {date} 以前（含當天）沒有報價可以比。', { fund, date: esc(p.date) })
        : t('<b>單價沒有核對</b>：「{fund}」的報價是 {a}，這個帳戶記的是 {b}，不能直接比。', { fund, a: esc(p.quotedIn), b: esc(p.currency) })
    }</div><div>${t('這筆照你填的記下了，請自己和對帳單對一次。')}${
      p.verdict === 'no-quote' ? t('也可以<a href="/prices/edit?security={id}">補一個報價</a>，下次就會比。', { id: p.securityId }) : ''
    }</div>`,
  );
}
