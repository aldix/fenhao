/**
 * Editors for the configuration the ledger cannot derive: loans, property,
 * policy marks, pension statements, bond terms, structured notes and manual
 * prices.
 *
 * Every form posts to a route handled by `configPost`. A refused save does not
 * redirect: the same page is rendered again (HTTP 422) with what was typed and
 * the reason, so nothing has to be retyped. A good save redirects
 * (POST/redirect/GET). The validation itself lives next to each engine
 * (loans.ts, property.ts, ...), so the CLI, the demo generator and these pages
 * share one set of rules.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import {
  allLoans,
  deleteLoan,
  getLoan,
  loanAccount,
  loanFromInput,
  outstanding,
  REPAYMENTS,
  saveLoan,
  schedule,
  type Loan,
  type LoanInput,
} from '../loans.js';
import { listBills } from '../recurring.js';
import { bondTerms, bondViews, COUPON_FREQUENCIES, deleteBondTerms, loadBondSeed, saveBondTerms } from '../bonds.js';
import { checkPension, deletePensionStatement, loadPensionSeed, pensionStatements, pensionValues, savePensionStatement } from '../pension.js';
import { deletePolicyMark, loadInsuranceSeed, policyPerformance, policyValuations, savePolicyMark } from '../insurance.js';
import {
  allProperties,
  deleteProperty,
  deleteValuation,
  propertyLoanIds,
  propertyValueAt,
  saveProperty,
  saveValuation,
  valuations,
} from '../property.js';
import { asPercent, FormError, isAdopted, minorField, today, userSource } from '../edits.js';
import {
  ACCRUAL_SERIES,
  deleteStructured,
  loadStructuredSeed,
  saveStructured,
  STRUCTURED_KINDS,
  structuredProduct,
} from '../structured.js';
import { structuredRisk } from '../risk.js';
import { accrual } from '../rates.js';
import { deleteManualPrice, loadManualPriceSeed, manualPriceSecurities, priceRows, saveManualPrice } from '../manual-prices.js';
import { esc } from './charts.js';
import { accountLink, card, note, rowIcon, signClass } from './layout.js';
import { baseCurrency } from '../base-currency.js';
import { N_, listSep, t, tc, tn } from '../i18n/index.js';

// ------------------------------------------------------------------ shared bits

const money = (d: D.Dec, currency = 'TWD'): string => D.format(d, currency === 'TWD' ? 0 : 2);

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

const hero = (tiles: string[]): string => `<section class="card"><div class="hero">${tiles.join('')}</div></section>`;

const refused = (error: string | null | undefined): string => (error ? note(t('<b>沒有存檔</b>：{error}', { error: esc(error) })) : '');

const savedNote = (q: URLSearchParams, what = t('已存檔')): string =>
  q.get('saved') ? note(`<b>${esc(what)}</b>`) : q.get('deleted') ? note(t('<b>已刪除</b>：{what}', { what: esc(q.get('deleted') ?? '') })) : '';

/** Field value: what was posted when re-displaying a refused form, else the stored value. */
function picker(form: URLSearchParams | undefined) {
  return (key: string, stored: string | number | null | undefined): string =>
    form ? (form.get(key) ?? '') : stored === null || stored === undefined ? '' : String(stored);
}

const sel = (a: unknown, b: unknown): string => (String(a) === String(b) ? ' selected' : '');

function currencyOptions(db: DB, selected: string): string {
  const used = new Set(
    (db.prepare('SELECT DISTINCT currency FROM accounts').all() as Array<{ currency: string }>).map((r) => r.currency),
  );
  const all = db.prepare('SELECT code FROM currencies ORDER BY code').all() as Array<{ code: string }>;
  const opt = (c: { code: string }) => `<option value="${esc(c.code)}"${sel(c.code, selected)}>${esc(c.code)}</option>`;
  const first = all.filter((c) => used.has(c.code) || c.code === selected);
  const rest = all.filter((c) => !used.has(c.code) && c.code !== selected);
  return first.map(opt).join('') + (rest.length ? `<optgroup label="${t('其他幣別')}">${rest.map(opt).join('')}</optgroup>` : '');
}

/** A delete button in its own form, confirmed through data-confirm (static/app.js). */
function deleteButton(action: string, fields: Record<string, string | number>, question: string, label = t('刪除')): string {
  return (
    `<form method="post" action="${action}" style="display:inline" data-confirm="${esc(question)}">` +
    Object.entries(fields)
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(String(v))}">`)
      .join('') +
    `<button type="submit" class="rowact" title="${esc(label)}">${rowIcon('delete', label)}</button></form>`
  );
}

/** Recurring transfers into an account: a mortgage's monthly payment, a policy's premium. */
function billsInto(db: DB, accountId: number) {
  return listBills(db).filter((b) => b.type === 'transfer' && b.toAccountId === accountId);
}

const provenanceHint = (): string => t('留空會記為「{source}」', { source: userSource() });

const seedHint = (adopted: boolean, seeded: boolean, file: string): string =>
  !seeded
    ? t('在這裡建立')
    : adopted
      ? t('原本來自 seed/{file}.json；已在這裡修改過，之後重新匯入不會蓋掉', { file })
      : t('來自 seed/{file}.json；在這裡修改後就以這裡為準，重新匯入不會蓋掉', { file });

// ------------------------------------------------------------------ loans

function loanInput(form: URLSearchParams): LoanInput {
  const froms = form.getAll('rateFrom');
  const values = form.getAll('rateValue');
  const sources = form.getAll('rateSource');
  return {
    id: Number(form.get('id')) || null,
    name: form.get('name'),
    lender: form.get('lender'),
    currency: form.get('currency'),
    principal: form.get('principal'),
    termMonths: form.get('termMonths'),
    annualRate: form.get('annualRate'),
    drawnDate: form.get('drawnDate'),
    firstPaymentDate: form.get('firstPaymentDate'),
    monthlyPayment: form.get('monthlyPayment'),
    statedOutstanding: form.get('statedOutstanding'),
    statedAsOf: form.get('statedAsOf'),
    accountId: form.get('accountId'),
    graceMonths: form.get('graceMonths'),
    repayment: form.get('repayment'),
    note: form.get('note'),
    rates: froms.map((f, i) => ({ from: f, rate: values[i] ?? '', source: sources[i] ?? '' })),
  };
}

/** The schedule the engine will use, by year, with the headline numbers. */
function loanPreview(loan: Loan, title: string): string {
  const rows = schedule(loan);
  const on = today();
  const interest = D.sum(rows.map((r) => r.interest));
  const firstFull = rows.find((r) => r.n === loan.grace_months + 1) ?? rows[0];
  const byYear = new Map<string, { principal: D.Dec; interest: D.Dec; closing: D.Dec; n: number; rates: Set<string> }>();
  for (const r of rows) {
    const y = r.date.slice(0, 4);
    const e = byYear.get(y) ?? { principal: D.ZERO, interest: D.ZERO, closing: D.ZERO, n: 0, rates: new Set<string>() };
    e.principal += r.principal;
    e.interest += r.interest;
    e.closing = r.closing;
    e.n++;
    e.rates.add(D.toString(D.mul(r.rate, D.parse('100')), 3));
    byYear.set(y, e);
  }
  const cur = loan.currency;
  const changes = loan.rates.length
    ? loan.rates
        .map((c) => {
          const r = rows.find((x) => x.date >= c.from_date);
          return r ? t('{date} 起 {rate}%，月付 {payment}', { date: esc(c.from_date), rate: esc(asPercent(c.annual_rate)), payment: money(r.principal + r.interest, cur) }) : '';
        })
        .filter(Boolean)
        .join('<br>')
    : '';
  return (
    hero([
      tile(loan.repayment === 'equal_principal' ? t('首期月付（寬限期後）') : t('月付金'), money(firstFull ? firstFull.principal + firstFull.interest : D.ZERO, cur)),
      tile(t('總利息'), money(interest, cur)),
      tile(t('最後一期'), esc(rows.at(-1)?.date ?? '—')),
      tile(t('今天尚欠本金'), money(outstanding(loan, on), cur)),
    ]) +
    card(
      title,
      table(
        [t('年度'), t('期數'), t('年利率'), t('本金'), t('利息'), t('年底餘額')],
        [...byYear].map(([y, e]) => [
          esc(y),
          String(e.n),
          `${[...e.rates].map((x) => esc(x.replace(/0+$/, '').replace(/\.$/, ''))).join(' → ')}%`,
          money(e.principal, cur),
          money(e.interest, cur),
          money(e.closing, cur),
        ]),
        ['', 'r', 'r', 'r', 'r', 'r'],
      ) +
        (changes ? `<p class="sub" style="margin-top:10px">${t('利率調整後重新攤還：')}<br>${changes}</p>` : '') +
        (loan.stated_outstanding !== null
          ? `<p class="sub">${t('「今天尚欠本金」從銀行回報的 {date} 餘額 {balance} 往後推算，不是從原始金額攤還。', { date: esc(loan.stated_asof ?? ''), balance: money(D.fromMinor(loan.stated_outstanding), cur) })}</p>`
          : ''),
      `${tn('{n} 期', rows.length)} · ${t(REPAYMENTS[loan.repayment])}${loan.grace_months ? tn(' · 寬限期 {n} 個月只繳利息', loan.grace_months) : ''}`,
    )
  );
}

/** The 3-leg mortgage bill: link to the existing one, or to a prefilled new one. */
function mortgageBillCard(db: DB, loan: Loan): string {
  if (loan.account_id === null)
    return note(
      t('<div>這筆貸款還沒有對應的<b>負債帳戶</b>。有了帳戶，每月的房貸週期收支才能自動拆成「轉帳＋本金＋利息」三筆。</div>') +
        t('<div><a href="/account/edit?class=loan">新增一個貸款類帳戶</a>，再回來在上面的「負債帳戶」選它。</div>'),
    );
  const acc = loanAccount(db, loan);
  if (!acc) return note(t('<div>連結的負債帳戶（#{id}）不存在。請在上面重新選擇。</div>', { id: loan.account_id }));
  const bills = billsInto(db, acc.id);
  if (bills.length)
    return note(
      t('<div>每月還款已經有週期收支：{bills}。過帳時會寫成轉帳＋本金＋利息三筆，本金利息用這裡的條件推算。</div>', {
        bills: bills.map((b) => t('<a href="/recurring/edit?id={id}">#{id}</a>（下次 {date}）', { id: b.id, date: esc(b.nextDate) })).join(listSep()),
      }),
    );
  const next = schedule(loan).find((r) => r.date >= today());
  const params = new URLSearchParams({
    type: 'transfer',
    toAccountId: String(acc.id),
    amount: next ? D.toString(next.principal + next.interest, 2) : D.toString(D.fromMinor(loan.monthly_payment), 2),
    nextDate: next?.date ?? today(),
    comment: t('房貸 {name}', { name: loan.name }),
  });
  return note(
    t('<div>還沒有每月還款的週期收支。<a href="/recurring/edit?{params}"><b>建立房貸週期收支 →</b></a>（已帶入金額、日期和轉入帳戶，只要選扣款帳戶）。過帳時會自動寫成轉帳＋本金＋利息三筆。</div>', { params: esc(params.toString()) }),
  );
}

