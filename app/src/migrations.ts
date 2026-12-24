/**
 * Versioned schema migrations.
 *
 * The schema version of a ledger is SQLite's `PRAGMA user_version`: an integer
 * in the database header, written in the same transaction as the migration it
 * records, so a migration and its version stamp commit or roll back together.
 * It was chosen over a `schema_migrations` table because a table would travel
 * with every JSON export and restore (export.ts dumps every table), and because
 * `sqlite3 ledger.sqlite 'PRAGMA user_version'` answers "which version is this
 * file" without the app.
 *
 * Rules (also in app/README.md, "Schema migrations"):
 *   - MIGRATIONS is append-only. Never edit or reorder a migration that has been
 *     committed; a ledger that already ran it will not run it again.
 *   - Versions are 1, 2, 3, ... with no gaps. SCHEMA_VERSION is the last one and
 *     is what JSON exports carry.
 *   - A migration's `up` runs inside one transaction together with the version
 *     stamp. Set `foreignKeysOff` for a table rebuild (SQLite cannot change
 *     `foreign_keys` inside a transaction); `foreign_key_check` must then come
 *     back empty before it commits.
 *   - Before any pending migration runs on a database that already has tables,
 *     the whole file is copied with `VACUUM INTO` to
 *     `<backups>/pre-migration-<version>-<timestamp>.sqlite`. If that copy
 *     fails, nothing is migrated and opening the ledger fails with the reason.
 *
 * Migration 1 is the schema as it stood when this file was introduced
 * (`migrations/001-baseline.sql`, frozen, plus the columns older databases got
 * by ALTER). Databases from before versioning have user_version 0; one that
 * already has every table, column and index of migration 1 is stamped 1 with
 * no change and no backup. An older one is backed up and brought up to it.
 */
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupDir, ledgerHome } from './paths.js';

type DB = Database.Database;

export interface Migration {
  version: number;
  /** One line, in English: what changes and why. */
  name: string;
  up: (db: DB) => void;
  /** For table rebuilds: run with foreign keys off, then require `foreign_key_check` to be empty. */
  foreignKeysOff?: boolean;
  /**
   * Only for migrations that predate versioning (migration 1): true when the
   * database already has this migration's shape, so it is stamped, not run.
   */
  alreadyApplied?: (db: DB) => boolean;
}

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Columns that pre-versioning databases received by an idempotent ALTER on
 * open, because `CREATE TABLE IF NOT EXISTS` is a no-op once the table exists.
 * Part of migration 1; frozen with it.
 */
const BASELINE_ADDED_COLUMNS: Array<[table: string, column: string, ddl: string]> = [
  ['loans', 'drawn_date', 'TEXT'],
  ['bond_terms', 'market_ytm', 'TEXT'],
  ['bond_terms', 'price_source', 'TEXT'],
  ['bond_terms', 'quote_url', 'TEXT'],
  ['bond_terms', 'coupon_stepped', 'INTEGER NOT NULL DEFAULT 0'],
  ['transactions', 'origin', "TEXT NOT NULL DEFAULT 'acemoney'"],
  ['accounts', 'origin', "TEXT NOT NULL DEFAULT 'acemoney'"],
  ['accounts', 'name_overridden', 'INTEGER NOT NULL DEFAULT 0'],
  ['accounts', 'class_overridden', 'INTEGER NOT NULL DEFAULT 0'],
  ['accounts', 'closed_overridden', 'INTEGER NOT NULL DEFAULT 0'],
  ['accounts', 'import_name', 'TEXT'],
  ['bills', 'origin', "TEXT NOT NULL DEFAULT 'acemoney'"],
  ['bills', 'currency', 'TEXT'],
  // Which holding a recurring distribution belongs to. Without it, posting a
  // fund's monthly payout wrote a bank income row that no rule could tie back
  // to the security -- counted in the total, missing from the holding.
  ['bills', 'security_id', 'INTEGER REFERENCES securities(id)'],
  ['transactions', 'adopted', 'INTEGER NOT NULL DEFAULT 0'],
  ['transactions', 'pair_id', 'INTEGER'],
  ['transactions', 'from_bill', 'INTEGER'],
  ['transactions', 'import_batch', 'INTEGER'],
  ['categories', 'hidden', 'INTEGER NOT NULL DEFAULT 0'],
  ['structured_products', 'accrual_series', 'TEXT'],
  ['structured_products', 'accrual_strike', 'TEXT'],
  ['structured_products', 'observation_start', 'TEXT'],
];

