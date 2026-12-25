/**
 * Pages added after the October 2026 review: the structured-note risk view,
 * the tax estimate, the top-up mortgage tracker and the anomaly list.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { structuredRisk, type NoteRisk } from '../risk.js';
import { lockText } from '../structured.js';
import { TAX_TABLE, taxEstimate, type TaxLine } from '../tax.js';
import { issuerNames } from '../statements/index.js';
import { listSinopacReports, planSinopac, readSinopacReport, sinopacSettlementAccount } from '../brokers.js';
import { amountDrifts, possibleDuplicates } from '../anomalies.js';
import { carry, loadCarrySeed } from '../carry.js';
import { isMapped, roleNames, unmappedHtml } from '../roles.js';
import { incomeReceived, sumBase } from '../income.js';
import { baseCurrency } from '../base-currency.js';
import { esc, lineChart } from './charts.js';
import { card, clip, note } from './layout.js';
import { structuredWithoutTerms } from './config-pages.js';
import { couponCards } from './pages.js';
import { N_, listSep, t, tc, tn } from '../i18n/index.js';
import { ledgerToday } from '../today.js';

const money = (d: D.Dec, dp = 0): string => D.format(d, dp);
const pc = (d: D.Dec | null, dp = 1): string =>
  d === null ? '—' : `${(Number(D.toString(d, 6)) * 100).toFixed(dp)}%`;

function table(head: string[], rows: string[][], aligns: string[] = []): string {
  return (
    '<div class="wrap"><table><thead><tr>' +
    head.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows.map((r) => '<tr>' + r.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr>').join('') +
    '</tbody></table></div>'
  );
}

function tile(label: string, value: string, cls = ''): string {
  return `<div><div class="tile-label">${esc(label)}</div><div class="tile-num ${cls}">${value}</div></div>`;
}

const STATUS = (): Record<NoteRisk['status'], string> => ({
  safe: `<span class="neg">${t('安全')}</span>`,
  watch: `<span class="warnish">${t('留意')}</span>`,
  danger: `<span class="pos">${t('接近轉換價')}</span>`,
  breached: `<span class="pos"><b>${t('已低於轉換價')}</b></span>`,
  unpriced: `<span class="dim">${t('缺期初價')}</span>`,
  no_conversion_level: `<span class="dim">${t('缺轉換價')}</span>`,
  no_underlyings: `<span class="dim">${t('缺連結標的')}</span>`,
});

export function structuredPage(db: DB, q?: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const r = structuredRisk(db);
  const monthly = D.sum(
    r.notes.filter((n) => n.nextCoupon && n.rate).map((n) => D.mul(n.nextCoupon!.amount, n.rate!)),
  );
  const worstBuffer = r.notes
    .map((n) => n.bufferToConversion)
    .filter((b): b is D.Dec => b !== null)
    .reduce<D.Dec | null>((a, b) => (a === null || b < a ? b : a), null);

  const hero =
    `<section class="card"><div class="hero">` +
    `<div><div class="tile-label">${t('存續中的本金')}</div><div class="hero-num">${money(r.totalPrincipalBase)}<span class="hero-cur">${BASE}</span></div></div>` +
    tile(t('檔數'), `${r.notes.length + r.rangeAccruals.length}`) +
    tile(t('FCN 下一期配息合計'), `${money(monthly)} <span class="hero-cur">${BASE}</span>`) +
    tile(t('最近轉換價的緩衝'), pc(worstBuffer), worstBuffer !== null && worstBuffer < D.parse('0.15') ? 'pos' : '') +
    `</div></section>` +
    (r.unconverted.length
      ? note(t('<b>不完整</b>：{currencies} 沒有匯率，那些商品與持股沒有計入 {base} 合計、壓力測試與合併曝險。', { currencies: r.unconverted.map(esc).join(listSep()), base: BASE }))
      : '');

  const noteCards = r.notes
    .map((n) => {
      const p = n.product;
      const head =
        `<div class="hero" style="margin-bottom:12px">` +
        tile(t('本金'), `${money(n.principal)} ${esc(p.currency)}`) +
        tile(t('年化配息'), pc(p.coupon_rate ? D.parse(p.coupon_rate) : null, 2)) +
        tile(t('下一期配息'), n.nextCoupon ? `${money(n.nextCoupon.amount, 2)} <span class="hero-cur">${esc(n.nextCoupon.date)}</span>` : '—') +
        tile(t('出場 / 轉換'), `${pc(p.knockout_level ? D.parse(p.knockout_level) : null, 0)} / ${pc(p.conversion_level ? D.parse(p.conversion_level) : null, 2)}`) +
        tile(t('觀察起日'), esc(p.observation_start ?? '—')) +
        tile(t('到期'), esc(p.maturity_date ?? '—')) +
        tile(t('狀態'), STATUS()[n.status]) +
        `</div>`;
      const rows = n.underlyings.map((u, i) => {
        const isWorst = n.worst?.symbol === u.symbol;
        const buf = n.buffers[i] ?? null;
        return [
          `${isWorst ? '<b>' : ''}${esc(u.name)} <span class="dim tiny">${esc(u.symbol)}</span>${isWorst ? `</b> <span class="tiny warnish">${t('最差')}</span>` : ''}`,
          u.initialPrice ? money(u.initialPrice, 2) : '<span class="dim">—</span>',
          u.lastPrice ? `${money(u.lastPrice, 2)} <span class="dim tiny">${esc(u.lastDate ?? '')}</span>` : '—',
          u.ratio ? `<span class="${u.ratio >= D.parse('1') ? 'pos' : 'neg'}">${pc(u.ratio)}</span>` : '—',
          u.locked
            ? `<span class="neg">${esc(lockText(u))}</span>`
            : (u.toKo !== null ? (u.toKo <= D.ZERO ? t('已在出場價之上') : t('還要漲 {pct}', { pct: pc(u.toKo) })) : '—') +
              (u.locked === null ? `<br><span class="tiny warnish">${esc(lockText(u))}</span>` : ''),
          buf === null ? '—' : buf <= D.ZERO ? `<span class="pos"><b>${t('已跌破')}</b></span>` : t('可再跌 {pct}', { pct: pc(buf) }),
        ];
      });
      return card(
        `${p.code}`,
        head +
          table([t('標的'), t('期初價'), t('最新價'), t('相對期初'), t('出場'), t('離轉換價')], rows, ['', 'r', 'r', 'r', 'r', 'r']) +
          `<div class="tiny" style="margin-top:6px"><a href="/account?id=${p.account_id}">${t('商品條款與股價走勢 →')}</a> · <a href="/structured/edit?account=${p.account_id}">${t('修改條款')}</a></div>`,
        p.name.slice(0, 40),
      );
    })
    .join('');

  const ra = r.rangeAccruals.length
    ? card(
        t('區間計息型（保本）'),
        table(
          [t('商品'), t('本金'), t('下一期配息'), t('說明')],
          r.rangeAccruals.map((x) => [
            `<a href="/account?id=${x.product.account_id}">${esc(x.product.code)}</a> <a class="tiny" href="/structured/edit?account=${x.product.account_id}">${t('修改條款')}</a>`,
            `${money(x.principal)} ${esc(x.product.currency)}`,
            x.nextCoupon ? `<span class="nb">${esc(x.nextCoupon)}</span>` : '<span class="dim">—</span>',
            clip(x.product.coupon_condition ?? '', 40),
          ]),
          ['', 'r', '', ''],
        ),
        t('本金到期 100% 返還，風險在配息，不在股價'),
      )
    : '';

  const stress = card(
    t('壓力測試：所有標的同時下跌'),
    table(
      [t('跌幅（相對今天）'), t('會跌破轉換價的商品'), t('到期日若維持這個價位的損失')],
      r.stress.map((s) => [
        s.shock === 0 ? t('維持現價') : `${(s.shock * 100).toFixed(0)}%`,
        s.breached.length ? s.breached.map(esc).join(listSep()) : `<span class="dim">${t('無')}</span>`,
        s.lossBase === D.ZERO ? '<span class="dim">0</span>' : `<span class="pos">−${money(s.lossBase)}</span>`,
      ]),
      ['', '', 'r'],
    ) +
      note(
        t('<div>假設最差標的在到期日收在這個價位、以實物交割收到股票：損失 = 本金 × (1 − 最終價/期初價 ÷ 轉換比例)。這是交割當天的市值損失，之後股價可能回升。期間內提前出場就沒有這個風險。</div>') +
          (r.stressExcluded.length
            ? t('<div><b>不完整</b>：{notes} 沒有計入壓力測試（缺連結標的、標的價格、匯率或轉換價）。</div>', { notes: r.stressExcluded.map((x) => esc(x.code)).join(listSep()) })
            : ''),
      ),
  );

  const exp = card(
    t('標的合併曝險'),
    table(
      [t('標的'), t('直接持股'), t('連結的結構型商品本金'), t('合計'), t('商品')],
      r.exposure.map((e) => [
        `${esc(e.name)} <span class="dim tiny">${esc(e.symbol)}</span>`,
        e.directBase === D.ZERO ? '<span class="dim">—</span>' : money(e.directBase),
        money(e.linkedBase),
        `<b>${money(e.totalBase)}</b>`,
        e.notes.map(esc).join(listSep()),
      ]),
      ['', 'r', 'r', 'r', ''],
    ) +
      note(
        t('<div>結構型商品是「最差表現」計算，任何一檔標的大跌都會拖累整檔，所以每檔商品的本金對每個標的都算全額。這張表的合計不能加總成總曝險，它回答的是「這一檔股票大跌時，有多少錢會受影響」。</div>'),
      ),
  );

  return `<h1>${t('結構型商品')}</h1><p class="sub">${t('存續中的商品放在一起看：離轉換價多遠、一起下跌會怎樣、同一檔股票的合併曝險 · <a href="/carry">增貸套利 →</a>')}</p>${structuredWithoutTerms(db)}${hero}${couponCards(db, 'structured', q)}${stress}${exp}${noteCards}${ra}${editList(db)}`;
}

const KIND_LABEL: Record<string, string> = { fcn: 'FCN', range_accrual: N_('區間計息'), other: N_('其他') };

/** Every note with terms, live or exited, with a link to its editor. */
function editList(db: DB): string {
  const rows = db
    .prepare(
      `SELECT s.account_id AS id, s.code, s.kind, s.maturity_date AS maturity, a.name, a.is_closed AS closed
         FROM structured_products s JOIN accounts a ON a.id = s.account_id ORDER BY a.is_closed, s.maturity_date DESC`,
    )
    .all() as Array<{ id: number; code: string; kind: string; maturity: string | null; name: string; closed: number }>;
  if (!rows.length) return '';
  return card(
    t('所有商品的條款'),
    table(
      [t('代碼'), tc('field', '帳戶'), t('類型'), t('到期'), ''],
      rows.map((r) => [
        esc(r.code),
        `<a href="/account?id=${r.id}">${esc(r.name)}</a>${r.closed ? ` <span class="dim tiny">${t('已關閉')}</span>` : ''}`,
        esc(KIND_LABEL[r.kind] ? t(KIND_LABEL[r.kind]!) : r.kind),
        esc(r.maturity ?? '—'),
        `<a href="/structured/edit?account=${r.id}">${t('修改條款 →')}</a>`,
      ]),
    ),
    t('已出場、餘額為 0 的商品也在這裡'),
  );
}

