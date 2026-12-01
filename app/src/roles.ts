/**
 * Category roles: what a category *means* to the engine.
 *
 * The engine used to recognise salary, distributions, bank interest, broker
 * fees, mortgage legs and reimbursements by matching the owner's own category
 * names, misspellings included (`投資收入:債卷`). A ledger whose tree said
 * 債券 instead read as zero on those pages, with nothing to say why. Now each
 * meaning is a role, assigned to categories in `category_roles` (migration 4):
 *
 *   - many categories may share a role (two dividend categories both count);
 *   - a role may cover a whole subtree (`subtree = 1`: 工資與薪水 and every
 *     category under it is salary, including ones created later);
 *   - a category may have several roles (工資與薪水:出差 is salary *and* the
 *     reimbursement that pays back travel expenses);
 *   - roles that are written to (posting a dividend, a coupon, a mortgage
 *     payment) use one category: the one marked `posting`, else the first
 *     assigned.
 *
 * SQL reads roles through the `category_role_members` view, which expands
 * subtrees: `s.category_id IN ${roleIds(['salary'])}`. The subquery is not
 * correlated, so SQLite evaluates it once per statement.
 *
 * A feature that needs a role nobody has assigned says so
 * (`unmappedMessage`) instead of computing from nothing: a tax estimate with no
 * salary category is not a tax estimate of zero salary.
 */
import type { DB } from './db.js';
import { t } from './i18n/index.js';

export type Role =
  | 'salary'
  | 'reimbursement'
  | 'meal_allowance'
  | 'reimbursable'
  | 'investment_income'
  | 'dividend'
  | 'bond_coupon'
  | 'structured_coupon'
  | 'insurance_payout'
  | 'trading_income'
  | 'bank_interest'
  | 'investment_fee'
  | 'mortgage_interest'
  | 'mortgage_principal'
  | 'loan_drawdown';

export interface RoleDef {
  key: Role;
  /** Short name shown in the UI and in 「未對應」 messages. */
  label: string;
  /** What the engine does with categories in this role, for the roles page. */
  explain: string;
  /** Where it is used, so the user knows what changes when it is reassigned. */
  usedBy: string[];
  /** Usually assigned to a whole subtree (the form pre-ticks the box). */
  subtree?: boolean;
  /** Postings write to one category of this role. */
  posting?: boolean;
  /**
   * Whether this ledger needs the role mapped: an unmapped role that is needed
   * is a health problem. Optional roles (no mortgage, no employer
   * reimbursements) are never flagged.
   */
  needed: (db: DB) => boolean;
}

const hasClass = (db: DB, ...classes: string[]) =>
  !!db
    .prepare(`SELECT 1 FROM accounts WHERE asset_class IN (${classes.map(() => '?').join(',')}) LIMIT 1`)
    .get(...classes);
const hasRole = (db: DB, role: Role) => !!db.prepare('SELECT 1 FROM category_roles WHERE role = ? LIMIT 1').get(role);
const always = () => true;

