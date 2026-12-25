/**
 * Ledger health: every "is this ledger right?" signal in one place.
 *
 * Correctness is the product, so the checks that prove it are a page
 * (/health), a card on the dashboard and the MCP `ledger_health` tool -- one
 * implementation, so the three can never disagree about whether the ledger is
 * healthy. Nothing is re-derived here: each item calls the detector its own
 * page uses (`checkBaseline`, `checkAssertions`, `netWorthFrom`,
 * `disabledNeeds`, `possibleDuplicates`, `amountDrifts`, `duePosts`,
 * `unmappedRoles`) and links to the page where it is fixed.
 */
import { loanAccountBalances } from './opening.js';
import { ledgerMemo } from './memo.js';
import { MIN_PASSCODE_LENGTH, passcodeStatus } from './passcode.js';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { checkBaseline, type BaselineCheck } from './baseline.js';
import { checkAssertions, type AssertionSummary } from './assertions.js';
import { isH10 } from './h10.js';
import { fxDetail, latestPrices, netWorthFrom, shareCounts } from './networth.js';
import { disabledNeeds, needSummary, type DisabledNeed } from './sources.js';
import { amountDrifts, possibleDuplicates } from './anomalies.js';
import { duePosts } from './recurring.js';
import { unmappedRoles, type RoleDef } from './roles.js';
import { attributedRows } from './attribution.js';
import { UNCATEGORISED } from './report.js';
import { adjustmentIds } from './insurance.js';
import { baseCurrency, fxHistoryGaps, type FxGap } from './base-currency.js';
import { listSep, t, tn } from './i18n/index.js';
import { ledgerToday } from './today.js';

export type HealthStatus = 'ok' | 'warn' | 'fail' | 'info';

export interface HealthItem {
  key: string;
  label: string;
  status: HealthStatus;
  /** One line: what is wrong, or that it is fine. */
  summary: string;
  /** Where to fix it. */
  href: string;
  editHref?: string;
}

export interface LedgerHealth {
  asOf: string;
  baseline: BaselineCheck | null;
  assertions: AssertionSummary;
  unconverted: Array<{ currency: string; native: D.Dec; accounts: number }>;
  unpriced: string[];
  /** Quoted securities held whose newest price is older than STALE_PRICE_DAYS (manual prices excluded). */
  stalePrices: Array<{ security: string; date: string }>;
  staleFx: Array<{ currency: string; date: string; source: string }>;
  /** The base currency every converted figure is in. */
  baseCurrency: string;
  /** Currencies whose rate history into the base starts after they were first used (base-currency.ts). */
  fxGaps: FxGap[];
  disabled: DisabledNeed[];
  duplicates: number;
  drifts: number;
  /** Income and expense rows on cash and card accounts in the last 12 months with no category. */
  uncategorised: { count: number; from: string };
  unmappedRoles: RoleDef[];
  /** Recurring bills whose date has passed and that are not posted. */
  overdueBills: number;
  items: HealthItem[];
  /** Items that are ok, out of those that can fail (info items are not scored). */
  score: { ok: number; total: number };
}

export const STALE_PRICE_DAYS = 7;
export const STALE_FX_DAYS = 3;

const isoDaysAgo = (today: string, n: number) => new Date(Date.parse(today) - n * 86400_000).toISOString().slice(0, 10);

/** Every health check, cached until the ledger changes (the result depends only on it and the date). */
export function ledgerHealth(
  db: DB,
  opts: { today?: string; nw?: ReturnType<typeof netWorthFrom> } = {},
): LedgerHealth {
  const today = opts.today ?? ledgerToday();
  // The passcode check reads a file outside the ledger, so its state is part of the key.
  const pc = passcodeStatus();
  return ledgerMemo(db, `health:${today}:${pc.set}:${pc.source}:${pc.weak}`, () => computeLedgerHealth(db, { ...opts, today }), {
    clone: false,
  });
}

