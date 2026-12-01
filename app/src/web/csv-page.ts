/**
 * /import/csv: upload a bank or card CSV, map its columns, preview, commit.
 *
 * Mapping and preview are one GET page (the mapping travels in the query), so
 * changing a column and pressing 預覽 never writes anything. Only the commit,
 * profile and undo forms POST. The upload itself is the one multipart form in
 * the app (see multipart.ts).
 */
import { openingImportWarning } from '../opening.js';
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import {
  DEFAULT_MAPPING,
  guessMapping,
  listBatches,
  listProfiles,
  mappingFromParams,
  mappingToParams,
  MAX_CSV_BYTES,
  NO_COL,
  planImport,
  readStaged,
  readTable,
  getProfile,
  guessSkipRows,
  type CsvMapping,
  type PlannedRow,
} from '../csv-import.js';
import { esc } from './charts.js';
import { card, note, signClass } from './layout.js';
import { listSep, t, tc, tn } from '../i18n/index.js';

const money = (d: D.Dec): string => D.format(d, 2);
const PREVIEW_ROWS = 200;
const MAX_FORCE_BOXES = 500;

function table(head: string[], rows: string[][], aligns: string[] = []): string {
  return (
    '<div class="wrap"><table><thead><tr>' +
    head.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows.map((r) => '<tr>' + r.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr>').join('') +
    '</tbody></table></div>'
  );
}

const colName = (i: number) => (i < 26 ? String.fromCharCode(65 + i) : `C${i + 1}`);

function hidden(pairs: Array<[string, string]>): string {
  return pairs.map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
}

function messages(q: URLSearchParams): string {
  const out: string[] = [];
  if (q.get('error')) out.push(`<div class="neg">${esc(q.get('error')!)}</div>`);
  if (q.get('done'))
    out.push(
      `<div>${t('已匯入 <b>{n}</b> 筆（第 {batch} 批）', { n: esc(q.get('n') ?? ''), batch: esc(q.get('done')!) })}` +
        (q.get('skipped') && q.get('skipped') !== '0' ? t('，略過 {n} 筆（錯誤或重複）', { n: esc(q.get('skipped')!) }) : '') +
        (q.get('cats') ? t('，新增分類 {cats}', { cats: esc(q.get('cats')!) }) : '') +
        `${t('。要整批收回，按下方匯入紀錄的「撤銷」。')}</div>`,
    );
  if (q.get('undone')) out.push(`<div>${t('已撤銷第 {batch} 批，刪除 {n} 筆。', { batch: esc(q.get('undone')!), n: esc(q.get('removed') ?? '0') })}</div>`);
  if (q.get('saved')) out.push(`<div>${t('已儲存對應設定「{name}」。', { name: esc(q.get('saved')!) })}</div>`);
  if (q.get('deleted')) out.push(`<div>${t('已刪除對應設定「{name}」。', { name: esc(q.get('deleted')!) })}</div>`);
  return out.length ? note(out.join('')) : '';
}

function uploadCard(db: DB): string {
  const profiles = listProfiles(db);
  return card(
    t('上傳 CSV'),
    `<form method="post" action="/import/csv/upload" enctype="multipart/form-data" class="entry">
      <div class="entry-grid">
        <label class="span2">${t('檔案')}<input type="file" name="file" accept=".csv,.txt,.tsv,text/csv" required></label>
        <label>${t('對應設定')}<select name="profile"><option value="">${t('（自動猜欄位）')}</option>
          ${profiles.map((p) => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('')}
        </select></label>
      </div>
      <div style="margin-top:14px"><button type="submit" class="primary">${t('上傳並預覽')}</button>
        <span class="dim tiny">${t('上限 {mb} MB · UTF-8（含 BOM）或 Big5 · 上傳後先預覽，按下匯入前不會寫入任何東西', { mb: MAX_CSV_BYTES / 1024 / 1024 })}</span></div>
    </form>`,
    t('銀行、信用卡的交易明細匯出檔'),
  );
}

function profilesCard(db: DB): string {
  const profiles = listProfiles(db);
  if (!profiles.length) return '';
  return card(
    t('已存的對應設定'),
    table(
      [t('名稱'), tc('field', '帳戶'), t('更新'), ''],
      profiles.map((p) => {
        const acc = db.prepare('SELECT name FROM accounts WHERE id = ?').get(p.mapping.accountId) as { name: string } | undefined;
        return [
          esc(p.name),
          esc(acc?.name ?? '—'),
          `<span class="dim tiny">${esc(p.updatedAt.slice(0, 10))}</span>`,
          `<form method="post" action="/import/csv/profile/delete" style="display:inline"
             data-confirm="${esc(t('刪除對應設定「{name}」？', { name: p.name }))}">
             <input type="hidden" name="name" value="${esc(p.name)}"><button type="submit" class="rowact">${t('刪除')}</button></form>`,
        ];
      }),
    ),
  );
}

function batchesCard(db: DB): string {
  const batches = listBatches(db);
  if (!batches.length) return '';
  return card(
    t('匯入紀錄'),
    table(
      ['#', t('時間（UTC）'), tc('field', '帳戶'), t('檔案'), t('筆數'), ''],
      batches.map((b) => [
        String(b.id),
        `<span class="tiny">${esc(b.createdAt.slice(0, 16).replace('T', ' '))}</span>`,
        b.accountId ? `<a href="/account?id=${b.accountId}">${esc(b.account ?? '')}</a>` : '—',
        `${esc(b.fileName ?? '')}${b.profile ? ` <span class="dim tiny">${esc(b.profile)}</span>` : ''}`,
        b.undoneAt ? `<span class="dim">${b.rows}</span>` : `${b.remaining}${b.remaining !== b.rows ? ` <span class="dim tiny">/ ${b.rows}</span>` : ''}`,
        b.undoneAt
          ? `<span class="dim tiny">${t('已撤銷 {date}', { date: esc(b.undoneAt.slice(0, 10)) })}</span>`
          : b.remaining
            ? `<form method="post" action="/import/csv/undo" style="display:inline"
                 data-confirm="${esc(t('撤銷第 {batch} 批匯入？會刪除這批仍在帳上的 {n} 筆（包括匯入後改過的）。', { batch: b.id, n: b.remaining }))}">
                 <input type="hidden" name="batch" value="${b.id}"><button type="submit" class="rowact">${t('撤銷')}</button></form>`
            : `<span class="dim tiny">${t('已全部刪除')}</span>`,
      ]),
      ['', '', '', '', 'r', ''],
    ),
    t('撤銷會刪除該批寫入、而且還在帳上的每一筆；分類與收付款人保留'),
  );
}

function mappingForm(db: DB, f: string, m: CsvMapping, header: string[], sample: string[][], columns: number, profile: string): string {
  const accounts = db
    .prepare('SELECT id, name, currency, is_closed FROM accounts ORDER BY is_closed, name')
    .all() as Array<{ id: number; name: string; currency: string; is_closed: number }>;
  const sel = (a: unknown, b: unknown) => (String(a) === String(b) ? ' selected' : '');
  const colSelect = (name: string, value: number, optional: boolean) =>
    `<select name="${name}">${optional ? `<option value="${NO_COL}"${sel(value, NO_COL)}>${t('（無）')}</option>` : ''}` +
    Array.from({ length: columns }, (_, i) => {
      const label = header[i] ? header[i]! : (sample[0]?.[i] ?? '');
      return `<option value="${i}"${sel(value, i)}>${colName(i)}${label ? ` · ${esc(label.slice(0, 24))}` : ''}</option>`;
    }).join('') +
    '</select>';
  const opt = (name: string, value: string, options: Array<[string, string]>) =>
    `<select name="${name}">${options.map(([v, l]) => `<option value="${esc(v)}"${sel(value, v)}>${esc(l)}</option>`).join('')}</select>`;
  return `<form method="get" action="/import/csv" class="entry">
    ${hidden([['f', f], ['m', '1'], ['profile', profile]])}
    <div class="entry-grid">
      <label class="span2">${t('匯入到帳戶')}<select name="account" required><option value="0">${t('（選擇帳戶）')}</option>
        ${accounts.map((a) => `<option value="${a.id}"${sel(a.id, m.accountId)}>${esc(a.name)} · ${esc(a.currency)}${a.is_closed ? t('（已關閉）') : ''}</option>`).join('')}
      </select></label>
      <label>${t('編碼')}${opt('encoding', m.encoding, [['auto', t('自動')], ['utf-8', 'UTF-8'], ['big5', 'Big5']])}</label>
      <label>${t('分隔符號')}${opt('delimiter', m.delimiter === '\t' ? 'tab' : m.delimiter, [['auto', t('自動')], [',', t('逗號 ,')], [';', t('分號 ;')], ['tab', 'Tab'], ['|', t('直線 |')]])}</label>
      <label>${t('略過開頭幾行')}<input type="number" name="skip" min="0" max="100" value="${m.skipRows}"></label>
      <label style="flex-direction:row;align-items:center;gap:8px"><input type="checkbox" name="header" value="1"${m.header ? ' checked' : ''} style="width:auto">${t('第一行是欄位名稱')}</label>
      <label>${t('日期欄')}${colSelect('dateCol', m.dateCol, false)}</label>
      <label>${t('日期格式')}${opt('dateFormat', m.dateFormat, [['ymd', t('年-月-日（2026/11/05、20261105）')], ['roc', t('民國年（115/11/05）')], ['mdy', t('月/日/年')], ['dmy', t('日/月/年')]])}</label>
      <label>${t('金額')}${opt('amountMode', m.amountMode, [['single', t('一個金額欄')], ['split', t('支出、存入分兩欄')]])}</label>
      <label>${t('金額欄（一欄時）')}${colSelect('amountCol', m.amountCol, true)}</label>
      <label>${t('正負號（一欄時）')}${opt('sign', m.sign, [['normal', t('正數＝存入，負數＝支出')], ['inverted', t('正數＝支出（多數信用卡）')]])}</label>
      <label>${t('支出欄（兩欄時）')}${colSelect('debitCol', m.debitCol, true)}</label>
      <label>${t('存入欄（兩欄時）')}${colSelect('creditCol', m.creditCol, true)}</label>
      <label>${t('小數點')}${opt('decimal', m.decimal, [['.', t('句點 1,234.56')], [',', t('逗號 1.234,56')]])}</label>
      <label>${t('千分位')}${opt('thousands', m.thousands, [[',', t('逗號')], ['.', t('句點')], [' ', t('空白')], ["'", t("撇號 '")], ['none', t('無')]])}</label>
      <label>${t('收付款人欄')}${colSelect('payeeCol', m.payeeCol, true)}</label>
      <label>${t('備註欄')}${colSelect('memoCol', m.memoCol, true)}</label>
      <label>${t('分類欄')}${colSelect('categoryCol', m.categoryCol, true)}</label>
      <label style="flex-direction:row;align-items:center;gap:8px"><input type="checkbox" name="createCategories" value="1"${m.createCategories ? ' checked' : ''} style="width:auto">${t('建立不存在的分類')}</label>
    </div>
    <div style="margin-top:14px"><button type="submit" class="primary">${t('預覽')}</button>
      <span class="dim tiny">${t('預覽不會寫入。找不到的分類預設留空，不會自動建立。')}</span></div>
  </form>`;
}

function statusCell(r: PlannedRow): string {
  if (r.error) return `<span class="pos">${esc(r.error)}</span>`;
  if (r.duplicate) return `<span class="warnish">${t('疑似重複')}</span> <a class="tiny" href="/new?edit=${r.duplicateOf}">#${r.duplicateOf}</a>`;
  return `<span class="neg">${t('匯入')}</span>`;
}

function categoryCell(r: PlannedRow): string {
  if (!r.category) return '<span class="dim">—</span>';
  const name = esc(r.category);
  switch (r.categoryStatus) {
    case 'ok':
      return name;
    case 'create':
      return `${name} <span class="warnish tiny">${t('新建')}</span>`;
    case 'invalid':
      return `${name} <span class="dim tiny">${t('不是「大類:小類」，留空')}</span>`;
    default:
      return `<span class="dim">${t('{name}（找不到，留空）', { name })}</span>`;
  }
}

export function csvImportPage(db: DB, q: URLSearchParams): string {
  const head = `<h1>${t('匯入 CSV')}</h1><p class="sub">${t('任何銀行或信用卡的交易明細：對應欄位、預覽、確認後寫入；整批可以撤銷。')}<a href="/import">${t('← 匯入')}</a></p>`;
  const f = q.get('f') ?? '';
  const staged = f ? readStaged(f) : null;
  if (!staged) {
    return (
      head +
      messages(q) +
      (f ? note(`<div class="neg">${t('找不到這個上傳檔（可能已匯入或超過一天），請重新上傳。')}</div>`) : '') +
      uploadCard(db) +
      profilesCard(db) +
      batchesCard(db)
    );
  }

  const profile = q.get('profile') ?? '';
  let base: CsvMapping = { ...DEFAULT_MAPPING };
  const saved = profile ? getProfile(db, profile) : null;
  if (saved) base = saved;
  else if (!q.has('m')) {
    // First look at a file: guess the columns from its header and first rows.
    base.skipRows = guessSkipRows(staged.bytes);
    const tbl = readTable(staged.bytes, base);
    base = { ...base, ...guessMapping(tbl.header, tbl.body.slice(0, 20).map((r) => r.cells)) };
  }
  const m = mappingFromParams(q, base);

  let plan: ReturnType<typeof planImport>;
  try {
    plan = planImport(db, staged.bytes, m);
  } catch (e) {
    return head + messages(q) + note(`<div class="neg">${esc(e instanceof Error ? e.message : String(e))}</div>`) + uploadCard(db);
  }
  const openingWarning = openingImportWarning(db, [m.accountId]);
  const sample = plan.rows.slice(0, 3).map((r) => r.cells);
  const c = plan.counts;
  const shown = plan.rows.slice(0, PREVIEW_ROWS);
  const flagged = plan.rows.filter((r) => r.duplicate);
  const errors = plan.rows.filter((r) => r.error);
  const rowsHtml = (rows: PlannedRow[]) =>
    rows.map((r) => [
      String(r.line),
      esc(r.date ?? r.cells[m.dateCol] ?? ''),
      r.amount === null ? '—' : `<span class="${signClass(r.amount)}">${money(r.amount)}</span>`,
      esc(r.payee),
      esc(r.memo),
      categoryCell(r),
      statusCell(r),
    ]);
  const cols = [t('行'), t('日期'), t('金額'), t('收付款人'), t('備註'), t('分類'), t('狀態')];
  const aligns = ['', '', 'r', '', '', '', ''];

  const summary =
    `<p>${esc(staged.filename)} · ${plan.encoding === 'big5' ? 'Big5' : 'UTF-8'} · ` +
    tn('{delim} 分隔 · {n} 列：', c.total, { delim: plan.delimiter === '\t' ? 'Tab' : esc(plan.delimiter) }) +
    `<b class="neg">${tn('{n} 筆可匯入', c.ok)}</b>` +
    (c.duplicates ? ` · <span class="warnish">${tn('{n} 筆疑似重複（預設略過）', c.duplicates)}</span>` : '') +
    (c.errors ? ` · <span class="pos">${tn('{n} 筆看不懂（略過）', c.errors)}</span>` : '') +
    (c.uncategorised ? ` · ${tn('{n} 筆沒有分類', c.uncategorised)}` : '') +
    (c.createCategories.length ? ` · ${t('會新建分類 {cats}', { cats: c.createCategories.map(esc).join(listSep()) })}` : '') +
    '</p>' +
    (plan.account
      ? `<p class="dim tiny">${t('寫入 {account}（{currency}）。負數記為支出、正數記為收入；轉帳請匯入後再改。', { account: esc(plan.account.name), currency: esc(plan.account.currency) })}</p>`
      : '');

  const commit =
    plan.account && (c.ok || c.duplicates)
      ? `<form method="post" action="/import/csv/commit" id="commit">
          ${hidden([['f', f], ['profileName', profile], ...mappingToParams(m)])}
          ${
            flagged.length
              ? `<p class="tiny">${t('疑似重複的列（同帳戶、同日、同金額，收付款人相同或其中一邊空白）預設不匯入。確定不是重複的，勾選「仍要匯入」：')}</p>` +
                table(
                  [t('仍要匯入'), ...cols],
                  flagged
                    .slice(0, MAX_FORCE_BOXES)
                    .map((r) => [`<input type="checkbox" name="force" value="${r.line}" style="width:auto">`, ...rowsHtml([r])[0]!]),
                  ['', ...aligns],
                ) +
                (flagged.length > MAX_FORCE_BOXES ? `<p class="dim tiny">${t('只列出前 {n} 筆。', { n: MAX_FORCE_BOXES })}</p>` : '')
              : ''
          }
          <div style="margin-top:12px"><button type="submit" class="primary">${tn('匯入 {n} 筆', c.ok)}${c.duplicates ? t('（加上勾選的重複列）') : ''}</button>
          <span class="dim tiny">${t('之後可在匯入紀錄整批撤銷')}</span></div>
        </form>`
      : plan.account
        ? `<p class="dim">${t('沒有可以匯入的列。')}</p>`
        : `<p class="warnish">${t('請先選擇要匯入的帳戶。')}</p>`;

  const saveProfile = `<form method="post" action="/import/csv/profile" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      ${hidden([['f', f], ...mappingToParams(m)])}
      <input type="text" name="name" value="${esc(profile)}" placeholder="${esc(t('例如：Bank A 活存'))}" required style="max-width:240px">
      <button type="submit">${t('儲存這組對應')}</button>
      <span class="dim tiny">${t('含帳戶、欄位、格式；下次上傳同一家的檔案直接選用')}</span>
    </form>`;

  return (
    head +
    (openingWarning ? note(esc(openingWarning)) : '') +
    messages(q) +
    card(t('欄位對應'), mappingForm(db, f, m, plan.header, sample, plan.columns, profile) + `<div style="margin-top:14px">${saveProfile}</div>`, profile ? t('設定：{name}', { name: profile }) : undefined) +
    card(
      t('預覽'),
      summary +
        table(cols, rowsHtml(shown), aligns) +
        (plan.rows.length > PREVIEW_ROWS ? `<p class="dim tiny">${t('只顯示前 {n} 列，匯入會處理全部 {total} 列。', { n: PREVIEW_ROWS, total: plan.rows.length })}</p>` : '') +
        (errors.length && errors.some((r) => plan.rows.indexOf(r) >= PREVIEW_ROWS)
          ? `<p class="tiny pos">${t('之後還有 {n} 列看不懂：第 {lines} 行', {
              n: errors.filter((r) => plan.rows.indexOf(r) >= PREVIEW_ROWS).length,
              lines: errors
                .filter((r) => plan.rows.indexOf(r) >= PREVIEW_ROWS)
                .slice(0, 20)
                .map((r) => r.line)
                .join(listSep()),
            })}</p>`
          : ''),
    ) +
    card(t('匯入'), commit)
  );
}
