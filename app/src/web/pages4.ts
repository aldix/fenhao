/**
 * Recurring income and outgoings.
 *
 * The question this page answers is "what happens to my money every month
 * without me touching anything" -- salary in, mortgage and rosca out, funds
 * bought on the 25th. AceMoney called these scheduled transactions and hid them
 * behind a dialog; here they are a list you can total up.
 *
 * Grouping is by *destination*, not by transaction type. Both mortgages and the
 * rosca are ledger transfers, but they are money that has to be in the account
 * on the day, which is the same thing an expense is from a cash-flow point of
 * view. Sorting them under "transfer" would have buried the two largest fixed
 * commitments in the file.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { cardStatuses, cardInstalments } from '../cards.js';
import { claimStatus } from '../reimburse.js';
import { roleNames } from '../roles.js';
import { type Finding, xray } from '../xray.js';
import { search } from '../search.js';
import { pensionValues } from '../pension.js';
import { fxTable } from '../networth.js';
import { baseCurrency, baseName } from '../base-currency.js';
import {
  BUCKET_LABEL,
  FREQUENCIES,
  type Bill,
  billRev,
  companionLegs,
  countPosts,
  DUE_LOOKAHEAD_DAYS,
  duePosts,
  recentPosts,
  nextOccurrence,
  type ExpectedIncomeLine,
  expectedInvestmentIncome,
  freqLabel,
  isFinished,
  listBills,
  namelessBills,
  occurrences,
  plannedFigures,
  summarise,
  undonePeriods,
} from '../recurring.js';
import { isTradeAccount } from '../entry.js';
import type { FundPrice } from '../fund-price.js';
import {
  categoryLabel, distributionHolding, distributionTop, PRESETS, actualCashflow, buildReport, investmentResult, type Group } from '../report.js';
import { bars, compact, donut, esc, legend } from './charts.js';
import { N_, jsMessages, listSep, t, tc, tn } from '../i18n/index.js';

const num = (d: D.Dec) => Number(D.toString(d, 4));
import { accountLink, card, clip, note, rowIcon, signClass } from './layout.js';
import { scheduleShort, undoWords } from './delete-button.js';
import { priceNote, priceQuestion } from './fund-price-note.js';
import { ledgerToday } from '../today.js';

const money = (d: D.Dec, dp = 0): string => D.format(d, dp);

/** `rawHead` skips escaping so a header can be a link; `foot` renders a totals row. */
function table(
  head: string[],
  rows: string[][],
  aligns: string[] = [],
  rawHead = false,
  foot?: string[],
): string {
  return (
    '<div class="wrap"><table><thead><tr>' +
    head.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${rawHead ? h : esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows
      .map((r) => '<tr>' + r.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr>')
      .join('') +
    '</tbody>' +
    (foot
      ? '<tfoot><tr>' + foot.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr></tfoot>'
      : '') +
    '</table></div>'
  );
}

const ORDER: Array<Bill['bucket']> = ['income', 'spending', 'debt', 'saving', 'other'];

/** What a form about one payment of a schedule carries along: which one, and the schedule as this page shows it. */
const seen = (db: DB, b: Bill, period: string): string =>
  `<input type="hidden" name="id" value="${b.id}">` +
  `<input type="hidden" name="period" value="${esc(period)}">` +
  `<input type="hidden" name="rev" value="${billRev(db, b.id)}">`;

/** What a payment is for, and the rows that are written with it. */
function postedItem(db: DB, b: Bill, period: string): string {
  const { sent, arrives } = plannedFigures(b);
  const legs = sent === null || arrives === null ? [] : (companionLegs(db, b, period, arrives ?? sent)?.legs ?? []);
  return (
    esc(b.target) +
    (b.comment ? `<br><span class="dim tiny">${clip(b.comment, 24)}</span>` : '') +
    (legs.length
      ? `<br><span class="dim tiny">${t('一併寫入 {legs}（推算）', { legs: legs.map((l) => `${esc(l.category)} ${money(-l.amount, 0)}`).join(listSep()) })}</span>`
      : '')
  );
}

/**
 * A posting that was not written and comes back with what was typed. `price`:
 * its fund buy is far from the fund's quote and is asked about first. Without
 * it, `error` says why the buy cannot be recorded like this.
 */
export interface AskedPosting {
  form: URLSearchParams;
  price?: FundPrice;
  error?: string;
}

/** The form that posts one payment. `replaces`: the undone posting it stands in for. `asked`: it comes back with what was typed. */
function postForm(db: DB, b: Bill, period: string, replaces?: number, asked?: AskedPosting): string {
  const { sent, arrives } = plannedFigures(b);
  const typed = (name: string) => asked?.form.get(name) ?? '';
  // Empty and required, not a pre-filled 0: pressing 過帳 on a placeholder zero
  // would write an empty row and still advance next_date, so the month's
  // reminder would vanish with nothing recorded. Nor a figure of another
  // currency. postBill refuses both -- this just stops the click.
  const amount = (name: string, planned: D.Dec | null, blank: string, title: string) => {
    const value = typed(name) || (planned === null ? '' : D.format(planned, 2).replace(/,/g, '').replace(/\.00$/, ''));
    return `<input type="text" name="${name}" inputmode="decimal"${value ? ` value="${esc(value)}"` : ''}${planned === null ? ` placeholder="${esc(blank)}" required` : ''} size="9" title="${esc(title)}">`;
  };
  const figure = (name: string, label: string, size: number) => {
    const input = `<input type="text" name="${name}" inputmode="decimal"${typed(name) ? ` value="${esc(typed(name))}"` : ''} placeholder="${esc(label)}" title="${esc(label)}" size="${size}">`;
    // A field that is filled in hides its placeholder, and which of them is the price is what is asked.
    return asked ? `<label class="dim tiny">${esc(label)} ${input}</label>` : input;
  };
  const buys = b.type === 'transfer' && isTradeAccount(b.toAssetClass);
  return (
    `<form method="post" action="/recurring/post" class="postform${buys ? ' buys' : ''}" data-static-omit>
       ${seen(db, b, period)}${replaces ? `<input type="hidden" name="replaces" value="${replaces}">` : ''}
       <input type="date" name="date" value="${esc(typed('date') || period)}" title="${esc(t('實際付款日'))}">
       ${
         b.foreign
           ? amount('amount', sent, t('{cur} 金額', { cur: b.accountCurrency }), t('這筆以 {a} 計價，填入實際從帳戶扣的 {b} 金額', { a: b.currency, b: b.accountCurrency }))
           : amount('amount', sent, t('金額'), sent === null ? t('這筆排程沒有預設金額，填入這次實際金額') : t('銀行實際扣款'))
       }` +
    // Two figures side by side: which one arrives, and in what, is not to be guessed.
    (arrives === undefined
      ? ''
      : `<span class="dim tiny">→</span>${amount('transferAmount', arrives, t('轉入金額'), t('實際轉入「{name}」的 {cur} 金額', { name: b.toAccount ?? '', cur: b.toCurrency ?? '' }))}<span class="dim tiny">${esc(b.toCurrency ?? '')}</span>`) +
    // A 定期定額 needs three more numbers, because the bill knows what left the
    // bank and not what it bought. Supplying them makes the post write both legs
    // -- the debit and the purchase -- which is the step that used to be done by
    // hand in the entry form and got the bank debited twice. Leaving them blank
    // posts the debit alone; some of them is refused.
    (buys
      ? `<span class="dim tiny line">${t('買進（填了才會一併寫入，留空只記扣款）')}</span>` +
        figure('quantity', t('股數'), 7) +
        figure('price', t('單價'), 7) +
        figure('commission', t('手續費'), 6)
      : '') +
    `<button type="submit" class="primary">${replaces ? t('補過帳') : t('過帳')}</button>${
      // Second: Enter in a field presses the first button, and must not confirm a price.
      asked?.price ? `<button type="submit" name="priceSeen" value="${asked.price.key}">${t('單價沒有錯，照這樣過帳')}</button>` : ''
    }
     </form>`
  );
}

export function recurringPage(db: DB, q: URLSearchParams, asked?: AskedPosting): string {
  const BASE = baseCurrency(db);
  const bills = listBills(db);
  const nameless = namelessBills(db);
  const fx = fxTable(db);
  const s = summarise(bills, fx);
  const today = ledgerToday();
  const saved = q.get('saved');
  const error = q.get('error');
  const kept = q.get('kept');

  // Letters, not just an equation of five long numbers. Written out in full the
  // formula is unreadable at a glance; A − B − C − D = E is checkable, and each
  // letter appears on the tile it names.
  const tile = (tag: string, label: string, v: D.Dec, cls = '', href?: string) => {
    const body =
      `<div class="tile-label"><span class="tag">${esc(tag)}</span>${esc(label)}</div>` +
      `<div class="tile-num ${cls}">${money(v, 0)}<span class="hero-cur">${BASE}</span></div>`;
    // Each figure is the total of one card further down; linking them saves
    // scrolling to work out which section a number came from.
    return href ? `<a class="tile-link" href="${esc(href)}">${body}</a>` : `<div>${body}</div>`;
  };

  // Sixty days is two full cycles of everything monthly, so a bill that lands
  // on the 25th shows up twice and the rhythm of the month is visible.
  const horizon = new Date(Date.parse(today) + 60 * 86400_000).toISOString().slice(0, 10);
  const upcoming = bills
    .flatMap((b) =>
      occurrences(b.nextDate, b.frequency, today, horizon, b.numberOfPayments, b.day).map((date) => ({
        date,
        b,
      })),
    )
    .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));

  const byMonth = new Map<string, typeof upcoming>();
  for (const u of upcoming) {
    const k = u.date.slice(0, 7);
    if (!byMonth.has(k)) byMonth.set(k, []);
    byMonth.get(k)!.push(u);
  }

  const groups = ORDER.map((bucket) => {
    const rows = bills.filter((b) => b.bucket === bucket);
    if (!rows.length) return '';
    const totals = new Map<string, D.Dec>();
    for (const b of rows) {
      const v = b.perMonth < 0n ? -b.perMonth : b.perMonth;
      totals.set(b.currency, (totals.get(b.currency) ?? D.ZERO) + v);
    }
    const TAG: Record<string, string> = {
      income: 'A', spending: 'B', debt: 'C', saving: 'D', other: 'F',
    };
    return card(
      TAG[bucket] ? t('{tag}　{label}', { tag: TAG[bucket]!, label: BUCKET_LABEL[bucket] }) : BUCKET_LABEL[bucket],
      table(
        [t('下次'), tc('field', '週期'), t('項目'), t('從'), t('金額'), t('每月約'), '', ''],
        rows.map((b) => {
          const mag = b.amount < 0n ? -b.amount : b.amount;
          const per = b.perMonth < 0n ? -b.perMonth : b.perMonth;
          return [
            `<b>${esc(b.nextDate.slice(5))}</b><span class="dim tiny"> ${esc(b.nextDate.slice(0, 4))}</span>` +
              (b.nextDate < today ? ` <span class="neg tiny">${t('已過期')}</span>` : ''),
            esc(freqLabel(b.frequency)) +
              // Finite bills are the point of the field: the old rosca has one
              // instalment left, the new one 19 and 7. Without this the table
              // reads as if all three run forever.
              (b.numberOfPayments !== null
                ? `<br><span class="${b.numberOfPayments <= 2 ? 'neg' : 'dim'} tiny">${
                    isFinished(b) ? t('已結束') : tn('剩 {n} 期', b.numberOfPayments)
                  }</span>`
                : ''),
            (b.toAccountId ? accountLink(b.toAccountId, b.target) : esc(b.target)) +
              (b.comment ? `<br><span class="dim tiny">${esc(b.comment)}</span>` : ''),
            accountLink(b.accountId, b.account),
            // A bill can be scheduled with no amount (學費 varies too much to
            // pre-fill). Printing money(0) as 「0」 would read as a scheduled
            // payment of nothing, and it is also why this row contributes 0 to
            // 每月合計 below -- say so rather than let the total look complete.
            (mag === D.ZERO
              ? `<span class="dim">${t('待填')}</span>`
              : `${money(mag, 0)} <span class="dim tiny">${esc(b.currency)}</span>`) +
              (mag === D.ZERO ? `<br><span class="dim tiny">${tc('bill', '不計入合計')}</span>` : '') +
              (b.foreign
                ? `<br><span class="dim tiny">${t('刷 {cur} 卡，金額隨匯率變動', { cur: esc(b.accountCurrency) })}</span>`
                : ''),
            b.frequency === 'monthly' ? '<span class="dim">—</span>' : money(per, 0),
            b.automatic ? `<span class="pill">${t('自動')}</span>` : `<span class="dim tiny">${t('手動')}</span>`,
            // Imported bills can be deleted too: deleteBill records their uid in
            // deleted_imports, so a re-import does not bring them back.
            `<a href="/recurring/edit?id=${b.id}" class="rowact">${rowIcon('edit')}</a>` +
              `<form method="post" action="/recurring/delete" style="display:inline" data-confirm="${esc(t('確定刪除這筆週期收支？已經過帳的交易會留在帳上。'))}">
                     <input type="hidden" name="id" value="${b.id}"><button type="submit" class="rowact">${rowIcon('delete')}</button></form>`,
          ];
        }),
        ['', '', '', '', 'r', 'r', '', ''],
      ),
      // The headline figure must be the same number the tile shows, i.e. the
      // base-currency total. The native amounts follow in brackets: summing them
      // per currency was all the subtitle used to say, so 固定收入 read
      // "100,000 TWD · 5,000 CNY" against a tile of 122,000 and looked wrong.
      t('每月合計 {amount} {cur}', { amount: money(s[bucket]), cur: BASE }) +
        (totals.size > 1 || !totals.has(BASE)
          ? t('（{parts} 換算）', { parts: [...totals].map(([cur, v]) => `${money(v, 0)} ${cur}`).join(t(' ＋ ')) })
          : ''),
      `g-${bucket}`,
    );
  }).join('');

  return `
<h1>${t('週期收支')}</h1>
<p class="sub">${t('薪水、房貸、保費、跟會、定期定額 — 每個月不用動手就會發生的錢。')}
${t('共 {n} 筆，其中 {app} 筆在這裡建立。', { n: bills.length, app: bills.filter((b) => b.origin === 'app').length })}</p>

${saved ? note(t('已存檔。')) + (q.get('bought') ? priceNote(db, Number(q.get('bought'))) : '') : ''}
${error ? note(t('<b>沒有存檔</b>：{error}', { error: esc(error) })) : ''}
${kept ? note(t('<b>沒有刪除</b>：{error}', { error: esc(kept) })) : ''}
${(() => {
  const names = bills.filter((b) => nameless.has(b.id)).map((b) => esc(b.comment || b.target));
  return names.length ? note(t('<b>從 AceMoney 匯入、沒有自己的識別碼（UID）的排程</b>：{list}。在這裡過帳、跳過、修改或刪掉其中一個之後，就看不出它是檔案裡的哪一個，<b>這本帳從此不能再匯入 AceMoney 的檔案</b>。', { list: names.join(listSep()) })) : '';
})()}
${(() => {
  const bill = asked && bills.find((b) => b.id === Number(asked.form.get('id')));
  if (!asked || !bill) return '';
  const period = asked.form.get('period') ?? bill.nextDate;
  const which = { period: esc(period), item: esc(bill.comment ?? bill.target) };
  return card(
    t('還沒有過帳'),
    (asked.price
      ? priceQuestion(
          asked.price,
          t('<b>{period} {item}</b>：「{fund}」這筆買進的單價，和基金自己的報價差很多。', { ...which, fund: esc(asked.price.fund) }),
          t('填錯了就改好再過帳。數字沒有錯的話，按<b>「單價沒有錯，照這樣過帳」</b>。'),
        )
      : note(t('<b>{period} {item}</b>：{error}', { ...which, error: esc(asked.error ?? '') }))) + postForm(db, bill, period, Number(asked.form.get('replaces')) || undefined, asked),
  );
})()}
${(() => {
  const due = duePosts(db, { lookaheadDays: DUE_LOOKAHEAD_DAYS });
  if (!due.length) return '';
  // A bill in a currency with no rate is left out and counted, not added as 0.
  const noRate = new Set<string>();
  const total = D.sum(
    due.flatMap((d) => {
      const mag = d.bill.amount < 0n ? -d.bill.amount : d.bill.amount;
      const rate = fx.get(d.bill.currency);
      if (!rate) {
        if (mag !== D.ZERO) noRate.add(d.bill.currency);
        return [];
      }
      return [D.mul(mag, rate)];
    }),
  );
  const overdue = due.filter((d) => d.days <= 0).length;
  const soon = due.length - overdue;
  return card(
    overdue && soon
      ? t('該過帳了（{overdue} 筆已到期、{soon} 筆快到期）', { overdue, soon })
      : overdue
        ? tn('該過帳了（{n} 筆）', overdue)
        : tn('快到期了（{n} 筆）', soon),
    table(
      [tc('bill', '到期日'), t('項目'), tc('field', '帳戶'), t('金額'), '', '', ''],
      due.map((d) => {
        const mag = d.bill.amount < 0n ? -d.bill.amount : d.bill.amount;
        return [
          // An overdue bill and one three days out are not the same news.
          `<b class="nb">${esc(d.date)}</b>` +
            (d.days > 0
              ? `<br><span class="dim tiny">${tn('還有 {n} 天', d.days)}</span>`
              : d.days === 0
                ? `<br><span class="tiny warnish">${t('就是今天')}</span>`
                : `<br><span class="neg tiny">${tn('已過期 {n} 天', -d.days)}</span>`) +
            (d.periodsDue > 1 ? `<br><span class="neg tiny">${tn('已累積 {n} 期未過', d.periodsDue)}</span>` : ''),
          postedItem(db, d.bill, d.date),
          accountLink(d.bill.accountId, d.bill.account),
          mag === D.ZERO
            ? `<span class="dim">${t('待填')}</span>`
            : `${money(mag, 0)} <span class="dim tiny">${esc(d.bill.currency)}</span>`,
          d.maybeAlreadyRecorded
            ? `<span class="neg tiny">${t('{date} 已有一筆 {amount}', { date: esc(d.maybeAlreadyRecorded.date), amount: money(
                d.maybeAlreadyRecorded.amount < 0n ? -d.maybeAlreadyRecorded.amount : d.maybeAlreadyRecorded.amount,
                0,
              ) })}` +
              // Two bills can share an account and a category (two children's school fees),
              // so the count says whether the other one is covered too.
              (d.maybeAlreadyRecorded.count > 1
                ? `<br>${tn('本月這個分類共 {n} 筆', d.maybeAlreadyRecorded.count)}`
                : '') +
              `<br>${t('可能已手動記過')}</span>`
            : '',
          postForm(db, d.bill, d.date),
          // 過帳 is not the only answer to "this is due". A month it genuinely
          // did not happen has no honest entry to write, and a schedule that is
          // over should stop appearing -- neither was reachable from here.
          (() => {
            const skipTo = nextOccurrence(d.date, d.bill.frequency, d.bill.day);
            return (
              `<form method="post" action="/recurring/skip" style="display:inline"
                     data-confirm="${esc(t('跳過 {date} 這一期？不寫進帳本，下次到期日推到 {next}。', { date: d.date, next: skipTo }))}">
                 ${seen(db, d.bill, d.date)}
                 <button type="submit" class="rowact" title="${esc(t('跳過這一期，不記帳'))}">${rowIcon('skip')}</button></form>` +
              `<form method="post" action="/recurring/delete" style="display:inline"
                     data-confirm="${esc(t('刪掉整張排程「{name}」？以後每個月都不會再出現。', { name: (d.bill.comment || d.bill.target).slice(0, 30) }))}">
                 <input type="hidden" name="id" value="${d.bill.id}">
                 <button type="submit" class="rowact" title="${esc(t('刪掉整張排程'))}">${rowIcon('delete')}</button></form>`
            );
          })(),
        ];
      }),
      ['', '', '', 'r', '', '', ''],
    ) +
      note(
        t('<div><b>不會自動記帳。</b>金額可以當場改再送出 —— 台灣大哥大這種每月不一樣的，自動寫一個固定數字進帳本，錯了要到對帳才會發現，而且看不出原因。</div>') +
          t('<div>過帳後這筆會變成一般的帳本紀錄（標記來自週期收支），下次到期日自動推到下一期。合計 {amount} {cur}', { amount: money(total), cur: BASE }) +
          (() => {
            // The total is honest only if it says what it left out. An
            // amount-less bill adds 0, so a month with two of them due reads as
            // a smaller bill than it is.
            const blank = due.filter((d) => d.bill.amount === D.ZERO).length;
            const unpriced = noRate.size ? t('，{list} 沒有匯率、未計入', { list: [...noRate].map(esc).join(listSep()) }) : '';
            return blank ? tn('，另有 {n} 筆金額待填、未計入{rest}。</div>', blank, { rest: unpriced }) : t('{rest}。</div>', { rest: unpriced });
          })() +
          // Static demo: no such buttons there (data-static-omit, here and below).
          `<div data-static-omit>${t('<div>右邊兩個小鍵：<b>跳過</b>這一期（不寫帳本，日期推到下一期，適合這個月真的沒發生的）、<b>刪掉</b>整張排程（以後都不再出現）。從 AceMoney 匯入的也可以刪了 —— 刪除會記進 deleted_imports，重新匯入不會把它帶回來。</div>')}</div>` +
        t('<div class="dim tiny">同月份若已經有金額相近的手動紀錄，右邊會提醒你可能記過了；金額待填的排程沒有「相近」可比，改成看同一張卡、同一個分類、同一個月，並印出筆數。房貸會一併寫入本金與利息 —— 只記轉帳的話，貸款帳戶會留下一筆清不掉的餘額，債務也永遠不會減少。那兩個數字是拿上一期實際利息校準推算的 —— 回測近 12 期最大差 7 元 —— 每一筆的備註都寫明來源。</div>'),
      ),
    t('到期的排程，確認後才進帳本'),
    'due',
  );
})()}
${(() => {
  // Posting is the one thing on this page that writes to the ledger, and until
  // now it could only be undone from the transaction form -- if you could find
  // the row. unpostBill has existed all along; nothing linked to it.
  const POSTED_SHOWN = 24;
  const posts = recentPosts(db, POSTED_SHOWN);
  if (!posts.length) return '';
  // A window, said out loud. Without the total it reads as "these are all the
  // postings", and an older one he wanted to undo would look like it was never
  // written.
  const allPosts = countPosts(db);
  return card(
    t('最近過帳'),
    table(
      [t('日期'), t('項目'), tc('field', '帳戶'), t('金額'), '', ''],
      posts.map((p) => [
        `<b class="nb">${esc(p.date)}</b>` + (p.period && p.period !== p.date ? `<br><span class="dim tiny">${t('{period} 那一期', { period: esc(p.period) })}</span>` : ''),
        clip(p.label, 28) +
          // Three rows, one button: unpostBill deletes the whole posting, and
          // saying so beforehand is the difference between undo and surprise.
          (p.rows.length > 1 && !p.problem ? `<br><span class="dim tiny">${tn('這次過帳寫了 {n} 筆', p.rows.length)}<span data-static-omit>${t('，會一起刪')}</span></span>` : ''),
        accountLink(p.accountId, p.account),
        `${money(p.amount < 0n ? -p.amount : p.amount, 0)} <span class="dim tiny">${esc(p.currency)}</span>`,
        `<span class="dim tiny" data-static-omit>${
          p.problem
            ? `${t('這次過帳的列對不起來，不能整組刪掉')}<br>${p.rows.map((id) => `<a href="/new?edit=${id}">#${id}</a>`).join(listSep())}`
            : esc(scheduleShort(p))
        }</span>`,
        p.problem
          ? ''
          : p.entriesOnly
            ? `<a href="/new?edit=${p.id}#undo" class="rowact" title="${esc(scheduleShort(p))}" data-static-omit>${rowIcon('delete')}</a>`
            : `<form method="post" action="/recurring/unpost" style="display:inline"
               data-confirm="${esc(t('刪掉 {date} 這次過帳？', { date: p.date }) + undoWords(p))}">
           <input type="hidden" name="id" value="${p.id}">
           <input type="hidden" name="key" value="${p.key}">
           <button type="submit" class="rowact">${rowIcon('delete')}</button></form>`,
      ]),
      ['', '', '', 'r', '', ''],
    ) +
      `<div data-static-omit>${note(
        t('<div>刪掉的是<b>整次過帳</b>，不是一筆列 —— 房貸一次寫三筆（轉帳＋本金＋利息）、定期定額寫兩筆（扣款＋買進），只刪其中一筆會讓剩下的懸在那裡。</div>') +
          t('<div class="dim tiny">排程只有在這是它最新的一次過帳、而且之後沒有跳過或改過時，才會退回過帳前的日期和剩餘期數。刪的是更早的一期時排程不動，那一期會列在「可以補過帳的期數」。</div>'),
      )}</div>`,
    allPosts > posts.length ? t('這裡列最近 {shown} 次，總共過帳過 {all} 次', { shown: posts.length, all: allPosts }) : undefined,
    'posted',
    undefined,
    allPosts > posts.length ? t('過錯了可以刪掉，每一筆都寫明排程會怎樣 —— ') : t('過錯了可以刪掉，每一筆都寫明排程會怎樣'),
  );
})()}
${(() => {
  const SHOWN = 24;
  const undone = undonePeriods(db);
  if (!undone.length) return '';
  return `<div data-static-omit>${card(
    t('可以補過帳的期數'),
    table(
      [tc('bill', '到期日'), t('項目'), tc('field', '帳戶'), ''],
      undone.slice(0, SHOWN).map((u) => [
        `<b class="nb">${esc(u.period)}</b>`,
        postedItem(db, u.bill, u.period),
        accountLink(u.bill.accountId, u.bill.account),
        postForm(db, u.bill, u.period, u.id),
      ]),
    ) +
      note(
        `<div>${t('這些期過帳後又刪掉了，而排程已經走到更後面。補過帳<b>不會多用一期</b>，也不會動到排程的下次日期。')}</div>` +
          `<div class="dim tiny">${t('不需要補的可以不理它，不影響任何數字。跳過的期數不會列在這裡。')}</div>`,
      ),
    undone.length > SHOWN ? t('這裡列最近 {shown} 期，總共 {all} 期', { shown: SHOWN, all: undone.length }) : undefined,
    'undone',
  )}</div>`;
})()}

${
  s.unconverted.length
    ? note(
        t('<b>這些數字不完整</b>：{list} 沒有匯率，該幣別的項目沒有計入合計。請先執行「更新報價」。', { list: s.unconverted.join(listSep()) }),
      )
    : ''
}

<div class="hero">
  ${tile('A', t('每月固定收入'), s.income, 'up', '#g-income')}
  ${tile('B', t('固定支出'), s.spending, '', '#g-spending')}
  ${tile('C', t('貸款還款'), s.debt, '', '#g-debt')}
  ${tile('D', t('定期投資'), s.saving, '', '#g-saving')}
  ${tile('E', t('排程項目淨額'), s.net, s.net >= 0n ? 'up' : 'down', '#actual')}
</div>

<p class="formula">
  <span class="feq"><a href="#g-income">A</a> <span class="op">−</span> <a href="#g-spending">B</a>
    <span class="op">−</span> <a href="#g-debt">C</a> <span class="op">−</span> <a href="#g-saving">D</a>
    <span class="op">=</span> <a href="#actual">E</a></span>
  <span class="dim">${money(s.income, 2)} <span class="op">−</span> ${money(s.spending, 2)}
    <span class="op">−</span> ${money(s.debt, 2)} <span class="op">−</span> ${money(s.saving, 2)}
    <span class="op">=</span> <b>${money(s.net, 2)}</b></span>
</p>
<p class="sub" style="margin-top:6px">${t('五格顯示的是整數，相減會差 1 元；公式這行用未取整的數字，所以剛好成立。')}${
  s.other !== D.ZERO
    ? t(` <b>F</b> <a href="#g-other">帳戶間調度 {amount}</a> 不列入算式 ——
      錢在自己帳戶之間搬不是支出。`, { amount: money(s.other, 0) })
    : ''
}</p>
<p class="sub" style="margin-top:-6px">${t(`<b>「排程項目淨額」不是可花的錢</b> ——
它只算這一頁上的排程，不含日常花費（外食、加油、醫療…）。真正的結餘看下面那張。<br>
非每月的項目（保費、年繳）都已換算成每月；自己帳戶之間的調度不計。`)}</p>

${(() => {
  // Deliberately outside A - B - C - D = E. That identity is about the schedule
  // and is checked; investment income is derived, half of it from a trailing
  // average. Folding a derived number into a verified one would quietly turn the
  // whole line into an estimate.
  const e = expectedInvestmentIncome(db);
  if (e.total === D.ZERO) return '';
  // Round the two addends first, then add. Rounding all three independently can
  // print 1,235 + 2,346 = 3,580 -- each number right on its own, the line
  // wrong. Dec is a BigInt, so adding the rounded pair is exact.
  const whole = (v: D.Dec) => D.parse(D.format(v, 0).replace(/,/g, ''));
  const schedNet = whole(s.net);
  const invTotal = whole(e.total);
  const withInv = schedNet + invTotal;
  const line = (l: ExpectedIncomeLine) => [
    esc(l.account) + (l.lumpy ? ` <span class="flag" title="${esc(t('不是每月都有'))}">⚠</span>` : ''),
    money(l.monthly),
    `<span class="dim tiny">${esc(l.source)}</span>`,
  ];
  return `
<p class="formula" style="margin-top:14px">
  <span class="feq"><span class="op">${t('＋')}</span> <a href="#g-inv">${t('投資收入')}</a>
    <span class="op">=</span> <b>${money(invTotal)}</b></span>
  <span class="dim">${t('排程淨額 {amount}', { amount: money(schedNet) })} <span class="op">${t('＋')}</span> ${money(invTotal)}
    <span class="op">=</span> <b class="${withInv >= D.ZERO ? 'up' : 'down'}">${t('含投資後每月淨額 {amount}', { amount: money(withInv) })}</b></span>
</p>
<p class="sub" style="margin-top:6px">${t(`債券票息按<b>契約</b>算（面額 × 票息率 ÷ 12），其餘按<b>過去 {n} 個月實收</b>的月均 ——
兩者可信度不同，所以每一列都寫了出處。<b>只計真的進得了可動用帳戶的錢</b>：投資帳戶是容器，票息當天就轉進銀行，
兩筆記一件事；儲蓄險增值與跟會不列入，那是報酬但不解約就拿不到。`, { n: e.months })}
${e.other.some((o: ExpectedIncomeLine) => o.lumpy) ? t('標 <span class="flag">⚠</span> 的是一年進帳一兩次、攤成月均的，不是每月都有。') : ''}</p>

${card(
  t('投資收入的來源'),
  table(
    [t('項目'), t('每月約'), t('怎麼來的')],
    [
      ...e.bonds.map(line),
      ...e.other.map(line),
      [t('<b>合計</b>'), `<b>${money(e.total)}</b>`, ''],
    ],
    ['', 'r', ''],
  ) +
    (e.caveats.length
      ? note(e.caveats.map((c: string) => `<div>${esc(c)}</div>`).join(''))
      : ''),
  t('{amount} {cur} ／月', { amount: money(e.total), cur: BASE }),
  'g-inv',
  true,
)}`;
})()}

${(() => {
  const c = actualCashflow(db);
  const per = (v: D.Dec) => D.div(v, D.parse(String(c.months)));
  const row = (label: string, v: D.Dec, cls = '') => [
    esc(label),
    `<span class="${cls}">${money(v)}</span>`,
    `<span class="${cls}">${money(per(v))}</span>`,
  ];
  // Compare like with like: the page's 固定支出 against actual spending. Not
  // against total outflow -- the investment line is dominated by deploying the
  // 9.59M top-up, which no schedule ever claimed to cover. The schedule files a
  // whole mortgage instalment under 貸款還款 and none of it as 固定支出, so the
  // interest in actual spending comes out here and goes with the principal.
  const scheduledSpend = s.spending;
  const actualSpend = per(c.expense - c.mortgageInterest);
  return card(
    t('對照實際（過去 12 個月）'),
    (c.unconverted.length
      ? note(t('<b>這些數字不完整</b>：{list} 沒有匯率，該幣別的項目沒有計入合計。請先執行「更新報價」。', { list: c.unconverted.map(esc).join(listSep()) }))
      : '') +
    table(
      [t('項目'), tn('{n} 個月合計', c.months), t('月均')],
      [
        row(t('收入（含一次性）'), c.income, 'up'),
        row(t('支出（含房貸利息）'), -c.expense),
        row(t('房貸還本'), -c.mortgage),
        row(t('淨投入投資'), -c.netInvested),
        row(t('淨額'), c.net, c.net >= 0n ? 'up' : 'down'),
      ],
      ['', 'r', 'r'],
    ) +
      (c.oneOffs.length
        ? `<h3 style="font-size:13px;margin:18px 0 8px">${t('這段期間的一次性大額（超過 50 萬）')}</h3>` +
          table(
            [t('日期'), t('項目'), t('金額')],
            c.oneOffs.map((o) => [
              esc(o.date),
              esc(o.label),
              `<span class="${o.kind === 'income' ? 'up' : ''}">${o.kind === 'income' ? t('收 ') : t('支 ')}${money(o.amount)}</span>`,
            ]),
            ['', '', 'r'],
          )
        : '') +
      note(
        t('<div><b>這頁的「固定支出」每月 {sched}，實際每月支出（不含房貸利息，排程把整期房貸算在貸款還款）{actual}。</b>差 {diff} 多半是沒設成排程的花費（外食、醫療、加油、學費…）—— 所以「排程項目淨額 {net}」不能當成可花的錢。</div>', {
          sched: money(scheduledSpend), actual: money(actualSpend), diff: money(actualSpend - scheduledSpend), net: money(s.net),
        }) +
          t('<div>房貸實付（本金加利息）{mortgage}／月，排程的貸款還款 {debt}；淨投入投資 {inv}／月，排程 {saving}。投資差很多時，通常來自一次性的大筆投入（例如增貸後整筆拿去投資），那不是每月的事。</div>', {
            mortgage: money(per(c.mortgage + c.mortgageInterest)), debt: money(s.debt), inv: money(per(c.netInvested)), saving: money(s.saving),
          }) +
          t('<div>上表的收入含一次性項目（增貸、賣車、年終），所以月均會偏高。判斷經常性收支時，請把下面列出的大額項目自己扣掉。</div>') +
          // Without a rate the difference is what was left out, not the conversion.
          (c.unconverted.length
            ? ''
            : t('<div class="dim tiny">恆等式：收入 − 支出（含房貸利息）− 房貸還本 − 淨投入 = {net}，實際現金變化 {cash}，差 {gap}。那個差是匯率換算（交易用當日匯率、餘額用期末匯率）—— 只看{base}帳戶時差額為 {baseGap}', {
                net: money(c.net), cash: money(c.cashChange), gap: money(c.gap), base: baseName(BASE), baseGap: money(c.baseOnlyGap),
              }) +
              `${c.baseOnlyGap === D.ZERO ? t('，算式本身無誤') : t('，算式有問題')}${t('。</div>')}`),
      ),
    t('{from} ~ {to} · 全部來自帳本，不是排程推算', { from: esc(c.from), to: esc(c.to) }),
    'actual',
  );
})()}

<div style="margin:18px 0">
  <a href="/recurring/edit"><button class="primary">${t('新增週期收支')}</button></a>
</div>

${groups}

${card(
  t('接下來 60 天'),
  [...byMonth]
    .map(
      ([month, items]) =>
        `<h3 style="font-size:13px;margin:16px 0 8px">${esc(month)}</h3>` +
        table(
          [t('日期'), t('項目'), tc('field', '帳戶'), t('金額')],
          items.map((u) => [
            `<b>${esc(u.date.slice(8))}</b> <span class="dim tiny">${esc(u.date.slice(0, 7))}</span>`,
            // ↑ income, ↓ money leaving, → between the user's own accounts.
            //
            // The arrow has to agree with the sign and the colour already on the
            // row. It was the other way round -- money-arriving-into-your-pocket
            // -- which put a ↓ next to a green positive number and read as "went
            // down". And 帳戶間調度 gets a sideways arrow rather than ↓, because
            // this page's own formula deliberately leaves it out of the net:
            // money moving from one of your own banks to another reduces nothing.
            (() => {
              const b = u.b.bucket;
              const [glyph, cls] =
                b === 'income' ? ['↑', 'up'] : b === 'other' ? ['→', 'dim'] : ['↓', 'dim'];
              return `<span class="${cls}">${glyph}</span> ${esc(u.b.target)}`;
            })(),
            accountLink(u.b.accountId, u.b.account),
            `<span class="${u.b.bucket === 'income' ? 'up' : u.b.bucket === 'other' ? 'dim' : ''}">${money(
              u.b.amount < 0n ? -u.b.amount : u.b.amount,
              0,
            )} ` +
              `<span class="dim tiny">${esc(u.b.currency)}</span></span>`,
          ]),
          ['', '', '', 'r'],
        ),
    )
    .join(''),
  t('↑ 進帳 · ↓ 出帳 · → 自己帳戶之間的調度（不影響淨額）· 同一天有多筆的日子最容易透支 — 帳戶總覽會用這份排程算出哪個帳戶會不夠'),
)}
`;
}

