# Migrating to Fenhao

Four ways in, depending on where your books are now. Whatever the source, start from an
empty ledger (`cd app && npm run init`) or a copy you can throw away, and check the result
before you rely on it: every importer here tells you how to.

## From AceMoney

AceMoney's export carries everything, including investments and scheduled bills.

1. In AceMoney: `File → Export`, all accounts, to `$LEDGER_HOME/export/`.
2. Also save AceMoney's printed account list as `$LEDGER_HOME/export/Account_tmpall.csv`.
3. `python3 tools/convert.py export.xml` (needs AceMoney's `currencies.dat`, see
   `ACEMONEY_CURRENCIES`), then `cd app && npm run setup`.
4. `npm run verify` reconciles every account against AceMoney's list.

You can keep using AceMoney for a while and re-run the import: transactions edited or deleted
in Fenhao stay as you left them. Some files are refused, without changing anything:
[importing.md](importing.md) says which. Format notes: [acemoney-format.md](acemoney-format.md).

## From GnuCash

Both file kinds work: the default compressed XML (`.gnucash`) and the SQLite backend.

1. Close the book in GnuCash (the file must not be mid-save).
2. In Fenhao: 匯入 → **匯入 QIF／GnuCash**, upload the `.gnucash` file (up to 64 MB). Or from
   the terminal: `npm run import -- --format gnucash book.gnucash --dry-run` to see the plan,
   then without `--dry-run` to import.
3. In the preview, map each GnuCash account onto a new Fenhao account (name, asset class) or
   an existing one of the same currency, and each income/expense account onto a category.
   Fenhao categories have two levels: `Expenses:Auto:Fuel` is proposed as `Auto:Fuel`, and a
   deeper path is joined into the second level (`Auto:Fuel / Premium`).
4. Read the list of what will not be imported. Typical entries: scheduled transactions
   (re-create them on the 週期 page), a transaction that exchanges one security for another
   (record it by hand), GnuCash's value-only realised-gain splits (Fenhao computes gains from
   cost itself).
5. Import. The result page reconciles every account (cash) and every holding (shares) with
   the file. Every line should say ✓; a difference is shown with the records that explain it.
6. Not right? 撤銷 (undo) removes the whole batch, including the accounts and categories it
   created, and you can import again with a different mapping.

How GnuCash maps: BANK/CASH → cash accounts, CREDIT → credit card, LIABILITY/PAYABLE →
loan, ASSET → other; a STOCK or MUTUAL account is a holding inside its parent account, which
becomes the investment account (buys are a transfer in plus a buy; commissions become the
trade's commission); EQUITY → opening balances; TRADING accounts are ignored (each account
still gets its real amount in its own currency). Prices of held securities and currency
rates come over too.

## From Quicken or Microsoft Money (QIF)

1. Export QIF: Quicken `File → Export → QIF File` (all accounts, include transactions,
   categories and security lists); Money `File → Export`.
2. Upload it on the same page, or `npm run import -- --format qif export.qif`.
3. Check the detected **date order** (M/D/Y unless a date proves otherwise; when no date has a
   day over 12 the page says so — pick the right one), text encoding (UTF-8, Big5 or
   Windows-1252) and decimal separator.
4. QIF has no currencies: every account starts in your base currency; set the right one per
   account in the preview.
5. Transfers appear in both accounts' registers; Fenhao matches the two and writes the transfer
   once. One the other register does not show is imported from the side that has it, and the
   reconciliation shows the difference on the other account.
6. Not imported, with a reason: stock splits (QIF has no consistent ratio; add the shares
   with 增加股數 afterwards), short sales and option grants. Memorized transactions and classes
   are listed but carry no money. `ShrsIn` arrives as shares with no cost basis.
7. Import, read the reconciliation (the QIF's own stated balances are shown next to Fenhao's),
   undo if needed.

## From a bank or card CSV

For accounts whose history is only in bank exports: 匯入 → **匯入 CSV** (UTF-8 or Big5, up to
5 MB). Map the columns once and save the mapping as a profile for that bank. Duplicates
against what is already in the account are flagged, and every import can be undone. A bank
file shows only one side of a transfer, so transfers come in as income or expense; edit them
into transfers afterwards.

## After any import

- `npm run baseline` once you are happy, so `npm run verify` guards the history from then on.
- Add balance assertions (帳本健康度) from your latest statements: they keep checking that the
  ledger and the bank agree.
- Set category roles (分類角色) for the imported categories that mean salary, dividends,
  interest and so on, so the income and tax pages can use them.

## Starting with an opening balance

You can create an account with its balance before your first recorded transaction, then
record transactions from today onward. This opening has no date and is not income. Enter
card debt as a negative amount; securities accounts take cash only. Existing share quantities
and purchase costs do not have a dedicated opening-position form (`add_shares` has zero cost).

An opening is included at every historical date. If money arrived on a particular day,
record a dated transfer instead. Loan-linked accounts must start at zero: enter the loan's
principal and reported outstanding amount in loan settings.

When later importing QIF/GnuCash history, do not add an old opening to the one entered by
hand. Unknown openings targeting existing accounts, late openings, and new writes into
nonzero-opening accounts with unknown provenance are refused. Verified absorbed openings
permit incremental rows; referenced-only transfer counterparts do not trigger the check. Import into a separate empty ledger to reconcile the
history first; automatic replacement of a partial ledger is not supported. Exact re-imports
remain duplicates. CSV and card-statement previews warn when an opening exists, but cannot
infer which earlier transactions are already included in it: review them before committing.

Undo of a new book import checks its recorded opening amounts. A later opening edit blocks
undo. Older batches without opening snapshots remove their imported transactions, but
keep the accounts and their opening balances and report those retained accounts. Keep the original export and a backup before changing imported history.
