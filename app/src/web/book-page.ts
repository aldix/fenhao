/**
 * /import/book: a whole book from Quicken / MS Money (QIF) or GnuCash.
 *
 * upload (multipart, MAX_BOOK_BYTES) -> preview -> commit -> reconciliation.
 * The file is staged under $LEDGER_HOME/import/ like a CSV; the options and
 * the account / category mapping are kept next to it (they can be longer than
 * a URL), so the preview is a GET that writes nothing to the ledger. The
 * commit is one import batch, undone as a unit.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { readStaged, readStagedMeta, writeStagedMeta } from '../csv-import.js';
import { bookBatches, defaultMapping, mappingFromForm, MAX_BOOK_BYTES, planBook, type BookMapping, type BookPlan, type ReconLine } from '../book-import.js';
import { readBook, type BookReadOptions } from '../book-file.js';
import { esc } from './charts.js';
import { card, note } from './layout.js';
import { t, tc, tn } from '../i18n/index.js';

export interface BookStage {
  filename: string;
  options?: BookReadOptions;
  mapping?: BookMapping;
}

function table(head: string[], rows: string[][], aligns: string[] = []): string {
  return (
    '<div class="wrap"><table><thead><tr>' +
    head.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows.map((r) => '<tr>' + r.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr>').join('') +
    '</tbody></table></div>'
  );
}

const money = (d: D.Dec) => D.format(d, 2);
const sel = (a: unknown, b: unknown) => (String(a) === String(b) ? ' selected' : '');

/** The staged file planned with its stored options and mapping (defaults where the file has keys the mapping lacks). */
export function planStaged(db: DB, id: string): { plan: BookPlan; stage: BookStage } {
  const staged = readStaged(id, 'book');
  const stage = readStagedMeta<BookStage>(id);
  if (!staged || !stage) throw new Error(t('找不到上傳檔，請重新上傳'));
  const book = readBook(staged.bytes, { ...stage.options, accountName: stage.options?.accountName || staged.filename.replace(/\.[^.]*$/, '') });
  const base = defaultMapping(db, book);
  const m = stage.mapping;
  const mapping: BookMapping = m
    ? {
        accounts: Object.fromEntries(Object.entries(base.accounts).map(([k, v]) => [k, m.accounts?.[k] ?? v])),
        categories: Object.fromEntries(Object.entries(base.categories).map(([k, v]) => [k, m.categories?.[k] ?? v])),
        includePossibleDuplicates: !!m.includePossibleDuplicates,
      }
    : base;
  return { plan: planBook(db, book, mapping), stage: { filename: staged.filename, options: stage.options, mapping } };
}

export function saveStageOptions(id: string, stage: BookStage): void {
  writeStagedMeta(id, stage);
}

export function reconTable(lines: ReconLine[]): string {
  return table(
    [tc('field', '帳戶'), t('項目'), t('檔案裡的餘額'), t('帳本的變動'), t('略過的'), tc('recon', '差額'), ''],
    lines.map((l) => [
      esc(l.account),
      l.security
        ? t('股數：{security}', { security: esc(l.security) })
        : t('現金 {currency}', { currency: esc(l.currency) }) +
          (l.stated !== null ? ` <span class="dim tiny">${t('檔案標示 {stated}', { stated: esc(l.stated) })}</span>` : ''),
      esc(l.file),
      esc(l.ledger),
      l.skipped === '0' ? '<span class="dim">0</span>' : esc(l.skipped),
      l.ok ? (l.unchecked ? '<span class="dim">—</span>' : '<span class="neg">0</span>') : `<span class="pos"><b>${esc(l.diff)}</b></span>`,
      l.unchecked ? `<span class="warnish tiny">${esc(l.unchecked)}</span>` : l.ok ? '<span class="neg">✓</span>' : `<span class="pos">${t('對不上')}</span>`,
    ]),
    ['', '', 'r', 'r', 'r', 'r', ''],
  );
}