export function loanEditPage(db: DB, q: URLSearchParams, form?: URLSearchParams, error?: string, preview?: Loan): string {
  const id = Number(form?.get('id') ?? q.get('id') ?? 0);
  const loan = id ? getLoan(db, id) : undefined;
  if (id && !loan) return `<h1>${t('找不到這筆貸款')}</h1><p class="sub"><a href="/loans">${t('回貸款列表')}</a></p>`;
  const v = picker(form);
  const accounts = db
    .prepare("SELECT id, name, currency FROM accounts WHERE asset_class = 'loan' ORDER BY is_closed, name")
    .all() as Array<{ id: number; name: string; currency: string }>;
  const accountNow = v('accountId', loan?.account_id ?? '');
  const rates = form
    ? form.getAll('rateFrom').map((f, i) => ({ from: f, rate: form.getAll('rateValue')[i] ?? '', source: form.getAll('rateSource')[i] ?? '' }))
    : (loan?.rates ?? []).map((r) => ({ from: r.from_date, rate: asPercent(r.annual_rate), source: r.source }));
  while (rates.filter((r) => !r.from && !r.rate && !r.source).length < 2) rates.push({ from: '', rate: '', source: '' });
  const repayment = v('repayment', loan?.repayment ?? 'annuity');

  return `
<h1>${loan ? t('修改貸款：{name}', { name: esc(loan.name) }) : t('新增貸款')}</h1>
<p class="sub">${loan ? esc(seedHint(isAdopted(db, 'loans', loan.id), loan.id < 900_000, 'loans')) + ' · ' : ''}<a href="/loans">${t('回貸款列表')}</a></p>
${savedNote(q)}
${refused(error)}

<section class="card">
<form method="post" action="/loans/save" class="entry">
  ${loan ? `<input type="hidden" name="id" value="${loan.id}">` : ''}
  <div class="entry-grid">
    <label class="span2">${t('名稱')}<input type="text" name="name" value="${esc(v('name', loan?.name))}" required placeholder="${t('例如「房貸 第一順位」')}"></label>
    <label>${t('貸款機構')}<input type="text" name="lender" value="${esc(v('lender', loan?.lender))}" placeholder="${t('選填')}"></label>
    <label>${t('幣別')}<select name="currency">${currencyOptions(db, v('currency', loan?.currency ?? baseCurrency(db)))}</select></label>
    <label>${t('貸款金額')}<input type="text" name="principal" inputmode="decimal" value="${esc(v('principal', minorField(loan?.principal)))}" required placeholder="12000000"></label>
    <label>${t('年利率（%）')}<input type="text" name="annualRate" inputmode="decimal" value="${esc(v('annualRate', asPercent(loan?.annual_rate)))}" required placeholder="2.185"></label>
    <label>${t('期數（月）')}<input type="text" name="termMonths" inputmode="numeric" value="${esc(v('termMonths', loan?.term_months))}" required placeholder="${t('360 = 30 年')}"></label>
    <label>${t('還款方式')}<select name="repayment">${Object.entries(REPAYMENTS)
      .map(([k, label]) => `<option value="${k}"${sel(k, repayment)}>${esc(t(label))}</option>`)
      .join('')}</select></label>
    <label>${t('寬限期（月）')}<input type="text" name="graceMonths" inputmode="numeric" value="${esc(v('graceMonths', loan?.grace_months || ''))}" placeholder="${t('0 = 沒有；只繳利息的月數')}"></label>
    <label>${t('撥款日')}<input type="date" name="drawnDate" value="${esc(v('drawnDate', loan?.drawn_date))}"></label>
    <label>${t('首次還款日')}<input type="date" name="firstPaymentDate" value="${esc(v('firstPaymentDate', loan?.first_payment_date))}" required></label>
    <label>${t('月付金')}<input type="text" name="monthlyPayment" inputmode="decimal" value="${esc(v('monthlyPayment', loan && loan.repayment === 'annuity' ? minorField(loan.monthly_payment) : ''))}" placeholder="${t('留空 = 依利率與期數計算')}"></label>
    <label>${t('負債帳戶')}<select name="accountId"><option value="">${t('（未連結）')}</option>${accounts
      .map((a) => `<option value="${a.id}"${sel(String(a.id), accountNow)}>${t('{name}（{currency}）', { name: esc(a.name), currency: esc(a.currency) })}</option>`)
      .join('')}</select></label>
    <label>${t('銀行回報的餘額')}<input type="text" name="statedOutstanding" inputmode="decimal" value="${esc(v('statedOutstanding', minorField(loan?.stated_outstanding)))}" placeholder="${t('選填：對帳單上的未償本金')}"></label>
    <label>${t('該餘額的日期')}<input type="date" name="statedAsOf" value="${esc(v('statedAsOf', loan?.stated_asof))}"></label>
    <label class="span2">${t('來源 / 備註')}<input type="text" name="note" value="${esc(v('note', loan?.note))}" placeholder="${t('{hint}，例如「貸款契約第 3 條」', { hint: esc(provenanceHint()) })}"></label>
  </div>
  <h3 style="font-size:13px;margin:18px 0 6px">${t('利率調整')} <span class="dim tiny" style="font-weight:400">${t('· 浮動利率：從該日的那一期起改用新利率，剩下的期數重新攤還')}</span></h3>
  <div class="wrap"><table><thead><tr><th>${t('生效日（該期還款日）')}</th><th>${t('年利率（%）')}</th><th>${t('來源')}</th></tr></thead><tbody>
  ${rates
    .map(
      (r) => `<tr><td><input type="date" name="rateFrom" value="${esc(r.from)}"></td>
        <td><input type="text" name="rateValue" inputmode="decimal" value="${esc(r.rate)}" placeholder="2.31" style="width:7em"></td>
        <td><input type="text" name="rateSource" value="${esc(r.source)}" placeholder="${t('例如「央行升息 0.125 碼，銀行通知函」')}"></td></tr>`,
    )
    .join('')}
  </tbody></table></div>
  <div style="margin-top:16px;display:flex;gap:10px;flex-wrap:wrap">
    <button type="submit" class="primary" name="action" value="save">${t('儲存')}</button>
    <button type="submit" name="action" value="preview">${t('先預覽攤還表')}</button>
    <a href="/loans"><button type="button">${t('取消')}</button></a>
  </div>
</form>
${
  loan
    ? `<div style="margin-top:12px">${deleteButton('/loans/delete', { id: loan.id }, t('刪除貸款「{name}」？攤還表與利率調整都會刪掉，帳本裡的交易不受影響。', { name: loan.name }))} <span class="dim tiny">${t('刪除這筆貸款')}</span></div>`
    : ''
}
</section>

${preview ? loanPreview(preview, t('預覽：存檔後的攤還表（尚未存檔）')) : loan ? loanPreview(loan, t('攤還表')) : ''}
${loan && !preview ? mortgageBillCard(db, loan) : ''}
${note(
  t('<div><b>月付金留空</b>會用本息平均攤還公式算出（寬限期後、首期利率）。對帳單上的月付金和算出來的差幾元很常見 —— 照對帳單填就好。</div>') +
    t('<div><b>銀行回報的餘額</b>填了之後，尚欠本金就從那個數字往後推，比從原始金額攤還可靠。</div>') +
    t('<div class="dim tiny">利率調整的日期是「從哪一期還款開始適用」。銀行按日計息的小差異，過帳時會用上一期實際利息校準。</div>'),
)}`;
}

export function loansIntro(db: DB): string {
  const n = (db.prepare('SELECT COUNT(*) AS n FROM loans').get() as { n: number }).n;
  return n
    ? ''
    : `<section class="card"><p class="empty">${t('還沒有貸款。')}</p>
<p class="sub">${t('房貸、信貸、車貸：填原始金額、利率和期數，這裡會算出攤還表，負債和淨資產也會跟著對。\n有浮動利率或寬限期也可以設定。')}</p>
<p><a href="/loans/edit"><button type="button" class="primary">${t('新增貸款')}</button></a></p></section>`;
}

// ------------------------------------------------------------------ property

/** Outstanding on the loans linked to a property, in its currency; other currencies are listed, not added. */
function linkedDebt(db: DB, propertyId: number, currency: string, on: string): { owed: D.Dec; names: string[]; foreign: string[] } {
  const ids = new Set(propertyLoanIds(db, propertyId));
  const loans = allLoans(db).filter((l) => ids.has(l.id));
  return {
    owed: D.sum(loans.filter((l) => l.currency === currency).map((l) => outstanding(l, on))),
    names: loans.map((l) => l.name),
    foreign: loans.filter((l) => l.currency !== currency).map((l) => t('{name}（{currency}）', { name: l.name, currency: l.currency })),
  };
}

