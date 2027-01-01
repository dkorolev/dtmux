// What each tracked tab shows, by its long id: its terminal, its summary, or
// both beside each other. Kept across a reload of the page.
const OVERVIEWS = ['summary', 'split'];

// `storage()`: sessionStorage, which a browser can refuse to even name. Then the
// views are kept for as long as the page is open. `old`: the key that only had
// tabs with a summary.
export function makeTabViews(storage, key, old) {
  const tabs = new Map(); // long id -> { view, last }, `last` the overview it had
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
      if (OVERVIEWS.includes(t?.last)) tabs.set(uid, { view: OVERVIEWS.includes(t.view) ? t.view : 'terminal', last: t.last });
  } else {
    const list = read(old);
    if (Array.isArray(list)) for (const uid of list) tabs.set(uid, { view: 'summary', last: 'summary' });
  }
  const of = (uid) => tabs.get(uid)?.view ?? 'terminal';
  function set(uid, view) {
    tabs.set(uid, { view, last: OVERVIEWS.includes(view) ? view : (tabs.get(uid)?.last ?? 'summary') });
    try {
      storage().setItem(key, JSON.stringify(Object.fromEntries(tabs)));
    } catch {}
  }
  // The terminal, or the overview it had last: what a click on its header shows.
  const other = (uid) => (of(uid) === 'terminal' ? (tabs.get(uid)?.last ?? 'summary') : 'terminal');
  return { of, set, other };
}
