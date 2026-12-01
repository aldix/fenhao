"""Convert an AceMoney XML export into a normalised SQLite database.

Money is stored as INTEGER minor units (x100) so SQL arithmetic is exact --
AceMoney writes float artefacts like 2268.109999999999979 into its XML, and
every one of them is a rounding error, not a real fraction of a cent.
Share counts and quoted prices keep full precision as TEXT.

Run:  python3 tools/convert.py [export.xml] [out.sqlite]
      defaults: $LEDGER_HOME/export/Accounts_tmpall.xml -> $LEDGER_HOME/acemoney.sqlite
      (LEDGER_HOME defaults to app/data/)
"""
import os
import sqlite3
import sys
from decimal import Decimal, ROUND_HALF_UP

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import amxml
import ledger_home

# AceMoney's currency table (CurrencyID = line number + 1). Read from your own install;
# the default is where the macOS Wine wrapper keeps it.
CUR_DAT = os.environ.get('ACEMONEY_CURRENCIES') or (
    '/Applications/AceMoney.app/Contents/SharedSupport/prefix/drive_c/'
    'Program Files (x86)/AceMoney/Languages/currencies.dat')

TX_TYPE = {'1': 'income', '2': 'expense', '3': 'transfer'}
TX_STATE = {'0': 'uncleared', '1': 'cleared', '2': 'reconciled'}
INV_TYPE = {'1': 'buy', '2': 'sell', '3': 'dividend',
            '5': 'add_shares', '6': 'remove_shares'}
INV_SIGN = {'buy': 1, 'sell': -1, 'dividend': 0, 'add_shares': 1, 'remove_shares': -1}
FREQUENCY = {                      # 1-based; order read out of AceMoney.exe .rdata
    1: 'daily', 2: 'weekly', 3: 'biweekly', 4: 'monthly', 5: 'twice_a_month',
    6: 'quarterly', 7: 'yearly', 8: 'once', 9: 'bimonthly', 10: 'four_monthly',
    11: 'semiannually', 12: 'four_weekly', 13: 'biennially', 14: 'three_weekly',
}

