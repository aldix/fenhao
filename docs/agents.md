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
| `recurring_due` | Bills due within N days, overdue ones included, with the payments left and an "already entered by hand?" hint; and `undone_periods`, earlier payments that were posted and undone |
| `cash_forecast` | Cash accounts that go negative within N days if nothing is done |
| `ledger_health` | The 帳本健康度 page's checks (one implementation, `health.ts`): baseline check, balance assertions, unmapped category roles, unconverted currencies, unpriced and stale positions, disabled sources, stale FX, gaps in the FX history into the base currency (`base_currency`, `fx_history_gaps`), possible duplicates, uncategorised entries, overdue bills; a score and a `fix_at` page per check |
| `list_assertions` | Balance assertions (statement balances the user recorded) with the ledger balance on that date and the difference; optionally for one account |
| `list_categories`, `list_payees` | Names to use in entries |
| `structured_notes` | The 結構型商品 page's figures: each FCN's principal, status, worst underlying and its buffer to the conversion price, every underlying against its initial price and whether it has locked (`knocked_out`; `null`, with the `days_without_close`, when that cannot be told), next coupon; each range accrual's current period (accruing days, coupon min / max / likely); the stress test (every underlying falling together, delivery-day loss in the base currency); combined exposure per underlying |
| `bonds` | The 債券 page's figures: face, cost, coupon, maturity, market price and value, unrealised gain, current yield, YTM, coupons received and expected over the next 12 months, missing terms, totals per currency |
| `allocation` | The 資產配置 page's figures: by class, by market, currency exposure (native and converted, liabilities netted), the fall in net worth if the base currency rises 5 / 10 / 20%, largest positions (`top`), concentration |

With write access:

