# Features in detail

[← Back to the README](../README.en.md)

> All screenshots and demo pages show the built-in synthetic demo ledger (`npm run demo`): an
> invented household, invented companies, random-walk prices.

## Why Fenhao

### Less bookkeeping: most of the manual work is done for you

- **Drop in a card statement PDF at month end**: the few charges you missed show up on their own, with a category taken from how you filed that merchant before; confirm to add them all at once, and undo the whole batch if you like.
- **Payment dates worked out for you**: each card's payment date is derived from your own payment history; the autopay amount follows the latest statement.
- **Recurring items lined up for your confirmation**: a mortgage payment is written as transfer, principal and interest in one go; a regular fund purchase writes the debit and the units bought in one go.
- **Record on your phone when you are out**: your recently used accounts, categories and merchants come up first; one tap saves.
- **Warnings 30 days ahead**: which account runs short on which day, and by how much.

### Everything accounted for: not just stocks and funds

- **Taiwan stocks, ETFs, US and Hong Kong stocks, offshore funds**: money-weighted return (XIRR), realised and unrealised kept apart.
- **Bonds**: coupon schedule, yield, and the coupons due in the next 12 months.
- **Structured notes**: FCNs and range accruals, how far each is from its conversion price, and a combined stress test of every underlying falling at once.
- **Savings and investment-linked policies, labour pension**: counted in net worth at their statement values; each policy has its own rate of return.
- **Distributions credited back to the holding**: even when paid into a bank account, a distribution counts for the fund that paid it, so a monthly-distribution fund no longer looks like a loser.
- **Update prices with one click**: official sources (TWSE, TPEx, Federal Reserve exchange rates) are on by default; unofficial ones such as Yahoo and FT are yours to turn on. Every past figure uses the price and exchange rate of that day (or the latest one before it); a missing price is flagged, never counted as 0.

![Distributions and the 12-month income forecast](screenshots/en/income.png)

The demo banner's first row (家庭資產與收支) switches between the **overview** (總覽: net worth,
assets, liabilities, the last month and year), the **net-worth curve** (淨值曲線: every month end,
valued at that day's prices and FX), **allocation** (資產配置: asset classes, currency exposure,
single-name concentration) and **income and spending** (收支分析: monthly income, spending
including mortgage interest, what is left; principal repaid on its own line, not as spending).

**Where valuations come from.** Quotes and FX are fetched only when you press 更新報價 / Refresh
(or run `npm run refresh`), and only for securities with a quote symbol: TWSE, TPEx and the Federal Reserve
are on by default; unofficial sources such as Yahoo Finance and FT fund pages are opt-in.
Nothing updates on a timer. Refreshing again within ten minutes fetches only what failed or was
still an intraday price; "Fetch everything" in the summary asks for all of it again. Freshness and coverage vary by source; a holding that could not be
priced is shown as stale or unpriced, never as zero. Property, policy values and pension
balances are valued from figures you enter, with their source. See [Data sources](data-sources.md).

