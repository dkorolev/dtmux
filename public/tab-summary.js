// A tracked tab seen as a summary instead of its terminal: what state it is
// in, what it is doing, and what it did before (see server/tracker.js).
// Everything shown comes from a terminal or a model, so it is only ever text,
// with commands and their output set as code (see inline-code.js).
import { putText } from './inline-code.js';
import { durationText, elapsedOf } from './step-time.js';
import { groupHistory } from './tab-history.js';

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

const MACHINE_WORDS = {
  waiting_for_machine: 'Waiting for the machine', making: 'Making the machine', question: 'Waiting for a choice', connecting: 'Connecting', dropped: 'Connecting again',
  catching_up: 'Catching up', starting_recorder: 'Waiting for the shell', recorder_problem: 'Not recording', shell_ended: 'Shell ended', ended: 'Session ended',
};
// A remote tab whose machine cannot be asked: what is known of it is old.
// How far the machine is counts, also where there is a connection already.
export const isStale = (status) => Boolean(status?.machine ? status.machine.state !== 'live' && !status.machine.watched : status?.link && !['live', 'catching-up'].includes(status.link.state));
// One line on the connection to a remote tab's machine, '' for a local one.
export function linkText(status, now = Date.now()) {
  const link = status?.link;
  // What it still waits for, or why it cannot go on. Nothing about it is guessed.
  const { state, reason } = status?.machine ?? {};
  if (state && state !== 'live' && !(['offline', 'connecting'].includes(state) && link && link.state !== 'live')) {
    const old = !status.machine.watched && (status.summary || status.history?.length);
    return `${reason}${old ? ' What is shown below is from before, and says nothing about now.' : ''}`;
  }
  if (!link || link.state === 'live') return '';
  if (link.state === 'catching-up') return 'Catching up with what was recorded on the machine…';
  const last = link.at ? ` Last heard from ${ago(link.at, now)}; what is shown is from then or before.` : '';
  if (link.state === 'connecting' && !link.error) return `Connecting to the machine…${last}`;
  const s = Math.max(0, Math.ceil((link.retryAt - now) / 1000));
  return `Not connected. ${link.error ?? ''}${last}${link.retryAt ? ` Trying again${s ? ` in about ${s < 60 ? `${s}s` : `${Math.ceil(s / 60)}m`}` : ''}.` : ' Trying again now.'}`;
}

