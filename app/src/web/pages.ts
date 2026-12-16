/**
 * Page renderers. Each takes the open database and returns a body fragment;
 * the shell in layout.ts wraps it.
 *
 * Every figure comes from the same modules the CLI uses, so a chart and its
 * table can never drift apart.
 */
import type { DB } from '../db.js';
import { dividendTotal, pendingActions } from '../actions.js';
import * as D from '../decimal.js';
import { computeAllocation } from '../allocation.js';
import { isDate } from '../edits.js';
import { bondViews } from '../bonds.js';
import { dueCoupons, listCouponSkips, type DueCoupon } from '../coupons.js';
import { postedGroups, type PostedGroup } from '../entry.js';
import { netWorthCurve, type CurvePoint } from '../curve.js';
import { dividendCalendar, payLags, type CalendarRow } from '../dividends.js';
import { policyPerformance } from '../insurance.js';
import { forecastByMonth, incomeForecast, incomeHistory, sumBase, unconvertedCurrencies } from '../income.js';
import { allLoans, outstanding, paymentsMade, rateAt, schedule } from '../loans.js';
import { bondsWithoutTerms, loansIntro } from './config-pages.js';
import { isH10 } from '../h10.js';
import { fxDetail, fxTable, netWorthFrom } from '../networth.js';
import { baseCurrency, baseName } from '../base-currency.js';
import { positionPerformance, type PositionPerformance } from '../performance.js';
import { bars, compact, donut, donutGeometry, esc, legend, lineChart, stackedColumns } from './charts.js';
import { accountLink, card, clip, note, signClass, rowIcon } from './layout.js';
import { changeCard } from './change.js';
import { disabledNeeds, disabledReason, needSummary, sourceEnabled, ENV_VAR } from '../sources.js';
import { amountDrifts, possibleDuplicates } from '../anomalies.js';
import { healthCard } from './health-page.js';
import { ledgerHealth } from '../health.js';
import { DISTRIBUTION_ROLES, isMapped, postingCategory, unmappedHtml, unmappedMessage, type Role } from '../roles.js';
import { N_, jsMessages, listSep, t, tc, tn } from '../i18n/index.js';

const pct = (d: D.Dec | null, dp = 1): string =>
  d === null ? '—' : (Number(D.toString(d, 6)) * 100).toFixed(dp) + '%';
const money = (d: D.Dec, dp = 0): string => D.format(d, dp);
const num = (d: D.Dec) => Number(D.toString(d, 4));

function tile(label: string, value: string, cls = '', href?: string): string {
  const inner = `<div class="tile-label">${esc(label)}</div><div class="tile-num ${cls}">${esc(value)}</div>`;
  return href ? `<div><a class="tile-link" href="${esc(href)}">${inner}</a></div>` : `<div>${inner}</div>`;
}

/**
 * `rawHead` skips escaping so a header can be a sort link. Cells are already
 * trusted HTML everywhere in this file; headers were the one place that was not.
 */
