// The split view and the instruction field, against a made-up page. No
// microphone, model or terminal is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakePage } from './fake-dom.js';

const document = fakePage();
const { LEFT, makeTabControl, shortcut } = await import('../public/tab-control.js');
const { CLOUD_NOTICE, makeDictation } = await import('../public/dictation.js');
const { makeDivider, makeSplitSizes, makeSplitView, splitGeometry } = await import('../public/split-view.js');
const { makeTabSummary } = await import('../public/tab-summary.js');
const { makeTabViews } = await import('../public/tab-views.js');

const DRAFT = { ticket: 'T1', program: 'zsh', agent: false, input: 'make test', model: 'small' };

const shown = (e) => !e || (!e.hidden && shown(e.parent));
function setup({ mac = true, Recognition = null } = {}) {
  const sent = [];
  const notices = [];
  const statuses = { one: {}, two: {} };
  let now = 10_000;
  const ticks = new Set();
  const terminals = [];
  const control = makeTabControl({ send: (m) => sent.push(m), focus() {}, notice: (n) => notices.push(n), statusOf: (t) => statuses[t.uid], now: () => now, every: (fn) => (ticks.add(fn), () => ticks.delete(fn)), onTerminal: (t) => terminals.push(t.uid), mac, Recognition, lang: 'en-US' });
  const tab = (n, uid, active, more) => ({ id: `@${n}`, uid, name: uid, tracked: true, active, ...more });
  const state = (active = 'one', more = {}) => ({ windows: [tab(1, 'one', active === 'one', more), tab(2, 'two', active === 'two')], panes: [{ id: '%1', window: '@1' }, { id: '%2', window: '@2' }] });
  const inline = (uid = 'one', s = state(uid)) => {
    const form = control.inline(s.windows.find((w) => w.uid === uid), s);
    document.body.append(form.el);
    return Object.assign(parts(form.el), { form });
  };
  const parts = (root) => {
    const [request, preview] = root.all((e) => e.tag === 'textarea');
    return {
      root, request, preview,
      button: (text) => root.all((e) => e.tag === 'button' && e.textContent === text && shown(e))[0],
      status: () => root.all((e) => e.classList.contains('outcome'))[0].textContent,
      type(field, text) {
        field.focus();
        field.value = text;
        field.fire('input');
      },
      // A preview alone, which the key in the instruction is not.
      ask: () => root.all((e) => e.tag === 'button' && /^Preview/.test(e.textContent) && shown(e))[0].fire('click'),
      enter: (field, more = {}) => field.fire('keydown', { key: 'Enter', metaKey: true, ctrlKey: false, ...more }),
    };
  };
  return { control, sent, notices, ticks, terminals, tick: (ms) => { now += ms; for (const fn of [...ticks]) fn(); }, statuses, state, inline, parts, pass: (ms) => (now += ms), of: (action) => sent.filter((m) => m.action === action) };
}

test('Enter alone is a new line, and never previews or sends while composing or with other keys', () => {
  const key = (more) => ({ key: 'Enter', metaKey: false, ctrlKey: false, ...more });
  const act = (more, field = 'request', mac = true) => shortcut(key(more), { field, mac });
  assert.deepEqual([act({ metaKey: true }), act({ ctrlKey: true }), act({}), act({ shiftKey: true })], ['preview', 'preview', null, null]);
  assert.deepEqual([act({ metaKey: true }, 'preview'), act({ ctrlKey: true }, 'preview'), act({ ctrlKey: true }, 'preview', false), act({}, 'preview')], ['send', 'line', 'send', 'line']);
  for (const more of [{ isComposing: true }, { keyCode: 229 }, { altKey: true }, { shiftKey: true }, { ctrlKey: true }, { key: 'a' }])
    for (const field of ['request', 'preview']) assert.equal(shortcut({ ...key({ metaKey: true }), ...more }, { field, mac: true }), more.ctrlKey && field === 'preview' ? 'line' : null, JSON.stringify(more));
});

for (const kind of ['a split tab', 'the dialog']) {
  test(`in ${kind} the button previews, and Cmd+Enter then pastes once, whatever is held down or clicked twice`, () => {
    const s = setup();
    let f;
    if (kind === 'a split tab') f = s.inline();
    else {
      s.control.ask(s.state().windows[0], s.state());
      f = s.parts(document.body.children.at(-1));
    }
    assert.equal(f.button('Preview').disabled, true);
    f.type(f.request, 'run the tests');
    assert.ok(!f.enter(f.request, { metaKey: false }).prevented, 'a new line');
    const e = f.enter(f.request);
    assert.ok(e.prevented && e.stopped, 'not for the page or the terminal');
    f.enter(f.request, { repeat: true });
    f.enter(f.request);
    assert.equal(s.of('preview').length, 1);
    f.request.fire('keydown', { key: 'Escape' }); // that one would go out by itself
    f.ask();
    const { id, w, uid, instruction } = s.of('preview').at(-1);
    assert.deepEqual([w, uid, instruction], ['@1', 'one', 'run the tests']);
    s.control.onMessage({ id, ...DRAFT });
    assert.equal(document.activeElement, f.preview);
    // The second click of a double click, and the same keys held or hit again.
    f.button('Paste + Enter').fire('click');
    assert.match(f.status(), /^Not sent yet\. .* press again\.$/);
    f.enter(f.preview);
    s.pass(300);
    f.button('Paste + Enter').fire('click');
    assert.equal(s.of('send').length, 0, 'nothing is sent later, either');
    f.enter(f.preview, { repeat: true });
    f.enter(f.preview, { metaKey: false });
    assert.equal(s.of('send').length, 0);
    f.enter(f.preview);
    f.enter(f.preview);
    f.button('Sending…').fire('click');
    assert.deepEqual(s.of('send'), [{ t: 'tab-control', action: 'send', id, ticket: 'T1', input: 'make test' }]);
    s.control.onMessage({ id, sent: true });
    assert.equal(f.request.value, '');
    assert.match(kind === 'a split tab' ? f.status() : s.notices.at(-1), /^Sent to one\. Pasted, and pressed Enter\.$/);
    s.control.close();
  });
}