/* ------------------------------------------------------------------ 稅務試算 */

export function taxPage(db: DB, q: URLSearchParams): string {
  const thisYear = Number(ledgerToday().slice(0, 4));
  const year = Number(q.get('year')) || thisYear;
  const people = Math.max(1, Math.min(10, Number(q.get('people')) || 1));
  const married = q.get('married') === '1';
  const projectRest = q.get('rest') !== '0';
  const est = taxEstimate(db, { year, people, married, projectRest });
  const best = est.options.find((o) => o.key === est.best)!;
  const other = est.options.find((o) => o.key !== est.best)!;

  const form =
    `<form method="get" action="/tax" class="card" style="display:flex;gap:14px;flex-wrap:wrap;align-items:center">` +
    `<label>${t('年度')} <input name="year" type="number" value="${year}" style="width:6em"></label>` +
    `<label>${t('免稅額人數')} <input name="people" type="number" min="1" max="10" value="${people}" style="width:4em"></label>` +
    `<label><input type="checkbox" name="married" value="1"${married ? ' checked' : ''}> ${t('夫妻合併申報')}</label>` +
    `<label><input type="checkbox" name="rest" value="1"${projectRest ? ' checked' : ''} data-disables="[name=rest][type=hidden]"> ${t('補上到年底的預估配息')}</label>` +
    `<input type="hidden" name="rest" value="0"${projectRest ? ' disabled' : ''}>` +
    `<button type="submit">${t('重算')}</button></form>`;

  const hero =
    `<section class="card"><div class="hero">` +
    `<div><div class="tile-label">${t('預估應納稅額')}</div><div class="hero-num">${money(best.payable + est.amt.extra)}<span class="hero-cur">TWD</span></div></div>` +
    tile(t('海外所得'), `${money(est.overseasTotal)}`, est.overseasCounted ? 'pos' : '') +
    tile(t('最低稅負另繳'), est.amt.extra > D.ZERO ? `<span class="pos">${money(est.amt.extra)}</span>` : '0') +
    tile(t('股利較划算'), best.key === 'combined' ? t('8.5% 抵減') : t('28% 分開計稅')) +
    tile(t('邊際稅率'), `${(best.marginal * 100).toFixed(0)}%`) +
    `</div></section>`;

  const lines = (ls: TaxLine[]) =>
    ls.map((l) => [esc(l.label) + (l.note ? ` <span class="dim tiny">${esc(l.note)}</span>` : ''), `${l.count}`, money(l.amount)]);

  const overseasCard = card(
    t('海外所得'),
    table([t('項目'), t('筆數'), t('金額 TWD')], [...lines(est.overseas), [`<b>${t('合計')}</b>`, '', `<b>${money(est.overseasTotal)}</b>`]], ['', 'r', 'r']) +
      note(
        est.overseasCounted
          ? t('<div><b>海外所得已達 {threshold}，要全數計入基本所得額。</b>', { threshold: money(D.parse(String(TAX_TABLE.overseasThreshold))) }) +
              t('基本所得額 = 綜合所得淨額 {net} + 海外所得 {overseas} = {basic}，', { net: money(best.netIncome), overseas: money(est.overseasTotal), basic: money(est.amt.basicIncome) }) +
              `${est.amt.basicIncome > D.parse(String(TAX_TABLE.amtExemption)) ? t('超過免稅額 {exemption}，基本稅額 {basicTax}，一般所得稅額 {regularTax}。', { exemption: money(D.parse(String(TAX_TABLE.amtExemption))), basicTax: money(est.amt.basicTax), regularTax: money(est.amt.regularTax) }) : t('還沒超過免稅額 {exemption}，不用多繳最低稅負。', { exemption: money(D.parse(String(TAX_TABLE.amtExemption))) })}</div>` +
              t('<div>申報時要填「海外所得」，並保留各銀行的扣繳／所得明細。</div>')
          : t('<div>海外所得未滿 {threshold}，不計入基本所得額。</div>', { threshold: money(D.parse(String(TAX_TABLE.overseasThreshold))) }),
      ),
    est.overseasCounted ? t('已達 100 萬門檻') : t('未達 100 萬門檻'),
  );

  const optCard = card(
    t('股利課稅方式'),
    table(
      [t('方式'), t('綜合所得淨額'), t('累進稅額'), t('股利分開稅'), t('可抵減'), t('應納')],
      est.options.map((o) => [
        (o.key === est.best ? '<b>✓ ' : '') + esc(o.label) + (o.key === est.best ? '</b>' : ''),
        money(o.netIncome),
        money(o.progressiveTax),
        money(o.dividendTax),
        o.credit === D.ZERO ? '—' : `−${money(o.credit)}`,
        `<b>${money(o.payable)}</b>`,
      ]),
      ['', 'r', 'r', 'r', 'r', 'r'],
    ) +
      note(
        t('<div>國內股利 {dividends}。選「{best}」比另一種少繳 {saving}。', { dividends: money(est.domesticDividends), best: esc(best.label), saving: money(other.payable - best.payable) }) +
          t('邊際稅率 {rate}%：高於 28% 時分開計稅通常較划算，否則併入並抵減 8.5%（上限 8 萬）。</div>', { rate: (best.marginal * 100).toFixed(0) }),
      ),
  );

  const salCard = card(
    t('薪資與其他所得'),
    table(
      [t('項目'), t('筆數'), t('金額 TWD')],
      [
        ...lines(est.salary),
        [`<b>${t('薪資合計')}</b>`, '', `<b>${money(est.salaryTotal)}</b>`],
        [t('國內利息（適用 27 萬儲蓄投資特別扣除）'), '', money(est.domesticInterest)],
        [t('跟會利息'), '', money(est.otherInterest)],
        ...lines(est.salaryExcluded).map((r) => [`<span class="dim">${t('不計：{item}', { item: r[0]! })}</span>`, r[1]!, `<span class="dim">${r[2]}</span>`]),
        ...lines(est.excluded).map((r) => [`<span class="dim">${t('不計：{item}', { item: r[0]! })}</span>`, r[1]!, `<span class="dim">${r[2]}</span>`]),
      ],
      ['', 'r', 'r'],
    ),
  );

  const nhiCard = est.nhi.length
    ? card(
        t('二代健保補充保費'),
        table(
          [t('日期'), t('來源'), t('單筆股利'), t('補充保費 2.11%')],
          est.nhi.map((x) => [esc(x.date), esc(x.label), money(x.amount), money(x.premium)]),
          ['', '', 'r', 'r'],
        ) + note(t('<div>單筆國內股利或利息達 2 萬元，發放時就會扣 2.11%。帳上若記的是扣費後的實收，這裡的股利金額會略低。</div>')),
        t('合計 {total}', { total: money(D.sum(est.nhi.map((x) => x.premium))) }),
      )
    : '';

  const assumptions = card(t('試算假設'), `<ul class="tiny">${est.assumptions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>`);

  // Rule 2: rows with no rate are left out and named here, not added as zero.
  const incomplete = est.unconverted.length
    ? note(
        t('<div><b>這個試算不完整</b>：{list} 找不到匯率，沒有計入上面任何一個合計，稅額會偏低。</div>', {
          list: est.unconverted.map((u) => tn('{currency} {n} 筆（原幣 {native}）', u.rows, { currency: esc(u.currency), native: money(u.native, 2) })).join(listSep()),
        }) + t('<div>執行 <code>npm run backfill</code> 或 <code>npm run refresh</code> 補上匯率後再看。</div>'),
      )
    : '';
  // A role nobody has assigned would read as zero salary or zero interest.
  const roleGaps = (['salary', 'bank_interest'] as const).filter((r) => !isMapped(db, r));
  const unmappedNote = roleGaps.length
    ? note(`<div>${t('<b>這個試算不完整</b>：')}</div>${roleGaps.map((r) => `<div>${unmappedHtml(r)}</div>`).join('')}`)
    : '';
  // Taiwan-only: the tax is assessed in TWD, so this page stays in TWD on a
  // ledger whose base currency is something else (tax.ts converts to TWD).
  const base = baseCurrency(db);
  const twdNote =
    base === 'TWD'
      ? ''
      : note(`<div>${t('這是<b>台灣綜合所得稅</b>的試算，稅法以新台幣計算，所以本頁金額一律是 <b>TWD</b>（帳本的基準幣別是 {base}，各筆按當日匯率換成 TWD）。', { base: esc(base) })}</div>`);
  return `<h1>${t('稅務試算 {year}', { year })}</h1><p class="sub">${t('從帳本推算的綜合所得稅、海外所得與最低稅負；截至 {asOf}，僅供參考', { asOf: esc(est.asOf) })}</p>${form}${twdNote}${unmappedNote}${incomplete}${hero}${overseasCard}${optCard}${salCard}${nhiCard}${assumptions}`;
}

