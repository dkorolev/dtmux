// The replay next to a step, on a page that is made up, with a stand-in for the player.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, fakePage } from './fake-dom.js';
import { makeStepReplay, placeReplay, sizeReplay } from '../public/step-replay.js';
import { makeTabSummary } from '../public/tab-summary.js';

function page() {
  const doc = fakePage();
  const events = { window: {}, document: {} };
  const on = (of) => ({
    addEventListener: (type, fn) => (events[of][type] ??= new Set()).add(fn),
    removeEventListener: (type, fn) => events[of][type]?.delete(fn),
  });
  Object.assign(doc, on('document'));
  doc.documentElement = doc.body;
  globalThis.window = { innerWidth: 1400, innerHeight: 900, ...on('window') };
  const fire = (of, type, e = {}) => [...(events[of][type] ?? [])].forEach((fn) => fn({ type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...e }));
  const listeners = () => Object.values(events).flatMap((o) => Object.values(o)).reduce((n, s) => n + s.size, 0);
  return { body: doc.body, fire, listeners };
}
function setup() {
  const p = page();
  const sent = [];
  const players = [];
  const load = async () => ({
    create({ data }, mount, opts) {
      const screen = Object.assign(new FakeElement('div'), { scrollHeight: 1000, clientHeight: 300 });
      mount.querySelector = () => screen;
      const root = new FakeElement('div');
      mount.append(root);
      let told;
      const player = {
        data, opts, root, screen, wheel: opts.wheel, controller: { pacing: { pacedDuration: 20 } },
        getState: () => ({ dimensions: { columns: 433, rows: 92 }, terminal: { rows: Array.from({ length: 92 }, () => []), cursor: { visible: true, y: 80 } } }),
        setSpeed: (v) => (player.speed = v), play: () => (player.playing = true), seek: (t) => (player.at = t),
        subscribe: (fn) => (told = fn, fn(player.getState(), { type: 'ready' })), tell: (meta = {}) => told(player.getState(), meta),
        dispose: () => { player.disposed = true; root.remove(); },
      };
      players.push(player);
      return player;
    },
  });
  let focused = 0;
  const replay = makeStepReplay({ send: (m) => sent.push(m), focus: () => focused++, load });
  const rows = [1, 2].map((at) => {
    const [li, chip] = [new FakeElement('li'), new FakeElement('button')];
    li.top = 200;
    li.getBoundingClientRect = () => ({ left: 100, right: 1300, top: li.top, bottom: li.top + 40 });
    li.append(chip);
    p.body.append(li);
    replay.attach(li, chip, () => (li.none ? null : { w: '@1', ask: { rec: 'r', at }, title: `Step ${at}` }));
    return { li, chip };
  });
  const box = () => p.body.children.find((c) => c.classList.contains('step-replay'));
  const over = (row, more = {}) => row.li.fire('pointerenter', { pointerType: 'mouse', buttons: 0, ...more });
  const answer = async (msg = {}) => { await replay.onMessage({ t: 'step-replay', q: sent.at(-1).q, cast: 'CAST', notes: [], ...msg }); };
  return { ...p, sent, players, replay, rows, box, over, answer, focused: () => focused };
}
test.beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
test.afterEach(() => mock.timers.reset());
const wait = (ms) => mock.timers.tick(ms);