function table(
  head: string[],
  rows: string[][],
  aligns: string[] = [],
  rawHead = false,
  // A totals row belongs in `<tfoot>`, not as a last `<tbody>` row: the in-page
  // sort script reorders `tbody` children, so a total sitting there would get
  // sorted along with the data and wander into the middle of the table.
  foot?: string[],
): string {
  return (
    '<div class="wrap"><table><thead><tr>' +
    head.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${rawHead ? h : esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows
      .map(
        (r) =>
          '<tr>' + r.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr>',
      )
      .join('') +
    '</tbody>' +
    (foot
      ? '<tfoot><tr>' +
        foot.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') +
        '</tr></tfoot>'
      : '') +
    '</table></div>'
  );
}

/* ------------------------------------------------------------------ 總覽 */

const ALLOC_JS = [N_('點走勢圖可以固定在這個月'), N_('已固定在這個月，點走勢圖放開'), N_('已固定在這個月')];

export function dashboard(db: DB, q?: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const nw = netWorthFrom(db);
  const alloc = computeAllocation(db);
  const pts = netWorthCurve(db);
  const last = pts[pts.length - 1];
  const ago = (months: number): CurvePoint | undefined => pts[pts.length - 1 - months];
  const delta = (m: number): string => {
    const then = ago(m);
    if (!then || !last) return '—';
    const d = last.total - then.total;
    const p = then.total !== 0n ? ` (${pct(D.div(d, then.total < 0n ? -then.total : then.total))})` : '';
    return `${d > 0n ? '+' : ''}${money(d)}${p}`;
  };

  const classSlots = new Map(alloc.byClass.map((c, i) => [c.key, i]));
  const allClasses = alloc.byClass.filter((c) => c.base > 0n);
  // Positive balances inside a class that nets negative. An overpaid credit card
  // is money the bank owes you, so netWorthFrom counts it in 總資產 -- but 信用卡
  // is a liability overall and never gets a slice of its own. Without a line for
  // it the legend's amounts summed a few thousand short of the 總資產 printed
  // right under them.
  const shownKeys = new Set(allClasses.map((c) => c.key));
  const strayRows = new Map<string, D.Dec>();
  for (const p of nw.positions)
    if (p.base > 0n && !shownKeys.has(p.assetClass))
      strayRows.set(p.assetClass, (strayRows.get(p.assetClass) ?? D.ZERO) + p.base);
  // Excluding a slice and re-basing the rest.
  //
  // 不動產 can be a large share of the balance sheet and it is not going anywhere --
  // with it in the ring every other slice is squeezed into what is left, and
  // the question 「剩下這些可動用的要怎麼調整」 has no picture. URL state, so the
  // view is shareable and survives a reload, and no JavaScript.
  const excluded = new Set((q?.get('ex') ?? '').split(',').filter(Boolean));
  const assetClasses = allClasses.filter((c) => !excluded.has(c.key));
  const shownTotal = D.sum(assetClasses.map((c) => c.base));
  const exLink = (keys: Set<string>) => {
    const v = [...keys].join(',');
    return v ? `/?ex=${encodeURIComponent(v)}` : '/';
  };
  // The ring at each month-end of 淨值走勢, for app.js to show while the
  // pointer is over that month. Rounded here so a past month reads exactly
  // like today; the browser only swaps text and redraws the arcs. Classes held
  // in the past but not now get legend rows of their own, hidden until a month
  // that has them. The last entry is today's curve point, which the page itself
  // already shows (the check compares the two). Built whenever there is a chart,
  // even with nothing to show today: money spent down to zero, or today's only
  // class excluded, still has a past worth pointing at.
  const hist = (() => {
    if (pts.length < 2) return null;
    const keys = allClasses.map((c) => c.key);
    for (const p of pts) for (const [k, v] of p.byClass) if (v > 0n && !keys.includes(k)) keys.push(k);
    const names = new Map(
      (db.prepare('SELECT code, name FROM asset_classes').all() as Array<{ code: string; name: string }>).map((c) => [c.code, c.name]),
    );
    let spare = alloc.byClass.length;
    const rows = keys.map((k) => ({
      key: k,
      label: alloc.byClass.find((c) => c.key === k)?.label ?? names.get(k) ?? k,
      slot: classSlots.get(k) ?? spare++,
      now: shownKeys.has(k),
    }));
    const months = pts.map((p) => {
      const vals = keys.map((k) => {
        const v = p.byClass.get(k) ?? D.ZERO;
        return v > 0n ? v : D.ZERO;
      });
      const total = D.sum(vals.filter((_, j) => !excluded.has(keys[j]!)));
      const month = p.date.slice(0, 7);
      const flags = [
        p.unpriced ? tn('{n} 個部位當月沒有報價，沒有算進去', p.unpriced) : '',
        p.estimated ? tn('{n} 個部位用最早的報價往回推估', p.estimated) : '',
        p.unconverted ? tn('{n} 個部位當月沒有匯率，沒有算進去', p.unconverted) : '',
      ].filter(Boolean);
      return [
        month,
        compact(num(total)),
        t('{month} 月底', { month }),
        excluded.size
          ? t('剩下 {amount} {base}', { amount: money(total, 0), base: BASE })
          : t('{amount} {base} 總資產', { amount: money(p.assets, 0), base: BASE }),
        // Numbers rather than formatted text: a ledger kept for many years is
        // hundreds of months of ten classes, and quoted strings doubled the page. Rounded here the way
        // money() and pct() round, so app.js only adds the commas and the %.
        // Amount null: nothing in that class that month. A held 0.40 is 0, and
        // its row still shows, as it does today. The ring is drawn from the
        // shares (null: excluded), which are taken from the exact values --
        // whole units would draw 1.49 and 0.51 as halves.
        vals.map((v) => (v > 0n ? Number(D.toString(v, 0)) : null)),
        vals.map((v, j) => (excluded.has(keys[j]!) ? null : v > 0n ? Number(pct(D.div(v, total)).slice(0, -1)) : 0)),
        flags.join(' · '),
        // The legend's links carry this, so a held month opens /class as of then.
        p.date,
      ];
    });
    const g = donutGeometry();
    return { rows, data: { g: [g.size, g.rr, g.stroke], s: rows.map((r) => r.slot), m: months } };
  })();
  const income = forecastByMonth(incomeForecast(db, 12));
  const incomeMissing = [...new Set(income.flatMap((m) => m.unconverted))];
  const income12 = D.sum(income.map((m) => m.total));
  const contracted12 = D.sum(income.map((m) => m.contracted));

  const stale = nw.positions.filter((p) => !p.priced);
  const oldest = nw.positions
    .filter((p) => p.staleDate && p.holdings !== D.ZERO)
    .sort((a, b) => (a.staleDate! < b.staleDate! ? -1 : 1))[0];
  const twd = alloc.byCurrency.find((c) => c.currency === BASE);
  const foreignNet = alloc.netWorth - (twd?.net ?? D.ZERO);

  // Unofficial sources are opt-in. Whatever they would have priced is shown as
  // stale or unpriced with this reason, never as a zero.
  const needs = disabledNeeds(db);
  const fxOff = needs.find((n) => n.currencies.length);

  // A number that silently omits every foreign holding is worse than no number.
  const broken =
    nw.unconverted.length > 0
      ? note(
          `<div><b>${t('這個數字不完整，先不要相信它')}</b></div>` +
            `<div>${tn('找不到 {currencies} 的匯率，共 {n} 個帳戶無法換算成 {base}，目前一律以 0 計入。', nw.unconverted.reduce((a, u) => a + u.accounts, 0), { currencies: nw.unconverted.map((u) => esc(u.currency)).join(listSep()), base: BASE })}</div>` +
            (fxOff
              ? `<div>${t('匯率來源 {source} 未啟用（非官方來源，預設關閉）。設定 <code>{env}=yahoo</code> 後執行 <code>npm run refresh</code>，即可補上匯率。', { source: esc(fxOff.label), env: ENV_VAR })}</div>`
              : `<div>${t('按「更新」或執行 <code>npm run refresh</code>（官方的聯準會 H.10 匯率，預設啟用）補上匯率後即可恢復；<code>npm run backfill</code> 補歷史匯率。')}</div>`),
        )
      : '';

  const alerts: string[] = [];
  if (alloc.concentration.top1 > D.parse('0.10')) {
    const top = alloc.exposures[0];
    alerts.push(
      t('<b>{name}</b> 占總資產 {pct}，是最大的單一曝險。', { name: esc(top?.label ?? ''), pct: pct(top?.share ?? D.ZERO) }),
    );
  }
  if (foreignNet !== D.ZERO && alloc.netWorth !== D.ZERO) {
    alerts.push(
      t('外幣淨曝險 <b>{amount} {base}</b>，是淨資產的 {pct}：{baseName}升值 10% 淨資產約減少 <b>{loss}</b>。', {
        amount: money(foreignNet),
        base: BASE,
        pct: pct(D.div(foreignNet, alloc.netWorth), 0),
        baseName: baseName(BASE),
        loss: money(D.div(foreignNet, D.parse('10'))),
      }),
    );
  }
  if (stale.length) alerts.push(tn('{n} 個部位沒有可用報價：{names}', stale.length, { names: esc(stale.map((p) => p.account).join(listSep())) }));
  for (const n of needs)
    alerts.push(
      t('<b>價格來源未啟用</b>：{source}（{what}）是非官方來源，預設關閉；這些價格停在最後一次取得的日期。設定 <code>{env}={code}</code> 可啟用。', {
        source: esc(n.label),
        what: esc(needSummary(n)),
        env: ENV_VAR,
        code: esc(n.source),
      }),
    );
  if (oldest?.staleDate) alerts.push(t('最舊的報價停在 <b>{date}</b>（{account}）。', { date: esc(oldest.staleDate), account: esc(oldest.account) }));
  {
    // A rate's date matters as much as a price's. H.10 (the default FX source)
    // is published weekly for the week before, so its newest rate is normally
    // 4-10 days old; say so rather than let it pass as today's.
    const info = fxDetail(db);
    const held = new Set(nw.positions.filter((p) => p.native !== D.ZERO).map((p) => p.currency));
    const cutoff = new Date(Date.now() - 3 * 86400_000).toISOString().slice(0, 10);
    const old = [...held]
      .filter((c) => c !== BASE)
      .map((c) => ({ c, r: info.get(c) }))
      .filter((x) => x.r && x.r.date < cutoff)
      .sort((a, b) => (a.r!.date < b.r!.date ? -1 : 1));
    if (old.length) {
      const h10 = old.some((x) => isH10(x.r!.source));
      alerts.push(
        t('匯率日期：{list}', { list: old.map((x) => `${esc(x.c)} <b>${esc(x.r!.date)}</b>`).join(listSep()) }) +
          (h10 ? t('（聯準會 H.10 每週公布上一週的匯率，通常晚 4–10 天）。') : t('。')),
      );
    }
  }

  /**
   * What needs a decision, at the top of the page the user opens first.
   *
   * Nothing in this app posts by itself, which is right -- but a confirmation
   * only works if the thing to confirm is somewhere you look. These three lived
   * on three different pages: a cash account about to go negative, a bill that
   * came due, a dividend that has gone ex and not landed. Every rule stays where
   * it was; this only gathers and links.
   *
   * It renders nothing when there is nothing. A permanent「一切正常」panel is a
   * thing you learn to skip, and then you skip it on the day it is not.
   */
  const actionCard = (() => {
    const act = pendingActions(db);
    const drifts = amountDrifts(db);
    const dups = possibleDuplicates(db);
    if (act.empty && !drifts.length && !dups.length) return '';
    const urgent = act.shortfalls.some((s) => s.days <= 2);
    const line = (href: string, body: string, flag = false) =>
      `<li${flag ? ' class="urgent"' : ''}><a href="${href}">${body}</a></li>`;
    const items = [
      ...drifts.map((d) =>
        line(
          '/anomalies',
          t('<b>{name}</b> 金額變了：{before} → <b>{after}</b>', { name: clip(d.bill.comment ?? d.bill.target, 11), before: money(d.template, 2), after: money(d.last, 2) }) +
            `<br><span class="dim tiny">${t('{date} 入帳', { date: esc(d.lastDate) })}${d.perUnit ? t('，每單位 {before} → {after}', { before: D.toString(d.perUnit.before, 4), after: D.toString(d.perUnit.after, 4) }) : ''}${t(' —— 週期收支和配息預測還是舊金額')}</span>`,
        ),
      ),
      ...(dups.length
        ? [
            line(
              '/anomalies',
              `<b>${tn('{n} 組可能重複記帳', dups.length)}</b>` +
                `<br><span class="dim tiny">${dups
                  .slice(0, 3)
                  .map((d) => `${esc(d.account)} ${money(d.amount)} ${clip(d.comment, 6)}`)
                  .join(listSep())}${dups.length > 3 ? t(' 等') : ''}</span>`,
            ),
          ]
        : []),
      ...act.shortfalls.map((s) => {
        const when =
          s.days <= 0
            ? `<b class="neg">${t('就是今天')}</b>`
            : s.days <= 2
              ? `<b class="neg">${tn('剩 {n} 天', s.days)}</b>`
              : tn('{n} 天內', s.days);
        return line(
          `/accounts#short`,
          t('<b>{account}</b> {date} 前要補 <b>{amount}</b> {currency}', { account: esc(s.account), date: esc(s.date.slice(5)), amount: money(s.short), currency: esc(s.currency) }) +
            t('　') + when +
            `<br><span class="dim tiny">${t('那天要扣「{what}」{amount}，帳上只有 {balance}', { what: esc(s.trigger), amount: money(-s.triggerAmount), balance: money(s.before) })}` +
            // A later, bigger hole is a different deadline. Saying its number
            // next to the first date would ask for money weeks early.
            (s.worse ? `${t('　·　')}${t('{date} 前還要再補 {amount}', { date: esc(s.worse.date.slice(5)), amount: money(s.worse.extra) })}` : '') +
            `</span>`,
          s.days <= 2,
        );
      }),
      // A debit the walk could not convert is not a debit of zero: the account's
      // forecast is incomplete, and that is said rather than left out.
      ...act.gaps.map((g) =>
        line(
          `/cards`,
          t('<b>{account}</b> 的預估不完整：{date} 要扣「{card}」{amount} {cardCurrency}，沒有匯率換成 {currency}', {
            account: esc(g.account), date: esc(g.date.slice(5)), card: esc(g.card), amount: money(g.amount), cardCurrency: esc(g.cardCurrency), currency: esc(g.currency),
          }),
          g.days <= 2,
        ),
      ),
      ...(act.bills.length
        ? (() => {
            const late = act.bills.filter((b) => b.days <= 0);
            const soon = act.bills.filter((b) => b.days > 0);
            const names = (list: typeof act.bills) =>
              list
                .slice(0, 3)
                .map((b) => clip(b.bill.comment || b.bill.target, 9))
                .join(listSep()) + (list.length > 3 ? t(' 等') : '');
            return [
              ...(late.length
                ? [
                    line(
                      '/recurring#due',
                      tn('<b>{n} 筆週期收支</b>到期還沒過帳', late.length) +
                        `<br><span class="dim tiny">${names(late)}</span>`,
                      true,
                    ),
                  ]
                : []),
              ...(soon.length
                ? [
                    line(
                      '/recurring#due',
                      // Not "N 天內" off the nearest one -- with two bills three days
                      // apart that sentence is wrong about the second. The dates
                      // are right underneath and cannot be wrong.
                      tn('<b>{n} 筆週期收支</b>快到期', soon.length) +
                        `<br><span class="dim tiny">${soon
                          .slice(0, 3)
                          .map((b) => `${esc(b.date.slice(5))} ${clip(b.bill.comment || b.bill.target, 10)}`)
                          .join(t('　'))}${soon.length > 3 ? t(' 等') : ''}</span>`,
                    ),
                  ]
                : []),
            ];
          })()
        : []),
      // Bonds and structured notes post from their own pages, so one line each.
      ...(['bond', 'structured'] as const).flatMap((kind) => {
        const list = act.coupons.filter((c) => c.kind === kind);
        if (!list.length) return [];
        return [
          line(
            kind === 'bond' ? '/bonds#due' : '/structured#due',
            (kind === 'bond'
              ? tn('<b>{n} 期債券票息</b>到期日已過、還沒入帳，合計 ', list.length)
              : tn('<b>{n} 期結構型商品配息</b>到期日已過、還沒入帳，合計 ', list.length)) +
              list
                .reduce<Array<{ cur: string; sum: D.Dec }>>((acc, c) => {
                  const hit = acc.find((x) => x.cur === c.currency);
                  if (hit) hit.sum += c.amount;
                  else acc.push({ cur: c.currency, sum: c.amount });
                  return acc;
                }, [])
                .map((g) => `<b>${money(g.sum)}</b> ${esc(g.cur)}`)
                .join(t(' ＋ ')) +
              `<br><span class="dim tiny">${list
                .slice(0, 3)
                .map((c) => `${esc(c.account)} ${esc(c.date.slice(5))}`)
                .join(listSep())}${list.length > 3 ? t(' 等') : ''}${
                kind === 'bond' ? t(' —— 到帳後在債券頁按過帳') : t(' —— 到帳後在結構型商品頁按過帳')
              }</span>`,
          ),
        ];
      }),
      ...(act.dividends.length
        ? [
            line(
              '/income',
              (() => {
                // A stock dividend pays no cash, so summing 現金 alone reported
                // a stock-dividend-only payer's 0.00 and made the row look like missing data. Count
                // the shares separately rather than folding them into a TWD
                // total they are not part of.
                const bonus = act.dividends.filter((d) => d.bonusShares > D.ZERO);
                const cashRows = act.dividends.filter((d) => d.cash > D.ZERO);
                const parts = [
                  cashRows.length ? t('現金 <b>{amount}</b> TWD', { amount: money(dividendTotal(cashRows)) }) : '',
                  bonus.length
                    ? t('配股 <b>{n}</b> 股', { n: money(D.sum(bonus.map((d) => d.bonusShares))) })
                    : '',
                ].filter(Boolean);
                return (
                  tn('<b>{n} 筆台股配息</b>已除息、還沒入帳，合計 {parts}', act.dividends.length, { parts: parts.join(t(' ＋ ')) }) +
                  `<br><span class="dim tiny">${act.dividends
                    .slice(0, 3)
                    .map((d) => esc(d.security) + (d.bonusShares > D.ZERO ? t('（配股）') : ''))
                    .join(listSep())}${act.dividends.length > 3 ? t(' 等') : ''}${t(' —— 到帳後在配息頁按過帳')}</span>`
                );
              })(),
            ),
          ]
        : []),
    ];
    return `<section class="card todo${urgent ? ' urgent' : ''}">
      <header><h2>${urgent ? '⚠ ' : ''}${t('要處理')}</h2><span class="hint">${tn('{n} 件', items.length)}</span></header>
      <ul class="todo-list">${items.join('')}</ul>
    </section>`;
  })();

  // Ledger health: next to 要處理 when something is wrong, one quiet line at
  // the bottom when everything passes.
  const health = (() => {
    const html = healthCard(ledgerHealth(db, { nw }));
    return { html, top: html.includes('card todo') };
  })();

  return `
<h1>${t('總覽')}</h1>
<p class="sub">${esc(alloc.asOf)} · ${t('全部換算為 {base}', { base: BASE })}</p>
${
  (db.prepare('SELECT COUNT(*) AS n FROM accounts').get() as { n: number }).n === 0
    ? note(
        `<div>${t('<b>帳本是空的。</b>基準幣別是 <b>{base}</b>，所有換算後的數字都用它；要換一個請先到<a href="/settings#base">設定</a>（現在改最省事）。', { base: esc(BASE) })}` +
          `${t('先到<a href="/settings">設定</a>選擇語言與基準幣別，再<a href="/account/edit">建立第一個帳戶</a>並填期初餘額，或<a href="/import/book">匯入舊帳</a>。儲存後可在帳戶頁記帳與核對餘額。')}</div>`,
      )
    : ''
}

${actionCard}
${health.top ? health.html : ''}

<section class="card">
  <div class="hero">
    <div><div class="tile-label">${t('淨資產')}</div>
      <div class="hero-num">${money(nw.total)}<span class="hero-cur">${BASE}</span></div></div>
    ${tile(t('總資產'), money(nw.assets))}
    ${tile(t('負債'), money(nw.liabilities), 'down')}
    ${tile(t('負債比'), nw.assets > D.ZERO ? pct(D.div(-nw.liabilities, nw.assets)) : '—')}
    ${tile(t('近一月'), delta(1), signClass(last && ago(1) ? last.total - ago(1)!.total : 0))}
    ${tile(t('近一年'), delta(12), signClass(last && ago(12) ? last.total - ago(12)!.total : 0))}
  </div>
</section>

${changeCard(db)}

${broken}${!broken && alerts.length ? note('<div>' + alerts.map((a) => `<div>${a}</div>`).join('') + '</div>') : ''}

<div class="grid g-side">
  ${card(
    t('淨值走勢'),
    pts.length > 1
      ? lineChart(
          [{ name: t('淨資產'), points: pts.map((p) => ({ x: p.date.slice(0, 7), y: num(p.total) })) }],
          { id: 'nw', height: 240 },
        )
      : `<p class="dim">${t('資料還不到兩個月，畫不出走勢。記帳之後這裡會畫出每個月的淨資產。')}</p>`,
    pts.length > 1 ? tn('{from} 起 · {n} 個月', pts.length, { from: pts[0]!.date.slice(0, 7) }) : '',
  )}
  ${card(
    t('資產配置'),
    (hist ? `<div id="alloc-hist" data-hist="${esc(JSON.stringify(hist.data))}"${jsMessages(ALLOC_JS, esc)}>` : '<div>') +
    `<div style="display:flex;justify-content:center">${donut(
      assetClasses.map((c) => ({ label: c.label, value: num(c.base), slot: classSlots.get(c.key) ?? 0 })),
      {
        centre: compact(num(shownTotal)),
        sub: excluded.size ? t('{base} 排除後', { base: BASE }) : t('{base} 總資產', { base: BASE }),
      },
    )}</div>` +
      '<ul class="legend">' +
      (hist?.rows ?? allClasses.map((c) => ({ key: c.key, label: c.label, slot: classSlots.get(c.key) ?? 0, now: true })))
        .map((c) => {
          const base = allClasses.find((x) => x.key === c.key)?.base ?? D.ZERO;
          const off = excluded.has(c.key);
          const next = new Set(excluded);
          if (off) next.delete(c.key);
          else next.add(c.key);
          // Share is re-based on what is shown, so the ring and the numbers
          // always agree -- `c.share` is against total assets and would not.
          const share = shownTotal === D.ZERO ? D.ZERO : D.div(base, shownTotal);
          return (
            `<li data-k="${esc(c.key)}"${off ? ' class="dim"' : ''}${c.now ? '' : ' hidden data-static-omit'}>` +
            `<span class="swatch s${c.slot % 8}"${off ? ' style="opacity:.25"' : ''}></span>` +
            `<span class="lg-label">${
              off
                ? `<s>${esc(c.label)}</s>`
                : `<a href="/class?code=${encodeURIComponent(c.key)}">${esc(c.label)}</a>`
            }</span>` +
            // Amount and share side by side. The share alone answered "how is it
            // split" but not "how much is that", and the only row that showed
            // money was an excluded one -- struck through, i.e. the one you had
            // just said you did not want to look at.
            `<span class="lg-amt">${off ? `<s>${money(base, 0)}</s>` : money(base, 0)}</span>` +
            `<span class="lg-pct">${off ? '—' : pct(share)}</span>` +
            `<a class="exbtn" data-keep href="${exLink(next)}" title="${off ? t('放回來') : t('從比例裡排除')}">${
              off ? t('＋') : '−'
            }</a></li>`
          );
        })
        .join('') +
      [...strayRows]
        .map(([key, v]) => {
          const label = alloc.byClass.find((c) => c.key === key)?.label ?? key;
          return (
            `<li class="dim" data-now title="${t('算在總資產裡，但這一類整體是負債，所以不在圓環上')}">` +
            `<span class="swatch" style="opacity:.25"></span>` +
            `<span class="lg-label">${t('{name}（溢繳／正餘額）', { name: esc(label) })}</span>` +
            `<span class="lg-amt">${money(v, 0)}</span><span class="lg-pct">—</span></li>`
          );
        })
        .join('') +
      '</ul>' +
      (hist
        ? `<p class="tiny dim alloc-when" hidden data-static-omit><span></span> <a href="${exLink(excluded)}" data-today hidden>${t('回到今天')}</a></p>`
        : '') +
      (excluded.size
        ? '<div data-now>' + note(
            `<div>${t('已排除 <b>{names}</b>，共 {amount} {base}。下面的比例是對剩下的 {rest} 重算的。', {
              names: [...excluded].map((k) => esc(allClasses.find((c) => c.key === k)?.label ?? k)).join(listSep()),
              amount: money(D.sum(allClasses.filter((c) => excluded.has(c.key)).map((c) => c.base))),
              base: BASE,
              rest: money(shownTotal),
            })}` +
              ` <a href="/" data-keep>${t('全部放回來')}</a></div>`,
          ) + '</div>'
        : '') +
      '</div>',
    excluded.size
      ? t('剩下 {amount} {base}', { amount: money(shownTotal, 0), base: BASE })
      : t('{amount} {base} 總資產', { amount: money(nw.assets, 0), base: BASE }),
    'alloc',
  )}
</div>

${card(
  t('各幣別持有'),
  table(
    [t('幣別'), t('原幣資產'), t('匯率'), t('換算 {base}', { base: BASE }), t('占總資產')],
    alloc.byCurrency
      .filter((c) => c.nativeAssets !== D.ZERO)
      .map((c) =>
        // No rate is not a rate of 0: say so instead of printing 0.0000 and 0.
        c.currency !== BASE && !c.rateSource
          ? [`<b>${esc(c.currency)}</b>`, money(c.nativeAssets, 2), `<span class="neg">${t('無匯率')}</span>`, '—', '—']
          : [
              `<b>${esc(c.currency)}</b>`,
              money(c.nativeAssets, 2),
              c.currency === BASE ? `<span class="dim">${t('基準')}</span>` : `${D.toString(c.rate, 4)} <span class="dim tiny">${esc(c.rateDate)}</span>`,
              money(c.assets),
              pct(c.shareOfAssets),
            ],
      ),
    ['', 'r', 'r', 'r', 'r'],
  ),
  t('匯率 = 1 外幣可換得的{baseName}', { baseName: baseName(BASE) }),
)}

<div class="grid g-side">
  ${card(
    t('單一標的曝險'),
    bars(
      alloc.exposures.slice(0, 8).map((e, i) => ({
        href: e.accountId ? `/account?id=${e.accountId}` : undefined,
        label: e.label,
        value: num(e.base),
        note: e.detail,
        slot: i,
        flag: Number(D.toString(e.share, 4)) >= 0.1 ? t('高度集中') : undefined,
      })),
    ),
    tn('前 8 大 · 共 {n} 個部位', alloc.exposures.length),
  )}
  ${card(
    t('未來 12 個月配息'),
    `<div class="hero" style="margin-bottom:14px">
       ${tile(t('合計'), money(income12) + ` ${BASE}`, '', '/income')}
       ${tile(t('已約定'), money(contracted12), '', '/income?basis=contracted')}
       ${tile(t('推估'), money(income12 - contracted12), '', '/income?basis=projected')}
     </div>` +
    (incomeMissing.length
      ? note(t('<b>不完整</b>：{currencies} 沒有匯率，該幣別的配息沒有計入合計。', { currencies: incomeMissing.map(esc).join(listSep()) }))
      : '') +
      // Each month links to its own rows. The bar answers "how much in
      // September"; the question it raises is "from what", and that is a click
      // away rather than a page away.
      bars(
        income.map((m) => ({
          label: m.month,
          value: num(m.total),
          slot: 2,
          note: m.contracted > 0n ? t('含債息') : '',
          href: `/income?month=${m.month}`,
        })),
      ),
    t('合計含推估 · 點進去看逐筆'),
  )}
</div>
${health.top ? '' : health.html}`;
}

/* ------------------------------------------------------------------ 淨值 */

export function curvePage(db: DB): string {
  const pts = netWorthCurve(db);
  // Assets only: the chart reads "share of total assets", so a liability in it
  // is both meaningless and a ninth series -- one past the palette, which would
  // wrap 信用卡 back onto the same blue as 現金.
  const classes = db
    .prepare("SELECT code, name FROM asset_classes WHERE kind = 'asset' ORDER BY sort")
    .all() as Array<{ code: string; name: string }>;
  const present = classes.filter((c) => pts.some((p) => (p.byClass.get(c.code) ?? 0n) > 0n));
  const yearly = pts.filter((p, i) => i === pts.length - 1 || p.date.slice(5, 7) === '12');

  const rows = yearly
    .slice()
    .reverse()
    .map((p, i, arr) => {
      const prev = arr[i + 1];
      const d = prev ? p.total - prev.total : 0n;
      return [
        esc(p.date),
        money(p.assets),
        `<span class="down">${money(p.liabilities)}</span>`,
        `<b>${money(p.total)}</b>`,
        prev ? `<span class="${signClass(d)}">${d > 0n ? '+' : ''}${money(d)}</span>` : '—',
      ];
    });

  const est = pts.filter((p) => p.estimated > 0).length;
  const unp = pts.filter((p) => p.unpriced > 0).length;
  const unconv = pts.filter((p) => p.unconverted > 0).length;
  const obs = db
    .prepare("SELECT COUNT(*) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.asset_class = 'loan' AND t.comment IS NOT NULL")
    .get() as { n: number };
  const prop = db.prepare('SELECT COUNT(*) AS n FROM properties').get() as { n: number };

  return `
<h1>${t('淨值曲線')}</h1>
<p class="sub">${t('每月底快照，各以當日收盤價與當日匯率計算')}</p>

${card(
  t('資產 · 負債 · 淨值'),
  lineChart(
    [
      { name: t('總資產'), points: pts.map((p) => ({ x: p.date.slice(0, 7), y: num(p.assets) })), slot: 0 },
      { name: t('淨資產'), points: pts.map((p) => ({ x: p.date.slice(0, 7), y: num(p.total) })), slot: 2 },
      { name: t('負債'), points: pts.map((p) => ({ x: p.date.slice(0, 7), y: num(p.liabilities) })), slot: 7 },
    ],
    { id: 'nwfull', height: 320 },
  ) + legend([
    { label: t('總資產'), slot: 0 },
    { label: t('淨資產'), slot: 2 },
    { label: t('負債'), slot: 7 },
  ]),
)}

${card(
  t('配置變化'),
  stackedColumns(
    present.map((c) => c.name),
    pts
      .filter((p) => p.date.slice(5, 7) === '12' || p === pts[pts.length - 1])
      .map((p) => ({ x: p.date.slice(0, 4), values: present.map((c) => num(p.byClass.get(c.code) ?? 0n)) })),
  ) + legend(present.map((c, i) => ({ label: c.name, slot: i }))),
  t('各年底占總資產比重'),
)}

${card(t('逐年'), table([t('日期'), t('總資產'), t('負債'), t('淨資產'), t('年增減')], rows, ['', 'r', 'r', 'r', 'r']))}

${note(
  [
    obs.n
      ? tn('房貸餘額以帳本備註裡銀行回報的實際數字為準（{n} 筆），更早的月份由本金還款逐月回推。', obs.n)
      : '',
    prop.n ? t('不動產沒有每日報價，兩次估值之間為直線內插，見帳戶頁。') : '',
    est ? tn('{n} 個月份的未上市部位以「最早已知估值往回延伸」計價。', est) : '',
    unp ? tn('{n} 個月份存在完全無報價的部位，該部位當月以 0 計。', unp) : '',
    unconv ? tn('{n} 個月份有部位當時找不到匯率，沒有計入，那幾個月的淨值不完整。', unconv) : '',
  ]
    .filter(Boolean)
    .map((s) => `<div>${s}</div>`)
    .join(''),
)}`;
}

/* ------------------------------------------------------------------ 配置 */

export function allocationPage(db: DB): string {
  const BASE = baseCurrency(db);
  const a = computeAllocation(db);
  const slots = new Map(a.byClass.map((c, i) => [c.key, i]));
  const twd = a.byCurrency.find((c) => c.currency === BASE);
  const foreignNet = a.netWorth - (twd?.net ?? D.ZERO);
  const c = a.concentration;

  return `
<h1>${t('資產配置')}</h1>
<p class="sub">${esc(a.asOf)} · ${t('曝險以發行人為單位，同一標的跨帳戶合併')}</p>
${
  a.unconverted.length
    ? note(t('<b>這些比例不完整</b>：{currencies} 沒有匯率，該幣別的部位沒有計入任何金額與分母。', { currencies: a.unconverted.map(esc).join(listSep()) }))
    : ''
}

<div class="grid g2">
  ${card(
    tc('plural', '資產類別'),
    bars(
      a.byClass.map((x) => ({
        label: x.label,
        value: num(x.base),
        note: pct(x.share),
        slot: slots.get(x.key) ?? 0,
        href: `/class?code=${encodeURIComponent(x.key)}`,
      })),
    ),
    t('占總資產 · 點類別看有哪些帳戶'),
  )}
  ${card(
    t('市場分佈'),
    bars(a.byMarket.map((x, i) => ({ label: x.label, value: num(x.base), note: pct(x.share), slot: i }))),
    t('僅上市標的 · {amount} {base}', { amount: money(a.marketTotal), base: BASE }),
  )}
</div>

${card(
  t('幣別曝險'),
  table(
    [t('幣別'), t('原幣資產'), t('原幣負債'), t('原幣淨額'), t('匯率'), t('換算資產 {base}', { base: BASE }), t('換算淨額 {base}', { base: BASE }), t('占資產')],
    a.byCurrency.map((x) => {
      const noRate = x.currency !== BASE && !x.rateSource;
      return [
        `<b>${esc(x.currency)}</b>`,
        money(x.nativeAssets, 2),
        x.nativeLiabilities !== D.ZERO ? `<span class="down">${money(x.nativeLiabilities, 2)}</span>` : '—',
        `<span class="${signClass(x.nativeNet)}">${money(x.nativeNet, 2)}</span>`,
        x.currency === BASE
          ? `<span class="dim">${t('基準')}</span>`
          : noRate
            ? `<span class="neg">${t('無匯率')}</span>`
            : `${D.toString(x.rate, 4)}<br><span class="dim tiny">${esc(x.rateDate)}</span>`,
        noRate ? '—' : money(x.assets),
        noRate ? '—' : `<span class="${signClass(x.net)}">${money(x.net)}</span>`,
        noRate ? '—' : pct(x.shareOfAssets),
      ];
    }),
    ['', 'r', 'r', 'r', 'r', 'r', 'r', 'r'],
  ) +
    `<p class="sub" style="margin:12px 0 0">${t('匯率為 1 單位外幣可換得的{baseName}，取自各幣別最新一筆紀錄。\n      來源：{sources}。', { baseName: baseName(BASE), sources: esc([...new Set(a.byCurrency.filter((x) => x.rateSource).map((x) => x.rateSource))].join(listSep())) })}</p>` +
    (foreignNet !== D.ZERO
      ? note(
          t('外幣淨曝險 <b>{amount} {base}</b>，是淨資產的 <b>{pct}</b>。', { amount: money(foreignNet), base: BASE, pct: pct(D.div(foreignNet, a.netWorth), 0) }) +
            t('{baseName}升值 5% / 10% / 20%，淨資產分別減少 ', { baseName: baseName(BASE) }) +
            `<b>${money(D.div(foreignNet, D.parse('20')))}</b> / ` +
            `<b>${money(D.div(foreignNet, D.parse('10')))}</b> / ` +
            `<b>${money(D.div(foreignNet, D.parse('5')))}</b>${t('。')}`,
        )
      : ''),
  t('負債計入淨額'),
)}

${card(
  t('單一標的曝險'),
  table(
    [tc('col', '標的'), t('市值 {base}', { base: BASE }), t('占總資產'), t('說明')],
    a.exposures.map((e) => {
      const p = Number(D.toString(e.share, 4));
      return [
        accountLink(e.accountId, e.label) +
          (p >= 0.1 ? ` <span class="flag">${t('高度集中')}</span>` : p >= 0.05 ? ' <span class="pill">&gt;5%</span>' : ''),
        money(e.base),
        pct(e.share),
        `<span class="dim tiny">${esc(e.detail ?? '')}</span>`,
      ];
    }),
    ['', 'r', 'r', ''],
  ),
  tn('{n} 個部位', a.exposures.length),
)}

${card(
  t('集中度'),
  // No positions means no concentration to measure -- not a concentration of 0%.
  !a.exposures.length
    ? `<p class="dim">${t('沒有部位，無從計算集中度。')}</p>`
    : `<div class="hero">
     ${tile(t('最大單一部位'), pct(c.top1))}
     ${tile(t('前 5 大'), pct(c.top5))}
     ${tile(t('前 10 大'), pct(c.top10))}
     ${tile('HHI', Number(D.toString(c.hhi, 4)).toFixed(4))}
     ${tile(t('等效持股數'), Number(D.toString(c.effectiveN, 2)).toFixed(1))}
   </div>
   <p class="sub" style="margin:14px 0 0">${tn('共 {n} 個部位，但風險上等同於 {eff} 個等額部位。', a.exposures.length, { eff: Number(D.toString(c.effectiveN, 2)).toFixed(1) })}</p>`,
)}`;
}

/* ------------------------------------------------------------------ 投資 */

/**
 * Sortable columns on the positions table.
 *
 * Server-rendered links rather than client-side JS, matching `/accounts?sort=`.
 * Nulls always sort last whichever direction is chosen -- XIRR is null for
 * anything held under a year or with no cost basis, and a column of dashes at
 * the top would bury the rows the sort was asked about.
 */
const POSITION_SORTS: Record<string, (p: PositionPerformance) => D.Dec | number | null> = {
  invested: (p) => p.invested,
  value: (p) => p.marketValue,
  realised: (p) => p.realised,
  income: (p) => p.income,
  unrealised: (p) => p.unrealised,
  total: (p) => p.simpleReturn,
  xirr: (p) => p.xirr,
  // "Which of these have I held longest" is a different question from any of
  // the money columns, and the only one the table could not answer. The closed
  // table has had it all along.
  started: (p) => (p.firstFlow ? Date.parse(p.firstFlow) : null),
};

/** Closed positions have their own columns and their own sort param. */
const CLOSED_SORTS: Record<string, (p: PositionPerformance) => D.Dec | number | null> = {
  invested: (p) => p.invested,
  withdrawn: (p) => p.withdrawn + p.paidOut + p.marketValue,
  income: (p) => p.income,
  price: (p) => p.totalGain - p.income,
  gain: (p) => p.totalGain,
  ret: (p) => p.simpleReturn,
  held: (p) => p.holdingYears,
  annual: (p) => p.xirr,
  started: (p) => (p.firstFlow ? Date.parse(p.firstFlow) : null),
};

/** How long the position was actually held, in words. */
function heldFor(years: number | null): string {
  if (years === null) return '<span class="dim">—</span>';
  const days = Math.round(years * 365.2425);
  const text =
    days < 45
      ? tn('{n} 天', days)
      : (() => {
          const months = Math.round(days / 30.44);
          return months < 12
            ? tn('{n} 個月', months)
            : tn('{n} 年', Math.floor(months / 12)) + (months % 12 ? tn(' {n} 個月', months % 12) : '');
        })();
  // `data-v` because the text cannot be parsed back: the in-page sorter reads
  // numbers out of the rendered cell, and "2 年 4 個月" starts with a 2 while
  // "7 天" starts with a 7, so sorting by text put a week above two years.
  return `<span data-v="${days}">${text}</span>`;
}

/**
 * Annualised return: the rate that, compounded over the holding period, gives
 * the return actually achieved. 10% in one month is not 120% a year but
 * 1.1^12 − 1 = 213.8%, because each month compounds on the last.
 *
 * This is `xirr`, not `(1+r)^(1/years) − 1`: most of these positions were not
 * one purchase and one sale. A fund bought monthly has dozens of flows, and a
 * formula that only knows the first and last dates would price all of them as
 * if they arrived on day one.
 *
 * Very short holds are shown but marked. 45% over seven days annualises to
 * 264,000,000% -- arithmetically exact, and useless: it says the week was good,
 * not that anything like it could be sustained. Above 9,999% the cell collapses
 * to a threshold and keeps the exact figure in the tooltip, because at that
 * point the extra digits are compounding artefacts, not information.
 */
function annualised(p: PositionPerformance): string {
  if (p.xirr === null) return '<span class="dim">—</span>';
  const days = p.holdingYears === null ? null : Math.round(p.holdingYears * 365.2425);
  const brief = days !== null && days < 30;
  const cls = p.xirr > 0 ? 'up' : 'down';
  const exact = `${(p.xirr * 100).toFixed(1)}%`;
  const body =
    Math.abs(p.xirr) > 99
      ? `<span title="${exact}">${p.xirr > 0 ? '&gt;' : '&lt;−'}9999%</span>`
      : exact;
  // Same reason as 期間: ">9999%" has no number in it that parseFloat can find,
  // so without this the five best trades sorted to the bottom.
  return (
    `<span data-v="${(p.xirr * 100).toFixed(4)}" class="${cls}${brief ? ' dim' : ''}"` +
    `${brief ? ` title="${t('持有不到一個月，年化只是把幾天的漲跌複利放大')}"` : ''}>${body}</span>`
  );
}

/**
 * Compare two sortable cells, nulls last whichever direction is asked for.
 *
 * XIRR is null for anything under a year or without a cost basis, and a return
 * is null where nothing was ever paid in; putting those first would bury the
 * rows the sort was about.
 */
function bySort<T>(pick: (x: T) => D.Dec | number | null, desc: boolean) {
  return (x: T, y: T): number => {
    const a = pick(x);
    const b = pick(y);
    if (a === null && b === null) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    const cmp = typeof a === 'number' ? a - (b as number) : a > (b as D.Dec) ? 1 : a < (b as D.Dec) ? -1 : 0;
    return desc ? -cmp : cmp;
  };
}

/** Header cells that link to the same page with a different sort. */
function sortHead(
  cols: Array<[string, string]>,
  active: string,
  desc: boolean,
  param: string,
  dirParam: string,
  keep: string,
): string[] {
  return cols.map(([k, label]) => {
    const on = k === active;
    const dir = on && desc ? 'asc' : 'desc';
    const arrow = on ? (desc ? ' ▾' : ' ▴') : '';
    return (
      `<a class="sortlink${on ? ' on' : ''}" data-k="${k}" data-dir="${on ? (desc ? 'desc' : 'asc') : ''}"` +
      ` href="/portfolio?${keep}${param}=${k}&${dirParam}=${dir}">${esc(label)}<span class="arr">${arrow}</span></a>`
    );
  });
}

/** What static/app.js writes when a holding is left out of the totals (its strings travel on each button). */
const EXCLUDE_JS = [N_('加回合計'), N_('不計入合計'), N_('合計'), N_('{live}/{all} 檔 · ')];

export function portfolioPage(db: DB, q?: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const all = positionPerformance(db).filter((p) => p.marketValue !== D.ZERO || p.totalGain !== D.ZERO);
  const sortKey = q?.get('sort') && POSITION_SORTS[q.get('sort')!] ? q.get('sort')! : 'value';
  const desc = (q?.get('dir') ?? 'desc') !== 'asc';
  // Two different questions: what am I holding, and how did the ones I closed
  // turn out. Interleaving them makes both harder to read.
  const rows = all.filter((p) => !p.closed).sort(bySort(POSITION_SORTS[sortKey]!, desc));
  const closedSortKey = q?.get('csort') && CLOSED_SORTS[q.get('csort')!] ? q.get('csort')! : 'gain';
  const closedDesc = (q?.get('cdir') ?? 'desc') !== 'asc';
  const closed = all.filter((p) => p.closed);
  const closedRows = [...closed].sort(bySort(CLOSED_SORTS[closedSortKey]!, closedDesc));
  // Grouped by asset class rather than one mixed list: 股票, 基金, 保險 and a rosca
  // answer different questions, and a single table sorted by market value
  // interleaved them. The sort still applies, within each class.
  //
  // Shared by both halves of the page. The closed side was one 44-row table mixing
  // 股票, 基金 and 債券 -- exactly the interleaving the held side already avoids --
  // so it groups the same way and in the same order. The exclude buttons need no
  // change: that script scopes to b.closest('table'), one table per class included.
  const CLASS_ORDER = ['equity', 'fund', 'structured', 'bond', 'insurance', 'rosca', 'pension'];
  const closedPresent = CLASS_ORDER.filter((c) => closedRows.some((p) => p.assetClass === c)).concat(
    [...new Set(closedRows.map((p) => p.assetClass))].filter((c) => !CLASS_ORDER.includes(c)),
  );
  const byClass = new Map<string, { inv: D.Dec; mv: D.Dec; gain: D.Dec }>();
  for (const p of all) {
    const k = `${p.assetClass} / ${p.currency}`;
    const e = byClass.get(k) ?? { inv: D.ZERO, mv: D.ZERO, gain: D.ZERO };
    e.inv += p.invested;
    e.mv += p.marketValue;
    e.gain += p.totalGain;
    byClass.set(k, e);
  }
  const xirrCell = (p: (typeof rows)[number]): string => {
    // A dash here means one of three different things, and the difference
    // matters: no cost at all, held too briefly to annualise, or income that
    // arrived before any investment did. The last one is a gap in the ledger,
    // not a property of the investment, and it should say so.
    if (p.xirr === null && p.incomeBeforeCost)
      return `<span class="dim tiny" title="${t('配息早於帳上第一筆投入，無法計算')}">${t('配息早於投入')}</span>`;
    if (p.xirr === null) return '<span class="dim">—</span>';
    if (p.holdingYears !== null && p.holdingYears < 1) return `<span class="dim tiny">${t('未滿一年')}</span>`;
    return `<span class="${p.xirr > 0 ? 'up' : 'down'}">${(p.xirr * 100).toFixed(1)}%</span>`;
  };

  // The per-position table is in each position's own currency, which is right
  // for reading a single line and useless for a total. The header converts, and
  // says so -- a mixed-currency sum with no rate stated is a number nobody can
  // check.
  const fx = fxTable(db);
  const fxInfo = fxDetail(db);
  const missing = new Set<string>();
  const toBase = (v: D.Dec, cur: string): D.Dec => {
    const r = fx.get(cur);
    if (!r) {
      missing.add(cur);
      return D.ZERO;
    }
    return D.mul(v, r);
  };
  const sumBase = (pick: (p: (typeof all)[number]) => D.Dec, list = rows) =>
    D.sum(list.map((p) => toBase(pick(p), p.currency)));

  /**
   * A converted total, plus the arithmetic that produced it.
   *
   * The rows are in each position's own currency and the total is in TWD, so the
   * column cannot be added up by eye -- 已平倉's 配息 total can be far larger
   * than anything visible in a table whose entries are in USD. The breakdown
   * goes in the cell's tooltip so the number stays checkable without a column of
   * duplicated figures next to it.
   */
  const totalCell = (
    list: readonly (typeof all)[number][],
    pick: (p: (typeof all)[number]) => D.Dec,
    render: (v: D.Dec) => string,
  ): string => {
    const byCur = new Map<string, D.Dec>();
    for (const p of list) {
      const v = pick(p);
      if (v !== D.ZERO) byCur.set(p.currency, (byCur.get(p.currency) ?? D.ZERO) + v);
    }
    const total = D.sum([...byCur].map(([cur, v]) => toBase(v, cur)));
    const parts = [...byCur]
      .sort()
      .map(([cur, v]) => {
        const rate = fx.get(cur);
        return cur === BASE
          ? `${cur} ${D.format(v, 2)}`
          : `${cur} ${D.format(v, 2)} × ${rate ? D.format(rate, 4) : '?'} = ${rate ? D.format(D.mul(v, rate), 0) : '?'}`;
      });
    const title = parts.length > 1 || (parts[0] && !parts[0].startsWith(BASE)) ? parts.join('\n') + `\n= ${D.format(total, 0)} ${BASE}` : '';
    return title ? `<span title="${esc(title)}">${render(total)}</span>` : render(total);
  };
  const heldMv = sumBase((p) => p.marketValue);
  const heldUnreal = sumBase((p) => p.unrealised);
  const realisedAll = sumBase((p) => p.realised, all);
  // Split out because 「已實現損益（含已平倉）」 reads as if it all lives in the
  // 已平倉 card, and it does not: a stock traded in and out but still held keeps
  // its realised gains on its own 持股 row. Moving them into 已平倉 would put a
  // stock that is still owned in the finished table, and
  // would break that card's B − A ＝ E: 「取回」 means cash that actually left the
  // position, and for a live holding most of it has not.
  const realisedHeld = sumBase((p) => p.realised);
  const realisedClosed = realisedAll - realisedHeld;
  const realisedNames = rows.filter((p) => p.realised !== D.ZERO).length;

  // Market value per class, which is the one total that is unambiguous.
  //
  // `invested` is deliberately NOT summed here. It counts cash that crossed
  // into the account, while `unrealised` compares market value with the cost
  // basis of what is still held -- different things, and adding them across
  // positions produces a contradiction: a 跟會 shows far more paid in than its
  // balance because most of it has already come back, and employee grants
  // have no cost at all. The header would have shown 投入 above 市值 alongside
  // a large positive 未實現, which cannot all be true at once.
  const CLASS_LABEL: Record<string, string> = {
    equity: t('股票'),
    fund: t('基金'),
    structured: t('結構型商品'),
    bond: t('債券'),
    insurance: t('保險'),
    pension: t('退休金'),
    rosca: t('互助會'),
  };
  const byValue = new Map<string, { mv: D.Dec; n: number }>();
  for (const p of rows) {
    const e = byValue.get(p.assetClass) ?? { mv: D.ZERO, n: 0 };
    e.mv += toBase(p.marketValue, p.currency);
    e.n++;
    byValue.set(p.assetClass, e);
  }
  const valueRows = [...byValue].sort((a, b) => (b[1].mv > a[1].mv ? 1 : -1));

  return `
<h1>${t('投資組合')}</h1>
<p class="sub">${t('下方各列以原幣計，頂端合計換算為 {base}。現金流只算跨越帳戶邊界的轉帳，帳戶內的買賣是換手不是新投入', { base: BASE })}</p>

${
  missing.size
    ? note(t('<b>合計不完整</b>：找不到 {currencies} 的匯率，該幣別部位以 0 計入。', { currencies: [...missing].join(listSep()) }))
    : ''
}

<section class="card"><div class="hero">
  ${tile(t('持有市值合計'), money(heldMv) + ' ' + BASE)}
  ${tile(t('未實現損益'), money(heldUnreal))}
  ${tile(t('已實現損益（含已平倉）'), money(realisedAll))}
  ${tile(t('持有部位'), tn('{n} 個', rows.length))}
</div>
${table(
  [t('類別'), t('部位'), t('市值 {base}', { base: BASE }), t('占投資合計')],
  [
    ...valueRows.map(([k, v]) => [
      esc(CLASS_LABEL[k] ?? k),
      String(v.n),
      money(v.mv),
      heldMv === D.ZERO ? '—' : pct(D.div(v.mv, heldMv)),
    ]),
    [`<b>${t('合計')}</b>`, `<b>${rows.length}</b>`, `<b>${money(heldMv)}</b>`, heldMv === D.ZERO ? '—' : '100.0%'],
  ],
  ['', 'r', 'r', 'r'],
)}
<p class="sub" style="margin:10px 0 0">${t('已平倉 {closed} 個部位不計入市值。\n<b>「已實現損益」是兩個地方相加的</b> —— 還持有的部位 {held}\n（{names} 檔進出過但還沒出清，那部分算在「持股」各表的「已實現」欄）\n＋ 已平倉的 {closedGain}。進出好幾次但還握著的股票不會進「已平倉」：\n那張表算的是已經結束的部位，而它的「取回」指的是真的離開部位的錢。\n<b>這裡不列「投入成本合計」</b> —— 各列的「投入」是匯進帳戶的現金累計，\n而「未實現」比的是現有持股的成本基礎，兩者相加會互相矛盾\n（例如員工配股沒有成本，它的「投入」會遠低於市值）。', { closed: closed.length, held: money(realisedHeld, 0), names: realisedNames, closedGain: money(realisedClosed, 0) })}</p></section>

${(() => {
  // Grouped by asset class rather than one mixed list -- see CLASS_ORDER above.
  const present = CLASS_ORDER.filter((c) => rows.some((p) => p.assetClass === c)).concat(
    [...new Set(rows.map((p) => p.assetClass))].filter((c) => !CLASS_ORDER.includes(c)),
  );
  // Shared so 起始 gets the same arrow, the same toggle and the same href shape
  // as the money columns -- it sits after 幣, which is why it cannot just be
  // appended to the list above.
  const sortLink = (k: string, label: string): string => {
    const active = k === sortKey;
    const nextDir = active && desc ? 'asc' : 'desc';
    const arrow = active ? (desc ? ' ▾' : ' ▴') : '';
    return (
      `<a class="sortlink${active ? ' on' : ''}" data-k="${k}" data-dir="${active ? (desc ? 'desc' : 'asc') : ''}"` +
      ` href="/portfolio?sort=${k}&dir=${nextDir}">${esc(label)}<span class="arr">${arrow}</span></a>`
    );
  };
  const headCells = [
      t('部位'),
      ...(
        [
          ['invested', t('投入')],
          ['value', t('市值')],
          ['realised', t('已實現')],
          ['income', t('配息')],
          ['unrealised', t('未實現')],
          ['total', t('總報酬')],
          ['xirr', 'XIRR'],
        ] as Array<[string, string]>
      ).map(([k, label]) => sortLink(k, label)),
      t('幣'),
      sortLink('started', t('起始')),
    ];
  return present
    .map((cls) => {
      const list = rows.filter((p) => p.assetClass === cls);
      const mv = D.sum(list.map((p) => toBase(p.marketValue, p.currency)));
      const currencies = [...new Set(list.map((p) => p.currency))];

      // Each row is in its own currency, so the total has to convert -- 股票
      // alone mixes TWD, USD, HKD and CNY, and a column sum of those digits
      // would be a number with no unit, so the total row names its currency.
      const col = (pick: (p: (typeof list)[number]) => D.Dec) =>
        D.sum(list.map((p) => toBase(pick(p), p.currency)));
      const invested = col((p) => p.invested);
      const realised = col((p) => p.realised);
      const income = col((p) => p.income);
      const unrealised = col((p) => p.unrealised);
      const gain = realised + income + unrealised;
      const noCost = list.filter((p) => p.noCostBasis || p.employeeGrant);
      // data-t names what each total cell holds, so one script can rewrite the
      // footers of two tables whose columns do not line up.
      const T = (k: string, html: string) => `<span data-t="${k}">${html}</span>`;
      const foot = [
        T('n', `${t('合計')} <span class="dim tiny">${BASE}</span>`),
        T('inv', invested === D.ZERO ? '<span class="dim">—</span>' : totalCell(list, (p) => p.invested, (v) => money(v))),
        T('mv', totalCell(list, (p) => p.marketValue, (v) => money(v))),
        T('rea', realised !== D.ZERO
          ? totalCell(list, (p) => p.realised, (v) => `<span class="${signClass(v)}">${money(v)}</span>`)
          : '<span class="dim">—</span>'),
        // Zero is shown as "—", the same as the rows above: for 基金 and 債券
        // the配息 column only counts income booked on the holding account, and
        // a printed 0 would read as "these paid nothing" rather than "not
        // counted here".
        T('inc', income !== D.ZERO
          ? totalCell(list, (p) => p.income, (v) => `<span class="up">${money(v)}</span>`)
          : '<span class="dim">—</span>'),
        T('unr', totalCell(list, (p) => p.unrealised, (v) => `<span class="${signClass(v)}">${money(v)}</span>`)),
        T('ret', invested === D.ZERO ? '<span class="dim">—</span>' : `<span class="${signClass(gain)}">${pct(D.div(gain, invested))}</span>`),
        '',
        '',
        '',
      ];
      return card(
        CLASS_LABEL[cls] ?? cls,
        table(headCells, list.map((p) => [
      // Base-currency copies of everything the footer totals. The rows print in
      // their own currency and the footer in TWD, so a script that subtracted
      // what it sees would be wrong for every USD, HKD and CNY line.
      `<button type="button" class="excl" title="${t('不計入合計')}" data-base="${esc(BASE)}"${jsMessages(EXCLUDE_JS, esc)}` +
        ` data-inv="${D.toString(toBase(p.invested, p.currency), 4)}"` +
        ` data-mv="${D.toString(toBase(p.marketValue, p.currency), 4)}"` +
        ` data-rea="${D.toString(toBase(p.realised, p.currency), 4)}"` +
        ` data-inc="${D.toString(toBase(p.income, p.currency), 4)}"` +
        ` data-unr="${D.toString(toBase(p.unrealised, p.currency), 4)}">−</button> ` +
      accountLink(p.accountId, p.account) +
        (p.employeeGrant
          ? ` <span class="pill">${t('員工配股')}</span>`
          : p.noCostBasis
            ? ` <span class="pill">${t('無投入成本')}</span>`
            : ''),
      p.invested === D.ZERO ? '<span class="dim">—</span>' : money(p.invested),
      money(p.marketValue),
      p.realised !== D.ZERO ? `<span class="${signClass(p.realised)}">${money(p.realised)}</span>` : '—',
      p.income !== D.ZERO ? `<span class="up">${money(p.income)}</span>` : '<span class="dim">—</span>',
      `<span class="${signClass(p.unrealised)}">${money(p.unrealised)}</span>`,
      p.simpleReturn === null ? '<span class="dim">—</span>' : `<span class="${signClass(p.totalGain)}">${pct(p.simpleReturn)}</span>`,
      xirrCell(p),
      esc(p.currency),
      `<span class="dim tiny">${esc(p.firstFlow ?? '')}</span>`,
    ]), ['', 'r', 'r', 'r', 'r', 'r', 'r', 'r', '', ''], true, foot),
        tn('{n} 個部位 · 市值 {amount} {base}', list.length, { amount: money(mv), base: BASE }) +
          (currencies.length > 1 ? ` · ${currencies.join(' / ')}` : '') +
          (noCost.length
            ? tn(' · {n} 檔無投入成本，合計報酬率因此偏高', noCost.length)
            : '') +
          t(' · 點欄位標題排序'),
      );
    })
    .join('');
})()}


${
  closed.length
    ? closedPresent
        .map((cls) => {
          const list = closedRows.filter((p) => p.assetClass === cls);
          const gain = D.sum(list.map((p) => toBase(p.totalGain, p.currency)));
          const curs = [...new Set(list.map((p) => p.currency))];
          return card(
        t('已平倉 · {cls}', { cls: CLASS_LABEL[cls] ?? cls }),
        table(
          [
            t('部位'),
            ...sortHead(
              [
                ['invested', t('投入')],
                ['withdrawn', t('取回')],
                ['income', t('配息')],
                ['price', t('價差')],
                ['gain', t('損益')],
                ['ret', t('報酬率')],
                ['held', t('期間')],
                ['annual', t('年化')],
              ],
              closedSortKey,
              closedDesc,
              'csort',
              'cdir',
              `sort=${sortKey}&dir=${desc ? 'desc' : 'asc'}&`,
            ),
            t('幣'),
            ...sortHead(
              [['started', t('起始')]],
              closedSortKey,
              closedDesc,
              'csort',
              'cdir',
              `sort=${sortKey}&dir=${desc ? 'desc' : 'asc'}&`,
            ),
          ],
          list.map((p) => [
            `<button type="button" class="excl" title="${t('不計入合計')}" data-base="${esc(BASE)}"${jsMessages(EXCLUDE_JS, esc)}` +
              ` data-inv="${D.toString(toBase(p.invested, p.currency), 4)}"` +
              ` data-back="${D.toString(toBase(p.withdrawn + p.paidOut + p.marketValue, p.currency), 4)}"` +
              ` data-inc="${D.toString(toBase(p.income, p.currency), 4)}"` +
              ` data-gain="${D.toString(toBase(p.totalGain, p.currency), 4)}">−</button> ` +
            accountLink(p.accountId, p.account) + (p.employeeGrant ? ` <span class="pill">${t('員工配股')}</span>` : ''),
            p.invested === D.ZERO ? '<span class="dim">—</span>' : money(p.invested),
            // Everything that came back, wherever it landed -- cash transferred
            // out, distributions paid straight to a bank, and whatever dust is
            // still sitting in the account. For a finished position those are the
            // same thing: money that is no longer invested. Splitting them out as
            // separate reconciling terms made a 91.06 rounding scrap look like a
            // line item, and left 「取回 − 投入」 not equal to 「損益」.
            (() => {
              const back = p.withdrawn + p.paidOut + p.marketValue;
              // Tested on what would be printed, not on exact zero: a redeemed fund
              // can hold 0.0000171 of a cent, and listing it as 「零頭 0.00」 is the
              // sort of line that makes a reader distrust the rest.
              const shows = (v: D.Dec) => money(v, 2).replace(/[-,.0]/g, '') !== '';
              const extra = [
                shows(p.withdrawn) ? t('轉出 {amount}', { amount: money(p.withdrawn, 2) }) : '',
                shows(p.paidOut) ? t('發到銀行的配息 {amount}', { amount: money(p.paidOut, 2) }) : '',
                shows(p.marketValue) ? t('帳上剩的零頭 {amount}', { amount: money(p.marketValue, 2) }) : '',
              ].filter(Boolean);
              return extra.length > 1
                ? `<span title="${esc(extra.join('\n'))}">${money(back)}</span>`
                : money(back);
            })(),
            // 配息 + 價差 = 損益. Without the split, a bond that collected more in
            // coupons than it lost on principal is indistinguishable from one
            // that simply went up: a bond that took 12,000 of coupons and gave back
            // 300 of price shows a 損益 of 11,700 that says neither.
            p.income !== D.ZERO ? `<span class="up">${money(p.income)}</span>` : '<span class="dim">—</span>',
            `<span class="${signClass(p.totalGain - p.income)}">${money(p.totalGain - p.income)}</span>`,
            `<span class="${signClass(p.totalGain)}">${money(p.totalGain)}</span>`,
            p.simpleReturn === null ? '<span class="dim">—</span>' : `<span class="${signClass(p.totalGain)}">${pct(p.simpleReturn)}</span>`,
            heldFor(p.holdingYears),
            annualised(p),
            esc(p.currency),
            `<span class="dim tiny nb">${esc(p.firstFlow ?? '')}${p.lastFlow && p.lastFlow !== p.firstFlow ? `<br>→ ${esc(p.lastFlow)}` : ''}</span>`,
          ]),
          ['', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r', '', ''],
          true,
          (() => {
            const col = (pick: (p: (typeof closedRows)[number]) => D.Dec) =>
              D.sum(list.map((x) => toBase(pick(x), x.currency)));
            const inc = col((x) => x.income);
            const tag = (t: string) => `<span class="tag">${t}</span>`;
            const T2 = (k: string, html: string) => `<span data-t="${k}">${html}</span>`;
            return [
              T2('n', `${t('合計')} <span class="dim tiny">${BASE}</span>`),
              tag('A') + T2('inv', totalCell(list, (x) => x.invested, (v) => money(v))),
              tag('B') + T2('back', totalCell(list, (x) => x.withdrawn + x.paidOut + x.marketValue, (v) => money(v))),
              tag('C') +
                T2('inc', inc !== D.ZERO
                  ? totalCell(list, (x) => x.income, (v) => `<span class="up">${money(v)}</span>`)
                  : '<span class="dim">—</span>'),
              tag('D') +
                T2('price', totalCell(list, (x) => x.totalGain - x.income, (v) => `<span class="${signClass(v)}">${money(v)}</span>`)),
              tag('E') +
                T2('gain', totalCell(list, (x) => x.totalGain, (v) => `<span class="${signClass(v)}">${money(v)}</span>`)),
              '',
              '',
              '',
              '',
              '',
            ];
          })(),
        ),
        // card() escapes the hint -- it is plain text by design. The <b> and <sup>
        // that used to be in here rendered as literal angle brackets on the page.
        // The explanation they carried now lives in the note below, which is raw HTML.
        tn('{n} 個部位 · 損益 {amount} {base}', list.length, { amount: money(gain), base: BASE }) +
          (curs.length > 1 ? ` · ${curs.join(' / ')}` : '') +
          t(' · 點欄位標題排序'),
      );
        })
        .join('') +
      (() => {
        // Two exact readings of the same number. B is everything that came back
        // -- transferred out, paid to a bank, or still sitting there as dust --
        // so the cash-flow reading needs no reconciling terms. Carrying those as
        // separate letters gave a small rounding scrap the same billing as the
        // real distributions, and both were noise once B was defined
        // to mean what it says.
        const col = (pick: (p: (typeof closedRows)[number]) => D.Dec) =>
          D.sum(closedRows.map((x) => toBase(pick(x), x.currency)));
        const A = col((x) => x.invested);
        const B = col((x) => x.withdrawn + x.paidOut + x.marketValue);
        const C = col((x) => x.income);
        const Dp = col((x) => x.totalGain - x.income);
        const E = col((x) => x.totalGain);
        const paid = col((x) => x.paidOut);
        const dust = col((x) => x.marketValue);
        const op = (o: string) => `<span class="op">${o}</span>`;
        const L = (t: string) => `<b>${t}</b>`;
        return (
          `<p class="formula"><span class="feq">${L('B')} ${op('−')} ${L('A')} ${op('=')} ${L('E')}</span>` +
          `<span class="dim">${money(B, 2)} ${op('−')} ${money(A, 2)} ${op('=')} <b>${money(E, 2)}</b></span></p>` +
          `<p class="formula"><span class="feq">${L('C')} ${op('+')} ${L('D')} ${op('=')} ${L('E')}</span>` +
          `<span class="dim">${money(C, 2)} ${op('+')} ${money(Dp, 2)} ${op('=')} <b>${money(E, 2)}</b></span></p>` +
          note(
            `<div>${t('<b>下面這兩行是所有已平倉部位的加總</b>，不分類別 ——上面每張卡的合計是那一類自己的。')}</div>` +
              `<div>${t('<b>B − A ＝ E</b>：拿回來的減掉投入的就是損益。<b>「取回」是拿回來的全部</b> —— 轉出去的、發到銀行沒經過基金帳戶的配息（{paid}）、以及平倉後帳上沒掃掉的零頭（{dust}）。游標移到每一列的「取回」上會看到拆解。', { paid: money(paid, 0), dust: money(dust, 0) })}</div>` +
              `<div>${t('<b>C ＋ D ＝ E</b>：同一個損益換另一個角度看 —— 配息加價差。三檔到期的債券配息 {coupons}、價差是負的 —— 買在溢價，靠票息扛回來。', { coupons: money(col((x) => (x.assetClass === 'bond' ? x.income : D.ZERO)), 0) })}</div>` +
              `<div>${t('<b>各列是原幣，合計是 {base}</b> —— 那幾欄用眼睛加不會等於合計，游標移到合計數字上會顯示換算過程。', { base: BASE })}` +
              `${[...new Set(closedRows.map((p) => p.currency))]
                .sort()
                .map((c) => {
                  const r = fx.get(c);
                  const d = fxInfo.get(c)?.date;
                  return c === BASE ? `${c} 1` : `${c} ${r ? D.format(r, 4) : '?'}${d ? t('（{date}）', { date: d }) : ''}`;
                })
                .join(' · ')}</div>` +
              `<div>${t('<b>「報酬率」是總共賺賠多少，「年化」是換算成一年的複利速度</b> —— 一個月賺 10% 不是一年 120%，是 1.1<sup>12</sup>−1 = 213.8%。持有不到一個月的會變淡，那種年化只是把幾天的漲跌複利放大。')}</div>` +
              `<div class="dim tiny">${t('合計那五格顯示到整數、公式這兩行到分，底層是 9 位小數的定點數 —— 所以照著印出來的數字加，最後一分可能差 1。')}</div>`,
          )
        );
      })()
    : ''
}

${card(
  t('依類別'),
  table(
    [t('類別 / 幣別'), t('投入'), t('市值'), t('總損益'), t('報酬率')],
    [...byClass]
      .sort()
      .map(([k, e]) => [
        esc(k),
        money(e.inv),
        money(e.mv),
        `<span class="${signClass(e.gain)}">${money(e.gain)}</span>`,
        e.inv !== 0n ? `<span class="${signClass(e.gain)}">${pct(D.div(e.gain, e.inv))}</span>` : '—',
      ]),
    ['', 'r', 'r', 'r', 'r'],
  ),
  t('未跨幣別換算'),
)}

${note(
  `<div>${t('<b>XIRR 顯示「未滿一年」</b>：年化會把兩個月的波動放大成整年的數字，講的是日曆不是投資，請看總報酬。')}</div>` +
    `<div>${t('<b>員工配股</b>：股數只記在備註文字裡，帳本無完整取得成本，故不計報酬率。報稅上成本基礎為各次配股當日市值。')}</div>`,
)}`;
}

/* ------------------------------------------------------------------ 債券 */


/**
 * Postings already written, with a way to undo one.
 *
 * Shared by the bond page and the dividend calendar because the mistake is the
 * same on both: a coupon or a dividend is two to four rows, and until pair_id
 * was set on them, deleting the income row left the sweep behind -- cash
 * appearing inside a holding account with nothing to explain it.
 *
 * data-static-omit: the static demo has no delete button, so the words about
 * pressing it go with it; how many entries each one wrote stays.
 */
function postedPanel(db: DB, classes: string[], title: string, back: string, month?: string): string {
  const groups: PostedGroup[] = postedGroups(db, classes, 20, month);
  if (!groups.length) return '';
  return card(
    title,
    table(
      [t('入帳日'), t('項目'), tc('field', '帳戶'), t('淨額'), '', ''],
      groups.map((g) => [
        `<b>${esc(g.date)}</b>` +
          (g.dates.length > 1
            ? `<br><span class="dim tiny">${t('另有 {dates}', { dates: esc(g.dates.filter((d) => d !== g.date).join(listSep())) })}</span>`
            : ''),
        clip(g.label, 30),
        accountLink(g.accountId, g.account),
        `${money(g.net, 2)} <span class="dim tiny">${esc(g.currency)}</span>`,
        g.rows > 1 ? `<span class="dim tiny">${tn('這次入帳寫了 {n} 筆', g.rows)}<span data-static-omit><br>${t('會一起刪')}</span></span>` : '',
        `<form method="post" action="/delete" style="display:inline"
               data-confirm="${esc(t('刪掉 {date} 這次入帳？', { date: g.date }) + (
                 g.rows > 1 ? tn('會一併刪掉 {n} 筆（含撥進銀行那一腿）。', g.rows) : ''
               ))}">
           <input type="hidden" name="id" value="${g.id}">
           <input type="hidden" name="back" value="${esc(back)}">
           <button type="submit" class="rowact">${rowIcon('delete')}</button></form>`,
      ]),
      ['', '', '', 'r', '', ''],
    ) +
      `<div data-static-omit>${note(
        `<div>${t('刪掉的是<b>整次入帳</b> —— 配息／票息一次寫兩到四筆（收入、稅費、撥進銀行、配股），只刪其中一筆會讓錢卡在持股帳戶裡，而且對不出來。')}</div>` +
          `<div class="dim tiny">${t('刪掉之後這一期會重新出現在上面的待入帳清單，可以改金額重記。')}</div>`,
      )}</div>`,
    undefined,
    'posted',
    undefined,
    t('記錯了可以整組刪掉'),
  );
}

/** The category a role posts to, for prose; the 「未對應」 text when there is none. */
function roleTarget(db: DB, role: Role): string {
  return esc(postingCategory(db, role)?.fullName ?? unmappedMessage(role));
}

/**
 * The coupon to-do, its skipped periods and what was posted, for one page:
 * bonds on /bonds, structured notes on /structured. Same list, same posting
 * (coupons.ts); `back` brings each form back to the page it was sent from.
 */
export function couponCards(db: DB, kind: 'bond' | 'structured', q?: URLSearchParams): string {
  const bond = kind === 'bond';
  const back = bond ? '/bonds' : '/structured';
  const posted = q?.get('posted');
  const cErr = q?.get('error');
  // Coupons whose date has passed with nothing booked. The contract amount is
  // prefilled and editable: an issuer may pay 255.20 against a contract
  // 255.00, and withholding tax is deducted at source and named nowhere in it.
  const today = new Date().toISOString().slice(0, 10);
  const due = dueCoupons(db, { lookaheadDays: 45 }).filter((c) => c.kind === kind);
  const banks = db
    .prepare(
      `SELECT id, name, currency FROM accounts
        WHERE asset_class = 'cash' AND is_closed = 0 AND deposit = 1 ORDER BY name`,
    )
    .all() as Array<{ id: number; name: string; currency: string }>;
  const dueCard = due.length
    ? card(
        bond ? t('待入帳票息') : t('待入帳配息'),
        table(
          [t('配息日'), t('預計入帳'), bond ? tc('col', '債券') : t('商品'), bond ? t('合約金額') : t('配息金額'), t('狀態'), t('入帳日'), t('稅費'), t('撥入'), '', ''],
          due.map((c: DueCoupon) => [
            `<b>${esc(c.date)}</b>`,
            // Shown, not just used. The status column counts against this date and
            // not against 配息日, and with only 配息日 on screen the row read
            // "2026-08-15 · 還有 8 天" -- a date that has already passed next to a
            // countdown, with nothing to connect them.
            `<span class="nb">${esc(c.expected)}</span>` +
              (c.expected !== c.date ? `<br><span class="dim tiny">${t('依此檔入帳歷史')}</span>` : ''),
            esc(c.account),
            // An input, not text: the hint has always said 金額可改, and a range
            // accrual's figure is only an estimate, an exit month's a proration.
            `<input form="cp${c.accountId}-${c.date}" type="text" name="gross" inputmode="decimal" value="${esc(
              D.toString(c.amount, 2),
            )}" required style="width:7em"> <span class="dim tiny">${esc(c.currency)}</span>` +
              `<br><span class="dim tiny">${t('年化 {rate}%', { rate: D.format(D.mul(c.rate, D.parse('100')), 2) })}</span>` +
              (c.note ? `<br><span class="dim tiny">${esc(c.note)}</span>` : ''),
            c.days >= 0
              ? `<span class="flag">${tn('預計入帳日已過 {n} 天', c.days)}</span>`
              : `<span class="dim">${tn('預計還有 {n} 天', -c.days)}</span>`,
            `<input form="cp${c.accountId}-${c.date}" type="date" name="date" value="${esc(
              c.days >= 0 ? new Date().toISOString().slice(0, 10) : c.expected,
            )}" required>`,
            `<input form="cp${c.accountId}-${c.date}" type="text" name="fee" inputmode="decimal" value="0" style="width:5.5em">`,
            `<select form="cp${c.accountId}-${c.date}" name="toAccountId" required>` +
              banks
                .filter((b) => b.currency === c.currency)
                .map(
                  (b) =>
                    `<option value="${b.id}"${b.id === c.sweepAccountId ? ' selected' : ''}>${esc(b.name)}</option>`,
                )
                .join('') +
              '</select>',
            `<form method="post" action="/bonds/coupon" id="cp${c.accountId}-${c.date}">` +
              `<input type="hidden" name="accountId" value="${c.accountId}">` +
              `<input type="hidden" name="couponDate" value="${esc(c.date)}">` +
              `<input type="hidden" name="back" value="${back}">` +
              // Locked only before the contractual date, when the money cannot
              // exist yet. NOT before 預計入帳: that is an estimate, and issuers
              // do sometimes pay a day early. Blocking a coupon that has
              // actually landed is worse than offering a button too soon.
              `<button type="submit"${
                c.date > today ? ` disabled title="${t('配息日還沒到')}"` : ''
              }>${t('過帳')}</button></form>`,
            // 過帳 was the only way off this list, and a coupon that is never
            // coming -- missed, defaulted, or already recorded somewhere this
            // app cannot match -- had no exit at all. It is a skip and not a
            // delete: the calendar is computed from the bond's own terms, so the
            // period still exists and still counts in the forecast.
            `<form method="post" action="/bonds/skip" style="display:inline"
                   data-prompt="${esc(t('跳過 {account} {date} 這一期的原因？\n（會記在帳本裡，之後可以還原）', { account: c.account, date: c.date }))}" data-prompt-field="reason">
               <input type="hidden" name="accountId" value="${c.accountId}">
               <input type="hidden" name="couponDate" value="${esc(c.date)}">
               <input type="hidden" name="reason" value="">
               <input type="hidden" name="back" value="${back}">
               <button type="submit" class="rowact" title="${t('這一期不會來，跳過')}">${rowIcon('skip')}</button></form>`,
          ]),
          ['', '', '', 'r', '', '', 'r', '', '', ''],
          true,
        ),
        tn('{n} 期預計入帳日已過 · ', due.filter((c: DueCoupon) => c.days >= 0).length) +
          t('預計入帳日是用這一檔自己的入帳歷史推的，錢實際到了就可以過帳 · 金額可改，稅費預設 0') +
          (bond ? '' : t(' · 提前出場那一期按天數比例，請照銀行入帳金額改')),
        'due',
      )
    : '';

  // The other half of 待入帳: what has already been posted, and a way to undo one.
  const postedCard = bond
    ? postedPanel(db, ['bond'], t('最近入帳的票息'), '/bonds#posted')
    : postedPanel(db, ['structured'], t('最近入帳的配息'), '/structured#posted');

  // Skipped periods stay on the page. A skip that vanished would be income
  // silently missing from the book with the reason living only in someone's
  // memory -- which is the failure this table exists to prevent, not cause.
  const skips = listCouponSkips(db).filter((k) => k.kind === kind);
  const skipCard = skips.length
    ? card(
        bond ? t('跳過的票息') : t('跳過的配息'),
        table(
          [t('配息日'), bond ? tc('col', '債券') : t('商品'), t('原因'), t('跳過時間'), ''],
          skips.map((k) => [
            `<b>${esc(k.couponDate)}</b>`,
            accountLink(k.accountId, k.account),
            esc(k.reason),
            `<span class="dim tiny">${esc(k.skippedAt.slice(0, 10))}</span>`,
            `<form method="post" action="/bonds/unskip" style="display:inline"
                   data-confirm="${esc(t('把 {date} 這一期放回待入帳清單？', { date: k.couponDate }))}">
               <input type="hidden" name="accountId" value="${k.accountId}">
               <input type="hidden" name="couponDate" value="${esc(k.couponDate)}">
               <input type="hidden" name="back" value="${back}">
               <button type="submit" class="rowact" title="${t('放回待入帳')}">${rowIcon('post')}</button></form>`,
          ]),
          ['', '', '', '', ''],
        ),
        tn('{n} 期跳過了 · 這些錢沒有進帳本，按右邊可以放回清單', skips.length),
        'skipped',
      )
    : '';

  return (
    (posted
      ? note(
          bond
            ? t('<b>已過帳</b>：寫了 {n} 筆。票息、稅費、撥款各一列。', { n: esc(posted) })
            : t('<b>已過帳</b>：寫了 {n} 筆。配息、稅費、撥款各一列。', { n: esc(posted) }),
        )
      : '') +
    (cErr ? note(t('<b>沒有過帳</b>：{error}', { error: esc(cErr) })) : '') +
    dueCard +
    skipCard +
    postedCard
  );
}

export function bondsPage(db: DB, q?: URLSearchParams): string {
  const bs = bondViews(db);
  const byCur = new Map<string, { cost: D.Dec; mv: D.Dec; income: D.Dec; coupons: D.Dec }>();
  for (const b of bs) {
    const e = byCur.get(b.currency) ?? { cost: D.ZERO, mv: D.ZERO, income: D.ZERO, coupons: D.ZERO };
    e.cost += b.cost;
    e.mv += b.marketValue ?? b.cost;
    e.income += b.annualIncome;
    e.coupons += b.couponsReceived;
    byCur.set(b.currency, e);
  }
  const missing = bs.filter((b) => !b.maturity_date || !b.market_price);
  const publicOn = sourceEnabled('public');

  return `
<h1>${t('債券')}</h1>
<p class="sub">${t('票息由帳本實際配息反推，到期日與識別碼查證取得 · 點發行人可修改條件')}</p>
${bondsWithoutTerms(db)}
${couponCards(db, 'bond', q)}
${card(
  t('到期階梯'),
  table(
    [t('到期'), t('發行人'), t('面額'), t('票息'), t('頻率'), t('市價'), t('市值'), t('未實現'), 'YTM', t('幣')],
    bs.map((b) => [
      b.maturity_date ? esc(b.maturity_date) : `<span class="flag">${t('未知')}</span>`,
      `<a href="/bonds/edit?account=${b.account_id}">${esc(b.issuer)}</a>` +
        (b.identifier ? ` <span class="dim tiny">${esc(b.identifier)}</span>` : ''),
      money(b.face),
      pct(b.coupon_rate ? D.parse(b.coupon_rate) : null, 2),
      b.coupon_frequency === 4 ? t('每季') : t('半年'),
      (b.market_price ? esc(b.market_price) : '<span class="dim">—</span>') +
        (b.quote_url && !publicOn
          ? `<br><span class="pill" title="${esc(disabledReason('public'))}">${t('價格來源未啟用')}</span>`
          : ''),
      b.marketValue ? money(b.marketValue) : '<span class="dim">—</span>',
      b.unrealised ? `<span class="${signClass(b.unrealised)}">${money(b.unrealised)}</span>` : '—',
      b.ytm ? pct(b.ytm, 2) : '<span class="dim">—</span>',
      esc(b.currency),
    ]),
    ['', '', 'r', 'r', '', 'r', 'r', 'r', 'r', ''],
  ),
)}

${card(
  t('合計'),
  table(
    [t('幣別'), t('成本'), t('市值'), t('未實現'), t('年配息'), t('已收配息')],
    [...byCur].map(([cur, e]) => [
      `<b>${esc(cur)}</b>`,
      money(e.cost),
      money(e.mv),
      `<span class="${signClass(e.mv - e.cost)}">${money(e.mv - e.cost)}</span>`,
      money(e.income),
      money(e.coupons),
    ]),
    ['', 'r', 'r', 'r', 'r', 'r'],
  ),
)}

${
  missing.length
    ? note(
        `<div><b>${t('待補')}</b></div>` +
          missing
            .map(
              (b) =>
                `<div>${t('{account}：缺 {what}', { account: esc(b.account), what: [!b.maturity_date && tc('label', '到期日'), !b.market_price && tc('label', '市價')]
                  .filter(Boolean)
                  .join(listSep()) })}${b.note ? ` — ${esc(b.note)}` : ''}</div>`,
            )
            .join(''),
      )
    : ''
}

${card(
  t('資料來源'),
  table(
    [tc('col', '債券'), t('條件來源'), ''],
    bs.map((b) => [
      accountLink(b.account_id, b.account),
      `<span class="dim tiny">${esc(b.source)}</span>`,
      `<a class="rowact" href="/bonds/edit?account=${b.account_id}" title="${t('修改條件')}">${rowIcon('edit')}</a>`,
    ]),
  ),
  t('每一檔的票息與到期日怎麼來的'),
)}`;
}

/* ------------------------------------------------------------------ 配息 */

/**
 * What is actually inside one asset class.
 *
 * The members come from `computeAllocation`, not from a fresh query, so the
 * lines here always add up to the figure on the dashboard. Re-deriving them
 * would drift the moment either valuation changes.
 */
export function classPage(db: DB, q: URLSearchParams): string {
  const BASE = baseCurrency(db);
  // `on`: a past date, from a month held on the dashboard's 淨值走勢. The same
  // computation as today's, as of that day, and valued as the curve values it
  // (a holding quoted only later takes its earliest quote, and says so), so it
  // agrees with the curve's month-end class by class. Today or later is just today.
  const raw = q.get('on') ?? '';
  const on = isDate(raw) && raw < new Date().toISOString().slice(0, 10) ? raw : null;
  const a = on ? computeAllocation(db, on, { earliestPrice: true }) : computeAllocation(db);
  const code = q.get('code') ?? '';
  const cls = a.byClass.find((c) => c.key === code);
  const self = (c: string) => `/class?code=${encodeURIComponent(c)}${on ? `&on=${on}` : ''}`;
  const when = on
    ? ` · ${t('截至 {date}', { date: on })} · <a href="/class?code=${encodeURIComponent(code)}">${t('回到今天')}</a>`
    : '';
  if (!cls) {
    return `<h1>${tc('one', '資產類別')}</h1><p class="sub">${t('找不到「{code}」。', { code: esc(code) })}${when}</p>` +
      card(
        t('全部類別'),
        bars(
          a.byClass.map((x, i) => ({
            label: x.label,
            value: num(x.base),
            note: pct(x.share),
            slot: i,
            href: self(x.key),
          })),
        ),
      );
  }
  const members = a.members.filter((m) => m.classKey === code);
  const total = D.sum(members.map((m) => m.base));
  const KIND: Record<string, string> = { security: t('證券'), cash: t('帳戶餘額'), property: t('不動產'), loan: t('貸款') };
  const byCur = new Map<string, D.Dec>();
  for (const m of members) byCur.set(m.currency, (byCur.get(m.currency) ?? D.ZERO) + m.native);

  return `
<h1>${esc(cls.label)}</h1>
<p class="sub">${tn('{n} 筆 · 占總資產 {pct} · <a href="/allocation">回資產配置</a> · <a href="/">回總覽</a>', members.length, { pct: pct(cls.share) })}${when}</p>

<section class="card"><div class="hero">
  ${tile(t('合計'), money(total) + ` ${BASE}`)}
  ${tile(t('占總資產'), pct(cls.share))}
  ${tile(t('筆數'), String(members.length))}
</div></section>

${card(
  t('組成'),
  table(
    [t('項目'), t('種類'), t('原幣'), t('換算 {base}', { base: BASE }), t('占本類')],
    members.map((m) => [
      (m.accountId ? accountLink(m.accountId, m.label) : `<b>${esc(m.label)}</b>`) +
        (m.detail ? `<br><span class="dim tiny">${esc(m.detail)}</span>` : '') +
        (m.estimatedFrom
          ? `<br><span class="warnish tiny">${t('當時還沒有報價，用最早的 {date} 報價往回推估', { date: m.estimatedFrom })}</span>`
          : ''),
      `<span class="dim tiny">${esc(KIND[m.kind] ?? m.kind)}</span>`,
      `<span class="${signClass(m.native)}">${money(m.native, 2)}</span> <span class="dim tiny">${esc(m.currency)}</span>`,
      `<span class="${signClass(m.base)}">${money(m.base)}</span>`,
      pct(m.share),
    ]),
    ['', '', 'r', 'r', 'r'],
  ),
  [...byCur].map(([c, v]) => `${c} ${money(v, 0)}`).join(' · '),
)}

${
  // Performance runs to today, so it would not belong to a past date.
  code === 'insurance' && !on
    ? (() => {
        const ps = policyPerformance(db);
        if (!ps.length) return '';
        const xr = (v: number | null) =>
          v === null
            ? '<span class="dim">n/a</span>'
            : `<span class="${v >= 0 ? 'up' : 'down'}">${(v * 100).toFixed(2)}%</span>`;
        return card(
          t('保單績效'),
          table(
            [tc('col', '保單'), t('繳費期間'), t('總保費'), t('已領現金'), t('保單內增值'), t('目前價值'), t('總報酬'), t('單純報酬'), 'XIRR'],
            ps.map((p) => [
              accountLink(p.accountId, p.name) +
                `<br><span class="dim tiny">${esc(p.valueBasis)}</span>`,
              `<span class="dim tiny">${esc(p.firstPremium)}<br>~ ${esc(p.lastPremium)}</span>`,
              `${money(p.premiums)} <span class="dim tiny">${esc(p.currency)}</span>`,
              p.received > 0n ? money(p.received) : '<span class="dim">—</span>',
              p.accrued > 0n ? money(p.accrued) : '<span class="dim">—</span>',
              p.value > 0n ? money(p.value) : `<span class="dim">${t('已結清')}</span>`,
              `<span class="${signClass(p.gain)}">${money(p.gain)}</span>`,
              pct(p.simple),
              xr(p.xirr),
            ]),
            ['', '', 'r', 'r', 'r', 'r', 'r', 'r', 'r'],
          ),
          t('保費為流出、領回與目前價值為流入，XIRR 是資金加權報酬'),
        ) +
          note(
            `<div>${t('<b>XIRR 才是你這筆錢的報酬率</b>，保險公司說的利率不是。保單宣告或預定的利率是「已累積保單價值準備金」的利率 —— 保費分年繳、前幾年還要吸收附加費用，投保人自己的 XIRR 通常比它低。')}</div>` +
              `<div>${t('<b>保單內增值不是現金。</b>儲蓄型保單的增值複利留在保單裡，要解約或到期才拿得到；有現金撥回的保單則是真的定期進銀行。')}</div>` +
              `<div class="dim tiny">${t('到期與解約領回是<b>轉帳</b>不是收入 —— 只算收入的話，一張已到期領回的保單會顯示接近 −100% 的報酬，即使它實際上領回的比繳的多。')}</div>`,
          );
      })()
    : ''
}

${note(
  `<div>${t('這裡的每一列都是<b>總覽那個數字的組成</b> — 加總必然等於上面的合計，因為它們出自同一次計算，不是重新查一次。')}</div>` +
    `<div class="dim tiny">${t('證券按市價、債券按市價、帳戶按餘額、不動產按估值、貸款按未償餘額。同一個帳戶可能同時出現持股與現金兩列，那是兩種不同的部位。')}</div>`,
)}
`;
}

export function incomePage(db: DB, q?: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const hist = incomeHistory(db, 25);
  const byPeriod = new Map<string, D.Dec>();
  for (const h of hist) if (h.base !== null) byPeriod.set(h.period, (byPeriod.get(h.period) ?? D.ZERO) + h.base);
  const histRows = [...byPeriod].sort();
  const events = incomeForecast(db, 12);
  const months = forecastByMonth(events);
  // Rule 2: a currency with no rate is left out of every converted figure and named here.
  const missing = [...new Set([...unconvertedCurrencies(hist), ...unconvertedCurrencies(events)])];
  // The dashboard card links here: a month from one of its bars, a basis from
  // one of its tiles. Only the 明細 table narrows -- the tiles and charts above
  // keep showing the whole twelve months, because the point of arriving here is
  // to see the chosen slice against the total, not instead of it.
  const monthFilter = q?.get('month') ?? '';
  const basisFilter = q?.get('basis') ?? '';
  // The 可動用現金 tile: rows that land in a spendable account, which leaves out
  // the insurance accrual that compounds inside the policy.
  const cashFilter = q?.get('cash') === '1';
  const error = q?.get('error') ?? '';
  const posted = q?.get('posted') ?? '';
  const today = new Date().toISOString().slice(0, 10);
  const shown = events.filter(
    (e) =>
      (!monthFilter || e.date.slice(0, 7) === monthFilter) &&
      (!basisFilter || e.basis === basisFilter) &&
      (!cashFilter || e.cash),
  );
  const filtered = Boolean(monthFilter || basisFilter || cashFilter);
  const accountIds = new Map(
    (db.prepare('SELECT id, name FROM accounts').all() as Array<{ id: number; name: string }>).map((a) => [
      a.name,
      a.id,
    ]),
  );
  const total = D.sum(months.map((m) => m.total));
  const contracted = D.sum(months.map((m) => m.contracted));
  // Same panel as the bond page: dividends post as a group too, and the sweep
  // leg is the one that gets orphaned when a single row is deleted.
  // Arriving from a month on the dashboard means "what about October": the
  // newest twenty postings span three months and buried the one that was asked
  // about under August and September.
  const postedCard = monthFilter
    ? postedPanel(db, ['equity', 'fund'], t('{month} 已入帳的配息', { month: monthFilter }), `/income?month=${monthFilter}#posted`, monthFilter)
    : postedPanel(db, ['equity', 'fund'], t('最近入帳的配息'), '/income#posted');

  return `
<h1>${t('配息與利息')}</h1>
<p class="sub">${t('含發到銀行帳戶的配息 · 全部換算為 {base}', { base: BASE })}</p>
${
  // With no distribution role assigned, payouts filed only by category (into a
  // bank account) are counted nowhere: say so instead of showing a low total.
  DISTRIBUTION_ROLES.some((r) => isMapped(db, r))
    ? ''
    : note(t('<b>這些數字不完整</b>：{unmapped}（以及債券票息、結構型商品配息、保單配息中用得到的）。只靠分類認得的配息目前沒有算進來。', { unmapped: unmappedHtml('dividend') }))
}
${
  missing.length
    ? note(t('<b>這些數字不完整</b>：{currencies} 沒有匯率，該幣別的配息沒有計入任何 {base} 合計（明細裡顯示「—」）。', { currencies: missing.map(esc).join(listSep()), base: BASE }))
    : ''
}

<section class="card"><div class="hero">
  ${tile(t('未來 12 個月'), money(total) + ` ${BASE}`, '', '/income#detail')}
  ${tile(t('其中可動用現金'), money(D.sum(months.map((m) => m.cash))), '', '/income?cash=1#detail')}
  ${tile(t('已約定（債券票息）'), money(contracted), '', '/income?basis=contracted#detail')}
  ${tile(t('推估（基金/股票）'), money(total - contracted), '', '/income?basis=projected#detail')}
  ${tile(t('過去 12 個月實收'), money(D.sum(histRows.slice(-12).map(([, v]) => v))), '', '/income/received')}
</div></section>

${postedCard}


${(() => {
  const rows = dividendCalendar(db);
  const { overall } = payLags(db);
  const flight = rows.filter((r) => r.status === 'in_flight');
  const soon = rows.filter((r) => r.status === 'upcoming');
  if (!flight.length && !soon.length) return '';
  // Every bank the dividends have actually gone to, commonest first, so the
  // default is the one used most often rather than a hard-coded id.
  const banks = db
    .prepare(
      `SELECT a.id, a.name, COUNT(t.id) AS n FROM accounts a
         LEFT JOIN transactions t ON t.to_account_id = a.id AND t.type = 'transfer'
              AND t.date >= date('now', '-3 years')
              AND EXISTS (SELECT 1 FROM accounts f WHERE f.id = t.account_id AND f.asset_class = 'equity')
        WHERE a.asset_class = 'cash' AND a.is_closed = 0 AND a.currency = 'TWD'
        GROUP BY a.id ORDER BY n DESC, a.name`,
    )
    .all() as Array<{ id: number; name: string; n: number }>;
  const bankOptions = banks
    .map((b) => `<option value="${b.id}">${esc(b.name)}</option>`)
    .join('');

  const cols = [t('除息日'), tc('col', '股票'), t('除息日持股'), t('每股'), t('預估現金'), t('配股'), t('預估入帳'), t('依據')];
  const aligns = ['', '', 'r', 'r', 'r', 'r', '', ''];
  const cells = (r: CalendarRow) => [
    `<b>${esc(r.exDate.slice(5))}</b> <span class="dim tiny">${esc(r.exDate.slice(0, 4))}</span>`,
    r.accountId ? accountLink(r.accountId, r.security) : esc(r.security),
    `${money(r.shares)} <span class="dim tiny">${t('股')}</span>`,
    D.format(r.cashPerShare, 4),
    `<b>${money(r.cash)}</b>`,
    r.bonusShares > 0n ? t('{n} 股', { n: money(r.bonusShares) }) : '<span class="dim">—</span>',
    r.estimatedPayDate ? esc(r.estimatedPayDate) : '<span class="dim">—</span>',
    r.lagSamples
      ? `<span class="dim tiny">${t('這檔 {days} 天 · {n} 次', { days: String(r.lagDays), n: r.lagSamples })}</span>`
      : `<span class="dim tiny">${t('全體中位 {days} 天', { days: r.lagDays ?? '—' })}</span>`,
  ];

  /**
   * Hand-rolled rather than `table()`, because the posting form needs a row of
   * its own spanning every column. Squeezed into a ninth cell it took so much
   * width that a long security name wrapped to one character per line.
   *
   * Only rows that have already gone ex-dividend get a form: before the ex-date
   * nothing is owed yet and the share count can still change.
   */
  const calTable = (list: CalendarRow[], postable: boolean) =>
    '<div class="wrap"><table><thead><tr>' +
    cols.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    list
      .map((r) => {
        const main =
          `<tr${postable ? ' class="nb-row"' : ''}>` +
          cells(r)
            .map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`)
            .join('') +
          '</tr>';
        if (!postable) return main;
        return (
          main +
          `<tr class="postrow"><td colspan="${cols.length}">
             <form method="post" action="/income/post" class="postform">
               <input type="hidden" name="securityId" value="${r.securityId}">
               <input type="hidden" name="exDate" value="${esc(r.exDate)}">
               <input type="hidden" name="bonusShares" value="${esc(D.toString(r.bonusShares, 4))}">
               <label>${t('入帳日')} <input type="date" name="date" value="${esc(r.estimatedPayDate ?? today)}"></label>
               <label>${t('配息')} <input type="text" name="gross" inputmode="decimal" size="9"
                      value="${esc(D.format(r.cash, 0).replace(/,/g, ''))}"></label>
               <label>${tc('field', '手續費')} <input type="text" name="fee" inputmode="decimal" size="6" value="10"
                      title="${t('含二代健保補充保費。會記成獨立一列')}"></label>
               <label>${tc('field', '匯入')} <select name="toAccountId">${bankOptions}</select></label>
               ${
                 r.bonusShares > 0n
                   ? `<span class="pill">${t('另配股 {n} 股', { n: money(r.bonusShares) })}</span>`
                   : ''
               }
               <button type="submit" class="primary">${t('過帳')}</button>
               <span class="dim tiny">${t('淨額進銀行，手續費另記一列')}</span>
             </form>
           </td></tr>`
        );
      })
      .join('') +
    '</tbody></table></div>';
  const sum = (l: CalendarRow[]) => D.sum(l.map((r) => r.cash));
  return card(
    t('台股配息行事曆'),
    (error ? note(t('<b>沒有過帳</b>：{error}', { error: esc(error) })) : '') +
      (posted ? note(t('<b>已過帳</b>：寫了 {n} 筆，往下看「明細」或該檔的帳戶頁。', { n: esc(posted) })) : '') +
      (flight.length
        ? `<h3 style="font-size:13px;margin:4px 0 8px">${t('已除息、還沒入帳 · 合計 {amount} TWD', { amount: money(sum(flight)) })}</h3>` +
          calTable(flight, true)
        : '') +
      (soon.length
        ? `<h3 style="font-size:13px;margin:20px 0 8px">${t('尚未除息 · 合計 {amount} TWD', { amount: money(sum(soon)) })}</h3>` + calTable(soon, false)
        : '') +
      note(
        `<div>${t('<b>除息日是公告的，發放日不是</b> — 三個公開資料源都沒有發放日欄位。預估入帳日是用你自己的紀錄推的：除息到入帳的中位數 {days} 天，有多次紀錄的個股用它自己的落差。', { days: overall ?? '—' })}</div>` +
          `<div>${t('持股數取<b>除息日當下</b>而非現在 — 除息後才買進不會配到，除息後賣掉仍然領得到。')}</div>` +
          `<div>${t('<b>過帳會寫三筆</b>：配息毛額記在持股帳戶（分類 {dividend}）、手續費記成獨立一列（{fee}）、淨額轉進你選的銀行。有配股再多一筆 add_shares，成本 0。<b>金額與手續費都可以當場改</b> —— 券商會進位到元，二代健保補充保費（單筆 2 萬以上 2.11%）也在這裡填。', { dividend: roleTarget(db, 'dividend'), fee: roleTarget(db, 'investment_fee') })}</div>` +
          `<div>${t('過完帳這一列會自己從「還沒入帳」消失 —— 沒有另外記一個旗標，寫進去的那筆收入<b>就是</b>入帳紀錄。')}</div>` +
          `<div class="dim tiny">${t('除息日與金額來自 Yahoo（已發生）與證交所／櫃買中心除權除息預告表（未發生）。配股按台股面額 10 元換算成股數。')}</div>`,
      ),
    t('你持有的台股什麼時候除息、大概什麼時候入帳'),
  );
})()}

