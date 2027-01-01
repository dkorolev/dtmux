// A step of a tracked tab, played from its recording next to where it is told.
// Pointing at a step shows it, for as long as the pointer is there or on it: the
// whole screen at once, so that it is plain where something happens. A click, a
// tap or a key on its time or on it opens it over the page, as large as fits,
// to pause, seek and scroll.
//
// It is read-only: the daemon cuts out the clip (server/step-replay.js), and
// nothing done here reaches a terminal. While it only shows, it takes no focus.
// There is one at a time, and closing it ends the player and what was asked for.
const SHOW_MS = 400;
const LEAVE_MS = 250;
const ANSWER_MS = 10_000;
const MOVED_PX = 8;
const GAP = 8;
const CHROME = 92; // the lines above and below the screen
const CELL_W = 0.605; // of the font's size
const CELL_H = 1.25;
const FONT = { least: 9, most: 13, open: 22 }; // px: smaller cannot be read, so less is shown. `open`: over the page
const EDGE = 24; // around it when it is open
const LONG = [[10, 1], [25, 2], [60, 3]]; // seconds to play, up to which at what speed

let loading = null;
function loadPlayer() {
  loading ??= Promise.all([
    import('./beecast/player.js').then(() => window.BeeCastPlayer),
    new Promise((resolve) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = new URL('./beecast/player.css', import.meta.url).href;
      link.onload = link.onerror = () => resolve();
      document.head.append(link);
    }),
  ]).then(([player]) => player).catch((err) => ((loading = null), Promise.reject(err)));
  return loading;
}

// Where it goes: beside the step if there is room, else below or above it, and
// always on the page. -> { side, left, top or bottom, w, h }, `h` of the screen
export function placeReplay(r, page, want) {
  const w = Math.min(want.w, page.w - 2 * GAP);
  const into = (v, size, all) => Math.max(GAP, Math.min(v, all - size - GAP));
  const side = page.w - r.right >= w + 2 * GAP ? 'right' : r.left >= w + 2 * GAP ? 'left' : page.h - r.bottom >= Math.min(want.h + CHROME + 2 * GAP, r.top) ? 'below' : 'above';
  const room = { right: page.h, left: page.h, below: page.h - r.bottom, above: r.top }[side] - 2 * GAP - CHROME;
  const h = Math.max(80, Math.min(want.h, room));
  const left = side === 'right' ? r.right + GAP : side === 'left' ? r.left - w - GAP : into(r.left, w, page.w);
  if (side === 'above') return { side, left, bottom: into(page.h - r.top + GAP, h + CHROME, page.h), w, h };
  return { side, left, top: into(side === 'below' ? r.bottom + GAP : r.top, h + CHROME, page.h), w, h };
}

// The size of its text and of what is seen of the screen. `whole`: all of it at once.
export function sizeReplay({ columns, rows }, { w, h }, whole = false, most = FONT.most) {
  const font = whole ? Math.min(most, w / (columns * CELL_W), h / (rows * CELL_H)) : Math.max(FONT.least, Math.min(most, w / (columns * CELL_W)));
  return { font: Math.floor(font * 100) / 100, w: Math.min(w, Math.ceil(columns * CELL_W * font) + 2), h: Math.min(h, Math.ceil(rows * CELL_H * font) + 2) };
}