test('an edited draft can be sent at once, and is checked first', () => {
  const s = setup();
  const f = s.inline();
  f.type(f.request, 'run the tests');
  f.ask();
  s.control.onMessage({ id: s.of('preview')[0].id, ...DRAFT });
  f.type(f.preview, 'make\ntest');
  f.enter(f.preview);
  assert.equal(s.of('send').length, 0);
  assert.equal(f.status(), 'Not ready to send. Use one line of plain text.');
  f.type(f.preview, 'make test -j2');
  f.enter(f.preview);
  assert.equal(s.of('send')[0].input, 'make test -j2');
  // It did not get there: the texts stay, the approval does not.
  s.control.onMessage({ id: s.of('send')[0].id, error: 'The tab or program changed.', pasted: 'no', code: 'stale' });
  assert.deepEqual([f.request.value, f.preview.value, f.status()], ['run the tests', 'make test -j2', 'Nothing sent. The tab or program changed.']);
  f.enter(f.preview);
  assert.equal(s.of('send').length, 1);
  // The edited line is kept for the same program, and there is a way out of it.
  f.button('Preview again').fire('click');
  s.control.onMessage({ id: s.of('preview').at(-1).id, ...DRAFT, ticket: 'T2', input: 'make check' });
  assert.equal(f.preview.value, 'make test -j2');
  f.button('Use the new draft').fire('click');
  assert.equal(f.preview.value, 'make check');
  f.button('Use my edited line').fire('click');
  assert.equal(f.preview.value, 'make test -j2');
  s.pass(1000);
  f.enter(f.preview);
  assert.deepEqual([s.of('send').at(-1).ticket, s.of('send').at(-1).input], ['T2', 'make test -j2']);
});

test('an edited message for an agent is not what a shell gets after it left', () => {
  const s = setup();
  const f = s.inline();
  f.type(f.request, 'fix it');
  f.ask();
  s.control.onMessage({ id: s.of('preview')[0].id, ...DRAFT, agent: true, program: 'Claude Code', input: 'fix it', own: true });
  f.type(f.preview, 'fix it; rm the old one');
  f.enter(f.preview);
  s.control.onMessage({ id: s.of('send')[0].id, error: 'The tab or program changed.', pasted: 'no', code: 'stale' });
  f.button('Preview again').fire('click');
  s.control.onMessage({ id: s.of('preview').at(-1).id, ...DRAFT });
  assert.equal(f.preview.value, 'make test');
  assert.match(f.status(), /Another program/);
  assert.ok(f.button('Use my edited line'));
});

test('going to another tab or losing the connection ends an approval, and keeps each tab’s text', () => {
  for (const how of ['switch', 'lost', 'keys']) {
    const s = setup();
    const f = s.inline();
    f.type(f.request, 'run the tests');
    f.ask();
    const { id } = s.of('preview')[0];
    s.control.onMessage({ id, ...DRAFT });
    f.type(f.preview, 'make test -j4');
    if (how === 'switch') s.control.suspend(LEFT);
    if (how === 'lost') s.control.suspend('Gone.', { lost: true });
    if (how === 'keys') s.control.sync(s.state('two'));
    assert.deepEqual(s.of('cancel').map((m) => m.id), [id], how);
    s.pass(1000);
    f.enter(f.preview);
    s.control.onMessage({ id, ...DRAFT }); // late
    f.enter(f.preview);
    assert.equal(s.of('send').length, 0, how);
    assert.deepEqual([f.request.value, f.preview.value], ['run the tests', 'make test -j4']);
    if (how === 'lost') {
      f.ask();
      assert.equal(s.of('preview').length, 1, 'nobody is there to ask');
    }
    s.control.sync(s.state());
    assert.equal(f.button('Preview again').disabled, false);
    // Another tab has its own text, and this one has it again when it is back.
    f.form.dispose();
    assert.equal(s.inline('two').request.value, '');
    const again = s.inline('one');
    assert.deepEqual([again.request.value, again.preview.value], ['run the tests', 'make test -j4']);
    assert.ok(again.button('Preview again'));
    again.ask();
    assert.equal(s.of('preview').at(-1).uid, 'one');
  }
});

test('a tab that cannot be given anything says why, and what is going out is interrupted when it is left', () => {
  const s = setup();
  const f = s.inline();
  f.type(f.request, 'x');
  s.control.sync(s.state('one', { watch: { host: 'a' } }));
  assert.match(f.root.textContent, /read-only/);
  f.ask();
  assert.equal(s.sent.length, 0);
  s.control.sync(s.state());
  f.ask();
  s.control.onMessage({ id: 1, ...DRAFT });
  s.pass(1000);
  f.enter(f.preview);
  s.control.suspend(LEFT);
  assert.equal(s.of('cancel').length, 1);
  assert.match(f.status(), /Interrupted while sending/);
  assert.equal(f.preview.value, 'make test');
});

test('a render keeps the focus, and in a split tab no dialog opens', () => {
  const s = setup();
  const f = s.inline();
  const boxes = document.body.children.length;
  s.control.ask(s.state().windows[0], s.state());
  assert.equal(document.body.children.length, boxes);
  assert.equal(document.activeElement, f.request);
  f.type(f.request, 'half a th');
  s.control.sync(s.state('one', { name: 'other' }));
  s.control.refresh(s.state().windows[0], s.state());
  assert.deepEqual([document.activeElement, f.request.value], [f.request, 'half a th']);
  f.request.setSelectionRange(0, 4);
  f.form.insert('most of');
  assert.equal(f.request.value, 'most of a th');
});

test('the terminal and the panel share the page without overlap, at any size', () => {
  const cell = { w: 7.8, h: 15.5 };
  for (const [w, h, mode] of [[1600, 900, 'side'], [1000, 700, 'side'], [820, 400, 'side'], [700, 900, 'stacked'], [390, 700, 'stacked'], [390, 420, 'panel'], [2600, 1400, 'side']]) {
    for (const c of [cell, { w: 19, h: 38 }]) {
      const g = splitGeometry(w, h, c);
      assert.equal(g.mode, mode);
      const { panel, term } = g;
      assert.deepEqual([panel.x, panel.y], [0, 0], 'the instruction is at the top');
      if (!term) continue;
      // Below the panel there is room for the line above the terminal, too.
      if (mode === 'side') assert.ok(panel.x + panel.w <= term.x);
      else assert.deepEqual([term.x, term.y - 26 - (panel.y + panel.h), term.y + term.h], [0, 8, h]);
      assert.ok(term.cols * c.w <= term.w && term.rows * c.h <= term.h && term.x + term.w <= w && term.y + term.h <= h);
      assert.ok(panel.x + panel.w <= w && panel.y + panel.h <= h);
    }
  }
  const { panel } = splitGeometry(1400, 900, cell);
  assert.equal(panel.w, 560);
});