export function propertyListPage(db: DB, q: URLSearchParams): string {
  const on = today();
  const props = allProperties(db);
  const rows = props.map((p) => {
    const vals = valuations(db, p.id);
    const v = on < p.acquired_date ? null : propertyValueAt(vals, on);
    const cost = D.fromMinor(p.purchase_price);
    const debt = linkedDebt(db, p.id, p.currency, on);
    const last = vals.at(-1);
    return [
      `<b><a href="/property/edit?id=${p.id}">${esc(p.name)}</a></b>` + (p.currency !== baseCurrency(db) ? ` <span class="dim tiny">${esc(p.currency)}</span>` : ''),
      esc(p.acquired_date),
      money(cost, p.currency),
      v ? `<b>${money(v.value, p.currency)}</b><br><span class="dim tiny">${v.interpolated ? t('兩次估值之間，直線內插') : esc(last?.source ?? '')}</span>` : `<span class="dim">${t('尚未取得')}</span>`,
      v ? `<span class="${signClass(v.value - cost)}">${money(v.value - cost, p.currency)}</span>` : '—',
      debt.names.length ? money(debt.owed, p.currency) + (debt.foreign.length ? `<br><span class="flag tiny">${t('另有 {loans} 未合計', { loans: esc(debt.foreign.join(listSep())) })}</span>` : '') : `<span class="dim">${t('未連結')}</span>`,
      v && debt.names.length ? `<b>${money(v.value - debt.owed, p.currency)}</b>` : '—',
      `${tn('{n} 筆', vals.length)}<br><span class="dim tiny">${t('最近 {date}', { date: esc(last?.date ?? '—') })}</span>`,
      `<a class="rowact" href="/property/edit?id=${p.id}" title="${t('修改')}">${rowIcon('edit')}</a>`,
    ];
  });
  return `
<h1>${t('不動產')}</h1>
<p class="sub">${t('房子不在任何報價裡：價值是你給的幾個估值點，中間直線內插 · <a href="/property/edit">新增不動產</a>')}</p>
${savedNote(q)}
${
  props.length
    ? card(
        t('不動產'),
        table([t('名稱'), t('取得日'), t('購入價'), t('目前估值'), t('未實現'), t('連結貸款尚欠'), t('淨值'), t('估值紀錄'), ''], rows, ['', '', 'r', 'r', 'r', 'r', 'r', '', '']),
        t('淨值 = 估值 − 連結貸款尚欠本金（同幣別）'),
      )
    : `<section class="card"><p class="empty">${t('還沒有不動產。')}</p>
<p class="sub">${t('房子、土地、車位：填取得日和購入價，之後每次有估值（實價登錄、鑑價、仲介估價）就加一筆，\n淨資產會在估值之間平滑變化，不會在某個月突然跳一大段。')}</p>
<p><a href="/property/edit"><button type="button" class="primary">${t('新增不動產')}</button></a></p></section>`
}`;
}

export function propertyEditPage(
  db: DB,
  q: URLSearchParams,
  form?: URLSearchParams,
  error?: string,
  valuationForm?: URLSearchParams,
  valuationError?: string,
): string {
  const id = Number(form?.get('id') ?? valuationForm?.get('propertyId') ?? q.get('id') ?? 0);
  const p = id ? allProperties(db).find((x) => x.id === id) : undefined;
  if (id && !p) return `<h1>${t('找不到這筆不動產')}</h1><p class="sub"><a href="/property">${t('回不動產列表')}</a></p>`;
  const v = picker(form);
  const linked = new Set(form ? form.getAll('loanId').map(Number) : p ? propertyLoanIds(db, p.id) : []);
  const loans = allLoans(db);
  const vals = p ? valuations(db, p.id) : [];
  const on = today();
  const now = p && on >= p.acquired_date ? propertyValueAt(vals, on) : null;
  const debt = p ? linkedDebt(db, p.id, p.currency, on) : null;
  const vv = (k: string, d = '') => (valuationForm ? (valuationForm.get(k) ?? '') : d);

  return `
<h1>${p ? t('不動產：{name}', { name: esc(p.name) }) : t('新增不動產')}</h1>
<p class="sub">${p ? esc(seedHint(isAdopted(db, 'property', p.id), p.id < 900_000, 'property')) + ' · ' : ''}<a href="/property">${t('回不動產列表')}</a></p>
${savedNote(q)}
${refused(error)}
${
  p && now
    ? hero([
        tile(t('目前估值'), money(now.value, p.currency)),
        tile(t('購入價'), money(D.fromMinor(p.purchase_price), p.currency)),
        tile(t('連結貸款尚欠'), debt && debt.names.length ? money(debt.owed, p.currency) : '—'),
        tile(t('淨值'), debt && debt.names.length ? money(now.value - debt.owed, p.currency) : '—'),
      ])
    : ''
}
<section class="card">
<form method="post" action="/property/save" class="entry">
  ${p ? `<input type="hidden" name="id" value="${p.id}">` : ''}
  <div class="entry-grid">
    <label class="span2">${t('名稱')}<input type="text" name="name" value="${esc(v('name', p?.name))}" required placeholder="${t('例如「信義區 公寓」')}"></label>
    <label>${t('幣別')}<select name="currency">${currencyOptions(db, v('currency', p?.currency ?? baseCurrency(db)))}</select></label>
    <label>${t('取得日')}<input type="date" name="acquiredDate" value="${esc(v('acquiredDate', p?.acquired_date))}" required></label>
    <label>${t('購入價')}<input type="text" name="purchasePrice" inputmode="decimal" value="${esc(v('purchasePrice', minorField(p?.purchase_price)))}" required placeholder="16000000"></label>
    <label class="span2">${t('備註')}<input type="text" name="note" value="${esc(v('note', p?.note))}" placeholder="${t('選填，例如「含車位；2019 年裝修 150 萬未計入」')}"></label>
  </div>
  <h3 style="font-size:13px;margin:18px 0 6px">${t('這間房子的貸款')} <span class="dim tiny" style="font-weight:400">${t('· 用來算淨值（估值減尚欠本金）')}</span></h3>
  ${
    loans.length
      ? loans
          .map(
            (l) =>
              `<label style="display:inline-flex;gap:6px;margin-right:16px"><input type="checkbox" name="loanId" value="${l.id}"${linked.has(l.id) ? ' checked' : ''}>${esc(l.name)}${l.currency !== v('currency', p?.currency ?? baseCurrency(db)) ? ` <span class="dim tiny">${esc(l.currency)}</span>` : ''}</label>`,
          )
          .join('')
      : `<p class="sub">${t('還沒有貸款。<a href="/loans/edit">新增貸款</a>之後可以回來連結。')}</p>`
  }
  ${p ? '' : `<p class="sub">${t('存檔時會把購入價記成第一筆估值（取得日、來源「購入價」）。')}</p>`}
  <div style="margin-top:16px;display:flex;gap:10px">
    <button type="submit" class="primary">${t('儲存')}</button>
    <a href="/property"><button type="button">${t('取消')}</button></a>
  </div>
</form>
${p ? `<div style="margin-top:12px">${deleteButton('/property/delete', { id: p.id }, tn('刪除不動產「{name}」和它的 {n} 筆估值？', vals.length, { name: p.name }))} <span class="dim tiny">${t('刪除這筆不動產')}</span></div>` : ''}
</section>

${
  p
    ? card(
        t('估值紀錄'),
        refused(valuationError) +
          (vals.length
            ? table(
                [t('日期'), t('估值'), t('來源'), ''],
                [...vals].reverse().map((x) => [
                  esc(x.date),
                  money(x.value, p.currency),
                  `<span class="dim tiny">${esc(x.source)}</span>`,
                  deleteButton('/property/valuation/delete', { propertyId: p.id, date: x.date }, t('刪除 {date} 的估值？', { date: x.date })),
                ]),
                ['', 'r', '', ''],
              )
            : `<p class="sub">${t('還沒有估值 —— 沒有估值的不動產不會算進淨資產。')}</p>`) +
          `<form method="post" action="/property/valuation/save" class="entry" style="margin-top:14px">
             <input type="hidden" name="propertyId" value="${p.id}">
             <div class="entry-grid">
               <label>${t('估值日期')}<input type="date" name="date" value="${esc(vv('date', on))}" required></label>
               <label>${t('估值')}<input type="text" name="value" inputmode="decimal" value="${esc(vv('value'))}" required placeholder="18500000"></label>
               <label class="span2">${t('來源')}<input type="text" name="source" value="${esc(vv('source'))}" placeholder="${t('{hint}，例如「實價登錄 同社區 2026-09 每坪 85 萬」', { hint: esc(provenanceHint()) })}"></label>
             </div>
             <div style="margin-top:12px"><button type="submit" class="primary">${t('加入估值')}</button>
               <span class="dim tiny">${t('同一天已有估值的話會被取代')}</span></div>
           </form>`,
        t('兩次估值之間直線內插，第一筆之前與最後一筆之後持平'),
      )
    : ''
}`;
}

// ------------------------------------------------------------------ insurance

const xirrText = (v: number | null): string =>
  v === null ? '<span class="dim">n/a</span>' : `<span class="${v >= 0 ? 'up' : 'down'}">${(v * 100).toFixed(2)}%</span>`;

function policyAccounts(db: DB): Array<{ id: number; name: string; currency: string; is_closed: number }> {
  return db
    .prepare("SELECT id, name, currency, is_closed FROM accounts WHERE asset_class = 'insurance' ORDER BY is_closed, name")
    .all() as Array<{ id: number; name: string; currency: string; is_closed: number }>;
}

export function insuranceListPage(db: DB, q: URLSearchParams): string {
  const accounts = policyAccounts(db);
  const perf = new Map(policyPerformance(db).map((p) => [p.accountId, p]));
  return `
<h1>${t('保單')}</h1>
<p class="sub">${t('儲蓄險、投資型保單：保費從帳本來，保單價值用對帳單上的日期與金額，算出你自己的 XIRR ·\n<a href="/account/edit?class=insurance">新增保單帳戶</a>')}</p>
${savedNote(q)}
${
  accounts.length
    ? card(
        t('保單'),
        table(
          [t('保單'), t('總保費'), t('目前價值'), t('依據'), 'XIRR', t('對帳單'), ''],
          accounts.map((a) => {
            const p = perf.get(a.id);
            const marks = policyValuations(db, a.id);
            return [
              `<b><a href="/insurance/edit?account=${a.id}">${esc(a.name)}</a></b> <span class="dim tiny">${esc(a.currency)}</span>` +
                (a.is_closed ? ` <span class="pill">${t('已結清')}</span>` : ''),
              p ? money(p.premiums, a.currency) : `<span class="dim">${t('沒有保費紀錄')}</span>`,
              p ? money(p.value, a.currency) : '—',
              `<span class="dim tiny">${esc(p?.valueBasis ?? '')}</span>`,
              p ? xirrText(p.xirr) : '—',
              marks.length ? `${tn('{n} 筆', marks.length)}<br><span class="dim tiny">${t('最近 {date}', { date: esc(marks.at(-1)!.date) })}</span>` : `<span class="flag">${t('沒有')}</span>`,
              `<a class="rowact" href="/insurance/edit?account=${a.id}" title="${t('保單價值')}">${rowIcon('edit')}</a>`,
            ];
          }),
          ['', 'r', 'r', '', 'r', '', ''],
        ),
        t('沒有對帳單的保單用帳戶餘額當價值'),
      )
    : `<section class="card"><p class="empty">${t('還沒有保單帳戶。')}</p>
<p class="sub">${t('一張保單是一個「保險」類的帳戶：繳保費就是轉帳進這個帳戶，可以設成週期收支。\n保險公司寄來的保單價值（或解約金表上的數字）加在這裡，就能算出這張保單實際的報酬率。')}</p>
<p><a href="/account/edit?class=insurance"><button type="button" class="primary">${t('新增保單帳戶')}</button></a></p></section>`
}`;
}