SCHEMA = """
CREATE TABLE currencies      (id INTEGER PRIMARY KEY, code TEXT NOT NULL, name TEXT NOT NULL);
CREATE TABLE account_groups  (id INTEGER PRIMARY KEY, uid TEXT, name TEXT NOT NULL);
CREATE TABLE banks           (id INTEGER PRIMARY KEY, uid TEXT, name TEXT NOT NULL);
CREATE TABLE accounts (
    id INTEGER PRIMARY KEY, uid TEXT, name TEXT NOT NULL,
    group_id INTEGER REFERENCES account_groups(id),
    bank_id INTEGER REFERENCES banks(id),
    currency_id INTEGER NOT NULL REFERENCES currencies(id),
    initial_balance INTEGER NOT NULL DEFAULT 0,
    is_closed INTEGER NOT NULL, hide_reconciled INTEGER NOT NULL, comment TEXT);
CREATE TABLE categories (
    id INTEGER PRIMARY KEY, uid TEXT, name TEXT NOT NULL, full_name TEXT NOT NULL,
    parent_id INTEGER REFERENCES categories(id), budget_period TEXT);
CREATE TABLE payees (id INTEGER PRIMARY KEY, uid TEXT, name TEXT NOT NULL, state INTEGER);
CREATE TABLE tags   (id INTEGER PRIMARY KEY, uid TEXT, name TEXT NOT NULL, color INTEGER);
CREATE TABLE investments (
    id INTEGER PRIMARY KEY, uid TEXT, name TEXT NOT NULL, symbol TEXT,
    currency_id INTEGER REFERENCES currencies(id), extractor TEXT,
    divide_by_100 INTEGER, auto_download INTEGER);
CREATE TABLE investment_prices (
    investment_id INTEGER NOT NULL REFERENCES investments(id), date TEXT NOT NULL,
    price TEXT, change TEXT, open TEXT, volume TEXT, pe TEXT, eps TEXT,
    div_yield TEXT, week52_low TEXT, week52_high TEXT,
    PRIMARY KEY (investment_id, date));
CREATE TABLE bills (
    id INTEGER PRIMARY KEY, uid TEXT, next_date TEXT, frequency TEXT,
    frequency_raw INTEGER, automatic INTEGER, number_of_payments INTEGER);
CREATE TABLE transactions (
    id INTEGER PRIMARY KEY, source_id INTEGER, uid TEXT, date TEXT NOT NULL,
    type TEXT NOT NULL, amount INTEGER NOT NULL, transfer_amount INTEGER,
    comment TEXT,
    account_id INTEGER NOT NULL REFERENCES accounts(id), state TEXT,
    to_account_id INTEGER REFERENCES accounts(id), to_state TEXT,
    category_id INTEGER REFERENCES categories(id),
    payee_id INTEGER REFERENCES payees(id),
    bill_id INTEGER REFERENCES bills(id));      -- non-null => unposted template
CREATE TABLE transaction_tags (
    transaction_id INTEGER NOT NULL REFERENCES transactions(id),
    tag_id INTEGER NOT NULL REFERENCES tags(id),
    PRIMARY KEY (transaction_id, tag_id));
CREATE TABLE investment_transactions (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id),
    investment_id INTEGER NOT NULL REFERENCES investments(id),
    type TEXT NOT NULL, count TEXT, price TEXT, commission TEXT, dividend TEXT);
CREATE TABLE exchange_rates (
    from_currency_id INTEGER NOT NULL REFERENCES currencies(id),
    to_currency_id INTEGER NOT NULL REFERENCES currencies(id),
    rate TEXT NOT NULL, update_date TEXT,
    PRIMARY KEY (from_currency_id, to_currency_id));
CREATE INDEX ix_tx_date    ON transactions(date);
CREATE INDEX ix_tx_account ON transactions(account_id);
CREATE INDEX ix_tx_to      ON transactions(to_account_id);
CREATE INDEX ix_tx_cat     ON transactions(category_id);
"""


def minor(s):
    """Decimal string -> integer cents, rejecting anything with real sub-cent value."""
    if not s:
        return 0
    d = Decimal(str(s))
    q = (d * 100).quantize(Decimal('1'), rounding=ROUND_HALF_UP)
    if abs(d * 100 - q) > Decimal('0.0001'):
        raise ValueError(f'sub-cent value would be lost: {s}')
    return int(q)


def ref(el, tag, idx=0):
    kids = el.findall(tag)
    return int(kids[idx].get('ID')) if len(kids) > idx else None