/* ------------------------------------------------------------ 券商成交回報匯入 */

/** The issuers' names are Taiwanese bank names (statements/*.ts); translated here for the hub page. */
const STATEMENT_ISSUERS = (): string => issuerNames().join(listSep());

export function importPage(db: DB, q: URLSearchParams): string {
  const files = listSinopacReports();
  const file = q.get('file');
  const msg = q.get('error')
    ? note(`<div class="neg">${t('匯入失敗：{error}', { error: esc(q.get('error')!) })}</div>`)
    : q.get('done')
      ? note(`<div>${t('已入帳 {n} 筆', { n: esc(q.get('done')!) })}${q.get('created') ? t('，新建帳戶 {names}（歷史股價在背景補上）', { names: esc(q.get('created')!) }) : ''}${t('。')}</div>`)
      : '';

  const upload = `<form method="post" action="/import/sinopac/upload" enctype="multipart/form-data" class="entry" style="margin-top:14px">
      <label>${t('上傳成交回報 PDF')}<input type="file" name="file" accept=".pdf,application/pdf" required></label>
      <div style="margin-top:10px"><button type="submit" class="primary">${t('上傳並預覽')}</button>
        <span class="dim tiny">${t('檔案會存進 $LEDGER_HOME/export/（用 export/password 解密），按下入帳前不會寫進帳本')}</span></div>
    </form>`;
  const list = card(
    t('永豐金證券 當日成交回報'),
    (files.length
      ? table(
          [t('日期'), t('檔案'), t('狀態')],
          files.map((f) => {
            let status = '';
            try {
              const p = planSinopac(db, readSinopacReport(f.file));
              const open = p.trades.filter((tr) => !tr.booked).length;
              const bad = p.inventory.filter((i) => !i.ok).length;
              status = open
                ? `<span class="warnish">${tn('{n} 筆未入帳', open)}</span>`
                : `<span class="neg">${t('全部已入帳')}</span>${bad ? ` · <span class="pos">${tn('庫存 {n} 檔不符', bad)}</span>` : ''}`;
            } catch (e) {
              status = `<span class="pos">${esc(e instanceof Error ? e.message : String(e))}</span>`;
            }
            return [esc(f.date), `<a href="/import?file=${encodeURIComponent(f.file)}">${esc(f.file)}</a>`, status];
          }),
        )
      : `<p class="dim">${t('<code>$LEDGER_HOME/export/</code> 裡沒有成交回報。上傳一份，或把 PDF 存進去就會出現在這裡。')}</p>`) + upload,
    t('上傳，或把 PDF 放進 $LEDGER_HOME/export/ 資料夾'),
  );

  const csv = card(
    t('CSV 交易明細'),
    `<p>${t('任何銀行或信用卡匯出的 CSV（UTF-8 或 Big5）：對應欄位、預覽、標出重複，確認後才寫入，整批可撤銷。對應方式可以存成設定，下次直接套用。')}</p><p><a href="/import/csv"><button type="button" class="primary">${t('匯入 CSV')}</button></a></p>`,
  );
  const book = card(
    t('QIF／GnuCash 整本帳'),
    `<p>${t('從 Quicken、MS Money（QIF）或 GnuCash（XML、SQLite）搬家：帳戶、分類、分割交易、轉帳、投資買賣與價格。先預覽、對應到既有帳戶與分類，匯入後逐帳戶核對餘額，整批可撤銷。')}</p><p><a href="/import/book"><button type="button" class="primary">${t('匯入 QIF／GnuCash')}</button></a></p>`,
  );
  const statement = card(
    t('信用卡帳單'),
    `<p>${t('{issuers}的信用卡帳單 PDF（有密碼的也可以）：逐筆跟帳上比對，已經記過的不重複，沒記的勾選後新增，最後核對結帳日的餘額，可以記成餘額核對。整批可撤銷。', { issuers: STATEMENT_ISSUERS() })}</p><p><a href="/import/statement"><button type="button" class="primary">${t('匯入帳單')}</button></a></p>`,
  );
  const tdcc = card(
    t('集保存摺核對'),
    `<p>${t('集保 e 存摺的庫存資料和登摺資料 PDF：每支股票的股數、每筆買賣跟帳上核對，列出不符和帳上沒記的。只核對，不寫入。')}</p><p><a href="/import/tdcc"><button type="button">${t('核對存摺')}</button></a></p>`,
  );
  if (!file) return `<h1>${t('匯入')}</h1><p class="sub">${t('信用卡帳單、銀行／信用卡 CSV、QIF／GnuCash 整本帳，以及券商成交回報 → 買賣、T+2 交割、新股票的帳戶，一次寫好')}</p>${msg}${statement}${csv}${book}${list}${tdcc}`;

  let plan: ReturnType<typeof planSinopac>;
  try {
    plan = planSinopac(db, readSinopacReport(file));
  } catch (e) {
    return `<h1>${t('匯入')}</h1>${note(`<div class="neg">${esc(e instanceof Error ? e.message : String(e))}</div>`)}${list}`;
  }
  const open = plan.trades.filter((tr) => !tr.booked);
  const rows = plan.trades.map((tr) => [
    `${tr.seq}`,
    tr.side === 'buy' ? `<span class="up">${t('買進')}</span>` : `<span class="down">${t('賣出')}</span>`,
    `${esc(tr.name)} <span class="dim tiny">${esc(tr.code)}</span>`,
    money(D.parse(tr.quantity)),
    esc(tr.price),
    money(D.parse(tr.fee)) + (tr.tax !== '0' ? t(' + 稅 {tax}', { tax: money(D.parse(tr.tax)) }) : ''),
    money(tr.amount),
    tr.booked
      ? '<span class="dim">—</span>'
      : `<input type="date" name="settle_${tr.seq}" value="${esc(tr.settlement)}" form="imp">`,
    (tr.accountId ? esc(tr.accountName) : `<span class="warnish">${t('新建 {name}', { name: esc(tr.accountName) })}</span>`) +
      (tr.warnings.length ? `<div class="tiny pos">${tr.warnings.map(esc).join('<br>')}</div>` : ''),
    tr.booked ? `<span class="neg">${t('已入帳')}</span>` : `<b>${t('待入帳')}</b>`,
  ]);
  const invBad = plan.inventory.filter((i) => !i.ok);
  const inv = plan.inventory.length
    ? note(
        invBad.length
          ? `<div class="pos">${tn('<b>入帳後庫存有 {n} 檔不符：</b>', invBad.length)}` +
              invBad.map((i) => t('{name} {code} 券商 {broker} / 帳上 {ledger}', { name: esc(i.name), code: esc(i.code), broker: esc(i.broker), ledger: esc(i.ledger) })).join(listSep()) +
              '</div>'
          : `<div>${tn('入帳後，回報裡的 {n} 檔庫存跟帳上股數全部一致。', plan.inventory.length)}</div>`,
      )
    : '';
  const action = open.length
    ? `<form id="imp" method="post" action="/import/sinopac"><input type="hidden" name="file" value="${esc(file)}">` +
      `<button type="submit">${tn('寫入 {n} 筆（含交割）', open.length)}</button> ` +
      `<span class="dim tiny">${t('交割從 {account} 扣款／入帳；T+2 只跳過週末，遇國定假日請手動改日期。', { account: esc(sinopacSettlementAccount() ?? t('交割帳戶（尚未在 seed/brokers.json 設定）')) })}</span></form>`
    : `<p class="dim">${t('這份回報都已入帳，沒有要寫的。')}</p>`;
  return (
    `<h1>${t('匯入 {date}', { date: esc(plan.report.date) })}</h1><p class="sub">${esc(file)}</p>${msg}` +
    card(
      tn('成交 {n} 筆', plan.trades.length),
      table(['#', t('買賣'), t('股票'), t('股數'), t('單價'), t('手續費'), t('帳上金額'), t('交割日'), tc('field', '帳戶'), t('狀態')], rows, ['', '', '', 'r', 'r', 'r', 'r', '', '', '']) +
        inv +
        action,
    ) +
    `<p><a href="/import">${t('← 所有回報')}</a></p>`
  );
}

