/**
 * Synthetic credit-card statements, one per supported issuer, in the layout
 * `pdftotext -layout` gives for that issuer's real statement -- for the parser
 * and matcher tests (check.ts).
 *
 *   npx tsx scripts/statement-fixtures.ts     rewrites scripts/fixtures/statements/*.txt
 *
 * Every merchant, amount, date and card number here is invented (cards end in
 * 0001, 0002, ...). Each statement is written from a small model, and its
 * printed totals are computed from the lines, so a parser that reads every
 * line passes `checkTotals` and one that drops or misreads a line fails.
 * `scenarioFixture()` is the statement the matching test reconciles against a
 * ledger built for it. `npm test` also fails if the files here drift from what
 * this script writes.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATEMENT_FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'statements');

interface FLine {
  date: string;
  post: string;
  desc: string;
  amount: number;
  card?: string;
  fx?: [string, string];
  /** Instalment: printed outstanding after this period. */
  outstanding?: number;
}

interface Model {
  closing: string;
  due: string;
  start: string;
  prev: number;
  minimum: number;
  cards: Array<{ last4: string; label: string }>;
  lines: FLine[];
  instalmentOutstanding?: number;
}

const total = (m: Model) => m.prev + m.lines.reduce((a, l) => a + l.amount, 0);
const n = (v: number) => (v < 0 ? '-' : '') + Math.abs(v).toLocaleString('en-US');
const [y, mo, d] = [(s: string) => Number(s.slice(0, 4)), (s: string) => s.slice(5, 7), (s: string) => s.slice(8, 10)];
const roc = (s: string) => `${y(s) - 1911}/${mo(s)}/${d(s)}`;
const md = (s: string) => `${mo(s)}/${d(s)}`;
const slash = (s: string) => s.replace(/-/g, '/');
const pad = (s: string, w: number) => s + ' '.repeat(Math.max(2, w - s.length));
const lpad = (s: string, w: number) => ' '.repeat(Math.max(2, w - s.length)) + s;

// ---------------------------------------------------------------------------
// 中國信託: numbers only (the real statement's CJK does not extract).

