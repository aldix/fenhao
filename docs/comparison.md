# How it compares

[← Back to the README](../README.en.md)

Honest positioning against well-known open-source projects, as we understand them; check
their own documentation for current details.

| | **Fenhao** | Actual | Firefly III | Ghostfolio | Wealthfolio |
|---|---|---|---|---|---|
| Main job | Whole balance sheet over decades | Envelope budgeting | Double-entry money management | Investment portfolio tracking | Investment tracking (desktop) |
| Budgeting | No | Yes, its core | Yes | Not its focus | Not its focus |
| Everyday spending | Yes | Yes | Yes | Not its focus | Not its focus |
| Investments | Stocks, funds, bonds, structured notes, policies, pension | Not its focus | Not its focus | Yes, its core | Yes, its core |
| Mortgages, property | Amortised loans, 3-leg posting, dated valuations | Generic accounts | Liabilities and accounts | Manual values | Manual values |
| Multi-currency | Yes, each past balance and payout at its own date's rate | Limited | Yes | Yes | Yes |
| Balance regression test | Yes (`baseline` / `verify`) | No | No | No | No |
| Bank sync | No (file imports) | Yes, via providers | Via its data importer | No (activity import) | Mostly file import |
| Storage | One SQLite file | Local files + optional sync server | MySQL/PostgreSQL/SQLite | PostgreSQL + Redis | SQLite |
| Deployment | Node.js (no build) or Docker | Docker, hosted options, desktop | Docker | Docker | Desktop app |
| Maturity | Young, one maintainer | Established | Established | Established | Established |

The others have more UI languages; Fenhao's are English and Traditional Chinese.
Pick Actual or Firefly III to plan spending, Ghostfolio or Wealthfolio for a polished
investment dashboard. Pick Fenhao if you want a single ledger of everything, with history you
can verify, especially with Taiwanese holdings.
