# Configuration

[← Back to the README](../README.en.md)

All settings are environment variables. Everything Fenhao stores lives in one directory,
`LEDGER_HOME`.

| Variable | Default | Meaning |
|---|---|---|
| `LEDGER_HOME` | `app/data/` | Directory for all instance state: `ledger.sqlite`, `.passcode` (a scrypt hash), `.session-secret`, `access.log`, `export/` (statements, imports), `backups/`, `seed/*.json` |
| `LEDGER_DB` | `$LEDGER_HOME/ledger.sqlite` | Use a different database file |
| `PORT` | `4321` | Web server port |
| `HOST` | `127.0.0.1` | Bind address. Anything other than loopback **requires a passcode** |
| `LEDGER_PASSCODE` | `$LEDGER_HOME/.passcode` | Passcode for the web UI. Once set, required from every client, localhost included. The file holds a scrypt hash: set it with `npm run passcode` (8 characters or more); a plain passcode written there by hand is hashed on the next start |
| `FENHAO_TRUST_PROXY` | unset | `1` when an HTTPS reverse proxy sits in front: its `X-Forwarded-Proto: https` then marks the session cookie `Secure` |
| `FENHAO_ALLOWED_HOSTS` | (none) | Extra Host names to accept, comma-separated; `.example.org` matches subdomains, `*` disables the check (only behind a proxy that checks Host) |
| `FENHAO_OFFLINE` | unset | `1` makes every network request fail fast; refresh becomes a no-op |
| `FENHAO_UNOFFICIAL_QUOTES` | (none) | Unofficial quote sources to enable, comma-separated: `yahoo`, `ft`, `public`, `bluegamma`, or `all`. See [Data sources](data-sources.md) |
| `BACKUP_DIR` | `$LEDGER_HOME/backups` | Where `npm run backup` writes snapshots (30 kept) |
| `TZ` | the machine's own (`compose.yaml`: `Asia/Taipei`) | Time zone whose date is "today": which entries already count, and the date a form proposes |
| `DEMO_TODAY` | today | `YYYY-MM-DD` end date for `npm run demo` (same date, same data) |
| `ACEMONEY_CURRENCIES` | macOS Wine install path | Path to AceMoney's `currencies.dat`, for the import tools |

The macOS backup script in `contrib/macos/` has its own variables, documented in its header.