export const ROLES: RoleDef[] = [
  {
    key: 'salary',
    get label() {
      return t('薪資所得');
    },
    get explain() {
      return t('薪水、獎金等受僱所得。永遠不算投資配息（員工配股帳戶常把處分價金記成薪資）；稅務試算把它列為薪資所得。通常整個「薪資」分類樹都是。');
    },
    get usedBy() {
      return [t('配息'), t('投資組合'), t('稅務試算')];
    },
    subtree: true,
    needed: always,
  },
  {
    key: 'reimbursement',
    get label() {
      return t('公司報帳入帳');
    },
    get explain() {
      return t('公司還你代墊的錢（常隨薪資一起入帳）。不是所得；信用卡頁的「待報帳」用它沖銷可報帳支出。');
    },
    get usedBy() {
      return [t('稅務試算（免稅）'), t('待報帳')];
    },
    needed: (db) => hasRole(db, 'reimbursable'),
  },
  {
    key: 'meal_allowance',
    get label() {
      return t('伙食津貼');
    },
    get explain() {
      return t('稅務試算中每月 3,000 以內免稅，超過的部分併入薪資。');
    },
    get usedBy() {
      return [t('稅務試算')];
    },
    needed: () => false,
  },
  {
    key: 'reimbursable',
    get label() {
      return t('可報帳支出');
    },
    get explain() {
      return t('公司會還你的支出（機票、住宿…）。「待報帳」把它們跟「公司報帳入帳」由舊到新配對，算出公司還欠多少。');
    },
    get usedBy() {
      return [t('待報帳')];
    },
    needed: (db) => hasRole(db, 'reimbursement'),
  },
  {
    key: 'investment_income',
    get label() {
      return t('投資收入群組');
    },
    get explain() {
      return t('報表把這組當成「投資收入」（沒分類的配息會標成這組底下的「配息（標的）」）；週期收支不把這組的收入算進固定收入，因為配息頁已經算了。通常整個「投資收入」分類樹都是。');
    },
    get usedBy() {
      return [t('報表'), t('週期收支')];
    },
    subtree: true,
    needed: always,
  },
  {
    key: 'dividend',
    get label() {
      return t('股利');
    },
    get explain() {
      return t('持股發的現金股利。算進配息；台股配息「過帳」寫進這裡；匯入時沒分類但認得出標的的配息也補這個分類。');
    },
    get usedBy() {
      return [t('配息'), t('投資組合'), t('稅務試算'), t('台股配息過帳')];
    },
    posting: true,
    needed: always,
  },
  {
    key: 'bond_coupon',
    get label() {
      return t('債券票息');
    },
    get explain() {
      return t('債券的票息。算進配息；債券頁的票息「入帳」寫進這裡。');
    },
    get usedBy() {
      return [t('配息'), t('債券票息入帳')];
    },
    posting: true,
    needed: (db) => hasClass(db, 'bond'),
  },
  {
    key: 'structured_coupon',
    get label() {
      return t('結構型商品配息');
    },
    get explain() {
      return t('結構型商品的配息。算進配息。');
    },
    get usedBy() {
      return [t('配息')];
    },
    needed: (db) => hasClass(db, 'structured'),
  },
  {
    key: 'insurance_payout',
    get label() {
      return t('保單配息／增值');
    },
    get explain() {
      return t('儲蓄險、年金險的配息或保單內增值。算進配息。');
    },
    get usedBy() {
      return [t('配息')];
    },
    needed: (db) => hasClass(db, 'insurance'),
  },
  {
    key: 'trading_income',
    get label() {
      return t('買賣價差收入');
    },
    get explain() {
      return t('記成收入的股票買賣獲利。不算配息 —— 它是價差，不是持股發出來的錢。');
    },
    get usedBy() {
      return [t('配息'), t('投資組合')];
    },
    needed: () => false,
  },
  {
    key: 'bank_interest',
    get label() {
      return t('存款利息');
    },
    get explain() {
      return t('銀行存款利息。不算投資配息；稅務試算列為利息所得（人民幣存款視為境外）。');
    },
    get usedBy() {
      return [t('稅務試算')];
    },
    needed: always,
  },
  {
    key: 'investment_fee',
    get label() {
      return t('配息／票息手續費');
    },
    get explain() {
      return t('台股配息與債券票息過帳時，手續費、匯費或預扣稅費寫進這裡（獨立一列，不併進配息）。');
    },
    get usedBy() {
      return [t('台股配息過帳'), t('債券票息入帳')];
    },
    posting: true,
    needed: (db) => hasClass(db, 'equity', 'fund', 'bond'),
  },
  {
    key: 'mortgage_interest',
    get label() {
      return t('房貸利息');
    },
    get explain() {
      return t('房貸「過帳」寫三筆，利息那筆寫進這裡；下一期的利息用上一期實際扣的利息校準；增貸套利頁加總已繳利息。');
    },
    get usedBy() {
      return [t('週期收支過帳'), t('增貸套利')];
    },
    posting: true,
    needed: (db) => hasClass(db, 'loan'),
  },
  {
    key: 'mortgage_principal',
    get label() {
      return t('房貸本金');
    },
    get explain() {
      return t('房貸「過帳」的本金那筆寫進這裡；貸款歷史用貸款帳戶上這類支出把餘額往回推。');
    },
    get usedBy() {
      return [t('週期收支過帳'), t('貸款歷史餘額')];
    },
    posting: true,
    needed: (db) => hasClass(db, 'loan'),
  },
  {
    key: 'loan_drawdown',
    get label() {
      return t('增貸撥款');
    },
    get explain() {
      return t('撥進銀行帳戶的貸款（增貸、二胎）。貸款歷史把撥款日之前的餘額扣回去，不然原始貸款會被算得比房價還高。');
    },
    get usedBy() {
      return [t('貸款歷史餘額')];
    },
    needed: () => false,
  },
];