export function recurringEditPage(db: DB, q: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const id = Number(q.get('id') ?? 0);
  const error = q.get('error');
  const existing = id ? listBills(db).find((b) => b.id === id) : undefined;
  const today = ledgerToday();
  const type = q.get('type') ?? existing?.type ?? 'expense';

  const accounts = db
    .prepare(
      `SELECT a.id, a.name, a.currency, ac.name AS className FROM accounts a
         JOIN asset_classes ac ON ac.code = a.asset_class
        WHERE a.is_closed = 0 ORDER BY ac.sort, a.name`,
    )
    .all() as Array<{ id: number; name: string; currency: string; className: string }>;
  const cats = db
    .prepare('SELECT full_name FROM categories WHERE hidden = 0 ORDER BY full_name')
    .all() as Array<{ full_name: string }>;
  const payees = db.prepare('SELECT id, name FROM payees ORDER BY name').all() as Array<{ id: number; name: string }>;
  const secs = db
    .prepare("SELECT id, name, currency FROM securities ORDER BY name")
    .all() as Array<{ id: number; name: string; currency: string }>;

  const accOptions = (selected: number | null | undefined): string =>
    [...new Set(accounts.map((a) => a.className))]
      .map(
        (g) =>
          `<optgroup label="${esc(g)}">` +
          accounts
            .filter((a) => a.className === g)
            .map(
              (a) =>
                `<option value="${a.id}"${a.id === selected ? ' selected' : ''}>${t('{name}（{cur}）', { name: esc(a.name), cur: esc(a.currency) })}</option>`,
            )
            .join('') +
          '</optgroup>',
      )
      .join('');

  const amountVal = existing
    ? D.format(existing.amount < 0n ? -existing.amount : existing.amount, 2).replace(/,/g, '')
    : (q.get('amount') ?? '');
  // A new bill can arrive prefilled (the loan page links here for its 3-leg mortgage bill).
  const preset = existing
    ? undefined
    : {
        accountId: Number(q.get('accountId')) || null,
        toAccountId: Number(q.get('toAccountId')) || null,
        nextDate: q.get('nextDate'),
        comment: q.get('comment'),
        numberOfPayments: Number(q.get('numberOfPayments')) || null,
      };

  return `
<h1>${existing ? t('修改週期收支') : t('新增週期收支')}</h1>
<p class="sub">${
    existing
      ? existing.origin === 'app'
        ? t('#{id} · 由本 app 管理，重新匯入不會被清掉', { id: existing.id })
        : namelessBills(db).has(existing.id)
          ? t('#{id} · <b>來自 AceMoney 匯入，沒有自己的識別碼（UID）</b>。在這裡修改、過帳或跳過之後，就看不出它是檔案裡的哪一個，<b>這本帳從此不能再匯入 AceMoney 的檔案</b>', { id: existing.id })
          : t('#{id} · <b>來自 AceMoney 匯入</b>。在這裡修改、過帳或略過之後就由本 app 管理，重新匯入不會蓋回去', { id: existing.id })
      : t('例如：每年 3 月的壽險保費、每月 10 號的信用卡繳款、每季的債券配息')
  }</p>

${error ? note(t('<b>沒有存檔</b>：{error}', { error: esc(error) })) : ''}

<section class="card">
<form method="post" action="/recurring/save" class="entry" data-typesync>
  ${existing ? `<input type="hidden" name="id" value="${existing.id}"><input type="hidden" name="rev" value="${billRev(db, existing.id)}">` : ''}
  <div class="entry-types">
    ${(
      [
        ['expense', N_('支出')],
        ['income', N_('收入')],
        ['transfer', N_('轉帳')],
      ] as const
    )
      .map(
        ([kind, label]) =>
          `<label class="seg-btn"><input type="radio" name="type" value="${kind}"${kind === type ? ' checked' : ''}>` +
          `<span>${t(label)}</span></label>`,
      )
      .join('')}
  </div>
  <p class="sub" style="margin:0 0 14px">${t(`房貸、跟會、定期定額扣款請選「轉帳」— 錢是進到你自己的貸款或投資帳戶，
  不是消費。頁面上仍會算進每月支出。<br>
  <b>計價幣別</b>只有在「這筆錢本來就是外幣、但從{base}帳戶付」時才要改，例如以外幣計價的海外房租 —
  外幣金額固定，{base}成本每個月隨匯率變。`, { base: baseName(BASE) })}</p>

  <div class="entry-grid">
    <label>${t('下次發生日')}<input type="date" name="nextDate" value="${esc(existing?.nextDate ?? preset?.nextDate ?? today)}" required>${
      existing && existing.day !== Number(existing.nextDate.slice(8))
        ? `<span class="dim tiny">${t('原本是 {day} 日，這個月沒有，所以是最後一天。日期不改的話，之後照樣是 {day} 日。', { day: existing.day })}</span>`
        : ''
    }</label>
    <label>${tc('field', '週期')}<select name="frequency" required>
      ${FREQUENCIES.map(
        (f) =>
          `<option value="${f.key}"${f.key === (existing?.frequency ?? 'monthly') ? ' selected' : ''}>${esc(f.label)}</option>`,
      ).join('')}
    </select></label>
    <label>${t('金額')}<input type="text" name="amount" inputmode="decimal" placeholder="0" value="${esc(amountVal)}" required></label>
    <label>${t('計價幣別')}<select name="currency">
      <option value="">${t('跟著帳戶')}</option>
      ${[...new Set([BASE, 'TWD', 'USD', 'CNY', 'HKD', 'AUD', 'EUR', 'JPY', 'GBP'])]
        .map((c) => `<option value="${c}"${existing?.foreign && existing.currency === c ? ' selected' : ''}>${c}</option>`)
        .join('')}
    </select></label>
    <label>${tc('field', '帳戶')}<select name="accountId" required><option value="">${t('請選擇')}</option>${accOptions(existing?.accountId ?? preset?.accountId)}</select></label>
    <label class="only-transfer">${t('轉入帳戶')}<select name="toAccountId"><option value="">${t('請選擇')}</option>${accOptions(existing?.toAccountId ?? preset?.toAccountId)}</select></label>
    <label class="only-transfer">${t('轉入金額')}<input type="text" name="transferAmount" inputmode="decimal" placeholder="${esc(t('留空 = 同金額'))}"
      value="${esc(existing?.transferAmount ? D.format(existing.transferAmount, 2).replace(/,/g, '') : '')}"></label>
    <label class="not-transfer span2">${t('分類')}
      <input type="text" name="categoryName" list="cats" autocomplete="off"
             placeholder="${esc(t('例如「保險:保費」'))}" value="${esc(existing?.category ?? '')}"></label>
    <label class="not-transfer span2">${t('配息來自哪一檔')}<span class="dim tiny" style="font-weight:400">
      ${t('· 只有「基金／債券的配息」要選。選了之後過帳會把這筆錢掛回那檔標的，報酬率才算得到它')}</span>
      <select name="securityId"><option value="">${t('（不是配息，或不屬於特定標的）')}</option>
      ${secs
        .map((x) => `<option value="${x.id}"${x.id === existing?.securityId ? ' selected' : ''}>${esc(x.name)} · ${esc(x.currency)}</option>`)
        .join('')}</select></label>
    <label class="not-transfer">${t('收付款人')}<select name="payeeId"><option value="">${t('（無）')}</option>
      ${payees
        .map((p) => `<option value="${p.id}"${p.id === existing?.payeeId ? ' selected' : ''}>${esc(p.name)}</option>`)
        .join('')}</select></label>
    <label class="span2">${t('備註')}<input type="text" name="comment" placeholder="${esc(t('選填，例如「壽險 保單號 12345」'))}"
      value="${esc(existing?.comment ?? preset?.comment ?? '')}"></label>
    <label>${t('剩餘期數')}<input type="text" name="numberOfPayments" inputmode="numeric" placeholder="${esc(t('選填，例如跟會還剩幾期'))}"
      value="${existing?.numberOfPayments ?? preset?.numberOfPayments ?? ''}"></label>
    <label>${t('自動扣款')}<select name="automatic">
      <option value="1"${existing?.automatic !== false ? ' selected' : ''}>${t('是 — 銀行自動扣，要記得留錢')}</option>
      <option value="0"${existing?.automatic === false ? ' selected' : ''}>${t('否 — 要自己去繳')}</option>
    </select></label>
  </div>
  <datalist id="cats">${cats.map((c) => `<option value="${esc(c.full_name)}"></option>`).join('')}</datalist>

  <div style="margin-top:16px;display:flex;gap:10px;align-items:center">
    <button type="submit" class="primary">${existing ? t('儲存修改') : t('新增')}</button>
    <a href="/recurring"><button type="button">${t('取消')}</button></a>
  </div>
</form>
</section>

${note(
  t('<div>這裡建立的項目會自動出現在<b>帳戶總覽的補錢提醒</b>裡 — 系統會把每個現金帳戶往後推 30 天，扣掉這些排程，餘額會變負的就標出來。</div>') +
    t('<div class="dim tiny">週期收支的樣板不算進任何餘額（所有餘額查詢都排除 <code>bill_id</code>），只用來預測。</div>'),
)}

`;
}

