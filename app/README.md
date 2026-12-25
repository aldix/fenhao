# Fenhao developer guide

How the app is built, the invariants it keeps, how its derived numbers are computed, and the
pitfalls that shaped the code. For what Fenhao is and how to install it, see the
[root README](../README.md); for the workflow, [CONTRIBUTING.md](../CONTRIBUTING.md); for the
short list of rules, [CLAUDE.md](../CLAUDE.md).

Examples in this document are invented. The engine matches no category or account names:
categories carry roles (§16) and accounts explicit fields (§6); Chinese names below are
examples of the conventions an imported ledger brings.

## Contents

1. [Shape of the app](#1-shape-of-the-app)
2. [Running it](#2-running-it)
3. [Data model](#3-data-model)
4. [Correctness machinery](#4-correctness-machinery)
5. [Importing (AceMoney, CSV, QIF, GnuCash)](#5-importing-acemoney-csv-qif-gnucash)
6. [Classification](#6-classification)
7. [Prices, FX and history](#7-prices-fx-and-history)
8. [Net worth, the curve and allocation](#8-net-worth-the-curve-and-allocation)
9. [Performance](#9-performance)
10. [Investment income](#10-investment-income)
11. [Recurring bills and posting](#11-recurring-bills-and-posting)
12. [Taiwan dividends](#12-taiwan-dividends)
13. [Bonds, structured notes and reference rates](#13-bonds-structured-notes-and-reference-rates)
14. [Loans, property, pension, insurance](#14-loans-property-pension-insurance)
15. [Reports and drill-down](#15-reports-and-drill-down)
16. [Categories](#16-categories)
17. [Web UI](#17-web-ui)
18. [Backups](#18-backups)
19. [Module map](#19-module-map)

## 1. Shape of the app

- **One Node process, server-rendered HTML, no build step, no front-end framework.**
  `src/web/server.ts` routes; page renderers in `src/web/pages*.ts` take the open database
  and return HTML. Charts are SVG generated on the server from the same data as the tables
  next to them, so the two cannot disagree. Pages work without JavaScript; the little there
  is (theme toggle, scroll keeping, background refresh) is progressive.
- **One SQLite file** (`better-sqlite3`, WAL). The schema is built and changed by numbered
  migrations (`src/migrations.ts`, version in `PRAGMA user_version`), run by `db.open()`;
  see [Schema migrations](#schema-migrations).
- **Few runtime dependencies**: `better-sqlite3`, and `@modelcontextprotocol/sdk` with `zod`
  for agent access (pinned exactly). TypeScript runs through `tsx`.
- **No telemetry, no outbound requests except quote/FX refreshes**, and those can be turned
  off entirely with `FENHAO_OFFLINE=1`.
- The UI is written in Traditional Chinese and translated at run time (English so far, per
  ledger: `meta.ui_locale`); code, comments and docs are in English. See
  [docs/i18n.md](../docs/i18n.md).

## 2. Running it

```bash
npm ci
npm run try                                                      # the demo in <os.tmpdir()>/fenhao-try, offline, any OS
LEDGER_HOME=/tmp/fenhao-demo npm run demo                       # synthetic ten-year ledger
LEDGER_HOME=/tmp/fenhao-demo FENHAO_OFFLINE=1 PORT=4400 npm start
npm test                                                         # the CI check, offline
```

An empty ledger of your own: `npm run init`, then `npm start` and add accounts in the UI.
From AceMoney: see [section 5](#5-importing-acemoney-csv-qif-gnucash).

| Script | What it does |
|---|---|
| `init` | Create the database with currencies, asset classes and a starter category tree; load seed files (`-- --locale en` for an English ledger) |
| `demo` | `init` plus the synthetic demo ledger (refuses a non-empty database; `-- --locale en` builds it in English) |
| `seed` | Build or refresh the ledger from `$LEDGER_HOME/acemoney.sqlite` (upserts; app entries survive) |
| `backfill` | Daily FX and price history for everything ever held (run once after import) |
| `refresh` | Today's quotes and FX for current holdings (`--all` includes closed positions; `--force` asks again for what arrived in the last ten minutes) |
| `setup` | `seed` + `backfill` + `refresh` + `verify`: rebuild from an import in one go |
| `baseline` | Freeze every account's balance as of the last month-end |
| `verify` | Baseline check, balance assertions, AceMoney reconciliation (if its CSV exists), net-worth identity |
| `networth`, `curve`, `alloc`, `perf`, `income`, `bonds`, `loans`, `policies`, `pension`, `cards`, `dividends`, `calendar`, `attribution` | CLI reports and their self-checks |
| `reconcile -- file.json` | Reconcile a card statement given as JSON ([docs/card-reconciliation.md](../docs/card-reconciliation.md)) |
| `statement -- FILE [--account ID\|LAST4=ID] [--password-file F] [--dry-run]`, `statement -- --undo N` | Read a card statement PDF, reconcile, add what is missing ([docs/card-statements.md](../docs/card-statements.md)) |
| `backup` | `VACUUM INTO` snapshot, compressed, 30 kept |
| `start` / `dev` | Web server / with file watching |
| `mcp` | MCP server over stdio for AI agents (`npm run --silent mcp [-- --allow-write]`); see [docs/agents.md](../docs/agents.md) |
| `test` | `scripts/check.ts`: typecheck, demo, baseline + verify, every page, net-worth sanity, the English crawl (`-- --i18n` for that alone) |
| `i18n:missing`, `i18n:unused` | Translation bookkeeping: keys without English and unwrapped Chinese per module; unused entries and conflicts ([docs/i18n.md](../docs/i18n.md)) |

## 3. Data model

### Transactions

- **Sign convention**: expense negative, income positive, transfer positive and flowing out
  of `account_id` into `to_account_id`. A transfer is **one row** with `amount` and
  `to_amount` (different across currencies), the same shape as the AceMoney export.
- **Amounts are integer minor units** in SQLite; arithmetic happens in `decimal.ts`
  (BigInt, 9 fractional digits). Share counts and prices are decimal strings.
- `trades` rows hang off a transaction (`buy`, `sell`, `dividend`, `add_shares`,
  `remove_shares`) and reference it by foreign key. **Delete trades before the transaction**;
  the reverse order fails with `FOREIGN KEY constraint failed`. Every delete, unpost and undo
  goes through `removeRows` (`entry-group.ts`), which knows what hangs on an entry.
- `origin` is `acemoney` (imported) or `app`. App-created ids start at **1,000,000** for
  transactions and **900,000** for accounts, bills and categories, far above anything an
  import produces.

### Groups, and correcting a recorded entry

Much of what a user records is several rows: a buy and the transfer that paid for it, a coupon
with its tax and its sweep to the bank, a mortgage payment with its principal and interest.
`entry-group.ts` answers which rows are one act and what the act was, from the links written
with them (`pair_id`, `coupon_postings`, and the list a recurring posting keeps of its rows,
`bill_posting_rows`) and from the complete set of rows, trades, accounts and category roles.
Recurring postings from before that list (migration 10) are found by `from_bill` + date and
judged by what the rows hold, not by the class their account or the type their bill has now:
both can have been changed since. Rows that could be what is left of a mortgage payment are
refused as a group and never treated as entries of their own.
`pair_id` may name any row of its group (older ledgers hold postings named after their last
row). Nothing is guessed from rows that merely look alike.

`edit-policy.ts` decides what may change on an entry, once, for the form (what it offers), the
agent tools (what they propose) and the write (`addEntry` with an id, which reads the rule again
inside its transaction):

- **An edit says what changed.** A field left out, or sent back with the value it has, changes
  nothing. Rows are updated in place, never deleted and re-inserted, so ids, links, tags,
  cleared states, `to_state`, split memos, `import_batch` and `uid` stay. (An edit used to
  rewrite the row and delete its pair: a memo on a coupon took the sweep to the bank away.)
- **What may change follows from the group.** Payee and memo always may. A funded trade's cash
  leg follows its price, fee and accounts, and keeps its own settlement date; a monthly fund
  purchase takes the units the bank confirms while its debit stays; each leg of a mortgage
  payment can be corrected to the statement, and the page shows what the three no longer
  account for (`mortgageGap`). A dividend or coupon posting, a set of rows that cannot be told
  apart and an entry in several categories keep their figures: they are deleted as a whole and
  recorded again. A locked field sent anyway is refused with the reason, whoever sends it.
- **A delete takes the whole act or nothing.** `deleteEntry` and `unpostBill` read the group
  under the write lock and remove exactly its rows, whichever of them was given. A recurring
  posting with a row missing, a row too many or a row linked to something else is refused
  (`postingProblem`) and nothing changes: deleting part of a mortgage payment would leave the
  rest on the loan with nothing paying for it. The reason names the rows that were found, and
  the same day's principal and interest that carry no link to them; which of those belong to it
  is not guessed. Undoing a batch takes all of its entries or none, so a refused undo leaves the
  batch to be undone later. The question asked before a delete says how many rows go and what
  the schedule does (`web/delete-button.ts`).
- **A page deletes what it showed.** An id does not say what that was: a new entry takes the
  highest id plus one, so the id of an entry just deleted can be another one's a moment later,
  an expense's in the place of a posting. Every delete and undo button sends `deleteKey`, made
  of the group's rows, categories and trades, and for a posting also of all that is said of its
  schedule: where it stands, what it goes back to or why it stays, and whether the period can be
  entered again. A page and an agent's preview promise that, and it can stop being so while no
  row changes, as when the schedule is deleted. The key is compared under the write lock; with
  another one, or none, nothing is deleted. Undoing a batch and the agent tools have read the
  rows themselves; for a posting, a draft carries the key of its preview.
- **A page is read at one moment.** It reads an entry for its list and again for the button, and
  in between the id can become another entry's: the button of a row was then for an entry that
  the page did not show. Every page, and every refused form that comes back, is made inside
  `atOneMoment` (`memo.ts`), a read transaction. So a page never writes, and what `ledgerMemo`
  keeps while one is made is kept for the ledger of that moment.
- **A total is computed when its figures change, and only then.** Brokers round, so an imported
  total can be a cent away from quantity × price ± fee. Inputs are compared as numbers
  (`1,000.0` is `1000`), and while they stand, so do the stored total, its split and its cash leg.
- **A number means what it was recorded as.** An amount is in its account's currency, so moving
  an entry to an account in another one needs the amount for it. A trade's funding transfer is
  written with one amount for both sides, so its bank has to be in the holding's currency
  (`fundingError`, for new trades, copies and edits alike); money exchanged on the way is a
  transfer of its own, with both amounts. A transfer with no `transfer_amount` has no received
  amount on record: every balance counts nothing for it, the page says so, and it stays that way
  until an amount is given. The sentence that marks a mortgage leg as an estimate is not part of
  the memo a user edits (`splitLegMemo`): it goes only when the amount is corrected, because the
  next month's interest is calibrated on the latest charge without it.
- **Some rows are known by their category's role**: a recurring payout, a dividend with its
  trade, a row on a loan account. Theirs can change to another category with the same role.
- **A refused save answers 422 with the form as it was typed** (not cached, nothing in the URL).
  An edit of an entry that is gone, or changed since the page was opened (`rev`), writes nothing
  and never becomes a new entry. A category that does not exist can be created by a second
  button of the same form, in the same transaction as the save. The page script fills in
  remembered accounts only on new entries.

`scripts/check-edits.ts` (corrections), `scripts/check-postings.ts` (deleting and undoing
recurring postings), `scripts/check-deletes.ts` (delete buttons of pages left open, or overtaken
while they were made) and `scripts/check-schedules.ts` (what an undo does to the schedule,
section 11) hold this to every column of every table, for each kind of entry, in both languages,
through the form, its script and the agent tools.

### Opening balances and first use

The account form accepts an **undated** opening balance in the account's own currency:
the balance before all recorded transactions, not a dated income or expense. Debts are
negative; investment accounts accept cash only, not holdings value or purchase cost.
An omitted field in `saveAccount` preserves the old value. Edits set an absolute amount,
require historical-impact confirmation, and reject stale forms. AceMoney openings are
read-only because its upsert owns them. Nonzero openings prevent ordinary account deletion.

To start recording today, enter the balance immediately before the first transaction you
will record (for example yesterday's closing balance, then all of today's transactions).
There is no opening date: historical balance queries include this amount at every date,
even before the account's first recorded transaction. The curve still starts at the first
ledger event; with no events it has only the requested end-date snapshot. No earlier months
are invented. A nonzero opening in a ledger with earlier transactions shows a warning and
links to a dated transfer instead. Changing an opening can invalidate assertions and the
baseline; neither is silently reset.

Accounts linked by `loans.account_id` are pass-through accounts: loan principal is valued
separately. Account edits cannot introduce a nonzero opening, and loan edits cannot create
a link to a nonzero-opening account. Seed imports apply the same opening check,
leaving the account link null and warning when it fails. Unrelated app edits preserve
existing links; conflicting balances are not automatically rewritten. `opening.ts`
uses `BALANCE_AT_SQL` to check their end-of-day balances, excluding recurring templates
and future transactions. `ledgerHealth` warns on any nonzero linked-account balance,
including a single incoming transfer or an incomplete repayment, with links to transactions
and the opening editor. A complete three-leg repayment leaves that balance at zero.

### Templates are not entries

A recurring bill is a `bills` row plus one transaction carrying `bill_id`: a **template**.
**Every balance query filters `bill_id IS NULL`.** Breaking that filter shifts every balance.
Posting a bill writes real transactions carrying `from_bill`, which do count. The two
columns mean different things; don't conflate them.

### Investment accounts are containers

A buy is two rows: a transfer from the bank into the investment account, then an expense
inside the account that turns cash into shares (with a `buy` trade). Only the transfer
crosses the account boundary, so **only cross-account transfers are investor cash flow**.
Counting both rows doubles the amount invested.

## 4. Correctness machinery

### Money never uses floats

`decimal.ts` is BigInt fixed-point. Floats are how AceMoney ended up writing
`2268.109999999999979` into its XML. One trap that bit twice: `Dec` values are scaled, so
multiplying by `D.parse('2')` multiplies by two billion. Use `x * 2n` for integer factors.

### Missing data is never zero

A missing FX rate once made every foreign asset count as 0, and net worth swung from strongly
positive to negative **without any error**. Now:

- `netWorthFrom` returns `unconverted` (currencies with no rate) and `unpriced` (holdings
  with no quote), and the dashboard shows a "this number is incomplete" banner above
  everything else.
- Every aggregate that converts currency reports what it could not convert instead of
  dropping it (`unconvertible`, `unconvertedCurrencies`). A missing quote month in a chart is
  skipped, not drawn as a dip to zero.
- The FX refresh fetches rates for every currency any account uses, closed accounts
  included. A filter that differed between the balance sheet and the FX list once left a
  currency unconverted.

### The balance baseline

`npm run baseline` freezes every account's balance **as of the last month-end** into
`balance_baseline`; `npm run verify` recomputes and compares, exiting non-zero on any
difference. The question it answers is "did a code change move any historical balance?".

- **Month-end, not today.** A baseline cut today would go red with the first entry made
  today (balances include the day). A closed month is a boundary where nothing moves.
- What turns it red is exactly what should: editing or deleting a transaction before the
  baseline date, or a change in how balances are computed. Back-filling an old entry also
  turns it red; that is the one expected false alarm, and the history did change. Re-cut
  after deliberate edits.
- Rows are keyed by **account name**, so renaming an account orphans its row; verify lists
  "accounts in the baseline that no longer exist". Re-cut.
- `npm test` builds the demo ledger, cuts a baseline and verifies it, so the baseline logic
  itself is exercised in CI.
- An independent small fixture (`scripts/check-fixed-ledger.ts`) also compares 17 rows at
  eight dates with hand-computed literal answers, including FX, card debt, rounding, and
  unposted templates. Its baseline is inserted from fixed answers, not cut by the engine;
  a deliberate one-cent error must fail it. See [the fixture arithmetic](../docs/fixed-ledger-fixture.md).

### The net-worth identity

`verify` also checks that **the dashboard's net worth equals the last point of the
net-worth curve**. They are computed by different paths (`netWorthFrom` vs the curve's
single scan). When they first disagreed, four separate causes were behind it: the curve
never applied bond market prices; the dashboard amortised the mortgage while the curve used
bank-reported balances; the dashboard skipped closed accounts that still held money; and the
dashboard counted future-dated transactions. Two of those cancelled out exactly, which is why
the gap had gone unnoticed. Rules that came out of it:

- Closed means "not in use", not "empty". Closed accounts with a balance count.
- Future-dated entries (a card payment recorded when the statement arrives) are excluded
  from "now". Which day it is comes from `ledgerToday()` (`today.ts`) everywhere: the date in the
  machine's own time zone, or in `TZ`'s. The UTC date is still yesterday's in Taipei until eight
  in the morning (`scripts/check-today.ts`).
- Market value from a quote applies **from the quote date onwards** only (see §8).

### Balance assertions: the ledger against the bank

The baseline compares the ledger with itself; it cannot see an entry that was never made,
because the missing entry was missing when the baseline was cut too. A **balance assertion**
(`assertions.ts`, table `balance_assertions`, migration 5) is a number from outside: the
balance a bank statement, card bill or banking app shows for one account on one day.

- Recorded from the account page (餘額核對: today's date, the statement balance, a source) or
  on `/health`; one per account and day (a second one replaces it).
- Compared with the ledger balance **at the end of that day** (`BALANCE_AT_SQL`, shared with
  the baseline: entries dated that day included, templates excluded), in the account's own
  currency and the ledger's sign convention: a card that owes money is negative, and an
  investment account's figure is its cash, not its holdings.
- Re-checked by `npm run verify` (any failure exits non-zero), by `/health` and by the MCP
  `ledger_health` / `list_assertions` tools. A failing assertion shows the difference and
  links to the account's entries between the last assertion that held (or a month before)
  and the asserted day, oldest first: that is where the missing or doubled entry is.
- Recorded as typed even when it fails: the point is to see the gap, not to refuse it.
- The two checks answer different questions and the UI says so: baseline = 「程式沒有改壞歷史」,
  assertions = 「帳跟銀行對得上」.

### Ledger health

`health.ts` gathers every correctness signal into one `ledgerHealth(db)`: baseline,
assertions, unmapped category roles, unconverted currencies, unpriced positions, quoted
holdings whose price is over a week old (manual prices excluded), FX older than three days,
disabled quote sources, likely duplicates, recurring amounts that drifted, uncategorised
income/expense on cash and card accounts in the last 12 months (the same rows the
transactions page lists from the link), and overdue recurring bills. Each item has a status
(ok / warn / fail / info) and the page where it is fixed. The 帳本健康度 page (`/health`), the
dashboard card (a quiet one-line score when everything passes, next to 要處理 otherwise) and
the MCP `ledger_health` tool all render this one object, so they cannot disagree. Each check
calls the detector its own page uses; nothing is re-derived.

### Derived numbers keep their provenance

Mortgage rates, bond coupons, unlisted valuations, pension figures: every derived value has a
`source` or `note` saying how it was obtained, and the UI shows it. Don't drop those columns.

### One rule, one place

Several bugs here were a rule copied into a second file and then drifting: the copy missed a
condition and counted a government child allowance as investment income for years; a copied
cash-balance walk forgot future-dated entries; a CSS block written twice was missing on the
one page that used the other copy. Extract the rule; never re-derive it.

## 5. Importing (AceMoney, CSV, QIF, GnuCash)

Pipeline (format details in [docs/acemoney-format.md](../docs/acemoney-format.md)):

```
AceMoney  File → Export (All accounts)  →  $LEDGER_HOME/export/Accounts_tmpall.xml
python3 tools/convert.py                →  $LEDGER_HOME/acemoney.sqlite   (faithful copy)
npm run setup                           →  $LEDGER_HOME/ledger.sqlite     (seed, backfill, refresh, verify)
```

`tools/convert.py` needs AceMoney's `currencies.dat` (`ACEMONEY_CURRENCIES` sets its path).
Put AceMoney's printed account list next to the export as `Account_tmpall.csv` and `verify`
also reconciles every balance against it, which proves the migration.

### Re-importing must never destroy app work

You can keep using AceMoney for a while and re-run the import. What protects the app's own
work:

- **All or nothing.** `npm run seed` is one transaction, from the first cleared row to the last
  seed file. The clearing used to be committed first, so a failure after it (a schedule with a
  posting, below) left the ledger without a single imported entry.
- **Upserts, not delete-and-rebuild**, for accounts, categories, payees and banks; otherwise
  the foreign keys of app entries break. Only `origin='acemoney'` transactions and schedules
  are cleared and re-inserted.
- **Adoption.** Editing an imported transaction sets `origin='app'`, `adopted=1` and keeps
  its `uid`. The import passes over the entry of the file that has that uid. `verify` still counts
  adopted rows on the AceMoney side, so recategorising keeps the reconciliation green, while changing
  an amount turns it red (correctly: the ledger now differs from the export).
- **Schedules.** An imported schedule that was posted, edited, skipped or set by a card
  statement in the app is the app's from then on: `origin='app'`, `uid` kept, and the import
  passes over it and its template. A posting refers to the `bills` row by id, and the file
  would bring back the old amount and dates already paid. The import works this out itself from
  what a posting (also an undone one), a skip and an edit leave behind; an amount or a skip set by
  a card statement marks the schedule at once (`takeOver`). Templates are never `adopted=1`:
  they all share one uid in the file, and go with their schedule, by its uid. `saveBill` updates the
  template where it stands, so the tags it was imported with stay; the form does not show them.
- **Tags and trades go with their entry.** They are written only for the entries that the run
  inserts. An adopted one still has its own (`origin='acemoney'` rows alone are cleared), and one
  deleted in the app has no row to put them on; writing them anyway hits the primary key or a
  foreign key and **aborts the whole import**. Editing or deleting any stock trade was enough.
- **The uid says which entry it is, its number does not.** `tools/convert.py` counts the entries
  of the file, so one added or deleted in AceMoney moves those that follow. What was edited here
  stays under its number, and so does the template of a schedule that is the app's. Every other
  entry of the file is given one before anything is written (`numbersFor` in `import-numbers.ts`):
  the one that the last import gave it, for a new one that of the file, or the next one after all
  others when that is in use. Also in use is the number of what an agent deleted or changed, until
  that is undone (`CAN_RETURN`): the row comes back under it. An entry is written with its split, its
  tags and its trade, and a template goes to its schedule under the number that one has here.
  Schedules get their numbers in the same way. What has no uid of its own is known by all that it says;
  of two that say the same, one is as good as the other.
- **Which of a day's trades came first goes by the number as well.** A sale takes its units out at
  the average cost of what came before it (`heldCost`), so a sale that gets past a buy, or a buy past a
  sale, changes the cost of what is left, with the cash and the units as they were. Before all of the
  above, the trades of one day, account and security are therefore numbered in the order of the file, and
  on the right side of those that stay. The file says which side that is, or, when it does not have the
  one that stays on that day, the numbers that the two had here so far. Where neither does, the file is
  refused, for example with a new sale on the day to which a buy was moved here. It is refused too when
  that side has no number left, also after others have given up theirs. Both messages say what to do.
  Trades that all put units in may change places; what was recorded here comes after the file's. A trade
  that an agent deleted or moved to another day comes back under the number it had, when that is undone.
  If there was an import since, `misplaced` (`mcp/changes.ts`) compares its side of the others of that day
  with what the journal says it was (`beside`), and refuses where that is another one or nothing says it.
- **Only a uid that nothing else has says so.** Before anything is cleared, `passedOver` looks up in
  the file what was edited, posted or deleted here, and refuses the file where the answer is not
  certain: the uid is missing, empty, or the zeros that all templates have; it is there twice in the
  file; or an entry of the last import that nobody touched has it too, so that the one in the file
  may be that one. A file in which nothing was changed is refused as well, for nothing in it says
  so. A ledger with such an edit or deletion therefore takes no AceMoney file any more. What was not
  changed here needs no uid. The entry form, the 週期收支 pages and the agent tools say what it costs
  before one without a uid is changed (`namelessBills` for schedules); a card statement that sets the
  amount of such a schedule does not ask. The refusals are `ImportRefused`, which the command line
  prints without a stack.
- **Numbers from `APP_ID_BASE` (1,000,000) on are the app's**, and a file with an entry there is
  refused. Earlier versions took one. An entry of it that was edited here is still the file's:
  `isImported` goes by what a row is, not by its number alone. Schedules made here begin at
  `APP_BILL_BASE` (900,000), and the numbers of the file's are those that AceMoney gave them. One with
  such a number and no uid would pass for one made here (`isImportedBill`) as soon as it was changed
  here, and come back after it was deleted, so a file that has one is refused, whoever imported it
  before. With a uid of its own it is taken, under a lower number.
- **Tombstones.** Deleting an imported row records its uid in `deleted_imports`; the import
  skips it from then on. `deleteEntry` does so for every imported row that goes (`isImported`),
  also an adopted one, and whichever row was picked: a trade is remembered when it is deleted by
  the cash leg it was given here. Every deletion has a record of its own (`rememberDeletion`,
  migration 11), also of a uid that has one already, and an agent's undo takes out the one its
  journal names: with one record to a uid, as it was before, the undo of one deletion brought back
  what another had deleted. A record does not say whether it was an entry or a schedule, so both are
  looked up. An imported entry without a uid of its own is not deleted here as long as it is as it was
  imported: the file can still be taken then, and nothing would keep the entry from coming back. Once
  it was edited here no file is taken any more, so it can go, and its record, which has no uid either,
  keeps it so. A schedule without one can always go: its `bills` row stays behind as the app's, without
  a template, and has the next file refused. Earlier versions left no record of an entry that had been
  edited first. Which ones is not guessed at: such an entry comes back with the next import, and
  deleted again it stays away.
- **Account overrides.** `accounts.name_overridden`, `class_overridden`, `closed_overridden`
  make the upsert skip that column. Currency is never editable: every transaction depends on it.
- **Categories merge by full path** onto the starter tree from `init`, so init-then-import
  does not create a second tree. Category `hidden` flags are not in the upsert column list.
- **Roles for imported categories** (`applyImportRoles`): categories the import *adds* get
  the roles their AceMoney names imply (the same rules migration 4 applied, both spellings
  of 債券/證券). Existing categories keep their roles, so a role removed in the app is not
  put back by the next import.
- **`corrections.ts` only fills blanks.** It writes the `dividend` role's category onto
  payouts that have none (the security is known from the `dividend` trade), and adopts those that
  were imported. Those without a uid of their own stay the file's, or the next one would be refused for
  what nobody changed: they are written anew with every import and filed again right after it. Earlier versions marked payouts recorded here as adopted too. `isImported` tells
  those by all that they are: a number of the app's, no uid, income, and no batch of another import.
  They leave no record when they are deleted and hold no import up. Any other adopted row without a
  uid counts as the file's. An earlier version also overwrote existing categories and destroyed deliberate ones; it now never
  touches a category that is set.

### Generic CSV import

`csv-import.ts` (logic) and `web/csv-page.ts` (the `/import/csv` page). Upload, map,
preview, commit:

- **Upload** is the app's one multipart form (`web/multipart.ts`) and the one route allowed
  past the 64 KB body limit, up to `MAX_CSV_BYTES` (5 MB). A file input cannot be sent
  urlencoded, and a Big5 file has to arrive as bytes so the decoding is chosen here. The
  file is staged in `$LEDGER_HOME/import/<16 hex>.csv` and dropped on commit (or after a day).
- **Map and preview are one GET page**; the mapping travels in the query, so pressing 預覽
  can never write. The first look guesses the layout: `guessSkipRows` (a title block above
  the table), `guessMapping` (header keywords in Chinese and English, debit/credit vs single
  amount, date format, comma decimals).
- **Decoding**: `auto` tries strict UTF-8 and falls back to Big5 (`TextDecoder('big5')`);
  a BOM is stripped. Big5 has trail bytes in the ASCII range (「餐」 is `C0 5C`, a
  backslash), so decoding happens before any CSV parsing.
- **Parsing**: RFC 4180 quoting; dates `ymd`/`mdy`/`dmy`/`roc` with any of `- / .` or none
  (`roc` adds 1911); amounts as text through `decimal.ts` with parentheses, leading or
  trailing minus, currency symbols, and the mapped separators. More than two decimals is an
  error (amounts are stored in hundredths), not a silent rounding.
- **Sign**: always the app's convention (expense negative). `sign: inverted` is for files
  where a purchase is positive; in split mode the column decides the direction and the
  cell's own sign is ignored.
- **Duplicates**: same account, same date, same effect on the account (a transfer counts
  with its direction), and the same payee or no payee on either side. Matching is one to
  one, so two identical rows against one in the ledger flag one and import the other. A
  flagged row is skipped unless its "仍要匯入" box is ticked.
- **Commit** writes every row through `addEntry` (origin `app`) inside one transaction (all
  or nothing), creates payees by exact name (ids from 900,000, like app categories), and
  creates categories only when asked (`createCategory`, two levels). Each row gets
  `transactions.import_batch`; `import_batches` keeps the file name, profile and mapping.
  **Editing a row keeps its batch** (an edit updates the row in place), so undo removes
  corrected rows too.
- **Undo** deletes the batch's remaining rows through `deleteEntry` (dependents first) and
  stamps `undone_at`. Payees and categories it created stay.
- **Profiles** are rows in `csv_profiles` (name -> mapping JSON, including the account),
  so they travel with the database and the JSON export.
- **Limits**: no transfers (one side only), one currency per file (the account's), no split
  rows, no investment trades. 5 MB per file.

### TDCC passbook check

`tdcc.ts` (parse, self-check, reconcile), `web/tdcc-page.ts` (`/import/tdcc`), CLI
`npm run tdcc`. Read-only: it compares the TDCC e-passbook's holdings and movements with
the ledger and writes nothing. The PDFs are read as `pdftotext -bbox` word boxes because a
watermark scrambles the layout text; a file that fails its own arithmetic is refused whole.
Method: [docs/tdcc-passbook.md](../docs/tdcc-passbook.md).

### Card statements

`statements/` (one parser per issuer behind `StatementParser`, registry in
`statements/index.ts`), `statement-import.ts` (plan, commit, undo), `web/statement-page.ts`
(`/import/statement`), CLI `npm run statement`. Method and issuer formats:
[docs/card-statements.md](../docs/card-statements.md).

- **Parse, then check the parse.** A parser reads `pdftotext -layout` text and returns the
  lines with the statement's own totals; `checkTotals` requires the lines to add up to
  本期應繳 − 上期應繳 and each card's lines to its printed subtotal. A parser never reads the
  ledger.
- **Reconcile, don't import.** Lines are matched one to one against the card account
  (`matchLines` in `reconcile.ts`, shared with the JSON reconcile: exact amount within 5 days,
  ranked globally by gap and description similarity; then one line = 2-4 rows or 2-4 lines =
  one row dated within a day of each other; near amounts are reported, never accepted). Only
  what is left is proposed. A missing line with the same amount on the card within 31 days
  is proposed unticked: it is probably that entry under the wrong date.
- **Payments are never written** (they match transfers from a bank, possibly split over
  several card accounts of the issuer); **instalments are matched to the whole purchase**
  (by the printed original amount, the card's `card_instalments` plan, or an amount that
  splits into this period's), and a missing plan is proposed at its original amount;
  消費轉分期 cancels its purchase; a fee and its waiver offset.
- **Balance.** Expected ledger balance at the closing date = −(本期應繳 + unbilled
  instalment principal). The page explains the gap as missing − ledger-only + mismatches, and
  shows any residual (an older period that never reconciled). One mapped account: offered as
  a balance assertion.
- **Commit** writes through `addEntry` as one `import_batches` row of kind `statement`
  (journal in `mapping`: payees created, card mappings saved). **Undo** removes the entries,
  the payees nothing else uses and restores the mappings; `npm test` checks byte for byte.
- Card → account: `card_statement_accounts` (migration 8, issuer + last four digits), saved
  on commit; unmapped cards are guessed from which card account matches most of their lines.
- The page parses once (upload or a PDF in `$LEDGER_HOME/export/`) and stages only the parsed
  statement in `$LEDGER_HOME/import/`; the PDF goes to a private temp dir for `pdftotext` and
  is deleted, the typed password is used once. `pdf.ts` rebuilds errors from pdftotext's
  stderr, because Node's own message contains the command line, password included.

### QIF and GnuCash

`qif.ts` and `gnucash.ts` read a file into a `Book` (`book-import.ts`): accounts, categories,
securities, prices, and the transactions already decomposed into Fenhao rows -- income/expense
with category splits, transfers, trades in an investment account, opening balances. The rest
is shared: `defaultMapping` (an account of the same name and currency is merged into, anything
else is created; a category whose full name exists is used), `planBook` (read-only:
duplicates, refusals, each account's resulting balance), `commitBook` (one transaction, one
`import_batches` row of kind `qif` / `gnucash` whose `mapping` column holds a journal of what
it created and the reconciliation) and `undoBookBatch`. The web page is `web/book-page.ts`
(`/import/book`; options and mapping are stored next to the staged file, not in the URL),
the CLI `npm run import -- --format qif|gnucash FILE [--dry-run]`.

- **Reconciliation is the correctness story.** Each parser computes from the raw file, without
  going through the decomposition, what every account holds (QIF: each register's total, the
  investment action table for the cash and shares; GnuCash: the sum of split quantities). After
  the commit, per account and per holding, `file = ledger change + skipped`, where skipped is
  the listed unsupported records and the duplicates. A non-zero difference is shown, never
  absorbed. QIF's own stated balances (`!Account` B lines) are shown beside it.
- **Decomposition.** QIF transfers are in both registers: legs are matched (same date, opposite
  amount; then same date and direction when the currencies differ) and written once, with the
  row kept on the trade when one side is a BuyX/SellX/DivX. A GnuCash transaction puts all its
  category splits on the account that moved most and pays the rest out as transfers; each
  piece of a foreign-currency account is converted at that split's own quantity/value and the
  last piece takes the exact remainder, so every account gets exactly its quantity. STOCK and
  MUTUAL accounts are holdings of their parent account (the container, rule 7): a buy is a
  transfer in plus a buy trade (commission = the expense splits), a sell's capital-gain split
  is absorbed into the proceeds (Fenhao computes gains from cost), a reinvested distribution
  is a dividend plus a buy, a share-only split is `add_shares` / `remove_shares`. TRADING
  splits are ignored (they only balance currencies).
- **Opening balances** become a new account's `initial_balance` when no accepted activity
  precedes them. Other openings are refused, never disguised as ordinary income/expense.
  Existing nonzero openings with unknown provenance refuse new register rows; a verified
  absorbed opening allows incremental imports. Referenced-only transfer counterparts do not
  trigger this check. Unknown opening rows targeting existing accounts still refuse, and
  exact UID duplicates still skip.
  Plan and commit both enforce this policy; use a separate empty ledger to reconcile old
  history. Existing imported transactions are not converted retroactively.
- Opening uids remain in the journal (`absorbed`); new batches also record each created
  account's opening amount. Undo refuses changed recorded openings. Legacy batches without
  opening snapshots remove their transactions but keep their accounts/openings, reporting
  them in `kept`. The normal nonzero-account deletion guard
  is bypassed only for the journal's verified amount; accounts with later dependencies stay.
- **Duplicates.** Rows carry `uid = qif:<hash>:<n>#<row>` or `gnucash:<guid>#<row>` (`origin`
  stays `app`; the AceMoney import never looks at these). A re-import skips every source
  transaction it already wrote. On accounts that already existed, a row matching one already
  there (the CSV rule: date, effect, payee) is a possible duplicate, skipped unless the user
  ticks the box.
- **Never silently dropped.** Unsupported records (QIF StkSplit, ShtSell, CvrShrt, option
  grants; GnuCash multi-security exchanges, unbalanced or dateless transactions) go to the
  skipped list with a reason and their balance effect; things that carry no money (memorized
  and scheduled transactions, classes, budgets, value-only realised-gain splits, prices that
  match no holding) are listed as notes.
- **Undo** deletes the batch's rows and those paired with them since, such as the funding
  transfer added to an imported buy (dependents first), its prices and FX rows, then the
  accounts, categories, payees, securities and currencies it created, newest first, each only
  if no foreign key still points at it; what is kept is reported. `npm test` checks that undo
  restores every table byte for byte.
- QIF has no currencies: accounts default to the base currency and the preview can change
  them. ShrsIn loses its basis (`add_shares` has no cost) and says so.

Fixtures are synthetic and generated by `scripts/book-fixtures.ts` (QIF and gzip XML in
`scripts/fixtures/`, the SQLite book at test time from the same model).

## 6. Classification

### Asset class from account names

AceMoney has no asset-class dimension, so users encode it in account-name prefixes
(`股票_`, `基金_`, `債卷_`, `保險_`, ...). `classify()` in `seed.ts` decodes them, and **the
order of its tests is load-bearing**:

- `結構型` (structured) beats `股票_`: structured-note accounts are often named `股票__結構型…`.
- `股票_` beats `基金`: a financial-holding company's name can contain the characters 基金.
- `債卷`/`債券` matches anywhere, not only as a prefix: `…銀行債卷` is a suffix.

What names cannot settle (a bare ticker, a fund brand) is settled by **how the security is
priced**: an FT tearsheet means an offshore fund, an exchange feed means a listed equity
(`classFromQuoteSource`). The user can override any account's class in the UI.

These name rules run **only at import**, and only to fill explicit fields; nothing after the
import reads an account name. The class is `accounts.asset_class`; whether a cash account is
a bank deposit (deposit insurance is summed per institution on the x-ray page, coupons can be
paid into it) is `accounts.deposit`, set on first import for cash accounts named `銀行…`,
by migration 4 for existing ledgers with the same rule, and by a checkbox on the account
form. Prefixes such as `股票_` / `債券_` are only what the app suggests when it names a new
holding account (a ledger whose bond accounts say `債卷_` keeps that spelling).

### A security's class follows the account that holds it

The import assigns a security the class of the account with the most trades for it, and
**only trades that move shares count** (`buy`, `sell`, `add_shares`, `remove_shares`). A
`dividend` trade is recorded where the cash lands, often a bank account; counting it once
classified a monthly-distribution fund as cash, inflating "cash available" by more than half.
Net worth did not move, so `verify` could not catch it; it was found by clicking into the
cash slice of the allocation chart.

### Symbols

Imported symbols come in several dialects, so "contains a dot" is not a rule:
`2330:TAI` (TWSE), `6488.TWO` (TPEx), `LU0000000000:USD` (an FT ISIN), `ABCDEFG:LX`
(FT's own code). `resolveSymbol` tries them in a fixed order. Securities the export holds with
no symbol at all are matched by **Chinese company name** against the TWSE/TPEx listings
(which publish names), with a short prefix match for listings that carry a `-KY` suffix.
`named-tickers.json` maps any remaining names explicitly; each entry should be certain,
because a wrong ticker silently prices a holding at another company's price.

## 7. Prices, FX and history

| Source | Covers | Default | Notes |
|---|---|---|---|
| TWSE / TPEx OpenAPI | Taiwan listed and OTC | On | Official open data, no key; one bulk request per board covers every listing |
| Federal Reserve Board, H.10 file | Default FX rates and FX history, crossed through USD | On | Public domain, no key; one ZIP (1.8 MB) with every series; lags 4-10 days |
| US Treasury, daily par yield curve | 10Y Treasury, to estimate range-accrual reference rates | On | Official CSV, no key; one request per year |
| Yahoo Finance chart API (`yahoo`) | US/HK equities, same-day FX, price history, dividends | Off | Unofficial endpoint |
| FT fund tearsheets (`ft`) | Offshore funds | Off | HTML page; unofficial |
| public.com bond pages (`public`) | Bond prices (per-bond URL in `bonds.json`) | Off | HTML page; unofficial |
| bluegamma (`bluegamma`) | 10Y SOFR swap rate for range accruals | Off | HTML page; unofficial |

**Unofficial sources are opt-in** (`FENHAO_UNOFFICIAL_QUOTES=yahoo,ft,public,bluegamma` or
`all`). The gate is `sources.ts`: every fetcher for an unofficial source calls
`requireSource()` first and throws `SourceDisabledError` before any request is made. The
refresh records those holdings, FX pairs, bonds and rate series in `RefreshResult.disabled`
(not `failed`: nothing was requested); `disabledNeeds(db)` lists what the ledger would need
from a disabled source, for the dashboard. A disabled source never produces a zero: a
holding keeps its last stored price and date and is labelled 價格來源未啟用; a currency
with no rate at all is reported as unconverted, like any other missing rate. Without Yahoo,
Taiwan holdings still price from the official feeds; when a board's feed lags, the lagging
close is kept (with its own date) and the refresh says so.

See [THIRD_PARTY.md](../THIRD_PARTY.md) for terms. Everything can be priced by hand instead
(manual prices, statement valuations).

- **Retries.** A fetch can fail two ways: a bad status (a response you can read) or a thrown
  error when the stream is cut mid-body (`TypeError: terminated`), which is what large
  government JSON bodies actually do. The shared loop in `market.ts` reads the body inside
  the `try`, so `attempts` really retries both, and it uses a short backoff for dropped
  connections and the long one only for 429/5xx.
- **Time limit.** Every request to a source goes through `fetchInTime` (`sources.ts`, 20 s,
  body included). Node's own limit for a first byte is five minutes, which a single silent
  host once added to every refresh. A request that timed out is not repeated in the same run,
  nor sent to Yahoo's mirror host.
- **A quick second refresh asks only for what is missing** (`runlog.ts`). Each item logs its
  outcome in `quote_runs`; one that succeeded in the last ten minutes is left alone, one that
  failed is asked for again. The logged `subject` names the row the answer is written to
  (security, bond, currency pair) and `detail` what it rested on (the symbol or page, the
  board's row and the latest session, the holdings, the days without a rate) and the price
  written; if any of it no longer matches the ledger, it is asked again.
  Intraday share prices are never reused, nor any Taiwan price while the session is open.
  Exchange rates have no close and are reused. A run that requested nothing keeps the previous
  run's time and change summary.
- **Listed but not traded.** TWSE leaves the close empty and TPEx prints dashes on a day nobody
  traded a stock. The last close stands and the summary says so. A code the board's latest table
  no longer has, a close that cannot be read and a failed Yahoo lookup are failures. Rows are
  kept for their names: in `tw_listings.quote_date`, empty means dropped from the latest table
  and null means the close could not be read.
- **Treasuries only for gaps.** The 10-year yield is requested when a market day has no
  reference rate (`missingDays`; `bondHolidays` was checked against the Treasury's published
  days, 2005-2026), and its failure is reported as the Treasury's. Days it does not have are
  not asked for again within the ten minutes. The swap spread is the median over the ten newest
  stored observations that have a Treasury rate, so a retry gives the same estimates as a run
  that got both answers at once. A CSV row that does not fit its header rejects the file.
- **A damaged H.10 file writes nothing.** The ZIP entry's checksum, the document's end and
  every `Series` boundary are checked first: a lost closing tag would otherwise file yen under
  Taiwan dollars. What to overwrite is read and written under one write lock, so a rate
  another process stores meanwhile stands. A `fred:` row stays unless the Board's figure differs
  from it by the present and by the former arithmetic. The refresh shows the rate the ledger holds, also where another source's
  rate for the day stood.
- **History** (`npm run backfill`): Yahoo's `range=max` silently downsamples to monthly;
  asking for an explicit `period1`/`period2` window returns daily data.
- **FX is fetched as USD→X** and crossed through USD. Direct cross pairs exist but their
  history is patchy; USD pairs go back decades.
- **Official FX (`h10.ts`).** The default FX source is the Federal Reserve's H.10 daily
  rates, from the ZIP on the Board's own release page: one request, every series, whole
  history (TWD from 1983). Each series has a direction (`RXI_N.B.TA` is TWD per USD,
  `RXI$US_N.B.EU` is USD per EUR; the table is `H10_FX`), and X→base is
  `(base per USD) / (X per USD)` on dates where both legs exist (with a USD base, just
  `1 / (X per USD)`); any H.10 currency can be the base. A holiday is in the file with status
  `ND` and the value -9999: only status `A` is read, so lookups carry the last known rate and
  neither a zero nor a -9999 is ever stored. The quotient is rounded once, to six places. A file that is cut off, or lacks the base's
  series, writes nothing. `source` names the series (`h10:RXI_N.B.TA/RXI_N.B.JA`). The first
  run starts a month before the ledger's first entry; later ones re-read the last 60 days,
  because H.10 is revised (November 2026 was published wrong and corrected weeks later).
  **Precedence:** H.10 never overwrites a row from another source and does overwrite its own;
  Yahoo, when enabled, overwrites any row for its date (and now sets `source` too: it used to
  update the rate only, so a Yahoo close could sit under another source's label). In
  `refresh`, H.10 is the FX source when Yahoo is off and the fallback for currencies Yahoo
  failed on when it is on; `backfill` without Yahoo fills FX history from it. `disabledNeeds`
  lists only currencies H.10 does not publish as needing Yahoo. **Lag:** H.10 is released
  weekly for the week before, so the dashboard names the rate date of any held currency whose
  rate is more than three days old.
- **Why not FRED.** Until 2026-12 both series came from FRED. It stopped answering Node's
  `fetch`, and its terms do not allow its content to be stored in a database. The figures are
  the same. Rows it supplied keep their `fred:...` source unless the Board has since revised
  them. Do not move to the Board's Data Download Program CSV either: it closes on 2027-07-01.
- **Base currency (`base-currency.ts`).** Every converted figure (net worth, the curve,
  reports, charts, exports, MCP amounts) is in the ledger's base currency:
  `meta.base_currency`, TWD when absent, so ledgers from before the setting read exactly as
  they did. Engine code calls `baseCurrency(db)`; never write a literal `'TWD'` where the base
  is meant. `fx_rates` rows are read with `quote = base`. Set it with
  `npm run init -- --base USD` on a new ledger, `npm run demo -- --base USD`, the 設定 page
  (`/settings`), or `npm run base -- USD --confirm` on a ledger with entries. A change on a
  populated ledger derives `X→new` from the rates already held (`X→old ÷ new→old` on the same
  date, `source = 'cross:<old>'`, never over a fetched row) and `fxHistoryGaps` lists every
  currency whose rate history into the base starts more than a month after its first use;
  /health shows them (歷史匯率) until a backfill or refresh fills them. Old rates are kept,
  so switching back is lossless. **TWD stays TWD where it is the law or the market:** the
  income-tax page (Taiwan's tax is assessed in TWD; `tax.ts` converts to TWD whatever the
  base and the page says so), the CDIC limit (NT$3M, converted to the base before comparing),
  the 增貸套利 page (its seed records a TWD conversion; it asks for a TWD base), the Taiwan
  dividend calendar and labour pension (TWD instruments), and per-currency display rules
  (TWD amounts shown without decimals).
- **`refresh` updates held securities only**; `--all` includes closed positions. History of
  closed positions stays for their charts.
- **Placeholder prices.** When AceMoney could not fetch a quote it sometimes wrote `1`; the
  import drops prices more than 50× below the series median (`OUTLIER_FACTOR` in `seed.ts`).
- **Known issue: one price column, two kinds of price.** Imported history is unadjusted
  (what the stock traded at), Yahoo's closes are split-adjusted. Valuation uses
  only the latest quote, so balances are right, but long-run price charts can show a step at a
  split. Fixing it needs an `adjusted` flag or a second column.
- **Performance:** `latestPrices(db, asOf)` was once 10× slower than without a date because
  `(? IS NULL OR q.date <= ?)` stops SQLite from using the `(security_id, date)` key. It is
  two statements now. Watch for that pattern. `fxDetail`/`fxTable` had a worse form of it:
  one correlated `MAX(date)` per rate row against a key that leads with date, 19 s for a
  2020 snapshot. One `ORDER BY date DESC LIMIT 1` per currency is a few milliseconds.

### The refresh explains itself

`web/change.ts` decomposes the net-worth change of a refresh into FX moves and price moves
per market, so "why did it change" has an answer on the dashboard.

## 8. Net worth, the curve and allocation

- **The curve is one scan.** `curve.ts` walks the ledger once and snapshots at each month-end,
  rather than running a balance query per month. Each snapshot uses that day's close and
  that day's FX rate: valuing a 2012 USD position at today's rate mixes years of FX drift
  into what should be asset performance.
- **Valuation precedence** for an account: policy valuation → bond market price → ledger
  balance. A bond's market price applies **from its quote date onwards**; before that the
  curve uses cost. A price observed this year says nothing about a value years ago, and cost
  is less wrong than an anachronism. The same rule applies to policy statements and pension
  statements, which is why the curve may step at a statement date (deliberately).
- **Unlisted holdings** with manual valuations: before the first known valuation, the
  earliest one is extended backwards (and the output says which months are extended).
  Counting those months as zero would cut a hole in the allocation history.
- **Allocation is by issuer, not by account.** One security held in two accounts is one
  exposure; a corporate bond is credit exposure to its issuer, not cash.
- **Currency exposure is net**: a TWD mortgage funding USD assets is a real currency
  position, so the currency table shows assets, liabilities and net, plus net-worth
  sensitivity to a 5/10/20% move.
- **Excluding a class** from the allocation chart (`?ex=real_estate`) recomputes the shares of
  the rest. A large illiquid asset otherwise squeezes everything investable into a sliver.
  Totals are unaffected.
- **The overview's allocation follows the net worth chart.** Pointing at a month shows the
  ring and legend at that month-end, from the same curve points as the chart (`curve.ts`
  `byClass`), with the same exclusions; a click holds the month, and on a phone a sideways
  drag picks it. The page carries every month's figures already rounded (`data-hist`), so
  `app.js` only swaps text and redraws arcs; the last month is today's curve point, which
  the check compares with the card as served. Months with unpriced, back-extended or
  unconverted positions say so under the legend. Month-ends only: there is no daily view.
  While a month shows, each class in the legend links to `/class?code=…&on=<month-end>`,
  which is `computeAllocation` as of that day: the same members and totals as the curve's
  month-end, class by class (the check compares them). Both value a holding quoted only
  later at its earliest quote (`earliestPrice`, on for this page only; the member says it is
  an estimate), and both file a holding under the security's class, not the account's: fund
  units in a brokerage account are a fund on the chart and on the page. Today or a date that is not one
  reads as today, and the page says which date it is with a way back to today.

## 9. Performance

`performance.ts`, `npm run perf`, the portfolio page.

- **Cash flows** are only transfers across the account boundary (§3), plus the account's
  `initial_balance` as an investment before the first flow. Missing the initial balance once
  turned a 5% XIRR into 50%.
- **Identity:** `realised + income + unrealised === totalGain`, checked for every position.
  For accounts with trades (stocks, funds), unrealised is market value − average cost and
  realised is the remainder. For accounts without trades (bonds held at cost, policies,
  rotating savings clubs), realised is always 0 and unrealised is total return − income.
  Treating coupons swept to the bank as return of capital hides a price loss behind them.
- **`add_shares` costs 0.** It means shares appeared without cash (employee share grants,
  stock dividends). Its `price` is a valuation note, not a cost; reading it as cost invents a
  cost basis and an unrealised loss on shares that were free.
- **Salary is not a distribution.** Employee-share accounts may book disposal proceeds as
  income under a salary category; those are excluded by role (`salary`, `trading_income`).
- **Sale proceeds recorded as income** (common in AceMoney) are not distributions: rows with a
  `sell` trade are excluded from income statistics.
- **Distributions do not always land in the holding account.** A dividend paid to a bank
  account, possibly in another currency than the holding's, is attributed back
  (`attribution.ts`, §10) and must be **converted at its own date** before adding it to the
  holding's return.
- **XIRR pitfalls**:
  - Short holdings annualise absurdly (−38% in six weeks is −98% a year). Open positions under
    a year show "under a year"; closed ones show both period and annualised, greyed when
    under a month, with `>9999%` and the exact value in a tooltip.
  - The period ends at the **last real cash flow**, not today. A few cents of residue left in
    a closed fund account, valued today, would stretch a four-month trade to five years, and
    can make the NPV sign never change.
  - The bisection bound is 1e12, not 10: short, profitable positions routinely exceed 1,000%
    a year, and a low cap returned no number for exactly the best trades.
  - Use XIRR, not `(1 + r)^(1/years) − 1`: most positions have many cash flows.
- **Closed positions** split profit into distributions + price difference, and the totals row
  states its identities (`B − A = E`, `C + D = E`) under the table, with the currency
  conversion of each total in its tooltip.

## 10. Investment income

**One definition:** `investmentIncomeSql()` in `income.ts`. The income page, the report's
investment card and the portfolio's income column all use it.

- **Positive list of category roles** (`DISTRIBUTION_ROLES`: dividend, bond coupon,
  structured-note coupon, policy payout). Bank interest, card rewards, rebates and similar
  siblings under the same parent are **not** distributions. Salary and trading income are
  never distributions, whatever account they land on.
- **Attribution** of payouts that land in a bank account (`attribution.ts`), three methods
  depending on what the ledger holds:
  1. the `dividend` trade on the payout, which names the security: the most reliable;
  2. comment text rules (`attribution.json`), restricted to rows that also carry a
     distribution category, so a salary row mentioning a company name is not taken;
  3. account + category + amount band, for policies with no security row. `rank: 0` takes
     every match; ranking within a month silently drops payouts whose dates drift across
     month boundaries.
  Monthly-distribution funds pay out of NAV, so judged by NAV alone they always look like
  losses; attribution is what makes their real return visible. `npm run attribution` warns
  about gaps of two or more months and rows claimed by two rules.
- **Per-date FX** everywhere: converting years of payouts at today's rate measures FX,
  not income.
- **Pension contributions are not income**; neither is employer-contributed principal.
- **Expected income** (next 12 months) uses two bases: bonds by contract
  (`face × coupon ÷ periods`, `basis=contracted`) and everything else by the trailing 12
  months (`basis=projected`). A bond with a stepped coupon keeps `coupon_stepped`, so knowing
  its maturity date does not promote a guessed rate to "contracted". Only money that reaches
  a spendable account counts as cash; growth accruing inside a policy is shown separately.
  Payers that pay once or twice a year are flagged so a monthly average is not mistaken for
  a monthly payment.
- **The report's "investment income" line is a different number**: it counts categories under
  the investment-income parent that reached cash accounts. The income card prints the
  arithmetic between the two.
- **`investmentResult()`** answers "what did investing earn in this period": realised gains
  plus distributions, from two as-of snapshots sharing the portfolio's average-cost book.
  The report's default scope cannot see gains settled inside investment accounts, and the
  "all accounts" scope counts gross buys and sells as income and expense.

## 11. Recurring bills and posting

`recurring.ts`, page `/recurring`.

- **Nothing posts itself.** Due bills appear as "to post", the amount is editable (utility
  bills vary), and posting writes real entries, moves `next_date` on and uses one of the
  payments left. Bills appear `DUE_LOOKAHEAD_DAYS` (3) before their date, because on the due
  day an interbank transfer may already be too late. Overdue bills stay until posted or
  skipped; a skipped period uses a payment too.
- **A schedule for the 29th to 31st** is due on the last day of a shorter month and on its own
  day again after it. The template keeps the date that was typed, `next_date` is the one that
  moves: `scheduleDay()` reads the day from the first where the second is a month's last day.
- **Each period is posted or skipped once.** Its record (`bill_postings`, migration 10) is
  written in the transaction that writes the entries: the date it was scheduled for (`period`;
  the entry keeps the day it was paid), the rows it wrote and what each is, and the schedule's
  date, payments left and frequency before and after. `bills` and `transactions` got no new
  column, because agent journals compare their rows whole. `postBill`, `skipBill` and the
  schedule's form check under the write lock that the schedule still is what the caller saw
  (`Seen`: the period and `billRev`, which every form and draft carries), so a page sent twice
  or from a second window writes nothing. A posting is also refused when no payment is left,
  when the period has an entry already, and when the bill has another posting on that day.
  Without a `period` only the next date is accepted: a payment can be early or late, and the
  day alone does not say which one it was.
- **A figure in one currency is not a figure in another.** A bill denominated in CNY on a TWD
  card, or a transfer between currencies saved without the amount that arrives, has nothing to
  post as it stands (`plannedFigures`): the form asks for it, and `postBill` refuses rather than
  take it 1:1. Where the two sides of a transfer differ within one currency (a fee on the way),
  changing one asks for the other.
- **Buckets follow where the money goes**, not the transaction type: fixed income, fixed
  expense, loan repayment (transfer into a loan or card), regular investing (transfer into an
  investment account), and moves between your own cash accounts (not counted). The page's net
  figure is "scheduled items only", and says so: unscheduled daily spending is not on it.
- **A bill may be denominated in another currency** than its account (rent fixed in CNY, paid
  by a TWD card); totals convert it.
- **Mortgage posting writes three legs**: the transfer to the loan account plus principal and
  interest expenses on it, which together leave the loan account's pass-through balance
  correct. Writing only the transfer accumulates a phantom balance every month.
  `companionLegs()` detects a transfer into a `loan`-class account and refuses to post when
  no matching loan exists, or when the `mortgage_principal` / `mortgage_interest` roles have no
  category (「未對應」). The legs are written to those roles' posting categories. Interest is estimated by **calibrating on the previous period's
  actual interest** (`balance × last interest / last balance × days / last days`), because
  banks accrue daily. The derived split goes into the comment as prose only. The anchor is
  the latest interest that is **not** derived (told by that comment, 「本金/利息為推算」, not by
  `from_bill`: a split corrected from the bank statement keeps `from_bill`, and early derived
  legs have none), and `days` runs from the latest interest posted of any kind. Counting from
  an older anchor once billed two months of interest on one instalment. The observations are
  the interest splits summed by date (not the parent entry's total, which may include
  principal), and only charges count: a refund in the interest category is neither an anchor
  nor the start of a period. All of the history is read, however far back the anchor is.
  The bank's charge is used only when no loan on the account changes its rate from the start
  of that charge's period up to this payment; otherwise the stated rate over the balance (a
  twelfth a year) is used, so a 0% period posts zero interest. A rate change inside a period is
  not prorated by day: reconcile that split from the statement. Negative derived interest is
  refused; zero is posted (a 0% loan repays principal only).
- **`companionLegs` amounts carry their own sign** (principal is `-principal`). Negating them
  again on write produces a phantom loan balance.
- **Fund 定期定額 (regular investment) posts two legs** when the target is an investment
  account and quantity/price/fee are filled: the debit and the in-account buy with its trade.
  All of them left blank, only the debit is written. With only some of them, a fee alone
  included, or with a price confirmed and no buy left in the form, nothing is written and the
  form comes back as it was typed: posted without its buy, the payment would look complete.
  Figures of a buy for a schedule that pays into no investment account are refused too. The
  buy (`qty × price + fee`) may legitimately
  **exceed** what arrived, because the account carries rolling cash residue; the guard only
  rejects more than three times that (a slipped decimal), when posting and when the buy is
  corrected later. It is the received amount, in the buy's own currency: what was sent can be
  in another one, or before a fee. Where an old debit has none on record, the buy keeps its
  figures and its page says how to record it again. Using the entry form to add
  the buy leg instead would create a second funding transfer; the form warns when the account
  already holds cash.
- **The price of a fund buy entered by hand is compared with the fund's last quote**
  (`fund-price.ts`). Units and price the wrong way round, or another fund's figures, leave the
  total, the limit above and every cash balance right; only the holding is wrong. Below half or
  above twice the quote, the form comes back with both prices, their dates and the quote's
  source, and nothing is written until that comparison is confirmed. It is a heuristic: two
  funds with similar prices pass it.
  - It covers the entry form (also a correction, when it changes the buy itself), the posting
    of a recurring purchase and the agent's proposals. Imports, stocks and sells are not
    asked about, nothing on record is looked for, and no quote is fetched.
  - The quote is the last one above zero of that fund, on or before the day of the buy. With
    none, or one in another currency than the account's, the buy is saved and the page says
    that its price was not checked.
  - `askingFundPrice` does the write and looks at the buy as it was stored, in the same
    transaction, and takes all of it back when there is something to ask. The confirmation
    (`key`) covers the figures, accounts, amounts, date, period and quote, and the buys like it
    on record, so it is good for one entry.
- **Undoing a posting** deletes all of its rows, or refuses when they are not all there
  (section 3, "Groups"). The schedule goes back to exactly what the record says it was, payments
  left included (also from 0 to 1), when nothing has used it since and its date, payments and
  frequency are still what the posting left. After a later posting, a skip, an edit or a
  deletion it stays as it is: none of those is undone along the way. `undoPlan` answers this for
  the undo itself, for every page and preview that says so beforehand, and as a `key` those send
  back, so an undo does what was shown or nothing.
- **A period undone after the schedule had moved on can be posted again** (`undonePeriods`,
  「可以補過帳的期數」). It was paid for once, so the new posting uses no payment and moves no
  date, also when none is left. It is chosen by the record of the undone one (`replaces`), never
  by a date close to it, and a skipped period is not offered.
- **Postings from before there were records** never move the schedule, and no period or count is
  worked out for them. An older one is deleted and the schedule stays. The latest one may have
  moved it, from where is not known, so its undo is refused; its edit page offers to delete the
  entries alone, with the rows and the date the schedule stays at (`entriesOnly`, `entries_only`
  for agents).
- **`occurrences()` is the only expansion of a schedule.** An older copy treated every
  non-monthly bill as one-off, so a weekly bill counted once in a 45-day forecast.
- **AceMoney's `NumberOfPayments = 0` means "no end"**; Fenhao's is `NULL`. Translated at import.
  In Fenhao 0 is a schedule that is over: nothing is due, and saving its form again leaves it so.
- **The number of a deleted schedule is not used again** (`meta.last_deleted_bill`): the journal
  of a deleted posting names its bill, and must not find another one there.

### Top-up warnings and the actions inbox

`/accounts` walks every cash account 30 days forward through scheduled bills **and
future-dated entries already recorded**, starting from today's balance (not including
future rows), and reports the date the balance first goes negative and the amount needed at
the **deepest** point (stopping at the first negative understates it). Two-day warnings turn
red. The triggering item is named, because deciding whether it can wait requires knowing
which one it is. It is "what happens if you do nothing", not a prediction.

`actions.ts` gathers what waits on you (top-ups, due bills, dividends gone ex but not booked)
for the dashboard, reusing each page's own logic rather than restating it. With nothing to
do, the card is absent: an always-present "all clear" panel trains you to skip it.

`actualCashflow()` (in `report.ts`) checks over the last 12 months that
`income − expense − mortgage − net invested = change in cash`. Across currencies it is off by
the FX difference between transaction-date and period-end rates; restricted to the base
currency it must be exactly 0. Single items above a threshold are listed, never removed
automatically: what counts as one-off is the user's call.

## 12. Taiwan dividends

`dividends.ts`, page `/income`.

- **Ex-dates are announced; pay dates are not.** No public endpoint has a pay date, so the
  pay lag is learnt from the ledger: the median days from ex-date to receipt, per stock when
  it has history.
- Sources stack because none covers everything: Yahoo `events=div` (past, all boards), TWSE
  `TWT48U_ALL` and TPEx `tpex_exright_prepost` (upcoming, about two months), TWSE company
  dividend data (amounts without dates). Taiwan open data writes ROC dates:
  `1150805` = 2026-08-05.
  Where both know an ex-date, the cash is what Yahoo observed and the stock dividend what the
  board announced: Yahoo reports no stock dividends.
- **Shares are counted as of the ex-date** (`date < exDate`): you must hold at the close of
  the previous trading day. Using current holdings invents "missing" dividends.
- Ex-dates over 120 days old with no receipt are `unmatched`, not "outstanding": that old, it
  was probably booked elsewhere.
- **Posting a dividend** (`postDividend`) writes gross income with a `dividend` trade on the
  holding account, the fee as its own expense, and the net transfer to the bank, which has to
  be in the holding's currency. The fee stays a separate row because Taiwan's supplementary
  health-insurance premium (2.11% on a single payment over 20,000) would otherwise hide inside
  an understated dividend. Stock
  dividends add an `add_shares` trade at cost 0. The income row *is* the receipt record; no
  separate flag.

## 13. Bonds, structured notes and reference rates

- **Bonds are cash accounts at cost** in a typical ledger: purchase cost in, coupons swept out.
  `bond_terms` (from `bonds.json`) adds face value, coupon, maturity, ISIN and a quote URL;
  `bondMarketValues()` overrides cost with the market price from the quote date onwards.
- **Coupon rates can be inferred from the ledger**: two consecutive equal coupons ÷ face value
  × frequency. Cross-check with a statement where one exists; the inferred rate plus a known
  maturity often identifies the exact issue. Record how each term was obtained in `source`.
- **Structured notes** (`structured.ts`, page `/structured`): terms and underlyings from
  `structured.json` (coupon conditions, principal protection, knock-out and conversion
  levels), and a combined stress view across notes and direct holdings (`risk.ts`). A note whose underlying has no FX rate or quote is reported, not dropped.
  Whether an underlying has locked is worked out from its closes since the observation began
  (`underlyings`), never stored. A refresh keeps the newest price only, so a day without a price,
  or with one taken while the market was open (`security_prices.note = 'intraday'`), leaves the
  lock unknown (`locked: null`, said on the pages and to agents) until `fillUnderlyingCloses`
  (`history.ts`) has asked Yahoo for that day. A weekday its answer has no session for is a
  holiday, kept in `quote_runs` under `closes:<security>`. A split of an underlying is not handled.
- **Range accruals** (`rates.ts`): a coupon paid only on days a reference rate (e.g. 10-year
  SOFR swap) sits inside a range. Two sources, kept apart in `reference_rates.source`: the
  actual swap rate (authoritative, but only recent days are public) and an estimate from the
  10-year Treasury yield (home.treasury.gov) plus a measured spread. **Estimates never pose as
  actuals**: days are reported as actual / estimated / missing, the expected coupon is a range,
  and actuals overwrite estimates. Accrual counts calendar days; a non-business day takes the
  previous fixing, which the first actual payment confirmed.
- **Coupons to post** (`coupons.ts`): bond and structured-note coupons whose date has come
  and that are not settled. A coupon posted from the list records the period it settled
  (`coupon_postings`, migration 9), so a late credit leaves the list and cannot be posted
  twice; income booked any other way settles a period when it lands within 12 days of it,
  unless it is already on record as another period's. Bonds count back from
  maturity; a note counts forward from its first coupon date and stops at maturity and at a
  closed account (an early exit ends the schedule). An FCN offers notional × rate ÷
  frequency; a range accrual offers the accrual engine's estimate for the period ending on
  that date and says so. The amount is editable either way, since an exit month is prorated.
  Posting writes the income (`bond_coupon` or `structured_coupon`), any tax, and the transfer
  to the bank. The bank defaults to where the account last swept to, or the account that paid
  for it before its first payout. Bonds post from `/bonds`, notes from `/structured`; both
  appear under 要處理 once the expected credit date has passed.
- **Carry** (`carry.ts`, `/carry`): money borrowed against property and invested, compared
  with what it costs.

## 14. Loans, property, pension, insurance

- **Loans** (`loans.ts`, `loans.json`): a loan links to its liability account by id
  (`loans.account_id`, migration 6), so renaming the account keeps the /loans link and the
  3-leg mortgage posting; `legacy_account` (the name) is only the seed file's key, resolved to
  an id on seeding, and an unresolvable name keeps the existing link. Rate and start month can be reconstructed from
  payments and one reported balance; see
  [docs/mortgage-reconstruction.md](../docs/mortgage-reconstruction.md). `outstanding()`
  starts from the latest bank-reported balance and amortises forward. Reported balances can
  also be kept in repayment comments (`mortgage-history.ts` reads them); before the first
  one it walks back through the `mortgage_principal` rows on the loan account and removes
  each drawdown (income in a `loan_drawdown` category) on its date. Drawdowns used to be
  "income over 1,000,000 in the 房子 tree": a guess by size, and an earlier, higher threshold
  missed a smaller top-up. The role says what the row is.
- **Property** (`property.ts`, `property.json`): valuations at dates, linear between them,
  flat outside. A purchase is usually recorded as a down-payment expense in an imported
  ledger; the property row is what puts the asset back on the balance sheet.
- **Labour pension** (Taiwan, `pension.ts`, `pension.json`): the authority publishes only
  cumulative contributions and cumulative returns. Value = the latest statement + any
  contributions the ledger shows after the statement date (`asOf`). When a statement prints
  no date, find it where the ledger's cumulative self-contributions equal the statement's. Returns are
  not back-filled into past months (same rule as §8). `npm run pension` reconciles the side
  the ledger can see to the unit and says plainly that the employer side rests on the
  statement alone.
- **Insurance** (`insurance.ts`, `insurance.json`): statement valuations, XIRR per policy,
  and the identity every policy account must satisfy; see
  [docs/insurance-returns.md](../docs/insurance-returns.md).

### Configuration: tables first, seed files as import

Loans, property, policy marks, pension statements, bond terms, structured notes and manual
prices are configuration the ledger cannot derive. They used to be editable only as
`$LEDGER_HOME/seed/*.json`; they are now edited in the web UI (`/loans`, `/property`,
`/insurance`, `/pension`, the bond pages, `/structured/edit`, `/prices`), and **the database
tables are the source of truth**: `loans` + `loan_rates`, `properties` +
`property_valuations` + `property_loans`, `insurance_valuations`, `pension_statements`,
`bond_terms` + `bond_coupon_steps`, `structured_products` + `structured_underlyings`, and
`security_prices` rows with `source = 'user'` (provenance in `note`, migration 7).

Why tables and not "the UI rewrites the JSON files": every module except pension already
seeded *into* a table and read the table at run time, so the forms write where the engine
already reads. Tables get backups (`VACUUM INTO`), the JSON export / `import-json` round
trip and schema migrations for free, and a form save is one SQLite transaction instead of a
file rewrite plus a re-seed. Rewriting files would also have meant either losing their
comments (`_comment` keys, ordering) or writing a JSON editor.

The seed files remain an **import path**, run by `npm run init`, `npm run seed` and
`npm run setup`, and it is idempotent:

- **Adoption** (`edits.ts`, table `seed_adopted`): an entity edited or deleted in the app is
  adopted, and the seed step skips it from then on, the same rule as re-importing the
  ledger (an edited imported transaction is adopted). Loans and properties are adopted per
  row; policy marks, pension statements, bond terms and structured notes per account (all
  of that account's rows); manual prices per security (every hand-entered price of it, so
  the seed's sweep of undeclared marks no longer touches that security).
- Seeded loans and properties keep `id = position in the file + 1` (what they always got,
  so `carry.json`'s `loanId` still resolves); rows created in the app take ids from 900,000
  and are never touched by a seed.
- `loans.json` and `pension.json`, when present, are the whole list of their non-adopted
  rows (a loan dropped from the file is removed); property, insurance and bond seeds
  upsert. A missing file seeds nothing and removes nothing. A bond price fetched since the
  file's date is kept, together with its date, yield and source.
- Pension statements were read from the file on every request; migration 2 copies the file
  into `pension_statements` once, so an upgraded ledger keeps its values without a re-seed.
- `insurance.json`'s `adjustmentIds` (ledger rows that only force a balance) stay in the
  file: they are an import artefact, not configuration.
- `manual-prices.json` keeps two things that are not prices and stay seed-only:
  `series[].values[].dividend/dividendNet` (the per-share dividends `expectedDividends`
  checks the ledger against) and `policyFundMarks` (an insurer's own units, cost and
  return for a fund inside a policy, printed by `npm run policies` as a cross-check). The
  latter is one insurer's statement layout, matched by name, read by one CLI report and
  by no page; the general form of "the statement says I hold N units" is a unit
  assertion next to `balance_assertions`, which is a separate feature, not an editor for
  this list. The prices in `series` and `quotes` are ordinary manual prices and are
  editable on `/prices`.
- Structured notes (`/structured/edit?account=`): the form takes every column of
  `structured_products` (levels and rates as percentages) plus the underlyings with their
  initial fixing; the page shows what `structuredRisk()` makes of it (status, worst name,
  buffer to conversion, next coupon, or the range-accrual day count) right after saving.
  An underlying with no `securities` row gets one in the note's currency, quoted by its
  Yahoo symbol (the seed path makes the same row in USD), with no trades, so it never
  shows as a holding. The principal at risk is the account balance, so the note's
  currency must be the account's.

Every form validates on the server and re-displays itself with the input and a Chinese
error message (HTTP 422). Amounts are parsed with `D.parse` (commas allowed) and stored in
minor units; rates are typed as percentages and stored as exact decimal fractions; every
saved figure carries a `source`/`note`, defaulting to `使用者輸入 YYYY-MM-DD`.

**Loan engine.** `schedule()` supports rate changes (`loan_rates`: the rate in force from an
instalment date on; on a change the level instalment is re-computed over the months left,
as Taiwanese floating-rate mortgages do), a grace period (`grace_months`, interest only) and
equal-principal repayment (`repayment = 'equal_principal'`). A loan with none of these
(one rate, no grace, level instalments) is computed exactly as before, with the stored
`monthly_payment`, so no existing balance moves.

## 15. Reports and drill-down

`report.ts`, pages `/report`, `/spending`, `/transactions`.

**Every number links to the rows behind it, and the rows add up to the number.** That only
holds if the drill-down carries everything the total used:

| Must carry | Otherwise |
|---|---|
| The report scope (default: cash, bank, card accounts plus mortgage interest, never mortgage principal; `cashflowScopeSql()`) | Investment-account income shows up in the list |
| Per-date FX | Small unexplained differences that look like rounding |
| Valuation-adjustment exclusions | A write-down appears as spending |
| Exact subcategory match | A parent's "direct" leaf and its whole subtree both match a prefix |

- A category with two or more children opens its **composition** first (its own pie), not
  the full list of receipts; leaves go straight to transactions.
- Pie charts show the top 7 + "other" (with how many categories it holds); "other" is not a
  link. Exclusions (`?exi=`, `?exe=`) are applied before the top 7 are chosen.
- `/transactions` sorts the **whole filtered result**, not the page, converting amounts at
  each row's own rate, and shows the converted value under foreign rows; a sort by an
  invisible value looks broken otherwise.
- Filters, ranges and exclusions are URL state: shareable, reload-safe, no JavaScript.
  Links marked `data-keep` keep the scroll position (set `history.scrollRestoration` to
  `manual` first, or the browser's own restore runs after the script).
- Verification for this area is "click every rendered link and compare", not recomputing
  URLs in code: the claim being tested is that the number you see leads to a page that agrees.

## 16. Categories

![The Category roles page: each role, the categories assigned to it, and where it is used](../docs/screenshots/en/roles.png)

- **Roles, not names** (`roles.ts`, page 分類角色 `/roles`, table `category_roles`, view
  `category_role_members`). What a category means to the engine is a role assigned to it:

  | Role | Label | Read by |
  |---|---|---|
  | `salary` (usually a subtree) | 薪資所得 | never a distribution; tax estimate's salary |
  | `reimbursement` | 公司報帳入帳 | tax (not income); 待報帳 receipts |
  | `meal_allowance` | 伙食津貼 | tax (exempt up to 3,000 a month) |
  | `reimbursable` | 可報帳支出 | 待報帳 claims |
  | `investment_income` (subtree) | 投資收入群組 | the report's investment group; recurring 固定收入 leaves it out |
  | `dividend`, `bond_coupon`, `structured_coupon`, `insurance_payout` | 股利, 債券票息, 結構型商品配息, 保單配息／增值 | the distribution list (`investmentIncomeSql`); dividend and coupon postings, import corrections |
  | `trading_income` | 買賣價差收入 | never a distribution |
  | `bank_interest` | 存款利息 | tax (interest income) |
  | `investment_fee` | 配息／票息手續費 | the fee leg of dividend and coupon postings |
  | `mortgage_interest`, `mortgage_principal` | 房貸利息, 房貸本金 | the three-leg mortgage posting and its interest calibration; carry; loan history |
  | `loan_drawdown` | 增貸撥款 | loan history |

  Many categories may share a role; a role may cover a whole subtree (new children included);
  a category may hold several roles. Roles that are written to use one posting category
  (marked, else the first assigned). SQL uses `s.category_id IN ${roleIds([...])}`, an
  uncorrelated subquery SQLite evaluates once per statement.
- **Unmapped is never zero.** `ROLES[].needed(db)` says whether this ledger needs a role
  (bond coupons only with a bond account, mortgage legs only with a loan account, ...).
  A needed role with no category is a failing item on `/health`; a feature that needs it
  refuses to post or shows 「未對應：請在分類設定指定『X』」 instead of a total.
- **Migration 4** gave existing ledgers exactly the roles the old literal matches implied:
  `LIKE '工資與薪水%'` and `'投資收入%'` as subtrees, exact names for the distribution, interest,
  fee and reimbursement categories, leaf names 貸款利息/貸款本金 (plus every `%本金` the loan
  history summed), and the 房子 categories that actually held a drawdown. The proof was every
  CLI report and every page of a real ledger, before and after, compared as text.
- The starter tree (`init.ts`, `CATEGORY_TREE`) gets `STARTER_ROLES` and now uses the
  correct spellings 債券/證券; `npm test` checks every name in `STARTER_ROLES` exists.
- **Creating a category is deliberate**: `resolveCategory` accepts only existing full names, so
  a typo cannot silently become a new category. New categories need a `parent:child` path.
- **Hiding instead of deleting** (`categories.hidden`): imported trees carry hundreds of
  never-used defaults, and deleting them only lasts until the next import. Hidden categories
  leave the picker but still resolve when typed in full. Parents and app-created categories
  are never auto-hidden. Only app-created, unused, childless categories can be deleted (their
  roles go with them).

## 17. Web UI

- **Security**: `web/security.ts` (Host allow-list, same-origin writes, body limit, safe
  redirects, headers), `web/auth.ts` (session cookie, login throttle, 登出所有裝置) and
  `passcode.ts` (scrypt-hashed passcode, session secret, `npm run passcode`). The
  server refuses to bind off loopback without a passcode, and once set, the passcode is
  required from localhost too, because a local reverse proxy makes every request look local.
  See [SECURITY.md](../SECURITY.md) and [docs/lan-access.md](../docs/lan-access.md).
- `card(..., { collapsed })` renders a native `<details>`. Open/closed state is decided by
  the caller from the data (a 200-month table starts collapsed, a 3-month one open), not
  remembered.
- Charts use a colour-vision-safe categorical palette; **liabilities are hatched** so they
  never collide with a category colour; the allocation-change chart shows asset classes only.
- Mobile (checked at 375 px, no horizontal page overflow):
  - Navigation gets its own row: the primary tabs scroll (fade at their edge) and 更多 stays
    pinned at the right; its panel also lists the primary tabs, so every page is two taps
    away without scrolling.
  - Tables freeze the first column (`position: sticky` needs `border-collapse: separate`).
  - Dates never wrap (`.nb`); don't fix squeezed columns with `min-width`.
  - Grids use `minmax(0, 1fr)`, never `1fr`, whose implicit minimum lets content push a
    card wider than the screen.
  - Sticky elements inside a `colspan` cell must be sticky on the form, not the cell: a
    sticky element only moves within its containing block.
  - Axis labels sit inside the plot area and thin out on narrow screens.
- **Configuration editors** (`web/config-pages.ts`): `/loans/edit`, `/property`,
  `/property/edit`, `/insurance`, `/insurance/edit`, `/pension`, `/pension/edit`,
  `/bonds/edit`. Their POSTs go through `configPost`; a refused save is rendered again with
  the input and the reason (HTTP 422) instead of redirecting, a good one redirects. Deletes
  confirm through `data-confirm`. Validation lives with each engine, not in the page.
- **No inline script** (`web/assets.ts`, `web/static/app.js`, `app.css`): the CSP is
  `script-src 'self'`, and stylesheets/`<style>` are `'self'` too (only `style=""`
  attributes stay allowed). Page behaviour lives in `static/app.js`, one block per page that
  does nothing where its element is absent; forms ask for it with data- attributes
  (`data-confirm`, `data-prompt` + `data-prompt-field`, `data-autosubmit`, `data-disables`,
  `data-typesync`), and server-computed lookups travel as HTML-escaped JSON in data-
  attributes (`#ef`'s `data-kinds`, `#secform`'s `data-hint`). Never add `<script>`,
  `<style>` or an `on*=` attribute to a page: `npm test` crawls every page and fails on one.
  Assets are served before the passcode check (the login page needs `login.css`) with a
  content hash in the URL (`assetUrl`).
- **Navigation** (`NAV` in `web/layout.ts`): each item has a `group`. `primary` items are tabs;
  the rest sit under 更多, a native `<details>` (a few lines in `static/app.js` only close it
  on an outside click or Escape). On a page inside 更多 the summary shows that page's name. Below
  1000 px, where the tabs stop fitting and the strip scrolls, the panel also lists the tabs. A
  new page goes in `NAV` with a group; `npm test` checks every `NAV` href is in the header.
- **Installable app** (`web/pwa.ts`): `/manifest.webmanifest` (start `/`, shortcut 快速記帳),
  icons in `web/static/` (the favicon's abacus; PNGs rendered from the SVGs with headless
  Chrome), `/sw.js` and `/offline.html`. These are served before the passcode check (browsers
  fetch a manifest without cookies; none of them holds ledger data). The service worker
  precaches only those files: **pages are never cached** -- navigations always go to the
  network and fall back to the offline page, because a stale balance shown as current is
  worse than none. Bump `CACHE` in `pwa.ts` when a cached file changes. Browsers allow
  service workers only on `localhost` or HTTPS, so on a plain-HTTP LAN address the page is
  still installable from the share menu but has no offline page.
- **Quick entry** (`web/quick.ts`, `/quick`): expense or income only, saved through
  `addEntry`; accounts and category chips ordered by most recent use, payee typed with
  autocomplete (`payeeIdFor` creates a new one, inside the same transaction as the entry, so
  a refused entry leaves no payee). After saving it redirects back with the same account and
  type and a toast linking to the entry's edit form. The date defaults to the phone's own day.
- Writes use POST/redirect/GET, so a reload never re-submits.
- **AI 代理** (`web/agents-page.ts`, `/agents`): MCP tokens (made, shown once, revoked),
  setup snippets for stdio and HTTP clients with this installation's paths, the batches
  agents wrote (each with undo) and the recent tool calls. The MCP layer itself is
  `src/mcp/`; the safety model is in [docs/agents.md](../docs/agents.md).
- **Ledger health and roles** (`web/health-page.ts`): `/health` (帳本健康度, under 更多 ›
  分析), the dashboard card, the 餘額核對 panel on every account page (record today's statement
  balance in one step; it opens folded until the account has one), and `/roles` (分類角色,
  under 更多 › 記帳與資料) with each role's explanation, its categories, the posting
  category, and a form to add one (full name, optionally the whole subtree). POSTs:
  `/assertion/save`, `/assertion/delete`, `/roles/assign`, `/roles/remove`, `/roles/posting`.
- The login page deliberately does not use the app shell: nothing worth reading renders
  before authentication.
- **UI language** (`i18n/`, `locale.ts`; contributor guide in [docs/i18n.md](../docs/i18n.md)):
  strings are written in Chinese and wrapped in `t()` / `tn()` / `tc()`; the Chinese is the
  key, English lives in one JSON file per source module (`i18n/en/<module>.json`, loaded by
  listing the directory, so parallel work never shares a file). The ledger's
  `meta.ui_locale` picks the language; the server runs each request in it through
  AsyncLocalStorage, so engine text (health items, 未對應, errors, posting memos) is
  translated without threading a parameter. Choices and why:
  - *Chinese as the key, not symbolic ids*: the code stays readable as it was, the zh-TW
    output is unchanged by construction (phase A diffed every route before and after; only
    `/settings` changed, by the new language card), and a missing translation degrades to
    the Chinese instead of an id.
  - *JSON, not TypeScript dictionaries*: a top-level `await import()` of per-module `.ts`
    files fails whenever an importer is compiled to CommonJS; JSON loads synchronously from
    the CLI, the MCP stdio server and the web server alike.
  - *The setting lives in the ledger, not the browser*: text the engine writes into the
    ledger (memos, provenance notes) and the starter category tree follow the same language
    as the pages, and an MCP client, the CLI and every device agree.
  - Page-script strings travel as a `data-i18n` attribute, emitted only outside zh-TW, so
    `static/app.js` holds no dictionary and the zh pages stay byte for byte the same.
  - `ledgerMemo` adds the locale to every cache key; switching language on `/settings`
    renames the fixed asset classes (`setLedgerLocale`) and nothing the user named.
  - English labels run about half again as wide as the Chinese. Layout fixes that only
    English needs are `html:lang(en)` rules in `app.css` (the header's tabs, gaps and
    search box, so the eight tabs and the longest More label fit at 1280px; card titles on
    one line), which leave the Chinese pages as they were.
  - `npm test` fails on any Chinese on an English page (every route, entity page, the
    states a redirect or link produces, and a degraded ledger) and on a key two
    dictionaries translate differently. English screenshots are in `docs/screenshots/en/`.

## 18. Backups

`npm run backup` writes a `VACUUM INTO` snapshot (consistent even while the server runs),
gzip-compressed, keeping 30, into `$LEDGER_HOME/backups` (`BACKUP_DIR` overrides).

- **Don't copy the live file with a file manager.** With WAL, a copy taken while the server
  writes can be torn and the WAL left behind; you find out on restore.
- The database is the only thing that cannot be rebuilt: app-entered transactions and bills
  exist nowhere else. Imports can be re-run, seed files live in `$LEDGER_HOME/seed`, price
  history can be re-fetched.
- Verify a snapshot: `PRAGMA integrity_check` and a row count.
- `contrib/macos/backup-daily.sh` adds a git mirror of the checkout and the `export/` folder,
  for a launchd or cron schedule. Under launchd, export `PATH` in the script: `npm`'s
  `#!/usr/bin/env node` fails with exit 127 on launchd's minimal PATH. Backups are
  unencrypted; a cloud-synced destination stores the ledger in the clear.

### Schema migrations

`src/migrations.ts` holds `MIGRATIONS`, an ordered, append-only list; `db.open()` runs the
pending ones. The version is `PRAGMA user_version` (in the database header, committed in the
same transaction as the migration; a `schema_migrations` table would travel with every JSON
export). `SCHEMA_VERSION` is the last migration's version and is the one number exports carry.

- Migration 1 is the schema when versioning began: `src/migrations/001-baseline.sql`
  (frozen) plus the columns older databases got by `ALTER`. A database from before
  versioning (`user_version` 0) that already has every table, index and column of it is
  stamped 1 without any change; an older one is backed up and brought up to it.
- Before any migration runs on a database that has tables, the file is copied with `VACUUM
  INTO` to `$LEDGER_HOME/backups/pre-migration-<version>-<timestamp>.sqlite` (`BACKUP_DIR`
  overrides; `<version>` is the version being migrated to). If the copy fails, nothing is
  migrated: the server refuses to start and the CLI exits with the reason. These files are not
  pruned by `npm run backup`.
- Each migration runs in its own `BEGIN IMMEDIATE` transaction with its version stamp; a
  failure rolls that migration back whole and names the backup. A database stamped with a
  version newer than the code knows is refused.

**Adding a migration** (any schema change: table, column, index, data conversion):

1. Append ``{ version: <last + 1>, name: '<what and why>', up: (db) => db.exec(`...`) }`` to
   `MIGRATIONS`. Never edit, reorder or delete a migration that has been committed, and never
   edit `001-baseline.sql`: ledgers that already ran it will not run it again.
2. Write it for a database that is exactly at the previous version (no `IF NOT EXISTS`
   guesswork needed). A table rebuild (SQLite cannot drop a constraint or change a type in
   place) sets `foreignKeysOff: true`; `foreign_key_check` must then be empty before commit.
3. If a column changes meaning, convert the data in the same migration: an older JSON
   export restores through it too.
4. `npm test` builds the demo ledger through every migration and restores a JSON export;
   add a check to `scripts/check.ts` (`migrations()`) for anything the migration converts.

### Export and restore

`export.ts`, the 匯出 page (`web/export-page.ts`, downloads at `/export/ledger.json`,
`/export/transactions.csv`, `/export/ledger.beancount`) and
`npm run export -- --format json|csv|beancount [--out file]`.

- **JSON** is every table except two caches (`tw_listings`, `quote_runs`), rows as arrays in
  the column order given under `schema`, plus the parsed seed files. Header:
  `format: "fenhao-ledger"`, `formatVersion`, `schemaVersion` (`SCHEMA_VERSION`, the last
  migration's version), `baseCurrency`. Rows are in rowid order, so two exports
  of the same ledger are identical apart from `exportedAt`.
- **Restore** (`importJson`, `npm run import-json -- file`) only into a ledger with no
  accounts and no transactions; reference rows `init` created are replaced. A dump from a
  newer schema is refused; an older one is loaded into an in-memory database built at its
  own version and taken through the same migrations as a ledger file, then restored. Rows go in with
  foreign keys off (the tables refer to each other in cycles) and `PRAGMA
  foreign_key_check` must be empty before the transaction commits. Columns the current
  schema lacks are dropped and reported; columns it has that the export lacks take their
  defaults. Seed files are written only when absent. The export carries the balance
  baseline, so `verify` on the restored ledger is the round-trip test (`npm test` does it,
  and also compares a second export of the restored ledger table by table).
- **CSV**: one row per split, ledger sign convention, UTF-8 with BOM, templates excluded.
- **Beancount**: asset classes become `Assets:<Class>:<name>` / `Liabilities:...`; names keep
  their CJK characters, but a component must start with an upper-case letter or digit, so one
  that starts with CJK gets an `X-` prefix (`Expenses:X-飲食:X-餐廳`); other
  punctuation becomes `-`, and the original name is `name:` metadata. Categories go under
  `Income:` or `Expenses:` by the sign they are mostly used with. Cross-currency transfers
  carry the received amount as `@@`. Buys are lots at total cost net of commission
  (`{{...}}`), sells reduce lots with `{}` at the trade price (`option "booking_method"
  "FIFO"`; the app itself uses average cost, so per-sale gains can differ, cash and units
  do not), and `add_shares` lots cost 0. Opening balances come from `initial_balance`, and
  a `balance` assertion per account and currency closes the file. Valuations that are not
  entries (property, loan schedules, policy/pension/bond marks) are only in the JSON.
  `bean-check` is not an npm dependency; `scripts/beancount-lint.ts` checks the structure (names,
  opens and currency constraints, declared commodities, per-currency balancing, lots never
  negative, every balance assertion) and runs in `npm test`, and CI runs the real
  `bean-check` (Beancount 3) on the demo export.

## 19. Module map

| Area | Files |
|---|---|
| Foundation | `decimal.ts`, `db.ts`, `migrations.ts` (+ `migrations/*.sql`), `paths.ts`, `seedfile.ts`, `offline.ts`, `init.ts`, `base-currency.ts`, `today.ts` |
| UI language | `i18n/index.ts` (`t`, `tn`, `tc`, `N_`, request locale), `i18n/catalog.ts`, `i18n/en/*.json`, `locale.ts` (`meta.ui_locale`), `../scripts/i18n.ts` |
| Entry and editing | `entry.ts`, `entry-group.ts` (rows that are one act), `edit-policy.ts` (what may change, and the change), `fund-price.ts` (a fund buy against the fund's quote), `accounts.ts`, `securities.ts`, `search.ts` |
| Import | `seed.ts`, `import-ledger.ts`, `import-numbers.ts`, `corrections.ts`, `brokers.ts` (SinoPac PDFs), `csv-import.ts`, `book-import.ts` + `book-file.ts` + `qif.ts` + `gnucash.ts` + `xml.ts` (QIF / GnuCash), `statements/*.ts` + `statement-import.ts` + `pdf.ts` (card statements), `../tools/*.py` |
| Quotes and FX | `market.ts`, `refresh.ts`, `history.ts`, `manual-prices.ts`, `rates.ts`, `h10.ts`, `unzip.ts` |
| Balance sheet | `networth.ts`, `curve.ts`, `allocation.ts`, `movers.ts`, `xray.ts`, `anomalies.ts` |
| Investments | `performance.ts`, `attribution.ts`, `income.ts`, `dividends.ts`, `bonds.ts`, `coupons.ts`, `structured.ts`, `risk.ts`, `carry.ts` |
| Liabilities and other assets | `loans.ts`, `mortgage-history.ts`, `property.ts`, `pension.ts`, `insurance.ts`, `cards.ts`, `reconcile.ts`; `edits.ts` (seed adoption, form parsing) |
| Cash flow | `recurring.ts`, `actions.ts`, `report.ts`, `reimburse.ts`, `tax.ts` |
| Checks | `baseline.ts`, `assertions.ts`, `health.ts`, `verify.ts`, `../scripts/check.ts`, `../scripts/beancount-lint.ts`, `demo.ts` |
| Category roles | `roles.ts`, `web/health-page.ts` (`/roles`) |
| Export | `export.ts`, `web/export-page.ts` |
| Agent access (MCP) | `mcp/server.ts` (tools), `mcp/read.ts`, `mcp/drafts.ts`, `mcp/changes.ts` (trades, dividends, edits, deletes), `mcp/tokens.ts`, `mcp/stdio.ts`, `mcp/http.ts`, `web/agents-page.ts` |
| Web | `web/server.ts` (routes), `web/layout.ts`, `web/pages*.ts`, `web/charts.ts`, `web/change.ts`, `web/jobs.ts`, `web/auth.ts`, `web/security.ts`, `web/csv-page.ts`, `web/statement-page.ts`, `web/multipart.ts`, `web/config-pages.ts` (loan, property, policy, pension and bond editors) |
| CLI | `cli.ts` |

### Repeatable statement demonstration

`npm run demo:statement` creates a fresh synthetic household and a fixed three-line
statement in a new system temporary directory. See [the rehearsal guide](../docs/statement-demo.md)
for the missing-purchase, preview, confirm, reconciliation and undo story, local server
commands, and cleanup. It never opens an inherited ledger or starts a server.

### Local static demonstration

`npm run demo:static -- --base-path /fenhao-demo/` generates a fresh synthetic
household, captures selected pages and the statement story, then exports script-free
HTML and CSS into a system temporary directory. The live renderer and crawler route
inventory are reused; no real ledger or arbitrary server URL can be supplied.
See [static demo export](../docs/static-demo.md) for preview, limitations and cleanup.
Python 3 (standard library only) parses/transforms HTML; `npm test` verifies both root
and subpath exports. This is a development tool, not a public server mode.