function messages(q: URLSearchParams): string {
  const out: string[] = [];
  if (q.get('error')) out.push(`<div class="neg">${esc(q.get('error')!)}</div>`);
  if (q.get('undone'))
    out.push(
      `<div>${t('已撤銷第 {batch} 批，刪除 {n} 筆', { batch: esc(q.get('undone')!), n: esc(q.get('removed') ?? '0') })}${q.get('kept') ? t('；仍在使用而保留：{kept}', { kept: esc(q.get('kept')!) }) : ''}${t('。')}</div>`,
    );
  return out.length ? note(out.join('')) : '';
}

function batchesCard(db: DB, highlight: number | null): string {
  const bs = bookBatches(db, 20);
  if (!bs.length) return '';
  return card(
    t('匯入紀錄'),
    bs
      .map((b) => {
        const j = b.journal;
        const bad = j?.reconciliation.filter((l) => !l.ok).length ?? 0;
        const head = `<p><b>${t('第 {batch} 批', { batch: b.id })}</b> · ${esc(b.kind === 'qif' ? 'QIF' : 'GnuCash')} · ${esc(b.fileName ?? '')} · ${esc(b.createdAt.slice(0, 16).replace('T', ' '))} UTC · ${tn('{n} 筆', b.rows)}` +
          (b.undoneAt
            ? ` · <span class="dim">${t('已撤銷')}</span>`
            : ` · ${t('對帳')} ${bad ? `<span class="pos">${tn('{n} 項對不上', bad)}</span>` : `<span class="neg">${t('全部相符')}</span>`} · ` +
              `<form method="post" action="/import/book/undo" style="display:inline" data-confirm="${esc(t('撤銷第 {batch} 批？會刪除這批的 {n} 筆交易（包含之後補上的資金轉帳），以及它建立而沒有其他東西用到的帳戶、分類、標的。', { batch: b.id, n: b.remaining }))}">` +
              `<input type="hidden" name="batch" value="${b.id}"><button type="submit">${t('撤銷')}</button></form>`) +
          '</p>';
        const detail =
          j && (b.id === highlight || bad)
            ? reconTable(j.reconciliation) +
              (j.skipped.length
                ? `<details${b.id === highlight ? ' open' : ''}><summary>${tn('略過 {n} 筆（原因）', j.skipped.length)}</summary>${table([t('位置'), t('原因')], j.skipped.slice(0, 300).map((s) => [esc(s.ref), esc(s.reason)]))}</details>`
                : '')
            : '';
        return head + detail;
      })
      .join('<hr>'),
    t('每一批都可以整批撤銷'),
  );
}

function uploadCard(): string {
  return card(
    t('上傳 QIF 或 GnuCash 檔'),
    `<form method="post" action="/import/book/upload" enctype="multipart/form-data" class="entry">
      <div class="entry-grid">
        <label class="span2">${t('檔案')}<input type="file" name="file" accept=".qif,.gnucash,.gnc,.xml,.sqlite,.gz" required></label>
      </div>
      <div style="margin-top:14px"><button type="submit" class="primary">${t('上傳並預覽')}</button>
        <span class="dim tiny">${t('上限 {mb} MB · QIF（Quicken、MS Money）或 GnuCash（.gnucash：XML 或 SQLite）· 按下匯入前不會寫入任何東西', { mb: MAX_BOOK_BYTES / 1024 / 1024 })}</span></div>
    </form>`,
  );
}