export function insuranceEditPage(db: DB, q: URLSearchParams, form?: URLSearchParams, error?: string): string {
  const id = Number(form?.get('accountId') ?? q.get('account') ?? 0);
  const a = policyAccounts(db).find((x) => x.id === id);
  if (!a) return `<h1>${t('找不到這張保單')}</h1><p class="sub">${t('只有「保險」類的帳戶可以設定保單價值。<a href="/insurance">回保單列表</a>')}</p>`;
  const marks = policyValuations(db, a.id);
  const p = policyPerformance(db).find((x) => x.accountId === a.id);
  const bills = billsInto(db, a.id);
  const fv = (k: string, d = '') => (form ? (form.get(k) ?? '') : d);
  const premiumLink = `/recurring/edit?${new URLSearchParams({ type: 'transfer', toAccountId: String(a.id), comment: t('保費 {name}', { name: a.name }) }).toString()}`;
  return `
<h1>${t('保單：{name}', { name: esc(a.name) })}</h1>
<p class="sub">${esc(a.currency)} · ${esc(seedHint(isAdopted(db, 'insurance', a.id), loadInsuranceSeed().marks.some((m) => m.account === a.name), 'insurance').replace(t('在這裡建立'), t('保單價值在這裡維護')))} ·
${accountLink(a.id, t('帳戶明細'))} · <a href="/insurance">${t('回保單列表')}</a></p>
${savedNote(q)}
${
  p
    ? hero([
        tile(t('總保費'), money(p.premiums, a.currency)),
        tile(t('目前價值'), money(p.value, a.currency)),
        tile(t('已領現金'), money(p.received, a.currency)),
        tile('XIRR', xirrText(p.xirr)),
      ])
    : note(t('這個帳戶還沒有任何保費轉入，算不出報酬率。繳保費請記成「轉帳到這個帳戶」。'))
}
${card(
  t('保單價值（對帳單）'),
  refused(error) +
    (marks.length
      ? table(
          [t('日期'), t('保單價值'), t('來源'), ''],
          [...marks].reverse().map((m) => [
            esc(m.date),
            money(m.value, a.currency),
            `<span class="dim tiny">${esc(m.source)}</span>`,
            deleteButton('/insurance/mark/delete', { accountId: a.id, date: m.date }, t('刪除 {date} 的保單價值？', { date: m.date })),
          ]),
          ['', 'r', '', ''],
        )
      : `<p class="sub">${t('還沒有保單價值 —— 目前用帳戶餘額當價值。')}</p>`) +
    `<form method="post" action="/insurance/mark/save" class="entry" style="margin-top:14px">
       <input type="hidden" name="accountId" value="${a.id}">
       <div class="entry-grid">
         <label>${t('對帳單日期')}<input type="date" name="date" value="${esc(fv('date', today()))}" required></label>
         <label>${t('保單價值（{currency}）', { currency: esc(a.currency) })}<input type="text" name="value" inputmode="decimal" value="${esc(fv('value'))}" required placeholder="11250.50"></label>
         <label class="span2">${t('來源')}<input type="text" name="source" value="${esc(fv('source'))}" placeholder="${t('{hint}，例如「2026 年度保單價值通知書」', { hint: esc(provenanceHint()) })}"></label>
       </div>
       <div style="margin-top:12px"><button type="submit" class="primary">${t('加入保單價值')}</button>
         <span class="dim tiny">${t('同一天已有的會被取代')}</span></div>
     </form>`,
  t('兩次對帳單之間直線內插；第一筆之前沿用帳戶餘額'),
)}
${card(
  t('保費'),
  (bills.length
    ? `<p class="sub">${t('週期收支：{bills}', {
        bills: bills
          .map((b) => t('<a href="/recurring/edit?id={id}">#{id} {comment}</a>（下次 {date}，{amount}）', { id: b.id, comment: esc(b.comment ?? ''), date: esc(b.nextDate), amount: money(b.amount < 0n ? -b.amount : b.amount, a.currency) }))
          .join(listSep()),
      })}</p>`
    : `<p class="sub">${t('還沒有保費的週期收支。<a href="{href}"><b>建立保費週期收支 →</b></a>（每年或每月轉帳進這張保單）', { href: esc(premiumLink) })}</p>`) +
    (p ? `<p class="sub">${t('已繳 {first} ~ {last}，合計 {total}。', { first: esc(p.firstPremium), last: esc(p.lastPremium), total: money(p.premiums, a.currency) })}</p>` : ''),
)}
${
  p
    ? card(
        t('XIRR 用到的現金流'),
        table(
          [t('日期'), t('項目'), t('金額')],
          p.flows.map((f) => [esc(f.date), esc(f.label), `<span class="${signClass(f.amount)}">${money(f.amount, a.currency)}</span>`]),
          ['', '', 'r'],
        ),
        t('保費流出、領回與目前價值流入'),
      )
    : ''
}
${note(
  t('<div><b>XIRR 才是你這筆錢的報酬率</b>，保險公司說的宣告利率不是：保費分年繳、前幾年還要吸收費用，投保人自己的 XIRR 通常比它低。</div>') +
    t('<div class="dim tiny">保單價值以對帳單上的「保單價值準備金」或「解約金」為準，兩者擇一並固定使用同一種。</div>'),
)}`;
}

// ------------------------------------------------------------------ pension

function pensionAccounts(db: DB): Array<{ id: number; name: string; currency: string }> {
  return db
    .prepare("SELECT id, name, currency FROM accounts WHERE asset_class = 'pension' ORDER BY is_closed, name")
    .all() as Array<{ id: number; name: string; currency: string }>;
}

export function pensionListPage(db: DB, q: URLSearchParams): string {
  const accounts = pensionAccounts(db);
  const values = new Map(pensionValues(db).map((p) => [p.accountId, p]));
  return `
<h1>${t('退休金')}</h1>
<p class="sub">${t('勞退個人專戶只給累計數字：價值 = 最近一份對帳單（提繳＋收益）＋ 對帳單之後帳本裡的提繳 ·\n<a href="/account/edit?class=pension">新增退休金帳戶</a>')}</p>
${savedNote(q)}
${
  accounts.length
    ? card(
        t('退休金帳戶'),
        table(
          [tc('field', '帳戶'), t('對帳單截止'), t('提繳累計'), t('收益累計'), t('之後提繳'), t('目前價值'), ''],
          accounts.map((a) => {
            const v = values.get(a.id);
            return [
              `<b><a href="/pension/edit?account=${a.id}">${esc(a.name)}</a></b>`,
              v ? esc(v.asOf) : `<span class="flag">${t('沒有對帳單')}</span>`,
              v ? money(v.contributions, a.currency) : '—',
              v ? money(v.earnings, a.currency) : '—',
              v ? money(v.since, a.currency) : '—',
              v ? `<b>${money(v.value, a.currency)}</b>` : `<span class="dim">${t('用帳本餘額')}</span>`,
              `<a class="rowact" href="/pension/edit?account=${a.id}" title="${t('對帳單')}">${rowIcon('edit')}</a>`,
            ];
          }),
          ['', '', 'r', 'r', 'r', 'r', ''],
        ),
      )
    : `<section class="card"><p class="empty">${t('還沒有退休金帳戶。')}</p>
<p class="sub">${t('勞退新制個人專戶：開一個「退休金」類的帳戶，每月自提記成轉帳進去；\n勞保局網站上的「提繳累計」與「收益累計」加在這裡，收益才會算進淨資產。')}</p>
<p><a href="/account/edit?class=pension"><button type="button" class="primary">${t('新增退休金帳戶')}</button></a></p></section>`
}`;
}