/**
 * Credit cards, soonest due first.
 *
 * The number that matters is not the balance but "is a payment already booked".
 * A user who records the transfer as soon as the statement lands has a card with a
 * scheduled payment needs no attention and one without it, three days from due,
 * needs it now. The page sorts by urgency, not by size.
 */
export function cardsPage(db: DB, q: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const all = q.get('all') === '1';
  const cards = cardStatuses(db, { all });
  const today = ledgerToday();
  const saved = q.get('saved');
  const error = q.get('error');

  const banks = db
    .prepare("SELECT id, name FROM accounts WHERE asset_class = 'cash' AND is_closed = 0 ORDER BY name")
    .all() as Array<{ id: number; name: string }>;

  let owed = new Map<string, D.Dec>();
  let unbooked = 0;
  for (const c of cards) {
    if (c.outstanding > 0n) owed.set(c.currency, (owed.get(c.currency) ?? D.ZERO) + c.outstanding);
    if (c.outstanding > 0n && !c.scheduled) unbooked++;
  }

  const urgency = (c: (typeof cards)[number]): string => {
    if (c.outstanding <= 0n) return `<span class="dim tiny">${t('無餘額')}</span>`;
    if (c.scheduled) return `<span class="pos tiny">${t('已排定 {date}', { date: esc(c.scheduled.date.slice(5)) })}</span>`;
    if (c.daysToDue === null) return `<span class="dim tiny">${t('未設繳款日')}</span>`;
    if (c.daysToDue <= 3) return `<span class="neg"><b>${tn('剩 {n} 天', c.daysToDue)}</b></span>`;
    if (c.daysToDue <= 7) return `<span class="neg tiny">${tn('剩 {n} 天', c.daysToDue)}</span>`;
    return `<span class="dim tiny">${tn('剩 {n} 天', c.daysToDue)}</span>`;
  };

  return `
<h1>${t('信用卡')}</h1>
<p class="sub">${all ? tn('{n} 張（含已停用），依繳款日排序。', cards.length) : tn('{n} 張在用中，依繳款日排序。', cards.length)}
${t('繳款日是從過去兩年的扣款紀錄推出來的，遇週末順延；改成手動設定後就不會再被覆蓋。')}
${all ? `<a href="/cards">${t('只看在用中')}</a>` : `<a href="/cards?all=1">${t('顯示全部')}</a>`}</p>

${saved ? note(t('已存檔。')) : ''}

${error ? note(t('<b>沒有存檔</b>：{error}', { error: esc(error) })) : ''}
${
  unbooked
    ? note(tn('<b>{n} 張卡有未繳餘額但還沒登記繳款</b>。帳單來了之後在「記一筆」記一筆從銀行到卡片的轉帳，這裡就會顯示已排定。', unbooked))
    : ''
}

<div class="hero">
  ${[...owed]
    .map(
      ([cur, v]) =>
        `<div><div class="tile-label">${t('未繳合計 {cur}', { cur: esc(cur) })}</div><div class="tile-num down">${money(v, 0)}</div></div>`,
    )
    .join('')}
  <div><div class="tile-label">${t('已排定繳款')}</div><div class="tile-num pos">${cards.filter((c) => c.scheduled).length}<span class="hero-cur">${t('張')}</span></div></div>
  <div><div class="tile-label">${t('待處理')}</div><div class="tile-num ${unbooked ? 'neg' : ''}">${unbooked}<span class="hero-cur">${t('張')}</span></div></div>
</div>

${table(
  [t('狀態'), t('卡片'), t('未繳本金'), t('下期約'), t('下次繳款日'), t('扣款帳戶'), t('結帳日'), ''],
  cards.map((c) => [
    urgency(c),
    accountLink(c.accountId, c.name) +
      (c.note ? `<br><span class="dim tiny">${esc(c.note)}</span>` : ''),
    c.outstanding > 0n
      ? `<span class="down">${money(c.outstanding, 0)}</span> <span class="dim tiny">${esc(c.currency)}</span>` +
        (c.instalmentOutstanding > 0n
          ? `<br><span class="dim tiny">${t('其中分期 {amount}', { amount: money(c.instalmentOutstanding, 0) })}</span>`
          : '')
      : c.outstanding < 0n
        ? `<span class="up">${t('溢繳 {amount}', { amount: money(-c.outstanding, 0) })}</span>`
        : '<span class="dim">0</span>',
    c.nextPayment === null
      ? '<span class="dim">—</span>'
      : (c.nextPayment <= 0n
          ? '<span class="dim">0</span>'
          : `<b>${money(c.nextPayment, 0)}</b>` +
            (c.instalmentOutstanding > 0n
              ? `<br><span class="dim tiny">${tn('非全額，分期還有 {n} 期', c.instalments.reduce((m, p) => Math.max(m, p.remainingPeriods), 0))}</span>`
              : '')) +
        // Why it is not all that is owed, and what is planned instead of it.
        (c.nextClosing && c.nextClosing <= today && c.nextPayment !== c.outstanding
          ? `<br><span class="dim tiny">${t('{date} 結帳的欠款', { date: esc(c.nextClosing.slice(5)) })}</span>`
          : '') +
        (c.planned > 0n && c.planned !== c.nextPayment
          ? `<br><span class="tiny">${t('<a href="/recurring">週期收支</a>排了 {amount}', { amount: money(c.planned, 0) })}</span>`
          : ''),
    c.nextDue
      ? `<b>${esc(c.nextDue)}</b>` +
        (c.dueDaySource === 'derived' && c.dueConfidence
          ? `<br><span class="dim tiny">${t('推自 {total} 次紀錄，{hits} 次落在 {day} 號', { total: c.dueConfidence.total, hits: c.dueConfidence.hits, day: String(c.dueDay) })}</span>`
          : `<br><span class="dim tiny">${t('手動設定')}</span>`)
      : '<span class="dim">—</span>',
    c.payFrom ? (c.payFromId ? accountLink(c.payFromId, c.payFrom) : esc(c.payFrom)) : '<span class="dim">—</span>',
    c.closingDay ? t('{day} 號', { day: c.closingDay }) : `<span class="dim tiny">${t('未設定')}</span>`,
    `<a href="/import/statement?account=${c.accountId}" class="rowact tiny">${t('匯入帳單')}</a> <a href="/cards/edit?id=${c.accountId}" class="rowact">${rowIcon('settings')}</a>`,
  ]),
  ['', '', 'r', 'r', '', '', '', ''],
)}

${(() => {
  const cs = claimStatus(db);
  if (!cs.items.length) return '';
  if (cs.unmapped.length) return card(t('待報帳'), note(cs.unmapped.map((m) => `<div>${esc(m)}</div>`).join('')));
  const open = cs.items.filter((i) => i.outstanding > 0n);
  // Two months is a typical expense-claim cadence; past that it is genuinely overdue
  // rather than just in flight.
  const late = cs.oldest !== null && cs.oldest.days > 75;
  return card(
    t('待報帳'),
    `<div class="hero" style="margin-bottom:14px">
       <div><div class="tile-label">${t('尚未領到')}</div>
         <div class="tile-num ${cs.outstanding > 0n ? 'down' : 'up'}">${money(cs.outstanding, 0)}<span class="hero-cur">${BASE}</span></div></div>
       <div><div class="tile-label">${t('最舊一筆')}</div>
         <div class="tile-num ${late ? 'neg' : ''}" style="font-size:16px">${
           cs.oldest ? `${esc(cs.oldest.date)}<span class="hero-cur">${tn('{n} 天前', cs.oldest.days)}</span>` : '—'
         }</div></div>
       <div><div class="tile-label">${t('累計可報')}</div><div class="tile-num dim">${money(cs.spent, 0)}</div></div>
       <div><div class="tile-label">${t('累計已領')}</div><div class="tile-num dim">${money(cs.claimed, 0)}</div></div>
     </div>` +
      (cs.unconverted.length
        ? note(t('<b>{list} 沒有匯率</b>，該幣別的支出沒有計入，金額偏低。', { list: cs.unconverted.join(listSep()) }))
        : '') +
      (open.length
        ? table(
            [t('日期'), t('項目'), t('刷哪張'), t('金額'), t('未領')],
            open.map((i) => [
              esc(i.date),
              esc(i.category.split(':').pop() ?? i.category) + (i.comment ? ` <span class="dim tiny">${esc(i.comment)}</span>` : ''),
              esc(i.account),
              `${money(i.amount, 0)} <span class="dim tiny">${esc(i.currency)}</span>`,
              `<span class="down">${money(i.outstanding, 0)}</span>`,
            ]),
            ['', '', '', 'r', 'r'],
          )
        : `<p class="sub">${t('目前沒有未領的款項。')}</p>`) +
      note(
        t('<div>報帳款約每兩個月累積報一次，所以逐月比對一定對不上 — 這裡是<b>用收款由舊到新沖銷支出</b>後剩下的。</div>') +
          (late ? tn('<div class="neg"><b>最舊那筆已經 {n} 天</b>，超過你平常兩個月的節奏了。</div>', cs.oldest!.days) : '') +
          t('<div class="dim tiny">可報範圍：{list}。其餘出差支出都是自己的，不列入。', { list: esc(roleNames(db, 'reimbursable').join(listSep())) }) +
          t('住宿只出現在 2026 年 3–4 月 — 租下長住的房子之前還是出差身分。</div>'),
      ),
    t('機票與（2026 年 4 月前的）住宿，扣掉已入帳的報帳款'),
  );
})()}

${note(
  t('<div><b>結帳日要你自己填</b> — 帳本裡沒有任何東西標示帳單週期的邊界，猜一個數字會讓月底的每一筆消費被分到錯的帳單。填了之後就能算出「這個月已刷多少、會出現在哪期帳單」。</div>') +
    t('<div class="dim tiny">今天 {today}。未繳金額 = 帳戶餘額，刷卡記支出、繳款記銀行→卡片的轉帳。</div>', { today: esc(today) }),
)}

${
  banks.length
    ? ''
    : note(t('找不到現金帳戶，扣款帳戶下拉會是空的。'))
}
`;
}

