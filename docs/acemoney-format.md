# The AceMoney export format

Notes on the data AceMoney writes, gathered so that Fenhao can import a user's own ledger.
They document observed file structure for **interoperability only**; nothing here decrypts
or modifies AceMoney's native files, and the importer reads only the XML that AceMoney
itself exports. AceMoney is a trademark of its owner; Fenhao is not affiliated with it.

Observed with AceMoney 4.37 (Windows, 32-bit), also when run under Wine on macOS.

## 1. The native `.amj` file: don't parse it

Only the first 48 bytes are plain; the rest is compressed and encrypted. The header:

| offset | type | content |
|---|---|---|
| `0x00` | char[8] | magic `AMJFILE\x1A` |
| `0x08` | u32 | 0 |
| `0x0C` | u32 | last saved (Unix time) |
| `0x10` | u32 | `992` in every file seen |
| `0x14` | u32 | size of the main data block |
| `0x18` | u32 | flags (`0x0202` in the sample file, `0x0102` in a real one) |
| `0x1C` | u32 | uncompressed size |
| `0x20` | u32 | file created (Unix time) |
| `0x24` | u32 | same as `0x0C` |
| `0x28` | u32 | a count (**not** the number of transactions) |
| `0x2C` | u32 | 1 |

The header is useful for telling which `.amj` is newest. For the data, use the XML export.

## 2. Three defects in the XML export

`File → Export` with `All accounts` produces XML that is **not well-formed**, so a strict
parser rejects it:

1. It declares `encoding="Windows-1252"`, but user text is written in the system code page
   (Big5/CP950 on a Traditional Chinese system).
2. The encoding is **mixed per value**: AceMoney's built-in bank list is still Windows-1252
   (`Société Générale`), so decoding the whole file as Big5 fails on those values.
3. The attributes `52WeekLow` / `52WeekHigh` start with a digit, which XML forbids.

`tools/amxml.py` reads the bytes as ISO-8859-1 (lossless), renames those attributes, parses,
and then decodes each attribute value as CP950, falling back to CP1252 only when that fails.
In practice only a handful of values ever need the fallback.

## 3. Document structure

The root element is `<AceMoneyDocument>` with 15 collections:

| Collection | Notes |
|---|---|
| `AccountCollection` | `IsClosed="TRUE"` marks closed accounts |
| `AccountGroupCollection` | cash / bank / credit card / ... |
| `BankCollection` | the built-in bank list plus user banks |
| `CategoryCollection` | hierarchy via `:` in the name, e.g. `Auto:Car wash` |
| `PayeeCollection` | |
| `TagCollection` | `Color` is decimal BGR |
| `InvestmentCollection` | one per security, each with a `PriceList` of quotes |
| `TransactionCollection` | including future scheduled rows |
| `BillCollection` | each embeds one template `Transaction` |
| `ExchangeRateCollection` | current rates only, no history |
| `BudgetSettings` | empty in every file seen |
| `FavoriteReportCollection` | empty |
| `ImportRuleCollection` | empty |
| `TransactionCategoryCollection` | empty (no splits) |
| `UserOptions` | one element |

## 4. Transactions

```xml
<Transaction Date="…" Amount="…" TransferAmount="…" Comment="…" UID="…">
  <TransactionID ID="…"/>      <!-- ID="0" is a bill template, not an entry -->
  <TransactionType Type="…"/>
  <AccountID ID="…"/>          <!-- two for a transfer: [0]=from [1]=to -->
  <TransactionState State="…"/><!-- one per AccountID -->
  <CategoryID ID="…"/>         <!-- zero or one -->
  <TagIDList><TagID ID="…"/></TagIDList>
  <InvestmentTransaction …/>
</Transaction>
```

`TransactionType`: `1` income · `2` expense · `3` transfer.
`TransactionState`: `0` uncleared · `1` cleared · `2` reconciled.

