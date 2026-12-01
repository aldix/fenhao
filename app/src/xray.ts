/**
 * Whole-book checks: the questions that only have an answer once everything is
 * added up.
 *
 * The idea is lifted from Ghostfolio's X-ray, but not its thresholds. Every rule
 * there is the same shape -- compute a ratio, compare it with a configurable
 * limit, print the actual number in the message -- and that shape is worth
 * copying because it is an assertion you can audit, not a score you have to
 * trust. Its numbers are not: an 78-82% equity band is a rebalancing rule for an
 * index investor, and a household book can hold employee grants with no cost, a
 * rosca, several mortgages and a stack of insurance policies.
 *
 * Findings state what is measured. They do not say what to do about it -- that
 * is the owner's call, and 投顧 without a licence is a criminal offence in Taiwan.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { array, loadSeed, object, record, str, type Spec } from './seedfile.js';
import { fxTable, netWorthFrom } from './networth.js';
import { baseCurrency, baseName } from './base-currency.js';
import { listSep, t, tn } from './i18n/index.js';

export type Verdict = 'ok' | 'flag' | 'unknown';

export interface Slice {
  label: string;
  base: D.Dec;
  /** Share of the finding's own denominator, 0..1. */
  share: D.Dec;
  flagged: boolean;
  note?: string;
}

export interface Finding {
  key: string;
  title: string;
  verdict: Verdict;
  /** The measured number, already worded. */
  headline: string;
  /** What it was compared against, or '' for the informational ones. */
  threshold: string;
  /** How the number was arrived at. Shown, not hidden. */
  how: string;
  slices: Slice[];
  caveat?: string;
}

/**
 * Deposit insurance is per depositor per institution, so the grouping has to be
 * the institution and not the account -- a bank's digital-only brand and its
 * main brand are one bank sharing one limit, and reading them as two would report headroom that does not
 * exist. Written out rather than derived from the name because the two that
 * matter are exactly the ones a prefix match gets wrong.
 *
 * Nothing here is guessed. An account this map does not name lands in 待確認 and
 * is left out of every total, which is the honest answer for an account named
 * like 銀行_台幣定存: the name does not say which bank holds it.
 */
const XRAY_SEED: Spec<{ institutions: Record<string, string>; outsideDomestic: string[] }> = object({
  institutions: record(str),
  outsideDomestic: array(str),
});

/**
 * Which institution holds each cash account (`institutions`: account name →
 * insured institution), and which accounts are held abroad where the domestic
 * scheme does not apply (`outsideDomestic`). From `$LEDGER_HOME/seed/xray.json`.
 */
export function loadXraySeed(): { institutions: Record<string, string>; outsideDomestic: string[] } {
  return loadSeed('xray', XRAY_SEED, { institutions: {}, outsideDomestic: [] });
}

/** NT$3,000,000 per depositor per insured institution, principal and interest,
 *  TWD and foreign-currency deposits together. Raised to this level 2011-01-01.
 *  https://www.cdic.gov.tw/  The limit is in TWD whatever the ledger's base
 *  currency; it is converted at today's rate before it is compared. */
const CDIC_LIMIT_TWD = D.parse('3000000');

/** Held, but not something a reallocation decision can reach: the house, the
 *  labour pension, the rosca, and plain cash. */
// Codes come from the asset_classes table -- 'real_estate', not 'property'. The
// first draft guessed and the house stayed in, which overstated TWD instead of
// letting USD show at its true share: a house-sized mistake hiding inside a
// plausible number.
const NON_TRADEABLE = new Set(['real_estate', 'pension', 'rosca', 'cash', 'loan', 'credit']);

const CURRENCY_MAX = D.parse('0.5');
const FEE_MAX = D.parse('0.01');

function shareOf(part: D.Dec, whole: D.Dec): D.Dec {
  return whole === D.ZERO ? D.ZERO : D.div(part, whole);
}

function pct(v: D.Dec, dp = 1): string {
  return D.format(D.mul(v, D.parse('100')), dp) + '%';
}

