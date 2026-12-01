# Statement reconciliation video: storyboard draft

A draft for a 50–65 second introduction video, built only on the synthetic story in
[statement-demo.md](statement-demo.md). Every shot below was walked in a browser at
1280 px on the local, offline app; the times are targets, not measurements of a
recording. Nothing here has been recorded or published.

## The one thing the viewer should take away

When a card statement and the ledger disagree, Fenhao shows exactly which line
explains the difference, lets you check the fix before anything is written, and
lets you take the fix back without touching the entries that were already there.

Avoid claims the video does not show: not "every account is always right", not
comparisons with other products. The test suite's balance baseline is a code
regression check, not reconciliation with a bank; do not present it as such.

## Before recording

1. From `app/`, run `npm run demo:statement`. Note the printed directory.
2. Start the app exactly as in statement-demo.md, with `FENHAO_OFFLINE=1`,
   `HOST=127.0.0.1` and `PORT=4400`, and the printed directory as `LEDGER_HOME`.
3. Browser window 1280 px wide (about 900 px tall), zoom 100%, no other tabs or
   extensions in view. Pick the light or dark theme (the ◐ button) before the first take.
4. Open `http://127.0.0.1:4400/import/statement`. The page shows 「讀取帳單」 with an
   empty file field.
5. Optional, to keep a long temporary path out of the file dialog: copy
   `demo-statement.txt` somewhere short beforehand, and delete that copy afterwards.
   Otherwise cut the file dialog in editing (see below).

Every take that must match the shots below starts from a fresh synthetic ledger:
stop the server, remove the old directory as statement-demo.md describes, run
`npm run demo:statement` again and start the server on the new directory. Never edit
the database by hand.

Re-uploading into the same ledger after an undo is possible for practice, but it is not
the same picture: the accounting is back (two matched, 99 missing), while the import
history keeps every earlier batch, marked 「已撤銷」, and the next batch number goes up
(第 2 批, 第 3 批, …). The undo itself puts the card mapping back as it was before the
batch, so on this story no mapping is left saved. What the mapping shows then depends on
the page: a fresh upload from `/import/statement` guesses again (「推測：2/3 筆對上」),
while the result page reached through the old return link still carries the card choice
in its address and shows 「指定」.

## Shots

UI text is the default Traditional Chinese. Narration and the bilingual captions are in
「Voice-over and captions」 below, on the same time codes.

| Time | Screen | Action | Visible result |
|---|---|---|---|
| 0:00–0:05 | `/import/statement`, top | none | 「匯入信用卡帳單」 and the upload form |
| 0:05–0:11 | upload form | choose `demo-statement.txt`, press 「讀取並對帳」 | statement page 「永豐銀行 帳單 2026-10-12」; 「✓ 明細合計 = 本期應繳 − 上期應繳」 1,829 |
| 0:11–0:19 | 「卡片對應的帳戶」 and 「帳單有、帳本沒有：1 筆」 | hold; pointer on the 2026-10-07 row | card 0099 guessed as Demo Story Card (「推測：2/3 筆對上」); the missing line: 2026-10-07, EXAMPLE VENDING, 99, ticked, 「記成 支出 99」, and an empty 分類 field showing 「（未分類）」 |
| 0:19–0:27 | scroll to 「結帳日餘額」 | hold | 帳單應有 -1,829; 帳上 -1,730; 差額 **99** (red); 新增勾選的之後 **0**; 「差額 99 = 帳單有帳本沒有 99 − 帳本有帳單沒有 0：完全由上面的清單解釋」 |
| 0:27–0:31 | scroll to 「已對上：2 筆」 | hold | Corner Market 1,250 and EXAMPLE BOOKS 480, both 對上 |
| 0:31–0:38 | scroll back to the missing line | click its 分類 field, type 食材 and pick 「飲食:食材」 from the suggestions (the category of the two recorded purchases), then press 「新增勾選的明細」 | 分類 shows 飲食:食材; (page reloads) |
| 0:38–0:46 | result page | scroll from the top banner to 「結帳日餘額」 and 「已對上：3 筆」 | 「已新增 1 筆（第 1 批）」; 差額 **0**; three matched lines, EXAMPLE VENDING now 對上 |
| 0:46–0:54 | result page, top | scroll back to the banner; press 「撤銷這一批」; accept the dialog 「撤銷第 1 批，刪除它新增的 1 筆？」 | (page reloads) |
| 0:54–1:04 | result page | scroll from the banner to 「結帳日餘額」 and 「已對上：2 筆」 | 「已撤銷第 1 批，刪除 1 筆。」; 差額 back to **99**; Corner Market and EXAMPLE BOOKS still 對上; batch 1 marked 「已撤銷」 |

Total about 64 seconds. The four points the video must make are in the shots at
0:11 (which line is missing), 0:19 and 0:31 (the fix can be checked before it is
written), 0:38 (99 becomes 0) and 0:54 (the undo restores 99 and keeps the originals).
That is the whole claim: on this statement the gap goes 99 → 0 → 99, and the two
entries that were already recorded stay. The batch numbers and the import history in
these shots hold only on a fresh ledger (see Before recording).

## Voice-over and captions

The owner approved a Traditional Chinese voice-over and bilingual captions, Chinese and
English (2026-11-14). The Chinese caption is the narration word for word, so what is heard
and what is read never disagree; the English caption carries the same meaning. Each
narration line is sized to its shot at about four characters a second, so it never runs
ahead of the picture. Say amounts as they appear on screen.

