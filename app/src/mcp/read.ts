/**
 * What the read tools return: plain JSON built from the engine's own functions.
 *
 * Nothing here computes a figure the web pages do not already compute. Net
 * worth is `netWorthFrom`, income is `incomeReceived`/`incomeForecast` (the one
 * definition of investment income), spending is `buildReport`, the cash
 * forecast is `shortfalls`, health is `ledgerHealth` in health.ts (the same
 * object the 帳本健康度 page renders). This file only chooses fields and serialises them.
 *
 * Serialisation rules, the same for every tool:
 *   - amounts are decimal strings (`"-1234.50"`), never JSON numbers, and every
 *     amount travels with its currency;
 *   - a figure that could not be converted or priced is reported (`unconverted`,
 *     `unpriced`, `incomplete: true`), never as zero (CLAUDE.md rule 2);
 *   - each result also has a one- or two-line `summary` for the agent to quote.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { userVersion } from '../migrations.js';
import { cashBalances, fxDetail, netWorthFrom } from '../networth.js';
import { baseCurrency } from '../base-currency.js';
import { lastChange } from '../web/change.js';
import { holdingDetails } from '../performance.js';
import { buildReport } from '../report.js';
import { bondCouponForecast, forecastByMonth, incomeForecast, incomeReceived, sumBase, unconvertedCurrencies } from '../income.js';
import { duePosts, undonePeriods } from '../recurring.js';
import { forecastGaps, shortfalls } from '../actions.js';
import { ledgerHealth as computeHealth } from '../health.js';
import { checkAssertions, type AssertionCheck } from '../assertions.js';
import { needSummary } from '../sources.js';
import { categoryUsage } from '../entry.js';
import { structuredRisk } from '../risk.js';
import { periodCoupon } from '../structured.js';
import { accrual, accrualCoupon } from '../rates.js';
import { bondAccountsWithoutTerms, bondMissing, bondTotals, bondViews } from '../bonds.js';
import { computeAllocation, fxSensitivity } from '../allocation.js';
import { sourceEnabled } from '../sources.js';
import { ledgerToday as today } from '../today.js';

/** A bad argument or a refused request: reported to the agent, not a server fault. */
export class InputError extends Error {
  override name = 'InputError';
}

export interface ToolResult {
  summary: string;
  data: Record<string, unknown>;
}

/** Money as a decimal string, two places: what the ledger stores. */
export const amt = (d: D.Dec): string => D.toString(d, 2);
/** Quantities and prices keep their precision, without trailing zeros. */
export const qty = (d: D.Dec): string => {
  const s = D.toString(d);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};
const fmt = (d: D.Dec): string => D.format(d, 0);
export { today };

function isoDate(v: string | undefined, what: string): string | undefined {
  if (v === undefined || v === '') return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new InputError(`${what} must be YYYY-MM-DD`);
  return v;
}

/** An account by id or exact name. Throws with the closest names when there is none. */
export function findAccount(db: DB, ref: string | number): { id: number; name: string; currency: string; asset_class: string; is_closed: number } {
  const byId = typeof ref === 'number' || /^\d+$/.test(String(ref).trim());
  const row = (
    byId
      ? db.prepare('SELECT id, name, currency, asset_class, is_closed FROM accounts WHERE id = ?').get(Number(ref))
      : db.prepare('SELECT id, name, currency, asset_class, is_closed FROM accounts WHERE name = ?').get(String(ref).trim())
  ) as { id: number; name: string; currency: string; asset_class: string; is_closed: number } | undefined;
  if (row) return row;
  const near = byId
    ? []
    : (db.prepare('SELECT name FROM accounts WHERE name LIKE ? ORDER BY is_closed, name LIMIT 5').all(`%${String(ref).trim()}%`) as Array<{ name: string }>).map(
        (r) => r.name,
      );
  throw new InputError(`no account ${JSON.stringify(ref)}${near.length ? `; did you mean: ${near.join(', ')}` : ''} (list_accounts shows them all)`);
}

// ---------------------------------------------------------------------------

export function netWorth(db: DB, args: { as_of?: string }): ToolResult {
  const BASE = baseCurrency(db);
  const asOf = isoDate(args.as_of, 'as_of') ?? today();
  const nw = netWorthFrom(db, asOf);
  const unpriced = nw.positions.filter((p) => !p.priced).map((p) => p.account);
  const incomplete = nw.unconverted.length > 0 || unpriced.length > 0;
  const change = !args.as_of || args.as_of === today() ? lastChange(db) : null;
  const data = {
    as_of: asOf,
    currency: BASE,
    total: amt(nw.total),
    assets: amt(nw.assets),
    liabilities: amt(nw.liabilities),
    incomplete,
    unconverted: nw.unconverted.map((u) => ({ currency: u.currency, native: amt(u.native), accounts: u.accounts })),
    unpriced,
    by_class: nw.byClass.map((c) => ({ code: c.code, name: c.name, kind: c.kind, amount: amt(c.base), share_of_assets: D.toString(c.share, 4) })),
    last_refresh_change: change
      ? {
          at: change.at,
          before: amt(D.parse(change.before)),
          after: amt(D.parse(change.after)),
          change: amt(D.parse(change.after) - D.parse(change.before)),
          buckets: change.buckets.map((b) => ({ kind: b.kind, label: b.label, amount: amt(D.parse(b.amount)) })),
          movers: change.movers.slice(0, 10).map((m) => ({ name: m.name, market: m.label, amount: amt(D.parse(m.amount)) })),
          notes: change.notes,
        }
      : null,
  };
  const warn = incomplete
    ? ` INCOMPLETE: ${nw.unconverted.length ? `no FX rate for ${nw.unconverted.map((u) => u.currency).join(', ')} (counted as nothing)` : ''}${nw.unconverted.length && unpriced.length ? '; ' : ''}${unpriced.length ? `${unpriced.length} position(s) without a price` : ''}. Do not present this total as complete.`
    : '';
  return {
    summary: `Net worth on ${asOf}: ${fmt(nw.total)} ${BASE} (assets ${fmt(nw.assets)}, liabilities ${fmt(nw.liabilities)}).${warn}`,
    data,
  };
}

