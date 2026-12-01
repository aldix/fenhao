# macOS launchd templates

Optional. Two templates for running Fenhao unattended on a Mac:

| File | What it does |
|---|---|
| `fenhao.server.plist` | launchd agent that starts the web server at login and restarts it if it exits |
| `backup-daily.sh` | daily backup: `npm run backup` snapshot, a git mirror of the checkout, and `export/` |

## Server agent

Replace the placeholders and install:

| Placeholder | Example |
|---|---|
| `__FENHAO_DIR__` | the checkout, e.g. `$HOME/code/fenhao` |
| `__LEDGER_HOME__` | instance state, e.g. `$HOME/fenhao-data` |
| `__NODE_BIN__` | directory of `node` and `npm` (`dirname $(which node)`) |
| `__LOG_DIR__` | e.g. `$HOME/Library/Logs` |

```sh
sed -e "s#__FENHAO_DIR__#$HOME/code/fenhao#g" \
    -e "s#__LEDGER_HOME__#$HOME/fenhao-data#g" \
    -e "s#__NODE_BIN__#$(dirname $(which node))#g" \
    -e "s#__LOG_DIR__#$HOME/Library/Logs#g" \
    contrib/macos/fenhao.server.plist > ~/Library/LaunchAgents/fenhao.server.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/fenhao.server.plist
```

To serve on the LAN, add `HOST` = `0.0.0.0` (and set a passcode first; the server
refuses to bind to the network without one) and, if you use a name other than the
machine's own, `FENHAO_ALLOWED_HOSTS` under `EnvironmentVariables`.

## Daily backup

`backup-daily.sh` is configured by environment variables (`FENHAO_DIR`,
`BACKUP_DEST`, optionally `LEDGER_HOME`, `NODE_BIN`, `LOG`); see its header.
Run it from a second launchd agent with `StartCalendarInterval`, or from cron.
Backups are unencrypted SQLite: if `BACKUP_DEST` is a cloud-synced folder, the
ledger is stored there in the clear.

Each run writes single files, which survive cloud-synced folders far better than
directory trees: `ledger/ledger-<time>.sqlite.gz` (30 kept), `fenhao-code.bundle`
(restore with `git clone fenhao-code.bundle`), `export.tar.gz` and `seed.tar.gz`
(`tar -xzf`). The ledger is opened read-only; a backup never migrates it.

## Running your instance from a deploy clone

If you also develop Fenhao, don't run your own ledger from the checkout you edit:
a restart (or the backup job) would pick up half-finished code. Clone it once
(`git clone ~/code/fenhao ~/fenhao-live`, `npm ci` in `app/`), point the plists'
`__FENHAO_DIR__` at the clone, set `MIRROR_REPO` to the development checkout for
the code bundle, and deploy deliberately:
`git -C ~/fenhao-live pull --ff-only && (cd ~/fenhao-live/app && npm ci && npm test)`,
then restart the server agent.