export function pensionEditPage(db: DB, q: URLSearchParams, form?: URLSearchParams, error?: string): string {
  const id = Number(form?.get('accountId') ?? q.get('account') ?? 0);
  const a = pensionAccounts(db).find((x) => x.id === id);
  if (!a) return `<h1>${t('找不到這個退休金帳戶')}</h1><p class="sub">${t('只有「退休金」類的帳戶可以加對帳單。<a href="/pension">回退休金列表</a>')}</p>`;
  const sts = pensionStatements(db, a.id);
  const v = pensionValues(db).find((x) => x.accountId === a.id);
  const chk = checkPension(db).find((x) => x.accountId === a.id);
  const fv = (k: string, d = '') => (form ? (form.get(k) ?? '') : d);
  const last = sts.at(-1);
  const seeded = loadPensionSeed().some((st) => st.account === a.name);
  return `
<h1>${t('退休金：{name}', { name: esc(a.name) })}</h1>
<p class="sub">${esc(seedHint(isAdopted(db, 'pension', a.id), seeded, 'pension').replace(t('在這裡建立'), t('對帳單在這裡維護')))} ·
${accountLink(a.id, t('帳戶明細'))} · <a href="/pension">${t('回退休金列表')}</a></p>
${savedNote(q)}
${
  v
    ? hero([
        tile(t('目前價值'), money(v.value, a.currency)),
        tile(t('對帳單金額'), money(v.statement, a.currency)),
        tile(t('對帳單後的提繳'), money(v.since, a.currency)),
        tile(t('累計收益率'), v.contributions === D.ZERO ? '—' : `${D.toString(D.mul(D.div(v.earnings, v.contributions), D.parse('100')), 2)}%`),
      ])
    : ''
}
${card(
  t('對帳單'),
  refused(error) +
    (sts.length
      ? table(
          [t('資料截止'), t('提繳累計'), t('收益累計'), t('合計'), t('年資'), t('來源'), ''],
          [...sts].reverse().map((st) => [
            esc(st.asOf),
            money(D.parse(st.contributions), a.currency),
            money(D.parse(st.earnings), a.currency),
            money(D.parse(st.contributions) + D.parse(st.earnings), a.currency),
            st.seniorityMonths ? t('{y} 年 {m} 月', { y: Math.floor(st.seniorityMonths / 12), m: st.seniorityMonths % 12 }) : '—',
            `<span class="dim tiny">${esc(st.source)}</span>`,
            deleteButton('/pension/statement/delete', { accountId: a.id, asOf: st.asOf }, t('刪除 {date} 的對帳單？', { date: st.asOf })),
          ]),
          ['', 'r', 'r', 'r', '', '', ''],
        )
      : `<p class="sub">${t('還沒有對帳單 —— 目前用帳本餘額，收益沒有算進去。')}</p>`) +
    `<form method="post" action="/pension/statement/save" class="entry" style="margin-top:14px">
       <input type="hidden" name="accountId" value="${a.id}">
       <div class="entry-grid">
         <label>${t('資料截止日')}<input type="date" name="asOf" value="${esc(fv('asOf', today()))}" required></label>
         <label>${t('提繳累計')}<input type="text" name="contributions" inputmode="decimal" value="${esc(fv('contributions'))}" required placeholder="${t('雇主＋個人提繳累計')}"></label>
         <label>${t('收益累計')}<input type="text" name="earnings" inputmode="decimal" value="${esc(fv('earnings'))}" required placeholder="${t('可為負數')}"></label>
         <label>${t('年資（月）')}<input type="text" name="seniorityMonths" inputmode="numeric" value="${esc(fv('seniorityMonths', last ? String(last.seniorityMonths) : ''))}" placeholder="${t('選填')}"></label>
         <label class="span2">${t('來源')}<input type="text" name="source" value="${esc(fv('source'))}" placeholder="${t('{hint}，例如「勞保局 e 化服務 個人專戶查詢」', { hint: esc(provenanceHint()) })}"></label>
       </div>
       <div style="margin-top:12px"><button type="submit" class="primary">${t('加入對帳單')}</button>
         <span class="dim tiny">${t('同一截止日已有的會被取代；價值永遠用截止日不晚於當天的最近一份')}</span></div>
     </form>`,
)}
${
  chk
    ? note(
        t('<div>帳本記到 {date} 的提繳是 <b>{ledger}</b>，對帳單是 {statement}', { date: esc(chk.asOf), ledger: money(chk.ledgerContributions, a.currency), statement: money(chk.contributions, a.currency) }) +
          (chk.untracked
            ? t('：帳本沒有這個帳戶的提繳紀錄，只能信對帳單。</div>')
            : chk.drift === D.ZERO
              ? t('，<b>一致</b>。</div>')
              : t('，差 <b class="{cls}">{drift}</b>（雇主提繳通常不在帳本裡；自提對不上就是漏記或重記）。</div>', { cls: signClass(chk.drift), drift: money(chk.drift, a.currency) })) +
          t('<div class="dim tiny">勞保局不印資料截止日：帳本自提累計剛好等於對帳單個人提繳累計的那一期，就是截止日。</div>'),
      )
    : ''
}`;
}

// ------------------------------------------------------------------ bonds

function bondAccounts(db: DB): Array<{ id: number; name: string; currency: string }> {
  return db
    .prepare("SELECT id, name, currency FROM accounts WHERE asset_class = 'bond' ORDER BY is_closed, name")
    .all() as Array<{ id: number; name: string; currency: string }>;
}

/** Bond accounts with no terms yet, for the bonds page and its empty state. */
export function bondsWithoutTerms(db: DB): string {
  const missing = bondAccounts(db).filter((a) => !bondTerms(db, a.id));
  const any = bondAccounts(db).length;
  if (!any)
    return `<section class="card"><p class="empty">${t('還沒有債券帳戶。')}</p>
<p class="sub">${t('一檔債券是一個「債券」類的帳戶（用<a href="/security/new">新增投資標的</a>或<a href="/account/edit?class=bond">新增帳戶</a>建立），\n再在這裡填票面利率、配息頻率和到期日，就能排出票息行事曆、到期階梯和殖利率。')}</p></section>`;
  if (!missing.length) return '';
  return card(
    t('還沒有條件的債券帳戶'),
    `<p class="sub">${missing
      .map((a) => `${esc(a.name)} <a href="/bonds/edit?account=${a.id}"><b>${t('設定條件 →')}</b></a>`)
      .join('<br>')}</p>`,
    t('沒有票面利率與到期日，就排不出票息與到期'),
  );
}

export function bondEditPage(db: DB, q: URLSearchParams, form?: URLSearchParams, error?: string): string {
  const id = Number(form?.get('accountId') ?? q.get('account') ?? 0);
  const a = bondAccounts(db).find((x) => x.id === id);
  if (!a) return `<h1>${t('找不到這個債券帳戶')}</h1><p class="sub">${t('只有「債券」類的帳戶可以設定債券條件。<a href="/bonds">回債券</a>')}</p>`;
  const terms = bondTerms(db, a.id);
  const view = bondViews(db).find((b) => b.account_id === a.id);
  const v = picker(form);
  const steps = form
    ? form.getAll('stepFrom').map((f, i) => ({ from: f, rate: form.getAll('stepRate')[i] ?? '' }))
    : (terms?.steps ?? []).map((st) => ({ from: st.from_date, rate: asPercent(st.rate) }));
  while (steps.filter((x) => !x.from && !x.rate).length < 2) steps.push({ from: '', rate: '' });
  const freq = v('couponFrequency', terms?.coupon_frequency ?? 2);
  const stepped = form ? form.get('couponStepped') === '1' : !!terms?.coupon_stepped;
  const seeded = loadBondSeed().some((b) => b.account === a.name);
  return `
<h1>${t('債券條件：{name}', { name: esc(a.name) })}</h1>
<p class="sub">${esc(a.currency)} · ${terms ? esc(seedHint(isAdopted(db, 'bonds', a.id), seeded, 'bonds')) : t('還沒有條件')} · ${accountLink(a.id, t('帳戶明細'))} · <a href="/bonds">${t('回債券')}</a></p>
${savedNote(q)}
${refused(error)}
${
  view
    ? hero([
        tile(t('面額'), money(view.face, a.currency)),
        tile(t('市值'), view.marketValue ? money(view.marketValue, a.currency) : '—'),
        tile(t('年票息'), money(view.annualIncome, a.currency)),
        tile('YTM', view.ytm ? `${D.toString(D.mul(view.ytm, D.parse('100')), 2)}%` : '—'),
      ])
    : ''
}
<section class="card">
<form method="post" action="/bonds/terms/save" class="entry">
  <input type="hidden" name="accountId" value="${a.id}">
  <div class="entry-grid">
    <label class="span2">${t('發行人')}<input type="text" name="issuer" value="${esc(v('issuer', terms?.issuer))}" required></label>
    <label>${t('識別碼（ISIN / CUSIP）')}<input type="text" name="identifier" value="${esc(v('identifier', terms?.identifier))}" placeholder="${t('選填')}"></label>
    <label>${t('面額（{currency}）', { currency: esc(a.currency) })}<input type="text" name="faceValue" inputmode="decimal" value="${esc(v('faceValue', minorField(terms?.face_value)))}" required placeholder="10000"></label>
    <label>${t('票面利率（%）')}<input type="text" name="couponRate" inputmode="decimal" value="${esc(v('couponRate', asPercent(terms?.coupon_rate)))}" placeholder="${t('留空 = 未知')}"></label>
    <label>${t('配息頻率')}<select name="couponFrequency">${Object.entries(COUPON_FREQUENCIES)
      .map(([k, label]) => `<option value="${k}"${sel(k, freq)}>${esc(t(label))}</option>`)
      .join('')}</select></label>
    <label>${t('到期日')}<input type="date" name="maturityDate" value="${esc(v('maturityDate', terms?.maturity_date))}"></label>
    <label>${t('市價（每 100 面額）')}<input type="text" name="marketPrice" inputmode="decimal" value="${esc(v('marketPrice', terms?.market_price))}" placeholder="${t('選填，例如 98.5')}"></label>
    <label>${t('市價日期')}<input type="date" name="marketPriceDate" value="${esc(v('marketPriceDate', terms?.market_price_date))}"></label>
    <label>${t('殖利率（%）')}<input type="text" name="marketYtm" inputmode="decimal" value="${esc(v('marketYtm', asPercent(terms?.market_ytm)))}" placeholder="${t('選填，對帳單上的')}"></label>
    <label class="span2">${t('報價網址')}<input type="text" name="quoteUrl" value="${esc(v('quoteUrl', terms?.quote_url))}" placeholder="${t('選填：public.com 的債券頁，refresh 會重抓市價')}"></label>
    <label class="span2">${t('條件來源')}<input type="text" name="source" value="${esc(v('source', terms?.source))}" placeholder="${t('{hint}，例如「成交確認書」', { hint: esc(provenanceHint()) })}"></label>
    <label class="span2">${t('備註')}<input type="text" name="note" value="${esc(v('note', terms?.note))}" placeholder="${t('選填')}"></label>
    <label class="span2" style="flex-direction:row;gap:8px;align-items:center"><input type="checkbox" name="couponStepped" value="1"${stepped ? ' checked' : ''}>
      ${t('票息會分段改變（step-up / step-down）')}</label>
  </div>
  <h3 style="font-size:13px;margin:18px 0 6px">${t('分段票息')} <span class="dim tiny" style="font-weight:400">${t('· 每段從起始日（含）起適用，直到下一段；有填就視為已約定')}</span></h3>
  <div class="wrap"><table><thead><tr><th>${t('起始日')}</th><th>${t('年利率（%）')}</th></tr></thead><tbody>
  ${steps
    .map(
      (x) => `<tr><td><input type="date" name="stepFrom" value="${esc(x.from)}"></td>
        <td><input type="text" name="stepRate" inputmode="decimal" value="${esc(x.rate)}" placeholder="5" style="width:7em"></td></tr>`,
    )
    .join('')}
  </tbody></table></div>
  <div style="margin-top:16px;display:flex;gap:10px">
    <button type="submit" class="primary">${t('儲存')}</button>
    <a href="/bonds"><button type="button">${t('取消')}</button></a>
  </div>
</form>
${terms ? `<div style="margin-top:12px">${deleteButton('/bonds/terms/delete', { accountId: a.id }, t('刪除「{name}」的債券條件？帳戶與交易不受影響。', { name: a.name }))} <span class="dim tiny">${t('刪除這組條件')}</span></div>` : ''}
</section>
${note(
  t('<div><b>票面利率</b>不知道可以留空：帳本裡連續兩次相同的票息就能反推出來（<code>npm run bonds</code>）。</div>') +
    t('<div class="dim tiny">市價是乾淨價（不含應計利息），以面額 100 為基準。手動填的市價記為對帳單價格；有報價網址時 refresh 會用新抓到的蓋過。</div>'),
)}`;
}