function computeLedgerHealth(
  db: DB,
  opts: { today?: string; nw?: ReturnType<typeof netWorthFrom> } = {},
): LedgerHealth {
  const today = opts.today ?? ledgerToday();
  const baseline = checkBaseline(db);
  const assertions = checkAssertions(db);
  // The dashboard has just computed it; computing it twice costs a page load a tenth of a second.
  const nw = opts.nw ?? netWorthFrom(db);
  const unpriced = nw.positions.filter((p) => !p.priced).map((p) => p.account);
  const disabled = disabledNeeds(db);
  const disabledHoldings = new Set(disabled.flatMap((n) => n.holdings));

  // FX: the dashboard's rule, for currencies actually held.
  const info = fxDetail(db);
  const held = new Set(nw.positions.filter((p) => p.native !== D.ZERO).map((p) => p.currency));
  const fxCutoff = isoDaysAgo(today, STALE_FX_DAYS);
  const staleFx = [...held]
    .filter((c) => c !== baseCurrency(db) && info.get(c) && info.get(c)!.date < fxCutoff)
    .map((c) => ({ currency: c, date: info.get(c)!.date, source: info.get(c)!.source }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));

  // Prices: securities held today that a feed should be pricing. Manual prices
  // (unlisted shares, statement valuations) are as old as their last valuation
  // on purpose, and a disabled source is reported as such, not as stale.
  const priceCutoff = isoDaysAgo(today, STALE_PRICE_DAYS);
  const heldSids = new Set<number>();
  for (const m of shareCounts(db).values()) for (const [sid, q] of m) if (q !== D.ZERO) heldSids.add(sid);
  const prices = latestPrices(db);
  const secs = db.prepare("SELECT id, name FROM securities WHERE quote_source != 'manual'").all() as Array<{
    id: number;
    name: string;
  }>;
  const stalePrices = secs
    .filter((s) => heldSids.has(s.id) && !disabledHoldings.has(s.name))
    .map((s) => ({ security: s.name, date: prices.get(s.id)?.date ?? '' }))
    .filter((s) => s.date && s.date < priceCutoff)
    .sort((a, b) => (a.date < b.date ? -1 : 1));

  const duplicates = possibleDuplicates(db).length;
  const drifts = amountDrifts(db).length;

  // Uncategorised: what the report shows as （未分類）: cash and card accounts,
  // valuation adjustments left out, distributions the attribution rules
  // already name relabelled. The link opens exactly these rows.
  const from = isoDaysAgo(today, 365);
  const attributed = new Set(attributedRows(db).map((r) => r.transactionId));
  const uncatRows = db
    .prepare(
      `SELECT t.id FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE t.bill_id IS NULL AND t.type IN ('income', 'expense') AND t.date >= ? AND t.date <= ?
          AND a.asset_class IN ('cash', 'credit')
          AND t.id NOT IN (${adjustmentIds().join(',') || '-1'})
          AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id AND s.category_id IS NOT NULL)`,
    )
    .all(from, today) as Array<{ id: number }>;
  const uncategorised = { count: uncatRows.filter((r) => !attributed.has(r.id)).length, from };

  const fxGaps = fxHistoryGaps(db);
  const base = baseCurrency(db);
  const unmapped = unmappedRoles(db);
  const overdueBills = duePosts(db, { today }).filter((d) => d.days < 0).length;

  const items: HealthItem[] = [];
  const add = (key: string, label: string, status: HealthStatus, summary: string, href: string) =>
    items.push({ key, label, status, summary, href });

  const loanBalances = loanAccountBalances(db, today);
  for (const a of loanBalances.filter((a) => a.minor !== 0)) {
    items.push({ key: `loan_balance:${a.id}`, label: t('貸款過路帳戶'), status: 'warn',
      summary: t('{account}：{balance} {currency}。可能原因：期初非零、撥款記成轉入、還款少記一腿。貸款本金已另外計入淨資產。',
        { account: a.name, balance: D.toString(D.fromMinor(a.minor), 2), currency: a.currency }),
      href: `/transactions?account=${encodeURIComponent(a.name)}&to=${today}`, editHref: `/account/edit?id=${a.id}#opening` });
  }
  if (loanBalances.length && loanBalances.every((a) => a.minor === 0))
    add('loan_balances', t('貸款過路帳戶'), 'ok', t('貸款連結帳戶的餘額都是零'), '/loans');

  if (!baseline) add('baseline', t('基準對帳'), 'info', t('還沒切基準（npm run baseline）'), '/health#baseline');
  else if (baseline.mismatched.length || baseline.missing.length)
    add(
      'baseline',
      t('基準對帳'),
      'fail',
      tn('{date} 之前有 {n} 個帳戶的餘額跟凍結的基準不同', baseline.mismatched.length + baseline.missing.length, { date: baseline.info.asOf }),
      '/health#baseline',
    );
  else add('baseline', t('基準對帳'), 'ok', tn('{n} 個帳戶到 {date} 的餘額都沒變', baseline.checked, { date: baseline.info.asOf }), '/health#baseline');

  if (!assertions.checked)
    add('assertions', t('餘額核對'), 'info', t('還沒有任何核對：到帳戶頁輸入對帳單上的餘額'), '/health#assertions');
  else if (assertions.failing.length)
    add(
      'assertions',
      t('餘額核對'),
      'fail',
      tn('{n} 筆對不上：{list}', assertions.failing.length, {
        list:
          assertions.failing
            .slice(0, 3)
            .map((a) => `${a.account} ${a.date}`)
            .join(listSep()) + (assertions.failing.length > 3 ? t(' 等') : ''),
      }),
      '/health#assertions',
    );
  else add('assertions', t('餘額核對'), 'ok', tn('{n} 筆都對得上', assertions.checked), '/health#assertions');

  add(
    'roles',
    t('分類角色'),
    unmapped.length ? 'fail' : 'ok',
    unmapped.length
      ? t('{roles} 沒有對應的分類', { roles: unmapped.map((r) => r.label).join(listSep()) })
      : t('用得到的角色都有對應的分類'),
    '/roles',
  );
  add(
    'unconverted',
    t('匯率'),
    nw.unconverted.length ? 'fail' : 'ok',
    nw.unconverted.length
      ? t('{currencies} 沒有匯率，淨資產不完整', { currencies: nw.unconverted.map((u) => u.currency).join(listSep()) })
      : t('每個幣別都換算得出來'),
    '/',
  );
  add(
    'fx_history',
    t('歷史匯率'),
    fxGaps.length ? 'warn' : 'ok',
    fxGaps.length
      ? fxGaps
          .map((g) =>
            g.firstRate
              ? t('{currency} 從 {first} 起用，對 {base} 的匯率 {rate} 才有', { currency: g.currency, first: g.firstUse, base, rate: g.firstRate })
              : t('{currency} 沒有任何對 {base} 的匯率', { currency: g.currency, base }),
          )
          .join(listSep()) + t('；之前的換算是近似值（npm run backfill 可補）')
      : t('每個幣別從第一筆起都有對 {base} 的匯率', { base }),
    '/health#fx',
  );
  add(
    'unpriced',
    t('報價'),
    unpriced.length ? 'fail' : 'ok',
    unpriced.length ? tn('{n} 個部位沒有可用報價', unpriced.length) : t('每個部位都有報價'),
    '/portfolio',
  );
  add(
    'stale_prices',
    t('報價日期'),
    stalePrices.length ? 'warn' : 'ok',
    stalePrices.length
      ? tn('{n} 檔超過 {days} 天沒更新，最舊 {date}（{name}）', stalePrices.length, { days: STALE_PRICE_DAYS, date: stalePrices[0]!.date, name: stalePrices[0]!.security })
      : t('持有的上市標的都在 {days} 天內有報價', { days: STALE_PRICE_DAYS }),
    '/portfolio',
  );
  add(
    'stale_fx',
    t('匯率日期'),
    staleFx.length ? 'warn' : 'ok',
    staleFx.length
      ? `${staleFx.map((x) => `${x.currency} ${x.date}`).join(listSep())}` +
          (staleFx.some((x) => isH10(x.source)) ? t('（官方 H.10 通常晚 4–10 天）') : '')
      : t('持有的外幣匯率都在 {days} 天內', { days: STALE_FX_DAYS }),
    '/',
  );
  if (disabled.length)
    add(
      'disabled_sources',
      t('價格來源'),
      'warn',
      t('{sources} 未啟用', { sources: disabled.map((n) => t('{source}（{what}）', { source: n.label, what: needSummary(n) })).join(listSep()) }),
      '/',
    );
  add(
    'duplicates',
    t('可能重複'),
    duplicates ? 'warn' : 'ok',
    duplicates ? tn('{n} 組可能重複記帳', duplicates) : t('最近 60 天沒有疑似重複'),
    '/anomalies',
  );
  add(
    'drifts',
    t('週期金額'),
    drifts ? 'warn' : 'ok',
    drifts ? tn('{n} 筆週期收支的金額變了，樣板還是舊的', drifts) : t('週期收支的金額跟最近入帳一致'),
    '/anomalies',
  );
  add(
    'uncategorised',
    t('未分類'),
    uncategorised.count ? 'warn' : 'ok',
    uncategorised.count ? tn('近 12 個月 {n} 筆收支沒有分類', uncategorised.count) : t('近 12 個月的收支都有分類'),
    `/transactions?${new URLSearchParams({ category: UNCATEGORISED, from, to: today, scope: 'cashflow', type: 'ie' }).toString()}`,
  );
  add(
    'overdue',
    t('週期收支'),
    overdueBills ? 'warn' : 'ok',
    overdueBills ? tn('{n} 筆到期還沒過帳', overdueBills) : t('沒有過期沒過帳的週期收支'),
    '/recurring#due',
  );

  // Only when a passcode is set: a loopback-only instance without one needs none.
  const pc = passcodeStatus();
  if (pc.set)
    add(
      'passcode',
      t('通行碼'),
      pc.weak ? 'warn' : 'ok',
      pc.weak ? t('通行碼少於 {n} 個字，建議換一組', { n: MIN_PASSCODE_LENGTH }) : t('通行碼只存雜湊，長度足夠'),
      '/settings#security',
    );

  const scored = items.filter((i) => i.status !== 'info');
  return {
    asOf: today,
    baseline,
    assertions,
    unconverted: nw.unconverted.map((u) => ({ currency: u.currency, native: u.native, accounts: u.accounts })),
    unpriced,
    stalePrices,
    staleFx,
    baseCurrency: base,
    fxGaps,
    disabled,
    duplicates,
    drifts,
    uncategorised,
    unmappedRoles: unmapped,
    overdueBills,
    items,
    score: { ok: scored.filter((i) => i.status === 'ok').length, total: scored.length },
  };
}