test('the instruction is on top, and below it what is now and what was before, the newest first', () => {
  const s = setup();
  const f = s.inline();
  const summary = makeTabSummary({ onTerminal() {}, onMenu() {}, onCopy() {} });
  const { panel } = makeSplitView({ summary, composer: f.form });
  assert.deepEqual(panel.children, [f.form.el, summary.el]);
  const said = (at, text) => ({ at, state: 'working', summary: text });
  const history = [said(1000, 'Wrote the importer.'), said(2000, 'Ran nine tests.'), said(3000, 'Fixed the parser.')];
  const update = (now) => summary.update('one', { state: 'working', summary: now, updatedAt: 9000, history });
  const list = () => summary.el.all((e) => e.tag === 'ol')[0].children;
  const texts = () => list().map((li) => li.children[2].children[0].textContent);
  update('Writes the docs.');
  assert.deepEqual(texts(), ['Fixed the parser.', 'Ran nine tests.', 'Wrote the importer.']);

  // A page of rows 50 px high, below 100 px of what is now.
  const box = summary.el;
  box.getBoundingClientRect = () => ({ top: 0, bottom: 200 });
  const place = (e, top, height) => (e.getBoundingClientRect = () => ({ top: top() - box.scrollTop, bottom: top() + height - box.scrollTop }));
  for (const e of box.children[0].children) if (e.tag !== 'ol') place(e, () => 0, 100);
  const lay = () => { for (const li of list()) place(li, () => 100 + list().indexOf(li) * 50, 50); };
  lay();
  const create = document.createElement;
  document.createElement = (tag) => {
    const e = create(tag);
    if (tag === 'li') place(e, () => 100 + list().indexOf(e) * 50, 50);
    return e;
  };
  try {
    f.type(f.request, 'half a thought');
    history.push(said(4000, 'Read the manual.'));
    update('Writes the docs.');
    assert.deepEqual([texts()[0], box.scrollTop], ['Read the manual.', 0], 'at the top, what is new is in sight');
    // Reading "Ran nine tests.": it stays where it is on the screen.
    const mine = list()[2];
    box.scrollTop = 210;
    const at = mine.getBoundingClientRect().top;
    history.push(said(5000, 'Counted the rows.'));
    update('Writes the docs.');
    assert.deepEqual([list()[3], mine.getBoundingClientRect().top, box.scrollTop], [mine, at, 260]);
    // It is seen again and goes up. The reader stays with the one after it.
    const next = list()[4];
    const nextAt = next.getBoundingClientRect().top;
    history.push(said(6000, 'Ran nine tests.'));
    update('Writes the docs.');
    assert.deepEqual([texts()[0], list()[0], next.getBoundingClientRect().top], ['Ran nine tests.', mine, nextAt]);
    assert.deepEqual([document.activeElement, f.request.value], [f.request, 'half a thought']);
  } finally {
    document.createElement = create;
  }
});

test('each tab keeps its view across a reload, and its header goes back to the one it had', () => {
  const data = new Map([['old', '["a"]']]);
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  let views = makeTabViews(() => storage, 'new', 'old');
  assert.deepEqual([views.of('a'), views.of('b'), views.other('a'), views.other('b')], ['split', 'terminal', 'terminal', 'split'], 'a summary alone of before is a split view now');
  views.set('b', 'split');
  views.set('b', views.other('b'));
  views = makeTabViews(() => storage, 'new', 'old');
  assert.deepEqual([views.of('a'), views.of('b'), views.other('b')], ['split', 'terminal', 'split']);
  for (const bad of ['[]', '{"x":{"view":"y"}}', '{']) {
    data.set('new', bad);
    assert.equal(makeTabViews(() => storage, 'new', 'none').of('x'), 'terminal');
  }
});

function speech({ local = true, answer = 'available' } = {}) {
  const made = [];
  class Recognition {
    constructor() { made.push(this); if (local) this.processLocally = false; }
    start() { this.started = true; }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; }
    hear(text, isFinal = true) { this.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal })] }); }
  }
  if (answer) Recognition.available = async () => answer;
  return { Recognition, started: () => made.filter((r) => r.started) };
}
const tick = () => new Promise((r) => setImmediate(r));

test('a view chosen elsewhere is taken over, and one chosen here is not undone on its way', () => {
  const data = new Map([['old', '["a"]']]);
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  const views = makeTabViews(() => storage, 'new', 'old');
  const tab = (uid, view, last = view, tracked = true) => ({ id: `@${uid}`, uid, tracked, view: view && { view, last } });
  const take = (...args) => { const { changed, tell, held } = views.take(...args); return [[...changed], tell, held]; };
  // What the page had before goes to tmux, once, and only what it had.
  const [, [first]] = take([tab('a', null), tab('b', null)]);
  assert.deepEqual(first, { t: 'tab-view', id: 1, w: '@a', uid: 'a', view: 'split', last: 'split', keep: true });
  views.done(first);
  assert.deepEqual(take([tab('a', null)]), [[], [], false]);
  // A tab behind is changed like any other, and one that is not tracked is not.
  assert.deepEqual(take([tab('a', 'summary'), tab('b', 'terminal', 'split'), tab('c', 'split'), tab('d', 'split', 'split', false)]), [['c'], [], false]);
  assert.deepEqual([views.of('c'), views.of('d'), views.other('b')], ['split', 'terminal', 'split']);
  assert.equal(makeTabViews(() => storage, 'new', 'old').of('c'), 'split', 'for when it is opened again');
  // Two clicks: until tmux has the second, what it says is of before.
  const one = views.ask({ id: '@c', uid: 'c' }, 'terminal');
  const two = views.ask({ id: '@c', uid: 'c' }, 'summary');
  assert.deepEqual([one.last, two.view], ['split', 'split']);
  views.done(one);
  assert.deepEqual([take([tab('c', 'terminal', 'split')]), views.of('c')], [[[], [], false], 'split']);
  // Lost with the connection. What tmux has counts, which can be a later choice.
  views.reconnected();
  assert.deepEqual([take([tab('c', 'terminal', 'split')]), views.of('c')], [[['c'], [], false], 'terminal']);
  assert.equal(views.done(two), false);
  // With none there, what the page has is only given where there still is none.
  views.ask({ id: '@c', uid: 'c' }, 'summary');
  views.reconnected();
  const [, [again]] = take([tab('c', null)]);
  assert.deepEqual([again.view, again.keep], ['split', true]);
  // That was lost, too, and a terminal chose another one meanwhile.
  views.reconnected();
  assert.deepEqual([take([tab('c', 'terminal', 'split')]), views.of('c')], [[['c'], [], false], 'terminal']);
  views.done(views.ask({ id: '@c', uid: 'c' }, 'split'));
  // Not while something is going out in it.
  assert.deepEqual([take([tab('c', 'terminal', 'summary')], () => true), views.of('c')], [[[], [], true], 'split']);
  assert.deepEqual(take([tab('c', 'terminal', 'summary')])[0], ['c']);
});

test('a tab that is split from elsewhere takes over what is in the dialog, without its preview', () => {
  const s = setup();
  const state = s.state();
  s.control.ask(state.windows[0], state);
  const d = s.parts(document.body.all((e) => e.classList?.contains('composer')).at(-1));
  d.type(d.request, 'run the tests');
  d.ask();
  const { id, uid } = s.of('preview').at(-1);
  s.control.onMessage({ t: 'tab-control', id, ...DRAFT });
  assert.equal(s.control.leave('two'), false);
  assert.deepEqual([s.control.sending(uid), s.control.leave(uid), s.control.isOpen()], [false, true, false]);
  assert.equal(s.of('cancel').at(-1).id, id);
  const f = s.inline();
  assert.deepEqual([f.request.value, f.preview.value], ['run the tests', 'make test']);
  assert.ok(f.button('Preview again'));
  assert.equal(s.of('send').length, 0);
});

