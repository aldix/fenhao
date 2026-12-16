# Local static demo export

From `app/`:

```sh
npm run demo:static -- --base-path /fenhao-demo/
```

Requires Node/npm and Python 3; no extra Python packages. The command generates a
fresh synthetic household using the shared statement-demo builder, captures the app over
loopback with quotes disabled, and produces selected static pages plus the app stylesheet.
The exporter creates and owns the builder directory directly. On success, error,
SIGINT or SIGTERM, the temporary app server is stopped and the synthetic ledger, uploaded statement,
staging files and raw captures are deleted. Only a successful non-test export keeps its static output.
No existing ledger path or arbitrary server URL is accepted. Nothing is uploaded,
pushed or deployed. The existing public-server restrictions remain unchanged.

The command prints a temporary output root and a loopback-only preview command:

```sh
python3 -m http.server 4400 --bind 127.0.0.1 --directory '/printed/fenhao-static-directory'
```

Open `http://127.0.0.1:4400/fenhao-demo/index.html`, or go straight to the first
statement snapshot at `http://127.0.0.1:4400/fenhao-demo/statement-demo.html`.
`--base-path /` also works;
paths must start and end with `/` and contain only letters, digits, `_` and `-`.
For a future GitHub Pages project URL, choose its project path, such as `/fenhao/`.
The local output root mirrors the URL prefix: page files live inside that subdirectory.
Any future publication would use that subdirectory's contents as its site root;
publication itself remains a separate owner-authorized task.

## Contents and behavior

- Overview, accounts, every account detail, transactions (first page), portfolio,
  recurring, spending, report, cards, net-worth curve, allocation, bonds, structured notes,
  income, loans,
  property, policies, health, x-ray and tax. Pension (the household has no data
  for it) and the other form or setup pages are left out and stay disabled in the menu. Route/entity discovery is shared with the regression crawler
  (`scripts/crawl-paths.ts`). The export fails if a captured menu page is not linked
  from the overview's menu, or if the badge on 週期 differs from the due count there.
- The two entry forms, 記一筆 and 快速記帳, filled in with one invented lunch, and the
  transaction list after it was saved. The export posts that entry through the form's own
  route, last, so no other page includes it; the list must show it as the first row.
  These pages open with 「展示站不能存檔，想實際記帳請用 npm run try」 and have no save button.
- Three statement snapshots, each labelled in the banner with what it shows:
  「第 1 張（共 3 張）：漏記一筆，帳單上的 99 元不在帳上，差額 99」,
  「第 2 張（共 3 張）：補記那筆 99 元，全部對上，差額 0」 and
  「第 3 張（共 3 張）：撤銷剛補記的那筆，差額回到 99」. Every other page points the
  reader at the first snapshot. Eleven pages keep a fixed filename, so a README or post can
  link to them: `index.html` (overview), `statement-demo.html` (first snapshot),
  `spending.html`, `recurring.html`, `net-worth.html`, `investments.html`,
  `health.html`, `structured.html`, `entry.html`, `quick.html` and `entry-saved.html`.
  Every other page is numbered in capture order and may be renamed when pages are added.
  The export fails if a README links to a demo page without a fixed name. The third is
  the page the undo redirects to, so it shows 「已撤銷第 1 批」. They are not simulated
  interactive writes. See [the story guide](statement-demo.md).
- Controls whose whole purpose is an action the snapshot cannot take (the batch undo in
  the banner and the history, the balance-assertion offer, posting a due bill, deleting a
  posting, coupon or dividend) carry `data-static-omit` in
  the app and are dropped whole, hint text included, so no page tells the reader to press
  something that is not there. Status text such as 「已新增 1 筆」 stays.
- Captured links map to flat HTML filenames with the chosen base path. Uncaptured
  or external links and missing fragment targets become visibly disabled text; filters and searches do not submit.
- Forms become non-submitting containers; visible selections and checkmarks become plain
  text. Inputs, buttons, selectors, upload controls,
  scripts, embedded media, PWA manifests and automatic refresh are removed. No login,
  MCP, quote-refresh or other API endpoint is exported. No service worker is shipped.
- Each page has a restrictive meta CSP including `script-src 'none'`,
  `connect-src 'none'`, `form-action 'none'` and `base-uri 'none'`. Only the copied
  local stylesheet and existing inline presentation styles are needed.
- Native details/summary disclosure and SVG charts remain. Script-driven theme
  switching, chart interactions and other application behavior are unavailable.
  Operating-system light/dark CSS still applies.

The banner reports the export time, in UTC (for example `2026-11-14 09:50 UTC`),
separately from the fixed household data date (2026-11-06). The app's clock-dependent labels,
current-date valuations and health staleness checks are captured at export time;
this does not claim byte-identical whole-site HTML across different days. The statement
story itself has fixed dates and figures. The demo banner (「虛構示範帳本・唯讀」, export time, data date) and its navigation
(總覽 · 1. 漏記一筆 · 2. 補記後對上 · 3. 撤銷) are in Traditional Chinese, like the
underlying product snapshots. No product
page layout or financial calculation changes are made by this exporter.

`static-demo-html.py` parses our trusted generated HTML with Python's HTMLParser,
runs with `-I -E` and a minimal environment, removes active features and validates
the result with explicit exceptions (not optimization-dependent assertions). It is not a sanitizer for arbitrary
untrusted websites. It fails if copied CSS adds resource imports or URLs requiring
review. `npm test` builds both `/` and `/fenhao-demo/`, checks every retained link and
stylesheet reference and anchor, compares every non-interactive SVG attribute and
checkbox state against the raw captures, forbids active controls/scripts, and fetches every output file
from a temporary local static server. From there it opens `statement-demo.html`, follows the
banner links to the second and third snapshots, and requires the difference tile to read
99, 0 and 99. Signal tests also verify that both temporary directories and the child server disappear.
All test artifacts are removed.

## Cleanup

Stop the preview server with Ctrl-C, then remove only the generated output directory:

```sh
python3 - '/printed/fenhao-static-directory' <<'PY'
from pathlib import Path
import shutil, sys, tempfile
p = Path(sys.argv[1]).resolve()
if p.parent != Path(tempfile.gettempdir()).resolve():
    raise ValueError('Not a system-temporary output directory')
if not p.name.startswith('fenhao-static-'):
    raise ValueError('Unexpected directory name')
if not (p / 'README.txt').read_text().startswith('Synthetic Fenhao static demo.'):
    raise ValueError('Missing synthetic export marker')
shutil.rmtree(p)
PY
```

Screenshots, GIF/video production and publication remain separate work.
