// Tracked tabs: a tab whose shell is recorded from its first byte, and summed
// up while it runs. A remote tab's is recorded on its machine, and followed
// from here (remote-recording.js, remote-follow.js); what follows is a local's.
//
// One output stream per tab. The recorder (cast-recorder.js) is attached with
// `pipe-pane -O` in the same tmux command list that makes the window, before
// tmux reads anything from the shell. It belongs to the tmux server, so it
// does not need a page or even this daemon.
//
//   @dtmux_tracked  window option, 1 on a tracked tab
//   @dtmux_rec      pane option, "<window uid>/<recording id>": the one pane
//                   that is recorded. A split adds an ordinary, unrecorded
//                   pane; when the recorded one closes, recording has ended.
//
// The daemon follows the recordings, tells the watcher (pane-watcher.js)
// what happens, and stores every summary for good (summary-store.js).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { RECORDINGS_DIR } from './paths.js';
import { SummaryLog, readTail, writeTab, GAP, isGap } from './summary-store.js';
import { TMUX_BIN, TMUX_SOCKET, tmuxArgs, quote } from './tmux-control.js';
import { recorderExec } from './locate.js';
import { CastTail, readRecent, listCasts } from './cast-reader.js';
import { cleanReport, workOf } from './agent-report.js';
import { clip, groupHistory, isRepeat, joinSpans } from '../public/tab-history.js';
import { Steps, burstsOf, cleanSpan, spansOf } from './steps.js';
import { REC_PATTERN, REC_ERROR_OPTION } from './cast-recorder.js';
import { AlertScanner } from './pane-alerts.js';
import { ID_OPTION } from './saved-windows.js';
import { REMOTE_FORMAT, currentRemotes, parseRemote } from './remotes.js';
import { canTrack } from './remote-config.js';
import { LINK_OPTION, STAGES, STAGE_OPTION, lifecycle, linkValue, makeLinkWriter } from './readiness.js';
import { RemoteFollow } from './remote-follow.js';
import { REMOTE_REC } from './remote-recording.js';
import { PROBLEMS, readClip } from './step-replay.js';
import { sourceText } from './pane-watcher.js';
import { softWraps } from './soft-wraps.js';
import { journal, errorInfo } from './debug-journal.js';

export const TRACK_OPTION = '@dtmux_tracked';
export const TRACK_FORMAT = `#{${TRACK_OPTION}}`;
export const REC_OPTION = '@dtmux_rec';
const REC_FORMAT = `#{${REC_OPTION}}`;

// 'ended' is a recorded shell that closed. Until then a tab is never done,
// whatever finished in it.
export const STATES = ['starting', 'working', 'waiting', 'idle', 'error', 'logged-out', 'unavailable', 'ended'];
const TICK_MS = 1000;
const WRITTEN_WAIT_MS = 25; // for the recorder to write what the screen shows already
const WRITTEN_TRIES = 8;
const LIST_EVERY = 2; // ticks between looks at tmux
const STARTING_TICK_MS = 150; // while a recorder is starting
const START_MS = 10_000; // a recorder with no file by then has failed
const START_REMOTE_MS = 30_000; // the same on a machine
const WAKE_TICKS = 5; // looks after a wake, should the tab not be listed yet
const MAX_FRESH = 200; // moments seen live and not settled yet
const MAX_WAITING = 5000; // moments of one recording waiting to be told
const MAX_BATCHES = 32; // recordings with such
const LEFT = /^[\w. ]+ (?:exited|disconnected)\./;
const RECENT = 8; // summaries a new one is compared with
const SETTLE_MS = 10_000; // by then a live screen was looked at and summed up
const NOTED_MS = 3000; // a moment is noted at most so long after it was seen live
const HISTORY = 50; // summaries kept in memory and sent to the page
const PRUNE_MS = 3600_000;
export const KEEP_ENDED_MS = 7 * 86400_000; // recordings of shells that are gone
const KEEP_ENDED_BYTES = 2 * 1024 * 1024 * 1024;

const shellQuote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
// tmux expands formats in the command of run-shell and pipe-pane, and in the
// latter's strftime codes as well.
const forRunShell = (s) => shellQuote(s).replaceAll('#', '##');
const literal = (s) => forRunShell(s).replaceAll('%', '%%');

// Told the new sizes by the hook below: "<rec>=<cols>x<rows>" for each pane
// of a tracked window, "=..." for one that is not recorded.
const RESIZE_SCRIPT = `#!/bin/sh
# Written by dtmux: notes a tracked tab's new size for its recorder.
root=\${0%/*}
umask 077
for x in "$@"; do
  rec=\${x%%=*}
  case $rec in ''|/*|*..*) continue ;; esac
  [ -d "$root/$rec" ] && printf '%s\\n' "\${x#*=}" > "$root/$rec/size"
done
exit 0
`;
const RESIZE_FILE = path.join(RECORDINGS_DIR, 'resize.sh');