export const ROLE_BY_KEY = new Map(ROLES.map((r) => [r.key, r]));

export function isRole(v: string): v is Role {
  return ROLE_BY_KEY.has(v as Role);
}

/** Roles that mean "a holding paid this out": the positive list of investment distributions. */
export const DISTRIBUTION_ROLES: Role[] = ['dividend', 'bond_coupon', 'structured_coupon', 'insurance_payout'];

/** Income that is never a distribution, whichever account it lands on. */
export const NOT_DISTRIBUTION_ROLES: Role[] = ['salary', 'trading_income'];

/**
 * `(SELECT category_id FROM category_role_members WHERE role IN (...))`, for
 * `x.category_id IN ${roleIds([...])}`. Role keys are a closed set of
 * identifiers, never user input, so they are inlined.
 */
export function roleIds(roles: Role[]): string {
  for (const r of roles) if (!isRole(r)) throw new Error(`unknown role ${r}`);
  return `(SELECT category_id FROM category_role_members WHERE role IN (${roles.map((r) => `'${r}'`).join(', ')}))`;
}

/** Every category id carrying the role, subtrees expanded. */
export function roleCategoryIds(db: DB, role: Role): Set<number> {
  return new Set(
    (db.prepare('SELECT category_id AS id FROM category_role_members WHERE role = ?').all(role) as Array<{ id: number }>).map(
      (r) => r.id,
    ),
  );
}

export interface RoleAssignment {
  role: Role;
  categoryId: number;
  fullName: string;
  subtree: boolean;
  posting: boolean;
  source: string;
}

/** The direct assignments (not expanded), first-assigned first. */
export function roleAssignments(db: DB, role?: Role): RoleAssignment[] {
  return (
    db
      .prepare(
        `SELECT r.role, r.category_id AS cid, c.full_name, r.subtree, r.posting, r.source
           FROM category_roles r JOIN categories c ON c.id = r.category_id
          WHERE (? IS NULL OR r.role = ?)
          ORDER BY r.rowid`,
      )
      .all(role ?? null, role ?? null) as Array<{
      role: Role;
      cid: number;
      full_name: string;
      subtree: number;
      posting: number;
      source: string;
    }>
  ).map((r) => ({
    role: r.role,
    categoryId: r.cid,
    fullName: r.full_name,
    subtree: r.subtree === 1,
    posting: r.posting === 1,
    source: r.source,
  }));
}

/** The category a posting of this role writes to, or null when the role is unmapped. */
export function postingCategory(db: DB, role: Role): { id: number; fullName: string } | null {
  const r = db
    .prepare(
      `SELECT c.id, c.full_name FROM category_roles r JOIN categories c ON c.id = r.category_id
        WHERE r.role = ? ORDER BY r.posting DESC, r.rowid LIMIT 1`,
    )
    .get(role) as { id: number; full_name: string } | undefined;
  return r ? { id: r.id, fullName: r.full_name } : null;
}

/** The full names behind a role, for prose ("投資收入:紅利,股息"). */
export function roleNames(db: DB, role: Role): string[] {
  return roleAssignments(db, role).map((a) => a.fullName);
}

export function isMapped(db: DB, role: Role): boolean {
  return hasRole(db, role);
}

/** What a feature says when it needs a role nobody has assigned. */
export function unmappedMessage(role: Role): string {
  return t('未對應：請在分類設定指定『{role}』', { role: ROLE_BY_KEY.get(role)?.label ?? role });
}

/** The same, as HTML with a link to the roles page. */
export function unmappedHtml(role: Role): string {
  const label = ROLE_BY_KEY.get(role)?.label ?? role;
  return t('未對應：請在<a href="/roles#{key}">分類設定</a>指定『{role}』', { key: role, role: label });
}

/** Roles this ledger needs and nobody has assigned. */
export function unmappedRoles(db: DB): RoleDef[] {
  return ROLES.filter((r) => r.needed(db) && !hasRole(db, r.key));
}

/**
 * For each category id, the label to show relative to the nearest ancestor (or
 * itself) that carries `role` directly: 工資與薪水:獎金 under a salary root
 * 工資與薪水 reads 獎金; the root itself reads `rootLabel`.
 */