def convert(src, dst):
    root = amxml.load(src)
    db = sqlite3.connect(dst)
    db.executescript(SCHEMA)

    lines = open(CUR_DAT, 'rb').read().decode('latin-1').splitlines()
    db.executemany('INSERT INTO currencies VALUES (?,?,?)',
                   [(i + 1, l.split(',')[0].strip(), l.split(',', 1)[1].strip())
                    for i, l in enumerate(lines) if l.strip()])

    db.executemany('INSERT INTO account_groups VALUES (?,?,?)',
                   [(ref(g, 'AccountGroupID'), g.get('UID'), g.get('Name'))
                    for g in root.iter('AccountGroup')])
    db.executemany('INSERT INTO banks VALUES (?,?,?)',
                   [(ref(b, 'BankID'), b.get('UID'), b.get('Name'))
                    for b in root.iter('Bank')])
    db.executemany('INSERT INTO accounts VALUES (?,?,?,?,?,?,?,?,?,?)',
                   [(ref(a, 'AccountID'), a.get('UID'), a.get('Name'),
                     ref(a, 'AccountGroupID'), ref(a, 'BankID') or None,
                     ref(a, 'CurrencyID'), minor(a.get('InitialBalance')),
                     a.get('IsClosed') == 'TRUE', a.get('HideReconciled') == 'TRUE',
                     a.get('Comment')) for a in root.iter('Account')])

    # Category names carry their own hierarchy as "parent:child".
    cats = [(ref(c, 'CategoryID'), c.get('UID'), c.get('Name'), c.get('BudgetPeriod'))
            for c in root.iter('Category')]
    by_full = {full: cid for cid, _, full, _ in cats}
    db.executemany('INSERT INTO categories VALUES (?,?,?,?,?,?)',
                   [(cid, uid, full.rsplit(':', 1)[-1], full,
                     by_full.get(full.rsplit(':', 1)[0]) if ':' in full else None, bp)
                    for cid, uid, full, bp in cats])

    db.executemany('INSERT INTO payees VALUES (?,?,?,?)',
                   [(ref(p, 'PayeeID'), p.get('UID'), p.get('Name'),
                     int(p.find('PayeeState').get('State'))) for p in root.iter('Payee')])
    db.executemany('INSERT INTO tags VALUES (?,?,?,?)',
                   [(ref(t, 'TagID'), t.get('UID'), t.get('Name'), int(t.get('Color')))
                    for t in root.iter('Tag')])

    db.executemany('INSERT INTO investments VALUES (?,?,?,?,?,?,?,?)',
                   [(ref(i, 'InvestmentID'), i.get('UID'), i.get('Name'),
                     i.get('Symbol') or None, ref(i, 'CurrencyID'), i.get('Extractor'),
                     i.get('DivideBy100') == 'TRUE', i.get('AutoDownloadEnabled') == 'TRUE')
                    for i in root.iter('Investment')])
    prices = []
    for i in root.iter('Investment'):
        iid = ref(i, 'InvestmentID')
        for p in i.iter('InvestmentPrice'):
            prices.append((iid, p.get('Date'), p.get('Price'), p.get('Change'),
                           p.get('Open'), p.get('Volume'), p.get('PE'), p.get('EPS'),
                           p.get('DivYield'), p.get('Week52Low'), p.get('Week52High')))
    db.executemany('INSERT OR REPLACE INTO investment_prices VALUES (?,?,?,?,?,?,?,?,?,?,?)', prices)

    db.executemany('INSERT INTO bills VALUES (?,?,?,?,?,?,?)',
                   [(ref(b, 'BillID'), b.get('UID'), b.get('NextDate'),
                     FREQUENCY.get(int(b.find('Frequency').get('FrequencyType'))),
                     int(b.find('Frequency').get('FrequencyType')),
                     b.get('Automatic') == 'TRUE', int(b.get('NumberOfPayments') or 0))
                    for b in root.iter('Bill')])

    bill_of = {}
    for b in root.iter('Bill'):
        t = b.find('Transaction')
        if t is not None:
            bill_of[id(t)] = ref(b, 'BillID')

    tx, tags, invtx = [], [], []
    for n, t in enumerate(root.iter('Transaction'), 1):
        accs = t.findall('AccountID')
        states = [TX_STATE[s.get('State')] for s in t.findall('TransactionState')]
        ttype = TX_TYPE[t.find('TransactionType').get('Type')]
        tx.append((n, int(t.find('TransactionID').get('ID')), t.get('UID'), t.get('Date'),
                   ttype, minor(t.get('Amount')),
                   minor(t.get('TransferAmount')) if t.get('TransferAmount') else None,
                   t.get('Comment'),
                   int(accs[0].get('ID')), states[0] if states else None,
                   int(accs[1].get('ID')) if len(accs) > 1 else None,
                   states[1] if len(states) > 1 else None,
                   ref(t, 'CategoryID'), ref(t, 'PayeeID'), bill_of.get(id(t))))
        for tl in t.iter('TagID'):
            tags.append((n, int(tl.get('ID'))))
        it = t.find('InvestmentTransaction')
        if it is not None:
            invtx.append((n, ref(it, 'InvestmentID'),
                          INV_TYPE[it.find('InvestmentTransactionType').get('Type')],
                          it.get('Count'), it.get('Price'),
                          it.get('Commission'), it.get('Dividend')))
    db.executemany('INSERT INTO transactions VALUES (' + ','.join('?' * 15) + ')', tx)
    db.executemany('INSERT INTO transaction_tags VALUES (?,?)', tags)
    db.executemany('INSERT INTO investment_transactions VALUES (?,?,?,?,?,?,?)', invtx)

    db.executemany('INSERT INTO exchange_rates VALUES (?,?,?,?)',
                   [(ref(x, 'CurrencyID', 0), ref(x, 'CurrencyID', 1),
                     x.get('Rate'), x.get('UpdateDate')) for x in root.iter('ExchangeRate')])

    db.commit()
    return db


