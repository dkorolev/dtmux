// Tracked local tabs: a tab whose shell is recorded from its first byte, and
// summed up while it runs.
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
import { EventEmitter } from 'node:events';
import { RECORDINGS_DIR } from './paths.js';
import { SummaryLog, readTail } from './summary-store.js';
import { TMUX_BIN, TMUX_SOCKET, tmuxArgs, quote } from './tmux-control.js';
import { recorderExec } from './locate.js';
import { CastTail, readRecent, listCasts } from './cast-reader.js';
import { REC_PATTERN, REC_ERROR_OPTION } from './cast-recorder.js';
import { AlertScanner } from './pane-alerts.js';
import { ID_OPTION } from './saved-windows.js';
import { journal, errorInfo } from './debug-journal.js';

const TRACK_OPTION = '@dtmux_tracked';
export const TRACK_FORMAT = `#{${TRACK_OPTION}}`;
const REC_OPTION = '@dtmux_rec';
const REC_FORMAT = `#{${REC_OPTION}}`;

// 'ended' is a recorded shell that closed. Until then a tab is never done,
// whatever finished in it.
export const STATES = ['starting', 'working', 'waiting', 'idle', 'error', 'logged-out', 'unavailable', 'ended'];
const TICK_MS = 1000;
const LIST_EVERY = 2; // ticks between looks at tmux
const STARTING_TICK_MS = 150; // while a recorder is starting
const START_MS = 10_000; // a recorder with no file by then has failed
const WAKE_TICKS = 5; // looks after a wake, should the tab not be listed yet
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
    const [paneId, windowId, tracked, rec, uid, pipe, recError, cols, rows, active, dead, command, cwd, ...title] = line.split('\t');
    if (tracked !== '1' && !rec) continue;
    panes.set(paneId, {
      paneId, windowId, uid, rec, command, cwd,
      tracked: tracked === '1',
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
  const out = await tmux('display', '-p', '-t', paneId, format, ';', 'capture-pane', '-p', '-S', String(-back), '-t', paneId);
  const nl = out.indexOf('\n');
  const [command, cols, rows, alternate, ...title] = out.slice(0, nl).split('\t');
  const text = out.slice(nl + 1).trimEnd();
  return { text: text.slice(-MAX_CAPTURE), command, title: title.join('\t'), cols: Number(cols), rows: Number(rows), alternate: alternate === '1', at: Date.now() };
}

// The rules answer at once, count along ("3/14"), and the model words the same
// moment better a little later. So whatever follows what the rules said, in
// the same state and soon, takes its place. What a model said stays, once.
const REFINE_MS = 60_000;
export function addToHistory(history, entry) {
  const last = history.at(-1);
  const refines = last && last.model === 'rules' && last.state === entry.state && entry.at - last.at < REFINE_MS;
  const kept = refines ? history.slice(0, -1) : history;
  const before = kept.at(-1);
  if (before && before.state === entry.state && before.summary === entry.summary) return kept;
  return [...kept, entry].slice(-HISTORY);
}

// The page's history of one tab, oldest first. All of it is in the store.
export const readHistory = (uid) => readTail(RECORDINGS_DIR, uid, 1000)
  .map(({ at, state, summary, model }) => ({ at, state, summary: summary.slice(0, 240), model }))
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
      let bytes = 0;
      let at = (await stat(dir).catch(() => null))?.mtimeMs ?? now;
      for (const { file } of listCasts(dir)) {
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
  const { state, summary, updatedAt, model, error, retryAt, history, recording, recordingStarting, recordingError, historyError, dir, command, cwd, lastOutputAt } = t;
  return { state, summary, updatedAt, model, error, retryAt, history, recording, recordingStarting, recordingError, historyError, dir, command, cwd, lastOutputAt };
}

// A page made or saw a tracked tab: look at tmux now.
export const wakeTracker = () => running?.wake();

function newTab(uid, store) {
  const history = readHistory(uid);
  // That a recording ended says nothing about what runs now.
  const past = history.at(-1);
  const last = STATES.includes(past?.state) && past.state !== 'ended' ? past : null;
  // `stored`: the last summary written.
  return { uid, stored: readTail(RECORDINGS_DIR, uid, 1)[0], historyError: store?.errorOf(uid) ?? null, state: last?.state ?? 'starting', summary: last?.summary ?? '', updatedAt: last?.at ?? null, model: last?.model ?? null, error: null, retryAt: null, history, recording: false, recordingStarting: true, recordingError: null, dir: null, command: '', cwd: '', lastOutputAt: null, sig: '' };
}

const short = (s, n) => String(s ?? '').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, n);

