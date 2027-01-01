// Commands and output in a summary are shown as code, and as nothing but text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';

// Just enough of a page to hold text and code.
class FakeElement {
  constructor(tag) {
    Object.assign(this, { tag, children: [], parentElement: null, listeners: {}, attributes: {}, dataset: {}, className: '', own: '', hidden: false, scrollTop: 0 });
    this.classList = { contains: (n) => this.className.split(' ').includes(n), toggle() {} };
  }
  get textContent() { return this.own + this.children.map((c) => c.textContent).join(''); }
  set textContent(text) { for (const c of [...this.children]) c.remove(); this.own = String(text); }
  set innerHTML(_) { throw new Error('text only'); }
  append(...nodes) { for (const n of nodes) this.insertBefore(n, null); }
  replaceChildren(...nodes) { this.textContent = ''; this.append(...nodes); }
  insertBefore(n, before) {
    n.remove();
    n.parentElement = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, n);
  }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  setAttribute(k, v) { this.attributes[k] = v; }
  addEventListener() {}
  getBoundingClientRect() { return { left: 0, top: 0, bottom: 0 }; }
  all(match) { return this.children.flatMap((c) => [...(match(c) ? [c] : []), ...c.all(match)]); }
}
const document = (globalThis.document = { activeElement: null, createElement: (tag) => new FakeElement(tag), createTextNode: (text) => Object.assign(new FakeElement('#text'), { own: String(text) }) });
const { codeSpans, putText, withoutTicks } = await import('../public/inline-code.js');
const { makeTabSummary } = await import('../public/tab-summary.js');
const { groupHistory, isGeneric } = await import('../public/tab-history.js');
const { createPaneWatcher } = await import('../server/pane-watcher.js');

const marked = (text, rules = false) => codeSpans(text, { rules }).map((s) => (s.code ? `⟦${s.text}⟧` : s.text)).join('');
const PRIMES = 'Ran python3 primes.py 30. Output was 2 3 5 7 11 13 17 19 23 29.';
const GIT = 'Ran git init. Output was Initialized empty Git repository in /work/simple/.git/.';