def verify(db):
    """Recompute balances straight out of SQL and diff against AceMoney's own CSV."""
    import csv
    import io
    cash = dict(db.execute("""
        SELECT a.id, COALESCE(a.initial_balance, 0)
             + COALESCE((SELECT SUM(CASE WHEN t.type='transfer' THEN -t.amount ELSE t.amount END)
                         FROM transactions t
                         WHERE t.account_id = a.id AND t.bill_id IS NULL), 0)
             + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                         WHERE t.to_account_id = a.id AND t.bill_id IS NULL), 0)
        FROM accounts a"""))

    latest = dict(db.execute("""
        SELECT investment_id, price FROM investment_prices p
        WHERE CAST(price AS REAL) > 0
          AND date = (SELECT MAX(date) FROM investment_prices q
                      WHERE q.investment_id = p.investment_id AND CAST(q.price AS REAL) > 0)"""))
    sign = {'buy': 1, 'sell': -1, 'dividend': 0, 'add_shares': 1, 'remove_shares': -1}
    holdings = {}
    for aid, iid, ty, cnt in db.execute("""
            SELECT t.account_id, i.investment_id, i.type, i.count
            FROM investment_transactions i JOIN transactions t ON t.id = i.transaction_id"""):
        holdings[(aid, iid)] = holdings.get((aid, iid), Decimal(0)) + sign[ty] * Decimal(cnt or 0)
    value = {}
    for (aid, iid), qty in holdings.items():
        value[aid] = value.get(aid, Decimal(0)) + qty * Decimal(latest.get(iid, '0'))

    names = dict(db.execute('SELECT name, id FROM accounts'))
    raw = open(ledger_home.export('Account_tmpall.csv'), 'rb').read().decode('cp950')
    ok = bad = 0
    for row in csv.reader(io.StringIO(raw)):
        if len(row) < 5:
            continue
        aid = names[row[0]]
        got = Decimal(cash[aid]) / 100 + value.get(aid, Decimal(0))
        want = Decimal(row[3].replace(',', ''))
        if got.quantize(Decimal('0.01'), rounding=ROUND_HALF_UP) == want:
            ok += 1
        else:
            bad += 1
            print(f'  MISMATCH {row[0]}: {got} vs {want}')
    print(f'balance verification: {ok} matched, {bad} mismatched')
    return bad == 0


if __name__ == '__main__':
    src = sys.argv[1] if len(sys.argv) > 1 else ledger_home.export('Accounts_tmpall.xml')
    dst = sys.argv[2] if len(sys.argv) > 2 else ledger_home.state('acemoney.sqlite')
    os.makedirs(os.path.dirname(os.path.abspath(dst)), exist_ok=True)
    if os.path.exists(dst):
        os.remove(dst)
    db = convert(src, dst)
    for tbl, in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
        n = db.execute(f'SELECT COUNT(*) FROM {tbl}').fetchone()[0]
        print(f'  {tbl:26} {n:>7}')
    print()
    sys.exit(0 if verify(db) else 1)
