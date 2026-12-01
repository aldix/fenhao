/**
 * 帳本健康度 (/health), its dashboard card, the 分類角色 page (/roles) and the
 * balance-assertion panel on the account page.
 *
 * Everything shown comes from `ledgerHealth()` (health.ts), the same object
 * the MCP `ledger_health` tool serialises, so the page, the card and an agent
 * can never disagree about whether the ledger is healthy.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { ledgerHealth, type HealthItem, type LedgerHealth } from '../health.js';
import { balanceOn, checkAssertions, deleteAssertion, gapHref, saveAssertion, type AssertionCheck } from '../assertions.js';
import {
  ROLES,
  ROLE_BY_KEY,
  assignRole,
  postingCategory,
  removeRole,
  roleAssignments,
  setPostingCategory,
} from '../roles.js';
import { esc } from './charts.js';
import { MIN_PASSCODE_LENGTH, passcodeStatus } from '../passcode.js';
import { SESSION_DAYS } from './auth.js';
import { accountLink, card, note, signClass } from './layout.js';
import { localPath } from './security.js';
import { baseCurrency, setBaseCurrency } from '../base-currency.js';
import { LOCALES, LOCALE_NAMES, N_, listSep, t, tc, tn } from '../i18n/index.js';
import { ledgerLocale } from '../locale.js';
import { setLedgerLocale } from '../init.js';

const money = (d: D.Dec, dp = 2): string => D.format(d, dp);
/** The server's local date: the day on the statement in front of the user, not UTC's. */
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

