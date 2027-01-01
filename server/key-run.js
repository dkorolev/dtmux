// Presses the keys of a plan that was approved, one at a time, and looks at the
// screen after each. In a list every step has to move the highlight as it
// should, and Enter goes in only while the item that was approved has it. If
// anything else happens it stops, says how far it got, and tries nothing else.
import { setTimeout as delay } from 'node:timers/promises';
import { asksSecret, tmuxKey } from './key-plan.js';
import { menuMark, readMenu, screenMark } from './tab-menu.js';

const MOVE_MS = 1500; // for the highlight to follow a key
const SETTLE_MS = 4000; // for what Enter opens
const TRIES = 12; // when the screen changes just before a key

// `pressed`: 'no', 'yes' or 'unknown': whether any key got to the program.
export class KeyStop extends Error {
  constructor(message, pressed) {
    super(message);
    this.pressed = pressed;
  }
}
const CHANGED = 'The screen changed since the preview. Preview again.';

// `check(frame, last)` throws when the tab is not the one of the preview.
// `last`: the program may be another now, as the last key was pressed.
// -> { outcome: 'changed' or 'same', closed, rows, identity }
export async function runKeys(plan, { keyboard, pane, agent, check, wait = delay, now = Date.now }) {
  let pressed = 0;
  const stop = (message) => new KeyStop(message, pressed ? 'yes' : 'no');
  async function look(last = false) {
    const frame = await keyboard.look(pane);
    if (!frame) throw stop('The terminal cannot be read.');
    try {
      await check(frame, last);
    } catch (err) {
      throw stop(err.message);
    }
    return frame;
  }
  const menuOf = (frame) => readMenu(frame.rows, agent);

  // `ready(frame)` says whether the key may still go in, right before it does.
  // `exact`: that is as true of every character, or the key is not pressed.
  async function press(key, ready, { exact = false, still = true } = {}) {
    for (let i = 0; i < TRIES; i++) {
      const frame = await look();
      if (!ready(frame)) throw stop(pressed ? 'The screen changed in between.' : CHANGED);
      const said = await keyboard.press(pane, frame, tmuxKey(key), { exact, still });
      if (said === 'sent') return pressed++, frame;
      if (said !== 'stale') throw new KeyStop('It is not known whether a key got through.', 'unknown');
      await wait(30);
    }
    throw stop('The screen kept changing just before the key, so it was not pressed.');
  }
  async function until(ms, done, last = false) {
    const end = now() + ms;
    for (;;) {
      const frame = await look(last);
      const got = done(frame);
      if (got) return got;
      if (now() >= end) return null;
      await wait(50);
    }
  }
  // What came of the last key. Something that spins never stands still.
  async function outcome(before) {
    const [mark, menu] = [screenMark(before.rows), menuOf(before)];
    let [seen, since, first] = [null, 0, 0];
    const changed = (frame) => {
      if (screenMark(frame.rows) === mark) return false;
      const after = menuOf(frame);
      return !(menu && after && menuMark(menu) === menuMark(after));
    };
    const frame = await until(SETTLE_MS, (f) => {
      if (!changed(f)) return (seen = null);
      const text = screenMark(f.rows);
      first ||= now();
      if (text !== seen) [seen, since] = [text, now()];
      return now() - since >= 300 || now() - first >= 2000 ? f : null;
    }, true);
    const after = frame ?? (await look(true));
    const list = menuOf(after);
    return { outcome: frame ? 'changed' : 'same', closed: Boolean(menu && !(list && list.kind === menu.kind && list.items.some((item) => menu.items.some((old) => old.key === item.key)))), rows: after.rows, identity: after.identity };
  }

  if (plan.kind === 'item') {
    let menu = null;
    let last = null;
    const same = (mark) => (frame) => {
      const found = menuOf(frame);
      if (!found || menuMark(found) !== mark) return false;
      menu = found;
      return true;
    };
    const step = Math.sign(plan.by);
    let mark = plan.mark;
    for (let left = Math.abs(plan.by); left; left--) {
      last = await press(step < 0 ? 'up' : 'down', same(mark));
      const [next, place] = [menu.items[menu.at + step]?.key, menu.first === null ? null : menu.first + menu.at + step];
      const moved = await until(MOVE_MS, (frame) => {
        const found = menuOf(frame);
        const on = found?.items[found.at];
        if (!on || found.kind !== menu.kind || found.context !== menu.context || menuMark(found) === mark || (next !== undefined && on.key !== next)) return null;
        return place === null || found.first === null || found.first + found.at === place ? found : null;
      });
      if (!moved) throw stop(`The highlight did not move as expected${plan.commit ? ', so the item was not chosen' : ''}.`);
      mark = menuMark(moved);
    }
    const onTarget = (frame) => {
      const found = menuOf(frame);
      const on = found?.items[found.at];
      return Boolean(on) && menuMark(found) === mark && (!plan.target || (on.key === plan.target.key && (plan.target.place === null || found.first === null || found.first + found.at === plan.target.place)));
    };
    if (!plan.commit) {
      const frame = await look();
      if (!onTarget(frame)) throw stop('The list changed in between.');
      return { outcome: last ? 'changed' : 'same', closed: false, rows: frame.rows, identity: frame.identity };
    }
    return outcome(await press(plan.commit, onTarget, { exact: true }));
  }

  let last = null;
  const still = plan.mark !== null;
  const asBefore = (frame) => {
    if (!still) return true;
    const menu = menuOf(frame);
    return (menu ? menuMark(menu) : screenMark(frame.rows)) === plan.mark;
  };
  const presses = plan.steps.flatMap((s) => (s.text ? [s] : Array.from({ length: s.count }, () => s)));
  const MOVE = /^(?:up|down|left|right|home|end|pageup|pagedown|(?:shift\+)?tab)$/;
  const OPENS = /^(?:enter|esc|ctrl\+.)$/;
  const related = (a, b) => a.kind === b.kind && a.context === b.context && a.items.some((item) => b.items.some((old) => old.key === item.key));
  let known = null; // the list that was there before the last key
  for (const [i, s] of presses.entries()) {
    const before = presses[i - 1];
    if (i) {
      await wait(before.text ? 260 : 60); // a program can take a fast one for a paste
      if (OPENS.test(before.key)) await outcome(last);
      // A move that did nothing: what comes next would be for the wrong place.
      else if (MOVE.test(before.key) && !(await until(MOVE_MS, (f) => (f.ink !== last.ink || f.x !== last.x || f.y !== last.y || screenMark(f.rows) !== screenMark(last.rows)) && f)))
        throw stop(`The highlight did not move after ${i} of ${presses.length} keys, so the rest was not pressed.`);
    }
    // Another question, a field for a password or another list is not what the
    // rest of the keys was meant for.
    const ready = i === 0 ? asBefore : (frame) => {
      if (asksSecret(frame)) return false;
      const menu = menuOf(frame);
      return known ? Boolean(menu && related(menu, known)) || (OPENS.test(before.key) && !menu) : !menu;
    };
    const frame = await look();
    if (!ready(frame)) throw stop(i ? `Stopped after ${i} of ${presses.length} keys, because something else is on the screen now.` : CHANGED);
    known = menuOf(frame);
    last = s.text ? await type(s.text, ready) : await press(s.key, ready, { exact: still && !MOVE.test(s.key), still });
  }
  return outcome(last);

  async function type(text, ready) {
    for (let i = 0; i < TRIES; i++) {
      const frame = await look();
      if (asksSecret(frame) || !ready(frame)) throw stop(pressed ? 'The screen changed in between.' : CHANGED);
      const said = await keyboard.press(pane, frame, { text });
      if (said === 'sent') return pressed++, frame;
      if (said !== 'stale') throw new KeyStop('It is not known whether the text got through.', 'unknown');
      await wait(30);
    }
    throw stop('The screen keeps changing, so nothing more was typed.');
  }
}
