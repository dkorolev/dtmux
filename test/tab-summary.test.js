// The summary view of a tracked tab, on just enough of a page to hold it.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.TZ = 'Asia/Tokyo'; // no summer time, and far from where tests run
const { clockText, fullTime, makeTabSummary } = await import('../public/tab-summary.js');

class FakeElement {
  constructor(tag) {
    Object.assign(this, { tag, children: [], parentElement: null, listeners: {}, attributes: {}, dataset: {}, className: '', own: '', hidden: false, scrollTop: 0 });
    const names = () => this.className.split(' ').filter(Boolean);
    this.classList = {
      contains: (n) => names().includes(n),
      toggle: (n, on) => (this.className = [...names().filter((x) => x !== n), ...(on ? [n] : [])].join(' ')),
    };
  }
  get textContent() { return this.own + this.children.map((c) => c.textContent).join(''); }
  set textContent(text) { for (const c of [...this.children]) c.remove(); this.own = String(text); }
  set innerHTML(_) { throw new Error('text only'); }
  append(...nodes) { for (const n of nodes) this.insertBefore(n, null); }
  replaceChildren(...nodes) { for (const c of [...this.children]) c.remove(); this.own = ''; this.append(...nodes); }
  insertBefore(n, before) {
    n.remove();
    n.parentElement = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, n);
  }
  remove() {
    if (document.activeElement === this || this.all(() => true).includes(document.activeElement)) document.activeElement = null;
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  setAttribute(k, v) { this.attributes[k] = v; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  focus() { document.activeElement = this; }
  getBoundingClientRect() { return { left: 3, top: 0, bottom: 0 }; }
  all(match) { return this.children.flatMap((c) => [...(match(c) ? [c] : []), ...c.all(match)]); }
  fire(type, init = {}) {
    const e = { type, preventDefault() { this.prevented = true; }, ...init };
    for (const fn of this.listeners[type] ?? []) fn(e);
    return e;
  }
}
globalThis.document = { activeElement: null, createElement: (tag) => new FakeElement(tag), createTextNode: (text) => Object.assign(new FakeElement('#text'), { own: String(text) }) };

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5); // 12:04:05 in Tokyo
const entry = (secondsAgo, summary, state = 'working') => ({ at: NOW - secondsAgo * 1000, state, summary, model: 'rules' });
const status = (history, more = {}) => ({ state: 'working', summary: 'Now.', model: 'rules', updatedAt: NOW - 90_000, lastOutputAt: NOW - 7000, command: 'node', cwd: '/work', recording: true, dir: '/recordings/one', history, ...more });
function view(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const v = makeTabSummary({ onTerminal() {}, onMenu() {}, ...options });
  const one = (name) => v.el.all((e) => e.classList.contains(name))[0];
  return { ...v, one, list: v.el.all((e) => e.tag === 'ol')[0], times: () => v.el.all((e) => e.classList.contains('when')) };
}

test('the clock has the local date and time and the zone, and moves by itself', (t) => {
  const v = view(t);
  v.update('tab', status([entry(60, 'Before.')]));
  assert.equal(fullTime(NOW), '2026-01-02 12:04:05');
  assert.equal(v.one('clock').textContent, '2026-01-02 12:04:05 GMT+9');
  const [row] = v.list.children;
  t.mock.timers.setTime(NOW + 1000);
  v.tick();
  assert.equal(v.one('clock').textContent, clockText(NOW + 1000));
  assert.match(v.one('clock').textContent, /12:04:06/);
  assert.equal(v.list.children[0], row);
});

test('a time says its age, and in full in the same place on focus, Enter or a tap, with no title', (t) => {
  const v = view(t);
  v.update('tab', status([entry(3600, 'Before.')]));
  const times = v.times();
  assert.deepEqual(times.map((e) => e.children.map((c) => c.textContent)), [
    ['1m ago', '2026-01-02 12:02:35'],
    ['7s ago', '2026-01-02 12:03:58'],
    ['1h ago', '2026-01-02 11:04:05'],
  ]);
  for (const e of times) assert.deepEqual([e.tabIndex, e.attributes.role, e.attributes['aria-pressed']], [0, 'button', 'false']);
  assert.equal(times[2].attributes['aria-label'], 'At 2026-01-02 11:04:05');
  assert.equal(times[2].dateTime, '2026-01-02T02:04:05.000Z');
  const [time] = times;
  const pinned = () => [time.classList.contains('pinned'), time.attributes['aria-pressed']];
  assert.equal(time.fire('keydown', { key: 'Enter' }).prevented, true);
  assert.deepEqual(pinned(), [true, 'true']);
  time.fire('blur');
  assert.deepEqual(pinned(), [false, 'false']);
  time.fire('pointerdown', { pointerType: 'touch' });
  time.fire('click');
  assert.deepEqual(pinned(), [true, 'true']);
  time.fire('click');
  assert.deepEqual(pinned(), [false, 'false']);
  time.fire('pointerdown', { pointerType: 'mouse' }); // it is pointed at already
  time.fire('click');
  assert.deepEqual(pinned(), [false, 'false']);
  for (const e of v.el.all((x) => x.tag !== 'button')) assert.equal(e.title, undefined, e.className);
});

