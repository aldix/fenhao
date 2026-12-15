# About Fenhao

[← Back to the README](../README.en.md)

## Background

**The auditable wealth ledger. Every asset, every year, correct to the cent.**

Fenhao (分毫, pronounced /fən-haʊ/; *fēnháo* is Mandarin for "the tiniest fraction", as in
分毫不差, "not off by a cent") is a self-hosted, local-first ledger for a household's whole
balance sheet: bank and card accounts, stocks, funds, bonds, structured notes, savings
insurance, mortgages, property and pension, in several currencies, over decades.

It was built to move about twenty years of personal finances off an ageing Windows desktop
app that only ran on a Mac through an emulation layer with an end date. Getting every
historical balance to match exactly turned out to be the hard part, and it shaped the whole
design: the ledger can prove that it is still right.

## What it is, and what it isn't

**It is a wealth ledger.** It records every transaction, values everything you own and owe
on any date, and tells you how net worth changed and why.

**It is not a budgeting app.** There are no envelopes, no spending targets and no bank
sync. If you want to plan this month's spending, Actual or Firefly III do that well. Fenhao
answers different questions: *What am I worth, in one currency, on any date in the last 20
years? What did this fund really return once its distributions are counted? Which account
runs dry before the next mortgage payment?*

Other things to know before you try it:

- The web UI is in **English and Traditional Chinese**, chosen per ledger on the settings
  page or with `npm run init -- --locale en` (the CLI's output follows the ledger's language too).
  Code and docs are in English.
- It has a **Taiwan focus** (TWSE/TPEx quotes, ex-dividend calendar, labour pension,
  income-tax estimate, a broker statement importer). Accounts can be in any currency; the
  **base (reporting) currency is TWD by default** and can be set to any currency with an
  official FX series (`npm run init -- --base USD`, or 設定 in the UI). The tax estimate stays
  in TWD, as Taiwan's tax law requires.
- It is a single-user tool for a machine you control. See [SECURITY.md](../SECURITY.md).

## Roadmap

- Structured notes and manual prices editable in the UI (loans, property, policies, pension
  and bonds already are)
- More statement importers (Taiwan brokers, more card issuers)

## Contributing

Contributions are welcome. Start with [CONTRIBUTING.md](../CONTRIBUTING.md); the engineering
rules are in [CLAUDE.md](../CLAUDE.md), which also serves coding agents (`AGENTS.md` points to
it). `npm test` runs the whole check offline.

## Disclaimer

Fenhao is a personal bookkeeping tool. **It does not give financial, investment, tax or
legal advice.** Returns, forecasts, tax estimates and valuations are calculations from the
data you enter and from third-party quotes, which may be incomplete, delayed or wrong.
Check anything important against your statements and a qualified professional. The software
is provided as is, without warranty of any kind.

## Trademarks

AceMoney is a trademark of its respective owner. Fenhao can import AceMoney export files
but is not affiliated with, endorsed by or sponsored by its makers. Other names are
trademarks of their respective owners and are used only to describe compatibility.

## License

Fenhao is licensed under the [GNU Affero General Public License v3.0](../LICENSE) (AGPL-3.0-only).
You can use, modify and self-host it freely. If you distribute a modified version, or run one
as a network service for other people, you must make its source available under the same licence.
