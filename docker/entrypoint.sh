#!/bin/sh
# Container entrypoint.
#
#   serve (default)   first start: create the ledger (`init`, or the synthetic
#                     demo ledger with DEMO=1), make sure there is a passcode,
#                     then run the web server.
#   anything else     run it as given, e.g.
#                       docker compose run --rm fenhao npm run verify
#                       docker compose exec fenhao npm run backup
set -eu

cd /app
LEDGER_HOME="${LEDGER_HOME:-/data}"
export LEDGER_HOME
TSX=/app/node_modules/.bin/tsx

if [ "${1:-serve}" != "serve" ]; then
  exec "$@"
fi

mkdir -p "$LEDGER_HOME"
db="${LEDGER_DB:-$LEDGER_HOME/ledger.sqlite}"
demo="${DEMO:-0}"

if [ "$demo" = "1" ]; then
  # The demo securities have no quote symbols; stay offline unless told otherwise.
  FENHAO_OFFLINE="${FENHAO_OFFLINE:-1}"
  export FENHAO_OFFLINE
fi

if [ ! -f "$db" ]; then
  if [ "$demo" = "1" ]; then
    echo "fenhao: no ledger at $db; building the synthetic demo ledger (DEMO=1)"
    "$TSX" src/cli.ts demo
    "$TSX" src/cli.ts baseline >/dev/null
  else
    echo "fenhao: no ledger at $db; creating an empty one"
    "$TSX" src/cli.ts init
  fi
elif [ "$demo" = "1" ]; then
  echo "fenhao: DEMO=1 ignored, $db already exists"
fi

# Inside a container the server has to listen on 0.0.0.0 to be reachable through
# a published port, and the server refuses to do that without a passcode. So
# make one on first start rather than fail: random, shown once here. The server
# replaces the file with a scrypt hash when it starts, so this log line is the
# only place it is ever readable. Set LEDGER_PASSCODE, or run
# `npm run passcode` in the container, to choose your own.
pc_file="$LEDGER_HOME/.passcode"
if [ -z "${LEDGER_PASSCODE:-}" ] && [ ! -s "$pc_file" ]; then
  case "${HOST:-0.0.0.0}" in
    127.0.0.1|localhost|::1) ;;
    *)
      (umask 077 && node -e "process.stdout.write(require('crypto').randomBytes(12).toString('base64url') + '\n')" > "$pc_file")
      echo "fenhao: generated a passcode for the web UI: $(head -n 1 "$pc_file")"
      echo "fenhao: it is stored only as a hash ($pc_file); to choose another one:"
      echo "        docker compose exec -it fenhao npm run passcode && docker compose restart fenhao"
      ;;
  esac
fi

exec "$TSX" src/web/server.ts