| Time | Narration = Chinese caption | English caption |
|---|---|---|
| 0:00–0:05 | 信用卡帳單來了。帳上記的，跟帳單對得起來嗎？ | The card statement is here. Does the ledger agree with it? |
| 0:05–0:11 | 上傳帳單，分毫先檢查明細加起來等不等於帳單總額。 | Upload it. Fenhao first checks that its lines add up to the statement total. |
| 0:11–0:19 | 有一筆帳單上有、帳上沒有：十月七號，販賣機，99 元。 | One line is on the statement but not in the ledger: 7 October, a vending machine, 99. |
| 0:19–0:27 | 差額 99，剛好就是這一筆。到這裡，什麼都還沒寫進帳本。 | The difference is 99: exactly that line. Nothing has been written to the ledger yet. |
| 0:27–0:31 | 另外兩筆已經記過了，不會重複新增。 | The other two are already recorded, so they are not added again. |
| 0:31–0:38 | 分類選食材，跟另外兩筆一樣，確認之後再新增。 | File it under groceries, like the other two, then add it. |
| 0:38–0:46 | 差額變成 0。 | The difference is now 0. |
| 0:46–0:54 | 改變主意了？整批撤銷，撤銷前會再問一次。 | Changed your mind? Undo the whole batch; it asks first. |
| 0:54–1:04 | 只拿掉剛剛新增的那一筆。原本的兩筆還在，差額又回到 99。 | Only the entry just added is removed. The original two stay, and the difference is 99 again. |

Caption layout: Chinese on the top line, English below, both on screen for the whole
line. Split each row at its punctuation into consecutive captions so that each fits one
line per language, about 16 Chinese characters and about 42 English characters; most rows
become two captions, and the two languages always split at the same point. Keep captions clear of the 差額 figures and the dialog;
place them at the bottom unless that covers the 結帳日餘額 tiles, then at the top.

Recording notes: record the narration after the picture is cut, and fit pauses to the
holds rather than speeding up speech. Keep the 0:38 line short: the 0 on screen is the
point. Do not add claims beyond 「The one thing the viewer should take away」 above.

## What may be shortened, and what may not

May be cut or sped up:
- The operating-system file dialog (0:05–0:11): cut straight from the click to the loaded statement.
- Page reloads after 「讀取並對帳」, 「新增勾選的明細」 and 「撤銷這一批」.
- Scroll travel between sections; a jump cut to the section is fine.
- The 「已對上：2 筆」 hold at 0:27 can shrink to two seconds.

Must stay on screen long enough to read:
- The missing line with its date and amount, and the ticked box, before the add.
- 差額 99 next to 新增勾選的之後 0 before the add: this is the review step.
- 差額 0 after the add.
- The undo confirmation dialog: the undo is deliberate, and the dialog says what it removes.
- 差額 99 and the two original matched lines after the undo.

## README GIF candidates

1. **0:19–0:46, the gap closing** (about 8 s after speeding up scrolls): 差額 99 with
   新增勾選的之後 0, the add, then 差額 0 and three matched lines. Single page, no dialog,
   readable without captions, and it is the core value.
2. **0:46–1:04, the undo** (about 6 s): useful second GIF for "nothing is final", but
   it needs the dialog, so it reads less well without captions.

## Known recording limits

- **Desktop only.** At 375 px the missing line's amount and 記成 columns sit inside a
  horizontally scrolled table: reachable by swiping (a fade marks the edge) but not
  visible without it. There is no page-level horizontal overflow. The 「撤銷這一批」
  button in the success banner is in plain view at 375 px; only the history row's small
  「撤銷」 needs the table swiped.
- 「帳單匯入紀錄」 shows the batch time in UTC (for example 09:45 for 17:45 in Taipei),
  under the column 「時間（UTC）」, so it reads as intended rather than as a wrong clock.
  It is visible only if the 0:54 shot scrolls down to the history.
- Header details depend on the day of recording: the 「週期」 badge (bills due) and
  「尚未更新過報價」. Stay on the statement page; other pages show staleness warnings
  because the household data is pinned to 2026-11-06.
- The browser Back button after the add shows the cached pre-add page; pressing
  「新增勾選的明細」 there is refused (「「EXAMPLE VENDING」已經在帳上（對上），這次沒有再新增」) and nothing is
  duplicated. Do not use Back during a take.
- The 分類 field of the missing line starts empty (「（未分類）」) in the 0:11 shot. It is a
  text field with suggestions: at 0:31 type 食材 and pick 「飲食:食材」 from the suggestions,
  so the saved name is exact and every take matches. The test
  suite and the static export file the added entry the same way, and ledger health stays
  green.

## The static demo is not the video

The static export (`npm run demo:static`, [static-demo.md](static-demo.md)) has the
three snapshots 「1. 漏記一筆」, 「2. 補記後對上」 and 「3. 撤銷」, each
labelled with what it shows. They are saved
pages: nothing can be uploaded, added or undone there, and they must not be presented
as the interaction. Use the local interactive app for the video; the snapshots can
illustrate a README or a page that links to the video.

## Open decisions for the owner

- The narrator (voice-over in Traditional Chinese and Chinese + English captions are decided).
- Whether to show the balance-assertion side branch. It is not in this cut: saving
  the offered assertion, undoing, and seeing it fail is accurate but needs its own
  explanation (the assertion is kept after undo by design and is deleted separately
  from 帳本健康度).
- Whether to address the remaining recording limit above before recording (mobile
  tables); see `.agent/HANDOVER.md`.