/* ------------------------------------------------------------------ 異常偵測 */

export function anomaliesPage(db: DB, q: URLSearchParams): string {
  const drifts = amountDrifts(db);
  const dups = possibleDuplicates(db);
  const msg = q.get('error')
    ? note(`<div class="neg">${esc(q.get('error')!)}</div>`)
    : q.get('saved')
      ? note(`<div>${t('已更新。')}</div>`)
      : '';
  const pcs = (d: D.Dec) => `${d > D.ZERO ? '+' : ''}${(Number(D.toString(d, 6)) * 100).toFixed(1)}%`;
  const driftCard = card(
    t('週期收支的金額變了'),
    drifts.length
      ? table(
          [t('週期收支'), t('原本'), t('最近一次'), t('變動'), t('每單位'), ''],
          drifts.map((d) => [
            `<a href="/recurring/edit?id=${d.bill.id}">${clip(d.bill.comment ?? d.bill.target, 20)}</a>`,
            money(d.template, 2),
            `${money(d.last, 2)} <span class="dim tiny">${esc(d.lastDate)}</span>`,
            `<span class="${d.change > D.ZERO ? 'up' : 'down'}">${pcs(d.change)}</span>`,
            d.perUnit
              ? `${D.toString(d.perUnit.before, 4)} → <b>${D.toString(d.perUnit.after, 4)}</b> <span class="dim tiny">${t('{units} 單位', { units: money(d.perUnit.units, 3) })}</span>`
              : '—',
            `<form method="post" action="/anomaly/adopt" style="margin:0"><input type="hidden" name="id" value="${d.bill.id}"><button type="submit">${t('改成 {amount}', { amount: money(d.last, 2) })}</button></form>`,
          ]),
          ['', 'r', 'r', 'r', 'r', ''],
        ) +
          note(
            t('<div>前幾期都跟週期收支的金額一樣，最近一次卻不同，通常是配息率調整了。更新後，「未來 12 個月配息」和稅務試算就會用新的金額。</div>'),
          )
      : `<p class="dim">${t('沒有偵測到。')}</p>`,
  );
  const dupCard = card(
    t('可能重複記帳'),
    dups.length
      ? table(
          [tc('field', '帳戶'), t('金額'), t('備註'), t('第一筆'), t('第二筆'), ''],
          dups.map((d) => [
            `<a href="/account?id=${d.accountId}">${esc(d.account)}</a>`,
            money(d.amount, 2),
            clip(d.comment, 20),
            `<a href="/new?edit=${d.a.id}">${esc(d.a.date)} #${d.a.id}</a>`,
            `<a href="/new?edit=${d.b.id}">${esc(d.b.date)} #${d.b.id}</a>`,
            `<form method="post" action="/anomaly/dismiss" style="margin:0"><input type="hidden" name="key" value="${esc(d.key)}"><button type="submit">${t('不是重複')}</button></form>`,
          ]),
          ['', 'r', '', '', '', ''],
        ) +
          note(
            t('<div>同一個帳戶、同金額、同備註，三天內記了兩次，而且這個組合一年內只出現過這兩次。點進去刪掉多的那筆；如果真的是兩筆，按「不是重複」以後就不會再出現。</div>'),
          )
      : `<p class="dim">${t('最近 60 天沒有偵測到。')}</p>`,
  );
  return `<h1>${t('異常偵測')}</h1><p class="sub">${t('帳上可能有錯、或快要過期的數字')}</p>${msg}${driftCard}${dupCard}`;
}