**Recording on the go.** The quick-entry page works in a phone browser. Away from home it needs a
passcode, a private Tailscale connection and the home computer running Fenhao. See
[docs/lan-access.md](lan-access.md#away-from-home-a-private-overlay-network-not-the-internet).

## Why trust the numbers

Four rules, enforced in code and in the test suite:

1. **Money never touches a float.** Amounts are integers in minor units; arithmetic is
   BigInt fixed-point with nine decimal places.
2. **Missing data is never zero.** A missing exchange rate or price is reported as
   "incomplete", above everything else on the dashboard, never silently counted as 0 or
   converted 1:1. (An empty FX table once flipped a net worth negative with no error. Never
   again.)
3. **Every historical number uses its own date.** Past balances are valued at that day's
   prices and that day's exchange rate; each dividend is converted at the rate of the day it
   was paid.
4. **History is regression-tested.** `npm run baseline` freezes every account's balance
   on one date (by default the last completed month end);
   `npm run verify` recomputes them all and fails on any difference. Change the code, run
   verify, and you know whether any account's balance on that date moved. Changes that cancel
   out before it, such as an expense moved from January to February under a March baseline, do
   not show. It also checks that the
   dashboard's net worth and the last point of the net-worth curve, computed by different
   paths, agree exactly.
5. **The ledger is checked against the bank, not only against itself.** Record a statement
   balance (account, date, amount) and it becomes a balance assertion that every `verify`,
   the 帳本健康度 (ledger health) page and the AI tools re-check from then on. When one fails
   you see the gap and the entries since the last assertion that held. The baseline says
   "the code did not change history"; assertions say "the books match the bank".

And one habit: **derived numbers say where they came from.** A mortgage rate inferred from
payments, a bond coupon inferred from receipts, an interpolated property value: each carries
its source, and the UI shows it.

## Features

**Ledger**
- Income, expense and transfers (one row per transfer, cross-currency with both amounts),
  a two-level category tree, payees, search. Edits and deletions survive a re-import.
- **Corrections keep what belongs together.** Editing a memo changes the memo: the links of a
  coupon to its tax and its transfer, tags, cleared states and split categories stay. Correct
  a trade's price and its cash leg follows, on its own settlement date. An estimated mortgage
  split stays marked as an estimate until you correct its amount. What cannot change
  without contradicting a linked row is locked, and the page says why and what to do instead.
- **Category roles:** name your categories however you like. Salary, dividends, bond
  coupons, bank interest, broker fees, mortgage principal and interest, reimbursements are
  *roles* you assign (a role can cover a whole subtree); income, tax, mortgage posting and
  the other features read roles, never names. A feature whose role is unassigned says so
  instead of computing a zero.
- **Ledger health** (帳本健康度): one page and a dashboard card for every correctness signal,
  each linking to where it is fixed: balance assertions, the regression baseline, unmapped
  roles, missing or stale prices and FX, likely duplicates, uncategorised entries, overdue
  recurring bills.
- Import any bank or card CSV (UTF-8 or Big5) with column mapping, saved per-bank profiles,
  a preview that flags duplicates, and one-click undo of a whole import.
- Move a whole book over from GnuCash (XML or SQLite) or Quicken / MS Money (QIF), with a
  per-account reconciliation against the file after the import, and undo.
- Recurring bills that **post on confirmation**, never by themselves, with multi-leg
  postings: a mortgage payment writes transfer + principal + interest; a fund savings plan
  writes the debit and the buy with its share count. Each payment is posted once. Undoing the
  latest posting puts the schedule's date and payments left back as they were; undoing an older
  one leaves the schedule alone, and that payment can be posted again without using another.
- **Units and price the wrong way round?** When you enter a fund buy by hand or post a regular
  purchase, its price is compared with the fund's last quote. Below half or above twice that
  quote, you see both before anything is saved. Without a quote the purchase is saved, and the
  page says that its price was not checked. Two funds with similar prices are not told apart.
- A 30-day cash-flow walk that names the day an account goes negative and by how much.
- Credit cards: due dates derived from payment history, instalment plans, and a statement
  importer that **reconciles**: read a Taiwanese card statement PDF (CTBC, Taishin, DBS,
  SinoPac, Cathay United, Taipei Fubon, Hua Nan; password-protected ones too), match every line against what you
  already entered by hand, add only what is missing (one undoable batch), and compare the
  closing balance -- recordable as a balance assertion. The card's autopay schedule takes the
  amount due (for Hua Nan only after you name every card's account on the web page and press
  套用對應, Apply mapping).

**Balance sheet**
- Net worth at any date, a monthly net-worth curve, allocation by asset class, market and
  **issuer** (one security across two accounts is one exposure), net currency exposure with
  FX sensitivity, concentration warnings.
- Net-worth change after each refresh decomposed into FX moves and price moves by market.
- Liabilities as real balances: mortgages amortised from the last bank-reported balance,
  property valuations interpolated between dated points.
- **Everything without a feed is edited in the UI**, each figure with its source: loans
  (rate changes over time, grace period, equal-principal or level repayment, an amortisation
  preview before saving, and a link to set up the 3-leg mortgage bill), property (purchase,
  dated valuations, linked loans and equity), insurance policies (statement values, premium
  bill, the policy's own XIRR), labour-pension statements, and bond terms (coupon, steps,
  maturity, frequency, identifier, price and quote URL).

**Investments**
- Taiwan stocks and ETFs (TWSE/TPEx), US and Hong Kong equities, offshore funds, bonds with
  coupon schedules and yield-to-maturity, structured notes (FCNs, range accruals) with a
  combined stress test, savings and investment-linked insurance, Taiwan labour pension.
- Money-weighted returns (XIRR), realised/unrealised split with an exact identity, closed
  positions with distributions vs price difference.
- Distributions attributed back to the holding even when they were paid into a bank
  account, so monthly-distribution funds stop looking like losses.
- Ex-dividend calendar with expected pay dates learnt from your own history; one-click
  posting with fees kept separate.
- Twelve-month income forecast that separates contracted (bond coupons) from projected and
  spendable cash from growth that stays inside a policy.

**Reports**
- Income and expense over any range, pie charts, category composition, and every number
  links to the rows that add up to it.
- Tax estimate for Taiwan, anomaly checks, a whole-book "x-ray".

**Operations**
- UI in English and Traditional Chinese, set per ledger (text the app writes into the
  ledger, such as posting memos and the starter categories, follows it).
- One SQLite file, no build step, no telemetry. Runtime dependencies: `better-sqlite3`, and the
  official MCP SDK (with `zod`) for agent access.
- Mobile access over your LAN behind a passcode, with an access log. Installable as an app
  (web manifest, home-screen icon) with a phone-first quick-entry page (快速記帳, `/quick`):
  amount, account and category by recent use, payee autocomplete, one tap to save.
- Versioned schema migrations: the database is copied to `backups/` before any upgrade, and
  an upgrade that cannot back up refuses to start.
- Consistent backups (`VACUUM INTO`, compressed, rotated); optional macOS launchd templates.
- **Leave any time:** one-click export (匯出 page or `npm run export`) of a versioned JSON dump
  of the whole ledger that `npm run import-json` restores exactly, a flat CSV of every
  transaction split, and a Beancount file (accounts, native-currency postings, investment
  lots at cost, prices and balance assertions).
- Fully offline mode (`FENHAO_OFFLINE=1`).
- **Bring your own AI agent (MCP):** Claude Desktop, Claude Code, Cursor or a local model can
  query the ledger over stdio or `/mcp` (including the same ledger-health checks and your
  balance assertions). AI can read your ledger but cannot corrupt it:
  read-only by default, and every write is a draft validated by the entry form's own code,
  previewed, written only after you confirm, checked against the balance baseline in the
  same transaction, and undoable as a batch. See [docs/agents.md](agents.md).

| | |
|---|---|
| ![Net-worth curve](screenshots/en/net-worth.png) | ![Allocation by class, market, currency and issuer](screenshots/en/allocation.png) |
| ![Distributions and the 12-month income forecast](screenshots/en/income.png) | ![Transaction browser with per-row converted amounts](screenshots/en/transactions.png) |

Correctness and configuration: the ledger-health page (baseline, statement assertions,
category roles, FX and price freshness, each linked to where it is fixed), a loan edited in
the UI with its amortisation schedule, and an insurance policy's statement values and XIRR.

| | | |
|---|---|---|
| ![Ledger health: every correctness check on one page](screenshots/en/health.png) | ![Loan editor with the amortisation schedule](screenshots/en/loan-editor.png) | ![Insurance policy: statement values, premiums and XIRR](screenshots/en/policy.png) |

<img src="screenshots/en/quick-entry.png" width="300" alt="Quick entry on a phone: amount, recent accounts and categories, payee, saved with a confirmation">
