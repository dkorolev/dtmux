// What a tracked tab shows on the page, kept in tmux: "summary", "split", or
// "terminal:summary" and "terminal:split" with the one it had before. So it can be
// changed from a terminal, and with no page open.
import { ID_OPTION } from './saved-windows.js';
import { TAB_ID } from './summary-store.js';
import { quote } from './tmux-control.js';
import { TRACK_OPTION } from './tracker.js';

export const VIEWS = ['terminal', 'summary', 'split'];
const VIEW_OPTION = '@dtmux_view';
export const VIEW_FORMAT = `#{${VIEW_OPTION}}`;
// See REMOTE_SUBSCRIPTION in remotes.js.
export const VIEW_SUBSCRIPTION = `dtmux-view:@*:${VIEW_FORMAT}`;

// -> { view, last }, or null when none was chosen yet.
export function parseView(value) {
  const [, view, last = view] = /^(summary|split|terminal(?=:|$))(?::(summary|split))?$/.exec(value ?? '') ?? [];
  return view ? { view, last: last === 'terminal' ? 'summary' : last } : null;
}

// The tmux command for it, or null. It does nothing if the window is another tab by
// now or not tracked. `keep`: nor if a view was chosen already.
export function viewCommand({ w, uid, view, last, keep = false }) {
  if (!/^@\d+$/.test(w) || !TAB_ID.test(uid) || !VIEWS.includes(view)) return null;
  const before = ['summary', 'split'].includes(last) ? last : `#{?#{m:*split*,${VIEW_FORMAT}},split,summary}`;
  const same = `#{&&:#{==:#{${ID_OPTION}},${uid}},#{==:#{${TRACK_OPTION}},1}}`;
  return `if-shell -F -t ${w} ${quote(keep ? `#{&&:${same},#{==:${VIEW_FORMAT},}}` : same)} ${quote(`set-option -wF -t ${w} ${VIEW_OPTION} ${quote(view === 'terminal' ? `terminal:${before}` : view)}`)}`;
}
