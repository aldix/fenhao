/**
 * Full export, so leaving is always possible.
 *
 *   json       every table needed to rebuild the ledger, plus the seed files,
 *              versioned (`format`, `formatVersion`, `schemaVersion`) and
 *              restorable with `importJson` (`npm run import-json`).
 *   csv        one row per transaction split, for a spreadsheet.
 *   beancount  accounts, transactions with postings in their native currency,
 *              investment lots at cost, prices -- a plain-text ledger another
 *              tool can check.
 *
 * Every number is written from the stored integers and decimal strings through
 * decimal.ts; nothing passes through a float.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { DB } from './db.js';
import { type Migration, MIGRATIONS, SCHEMA_VERSION, latestVersion, migrate, userVersion } from './migrations.js';
import * as D from './decimal.js';
import { seedPension } from './pension.js';
import { baseCurrency, DEFAULT_BASE } from './base-currency.js';
import { setMeta } from './db.js';
import { ledgerHome } from './paths.js';
import { listSep, t } from './i18n/index.js';
import { ledgerToday } from './today.js';

export const EXPORT_FORMAT = 'fenhao-ledger';
export const EXPORT_FORMAT_VERSION = 1;

/**
 * Left out of the JSON export: caches that a refresh rebuilds from public
 * sources (the TWSE/TPEx directory) and the log of fetch attempts. Neither
 * holds anything of the user's.
 *
 * Also the agent tables (mcp/): a restored copy must not accept the old
 * instance's MCP tokens, and pending drafts and the tool-call log describe a
 * session, not the ledger. The entries agents wrote are ordinary transactions
 * and their batches are in `import_batches`, which is exported.
 */
export const EXCLUDED_TABLES = new Set(['tw_listings', 'quote_runs', 'agent_tokens', 'agent_drafts', 'agent_calls']);

export interface LedgerDump {
  format: typeof EXPORT_FORMAT;
  formatVersion: number;
  schemaVersion: number;
  exportedAt: string;
  baseCurrency: string;
  /** Column names per table, in the order the rows use them. */
  schema: Record<string, string[]>;
  /** Rows as arrays (compact), in `schema` column order. */
  tables: Record<string, unknown[][]>;
  /** `$LEDGER_HOME/seed/*.json`, parsed. Several modules read these at run time. */
  seedFiles: Record<string, unknown>;
}

function tableNames(db: DB): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((t) => t.name);
}

function columns(db: DB, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all() as Array<{ name: string }>).map((c) => c.name);
}

function seedDir(): string {
  return join(ledgerHome(), 'seed');
}

function dumpTables(db: DB): Pick<LedgerDump, 'schema' | 'tables'> {
  const schema: Record<string, string[]> = {};
  const tables: Record<string, unknown[][]> = {};
  db.transaction(() => {
    for (const t of tableNames(db)) {
      if (EXCLUDED_TABLES.has(t)) continue;
      const cols = columns(db, t);
      schema[t] = cols;
      const q = cols.map((c) => `"${c}"`).join(', ');
      // rowid order where there is one, so two exports of the same ledger are byte-identical.
      const order = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(t) as { sql: string }).sql.includes('WITHOUT ROWID')
        ? ''
        : ' ORDER BY rowid';
      tables[t] = db.prepare(`SELECT ${q} FROM "${t}"${order}`).raw().all() as unknown[][];
    }
  })();
  return { schema, tables };
}

export function exportJson(db: DB): LedgerDump {
  const { schema, tables } = dumpTables(db);
  const seedFiles: Record<string, unknown> = {};
  if (existsSync(seedDir()))
    for (const f of readdirSync(seedDir()).sort())
      if (f.endsWith('.json')) seedFiles[f.replace(/\.json$/, '')] = JSON.parse(readFileSync(join(seedDir(), f), 'utf8'));
  return {
    format: EXPORT_FORMAT,
    formatVersion: EXPORT_FORMAT_VERSION,
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    baseCurrency: baseCurrency(db),
    schema,
    tables,
    seedFiles,
  };
}

