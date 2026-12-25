# 設定

[← 回首頁](../../README.md)

所有設定都是環境變數。分毫存的所有東西都在同一個資料夾 `LEDGER_HOME` 裡。

| 變數 | 預設 | 說明 |
|---|---|---|
| `LEDGER_HOME` | `app/data/` | 所有資料的資料夾：`ledger.sqlite`、`.passcode`（scrypt 雜湊）、`.session-secret`、`access.log`、`export/`（對帳單、匯入檔）、`backups/`、`seed/*.json` |
| `LEDGER_DB` | `$LEDGER_HOME/ledger.sqlite` | 改用別的資料庫檔 |
| `PORT` | `4321` | 網頁伺服器埠號 |
| `HOST` | `127.0.0.1` | 綁定位址；只要不是本機位址就**一定要設通行碼** |
| `LEDGER_PASSCODE` | `$LEDGER_HOME/.passcode` | 網頁通行碼。設了之後每個連線都要輸入，本機也一樣。檔案裡只存 scrypt 雜湊：用 `npm run passcode` 設定（至少 8 個字）；手寫進去的明碼會在下次啟動時換成雜湊 |
| `FENHAO_TRUST_PROXY` | 未設定 | 前面有 HTTPS 反向代理時設 `1`：它送來的 `X-Forwarded-Proto: https` 會讓登入 cookie 加上 `Secure` |
| `FENHAO_ALLOWED_HOSTS` | （無） | 額外允許的主機名稱，以逗號分隔；`.example.org` 涵蓋子網域，`*` 關閉檢查（只在會自己檢查 Host 的反向代理後面使用） |
| `FENHAO_OFFLINE` | 未設定 | 設成 `1` 時所有網路請求立即失敗，更新報價不做任何事 |
| `FENHAO_UNOFFICIAL_QUOTES` | （無） | 要啟用的非官方報價來源，以逗號分隔：`yahoo`、`ft`、`public`、`bluegamma`，或 `all`。見[資料來源](data-sources.md) |
| `BACKUP_DIR` | `$LEDGER_HOME/backups` | `npm run backup` 的快照位置（保留 30 份） |
| `TZ` | 這台機器的時區（`compose.yaml` 設為 `Asia/Taipei`） | 「今天」以哪個時區的日期為準：哪些分錄已經計入、表單預填哪一天 |
| `DEMO_TODAY` | 今天 | `npm run demo` 的結束日期 `YYYY-MM-DD`（同一天產生同一份資料） |
| `ACEMONEY_CURRENCIES` | macOS Wine 安裝路徑 | AceMoney 的 `currencies.dat` 路徑，匯入工具使用 |