function baseline(db: DB): void {
  db.exec(readFileSync(join(here, 'migrations', '001-baseline.sql'), 'utf8'));
  for (const [table, column, ddl] of BASELINE_ADDED_COLUMNS)
    if (!columnsOf(db, table).has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'Baseline: the schema when versioned migrations were introduced',
    up: baseline,
    alreadyApplied: (db) => missingFromBaseline(db).length === 0,
  },
  {
    version: 2,
    name: 'Editable configuration: seed adoption, loan rate changes and grace, property loans, pension statements',
    up: configurationTables,
  },
  {
    version: 3,
    name: 'Agent access over MCP: bearer tokens, two-phase drafts and a tool-call log',
    up: (db) =>
      db.exec(`
        -- One row per token an MCP client (Claude Desktop, an IDE, a local LLM)
        -- connects with. Only the SHA-256 of the token is stored; the token itself
        -- is shown once when it is made. scope 'read' or 'write' (write includes read).
        CREATE TABLE agent_tokens (
            id           INTEGER PRIMARY KEY,
            label        TEXT NOT NULL,
            scope        TEXT NOT NULL CHECK (scope IN ('read', 'write')),
            token_hash   TEXT NOT NULL UNIQUE,
            hint         TEXT NOT NULL,
            created_at   TEXT NOT NULL,
            last_used_at TEXT,
            revoked_at   TEXT
        );

        -- A write an agent proposed and nobody has confirmed yet. Server-side, so
        -- the stdio and HTTP transports behave the same and a draft can only be
        -- confirmed by the principal that made it ('stdio' or 'token:<id>'),
        -- once, before it expires. payload is what confirm writes; preview is
        -- what the agent was shown.
        CREATE TABLE agent_drafts (
            id         TEXT PRIMARY KEY,
            principal  TEXT NOT NULL,
            kind       TEXT NOT NULL,
            payload    TEXT NOT NULL,
            preview    TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            closed_at  TEXT,
            outcome    TEXT
        );

        -- Every tool call, for the AI 代理 page: who, which tool, whether it
        -- worked. No arguments and no amounts.
        CREATE TABLE agent_calls (
            id        INTEGER PRIMARY KEY,
            at        TEXT NOT NULL,
            principal TEXT NOT NULL,
            label     TEXT NOT NULL,
            transport TEXT NOT NULL,
            tool      TEXT NOT NULL,
            status    TEXT NOT NULL
        );
        CREATE INDEX ix_agent_calls_at ON agent_calls(at);
      `),
  },
  {
    version: 4,
    name: 'Category roles instead of literal category names, and an explicit deposit-account flag',
    up: categoryRoles,
  },
  {
    version: 5,
    name: 'User balance assertions: an account balance on a date, checked by verify and the health page',
    up: (db) =>
      db.exec(`
        -- "On this date the bank said this account held this much." The balance
        -- is at the end of the day (entries dated that day included), in the
        -- account's own currency and the ledger's sign convention (a card owing
        -- money is negative), in minor units like every amount.
        CREATE TABLE balance_assertions (
            id          INTEGER PRIMARY KEY,
            account_id  INTEGER NOT NULL REFERENCES accounts(id),
            date        TEXT NOT NULL,
            balance     INTEGER NOT NULL,
            source      TEXT NOT NULL,
            note        TEXT,
            created_at  TEXT NOT NULL,
            UNIQUE (account_id, date)
        );
      `),
  },
  {
    version: 6,
    name: 'Loans link to their liability account by id, not by name',
    up: (db) =>
      db.exec(`
        -- legacy_account (the account's name) was the link, so renaming the
        -- liability account broke the 3-leg posting and the /loans links. The
        -- id is the link now; legacy_account stays as the seed file's key.
        -- Existing links: the account of that name, a loan-class one first.
        ALTER TABLE loans ADD COLUMN account_id INTEGER REFERENCES accounts(id);
        UPDATE loans SET account_id = (
            SELECT a.id FROM accounts a WHERE a.name = loans.legacy_account
             ORDER BY a.asset_class = 'loan' DESC, a.id LIMIT 1)
         WHERE legacy_account IS NOT NULL;
      `),
  },
  {
    version: 7,
    name: 'Manual prices keep their provenance: a note on security_prices',
    up: (db) =>
      db.exec(`
        -- A price typed in the app (or read from seed/manual-prices.json) for a
        -- holding no feed reaches -- unlisted shares, a fund priced only on its
        -- statement -- says where it came from (rule 9). Feed prices leave it
        -- NULL; source keeps naming the feed ('user' for a manual mark).
        -- Structured notes and manual prices are adopted per entity in
        -- seed_adopted ('structured' by account id, 'manual-prices' by
        -- security id), which needs no schema change.
        ALTER TABLE security_prices ADD COLUMN note TEXT;
      `),
  },
  {
    version: 8,
    name: 'Card statements: which ledger account each issuer and card number belongs to',
    up: (db) =>
      db.exec(`
        -- The statement importer (statement-import.ts) maps each card on a
        -- statement -- issuer and last four digits, as printed -- to a
        -- card account. Remembered once confirmed, so the next statement of
        -- that card goes to the same account without asking.
        CREATE TABLE card_statement_accounts (
            issuer      TEXT NOT NULL,
            card_last4  TEXT NOT NULL,
            account_id  INTEGER NOT NULL REFERENCES accounts(id),
            updated_at  TEXT NOT NULL,
            PRIMARY KEY (issuer, card_last4)
        );
      `),
  },
  {
    version: 9,
    name: 'Coupon postings: which coupon period each posted coupon settled',
    up: (db) =>
      db.exec(`
        -- A coupon posted from the 待入帳 list (coupons.ts postCoupon) names the
        -- period it settles. Matching the income's own date to the schedule
        -- within a few days cannot: a coupon credited two weeks late stayed on
        -- the list and could be posted again. transaction_id is the income row,
        -- deliberately without a foreign key: editing an entry deletes and
        -- re-inserts it under the same id, and a cascade would forget the
        -- period on every edit. A row whose income is gone, or is no longer
        -- income on that account, settles nothing (coupons.ts checks).
        CREATE TABLE coupon_postings (
            account_id     INTEGER NOT NULL REFERENCES accounts(id),
            coupon_date    TEXT NOT NULL,
            transaction_id INTEGER NOT NULL,
            posted_at      TEXT NOT NULL,
            PRIMARY KEY (account_id, coupon_date)
        );
        CREATE INDEX ix_coupon_postings_transaction ON coupon_postings(transaction_id);
      `),
  },
  {
    version: 10,
    name: 'Recurring postings: which occurrence each one settled, its rows, and the schedule before and after',
    up: (db) =>
      db.exec(`
        -- One row for each occurrence of a schedule that was posted or skipped
        -- (recurring.ts). period is the date it was scheduled for; the entry
        -- keeps the day it was paid. The schedule before and after makes an undo
        -- exact, also when the last payment was the final one. They are NULL for
        -- a posting that replaced an undone one, which moved nothing.
        --
        -- A row stays when its posting is undone (undone_at). returned = 1: the
        -- schedule went back to it. returned = 0: it did not, because a later
        -- period had been posted or skipped or the schedule was edited, and the
        -- period can be posted again without using another payment.
        --
        -- AUTOINCREMENT: the journal of an agent's delete refers to a row here,
        -- which must never come to mean another one. Deleting a schedule
        -- outright takes its rows along. Postings from before this table have
        -- none: what their schedule was is not guessed.
        CREATE TABLE bill_postings (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            bill_id         INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
            kind            TEXT NOT NULL CHECK (kind IN ('post', 'skip')),
            period          TEXT NOT NULL,
            entries         INTEGER NOT NULL,          -- how many rows it wrote; 0 for a skip
            frequency       TEXT,
            next_before     TEXT,
            payments_before INTEGER,                   -- NULL also for a schedule without an end
            next_after      TEXT,
            payments_after  INTEGER,
            created_at      TEXT NOT NULL,
            undone_at       TEXT,
            returned        INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX ix_bill_postings_bill ON bill_postings(bill_id, period);
        -- One standing posting for each period, whoever writes.
        CREATE UNIQUE INDEX ux_bill_postings_standing ON bill_postings(bill_id, period) WHERE kind = 'post' AND undone_at IS NULL;
        -- The rows a posting wrote, and what each one is.
        CREATE TABLE bill_posting_rows (
            transaction_id  INTEGER PRIMARY KEY REFERENCES transactions(id),
            posting_id      INTEGER NOT NULL REFERENCES bill_postings(id),
            part            TEXT NOT NULL CHECK (part IN ('payment', 'principal', 'interest', 'purchase'))
        );
        CREATE INDEX ix_bill_posting_rows_posting ON bill_posting_rows(posting_id);
        -- Which rows belong together is asked for every row of a list that can be deleted.
        CREATE INDEX ix_tx_from_bill ON transactions(from_bill, date) WHERE from_bill IS NOT NULL;
        CREATE INDEX ix_tx_pair ON transactions(pair_id) WHERE pair_id IS NOT NULL;
      `),
  },
  {
    version: 11,
    name: 'Deleted imports: a record for each deletion, not one to a uid',
    up: (db) =>
      db.exec(`
        -- Two of an AceMoney file can have one uid. With one record between
        -- them, an agent's undo of one deletion took out what kept the other
        -- one from coming back. Each has its own now, and the journal of an
        -- agent's delete refers to it by id. Two deletions of one uid from
        -- before this still share a record: nothing says that there were two.
        --
        -- AUTOINCREMENT: an id must never come to mean another deletion.
        ALTER TABLE deleted_imports RENAME TO deleted_imports_by_uid;
        CREATE TABLE deleted_imports (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            uid        TEXT,               -- NULL: it had none of its own, and no file can be told to have it or not
            deleted_at TEXT NOT NULL,
            account    TEXT,               -- for the audit trail; the row itself is gone
            date       TEXT,
            amount     INTEGER,
            note       TEXT
        );
        INSERT INTO deleted_imports (uid, deleted_at, account, date, amount, note)
          SELECT uid, deleted_at, account, date, amount, note FROM deleted_imports_by_uid ORDER BY deleted_at, rowid;
        DROP TABLE deleted_imports_by_uid;
      `),
  },
];

