# TDCC passbook check (集保存摺核對)

Taiwan's central depository (TDCC, 集保) keeps every listed share in a book-entry
passbook. A broker's app can export two PDFs from the TDCC e-passbook (集保 e 存摺):

- **Holdings** (證券存摺庫存資料): one row per security, with share count, close,
  close date and market value, plus a running total (累計市值) on each page.
- **Movements** (證券存摺登摺資料, also called 異動明細): one row per movement in a query
  period, with date, security, memo (買進, 賣出, 劃撥配發, ...), shares out (提出數額) or in
  (存入數額), and the balance after it.

Fenhao reads them on the 「集保存摺核對」 page (`/import/tdcc`) or with
`npm run tdcc -- holdings.pdf movements.pdf [--password-file F]`. The check is
**read-only**: it never writes to the ledger. Code: `app/src/tdcc.ts`,
`app/src/web/tdcc-page.ts`.

## Reading the PDF

The PDFs carry a tiled diagonal watermark that scrambles `pdftotext -layout`. They
are read with `pdftotext -bbox`, which gives each word with its box:

1. The body text is the smallest word height used more than a few times. The
   watermark's rotated glyphs have taller boxes and are dropped, even where there are
   more of them than body words.
2. Words are grouped into rows by their top edge (within 3 points) and sorted by x.
3. Numbers are right-aligned, so each is put in the column whose header has the
   nearest right edge. On the movements file this decides between out and in: the
   memo does not.
4. ROC dates (115年12月08日, or year / month / day as three words) become ISO dates.

Passwords work as for card statements: the typed one, or the `password*` files in
`$LEDGER_HOME/export/`. The PDF is decrypted in a temporary directory that is deleted
at once. Only the parsed rows are staged, in `$LEDGER_HOME/import/`, for the result page.
The staging folder is shared with the other imports: a staged file is removed when a later
upload finds it older than 24 hours, so it lasts at least that long and is not removed on
its own.

## Self-checks

A file is accepted only if it passes its own arithmetic. Otherwise the whole file is
refused and nothing is shown as if it were read:

- **Holdings:** the file must carry its generation date, the day the ledger is
  compared on. A row that starts with an item number must be readable. The items are
  numbered 1..n with no gap, so a row the parser missed cannot pass. Each printed 累計市值 must equal the sum of the market values so far.
  A credit (信用) section with holdings is refused; this version checks the custody
  section only.
- **Dates** must exist on the calendar (no 02-30): the holdings' generation date, each
  close date, the query period and every movement.
- **Movements:** a row that starts with a ROC year, month and day, or that has a number
  under the out, in or balance column, is a movement and must be readable in full. So an
  unreadable code or date cannot drop a row out of a check that then passes. The dates must
  run in one direction (the file lists newest first).
  Per security, oldest first, each row must take the previous balance to the printed
  one: balance before + in − out = balance after.

## Holdings check

The share count per stock code is compared with the ledger's, all accounts together,
as of the file's generation date. A buy or sell counts from its trade date, as the
passbook does. The code is matched to `securities.quote_symbol` where `quote_source` is
`twse` or `tpex`. The page lists:

- **Mismatches:** a stock code the ledger does not know counts as 0 in the ledger.
- **Ledger only:** listed TW securities the ledger holds that this file lacks. Most
  likely they are held at another broker.
- **Matches:** collapsed.

## Movements check

Each row is matched to a ledger trade on these conditions:

- same security;
- same direction (in: buy or add_shares; out: sell or remove_shares);
- passbook date within −3..+5 days of the ledger date.

The matching runs in three passes:

1. **One to one, equal quantity.** Rows of one security, direction and quantity are
   matched so that as many as possible find a trade, then with the smallest total date
   gap. Nearest-first alone could take a trade a later row needed and report that row
   as missing. The passbook dates a trade on its trade day, so most matches have a gap
   of 0.
2. **Split bookings.** A row still open may take several ledger trades of one day
   whose quantities add up to it, for example a fill booked as two trades.
3. **Wrong-date hints.** For a row left over, the page names the nearest unmatched
   trade within a month that has the same quantity and direction, since its date is
   most likely wrong. With no such trade, the row is one the ledger lacks; it can be
   recorded from that day's trade report on the 「匯入」 page.

The CLI exits non-zero on any holdings mismatch or missing movement.

## Not yet

Storing the passbook holdings as share assertions, and posting 劃撥配發 (stock
dividends credited by TDCC) as `add_shares`, are planned but not built.