export function listAccounts(db: DB, args: { include_closed?: boolean; asset_class?: string }): ToolResult {
  const BASE = baseCurrency(db);
  const nw = netWorthFrom(db);
  const pos = new Map(nw.positions.filter((p) => p.accountId !== null).map((p) => [p.accountId!, p]));
  const cash = cashBalances(db, today());
  const fx = fxDetail(db);
  const rows = (
    db
      .prepare(
        `SELECT a.id, a.name, a.currency, a.asset_class, c.name AS class_name, c.kind, a.is_closed
           FROM accounts a LEFT JOIN asset_classes c ON c.code = a.asset_class
          ORDER BY a.is_closed, c.sort, a.name`,
      )
      .all() as Array<{ id: number; name: string; currency: string; asset_class: string; class_name: string | null; kind: string | null; is_closed: number }>
  ).filter((a) => (args.include_closed || !a.is_closed) && (!args.asset_class || a.asset_class === args.asset_class));
  const accounts = rows.map((a) => {
    const p = pos.get(a.id);
    const native = p ? p.native : (cash.get(a.id) ?? D.ZERO);
    const rate = fx.get(a.currency);
    const converted = a.currency === BASE || !!rate || native === D.ZERO;
    return {
      id: a.id,
      name: a.name,
      currency: a.currency,
      asset_class: a.asset_class,
      class_name: a.class_name,
      kind: a.kind,
      closed: a.is_closed === 1,
      balance: amt(native),
      cash: amt(p ? p.cash : native),
      holdings_value: amt(p ? p.holdings : D.ZERO),
      priced: p ? p.priced : true,
      value_in_base: !converted ? null : p ? amt(p.base) : rate ? amt(D.mul(native, rate.rate)) : amt(native),
      converted,
    };
  });
  const unconverted = [...new Set(accounts.filter((a) => !a.converted).map((a) => a.currency))];
  const unpriced = accounts.filter((a) => !a.priced).map((a) => a.name);
  return {
    summary:
      `${accounts.length} account(s)${args.include_closed ? '' : ' (open only; include_closed for the rest)'}.` +
      (unconverted.length ? ` No FX rate for ${unconverted.join(', ')}: those accounts have no ${BASE} value.` : '') +
      (unpriced.length ? ` ${unpriced.length} hold securities without a price.` : ''),
    data: { base_currency: BASE, incomplete: unconverted.length > 0 || unpriced.length > 0, unconverted, unpriced, accounts },
  };
}

export interface SearchArgs {
  from?: string;
  to?: string;
  account?: string;
  category?: string;
  exact_category?: boolean;
  payee?: string;
  text?: string;
  type?: 'income' | 'expense' | 'transfer';
  min_amount?: string;
  max_amount?: string;
  limit?: number;
  cursor?: string;
}

/**
 * A filtered listing of entries (templates excluded, as everywhere). The
 * amount range is on the magnitude in the account's own currency; categories
 * match the subtree (`飲食` matches `飲食:餐廳`) unless exact_category.
 */
export function searchTransactions(db: DB, args: SearchArgs): ToolResult {
  const where = ['t.bill_id IS NULL'];
  const params: Array<string | number> = [];
  const from = isoDate(args.from, 'from');
  const to = isoDate(args.to, 'to');
  if (from) {
    where.push('t.date >= ?');
    params.push(from);
  }
  if (to) {
    where.push('t.date <= ?');
    params.push(to);
  }
  if (args.account) {
    const a = findAccount(db, args.account);
    where.push('(t.account_id = ? OR t.to_account_id = ?)');
    params.push(a.id, a.id);
  }
  if (args.category) {
    if (args.exact_category) {
      where.push('c.full_name = ?');
      params.push(args.category);
    } else {
      where.push('(c.full_name = ? OR c.full_name LIKE ?)');
      params.push(args.category, `${args.category}:%`);
    }
  }
  if (args.payee) {
    where.push('p.name LIKE ?');
    params.push(`%${args.payee}%`);
  }
  if (args.text) {
    where.push("(t.comment LIKE ? OR COALESCE(p.name, '') LIKE ? OR COALESCE(c.full_name, '') LIKE ? OR COALESCE(sec.name, '') LIKE ?)");
    for (let i = 0; i < 4; i++) params.push(`%${args.text}%`);
  }
  if (args.type) {
    where.push('t.type = ?');
    params.push(args.type);
  }
  const minor = (v: string, what: string) => {
    if (!/^\d+(\.\d{1,2})?$/.test(v.trim())) throw new InputError(`${what} must be a positive decimal string like "1200" or "35.50"`);
    return Number(D.toMinor(D.parse(v)));
  };
  if (args.min_amount) {
    where.push('ABS(t.amount) >= ?');
    params.push(minor(args.min_amount, 'min_amount'));
  }
  if (args.max_amount) {
    where.push('ABS(t.amount) <= ?');
    params.push(minor(args.max_amount, 'max_amount'));
  }
  const limit = Math.min(Math.max(1, Math.floor(args.limit ?? 50)), 200);
  const offset = args.cursor ? Number(args.cursor) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw new InputError('cursor must be the next_cursor of a previous call');
  const base = `
      FROM transactions t
      JOIN accounts a ON a.id = t.account_id
      LEFT JOIN accounts ta ON ta.id = t.to_account_id
      LEFT JOIN transaction_splits s ON s.transaction_id = t.id
      LEFT JOIN categories c ON c.id = s.category_id
      LEFT JOIN payees p ON p.id = t.payee_id
      LEFT JOIN trades tr ON tr.transaction_id = t.id
      LEFT JOIN securities sec ON sec.id = tr.security_id
     WHERE ${where.join(' AND ')}`;
  const total = (db.prepare(`SELECT COUNT(DISTINCT t.id) AS n ${base}`).get(...params) as { n: number }).n;
  const rows = db
    .prepare(
      `SELECT t.id, t.date, t.type, t.amount, t.transfer_amount, t.comment, t.origin, t.import_batch, t.from_bill,
              a.id AS account_id, a.name AS account, a.currency,
              ta.id AS to_id, ta.name AS to_name, ta.currency AS to_currency,
              GROUP_CONCAT(DISTINCT c.full_name) AS category, p.name AS payee,
              MIN(tr.type) AS trade_type, MIN(sec.name) AS security, MIN(tr.quantity) AS quantity
        ${base}
        GROUP BY t.id ORDER BY t.date DESC, t.id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Array<{
    id: number;
    date: string;
    type: string;
    amount: number;
    transfer_amount: number | null;
    comment: string | null;
    origin: string;
    import_batch: number | null;
    from_bill: number | null;
    account_id: number;
    account: string;
    currency: string;
    to_id: number | null;
    to_name: string | null;
    to_currency: string | null;
    category: string | null;
    payee: string | null;
    trade_type: string | null;
    security: string | null;
    quantity: string | null;
  }>;
  const transactions = rows.map((r) => ({
    id: r.id,
    date: r.date,
    type: r.type,
    account: { id: r.account_id, name: r.account, currency: r.currency },
    amount: amt(D.fromMinor(r.amount)),
    currency: r.currency,
    to_account: r.to_id ? { id: r.to_id, name: r.to_name, currency: r.to_currency } : null,
    to_amount: r.transfer_amount !== null && r.to_id ? amt(D.fromMinor(r.transfer_amount)) : null,
    category: r.category,
    payee: r.payee,
    memo: r.comment,
    trade: r.trade_type ? { type: r.trade_type, security: r.security, quantity: r.quantity } : null,
    origin: r.origin,
    batch: r.import_batch,
    from_recurring_bill: r.from_bill,
  }));
  const next = offset + rows.length < total ? String(offset + rows.length) : null;
  return {
    summary: `${total} matching entr${total === 1 ? 'y' : 'ies'}; showing ${rows.length} from ${offset}. Amounts are signed as stored: expense negative, income positive, a transfer positive and leaving \`account\`.`,
    data: { matches: total, offset, next_cursor: next, transactions },
  };
}

