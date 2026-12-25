# Card statement import

Code: `app/src/statements/` (parsers), `app/src/statement-import.ts` (matching, commit, undo),
`app/src/web/statement-page.ts` (`/import/statement`), CLI `npm run statement`. All figures
below are invented.

## The entry you forgot shows up by itself

Drop a card statement PDF in at the end of the month and Fenhao compares it with the ledger on
your machine (CTBC, Taishin, DBS, SinoPac, Cathay United, Taipei Fubon and Hua Nan;
Hua Nan's layout was checked against one real statement only, and a statement with
foreign-currency or instalment lines is refused). **[See it find a
missing TWD 99 purchase](https://aldix.github.io/fenhao-demo/statement-demo.html)**: the
difference goes 99 → 0 after the missing entry is added, and back to 99 after the batch is undone.

[![Eight-second reconciliation demo: the missing TWD 99 is found and the difference goes to zero. Click for the read-only demo.](screenshots/statement-preview.gif)](https://aldix.github.io/fenhao-demo/statement-demo.html)

Undo removes the entries that batch added; if the statement updated an autopay schedule, the
updated amount stays. To run it yourself with synthetic data: `cd app && npm ci && npm run
demo:statement`, then follow [docs/statement-demo.md](statement-demo.md).

**Bank accounts.** The check above reads only these seven issuers' credit card PDFs. Bank
transactions exported as CSV can be imported on the CSV import page by mapping their columns
(duplicates flagged, whole batch undoable), but a CSV import does not check statement totals or
the closing balance the way a card statement does, and deposit-account PDF statements have no
parser. Layout limits per issuer: [Supported issuers](#supported-issuers).

To ask for another institution or format, open a text-only issue naming the institution, the
file format and its column layout, with invented merchants and amounts; please never attach
statements or files, original or redacted. New card parsers are welcome with a synthetic
fixture: see [Adding an issuer](#adding-an-issuer).

## What it does

Most people who keep a ledger by hand already type their card spending in, the day it
happens. Importing a statement line by line would count all of that twice. So the importer
**reconciles** first and imports second:

1. Read the statement (a PDF uploaded on the page or picked from `$LEDGER_HOME/export/`).
2. Check the parse against the statement itself: the lines must add up to
   本期應繳 − 上期應繳, and each card's lines to its printed subtotal. A failing check is shown
   at the top, and the CLI refuses to add anything from that statement.
3. Match every line against the card account's entries, one to one, and show three lists:
   - **matched**;
   - **on the statement, not in the ledger**: proposed entries with a category suggested
     from this statement's own matches and the payee's history;
   - **in the ledger, not on the statement** (inside the statement period): usually posted
     after the closing date (dated in the last two weeks), otherwise a duplicate, the wrong
     card or the wrong date.
4. Tick what to add; it is written through the normal entry path as **one undoable batch**.
5. Compare the statement's closing balance with the ledger balance on the closing date, and
   record it as a balance assertion (`/health`, `npm run verify`) when the statement maps to
   one account.
6. Set the card's autopay to what the statement says is owed (below). This is the one thing
   written without a press, on upload (or, for a card with no account yet, on 套用對應 or when
   lines are added). Hua Nan is the exception: only 套用對應 with every card's account named changes it (see
   [Hua Nan Bank](#hua-nan-bank)).

```bash
npm run statement -- statement.pdf --dry-run            # print the three lists and the balance
npm run statement -- statement.pdf --account 12          # all cards of the statement → account 12
npm run statement -- statement.pdf --account 0001=12 --account 0002=13
npm run statement -- statement.pdf --password-file ~/pw  # otherwise $LEDGER_HOME/export/password*
npm run statement -- --undo 42
```

Without `--dry-run` the CLI adds the lines that are ticked by default, then sets the autopay
as an upload does (step 6, the same planner), also when there is nothing left to add; it prints
what it changed, or why it left the autopay alone. `--dry-run` prints what it would change and
writes nothing. The CLI moves the autopay only when every card's account is named with
`--account` in that run; otherwise it names the cards and changes no schedule. A guessed account
matches lines by date and amount, not the card, so it may be another card's, and an import
remembers it: a remembered mapping is therefore no proof either. `--undo` leaves the autopay as
it is, as on the web. Hua Nan's autopay is not
changed from the command line at all: confirm the cards with 套用對應 on the web.

## Supported issuers

| Issuer | Parser | Notes |
|---|---|---|
| 中國信託 CTBC | `ctbc.ts` | The e-statement's fonts have no Unicode map: merchant names do not extract, every number does. Instalments are recognised from the plan table (purchase date, original, remaining periods, unbilled principal). |
| 台新 Taishin | `taishin.ts` | One statement for all of the holder's cards (`(卡號末四碼:NNNN)` blocks); instalment table with each plan's total and unbilled principal. |
| 星展 DBS | `dbs.ts` | One block per card with a printed subtotal (checked); foreign amount and FX date per line. |
| 永豐 SinoPac | `sinopac.ts` | Both the e-mail statement and the downloaded one; month/day dates; `3- 1 期` instalments with the unbilled principal; 消費轉分期; rewards paid into a bank account as zero-amount lines. |
| 國泰世華 Cathay United | `cathay.ts` | Header labels do not extract; the dates and the TWD summary row do. |
| 台北富邦 Taipei Fubon | `fubon.ts` | Closing/due dates and the seven-number summary row under their labels; ROC dates with the year; one `…末４碼NNNN` header per card, no per-card subtotal. Built from one statement with TWD purchases only: payment, refund and foreign-currency lines are read by the same column rule, unconfirmed against a real statement. A dated detail row the rule cannot read, or a currency without a foreign amount, is a warning, since two offsetting misses would still pass the net totals check. |
| 華南銀行 Hua Nan (HNCB) | `hncb.ts` | Checked against one real e-statement (one card, TWD purchases, a zero-amount notice); payments, refunds, several cards and a page break are read by the same rules but unconfirmed. Foreign-currency and instalment lines are refused. Refuses instead of warning; see [Hua Nan Bank](#hua-nan-bank). |

Bank account statements, Hong Kong cards and other issuers are not parsed: use the CSV
import, the JSON reconcile ([card-reconciliation.md](card-reconciliation.md)), or add a parser.

## Hua Nan Bank

`hncb.ts` was checked against one real e-statement (one card, TWD purchases and one
zero-amount notice line), read on a scratch ledger only. The fixture (`hncbFixture` in `app/scripts/statement-fixtures.ts`)
reproduces that layout with invented figures.

**Detection** needs the bank's name (華南銀行 / 華南商業銀行, printed on the payment slip and
in the notices) and the card statement's own structure: the title 「NNN年 MM 月份信用卡電子帳單」,
the summary labels 「上期應繳總額 - 繳款金額 - 調整/退貨金額 + 本期新增款項 = 本期應繳總額」
and the detail header 「交易日 入帳日 交易摘要」. Another issuer's statement that names a Hua
Nan account as its autopay source, or a Hua Nan deposit statement, is not taken.

**The layout:** the closing and due dates are the first two ROC dates in the row under
「帳單結帳日 繳款截止日 信用額度 …」; the summary is six numbers (previous, payments,
adjustments/refunds, new charges, amount due, minimum due; the second and third printed
positive and subtracted); the detail table under 「交易日 入帳日 交易摘要 新臺幣金額
交易國家或地區 外幣折算日 幣別 外幣金額」 starts with a 「上期應繳總額：」 row, then for each card
a header 「<card name> ： NNNN********NNNN」 (the last four digits identify the card), rows
`date date description amount [country]` with ROC dates, and 「＊＊＊消費小計＊＊＊ amount」;
the table ends at 「本期應繳總額： amount」. A zero-amount row (such as an annual-fee waiver
notice) is information and is not recorded.

**Not in the sample, read by the same rules and checked by the totals only:** payment rows
(assumed to be dated rows with a negative amount, matched and never written), refunds
(a leading minus), several cards, a detail table continuing on the next page.
**Refused until a real statement shows them:** foreign-currency rows (anything after the
country column), instalments and 消費轉分期.

**Refused, not warned.** Unlike the other parsers, this one throws, so a refused statement
is never staged: no entries, no autopay change and no balance assertion, on the page and in
the CLI. It refuses on: missing dates, summary row or detail header; a statement month that
is not the closing date's; a summary row that does not add up by itself (previous − payments
− adjustments + new = due); charges that do not add up to 本期新增款項, or credits to
調整/退貨金額 (checked apart, so a charge and a credit misread by the same amount cannot cancel
out); a posting date more than 40 days before or 10 days after the closing date, or before the
transaction date (an old purchase posted this period is fine); a 「上期應繳總額：」 or closing 「本期應繳總額：」 row that differs from
the summary, or a missing closing row (details cut short); payment rows that do not add up
to 繳款金額, lines that do not add up to due − previous, a card's lines that differ from its
消費小計; any row that starts like a dated row, or ends in an amount, and is not recognised
(so two offsetting unread rows cannot pass); a date outside the year before the closing
date; a refund or payment worded as such with a positive amount; a charge outside every card
block; one last-four printed on two differently named cards; a card without its subtotal or
with lines after it. The message names the line number of the extracted text, never the row.

**Card accounts must be confirmed.** Other issuers' uploads set the card's autopay at once,
adding lines does too, and a guessed account is used and remembered (above). For Hua Nan
(the parser's `autopayOnConfirm`) an account counts only when the request itself names it as a
card account in the statement's currency: chosen in 卡片 → 帳戶 and sent with 套用對應 (on the
command line, `--account LAST4=ID` or `--account ID`), or remembered from an earlier confirmed
import and still pointing at such an account. The account the upload link brings and a guessed
one are preselected but not confirmed. Until every card of the ticked lines is confirmed, the
page is a preview: the 新增勾選的明細 button is disabled, and the balance card shows its figures
but no button to save them as a balance assertion. The check itself is in `commitStatement`, so
the web commit and `npm run statement` share it: a commit sent anyway, or a CLI run without
`--account`, is refused with nothing written, no batch and no mapping remembered, and only
confirmed cards' mappings are ever remembered. The CLI takes the whole statement or nothing:
while any card with lines (not payments, not zero) is unconfirmed it adds nothing, names the
card and exits 1, so a statement is never reported as imported with one card skipped
(`--dry-run` previews and names the card). The balance card offers to save the statement's
balance only when every card with lines is confirmed and they all map to one account (for every
issuer, the whole statement's balance is no single account's while a card with lines is
unmapped). 套用對應 is the one step that changes the
autopay, and only when it names an account for every card on the statement; 「未對應」 names
none, so the autopay stays. Adding lines never changes it, and neither does `npm run statement`.

**Known limits:** the items above that the sample did not show; the minimum due is read but
unchecked; scanned (image) statements are not read.

**Verified:** `npm test` on the synthetic fixture (every line, page breaks at every position,
each refusal above including a charge and a credit misread by the same amount, every form
posted as the page renders it: from the card page's upload link, the commit refused and
套用對應 with 「未對應」 leaving the autopay; a guessed account (2 of 4 lines) refused and not
remembered; 套用對應 confirming it sets the autopay, then the lines add and the mapping is
remembered without touching the autopay; a remembered account adds the next statement's lines;
套用對應 naming one of two cards changes nothing; the balance-assertion form absent until the
account is confirmed and saving after; the CLI refusing the guess and a non-card `--account`,
`--dry-run` writing nothing, `--account 0601=<card>` adding, re-running 0 and undoing; an
unguessable card and one of two cards named refused with nothing written, `--dry-run` naming the
card; one of two cards confirmed offering no balance assertion, both confirmed to one account
offering it; the web flow and the CLI with a refused statement leaving the ledger
unchanged, commit, a second run adding nothing, undo byte for byte). The real statement, on a
scratch ledger: 2 lines, 1 card, both totals checks passed, no warnings; CLI and web each added
the 1 missing line, a second run added 0, undo restored the ledger byte for byte; re-read after
the charge/credit and posting-date checks were added, still 2 lines and both checks passing.

## Matching rules

| Stage | Rule |
|---|---|
| Zero amount | Information (a reward paid elsewhere); nothing to record. |
| Payments | A payment line matches a transfer *into* the card, or several on the same day across the issuer's card accounts (one debit settling several cards), possibly net of a transfer out. **Payments are never written**: that would mean writing to the bank account, and when a card does not reconcile the bank is right. A payment of a different amount is reported. |
| 消費轉分期 | The conversion credit cancels the purchase it converts (same card, same amount). |
| Instalments | The ledger records an instalment purchase **whole**, on the purchase day. A period line matches that purchase: by the original amount when printed (period 1: this period + the unbilled principal), by the card's instalment plan (信用卡 → 設定 → 分期), or by an amount that splits into this period's (whole units, remainder in the first period). A missing purchase is proposed at its original amount, never at the period's. |
| Exact | Same amount, dates at most 5 days apart (transaction or posting date, whichever is closer). All candidate pairs are ranked by day gap, then by description similarity, and taken best first, so a line never steals a row a later line fits better. |
| Groups | One line = 2–4 rows (a dinner paid on the card, booked as your share plus the friends' repayment transferred out), or 2–4 lines = one row (a purchase and its foreign-transaction fee booked together); the items must be dated within a day of each other. |
| Near amounts | Within 2% (5% for a foreign-currency line): reported as an amount mismatch with a link to the entry, never accepted. |
| Offsets | A charge and a credit of the same amount on the same card, both missing (an annual fee and its waiver, a ±1 adjustment): proposed unticked. |
| Wrong date | A missing line whose amount is on the card within 31 days is proposed **unticked**, pointing at that entry: it is probably the same purchase under another date. |

New entries are expenses (charges) or income (refunds, cashback) on the card account; the
payee is the statement description without its location suffix; foreign amounts and
instalment details go in the memo.

## The closing balance

The ledger keeps the card's debt as a negative balance and records instalment purchases
whole, so on the closing date it should hold

    −(本期應繳 + unbilled instalment principal)

The page shows the gap and explains it: gap = (on the statement, not in the ledger) − (in the
ledger, not on the statement) + (amount mismatches) + residual. A residual of zero means the
gap is exactly the lines listed; anything else predates this statement (an earlier period that
never reconciled) or is an instalment whose original amount is unknown.

## The autopay

An autopay is a 週期收支 transfer from a bank account into the card account. Its template
amount is what the shortfall warnings and the 過帳 form use, and it changes every month; left
alone it keeps last month's. Reading a statement updates the occurrence due for it -- the one
whose next date falls after the closing date and at most a week past the due date:

A card with no such 週期收支 still warns: when its terms on 信用卡 say autopay, a pay-from
bank account and a due day, the shortfall warnings debit that account on the next due day for
what is still owed for it. The nominal due date names the cycle (closing date, instalment
month); the debit lands on it shifted past a weekend, which for a due day at the end of a month
can be early the next month and is still that month's occurrence. With a closing day, the cycle is the one that due date settles,
closing on the last closing date before it. Once that date has passed the amount is the
statement: the balance at the closing less what has been paid into the card since. Before it,
or with no closing day, it is an estimate, everything owed today, and the warning says so.
Instalment periods after that due month come off, for plans bought by the date the balance is
taken; a plan bought after the closing was never in it. Payments already made only lower the amount: a partial one leaves the rest due. Payments
into the card entered after today and 週期收支 occurrences into it, up to a week past the due
day, are already on the timeline and come off; later ones belong to a later due day. A card in
another currency with no rate into the bank's is not counted at the wrong size: 總覽 and the
MCP cash forecast say that account's forecast is incomplete.

That figure, before what 週期收支 pay, is 下期約 on 信用卡 (`nextDebit()` in `cards.ts`): the
page names the closing date when it goes by the statement, and what 週期收支 pay when that is
another amount. On 帳戶 a 週期收支 without an amount shows what is left of it, marked 約, for its
first payment up to a week past the due day. Where nothing says what a schedule without an
amount will be, it says 待填, never 0.

- autopays into one card only: that one takes 本期應繳, less what payments already credited
  to the printed cards in the period -- scheduled postings and transfers from a bank account
  entered by hand alike, so what was paid is never asked for again. A card that a scheduled payment reached this
  period counts as paid on its own, even when that schedule has since been edited to pay
  another card, and so does a finished schedule that posted in the period, wherever the
  posting went: next month's destination does not turn this month's per-card payments into
  one for the whole statement;
- one autopay per card on a multi-card statement (one bank debit, booked as one transfer per
  card): each takes its card's own lines on the statement -- charges, this period's
  instalments and fees, less refunds -- but only when those add up to 本期應繳 exactly, which
  they do when the previous statement was paid in full, and the parser read every row (a row
  it could not read may belong to any card, and two such rows can offset across cards with the
  totals still adding up).

  Each card's share is reduced by what payments in the period (scheduled or by hand) actually
  credited to that card, and its due occurrence takes only the rest, so paid plus scheduled
  never exceeds the share. Credits are read from the posted rows by where each one went, not
  from the schedules as they are now: a schedule edited since keeps what it paid, a final
  instalment posted to the other printed card counts there, and one posted to an account the
  statement does not print counts nowhere.

  Left alone, and said so on the page: a card credited more than its share (where the excess
  belongs cannot be told, and skipping that card while scheduling the others in full would pay
  the bank debit more than once -- this is also how a consolidated schedule's posting that
  reached the other printed card ends up); a card still owing with no occurrence due (a
  partial payment, or one posted to another account), which holds back every card, also when
  everything else is posted; and, with nothing due, a split that cannot be trusted, unless the
  total credited covers 本期應繳;
- nothing owed (a card printed with no lines this period): that occurrence is skipped
  (`skipBill`), so posting cannot pay the card twice. Only the cards printed on the statement
  count: another card of the same issuer may be on a statement of its own.

The card's account may be a guess (see below): only an autopay amount changes, and the page
names the schedule it changed. The page records what it wrote, with the accounts it used. A
different account chosen afterwards -- on the commit, or on 套用對應 alone, which a statement
with nothing left to add needs -- puts each earlier write back when the schedule is exactly
as it left it -- amount, dates, ownership, and funding account, destination, frequency and
the rest of the schedule included (edited or posted since, it stays, the page lists it, and no
later plan for that statement overwrites it), then writes for the new choice. A refusal that
wrote nothing is planned again on the next press, so dealing with an unposted occurrence and
pressing 套用對應 again is enough. Reading the same statement again cannot skip a second occurrence: after a skip the
next one is past the period, and a schedule that comes round twice in the period (weekly) is
left alone. Also left alone, and said so on the page: totals that do not check out, a card
with no account, two occurrences for one card in the period, any card's earlier occurrence
still unposted, a period already posted. Undoing the batch does not restore the old amount:
what is owed is still what the statement says. A schedule imported from AceMoney becomes the
app's (`origin = 'app'`, uid kept) when the autopay changes it, and `import-ledger` skips it
and its template from then on, so importing again cannot put the old amount or the skipped
occurrence back; deleting it records its uid in `deleted_imports` like any imported bill. Code: `app/src/autopay.ts`.

**Creating one.** When no 週期收支 pays any card on the statement, the 自動扣款 card offers
建立自扣: one monthly transfer from a bank account into one of the statement's cards, first due
on the statement's due date, for 本期應繳 less what was already transferred into those cards
between the closing date and a week past the due date (a payment made by hand is not paid
twice; paid in full, nothing is offered). The bank account defaults to the one that last paid
these cards, or another card of the same issuer; card accounts are never offered. One schedule
pays the whole statement, so later statements update it through the one-card rule above. It is
offered and accepted only when every card's account is confirmed -- named on the page (套用對應)
or remembered by a confirmed import, for every issuer -- never for a guess or the account an
upload link brought: a schedule pays a card every month, and the wrong card would be paid for
good. A remembered account counts only while it is still an open card account in the
statement's currency. A schedule the updater cannot use -- funded from an account in another
currency -- still pays the card: nothing is offered then, and the page names it. Totals that do
not add up, or no due date printed, offer nothing. The schedule is marked automatic (the bank
debits it). Because the updater nets payments by hand too, reading the same statement again keeps
the rest the schedule was created for. The route checks all of it again, so a stale page cannot
create a second schedule. Code: `autopayOffer` and
`createAutopay` in `app/src/autopay.ts`, route `/import/statement/autopay`.

## Card → account

Each card on a statement (issuer + last four digits as printed) is mapped to a card account:
the choice on the page (or `--account`), else the mapping saved by an earlier import
(`card_statement_accounts`), else a guess -- the card account whose entries match the most of
that card's lines (at least a third, and more than any other account). Mappings are saved
when lines are added and restored by undo.

## Passwords and privacy

- The password is typed into the form and used for that one read, or read from
  `$LEDGER_HOME/export/password` or any `password…` file next to it (one line each; tried in
  turn). It is **never stored**, logged or shown.
- It reaches `pdftotext` as a command-line argument (poppler has no other way), visible to
  other local users in the process list while it runs: see [SECURITY.md](../SECURITY.md).
  Error messages are rebuilt from pdftotext's own output, because Node's error message
  would repeat the command line.
- An uploaded PDF is written to a private temporary directory for `pdftotext` and deleted
  right after. Only the parsed statement is staged in `$LEDGER_HOME/import/` (mode 600,
  removed after a day) so the page can re-plan it while you choose accounts.

## Adding an issuer

1. Extract a statement: `pdftotext -layout -upw PASSWORD statement.pdf -` (keep real
   statements out of the repository).
2. Write `app/src/statements/<issuer>.ts` exporting a `StatementParser` (`types.ts`):
   `detect(text)` must be specific to that issuer; `parse(text)` returns the closing and due
   dates, the previous and closing balances (so `checkTotals` can check the parse), the cards,
   and the lines with their kind (`classify()` in `text.ts` covers the common wording) and,
   for instalments, the original amount or the unbilled principal when printed. Helpers for
   ROC dates, month/day dates and amounts are in `text.ts`.
3. Add it to `PARSERS` in `statements/index.ts`. A parser not yet checked against a real
   statement sets `unverified: true`: the issuer lists and the preview then say so.
4. Add a synthetic statement in the same layout to `app/scripts/statement-fixtures.ts`
   (invented merchants, amounts and card numbers; totals computed from the lines), run
   `npx tsx scripts/statement-fixtures.ts`, and `npm test`: every parser needs a fixture
   whose lines add up to its totals.
