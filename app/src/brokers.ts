/**
 * SinoPac Securities (永豐金證券) daily trade reports → ledger rows.
 *
 * The report arrives as a password-protected PDF, the same layout every day.
 * Booked by hand, each one is: a buy (expense) or sell (income) with its trade
 * in the stock's own 股票_ account, a T+2 settlement transfer against the
 * settlement bank account configured in seed/brokers.json,
 * a new security and account when the stock is new, and a check that the
 * report's inventory matches the ledger. This does exactly that, after a preview.
 *
 * Amounts follow the shape of hand-entered sells and buys:
 *   buy   expense = 價金 + 手續費, trade.commission = 手續費
 *   sell  income  = 價金 − 手續費 − 交易稅, trade.commission = 手續費 + 交易稅
 * which is the report's own 預估收付 column, so the two can be checked.
 *
 * The password lives in $LEDGER_HOME/export/password and is passed to pdftotext
 * on its command line; it never reaches the page or the log.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { exportDir } from './paths.js';
import { pdfText } from './pdf.js';
import { loadSeed, nullable, object, str, type Spec } from './seedfile.js';
import { addEntry } from './entry.js';
import { saveSecurity } from './securities.js';
import { N_, t } from './i18n/index.js';

const REPORT = /^永豐金證券(\d{4})年(\d{1,2})月(\d{1,2})日當日成交回報\.pdf$/;

const BROKER_SEED: Spec<{ sinopac: { settlementAccount: string } | null }> = object({
  sinopac: nullable(object({ settlementAccount: str })),
});

/** Broker settings from `$LEDGER_HOME/seed/brokers.json`. */
export function loadBrokerSeed(): { sinopac: { settlementAccount: string } | null } {
  return loadSeed('brokers', BROKER_SEED, { sinopac: null });
}

/** The bank account SinoPac trades settle against (T+2), or null when not configured. */
export function sinopacSettlementAccount(): string | null {
  return loadBrokerSeed().sinopac?.settlementAccount ?? null;
}

const UNCONFIGURED = N_('交割帳戶（尚未在 seed/brokers.json 設定）');

export interface BrokerTrade {
  seq: number;
  date: string;
  orderNo: string;
  side: 'buy' | 'sell';
  code: string;
  name: string;
  quantity: string;
  price: string;
  /** The report's 預估收付: positive = pay, negative = receive. */
  net: string;
  fee: string;
  tax: string;
}

export interface BrokerReport {
  file: string;
  date: string;
  trades: BrokerTrade[];
  inventory: Array<{ code: string; name: string; quantity: string }>;
}

const num = (s: string) => s.replace(/,/g, '');

export function parseSinopacText(text: string, file = ''): BrokerReport {
  const lines = text.split('\n').map((l) => l.replace(/\s+$/, ''));
  const trades: BrokerTrade[] = [];
  const row =
    /^\s*(\d+)\s+(\d{8})\s+(\S+)\s+(?:(\S+)\s+)?(現買|現賣)\s+([\d,]+)\s+([\d.]+)\s+(-?[\d,]+)\s+(-?[\d,]+)\s+([\d,]+)\s+([\d,]+)/; // i18n-ignore: report text
  for (let i = 0; i < lines.length; i++) {
    const m = row.exec(lines[i]!);
    if (!m) continue;
    // Code in parentheses on the line below. The name is usually on the line
    // above, but a short one is printed inline on the trade line itself -- and
    // then the line above is the previous trade's code.
    const code = /\((\w+)\)/.exec(lines[i + 1] ?? '')?.[1] ?? '';
    const name = m[4] ?? (lines[i - 1] ?? '').trim();
    const d = m[2]!;
    trades.push({
      seq: Number(m[1]),
      date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
      orderNo: m[3]!,
      side: m[5] === '現買' ? 'buy' : 'sell', // i18n-ignore: report text
      code,
      name,
      quantity: num(m[6]!),
      price: m[7]!.includes('.') ? m[7]!.replace(/0+$/, '').replace(/\.$/, '') : m[7]!,
      net: num(m[9]!),
      fee: num(m[10]!),
      tax: num(m[11]!),
    });
  }
  const inventory: BrokerReport['inventory'] = [];
  const at = lines.findIndex((l) => l.includes('庫存明細')); // i18n-ignore: report text
  if (at >= 0)
    for (const l of lines.slice(at + 1)) {
      const m = /^(\w{4,6})\s+(.+?)\s+([\d,]+)\s+[\d,]+\s+[\d,]+$/.exec(l.trim());
      if (m) inventory.push({ code: m[1]!, name: m[2]!.trim(), quantity: num(m[3]!) });
      else if (inventory.length && l.trim()) break;
    }
  const date = trades[0]?.date ?? '';
  return { file, date, trades, inventory };
}