/**
 * Migration 4 (frozen). The engine used to find salary, distributions, bank
 * interest, broker fees, mortgage legs and reimbursements by matching literal
 * category names (`'投資收入:紅利,股息'`, `LIKE '工資與薪水%'`, ...). Those
 * meanings become rows in `category_roles`; `category_role_members` expands a
 * role assigned to a whole subtree.
 *
 * Existing ledgers get the roles the old names implied, rule for rule, so every
 * figure stays what it was. The rules are written out here rather than shared
 * with roles.ts: a migration must keep doing what it did when it was committed.
 *
 *   - `LIKE 'X%'` prefix rules (salary, the investment-income group) become one
 *     subtree assignment per topmost matching category.
 *   - Exact full names map one to one.
 *   - Mortgage legs were matched on the leaf name (`name = '貸款本金'`, the
 *     posting picked the lowest id), and the loan history summed every
 *     `full_name LIKE '%本金'`: both kinds are assigned, leaf-name ones first,
 *     because the first assignment of a role is the one postings write to.
 *   - Loan drawdowns were income above 1,000,000 in the 房子 tree; the
 *     categories that actually hold such rows get the role.
 *
 * `accounts.deposit` replaces `name LIKE '銀行%'`, which picked the bank
 * accounts for deposit insurance and as coupon destinations.
 */
