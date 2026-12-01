/**
 * /export: download the whole ledger, so leaving is always possible.
 * The files are built on request from the live database (export.ts); nothing
 * is cached or written to disk.
 */
import type { DB } from '../db.js';
import { EXPORT_FORMAT_VERSION } from '../export.js';
import { SCHEMA_VERSION } from '../db.js';
import { card } from './layout.js';
import { t } from '../i18n/index.js';

export const DOWNLOADS = {
  '/export/ledger.json': { format: 'json', type: 'application/json; charset=utf-8', ext: 'json' },
  '/export/transactions.csv': { format: 'csv', type: 'text/csv; charset=utf-8', ext: 'csv' },
  '/export/ledger.beancount': { format: 'beancount', type: 'text/plain; charset=utf-8', ext: 'beancount' },
} as const;

export function exportPage(db: DB): string {
  const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const tx = n('SELECT COUNT(*) AS n FROM transactions WHERE bill_id IS NULL');
  const acc = n('SELECT COUNT(*) AS n FROM accounts');
  const item = (href: string, title: string, what: string, cli: string) =>
    `<div style="margin:0 0 18px"><a href="${href}" download><button type="button" class="primary">${title}</button></a>
      <p class="sub" style="margin:8px 0 0">${what}</p><p class="dim tiny" style="margin:4px 0 0"><code>${cli}</code></p></div>`;
  return (
    `<h1>${t('匯出')}</h1><p class="sub">${t('整本帳隨時帶得走：{acc} 個帳戶、{tx} 筆交易。檔案在下載時從資料庫產生。', { acc, tx })}</p>` +
    card(
      t('下載'),
      item(
        '/export/ledger.json',
        t('完整備份 JSON'),
        t('所有重建帳本需要的資料表（含週期收支、證券、報價、匯率、對帳基準、匯入紀錄）與種子檔，格式版本 {fv}、資料表版本 {sv}。用 <code>npm run import-json</code> 還原到空的帳本。', {
          fv: EXPORT_FORMAT_VERSION,
          sv: SCHEMA_VERSION,
        }),
        'npm run export -- --format json --out ledger.json',
      ) +
        item(
          '/export/transactions.csv',
          t('交易明細 CSV'),
          t('每個分類一列（分割交易攤平），金額正負號同帳本：支出負、收入正、轉帳從「帳戶」流出。UTF-8（含 BOM，Excel 直接開）。不含週期收支樣板。'),
          'npm run export -- --format csv --out transactions.csv',
        ) +
        item(
          '/export/ledger.beancount',
          'Beancount',
          t('帳戶（含開戶日與幣別）、每筆交易以原幣記帳、跨幣別轉帳帶匯率、投資以成本 <code>{}</code> 與價格 <code>@</code> 記、報價與匯率。房產估值、貸款攤還、保單與債券市價不是交易，只在 JSON 裡。'),
          'npm run export -- --format beancount --out ledger.beancount',
        ),
    ) +
    card(
      t('還原'),
      `<p>${t('把 JSON 還原到一個新的、空的帳本：')}</p>` +
        '<pre class="tiny">LEDGER_HOME=~/fenhao-restore npm run import-json -- ledger.json\nLEDGER_HOME=~/fenhao-restore npm run verify</pre>' +
        `<p class="dim tiny">${t('還原只寫進沒有帳戶與交易的帳本；匯出檔帶著當時的對帳基準，所以 verify 會逐一比對每個帳戶的餘額。')}</p>`,
    )
  );
}
