/**
 * /import/statement: read a credit-card statement, reconcile it against the
 * card account, add what is missing, compare the closing balance.
 *
 * The upload (or a PDF picked from $LEDGER_HOME/export) is read once, by the
 * multipart route in server.ts: decrypted with the typed password or a
 * password file, parsed, and the parsed statement staged under
 * $LEDGER_HOME/import/ (the PDF itself is not kept, the password never). This
 * page re-plans from the staged copy on every view; the account mapping
 * travels in the query, so changing it never writes. Only commit and undo POST.
 */
import { openingImportWarning } from '../opening.js';
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { listBatches, readStaged, readStagedMeta, writeStagedMeta } from '../csv-import.js';
import { autopayOffer, autopayToJson, mappingKey, planAutopay, protectedBills, syncAutopay, type AutopayOfferResult, type AutopayResult, type StoredAutopay } from '../autopay.js';
import { issuerNames, PARSERS, unverifiedNote } from '../statements/index.js';
import {
  statementStatus,
  cardAccounts,
  confirmOnly,
  confirmedCards,
  namedCards,
  unconfirmedCards,
  exportPdfs,
  MAX_STATEMENT_BYTES,
  planStatement,
  statementFromJson,
  type PlanLine,
  type StatementPlan,
} from '../statement-import.js';
import { esc } from './charts.js';
import { card, note } from './layout.js';
import { listSep, t, tc, tn } from '../i18n/index.js';

const money = (d: D.Dec): string => D.format(d, 0);

export function table(head: string[], rows: string[][], aligns: string[] = []): string {
  return (
    '<div class="wrap"><table><thead><tr>' +
    head.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows.map((r) => '<tr>' + r.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr>').join('') +
    '</tbody></table></div>'
  );
}

/** The account choices from the query: acct_<last4>=<id>. */
export function accountsFromQuery(q: URLSearchParams): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of q) {
    const m = /^acct_(\d{4}|\*)$/.exec(k);
    if (m && /^\d+$/.test(v) && Number(v) > 0) out[m[1]!] = Number(v);
  }
  return out;
}

/** The staged statement and its plan, or an error message. */
export function loadPlan(db: DB, q: URLSearchParams): { plan: StatementPlan; file: string } | { error: string } {
  const id = q.get('s') ?? '';
  const staged = readStaged(id, 'statement');
  if (!staged) return { error: t('找不到讀取過的帳單（暫存一天後會清掉），請重新上傳') };
  const meta = readStagedMeta<{ prefer: number | null }>(id);
  const statement = statementFromJson(staged.bytes.toString('utf8'));
  const plan = planStatement(db, statement, { accounts: accountsFromQuery(q), prefer: meta?.prefer ?? null });
  return { plan, file: staged.filename };
}

/** The autopay change made for this staged statement, if one was written. */
function stagedAutopay(id: string): (AutopayView & StoredAutopay) | null {
  const meta = readStagedMeta<{ autopay: AutopayView & StoredAutopay }>(id);
  return meta?.autopay ?? null;
}

/**
 * The cards whose account this request names itself (`acct_<last4>`, a card
 * account in the statement's currency) and the plan uses: `namedCards`.
 */
export function explicitCards(db: DB, plan: StatementPlan, req: URLSearchParams): Set<string> {
  return namedCards(db, plan, accountsFromQuery(req));
}

/**
 * The cards a new autopay may pay: named on the page (`named`, already checked to be a card
 * account in the statement's currency) or remembered by a confirmed import and still an open
 * card account in that currency (an account reclassified since is no card to pay).
 */
export function autopayConfirmed(db: DB, plan: StatementPlan, named: ReadonlySet<string>): Set<string> {
  const isCard = db.prepare(`SELECT 1 FROM accounts WHERE id = ? AND asset_class = 'credit' AND currency = ? AND is_closed = 0`);
  return new Set(
    plan.cards
      .filter((c) => c.accountId !== null && (named.has(c.last4) || (c.source === 'saved' && isCard.get(c.accountId, plan.statement.currency) !== undefined)))
      .map((c) => c.last4),
  );
}

/**
 * Whether the autopay may follow this plan now. Every issuer's may on upload,
 * on a commit and on 套用對應, except one whose parser asks for confirmation:
 * its changes only on 套用對應, when that form names a card account for every
 * card on the statement (`explicit`), never on upload or with the lines added.
 */
export function autopayMayChange(plan: StatementPlan, on: 'upload' | 'commit' | 'map', explicit: ReadonlySet<string> = new Set()): boolean {
  if (!confirmOnly(plan)) return true;
  return on === 'map' && plan.cards.length > 0 && plan.cards.every((c) => explicit.has(c.last4));
}

/**
 * Bring the autopay in line with the staged statement's plan, and remember
 * what was written with it, so its page can say what was done and a later
 * choice of other accounts can put it back.
 */
