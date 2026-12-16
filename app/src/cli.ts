import { basename } from 'node:path';
import * as D from './decimal.js';
import { readFileSync } from 'node:fs';

import { APP_DB, SCHEMA_VERSION, open } from './db.js';
import { ledgerLocaleAt } from './locale.js';
import { listSep, setDefaultLocale, t, tc, tn, withLocale } from './i18n/index.js';
import { MigrationError } from './migrations.js';
import { allLoans, outstanding, paymentsMade, schedule } from './loans.js';
import { computeAllocation, type Exposure } from './allocation.js';
import { backup, compressSnapshot } from './backup.js';
import { checkAssertions } from './assertions.js';
import { baselineInfo, checkBaseline, cutBaseline } from './baseline.js';
import { bondViews, checkCoupons } from './bonds.js';
import { forecastByMonth, incomeForecast, incomeHistory, sumBase, unconvertedCurrencies } from './income.js';
import { checkPolicyFunds } from './manual-prices.js';
import { checkPension } from './pension.js';
import { positionPerformance } from './performance.js';
import { netWorthCurve } from './curve.js';
import { netWorthFrom } from './networth.js';
import { backfillPrices } from './history.js';
import { computeNetWorth } from './networth.js';
import { refresh } from './refresh.js';
import { REUSE_MINUTES } from './runlog.js';
import { seed } from './seed.js';
import { init } from './init.js';
import { assertDemoTargetAt, generateDemo } from './demo.js';
import { blockNetworkIfOffline } from './offline.js';
import { exportBeancount, exportJson, exportTransactionsCsv, importJson, type LedgerDump } from './export.js';
import { writeFileSync } from 'node:fs';
import { cardStatuses } from './cards.js';
import { formatInstalments, formatReconcile, reconcile, reconcileInstalments } from './reconcile.js';
import { verify } from './verify.js';
import { dividendCalendar, payLags, refreshDividendsAll } from './dividends.js';
import { checkAttribution } from './attribution.js';
import { checkPolicyIdentity, policyPerformance } from './insurance.js';
import { baseCurrency, baseName, setBaseCurrency } from './base-currency.js';
import { ledgerEnvPrefix } from './ledger-env.js';

/**
 * One line from the terminal without echoing it, or the first line of stdin
 * when it is not a terminal (`echo ... | npm run passcode`, a container entrypoint).
 */
async function readSecret(prompt: string): Promise<string> {
  const { createInterface } = await import('node:readline');
  const input = process.stdin;
  if (!input.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of input) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0]!.trim();
  }
  return new Promise((resolve) => {
    const rl = createInterface({ input, output: process.stdout, terminal: true });
    let muted = false;
    const w = (rl as unknown as { _writeToOutput: (s: string) => void });
    const orig = w._writeToOutput.bind(rl);
    w._writeToOutput = (s: string) => {
      if (!muted) orig(s);
    };
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer.trim());
    });
    muted = true;
  });
}

function pad(s: string, n: number): string {
  // CJK glyphs occupy two terminal columns; pad on display width, not length.
  let w = 0;
  for (const ch of s) w += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠]/.test(ch) ? 2 : 1;
  return s + ' '.repeat(Math.max(0, n - w));
}

/** `--flag VALUE` from the argument list, or undefined. */
function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith('-') ? args[i + 1] : undefined;
}

/** The ledger's base currency, for commands that do not otherwise open it. */
function cliBase(): string {
  const db = open();
  try {
    return baseCurrency(db);
  } finally {
    db.close();
  }
}

/** A label padded to 16 terminal columns, then its value: the CLI's key-value lines. */
const kv = (label: string, value: string | number) => pad(label, 16) + value;
/**
 * A right-aligned column heading that never touches the one before it: English
 * headings can be as wide as the column. Same output as padStart for shorter ones.
 */
