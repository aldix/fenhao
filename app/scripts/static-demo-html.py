"""Transform trusted synthetic server HTML into script-free, closed static snapshots.

No third-party packages. This is an exporter for our own HTML, not a general-purpose
untrusted-HTML sanitizer. Unknown navigation is disabled rather than guessed.
"""
import html
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit, unquote

VOID = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'}
DROP = {'script', 'style', 'iframe', 'object', 'embed', 'base', 'input', 'button', 'select', 'textarea', 'datalist', 'audio', 'video', 'source', 'img'}
ATTRS = {'id', 'class', 'title', 'lang', 'dir', 'role', 'style', 'colspan', 'rowspan', 'scope', 'open', 'aria-label', 'aria-current', 'aria-hidden',
         'width', 'height', 'viewbox', 'preserveaspectratio', 'xmlns', 'd', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
         'fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linejoin', 'stroke-linecap', 'opacity', 'transform', 'points', 'text-anchor',
         'font-size', 'font-weight', 'dominant-baseline', 'patternunits', 'patterntransform'}
CASE = {'viewbox': 'viewBox', 'preserveaspectratio': 'preserveAspectRatio', 'patternunits': 'patternUnits', 'patterntransform': 'patternTransform'}
TAG_CASE = {'clippath': 'clipPath', 'lineargradient': 'linearGradient'}
# What each story snapshot shows, in the banner of that page.
SNAPSHOTS = {
    '/story/before': '第 1 張（共 3 張）：漏記一筆，帳單上的 99 元不在帳上，差額 99',
    '/story/after': '第 2 張（共 3 張）：補記那筆 99 元，全部對上，差額 0',
    '/story/undone': '第 3 張（共 3 張）：撤銷剛補記的那筆，差額回到 99',
}
# Every other page introduces the household the overview shows.
OTHER_PAGE = '一個虛構的台北家庭十年的帳：存款、投資、房子和房貸都在這一本。看淨值怎麼變、錢放在哪裡、每月收入花掉多少又剩下多少。'
# The banner's two rows: the household's wealth and cash flow first, then the
# statement walkthrough. Labels are the pages' own titles.
WEALTH_LINKS = [('/', '總覽'), ('/curve', '淨值曲線'), ('/allocation', '資產配置'), ('/spending', '收支分析')]
STORY_LINKS = [('/story/before', '1. 漏記一筆'), ('/story/after', '2. 補記後對上'), ('/story/undone', '3. 撤銷')]
# The entry walkthrough: both forms filled in, then the list after the exporter really
# saved that entry. The notice comes before anything else in the banner of these pages.
NO_SAVE = '展示站不能存檔，想實際記帳請用 npm run try'
ENTRY_PAGES = {
    '/new': '這一筆午餐已經填好。下一頁是在匯出這個展示時真的按下儲存後的交易列表。',
    '/quick': '手機用的快速記帳，填的是同一筆午餐；填好金額、帳戶和分類就能存，收付款人和備註可以不填。',
    '/entry/after': '剛才那筆午餐已經存進帳本，就在交易列表的第一列。',
}
ENTRY_LINKS = [('/new', '1. 填好一筆'), ('/quick', '手機快速記帳'), ('/entry/after', '2. 存檔後')]
LABEL = '虛構示範帳本・唯讀'
# The one way out of the closed snapshots: a visitor who likes what they see needs the
# repository to install it. Exactly this address is allowed; validate() rejects any other.
REPO_URL = 'https://github.com/aldix/fenhao'
REPO_LINE = '想記自己的帳？分毫免費、開源，帳本存在你自己的電腦上：'
REPO_LINK = '到 GitHub 看安裝方式'
# What a link to the demo shows when pasted into LINE, Facebook or Threads.
SHARE_TITLE = '分毫 Fenhao｜存款、投資、房子和房貸放在同一本帳'
SHARE_TEXT = '一個虛構台北家庭十年的帳：淨值走勢、資產配置與每月收支。免安裝的唯讀展示；分毫本身開源，帳本存在自己的電腦。'
SHARE_IMAGE = 'https://raw.githubusercontent.com/aldix/fenhao/main/docs/screenshots/dashboard.png'
CSP = "default-src 'none'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src data:; script-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'"

class Node:
    def __init__(self, tag='', attrs=(), text=None):
        self.tag, self.attrs, self.text, self.children = tag, dict(attrs), text, []

