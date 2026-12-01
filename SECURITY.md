# Security

Fenhao holds a household's complete financial history, so the security model is
deliberately simple and conservative. This page describes what it protects against, what it
does not, and how to report a problem.

## Threat model

**Fenhao is a single-user application for a machine you control.** There are no user
accounts, roles or multi-tenancy. Anyone who can reach the web UI and pass the passcode (if
one is set) can read and change the whole ledger: there is no read-only mode.

| Deployment | Who can reach it | Protection |
|---|---|---|
| Default: `npm start` | Only this machine (binds `127.0.0.1`) | Host allow-list, same-origin writes. No passcode needed |
| LAN: `HOST=0.0.0.0 npm start` | Your local network | **Passcode required**: the server refuses to start without one. Plain HTTP |
| Behind a private overlay network or reverse proxy | Whoever the proxy admits | Passcode (required even from localhost once set), HTTPS from the proxy |
| Public internet | Everyone | **Not supported. Don't.** |

Other local users of the same computer are not considered trusted (see the known
limitations below), but anyone with access to your user account, or to the data directory,
has the ledger.

## What is protected

Every request, before the passcode check (`app/src/web/security.ts`):

- **Host allow-list** against DNS rebinding: `localhost`, `127.0.0.1`, `::1`; when bound to
  the network also the machine's hostname, `<hostname>.local` and its interface addresses;
  plus `FENHAO_ALLOWED_HOSTS`. Anything else gets `421`.
- **Same-origin writes** against CSRF: non-GET requests need `Sec-Fetch-Site` of
  `same-origin` or `none`, and an `Origin`, if present, matching the Host. Otherwise `403`.
- **Request body limit** of 64 KB (`413`, connection closed). One route is allowed more:
  the CSV upload (`POST /import/csv/upload`, multipart) takes up to 5 MB, then `413` the
  same way. The uploaded file is staged under `$LEDGER_HOME/import/` (mode 600, random hex
  name, never a path from the request), removed on commit and swept after a day.
  The QIF / GnuCash upload (`POST /import/book/upload`) takes up to 64 MB: a GnuCash book in
  the SQLite backend is not compressed, and twenty years of one is tens of megabytes. The
  body is held in memory once, on a route that is same-origin and behind the passcode like
  every other write. A gzip-compressed GnuCash XML may expand to at most 256 MB, then it is
  refused. The XML reader resolves no DTD and no entity beyond the five predefined ones (a
  `<!DOCTYPE>` or `<!ENTITY>` is refused), so a file cannot reach the network or the disk.
  A SQLite book is copied to a private temporary directory, opened read-only with
  `trusted_schema = OFF`, checked to have GnuCash's tables as tables (not views), only
  `SELECT`ed from, and deleted. The import's mapping form (one row per account and category
  of the file) may post up to 1 MB.
  The card-statement upload (`POST /import/statement/upload`) takes up to 10 MB. A PDF is
  written to a private temporary directory for `pdftotext` and deleted right after; only the
  parsed statement is staged under `$LEDGER_HOME/import/` (mode 600, swept after a day). A
  PDF picked from the export folder is named by its exact file name from a listing of that
  folder, never a path from the request. The typed PDF password is used for that one read and
  is never stored, logged or echoed.