export function cardEditPage(db: DB, q: URLSearchParams): string {
  const id = Number(q.get('id') ?? 0);
  const error = q.get('error');
  const c = cardStatuses(db, { all: true }).find((x) => x.accountId === id);
  if (!c) return t('<h1>找不到這張卡</h1><p><a href="/cards">回信用卡列表</a></p>');
  const banks = db
    .prepare("SELECT id, name, currency FROM accounts WHERE asset_class = 'cash' AND is_closed = 0 ORDER BY name")
    .all() as Array<{ id: number; name: string; currency: string }>;
  const plans = cardInstalments(db, c.accountId);
  const today2 = ledgerToday();

  return `
<h1>${esc(c.name)}</h1>
<p class="sub">${t('設定結帳日與繳款日。<a href="/import/statement?account={id}">匯入這張卡的帳單並對帳</a> · <a href="/cards">回列表</a>', { id: c.accountId })}</p>
${error ? note(t('<b>沒有存檔</b>：{error}', { error: esc(error) })) : ''}

<section class="card">
<form method="post" action="/cards/save" class="entry">
  <input type="hidden" name="accountId" value="${c.accountId}">
  <div class="entry-grid">
    <label>${t('結帳日')}<input type="text" name="closingDay" inputmode="numeric" placeholder="${esc(t('1–31，例如 5'))}"
      value="${c.closingDay ?? ''}"></label>
    <label>${t('繳款日')}<input type="text" name="dueDay" inputmode="numeric" placeholder="1–31"
      value="${c.dueDay ?? ''}"></label>
    <label>${t('扣款帳戶')}<select name="payFromId"><option value="">${t('（未設定）')}</option>
      ${banks
        .map(
          (b) =>
            `<option value="${b.id}"${b.id === c.payFromId ? ' selected' : ''}>${t('{name}（{cur}）', { name: esc(b.name), cur: esc(b.currency) })}</option>`,
        )
        .join('')}</select></label>
    <label>${t('自動扣繳')}<select name="autopay">
      <option value="1"${c.autopay ? ' selected' : ''}>${t('是')}</option>
      <option value="0"${!c.autopay ? ' selected' : ''}>${t('否 — 要自己去繳')}</option>
    </select></label>
    <label class="span2">${t('備註')}<input type="text" name="note" placeholder="${esc(t('選填'))}" value="${esc(c.note ?? '')}"></label>
  </div>
  <div style="margin-top:16px;display:flex;gap:10px">
    <button type="submit" class="primary">${t('儲存')}</button>
    <a href="/cards"><button type="button">${t('取消')}</button></a>
  </div>
</form>
</section>

${card(
  t('0% 分期'),
  (plans.length
    ? table(
        [t('消費日'), t('原始金額'), t('期數'), t('每期'), t('剩餘'), t('未到期'), t('備註'), ''],
        plans.map((p) => [
          esc(p.purchaseDate),
          money(p.original, 0),
          tn('{n} 期', p.periods),
          p.schedule.map((x) => money(x.amount, 0)).filter((v, i, a) => a.indexOf(v) === i).join(' / '),
          tn('{n} 期', p.remainingPeriods) +
            (p.remainingPeriods
              ? `<br><span class="dim tiny">${t('下期 {date}', { date: esc(p.schedule.find((x) => !x.billed)!.dueDate) })}</span>`
              : ''),
          `<span class="${p.outstanding > 0n ? 'down' : 'dim'}">${money(p.outstanding, 0)}</span>`,
          `<span class="dim tiny">${esc(p.note ?? '')}${p.rate ? ` · ${esc(p.rate)}` : ''}</span>`,
          `<form method="post" action="/cards/instalment/delete" style="display:inline" data-confirm="${esc(t('刪除這個分期方案？'))}">
             <input type="hidden" name="id" value="${p.id}"><input type="hidden" name="accountId" value="${c.accountId}">
             <button type="submit" class="rowact">${rowIcon('delete')}</button></form>`,
        ]),
        ['', 'r', '', 'r', '', 'r', '', ''],
      )
    : `<p class="sub">${t('這張卡目前沒有登記分期方案。')}</p>`) +
    `<form method="post" action="/cards/instalment/save" class="entry" style="margin-top:14px">
       <input type="hidden" name="accountId" value="${c.accountId}">
       <div class="entry-grid">
         <label>${t('消費日')}<input type="date" name="purchaseDate" value="${esc(today2)}" required></label>
         <label>${t('原始金額')}<input type="text" name="original" inputmode="decimal" placeholder="30000" required></label>
         <label>${t('期數')}<input type="text" name="periods" inputmode="numeric" placeholder="3" required></label>
         <label>${t('首期扣款日')}<input type="date" name="firstDueDate" required></label>
         <label>${t('利率')}<input type="text" name="rate" placeholder="0%" value="0%"></label>
         <label class="span2">${t('備註')}<input type="text" name="note" placeholder="${esc(t('例如 筆電 12 期'))}"></label>
       </div>
       <div style="margin-top:12px"><button type="submit" class="primary">${t('新增分期')}</button></div>
     </form>` +
    note(
      t('<div>只存原始金額與期數，<b>每期金額是算出來的</b> — 銀行把餘數放在<b>首期</b>，例如 10,000 分 3 期是 3,334 + 3,333×2。這條規則用台灣發卡行的實際帳單驗證過。</div>') +
        t('<div class="dim tiny">分期不影響帳戶餘額：刷卡當天就記整筆，餘額本來就是未償本金。這裡登記只是為了算出「下期實際要扣多少」。</div>'),
    ),
  t('未繳本金與下期應繳是兩回事 — 有分期的卡不會一次扣光'),
)}

${note(
  c.dueDaySource === 'derived' && c.dueConfidence
    ? t('<div>目前的繳款日 <b>{day} 號</b>是從 {total} 次扣款紀錄推出來的，其中 {hits} 次落在該日前後一天。存檔後會改成手動，之後重新推導不會覆蓋。</div>', {
        day: String(c.dueDay), total: c.dueConfidence.total, hits: c.dueConfidence.hits,
      })
    : t('<div>這張卡的繳款日是手動設定的，不會被自動推導覆蓋。</div>'),
)}
`;
}