const head = (label: string, width: number) => ' ' + label.padStart(width - 1);

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  blockNetworkIfOffline();
  // Text the engine produces (and writes) follows the ledger's UI language.
  setDefaultLocale(ledgerLocaleAt(APP_DB));
  const verbose = rest.includes('--verbose') || rest.includes('-v');

  switch (cmd) {
    case 'seed':
      await seed();
      break;

    case 'demo': {
      // A fresh ledger first, exactly as `npm run init` makes it, then the demo on top.
      // Checked before init, which writes settings: a refusal must leave the ledger as it was.
      // A flag given without a value is refused there, not ignored.
      const given = (flag: string) => (rest.includes(flag) ? (flagValue(rest, flag) ?? '') : undefined);
      const base = given('--base');
      const locale = given('--locale');
      const today = process.env.DEMO_TODAY || undefined;
      assertDemoTargetAt(APP_DB, { base, locale, today });
      const r = init(undefined, { base, locale });
      const db = open(r.path);
      try {
        const s = generateDemo(db, { today });
        const nw = netWorthFrom(db);
        // The summary speaks the language the new ledger was just given.
        withLocale(ledgerLocaleAt(r.path), () => {
          console.log(kv(t('示範帳本'), r.path));
          console.log(kv(tc('range', '期間'), t('{from} ～ {to}', { from: s.from, to: s.to })));
          console.log(
            t('帳戶 {accounts} · 標的 {securities} · 交易 {transactions} · 週期收支 {bills} · 報價 {prices} · 匯率 {fx}', {
              accounts: s.accounts, securities: s.securities, transactions: s.transactions, bills: s.bills, prices: s.prices, fx: s.fxRates,
            }),
          );
          if (s.seedFiles.length) console.log(kv(t('種子檔'), s.seedFiles.join(listSep())));
          console.log(
            kv(t('淨資產'), t('{total} {base}（資產 {assets} / 負債 {liabilities}）', {
              total: D.format(nw.total, 0), base: baseCurrency(db), assets: D.format(nw.assets, 0), liabilities: D.format(nw.liabilities, 0),
            })),
          );
          // The next commands must reach this same ledger: a demo made under LEDGER_HOME
          // and/or LEDGER_DB and then started without them opens another ledger instead.
          console.log('\n' + t('全部是虛構資料。接著：{env}npm run baseline && {env}npm run verify，然後 {env}FENHAO_OFFLINE=1 npm start', { env: ledgerEnvPrefix() }));
        });
      } finally {
        db.close();
      }
      break;
    }

    case 'base': {
      // npm run base                 show the base currency
      // npm run base -- USD          set it (an empty ledger)
      // npm run base -- USD --confirm   set it on a ledger with entries
      const db = open();
      try {
        const code = rest.find((a) => !a.startsWith('-'));
        if (!code) {
          console.log(kv(t('基準幣別'), baseCurrency(db)));
        } else {
          let r: ReturnType<typeof setBaseCurrency>;
          try {
            r = setBaseCurrency(db, code, { confirm: rest.includes('--confirm') });
          } catch (e) {
            const ask = (e as { needsConfirm?: boolean }).needsConfirm ? t('（npm run base -- {code} --confirm）', { code }) : '';
            console.error(`${e instanceof Error ? e.message : String(e)}${ask}`);
            process.exitCode = 1;
            break;
          }
          if (r.from === r.to) console.log(t('基準幣別已經是 {to}，沒有改動', { to: r.to }));
          else {
            console.log(kv(t('基準幣別'), `${r.from} → ${r.to}`));
            if (r.populated)
              console.log(kv(t('交叉換算'), t('由現有的 {from} 匯率推出 {n} 筆對 {to} 的匯率（來源 cross:{from}）', { from: r.from, n: r.derived, to: r.to })));
          }
          if (r.gaps.length) {
            console.log('\n' + tn('⚠ {n} 個幣別的歷史匯率不完整（帳本健康度 /health 會一直列出，直到補上）：', r.gaps.length));
            for (const g of r.gaps)
              console.log(
                `  ${pad(g.currency, 6)} ` +
                  (g.firstRate
                    ? t('第一筆 {first}，對 {to} 的匯率從 {rate} 才有', { first: g.firstUse, to: r.to, rate: g.firstRate })
                    : t('第一筆 {first}，沒有任何對 {to} 的匯率', { first: g.firstUse, to: r.to })),
              );
            console.log('  ' + t('補法：npm run backfill（歷史匯率）或 npm run refresh'));
          }
        }
      } finally {
        db.close();
      }
      break;
    }

    case 'init': {
      const r = init(undefined, { base: flagValue(rest, '--base'), locale: flagValue(rest, '--locale') });
      // The summary speaks the language the new ledger was just given.
      withLocale(ledgerLocaleAt(r.path), () => {
        console.log(kv(t('帳本'), r.path));
        console.log(kv('LEDGER_HOME', r.home));
        console.log(kv(t('基準幣別'), r.base));
        console.log(kv(t('介面語言'), r.locale));
        console.log(kv(t('資產類別'), r.assetClasses));
        console.log(kv(t('幣別'), t('新增 {n}', { n: r.currenciesAdded })));
        console.log(kv(t('分類'), t('新增 {n}', { n: r.categoriesAdded }) + (r.categoriesAdded ? '' : t('（已有分類，不動）'))));
        const s = r.seeded;
        console.log(
          kv(t('種子檔'), t('貸款 {loans} · 債券 {bonds} · 不動產 {properties} · 保單估值 {policies} · 勞退 {pension} · 結構型 {structured}（標的 {underlyings}）· 人工報價 {manual}', {
            loans: s.loans, bonds: s.bonds, properties: s.properties, policies: s.policies, pension: s.pension,
            structured: s.structured, underlyings: s.underlyings, manual: s.manualPrices,
          })),
        );
      });
      break;
    }

    case 'refresh': {
      const r = await refresh({ verbose, all: rest.includes('--all'), force: rest.includes('--force') });
      console.log('\n' + t('台股名錄 {listings} 檔 · 更新報價 {quoted} 檔 · 匯率 {fx} 組 · 略過已平倉 {skipped} 檔', { listings: r.listings, quoted: r.quoted, fx: r.fx, skipped: r.skipped }));
      if (r.reused) console.log(tn('{n} 項在 {minutes} 分鐘內剛抓過，這次沒有重抓（--force 全部重抓）', r.reused, { minutes: REUSE_MINUTES }));
      if (r.untraded.length) console.log(t('當天沒有成交，沿用上次的收盤價：{list}', { list: r.untraded.map((u) => u.name + (u.date ? t('（{date}）', { date: u.date }) : '')).join(listSep()) }));
      console.log(t('債券市價 更新 {updated} 檔 · 無報價來源需手動 {manual} 檔', { updated: r.bonds.updated, manual: r.bonds.manual }));
      {
        // The per-security moves say which holding did something; this says what
        // the whole run came to. Same asOf either side, so prices and rates are
        // the only thing that changed between them.
        const { before, after } = r.netWorth;
        const row = (label: string, b: D.Dec, a: D.Dec) => {
          const d = a - b;
          const mag = b < D.ZERO ? -b : b;
          // Same reason as jobs.ts pct(): a rounded "-0.00%" reads as zero with a
          // minus sign, so say it is under the resolution.
          let pc = '';
          if (mag !== D.ZERO) {
            const r = D.format(D.div(D.mul(d, D.parse('100')), mag), 2);
            pc = r === '0.00' || r === '-0.00' ? `  ${d > D.ZERO ? '+' : '-'}<0.01%` : `  ${r}%`;
          }
          const sign = d > D.ZERO ? '+' : '';
          return `  ${label.padEnd(6)}${D.format(b, 0).padStart(14)} → ${D.format(a, 0).padStart(14)}` +
            `  ${(sign + D.format(d, 0)).padStart(12)}${pc}`;
        };
        console.log('\n' + t('總資產變化'));
        console.log(row(t('資產'), before.assets, after.assets));
        console.log(row(t('負債'), before.liabilities, after.liabilities));
        console.log(row(t('淨資產'), before.total, after.total));
        if (r.netWorth.unconvertedAfter > r.netWorth.unconvertedBefore)
          console.log(
            '  ' + t('⚠ 有幣別掉了匯率（{before} → {after} 種），上面的差額不完整', { before: r.netWorth.unconvertedBefore, after: r.netWorth.unconvertedAfter }),
          );
      }
      if (r.change) {
        console.log('\n' + t('為什麼變了'));
        for (const b of r.change.buckets)
          console.log(`  ${pad(b.label, 14)} ${D.format(D.parse(b.amount), 0).padStart(12)}`);
        for (const n of r.change.notes) console.log(`  ⚠ ${n}`);
      }
      if (r.rates?.invented) console.log(t('參考利率是示範資料，不更新'));
      else if (r.rates) console.log(t('參考利率 實際 {observed} 天 · 回推 {estimated} 天', { observed: r.rates.observed, estimated: r.rates.estimated }));
      for (const l of r.lagging)
        console.log(
          '\n' + t('⚠ {board} 的名錄還停在 {feed}，最近交易日是 {expected}', { board: l.board, feed: l.feedDate, expected: l.expected }) +
            '\n  ' +
            (l.yahooOff
              ? t('Yahoo 未啟用，沿用名錄收盤（證交所 OpenAPI 有時會延遲數小時，晚點再刷新）')
              : tn('{n} 檔持股改用 Yahoo 取當日收盤（證交所 OpenAPI 有時會延遲數小時）', l.fellBack)),
        );
      for (const d of r.disabled)
        console.log(
          '\n' + tn('未抓取（{label} 未啟用，非官方來源預設關閉）：{n} 項 —— 設定 FENHAO_UNOFFICIAL_QUOTES={source} 啟用', d.subjects.length, { label: d.label, source: d.source }),
        );
      if (r.failed.length) {
        console.log('\n' + tn('未能更新 {n} 檔：', r.failed.length));
        for (const f of r.failed) console.log(`  ${pad(f.name.slice(0, 26), 30)} ${f.error}`);
      }
      break;
    }

    case 'networth': {
      const nw = computeNetWorth();
      const BASE = cliBase();
      console.log(t('資產配置（占總資產）') + '\n');
      for (const c of nw.byClass) {
        const bar = '█'.repeat(Math.max(0, Math.round(Number(D.toString(c.share, 4)) * 40)));
        console.log(
          `  ${pad(c.name, 14)} ${D.format(c.base, 0).padStart(14)} ${BASE}  ` +
            `${(Number(D.toString(c.share, 4)) * 100).toFixed(1).padStart(6)}%  ${bar}`,
        );
      }
      console.log(`\n  ${pad(t('資產合計'), 14)} ${D.format(nw.assets, 0).padStart(14)} ${BASE}`);
      console.log(`  ${pad(t('負債合計'), 14)} ${D.format(nw.liabilities, 0).padStart(14)} ${BASE}`);
      console.log(`  ${pad(t('淨資產'), 14)} ${D.format(nw.total, 0).padStart(14)} ${BASE}`);
      const gearing = nw.assets !== 0n ? Number(D.toString(D.div(-nw.liabilities, nw.assets), 4)) * 100 : 0;
      console.log(`  ${pad(t('負債比'), 14)} ${gearing.toFixed(1).padStart(14)} %`);

      const top = nw.positions
        .filter((p) => p.assetClass === 'equity' && p.base > 0n)
        .sort((a, b) => (b.base > a.base ? 1 : -1))
        .slice(0, 10);
      if (top.length) {
        console.log('\n' + t('個股集中度（占總資產）') + '\n');
        for (const p of top) {
          const share = nw.assets !== 0n ? Number(D.toString(D.div(p.base, nw.assets), 4)) * 100 : 0;
          const flag = share >= 5 ? '  ' + t('← 超過 5%') : '';
          console.log(
            `  ${pad(p.account.slice(0, 24), 26)} ${D.format(p.base, 0).padStart(12)} ${BASE} ` +
              `${share.toFixed(1).padStart(5)}%${flag}`,
          );
        }
      }
      const unpriced = nw.positions.filter((p) => !p.priced);
      if (unpriced.length) console.log('\n' + t('未取得報價的帳戶：{list}', { list: unpriced.map((p) => p.account).join(listSep()) }));
      if (nw.missingFx.length) console.log(t('缺匯率：{list}', { list: nw.missingFx.join(listSep()) }));
      break;
    }

    case 'loans': {
      const db = open();
      const asOf = new Date().toISOString().slice(0, 10);
      // Per currency: a sum across currencies would be a missing-FX-as-1:1 figure.
      const owedBy = new Map<string, D.Dec>();
      const row = (label: string, value: string) => `  ${pad(label, 14)}${value}`;
      for (const l of allLoans(db)) {
        const owed = outstanding(l, asOf);
        const paid = paymentsMade(l, asOf);
        const rows = schedule(l);
        const last = rows[rows.length - 1];
        const interestLeft = D.sum(rows.filter((r) => r.date > asOf).map((r) => r.interest));
        owedBy.set(l.currency, (owedBy.get(l.currency) ?? 0n) + owed);
        console.log(`\n${l.name}  ${l.lender ?? ''}`);
        console.log(row(t('原始金額'), `${D.format(D.fromMinor(l.principal), 0).padStart(14)} ${l.currency}` +
                    '   ' + t('年利率 {rate}%   {years} 年', { rate: (Number(l.annual_rate) * 100).toFixed(3), years: l.term_months / 12 })));
        console.log(row(t('月付金'), `${D.format(D.fromMinor(l.monthly_payment), 0).padStart(14)}` +
                    '   ' + t('已繳 {paid}/{term} 期', { paid, term: l.term_months })));
        console.log(row(t('尚欠本金'), `${D.format(owed, 0).padStart(14)}` +
                    (l.stated_outstanding !== null
                      ? '   ' + t('（銀行數字 {amount}）', { amount: D.format(D.fromMinor(l.stated_outstanding), 0) })
                      : '')));
        console.log(row(t('未來利息'), `${D.format(interestLeft, 0).padStart(14)}   ` + t('最後一期 {date}', { date: last?.date ?? '?' })));
        if (l.note) console.log(row(t('註'), l.note));
      }
      const owedLines = owedBy.size ? [...owedBy] : [[baseCurrency(db), 0n] as [string, D.Dec]];
      console.log('\n' + kv(t('尚欠本金合計'), owedLines.map(([c, v]) => `${D.format(v, 0).padStart(14)} ${c}`).join('  ')));
      db.close();
      break;
    }

    case 'backfill': {
      const db = open();
      const r = await backfillPrices(db, true);
      if (r.disabled) console.log(t('沒有回補歷史價格。{reason}', { reason: r.disabled }));
      const fxPts = r.fxPairs.reduce((a, b) => a + b.points, 0);
      const pxPts = r.securities.reduce((a, b) => a + b.points, 0);
      console.log('\n' + t('匯率 {pairs} 組共 {fxPoints} 點 · 報價 {securities} 檔共 {pxPoints} 點', { pairs: r.fxPairs.length, fxPoints: fxPts, securities: r.securities.length, pxPoints: pxPts }));
      if (r.failed.length) {
        console.log('\n' + tn('未能回補 {n} 檔：', r.failed.length));
        for (const f of r.failed) console.log(`  ${pad(f.subject.slice(0, 32), 34)} ${f.error}`);
      }
      db.close();
      break;
    }

    case 'curve': {
      const db = open();
      const pts = netWorthCurve(db);
      const yearly = pts.filter((p, i) => i === pts.length - 1 || p.date.slice(5, 7) === '12');
      const max = yearly.reduce((m, p) => (p.assets > m ? p.assets : m), 0n);
      console.log(t('淨值曲線（年底，{base}）', { base: baseCurrency(db) }) + '\n');
      console.log(`  ${pad(t('日期'), 12)}${head(t('總資產'), 12)}${head(t('負債'), 14)}${head(t('淨資產'), 14)}`);
      for (const p of yearly) {
        const bars = max > 0n ? Math.round(Number(D.toString(D.div(p.total > 0n ? p.total : 0n, max), 4)) * 34) : 0;
        console.log(
          `  ${pad(p.date, 12)}${D.format(p.assets, 0).padStart(12)}` +
            `${D.format(p.liabilities, 0).padStart(14)}${D.format(p.total, 0).padStart(14)}  ` +
            '█'.repeat(Math.max(0, bars)),
        );
      }
      const stale = pts.filter((p) => p.unpriced > 0).length;
      if (stale) console.log('\n' + tn('有 {n} 個月份存在無報價的部位（多為未上市或已下市標的）', stale));
      const unconv = pts.filter((p) => p.unconverted > 0).length;
      if (unconv) console.log(tn('有 {n} 個月份有部位找不到匯率、沒有計入（那幾個月的淨值不完整）', unconv));
      const est = pts.filter((p) => p.estimated > 0).length;
      if (est) console.log(tn('有 {n} 個月份的部位以「最早已知估值往回延伸」計價（未上市標的在首次估值之前）', est));

      // The 房屋貸款 account was already being paid down years before the oldest
      // loan we have terms for, so the curve's liabilities are incomplete for
      // that stretch. Say so rather than let the line read as fact.
      const gap = db
        .prepare(
          `SELECT MIN(t.date) AS ledger_start, (SELECT MIN(drawn_date) FROM loans) AS modelled_from
             FROM transactions t JOIN accounts a ON a.id = t.account_id
            WHERE a.asset_class = 'loan' AND t.bill_id IS NULL`,
        )
        .get() as { ledger_start: string | null; modelled_from: string | null };
      if (gap.ledger_start && gap.modelled_from && gap.ledger_start < gap.modelled_from) {
        console.log(
          '\n' + t('注意：帳本從 {start} 就有房貸還款，但目前只建了 {from} 之後的貸款條件。\n      該區間的負債只含信用卡，淨資產因此偏高 — 補上舊房貸條件即可修正。', { start: gap.ledger_start, from: gap.modelled_from }),
        );
      }
      db.close();
      break;
    }

    case 'alloc': {
      const db = open();
      const a = computeAllocation(db);
      const BASE = baseCurrency(db);
      const pct = (d: D.Dec) => Number(D.toString(d, 6)) * 100;
      const bars = (d: D.Dec, width = 30) => '█'.repeat(Math.max(0, Math.round((pct(d) / 100) * width)));
      const table = (title: string, rows: Exposure[], note?: string) => {
        console.log(`\n${title}${note ? `  ${note}` : ''}\n`);
        for (const r of rows) {
          console.log(
            `  ${pad(r.label.slice(0, 22), 24)}${D.format(r.base, 0).padStart(14)}` +
              `${pct(r.share).toFixed(1).padStart(7)}%  ${bars(r.share)}`,
          );
        }
      };

      table(t('資產類別（占總資產）'), a.byClass);
      table(t('市場分佈'), a.byMarket, t('（僅上市標的，共 {total} {base}）', { total: D.format(a.marketTotal, 0), base: BASE }));

      console.log('\n' + t('幣別曝險') + '\n');
      console.log(
        `  ${pad(t('幣別'), 8)}${head(t('資產'), 13)}${head(t('負債'), 15)}${head(t('淨額'), 15)}` +
          `${head(t('占資產'), 9)}${head(t('占淨資產'), 11)}`,
      );
      for (const c of a.byCurrency) {
        console.log(
          `  ${pad(c.currency, 8)}${D.format(c.assets, 0).padStart(13)}${D.format(c.liabilities, 0).padStart(15)}` +
            `${D.format(c.net, 0).padStart(15)}${pct(c.shareOfAssets).toFixed(1).padStart(8)}%` +
            `${pct(c.shareOfNetWorth).toFixed(0).padStart(10)}%`,
        );
      }

      // Long foreign assets funded by a mortgage in the base currency is a
      // currency position whether or not it was taken on purpose; put a number on it.
      const twd = a.byCurrency.find((c) => c.currency === BASE);
      const foreignNet = a.netWorth - (twd?.net ?? D.ZERO);
      if (foreignNet !== D.ZERO && a.netWorth !== D.ZERO) {
        console.log('\n' + t('匯率敏感度（{name}升值時淨資產的變化）', { name: baseName(BASE) }) + '\n');
        for (const move of [5, 10, 20]) {
          const delta = D.mul(-foreignNet, D.div(D.parse(String(move)), D.parse('100')));
          const rel = pct(D.div(delta, a.netWorth));
          console.log(
            '  ' + t('{name}升值 {move}%', { name: baseName(BASE), move: String(move).padStart(2) }) +
              `   ${D.format(delta, 0).padStart(14)} ${BASE}` +
              `   ${rel.toFixed(1).padStart(7)}% ` + t('淨資產'),
          );
        }
        console.log('\n  ' + t('外幣淨曝險 {amount} {base}，是淨資產的 {pct}%', { amount: D.format(foreignNet, 0), base: BASE, pct: pct(D.div(foreignNet, a.netWorth)).toFixed(0) }));
      }

      console.log('\n' + t('單一標的曝險（占總資產，跨帳戶合併）') + '\n');
      for (const e of a.exposures.slice(0, 15)) {
        const p = pct(e.share);
        const flag = p >= 10 ? '  ' + t('← 高度集中') : p >= 5 ? '  ' + t('← 超過 5%') : '';
        console.log(
          `  ${pad(e.label.slice(0, 24), 26)}${D.format(e.base, 0).padStart(13)}` +
            `${p.toFixed(1).padStart(6)}%  ${pad(e.detail ?? '', 22)}${flag}`,
        );
      }

      if (rest.includes('--history')) {
        console.log('\n' + t('配置變化（各年底，占總資產）') + '\n');
        const pts = netWorthCurve(db).filter((p, i, arr) => i === arr.length - 1 || p.date.slice(5, 7) === '12');
        const codes = a.byClass.filter((c2) => c2.base > 0n).map((c2) => c2.key);
        const names = new Map(a.byClass.map((c2) => [c2.key, c2.label]));
        console.log(`  ${pad(t('日期'), 12)}${codes.map((k) => (names.get(k) ?? k).padStart(9)).join('')}`);
        for (const pt of pts) {
          const gross = D.sum([...pt.byClass.values()].filter((v) => v > 0n));
          const cells = codes.map((k) => {
            const v = pt.byClass.get(k) ?? D.ZERO;
            return (gross !== 0n ? (pct(D.div(v, gross)) || 0).toFixed(0) + '%' : '-').padStart(9);
          });
          console.log(`  ${pad(pt.date, 12)}${cells.join('')}`);
        }
      }

      const c = a.concentration;
      console.log('\n' + t('集中度') + '\n');
      console.log(`  ${pad(t('最大單一部位'), 16)}${pct(c.top1).toFixed(1).padStart(7)}%`);
      console.log(`  ${pad(t('前 5 大合計'), 16)}${pct(c.top5).toFixed(1).padStart(7)}%`);
      console.log(`  ${pad(t('前 10 大合計'), 16)}${pct(c.top10).toFixed(1).padStart(7)}%`);
      console.log(`  ${pad('HHI', 16)}${Number(D.toString(c.hhi, 4)).toFixed(4).padStart(8)}`);
      console.log(
        `  ${pad(t('等效持股數'), 16)}${Number(D.toString(c.effectiveN, 2)).toFixed(1).padStart(7)}` +
          '   ' + tn('（共 {n} 個部位，但風險上等同於這麼多個等額部位）', a.exposures.length),
      );
      db.close();
      break;
    }

    case 'bonds': {
      const db = open();
      const bs = bondViews(db);
      const p4 = (d: D.Dec | null) => (d === null ? '   —  ' : (Number(D.toString(d, 6)) * 100).toFixed(2) + '%');
      console.log(t('債券到期階梯') + '\n');
      console.log(
        `  ${pad(t('到期'), 12)}${pad(t('發行人'), 22)}${head(t('面額'), 11)}${head(t('票息'), 8)}` +
          `${head(t('市價'), 8)}${head(t('市值'), 12)}${head(t('未實現'), 11)}${'YTM'.padStart(8)}  ${t('幣')}`,
      );
      for (const b of bs) {
        console.log(
          `  ${pad(b.maturity_date ?? t('未知'), 12)}${pad(b.issuer.slice(0, 20), 22)}` +
            `${D.format(b.face, 0).padStart(11)}${p4(b.coupon_rate ? D.parse(b.coupon_rate) : null).padStart(8)}` +
            `${(b.market_price ?? '—').padStart(8)}${(b.marketValue ? D.format(b.marketValue, 0) : '—').padStart(12)}` +
            `${(b.unrealised ? D.format(b.unrealised, 0) : '—').padStart(11)}${p4(b.ytm).padStart(8)}  ${b.currency}`,
        );
      }
      const byCur = new Map<string, { cost: D.Dec; mv: D.Dec; income: D.Dec; coupons: D.Dec }>();
      for (const b of bs) {
        const e = byCur.get(b.currency) ?? { cost: D.ZERO, mv: D.ZERO, income: D.ZERO, coupons: D.ZERO };
        e.cost += b.cost;
        e.mv += b.marketValue ?? b.cost;
        e.income += b.annualIncome;
        e.coupons += b.couponsReceived;
        byCur.set(b.currency, e);
      }
      console.log('\n' + t('合計') + '\n');
      for (const [cur, e] of byCur) {
        console.log(
          `  ${pad(cur, 6)}` +
            t('成本 {cost}   市值 {mv}   未實現 {unrealised}   年配息 {income}   已收 {received}', {
              cost: D.format(e.cost, 0).padStart(12), mv: D.format(e.mv, 0).padStart(12), unrealised: D.format(e.mv - e.cost, 0).padStart(11),
              income: D.format(e.income, 0).padStart(10), received: D.format(e.coupons, 0).padStart(10),
            }),
        );
      }
      const unknown = bs.filter((b) => !b.maturity_date || !b.market_price);
      if (unknown.length) {
        console.log('\n' + t('待補：'));
        for (const b of unknown) {
          const missing = [!b.maturity_date && t('到期日'), !b.market_price && t('市價')].filter(Boolean).join(listSep());
          console.log(`  ${pad(b.account.slice(0, 20), 22)}` + t('缺 {missing}', { missing }) + (b.note ? ` — ${b.note}` : ''));
        }
      }
      db.close();
      console.log('\n' + t('票息驗算（面額 × 票面 ÷ 期數，對照實際收到的每一期）') + '\n');
      console.log('  ' + t('票面利率有六檔是從配息反推的，這是唯一擋在「面額填錯」和'));
      console.log('  ' + t('「市值、未實現全錯」之間的檢查。') + '\n');
      for (const c of checkCoupons(open())) {
        const mark = c.odd.length ? '⚠' : '✓';
        console.log(
          `  ${mark} ${c.account.padEnd(16)} ${c.derivedRate ? t('反推') : t('對帳單')}  ` +
            t('面額 {face} {currency}  應收/期 {expected}  已收 {n} 期', {
              face: D.format(c.face, 0).padStart(7), currency: c.currency, expected: D.format(c.expected, 2).padStart(9), n: c.received.length,
            }),
        );
        if (c.odd.length)
          console.log('      ' + t('不同額：{list} —— 通常是第一期的不完整計息', { list: c.odd.map((v) => D.format(v, 2)).join(listSep()) }));
      }

      break;
    }

    case 'perf': {
      const db = open();
      const rows = positionPerformance(db).filter((p) => !p.closed || p.totalGain !== D.ZERO);
      const pc = (d: D.Dec | null) => (d === null ? '     —' : ((Number(D.toString(d, 6)) * 100).toFixed(1) + '%').padStart(7));
      // Annualising a two-month move produces numbers like -98%; true, but it
      // says more about the calendar than the investment.
      const ir = (p: { xirr: number | null; holdingYears: number | null }) =>
        p.xirr === null ? '     —' : p.holdingYears !== null && p.holdingYears < 1
          ? '   n/a'
          : ((p.xirr * 100).toFixed(1) + '%').padStart(7);
      console.log(t('部位績效（各以原幣計）') + '\n');
      console.log(
        `  ${pad(t('部位'), 26)}${head(t('投入'), 12)}${head(t('市值'), 12)}${head(t('已實現'), 11)}` +
          `${head(t('配息'), 10)}${head(t('未實現'), 11)}${head(t('總報酬'), 9)}${'XIRR'.padStart(9)}  ${t('幣')}  ${t('起始')}`,
      );
      for (const p of rows.slice(0, 25)) {
        console.log(
          `  ${pad(p.account.slice(0, 24), 26)}${D.format(p.invested, 0).padStart(12)}` +
            `${D.format(p.marketValue, 0).padStart(12)}${D.format(p.realised, 0).padStart(11)}` +
            `${(p.income === D.ZERO ? '—' : D.format(p.income, 0)).padStart(10)}` +
            `${D.format(p.unrealised, 0).padStart(11)}${pc(p.simpleReturn).padStart(9)}${ir(p).padStart(9)}` +
            `  ${p.currency}  ${p.firstFlow ?? ''}` +
            (p.employeeGrant ? '  ' + t('← 員工配股') : p.noCostBasis ? '  ' + t('← 無投入成本') : ''),
        );
      }
      if (rows.length > 25) console.log('  ' + tn('… 另有 {n} 個部位', rows.length - 25));
      console.log('\n  ' + t('XIRR 標 n/a 者為持有未滿一年，年化會放大短期波動而失真，請看「總報酬」'));
      const grants = rows.filter((p) => p.employeeGrant);
      if (grants.length) {
        const proceeds = D.sum(grants.map((p) => p.realised));
        const value = D.sum(grants.map((p) => p.marketValue));
        console.log(
          '  ' +
            t('「員工配股」= 公司發給員工的配股。股數只記在備註文字裡（如「第一階段 100股」），\n            帳本無完整取得成本，故不計報酬率。這些部位累計已取回現金 {proceeds}，目前市值 {value}（原幣別混合）。\n            報稅上成本基礎為各次配股當日市值。', {
              proceeds: D.format(proceeds, 0), value: D.format(value, 0),
            }),
        );
      }
      const nc = rows.filter((p) => p.noCostBasis && !p.employeeGrant);
      if (nc.length) console.log('  ' + t('「無投入成本」= {list}：雇主提撥，非自身投入', { list: nc.map((p) => p.account).join(listSep()) }));

      const byClass = new Map<string, { inv: D.Dec; mv: D.Dec; gain: D.Dec }>();
      for (const p of rows) {
        if (p.currency !== 'TWD' && p.currency !== 'USD') continue;
        const k = `${p.assetClass}/${p.currency}`;
        const e = byClass.get(k) ?? { inv: D.ZERO, mv: D.ZERO, gain: D.ZERO };
        e.inv += p.invested;
        e.mv += p.marketValue;
        e.gain += p.totalGain;
        byClass.set(k, e);
      }
      console.log('\n' + t('依資產類別（僅 TWD / USD，未換算）') + '\n');
      for (const [k, e] of [...byClass].sort()) {
        console.log(
          `  ${pad(k, 20)}` +
            t('投入 {invested}   市值 {mv}   總損益 {gain}', { invested: D.format(e.inv, 0).padStart(13), mv: D.format(e.mv, 0).padStart(13), gain: D.format(e.gain, 0).padStart(12) }) +
            `   ${pc(e.inv !== 0n ? D.div(e.gain, e.inv) : null)}`,
        );
      }
      db.close();
      break;
    }

    case 'income': {
      const db = open();
      const hist = incomeHistory(db, 13);
      const byPeriod = new Map<string, D.Dec>();
      for (const h of hist) if (h.base !== null) byPeriod.set(h.period, (byPeriod.get(h.period) ?? D.ZERO) + h.base);
      console.log(t('已收投資收益（近 13 個月，換算 {base}）', { base: baseCurrency(db) }) + '\n');
      const histMissing = unconvertedCurrencies(hist);
      if (histMissing.length) console.log('  ' + t('⚠ 不完整：{list} 沒有匯率，該幣別的配息沒有計入', { list: histMissing.join(listSep()) }) + '\n');
      const maxHist = [...byPeriod.values()].reduce((m, v) => (v > m ? v : m), 0n);
      for (const [period, v] of [...byPeriod].sort()) {
        const bar = maxHist > 0n ? '█'.repeat(Math.round(Number(D.toString(D.div(v, maxHist), 4)) * 26)) : '';
        console.log(`  ${pad(period, 10)}${D.format(v, 0).padStart(12)}  ${bar}`);
      }

      const events = incomeForecast(db, 12);
      console.log('\n' + t('未來 12 個月現金流曆（換算 {base}）', { base: baseCurrency(db) }) + '\n');
      console.log(`  ${pad(t('月份'), 10)}${head(t('已約定'), 12)}${head(t('推估'), 12)}${head(t('合計'), 12)}`);
      let ct = D.ZERO;
      let pt = D.ZERO;
      let cash = D.ZERO;
      for (const m of forecastByMonth(events)) {
        ct += m.contracted;
        pt += m.projected;
        cash += m.cash;
        console.log(
          `  ${pad(m.month, 10)}${D.format(m.contracted, 0).padStart(12)}` +
            `${D.format(m.projected, 0).padStart(12)}${D.format(m.total, 0).padStart(12)}` +
            `${(m.cash === m.total ? '—' : D.format(m.cash, 0)).padStart(12)}`,
        );
      }
      console.log(
        `  ${pad(t('合計'), 10)}${D.format(ct, 0).padStart(12)}${D.format(pt, 0).padStart(12)}` +
          `${D.format(ct + pt, 0).padStart(12)}${D.format(cash, 0).padStart(12)}`,
      );
      console.log('\n  ' + t('已約定 = 債券票息，利率與到期日已知，是算術不是預測'));
      console.log('  ' + t('推估   = 基金與股票配息，依過去 12 個月重現，不是承諾'));
      console.log('  ' + t('其中現金 = 真正會進到可動用帳戶的部分；空白代表全部都是現金'));
      const accrued = events.filter((e) => !e.cash);
      if (accrued.length)
        console.log(
          '  ' + t('{list} 的報酬複利計入保單不出金，共 {amount}，算報酬但不算現金', { list: accrued.map((e) => e.source).join(listSep()), amount: D.format(sumBase(accrued), 0) }),
        );
      const evMissing = unconvertedCurrencies(events);
      if (evMissing.length) console.log('\n  ' + t('⚠ 不完整：{list} 沒有匯率，該幣別的預估配息沒有計入上表', { list: evMissing.join(listSep()) }));
      const caveats = [...new Set(events.filter((e) => e.caveat && e.basis === 'projected' && e.stepUp).map((e) => e.source))];
      if (caveats.length) console.log('\n  ' + t('注意：{list} 為步階票息，後續利率會變，此處按現行利率推估', { list: caveats.join(listSep()) }));
      db.close();
      break;
    }

    case 'backup': {
      const r = backup(rest.find((a) => !a.startsWith('--')));
      const z = await compressSnapshot(r.path);
      console.log(
        t('已備份 {mb} MB → 壓縮成 {zmb} MB · {path}', { mb: (r.bytes / 1048576).toFixed(1), zmb: (z.bytes / 1048576).toFixed(1), path: z.path }),
      );
      if (r.pruned.length) console.log(tn('清掉 {n} 份較舊的快照', r.pruned.length));
      break;
    }

    case 'cards': {
      const db = open();
      const rows = cardStatuses(db, { all: rest.includes('--all') });
      console.log('\n' + t('信用卡繳款') + '\n');
      for (const c of rows) {
        const owe = c.outstanding > 0n ? D.format(c.outstanding, 0) : '—';
        const when = c.nextDue ? t('{date} (剩 {n} 天)', { date: c.nextDue, n: c.daysToDue ?? '' }) : t('未設繳款日');
        const state = c.outstanding <= 0n ? '' : c.scheduled ? t('已排定 {date}', { date: c.scheduled.date }) : t('⚠ 未登記繳款');
        // Balance and next debit differ whenever a plan is running.
        const next =
          c.nextPayment !== null && c.nextPayment > 0n && c.nextPayment !== c.outstanding
            ? t('下期 {amount}', { amount: D.format(c.nextPayment, 0) })
            : '';
        console.log(
          `  ${c.name.slice(0, 20).padEnd(22)} ${owe.padStart(9)} ${c.currency}  ${when.padEnd(26)} ${next.padEnd(16)} ${state}`,
        );
      }
      db.close();
      break;
    }
    case 'reconcile': {
      const file = rest[0];
      if (!file) {
        console.error(t('用法：npm run reconcile -- <statement.json>'));
        console.error(t('格式：{ "accountId": 67, "from": "2026-07-01", "to": "2026-07-31",'));
        console.error(t('        "lines": [ { "date": "2026-07-05", "amount": "1250", "description": "全聯" } ] }'));
        process.exitCode = 1;
        break;
      }
      const db = open();
      const spec = JSON.parse(readFileSync(file, 'utf8')) as
        | Parameters<typeof reconcile>[1]
        | Parameters<typeof reconcileInstalments>[1];
      // An instalment statement bills one period of each plan, so it is matched
      // on plans rather than on lines. `plans` in the file picks that path.
      console.log(
        'plans' in spec
          ? formatInstalments(reconcileInstalments(db, spec))
          : formatReconcile(reconcile(db, spec)),
      );
      db.close();
      break;
    }
    case 'tdcc': {
      // npm run tdcc -- FILE [FILE] [--password-file F]   (read-only: compares, writes nothing)
      const T = await import('./tdcc.js');
      const files = rest.filter((r, i) => !r.startsWith('-') && rest[i - 1] !== '--password-file');
      if (!files.length) {
        console.error(t('用法: npm run tdcc -- <集保存摺.pdf> [第二份.pdf] [--password-file 檔案]'));
        process.exitCode = 1;
        break;
      }
      const pwFile = flagValue(rest, '--password-file');
      // The password is read here and handed to pdftotext; it is never printed.
      const password = pwFile ? readFileSync(pwFile, 'utf8').replace(/[\r\n]/g, '') : null;
      const books: import('./tdcc.js').Passbook[] = [];
      try {
        for (const f of files) books.push(T.passbookFromBytes(readFileSync(f), password));
      } catch (e) {
        console.error(`✗ ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 1;
        break;
      }
      const db = open();
      try {
        const r = T.formatPassbookCheck(db, books);
        console.log(r.text);
        if (!r.ok) process.exitCode = 1;
      } finally {
        db.close();
      }
      break;
    }
    case 'statement': {
      // npm run statement -- FILE [--account ID | --account LAST4=ID]... [--password-file F] [--slack N] [--dry-run]
      // npm run statement -- --undo BATCH
      const S = await import('./statement-import.js');
      const undo = flagValue(rest, '--undo');
      if (undo) {
        const db = open();
        const r = S.undoStatementBatch(db, Number(undo));
        db.close();
        console.log(r.ok ? t('已撤銷第 {batch} 批，刪除 {n} 筆', { batch: undo, n: r.removed ?? 0 }) : `✗ ${r.error}`);
        if (!r.ok) process.exitCode = 1;
        break;
      }
      const valued = new Set(['--account', '--password-file', '--slack']);
      const file = rest.find((r, i) => !r.startsWith('-') && !valued.has(rest[i - 1] ?? ''));
      if (!file) {
        console.error(t('用法: npm run statement -- <帳單.pdf|.txt> [--account 帳戶ID | --account 末四碼=帳戶ID]... [--password-file 檔案] [--slack 天數] [--dry-run]'));
        console.error(t('      npm run statement -- --undo <批號>'));
        process.exitCode = 1;
        break;
      }
      const accounts: Record<string, number> = {};
      rest.forEach((r, i) => {
        if (r !== '--account' || !rest[i + 1]) return;
        const v = rest[i + 1]!;
        const m = /^(\d{4})=(\d+)$/.exec(v);
        if (m) accounts[m[1]!] = Number(m[2]);
        else if (/^\d+$/.test(v)) accounts['*'] = Number(v);
        else throw new Error(t('--account {value}：要寫帳戶 ID，或「末四碼=帳戶ID」', { value: v }));
      });
      const pwFile = flagValue(rest, '--password-file');
      // The password is read here and handed to pdftotext; it is never printed.
      const password = pwFile ? readFileSync(pwFile, 'utf8').replace(/[\r\n]/g, '') : null;
      let statement: import('./statements/index.js').ParsedStatement;
      try {
        statement = S.statementFromBytes(readFileSync(file), password).statement;
      } catch (e) {
        console.error(`✗ ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 1;
        break;
      }
      const db = open();
      try {
        const plan = S.planStatement(db, statement, { accounts, slack: flagValue(rest, '--slack') ? Number(flagValue(rest, '--slack')) : undefined });
        console.log(S.formatPlan(plan));
        // An issuer that asks for confirmation: the whole statement or nothing. Every card with lines
        // needs an account named with --account (a card account) or remembered by a confirmed import.
        const named = S.namedCards(db, plan, accounts);
        const pending = S.unconfirmedCards(db, plan, named);
        const pendingText = pending.length
          ? t('末四碼 {cards} 的帳戶還沒確認，整份帳單都不新增。', { cards: pending.join(listSep()) }) + '\n' + t('命令列請用 --account 末四碼=帳戶ID 指定每張卡的帳戶，或加 --dry-run 只看結果。')
          : '';
        // The autopay follows the statement as on a web upload (autopay.ts decides; undo leaves it),
        // but only when every card's account is named with --account in this run.
        // An issuer that asks for confirmation changes it only on the web's 套用對應.
        const A = await import('./autopay.js');
        const autopay = (dryRun: boolean) => {
          if (S.confirmOnly(plan)) {
            console.log('\n' + t('這家銀行的帳單，自扣只在網頁 /import/statement 確認卡片帳戶、按「套用對應」時更新；命令列不會改。'));
            return;
          }
          // Only accounts named in this run: a guess matches lines by date and amount, not the card,
          // and an import remembers it, so a remembered mapping is no proof of the card either.
          const unnamed = plan.cards.filter((c) => !named.has(c.last4)).map((c) => c.last4);
          if (unnamed.length) {
            console.log('\n' + t('末四碼 {cards} 沒有用 --account 指定帳戶，自扣沒有更新：要更新自扣，請用 --account 末四碼=帳戶ID 指定每張卡。', { cards: unnamed.join(listSep()) }));
            return;
          }
          const r = dryRun ? A.planAutopay(db, plan) : db.transaction(() => A.applyAutopay(db, plan))();
          console.log('\n' + A.formatAutopay(r, plan.statement.closingBalance, dryRun));
        };
        if (rest.includes('--dry-run')) {
          if (pendingText) console.log('\n' + pendingText);
          else autopay(true);
          break;
        }
        if (pendingText) {
          console.error('\n✗ ' + pendingText);
          process.exitCode = 1;
          break;
        }
        const take = plan.lines.filter((p) => p.proposal?.ticked && p.accountId !== null).map((p) => p.line.index);
        if (!take.length) {
          console.log('\n' + t('沒有要新增的明細。'));
          autopay(false);
          break;
        }
        if (!plan.totalsOk) {
          console.error('\n' + t('✗ 明細加總跟帳單對不起來，不自動新增。請到網頁 /import/statement 逐筆勾選，或加 --dry-run 只看結果。'));
          process.exitCode = 1;
          break;
        }
        const r = S.commitStatement(db, plan, { take, fileName: basename(file), named });
        if (!r.ok) {
          console.error(`\n✗ ${r.error}`);
          process.exitCode = 1;
        } else {
          console.log('\n' + t('已新增 {n} 筆（第 {batch} 批）。撤銷：npm run statement -- --undo {batch}', { n: r.written ?? 0, batch: r.batchId ?? 0 }));
          autopay(false);
        }
      } finally {
        db.close();
      }
      break;
    }
    case 'dividends': {
      const db = open();
      const r = await refreshDividendsAll(db, { verbose: true });
      console.log('\n' + t('除息事件：Yahoo {yahoo} 筆 · 預告表 {announced} 筆 · 失敗 {failed} 筆', { yahoo: r.yahoo, announced: r.announced, failed: r.failed.length }));
      db.close();
      break;
    }
    case 'calendar': {
      const db = open();
      const rows = dividendCalendar(db);
      const { overall } = payLags(db);
      const flight = rows.filter((r) => r.status === 'in_flight');
      const soon = rows.filter((r) => r.status === 'upcoming');
      const show = (title: string, list: typeof rows) => {
        if (!list.length) return;
        console.log(`\n${title}`);
        for (const r of list)
          console.log(
            `  ${r.exDate}  ${r.security.slice(0, 16).padEnd(18)} ` +
              t('{shares} 股 × {perShare} = {cash}', { shares: D.format(r.shares, 0).padStart(8), perShare: D.format(r.cashPerShare, 4).padStart(9), cash: D.format(r.cash, 0).padStart(9) }) +
              (r.bonusShares > 0n ? ' ' + t('+ 配股 {n} 股', { n: D.format(r.bonusShares, 0) }) : '') +
              '  ' + t('預計 {date}', { date: r.estimatedPayDate ?? '—' }) +
              (r.lagSamples
                ? ' ' + t('({days} 天/{n} 次)', { days: r.lagDays ?? '', n: r.lagSamples })
                : r.lagDays !== null ? ' ' + t('(全體中位 {days} 天)', { days: r.lagDays }) : ''),
          );
        const sum = list.reduce((s, r) => s + r.cash, 0n);
        console.log(`  ${t('合計').padEnd(26)} ${D.format(sum, 0).padStart(29)}`);
      };
      show(t('已除息、還沒入帳'), flight);
      show(t('尚未除息'), soon);
      const un = rows.filter((r) => r.status === 'unmatched');
      if (un.length) {
        console.log('\n' + tn('對不到入帳紀錄（除息超過 120 天）{n} 筆 —— 多半是記在別的帳戶或沒記到', un.length));
        for (const r of un.slice(0, 12))
          console.log(`  ${r.exDate}  ${r.security.slice(0, 16).padEnd(18)} ` + t('約 {amount}', { amount: D.format(r.cash, 0).padStart(9) }));
        if (un.length > 12) console.log('  ' + tn('⋯ 另外 {n} 筆', un.length - 12));
      }
      console.log('\n' + tn('入帳落差中位數（全體）{days} 天，來自你自己的 {n} 筆已入帳紀錄', rows.filter((r) => r.received).length, { days: overall ?? '—' }));
      db.close();
      break;
    }
    case 'attribution': {
      const db = open();
      console.log(t('配息歸屬檢查（發到銀行帳戶、持有帳戶上看不到的那些）') + '\n');
      console.log('  ' + t('來源 ✓ = AceMoney 的 dividend 標記（確定）  ~ = 靠帳戶＋金額區間比對（推測）') + '\n');
      for (const c of checkAttribution(db)) {
        console.log(
          `  ${c.source === 'trades' ? '✓' : '~'} ${(c.security ?? c.rule).slice(0, 24).padEnd(26)}` +
            tn('{n} 筆', c.matched, { n: String(c.matched).padStart(3) }) + `  ${D.format(c.total, 2).padStart(11)} ${c.currency}` +
            `  ${c.first ?? '—'} ~ ${c.last ?? '—'}`,
        );
        if (c.missingMonths.length)
          console.log('      ' + t('⚠ 這些月份沒對到：{list} —— 該月該帳戶只有一筆入帳，分不出是哪一檔，寧可不算', { list: c.missingMonths.join(listSep()) }));
        if (c.ambiguous) console.log('      ' + tn('⚠ {n} 筆同時被多條規則認領 —— 區間重疊', c.ambiguous));
      }
      db.close();
      break;
    }
    case 'pension': {
      const db = open();
      console.log('\n' + t('勞退個人專戶（勞保局個人專戶查詢）') + '\n');
      let total = D.ZERO;
      for (const p of checkPension(db)) {
        total += p.value;
        const yrs = (p.seniorityMonths / 12).toFixed(1);
        console.log(`  ${p.name}   ` + t('資料截止 {date} · 提繳年資 {years} 年', { date: p.asOf, years: yrs }));
        console.log('     ' + t('提繳累計 {amount}', { amount: D.format(p.contributions, 0).padStart(11) }));
        console.log(
          '     ' + t('收益累計 {amount}   累積報酬 {pct}%', { amount: D.format(p.earnings, 0).padStart(11), pct: (Number(D.toString(p.totalReturn, 6)) * 100).toFixed(1) }),
        );
        console.log('     ' + t('對帳單價值 {amount}', { amount: D.format(p.statement, 0).padStart(9) }) +
          (p.since !== D.ZERO ? '  ' + t('＋ 對帳單後又繳 {amount}', { amount: D.format(p.since, 0) }) : ''));
        console.log('     ' + t('目前價值 {amount}', { amount: D.format(p.value, 0).padStart(11) }));
        if (p.untracked)
          console.log('     ' + t('⚠ 帳本沒有這一側的月明細 —— 沒有任何銀行帳戶會扣到它，只能靠對帳單'));
        else if (p.drift !== D.ZERO)
          console.log('     ' + t('⚠ 帳本到 {date} 累計 {ledger}，與對帳單差 {drift} —— 可能漏記或重複記', { date: p.asOf, ledger: D.format(p.ledgerContributions, 0), drift: D.format(p.drift, 0) }));
        else console.log('     ' + t('✓ 帳本到 {date} 的提繳與對帳單一分不差', { date: p.asOf }));
        console.log();
      }
      console.log('  ' + t('兩個帳戶合計 {amount} TWD', { amount: D.format(total, 0) }));
      console.log('\n  ' + t('提繳是自己的錢、收益是基金賺的，勞保局分開給，這裡也分開列。'));
      console.log('  ' + t('兩側累積報酬差很多通常不是基金不同 —— 是開始提繳的年份不同。'));
      db.close();
      break;
    }
    case 'policyfunds': {
      const db = open();
      console.log('\n' + t('保單內標的對帳（保險公司 App 的標的明細）') + '\n');
      for (const line of checkPolicyFunds(db)) console.log('  ' + line);
      console.log(
        '\n  ' + t('百分比與保險公司不同是正常的：保險公司的分母常是「持有成本」（現有單位 × 原始均價），\n  已經為了月撥回贖掉的那些單位的成本不算在內；app 的分母是實際匯進去的現金。'),
      );
      db.close();
      break;
    }
    case 'policies': {
      const db = open();
      const f = (d: D.Dec) => D.format(d, 0).padStart(11);
      const pct = (d: D.Dec) => ((Number(D.toString(d, 6)) * 100).toFixed(1) + '%').padStart(8);
      console.log(
        `\n${pad(tc('cli', '保單'), 26)}${head(t('保費'), 11)}${head(t('已領現金'), 11)}${head(t('保單內增值'), 11)}` +
          `${head(t('目前價值'), 11)}${head(t('總報酬'), 11)}${head(t('單純'), 8)}${'XIRR'.padStart(9)}`,
      );
      for (const p of policyPerformance(db)) {
        console.log(
          `${pad(p.name, 26)}${f(p.premiums)}${f(p.received)}${f(p.accrued)}` +
            `${p.value === D.ZERO ? head(t('已結清'), 11) : f(p.value)}${f(p.gain)}${pct(p.simple)}` +
            `${(p.xirr === null ? 'n/a' : (p.xirr * 100).toFixed(2) + '%').padStart(9)}  ${p.currency}`,
        );
      }
      console.log('\n' + t('恆等式檢查：保費 + 保單內收入 + 保單內費用 − 轉出 = 餘額'));
      let bad = 0;
      for (const c of checkPolicyIdentity(db)) {
        if (c.gap === D.ZERO) continue;
        if (c.marked) {
          console.log(`  · ${pad(c.name, 26)} ` + t('差 {gap} —— 價值取自對帳單估值，算式本來就不需要相符', { gap: D.format(c.gap, 2).padStart(12) }));
          continue;
        }
        bad++;
        console.log(`  ✗ ${pad(c.name, 26)} ` + t('差 {gap} —— 該保單的 XIRR 不可信', { gap: D.format(c.gap, 2).padStart(12) }));
      }
      console.log('  ' + (bad ? tn('共 {n} 筆不符', bad) : t('全部相符 —— 保單帳戶上的收入確實都累積在保單裡，沒有出金')));
      db.close();
      break;
    }
    case 'baseline': {
      const db2 = open();
      const before = baselineInfo(db2);
      const info = cutBaseline(db2, { note: process.argv[3] ?? undefined });
      db2.close();
      if (before) console.log(tn('原本的基準：{date}（{n} 個帳戶，切於 {cut}）', before.accounts, { date: before.asOf, cut: before.cutAt.slice(0, 10) }));
      console.log(tn('新的基準：{date} · {n} 個帳戶', info.accounts, { date: info.asOf }));
      console.log(t('之後 npm run verify 比對的是這一份，不再是 AceMoney 的 CSV。'));
      console.log(t('改到基準日之前的交易、或刪掉一筆，都會讓它變紅 —— 那是刻意的。確認無誤後再跑一次這個指令重切。'));
      break;
    }

    case 'verify': {
      // Prefer the frozen baseline once one exists: the CSV proves the
      // migration, the baseline is the test that keeps working afterwards.
      const dbB = open();
      const bl = checkBaseline(dbB);
      dbB.close();
      if (bl) {
        console.log(t('基準對帳（{date} 的餘額）：{ok} 個相符，{bad} 個不符', { date: bl.info.asOf, ok: bl.checked - bl.mismatched.length, bad: bl.mismatched.length }));
        for (const m of bl.mismatched) {
          console.log(
            `  ${pad(m.account.slice(0, 26), 28)} ` +
              t('現在 {actual}  基準 {expected}  差 {delta}', { actual: D.format(m.actual, 2).padStart(15), expected: D.format(m.expected, 2).padStart(15), delta: D.format(m.delta, 2) }),
          );
        }
        if (bl.added.length) console.log(tn('（新增帳戶 {n} 個，不在基準裡：{list}）', bl.added.length, { list: bl.added.join(listSep()) }));
        if (bl.missing.length) console.log(t('⚠ 基準裡有但現在查無的帳戶：{list}', { list: bl.missing.join(listSep()) }));
        if (bl.mismatched.length) console.log('  ' + t('改過基準日之前的歷史就會這樣。確認是你自己改的，就跑 npm run baseline 重切。'));
        // A regression, so the exit code says so: CI and `npm test` read nothing else.
        if (bl.mismatched.length || bl.missing.length) process.exitCode = 1;
        console.log('');
      }
      // The user's own balance assertions (statement balances): the ledger has
      // to agree with the bank, not only with itself.
      {
        const dbA = open();
        const a = checkAssertions(dbA);
        dbA.close();
        if (a.checked) {
          console.log(t('餘額核對（對帳單）：{ok} 筆相符，{bad} 筆不符', { ok: a.passing, bad: a.failing.length }));
          for (const f of a.failing) {
            console.log(
              `  ${pad(f.account.slice(0, 26), 28)} ${f.date}  ` +
                t('帳本 {actual}  對帳單 {expected}  差 {delta}', { actual: D.format(f.actual, 2).padStart(15), expected: D.format(f.expected, 2).padStart(15), delta: D.format(f.delta, 2) }),
            );
          }
          if (a.failing.length) {
            console.log('  ' + t('帳本跟對帳單對不上：漏記、重記或打錯。帳本健康度頁（/health）列出該查的那段交易。'));
            process.exitCode = 1;
          }
          console.log('');
        }
      }
      const v = verify();
      if (v.skipped) {
        console.log(t('AceMoney 對帳：略過（沒有 {file}，這本帳不是從 AceMoney 匯入的）', { file: v.skipped }));
      } else {
        console.log(t('帳本對帳：{ok} 筆相符，{bad} 筆不符', { ok: v.matched, bad: v.mismatched.length }));
        if (v.appEntries) console.log(tn('（另有 {n} 筆在本 app 記的帳，不列入對帳 — CSV 匯出時它們還不存在）', v.appEntries));
        if (v.adopted) console.log(tn('（{n} 筆匯入後在本 app 修改過，仍列入對帳）', v.adopted));
        for (const m of v.mismatched) {
          console.log(`  ${pad(m.account.slice(0, 26), 28)} ` + t('算出 {computed}  AceMoney {printed}  差 {delta}', { computed: m.computed.padStart(15), printed: m.printed.padStart(15), delta: m.delta }));
        }
        if (v.unmatchedRows.length) console.log(t('CSV 有但帳本查無：{list}', { list: v.unmatchedRows.join(listSep()) }));
      }

      // Two ways to compute today's net worth, and they must agree.
      //
      // They did not: the curve applied the bond marks and the bank-reported
      // mortgage balance and the tile did not, the tile counted pre-entered
      // credit-card payments dated up to a week ahead, and the tile dropped
      // closed accounts that still held money. Over a million apart on the same
      // page, and nothing said so.
      {
        const db2 = open();
        const tile = netWorthFrom(db2).total;
        const last = netWorthCurve(db2).at(-1);
        db2.close();
        const gap = last ? tile - last.total : D.ZERO;
        if (last && gap !== D.ZERO) {
          console.log(
            t('淨資產對帳：總覽 {tile} vs 淨值曲線最後一點 {curve}  差 {gap}', { tile: D.format(tile, 2), curve: D.format(last.total, 2), gap: D.format(gap, 2) }),
          );
          process.exitCode = 1;
        } else if (last) {
          console.log(t('淨資產對帳：總覽與淨值曲線最後一點相符（{total}）', { total: D.format(tile, 0) }));
        }
      }

      // AceMoney differences are informational: once the app is the system of record every
      // deliberate edit shows up there. Only the baseline and the net-worth paths gate the exit code.
      break;
    }

    case 'export': {
      // npm run export -- --format json|csv|beancount [--out file]
      const arg = (k: string) => {
        const i = rest.indexOf(k);
        return i >= 0 ? rest[i + 1] : undefined;
      };
      const format = arg('--format') ?? 'json';
      const outFile = arg('--out');
      const db = open();
      let text: string;
      try {
        if (format === 'json') text = JSON.stringify(exportJson(db)) + '\n';
        else if (format === 'csv') text = exportTransactionsCsv(db);
        else if (format === 'beancount') text = exportBeancount(db);
        else {
          console.error(t('不認得的格式 {format}（json、csv、beancount）', { format }));
          process.exitCode = 1;
          break;
        }
      } finally {
        db.close();
      }
      if (outFile) {
        writeFileSync(outFile, text, { mode: 0o600 });
        console.error(t('已匯出 {format} → {file}（{bytes} bytes）', { format, file: outFile, bytes: Buffer.byteLength(text) }));
      } else process.stdout.write(text);
      break;
    }

    case 'import': {
      // npm run import -- --format qif|gnucash FILE [--dry-run] [--date-format mdy|dmy|ymd] [--encoding utf-8|big5|windows-1252]
      const valued = new Set(['--format', '--date-format', '--encoding', '--decimal', '--account']);
      const file = rest.find((r, i) => !r.startsWith('-') && !valued.has(rest[i - 1] ?? ''));
      if (!file) {
        console.error(t('用法: npm run import -- --format qif|gnucash <檔案> [--dry-run] [--date-format mdy|dmy|ymd] [--encoding utf-8|big5|windows-1252] [--decimal .|,] [--account 名稱]'));
        process.exitCode = 1;
        break;
      }
      const { readBook } = await import('./book-file.js');
      const B = await import('./book-import.js');
      const fmt = flagValue(rest, '--format');
      if (fmt && fmt !== 'qif' && fmt !== 'gnucash') throw new Error(t('--format 只能是 qif 或 gnucash'));
      const bytes = readFileSync(file);
      const book = readBook(bytes, {
        format: (fmt as 'qif' | 'gnucash' | undefined) ?? 'auto',
        dateFormat: flagValue(rest, '--date-format') as 'mdy' | 'dmy' | 'ymd' | undefined,
        encoding: flagValue(rest, '--encoding') as 'utf-8' | 'big5' | 'windows-1252' | undefined,
        decimal: flagValue(rest, '--decimal') as '.' | ',' | undefined,
        accountName: flagValue(rest, '--account') ?? basename(file).replace(/\.[^.]*$/, ''),
      });
      const db = open();
      try {
        const plan = B.planBook(db, book, B.defaultMapping(db, book));
        console.log(`${book.format === 'qif' ? 'QIF' : 'GnuCash'}${t('：')}${basename(file)}` +
          (book.format === 'qif'
            ? t('（{encoding}，日期 {format}{ambiguous}）', {
                encoding: book.detected.encoding ?? '', format: book.detected.dateFormat?.toUpperCase() ?? '',
                ambiguous: book.detected.dateAmbiguous ? t('，無法自動判斷，可用 --date-format 指定') : '',
              })
            : ''));
        console.log(t('來源交易 {entries}：寫入 {write}、已匯入過 {duplicates}、疑似重複 {possible}（不匯入）、不支援 {skipped}', {
          entries: plan.counts.entries, write: plan.counts.write, duplicates: plan.counts.duplicates, possible: plan.counts.possible, skipped: plan.counts.skipped,
        }));
        console.log('\n' + t('帳戶'));
        for (const a of plan.accounts)
          console.log(
            `  ${pad(a.src.path.slice(0, 40), 42)} → ` +
              (a.existing
                ? t('併入「{name}」', { name: a.existing.name })
                : t('新建「{name}」（{assetClass}，{currency}）', { name: a.choice.name, assetClass: a.choice.assetClass, currency: a.choice.currency })) +
              '  ' + t('檔案餘額 {file}  匯入後 {after}', { file: D.format(a.file, 2), after: D.format(a.before + a.change, 2) }) +
              (a.error ? `  ✗ ${a.error}` : ''),
          );
        console.log('\n' + t('分類'));
        for (const c of plan.categories) console.log(`  ${pad(c.src.path.slice(0, 40), 42)} → ${c.target || t('（未分類）')}${c.create ? t('（新建）') : ''}${c.error ? `  ✗ ${c.error}` : ''}`);
        if (book.skipped.length) {
          console.log('\n' + t('不支援、沒有匯入'));
          for (const s of book.skipped) console.log(`  ${s.ref}${t('：')}${s.reason}`);
        }
        for (const n of book.notes) console.log(`  · ${n}`);
        if (plan.errors.length) {
          console.error('\n' + t('✗ 不能匯入：{errors}（在網頁 /import/book 可以調整對應）', { errors: plan.errors.join(t('；')) }));
          process.exitCode = 1;
          break;
        }
        if (rest.includes('--dry-run')) {
          console.log('\n' + t('--dry-run：沒有寫入任何東西'));
          break;
        }
        const r = B.commitBook(db, plan, { fileName: basename(file) });
        if (!r.ok) {
          console.error(`✗ ${r.error}`);
          process.exitCode = 1;
          break;
        }
        console.log('\n' + t('已匯入第 {batch} 批，{n} 筆。對帳（檔案餘額 = 帳本變動 + 略過）：', { batch: r.batchId ?? 0, n: r.written ?? 0 }));
        for (const l of r.reconciliation ?? [])
          console.log(
            `  ${l.ok ? (l.unchecked ? '–' : '✓') : '✗'} ${pad(`${l.account}${l.security ? ` / ${l.security}` : ''}`, 40)} ` +
              t('檔案 {file}  帳本 {ledger}  略過 {skipped}  差 {diff}', { file: l.file, ledger: l.ledger, skipped: l.skipped, diff: l.diff }) +
              (l.unchecked ? t('（{reason}）', { reason: l.unchecked }) : ''),
          );
        const bad = (r.reconciliation ?? []).filter((l) => !l.ok).length;
        if (bad) {
          console.error(tn('✗ {n} 項對不上', bad));
          process.exitCode = 1;
        }
        console.log(t('撤銷整批：網頁 /import/book 的匯入紀錄。'));
      } finally {
        db.close();
      }
      break;
    }
    case 'import-json': {
      // npm run import-json -- file.json   (into an empty ledger only)
      const file = rest.find((r) => !r.startsWith('-'));
      if (!file) {
        console.error(t('用法: npm run import-json -- <匯出的 JSON 檔>'));
        process.exitCode = 1;
        break;
      }
      const dump = JSON.parse(readFileSync(file, 'utf8')) as LedgerDump;
      const db = open();
      try {
        const r = importJson(db, dump);
        console.log(t('已還原 {tables} 個資料表、{rows} 列（匯出於 {date}）', { tables: r.tables, rows: r.rows, date: dump.exportedAt }));
        if (r.migratedFrom) console.log(t('匯出檔是第 {from} 版的資料表，已依序升級到第 {to} 版', { from: r.migratedFrom, to: SCHEMA_VERSION }));
        if (r.seedWritten.length) console.log(t('種子檔寫入：{list}', { list: r.seedWritten.join(listSep()) }));
        if (r.seedKept.length) console.log(t('⚠ 種子檔已存在、沒有覆蓋：{list}', { list: r.seedKept.join(listSep()) }));
        if (r.skippedTables.length) console.log(t('⚠ 這個版本沒有的資料表，略過：{list}', { list: r.skippedTables.join(listSep()) }));
        if (r.droppedColumns.length) console.log(t('⚠ 這個版本沒有的欄位，略過：{list}', { list: r.droppedColumns.join(listSep()) }));
        console.log(t('接著跑 npm run verify：匯出檔帶著當時的對帳基準，還原正確的話全部相符。'));
      } finally {
        db.close();
      }
      break;
    }

    case 'passcode': {
      // npm run passcode               set or change (asks twice, input hidden; or one line on stdin)
      // npm run passcode -- --status   is one set, and is it long enough
      // npm run passcode -- --remove   remove it (the server then only serves loopback)
      const P = await import('./passcode.js');
      const st = P.passcodeStatus();
      if (rest.includes('--status')) {
        console.log(
          st.set
            ? t('已設通行碼（{where}）', { where: st.source === 'env' ? 'LEDGER_PASSCODE' : P.passcodeFile() }) +
                (st.weak ? t('，少於 {n} 個字：建議換一組', { n: P.MIN_PASSCODE_LENGTH }) : '')
            : t('沒有設通行碼'),
        );
        break;
      }
      if (rest.includes('--remove')) {
        console.log(P.removePasscode() ? t('已刪除 {file}；重新啟動伺服器後只能從本機連線', { file: P.passcodeFile() }) : t('沒有通行碼檔'));
        break;
      }
      if (st.source === 'env') {
        console.error(t('通行碼由環境變數 LEDGER_PASSCODE 設定：改那裡再重新啟動伺服器。'));
        process.exitCode = 1;
        break;
      }
      const next = await readSecret(t('新的通行碼：'));
      const again = process.stdin.isTTY ? await readSecret(t('再輸入一次：')) : next;
      if (next !== again) {
        console.error(t('兩次輸入不一樣，沒有改。'));
        process.exitCode = 1;
        break;
      }
      const r = P.setPasscode(next);
      if (!r.ok) {
        console.error(t('沒有改：{error}', { error: r.error }));
        process.exitCode = 1;
        break;
      }
      console.log(t('已存成 scrypt 雜湊：{file}（0600）。重新啟動伺服器後生效，所有裝置要重新登入。', { file: P.passcodeFile() }));
      break;
    }

    default:
      console.log(t('用法: tsx src/cli.ts <seed|refresh|export|import-json|backfill|networth|alloc|curve|perf|income|loans|bonds|backup|verify> [--verbose]'));
      process.exitCode = 1;
  }
}

main().catch((e) => {
  // A refused migration is an instruction to the user, not a crash.
  console.error(e instanceof MigrationError ? `\n  ${e.message.replace(/\n/g, '\n  ')}\n` : e);
  process.exit(1);
});
