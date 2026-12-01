# Contributing to Fenhao

Thanks for your interest. Fenhao is a small, opinionated project: correctness of every
balance matters more than features. Issues and pull requests are welcome; for anything
larger than a fix, please open an issue first to agree on the approach.

## Setup

Requirements: Node.js 20 or newer (developed on 22), npm, and Python 3 for the
static-demo HTML checks in `npm test` (standard library only). Python also runs the
AceMoney import tools in `tools/`. Optional: Poppler's `pdftotext` for broker statement PDFs.

```bash
git clone <this repository> fenhao
cd fenhao/app
npm ci
npm test
```

Develop against the synthetic demo ledger, in its own data directory:

```bash
export LEDGER_HOME=/tmp/fenhao-dev
npm run demo                       # ten invented years; refuses a non-empty ledger
FENHAO_OFFLINE=1 PORT=4400 npm run dev
```

**Never use a real ledger, real statements or real account names in issues, tests,
screenshots or fixtures.** If a bug only shows up with your own data, reduce it to a few
invented transactions, or describe its shape (account types, currencies, transaction kinds)
without the values.

## Before you send a change

```bash
npx tsc --noEmit -p .   # typecheck
npm test                # the CI check
```

`npm test` runs offline. It typechecks, builds the demo ledger in a temporary `LEDGER_HOME`,
cuts a balance baseline and verifies it, starts the server and requests every page (each
must return 200 with no `NaN`, `undefined` or `Infinity` in its text), and sanity-checks net
worth, and checks that unofficial quote sources stay off unless enabled.
`npm test -- --keep` keeps the temporary directory for inspection. CI
(`.github/workflows/ci.yml`) runs the same `npm test` on the Node version in `.nvmrc`, and
builds the Docker image and smoke-tests the demo ledger inside it.

If your change deliberately alters how a historical balance is computed, explain why in the
pull request: the baseline check exists to make such changes visible.

## Engineering rules

The non-negotiable rules are in [CLAUDE.md](CLAUDE.md) (it doubles as the guide for coding
agents). In short: no floats for money; missing data is reported, never counted as zero;
the sign convention is fixed; recurring templates are not entries; dependent rows are
deleted first; re-imports never overwrite app edits; investment income has one definition;
derived numbers keep their provenance. The reasoning behind each, and the pitfalls that led
to them, are in [app/README.md](app/README.md).

Also:

- One rule, one place. If two pages need the same logic, extract it.
- No new runtime dependencies without discussion. There is one today (`better-sqlite3`).
- No network access outside the quote/FX sources, and every fetch must respect
  `FENHAO_OFFLINE`.
- Pages must render on an empty ledger and on the demo ledger, and stay usable at 375 px.
- The UI is written in Traditional Chinese and translated at run time (English so far): wrap
  new user-visible strings in `t()` and add the English to the module's JSON
  ([docs/i18n.md](docs/i18n.md)). Code, comments, commit messages and docs are in English.

## Commits and pull requests

- Small, focused commits. Subject in the imperative, sentence case, no trailing period, about
  72 characters at most ("Report missing FX rates instead of counting them as zero"). Use
  the body to say why.
- One topic per pull request. Describe what changed, why, and how you checked it.
- Screenshots in pull requests must come from the demo ledger.

## Reporting bugs

Include the commit, Node version, OS, what you did, what you expected and what happened.
"A number looks wrong" is a valid bug report here; say which page and which number, and
what you believe it should be. For security issues, see [SECURITY.md](SECURITY.md).

## Licence of contributions

Fenhao is licensed under AGPL-3.0-only. By submitting a contribution you agree that it is
licensed under the same terms.