/* ------------------------------------------------------------------ 增貸套利 */

export function carryPage(db: DB): string {
  const cfg = loadCarrySeed();
  if (!cfg)
    return `<h1>${t('增貸套利')}</h1><p class="dim">${t('尚未設定。在 <code>$LEDGER_HOME/seed/carry.json</code> 指定要追蹤的貸款與收益帳戶（範例見 <code>examples/seed/carry.example.json</code>）。')}</p>`;
  // The seed records the conversion as TWD -> foreign at a TWD rate, and the
  // loan is a TWD loan: the arithmetic is TWD throughout, so it needs a TWD base.
  if (baseCurrency(db) !== 'TWD')
    return `<h1>${t('增貸套利')}</h1>${note(t('這一頁的換匯成本與利息都以 TWD 計算（seed/carry.json 記的是台幣換外幣的匯率），只支援基準幣別 TWD 的帳本；這個帳本的基準幣別是 {base}。', { base: esc(baseCurrency(db)) }))}`;
  const c = carry(db, cfg);
  if (!c) return `<h1>${t('增貸套利')}</h1><p class="dim">${t('找不到設定的貸款。')}</p>`;
  // Without the role the paid interest would read as 0 and the carry as pure profit.
  if (!isMapped(db, 'mortgage_interest')) return `<h1>${t('增貸套利')}</h1>${note(unmappedHtml('mortgage_interest'))}`;
  const ratio = c.interest > D.ZERO ? Number(D.toString(D.div(c.income, c.interest), 4)) : 0;
  const hero =
    `<section class="card"><div class="hero">` +
    `<div><div class="tile-label">${t('配息 − 利息')}</div><div class="hero-num ${c.net >= D.ZERO ? 'up' : 'down'}">${c.net >= D.ZERO ? '+' : ''}${money(c.net)}<span class="hero-cur">TWD</span></div></div>` +
    tile(t('配息收入'), money(c.income)) +
    tile(t('增貸利息'), money(c.interest)) +
    tile(t('倍數'), `${ratio.toFixed(1)}×`) +
    tile(t('配息年化'), `${(c.incomeYield * 100).toFixed(1)}%`) +
    tile(t('房貸利率'), `${(Number(c.rate) * 100).toFixed(2)}%`) +
    tile(
      t('未實現匯差'),
      c.fx === null
        ? `<span class="dim" title="${t('沒有匯率')}">—</span>`
        : `<span class="${c.fx >= D.ZERO ? 'up' : 'down'}">${c.fx >= D.ZERO ? '+' : ''}${money(c.fx)}</span>`,
    ) +
    `</div></section>` +
    (c.unconverted
      ? note(tn('<b>不完整</b>：{n} 筆配息找不到匯率，沒有計入配息收入與「配息 − 利息」。', c.unconverted))
      : '');

  let ci = 0;
  let cn = 0;
  const cum = c.months.map((m) => {
    ci += Number(D.toString(m.income, 0));
    cn += Number(D.toString(m.interest, 0));
    return { x: m.month, income: ci, interest: cn };
  });
  const chart = card(
    t('累計配息 vs 累計利息'),
    lineChart(
      [
        { name: t('累計配息'), points: cum.map((p) => ({ x: p.x, y: p.income })) },
        { name: t('累計利息'), points: cum.map((p) => ({ x: p.x, y: p.interest })) },
      ],
      { id: 'carry', height: 220 },
    ),
  );

  const detail = card(
    t('明細'),
    table(
      [t('項目'), t('金額 TWD'), t('說明')],
      [
        [t('已繳利息'), money(c.interestPaid), t('{account} 的「{categories}」', { account: esc(c.config.loanAccount), categories: esc(roleNames(db, 'mortgage_interest').join(t('」「'))) })],
        [t('上次繳款後累積的利息'), money(c.interestAccrued), t('未繳本金 {outstanding} × {rate}%，按日計', { outstanding: money(c.outstanding), rate: (Number(c.rate) * 100).toFixed(2) })],
        [`<b>${t('利息合計')}</b>`, `<b>${money(c.interest)}</b>`, t('其中換成{currency}投資的 {share}% 應負擔 {amount}', { currency: esc(c.config.converted.currency), share: (Number(D.toString(c.investedShare, 4)) * 100).toFixed(1), amount: money(D.mul(c.interest, c.investedShare)) })],
        [t('配息收入'), money(c.income), tn('{foreign} {currency}，按每筆入帳日匯率換算，{n} 筆', c.rows.length, { foreign: money(c.incomeForeign, 2), currency: esc(c.config.converted.currency) })],
        [
          t('未實現匯差'),
          c.fx === null ? '—' : money(c.fx),
          t('{foreign} {currency} × (今天 {spot} − 換匯時 {rate})，換回台幣才算數', { foreign: money(D.parse(c.config.converted.foreign)), currency: esc(c.config.converted.currency), spot: c.spot ? D.toString(c.spot, 3) : '—', rate: esc(c.config.converted.rate) }),
        ],
        [
          t('未來一年（本金持續投入）'),
          `${money(c.forward.low)}${c.forward.high !== c.forward.low ? `–${money(c.forward.high)}` : ''} vs ${money(c.forward.interest)}`,
          t('配息 vs 一年利息。照各檔現在的配息率算，出場後換下一檔之間的空檔沒算；區間計息型商品可能是 0 到最高，所以給一個範圍'),
        ],
      ],
      ['', 'r', ''],
    ),
  );

  const rows = card(
    t('配息紀錄'),
    table(
      [t('日期'), tc('field', '帳戶'), t('原幣'), 'TWD'],
      c.rows.map((r) => [
        esc(r.date),
        esc(r.account.replace(/^股票__結構型商品/, '')),
        money(r.foreign, 2),
        r.base === null ? `<span class="dim" title="${t('沒有匯率')}">—</span>` : money(r.base),
      ]),
      ['', '', 'r', 'r'],
    ),
    undefined,
    undefined,
    true,
  );

  return (
    `<h1>${t('增貸套利')}</h1><p class="sub">${esc(c.config.title)} · ${t('截至 {date}', { date: esc(c.asOf) })}</p>${hero}${chart}${detail}` +
    note(
      `<div>${esc(c.config.note)}</div>` +
        t('<div>沒算進去的：結構型商品的本金風險（見 <a href="/structured">結構型商品</a>）、區間計息型商品以帳面金額計、配息的海外所得稅（見 <a href="/tax">稅務試算</a>）。</div>'),
    ) +
    rows
  );
}