export function syncStagedAutopay(db: DB, id: string, plan: StatementPlan, on: 'upload' | 'commit' | 'map', explicit?: ReadonlySet<string>): void {
  if (!autopayMayChange(plan, on, explicit)) return;
  const meta = readStagedMeta<{ autopay?: StoredAutopay }>(id);
  if (!meta) return;
  const r = db.transaction(() => syncAutopay(db, plan, meta.autopay ?? null))();
  if (r) writeStagedMeta(id, { ...meta, autopay: autopayToJson(r) });
}

/** AutopayResult as stored (amounts as strings) or as planned (amounts as Dec). */
type Amount = D.Dec | string;
type BillView = { date: string; from: string; to: string; amount: Amount };
type AutopayView = {
  kind: AutopayResult['kind'];
  applied?: boolean;
  changes?: Array<{ bill: BillView; amount: Amount; action: 'update' | 'same' | 'skip' | 'held'; previous?: Amount }>;
  bills?: BillView[];
  bill?: BillView;
  owed?: Amount;
  reason?: 'lines' | 'warnings';
  cards?: Array<{ account: string; owed: Amount; paid?: Amount }>;
  reverted?: Array<{ date: string; from: string; to: string }>;
  kept?: Array<{ date: string; from: string; to: string }>;
};

const dec = (v: Amount | undefined): D.Dec => (typeof v === 'bigint' ? v : D.parse(v ?? '0'));

function autopayCard(r: AutopayView, due: D.Dec, mapOnly = false, offer = ''): string {
  const name = (b: BillView) => ({ date: esc(b.date), from: esc(b.from), to: esc(b.to) });
  const recurring = `<a href="/recurring">${t('週期收支')}</a>`;
  const list = (bills: BillView[]) => bills.map((x) => `${esc(x.date)} ${esc(x.from)} → ${esc(x.to)} ${money(dec(x.amount))}`).join(listSep());
  let body: string;
  switch (r.kind) {
    case 'change':
      body = (r.changes ?? [])
        .map((c) => {
          const v = { ...name(c.bill), previous: money(dec(c.previous ?? c.bill.amount)), amount: money(dec(c.amount)) };
          if (c.action === 'same') return t('{date} 的自扣（{from} → {to}）已經是 {amount}，不用改。', v);
          if (c.action === 'held')
            return `<span class="pos">${t('{date} 的自扣（{from} → {to}）在這份帳單寫入之後又在別處改過，沒有覆寫成 {amount}：請到{recurring}確認。', { ...v, recurring })}</span>`;
          if (c.action === 'skip')
            return r.applied
              ? t('{to} 這期欠 {amount}，不會扣款：已跳過 {date} 那期自扣（{from} → {to}）。', v)
              : mapOnly
                ? t('{to} 這期欠 {amount}，不會扣款：按「套用對應」時會跳過 {date} 那期自扣（{from} → {to}）；新增明細不會動自扣。', v)
                : t('{to} 這期欠 {amount}，不會扣款：按「套用對應」或「新增勾選的明細」時會跳過 {date} 那期自扣（{from} → {to}）。', v);
          return r.applied
            ? t('已把 {date} 的自扣（{from} → {to}）從 {previous} 改成 {amount}。', v)
            : mapOnly
              ? t('按「套用對應」時，會把 {date} 的自扣（{from} → {to}）從 {previous} 改成 {amount}；新增明細不會動自扣。', v)
              : t('按「套用對應」或「新增勾選的明細」時，會把 {date} 的自扣（{from} → {to}）從 {previous} 改成 {amount}。', v);
        })
        .map((x) => `<div>${x}</div>`)
        .join('');
      break;
    case 'unmapped':
      body = mapOnly
        ? t('卡片對應好、按「套用對應」之後，自扣金額會跟著本期應繳更新；新增明細不會動自扣。')
        : t('卡片對應好、按「套用對應」或「新增勾選的明細」之後，自扣金額會跟著本期應繳更新。');
      break;
    case 'unverified':
      body = `<span class="pos">${t('帳單合計對不上，自扣金額沒有自動更新：核對後到{recurring}手動改。', { recurring })}</span>`;
      break;
    case 'none':
      body = `<span class="dim">${t('沒有轉入這張卡的週期收支（自扣），沒有要更新的。')}</span>` + offer;
      break;
    case 'unsplit':
      body = `<span class="pos">${r.reason === 'warnings' ? t('每張卡各有一筆自扣（{list}），金額照帳單上各卡自己的明細分，但帳單有讀不進來的明細列（見「帳單本身」的 ⚠），分不準，沒有自動改：請到{recurring}照帳單改。', { list: list(r.bills ?? []), recurring }) : t('每張卡各有一筆自扣（{list}），金額照帳單上各卡自己的明細分：合計 {owed}，跟本期應繳 {due} 不一樣（上期沒有全額繳清，或有明細沒印卡號），沒有自動改：請到{recurring}照帳單改。', {
        list: list(r.bills ?? []),
        owed: money(dec(r.owed)),
        due: money(due),
        recurring,
      })}</span>`;
      break;
    case 'uncovered':
      body = `<span class="pos">${t('{cards} 這期有欠款，卻沒有落在這期的自扣，各卡的自扣都沒有自動改：請到{recurring}補上或照帳單改。', {
        cards: (r.cards ?? [])
          .map((c) => (dec(c.paid) > 0n ? t('{account} 欠 {owed}（這期已轉入 {paid}）', { account: esc(c.account), owed: money(dec(c.owed)), paid: money(dec(c.paid)) }) : `${esc(c.account)} ${money(dec(c.owed))}`))
          .join(listSep()),
        recurring,
      })}</span>`;
      break;
    case 'overpaid':
      body = `<span class="pos">${t('{cards}：這期已轉入的比帳單上這張卡的金額多，多出來的不知道該抵哪張卡，各卡的自扣都沒有自動改：請到{recurring}照帳單改。', {
        cards: (r.cards ?? []).map((c) => t('{account} 欠 {owed}（這期已轉入 {paid}）', { account: esc(c.account), owed: money(dec(c.owed)), paid: money(dec(c.paid)) })).join(listSep()),
        recurring,
      })}</span>`;
      break;
    case 'repeats':
      body = `<span class="pos">${t('{to} 的自扣（{from} → {to}，{date} 起）在這期會扣兩次以上，不知道哪一次是這份帳單的，沒有自動改：請到{recurring}照帳單改。', { ...name(r.bill!), recurring })}</span>`;
      break;
    case 'several':
      body = `<span class="pos">${t('同一張卡有兩筆以上的自扣落在這期（{list}），不知道是哪一筆，沒有自動改：請到{recurring}照帳單改。', { list: list(r.bills ?? []), recurring })}</span>`;
      break;
    case 'posted':
      body = `<span class="dim">${t('{to} 的自扣下一期是 {date}，這期應該已經過帳，沒有改。', name(r.bill!))}</span>`;
      break;
    case 'overdue':
      body = `<span class="pos">${t('{to} 的自扣 {date} 那期還沒過帳（比這份帳單早），沒有改：先到{recurring}處理那期。', { ...name(r.bill!), recurring })}</span>`;
      break;
  }
  const label = (w: { date: string; from: string; to: string }) => `${esc(w.date)} ${esc(w.from)} → ${esc(w.to)}`;
  if (r.reverted?.length) body += `<div>${t('卡片改對應了別的帳戶：先前寫入的自扣（{list}）已經改回原本的樣子。', { list: r.reverted.map(label).join(listSep()) })}</div>`;
  if (r.kept?.length)
    body += `<div class="pos">${t('卡片改對應了別的帳戶，但先前寫入的自扣（{list}）之後又改過或過帳了，沒有改回：請到{recurring}確認。', { list: r.kept.map(label).join(listSep()), recurring })}</div>`;
  return card(t('自動扣款'), `<div>${body}</div>`, t('自扣的金額跟著帳單的本期應繳'));
}