test('pointing at a step plays it, without the focus, and leaving ends it', async () => {
  const { rows, over, sent, box, answer, players, body, listeners } = setup();
  over(rows[0]);
  wait(300);
  assert.equal(box(), undefined, 'only after a moment');
  wait(200);
  assert.match(box().textContent, /Step 1.*Loading/);
  assert.deepEqual(sent, [{ t: 'step-replay', q: 1, w: '@1', rec: 'r', at: 1 }]);
  await answer({ notes: ['The start is not kept any more.'] });
  assert.deepEqual([players[0].data, players[0].playing, players[0].speed, players[0].wheel], ['CAST', true, 2, 'horizontal']);
  assert.match(box().textContent, /The start is not kept any more/);
  assert.equal(document.activeElement, body);
  assert.ok(players[0].screen.scrollTop > 0, 'where it writes is in sight');
  // From the step onto the replay and back is not leaving.
  rows[0].li.fire('pointerleave');
  wait(100);
  box().fire('pointerenter');
  wait(1000);
  assert.ok(box());
  box().fire('pointerleave');
  wait(300);
  assert.equal(box(), undefined);
  assert.ok(players[0].disposed);
  assert.equal(listeners(), 0, 'nothing is left behind');
});

test('passing over, pressing and touching show nothing', () => {
  const { rows, over, sent } = setup();
  over(rows[0]);
  rows[0].li.fire('pointerleave');
  over(rows[0], { buttons: 1 });
  over(rows[0], { pointerType: 'touch' });
  over(rows[1]);
  rows[1].li.fire('pointerdown');
  wait(1000);
  rows[0].li.none = true;
  over(rows[0]);
  wait(1000);
  assert.deepEqual(sent, []);
});

test('what comes for a step that was left is not shown', async () => {
  const { rows, over, sent, box, answer, players, replay } = setup();
  over(rows[0]);
  wait(500);
  rows[0].li.fire('pointerleave');
  over(rows[1]);
  wait(500);
  assert.deepEqual(sent.map((m) => m.q), [1, 0, 2], 'the first is called off');
  await replay.onMessage({ q: 1, cast: 'OLD' });
  assert.equal(players.length, 0);
  // Closed while the player is still loading.
  const late = answer();
  replay.close();
  await late;
  assert.deepEqual([players.length, box()], [0, undefined]);
});

test('a click keeps it open, with its controls, until Escape, a click elsewhere or its button', async () => {
  const { rows, over, box, answer, players, fire, focused, replay } = setup();
  over(rows[0]);
  wait(500);
  await answer();
  box().fire('pointerdown');
  assert.ok(box().classList.contains('pinned'));
  assert.ok(replay.holds(), 'what is typed now is for the replay and not for the tab');
  rows[0].li.fire('pointerleave');
  box().fire('pointerleave');
  over(rows[1]);
  wait(2000);
  assert.match(box().textContent, /Step 1/, 'no other one takes its place');
  players[0].screen.scrollHeight = 300;
  fire('window', 'resize');
  assert.equal(players[0].wheel, 'both', 'all of it is seen, so up and down seeks');
  players[0].root.focus();
  assert.ok(replay.holds());
  const key = players[0].root.fire('keydown', { key: ' ' });
  assert.ok(key.stopped, 'no key gets out to the page');
  assert.ok(box().fire('wheel', { deltaX: 0, deltaY: 5, target: Object.assign(box(), { closest: () => null }) }).prevented);
  // The player closes its own menu with it first.
  players[0].root.fire('keydown', { key: 'Escape', defaultPrevented: true });
  assert.ok(box());
  players[0].root.fire('keydown', { key: 'Escape' });
  assert.equal(box(), undefined);
  assert.equal(focused(), 1, 'the keyboard goes back to the tab');
  // By touch, and closed by a touch elsewhere.
  rows[1].chip.fire('click', { detail: 1 });
  assert.ok(box().classList.contains('pinned'));
  fire('window', 'pointerdown', { target: box() });
  assert.ok(box());
  fire('window', 'pointerdown', { target: rows[0].li });
  assert.equal(box(), undefined);
});

test('the keyboard opens it, gets into it, and comes back to the step', async () => {
  const { rows, box, answer, players, focused } = setup();
  rows[0].chip.focus();
  rows[0].chip.fire('click', { detail: 0 });
  assert.equal(document.activeElement, box());
  await answer();
  assert.equal(document.activeElement, players[0].root);
  assert.equal(players[0].opts.accessibility, 'snapshot');
  players[0].root.fire('keydown', { key: 'Escape' });
  assert.deepEqual([document.activeElement, focused(), rows[0].chip.attributes['aria-expanded']], [rows[0].chip, 0, 'false']);
});

