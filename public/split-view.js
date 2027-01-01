// A tracked tab with its summary and an instruction field on the left, and its
// live terminal on the right. The terminal is the tab's own, only narrower.
const BAR = 26; // the line above the terminal
const WIDE = 820; // from here on, side by side
const TALL = 560; // from here on, one above the other
const GAP = 8;

// Where things go on a stage of w × h px, with cells of `cell` px:
// { mode, panel: { x, y, w, h }, term: { x, y, w, h, cols, rows } }. `mode` is
// 'side', 'stacked', or 'panel' when there is only room for the panel; then
// `term` is null.
export function splitGeometry(w, h, cell) {
  const fit = (x, y, width, height) => ({ x, y, w: width, h: height, cols: Math.max(2, Math.floor(width / cell.w)), rows: Math.max(2, Math.floor(height / cell.h)) });
  if (w >= WIDE && h >= 240) {
    const left = Math.round(Math.min(720, Math.max(340, w * 0.4)));
    return { mode: 'side', panel: { x: 0, y: 0, w: left, h }, term: fit(left + GAP, BAR, w - left - GAP, h - BAR) };
  }
  if (h >= TALL) {
    const top = Math.round(h * 0.42);
    return { mode: 'stacked', panel: { x: 0, y: top + GAP, w, h: h - top - GAP }, term: fit(0, BAR, w, top - BAR) };
  }
  return { mode: 'panel', panel: { x: 0, y: 0, w, h }, term: null };
}

// The panel and the line above the terminal. `summary` and `composer` are the
// views in it, see tab-summary.js and tab-control.js.
export function makeSplitView({ summary, composer }) {
  const panel = document.createElement('div');
  panel.className = 'split-panel';
  panel.append(summary.el, composer.el);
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
    place(g) {
      const box = (el, r, height = r.h) => Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${height}px` });
      panel.dataset.mode = g.mode;
      box(panel, g.panel);
      bar.hidden = !g.term;
      if (g.term) box(bar, { ...g.term, y: g.term.y - BAR }, BAR);
      composer.grow();
    },
    remove() {
      composer.dispose();
      panel.remove();
      bar.remove();
    },
  };
}