test('a browser that refuses its storage still remembers the views while the page is open', () => {
  const denied = Object.assign(new Error('denied'), { name: 'SecurityError' });
  for (const storage of [() => { throw denied; }, () => null, () => ({ getItem() { throw denied; }, setItem() { throw denied; } })]) {
    const views = makeTabViews(storage, 'new', 'old');
    assert.equal(views.of('a'), 'terminal');
    views.set('a', 'split');
    assert.deepEqual([views.of('a'), views.other('a')], ['split', 'terminal']);
  }
});

test('speech is only recognized elsewhere after a yes, each time, and nothing is downloaded', async () => {
  // `available` without `processLocally` would be ignored by the browser.
  for (const [options, local] of [[{}, true], [{ local: false }, false], [{ answer: 'downloadable' }, false], [{ answer: 'unavailable' }, false], [{ answer: null }, false]]) {
    const { Recognition, started } = speech(options);
    const states = [];
    const texts = [];
    const d = makeDictation({ Recognition, lang: 'en-US', onText: (s) => texts.push(s), onState: (...s) => states.push(s) });
    for (let i = 1; i <= 2; i++) {
      await d.start();
      assert.equal(started().length, local ? i : i - 1, JSON.stringify(options));
      if (!local) {
        assert.deepEqual(states.at(-1), ['asking', CLOUD_NOTICE]);
        d.allow();
      }
      const rec = started().at(-1);
      assert.equal(Boolean(rec.processLocally), local);
      rec.hear('run the', false);
      assert.deepEqual([states.at(-1), texts.length], [['listening', 'run the'], i - 1]);
      d.stop();
      rec.hear('run the tests'); // the end of what was said
      rec.onend();
      assert.deepEqual([d.state(), texts.length], ['idle', i]);
      rec.hear('too late');
      assert.equal(texts.length, i);
    }
  }
});

test('dictation is stopped by leaving, adds text that can be edited, and sends nothing', async () => {
  const { Recognition, started } = speech();
  for (const leave of ['switch', 'dispose', 'hidden']) {
    const s = setup({ Recognition });
    const f = s.inline();
    f.type(f.request, 'please');
    f.button('Dictate').fire('click');
    await tick();
    const rec = started().at(-1);
    rec.hear('run the tests');
    assert.equal(f.request.value, 'please run the tests');
    assert.equal(s.sent.length, 0);
    if (leave === 'switch') s.control.suspend(LEFT);
    if (leave === 'dispose') f.form.dispose();
    if (leave === 'hidden') {
      document.visibilityState = 'hidden';
      document.fire('visibilitychange');
      document.visibilityState = 'visible';
    }
    assert.ok(rec.aborted, leave);
    rec.hear('and delete it');
    rec.onend();
    assert.equal(f.request.value, 'please run the tests');
    assert.equal(s.of('send').length, 0);
  }
  const s = setup({ Recognition });
  const f = s.inline();
  f.button('Dictate').fire('click');
  await tick();
  started().at(-1).onerror({ error: 'not-allowed' });
  assert.match(f.status(), /does not allow[\s\S]*Dictation of your Mac/);
  assert.ok(f.button('Dictate'));
  assert.equal(setup().inline().button('Dictate'), undefined);
});

test('while it listens nothing can be previewed or sent, and no draft from before is left to send', async () => {
  const { Recognition, started } = speech();
  const s = setup({ Recognition });
  const f = s.inline();
  const all = (text) => f.root.all((e) => e.tag === 'button' && e.textContent === text)[0];
  const refused = () => {
    const [n, m] = [s.of('preview').length, s.of('send').length];
    s.pass(1000);
    for (const field of [f.request, f.preview]) f.enter(field);
    for (const text of ['Preview', 'Preview again', 'Paste + Enter']) all(text)?.fire('click');
    assert.deepEqual([s.of('preview').length, s.of('send').length], [n, m]);
    assert.equal((all('Preview') ?? all('Preview again')).disabled, true);
    assert.match(f.root.textContent, /Stop dictation and review the text/);
  };
  f.type(f.request, 'resume Claude');
  f.ask();
  const { id } = s.of('preview')[0];
  s.control.onMessage({ id, ...DRAFT });
  f.button('Dictate').fire('click');
  refused(); // checking
  await tick();
  const rec = started().at(-1);
  assert.deepEqual(s.of('cancel').map((m) => m.id), [id]);
  rec.hear('only if safe', false);
  assert.match(f.status(), /^Hearing: only if safe\. Stop dictation/);
  refused();
  f.button('Stop').fire('click');
  refused(); // the last words are still to come
  rec.hear('only if safe');
  rec.onend();
  assert.equal(f.request.value, 'resume Claude only if safe');
  assert.equal(s.of('preview').length, 1, 'nothing was waiting');
  f.ask();
  assert.equal(s.of('preview').at(-1).instruction, 'resume Claude only if safe');
  // A draft that is under way when it starts to listen does not show up.
  f.button('Dictate').fire('click');
  await tick();
  s.control.onMessage({ id: s.of('preview').at(-1).id, ...DRAFT });
  s.control.onMessage({ id: s.of('preview').at(-1).id, error: 'The local model is busy.' });
  assert.match(f.status(), /^Listening/);
  refused();
  started().at(-1).onend();
  assert.equal(f.button('Preview').disabled, false);
  // Asking first is no different.
  const other = setup({ Recognition: speech({ answer: 'downloadable' }).Recognition });
  const g = other.inline();
  g.type(g.request, 'x');
  g.button('Dictate').fire('click');
  await tick();
  g.ask();
  assert.equal(other.sent.length, 0);
  g.button('Do not use it').fire('click');
  g.ask();
  assert.equal(other.of('preview').length, 1);
});