export interface RestoreResult {
  tables: number;
  rows: number;
  seedWritten: string[];
  seedKept: string[];
  skippedTables: string[];
  droppedColumns: string[];
  /** The dump's schema version when it was older and went through the migrations. */
  migratedFrom?: number;
}

/**
 * Write a dump's tables into `db`, replacing what is there (the reference rows
 * `init` creates). Rows go in with foreign keys off -- tables refer to each
 * other in cycles -- and `foreign_key_check` must come back empty before the
 * transaction commits.
 */
function loadTables(db: DB, dump: Pick<LedgerDump, 'schema' | 'tables'>, result: RestoreResult): void {
  const present = new Set(tableNames(db));
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      for (const [t, rows] of Object.entries(dump.tables)) {
        if (!present.has(t)) {
          result.skippedTables.push(t);
          continue;
        }
        const have = new Set(columns(db, t));
        const cols = dump.schema[t] ?? [];
        const keep = cols.map((c, i) => [c, i] as const).filter(([c]) => have.has(c));
        for (const c of cols) if (!have.has(c)) result.droppedColumns.push(`${t}.${c}`);
        db.prepare(`DELETE FROM "${t}"`).run();
        if (!rows.length) continue;
        const ins = db.prepare(
          `INSERT INTO "${t}" (${keep.map(([c]) => `"${c}"`).join(', ')}) VALUES (${keep.map(() => '?').join(', ')})`,
        );
        for (const r of rows) ins.run(...keep.map(([, i]) => r[i] as never));
        result.tables++;
        result.rows += rows.length;
      }
      const broken = db.prepare('PRAGMA foreign_key_check').all() as Array<{ table: string; rowid: number; parent: string }>;
      if (broken.length)
        throw new Error(
          t('還原後有 {n} 筆外鍵指向不存在的資料，已整批取消：', { n: broken.length }) +
            broken.slice(0, 5).map((b) => `${b.table}#${b.rowid} → ${b.parent}`).join(listSep()),
        );
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

/**
 * Load a JSON export into an empty ledger.
 *
 * Refuses a database that already has accounts or transactions: a restore
 * merged into a live ledger would have no defined meaning. Reference rows that
 * `init` creates (currencies, asset classes, the starter categories) are
 * replaced by the export's. Rows go in with foreign keys off -- tables refer to
 * each other in cycles -- and `foreign_key_check` must come back empty before
 * the transaction commits.
 *
 * Seed files are written to `$LEDGER_HOME/seed/` when absent; an existing file
 * is never overwritten (it is reported instead).
 */
export function importJson(
  db: DB,
  dump: LedgerDump,
  opts: { writeSeeds?: boolean; /** Tests only. */ migrations?: readonly Migration[] } = {},
): RestoreResult {
  const latest = latestVersion(opts.migrations ?? MIGRATIONS);
  if (dump?.format !== EXPORT_FORMAT) throw new Error(t('不是分毫的 JSON 匯出檔（format 不符）'));
  if (dump.formatVersion > EXPORT_FORMAT_VERSION)
    throw new Error(t('匯出格式版本 {v} 比這個版本認得的 {known} 新，請先更新分毫', { v: dump.formatVersion, known: EXPORT_FORMAT_VERSION }));
  if (!Number.isInteger(dump.schemaVersion) || dump.schemaVersion < 1)
    throw new Error(t('匯出檔的資料表版本 {v} 不對', { v: String(dump.schemaVersion) }));
  if (dump.schemaVersion > latest)
    throw new Error(t('匯出的資料表版本 {v} 比這個版本的 {latest} 新，請先更新分毫', { v: dump.schemaVersion, latest }));
  if (userVersion(db) !== latest) throw new Error(t('目標帳本的資料表是第 {v} 版，不是第 {latest} 版', { v: userVersion(db), latest }));
  const busy = db.prepare('SELECT (SELECT COUNT(*) FROM accounts) + (SELECT COUNT(*) FROM transactions) AS n').get() as { n: number };
  if (busy.n) throw new Error(t('目標帳本已經有帳戶或交易；還原只能寫進空的帳本（換一個 LEDGER_HOME 或 LEDGER_DB）'));

  const result: RestoreResult = { tables: 0, rows: 0, seedWritten: [], seedKept: [], skippedTables: [], droppedColumns: [] };
  if (dump.schemaVersion < latest) {
    // An older dump is rebuilt at its own schema version in memory and taken
    // through the same migrations a ledger file would go through, so a
    // migration that converts data converts restored data too.
    const mem = new Database(':memory:');
    try {
      mem.pragma('foreign_keys = ON');
      migrate(mem, { migrations: opts.migrations, target: dump.schemaVersion });
      loadTables(mem, dump, result);
      migrate(mem, { migrations: opts.migrations });
      result.migratedFrom = dump.schemaVersion;
      dump = { ...dump, schemaVersion: latest, ...dumpTables(mem) };
    } finally {
      mem.close();
    }
  }
  result.tables = 0;
  result.rows = 0;
  loadTables(db, dump, result);
  // The base currency lives in `meta`, which the dump carries; a dump from
  // before the setting has only the header (always TWD then).
  const dumpBase = dump.baseCurrency || DEFAULT_BASE;
  if (baseCurrency(db) !== dumpBase) setMeta(db, 'base_currency', dumpBase);
  if (opts.writeSeeds !== false) {
    for (const [name, content] of Object.entries(dump.seedFiles ?? {})) {
      if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
      const p = join(seedDir(), `${name}.json`);
      if (existsSync(p)) {
        result.seedKept.push(name);
        continue;
      }
      mkdirSync(seedDir(), { recursive: true });
      writeFileSync(p, JSON.stringify(content, null, 2) + '\n');
      result.seedWritten.push(name);
    }
  }
  // Dumps from before schema 2 carry pension statements only as a seed file;
  // the table they now live in is filled from it, as migration 2 does for a ledger.
  if ((db.prepare('SELECT COUNT(*) AS n FROM pension_statements').get() as { n: number }).n === 0) seedPension(db);
  return result;
}

// ---------------------------------------------------------------------------
// CSV

const amount = (minor: number | null | undefined): string => (minor === null || minor === undefined ? '' : D.toString(D.fromMinor(minor), 2));

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_COLUMNS = [
  'id', 'date', 'type', 'account', 'account_currency', 'amount', 'to_account', 'to_currency', 'transfer_amount',
  'payee', 'category', 'split_amount', 'split_comment', 'comment', 'security', 'trade_type', 'quantity', 'price',
  'commission', 'state', 'origin', 'from_bill', 'pair_id', 'import_batch',
] as const;

/**
 * Transactions, one row per split (a row without splits appears once with an
 * empty category). Recurring templates are not entries and are left out.
 * Amounts follow the ledger's sign convention: expense negative, income
 * positive, a transfer positive leaving `account`. Starts with a UTF-8 BOM so
 * spreadsheet programs read the Chinese names correctly.
 */
export function exportTransactionsCsv(db: DB): string {
  const rows = db
    .prepare(
      `SELECT t.id, t.date, t.type, a.name AS account, a.currency AS account_currency, t.amount,
              b.name AS to_account, b.currency AS to_currency, t.transfer_amount, p.name AS payee,
              c.full_name AS category, s.amount AS split_amount, s.comment AS split_comment, t.comment,
              sec.name AS security, tr.type AS trade_type, tr.quantity, tr.price, tr.commission,
              t.state, t.origin, t.from_bill, t.pair_id, t.import_batch
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN accounts b ON b.id = t.to_account_id
         LEFT JOIN payees p ON p.id = t.payee_id
         LEFT JOIN transaction_splits s ON s.transaction_id = t.id
         LEFT JOIN categories c ON c.id = s.category_id
         LEFT JOIN trades tr ON tr.transaction_id = t.id
         LEFT JOIN securities sec ON sec.id = tr.security_id
        WHERE t.bill_id IS NULL
        ORDER BY t.date, t.id, s.id`,
    )
    .all() as Array<Record<string, unknown>>;
  const out = [CSV_COLUMNS.join(',')];
  for (const r of rows) {
    const v: Record<string, unknown> = {
      ...r,
      amount: amount(r.amount as number),
      transfer_amount: amount(r.transfer_amount as number | null),
      split_amount: amount(r.split_amount as number | null),
    };
    out.push(CSV_COLUMNS.map((c) => csvCell(v[c])).join(','));
  }
  return '\uFEFF' + out.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------------
// Beancount

const ROOT_OF_CLASS: Record<string, string> = {
  cash: 'Cash', equity: 'Equity', fund: 'Funds', bond: 'Bonds', structured: 'Structured', insurance: 'Insurance',
  pension: 'Pension', rosca: 'Rosca', real_estate: 'Real-Estate', other: 'Other', credit: 'Credit-Cards', loan: 'Loans',
};

/**
 * One account-name component. Beancount takes letters (any script), digits and
 * `-`, but a component must START with an upper-case letter or a digit -- CJK
 * characters have no case, so `現金` is rejected (checked against bean-check 3.2)
 * and becomes `X-現金`. Everything else becomes `-`.
 */
export function beanComponent(raw: string): string {
  let s = raw
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!s) return 'X';
  const c = s[0]!;
  if (/[a-z]/.test(c)) s = c.toUpperCase() + s.slice(1);
  else if (!/^[\p{Lu}\p{Nd}]/u.test(s)) s = 'X-' + s;
  return s;
}

/** A commodity symbol: upper-case, 2-24 chars, letter first, letter or digit last. */
export function beanCommodity(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[^A-Z0-9'._-]/g, '');
  const t = /^[A-Z]/.test(s) ? s : s ? `S${s}` : '';
  const u = t.replace(/[^A-Z0-9]+$/, '').slice(0, 24).replace(/[^A-Z0-9]+$/, '');
  return /^[A-Z][A-Z0-9'._-]{0,22}[A-Z0-9]$/.test(u) ? u : null;
}

const quote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`;

/** A decimal without trailing zeros (but at least the given dp). */
function num(d: D.Dec, minDp = 0): string {
  let s = D.toString(d);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (minDp) {
    const [i, f = ''] = s.split('.');
    s = `${i}.${f.padEnd(minDp, '0')}`;
  }
  return s;
}
const money = (minor: number | bigint) => num(D.fromMinor(minor), 2);

interface Posting {
  account: string;
  /** e.g. "-12.50 TWD" or "10 SEC {{100.00 TWD}}"; empty for an elided amount. */
  amount: string;
}

/**
 * The whole ledger as Beancount (v2/v3 syntax).
 *
 * - Assets/Liabilities from the account's asset class (`Assets:Cash:Bank-A`),
 *   the original name kept as `name:` metadata. Categories become
 *   `Expenses:...` or `Income:...` by the sign they are mostly used with.
 * - Every transaction in its own currency; a cross-currency transfer carries
 *   the received amount as a total price (`@@`), which is the rate the ledger
 *   implies.
 * - Buys are lots at total cost (`{{...}}`) net of commission, which is booked
 *   to an expense; sells reduce lots (`{}`, FIFO booking) at the trade price,
 *   with the gain on an elided `Income:Investing:Capital-Gains` posting. Shares
 *   added without payment have cost 0, as the ledger defines them.
 * - Opening balances from `initial_balance`; a `balance` assertion per account
 *   and currency the day after the last entry, computed the same way the app
 *   computes balances.
 * - Security prices and FX rates as `price` directives.
 *
 * Not represented, because they are not ledger entries: property valuations,
 * loan schedules, policy and pension marks, bond marks. They are in the JSON
 * export. Booking is FIFO: the app reports average cost, so realised gains per
 * sale can differ between the two; the totals of cash and units do not.
 */
export function exportBeancount(db: DB): string {
  const BASE = baseCurrency(db);
  const out: string[] = [];
  const firstDate =
    (db.prepare('SELECT MIN(date) AS d FROM transactions WHERE bill_id IS NULL').get() as { d: string | null }).d ??
    ledgerToday();
  const lastDate =
    (db.prepare('SELECT MAX(date) AS d FROM transactions WHERE bill_id IS NULL').get() as { d: string | null }).d ?? firstDate;
  const dayAfter = new Date(Date.parse(lastDate) + 86400_000).toISOString().slice(0, 10);

  out.push(
    '; Fenhao (分毫) ledger export -- Beancount syntax.', // i18n-ignore
    `; Exported ${new Date().toISOString()}. Base currency ${BASE}.`,
    '; Property, loan schedules, policy/pension/bond marks are valuations, not entries;',
    '; they are in the JSON export (npm run export -- --format json).',
    '',
    `option "title" "Fenhao ledger"`,
    `option "operating_currency" "${BASE}"`,
    `option "booking_method" "FIFO"`,
    '',
  );

  // --- names --------------------------------------------------------------
  const used = new Set<string>();
  const unique = (name: string, id: number | string) => {
    let n = name;
    if (used.has(n)) n = `${name}-${id}`;
    used.add(n);
    return n;
  };

  const kindOf = new Map(
    (db.prepare('SELECT code, kind FROM asset_classes').all() as Array<{ code: string; kind: string }>).map((c) => [c.code, c.kind]),
  );
  const accounts = db
    .prepare('SELECT id, name, currency, asset_class, initial_balance, is_closed FROM accounts ORDER BY id')
    .all() as Array<{ id: number; name: string; currency: string; asset_class: string; initial_balance: number; is_closed: number }>;
  const acctName = new Map<number, string>();
  for (const a of accounts) {
    const root = kindOf.get(a.asset_class) === 'liability' ? 'Liabilities' : 'Assets';
    acctName.set(a.id, unique(`${root}:${ROOT_OF_CLASS[a.asset_class] ?? beanComponent(a.asset_class)}:${beanComponent(a.name)}`, a.id));
  }
  const acct = new Map(accounts.map((a) => [a.id, a]));

  const SPECIAL = {
    opening: 'Equity:Opening-Balances',
    uncatExpense: 'Expenses:Uncategorized',
    uncatIncome: 'Income:Uncategorized',
    commissions: 'Expenses:Investing:Commissions',
    gains: 'Income:Investing:Capital-Gains',
    shares: 'Equity:Share-Adjustments',
    transferDiff: 'Expenses:Transfer-Differences',
  };
  for (const s of Object.values(SPECIAL)) used.add(s);

  // Categories: root by the sign they are mostly booked with.
  const cats = db
    .prepare(
      `SELECT c.id, c.full_name,
              COALESCE(SUM(CASE WHEN s.amount > 0 THEN 1 ELSE 0 END), 0) AS pos,
              COALESCE(SUM(CASE WHEN s.amount < 0 THEN 1 ELSE 0 END), 0) AS neg
         FROM categories c LEFT JOIN transaction_splits s ON s.category_id = c.id
        GROUP BY c.id ORDER BY c.id`,
    )
    .all() as Array<{ id: number; full_name: string; pos: number; neg: number }>;
  const catName = new Map<number, string>();
  for (const c of cats) {
    const root = c.pos > c.neg ? 'Income' : 'Expenses';
    catName.set(c.id, unique(`${root}:${c.full_name.split(':').map(beanComponent).join(':')}`, `c${c.id}`));
  }
  const catFull = new Map(cats.map((c) => [c.id, c.full_name]));

  // Commodities.
  const currencies = new Set<string>([BASE]);
  for (const a of accounts) currencies.add(a.currency);
  const securities = db
    .prepare('SELECT id, name, currency, quote_symbol, legacy_symbol FROM securities ORDER BY id')
    .all() as Array<{ id: number; name: string; currency: string; quote_symbol: string | null; legacy_symbol: string | null }>;
  const symbol = new Map<number, string>();
  const takenSym = new Set<string>(currencies);
  for (const c of db.prepare('SELECT code FROM currencies').all() as Array<{ code: string }>) takenSym.add(c.code);
  for (const s of securities) {
    let sym = beanCommodity(s.quote_symbol ?? s.legacy_symbol ?? '') ?? `SEC${s.id}`;
    if (takenSym.has(sym)) sym = beanCommodity(`${sym}-${s.id}`) ?? `SEC${s.id}`;
    takenSym.add(sym);
    symbol.set(s.id, sym);
  }

  // --- transactions -------------------------------------------------------
  const txs = db
    .prepare(
      `SELECT t.id, t.date, t.type, t.amount, t.transfer_amount, t.comment, t.account_id, t.to_account_id,
              p.name AS payee, tr.type AS trade, tr.security_id, tr.quantity, tr.price, tr.commission
         FROM transactions t
         LEFT JOIN payees p ON p.id = t.payee_id
         LEFT JOIN trades tr ON tr.transaction_id = t.id
        WHERE t.bill_id IS NULL
        ORDER BY t.date, t.id`,
    )
    .all() as Array<{
    id: number;
    date: string;
    type: string;
    amount: number;
    transfer_amount: number | null;
    comment: string | null;
    account_id: number;
    to_account_id: number | null;
    payee: string | null;
    trade: string | null;
    security_id: number | null;
    quantity: string | null;
    price: string | null;
    commission: string | null;
  }>;
  const splits = new Map<number, Array<{ category_id: number | null; amount: number; comment: string | null }>>();
  for (const s of db.prepare('SELECT transaction_id, category_id, amount, comment FROM transaction_splits ORDER BY id').all() as Array<{
    transaction_id: number;
    category_id: number | null;
    amount: number;
    comment: string | null;
  }>) {
    const l = splits.get(s.transaction_id) ?? [];
    l.push(s);
    splits.set(s.transaction_id, l);
  }

  /** Accounts that appear in a posting, so unused categories are not opened. */
  const firstUse = new Map<string, string>();
  const touch = (a: string, date: string) => {
    const f = firstUse.get(a);
    if (!f || date < f) firstUse.set(a, date);
  };
  const withLots = new Set<number>();
  /** Running units per account and currency, for the balance assertions. */
  const balances = new Map<string, Map<string, bigint>>();
  const addBal = (account: string, currency: string, minor: bigint) => {
    const m = balances.get(account) ?? new Map<string, bigint>();
    m.set(currency, (m.get(currency) ?? 0n) + minor);
    balances.set(account, m);
  };

  const body: string[] = [];
  const emit = (date: string, payee: string | null, narration: string, meta: Array<[string, string]>, postings: Posting[]) => {
    body.push(`${date} * ${payee ? `${quote(payee)} ` : ''}${quote(narration)}`);
    for (const [k, v] of meta) body.push(`  ${k}: ${v}`);
    for (const p of postings) {
      touch(p.account, date);
      body.push(p.amount ? `  ${p.account}  ${p.amount}` : `  ${p.account}`);
    }
    body.push('');
  };

  // Opening balances, on the first date anything happens (the account opens then too).
  for (const a of accounts) {
    if (!a.initial_balance) continue;
    const name = acctName.get(a.id)!;
    addBal(name, a.currency, BigInt(a.initial_balance));
    emit(firstDate, null, `Opening balance: ${a.name}`, [], [
      { account: name, amount: `${money(a.initial_balance)} ${a.currency}` },
      { account: SPECIAL.opening, amount: `${money(-a.initial_balance)} ${a.currency}` },
    ]);
  }

  for (const t of txs) {
    const a = acct.get(t.account_id);
    if (!a) continue;
    const from = acctName.get(t.account_id)!;
    const cur = a.currency;
    const meta: Array<[string, string]> = [['id', quote(String(t.id))]];
    const narration = t.comment ?? '';
    const postings: Posting[] = [];
    const tradeKind = t.trade && t.security_id !== null && symbol.has(t.security_id) ? t.trade : null;
    const qty = D.parse(t.quantity ?? '0');

    if (tradeKind && tradeKind !== 'dividend' && qty !== D.ZERO) {
      const sym = symbol.get(t.security_id!)!;
      withLots.add(t.account_id);
      const fee = D.toMinor(D.parse(t.commission ?? '0'));
      const cash = BigInt(t.amount);
      const absCash = cash < 0n ? -cash : cash;
      addBal(from, cur, cash);
      if (tradeKind === 'buy') {
        const useFee = fee > 0n && fee <= absCash;
        const cost = useFee ? absCash - fee : absCash;
        postings.push({ account: from, amount: `${num(qty)} ${sym} {{${money(cost)} ${cur}}}` });
        if (useFee) postings.push({ account: SPECIAL.commissions, amount: `${money(fee)} ${cur}` });
        postings.push({ account: from, amount: `${money(cash)} ${cur}` });
      } else if (tradeKind === 'sell') {
        const px = t.price ? D.parse(t.price) : D.ZERO;
        postings.push({ account: from, amount: `${num(-qty)} ${sym} {}${px > D.ZERO ? ` @ ${num(px)} ${cur}` : ''}` });
        postings.push({ account: from, amount: `${money(cash)} ${cur}` });
        if (fee > 0n) postings.push({ account: SPECIAL.commissions, amount: `${money(fee)} ${cur}` });
        postings.push({ account: SPECIAL.gains, amount: '' });
      } else if (tradeKind === 'add_shares') {
        postings.push({ account: from, amount: `${num(qty)} ${sym} {0 ${cur}}` });
        postings.push({ account: from, amount: `${money(cash)} ${cur}` });
        postings.push({ account: SPECIAL.shares, amount: `${money(-cash)} ${cur}` });
      } else {
        // remove_shares: the lots leave at their cost, which the elided posting absorbs.
        postings.push({ account: from, amount: `${num(-qty)} ${sym} {}` });
        if (cash !== 0n) postings.push({ account: from, amount: `${money(cash)} ${cur}` });
        postings.push({ account: SPECIAL.shares, amount: '' });
      }
      meta.push(['security', quote(securities.find((s) => s.id === t.security_id)?.name ?? sym)]);
      emit(t.date, t.payee, narration || tradeKind, meta, postings);
      continue;
    }

    if (tradeKind === 'dividend') meta.push(['security', quote(securities.find((s) => s.id === t.security_id)?.name ?? '')]);

    if (t.type === 'transfer') {
      const b = t.to_account_id !== null ? acct.get(t.to_account_id) : undefined;
      if (!b) {
        body.push(`; transaction ${t.id} skipped: transfer without a destination account`, '');
        continue;
      }
      const to = acctName.get(b.id)!;
      const out = BigInt(t.amount);
      const inn = BigInt(t.transfer_amount ?? t.amount);
      addBal(from, cur, -out);
      addBal(to, b.currency, inn);
      if (b.currency !== cur) {
        if ((out < 0n) === (inn < 0n)) {
          // The received amount as a total price: the rate the ledger implies.
          postings.push({ account: from, amount: `${money(-out)} ${cur} @@ ${money(inn < 0n ? -inn : inn)} ${b.currency}` });
          postings.push({ account: to, amount: `${money(inn)} ${b.currency}` });
        } else {
          // Both sides moving the same way cannot be one exchange; the
          // difference account takes both currencies (elided, one per currency).
          postings.push({ account: from, amount: `${money(-out)} ${cur}` });
          postings.push({ account: to, amount: `${money(inn)} ${b.currency}` });
          postings.push({ account: SPECIAL.transferDiff, amount: '' });
        }
      } else {
        postings.push({ account: from, amount: `${money(-out)} ${cur}` });
        postings.push({ account: to, amount: `${money(inn)} ${cur}` });
        if (inn !== out) postings.push({ account: SPECIAL.transferDiff, amount: `${money(out - inn)} ${cur}` });
      }
      emit(t.date, t.payee, narration, meta, postings);
      continue;
    }

    // Income or expense: the account against its categories.
    const amt = BigInt(t.amount);
    addBal(from, cur, amt);
    postings.push({ account: from, amount: `${money(amt)} ${cur}` });
    let rest = amt;
    for (const s of splits.get(t.id) ?? []) {
      const name = s.category_id !== null ? catName.get(s.category_id) : undefined;
      const target = name ?? (s.amount > 0 ? SPECIAL.uncatIncome : SPECIAL.uncatExpense);
      postings.push({ account: target, amount: `${money(-s.amount)} ${cur}` });
      rest -= BigInt(s.amount);
    }
    if (rest !== 0n || postings.length === 1)
      postings.push({ account: amt > 0n ? SPECIAL.uncatIncome : SPECIAL.uncatExpense, amount: `${money(-rest)} ${cur}` });
    emit(t.date, t.payee, narration, meta, postings);
  }

  // --- declarations -------------------------------------------------------
  const prices = db
    .prepare('SELECT security_id, date, price FROM security_prices ORDER BY security_id, date')
    .all() as Array<{ security_id: number; date: string; price: string }>;
  const fx = (
    db.prepare('SELECT date, base, quote, rate FROM fx_rates WHERE quote = ? ORDER BY base, date').all(BASE) as Array<{
      date: string;
      base: string;
      quote: string;
      rate: string;
    }>
  ).filter((r) => /^[A-Z]{3}$/.test(r.base));
  for (const r of fx) currencies.add(r.base);
  // Declarations date from the earliest thing that mentions them.
  const openDate = [firstDate, prices[0]?.date, fx.map((r) => r.date).sort()[0]]
    .filter((d): d is string => !!d)
    .sort()[0]!;
  out.push('; Commodities');
  for (const c of [...currencies].sort()) out.push(`${openDate} commodity ${c}`);
  for (const s of securities) {
    out.push(`${openDate} commodity ${symbol.get(s.id)}`, `  name: ${quote(s.name)}`, `  quote-currency: ${quote(s.currency)}`);
  }
  out.push('', '; Accounts');
  for (const a of accounts) {
    const name = acctName.get(a.id)!;
    // An account holding lots cannot be limited to its cash currency.
    out.push(`${openDate} open ${name}${withLots.has(a.id) ? '' : ` ${a.currency}`}`);
    out.push(`  name: ${quote(a.name)}`);
    if (a.is_closed) out.push('  closed: TRUE');
  }
  for (const c of cats) {
    const name = catName.get(c.id)!;
    const date = firstUse.get(name);
    if (!date) continue;
    out.push(`${openDate} open ${name}`, `  category: ${quote(catFull.get(c.id)!)}`);
  }
  for (const s of Object.values(SPECIAL)) if (firstUse.has(s)) out.push(`${openDate} open ${s}`);
  // Not push(...body): a spread passes every line as an argument, and a real
  // ledger's few hundred thousand lines overflow the call stack.
  out.push('', '; Transactions');
  for (const line of body) out.push(line);

  out.push('; Prices');
  for (const p of prices) {
    const sym = symbol.get(p.security_id);
    const sec = securities.find((s) => s.id === p.security_id);
    let v: D.Dec;
    try {
      v = D.parse(p.price);
    } catch {
      continue;
    }
    if (!sym || !sec || v <= D.ZERO) continue;
    out.push(`${p.date} price ${sym}  ${num(v)} ${sec.currency}`);
  }
  for (const r of fx) {
    const v = D.parse(r.rate);
    if (v > D.ZERO) out.push(`${r.date} price ${r.base}  ${num(v)} ${r.quote}`);
  }

  out.push('', `; Balances as computed by Fenhao, the day after the last entry`);
  for (const a of accounts) {
    const name = acctName.get(a.id)!;
    const m = balances.get(name);
    const currenciesHere = new Set<string>([a.currency, ...(m ? m.keys() : [])]);
    for (const c of [...currenciesHere].sort()) out.push(`${dayAfter} balance ${name}  ${money(m?.get(c) ?? 0n)} ${c}`);
  }
  return out.join('\n') + '\n';
}