/**
 * The report tab: income and expense over any range, by category.
 *
 * Categories are shown as top level with their children indented, because
 * `飲食:餐廳` and `飲食:食材` are worth seeing separately *and* worth seeing
 * summed.
 */
export function reportPage(db: DB, q: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const today = ledgerToday();
  const presetKey = q.get('preset');
  const preset = PRESETS.find((p) => p.key === presetKey);
  const iso = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const range = preset
    ? preset.range(today)
    : { from: iso(q.get('from')) ?? `${today.slice(0, 4)}-01-01`, to: iso(q.get('to')) ?? today };
  const scope = q.get('scope') === 'all' ? 'all' : 'cashflow';
  const showChart = q.get('chart') === '1';
  const showInv = q.get('inv') === '1';
  const r = buildReport(db, { ...range, scope, compare: true });

  const pct = (d: D.Dec) => `${(Number(D.toString(d, 6)) * 100).toFixed(1)}%`;
  const delta = (now: D.Dec, prev: D.Dec | null) => {
    if (prev === null) return '';
    if (prev === D.ZERO) return now === D.ZERO ? '<span class="dim">—</span>' : `<span class="dim tiny">${tc('delta', '新增')}</span>`;
    const d = now - prev;
    const p = (Number(D.toString(D.div(d, prev < 0n ? -prev : prev), 6)) * 100).toFixed(0);
    return `<span class="${d > 0n ? 'neg' : 'pos'} tiny">${d > 0n ? '+' : ''}${p}%</span>`;
  };

  // Every category drills through to the transactions behind it, carrying the
  // range, the type and the scope. The scope matters: the report's default only
  // counts bank, card and cash accounts, so without it the list would show rows
  // the total never included and there would be nothing on screen to say why.
  const drill = (category: string, kind: 'income' | 'expense', label: string, exact = false) =>
    `<a href="${groupHref(category, kind, exact)}">${esc(label)}</a>`;

  // The synthetic labels (（未分類）, a holding's distributions) are keys the drill-down
  // matches on; only what is shown is translated.
  const childLabel = (name: string, top: string) => {
    const holding = distributionHolding(name, invTop);
    return holding === null ? name.slice(top.length + 1) || name : t('配息（{holding}）', { holding });
  };
  const groupTable = (groups: Group[], kind: 'income' | 'expense') =>
    table(
      [t('分類'), t('筆數'), t('金額'), t('占比'), t('比上一期')],
      groups.flatMap((g) => {
        const rows: string[][] = [
          [
            `<b>${drill(g.top, kind, categoryLabel(g.top, invTop))}</b>`,
            String(g.count),
            `<b>${money(g.total)}</b>`,
            pct(g.share),
            delta(g.total, g.previous),
          ],
        ];
        // A single child with the same name as its parent adds no information.
        if (!(g.children.length === 1 && g.children[0]!.name === g.top)) {
          for (const c of g.children)
            rows.push([
              `<span class="dim" style="padding-left:18px">${drill(
                c.name,
                kind,
                childLabel(c.name, g.top),
                true,
              )}</span>`,
              `<span class="dim">${c.count}</span>`,
              money(c.total),
              `<span class="dim">${pct(c.share)}</span>`,
              delta(c.total, c.previous),
            ]);
        }
        return rows;
      }),
      ['', 'r', 'r', 'r', 'r'],
    ) || `<p class="sub">${kind === 'income' ? t('這段期間沒有收入。') : t('這段期間沒有支出。')}</p>`;

  const link = (extra: Record<string, string>) => {
    const p = new URLSearchParams({ scope, ...extra });
    if (showChart && extra.chart === undefined) p.set('chart', '1');
    if (showInv && extra.inv === undefined) p.set('inv', '1');
    // Carry the exclusions and the active preset through every link, or changing
    // the range silently puts 不動產-sized slices back in the ring.
    for (const k of ['into', 'intoKind'] as const) {
      const v = extra[k] ?? q.get(k) ?? '';
      if (v) p.set(k, v);
      else p.delete(k);
    }
    for (const k of ['exi', 'exe'] as const) {
      const v = extra[k] ?? q.get(k) ?? '';
      if (v) p.set(k, v);
      else p.delete(k);
    }
    if (presetKey && extra.preset === undefined) p.set('preset', presetKey);
    if (!extra.preset) {
      p.set('from', range.from);
      p.set('to', range.to);
    }
    return `/report?${p.toString()}`;
  };

  /**
   * Where a category name should take you.
   *
   * 投資收入 is the one that is not a transaction list. Clicking it asks "where did
   * this come from", and the answer is a holding -- 債券票息 and 股票配息 never
   * touch a bank account, so a transaction list shows only the subset that
   * happened to be swept out, which is the inconsistency that started this. The
   * per-holding breakdown is the question, and the card computes it for exactly
   * this period.
   *
   * Shared by the table and the pie legend on purpose: two copies of this drifted
   * within one edit.
   */
  const invTop = distributionTop(db);
  const groupHref = (top: string, kind: 'income' | 'expense', exact = false): string => {
    if (top === invTop && kind === 'income') {
      const p = new URLSearchParams({ scope, inv: '1' });
      if (presetKey) p.set('preset', presetKey);
      else {
        p.set('from', range.from);
        p.set('to', range.to);
      }
      if (showChart) p.set('chart', '1');
      return `/report?${p.toString()}#inv`;
    }
    // A top-level category with real children opens its own breakdown first.
    // Going straight from 汽車 200 萬 to a list of individual receipts skips
    // the question actually being asked -- which part of it is 200 萬 made of.
    // Leaves (`exact`) have nothing below them, so those still go to the rows.
    if (!exact) {
      const g = (kind === 'income' ? r.incomeGroups : r.expenseGroups).find((x) => x.top === top);
      const real = g?.children.filter((c) => c.name !== top) ?? [];
      if (real.length > 1) {
        return link({ into: top, intoKind: kind }) + '#into';
      }
    }
    const p = new URLSearchParams({ category: top, type: kind, from: range.from, to: range.to });
    if (exact) p.set('exact', '1');
    if (scope === 'cashflow') p.set('scope', 'cashflow');
    return `/transactions?${p.toString()}`;
  };

  /**
   * One category opened up: its children as a ring, each linking to the rows.
   *
   * The level the pie was missing. When one category (say 汽車) is half of a
   * year's spending, the only thing the old link could say about it was a long
   * list of receipts.
   */
  const intoCard = (): string => {
    const top = q.get('into') ?? '';
    const kind = q.get('intoKind') === 'income' ? 'income' : 'expense';
    if (!top) return '';
    const g = (kind === 'income' ? r.incomeGroups : r.expenseGroups).find((x) => x.top === top);
    if (!g) return '';
    const kids = [...g.children].filter((c) => c.total !== D.ZERO).sort((a, b) => (b.total > a.total ? 1 : -1));
    const TOP = 7;
    const head = kids.slice(0, TOP);
    const rest = kids.slice(TOP);
    const restTotal = D.sum(rest.map((c) => c.total));
    const short = (n: string) => childLabel(n, top);
    const shareOf = (v: D.Dec) => (g.total === D.ZERO ? '—' : pct(D.div(v, g.total)));
    const rowsHref = (name: string) => {
      const p = new URLSearchParams({ category: name, type: kind, from: range.from, to: range.to, exact: '1' });
      if (scope === 'cashflow') p.set('scope', 'cashflow');
      return `/transactions?${p.toString()}`;
    };
    return card(
      t('{top} 的組成', { top: categoryLabel(top, invTop) }),
      `<div style="display:flex;justify-content:center">${donut(
        [
          ...head.map((c, i) => ({ label: short(c.name), value: num(c.total), slot: i })),
          ...(rest.length ? [{ label: t('其他'), value: num(restTotal), slot: TOP }] : []),
        ],
        { centre: compact(num(g.total)), sub: tn('{cur} · {n} 筆', g.count, { cur: BASE }) },
      )}</div>` +
        legend([
          ...head.map((c, i) => ({
            label: short(c.name),
            detail: `${money(c.total, 0)} · ${shareOf(c.total)}`,
            slot: i,
            href: rowsHref(c.name),
          })),
          ...(rest.length
            ? [{ label: tn('其他 {n} 項', rest.length), detail: `${money(restTotal, 0)} · ${shareOf(restTotal)}`, slot: TOP }]
            : []),
        ]) +
        note(
          tn('<div>這是 <b>{top}</b> 底下的子分類。點圖例看那一項的每一筆；整個 {top} 的所有交易看 <a href="{href}">{n} 筆明細</a>。</div>', g.count, {
            top: esc(categoryLabel(top, invTop)),
            href: (() => {
              const p = new URLSearchParams({ category: top, type: kind, from: range.from, to: range.to });
              if (scope === 'cashflow') p.set('scope', 'cashflow');
              return `/transactions?${p.toString()}`;
            })(),
          }) +
            `<div><a href="${link({ into: '', intoKind: '' })}">${t('← 回到全部分類')}</a></div>`,
        ),
      tn('{from} ~ {to} · {amount} {cur} · {n} 個子分類', kids.length, { from: esc(range.from), to: esc(range.to), amount: money(g.total), cur: BASE }),
      'into',
    );
  };

  /**
   * Category pie, top seven plus a remainder.
   *
   * Seven because the palette has eight slots and 「其他」 needs one: this range
   * has 21 expense categories, and a ring of 21 hues is a colour-matching puzzle,
   * not a chart. The remainder says how many categories it covers so nothing
   * looks hidden, and each named slice links through to its own transactions --
   * the same drill-down as the table, so the two agree by construction.
   */
  const pie = (groups: Group[], kind: 'income' | 'expense', title: string, total: D.Dec) => {
    if (!groups.length) return '';
    const TOP = 7;
    // Excluded *before* the top-7 cut, so dropping 房子's 9.59M of 增貸 promotes
    // the eighth category into view instead of leaving a gap. One dominant line
    // otherwise squeezes everything else into a sliver.
    const param = kind === 'income' ? 'exi' : 'exe';
    const excluded = new Set((q.get(param) ?? '').split(',').filter(Boolean));
    const kept = groups.filter((g) => !excluded.has(g.top));
    const shown = D.sum(kept.map((g) => g.total));
    const exHref = (keys: Set<string>) => {
      const v = [...keys].join(',');
      return link({ ...(v ? { [param]: v } : { [param]: '' }) });
    };
    const head = kept.slice(0, TOP);
    const rest = kept.slice(TOP);
    const restTotal = D.sum(rest.map((g) => g.total));
    const slices = [
      ...head.map((g, i) => ({ label: categoryLabel(g.top, invTop), value: num(g.total), slot: i })),
      ...(rest.length ? [{ label: t('其他'), value: num(restTotal), slot: TOP }] : []),
    ];
    const share = (v: D.Dec) => (shown === D.ZERO ? '—' : pct(D.div(v, shown)));
    return card(
      title,
      `<div style="display:flex;justify-content:center">${donut(slices, {
        centre: compact(num(shown)),
        sub: excluded.size ? t('{cur} 排除後', { cur: BASE }) : t('{cur} 合計', { cur: BASE }),
      })}</div>` +
        legend([
          ...head.map((g, i) => ({
            label: categoryLabel(g.top, invTop),
            detail: `${money(g.total, 0)} · ${share(g.total)}`,
            slot: i,
            href: groupHref(g.top, kind),
          })),
          ...(rest.length
            ? [
                {
                  label: tn('其他 {n} 類', rest.length),
                  detail: `${money(restTotal, 0)} · ${share(restTotal)}`,
                  slot: TOP,
                },
              ]
            : []),
        ]) +
        // The exclude row sits under the legend rather than in it: the legend
        // links to the detail, and a second control on the same line reads as
        // part of that link.
        `<p class="sub" style="margin:10px 0 0;display:flex;flex-wrap:wrap;gap:6px;align-items:baseline">` +
        `<span class="dim tiny">${t('排除：')}</span>` +
        groups
          .slice(0, 10)
          .map((g) => {
            const off = excluded.has(g.top);
            const next = new Set(excluded);
            if (off) next.delete(g.top);
            else next.add(g.top);
            return `<a class="exbtn" data-keep href="${exHref(next)}"${off ? ' style="border-style:dashed"' : ''}>${
              off ? t('＋') : '−'
            } ${esc(categoryLabel(g.top, invTop))}</a>`;
          })
          .join('') +
        (excluded.size ? ` <a href="${exHref(new Set())}" data-keep>${t('全部放回來')}</a>` : '') +
        '</p>',
      tn('前 {n} 大', head.length) +
        (rest.length ? tn(' + 其他 {n} 類', rest.length) : '') +
        (excluded.size
          ? tn(' · 已排除 {n} 類共 {amount}，比例對剩下的 {rest} 重算', excluded.size, { amount: money(total - shown, 0), rest: money(shown, 0) })
          : '') +
        t(' · 點圖例看明細'),
    );
  };

  return `
<h1>${t('報表')}</h1>
<p class="sub">${tn('{from} 到 {to} · 共 {n} 天', Math.round((Date.parse(range.to) - Date.parse(range.from)) / 86400_000) + 1, { from: esc(range.from), to: esc(range.to) })}</p>

<section class="card">
  <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:12px">
    ${PRESETS.map(
      (p) =>
        `<a href="${link({ preset: p.key })}"><button type="button"${
          presetKey === p.key ? ' class="primary"' : ''
        }>${esc(p.label)}</button></a>`,
    ).join('')}
    <span style="flex:1"></span>
    <a href="${link({
      chart: showChart ? '' : '1',
      // Keep whichever preset is active: toggling a chart should not quietly
      // turn 「本月」 into a hand-typed date range that no longer follows the month.
      ...(presetKey ? { preset: presetKey } : {}),
    })}"><button type="button"${
      showChart ? ' class="primary"' : ''
    }>${showChart ? t('收起圓餅圖') : t('圓餅圖')}</button></a>
  </div>
  <form method="get" action="/report" class="entry">
    <input type="hidden" name="chart" value="${showChart ? '1' : ''}">
    <div class="entry-grid">
      <label>${tc('date', '從')}<input type="date" name="from" value="${esc(range.from)}" required></label>
      <label>${t('到')}<input type="date" name="to" value="${esc(range.to)}" required></label>
      <label>${t('範圍')}<select name="scope">
        <option value="cashflow"${scope === 'cashflow' ? ' selected' : ''}>${t('只算現金流（銀行 + 信用卡 + 現金）')}</option>
        <option value="all"${scope === 'all' ? ' selected' : ''}>${t('所有帳戶（含投資帳戶）')}</option>
      </select></label>
      <label>&nbsp;<button type="submit" class="primary">${t('查詢')}</button></label>
    </div>
  </form>
</section>

${
  r.unconverted.length
    ? note(t('<b>這些數字不完整</b>：找不到 {list} 的匯率，該幣別的交易以 0 計入。', { list: r.unconverted.join(listSep()) }))
    : ''
}

${
  scope === 'all'
    ? note(
        t('<div><b>「所有帳戶」會把投資帳戶裡的買賣算成收支。</b>在帳本裡買一檔股票是兩筆：銀行轉入現金，再在帳戶內用支出換成股票 ——所以帳戶內的買進是支出、賣出是收入，毛額進到下面的收支表裡。那是同一批股票換手，不是家庭的收入或花費。</div>') +
          t('<div>要看投資賺賠多少，用上面的「投資損益（已實現）」；要看家庭收支，用預設的「只算現金流」。</div>'),
      )
    : ''
}

<section class="card"><div class="hero">
  <div><div class="tile-label">${t('收入')}</div><div class="tile-num up">${money(r.income)}<span class="hero-cur">${BASE}</span></div></div>
  <div><div class="tile-label">${tc('row', '支出')}</div><div class="tile-num">${money(r.expense)}<span class="hero-cur">${BASE}</span></div></div>
  <div><div class="tile-label">${t('淨額')}</div><div class="tile-num ${r.net >= 0n ? 'up' : 'down'}">${money(r.net)}<span class="hero-cur">${BASE}</span></div></div>
  ${
    r.compare
      ? `<div><div class="tile-label">${t('上一期淨額')}</div><div class="tile-num dim">${money(
          r.compare.income - r.compare.expense,
        )}<span class="hero-cur">${esc(r.compare.from.slice(2))} ~ ${esc(r.compare.to.slice(2))}</span></div></div>`
      : ''
  }
</div></section>

${/* Directly under the 收入 / 支出 / 淨額 tiles: the rings are the picture of
      those three numbers, and the breakdown of a slice sits with them. Anything
      further down is a different question. */ ''}
${
  showChart
    ? `<div class="grid g2">${pie(r.incomeGroups, 'income', t('收入占比'), r.income)}${pie(
        r.expenseGroups,
        'expense',
        t('支出占比'),
        r.expense,
      )}</div>`
    : ''
}

${/* Under the two rings, not above them: you got here by clicking one of their
      slices, and pushing them off-screen loses the thing being broken down. */ ''}
${intoCard()}

${(() => {
  // Neither scope answers "what did the investments make me". `cashflow` sees
  // only the distributions that reached a bank; `all` adds the gross buys and
  // sells inside investment accounts, which is the same shares changing hands.
  // The answer is realised gain plus distributions, stated separately so it is
  // never quietly added to a figure that already contains part of it.
  const inv = investmentResult(db, range.from, range.to);
  // From the pension statements on file, not a figure typed into the page; with
  // no statement there is no number to show (null, not 0).
  const pv = pensionValues(db);
  const pensionEarnings = pv.length ? D.sum(pv.map((v) => v.earnings)) : null;
  if (inv.total === D.ZERO && !inv.unconverted.length) return '';
  const row = (label: string, v: D.Dec, hint: string, href?: string) => [
    esc(label),
    href ? `<a href="${href}" class="${signClass(v)}">${money(v)}</a>` : `<span class="${signClass(v)}">${money(v)}</span>`,
    `<span class="dim tiny">${hint}</span>`,
  ];
  const rangeQ = new URLSearchParams({ from: range.from, to: range.to }).toString();
  // The two summary figures go to different places, because only one of them is
  // the sum of a set of rows. 配息 is: the transaction list totals to exactly the
  // figure clicked. 已實現 is not -- it is proceeds minus cost, and a list of
  // sales would add up to the proceeds and contradict the number above it. That
  // one goes to the per-holding breakdown, where each line's own disposals are a
  // click further in.
  const investHref = link({ inv: '1' }) + '#inv';
  const CLASS_LABEL: Record<string, string> = {
    equity: t('股票'),
    fund: t('基金'),
    bond: t('債券'),
    structured: t('結構型'),
    insurance: t('保險'),
    pension: t('退休金'),
    rosca: t('互助會'),
  };
  return card(
    t('投資的貢獻'),
    table(
      ['', t('金額 {cur}', { cur: BASE }), ''],
      [
        row(
          t('已實現損益'),
          inv.realised,
          t('賣掉或平倉時結算掉的價差。點進去是逐檔明細 —— 賣出清單加起來是價金不是損益，所以不連到交易列表'),
          investHref,
        ),
        row(
          t('配息與票息'),
          inv.distributions,
          tn('這段期間收到的，不分發到哪個帳戶。<a href="{href}">看全部 {n} 筆</a>', inv.lines.reduce((n, l) => n + l.payments, 0), { href: `/transactions?dist=all&${rangeQ}` }),
          `/transactions?dist=all&${rangeQ}`,
        ),
        row(t('合計'), inv.total, t('投資這段期間真正的貢獻'), investHref),
      ],
      ['', 'r', ''],
    ) +
      (inv.unconverted.length
        ? note(t('<b>不完整</b>：{list} 沒有匯率，該幣別的損益與配息沒有計入上表。', { list: inv.unconverted.map(esc).join(listSep()) }))
        : '') +
      note(
        t('<div><b>「已實現損益」是 {realised}，不是 {total}。</b>合計那一列還含 {dist} 的配息 —— 兩者性質不同，所以分開列。</div>', {
          realised: money(inv.realised), total: money(inv.total), dist: money(inv.distributions),
        }) +
          t('<div><b>不要直接加到上面的「收入」。</b>其中 {bank} 是配息匯進銀行，已經算在收入裡了；剩下的 <b>{rest}</b> 沒有出現在收支表上 —— 賣股的價差留在投資帳戶裡，帳戶內的配息也沒有出金。</div>', {
            bank: money(inv.paidToBank), rest: money(inv.notInReport),
          }) +
          (() => {
            // The 收支表's 投資收入 is a different rule -- it groups by the user's own
            // category tree and only sees what reached a spendable account. Both
            // numbers are defensible; showing them side by side without the
            // arithmetic between them is not.
            const g = r.incomeGroups.find((x) => x.top === invTop);
            if (!g) return '';
            const other = g.total - inv.paidToBank;
            return (
              t('<div><b>跟上面收支表的「投資收入」{amount} 是兩條規則</b>，差額對得出來：</div>', { amount: money(g.total) }) +
              `<div class="dim tiny" style="font-variant-numeric:tabular-nums">` +
              `${money(inv.paidToBank).padStart(11)}${t('　真的是配息，而且匯進了銀行 → 兩邊都算<br>')}` +
              `${t('＋')}${money(other).padStart(10)}${t('　銀行存款利息、信用卡回饋、折讓款 —— 你把它們歸在「投資收入」底下，但不是投資配息<br>')}` +
              `${t('＝')}${money(g.total).padStart(10)}${t('　收支表的「投資收入」<br><br>')}` +
              `${money(inv.distributions - inv.paidToBank).padStart(11)}` +
              t('　債券票息、結構型配息、保單增值、股票配息 —— 記在投資帳戶上，收支表看不到') +
              `</div>` +
              t('<div><b>所以收支表那一格既多算也少算。</b>它答的是「分類填在投資收入底下、而且進到可動用帳戶的錢有多少」，不是「投資配息有多少」。後者看這張卡片，它跟 <a href="/income">配息頁</a> 用同一條規則、同一個匯率基礎。</div>')
            );
          })() +
          t('<div><b>勞退不在這裡。</b>它的收益{now}只有勞保局的對帳單知道，而且退休前不會發出來 —— 那不是已實現、也不是配息，所以不混進來。看 <a href="/accounts">勞退兩個帳戶</a> 或 <code>npm run pension</code>。</div>', {
            now: pensionEarnings === null ? '' : t('（目前 {amount}）', { amount: money(pensionEarnings) }),
          }) +
          `<div><a href="${link({ inv: showInv ? '' : '1' })}">${
            showInv ? t('收起逐筆明細') : tn('逐筆明細（{n} 個部位）', inv.lines.length)
          }</a></div>`,
      ) +
      (showInv
        ? table(
            [t('部位'), t('類別'), t('已實現'), t('配息'), t('小計'), t('占比'), t('幣')],
            inv.lines.map((l) => [
              accountLink(l.accountId, l.account),
              `<span class="dim tiny">${esc(CLASS_LABEL[l.assetClass] ?? l.assetClass)}</span>`,
              // Both figures drill to the rows behind them, filtered to this
              // holding and this period.
              l.realised === D.ZERO
                ? '<span class="dim">—</span>'
                : l.disposals > 0
                  ? `<a href="/transactions?${new URLSearchParams({
                      sells: String(l.accountId),
                      from: range.from,
                      to: range.to,
                    }).toString()}" class="${signClass(l.realised)}">${money(l.realised)}</a>`
                  : `<span class="${signClass(l.realised)}" title="${esc(t('這一期沒有賣出或贖回，變動來自平均成本重算，沒有交易可以點進去'))}">${money(
                      l.realised,
                    )}</span>`,
              l.distributions !== D.ZERO
                ? `<a href="/transactions?${new URLSearchParams({
                    dist: String(l.accountId),
                    from: range.from,
                    to: range.to,
                  }).toString()}" class="up">${money(l.distributions)} <span class="dim tiny">${tn('{n} 筆', l.payments)}</span></a>`
                : '<span class="dim">—</span>',
              `<span class="${signClass(l.amount)}">${money(l.amount)}</span>`,
              inv.total === D.ZERO ? '—' : `<span class="dim">${pct(D.div(l.amount, inv.total))}</span>`,
              `<span class="dim tiny">${esc(l.currency)}</span>`,
            ]),
            ['', '', 'r', 'r', 'r', 'r', ''],
            true,
            [
              t('<b>合計</b>'),
              '',
              `<b>${money(inv.realised)}</b>`,
              `<b>${money(inv.distributions)}</b>`,
              `<b>${money(inv.total)}</b>`,
              inv.total === D.ZERO ? '—' : '100.0%',
              `<span class="dim tiny">${BASE}</span>`,
            ],
          ) +
          note(
            t('<div><b>整張表都換算成 {cur}</b>，每一筆按它自己的日期換算 —— 跟上面收支表用的是同一個匯率基礎，所以同一筆配息兩邊數字一樣。「幣」欄只是告訴你原本是什麼幣別。</div>', { cur: BASE }) +
              t('<div>「已實現」用投資組合頁同一本平均成本帳，以 {date} 的匯率換算，而不是每筆賣出當天的匯率 —— 非{base}部位的已實現損益因此帶一點匯率口徑差。</div>', { date: esc(inv.rateDate), base: baseName(BASE) }),
          )
        : ''),
    `${esc(range.from)} ~ ${esc(range.to)}`,
    'inv',
  );
})()}