test('every press is answered at once: checking, thinking with the seconds, and a way out', () => {
  const s = setup();
  const f = s.inline();
  const busy = () => f.root.all((e) => e.classList.contains('busy') && shown(e)).map((e) => e.textContent);
  f.enter(f.request);
  assert.match(f.status(), /^Nothing to preview\. Write an instruction first\.$/);
  f.type(f.request, 'run the tests');
  assert.equal(f.status(), '');
  f.button('Preview').fire('click');
  const [{ id }] = s.of('preview');
  assert.deepEqual([busy(), f.root.attributes['aria-busy']], [['Checking…'], 'true']);
  assert.equal(f.button('Checking…').disabled, true);
  s.control.onMessage({ t: 'tab-control-model', id, model: 'small' });
  assert.deepEqual([busy(), f.status()], [['Thinking…'], 'small is drafting the line. Nothing is sent to it yet.']);
  s.tick(4200);
  assert.deepEqual(busy(), ['Thinking… 4s']);
  assert.doesNotMatch(f.status(), /4s/, 'not read out every second');
  s.tick(9000);
  assert.match(f.status(), /longer than usual/);
  f.enter(f.request);
  assert.equal(s.of('preview').length, 1);
  assert.ok(f.request.fire('keydown', { key: 'Escape' }).prevented);
  assert.deepEqual([s.of('cancel').map((m) => m.id), s.ticks.size, f.request.value, f.root.attributes['aria-busy']], [[id], 0, 'run the tests', 'false']);
  assert.match(f.status(), /^Preview cancelled\./);
  s.control.onMessage({ id, ...DRAFT }); // late
  assert.equal(f.button('Paste + Enter'), undefined);
  // No answer at all.
  f.ask();
  s.tick(61_000);
  assert.match(f.status(), /^Preview timed out\. Nothing was sent/);
  // Cancel stops the draft. Its second click does not throw a line away.
  f.ask();
  s.control.onMessage({ id: s.of('preview').at(-1).id, ...DRAFT });
  f.type(f.preview, 'make test -j2');
  s.control.suspend(LEFT);
  f.enter(f.preview);
  assert.match(f.status(), /^Nothing sent\. Preview again/);
  f.button('Preview again').fire('click');
  const cancel = f.button('Cancel');
  cancel.fire('click');
  cancel.fire('click');
  assert.equal(f.preview.value, 'make test -j2');
});

test('how sending went is said as far as it is known', () => {
  for (const [answer, said, terminal] of [
    [{ error: 'Why.', pasted: 'no' }, /^Nothing sent\. Why\./, false],
    [{ error: 'Why.', pasted: 'yes' }, /^Pasted, but not submitted\. Why\./, true],
    [{ error: 'Why.', pasted: 'unknown' }, /^Check the terminal\. Why\./, true],
    [{ error: 'Why.' }, /^Check the terminal\./, true],
    [null, /^Check the terminal\. There was no answer in time/, true],
  ]) {
    const s = setup();
    const f = s.inline();
    f.type(f.request, 'x');
    f.ask();
    const [{ id }] = s.of('preview');
    s.control.onMessage({ id, ...DRAFT });
    s.pass(1000);
    f.enter(f.preview);
    assert.ok(f.button('Sending…').disabled);
    assert.equal(f.button('Cancel'), undefined);
    if (answer) s.control.onMessage({ id, ...answer });
    else s.tick(61_000);
    assert.match(f.status(), said);
    assert.equal(Boolean(f.button('Show terminal')), terminal);
    assert.deepEqual([f.request.value, f.preview.value, s.of('send').length], ['x', 'make test', 1]);
  }
  const s = setup();
  const f = s.inline();
  f.type(f.request, 'x');
  f.ask();
  s.control.onMessage({ id: 1, error: 'The model took too long.', asked: true });
  assert.equal(f.status(), 'Preview failed. Nothing sent to terminal. The model took too long.');
});

test('a list in the terminal is chosen from by instruction: a plan, one approval, and what came of it', () => {
  const s = setup();
  const f = s.inline();
  const status = (choice) => {
    s.statuses.one = { choice };
    s.control.refresh(s.state().windows[0], s.state());
  };
  const PLAN = { ticket: 'K1', program: 'Claude Code', agent: true, model: null, plan: { title: 'Open “Sunrise notebook”', about: '2 minutes ago · row 1 of 4', question: '', keys: ['↑', 'Enter'], again: false } };
  const kbd = () => f.root.all((e) => e.tag === 'kbd' && shown(e)).map((e) => e.textContent);
  const steps = () => f.root.all((e) => e.classList.contains('steps'))[0];
  status('session');
  assert.match(f.status(), /^A list of sessions is open\. Say which one to open/);
  assert.equal(f.button('Show terminal'), undefined);
  f.type(f.request, 'choose the latest terminal');
  assert.equal(f.button('Preview').disabled, false);
  f.ask();
  s.control.onMessage({ id: 1, ...PLAN });
  assert.deepEqual([kbd(), document.activeElement, f.preview.parent.hidden], [['↑', 'Enter'], steps(), true]);
  assert.match(steps().textContent, /Open “Sunrise notebook”/);
  // The guards of a line are those of keys.
  f.enter(steps());
  assert.match(f.status(), /^Not sent yet/);
  s.pass(300);
  f.button('Send keys').fire('click');
  f.enter(steps(), { repeat: true });
  f.enter(steps(), { isComposing: true });
  steps().fire('keydown', { key: 'Enter' });
  assert.equal(s.of('press').length, 0);
  f.enter(steps());
  f.enter(steps());
  assert.deepEqual(s.of('press'), [{ t: 'tab-control', action: 'press', id: 1, ticket: 'K1' }]);
  assert.ok(f.button('Pressing…').disabled);
  s.control.onMessage({ id: 1, ran: true, outcome: 'changed', closed: true, again: false, now: 'Claude Code is ready.', list: null });
  assert.equal(f.status(), 'Pressed ↑, Enter in Claude Code. Open “Sunrise notebook”. The list closed. The terminal says: Claude Code is ready.');
  assert.equal(f.request.value, '');
  // From the instruction, too, where a new line of it does not go in between.
  f.type(f.request, 'the second');
  f.ask();
  s.control.onMessage({ id: 2, ...PLAN });
  s.pass(1000);
  f.enter(f.request);
  assert.equal(s.of('press').length, 2);
  s.control.onMessage({ id: 2, ran: true, outcome: 'same', closed: false, again: false, now: '' });
  assert.match(f.status(), /^Pressed ↑, Enter in Claude Code, but no change was seen\./);
  assert.equal(f.request.value, 'the second');
  for (const [pressed, said] of [['no', /^Nothing pressed\. Why\./], ['yes', /^Stopped part-way\. Why\. Preview again/], ['unknown', /^Not known how far it got\. Why\./]]) {
    f.ask();
    const { id } = s.of('preview').at(-1);
    s.control.onMessage({ id, ...PLAN });
    s.pass(1000);
    f.enter(steps());
    s.control.onMessage({ id, error: 'Why.', pressed });
    assert.match(f.status(), said);
    assert.equal(f.request.value, 'the second');
  }
  // Stopping, and a question back.
  f.ask();
  s.control.onMessage({ id: s.of('preview').at(-1).id, ...PLAN });
  s.pass(1000);
  f.enter(steps());
  f.button('Stop').fire('click');
  assert.match(f.status(), /^Stopped\. Some keys may/);
  assert.equal(s.of('cancel').at(-1).id, s.of('press').at(-1).id);
  f.ask();
  s.control.onMessage({ id: s.of('preview').at(-1).id, error: 'Which one: “a”, “b”?', code: 'ask' });
  assert.equal(f.status(), 'Say a bit more. Which one: “a”, “b”?');
  assert.equal(document.activeElement, f.request);
});