export function holdings(db: DB, args: { account?: string; include_closed?: boolean }): ToolResult {
  const BASE = baseCurrency(db);
  const accounts = args.account
    ? [findAccount(db, args.account)]
    : (db
        .prepare(
          `SELECT DISTINCT a.id, a.name, a.currency, a.asset_class, a.is_closed
             FROM accounts a JOIN transactions t ON t.account_id = a.id JOIN trades tr ON tr.transaction_id = t.id
            WHERE t.bill_id IS NULL AND tr.type IN ('buy', 'sell', 'add_shares', 'remove_shares')
            ORDER BY a.name`,
        )
        .all() as Array<{ id: number; name: string; currency: string; asset_class: string; is_closed: number }>);
  const fx = fxDetail(db);
  const now = Date.parse(today());
  const out: Array<Record<string, unknown>> = [];
  for (const a of accounts) {
    for (const h of holdingDetails(db, a.id)) {
      if (h.closed && !args.include_closed) continue;
      const rate = h.currency === BASE ? D.parse('1') : (fx.get(h.currency)?.rate ?? null);
      const ageDays = h.priceDate ? Math.round((now - Date.parse(h.priceDate)) / 86400_000) : null;
      out.push({
        account: { id: a.id, name: a.name },
        security_id: h.securityId,
        security: h.name,
        symbol: h.symbol,
        currency: h.currency,
        quantity: qty(h.quantity),
        average_cost: h.averageCost === null ? null : qty(h.averageCost),
        cost_basis: h.costBasis === null ? null : amt(h.costBasis),
        price: h.price === null ? null : qty(h.price),
        price_date: h.priceDate,
        price_source: h.priceSource,
        price_age_days: ageDays,
        stale: ageDays !== null && ageDays > 7,
        unpriced: h.price === null,
        source_disabled: h.sourceDisabled,
        market_value: h.marketValue === null ? null : amt(h.marketValue),
        market_value_base: h.marketValue !== null && rate !== null ? amt(D.mul(h.marketValue, rate)) : null,
        converted: rate !== null,
        unrealised: h.unrealised === null ? null : amt(h.unrealised),
        has_free_shares: h.hasFreeShares,
        closed: h.closed,
      });
    }
  }
  const unpriced = out.filter((h) => h.unpriced).length;
  const stale = out.filter((h) => h.stale).length;
  const disabled = out.filter((h) => h.source_disabled).length;
  const unconverted = [...new Set(out.filter((h) => !h.converted).map((h) => String(h.currency)))];
  return {
    summary:
      `${out.length} holding(s).` +
      (unpriced ? ` ${unpriced} without any price (market value unknown, not zero).` : '') +
      (stale ? ` ${stale} priced more than 7 days ago.` : '') +
      (disabled ? ` ${disabled} quoted from a disabled source (last stored price shown).` : '') +
      (unconverted.length ? ` No FX rate for ${unconverted.join(', ')}.` : ''),
    data: { base_currency: BASE, incomplete: unpriced > 0 || unconverted.length > 0, unconverted, holdings: out },
  };
}

export function spendingByCategory(db: DB, args: { from?: string; to?: string; scope?: 'cashflow' | 'all' }): ToolResult {
  const BASE = baseCurrency(db);
  const to = isoDate(args.to, 'to') ?? today();
  const from = isoDate(args.from, 'from') ?? `${to.slice(0, 7)}-01`;
  if (from > to) throw new InputError('from is after to');
  const r = buildReport(db, { from, to, scope: args.scope ?? 'cashflow' });
  const group = (g: (typeof r.expenseGroups)[number]) => ({
    category: g.top,
    total: amt(g.total),
    count: g.count,
    share: D.toString(g.share, 4),
    children: g.children.map((c) => ({ category: c.name, total: amt(c.total), count: c.count, share: D.toString(c.share, 4) })),
  });
  return {
    summary:
      `${from} to ${to}: income ${fmt(r.income)}, expense ${fmt(r.expense)}, net ${fmt(r.net)} ${BASE}` +
      ` (scope ${r.scope}: ${r.scope === 'cashflow' ? 'cash, bank and card accounts' : 'all accounts'}; each row converted at its own date).` +
      (r.unconverted.length ? ` INCOMPLETE: no FX rate for ${r.unconverted.join(', ')}; those rows are left out.` : ''),
    data: {
      from,
      to,
      scope: r.scope,
      currency: BASE,
      income: amt(r.income),
      expense: amt(r.expense),
      net: amt(r.net),
      incomplete: r.unconverted.length > 0,
      unconverted: r.unconverted,
      expense_by_category: r.expenseGroups.map(group),
      income_by_category: r.incomeGroups.map(group),
      top_payees: r.payees.slice(0, 15).map((p) => ({ payee: p.name, total: amt(p.total), count: p.count })),
    },
  };
}