export function labelUnderRole(db: DB, role: Role, fullName: string, rootLabel: string): string {
  let best = '';
  for (const a of roleAssignments(db, role)) {
    const root = a.fullName;
    if ((fullName === root || (a.subtree && fullName.startsWith(`${root}:`))) && root.length > best.length) best = root;
  }
  if (!best) return fullName;
  return fullName === best ? rootLabel : fullName.slice(best.length + 1);
}

// ---------------------------------------------------------------- editing

export interface RoleEditResult {
  ok: boolean;
  error?: string;
}

const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

export function assignRole(
  db: DB,
  input: { role: string; categoryId: number; subtree?: boolean; source?: string },
): RoleEditResult {
  if (!isRole(input.role)) return { ok: false, error: t('角色不正確') };
  const cat = db.prepare('SELECT id, full_name FROM categories WHERE id = ?').get(input.categoryId) as
    | { id: number; full_name: string }
    | undefined;
  if (!cat) return { ok: false, error: t('找不到這個分類') };
  const exists = db.prepare('SELECT 1 FROM category_roles WHERE role = ? AND category_id = ?').get(input.role, cat.id);
  if (exists) {
    db.prepare('UPDATE category_roles SET subtree = ? WHERE role = ? AND category_id = ?').run(
      input.subtree ? 1 : 0,
      input.role,
      cat.id,
    );
    return { ok: true };
  }
  db.prepare('INSERT INTO category_roles (role, category_id, subtree, posting, source) VALUES (?, ?, ?, 0, ?)').run(
    input.role,
    cat.id,
    input.subtree ? 1 : 0,
    input.source ?? t('使用者指定 {date}', { date: today() }),
  );
  return { ok: true };
}

export function removeRole(db: DB, role: string, categoryId: number): RoleEditResult {
  if (!isRole(role)) return { ok: false, error: t('角色不正確') };
  const r = db.prepare('DELETE FROM category_roles WHERE role = ? AND category_id = ?').run(role, categoryId);
  return r.changes ? { ok: true } : { ok: false, error: t('這個分類本來就沒有這個角色') };
}

/** Make this category the one postings of `role` write to. */
export function setPostingCategory(db: DB, role: string, categoryId: number): RoleEditResult {
  if (!isRole(role)) return { ok: false, error: t('角色不正確') };
  if (!ROLE_BY_KEY.get(role)!.posting) return { ok: false, error: t('這個角色不會寫入交易') };
  if (!db.prepare('SELECT 1 FROM category_roles WHERE role = ? AND category_id = ?').get(role, categoryId))
    return { ok: false, error: t('先把這個分類指定成這個角色') };
  db.transaction(() => {
    db.prepare('UPDATE category_roles SET posting = 0 WHERE role = ?').run(role);
    db.prepare('UPDATE category_roles SET posting = 1 WHERE role = ? AND category_id = ?').run(role, categoryId);
  })();
  return { ok: true };
}

// ---------------------------------------------------------------- defaults

/**
 * Roles of the starter tree (`init.ts`), by full name. Kept next to the
 * vocabulary so a renamed starter category cannot silently lose its role:
 * `npm test` checks every name here exists in `CATEGORY_TREE`.
 */
// i18n-ignore-start: data, not UI text
export const STARTER_ROLES: Array<[fullName: string, role: Role, subtree?: boolean]> = [
  ['工資與薪水', 'salary', true],
  ['工資與薪水:出差', 'reimbursement'],
  ['投資收入', 'investment_income', true],
  ['投資收入:紅利,股息', 'dividend'],
  ['投資收入:債券', 'bond_coupon'],
  ['投資收入:結構型商品', 'structured_coupon'],
  ['投資收入:保險', 'insurance_payout'],
  ['投資收入:股票', 'trading_income'],
  ['投資收入:利息', 'bank_interest'],
  ['銀行手續費:證券交易手續費', 'investment_fee'],
  ['房子:貸款利息', 'mortgage_interest'],
  ['房子:貸款本金', 'mortgage_principal'],
  ['房子:增貸', 'loan_drawdown'],
  ['出差:機票', 'reimbursable'],
  ['出差:Hotel', 'reimbursable'],
];
// i18n-ignore-end

