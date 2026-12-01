# Card statement import

Code: `app/src/statements/` (parsers), `app/src/statement-import.ts` (matching, commit, undo),
`app/src/web/statement-page.ts` (`/import/statement`), CLI `npm run statement`. All figures
below are invented.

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
   lines are added).

```bash
npm run statement -- statement.pdf --dry-run            # print the three lists and the balance
npm run statement -- statement.pdf --account 12          # all cards of the statement → account 12
npm run statement -- statement.pdf --account 0001=12 --account 0002=13
npm run statement -- statement.pdf --password-file ~/pw  # otherwise $LEDGER_HOME/export/password*
npm run statement -- --undo 42
```

Without `--dry-run` the CLI adds the lines that are ticked by default.

## Supported issuers

| Issuer | Parser | Notes |
|---|---|---|
| 中國信託 CTBC | `ctbc.ts` | The e-statement's fonts have no Unicode map: merchant names do not extract, every number does. Instalments are recognised from the plan table (purchase date, original, remaining periods, unbilled principal). |
| 台新 Taishin | `taishin.ts` | One statement for all of the holder's cards (`(卡號末四碼:NNNN)` blocks); instalment table with each plan's total and unbilled principal. |
| 星展 DBS | `dbs.ts` | One block per card with a printed subtotal (checked); foreign amount and FX date per line. |
| 永豐 SinoPac | `sinopac.ts` | Both the e-mail statement and the downloaded one; month/day dates; `3- 1 期` instalments with the unbilled principal; 消費轉分期; rewards paid into a bank account as zero-amount lines. |
| 國泰世華 Cathay United | `cathay.ts` | Header labels do not extract; the dates and the TWD summary row do. |
| 台北富邦 Taipei Fubon | `fubon.ts` | Closing/due dates and the seven-number summary row under their labels; ROC dates with the year; one `…末４碼NNNN` header per card, no per-card subtotal. Built from one statement with TWD purchases only: payment, refund and foreign-currency lines are read by the same column rule, unconfirmed against a real statement. A dated detail row the rule cannot read, or a currency without a foreign amount, is a warning, since two offsetting misses would still pass the net totals check. |

Bank account statements, Hong Kong cards and other issuers are not parsed: use the CSV
import, the JSON reconcile ([card-reconciliation.md](card-reconciliation.md)), or add a parser.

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


- autopays into one card only: that one takes 本期應繳, less what scheduled payments already
  credited to the printed cards in the period. A card that a scheduled payment reached this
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

  Each card's share is reduced by what scheduled payments posted in the period actually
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
3. Add it to `PARSERS` in `statements/index.ts`.
4. Add a synthetic statement in the same layout to `app/scripts/statement-fixtures.ts`
   (invented merchants, amounts and card numbers; totals computed from the lines), run
   `npx tsx scripts/statement-fixtures.ts`, and `npm test`: every parser needs a fixture
   whose lines add up to its totals.