export function xray(db: DB): Finding[] {
  const nw = netWorthFrom(db);
  const fx = fxTable(db);
  const BASE = baseCurrency(db);
  const out: Finding[] = [];

  // Rule 4 of CLAUDE.md, at the top of the page rather than buried in it: a
  // position that could not be converted is missing from every ratio below, and
  // a concentration figure computed over an incomplete denominator is worse than
  // no figure at all.
  if (nw.unconverted.length) {
    out.push({
      key: 'unconverted',
      title: t('有部位換不了匯，下面的比例都不完整'),
      verdict: 'unknown',
      headline: tn('{n} 種幣別沒有匯率', nw.unconverted.length),
      threshold: '',
      how: t('netWorthFrom() 回報的 unconverted。缺匯率的部位不會被當成 0，但也進不了分母。'),
      slices: nw.unconverted.map((u) => ({
        label: u.currency,
        base: D.ZERO,
        share: D.ZERO,
        flagged: true,
        note: tn('原幣 {amount}，{n} 個帳戶', u.accounts, { amount: D.format(u.native, 2) }),
      })),
    });
  }

  // --- 幣別集中度 -----------------------------------------------------------
  // Assets only. Netting the mortgages off would answer a different question:
  // the debt is TWD, so including it would show the TWD share rising as the
  // loans grow, which is not what "how much of what I own is in one currency"
  // means.
  const assets = nw.positions.filter((p) => p.base > D.ZERO);
  const assetTotal = D.sum(assets.map((p) => p.base));
  const byCurrency = new Map<string, D.Dec>();
  for (const p of assets) byCurrency.set(p.currency, (byCurrency.get(p.currency) ?? D.ZERO) + p.base);
  const curRows = [...byCurrency].sort((a, b) => (b[1] > a[1] ? 1 : -1));
  const topCur = curRows[0];
  const topCurShare = topCur ? shareOf(topCur[1], assetTotal) : D.ZERO;
  out.push({
    key: 'currency',
    title: t('幣別集中度'),
    verdict: topCurShare > CURRENCY_MAX ? 'flag' : 'ok',
    headline: topCur ? t('最大是 {name}，佔 {pct}', { name: topCur[0], pct: pct(topCurShare) }) : t('沒有部位'),
    threshold: t('門檻 {pct}', { pct: pct(CURRENCY_MAX, 0) }),
    how: t('全部資產部位（含現金與持股，不扣負債）合計 {amount} {base}，按各部位自己的幣別分組。', { amount: D.format(assetTotal, 0), base: BASE }),
    slices: curRows.map(([c, v]) => ({
      label: c,
      base: v,
      share: shareOf(v, assetTotal),
      flagged: shareOf(v, assetTotal) > CURRENCY_MAX,
    })),
    caveat:
      t('換算用的是今天的匯率。這條看的是「資產以什麼幣別計價」，不是匯率避險部位 —— 外幣計價的保單與結構型商品都算在它們自己的幣別。'),
  });

  // The same ratio over a different denominator, because the two disagree and
  // both are true: a house is a large block of TWD that cannot be moved, and it
  // can hold the whole-book TWD share near half while the part that can actually
  // be reallocated is mostly USD. One number would have hidden whichever question
  // was not being asked.
  const investable = assets.filter((p) => !NON_TRADEABLE.has(p.assetClass));
  const houseCurrencies = [...new Set(assets.filter((p) => p.assetClass === 'real_estate').map((p) => p.currency))];
  const houseCurrency = houseCurrencies.length === 1 ? houseCurrencies[0]! : BASE;
  const invTotal = D.sum(investable.map((p) => p.base));
  const invByCurrency = new Map<string, D.Dec>();
  for (const p of investable) invByCurrency.set(p.currency, (invByCurrency.get(p.currency) ?? D.ZERO) + p.base);
  const invRows = [...invByCurrency].sort((a, b) => (b[1] > a[1] ? 1 : -1));
  const topInv = invRows[0];
  const topInvShare = topInv ? shareOf(topInv[1], invTotal) : D.ZERO;
  out.push({
    key: 'currency-investable',
    title: t('幣別集中度（只算投資部位）'),
    verdict: topInvShare > CURRENCY_MAX ? 'flag' : 'ok',
    headline: topInv ? t('最大是 {name}，佔 {pct}', { name: topInv[0], pct: pct(topInvShare) }) : t('沒有部位'),
    threshold: t('門檻 {pct}', { pct: pct(CURRENCY_MAX, 0) }),
    how:
      t('扣掉不動產、退休金、現金與互助會之後的 {amount} {base}。', { amount: D.format(invTotal, 0), base: BASE }) +
      t('上面那條含房子，房子是 {currency} 計價又動不了，會把{name}的比重撐起來。', { currency: houseCurrency, name: baseName(houseCurrency) }),
    slices: invRows.map(([c, v]) => ({
      label: c,
      base: v,
      share: shareOf(v, invTotal),
      flagged: shareOf(v, invTotal) > CURRENCY_MAX,
    })),
  });

  // --- 存款保險 -------------------------------------------------------------
  const cashAccounts = db
    .prepare(
      `SELECT id, name, currency FROM accounts
        WHERE asset_class = 'cash' AND is_closed = 0 AND deposit = 1`,
    )
    .all() as Array<{ id: number; name: string; currency: string }>;
  const cashByAccount = new Map(nw.positions.map((p) => [p.accountId, p.base]));
  const byInstitution = new Map<string, D.Dec>();
  const offshore: Slice[] = [];
  const unplaced: Slice[] = [];
  const placement = loadXraySeed();
  const institutionOf = new Map(Object.entries(placement.institutions));
  const outsideDomestic = new Set(placement.outsideDomestic);
  for (const a of cashAccounts) {
    const v = cashByAccount.get(a.id) ?? D.ZERO;
    if (v <= D.ZERO) continue;
    const inst = institutionOf.get(a.name);
    if (inst) byInstitution.set(inst, (byInstitution.get(inst) ?? D.ZERO) + v);
    else if (outsideDomestic.has(a.name))
      offshore.push({ label: a.name, base: v, share: D.ZERO, flagged: false, note: t('境外，不適用台灣存保') });
    else unplaced.push({ label: a.name, base: v, share: D.ZERO, flagged: true, note: t('認不出是哪家機構') });
  }
  const instRows = [...byInstitution].sort((a, b) => (b[1] > a[1] ? 1 : -1));
  // The limit in the base currency. Without a TWD rate it cannot be compared
  // (rule 2): nothing is flagged and the verdict is unknown.
  const twdRate = fx.get('TWD');
  const CDIC_LIMIT = twdRate ? D.mul(CDIC_LIMIT_TWD, twdRate) : null;
  const over = CDIC_LIMIT === null ? [] : instRows.filter(([, v]) => v > CDIC_LIMIT);
  const limitText =
    t('每人每家 {amount} TWD', { amount: D.format(CDIC_LIMIT_TWD, 0) }) +
    (BASE === 'TWD' ? '' : CDIC_LIMIT === null ? t('（沒有 TWD 匯率，無法比較）') : t('（約 {amount} {base}）', { amount: D.format(CDIC_LIMIT, 0), base: BASE }));
  out.push({
    key: 'cdic',
    title: t('存款保險（台灣機構）'),
    verdict: unplaced.length || CDIC_LIMIT === null ? 'unknown' : over.length ? 'flag' : 'ok',
    headline: over.length
      ? tn('{n} 家超過保額，合計超出 {amount} {base}', over.length, { amount: D.format(D.sum(over.map(([, v]) => v - CDIC_LIMIT!)), 0), base: BASE })
      : CDIC_LIMIT === null
        ? t('沒有 TWD 匯率，無法跟保額比較')
        : t('每家都在保額內'),
    threshold: limitText,
    how: t('存款保險是「每一存款人在同一家要保機構」計算，本金加利息、台幣加外幣一起算，不同機構分開計算。所以這裡按機構分組，不是按帳戶 —— 同一家銀行的數位品牌與本行共用一個額度。'),
    slices: [
      ...instRows.map(([k, v]) => ({
        label: k,
        base: v,
        share: CDIC_LIMIT === null ? D.ZERO : shareOf(v, CDIC_LIMIT),
        flagged: CDIC_LIMIT !== null && v > CDIC_LIMIT,
        note: CDIC_LIMIT !== null && v > CDIC_LIMIT ? t('超出 {amount}', { amount: D.format(v - CDIC_LIMIT, 0) }) : undefined,
      })),
      ...offshore,
      ...unplaced,
    ],
    caveat:
      t('算的是今天的餘額。已經排定但還沒發生的轉出不會扣掉 —— 一筆下週要付掉的錢，今天確實還在那家銀行裡。') +
      (unplaced.length
        ? t('　{names} 沒有列進任何一家的合計 —— 帳戶名稱看不出機構，猜一個會給出假的餘裕。在 LEDGER_HOME 的 seed/xray.json 的 institutions 指定每個帳戶屬於哪家機構（境外帳戶列在 outsideDomestic），它就會算進那家的合計；格式見 examples/seed/xray.example.json。', { names: unplaced.map((u) => u.label).join(listSep()) })
        : ''),
  });

  // --- 費用比率 -------------------------------------------------------------
  // commission carries 手續費 on a buy and 手續費 + 交易稅 on a sell, which is
  // what actually left the account either way.
  const feeRows = db
    .prepare(
      `SELECT tr.commission AS fee, a.currency AS currency
         FROM trades tr
         JOIN transactions t ON t.id = tr.transaction_id
         JOIN accounts a ON a.id = t.account_id
        WHERE tr.commission IS NOT NULL AND tr.commission != '' AND t.bill_id IS NULL`,
    )
    .all() as Array<{ fee: string; currency: string }>;
  let fees = D.ZERO;
  const feeByCurrency = new Map<string, D.Dec>();
  let feeUnconverted = 0;
  for (const r of feeRows) {
    const v = D.parse(r.fee);
    if (v === D.ZERO) continue;
    feeByCurrency.set(r.currency, (feeByCurrency.get(r.currency) ?? D.ZERO) + v);
    if (r.currency === BASE) fees += v;
    else {
      const rate = fx.get(r.currency);
      if (rate) fees += D.mul(v, rate);
      else feeUnconverted++;
    }
  }
  // Against invested capital, not against market value: a fee is paid out of what
  // went in, and measuring it against a number that has since tripled would say
  // the fees shrank when nothing about them changed.
  const invested = D.sum(
    (
      db
        .prepare(
          `SELECT t.amount AS minor, a.currency AS currency
             FROM transactions t JOIN accounts a ON a.id = t.account_id
            WHERE t.type = 'transfer' AND t.bill_id IS NULL
              AND t.to_account_id IN (SELECT id FROM accounts WHERE asset_class IN
                    ('equity', 'fund', 'bond', 'structured'))`,
        )
        .all() as Array<{ minor: number; currency: string }>
    ).map((r) => {
      const v = D.fromMinor(r.minor);
      if (r.currency === BASE) return v;
      const rate = fx.get(r.currency);
      if (rate) return D.mul(v, rate);
      // Left out of the denominator, which makes the ratio look worse than it
      // is -- so it counts towards the same 'unknown' verdict as an unconverted fee.
      feeUnconverted++;
      return D.ZERO;
    }),
  );
  const feeRatio = shareOf(fees, invested);
  out.push({
    key: 'fees',
    title: t('交易成本比率'),
    verdict: feeUnconverted ? 'unknown' : feeRatio > FEE_MAX ? 'flag' : 'ok',
    headline: t('手續費與交易稅合計 {amount} {base}，佔投入 {pct}', { amount: D.format(fees, 0), base: BASE, pct: pct(feeRatio, 2) }),
    threshold: t('門檻 {pct}', { pct: pct(FEE_MAX, 0) }),
    how: tn('trades.commission 共 {n} 筆（買進是手續費，賣出含交易稅），按各自帳戶的幣別換算。分母是匯進投資帳戶的現金累計 {amount} {base} —— 帳戶內的買賣是換手不是新投入，不算。', feeRows.length, { amount: D.format(invested, 0), base: BASE }),
    slices: [...feeByCurrency]
      .sort((a, b) => (b[1] > a[1] ? 1 : -1))
      .map(([c, v]) => ({ label: c, base: v, share: D.ZERO, flagged: false, note: t('原幣') })),
    caveat: feeUnconverted ? tn('{n} 筆缺匯率，沒算進去。', feeUnconverted) : undefined,
  });

  // --- 資產類別 -------------------------------------------------------------
  // No threshold. Ghostfolio has one; it is a rebalancing band for a two-fund
  // portfolio and says nothing useful about a book with a rosca in it.
  out.push({
    key: 'class',
    title: t('資產類別分布'),
    verdict: 'ok',
    headline: tn('{n} 類', nw.byClass.filter((c) => c.base > D.ZERO).length),
    threshold: t('不設門檻'),
    how: t('照 allocation 的分類，含負債類別。這裡只陳述分布 —— 什麼比例算合適要看你的用途，不是一條通用的線。'),
    slices: nw.byClass
      .filter((c) => c.base !== D.ZERO)
      .map((c) => ({ label: c.name, base: c.base, share: c.share, flagged: false })),
  });

  return out;
}
