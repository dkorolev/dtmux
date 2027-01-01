// A tracked tab with an instruction field and its summary below that on the left,
// and its live terminal on the right, or under both in a narrow window. The terminal is the tab's own, only narrower.
const BAR = 26; // the line above the terminal
const WIDE = 820; // from here on, side by side
const TALL = 560; // from here on, the terminal below the panel
const GAP = 8;

// What each part keeps, however far the line between them is dragged.
const PANEL_W = 300;
const TERM_W = 320;
const PANEL_H = 220;
const TERM_H = 160; // with the line above it

// Where things go on a stage of w × h px, with cells of `cell` px:
// { mode, panel: { x, y, w, h }, term: { x, y, w, h, cols, rows }, divider }. `mode`
// is 'side', 'stacked', or 'panel' when there is only room for the panel; then
// `term` and `divider` are null. `sizes`: { side, stacked }, the panel's part of the
// width or height where the user chose one. `divider`: where the line between them
// is, and `at`, `min` and `max` of the panel's size in `total` px.
export function splitGeometry(w, h, cell, sizes = null) {
  const fit = (x, y, width, height) => ({ x, y, w: width, h: height, cols: Math.max(2, Math.floor(width / cell.w)), rows: Math.max(2, Math.floor(height / cell.h)) });
  const chosen = (part, total, min, max, usual) => Math.round(Math.min(max, Math.max(min, Number.isFinite(part) ? part * total : usual)));
  if (w >= WIDE && h >= 240) {
    const [min, max] = [PANEL_W, w - GAP - TERM_W];
    const left = chosen(sizes?.side, w, min, max, Math.min(720, Math.max(340, w * 0.4)));
    return { mode: 'side', panel: { x: 0, y: 0, w: left, h }, term: fit(left + GAP, BAR, w - left - GAP, h - BAR), divider: { x: left, y: 0, w: GAP, h, at: left, min, max, total: w } };
  }
  if (h >= TALL) {
    const [min, max] = [PANEL_H, h - GAP - TERM_H];
    const high = chosen(sizes?.stacked, h, min, max, h - Math.round(h * 0.42) - GAP);
    const low = h - GAP - high;
    return { mode: 'stacked', panel: { x: 0, y: 0, w, h: high }, term: fit(0, h - low + BAR, w, low - BAR), divider: { x: 0, y: high, w, h: GAP, at: high, min, max, total: h } };
  }
  return { mode: 'panel', panel: { x: 0, y: 0, w, h }, term: null, divider: null };
}

// How the user split each tab: { side, stacked } by the tab's long ID, kept in this
// browser for the tabs that were changed last.
const MAX_SIZES = 100;
export function makeSplitSizes(storage, key) {
  const part = (v) => (Number.isFinite(v) && v > 0 && v < 1 ? v : undefined);
  const sizes = new Map();
  try {
    const saved = JSON.parse(storage().getItem(key));
    if (Array.isArray(saved)) for (const [uid, s] of saved.slice(-MAX_SIZES)) if (typeof uid === 'string') sizes.set(uid, { side: part(s?.side), stacked: part(s?.stacked) });
  } catch {}
  return {
    of: (uid) => sizes.get(uid) ?? null,
    // `value`: null for the usual size. `keep`: false while it is still dragged.
    set(uid, mode, value, keep = true) {
      const now = { ...sizes.get(uid), [mode]: part(value) };
      sizes.delete(uid);
      if (now.side || now.stacked) sizes.set(uid, now);
      if (!keep) return;
      while (sizes.size > MAX_SIZES) sizes.delete(sizes.keys().next().value);
      try {
        storage().setItem(key, JSON.stringify([...sizes]));
      } catch {}
    },
  };
}