// What a tracked tab's header says besides its name: only what may want you.
// That it is idle or working is in the summary.
const TAB_BADGES = { waiting: 'Waiting', 'logged-out': 'Logged out', error: 'Failed' };
export function tabBadge(status) {
  if (isStale(status) && status.machine?.state !== 'recorder_problem') return null; // how it is now is not known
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
export function tabLabel(name, live, status, view = 'terminal') {
  const shows = { summary: 'showing its summary', split: 'in split view' }[view];
  if (live && isStale(status)) return [name, 'tracked', MACHINE_WORDS[status.machine?.state]?.toLowerCase() ?? 'machine not connected', shows].filter(Boolean).join(', ');
  if (!live) return `${name}, tracked, not running`;
  const rec = status?.recording ? 'recording' : !status || status.recordingStarting ? 'starting to record' : 'not recording';
  return [name, 'tracked', rec, status && stateWord(status.state), shows].filter(Boolean).join(', ');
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

// The same moment in full, on this computer's clock: 2026-12-30 16:20:05.
export function fullTime(at) {
  const d = new Date(at);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

// What the clock on top says: the time here, and its zone ("GMT+1", or "UTC").
export function clockText(at = Date.now()) {
  const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(at).find((part) => part.type === 'timeZoneName')?.value;
  return [fullTime(at), zone].filter(Boolean).join(' ');
}

// One line on the recording itself.
export function recordingText(status) {
  if (!status) return 'Connecting to the recording…';
  if (status.recordingError && status.machine?.state === 'recorder_problem') return `Not recording: ${status.recordingError}`;
  if (status.machine && !status.link?.at) return 'Nothing is recorded yet.';
  if (status.machine?.state === 'shell_ended') return 'The recorded shell has closed; its recording has ended.';
  if (isStale(status)) return 'The recording goes on, on the machine, for as long as its shell is there.';
  if (status.recordingError) return `Not recording: ${status.recordingError}`;
  if (status.recording) return status.link ? 'Recording on the machine, copied to this computer' : 'Recording';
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

// A coding agent's report as labelled lines: [label, [text]]. Its model and
// quota are the agent's, not of what wrote the summary.
export function reportLines(status) {
  const r = status?.report;
  if (!r) return [];
  const now = !isStale(status);
  return [
    [status.state === 'working' ? 'Done so far' : 'Done', r.done],
    [r.decisions?.length > 1 ? 'Decisions' : 'Decision', r.decisions],
    ['Still open', r.open],
    ['Next', r.next],
    ['Agent', now && r.agent && [r.agent]],
    ['Agent’s model', now && r.model && [r.model]],
    ['Quota', now && r.quota?.map((q) => `${q.window} ${q.text}`)],
    ['Context', now && r.context && [r.context]],
  ].filter(([, list]) => list?.length);
}
// What the mouse is told there: who wrote it, and why.
export const sourceTitle = (model) => (!model ? '' : model === 'rules'
  ? 'dtmux saw for itself what was run or asked here, so no model was needed for this line. A model writes the summary when the screen has to be read.'
  : `${model}, a model on this computer, wrote this from the recent text of the terminal.`);
export const sourceText = (model) => (!model ? '' : model === 'rules' ? 'summarized by fixed rules' : `summarized by ${model}`);

const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};

// Leaves alone what says so already: a selection in it stays.
const put = (e, value) => e.textContent !== value && (e.textContent = value);

// A time that says how long ago, and in full while it is pointed at or has the
// keyboard's focus. A tap or Enter keeps it so until the next, or until the
// focus goes. Both texts share one place, so nothing beside them moves.
function makeTime(what) {
  const time = el('time', 'when');
  const [short, full] = [el('span', 'ago'), el('span', 'full')];
  time.append(short, full);
  time.tabIndex = 0;
  time.setAttribute('role', 'button');
  const pin = (on) => {
    time.classList.toggle('pinned', on);
    time.setAttribute('aria-pressed', String(on));
  };
  pin(false);
  let touched = false;
  time.addEventListener('pointerdown', (e) => (touched = e.pointerType !== 'mouse'));
  time.addEventListener('click', () => touched && pin(!time.classList.contains('pinned')));
  time.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    pin(!time.classList.contains('pinned'));
  });
  time.addEventListener('blur', () => pin(false));
  return {
    el: time,
    set(at) {
      put(short, ago(at));
      if (put(full, fullTime(at)) === false) return;
      time.dateTime = new Date(at).toISOString();
      time.setAttribute('aria-label', `${what} ${fullTime(at)}`);
    },
  };
}

// Put `wanted` elements into `parent`, in order, without touching those that
// are in place: that would lose a selection, the focus or what is open.
function arrange(parent, wanted) {
  for (const e of [...parent.children]) if (!wanted.includes(e)) e.remove();
  wanted.forEach((e, i) => parent.children[i] !== e && parent.insertBefore(e, parent.children[i] ?? null));
}

// How long a step took, from its first output to its last. `about`: worked out
// from the files later. `running`: it goes on, and tick() counts.
export const tookText = (span, running = false, now = Date.now()) => (span ? `${span.about ? '~' : ''}${durationText(elapsedOf(span, running, now))}` : '');
// It is the button that plays the step (step-replay.js). `name`: what it is of.
function makeElapsed(name) {
  const chip = el('button', 'took elapsed');
  chip.type = 'button';
  let shown = [null, false];
  const show = () => {
    const [span, running] = shown;
    put(chip, tookText(span, running));
    chip.hidden = !span;
    const said = span ? `${running ? 'Going on for' : 'Took'} ${span.about ? 'about ' : ''}${durationText(elapsedOf(span, running))}, from output to output` : '';
    chip.title = said;
    chip.setAttribute('aria-label', span ? `${name}: replay it. ${running ? 'It goes on.' : `Took ${span.about ? 'about ' : ''}${durationText(elapsedOf(span))}.`}` : '');
  };
  return { el: chip, tick: () => shown[1] && show(), set: (span, running = false) => ((shown = [span ?? null, running]), show()) };
}

// Fixed rules say a command and its output in set phrases, without backticks.
const byRules = (e) => ({ rules: e?.model === 'rules' });

// One thing in the history, with its other wordings folded away. `first`: when
// it was first said, which stays while it is said again.
const DETAIL = { done: 'Done', decisions: 'Decision', open: 'Still open' };
function historyRow({ first, state }, replay) {
  const li = el('li');
  const time = makeTime('At');
  const elapsed = makeElapsed('This step');
  const when = el('span', 'times');
  when.append(time.el, elapsed.el);
  const what = el('span', 'state', stateWord(state));
  what.dataset.state = state;
  const body = el('div', 'said');
  const text = el('span');
  const more = el('details');
  const count = el('summary');
  const others = el('ul');
  more.append(count, others);
  body.append(text, more);
  li.append(when, what, body);
  let shown = null;
  let now = null; // the row as it is told now
  const row = {
    el: li,
    is: (h) => h.first === first && h.state === state,
    update(h) {
      now = h;
      time.set(h.at);
      elapsed.set(h.span);
      putText(text, h.summary, byRules(h));
      const details = [...Object.keys(DETAIL).flatMap((k) => (h.report?.[k] ?? []).map((line) => [`${DETAIL[k]}: ${line}`])), ...h.variants.map((v) => [v.summary, byRules(v)])];
      more.hidden = h.count < 2 && !details.length;
      put(count, h.count > 1 ? `seen ${h.count} times` : 'details');
      const lines = more.hidden ? [] : details.length ? details : [['Always in the same words.']];
      if (JSON.stringify(lines) === shown) return;
      shown = JSON.stringify(lines);
      arrange(others, lines.map(([line, how]) => {
        const item = el('li');
        putText(item, line, how);
        return item;
      }));
    },
  };
  // Of the row as it is then: what it tells of can have been seen again.
  replay?.attach(li, elapsed.el, () => now?.span && now.rec && { ask: { rec: now.rec, at: now.at }, title: `${stateWord(now.state)} · ${now.span.about ? 'about ' : ''}${durationText(elapsedOf(now.span))}` });
  return row;
}

// `onTerminal()`, `onMenu(x, y)`. `replay`: attach() as in step-replay.js. Returns { el, update(name, status), tick(),
// focus() }; tick() moves the clock, and is to be called each second.
export function makeTabSummary({ onTerminal, onMenu, replay = null }) {
  const box = el('section', 'tab-summary');
  box.tabIndex = -1;
  box.setAttribute('aria-label', 'Tab summary');
  const card = el('div', 'card');
  const clock = el('time', 'clock');
  const elapsed = makeElapsed('What it does now');
  let step = null; // the present one, with { title }
  const tick = () => (put(clock, clockText()), elapsed.tick());
  const head = el('div', 'head');
  const state = el('span', 'state');
  const name = el('strong');
  const back = el('button', '', 'Show terminal');
  const more = el('button', '', 'More…');
  back.title = 'The terminal alone, to type in it. A click on the tab’s header does this, too';
  more.title = 'The tab’s menu: rename, copy the recording’s folder, disconnect, close…';
  back.addEventListener('click', onTerminal);
  more.addEventListener('click', () => {
    const r = more.getBoundingClientRect();
    onMenu(r.left, r.bottom + 4);
  });
  const buttons = el('span', 'buttons');
  buttons.append(back, more);
  head.append(state, elapsed.el, name, buttons);
  const summary = el('p', 'summary');
  // Its text plays it as well. The button is outside of it.
  replay?.attach(summary, elapsed.el, () => step && { ask: { now: true }, title: step.title });
  summary.setAttribute('aria-live', 'polite');
  const report = el('dl', 'report');
  let reportSig = null;
  const facts = el('div', 'facts');
  const [command, cwd, source] = [el('span'), el('span'), el('span')];
  const [told, output] = ['Summary', 'Output'].map((what) => {
    const time = makeTime(what);
    const item = el('span', '', `${what} `);
    item.append(time.el);
    return { el: item, set: (at) => ((item.hidden = !at), at && time.set(at)) };
  });
  facts.append(command, cwd, source, told.el, output.el);
  state.title = 'What the tab is doing. Idle: it can take the next command. Working: something runs. Waiting: it asks you something.';
  name.title = 'The name of the tab';
  command.title = 'The program that runs in the tab now';
  cwd.title = 'The folder it is in';
  told.el.title = 'When this summary was written';
  output.el.title = 'When the terminal last printed something';

  const problem = el('p', 'problem');
  const earlier = el('h2', '', 'Earlier');
  const list = el('ol');
  const rec = el('div', 'recording');
  const recText = el('span');
  rec.append(recText);
  rec.title = 'All that the tab prints is recorded on this computer, and the steps above are played from it';
  earlier.title = 'What the tab did before, the newest first. Point at a step to watch it';
  card.append(clock, head, summary, report, facts, problem, earlier, list, rec);
  box.append(card);

  const set = (e, text) => {
    put(e, text ?? '');
    e.hidden = !text;
  };
  let rows = []; // of the history, newest first

  // What is new comes in at the top. Who is there sees it. Who has scrolled
  // down keeps what they read where it is. Returns what puts it back there.
  function holdPlace() {
    if (!(box.scrollTop > 4)) return () => {};
    const edge = box.getBoundingClientRect().top;
    const seen = [...card.children].filter((e) => e !== list).map((e) => ({ e })).concat(rows.map((row) => ({ e: row.el, row, at: row.at })))
      .map((one) => ({ ...one, rect: one.e.getBoundingClientRect() }))
      .filter(({ e, rect }) => !e.hidden && rect.bottom > edge)
      .sort((a, b) => a.rect.top - b.rect.top);
    return () => {
      // Not one that is gone, or that went up because it was seen again.
      const still = seen.find(({ e, row, at }) => !e.hidden && (row ? rows.includes(row) && row.at === at : e.parentElement === card));
      if (still) box.scrollTop += still.e.getBoundingClientRect().top - still.rect.top;
    };
  }
  function update(title, status) {
    const keepPlace = holdPlace();
    tick();
    const s = status?.state ?? 'starting';
    const running = s === 'working' && Boolean(status?.recording) && !isStale(status);
    elapsed.set(status?.summary ? status.step : null, running);
    step = status?.summary && status.step ? { title: `${stateWord(s)} · ${running ? 'so far' : `${status.step.about ? 'about ' : ''}${durationText(elapsedOf(status.step))}`}` } : null;
    const look = isStale(status) ? 'unavailable' : s;
    if (state.dataset.state !== look) state.dataset.state = look;
    const at = MACHINE_WORDS[status?.machine?.state] ?? 'Not connected';
    set(state, isStale(status) ? `${at}${status.link?.at && s !== 'ended' ? ` · was: ${stateWord(s)}` : ''}` : `${stateWord(s)}${status?.machine?.watched ? ` · ${at}` : ''}`);
    set(name, title);
    putText(summary, status?.summary || (s === 'unavailable' ? 'No summary is available. The recording goes on.' : 'No summary yet.'), byRules(status));
    set(command, status?.command);
    set(cwd, status?.cwd);
    set(source, sourceText(status?.model));
    source.title = sourceTitle(status?.model);
    told.set(status?.updatedAt);
    output.set(status?.lastOutputAt);
    set(problem, [linkText(status), status?.historyError && `Summaries are not being saved: ${status.historyError}`, modelText(status)].filter(Boolean).join('\n'));
    const lines = reportLines(status);
    if (JSON.stringify(lines) !== reportSig) {
      reportSig = JSON.stringify(lines);
      arrange(report, lines.map(([label, said]) => {
        const row = el('div');
        row.append(el('dt', '', label), ...said.map((text) => {
          const line = el('dd');
          putText(line, text);
          return line;
        }));
        return row;
      }));
    }
    report.hidden = !lines.length;
    // What says the same again is one row, and what is shown above is not listed.
    const past = groupHistory(status?.history ?? [], status);
    // A row stays the same element for as long as it is listed, so what is new
    // takes neither the focus nor a selection from it.
    const left = new Set(rows);
    rows = past.map((h) => {
      const row = [...left].find((old) => old.is(h)) ?? historyRow(h, replay);
      left.delete(row);
      row.update(h);
      row.at = h.at;
      return row;
    });
    arrange(list, rows.map((row) => row.el));
    earlier.hidden = list.hidden = !past.length;
    set(recText, recordingText(status));
    rec.classList.toggle('bad', Boolean(status?.recordingError));
    keepPlace();
  }
  return { el: box, update, tick, focus: () => box.focus({ preventScroll: true }) };
}