function table(head: string[], rows: string[][], aligns: string[] = []): string {
  return (
    '<div class="wrap"><table><thead><tr>' +
    head.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows.map((r) => '<tr>' + r.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr>').join('') +
    '</tbody></table></div>'
  );
}

const STATUS_TEXT: Record<HealthItem['status'], string> = { ok: N_('正常'), warn: N_('注意'), fail: N_('有問題'), info: N_('未設定') };

function itemList(items: HealthItem[]): string {
  return `<ul class="health-list">${items
    .map(
      (i) =>
        `<li><a href="${esc(i.href)}"><span class="hdot ${i.status}" title="${t(STATUS_TEXT[i.status])}"></span>` +
        `<span class="health-label">${esc(i.label)}</span><span class="${i.status === 'ok' || i.status === 'info' ? 'dim' : ''}">${esc(i.summary)}</span></a>${i.editHref ? ` <a href="${esc(i.editHref)}">${t('編輯期初餘額')}</a>` : ''}</li>`,
    )
    .join('')}</ul>`;
}

/**
 * The dashboard card. All green, it is one quiet line with the score: the
 * dashboard's rule is that a permanent "all clear" panel is something you learn
 * to skip, so it only grows when something needs attention.
 */
export function healthCard(h: LedgerHealth): string {
  const bad = h.items.filter((i) => i.status === 'fail' || i.status === 'warn');
  const fail = bad.some((i) => i.status === 'fail');
  const head = `<header><h2>${t('帳本健康度')}</h2><span class="hint"><a href="/health">${t('{ok} / {total} 項正常 ›', { ok: h.score.ok, total: h.score.total })}</a></span></header>`;
  if (!bad.length) return `<section class="card" id="health">${head}</section>`;
  return `<section class="card todo${fail ? ' urgent' : ''}" id="health">${head}${itemList(bad)}</section>`;
}

function assertionRows(list: AssertionCheck[], withAccount: boolean, back: string): string[][] {
  return list.map((a) => [
    a.ok ? `<span class="hdot ok" title="${t('對得上')}"></span>` : `<span class="hdot fail" title="${t('對不上')}"></span>`,
    ...(withAccount ? [accountLink(a.accountId, a.account)] : []),
    `<span class="nb">${esc(a.date)}</span>`,
    `${money(a.expected)} <span class="dim tiny">${esc(a.currency)}</span>`,
    money(a.actual),
    a.ok
      ? '<span class="dim">0</span>'
      : `<b class="${signClass(a.delta)}">${a.delta > 0n ? '+' : ''}${money(a.delta)}</b>`,
    `${esc(a.source)}${a.note ? ` <span class="dim tiny">${esc(a.note)}</span>` : ''}`,
    (a.ok ? '' : `<a href="${esc(gapHref(a))}">${t('查這段交易')}</a> `) +
      `<form method="post" action="/assertion/delete" style="display:inline"
             data-confirm="${esc(t('刪除 {account} {date} 的核對？', { account: a.account, date: a.date }))}">
         <input type="hidden" name="id" value="${a.id}"><input type="hidden" name="back" value="${esc(back)}">
         <button type="submit" class="rowact" title="${t('刪除')}">✕</button></form>`,
  ]);
}

const ASSERT_HEAD = (withAccount: boolean) => [
  '',
  ...(withAccount ? [tc('field', '帳戶')] : []),
  t('日期'),
  t('對帳單餘額'),
  t('帳本餘額'),
  t('差額'),
  t('來源'),
  '',
];

function assertionForm(db: DB, opts: { accountId?: number; back: string }): string {
  const accounts = opts.accountId
    ? []
    : (db.prepare('SELECT id, name, currency FROM accounts WHERE is_closed = 0 ORDER BY asset_class, name').all() as Array<{
        id: number;
        name: string;
        currency: string;
      }>);
  return `<form method="post" action="/assertion/save" class="entry" style="margin-top:12px">
    <input type="hidden" name="back" value="${esc(opts.back)}">
    <div class="entry-grid">
      ${
        opts.accountId
          ? `<input type="hidden" name="accountId" value="${opts.accountId}">`
          : `<label class="span2">${tc('field', '帳戶')}<select name="accountId" required>${accounts
              .map((a) => `<option value="${a.id}">${t('{name}（{currency}）', { name: esc(a.name), currency: esc(a.currency) })}</option>`)
              .join('')}</select></label>`
      }
      <label>${t('日期')}<input type="date" name="date" value="${today()}" required></label>
      <label>${t('對帳單上的餘額')}<input type="text" name="balance" inputmode="decimal" required placeholder="${t('例如 123,456.78（欠款填負數）')}"></label>
      <label>${t('來源')}<input type="text" name="source" value="${t('對帳單')}" placeholder="${t('對帳單、網銀截圖…')}"></label>
      <label>${t('備註')}<input type="text" name="note" placeholder="${t('選填')}"></label>
    </div>
    <div style="margin-top:12px"><button type="submit" class="primary">${t('記下這個餘額')}</button></div>
  </form>`;
}

const ASSERT_EXPLAIN = (): string =>
  t('<div><b>餘額核對＝帳跟銀行對得上。</b>把對帳單（或網銀畫面）上某一天的餘額記下來，之後每次 <code>npm run verify</code>、這一頁與 AI 代理的 ledger_health 都會用帳本重算那一天的餘額來比。對不上就是漏記、重記或金額打錯 —— 差額和「上一次對得上之後」的那段交易會列出來。</div>') +
  t('<div class="dim tiny">比的是那一天結束時的帳本餘額（當天的交易算進去），用帳戶自己的幣別和正負號：信用卡欠款是負數；投資帳戶比的是帳戶裡的現金，不含持股市值。</div>');

/** The panel on an account page: assert today's statement balance in one step. */
export function accountAssertionsCard(db: DB, account: { id: number; currency: string }, q: URLSearchParams): string {
  const s = checkAssertions(db, { accountId: account.id });
  const back = `/account?id=${account.id}#assert`;
  const now = balanceOn(db, account.id, today());
  const msg = q.get('assertError')
    ? note(t('<b class="neg">沒有記下</b>：{error}', { error: esc(q.get('assertError')!) }))
    : q.get('asserted')
      ? (() => {
          const a = s.all.find((x) => String(x.id) === q.get('asserted'));
          if (!a) return '';
          return a.ok
            ? note(t('已記下 {date} 的餘額 {balance}，<b>跟帳本對得上</b>。', { date: esc(a.date), balance: money(a.expected) }))
            : note(
                t('已記下 {date} 的餘額 {balance}，<b class="neg">帳本是 {actual}，差 {delta}</b>。', {
                  date: esc(a.date),
                  balance: money(a.expected),
                  actual: money(a.actual),
                  delta: money(a.delta),
                }) + ` <a href="${esc(gapHref(a))}">${t('查這段交易')}</a>`,
              );
        })()
      : '';
  return card(
    t('餘額核對'),
    msg +
      `<p class="sub" style="margin:0 0 6px">${t('帳本到今天（{today}）的餘額 <b>{balance}</b> {currency}。', { today: today(), balance: money(now), currency: esc(account.currency) })}` +
      `${t('對帳單上的數字不一樣，就在下面記下來：它會一直被檢查，直到你刪掉它。')}</p>` +
      (s.all.length ? table(ASSERT_HEAD(false), assertionRows(s.all.slice().reverse(), false, back), ['', '', 'r', 'r', 'r']) : '') +
      assertionForm(db, { accountId: account.id, back }),
    s.checked ? t('{passing} / {checked} 筆對得上', { passing: s.passing, checked: s.checked }) : t('還沒有核對'),
    'assert',
    s.checked === 0 && !q.get('assertError'),
  );
}

export function healthPage(db: DB, q: URLSearchParams): string {
  const h = ledgerHealth(db);
  const msg = q.get('assertError') ? note(t('<b class="neg">沒有記下</b>：{error}', { error: esc(q.get('assertError')!) })) : '';

  const b = h.baseline;
  const baselineCard = card(
    t('基準對帳：程式沒有改壞歷史'),
    note(
      t('<div><b>基準＝帳本自己在某個月底的樣子，凍結起來。</b><code>npm run baseline</code> 把每個帳戶在上個月底的餘額存下來，<code>npm run verify</code>（和這一頁）重算一次來比。它回答的是「程式或某次修改有沒有動到過去的餘額」，不是「帳對不對」—— 帳本本來就記錯的地方，基準也會一起凍結。對外面的數字要用下面的餘額核對。</div>') +
        t('<div class="dim tiny">補記基準日之前的帳也會讓它變紅：那是刻意改了歷史，確認後重切基準即可。</div>'),
    ) +
      (!b
        ? `<p class="sub">${t('還沒有切基準。')}</p>`
        : b.mismatched.length || b.missing.length
          ? table(
              [tc('field', '帳戶'), t('現在'), t('基準'), t('差')],
              [
                ...b.mismatched.map((m) => [
                  esc(m.account),
                  money(m.actual),
                  money(m.expected),
                  `<b class="${signClass(m.delta)}">${money(m.delta)}</b>`,
                ]),
                ...b.missing.map((m) => [esc(m), `<span class="neg">${t('查無此帳戶')}</span>`, '', '']),
              ],
              ['', 'r', 'r', 'r'],
            )
          : `<p class="sub">${tn('{n} 個帳戶到 {asOf} 的餘額都跟基準相同（基準切於 {cut}）。', b.checked, { asOf: esc(b.info.asOf), cut: esc(b.info.cutAt.slice(0, 10)) })}</p>`),
    b ? t('基準日 {asOf}', { asOf: b.info.asOf }) : undefined,
    'baseline',
  );

  const a = h.assertions;
  const assertCard = card(
    t('餘額核對：帳跟銀行對得上'),
    msg +
      note(ASSERT_EXPLAIN()) +
      (a.all.length
        ? table(
            ASSERT_HEAD(true),
            assertionRows([...a.failing, ...a.all.filter((x) => x.ok)], true, '/health#assertions'),
            ['', '', '', 'r', 'r', 'r'],
          )
        : `<p class="sub">${t('還沒有任何核對。最快的方式：打開一個帳戶，在「餘額核對」記下對帳單上的餘額。')}</p>`) +
      assertionForm(db, { back: '/health#assertions' }),
    a.checked ? t('{passing} / {checked} 筆對得上', { passing: a.passing, checked: a.checked }) : undefined,
    'assertions',
  );

  const roleCard = h.unmappedRoles.length
    ? card(
        t('分類角色未對應'),
        note(
          h.unmappedRoles
            .map((r) => `<div>${t('未對應：請在<a href="/roles#{key}">分類設定</a>指定『{label}』 <span class="dim tiny">— {usedBy}會用到</span>', { key: r.key, label: esc(r.label), usedBy: esc(r.usedBy.join(listSep())) })}</div>`)
            .join(''),
        ),
        undefined,
        'roles',
      )
    : '';

  const priceCard = h.stalePrices.length
    ? card(
        t('報價超過一週沒更新'),
        table(
          [t('標的'), t('最新報價日')],
          h.stalePrices.slice(0, 20).map((p) => [esc(p.security), esc(p.date)]),
        ) + (h.stalePrices.length > 20 ? `<p class="sub">${tn('另有 {n} 檔。', h.stalePrices.length - 20)}</p>` : ''),
        t('按總覽的「更新」重新抓價'),
        'prices',
        true,
      )
    : '';

  const fxCard = h.fxGaps.length
    ? card(
        t('歷史匯率缺口（基準幣別 {base}）', { base: h.baseCurrency }),
        note(
          t('<div>這些幣別在第一個對 {base} 的匯率之前就有帳。那之前沒有當天的匯率：淨值曲線那幾個月不計入這些部位（標為不完整），逐筆換算（報表、配息）借用最早的一筆匯率，所以是近似值，不是錯成 0。</div>', { base: esc(h.baseCurrency) }) +
            t('<div class="dim tiny">補法：<code>npm run backfill</code>（歷史匯率），或在<a href="/settings">設定</a>改回原本的基準幣別。</div>'),
        ) +
          table(
            [t('幣別'), t('第一次使用'), t('第一個對 {base} 的匯率', { base: esc(h.baseCurrency) })],
            h.fxGaps.map((g) => [esc(g.currency), esc(g.firstUse), g.firstRate ? esc(g.firstRate) : `<span class="neg">${t('沒有')}</span>`]),
          ),
        undefined,
        'fx',
      )
    : '';

  return `
<h1>${t('帳本健康度')}</h1>
<p class="sub">${t('{ok} / {total} 項正常 · 截至 {asOf} · 每一項都連到可以修的地方', { ok: h.score.ok, total: h.score.total, asOf: esc(h.asOf) })}</p>
<section class="card">${itemList(h.items)}</section>
${roleCard}
${fxCard}
${assertCard}
${baselineCard}
${priceCard}`;
}

/* ------------------------------------------------------------- 分類角色 */

export function rolesPage(db: DB, q: URLSearchParams): string {
  const err = q.get('error');
  const cats = db.prepare('SELECT full_name FROM categories ORDER BY full_name').all() as Array<{ full_name: string }>;
  const sections = ROLES.map((r) => {
    const list = roleAssignments(db, r.key);
    const posting = r.posting ? postingCategory(db, r.key) : null;
    const needed = r.needed(db);
    const rows = list.map((x) => [
      esc(x.fullName),
      x.subtree ? t('整個分類樹') : t('只有這個分類'),
      r.posting
        ? posting?.id === x.categoryId
          ? `<b>${t('過帳寫入這裡')}</b>`
          : `<form method="post" action="/roles/posting" style="display:inline">
               <input type="hidden" name="role" value="${r.key}"><input type="hidden" name="categoryId" value="${x.categoryId}">
               <button type="submit" class="rowact">${t('改成寫入這裡')}</button></form>`
        : '',
      `<span class="dim tiny">${esc(x.source)}</span>`,
      `<form method="post" action="/roles/remove" style="display:inline"
             data-confirm="${esc(t('不再把「{category}」當成「{role}」？', { category: x.fullName, role: r.label }))}">
         <input type="hidden" name="role" value="${r.key}"><input type="hidden" name="categoryId" value="${x.categoryId}">
         <button type="submit" class="rowact" title="${t('移除')}">✕</button></form>`,
    ]);
    const body =
      `<p class="sub" style="margin:0 0 8px">${esc(r.explain)}</p>` +
      `<p class="dim tiny" style="margin:0 0 8px">${t('用在：{usedBy}', { usedBy: esc(r.usedBy.join(listSep())) })}</p>` +
      (list.length
        ? table([t('分類'), t('範圍'), r.posting ? t('過帳') : '', t('來源'), ''], rows)
        : `<div class="note">${needed ? t('<b class="neg">未對應</b>：這本帳用得到，請指定一個分類。') : t('沒有指定（這本帳目前用不到也沒關係）。')}</div>`) +
      `<form method="post" action="/roles/assign" class="entry" style="margin-top:10px">
         <input type="hidden" name="role" value="${r.key}">
         <div class="entry-grid">
           <label class="span2">${t('加入分類')}<input type="text" name="category" list="role-cats" placeholder="${t('完整名稱，例如 父分類:子分類')}" required></label>
           <label style="flex-direction:row;align-items:center;gap:8px">
             <input type="checkbox" name="subtree" value="1"${r.subtree ? ' checked' : ''} style="width:auto">${t('連同底下所有子分類')}</label>
         </div>
         <div style="margin-top:8px"><button type="submit">${t('加入')}</button></div>
       </form>`;
    return card(r.label, body, list.length ? tn('{n} 個分類', list.length) : needed ? t('未對應') : t('未使用'), r.key);
  }).join('');
  return `
<h1>${t('分類角色')}</h1>
<p class="sub">${t('分類名稱是你自己取的；程式靠「角色」知道哪些分類是薪資、配息、房貸利息…… · <a href="/new#newcat">管理分類</a> · <a href="/health">帳本健康度</a>')}</p>
${err ? note(t('<b class="neg">沒有存檔</b>：{error}', { error: esc(err) })) : ''}
${note(
  t('<div>配息、稅務試算、房貸過帳、待報帳這些功能，需要知道某一筆收支<b>是什麼</b>。以前是比對分類名稱（連錯字都要一模一樣），現在改成在這裡把分類指定給角色：分類可以隨意改名，一個角色可以有好幾個分類，也可以整個分類樹一起算。</div>') +
    t('<div>某個功能需要的角色沒有任何分類時，那個功能會直接說「未對應」，<b>不會把它當成 0 來算</b>。</div>'),
)}
<datalist id="role-cats">${cats.map((c) => `<option value="${esc(c.full_name)}">`).join('')}</datalist>
${sections}`;
}

/* ------------------------------------------------------------- 設定 */

/** Ledger-wide settings. One for now: the base (reporting) currency. */
export function settingsPage(db: DB, q: URLSearchParams): string {
  const base = baseCurrency(db);
  const currencies = db.prepare('SELECT code, name FROM currencies ORDER BY code = ? DESC, code').all(base) as Array<{
    code: string;
    name: string;
  }>;
  const populated =
    (db.prepare('SELECT (SELECT COUNT(*) FROM accounts) + (SELECT COUNT(*) FROM transactions) AS n').get() as { n: number }).n > 0;
  const err = q.get('error');
  const changed = q.get('changed');
  const msg = err
    ? note(`<b class="neg">${t('沒有改')}</b>${t('：')}${esc(err)}`)
    : changed
      ? note(
          t('基準幣別已改成 <b>{base}</b>', { base: esc(base) }) +
            (q.get('derived') ? t('，由現有匯率交叉換算出 {n} 筆對 {base} 的匯率（來源 cross:{from}）', { n: esc(q.get('derived')!), base: esc(base), from: esc(changed) }) : '') +
            t('。缺的歷史匯率列在<a href="/health#fx">帳本健康度</a>。'),
        )
      : '';
  return `
<h1>${t('設定')}</h1>
<p class="sub">${t('帳本層級的設定')}</p>
${msg}
${card(
  t('基準幣別'),
  `<p class="sub" style="margin:0 0 10px">${t('淨資產、報表、圖表與匯出裡所有「換算後」的數字都是這個幣別。帳戶自己的幣別不受影響。')}</p>` +
    (populated
      ? note(
          `<div>${t('<b>這個帳本已經有帳戶或交易。</b>改基準幣別之後，每一個外幣在每一個日期都要有對新基準的匯率，歷史數字才換算得出來：現有的匯率會交叉換算一次（例如 USD→{base} 與 JPY→{base} 推出 JPY→USD），換不出來的日期會列在帳本健康度，補上前那段歷史只是近似值。缺匯率的部位不會被當成 0。', { base: esc(base) })}</div>` +
            `<div class="dim tiny">${t('改回原本的基準幣別隨時可以：原本的匯率都還在。台灣綜所稅試算一律以 TWD 計算。')}</div>`,
        )
      : `<p class="sub">${t('帳本還是空的：現在選好，之後記的帳都會換算成它。')}</p>`) +
    `<form method="post" action="/settings/base" class="entry" style="margin-top:12px">
      <div class="entry-grid">
        <label>${t('基準幣別')}<select name="base">${currencies
          .map((c) => `<option value="${esc(c.code)}"${c.code === base ? ' selected' : ''}>${esc(c.code)} · ${esc(c.name)}</option>`)
          .join('')}</select></label>
        ${populated ? `<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" name="confirm" value="1">${t('我了解歷史匯率要補齊')}</label>` : ''}
      </div>
      <div style="margin-top:12px"><button type="submit" class="primary">${t('儲存')}</button></div>
    </form>`,
  t('目前 {base}', { base }),
  'base',
)}
${localeCard(db)}
${securityCard(q)}`;
}

/**
 * 介面語言: the ledger's UI language (meta.ui_locale, locale.ts). Changing it
 * also renames the fixed asset classes; names the user gave (accounts,
 * categories, payees) stay as they are.
 */
function localeCard(db: DB): string {
  const current = ledgerLocale(db);
  return card(
    t('介面語言'),
    `<p class="sub" style="margin:0 0 10px">${t('頁面上的文字用這個語言。帳戶、分類、收付款人等你自己取的名字不會跟著改。')}</p>` +
      `<form method="post" action="/settings/locale" class="entry">
      <div class="entry-grid">
        <label>${t('介面語言')}<select name="locale">${LOCALES.map(
          (l) => `<option value="${l}"${l === current ? ' selected' : ''}>${esc(LOCALE_NAMES[l])}</option>`,
        ).join('')}</select></label>
      </div>
      <div style="margin-top:12px"><button type="submit" class="primary">${t('儲存')}</button></div>
    </form>`,
    LOCALE_NAMES[current],
    'locale',
  );
}

/**
 * 通行碼與登入. Only status and actions: the passcode is stored hashed
 * (passcode.ts) and sessions are signed with a separate secret (web/auth.ts).
 * The POSTs are answered in server.ts, because they set the cookie.
 */
function securityCard(q: URLSearchParams): string {
  const st = passcodeStatus();
  const err = q.get('pcerror');
  const msg = err
    ? note(`<b class="neg">${t('沒有改')}</b>${t('：')}${esc(err)}`)
    : q.get('pc') === 'changed'
      ? note(t('通行碼已更新。其他裝置都已登出，這台繼續登入。'))
      : '';
  if (!st.set)
    return card(
      t('通行碼與登入'),
      msg +
        `<p class="sub" style="margin:0">${t('沒有設通行碼。伺服器只聽本機（127.0.0.1）時不需要；要讓手機連進來（<code>HOST=0.0.0.0</code>）或放在反向代理後面，先在終端機設一組：<code>npm run passcode</code>（至少 {n} 個字，只存 scrypt 雜湊），再重新啟動伺服器。', { n: MIN_PASSCODE_LENGTH })}</p>`,
      t('未設定'),
      'security',
    );
  const weak = st.weak
    ? note(t('<b class="neg">通行碼少於 {n} 個字。</b>還能用，但猜得到的機會比較大，建議換一組。', { n: MIN_PASSCODE_LENGTH }))
    : '';
  const change =
    st.source === 'env'
      ? `<p class="sub">${t('通行碼由環境變數 <code>LEDGER_PASSCODE</code> 設定：改那裡再重新啟動伺服器。')}</p>`
      : `<form method="post" action="/settings/passcode" class="entry" style="margin-top:12px">
      <div class="entry-grid">
        <label>${t('目前的通行碼')}<input type="password" name="current" autocomplete="current-password" required></label>
        <label>${t('新的通行碼')}<input type="password" name="next" autocomplete="new-password" minlength="${MIN_PASSCODE_LENGTH}" required></label>
        <label>${t('再輸入一次')}<input type="password" name="confirm" autocomplete="new-password" minlength="${MIN_PASSCODE_LENGTH}" required></label>
      </div>
      <div style="margin-top:12px"><button type="submit" class="primary">${t('更換通行碼')}</button>
        <span class="dim tiny">${t('其他裝置會被登出')}</span></div>
    </form>`;
  return card(
    t('通行碼與登入'),
    msg +
      weak +
      `<p class="sub" style="margin:0 0 10px">${t('通行碼只存 scrypt 雜湊；登入紀錄（cookie）用另一組隨機金鑰簽章，{days} 天後失效。', { days: SESSION_DAYS })}</p>` +
      change +
      `<form method="post" action="/settings/logout-all" style="margin-top:16px"
        data-confirm="${esc(t('登出所有裝置？包括這一台，每台都要重新輸入通行碼。'))}">
        <button type="submit">${t('登出所有裝置')}</button>
        <span class="dim tiny">${t('手機遺失、或懷疑有人用過時按這個')}</span></form>`,
    st.weak ? t('建議更換') : t('已設定'),
    'security',
  );
}

/* ------------------------------------------------------------- POST */

/** The POST routes of this file; null when the path is not one of them. */
export function healthPost(db: DB, path: string, form: URLSearchParams): string | null {
  const back = (fallback: string) => localPath(form.get('back'), fallback);
  const withParam = (url: string, k: string, v: string) => {
    const [base, hash] = url.split('#');
    return `${base}${base!.includes('?') ? '&' : '?'}${k}=${encodeURIComponent(v)}${hash ? `#${hash}` : ''}`;
  };
  if (path === '/assertion/save') {
    const r = saveAssertion(db, {
      accountId: Number(form.get('accountId') ?? 0),
      date: form.get('date') ?? '',
      balance: form.get('balance') ?? '',
      source: form.get('source'),
      note: form.get('note'),
    });
    const to = back('/health#assertions');
    return r.ok ? withParam(to, 'asserted', String(r.id)) : withParam(to, 'assertError', r.error ?? t('未知錯誤'));
  }
  if (path === '/settings/locale') {
    try {
      setLedgerLocale(db, form.get('locale') ?? '');
      return '/settings#locale';
    } catch (e) {
      return `/settings?error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}#locale`;
    }
  }
  if (path === '/settings/base') {
    try {
      const r = setBaseCurrency(db, form.get('base') ?? '', { confirm: form.get('confirm') === '1' });
      return r.from === r.to ? '/settings#base' : `/settings?changed=${encodeURIComponent(r.from)}${r.derived ? `&derived=${r.derived}` : ''}#base`;
    } catch (e) {
      return `/settings?error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}#base`;
    }
  }
  if (path === '/assertion/delete') {
    deleteAssertion(db, Number(form.get('id') ?? 0));
    return back('/health#assertions');
  }
  if (path === '/roles/assign' || path === '/roles/remove' || path === '/roles/posting') {
    const role = form.get('role') ?? '';
    let r: { ok: boolean; error?: string };
    if (path === '/roles/assign') {
      const full = (form.get('category') ?? '').trim();
      const c = db.prepare('SELECT id FROM categories WHERE full_name = ?').get(full) as { id: number } | undefined;
      r = c
        ? assignRole(db, { role, categoryId: c.id, subtree: form.get('subtree') === '1' })
        : { ok: false, error: t('找不到分類「{name}」（要用完整名稱）', { name: full }) };
    } else if (path === '/roles/remove') r = removeRole(db, role, Number(form.get('categoryId') ?? 0));
    else r = setPostingCategory(db, role, Number(form.get('categoryId') ?? 0));
    const anchor = ROLE_BY_KEY.has(role as never) ? `#${role}` : '';
    return r.ok ? `/roles${anchor}` : `/roles?error=${encodeURIComponent(r.error ?? t('未知錯誤'))}${anchor}`;
  }
  return null;
}
