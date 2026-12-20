/**
 * The whole app: one Node process, no build step, no framework.
 *
 * Pages are rendered per request straight out of SQLite. The heaviest page
 * (the net-worth curve) walks every transaction once and takes a few hundred
 * milliseconds on a decades-long ledger, which is well inside "feels instant" for a single user -- and
 * it means there is no cache that can go stale against the ledger.
 *
 * Binds 127.0.0.1 unless HOST says otherwise, and refuses to bind anywhere else
 * without a passcode -- see auth.ts for why.
 */
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { APP_DIR, statePath } from '../paths.js';
import {
  changePasscode,
  clearCookie,
  clearFailures,
  cookieValid,
  failureDelayMs,
  isLoopback,
  loadAuth,
  logoutEverywhere,
  passcodeFile,
  loginPage,
  makeCookie,
  noteFailure,
  passcodeMatches,
  viaHttps,
  type AuthState,
} from './auth.js';
import { hostAllowed, hostPolicy, localPath, sameOrigin, setSecurityHeaders, type HostPolicy } from './security.js';
import { APP_DB, open } from '../db.js';
import { ledgerLocaleAt } from '../locale.js';
import { listSep, N_, t, withLocale } from '../i18n/index.js';
import { NAV, page } from './layout.js';
import { servePwa } from './pwa.js';
import { serveAsset } from './assets.js';
import { quickPage, saveQuick } from './quick.js';
import {
  bondEditPage,
  priceEditPage,
  pricesPage,
  structuredEditPage,
  configPost,
  insuranceEditPage,
  insuranceListPage,
  loanEditPage,
  pensionEditPage,
  pensionListPage,
  propertyEditPage,
  propertyListPage,
} from './config-pages.js';
import {
  allocationPage,
  bondsPage,
  classPage,
  curvePage,
  dashboard,
  incomePage,
  loansPage,
  portfolioPage,
} from './pages.js';
import { spendingPage, transactionsPage } from './pages2.js';
import { anomaliesPage, carryPage, importPage, incomeReceivedPage, structuredPage, taxPage } from './pages5.js';
import { adoptLastAmount, dismissDuplicate } from '../anomalies.js';
import { applySinopac, planSinopac, readSinopacReport, saveSinopacReport } from '../brokers.js';
import { backfillSecurity } from '../history.js';
import { accountEditPage, accountPage, accountsPage, newEntryPage, securityNewPage } from './pages3.js';
import {
  cardEditPage,
  cardsPage,
  recurringEditPage,
  recurringPage,
  reportPage,
  searchPage,
  xrayPage,
} from './pages4.js';
import { deleteAccount, saveAccount } from '../accounts.js';
import { saveSecurity } from '../securities.js';
import { postCoupon, skipCoupon, unskipCoupon } from '../coupons.js';
import {
  DUE_LOOKAHEAD_DAYS,
  deleteBill,
  duePosts,
  postBill,
  saveBill,
  unpostBill,
  skipBill,
  type BillInput,
} from '../recurring.js';
import { deleteInstalment, saveCard, saveInstalment } from '../cards.js';
import { postDividend } from '../dividends.js';
import {
  addEntry,
  createCategory,
  deleteCategory,
  deleteEntry,
  hideStaleCategories,
  resolveCategory,
  setCategoryHidden,
  unhideAllCategories,
  type EntryInput,
} from '../entry.js';
import { jobBanner, jobState, lastRefreshLabel, startRefresh } from './jobs.js';
import { blockNetworkIfOffline } from '../offline.js';
import { csvImportPage } from './csv-page.js';
import { autopayConfirmed, explicitCards, loadPlan, statementImportPage, syncStagedAutopay } from './statement-page.js';
import { tdccPage, type StagedPassbooks } from './tdcc-page.js';
import { PassbookError, passbookFromBytes } from '../tdcc.js';
import { PdfPasswordError } from '../pdf.js';
import { createAutopay } from '../autopay.js';
import * as D from '../decimal.js';
import type { ParsedStatement } from '../statements/types.js';
import {
  commitStatement,
  MAX_STATEMENT_BYTES,
  planStatement,
  readExportPdf,
  statementFromBytes,
  statementToJson,
  undoStatementBatch,
} from '../statement-import.js';
import { bookImportPage, planStaged, stageFromForm } from './book-page.js';
import { commitBook, MAX_BOOK_BYTES, undoBookBatch } from '../book-import.js';
import { readBook } from '../book-file.js';
import { healthPage, healthPost, rolesPage, settingsPage } from './health-page.js';
import { agentsPage, stashToken } from './agents-page.js';
import { handleMcp, MCP_PATH } from '../mcp/http.js';
import { createToken, revokeToken } from '../mcp/tokens.js';
import { undoAgentBatch } from '../mcp/drafts.js';
import { DOWNLOADS, exportPage } from './export-page.js';
import { exportBeancount, exportJson, exportTransactionsCsv } from '../export.js';
import { baseCurrency } from '../base-currency.js';
import { parseMultipart, readRaw, UploadTooLarge } from './multipart.js';
import {
  commitImport,
  deleteProfile,
  dropStaged,
  getProfile,
  mappingFromParams,
  MAX_CSV_BYTES,
  planImport,
  readStaged,
  saveProfile,
  stageUpload,
  writeStagedMeta,
  undoBatch,
} from '../csv-import.js';

type Handler = (db: ReturnType<typeof open>, q: URLSearchParams) => string;