/**
 * The 建立自扣 form under 「沒有自扣」: a monthly transfer from a bank account
 * into one of the statement's cards, from the due date, for what is owed
 * (autopay.ts autopayOffer). `mapping` carries the cards' accounts named on
 * this page, so the route reads the same plan.
 */
function autopayOfferHtml(r: AutopayOfferResult | null, sid: string, mapping: string): string {
  if (!r) return '';
  const recurring = `<a href="/recurring">${t('週期收支')}</a>`;
  if (r.kind === 'unconfirmed')
    return `<div style="margin-top:8px">${t('要建立自扣，先在「卡片對應的帳戶」選好每張卡的帳戶並按「套用對應」（或新增明細時一併記住）。')}</div>`;
  if (r.kind === 'exists')
    return `<div style="margin-top:8px">${t('不過已經有轉入這張卡的週期收支（{list}），它的金額不會跟著帳單自動更新，也不會再建一筆：請到{recurring}照帳單改。', {
      list: r.bills.map((b) => `${esc(b.date)} ${esc(b.from)} → ${esc(b.to)}`).join(listSep()),
      recurring,
    })}</div>`;
  if (r.kind === 'nodue') return `<div style="margin-top:8px">${t('帳單上沒有繳款截止日，要自扣請到{recurring}手動新增。', { recurring })}</div>`;
  if (r.kind === 'paid') return `<div style="margin-top:8px">${t('這期已經轉入 {paid}，不用再扣；下期要自扣可到{recurring}新增。', { paid: money(r.paid), recurring })}</div>`;
  const o = r.offer;
  return `<form method="post" action="/import/statement/autopay" class="entry" style="margin-top:10px">
      <input type="hidden" name="s" value="${esc(sid)}">${mapping}
      <div class="entry-grid">
        <label>${t('從（扣款帳戶）')}<select name="from" required><option value="">${t('（請選擇）')}</option>${o.payers
          .map((p) => `<option value="${p.id}"${p.id === o.from ? ' selected' : ''}>${esc(p.name)}</option>`)
          .join('')}</select></label>
        <label>${t('繳到')}<select name="card">${o.cards.map((c) => `<option value="${c.accountId}">${esc(c.account)}</option>`).join('')}</select></label>
      </div>
      <div style="margin-top:10px"><button type="submit">${t('建立自扣')}</button>
        <span class="dim tiny">${
          o.paid > 0n
            ? t('每月一次，第一期 {date}，金額 {amount}（本期應繳扣掉這期已轉入的 {paid}）；之後每份帳單會照本期應繳更新，可在{recurring}修改。', { date: esc(o.date), amount: money(o.amount), paid: money(o.paid), recurring })
            : t('每月一次，第一期 {date}，金額 {amount}（本期應繳）；之後每份帳單會照本期應繳更新，可在{recurring}修改。', { date: esc(o.date), amount: money(o.amount), recurring })
        }${o.cards.length > 1 ? ' ' + t('一筆自扣繳整張帳單。') : ''}</span></div>
    </form>`;
}

