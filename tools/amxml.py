"""Byte-safe loader for AceMoney XML exports.

AceMoney's exporter emits three defects we have to repair before any
standard parser will touch the file:
  1. declares encoding="Windows-1252" but writes user text as Big5/CP950
  2. bank names shipped with the app stay Windows-1252, so encoding is mixed
     per-value, not per-file
  3. attribute names 52WeekLow / 52WeekHigh start with a digit, which XML forbids
"""
import re
import xml.etree.ElementTree as ET

FALLBACKS = []


def _text(s):
    """s arrived as latin-1 so bytes round-trip; pick its real encoding."""
    b = s.encode('latin-1')
    if all(c < 0x80 for c in b):
        return s
    try:
        return b.decode('cp950')
    except UnicodeDecodeError:
        out = b.decode('cp1252')
        FALLBACKS.append(out)
        return out


def load(path):
    d = open(path, 'rb').read()
    d = re.sub(rb'encoding="[^"]*"', b'encoding="ISO-8859-1"', d, count=1)
    d = d.replace(b' 52WeekLow="', b' Week52Low="')
    d = d.replace(b' 52WeekHigh="', b' Week52High="')
    root = ET.fromstring(d)
    for el in root.iter():
        for k, v in el.attrib.items():
            el.attrib[k] = _text(v)
    return root
