# Importing data

[← Back to the README](../README.en.md)

| Import from | How | What comes over | Proof it is right |
|---|---|---|---|
| AceMoney | `tools/convert.py` + `npm run setup` | everything, incl. investments and bills | every balance against AceMoney's printed list |
| GnuCash (XML or SQLite) | 匯入 QIF／GnuCash page, or `npm run import -- --format gnucash book.gnucash` | accounts, categories, split and multi-currency transactions, trades, stock splits, prices, FX | per-account and per-holding reconciliation with the file |
| Quicken / MS Money (QIF) | same page, or `npm run import -- --format qif file.qif` | registers, categories, splits, transfers, investment actions, prices | per-account and per-holding reconciliation with the file |
| Any bank or card CSV | 匯入 CSV page | one account's rows, column mapping, saved profiles | duplicate flags, undo |
| Taiwanese card statements (PDF) | 匯入信用卡帳單 page, or `npm run statement -- file.pdf` | the lines missing from the ledger, with suggested categories | lines add up to the statement's totals; matched against existing entries; closing balance vs ledger |
| SinoPac trade reports (PDF) | 匯入 page | trades, T+2 settlement, new securities | the report's inventory against the ledger |
| A Fenhao JSON export | `npm run import-json` | the whole ledger | the balance baseline it carries |

Step-by-step notes for each: [docs/migrating.md](migrating.md).

**AceMoney.** Fenhao imports files exported by AceMoney (`File → Export`, all accounts),
including investments, bills and categories, and can reconcile every account balance against
AceMoney's own printed list to prove the import is exact.

```bash
python3 tools/convert.py export.xml        # → $LEDGER_HOME/acemoney.sqlite
cd app && npm run setup                    # seed + price history + quotes + verify
```

You can keep using AceMoney for a while and re-import: transactions you edited or deleted in
Fenhao stay the way you left them, and so do recurring schedules you edited, posted, skipped or
deleted there. It does not matter that the numbers in an export move with every entry that is added
or deleted in AceMoney. An import that fails changes nothing. Some files are refused, and the message
says which entry it is about:

- There is no telling which one it is. What you edited, posted or deleted in Fenhao is found in the
  file by AceMoney's identifier (UID). It may have none, or share it with another entry. After you
  changed one without a UID, that ledger takes no AceMoney file any more. The page says so before you
  save; while you still import, correct or delete such an entry in AceMoney and import again.
- Nothing says which of two trades came first. A sale takes its units out at the average cost of what
  was bought before it, so the order of an investment's trades on one day matters. It is the order
  they have in AceMoney. The file does not say when AceMoney has a new trade on a day on which Fenhao
  has one that you edited, and that one is on another day in AceMoney, or was deleted there. If it is on
  another day, move it in AceMoney too and export again, or delete it in Fenhao. If it was deleted in
  AceMoney, delete it in Fenhao as well, and enter it in AceMoney again if it is still wanted.
- There is no number for a new trade. Within a day trades go by their numbers, and one that you edited
  in Fenhao keeps its own, so there may be none left where the new one belongs. In Fenhao, delete the
  trades that come after it on that day, enter them again in the same order, and import once more.
- The file is too large. Entries recorded in Fenhao are numbered from 1,000,000 and schedules made
  there from 900,000. A file whose own numbers reach the first, which takes a million entries, is
  refused, and so is one with a schedule numbered 900,000 or more that has no UID.

Format notes: [docs/acemoney-format.md](acemoney-format.md).

**SinoPac Securities trade reports.** Upload the daily trade-confirmation PDF on the 匯入
(Import) page, or drop it into `$LEDGER_HOME/export/`. An upload is read first and saved there
under its trade date (a renamed download is fine; a different report already saved for that day
is never overwritten). The page previews and books each trade, its T+2
settlement and any new security, and checks the report's inventory against the ledger. The
PDF password is read from `$LEDGER_HOME/export/password`; the settlement account is set in
`seed/brokers.json`. Requires `pdftotext`.

**Card statements.** The 匯入信用卡帳單 page (`/import/statement`, also linked from each card
on 信用卡) reads a statement PDF from CTBC, Taishin, DBS, SinoPac, Cathay United, Taipei Fubon or Hua Nan, uploaded or
picked from `$LEDGER_HOME/export/`. Most people already type their card spending in, so it
does not import blindly: every line is matched against the card account's entries and you see
three lists -- matched, on the statement but not in the ledger (proposed, with a category from
the payee's history), and in the ledger but not on the statement. Payments are only matched,
never written; instalments are matched to the whole purchase. What you tick is added as one
undoable batch, and the closing balance can be recorded as a balance assertion. The PDF
password is typed into the form (never stored) or read from a `password*` file in the export
folder. Requires `pdftotext`. CLI: `npm run statement -- FILE [--account ID] [--dry-run]`.
Hua Nan is the exception: its layout was checked against one real statement only, a statement
with foreign-currency or instalment lines is refused, and card accounts have to be
confirmed first: named this time (`--account` on the command line) or remembered from an
earlier confirmed import. The command line asks this of every card with a nonzero line other
than a payment, even one already matched, and adds nothing while any is missing. On the web page the add button stays disabled until every card on
the statement is confirmed. Adding lines does not change its autopay; only 套用對應 (Apply
mapping) on the web page does, with an account named for every card on the statement.
Other issuers: a JSON list through `npm run reconcile`, or a new parser
([docs/card-statements.md](card-statements.md)).

**Restoring an export.** `npm run import-json -- ledger.json` loads a JSON export (from the
匯出 page or `npm run export -- --format json`) into an empty ledger, seed files included,
and `npm run verify` then checks every account against the balance baseline the export
carries.

**Seed files.** Loans, property, policy values, pension statements, bond terms, structured
notes and manual prices are entered in the UI (貸款, 不動產, 保單, 退休金, 債券, 結構型, 人工報價
pages) and stored in the ledger. The same data, and what has no form yet (distribution
attribution rules, an insurer's policy-fund statement figures), can also be imported from `$LEDGER_HOME/seed/*.json` by `npm run init` / `npm run
seed`; an entry edited in the UI is never overwritten by a later import. Every schema has a
documented, fictional example in [`examples/seed/`](../examples/seed/).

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