/**
 * What the autopay card shows: what was written for this mapping, or else
 * (nothing written, or another mapping in the URL) what the plan would do now,
 * with any earlier put-back or kept schedules for this mapping still named.
 */
function autopayView(db: DB, staged: (AutopayView & StoredAutopay) | null, plan: StatementPlan): AutopayView {
  const mine = staged && staged.mapping === mappingKey(plan) ? staged : null;
  if (mine?.applied) return mine;
  const fresh: AutopayView = planAutopay(db, plan, protectedBills(staged?.kept));
  return mine ? { ...fresh, reverted: mine.reverted, kept: mine.kept } : fresh;
}

const STATUS: Record<PlanLine['status'], () => string> = {
  matched: () => statementStatus('matched'),
  mismatch: () => `<span class="pos">${statementStatus('mismatch')}</span>`,
  instalment: () => statementStatus('instalment'),
  converted: () => statementStatus('converted'),
  offset: () => statementStatus('offset'),
  info: () => `<span class="dim">${statementStatus('info')}</span>`,
  missing: () => `<b>${statementStatus('missing')}</b>`,
  'payment-missing': () => `<span class="pos">${statementStatus('payment-missing')}</span>`,
  'instalment-unknown': () => `<span class="pos">${statementStatus('instalment-unknown')}</span>`,
  unmapped: () => `<span class="pos">${statementStatus('unmapped')}</span>`,
};

/**
 * The undo form for one batch, as the history row and the success banner show it.
 * data-static-omit: the static demo drops the whole control, not just its button.
 */
function undoForm(id: number, remaining: number, back: string, label: string, cls: string, style: string): string {
  return `<form method="post" action="/import/statement/undo" style="${style}" data-static-omit data-confirm="${esc(t('撤銷第 {batch} 批，刪除它新增的 {n} 筆？', { batch: id, n: remaining }))}">
               <input type="hidden" name="batch" value="${id}"><input type="hidden" name="back" value="${esc(back)}">
               <button type="submit"${cls ? ` class="${cls}"` : ''}>${label}</button></form>`;
}

function messages(db: DB, q: URLSearchParams, back: string): string {
  const out: string[] = [];
  if (q.get('error')) out.push(`<div class="pos">${esc(q.get('error')!)}</div>`);
  if (q.get('done')) {
    // The undo next to the news, so it is in reach without scrolling to the
    // history (inside a sideways-scrolled table on a phone). The batch and its
    // count come from the database, never from the query: a stale or edited
    // URL must not offer to undo something else, or something already undone.
    const id = /^\d+$/.test(q.get('done')!) ? Number(q.get('done')) : 0;
    const b = id
      ? (db
          .prepare(
            `SELECT rows, undone_at, (SELECT COUNT(*) FROM transactions t WHERE t.import_batch = b.id) AS remaining
               FROM import_batches b WHERE id = ? AND kind = 'statement'`,
          )
          .get(id) as { rows: number; undone_at: string | null; remaining: number } | undefined)
      : undefined;
    out.push(
      `<div>${t('已新增 <b>{n}</b> 筆（第 {batch} 批），卡片與帳戶的對應也記住了。', { n: b ? b.rows : esc(q.get('n') ?? ''), batch: esc(q.get('done')!) })}` +
        (b && !b.undone_at ? undoForm(id, b.remaining, back, t('撤銷這一批'), '', 'margin-top:8px') : '') +
        `</div>`,
    );
  }
  if (q.get('undone')) out.push(`<div>${t('已撤銷第 {batch} 批，刪除 {n} 筆。', { batch: esc(q.get('undone')!), n: esc(q.get('removed') ?? '0') })}</div>`);
  if (q.get('autopay'))
    out.push(`<div>${t('已建立自扣：{date} 起每月一次，第一期 {amount}。可到<a href="/recurring">週期收支</a>修改或過帳。', { date: esc(q.get('autopayDate') ?? ''), amount: esc(q.get('autopayAmount') ?? '') })}</div>`);
  if (q.get('asserted')) out.push(`<div>${t('已記下這個餘額核對，之後在帳本健康度與 <code>npm run verify</code> 會持續檢查。')}</div>`);
  if (q.get('assertError')) out.push(`<div class="pos">${t('餘額核對沒有存：{error}', { error: esc(q.get('assertError')!) })}</div>`);
  return out.length ? note(out.join('')) : '';
}

