"""Instance-state paths for the Python tools, mirroring app/src/paths.ts.

Everything personal lives under LEDGER_HOME (default: app/data/ in this
checkout). Older checkouts kept export/ and acemoney.sqlite at the repo root;
when LEDGER_HOME is not set and only the old location exists, it is used with
a warning. Nothing is moved.
"""
import os
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def home():
    env = os.environ.get('LEDGER_HOME')
    return os.path.abspath(env) if env else os.path.join(REPO, 'app', 'data')


def state(rel):
    target = os.path.join(home(), rel)
    legacy = os.path.join(REPO, rel)
    if not os.environ.get('LEDGER_HOME') and not os.path.exists(target) and os.path.exists(legacy):
        print(f'warning: using old location {legacy}; move it to {target} (LEDGER_HOME)', file=sys.stderr)
        return legacy
    return target


def export(name):
    return os.path.join(state('export'), name)
