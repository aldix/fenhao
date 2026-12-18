# Connecting your own AI agent (MCP)

Fenhao speaks the [Model Context Protocol](https://modelcontextprotocol.io), so the agent you
already use (Claude Desktop, Claude Code, Cursor, ChatGPT connectors, local LLM clients) can
query your ledger and, if you allow it, propose entries for you to approve. Fenhao ships no
model and calls none: the agent is yours, and the ledger stays on your machine.

**The rule: AI can read your ledger but cannot corrupt it.**

- Read-only by default. Writing has to be switched on per connection.
- Every write is two-phase. The agent proposes; Fenhao validates the entry with the same
  code the entry form uses, inside a transaction it rolls back, and returns a preview (the
  entry as it will be stored, each account's balance after it, warnings). Nothing is written
  until the agent calls `confirm_draft`, which the server instructions and tool descriptions
  tell it to do only after you approve the preview.
- A draft is single-use, expires after 30 minutes and can only be confirmed by the
  connection that proposed it.
- Every confirmed draft is one batch, listed on the AI 代理 page and undoable as a unit
  (the same mechanism as undoing a CSV import).
- The balance baseline (`npm run baseline`) is checked inside the write. A draft dated after
  the baseline date cannot move a frozen balance; if it would, nothing is written. A draft
  dated on or before it is flagged at propose time and needs `allow_history_change`, and may
  then only move the accounts it names.

## Let your own AI read the ledger

Fenhao includes an MCP server, so an MCP-capable AI client (Claude Desktop,
Claude Code, Cursor and others) can answer questions from your real figures. Access is
read-only by default; letting an agent propose entries is a separate switch, every proposal is
previewed through the entry form's own validation before it is written, and every written batch
can be undone. Support varies by client, plan and connection type.

On the synthetic demo ledger (`DEMO_TODAY=2026-11-06 npm run demo`, queried read-only), the
question "How has our net worth changed, and where did last year's income go?" leads the agent
to call `net_worth` and `spending_by_category`, which return:

| Tool result | TWD |
|---|---|
| Net worth 2016-12-31 → 2021-12-31 → 2026-10-31 | 6,710,015 → 15,229,747 → 34,054,888 |
| 2025-11-01 to 2026-10-31: income / spending / left | 2,575,125 / 787,728 / 1,787,397 |
| Largest spending categories | food 265,971 (34%), mortgage interest 185,687 (24%) |

The agent's own reading: about 215,000 a month in and about 66,000 out, so income exceeded
spending by about 149,000 TWD a month, before mortgage principal repayments and net investment
transfers (not the same as money added to the bank or free to spend); food and mortgage
interest are the two largest costs. The table is Fenhao's arithmetic; the reading is the
agent's. Fenhao does not generate or guarantee investment advice.

Investment detail is there too. On the same demo ledger, queried on 2026-11-06 (prices,
stress losses and the accrual days follow the day of the query, not only `DEMO_TODAY`),
"Which of my structured notes is riskiest?" leads the agent to call `structured_notes`,
which returns:

| Tool result | |
|---|---|
| DEMO-FCN-B (principal 10,000 USD) | status danger; worst underlying DEMO-ORC can fall 5.6% before reaching its conversion price |
| DEMO-FCN-A (principal 15,000 USD) | status safe; worst underlying DEMO-LKS can fall 38.2% before reaching its conversion price |
| Stress test: every underlying down 10% / 40% | DEMO-FCN-B breached, loss 14,402 TWD / both breached, loss 125,244 TWD |
| Range accrual DEMO-RA-1, period 2026-10-10 to 2027-01-10 | 9 of the 28 settled days accrued; coupon estimate 14.67-119.02 USD (cap 150) |

From that the agent can point at FCN B and weigh for itself whether to reduce or spread the
risk; again, the figures are Fenhao's and the judgement is the agent's. `allocation` and
`bonds` add the allocation, currency exposure (a 5% rise of the TWD would take about
656,799 TWD off this household's net worth) and each bond's yield and coupons over the next
12 months.

The ledger stays on your machine, but **with a cloud AI the figures a query returns are sent to
that AI service**. Fenhao itself calls no model. Setup and the tool list are below.

## Setup

The AI 代理 page (更多 → AI 代理, `/agents`) shows these snippets with the paths of your own
installation filled in.

### stdio (Claude Desktop, Claude Code, Cursor, most desktop clients)

The client starts the server as a child process. No network, no token: it runs with your
user's rights. Use the `tsx` binary in `app/node_modules` and an absolute path; `npm run`
prints a banner on stdout unless given `--silent`, which breaks the protocol.

```bash
# from a checkout
app/node_modules/.bin/tsx app/src/mcp/stdio.ts                # read-only
app/node_modules/.bin/tsx app/src/mcp/stdio.ts --allow-write  # can propose drafts
# or
cd app && npm run --silent mcp -- --allow-write
# or, after `npm link` / a global install of app/
fenhao-mcp --allow-write
```

`LEDGER_HOME` / `LEDGER_DB` select the ledger, as for the CLI.

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "fenhao": {
      "command": "/path/to/fenhao/app/node_modules/.bin/tsx",
      "args": ["/path/to/fenhao/app/src/mcp/stdio.ts"],
      "env": { "LEDGER_HOME": "/path/to/your/ledger-home" }
    }
  }
}
```

Add `"--allow-write"` to `args` to let it propose entries.

**Claude Code:**

```bash
claude mcp add fenhao -e LEDGER_HOME=/path/to/your/ledger-home -- \
  /path/to/fenhao/app/node_modules/.bin/tsx /path/to/fenhao/app/src/mcp/stdio.ts
```

**Docker:** `docker exec -i fenhao node_modules/.bin/tsx src/mcp/stdio.ts` as the command
(the container's `LEDGER_HOME` is already `/data`).

### Streamable HTTP (remote clients, a phone, anything that cannot spawn a process)

The web server answers MCP at `/mcp` on its own port. Create a token on the AI 代理 page,
choosing **唯讀** (read) or **讀寫** (read + propose/confirm). The token is shown once.

```
URL:    http://localhost:4321/mcp
Header: Authorization: Bearer fh_...
```

```bash
claude mcp add --transport http fenhao http://localhost:4321/mcp \
  --header "Authorization: Bearer fh_..."
```

From another machine, the server must be reachable there (`HOST=0.0.0.0` with a passcode,
or a reverse proxy / overlay network listed in `FENHAO_ALLOWED_HOSTS`). Cloud-hosted clients
(ChatGPT connectors, web IDEs) connect from the provider's servers, so they need your
instance on the public internet, which Fenhao does not support (see
[SECURITY.md](../SECURITY.md)). Prefer a desktop client with stdio, or an HTTPS overlay
network that only your devices can reach.

The **AI 代理** page (`/agents`, under 更多) creates and revokes HTTP tokens (a token is shown
once; afterwards only its last four characters) and lists every batch an agent wrote, each
undoable:

![The AI agents page: tokens with their scope, and the batches agents wrote](screenshots/en/agents.png)

## Tools

All amounts are decimal strings (`"-1234.50"`), each with its currency. Figures that could
not be converted or priced are reported (`incomplete`, `unconverted`, `unpriced`), never
silently as zero. Signs are as stored: expense negative, income positive, a transfer
positive and leaving its account. Each result has a one-line summary and structured JSON.

| Tool | |
|---|---|
| `net_worth` | Total, assets, liabilities and asset classes (optionally `as_of`), with incompleteness flags and the FX/price decomposition of the last quote refresh |
| `list_accounts` | Balance in the account's currency, value in the base currency, class, flags |
| `search_transactions` | Entries by date range, account, category (subtree), payee, text, type and amount range; newest first, `limit`/`cursor` |
| `holdings` | Positions: quantity, average cost, price with date and source, stale / unpriced / disabled-source flags, market value |
| `spending_by_category` | Income and expense by category for a period, each entry converted at its own date |
| `income` | Investment income received over 12 months (by holding) and expected over the next 12 |
| `recurring_due` | Bills due within N days, overdue ones included, with an "already entered by hand?" hint |
| `cash_forecast` | Cash accounts that go negative within N days if nothing is done |
| `ledger_health` | The 帳本健康度 page's checks (one implementation, `health.ts`): baseline check, balance assertions, unmapped category roles, unconverted currencies, unpriced and stale positions, disabled sources, stale FX, gaps in the FX history into the base currency (`base_currency`, `fx_history_gaps`), possible duplicates, uncategorised entries, overdue bills; a score and a `fix_at` page per check |
| `list_assertions` | Balance assertions (statement balances the user recorded) with the ledger balance on that date and the difference; optionally for one account |
| `list_categories`, `list_payees` | Names to use in entries |
| `structured_notes` | The 結構型商品 page's figures: each FCN's principal, status, worst underlying and its buffer to the conversion price, every underlying against its initial price, next coupon; each range accrual's current period (accruing days, coupon min / max / likely); the stress test (every underlying falling together, delivery-day loss in the base currency); combined exposure per underlying |
| `bonds` | The 債券 page's figures: face, cost, coupon, maturity, market price and value, unrealised gain, current yield, YTM, coupons received and expected over the next 12 months, missing terms, totals per currency |
| `allocation` | The 資產配置 page's figures: by class, by market, currency exposure (native and converted, liabilities netted), the fall in net worth if the base currency rises 5 / 10 / 20%, largest positions (`top`), concentration |

With write access:

| Tool | |
|---|---|
| `propose_entry` | One expense, income or transfer → draft and preview. Writes nothing |
| `propose_entries` | Up to 50 entries as one draft (one batch) |
| `propose_bill_post` | One occurrence of a recurring bill, as the 過帳 button would write it (a mortgage as three legs, a fund purchase with its buy) |
| `propose_trade` | A buy, sell, `add_shares` (bonus or transferred-in shares, zero cost) or `remove_shares` in an investment account: security by id, quote symbol or name; quantity, price, fee, tax, date. `funding_account` writes the cash leg as the entry form's 資金來源 does (money in for a buy, proceeds out for a sell, same currency). The preview shows the trade row, the holding's quantity before and after, and the balances |
| `propose_dividend` | `kind=dividend` (by security: income on the holding with its dividend trade, the withholding/fee row, the sweep to `to_account`; `bonus_shares` adds a zero-cost `add_shares` row) or `kind=coupon` / `interest` (a bond or structured-note account), through the 配息 and 債券 pages' own posting |
| `propose_edit` | Change an entry's date, amount, `to_amount`, category, payee or memo by id, through the edit form's path |
| `propose_delete` | Delete an entry by id, as the delete button does: a posted bill's legs together (the bill becomes due again), a trade with its funding leg, a dividend posting whole |
| `confirm_draft` | Write a draft after the user approved it; returns the ids, the batch and the verify result |
| `discard_draft` | Drop a draft |
| `list_agent_batches` | Batches this connection wrote |
| `undo_batch` | Reverse one batch, then verify: new entries are deleted, an edit is put back as it was, deleted entries come back with their ids |

### Trades, dividends, edits and deletes

Each of these writes through the function the web form uses, so the rules are the form's:

- **Trades.** An investment account is a container: a buy is the money moving in
  (`funding_account`) plus the purchase inside the account. The amount is quantity × price,
  plus fee and tax on a buy, less them on a sell (the tax is stored with the fee as the
  trade's commission). Selling or removing more shares than the account holds on that date
  is refused, and so is a security that does not exist (securities are added in the web UI).
  **The double-debit trap:** if the account already holds enough cash for a buy (a 定期定額
  whose bill posting already moved the money), the funding leg is dropped with a warning,
  unless `force_funding` says new money really moves.
- **Dividends and coupons** use the category roles (`dividend`, `investment_fee`,
  `bond_coupon`). If a role has no category, the proposal is refused with
  「未對應：請在分類設定指定『…』」, never posted uncategorised. The money must land in an
  account of the holding's currency.
- **Edits** go through the edit form's path, so an imported entry is *adopted* exactly as the
  form adopts it (`origin` becomes `app`, `adopted=1`, the uid stays so a re-import skips it).
  Not editable here: a recurring-bill template, one leg of a posted bill (delete the posting
  and post it again), one row of a dividend or coupon posting, a trade's amount (it follows
  from quantity and price) and an entry split across categories.
- **Deletes** remove what the delete button removes. An imported entry's uid goes to
  `deleted_imports`, so a re-import does not bring it back.
- **Undo.** A trade or dividend is new rows and undo deletes them. An edit or delete changes
  rows that already exist, so confirming keeps a journal with the batch: the rows as they
  were and as the write left them (and a posted bill's schedule). Undo puts the old rows back
  with their own ids, removes the `deleted_imports` record it added and moves the bill's
  schedule back, but only if nothing changed since: if the entry was edited again, or the
  bill posted again, undo refuses rather than overwrite that.
- A draft is checked again at confirm: if the entry changed between proposal and
  confirmation, it is refused and has to be proposed again.

Balance assertions and category roles are not writable by agents: an assertion is the
user's own reading of a statement, and a role decides how every figure is computed. Both
are set in the web UI (account page, 分類角色).

Preview warnings: possible duplicate (same rule as the CSV import: same account, date and
signed amount, compatible payee), unusual amount (more than three times the largest of the
category's entries over two years), dated before the baseline, dated in the future, closed
account, new payee, no category. Categories must be existing full names; an unknown one is
refused, never created.

Ratios and rates in the investment tools (buffers, shares, yields) are decimal-string
fractions: `"0.055556"` is 5.56%. Each tool formats the result its page renders
(`structuredRisk`, `accrual`/`accrualCoupon`, `bondViews`/`bondTotals`, `incomeForecast`,
`computeAllocation`/`fxSensitivity`); `npm test` compares them with the pages row by row.
What is unknown stays unknown: a holding without a price (`unpriced`), a currency without a
rate (`unconverted`), a bond account without terms (`accounts_without_terms`) or coupon rate
(`missing`, coupon fields null), a range accrual without fixings
(`range_accruals_missing_fixings`, `coupon_likely` null when no day is resolved) and an
exposure with an unknown part (`total_base` null) all set `incomplete`. Fenhao gives no
investment advice; the server's instructions tell the agent to present any suggestion as its
own judgement.

Prompts: `record_entries` (record something described in words, with the preview-and-approve
procedure spelled out), `monthly_review` (a read-only summary) and `portfolio_review` (a
read-only review of allocation, currency exposure, structured notes, bonds, income and cash,
any suggestion labelled as the agent's own).

## What is logged

Every tool call is recorded in the ledger (`agent_calls`): time, connection, tool, and
whether it succeeded or was refused. No arguments and no amounts. The AI 代理 page shows the
latest. HTTP requests to `/mcp` also appear in `access.log` with the token's label; the
token itself is never logged. Tokens, drafts and the call log are not part of the JSON
export: a restored copy does not accept the old instance's tokens.

## Limits

- Writes cover expenses, income, transfers (including across currencies, with `to_amount`),
  recurring-bill postings, trades, dividends and coupons, and edits and deletions of
  existing entries. Stock splits, category splits, new securities and accounts are left to
  the web UI.
- The HTTP transport is stateless (no server-initiated messages); clients needing sessions
  or SSE streams should use stdio.
- At most 240 requests per minute per token.
