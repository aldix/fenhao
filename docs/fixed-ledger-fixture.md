# Hand-computed ledger fixture

`app/scripts/check-fixed-ledger.ts`, called by `npm test`, is a small independent oracle.
It creates four fictional accounts, 16 posted transactions, and one unposted recurring
template in a temporary database. There are no securities, loans, property, or external
quotes in this fixture. It tests basic ledger arithmetic, not every valuation model.

Expected amounts are literals reviewed by hand. The test does not generate them with the
balance engine, `cutBaseline`, or another implementation of the same algorithm. It checks
stored signed minor units, account balances, historical net worth, the monthly curve,
statement assertions, and a manually seeded month-end baseline against those literals.

The balances come from two queries: `cashBalances` (`src/networth.ts`) has its own SQL,
while `balanceOn`, `checkAssertions` and `checkBaseline` share `BALANCE_AT_SQL`. So the
balance, assertion and baseline checks are one independent path plus one shared one, not
three; a fault in `BALANCE_AT_SQL` shows up as `cashBalances` and the others disagreeing
with the same literal.

## Opening amounts

| Account | Currency | Opening |
|---|---|---:|
| bank | TWD | 1000.25 |
| wallet | TWD | 50.00 |
| card | TWD | -200.00 |
| usd | USD | 10.01 |

Openings are undated and apply before the first recorded transaction. The card is debt,
not a positive asset. No opening creates an income transaction.

## Transactions

Expenses use positive form inputs and negative stored amounts. Transfers are one row:
the outgoing amount leaves the source and the separately supplied amount reaches the target.

| # | Date | Operation | Effect in account currency |
|---:|---|---|---|
| 1 | 2026-01-01 | Bank income | bank +500.00 |
| 2 | 2026-01-01 | Bank expense | bank -25.10 |
| 3 | 2026-01-01 | Bank to wallet | bank -100.00; wallet +100.00 |
| 4 | 2026-01-01 | Card purchase | card -30.55 |
| 5 | 2026-01-02 | USD interest | usd +0.01 |
| 6 | 2026-01-02 | Bank to USD | bank -310.00 TWD; usd +10.00 USD |
| 7 | 2026-01-02 | USD expense | usd -3.33 |
| 8 | 2026-01-02 | Card payment | bank -100.00; card +100.00 |
| 9 | 2026-01-31 | Wallet expense, input 49.995 | wallet -50.00 |
| 10 | 2026-01-31 | Card refund, input 0.005 | card +0.01 |
| 11 | 2026-01-31 | Bank income, input 1.005 | bank +1.01 |
| 12 | 2026-01-31 | USD expense, input 0.005 | usd -0.01 |
| 13 | 2026-02-01 | USD to bank | usd -2.00 USD; bank +64.00 TWD |
| 14 | 2026-02-01 | Wallet to bank | wallet -10.00; bank +10.00 |
| 15 | 2026-02-01 | Card purchase, input 0.015 | card -0.02 |
| 16 | 2026-03-01 | Later bank income | bank +999.00 |
| 17 | 2026-01-01 due | Unposted monthly expense template, 777.00 | No balance effect at any date |

Rows 9-12 and 15 exercise half-cent rounding through the actual entry write path. Separate
fixed-answer checks cover positive and negative values just below, on, and above the
half-cent boundary. The template is deliberately dated before most snapshots: a missing
`bill_id IS NULL` filter cannot pass by accident. The March transaction is already in the
database when January and February snapshots are queried, testing future-entry exclusion.

## Fixed answers and arithmetic

| End of day | bank TWD | wallet TWD | card TWD | usd USD | USD/TWD | Net worth TWD |
|---|---:|---:|---:|---:|---:|---:|
| 2025-12-31 | 1000.25 | 50.00 | -200.00 | 10.01 | 30 | 1150.55 |
| 2026-01-01 | 1375.15 | 150.00 | -230.55 | 10.01 | 30 | 1594.90 |
| 2026-01-02 | 965.15 | 150.00 | -130.55 | 16.69 | 31 | 1501.99 |
| 2026-01-30 | 965.15 | 150.00 | -130.55 | 16.69 | 31 | 1501.99 |
| 2026-01-31 | 966.16 | 100.00 | -130.54 | 16.68 | 32 | 1469.38 |
| 2026-02-01 | 1040.16 | 90.00 | -130.56 | 14.68 | 33 | 1484.04 |
| 2026-02-28 | 1040.16 | 90.00 | -130.56 | 14.68 | 33 | 1484.04 |
| 2026-03-01 | 2039.16 | 90.00 | -130.56 | 14.68 | 34 | 2497.72 |

Only the five distinct rate changes are stored. January 1 and January 30 must use the
latest rate on or before the snapshot, not the newest rate in the database.

Examples of the hand calculation:

- January 2 bank: 1000.25 + 500 - 25.10 - 100 - 310 - 100 = 965.15.
- January 2 USD: 10.01 + 0.01 + 10 - 3.33 = 16.69.
- January 31 net worth: 966.16 + 100 - 130.54 + (16.68 x 32) = 1469.38.
- February 1 bank: 966.16 + 64 + 10 = 1040.16. The 64 TWD received is the
  supplied settlement amount, not 2 USD multiplied by the snapshot FX rate of 33.
- February 1 net worth: 1040.16 + 90 - 130.56 + (14.68 x 33) = 1484.04.
- March 1 net worth: 2039.16 + 90 - 130.56 + (14.68 x 34) = 2497.72.

The curve ends at March 1 and must contain exactly January 31, February 28, and March 1,
with the totals above. It must not invent a December point for the undated openings.

## Proving the oracle detects an error

The January 31 baseline is inserted with fixed cents: bank 96616, wallet 10000,
card -13054, usd 1668. All eight dates also receive literal statement assertions.
The test temporarily adds one cent to transaction 1: the bank baseline must fail by 0.01,
and all seven bank assertions on or after January 1 must fail. The December assertion and
other accounts remain valid. Restoring the cent must restore both checks.

This supplements the larger demo's freshly cut baseline and round-trip checks. It does
not replace them or assert that every historical investment valuation has been audited.

## Distributions

`app/scripts/check-distributions.ts`, also called by `npm test`, does the same for
investment distributions (`positionDistributions`, and the `income` and
`unconvertedIncome` of `positionPerformance`). Its header comment holds the table of
rows and the arithmetic: income booked on the holding, dividends paid into USD, GBP and
TWD bank accounts and claimed through the security they are tagged with, USD→CNY at two
payment dates (100 × 31 / 4.4 = 704.545454545 at nine places; 80 × 32 / 4 = 640), a GBP
payment with no rate at all (kept as a named gap, never zero), the `asOf` boundary, and
income that is not a distribution: a sale, a salary-role category, a 賣 memo and a
recurring template. Comment and amount-band attribution rules need a seed file and are
not part of this fixture.

The same ledger then renders the account page, in zh-TW and en, for three holdings: one
whose year mixes converted rows with the GBP one (the known subtotal, labelled as such),
one whose only payment is in GBP (「—」, never 0, in the yearly table and the 配息 tile),
and one with no money-in flows, which `positionPerformance` leaves out but whose yearly
table must still appear.