export function ctbcFixture(): string {
  const plans = [
    // purchase date, first month, original, remaining after this period, outstanding
    { date: '2030-03-08', first: '119/04', original: 24000, remaining: 2, outstanding: 8000 },
    { date: '2030-06-07', first: '119/07', original: 12345, remaining: 5, outstanding: 10285 },
  ];
  const m: Model = {
    closing: '2030-07-07',
    due: '2030-07-25',
    start: '2030-06-08',
    prev: 15000,
    minimum: 0,
    cards: [{ last4: '0001', label: '' }],
    lines: [
      { date: '', post: '2030-06-25', desc: '', amount: -15000 },
      { date: '2030-01-10', post: '2030-06-08', desc: '', amount: 3000, card: '0001' },
      { date: '2030-03-08', post: '2030-06-08', desc: '', amount: 4000, card: '0001' },
      { date: '2030-06-07', post: '2030-06-09', desc: '', amount: 2060, card: '0001' },
      { date: '2030-06-20', post: '2030-06-22', desc: 'EXAMPLE STORE', amount: 1500, card: '0001' },
    ],
  };
  const t = total(m);
  const out = [
    lpad('119   07       1 / 3', 140),
    '',
    `${lpad(roc(m.due), 70)}${lpad('300,000', 70)}`,
    '',
    'https://ctbc.tw/EXAMPLE',
    '',
    lpad('2 / 3', 160),
    '',
    ` ${roc(m.closing)}${lpad(n(m.prev), 28)}${lpad(n(1500 + 3000 + 4000 + 2060), 28)}${lpad('0', 28)}${lpad(n(m.prev), 28)}${lpad('0', 24)}${lpad(`+${n(t)}`, 18)}`,
    '',
  ];
  for (const l of m.lines) {
    if (!l.date) {
      out.push(`${' '.repeat(14)}${roc(l.post)}${lpad(n(l.amount), 60)}`, '');
      continue;
    }
    out.push(`${roc(l.date)}     ${roc(l.post)}${l.desc ? `   ${pad(l.desc, 20)}` : ''}${lpad(n(l.amount), l.desc ? 36 : 60)}${lpad(l.card!, 20)}${lpad('TW', 18)}`, '');
  }
  out.push('', '  eToro', '', lpad('165', 150), '');
  for (const p of plans)
    out.push(
      `     ${String(y(p.date) - 1911)}${mo(p.date)}${d(p.date)}${lpad(p.first, 20)}${lpad(n(p.original), 30)}${lpad(String(p.remaining), 22)}${lpad('0', 24)}${lpad(n(p.outstanding), 26)}${lpad('0%', 20)}`,
      '',
    );
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 台新銀行

export function taishinFixture(): string {
  const m: Model = {
    closing: '2030-09-28',
    due: '2030-10-12',
    start: '2030-08-29',
    prev: 4321,
    minimum: 1000,
    cards: [
      { last4: '0101', label: 'Example卡' },
      { last4: '0102', label: 'Example商務卡' },
    ],
    lines: [
      { date: '2030-09-14', post: '2030-09-14', desc: '台新銀行帳戶自動轉帳扣繳台新信用|卡款', amount: -4321 },
      { date: '2030-04-07', post: '2030-09-09', desc: 'EXAMPLE LIFE INSURANCE CO 第|06/12期/TW', amount: 410, card: '0101', outstanding: 2460 },
      { date: '2030-09-02', post: '2030-09-04', desc: 'EXAMPLE SOFTWARE SUBSCR', amount: 2890, card: '0101' },
      { date: '2030-09-02', post: '2030-09-04', desc: '國外交易服務費－2890.00', amount: 43, card: '0101' },
      { date: '2030-08-25', post: '2030-08-28', desc: 'Ｅｘａｍｐｌｅ－ＰａｒｋTAIPEI', amount: 55, card: '0102' },
      { date: '2030-09-10', post: '2030-09-11', desc: 'EXAMPLE CAFE SAN FR', amount: 731, card: '0102', fx: ['USD', '23.10'] },
      { date: '2030-09-10', post: '2030-09-11', desc: '國外交易服務費－731.00', amount: 11, card: '0102' },
      { date: '2030-09-12', post: '2030-09-15', desc: '退款 EXAMPLE SHOP', amount: -300, card: '0102' },
    ],
    instalmentOutstanding: 2460,
  };
  const t = total(m);
  const out = [
    '                       此為系統主動發送信函，請勿直接回覆此封信件。',
    `                                               ${y(m.closing) - 1911}年 ${mo(m.closing)}月 信用卡電子帳單`,
    '  親愛的卡友您好，以下是您的信用卡帳單',
    '             帳   務   資     訊',
    `帳單結帳日                ${roc(m.closing)}`,
    `繳款截止日                ${roc(m.due)}`,
    `上期應繳總額${lpad(n(m.prev), 22)}`,
    `-已繳退款總額${lpad(n(m.prev), 20)}`,
    `=前期餘額${lpad('0', 28)}`,
    `+本期新增款項${lpad(n(t), 19)}`,
    `=本期累計應繳金額${lpad(n(t), 17)}`,
    `本期最低應繳金額${lpad(n(m.minimum), 19)}`,
    '',
    ' 消費日 入帳起息日 消費明細                                  新臺幣金額 外幣折算日      消費地   幣別    外幣金額',
  ];
  let card: string | undefined;
  for (const l of m.lines) {
    if (l.card && l.card !== card) {
      card = l.card;
      out.push(`                    ${m.cards.find((c) => c.last4 === card)!.label} (卡號末四碼:${card})`);
    }
    const [above, below] = l.desc.includes('|') ? l.desc.split('|') : [null, null];
    const tail = l.fx ? `${lpad(n(l.amount), 10)} ${mo(l.date)}${d(l.date)}    US   ${l.fx[0]}   ${l.fx[1]}` : `${lpad(n(l.amount), 10)}${l.amount > 0 && !l.desc.startsWith('國外') ? '        TW' : ''}`;
    if (above) out.push(`                    ${above}`);
    out.push(`${roc(l.date)} ${roc(l.post)} ${above ? ' '.repeat(36) : pad(l.desc, 36)}${tail}`);
    if (below) out.push(`                    ${below}`);
  }
  out.push(
    '■分期交易尚未到期資訊：台端本期帳單未到期本金總餘額合計為新臺幣2,460元,未到期每期手續費(含分期利息)合',
    ' 計為新臺幣0元，台端各分期產品未到期資訊如次：',
    ' 0101 119/04/07 EXAMPLE LIFE INSURANCE CO         4,920     410  2,460 0        0    0.00%',
    '註1：上述資訊不包含爭議款項。',
  );
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 星展銀行

export function dbsFixture(): string {
  const m: Model = {
    closing: '2030-07-22',
    due: '2030-08-10',
    start: '2030-06-23',
    prev: 9000,
    minimum: 900,
    cards: [
      { last4: '0201', label: '星展Example聯名卡 正卡' },
      { last4: '0202', label: '星展Example現金回饋卡 正卡' },
    ],
    lines: [
      { date: '2030-07-10', post: '2030-07-10', desc: '本行自動扣繳', amount: -9000 },
      { date: '2030-06-20', post: '2030-06-23', desc: '連支＊EXAMPLE NOODLES / TW TAIPEI', amount: 165, card: '0201' },
      { date: '2030-06-26', post: '2030-07-01', desc: '優食－Example Bakery 範例烘焙坊 長名字分店 / TW New', amount: 312, card: '0201' },
      { date: '2030-07-07', post: '2030-07-10', desc: 'EXAMPLE STREAMING / SG SINGAPORE', amount: 270, card: '0201' },
      { date: '2030-07-07', post: '2030-07-10', desc: '國外交易手續費 / SG', amount: 4, card: '0201' },
      { date: '2030-07-02', post: '2030-07-08', desc: '2030Q2 Example 2%回饋', amount: -120, card: '0202' },
      { date: '2030-07-05', post: '2030-07-08', desc: 'EXAMPLE CAMERA / JPN TOKYO', amount: 431, card: '0202', fx: ['JPY', '2100.00'] },
      { date: '2030-07-05', post: '2030-07-08', desc: '國外交易手續費 / JPN', amount: 6, card: '0202' },
      { date: '2030-07-11', post: '2030-07-14', desc: '帳務調整', amount: -1, card: '0202' },
      { date: '2030-07-11', post: '2030-07-14', desc: '帳務調整', amount: 1, card: '0202' },
    ],
  };
  const t = total(m);
  const paid = 9000 + 120 + 1;
  const sub = (c: string) => m.lines.filter((l) => l.card === c).reduce((a, l) => a + l.amount, 0);
  const out = [
    lpad('000001-1 / 2', 108),
    `  ${y(m.closing)}年${mo(m.closing)}月信用卡帳單`,
    '     100000',
    '     台北市範例區範例路＊＊號',
    '',
    '帳務明細 __________________________________________________________________________________',
    '',
    lpad('100,000/200,000', 70),
    lpad(slash(m.start), 86),
    ` ${slash(m.closing)}    ${slash(m.due)}         200,000${lpad('9.99%至2030/08', 66)}`,
    `${lpad(`- ${slash(m.closing)}`, 87)}`,
    '',
    `${lpad(n(m.prev), 11)}${lpad(n(paid), 24)}${lpad(n(t - m.prev + paid), 16)}${lpad(n(t), 28)}${lpad(n(m.minimum), 25)}`,
    '',
    '回饋獎勵計畫明細及說明（單位：點／新台幣元）_______________________________________________________',
    lpad('000001-2 / 2', 130),
    '           您本期的消費明細如下',
    '          消費日         入帳起息日                消費明細（含消費地）                              外幣折算日          幣別金額/幣別           新台幣金額',
  ];
  let card: string | undefined;
  for (const l of m.lines) {
    if (l.card && l.card !== card) {
      card = l.card;
      out.push('', `       以下為${m.cards.find((c) => c.last4 === card)!.label}（卡號末4碼 ${card}）新增消費小計${lpad(n(sub(card)), 60)}`);
    }
    const desc = l.desc.length > 40 ? l.desc.slice(0, 40) : l.desc;
    const wrap = l.desc.length > 40 ? l.desc.slice(40).trim() : null;
    const fx = l.fx ? `${lpad(slash(l.date), 12)}   ${l.fx[1]}/${l.fx[0]}` : '';
    out.push(`       ${slash(l.date)} ${slash(l.post)} ${pad(desc, 50)}${fx}${lpad(n(l.amount), l.fx ? 22 : 50)}`);
    if (wrap) out.push(`                             ${wrap}`);
  }
  out.push('  注意事項：                                                            ※提醒您，如未依約準時繳款');
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 永豐銀行: the e-mail layout and the downloaded one.

function sinopacLine(l: FLine, closing: string): string[] {
  void closing;
  const amt = lpad(n(l.amount), 12);
  const fx = l.fx ? `   ${md(l.date)}   ${l.fx[0]}${l.fx[1]}` : '';
  const out = l.outstanding !== undefined ? `${lpad(n(l.outstanding), 20)}` : '';
  if (l.desc.includes('|')) {
    const [a, b] = l.desc.split('|');
    return [`                        ${a}`, ` ${md(l.date)}   ${md(l.post)}   ${l.card ?? '    '}${' '.repeat(48)}${amt}${fx}${out}`, `                        ${b}`];
  }
  return [` ${md(l.date)}   ${md(l.post)}   ${l.card ?? '    '}   ${pad(l.desc, 44)}${amt}${fx}${out}`];
}

function sinopacEmail(m: Model): string {
  const t = total(m);
  const out = [
    `                                 ${y(m.closing)}年${Number(mo(m.closing))}月         信用卡電子帳單`,
    '親愛的卡友      您好',
    '感謝您使用本行信用卡消費，信用卡電子帳單如下',
    ` 結帳日                                ${slash(m.closing)}    本期消費新增點數        0點 累計可用點數         0點`,
    ` 繳款截止日                              ${slash(m.due)}    活動調整點數          0點`,
    ` 上期應繳總金額${lpad(n(m.prev), 32)}`,
    ` 已繳款金額 （註一）${lpad(n(m.prev), 28)}`,
    ` 本期金額合計（含退款/調整）${lpad(n(t), 22)}`,
    ` 循環利息${lpad('0', 39)}`,
    ` 違約金${lpad('0', 40)}`,
    ` 本期應繳總金額${lpad(n(t), 33)}`,
    ` 本期最低應繳金額${lpad(n(m.minimum), 31)}`,
    '本帳單之活動詳情及限制，請至永豐銀行服務網查詢。',
    '臺幣',
    '          入帳      卡號                                                           外幣     外幣          總費用   分期未到期',
    ' 消費日                                    帳單說明                       臺幣金額',
    '         起息日     末四碼                                                          折算日     金額         年百分率     金額',
  ];
  for (const l of m.lines) out.push(...sinopacLine(l, m.closing));
  out.push(`                          您的正卡，本期應繳金額合計${lpad(n(t), 20)}`);
  if (m.instalmentOutstanding !== undefined) out.push(`                          您的 " 分期交易未清償餘額 " 尚餘${lpad(n(m.instalmentOutstanding), 12)}`);
  out.push('帳單分期說明： 本行提供分期服務。');
  return out.join('\n') + '\n';
}

export function sinopacFixture(): string {
  return sinopacEmail({
    closing: '2030-10-12',
    due: '2030-10-27',
    start: '2030-09-13',
    prev: 8000,
    minimum: 3000,
    cards: [],
    lines: [
      { date: '2030-09-29', post: '2030-09-29', desc: '永豐自扣已入帳，謝謝！', amount: -8000 },
      { date: '2030-09-11', post: '2030-09-16', desc: '連支＊EXAMPLE FRIED CHICKEN', amount: 185, card: '0301' },
      { date: '2030-09-21', post: '2030-09-24', desc: 'EXAMPLE DINER SAN FRANCISCOUS', amount: 612, card: '0301', fx: ['USD', '19.40'] },
      { date: '2030-09-21', post: '2030-09-24', desc: 'EXAMPLE DINER 國外交易服務費', amount: 9, card: '0301' },
      { date: '2030-09-22', post: '2030-09-29', desc: 'EXAMPLE NOODLE HOUSE LLC SAN|FRANCISCOUS', amount: 833, card: '0301', fx: ['USD', '26.30'] },
      { date: '2030-10-01', post: '2030-10-01', desc: '現金回饋入帳戶－國內 77 元', amount: 0, card: '0301' },
      { date: '2030-07-10', post: '2030-10-02', desc: '3- 3 期 :EXAMPLE SCHOOL', amount: 5000, card: '0302' },
      { date: '2030-09-10', post: '2030-09-16', desc: '3- 1 期 :EXAMPLE SCHOOL', amount: 4002, card: '0302', outstanding: 8000 },
      { date: '2030-09-19', post: '2030-09-22', desc: '全支付－EXAMPLE MART', amount: 233, card: '0302' },
    ],
    instalmentOutstanding: 8000,
  });
}

export function sinopacAppFixture(): string {
  const m: Model = {
    closing: '2030-08-12',
    due: '2030-08-27',
    start: '2030-07-13',
    prev: 5000,
    minimum: 2000,
    cards: [],
    lines: [
      { date: '2030-07-27', post: '2030-07-27', desc: '永豐自扣已入帳，謝謝！', amount: -5000 },
      { date: '2030-07-10', post: '2030-07-15', desc: 'EXAMPLE SCHOOL', amount: 15000, card: '0302' },
      { date: '2030-07-10', post: '2030-08-03', desc: '消費轉分期－學費', amount: -15000, card: '0302' },
      { date: '2030-07-10', post: '2030-08-03', desc: '3- 1 期 :EXAMPLE SCHOOL', amount: 5000, card: '0302', outstanding: 10000 },
      { date: '2030-07-25', post: '2030-07-29', desc: 'WEIXIN*EXAMPLE QR Beijing CN', amount: 1082, card: '0301', fx: ['CNY', '230.00'] },
      { date: '2030-07-25', post: '2030-07-29', desc: 'WEIXIN*EXAMPLE QR 國外交易|服務費', amount: 16, card: '0301' },
    ],
  };
  const t = total(m);
  const out = [
    lpad('1/2', 131),
    '  信用卡帳單',
    `範例卡友君，此為您的${y(m.closing)}年${mo(m.closing)}月信用卡帳單`,
    `• 結帳日：${slash(m.closing)}`,
    `• 繳款截止日：${slash(m.due)}`,
    '   帳務資訊',
    '                 上期應繳                               +本期                                          =本期應繳             =本期最低',
    '       幣別                      -已繳款金額                             +循環利息            +違約金',
    `       臺幣${lpad(n(m.prev), 18)}${lpad(n(m.prev), 18)}${lpad(n(t - m.prev + m.prev), 17)}${lpad('0', 12)}${lpad('0', 17)}${lpad(n(t), 15)}${lpad(n(m.minimum), 17)}`,
    '消費明細',
    '臺幣',
    ' 消費         入帳起息        帳單說明                      臺幣金額                 折算      外幣金額         年百分     未到期金',
  ];
  for (const l of m.lines) {
    if (l.fx) {
      out.push(lpad(l.fx[0], 102));
      out.push(` ${md(l.date)}      ${md(l.post)}      ${l.card}   ${pad(l.desc, 50)}${lpad(n(l.amount), 6)}   ${md(l.date)}`);
      out.push(lpad(l.fx[1], 104));
    } else out.push(...sinopacLine(l, m.closing));
  }
  out.push(`                 您的正卡，本期應繳金額合計${lpad(n(t), 22)}`);
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 國泰世華

export function cathayFixture(): string {
  const m: Model = {
    closing: '2030-10-18',
    due: '2030-11-02',
    start: '2030-09-19',
    prev: 6000,
    minimum: 1000,
    cards: [],
    lines: [
      { date: '2030-10-06', post: '2030-10-06', desc: '本行自動扣繳', amount: -6000 },
      { date: '2030-09-15', post: '2030-09-18', desc: 'EXAMPLE AIRLINES CO', amount: 23456, card: '0401' },
      { date: '2030-09-20', post: '2030-09-22', desc: 'EXAMPLE HOTEL TOKYO', amount: 8000, card: '0401', fx: ['JPY', '38,000'] },
    ],
  };
  const t = total(m);
  const out = [
    lpad('EX000001-TW-01/01             1/3', 158),
    `                                 信用卡帳單 ${y(m.closing) - 1911}年${mo(m.closing)}月`,
    `                             ${roc(m.closing)}${lpad('500,000', 110)}`,
    `                             ${roc(m.due)}${lpad('50,000', 106)}`,
    '◎ 【禮遇通知】：國泰世華範例聯名卡權益已更新。',
    '您本月消費明細如下：',
    `新臺幣TWD${lpad(n(m.prev), 21)}${lpad(n(m.prev), 21)}${lpad(n(t - m.prev + m.prev), 18)}${lpad('0', 21)}${lpad('0', 13)}${lpad('0', 17)}${lpad(n(t), 19)}`,
    ' 消費日               交易說明                                         新臺幣金額                                  幣別               外幣金額    折算日',
    `                   上期帳單總額${lpad(n(m.prev), 46)}`,
  ];
  for (const l of m.lines) {
    const tail = l.card ? `${lpad(l.card, 7)}${lpad('TW', 14)}${lpad(l.fx ? l.fx[0] : 'TWD', 7)}${l.fx ? `${lpad(l.fx[1], 14)}   ${md(l.date)}` : ''}` : '';
    out.push(` ${md(l.date)}     ${md(l.post)}   ${pad(l.desc, 50)}${lpad(n(l.amount), 10)}${tail}`);
    if (!l.card) out.push(`                   繳款小計${lpad(n(l.amount), 50)}`);
  }
  out.push(`                   正卡本期消費${lpad(n(t - m.prev + m.prev), 46)}`, `                   本期應繳總額${lpad(n(t), 46)}`, '                   -----------------END-----------------');
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 台北富邦: header and summary rows under their labels, ROC dates with the
// year, a card header 「…末４碼NNNN」. The payment row's columns are assumed to
// match the purchase rows (a real statement with one has not been seen yet).

export function fubonFixture(): string {
  const m: Model = {
    closing: '2030-10-18',
    due: '2030-11-03',
    start: '2030-09-19',
    prev: 4321,
    minimum: 500,
    cards: [
      { last4: '0501', label: 'MASTER範例正卡' },
      { last4: '0502', label: 'VISA範例附卡' },
    ],
    lines: [
      { date: '2030-10-03', post: '2030-10-03', desc: '自動扣繳', amount: -4321 },
      { date: '2030-09-28', post: '2030-09-30', desc: 'EXAMPLE 量販店', amount: 3870, card: '0501' },
      { date: '2030-10-05', post: '2030-10-07', desc: '範例加油站', amount: 1125, card: '0501' },
      { date: '2030-10-12', post: '2030-10-14', desc: 'EXAMPLE BOOKS', amount: 650, card: '0502' },
    ],
  };
  const t = total(m);
  const rocYm = `${y(m.closing) - 1911}/${mo(m.closing)}`;
  const out = [
    lpad('第1/3頁', 113),
    '',
    `範例持卡人 君${lpad('SYS0000001', 29)}`,
    '',
    `${lpad('本期應繳總額', 64)}${lpad(`${n(t)}元`, 50)}`,
    '帳單年月      信用額度      國內預借現金額度            帳單結帳日       繳款截止日           循環信用利率 帳單分期利率 年度累計利息/費用(註一)',
    '',
    ` ${rocYm}   100,000        10,000         ${roc(m.closing)}   ${roc(m.due)}         15.00%        6.00%            0/0`,
    '',
    '前期應繳總額 - 繳(退)金額 - 本期調整金額 + 本期新增 = 本期應繳總額(註三) 最低應繳金額 結帳日循環信用本金(註二)',
    '',
    `${lpad(n(m.prev), 6)}${lpad(n(m.prev), 15)}${lpad('0', 16)}${lpad(n(t), 16)}${lpad(n(t), 16)}${lpad(n(m.minimum), 18)}${lpad('0', 15)}`,
    '',
    '您已辦妥台北富邦自動轉帳,自動扣繳帳號:00000000**0000             扣帳金額:本期應繳總額',
    '',
    ' 消費日期                      消費說明                         入帳日期        外幣折算日/幣別          外幣金額/消費地           台幣金額',
    '',
    `          前期應繳總額${lpad(n(m.prev), 103)}`,
  ];
  const row = (l: FLine) => ` ${roc(l.date)} ${pad(l.desc, 50)}${roc(l.post)}             TWD${lpad(n(l.amount), 32)}`;
  for (const l of m.lines.filter((x) => !x.card)) out.push(row(l));
  for (const c of m.cards) {
    out.push(`          ${c.label}末４碼${c.last4}`);
    for (const l of m.lines.filter((x) => x.card === c.last4)) out.push(row(l));
  }
  out.push(`          本期應繳金額${lpad(n(t), 102)}`, lpad('第2/3頁', 78), '', '謹慎理財 信用無價');
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 華南銀行: the layout of a real e-statement (one card, TWD purchases and a
// zero-amount notice), with invented figures. Payment and refund rows, a second
// card and the page break are not in that statement: they follow the same
// column rules (statements/hncb.ts says so too). Card numbers print masked,
// first four and last four.

export const HNCB_MODEL: Model = {
  closing: '2031-01-20',
  due: '2031-02-07',
  start: '2030-12-21',
  prev: 7350,
  minimum: 1000,
  cards: [
    { last4: '0601', label: '範例現金回饋卡' },
    { last4: '0602', label: '範例鈦金卡' },
  ],
  lines: [
    { date: '2031-01-06', post: '2031-01-06', desc: '轉帳繳款－謝謝', amount: -7350 },
    { date: '2030-12-22', post: '2030-12-22', desc: '範例通知：本卡已達年費減免條件', amount: 0, card: '0601' },
    { date: '2030-12-24', post: '2030-12-26', desc: '範例＊小吃店－範例路', amount: 180, card: '0601' },
    { date: '2030-12-30', post: '2031-01-02', desc: 'EXAMPLE 超市 台北', amount: 1280, card: '0601' },
    { date: '2031-01-05', post: '2031-01-07', desc: '退款 EXAMPLE 超市 台北', amount: -280, card: '0601' },
    { date: '2031-01-12', post: '2031-01-14', desc: 'EXAMPLE 書店', amount: 450, card: '0601' },
    { date: '2031-01-03', post: '2031-01-05', desc: '範例加油站', amount: 1150, card: '0602' },
  ],
};

/** Render a statement in the Hua Nan layout; `pageBreakAfter` puts a page break after that many detail rows. */
export function hncbStatement(m: Model, pageBreakAfter = 4): string {
  const t = total(m);
  const paid = -m.lines.filter((l) => !l.card).reduce((a, l) => a + l.amount, 0);
  const refunds = -m.lines.filter((l) => l.card && l.amount < 0).reduce((a, l) => a + l.amount, 0);
  const added = m.lines.filter((l) => l.card && l.amount > 0).reduce((a, l) => a + l.amount, 0);
  const title = (k: number, of: number) => `${y(m.closing) - 1911}年 ${mo(m.closing)} 月份信用卡電子帳單${lpad(`第 ${k} 頁共 ${of}頁`, 100)}`;
  const headRow = '     交易日                    入帳日                                               交易摘要                                                     新臺幣金額                         交易國家或地區 外幣折算日                                     幣別               外幣金額';
  const rule = '-'.repeat(120);
  const out = [
    title(1, 3),
    '',
    '   範例銀行提醒                                                                                 客服專線:00-00000000',
    '',
    '     帳單結帳日                             繳款截止日                                信用額度                          國內預借現金額度                               國外預借現金額度                                循環信用利率                               利率適用期限',
    `      ${roc(m.closing)}                          ${roc(m.due)}                           100,000                                      0                                     0                               15.00%                               ${y(m.closing) - 1911}/12`,
    '',
    '   上期應繳總額                               - 繳款金額                        - 調整/退貨金額                             + 本期新增款項                               = 本期應繳總額                                                               本期最低應繳金額',
    `${lpad(n(m.prev), 16)}${lpad(n(paid), 34)}${lpad(n(refunds), 35)}${lpad(n(added), 36)}${lpad(n(t), 39)}${lpad(n(m.minimum), 73)}`,
    '',
    headRow,
    '',
    `${lpad(roc(m.closing), 36)}          上期應繳總額：${lpad(n(m.prev), 100)}`,
    rule,
  ];
  let rows = 0;
  let pages = 1;
  const row = (l: FLine) => {
    out.push(`    ${roc(l.date)}              ${roc(l.post)}          ${pad(l.desc, 60)}${lpad(n(l.amount), 34)}${l.amount ? '             TW' : ''}`);
    if (++rows === pageBreakAfter) {
      out.push(`\f${title(++pages, 3)}`, '', headRow, '');
      return true;
    }
    return false;
  };
  for (const l of m.lines.filter((x) => !x.card)) row(l);
  for (const c of m.cards) {
    const head = `${' '.repeat(46)}${c.label}                            ： 5000********${c.last4}`;
    out.push('', head);
    for (const l of m.lines.filter((x) => x.card === c.last4)) if (row(l)) out.push(head);
    const sub = m.lines.filter((x) => x.card === c.last4).reduce((a, l) => a + l.amount, 0);
    out.push(`${' '.repeat(75)}＊＊＊消費小計＊＊＊${lpad(n(sub), 80)}`, rule);
  }
  out.push(
    '',
    `${' '.repeat(46)}本期應繳總額：${lpad(n(t), 98)}`,
    `${' '.repeat(118)}結        束`,
    '◆範例提醒：本帳單內容皆為虛構。',
    `\f${title(pages + 1, 3)}`,
    '',
    '戶名：華南商業銀行股份有限公司             持卡人姓名： 範○人',
    `${lpad('繳交本期應繳總額 NT$ ' + n(t), 90)}`,
  );
  return out.join('\n') + '\n';
}

export function hncbFixture(): string {
  return hncbStatement(HNCB_MODEL);
}

// ---------------------------------------------------------------------------
// The matching scenario (永豐 e-mail layout, two cards), reconciled in
// check.ts against a ledger built for it; see `statementMatching` there.

export const SCENARIO = {
  closing: '2031-03-12',
  cardS: '0011',
  cardT: '0022',
  prev: 20000,
  instalmentOutstanding: 30000,
} as const;

export function scenarioFixture(): string {
  return sinopacEmail({
    closing: SCENARIO.closing,
    due: '2031-03-27',
    start: '2031-02-13',
    prev: SCENARIO.prev,
    minimum: 5000,
    cards: [],
    lines: [
      { date: '2031-02-27', post: '2031-02-27', desc: '永豐自扣已入帳，謝謝！', amount: -20000 },
      { date: '2031-02-22', post: '2031-02-24', desc: 'Corner Market TAIPEI', amount: 1250, card: '0011' },
      { date: '2031-03-03', post: '2031-03-05', desc: 'EXAMPLE PARKING', amount: 300, card: '0011' },
      { date: '2031-03-03', post: '2031-03-05', desc: 'EXAMPLE BOOKS', amount: 480, card: '0011' },
      { date: '2031-03-01', post: '2031-03-03', desc: 'EXAMPLE VENDING', amount: 99, card: '0011' },
      { date: '2031-03-01', post: '2031-03-03', desc: 'EXAMPLE VENDING', amount: 99, card: '0011' },
      { date: '2031-03-05', post: '2031-03-06', desc: '退款 EXAMPLE SHOP', amount: -200, card: '0011' },
      { date: '2031-03-06', post: '2031-03-09', desc: 'EXAMPLE TAPAS BAR', amount: 1840, card: '0011' },
      { date: '2031-03-07', post: '2031-03-09', desc: 'EXAMPLE QR Beijing CN', amount: 1038, card: '0011', fx: ['CNY', '230.00'] },
      { date: '2031-03-08', post: '2031-03-08', desc: '現金回饋入帳戶－國內 50 元', amount: 0, card: '0011' },
      { date: '2031-03-09', post: '2031-03-10', desc: '信用卡年費', amount: 1200, card: '0011' },
      { date: '2031-03-09', post: '2031-03-10', desc: '信用卡年費減免', amount: -1200, card: '0011' },
      { date: '2031-03-10', post: '2031-03-11', desc: 'Lucky Noodle House', amount: 520, card: '0011' },
      { date: '2031-03-02', post: '2031-03-04', desc: 'EXAMPLE SCHOOL X', amount: 30000, card: '0022' },
      { date: '2031-03-02', post: '2031-03-06', desc: '消費轉分期－學費', amount: -30000, card: '0022' },
      { date: '2031-03-02', post: '2031-03-06', desc: '3- 1 期 :EXAMPLE SCHOOL X', amount: 10000, card: '0022', outstanding: 20000 },
      { date: '2031-01-15', post: '2031-03-02', desc: '3- 2 期 :EXAMPLE SCHOOL Y', amount: 5000, card: '0022' },
      { date: '2031-03-11', post: '2031-03-12', desc: '6- 1 期 :EXAMPLE GADGET', amount: 1000, card: '0022', outstanding: 5000 },
    ],
    instalmentOutstanding: SCENARIO.instalmentOutstanding,
  });
}

/** Small, fixed-date public story; uses the same renderer as parser fixtures. */
export const STORY = {
  today: '2026-11-06', closing: '2026-10-12', last4: '0099',
  account: 'Demo Story Card', file: 'demo-statement.txt',
} as const;

export function storyFixture(): string {
  return sinopacEmail({
    closing: STORY.closing, due: '2026-10-27', start: '2026-09-13',
    prev: 0, minimum: 100, cards: [],
    lines: [
      { date: '2026-09-22', post: '2026-09-24', desc: 'Corner Market', amount: 1250, card: STORY.last4 },
      { date: '2026-10-03', post: '2026-10-05', desc: 'EXAMPLE BOOKS', amount: 480, card: STORY.last4 },
      { date: '2026-10-07', post: '2026-10-09', desc: 'EXAMPLE VENDING', amount: 99, card: STORY.last4 },
    ],
  });
}

export const FIXTURE_FILES: Record<string, () => string> = {
  'ctbc.txt': ctbcFixture,
  'taishin.txt': taishinFixture,
  'dbs.txt': dbsFixture,
  'sinopac.txt': sinopacFixture,
  'sinopac-app.txt': sinopacAppFixture,
  'cathay.txt': cathayFixture,
  'fubon.txt': fubonFixture,
  'hncb.txt': hncbFixture,
  'scenario.txt': scenarioFixture,
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mkdirSync(STATEMENT_FIXTURES, { recursive: true });
  for (const [name, make] of Object.entries(FIXTURE_FILES)) writeFileSync(join(STATEMENT_FIXTURES, name), make());
  console.log(`wrote ${Object.keys(FIXTURE_FILES).length} files to ${STATEMENT_FIXTURES}`);
}