- **Redirect targets** are restricted to local paths (no `//`, `\` or schemes).
- **Error pages** carry no stack trace (it goes to stderr).
- **Headers**: `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`,
  `X-Frame-Options: DENY`, and a Content Security Policy with `default-src 'self'`,
  `script-src 'self'`, `style-src 'self'`, `frame-ancestors 'none'`, `form-action 'self'`,
  `base-uri 'none'`, `object-src 'none'`. Pages carry no inline script, no `<style>` element
  and no `on*=` handler (`npm test` crawls every page to keep it that way), so markup injected
  through an escaping bug would not run. Inline `style=""` attributes are still allowed
  (`style-src-attr 'unsafe-inline'`): pages use them for computed widths and colours; an
  attribute style can neither load anything nor select other elements.

Authentication (`app/src/web/auth.ts`):

- **The passcode is stored only as a scrypt hash** (`app/src/passcode.ts`):
  `$LEDGER_HOME/.passcode` holds `scrypt$1$N=32768,r=8,p=1$<salt>$<key>`, mode 0600. A file
  that holds a plain passcode (written by hand, by the Docker entrypoint, or by an older
  version) is hashed and rewritten atomically when the server starts, and the server logs
  that it did. `LEDGER_PASSCODE` still works and is hashed in memory; it is never written to
  disk. Verification derives the key with the stored parameters and compares in constant
  time. New passcodes (`npm run passcode`, or 設定 → 通行碼與登入) must be at least 8
  characters; a shorter one set before keeps working and is flagged on `/health`.
- **Session cookie**: `v2.<expiry>.<HMAC>` keyed by a random 32-byte secret in
  `$LEDGER_HOME/.session-secret` (generated once, mode 0600, never derived from the
  passcode). The MAC covers the expiry and a fingerprint of the passcode record, so changing
  the passcode ends every other session (the device that changed it gets a new cookie).
  設定 → 登出所有裝置 replaces the secret and ends every session, that device's included.
  Expiry (30 days) is checked by the server, not only by the browser. Flags: `HttpOnly`,
  `SameSite=Strict` (a link from another site arrives without it and shows the login page;
  opening the app, a bookmark or the installed PWA is not cross-site), and `Secure` when the
  request came through an HTTPS proxy: `X-Forwarded-Proto: https` is believed only with
  `FENHAO_TRUST_PROXY=1`.
- Without a passcode (loopback only) none of this runs: no secret file, no cookie.
- After five failed attempts from one address, each attempt is delayed by an extra second,
  up to ten. Wrong passcodes at `/login`, a wrong current passcode on the settings page and
  missing or unknown bearer tokens at `/mcp` all count, against one shared counter. The
  login page renders nothing from the ledger.
- Every request is logged with its client address in `$LEDGER_HOME/access.log`.

Data:

- Everything stays in `LEDGER_HOME` (default `app/data/`, gitignored). No telemetry, no
  analytics, no third-party assets in pages.
- Outbound requests are made only to fetch quotes and exchange rates, and only for symbols
  you configured. `FENHAO_OFFLINE=1` disables all of them.

Agent access over MCP (`app/src/mcp/`, [docs/agents.md](docs/agents.md)):

- **stdio** (`npm run --silent mcp`, `fenhao-mcp`) runs as a child process of the client with
  the local user's rights; no network is involved. It is read-only unless started with
  `--allow-write`.
- **`/mcp` over HTTP** is answered after the Host allow-list and before the passcode check,
  and authenticates by `Authorization: Bearer` only. The session cookie is ignored there: a
  cookie is what a browser attaches on its own, which is what a cross-site request relies on.
  Requests carrying browser cross-site markers (`Sec-Fetch-Site` other than
  `same-origin`/`none`, or an `Origin` that is not the Host) get `403` on every method,
  so a web page cannot drive the endpoint from a visitor's browser, with or without a token.
  Missing or unknown tokens get `401` and share the login's per-address slowdown; more than
  240 requests a minute per token get `429`; bodies over 64 KB get `413`; only `POST` is
  served (stateless).
- **Tokens** are 32 random bytes, shown once on the AI 代理 page and stored as SHA-256. A
  slow salted hash protects guessable secrets; a 256-bit random token is not guessable, and
  a plain hash can be looked up through an index instead of being recomputed against every
  row on each request. The one-time display goes through a random nonce in the redirect URL,
  so the token never appears in a URL, the browser history or `access.log`. Tokens are
  scoped `read` or `write`, revocable, and excluded from the JSON export.
- **Writes are two-phase and verified**: a proposal runs the real write path inside a
  transaction that is rolled back; a draft is single-use, expires after 30 minutes and only
  the proposing connection can confirm it; confirming checks the balance baseline inside the
  write transaction and rolls back a change to a frozen balance that was not approved; each
  confirmed draft is one undoable batch (an edit or delete is undone from a journal of the
  rows as they were, and only if they have not changed since). A read token cannot see or
  call write tools.
- What the agent itself does with what it reads (sending it to its model provider) is
  outside Fenhao's control: connect only agents you trust with the ledger, and prefer a
  read-only token.
- Every tool call is logged (`agent_calls`: time, connection, tool, outcome; no arguments,
  no amounts).

## Known limitations

- **LAN mode is plain HTTP.** The passcode and the session cookie cross the network
  unencrypted (the cookie can only be `Secure` behind an HTTPS proxy). Use it only on a
  network you trust (home Wi-Fi with WPA2/3), and use an HTTPS proxy or overlay network
  otherwise.
- **The statement password is passed to `pdftotext` on its command line** (`-upw`) when
  importing password-protected broker or card-statement PDFs. Other users on the same machine can see it in
  the process list while the import runs. Poppler offers no password file or stdin option.
- **No encryption at rest.** The SQLite file, backups and statement files are plain files.
  Use full-disk encryption, and be aware that a cloud-synced backup folder stores the
  ledger in the clear.
- **Login throttling is per address and in memory**; it slows guessing, it is not a rate
  limiter, and a restart resets it. Behind a reverse proxy every request comes from the
  proxy's address, so all clients share one counter. The scrypt hash protects the stored
  passcode, not a weak one typed at the login page.
- **Unofficial quote sources** are off unless enabled (`FENHAO_UNOFFICIAL_QUOTES`). When
  enabled they are fetched over HTTPS and parsed as untrusted input, but their responses
  are only as reliable as those sites. See [THIRD_PARTY.md](THIRD_PARTY.md).

## Reporting a vulnerability

Please **don't open a public issue** for a security problem. Use GitHub's private
vulnerability reporting on this repository (Security tab → "Report a vulnerability") and
include steps to reproduce, the affected version or commit, and the impact you expect.
You should get an acknowledgement within a week. This is a volunteer project, so there is
no bug bounty; reporters are credited in the fix unless they prefer not to be.

Only the latest commit on the default branch is supported.
