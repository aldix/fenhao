/**
 * A page with a form, the way a browser has it: the fields the server rendered,
 * the page script (src/web/static/app.js) run on them, and what submitting the
 * form would send. For checks of what a user can do with a page, which neither
 * the HTML nor the server alone can show.
 *
 * It is not a browser. It knows what the form scripts use and throws on
 * anything else, so a script that starts to use more is noticed here.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const APP_JS = join(dirname(fileURLToPath(import.meta.url)), '../src/web/static/app.js');
const VOID = new Set(['input', 'br', 'hr', 'img', 'meta', 'link', 'path', 'circle', 'rect', 'line', 'polyline', 'use']);

const unescape = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, '\u00a0').replace(/&amp;/g, '&');

type Handler = ((e: unknown) => void) | null;

export class El {
  parent: El | null = null;
  children: Array<El | string> = [];
  style: Record<string, string> = {};
  onchange: Handler = null;
  onclick: Handler = null;
  hidden: boolean;
  disabled: boolean;
  required: boolean;
  readOnly: boolean;
  placeholder: string;
  /** How often the script selected or focused it. */
  selected = 0;
  focused = 0;
  dataset: Record<string, string> = {};
  private on = new Map<string, Array<(e: unknown) => void>>();
  private typed: string | null = null;
  private tick: boolean | null = null;

  constructor(
    readonly tag: string,
    readonly attrs: Record<string, string>,
  ) {
    this.hidden = 'hidden' in attrs;
    this.disabled = 'disabled' in attrs;
    this.required = 'required' in attrs;
    this.readOnly = 'readonly' in attrs;
    this.placeholder = attrs.placeholder ?? '';
    for (const [k, v] of Object.entries(attrs)) if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c: string) => c.toUpperCase())] = v;
  }

  getAttribute(k: string): string | null {
    return this.attrs[k] ?? null;
  }
  hasAttribute(k: string): boolean {
    return k in this.attrs;
  }
  get elements(): El[] {
    return this.children.filter((c): c is El => c instanceof El).flatMap((c) => [c, ...c.elements]);
  }

  // ---- what a control holds
  private get options(): El[] {
    return this.elements.filter((e) => e.tag === 'option');
  }
  /** The chosen option: the last one marked, else the first, as a browser's drop-down has it. */
  private get choice(): El | null {
    if (this.typed !== null) return this.options.find((o) => o.value === this.typed) ?? null;
    return this.options.filter((o) => 'selected' in o.attrs).at(-1) ?? this.options[0] ?? null;
  }
  get selectedOptions(): El[] {
    return this.choice ? [this.choice] : [];
  }
  get value(): string {
    if (this.tag === 'select') return this.choice?.value ?? '';
    if (this.tag === 'option') return this.attrs.value ?? this.textContent;
    return this.typed ?? this.attrs.value ?? '';
  }
  set value(v: string) {
    this.typed = String(v);
  }
  get checked(): boolean {
    return this.tick ?? 'checked' in this.attrs;
  }
  set checked(v: boolean) {
    if (v && this.attrs.type === 'radio') for (const e of this.closest('form')?.elements ?? []) if (e.attrs.name === this.attrs.name) e.tick = false;
    this.tick = v;
  }

  // ---- what it shows
  get textContent(): string {
    return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(v: string) {
    this.children = [String(v)];
  }
  get innerHTML(): string {
    return this.textContent;
  }
  set innerHTML(v: string) {
    this.children = [String(v).replace(/<[^>]*>/g, '')];
  }

  // ---- finding
  matches(selector: string): boolean {
    const m = /^(\w+)?((?:#[\w-]+|\.[\w-]+|\[[\w-]+(?:="?[^"\]]*"?)?\]|:checked)*)$/.exec(selector);
    if (!m) throw new Error(`form-page.ts does not know the selector ${selector}`);
    if (m[1] && m[1] !== this.tag) return false;
    return [...m[2]!.matchAll(/#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="?([^"\]]*)"?)?\]|(:checked)/g)].every(([, id, cls, attr, value, ticked]) =>
      id ? this.attrs.id === id : cls ? (this.attrs.class ?? '').split(/\s+/).includes(cls) : ticked ? this.checked : value === undefined ? attr! in this.attrs : this.attrs[attr!] === value,
    );
  }
  querySelectorAll(selector: string): El[] {
    return this.elements.filter((e) => e.matches(selector));
  }
  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(selector: string): El | null {
    for (let e: El | null = this; e; e = e.parent) if (e.matches(selector)) return e;
    return null;
  }

  // ---- events
  addEventListener(type: string, fn: (e: unknown) => void): void {
    this.on.set(type, [...(this.on.get(type) ?? []), fn]);
  }
  fire(type: 'input' | 'change' | 'click' | 'submit'): void {
    const e = { target: this, type };
    if (type === 'change') this.onchange?.(e);
    if (type === 'click') this.onclick?.(e);
    for (const fn of this.on.get(type) ?? []) fn(e);
  }
  select(): void {
    this.selected++;
  }
  focus(): void {
    this.focused++;
  }
}

function parse(html: string): El {
  const root = new El('#root', {});
  let at = root;
  for (const m of html.matchAll(/<!--[\s\S]*?-->|<!\w[^>]*>|<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:\s*=\s*"[^"]*")?)*)\s*\/?>|([^<]+)/g)) {
    if (m[4] !== undefined) {
      at.children.push(unescape(m[4]));
      continue;
    }
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    if (m[1]) {
      // A closing tag closes everything left open inside it.
      let e: El | null = at;
      while (e && e.tag !== tag) e = e.parent;
      if (e?.parent) at = e.parent;
      continue;
    }
    const el = new El(tag, Object.fromEntries([...m[3]!.matchAll(/([\w:-]+)(?:\s*=\s*"([^"]*)")?/g)].map((a) => [a[1]!.toLowerCase(), unescape(a[2] ?? '')])));
    el.parent = at;
    at.children.push(el);
    if (!VOID.has(tag)) at = el;
  }
  return root;
}

/** The part of app.js between two of its section markers. */
function section(js: string, from: string, to: string): string {
  const a = js.indexOf(from), b = js.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`app.js no longer has the section "${from}"`);
  return js.slice(a, b);
}

export class FormPage {
  private readonly root: El;
  private readonly found: El | undefined;

  /** `form` picks one, by selector or by what is in it; the page may have no such form, and then only `text` is of use. */
  constructor(
    readonly html: string,
    form: string | ((form: El) => boolean),
  ) {
    this.root = parse(html);
    this.found = typeof form === 'string' ? this.root.querySelectorAll(form)[0] : this.root.querySelectorAll('form').find(form);
  }

  get hasForm(): boolean {
    return !!this.found;
  }
  get form(): El {
    if (!this.found) throw new Error('the page has no such form');
    return this.found;
  }
  /** What the page says, tags aside. */
  get text(): string {
    return this.root.textContent.replace(/\s+/g, ' ');
  }
  byId(id: string): El | null {
    return this.root.querySelector(`#${id}`);
  }

  /** Run sections of app.js on the page, with `storage` as the browser's localStorage. */
  script(sections: Array<[from: string, to: string]>, storage: Map<string, string>): this {
    const js = readFileSync(APP_JS, 'utf8');
    runInNewContext([section(js, 'function i18n(', '/* ==== Layout'), ...sections.map(([a, b]) => section(js, a, b))].join('\n'), {
      document: {
        getElementById: (id: string) => this.byId(id),
        querySelector: (s: string) => this.root.querySelector(s),
        querySelectorAll: (s: string) => this.root.querySelectorAll(s),
      },
      localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)) },
    });
    return this;
  }

  private controls(name: string): El[] {
    return this.form.elements.filter((e) => ['input', 'select', 'textarea'].includes(e.tag) && e.attrs.name === name);
  }
  /** What a field holds; undefined when the form has no such field. */
  value(name: string): string | undefined {
    const c = this.controls(name);
    return c[0]?.attrs.type === 'radio' ? c.find((e) => e.checked)?.value : c[0]?.value;
  }
  locked(name: string): boolean {
    const c = this.controls(name);
    return c.length > 0 && c.every((e) => e.disabled);
  }
  /** The field the page opens in: where the script put the cursor, or else the page itself. */
  get cursor(): string | undefined {
    const fields = this.form.elements;
    return (fields.find((e) => e.focused) ?? fields.find((e) => e.attrs.autofocus !== undefined))?.attrs.name;
  }

  /** Change a field as a person would. One that is locked or read-only cannot be. */
  set(name: string, value: string): this {
    const all = this.controls(name);
    const c = all[0]?.attrs.type === 'radio' ? all.find((e) => e.attrs.value === value) : all[0];
    if (!c) throw new Error(`no field ${name}${all.length ? ` with the choice ${value}` : ''}`);
    if (c.disabled || c.readOnly) throw new Error(`the field ${name} cannot be changed on this page`);
    if (c.tag === 'select' && !c.elements.some((o) => o.tag === 'option' && o.value === value)) throw new Error(`${name} has no option ${value}`);
    if (c.attrs.type === 'radio') c.checked = true;
    else c.value = value;
    c.fire('input');
    c.fire('change');
    return this;
  }

  /** The buttons that submit the form, in the order of the page: those inside it and those that name it. */
  private get buttons(): El[] {
    return this.root.elements.filter(
      (e) => e.tag === 'button' && (e.attrs.type ?? 'submit') === 'submit' && !e.disabled && (e.attrs.form ? e.attrs.form === this.form.attrs.id : e.closest('form') === this.form),
    );
  }

  /**
   * Submit: what the browser sends, which leaves out what is locked or unnamed.
   * Enter in a field presses the form's first submit button, whatever it does;
   * `press` is the name of another one. A required field left blank stops the
   * browser, so here it is an error.
   */
  submit(press?: string): URLSearchParams {
    const button = press === undefined ? this.buttons[0] : this.buttons.find((b) => b.attrs.name === press);
    if (!button) throw new Error(`the form has no button ${press ?? 'to submit it'}`);
    const blank = this.form.elements.find((e) => ['input', 'select', 'textarea'].includes(e.tag) && e.required && !e.disabled && !e.readOnly && !e.value);
    if (blank) throw new Error(`the browser does not send the form: ${blank.attrs.name} is required`);
    this.form.fire('submit');
    const out = new URLSearchParams();
    for (const e of this.form.elements) {
      if (!['input', 'select', 'textarea'].includes(e.tag) || !e.attrs.name || e.disabled) continue;
      if (['radio', 'checkbox'].includes(e.attrs.type ?? '') && !e.checked) continue;
      if (e.tag === 'select' && !e.selectedOptions.length) continue;
      out.append(e.attrs.name, e.value);
    }
    if (button.attrs.name) out.append(button.attrs.name, button.attrs.value ?? '');
    return out;
  }
}
