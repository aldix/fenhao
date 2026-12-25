/**
 * Accounts overview, single-account detail, and the entry form.
 *
 * The overview exists to answer one question AceMoney answered and the
 * analytics pages did not: *is there enough money in the right account before
 * the next auto-debit hits*. So it projects each cash account 30 days forward
 * over its scheduled bills and flags the ones that go short.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { bondMarketValues } from '../bonds.js';
import { policyMarks } from '../insurance.js';
import { pensionMarks, pensionValues } from '../pension.js';
import { mortgageMarks } from '../mortgage-history.js';
import { hasPastEntries } from '../opening.js';
import { formData } from '../accounts.js';
import { QUOTE_SOURCES, SECURITY_CLASSES, accountPrefixes } from '../securities.js';
import { accountAssertionsCard } from './health-page.js';
import { ENV_VAR, feedFor, sourceEnabled } from '../sources.js';
import { allLoans, outstanding } from '../loans.js';
import { cardStatuses, type CardStatus } from '../cards.js';
import { occurrences, ownUid, scheduleDay, undoPlan } from '../recurring.js';
import {
  APP_CATEGORY_BASE,
  TRADE_ACCOUNT_CLASSES,
  TRADE_KINDS,
  addEntry,
  categoryUsage,
  createCategory,
  frequentCategories,
  isTradeAccount,
  repeatTemplates,
  resolveCategory,
  tidyCategoryName,
  typedNumber,
  writeError,
  type EntryInput,
  type EntryResult,
  type Template,
} from '../entry.js';
import { EDIT_FIELDS, editPolicy, fieldLabel, mortgageGap, type EditField, type EditPolicy, type EntryEdit } from '../edit-policy.js';
import type { EntryRow } from '../entry-group.js';
import { askingFundPrice, type FundPrice } from '../fund-price.js';
import { shortfalls, type Shortfall } from '../actions.js';
import { cashBalances, fxTable, latestPrices, netWorthFrom, shareCounts } from '../networth.js';
import { atOneMoment } from '../memo.js';
import { baseCurrency } from '../base-currency.js';
import { propertyValues, valuations } from '../property.js';
import { accrual, accrualCoupon } from '../rates.js';
import { allStructured, lockText, periodCoupon, underlyings } from '../structured.js';
import { nextCouponDate } from '../risk.js';
import { holdingDetails, positionDistributions, positionPerformance } from '../performance.js';
import { compact, esc, legend, lineChart } from './charts.js';
import type { ConfigResult } from './config-pages.js';
import { card, note, rowIcon, signClass } from './layout.js';
import { deleteForm, scheduleNote, standingWords } from './delete-button.js';
import { priceNote, priceQuestion } from './fund-price-note.js';
import { N_, jsMessages, listSep, t, tc, tn } from '../i18n/index.js';
import { ledgerToday } from '../today.js';

const money = (d: D.Dec, dp = 0): string => D.format(d, dp);
const num = (d: D.Dec) => Number(D.toString(d, 4));

// `rawHead` for sortable headers, matching the copy in pages2.ts. Headers are
// escaped by default and must stay that way -- account names reach some of them.
function table(head: string[], rows: string[][], aligns: string[] = [], rawHead = false): string {
  return (
    '<div class="wrap"><table><thead><tr>' +
    head.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${rawHead ? h : esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows.map((r) => '<tr>' + r.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr>').join('') +
    '</tbody></table></div>'
  );
}

function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const t = y * 12 + (m - 1) + n;
  const yy = Math.floor(t / 12);
  const mm = (t % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}


const WEEKDAY = [N_('日'), N_('一'), N_('二'), N_('三'), N_('四'), N_('五'), N_('六')];

/**
 * One wording for "top up X before the Nth", used by the accounts list and by
 * the account page. Two copies of this drifted once already -- see the note on
 * `shortfalls` in actions.ts -- and a warning that only exists on one of the
 * two pages is a warning the user will miss on the other.
 */
function shortfallHtml(hit: Shortfall, withName = true): string {
  const w = WEEKDAY[new Date(hit.date + 'T00:00:00Z').getUTCDay()] ?? '';
  const when =
    hit.days <= 0
      ? `<b class="neg">${t('就是今天')}</b>`
      : hit.days <= 2
        ? `<b class="neg">${tn('剩 {n} 天', hit.days)}</b>`
        : `<span class="dim">${tn('還有 {n} 天', hit.days)}</span>`;
  return (
    `${hit.days <= 2 ? '⚠ ' : ''}${withName ? `<b>${esc(hit.account)}</b>${t('　')}` : ''}` +
    t('<b>{date}（週{w}）之前</b>要補 <b>{amount}</b> {cur}　{when}', {
      date: esc(hit.date.slice(5)), w: w ? t(w) : '', amount: money(hit.short), cur: esc(hit.currency), when,
    }) +
    t('<br><span class="dim tiny" style="padding-left:1em">那天要扣「{trigger}」{amount}，那時帳上只有 {before}', {
      trigger: esc(hit.trigger), amount: money(-hit.triggerAmount), before: money(hit.before),
    }) +
    (hit.worse
      ? t('<br>之後 <b>{date}</b> 前還要再補 <b>{extra}</b> {cur}（累計 {total}）', {
          date: esc(hit.worse.date.slice(5)), extra: money(hit.worse.extra), cur: esc(hit.currency), total: money(hit.short + hit.worse.extra),
        })
      : '') +
    `</span>`
  );
}

export interface ScheduledFlow {
  date: string;
  billId: number;
  accountId: number;
  /** Null: the schedule has none, and nothing says what it will be. */
  amount: D.Dec | null;
  /**
   * The schedule has no amount and pays a card: this is what the card will still
   * need for its next debit (cards.ts). `terms` when the card itself says which
   * account pays that, so that the shortfall reminder has it from there.
   */
  estimate: 'terms' | 'schedule' | null;
  label: string;
  automatic: boolean;
}

/**
 * Scheduled movements per account over the next `days`.
 *
 * A bill's stored transaction is its template: it names the account, the amount
 * and, for transfers, the destination -- so the same bill produces an outflow on
 * one account and an inflow on another.
 */
