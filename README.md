# 分毫 Fenhao

**存款、股票、基金、房子和房貸放在同一本帳：一眼看到你擁有多少、欠多少，每個月的收入花掉多少、又剩下多少。**

**[逛逛一個虛構家庭的總覽（免安裝）](https://aldix.github.io/fenhao-demo/index.html)** · [English](README.en.md)

[![總覽：淨資產、淨值走勢與資產配置。點圖可看唯讀展示。](docs/screenshots/dashboard.png)](https://aldix.github.io/fenhao-demo/index.html)

> 截圖與展示頁都是內建的虛構示範帳本，不是真人的資料。

- **月底丟進帳單，漏記的自己跳出來**：台灣七家信用卡，確認後一次補齊，可撤銷。[看它找出漏記的 99 元](https://aldix.github.io/fenhao-demo/statement-demo.html)
- **什麼都算得清楚**：股票、基金、債券、結構型商品、保單、勞退，配息歸回持股。
- **數字可以驗證**：缺價會標出來、不當 0；先存一份基準，升級後跑一次檢查，就知道基準日那天每個帳戶的餘額有沒有變。
- **讓你的 AI 唯讀查帳**：帳本存在自己電腦；用雲端 AI 時，它查到的數字會送到那家服務。

## 一分鐘試用

需要 Node.js 20 以上與 npm，macOS、Linux、Windows 都一樣：

```bash
git clone https://github.com/aldix/fenhao.git
cd fenhao/app
npm ci
npm run try
```

它會在系統暫存資料夾建一本虛構示範帳本、離線啟動，並印出網址（預設 http://localhost:4321）。按 Ctrl+C 關掉。要記自己的帳，或想用 Docker，見[安裝與開始記帳](docs/zh/install.md)。

## 它不是什麼

- **不是預算 app**：沒有信封預算，也沒有花費目標。
- **不連銀行**：不會自動抓帳，交易由你記下或匯入檔案。

## 文件

- [功能細節](docs/zh/features.md)：完整功能、截圖，以及為什麼數字可以信
- [安裝與開始記帳](docs/zh/install.md)：建立自己的帳本、Docker
- [信用卡對帳](docs/zh/card-statements.md)：支援的發卡銀行、對帳與撤銷
- [匯入資料](docs/zh/import.md)：CSV、GnuCash、Quicken、AceMoney、券商 PDF
- [AI 讀帳本](docs/zh/ai.md)：能問什麼、哪些數字會送出去
- [設定](docs/zh/config.md) · [資料來源](docs/zh/data-sources.md) · [安全性](docs/zh/security.md)
- [和其他專案比較](docs/zh/comparison.md) · [關於分毫](docs/zh/about.md)：適合誰、試用回饋、規劃中
- 參與開發：[CONTRIBUTING.md](CONTRIBUTING.md)、[app/README.md](app/README.md)（英文）

## 免責聲明、商標與授權

分毫是個人記帳工具，**不提供任何財務、投資、稅務或法律建議**；計算結果可能不完整、延遲或錯誤，重要的決定請對照對帳單並諮詢專業人士。軟體依「現狀」提供，不附任何保證。

AceMoney 等名稱為各自所有者的商標，僅用於說明相容性；分毫與其開發商沒有任何關係，也未獲其背書或贊助。

採用 [AGPL-3.0-only](LICENSE) 授權：可自由使用、修改、自架；散佈修改版或架成網路服務給別人用，須以相同授權公開原始碼。[完整說明](docs/zh/about.md#免責聲明)
