/**
 * Spending analysis and the transaction browser.
 *
 * These two are what make the app usable day to day rather than only at review
 * time: tens of thousands of rows are useless without search, and category totals are the
 * question actually asked of a ledger.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { bars, compact, esc, legend, lineChart } from './charts.js';
import { card, note, rowIcon, signClass } from './layout.js';
import { fxTable, rateLookup } from '../networth.js';
import { baseCurrency } from '../base-currency.js';
import {
  distributionTop,
  UNCATEGORISED,
  attributedIds,
  allDisposalIds,
  disposalIds,
  distributionHolding,
  distributionRows,
  cashflowScopeSql,
  principalRepaid,
  ROW_AMOUNT_SQL,
} from '../report.js';
import { ROLE_BY_KEY, isMapped, unmappedHtml } from '../roles.js';
import { attributedRows } from '../attribution.js';
import { adjustmentIds } from '../insurance.js';
import { tradeDetail } from './pages3.js';
import { listSep, t, tc, tn } from '../i18n/index.js';

const money = (d: D.Dec, dp = 0): string => D.format(d, dp);
const num = (d: D.Dec) => Number(D.toString(d, 4));

function tile(label: string, value: string, cls = ''): string {
  return `<div><div class="tile-label">${esc(label)}</div><div class="tile-num ${cls}">${esc(value)}</div></div>`;
}

/** `rawHead` skips escaping so a header can carry a sort link. */
function table(head: string[], rows: string[][], aligns: string[] = [], rawHead = false): string {
  return (
    '<div class="wrap"><table><thead><tr>' +
    head.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${rawHead ? h : esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows.map((r) => '<tr>' + r.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr>').join('') +
    '</tbody></table></div>'
  );
}

export function spendingPage(db: DB, q: URLSearchParams): string {
  const BASE = baseCurrency(db);
  const years = (
    db
      .prepare(
        `SELECT DISTINCT substr(date, 1, 4) AS y FROM transactions
          WHERE bill_id IS NULL AND type IN ('income', 'expense') ORDER BY y DESC`,
      )
      .all() as Array<{ y: string }>
  ).map((r) => r.y);
  const year = q.get('year') && years.includes(q.get('year')!) ? q.get('year')! : (years[0] ?? '');
  // A missing rate is reported, never treated as zero -- see report.ts. Such
  // rows are left out of every figure and their currencies named on the page.
  const rate = rateLookup(db);
  const unconverted = new Set<string>();

  // Only real income/expense: transfers are internal, and investment accounts
  // book sale proceeds as income, which is not household income. Mortgage
  // interest counts wherever it is booked, principal never (cashflowScopeSql).
  const rows = db
    .prepare(
      `SELECT t.date, t.type, ${ROW_AMOUNT_SQL} AS amount, a.currency, a.asset_class,
              COALESCE(c.full_name, ?) AS category
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN transaction_splits s ON s.transaction_id = t.id
         LEFT JOIN categories c ON c.id = s.category_id
        WHERE t.bill_id IS NULL AND t.type IN ('income', 'expense')
          AND ${cashflowScopeSql()}`,
    )
    .all(t('(未分類)')) as Array<{
    date: string;
    type: string;
    amount: number;
    currency: string;
    asset_class: string;
    category: string;
  }>;

  const monthly = new Map<string, { inc: D.Dec; exp: D.Dec }>();
  const catYear = new Map<string, D.Dec>();
  const topLevel = new Map<string, D.Dec>();
  const catAll = new Map<string, Map<string, D.Dec>>();
  for (const r of rows) {
    const rr = rate(r.currency, r.date);
    if (rr === null) {
      unconverted.add(r.currency);
      continue;
    }
    const twd = D.mul(D.fromMinor(r.amount), rr);
    const m = r.date.slice(0, 7);
    const e = monthly.get(m) ?? { inc: D.ZERO, exp: D.ZERO };
    if (r.type === 'income') e.inc += twd;
    else e.exp += -twd;
    monthly.set(m, e);

    if (r.type === 'expense') {
      const top = r.category.split(':')[0] ?? r.category;
      if (r.date.slice(0, 4) === year) {
        catYear.set(r.category, (catYear.get(r.category) ?? D.ZERO) + -twd);
        topLevel.set(top, (topLevel.get(top) ?? D.ZERO) + -twd);
      }
      const byYear = catAll.get(top) ?? new Map<string, D.Dec>();
      byYear.set(r.date.slice(0, 4), (byYear.get(r.date.slice(0, 4)) ?? D.ZERO) + -twd);
      catAll.set(top, byYear);
    }
  }

  const months = [...monthly].sort().slice(-60);
  const yearMonths = [...monthly].filter(([m]) => m.startsWith(year)).sort();
  const yInc = D.sum(yearMonths.map(([, v]) => v.inc));
  const yExp = D.sum(yearMonths.map(([, v]) => v.exp));

  const topCats = [...topLevel].sort((a, b) => (b[1] > a[1] ? 1 : -1)).slice(0, 12);
  const detail = [...catYear].sort((a, b) => (b[1] > a[1] ? 1 : -1)).slice(0, 30);

  // Principal repaid is shown next to the spending, never inside it. A ledger
  // with a loan but no category for the role is told so rather than shown 0.
  const principal = year ? principalRepaid(db, `${year}-01-01`, `${year}-12-31`) : null;
  for (const c of principal?.unconverted ?? []) unconverted.add(c);
  const loanRoles = (['mortgage_interest', 'mortgage_principal'] as const).filter(
    (r) => ROLE_BY_KEY.get(r)!.needed(db) && !isMapped(db, r),
  );

  const trendYears = years.slice(0, 8).reverse();
  const trendCats = topCats.slice(0, 5).map(([name]) => name);

  return `
<h1>${t('收支分析')}</h1>
<p class="sub">${t('只計現金與信用卡帳戶的實際收支，加上房貸利息；房貸還本另列，不算支出；轉帳與投資帳戶的買賣不計。各筆以當日匯率換算 {base}', { base: BASE })}</p>
${loanRoles.map((r) => note(unmappedHtml(r))).join('')}
${
  unconverted.size
    ? note(t('<b>這些數字不完整</b>：{currencies} 沒有匯率，該幣別的收支沒有計入。', { currencies: [...unconverted].map(esc).join(listSep()) }))
    : ''
}

<form class="filters" method="get">
  <label class="dim">${t('年度')}</label>
  <select name="year" data-autosubmit>
    ${years.map((y) => `<option value="${esc(y)}"${y === year ? ' selected' : ''}>${esc(y)}</option>`).join('')}
  </select>
  <noscript><button>${t('套用')}</button></noscript>
</form>

<section class="card"><div class="hero">
  ${tile(t('{year} 收入', { year }), money(yInc) + ` ${BASE}`, 'up')}
  ${tile(t('{year} 支出', { year }), money(yExp), 'down')}
  ${tile(t('結餘'), money(yInc - yExp), signClass(yInc - yExp))}
  ${tile(t('月均支出'), yearMonths.length ? money(D.div(yExp, D.parse(String(yearMonths.length)))) : '—')}
  ${principal && principal.rows ? tile(t('{year} 房貸還本（不計入支出）', { year }), money(principal.total)) : ''}
</div></section>

${card(
  t('收支走勢'),
  lineChart(
    [
      { name: t('收入'), points: months.map(([m, v]) => ({ x: m.slice(2), y: num(v.inc) })), slot: 2 },
      { name: t('支出'), points: months.map(([m, v]) => ({ x: m.slice(2), y: num(v.exp) })), slot: 1 },
    ],
    { id: 'sp', height: 240 },
  ) + legend([{ label: t('收入'), slot: 2 }, { label: t('支出'), slot: 1 }]),
  t('近 60 個月'),
)}

<div class="grid g2">
  ${card(
    t('{year} 主要支出', { year }),
    bars(topCats.map(([name, v], i) => ({ label: name, value: num(v), slot: i, note: yExp !== 0n ? (Number(D.toString(D.div(v, yExp), 4)) * 100).toFixed(1) + '%' : '' }))),
    t('一級分類'),
  )}
  ${card(
    t('大類逐年'),
    table(
      [t('分類'), ...trendYears],
      trendCats.map((c) => [
        esc(c),
        ...trendYears.map((y) => {
          const v = catAll.get(c)?.get(y);
          return v ? compact(num(v)) : '<span class="dim">—</span>';
        }),
      ]),
      ['', ...trendYears.map(() => 'r')],
    ),
    BASE,
  )}
</div>

${card(
  t('{year} 分類明細', { year }),
  table(
    [t('分類'), t('金額 {base}', { base: BASE }), t('占比')],
    detail.map(([name, v]) => [
      esc(name),
      money(v),
      yExp !== 0n ? (Number(D.toString(D.div(v, yExp), 4)) * 100).toFixed(1) + '%' : '—',
    ]),
    ['', 'r', 'r'],
  ),
  t('前 {n} 名', { n: detail.length }),
)}`;
}

/* ------------------------------------------------------- 交易瀏覽 */

const PAGE_SIZE = 100;

export function transactionsPage(db: DB, q: URLSearchParams): string {
  const BASE = baseCurrency(db);
  // Where a delete should land you back. Rebuilt from the query rather than taken
  // from a Referer header, which is not sent on a POST from some browsers.
  const backTo = (() => {
    const keep = new URLSearchParams();
    for (const [k, v] of q) if (k !== 'saved' && k !== 'error' && v) keep.set(k, v);
    const qs = keep.toString();
    return qs ? `/transactions?${qs}` : '/transactions';
  })();
  const search = (q.get('q') ?? '').trim();
  const acct = q.get('account') ?? '';
  const cat = q.get('category') ?? '';
  // A category row and its children are different questions. The report lists
  // 捐贈 as a group (everything under it) *and* as a leaf (the rows filed
  // directly on the parent with no subcategory). A prefix match served both and
  // made the leaf drill-down hundreds of times its own figure.
  const exact = q.get('exact') === '1';
  const type = q.get('type') ?? '';
  const from = q.get('from') ?? '';
  const to = q.get('to') ?? '';
  // Carried over from the report so a drill-down reproduces the figure that was
  // clicked. Without it the same category can total differently on the two
  // pages, and there is nothing on screen to explain the gap.
  const scope = q.get('scope') === 'cashflow' ? 'cashflow' : '';
  // Drill-downs from the report's per-holding breakdown. `dist` is that holding's
  // distributions in the range, resolved by the same helper the breakdown used --
  // 債券票息 sits on the bond account, an unlisted holding's dividend on a bank, and neither is
  // reachable by an account filter.
  // `dist`/`sells` take an account id, or `all` for every holding in the range --
  // the two summary figures on the report card drill here.
  const distParam = q.get('dist') ?? '';
  const sellParam = q.get('sells') ?? '';
  const distOf = distParam === 'all' ? 'all' : Number(distParam) || 0;
  const sellOf = sellParam === 'all' ? 'all' : Number(sellParam) || 0;
  const offset = Math.max(0, Number(q.get('offset') ?? 0) || 0);
  const SORTS = new Set(['date', 'amount', 'account', 'category']);
  const sortKey = SORTS.has(q.get('sort') ?? '') ? q.get('sort')! : 'date';
  const desc = (q.get('dir') ?? 'desc') !== 'asc';

  const where: string[] = ['t.bill_id IS NULL'];
  const args: Array<string | number> = [];
  if (search) {
    // Single quotes. SQLite reads "" as an identifier, not an empty string, so
    // this threw 'no such column: ""' and every search on this page died with a
    // stack trace -- the double-quoted-string misfeature is off in better-sqlite3,
    // which is the right default and why nobody noticed until a search was tried.
    where.push("(t.comment LIKE ? OR a.name LIKE ? OR COALESCE(c.full_name, '') LIKE ? OR p.name LIKE ?)");
    for (let i = 0; i < 4; i++) args.push(`%${search}%`);
  }
  if (acct) {
    where.push('(a.name = ? OR ta.name = ?)');
    args.push(acct, acct);
  }
  if (distOf) {
    const all = distributionRows(db, from || '0000-01-01', to || '9999-12-31');
    const ids = (distOf === 'all' ? all : all.filter((r) => r.holdingId === distOf)).map((r) => r.id);
    where.push(`t.id IN (${ids.length ? ids.join(',') : '-1'})`);
  }
  if (sellOf) {
    const ids =
      sellOf === 'all'
        ? allDisposalIds(db, from || '0000-01-01', to || '9999-12-31')
        : disposalIds(db, sellOf, from || '0000-01-01', to || '9999-12-31');
    where.push(`t.id IN (${ids.length ? ids.join(',') : '-1'})`);
  }
  const DISTRIBUTION_TOP = distributionTop(db);
  const holdingCat = cat ? distributionHolding(cat, DISTRIBUTION_TOP) : null;
  // The report relabels uncategorised distributions under 投資收入; the two pages
  // have to agree about that or the group total and the 「（未分類）」 total both
  // come out wrong -- 投資收入 short and （未分類）over by different amounts.
  const relabelled = cat && (holdingCat || cat === UNCATEGORISED || cat === DISTRIBUTION_TOP) ? attributedIds(db) : [];
  const idList = relabelled.length ? relabelled.join(',') : '-1';
  if (holdingCat) {
    // A synthetic label: resolve it back to the rows `attribution.ts` claimed
    // for that holding rather than looking for a category that does not exist.
    const ids = attributedRows(db)
      .filter((r) => r.holding === holdingCat)
      .map((r) => r.transactionId);
    where.push(`t.id IN (${ids.length ? ids.join(',') : '-1'})`);
  } else if (cat === UNCATEGORISED) {
    // The report shows a 「（未分類）」 row; clicking it has to mean "no category",
    // not "a category literally called that" -- and not the rows it relabelled.
    where.push(`c.id IS NULL AND t.id NOT IN (${idList})`);
  } else if (cat === DISTRIBUTION_TOP && !exact) {
    where.push(`(c.full_name = ? OR c.full_name LIKE ? OR t.id IN (${idList}))`);
    args.push(cat, `${cat}:%`);
  } else if (cat && exact) {
    where.push('c.full_name = ?');
    args.push(cat);
  } else if (cat) {
    where.push('(c.full_name = ? OR c.full_name LIKE ?)');
    args.push(cat, `${cat}:%`);
  }
  if (type === 'ie') {
    // Income and expense together: what a report counts, without transfers
    // (the health page's 未分類 link).
    where.push("t.type IN ('income', 'expense')");
  } else if (type) {
    where.push('t.type = ?');
    args.push(type);
  }
  if (from) {
    where.push('t.date >= ?');
    args.push(from);
  }
  if (to) {
    where.push('t.date <= ?');
    args.push(to);
  }
  if (scope === 'cashflow') {
    where.push(cashflowScopeSql());
    // The report leaves valuation adjustments out of spending, so a drill-down
    // has to as well -- a policy's valuation write-down is not money spent.
    where.push(`t.id NOT IN (${adjustmentIds().join(',') || '-1'})`);
  }
  const clause = where.join(' AND ');

  const base = `
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN accounts ta ON ta.id = t.to_account_id
    LEFT JOIN transaction_splits s ON s.transaction_id = t.id
    LEFT JOIN categories c ON c.id = s.category_id
    LEFT JOIN payees p ON p.id = t.payee_id
    LEFT JOIN trades tr ON tr.transaction_id = t.id
    LEFT JOIN securities sec ON sec.id = tr.security_id
   WHERE ${clause}`;

  const total = (db.prepare(`SELECT COUNT(*) AS n ${base}`).get(...args) as { n: number }).n;
  // Summed per currency and converted, so a filtered view states its own total
  // rather than leaving it to be added by hand across pages of 50.
  const sums = db
    .prepare(`SELECT a.currency AS cur, t.date, t.type, SUM(${ROW_AMOUNT_SQL}) AS minor ${base} GROUP BY 1, 2, 3`)
    .all(...args) as Array<{ cur: string; date: string; type: string; minor: number }>;
  // Converted at each transaction's own date, the way the report does it. Using
  // today's spot instead put this total 34-41 TWD away from the figure that was
  // clicked to get here -- small enough to look like a rounding quirk and wrong
  // for a reason no one would guess.
  const rateAt = rateLookup(db);
  const fxRates = fxTable(db);
  const sumOf = (kind: string) =>
    D.sum(
      sums
        .filter((x) => x.type === kind)
        .map((x) => D.mul(D.fromMinor(x.minor), rateAt(x.cur, x.date) ?? D.ZERO)),
    );
  const sumIncome = sumOf('income');
  const sumExpense = sumOf('expense');
  const missingFx = [...new Set(sums.filter((x) => rateAt(x.cur, x.date) === null).map((x) => x.cur))];
  // Sorted, then paged, in two steps.
  //
  // Sorting has to happen over the whole filtered set, not the fifty rows on
  // screen -- "which contributed most" is a question about all of them. And
  // sorting by amount has to compare converted values: this view mixes
  // currencies, so a raw ORDER BY would rank 200 USD below 1,000 TWD. Per-date
  // rates are not expressible in the SQL, so the keys are fetched, converted and
  // sorted here, and only the page's ids go back for the full row.
  const keys = db
    .prepare(`SELECT t.id, s.id AS sid, t.date, ${ROW_AMOUNT_SQL} AS amount, a.currency, a.name AS account, c.full_name AS category ${base}`)
    .all(...args) as Array<{
    id: number;
    sid: number | null;
    date: string;
    amount: number;
    currency: string;
    account: string;
    category: string | null;
  }>;
  // Converted once, then reused for sorting, for the share column and for the
  // sub-line under each amount. Sorting by a value the page does not show is how
  // a correct ordering ends up looking broken: 300 USD outranks 5,000 TWD and
  // nothing on screen says why.
  //
  // A row whose currency has no rate has no converted value (null), not a zero
  // one: ranked as zero it would sit among the smallest rows and look like it
  // had been measured. It sorts after every converted row in either direction,
  // shows '—', and is left out of the share denominator (the total line above
  // already says the figures are incomplete).
  // One line per matching split (ROW_AMOUNT_SQL): a debit filed as principal
  // and interest is two lines, and a filter can match only one of them.
  const rowKey = (r: { id: number; sid: number | null }) => `${r.id}:${r.sid ?? ''}`;
  const converted = new Map<string, D.Dec | null>();
  for (const k of keys) {
    const r = rateAt(k.currency, k.date);
    converted.set(rowKey(k), r === null ? null : D.mul(D.fromMinor(k.amount), r));
  }
  const abs = (v: D.Dec) => (v < 0n ? -v : v);
  const magnitudeTotal = D.sum([...converted.values()].flatMap((v) => (v === null ? [] : [abs(v)])));

  const cmp = (x: (typeof keys)[number], y: (typeof keys)[number]): number => {
    if (sortKey === 'amount') {
      // By size, not by sign: with income and expenses mixed, the biggest
      // numbers are what the question is about, whichever direction they go.
      const a = abs(converted.get(rowKey(x))!);
      const b = abs(converted.get(rowKey(y))!);
      return a < b ? -1 : a > b ? 1 : 0;
    }
    if (sortKey === 'account') return x.account.localeCompare(y.account, 'zh-Hant');
    if (sortKey === 'category') return (x.category ?? '').localeCompare(y.category ?? '', 'zh-Hant');
    return x.date < y.date ? -1 : x.date > y.date ? 1 : x.id - y.id;
  };
  keys.sort((x, y) => {
    if (sortKey === 'amount') {
      // Unconverted rows last whichever way the list is sorted.
      const nx = converted.get(rowKey(x)) === null;
      const ny = converted.get(rowKey(y)) === null;
      if (nx || ny) return nx === ny ? (x.date < y.date ? 1 : x.date > y.date ? -1 : y.id - x.id) : nx ? 1 : -1;
    }
    return desc ? -cmp(x, y) : cmp(x, y);
  });
  const pageKeys = keys.slice(offset, offset + PAGE_SIZE).map(rowKey);
  const pageIds = [...new Set(keys.slice(offset, offset + PAGE_SIZE).map((k) => k.id))];
  const order = new Map(pageKeys.map((k, i) => [k, i]));

  const rows = (
    pageIds.length
      ? (db
          .prepare(
            `SELECT t.id, s.id AS sid, t.date, t.type, ${ROW_AMOUNT_SQL} AS amount, t.transfer_amount, t.comment, t.state,
                    a.name AS account, a.currency, ta.name AS toAccount,
                    c.full_name AS category, p.name AS payee,
                    tr.type AS tradeType, tr.quantity, tr.price, tr.commission, sec.name AS security
               FROM transactions t
               JOIN accounts a ON a.id = t.account_id
               LEFT JOIN accounts ta ON ta.id = t.to_account_id
               LEFT JOIN transaction_splits s ON s.transaction_id = t.id
               LEFT JOIN categories c ON c.id = s.category_id
               LEFT JOIN payees p ON p.id = t.payee_id
               LEFT JOIN trades tr ON tr.transaction_id = t.id
               LEFT JOIN securities sec ON sec.id = tr.security_id
              WHERE t.id IN (${pageIds.join(',')})`,
          )
          .all() as Array<Record<string, unknown>>)
      : []
  )
    .filter((x) => order.has(rowKey(x as { id: number; sid: number | null })))
    .sort((x, y) => (order.get(rowKey(x as { id: number; sid: number | null }))! - order.get(rowKey(y as { id: number; sid: number | null }))!)) as Array<{
    id: number;
    sid: number | null;
    date: string;
    type: string;
    amount: number;
    transfer_amount: number | null;
    comment: string | null;
    state: string | null;
    account: string;
    currency: string;
    toAccount: string | null;
    category: string | null;
    payee: string | null;
    tradeType: string | null;
    quantity: string | null;
    price: string | null;
    commission: string | null;
    security: string | null;
  }>;

  const accounts = (
    db.prepare('SELECT name FROM accounts WHERE is_closed = 0 ORDER BY name').all() as Array<{ name: string }>
  ).map((r) => r.name);
  const topCats = (
    db
      .prepare("SELECT DISTINCT substr(full_name, 1, CASE WHEN instr(full_name, ':') > 0 THEN instr(full_name, ':') - 1 ELSE length(full_name) END) AS c FROM categories ORDER BY c")
      .all() as Array<{ c: string }>
  ).map((r) => r.c);

  const keep = (extra: Record<string, string>): string => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({
      q: search,
      account: acct,
      category: cat,
      exact: exact ? '1' : '',
      type,
      from,
      to,
      scope,
      dist: distOf ? String(distOf) : '',
      sells: sellOf ? String(sellOf) : '',
      sort: sortKey === 'date' ? '' : sortKey,
      dir: desc ? '' : 'asc',
      ...extra,
    })) {
      if (v) p.set(k, v);
    }
    return '?' + p.toString();
  };

  const TYPE_LABEL: Record<string, string> = { income: t('收入'), expense: t('支出'), transfer: t('轉帳') };

  return `

<h1>${t('交易')}</h1>
<p class="sub">${tn('{count} 筆符合條件', total, { count: total.toLocaleString() })}${
    sumIncome !== D.ZERO || sumExpense !== D.ZERO
      ? ` · ${
          sumIncome !== D.ZERO ? t('收入 <b class="up">{amount}</b>', { amount: money(sumIncome) }) : ''
        }${sumIncome !== D.ZERO && sumExpense !== D.ZERO ? ' · ' : ''}${
          // Magnitude, not the ledger's signed value: the label already says
          // which direction it is, and the report states spending the same way,
          // which is the number this view exists to be checked against.
          sumExpense !== D.ZERO ? t('支出 <b>{amount}</b>', { amount: money(sumExpense < 0n ? -sumExpense : sumExpense) }) : ''
        } ${BASE}`
      : ''
  }${scope === 'cashflow' ? ` · <span class="dim">${t('只算現金流帳戶（與報表同一個範圍）')}</span>` : ''}${
    distOf || sellOf
      ? (() => {
          const which = distOf || sellOf;
          if (which === 'all')
            return distOf
              ? ` · <span class="dim">${t('這段期間全部的配息與票息，合計與報表卡片相同')}</span>`
              : ` · <span class="dim">${t('<b>合計是賣出價金，不是已實現損益</b> —— 損益要再扣掉成本，逐檔看報表卡片的明細')}</span>`;
          const a = db.prepare('SELECT name FROM accounts WHERE id = ?').get(which) as { name: string } | undefined;
          return ` · <span class="dim">${distOf ? t('{name} 的配息（跟報表明細同一組列）', { name: esc(a?.name ?? '') }) : t('{name} 的賣出與贖回（跟報表明細同一組列）', { name: esc(a?.name ?? '') })}</span>`;
        })()
      : holdingCat
        ? ` · <span class="dim">${t('{name} 的配息（匯入時記了標的但沒填分類，由配息歸屬認回來）', { name: esc(holdingCat) })}</span>`
        : cat && exact
          ? ` · <span class="dim">${t('只有「{name}」本身，不含子分類', { name: esc(cat) })}</span>`
          : ''
  }</p>
${missingFx.length ? note(t('<b>合計不完整</b>：找不到 {currencies} 的匯率，該幣別以 0 計入。', { currencies: missingFx.join(listSep()) })) : ''}

<form class="filters" method="get">
  <input type="search" name="q" value="${esc(search)}" placeholder="${t('搜尋備註、帳戶、分類、收付款人…')}">
  <select name="type"><option value="">${t('全部類型')}</option>
    ${['income', 'expense', 'transfer'].map((k) => `<option value="${k}"${k === type ? ' selected' : ''}>${TYPE_LABEL[k]}</option>`).join('')}
  </select>
  <select name="account"><option value="">${t('全部帳戶')}</option>
    ${accounts.map((a) => `<option value="${esc(a)}"${a === acct ? ' selected' : ''}>${esc(a)}</option>`).join('')}
  </select>
  <select name="category"><option value="">${t('全部分類')}</option>
    ${topCats.map((c) => `<option value="${esc(c)}"${c === cat ? ' selected' : ''}>${esc(c)}</option>`).join('')}
  </select>
  <input type="text" name="from" value="${esc(from)}" placeholder="${t('起 YYYY-MM-DD')}" size="11">
  <input type="text" name="to" value="${esc(to)}" placeholder="${t('迄 YYYY-MM-DD')}" size="11">
  <button>${t('篩選')}</button>
  <a href="/transactions"><button type="button">${t('清除')}</button></a>
</form>

${table(
  [
    ...(
      [
        ['date', t('日期')],
        ['', t('類型')],
        ['account', tc('field', '帳戶')],
        ['category', t('分類 / 對方')],
        ['', t('備註')],
        ['amount', t('金額')],
        ['', t('幣')],
        ['amount', t('占比')],
        ['', ''],
      ] as Array<[string, string]>
    ).map(([k, label]) => {
      if (!k) return esc(label);
      const on = k === sortKey;
      // Changing the sort goes back to page one: staying on offset 300 of a
      // freshly reordered list lands somewhere arbitrary.
      const href = keep({ sort: k === 'date' ? '' : k, dir: on && desc ? 'asc' : '', offset: '' });
      return (
        `<a class="sortlink${on ? ' on' : ''}" href="${href}">${esc(label)}` +
        `<span class="arr">${on ? (desc ? ' ▾' : ' ▴') : ''}</span></a>`
      );
    }),
  ],
  rows.map((r) => [
    // Dates and the row's actions never wrap: a column squeezed by long memos
    // otherwise breaks 2026-11-04 at its hyphen and stacks the three icons.
    `<span class="nb">${esc(r.date)}</span>`,
    `<span class="pill">${esc(TYPE_LABEL[r.type] ?? r.type)}</span>`,
    esc(r.account),
    r.type === 'transfer'
      ? `<span class="dim">→</span> ${esc(r.toAccount ?? '')}`
      : esc(r.category ?? '') + (r.payee ? ` <span class="dim tiny">${esc(r.payee)}</span>` : ''),
    `<span class="dim">${esc(r.comment ?? '')}</span>` + tradeDetail(r),
    `<span class="${r.type === 'income' ? 'up' : r.type === 'expense' ? 'down' : ''}">${money(D.fromMinor(r.amount), 2)}</span>` +
      (r.type === 'transfer' && r.transfer_amount !== null && r.transfer_amount !== r.amount
        ? `<br><span class="dim tiny">→ ${money(D.fromMinor(r.transfer_amount), 2)}</span>`
        : '') +
      // Only where it differs: on a row in the base currency the same number
      // twice is noise, and most rows are in it.
      (r.currency !== BASE
        ? `<br><span class="dim tiny">${(() => {
            const v = converted.get(rowKey(r));
            return v === null || v === undefined ? `<span title="${t('沒有匯率')}">—</span>` : money(v);
          })()} ${BASE}</span>`
        : ''),
    esc(r.currency),
    (() => {
      const v = converted.get(rowKey(r));
      if (v === null || v === undefined || magnitudeTotal === D.ZERO) return '<span class="dim">—</span>';
      const share = D.div(abs(v), magnitudeTotal);
      return `<span class="dim">${(Number(D.toString(share, 6)) * 100).toFixed(1)}%</span>`;
    })(),
    // Delete lives here too now. It was only on /new, so removing a row meant
    // finding it here and then finding it again there -- while the duplicate to
    // be removed was sitting right in this list.
    `<span class="nb"><a href="/new?from=${r.id}" class="rowact">${rowIcon('copy', t('以這筆為範本記一筆'))}</a>` +
      ` <a href="/new?edit=${r.id}" class="rowact">${rowIcon('edit', t('修改這筆'))}</a>` +
      ` <form method="post" action="/delete" style="display:inline"` +
      ` data-confirm="${esc(t('確定刪除這筆？\n\n{date}　{memo}\n\n刪除無法復原，除非另有備份。', { date: r.date, memo: (r.comment ?? '').slice(0, 30) }))}">` +
      `<input type="hidden" name="id" value="${r.id}">` +
      `<input type="hidden" name="back" value="${esc(backTo)}">` +
      `<button type="submit" class="rowact">${rowIcon('delete')}</button></form></span>`,
  ]),
  ['', '', '', '', '', 'r', '', 'r', ''],
  true,
)}

<div class="pager">
  ${offset > 0 ? `<a href="${keep({ offset: String(Math.max(0, offset - PAGE_SIZE)) })}"><button type="button">${t('← 上一頁')}</button></a>` : ''}
  <span class="dim" style="align-self:center">${offset + 1}–${Math.min(offset + PAGE_SIZE, total)} / ${total.toLocaleString()}</span>
  ${offset + PAGE_SIZE < total ? `<a href="${keep({ offset: String(offset + PAGE_SIZE) })}"><button type="button">${t('下一頁 →')}</button></a>` : ''}
</div>`;
}

export { note };