export function upcomingFlows(db: DB, days = 45): ScheduledFlow[] {
  const fx = fxTable(db);
  const today = ledgerToday();
  const horizon = new Date(Date.parse(today) + days * 86400_000).toISOString().slice(0, 10);
  const out: ScheduledFlow[] = [];
  let cards: Map<number, CardStatus> | null = null;
  /** What a schedule without an amount pays, if anything says: a card's next debit, once -- a second schedule would count it again. */
  const debitOf = (account: number | null, currency: string, date: string): Pick<ScheduledFlow, 'amount' | 'estimate'> => {
    cards ??= new Map(cardStatuses(db, { today, all: true }).map((c) => [c.accountId, c]));
    const c = account === null ? undefined : cards.get(account);
    if (!c || c.nextPayment === null || c.currency !== currency || date > c.payUntil!) return { amount: null, estimate: null };
    cards.delete(c.accountId);
    const left = c.nextPayment - c.planned;
    return { amount: left > 0n ? left : D.ZERO, estimate: c.autopay && c.payFromId !== null ? 'terms' : 'schedule' };
  };
  for (const b of db
    .prepare(
      `SELECT b.id, b.next_date, b.frequency, b.automatic, b.number_of_payments,
              t.date AS typed, t.type, t.amount, t.transfer_amount, t.account_id, t.to_account_id,
              a.name AS account, a.currency AS accountCurrency, b.currency AS billCurrency,
              ta.name AS toAccount, c.full_name AS category
         FROM bills b
         JOIN transactions t ON t.bill_id = b.id
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN accounts ta ON ta.id = t.to_account_id
         LEFT JOIN transaction_splits s ON s.transaction_id = t.id
         LEFT JOIN categories c ON c.id = s.category_id`,
    )
    .all() as Array<{
    id: number;
    next_date: string;
    frequency: string;
    automatic: number;
    typed: string;
    type: string;
    amount: number;
    transfer_amount: number | null;
    account_id: number;
    to_account_id: number | null;
    account: string;
    accountCurrency: string;
    billCurrency: string | null;
    number_of_payments: number | null;
    toAccount: string | null;
    category: string | null;
  }>) {
    // A bill denominated in another currency (say, a rent paid in CNY on a
    // TWD card) has to be converted before it can be compared with the
    // account's balance, or the shortfall warning is out by a factor of five.
    const scale = (v: D.Dec): D.Dec => {
      if (!b.billCurrency || b.billCurrency === b.accountCurrency) return v;
      const from = fx.get(b.billCurrency);
      const to = fx.get(b.accountCurrency);
      // No rate is not zero: leave the amount alone and let it read high rather
      // than silently telling the user a debit is smaller than it is.
      return from && to ? D.div(D.mul(v, from), to) : v;
    };
    // Shared with the 週期收支 page: every frequency advances properly, so a
    // weekly bill contributes six payments to a 45-day window, not one.
    // A rosca with one instalment left must not project payments forever; the
    // shortfall warnings are built on this walk.
    if (b.number_of_payments !== null && b.number_of_payments <= 0) continue;
    for (const date of occurrences(
      b.next_date, b.frequency, today, horizon, b.number_of_payments, scheduleDay(b.next_date, b.typed),
    )) {
      const label = b.toAccount ?? b.category ?? t('（未分類）');
      const blank = b.amount || b.transfer_amount ? { amount: null, estimate: null } : debitOf(b.to_account_id, b.accountCurrency, date);
      const push = (accountId: number, minor: number, label: string, leaves = false) => {
        const { amount, estimate } = minor ? { amount: scale(D.fromMinor(minor)), estimate: null } : blank;
        out.push({ date, billId: b.id, accountId, amount: amount !== null && leaves ? -amount : amount, estimate, label, automatic: !!b.automatic });
      };
      if (b.type === 'transfer') {
        push(b.account_id, b.amount, t('轉出至 {label}', { label }), true);
        if (b.to_account_id !== null) push(b.to_account_id, b.transfer_amount ?? b.amount, t('由 {account} 轉入', { account: b.account }));
      } else push(b.account_id, b.amount, label);
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/**
 * One-click repeats.
 *
 * The workflow this replaces is: open the account, scroll for a similar entry,
 * copy, paste, change the date. These are the same entries, already found.
 */
function templatePanel(rows: Template[], hint: string): string {
  if (!rows.length) return '';
  return card(
    t('常用交易'),
    '<div class="tpl">' +
      rows
        .map(
          (r) =>
            `<a class="tpl-item" href="/new?from=${r.id}">` +
            `<span class="tpl-cat">${esc(r.category ?? t('（未分類）'))}</span>` +
            (r.comment ? `<span class="tpl-note">${esc(r.comment)}</span>` : '') +
            `<span class="tpl-amt">${money(D.fromMinor(Math.abs(r.amount)), 0)}</span>` +
            `<span class="tpl-uses">${tn('{n} 次', r.uses)}</span></a>`,
        )
        .join('') +
      '</div>' +
      `<p class="sub" style="margin:12px 0 0">${esc(hint)}</p>`,
    t('點一下就帶入，日期自動變今天'),
  );
}

/** `<option>`s for a currency select: those in use first, then every other one the ledger knows. */
function currencyOptions(list: Array<{ code: string; name: string; inUse: boolean }>, selected: string): string {
  const opt = (c: { code: string; name: string }) =>
    `<option value="${esc(c.code)}"${c.code === selected ? ' selected' : ''}>${esc(c.code)} · ${esc(c.name)}</option>`;
  const used = list.filter((c) => c.inUse);
  const rest = list.filter((c) => !c.inUse);
  if (!used.length || !rest.length) return list.map(opt).join('');
  return `<optgroup label="${esc(t('使用中'))}">${used.map(opt).join('')}</optgroup><optgroup label="${esc(t('其他幣別'))}">${rest.map(opt).join('')}</optgroup>`;
}

function accountForm(db: DB, a?: {
  id: number;
  name: string;
  currency: string;
  asset_class: string;
  group_id?: number | null;
  bank_id?: number | null;
  comment: string | null;
  is_closed: number;
  origin?: string;
  deposit?: number;
  initial_balance?: number;
}, presetClass?: string | null, submitted?: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const opening = submitted?.get('initialBalance') ?? D.toString(D.fromMinor(a?.initial_balance ?? 0), 2);
  const readOnly = !!a && a.origin !== 'app';
  const history = hasPastEntries(db);
  const f = formData(db);
  const sel = (v: unknown, x: unknown) => (String(v) === String(x) ? ' selected' : '');
  return `<form method="post" action="/account/save" class="entry">
    ${a ? `<input type="hidden" name="id" value="${a.id}">` : ''}
    <div class="entry-grid">
      <label class="span2" id="opening">${t('期初餘額（帳戶原幣）')}
        <input name="initialBalance" value="${esc(opening)}" inputmode="decimal" required${readOnly ? ' readonly' : ''} data-opening-input>
      </label>
      <input type="hidden" name="originalInitialBalance" value="${esc(submitted?.get('originalInitialBalance') ?? D.toString(D.fromMinor(a?.initial_balance ?? 0), 2))}">
      <p class="span2 sub">${t('所有已記錄交易之前的餘額；欠款填負數。這不是今天的餘額調整。投資帳戶只填現金，不含持股市值或成本。')}</p>
      ${readOnly ? `<p class="span2 sub">${t('AceMoney 匯入帳戶的期初餘額不可在此修改')}</p>` : ''}
      ${history ? `<div class="span2" data-opening-warning${Number(opening.replace(/[, ]/g, '')) === 0 ? ' hidden' : ''}>${t('此餘額會出現在所有歷史日期；若錢是某天才進來，請改記一筆有日期的轉帳。')} <a href="/new?type=transfer${a ? `&account=${a.id}` : ''}">${t('記一筆轉帳')}</a></div>` : ''}
      ${(a && !readOnly) || history ? `<label class="span2"><input type="checkbox" name="confirmOpeningChange" value="1"${submitted?.get('confirmOpeningChange') === '1' ? ' checked' : ''}>${t('確認期初設定會影響所有歷史餘額')}</label>` : ''}
      <label class="span2">${t('名稱')}<input type="text" name="name" value="${esc(submitted?.get('name') ?? a?.name ?? '')}" required autofocus></label>
      <label>${t('幣別')}<select name="currency"${a ? ' disabled' : ''}>
        ${currencyOptions(f.currencies, submitted?.get('currency') ?? a?.currency ?? BASE)}
      </select>${a ? `<input type="hidden" name="currency" value="${esc(a.currency)}">` : ''}</label>
      <label>${t('資產類別')}<select name="assetClass">
        ${f.classes.map((c) => `<option value="${esc(c.code)}"${sel(c.code, submitted?.get('assetClass') ?? a?.asset_class ?? presetClass)}>${esc(c.name)}</option>`).join('')}
      </select></label>
      <label>${t('群組')}<select name="groupId"><option value="">${t('（無）')}</option>
        ${f.groups.map((g) => `<option value="${g.id}"${sel(g.id, submitted?.get('groupId') ?? a?.group_id)}>${esc(g.name)}</option>`).join('')}
      </select></label>
      <label>${t('銀行')}<select name="bankId"><option value="">${t('（無）')}</option>
        ${f.banks.map((b) => `<option value="${b.id}"${sel(b.id, submitted?.get('bankId') ?? a?.bank_id)}>${esc(b.name)}</option>`).join('')}
      </select></label>
      <label class="span2">${t('備註')}<input type="text" name="comment" value="${esc(submitted?.get('comment') ?? a?.comment ?? '')}" placeholder="${esc(t('選填'))}"></label>
      <label style="flex-direction:row;align-items:center;gap:8px">
        <input type="checkbox" name="isClosed" value="1"${(submitted ? submitted.get('isClosed') === '1' : a?.is_closed) ? ' checked' : ''} style="width:auto">${t('已關閉')}</label>
      <label class="span2" style="flex-direction:row;align-items:center;gap:8px">
        <input type="checkbox" name="deposit" value="1"${(submitted ? submitted.get('deposit') === '1' : a?.deposit) ? ' checked' : ''} style="width:auto">${t('銀行存款帳戶')}
        <span class="dim tiny">${t('（現金類才有作用：體檢的存款保險按機構加總、債券票息可以撥入這裡）')}</span></label>
    </div>
    <div style="margin-top:16px;display:flex;gap:10px;align-items:center">
      <button type="submit" class="primary">${a ? t('儲存') : t('建立帳戶')}</button>
      ${a ? `<a href="/account?id=${a.id}"><button type="button">${t('取消')}</button></a>` : `<a href="/accounts"><button type="button">${t('取消')}</button></a>`}
    </div></form>
      ${
        a && a.origin === 'app'
          ? `<form method="post" action="/account/delete" style="display:inline"
                   data-confirm="${esc(t('確定刪除這個帳戶？'))}">
               <input type="hidden" name="id" value="${a.id}">
               <button type="submit" class="rowact">${rowIcon('delete')}</button></form>`
          : ''
      }
    ${
      a && a.origin !== 'app'
        ? `<p class="sub" style="margin:14px 0 0">${t('這是從 AceMoney 匯入的帳戶。改過名稱或類別之後，重新匯入不會再覆蓋你的修改；幣別不能改，因為它綁著所有既有交易。')}</p>`
        : ''
    }
`;
}

export function accountEditPage(db: DB, q: URLSearchParams, submitted?: URLSearchParams): string {
  const id = Number(q.get('id') ?? 0);
  const error = q.get('error');
  const a = id
    ? (db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Parameters<typeof accountForm>[1])
    : undefined;
  if (id && !a) return t('<h1>找不到這個帳戶</h1><p class="sub"><a href="/accounts">回帳戶列表</a></p>');
  return `
<h1>${a ? t('編輯帳戶') : t('新增帳戶')}</h1>
<p class="sub">${a ? esc(a.name) : t('幣別建立後不能修改')} · <a href="/accounts">${t('回帳戶列表')}</a></p>
${error ? note(t('<b>沒有存檔</b>：{error}', { error: esc(error) })) : ''}
${
    a
      ? ''
      : note(
          t('要新增<b>股票、基金或債券</b>的話，用 <a href="/security/new">新增投資標的</a> —— 那裡會把標的和帳戶一起建好。只在這裡開帳戶的話，記一筆時的「標的」下拉選單裡會找不到它，那筆買進就記不了。'),
        )
  }
<section class="card">${accountForm(db, a, q.get('class'), submitted)}</section>`;
}

/**
 * Adding something new to invest in.
 *
 * Deliberately not part of the account form. A holding needs a security *and*
 * an account, and the account form only ever made the second -- so making
 * 股票_範例 there left the entry form with no 標的 to pick and the buy could not
 * be recorded. This page writes the pair.
 */
/** Strings static/app.js writes on the security form (its fallbacks). */
const SECURITY_JS = [N_('股票_'), N_('標的名稱')];

export function securityNewPage(db: DB, q: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const f = formData(db);
  const error = q.get('error');
  const created = q.get('created');
  const accId = q.get('acc');
  const classes = f.classes.filter((c) => SECURITY_CLASSES.includes(c.code));

  return `
<h1>${t('新增投資標的')}</h1>
<p class="sub">${t('建立一檔可以買賣的標的，順便把持有它的帳戶一起開好')} · <a href="/accounts">${t('回帳戶列表')}</a></p>
${
    created
      ? note(
          t('<b>已新增標的</b>：{name}', { name: esc(created) }) +
            (accId ? t(' · 帳戶也建好了，<a href="/account?id={id}">看帳戶</a>', { id: esc(accId) }) : '') +
            t('<div style="margin-top:6px">現在到 <a href="/new">記一筆</a> 選這個帳戶，就會出現股數、單價、手續費的欄位。下次<b>更新報價</b>會開始抓它的價格。</div>'),
        )
      : ''
  }
${error ? note(t('<b>沒有新增</b>：{error}', { error: esc(error) })) : ''}

<section class="card">
<form method="post" action="/security/save" class="entry" id="secform"${jsMessages(SECURITY_JS, esc)}
  data-hint="${esc(JSON.stringify(
    Object.fromEntries(
      QUOTE_SOURCES.map((s2) => {
        // Say it before the security is created, not after its price never arrives.
        const f = feedFor(s2.code);
        const off = f && !sourceEnabled(f) ? t('（非官方來源，目前未啟用：設定 {env}={feed} 才會自動抓價）', { env: ENV_VAR, feed: f }) : '';
        return [s2.code, s2.hint + off];
      }),
    ),
  ))}"
  data-prefix="${esc(JSON.stringify(accountPrefixes(db)))}">
  <div class="entry-grid">
    <label class="span2">${t('標的名稱')}<input type="text" name="name" id="sec-name" required autofocus
      placeholder="${esc(t('例如 範例科技、全球收益基金'))}"></label>
    <label>${t('資產類別')}<select name="assetClass" id="sec-class">
      ${classes.map((c) => `<option value="${esc(c.code)}">${esc(c.name)}</option>`).join('')}
    </select></label>
    <label>${t('幣別')}<select name="currency">
      ${currencyOptions(f.currencies, BASE)}
    </select></label>
    <label>${t('報價來源')}<select name="quoteSource" id="sec-src">
      ${QUOTE_SOURCES.map((s2) => `<option value="${esc(s2.code)}">${esc(s2.label)}</option>`).join('')}
    </select></label>
    <label>${t('報價代號')}<input type="text" name="quoteSymbol" id="sec-sym" placeholder="2330">
      <span class="dim tiny" id="sec-hint" style="margin-top:4px"></span></label>
    <label class="span2">${t('備註')}<input type="text" name="note" placeholder="${esc(t('選填'))}"></label>
  </div>

  <div class="tradebox" style="margin-top:14px">
    <label style="flex-direction:row;align-items:center;gap:8px">
      <input type="checkbox" name="createAccount" id="sec-mk" value="1" checked style="width:auto">
      ${t('同時建立持有帳戶')}</label>
    <div class="entry-grid" style="margin-top:10px">
      <label class="span2" id="sec-accwrap">${t('帳戶名稱')}<input type="text" name="accountName" id="sec-acc"
        placeholder="${esc(t('留空 = 依類別自動命名'))}"></label>
    </div>
  </div>

  <div style="margin-top:16px;display:flex;gap:10px;align-items:center">
    <button type="submit" class="primary">${t('建立')}</button>
    <a href="/accounts"><button type="button">${t('取消')}</button></a>
  </div>
</form>
</section>

`;
}

const CLASS_ORDER = ['cash', 'credit', 'equity', 'fund', 'bond', 'structured', 'insurance', 'pension', 'rosca', 'loan', 'other'];

export function accountsPage(db: DB, q: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const showClosed = q.get('closed') === '1';
  const SORTS = ['recent', 'balance', 'name'] as const;
  type SortKey = (typeof SORTS)[number];
  const sortBy: SortKey = (SORTS as readonly string[]).includes(q.get('sort') ?? '')
    ? (q.get('sort') as SortKey)
    : 'recent';
  // Each key has the direction you actually want first: newest activity, biggest
  // balance, but names from A. Clicking the active header flips it.
  const defaultDesc: Record<SortKey, boolean> = { recent: true, balance: true, name: false };
  const dir = q.get('dir');
  const desc = dir === 'asc' ? false : dir === 'desc' ? true : defaultDesc[sortBy];
  // Anything touched inside a fortnight reads as "in use"; older dates dim.
  const today = ledgerToday();
  const recentCut = new Date(Date.parse(today) - 14 * 86400_000).toISOString().slice(0, 10);
  const fx = fxTable(db);
  // Balances stop at today, the same as the account page. cashBalances(db) has no
  // date bound, and card debits are often pre-entered the moment the statement
  // arrives, so a bank account holding 1,000 read -9,000 in this column -- a
  // 10,000 debit dated next week had already been subtracted. Same trap actions.ts
  // documents for the shortfall walk.
  //
  // netWorthFrom already defaults asOf to today for the same reason, so this
  // brings the accounts page onto the basis the rest of the app was already on.
  const cash = cashBalances(db, today);
  const shares = shareCounts(db);
  const prices = latestPrices(db);
  const bondMarks = bondMarketValues(db);
  // Mortgages join the marked accounts. Walked through the ledger they come out
  // at 0.00 -- the payments net out inside the account and the debt was never a
  // transaction -- so 帳戶 showed nothing while 總覽 showed the full debt owed.
  const closedIds = new Set(
    (db.prepare('SELECT id FROM accounts WHERE is_closed = 1').all() as Array<{ id: number }>).map((a) => a.id),
  );
  const mortMarks = mortgageMarks(db);
  const polMarks = new Map([...policyMarks(db), ...pensionMarks(db), ...mortMarks]);
  const flows = upcomingFlows(db, 45);
  const in30 = new Date(Date.parse(today) + 30 * 86400_000).toISOString().slice(0, 10);

  const accounts = db
    .prepare(
      `SELECT a.id, a.name, a.currency, a.asset_class, a.is_closed, ac.name AS className,
              b.name AS bank,
              -- Both sides of a transfer count as activity on the account, or
              -- every credit card would look untouched since its last purchase
              -- while payments land on it every month.
              (SELECT MAX(d) FROM (
                 SELECT MAX(t.date) AS d FROM transactions t
                  WHERE t.account_id = a.id AND t.bill_id IS NULL
                 UNION ALL
                 SELECT MAX(t.date) FROM transactions t
                  WHERE t.to_account_id = a.id AND t.bill_id IS NULL)) AS lastActivity
         FROM accounts a
         JOIN asset_classes ac ON ac.code = a.asset_class
         LEFT JOIN banks b ON b.id = a.bank_id
        ${showClosed ? '' : 'WHERE a.is_closed = 0'}`,
    )
    .all() as Array<{
    id: number;
    name: string;
    currency: string;
    asset_class: string;
    is_closed: number;
    className: string;
    bank: string | null;
    lastActivity: string | null;
  }>;

  // 餘額 is left unsortable on purpose: a class can hold several currencies, so
  // that column is a mix of units. The base-currency one next to it is the comparable one.
  const accSort = (k: SortKey, label: string): string => {
    const active = k === sortBy;
    const next = active && desc === defaultDesc[k] ? (defaultDesc[k] ? 'asc' : 'desc') : defaultDesc[k] ? 'desc' : 'asc';
    const arrow = active ? (desc ? ' ▾' : ' ▴') : '';
    return (
      `<a class="sortlink${active ? ' on' : ''}" href="/accounts?sort=${k}&dir=${next}` +
      `${showClosed ? '&closed=1' : ''}">${esc(label)}<span class="arr">${arrow}</span></a>`
    );
  };

  // `base` is null for a currency with no rate (rule 2): shown as '—', sorted
  // last, left out of the class subtotal and named in a note at the top.
  const byAccount = new Map<number, { balance: D.Dec; base: D.Dec | null }>();
  const noRate = new Set<string>();
  for (const a of accounts) {
    let bal = polMarks.get(a.id) ?? bondMarks.get(a.id) ?? cash.get(a.id) ?? D.ZERO;
    if (!polMarks.has(a.id) && !bondMarks.has(a.id)) {
      for (const [sid, qty] of shares.get(a.id) ?? []) {
        const px = prices.get(sid);
        if (px && qty !== D.ZERO) bal += D.mul(qty, px.price);
      }
    }
    const rate = fx.get(a.currency);
    if (!rate && bal !== D.ZERO) noRate.add(a.currency);
    byAccount.set(a.id, { balance: bal, base: rate ? D.mul(bal, rate) : bal === D.ZERO ? D.ZERO : null });
  }

  // 30-day projection per account, for the "top up before it bounces" warning.
  const soon = new Map<number, D.Dec>();
  for (const f of flows) {
    if (f.date > in30 || f.amount === null) continue;
    soon.set(f.accountId, (soon.get(f.accountId) ?? D.ZERO) + f.amount);
  }

  /**
   * Which accounts run short, and by when.
   *
   * The walk lives in `actions.ts` now, because the dashboard needs the same
   * answer and two copies drift -- this page's copy started the running balance
   * from `cashBalances(db)`, which already includes rows dated in the future, so
   * an account opened at a large negative instead of its true small positive
   * balance and the breach a few days later was invisible. One function, one answer, both pages.
   */
  const shortRows = shortfalls(db);
  const shortByAccount = new Map<number, Shortfall>(shortRows.map((r: Shortfall) => [r.accountId, r]));
  const shortfalls_ = shortRows.map((hit: Shortfall) => ({ days: hit.days, html: shortfallHtml(hit) }));

  const classTotals: Array<{ label: string; total: D.Dec; count: number }> = [];
  const groups = CLASS_ORDER.filter((c) => accounts.some((a) => a.asset_class === c));

  const sections = groups
    .map((code) => {
      // Most-recently-touched first by default: the account the user is about to
      // record against is almost always one used in the last few days, and
      // hunting for it in a sixty-account list sorted by size is the friction
      // this page exists to remove. Ties fall back to size.
      const list = accounts
        .filter((a) => a.asset_class === code)
        .sort((x, y) => {
          const flip = desc ? 1 : -1;
          if (sortBy === 'name') {
            // localeCompare with zh-Hant so 帳戶 names sort the way they read
            // rather than by code point, which scatters the 股票_ prefix group.
            const c = x.name.localeCompare(y.name, 'zh-Hant');
            if (c !== 0) return c * flip;
          }
          if (sortBy === 'recent' && (x.lastActivity ?? '') !== (y.lastActivity ?? ''))
            return ((y.lastActivity ?? '') > (x.lastActivity ?? '') ? 1 : -1) * flip;
          const bx = byAccount.get(x.id)?.base ?? null;
          const by = byAccount.get(y.id)?.base ?? null;
          if (bx === null || by === null) return bx === by ? 0 : bx === null ? 1 : -1;
          return (by > bx ? 1 : by < bx ? -1 : 0) * flip;
        });
      const className = list[0]?.className ?? code;
      const subtotal = D.sum(list.flatMap((a) => {
        const v = byAccount.get(a.id)?.base;
        return v === null || v === undefined ? [] : [v];
      }));
      const isCash = code === 'cash';

      const rows = list.map((a) => {
        const b = byAccount.get(a.id)!;
        const change = soon.get(a.id) ?? D.ZERO;
        // Only a cash balance can be projected by adding a cash flow to it.
        // A marked balance -- a mortgage's reported principal, a policy's
        // surrender value, 勞退 -- is not cash, so the sum is a category error:
        // a mortgage payment of 30,000 that is mostly interest, added in full,
        // says the balance falls by 30,000 when only the ~10,000 of principal
        // moves it at all. Show the flow, not the sum.
        const projectable = !polMarks.has(a.id) && !bondMarks.has(a.id);
        const projected = projectable ? b.balance + change : null;
        // The ⚠ on the row and the note above it are now the same judgement.
        const short = isCash && shortByAccount.has(a.id);
        return [
          `<a href="/account?id=${a.id}"><b>${esc(a.name)}</b></a>` +
            ` <a href="/account/edit?id=${a.id}" class="rowact">${rowIcon('edit', t('編輯'))}</a>` +
            (a.is_closed ? ` <span class="pill">${t('已關閉')}</span>` : '') +
            (a.bank ? `<br><span class="dim tiny">${esc(a.bank)}</span>` : ''),
          `<span class="${signClass(b.balance)}">${money(b.balance, 2)}</span> <span class="dim tiny">${esc(a.currency)}</span>`,
          b.base === null ? `<span class="dim" title="${esc(t('沒有匯率'))}">—</span>` : money(b.base),
          change !== D.ZERO
            ? `<span class="${signClass(change)}">${change > 0n ? '+' : ''}${money(change)}</span>`
            : '<span class="dim">—</span>',
          change !== D.ZERO && projected !== null
            ? `<span class="${short ? 'flag' : ''}">${money(projected)}${short ? ' ⚠' : ''}</span>`
            : '<span class="dim">—</span>',
          a.lastActivity
            ? `<span class="${(a.lastActivity ?? '') >= recentCut ? '' : 'dim'}">${esc(a.lastActivity.slice(5))}` +
              `<span class="dim tiny"> ${esc(a.lastActivity.slice(0, 4))}</span></span>`
            : '<span class="dim">—</span>',
        ];
      });

      // A total row inside the table, not just in the card subtitle: the
      // subtitle is easy to miss and this is the number being looked for.
      // The 餘額 column is left blank on purpose -- a class can hold several
      // currencies and adding them up would be meaningless.
      classTotals.push({ label: className, total: subtotal, count: list.length });
      const currencies = new Set(list.map((a) => a.currency));
      const soonTotal = D.sum(list.map((a) => soon.get(a.id) ?? D.ZERO));
      rows.push([
        `${t('<b>合計</b>')} <span class="dim tiny">${tn('{n} 個帳戶', list.length)}</span>`,
        currencies.size === 1
          ? `<b>${money(D.sum(list.map((a) => byAccount.get(a.id)?.balance ?? D.ZERO)), 2)}</b> <span class="dim tiny">${esc([...currencies][0]!)}</span>`
          : `<span class="dim tiny">${t('{list} 混合', { list: [...currencies].join(' / ') })}</span>`,
        `<b>${money(subtotal)}</b>`,
        soonTotal !== D.ZERO ? `<span class="${signClass(soonTotal)}">${money(soonTotal)}</span>` : '<span class="dim">—</span>',
        '',
        '',
      ]);
      return card(
        className,
        table(
          [
            accSort('name', tc('field', '帳戶')),
            t('餘額'),
            accSort('balance', BASE),
            t('未來 30 天排程'),
            t('預估餘額'),
            accSort('recent', t('最後一筆')),
          ],
          rows,
          ['', 'r', 'r', 'r', 'r', 'r'],
          true,
        ),
        tn('{n} 個 · 小計 {amount} {cur}', list.length, { amount: money(subtotal), cur: BASE }),
      );
    })
    .join('');

  const props = propertyValues(db);
  for (const p of props) if (!fx.get(p.property.currency)) noRate.add(p.property.currency);
  // Loans live in their own table, not as accounts; without them the totals stop
  // short of net worth. But only the ones not already counted.
  //
  // The loan accounts carry the bank-reported balance now -- mortgageMarks went
  // into polMarks above so that 帳戶 could show the balance typed into the 本金
  // comment each month -- and this line still added the amortisation schedule on
  // top. The table listed 貸款 and 貸款未償 at nearly the same figure, one debt
  // twice: 負債合計 came out roughly double the true figure, and 淨資產 was short
  // by the whole loan.
  //
  // Same rule netWorthFrom uses: prefer the observation, derive only what has
  // none. A loan whose account has no mark still needs the schedule -- that is
  // the case in the demo database, where the comments the marks come from are
  // stripped out.
  const markedLoanAccounts = new Set(
    (
      db.prepare("SELECT id, name FROM accounts WHERE asset_class = 'loan'").all() as Array<{
        id: number;
        name: string;
      }>
    )
      .filter((a) => mortMarks.has(a.id))
      .map((a) => a.id),
  );
  const loanOwed = D.sum(
    allLoans(db)
      .filter((l) => l.account_id === null || !markedLoanAccounts.has(l.account_id))
      .map((l) => outstanding(l, today)),
  );
  const propCard = props.length
    ? card(
        t('不動產'),
        table(
          [t('名稱'), t('取得日'), t('購入價'), t('目前估值'), t('未實現'), t('估值依據')],
          props.map((p) => {
            const rate = fx.get(p.property.currency) ?? D.ZERO;
            const cost = D.fromMinor(p.property.purchase_price);
            void rate;
            return [
              `<b><a href="/property/edit?id=${p.property.id}">${esc(p.property.name)}</a></b>`,
              esc(p.property.acquired_date),
              money(cost),
              money(p.value),
              `<span class="${signClass(p.value - cost)}">${money(p.value - cost)}</span>`,
              `<span class="dim tiny">${esc(p.basis)}</span>`,
            ];
          }),
          ['', '', 'r', 'r', 'r', ''],
        ) +
          props
            .map(
              (p) =>
                `<p class="sub" style="margin:12px 0 0">${esc(p.property.note ?? '')}<br>` +
                t('估值紀錄：{list}', { list: valuations(db, p.property.id)
                  .map((v) => t('{date} {value}（{source}）', { date: esc(v.date), value: money(v.value), source: esc(v.source) }))
                  .join(t('　·　')) }) + '</p>',
            )
            .join(''),
        t('沒有每日報價，兩次估值之間為直線內插 · 點名稱可修改或加估值'),
      )
    : '';

  const next = flows.filter((f) => f.date >= today).slice(0, 20);
  const accName = new Map(accounts.map((a) => [a.id, a.name]));

  return `
<h1>${t('帳戶')}</h1>
<p class="sub">${t(`餘額算到<b>今天（{today}）</b>為止，已排定但還沒發生的不算在內 ——
點進帳戶可以看到那些列。總覽的淨資產用同一個基準（netWorthFrom 的 asOf 預設就是今天）。
<br>點帳戶名稱可看完整交易紀錄 · <a href="/account/edit">新增帳戶</a> · <a href="/property">不動產</a> · <a href="/loans">貸款</a>`, { today })}</p>
${
  noRate.size
    ? note(t('<b>{cur} 欄不完整</b>：{list} 沒有匯率，那些帳戶顯示「—」，沒有計入各類別合計。', { cur: BASE, list: [...noRate].map(esc).join(listSep()) }))
    : ''
}

${
  shortfalls_.length
    ? note(
        `<div id="short"><b>${t('需要補款')}</b>${
          shortfalls_.some((s: { days: number }) => s.days <= 2) ? ` <span class="neg">${t('— 有帳戶就快來不及了')}</span>` : ''
        }</div>` +
          [...shortfalls_]
            .sort((x, y) => x.days - y.days)
            .map((s) => `<div style="margin-top:4px">${s.html}</div>`)
            .join('') +
          '<div class="dim tiny" style="margin-top:6px">' +
          t('只計週期收支的排程與已登記的未來交易。平常手動轉入的錢不在推算內，所以這是「什麼都不做會如何」，不是預測。') + '</div>',
      )
    : ''
}

${card(
  t('近期排程扣款'),
  next.length
    ? table(
        [t('日期'), tc('field', '帳戶'), t('項目'), t('金額'), t('自動')],
        next.map((f) => [
          esc(f.date),
          accName.get(f.accountId) ? `<a href="/account?id=${f.accountId}">${esc(accName.get(f.accountId)!)}</a>` : '—',
          esc(f.label),
          f.amount === null
            ? `<span class="dim">${t('待填')}</span>`
            : `<span class="${signClass(f.amount)}">${f.estimate ? t('約 {amount}', { amount: money(f.amount) }) : money(f.amount)}</span>`,
          f.automatic ? `<span class="pill">${t('自動')}</span>` : '',
        ]),
        ['', '', '', 'r', ''],
      )
    : `<p class="empty">${t('未來 45 天沒有排程')}</p>`,
  t('來自週期收支的排程'),
)}

<p class="sub" style="display:flex;gap:8px;align-items:center;margin-bottom:14px">
  <span class="dim tiny">${t('排序')}</span>
  <a href="/accounts?sort=recent${showClosed ? '&closed=1' : ''}">
    <button type="button"${sortBy === 'recent' ? ' class="primary"' : ''}>${t('最後一筆')}</button></a>
  <a href="/accounts?sort=balance${showClosed ? '&closed=1' : ''}">
    <button type="button"${sortBy === 'balance' ? ' class="primary"' : ''}>${t('金額')}</button></a>
  <a href="/accounts?sort=name${showClosed ? '&closed=1' : ''}">
    <button type="button"${sortBy === 'name' ? ' class="primary"' : ''}>${t('名稱')}</button></a>
  <span class="dim tiny">${t('每個分類內排序，分類本身的順序不變。預先登記的未來交易也算 —— 那些正是你在用的帳戶')}</span>
</p>

${propCard}${sections}

${(() => {
  // Property and loans are not accounts, so the account sections alone never
  // add up to net worth. They are listed here to make the difference explicit
  // rather than leaving the reader to wonder why the totals do not tie.
  const propTotal = D.sum(
    props.flatMap((p) => {
      const r = fx.get(p.property.currency);
      return r ? [D.mul(p.value, r)] : [];
    }),
  );
  // Closed accounts are off the listing above but not out of net worth:
  // netWorthFrom keeps any that still hold something, deliberately -- a closed
  // foreign-currency account can still hold a few units. Closed stock accounts
  // holding a small residual between them were exactly what this page's 淨資產
  // was short of 總覽's.
  // Shown as its own line for the same reason 不動產 is: the difference is
  // explained on the page rather than left for the reader to find.
  const closedResidual = D.sum(
    netWorthFrom(db)
      .positions.filter((p) => p.accountId !== null && closedIds.has(p.accountId))
      .map((p) => p.base),
  );
  const accountsTotal = D.sum(classTotals.map((c) => c.total));
  // Taken from netWorthFrom rather than re-derived, so the two pages cannot
  // disagree -- and they did, by 305.
  //
  // The rows above net each class to one number, which is what a reader of a
  // class table wants. Splitting assets from liabilities on the sign of that net
  // is not: a stored-value card can be a few dollars overdrawn inside a positive
  // cash class, a fund account can sit below zero inside a positive fund class,
  // and a credit card can be in credit inside a negative card class. netWorthFrom splits on each position's own sign, which is
  // the right answer -- an overdrawn card is a debt whatever class it is filed
  // under -- and now there is one answer instead of two.
  const nwTotals = netWorthFrom(db);
  const assets = nwTotals.assets;
  const liabs = nwTotals.liabilities;
  return card(
    t('各類別合計'),
    table(
      [t('類別'), t('帳戶數'), t('合計 {cur}', { cur: BASE })],
      [
        // A class whose accounts all net to zero is noise -- the 房屋貸款
        // accounts are pass-throughs; the real liability is the loan table.
        ...classTotals.filter((c) => c.total !== D.ZERO).map((c) => [
          esc(c.label),
          String(c.count),
          `<span class="${signClass(c.total)}">${money(c.total)}</span>`,
        ]),
        ...(propTotal > 0n ? [[t('不動產'), '—', `<span class="up">${money(propTotal)}</span>`]] : []),
        ...(closedResidual !== D.ZERO
          ? [[t('已關閉帳戶餘值'), '—', `<span class="${signClass(closedResidual)}">${money(closedResidual)}</span>`]]
          : []),
        ...(loanOwed > 0n ? [[t('貸款未償'), '—', `<span class="down">${money(-loanOwed)}</span>`]] : []),
        [
          t('<b>資產合計</b>'),
          '',
          `<b class="up">${money(assets)}</b>`,
        ],
        [t('<b>負債合計</b>'), '', `<b class="down">${money(liabs)}</b>`],
        [t('<b>淨資產</b>'), '', `<b>${money(assets + liabs)}</b>`],
      ],
      ['', 'r', 'r'],
    ),
    t('帳戶小計 {amount}，加上不動產與貸款後才是淨資產', { amount: money(accountsTotal) }),
  );
})()}

<p class="sub">
  <a href="/accounts?sort=${sortBy}${showClosed ? '' : '&closed=1'}"><button type="button">${showClosed ? t('隱藏已關閉帳戶') : t('顯示已關閉帳戶')}</button></a>
  <a href="/account/edit"><button type="button">${t('新增帳戶')}</button></a>
</p>
`;
}

/* ------------------------------------------------------- 單一帳戶 */

export interface TradeCells {
  tradeType: string | null;
  quantity: string | null;
  price: string | null;
  commission: string | null;
  security: string | null;
}

/**
 * The share count, price and commission behind an investment transaction.
 *
 * The register showed only date, type, amount and comment, so a stock purchase
 * read as a bare number -- the 股數 and 單價 were in the ledger the whole time,
 * just never joined.
 *
 * A `dividend` row deliberately shows no price: `trades.price` on those is the
 * market price on the payment date, not the dividend per share (a distribution
 * can carry 86.10, which is what the stock cost that day). Printing
 * it beside 「配息」 would invite reading it as the rate.
 */
export function tradeDetail(cells: TradeCells): string {
  if (!cells.tradeType) return '';
  const qty = D.parse(cells.quantity ?? '0');
  const px = D.parse(cells.price ?? '0');
  const fee = D.parse(cells.commission ?? '0');
  const label =
    cells.tradeType === 'buy'
      ? tc('trade', '買')
      : cells.tradeType === 'sell'
        ? tc('trade', '賣')
        : cells.tradeType === 'add_shares'
          ? tc('trade', '增加')
          : cells.tradeType === 'remove_shares'
            ? tc('trade', '減少')
            : tc('trade', '配息');
  const parts: string[] = [];
  if (qty !== D.ZERO) parts.push(t('{label} {qty} 股', { label, qty: money(qty, 0) }));
  else parts.push(label);
  if (px !== D.ZERO && cells.tradeType !== 'dividend') parts.push(`@ ${money(px, 2)}`);
  if (fee !== D.ZERO) parts.push(t('手續費 {fee}', { fee: money(fee, 0) }));
  return (
    `<br><span class="trade">${esc(cells.security ?? '')} · ${parts.join(' · ')}</span>`
  );
}

export function accountPage(db: DB, q: URLSearchParams): string {
  const id = Number(q.get('id') ?? 0);
  const offset = Math.max(0, Number(q.get('offset') ?? 0) || 0);
  const PAGE = 150;
  const a = db
    .prepare(
      `SELECT a.*, ac.name AS className, b.name AS bank FROM accounts a
         JOIN asset_classes ac ON ac.code = a.asset_class
         LEFT JOIN banks b ON b.id = a.bank_id WHERE a.id = ?`,
    )
    .get(id) as
    | {
        id: number;
        name: string;
        currency: string;
        asset_class: string;
        is_closed: number;
        comment: string | null;
        className: string;
        bank: string | null;
      }
    | undefined;
  if (!a) return t('<h1>找不到這個帳戶</h1><p class="sub"><a href="/accounts">回帳戶列表</a></p>');

  // cashBalances(db) has no date bound, so it includes rows dated in the future
  // -- and card debits are often pre-entered the moment the statement arrives.
  // The headline 餘額 of an account holding 1,000 read -9,000, because a 10,000
  // debit dated next week was already subtracted. This is the same trap
  // actions.ts documents for the shortfall walk; the walk was fixed, this number
  // was the one left.
  const asOf = ledgerToday();
  const cash = cashBalances(db, asOf).get(id) ?? D.ZERO;
  const cashScheduled = cashBalances(db).get(id) ?? D.ZERO;
  const scheduled = db
    .prepare(
      `SELECT date, comment,
              CASE WHEN account_id = ? THEN -CASE WHEN type = 'transfer' THEN amount ELSE -amount END
                   ELSE transfer_amount END AS minor
         FROM transactions
        WHERE (account_id = ? OR to_account_id = ?) AND bill_id IS NULL AND date > ?
        ORDER BY date`,
    )
    .all(id, id, id, asOf) as Array<{ date: string; comment: string | null; minor: number }>;
  const bondMark = bondMarketValues(db).get(id);
  const prices = latestPrices(db);
  const holdings: Array<[number, D.Dec]> = [...(shareCounts(db).get(id) ?? new Map())].filter(([, q2]) => q2 !== D.ZERO);
  let holdingValue = D.ZERO;
  for (const [sid, qty] of holdings) {
    const px = prices.get(sid);
    if (px) holdingValue += D.mul(qty, px.price);
  }
  // 勞退: 勞保局 is the only source, so the statement beats the ledger walk here
  // exactly as it does on the accounts list. Without this the list and the account
  // page showed two different values, with nothing to reconcile them.
  const pension = pensionValues(db).find((p) => p.accountId === id);
  const mortgage = mortgageMarks(db).get(id);
  const balance = pension?.value ?? bondMark ?? mortgage ?? cash + holdingValue;
  // Only the cash path can be moved by a scheduled row; a 勞退 statement, a bond
  // mark and a mortgage balance are all marks, not walks.
  const isWalked = pension === undefined && bondMark === undefined && mortgage === undefined;
  const myShort = shortfalls(db).find((h) => h.accountId === id);

  const total = (
    db
      .prepare('SELECT COUNT(*) AS n FROM transactions WHERE (account_id = ? OR to_account_id = ?) AND bill_id IS NULL')
      .get(id, id) as { n: number }
  ).n;

  const rows = db
    .prepare(
      `SELECT t.id, t.date, t.type, t.amount, t.transfer_amount, t.comment, t.origin,
              t.account_id, t.to_account_id, oa.name AS other, oa.currency AS otherCurrency,
              c.full_name AS category, p.name AS payee,
              tr.type AS tradeType, tr.quantity, tr.price, tr.commission, sec.name AS security
         FROM transactions t
         LEFT JOIN accounts oa ON oa.id = CASE WHEN t.account_id = ? THEN t.to_account_id ELSE t.account_id END
         LEFT JOIN transaction_splits s ON s.transaction_id = t.id
         LEFT JOIN categories c ON c.id = s.category_id
         LEFT JOIN payees p ON p.id = t.payee_id
         LEFT JOIN trades tr ON tr.transaction_id = t.id
         LEFT JOIN securities sec ON sec.id = tr.security_id
        WHERE (t.account_id = ? OR t.to_account_id = ?) AND t.bill_id IS NULL
        ORDER BY t.date DESC, t.id DESC LIMIT ${PAGE} OFFSET ${offset}`,
    )
    .all(id, id, id) as Array<{
    id: number;
    date: string;
    type: string;
    amount: number;
    transfer_amount: number | null;
    comment: string | null;
    origin: string;
    account_id: number;
    to_account_id: number | null;
    other: string | null;
    otherCurrency: string | null;
    category: string | null;
    payee: string | null;
    tradeType: string | null;
    quantity: string | null;
    price: string | null;
    commission: string | null;
    security: string | null;
  }>;

  // Running balance across the whole history, sampled monthly for the chart.
  const all = db
    .prepare(
      `SELECT date, type, amount, transfer_amount, account_id, to_account_id FROM transactions
        WHERE (account_id = ? OR to_account_id = ?) AND bill_id IS NULL ORDER BY date, id`,
    )
    .all(id, id) as Array<{
    date: string;
    type: string;
    amount: number;
    transfer_amount: number | null;
    account_id: number;
    to_account_id: number | null;
  }>;
  const init = (db.prepare('SELECT initial_balance AS b FROM accounts WHERE id = ?').get(id) as { b: number }).b;
  let run = D.fromMinor(init);
  const monthlyCash = new Map<string, D.Dec>();
  for (const t of all) {
    if (t.type === 'transfer') {
      if (t.account_id === id) run -= D.fromMinor(t.amount);
      if (t.to_account_id === id) run += D.fromMinor(t.transfer_amount ?? 0);
    } else if (t.account_id === id) run += D.fromMinor(t.amount);
    monthlyCash.set(t.date.slice(0, 7), run);
  }

  // On a holding account the cash line alone is not the balance, and plotting it
  // under that label contradicts the figure directly above it. An account that spends
  // all its accumulated cash on shares has a "餘額走勢" that falls to zero and
  // flatlines there for years -- while the tile shows the full holding value,
  // because the shares are the balance. Shares are valued at each month from the
  // price history, the same basis the tile uses.
  const tradeRows = db
    .prepare(
      `SELECT t.date, tr.security_id AS sid, tr.type, tr.quantity
         FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
        WHERE t.account_id = ? AND t.bill_id IS NULL ORDER BY t.date, t.id`,
    )
    .all(id) as Array<{ date: string; sid: number; type: string; quantity: string | null }>;
  const SIGN: Record<string, number> = { buy: 1, add_shares: 1, sell: -1, remove_shares: -1 };
  const quotes = new Map<number, Array<{ date: string; price: D.Dec }>>();
  for (const sid of new Set(tradeRows.map((r) => r.sid))) {
    quotes.set(
      sid,
      (
        db
          .prepare('SELECT date, price FROM security_prices WHERE security_id = ? ORDER BY date')
          .all(sid) as Array<{ date: string; price: string }>
      ).map((r) => ({ date: r.date, price: D.parse(r.price) })),
    );
  }
  // Walked with a cursor per security rather than re-scanned per month: a stock
  // account carries thousands of daily quotes, and a fresh scan for every month
  // of a twenty-year account is quadratic for no reason.
  const cursor = new Map<number, number>();
  const lastQuote = new Map<number, D.Dec>();
  const priceAt = (sid: number, month: string): D.Dec | null => {
    const list = quotes.get(sid) ?? [];
    let i = cursor.get(sid) ?? 0;
    while (i < list.length && list[i]!.date.slice(0, 7) <= month) {
      lastQuote.set(sid, list[i]!.price);
      i++;
    }
    cursor.set(sid, i);
    return lastQuote.get(sid) ?? null;
  };

  // Every month from first activity to now, not only the months something
  // happened in. A holding whose last trade was two years ago may have been
  // re-priced since; on a transaction-only axis the line simply stopped, years
  // and a large amount short of where the holding actually is.
  const firstMonth = [...monthlyCash.keys(), ...tradeRows.map((r) => r.date.slice(0, 7))].sort()[0];
  const nowMonth = ledgerToday().slice(0, 7);
  const months: string[] = [];
  if (firstMonth) {
    const step = (ym: string) => {
      const [y, m] = ym.split('-').map(Number) as [number, number];
      return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
    };
    for (let m = firstMonth; m <= nowMonth; m = step(m)) months.push(m);
  }
  // A bond is held in the ledger at purchase cost and marked to market
  // separately, so its cash line is the cost -- which is not what the tile above
  // says. A bond can sit at 10,000 of cost against a 7,800 mark.
  //
  // The mark applies only from its own date onward, matching the net-worth
  // curve: a 2026 broker quote says nothing about 2024, and cost beats a figure
  // dragged back through time it does not belong to.
  // 勞退 too: 勞保局's figure applies from the statement date onward, and the
  // ledger's contributions carry it forward from there. Before that date the walk
  // stands -- a 2026 statement says nothing about 2019, which is the same rule the
  // bond marks and the net-worth curve follow.
  const pensionSeries = pension ? { from: pension.asOf.slice(0, 7), statement: pension.statement } : null;
  const bondTerm = db
    .prepare(
      `SELECT face_value AS fv, market_price AS px, market_price_date AS d FROM bond_terms
        WHERE account_id = ? AND market_price IS NOT NULL`,
    )
    .get(id) as { fv: number; px: string; d: string | null } | undefined;
  const bondValue = bondTerm
    ? D.div(D.mul(D.fromMinor(bondTerm.fv), D.parse(bondTerm.px)), D.parse('100'))
    : null;

  const shares = new Map<number, D.Dec>();
  let ti = 0;
  let lastCash = D.fromMinor(init);
  const series: Array<[string, D.Dec]> = [];
  const cashSeries: Array<[string, D.Dec]> = [];
  for (const m of months) {
    while (ti < tradeRows.length && tradeRows[ti]!.date.slice(0, 7) <= m) {
      const r = tradeRows[ti]!;
      const sign = SIGN[r.type] ?? 0;
      if (sign) shares.set(r.sid, (shares.get(r.sid) ?? D.ZERO) + BigInt(sign) * D.parse(r.quantity));
      ti++;
    }
    lastCash = monthlyCash.get(m) ?? lastCash;
    let value = D.ZERO;
    for (const [sid, q] of shares) {
      const px = priceAt(sid, m);
      // No quote yet means unknown, not zero -- carrying the shares at nothing
      // would draw a dip that never happened.
      if (q !== D.ZERO && px !== null) value += D.mul(q, px);
    }
    let marked = lastCash + value;
    if (bondValue !== null && (!bondTerm?.d || m >= bondTerm.d.slice(0, 7))) marked = bondValue;
    else if (pensionSeries && m >= pensionSeries.from) {
      const later = db
        .prepare(
          `SELECT COALESCE(SUM(transfer_amount), 0) AS s FROM transactions
            WHERE to_account_id = ? AND bill_id IS NULL AND date > ? AND substr(date, 1, 7) <= ?`,
        )
        .get(id, pension!.asOf, m) as { s: number };
      marked = pensionSeries.statement + D.fromMinor(later.s);
    }
    series.push([m, marked]);
    cashSeries.push([m, lastCash]);
  }
  // Two different reasons the balance can diverge from the cash line, and they
  // need different labels: shares valued at market, or a bond's broker mark
  // against the cost it is carried at.
  const hasShares = tradeRows.length > 0;
  const secondLine = hasShares
    ? t('其中現金')
    : bondValue !== null
      ? t('購入成本')
      : pensionSeries
        ? t('帳本記到的提繳')
        : null;
  const diverges = series.some(([, v], i) => v !== cashSeries[i]![1]);

  const details = holdingDetails(db, id);
  const held = details.filter((h) => !h.closed);
  const closed = details.filter((h) => h.closed);
  const perf = positionPerformance(db).find((p) => p.accountId === id);
  // Read regardless of perf: a holding whose only activity is distributions paid
  // into a bank has no flows, so positionPerformance leaves it out, but its
  // payments still belong on this page.
  const distRows = positionDistributions(db).get(id) ?? [];
  const distMissing = distRows.filter((r) => r.amount === null).length;
  // A missing rate is never shown as 0: nothing converted is 「—」, and a partial
  // sum says it is only the known part.
  const distAmount = (total: D.Dec, n: number, missing: number, bold = false) =>
    missing === n
      ? `<span class="dim">—</span> <span class="pill">${tn('{n} 筆缺匯率', missing)}</span>`
      : (bold ? `<b>${money(total, 0)}</b>` : money(total, 0)) +
        (missing ? ` <span class="pill">${tn('已知小計，{n} 筆缺匯率', missing)}</span>` : '');
  const pc = (d: D.Dec | null) => (d === null ? '—' : (Number(D.toString(d, 6)) * 100).toFixed(1) + '%');

  const perfCard =
    perf && (perf.invested !== D.ZERO || perf.marketValue !== D.ZERO)
      ? `<section class="card"><div class="hero">
           <div><div class="tile-label">${t('投入成本')}</div><div class="tile-num">${money(perf.invested, 0)}</div></div>
           <div><div class="tile-label">${t('目前市值')}</div><div class="tile-num">${money(perf.marketValue, 0)}</div></div>
           <div><div class="tile-label">${t('未實現損益')}</div>
             <div class="tile-num ${signClass(perf.unrealised)}">${money(perf.unrealised, 0)}</div></div>
           ${
             perf.realised !== D.ZERO
               ? `<div><div class="tile-label">${t('已實現')}</div>
                    <div class="tile-num ${signClass(perf.realised)}">${money(perf.realised, 0)}</div></div>`
               : ''
           }
           ${
             // Part of 總報酬 like the two above: without it the tiles do not add
             // up, and a holding that pays out most of its return looks idle.
             distRows.length
               ? `<div><div class="tile-label">${t('配息')}</div>
                    <div class="tile-num">${
                      distMissing === distRows.length
                        ? '<span class="dim">—</span>'
                        : `<span class="${signClass(perf.income)}">${money(perf.income, 0)}</span>`
                    }${
                      // Beside the number, not under it: the tiles align on their
                      // bottom edge, and an extra line would lift this one.
                      distMissing ? ` <span class="dim tiny">${t('不完整')}</span>` : ''
                    }</div></div>`
               : ''
           }
           <div><div class="tile-label">${t('總報酬')}</div>
             <div class="tile-num ${signClass(perf.totalGain)}">${perf.simpleReturn === null ? '—' : pc(perf.simpleReturn)}</div></div>
           ${
             perf.xirr !== null && perf.holdingYears !== null && perf.holdingYears >= 1
               ? `<div><div class="tile-label">XIRR</div>
                    <div class="tile-num ${perf.xirr > 0 ? 'up' : 'down'}">${(perf.xirr * 100).toFixed(1)}%</div></div>`
               : ''
           }
         </div>${
           perf.employeeGrant
             ? `<p class="sub" style="margin:14px 0 0">${t('員工配股：股數只記在備註文字裡，帳本無完整取得成本，報酬率僅供參考。')}</p>`
             : ''
         }${
           perf.unconvertedIncome.length
             ? note(t('有配息缺匯率（{pairs}），沒有算進配息與總報酬。', { pairs: esc(perf.unconvertedIncome.join(listSep())) }))
             : ''
         }</section>`
      : '';

  const holdingsCard = held.length
    ? card(
        t('持股'),
        table(
          [t('標的'), t('股數'), t('平均成本'), t('最新價'), t('成本'), t('市值'), t('未實現'), t('報酬率')],
          held.map((h) => [
            `<b>${esc(h.name)}</b>` +
              (h.symbol ? ` <span class="dim tiny">${esc(h.symbol)}</span>` : '') +
              (h.hasFreeShares ? ` <span class="pill">${t('含無成本股數')}</span>` : ''),
            D.format(h.quantity, 3),
            h.averageCost ? D.format(h.averageCost, 2) : '<span class="dim">—</span>',
            (h.price
              ? `${D.format(h.price, 2)}<br><span class="dim tiny">${esc(h.priceDate ?? '')}</span>`
              : '<span class="dim">—</span>') +
              // Never a silent zero or a silently frozen price: say why it is not moving.
              (h.sourceDisabled
                ? `<br><span class="pill" title="${esc(h.sourceDisabled)}">${t('價格來源未啟用')}</span>`
                : ''),
            h.costBasis ? money(h.costBasis, 0) : '<span class="dim">—</span>',
            h.marketValue ? money(h.marketValue, 0) : '<span class="dim">—</span>',
            h.unrealised === null
              ? '<span class="dim">—</span>'
              : `<span class="${signClass(h.unrealised)}">${money(h.unrealised, 0)}</span>`,
            h.returnPct === null ? '<span class="dim">—</span>' : `<span class="${signClass(h.unrealised ?? 0n)}">${pc(h.returnPct)}</span>`,
          ]),
          ['', 'r', 'r', 'r', 'r', 'r', 'r', 'r'],
        ),
        t('{cur} · 平均成本法', { cur: a.currency }),
      )
    : '';

  // Distributions by year, from the same rows as the 配息 tile above -- so the
  // total under the table is that tile, to the cent. Many holdings pay most of
  // their return this way (an unlisted employee share, a monthly-distribution
  // fund), and only the yearly view shows whether the payout is growing.
  const byYear = new Map<string, { n: number; total: D.Dec; missing: number; original: Map<string, D.Dec> }>();
  for (const r of distRows) {
    const y = r.date.slice(0, 4);
    const e = byYear.get(y) ?? { n: 0, total: D.ZERO, missing: 0, original: new Map<string, D.Dec>() };
    e.n++;
    if (r.amount === null) e.missing++;
    else e.total += r.amount;
    e.original.set(r.currency, (e.original.get(r.currency) ?? D.ZERO) + r.original);
    byYear.set(y, e);
  }
  // The paid currency is worth its own column only when it differs from the
  // account's: a TWD fund paying TWD would just repeat the amount.
  const foreignPaid = distRows.some((r) => r.currency !== a.currency);
  const distTotal = D.sum(distRows.filter((r) => r.amount !== null).map((r) => r.amount!));
  const paidCell = (m: Map<string, D.Dec>) =>
    [...m].map(([cur, v]) => `${esc(cur)} ${money(v, 2)}`).join(t(' ＋ '));
  const distCard = distRows.length
    ? card(
        t('每年配息'),
        table(
          [t('年度'), t('筆數'), ...(foreignPaid ? [t('入帳金額')] : []), t('配息')],
          [...byYear]
            .sort(([x], [y]) => (x < y ? 1 : -1))
            .map(([y, e]) => [
              esc(y),
              String(e.n),
              ...(foreignPaid ? [paidCell(e.original)] : []),
              distAmount(e.total, e.n, e.missing),
            ])
            .concat([
              [
                `<b>${t('合計')}</b>`,
                `<b>${distRows.length}</b>`,
                ...(foreignPaid ? [''] : []),
                distAmount(distTotal, distRows.length, distMissing, true),
              ],
            ]),
          ['', 'r', ...(foreignPaid ? ['r'] : []), 'r'],
        ) +
          `<details style="margin-top:10px"><summary class="tiny">${tn('逐筆明細（{n} 筆）', distRows.length)}</summary>` +
          table(
            [t('日期'), t('入帳帳戶'), ...(foreignPaid ? [t('入帳金額')] : []), t('配息')],
            [...distRows].reverse().map((r) => [
              `<a href="/new?edit=${r.transactionId}">${esc(r.date)}</a>`,
              esc(r.account),
              ...(foreignPaid ? [`${esc(r.currency)} ${money(r.original, 2)}`] : []),
              r.amount === null ? `<span class="pill">${t('缺匯率')}</span>` : money(r.amount, 2),
            ]),
            ['', '', ...(foreignPaid ? ['r'] : []), 'r'],
          ) +
          `</details>`,
        foreignPaid
          ? t('{cur} · 依每筆入帳日的匯率換算', { cur: a.currency })
          : a.currency,
      )
    : '';

  // Closed positions live in their own table: reading a current holding and a
  // position sold three years ago off the same rows invites mistaking one for
  // the other.
  const closedCard = closed.length
    ? card(
        t('已平倉'),
        table(
          [t('標的'), t('最後異動'), t('已實現損益')],
          closed.map((h) => [
            esc(h.name) + (h.symbol ? ` <span class="dim tiny">${esc(h.symbol)}</span>` : ''),
            `<span class="dim">${esc(h.lastActivity)}</span>`,
            h.realised === D.ZERO
              ? '<span class="dim">—</span>'
              : `<span class="${signClass(h.realised)}">${money(h.realised, 0)}</span>`,
          ]),
          ['', '', 'r'],
        ),
        tn('{n} 檔已不再持有', closed.length),
      )
    : '';

  // Above this many marks the series is a daily feed and only recent years fit
  // on a chart; below it, every point is worth showing.
  const DENSE_POINTS = 60;
  const fiveYearsAgo = new Date(Date.parse(ledgerToday()) - 1826 * 86400_000).toISOString().slice(0, 10);
  const shift = (iso: string, months: number) => {
    const d = new Date(iso);
    d.setMonth(d.getMonth() + months);
    return d.toISOString().slice(0, 10);
  };

  const SHAPE: Record<string, { kind: 'buy' | 'sell'; label: string }> = {
    buy: { kind: 'buy', label: t('買進') },
    add_shares: { kind: 'buy', label: t('增加股數') },
    sell: { kind: 'sell', label: t('賣出') },
    remove_shares: { kind: 'sell', label: t('減少股數') },
  };

  /**
   * One holding's price history, with its trades marked on it.
   *
   * Closed positions get one too, and the window is different for them. A
   * five-year cut is the right default while you still hold something; once it
   * is sold the interesting span is the holding period *and what happened
   * after* -- "was selling that a good call" is the question a closed position
   * actually raises, and it cannot be answered by a chart that stops at the
   * sale. So the window runs from three months before the first trade to a year
   * after the last, and the reference line is the average price paid rather
   * than an average cost that no longer exists.
   */
  // Google-style range chips. Kept short on purpose -- this answers "how has it
  // moved lately", not "let me pick an arbitrary window".
  const RANGES: Array<{ key: string; label: string; months: number | null }> = [
    { key: '1m', label: t('1 個月'), months: 1 },
    { key: '6m', label: t('6 個月'), months: 6 },
    { key: 'ytd', label: t('年初至今'), months: 0 },
    { key: '1y', label: t('1 年'), months: 12 },
    { key: '5y', label: t('5 年'), months: 60 },
    { key: 'max', label: t('全部'), months: null },
  ];
  const range = q.get('range') ?? '5y';
  const today = ledgerToday();
  const rangeChips = (anchorId: string): string =>
    `<div class="ranges">` +
    RANGES.map(
      (r) =>
        `<a class="rchip${r.key === range ? ' on' : ''}" href="/account?id=${id}&range=${r.key}#${anchorId}">${esc(r.label)}</a>`,
    ).join('') +
    `</div>`;

  const priceCard = (h: (typeof details)[number]): string => {
    const full = db
      .prepare(
        `SELECT date, price FROM security_prices WHERE security_id = ? AND CAST(price AS REAL) > 0
          ORDER BY date`,
      )
      .all(h.securityId) as Array<{ date: string; price: string }>;
    if (full.length < 3) return '';

    const trades = db
      .prepare(
        `SELECT t.date, tr.type, tr.quantity, tr.price
           FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
          WHERE tr.security_id = ? AND tr.type IN ('buy','sell','add_shares','remove_shares')
          ORDER BY t.date`,
      )
      .all(h.securityId) as Array<{ date: string; type: string; quantity: string; price: string }>;

    // The window follows the data, not the calendar. A five-year cut is right
    // for a daily-quoted stock and wrong for an unlisted holding whose only
    // marks are one company announcement a year -- it left four points on the chart.
    const daily = full.length > DENSE_POINTS;
    // A range picked from the URL wins over the automatic window. Deliberately
    // only offered for daily-quoted holdings: an unlisted share with one mark a year, so
    //「1 個月」would leave nothing to draw.
    const picked = daily && !h.closed ? RANGES.find((r) => r.key === range) : undefined;
    const from = picked
      ? picked.months === null
        ? '0000-00-00'
        : picked.key === 'ytd'
          ? today.slice(0, 4) + '-01-01'
          : shift(today, -picked.months)
      : h.closed && trades.length
        ? shift(trades[0]!.date, -3)
        : daily
          ? fiveYearsAgo
          : '0000-00-00';
    const to = h.closed && trades.length ? shift(trades[trades.length - 1]!.date, 12) : '9999-99-99';
    const series = picked || daily || h.closed ? full.filter((r) => r.date >= from && r.date <= to) : full;
    if (series.length < 3) return '';

    // One point per year for a sparse series: an unlisted holding can carry the
    // same value twice in a year (a manually entered announcement and the figure
    // the import recorded weeks later), which drew as meaningless little steps.
    const yearly = !daily;
    const points = yearly
      ? [...new Map(series.map((r) => [r.date.slice(0, 4), r])).values()]
      : series;
    const pts = points.map((r) => ({
      x: yearly ? r.date.slice(0, 4) : r.date.slice(2, 7),
      y: Number(D.toString(D.parse(r.price), 4)),
    }));

    // Where each trade sits on the price line. The x axis is a list of quote
    // dates, not a time scale, so a trade lands between the two quotes that
    // bracket it -- snapping to the nearest point would put a purchase on the
    // wrong side of a gap after a long holiday.
    const dates = points.map((r) => r.date);
    const posOf = (d: string): number | null => {
      if (d < dates[0]! || d > dates[dates.length - 1]!) return null;
      const i = dates.findIndex((x) => x >= d);
      if (i <= 0) return 0;
      const prev = Date.parse(dates[i - 1]!);
      const span = Date.parse(dates[i]!) - prev;
      return i - 1 + (span ? (Date.parse(d) - prev) / span : 0);
    };
    const marks = trades
      .map((tx) => {
        const at = posOf(tx.date);
        const s = SHAPE[tx.type];
        if (at === null || !s) return null;
        return {
          at,
          kind: s.kind,
          label: t('{date} {label} {qty} 股 @ {price}', { date: tx.date, label: s.label, qty: D.format(D.parse(tx.quantity), 0), price: D.format(D.parse(tx.price), 2) }),
        };
      })
      .filter((m): m is NonNullable<typeof m> => m !== null);
    const offChart = trades.length - marks.length;

    // A sold position has no average cost left, so the line becomes what was
    // actually paid: the quantity-weighted average of the buys.
    let refLine: { value: number; label: string } | undefined;
    if (h.averageCost) {
      refLine = { value: Number(D.toString(h.averageCost, 4)), label: t('平均成本 {price}', { price: D.format(h.averageCost, 2) }) };
    } else if (h.closed) {
      let qty = D.ZERO;
      let paid = D.ZERO;
      for (const t of trades) {
        if (t.type !== 'buy') continue;
        const q = D.parse(t.quantity);
        qty += q;
        paid += D.mul(q, D.parse(t.price));
      }
      if (qty > D.ZERO) {
        const avg = D.div(paid, qty);
        refLine = { value: Number(D.toString(avg, 4)), label: t('平均買價 {price}', { price: D.format(avg, 2) }) };
      }
    }

    const span = h.closed
      ? t('{from}–{to} · 持有期間前後', { from: esc(pts[0]!.x), to: esc(pts[pts.length - 1]!.x) })
      : yearly
        ? tn('全部歷史 · {n} 年（每年取第一筆）· {from}–{to}', pts.length, { from: esc(pts[0]!.x), to: esc(pts[pts.length - 1]!.x) })
        : tn('近 5 年 · {n} 個報價點', series.length);
    const anchorId = `px${h.securityId}`;
    return card(
      t('{name} 股價', { name: h.name }),
      // Only where a range makes sense: a daily series that is still held.
      (daily && !h.closed ? rangeChips(anchorId) : '') +
      lineChart([{ name: t('收盤'), points: pts, slot: 0 }], {
        id: anchorId,
        height: 200,
        zeroBaseline: false,
        format: (n) => n.toFixed(n < 100 ? 2 : 0),
        refLine,
        marks,
      }),
      span +
        `${h.priceSource ? ` · ${h.priceSource}` : ''}` +
        (marks.length ? tn(' · ▲ 買進 ▼ 賣出 {n} 筆', marks.length) : '') +
        // Silent truncation would read as "you never traded before 2021".
        (offChart ? tn('（另有 {n} 筆在圖表範圍外）', offChart) : ''),
      anchorId,
      // Sold positions are history: available, not in the way.
      h.closed ? true : undefined,
    );
  };

  const priceCharts = held.map(priceCard).join('') + closed.map(priceCard).join('');

  // Structured product terms, when this account holds one.
  const sp = allStructured(db).find((x) => x.account_id === id);
  // The term sheet keeps scheduling coupons after the note is called; nothing
  // is paid on a position no longer held. Held means principal left as of today,
  // the same test 結構型商品 uses to drop an exited note -- the terms stay readable.
  const spNextCoupon = (() => {
    if (!sp) return null;
    const today = ledgerToday();
    return (cashBalances(db, today).get(sp.account_id) ?? D.ZERO) > D.ZERO ? nextCouponDate(sp, today) : null;
  })();
  const spCard = sp
    ? card(
        t('{code} 商品條款', { code: sp.code }),
        `<p class="tiny" style="margin:0 0 8px"><a href="/structured/edit?account=${sp.account_id}">${t('修改條款 →')}</a></p>` +
        `<div class="hero" style="margin-bottom:16px">
           <div><div class="tile-label">${t('名目本金')}</div><div class="tile-num">${money(D.fromMinor(sp.notional), 0)} ${esc(sp.currency)}</div></div>
           <div><div class="tile-label">${sp.coupon_conditional ? t('最高配息率') : t('固定配息率')}</div>
             <div class="tile-num">${(Number(sp.coupon_rate) * 100).toFixed(2)}%<span class="hero-cur">${tc('pa', '年化')}</span></div></div>
           <div><div class="tile-label">${t('每期配息')}</div>
             <div class="tile-num">${(() => { const c = periodCoupon(sp); return c ? money(c, 2) : '—'; })()}
               <span class="hero-cur">${sp.coupon_frequency === 12 ? t('每月') : sp.coupon_frequency === 4 ? t('每季') : ''}</span></div></div>
           <div><div class="tile-label">${t('本金')}</div>
             <div class="tile-num ${sp.principal_protected ? 'pos' : 'neg'}">${sp.principal_protected ? t('100% 保本') : t('不保本')}</div></div>
           <div><div class="tile-label">${t('下一期配息')}</div><div class="tile-num">${esc(spNextCoupon ?? '—')}</div></div>
           <div><div class="tile-label">${t('到期')}</div><div class="tile-num">${esc(sp.maturity_date ?? '—')}</div></div>
           <div><div class="tile-label">${t('風險等級')}</div><div class="tile-num">${sp.risk_rating ?? '—'} / 5</div></div>
         </div>` +
          note(
            sp.coupon_conditional
              ? t('<div><b>配息是浮動的</b>：{cond}</div>', { cond: esc(sp.coupon_condition ?? '') }) +
                  (sp.principal_protected ? t('<div>本金 持有到期即 100% 保本。</div>') : t('<div>本金 不保本。</div>'))
              : t('<div><b>配息是固定的，不看標的表現</b>：{cond}</div>', { cond: esc(sp.coupon_condition ?? '') }) +
                  t('<div>有風險的是到期本金 — 若最差表現標的收盤低於期初的 {level}%，會以實物交割收到股票。</div>', {
                    level: sp.conversion_level ? (Number(sp.conversion_level) * 100).toFixed(0) : '?',
                  }),
          ) +
          (() => {
            // Range accrual: the coupon is a count of days, so show the count.
            if (sp.kind !== 'range_accrual' || !sp.accrual_strike || !sp.first_coupon_date || !sp.coupon_frequency)
              return '';
            const a = accrual(db, {
              series: sp.accrual_series ?? undefined,
              strike: sp.accrual_strike,
              firstCoupon: sp.first_coupon_date,
              frequency: sp.coupon_frequency,
            });
            const cap = periodCoupon(sp);
            if (!cap) return '';
            const pc = (d: D.Dec, n = 1) => D.toString(D.mul(d, D.parse('100')), n) + '%';
            const strikePc = pc(a.strike, 2);
            const bar = (label: string, n: number, cls: string) =>
              n === 0
                ? ''
                : `<div class="acc-seg ${cls}" style="flex:${n}" title="${esc(tn('{label} {n} 天', n, { label }))}"><span>${n}</span></div>`;
            const recent = a.days.slice(-21);
            return (
              `<h3 style="font-size:13px;margin:20px 0 10px">${t('本期累息進度')}</h3>` +
              `<div class="hero" style="margin-bottom:14px">
                 <div><div class="tile-label">${t('本期區間')}</div><div class="tile-num" style="font-size:15px">${esc(a.periodStart)} → ${esc(a.periodEnd)}<span class="hero-cur">${tn('{n} 天', a.totalDays)}</span></div></div>
                 <div><div class="tile-label">${t('已計息天數')}</div><div class="tile-num pos">${a.accruingDays}<span class="hero-cur">/ ${a.totalDays}</span></div></div>
                 <div><div class="tile-label">${t('本期配息預估')}</div><div class="tile-num">${money(accrualCoupon(cap, a).min, 0)}–${money(accrualCoupon(cap, a).max, 0)}<span class="hero-cur">${esc(sp.currency)}</span></div></div>
                 <div><div class="tile-label">${t('上限')}</div><div class="tile-num dim">${money(cap, 2)}<span class="hero-cur">${esc(sp.currency)}</span></div></div>
               </div>` +
              `<div class="acc-bar">${bar(t('計息'), a.accruingDays, 'acc-in')}${bar(t('停息'), a.nonAccruingDays, 'acc-out')}${bar(t('無資料'), a.unknownDays, 'acc-unk')}${bar(t('尚未到來'), a.futureDays, 'acc-fut')}</div>` +
              `<div class="acc-key"><span><i class="acc-in"></i>${t('計息 {n}', { n: a.accruingDays })}</span>` +
              `<span><i class="acc-out"></i>${t('停息 {n}', { n: a.nonAccruingDays })}</span>` +
              (a.unknownDays ? `<span><i class="acc-unk"></i>${t('無資料 {n}', { n: a.unknownDays })}</span>` : '') +
              `<span><i class="acc-fut"></i>${t('尚未到來 {n}', { n: a.futureDays })}</span></div>` +
              table(
                [t('日期'), t('利率'), t('門檻 {strike}', { strike: strikePc }), t('來源')],
                recent.map((d) => [
                  esc(d.date),
                  pc(d.rate, 3),
                  d.accrues ? `<span class="pos">${t('✓ 計息')}</span>` : `<span class="neg">${t('✗ 停息')}</span>`,
                  d.estimated ? `<span class="dim tiny">${tc('rate', '推估')}</span>` : `<span class="tiny">${t('實際')}</span>`,
                ]),
                ['', 'r', '', ''],
              ) +
              note(
                t('<div><b>利率必須待在 {strike} 以下才計息。</b>目前 ', { strike: strikePc }) +
                  (a.latest ? t('{rate}（{date}）— ', { rate: pc(a.latest.rate, 3), date: esc(a.latest.date) }) + (a.latest.accrues ? `<span class="pos">${t('在門檻內')}</span>` : `<span class="neg">${t('已超出門檻，正在停息')}</span>`) : t('無資料')) +
                  t('。</div>') +
                  t('<div>已確定的 {known} 天裡有 {accruing} 天計息（{share}）。剩下 {left} 天若全數計息可拿 {max}，全不計息則 {min}。</div>', {
                    known: a.observedDays + a.estimatedDays, accruing: a.accruingDays, share: pc(a.likelyFraction, 0),
                    left: a.unknownDays + a.futureDays, max: money(D.mul(cap, a.maxFraction), 2), min: money(D.mul(cap, a.minFraction), 2),
                  }) +
                  (a.estimatedDays
                    ? tn('<div class="dim tiny">其中 {n} 天為推估：公開的交換利率只回溯 10 個營業日，較早的日子用 10 年期美債加實測利差回推，門檻附近可能有數個基點的誤差。</div>', a.estimatedDays)
                    : '') +
                  (sp.knockout_level
                    ? t('<div class="dim tiny">另有自動出場條款：{text}</div>', { text: esc(sp.knockout_observation ?? '') })
                    : ''),
              )
            );
          })() +
          (() => {
            if (sp.kind !== 'fcn' || !sp.knockout_level) return '';
            const us = underlyings(db, sp);
            if (!us.length) return '';
            const p2 = (d: D.Dec | null) => (d === null ? '—' : (Number(D.toString(d, 6)) * 100).toFixed(1) + '%');
            const allLocked = us.every((u) => u.locked);
            const started = us[0]?.observationStarted ?? false;
            return (
              `<h3 style="font-size:13px;margin:20px 0 10px">${t('連結標的目前狀況')}</h3>` +
              table(
                [t('標的'), t('期初價'), t('現價'), t('現/期初'), t('出場價 {level}%', { level: (Number(sp.knockout_level) * 100).toFixed(0) }), t('距出場價'), t('狀態')],
                us.map((u) => [
                  `<a href="#ux${esc(u.symbol)}"><b>${esc(u.name)}</b></a> <span class="dim tiny">${esc(u.symbol)}</span>`,
                  u.initialPrice ? D.format(u.initialPrice, 2) : '—',
                  u.lastPrice
                    ? `${D.format(u.lastPrice, 2)}<br><span class="dim tiny">${esc(u.lastDate ?? '')}</span>`
                    : '—',
                  u.ratio === null
                    ? '—'
                    : `<span class="${u.ratio >= D.parse(sp.knockout_level!) ? 'pos' : 'neg'}">${p2(u.ratio)}</span>`,
                  u.koPrice ? D.format(u.koPrice, 2) : '—',
                  u.toKo === null
                    ? '—'
                    : u.toKo <= 0n
                      ? `<span class="pos">${t('已在門檻上')}</span>`
                      : `<span class="neg">${t('還需 +{pct}', { pct: p2(u.toKo) })}</span>`,
                  started
                    ? `<span class="nb ${u.locked ? 'pos' : u.locked === null ? 'warnish' : 'dim'}">${esc(lockText(u))}</span>`
                    : `<span class="dim">${t('尚未開始觀察')}</span>`,
                ]),
                ['', 'r', 'r', 'r', 'r', 'r', ''],
              ) +
              note(
                (started
                  ? allLocked
                    ? tn('<div><b>{n} 檔全部鎖定</b> — 已符合提前出場條件。</div>', us.length)
                    : tn('<div>已鎖定 {locked} / {n} 檔。{n} 檔全部鎖定才會提前出場。</div>', us.length, { locked: us.filter((u) => u.locked).length })
                  : t('<div><b>每日觀察自 {date} 起</b>，在那之前不會有任何鎖定。</div>', { date: esc(sp.observation_start ?? '—') })) +
                  t('<div>鎖定是<b>記憶式</b>的：某檔只要在任一觀察日收盤 ≥ {level}%，之後再跌也永久有效。</div>', { level: (Number(sp.knockout_level) * 100).toFixed(0) }) +
                  (us.some((u) => u.missingCloses.length)
                    ? t('<div><b>缺收盤價的日子</b>可能剛好收在出場價之上，所以不說未鎖定。更新報價時會向 Yahoo 補（要先啟用這個來源），當天休市的問過就不再算；補不到的，把那天的收盤價填進人工報價：{list}。</div>', {
                        list: us
                          .filter((u) => u.missingCloses.length)
                          .map((u) => (u.securityId === null ? esc(u.name) : `<a href="/prices/edit?security=${u.securityId}">${esc(u.name)}</a>`))
                          .join(listSep()),
                      })
                    : '') +
                  t('<div>到期實物交割的門檻是最差表現者低於期初的 {level}%（{list}）。</div>', {
                    level: (Number(sp.conversion_level) * 100).toFixed(0),
                    list: us
                      .map((u) => `${esc(u.name)} ${u.conversionPrice ? D.format(u.conversionPrice, 0) : '?'}`)
                      .join(listSep()),
                  }) +
                  t('<div class="dim tiny">期初價為推定值（{source}），請與交易確認書核對。</div>', { source: esc(us[0]?.initialSource ?? '') }),
              )
            );
          })() +
          table(
            [t('項目'), t('內容')],
            [
              [t('商品全名'), esc(sp.name)],
              [t('連結標的'), esc(sp.underlyings ?? '—')],
              [t('發行機構'), esc(sp.issuer ?? '—') + (sp.guarantor ? t('（保證：{name}）', { name: esc(sp.guarantor) }) : '')],
              [t('受託／銷售'), esc(sp.distributor ?? '—')],
              ...(sp.isin ? [['ISIN', esc(sp.isin)]] : []),
              ...(sp.conversion_level
                ? [[t('轉換價'), t('期初價格的 {level}% — 低於此以股票交割', { level: (Number(sp.conversion_level) * 100).toFixed(0) })]]
                : []),
              ...(sp.knockout_level
                ? [
                    [
                      t('提前出場'),
                      (sp.kind === 'fcn'
                        ? t('期初價格的 {level}%', { level: (Number(sp.knockout_level) * 100).toFixed(0) })
                        : t('利率 ≤ {level}%', { level: (Number(sp.knockout_level) * 100).toFixed(2) })) +
                        `<br><span class="dim tiny">${esc(sp.knockout_observation ?? '')}</span>`,
                    ],
                  ]
                : []),
              [t('起訖'), `${esc(sp.issue_date ?? '')} → ${esc(sp.maturity_date ?? '')}`],
              [t('首次配息'), esc(sp.first_coupon_date ?? '—')],
              [t('說明書'), `<span class="dim tiny">export/${esc(sp.source_document ?? '')}</span>`],
            ],
          ) +
          (sp.note ? `<p class="sub" style="margin:12px 0 0">${esc(sp.note)}</p>` : ''),
        esc(sp.kind === 'fcn' ? t('固定配息連結股票（FCN）') : t('區間累息連結利率')),
      )
    : '';

  const TYPE_LABEL: Record<string, string> = { income: t('收入'), expense: t('支出'), transfer: t('轉帳') };

  /**
   * The far side of a cross-currency transfer, and the rate it implies.
   *
   * Without it the register shows one number in one currency and the transfer
   * looks like it lost or gained money. 1,000 HKD leaving and 850 CNY arriving
   * is not a 150 shortfall, it is an exchange -- but only the row that says so
   * can make that obvious.
   */
  const fxLeg = (tx: (typeof rows)[number]): string => {
    if (tx.type !== 'transfer' || tx.transfer_amount === null) return '';
    if (!tx.otherCurrency || tx.otherCurrency === a.currency) return '';
    const here = tx.account_id === id ? D.fromMinor(tx.amount) : D.fromMinor(tx.transfer_amount);
    const there = tx.account_id === id ? D.fromMinor(tx.transfer_amount) : D.fromMinor(tx.amount);
    if (here === D.ZERO) return '';
    const rate = D.div(there, here);
    return (
      `<br><span class="dim tiny">` +
      (tx.account_id === id
        ? t('換得 {amount} {cur}　1 {here} = {rate} {cur}', { amount: money(there, 2), cur: esc(tx.otherCurrency), here: esc(a.currency), rate: D.format(rate, 4) })
        : t('來自 {amount} {cur}　1 {here} = {rate} {cur}', { amount: money(there, 2), cur: esc(tx.otherCurrency), here: esc(a.currency), rate: D.format(rate, 4) })) +
      `</span>`
    );
  };
  const signed = (tx: (typeof rows)[number]): D.Dec => {
    if (tx.type !== 'transfer') return D.fromMinor(tx.amount);
    return tx.account_id === id ? -D.fromMinor(tx.amount) : D.fromMinor(tx.transfer_amount ?? 0);
  };

  // Buy and sell straight from the holding. Reaching the same form through
  // 記一筆 means finding this account again in a select of 111, and the account
  // is the one thing you already know when you are looking at its page.
  // 賣出 only appears when there is something to sell -- offering it on an empty
  // holding invites an entry that drives the share count negative.
  const canTrade = ['equity', 'fund', 'bond'].includes(a.asset_class) && !a.is_closed;
  const tradeButtons = canTrade
    ? `<div class="tradebtns">
         <a class="btn-buy" href="/new?account=${a.id}&trade=buy">${t('買入')}</a>
         ${holdings.length ? `<a class="btn-sell" href="/new?account=${a.id}&trade=sell">${t('賣出')}</a>` : ''}
       </div>`
    : '';


  /**
   * Price history of each underlying of a structured note.
   *
   * Same chart as a held stock's, with the note's own levels drawn on it: the
   * knock-out price is the line that matters day to day, the conversion price
   * the one that matters at maturity. The pricing date is marked because the
   * whole note is measured from that one close.
   *
   * Without a range in the URL the window is one year rather than the five a
   * held stock gets: a note lives twelve months, and five years of a volatile
   * underlying squeeze the two levels into a band too thin to read.
   */
  const underlyingCharts = (() => {
    if (!sp || sp.kind !== 'fcn') return '';
    const us = underlyings(db, sp);
    const uRange = q.get('range') ?? '1y';
    const uChips = (anchorId: string): string =>
      `<div class="ranges">` +
      RANGES.map(
        (r) =>
          `<a class="rchip${r.key === uRange ? ' on' : ''}" href="/account?id=${id}&range=${r.key}#${anchorId}">${esc(r.label)}</a>`,
      ).join('') +
      `</div>`;
    const picked = RANGES.find((r) => r.key === uRange) ?? RANGES.find((r) => r.key === '1y')!;
    const from =
      picked.months === null ? '0000-00-00' : picked.key === 'ytd' ? today.slice(0, 4) + '-01-01' : shift(today, -picked.months);
    const num = (d: D.Dec) => Number(D.toString(d, 4));
    return us
      .map((u) => {
        const anchorId = `ux${u.symbol}`;
        const series = db
          .prepare(
            `SELECT date, price FROM security_prices
              WHERE security_id = (SELECT id FROM securities WHERE quote_symbol = ? LIMIT 1)
                AND CAST(price AS REAL) > 0 AND date >= ? ORDER BY date`,
          )
          .all(u.symbol, from) as Array<{ date: string; price: string }>;
        if (series.length < 3) return '';
        const pts = series.map((r) => ({ x: r.date.slice(2, 10), y: Number(D.toString(D.parse(r.price), 4)) }));
        const dates = series.map((r) => r.date);
        const marks: Array<{ at: number; kind: 'buy' | 'sell'; label: string }> = [];
        if (u.initialDate && u.initialDate >= dates[0]! && u.initialDate <= dates[dates.length - 1]!) {
          const i = dates.findIndex((d) => d >= u.initialDate!);
          marks.push({
            at: Math.max(0, i),
            kind: 'buy',
            label: t('{date} 期初訂價', { date: u.initialDate }) + (u.initialPrice ? ` @ ${D.format(u.initialPrice, 2)}` : ''),
          });
        }
        const refLines = [
          ...(u.koPrice
            ? [{ value: num(u.koPrice), label: t('出場價 {level}% · {price}', { level: (Number(sp.knockout_level) * 100).toFixed(0), price: D.format(u.koPrice, 2) }) }]
            : []),
          ...(u.conversionPrice
            ? [{ value: num(u.conversionPrice), label: t('轉換價 {level}% · {price}', { level: (Number(sp.conversion_level) * 100).toFixed(0), price: D.format(u.conversionPrice, 2) }) }]
            : []),
        ];
        return card(
          t('{name} {symbol} 股價', { name: u.name, symbol: u.symbol }),
          uChips(anchorId) +
            lineChart([{ name: t('收盤'), points: pts, slot: 0 }], {
              id: anchorId,
              height: 200,
              zeroBaseline: false,
              format: (n) => n.toFixed(n < 100 ? 2 : 0),
              refLines,
              marks,
            }),
          tn('{code} 連結標的 · {n} 個報價點', series.length, { code: sp.code }) +
            (marks.length ? t(' · ▲ 期初訂價日') : '') +
            (u.locked ? t(' · 已鎖定 {date}', { date: esc(u.lockedOn ?? '') }) : ''),
          anchorId,
        );
      })
      .join('');
  })();

  return `
<h1>${esc(a.name)}</h1>
<p class="sub">${esc(a.className)}${a.bank ? ` · ${esc(a.bank)}` : ''} · ${esc(a.currency)}${a.is_closed ? ` · ${t('已關閉')}` : ''}${
    a.comment ? ` · ${esc(a.comment)}` : ''
  } · <a href="/account/edit?id=${a.id}">${t('編輯')}</a> · <a href="/accounts">${t('回帳戶列表')}</a></p>
${q.get('error') ? note(t('<b>沒有刪除</b>：{error}', { error: esc(q.get('error')!) })) : ''}
${tradeButtons}

<section class="card"><div class="hero">
  <div><div class="tile-label">${t('餘額')}</div>
    <div class="hero-num ${signClass(balance)}">${money(balance, 2)}<span class="hero-cur">${esc(a.currency)}</span></div></div>
  ${holdings.length ? `<div><div class="tile-label">${t('其中持股市值')}</div><div class="tile-num">${money(holdingValue, 2)}</div></div>` : ''}
  ${holdings.length ? `<div><div class="tile-label">${t('現金')}</div><div class="tile-num">${money(cash, 2)}</div></div>` : ''}
  <div><div class="tile-label">${t('交易筆數')}</div><div class="tile-num">${total.toLocaleString()}</div></div>
</div>${
  isWalked && scheduled.length
    ? `<p class="sub" style="margin:10px 0 0">` +
      tn('餘額是<b>到今天（{date}）為止</b>的。<b>帳本上</b>另有 {n} 筆已排定、還沒發生：', scheduled.length, { date: asOf }) +
      scheduled
        .map(
          (r) =>
            `<b>${esc(r.date.slice(5))}</b> ${money(D.fromMinor(r.minor), 0)}` +
            (r.comment ? t('（{memo}）', { memo: esc(r.comment) }) : ''),
        )
        .join(listSep()) +
      t('，只算這些的話會是 <b class="{cls}">{amount}</b> {cur}。', {
        cls: signClass(cashScheduled + holdingValue), amount: money(cashScheduled + holdingValue, 2), cur: esc(a.currency),
      }) +
      // Deliberately not adding unposted 週期收支 here: shortfalls() already walks
      // both, and a second half-complete projection next to the complete one just
      // gives two numbers that disagree -- the gap between them was a bill that
      // had not been posted yet.
      (myShort ? t('<b>還沒過帳的週期收支不算在內</b>，下面那行才是完整的。') : '') +
      `</p>`
    : ''
}</section>
${myShort ? note(shortfallHtml(myShort, false)) : ''}
${accountAssertionsCard(db, { id: a.id, currency: a.currency }, q)}

${
  series.length > 1
    ? card(
        t('餘額走勢'),
        lineChart(
          [
            { name: t('餘額'), points: series.map(([m, v]) => ({ x: m.slice(2), y: num(v) })) },
            ...(secondLine && diverges
              ? [{ name: secondLine, points: cashSeries.map(([m, v]) => ({ x: m.slice(2), y: num(v) })) }]
              : []),
          ],
          { id: 'ab', height: 190 },
        ) +
          // Two unlabelled lines are a guessing game: lineChart puts series
          // names in the hover tooltip only.
          (secondLine && diverges
            ? legend([
                {
                  label: hasShares ? t('餘額（現金＋持股）') : pensionSeries ? t('餘額（勞保局對帳單）') : t('餘額（市價）'),
                  slot: 0,
                },
                { label: secondLine, slot: 1 },
              ])
            : ''),
        hasShares
          ? t('持股按各月最後一筆報價計價，與上方「餘額」同一個基礎 · {cur}', { cur: a.currency })
          : bondValue !== null
            ? (bondTerm?.d ? t('{date} 起', { date: bondTerm.d }) : '') +
              t('改用券商報價，之前用購入成本 —— 2026 年的報價說明不了 2024 年的價值 · {cur}', { cur: a.currency })
            : pensionSeries
              ? t('{date} 起用勞保局對帳單（含 19 年的收益），之前只有帳本記到的提繳 —— 所以那個月會跳一階，收益不回填到過去每一個月 · {cur}', { date: pension!.asOf, cur: a.currency })
              : a.currency,
      )
    : ''
}

${
  pension
    ? card(
        t('勞退專戶'),
        table(
          ['', t('金額 {cur}', { cur: esc(a.currency) }), ''],
          [
            [
              t('提繳累計'),
              money(pension.contributions),
              `<span class="dim tiny">${
                a.name.includes('雇主') // i18n-ignore (matches the account's name)
                  ? t('雇主放進去的本金')
                  : t('自己放進去的本金')
              }</span>`,
            ],
            [
              t('收益累計'),
              `<span class="up">${money(pension.earnings)}</span>`,
              `<span class="dim tiny">${t('基金賺的 —— 累積報酬 {pct}%，提繳年資 {years} 年', {
                pct: (Number(D.toString(D.div(pension.earnings, pension.contributions), 6)) * 100).toFixed(1),
                years: (pension.seniorityMonths / 12).toFixed(1),
              })}</span>`,
            ],
            [
              t('<b>對帳單價值</b>'),
              `<b>${money(pension.statement)}</b>`,
              `<span class="dim tiny">${t('資料截止 {date}', { date: esc(pension.asOf) })}</span>`,
            ],
            ...(pension.since !== D.ZERO
              ? [
                  [
                    t('對帳單後又繳'),
                    money(pension.since),
                    `<span class="dim tiny">${t('已經扣款進專戶，勞保局還沒顯示（約兩個月延遲）')}</span>`,
                  ],
                  [t('<b>目前價值</b>'), `<b>${money(pension.value)}</b>`, ''],
                ]
              : []),
          ],
          ['', 'r', ''],
        ) + note(`<div>${esc(pension.source)}</div>`),
        esc(pension.asOf),
      )
    : ''
}

${spCard}${underlyingCharts}${perfCard}${holdingsCard}${distCard}${closedCard}${priceCharts}

${templatePanel(repeatTemplates(db, { accountId: id, limit: 8 }), t('這個帳戶最常重複的支出'))}

${card(
  t('交易紀錄'),
  table(
    [t('日期'), t('類型'), t('分類 / 對方'), t('備註'), t('金額'), ''],
    rows.map((row) => [
      esc(row.date) + (row.origin === 'app' ? ` <span class="pill">${t('本 app')}</span>` : ''),
      `<span class="pill">${esc(TYPE_LABEL[row.type] ?? row.type)}</span>`,
      row.type === 'transfer'
        ? `<span class="dim">${row.account_id === id ? '→' : '←'}</span> ${esc(row.other ?? '')}`
        : esc(row.category ?? '') + (row.payee ? ` <span class="dim tiny">${esc(row.payee)}</span>` : ''),
      `<span class="dim">${esc(row.comment ?? '')}</span>` + tradeDetail(row),
      `<span class="${signClass(signed(row))}">${money(signed(row), 2)}</span>` + fxLeg(row),
      // Same three actions as /transactions and /new. Two of the three lists had
      // no delete, so which actions a row offered depended on which page you
      // happened to be looking at it from.
      `<a href="/new?from=${row.id}" class="rowact">${rowIcon('copy', t('以這筆為範本記一筆'))}</a>` +
        ` <a href="/new?edit=${row.id}" class="rowact">${rowIcon('edit')}</a>` +
        ` ${deleteForm(db, row, `/account?id=${id}`)}`,
    ]),
    ['', '', '', '', 'r', ''],
  ) +
    `<div class="pager">
      ${offset > 0 ? `<a href="/account?id=${id}&offset=${Math.max(0, offset - PAGE)}"><button type="button">${t('← 上一頁')}</button></a>` : ''}
      <span class="dim" style="align-self:center">${offset + 1}–${Math.min(offset + PAGE, total)} / ${total.toLocaleString()}</span>
      ${offset + PAGE < total ? `<a href="/account?id=${id}&offset=${offset + PAGE}"><button type="button">${t('下一頁 →')}</button></a>` : ''}
    </div>`,
)}`;
}

/* ------------------------------------------------------- 記一筆 */

/** What the page script (static/app.js, 記一筆) writes itself: sent translated as data-i18n outside zh-TW. */
const NEW_ENTRY_JS = [
  N_('實際入帳的 {cur}'),
  N_('留空 = 同金額'),
  N_('，1 {a} = {rate} {b}'),
  N_('，必填'),
  N_('<b class="neg">這個帳戶已經有 {cash} {cur} 的現金</b>（週期過帳撥進來的錢還沒用掉）。資金來源選了銀行，存檔會<b>再</b>撥一次 —— 同一筆買進會讓銀行被扣兩次。如果是用帳戶內那筆錢買的，請把資金來源改成「不撥款」。'),
  N_('這個帳戶有 {cash} {cur} 現金可用，不會再向銀行撥款。'),
  N_('這兩個帳戶幣別不同（{a}、{b}），程式不知道換匯後的金額，這樣不能存檔。資金來源請選「不撥款」，再另外記一筆轉帳，兩邊都填實際的金額。'),
  N_('{qty} 股 × {price}'),
  N_(' ＋ 手續費 {fee}'),
  N_(' － 手續費 {fee}'),
  N_(' ＝ {total}（金額自動計算）'),
  N_('，並自動產生 {fund} → 本帳戶 的撥款'),
  N_('，並自動產生 本帳戶 → {fund} 的入帳'),
  N_('純股數變動，金額為 0'),
  N_('配息金額請直接填在上面的「金額」；股數與單價不影響金額'),
  N_(' ＝ {total}（帳上的金額；改了股數、單價或手續費才會重算）'),
  N_('，資金轉帳會一起更新'),
];

/** An entry form the server refused: the page is shown again with what was typed in it. */
export interface RefusedEntry {
  form: URLSearchParams;
  error: string;
  /** An edit: the entry changed after the form was opened. */
  stale?: boolean;
  /** A fund buy whose price is far from the fund's quote: saved once it is confirmed. */
  price?: FundPrice;
}

/** An edit names its entry. When the id is blank or missing it is still an edit, one that finds nothing. */
const isEdit = (form: URLSearchParams): boolean => form.has('id') || form.has('rev');

/**
 * What the form was used to change. A field the page did not offer was not sent
 * and is left out, so it keeps its value; one that was sent is judged by the
 * rule, also when the page had it locked.
 */
function editFromForm(form: URLSearchParams): EntryEdit {
  const text = (k: string) => (form.has(k) ? form.get(k)! : undefined);
  const id = (k: string) => (form.has(k) ? Number(form.get(k)) : undefined);
  return {
    id: Number(form.get('id') || NaN),
    rev: form.get('rev'),
    type: text('type') as EntryInput['type'] | undefined,
    date: text('date'),
    amount: text('amount'),
    accountId: id('accountId'),
    toAccountId: id('toAccountId'),
    transferAmount: text('transferAmount'),
    categoryName: text('categoryName'),
    payeeId: id('payeeId'),
    comment: text('comment'),
    trade: {
      tradeType: text('tradeType'),
      securityId: id('securityId'),
      quantity: text('quantity'),
      price: text('price'),
      commission: text('commission'),
      fundingAccountId: id('fundingAccountId'),
    },
  };
}

/** Save what the form says: a correction of the entry it names, or a new entry. */
function saveForm(db: DB, form: URLSearchParams): EntryResult {
  if (isEdit(form)) return addEntry(db, editFromForm(form));
  const type = (form.get('type') ?? 'expense') as EntryInput['type'];
  // The category field is hidden for a transfer, which has none.
  const cat = type === 'transfer' ? { id: null } : resolveCategory(db, form.get('categoryName'));
  if (cat.error) return { ok: false, error: cat.error };
  return addEntry(db, {
    date: form.get('date') ?? '',
    type,
    accountId: Number(form.get('accountId') ?? 0),
    amount: form.get('amount') ?? '',
    toAccountId: form.get('toAccountId') ? Number(form.get('toAccountId')) : null,
    transferAmount: form.get('transferAmount') || null,
    categoryId: cat.id,
    payeeId: form.get('payeeId') ? Number(form.get('payeeId')) : null,
    comment: form.get('comment'),
    trade: form.get('tradeType')
      ? {
          tradeType: form.get('tradeType')!,
          securityId: Number(form.get('securityId') ?? 0),
          quantity: form.get('quantity'),
          price: form.get('price'),
          commission: form.get('commission'),
          fundingAccountId: form.get('fundingAccountId') ? Number(form.get('fundingAccountId')) : null,
        }
      : null,
  });
}

/**
 * A category that does not exist yet is to be added: by the button that says so
 * or, when the price was asked about after that, by the name it was said for.
 */
const addsCategory = (form: URLSearchParams): boolean => form.has('newCategory') || (form.has('agreedCategory') && form.get('agreedCategory') === form.get('categoryName'));

/** Create the category the form names if there is none, and save with it: both, or neither. */
function saveWithCategory(db: DB, form: URLSearchParams): EntryResult {
  let r: EntryResult = { ok: false };
  const refused = new Error('refused');
  try {
    db.transaction(() => {
      const named = new URLSearchParams(form);
      const missing = () => form.get('type') !== 'transfer' && !!resolveCategory(db, named.get('categoryName')).error;
      if (missing()) named.set('categoryName', tidyCategoryName(form.get('categoryName')));
      const made = missing() ? createCategory(db, named.get('categoryName')) : null;
      r = made && !made.ok ? { ok: false, error: made.error } : saveForm(db, named);
      if (!r.ok) throw refused;
    }).immediate();
  } catch (e) {
    if (e !== refused) return { ok: false, error: writeError(e) };
  }
  return r;
}

/**
 * The entry form: records an entry, or corrects the one it names. An edit whose
 * entry is gone is refused and never becomes a new entry. A refusal renders the
 * form again with what was typed (422); nothing typed goes into a URL.
 */
export function entryPost(db: DB, form: URLSearchParams): ConfigResult {
  const r = askingFundPrice(db, { seen: form.get('priceSeen'), editing: isEdit(form) ? Number(form.get('id')) || null : null }, () =>
    addsCategory(form) ? saveWithCategory(db, form) : saveForm(db, form),
  );
  if (!r.ok)
    return {
      status: 422,
      title: N_('記一筆'),
      body: atOneMoment(db, () => newEntryPage(db, new URLSearchParams(), { form, error: r.error ?? t('未知錯誤'), stale: r.stale, price: r.price })),
    };
  // POST/redirect/GET: a refresh after saving must not record the entry twice.
  const bought = r.price && !r.price.quote ? `&bought=${r.id}` : '';
  if (!isEdit(form)) return { redirect: `/new?saved=${Number(form.get('accountId') ?? 0)}${bought}` };
  const on = (db.prepare('SELECT account_id AS a FROM transactions WHERE id = ?').get(r.id) as { a: number }).a;
  return { redirect: `/new?saved=${on}&entry=${r.id}${bought}` };
}

/** The category form on the entry page. The name goes back in the page, not in a URL. */
export function categoryPost(db: DB, form: URLSearchParams): ConfigResult {
  const name = form.get('fullName') ?? '';
  const r = createCategory(db, name);
  if (r.ok) return { redirect: `/new?cat=${r.id}` };
  return { status: 422, title: N_('記一筆'), body: atOneMoment(db, () => newEntryPage(db, new URLSearchParams(), undefined, { name, error: r.error ?? t('未知錯誤') })) };
}

const typeLabel = (type: string): string => (type === 'expense' ? t('支出') : type === 'income' ? t('收入') : t('轉帳'));

/** A field's value as a person reads it: names for ids, labels for codes. */
function shownValue(db: DB, f: EditField, v: string): string {
  const name = (from: 'accounts' | 'payees' | 'securities') =>
    (db.prepare(`SELECT name FROM ${from} WHERE id = ?`).get(Number(v)) as { name: string } | undefined)?.name ?? v;
  if (!v) return '';
  switch (f) {
    case 'type':
      return ['expense', 'income', 'transfer'].includes(v) ? typeLabel(v) : v;
    case 'accountId':
    case 'toAccountId':
    case 'fundingAccountId':
      return name('accounts');
    case 'payeeId':
      return name('payees');
    case 'securityId':
      return name('securities');
    case 'tradeType':
      return TRADE_KINDS[v] ? t(TRADE_KINDS[v].label) : v;
    case 'amount':
    case 'transferAmount':
    case 'quantity':
    case 'price':
    case 'commission': {
      // 1,000 and 1000.00 are one number.
      const n = typedNumber(v);
      return /^\d+(\.\d+)?$/.test(n) ? D.toString(D.parse(n), 9).replace(/\.?0+$/, '') : v;
    }
    default:
      return v;
  }
}

/**
 * An edit with nothing to edit: no such entry, or a recurring bill's template.
 * It offers no form, which would record a new entry, and gives back what was
 * typed so that it is not lost.
 */
function nothingToEdit(db: DB, template: boolean, refused?: RefusedEntry): string {
  const typed = refused ? EDIT_FIELDS.map((f) => [esc(fieldLabel(f)), esc(shownValue(db, f, refused.form.get(f) ?? ''))]).filter((r) => r[1]) : [];
  return `
<h1>${t('修改這筆')}</h1>
<p class="sub"><a href="/new">${t('改記新的一筆')}</a> · <a href="/transactions">${t('看所有交易')}</a></p>
${note(
  (refused ? `<b>${t('沒有存檔')}</b>${t('：')}` : '') +
    (template
      ? `${t('這是週期收支的樣板，請到「週期收支」頁修改')} · <a href="/recurring">${t('週期收支')}</a>`
      : t('找不到這筆交易。它可能已經刪除，或是連結不對。')),
)}
${typed.length ? card(t('你剛才填的內容'), table([t('欄位'), t('內容')], typed)) : ''}`;
}

/** The rows recorded together with the one being edited, that one included. */
function groupTable(db: DB, p: EditPolicy): string {
  const account = db.prepare('SELECT name, currency FROM accounts WHERE id = ?');
  const category = db.prepare('SELECT full_name AS n FROM categories WHERE id = ?');
  const on = (id: number) => account.get(id) as { name: string; currency: string } | undefined;
  const amount = (minor: number, id: number) => `${money(D.fromMinor(minor), 2)} ${esc(on(id)?.currency ?? '')}`;
  return table(
    ['', t('日期'), t('類型'), tc('field', '帳戶'), t('分類'), t('備註'), t('金額')],
    p.group.rows.map((r) => {
      const kind = TRADE_KINDS[p.group.trades.get(r.id)?.type ?? ''];
      const cats = p.group.splits.get(r.id)!.map((x) => (category.get(x.category_id) as { n: string } | undefined)?.n ?? t('（未分類）'));
      return [
        r === p.row ? `<b>#${r.id}</b>` : `<a href="/new?edit=${r.id}">#${r.id}</a>`,
        `<span class="nb">${esc(r.date)}</span>`,
        `<span class="nb">${esc(kind ? t(kind.label) : typeLabel(r.type))}</span>`,
        esc(on(r.account_id)?.name ?? '') + (r.to_account_id ? ` → ${esc(on(r.to_account_id)?.name ?? '')}` : ''),
        esc(cats.join(listSep())),
        `<span class="dim">${esc(r.comment ?? '')}</span>`,
        amount(r.amount, r.account_id) +
          (!r.to_account_id || r.transfer_amount === r.amount ? '' : ` → ${r.transfer_amount === null ? t('沒有記錄') : amount(r.transfer_amount, r.to_account_id)}`),
      ];
    }),
    ['', '', '', '', '', '', 'r'],
  );
}

/**
 * On the edit page of a row that a recurring bill posted: taking the posting
 * back. Where the schedule cannot be put back, only the entries can go. That is
 * a choice of its own, made here with the rows and the schedule in view.
 */
function undoCard(db: DB, p: EditPolicy): string {
  const plan = undoPlan(db, p.row.id);
  if (!plan || plan.problem) return '';
  const n = plan.rows.length;
  const schedule = `<a href="/recurring/edit?id=${plan.billId}">${t('排程的修改頁')}</a>`;
  const words = plan.entriesOnly
    ? `<div>${t('這次過帳是在程式開始記下排程變動之前寫的。過帳前排程停在哪一天、還剩幾期，帳本裡查不到，程式不會用猜的，所以不能整個復原。')}</div>` +
      `<div>${t('可以只刪這次過帳的帳目。<b>排程維持不變</b>：下次 {at}。', { at: standingWords(plan.now!) })}</div>` +
      `<div class="dim tiny">${t('要讓這一期再次到期，刪完再到{page}把下次日期和剩餘期數改回去。', { page: schedule })}</div>`
    : `<div>${plan.period ? t('這是 {period} 那一期。', { period: esc(plan.period) }) : ''}${esc(scheduleNote(plan))}</div>`;
  const ask =
    t('刪掉 {date} 這次過帳？', { date: p.row.date }) +
    (n > 1 ? tn('會一併刪掉 {n} 筆。', n) : '') +
    (plan.entriesOnly ? t('排程維持不變：下次 {at}。', { at: standingWords(plan.now!) }) : scheduleNote(plan));
  return `<div data-static-omit>${card(
    t('復原這次過帳'),
    note(words) +
      groupTable(db, p) +
      `<form method="post" action="/recurring/unpost" style="margin-top:12px" data-confirm="${esc(ask)}">
         <input type="hidden" name="id" value="${p.row.id}">
         <input type="hidden" name="key" value="${plan.key}">
         ${plan.entriesOnly ? '<input type="hidden" name="entriesOnly" value="1">' : ''}
         <button type="submit">${plan.entriesOnly ? tn('只刪這 {n} 筆帳目，排程不動', n) : t('刪掉這次過帳')}</button>
       </form>`,
    undefined,
    'undo',
  )}</div>`;
}

/** Each category of an entry that has several. */
function splitTable(db: DB, p: EditPolicy): string {
  const category = db.prepare('SELECT full_name AS n FROM categories WHERE id = ?');
  return table(
    [t('分類'), t('備註'), t('金額')],
    p.splits.map((x) => [
      esc((category.get(x.category_id) as { n: string } | undefined)?.n ?? t('（未分類）')),
      `<span class="dim">${esc(x.comment ?? '')}</span>`,
      money(D.fromMinor(x.amount), 2),
    ]),
    ['', '', 'r'],
  );
}

/** A mortgage payment whose principal and interest do not add up to what was paid, as after correcting one of them. */
function mortgageNote(db: DB, p: EditPolicy): string {
  const gap = mortgageGap(p.group);
  if (gap === D.ZERO) return '';
  const { cash, principal, interest } = p.group;
  const link = (r: EntryRow) => `<a href="/new?edit=${r.id}">#${r.id}</a>`;
  return note(
    t('<b>這期房貸對不起來，差 {gap} {cur}</b>：轉帳 {cash} 繳了 {paid}，本金 {principal} 和利息 {interest} 合計 {legs}。改一列不會動到另外兩列，請照銀行帳單把該改的也更正。', {
      gap: money(gap, 2),
      cur: esc((db.prepare('SELECT currency AS c FROM accounts WHERE id = ?').get(cash!.to_account_id) as { c: string }).c),
      cash: link(cash!),
      principal: link(principal!),
      interest: link(interest!),
      paid: money(D.fromMinor(cash!.transfer_amount ?? 0), 2),
      legs: money(D.fromMinor(-principal!.amount - interest!.amount), 2),
    }),
  );
}

/** A transfer with no received amount on record, which every balance reads as nothing received. */
function unreceivedNote(db: DB, p: EditPolicy): string {
  if (p.row.type !== 'transfer' || p.row.transfer_amount !== null) return '';
  const to = db.prepare('SELECT name FROM accounts WHERE id = ?').get(p.row.to_account_id) as { name: string } | undefined;
  return note(
    t('<b>這筆轉帳沒有記錄轉入金額</b>，所以「{name}」的餘額沒有算進這筆錢。', { name: esc(to?.name ?? '') }) +
      (p.allowed.has('transferAmount') ? t('要補上，請填「轉入金額」；留空就維持原樣。') : ''),
  );
}

export function newEntryPage(db: DB, q: URLSearchParams, refused?: RefusedEntry, category?: { name: string; error: string }): string {
  const typed = refused?.form;
  const wantsEdit = typed ? isEdit(typed) : q.has('edit');
  const policy = wantsEdit ? editPolicy(db, Number((typed ? typed.get('id') : q.get('edit')) || NaN)) : null;
  if (wantsEdit && (!policy || policy.shape === 'template')) return nothingToEdit(db, !!policy, refused);
  const saved = q.get('saved');
  // The entry an edit just saved.
  const done = q.get('entry') ? editPolicy(db, Number(q.get('entry'))) : null;
  const error = refused?.error ?? q.get('error');
  const newCategory = (db.prepare('SELECT full_name AS n FROM categories WHERE id = ?').get(q.get('cat')) as { n: string } | undefined)?.n;
  const catError = category?.error ?? q.get('catError');
  const hid = q.get('hid');
  const deleted = q.get('deleted');
  const shown = q.get('shown');
  const editId = policy?.row.id ?? 0;
  const fromId = editId ? 0 : Number(q.get('from') ?? 0);
  // Prefilled from a holding's 買入／賣出 button. The account is enough on its
  // own: the panel's own tradeSync() opens the trade box, picks the security
  // this account holds, and flips the income/expense radio to match.
  const preAccount = Number(q.get('account') ?? 0) || null;
  const preTrade = TRADE_KINDS[q.get('trade') ?? ''] ? q.get('trade') : null;
  const today = ledgerToday();
  // A new entry can arrive filled in by the link, like /quick: ?amount=&category=&payee=&date=&comment=.
  const preDate = q.get('date') ?? '';

  // Editing loads the row itself; duplicating loads it as a template but keeps
  // today's date and no id, so saving creates a new entry.
  const src =
    editId || fromId
      ? (db
          .prepare(
            `SELECT t.id, t.date, t.type, t.amount, t.transfer_amount, t.comment, t.origin,
                    t.account_id, t.to_account_id, t.payee_id, t.adopted, c.full_name AS category,
                    tr.type AS tradeType, tr.security_id, tr.quantity, tr.price, tr.commission
               FROM transactions t
               LEFT JOIN transaction_splits s ON s.transaction_id = t.id
               LEFT JOIN categories c ON c.id = s.category_id
               LEFT JOIN trades tr ON tr.transaction_id = t.id
              WHERE t.id = ?`,
          )
          .get(editId || fromId) as
          | {
              id: number;
              date: string;
              type: string;
              amount: number;
              transfer_amount: number | null;
              comment: string | null;
              origin: string;
              adopted: number;
              account_id: number;
              to_account_id: number | null;
              payee_id: number | null;
              category: string | null;
              tradeType: string | null;
              security_id: number | null;
              quantity: string | null;
              price: string | null;
              commission: string | null;
            }
          | undefined)
      : undefined;
  // Any row can be edited, in the fields the rule allows (edit-policy.ts). An
  // imported one is adopted on save, which is worth saying out loud before the
  // user changes an amount.
  const editing = editId && src ? src : undefined;
  const adopting = !!editing && editing.origin !== 'app';
  // Without a uid of its own the import will not know it again, and take no file (import-ledger.ts).
  const nameless = adopting && !ownUid(policy!.row.uid);
  const v = editing ?? (fromId ? src : undefined);
  const locked = (f: EditField): string => (policy && !policy.allowed.has(f) ? ' disabled' : '');
  // An example in a field that cannot be typed into would read as its value.
  const example = (f: EditField, text: string): string => (locked(f) ? '' : text);
  // The other side of the transfer paired with this trade: left blank, the
  // select would say that no money moved. (A fund purchase posted from a bill is
  // not paired: its cash came with the posting.)
  const rule = policy ?? (v ? editPolicy(db, v.id) : null);
  const leg = v && rule?.group.rows.find((r) => r.type === 'transfer' && r.pair_id !== null && r.id !== v.id && [r.account_id, r.to_account_id].includes(v.account_id));
  const fundingDefault = leg ? (leg.account_id === v.account_id ? leg.to_account_id : leg.account_id) : null;
  const plain = (minor: number) => D.format(D.fromMinor(Math.abs(minor)), 2).replace(/,/g, '');
  const currencyOf = (id: number | null) => (db.prepare('SELECT currency AS c FROM accounts WHERE id = ?').get(id) as { c: string } | undefined)?.c;
  // Without this the field came up blank on every edit, and blank means "same
  // amount" -- so opening a 1,000 HKD -> 850 CNY transfer and pressing save,
  // changing nothing, rewrote it as 1,000 CNY and moved the balance by 150.
  const arrived = v?.type === 'transfer' ? v.transfer_amount : null;
  const twoAmounts = v && arrived !== null && (arrived !== v.amount || currencyOf(v.account_id) !== currencyOf(v.to_account_id));
  // Of an entry with nothing on record there, blank says that and no more.
  const unreceived = editing?.type === 'transfer' && arrived === null ? t('沒有記錄') : '';
  // On a phone the browser scrolls to the field it puts the cursor in, past whatever is said above the form.
  const cursor = error || adopting || policy?.why || policy?.estimate || unreceived ? '' : ' autofocus';
  const figure = (x: string | null | undefined) => (x && x !== '0' ? x : '');
  const payeeNamed = db.prepare('SELECT id FROM payees WHERE name = ?').get(q.get('payee')) as { id: number } | undefined;
  // What each field holds before anything is typed.
  const initial: Record<EditField, string> = {
    type: q.get('type') ?? v?.type ?? 'expense',
    date: editing ? editing.date : /^\d{4}-\d{2}-\d{2}$/.test(preDate) ? preDate : today,
    amount: v ? plain(v.amount) : q.get('amount') ?? '',
    accountId: String(v?.account_id ?? preAccount ?? ''),
    toAccountId: String(v?.to_account_id ?? ''),
    transferAmount: twoAmounts ? plain(arrived) : '',
    // Several categories are listed above the form; one of them in this field would look like all of it.
    categoryName: policy && policy.splits.length > 1 ? '' : v ? v.category ?? '' : q.get('category') ?? '',
    payeeId: String((v ? v.payee_id : payeeNamed?.id) ?? ''),
    // Without the words that mark an estimate: they are not the user's to edit, nor true of a copy.
    comment: rule ? rule.memo : q.get('comment') ?? '',
    tradeType: v?.tradeType ?? preTrade ?? '',
    securityId: String(v?.security_id ?? ''),
    quantity: figure(v?.quantity),
    price: figure(v?.price),
    commission: figure(v?.commission),
    fundingAccountId: String(fundingDefault ?? ''),
  };
  const val = (f: EditField): string => typed?.get(f) ?? initial[f];
  const picked = (f: EditField): number | null => Number(val(f)) || null;
  const type = val('type');
  /** What was typed as the category is none yet. */
  const unknownCategory = !!typed && type !== 'transfer' && !locked('categoryName') && !!resolveCategory(db, val('categoryName')).error;
  // Accounts the form already names stay in its lists, closed ones too: a list
  // without the stored account would show another one in its place.
  const keep = JSON.stringify([picked('accountId'), picked('toAccountId'), picked('fundingAccountId'), v?.account_id, v?.to_account_id, fundingDefault].filter(Boolean));

  const accounts = db
    .prepare(
      // Same ordering as the accounts page, for the same reason: the account
      // being recorded against is nearly always one used recently.
      `SELECT a.id, a.name, a.currency, a.asset_class AS assetClass, ac.name AS className, ac.sort,
              (SELECT MAX(d) FROM (
                 SELECT MAX(t.date) AS d FROM transactions t
                  WHERE t.account_id = a.id AND t.bill_id IS NULL
                 UNION ALL
                 SELECT MAX(t.date) FROM transactions t
                  WHERE t.to_account_id = a.id AND t.bill_id IS NULL)) AS lastActivity
         FROM accounts a
         JOIN asset_classes ac ON ac.code = a.asset_class
        WHERE a.is_closed = 0 OR a.id IN (SELECT value FROM json_each(?)) ORDER BY ac.sort, lastActivity DESC, a.name`,
    )
    .all(keep) as Array<{
    id: number;
    name: string;
    currency: string;
    assetClass: string;
    className: string;
    sort: number;
    lastActivity: string | null;
  }>;
  // Hidden ones are left out of the suggestions but still resolve if typed in
  // full, so hiding can never make a category unrecordable.
  const cats = db.prepare('SELECT full_name FROM categories WHERE hidden = 0 ORDER BY full_name').all() as Array<{
    full_name: string;
  }>;
  const payees = db.prepare('SELECT id, name FROM payees ORDER BY name').all() as Array<{ id: number; name: string }>;
  const quick = frequentCategories(db, 10);

  // Investment accounts and the securities available to them. The trade panel
  // only appears for these, because a trade on a bank account is meaningless.
  // Cash already sitting inside each investment account.
  //
  // A 定期定額 is two rows: the bank debit (a transfer into the fund account) and
  // the purchase (an expense inside it). The recurring post writes the first; the
  // trade form writes the second -- and if 資金來源 is left on a bank it writes
  // another copy of the first. That happened: a fund was funded 150 by the bill
  // one day and another 150 by the form the next, so the bank was debited twice
  // for one purchase and the fund account was left holding cash that does not
  // exist. Showing the balance is what makes the double visible before saving.
  const investCash = Object.fromEntries(
    (
      db
        .prepare(
          `SELECT a.id,
                  a.initial_balance
                  + COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END)
                                FROM transactions t
                               WHERE t.account_id = a.id AND t.bill_id IS NULL), 0)
                  + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                               WHERE t.to_account_id = a.id AND t.bill_id IS NULL), 0) AS minor,
                  a.currency
             FROM accounts a
            WHERE a.asset_class IN (${TRADE_ACCOUNT_CLASSES.map((c) => `'${c}'`).join(', ')}) AND a.is_closed = 0`,
        )
        .all() as Array<{ id: number; minor: number; currency: string }>
    ).map((r) => {
      // The cash a buy already recorded was paid from is there for that buy.
      const paid = policy?.group.kind === 'single' && policy.trade?.type === 'buy' && policy.row.account_id === r.id ? -policy.row.amount : 0;
      return [r.id, { cash: D.format(D.fromMinor(r.minor + paid), 2), currency: r.currency }];
    }),
  );

  const investAccounts = new Set(accounts.filter((a) => isTradeAccount(a.assetClass)).map((a) => a.id));
  const securities = db
    .prepare('SELECT id, name, currency, COALESCE(quote_symbol, \'\') AS symbol FROM securities ORDER BY name')
    .all() as Array<{ id: number; name: string; currency: string; symbol: string }>;
  // Which security each account has traded before, so picking the account
  // usually fills the rest in. An account almost always holds exactly one.
  const accountSecurity = new Map(
    (
      db
        .prepare(
          `SELECT t.account_id AS aid, tr.security_id AS sid, COUNT(*) AS n
             FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
            GROUP BY 1, 2 ORDER BY n DESC`,
        )
        .all() as Array<{ aid: number; sid: number; n: number }>
    ).map((r) => [r.aid, r.sid]),
  );

  const recent = db
    .prepare(
      `SELECT t.id, t.date, t.type, t.amount, t.comment, a.name AS account, a.currency,
              c.full_name AS category
         FROM transactions t JOIN accounts a ON a.id = t.account_id
         LEFT JOIN transaction_splits s ON s.transaction_id = t.id
         LEFT JOIN categories c ON c.id = s.category_id
        WHERE t.origin = 'app' ORDER BY t.id DESC LIMIT 15`,
    )
    .all() as Array<{
    id: number;
    date: string;
    type: string;
    amount: number;
    comment: string | null;
    account: string;
    currency: string;
    category: string | null;
  }>;

  // Sold-out stock and fund accounts: no shares and no cash left in them.
  //
  // They stay open on purpose -- a dividend can still arrive after the sale
  // (a Taiwan dividend is often paid weeks after the record date), and buying back
  // should not mean reopening an account first. But the list is ordered by recent
  // activity, so a batch of sales put a run of empty accounts at the top of the stock group,
  // above everything still held. They go to a group of their own at the end.
  const soldOut = new Set<number>();
  {
    const held = new Map<number, Map<number, D.Dec>>();
    for (const r of db
      .prepare(
        `SELECT t.account_id AS aid, tr.security_id AS sid, tr.type, tr.quantity
           FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
          WHERE t.bill_id IS NULL AND tr.type IN ('buy', 'sell', 'add_shares', 'remove_shares')`,
      )
      .all() as Array<{ aid: number; sid: number; type: string; quantity: string | null }>) {
      const n = D.parse(r.quantity ?? '0');
      const m = held.get(r.aid) ?? new Map<number, D.Dec>();
      m.set(r.sid, (m.get(r.sid) ?? D.ZERO) + (r.type === 'buy' || r.type === 'add_shares' ? n : -n));
      held.set(r.aid, m);
    }
    // Decimal, not float: a full redemption leaves residues like -2e-9 units.
    const dust = D.parse('0.000001');
    for (const a of db
      .prepare(`SELECT id FROM accounts WHERE asset_class IN ('equity', 'fund') AND is_closed = 0`)
      .all() as Array<{ id: number }>) {
      const shares = [...(held.get(a.id)?.values() ?? [])].some((q) => q > dust);
      const cash = investCash[a.id]?.cash;
      if (!shares && (cash === undefined || D.parse(cash.replace(/,/g, '')) === D.ZERO)) soldOut.add(a.id);
    }
  }

  // Grouped so the sixty accounts stay navigable with the keyboard.
  const accOptions = (selected: number | null | undefined): string => {
    const option = (a: (typeof accounts)[number]) =>
      `<option value="${a.id}"${a.id === selected ? ' selected' : ''}>${t('{name}（{cur}）', { name: esc(a.name), cur: esc(a.currency) })}</option>`;
    const live = accounts.filter((a) => !soldOut.has(a.id));
    const gone = accounts.filter((a) => soldOut.has(a.id));
    const groups = [...new Set(live.map((a) => a.className))];
    return (
      groups
        .map(
          (g) =>
            `<optgroup label="${esc(g)}">` +
            live
              .filter((a) => a.className === g)
              .map(option)
              .join('') +
            '</optgroup>',
        )
        .join('') +
      (gone.length ? `<optgroup label="${t('已出清（0 股）')}">${gone.map(option).join('')}</optgroup>` : '')
    );
  };

  return `
<h1>${editing ? t('修改這筆') : t('記一筆')}</h1>
<p class="sub">${
    editing
      ? `${t('正在修改 #{id}', { id: editing.id })}${adopting ? t('（來自 AceMoney 匯入）') : ''} · <a href="/new">${t('改記新的一筆')}</a>`
      : t('記在這裡的交易帶有 <span class="pill">本 app</span> 標記，重新從 AceMoney 匯入時不會被清掉')
  }</p>

${
    saved
      ? note(
          `${t('已存檔。<a href="/new">再記一筆</a>')}${saved !== '0' ? ` · <a href="/account?id=${esc(saved)}">${t('看帳戶')}</a>` : ''}` +
            (done ? ` · <a href="/new?edit=${done.row.id}">${t('回到 #{id}', { id: done.row.id })}</a>` : ''),
        ) + (done ? mortgageNote(db, done) : '') + (q.get('bought') ? priceNote(db, Number(q.get('bought'))) : '')
      : ''
  }
${
  fromId && v
    ? note(
        t('複製自 <b>{date}</b> 的紀錄', { date: esc(v.date) }) +
          `${v.category ? t('（{what}）', { what: `${esc(v.category)}${rule?.memo ? ` · ${esc(rule.memo)}` : ''}` }) : ''}${t('。')}` +
          t('日期已改成今天，分類與帳戶保留，改金額和備註就可以存了。'),
      )
    : ''
}
${
  refused?.price
    ? priceQuestion(
        refused.price,
        t('<b>還沒有存檔</b>：「{fund}」這筆買進的單價，和基金自己的報價差很多。', { fund: esc(refused.price.fund) }),
        t('填錯了就在下面改好再存檔。數字沒有錯的話，按表單下面的<b>「單價沒有錯，照這樣存檔」</b>。'),
      )
    : error
    ? note(
        `<b>${t('沒有存檔')}</b>${t('：')}${esc(error)}` +
          (unknownCategory ? `<div style="margin-top:6px">${t('要用這個新的分類，按表單下面的<b>「新增這個分類並存檔」</b>，其他填好的都會一起存。')}</div>` : ''),
      )
    : ''
}
${newCategory ? note(t('<b>已新增分類</b>：{name}，現在可以在上面的分類欄用它了。', { name: esc(newCategory) })) : ''}
${catError ? note(`<b>${t('沒有新增')}</b>${t('：')}${esc(catError)}`) : ''}
${hid ? note(t('<b>已隱藏 {n} 個分類</b>：它們不再出現在建議清單，但整個名字打出來還是能用。', { n: esc(hid) })) : ''}
${shown ? note(t('<b>已取消隱藏 {n} 個分類</b>。', { n: esc(shown) })) : ''}
${deleted ? note(t('<b>已刪除分類</b>：{name}', { name: esc(deleted) })) : ''}
${
  adopting
    ? note(
        `<div>${
          nameless
            ? t('<b>這筆是從 AceMoney 匯入的，沒有自己的識別碼（UID）。</b>在這裡改過之後，就看不出它是檔案裡的哪一筆，<b>這本帳從此不能再匯入 AceMoney 的檔案</b>。還要再匯入的話，請在 AceMoney 改好，再重新匯入。')
            : t('<b>這筆是從 AceMoney 匯入的。</b>存檔後它會變成由本 app 管理 —— 重新匯入不會把你的修改蓋回去，AceMoney 那邊的原始版本會被略過。')
        }</div>` +
          `<div>${t('改分類、備註、收付款人不影響對帳。<b>改金額、日期或帳戶會讓 <code>npm run verify</code> 出現不符</b> —— 那是正確的提醒：你的帳本從此和 AceMoney 的匯出檔不一樣了。')}</div>` +
          `<div class="dim tiny">${
            nameless ? t('要刪掉它也一樣：請在 AceMoney 刪，再重新匯入。不會再匯入的話，在這裡改過之後就可以刪。') : t('匯入的列也可以刪除：刪除會記進 deleted_imports，重新匯入不會把它帶回來。')
          }</div>`,
      )
    : ''
}
${
  refused?.stale
    ? card(
        t('帳本現在的內容'),
        table(
          [t('欄位'), t('帳本現在'), t('你填的')],
          EDIT_FIELDS.filter((f) => typed!.has(f) && shownValue(db, f, val(f)) !== shownValue(db, f, initial[f])).map((f) => [
            esc(fieldLabel(f)),
            esc(shownValue(db, f, initial[f])),
            esc(shownValue(db, f, val(f))),
          ]),
        ),
      )
    : ''
}
${policy ? mortgageNote(db, policy) + unreceivedNote(db, policy) : ''}
${
  policy?.estimate
    ? note(t('<b>這一列的金額是程式推算的</b>：{estimate}。這句話不在下面的備註欄裡，改備註時會留著；照銀行帳單更正金額後才會拿掉。', { estimate: esc(policy.estimate) }))
    : ''
}
${
  policy?.why
    ? note(
        `<div>${esc(policy.why)}</div>` +
          (policy.splits.length > 1 ? splitTable(db, policy) : '') +
          (policy.group.rows.length > 1 ? groupTable(db, policy) : '') +
          `<div class="dim tiny" style="margin-top:6px">${policy.row.from_bill !== null ? `<a href="/recurring">${t('週期收支')}</a> · ` : ''}<a href="/account?id=${policy.row.account_id}">${t('看帳戶')}</a></div>`,
      )
    : ''
}

<section class="card">
<form method="post" action="/new" class="entry" id="ef"${jsMessages(NEW_ENTRY_JS, esc)}${editing ? ' data-keep="edit"' : refused ? ' data-keep="retry"' : ''}${
    // The trade as stored: while its figures stand, so does its amount.
    policy?.trade
      ? ` data-was="${esc(
          JSON.stringify({
            tradeType: policy.trade.type,
            quantity: policy.trade.quantity ?? '',
            price: policy.trade.price ?? '',
            commission: policy.trade.commission ?? '',
            amount: plain(policy.row.amount),
            funded: policy.group.kind === 'funded',
          }),
        )}"`
      : ''
  }
  data-cur="${esc(JSON.stringify(Object.fromEntries(accounts.map((x) => [x.id, x.currency]))))}"
  data-invest="${esc(JSON.stringify([...investAccounts]))}"
  data-invcash="${esc(JSON.stringify(investCash))}"
  data-accsec="${esc(JSON.stringify(Object.fromEntries(accountSecurity)))}"
  data-kinds="${esc(JSON.stringify(TRADE_KINDS))}">
  ${policy ? `<input type="hidden" name="id" value="${policy.row.id}"><input type="hidden" name="rev" value="${policy.rev}">` : ''}
  ${refused?.price && unknownCategory ? `<input type="hidden" name="agreedCategory" value="${esc(val('categoryName'))}">` : ''}
  <div class="entry-types">
    ${['expense', 'income', 'transfer']
      .map(
        (kind) =>
          `<label class="seg-btn"><input type="radio" name="type" value="${kind}"${kind === type ? ' checked' : ''}${locked('type')}>` +
          `<span>${typeLabel(kind)}</span></label>`,
      )
      .join('')}
  </div>

  <div class="entry-grid">
    <label>${t('日期')}<input type="date" name="date" value="${esc(val('date'))}" required${locked('date')}></label>
    <label>${t('金額')}<input type="text" name="amount" inputmode="decimal" placeholder="${example('amount', '0')}" value="${esc(val('amount'))}" required${locked('amount') || cursor}></label>
    <label>${tc('field', '帳戶')}<select name="accountId" id="acc" required${locked('accountId')}><option value="">${t('請選擇')}</option>${accOptions(picked('accountId'))}</select></label>
    <label class="only-transfer"${type === 'transfer' ? '' : ' data-static-omit'}>${t('轉入帳戶')}<select name="toAccountId"${locked('toAccountId')}><option value="">${t('請選擇')}</option>${accOptions(picked('toAccountId'))}</select></label>
    <label class="only-transfer"${type === 'transfer' ? '' : ' data-static-omit'}>${t('轉入金額')}<span class="dim tiny" id="fx-hint" style="font-weight:400"></span>
      <input type="text" name="transferAmount" id="tfamt" inputmode="decimal" placeholder="${example('transferAmount', unreceived || t('留空 = 同金額'))}"${unreceived ? ` data-blank="${unreceived}"` : ''}
             value="${esc(val('transferAmount'))}"${locked('transferAmount')}></label>
    <label class="not-transfer span2">${t('分類')}
      <input type="text" name="categoryName" list="cats" id="cat" autocomplete="off"
             placeholder="${policy && policy.splits.length > 1 ? tn('分在 {n} 個分類，列在上面', policy.splits.length) : example('categoryName', t('打幾個字就會篩選，例如「外出」'))}" value="${esc(val('categoryName'))}"${locked('categoryName')}></label>
    <label${editing ? '' : ' class="not-transfer"'}>${t('收付款人')}<select name="payeeId"${locked('payeeId')}><option value="">${t('（無）')}</option>
      ${payees.map((p) => `<option value="${p.id}"${p.id === picked('payeeId') ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
    <label class="span2">${t('備註')}<input type="text" name="comment" placeholder="${t('選填')}" value="${esc(val('comment'))}"${locked('comment')}></label>
  </div>
  <datalist id="cats">${cats.map((c) => `<option value="${esc(c.full_name)}"></option>`).join('')}</datalist>

  <div id="tradebox" class="tradebox"${val('tradeType') ? '' : ' hidden'} data-static-omit>
    <div class="tb-head">${t('投資交易明細')} <span class="dim tiny">${t('選到投資帳戶才會出現')}</span></div>
    <div class="entry-grid">
      <label>${t('交易類型')}<select name="tradeType" id="tr-type"${locked('tradeType')}>
        <option value="">${t('（不是投資交易）')}</option>
        ${Object.entries(TRADE_KINDS)
          .map(
            ([k, v]) =>
              `<option value="${k}"${k === val('tradeType') ? ' selected' : ''}>${esc(t(v.label))}</option>`,
          )
          .join('')}
      </select></label>
      <label class="span2">${t('標的')}${locked('securityId') ? '' : `<span class="dim tiny" style="font-weight:400"> · ${t('沒有你要的？<a href="/security/new">新增投資標的</a>')}</span>`}<select name="securityId" id="tr-sec"${locked('securityId')}>
        <option value="">${t('請選擇')}</option>
        ${securities
          .map(
            (x) =>
              `<option value="${x.id}"${x.id === picked('securityId') ? ' selected' : ''}>` +
              `${esc(x.name)}${x.symbol ? t('（{what}）', { what: esc(x.symbol) }) : ''} · ${esc(x.currency)}</option>`,
          )
          .join('')}
      </select></label>
      <label>${t('股數')}<input type="text" name="quantity" id="tr-qty" inputmode="decimal" placeholder="${example('quantity', '1000')}"
        value="${esc(val('quantity'))}"${locked('quantity')}></label>
      <label>${t('單價')}<input type="text" name="price" id="tr-price" inputmode="decimal" placeholder="${example('price', '100')}"
        value="${esc(val('price'))}"${locked('price')}></label>
      <label>${t('手續費')}<input type="text" name="commission" id="tr-fee" inputmode="decimal" placeholder="${example('commission', '0')}"
        value="${esc(val('commission'))}"${locked('commission')}></label>
      <label class="span2" id="tr-fundwrap">${t('資金來源／入帳帳戶')}
        <select name="fundingAccountId" id="tr-fund"${locked('fundingAccountId')}>
          <option value="">${t('不撥款：用帳戶內現有現金（週期過帳已撥入，或我自己另外記）')}</option>
          ${accounts
            .filter((a) => a.assetClass === 'cash' || a.id === picked('fundingAccountId') || a.id === fundingDefault)
            .map(
              (a) =>
                `<option value="${a.id}"${a.id === picked('fundingAccountId') ? ' selected' : ''}>${t('{name}（{cur}）', { name: esc(a.name), cur: esc(a.currency) })}</option>`,
            )
            .join('')}
        </select></label>
    </div>
    <p class="sub" id="tr-cashhint" style="margin:10px 0 0"></p>
    <p class="sub" id="tr-calc" style="margin:10px 0 0"></p>
  </div>

  ${
    quick.length && !locked('categoryName')
      ? `<div class="quick" data-static-omit><span class="dim tiny">${t('常用')}</span>
         ${quick.map((c) => `<button type="button" class="chip" data-cat="${esc(c.name)}">${esc(c.name)}</button>`).join('')}</div>`
      : ''
  }

  <div style="margin-top:16px;display:flex;gap:10px;align-items:center" data-static-omit>
    <button type="submit" class="primary">${editing ? t('儲存修改') : t('儲存')}</button>
    ${unknownCategory && !refused?.price ? `<button type="submit" name="newCategory" value="1">${t('新增這個分類並存檔')}</button>` : ''}
    ${
      // After the ordinary button: Enter in a field presses the first one, and must not confirm a price.
      refused?.price ? `<button type="submit" name="priceSeen" value="${refused.price.key}">${t('單價沒有錯，照這樣存檔')}</button>` : ''
    }
    ${editing || refused ? `<a href="/new"><button type="button">${editing ? t('取消') : t('清除')}</button></a>` : `<button type="reset">${t('清除')}</button>`}
    <span class="dim tiny">${t('按 Enter 直接存檔')}</span>
  </div>
</form>
</section>

${policy ? undoCard(db, policy) : ''}

${fromId || editId || refused ? '' : `<div data-static-omit>${templatePanel(repeatTemplates(db, { limit: 12 }), t('依過去兩年的重複次數排序'))}</div>`}

${
  recent.length
    ? card(
        t('最近在這裡記的'),
        table(
          [t('日期'), t('類型'), tc('field', '帳戶'), t('分類'), t('備註'), t('金額'), ''],
          recent.map((r) => [
            esc(r.date),
            esc(r.type === 'expense' ? t('支出') : r.type === 'income' ? t('收入') : t('轉帳')),
            esc(r.account),
            esc(r.category ?? ''),
            `<span class="dim">${esc(r.comment ?? '')}</span>`,
            `<span class="${signClass(D.fromMinor(r.amount))}">${money(D.fromMinor(r.amount), 2)} ${esc(r.currency)}</span>`,
            `<a href="/new?edit=${r.id}" class="rowact">${rowIcon('edit')}</a>
             <a href="/new?from=${r.id}" class="rowact">${rowIcon('copy')}</a>
             ${deleteForm(db, r)}`,
          ]),
          ['', '', '', '', '', 'r', ''],
        ),
      )
    : ''
}

${(() => {
  // Its forms leave this page, and with it whatever was typed above.
  if (editing || refused) return '';
  const usage = categoryUsage(db);
  const leaves = usage.filter((c) => !c.isParent);
  const hidden = leaves.filter((c) => c.hidden);
  const visible = leaves.length - hidden.length;
  const cut = (years: number) => {
    const d = new Date(ledgerToday());
    d.setFullYear(d.getFullYear() - years);
    const iso = d.toISOString().slice(0, 10);
    // Mirrors hideStaleCategories, which skips app-made ones -- otherwise the
    // count promises to hide a category the button will not touch.
    return {
      iso,
      n: leaves.filter((c) => !c.hidden && c.id < APP_CATEGORY_BASE && (!c.lastUsed || c.lastUsed < iso)).length,
    };
  };
  const fresh = (
    ['5', '3', '10'] as const
  ).map((y) => ({ y, ...cut(Number(y)) }));
  return `<div data-static-omit>${card(
    t('分類'),
    `<form method="post" action="/category/create" class="entry">
       <div class="entry-grid">
         <label>${t('新增分類')}
           <input type="text" name="fullName" placeholder="${t('例如 休閒:電影')}" required
                  value="${esc(category?.name ?? '')}">
         </label>
         <label>&nbsp;<button type="submit" class="primary">${t('新增')}</button></label>
       </div>
     </form>
     <p class="sub" style="margin:12px 0 0">${t('用冒號分兩層：<code>休閒:電影</code>。\n     父分類不存在會一起建。在這裡建的 id 從 900,000 起跳，<b>重新匯入不會被蓋掉也不會被刪掉</b>；\n     如果你仍在原本的軟體記帳並定期重新匯入，那邊也要建一個同名的，否則匯入的交易會落在別的分類上。')}</p>

     ${(() => {
       // Only app-made ones can be deleted, so only they get the button.
       // AceMoney's come back on the next import, which is why they get 隱藏.
       const mine = usage.filter((c) => c.id >= APP_CATEGORY_BASE);
       if (!mine.length) return '';
       return (
         `<h3 style="font-size:13px;margin:22px 0 8px">${tn('你自己建的 {n} 個', mine.length)}</h3>` +
         table(
           [t('分類'), t('用過幾次'), t('狀態'), ''],
           mine.map((c) => [
             esc(c.fullName) + (c.fullName.includes(':') ? '' : ` <span class="flag" title="${t('沒有父分類')}">${t('⚠ 大分類')}</span>`),
             c.uses ? String(c.uses) : `<span class="dim">${t('從未')}</span>`,
             c.hidden ? `<span class="pill">${t('已隱藏')}</span>` : '',
             c.uses || c.isParent
               ? `<span class="dim tiny">${c.isParent ? t('底下有子分類，不能刪') : t('有交易在用，不能刪')}</span>`
               : `<form method="post" action="/category/delete" style="display:inline"
                        data-confirm="${esc(t('確定刪除「{name}」？', { name: c.fullName }))}">
                    <input type="hidden" name="id" value="${c.id}">
                    <button type="submit" class="rowact">${rowIcon('delete')}</button></form>`,
           ]),
           ['', 'r', '', ''],
         ) +
         `<p class="sub" style="margin:8px 0 0">${t('只有這些刪得掉 —— 匯入帶進來的分類刪了，下次匯入會長回來，\n          那些請用下面的隱藏。有交易在用或底下有子分類的也不給刪。')}</p>`
       );
     })()}

     <h3 style="font-size:13px;margin:22px 0 8px">${t('整理選單')}</h3>
     <p class="sub" style="margin:0 0 10px">${tn('選單目前有 <b>{n}</b> 個可選分類', visible)}${
       hidden.length ? tn('，另外 {n} 個已隱藏', hidden.length) : ''
     }${t('。<b>隱藏只是不進建議清單</b> —— 整個名字打出來還是記得進去，所以藏錯了不會擋到你。')}</p>
     <div class="quick">
       ${fresh
         .map(
           (f) =>
             `<form method="post" action="/category/hide" style="display:inline">
                <input type="hidden" name="before" value="${f.iso}">
                <button type="submit"${f.n ? '' : ' disabled'}>${tn('隱藏 {y} 年沒用的（{n} 個）', f.n, { y: f.y })}</button>
              </form>`,
         )
         .join('')}
       ${
         hidden.length
           ? `<form method="post" action="/category/unhide" style="display:inline">
                <button type="submit">${tn('全部取消隱藏（{n} 個）', hidden.length)}</button>
              </form>`
           : ''
       }
     </div>
     ${
       hidden.length
         ? `<h3 style="font-size:13px;margin:22px 0 8px">${tn('已隱藏的 {n} 個', hidden.length)}</h3>` +
           table(
             [t('分類'), t('用過幾次'), t('最後一次'), ''],
             hidden.map((c) => [
               `<span class="dim">${esc(c.fullName)}</span>`,
               c.uses ? String(c.uses) : `<span class="dim">${t('從未')}</span>`,
               c.lastUsed ? esc(c.lastUsed) : '<span class="dim">—</span>',
               `<form method="post" action="/category/show" style="display:inline">
                  <input type="hidden" name="id" value="${c.id}">
                  <button type="submit" class="rowact txt">${t('取消隱藏')}</button></form>`,
             ]),
             ['', 'r', '', ''],
           )
         : ''
     }
     ${note(
       t('匯入的帳本常帶著大量從沒用過的預設分類，它們<b>刪不掉</b> —— 每次 <code>npm run seed</code> 都會把匯入的分類重新寫一遍，刪掉的會全部回來。所以只能隱藏，而隱藏旗標放在匯入的 upsert 沒列到的欄位上，重新匯入不會被重置。'),
     )}`,
    undefined,
    'newcat',
    true,
  )}</div>`;
})()}


`;
}
