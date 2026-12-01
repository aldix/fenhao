# Returns on insurance policies

Code: `app/src/insurance.ts` (`policyPerformance`, `checkPolicyIdentity`), CLI
`npm run policies`, seed file `insurance.json` for statement valuations. All figures below
are invented.

Savings and investment-linked policies have no quote source. The only numbers that exist are
on the insurer's statements, and the insurer reports returns in ways that answer different
questions from "what did this money earn me".

## The identity every policy account must satisfy

```
premiums + income inside the policy + charges inside the policy − transfers out = balance
```

`npm run policies` checks it for every policy. It settles two questions of classification:

- **Income on a policy account is accrual, not cash.** If growth appears in the balance, the
  money stayed in the policy. Money that actually leaves is always a transfer. Counting the
  income as "paid out" double-counts it, and a policy that never paid anything shows cash
  received.
- **Maturity and surrender proceeds are transfers.** Counting only income rows makes a matured
  policy that returned more than its premiums look like a near-total loss.

Charges matter too: an investment-linked policy deducts the cost of cover from its value.
Leaving the expense rows out of the identity makes a correctly recorded policy look broken.

## Three returns, three questions

An investment-linked policy that pays a monthly distribution, invented numbers:

| Measure | Return | What it means |
|---|---|---|
| Fund return (NAV only) | −14.2% | Ignores every distribution. Distributing funds pay out of NAV, so this always understates |
| **Holder's return** | **+31.8%** | `(distributions received + current value) / premiums invested − 1`, after charges |
| "Restored" return | +37.9% | The holder's return with the insurer's own charges **added back** |

Only the middle one is what the policyholder earned. The "restored" figure some insurers
show adds administration fees, cost of insurance and account fees back in, so it measures the
underlying fund before charges. The gap between the two is the total charges; spread over the
holding period it is the annual cost of the wrapper.

For a traditional savings policy the insurer quotes a crediting rate, say 3.5% a year on the
policy reserve. That is not the investor's return either: premiums are paid over several
years, early years absorb loading charges, and the money is not all invested from day one.
**XIRR** over the actual premium and payout dates is the return on the money, and is typically
well below the credited rate (in this example, about 2.7%). `policyPerformance()` reports
XIRR, not the insurer's figure.

## Valuations between statements

A policy's value is known only on statement dates. Fenhao stores those points in
`insurance_valuations` (date, value, source) and interpolates linearly between them, flat
outside, the same way as property valuations. The account page labels interpolated months as
such. Without this, a ledger often keeps the policy value right by editing one old adjustment
entry, which puts a fake cliff into the net-worth curve on that entry's date; such
adjustment rows are listed in the seed file (`adjustmentIds`) and excluded from the curve and reports.

Balance precedence when valuing an account: **policy valuation → bond market price → ledger
balance**. A policy without valuations behaves exactly as its ledger balance says. `verify`
uses the raw ledger balance, so valuations never make the baseline red.

## Accrued growth in the income forecast

Growth that compounds inside a policy is a return but not spendable cash. The 12-month income
forecast includes it and shows it separately as "not paid out", so the cash figure stays
honest. The rule that decides it is the identity above: income booked on the policy account
accrues (`accruedIncomeSql()`); a payout that reaches a bank account is a transfer.

A surrender value during the premium-paying years is usually **below** premiums plus credited
growth. The ledger figure is the right measure if you intend to hold to maturity, and too high
if you want to know what surrendering today would pay. Only the statement's surrender value
answers the second question.