const ROUTES: Record<string, { title: string; render: Handler }> = {
  '/': { title: N_('總覽'), render: (db, q) => dashboard(db, q) },
  '/new': { title: N_('記一筆'), render: (db, q) => newEntryPage(db, q) },
  '/quick': { title: N_('快速記帳'), render: (db, q) => quickPage(db, q) },
  '/accounts': { title: N_('帳戶'), render: (db, q) => accountsPage(db, q) },
  '/account': { title: N_('帳戶明細'), render: (db, q) => accountPage(db, q) },
  '/account/edit': { title: N_('編輯帳戶'), render: (db, q) => accountEditPage(db, q) },
  '/security/new': { title: N_('新增投資標的'), render: (db, q) => securityNewPage(db, q) },
  '/curve': { title: N_('淨值曲線'), render: (db) => curvePage(db) },
  '/allocation': { title: N_('資產配置'), render: (db) => allocationPage(db) },
  '/xray': { title: N_('體檢'), render: (db) => xrayPage(db) },
  '/health': { title: N_('帳本健康度'), render: (db, q) => healthPage(db, q) },
  '/roles': { title: N_('分類角色'), render: (db, q) => rolesPage(db, q) },
  '/settings': { title: N_('設定'), render: (db, q) => settingsPage(db, q) },
  '/search': { title: N_('搜尋'), render: (db, q) => searchPage(db, q) },
  '/class': { title: N_('資產類別'), render: (db, q) => classPage(db, q) },
  '/portfolio': { title: N_('投資組合'), render: (db, q) => portfolioPage(db, q) },
  '/bonds': { title: N_('債券'), render: (db, q) => bondsPage(db, q) },
  '/bonds/edit': { title: N_('債券條件'), render: (db, q) => bondEditPage(db, q) },
  '/structured': { title: N_('結構型商品'), render: (db, q) => structuredPage(db, q) },
  '/structured/edit': { title: N_('結構型商品條款'), render: (db, q) => structuredEditPage(db, q) },
  '/prices': { title: N_('人工報價'), render: (db, q) => pricesPage(db, q) },
  '/prices/edit': { title: N_('人工報價'), render: (db, q) => priceEditPage(db, q) },
  '/tax': { title: N_('稅務試算'), render: (db, q) => taxPage(db, q) },
  '/import': { title: N_('匯入'), render: (db, q) => importPage(db, q) },
  '/import/csv': { title: N_('匯入 CSV'), render: (db, q) => csvImportPage(db, q) },
  '/import/book': { title: N_('匯入 QIF／GnuCash'), render: (db, q) => bookImportPage(db, q) },
  '/import/statement': { title: N_('匯入信用卡帳單'), render: (db, q) => statementImportPage(db, q) },
  '/import/tdcc': { title: N_('集保存摺核對'), render: (db, q) => tdccPage(db, q) },
  '/export': { title: N_('匯出'), render: (db) => exportPage(db) },
  '/agents': { title: N_('AI 代理'), render: (db, q) => agentsPage(db, q) },
  '/anomalies': { title: N_('異常偵測'), render: (db, q) => anomaliesPage(db, q) },
  '/carry': { title: N_('增貸套利'), render: (db) => carryPage(db) },
  '/income/received': { title: N_('過去 12 個月實收'), render: (db, q) => incomeReceivedPage(db, q) },
  '/income': { title: N_('配息'), render: (db, q) => incomePage(db, q) },
  '/loans': { title: N_('貸款'), render: (db, q) => loansPage(db, q) },
  '/loans/edit': { title: N_('貸款'), render: (db, q) => loanEditPage(db, q) },
  '/property': { title: N_('不動產'), render: (db, q) => propertyListPage(db, q) },
  '/property/edit': { title: N_('不動產'), render: (db, q) => propertyEditPage(db, q) },
  '/insurance': { title: N_('保單'), render: (db, q) => insuranceListPage(db, q) },
  '/insurance/edit': { title: N_('保單'), render: (db, q) => insuranceEditPage(db, q) },
  '/pension': { title: N_('退休金'), render: (db, q) => pensionListPage(db, q) },
  '/pension/edit': { title: N_('退休金'), render: (db, q) => pensionEditPage(db, q) },
  '/recurring': { title: N_('週期收支'), render: (db, q) => recurringPage(db, q) },
  '/cards': { title: N_('信用卡'), render: (db, q) => cardsPage(db, q) },
  '/cards/edit': { title: N_('設定信用卡'), render: (db, q) => cardEditPage(db, q) },
  '/recurring/edit': { title: N_('編輯週期收支'), render: (db, q) => recurringEditPage(db, q) },
  '/report': { title: N_('報表'), render: (db, q) => reportPage(db, q) },
  '/spending': { title: N_('收支分析'), render: (db, q) => spendingPage(db, q) },
  '/transactions': { title: N_('交易'), render: (db, q) => transactionsPage(db, q) },
};

/** Entries are small; 64KB is a generous ceiling for a urlencoded form. */
const MAX_BODY = 65536;
/** The book-import mapping form (one row per account and category of the file). */
const MAX_BOOK_FORM = 1024 * 1024;

class BodyTooLarge extends Error {
  constructor() {
    super('body too large');
  }
}

/**
 * Read a urlencoded form body, or reject with BodyTooLarge past MAX_BODY.
 *
 * Once over the limit it stops buffering (the caller answers 413 and destroys
 * the socket), so an oversized POST costs at most MAX_BODY of memory. Chunks are
 * joined as bytes before decoding, so a multi-byte character split across two
 * chunks survives.
 */
function readBody(req: import('node:http').IncomingMessage, max = MAX_BODY): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > max) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > max) {
        done = true;
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', (e) => {
      if (done) return;
      done = true;
      reject(e);
    });
  });
}