${
  r.monthly.length > 1
    ? card(
        t('逐月'),
        bars(
          r.monthly.flatMap((m) => [
            { label: t('{month} 收', { month: m.month }), value: num(m.income), slot: 0 },
            { label: t('{month} 支', { month: m.month }), value: num(m.expense), slot: 3 },
          ]),
        ),
        tn('{n} 個月 · 收支各一列', r.monthly.length),
        undefined,
        // 「全部」 can be hundreds of months, two bars each -- long enough to bury everything
        // below it. Short ranges are the reason to open this card at all, so a
        // year or less stays expanded.
        r.monthly.length > 12,
      )
    : ''
}

${card(t('收入'), groupTable(r.incomeGroups, 'income'), `${money(r.income)} ${BASE}`)}
${card(tc('row', '支出'), groupTable(r.expenseGroups, 'expense'), `${money(r.expense)} ${BASE}`)}

${
  r.payees.length
    ? card(
        t('支出對象'),
        table(
          [t('收付款人'), t('筆數'), t('金額')],
          r.payees.map((p) => [esc(p.name), String(p.count), money(p.total)]),
          ['', 'r', 'r'],
        ),
        t('前 20 名 · 只計有填收付款人的交易'),
      )
    : ''
}

${note(
  t('<div><b>「只算現金流」是預設，也是唯一能相加的口徑。</b>投資帳戶把賣股價金記成收入、買股記成支出 —— 算進來的話，某個月賣掉一檔股票的價金就會變成當月收入，總額就沒有意義了。要看全部帳戶的異動可以切換。</div>') +
    t('<div>每筆交易用<b>它自己那天的匯率</b>換算，不是今天的匯率。否則匯率一動，七年前的港幣支出就會跟著被改寫。</div>') +
    t('<div class="dim tiny">轉帳一律不列入 —— 錢在自己帳戶之間搬不是收入也不是支出。「比上一期」比的是緊接在前、長度相同的區間。</div>'),
)}
`;
}


/**
 * Whole-book checks. The shape is Ghostfolio's X-ray -- a ratio, a threshold and
 * the actual number in the sentence -- because that is an assertion you can
 * check, not a score you have to believe. Every finding shows its own working,
 * the same way `verify` prints both sides of every comparison rather than a
 * pass count.
 *
 * There is no total and no grade on purpose. A single number would invite
 * reading it as "how am I doing", and none of these rules is measuring that.
 */
export function xrayPage(db: DB): string {
  const BASE = baseCurrency(db);
  const findings = xray(db);
  const mark: Record<Finding['verdict'], string> = { ok: '', flag: '⚠ ', unknown: t('？') };
  const flagged = findings.filter((f) => f.verdict !== 'ok');

  const bar = (share: D.Dec, on: boolean): string => {
    // Clamped, because a bank can sit at 200%+ of the deposit-insurance limit and a bar
    // that runs off the row says less than one that is simply full.
    const w = Math.max(0, Math.min(100, Number(D.toString(D.mul(share, D.parse('100')), 4))));
    return (
      `<span class="xbar"><span class="xbarfill${on ? ' on' : ''}" style="width:${w.toFixed(1)}%"></span></span>`
    );
  };

  return `<h1>${t('體檢')}</h1>