// Never throws: without it a tab still opens, its recorder says what is
// wrong (REC_ERROR_OPTION), and only resizes go unnoted.
function prepare() {
  try {
    writeResizeScript();
  } catch (err) {
    journal('tracker.prepare.error', { error: errorInfo(err) });
  }
}
function writeResizeScript() {
  fs.mkdirSync(RECORDINGS_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(RECORDINGS_DIR, 0o700);
  let have = '';
  try {
    have = fs.readFileSync(RESIZE_FILE, 'utf8');
  } catch {}
  if (have !== RESIZE_SCRIPT) fs.writeFileSync(RESIZE_FILE, RESIZE_SCRIPT, { mode: 0o600 });
}

// tmux's arguments for the hook that notes resizes. Its own slot of the hook
// array; it does nothing in a window that is not tracked.
function hookArgs() {
  const sizes = `sh ${forRunShell(RESIZE_FILE)} #{P:#{?${REC_OPTION},${REC_FORMAT}=#{pane_width}x#{pane_height},} }`;
  return ['set-hook', '-g', 'window-layout-changed[78]', `if-shell -F ${quote(TRACK_FORMAT)} ${quote(`run-shell -b ${quote(sizes)}`)}`];
}

function pipeArgs(target) {
  const [exec, args] = recorderExec();
  const command = [
    'exec',
    ...[exec, ...args, RECORDINGS_DIR].map(literal),
    `'${REC_FORMAT}' '#{pane_width}x#{pane_height}' '#{pane_id}'`,
    literal(TMUX_BIN),
    literal(TMUX_SOCKET),
  ].join(' ');
  return ['pipe-pane', '-O', ...target, command];
}

// Unique to a shell. Pane numbers start over with a new tmux server, and one
// can follow another within the second (its last tab closed and reopened), so
// the server's pid is part of it.
const REC_ID = '#{s/[^0-9]//:pane_id}-#{start_time}-#{pid}';

// The tmux commands that make the current window (or `pane`'s) tracked and
// record its current pane (or `pane`), as argument lists. To run in the
// command list that makes the pane, after @dtmux_id is set.
export function trackArgs(uid, pane = null) {
  prepare();
  const target = pane ? ['-t', pane] : [];
  return [
    ['set-option', '-w', ...target, TRACK_OPTION, '1'],
    ['set-option', '-pF', ...target, REC_OPTION, `${uid}/${REC_ID}`],
    pipeArgs(target),
    hookArgs(),
  ];
}
// The same as lines for control mode.
export const trackCommands = (uid, pane) => trackArgs(uid, pane).map(([name, ...args]) => [name, ...args.map((a) => (/^-?[\w@%]+$/.test(a) ? a : quote(a)))].join(' '));

const LIST_FORMAT = [
  '#{pane_id}',
  '#{window_id}',
  TRACK_FORMAT,
  REC_FORMAT,
  `#{${ID_OPTION}}`,
  '#{pane_pipe}',
  `#{${REC_ERROR_OPTION}}`,
  '#{pane_width}',
  '#{pane_height}',
  '#{pane_active}',
  '#{pane_dead}',
  '#{pane_current_command}',
  '#{pane_current_path}',
  '#{session_name}',
  REMOTE_FORMAT,
  '#{@dtmux_connecting}',
  `#{${STAGE_OPTION}}`,
  '#{window_name}',
  '#{pane_title}',
].join('\t');

// -u: without it and without a UTF-8 locale, tmux prints "_" for each tab
// between the fields, and for what is not ASCII in them.
const tmux = (...args) =>
  new Promise((resolve, reject) =>
    execFile(TMUX_BIN, ['-u', ...tmuxArgs(...args)], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (err, out, stderr) =>
      err ? reject(new Error(stderr.trim() || err.message)) : resolve(out),
    ),
  );

function parseTracked(out) {
  const panes = new Map(); // a linked window is listed once per session
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [paneId, windowId, tracked, rec, uid, pipe, recError, cols, rows, active, dead, command, cwd, session, remote, connecting, stage, name, ...title] = line.split('\t');
    if (tracked !== '1' && !rec) continue;
    panes.set(paneId, {
      paneId, windowId, uid, rec, command, cwd, session, name,
      tracked: tracked === '1',
      remote: parseRemote(remote),
      connecting: connecting === '1',
      stage: STAGES.includes(stage) ? stage : null,
      piped: pipe === '1',
      recError,
      cols: Number(cols),
      rows: Number(rows),
      active: active === '1',
      dead: dead === '1',
      title: title.join('\t'),
    });
  }
  return [...panes.values()];
}

const MAX_CAPTURE = 64 * 1024;
export async function capture(paneId, { lines = 0 } = {}) {
  const back = Math.max(0, Math.min(500, Math.trunc(Number(lines)) || 0));
  const format = ['#{pane_current_command}', '#{pane_width}', '#{pane_height}', '#{alternate_on}', '#{pane_title}'].join('\t');
  // The same rows twice, the second time with those that the terminal broke in one.
  const mark = randomUUID();
  const [out, joined = ''] = (await tmux('display', '-p', '-t', paneId, format, ';', 'capture-pane', '-p', '-S', String(-back), '-t', paneId, ';', 'display', '-p', mark, ';', 'capture-pane', '-p', '-J', '-S', String(-back), '-t', paneId)).split(`${mark}\n`);
  const nl = out.indexOf('\n');
  const [command, cols, rows, alternate, ...title] = out.slice(0, nl).split('\t');
  const text = out.slice(nl + 1).trimEnd();
  // How many of the rows are above the screen.
  const above = out.slice(nl + 1).split('\n').length - 1 - Number(rows);
  const place = text.length <= MAX_CAPTURE && above >= 0 ? { above } : {};
  // Which rows the terminal broke, see soft-wraps.js.
  const wraps = text.length <= MAX_CAPTURE ? softWraps(text.split('\n'), joined.trimEnd().split('\n'), Number(cols)) : null;
  return { text: text.slice(-MAX_CAPTURE), ...place, ...(wraps?.size ? { wraps } : {}), command, title: title.join('\t'), cols: Number(cols), rows: Number(rows), alternate: alternate === '1', at: Date.now() };
}

// The rules answer at once, count along ("3/14"), and the model words the same
// moment better a little later. So whatever follows what the rules said, in
// the same state and soon, takes its place. What a model said stays, once.
// `moment`: one of several that were picked for being different. `event`: a
// thing that happened, such as an agent that left, and not a look at a screen.
const REFINE_MS = 60_000;
export function addToHistory(history, entry) {
  const last = history.at(-1);
  const refines = last && !last.moment && !entry.moment && !last.event && !entry.event && last.model === 'rules' && last.state === entry.state && entry.at - last.at < REFINE_MS;
  const kept = refines ? history.slice(0, -1) : history;
  if (refines && entry.span) entry = { ...entry, span: joinSpans(last, entry) };
  const before = kept.at(-1);
  if (before && before.state === entry.state && before.summary === entry.summary && JSON.stringify(before.report) === JSON.stringify(entry.report)) return kept;
  return [...kept, entry].slice(-HISTORY);
}

// Said where the machine no longer had what came next.

