"""Recompute every account balance from the transaction ledger and diff it
against the balances AceMoney itself printed into Accounts_tmp.txt."""
import os
import re
import sys
from collections import defaultdict
from decimal import Decimal

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import amxml
import ledger_home

# AceMoney's currency table (CurrencyID = line number + 1). Read from your own install;
# the default is where the macOS Wine wrapper keeps it.
CUR_DAT = os.environ.get('ACEMONEY_CURRENCIES') or (
    '/Applications/AceMoney.app/Contents/SharedSupport/prefix/drive_c/'
    'Program Files (x86)/AceMoney/Languages/currencies.dat')


def currency_map():
    lines = open(CUR_DAT, 'rb').read().decode('latin-1').splitlines()
    return {i + 1: l.split(',')[0].strip() for i, l in enumerate(lines) if l.strip()}


def dec(s):
    return Decimal(s) if s else Decimal(0)


def computed_balances(root, cutoff=None):
    bal = defaultdict(Decimal)
    for t in root.iter('Transaction'):
        if t.find('TransactionID').get('ID') == '0':
            continue                                  # bill template, not posted
        if cutoff and t.get('Date') > cutoff:
            continue
        accs = t.findall('AccountID')
        amt = dec(t.get('Amount'))
        if t.find('TransactionType').get('Type') == '3':
            bal[accs[0].get('ID')] -= amt
            bal[accs[1].get('ID')] += dec(t.get('TransferAmount'))
        else:
            bal[accs[0].get('ID')] += amt
    return bal


def printed_balances(path):
    """Accounts_tmp.txt: leading-space name, right-aligned amount, ISO code."""
    out = {}
    for line in open(path, 'rb').read().decode('big5').splitlines():
        m = re.match(r'^\s+(.*?)\s{2,}([\d,.-]+)\s+([A-Z]{3})\s*$', line)
        if m:
            out[m.group(1).strip()] = (Decimal(m.group(2).replace(',', '')), m.group(3))
    return out


def main():
    root = amxml.load(ledger_home.export('Accounts_tmpall.xml'))
    cur = currency_map()
    accounts = {}
    for a in root.iter('Account'):
        accounts[a.find('AccountID').get('ID')] = (
            a.get('Name'),
            dec(a.get('InitialBalance')),
            cur.get(int(a.find('CurrencyID').get('ID')), '???'),
        )

    printed = printed_balances(ledger_home.export('Accounts_tmp.txt'))
    print(f"accounts in XML: {len(accounts)}   balances in TXT: {len(printed)}")

    # Optional second pass up to a cutoff date (YYYY-MM-DD), e.g. the export date.
    passes = [('all dates', None)] + ([(f'<= {sys.argv[1]}', sys.argv[1])] if len(sys.argv) > 1 else [])
    for label, cutoff in passes:
        bal = computed_balances(root, cutoff)
        ok = miss = bad = 0
        diffs = []
        for aid, (name, init, code) in accounts.items():
            if name not in printed:
                miss += 1
                continue
            got = init + bal[aid]
            want, wcode = printed[name]
            if got == want and code == wcode:
                ok += 1
            else:
                bad += 1
                diffs.append((name, code, got, wcode, want))
        print(f"\n--- {label} ---  match={ok}  mismatch={bad}  not-in-TXT={miss}")
        for d in diffs[:12]:
            print(f"    {d[0][:26]:28} computed {d[2]:>14} {d[1]}   printed {d[4]:>14} {d[3]}")
        if len(diffs) > 12:
            print(f"    ... +{len(diffs)-12} more")


main()
