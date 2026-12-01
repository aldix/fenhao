# Third-party data, software and trademarks

## Market data sources

Fenhao fetches quotes and exchange rates only when you run a refresh (`npm run refresh`,
`npm run backfill`, or the refresh button), only for securities you configured, and never
with `FENHAO_OFFLINE=1`. Official open data is used by default; unofficial sources are used
only when you enable them. Data is stored in your local database and is not redistributed by
this project. You are responsible for complying with each source's terms for your own use.

### Official open data

| Source | Endpoints | Used for | Terms |
|---|---|---|---|
| Taiwan Stock Exchange (TWSE) OpenAPI | `openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL`, `TWT48U_ALL` | Daily closes and names of listed securities; upcoming ex-dividend dates | [Open Government Data License, version 1.0](https://data.gov.tw/license) (compatible with CC BY 4.0); attribution required |
| Taipei Exchange (TPEx) OpenAPI | `www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes`, `tpex_exright_prepost` | Daily closes and names of OTC securities; upcoming ex-dividend dates | Open Government Data License, version 1.0; attribution required |
| FRED, Federal Reserve Bank of St. Louis | `fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10` | 10-year Treasury yield, to estimate a reference rate for range-accrual notes | [FRED terms of use](https://fred.stlouisfed.org/legal/); series DGS10 from the Board of Governors of the Federal Reserve System |
| FRED, Federal Reserve Bank of St. Louis | `fred.stlouisfed.org/graph/fredgraph.csv?id=DEXTAUS` (and `DEXJPUS`, `DEXUSEU`, ... one request per series; list in `app/src/fred.ts`) | Default exchange rates: H.10 daily noon buying rates, crossed through USD | [FRED terms of use](https://fred.stlouisfed.org/legal/); H.10 series from the Board of Governors of the Federal Reserve System (public domain) |

Attribution: *Contains data from the Taiwan Stock Exchange and the Taipei Exchange, used
under the Open Government Data License, version 1.0.* *10-Year Treasury Constant Maturity
Rate (DGS10) and Foreign Exchange Rates (H.10): Board of Governors of the Federal Reserve
System (US), retrieved from FRED, Federal Reserve Bank of St. Louis.*

### Unofficial sources: off by default, use at your own risk

These are public web pages or undocumented endpoints, not APIs offered for this purpose.
They can change or disappear without notice, may rate-limit or block automated requests, and
their terms may restrict automated or non-personal use. **Fenhao does not contact them unless
you enable them** with `FENHAO_UNOFFICIAL_QUOTES` (comma-separated ids, or `all`). Requests
carry the runtime's default headers; Fenhao makes a few paced requests per refresh, for
your own holdings only. It is up to you to check that your use complies with each site's
terms. While a source is off, holdings that depend on it keep their last stored price and
are labelled "price source disabled" in the UI.

| Id | Source | Used for |
|---|---|---|
| `yahoo` | Yahoo Finance chart endpoint (`query1/query2.finance.yahoo.com`) | US and Hong Kong equity quotes, FX rates, daily price and FX history, past dividends; Taiwan quotes while a board's official feed lags or during the trading session |
| `ft` | Financial Times fund tearsheets (`markets.ft.com`) | Offshore fund NAVs |
| `public` | public.com bond pages | Bond prices, for bonds whose seed entry has a quote URL |
| `bluegamma` | bluegamma (`www.bluegamma.io`) | Recent 10-year SOFR swap rates, for range-accrual notes |

## Software

Runtime dependency (installed by npm, not vendored):

| Package | Licence |
|---|---|
| [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) | MIT; bundles [SQLite](https://sqlite.org/copyright.html), public domain |

Its install-time helpers (`prebuild-install` and its dependencies) are under MIT, ISC,
Apache-2.0 and BSD licences. Development dependencies: TypeScript (Apache-2.0), tsx (MIT),
esbuild (MIT), `@types/*` (MIT). No copyleft code is linked or bundled.

Optional system tool:

| Tool | Used for | Licence |
|---|---|---|
| `pdftotext` from [Poppler](https://poppler.freedesktop.org/) | Reading password-protected broker trade reports (`/import`) | GPL-2.0 / GPL-3.0. Run as a separate program, not linked; install it yourself (`brew install poppler`, `apt install poppler-utils`) |

The Python tools in `tools/` use only the standard library.

Icons, the favicon, fonts (system font stack) and charts are original to this project; no
third-party assets are loaded by the pages.

## Trademarks

AceMoney is a trademark of its respective owner. Fenhao can import files exported by
AceMoney, but it is not affiliated with, endorsed by or sponsored by the makers of AceMoney.
Fenhao does not include any AceMoney files; the importer reads AceMoney's currency table from
your own installation. Other product and company names mentioned in this repository (for
example SinoPac Securities, Yahoo, Financial Times, Tailscale) are trademarks of their
respective owners and are used only to describe compatibility.