// ------------------------------------------------------------------ structured notes

function structuredAccounts(db: DB): Array<{ id: number; name: string; currency: string }> {
  return db
    .prepare("SELECT id, name, currency FROM accounts WHERE asset_class = 'structured' ORDER BY is_closed, name")
    .all() as Array<{ id: number; name: string; currency: string }>;
}

/** Structured-class accounts with no terms yet, for the /structured page. */
export function structuredWithoutTerms(db: DB): string {
  const all = structuredAccounts(db);
  if (!all.length)
    return `<section class="card"><p class="empty">${t('還沒有結構型商品帳戶。')}</p>
<p class="sub">${t('一檔結構型商品是一個「結構型商品」類的帳戶（<a href="/account/edit?class=structured">新增帳戶</a>），本金轉進去，\n再在這裡填條款（配息率、轉換價、出場價、連結標的與期初價），就能算出離轉換價多遠和壓力測試。')}</p></section>`;
  const missing = all.filter((a) => !structuredProduct(db, a.id));
  if (!missing.length) return '';
  return card(
    t('還沒有條款的結構型商品帳戶'),
    `<p class="sub">${missing.map((a) => `${esc(a.name)} <a href="/structured/edit?account=${a.id}"><b>${t('填條款 →')}</b></a>`).join('<br>')}</p>`,
    t('沒有條款就算不出風險與配息'),
  );
}

const pct = (d: D.Dec | null, dp = 1): string => (d === null ? '—' : `${D.toString(D.mul(d, D.parse('100')), dp)}%`);

const NOTE_STATUS = (): Record<string, string> => ({
  safe: `<span class="neg">${t('安全')}</span>`,
  watch: `<span class="warnish">${t('留意')}</span>`,
  danger: `<span class="pos">${t('接近轉換價')}</span>`,
  breached: `<span class="pos"><b>${t('已低於轉換價')}</b></span>`,
  unpriced: `<span class="dim">${t('缺期初價或報價')}</span>`,
});

/** What the engine makes of the stored terms: the same figures /structured shows. */
function structuredComputed(db: DB, accountId: number): string {
  const p = structuredProduct(db, accountId);
  if (!p) return '';
  const r = structuredRisk(db);
  const n = r.notes.find((x) => x.product.account_id === accountId);
  const ra = r.rangeAccruals.find((x) => x.product.account_id === accountId);
  if (n)
    return (
      hero([
        tile(t('本金（帳戶餘額）'), money(n.principal, p.currency)),
        tile(t('狀態'), NOTE_STATUS()[n.status] ?? esc(n.status)),
        tile(t('最差標的'), n.worst ? `${esc(n.worst.symbol)} ${pct(n.worst.ratio)}` : '—'),
        tile(t('離轉換價'), pct(n.bufferToConversion)),
        tile(t('下一期配息'), n.nextCoupon ? `${money(n.nextCoupon.amount, p.currency)} <span class="hero-cur">${esc(n.nextCoupon.date)}</span>` : '—'),
      ]) +
      card(
        t('連結標的（依目前報價）'),
        table(
          [t('標的'), t('期初價'), t('最新價'), t('相對期初'), t('出場價'), t('轉換價'), t('出場')],
          n.underlyings.map((u) => [
            `${esc(u.name)} <span class="dim tiny">${esc(u.symbol)}</span>`,
            u.initialPrice !== null ? D.format(u.initialPrice, 2) : '<span class="dim">—</span>',
            u.lastPrice !== null ? `${D.format(u.lastPrice, 2)} <span class="dim tiny">${esc(u.lastDate ?? '')}</span>` : `<span class="dim">${t('沒有報價')}</span>`,
            pct(u.ratio),
            u.koPrice !== null ? D.format(u.koPrice, 2) : '—',
            u.conversionPrice !== null ? D.format(u.conversionPrice, 2) : '—',
            u.locked ? `<span class="neg">${t('已鎖定 {date}', { date: esc(u.lockedOn ?? '') })}</span>` : u.observationStarted ? t('未鎖定') : `<span class="dim">${t('觀察期未開始')}</span>`,
          ]),
          ['', 'r', 'r', 'r', 'r', 'r', ''],
        ),
        t('標的報價由 refresh 更新（Yahoo，非官方來源需啟用）'),
      )
    );
  if (ra) {
    let extra = '';
    if (p.accrual_strike && p.first_coupon_date && p.coupon_frequency) {
      const a = accrual(db, { series: p.accrual_series ?? undefined, strike: p.accrual_strike, firstCoupon: p.first_coupon_date, frequency: p.coupon_frequency });
      extra =
        tile(t('本期'), `${esc(a.periodStart)} → ${esc(a.periodEnd)}`) +
        tile(t('已計息天數'), `${a.accruingDays} / ${a.totalDays}`) +
        tile(t('未知天數'), String(a.unknownDays));
    }
    return hero([tile(t('本金（帳戶餘額）'), money(ra.principal, p.currency)), tile(t('類型'), t('區間計息（保本）')), extra].filter(Boolean));
  }
  if (p.kind === 'other') return note(t('類型「其他」只記條款，不做風險計算。'));
  return note(t('帳戶目前沒有餘額，不列入風險計算（已出場或還沒轉入本金）。本金轉進這個帳戶後，這裡會顯示狀態與緩衝。'));
}