export function income(db: DB): ToolResult {
  const BASE = baseCurrency(db);
  const rec = incomeReceived(db, 12);
  const received = sumBase(rec.rows);
  const byHolding = new Map<string, { total: D.Dec; count: number }>();
  for (const r of rec.rows) {
    if (r.base === null) continue;
    const e = byHolding.get(r.holding) ?? { total: D.ZERO, count: 0 };
    e.total += r.base;
    e.count++;
    byHolding.set(r.holding, e);
  }
  const events = incomeForecast(db, 12);
  const months = forecastByMonth(events);
  const fUnconv = unconvertedCurrencies(events);
  const total = D.sum(months.map((m) => m.total));
  const contracted = D.sum(months.map((m) => m.contracted));
  const cash = D.sum(months.map((m) => m.cash));
  const incomplete = rec.unconverted.length > 0 || fUnconv.length > 0;
  return {
    summary:
      `Investment income received over the last ${rec.periods.length} month(s) with income: ${fmt(received)} ${BASE}. ` +
      `Expected next 12 months: ${fmt(total)} ${BASE} (${fmt(contracted)} contracted, ${fmt(total - contracted)} projected from the trailing year; ${fmt(cash)} arrives as cash).` +
      (incomplete ? ` INCOMPLETE: no FX rate for ${[...new Set([...rec.unconverted, ...fUnconv])].join(', ')}.` : ''),
    data: {
      currency: BASE,
      incomplete,
      received_12m: {
        periods: rec.periods,
        total: amt(received),
        unconverted: rec.unconverted,
        by_holding: [...byHolding]
          .sort((a, b) => (b[1].total > a[1].total ? 1 : -1))
          .map(([holding, v]) => ({ holding, total: amt(v.total), payments: v.count })),
      },
      forecast_12m: {
        total: amt(total),
        contracted: amt(contracted),
        projected: amt(total - contracted),
        cash: amt(cash),
        unconverted: fUnconv,
        by_month: months.map((m) => ({
          month: m.month,
          total: amt(m.total),
          contracted: amt(m.contracted),
          projected: amt(m.projected),
          cash: amt(m.cash),
          unconverted: m.unconverted,
        })),
      },
    },
  };
}

export function recurringDue(db: DB, args: { days?: number }): ToolResult {
  const days = Math.min(Math.max(0, Math.floor(args.days ?? 14)), 366);
  const due = duePosts(db, { lookaheadDays: days });
  const items = due.map((d) => ({
    bill_id: d.bill.id,
    description: d.bill.comment ?? d.bill.target,
    type: d.bill.type,
    account: { id: d.bill.accountId, name: d.bill.account },
    to_account: d.bill.toAccountId ? { id: d.bill.toAccountId, name: d.bill.toAccount } : null,
    category: d.bill.category,
    amount: amt(d.bill.amount),
    amount_is_blank: d.bill.amount === D.ZERO,
    currency: d.bill.currency,
    date: d.date,
    days: d.days,
    overdue: d.days < 0,
    periods_due: d.periodsDue,
    payments_left: d.bill.numberOfPayments,
    maybe_already_recorded: d.maybeAlreadyRecorded
      ? { id: d.maybeAlreadyRecorded.id, date: d.maybeAlreadyRecorded.date, amount: amt(d.maybeAlreadyRecorded.amount), count: d.maybeAlreadyRecorded.count }
      : null,
  }));
  const overdue = items.filter((i) => i.overdue).length;
  const undone = undonePeriods(db).map((u) => ({ bill_id: u.bill.id, description: u.bill.comment ?? u.bill.target, period: u.period, undone_at: u.undoneAt }));
  return {
    summary:
      `${items.length} recurring item(s) due within ${days} day(s)${overdue ? `, ${overdue} overdue` : ''}. Nothing posts by itself;` +
      ` posting writes the entries (propose_bill_post, then confirm_draft after the user agrees).` +
      (undone.length ? ` ${undone.length} earlier payment(s) were posted and undone; each can be posted again without using a payment (undone_periods).` : ''),
    data: { days, items, undone_periods: undone },
  };
}

export function cashForecast(db: DB, args: { days?: number }): ToolResult {
  const days = Math.min(Math.max(1, Math.floor(args.days ?? 30)), 90);
  const s = shortfalls(db, days);
  const gaps = forecastGaps(db, days);
  const items = s.map((x) => ({
    account: { id: x.accountId, name: x.account },
    currency: x.currency,
    first_negative_date: x.date,
    days: x.days,
    top_up_needed: amt(x.short),
    trigger: x.trigger,
    trigger_amount: amt(x.triggerAmount),
    balance_before: amt(x.before),
    worse_later: x.worse ? { date: x.worse.date, extra: amt(x.worse.extra), days: x.worse.days } : null,
  }));
  const incomplete = gaps.map((g) => ({
    account: { id: g.accountId, name: g.account },
    currency: g.currency,
    card: g.card,
    date: g.date,
    days: g.days,
    amount: amt(g.amount),
    amount_currency: g.cardCurrency,
  }));
  return {
    summary:
      (items.length
        ? `${items.length} cash account(s) go negative within ${days} days if nothing is done: ` +
          items.map((i) => `${i.account.name} on ${i.first_negative_date} (needs ${i.top_up_needed} ${i.currency})`).join('; ') + '.'
        : `No cash account goes negative within ${days} days, counting scheduled bills, card autopays and future-dated entries.`) +
      // In the summary too: an agent reading only that line would otherwise
      // take "nothing goes negative" as complete.
      (incomplete.length
        ? ` Incomplete: ${incomplete.map((g) => `${g.account.name} has a ${g.amount} ${g.amount_currency} debit for ${g.card} on ${g.date} with no rate into ${g.currency}, not counted`).join('; ')}.`
        : ''),
    data: {
      days,
      method: 'Today\'s balance of each cash account walked forward through scheduled bills, card autopays (from the card terms, for what is still owed) and entries already recorded with a future date. "What happens if you do nothing", not a prediction.',
      shortfalls: items,
      incomplete,
    },
  };
}

