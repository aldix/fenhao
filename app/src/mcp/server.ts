/**
 * The MCP tool layer: one server definition, two transports (stdio.ts and
 * http.ts). Read tools are always registered; write tools only for a principal
 * that may write (an HTTP token with scope 'write', or stdio started with
 * --allow-write), and each write handler checks that again.
 *
 * Every call is logged (agent_calls: who, tool, ok/error/refused; no arguments,
 * no amounts). Results carry a short human summary and the structured JSON.
 */
// i18n-ignore-file: tool descriptions are for agents, in English; the Chinese in them names pages and examples of ledger data.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { DB } from '../db.js';
import * as R from './read.js';
import * as W from './drafts.js';
import * as C from './changes.js';
import { logCall, type Principal } from './tokens.js';

export const SERVER_NAME = 'fenhao';
export const SERVER_VERSION = '0.1.0';

export const INSTRUCTIONS = `Fenhao (分毫) is the user's personal ledger: accounts, transactions, investments, net worth.

Investments: structured_notes, bonds and allocation return the figures the corresponding pages show. Fenhao computes figures; it does not give investment advice. If you suggest what to do, say that it is your own judgement based on these figures.

Reading: every amount is a decimal string with its currency; never do arithmetic in floating point on them. When a result says "incomplete", "unconverted" or "unpriced", say so to the user instead of presenting the figure as complete -- a missing FX rate or price is not zero. Signs are as stored: expense negative, income positive, a transfer positive and leaving its account.

Writing (only when write tools are available) is two-phase and nothing is written until the user approves:
1. propose_entry / propose_entries / propose_bill_post / propose_trade / propose_dividend / propose_edit / propose_delete validates with the app's own rules and returns a draft_id and a preview: the entries as they would be stored (or, for an edit, before and after; for a delete, what goes), each account's balance after, holdings for a trade, and warnings (possible duplicate, unusual amount, dated before the balance baseline, new payee, a funding transfer dropped because the account already holds the cash, a mortgage payment whose rows no longer add up).
2. Show the user the full preview, including every warning, and ask for explicit approval.
3. Only after the user says yes, call confirm_draft(draft_id). Never confirm a draft the user has not seen and approved, and never set allow_history_change without asking them. Otherwise call discard_draft.
A confirmed draft is one batch; undo_batch(batch_id) reverses it (an edit is put back as it was, a deleted entry comes back with its id). Categories must be existing full names (list_categories); unknown ones are refused, not created. Investment accounts are containers: a buy is cash moving into the account (funding_account) plus the purchase inside it.`;

export interface McpContext {
  principal: Principal;
  /** Runs fn with an open ledger; stdio opens one per call, HTTP one per request. */
  withDb<T>(fn: (db: DB) => T): T;
}

type Result = { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };

function reply(r: R.ToolResult): Result {
  return { content: [{ type: 'text', text: r.summary }, { type: 'text', text: JSON.stringify(r.data) }], structuredContent: r.data };
}