/**
 * 「過去 12 個月實收」 opened up: the same rows the tile adds, grouped by what
 * paid them and then listed one by one. `?holding=` narrows the list to one
 * payer, which is what clicking a row of the summary does.
 */
export function incomeReceivedPage(db: DB, q?: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const { periods, rows, unconverted } = incomeReceived(db, 12);
  const filter = q?.get('holding') ?? '';
  const total = sumBase(rows);
  const first = periods[periods.length - 1] ?? '';
  const last = periods[0] ?? '';

  const groups = new Map<string, { holding: string; accountId: number | null; n: number; base: D.Dec | null; native: Map<string, D.Dec> }>();
  for (const r of rows) {
    const g = groups.get(r.holding) ?? { holding: r.holding, accountId: r.holdingAccountId, n: 0, base: D.ZERO, native: new Map() };
    g.n++;
    // A group with any unconvertible row has no base total: partial would read as complete.
    g.base = g.base === null || r.base === null ? null : g.base + r.base;
    g.native.set(r.currency, (g.native.get(r.currency) ?? D.ZERO) + r.amount);
    groups.set(r.holding, g);
  }
  const sorted = [...groups.values()].sort((a, b) => {
    if (a.base === null || b.base === null) return a.base === b.base ? 0 : a.base === null ? 1 : -1;
    return b.base > a.base ? 1 : b.base < a.base ? -1 : 0;
  });
  const dash = `<span class="dim" title="${t('沒有匯率')}">—</span>`;
  const holdingName = (h: string) => h.replace(/^(股票_+|債卷_|債券_|基金_|保險_)/, '');

  const summary = card(
    t('依來源'),
    table(
      [t('來源'), t('筆數'), t('原幣'), BASE, t('佔比')],
      sorted.map((g) => [
        `<a href="/income/received?holding=${encodeURIComponent(g.holding)}#rows">${esc(holdingName(g.holding))}</a>`,
        String(g.n),
        [...g.native].map(([c, v]) => `${money(v, c === 'TWD' ? 0 : 2)} <span class="dim tiny">${esc(c)}</span>`).join('<br>'),
        g.base === null ? dash : `<b>${money(g.base)}</b>`,
        total === D.ZERO || g.base === null ? '—' : pc(D.div(g.base, total)),
      ]),
      ['', 'r', 'r', 'r', 'r'],
    ),
    t('點來源名稱只看那一檔的明細'),
  );

  const shown = filter ? rows.filter((r) => r.holding === filter) : rows;
  const list = card(
    filter ? t('{name} 的明細', { name: holdingName(filter) }) : t('逐筆明細'),
    (filter ? `<p>${t('<a href="/income/received#rows">← 看全部</a> · 合計 <b>{total}</b> {base}', { total: money(sumBase(shown)), base: BASE })}</p>` : '') +
      table(
        [t('日期'), t('來源'), t('入帳帳戶'), t('原幣'), BASE, t('備註')],
        shown.map((r) => [
          `<a href="/new?edit=${r.id}">${esc(r.date)}</a>`,
          esc(holdingName(r.holding)),
          r.account === r.holding ? `<span class="dim">${t('同上')}</span>` : `<a href="/account?id=${r.accountId}">${esc(r.account)}</a>`,
          `${money(r.amount, r.currency === 'TWD' ? 0 : 2)} <span class="dim tiny">${esc(r.currency)}</span>`,
          r.base === null ? dash : money(r.base),
          `<span class="dim tiny">${clip(r.comment ?? '', 24)}</span>`,
        ]),
        ['', '', '', 'r', 'r', ''],
      ),
    undefined,
    'rows',
  );

  return `
<h1>${t('過去 12 個月實收')}</h1>
<p class="sub">${t('<a href="/income">← 配息</a> · ')}${first ? t('{first} ～ {last}（最近 12 個有入帳的月份）', { first: esc(first), last: esc(last) }) : t('還沒有任何入帳')}${t('· 每筆按入帳當天匯率換成 {base}', { base: BASE })}</p>
<section class="card"><div class="hero">
  ${tile(t('合計'), `${money(total)} <span class="hero-cur">${BASE}</span>`)}
  ${tile(t('筆數'), String(rows.length))}
  ${tile(t('來源'), String(groups.size))}
  ${tile(t('月平均'), periods.length ? money(total / BigInt(periods.length)) : '—')}
</div></section>
${unconverted.length ? note(t('<b>合計不完整</b>：{currencies} 沒有匯率，該幣別的配息沒有計入 {base} 合計（顯示「—」）。', { currencies: unconverted.map(esc).join(listSep()), base: BASE })) : ''}
${summary}
${list}
${note(t('<div>跟「配息」頁的「過去 12 個月實收」用同一套規則：投資帳戶的收入、配到銀行帳戶但認得出是哪一檔的配息、以及分類為配息的收入；賣股價金和薪資不算。日期點進去可以修改那筆交易。</div>'))}`;
}
