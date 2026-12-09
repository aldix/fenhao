/**
 * 集保存摺核對 (/import/tdcc): upload the TDCC passbook PDFs (holdings and/or
 * movements), see what the ledger agrees with and what it lacks. Read-only:
 * the page never writes to the ledger (src/tdcc.ts).
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { readStaged } from '../csv-import.js';
import { MAX_STATEMENT_BYTES } from '../statement-import.js';
import { checkHoldings, checkMovements, type HoldingLine, type LedgerTrade, type MovementLine, type Passbook } from '../tdcc.js';
import { esc } from './charts.js';
import { card, note } from './layout.js';
import { table } from './statement-page.js';
import { t, tn } from '../i18n/index.js';

export interface StagedPassbooks {
  holdings?: Passbook;
  movements?: Passbook;
}

const qty = (s: string) => D.format(D.parse(s), 0);

const TRADE_LABEL = (type: string): string =>
  ({ buy: t('買進'), sell: t('賣出'), add_shares: t('增加股數'), remove_shares: t('減少股數') })[type] ?? type;

function uploadCard(): string {
  return card(
    t('讀取集保存摺'),
    `<form method="post" action="/import/tdcc/upload" enctype="multipart/form-data" class="entry">
      <div class="entry-grid">
        <label class="span2">${t('存摺 PDF（庫存資料或登摺資料）')}<input type="file" name="file_a" accept=".pdf,.html,.txt,application/pdf"></label>
        <label class="span2">${t('第二份（選填）')}<input type="file" name="file_b" accept=".pdf,.html,.txt,application/pdf"></label>
        <label>${t('PDF 密碼')}<input type="password" name="password" autocomplete="off" placeholder="${esc(t('選填'))}"></label>
      </div>
      <div style="margin-top:14px"><button type="submit" class="primary">${t('讀取並核對')}</button>
        <span class="dim tiny">${t('上限 {mb} MB · 只核對，不寫入帳本', { mb: MAX_STATEMENT_BYTES / 1024 / 1024 })}</span></div>
    </form>` +
      note(
        `<div>${t('在券商 App 的「集保 e 存摺」匯出「庫存資料」和「登摺資料（異動明細）」兩份 PDF。')}</div>` +
          `<div>${t('<b>密碼不會被存下來</b>：只用在這一次解密，PDF 讀完就刪。也可以把密碼放在 <code>$LEDGER_HOME/export/password</code>（或 <code>password</code> 開頭的檔），留空時會依序試。')}</div>` +
          `<div class="dim tiny">${t('檔案先自己驗算：庫存市值加總要等於印的累計市值、每支證券的異動餘額要前後接得上，不符就整份不採用。')}</div>`,
      ),
    t('集保 e 存摺'),
  );
}

function header(pb: Passbook): string {
  const bits = [
    pb.broker ? esc(pb.broker) : null,
    pb.generated ? t('產製於 {date}', { date: pb.generated }) : null,
    pb.period ? t('期間 {from} 至 {to}', { from: pb.period.from, to: pb.period.to }) : null,
  ].filter(Boolean);
  return (
    `<p class="dim">${bits.join(' · ')}</p>` +
    note(pb.checks.map((c) => `<div><span class="neg">✓</span> ${esc(c)}</div>`).join(''))
  );
}

function holdingsCard(db: DB, pb: Passbook): string {
  const r = checkHoldings(db, pb);
  const row = (l: HoldingLine) => {
    const diff = D.parse(l.ledger) - D.parse(l.passbook);
    return [
      esc(l.code),
      esc(l.name),
      qty(l.passbook),
      qty(l.ledger),
      diff === D.ZERO ? '' : `<span class="pos">${diff > D.ZERO ? '+' : ''}${D.format(diff, 0)}</span>`,
    ];
  };
  const head = [t('代號'), t('名稱'), t('存摺股數'), t('帳上股數'), t('帳上多（少）')];
  const aligns = ['', '', 'r', 'r', 'r'];
  const parts: string[] = [header(pb)];
  parts.push(
    `<p>${t('{asOf} 為止，{match} 支相符、{mismatch} 支不符', { asOf: r.asOf, match: r.match.length, mismatch: r.mismatch.length })}</p>`,
  );
  if (r.mismatch.length) {
    parts.push(`<h3>${t('股數不符')}</h3>` + table(head, r.mismatch.map(row), aligns));
    if (r.mismatch.some((l) => l.securityId === null))
      parts.push(note(`<div class="dim tiny">${t('帳上股數 0 而且代號查不到的，是帳上沒有這個證券（或它沒有設台股代號）。')}</div>`));
  }
  if (r.ledgerOnly.length)
    parts.push(
      `<h3>${t('帳上有、這份存摺沒有')}</h3>` +
        note(`<div class="dim tiny">${t('可能放在別家券商；只有這一家的話，就是帳上多記了。')}</div>`) +
        table(head, r.ledgerOnly.map(row), aligns),
    );
  if (r.match.length)
    parts.push(`<details><summary>${tn('相符 {n} 支', r.match.length)}</summary>${table(head, r.match.map(row), aligns)}</details>`);
  return card(t('庫存核對'), parts.join(''), t('集保庫存資料'));
}

function ledgerRef(r: LedgerTrade): string {
  return `<a href="/new?edit=${r.transactionId}">${esc(r.date)} ${esc(TRADE_LABEL(r.type))} ${qty(r.quantity)}</a>`;
}

function movementsCard(db: DB, pb: Passbook): string {
  const r = checkMovements(db, pb);
  const head = [t('日期'), t('代號'), t('名稱'), t('摘要'), t('存入'), t('提出'), t('帳上')];
  const aligns = ['', '', '', '', 'r', 'r', ''];
  const row = (l: MovementLine, ledger: string) => [
    esc(l.date),
    esc(l.code),
    esc(l.name),
    esc(l.memo),
    l.direction === 'in' ? qty(l.quantity) : '',
    l.direction === 'out' ? qty(l.quantity) : '',
    ledger,
  ];
  const parts: string[] = [header(pb)];
  const split = r.matched.filter((l) => l.match!.length > 1).length;
  parts.push(
    `<p>${t('{n} 筆異動，帳上找到 {matched} 筆，缺 {missing} 筆', { n: pb.movements.length, matched: r.matched.length, missing: r.missing.length })}` +
      (split ? t('（其中 {n} 筆在帳上分成同一天的幾筆記）', { n: split }) : '') +
      '</p>',
  );
  if (r.missing.length)
    parts.push(
      `<h3>${t('帳上沒有的異動')}</h3>` +
        table(
          head,
          r.missing.map((l) =>
            row(
              l,
              l.securityId === null
                ? `<span class="pos">${t('帳上沒有這個證券')}</span>`
                : l.near
                  ? t('帳上 {ref} 股數相同但差 {n} 天：日期可能記錯', {
                      ref: ledgerRef(l.near),
                      n: Math.abs(Date.parse(l.date) - Date.parse(l.near.date)) / 86400000,
                    })
                  : `<span class="pos">${t('沒記：到「匯入」頁上傳這天的成交回報補記')}</span>`,
            ),
          ),
          aligns,
        ),
    );
  if (r.matched.length)
    parts.push(
      `<details><summary>${tn('對上 {n} 筆', r.matched.length)}</summary>${table(
        head,
        r.matched.map((l) => row(l, l.match!.map(ledgerRef).join('<br>'))),
        aligns,
      )}</details>`,
    );
  return card(t('異動核對'), parts.join(''), t('集保登摺資料'));
}

export function tdccPage(db: DB, q: URLSearchParams): string {
  const title = `<h1>${t('集保存摺核對')}</h1><p class="sub">${t('拿集保 e 存摺的庫存和異動，跟帳上的股數和買賣逐筆核對。只核對，不寫入帳本。')}</p>`;
  const error = q.get('error');
  const err = error ? note(`<div class="pos">${esc(error)}</div>`) : '';
  const id = q.get('s');
  if (!id) return title + err + uploadCard();
  const staged = readStaged(id, 'tdcc');
  if (!staged) return title + note(`<div class="pos">${t('這次上傳已過期，請重新上傳')}</div>`) + uploadCard();
  const books = JSON.parse(staged.bytes.toString('utf8')) as StagedPassbooks;
  return (
    title +
    err +
    (books.holdings ? holdingsCard(db, books.holdings) : '') +
    (books.movements ? movementsCard(db, books.movements) : '') +
    uploadCard()
  );
}