export function ledgerHealth(db: DB): ToolResult {
  // One implementation with the 帳本健康度 page and the dashboard card (health.ts).
  const h = computeHealth(db);
  const b = h.baseline;
  const counts = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM accounts) AS accounts,
              (SELECT COUNT(*) FROM transactions WHERE bill_id IS NULL) AS entries,
              (SELECT MAX(date) FROM transactions WHERE bill_id IS NULL AND date <= ?) AS last_entry`,
    )
    .get(today()) as { accounts: number; entries: number; last_entry: string | null };
  const baseline = b
    ? {
        status: b.mismatched.length || b.missing.length ? 'changed' : 'ok',
        as_of: b.info.asOf,
        cut_at: b.info.cutAt,
        checked: b.checked,
        mismatched: b.mismatched.map((m) => ({ account: m.account, expected: amt(m.expected), actual: amt(m.actual), delta: amt(m.delta) })),
        missing_accounts: b.missing,
        new_accounts: b.added.length,
      }
    : { status: 'none', note: 'No balance baseline has been cut (npm run baseline).' };
  const problems = h.items.filter((i) => i.status === 'fail' || i.status === 'warn').map((i) => `${i.key}: ${i.summary}`);
  return {
    summary: problems.length
      ? `Ledger health ${h.score.ok}/${h.score.total} ok. ${problems.join('; ')}.`
      : `Ledger health ${h.score.ok}/${h.score.total} ok: baseline green, assertions passing, everything converted and priced.`,
    data: {
      schema_version: userVersion(db),
      accounts: counts.accounts,
      entries: counts.entries,
      last_entry: counts.last_entry,
      score: { ok: h.score.ok, checks: h.score.total },
      checks: h.items.map((i) => ({ key: i.key, label: i.label, status: i.status, summary: i.summary, fix_at: i.href })),
      baseline,
      assertions: {
        meaning: 'User-entered statement balances (account, date, balance). Failing means the ledger disagrees with the bank: a missing, doubled or mistyped entry between the last passing assertion and this date.',
        checked: h.assertions.checked,
        passing: h.assertions.passing,
        failing: h.assertions.failing.map(assertionJson),
      },
      unconverted: h.unconverted.map((u) => ({ currency: u.currency, native: amt(u.native), accounts: u.accounts })),
      unpriced: h.unpriced,
      stale_prices: h.stalePrices,
      disabled_sources: h.disabled.map((n) => ({ source: n.source, label: n.label, needed_for: needSummary(n) })),
      stale_fx: h.staleFx.map((s) => ({ currency: s.currency, rate_date: s.date, source: s.source })),
      base_currency: h.baseCurrency,
      fx_history_gaps: h.fxGaps.map((g) => ({ currency: g.currency, first_used: g.firstUse, first_rate: g.firstRate })),
      possible_duplicates: h.duplicates,
      amount_drifts: h.drifts,
      uncategorised: h.uncategorised,
      unmapped_roles: h.unmappedRoles.map((r) => ({ role: r.key, label: r.label, used_by: r.usedBy })),
      overdue_bills: h.overdueBills,
    },
  };
}

function assertionJson(a: AssertionCheck) {
  return {
    id: a.id,
    account: { id: a.accountId, name: a.account },
    currency: a.currency,
    date: a.date,
    expected: amt(a.expected),
    actual: amt(a.actual),
    delta: amt(a.delta),
    ok: a.ok,
    source: a.source,
    note: a.note,
    last_passing_date: a.lastGoodDate,
  };
}

export function listAssertions(db: DB, args: { account?: string | number }): ToolResult {
  const acc = args.account !== undefined && args.account !== '' ? findAccount(db, args.account) : null;
  const s = checkAssertions(db, acc ? { accountId: acc.id } : {});
  return {
    summary: s.checked
      ? `${s.checked} balance assertion(s)${acc ? ` on ${acc.name}` : ''}: ${s.passing} passing, ${s.failing.length} failing.` +
        (s.failing.length ? ` Failing: ${s.failing.map((f) => `${f.account} ${f.date} (ledger ${amt(f.actual)} vs statement ${amt(f.expected)} ${f.currency})`).join('; ')}.` : '')
      : 'No balance assertions yet. The user adds them on an account page (statement balance on a date).',
    data: {
      meaning: 'expected = the balance the user copied from a statement; actual = the ledger balance at the end of that day, same currency and sign convention (card debt negative; investment accounts: cash only).',
      assertions: s.all.map(assertionJson),
    },
  };
}

export function listCategories(db: DB, args: { include_hidden?: boolean; query?: string }): ToolResult {
  const q = (args.query ?? '').trim().toLowerCase();
  const cats = categoryUsage(db)
    .filter((c) => (args.include_hidden || !c.hidden) && (!q || c.fullName.toLowerCase().includes(q)))
    .map((c) => ({ id: c.id, name: c.fullName, uses: c.uses, last_used: c.lastUsed, hidden: c.hidden, is_parent: c.isParent }));
  return {
    summary: `${cats.length} categor${cats.length === 1 ? 'y' : 'ies'}. Use the full name (parent:child) when proposing an entry; unknown names are refused, never created.`,
    data: { categories: cats },
  };
}

export function listPayees(db: DB, args: { query?: string; limit?: number }): ToolResult {
  const limit = Math.min(Math.max(1, Math.floor(args.limit ?? 100)), 500);
  const rows = db
    .prepare(
      `SELECT p.id, p.name, COUNT(t.id) AS uses, MAX(t.date) AS last_used
         FROM payees p LEFT JOIN transactions t ON t.payee_id = p.id AND t.bill_id IS NULL
        WHERE (? = '' OR p.name LIKE ?)
        GROUP BY p.id ORDER BY uses DESC, p.name LIMIT ?`,
    )
    .all(args.query ?? '', `%${args.query ?? ''}%`, limit) as Array<{ id: number; name: string; uses: number; last_used: string | null }>;
  return {
    summary: `${rows.length} payee(s), most used first. A payee name not in this list is created when an entry using it is confirmed.`,
    data: { payees: rows },
  };
}

// ---------------------------------------------------------------------------
// Investments: the 結構型商品, 債券 and 資產配置 pages' own figures. Each value
// below is a field of the engine result the page renders; this only formats it.

/** A ratio or rate as a decimal-string fraction ("0.056250" = 5.625%). */
const frac = (d: D.Dec | null): string | null => (d === null ? null : D.toString(d, 6));
const pctText = (d: D.Dec, dp = 1): string => `${D.toString(D.mul(d, D.parse('100')), dp)}%`;

export function structuredNotes(db: DB): ToolResult {
  const BASE = baseCurrency(db);
  const r = structuredRisk(db);
  const names = new Map(
    (db.prepare('SELECT id, name FROM accounts').all() as Array<{ id: number; name: string }>).map((a) => [a.id, a.name]),
  );
  const notes = r.notes.map((n) => {
    const p = n.product;
    return {
      code: p.code,
      name: p.name,
      kind: p.kind,
      account: { id: p.account_id, name: names.get(p.account_id) ?? null },
      issuer: p.issuer,
      currency: p.currency,
      principal: amt(n.principal),
      principal_base: n.principalBase === null ? null : amt(n.principalBase),
      coupon_rate: p.coupon_rate,
      coupon_frequency: p.coupon_frequency,
      knockout_level: p.knockout_level,
      conversion_level: p.conversion_level,
      observation_start: p.observation_start,
      maturity_date: p.maturity_date,
      status: n.status,
      worst_underlying: n.worst?.symbol ?? null,
      buffer_to_conversion: frac(n.bufferToConversion),
      below_conversion: frac(n.belowConversion),
      next_coupon: n.nextCoupon ? { date: n.nextCoupon.date, amount: amt(n.nextCoupon.amount), currency: p.currency } : null,
      underlyings: n.underlyings.map((u, i) => ({
        name: u.name,
        symbol: u.symbol,
        priced: !n.unpricedLegs.includes(u.symbol),
        initial_price: u.initialPrice === null ? null : qty(u.initialPrice),
        last_price: u.lastPrice === null ? null : qty(u.lastPrice),
        last_date: u.lastDate,
        vs_initial: frac(u.ratio),
        buffer_to_conversion: frac(n.buffers[i] ?? null),
        to_knockout: frac(u.toKo),
        knocked_out: u.locked,
        knocked_out_on: u.lockedOn,
        days_without_close: u.missingCloses,
      })),
    };
  });
  const missingFixings: string[] = [];
  const rangeAccruals = r.rangeAccruals.map((x) => {
    const p = x.product;
    const cap = periodCoupon(p);
    const a =
      p.kind === 'range_accrual' && p.accrual_strike && p.first_coupon_date && p.coupon_frequency && cap
        ? accrual(db, { series: p.accrual_series ?? undefined, strike: p.accrual_strike, firstCoupon: p.first_coupon_date, frequency: p.coupon_frequency })
        : null;
    const c = a && cap ? accrualCoupon(cap, a) : null;
    if (p.kind === 'range_accrual' && (!c || c.missingFixings > 0)) missingFixings.push(p.code);
    return {
      code: p.code,
      name: p.name,
      kind: p.kind,
      account: { id: p.account_id, name: names.get(p.account_id) ?? null },
      currency: p.currency,
      principal: amt(x.principal),
      principal_base: x.principalBase === null ? null : amt(x.principalBase),
      principal_protected: p.principal_protected === 1,
      coupon_rate: p.coupon_rate,
      coupon_condition: p.coupon_condition,
      next_coupon_date: x.nextCoupon,
      maturity_date: p.maturity_date,
      current_period:
        a && c && cap
          ? {
              start: a.periodStart,
              end: a.periodEnd,
              total_days: a.totalDays,
              accruing_days: a.accruingDays,
              non_accruing_days: a.nonAccruingDays,
              estimated_days: a.estimatedDays,
              elapsed_days_without_fixing: a.unknownDays,
              future_days: a.futureDays,
              strike: frac(a.strike),
              latest_fixing: a.latest ? { date: a.latest.date, rate: D.toString(a.latest.rate, 6), estimated: a.latest.estimated } : null,
              coupon_cap: amt(cap),
              coupon_min: amt(c.min),
              coupon_max: amt(c.max),
              coupon_likely: c.likely === null ? null : amt(c.likely),
              coupon_likely_basis:
                c.likely === null
                  ? 'unavailable: no day of this period has a fixing yet, so only the range min..max is known'
                  : `the cap scaled by the share of the ${a.accruingDays + a.nonAccruingDays} resolved days that accrued`,
            }
          : null,
    };
  });
  const partlyPriced = r.notes.filter((n) => n.unpricedLegs.length > 0).map((n) => n.product.code);
  const noConversion = r.notes.filter((n) => n.underlyings.length && !n.product.conversion_level).map((n) => n.product.code);
  const noUnderlyings = r.notes.filter((n) => n.status === 'no_underlyings').map((n) => ({ account_id: n.product.account_id, code: n.product.code }));
  const partialExposure = r.exposure.filter((e) => e.linkedUnconverted.length > 0 || e.directUnknown).map((e) => e.symbol);
  const lockUnknown = r.notes.filter((n) => n.underlyings.some((u) => u.locked === null)).map((n) => n.product.code);
  const incomplete = r.unconverted.length > 0 || lockUnknown.length > 0 || partlyPriced.length > 0 || noConversion.length > 0 || noUnderlyings.length > 0 || r.stressExcluded.length > 0 || missingFixings.length > 0 || partialExposure.length > 0;
  // The closest note to conversion, among those whose every underlying has a price.
  const nearest = r.notes
    .filter((n) => n.unpricedLegs.length === 0 && n.bufferToConversion !== null)
    .reduce<(typeof r.notes)[number] | null>((a, b) => (a === null || b.bufferToConversion! < a.bufferToConversion! ? b : a), null);
  const nearestText = !nearest
    ? ''
    : nearest.belowConversion !== null
      ? ` ${nearest.product.code}: worst name ${nearest.worst?.symbol} is ${pctText(nearest.belowConversion)} below its conversion price (breached).`
      : nearest.bufferToConversion! === D.ZERO
        ? ` ${nearest.product.code}: worst name ${nearest.worst?.symbol} is at its conversion price.`
        : ` Closest to conversion: ${nearest.product.code}, worst name ${nearest.worst?.symbol} can fall ${pctText(nearest.bufferToConversion!)} before reaching its conversion price (status ${nearest.status}).`;
  return {
    summary:
      `${notes.length} FCN(s) and ${rangeAccruals.length} range-accrual/other note(s) outstanding, principal ${fmt(r.totalPrincipalBase)} ${BASE}.` +
      nearestText +
      (r.unconverted.length ? ` INCOMPLETE: no FX rate for ${r.unconverted.join(', ')}; those notes and holdings are left out of every ${BASE} figure.` : '') +
      (partlyPriced.length ? ` INCOMPLETE: ${partlyPriced.join(', ')} have underlyings without a price: their risk is unknown, not safe.` : '') +
      (lockUnknown.length ? ` INCOMPLETE: ${lockUnknown.join(', ')} have an underlying of which it cannot be told whether it has knocked out (knocked_out null: a day since the observation began has no close, or the initial price is missing); that is not "no".` : '') +
      (noUnderlyings.length ? ` INCOMPLETE: ${noUnderlyings.map((n) => n.code).join(', ')} list no underlyings in their terms: no worst name, no buffer and no stress loss.` : '') +
      (noConversion.length ? ` INCOMPLETE: ${noConversion.join(', ')} have no conversion level in their terms: no buffer and no stress loss.` : '') +
      (missingFixings.length ? ` INCOMPLETE: ${missingFixings.join(', ')} lack reference-rate fixings for elapsed days; the coupon range is wide until they arrive.` : '') +
      (partialExposure.length ? ` Exposure to ${partialExposure.join(', ')} is partial (a note without an FX rate, or held shares without a price).` : ''),
    data: {
      base_currency: BASE,
      incomplete,
      unconverted: r.unconverted,
      partly_priced_notes: partlyPriced,
      notes_with_unknown_knockout: lockUnknown,
      notes_without_conversion_level: noConversion,
      notes_without_underlyings: noUnderlyings,
      range_accruals_missing_fixings: missingFixings,
      total_principal_base: amt(r.totalPrincipalBase),
      fcns: notes,
      range_accruals: rangeAccruals,
      stress_test_excluded: r.stressExcluded,
      stress_test: r.stress.map((s) => ({ shock: D.toString(D.parse(String(s.shock)), 2), breached: s.breached, loss_base: amt(s.lossBase) })),
      stress_test_note:
        'Every underlying falls by `shock` from today at once; loss_base is the delivery-day loss of the notes whose worst name would end below its conversion price (principal x (1 - ratio / conversion level)), in the base currency. Notes in stress_test_excluded (an unpriced underlying, no FX rate or no conversion level) are in no row. An early knock-out removes that risk.',
      underlying_exposure: r.exposure.map((e) => ({
        symbol: e.symbol,
        name: e.name,
        direct_base: e.directUnknown ? null : amt(e.directBase),
        direct_base_known_part: amt(e.directBase),
        linked_base: amt(e.linkedBase),
        linked_notes_without_rate: e.linkedUnconverted,
        total_base: e.directUnknown || e.linkedUnconverted.length ? null : amt(e.totalBase),
        total_base_known_part: amt(e.totalBase),
        notes: e.notes,
      })),
      underlying_exposure_note:
        'Worst-of notes: each note counts in full for every name it references, so these totals answer "how much is touched if this one stock falls" and must not be added up. direct_base is null when shares are held but have no price or rate; total_base is null when any part is unknown (the *_known_part fields are floors).',
    },
  };
}

export function bonds(db: DB): ToolResult {
  const BASE = baseCurrency(db);
  const bs = bondViews(db);
  const publicOn = sourceEnabled('public');
  const schedule = bondCouponForecast(incomeForecast(db, 12));
  const withoutTerms = bondAccountsWithoutTerms(db);
  const out = bs.map((b) => {
    const coupons = schedule.get(b.account_id);
    const missing = bondMissing(b);
    return {
      account: { id: b.account_id, name: b.account },
      issuer: b.issuer,
      identifier: b.identifier,
      currency: b.currency,
      face: amt(b.face),
      cost: amt(b.cost),
      coupon_rate: b.coupon_rate,
      coupon_frequency: b.coupon_frequency,
      coupon_stepped: !!b.coupon_stepped,
      maturity_date: b.maturity_date,
      years_to_maturity: b.yearsToMaturity === null ? null : b.yearsToMaturity.toFixed(2),
      market_price: b.market_price,
      market_price_date: b.market_price_date,
      price_source_disabled: !!b.quote_url && !publicOn,
      market_value: b.marketValue === null ? null : amt(b.marketValue),
      unrealised: b.unrealised === null ? null : amt(b.unrealised),
      current_yield: frac(b.currentYield),
      ytm: frac(b.ytm),
      annual_coupon: b.annualIncome === null ? null : amt(b.annualIncome),
      coupons_received: amt(b.couponsReceived),
      // Unknown without a coupon rate: the forecast leaves such a bond out, which is not "pays nothing".
      next_12m_coupons:
        b.annualIncome === null
          ? null
          : {
              total: amt(coupons?.total ?? D.ZERO),
              payments: (coupons?.payments ?? []).map((e) => ({ date: e.date, amount: amt(e.amount), basis: e.basis, step_up: !!e.stepUp })),
              schedule_known: !!b.maturity_date || !!coupons,
            },
      missing,
      terms_source: b.source,
    };
  });
  const totals = [...bondTotals(bs)].map(([currency, e]) => ({
    currency,
    bonds: e.bonds,
    priced: e.priced,
    with_coupon_rate: e.withCoupon,
    cost: amt(e.cost),
    market_value: amt(e.mv),
    unrealised: amt(e.unrealised),
    annual_coupon: amt(e.income),
    coupons_received: amt(e.coupons),
  }));
  const incompleteBonds = out.filter((b) => b.missing.length > 0).map((b) => b.account.name);
  const incomplete = incompleteBonds.length > 0 || withoutTerms.length > 0;
  return {
    summary:
      `${out.length} bond(s) with terms.` +
      totals.map((t) => ` ${t.currency}: cost ${t.cost}, market value ${t.market_value}, annual coupon ${t.annual_coupon}.`).join('') +
      (withoutTerms.length ? ` INCOMPLETE: ${withoutTerms.length} bond account(s) have no terms yet (${withoutTerms.map((a) => a.name).join(', ')}) and are not in any figure.` : '') +
      (incompleteBonds.length ? ` INCOMPLETE: ${incompleteBonds.join(', ')} lack terms (see missing): an unknown coupon rate is null, not zero, and an unpriced bond counts at cost in the totals.` : ''),
    data: {
      base_currency: BASE,
      incomplete,
      accounts_without_terms: withoutTerms.map((a) => ({ id: a.id, name: a.name, currency: a.currency })),
      bonds: out,
      totals_by_currency: totals,
      totals_note: 'market_value and unrealised per currency count a bond with no market price at its cost, as the bonds page does (`priced` says how many had a price); annual_coupon sums only the bonds whose coupon rate is known (`with_coupon_rate`).',
    },
  };
}

export function allocation(db: DB, args: { top?: number }): ToolResult {
  const BASE = baseCurrency(db);
  const a = computeAllocation(db);
  const fxs = fxSensitivity(a, BASE);
  const top = Math.min(Math.max(1, Math.floor(args.top ?? 20)), 200);
  const c = a.concentration;
  const incomplete = a.unconverted.length > 0 || a.unpriced.length > 0;
  return {
    summary:
      `Allocation on ${a.asOf}: assets ${fmt(a.assets)} ${BASE}, net worth ${fmt(a.netWorth)} ${BASE}. ` +
      `Foreign-currency net exposure ${fmt(fxs.foreignNet)} ${BASE}` +
      (fxs.shareOfNetWorth !== null ? ` (${pctText(fxs.shareOfNetWorth)} of net worth)` : '') +
      `; a ${BASE} rise of ${fxs.drops.map((d) => pctText(D.parse(d.rise), 0)).join(' / ')} lowers net worth by ${fxs.drops.map((d) => fmt(d.loss)).join(' / ')} ${BASE}.` +
      (a.unconverted.length ? ` INCOMPLETE: no FX rate for ${a.unconverted.join(', ')}; those positions are left out of every figure and share.` : '') +
      (a.unpriced.length ? ` INCOMPLETE: ${a.unpriced.length} holding(s) have no price (${a.unpriced.map((u) => u.security).join(', ')}) and are left out of every figure and share.` : ''),
    data: {
      as_of: a.asOf,
      base_currency: BASE,
      incomplete,
      unconverted: a.unconverted,
      unpriced: a.unpriced.map((u) => ({ security: u.security, security_id: u.securityId, account: { id: u.accountId, name: u.account }, quantity: qty(u.quantity), currency: u.currency })),
      assets: amt(a.assets),
      net_worth: amt(a.netWorth),
      by_class: a.byClass.map((x) => ({ key: x.key, label: x.label, amount: amt(x.base), share_of_assets: frac(x.share) })),
      by_market: a.byMarket.map((x) => ({ key: x.key, label: x.label, amount: amt(x.base), share: frac(x.share) })),
      market_total: amt(a.marketTotal),
      by_currency: a.byCurrency.map((x) => {
        const noRate = x.currency !== BASE && !x.rateSource;
        return {
          currency: x.currency,
          native_assets: amt(x.nativeAssets),
          native_liabilities: amt(x.nativeLiabilities),
          native_net: amt(x.nativeNet),
          rate: x.currency === BASE ? '1' : noRate ? null : qty(x.rate),
          rate_date: noRate ? null : x.rateDate || null,
          rate_source: noRate ? null : x.rateSource || null,
          assets: noRate ? null : amt(x.assets),
          liabilities: noRate ? null : amt(x.liabilities),
          net: noRate ? null : amt(x.net),
          share_of_assets: noRate ? null : frac(x.shareOfAssets),
          share_of_net_worth: noRate ? null : frac(x.shareOfNetWorth),
        };
      }),
      fx_sensitivity: {
        foreign_net: amt(fxs.foreignNet),
        share_of_net_worth: frac(fxs.shareOfNetWorth),
        base_currency_rises: fxs.drops.map((d) => ({ rise: d.rise, net_worth_change: amt(-d.loss) })),
        note: `Net worth held outside ${BASE} (liabilities netted) times the rise, as the allocation page states it; a rise of ${BASE} against every other currency at once. A negative change is a fall.`,
      },
      top_positions: a.exposures.slice(0, top).map((e) => ({ label: e.label, detail: e.detail ?? null, amount: amt(e.base), share_of_assets: frac(e.share) })),
      positions: a.exposures.length,
      concentration: a.exposures.length
        ? { top1: frac(c.top1), top5: frac(c.top5), top10: frac(c.top10), hhi: frac(c.hhi), effective_positions: D.toString(c.effectiveN, 2) }
        : null,
    },
  };
}