function categoryRoles(db: DB): void {
  db.exec(`
    CREATE TABLE category_roles (
        role        TEXT NOT NULL,
        category_id INTEGER NOT NULL REFERENCES categories(id),
        subtree     INTEGER NOT NULL DEFAULT 0,   -- 1: the category and everything under it
        posting     INTEGER NOT NULL DEFAULT 0,   -- 1: postings that write this role use this category
        source      TEXT NOT NULL,                -- how the assignment was made (provenance)
        PRIMARY KEY (role, category_id)
    );
    CREATE INDEX ix_category_roles_category ON category_roles(category_id);
    CREATE VIEW category_role_members AS
      WITH RECURSIVE m(role, category_id, subtree) AS (
        SELECT role, category_id, subtree FROM category_roles
        UNION
        SELECT m.role, c.id, 1 FROM m JOIN categories c ON c.parent_id = m.category_id WHERE m.subtree = 1
      )
      SELECT DISTINCT role, category_id FROM m;
    ALTER TABLE accounts ADD COLUMN deposit INTEGER NOT NULL DEFAULT 0;
    UPDATE accounts SET deposit = 1 WHERE asset_class = 'cash' AND name LIKE '銀行%';
  `);
  const src = (rule: string) => `migration 4: ${rule}`;
  const ins = db.prepare(
    'INSERT OR IGNORE INTO category_roles (role, category_id, subtree, source) VALUES (?, ?, ?, ?)',
  );
  const prefix = (role: string, p: string) => {
    for (const r of db
      .prepare(
        `SELECT c.id FROM categories c LEFT JOIN categories pc ON pc.id = c.parent_id
          WHERE c.full_name LIKE ? AND (pc.id IS NULL OR pc.full_name NOT LIKE ?) ORDER BY c.id`,
      )
      .all(`${p}%`, `${p}%`) as Array<{ id: number }>)
      ins.run(role, r.id, 1, src(`full_name LIKE '${p}%'`));
  };
  const exact = (role: string, full: string) => {
    for (const r of db.prepare('SELECT id FROM categories WHERE full_name = ? ORDER BY id').all(full) as Array<{ id: number }>)
      ins.run(role, r.id, 0, src(`full_name = '${full}'`));
  };
  prefix('salary', '工資與薪水');
  prefix('investment_income', '投資收入');
  exact('dividend', '投資收入:紅利,股息');
  exact('bond_coupon', '投資收入:債卷');
  exact('structured_coupon', '投資收入:結構型商品');
  exact('insurance_payout', '投資收入:保險');
  exact('trading_income', '投資收入:股票');
  exact('bank_interest', '投資收入:利息');
  exact('investment_fee', '銀行手續費:證卷交易手續費');
  exact('reimbursement', '工資與薪水:出差');
  exact('meal_allowance', '工資與薪水:伙食津貼');
  exact('reimbursable', '出差:機票');
  exact('reimbursable', '出差:Hotel');
  for (const [role, leaf] of [
    ['mortgage_interest', '貸款利息'],
    ['mortgage_principal', '貸款本金'],
  ] as const)
    for (const r of db.prepare('SELECT id FROM categories WHERE name = ? ORDER BY id').all(leaf) as Array<{ id: number }>)
      ins.run(role, r.id, 0, src(`name = '${leaf}'`));
  for (const r of db.prepare("SELECT id FROM categories WHERE full_name LIKE '%本金' ORDER BY id").all() as Array<{ id: number }>)
    ins.run('mortgage_principal', r.id, 0, src("full_name LIKE '%本金'"));
  for (const r of db
    .prepare(
      `SELECT DISTINCT c.id FROM categories c
         JOIN transaction_splits s ON s.category_id = c.id
         JOIN transactions t ON t.id = s.transaction_id
        WHERE c.full_name LIKE '房子%' AND t.type = 'income' AND t.amount > 100000000 AND t.bill_id IS NULL
        ORDER BY c.id`,
    )
    .all() as Array<{ id: number }>)
    ins.run('loan_drawdown', r.id, 0, src("income over 1,000,000 under full_name LIKE '房子%'"));
}