${card(
  t('已收（近 25 個月）'),
  lineChart([{ name: t('實收'), points: histRows.map(([p, v]) => ({ x: p.slice(2), y: num(v) })) }], {
    id: 'inc',
    height: 200,
  }),
)}

${card(
  t('未來 12 個月現金流曆'),
  bars(
    months.map((m) => ({
      label: m.month,
      value: num(m.total),
      slot: m.contracted > 0n ? 0 : 2,
      note: m.contracted > 0n ? t('債息 {amount}', { amount: compact(num(m.contracted)) }) : t('推估'),
    })),
  ) +
    `<p class="sub" style="margin:14px 0 0">${t('\n      <b>已約定</b> = 債券票息，利率與到期日已知，是算術不是預測。\n      <b>推估</b> = 基金與股票配息，依過去 12 個月重現，不是承諾。')}</p>`,
)}

${card(
  filtered
    ? t('明細 · {filters}', { filters: esc(
        [monthFilter, basisFilter === 'contracted' ? t('已約定') : basisFilter ? t('推估') : '', cashFilter ? t('可動用現金') : '']
          .filter(Boolean)
          .join(' · '),
      ) })
    : t('明細'),
  (filtered
    ? `<p class="sub" style="margin:-4px 0 12px">${tn('{n} 筆，合計\n        <b>{amount} {base}</b>\n        （全部 12 個月是 {total}）· <a href="/income#detail">看全部 {all} 筆</a>', shown.length, { amount: money(sumBase(shown)), base: BASE, total: money(total), all: events.length })}</p>`
    : '') +
    (() => {
      // Which holdings make up the number, before the dated list.
      const by = new Map<string, { n: number; base: D.Dec | null }>();
      for (const e of shown) {
        const g: { n: number; base: D.Dec | null } = by.get(e.source) ?? { n: 0, base: D.ZERO };
        g.n++;
        g.base = g.base === null || e.base === null ? null : g.base + e.base;
        by.set(e.source, g);
      }
      if (by.size < 2) return '';
      const sum = sumBase(shown);
      // Unconvertible sources last, not ranked as if they were worth zero.
      const rows = [...by].sort((a, b) => {
        const x = a[1].base;
        const y = b[1].base;
        if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
        return y > x ? 1 : y < x ? -1 : 0;
      });
      return (
        `<details class="tiny" style="margin:0 0 12px"><summary>${tn('依來源合計（{n} 檔）', by.size)}</summary>` +
        table(
          [t('來源'), t('筆數'), BASE, t('佔比')],
          rows.map(([src, g]) => [
            accountLink(accountIds.get(src), src),
            String(g.n),
            g.base === null ? `<span class="dim" title="${t('沒有匯率')}">—</span>` : money(g.base),
            sum === D.ZERO || g.base === null ? '—' : pct(D.div(g.base, sum)),
          ]),
          ['', 'r', 'r', 'r'],
        ) +
        '</details>'
      );
    })() +
    (shown.length
      ? table(
          [t('日期'), t('來源'), t('金額'), t('幣'), BASE, t('性質')],
          shown.map((e) => [
            // The bond rows show the day the money is expected to land, not the
            // day it is contractually due -- coupons commonly arrive some days after
            // their scheduled day.
            //
            // The working goes in a tooltip rather than under the date: spelled
            // out in the cell it tripled the column's width and the row stopped
            // being scannable, which is the whole job of a calendar.
            e.lagNote
              ? `<span class="nb" title="${esc(e.lagNote)}">${esc(e.date)} <span class="dim">≈</span></span>`
              : esc(e.date),
            accountLink(accountIds.get(e.source), e.source),
            money(e.amount, 2),
            esc(e.currency),
            e.base === null ? `<span class="dim" title="${t('沒有匯率')}">—</span>` : money(e.base),
            // Non-cash rows already say so in their own caveat ("複利計入保單，
            // 不出金 …"), so there is nothing to add here.
            // 已約定 refers to the amount. For a bond the date is not: it is
            // derived from that bond's own receipts, because the contractual day
            // has been wrong on all 25 of them. Saying just 已約定 next to an
            // estimated date claims more than is known.
            (e.basis === 'contracted'
              ? `<span class="pill">${t('金額已約定')}</span>` +
                (e.lagNote ? ` <span class="dim tiny nb">${t('日期推估')}</span>` : '')
              : `<span class="pill">${t('推估')}</span>`) +
              (e.caveat ? ` <span class="dim tiny">${esc(e.caveat)}</span>` : ''),
          ]),
          ['', '', 'r', '', 'r', ''],
        )
      : `<p class="empty">${t('這個條件下沒有排程中的配息')}</p>`),
  filtered ? tn('{shown} / {n} 筆', events.length, { shown: shown.length }) : tn('{n} 筆', events.length),
  'detail',
)}`;
}

/* ------------------------------------------------------------------ 貸款 */

export function loansPage(db: DB, q?: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const today = new Date().toISOString().slice(0, 10);
  const loans = allLoans(db);
  // Per currency: adding a USD loan to a TWD one and calling the sum TWD is the
  // missing-FX-as-1:1 mistake rule 2 forbids.
  const owed = new Map<string, D.Dec>();
  const monthly = new Map<string, D.Dec>();
  const futureInterest = new Map<string, D.Dec>();
  const add = (m: Map<string, D.Dec>, c: string, v: D.Dec) => m.set(c, (m.get(c) ?? D.ZERO) + v);
  const perCur = (m: Map<string, D.Dec>) =>
    m.size ? [...m].map(([c, v]) => `${money(v)} ${c}`).join(' · ') : '—';
  const rows = loans.map((l) => {
    const o = outstanding(l, today);
    const paid = paymentsMade(l, today);
    const sch = schedule(l);
    const left = D.sum(sch.filter((r) => r.date > today).map((r) => r.interest));
    const next = sch.find((r) => r.date > today);
    add(owed, l.currency, o);
    if (next) add(monthly, l.currency, next.principal + next.interest);
    add(futureInterest, l.currency, left);
    const rate = rateAt(l, today);
    return [
      `<b>${accountLink(l.account_id ?? undefined, l.name)}</b>` +
        `<br><span class="dim tiny">${esc(l.lender ?? '')}${l.currency !== BASE ? ` · ${esc(l.currency)}` : ''}</span>`,
      money(D.fromMinor(l.principal)),
      D.toString(D.mul(rate, D.parse('100')), 3) + '%' +
        (l.rates.length ? `<br><span class="dim tiny">${tn('{n} 次調整', l.rates.length)}</span>` : ''),
      `${l.term_months % 12 ? tn('{n} 個月', l.term_months) : tn('{n} 年', l.term_months / 12)}` +
        (l.grace_months ? `<br><span class="dim tiny">${tn('寬限 {n} 月', l.grace_months)}</span>` : ''),
      esc(l.first_payment_date),
      money(next ? next.principal + next.interest : D.fromMinor(l.monthly_payment)),
      `${paid} / ${l.term_months}`,
      `<b>${money(o)}</b>`,
      money(left),
      esc(sch[sch.length - 1]?.date ?? '—'),
      `<a class="rowact" href="/loans/edit?id=${l.id}" title="${t('修改')}">${rowIcon('edit')}</a>`,
    ];
  });

  // Next twelve instalments, split into principal and interest.
  const upcoming = loans
    .flatMap((l) => schedule(l).filter((r) => r.date > today).slice(0, 12).map((r) => ({ ...r, loan: l.name })))
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .slice(0, 18);

  return `