<p class="sub">${t(`整本帳加總之後才問得出來的問題。每一條都印出算法、實際數字和門檻 ——
門檻是用來畫重點的，不是評分。`)}${
    flagged.length ? tn('目前 <b>{n}</b> 條要看一下。', flagged.length) : t('目前沒有一條越線。')
  }</p>

${findings
  .map((f) =>
    card(
      mark[f.verdict] + f.title,
      table(
        ['', t('金額 {cur}', { cur: BASE }), t('占比'), ''],
        f.slices.map((s) => [
          (s.flagged ? '<b class="neg">' : '') + esc(s.label) + (s.flagged ? '</b>' : ''),
          s.base === D.ZERO ? '<span class="dim">—</span>' : money(s.base),
          s.share === D.ZERO
            ? '<span class="dim">—</span>'
            : `${D.format(D.mul(s.share, D.parse('100')), 1)}%`,
          (s.share === D.ZERO ? '' : bar(s.share, s.flagged)) +
            (s.note ? ` <span class="dim tiny">${esc(s.note)}</span>` : ''),
        ]),
        ['', 'r', 'r', ''],
      ) +
        note(
          t('<div><b>怎麼算的</b>：{how}</div>', { how: esc(f.how) }) +
          (f.caveat ? `<div class="dim">${esc(f.caveat)}</div>` : ''),
        ),
      `${f.headline}${f.threshold ? ` · ${f.threshold}` : ''}`,
    ),
  )
  .join('')}`;
}


/**
 * Global search.
 *
 * Grouped rather than merged: an account and a transaction that share a word are
 * different answers, and ranking them against each other would invent a relevance
 * that does not exist. Each group says how many it found and links to the full
 * list where one exists, so a truncated group never reads as the whole answer.
 */
export function searchPage(db: DB, q: URLSearchParams): string {
  const query = (q.get('q') ?? '').trim();
  const groups = query ? search(db, query) : [];
  const found = groups.reduce((n, g) => n + g.total, 0);

  const box =
    `<form method="get" action="/search" class="filters" style="margin-bottom:16px">` +
    `<input type="search" name="q" value="${esc(query)}" autofocus placeholder="${esc(t('備註、帳戶、標的、分類、收付款人、金額、日期'))}" ` +
    `style="flex:1;min-width:260px">` +
    `<button type="submit" class="primary">${t('搜尋')}</button></form>`;

  if (!query)
    return `<h1>${t('搜尋')}</h1>