| Tool | |
|---|---|
| `propose_entry` | One expense, income or transfer → draft and preview. Writes nothing |
| `propose_entries` | Up to 50 entries as one draft (one batch) |
| `propose_bill_post` | One payment of a recurring bill, as the 過帳 button would write it (a mortgage as three legs, a fund purchase with its buy). `period` is the scheduled date it settles, `date` the day it was paid; when they differ, `period` is required ([below](#recurring-bills)). `to_amount` is what a transfer adds to the other account, when that is another figure. A fund purchase has a `price_check`, as in `propose_trade` |
| `propose_trade` | A buy, sell, `add_shares` (bonus or transferred-in shares, zero cost) or `remove_shares` in an investment account: security by id, quote symbol or name; quantity, price, fee, tax, date. `funding_account` writes the cash leg as the entry form's 資金來源 does (money in for a buy, proceeds out for a sell, same currency). The preview shows the trade row, the holding's quantity before and after, and the balances; for a buy of a fund also `price_check`, its price against the fund's last quote ([below](#trades-dividends-edits-and-deletes)) |
| `propose_dividend` | `kind=dividend` (by security: income on the holding with its dividend trade, the withholding/fee row, the sweep to `to_account`; `bonus_shares` adds a zero-cost `add_shares` row) or `kind=coupon` / `interest` (a bond or structured-note account), through the 配息 and 債券 pages' own posting |
| `propose_edit` | Change an entry's date, amount, `to_amount`, category, payee or memo by id, by the entry form's rule ([below](#what-an-edit-can-change)) |
| `propose_delete` | Delete an entry by id, as the delete button does: a posted bill's legs together (what its schedule does is in the preview, [below](#recurring-bills)), a trade with its funding leg, a dividend posting whole. A bill posting with a leg missing or one too many is refused, and so is undoing the batch that wrote it, until its rows are sorted out |
| `confirm_draft` | Write a draft after the user approved it; returns the ids, the batch and the verify result |
| `discard_draft` | Drop a draft |
| `list_agent_batches` | Batches this connection wrote |
| `undo_batch` | Reverse one batch, then verify: new entries are deleted, an edit is put back as it was, deleted entries come back with their ids |

### Recurring bills

A bill's scheduled dates are its payments. Each is posted or skipped once and uses one of the
payments left, if the bill has an end.

- A draft is about one `period`. It is refused at confirm when the bill was posted, skipped or
  edited since the proposal, so confirming a stale draft cannot post the next payment. A day
  that is not the bill's next date is refused without a `period`: an early or late payment does
  not say which one it was. One bill has at most one posting on a day.
- The buy of a monthly fund purchase needs `quantity` and `price` (`commission` when there is a
  fee). With none of the three only the debit is posted; with some of them, or for a bill that
  does not pay into an investment account, the proposal is refused.
- Some of a posting is read from the ledger when it is written: the split of a mortgage payment
  from the loan and the last interest on record, the fund a debit buys from the last purchase in
  its account. Confirming reads it again, and what comes out has to be what the preview showed:
  the same rows with the same dates, accounts, currencies, amounts, categories and trade. If an
  earlier payment was corrected meanwhile, or the loan's terms or an account were changed, nothing
  is written and the draft has to be proposed again. Entries that change none of this do not
  matter.
- Deleting the latest posting, or undoing the batch that wrote it, puts the schedule back as it
  was: next date and payments left. If a later payment was posted or skipped, or the schedule was
  edited, it stays, and the preview and the result say why.
- All that the preview of a deletion says of the schedule is part of the draft: where it stands,
  what it goes back to or why it stays, and whether the payment can be posted again. When one of
  these is not so any more at confirm, nothing is deleted and the draft has to be proposed again,
  even if no entry changed. Deleting the schedule, for one, ends what an older draft promised:
  that the payment can be posted again.
- A payment undone that way is listed in `undone_periods`. Proposing it again by its `period` uses
  no further payment and moves nothing. A skipped payment is not one of these.
- A posting from before Fenhao kept this record does not tell what the schedule was before it, and
  that is never guessed. If it may have been the latest, deleting it is refused unless
  `entries_only` is given, which removes its entries and leaves the schedule alone. Ask the user
  first; they can set the next date and the payments left on the schedule's form.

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
- **The price of a fund buy** is compared with the fund's last quote on or before that day, for
  a trade, a recurring purchase and an edit that moves a buy to another day. `price_check` has
  the units, both prices with their currency and date, the quote's source and the `result`:
  `near_quote`, `far_from_quote` (below half or above twice the quote: usually units and price
  the wrong way round, or another fund's figures), `no_quote` or `other_currency` (not
  compared). `same_buys` lists the buys on record already with the same units and price on that
  day. Every result but `near_quote` comes with a warning to show the user. The web form asks
  before it saves such a price; an agent's draft can be confirmed once the user has seen both
  prices. If the comparison is another one at confirm (a new quote, the same buy recorded
  meanwhile), the draft is refused and has to be proposed again.
- **Dividends and coupons** use the category roles (`dividend`, `investment_fee`,
  `bond_coupon`). If a role has no category, the proposal is refused with
  「未對應：請在分類設定指定『…』」, never posted uncategorised. The money must land in an
  account of the holding's currency.
- **Edits** follow the entry form's rule, judged on the entry and every row it is linked to
  ([what an edit can change](#what-an-edit-can-change)). Only what changes is written: links,
  tags, cleared states and the memos of splits stay as they are, and an imported entry is
  *adopted* exactly as the form adopts it (`origin` becomes `app`, `adopted=1`, the uid stays
  so a re-import skips it). One without a uid of its own cannot be found in a file again: the
  preview warns that no AceMoney file can be imported into the ledger after that, and so does the
  preview of posting such a schedule.
- **Deletes** remove what the delete button removes. An imported entry's uid goes to
  `deleted_imports`, so a re-import does not bring it back: also when it was edited here first,
  or when the id given is that of the cash leg its trade got here. One without a uid of its own is
  deleted only once it was edited here; until then the answer is to delete it in AceMoney.
- **Undo.** A trade or dividend is new rows and undo deletes them. An edit or delete changes
  rows that already exist, so confirming keeps a journal with the batch: the rows as they
  were and as the write left them (and a posted bill's schedule, when the delete moved it).
  Undo puts the old rows back with their own ids (the split lines of an entry get new ones when
  a later entry has theirs), removes the `deleted_imports` record it added (another deletion of
  the same uid has its own) and moves such a schedule back, but only if nothing changed since:
  if the entry was edited again, if the schedule that was moved has been used or edited, or if
  the bill was deleted, undo refuses rather than overwrite that. It also refuses when the same
  payment was posted again by now, or another posting of that bill stands on that day, and names
  it. Move or delete that one, then undo again. A buy or a sale does not come back beside another
  trade of that day, account and security when AceMoney entries were imported since and the two
  could have changed places: which came first decides what the units left have cost.
- **Undoing two batches, of which one deleted what the other wrote.** Undo the deletion first:
  the entries are back, and the batch that wrote them can be undone too. The other way round is
  refused as long as nothing else of that batch is left, because undoing it would delete nothing
  and end it. A batch with entries left can always be undone (an imported file, say), and what
  was deleted from it before does not come back: undoing that deletion is refused.
- **What undo leaves.** A payee created by a confirmed draft stays in the payee list after the
  batch is undone, as after undoing a CSV import: other entries may use the name by then, and
  an unused one changes no figure.
- A draft is checked again at confirm: if the entry changed between proposal and
  confirmation, it is refused and has to be proposed again.

### What an edit can change

Payee and memo can change on every entry except a recurring bill's template. The rest depends
on what the entry is, because one row of a group must not end up contradicting the others:

| Entry | Also | Corrected another way |
|---|---|---|
| One row, no links | date, amount, `to_amount`, category | |
| Split across categories | date | Delete it and propose one entry per category |
| Buy or sell | date, category | The amount is quantity × price ± fee: correct those in the web form (its cash leg follows), or delete and propose the trade again |
| The cash leg of a trade | date (the settlement date) | Its amount and accounts follow the trade |
| Payout with the security it came from, or a one-row recurring posting | date, amount, `to_amount`, category (a payout's needs the same role) | |
| Dividend or coupon posting, a reinvested dividend, any other linked rows | | Delete it (all its rows go) and record it again |
| Monthly fund purchase | | Quantity, price and fee in the web form; the debit by undoing the posting and posting it again |
| Mortgage payment | the amount of each of its three rows | Its date or accounts by undoing the posting and posting it again |

A refusal names the field, the reason and the tools that correct it. A field given with the
value it has is no change, also where it is locked. Correcting one row of a mortgage payment
leaves the other two as they are: when they no longer add up, the preview says by how much, so
the statement can settle which row to correct next; a principal or interest of `0` is accepted
there. Rows are linked only by what was recorded with them; two entries on the same day for the
same amount are not a group, and a missing row is never guessed.

Two things the preview points out:

- **An estimate.** The memo of a mortgage split that Fenhao worked out says that it is derived.
  A new memo is stored beside those words, which stay until the amount is corrected: the next
  month's interest is calibrated on the bank's figures, and an estimate must not pass for one.
- **No received amount.** An imported transfer can have none on record; its destination is then
  credited nothing. Correcting `amount` alone leaves it so. `to_amount` records it.

Balance assertions and category roles are not writable by agents: an assertion is the
user's own reading of a statement, and a role decides how every figure is computed. Both
are set in the web UI (account page, 分類角色).

Preview warnings: possible duplicate (same rule as the CSV import: same account, date and
signed amount, compatible payee), unusual amount (more than three times the largest of the
category's entries over two years), dated before the baseline, dated in the future, closed
account, new payee, no category, the price of a fund buy far from the fund's quote or not
compared with one. Categories must be existing full names; an unknown one is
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
