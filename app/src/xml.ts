/**
 * A small, strict-enough XML reader for the GnuCash file format.
 *
 * GnuCash writes plain element trees: namespaced tags, attributes, text and the
 * five predefined entities plus numeric references. No DTD is read and no
 * external entity is ever resolved (a `<!DOCTYPE` or `<!ENTITY` is refused), so
 * a crafted file cannot make this reach the network or the disk. Comments,
 * processing instructions and CDATA are handled; mixed content keeps only the
 * text, which is all GnuCash needs.
 */
import { t } from './i18n/index.js';

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

export class XmlError extends Error {}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    const v = ENTITIES[e];
    if (v === undefined) throw new XmlError(t('未知的實體 &{name};', { name: e }));
    return v;
  });
}

/** Parse a whole document; returns the root element. */
export function parseXml(src: string): XmlNode {
  let i = 0;
  const n = src.length;
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  const top = () => stack[stack.length - 1]!;
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      top().text += decodeEntities(src.slice(i));
      break;
    }
    if (lt > i) top().text += decodeEntities(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end < 0) throw new XmlError(t('註解沒有結束'));
      i = end + 3;
    } else if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end < 0) throw new XmlError(t('CDATA 沒有結束'));
      top().text += src.slice(lt + 9, end);
      i = end + 3;
    } else if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end < 0) throw new XmlError(t('處理指令沒有結束'));
      i = end + 2;
    } else if (src.startsWith('<!', lt)) {
      // DOCTYPE / ENTITY: never expanded, never followed.
      throw new XmlError(t('檔案含有 DOCTYPE 或實體宣告，不是 GnuCash 會寫的格式'));
    } else if (src[lt + 1] === '/') {
      const end = src.indexOf('>', lt);
      if (end < 0) throw new XmlError(t('結束標籤不完整'));
      const name = src.slice(lt + 2, end).trim();
      const cur = stack.pop();
      if (!cur || cur.name !== name || stack.length === 0) throw new XmlError(t('標籤 </{name}> 對不上', { name }));
      i = end + 1;
    } else {
      // Start tag: name, attributes, maybe self-closing. Attribute values may hold '>'.
      let j = lt + 1;
      while (j < n && !/[\s/>]/.test(src[j]!)) j++;
      const name = src.slice(lt + 1, j);
      if (!name) throw new XmlError(t('空的標籤名稱'));
      const attrs: Record<string, string> = {};
      for (;;) {
        while (j < n && /\s/.test(src[j]!)) j++;
        if (j >= n) throw new XmlError(t('標籤 <{name}> 沒有結束', { name }));
        if (src[j] === '>' || (src[j] === '/' && src[j + 1] === '>')) break;
        let k = j;
        while (k < n && !/[\s=/>]/.test(src[k]!)) k++;
        const an = src.slice(j, k);
        while (k < n && /\s/.test(src[k]!)) k++;
        if (src[k] !== '=') throw new XmlError(t('屬性 {name} 沒有值', { name: an }));
        k++;
        while (k < n && /\s/.test(src[k]!)) k++;
        const q = src[k];
        if (q !== '"' && q !== "'") throw new XmlError(t('屬性 {name} 的值沒有引號', { name: an }));
        const end = src.indexOf(q, k + 1);
        if (end < 0) throw new XmlError(t('屬性 {name} 的值沒有結束', { name: an }));
        attrs[an] = decodeEntities(src.slice(k + 1, end));
        j = end + 1;
      }
      const node: XmlNode = { name, attrs, children: [], text: '' };
      top().children.push(node);
      if (src[j] === '/') i = j + 2;
      else {
        stack.push(node);
        i = j + 1;
      }
    }
  }
  if (stack.length !== 1) throw new XmlError(t('檔案在 <{name}> 裡就結束了', { name: top().name }));
  const el = root.children[0];
  if (!el) throw new XmlError(t('沒有任何元素'));
  return el;
}

/** First child with this tag name. */
export function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return node?.children.find((c) => c.name === name);
}

/** Every child with this tag name. */
export function childrenNamed(node: XmlNode | undefined, name: string): XmlNode[] {
  return node ? node.children.filter((c) => c.name === name) : [];
}

/** Trimmed text of the first child with this name ('' when absent). */
export function textOf(node: XmlNode | undefined, name: string): string {
  return (child(node, name)?.text ?? '').trim();
}