**A transfer is one record with two sides**: `Amount` leaves the first account and
`TransferAmount` arrives in the second. They differ across currencies. Fenhao keeps this
shape (one row with `amount` and `to_amount`) rather than splitting it into two rows.

Transfers can carry a category; keep it.

## 5. Investments

```xml
<InvestmentTransaction Count="…" Price="…" Commission="…" Dividend="…">
  <InvestmentTransactionType Type="…"/>
  <InvestmentID ID="…"/>
</InvestmentTransaction>
```

`Count` is always positive; the type gives the direction:

| Type | Meaning | Amount | Effect on shares |
|---|---|---|---|
| 1 | buy | negative | **+** |
| 2 | sell | positive | **−** |
| 3 | cash dividend | positive | 0 (often recorded on a bank account, not the holding) |
| 5 | add shares | 0 | **+** |
| 6 | remove shares | 0 | **−** |

> Type 6 is easy to mistake for "dividend reinvested". It **removes** shares; this was
> checked against accounts whose share counts are known.

An investment account's value = the sum of its cash flows + Σ(shares × latest non-zero price).

## 5b. Bill frequency

`<Frequency FrequencyType="…"/>`, **1-based**:

| 1 | 2 | 3 | 4 | 5 | 6 | 7 |
|---|---|---|---|---|---|---|
| daily | weekly | every two weeks | **monthly** | twice a month | quarterly | yearly |

| 8 | 9 | 10 | 11 | 12 | 13 | 14 |
|---|---|---|---|---|---|---|
| once | every two months | every four months | every six months | every four weeks | every two years | every three weeks |

The order is the one AceMoney shows in its own frequency list. That it is 1-based was
confirmed from the data: bills with type `4` have a median gap of 30.5–31 days between
their posted transactions.

### `NumberOfPayments = 0` means "no end"

AceMoney writes 0 for a bill with no end date. Fenhao uses `NULL` for "no end" and `0` for
"finished", the opposite. Copying the value across makes every imported open-ended bill
(salary, mortgage) vanish from cash-flow forecasts with no error at all.
`import-ledger.ts` translates it at the import boundary (`|| null`).

## 6. Currencies are not in the XML

The XML has only `<CurrencyID ID="…"/>` and no currency collection. The mapping is in the
`Languages/currencies.dat` file that ships with AceMoney: **`CurrencyID` = 0-based line
number + 1** (`HKD`, `TWD` and `USD` all resolve correctly this way). The tools read that
file from your own installation (`ACEMONEY_CURRENCIES` sets its path); it is not included
here.

## 7. Checking an import

`tools/reconcile2.py` recomputes every account balance from the transactions and compares
it with AceMoney's own printed account list:

```
reconciled N/N accounts   (mismatch 0)
not printed in TXT: M  of which closed: M
```

What it takes to get to zero:

- Round to 2 decimals. AceMoney writes float artefacts into the XML
  (`0.8100000000000001`, `2268.109999999999979`).
- The printed account list **omits closed accounts**, and its balances **include
  future-dated transactions**.
- Skip `TransactionID ID="0"` (bill templates).

After `npm run seed`, `npm run verify` does the same comparison inside Fenhao against the
account CSV in `$LEDGER_HOME/export/`, when that file exists.

## 8. What the export leaves out

- **Budgets.** `BudgetSettings` is empty; `Category` only has `BudgetPeriod="ONE_MONTH"`.
  Budgets have to be exported separately (Reports → Budget, CSV).
- **Exchange-rate history.** Only current rates. Fenhao backfills history from a quote
  source (`npm run backfill`).
- **Import rules.** Exported separately from the import-rules dialog.
- **Splits.** No transaction seen carried more than one `CategoryID`.

## 9. File password

`<UserOptions Password="…">` holds the file password in a reversible form, not a hash.
Treat any password you have used for an AceMoney file as readable by anyone who can read
its exports, and don't reuse it elsewhere. Fenhao ignores this attribute.