export function bookImportPage(db: DB, q: URLSearchParams): string {
  const f = q.get('f') ?? '';
  const done = Number(q.get('done')) || null;
  const intro = `<h1>${t('匯入 QIF／GnuCash')}</h1><p class="sub">${t('從 Quicken、MS Money 或 GnuCash 把整本帳搬過來：帳戶、分類、交易、投資買賣與價格。匯入後逐一核對每個帳戶的餘額與檔案相符。')} · <a href="/import">${t('其他匯入方式')}</a></p>`;
  if (!f) {
    const doneNote = done
      ? note(`<div>${t('已匯入第 {batch} 批。下面是它和檔案的逐帳戶對帳；要整批收回，按「撤銷」。', { batch: done })}</div>`)
      : '';
    return intro + messages(q) + doneNote + uploadCard() + batchesCard(db, done);
  }
  let plan: BookPlan;
  let stage: BookStage;
  try {
    ({ plan, stage } = planStaged(db, f));
  } catch (e) {
    return intro + note(`<div class="neg">${t('讀不了這個檔：{msg}', { msg: esc(e instanceof Error ? e.message : String(e)) })}</div>`) + uploadCard();
  }
  const b = plan.book;
  const o = stage.options ?? {};
  const classes = db.prepare('SELECT code, name FROM asset_classes ORDER BY sort').all() as Array<{ code: string; name: string }>;
  const existing = db.prepare('SELECT id, name, currency FROM accounts ORDER BY is_closed, name').all() as Array<{ id: number; name: string; currency: string }>;
  const currencies = (db.prepare('SELECT code FROM currencies ORDER BY code').all() as Array<{ code: string }>).map((r) => r.code);
  const catNames = (db.prepare('SELECT full_name FROM categories WHERE parent_id IS NOT NULL ORDER BY full_name').all() as Array<{ full_name: string }>).map((r) => r.full_name);

  const fileOptions =
    b.format === 'qif'
      ? `<div class="entry-grid">
          <label>${t('文字編碼')}<select name="encoding">${['auto', 'utf-8', 'big5', 'windows-1252']
            .map((e) => `<option value="${e}"${sel(e, o.encoding ?? 'auto')}>${e === 'auto' ? t('自動（{value}）', { value: String(b.detected.encoding) }) : e}</option>`)
            .join('')}</select></label>
          <label>${t('日期順序')}<select name="dateFormat">${[
            ['auto', t('自動（{value}）', { value: (b.detected.dateFormat ?? '').toUpperCase() + (b.detected.dateAmbiguous ? t('，無法判斷') : '') })],
            ['mdy', t('M/D/Y（美式）')],
            ['dmy', t('D/M/Y（歐式）')],
            ['ymd', 'Y/M/D'],
          ]
            .map(([v, l]) => `<option value="${v}"${sel(v, o.dateFormat ?? 'auto')}>${esc(l!)}</option>`)
            .join('')}</select></label>
          <label>${t('小數點')}<select name="decimal">${[
            ['auto', t('自動（{value}）', { value: String(b.detected.decimal) })],
            ['.', '1,234.56'],
            [',', '1.234,56'],
          ]
            .map(([v, l]) => `<option value="${esc(v!)}"${sel(v, o.decimal ?? 'auto')}>${esc(l!)}</option>`)
            .join('')}</select></label>
          <label>${t('沒有帳戶名稱時用')}<input type="text" name="accountName" value="${esc(o.accountName ?? '')}" placeholder="${esc(t('檔名'))}"></label>
        </div>`
      : '';

  const accountRows = plan.accounts.map((a, i) => {
    const target = a.choice.target === 'new' ? 'new' : String(a.choice.target);
    const resulting = a.before + a.change;
    return [
      `${esc(a.src.path)} <span class="dim tiny">${esc(a.src.type)}</span>${a.error ? `<div class="pos tiny">${esc(a.error)}</div>` : ''}`,
      `<select name="a${i}_target"><option value="new"${sel('new', target)}>${t('建立新帳戶')}</option>${existing
        .map((x) => `<option value="${x.id}"${sel(x.id, target)}>${t('併入：{name}（{currency}）', { name: esc(x.name), currency: esc(x.currency) })}</option>`)
        .join('')}</select>`,
      `<input type="text" name="a${i}_name" value="${esc(a.choice.name)}" style="width:11em">`,
      `<select name="a${i}_class">${classes.map((c) => `<option value="${esc(c.code)}"${sel(c.code, a.choice.assetClass)}>${esc(c.name)}</option>`).join('')}</select>`,
      a.src.currency
        ? `${esc(a.src.currency)}<input type="hidden" name="a${i}_currency" value="${esc(a.src.currency)}">`
        : `<select name="a${i}_currency">${currencies.map((c) => `<option${sel(c, a.choice.currency)}>${esc(c)}</option>`).join('')}</select>`,
      money(a.file),
      money(a.before),
      money(a.change),
      `<b>${money(resulting)}</b>`,
    ];
  });

  const catRows = plan.categories.map((c, i) => [
    `${esc(c.src.path)}${c.src.role ? ` <span class="dim tiny">${t('匯入程式產生')}</span>` : ''}`,
    `<input type="text" name="c${i}" list="book-cats" value="${esc(c.target)}" placeholder="${esc(t('（未分類）'))}" style="width:16em">`,
    c.error
      ? `<span class="pos tiny">${esc(c.error)}</span>`
      : c.target
        ? c.create
          ? `<span class="warnish">${t('新建')}</span>`
          : t('既有')
        : `<span class="dim">${t('未分類')}</span>`,
    String(c.uses),
  ]);

  const dup = plan.entries.filter((p) => p.status !== 'new');
  const sample = plan.entries.filter((p) => p.status === 'new').slice(0, 60);
  const rowText = (p: (typeof plan.entries)[number]) =>
    p.entry.rows
      .map((r) => {
        switch (r.kind) {
          case 'cat':
            return `${r.amount < 0n ? t('支出') : t('收入')} ${money(r.amount)}${r.splits.length > 1 ? tn('（{n} 個分類）', r.splits.length) : ''}`;
          case 'transfer':
            return `${t('轉帳')} ${money(r.amount)}${r.toAmount !== r.amount ? ` → ${money(r.toAmount)}` : ''}`;
          case 'trade':
            return `${{ buy: t('買進'), sell: t('賣出'), dividend: tc('action', '配息'), add_shares: t('增加股數'), remove_shares: t('減少股數') }[r.type]} ${r.type === 'dividend' ? money(r.amount) : t('{qty} 股', { qty: D.toString(r.quantity, 4).replace(/\.?0+$/, '') })}`;
          case 'opening':
            return t('期初 {amount}', { amount: money(r.amount) });
        }
      })
      .join(t('；'));

  return `${intro}
${messages(q)}
<section class="card"><div class="hero">
  <div><div class="tile-label">${t('檔案')}</div><div class="tile-num" style="font-size:15px">${esc(stage.filename)}<span class="hero-cur">${b.format === 'qif' ? 'QIF' : 'GnuCash'}</span></div></div>
  <div><div class="tile-label">${t('會寫入')}</div><div class="tile-num">${plan.counts.write}<span class="hero-cur">${t('筆來源交易 · {n} 列', { n: plan.counts.rows })}</span></div></div>
  <div><div class="tile-label">${t('已匯入過')}</div><div class="tile-num">${plan.counts.duplicates}</div></div>
  <div><div class="tile-label">${tc('tile', '疑似重複')}</div><div class="tile-num">${plan.counts.possible}</div></div>
  <div><div class="tile-label">${t('不支援而略過')}</div><div class="tile-num ${plan.counts.skipped ? 'warnish' : ''}">${plan.counts.skipped}</div></div>
</div></section>
${plan.errors.length ? note(`${t('<b>還不能匯入</b>：')}${plan.errors.map(esc).join('<br>')}`) : ''}
${b.detected.dateAmbiguous ? note(t('<b>日期順序無法自動判斷</b>（沒有任何一個日期的日或月大於 12）：目前當成 M/D/Y，請確認下面的日期是否正確，不對就改「日期順序」。')) : ''}
<form method="post" action="/import/book/options" class="entry">
<input type="hidden" name="f" value="${esc(f)}"><input type="hidden" name="m" value="1">
<input type="hidden" name="format" value="${b.format}">
${fileOptions ? card(t('檔案設定'), fileOptions) : ''}
${card(
  tc('tab', '帳戶'),
  table([t('檔案裡的帳戶'), t('對應到'), t('名稱'), t('類別'), t('幣別'), t('檔案餘額'), t('目前餘額'), t('這次的變動'), t('匯入後')], accountRows, ['', '', '', '', '', 'r', 'r', 'r', 'r']),
  t('併入既有帳戶時幣別必須相同；檔案餘額 = 匯入後應有的變動（不含略過的）'),
)}
${card(
  tc('tab', '分類'),
  `<datalist id="book-cats">${catNames.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>` +
    table([t('檔案裡的分類'), t('分毫的分類（兩層，冒號分隔）'), '', t('使用次數')], catRows, ['', '', '', 'r']),
  t('打既有分類的全名就併入；打新名稱會建立；留空 = 未分類'),
)}
<p><label style="display:inline-flex;gap:8px;align-items:center"><input type="checkbox" name="includePossibleDuplicates" value="1"${plan.mapping.includePossibleDuplicates ? ' checked' : ''}> ${t('疑似重複的（帳本裡同一天、同金額、同對象已有一筆）也匯入')}</label></p>
<p><button type="submit">${t('更新預覽')}</button> <span class="dim tiny">${t('只改預覽，不寫入帳本')}</span></p>
</form>
${card(
  t('不會匯入的內容'),
  (b.skipped.length
    ? table([t('位置'), t('原因')], b.skipped.map((s) => [esc(s.ref), esc(s.reason)]))
    : `<p class="dim">${t('沒有略過任何會影響餘額的紀錄。')}</p>`) +
    (b.notes.length ? `<ul>${b.notes.map((n) => `<li class="tiny">${esc(n)}</li>`).join('')}</ul>` : ''),
  t('略過的紀錄會列在匯入後的對帳裡，金額不會不見'),
)}
${dup.length ? card(t('重複（{n}）', { n: dup.length }), table([t('日期'), t('位置'), t('對象'), t('狀態')], dup.slice(0, 200).map((p) => [esc(p.entry.date), esc(p.entry.ref), esc(p.entry.payee ?? ''), p.status === 'duplicate' ? t('已經匯入過') : t('帳本已有 #{id}', { id: p.duplicateOf ?? '' }) + (plan.mapping.includePossibleDuplicates ? t('（仍會匯入）') : '')]))) : ''}
${card(
  t('交易預覽（前 {n} 筆）', { n: sample.length }),
  table([t('日期'), t('位置'), t('對象'), t('內容')], sample.map((p) => [esc(p.entry.date), `<span class="tiny">${esc(p.entry.ref)}</span>`, esc(p.entry.payee ?? ''), esc(rowText(p))])),
)}
<section class="card">
<form method="post" action="/import/book/commit" data-confirm="${esc(t('匯入 {n} 筆來源交易？整批之後可以撤銷。', { n: plan.counts.write }))}">
  <input type="hidden" name="f" value="${esc(f)}">
  <button type="submit" class="primary"${plan.errors.length || !plan.counts.write ? ' disabled' : ''}>${tn('匯入 {n} 筆', plan.counts.write)}</button>
  <a href="/import/book"><button type="button">${t('取消')}</button></a>
</form>
</section>`;
}

/** Options and mapping from the preview form, stored next to the staged file. */
export function stageFromForm(db: DB, id: string, form: URLSearchParams): void {
  const { plan, stage } = planStaged(db, id);
  const options: BookReadOptions = { ...stage.options };
  if (plan.book.format === 'qif') {
    const pick = <T extends string>(k: string, allowed: readonly T[]): T | undefined => {
      const v = form.get(k);
      return v !== null && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;
    };
    options.encoding = pick('encoding', ['auto', 'utf-8', 'big5', 'windows-1252'] as const) ?? options.encoding;
    options.dateFormat = pick('dateFormat', ['auto', 'mdy', 'dmy', 'ymd'] as const) ?? options.dateFormat;
    options.decimal = pick('decimal', ['auto', '.', ','] as const) ?? options.decimal;
    options.accountName = (form.get('accountName') ?? options.accountName ?? '').trim().slice(0, 60);
  }
  // Changing how the file is read can change its accounts and categories: keep the mapping only for keys that stay.
  const mapping = mappingFromForm(plan.book, form, plan.mapping);
  saveStageOptions(id, { filename: stage.filename, options, mapping });
}
