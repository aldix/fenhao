# Credit-card reconciliation and due dates

Code: `app/src/reconcile.ts` (matching), `app/src/cards.ts` (due dates, instalments),
CLI `npm run reconcile`, web page `/cards`. All figures below are invented.

## Division of labour

Reading a statement takes judgement: every issuer has its own PDF or CSV, its own way of
printing instalments, refunds and foreign-currency fees. Matching needs consistency. So the
matching engine **never parses a statement format**. For the issuers Fenhao reads
(CTBC, Taishin, DBS, SinoPac, Cathay United, Taipei Fubon) a parser per issuer produces the lines and the
statement importer does the rest -- see [card-statements.md](card-statements.md). For any
other issuer, the engine takes a clean list, and whoever reads the statement (you, a script,
an assistant) produces that list:

```json
{
  "accountId": 12,
  "from": "2026-06-20",
  "to": "2026-07-25",
  "lines": [
    { "date": "2026-06-22", "amount": "1250", "description": "Corner Market" },
    { "date": "2026-07-03", "amount": "-320",  "description": "Refund" }
  ]
}
```

`amount` is positive for a charge and negative for a refund. `accountId` is the card's
ledger account (shown by `npm run cards` and in the account page URL).

```bash
npm run reconcile -- statement.json
```

## Matching rules

| Stage | What it does |
|---|---|
| 1 | Same amount, dates at most 5 days apart: pair with the nearest; each ledger row pairs once |
| 2 | Amount within 2% or 50 units: reported as **amount mismatch**, never accepted as a match |
| 3 | Whatever is left on both sides is cross-listed by date as **possibly the same** |

Output: matched / amount mismatch / missing from the ledger / extra in the ledger, and the
difference. A difference of 0 means the statement is fully explained.

- **The date tolerance is required.** Statements print the posting date; people record the
  purchase date. Two to five days apart is normal.
- **Stage 2 is never automatic.** A small gap is usually an FX spread, but it can be a typo,
  and finding typos is the point of reconciling.
- **Look at direction, not transaction type.** A transfer *out of* a card account is a real
  charge (paying for a group dinner and booking the friends' repayment as card → bank).
  Excluding all transfers silently drops such charges: not matched, not extra, just gone.
  Rows with `account_id = card` are charges; rows with `to_account_id = card` are payments.
- One statement can cover several ledger accounts (main and supplementary cards with
  different last four digits). Split it by card number and reconcile each.

## Instalment statements

A 0% instalment plan cannot be matched line by line: the statement bills one period of each
plan while the ledger recorded the whole purchase on the day. Three checks work instead
(`reconcileInstalments`, chosen when the JSON has `plans`):

1. each plan's **original amount** has a matching purchase in the ledger;
2. **the plans' unbilled principal equals the card account's balance**;
3. this period's instalments sum to the statement's amount due.

Check 2 is the real one: one number says every purchase and every payment was recorded,
regardless of how the bank spreads them.

```json
{ "accountId": 12, "statedOutstanding": "48300", "statementTotal": "21150",
  "instalments": ["12210", "8940"],
  "plans": [{ "purchaseDate": "2026-03-08", "original": "36630",
              "remainingPeriods": 2, "outstanding": "24420", "rate": "0%" }] }
```

A plan that finished this period is no longer listed as outstanding but still bills its last
instalment, so `instalments` can exceed the change in outstanding principal. That is normal.

### How banks split a plan

`card_instalments` stores the original amount, the number of periods and the first billing
date; each period's amount is computed. The observed convention: **whole units, remainder in
the first period** (e.g. 37,250 over 6 → 6,210 + 6,208 × 5). Two traps found on the way:
dividing in fixed-point gives 6,208.333… instead of whole units, and guessing the number of
periods from the purchase date is unreliable; derive the per-period amount from
`outstanding ÷ remaining periods`, then the period count from `original ÷ per-period`.

`next amount due = this period's instalments + (balance − plans' outstanding principal)`.

## Due dates are derived; closing dates are not

`cards.ts` takes the **mode of the payment day** over two years of payments into the card.
Before counting, a payment that landed on a Monday is moved back to the weekend date it was
postponed from, or the weekend shift splits the mode. A due day set by hand is marked
`due_day_source='manual'` and is never overwritten by a re-derivation.

The **closing date is not derived**. Nothing in a ledger marks a billing-cycle boundary, and
a guess would put every end-of-month purchase on the wrong statement. It stays empty until
you enter it from a statement.

The card's ledger balance is its unpaid amount (charges are expenses on the card, payments
are transfers into it). The reminder therefore asks **"is a payment already scheduled?"**
rather than looking at the balance: people often record the payment as a future-dated
transfer as soon as the statement arrives.

## Statement PDFs

Some issuers embed fonts with a private encoding, and text extraction returns glyph names
such as `/UNIC0031/UNIC0031/UNIC0035`. Those are code points:
`re.sub(r'/UNIC([0-9A-Fa-f]{4})', lambda m: chr(int(m.group(1), 16)), text)`. CJK text
may still be missing (the ToUnicode map covers ASCII only), but every number is there, which
is enough to reconcile. Taiwanese statements write dates in the ROC calendar:
`115/07/07` = 2026-07-07.