// `send(message)` to the daemon. `focus()`: give the keyboard back to the tab.
export function makeStepReplay({ send, focus = () => {}, load = loadPlayer }) {
  let shown = null; // the one there is, see show()
  let waiting = null; // { anchor, timer }, before it is shown
  let leaving = null;
  let asked = 0;

  const el = (tag, className, text = '') => Object.assign(document.createElement(tag), { className, textContent: text });
  const button = (text, title, act) => {
    const b = el('button', '', text);
    b.type = 'button';
    b.title = title;
    b.addEventListener('click', act);
    return b;
  };
  const stay = () => {
    clearTimeout(leaving);
    leaving = null;
  };
  function unwait() {
    clearTimeout(waiting?.timer);
    waiting = null;
  }

  function close() {
    unwait();
    end();
  }
  // Another step may be waiting to be shown in its place.
  function end() {
    stay();
    if (!shown) return;
    const s = shown;
    shown = null;
    clearTimeout(s.timer);
    if (!s.answered) send({ t: 'step-replay', q: 0 }); // nobody waits for it now
    window.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('keydown', escape);
    window.removeEventListener('resize', resized);
    document.removeEventListener('scroll', scrolled, true);
    document.removeEventListener('visibilitychange', hidden);
    const had = s.box.contains(document.activeElement);
    s.player?.dispose();
    s.box.remove();
    s.chip.setAttribute('aria-expanded', 'false');
    if (!had) return;
    if (s.byKey && s.chip.isConnected) s.chip.focus({ preventScroll: true });
    else focus();
  }
  const outside = (e) => !shown.box.contains(e.target) && !shown.chip.contains(e.target) && close();
  const escape = (e) => e.key === 'Escape' && !e.defaultPrevented && close(); // and it goes on to where it was meant for
  const hidden = () => document.visibilityState === 'hidden' && !shown.pinned && close();
  const resized = () => (shown.pinned ? arrange() : close());
  // What is new above it can move a scrolled list, which keeps its place.
  const scrolled = () => !shown.pinned && Math.abs(shown.anchor.getBoundingClientRect().top - shown.top) > MOVED_PX && close();

  function arrange() {
    const { box, anchor, player, whole } = shown;
    const page = { w: window.innerWidth, h: window.innerHeight };
    const size = player?.getState().dimensions;
    let at;
    if (shown.pinned) {
      // Over the page, and no wider than what it shows at its largest.
      const all = { w: page.w - 2 * EDGE, h: Math.max(80, page.h - 2 * EDGE - CHROME) };
      const want = size ? sizeReplay(size, all, whole, FONT.open) : all;
      const w = Math.max(want.w, Math.min(340, all.w));
      at = { left: Math.round((page.w - w) / 2), top: Math.max(GAP, Math.round((page.h - want.h - CHROME) / 2)), w, h: want.h };
    } else {
      const most = { w: Math.min(900, page.w - 2 * GAP), h: 520 };
      const want = size ? sizeReplay(size, most, whole) : { w: Math.min(640, most.w), h: 320 };
      at = placeReplay(anchor.getBoundingClientRect(), page, { w: Math.max(want.w, Math.min(340, most.w)), h: want.h });
    }
    Object.assign(box.style, { left: `${at.left}px`, top: at.top === undefined ? 'auto' : `${at.top}px`, bottom: at.bottom === undefined ? 'auto' : `${at.bottom}px`, width: `${at.w}px` });
    shown.room = { w: at.w - 2, h: at.h };
    shown.mount.style.minHeight = player ? '' : `${at.h}px`;
    if (player) fit(whole);
  }
  function fit(whole) {
    const { box, mount, player, room } = shown;
    const { font, h } = sizeReplay(player.getState().dimensions, room, whole, shown.pinned ? FONT.open : FONT.most);
    box.style.setProperty('--step-font', `${font}px`);
    const screen = mount.querySelector('.sp-screen-box');
    screen.style.height = `${h}px`;
    wheel();
  }
  // Up and down scrolls the screen where not all of it is seen, and else seeks too.
  function wheel() {
    const screen = shown.mount.querySelector('.sp-screen-box');
    shown.player.wheel = shown.pinned && screen.scrollHeight <= screen.clientHeight + 1 ? 'both' : 'horizontal';
  }
  // Keep where the program writes in sight, until the user looks elsewhere.
  function follow({ terminal }) {
    if (!shown?.following) return;
    const screen = shown.mount.querySelector('.sp-screen-box');
    const { rows, cursor } = terminal;
    const row = cursor.visible ? cursor.y : rows.findLastIndex((runs) => runs.some((r) => r.text.trim()));
    const height = screen.scrollHeight / (rows.length || 1);
    const top = Math.max(0, Math.round((row + 2) * height - screen.clientHeight));
    if (screen.scrollTop !== top) screen.scrollTop = top;
  }

  function pin({ byKey = false } = {}) {
    stay();
    Object.assign(shown, { pinned: true, byKey });
    shown.box.classList.add('pinned');
    arrange(); // it is larger now
    // What is typed from here on is for it. While it only showed, it was not.
    (shown.player?.root ?? shown.box).focus({ preventScroll: true });
  }

  function say(text, bad = false) {
    shown.said.textContent = text;
    shown.said.hidden = !text;
    shown.said.classList.toggle('bad', bad);
  }

  function show(anchor, chip, step, how) {
    close();
    const box = el('div', 'step-replay');
    box.tabIndex = -1;
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', `Replay: ${step.title}`);
    const head = el('div', 'head');
    const whole = button('Readable', 'Larger text, and the part of the screen where something happens', () => {
      shown.whole = !shown.whole;
      shown.following = true;
      whole.textContent = shown.whole ? 'Readable' : 'Whole screen';
      whole.title = shown.whole ? 'Larger text, and the part of the screen where something happens' : 'All of the screen at once, however small';
      if (!shown.player) return;
      arrange();
      follow(shown.player.getState());
    });
    const shut = button('✕', 'Close (Esc)', () => close());
    shut.setAttribute('aria-label', 'Close');
    head.append(el('strong', '', step.title), el('span', 'hint', 'Click to open it large'), whole, shut);
    const mount = el('div', 'mount');
    const said = el('p', 'said');
    said.setAttribute('role', 'status');
    box.append(head, mount, said);
    // Nothing typed, scrolled or clicked in here is for the tab.
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' && !e.defaultPrevented) (e.preventDefault(), close());
    });
    for (const type of ['keyup', 'keypress', 'paste', 'copy', 'click', 'mousedown', 'contextmenu']) box.addEventListener(type, (e) => e.stopPropagation());
    box.addEventListener('pointerdown', (e) => {
      if (!shown?.pinned) pin();
      if (e.target.closest?.('.sp-screen-box')) shown.following = false;
    });
    box.addEventListener('wheel', (e) => {
      const screen = e.target.closest?.('.sp-screen-box');
      if (!screen) return e.preventDefault();
      if (shown?.player?.wheel !== 'both' && Math.abs(e.deltaY) > Math.abs(e.deltaX)) shown.following = false;
    }, { passive: false });
    box.addEventListener('pointerenter', stay);
    box.addEventListener('pointerleave', () => shown && !shown.pinned && leave());

    const mine = (shown = { anchor, chip, box, mount, said, w: step.w, q: ++asked, top: anchor.getBoundingClientRect().top, following: true, whole: true, pinned: false, answered: false });
    chip.setAttribute('aria-expanded', 'true');
    document.body.append(box);
    arrange();
    say('Loading…');
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', escape);
    window.addEventListener('resize', resized);
    document.addEventListener('scroll', scrolled, true);
    document.addEventListener('visibilitychange', hidden);
    if (how.pinned) pin(how);
    mine.player_ = load();
    mine.player_.catch(() => {});
    mine.timer = setTimeout(() => shown === mine && !mine.answered && say('The recording did not come. Close this and try again.', true), ANSWER_MS);
    send({ t: 'step-replay', q: mine.q, w: step.w, ...step.ask });
  }

  async function onMessage(msg) {
    const mine = shown;
    if (!mine || msg.q !== mine.q || mine.answered) return; // of one that was left
    mine.answered = true;
    clearTimeout(mine.timer);
    if (msg.problem || typeof msg.cast !== 'string') return say(msg.problem ?? 'The recording could not be read.', true);
    let players;
    try {
      players = await mine.player_;
    } catch {
      if (shown === mine) say('The player could not be loaded.', true);
      return;
    }
    if (shown !== mine) return;
    const player = players.create({ data: msg.cast }, mine.mount, {
      controls: { play: true, seek: true, time: true, speed: true, chapters: false, fullscreen: false },
      idleTimeLimit: 1, // a silence says nothing after a second
      accessibility: mine.byKey ? 'snapshot' : 'off',
      wheel: 'horizontal',
    });
    mine.player = player;
    const secs = player.controller.pacing.pacedDuration;
    player.setSpeed(LONG.find(([most]) => secs <= most)?.[1] ?? 5);
    say((msg.notes ?? []).join(' '));
    arrange();
    player.subscribe((state, meta) => {
      if (shown !== mine) return;
      if (meta.resized) arrange();
      follow(state);
    });
    if (mine.pinned && mine.box === document.activeElement) player.root.focus({ preventScroll: true });
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) player.seek(Infinity);
    else player.play();
  }

  function leave() {
    stay();
    leaving = setTimeout(end, LEAVE_MS);
  }

  // `anchor` tells of a step, and `chip` in it is the button with its time.
  // `step()` -> { w, ask, title }, or null while there is nothing to play.
  function attach(anchor, chip, step) {
    anchor.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'mouse' || e.buttons) return;
      if (shown?.anchor === anchor) return stay();
      if (shown?.pinned) return;
      unwait();
      waiting = { anchor, timer: setTimeout(() => {
        waiting = null;
        const s = anchor.isConnected && step();
        if (s) show(anchor, chip, s, {});
      }, SHOW_MS) };
    });
    anchor.addEventListener('pointerleave', () => {
      if (waiting?.anchor === anchor) unwait();
      if (shown?.anchor === anchor && !shown.pinned) leave();
    });
    // A press there is to select text, or for what is in it.
    anchor.addEventListener('pointerdown', unwait);
    chip.setAttribute('aria-haspopup', 'dialog');
    chip.setAttribute('aria-expanded', 'false');
    chip.addEventListener('click', (e) => {
      const byKey = e.detail === 0;
      if (shown?.anchor === anchor) return shown.pinned ? close() : pin({ byKey });
      const s = step();
      if (s) show(anchor, chip, s, { pinned: true, byKey });
    });
  }

  return {
    attach,
    onMessage,
    close,
    // Is the keyboard, or this element, in there?
    holds: (target = document.activeElement) => Boolean(shown?.box.contains(target)),
    // The tab in front, or what it shows, may have become another.
    settle(w) {
      if (waiting && !waiting.anchor.isConnected) unwait();
      if (shown && (shown.w !== w || !shown.anchor.isConnected)) close();
    },
  };
}