/**
 * Migration 2 (frozen). Loans, property, policy marks, pension statements and
 * bond terms become editable in the app; the seed files stay as an import path
 * that skips whatever the app has adopted (`seed_adopted`, see edits.ts).
 *
 * Pension statements were the one configuration read straight from the seed
 * file on every request instead of from a table. They move into
 * `pension_statements`, imported here once from `$LEDGER_HOME/seed/pension.json`
 * when it exists, so a ledger that relied on the file keeps its values the
 * moment it is upgraded rather than after the next `npm run seed`. The import is
 * written out here, not borrowed from pension.ts, so later changes there cannot
 * change what this migration did.
 */
function configurationTables(db: DB): void {
  db.exec(`
    CREATE TABLE seed_adopted (
        module     TEXT NOT NULL,      -- loans | property | insurance | pension | bonds
        entity_id  INTEGER NOT NULL,   -- loans.id, properties.id, or accounts.id
        adopted_at TEXT NOT NULL,
        PRIMARY KEY (module, entity_id)
    );
    ALTER TABLE loans ADD COLUMN grace_months INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE loans ADD COLUMN repayment TEXT NOT NULL DEFAULT 'annuity';
    CREATE TABLE loan_rates (
        loan_id     INTEGER NOT NULL REFERENCES loans(id),
        from_date   TEXT NOT NULL,     -- first instalment date the rate applies to
        annual_rate TEXT NOT NULL,     -- decimal fraction, as loans.annual_rate
        source      TEXT NOT NULL,
        PRIMARY KEY (loan_id, from_date)
    );
    CREATE TABLE property_loans (
        property_id INTEGER NOT NULL REFERENCES properties(id),
        loan_id     INTEGER NOT NULL REFERENCES loans(id),
        PRIMARY KEY (property_id, loan_id)
    );
    CREATE TABLE pension_statements (
        account_id       INTEGER NOT NULL REFERENCES accounts(id),
        as_of            TEXT NOT NULL,   -- last period the statement covers
        contributions    TEXT NOT NULL,   -- cumulative, exact decimal
        earnings         TEXT NOT NULL,   -- cumulative, exact decimal
        seniority_months INTEGER NOT NULL,
        source           TEXT NOT NULL,
        PRIMARY KEY (account_id, as_of)
    );
  `);
  const file = join(ledgerHome(), 'seed', 'pension.json');
  if (!existsSync(file)) return;
  let rows: unknown;
  try {
    rows = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file}: not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!Array.isArray(rows)) throw new Error(`${file}: expected an array`);
  const ins = db.prepare(
    `INSERT OR REPLACE INTO pension_statements (account_id, as_of, contributions, earnings, seniority_months, source)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const dec = /^-?\d+(\.\d+)?$/;
  rows.forEach((r: Record<string, unknown>, i) => {
    const ok =
      !!r && typeof r.account === 'string' && typeof r.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.asOf) &&
      typeof r.contributions === 'string' && dec.test(r.contributions.trim()) &&
      typeof r.earnings === 'string' && dec.test(r.earnings.trim()) &&
      Number.isSafeInteger(r.seniorityMonths) && typeof r.source === 'string';
    if (!ok) throw new Error(`${file}: $[${i}] is not a pension statement`);
    const acc = db.prepare('SELECT id FROM accounts WHERE name = ?').get(r.account) as { id: number } | undefined;
    if (acc) ins.run(acc.id, r.asOf, (r.contributions as string).trim(), (r.earnings as string).trim(), r.seniorityMonths, r.source);
  });
}

/** The schema version this code writes and reads: the last migration's. */
export const SCHEMA_VERSION = latestVersion(MIGRATIONS);

export function latestVersion(list: readonly Migration[]): number {
  return list.length ? list[list.length - 1]!.version : 0;
}

export function userVersion(db: DB): number {
  return db.pragma('user_version', { simple: true }) as number;
}

function columnsOf(db: DB, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all() as Array<{ name: string }>).map((c) => c.name));
}

function objects(db: DB): Array<{ type: string; name: string; tbl: string }> {
  return db
    .prepare("SELECT type, name, tbl_name AS tbl FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all() as Array<{ type: string; name: string; tbl: string }>;
}

/**
 * Tables, indexes and columns that migration 1 would create and `db` lacks,
 * found by building migration 1 in memory and comparing names. Empty means
 * the database already has the baseline shape. (Extra objects an older version
 * created and later dropped from the schema are left alone.)
 */
export function missingFromBaseline(db: DB): string[] {
  const ref = new Database(':memory:');
  try {
    baseline(ref);
    const have = new Set(objects(db).map((o) => `${o.type}:${o.name}`));
    const missing: string[] = [];
    for (const o of objects(ref)) {
      if (!have.has(`${o.type}:${o.name}`)) {
        missing.push(`${o.type} ${o.name}`);
        continue;
      }
      if (o.type !== 'table') continue;
      const cols = columnsOf(db, o.name);
      for (const c of columnsOf(ref, o.name)) if (!cols.has(c)) missing.push(`column ${o.name}.${c}`);
    }
    return missing;
  } finally {
    ref.close();
  }
}

/** Whether the database has any table: a fresh file gets no pre-migration backup. */
function hasTables(db: DB): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
}

/**
 * Copy the whole database before it is migrated. `VACUUM INTO` takes a
 * consistent snapshot from inside SQLite (WAL included) as one file.
 */
export function backupBeforeMigration(db: DB, toVersion: number, dir = backupDir()): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
  let target = join(dir, `pre-migration-${toVersion}-${stamp}.sqlite`);
  // VACUUM INTO refuses an existing file; two ledgers migrated in the same millisecond must not collide.
  for (let n = 1; existsSync(target); n++) target = join(dir, `pre-migration-${toVersion}-${stamp}-${n}.sqlite`);
  try {
    mkdirSync(dir, { recursive: true });
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } catch (e) {
    throw new MigrationError(
      `資料庫需要升級到第 ${toVersion} 版，但升級前的備份寫不進 ${target}：${e instanceof Error ? e.message : String(e)}。` +
        `\n沒有動到資料庫。修好備份位置（BACKUP_DIR 或 $LEDGER_HOME/backups）的權限或空間後再開一次。`,
    );
  }
  return target;
}

export class MigrationError extends Error {
  override name = 'MigrationError';
}

export interface MigrateResult {
  from: number;
  to: number;
  applied: number[];
  /** Pre-versioning databases already at migration 1's shape. */
  stamped: number[];
  backup?: string;
}

export interface MigrateOptions {
  /** Defaults to MIGRATIONS; tests pass a longer list. */
  migrations?: readonly Migration[];
  /** Stop at this version (import-json rebuilds an older dump at its own version). */
  target?: number;
  /** Where the pre-migration copy goes; defaults to BACKUP_DIR or $LEDGER_HOME/backups. */
  backupDir?: string;
}

/**
 * Bring `db` up to the latest (or `target`) version. Cheap when there is
 * nothing to do: one `PRAGMA user_version` read. Refuses a database written by
 * a newer version of the code.
 */
export function migrate(db: DB, opts: MigrateOptions = {}): MigrateResult {
  const list = opts.migrations ?? MIGRATIONS;
  list.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`migration list out of order at ${m.name}: version ${m.version}, expected ${i + 1}`);
  });
  const latest = latestVersion(list);
  const to = opts.target ?? latest;
  const from = userVersion(db);
  const result: MigrateResult = { from, to, applied: [], stamped: [] };
  if (from > latest)
    throw new MigrationError(
      `這個資料庫是第 ${from} 版，比這版分毫認得的第 ${latest} 版新（${db.name}）。請先更新分毫；不要用舊版開它。`,
    );
  if (from >= to) return result;

  let pending = list.filter((m) => m.version > from && m.version <= to);
  // Pre-versioning databases already at a migration's shape: stamp, don't run.
  while (pending.length && pending[0]!.alreadyApplied?.(db) && hasTables(db)) {
    const m = pending.shift()!;
    db.transaction(() => {
      if (userVersion(db) < m.version) db.pragma(`user_version = ${m.version}`);
    }).immediate();
    result.stamped.push(m.version);
  }
  if (!pending.length) return result;

  if (hasTables(db) && !db.memory) result.backup = backupBeforeMigration(db, pending[pending.length - 1]!.version, opts.backupDir);

  for (const m of pending) {
    if (m.foreignKeysOff) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        // Another process may have migrated while this one waited for the lock.
        if (userVersion(db) >= m.version) return;
        m.up(db);
        if (m.foreignKeysOff) {
          const broken = db.prepare('PRAGMA foreign_key_check').all();
          if (broken.length) throw new MigrationError(`migration ${m.version} (${m.name}) left ${broken.length} broken foreign keys`);
        }
        db.pragma(`user_version = ${m.version}`);
        result.applied.push(m.version);
      }).immediate();
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw new MigrationError(
        `資料表升級第 ${m.version} 版（${m.name}）失敗，這一步已整批取消：${why}` +
          (result.backup ? `\n升級前的備份在 ${result.backup}` : ''),
      );
    } finally {
      if (m.foreignKeysOff) db.pragma('foreign_keys = ON');
    }
  }
  return result;
}