test('the newest entry is first, is only text, and takes no focus from an older one', (t) => {
  const v = view(t);
  const old = [entry(300, 'First.'), entry(200, 'Second.', 'idle')];
  v.update('tab', status(old));
  const said = () => v.list.children.map((li) => li.children[2].children[0].textContent);
  assert.deepEqual(said(), ['Second.', 'First.']);
  const rows = [...v.list.children];
  rows[1].children[0].focus();
  v.update('tab', status([...old, entry(100, '<b>Third</b>', 'error')]));
  assert.deepEqual(said(), ['<b>Third</b>', 'Second.', 'First.']);
  assert.deepEqual(v.list.children.slice(1), rows);
  assert.equal(document.activeElement, rows[1].children[0]);
  // What is shown above is not repeated.
  v.update('tab', status(old, { state: 'idle', summary: 'Second.' }));
  assert.deepEqual(said(), ['First.']);
  // What says the same again is one row, which says how often, and is the same row still.
  const [first] = v.list.children;
  v.update('tab', status([...old.slice(0, 1), entry(250, 'Other.'), entry(150, 'First.')]));
  assert.deepEqual(said(), ['First.', 'Other.']);
  assert.equal(v.list.children[0], first);
  const [details, hidden] = v.list.children.map((li) => li.children[2].children[1]);
  assert.deepEqual([details.hidden, details.children[0].textContent, hidden.hidden], [false, 'seen 2 times', true]);
  // An agent's report is listed above, and with the row of its summary.
  const report = { agent: 'Codex', model: 'gpt-9 demo', done: ['I added the parser.'], decisions: ['I kept CSV because of Excel.'] };
  v.update('tab', status([{ ...entry(400, 'Parsing.'), report }], { report }));
  assert.deepEqual(v.one('report').children.map((row) => row.children.map((c) => c.textContent)), [['Done so far', 'I added the parser.'], ['Decision', 'I kept CSV because of Excel.'], ['Agent', 'Codex'], ['Agent’s model', 'gpt-9 demo']]);
  assert.deepEqual(v.list.children[0].children[2].children[1].children[1].children.map((c) => c.textContent), ['Done: I added the parser.', 'Decision: I kept CSV because of Excel.']);
  v.update('tab', status([]));
  assert.equal(v.one('report').hidden, true);
  v.update('tab', status([]));
  assert.equal(v.list.hidden, true);
});

test('who has scrolled down keeps their place when something new comes in', (t) => {
  const v = view(t);
  const old = Array.from({ length: 20 }, (_, i) => entry(1000 - i * 10, `Step ${i}.`));
  v.update('tab', status(old));
  // Every row is 40 high, below 200 of what is above the list.
  t.mock.method(FakeElement.prototype, 'getBoundingClientRect', function () {
    if (this === v.el) return { top: 0, bottom: 300 };
    const i = v.list.children.indexOf(this);
    const top = (i < 0 ? 0 : 200 + i * 40) - v.el.scrollTop;
    return { top, bottom: top + 40 };
  });
  v.update('tab', status([...old, entry(5, 'New.')]));
  assert.equal(v.el.scrollTop, 0, 'at the top it is seen');
  v.el.scrollTop = 420;
  v.update('tab', status([...old, entry(5, 'New.'), entry(4, 'Newer.')]));
  assert.equal(v.el.scrollTop, 460);
});

test('the recording folder is not on the summary, and More opens the menu of the tab', (t) => {
  const asked = [];
  const v = view(t, { onMenu: (...at) => asked.push(at) });
  v.update('tab', status([]));
  const buttons = v.el.all((e) => e.tag === 'button' && !e.classList.contains('elapsed'));
  assert.deepEqual(buttons.map((b) => b.textContent), ['Show terminal', 'More…']);
  assert.ok(!v.el.textContent.includes('/recordings'));
  buttons[1].fire('click');
  assert.deepEqual(asked, [[3, 4]]);
});

test('a step says how long it took, and the one that goes on counts', (t) => {
  const v = view(t);
  const took = () => v.el.all((e) => e.classList.contains('took')).map((e) => [e.textContent, e.hidden]);
  const step = { from: NOW - 130_000, to: NOW - 5000, rec: 'r' };
  v.update('tab', status([{ ...entry(600, 'Built it.', 'idle'), span: { from: NOW - 700_000, to: NOW - 610_000, about: true } }, entry(300, 'Unknown.', 'idle')], { step }));
  assert.deepEqual(took(), [['2m 10s', false], ['', true], ['~1m 30s', false]]);
  t.mock.timers.setTime(NOW + 5000);
  v.tick();
  assert.equal(took()[0][0], '2m 15s');
  // At rest it is as long as its output was.
  v.update('tab', status([], { state: 'idle', step }));
  assert.deepEqual(took(), [['2m 05s', false]]);
  v.update('tab', status([], { state: 'idle' }));
  assert.deepEqual(took(), [['', true]]);
});

test('the buttons of a summary are those that it was given something to do for', () => {
  const names = (options) => makeTabSummary({ onTerminal() {}, onMenu() {}, ...options }).el.all((e) => e.tag === 'button' && !e.classList.contains('elapsed')).map((b) => b.textContent);
  assert.deepEqual(names({ onAsk() {}, onSplit() {} }), ['Give instruction…', 'Show terminal', 'Split view', 'More…']);
  assert.deepEqual(names({ onSummary() {} }), ['Show terminal', 'Show summary', 'More…']);
});
