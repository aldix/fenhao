# Fenhao (分毫)

"Fenhao — the auditable wealth ledger. Every asset, every year, correct to the cent."
(中文：「分毫 —— 二十年的帳，分毫不差。」) Pronounced /fən-haʊ/; 分毫 (fēnháo) is Mandarin
for "the tiniest fraction", as in "not off by a cent". The package is `fenhao`; the web UI
shows 分毫.

A self-hosted bookkeeping and wealth ledger (TypeScript, Node, SQLite, server-rendered HTML).
This file is the working guide for anyone changing the code, human or agent. Start with
[`app/README.md`](app/README.md) for the architecture and [`CONTRIBUTING.md`](CONTRIBUTING.md)
for the workflow. Code, commit messages and repository files are in English; the web UI is
written in Traditional Chinese and translated at run time (English; see "UI language" below).

If a `CLAUDE.local.md` exists next to this file, read it too: it holds notes about the local
instance and is never committed.

## Instance state

- **Develop against an empty ledger or the synthetic demo ledger only.** Never copy a real
  ledger, exports, statements or password files into the checkout.
- All instance state lives under `LEDGER_HOME` (default `app/data/`, gitignored; see
  `app/src/paths.ts`): `ledger.sqlite` (`LEDGER_DB` overrides), `acemoney.sqlite`,
  `.passcode` (a scrypt hash, `src/passcode.ts`), `.session-secret`, `access.log`, `export/` (statements, broker PDFs, AceMoney
  exports and the verify CSV), `backups/` (`BACKUP_DIR` overrides), `seed/*.json`.
  For tests, set `LEDGER_HOME` to a scratch directory.
- Old in-tree locations (`app/ledger.sqlite`, `app/.passcode`, `app/access.log`, `./export/`,
  `./acemoney.sqlite`, an existing `acemoney-backup` folder) are still used, with a one-line
  warning, when `LEDGER_HOME` is unset and the new file does not exist. Nothing is moved
  automatically. An explicit `LEDGER_HOME` never falls back.
- Seed files (`$LEDGER_HOME/seed/*.json`) hold the data that has no other source: loans,
  bonds, property, insurance valuations, pension statements, manual prices, structured
  notes. Fictional examples of every schema are in `examples/seed/`. A missing seed file
  means "nothing to seed". Loans, property, policy marks, pension statements, bond terms,
  structured notes and manual prices are also edited in the web UI; for those the **tables
  are the source of truth** and the
  seed files are an import path that skips anything adopted in the app (`seed_adopted`,
  `src/edits.ts`; app/README.md "Configuration: tables first, seed files as import").

## Demo ledger and tests

- `npm run demo` (in `app/`) runs `init` and then `src/demo.ts`: ten years of an invented
  Taipei household from a seeded PRNG -- salary, card spending, a mortgage posted as three
  legs, TW and US equities with dividends, a fund 定期定額, a USD bond with coupons, two
  FCNs (one far from its conversion price, one near) and a range accrual, a USD savings policy, a flat, USD/TWD and prices as random walks. Names are generic ("Bank A",
  "Card A") or invented. It writes through the app's own functions (addEntry, saveBill/postBill,
  postCoupon, postDividend, saveSecurity, saveCard) and configures the loan, flat, bond terms
  and policy marks through the functions the web forms use (saveLoan, saveProperty/saveValuation,
  saveBondTerms, saveStructured, savePolicyMark) and records a few passing balance assertions (saveAssertion);
  its health page is all green. It writes no seed files and never deletes one.
  It refuses a database that already has accounts, transactions, securities, reference rates,
  loans or properties, and any JSON file in `seed/`, checked read-only before `init` so a refusal changes nothing.
- Use a dedicated `LEDGER_HOME`:
  `LEDGER_HOME=/tmp/fenhao-demo npm run demo && LEDGER_HOME=/tmp/fenhao-demo FENHAO_OFFLINE=1 npm start`.
  The end date defaults to today; `DEMO_TODAY=YYYY-MM-DD` pins it (same date, same data).
  `npm run demo -- --base USD` builds the same household with USD as the base currency.
- **Screenshots, docs and any public demo site use this ledger and nothing else.** Never
  derive demo data from a real ledger (a scaled or name-scrubbed copy is reversible), and
  never commit a list of private terms.