// The line between the panel and the terminal, which can be dragged with a mouse, a
// pen or a finger, and moved with the arrow keys. `onSize(mode, part, keep)`: the panel
// is to have this part of the stage, or its usual one for null.
const STEP = 24;
export function makeDivider({ onSize, panelId }) {
  const el = document.createElement('div');
  el.className = 'split-divider';
  el.tabIndex = 0;
  for (const [k, v] of Object.entries({ role: 'separator', 'aria-label': 'Size of the summary', 'aria-controls': panelId })) el.setAttribute(k, v);
  el.title = 'Drag to resize. Double-click for the usual size.';
  let g = null;
  let drag = null; // { id, mode, from, at, before, part }, `part` is where the pointer has it, painted or not
  const { min: least, max: most } = Math;
  const along = (e) => (g.mode === 'side' ? e.clientX : e.clientY);
  const partOf = (at) => least(g.divider.max, most(g.divider.min, at)) / g.divider.total;
  // `undo`: as it was before, for one that was broken off.
  function end(undo) {
    if (!drag) return;
    const { id, mode, before, part } = drag;
    drag = null;
    window.removeEventListener('keydown', escape, true);
    el.classList.toggle('dragging', false);
    try {
      el.releasePointerCapture(id);
    } catch {}
    if (part !== null) onSize(mode, undo ? before : part, true);
  }
  function follow(e, show = true) {
    const by = along(e) - drag.from;
    if (drag.part === null && Math.abs(by) < 3) return;
    drag.part = partOf(drag.at + by);
    if (show) onSize(drag.mode, drag.part, false);
  }
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.isPrimary === false || drag || !g?.divider) return;
    // The keyboard's focus stays where it is, and no text gets selected.
    e.preventDefault();
    e.stopPropagation();
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      return;
    }
    drag = { id: e.pointerId, mode: g.mode, from: along(e), at: g.divider.at, before: g.chosen ?? null, part: null };
    window.addEventListener('keydown', escape, true);
    el.classList.toggle('dragging', true);
  });
  el.addEventListener('mousedown', (e) => (e.preventDefault(), e.stopPropagation()));
  el.addEventListener('pointermove', (e) => {
    if (drag?.id !== e.pointerId) return;
    if (e.buttons === 0) return end(false); // let go where nobody saw it
    follow(e);
  });
  const broken = (e) => drag?.id === e.pointerId && end(true);
  el.addEventListener('pointerup', (e) => {
    if (drag?.id !== e.pointerId) return;
    follow(e, false); // it can be further than the last move
    end(false);
  });
  el.addEventListener('pointercancel', broken);
  el.addEventListener('lostpointercapture', broken);
  el.addEventListener('dblclick', (e) => {
    e.preventDefault();
    if (g?.divider) onSize(g.mode, null, true);
  });
  const escape = (e) => {
    if (!drag || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    end(true);
  };
  el.addEventListener('keydown', (e) => {
    if (!g?.divider || drag || e.metaKey || e.ctrlKey || e.altKey) return;
    const { at, min, max } = g.divider;
    const by = STEP * (e.shiftKey ? 4 : 1);
    const [less, more] = g.mode === 'side' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    const next = { [less]: at - by, [more]: at + by, Home: min, End: max }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    onSize(g.mode, partOf(next), true);
  });
  return {
    el,
    place(next, chosen) {
      // The window became another one under it.
      if (drag && next.mode !== drag.mode) end(true);
      g = { ...next, chosen };
      const d = next.divider;
      el.hidden = !d;
      if (!d) return;
      el.dataset.mode = next.mode;
      Object.assign(el.style, { left: `${d.x}px`, top: `${d.y}px`, width: `${d.w}px`, height: `${d.h}px` });
      const percent = (v) => String(Math.round((100 * v) / d.total));
      for (const [k, v] of Object.entries({ 'aria-orientation': next.mode === 'side' ? 'vertical' : 'horizontal', 'aria-valuenow': percent(d.at), 'aria-valuemin': percent(d.min), 'aria-valuemax': percent(d.max) })) el.setAttribute(k, v);
    },
    remove() {
      end(true);
      el.remove();
    },
  };
}

// The panel, the line above the terminal and the one between them. `summary` and `composer` are the
// views in it, see tab-summary.js and tab-control.js.
let made = 0;
export function makeSplitView({ summary, composer, onSize = () => {} }) {
  const panel = document.createElement('div');
  panel.className = 'split-panel';
  panel.id = `split-panel-${++made}`;
  const divider = makeDivider({ onSize, panelId: panel.id });
  // The field stays in reach on top, and what is new comes right below it. The
  // Tab key goes the same way.
  panel.append(composer.el, summary.el);
  const bar = document.createElement('div');
  bar.className = 'split-bar';
  const live = document.createElement('span');
  live.textContent = 'Live terminal · view only';
  const hint = document.createElement('span');
  hint.className = 'hint';
  hint.textContent = 'What you type goes to the instruction';
  bar.append(live, hint);
  return {
    panel,
    bar,
    divider: divider.el,
    // `chosen`: the part of the stage that the user gave the panel, if so.
    place(g, chosen = null) {
      const box = (el, r, height = r.h) => Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${height}px` });
      panel.dataset.mode = g.mode;
      box(panel, g.panel);
      bar.hidden = !g.term;
      if (g.term) box(bar, { ...g.term, y: g.term.y - BAR }, BAR);
      divider.place(g, chosen);
      composer.grow();
    },
    remove() {
      divider.remove();
      composer.dispose();
      panel.remove();
      bar.remove();
    },
  };
}