export function structuredEditPage(db: DB, q: URLSearchParams, form?: URLSearchParams, error?: string): string {
  const id = Number(form?.get('accountId') ?? q.get('account') ?? 0);
  const a = structuredAccounts(db).find((x) => x.id === id);
  if (!a)
    return `<h1>${t('找不到這個結構型商品帳戶')}</h1><p class="sub">${t('只有「結構型商品」類的帳戶可以設定條款。<a href="/structured">回結構型商品</a>')}</p>`;
  const p = structuredProduct(db, a.id);
  const v = picker(form);
  const legs = form
    ? form.getAll('uSymbol').map((sym, i) => ({
        name: form.getAll('uName')[i] ?? '',
        symbol: sym,
        initial: form.getAll('uInitial')[i] ?? '',
        date: form.getAll('uDate')[i] ?? '',
        source: form.getAll('uSource')[i] ?? '',
      }))
    : (p?.legs ?? []).map((u) => ({ name: u.name, symbol: u.symbol, initial: u.initial_price ?? '', date: u.initial_date ?? '', source: u.initial_source ?? '' }));
  while (legs.filter((x) => !x.symbol && !x.name).length < 2) legs.push({ name: '', symbol: '', initial: '', date: '', source: '' });
  const kind = v('kind', p?.kind ?? 'fcn');
  const freq = v('couponFrequency', p?.coupon_frequency ?? 12);
  const checked = (k: string, stored: number | undefined) => ((form ? form.get(k) === '1' : !!stored) ? ' checked' : '');
  const seeded = loadStructuredSeed().products.some((x) => x.account === a.name);
  const pctField = (k: string, stored: string | null | undefined) => esc(v(k, asPercent(stored)));
  return `
<h1>${t('結構型商品條款：{name}', { name: esc(a.name) })}</h1>
<p class="sub">${esc(a.currency)} · ${p ? esc(seedHint(isAdopted(db, 'structured', a.id), seeded, 'structured')) : t('還沒有條款')} · ${accountLink(a.id, t('帳戶明細'))} · <a href="/structured">${t('回結構型商品')}</a></p>
${savedNote(q)}
${refused(error)}
${p ? structuredComputed(db, a.id) : ''}
<section class="card">
<form method="post" action="/structured/save" class="entry">
  <input type="hidden" name="accountId" value="${a.id}">
  <input type="hidden" name="currency" value="${esc(a.currency)}">
  <div class="entry-grid">
    <label>${t('商品代碼')}<input type="text" name="code" value="${esc(v('code', p?.code))}" required placeholder="${t('例如 EX01')}"></label>
    <label>${t('類型')}<select name="kind">${Object.entries(STRUCTURED_KINDS)
      .map(([k, label]) => `<option value="${k}"${sel(k, kind)}>${esc(t(label))}</option>`)
      .join('')}</select></label>
    <label class="span2">${t('商品名稱')}<input type="text" name="name" value="${esc(v('name', p?.name))}" required></label>
    <label>${t('發行機構')}<input type="text" name="issuer" value="${esc(v('issuer', p?.issuer))}" placeholder="${t('選填')}"></label>
    <label>${t('保證機構')}<input type="text" name="guarantor" value="${esc(v('guarantor', p?.guarantor))}" placeholder="${t('選填')}"></label>
    <label>${t('銷售機構')}<input type="text" name="distributor" value="${esc(v('distributor', p?.distributor))}" placeholder="${t('選填')}"></label>
    <label>ISIN<input type="text" name="isin" value="${esc(v('isin', p?.isin))}" placeholder="${t('選填')}"></label>
    <label>${t('名目本金（{currency}）', { currency: esc(a.currency) })}<input type="text" name="notional" inputmode="decimal" value="${esc(v('notional', minorField(p?.notional)))}" required placeholder="10000"></label>
    <label>${t('每單位金額')}<input type="text" name="unitSize" inputmode="decimal" value="${esc(v('unitSize', minorField(p?.unit_size)))}" placeholder="${t('選填')}"></label>
    <label>${t('交易日')}<input type="date" name="tradeDate" value="${esc(v('tradeDate', p?.trade_date))}"></label>
    <label>${t('發行日')}<input type="date" name="issueDate" value="${esc(v('issueDate', p?.issue_date))}"></label>
    <label>${t('到期日')}<input type="date" name="maturityDate" value="${esc(v('maturityDate', p?.maturity_date))}"></label>
    <label>${t('第一次配息日')}<input type="date" name="firstCouponDate" value="${esc(v('firstCouponDate', p?.first_coupon_date))}"></label>
    <label>${t('年化配息率（%）')}<input type="text" name="couponRate" inputmode="decimal" value="${pctField('couponRate', p?.coupon_rate)}" placeholder="8"></label>
    <label>${t('配息頻率')}<select name="couponFrequency"><option value="">—</option>${Object.entries(COUPON_FREQUENCIES)
      .map(([k, label]) => `<option value="${k}"${sel(k, freq)}>${esc(t(label))}</option>`)
      .join('')}</select></label>
    <label class="span2">${t('配息條件')}<input type="text" name="couponCondition" value="${esc(v('couponCondition', p?.coupon_condition))}" placeholder="${t('例如「固定配息，不看標的表現」')}"></label>
    <label class="span2" style="flex-direction:row;gap:8px;align-items:center"><input type="checkbox" name="couponConditional" value="1"${checked('couponConditional', p?.coupon_conditional)}>
      ${t('配息會因條件而少付或不付（區間計息屬於這種；FCN 的固定配息不是）')}</label>
    <label class="span2" style="flex-direction:row;gap:8px;align-items:center"><input type="checkbox" name="principalProtected" value="1"${checked('principalProtected', p?.principal_protected)}>
      ${t('到期 100% 保本')}</label>
    <label>${t('轉換價（% 期初）')}<input type="text" name="conversionLevel" inputmode="decimal" value="${pctField('conversionLevel', p?.conversion_level)}" placeholder="${t('FCN 必填，例如 70')}"></label>
    <label>${t('出場價（% 期初）')}<input type="text" name="knockoutLevel" inputmode="decimal" value="${pctField('knockoutLevel', p?.knockout_level)}" placeholder="${t('例如 100')}"></label>
    <label>${t('提前出場觀察起日')}<input type="date" name="observationStart" value="${esc(v('observationStart', p?.observation_start))}"></label>
    <label>${t('出場觀察方式')}<input type="text" name="knockoutObservation" value="${esc(v('knockoutObservation', p?.knockout_observation))}" placeholder="${t('例如「每日、記憶式」')}"></label>
    <label>${t('參考利率（區間計息）')}<select name="accrualSeries"><option value="">—</option>${Object.entries(ACCRUAL_SERIES)
      .map(([k, label]) => `<option value="${esc(k)}"${sel(k, v('accrualSeries', p?.accrual_series))}>${esc(label)}</option>`)
      .join('')}</select></label>
    <label>${t('計息上限利率（%）')}<input type="text" name="accrualStrike" inputmode="decimal" value="${pctField('accrualStrike', p?.accrual_strike)}" placeholder="${t('區間計息必填，例如 4.2')}"></label>
    <label>${t('風險等級（1–5）')}<input type="text" name="riskRating" inputmode="numeric" value="${esc(v('riskRating', p?.risk_rating))}" placeholder="${t('選填')}"></label>
    <label>${t('連結標的摘要')}<input type="text" name="underlyingsText" value="${esc(v('underlyingsText', p?.underlyings))}" placeholder="${t('留空 = 用下表標的名稱')}"></label>
    <label class="span2">${t('條款來源')}<input type="text" name="sourceDocument" value="${esc(v('sourceDocument', p?.source_document))}" placeholder="${t('{hint}，例如「EX01 產品說明書」', { hint: esc(provenanceHint()) })}"></label>
    <label class="span2">${t('備註')}<input type="text" name="note" value="${esc(v('note', p?.note))}" placeholder="${t('選填')}"></label>
  </div>
  <h3 style="font-size:13px;margin:18px 0 6px">${t('連結標的')} <span class="dim tiny" style="font-weight:400">${t('· 報價代號用 Yahoo 的寫法（例如 AAPL、2330.TW）；期初價不知道可以先留空')}</span></h3>
  <div class="wrap"><table><thead><tr><th>${t('名稱')}</th><th>${t('報價代號')}</th><th>${t('期初價')}</th><th>${t('期初訂價日')}</th><th>${t('期初價來源')}</th></tr></thead><tbody>
  ${legs
    .map(
      (x) => `<tr><td><input type="text" name="uName" value="${esc(x.name)}" style="width:10em"></td>
        <td><input type="text" name="uSymbol" value="${esc(x.symbol)}" style="width:7em"></td>
        <td><input type="text" name="uInitial" inputmode="decimal" value="${esc(x.initial)}" style="width:7em"></td>
        <td><input type="date" name="uDate" value="${esc(x.date)}"></td>
        <td><input type="text" name="uSource" value="${esc(x.source)}" placeholder="${t('例如「交易確認書」')}"></td></tr>`,
    )
    .join('')}
  </tbody></table></div>
  <div style="margin-top:16px;display:flex;gap:10px">
    <button type="submit" class="primary">${t('儲存並計算')}</button>
    <a href="/structured"><button type="button">${t('取消')}</button></a>
  </div>
</form>
${p ? `<div style="margin-top:12px">${deleteButton('/structured/delete', { accountId: a.id }, t('刪除「{name}」的結構型商品條款？帳戶與交易不受影響。', { name: a.name }))} <span class="dim tiny">${t('刪除這組條款')}</span></div>` : ''}
</section>
${note(
  t('<div><b>FCN 的配息是固定的</b>，有風險的是到期本金：最差標的收在轉換價以下就以股票交割。<b>區間計息</b>相反：本金保本，配息看參考利率落在上限以下的天數。</div>') +
    t('<div class="dim tiny">本金以帳戶餘額為準（已部分出場會反映在餘額），名目本金只用來換算每期配息。百分比欄位都相對期初價或年化。</div>'),
)}`;
}

// ------------------------------------------------------------------ manual prices

function securityRow(db: DB, id: number) {
  return db.prepare('SELECT id, name, currency, quote_source AS quoteSource FROM securities WHERE id = ?').get(id) as
    | { id: number; name: string; currency: string; quoteSource: string }
    | undefined;
}

export function pricesPage(db: DB, q: URLSearchParams): string {
  const rows = manualPriceSecurities(db);
  const all = db.prepare('SELECT id, name, currency FROM securities ORDER BY name').all() as Array<{ id: number; name: string; currency: string }>;
  return `
<h1>${t('人工報價')}</h1>
<p class="sub">${t('沒有報價來源可以抓的標的（未上市股票、只有對帳單淨值的基金），價格在這裡手動輸入，每一筆都記下來源。')}</p>
${savedNote(q)}
${card(
  t('需要人工報價的標的'),
  rows.length
    ? table(
        [t('標的'), t('幣別'), t('最新價格'), t('日期'), t('來源'), t('手動筆數'), ''],
        rows.map((r) => [
          `<a href="/prices/edit?security=${r.id}">${esc(r.name)}</a>${r.held ? '' : ` <span class="dim tiny">${t('沒有交易')}</span>`}`,
          esc(r.currency),
          r.last ? esc(r.last.price) : `<span class="pos">${t('沒有價格')}</span>`,
          r.last ? esc(r.last.date) : '—',
          r.last ? `<span class="dim tiny">${esc(r.last.source === 'user' ? (r.last.note ?? t('手動')) : r.last.source)}</span>` : '—',
          String(r.userMarks),
          `<a class="rowact" href="/prices/edit?security=${r.id}" title="${t('輸入價格')}">${rowIcon('edit')}</a>`,
        ]),
        ['', '', 'r', '', '', 'r', ''],
      )
    : `<p class="empty">${t('沒有設成「手動輸入報價」的標的，也還沒有手動輸入過價格。')}</p>`,
  t('報價來源為「手動輸入報價」，或已經有手動價格的標的'),
)}
${
  all.length
    ? card(
        t('幫其他標的輸入價格'),
        `<form method="get" action="/prices/edit" class="entry"><div class="entry-grid">
           <label class="span2">${t('標的')}<select name="security">${all
             .map((x) => `<option value="${x.id}">${t('{name}（{currency}）', { name: esc(x.name), currency: esc(x.currency) })}</option>`)
             .join('')}</select></label></div>
           <div style="margin-top:12px"><button type="submit">${t('前往 →')}</button></div></form>`,
        t('例如基金只有月對帳單上的淨值、或報價來源停了一陣子'),
      )
    : ''
}
${note(
  t('<div>同一天有報價來源抓到的價格時，手動輸入的會取代它；之後 refresh 若又抓到同一天的價格，會以抓到的為準。</div>') +
    t('<div class="dim tiny">也可以用 seed/manual-prices.json 匯入（年度估值、單筆報價）。在這裡改過的標的，之後重新匯入就不會再被那個檔案蓋掉。</div>'),
)}`;
}

