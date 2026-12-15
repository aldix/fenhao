# Quick start

[← Back to the README](../README.en.md)

Requirements: Node.js 20 or newer and npm. Python 3 is required for the full
`npm test` suite and static demo export (and for AceMoney import). Optional:
`pdftotext` from Poppler (broker PDF import).

**Try it first (the same on macOS, Linux and Windows):**

```bash
git clone <this repository> fenhao
cd fenhao/app
npm ci
npm run try -- --locale en
```

The first run defaults to Traditional Chinese; `--locale en` makes it English, and later runs
remember the language, so plain `npm run try` stays in English. `npm run try -- --locale zh-TW`
switches back.

The first run builds a synthetic demo ledger in a `fenhao-try` folder inside the system's
temporary directory; later runs reuse it. The server starts offline and prints its address
and the ledger's location (http://localhost:4321 by default, a free port if that one is
taken). It never touches `app/data/` and ignores any `LEDGER_HOME` / `LEDGER_DB` you have
set. Press Ctrl+C to stop it; for a fresh demo, delete that folder and run it again.

**Start your own, empty ledger** (stored in `app/data/` unless `LEDGER_HOME` says otherwise):

```bash
npm run init
npm start
```

To put the demo ledger where you choose (macOS / Linux shell syntax):

```bash
LEDGER_HOME=/tmp/fenhao-demo npm run demo
LEDGER_HOME=/tmp/fenhao-demo FENHAO_OFFLINE=1 npm start
# open http://localhost:4321
```

Then add accounts and transactions in the UI (記一筆 = new entry). Run `npm run baseline`
whenever your history is in a state you trust, and `npm run verify` after upgrades.

## With Docker

```bash
git clone <this repository> fenhao && cd fenhao
docker compose up -d                 # builds the image; an empty ledger on first start
docker compose logs fenhao           # shows the passcode generated on first start (once)
# open http://localhost:4321
```

Try the demo ledger instead: `DEMO=1 docker compose -p fenhao-demo up -d` (its own volume;
offline by default). The ledger lives in the named volume `fenhao-data`, mounted at `/data`
(`LEDGER_HOME`). Run other commands in the container, e.g.
`docker compose exec fenhao npm run verify` or `docker compose exec fenhao npm run backup`.

Inside a container the server has to listen on `0.0.0.0`, and Fenhao never does that without
a passcode, so the entrypoint generates one on first start and prints it once; the server
keeps only its scrypt hash in `/data/.passcode`. Set `LEDGER_PASSCODE` to choose your own, or
run `docker compose exec -it fenhao npm run passcode` and restart. `compose.yaml` publishes the port on the host's
loopback only. To open it from another device, publish `4321:4321` and list the names you
will type in the browser in `FENHAO_ALLOWED_HOSTS` (for example
`FENHAO_ALLOWED_HOSTS=192.168.1.20,nas.local`); any other Host header gets 421. The image
includes `pdftotext`; it does not include Python, so run the AceMoney converter on the host
and copy its output into the volume.
