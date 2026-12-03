// Tiny DOM helpers for building the control panel.

type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, any> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.setAttribute('style', v);
    else if (k in el && typeof v !== 'string') (el as any)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c != null && c !== false) el.append(c);
  return el;
}

export function section(title: string, ...children: Child[]) {
  return h('details', { class: 'section', open: true }, h('summary', {}, title), ...children);
}

export function row(label: string, ...controls: Child[]) {
  return h('div', { class: 'row' }, h('label', {}, label), h('div', { class: 'ctl' }, ...controls));
}

export function slider(
  label: string,
  value: number,
  min: number,
  max: number,
  step: number,
  onInput: (v: number) => void,
) {
  const num = h('input', { type: 'number', value: String(value), min, max, step, class: 'num' });
  const range = h('input', { type: 'range', value: String(value), min, max, step });
  range.addEventListener('input', () => {
    num.value = range.value;
    onInput(parseFloat(range.value));
  });
  num.addEventListener('change', () => {
    const v = parseFloat(num.value);
    if (Number.isNaN(v)) return;
    range.value = String(v);
    onInput(v);
  });
  return row(label, range, num);
}

export function color(label: string, value: string, onInput: (v: string) => void) {
  const inp = h('input', { type: 'color', value });
  inp.addEventListener('input', () => onInput(inp.value));
  return row(label, inp);
}

export function check(label: string, value: boolean, onChange: (v: boolean) => void, title?: string) {
  const inp = h('input', { type: 'checkbox', checked: value });
  inp.addEventListener('change', () => onChange(inp.checked));
  return h('label', { class: 'check', title }, inp, h('span', {}, label));
}

export interface Option {
  value: string;
  label: string;
}

export function selectEl(options: Option[], value: string, onChange: (v: string) => void) {
  const sel = h('select', {});
  for (const o of options) sel.append(h('option', { value: o.value, selected: o.value === value }, o.label));
  sel.value = value;
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

export function select(label: string, options: Option[], value: string, onChange: (v: string) => void) {
  return row(label, selectEl(options, value, onChange));
}

export function button(text: string, onClick: () => void, cls = '', title?: string) {
  return h('button', { class: cls, onclick: onClick, title }, text);
}

export function pickFiles(accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const inp = h('input', { type: 'file', accept, multiple });
    inp.addEventListener('change', () => resolve([...(inp.files ?? [])]));
    inp.click();
  });
}

let toastTimer: number | undefined;
export function toast(msg: string, error = false) {
  const el = document.getElementById('toast')!;
  el.textContent = msg;
  el.className = error ? 'show error' : 'show';
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.className = ''), error ? 6000 : 2500);
}