// Which screen of a recording a summary is of, without keeping what it shows.
const hashOf = (...what) => createHash('sha256').update(JSON.stringify(what)).digest('hex').slice(0, 32);
const screenOf = (rec, { command, text }) => hashOf(rec, command, text);
// And what it was told from, to know it again once the prompt is back.
const sourceOf = (rec, { text }) => hashOf(rec, sourceText(text));
// A stored summary as the page gets it.
function forPage({ at, state, summary, model, moment, rec, report, event, span }) {
  const work = workOf(cleanReport(report));
  const time = cleanSpan(span);
  return { at, state, summary: clip(summary), model, ...(rec ? { rec } : {}), ...(time ? { span: time } : {}), ...(moment ? { moment } : {}), ...(event ? { event: true } : {}), ...(work ? { report: work } : {}) };
}

// The page's history of one tab, oldest first. All of it is in the store.
export const readHistory = (uid) => readTail(RECORDINGS_DIR, uid, 1000)
  .map(forPage)
  .reduce(addToHistory, []);

// Delete recordings of shells that are gone: older than KEEP_ENDED_MS, then
// the oldest while they take more than KEEP_ENDED_BYTES. `live`: the
// recordings in use ("<uid>/<id>"). Summaries are never deleted.
export async function prune(live, { root = RECORDINGS_DIR, now = Date.now(), maxAge = KEEP_ENDED_MS, maxBytes = KEEP_ENDED_BYTES } = {}) {
  const { readdir, stat, rmdir } = fs.promises;
  const rm = (file) => fs.promises.rm(file, { force: true }).catch(() => {}); // on to the next one
  const dirs = async (dir) => (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name);
  const ended = [];
  const uids = await dirs(root);
  for (const uid of uids) {
    for (const id of await dirs(path.join(root, uid))) {
      if (!/^\d+-\d+(-\d+)?$/.test(id)) continue; // not a name we give
      const rec = `${uid}/${id}`;
      if (live.has(rec) || !REC_PATTERN.test(rec)) continue;
      const dir = path.join(root, rec);
      const casts = listCasts(dir);
      // Of a copy this stays: how far a machine's recording is summed up.
      if (!casts.length && fs.existsSync(path.join(dir, 'position.json'))) continue;
      let bytes = 0;
      let at = (await stat(dir).catch(() => null))?.mtimeMs ?? now;
      for (const { file } of casts) {
        const st = await stat(file).catch(() => null);
        if (st) (bytes += st.size), (at = Math.max(at, st.mtimeMs));
      }
      ended.push({ dir, bytes, at });
    }
  }
  let total = ended.reduce((n, e) => n + e.bytes, 0);
  let removed = 0;
  for (const e of ended.sort((a, b) => a.at - b.at)) {
    if (now - e.at <= maxAge && total <= maxBytes) continue;
    for (const { file } of listCasts(e.dir)) await rm(file);
    await rm(path.join(e.dir, 'size'));
    await rmdir(e.dir).catch(() => {}); // anything else in there is not ours
    total -= e.bytes;
    removed++;
  }
  return removed;
}

// Was a shell on this tab's machine recorded before?
function hasRemoteRecording(uid) {
  try {
    return fs.readdirSync(path.join(RECORDINGS_DIR, uid)).some((name) => REMOTE_REC.test(name));
  } catch {
    return false;
  }
}

// Is there anything to prune, now or later?
function haveRecordings() {
  try {
    return fs.readdirSync(RECORDINGS_DIR, { withFileTypes: true }).some((e) => e.isDirectory());
  } catch {
    return false;
  }
}

// What pages are told; 'change' (uid) when a tab's status changed.
export const trackerEvents = new EventEmitter().setMaxListeners(0);
const tabs = new Map(); // window uid -> see newTab
let running = null;

// The page's view of a tracked tab, or null when it is not known (yet).
export function trackStatus(uid) {
  const t = tabs.get(uid);
  if (!t) return null;
  const { state, summary, updatedAt, model, error, retryAt, history, recording, recordingStarting, recordingError, historyError, dir, command, cwd, lastOutputAt, link, machine, report, step, choice } = t;
  return { state, summary, updatedAt, model, error, retryAt, history, recording, recordingStarting, recordingError, historyError, dir, command, cwd, lastOutputAt, link, machine, report, step: step ?? null, choice: choice || null };
}

// A page made or saw a tracked tab: look at tmux now.
// A step that the page was shown, as a clip to play: { cast, notes } or
// { problem }. `asked`: { now: true } for the present one, or { rec, at } of a
// row. What it is of, and in which file, is only ever taken from here.
const REC_ID_NAME = /^\d+-\d+(-\d+)?$/;
export async function replayOf(uid, asked, { signal } = {}) {
  const t = tabs.get(uid);
  if (!t) return { problem: PROBLEMS.unknown };
  const same = (h) => h.at === asked.at && h.rec === asked.rec;
  const row = asked.now ? null : groupHistory(t.history, trackStatus(uid)).find(same) ?? t.history.find(same);
  const step = asked.now ? t.step : row;
  const span = asked.now ? step : row?.span;
  if (!span || !step.rec || !(REC_ID_NAME.test(step.rec) || REMOTE_REC.test(step.rec))) return { problem: PROBLEMS.unknown };
  return readClip(path.join(RECORDINGS_DIR, uid, step.rec), span, { remote: Boolean(t.link), live: Boolean(asked.now && t.state === 'working' && t.recording), signal });
}

export const wakeTracker = () => running?.wake();

function newTab(uid, store) {
  const history = readHistory(uid);
  // That a recording ended, or has a gap, says nothing about what runs now.
  const past = history.findLast((e) => !isGap(e));
  const last = STATES.includes(past?.state) && past.state !== 'ended' ? past : null;
  // `stored`: the last summary written, other than of a gap.
  const tail = readTail(RECORDINGS_DIR, uid, 50);
  return { uid, stored: tail.findLast((e) => !isGap(e)), historyError: store?.errorOf(uid) ?? null, state: last?.state ?? 'starting', summary: last?.summary ?? '', updatedAt: last?.at ?? null, model: last?.model ?? null, error: null, retryAt: null, history, recording: false, recordingStarting: true, recordingError: null, dir: null, command: '', cwd: '', lastOutputAt: null, link: null, machine: null, report: last?.report ?? null, recent: tail.slice(-RECENT), sig: '' };
}

const short = (s, n) => String(s ?? '').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, n);

