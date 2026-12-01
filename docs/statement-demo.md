# Statement reconciliation rehearsal

All data is invented. The household reuses `src/demo.ts`, pinned to 2026-11-06
with its default seed. The three-line statement reuses the SinoPac text renderer
in `scripts/statement-fixtures.ts`; no real statement or ledger is read.

## Prepare locally

From `app/`, run `npm run demo:statement`. It always creates a fresh
`fenhao-story-*` directory in the system temporary directory, ignoring inherited
`LEDGER_HOME`, `LEDGER_DB` and `BACKUP_DIR`. It prints the directory and statement
path; `story.json` records the fixed date and account ID. It never overwrites an
existing directory, starts a server, or publishes anything.

Use the printed path:

```sh
STORY_HOME='/paste/the/printed/fenhao-story-directory'
env -u LEDGER_DB -u BACKUP_DIR -u LEDGER_PASSCODE \
  LEDGER_HOME="$STORY_HOME" FENHAO_OFFLINE=1 HOST=127.0.0.1 PORT=4400 npm start
```

Open `http://127.0.0.1:4400/import/statement`. Upload `demo-statement.txt` from
that directory and choose **Demo Story Card**. This is plain extracted text;
no PDF password or Poppler installation is needed. Card suffix 0099 is invented.
Household dates are fixed; unrelated dashboard age/staleness labels still use
the actual clock. Keep the recording on the statement flow.

## One story, about sixty seconds

A shot-by-shot draft for recording it is in [statement-video-storyboard.md](statement-video-storyboard.md).

| Beat | Action | Expected result |
|---|---|---|
| Discover | Upload and select Demo Story Card | Three lines: two matched, one missing |
| Compare | Show the closing-date panel | Statement debt 1,829; recorded debt 1,730; difference 99 TWD |
| Preview | Inspect the checked EXAMPLE VENDING proposal | One expense of 99 dated 2026-10-07; projected difference zero; nothing written yet |
| Confirm | Pick 飲食:食材 from the line's 分類 suggestions (as the two recorded purchases), then submit the selected addition | One new entry; three matched lines; difference zero |
| Verify | Show zero difference; optionally save the offered balance assertion | Closing date 2026-10-12, ledger sign -1,829; saved assertion passes |
| Undo | Press 「撤銷這一批」 in the success banner (or 「撤銷」 on the batch in the import history) | Imported 99 expense removed; original two entries remain; difference returns to 99 |

The existing preview is the review screen. The statement has no previous balance,
payment or instalments, so this story demonstrates one missing purchase without
hiding other differences. Complex parser/matcher fixtures remain in the suite.

A saved balance assertion is separate from the import. Undo keeps that statement
evidence, so the assertion correctly fails afterward. For the short video, show
zero difference without saving an assertion. For an audit-focused rehearsal, save
it, show the failure after undo, then explicitly delete the synthetic assertion
before replaying. To delete it, open **More → Ledger health** (`/health#assertions`),
find Demo Story Card's 2026-10-12 assertion and use its delete (×) action. The account
detail page's balance-assertion panel provides the same delete action. Deleting an
assertion removes that check only, not transactions or import history.

Import batch audit records remain after undo: the batch is marked undone and remains
visible in import history. The automated test explicitly removes its own test-only
batch rows at teardown; that cleanup is not product undo behavior. The two original
story purchases are categorized, and generation checks health at the pinned household
date. Current-day staleness warnings can still appear when viewed later.

## Reset and cleanup

For another take, upload the same file after undo, or stop the server with Ctrl-C
and run `npm run demo:statement` again. Each new directory has the same accounting
story. Repeated confirmation must not duplicate an already matched purchase.

After stopping the server, remove only the generated temporary directory:

```sh
python3 - "$STORY_HOME" <<'PY'
import json, pathlib, shutil, sys, tempfile
p = pathlib.Path(sys.argv[1]).resolve()
if p.parent != pathlib.Path(tempfile.gettempdir()).resolve():
    raise ValueError('Not a system-temporary story directory')
if not p.name.startswith('fenhao-story-'):
    raise ValueError('Unexpected directory name')
if json.loads((p / 'story.json').read_text())['synthetic'] is not True:
    raise ValueError('Missing synthetic story marker')
shutil.rmtree(p)
PY
```

`npm test` rehearses upload, matching, preview without accounting writes,
confirmation, repeated confirmation, passing assertion, undo, and explicit assertion
deletion through real local web endpoints. Accounting data returns to its pre-import
state, excluding retained batch audit records. Video/GIF and official screenshots
are deferred; nothing is uploaded or deployed.