- `npm run try` (`src/try.ts`) is the newcomer's one command on any OS: the demo in
  `<os.tmpdir()>/fenhao-try`, built once under a lock in a staging folder and copied in
  without overwriting, reused only when the marker file's random id equals `meta.try_id`
  in the ledger (checked read-only; anything else is refused untouched), started offline
  as a child server (`FENHAO_TRY=1` drops the banner's phone hint). It drops `LEDGER_HOME`,
  `LEDGER_DB`, `BACKUP_DIR`, `LEDGER_PASSCODE` and `HOST` from the environment, so it never
  opens `app/data` or anyone's own ledger; no `VAR=x` in package.json (Windows).
- `FENHAO_OFFLINE=1` makes every `fetch` fail fast (server and CLI) and the refresh button a
  no-op, so nothing depends on what a quote source returns that day.
- **Unofficial quote sources are opt-in** (`app/src/sources.ts`): Yahoo, FT, public.com and
  bluegamma are off unless named in `FENHAO_UNOFFICIAL_QUOTES` (or `all`); TWSE, TPEx,
  the Federal Reserve's H.10 and the US Treasury are on. A fetcher for an unofficial source
  must call `requireSource()` before its first request, and every fetcher uses `fetchInTime()`, never bare `fetch` (no time limit). A disabled source is reported as disabled (refresh `disabled`, dashboard,
  holding and bond tables), never as a failure and never as zero. Send the runtime's
  default headers plus `Accept`; do not imitate a browser. Demo securities carry
  a market label but no quote symbol, and the notes' invented underlyings (`DEMO-…`) have
  `auto_quote` off, so even an online refresh never prices them.
  The range accrual's rate series is invented too (`source = 'demo'`): a refresh leaves such a
  series alone (`isInventedSeries`), or market estimates would be calibrated on it.
- `npm test` (`scripts/check.ts`) is the CI check, offline: typecheck, demo ledger in a temp
  `LEDGER_HOME`, `baseline` + `verify` (verify exits non-zero on any baseline mismatch), then
  starts the server and GETs every route in `ROUTES` plus one URL per account, class, bill and
  card, expecting 200 and no `NaN`/`undefined`/`Infinity` in the visible text, and finally
  sanity-checks net worth (positive, mortgage below the property, nothing unconverted or
  unpriced), then H.10 FX and Treasury rates against fixtures, the CSV importer, the QIF / GnuCash
  importers (fixtures from `scripts/book-fixtures.ts`: every account and holding reconciles
  with the file, re-import = duplicates, undo byte for byte, the web flow), the card-statement
  importer (synthetic statements from `scripts/statement-fixtures.ts`, one per issuer: lines add
  up to the statement's totals; the reconciling matcher, commit, undo byte for byte, the
  balance offer, the web flow), the TDCC passbook check (word-box fixtures from
  `scripts/tdcc-fixtures.ts` under a fake watermark: tampered files refused whole, holdings and
  movements reconciled, CLI and web flow read-only), corrections of recorded entries
  (`scripts/check-edits.ts`: every kind of entry through the form, its script and the agent
  tools, compared column by column in every table), recurring postings taken back
  (`scripts/check-postings.ts`: whole or not at all, from any row, by every path that deletes)
  and their schedules (`scripts/check-schedules.ts`: a period posted or skipped once, the date
  and payments an undo gives back, a button or draft whose word on the schedule no longer
  holds, undone periods entered again, postings from before the records, journals, export, a
  second AceMoney import and the upgrade from schema 9),
  delete buttons of pages left open (`scripts/check-deletes.ts`: after the entry changed, after
  its id went to another one, twice, without the key that says what was shown; and with the id
  going to another entry before any one query of the page),
  today's date in a time zone where it is not the UTC one (`scripts/check-today.ts`),
  the list behind 看全部 against what the search counted (`scripts/check-search.ts`),
  the price of a fund buy entered by hand against the fund's own quote
  (`scripts/check-fund-price.ts`: asked before a row is written, confirmed for those figures and
  once, on the form, a posting and the agent tools),
  the postings an agent confirms (`scripts/check-agent-batches.ts`: written as they were shown,
  or not at all; two batches, one of which deleted what the other wrote, undone in either order),
  an AceMoney file imported again (`scripts/check-reimport.ts`: twice after each deletion, of
  entries edited before or not, by either row of a funded trade, on a page or by an agent and
  undone, also when something else with the same uid was deleted too, or when a trade would come
  back on the wrong side of another one of its day; with tags, trades and tagged
  schedules, and with the entries under other numbers, which here keep theirs; refused, also twice,
  where the uid of what was changed here is missing or another one's too, where nothing says which of a
  day's trades came first or the right side of one that stayed has no number left, or where the
  numbers of the file reach those of the app's own entries and schedules; what
  it costs to change one without a uid said before, on the pages and to an agent), the numbers that
  its entries get (`scripts/check-import-numbers.ts`: thousands of small files, against every way
  there is to number them), and at random
  (`scripts/check-reimport-random.ts`: 60 made-up books from a fixed seed, changed in AceMoney and
  here in turn, with agents' undos among them; what is there, the balances and the cost of what is
  held against a model that never sees the ledger's numbers; `… <seed> <how many>` runs others),
  the configuration editors (loans, property,
  policies, pension, bonds, structured notes, manual prices: seed path vs web forms), schema migrations (stamp, pre-migration
  backup, refusals, rollback, an older JSON dump migrated on restore), and the export round trip
  (JSON restored into an empty ledger must pass the baseline; the Beancount file must pass
  `scripts/beancount-lint.ts`), and MCP agent access over stdio and HTTP through the SDK client
  (read tools, decimal-string amounts, token scopes, propose/confirm/undo, boundary refusals;
  trades, dividends, edits and deletes each undone byte for byte against a table dump),
  and category roles and ledger health (migration 4's legacy mapping, the import's roles,
  「未對應」 for every role-dependent feature, the roles page, a failing assertion turning
  verify red and showing on `/health`), and the base currency and loan links (the demo built
  on several `DEMO_TODAY`s, a USD-base demo whose pages carry no TWD label where the base is
  meant, a base change on a populated ledger and back, a renamed liability account keeping its
  loan's 3-leg posting). `npm test -- --keep` keeps the temp dir; `--smoke URL` checks a running server
  (it logs in first when a passcode is set; the file holds only a hash, so pass it in
  `LEDGER_PASSCODE`, as CI does for the container), and the passcode and sessions (hashing on
  start, cookie flags, tamper/expiry, change and log-out-everywhere, the shared slowdown).

## Web security (`app/src/web/security.ts`)

See [`SECURITY.md`](SECURITY.md) for the threat model. Every request, before the passcode check:
- **Host allow-list** (DNS rebinding): `localhost`, `127.0.0.1`, `::1`; when bound off
  loopback (`HOST=0.0.0.0`, which requires a passcode) also this machine's hostname,
  `<hostname>.local` and its interface IPs; plus `FENHAO_ALLOWED_HOSTS` (comma-separated;
  `.suffix` matches subdomains, `*` disables the check for a proxy that checks Host itself).
  Anything else gets 421.
- **Same-origin writes** (CSRF): non-GET requests need `Sec-Fetch-Site` of `same-origin`/`none`
  and an `Origin`, if sent, equal to the Host (or a `FENHAO_ALLOWED_HOSTS` name, for a proxy that
  rewrites Host). Requests with neither header (curl) pass; browsers always send one. Else 403.
- Bodies over 64 KB get 413 and the socket is dropped (the CSV upload allows 5 MB,
  `MAX_CSV_BYTES`; the QIF / GnuCash upload 64 MB, `MAX_BOOK_BYTES`, and its mapping form 1 MB); redirect targets go through `localPath()`
  (no `//`, `\`, schemes); 500 pages carry no stack (it goes to stderr).
- The PWA files (`web/pwa.ts`: manifest, icons, `/sw.js`, `/offline.html`) are served after the
  Host check but before the passcode check; they hold no ledger data. The service worker must
  never cache a page or a download: navigations go to the network, offline gets `/offline.html`.
- Headers: nosniff, `Referrer-Policy: same-origin`, `X-Frame-Options: DENY`, and a CSP with
  `script-src 'self'` and `style-src 'self'` (only `style=""` attributes are allowed inline,
  `style-src-attr 'unsafe-inline'`). Pages carry **no inline `<script>`, `<style>` or `on*=`
  handlers**: behaviour is `web/static/app.js` (served by `web/assets.ts` before the passcode
  check, hashed URL), driven by data- attributes (`data-confirm="${esc(q)}"` on a form, never a
  JS string in an attribute). `npm test` crawls every page and fails on inline code.
- Passcode and sessions (`web/auth.ts`, `src/passcode.ts`): the passcode is stored only as a
  scrypt hash (a plain `.passcode` is hashed on start; `LEDGER_PASSCODE` is hashed in memory);
  new ones need 8+ characters. Cookies are MACed with `$LEDGER_HOME/.session-secret` (random,
  0600) over the expiry and the passcode record's fingerprint; `HttpOnly`, `SameSite=Strict`,
  `Secure` only behind a proxy trusted with `FENHAO_TRUST_PROXY=1`. Without a passcode none of
  it runs (no secret file is created). Failed logins and failed `/mcp` bearer tokens share one
  per-address slowdown.
- `/mcp` (agent access, `app/src/mcp/http.ts`) is routed after the Host check and before
  the same-origin and passcode checks: bearer token only (never the cookie), `fromOtherSite`
  refused on every method, 401/429/413/405. See "Agent access" below.
- Known gap: the statement password reaches `pdftotext` as a command-line argument (`-upw`),
  visible in `ps` to other local users; poppler has no password-file or stdin option.
  Run pdftotext through `pdf.ts` only: Node's error message repeats the command line, so
  errors there are rebuilt from stderr. A typed PDF password is never stored or echoed.

## Engineering rules (non-negotiable)

1. **Money never uses floats.** `decimal.ts` is BigInt fixed-point (scale 9); amounts are stored in minor units.
2. **Missing data is never zero.** A missing FX rate or price must surface as "incomplete"
   (`netWorthFrom` reports `unconverted`), never silently as 0 or 1:1.
3. **Sign convention:** expense negative, income positive, transfer positive and flowing out of `account_id`.
4. **Recurring templates are not entries.** Template transactions carry `bill_id`; every balance
   query filters `bill_id IS NULL`. Posted entries carry `from_bill` and do count.
5. **Delete dependent rows first.** `trades` references `transactions`; deletes, unposts and
   undos go through `removeRows()` (`entry-group.ts`) with the rows of the whole group, and
   refuse a posting whose rows do not add up. An edit never deletes an entry to write it again:
   `edit-policy.ts` decides from the entry's whole group (`entry-group.ts`) what may change, for
   the form, the agent tools and the write alike, and updates the rows in place.
6. **Re-importing must not overwrite app edits.** Edited imported rows are adopted
   (`origin='app'`, `adopted=1`, uid kept); deleted imports, adopted ones too, are remembered in
   `deleted_imports`. Which one of the file that is, only a uid of its own says (said before
   such an entry or schedule is changed: `namelessBills`, `NAMELESS`); without one the
   import refuses the file. A number says nothing: the file counts its entries anew each time,
   and `import-numbers.ts` works out which one each gets here.
7. **Investment accounts are containers.** A buy is a transfer in plus an in-account exchange;
   only cross-account transfers are investor cash flow.
8. **Investment income has one definition:** `investmentIncomeSql()` in `income.ts`.
   Convert each row at its own date's rate.
9. **Derived numbers keep their provenance** (`source` / `note` columns). Don't remove them.
10. **One rule, one place.** When two pages need the same rule, extract it; a copied rule
    drifts, and the copy that drifts is the one nobody checks. Today's date is `ledgerToday()`
    (`src/today.ts`: the machine's own zone, or `TZ`), never the UTC date.
11. **Schema changes are migrations.** Append to `MIGRATIONS` in `app/src/migrations.ts`
    (next version number, never edit or reorder a committed one, never edit the frozen
    `migrations/001-baseline.sql`); the version is `PRAGMA user_version` and `SCHEMA_VERSION`
    (what JSON exports carry) is the last migration's. `db.open()` backs the file up to
    `backups/pre-migration-<version>-<timestamp>.sqlite` before running anything and refuses
    to open if the backup fails. See "Schema migrations" in `app/README.md`.
12. Typecheck (`npx tsc --noEmit -p .` in `app/`) after every change, and run `npm test`:
    the demo ledger's balance baseline is the regression test.

## Ledger cache (`app/src/memo.ts`)

`netWorthFrom`, `netWorthCurve`, `computeAllocation` and `ledgerHealth` are cached until the
ledger file (or a WAL holding frames) changes — any write from any process invalidates them.
A cached function must depend only on the database and the values in its key: anything read
from outside the database (env, files such as `.passcode`, the clock beyond the date) goes into
the key, or the result goes stale (the passcode check once did). Results are structured clones
unless `clone: false`; never mutate a `clone: false` result. `FENHAO_NO_CACHE=1` turns it off.

**Every page is made inside `atOneMoment`** (`memo.ts`, one read transaction): the server does it
for a GET and for `/recurring/post`, `entryPost` and `categoryPost` for the form they send back.
A row and the key of its delete button are then read from the same ledger. A page never writes,
and a new handler that answers with a page that has such a button wraps it too. The cache keeps
what is computed there under the stamp of that moment, not of the file as it is by then.

## Agent access (MCP, `app/src/mcp/`)

- One tool layer (`server.ts`), two transports: stdio (`stdio.ts`; console output goes to
  stderr before anything loads, stdout is protocol only; read-only unless `--allow-write`)
  and Streamable HTTP at `/mcp` (`http.ts`, stateless, one McpServer per request bound to the
  token's principal). Write tools are registered only for a principal that may write, and
  checked again in the handler.
- Read tools (`read.ts`) only select and serialise what engine functions compute; never
  re-derive a figure there (rule 10). Amounts are decimal strings with their currency;
  incomplete/unconverted/unpriced is reported (rule 2). `npm test` fails on any float or a
  money field that is not a decimal string.
- Writes (`drafts.ts`): propose runs the real write function (`addEntry`, `postBill`)
  inside a rolled-back transaction, so validation is never a copy. Confirm writes through the
  same function, tags one `import_batches` row of kind `agent`, and compares the balance
  baseline before and after inside the transaction. A write that moves a frozen balance it
  was not approved to move (`allow_history_change`, its own accounts only) is rolled back, and
  so is a bill posting whose rows are not those of the preview (`moneyOf`: a mortgage split is
  worked out again at confirm).
  Only the first leg of a bill posting is tagged: `deleteEntry` on it unposts every leg.
  Trades, dividends/coupons, edits and deletes (`changes.ts`) go through `addEntry` (with a
  trade, or with an id: `edit-policy.ts`), `postDividend`/`postCoupon` and `deleteEntry`. Edits and deletes keep
  a journal in the batch (`import_batches.mapping`): undo restores the rows with their ids,
  drops the `deleted_imports` record and a bill's schedule move, and refuses if anything
  changed since, if the batch that wrote the rows was undone since, or if an AceMoney import
  since has left no telling which of a day's trades came first (`misplaced`).
- Tokens: `fh_` + 32 random bytes, SHA-256 stored (`tokens.ts`); shown once through a nonce
  (`web/agents-page.ts`). Agent tables are excluded from the JSON export.
- New tools need a line in `docs/agents.md` and a call in `check.ts` (`mcpAgents`).

## Category roles (`app/src/roles.ts`)

- **The engine never matches category names.** Salary, distributions (dividend, bond coupon,
  structured coupon, policy payout), trading income, bank interest, broker fees, mortgage
  principal/interest, loan drawdowns, reimbursements, meal allowance and the
  investment-income group are *roles* in `category_roles` (migration 4), read in SQL through
  the `category_role_members` view (`s.category_id IN ${roleIds([...])}`), which expands roles
  assigned to a whole subtree. Postings that write a role (dividends, coupons, mortgage legs,
  corrections) use `postingCategory()`. Never add a literal category name to engine code;
  add a role to `ROLES` (with label, explanation, `usedBy`, `needed`) instead.
- **An unmapped role is never a zero.** A feature that needs a role nobody assigned says
  `unmappedMessage()` / 「未對應：請在分類設定指定『X』」 (refuses to post, or a note on the
  page), and `/health` lists needed roles that are unmapped.
- Migration 4 assigned existing ledgers the roles their old literal names implied, rule for
  rule (frozen there). The starter tree gets `STARTER_ROLES` (correct spellings 債券/證券; the
  old 債卷/證卷 stay in imported ledgers); the AceMoney import gives roles by name only to
  categories it adds (`applyImportRoles`), so a role removed in the app stays removed.
- **Account-name prefixes are labels only.** Classification uses `asset_class`; deposit
  accounts are `accounts.deposit` (deposit insurance per institution, coupon destinations).
  The importer's name heuristics (`seed.ts` `classify`, `import-ledger.ts`) only set those
  explicit fields on import.
- **Init, then AceMoney import, merges categories by full path.** An imported category whose
  `full_name` already exists (starter tree or app-made) is mapped onto that row instead of
  inserted; its transactions' splits use the existing id. AceMoney ids already in the table
  (an earlier import) keep being upserted as before, so a re-import never moves rows.

## Base currency (`app/src/base-currency.ts`)

- Every converted figure is in `baseCurrency(db)` (`meta.base_currency`, TWD when absent).
  Never write a literal `'TWD'` where the base is meant; FX rows are read with `quote = base`.
- TWD stays literal only where it is the law or the market (tax estimate, CDIC limit, Taiwan
  dividend calendar, labour pension, the 增貸套利 seed) and in per-currency display rules.
- Changing the base on a populated ledger derives cross rates (`source = 'cross:<old>'`) and
  `/health` lists the FX history it could not derive (rule 2: missing is never 1:1).

## Ledger health (`app/src/health.ts`, `assertions.ts`)

- One implementation for the 帳本健康度 page (`/health`), the dashboard card and the MCP
  `ledger_health` tool: `ledgerHealth(db)` calls each page's own detector and returns items
  with a status and the page where they are fixed. Add a check there, not in a page.
- Two different checks, keep them apart in code and copy: the **balance baseline** (frozen
  month-end balances, "程式沒有改壞歷史", regression test) and **balance assertions**
  (`balance_assertions`, migration 5: statement balances the user typed, "帳跟銀行對得上").
  Both use `BALANCE_AT_SQL` (end of day, own currency, ledger sign). A failing assertion
  makes `npm run verify` exit non-zero.

## UI language (`app/src/i18n/`, `docs/i18n.md`)

- User-visible text is written in Chinese and wrapped: `t('已記下 {n} 筆', { n })`, `tn()` for
  counts, `tc('field', '帳戶')` where one Chinese word needs two translations, `N_()` to mark
  keys in module-level tables. The Chinese is the key and must stay byte for byte as it was:
  zh-TW output does not change when a string is wrapped. Keys are single string literals.
- English goes in `app/src/i18n/en/<module>.json` (one file per source module, `web/quick.ts`
  → `web-quick.json`); there is no shared index. `npm run i18n:missing` / `i18n:unused`.
- The locale is the ledger's `meta.ui_locale` (absent = zh-TW), set per request through
  AsyncLocalStorage, so engine code calls `t()` directly. A cached result that holds text
  must have the locale in its key (`ledgerMemo` adds it).
- Page-script strings: `jsMessages()` puts them on the element as `data-i18n` outside zh-TW;
  `static/app.js` keeps the Chinese as its default. No dictionary in the script.
- `npm test` crawls the English demo (every route, entity page and variant) and fails on any
  Chinese there, and on a key two dictionaries translate differently. `cli.ts` output,
  its reports and the server banner follow the ledger's language too; only `seed.ts`
  (the AceMoney import) stays Chinese.
- Number signs use `.up` / `.down` (`signClass()`, and `sign()` in `app.js`): red-up in
  zh-TW, green-up in English. `.pos` / `.neg` are fixed colours still used for status;
  do not use them for a signed amount.

## Where to look

| | |
|---|---|
| `app/README.md` | Architecture, invariants, derivation methods, pitfalls |
| `README.md`, `README.en.md` | Short landing pages only (about 60 lines). Details live in `docs/zh/*.md` (Chinese) and their English counterparts in `docs/`; change both |
| `docs/acemoney-format.md` | The AceMoney XML export format, for the importer |
| `docs/*.md` | Methods: mortgage reconstruction, card reconciliation, insurance returns, LAN access |
| `examples/seed/` | Fictional seed files, one per schema |
| `contrib/macos/` | launchd and backup templates |
| `Dockerfile`, `compose.yaml`, `docker/entrypoint.sh` | Container image: `LEDGER_HOME=/data` volume, `HOST=0.0.0.0` with a passcode generated on first start, `init` (or the demo with `DEMO=1`) when no ledger exists |
| `.github/workflows/ci.yml` | CI on push/PR: `npm ci` + `npm test` (offline, Node from `.nvmrc`); builds the Docker image (amd64 + arm64, no push) and smoke-tests the demo in a container |