// Follow every tracked tab. `createWatcher`: see createPaneWatcher.
export function startTracker({ createWatcher, log = () => {}, pruneEvery = PRUNE_MS, retryDelay }) {
  const followed = new Map(); // rec -> { uid, tail, scanner }
  const remotes = new Map(); // window uid of a remote tab -> see followRemote
  let lookedAt = 0;
  let watcher = null;
  let timer = null;
  let busy = false;
  let again = false;
  let closed = false;
  let ticks = 0;
  let awake = 0; // looks still to make although no tracked tab is known
  let prunedAt = 0;

  const guard = (what, fn) => {
    try {
      return fn();
    } catch (err) {
      journal('tracker.watcher.error', { what, error: errorInfo(err) });
    }
  };
  const changed = (t) => {
    const latest = t.history.at(-1);
    const sig = JSON.stringify([t.choice, t.step, t.history.map((e) => e.span?.from), t.history.length, latest?.at, latest?.summary, t.report, t.state, t.summary, t.updatedAt, t.model, t.error, t.retryAt, t.recording, t.recordingStarting, t.recordingError, t.historyError, t.dir, t.command, t.cwd, Math.floor((t.lastOutputAt ?? 0) / 5000), t.machine, t.link && { ...t.link, at: Math.floor((t.link.at ?? 0) / 5000) }]);
    if (sig === t.sig) return;
    t.sig = sig;
    trackerEvents.emit('change', t.uid);
  };

  const failing = (uid, message) => {
    journal('tracker.history', { uid, error: message });
    const t = tabs.get(uid);
    if (t) changed(Object.assign(t, { historyError: message }));
  };
  const store = new SummaryLog(RECORDINGS_DIR, failing);

  // Its name and directory, for when the tab is gone.
  function describe(t, { name, cwd, session, remote }) {
    // When its machine was last heard from, to the minute.
    const seen = remote && t.link?.at ? Math.floor(t.link.at / 60_000) * 60_000 : null;
    const described = JSON.stringify([name, cwd, session, remote?.host, seen]);
    if (described === t.described) return;
    try {
      writeTab(RECORDINGS_DIR, { id: t.uid, name, cwd, session, at: Date.now(), ...(remote ? { machine: `${remote.name}/${remote.host}`, last_contact_at: seen } : {}) });
      t.described = described;
      t.describeError = null;
    } catch (err) {
      if (err.message !== t.describeError) journal('tracker.describe.error', { uid: t.uid, error: errorInfo(err) });
      t.describeError = err.message;
    }
  }

  // A remote tab has one recording at a time, so a newer one means that the
  // shell of the one before is gone, also when its recorder never said so.
  function endBefore(t, rec) {
    const old = t.stored?.rec;
    const began = (name) => Number(name.split('-')[1]);
    if (!old || old === rec || !REMOTE_REC.test(old) || !REMOTE_REC.test(rec) || began(old) > began(rec) || endsOf(t).has(old)) return;
    const at = Math.max(t.stored.at, Math.min(began(rec) * 1000, Date.now()));
    keep(t, { at, state: 'ended', summary: 'The shell exited.', model: 'rules', rec: old });
  }
  // Recordings that are said to have ended. Each is, once.
  const endsOf = (t) => (t.ends ??= new Set(readTail(RECORDINGS_DIR, t.uid, 1000).filter((e) => e.state === 'ended').map((e) => e.rec)));

  // Into the tab's history, unless it is what the history ends with.
  // `again`: it came out the same once more, which is news of its own.
  function keep(t, entry, again = false) {
    if (remotes.has(t.uid) && entry.rec) {
      if (entry.state === 'ended' && endsOf(t).has(entry.rec)) return;
      endBefore(t, entry.rec);
      if (entry.state === 'ended') endsOf(t).add(entry.rec);
    }
    const work = (e) => JSON.stringify(workOf(e?.report));
    if (!entry.summary || (!again && ['state', 'summary', 'model', 'rec'].every((k) => entry[k] === t.stored?.[k]) && work(entry) === work(t.stored))) return;
    // An agent's screen can go back and forth between two wordings of a thing.
    if (entry.report && isRepeat(t.recent, entry)) return;
    // After a restart the screen can still show that an agent left. It is news
    // only if one was seen since that was written.
    if (entry.event && LEFT.test(entry.summary)) {
      const before = t.recent.findLastIndex((e) => e.rec === entry.rec && e.summary === entry.summary);
      if (before >= 0 && !t.recent.slice(before + 1).some((e) => e.report?.agent)) return;
    }
    t.recent = [...t.recent, entry].slice(-RECENT);
    t.stored = entry;
    store.append(t.uid, entry);
    t.history = addToHistory(t.history, forPage(entry));
  }

  // What there was of output, for the steps (steps.js).
  function stepsOf(t, rec) {
    if (t.steps?.rec !== rec) t.steps = new Steps(rec, t.history.findLast((e) => e.rec === rec && !isGap(e)) ?? null);
    return t.steps;
  }
  const skewOf = (uid) => remotes.get(uid)?.follow?.skew ?? 0;

  // Summaries without a time, from before there were any or from before dtmux
  // started again, get one from the files. Tried once for each set of them.
  async function fillSpans(t) {
    const r = remotes.get(t.uid);
    if (t.filling || (r && (!r.live || r.catching || t.link?.state !== 'live'))) return;
    const without = t.history.filter((e) => !e.span && e.rec && !isGap(e));
    const sig = JSON.stringify(without.map((e) => [e.rec, e.at]));
    if (!without.length || sig === t.filled) return;
    t.filled = sig;
    t.filling = true;
    try {
      const found = new Map();
      for (const rec of new Set(without.map((e) => e.rec))) {
        const mine = t.history.filter((e) => e.rec === rec && !isGap(e));
        const skew = skewOf(t.uid);
        const first = mine.findIndex((e) => !e.span);
        const bursts = await burstsOf(path.join(RECORDINGS_DIR, t.uid, rec), mine[Math.max(0, first - 1)].at - skew - 60_000);
        const spans = spansOf(mine, bursts, skew);
        spans.forEach((span, i) => span && !mine[i].span && found.set(`${rec} ${mine[i].at} ${mine[i].model}`, span));
      }
      if (closed || tabs.get(t.uid) !== t) return;
      t.history = t.history.map((e) => (e.span || !found.has(`${e.rec} ${e.at} ${e.model}`) ? e : { ...e, span: found.get(`${e.rec} ${e.at} ${e.model}`) }));
      const latest = t.history.findLast((e) => !isGap(e));
      if (!t.step && latest?.span && latest.state === t.state) t.step = { ...latest.span, rec: latest.rec };
      if (t.steps?.last && !t.steps.last.span) t.steps.last = t.history.findLast((e) => e.at === t.steps.last.at && e.rec === t.steps.rec) ?? t.steps.last;
      changed(t);
    } finally {
      t.filling = false;
    }
  }

  function onUpdate(key, update) {
    const t = tabs.get(followed.get(key)?.uid);
    if (!t || closed || !STATES.includes(update?.state)) return;
    const whole = short(update.summary, 4000);
    if (remotes.has(t.uid) && !remotes.get(t.uid).live) return; // of a screen that is out of sight
    const summary = clip(whole);
    const report = cleanReport(update.report);
    const at = Number.isFinite(update.updatedAt) ? update.updatedAt : Date.now();
    const model = update.model ? short(update.model, 60) : null;
    const entry = { at, state: update.state, summary: whole, model, rec: key.split('/')[1], ...(update.event ? { event: true } : {}), ...(report ? { report } : {}), ...(update.source ? { source: update.source } : {}) };
    // When the step that it ends was, by the output of the recording.
    const steps = stepsOf(t, entry.rec);
    const skew = skewOf(t.uid);
    const seen = (Number.isFinite(update.seenAt) ? update.seenAt : at) - skew;
    const span = cleanSpan(steps.peek(seen) && { ...steps.peek(seen), ...(skew ? { skew } : {}) });
    if (span) entry.span = span;
    // What came before is told first, although it is known later.
    const r = remotes.get(t.uid);
    const told = Boolean(r && !r.catching && isTold(r, entry));
    if (r?.catching) r.held = [...r.held, entry].slice(-20);
    else if (!told) keep(t, entry, Boolean(r && t.stored?.rec === entry.rec && Number.isFinite(t.stored.seen) && r.frame?.output > t.stored.seen));
    steps.resting = update.state !== 'working';
    if (r?.catching || t.stored === entry) steps.advance(seen, entry);
    else if (!['working', 'unavailable'].includes(update.state) && t.stored?.rec === entry.rec && t.stored.state === entry.state) steps.found(seen);
    const latest = t.history.at(-1);
    const known = latest?.rec === entry.rec && latest.state === entry.state && latest.summary === summary ? latest.span : span;
    t.step = known ? { ...known, rec: entry.rec } : null;
    // Only what the status line shows may have changed: the summary is as old.
    const same = t.state === update.state && t.summary === summary && t.model === model && JSON.stringify(workOf(t.report)) === JSON.stringify(workOf(report));
    t.choice = ['session', 'item'].includes(update.choice) ? update.choice : null;
    Object.assign(t, told ? current(r.told) : { state: update.state, summary, report, updatedAt: same ? (t.updatedAt ?? at) : at, model }, { error: update.error ? short(update.error, 200) : null, retryAt: update.error && Number.isFinite(update.retryAt) ? update.retryAt : null });
    changed(t);
  }

  // `told`: the summary of the last moment of the past, with its `screen`. What
  // the screen shows now can be just that, and is not told twice, also by a later
  // daemon. It can come before or after the past is told. Output since then is
  // something new, also when it looks the same. Both times are the machine's.
  const shows = (r, m) => r.rec === m.rec && r.screen === m.screen && !(r.frame?.output > m.seen);
  const isTold = (r, entry) => Boolean(r.told && shows(r, r.told) && entry.state === r.told.state);
  // It says more than a look at the same screen without it, so it stays.
  const current = ({ state, summary, at, model, report }) => ({ state, summary: clip(summary), report: report ?? null, updatedAt: at, model });

  // A tracked remote tab. `catching`: summaries of what happened before this
  // connection still to be written; until then, those of now are `held`.
  function followRemote(uid, p) {
    const r = {
      pane: p, host: p.remote.host, address: p.remote.address, connecting: p.connecting,
      rec: null, frame: null, live: false, catching: false, pending: [], queued: new Map(), held: [], told: null, screen: null, fresh: [], seen: 0, abort: new AbortController(),
    };
    const { stored } = tabs.get(uid);
    if (stored?.screen) r.told = stored;
    const t = () => (remotes.get(uid) === r && !closed ? tabs.get(uid) : null);
    const key = () => `${uid}/${r.rec}`;
    r.follow = new RemoteFollow({
      dir: path.join(RECORDINGS_DIR, uid),
      delay: retryDelay,
      target() {
        const remote = currentRemotes()[p.remote.name];
        if (!canTrack(remote)) throw new Error(`Tabs of "${p.remote.name}" cannot be tracked with its settings in ~/.dtmux.yaml.`);
        return { remote, host: r.host, address: r.address };
      },
      // Summaries say which moment they are of, so none is told twice even when
      // the position was not written any more.
      known: (rec) => Math.max(0, ...readTail(RECORDINGS_DIR, uid, 1000).filter((e) => e.rec === rec && Number.isSafeInteger(e.moment)).map((e) => e.moment)),
      onLink(link) {
        const tab = t();
        if (!tab) return;
        const was = r.live;
        if (link.state === 'connecting' || link.state === 'offline') {
          r.live = false;
          r.fresh = [];
        }
        if (link.state === 'connecting' && tab.link?.state === 'offline') link = { ...tab.link, retryAt: null };
        tab.link = link;
        if (was !== r.live) tick(true); // no longer watched
        showRemote(tab, r);
        sayLink(tab, r.pane, r);
        changed(tab);
      },
      onNow(rec, frame) {
        const tab = t();
        if (!tab) return;
        if (rec !== r.rec) {
          followed.delete(key());
          Object.assign(r, { rec, frame: null });
          if (rec) followed.set(key(), { uid, remote: true, scanner: new AlertScanner() });
          if (rec && !r.catching) endBefore(tab, rec); // else once the past is told
        }
        r.frame = { ...(r.frame ?? {}), ...frame };
        r.screen = rec && typeof r.frame.text === 'string' ? screenOf(rec, r.frame) : null;
        if (!r.catching && r.told && !shows(r, r.told)) r.told = null;
        const first = !r.live;
        r.live = true;
        if (frame.outputAt) tab.lastOutputAt = frame.outputAt;
        showRemote(tab, r);
        sayLink(tab, r.pane, r);
        changed(tab);
        if (first || frame.dead) tick(true);
        else if (rec && watcher) guard('activity', () => watcher.activity(key(), { at: Date.now(), bytes: 0, events: [] }));
      },
      onTimes(rec, times, rough) {
        const tab = t();
        if (tab && rec === r.rec) stepsOf(tab, rec).output(times, rough);
      },
      onOutput(rec, output) {
        const f = followed.get(`${uid}/${rec}`);
        if (!t() || !f || !output) return;
        const events = f.scanner.feed(output);
        if (watcher) guard('activity', () => watcher.activity(`${uid}/${rec}`, { at: Date.now(), bytes: Buffer.byteLength(output), events }));
      },
      // Watched as it happens, but done only once a summary had its chance: if
      // the connection breaks before that, it comes again as something past.
      onMoment(rec, moment) {
        r.fresh = [...r.fresh, { rec, seq: moment.seq, at: Date.now() }].slice(-MAX_FRESH); // a later one stands for those before
      },
      // Until they are done they come again with every connection: only the new
      // ones are added, to what still waits for its turn.
      onCatchUp(rec, { moments, lost }) {
        const queued = r.queued.get(rec) ?? 0;
        const more = moments.filter((m) => m.seq > queued);
        if (!more.length && (!lost || moments.length)) return; // told already, with what was lost before them
        if (more.length) r.queued.set(rec, more.at(-1).seq);
        const waits = r.pending.find((b) => b.rec === rec);
        if (waits) Object.assign(waits, { moments: [...waits.moments, ...more].slice(-MAX_WAITING), lost: waits.lost || lost });
        else r.pending = [...r.pending, { rec, moments: more, lost }].slice(-MAX_BATCHES);
        if (r.catching) return;
        r.catching = true;
        void tellPast(uid, r);
      },
    });
    return r;
  }

  // Moments seen live, up to `before`, are in the summaries now.
  async function settle(r, uid, before) {
    if (r.catching || !r.fresh.some((m) => m.at <= before)) return;
    const done = r.fresh.filter((m) => m.at <= before);
    r.fresh = r.fresh.filter((m) => m.at > before);
    await store.flush();
    if (closed || remotes.get(uid) !== r || store.errorOf(uid)) return;
    for (const { rec, seq } of done) r.follow.done(rec, seq);
  }

  // One batch after another, then what is on the screen now.
  async function tellPast(uid, r) {
    let { told } = r;
    while (r.pending.length && !r.abort.signal.aborted && !closed) {
      const { rec, moments, lost } = r.pending.shift();
      try {
        const last = await catchUp(uid, r, rec, moments, lost);
        if (moments.length) told = last;
      } catch (err) {
        journal('tracker.catch-up.error', { error: errorInfo(err) });
      }
    }
    r.catching = false;
    const t = remotes.get(uid) === r && !closed ? tabs.get(uid) : null;
    if (!t) return;
    sayLink(t, r.pane, r);
    r.told = told && r.live && !shows(r, told) ? null : told;
    for (const entry of r.held.splice(0)) {
      if (isTold(r, entry)) Object.assign(t, current(r.told));
      else keep(t, entry);
    }
    if (r.rec) endBefore(t, r.rec);
    changed(t);
  }

  // Returns the summary of the last moment, if it got one.
  async function catchUp(uid, r, rec, moments, lost) {
    const { signal } = r.abort;
    const tab = () => (signal.aborted || closed ? null : tabs.get(uid));
    const end = moments.at(-1);
    let last = null;
    const put = (e) => {
      const t = tab();
      // In the order it happened, also where clocks disagree.
      const entry = { at: Math.max(e.at, t?.stored?.at ?? 0), state: e.state, summary: short(e.summary, 4000), model: e.model, rec, ...(cleanReport(e.report) ? { report: cleanReport(e.report) } : {}), ...(e.seq ? { moment: e.seq } : {}), ...(end && e.seq === end.seq ? { screen: screenOf(rec, end), seen: end.seen } : {}) };
      if (entry.screen) last = entry;
      if (t) keep(t, entry);
      if (t) changed(t);
    };
    // Seen live and written, but the connection or dtmux went before that was
    // settled, so these moments come again. A moment is noted a little after
    // its screen came to rest. What is newer than the summary is new work, and so
    // is what the same words were not told from. Work that goes on is one thing.
    await store.flush();
    if (!tab()) return null;
    const live = readTail(RECORDINGS_DIR, uid, 1000).filter((e) => e.rec === rec && !e.moment && !isGap(e));
    const sources = new Map(moments.map((m) => [m.seq, sourceOf(rec, m)]));
    const skip = (entry) => live.some((e) => {
      if (e.at < entry.at - NOTED_MS || e.state !== entry.state) return false;
      // The same screen, in whatever words it was told then.
      if (e.source && e.state !== 'working') return e.source === sources.get(entry.seq);
      return [entry.summary, entry.sample.rules.summary].includes(e.summary);
    });
    const before = tab().stored;
    if (lost) put({ at: moments[0]?.at ?? Date.now(), state: 'unavailable', summary: GAP, model: 'rules' });
    // What was so before the gap and still is, is not news after it.
    if (lost && before?.rec === rec && tab()) tabs.get(uid).stored = { ...before, at: tabs.get(uid).stored.at };
    if (!moments.length) return null;
    journal('tracker.catch-up', { uid, rec, moments: moments.length, lost });
    if (watcher?.summarizePast) await watcher.summarizePast(moments, put, { signal, skip });
    if (!tab()) return null;
    await store.flush();
    if (tab() && !store.errorOf(uid)) r.follow.done(rec, end.seq);
    return last;
  }

  function showRemote(t, r) {
    const f = r.frame;
    const ended = Boolean(f?.gone && r.rec);
    // Its shell may be about to start, or wait in the tab to be asked for.
    if (r.live && !r.rec) r.seen ||= Date.now();
    else r.seen = 0;
    const missing = r.rec ? !f?.recording && !f?.dead : Date.now() - r.seen > START_REMOTE_MS;
    const recordingError = r.live && !ended ? (f?.error ?? (missing ? 'the recorder is not running on the machine' : null)) : null;
    Object.assign(t, {
      recording: Boolean(r.live && f?.recording && !recordingError),
      recordingStarting: !r.rec && !recordingError,
      recordingError,
      dir: r.rec ? path.join(RECORDINGS_DIR, t.uid, r.rec) : t.dir,
      command: f?.command ?? t.command,
      cwd: f?.cwd ?? t.cwd,
    });
  }

  // How far the tab is, for the page, and in tmux for other programs.
  const links = makeLinkWriter((id, value, signal) => new Promise((resolve, reject) =>
    execFile(TMUX_BIN, tmuxArgs('set-option', '-w', '-t', id, LINK_OPTION, value), { timeout: 5000, signal }, (err) => (err ? reject(err) : resolve()))));
  function sayLink(t, p, r) {
    const f = r?.frame;
    const shell = { rec: r?.live && !f?.gone ? r.rec : null, gone: Boolean(r?.live && r.rec && (f?.gone || f?.dead)), problem: Boolean(r?.live && t.recordingError), catching: Boolean(r?.catching) };
    const link = r ? (t.link?.state ?? 'connecting') : 'connecting';
    t.machine = lifecycle({ dead: p.dead, ended: p.remote.ended, stage: p.stage, connecting: p.connecting, address: p.remote.address }, link, shell);
    if (!p.remote.address) return;
    links.say(p.windowId, t.uid, linkValue({ link, name: p.remote.name, host: p.remote.host, address: p.remote.address, shell }));
  }

  function dropRemote(uid) {
    const r = remotes.get(uid);
    if (!r) return;
    remotes.delete(uid);
    followed.delete(`${uid}/${r.rec}`);
    r.abort.abort();
    r.follow.close();
  }

  // Look after a remote tab: the pane to watch, or null while there is none.
  function lookAtRemote(p) {
    const { uid } = p;
    if (!tabs.has(uid)) tabs.set(uid, newTab(uid, store));
    const t = tabs.get(uid);
    let r = remotes.get(uid);
    // Another machine took its place, or it has another address now.
    if (r && (r.host !== p.remote.host || (p.remote.address && r.address !== p.remote.address))) {
      dropRemote(uid);
      Object.assign(t, { choice: null, state: 'starting', summary: '', report: null, dir: null, link: null });
      r = null;
    }
    t.link ??= { state: 'connecting', at: null, error: null, retryAt: null };
    // There is nothing to follow before the tab itself has been in, once.
    if (!r && p.remote.address && !p.dead && (!p.connecting || hasRemoteRecording(uid))) {
      remotes.set(uid, (r = followRemote(uid, p)));
      r.follow.start();
    }
    if (r) {
      if (r.connecting && !p.connecting) r.follow.retry(); // the tab got through
      r.connecting = p.connecting;
      r.pane = p;
    }
    if (r?.live) showRemote(t, r);
    sayLink(t, p, r);
    describe(t, { name: p.name, session: p.session, cwd: r?.frame?.cwd ?? t.cwd, remote: p.remote });
    if (!r?.live || !r.rec) return null;
    const { frame: f, rec } = r;
    const dir = path.join(RECORDINGS_DIR, uid, rec);
    const dead = Boolean(f.dead || f.gone);
    return {
      key: `${uid}/${rec}`, windowId: p.windowId, paneId: p.paneId, active: p.active,
      command: f.command ?? '', title: f.title ?? '', cwd: f.cwd ?? '', cols: f.cols, rows: f.rows, dead,
      recordingDir: dir,
      remote: true,
      async capture() {
        if (!r.live || typeof r.frame.text !== 'string') throw new Error('No screen yet');
        return { ...r.frame, source: sourceOf(rec, r.frame) };
      },
      readRecent: (opts) => readRecent(dir, opts),
    };
  }

  async function look() {
    // After a sleep, connections are gone and waiting makes no sense.
    const slept = lookedAt && Date.now() - lookedAt > 15_000;
    lookedAt = Date.now();
    if (slept) for (const r of remotes.values()) r.follow.retry();
    for (const [uid, r] of remotes) void settle(r, uid, lookedAt - SETTLE_MS);
    let list;
    try {
      list = parseTracked(await tmux('list-panes', '-a', '-F', LIST_FORMAT));
    } catch (err) {
      if (!/no server running|error connecting/i.test(err.message)) {
        journal('tracker.list.error', { error: err.message });
        return; // a hiccup: keep following what we follow
      }
      list = [];
    }
    if (closed) return;
    links.only(new Set(list.map((p) => p.windowId)));
    const seen = new Set();
    const shown = new Set();
    const panes = [];
    for (const p of list) {
      if (p.tracked && p.uid) shown.add(p.uid);
      if (p.tracked && p.uid && p.remote) {
        if (seen.has(p.uid)) continue;
        seen.add(p.uid);
        const pane = lookAtRemote(p);
        if (pane) panes.push(pane);
        continue;
      }
      if (!REC_PATTERN.test(p.rec)) continue;
      const uid = p.rec.split('/')[0];
      // Moved out of its tab (break-pane): no longer that tab's stream.
      if (!p.tracked || p.uid !== uid || seen.has(uid)) {
        await tmux('pipe-pane', '-t', p.paneId, ';', 'set-option', '-pu', '-t', p.paneId, REC_OPTION).catch(() => {});
        continue;
      }
      seen.add(uid);
      const dir = path.join(RECORDINGS_DIR, p.rec);
      if (!p.piped && !p.dead) {
        journal('tracker.recorder.restart', { rec: p.rec, paneId: p.paneId });
        prepare();
        try {
          await tmux(...pipeArgs(['-t', p.paneId]));
        } catch (err) {
          p.recError ||= `Could not start the recorder: ${err.message}`;
          journal('tracker.recorder.error', { rec: p.rec, error: err.message });
        }
      }
      // Recording means a file is there and the recorder has no complaint.
      if (!followed.has(p.rec)) {
        followed.set(p.rec, { uid, tail: new CastTail(dir), scanner: new AlertScanner(), since: Date.now() });
        journal('tracker.follow', { rec: p.rec, paneId: p.paneId });
      }
      if (!tabs.has(uid)) tabs.set(uid, newTab(uid, store));
      const written = listCasts(dir).length > 0;
      const late = !written && Date.now() - followed.get(p.rec).since > START_MS;
      const recordingError = p.recError || (late && !p.dead ? 'the recorder did not start' : null);
      const recording = !p.dead && !recordingError && written;
      const recordingStarting = !p.dead && !recordingError && !written;
      Object.assign(tabs.get(uid), { recording, recordingStarting, recordingError, dir, command: p.command, cwd: p.cwd });
      describe(tabs.get(uid), p);
      panes.push({
        key: p.rec,
        windowId: p.windowId,
        paneId: p.paneId,
        command: p.command,
        title: p.title,
        cwd: p.cwd,
        cols: p.cols,
        rows: p.rows,
        active: p.active,
        dead: p.dead,
        recordingDir: dir,
        // The output that made a screen is read right after the screen was looked
        // at, so that a step ends with its own output and not with that of the one
        // before. The recorder can be a moment behind the screen: a screen that
        // changed with nothing written is waited for, briefly. It counts as seen
        // once that is known.
        capture: async (opts) => {
          const frame = await capture(p.paneId, opts);
          const f = followed.get(p.rec);
          if (!f?.tail) return frame;
          const read = () => readOutput(p.rec, f).catch(() => 0);
          let bytes = await read();
          const changed = f.shown !== undefined && f.shown !== frame.text;
          for (let tries = 0; !bytes && changed && tries < WRITTEN_TRIES && !closed; tries++) {
            await new Promise((r) => setTimeout(r, WRITTEN_WAIT_MS));
            bytes = await read();
          }
          f.shown = frame.text;
          return { ...frame, at: Date.now() };
        },
        readRecent: (opts) => readRecent(dir, opts),
      });
    }
    const keys = new Set(panes.map((p) => p.key));
    for (const [key, f] of followed) if (!keys.has(key) && !f.remote) followed.delete(key);
    for (const uid of remotes.keys()) if (!shown.has(uid)) dropRemote(uid);
    // The recorded shell closed while its tab lives on in another pane.
    for (const uid of shown) {
      if (seen.has(uid)) continue;
      if (!tabs.has(uid)) tabs.set(uid, newTab(uid, store));
      Object.assign(tabs.get(uid), { recording: false, recordingStarting: false, recordingError: null, step: null, choice: null, state: 'ended', summary: 'The shell exited.', report: null, error: null, retryAt: null });
    }
    for (const uid of [...tabs.keys()]) if (!shown.has(uid)) tabs.delete(uid);
    // First thing once a tab is there; not started for nobody.
    if ((panes.length || remotes.size) && !watcher && createWatcher) watcher = guard('create', () => createWatcher({ onUpdate, log, journal, now: Date.now })) ?? null;
    if (watcher) guard('sync', () => watcher.sync(panes));
    void store.flush(); // what could not be written before
    for (const uid of shown) {
      changed(tabs.get(uid));
      void fillSpans(tabs.get(uid)).catch((err) => journal('tracker.steps.error', { error: errorInfo(err) }));
    }
    if (Date.now() - prunedAt >= pruneEvery) {
      prunedAt = Date.now();
      const removed = await prune(new Set([...keys, ...[...remotes].map(([uid, r]) => `${uid}/${r.rec}`)]));
      if (removed) journal('tracker.prune', { removed });
    }
  }

  // What was written to a local recording since it was last read: how many bytes.
  // One at a time for each, as it is also read when its screen is looked at.
  function readOutput(key, f) {
    const read = async () => {
      let got;
      try {
        got = await f.tail.read();
      } catch {
        return 0; // rotated away between listing and reading
      }
      if (closed || !got.bytes || followed.get(key) !== f) return 0;
      const at = Date.now();
      const t = tabs.get(f.uid);
      if (t) {
        t.lastOutputAt = at;
        stepsOf(t, key.split('/')[1]).output(got.times, got.rough);
        changed(t);
      }
      if (watcher) guard('activity', () => watcher.activity(key, { at, bytes: got.bytes, events: f.scanner.feed(got.data) }));
      return got.bytes;
    };
    f.reading = (f.reading ?? Promise.resolve()).then(read, read);
    return f.reading;
  }
  async function follow() {
    for (const [key, f] of [...followed]) if (!f.remote) await readOutput(key, f); // a remote one comes by itself
  }

  async function tick(force) {
    clearTimeout(timer);
    if (closed) return;
    if (busy) {
      again ||= force;
      return;
    }
    busy = true;
    try {
      if (force || ticks++ % LIST_EVERY === 0) await look();
      await follow();
    } catch (err) {
      journal('tracker.tick.error', { error: errorInfo(err) });
    }
    busy = false;
    if (closed) return;
    if (again) {
      again = false;
      return tick(true);
    }
    // With no tracked tab there is nothing to poll: wake() starts it again.
    // Recordings left behind still get their hourly pruning.
    // A fresh one is looked at often, until its recording is under way.
    if (awake > 0) awake--;
    const starting = [...tabs.values()].some((t) => t.recordingStarting && !t.link) || (!tabs.size && awake > 0);
    if (tabs.size || awake > 0 || store.busy) timer = setTimeout(tick, starting ? STARTING_TICK_MS : TICK_MS, starting).unref();
    else if (haveRecordings()) timer = setTimeout(tick, pruneEvery, true).unref();
  }

  const me = {
    wake() {
      awake = WAKE_TICKS;
      void tick(true);
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      for (const uid of [...remotes.keys()]) dropRemote(uid);
      if (running === me) running = null;
      tabs.clear();
      followed.clear();
      // The recorders go on by themselves.
      const ends = [links.close(), store.flush(), watcher && Promise.resolve(guard('close', () => watcher.close())).catch(() => {})];
      await Promise.race([Promise.all(ends), new Promise((r) => setTimeout(r, 2000).unref())]);
    },
  };
  running = me;
  me.wake();
  return me;
}