test('a plan ends with the list, the tab or the text it was made for, and a long way is looked at again', () => {
  const PLAN = { ticket: 'K1', program: 'Codex', agent: true, model: null, plan: { title: 'Go to row 1', about: '', question: '', keys: ['↑ × 3'], again: true } };
  const start = () => {
    const s = setup();
    s.statuses.one = { choice: 'session' };
    const f = s.inline();
    f.type(f.request, 'the latest');
    f.button('Preview').fire('click');
    s.control.onMessage({ id: 1, ...PLAN });
    s.pass(1000);
    return { s, f };
  };
  for (const end of [
    ({ s }) => { s.statuses.one = {}; s.control.refresh(s.state().windows[0], s.state()); },
    ({ s }) => s.control.suspend(LEFT),
    ({ f }) => f.type(f.request, 'the oldest'),
    ({ f }) => f.button('Discard').fire('click'),
  ]) {
    const { s, f } = start();
    end({ s, f });
    assert.equal(f.button('Send keys'), undefined);
    assert.equal(s.of('cancel').length, 1);
    f.enter(f.root.all((e) => e.classList.contains('steps'))[0]);
    assert.equal(s.of('press').length, 0);
  }
  const { s, f } = start();
  for (let id = 1; id <= 3; id++) {
    s.pass(1000);
    f.enter(f.request);
    assert.equal(s.of('press').length, id, 'each is approved');
    s.control.onMessage({ id, ran: true, outcome: 'changed', closed: false, again: true, now: '' });
    assert.equal(s.of('preview').length, Math.min(3, id + 1), 'and only looked at by itself');
    if (id < 3) s.control.onMessage({ id: id + 1, ...PLAN });
  }
});

test('a chosen size leaves room for both parts, at any size of the window', () => {
  const cell = { w: 7.8, h: 15.5 };
  for (const [w, h] of [[820, 400], [1600, 900], [2600, 1400], [700, 560], [390, 900]]) {
    for (const part of [-1, 0, 0.01, 0.3, 0.5, 0.8, 1, 9]) {
      const { mode, panel, term, divider: d } = splitGeometry(w, h, cell, { side: part, stacked: part });
      assert.ok(mode === 'side' ? panel.w >= 300 && term.w >= 320 && panel.w + 8 === term.x && term.x + term.w === w : panel.h >= 220 && term.h >= 134 && panel.h + 8 + 26 === term.y && term.y + term.h === h, `${w} ${h} ${part}`);
      assert.deepEqual([d.at >= d.min && d.at <= d.max, mode === 'side' ? [d.x, d.w] : [d.y, d.h]], [true, [d.at, 8]]);
    }
  }
  // The part stays when the window changes, also through one that is too small for it.
  const at = (w) => splitGeometry(w, 900, cell, { side: 0.7 }).panel.w;
  assert.deepEqual([at(2000), at(900), at(2000)], [1400, 572, 1400]);
  for (const bad of [null, {}, { side: 'x' }, { side: NaN }]) assert.equal(splitGeometry(1400, 900, cell, bad).panel.w, 560);
  assert.equal(splitGeometry(390, 420, cell, { side: 0.5 }).divider, null);
});

test('sizes are remembered by tab and layout, and what is broken in the storage is left out', () => {
  let saved = null;
  let writes = 0;
  const storage = () => ({ getItem: () => saved, setItem: (k, v) => (writes++, (saved = v)) });
  const s = makeSplitSizes(storage, 'k');
  s.set('one', 'side', 0.6, false);
  assert.deepEqual([s.of('one').side, writes], [0.6, 0]);
  s.set('one', 'side', 0.61);
  s.set('one', 'stacked', 0.3);
  s.set('two', 'side', 0.5);
  s.set('two', 'side', null);
  const again = makeSplitSizes(storage, 'k');
  assert.deepEqual([again.of('one'), again.of('two')], [{ side: 0.61, stacked: 0.3 }, null]);
  for (let i = 0; i < 150; i++) s.set(`t${i}`, 'side', 0.5);
  assert.equal(JSON.parse(saved).length, 100);
  for (const bad of ['{', '7', '[1]', '[["a",{"side":7}],[3,{}],["b",null]]']) {
    saved = bad;
    assert.equal(makeSplitSizes(storage, 'k').of('a')?.side, undefined, bad);
  }
  const refused = makeSplitSizes(() => { throw new Error('no'); }, 'k');
  refused.set('one', 'side', 0.5);
  assert.equal(refused.of('one').side, 0.5);
});

test('the line between the parts is dragged with one pointer, moved with keys, and let go of cleanly', () => {
  const page = {};
  const real = globalThis.window;
  globalThis.window = { addEventListener: (type, fn) => (page[type] = fn), removeEventListener: (type, fn) => page[type] === fn && delete page[type] };
  try {
    for (const [w, h, mode, axis, keys] of [[1000, 700, 'side', 'clientX', ['ArrowRight', 'ArrowLeft', 'ArrowUp']], [600, 1000, 'stacked', 'clientY', ['ArrowDown', 'ArrowUp', 'ArrowRight']]]) {
      const calls = [];
      let part = null;
      const captured = new Set();
      const divider = makeDivider({ panelId: 'p', onSize: (...call) => (calls.push(call), (part = call[1]), place()) });
      const place = (width = w) => divider.place(splitGeometry(width, h, { w: 8, h: 16 }, { [mode]: part }), part);
      const { el } = divider;
      Object.assign(el, { setPointerCapture: (id) => captured.add(id), releasePointerCapture: (id) => captured.delete(id) });
      place();
      const now = () => Number(el.attributes['aria-valuenow']);
      const pointer = (type, at, more) => el.fire(type, { pointerId: 1, button: 0, buttons: 1, isPrimary: true, [axis]: at, ...more });
      const usual = now();
      assert.deepEqual([el.attributes.role, el.tabIndex, el.attributes['aria-orientation'], el.attributes['aria-controls']], ['separator', 0, mode === 'side' ? 'vertical' : 'horizontal', 'p']);

      // A click is no drag. Other buttons and fingers are nothing.
      const down = pointer('pointerdown', 400);
      assert.deepEqual([down.prevented, down.stopped, captured.size], [true, true, 1]);
      pointer('pointermove', 402);
      pointer('pointerup', 402);
      pointer('pointerdown', 400, { button: 2 });
      pointer('pointerdown', 400, { isPrimary: false });
      pointer('pointermove', 500);
      assert.deepEqual([calls, captured.size, el.className], [[], 0, 'split-divider']);

      pointer('pointerdown', 400);
      pointer('pointermove', 450);
      pointer('pointermove', 700, { pointerId: 2 });
      assert.equal(el.classList.contains('dragging'), true);
      assert.deepEqual([calls.length, calls[0][2], now()], [1, false, usual + 5]);
      pointer('pointerup', 450);
      assert.deepEqual([calls.length, calls[1][2], now(), captured.size, el.classList.contains('dragging')], [2, true, usual + 5, 0, false]);
      pointer('lostpointercapture', 450);
      assert.equal(calls.length, 2);

      // Broken off, it goes back.
      for (const stop of [() => pointer('pointercancel', 0), () => pointer('lostpointercapture', 0), () => page.keydown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })]) {
        pointer('pointerdown', 400);
        pointer('pointermove', 500);
        assert.equal(now(), usual + 15);
        stop();
        assert.deepEqual([now(), captured.size, el.classList.contains('dragging'), calls.at(-1)[2]], [usual + 5, 0, false, true]);
        pointer('pointermove', 900);
        assert.equal(now(), usual + 5);
      }
      // Let go outside the page, where nobody told.
      pointer('pointerdown', 400);
      pointer('pointermove', 420);
      pointer('pointermove', 900, { buttons: 0 });
      assert.deepEqual([now(), captured.size], [usual + 7, 0]);
      // Far off, it stops at the end.
      pointer('pointerdown', 400);
      pointer('pointermove', 9000);
      assert.equal(now(), Number(el.attributes['aria-valuemax']));
      pointer('pointerup', 9000);

      assert.equal(el.fire('dblclick').prevented, true);
      assert.deepEqual([part, now()], [null, usual]);
      const key = (k, more) => el.fire('keydown', { key: k, ...more });
      const used = key(keys[0]);
      assert.deepEqual([used.prevented, used.stopped, now() > usual], [true, true, true]);
      key(keys[1]);
      assert.equal(now(), usual);
      for (const [k, more] of [[keys[2]], ['a'], [' '], ['Enter'], [keys[0], { metaKey: true }]]) assert.equal(key(k, more).prevented, undefined, k);
      key('Home');
      assert.equal(now(), Number(el.attributes['aria-valuemin']));
      key('End');
      assert.equal(now(), Number(el.attributes['aria-valuemax']));

      // It goes away in the middle of a drag, or has no place any more.
      pointer('pointerdown', 400);
      const count = calls.length;
      divider.place(splitGeometry(390, 420, { w: 8, h: 16 }));
      assert.deepEqual([el.hidden, captured.size, el.classList.contains('dragging'), calls.length], [true, 0, false, count]);
      place();
      pointer('pointerdown', 400);
      divider.remove();
      assert.deepEqual([captured.size, page.keydown], [0, undefined]);
    }
  } finally {
    globalThis.window = real;
  }
});

