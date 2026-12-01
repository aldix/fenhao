#!/bin/zsh
#
# Daily backup of a Fenhao instance, meant to be run by launchd (or cron).
#
# Four things, because the ledger alone does not restore a working system:
#
#   1. ledger.sqlite  via `npm run backup` (VACUUM INTO), not a file copy. SQLite
#                     runs in WAL mode; copying it while the server is running can
#                     catch a half-written file whose WAL is left behind -- a backup
#                     that restores to a corrupt database, found out only when needed.
#   2. the git repo   as a bundle (all history and branches, one file). A repo on
#                     the same disk dies with the disk.
#   3. export/        statements and import files under LEDGER_HOME, as export.tar.gz.
#                     Not in version control (private documents), so only this copies them.
#   4. seed/          seed files under LEDGER_HOME (symlinks followed), as seed.tar.gz.
#
# Configuration (environment variables; the defaults are only examples):
#
#   FENHAO_DIR     the checkout that runs the instance  (required)
#   MIRROR_REPO    git repo to mirror                   (default: $FENHAO_DIR; set it to
#                  the development checkout when the instance runs from a deploy clone)
#   LEDGER_HOME    instance state                       (default: $FENHAO_DIR/app/data)
#   BACKUP_DEST    destination, e.g. a synced folder    (required)
#   NODE_BIN       directory holding node and npm       (default: /usr/local/bin)
#   LOG            log file                             (default: ~/Library/Logs/fenhao-backup.log)
#
# Backups are plain, unencrypted SQLite. If BACKUP_DEST is a cloud-synced folder,
# your whole ledger is stored there in the clear.
#
# launchd's PATH is nearly empty, so everything here uses absolute paths.

set -u

: "${FENHAO_DIR:?set FENHAO_DIR to the checkout}"
: "${BACKUP_DEST:?set BACKUP_DEST to the backup destination}"
NODE_BIN="${NODE_BIN:-/usr/local/bin}"
LEDGER_HOME="${LEDGER_HOME:-$FENHAO_DIR/app/data}"
LOG="${LOG:-$HOME/Library/Logs/fenhao-backup.log}"
export LEDGER_HOME BACKUP_DIR="$BACKUP_DEST/ledger"

# npm is a script whose shebang is `#!/usr/bin/env node`, so node must be on PATH
# too, or it exits 127 with `env: node: No such file`.
export PATH="$NODE_BIN:/usr/bin:/bin:/usr/sbin:/sbin"

APP_DIR="$FENHAO_DIR/app"
NPM="$NODE_BIN/npm"
GIT="/usr/bin/git"

stamp() { /bin/date '+%Y-%m-%d %H:%M:%S' }

{
  if [ ! -d "$APP_DIR" ]; then
    echo "$(stamp)  x $APP_DIR not found -- did the checkout move? Update FENHAO_DIR"
    exit 1
  fi
  if [ ! -x "$NPM" ]; then
    echo "$(stamp)  x $NPM not found -- set NODE_BIN (see: which npm)"
    exit 1
  fi
  /bin/mkdir -p "$BACKUP_DEST"
  fail=0

  # ---- 1. ledger ----
  cd "$APP_DIR" || exit 1
  out=$("$NPM" run --silent backup 2>&1)
  if [ $? -eq 0 ]; then
    echo "$(stamp)  ok ledger ${out}"
  else
    echo "$(stamp)  x ledger backup failed"
    echo "$out" | /usr/bin/sed 's/^/            /'
    fail=1
  fi

  # Sections 2-4 each write ONE file, built locally and then copied over. A synced
  # folder (iCloud in particular) evicts and locks files in directory trees: a git
  # mirror there ended up as "not a git repository", and rsync into it failed with
  # "Operation not permitted". A single file per item is copied whole or not at all.
  WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/fenhao-backup.XXXXXX") || exit 1
  trap '/bin/rm -rf "$WORK"' EXIT

  # put <file> <name>: copy a finished file into BACKUP_DEST under its final name.
  put() { /bin/cp -f "$1" "$BACKUP_DEST/$2.partial" && /bin/mv -f "$BACKUP_DEST/$2.partial" "$BACKUP_DEST/$2" }

  # ---- 2. code (git bundle) ----
  # Full history and every branch in one file. Restore: git clone fenhao-code.bundle
  MIRROR_REPO="${MIRROR_REPO:-$FENHAO_DIR}"
  if [ -d "$MIRROR_REPO/.git" ]; then
    out=$("$GIT" -C "$MIRROR_REPO" bundle create "$WORK/code.bundle" --all 2>&1 && put "$WORK/code.bundle" fenhao-code.bundle 2>&1)
    if [ $? -eq 0 ]; then
      n=$("$GIT" -C "$MIRROR_REPO" rev-list --all --count 2>/dev/null || echo '?')
      echo "$(stamp)  ok code ${n} commits"
    else
      echo "$(stamp)  x code bundle failed"
      echo "$out" | /usr/bin/sed 's/^/            /'
      fail=1
    fi
  fi

  # ---- 3./4. export/ and seed/ ----
  # Statements and import files, and seed files (-h follows a symlinked seed/).
  # Not in version control (private documents), so only this copies them.
  for dir in export seed; do
    [ -d "$LEDGER_HOME/$dir" ] || continue
    out=$(/usr/bin/tar -czhf "$WORK/$dir.tar.gz" -C "$LEDGER_HOME" "$dir" 2>&1 && put "$WORK/$dir.tar.gz" "$dir.tar.gz" 2>&1)
    if [ $? -eq 0 ]; then
      echo "$(stamp)  ok $dir/ ($(/usr/bin/du -h "$WORK/$dir.tar.gz" | /usr/bin/cut -f1 | /usr/bin/tr -d ' '))"
    else
      echo "$(stamp)  x $dir/ archive failed"
      echo "$out" | /usr/bin/sed 's/^/            /'
      fail=1
    fi
  done

  # A cloud file provider that has just received a batch of files sometimes fails
  # a du over the whole folder; retry once before giving up on the total.
  total=$(/usr/bin/du -sh "$BACKUP_DEST" 2>/dev/null | /usr/bin/cut -f1 | /usr/bin/tr -d ' ')
  if [ -z "$total" ]; then
    /bin/sleep 2
    total=$(/usr/bin/du -sh "$BACKUP_DEST" 2>/dev/null | /usr/bin/cut -f1 | /usr/bin/tr -d ' ')
  fi
  echo "$(stamp)  total ${total:-(unknown; the folder may still be syncing)}"
  exit $fail
} >> "$LOG" 2>&1