test('the words of the fixed rules, old and new, are told from the command and its output', () => {
  for (const said of [
    'Ran ⟦python3 primes.py 30⟧. Output was ⟦2 3 5 7 11 13 17 19 23 29⟧.',
    'Ran ⟦git init⟧. Output was ⟦Initialized empty Git repository in /work/simple/.git/⟧.',
    'Ran ⟦cd .. && ls⟧. Last output: ⟦b.txt⟧.', 'Ran ⟦cd .. && ls⟧.', 'Ran ⟦git add .⟧.', 'Ran ⟦go test ./...⟧. Output was ⟦ok⟧.', 'Ran ⟦ls ..⟧. Output was ⟦/a/.⟧.', 'Ran ⟦ls ..⟧. 3 files.',
    'Ran ⟦for i in 1 2; do echo $i; done⟧.', 'Ran ⟦npm test⟧. 45 tests passed.', 'Running ⟦make⟧. Last output: ⟦All done.⟧', 'Ran ⟦cat a⟧. Output was ⟦a long li⟧…', 'Ran ⟦make al⟧…',
    'Last command: ⟦python3 primes.py 30⟧', 'Last command: ⟦git add .⟧', 'Last output: ⟦23 29⟧', 'Last command: ⟦python3 primes.py 30⟧ Last output: ⟦23 29⟧', 'Python is active. Last output: ⟦Epoch 3⟧',
    'Ran ⟦echo `date`⟧. Output was ⟦`x`⟧.', 'Claude Code exited. Ran ⟦ls⟧. Output was ⟦a⟧.',
    // Rules quote agents, too.
    'Ran the tests in a.js.', 'Fixed ⟦a.js⟧ and ran it.', 'The shell is ready.',
  ]) assert.equal(marked(/`|Fixed/.test(said) && said.startsWith('Fixed') ? said.replace(/[⟦⟧]/g, '`') : said.replace(/[⟦⟧]/g, ''), true), said);
});

test('the rules keep a dot that belongs to the command or the output', async (t) => {
  const said = async (...rows) => {
    const updates = [];
    const watcher = createPaneWatcher({ model: 'off', onUpdate: (key, u) => updates.push(u) });
    t.after(() => watcher.close());
    watcher.sync([{ key: 'one', command: 'zsh', readRecent: async () => ({ events: [] }), capture: async () => ({ command: 'zsh', text: [...rows, '$'].join('\n') }) }]);
    for (let i = 0; i < 4; i++) await setImmediate();
    return marked(updates.at(-1).summary, true);
  };
  assert.equal(await said('$ git add .'), 'Ran ⟦git add .⟧. No output.');
  assert.equal(await said('$ go list ./...', 'all fine.'), 'Ran ⟦go list ./...⟧. Output was ⟦all fine⟧.');
  assert.equal(await said('$ find .', '/tmp/.'), 'Ran ⟦find .⟧. Output was ⟦/tmp/.⟧.');
  assert.equal(await said('$ python3 primes.py 30', '2 3 5 7 11 13 17 19 23 29'), 'Ran ⟦python3 primes.py 30⟧. Output was ⟦2 3 5 7 11 13 17 19 23 29⟧.');
});

test('a model says it with ticks, and older ones in one known phrase', () => {
  for (const [text, said] of [
    ['Ran `ls -la`. Output was `a.b`.', 'Ran ⟦ls -la⟧. Output was ⟦a.b⟧.'],
    ['Done (`x`), then `y`: ok', 'Done (⟦x⟧), then ⟦y⟧: ok'],
    ['Ran python3 primes.py 30, which printed the primes 2 3 5 7 11.', 'Ran ⟦python3 primes.py 30⟧, which printed the primes ⟦2 3 5 7 11⟧.'],
    [PRIMES, 'Ran ⟦python3 primes.py 30⟧. Output was ⟦2 3 5 7 11 13 17 19 23 29⟧.'],
    ['Ran `python3 pri…', 'Ran ⟦python3 pri⟧…'],
  ]) assert.equal(marked(text), said);
  for (const text of ['Ran the tests, which printed 3 4.', 'Ran npm test, which printed an error.', 'Ran the tests. Output was fine.', 'it`s and that`s', 'a ` b ` c', '``x``', '```js', '`', '``', '`open', '\\`x\\`', 'a`b`c', '`two\nlines`', ''])
    assert.equal(marked(text), text, text);
  assert.equal(withoutTicks('Ran `ls`.'), 'Ran ls.');
  assert.ok(codeSpans('`'.repeat(50_000)).length <= 1 && codeSpans('Ran a '.repeat(20_000)).length === 1, 'also when it is long');
});

test('it is text in the page, whatever it says, and stays in place when nothing changed', () => {
  const p = document.createElement('p');
  putText(p, 'See `<img src=x onerror=alert(1)>` and <b>[x](javascript:y)</b> **z**');
  assert.deepEqual(p.children.map((c) => [c.tag, c.textContent]), [['#text', 'See '], ['code', '<img src=x onerror=alert(1)>'], ['#text', ' and <b>[x](javascript:y)</b> **z**']]);
  const [, code] = p.children;
  putText(p, 'See `<img src=x onerror=alert(1)>` and <b>[x](javascript:y)</b> **z**');
  assert.equal(p.children[1], code, 'a selection in it stays');
  putText(p, 'See x');
  assert.deepEqual([p.children.length, p.textContent], [0, 'See x']);
});

test('the summary, the report and the history show it, and ticks make no second entry', () => {
  const view = makeTabSummary({ onTerminal() {}, onMenu() {} });
  const codes = () => view.el.all((e) => e.tag === 'code').map((e) => e.textContent);
  const status = {
    state: 'idle', summary: PRIMES, model: 'rules', updatedAt: 9000, report: { done: ['Added `primes.py`'] },
    history: [{ at: 1000, state: 'idle', summary: GIT, model: 'rules' }, { at: 2000, state: 'idle', summary: 'Ran `make`, and `a.o` was built.', model: 'small', report: { open: ['`b.o` is missing'] } }],
  };
  view.update('tab', status);
  assert.deepEqual(codes(), ['python3 primes.py 30', '2 3 5 7 11 13 17 19 23 29', 'primes.py', 'make', 'a.o', 'b.o', 'git init', 'Initialized empty Git repository in /work/simple/.git/']);
  assert.equal(view.el.all((e) => e.className === 'summary')[0].textContent, PRIMES);
  const kept = view.el.all((e) => e.tag === 'code');
  view.update('tab', structuredClone(status));
  assert.deepEqual(view.el.all((e) => e.tag === 'code').map((e, i) => e === kept[i]), kept.map(() => true));
  const twice = [{ at: 1, state: 'idle', summary: 'Ran make. Output was ok.', model: 'rules' }, { at: 2, state: 'idle', summary: 'Ran `make`. Output was `ok`.', model: 'small' }];
  assert.deepEqual(groupHistory(twice).map((g) => [g.count, g.variants.length]), [[2, 0]]);
  assert.ok(isGeneric({ state: 'working', summary: '`make` is running.' }));
});