test('scrolling away, another tab and a hidden page end it, and a refresh does not', async () => {
  const { rows, over, box, answer, fire, replay } = setup();
  const open = async () => (over(rows[0]), wait(500), await answer());
  await open();
  fire('document', 'scroll');
  replay.settle('@1');
  assert.ok(box(), 'the step is where it was');
  rows[0].li.top = 150;
  fire('document', 'scroll');
  assert.equal(box(), undefined);
  for (const end of [() => replay.settle('@2'), () => (document.visibilityState = 'hidden', fire('document', 'visibilitychange')), () => fire('window', 'keydown', { key: 'Escape' }), () => (rows[0].li.remove(), replay.settle('@1'))]) {
    await open();
    assert.ok(box());
    end();
    assert.equal(box(), undefined);
  }
});

test('what cannot be played says why, and so does silence', async () => {
  const { rows, box, answer, players } = setup();
  rows[0].chip.fire('click', { detail: 1 });
  await answer({ cast: undefined, problem: 'The recording of this step is not kept any more.' });
  assert.match(box().textContent, /not kept any more/);
  assert.equal(players.length, 0);
  rows[1].chip.fire('click', { detail: 1 });
  wait(11_000);
  assert.match(box().textContent, /did not come/);
});

test('it is beside the step, or under or over it, on the page and never on the step', () => {
  const page_ = { w: 1400, h: 900 };
  const want = { w: 600, h: 300 };
  const on = (at, h = page_.h) => {
    const top = at.top ?? h - at.bottom - at.h - 92;
    assert.ok(at.left >= 8 && top >= 8 && top + at.h + 92 <= h - 7, JSON.stringify(at));
  };
  const right = placeReplay({ left: 20, right: 500, top: 880, bottom: 895 }, page_, want);
  assert.deepEqual([right.side, right.left], ['right', 508]);
  on(right);
  assert.equal(placeReplay({ left: 900, right: 1390, top: 100, bottom: 140 }, page_, want).side, 'left');
  const wide = { left: 50, right: 1350 };
  const below = placeReplay({ ...wide, top: 100, bottom: 140 }, page_, want);
  assert.deepEqual([below.side, below.top], ['below', 148]);
  const above = placeReplay({ ...wide, top: 800, bottom: 840 }, page_, want);
  assert.deepEqual([above.side, above.bottom], ['above', 108]);
  on(above);
  const phone = placeReplay({ left: 10, right: 365, top: 300, bottom: 380 }, { w: 375, h: 667 }, want);
  assert.deepEqual([phone.w, phone.left], [359, 8]);
  on(phone, 667);
});

test('a small screen is shown whole and a huge one so that it can be read', () => {
  const room = { w: 720, h: 380 };
  const small = sizeReplay({ columns: 80, rows: 24 }, room);
  assert.equal(small.font, 13);
  assert.ok(small.w < 640 && small.h <= 380);
  assert.deepEqual(sizeReplay({ columns: 433, rows: 92 }, room), { font: 9, w: 720, h: 380 });
  assert.ok(sizeReplay({ columns: 433, rows: 92 }, room, true).font < 3);
  // Over the page the text may be larger, whichever way it is shown.
  assert.equal(sizeReplay({ columns: 80, rows: 24 }, { w: 1600, h: 900 }, true, 22).font, 22);
  assert.ok(sizeReplay({ columns: 80, rows: 24 }, { w: 800, h: 900 }, true, 22).font < 17);
});