class Tree(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = Node()
        self.stack = [self.root]
    def handle_starttag(self, tag, attrs):
        node = Node(tag, attrs)
        self.stack[-1].children.append(node)
        if tag not in VOID:
            self.stack.append(node)
    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            self.handle_endtag(tag)
    def handle_endtag(self, tag):
        for i in range(len(self.stack)-1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                return
    def handle_data(self, data):
        self.stack[-1].children.append(Node(text=data))

def retained_ids(node):
    if node.tag in DROP or 'data-static-omit' in node.attrs:
        return set()
    return ({node.attrs['id']} if node.attrs.get('id') else set()) | set().union(*(retained_ids(c) for c in node.children))

def transform(source, mapping, prefix, current, exported_at, anchors=None):
    tree = Tree()
    tree.feed(source)
    if anchors is None:
        anchors = {file: retained_ids(tree.root) for file in mapping.values()}
    def render(n):
        if n.text is not None:
            return html.escape(n.text, quote=False)
        tag = n.tag
        # Preserve the displayed selection/value as text, never its control or hidden payload.
        if tag == 'input':
            kind = n.attrs.get('type', 'text')
            if kind in {'hidden', 'file', 'password', 'submit', 'reset', 'button'}:
                return ''
            value = ('✓' if 'checked' in n.attrs else '—') if kind in {'checkbox', 'radio'} else n.attrs.get('value', '')
            marker = (' class="demo-checkbox" aria-label="' + ('已選' if 'checked' in n.attrs else '未選') + '"'
                      if kind in {'checkbox', 'radio'} else ' class="demo-field"')
            return '<span' + marker + '>' + html.escape(value) + '</span>'
        if tag in {'select', 'textarea'}:
            def text(node):
                return node.text if node.text is not None else ''.join(text(c) for c in node.children)
            if tag == 'select':
                def options(node):
                    return [node] if node.tag == 'option' else [o for c in node.children for o in options(c)]
                choices = options(n)
                selected = next((o for o in choices if 'selected' in o.attrs), choices[0] if choices else Node(text=''))
                value = text(selected)
            else:
                value = text(n)
            return '<span class="demo-field">' + html.escape(value) + '</span>'
        if tag in DROP or 'data-static-omit' in n.attrs:
            return ''
        if tag == 'link':
            if n.attrs.get('rel') == 'stylesheet' and n.attrs.get('href', '').split('?')[0] == '/static/app.css':
                return '<link rel="stylesheet" href="' + prefix + 'assets/app.css">'
            return ''
        if tag == 'meta':
            if n.attrs.get('charset'):
                return '<meta charset="utf-8">'
            if n.attrs.get('name') == 'viewport':
                return '<meta name="viewport" content="width=device-width, initial-scale=1">'
            return ''
        attrs = {CASE.get(k, k): v for k, v in n.attrs.items() if k in ATTRS}
        if tag == 'form':
            tag = 'div'
        if tag == 'a':
            href = n.attrs.get('href', '')
            parts = urlsplit(href)
            key = parts.path + ('?' + parts.query if parts.query else '')
            target = mapping.get(key or current)
            valid_anchor = not parts.fragment or unquote(parts.fragment) in anchors.get(target, set())
            if valid_anchor and not parts.scheme and not parts.netloc and (key in mapping or (not key and parts.fragment)):
                attrs['href'] = prefix + mapping[key] if key else ''
                if parts.fragment:
                    attrs['href'] += '#' + parts.fragment
            else:
                attrs['aria-disabled'] = 'true'
        body = ''.join(render(c) for c in n.children)
        if tag == 'head':
            share = [('name', 'description', SHARE_TEXT), ('property', 'og:type', 'website'), ('property', 'og:site_name', '分毫 Fenhao'),
                     ('property', 'og:title', SHARE_TITLE), ('property', 'og:description', SHARE_TEXT), ('property', 'og:image', SHARE_IMAGE),
                     ('name', 'twitter:card', 'summary_large_image')]
            body = ('<meta http-equiv="Content-Security-Policy" content="' + html.escape(CSP, quote=True) + '">' + body
                    + ''.join('<meta ' + k + '="' + v + '" content="' + html.escape(c, quote=True) + '">' for k, v, c in share))
        if tag == 'main':
            def row(title, pairs):
                return '<div class="demo-nav"><span>' + title + '</span>' + ' · '.join('<a href="' + prefix + mapping[p] + '">' + label + '</a>' for p, label in pairs) + '</div>'
            entry = current in ENTRY_PAGES
            body = ('<aside class="note" aria-label="虛構示範">' + ('<p class="demo-nosave"><strong>' + NO_SAVE + '</strong></p><p>' + ENTRY_PAGES[current] + '</p>'
                    + row('記一筆示範：', ENTRY_LINKS) if entry else '') + '<strong>' + LABEL + '</strong><p>' + html.escape(SNAPSHOTS.get(current, OTHER_PAGE)) + '</p>'
                    + row('家庭資產與收支：', WEALTH_LINKS) + row('信用卡對帳示範：', STORY_LINKS)
                    + '<p class="demo-repo">' + REPO_LINE + '<a href="' + REPO_URL + '">' + REPO_LINK + '</a></p>'
                    + '<p class="sub">匯出時間：' + html.escape(exported_at) + '；帳本資料日期：2026-11-06。這些是存下來的頁面，表單和沒有存下來的連結都不能用。</p></aside>' + body)
        if not tag:
            return body
        attributes = ''.join(' ' + k + ('="' + html.escape(v, quote=True) + '"' if v is not None else '') for k, v in attrs.items())
        tag = TAG_CASE.get(tag, tag)
        return '<' + tag + attributes + '>' + ('' if tag in VOID else body + '</' + tag + '>')
    return '<!doctype html>\n' + render(tree.root)

def require(condition, message):
    if not condition:
        raise ValueError(message)

def parse(source):
    tree = Tree(); tree.feed(source)
    return tree.root

def walk(node):
    yield node
    for child in node.children:
        yield from walk(child)

def svg_attributes(node, inside=False):
    if node.tag in DROP:
        return []
    inside = inside or node.tag == 'svg'
    # Keep every non-interactive SVG attribute, including future presentation
    # attributes not yet listed in ATTRS. A new omission must fail the export.
    attrs = {k: v for k, v in node.attrs.items() if not k.startswith(('on', 'data-')) and k not in {'href', 'xlink:href'}}
    here = [(node.tag, attrs)] if inside and node.tag else []
    return here + [item for child in node.children for item in svg_attributes(child, inside)]

def check_preservation(source, result):
    before, after = parse(source), parse(result)
    require(svg_attributes(before) == svg_attributes(after), 'SVG presentation attributes changed during export')
    expected = ['✓' if 'checked' in n.attrs else '—' for n in walk(before)
                if n.tag == 'input' and n.attrs.get('type') in {'checkbox', 'radio'}]
    actual = [''.join(c.text or '' for c in n.children) for n in walk(after)
              if n.tag == 'span' and n.attrs.get('class') == 'demo-checkbox']
    require(expected == actual, 'Checkbox/radio states changed during export')

def validate(output, prefix):
    trees = {p.name: parse(p.read_text()) for p in output.glob('*.html')}
    ids = {name: {n.attrs['id'] for n in walk(tree) if n.attrs.get('id')}
           for name, tree in trees.items()}
    for name, tree in trees.items():
        for n in walk(tree):
            require(n.tag not in DROP | {'form'}, f'{name}: forbidden element {n.tag}')
            require(not any(k.startswith(('on', 'data-')) or k in {'action', 'formaction', 'src', 'srcset'} for k in n.attrs), f'{name}: active attribute')
            if 'href' in n.attrs:
                href = n.attrs['href']; parts = urlsplit(href)
                if href == REPO_URL:
                    continue
                if href.startswith('#'):
                    dest = name
                else:
                    require(not parts.scheme and not parts.netloc and href.startswith(prefix), f'{name}: invalid URL {href}')
                    dest = unquote(parts.path[len(prefix):])
                    require(dest and (output / dest).is_file() and (output / dest).resolve().is_relative_to(output.resolve()), f'{name}: missing file {href}')
                if parts.fragment:
                    require(unquote(parts.fragment) in ids.get(dest, set()), f'{name}: missing anchor {href}')
        text = (output / name).read_text()
        require(LABEL in text, f'{name}: missing demo label')
        require('<a href="' + REPO_URL + '">' + REPO_LINK + '</a>' in text, f'{name}: missing link to the repository')
        require('property="og:title"' in text, f'{name}: missing share preview')
        require("script-src &#x27;none&#x27;" in text, f'{name}: missing script CSP')

def self_test():
    import tempfile
    with tempfile.TemporaryDirectory(prefix='fenhao-html-check-') as home:
        output = Path(home)
        mapping = {p: 'index.html' for p, _ in WEALTH_LINKS + STORY_LINKS}
        source = '<html><head></head><body><main id="target"><a href="#target">valid</a><svg viewBox="0 0 10 10"><circle stroke-dashoffset="4" stroke-linejoin="round" r="2"/></svg><input type="checkbox" checked><input type="checkbox"><p>✓ unrelated text</p><form data-static-omit><p>omitted control</p></form></main></body></html>'
        converted = transform(source, mapping, '/', '/', '2026-11-14')
        check_preservation(source, converted)
        require('omitted control' not in converted, 'data-static-omit content survived')
        path = output / 'index.html'; path.write_text(converted)
        validate(output, '/')
        def rejected(fn, reason=None):
            try: fn()
            except ValueError as e:
                if reason is None or reason in str(e): return
                raise ValueError(f'Invalid fixture was rejected for another reason: {e}')
            raise ValueError('Invalid fixture was accepted')
        rejected(lambda: check_preservation(source, converted.replace(' stroke-dashoffset="4"', '')))
        rejected(lambda: check_preservation(source, converted.replace('class="demo-checkbox"', 'class="not-checkbox"')))
        path.write_text(converted.replace('href="#target"', 'href="#missing"'))
        rejected(lambda: validate(output, '/'))
        path.write_text(converted.replace('>valid</a>', '><script>bad()</script></a>'))
        rejected(lambda: validate(output, '/'))
        # Only the fixture's own anchor changes; the repository link stays, so the
        # URL check itself has to refuse these, not the missing-repository check.
        for bad in ('https://example.com/', 'javascript:alert(1)'):
            path.write_text(converted.replace('href="#target"', 'href="' + html.escape(bad, quote=True) + '"'))
            rejected(lambda: validate(output, '/'), 'invalid URL ' + bad)

if __name__ == '__main__':
    self_test()
    if len(sys.argv) == 2 and sys.argv[1] == '--self-test':
        print('Static HTML rejection/preservation checks passed')
        sys.exit(0)
    manifest = json.loads(Path(sys.argv[1]).read_text())
    output = Path(manifest['output']); prefix = manifest['prefix']
    require(re.fullmatch(r'/(?:[A-Za-z0-9_-]+/)*', prefix), 'Invalid base path')
    mapping = {p['url']: p['file'] for p in manifest['pages']}
    anchors = {p['file']: retained_ids(parse(Path(p['source']).read_text())) for p in manifest['pages']}
    for p in manifest['pages']:
        source = Path(p['source']).read_text()
        result = transform(source, mapping, prefix, p['url'], manifest['exportedAt'], anchors)
        check_preservation(source, result)
        (output / p['file']).write_text(result)
    validate(output, prefix)
    before = (output / mapping['/story/before']).read_text()
    after = (output / mapping['/story/after']).read_text()
    undone = (output / mapping['/story/undone']).read_text()
    require('Demo Story Card' in before, 'Story account not visible')
    require('帳單有、帳本沒有：1 筆' in before and '-1,730' in before, 'Wrong before snapshot')
    require('帳單有、帳本沒有：0 筆' in after and '-1,829' in after, 'Wrong after snapshot')
    require('帳單有、帳本沒有：1 筆' in undone and '-1,730' in undone, 'Wrong undo snapshot')
    for url, label in SNAPSHOTS.items():
        require(html.escape(label, quote=False) in (output / mapping[url]).read_text(), f'Missing snapshot label on {url}')
    for name in {p['file'] for p in manifest['pages']}:
        text = (output / name).read_text()
        for url, label in WEALTH_LINKS + STORY_LINKS:
            require('<a href="' + prefix + mapping[url] + '">' + html.escape(label, quote=False) + '</a>' in text, f'{name}: banner lacks {label}')
        if name not in {mapping[u] for u in SNAPSHOTS}:
            require(html.escape(OTHER_PAGE, quote=False) in text, f'{name}: missing household introduction')
    for url, text in ENTRY_PAGES.items():
        page = (output / mapping[url]).read_text()
        require(re.search(r'<main[^>]*><aside class="note" aria-label="虛構示範"><p class="demo-nosave"><strong>' + re.escape(NO_SAVE), page), f'{url}: does not open with the no-save notice')
        require(text in page, f'{url}: missing its caption')
        for target, label in ENTRY_LINKS:
            require('<a href="' + prefix + mapping[target] + '">' + label + '</a>' in page, f'{url}: banner lacks {label}')
    for url, title in [('/', '總覽'), ('/curve', '淨值曲線'), ('/allocation', '資產配置'), ('/spending', '收支分析')]:
        require('<title>' + title + ' · 分毫</title>' in (output / mapping[url]).read_text(), f'{url} is not the {title} page')
    require('已撤銷第' in undone, 'Undo snapshot does not show the undo it captured')
    # The success text stays; the undo control, and any word telling the reader to press it, does not.
    require('已新增' in after and '撤銷這一批' not in after and '按下方' not in after, 'After snapshot offers a removed control')
    require('會一直檢查這個數字' not in after, 'After snapshot keeps the hint of the removed assertion button')
    require(re.search(r'匯出時間：\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC；帳本資料日期：2026-11-06', before), 'Export time not in UTC form')
    print(f"Validated {len(mapping)} script-free static pages at {prefix}")
