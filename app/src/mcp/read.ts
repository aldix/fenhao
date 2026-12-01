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
import { forecastByMonth, incomeForecast, incomeReceived, sumBase, unconvertedCurrencies } from '../income.js';
import { duePosts } from '../recurring.js';
import { forecastGaps, shortfalls } from '../actions.js';
import { ledgerHealth as computeHealth } from '../health.js';
import { checkAssertions, type AssertionCheck } from '../assertions.js';
import { needSummary } from '../sources.js';
import { categoryUsage } from '../entry.js';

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
export const today = (): string => new Date().toISOString().slice(0, 10);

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
    maybe_already_recorded: d.maybeAlreadyRecorded
      ? { id: d.maybeAlreadyRecorded.id, date: d.maybeAlreadyRecorded.date, amount: amt(d.maybeAlreadyRecorded.amount), count: d.maybeAlreadyRecorded.count }
      : null,
  }));
  const overdue = items.filter((i) => i.overdue).length;
  return {
    summary:
      `${items.length} recurring item(s) due within ${days} day(s)${overdue ? `, ${overdue} overdue` : ''}. Nothing posts by itself;` +
      ` posting writes the entries (propose_bill_post, then confirm_draft after the user agrees).`,
    data: { days, items },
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
              (SELECT MAX(date) FROM transactions WHERE bill_id IS NULL AND date <= date('now')) AS last_entry`,
    )
    .get() as { accounts: number; entries: number; last_entry: string | null };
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
