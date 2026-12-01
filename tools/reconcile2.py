"""Full reconciliation: cash accounts from the ledger, investment accounts
from share count x latest quoted price. Compared against AceMoney's own
printed balances, rounded to cent precision to absorb the float noise
AceMoney writes into its XML."""
import os
import re
import sys
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import amxml
import ledger_home

# AceMoney's currency table (CurrencyID = line number + 1). Read from your own install;
# the default is where the macOS Wine wrapper keeps it.
CUR_DAT = os.environ.get('ACEMONEY_CURRENCIES') or (
    '/Applications/AceMoney.app/Contents/SharedSupport/prefix/drive_c/'
    'Program Files (x86)/AceMoney/Languages/currencies.dat')
SIGN = {'1': 1, '2': -1, '3': 0, '5': 1, '6': -1}    # buy/sell/dividend/add-shares/remove-shares


def dec(s):
    return Decimal(str(s)) if s else Decimal(0)


def r2(x):
    return Decimal(x).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)


root = amxml.load(ledger_home.export('Accounts_tmpall.xml'))
cur = {i + 1: l.split(',')[0].strip()
       for i, l in enumerate(open(CUR_DAT, 'rb').read().decode('latin-1').splitlines()) if l.strip()}

accounts = {a.find('AccountID').get('ID'): a for a in root.iter('Account')}

latest = {}
for i in root.iter('Investment'):
    iid = i.find('InvestmentID').get('ID')
    prices = [(p.get('Date'), dec(p.get('Price'))) for p in i.iter('InvestmentPrice')]
    prices = [p for p in prices if p[1] > 0]
    latest[iid] = max(prices)[1] if prices else Decimal(0)

cash = defaultdict(Decimal)
shares = defaultdict(Decimal)                        # (account_id, investment_id) -> qty
for t in root.iter('Transaction'):
    if t.find('TransactionID').get('ID') == '0':
        continue                                     # scheduled-bill template
    accs = t.findall('AccountID')
    amt = dec(t.get('Amount'))
    if t.find('TransactionType').get('Type') == '3':
        cash[accs[0].get('ID')] -= amt
        cash[accs[1].get('ID')] += dec(t.get('TransferAmount'))
    else:
        cash[accs[0].get('ID')] += amt
    it = t.find('InvestmentTransaction')
    if it is not None:
        s = SIGN[it.find('InvestmentTransactionType').get('Type')]
        if s:
            shares[(accs[0].get('ID'), it.find('InvestmentID').get('ID'))] += s * dec(it.get('Count'))

holdings = defaultdict(Decimal)
for (aid, iid), qty in shares.items():
    holdings[aid] += qty * latest[iid]

printed = {}
for line in open(ledger_home.export('Accounts_tmp.txt'), 'rb').read().decode('big5').splitlines():
    m = re.match(r'^\s+(.*?)\s{2,}([\d,.-]+)\s+([A-Z]{3})\s*$', line)
    if m:
        printed[m.group(1).strip()] = (Decimal(m.group(2).replace(',', '')), m.group(3))

ok = bad = 0
diffs = []
closed_missing = 0
for aid, a in accounts.items():
    name = a.get('Name')
    code = cur.get(int(a.find('CurrencyID').get('ID')), '???')
    if name not in printed:
        if a.get('IsClosed') == 'TRUE':
            closed_missing += 1
        continue
    got = r2(dec(a.get('InitialBalance')) + cash[aid] + holdings[aid])
    want, wcode = printed[name]
    if got == r2(want) and code == wcode:
        ok += 1
    else:
        bad += 1
        diffs.append((name, code, got, wcode, want, bool(holdings[aid])))

print(f"reconciled {ok}/{ok+bad} accounts   (mismatch {bad})")
print(f"not printed in TXT: {len(accounts)-ok-bad}  of which closed: {closed_missing}")
if diffs:
    print("\nmismatches:")
    for n, c, g, wc, w, isinv in sorted(diffs, key=lambda d: -abs(d[2] - d[4]))[:20]:
        print(f"  {'INV ' if isinv else '    '}{n[:26]:28} computed {g:>16} {c}   printed {w:>16} {wc}   diff {g-w:>14}")