<p class="sub">${t('整本帳一起找 · 金額直接打數字（315）· 月份打 2026-08 · 也找得到轉帳的另一邊')}</p>
${box}`;

  if (!found)
    return `<h1>${t('搜尋')}</h1>
<p class="sub">${t('「{q}」沒有找到任何東西', { q: esc(query) })}</p>
${box}
${note(
  t('找不到的時候可以試：金額不要加逗號（<b>1006</b> 而不是 1,006）· 日期用 <b>2026-08</b> 這種前綴 · 部分字也可以（<b>壽司</b> 會找到「壽司郎」）'),
)}`;

  return `<h1>${t('搜尋')}</h1>
<p class="sub">${tn('「{q}」找到 {n} 筆', found, { q: esc(query) })}</p>
${box}
${groups
  .map((g) =>
    card(
      g.label,
      table(
        ['', '', t('金額')],
        g.hits.map((h) => [
          `<a href="${esc(h.href)}">${esc(h.title)}</a>`,
          `<span class="dim tiny">${esc(h.detail)}</span>`,
          h.amount
            ? `<span class="${h.sign === null || h.sign === 0 ? '' : h.sign > 0 ? 'up' : 'down'}">${esc(h.amount)}</span>`
            : '',
        ]),
        ['', '', 'r'],
        true,
      ) + (g.moreHref ? `<p class="sub" style="margin:10px 0 0"><a href="${esc(g.moreHref)}">${tn('看全部 {n} 筆', g.total)}</a></p>` : ''),
      tn('{n} 筆', g.total) + (g.hits.length < g.total ? t('，列出前 {n}', { n: g.hits.length }) : ''),
    ),
  )
  .join('')}`;
}