test('a drag that ends before the page was painted keeps where the pointer was', () => {
  const real = globalThis.window;
  const keys = new Set();
  globalThis.window = { addEventListener: (type, fn) => keys.add(fn), removeEventListener: (type, fn) => keys.delete(fn) };
  try {
    // As in tmux-mode.js: painted in the next frame, or at once for one to keep.
    const make = (w = 1200, h = 800) => {
      const s = { sizes: makeSplitSizes(() => null, 'k'), frame: null, w, h };
      const of = () => splitGeometry(s.w, s.h, { w: 8, h: 16 }, s.sizes.of('t'));
      s.paint = () => { s.frame = null; const g = of(); s.divider.place(g, s.sizes.of('t')?.[g.mode]); };
      s.divider = makeDivider({ panelId: 'p', onSize(mode, part, keep) {
        s.sizes.set('t', mode, part, keep);
        if (keep) s.paint();
        else s.frame ??= s.paint;
      } });
      Object.assign(s.divider.el, { setPointerCapture() {}, releasePointerCapture() {} });
      s.at = () => of().divider?.at;
      s.pointer = (type, at, more) => s.divider.el.fire(type, { pointerId: 1, button: 0, buttons: 1, isPrimary: true, clientX: at, clientY: at, ...more });
      s.paint();
      return s;
    };
    const fast = make();
    assert.equal(fast.at(), 480);
    fast.pointer('pointerdown', 480);
    fast.pointer('pointermove', 570);
    fast.pointer('pointerup', 570);
    assert.deepEqual([fast.at(), fast.divider.el.style.left], [570, '570px']);
    // Without any move before it, and further than the last one.
    fast.pointer('pointerdown', 570);
    fast.pointer('pointerup', 620);
    assert.equal(fast.at(), 620);
    fast.pointer('pointerdown', 620);
    fast.pointer('pointermove', 600);
    fast.pointer('pointerup', 540);
    assert.equal(fast.at(), 540);
    // Let go unseen: where it was last held.
    fast.pointer('pointerdown', 540);
    fast.pointer('pointermove', 500);
    fast.pointer('pointermove', 900, { buttons: 0 });
    assert.equal(fast.at(), 500);
    const low = make(600, 1000);
    const from = low.at();
    low.pointer('pointerdown', from);
    low.pointer('pointermove', from + 90);
    low.pointer('pointerup', from + 90);
    assert.equal(low.at(), from + 90);

    for (const painted of [false, true]) {
      for (const stop of [(s) => s.pointer('pointercancel', 0), (s) => s.pointer('lostpointercapture', 0), (s) => [...keys].at(-1)({ key: 'Escape', preventDefault() {}, stopPropagation() {} }), (s) => s.divider.remove(), (s) => { s.w = 600; s.h = 1000; s.paint(); s.w = 1200; s.h = 800; s.paint(); }]) {
        const s = make();
        s.pointer('pointerdown', 480);
        s.pointer('pointermove', 570);
        if (painted) s.frame();
        stop(s);
        s.frame?.();
        s.pointer('pointerup', 700);
        assert.deepEqual([s.at(), s.sizes.of('t'), keys.size], [480, null, 0], `${painted} ${stop}`);
      }
    }
  } finally {
    globalThis.window = real;
  }
});

test('an agent counts as left only when that was seen, and the instruction stays if not', () => {
  const s = setup();
  const f = s.inline();
  const plan = { title: 'Leave Claude Code', about: '', question: '', keys: ['Type “/exit”', 'Enter'], again: false };
  for (const [left, now, said, kept] of [
    [false, 'Claude Code is still open.', 'Claude Code did not exit. Claude Code is still open.', 'exit the agent'],
    [true, 'Claude Code exited, and zsh is back.', 'Claude Code exited. Claude Code exited, and zsh is back.', ''],
  ]) {
    f.type(f.request, 'exit the agent');
    f.ask();
    const { id } = s.of('preview').at(-1);
    s.control.onMessage({ id, ticket: `L${id}`, program: 'Claude Code', agent: true, model: null, plan });
    s.pass(1000);
    f.button('Send keys').fire('click');
    s.control.onMessage({ id, ran: true, left, now });
    assert.deepEqual([f.status(), f.request.value], [said, kept]);
  }
});

