// The split view and the instruction field, against a made-up page. No
// microphone, model or terminal is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakePage } from './fake-dom.js';

const document = fakePage();
const { LEFT, makeTabControl, shortcut } = await import('../public/tab-control.js');
const { CLOUD_NOTICE, makeDictation } = await import('../public/dictation.js');
const { splitGeometry } = await import('../public/split-view.js');
const { makeTabViews } = await import('../public/tab-views.js');

const DRAFT = { ticket: 'T1', program: 'zsh', agent: false, input: 'make test', model: 'small' };

function setup({ mac = true, Recognition = null } = {}) {
  const sent = [];
  const notices = [];
  const statuses = { one: {}, two: {} };
  let now = 10_000;
  const control = makeTabControl({ send: (m) => sent.push(m), focus() {}, notice: (n) => notices.push(n), statusOf: (t) => statuses[t.uid], now: () => now, mac, Recognition, lang: 'en-US' });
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
      button: (text) => root.all((e) => e.tag === 'button' && e.textContent === text && !e.hidden)[0],
      status: () => root.all((e) => e.classList.contains('status'))[0].textContent,
      type(field, text) {
        field.focus();
        field.value = text;
        field.fire('input');
      },
      enter: (field, more = {}) => field.fire('keydown', { key: 'Enter', metaKey: true, ctrlKey: false, ...more }),
    };
  };
  return { control, sent, notices, statuses, state, inline, parts, pass: (ms) => (now += ms), of: (action) => sent.filter((m) => m.action === action) };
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
  test(`in ${kind} Cmd+Enter previews, and then pastes once, whatever is held down or clicked twice`, () => {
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
    const { id, w, uid, instruction } = s.of('preview')[0];
    assert.deepEqual([w, uid, instruction], ['@1', 'one', 'run the tests']);
    s.control.onMessage({ id, ...DRAFT });
    assert.equal(document.activeElement, f.preview);
    // The second click of a double click, and the same keys held or hit again.
    f.button('Paste + Enter').fire('click');
    assert.match(f.status(), /^Not sent, .* press again\.$/);
    f.enter(f.preview);
    s.pass(300);
    f.button('Paste + Enter').fire('click');
    assert.equal(s.of('send').length, 0, 'nothing is sent later, either');
    f.enter(f.preview, { repeat: true });
    f.enter(f.preview, { metaKey: false });
    assert.equal(s.of('send').length, 0);
    f.enter(f.preview);
    f.enter(f.preview);
    f.root.all((x) => x.textContent === 'Paste + Enter' && x.tag === 'button')[0].fire('click');
    assert.deepEqual(s.of('send'), [{ t: 'tab-control', action: 'send', id, ticket: 'T1', input: 'make test' }]);
    s.control.onMessage({ id, sent: true });
    assert.equal(f.request.value, '');
    assert.match(kind === 'a split tab' ? f.status() : s.notices.at(-1), /^Pasted into one, and pressed Enter\.$/);
    s.control.close();
  });
}

test('an edited draft can be sent at once, and is checked first', () => {
  const s = setup();
  const f = s.inline();
  f.type(f.request, 'run the tests');
  f.enter(f.request);
  s.control.onMessage({ id: s.of('preview')[0].id, ...DRAFT });
  f.type(f.preview, 'make\ntest');
  f.enter(f.preview);
  assert.equal(s.of('send').length, 0);
  assert.equal(f.status(), 'Use one line of plain text.');
  f.type(f.preview, 'make test -j2');
  f.enter(f.preview);
  assert.equal(s.of('send')[0].input, 'make test -j2');
  // It did not get there: the texts stay, the approval does not.
  s.control.onMessage({ id: s.of('send')[0].id, error: 'The tab or program changed.' });
  assert.deepEqual([f.request.value, f.preview.value, f.status()], ['run the tests', 'make test -j2', 'The tab or program changed.']);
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
  f.enter(f.request);
  s.control.onMessage({ id: s.of('preview')[0].id, ...DRAFT, agent: true, program: 'Claude Code', input: 'fix it', own: true });
  f.type(f.preview, 'fix it; rm the old one');
  f.enter(f.preview);
  s.control.onMessage({ id: s.of('send')[0].id, error: 'The tab or program changed.' });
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
    f.enter(f.request);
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
      f.enter(f.request);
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
    again.enter(again.request);
    assert.equal(s.of('preview').at(-1).uid, 'one');
  }
});

test('a tab that cannot be given anything says why, and what is going out is interrupted when it is left', () => {
  const s = setup();
  const f = s.inline();
  f.type(f.request, 'x');
  s.control.sync(s.state('one', { watch: { host: 'a' } }));
  assert.match(f.root.textContent, /read-only/);
  f.enter(f.request);
  assert.equal(s.sent.length, 0);
  s.control.sync(s.state());
  f.enter(f.request);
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
      if (!term) continue;
      assert.ok(mode === 'side' ? panel.x + panel.w <= term.x : term.y + term.h <= panel.y);
      assert.ok(term.cols * c.w <= term.w && term.rows * c.h <= term.h && term.x + term.w <= w && term.y + term.h <= h);
      assert.ok(panel.x + panel.w <= w && panel.y + panel.h <= h);
    }
  }
  const { panel } = splitGeometry(1400, 900, cell);
  assert.equal(panel.w, 560);
});

test('each tab keeps its view across a reload, and its header goes back to the one it had', () => {
  const data = new Map([['old', '["a"]']]);
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  let views = makeTabViews(storage, 'new', 'old');
  assert.deepEqual([views.of('a'), views.of('b'), views.other('a'), views.other('b')], ['summary', 'terminal', 'terminal', 'summary']);
  views.set('b', 'split');
  views.set('b', views.other('b'));
  views = makeTabViews(storage, 'new', 'old');
  assert.deepEqual([views.of('a'), views.of('b'), views.other('b')], ['summary', 'terminal', 'split']);
  for (const bad of ['[]', '{"x":{"view":"y"}}', '{']) {
    data.set('new', bad);
    assert.equal(makeTabViews(storage, 'new', 'none').of('x'), 'terminal');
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
  for (const leave of ['switch', 'dispose', 'hidden', 'preview']) {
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
    if (leave === 'preview') f.enter(f.request);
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