// Follow every tracked tab. `createWatcher`: see createPaneWatcher.
export function startTracker({ createWatcher, log = () => {}, pruneEvery = PRUNE_MS }) {
  const followed = new Map(); // rec -> { uid, tail, scanner }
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
    const sig = JSON.stringify([t.state, t.summary, t.updatedAt, t.model, t.error, t.retryAt, t.recording, t.recordingStarting, t.recordingError, t.historyError, t.dir, t.command, t.cwd, Math.floor((t.lastOutputAt ?? 0) / 5000)]);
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

  function onUpdate(key, update) {
    const t = tabs.get(followed.get(key)?.uid);
    if (!t || closed || !STATES.includes(update?.state)) return;
    const whole = short(update.summary, 4000);
    const summary = whole.slice(0, 240);
    const at = Number.isFinite(update.updatedAt) ? update.updatedAt : Date.now();
    const model = update.model ? short(update.model, 60) : null;
    const entry = { at, state: update.state, summary: whole, model, rec: key.split('/')[1] };
    if (whole && ['state', 'summary', 'model', 'rec'].some((k) => entry[k] !== t.stored?.[k])) {
      t.stored = entry;
      store.append(t.uid, entry);
      t.history = addToHistory(t.history, { at, state: update.state, summary, model });
    }
    Object.assign(t, { state: update.state, summary, updatedAt: at, model, error: update.error ? short(update.error, 200) : null, retryAt: update.error && Number.isFinite(update.retryAt) ? update.retryAt : null });
    changed(t);
  }

  async function look() {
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
    const seen = new Set();
    const shown = new Set();
    const panes = [];
    for (const p of list) {
      if (p.tracked && p.uid) shown.add(p.uid);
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
        capture: (opts) => capture(p.paneId, opts),
        readRecent: (opts) => readRecent(dir, opts),
      });
    }
    const keys = new Set(panes.map((p) => p.key));
    for (const key of followed.keys()) if (!keys.has(key)) followed.delete(key);
    // The recorded shell closed while its tab lives on in another pane.
    for (const uid of shown) {
      if (seen.has(uid)) continue;
      if (!tabs.has(uid)) tabs.set(uid, newTab(uid, store));
      Object.assign(tabs.get(uid), { recording: false, recordingStarting: false, recordingError: null, state: 'ended', summary: 'The shell exited.', error: null, retryAt: null });
    }
    for (const uid of [...tabs.keys()]) if (!shown.has(uid)) tabs.delete(uid);
    // First thing once a tab is there; not started for nobody.
    if (panes.length && !watcher && createWatcher) watcher = guard('create', () => createWatcher({ onUpdate, log, journal, now: Date.now })) ?? null;
    if (watcher) guard('sync', () => watcher.sync(panes));
    void store.flush(); // what could not be written before
    for (const uid of shown) changed(tabs.get(uid));
    if (Date.now() - prunedAt >= pruneEvery) {
      prunedAt = Date.now();
      const removed = await prune(new Set(keys));
      if (removed) journal('tracker.prune', { removed });
    }
  }

  async function follow() {
    for (const [key, f] of [...followed]) {
      let got;
      try {
        got = await f.tail.read();
      } catch {
        continue; // rotated away between listing and reading
      }
      if (closed || !got.bytes || !followed.has(key)) continue;
      const at = Date.now();
      const t = tabs.get(f.uid);
      if (t) {
        t.lastOutputAt = at;
        changed(t);
      }
      if (watcher) guard('activity', () => watcher.activity(key, { at, bytes: got.bytes, events: f.scanner.feed(got.data) }));
    }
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
    const starting = [...tabs.values()].some((t) => t.recordingStarting) || (!tabs.size && awake > 0);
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
      if (running === me) running = null;
      tabs.clear();
      followed.clear();
      // The recorders go on by themselves.
      const ends = [store.flush(), watcher && Promise.resolve(guard('close', () => watcher.close())).catch(() => {})];
      await Promise.race([Promise.all(ends), new Promise((r) => setTimeout(r, 2000).unref())]);
    },
  };
  running = me;
  me.wake();
  return me;
}
