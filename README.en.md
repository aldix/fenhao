# Fenhao 分毫

**Deposits, stocks, funds, property and the mortgage in one ledger: see what you own, what you
owe, and how much of each month's income is spent and how much is left.**

**[Explore a fictional household's overview, no install needed](https://aldix.github.io/fenhao-demo/index.html)**
(read-only; the demo's UI is in Traditional Chinese) · [繁體中文說明](README.md)

[![Dashboard: net worth, net-worth trend and allocation. Click for the read-only demo.](docs/screenshots/en/dashboard.png)](https://aldix.github.io/fenhao-demo/index.html)

> Screenshots and demo pages show the built-in synthetic demo ledger, not a real person's data.

- **Drop in the month's card statement and the missed entries show up**: seven Taiwanese card issuers; confirm to add them all at once, undo if you like. [See it find a missing TWD 99](https://aldix.github.io/fenhao-demo/statement-demo.html)
- **Everything accounted for**: stocks, funds, bonds, structured notes, insurance policies and labour pension, with distributions credited back to the holding.
- **Numbers you can verify**: a missing price is flagged, never counted as 0; save a baseline, run one check after an upgrade, and you know whether every account's balance on the baseline date is still the same.
- **Let your AI read the books, read-only**: the ledger stays on your computer; with a cloud AI, the figures it looks up are sent to that service.

## Try it in a minute

Node.js 20 or newer and npm; the same on macOS, Linux and Windows:

```bash
git clone https://github.com/aldix/fenhao.git
cd fenhao/app
npm ci
npm run try -- --locale en
```

It builds a synthetic demo ledger in the system's temporary directory, starts offline and prints
its address (http://localhost:4321 by default). Press Ctrl+C to stop. To keep your own books, or
to use Docker, see [Quick start](docs/install.md).

## What it isn't

- **Not a budgeting app**: no envelopes, no spending targets.
- **No bank sync**: you enter transactions or import files.

## Documentation

- [Features in detail](docs/features.md): the full list, screenshots, and why to trust the numbers
- [Quick start](docs/install.md): your own ledger, Docker · [Using it from a phone](docs/lan-access.md)
- [Card statements](docs/card-statements.md): supported issuers, matching, undo · [Reconciliation](docs/card-reconciliation.md)
- [Importing data](docs/importing.md) · [Migrating step by step](docs/migrating.md) · [AceMoney format](docs/acemoney-format.md)
- [AI agents over MCP](docs/agents.md): setup, safety model, tools
- [Configuration](docs/configuration.md) · [Data sources](docs/data-sources.md) · [Security model](docs/security-model.md)
- [How it compares](docs/comparison.md) · [About Fenhao](docs/about.md): background, who it is for, roadmap
- Methods: [mortgage reconstruction](docs/mortgage-reconstruction.md), [insurance returns](docs/insurance-returns.md)
- Developing: [CONTRIBUTING.md](CONTRIBUTING.md), [app/README.md](app/README.md), [launchd and backup templates](contrib/macos/README.md)

## Disclaimer, trademarks and license

Fenhao is a personal bookkeeping tool. **It does not give financial, investment, tax or legal
advice.** Its figures may be incomplete, delayed or wrong; check anything important against your
statements and a qualified professional. Provided as is, without warranty of any kind.

AceMoney and other names are trademarks of their respective owners, used only to describe
compatibility; Fenhao is not affiliated with, endorsed by or sponsored by them.

Licensed under [AGPL-3.0-only](LICENSE): use, modify and self-host it freely; if you distribute a
modified version or run one as a network service for others, publish its source under the same
licence. [Full text of these notes](docs/about.md#disclaimer)