export function readSinopacReport(file: string): BrokerReport {
  if (!REPORT.test(file)) throw new Error(t('不是永豐金證券成交回報的檔名'));
  const dir = exportDir();
  const path = join(dir, file);
  if (!existsSync(path)) throw new Error(t('{dir} 裡沒有 {file}', { dir, file }));
  return readReportAt(path, file);
}

function readReportAt(path: string, file: string): BrokerReport {
  const passwordFile = join(exportDir(), 'password');
  if (!existsSync(passwordFile)) throw new Error(t('{file} 不存在', { file: passwordFile }));
  const pw = readFileSync(passwordFile, 'utf8').replace(/[\r\n]/g, '');
  const text = pdfText(path, pw);
  const r = parseSinopacText(text, file);
  if (!r.trades.length) throw new Error(t('讀不到任何成交紀錄，格式可能改了'));
  return r;
}

/**
 * An uploaded trade report, saved into the export folder under the name the
 * list reads, and the name it got. The PDF is read first (from a temporary
 * file next to it, removed on any failure), so only a readable report is kept.
 * The name comes from the report's own trade date, so a download renamed
 * 「… (1).pdf」 or anything else still lands on the right day. A different
 * report already saved for that day is never overwritten.
 */
export function saveSinopacReport(bytes: Buffer): string {
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error(t('不是 PDF 檔'));
  const dir = exportDir();
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.upload-${randomBytes(8).toString('hex')}.pdf`);
  writeFileSync(temp, bytes, { mode: 0o600 });
  try {
    const { date } = readReportAt(temp, '');
    const [y, m, d] = date.split('-');
    const name =
      listSinopacReports().find((f) => f.date === date)?.file ?? `永豐金證券${y}年${Number(m)}月${Number(d)}日當日成交回報.pdf`; // i18n-ignore: broker file name
    const target = join(dir, name);
    if (existsSync(target)) {
      if (!readFileSync(target).equals(bytes)) throw new Error(t('匯出資料夾裡已經有另一份 {date} 的成交回報（{file}），沒有覆蓋', { date, file: name }));
      return name;
    }
    renameSync(temp, target);
    return name;
  } finally {
    rmSync(temp, { force: true });
  }
}

export function listSinopacReports(): Array<{ file: string; date: string }> {
  const dir = exportDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((f) => ({ f, m: REPORT.exec(f) }))
    .filter((x) => x.m)
    .map((x) => ({
      file: x.f,
      date: `${x.m![1]}-${x.m![2]!.padStart(2, '0')}-${x.m![3]!.padStart(2, '0')}`,
    }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

/** Two business days later. Weekends only -- Taiwan market holidays are not known here. */
export function tPlus2(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  let left = 2;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) left--;
  }
  return d.toISOString().slice(0, 10);
}

export interface PlannedTrade extends BrokerTrade {
  securityId: number | null;
  accountId: number | null;
  accountName: string;
  board: 'twse' | 'tpex' | null;
  listedName: string | null;
  /** Ledger amount, positive magnitude: the buy's cost or the sell's proceeds. */
  amount: D.Dec;
  commission: D.Dec;
  settlement: string;
  booked: boolean;
  warnings: string[];
}

export interface Plan {
  report: BrokerReport;
  trades: PlannedTrade[];
  bankId: number | null;
  /** After the unbooked trades are applied: report inventory vs ledger, by code. */
  inventory: Array<{ code: string; name: string; broker: string; ledger: string; ok: boolean }>;
}

/** Shares per security on `asOf`, all accounts together: buys and share credits in, sells and debits out. */
export function sharesBySecurity(db: DB, asOf: string): Map<number, D.Dec> {
  const out = new Map<number, D.Dec>();
  const sign: Record<string, number> = { buy: 1, add_shares: 1, sell: -1, remove_shares: -1 };
  for (const r of db
    .prepare(
      `SELECT tr.security_id AS sid, tr.type, tr.quantity FROM trades tr
         JOIN transactions t ON t.id = tr.transaction_id WHERE t.bill_id IS NULL AND t.date <= ?`,
    )
    .all(asOf) as Array<{ sid: number; type: string; quantity: string | null }>) {
    const s = sign[r.type];
    if (!s || !r.quantity) continue;
    const q = D.parse(r.quantity);
    out.set(r.sid, (out.get(r.sid) ?? D.ZERO) + (s > 0 ? q : -q));
  }
  return out;
}

export function planSinopac(db: DB, report: BrokerReport): Plan {
  const settlement = sinopacSettlementAccount();
  const bank = settlement
    ? (db.prepare('SELECT id FROM accounts WHERE name = ?').get(settlement) as { id: number } | undefined)
    : undefined;
  const secBy = db.prepare(
    "SELECT id, name FROM securities WHERE quote_symbol = ? AND quote_source IN ('twse', 'tpex') ORDER BY id LIMIT 1",
  );
  const holdBy = db.prepare(
    `SELECT t.account_id AS id, a.name FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
       JOIN accounts a ON a.id = t.account_id
      WHERE tr.security_id = ? AND tr.type IN ('buy', 'sell', 'add_shares', 'remove_shares') AND t.bill_id IS NULL
      ORDER BY t.date DESC LIMIT 1`,
  );
  const listing = db.prepare('SELECT board, name FROM tw_listings WHERE code = ? ORDER BY board LIMIT 1');
  const bookedQ = db.prepare(
    `SELECT 1 FROM transactions t JOIN trades tr ON tr.transaction_id = t.id
      WHERE t.account_id = ? AND t.date = ? AND tr.security_id = ? AND tr.type = ?
        AND CAST(tr.quantity AS REAL) = ? AND ABS(CAST(tr.price AS REAL) - ?) < 0.00001 LIMIT 1`,
  );
  // As of the report's date, so an old report checks against the book as it was then.
  const shares = sharesBySecurity(db, report.date);
  const pending = new Map<number, D.Dec>();

  const trades = report.trades.map((x): PlannedTrade => {
    const warnings: string[] = [];
    const sec = secBy.get(x.code) as { id: number; name: string } | undefined;
    const lst = listing.get(x.code) as { board: string; name: string } | undefined;
    const hold = sec ? (holdBy.get(sec.id) as { id: number; name: string } | undefined) : undefined;
    const listedName = lst?.name ?? null;
    const name = sec?.name ?? listedName ?? x.name;
    const gross = D.mul(D.parse(x.quantity), D.parse(x.price));
    const fee = D.parse(x.fee);
    const tax = D.parse(x.tax);
    const amount = x.side === 'buy' ? gross + fee : gross - fee - tax;
    const reported = D.parse(x.net);
    const reportedMag = reported < D.ZERO ? -reported : reported;
    if (D.format(amount, 0) !== D.format(reportedMag, 0))
      warnings.push(t('算出 {computed}，回報的預估收付是 {reported}', { computed: D.format(amount, 0), reported: D.format(reportedMag, 0) }));
    if (!sec && !lst) warnings.push(t('台股名錄查不到 {code}', { code: x.code }));
    const booked =
      !!(sec && hold) && !!bookedQ.get(hold.id, x.date, sec.id, x.side, Number(x.quantity), Number(x.price));
    if (sec && !booked) {
      const q = D.parse(x.quantity);
      pending.set(sec.id, (pending.get(sec.id) ?? D.ZERO) + (x.side === 'buy' ? q : -q));
      if (x.side === 'sell' && (shares.get(sec.id) ?? D.ZERO) < q) warnings.push(t('帳上股數不夠賣'));
    }
    return {
      ...x,
      name,
      securityId: sec?.id ?? null,
      accountId: hold?.id ?? null,
      accountName: hold?.name ?? `股票_${name}`, // i18n-ignore: the account naming convention of imported ledgers
      board: lst ? (lst.board === 'TWSE' ? 'twse' : 'tpex') : null,
      listedName,
      amount,
      commission: x.side === 'buy' ? fee : fee + tax,
      settlement: tPlus2(x.date),
      booked,
      warnings,
    };
  });

  // New securities are not in `shares` yet; count their buys directly.
  const newBuys = new Map<string, D.Dec>();
  for (const t of trades)
    if (!t.securityId && !t.booked)
      newBuys.set(t.code, (newBuys.get(t.code) ?? D.ZERO) + (t.side === 'buy' ? D.parse(t.quantity) : -D.parse(t.quantity)));

  const inventory = report.inventory.map((i) => {
    const sec = secBy.get(i.code) as { id: number } | undefined;
    const q = sec
      ? (shares.get(sec.id) ?? D.ZERO) + (pending.get(sec.id) ?? D.ZERO)
      : (newBuys.get(i.code) ?? D.ZERO);
    const ledger = D.toString(q, 0);
    return { code: i.code, name: i.name, broker: i.quantity, ledger, ok: ledger === i.quantity };
  });

  return { report, trades, bankId: bank?.id ?? null, inventory };
}

export interface ApplyResult {
  ok: boolean;
  written: number;
  created: string[];
  /** Securities created by this run, for a history backfill afterwards. */
  newSecurityIds?: number[];
  error?: string;
}

/** Writes every unbooked trade in the plan. Each trade and its settlement land together or not at all. */
export function applySinopac(db: DB, plan: Plan, settlementOverride: Map<number, string> = new Map()): ApplyResult {
  if (!plan.bankId)
    return { ok: false, written: 0, created: [], error: t('找不到 {account}', { account: sinopacSettlementAccount() ?? t(UNCONFIGURED) }) };
  const created: string[] = [];
  const newSecurityIds: number[] = [];
  let written = 0;
  try {
    db.transaction(() => {
      for (const x of plan.trades) {
        if (x.booked) continue;
        let sid = x.securityId;
        let aid = x.accountId;
        if (!sid) {
          if (!x.board) throw new Error(t('{code} 不在台股名錄，無法自動建立', { code: x.code }));
          const s = saveSecurity(db, {
            name: x.name,
            assetClass: 'equity',
            currency: 'TWD',
            quoteSource: x.board,
            quoteSymbol: x.code,
            note: t('{date} 首次買進（永豐金證券成交回報）', { date: x.date }),
            createAccount: true,
            accountName: `股票_${x.name}`, // i18n-ignore
          });
          if (!s.ok || !s.id || !s.accountId) throw new Error(t('建立 {name} 失敗：{error}', { name: x.name, error: s.error ?? '' }));
          sid = s.id;
          aid = s.accountId;
          created.push(`股票_${x.name}`); // i18n-ignore
          newSecurityIds.push(s.id);
        } else if (!aid) {
          const acc = db.prepare('SELECT id FROM accounts WHERE name = ?').get(x.accountName) as { id: number } | undefined;
          if (!acc) throw new Error(t('{name} 沒有持有帳戶', { name: x.name }));
          aid = acc.id;
        }
        const amount = D.toString(x.amount, 2);
        const e = addEntry(db, {
          date: x.date,
          type: x.side === 'buy' ? 'expense' : 'income',
          accountId: aid!,
          amount,
          comment: t('永豐金證券 成交回報'),
          trade: {
            tradeType: x.side,
            securityId: sid!,
            quantity: x.quantity,
            price: x.price,
            commission: D.toString(x.commission, 0),
          },
        });
        if (!e.ok) throw new Error(t('{name} 入帳失敗：{error}', { name: x.name, error: e.error ?? '' }));
        const md = x.date.slice(5).replace('-', '/');
        const settle = settlementOverride.get(x.seq) ?? x.settlement;
        const s =
          x.side === 'buy'
            ? addEntry(db, {
                date: settle,
                type: 'transfer',
                accountId: plan.bankId!,
                toAccountId: aid!,
                amount,
                transferAmount: amount,
                comment: t('{date} 買進交割（T+2）', { date: md }),
              })
            : addEntry(db, {
                date: settle,
                type: 'transfer',
                accountId: aid!,
                toAccountId: plan.bankId!,
                amount,
                transferAmount: amount,
                comment: t('{date} 賣出交割（T+2）', { date: md }),
              });
        if (!s.ok) throw new Error(t('{name} 交割入帳失敗：{error}', { name: x.name, error: s.error ?? '' }));
        written++;
      }
    })();
  } catch (e) {
    return { ok: false, written: 0, created: [], error: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, written, created, newSecurityIds };
}