test('the summary has a clock, a time for each step, and no folder button', () => {
  page();
  mock.timers.reset();
  const attached = [];
  const view = makeTabSummary({ onTerminal() {}, onMenu() {}, replay: { attach: (el, chip, step) => attached.push({ el, chip, step }) } });
  const now = Date.now();
  const status = (more) => ({ state: 'working', summary: 'Building the pages.', model: 'rules', updatedAt: now, recording: true, dir: '/rec', step: { rec: 'r', from: now - 75_000, to: now - 60_000 }, history: [
    { at: now - 900_000, state: 'idle', summary: 'Older than times.', model: 'rules', rec: 'r' },
    { at: now - 800_000, state: 'idle', summary: 'All 12 tests passed.', model: 'rules', rec: 'r', span: { from: now - 812_000, to: now - 800_000, about: true } },
  ], ...more });
  view.update('build', status());
  const card = view.el.children[0];
  assert.match(card.children[0].textContent, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \S+/);
  assert.match(card.textContent, /1m 15s/, 'it goes on, so it counts to now');
  assert.match(card.textContent, /~12s/);
  assert.doesNotMatch(card.textContent, /Copy recording folder/);
  const [present, first, second] = attached;
  assert.deepEqual(present.step(), { ask: { now: true }, title: 'Working · so far' });
  assert.deepEqual([first.step().ask, first.step().title], [{ rec: 'r', at: now - 800_000 }, 'Idle · about 12s']);
  assert.deepEqual([second.chip.hidden, second.step()], [true, undefined], 'a step of unknown time has no button to play it');
  // It is over: the time is that of the step, and not of the wait since.
  view.update('build', status({ state: 'idle' }));
  assert.match(present.chip.textContent, /^15s$/);
  view.update('build', status({ recording: false, recordingError: 'the disk is full' }));
  assert.match(card.textContent, /Not recording: the disk is full/);
  assert.equal(present.chip.textContent, '15s', 'nothing is counted that is not seen');
});

test('one replay open over another step gives way to it, in time', async () => {
  const { rows, over, box, answer, players } = setup();
  over(rows[0]);
  wait(500);
  await answer();
  rows[0].li.fire('pointerleave');
  over(rows[1]);
  wait(450);
  assert.match(box().textContent, /Step 2/);
  assert.ok(players[0].disposed);
});

test('a pinned replay does not outlive its tab, its step or another view', async () => {
  const { rows, box, answer, replay, players, listeners } = setup();
  for (const end of [() => replay.settle('@2'), () => replay.settle(null), () => (rows[0].li.remove(), replay.settle('@1'))]) {
    rows[0].chip.fire('click', { detail: 1 });
    await answer();
    replay.settle('@1');
    assert.ok(replay.holds());
    end();
    assert.deepEqual([box(), replay.holds(), players.at(-1).disposed, listeners()], [undefined, false, true, 0]);
  }
});

test('a replay shows the whole screen, and a tap opens it over the page with larger text', async () => {
  const { rows, over, box, answer, players } = setup();
  const font = () => parseFloat(box().style['--step-font']);
  const button = (text) => box().all((e) => e.tag === 'button' && e.textContent === text)[0];
  over(rows[0]);
  wait(500);
  await answer();
  const [small, width] = [font(), parseFloat(box().style.width)];
  const { columns, rows: lines } = players[0].getState().dimensions;
  assert.ok(small * 0.605 * columns <= width && small * 1.25 * lines <= parseFloat(players[0].screen.style.height) + 1, 'all of it fits');
  assert.ok(button('Readable'), 'the other way to see it is offered');
  // Opened: as large as the page has room for.
  box().fire('pointerdown');
  assert.ok(box().classList.contains('pinned'));
  assert.ok(font() > small && parseFloat(box().style.width) > width);
  assert.ok(parseFloat(box().style.left) + parseFloat(box().style.width) <= window.innerWidth);
  // Readable: text of a size to read, and less of the screen.
  const open = font();
  button('Readable').fire('click');
  assert.ok(font() >= 9 && font() > open);
  assert.ok(button('Whole screen'));
  button('Whole screen').fire('click');
  assert.equal(font(), open);
});
