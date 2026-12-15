# Fenhao 分毫

**The auditable wealth ledger. Every asset, every year, correct to the cent.**

**Deposits, stocks, funds, property and the mortgage in one ledger: see what you own, what you
owe, and how much of each month's income is spent and how much is left.** The ledger stays on
your own computer.

**[Explore a fictional household's overview, no install needed](https://aldix.github.io/fenhao-demo/index.html)**
(read-only snapshots; the demo's UI is in Traditional Chinese) · [繁體中文說明](README.md)

[![Dashboard: net worth, net-worth trend and allocation. Click for the read-only demo.](docs/screenshots/en/dashboard.png)](https://aldix.github.io/fenhao-demo/index.html)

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
- **Update prices with one click**: official sources (TWSE, TPEx, FRED exchange rates) are on by default; unofficial ones such as Yahoo and FT are yours to turn on. Every past figure uses the price and exchange rate of that day (or the latest one before it); a missing price is flagged, never counted as 0.

![Distributions and the 12-month income forecast](docs/screenshots/en/income.png)

The demo banner's first row (家庭資產與收支) switches between the **overview** (總覽: net worth,
assets, liabilities, the last month and year), the **net-worth curve** (淨值曲線: every month end,
valued at that day's prices and FX), **allocation** (資產配置: asset classes, currency exposure,
single-name concentration) and **income and spending** (收支分析: monthly income, spending
including mortgage interest, what is left; principal repaid on its own line, not as spending).

**Where valuations come from.** Quotes and FX are fetched only when you press 更新報價 / Refresh
(or run `npm run refresh`), and only for securities with a quote symbol: TWSE, TPEx and FRED
are on by default; unofficial sources such as Yahoo Finance and FT fund pages are opt-in.
Nothing updates on a timer. Freshness and coverage vary by source; a holding that could not be
priced is shown as stale or unpriced, never as zero. Property, policy values and pension
balances are valued from figures you enter, with their source. See [Data sources](#data-sources).

## Let your own AI read the ledger (MCP)

Fenhao includes an [MCP](docs/agents.md) server, so an MCP-capable AI client (Claude Desktop,
Claude Code, Cursor and others) can answer questions from your real figures. Access is
read-only by default; letting an agent propose entries is a separate switch, every proposal is
previewed through the entry form's own validation before it is written, and every written batch
can be undone. Support varies by client, plan and connection type.

On the synthetic demo ledger (`DEMO_TODAY=2026-11-06 npm run demo`, queried read-only), the
question "How has our net worth changed, and where did last year's income go?" leads the agent
to call `net_worth` and `spending_by_category`, which return:

| Tool result | TWD |
|---|---|
| Net worth 2016-12-31 → 2021-12-31 → 2026-10-31 | 6,710,015 → 15,229,747 → 34,000,465 |
| 2025-11-01 to 2026-10-31: income / spending / left | 2,579,019 / 787,728 / 1,791,291 |
| Largest spending categories | food 265,971 (34%), mortgage interest 185,687 (24%) |

The agent's own reading: about 215,000 a month in and about 66,000 out, so income exceeded
spending by about 149,000 TWD a month, before mortgage principal repayments and net investment
transfers (not the same as money added to the bank or free to spend); food and mortgage
interest are the two largest costs. The table is Fenhao's arithmetic; the reading is the
agent's. Fenhao does not generate or guarantee investment advice.

The ledger stays on your machine, but **with a cloud AI the figures a query returns are sent to
that AI service**. Fenhao itself calls no model. Setup and the tool list: [docs/agents.md](docs/agents.md).

**Recording on the go.** The quick-entry page works in a phone browser. Away from home it needs a
passcode, a private Tailscale connection and the home computer running Fenhao. See
[docs/lan-access.md](docs/lan-access.md#away-from-home-a-private-overlay-network-not-the-internet).

## Card statements: the entry you forgot shows up by itself

Drop a card statement PDF in at the end of the month and Fenhao compares it with the ledger on
your machine (CTBC, Taishin, DBS, SinoPac, Cathay United and Taipei Fubon). **[See it find a
missing TWD 99 purchase](https://aldix.github.io/fenhao-demo/statement-demo.html)**: the
difference goes 99 → 0 after the missing entry is added, and back to 99 after the batch is undone.

[![Eight-second reconciliation demo: the missing TWD 99 is found and the difference goes to zero. Click for the read-only demo.](docs/screenshots/statement-preview.gif)](https://aldix.github.io/fenhao-demo/statement-demo.html)

Undo removes the entries that batch added; if the statement updated an autopay schedule, the
updated amount stays. To run it yourself with synthetic data: `cd app && npm ci && npm run
demo:statement`, then follow [docs/statement-demo.md](docs/statement-demo.md).

**Bank accounts.** The check above reads only these six issuers' credit card PDFs. Bank
transactions exported as CSV can be imported on the CSV import page by mapping their columns
(duplicates flagged, whole batch undoable), but a CSV import does not check statement totals or
the closing balance the way a card statement does, and deposit-account PDF statements have no
parser. Layout limits per issuer: [Supported issuers](docs/card-statements.md#supported-issuers).

To ask for another institution or format, open a text-only issue naming the institution, the
file format and its column layout, with invented merchants and amounts; please never attach
statements or files, original or redacted. New card parsers are welcome with a synthetic
fixture: see [Adding an issuer](docs/card-statements.md#adding-an-issuer).

## Background

Fenhao (分毫, pronounced /fən-haʊ/; *fēnháo* is Mandarin for "the tiniest fraction", as in
分毫不差, "not off by a cent") is a self-hosted, local-first ledger for a household's whole
balance sheet: bank and card accounts, stocks, funds, bonds, structured notes, savings
insurance, mortgages, property and pension, in several currencies, over decades.

It was built to move about twenty years of personal finances off an ageing Windows desktop
app that only ran on a Mac through an emulation layer with an end date. Getting every
historical balance to match exactly turned out to be the hard part, and it shaped the whole
design: the ledger can prove that it is still right.

## What it is, and what it isn't

**It is a wealth ledger.** It records every transaction, values everything you own and owe
on any date, and tells you how net worth changed and why.

**It is not a budgeting app.** There are no envelopes, no spending targets and no bank
sync. If you want to plan this month's spending, Actual or Firefly III do that well. Fenhao
answers different questions: *What am I worth, in one currency, on any date in the last 20
years? What did this fund really return once its distributions are counted? Which account
runs dry before the next mortgage payment?*

Other things to know before you try it:

- The web UI is in **English and Traditional Chinese**, chosen per ledger on the settings
  page or with `npm run init -- --locale en` (the CLI's output follows the ledger's language too).
  Code and docs are in English.
- It has a **Taiwan focus** (TWSE/TPEx quotes, ex-dividend calendar, labour pension,
  income-tax estimate, a broker statement importer). Accounts can be in any currency; the
  **base (reporting) currency is TWD by default** and can be set to any currency with an
  official FX series (`npm run init -- --base USD`, or 設定 in the UI). The tax estimate stays
  in TWD, as Taiwan's tax law requires.
- It is a single-user tool for a machine you control. See [SECURITY.md](SECURITY.md).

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
4. **History is regression-tested.** `npm run baseline` freezes every account's balance;
   `npm run verify` recomputes them all and fails on any difference. Change the code, run
   verify, and you know whether any balance in twenty years moved. It also checks that the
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
  writes the debit and the buy with its share count.
- A 30-day cash-flow walk that names the day an account goes negative and by how much.
- Credit cards: due dates derived from payment history, instalment plans, and a statement
  importer that **reconciles**: read a Taiwanese card statement PDF (CTBC, Taishin, DBS,
  SinoPac, Cathay United, Taipei Fubon; password-protected ones too), match every line against what you
  already entered by hand, add only what is missing (one undoable batch), and compare the
  closing balance -- recordable as a balance assertion. The card's autopay schedule takes the
  amount due.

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
  same transaction, and undoable as a batch. See [docs/agents.md](docs/agents.md).

| | |
|---|---|
| ![Net-worth curve](docs/screenshots/en/net-worth.png) | ![Allocation by class, market, currency and issuer](docs/screenshots/en/allocation.png) |
| ![Distributions and the 12-month income forecast](docs/screenshots/en/income.png) | ![Transaction browser with per-row converted amounts](docs/screenshots/en/transactions.png) |

Correctness and configuration: the ledger-health page (baseline, statement assertions,
category roles, FX and price freshness, each linked to where it is fixed), a loan edited in
the UI with its amortisation schedule, and an insurance policy's statement values and XIRR.

| | | |
|---|---|---|
| ![Ledger health: every correctness check on one page](docs/screenshots/en/health.png) | ![Loan editor with the amortisation schedule](docs/screenshots/en/loan-editor.png) | ![Insurance policy: statement values, premiums and XIRR](docs/screenshots/en/policy.png) |

<img src="docs/screenshots/en/quick-entry.png" width="300" alt="Quick entry on a phone: amount, recent accounts and categories, payee, saved with a confirmation">

## Quick start

Requirements: Node.js 20 or newer and npm. Python 3 is required for the full
`npm test` suite and static demo export (and for AceMoney import). Optional:
`pdftotext` from Poppler (broker PDF import).

**Try it first (the same on macOS, Linux and Windows):**

```bash
git clone <this repository> fenhao
cd fenhao/app
npm ci
npm run try -- --locale en
```

The first run defaults to Traditional Chinese; `--locale en` makes it English, and later runs
remember the language, so plain `npm run try` stays in English. `npm run try -- --locale zh-TW`
switches back.

The first run builds a synthetic demo ledger in a `fenhao-try` folder inside the system's
temporary directory; later runs reuse it. The server starts offline and prints its address
and the ledger's location (http://localhost:4321 by default, a free port if that one is
taken). It never touches `app/data/` and ignores any `LEDGER_HOME` / `LEDGER_DB` you have
set. Press Ctrl+C to stop it; for a fresh demo, delete that folder and run it again.

**Start your own, empty ledger** (stored in `app/data/` unless `LEDGER_HOME` says otherwise):

```bash
npm run init
npm start
```

To put the demo ledger where you choose (macOS / Linux shell syntax):

```bash
LEDGER_HOME=/tmp/fenhao-demo npm run demo
LEDGER_HOME=/tmp/fenhao-demo FENHAO_OFFLINE=1 npm start
# open http://localhost:4321
```

Then add accounts and transactions in the UI (記一筆 = new entry). Run `npm run baseline`
whenever your history is in a state you trust, and `npm run verify` after upgrades.

### With Docker

```bash
git clone <this repository> fenhao && cd fenhao
docker compose up -d                 # builds the image; an empty ledger on first start
docker compose logs fenhao           # shows the passcode generated on first start (once)
# open http://localhost:4321
```

Try the demo ledger instead: `DEMO=1 docker compose -p fenhao-demo up -d` (its own volume;
offline by default). The ledger lives in the named volume `fenhao-data`, mounted at `/data`
(`LEDGER_HOME`). Run other commands in the container, e.g.
`docker compose exec fenhao npm run verify` or `docker compose exec fenhao npm run backup`.

Inside a container the server has to listen on `0.0.0.0`, and Fenhao never does that without
a passcode, so the entrypoint generates one on first start and prints it once; the server
keeps only its scrypt hash in `/data/.passcode`. Set `LEDGER_PASSCODE` to choose your own, or
run `docker compose exec -it fenhao npm run passcode` and restart. `compose.yaml` publishes the port on the host's
loopback only. To open it from another device, publish `4321:4321` and list the names you
will type in the browser in `FENHAO_ALLOWED_HOSTS` (for example
`FENHAO_ALLOWED_HOSTS=192.168.1.20,nas.local`); any other Host header gets 421. The image
includes `pdftotext`; it does not include Python, so run the AceMoney converter on the host
and copy its output into the volume.

## Configuration

All settings are environment variables. Everything Fenhao stores lives in one directory,
`LEDGER_HOME`.

| Variable | Default | Meaning |
|---|---|---|
| `LEDGER_HOME` | `app/data/` | Directory for all instance state: `ledger.sqlite`, `.passcode` (a scrypt hash), `.session-secret`, `access.log`, `export/` (statements, imports), `backups/`, `seed/*.json` |
| `LEDGER_DB` | `$LEDGER_HOME/ledger.sqlite` | Use a different database file |
| `PORT` | `4321` | Web server port |
| `HOST` | `127.0.0.1` | Bind address. Anything other than loopback **requires a passcode** |
| `LEDGER_PASSCODE` | `$LEDGER_HOME/.passcode` | Passcode for the web UI. Once set, required from every client, localhost included. The file holds a scrypt hash: set it with `npm run passcode` (8 characters or more); a plain passcode written there by hand is hashed on the next start |
| `FENHAO_TRUST_PROXY` | unset | `1` when an HTTPS reverse proxy sits in front: its `X-Forwarded-Proto: https` then marks the session cookie `Secure` |
| `FENHAO_ALLOWED_HOSTS` | (none) | Extra Host names to accept, comma-separated; `.example.org` matches subdomains, `*` disables the check (only behind a proxy that checks Host) |
| `FENHAO_OFFLINE` | unset | `1` makes every network request fail fast; refresh becomes a no-op |
| `FENHAO_UNOFFICIAL_QUOTES` | (none) | Unofficial quote sources to enable, comma-separated: `yahoo`, `ft`, `public`, `bluegamma`, or `all`. See [Data sources](#data-sources) |
| `BACKUP_DIR` | `$LEDGER_HOME/backups` | Where `npm run backup` writes snapshots (30 kept) |
| `DEMO_TODAY` | today | `YYYY-MM-DD` end date for `npm run demo` (same date, same data) |
| `ACEMONEY_CURRENCIES` | macOS Wine install path | Path to AceMoney's `currencies.dat`, for the import tools |

The macOS backup script in `contrib/macos/` has its own variables, documented in its header.

## Importing data

| Import from | How | What comes over | Proof it is right |
|---|---|---|---|
| AceMoney | `tools/convert.py` + `npm run setup` | everything, incl. investments and bills | every balance against AceMoney's printed list |
| GnuCash (XML or SQLite) | 匯入 QIF／GnuCash page, or `npm run import -- --format gnucash book.gnucash` | accounts, categories, split and multi-currency transactions, trades, stock splits, prices, FX | per-account and per-holding reconciliation with the file |
| Quicken / MS Money (QIF) | same page, or `npm run import -- --format qif file.qif` | registers, categories, splits, transfers, investment actions, prices | per-account and per-holding reconciliation with the file |
| Any bank or card CSV | 匯入 CSV page | one account's rows, column mapping, saved profiles | duplicate flags, undo |
| Taiwanese card statements (PDF) | 匯入信用卡帳單 page, or `npm run statement -- file.pdf` | the lines missing from the ledger, with suggested categories | lines add up to the statement's totals; matched against existing entries; closing balance vs ledger |
| SinoPac trade reports (PDF) | 匯入 page | trades, T+2 settlement, new securities | the report's inventory against the ledger |
| A Fenhao JSON export | `npm run import-json` | the whole ledger | the balance baseline it carries |

Step-by-step notes for each: [docs/migrating.md](docs/migrating.md).

**AceMoney.** Fenhao imports files exported by AceMoney (`File → Export`, all accounts),
including investments, bills and categories, and can reconcile every account balance against
AceMoney's own printed list to prove the import is exact.

```bash
python3 tools/convert.py export.xml        # → $LEDGER_HOME/acemoney.sqlite
cd app && npm run setup                    # seed + price history + quotes + verify
```

You can keep using AceMoney for a while and re-import: transactions you edited or deleted in
Fenhao stay the way you left them. Format notes: [docs/acemoney-format.md](docs/acemoney-format.md).

**SinoPac Securities trade reports.** Upload the daily trade-confirmation PDF on the 匯入
(Import) page, or drop it into `$LEDGER_HOME/export/`. An upload is read first and saved there
under its trade date (a renamed download is fine; a different report already saved for that day
is never overwritten). The page previews and books each trade, its T+2
settlement and any new security, and checks the report's inventory against the ledger. The
PDF password is read from `$LEDGER_HOME/export/password`; the settlement account is set in
`seed/brokers.json`. Requires `pdftotext`.

**Card statements.** The 匯入信用卡帳單 page (`/import/statement`, also linked from each card
on 信用卡) reads a statement PDF from CTBC, Taishin, DBS, SinoPac, Cathay United or Taipei Fubon, uploaded or
picked from `$LEDGER_HOME/export/`. Most people already type their card spending in, so it
does not import blindly: every line is matched against the card account's entries and you see
three lists -- matched, on the statement but not in the ledger (proposed, with a category from
the payee's history), and in the ledger but not on the statement. Payments are only matched,
never written; instalments are matched to the whole purchase. What you tick is added as one
undoable batch, and the closing balance can be recorded as a balance assertion. The PDF
password is typed into the form (never stored) or read from a `password*` file in the export
folder. Requires `pdftotext`. CLI: `npm run statement -- FILE [--account ID] [--dry-run]`.
Other issuers: a JSON list through `npm run reconcile`, or a new parser
([docs/card-statements.md](docs/card-statements.md)).

**Restoring an export.** `npm run import-json -- ledger.json` loads a JSON export (from the
匯出 page or `npm run export -- --format json`) into an empty ledger, seed files included,
and `npm run verify` then checks every account against the balance baseline the export
carries.

**Seed files.** Loans, property, policy values, pension statements, bond terms, structured
notes and manual prices are entered in the UI (貸款, 不動產, 保單, 退休金, 債券, 結構型, 人工報價
pages) and stored in the ledger. The same data, and what has no form yet (distribution
attribution rules, an insurer's policy-fund statement figures), can also be imported from `$LEDGER_HOME/seed/*.json` by `npm run init` / `npm run
seed`; an entry edited in the UI is never overwritten by a later import. Every schema has a
documented, fictional example in [`examples/seed/`](examples/seed/).

**Any bank or card CSV.** The 匯入 CSV page (`/import/csv`) takes a CSV export (UTF-8, with
or without BOM, or Big5; up to 5 MB), guesses the columns from the header, and lets you map
date (including the ROC calendar, `115/11/05`), one signed amount or separate debit/credit
columns, payee, memo and category, plus the delimiter, decimal and thousands separators and
the sign convention. The preview flags rows it cannot parse and rows that duplicate an entry
already in the account (same date and amount, same or missing payee; matched one to one, so
re-importing an overlapping statement adds nothing). Nothing is written until you confirm;
entries go through the same write path as the entry form, unknown categories stay blank
unless you tick "create missing categories", and each import is a batch you can undo from
the same page. Save a mapping as a named profile per bank and reuse it next time.
Transfers come in as income or expense (a bank file shows only one side); edit them into
transfers afterwards.

**QIF and GnuCash.** The 匯入 QIF／GnuCash page (`/import/book`) or `npm run import -- --format
qif|gnucash FILE [--dry-run]` reads a whole book: QIF from Quicken or MS Money (bank, cash,
card, asset, liability and investment registers; `Cat:Sub` categories; split transactions;
`[Account]` transfers, matched across the two registers and written once; Buy/Sell/Div/
ReinvDiv/ShrsIn/ShrsOut/XIn/XOut/IntInc/MiscExp and their X variants; M/D'YY, M/D/YYYY or
D/M/YYYY dates; UTF-8, Big5 or Windows-1252) and GnuCash files (gzip XML or the SQLite
backend; up to 64 MB): accounts, categories, multi-split and multi-currency transactions,
stock accounts as holdings in their parent account, stock splits, the price database. The
preview maps every account onto a new or an existing one and every category onto an existing
or new one, lists what cannot be imported and why, and shows each account's resulting
balance. After the commit every account and every holding is reconciled against the file
(file balance = ledger change + the listed skips), the whole import is one batch you can
undo, and importing the same file again flags every transaction as already imported.

## Data sources

Quotes and FX are fetched only when you refresh, only for securities that have a quote
symbol, and never in offline mode.

- **Official open data, on by default:** TWSE and TPEx OpenAPI (Taiwan listings, closes,
  ex-dividend dates), FRED (US Treasury yields, and the Federal Reserve's H.10 daily
  **exchange rates**: USD, EUR, JPY, CNY, HKD, GBP, AUD, CAD, SGD, CHF, KRW and a dozen more,
  crossed through USD into the base currency). Used under their open-data licences, with attribution.
- **Unofficial sources, off by default:** Yahoo Finance (`yahoo`: US/HK quotes, same-day
  exchange rates, price history, past dividends), FT fund pages (`ft`: offshore funds), public.com
  bond pages (`public`), bluegamma (`bluegamma`: swap rates for range-accrual notes). These
  are not APIs offered for this purpose; they may break, block requests or restrict
  automated use in their terms. Enable the ones you accept, at your own risk:

  ```bash
  FENHAO_UNOFFICIAL_QUOTES=yahoo,ft npm start      # or =all
  ```

While a source is off, nothing is requested from it. Whatever it would have priced keeps its
last stored price and date, and the dashboard, the account page and the refresh summary say
"價格來源未啟用" (price source disabled) with the reason, so a frozen or missing price is
never mistaken for a real one, or for zero. You can always price a holding by hand instead
(manual prices, statement valuations).

**Exchange rates.** By default they come from FRED's H.10 series (official, no API key).
H.10 is published weekly for the week before, so the newest rate is usually 4 to 10 days
old; every rate keeps its date and source (`fred:DEXTAUS/DEXJPUS` for a cross), the
dashboard shows the date when it is more than a few days old, and a holiday uses the last
published rate, never zero. `npm run backfill` fills the history back to your first entry.
With `yahoo` enabled, Yahoo stays the FX source as before (its same-day close wins for a
given date) and FRED fills in for any currency Yahoo fails on. A currency H.10 does not
publish still needs `yahoo` (or reports as incomplete).

Details, endpoints and attribution: [THIRD_PARTY.md](THIRD_PARTY.md).

## Security model

- Binds to `127.0.0.1` by default; nothing on the network can reach it.
- LAN mode (`HOST=0.0.0.0`) refuses to start without a passcode, and the passcode then
  applies to every request, localhost included. Plain HTTP: use it on networks you trust, or
  put it behind an HTTPS overlay network. See [docs/lan-access.md](docs/lan-access.md).
- Host allow-list (DNS rebinding), same-origin checks on every write (CSRF), body size
  limits, local-only redirects, restrictive security headers, an access log.
- `/mcp` (agent access) takes bearer tokens only, never the session cookie, scoped read or
  read+write, stored hashed and revocable; browser cross-site requests to it are refused.
- No accounts, no read-only mode in the web UI, no encryption at rest: protect the machine
  and the data directory.

Threat model, known limitations and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## How it compares

Honest positioning against well-known open-source projects, as we understand them; check
their own documentation for current details.

| | **Fenhao** | Actual | Firefly III | Ghostfolio | Wealthfolio |
|---|---|---|---|---|---|
| Main job | Whole balance sheet over decades | Envelope budgeting | Double-entry money management | Investment portfolio tracking | Investment tracking (desktop) |
| Budgeting | No | Yes, its core | Yes | Not its focus | Not its focus |
| Everyday spending | Yes | Yes | Yes | Not its focus | Not its focus |
| Investments | Stocks, funds, bonds, structured notes, policies, pension | Not its focus | Not its focus | Yes, its core | Yes, its core |
| Mortgages, property | Amortised loans, 3-leg posting, dated valuations | Generic accounts | Liabilities and accounts | Manual values | Manual values |
| Multi-currency | Yes, each past balance and payout at its own date's rate | Limited | Yes | Yes | Yes |
| Balance regression test | Yes (`baseline` / `verify`) | No | No | No | No |
| Bank sync | No (file imports) | Yes, via providers | Via its data importer | No (activity import) | Mostly file import |
| Storage | One SQLite file | Local files + optional sync server | MySQL/PostgreSQL/SQLite | PostgreSQL + Redis | SQLite |
| Deployment | Node.js (no build) or Docker | Docker, hosted options, desktop | Docker | Docker | Desktop app |
| Maturity | Young, one maintainer | Established | Established | Established | Established |

The others have more UI languages; Fenhao's are English and Traditional Chinese.
Pick Actual or Firefly III to plan spending, Ghostfolio or Wealthfolio for a polished
investment dashboard. Pick Fenhao if you want a single ledger of everything, with history you
can verify, especially with Taiwanese holdings.

## Roadmap

- Structured notes and manual prices editable in the UI (loans, property, policies, pension
  and bonds already are)
- More statement importers (Taiwan brokers, more card issuers)

## Documentation

| | |
|---|---|
| [app/README.md](app/README.md) | Developer guide: architecture, invariants, derivation methods, pitfalls |
| [docs/acemoney-format.md](docs/acemoney-format.md) | The AceMoney export format |
| [docs/mortgage-reconstruction.md](docs/mortgage-reconstruction.md) | Recovering a mortgage's rate and start date from its payments |
| [docs/card-statements.md](docs/card-statements.md) | The card statement importer: supported issuers, how matching works, adding an issuer |
| [docs/card-reconciliation.md](docs/card-reconciliation.md) | Card statement reconciliation, instalments, due dates |
| [docs/insurance-returns.md](docs/insurance-returns.md) | Measuring returns on insurance policies |
| [docs/lan-access.md](docs/lan-access.md) | Using Fenhao from a phone |
| [docs/agents.md](docs/agents.md) | Connecting your own AI agent over MCP: setup, safety model, tools |
| [contrib/macos/](contrib/macos/README.md) | launchd and backup templates |

## Contributing

Contributions are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md); the engineering
rules are in [CLAUDE.md](CLAUDE.md), which also serves coding agents (`AGENTS.md` points to
it). `npm test` runs the whole check offline.

## Disclaimer

Fenhao is a personal bookkeeping tool. **It does not give financial, investment, tax or
legal advice.** Returns, forecasts, tax estimates and valuations are calculations from the
data you enter and from third-party quotes, which may be incomplete, delayed or wrong.
Check anything important against your statements and a qualified professional. The software
is provided as is, without warranty of any kind.

## Trademarks

AceMoney is a trademark of its respective owner. Fenhao can import AceMoney export files
but is not affiliated with, endorsed by or sponsored by its makers. Other names are
trademarks of their respective owners and are used only to describe compatibility.

## License

Fenhao is licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only).
You can use, modify and self-host it freely. If you distribute a modified version, or run one
as a network service for other people, you must make its source available under the same licence.