test('one Cmd+Enter drafts a line and sends it, and until the draft is there Escape or Cancel stops it', () => {
  const DRAFT = { ticket: 'T1', program: 'zsh', agent: false, input: 'npm test', model: 'a model' };
  const start = (by = (f) => f.enter(f.request)) => {
    const s = setup();
    const f = s.inline();
    f.type(f.request, 'run the tests');
    by(f);
    return { s, f };
  };
  // It goes as soon as it is there, once.
  let { s, f } = start();
  s.control.onMessage({ id: 1, ...DRAFT });
  assert.deepEqual(s.of('send'), [{ t: 'tab-control', action: 'send', id: 1, ticket: 'T1', input: 'npm test' }]);
  assert.equal(f.preview.value, 'npm test', 'and is shown while it goes');
  s.control.onMessage({ id: 1, sent: true });
  assert.match(f.status(), /^Sent to one\./);
  assert.equal(s.of('send').length, 1);
  // While the model works, there is time to stop it.
  for (const stop of [(x) => x.root.fire('keydown', { key: 'Escape' }), (x) => x.button('Cancel').fire('click')]) {
    ({ s, f } = start());
    stop(f);
    assert.equal(f.status(), 'Preview cancelled. Nothing was sent to the terminal.');
    s.control.onMessage({ id: 1, ...DRAFT }); // it was on its way
    assert.deepEqual([s.of('send').length, s.of('cancel').length], [0, 1]);
  }
  // A question back is no line.
  ({ s, f } = start());
  s.control.onMessage({ id: 1, error: 'Which tests?', code: 'ask', asked: true });
  assert.deepEqual([s.of('send').length, f.status()], [0, 'Say a bit more. Which tests?']);
  // Nor is a line that cannot go as it is.
  ({ s, f } = start());
  s.control.onMessage({ id: 1, ...DRAFT, input: '' });
  assert.equal(s.of('send').length, 0);
  // The button previews only, as before.
  ({ s, f } = start((x) => x.button('Preview').fire('click')));
  s.control.onMessage({ id: 1, ...DRAFT });
  assert.deepEqual([s.of('send').length, f.status()], [0, 'Ready to review. Nothing is sent yet.']);
});

test('one Cmd+Enter presses the keys of a plan, and what the plan leads to is approved by hand', () => {
  const PLAN = { ticket: 'K1', program: 'Codex', agent: true, model: null, plan: { title: 'Go to row 1', about: '', question: '', keys: ['↑ × 3'], again: true } };
  const s = setup();
  s.statuses.one = { choice: 'session' };
  const f = s.inline();
  f.type(f.request, 'the latest');
  f.enter(f.request);
  s.control.onMessage({ id: 1, ...PLAN });
  assert.deepEqual(s.of('press'), [{ t: 'tab-control', action: 'press', id: 1, ticket: 'K1' }]);
  // It led to where the rest can be seen: that is previewed, and waits.
  s.control.onMessage({ id: 1, ran: true, outcome: 'changed', again: true });
  const next = s.of('preview').at(-1).id;
  s.control.onMessage({ id: next, ...PLAN, ticket: 'K2' });
  assert.equal(f.status(), 'Ready to press. Nothing is pressed yet.');
  assert.equal(s.of('press').length, 1);
});

test('the box of a split tab keeps its room, and a line that goes by one key has no field of its own', () => {
  const DRAFT = { ticket: 'T1', program: 'zsh', agent: false, input: 'npm test', model: 'a model' };
  const s = setup();
  const f = s.inline();
  const callout = () => f.root.all((e) => e.classList.contains('callout'))[0];
  const idle = () => f.root.all((e) => e.classList.contains('idle'))[0].textContent;
  // With nothing to say it is there, and says what the keys do.
  assert.deepEqual([shown(callout()), callout().dataset.kind, f.status()], [true, 'idle', '']);
  assert.match(idle(), /^⌘ Enter drafts the line and sends it\. Preview shows it first\.$/);
  assert.match(callout().title, /gets your instruction and the recent text of this terminal/);
  f.type(f.request, 'run the tests');
  f.enter(f.request);
  assert.deepEqual([shown(callout()), callout().dataset.kind, idle(), callout().title], [true, 'busy', '', '']);
  s.control.onMessage({ id: 1, ...DRAFT });
  assert.equal(shown(f.preview), false, 'nothing opens and closes on its way');
  assert.equal(document.activeElement, f.request);
  s.control.onMessage({ id: 1, sent: true });
  assert.equal(f.status(), 'Sent to one. Pasted npm test and pressed Enter.');
  // One that did not go is there to look at.
  f.type(f.request, 'run them again');
  f.enter(f.request);
  s.control.onMessage({ id: 2, ...DRAFT, ticket: 'T2' });
  s.control.onMessage({ id: 2, error: 'The tab is busy.', code: 'busy', pasted: 'no' });
  assert.equal(shown(f.preview), true);
  // Previewed by the button, it has its field as before.
  const g = setup();
  const h = g.inline();
  h.type(h.request, 'run the tests');
  h.ask();
  g.control.onMessage({ id: 1, ...DRAFT });
  assert.equal(shown(h.preview), true);
});

test('what was sent off with one key goes on when another tab is looked at, and only a lost connection ends it', () => {
  const DRAFT = { ticket: 'T1', program: 'zsh', agent: false, input: 'npm test', model: 'a model' };
  const start = () => {
    const s = setup();
    const f = s.inline();
    f.type(f.request, 'run the tests');
    f.enter(f.request);
    assert.equal(s.of('preview')[0].go, true);
    return { s, f };
  };
  // To another tab while the model works: the draft still goes out, into this one.
  let { s, f } = start();
  s.control.suspend(LEFT);
  s.control.sync(s.state('two'));
  assert.equal(s.of('cancel').length, 0);
  s.control.onMessage({ id: 1, ...DRAFT });
  assert.deepEqual(s.of('send'), [{ t: 'tab-control', action: 'send', id: 1, ticket: 'T1', input: 'npm test' }]);
  // And while it is typed in.
  s.control.suspend(LEFT);
  assert.equal(s.of('cancel').length, 0);
  s.control.onMessage({ id: 1, sent: true });
  assert.match(f.status(), /^Sent to one\. Pasted npm test and pressed Enter\.$/);
  // An instruction in another tab does not end it either.
  ({ s, f } = start());
  s.control.sync(s.state('two'));
  const g = s.inline('two', s.state('two'));
  g.type(g.request, 'show the date');
  g.enter(g.request);
  assert.deepEqual([s.of('cancel').length, s.of('preview').map((m) => m.uid)], [0, ['one', 'two']]);
  s.control.onMessage({ id: 1, ...DRAFT });
  s.control.onMessage({ id: 2, ...DRAFT, ticket: 'T2', input: 'date' });
  assert.deepEqual(s.of('send').map((m) => [m.id, m.input]), [[1, 'npm test'], [2, 'date']]);
  // The connection is gone: nothing is known of it any more.
  ({ s, f } = start());
  s.control.suspend('The connection was interrupted.', { lost: true });
  s.control.onMessage({ id: 1, ...DRAFT });
  assert.equal(s.of('send').length, 0);
  // A preview by the button stays with its tab, as before.
  ({ s, f } = start());
  s.control.onMessage({ id: 1, error: 'no', asked: true });
  f.ask();
  assert.equal(s.of('preview').at(-1).go, undefined);
  s.control.suspend(LEFT);
  assert.equal(s.of('cancel').length, 1);
});