export function priceEditPage(db: DB, q: URLSearchParams, form?: URLSearchParams, error?: string): string {
  const id = Number(form?.get('securityId') ?? q.get('security') ?? 0);
  const s = securityRow(db, id);
  if (!s) return `<h1>${t('找不到這個標的')}</h1><p class="sub"><a href="/prices">${t('回人工報價')}</a></p>`;
  const rows = priceRows(db, s.id, 240);
  const fv = (k: string, d = '') => (form ? (form.get(k) ?? '') : d);
  const seed = loadManualPriceSeed();
  const seeded = [...seed.series, ...seed.quotes].some((m) => s.name.includes(m.match));
  const latest = rows[0];
  const user = rows.filter((r) => r.source === 'user').length;
  return `
<h1>${t('價格：{name}', { name: esc(s.name) })}</h1>
<p class="sub">${esc(s.currency)} · ${t('報價來源 {source}', { source: esc(s.quoteSource) })} · ${esc(seedHint(isAdopted(db, 'manual-prices', s.id), seeded, 'manual-prices').replace(t('在這裡建立'), t('價格在這裡維護')))} · <a href="/prices">${t('回人工報價')}</a></p>
${savedNote(q)}
${hero([
  tile(t('最新價格'), latest ? `${esc(latest.price)} <span class="hero-cur">${esc(s.currency)}</span>` : '—'),
  tile(t('日期'), latest ? esc(latest.date) : '—'),
  tile(t('手動輸入'), tn('{n} 筆', user)),
  tile(t('全部價格'), tn('{n} 筆', rows.length, { n: `${rows.length}${rows.length === 240 ? '+' : ''}` })),
])}
${card(
  t('輸入價格'),
  refused(error) +
    `<form method="post" action="/prices/save" class="entry">
       <input type="hidden" name="securityId" value="${s.id}">
       <div class="entry-grid">
         <label>${t('日期')}<input type="date" name="date" value="${esc(fv('date', today()))}" required></label>
         <label>${t('價格（{currency}，每單位）', { currency: esc(s.currency) })}<input type="text" name="price" inputmode="decimal" value="${esc(fv('price'))}" required placeholder="12.50"></label>
         <label class="span2">${t('來源')}<input type="text" name="source" value="${esc(fv('source'))}" placeholder="${t('{hint}，例如「2026 年股東會公告」', { hint: esc(provenanceHint()) })}"></label>
       </div>
       <div style="margin-top:12px"><button type="submit" class="primary">${t('儲存價格')}</button>
         <span class="dim tiny">${t('同一天已有的價格會被取代')}</span></div>
     </form>`,
)}
${card(
  t('價格紀錄'),
  rows.length
    ? table(
        [t('日期'), t('價格'), t('來源'), ''],
        rows.map((r) => [
          esc(r.date),
          esc(r.price),
          r.source === 'user'
            ? `<b>${t('手動')}</b> <span class="dim tiny">${esc(r.note ?? '')}</span>`
            : `<span class="dim tiny">${esc(r.source)}</span>`,
          r.source === 'user' ? deleteButton('/prices/delete', { securityId: s.id, date: r.date }, t('刪除 {date} 的手動價格？', { date: r.date })) : '',
        ]),
        ['', 'r', '', ''],
      )
    : `<p class="empty">${t('還沒有任何價格 —— 這個標的的市值目前算不出來（不會當成 0）。')}</p>`,
  t('最新的在上面；報價來源抓到的價格只能看，不能在這裡刪'),
)}`;
}

// ------------------------------------------------------------------ dispatch

export type ConfigResult = { redirect: string } | { status: number; title: string; body: string };

/**
 * Handle a POST to one of the configuration routes, or return null when the
 * path is not one of them.
 */
export function configPost(db: DB, path: string, form: URLSearchParams): ConfigResult | null {
  const again = (title: string, body: string): ConfigResult => ({ status: 422, title, body });
  const empty = new URLSearchParams();
  switch (path) {
    case '/loans/save': {
      if (form.get('action') === 'preview') {
        try {
          const loan = loanFromInput(db, loanInput(form));
          return { status: 200, title: N_('貸款'), body: loanEditPage(db, empty, form, undefined, loan) };
        } catch (e) {
          if (e instanceof FormError) return again(N_('貸款'), loanEditPage(db, empty, form, e.message));
          throw e;
        }
      }
      const r = saveLoan(db, loanInput(form));
      return r.ok ? { redirect: `/loans/edit?id=${r.id}&saved=1` } : again(N_('貸款'), loanEditPage(db, empty, form, r.error));
    }
    case '/loans/delete': {
      const id = Number(form.get('id'));
      const name = getLoan(db, id)?.name ?? '';
      const r = deleteLoan(db, id);
      return { redirect: r.ok ? `/loans?deleted=${encodeURIComponent(name)}` : `/loans?error=${encodeURIComponent(r.error ?? '')}` };
    }
    case '/property/save': {
      const r = saveProperty(db, {
        id: Number(form.get('id')) || null,
        name: form.get('name'),
        currency: form.get('currency'),
        acquiredDate: form.get('acquiredDate'),
        purchasePrice: form.get('purchasePrice'),
        note: form.get('note'),
        loanIds: form.getAll('loanId').map(Number).filter((n) => n > 0),
      });
      return r.ok ? { redirect: `/property/edit?id=${r.id}&saved=1` } : again(N_('不動產'), propertyEditPage(db, empty, form, r.error));
    }
    case '/property/delete': {
      const id = Number(form.get('id'));
      const name = allProperties(db).find((p) => p.id === id)?.name ?? '';
      const r = deleteProperty(db, id);
      return { redirect: r.ok ? `/property?deleted=${encodeURIComponent(name)}` : `/property/edit?id=${id}` };
    }
    case '/property/valuation/save': {
      const id = Number(form.get('propertyId'));
      const r = saveValuation(db, { propertyId: id, date: form.get('date'), value: form.get('value'), source: form.get('source') });
      return r.ok
        ? { redirect: `/property/edit?id=${id}&saved=1` }
        : again(N_('不動產'), propertyEditPage(db, new URLSearchParams({ id: String(id) }), undefined, undefined, form, r.error));
    }
    case '/property/valuation/delete': {
      const id = Number(form.get('propertyId'));
      deleteValuation(db, id, form.get('date') ?? '');
      return { redirect: `/property/edit?id=${id}&saved=1` };
    }
    case '/insurance/mark/save': {
      const id = Number(form.get('accountId'));
      const r = savePolicyMark(db, { accountId: id, date: form.get('date'), value: form.get('value'), source: form.get('source') });
      return r.ok ? { redirect: `/insurance/edit?account=${id}&saved=1` } : again(N_('保單'), insuranceEditPage(db, empty, form, r.error));
    }
    case '/insurance/mark/delete': {
      const id = Number(form.get('accountId'));
      deletePolicyMark(db, id, form.get('date') ?? '');
      return { redirect: `/insurance/edit?account=${id}&saved=1` };
    }
    case '/pension/statement/save': {
      const id = Number(form.get('accountId'));
      const r = savePensionStatement(db, {
        accountId: id,
        asOf: form.get('asOf'),
        contributions: form.get('contributions'),
        earnings: form.get('earnings'),
        seniorityMonths: form.get('seniorityMonths'),
        source: form.get('source'),
      });
      return r.ok ? { redirect: `/pension/edit?account=${id}&saved=1` } : again(N_('退休金'), pensionEditPage(db, empty, form, r.error));
    }
    case '/pension/statement/delete': {
      const id = Number(form.get('accountId'));
      deletePensionStatement(db, id, form.get('asOf') ?? '');
      return { redirect: `/pension/edit?account=${id}&saved=1` };
    }
    case '/bonds/terms/save': {
      const id = Number(form.get('accountId'));
      const froms = form.getAll('stepFrom');
      const r = saveBondTerms(db, {
        accountId: id,
        issuer: form.get('issuer'),
        identifier: form.get('identifier'),
        faceValue: form.get('faceValue'),
        couponRate: form.get('couponRate'),
        couponFrequency: form.get('couponFrequency'),
        maturityDate: form.get('maturityDate'),
        marketPrice: form.get('marketPrice'),
        marketPriceDate: form.get('marketPriceDate'),
        marketYtm: form.get('marketYtm'),
        quoteUrl: form.get('quoteUrl'),
        source: form.get('source'),
        note: form.get('note'),
        couponStepped: form.get('couponStepped') === '1',
        steps: froms.map((f, i) => ({ from: f, rate: form.getAll('stepRate')[i] ?? '' })),
      });
      return r.ok ? { redirect: `/bonds/edit?account=${id}&saved=1` } : again(N_('債券'), bondEditPage(db, empty, form, r.error));
    }
    case '/bonds/terms/delete': {
      const id = Number(form.get('accountId'));
      deleteBondTerms(db, id);
      return { redirect: `/bonds/edit?account=${id}&saved=1` };
    }
    case '/structured/save': {
      const id = Number(form.get('accountId'));
      const all = (k: string) => form.getAll(k);
      const r = saveStructured(db, {
        accountId: id,
        code: form.get('code'),
        name: form.get('name'),
        kind: form.get('kind'),
        issuer: form.get('issuer'),
        guarantor: form.get('guarantor'),
        distributor: form.get('distributor'),
        isin: form.get('isin'),
        currency: form.get('currency'),
        notional: form.get('notional'),
        unitSize: form.get('unitSize'),
        couponRate: form.get('couponRate'),
        couponFrequency: form.get('couponFrequency'),
        couponConditional: form.get('couponConditional') === '1',
        couponCondition: form.get('couponCondition'),
        accrualSeries: form.get('accrualSeries'),
        accrualStrike: form.get('accrualStrike'),
        observationStart: form.get('observationStart'),
        principalProtected: form.get('principalProtected') === '1',
        conversionLevel: form.get('conversionLevel'),
        knockoutLevel: form.get('knockoutLevel'),
        knockoutObservation: form.get('knockoutObservation'),
        underlyingsText: form.get('underlyingsText'),
        tradeDate: form.get('tradeDate'),
        issueDate: form.get('issueDate'),
        maturityDate: form.get('maturityDate'),
        firstCouponDate: form.get('firstCouponDate'),
        riskRating: form.get('riskRating'),
        sourceDocument: form.get('sourceDocument'),
        note: form.get('note'),
        underlyings: all('uSymbol').map((symbol, i) => ({
          symbol,
          name: all('uName')[i] ?? '',
          initial: all('uInitial')[i] ?? '',
          date: all('uDate')[i] ?? '',
          source: all('uSource')[i] ?? '',
        })),
      });
      return r.ok ? { redirect: `/structured/edit?account=${id}&saved=1` } : again(N_('結構型商品'), structuredEditPage(db, empty, form, r.error));
    }
    case '/structured/delete': {
      const id = Number(form.get('accountId'));
      deleteStructured(db, id);
      return { redirect: `/structured/edit?account=${id}&saved=1` };
    }
    case '/prices/save': {
      const id = Number(form.get('securityId'));
      const r = saveManualPrice(db, { securityId: id, date: form.get('date'), price: form.get('price'), source: form.get('source') });
      return r.ok ? { redirect: `/prices/edit?security=${id}&saved=1` } : again(N_('人工報價'), priceEditPage(db, empty, form, r.error));
    }
    case '/prices/delete': {
      const id = Number(form.get('securityId'));
      deleteManualPrice(db, id, form.get('date') ?? '');
      return { redirect: `/prices/edit?security=${id}&saved=1` };
    }
  }
  return null;
}

