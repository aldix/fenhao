# 分毫 Fenhao

**股票、基金、債券、FCN、保單和房貸放進同一本帳，看清楚你有多少、每月剩多少，還能讓你的 AI 照真實數字回答。**

**[逛逛一個虛構家庭的總覽（免安裝）](https://aldix.github.io/fenhao-demo/index.html)** · [English](README.en.md)

<a href="https://aldix.github.io/fenhao-demo/index.html"><img src="docs/screenshots/dashboard.png" width="49%" alt="總覽：淨資產、淨值走勢與資產配置。點圖可看唯讀展示。"></a>
<a href="https://aldix.github.io/fenhao-demo/spending.html"><img src="docs/screenshots/spending.png" width="49%" alt="收支分析：全年收入、支出、結餘，房貸還本另列，以及逐月走勢。點圖可看唯讀展示。"></a>

> 截圖與展示頁都是內建的虛構示範帳本，不是真人的資料。

- **讓 AI 照你的帳本回答**：問 Claude 或 Cursor「這個月多的錢該加碼還是留現金」，它看的是你真實的持股、配置、FCN 風險和現金流，不是通用建議。預設唯讀，數字都能回帳本核對。[看 AI 能查什麼](docs/zh/ai.md)

  <a href="docs/zh/ai.md"><img src="docs/screenshots/ai.png" width="70%" alt="Claude 依分毫 MCP 輸出撰寫的回答範例（虛構示範帳本）：回答「我的結構型商品哪檔風險最高？」。點圖看 AI 能查什麼。"></a>

- **每個月賺多少、花多少、剩多少**：逐月的收入與支出走勢、全年結餘一眼看到，單月剩多少看報表頁；房貸還本另外列，不算成支出。[看收支分析](https://aldix.github.io/fenhao-demo/spending.html)
- **下個月哪個帳戶會不夠扣**：照已排定的收支往後推 30 天，提早告訴你哪天會變負、要補多少。[看已排定的收支](https://aldix.github.io/fenhao-demo/recurring.html)
- **淨資產怎麼變**：每月淨值曲線，每個月底都用當時的價格和匯率。[看淨值曲線](https://aldix.github.io/fenhao-demo/net-worth.html)
- **月底丟進帳單，漏記的自己跳出來**：台灣七家信用卡，確認後一次補齊，可撤銷。[看它找出漏記的 99 元](https://aldix.github.io/fenhao-demo/statement-demo.html)
- **不只股票和基金，債券、FCN、保單也算得清楚**：[看投資頁](https://aldix.github.io/fenhao-demo/investments.html)

  | 商品 | 分毫幫你算 |
  |---|---|
  | 台股、ETF | 資金加權報酬（XIRR）、已實現與未實現、除息行事曆 |
  | 美股、港股 | 資金加權報酬（XIRR）、已實現與未實現 |
  | 境外基金、定期定額 | 配息歸回持股，月配息基金的真實報酬 |
  | 債券 | 票息與到期日、殖利率、未來 12 個月票息 |
  | FCN（結構型商品） | 離轉換價多遠、所有標的同時下跌的壓力測試 |
  | 區間計息（結構型商品） | 本期已計息天數、配息預估範圍 |
  | 儲蓄險、投資型保單、勞退 | 照對帳單價值計入淨資產，每張保單自己的報酬率 |
  | 外幣資產 | 各幣別曝險與匯率敏感度 |

- **數字可以驗證**：缺價會標出來、不當 0，升級後可以核對基準日每個帳戶的餘額有沒有變。帳本存在自己電腦；用雲端 AI 時，它查到的數字會送到那家服務。[看帳本健康度](https://aldix.github.io/fenhao-demo/health.html)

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