/** Answer 413 and drop the connection, so the rest of the body is never read. */
function tooLarge(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void {
  if (!res.headersSent) res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
  res.end('body too large', () => req.destroy());
}

/** Last-resort handler for a request whose handler threw outside its own try. */
function failed(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, e: unknown): void {
  if (e instanceof BodyTooLarge) return tooLarge(req, res);
  console.error(e);
  if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('server error');
}

/** Where a coupon form goes back to: its own page, never a URL the form made up. */
function couponBack(v: string | null): '/bonds' | '/structured' {
  return v === '/structured' ? '/structured' : '/bonds';
}

function redirect(res: import('node:http').ServerResponse, to: string): void {
  res.writeHead(303, { location: to });
  res.end();
}

async function handlePost(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  path: string,
): Promise<void> {
  const db = open();
  try {
    // The book-import mapping form lists every account and category of the file.
    const form = await readBody(req, path === '/import/book/options' ? MAX_BOOK_FORM : MAX_BODY);
    const cfg = configPost(db, path, form);
    if (cfg) {
      if ('redirect' in cfg) return redirect(res, cfg.redirect);
      // A refused form comes back with what was typed in it (422), not as a redirect.
      res.writeHead(cfg.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(page({ title: cfg.title, path, body: cfg.body, asOf: lastRefreshLabel() }));
      return;
    }
    const hp = healthPost(db, path, form);
    if (hp !== null) return redirect(res, hp);
    if (path === '/quick') {
      const r = saveQuick(db, form);
      redirect(res, `/quick?${r.params.toString()}`);
      return;
    }
    if (path === '/new') {
      const cat = resolveCategory(db, form.get('categoryName'));
      if (cat.error) {
        redirect(res, `/new?error=${encodeURIComponent(cat.error)}`);
        return;
      }
      const input: EntryInput = {
        id: form.get('id') ? Number(form.get('id')) : null,
        date: form.get('date') ?? '',
        type: (form.get('type') ?? 'expense') as EntryInput['type'],
        accountId: Number(form.get('accountId') ?? 0),
        amount: form.get('amount') ?? '',
        toAccountId: form.get('toAccountId') ? Number(form.get('toAccountId')) : null,
        transferAmount: form.get('transferAmount') || null,
        categoryId: cat.id,
        payeeId: form.get('payeeId') ? Number(form.get('payeeId')) : null,
        comment: form.get('comment'),
        trade: form.get('tradeType')
          ? {
              tradeType: form.get('tradeType')!,
              securityId: Number(form.get('securityId') ?? 0),
              quantity: form.get('quantity'),
              price: form.get('price'),
              commission: form.get('commission'),
              fundingAccountId: form.get('fundingAccountId') ? Number(form.get('fundingAccountId')) : null,
            }
          : null,
      };
      const r = addEntry(db, input);
      // POST/redirect/GET: a refresh after saving must not record the entry twice.
      redirect(res, r.ok ? `/new?saved=${input.accountId}` : `/new?error=${encodeURIComponent(r.error ?? t('未知錯誤'))}`);
      return;
    }
    if (path === '/account/save') {
      const r = saveAccount(db, {
        id: form.get('id') ? Number(form.get('id')) : null,
        initialBalance: form.has('initialBalance') ? form.get('initialBalance')! : undefined,
        originalInitialBalance: form.get('originalInitialBalance') ?? undefined,
        confirmOpeningChange: form.get('confirmOpeningChange') === '1',
        name: form.get('name') ?? '',
        currency: form.get('currency') ?? baseCurrency(db),
        assetClass: form.get('assetClass') ?? 'cash',
        groupId: form.get('groupId') ? Number(form.get('groupId')) : null,
        bankId: form.get('bankId') ? Number(form.get('bankId')) : null,
        comment: form.get('comment'),
        isClosed: form.get('isClosed') === '1',
        deposit: form.get('deposit') === '1',
      });
      if (r.ok) redirect(res, `/account?id=${r.id}`);
      else {
        const q = new URLSearchParams({ id: form.get('id') ?? '', error: r.error ?? t('未知錯誤') });
        res.writeHead(422, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page({ title: t('編輯帳戶'), body: accountEditPage(db, q, form), path: '/account/edit' }));
      }
      return;
    }
    if (path === '/account/delete') {
      const r = deleteAccount(db, Number(form.get('id') ?? 0));
      redirect(res, r.ok ? '/accounts' : `/account/edit?id=${encodeURIComponent(form.get('id') ?? '')}&error=${encodeURIComponent(r.error ?? '')}`);
      return;
    }
    if (path === '/recurring/save') {
      const type = (form.get('type') ?? 'expense') as BillInput['type'];
      const cat = type === 'transfer' ? { id: null } : resolveCategory(db, form.get('categoryName'));
      const back = `/recurring/edit?${form.get('id') ? `id=${encodeURIComponent(form.get('id')!)}&` : ''}`;
      if (cat.error) {
        redirect(res, `${back}error=${encodeURIComponent(cat.error)}`);
        return;
      }
      const n = Number(form.get('numberOfPayments'));
      const r = saveBill(db, {
        id: form.get('id') ? Number(form.get('id')) : null,
        type,
        accountId: Number(form.get('accountId') ?? 0),
        amount: form.get('amount') ?? '',
        toAccountId: form.get('toAccountId') ? Number(form.get('toAccountId')) : null,
        transferAmount: form.get('transferAmount'),
        categoryId: cat.id,
        payeeId: form.get('payeeId') ? Number(form.get('payeeId')) : null,
        securityId: form.get('securityId') ? Number(form.get('securityId')) : null,
        comment: form.get('comment'),
        nextDate: form.get('nextDate') ?? '',
        frequency: form.get('frequency') ?? 'monthly',
        automatic: form.get('automatic') !== '0',
        numberOfPayments: Number.isFinite(n) && n > 0 ? n : null,
        currency: form.get('currency'),
      });
      redirect(res, r.ok ? '/recurring?saved=1' : `${back}error=${encodeURIComponent(r.error ?? t('未知錯誤'))}`);
      return;
    }
    if (path === '/recurring/post') {
      const r = postBill(db, Number(form.get('id') ?? 0), {
        amount: form.get('amount'),
        date: form.get('date'),
        // Only present on a 定期定額 row. Blank means "post the bank debit alone",
        // which is what this did before the buy leg existed.
        quantity: form.get('quantity'),
        price: form.get('price'),
        commission: form.get('commission'),
      });
      redirect(res, r.ok ? '/recurring?saved=1#due' : `/recurring?error=${encodeURIComponent(r.error ?? '')}`);
      return;
    }
    if (path === '/recurring/skip') {
      const r = skipBill(db, Number(form.get('id') ?? 0));
      redirect(res, r.ok ? '/recurring?saved=1#due' : `/recurring?error=${encodeURIComponent(r.error ?? '')}`);
      return;
    }
    if (path === '/recurring/unpost') {
      const r = unpostBill(db, Number(form.get('id') ?? 0));
      redirect(res, r.ok ? '/recurring?saved=1#due' : `/recurring?error=${encodeURIComponent(r.error ?? '')}`);
      return;
    }
    if (path === '/recurring/delete') {
      const r = deleteBill(db, Number(form.get('id') ?? 0));
      redirect(res, r.ok ? '/recurring?saved=1' : `/recurring?error=${encodeURIComponent(r.error ?? '')}`);
      return;
    }
    if (path === '/cards/save') {
      const n = (k: string) => (form.get(k) && Number(form.get(k)) ? Number(form.get(k)) : null);
      const r = saveCard(db, {
        accountId: Number(form.get('accountId') ?? 0),
        closingDay: n('closingDay'),
        dueDay: n('dueDay'),
        payFromId: n('payFromId'),
        autopay: form.get('autopay') !== '0',
        note: form.get('note'),
      });
      redirect(
        res,
        r.ok ? '/cards?saved=1' : `/cards/edit?id=${form.get('accountId')}&error=${encodeURIComponent(r.error ?? '')}`,
      );
      return;
    }
    if (path === '/cards/instalment/save') {
      const acc = Number(form.get('accountId') ?? 0);
      const r = saveInstalment(db, {
        accountId: acc,
        purchaseDate: form.get('purchaseDate') ?? '',
        original: form.get('original') ?? '',
        periods: Number(form.get('periods') ?? 0),
        firstDueDate: form.get('firstDueDate') ?? '',
        rate: form.get('rate'),
        note: form.get('note'),
      });
      redirect(res, r.ok ? `/cards/edit?id=${acc}&saved=1` : `/cards/edit?id=${acc}&error=${encodeURIComponent(r.error ?? '')}`);
      return;
    }
    if (path === '/cards/instalment/delete') {
      deleteInstalment(db, Number(form.get('id') ?? 0));
      redirect(res, `/cards/edit?id=${form.get('accountId')}`);
      return;
    }
    if (path === '/category/create') {
      const r = createCategory(db, form.get('fullName'));
      redirect(
        res,
        r.ok
          ? `/new?cat=${encodeURIComponent(r.fullName ?? '')}`
          : `/new?catError=${encodeURIComponent(r.error ?? t('未知錯誤'))}#newcat`,
      );
      return;
    }
    if (path === '/category/delete') {
      const r = deleteCategory(db, Number(form.get('id') ?? 0));
      redirect(
        res,
        r.ok
          ? `/new?deleted=${encodeURIComponent(r.fullName ?? '')}#newcat`
          : `/new?catError=${encodeURIComponent(r.error ?? t('未知錯誤'))}#newcat`,
      );
      return;
    }
    if (path === '/category/hide') {
      const r = hideStaleCategories(db, form.get('before') ?? '0000-00-00');
      redirect(res, `/new?hid=${r.hidden}#newcat`);
      return;
    }
    if (path === '/category/show') {
      setCategoryHidden(db, Number(form.get('id') ?? 0), false);
      redirect(res, '/new#newcat');
      return;
    }
    if (path === '/category/unhide') {
      const r = unhideAllCategories(db);
      redirect(res, `/new?shown=${r.shown}#newcat`);
      return;
    }
    if (path === '/bonds/skip') {
      const r = skipCoupon(db, {
        accountId: Number(form.get('accountId') ?? 0),
        couponDate: form.get('couponDate') ?? '',
        reason: form.get('reason') ?? '',
      });
      const back = couponBack(form.get('back'));
      redirect(res, r.ok ? `${back}?saved=1#due` : `${back}?error=${encodeURIComponent(r.error ?? '')}#due`);
      return;
    }
    if (path === '/bonds/unskip') {
      unskipCoupon(db, Number(form.get('accountId') ?? 0), form.get('couponDate') ?? '');
      redirect(res, `${couponBack(form.get('back'))}?saved=1#skipped`);
      return;
    }
    if (path === '/anomaly/adopt') {
      const r = adoptLastAmount(db, Number(form.get('id') ?? 0));
      redirect(res, r.ok ? '/anomalies?saved=1' : `/anomalies?error=${encodeURIComponent(r.error ?? '')}`);
      return;
    }
    if (path === '/anomaly/dismiss') {
      const key = form.get('key') ?? '';
      if (/^\d+-\d+$/.test(key)) dismissDuplicate(db, key);
      redirect(res, '/anomalies?saved=1');
      return;
    }
    if (path === '/import/sinopac') {
      const file = form.get('file') ?? '';
      const back = `/import?file=${encodeURIComponent(file)}`;
      try {
        const plan = planSinopac(db, readSinopacReport(file));
        const settle = new Map<number, string>();
        for (const [k, v] of form) {
          const m = /^settle_(\d+)$/.exec(k);
          if (m && /^\d{4}-\d{2}-\d{2}$/.test(v)) settle.set(Number(m[1]), v);
        }
        const r = applySinopac(db, plan, settle);
        if (!r.ok) return redirect(res, `${back}&error=${encodeURIComponent(r.error ?? '')}`);
        // History for the chart, after the response: one paced Yahoo call per new name.
        for (const id of r.newSecurityIds ?? []) {
          const bg = open();
          void backfillSecurity(bg, id).catch(() => undefined).finally(() => bg.close());
        }
        redirect(res, `${back}&done=${r.written}${r.created.length ? `&created=${encodeURIComponent(r.created.join(listSep()))}` : ''}`);
      } catch (e) {
        redirect(res, `${back}&error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}`);
      }
      return;
    }
    if (path === '/import/csv/commit') {
      const f = form.get('f') ?? '';
      const staged = readStaged(f);
      if (!staged) return redirect(res, `/import/csv?error=${encodeURIComponent(t('找不到上傳檔，請重新上傳'))}`);
      const m = mappingFromParams(form);
      const plan = planImport(db, staged.bytes, m);
      const force = new Set(form.getAll('force').map(Number).filter(Number.isFinite));
      const r = commitImport(db, plan, m, { force, fileName: staged.filename, profile: form.get('profileName') || null });
      if (!r.ok) {
        const back = new URLSearchParams(form);
        back.delete('force');
        back.set('error', r.error ?? t('匯入失敗'));
        return redirect(res, `/import/csv?${back.toString()}`);
      }
      dropStaged(f);
      const done = new URLSearchParams({ done: String(r.batchId), n: String(r.written ?? 0), skipped: String(r.skipped ?? 0) });
      if (r.categoriesCreated?.length) done.set('cats', r.categoriesCreated.join(listSep()));
      return redirect(res, `/import/csv?${done.toString()}`);
    }
    if (path === '/import/csv/profile') {
      const name = (form.get('name') ?? '').trim();
      const r = saveProfile(db, name, mappingFromParams(form));
      const back = new URLSearchParams(form);
      back.delete('name');
      back.set('profile', name);
      back.set(r.ok ? 'saved' : 'error', r.ok ? name : (r.error ?? ''));
      return redirect(res, `/import/csv?${back.toString()}`);
    }
    if (path === '/import/csv/profile/delete') {
      const name = form.get('name') ?? '';
      deleteProfile(db, name);
      return redirect(res, `/import/csv?deleted=${encodeURIComponent(name)}`);
    }
    if (path === '/import/book/options') {
      const f = form.get('f') ?? '';
      try {
        stageFromForm(db, f, form);
      } catch (e) {
        return redirect(res, `/import/book?error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}`);
      }
      return redirect(res, `/import/book?f=${encodeURIComponent(f)}`);
    }
    if (path === '/import/book/commit') {
      const f = form.get('f') ?? '';
      let r: ReturnType<typeof commitBook>;
      try {
        const { plan, stage } = planStaged(db, f);
        r = commitBook(db, plan, { fileName: stage.filename });
      } catch (e) {
        return redirect(res, `/import/book?error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}`);
      }
      if (!r.ok) return redirect(res, `/import/book?f=${encodeURIComponent(f)}&error=${encodeURIComponent(r.error ?? t('匯入失敗'))}`);
      dropStaged(f, 'book');
      return redirect(res, `/import/book?done=${r.batchId}`);
    }
    if (path === '/import/book/undo') {
      const id = Number(form.get('batch') ?? 0);
      const r = undoBookBatch(db, id);
      if (!r.ok) return redirect(res, `/import/book?error=${encodeURIComponent(r.error ?? '')}`);
      const q = new URLSearchParams({ undone: String(id), removed: String(r.removed ?? 0) });
      if (r.kept?.length) q.set('kept', r.kept.join(listSep()));
      return redirect(res, `/import/book?${q.toString()}`);
    }
    if (path === '/import/statement/commit') {
      const q = new URLSearchParams({ s: form.get('s') ?? '' });
      for (const [k, v] of form) if (/^acct_(\d{4}|\*)$/.test(k)) q.set(k, v);
      const loaded = loadPlan(db, q);
      if ('error' in loaded) return redirect(res, `/import/statement?error=${encodeURIComponent(loaded.error)}`);
      const take = form.getAll('take').map(Number).filter((n) => Number.isInteger(n) && n >= 0);
      const categories = new Map<number, string>();
      for (const i of take) {
        const v = form.get(`cat_${i}`);
        if (v !== null) categories.set(i, v);
      }
      // An issuer whose accounts must be confirmed: commitStatement writes nothing, and remembers
      // no mapping, for a card whose account this form does not name or a confirmed import remembered.
      const r = commitStatement(db, loaded.plan, { take, categories, fileName: loaded.file, named: explicitCards(db, loaded.plan, form) });
      if (!r.ok) q.set('error', r.error ?? t('新增失敗'));
      else {
        q.set('done', String(r.batchId));
        q.set('n', String(r.written));
        // The commit names every card's account: the autopay follows it, whatever the upload chose
        // (not for an issuer whose autopay waits for 套用對應 alone).
        syncStagedAutopay(db, q.get('s') ?? '', loaded.plan, 'commit');
      }
      return redirect(res, `/import/statement?${q.toString()}`);
    }
    if (path === '/import/statement/map') {
      // The mapping applied on its own, for a statement with nothing left to add.
      const q = new URLSearchParams({ s: form.get('s') ?? '' });
      for (const [k, v] of form) if (/^acct_(\d{4}|\*)$/.test(k) && /^\d+$/.test(v)) q.set(k, v);
      const loaded = loadPlan(db, q);
      if ('error' in loaded) return redirect(res, `/import/statement?error=${encodeURIComponent(loaded.error)}`);
      // An empty 「未對應」 names no account: for an issuer that asks for confirmation, the autopay
      // then stays as it is, whatever account the upload link or a guess would give.
      syncStagedAutopay(db, q.get('s') ?? '', loaded.plan, 'map', explicitCards(db, loaded.plan, form));
      return redirect(res, `/import/statement?${q.toString()}`);
    }
    if (path === '/import/statement/autopay') {
      // A new autopay for a statement whose cards have none (autopay.ts createAutopay).
      const q = new URLSearchParams({ s: form.get('s') ?? '' });
      for (const [k, v] of form) if (/^acct_(\d{4}|\*)$/.test(k) && /^\d+$/.test(v)) q.set(k, v);
      const loaded = loadPlan(db, q);
      if ('error' in loaded) return redirect(res, `/import/statement?error=${encodeURIComponent(loaded.error)}`);
      const confirmed = autopayConfirmed(db, loaded.plan, explicitCards(db, loaded.plan, form));
      const r = createAutopay(db, loaded.plan, confirmed, { card: Number(form.get('card') ?? 0), from: Number(form.get('from') ?? 0) });
      if (!r.ok) q.set('error', r.error);
      else {
        q.set('autopay', String(r.id));
        q.set('autopayDate', r.date);
        q.set('autopayAmount', D.toString(r.amount, 0));
      }
      return redirect(res, `/import/statement?${q.toString()}`);
    }
    if (path === '/import/statement/undo') {
      const id = Number(form.get('batch') ?? 0);
      const r = undoStatementBatch(db, id);
      const back = localPath(form.get('back'), '/import/statement');
      const sep = back.includes('?') ? '&' : '?';
      return redirect(
        res,
        r.ok ? `${back}${sep}undone=${id}&removed=${r.removed ?? 0}` : `${back}${sep}error=${encodeURIComponent(r.error ?? '')}`,
      );
    }
    if (path === '/import/csv/undo') {
      const id = Number(form.get('batch') ?? 0);
      const r = undoBatch(db, id);
      return redirect(
        res,
        r.ok ? `/import/csv?undone=${id}&removed=${r.removed ?? 0}` : `/import/csv?error=${encodeURIComponent(r.error ?? '')}`,
      );
    }
    if (path === '/agents/token/create') {
      const scope = form.get('scope') === 'write' ? 'write' : 'read';
      const label = form.get('label') ?? '';
      const r = createToken(db, label, scope);
      // The token itself never goes into a URL: a one-time nonce does (agents-page.ts).
      return redirect(res, r.ok ? `/agents?created=${stashToken(r.token, label.trim(), scope)}` : `/agents?error=${encodeURIComponent(r.error)}`);
    }
    if (path === '/agents/token/revoke') {
      const r = revokeToken(db, Number(form.get('id') ?? 0));
      return redirect(res, r.ok ? '/agents?revoked=1' : `/agents?error=${encodeURIComponent(r.error ?? '')}`);
    }
    if (path === '/agents/undo') {
      const id = Number(form.get('batch') ?? 0);
      try {
        const r = undoAgentBatch(db, null, id);
        return redirect(res, `/agents?undone=${id}&removed=${(r.data.removed as number) ?? 0}`);
      } catch (e) {
        return redirect(res, `/agents?error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}`);
      }
    }
    if (path === '/bonds/coupon') {
      const r = postCoupon(db, {
        accountId: Number(form.get('accountId') ?? 0),
        couponDate: form.get('couponDate') ?? '',
        date: form.get('date') ?? '',
        // Missing is not zero: 0 closes the period, so it has to be typed.
        gross: form.get('gross') ?? '',
        fee: form.get('fee') ?? '0',
        toAccountId: Number(form.get('toAccountId') ?? 0),
      });
      const back = couponBack(form.get('back'));
      redirect(
        res,
        r.ok ? `${back}?${r.zero ? 'zero=1#skipped' : `posted=${r.ids?.length ?? 0}#due`}` : `${back}?error=${encodeURIComponent(r.error ?? t('未知錯誤'))}#due`,
      );
      return;
    }
    if (path === '/income/post') {
      const r = postDividend(db, {
        securityId: Number(form.get('securityId') ?? 0),
        exDate: form.get('exDate') ?? '',
        date: form.get('date') ?? '',
        gross: form.get('gross') ?? '0',
        fee: form.get('fee') ?? '0',
        toAccountId: Number(form.get('toAccountId') ?? 0),
        bonusShares: form.get('bonusShares') ?? '0',
      });
      redirect(
        res,
        r.ok ? `/income?posted=${r.ids?.length ?? 0}` : `/income?error=${encodeURIComponent(r.error ?? t('未知錯誤'))}`,
      );
      return;
    }
    if (path === '/refresh') {
      startRefresh(form.get('force') === '1');
      // Straight back to wherever the button was pressed -- if that was one of our
      // own pages. A Referer from another host, or a path like `//evil.example`,
      // goes to / instead.
      let back = '/';
      try {
        const ref = new URL(req.headers.referer ?? '');
        if (ref.host === req.headers.host) back = localPath(ref.pathname);
      } catch {
        // No or unparsable Referer: home.
      }
      redirect(res, back);
      return;
    }
    if (path === '/security/save') {
      const r = saveSecurity(db, {
        name: String(form.get('name') ?? ''),
        assetClass: String(form.get('assetClass') ?? ''),
        currency: String(form.get('currency') ?? ''),
        quoteSource: String(form.get('quoteSource') ?? ''),
        quoteSymbol: form.get('quoteSymbol'),
        note: form.get('note'),
        createAccount: form.get('createAccount') === '1',
        accountName: form.get('accountName'),
      });
      redirect(
        res,
        r.ok
          ? `/security/new?created=${encodeURIComponent(String(form.get('name') ?? ''))}` +
              (r.accountId ? `&acc=${r.accountId}` : '')
          : `/security/new?error=${encodeURIComponent(r.error ?? t('未知錯誤'))}`,
      );
      return;
    }
    if (path === '/delete') {
      const r = deleteEntry(db, Number(form.get('id') ?? 0));
      // Return to the list the row was deleted from. Without this, deleting from
      // 交易 or a 帳戶 page threw you onto /new and you lost your filters, your
      // sort and your scroll position -- which is why those two lists had no
      // delete button at all. Only same-origin paths, so the field cannot be used
      // to bounce anyone off-site (`//host` and `/\\host` are rejected).
      const raw = String(form.get('back') ?? '');
      const back = /^\/[A-Za-z0-9/?=&_.,%-]*$/.test(raw) ? localPath(raw, '/new') : '/new';
      const sep = back.includes('?') ? '&' : '?';
      redirect(
        res,
        r.ok ? `${back}${sep}saved=` : `${back}${sep}error=${encodeURIComponent(r.error ?? t('未知錯誤'))}`,
      );
      return;
    }
    res.writeHead(404).end();
  } catch (e) {
    if (e instanceof BodyTooLarge) {
      tooLarge(req, res);
      return;
    }
    console.error(e);
    redirect(res, `/new?error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}`);
  } finally {
    db.close();
  }
}

/**
 * The CSV upload: the one multipart body, and the one route allowed past the
 * 64 KB limit -- up to MAX_CSV_BYTES (5 MB), then 413 like any other
 * oversized body. The file is staged under $LEDGER_HOME/import/ and the browser
 * goes on to the mapping and preview page; nothing is written to the ledger.
 */
async function handleUpload(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
  let body: Buffer;
  try {
    body = await readRaw(req, MAX_CSV_BYTES + 64 * 1024);
  } catch (e) {
    if (e instanceof UploadTooLarge) return tooLarge(req, res);
    throw e;
  }
  let parts: ReturnType<typeof parseMultipart>;
  try {
    parts = parseMultipart(req.headers['content-type'], body);
  } catch (e) {
    return redirect(res, `/import/csv?error=${encodeURIComponent(e instanceof Error ? e.message : String(e))}`);
  }
  const file = parts.files.get('file');
  if (!file || !file.data.length) return redirect(res, `/import/csv?error=${encodeURIComponent(t('沒有選擇檔案，或檔案是空的'))}`);
  if (file.data.length > MAX_CSV_BYTES) return tooLarge(req, res);
  const id = stageUpload(file.data, file.filename || 'upload.csv');
  const profile = parts.fields.get('profile') ?? '';
  const q = new URLSearchParams({ f: id });
  if (profile) {
    const db = open();
    try {
      if (getProfile(db, profile)) q.set('profile', profile);
    } finally {
      db.close();
    }
  }
  redirect(res, `/import/csv?${q.toString()}`);
}

/**
 * The QIF / GnuCash upload: like the CSV one, with its own cap (MAX_BOOK_BYTES;
 * a GnuCash SQLite book is not compressed). The file is staged and read once,
 * so a file neither parser understands is refused here, not on the next page.
 */
async function handleBookUpload(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
  let body: Buffer;
  try {
    body = await readRaw(req, MAX_BOOK_BYTES + 64 * 1024);
  } catch (e) {
    if (e instanceof UploadTooLarge) return tooLarge(req, res);
    throw e;
  }
  const back = (msg: string) => redirect(res, `/import/book?error=${encodeURIComponent(msg)}`);
  let parts: ReturnType<typeof parseMultipart>;
  try {
    parts = parseMultipart(req.headers['content-type'], body);
  } catch (e) {
    return back(e instanceof Error ? e.message : String(e));
  }
  const file = parts.files.get('file');
  if (!file || !file.data.length) return back(t('沒有選擇檔案，或檔案是空的'));
  if (file.data.length > MAX_BOOK_BYTES) return tooLarge(req, res);
  try {
    readBook(file.data, { accountName: (file.filename || 'QIF').replace(/\.[^.]*$/, '') });
  } catch (e) {
    return back(t('讀不了這個檔：{msg}', { msg: e instanceof Error ? e.message : String(e) }));
  }
  const id = stageUpload(file.data, file.filename || 'upload', 'book');
  redirect(res, `/import/book?f=${id}`);
}

/**
 * The statement upload (or a PDF picked from the export folder): like the CSV
 * upload, capped at MAX_STATEMENT_BYTES. The file is read once -- decrypted
 * with the typed password or a password file, parsed -- and only the parsed
 * statement is staged; neither the PDF nor the password is kept.
 */
async function handleStatementUpload(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
  let body: Buffer;
  try {
    body = await readRaw(req, MAX_STATEMENT_BYTES + 64 * 1024);
  } catch (e) {
    if (e instanceof UploadTooLarge) return tooLarge(req, res);
    throw e;
  }
  const back = (msg: string, account?: string | null) =>
    redirect(res, `/import/statement?error=${encodeURIComponent(msg)}${account && /^\d+$/.test(account) ? `&account=${account}` : ''}`);
  let parts: ReturnType<typeof parseMultipart>;
  try {
    parts = parseMultipart(req.headers['content-type'], body);
  } catch (e) {
    return back(e instanceof Error ? e.message : String(e));
  }
  const account = parts.fields.get('account');
  const file = parts.files.get('file');
  const exportFile = parts.fields.get('exportFile') ?? '';
  let bytes: Buffer;
  let name: string;
  try {
    if (file && file.data.length) {
      if (file.data.length > MAX_STATEMENT_BYTES) return tooLarge(req, res);
      bytes = file.data;
      name = file.filename || 'statement.pdf';
    } else if (exportFile) {
      bytes = readExportPdf(exportFile);
      name = exportFile;
    } else return back(t('沒有選擇檔案'), account);
  } catch (e) {
    return back(e instanceof Error ? e.message : String(e), account);
  }
  let staged: string;
  let parsed: ParsedStatement;
  let prefer: number | null;
  try {
    const { statement } = statementFromBytes(bytes, parts.fields.get('password') || null);
    staged = stageUpload(Buffer.from(statementToJson(statement), 'utf8'), name, 'statement');
    prefer = account && /^\d+$/.test(account) ? Number(account) : null;
    writeStagedMeta(staged, { filename: name.slice(0, 200), prefer });
    parsed = statement;
  } catch (e) {
    if (/成交回報/.test(name)) return back(t('這是券商的成交回報，不是信用卡帳單：請到「匯入」頁的永豐金證券區塊上傳'), account); // i18n-ignore: broker file name
    return back(t('讀不了這份帳單：{msg}', { msg: e instanceof Error ? e.message : String(e) }), account);
  }
  // The autopay takes the amount due now, with nothing to press (cards without an account wait for
  // the commit), unless the issuer's parser asks for the accounts to be confirmed first.
  const db = open();
  try {
    syncStagedAutopay(db, staged, planStatement(db, parsed, { prefer }), 'upload');
  } finally {
    db.close();
  }
  redirect(res, `/import/statement?s=${staged}`);
}

/**
 * TDCC passbook PDFs (one or two: holdings and/or movements). Each is read
 * once -- decrypted in a temporary directory that is deleted at once -- and
 * only the parsed rows are staged for the page, which checks them against the
 * ledger. Nothing is written to the ledger.
 */
async function handleTdccUpload(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
  let body: Buffer;
  try {
    body = await readRaw(req, 2 * MAX_STATEMENT_BYTES + 64 * 1024);
  } catch (e) {
    if (e instanceof UploadTooLarge) return tooLarge(req, res);
    throw e;
  }
  const back = (msg: string) => redirect(res, `/import/tdcc?error=${encodeURIComponent(msg)}`);
  let parts: ReturnType<typeof parseMultipart>;
  try {
    parts = parseMultipart(req.headers['content-type'], body);
  } catch (e) {
    return back(e instanceof Error ? e.message : String(e));
  }
  const files = ['file_a', 'file_b'].map((k) => parts.files.get(k)).filter((f): f is { filename: string; data: Buffer } => !!f && f.data.length > 0);
  if (!files.length) return back(t('沒有選擇檔案'));
  if (files.some((f) => f.data.length > MAX_STATEMENT_BYTES)) return tooLarge(req, res);
  const books: StagedPassbooks = {};
  for (const [i, f] of files.entries()) {
    try {
      const pb = passbookFromBytes(f.data, parts.fields.get('password') || null);
      if (books[pb.kind]) return back(t('兩份都是{kind}：請上傳一份庫存資料、一份登摺資料', { kind: pb.kind === 'holdings' ? t('庫存資料') : t('登摺資料') }));
      books[pb.kind] = pb;
    } catch (e) {
      // The file's position, not its name: the message goes into the redirect URL and the access
      // log, and a passbook export's name carries the account number.
      // Only messages known to carry no file content go through: the parser's (positions only)
      // and the password one. Anything else -- a decimal parse, poppler -- may quote the file.
      const known = e instanceof PassbookError || e instanceof PdfPasswordError;
      return back(t('第 {n} 份檔案讀不了：{msg}', { n: i + 1, msg: known ? (e as Error).message : t('不是集保存摺，或檔案損壞') }));
    }
  }
  const staged = stageUpload(Buffer.from(JSON.stringify(books), 'utf8'), files.map((f) => f.filename).join(', '), 'tdcc');
  redirect(res, `/import/tdcc?s=${staged}`);
}

/**
 * A SinoPac trade report picked on /import: saved into the export folder under
 * its trade date (saveSinopacReport reads it first), then the usual preview.
 */
async function handleSinopacUpload(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
  let body: Buffer;
  try {
    body = await readRaw(req, MAX_STATEMENT_BYTES + 64 * 1024);
  } catch (e) {
    if (e instanceof UploadTooLarge) return tooLarge(req, res);
    throw e;
  }
  const back = (msg: string) => redirect(res, `/import?error=${encodeURIComponent(msg)}`);
  let file: { filename: string; data: Buffer } | undefined;
  try {
    file = parseMultipart(req.headers['content-type'], body).files.get('file');
  } catch (e) {
    return back(e instanceof Error ? e.message : String(e));
  }
  if (!file || !file.data.length) return back(t('沒有選擇檔案'));
  if (file.data.length > MAX_STATEMENT_BYTES) return tooLarge(req, res);
  let name: string;
  try {
    name = saveSinopacReport(file.data);
  } catch (e) {
    return back(t('讀不了這份成交回報：{msg}', { msg: e instanceof Error ? e.message : String(e) }));
  }
  redirect(res, `/import?file=${encodeURIComponent(name)}`);
}

/** Where a request came from, normalised out of IPv6-mapped IPv4. */
function peer(req: import('node:http').IncomingMessage): string {
  return (req.socket.remoteAddress ?? '?').replace(/^::ffff:/, '');
}

/** `$LEDGER_HOME/access.log` (formerly `app/access.log`), resolved once at start-up. */
let accessLog = '';

/**
 * Append one line per request to `access.log`, with the source address.
 *
 * The old log line went to stdout and carried no address, so "has anyone else
 * read this?" had no answer -- the terminal scrollback was the only record and it
 * could not tell the owner's own requests apart from a stranger's. Reads leave no
 * trace in SQLite and the firewall is off, so this file is the only place the
 * question can ever be answered from.
 */
function logAccess(line: string): void {
  process.stdout.write(line + '\n');
  try {
    if (accessLog) appendFileSync(accessLog, line + '\n');
  } catch {
    // A full or read-only disk must not take the ledger down.
  }
}

async function handleLogin(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  auth: AuthState,
): Promise<void> {
  const ip = peer(req);
  const form = await readBody(req);
  const delay = failureDelayMs(ip);
  if (delay) await new Promise((r) => setTimeout(r, delay));
  if (await passcodeMatches(form.get('passcode') ?? '', auth)) {
    clearFailures(ip);
    logAccess(`${new Date().toISOString()} ${ip} LOGIN ok`);
    res.writeHead(303, { location: '/', 'set-cookie': makeCookie(auth, viaHttps(req)) });
    res.end();
    return;
  }
  noteFailure(ip);
  logAccess(`${new Date().toISOString()} ${ip} LOGIN FAILED`);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(loginPage(t('通行碼不對')));
}

/**
 * The two settings that touch the session (設定 page): they answer with a
 * cookie, so they are handled here rather than in health-page.ts.
 */
async function handleSessionPost(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  path: string,
  auth: AuthState,
): Promise<void> {
  const ip = peer(req);
  const form = await readBody(req);
  if (path === '/settings/logout-all') {
    logoutEverywhere(auth);
    logAccess(`${new Date().toISOString()} ${ip} LOGOUT everywhere`);
    res.writeHead(303, { location: '/', 'set-cookie': clearCookie(viaHttps(req)) });
    res.end();
    return;
  }
  // A wrong current passcode counts as a failed login: same slowdown.
  const delay = failureDelayMs(ip);
  if (delay) await new Promise((r) => setTimeout(r, delay));
  const r = await changePasscode(auth, form.get('current') ?? '', form.get('next') ?? '', form.get('confirm') ?? '');
  if (!r.ok) {
    if (r.wrongCurrent) noteFailure(ip);
    logAccess(`${new Date().toISOString()} ${ip} PASSCODE change refused`);
    return redirect(res, `/settings?pcerror=${encodeURIComponent(r.error ?? '')}#security`);
  }
  logAccess(`${new Date().toISOString()} ${ip} PASSCODE changed`);
  // Every other device is signed out (the fingerprint changed); this one gets a new cookie.
  res.writeHead(303, { location: '/settings?pc=changed#security', 'set-cookie': makeCookie(auth, viaHttps(req)) });
  res.end();
}

/** A banner label padded to six terminal columns (a CJK character takes two). */
const pad6 = (label: string) => label + ' '.repeat(Math.max(0, 6 - [...label].reduce((w, ch) => w + (/[^\x00-\xff]/.test(ch) ? 2 : 1), 0)));

export function start(port = Number(process.env.PORT ?? 4321)): void {
  blockNetworkIfOffline();
  const host = process.env.HOST ?? '127.0.0.1';
  accessLog = statePath('access.log', join(APP_DIR, 'access.log'));
  try {
    mkdirSync(dirname(accessLog), { recursive: true });
  } catch {
    // Same as a failed append: logging must not stop the server.
  }

  let auth: AuthState | null;
  try {
    auth = loadAuth();
  } catch (e) {
    console.error(`\n  拒絕啟動：${e instanceof Error ? e.message : String(e)}\n`); // i18n-ignore: terminal output
    process.exit(1);
  }
  // Refusing here is the whole point of rule 2: reaching this app from another
  // machine has to be a decision, and a decision that comes with a lock.
  if (!isLoopback(host) && !auth) {
    // i18n-ignore-next-line: terminal output
    console.error(`
  拒絕啟動：HOST=${host} 會讓同網段的任何人看到（而且改得動）整本帳，而現在沒有通行碼。

  設一組再開：
      npm run passcode        （存成 scrypt 雜湊在 ${passcodeFile()}）
      HOST=0.0.0.0 npm start

  只在這台機器上看，不用通行碼：
      npm start
`);
    process.exit(1);
  }

  // Open the ledger once before listening: a pending schema migration runs here
  // (backup first), and a refused one stops the server with the reason instead
  // of failing on every request.
  try {
    open().close();
  } catch (e) {
    // i18n-ignore-next-line: terminal output
    console.error(`\n  拒絕啟動：${e instanceof Error ? e.message.replace(/\n/g, '\n  ') : String(e)}\n`);
    process.exit(1);
  }

  const policy: HostPolicy = hostPolicy(host);
  // A stray rejection must be logged, not take the server down (Node's default
  // for an unhandled rejection is to exit).
  process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));

  // Every request runs in the ledger's UI language (meta.ui_locale, read once
  // per change of the file): pages, engine messages and redirects' error text.
  const server = createServer((req, res) => withLocale(ledgerLocaleAt(APP_DB), () => {
    setSecurityHeaders(res);
    const url = new URL(req.url ?? '/', 'http://localhost');

    // Before anything else, including the login page: a request for a Host we do
    // not answer to is DNS rebinding or a misconfigured proxy (see security.ts).
    if (!hostAllowed(policy, req.headers.host)) {
      logAccess(`${new Date().toISOString()} ${peer(req)} ${req.method} ${url.pathname} -> 拒絕 Host ${req.headers.host ?? '(none)'}`); // i18n-ignore: access log
      res.writeHead(421, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('misdirected request: unknown Host. Add it to FENHAO_ALLOWED_HOSTS if it is yours.\n');
      return;
    }
    // MCP clients are not browsers: /mcp authenticates by bearer token, never by
    // the session cookie, and refuses browser cross-site markers on every method
    // (mcp/http.ts). It is answered before the passcode check for that reason.
    if (url.pathname === MCP_PATH) {
      const ip = peer(req);
      handleMcp(req, res, {
        policy,
        ip,
        log: (outcome) => logAccess(`${new Date().toISOString()} ${ip} ${req.method} ${MCP_PATH} ${outcome}`),
      }).catch((e) => failed(req, res, e));
      return;
    }
    if (!sameOrigin(req, policy)) {
      logAccess(`${new Date().toISOString()} ${peer(req)} ${req.method} ${url.pathname} -> 拒絕跨站請求`); // i18n-ignore: access log
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      res.end('cross-site request refused\n', () => req.destroy());
      return;
    }

    // Manifest, icons, service worker, offline page: static, nothing of the
    // ledger's, and fetched by the browser without the session cookie.
    if (servePwa(req.method, url.pathname, res)) return;
    // The page script and stylesheets (assets.ts): static, and the login page needs one.
    if (serveAsset(req, url.pathname, url.searchParams, res)) return;

    if (auth) {
      if (url.pathname === '/login' && req.method === 'POST') {
        handleLogin(req, res, auth).catch((e) => failed(req, res, e));
        return;
      }
      if (url.pathname === '/logout') {
        res.writeHead(303, { location: '/', 'set-cookie': clearCookie(viaHttps(req)) });
        res.end();
        return;
      }
      if (!cookieValid(req.headers.cookie, auth)) {
        logAccess(`${new Date().toISOString()} ${peer(req)} ${req.method} ${url.pathname} -> 需要通行碼`); // i18n-ignore: access log
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(loginPage());
        return;
      }
    }

    if (req.method === 'POST') {
      logAccess(`${new Date().toISOString()} ${peer(req)} POST ${url.pathname}`);
      if (url.pathname === '/settings/passcode' || url.pathname === '/settings/logout-all') {
        if (!auth) return redirect(res, `/settings?pcerror=${encodeURIComponent(t('沒有設通行碼：先用 npm run passcode 設一組'))}#security`);
        handleSessionPost(req, res, url.pathname, auth).catch((e) => failed(req, res, e));
        return;
      }
      if (url.pathname === '/import/csv/upload') {
        handleUpload(req, res).catch((e) => failed(req, res, e));
        return;
      }
      if (url.pathname === '/import/statement/upload') {
        handleStatementUpload(req, res).catch((e) => failed(req, res, e));
        return;
      }
      if (url.pathname === '/import/tdcc/upload') {
        handleTdccUpload(req, res).catch((e) => failed(req, res, e));
        return;
      }
      if (url.pathname === '/import/sinopac/upload') {
        handleSinopacUpload(req, res).catch((e) => failed(req, res, e));
        return;
      }
      if (url.pathname === '/import/book/upload') {
        handleBookUpload(req, res).catch((e) => failed(req, res, e));
        return;
      }
      handlePost(req, res, url.pathname).catch((e) => failed(req, res, e));
      return;
    }

    const download = DOWNLOADS[url.pathname as keyof typeof DOWNLOADS];
    if (download && req.method === 'GET') {
      let db: ReturnType<typeof open> | undefined;
      try {
        db = open();
        const body =
          download.format === 'json'
            ? JSON.stringify(exportJson(db)) + '\n'
            : download.format === 'csv'
              ? exportTransactionsCsv(db)
              : exportBeancount(db);
        const name = `fenhao-${new Date().toISOString().slice(0, 10)}${download.format === 'csv' ? '-transactions' : ''}.${download.ext}`;
        res.writeHead(200, {
          'content-type': download.type,
          'content-disposition': `attachment; filename="${name}"`,
          'cache-control': 'no-store',
        });
        res.end(body);
        logAccess(`${new Date().toISOString()} ${peer(req)} GET ${url.pathname} (download)`);
      } catch (e) {
        failed(req, res, e);
      } finally {
        db?.close();
      }
      return;
    }

    const route = ROUTES[url.pathname];

    if (!route) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        page({
          title: N_('找不到'),
          path: url.pathname,
          body: `<h1>${t('找不到這一頁')}</h1><p class="sub">${t('試試')} ${NAV.map((n) => `<a href="${n.href}">${t(n.label)}</a>`).join(' · ')}</p>`,
        }),
      );
      return;
    }

    const started = Date.now();
    let db: ReturnType<typeof open> | undefined;
    try {
      db = open();
      const body = route.render(db, url.searchParams);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(
        page({
          title: route.title,
          path: url.pathname,
          body,
          // Keeps the header box filled in on a results page, so refining a search
          // does not mean retyping it.
          q: url.pathname === '/search' ? (url.searchParams.get('q') ?? '') : '',
          asOf: lastRefreshLabel(),
          banner: jobBanner(),
          polling: jobState().running,
          due: duePosts(db, { lookaheadDays: DUE_LOOKAHEAD_DAYS }).length,
        }),
      );
      logAccess(
        `${new Date().toISOString()} ${peer(req)} ${req.method} ${url.pathname}${url.search} ${Date.now() - started}ms`,
      );
    } catch (e) {
      // The stack goes to the server log only: it carries absolute paths (and with
      // them the user name), which a page reachable from the network must not.
      console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
      res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        page({
          title: N_('錯誤'),
          path: url.pathname,
          body: `<h1>${t('這一頁出錯了')}</h1><p class="sub">${t('詳細的錯誤訊息記在伺服器的輸出裡（{at}）。', { at: new Date().toISOString() })}</p>`,
        }),
      );
    } finally {
      db?.close();
    }
  }));

  server.listen(port, host, () => {
    // The port actually bound: with PORT=0 the system picks a free one, and the
    // banner is how a caller (the static exporter) learns which.
    const bound = (server.address() as AddressInfo).port;
    // Terminal output, in the ledger's language (no request is running yet).
    withLocale(ledgerLocaleAt(APP_DB), () => {
      console.log(`\n  ${t('Fenhao 分毫')}`);
      console.log(`    ${pad6(t('本機'))} http://localhost:${bound}`);
      if (isLoopback(host)) {
        // Say what is NOT reachable, not just what is. The old banner always
        // printed a LAN address, which read as an invitation and hid the fact that
        // it was also an announcement to everyone else on that network.
        // Not under `npm run try` (FENHAO_TRY): run from the caller's shell, the
        // command would open their own ledger instead of the temporary demo.
        if (!process.env.FENHAO_TRY) console.log(`    ${t('只有這台機器連得到。要給手機用：HOST=0.0.0.0 npm start')}`);
      } else {
        const lan = Object.values(networkInterfaces())
          .flat()
          .filter((n): n is NonNullable<typeof n> => !!n && n.family === 'IPv4' && !n.internal)
          .map((n) => n.address);
        for (const ip of lan) console.log(`    ${pad6(t('手機'))} http://${ip}:${bound}`);
        console.log(`    ⚠  ${t('同網段的人也連得到，需要通行碼。存取紀錄在 {log}', { log: accessLog })}`);
      }
      console.log(
        auth
          ? `    🔒 ${t('已設通行碼')}${auth.record.weak ? t('（少於 8 個字，建議換一組：npm run passcode）') : ''}`
          : `    🔓 ${t('未設通行碼（只有本機，所以不需要）')}`,
      );
      console.log('');
    });
  });
}

start();