<h1>${t('貸款')}</h1>
<p class="sub">${t('貸款條件在這裡設定，推導出來的數字附有來源說明 · <a href="/loans/edit">新增貸款</a> · <a href="/carry">增貸拿去投資，賺的有沒有比利息多 →</a>')}</p>
${q?.get('deleted') ? note(t('<b>已刪除</b>：{name}', { name: esc(q.get('deleted') ?? '') })) : ''}
${q?.get('error') ? note(t('<b>沒有刪除</b>：{error}', { error: esc(q.get('error') ?? '') })) : ''}
${loansIntro(db)}
${
  loans.length
    ? `<section class="card"><div class="hero">
  ${tile(t('尚欠本金'), perCur(owed))}
  ${tile(t('下期應繳'), perCur(monthly))}
  ${tile(t('未來利息合計'), perCur(futureInterest))}
  ${tile(t('筆數'), String(loans.length))}
</div></section>

${card(
  t('貸款明細'),
  table(
    [t('名稱'), t('原始金額'), t('目前年利率'), t('年限'), t('首次還款'), t('下期月付'), t('已繳'), t('尚欠本金'), t('未來利息'), t('到期'), ''],
    rows,
    ['', 'r', 'r', '', '', 'r', 'r', 'r', 'r', '', ''],
  ),
)}

`
    : ''
}${loans.length ? card(
  t('未來還款'),
  table(
    [t('日期'), tc('col', '貸款'), t('本金'), t('利息'), t('月付'), t('餘額')],
    upcoming.map((r) => [
      esc(r.date),
      esc(r.loan),
      money(r.principal),
      money(r.interest),
      money(r.principal + r.interest),
      money(r.closing),
    ]),
    ['', '', 'r', 'r', 'r', 'r'],
  ),
  t('依攤還表推算'),
) : ''}

${note(
  loans
    .filter((l) => l.note)
    .map((l) => `<div>${t('<b>{name}</b>：{note}', { name: esc(l.name), note: esc(l.note ?? '') })}</div>`)
    .join(''),
)}`;
}
