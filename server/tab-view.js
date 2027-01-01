// What a tracked tab shows on the page, kept in tmux: "split" or "terminal:split".
// A "summary" from before there were only two views reads as the split view. So it can be
// changed from a terminal, and with no page open.
import { ID_OPTION } from './saved-windows.js';
import { TAB_ID } from './summary-store.js';
import { quote } from './tmux-control.js';
import { TRACK_OPTION } from './tracker.js';

export const VIEWS = ['terminal', 'split'];
const VIEW_OPTION = '@dtmux_view';
export const VIEW_FORMAT = `#{${VIEW_OPTION}}`;
// See REMOTE_SUBSCRIPTION in remotes.js.
export const VIEW_SUBSCRIPTION = `dtmux-view:@*:${VIEW_FORMAT}`;

// -> { view, last }, or null when none was chosen yet.
export function parseView(value) {
  const [, view, last = view] = /^(summary|split|terminal(?=:|$))(?::(summary|split))?$/.exec(value ?? '') ?? [];
  return view ? { view: view === 'terminal' ? 'terminal' : 'split', last: 'split' } : null;
}

// The tmux command for it, or null. It does nothing if the window is another tab by
// now or not tracked. `keep`: nor if a view was chosen already.
export function viewCommand({ w, uid, view, keep = false }) {
  if (view === 'summary') view = 'split'; // from a page that is older than this daemon
  if (!/^@\d+$/.test(w) || !TAB_ID.test(uid) || !VIEWS.includes(view)) return null;
  const same = `#{&&:#{==:#{${ID_OPTION}},${uid}},#{==:#{${TRACK_OPTION}},1}}`;
  return `if-shell -F -t ${w} ${quote(keep ? `#{&&:${same},#{==:${VIEW_FORMAT},}}` : same)} ${quote(`set-option -wF -t ${w} ${VIEW_OPTION} ${quote(view === 'terminal' ? 'terminal:split' : view)}`)}`;
}
