# Reconstructing a mortgage from its payments

Loan contracts get lost. What usually survives is the original amount, the term, the current
monthly payment, a ledger of past payments, and now and then a balance the bank reported.
That is enough to recover the rate and the start month, and to check both independently.
Fenhao's loan module (`app/src/loans.ts`, seed file `loans.json`) is built around this.

All figures below are invented.

## 1. The rate, from the payment

For an annuity, `PMT = P·r / (1 − (1 + r)^−n)` with monthly rate `r`. Knowing `PMT`, `P` and
`n`, solve for `r` by bisection. Then put the rate back into the formula: it must reproduce
the payment **to the unit**. If it does not, one of the inputs is wrong (often the term, or
a payment that already reflects a rate change).

Example: 12,000,000 over 30 years at a payment of 46,793 gives 2.40% a year; at that rate
the formula returns 46,793 again.

## 2. An independent check, from the interest lines

If the ledger splits each payment into principal and interest, the rate can be checked
without the annuity formula at all: average interest of a few full months ÷ outstanding
balance × 12. It should land within a few basis points of step 1.

Interest that alternates slightly between months is **daily accrual** meeting 30- and
31-day months, not a rate change. A low first payment usually means the loan was drawn
part-way through the month.

## 3. The start month, from a reported balance

Remembered dates are often a rate-reset date or the date on some document, not the first
payment. The ledger decides:

1. The bank's reported balance implies cumulative principal repaid:
   `original − reported balance`.
2. Sum the ledger's monthly principal backwards from the reporting date, and find the start
   month where that running total comes closest.

| Start month | Payments | Cumulative principal | Gap |
|---|---|---|---|
| one month earlier | 61 | 1,477,200 | +22,100 |
| **candidate** | **60** | **1,451,500** | **−3,600** |
| one month later | 59 | 1,425,800 | −29,300 |

A gap of a fraction of a percent at one month and tens of thousands at its neighbours is
unambiguous (here the reported balance implied 1,455,100 repaid on the 12,000,000 loan above). Corroborate it in the ledger: the month before the first payment should show
the drawdown arriving and no repayment.

A small residual drift (a few tenths of a percent) after several years usually means the
rate was adjusted along the way; the payments in the ledger will show a step.

## 4. How Fenhao uses the result

- `outstanding()` **starts from the latest balance the bank reported** (`stated_outstanding`,
  `stated_asof`) and only amortises forward from there with the derived rate. Errors in the
  rate affect the forecast, never the known present, and they do not accumulate.
- Balances the bank prints can also be kept in repayment comments; the loan history reads
  seven-digit-plus numbers in those comments as reported balances. That is why posting a
  mortgage writes its **derived** principal/interest split into the comment only as prose,
  never as a bare number.
- Every derived field keeps its provenance in `note`. When the contract turns up, replace
  the derived values with the contract's and say so in `note`.

## 5. Why the mortgage needs this at all

Many desktop ledgers treat a mortgage as a pass-through account: each payment transfers in
and is immediately expensed as principal and interest, so the account always sits at zero
and the debt never appears on the balance sheet. Importing such a ledger as-is overstates
net worth by the whole outstanding loan. In Fenhao the loan account carries the real
balance, and a mortgage payment is posted as three legs (transfer + principal + interest);
see "Recurring bills" in `app/README.md`.