function uploadCard(q: URLSearchParams): string {
  const pdfs = exportPdfs();
  const prefer = q.get('account');
  return card(
    t('讀取帳單'),
    `<form method="post" action="/import/statement/upload" enctype="multipart/form-data" class="entry">
      ${prefer && /^\d+$/.test(prefer) ? `<input type="hidden" name="account" value="${esc(prefer)}">` : ''}
      <div class="entry-grid">
        <label class="span2">${t('上傳帳單（PDF 或文字檔）')}<input type="file" name="file" accept=".pdf,.txt,application/pdf,text/plain"></label>
        <label class="span2">${t('或選匯出資料夾裡的檔案')}<select name="exportFile"><option value="">${t('（不選）')}</option>
          ${pdfs.map((f) => `<option value="${esc(f.name)}">${esc(f.name)}</option>`).join('')}
        </select></label>
        <label>${t('PDF 密碼')}<input type="password" name="password" autocomplete="off" placeholder="${esc(t('選填'))}"></label>
      </div>
      <div style="margin-top:14px"><button type="submit" class="primary">${t('讀取並對帳')}</button>
        <span class="dim tiny">${t('上限 {mb} MB · 讀完先對帳，明細按下新增才會寫入；自扣金額會直接照本期應繳更新', { mb: MAX_STATEMENT_BYTES / 1024 / 1024 })}</span></div>
    </form>` +
      note(
        `<div>${t('<b>密碼不會被存下來</b>：只用在這一次解密，PDF 讀完就刪。也可以把密碼放在 <code>$LEDGER_HOME/export/password</code>（或 <code>password</code> 開頭的檔，一家一個），留空時會依序試。')}</div>` +
          `<div class="dim tiny">${t('支援：{issuers}。其他銀行的帳單可以用「CSV 交易明細」匯入，或照 docs/card-statements.md 加一個解析器。', { issuers: issuerNames().map(esc).join(listSep()) })}</div>`,
      ),
    t('信用卡對帳單 PDF'),
  );
}

function batchesCard(db: DB, back: string): string {
  const batches = listBatches(db, 20, 'statement');
  if (!batches.length) return '';
  return card(
    t('帳單匯入紀錄'),
    table(
      ['#', t('時間（UTC）'), tc('field', '帳戶'), t('檔案'), t('筆數'), ''],
      batches.map((b) => [
        String(b.id),
        `<span class="tiny">${esc(b.createdAt.slice(0, 16).replace('T', ' '))}</span>`,
        b.accountId ? `<a href="/account?id=${b.accountId}">${esc(b.account ?? '')}</a>` : `<span class="dim">${t('多張卡')}</span>`,
        esc(b.fileName ?? ''),
        b.undoneAt ? `<span class="dim">${b.rows}</span>` : `${b.remaining}${b.remaining !== b.rows ? ` <span class="dim tiny">/ ${b.rows}</span>` : ''}`,
        b.undoneAt
          ? `<span class="dim tiny">${t('已撤銷 {date}', { date: esc(b.undoneAt.slice(0, 10)) })}</span>`
          : undoForm(b.id, b.remaining, back, t('撤銷'), 'rowact', 'display:inline'),
      ]),
      ['', '', '', '', 'r', ''],
    ),
  );
}

const edit = (id: number) => `<a href="/new?edit=${id}">#${id}</a>`;

function lineCells(p: PlanLine): string[] {
  return [
    `<span class="nb">${esc(p.line.date)}</span>`,
    p.line.cardLast4 ? esc(p.line.cardLast4) : '<span class="dim">—</span>',
    esc(p.line.description || t('（無說明）')) + (p.line.foreign ? ` <span class="dim tiny">${esc(p.line.foreign.currency)} ${esc(p.line.foreign.amount)}</span>` : ''),
    money(p.line.amount),
  ];
}

/** The one-view status parameters `messages` reads. */
const STATUS_PARAMS = ['error', 'done', 'n', 'undone', 'removed', 'asserted', 'assertError', 'autopay', 'autopayDate', 'autopayAmount'];

