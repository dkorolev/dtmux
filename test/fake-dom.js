// Just enough of a page for the parts of public/ that make their own elements.
export class FakeElement {
  constructor(tag) {
    Object.assign(this, { tag, children: [], parent: null, listeners: {}, attributes: {}, dataset: {}, style: Object.defineProperty({}, 'setProperty', { value(k, v) { this[k] = v; } }), className: '', own: '', hidden: false, disabled: false, value: '', scrollHeight: 40, scrollTop: 0, selectionStart: 0, selectionEnd: 0 });
    const names = () => new Set(this.className.split(' ').filter(Boolean));
    this.classList = {
      contains: (n) => names().has(n),
      add: (n) => this.classList.toggle(n, true),
      toggle: (n, on = !names().has(n)) => {
        const all = names();
        if (on) all.add(n);
        else all.delete(n);
        this.className = [...all].join(' ');
      },
    };
  }
  get textContent() { return this.own + this.children.map((c) => c.textContent).join(''); }
  set textContent(text) { this.children = []; this.own = String(text); }
  append(...nodes) { for (const n of nodes) { n.remove(); n.parent = this; this.children.push(n); } }
  insertBefore(n, before) { n.remove(); n.parent = this; this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, n); }
  replaceChildren(...nodes) { for (const c of [...this.children]) c.remove(); this.append(...nodes); }
  get firstChild() { return this.children[0] ?? null; }
  get lastChild() { return this.children.at(-1) ?? null; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  setAttribute(k, v) { this.attributes[k] = v; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn); }
  get isConnected() { return document.body.contains(this); }
  contains(other) { for (let e = other; e; e = e.parent) if (e === this) return true; return false; }
  focus() { if (!this.disabled) document.activeElement = this; }
  setSelectionRange(a, b) { [this.selectionStart, this.selectionEnd] = [a, b]; }
  get parentElement() { return this.parent; }
  getBoundingClientRect() { return { top: 0, bottom: 0 }; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  all(match) { return this.children.flatMap((c) => [...(match(c) ? [c] : []), ...c.all(match)]); }
  // Bubbles like the real one. Returns the event, with what became of it.
  fire(type, init = {}) {
    const e = { type, target: this, repeat: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...init };
    if (type === 'click' && this.disabled) return e;
    for (let at = this; at && !e.stopped; at = at.parent) for (const fn of at.listeners[type] ?? []) fn(e);
    return e;
  }
}
export function fakePage() {
  const body = new FakeElement('body');
  const listeners = {};
  globalThis.document = {
    body, activeElement: body, visibilityState: 'visible',
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => Object.assign(new FakeElement('#text'), { own: String(text) }),
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
    fire: (type) => listeners[type]?.forEach((fn) => fn({ type })),
  };
  globalThis.innerHeight = 900;
  return globalThis.document;
}
