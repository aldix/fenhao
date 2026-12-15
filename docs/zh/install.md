# 快速開始

[← 回首頁](../../README.md)

需要 Node.js 20 以上與 npm。完整 `npm test` 測試、靜態展示匯出及 AceMoney 匯入需要 Python 3。選配：Poppler 的 `pdftotext`（匯入券商 PDF）。以下都從下載或 clone 下來的儲存庫資料夾開始。

**先試試看（macOS、Linux、Windows 都一樣）：**

```bash
cd app
npm ci
npm run try
```

第一次會在系統暫存資料夾的 `fenhao-try` 裡建一本虛構示範帳本，之後再執行就沿用同一本；伺服器離線啟動，網址和帳本位置會印出來（預設 http://localhost:4321，被占用時改用空的連接埠）。它不會碰 `app/data/`，也不理會你設的 `LEDGER_HOME`／`LEDGER_DB`。按 Ctrl+C 關掉；想要一本新的，刪掉那個資料夾再執行一次。

介面預設是繁體中文。要英文就執行 `npm run try -- --locale en`，之後直接 `npm run try` 也會維持英文；`npm run try -- --locale zh-TW` 換回中文。

**建立自己的帳本**（沒有設定 `LEDGER_HOME` 時存在 `app/data/`）：

```bash
npm run init
npm start
```

想自己指定示範帳本放哪裡（macOS、Linux 的寫法）：

```bash
LEDGER_HOME=/tmp/fenhao-demo npm run demo
LEDGER_HOME=/tmp/fenhao-demo FENHAO_OFFLINE=1 npm start
# 打開 http://localhost:4321
```

接著在網頁上新增帳戶、記帳。帳整理到你信得過的狀態時跑一次 `npm run baseline`，之後每次升級跑 `npm run verify`。

## 用 Docker

在儲存庫的資料夾裡：

```bash
docker compose up -d                 # 建置映像檔；第一次啟動時建立空白帳本
docker compose logs fenhao           # 第一次啟動時自動產生的通行碼會印在這裡
# 打開 http://localhost:4321
```

想先看示範帳本：`DEMO=1 docker compose -p fenhao-demo up -d`（使用自己的 volume，預設離線）。帳本存在名為 `fenhao-data` 的 volume，掛在 `/data`（也就是 `LEDGER_HOME`）。其他指令在容器裡跑，例如 `docker compose exec fenhao npm run verify`、`docker compose exec fenhao npm run backup`。

在容器裡伺服器必須綁 `0.0.0.0` 才連得到，而分毫沒有通行碼就不會這樣做，所以第一次啟動時會自動產生一組並在記錄裡印出一次；伺服器只保留它的 scrypt 雜湊（`/data/.passcode`）。要自己指定就設
`LEDGER_PASSCODE`，或執行 `docker compose exec -it fenhao npm run passcode` 後重新啟動。`compose.yaml` 只把埠號開在主機的本機位址上。要讓其他裝置連，把埠號改成 `4321:4321`，並把你會在瀏覽器輸入的名稱列進
`FENHAO_ALLOWED_HOSTS`（例如 `FENHAO_ALLOWED_HOSTS=192.168.1.20,nas.local`），其他 Host 一律回 421。映像檔內含 `pdftotext`，但沒有 Python：AceMoney 轉檔請在主機上跑，再把結果複製進 volume。