export function statementImportPage(db: DB, q: URLSearchParams): string {
  // Where the undo and assertion buttons return to: this statement and mapping,
  // without the status of whatever just happened. Carried along, the page after
  // an undo announced 「已新增 1 筆…要整批收回，按撤銷」 directly above 「已撤銷」, as if
  // the undo had not happened, and a refused re-submit's error survived saving
  // the balance assertion.
  const stay = new URLSearchParams(q);
  for (const k of STATUS_PARAMS) stay.delete(k);
  const self = `/import/statement?${stay.toString()}`;
  if (!q.get('s'))
    return (
      `<h1>${t('匯入信用卡帳單')}</h1><p class="sub">${t('讀帳單、逐筆跟帳上比對：已記的不重複，沒記的勾選後新增，最後核對結帳日的餘額')}</p>` +
      messages(db, q, '/import/statement') +
      uploadCard(q) +
      batchesCard(db, '/import/statement')
    );
  const loaded = loadPlan(db, q);
  if ('error' in loaded) return `<h1>${t('匯入信用卡帳單')}</h1>${note(`<div class="pos">${esc(loaded.error)}</div>`)}${uploadCard(q)}`;
  const { plan, file } = loaded;
  const openingWarning = openingImportWarning(db, plan.cards.map(c => c.accountId));
  const s = plan.statement;
  const sid = q.get('s')!;
  const staged = stagedAutopay(sid);
  // Where accounts must be confirmed, the commit form carries only an account named on this page's
  // URL (from 套用對應) or remembered by an earlier confirmed import: never the upload link's or a guess.
  const named = explicitCards(db, plan, q);
  const confirmedSet = confirmedCards(db, plan, named);
  const confirmed = (c: StatementPlan['cards'][number]) => confirmedSet.has(c.last4);
  const pending = plan.cards.filter((c) => !confirmed(c));
  // A new autopay pays a card for good: only a card named on this page or remembered by a
  // confirmed import, for every issuer (a guess or the upload link may be the wrong card).
  const offerConfirmed = autopayConfirmed(db, plan, named);
  const offerMapping = plan.cards
    .filter((c) => c.accountId !== null && named.has(c.last4))
    .map((c) => `<input type="hidden" name="acct_${esc(c.last4)}" value="${c.accountId}">`)
    .join('');
  const mapping = plan.cards
    .filter((c) => c.accountId !== null && confirmed(c))
    .map((c) => `<input type="hidden" name="acct_${esc(c.last4)}" value="${c.accountId}">`)
    .join('');

  // Totals: the parse checked against the statement's own figures.
  const checks =
    plan.checks.map((c) => `<div>${c.ok ? '<span class="neg">✓</span>' : '<span class="pos">✗</span>'} ${t('{label}：帳單 {expected}，明細合計 {actual}', { label: esc(c.label), expected: money(c.expected), actual: money(c.actual) })}</div>`).join('') +
    s.warnings.map((w) => `<div class="pos">⚠ ${esc(w)}</div>`).join('') +
    (unverifiedNote(s.issuer) ? `<div class="pos">⚠ ${esc(unverifiedNote(s.issuer)!)}</div>` : '') +
    (plan.totalsOk ? '' : `<div class="pos">${t('<b>明細加總跟帳單對不起來</b>：可能有一行沒讀到或讀錯，請逐筆核對，不要整批照單新增。')}</div>`);

  // Card -> account.
  const accounts = cardAccounts(db, s.currency);
  const src = { chosen: t('指定'), saved: t('已記住'), guessed: t('推測'), none: t('未對應') } as const;
  const mapForm =
    `<form method="post" action="/import/statement/map" class="entry"><input type="hidden" name="s" value="${esc(sid)}">` +
    table(
      [t('卡片'), tc('field', '帳戶'), ''],
      plan.cards.map((c) => [
        `${c.last4 === '*' ? t('（帳單沒印卡號）') : t('末四碼 {last4}', { last4: esc(c.last4) })}${c.label ? ` <span class="dim tiny">${esc(c.label)}</span>` : ''}`,
        `<select name="acct_${esc(c.last4)}"><option value="">${t('（未對應）')}</option>${accounts
          .map((a) => `<option value="${a.id}"${a.id === c.accountId ? ' selected' : ''}>${esc(a.name)}</option>`)
          .join('')}</select>`,
        `<span class="dim tiny">${src[c.source]}${c.guess ? t('：{hits}/{of} 筆對上', { hits: c.guess.hits, of: c.guess.of }) : ''}</span>`,
      ]),
    ) +
    `<div style="margin-top:10px"><button type="submit">${t('套用對應')}</button> <span class="dim tiny">${t('自扣金額照這個對應更新；新增明細時會記住對應，下次同一張卡直接套用')}</span></div></form>`;

  const proposals = plan.lines.filter((p) => p.proposal);
  const attention = plan.lines.filter((p) => ['mismatch', 'payment-missing', 'instalment-unknown', 'unmapped'].includes(p.status));
  const done = plan.lines.filter((p) => !p.proposal && !attention.includes(p));
  // Lines of a card without an account were compared with nothing: an empty list then says nothing.
  const allClear = (text: string): string =>
    `<p class="dim">${plan.lines.some((p) => p.status === 'unmapped') ? t('有卡片還沒對應帳戶，它的明細還沒跟帳上比對：先在「卡片對應的帳戶」選好帳戶並按「套用對應」。') : text}</p>`;
  const cats = (db.prepare('SELECT full_name FROM categories WHERE hidden = 0 AND parent_id IS NOT NULL ORDER BY full_name').all() as Array<{ full_name: string }>).map((r) => r.full_name);

  const addCard = card(
    tn('帳單有、帳本沒有：{n} 筆', proposals.length),
    proposals.length
      ? `<form method="post" action="/import/statement/commit" id="stmt-commit">
          <input type="hidden" name="s" value="${esc(sid)}">${mapping}
          ${table(
            [t('新增'), t('日期'), t('卡'), t('帳單說明'), t('帳單金額'), t('記成'), t('分類'), t('說明')],
            proposals.map((p) => {
              const pr = p.proposal!;
              const i = p.line.index;
              return [
                `<input type="checkbox" name="take" value="${i}"${pr.ticked ? ' checked' : ''}${p.accountId === null ? ' disabled' : ''}>`,
                ...lineCells(p),
                `${pr.type === 'expense' ? t('支出') : t('收入')} ${money(pr.amount)}${pr.date !== p.line.date ? ` <span class="dim tiny">${esc(pr.date)}</span>` : ''}`,
                `<input type="text" name="cat_${i}" list="stmt-cats" value="${esc(pr.category ?? '')}" placeholder="${esc(t('（未分類）'))}" style="min-width:12em">` +
                  (pr.categoryWhy ? `<br><span class="dim tiny">${esc(pr.categoryWhy)}</span>` : ''),
                `<span class="tiny">${esc(p.note ?? (p.status === 'offset' ? '' : ''))}</span>`,
              ];
            }),
            ['', '', '', '', 'r', 'r', '', ''],
          )}
          <datalist id="stmt-cats">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
          ${pending.length ? `<div class="pos" style="margin-top:12px">${t('預覽：末四碼 {cards} 的帳戶還沒確認。先在「卡片 → 帳戶」選好帳戶並按「套用對應」，才能新增明細。', { cards: pending.map((c) => esc(c.last4)).join(listSep()) })}</div>` : ''}
          <div style="margin-top:12px"><button type="submit" class="primary"${pending.length ? ' disabled' : ''}>${t('新增勾選的明細')}</button>
            <span class="dim tiny">${t('寫入這張卡的帳戶（收付款人 = 帳單說明），整批可撤銷。繳款不會出現在這裡：繳款要從銀行帳戶記。')}</span></div>
        </form>`
      : allClear(attention.length ? t('沒有要新增的明細；還沒對上的列在「需要處理」。') : t('帳單上的每一筆帳上都有了。')),
    t('勾選要補記的；預設勾選的是帳單有、帳上確定沒有的'),
  );

  const attentionCard = attention.length
    ? card(
        tn('需要處理：{n} 筆', attention.length),
        table(
          [t('日期'), t('卡'), t('帳單說明'), t('帳單金額'), t('狀態'), t('說明')],
          attention.map((p) => [
            ...lineCells(p),
            STATUS[p.status](),
            `<span class="tiny">${esc(p.note ?? '')}</span>${p.rows.length ? ` ${p.rows.map(edit).join(' ')}` : ''}`,
          ]),
          ['', '', '', 'r', '', ''],
        ),
        t('這些不會自動新增：先看說明，在帳上修正'),
      )
    : '';

  const hintLabel = { payment: t('繳款'), recent: t('結帳前兩週內：多半還沒入帳，下期帳單會出現'), old: t('可能重複記帳、記錯卡或記錯日期') } as const;
  const extraCard = card(
    tn('帳本有、帳單沒有：{n} 筆', plan.extra.length),
    plan.extra.length
      ? table(
          [t('日期'), tc('field', '帳戶'), t('金額'), t('分類／說明'), t('可能原因'), ''],
          plan.extra.map((e) => [
            `<span class="nb">${esc(e.date)}</span>`,
            esc(e.account),
            money(e.amount),
            esc([e.category, e.payee, e.comment].filter(Boolean).join(' · ').slice(0, 80)),
            `<span class="tiny ${e.hint === 'old' ? 'pos' : 'dim'}">${hintLabel[e.hint]}</span>`,
            edit(e.id),
          ]),
          ['', '', 'r', '', '', ''],
        )
      : allClear(t('帳單期間內帳上的每一筆都在帳單上。')),
    t('{from} → {to}，以帳單的正負號（消費為正）', { from: s.periodStart, to: s.closingDate }),
  );

  const doneCard = card(
    tn('已對上：{n} 筆', done.length),
    table(
      [t('日期'), t('卡'), t('帳單說明'), t('帳單金額'), t('帳上'), t('說明')],
      done.map((p) => [
        ...lineCells(p),
        STATUS[p.status](),
        (p.rows.length ? p.rows.map(edit).join(' + ') : '') +
          (p.how === 'group' ? ` <span class="dim tiny">${t('帳上分成多筆')}</span>` : p.how === 'split' ? ` <span class="dim tiny">${t('帳單多筆合成一筆')}</span>` : '') +
          (p.dayGap ? ` <span class="dim tiny">${tn('差 {n} 天', p.dayGap)}</span>` : '') +
          (p.note ? `<br><span class="dim tiny">${esc(p.note)}</span>` : ''),
      ]),
      ['', '', '', 'r', '', ''],
    ),
    undefined,
    undefined,
    done.length > 12,
  );

  let balanceCard = '';
  const b = plan.balance;
  if (b) {
    const acc = b.accountIds.length === 1 ? accounts.find((a) => a.id === b.accountIds[0]) : null;
    // Saved as an assertion only when every card with lines is confirmed; before that the figures are a preview.
    const assertConfirmed = unconfirmedCards(db, plan, named).length === 0;
    const explained =
      t('差額 {diff} = 帳單有帳本沒有 {missing} − 帳本有帳單沒有 {extra}', { diff: money(b.difference), missing: money(b.missingTotal), extra: money(b.extraTotal) }) +
      (b.mismatchTotal !== 0n ? t(' + 金額不符 {amount}', { amount: money(b.mismatchTotal) }) : '') +
      (b.residual === 0n
        ? t('：<b>完全由上面的清單解釋</b>')
        : t(' + <span class="pos">其他 {amount}</span>（這份帳單之前就沒對上的部分，或分期原始金額不明）', { amount: money(b.residual) }));
    const sourceText = t('{issuer} {date} 帳單', { issuer: t(s.issuerName), date: s.closingDate });
    const noteText =
      t('本期應繳 {amount}', { amount: money(s.closingBalance) }) +
      (b.instalmentOutstanding ? t(' + 未到期分期 {amount}（帳本記整筆分期）', { amount: money(b.instalmentOutstanding) }) : '');
    balanceCard = card(
      t('結帳日餘額'),
      `<div class="hero">
        <div><div class="tile-label">${t('帳單應有（帳本正負號）')}</div><div class="tile-num">${money(b.expected)}</div></div>
        <div><div class="tile-label">${t('帳上 {date}', { date: esc(b.date) })}</div><div class="tile-num">${money(b.actual)}</div></div>
        <div><div class="tile-label">${tc('recon', '差額')}</div><div class="tile-num ${b.difference === 0n ? 'neg' : 'pos'}">${money(b.difference)}</div></div>
        <div><div class="tile-label">${t('新增勾選的之後')}</div><div class="tile-num ${b.afterTicked === b.expected ? 'neg' : ''}">${money(b.afterTicked - b.expected)}</div></div>
      </div>` +
        note(
          `<div>${t('{note}；帳本把欠款記成負數，所以應有 {amount}。', { note: esc(noteText), amount: money(b.expected) })}</div><div>${explained}</div>` +
            (b.accountIds.length > 1 ? `<div class="dim tiny">${t('這份帳單對應到多個帳戶，上面是它們的合計，無法記成單一帳戶的餘額核對。')}</div>` : ''),
        ) +
        (acc && !(b.assertable && assertConfirmed)
          ? `<p class="dim tiny">${t('卡片帳戶還沒確認，這裡只是試算：先在「卡片 → 帳戶」選好帳戶並按「套用對應」，才能記成餘額核對。')}</p>`
          : '') +
        (b.assertable && acc && assertConfirmed
          ? `<form method="post" action="/assertion/save" class="entry" style="margin-top:12px" data-static-omit>
              <input type="hidden" name="back" value="${esc(self)}">
              <input type="hidden" name="accountId" value="${acc.id}">
              <input type="hidden" name="date" value="${esc(b.date)}">
              <input type="hidden" name="balance" value="${esc(D.toString(b.expected, 2))}">
              <input type="hidden" name="source" value="${esc(sourceText)}">
              <input type="hidden" name="note" value="${esc(noteText)}">
              <button type="submit">${t('把 {date} 的 {amount} 記成 {account} 的餘額核對', { date: esc(b.date), amount: money(b.expected), account: esc(acc.name) })}</button>
              <span class="dim tiny">${t('之後帳本健康度與 verify 會一直檢查這個數字；對不上時以銀行為準，只改卡片這一側')}</span>
            </form>`
          : ''),
      t('帳單的本期應繳，對帳本在結帳日的餘額'),
    );
  }

  return (
    `<h1>${t('{issuer} 帳單 {date}', { issuer: esc(t(s.issuerName)), date: esc(s.closingDate) })}</h1>` +
    `<p class="sub">${esc(file)} · ${t('期間 {from} → {to} · 繳款截止 {due} · 本期應繳 {amount}', { from: esc(s.periodStart), to: esc(s.closingDate), due: esc(s.dueDate ?? '—'), amount: money(s.closingBalance) })} · <a href="/import/statement">${t('讀另一份')}</a></p>` +
    messages(db, q, self) +
    card(t('帳單本身'), checks || `<p class="dim">${t('帳單沒有可核對的合計。')}</p>`, t('解析出來的明細跟帳單印的合計是否一致')) +
    autopayCard(autopayView(db, staged, plan), s.closingBalance, confirmOnly(plan), autopayOfferHtml(autopayOffer(db, plan, offerConfirmed), sid, offerMapping)) +
    card(t('卡片對應的帳戶'), mapForm) +
    (openingWarning ? note(esc(openingWarning)) : '') +
    addCard +
    attentionCard +
    extraCard +
    balanceCard +
    doneCard +
    batchesCard(db, self)
  );
}