/** `name` maps a starter full name to the one written (the English tree, `starterName` in init.ts). */
export function applyStarterRoles(db: DB, name: (zhFull: string) => string = (f) => f): number {
  const ins = db.prepare(
    "INSERT OR IGNORE INTO category_roles (role, category_id, subtree, source) VALUES (?, ?, ?, 'starter tree')",
  );
  let n = 0;
  for (const [full, role, subtree] of STARTER_ROLES) {
    const c = db.prepare('SELECT id FROM categories WHERE full_name = ?').get(name(full)) as { id: number } | undefined;
    if (c) n += ins.run(role, c.id, subtree ? 1 : 0).changes;
  }
  return n;
}

/**
 * The names AceMoney ledgers carried for each role, for categories an import
 * brings in. Same rules migration 4 applied to existing ledgers; applied by the
 * AceMoney import only to categories that did not exist before that run, so a
 * role the user removed from an imported category is not put back.
 */
// i18n-ignore-start: names AceMoney ledgers carry, matched as data
export function applyImportRoles(db: DB, newCategoryIds: Set<number>): number {
  if (!newCategoryIds.size) return 0;
  const ins = db.prepare(
    'INSERT OR IGNORE INTO category_roles (role, category_id, subtree, source) VALUES (?, ?, ?, ?)',
  );
  const cats = db.prepare('SELECT id, name, full_name, parent_id FROM categories ORDER BY id').all() as Array<{
    id: number;
    name: string;
    full_name: string;
    parent_id: number | null;
  }>;
  const byId = new Map(cats.map((c) => [c.id, c]));
  const fresh = cats.filter((c) => newCategoryIds.has(c.id));
  let n = 0;
  const put = (role: Role, id: number, subtree: boolean, rule: string) =>
    (n += ins.run(role, id, subtree ? 1 : 0, `AceMoney 匯入：${rule}`).changes);
  // Prefix rules: the topmost matching category gets the subtree.
  for (const [role, p] of [
    ['salary', '工資與薪水'],
    ['investment_income', '投資收入'],
  ] as const)
    for (const c of fresh) {
      const parent = c.parent_id === null ? undefined : byId.get(c.parent_id);
      if (c.full_name.startsWith(p) && !(parent && parent.full_name.startsWith(p))) put(role, c.id, true, `${p} 分類樹`);
    }
  const exact: Array<[Role, string]> = [
    ['dividend', '投資收入:紅利,股息'],
    ['bond_coupon', '投資收入:債卷'],
    ['bond_coupon', '投資收入:債券'],
    ['structured_coupon', '投資收入:結構型商品'],
    ['insurance_payout', '投資收入:保險'],
    ['trading_income', '投資收入:股票'],
    ['bank_interest', '投資收入:利息'],
    ['investment_fee', '銀行手續費:證卷交易手續費'],
    ['investment_fee', '銀行手續費:證券交易手續費'],
    ['reimbursement', '工資與薪水:出差'],
    ['meal_allowance', '工資與薪水:伙食津貼'],
    ['reimbursable', '出差:機票'],
    ['reimbursable', '出差:Hotel'],
  ];
  for (const [role, full] of exact) for (const c of fresh) if (c.full_name === full) put(role, c.id, false, full);
  for (const c of fresh) if (c.name === '貸款利息') put('mortgage_interest', c.id, false, c.full_name);
  for (const c of fresh) if (c.name === '貸款本金') put('mortgage_principal', c.id, false, c.full_name);
  for (const c of fresh) if (c.full_name.endsWith('本金')) put('mortgage_principal', c.id, false, c.full_name);
  for (const c of fresh) if (c.full_name === '房子:增貸') put('loan_drawdown', c.id, false, c.full_name);
  // What the loan history used to treat as a drawdown: income over 1,000,000
  // filed in the 房子 tree. Run after the transactions are imported.
  for (const r of db
    .prepare(
      `SELECT DISTINCT c.id FROM categories c
         JOIN transaction_splits s ON s.category_id = c.id
         JOIN transactions t ON t.id = s.transaction_id
        WHERE c.full_name LIKE '房子%' AND t.type = 'income' AND t.amount > 100000000 AND t.bill_id IS NULL`,
    )
    .all() as Array<{ id: number }>)
    if (newCategoryIds.has(r.id)) put('loan_drawdown', r.id, false, '房子分類樹裡超過 1,000,000 的收入');
  return n;
}// i18n-ignore-end

