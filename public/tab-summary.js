// A tracked tab seen as a summary instead of its terminal: what state it is
// in, what it is doing, and what it did before (see server/tracker.js).
// Everything shown comes from a terminal or a model, so it is only ever text.
const STATE_WORDS = {
  starting: 'Starting',
  working: 'Working',
  waiting: 'Waiting for you',
  idle: 'Idle',
  error: 'Failed',
  'logged-out': 'Logged out',
  unavailable: 'No summary',
  ended: 'Ended',
};
export const stateWord = (state) => STATE_WORDS[state] ?? 'Unknown';

// What a tracked tab's header says besides its name: only what may want you.
// That it is idle or working is in the summary.
const TAB_BADGES = { waiting: 'Waiting', 'logged-out': 'Logged out', error: 'Failed' };
export function tabBadge(status) {
  if (status?.recordingError) return { kind: 'error', text: 'Not recording' };
  const text = TAB_BADGES[status?.state];
  return text ? { kind: status.state, text } : null;
}

// Does a click on a tab's header flip it between its terminal and its summary?
// Only on a tracked tab that was in front as the press began (`active`), so the
// press that brings it there does not. `asked`: the switch asked for last,
// { window, at, landed }; `menu`: the press closed the tab menu.
const SWITCH_MS = 3000; // a switch that has not come by then never will
export function flipsSummary(w, { active = true, asked = null, menu = false, now = Date.now() } = {}) {
  if (!w?.tracked || !w.active || !active || w.deleting || menu) return false;
  // On the way to another tab, it is a click to come back.
  return !asked || asked.window === w.id || asked.landed || now - asked.at >= SWITCH_MS;
}

// A tracked tab's name for a screen reader: its state, and what its dot shows.
export function tabLabel(name, live, status, summary = false) {
  if (!live) return `${name}, tracked, not running`;
  const rec = status?.recording ? 'recording' : !status || status.recordingStarting ? 'starting to record' : 'not recording';
  return [name, 'tracked', rec, status && stateWord(status.state), summary && 'showing its summary'].filter(Boolean).join(', ');
}

export function ago(at, now = Date.now()) {
  if (!at) return '';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// One line on the recording itself.
export function recordingText(status) {
  if (!status) return 'Connecting to the recording…';
  if (status.recordingError) return `Not recording: ${status.recordingError}`;
  if (status.recording) return 'Recording';
  if (status.recordingStarting) return 'Starting the recording…';
  return status.state === 'ended' ? 'The recorded shell has closed; its recording has ended.' : 'Not recording';
}

// Why the rules wrote the summary, and when the model is asked again.
export function modelText(status, now = Date.now()) {
  if (!status?.error) return '';
  const s = Math.ceil((status.retryAt - now) / 1000);
  const next = !status.retryAt ? '' : s > 0 ? ` Trying again in about ${s < 60 ? `${s}s` : `${Math.ceil(s / 60)}m`}.` : ' Trying again now.';
  return `Summary without the local model. ${status.error}${next}`;
}

const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};

// `onTerminal()`, `onMenu(x, y)`, `onCopy(text)`. Returns { el, update(name, status), focus() }.
export function makeTabSummary({ onTerminal, onMenu, onCopy }) {
  const box = el('section', 'tab-summary');
  box.tabIndex = -1;
  box.setAttribute('aria-label', 'Tab summary');
  const card = el('div', 'card');
  const head = el('div', 'head');
  const state = el('span', 'state');
  const name = el('strong');
  const back = el('button', '', 'Show terminal');
  const more = el('button', '', 'More…');
  back.title = 'Also the first choice when you right-click the tab';
  more.title = 'The tab’s menu: rename, disconnect, close…';
  back.addEventListener('click', onTerminal);
  more.addEventListener('click', () => {
    const r = more.getBoundingClientRect();
    onMenu(r.left, r.bottom + 4);
  });
  const buttons = el('span', 'buttons');
  buttons.append(back, more);
  head.append(state, name, buttons);
  const summary = el('p', 'summary');
  summary.setAttribute('aria-live', 'polite');
  const facts = el('p', 'facts');
  const problem = el('p', 'problem');
  const earlier = el('h2', '', 'Earlier');
  const list = el('ol');
  const rec = el('div', 'recording');
  const recText = el('span');
  const copy = el('button', '', 'Copy recording folder');
  let dir = '';
  copy.addEventListener('click', () => dir && onCopy(dir));
  rec.append(recText, copy);
  card.append(head, summary, facts, problem, earlier, list, rec);
  box.append(card);

  const set = (e, text) => {
    if (e.textContent !== text) e.textContent = text;
    e.hidden = !text;
  };
  let listSig = null;
  function update(title, status) {
    const s = status?.state ?? 'starting';
    if (state.dataset.state !== s) state.dataset.state = s;
    set(state, stateWord(s));
    set(name, title);
    set(summary, status?.summary || (s === 'unavailable' ? 'No summary is available. The recording goes on.' : 'No summary yet.'));
    set(facts, [status?.command, status?.cwd, status?.updatedAt && `summary ${ago(status.updatedAt)}`, status?.lastOutputAt && `output ${ago(status.lastOutputAt)}`, status?.model].filter(Boolean).join('  ·  '));
    set(problem, [status?.historyError && `Summaries are not being saved: ${status.historyError}`, modelText(status)].filter(Boolean).join('\n'));
    const past = [...(status?.history ?? [])].reverse();
    if (past[0]?.summary === status?.summary) past.shift(); // the one above
    const sig = JSON.stringify(past.map((h) => [h.at, h.state, h.summary, ago(h.at)]));
    if (sig !== listSig) {
      listSig = sig;
      list.replaceChildren(
        ...past.map((h) => {
          const li = el('li');
          const time = el('time', '', ago(h.at));
          time.dateTime = new Date(h.at).toISOString();
          time.title = new Date(h.at).toLocaleString();
          const what = el('span', 'state', stateWord(h.state));
          what.dataset.state = h.state;
          li.append(time, what, el('span', '', h.summary));
          return li;
        }),
      );
      earlier.hidden = list.hidden = !past.length;
    }
    set(recText, recordingText(status));
    rec.classList.toggle('bad', Boolean(status?.recordingError));
    dir = status?.dir ?? '';
    copy.hidden = !dir;
    if (copy.title !== dir) copy.title = dir;
  }
  return { el: box, update, focus: () => box.focus({ preventScroll: true }) };
}
