// What each tracked tab shows, by its long id: its terminal, or its summary and
// a field for instructions beside the terminal. A summary alone, which there
// was once, is the split view now. tmux has it (server/tab-view.js), so that it can be
// changed from elsewhere, too. The page keeps a copy for a tab that is opened again.
const OVERVIEWS = ['summary', 'split']; // as they were stored
const now = (view) => (view === 'summary' ? 'split' : view);

// `storage()`: sessionStorage, which a browser can refuse to even name. Then the
// views are kept for as long as the page is open. `old`: the key that only had
// tabs with a summary.
export function makeTabViews(storage, key, old) {
  const tabs = new Map(); // long id -> { view, last }, `last` the overview it had
  const asked = new Map(); // long id -> the message with what was chosen here, and is not in tmux yet
  const told = new Set(); // long ids whose view of before was given to tmux
  let sequence = 0;
  const read = (name) => {
    try {
      return JSON.parse(storage().getItem(name));
    } catch {
      return null;
    }
  };
  const saved = read(key);
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const [uid, t] of Object.entries(saved))
      if (OVERVIEWS.includes(t?.last)) tabs.set(uid, { view: OVERVIEWS.includes(t.view) ? 'split' : 'terminal', last: 'split' });
  } else {
    const list = read(old);
    if (Array.isArray(list)) for (const uid of list) tabs.set(uid, { view: 'split', last: 'split' });
  }
  const of = (uid) => tabs.get(uid)?.view ?? 'terminal';
  function set(uid, view) {
    tabs.set(uid, { view: now(view), last: 'split' });
    try {
      storage().setItem(key, JSON.stringify(Object.fromEntries(tabs)));
    } catch {}
  }
  // The terminal, or the overview it had last: what a click on its header shows.
  const other = (uid) => (of(uid) === 'terminal' ? 'split' : 'terminal');

  const message = (w, more) => {
    const id = ++sequence;
    asked.set(w.uid, id);
    return { t: 'tab-view', id, w: w.id, uid: w.uid, ...tabs.get(w.uid), ...more };
  };
  // Chosen on this page -> what to tell the daemon.
  function ask(w, view) {
    set(w.uid, view);
    return message(w);
  }
  // tmux has it. What it says from now on counts again.
  const done = ({ uid, id }) => asked.get(uid) === id && asked.delete(uid);
  // A new connection: what was on its way may be lost, and another view chosen since
  // from a terminal. So what tmux has counts, and is only given one if it has none.
  function reconnected() {
    told.clear();
    asked.clear();
  }
  // The windows as the daemon has them -> { changed, tell, held }: the long ids
  // whose view was changed elsewhere, messages for the daemon, and whether one
  // has to wait. `busy(uid)`: it cannot change right now.
  function take(windows, busy = () => false) {
    const changed = new Set();
    const tell = [];
    let held = false;
    for (const w of windows) {
      if (!w.tracked) continue;
      const mine = tabs.get(w.uid);
      if (asked.has(w.uid)) continue;
      if (!w.view) {
        if (mine && !told.has(w.uid)) tell.push(message(w, { keep: true }));
        told.add(w.uid);
      } else if (of(w.uid) === now(w.view.view)) {
        // It has it already.
      } else if (busy(w.uid)) held = true;
      else {
        set(w.uid, w.view.view);
        changed.add(w.uid);
      }
    }
    return { changed, tell, held };
  }
  return { of, set, other, ask, done, reconnected, take };
}