function failure(message: string): Result {
  return { content: [{ type: 'text', text: message }], isError: true };
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const decimal = z.string().describe('A decimal string, e.g. "1200" or "35.50". Never a JSON number.');
const accountRef = z.string().describe('Account id or exact account name (list_accounts)');

const entryShape = {
  type: z.enum(['expense', 'income', 'transfer']),
  account: accountRef,
  amount: decimal.describe('Positive magnitude as a decimal string (the sign follows from type)'),
  date: date.optional().describe('YYYY-MM-DD; defaults to today'),
  to_account: accountRef.optional().describe('Transfers only: where the money goes'),
  to_amount: decimal.optional().describe('Transfers between currencies: the amount received, in the destination currency (required then)'),
  category: z.string().optional().describe('Existing full category name, e.g. "飲食:餐廳" (not for transfers)'),
  payee: z.string().optional().describe('Payee name; created on confirm if new'),
  memo: z.string().max(500).optional(),
  currency: z.string().optional().describe('Optional check: refuse if the account is not in this currency'),
};

export function buildServer(ctx: McpContext): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  const p = ctx.principal;

  /** Register a tool whose handler is logged and whose errors become tool errors. */
  const tool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    write: boolean,
    run: (db: DB, args: z.infer<z.ZodObject<S>>) => R.ToolResult,
  ) => {
    server.registerTool(
      name,
      {
        description,
        inputSchema: shape,
        annotations: write
          ? { readOnlyHint: false, destructiveHint: name === 'undo_batch', idempotentHint: false, openWorldHint: false }
          : { readOnlyHint: true, openWorldHint: false },
      },
      // The SDK's callback type is generic over the shape; the args are validated by it.
      (async (args: z.infer<z.ZodObject<S>>) =>
        ctx.withDb((db) => {
          if (write && !p.canWrite) {
            logCall(db, p, name, 'refused');
            return failure('This connection is read-only. Writing needs a read+write token, or the stdio server started with --allow-write.');
          }
          try {
            const r = run(db, args);
            logCall(db, p, name, 'ok');
            return reply(r);
          } catch (e) {
            const input = e instanceof R.InputError;
            logCall(db, p, name, input ? 'refused' : 'error');
            // Only a fault of the server goes to its log; a refused argument is the agent's to fix.
            if (!input) console.error(`mcp ${name}:`, e);
            return failure(e instanceof Error ? e.message : String(e));
          }
        })) as never,
    );
  };

  // Read tools.
  tool('net_worth', 'Net worth in the base currency: total, assets, liabilities, by asset class, flags for anything unconverted or unpriced, and the FX/price decomposition of the last quote refresh.', { as_of: date.optional() }, false, (db, a) => R.netWorth(db, a));
  tool('list_accounts', 'Accounts with balance (own currency), value in the base currency, asset class and flags. Open accounts only unless include_closed.', { include_closed: z.boolean().optional(), asset_class: z.string().optional() }, false, (db, a) => R.listAccounts(db, a));
  tool(
    'search_transactions',
    'Entries filtered by date range, account, category (subtree unless exact_category), payee, free text, type and amount range (magnitude, account currency). Newest first, paged with limit/cursor.',
    {
      from: date.optional(),
      to: date.optional(),
      account: accountRef.optional(),
      category: z.string().optional(),
      exact_category: z.boolean().optional(),
      payee: z.string().optional(),
      text: z.string().optional(),
      type: z.enum(['income', 'expense', 'transfer']).optional(),
      min_amount: decimal.optional(),
      max_amount: decimal.optional(),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().optional(),
    },
    false,
    (db, a) => R.searchTransactions(db, a),
  );
  tool('holdings', 'Securities held: quantity, average cost, price with its date and source, stale/unpriced/disabled-source flags, market value in own and base currency.', { account: accountRef.optional(), include_closed: z.boolean().optional() }, false, (db, a) => R.holdings(db, a));
  tool('spending_by_category', 'Income and expense by category for a period (default: this month to date), converted at each entry\'s own date; scope cashflow (cash, bank, card accounts) or all.', { from: date.optional(), to: date.optional(), scope: z.enum(['cashflow', 'all']).optional() }, false, (db, a) => R.spendingByCategory(db, a));
  tool('income', 'Investment income: received over the last 12 months (by holding) and expected over the next 12 (contracted vs projected, cash vs accruing).', {}, false, (db) => R.income(db));
  tool('recurring_due', 'Recurring bills due within N days (default 14), overdue ones included, with a hint when the payment may already have been entered by hand.', { days: z.number().int().min(0).max(366).optional() }, false, (db, a) => R.recurringDue(db, a));
  tool('cash_forecast', 'Cash accounts that go negative within N days (default 30) if nothing is done: date, amount to top up, and the item that tips it over.', { days: z.number().int().min(1).max(90).optional() }, false, (db, a) => R.cashForecast(db, a));
  tool('ledger_health', 'Health of the ledger, the same checks as the 帳本健康度 page: balance-baseline check (did history change), the user\'s balance assertions (does the ledger agree with bank statements), unmapped category roles, unconverted currencies, unpriced or stale positions, disabled quote sources, stale FX, possible duplicates, uncategorised entries, overdue recurring bills.', {}, false, (db) => R.ledgerHealth(db));
  tool('list_assertions', 'Balance assertions: statement balances the user recorded (account, date, balance) with the ledger balance on that date and the difference. Optionally for one account.', { account: accountRef.optional() }, false, (db, a) => R.listAssertions(db, a));
  tool('list_categories', 'Categories with full names and usage. Entries must use an existing full name.', { query: z.string().optional(), include_hidden: z.boolean().optional() }, false, (db, a) => R.listCategories(db, a));
  tool(
    'structured_notes',
    'Structured notes, the same figures as the 結構型商品 page: for each outstanding FCN the principal, coupon, knock-out and conversion levels, status (safe/watch/danger/breached, or unpriced/no_conversion_level/no_underlyings when the risk cannot be measured), the worst underlying and how far it can still fall before the conversion price (buffer_to_conversion, a fraction; below_conversion is the discount to that price once breached), each underlying against its initial price and whether it has closed at the knock-out level since the observation began (knocked_out; null, with days_without_close, when a missing close leaves that open), and the next coupon; for range accruals the current period\'s accruing days and the coupon estimate (min/max/likely); a stress test with every underlying falling together (notes with an unpriced underlying sit out, listed in stress_test_excluded); and the combined exposure to each underlying (direct shares plus linked notes). Ratios are decimal-string fractions ("0.056250" = 5.625%). Unpriced underlyings, missing closes, missing FX rates and missing rate fixings set incomplete; an unknown figure is null, never zero.',
    {},
    false,
    (db) => R.structuredNotes(db),
  );
  tool(
    'bonds',
    'Bonds, the same figures as the 債券 page: face, cost, coupon, maturity, market price and value, unrealised gain, current yield and YTM (fractions), coupons received, the coupons expected over the next 12 months (contracted or projected), what is missing (maturity, price, coupon rate; an unknown coupon is null, not zero), bond accounts with no terms yet, and totals per currency.',
    {},
    false,
    (db) => R.bonds(db),
  );
  tool(
    'allocation',
    'Asset allocation, the same figures as the 資產配置 page: by asset class, by market (listed securities only), currency exposure in native and base amounts with liabilities netted, how much net worth falls if the base currency rises 5/10/20%, the largest positions and concentration (top 1/5/10 share, HHI, effective number of positions). Holdings without a price and currencies without a rate are listed and left out of every figure, and set incomplete.',
    { top: z.number().int().min(1).max(200).optional().describe('How many of the largest positions to list (default 20)') },
    false,
    (db, a) => R.allocation(db, a),
  );
  tool('list_payees', 'Payees, most used first.', { query: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }, false, (db, a) => R.listPayees(db, a));

  if (p.canWrite) {
    tool(
      'propose_entry',
      'Propose ONE expense, income or transfer. Writes nothing: validates with the app\'s own rules and returns a draft_id, the entry as it would be stored, balances after and warnings. Show the preview to the user and get explicit approval before confirm_draft.',
      entryShape,
      true,
      (db, a) => W.proposeEntries(db, p, [a]),
    );
    tool(
      'propose_entries',
      'Propose several entries (up to 50) as one draft, confirmed and undone as one batch. Writes nothing; same preview and rules as propose_entry.',
      { entries: z.array(z.object(entryShape)).min(1).max(W.MAX_ENTRIES) },
      true,
      (db, a) => W.proposeEntries(db, p, a.entries),
    );
    tool(
      'propose_bill_post',
      'Propose posting one payment of a recurring bill (recurring_due lists them): the same entries the 過帳 button writes (a mortgage as three legs, a fund purchase with its buy when quantity/price are given). Each scheduled date is posted once and uses one of the bill\'s remaining payments; one that was undone while later ones stand (undone_periods) can be posted again without using another. The preview shows the schedule before and after, and price_check for a fund purchase (as propose_trade does). Writes nothing.',
      {
        bill_id: z.number().int(),
        period: date.optional().describe('Which payment: its scheduled date. Defaults to the bill\'s next date; required when the payment was made on another day'),
        date: date.optional().describe('The day it was paid. Defaults to the scheduled date'),
        amount: decimal.optional().describe('This period\'s actual amount, when it differs from the template; in the account\'s own currency'),
        to_amount: decimal.optional().describe('What a transfer adds to the other account, when that is a different figure (another currency, a fee on the way)'),
        quantity: decimal.optional().describe('Units of the fund purchase the payment is for, as on the statement. Give it with price, or leave out both to post the debit alone'),
        price: decimal.optional().describe('Price per unit, in the currency of the fund\'s account'),
        commission: decimal.optional().describe('Fee of the purchase, only with quantity and price'),
      },
      true,
      (db, a) => W.proposeBillPost(db, p, a),
    );
    tool(
      'propose_trade',
      'Propose a trade in an investment account: buy, sell, add_shares (bonus or transferred-in shares, no cost) or remove_shares. The amount is quantity x price, plus fee and tax on a buy, less them on a sell. funding_account (a bank in the same currency) writes the cash leg too, as the entry form\'s 資金來源 does: money in for a buy, proceeds out for a sell. If the account already holds enough cash for a buy, the funding leg is dropped with a warning (the double-debit trap) unless force_funding. Selling or removing more shares than held on that date is refused. The price of a fund buy is compared with the fund\'s last quote on or before that day: price_check in the preview, with a warning when it is below half or above twice the quote or could not be compared. Writes nothing.',
      {
        account: accountRef.describe('The investment account (list_accounts; equity, fund, bond or structured)'),
        security: z.union([z.string(), z.number().int()]).describe('Security id, quote symbol or exact name (holdings)'),
        action: z.enum(['buy', 'sell', 'add_shares', 'remove_shares']),
        quantity: decimal.describe('Shares or units, a positive decimal string'),
        price: decimal.optional().describe('Price per share in the account currency; required for buy and sell'),
        fee: decimal.optional().describe('Broker fee (buy and sell)'),
        tax: decimal.optional().describe('Transaction tax (usually on a sell); stored with the fee as the commission'),
        date: date.optional().describe('Trade date, YYYY-MM-DD; defaults to today'),
        funding_account: accountRef.optional().describe('Bank or cash account the money comes from (buy) or goes to (sell)'),
        force_funding: z.boolean().optional().describe('Write the funding transfer even though the account already holds the cash'),
        category: z.string().optional().describe('Existing full category name, optional'),
        payee: z.string().optional(),
        memo: z.string().max(500).optional(),
      },
      true,
      (db, a) => C.proposeTrade(db, p, a),
    );
    tool(
      'propose_dividend',
      'Propose a cash dividend (kind=dividend: by security; posted on the account that holds it, with an optional withholding/fee row and the sweep to to_account; bonus_shares adds a zero-cost add_shares row) or a bond coupon (kind=coupon, or interest: a bond or structured-note account). Uses the 配息 / 債券 pages\' own posting, so the category comes from the category roles; if the role is unmapped it is refused with 未對應. Bank interest is propose_entry. Writes nothing.',
      {
        kind: z.enum(['dividend', 'coupon', 'interest']),
        security: z.union([z.string(), z.number().int()]).optional().describe('Security id, symbol or name (required for a dividend)'),
        account: accountRef.optional().describe('The bond account (coupon), or a check of the holding account (dividend)'),
        gross: decimal.describe('Gross amount before withholding, in the holding currency ("0" with bonus_shares for a stock dividend only)'),
        fee: decimal.optional().describe('Withholding tax, NHI supplement or custody fee deducted at source'),
        bonus_shares: decimal.optional().describe('Stock dividend: shares received at zero cost'),
        date: date.optional().describe('The day the money arrived; defaults to today'),
        ex_date: date.optional().describe('Dividend: ex-dividend date (defaults to date)'),
        coupon_date: date.optional().describe('Coupon: the scheduled coupon date this pays (omitted: the one unsettled scheduled date within 12 days of date; required when there is none)'),
        to_account: accountRef.describe('Bank account the net amount reached, same currency as the holding'),
      },
      true,
      (db, a) => C.proposeDividend(db, p, a),
    );
    tool(
      'propose_edit',
      'Propose changing an existing entry by id: date, amount, to_amount (what the destination of a transfer received), category, payee or memo. Payee and memo can change on any entry but a recurring-bill template. The rest follows the entry form\'s rule, judged on every row the entry is linked to: a dividend or coupon posting, a trade\'s amount (quantity x price), the amount of a trade\'s cash leg, the category or amount of an entry split across categories and the date of a mortgage payment are refused, with the reason and the tool that corrects them. Only what changes is written: links, tags and cleared states stay, and an imported entry is adopted (kept on re-import). The preview shows the entry and the rows linked to it before and after. Undo restores the previous version exactly (a payee it created stays in the list). Writes nothing.',
      {
        id: z.number().int().describe('Entry id (search_transactions)'),
        date: date.optional(),
        amount: decimal.optional().describe('New positive magnitude; the sign follows the type. 0 only for the principal or interest of a mortgage payment'),
        to_amount: decimal.optional().describe('Received amount of a transfer: needed with amount where the two sides differ or the currencies do, and records it where none is on record'),
        category: z.string().optional().describe('Existing full category name; "" clears it'),
        payee: z.string().optional().describe('Payee name; "" clears it, a new name is created on confirm'),
        memo: z.string().max(500).optional().describe('"" clears it'),
      },
      true,
      (db, a) => C.proposeEdit(db, p, a),
    );
    tool(
      'propose_delete',
      'Propose deleting an entry by id, the way the delete button does: every leg of a posted recurring bill goes together, a trade goes with its funding leg, a dividend posting as a whole, and an imported entry is remembered so a re-import does not bring it back. A bill\'s schedule goes back only for its latest posting, and only if it was not changed since; the preview says what it does. Undo puts every row back with its id. Writes nothing.',
      {
        id: z.number().int().describe('Entry id (search_transactions)'),
        entries_only: z.boolean().optional().describe('Only for a posting from before the app recorded what the schedule was: remove its entries and leave the schedule alone. Ask the user first'),
      },
      true,
      (db, a) => C.proposeDelete(db, p, a),
    );
    tool(
      'confirm_draft',
      'Write a draft. ONLY call this after showing the user the preview from propose_* and receiving their explicit approval in this conversation. Single use; drafts expire after 30 minutes. Runs the balance-baseline verify inside the write and rolls back if it fails. allow_history_change is required for drafts dated on or before the baseline and must be approved by the user too.',
      { draft_id: z.string(), allow_history_change: z.boolean().optional() },
      true,
      (db, a) => W.confirmDraft(db, p, a.draft_id, a),
    );
    tool('discard_draft', 'Drop a draft without writing anything.', { draft_id: z.string() }, true, (db, a) => W.discardDraft(db, p, a.draft_id));
    tool('list_agent_batches', 'Batches this client has written (confirmed drafts), with how many of their entries remain.', { limit: z.number().int().min(1).max(100).optional() }, true, (db, a) => W.listAgentBatches(db, p, a.limit));
    tool('undo_batch', 'Reverse one batch this client wrote, then verify: new entries are deleted (like undoing a CSV import), an edited entry is put back as it was and deleted entries come back with their ids. Refused if the entries changed since. Ask the user first.', { batch_id: z.number().int() }, true, (db, a) => W.undoAgentBatch(db, p, a.batch_id));
  }

  server.registerPrompt(
    'record_entries',
    {
      description: 'Record expenses, income or transfers described in plain words (or a receipt), with a preview and your approval before anything is written.',
      argsSchema: { description: z.string().describe('What to record, e.g. "lunch 180 at Corner Cafe on Card A yesterday"') },
    },
    ({ description }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Record this in my Fenhao ledger: ${description}\n\n` +
              'Look up the right account (list_accounts) and category (list_categories; use an existing full name). ' +
              'Then call propose_entry or propose_entries -- this writes nothing. Show me the preview: date, account, amount as stored, ' +
              'category, payee, balance after, and every warning. Wait for me to say yes before calling confirm_draft. ' +
              'If anything is uncertain (account, category, date), ask me instead of guessing.',
          },
        },
      ],
    }),
  );
  server.registerPrompt(
    'monthly_review',
    { description: 'Review this month: net worth, spending by category, upcoming bills and cash shortfalls, and ledger health.' },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              'Give me a short review of my finances this month using Fenhao: net_worth, spending_by_category (this month), ' +
              'recurring_due (14 days), cash_forecast and ledger_health. Quote amounts exactly as returned (decimal strings with currency), ' +
              'and say clearly if any figure is marked incomplete, unconverted or unpriced. Do not write anything.',
          },
        },
      ],
    }),
  );
  server.registerPrompt(
    'portfolio_review',
    { description: 'Review the whole portfolio: net worth, allocation and currency exposure, structured-note and bond risk, investment income and cash flow, with the points worth acting on.' },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              'Review my portfolio using Fenhao: net_worth, allocation, structured_notes, bonds, income and cash_forecast. ' +
              'Summarise where the money is (classes, currencies, largest positions), which structured notes are closest to conversion and what the stress test says, ' +
              'what the bonds and income will pay over the next 12 months, and whether any cash account runs short. Quote amounts exactly as returned ' +
              '(decimal strings with currency) and say clearly if any figure is marked incomplete, unconverted or unpriced. ' +
              'If you suggest changes, label them as your own judgement from these figures: Fenhao computes the numbers and gives no investment advice. Do not write anything.',
          },
        },
      ],
    }),
  );
  return server;
}
