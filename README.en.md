# Fenhao 分毫

**Deposits, stocks, funds, property and the mortgage in one ledger: see what you own, what you
owe, and how much of each month's income is spent and how much is left.**

**[Explore a fictional household's overview, no install needed](https://aldix.github.io/fenhao-demo/index.html)**
(read-only; the demo's UI is in Traditional Chinese) · [繁體中文說明](README.md)

<a href="https://aldix.github.io/fenhao-demo/index.html"><img src="docs/screenshots/en/dashboard.png" width="49%" alt="Dashboard: net worth, net-worth trend and allocation. Click for the read-only demo."></a>
<a href="https://aldix.github.io/fenhao-demo/spending.html"><img src="docs/screenshots/en/spending.png" width="49%" alt="Cash flow: the year's income, spending and surplus, mortgage principal on its own, and the monthly trend. Click for the read-only demo."></a>

> Screenshots and demo pages show the built-in synthetic demo ledger, not a real person's data.

- **Let an AI answer from your own ledger**: Claude, Cursor and other AI clients that support MCP can look up your net worth, holdings, allocation and currency exposure, how far your structured notes are from their conversion prices, bond yields and coupons, your income and spending, and any cash shortfalls coming up in the next 30 days. Ask "should this month's surplus go into investments or stay in cash?" and it answers from your own figures. Read-only by default; Fenhao calculates the figures from your ledger so you can check them, and the AI supplies the advice. [See what an AI can look up](docs/agents.md)
- **What you earn, spend and keep each month**: monthly income and spending trends and the year's surplus at a glance, with a single month's net on the Reports page; mortgage principal is listed separately, not counted as spending. [See the cash flow page](https://aldix.github.io/fenhao-demo/spending.html)
- **Which account will run short next month**: scheduled income and payments are carried 30 days ahead, so you know early which day an account goes negative and how much to top up. [See what is scheduled](https://aldix.github.io/fenhao-demo/recurring.html)
- **How your net worth moves**: a monthly curve, each month end valued at the prices and exchange rates of the time. [See the curve](https://aldix.github.io/fenhao-demo/net-worth.html)
- **Drop in the month's card statement and the missed entries show up**: seven Taiwanese card issuers; confirm to add them all at once, undo if you like. [See it find a missing TWD 99](https://aldix.github.io/fenhao-demo/statement-demo.html)
- **Not just stocks and funds: bonds, FCNs and insurance policies are worked out too**: [see the investments page](https://aldix.github.io/fenhao-demo/investments.html)

  | Product | What Fenhao works out |
  |---|---|
  | Taiwan stocks and ETFs | Money-weighted return (XIRR), realised and unrealised gains, ex-dividend calendar |
  | US and Hong Kong stocks | Money-weighted return (XIRR), realised and unrealised gains |
  | Offshore funds, regular investment plans | Distributions credited back to the holding, so a monthly-paying fund shows its real return |
  | Bonds | Coupon and maturity, yield, coupons over the next 12 months |
  | FCNs (structured notes) | Distance to the conversion price, a stress test with every underlying falling at once |
  | Range accruals (structured notes) | Days accrued this period, the range the coupon can land in |
  | Savings and investment-linked policies, labour pension | Counted in net worth at statement value, with each policy's own return |
  | Foreign-currency assets | Exposure by currency and sensitivity to exchange rates |

- **Numbers you can verify**: a missing price is flagged, never counted as 0; save a baseline, run one check after an upgrade, and you know whether every account's balance on the baseline date is still the same. The ledger stays on your computer; with a cloud AI, the figures it looks up are sent to that service. [See the ledger health page](https://aldix.github.io/fenhao-demo/health.html)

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
