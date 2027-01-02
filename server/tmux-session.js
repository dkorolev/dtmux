// Bridges one browser connection to a tmux session in control mode.
//
// Each tmux pane becomes its own xterm.js terminal in the browser, so the
// browser holds the real scrollback and scrolling never round-trips to tmux.
// Messages to the browser, all JSON:
//   hello  { session, prefix, commit, build, remotes }  once attached; `build`
//                                         fingerprints the page's files, see app.js;
//                                         `remotes`: [{ name, label, color, plan, ttlSeconds }]
//   tab-switch { id, stage, … }  progress for a traced select-window
//   state  { windows, panes }             after any structural change; each
//                                         window carries its long id as `uid`, and
//                                         `remote` { name, host, address, upSince, ended } when on
//                                         a remote machine (ended: its session ended, the tab waits)
//                                         `alert` { kind, at, text } while the tab glows (see noteAlerts)
//   alert  { p, kind, text }              that pane's command ended (done | failed) or its
//                                         program sent a notification (notify): for the desktop
//   init   { p, d }                       a pane's history and modes, base64
//   out    { p, d }                       pane output, base64
//   paste-path { p, path } | { p, error } where a pasted image was saved
//   exit   { reason, sessionGone }        tmux detached or the session ended
//   prompt { id, kind, prompts, inputs, single, numeric, confirmKey, enterConfirms }
//                                         a binding wants an answer (see tmux-bindings.js)
//   notice { text, kind?, p? }            tmux messages, command output, things we undid;
//                                         with `p`, about that pane's tab (shown on it)
//   journal { p, agent, command, dir, branch, commit, dirty }
//                                         a resume command showed up on a pane
//   saved  { windows: [{ id, name, dir, branch, agent, remote }], order? }
//                                         windows saved when dtmux last stopped
//   step-replay { q, cast, notes } or { q, problem }
//                                         a step to play (step-replay.js)
//   models { status }                     the local models and a download of them
//                                         (modelsStatus in local-models.js)
//   tracking { w, status }                a tracked tab's state, summary and history
//                                         (trackStatus in tracker.js)
//   tab-control { id, ticket, program, agent, input, model } or { id, sent }
//                                         or { id, ticket, program, agent, model, plan } for keys, then
//                                            { id, ran, outcome, closed, again, now, list }
//                                         or { id, error, code?, asked? | pasted? | pressed? }
//   tab-control-model { id, model }       the terminal is fine, and the model is asked
//   taken  {}                             a newer page took this session; this
//                                         socket closes (code 4001) right after
//   idle   { session, build, remotes }    the session does not exist but saved
//                                         windows do: nothing is started until
//                                         the page sends resume or new-session
// Messages from the browser:
//   in     { p, d, bin? }   bytes for a pane (xterm.js onData / onBinary)
//   paste-image { p, data }  a screenshot, base64; answered with paste-path
//   size   { cols, rows }   the browser's grid size for the whole session
//   keys   { keys }         tmux key names routed through tmux key bindings
//   answer { id, values }   the reply to a prompt; values null when cancelled
//   select-window { w, trace?: { id, verbose } }, select-pane { p }, new-window, open { url }
//   alert-seen { w }       the tab's glow was seen: clear it
//   new-tracked            a new tracked local tab: recorded from its first byte (tracker.js)
//   tab-control            preview { id, w, uid, instruction }, send { id, ticket, input }, press { id, ticket }, cancel { id }
//   new-watch { target }  watch an existing tmux session over SSH
//   new-remote { name, tracked? }  a new tab on a new VM of that remote (see remotes.js),
//                          tracked where that is possible (canTrack in remote-config.js)
//   resize-pane { p, axis, size }  drag a border; axis "x" (width) or "y" (height)
//   resume { id }          reopen a saved window: same name, same directory
//   tab-order { order }    persist the toolbar order (live and saved window IDs)
//   reorder { ws }         put tmux's windows in this order (window ids, a tab drag)
//   info { w }             what the tab's tooltip shows, answered with
//                          info { w, panes: [{ id, active, dir, openSecs, running }], upSince }
//                          (upSince: unix seconds a remote tab's VM has been up)
//   disconnect { w }       save a window for later and close it: it turns dotted
//   close { w }            close a window for good, no dotted tab (works on a stuck one);
//                          a remote tab's machine is deleted with it
//   forget { id }          drop a saved window for good; a remote one's machine too
//   delete-remote { w } | { id }  the same as close / forget (older pages)
//   new-session            while idle: start the session empty
//   stop                   stop the whole daemon
//   restart                stop the daemon and start it again: windows saved, tmux ended
//   soft-restart           start the daemon again, leaving tmux and its shells running
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { TmuxControl, TMUX_BIN, quote, readArgs, tmuxArgs } from './tmux-control.js';
import { trackKitty, recordKittyCommand, kittyRestoreSequence, forgetPane } from './kitty-tracker.js';
import { openExternal } from './open-external.js';
import { parseBinding, fillTemplate } from './tmux-bindings.js';
import { findResumeHint } from './resume-hint.js';
import { windowInfo } from './pane-info.js';
import { makeTabControl } from './tab-control.js';
import { closeAgents } from './agent-close.js';
import { recordBranches, restoreBranch } from './git-branch.js';
import { savedFor, allSaved, takeSaved, addSaved, renameSaved, savedEvents, newWindowId, ID_OPTION, tabOrderFor, saveTabOrder } from './saved-windows.js';
import { issueDeleteCode, takeDeleteCode } from './delete-codes.js';
import { newTitle, REMOTE_OPTION, REMOTE_UP_OPTION, REMOTE_FORMAT, REMOTE_SUBSCRIPTION, parseRemote, remoteValue, currentRemotes, newHost, remoteCommand } from './remotes.js';
import { canTrack, pageRemotes } from './remote-config.js';
import { WATCH_FORMAT, WATCH_OPTION, parseWatch, parseWatchInput, watchCommand, watchInputProblem, watchTarget, watchValue } from './tmux-watch.js';
import { SPLIT_HOOK, remoteAction, actionKeys } from './remote-keys.js';
import { VIEW_FORMAT, VIEW_SUBSCRIPTION, parseView, viewCommand } from './tab-view.js';
import { TRACK_FORMAT, TRACK_OPTION, replayOf, trackArgs, trackCommands, trackStatus, trackerEvents, wakeTracker } from './tracker.js';
import { listPanes, agentsByPane, panesOf, trackedOf, windowAgent } from './window-panes.js';
import { events as containerEvents, containerStatus, ensureImage } from './gh-check.js';
import { events as modelEvents, installModels, modelsStatus } from './local-models.js';
import { hostStatus, cleanCheck, machineStatus, instrument, uninstrument } from './gh-remote.js';
import { readConnectors, readInstructions, saveConnectors, saveInstructions } from './settings.js';
import { kindOf, deleteMachine, forgetMachine } from './remote-kinds.js';
import { savePastedImage, uploadPaste, pasteDir } from './paste-image.js';
import { AlertScanner } from './pane-alerts.js';
import { journal, errorInfo } from './debug-journal.js';

const HISTORY_LINES = 10000; // keep in sync with the browser's scrollback
// A tab's glow (see pane-alerts.js): "<kind>|<unix secs>|<text, URI-encoded>",
// kind one of done, failed, notify, bell. A window option, so it outlives a
// reload of the page and a soft restart; the page clears it once seen.
export const ALERT_OPTION = '@dtmux_alert';
// A command that ran at least this long makes its tab glow when it ends.
export const LONG_JOB_SECS = 10;
const SEND_CHUNK = 256; // bytes per send-keys command

const WINDOW_FORMAT = [
  '#{window_id}',
  '#{window_index}',
  '#{window_active}',
  '#{window_visible_layout}',
  `#{${ID_OPTION}}`,
  REMOTE_FORMAT,
  WATCH_FORMAT,
  TRACK_FORMAT,
  VIEW_FORMAT,
  `#{${ALERT_OPTION}}`,
  '#{window_name}',
].join('\t');
const PANE_FORMAT = [
  '#{pane_id}',
  '#{window_id}',
  '#{pane_active}',
  '#{pane_width}',
  '#{pane_height}',
  '#{history_size}',
  '#{pane_current_command}',
].join('\t');
const MODE_FORMAT = [
  '#{alternate_on}',
  '#{cursor_x}',
  '#{cursor_y}',
  '#{cursor_flag}',
  '#{keypad_cursor_flag}',
  '#{mouse_standard_flag}',
  '#{mouse_button_flag}',
  '#{mouse_any_flag}',
  '#{mouse_sgr_flag}',
  '#{bracket_paste_flag}',
  '#{pane_current_command}',
].join('\t');

// Notifications after which the window / pane picture may have changed.
const STRUCTURAL = new Set([
  'layout-change',
  'window-add',
  'window-close',
  'unlinked-window-close',
  'window-renamed',
  'session-window-changed',
  'window-pane-changed',
  'session-changed',
  'pane-mode-changed',
]);

// Notifications logged to the debug journal (low-volume structural/error events).
const LOGGED_NOTIFICATIONS = new Set([
  'window-add',
  'window-close',
  'unlinked-window-close',
  'session-window-changed',
  'session-changed',
  'pane-mode-changed',
  'message',
  'config-error',
]);

// Pane modes draw only on tmux's own screen, which control mode never shows.
// A pane left in one swallows typing invisibly, so they are cancelled.
const MODE_NOTICES = {
  'copy-mode': 'tmux copy mode is not shown here: scroll with the wheel and select with the mouse.',
  'view-mode': 'tmux view mode is not shown here.',
  'tree-mode': 'tmux choose-tree is not shown here: use the tabs to switch windows.',
  'clock-mode': 'tmux clock mode is not shown here.',
};
// Keys sent from outside to close an overlay that has wedged the control
// client (a menu, the pane picker, a prompt from a nested binding).
const UNWEDGE_KEYS = ['Escape', 'C-c', 'Escape', 'C-c'];

// What a page sees of a saved window.
const pageEntry = ({ id, name, dir, branch, agent, remote, watch, tracked }) => ({
  id,
  name,
  dir,
  branch: branch ?? null,
  agent: agent ?? null,
  remote: remote ?? null,
  watch: watch ?? null,
  tracked: tracked === true,
});

// Delete a remote tab's machine for good, the page having asked (`why`, for
// the log); `send` reports how it went.
async function deleteTabMachine(where, why, send) {
  let remote;
  try {
    remote = currentRemotes()[where.name];
  } catch (err) {
    journal('remote.delete.error', { remote: where.name, host: where.host, why, error: errorInfo(err) });
    send({ t: 'notice', text: err.message, kind: 'bad' });
    return false;
  }
  if (!remote) {
    journal('remote.delete.error', { remote: where.name, host: where.host, why, error: 'missing-remote-config' });
    send({ t: 'notice', text: `No remote "${where.name}" in ~/.dtmux.yaml: ${where.host} was not deleted.`, kind: 'bad' });
    return false;
  }
  const kind = kindOf(remote);
  const started = Date.now();
  journal('remote.delete.start', { remote: where.name, host: where.host, why });
  send({ t: 'notice', text: `Deleting ${remote.label} ${kind.noun} ${where.host}…` });
  try {
    await deleteMachine(remote, where.host, `page: ${why}`);
  } catch (err) {
    journal('remote.delete.error', { remote: where.name, host: where.host, why, elapsedMs: Date.now() - started, error: errorInfo(err) });
    send({ t: 'notice', text: `Could not delete ${where.host}: ${err.message}`, kind: 'bad' });
    return false;
  }
  try {
    forgetMachine(remote, where.host);
  } catch {} // the sweep drops it once it sees the machine gone
  journal('remote.delete.done', { remote: where.name, host: where.host, why, elapsedMs: Date.now() - started });
  send({ t: 'notice', text: `Deleted ${remote.label} ${kind.noun} ${where.host}.` });
  return true;
}

// Window id -> 'deleting' while the provider removes its machine, then
// 'deleted' for DELETED_LINGER_MS: a deletion can take a second, and a tab
// that vanished at once would look closed, not deleted.
const deletingWindows = new Map();
const DELETED_LINGER_MS = 5000;
const deletionEvents = new EventEmitter().setMaxListeners(0);

// Deleting a remote tab's machine takes the four digits the daemon issued for
// that tab (see delete-codes.js); the page shows them and the user types them.
// `key` names the tab: `w:<window id>` or `saved:<dotted tab id>`.
const deleteKey = (msg) => (isWindowId(msg.w) ? `w:${msg.w}` : typeof msg.id === 'string' ? `saved:${msg.id}` : null);

// The remote a delete request names, or null: a live window's, or a dotted tab's.
function remoteOfTarget(msg, cb) {
  if (isWindowId(msg.w)) {
    execFile(TMUX_BIN, tmuxArgs('display', '-p', '-t', msg.w, REMOTE_FORMAT), (err, out) => {
      if (err) return cb(null);
      cb(parseRemote(out.trim()) ?? null);
    });
  } else {
    cb(allSaved().find((e) => e.id === msg.id)?.remote ?? null);
  }
}

// The page asked for a delete's code: issued for a remote tab only.
function answerDeleteCode(msg, send) {
  const key = deleteKey(msg);
  if (!key) return;
  remoteOfTarget(msg, (where) => {
    if (!where) return send({ t: 'delete-code', key, code: null });
    send({ t: 'delete-code', key, code: issueDeleteCode(key) });
  });
}

// True when a delete for `key` may go ahead; otherwise says why not.
function deleteConfirmed(key, code, send) {
  if (takeDeleteCode(key, code)) return true;
  send({ t: 'notice', text: 'Not deleted: the four digits were wrong or came too late. Ask again for a new code.', kind: 'bad' });
  return false;
}

// Drop a saved (dotted) tab for good; a remote one's machine goes with it,
// once its code is confirmed.
function forgetSaved(session, id, code, send) {
  const known = allSaved().find((e) => e.id === id);
  if (known?.remote && !deleteConfirmed(`saved:${id}`, code, send)) return;
  const entry = takeSaved(session, id);
  if (entry?.remote) deleteTabMachine(entry.remote, 'Delete on its dotted tab (code confirmed)', send);
}

// The remotes for the page; none while ~/.dtmux.yaml is invalid.
function remotesForPage() {
  try {
    return pageRemotes(currentRemotes());
  } catch {
    return [];
  }
}

// Directories of every open pane, to know which checkouts are in use.
function openDirs() {
  try {
    return execFileSync(TMUX_BIN, tmuxArgs('list-panes', '-a', '-F', '#{pane_current_path}'), {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter(Boolean);
  } catch {
    return [];
  }
}

// ALERT_OPTION's value -> { kind, at, text }, or null.
export function parseAlert(value) {
  const m = /^(done|failed|notify|bell)\|(\d+)\|(.*)$/.exec(String(value ?? ''));
  if (!m) return null;
  let text;
  try {
    text = decodeURIComponent(m[3]);
  } catch {
    text = '';
  }
  return { kind: m[1], at: Number(m[2]), text };
}

function shortDuration(secs) {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}

const isPaneId = (s) => typeof s === 'string' && /^%\d+$/.test(s);
const isWindowId = (s) => typeof s === 'string' && /^@\d+$/.test(s);

function sendSavedWindows(session, send, initial) {
  const windows = savedFor(session).map(pageEntry);
  send(initial ? { t: 'saved', windows, order: tabOrderFor(session) } : { t: 'saved', windows });
}

function storeTabOrder(session, order, send) {
  try {
    saveTabOrder(session, order);
  } catch (err) {
    send({ t: 'notice', text: `Could not save tab order: ${err.message}`, kind: 'bad' });
  }
}

function newWatch({ target, host, session }, send) {
  const watch = target === undefined ? watchTarget(host, session) : parseWatchInput(target);
  if (watch) return { id: newWindowId(), name: watchValue(watch), dir: os.homedir(), watch };
  send({ t: 'watch-rejected', target: typeof target === 'string' ? target.slice(0, 1024) : '', text: watchInputProblem(target) });
  return null;
}

// A tracked local tab, opened the way a saved window is.
// What a program that is started elsewhere has to be told to find this dtmux.
const MCP_ENV = Object.fromEntries(['DTMUX_STATE_DIR', 'DTMUX_TMUX_SOCKET', 'DTMUX_CONFIG'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const newTracked = (dir = os.homedir()) => ({ id: newWindowId(), name: 'tracked', autoName: true, dir, tracked: true });

function watchOptions(watch) {
  return [`set-option -w ${WATCH_OPTION} ${quote(watchValue(watch))}`, 'set-option -w remain-on-exit on'];
}

// A page connects. If its session is gone but windows were saved for it,
// start nothing: show the saved windows and let the page pick one to start
// the session with, or ask for an empty session.
export function attachTmuxSession(ws, opts) {
  const { session, onStop = () => {}, onRestart = () => {}, onSoftRestart = () => {} } = opts;
  const exists = (cb) => execFile(TMUX_BIN, tmuxArgs('has-session', '-t', `=${session}`), (err) => cb(!err));
  exists((yes) => {
    if (ws.readyState !== ws.OPEN) {
      journal('session.attach.closed-early', { session, hasSession: yes });
      return;
    }
    const savedCount = savedFor(session).length;
    const enteringIdle = !yes && savedCount > 0;
    journal('session.attach', { session, hasSession: yes, savedCount, enteringIdle });
    if (!enteringIdle) return bridge(ws, opts);
    const send = (msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
    const onSavedChange = (s) => s === session && sendSavedWindows(session, send);
    let { cols, rows } = opts;
    let starting = false;
    const more = []; // saved windows tapped while the session was starting
    const leave = () => {
      ws.off('message', onMessage);
      ws.off('close', leave);
      savedEvents.off('change', onSavedChange);
    };
    // Another page may have started the session meanwhile; then the saved
    // window opens as a new window in it instead of as its first.
    const start = (entry) => {
      if (starting) {
        if (entry) more.push(entry);
        return;
      }
      starting = true;
      exists((now) => {
        leave();
        if (ws.readyState !== ws.OPEN) return;
        if (!entry || now) bridge(ws, { ...opts, cols, rows, reopen: [entry, ...more].filter(Boolean) });
        else bridge(ws, { ...opts, cols, rows, first: entry, reopen: more });
      });
    };
    function onMessage(raw) {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (err) {
        journal('session.ws.bad-json', { session, idle: true, error: errorInfo(err) });
        return;
      }
      try {
        if (msg.t === 'size' && msg.cols > 1 && msg.rows > 1 && msg.cols < 2000 && msg.rows < 1000) {
          cols = Math.trunc(msg.cols);
          rows = Math.trunc(msg.rows);
        } else if (msg.t === 'tab-order') storeTabOrder(session, msg.order, send);
        else if (msg.t === 'new-session') {
          journal('session.idle.action', { session, action: 'new-session' });
          start(null);
        } else if (msg.t === 'new-watch') {
          const entry = newWatch(msg, send);
          if (entry) {
            journal('session.idle.action', { session, action: 'new-watch', id: entry.id });
            start(entry);
          }
        } else if (msg.t === 'new-tracked') {
          const entry = newTracked();
          journal('session.idle.action', { session, action: 'new-tracked', id: entry.id });
          start(entry);
        } else if (msg.t === 'resume' && typeof msg.id === 'string') {
          const entry = takeSaved(session, msg.id);
          journal('session.idle.action', { session, action: 'resume', id: msg.id, found: Boolean(entry) });
          if (entry) start(entry);
        } else if (msg.t === 'delete-code') answerDeleteCode(msg, send);
        else if ((msg.t === 'forget' || msg.t === 'delete-remote') && typeof msg.id === 'string') {
          journal('session.idle.action', { session, action: msg.t, id: msg.id });
          forgetSaved(session, msg.id, msg.code, send);
        } else if (msg.t === 'client-log') recordClientLog(session, msg);
        else if (msg.t === 'stop') onStop();
        else if (msg.t === 'restart') onRestart();
        else if (msg.t === 'soft-restart') onSoftRestart();
      } catch (err) {
        journal('session.ws.handler-error', { session, idle: true, msgType: msg?.t, error: errorInfo(err) });
      }
    }
    ws.on('message', onMessage);
    ws.on('close', leave);
    savedEvents.on('change', onSavedChange);
    sendSavedWindows(session, send, true); // ahead of idle, so the page draws the dotted tabs at once
    send({ t: 'idle', session, build: opts.build, remotes: remotesForPage() });
  });
}

// Kinds that mean something went wrong. Routine page events stay out of dtmux.log.
const TROUBLE_LOG = new Set([
  'window-error',
  'unhandled-rejection',
  'onmessage-error',
  'onmessage-bad-json',
  'page-reload-stale',
  'tabs-dropped',
  'pending-resume-timeout',
  'disconnect-timeout',
]);

// A line for dtmux.log, or null when this client log is routine. The page's
// message is untrusted: control characters become spaces, and it is cut short.
const PAGE_ADDRESS = /\b(?:https?|wss?):\/\/[^\s\/"'\\)]+/gi;
export function clientLogLine(session, msg) {
  const kind = typeof msg?.kind === 'string' ? msg.kind : '';
  if (!TROUBLE_LOG.has(kind)) return null;
  const raw = typeof msg?.message === 'string' ? msg.message : '';
  // The address of the page says where a person runs dtmux. It stays out.
  const message = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(PAGE_ADDRESS, '').slice(0, 200);
  let details = '';
  if (msg?.details && typeof msg.details === 'object') {
    try {
      details = JSON.stringify(msg.details).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(PAGE_ADDRESS, '').slice(0, 200);
    } catch {}
  }
  const tail = [message, details].filter(Boolean).join(' ');
  return `client-log ${session} ${kind}${tail ? `: ${tail}` : ''}`;
}

function recordClientLog(session, msg) {
  const kind = typeof msg.kind === 'string' ? msg.kind.slice(0, 64) : 'unknown';
  const message = typeof msg.message === 'string' ? msg.message.slice(0, 1000) : undefined;
  const stack = typeof msg.stack === 'string' ? msg.stack.slice(0, 4000) : undefined;
  let details;
  if (msg.details && typeof msg.details === 'object') {
    try {
      const encoded = JSON.stringify(msg.details);
      details = encoded.length <= 2000 ? msg.details : { truncated: encoded.slice(0, 2000) };
    } catch {}
  }
  const line = clientLogLine(session, msg);
  if (line) console.log(line);
  journal('session.client-log', { session, kind, ...(message ? { message } : {}), ...(stack ? { stack } : {}), ...(details ? { details } : {}) });
}

// `first`: a saved window to start a new session with. `reopen`: a saved
// window to open in the (existing) session once attached.
function bridge(ws, opts) {
  const { session, commit = '', build = '', onStop = () => {}, onRestart = () => {}, onSoftRestart = () => {}, first = null, reopen = [] } = opts;
  let { cols, rows } = opts;
  journal('session.bridge.start', { session, firstId: first?.id ?? null, reopenCount: reopen.length, cols, rows });
  const firstRemote = first?.remote ?? null;
  // A saved window to start the session with: its first pane's directory
  // now, the rest of it (panes, notes, agents) once attached.
  const firstWatch = first?.watch;
  const firstPlan = first && !firstRemote && !firstWatch ? planPanes(first) : null;
  const tmux = new TmuxControl({
    session,
    cols,
    rows,
    cwd: firstPlan?.dirs[0] ?? os.homedir(),
    windowName: first && (firstRemote || firstWatch || !first.autoName) ? first.name : null,
    command: firstRemote ? remoteCommand(firstRemote, { tracked: first.tracked }) : firstWatch ? watchCommand(firstWatch) : null,
    // Recorded from its first byte, so before tmux reads what the shell says.
    then: firstPlan && first.tracked && !first.trackedPane ? [['set-option', '-w', ID_OPTION, first.id], ...trackArgs(first.id)] : [],
  });
  // Ahead of every other command, so the first window keeps its saved id.
  if (first) tmux.run(`set-option -w ${ID_OPTION} ${quote(first.id)}`);
  if (firstWatch) tmux.runList(watchOptions(firstWatch));
  if (firstRemote) tmux.runList([
    `set-option -w ${REMOTE_OPTION} ${quote(remoteValue(firstRemote))}`,
    ...(first.tracked ? [`set-option -w ${TRACK_OPTION} 1`] : []),
    'set-option -p @dtmux_connecting 1',
  ]);
  if (firstPlan)
    tmux.run('display -p "#{window_id} #{pane_id}"', (err, lines) => {
      if (err) return;
      const [win, pane] = String(lines[0]).split(' ');
      fillWindow(first, firstPlan, win, pane);
    });
  const panes = new Map(); // pane id -> { ready }
  const waitingForSnapshot = new Set();
  let capturing = 0;
  let view = { windows: [], panes: [] }; // the last list-windows / list-panes, for a paste's machine
  const tails = new Map(); // pane id -> recent plain text, for resume hints
  const jobs = new Map(); // pane id -> { scanner, started, command }: see noteAlerts
  const journaled = new Set(); // resume commands already shown this connection
  let clientName = null;
  let refreshTimer = null;
  let tabSwitch = null;
  let bindings = new Map(); // prefix-table key -> command
  let prompt = null; // the binding waiting for the browser's answer
  let promptSeq = 0;

  const send = (msg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  // One for each tab that is given instructions, so that what goes on in one is
  // not ended by an instruction in another.
  const controls = new Map(); // long id of the tab -> its control
  const controlOf = new Map(); // id of a request -> the control that has it
  const control = {
    handle(msg) {
      if (msg.action === 'preview' && typeof msg.uid === 'string' && Number.isSafeInteger(msg.id)) {
        if (!controls.has(msg.uid)) controls.set(msg.uid, makeTabControl({ tmux, send, view: () => view, onModel: (said) => send({ t: 'tab-control-model', ...said }) }));
        controlOf.set(msg.id, controls.get(msg.uid));
        if (controlOf.size > 200) controlOf.delete(controlOf.keys().next().value);
      }
      controlOf.get(msg.id)?.handle(msg);
    },
    close() {
      for (const one of controls.values()) one.close();
      controls.clear();
      controlOf.clear();
    },
  };

  tmux.on('output', (paneId, data) => {
    if (trackKitty(paneId, data)) {
      tmux.run(`display -p -t ${paneId} "#{pane_current_command}"`, (err, lines) => {
        if (!err) recordKittyCommand(paneId, lines[0]);
      });
    }
    // Output before a pane's snapshot is already part of that snapshot.
    if (panes.get(paneId)?.ready) send({ t: 'out', p: paneId, d: data.toString('base64') });
    noteResume(paneId, data);
    noteAlerts(paneId, data);
  });
  tmux.on('notify', (name, rest) => {
    if (LOGGED_NOTIFICATIONS.has(name)) journal('tmux.notify', { session, name, rest: rest.slice(0, 200) });
    // A remote tab's helper changed its window options (see remotes.js), or a
    // terminal the view of a tab (see tab-view.js).
    if (STRUCTURAL.has(name) || (name === 'subscription-changed' && /^dtmux-(?:remote|view) /.test(rest))) scheduleRefresh();
    if (name === 'pane-mode-changed' && isPaneId(rest)) leaveMode(rest);
    if (name === 'message' || name === 'config-error')
      send({ t: 'notice', text: rest, kind: name === 'message' ? '' : 'bad' });
  });
  tmux.on('stderr', (text) => console.error(`tmux[${session}]: ${text.trim()}`));
  tmux.on('exit', (reason) => {
    // Tell the page whether the session itself is gone (its last shell
    // exited) or only this client was detached, so it can offer the right fix.
    // A session that ended with saved windows left (its last window was
    // disconnected, say) goes back to idle: the dotted tabs, nothing started.
    execFile(TMUX_BIN, tmuxArgs('has-session', '-t', `=${session}`), (err) => {
      const backToIdle = Boolean(err) && savedFor(session).length > 0;
      journal('session.bridge.exit', { session, reason, sessionGone: Boolean(err), backToIdle, wsOpen: ws.readyState === ws.OPEN });
      if (ws.readyState !== ws.OPEN) return;
      if (backToIdle) {
        detach();
        attachTmuxSession(ws, { ...opts, cols, rows, first: null, reopen: [] });
        return;
      }
      send({ t: 'exit', reason, sessionGone: Boolean(err) });
      ws.close();
    });
  });

  tmux.run(`refresh-client -C ${cols}x${rows}`);
  for (const what of [REMOTE_SUBSCRIPTION, VIEW_SUBSCRIPTION]) tmux.run(`refresh-client -B ${quote(what)}`);
  // Splitting a remote tab splits on its machine (see remote-keys.js). Its own
  // slot in the hook array, so a hook of your ~/.tmux.conf stays.
  tmux.run(`set-hook -g after-split-window[77] ${quote(SPLIT_HOOK)}`);
  tmux.run('display -p "#{client_name}\t#{prefix}"', (err, lines) => {
    if (err) {
      journal('session.bridge.hello-error', { session, error: err.message });
      return;
    }
    const [name, prefix] = lines[0].split('\t');
    clientName = name;
    journal('session.bridge.hello', { session, clientName: name, prefix, savedCount: savedFor(session).length });
    send({ t: 'hello', session, prefix, commit, build, remotes: remotesForPage(), mcpEnv: MCP_ENV });
    sendSavedWindows(session, send, true);
  });
  const onSavedChange = (s) => s === session && sendSavedWindows(session, send);
  savedEvents.on('change', onSavedChange);
  const onContainer = (status) => send({ t: 'container', status });
  containerEvents.on('change', onContainer);
  const onModels = (status) => send({ t: 'models', status: { ...status, instructions: readInstructions() } });
  modelEvents.on('change', onModels);
  const trackingSent = new Map(); // window uid -> the tracking message last sent
  trackerEvents.on('change', sendTracking);
  deletionEvents.on('change', scheduleRefresh);
  loadBindings();
  refresh();
  for (const entry of reopen) openSaved(entry);

  // The state and summaries of a tracked tab, when they changed.
  function sendTracking(uid) {
    const w = view.windows.find((x) => x.uid === uid && x.tracked);
    const status = w && trackStatus(uid);
    if (!status) return;
    const msg = JSON.stringify({ t: 'tracking', w: w.id, status });
    if (trackingSent.get(uid) === msg) return;
    trackingSent.set(uid, msg);
    if (ws.readyState === ws.OPEN) ws.send(msg);
  }

  function loadBindings() {
    tmux.run(`list-keys -T prefix -F ${quote('#{key_string}\t#{key_command}')}`, (err, lines) => {
      if (err) return;
      bindings = new Map(lines.map((l) => [l.slice(0, l.indexOf('\t')), l.slice(l.indexOf('\t') + 1)]));
    });
  }

  // Run tmux key names through tmux's key tables, unless the binding would
  // open a prompt; that one is asked in the browser instead.
  function pressKeys(keys) {
    const bound = keys.length === 2 ? bindings.get(keys[1]) : null;
    const action = remoteAction(bound);
    if (action) return onRemote(action, () => runKeys(keys));
    runKeys(keys);
  }
  function runKeys(keys) {
    const wanted = keys.length === 2 ? parseBinding(bindings.get(keys[1])) : null;
    if (wanted) askBrowser(wanted);
    else {
      tmux.run(`send-keys -K -c ${quote(clientName)} ${keys.map(quote).join(' ')}`);
      watchForWedge();
    }
    loadBindings(); // the binding may have been source-file; pick up changes
  }

  function askBrowser(b) {
    const formats = b.kind === 'confirm' ? [b.prompt] : [...b.prompts, ...b.inputs];
    if (b.formatTemplate) formats.push(b.template);
    tmux.runList(
      formats.map((f) => `display -p ${quote(f)}`),
      (results) => {
        const text = results.map((r, i) => (r.err ? formats[i] : r.lines.join(' ')));
        const id = ++promptSeq;
        if (b.kind === 'confirm') {
          prompt = { id, command: b.command };
          send({
            t: 'prompt',
            id,
            kind: 'confirm',
            prompts: text,
            confirmKey: b.confirmKey,
            enterConfirms: b.enterConfirms,
          });
        } else {
          const n = b.prompts.length;
          prompt = { id, template: b.formatTemplate ? text[text.length - 1] : b.template, count: n };
          send({
            t: 'prompt',
            id,
            kind: 'prompt',
            prompts: text.slice(0, n),
            inputs: text.slice(n, n + b.inputs.length),
            single: b.single,
            numeric: b.numeric,
          });
        }
      },
    );
  }

  function answer(id, values) {
    if (!prompt || prompt.id !== id) return;
    const p = prompt;
    prompt = null;
    if (values === null) return;
    // A confirmed pane command (kill-pane) in a remote tab: the machine's.
    const action = p.command ? remoteAction(p.command) : null;
    if (action) return onRemote(action, () => runAnswer(p, values));
    runAnswer(p, values);
  }

  // In a remote tab, type `action`'s key into it (remote-keys.js);
  // elsewhere, `here()`.
  function onRemote(action, here) {
    tmux.run(`display -p -c ${quote(clientName)} ${quote('#{@dtmux_remote}\t#{pane_id}')}`, (err, lines) => {
      const [remote, pane] = err ? [] : String(lines[0] ?? '').split('\t');
      if (!remote || !pane) return here();
      tmux.run(`send-keys -t ${pane} ${actionKeys(action)}`);
    });
  }

  function runAnswer(p, values) {
    let cmd;
    if (p.command) cmd = p.command;
    else {
      if (!Array.isArray(values) || values.length !== p.count) return;
      // Control mode reads one command per line.
      cmd = fillTemplate(
        p.template,
        values.map((v) =>
          String(v)
            .replace(/[\r\n]+/g, ' ')
            .slice(0, 4096),
        ),
      );
    }
    tmux.runLine(cmd.replace(/\n/g, ' ; '), (err, lines) => {
      if (err) send({ t: 'notice', text: err.message, kind: 'bad' });
      else if (lines.length) send({ t: 'notice', text: lines.join('\n') });
    });
  }

  function leaveMode(id) {
    tmux.run(`display -p -t ${id} "#{pane_in_mode}\t#{pane_mode}"`, (err, lines) => {
      if (err || !lines[0]?.startsWith('1')) return;
      const mode = lines[0].split('\t')[1];
      tmux.run(`copy-mode -q -t ${id}`);
      send({ t: 'notice', text: MODE_NOTICES[mode] ?? `tmux ${mode} is not shown here.` });
    });
  }

  // A binding can still open tmux UI we did not foresee (a menu, the pane
  // picker, a prompt inside something else). tmux then stops reading this
  // client's commands, so the probe below goes unanswered. Closing the
  // overlay takes a key from outside: a second, ordinary tmux command.
  function watchForWedge() {
    let answered = false;
    let tries = 0;
    const check = () => {
      if (answered || tmux.closed) return;
      if (tries === 0) {
        journal('session.wedge.detected', { session, clientName, pendingCommands: tmux.pendingCommands });
        send({
          t: 'notice',
          text: 'That tmux key opened a menu or overlay the browser cannot show, so it was closed.',
        });
      }
      if (tries === UNWEDGE_KEYS.length) {
        journal('session.wedge.failed', { session, clientName, tries });
        send({ t: 'notice', text: 'tmux stopped responding to this page. Try reloading.', kind: 'bad' });
        return;
      }
      execFile(TMUX_BIN, tmuxArgs('send-keys', '-K', '-c', clientName, UNWEDGE_KEYS[tries++]), () => setTimeout(check, 250));
    };
    // tmux can answer a probe sent right behind the keys before the overlay
    // takes over the client, so probe a moment later.
    setTimeout(() => {
      tmux.run('display -p ""', () => {
        answered = true;
        if (tries > 0) journal('session.wedge.unwedged', { session, clientName, tries });
      });
      setTimeout(check, 400);
    }, 150);
  }

  function switchDetails(trace) {
    return {
      ...trace.details,
      elapsedMs: Math.round(performance.now() - trace.started),
      pendingTmuxCommands: tmux.pendingCommands,
      socketBufferedBytes: ws.bufferedAmount,
    };
  }

  function logSwitch(stage, details) {
    console.log('[dtmux tab switch]', JSON.stringify({ session, stage, ...details }));
    journal('session.tab-switch', { session, stage, ...details });
  }

  function finishSwitch(stage) {
    const trace = tabSwitch;
    if (!trace) return;
    tabSwitch = null;
    clearTimeout(trace.timer);
    if (waitingForSnapshot.size) setImmediate(startSnapshots);
    const details = switchDetails(trace);
    if (trace.verbose || details.elapsedMs >= 500 || details.error) logSwitch(stage, details);
    return details;
  }

  function reportSwitch(stage, fields = {}) {
    const trace = tabSwitch;
    Object.assign(trace.details, fields);
    const details = switchDetails(trace);
    if (trace.verbose) logSwitch(stage, details);
    send({ t: 'tab-switch', stage, ...details });
  }

  function selectWindow(window, request) {
    if (typeof request?.id !== 'string' || !/^[0-9a-f-]{36}$/.test(request.id)) {
      tmux.run(`select-window -t ${window}`);
      return;
    }
    finishSwitch('superseded');
    const trace = {
      started: performance.now(),
      verbose: request.verbose === true,
      details: { id: request.id, window, queuedTmuxCommandsAtReceive: tmux.pendingCommands },
      repliedAt: null,
      stage: 'received',
    };
    tabSwitch = trace;
    trace.timer = setTimeout(() => logSwitch('still pending', { milestone: trace.stage, ...switchDetails(trace) }), 500);
    reportSwitch(trace.stage);
    tmux.run(`select-window -t ${window}`, (err) => {
      if (trace !== tabSwitch) return;
      trace.stage = 'tmux replied';
      trace.repliedAt = performance.now();
      const result = { tmuxReplyMs: Math.round(trace.repliedAt - trace.started) };
      if (err) result.error = err.message;
      reportSwitch(trace.stage, result);
      if (err) finishSwitch('failed');
      else scheduleRefresh();
    });
  }

  // Commands that end after a while, programs' notifications and the bell
  // light the pane's tab up (see pane-alerts.js). A command's start and end
  // come from shell integration (`dtmux shell-integration`).
  function noteAlerts(paneId, data) {
    let job = jobs.get(paneId);
    if (!job) {
      if (!data.includes(0x07) && !data.includes(0x1b)) return;
      job = { scanner: new AlertScanner(), started: null, command: null };
      jobs.set(paneId, job);
    }
    for (const ev of job.scanner.feed(data)) {
      if (ev.kind === 'start') {
        const started = Date.now();
        Object.assign(job, { started, command: job.pendingCommand ?? null, pendingCommand: null });
        // Without the command line from the shell, what runs in a moment.
        if (!job.command)
          setTimeout(() => {
            if (job.started !== started) return;
            tmux.run(`display -p -t ${paneId} "#{pane_current_command}"`, (err, lines) => {
              if (!err && job.started === started && !job.command) job.command = lines[0] || null;
            });
          }, 1000).unref();
      } else if (ev.kind === 'command') job.pendingCommand = ev.text;
      else if (ev.kind === 'end') {
        const secs = job.started ? Math.round((Date.now() - job.started) / 1000) : 0;
        const what = job.command || 'The command';
        job.started = null;
        if (secs < LONG_JOB_SECS) continue;
        const failed = ev.code !== null && ev.code !== 0;
        raiseAlert(paneId, failed ? 'failed' : 'done', `${what} ${failed ? `failed (exit ${ev.code})` : 'finished'} after ${shortDuration(secs)}`);
      } else if (ev.kind === 'notify') raiseAlert(paneId, 'notify', [ev.title, ev.body].filter(Boolean).join(': '));
      else if (ev.kind === 'bell') {
        // As tmux does: a bell in the window you look at needs no glow.
        const win = view.panes.find((p) => p.id === paneId)?.window;
        if (win && !view.windows.find((w) => w.id === win)?.active) raiseAlert(paneId, 'bell', 'Bell');
      }
    }
  }
  function raiseAlert(paneId, kind, text) {
    const value = `${kind}|${Math.floor(Date.now() / 1000)}|${encodeURIComponent(text.slice(0, 300))}`;
    // A bell never covers a louder alert already showing.
    tmux.run(`set-option -w${kind === 'bell' ? ' -o' : ''} -t ${paneId} ${ALERT_OPTION} ${quote(value)}`, () => scheduleRefresh());
    if (kind !== 'bell') send({ t: 'alert', p: paneId, kind, text });
  }

  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refresh();
    }, 10);
  }

  let invalidRefreshStreak = 0;
  let lastViewSignature = '';

  function refresh() {
    const trace = tabSwitch?.repliedAt != null ? tabSwitch : null;
    const refreshStarted = trace ? performance.now() : null;
    if (trace) trace.stage = 'refreshing state';
    tmux.runList([`list-windows -F ${quote(WINDOW_FORMAT)}`, `list-panes -s -F ${quote(PANE_FORMAT)}`], ([w, p]) => {
      if (w.err || p.err) {
        journal('session.refresh.error', {
          session,
          wErr: w.err?.message ?? null,
          pErr: p.err?.message ?? null,
          pendingCommands: tmux.pendingCommands,
        });
        if (trace && trace === tabSwitch) {
          reportSwitch('refresh failed', { error: (w.err ?? p.err).message });
          finishSwitch('failed');
        }
        return;
      }
      const wLines = w.lines.filter(Boolean);
      const pLines = p.lines.filter(Boolean);
      const parsedWindows = wLines.map((l) => {
        const [id, index, active, layout, uid, remote, watchVal, tracked, shows, alert, ...name] = l.split('\t');
        return { id, index, active, layout, uid, remote, watchVal, tracked, shows, alert, name };
      });
      const parsedPanes = pLines.map((l) => {
        const [id, window, active, width, height, history, cmd] = l.split('\t');
        return { id, window, active, width, height, history: Number(history), cmd };
      });
      const badWindow = parsedWindows.find((x) => !isWindowId(x.id) || typeof x.layout !== 'string' || !x.layout.includes(','));
      const badPane = parsedPanes.find((x) => !isPaneId(x.id) || !isWindowId(x.window));
      if (!parsedWindows.length || badWindow || badPane) {
        invalidRefreshStreak++;
        const reason = !parsedWindows.length ? 'empty-windows' : badWindow ? 'invalid-window-line' : 'invalid-pane-line';
        journal('session.refresh.invalid', {
          session,
          reason,
          streak: invalidRefreshStreak,
          wLinesCount: wLines.length,
          pLinesCount: pLines.length,
          sampleW: wLines.slice(0, 3).map((l) => l.slice(0, 200)),
          sampleP: pLines.slice(0, 3).map((l) => l.slice(0, 200)),
          pendingCommands: tmux.pendingCommands,
        });
        if (trace && trace === tabSwitch) {
          reportSwitch('refresh failed', { error: `Invalid tmux refresh (${reason})` });
          finishSwitch('failed');
        }
        if (invalidRefreshStreak <= 3 && !tmux.closed) scheduleRefresh();
        return;
      }
      invalidRefreshStreak = 0;

      const windows = parsedWindows.map(({ id, index, active, layout, uid, remote, watchVal, tracked, shows, alert, name }) => {
        // Every window gets a long unique id the first time we see it, so a
        // saved window can be told apart from any other after a restart.
        if (!uid) {
          uid = newWindowId();
          tmux.run(`set-option -w -t ${id} ${ID_OPTION} ${uid}`);
        }
        const where = parseRemote(remote); // upSince: null while the VM is being made
        return { id, uid, index: Number(index), active: active === '1', layout, remote: where, deleting: deletingWindows.get(id) ?? false, watch: parseWatch(watchVal), tracked: tracked === '1', view: parseView(shows), alert: parseAlert(alert), name: name.join('\t') };
      });
      const list = parsedPanes.map(({ id, window, active, width, height, cmd }) => ({
        id,
        window,
        active: active === '1',
        width: Number(width),
        height: Number(height),
        cmd,
      }));
      const prevWindowCount = view.windows.length;
      const prevPaneCount = view.panes.length;
      const activeWin = windows.find((window) => window.active)?.id ?? null;
      const sig = `${activeWin}|${windows.map((x) => `${x.id}:${x.uid}`).join(',')}|${list.map((x) => x.id).join(',')}`;
      if (sig !== lastViewSignature) {
        lastViewSignature = sig;
        journal('session.refresh.changed', {
          session,
          prevWindowCount,
          windowCount: windows.length,
          prevPaneCount,
          paneCount: list.length,
          activeWindow: activeWin,
          windows: windows.map((x) => ({ id: x.id, uid: x.uid, name: x.name, active: x.active })),
        });
      }
      view = { windows, panes: list };
      const state = { t: 'state', windows, panes: list };
      if (trace && trace === tabSwitch) {
        const active = activeWin;
        Object.assign(trace.details, {
          active,
          refreshWaitMs: Math.max(0, Math.round(refreshStarted - trace.repliedAt)),
          refreshMs: Math.round(performance.now() - refreshStarted),
        });
        if (active !== trace.details.window) trace.details.error = 'Refreshed state has a different active window';
        state.tabSwitch = finishSwitch('sending state');
      }
      send(state);
      for (const w of windows) {
        if (!w.tracked) continue;
        if (trackStatus(w.uid)) sendTracking(w.uid);
        else wakeTracker(); // made just now
      }
      const live = new Set(list.map((x) => x.id));
      for (const id of panes.keys()) {
        if (!live.has(id)) {
          panes.delete(id);
          waitingForSnapshot.delete(id);
          tails.delete(id);
          jobs.delete(id);
          forgetPane(id);
        }
      }
      // Short histories first among the hidden panes. Leave the tab and
      // pane order sent to the browser alone.
      const added = parsedPanes.filter((p) => !panes.has(p.id));
      for (const pane of added.sort((a, b) => a.history - b.history)) {
        panes.set(pane.id, { ready: false });
        waitingForSnapshot.add(pane.id);
      }
      startSnapshots();
    });
  }

  // A reconnect needs five commands and up to 10,000 lines per pane. Keep
  // room for keystrokes and tab switches between captures. Look up the
  // visible window again after each reply in case the user switched tabs.
  function startSnapshots() {
    if (tabSwitch || tmux.closed || ws.readyState !== ws.OPEN) return;
    while (waitingForSnapshot.size && capturing < 2) {
      const active = view.windows.find((w) => w.active)?.id;
      const visible = view.panes.filter((p) => p.window === active && waitingForSnapshot.has(p.id));
      const id = (visible.find((p) => p.active) ?? visible[0])?.id ?? waitingForSnapshot.values().next().value;
      waitingForSnapshot.delete(id);
      capturing++;
      snapshot(id);
    }
  }

  // Send a pane's scrollback, screen and terminal modes, then start streaming
  // its output. Output is paused around the capture so the snapshot and the
  // stream meet exactly, with no gap and no duplicate.
  function snapshot(id) {
    const started = performance.now();
    tmux.runList(
      [
        `refresh-client -A ${quote(`${id}:off`)}`,
        `display -p -t ${id} ${quote(MODE_FORMAT)}`,
        `capture-pane -p -e -S -${HISTORY_LINES} -t ${id}`,
        `capture-pane -a -p -e -q -t ${id}`,
        `refresh-client -A ${quote(`${id}:on`)}`,
      ],
      ([pause, modes, screen, saved, resume]) => {
        const elapsedMs = Math.round(performance.now() - started);
        const err = pause.err || modes.err || screen.err || resume.err;
        if (err) journal('session.snapshot.error', { session, paneId: id, elapsedMs, error: err.message });
        else if (!modes.lines.length || elapsedMs >= 200) {
          journal('session.snapshot.done', {
            session,
            paneId: id,
            elapsedMs,
            hasModes: modes.lines.length > 0,
            screenLines: screen.lines.length,
            savedLines: saved.lines.length,
          });
        }
        const pane = panes.get(id);
        if (pane && !modes.err && modes.lines.length)
          send({
            t: 'init',
            p: id,
            d: Buffer.from(buildInit(id, modes.lines[0], screen.lines, saved.lines)).toString('base64'),
          });
        if (pane) pane.ready = true;
        capturing--;
        startSnapshots();
      },
    );
  }

  // A step of a tracked tab in this session, to play. One at a time: the page
  // shows one, and asking for the next, or for none, ends the one before.
  let replay = null;
  async function sendReplay({ q, w: id, now, rec, at }) {
    replay?.abort();
    replay = null;
    const w = view.windows.find((x) => x.id === id && x.tracked && x.uid);
    if (!Number.isSafeInteger(q) || !w || !(now === true || (typeof rec === 'string' && Number.isFinite(at)))) return;
    const mine = (replay = new AbortController());
    const clip = await replayOf(w.uid, now === true ? { now } : { rec, at }, { signal: mine.signal });
    if (replay !== mine) return;
    replay = null;
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'step-replay', q, ...clip }));
  }

  ws.on('message', onMessage);
  ws.on('close', detach);
  function detach() {
    journal('session.bridge.detach', { session, windowCount: view.windows.length, paneCount: view.panes.length, pendingCommands: tmux.pendingCommands });
    control.close();
    replay?.abort();
    replay = null;
    ws.off('message', onMessage);
    ws.off('close', detach);
    savedEvents.off('change', onSavedChange);
    containerEvents.off('change', onContainer);
    modelEvents.off('change', onModels);
    trackerEvents.off('change', sendTracking);
    deletionEvents.off('change', scheduleRefresh);
    clearTimeout(refreshTimer);
    finishSwitch('disconnected');
    tmux.close();
  }
  function onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (err) {
      journal('session.ws.bad-json', { session, idle: false, error: errorInfo(err) });
      return;
    }
    try {
      handleMessage(msg);
    } catch (err) {
      journal('session.ws.handler-error', { session, idle: false, msgType: msg?.t, error: errorInfo(err) });
    }
  }
  function handleMessage(msg) {
    switch (msg.t) {
      case 'tab-control':
        control.handle(msg);
        break;
      case 'step-replay':
        sendReplay(msg);
        break;
      case 'tab-view': {
        // The page goes by what tmux says again once it is told that this is done.
        const done = () => {
          send({ t: 'tab-view', uid: msg.uid, id: msg.id });
          scheduleRefresh();
        };
        const command = view.windows.some((w) => w.id === msg.w && w.uid === msg.uid) && viewCommand(msg);
        if (command) tmux.run(command, done);
        else done();
        break;
      }
      case 'in':
        if (isPaneId(msg.p) && panes.has(msg.p) && typeof msg.d === 'string') {
          sendBytes(msg.p, Buffer.from(msg.d, msg.bin ? 'latin1' : 'utf8'));
        }
        break;
      case 'paste-image': {
        const pane = view.panes.find((p) => p.id === msg.p);
        const window = pane && view.windows.find((w) => w.id === pane.window);
        if (window && !window.watch && panes.has(msg.p)) placePastedImage(msg);
        break;
      }
      case 'size': {
        const c = Math.trunc(msg.cols);
        const r = Math.trunc(msg.rows);
        if (c > 1 && r > 1 && c < 2000 && r < 1000) {
          cols = c;
          rows = r;
          tmux.run(`refresh-client -C ${c}x${r}`);
        }
        break;
      }
      case 'window-size': {
        // One window at a size of its own, for as long as this page is
        // connected, or back at the page's.
        const [c, r] = [Math.trunc(msg.cols), Math.trunc(msg.rows)];
        if (!isWindowId(msg.w) || !view.windows.some((w) => w.id === msg.w)) break;
        const own = msg.cols !== undefined;
        if (own && !(c > 1 && r > 1 && c < 2000 && r < 1000)) break;
        tmux.run(`refresh-client -C ${quote(`${msg.w}:${own ? `${c}x${r}` : ''}`)}`, (err) => {
          if (err && own) send({ t: 'notice', kind: 'bad', text: 'This version of tmux cannot fit one tab to a split view. Update tmux to use it.' });
        });
        break;
      }
      case 'keys':
        if (
          clientName &&
          Array.isArray(msg.keys) &&
          msg.keys.length &&
          msg.keys.every((k) => typeof k === 'string' && k.length < 32)
        ) {
          pressKeys(msg.keys);
        }
        break;
      case 'answer':
        answer(msg.id, msg.values);
        break;
      case 'select-window':
        if (isWindowId(msg.w)) selectWindow(msg.w, msg.trace);
        break;
      case 'alert-seen':
        if (isWindowId(msg.w)) tmux.run(`set-option -w -u -t ${msg.w} ${ALERT_OPTION}`, () => scheduleRefresh());
        break;
      case 'select-pane':
        if (isPaneId(msg.p)) tmux.run(`select-pane -t ${msg.p}`);
        break;
      case 'resize-pane': {
        const size = Math.trunc(msg.size);
        const flag = msg.axis === 'x' ? '-x' : msg.axis === 'y' ? '-y' : '';
        if (flag && isPaneId(msg.p) && panes.has(msg.p) && size >= 1 && size <= 5000)
          tmux.run(`resize-pane -t ${msg.p} ${flag} ${size}`);
        break;
      }
      case 'new-window':
        journal('session.window.action', { session, action: 'new-window' });
        tmux.run('new-window -c "#{pane_current_path}"');
        break;
      case 'new-watch': {
        const entry = newWatch(msg, send);
        if (entry) {
          journal('session.window.action', { session, action: 'new-watch', id: entry.id });
          openSaved(entry);
        }
        break;
      }
      case 'new-tracked':
        tmux.run('display -p "#{pane_current_path}"', (err, lines) => {
          const entry = newTracked(err || !isDir(lines[0]) ? undefined : lines[0]);
          journal('session.window.action', { session, action: 'new-tracked', id: entry.id });
          openSaved(entry);
        });
        break;
      case 'new-remote':
        if (typeof msg.name === 'string') {
          journal('session.window.action', { session, action: 'new-remote', name: msg.name });
          newRemote(msg.name, msg.tracked === true);
        }
        break;
      case 'open':
        openExternal(msg.url);
        break;
      case 'resume':
        if (typeof msg.id === 'string') {
          journal('session.window.action', { session, action: 'resume', id: msg.id });
          resumeSaved(msg.id);
        }
        break;
      case 'tab-order':
        storeTabOrder(session, msg.order, send);
        break;
      case 'reorder':
        if (Array.isArray(msg.ws) && msg.ws.length < 1000 && msg.ws.every(isWindowId)) {
          journal('session.window.action', { session, action: 'reorder', count: msg.ws.length });
          reorder(msg.ws);
        }
        break;
      case 'disconnect':
        if (isWindowId(msg.w)) {
          journal('session.window.action', { session, action: 'disconnect', w: msg.w });
          disconnectWindow(msg.w);
        }
        break;
      case 'info':
        if (isWindowId(msg.w))
          tmux.run(`display -p -t ${msg.w} ${quote(`#{${REMOTE_UP_OPTION}}`)}`, (e, up) =>
            windowInfo(tmux, msg.w, (err, list) => !err && send({ t: 'info', w: msg.w, panes: list, upSince: Number(up?.[0]) || null })),
          );
        break;
      case 'delete-code':
        answerDeleteCode(msg, send);
        break;
      case 'forget':
      case 'delete-remote':
        journal('session.window.action', { session, action: msg.t, w: msg.w ?? null, id: msg.id ?? null });
        if (isWindowId(msg.w)) closeWindow(msg.w, msg.code);
        else if (typeof msg.id === 'string') forgetSaved(session, msg.id, msg.code, send);
        break;
      case 'close':
        if (isWindowId(msg.w)) {
          journal('session.window.action', { session, action: 'close', w: msg.w });
          closeWindow(msg.w, msg.code);
        }
        break;
      case 'client-log':
        recordClientLog(session, msg);
        break;
      case 'stop':
        onStop();
        break;
      case 'restart':
        onRestart();
        break;
      case 'soft-restart':
        onSoftRestart();
        break;
      case 'rename':
        if (typeof msg.name === 'string' && msg.name.trim() && msg.name.length <= 200) {
          const name = msg.name.replace(/[\r\n\t]+/g, ' ').trim();
          if (isWindowId(msg.w)) tmux.run(`rename-window -t ${msg.w} ${quote(name)}`);
          else if (typeof msg.id === 'string') renameSaved(session, msg.id, name);
        }
        break;
      case 'gh-status':
      case 'gh-instrument':
      case 'gh-uninstrument':
        if (isWindowId(msg.w)) ghRequest(msg.t, msg.w);
        break;
      case 'settings-get':
        sendSettings();
        if (containerStatus().state === 'unknown') ensureImage({ build: false });
        break;
      case 'settings-save': {
        const r = saveConnectors(msg.remotes);
        send({ t: 'settings-saved', ok: r.ok, problems: r.problems });
        if (r.ok) {
          send({ t: 'remotes', remotes: remotesForPage() });
          sendSettings();
        }
        break;
      }
      case 'container-rebuild':
        ensureImage({ rebuild: true });
        break;
      case 'models-get':
        modelsStatus().then(onModels, () => {});
        break;
      // Only the models that dtmux names, and only when somebody asked here.
      case 'instructions-save': {
        const saved = saveInstructions({ command: msg.command, name: msg.name });
        send({ t: 'instructions-saved', ...saved });
        modelsStatus().then(onModels, () => {});
        break;
      }
      case 'models-install':
        installModels().catch(() => {});
        break;
    }
  }

  function sendSettings() {
    let connectors;
    try {
      connectors = readConnectors();
    } catch (e) {
      connectors = { error: e.message };
    }
    send({ t: 'settings', connectors, container: containerStatus() });
  }

  // gh on a remote tab's machine (gh-remote.js). Each part of the answer is
  // sent as soon as it is known: { t: 'gh', w, part, ... }.
  function ghRequest(what, w) {
    tmux.run(`display -p -t ${w} ${quote(`#{window_id}\t${REMOTE_FORMAT}`)}`, async (err, lines) => {
      const reply = (part, data) => send({ t: 'gh', w, part, ...data });
      const [id, remoteVal] = err ? [] : String(lines[0] ?? '').split('\t');
      const where = id === w ? parseRemote(remoteVal) : null;
      let remote = null;
      try {
        remote = where && currentRemotes()[where.name];
      } catch {}
      if (!where || !remote) return reply('error', { error: 'This tab is not on a remote machine dtmux knows.' });
      const address = where.address ?? remote.address;
      if (!address) return reply('error', { error: `${where.host} has no address yet (still being made?).` });
      const target = [remote, where.host, address];
      if (what === 'gh-status') {
        hostStatus().then((r) => reply('host', r));
        cleanCheck().then((r) => reply('check', r));
        machineStatus(...target).then((r) => reply('machine', r));
      } else {
        reply('busy', { action: what });
        const r = await (what === 'gh-instrument' ? instrument(...target) : uninstrument(...target));
        reply('done', { action: what, ...r });
        machineStatus(...target).then((m) => reply('machine', m));
      }
    });
  }

  // Save a window the way a stop would (name, directory, long id), then
  // close it. Its tab turns dotted in place; tapping it reopens it.
  // A coding agent in it is closed first, the way you would (see
  // agent-close.js), so its resume command is saved with the window.
  const closing = new Set();
  function disconnectWindow(w) {
    if (closing.has(w) || deletingWindows.has(w)) return;
    const format = ['#{window_id}', `#{${ID_OPTION}}`, '#{automatic-rename}', '#{pane_current_path}', REMOTE_FORMAT, WATCH_FORMAT, TRACK_FORMAT, '#{window_name}'].join('\t');
    tmux.run(`display -p -t ${w} ${quote(format)}`, async (err, lines) => {
      if (err || !lines[0]) {
        journal('session.disconnect.skip', { session, w, error: err?.message ?? 'empty-display' });
        return;
      }
      const [id, uid, auto, dir, remoteVal, watchVal, tracked, ...name] = lines[0].split('\t');
      const remote = parseRemote(remoteVal);
      const watch = parseWatch(watchVal);
      if (id !== w || deletingWindows.has(w)) return;
      closing.add(w);
      // Programs in a remote tmux keep running after the local viewer closes.
      const agents = remote || watch ? [] : await closeAgents(session, { target: w, log: (m) => console.log(`[${session}] ${m}`) });
      const byPane = agentsByPane(agents);
      const win = remote || watch ? null : (await listPanes(TMUX_BIN, readArgs, w)).get(w);
      const agent = (win && windowAgent(win, byPane)) ?? agents.find((a) => a.active) ?? agents[0];
      const where = agent?.dir || dir;
      const savedId = uid || newWindowId();
      const entry = {
        ...panesOf(win, byPane),
        ...(remote && tracked === '1' ? { tracked: true } : trackedOf(tracked === '1' && !remote && !watch, win)),
        id: savedId,
        name: name.join('\t'),
        autoName: auto === '1',
        dir: where,
        agent: agent?.command ? { name: agent.agent, command: agent.command } : null,
        remote,
        watch,
      };
      await recordBranches([entry]);
      closing.delete(w);
      addSaved(session, entry);
      execFile(TMUX_BIN, tmuxArgs('kill-window', '-t', w), (e, _o, stderr) => {
        const killErr = e && !/can't find window/.test(stderr) ? stderr.trim() || e.message : null;
        journal('session.disconnect.done', { session, w, savedId, name: name.join('\t'), paneCount: win?.panes?.length ?? 1, agentCount: agents.length, killErr });
        if (killErr) send({ t: 'notice', text: `Could not close the window: ${killErr}`, kind: 'bad' });
      });
    });
  }

  // Leave the remote terminal visible until the provider confirms deletion.
  function closeWindow(w, code) {
    tmux.run(`display -p -t ${w} ${quote(`#{window_id}\t${REMOTE_FORMAT}`)}`, async (err, lines) => {
      if (err || !lines[0]) return;
      const [id, remoteVal] = lines[0].split('\t');
      if (id !== w || deletingWindows.has(w)) return;
      const where = parseRemote(remoteVal);
      if (!where) return killWindow(w);
      if (!deleteConfirmed(`w:${w}`, code, send)) return;
      deletingWindows.set(w, 'deleting');
      tmux.run(`select-window -t ${w}`);
      deletionEvents.emit('change');
      try {
        if (await deleteTabMachine(where, 'Delete on its tab (code confirmed)', send)) {
          deletingWindows.set(w, 'deleted');
          deletionEvents.emit('change');
          await new Promise((r) => setTimeout(r, DELETED_LINGER_MS));
          await killWindow(w);
        }
      } finally {
        deletingWindows.delete(w);
        deletionEvents.emit('change');
      }
    });
  }

  function killWindow(w) {
    return new Promise((resolve) => {
      execFile(TMUX_BIN, tmuxArgs('kill-window', '-t', w), (err, _out, stderr) => {
        const msg = err && !/can't find window/.test(stderr) ? stderr.trim() || err.message : null;
        if (msg) {
          journal('session.kill-window.error', { session, w, error: msg });
          send({ t: 'notice', text: `Could not close the window: ${msg}`, kind: 'bad' });
        }
        resolve();
      });
    });
  }

  // Type an agent's resume command into a fresh pane's shell, as you would.
  function typeAgent(pane, agent) {
    if (!isPaneId(pane) || !agent?.command) return;
    tmux.runList([`send-keys -t ${pane} -l ${quote(agent.command)}`, `send-keys -t ${pane} Enter`]);
  }

  // Reopen a saved window: a new window with the saved name (unless tmux was
  // naming it after its program) in the saved directory, under the same id.
  function resumeSaved(id) {
    const entry = takeSaved(session, id);
    if (entry) openSaved(entry);
  }
  function openSaved(entry) {
    if (entry.watch) {
      tmux.runList([
        `new-window -n ${quote(entry.name)} ${quote(watchCommand(entry.watch))}`,
        `set-option -w ${ID_OPTION} ${quote(entry.id)}`,
        ...watchOptions(entry.watch),
      ], ([made]) => {
        journal('session.open-saved.done', { session, id: entry.id, kind: 'watch', name: entry.name, error: made.err?.message ?? null });
        if (made.err) send({ t: 'notice', text: `Could not open watcher: ${made.err.message}`, kind: 'bad' });
      });
      return;
    }
    if (entry.remote) return openRemote(entry.remote, entry.id, entry.name, { tracked: entry.tracked });
    const plan = planPanes(entry);
    const name = entry.autoName ? '' : ` -n ${quote(entry.name)}`;
    // One command list, so the id is on the window before anyone lists it.
    // runList, not run: tmux answers each command of a list separately.
    tmux.runList(
      [`new-window -P -F "#{window_id} #{pane_id}" -c ${quote(plan.dirs[0])}${name}`, `set-option -w ${ID_OPTION} ${quote(entry.id)}`, ...(entry.tracked && !entry.trackedPane ? trackCommands(entry.id) : [])],
      ([made]) => {
        if (made.err) {
          journal('session.open-saved.done', { session, id: entry.id, kind: 'local', name: entry.name, error: made.err.message });
          return send({ t: 'notice', text: `Could not reopen "${entry.name}": ${made.err.message}`, kind: 'bad' });
        }
        const [win, first] = String(made.lines[0]).split(' ');
        journal('session.open-saved.done', { session, id: entry.id, kind: 'local', name: entry.name, win, first, paneCount: plan.dirs.length });
        fillWindow(entry, plan, win, first);
      },
    );
  }

  // A saved window's panes (one for most windows): each one's directory
  // (home when it is gone), its git branch put back, and what to tell.
  function planPanes(entry) {
    const saved = entry.panes?.length > 1 ? entry.panes : [{ dir: entry.dir, branch: entry.branch, agent: entry.agent }];
    const notes = []; // [pane index, { text, kind }]: shown on that pane
    const branchesDone = new Set();
    const dirs = saved.map((p, i) => {
      if (!isDir(p.dir)) {
        notes.push([i, { text: `${p.dir || 'The saved directory'} is gone; opened "${entry.name}"${saved.length > 1 ? ` (pane ${i + 1})` : ''} in your home directory.`, kind: 'bad' }]);
        return os.homedir();
      }
      if (!branchesDone.has(p.dir)) {
        branchesDone.add(p.dir);
        const text = restoreBranch(p.dir, p.branch, openDirs());
        if (text) notes.push([i, { text, kind: /^Switched/.test(text) ? '' : 'bad' }]);
      }
      return p.dir;
    });
    return { saved, dirs, notes };
  }

  // Window `win`, made with its first pane `first` in plan.dirs[0]: make the
  // other panes, put the layout back, then tell the notes and resume each
  // pane's agent.
  function fillWindow(entry, { saved, dirs, notes }, win, first) {
    const ids = [first];
    const finish = () => {
      const cmds = [];
      if (ids.length === dirs.length && ids.length > 1 && entry.layout) cmds.push(`select-layout -t ${win} ${quote(entry.layout)}`);
      if (ids.length > 1) cmds.push(`select-pane -t ${ids[entry.activePane] ?? first}`);
      const after = () => {
        for (const [i, note] of notes) if (ids[i]) send({ t: 'notice', ...note, p: ids[i] });
        saved.forEach((p, i) => ids[i] && typeAgent(ids[i], p.agent));
      };
      if (cmds.length) tmux.runList(cmds, after);
      else after();
    };
    // One split at a time, after the last pane made, so tmux lists the panes
    // in their saved order (the order the layout gives them out); evened out
    // each time, so many panes still fit.
    const next = () => {
      if (ids.length >= dirs.length) return finish();
      tmux.runList(
        [`split-window -d -P -F "#{pane_id}" -t ${ids[ids.length - 1]} -c ${quote(dirs[ids.length])}`, `select-layout -t ${win} tiled`],
        ([split]) => {
          if (split.err) {
            journal('session.fill-window.split-error', { session, id: entry.id, win, created: ids.length, wanted: dirs.length, error: split.err.message });
            send({ t: 'notice', text: `"${entry.name}" came back with ${ids.length} of its ${dirs.length} panes: ${split.err.message}`, kind: 'bad', p: first });
            return finish();
          }
          const pane = String(split.lines[0]).trim();
          ids.push(pane);
          // The recorded pane was not its window's first.
          if (entry.tracked && entry.trackedPane === ids.length - 1) tmux.runList(trackCommands(entry.id, pane), wakeTracker);
          next();
        },
      );
    };
    next();
  }

  // A tab on a VM: `create` makes the VM (a new tab), else it is joined.
  function openRemote(where, id, name, { create = false, tracked = false } = {}) {
    tmux.runList(
      [
        `new-window -P -F "#{pane_id}" -c ${quote(os.homedir())} -n ${quote(name)} ${quote(remoteCommand(where, { create, tracked }))}`,
        `set-option -w ${ID_OPTION} ${quote(id)}`,
        `set-option -w ${REMOTE_OPTION} ${quote(remoteValue(where))}`,
        ...(tracked ? [`set-option -w ${TRACK_OPTION} 1`] : []),
        'set-option -p @dtmux_connecting 1',
      ],
      ([made]) => {
        journal('session.open-remote.done', { session, id, remote: where.name, host: where.host, create, pane: made.err ? null : String(made.lines[0] ?? '').trim(), error: made.err?.message ?? null });
        if (made.err) send({ t: 'notice', text: `Could not open "${name}": ${made.err.message}`, kind: 'bad' });
      },
    );
  }
  function newRemote(name, tracked = false) {
    let remote;
    try {
      remote = currentRemotes()[name];
    } catch (err) {
      return send({ t: 'notice', text: err.message, kind: 'bad' });
    }
    if (!remote) return send({ t: 'notice', text: `No remote "${name}" in ~/.dtmux.yaml any more.`, kind: 'bad' });
    if (tracked && !canTrack(remote)) return send({ t: 'notice', text: `A tab on ${remote.label} cannot be tracked, so none was made.`, kind: 'bad' });
    const host = newHost(remote);
    openRemote({ name, host }, newWindowId(), newTitle(remote, host), { create: true, tracked });
  }

  // Swap windows until tmux's index order matches the page's tab order, so
  // prefix + digit and the next stop's saved order follow the tabs.
  function reorder(wanted) {
    tmux.run(`list-windows -F ${quote('#{window_id}\t#{window_index}\t#{window_active}')}`, (err, lines) => {
      if (err) return;
      const current = lines.filter(Boolean).map((l) => {
        const [id, index, active] = l.split('\t');
        return { id, index: Number(index), active: active === '1' };
      });
      const swaps = planSwaps(current, wanted);
      if (!swaps.length) return;
      // Swapping moves windows between indexes, and the current window is an
      // index; select the one that was current again.
      const active = current.find((w) => w.active);
      const cmds = swaps.map(([a, b]) => `swap-window -d -s ${a} -t ${b}`);
      if (active) cmds.push(`select-window -t ${active.id}`);
      tmux.runList(cmds, () => scheduleRefresh());
    });
  }

  // A resume command printed on the pane becomes a bubble. Nothing is stored.
  function noteResume(paneId, data) {
    const prev = tails.get(paneId) ?? '';
    const next = (prev + data.toString('utf8')).slice(-4000);
    tails.set(paneId, next);
    const hint = findResumeHint(next);
    if (!hint) return;
    // Used up: the next agent to leave in this pane must not be shadowed by
    // this one, still sitting in the recent text.
    tails.set(paneId, '');
    if (journaled.has(hint.command)) return;
    journaled.add(hint.command);
    tmux.run(`display -p -t ${paneId} "#{pane_current_path}"`, (err, lines) => {
      const cwd = err ? '' : lines[0];
      send({ t: 'journal', p: paneId, agent: hint.agent, command: hint.command, ...placeOf(cwd) });
    });
  }

  // A screenshot from the page: keep it on this computer, and on the machine too
  // when the pane's shell is there, then tell the page the path to type.
  function placePastedImage(msg) {
    const fail = (error) => send({ t: 'paste-path', p: msg.p, error });
    if (typeof msg.data !== 'string' || msg.data.length === 0 || msg.data.length > 16_000_000) {
      fail('That image is too large to paste.');
      return;
    }
    let local;
    try {
      local = savePastedImage(Buffer.from(msg.data, 'base64'), pasteDir());
    } catch (e) {
      fail(e.message);
      return;
    }
    const pane = view.panes.find((p) => p.id === msg.p);
    const where = view.windows.find((w) => w.id === pane?.window)?.remote;
    if (!where) {
      send({ t: 'paste-path', p: msg.p, path: local });
      return;
    }
    if (where.ended || !where.address) {
      fail('That machine is not connected, so the image was not pasted.');
      return;
    }
    let remote;
    try {
      remote = currentRemotes()[where.name];
    } catch (e) {
      fail(e.message);
      return;
    }
    if (!remote) {
      fail(`No remote "${where.name}" in ~/.dtmux.yaml, so the image was not pasted.`);
      return;
    }
    uploadPaste(remote, where.host, where.address, local).then(
      (path) => send({ t: 'paste-path', p: msg.p, path }),
      (e) => fail(e.message),
    );
  }

  // Raw bytes into a pane, bypassing tmux's key handling. xterm.js has already
  // encoded them for whatever modes the program in the pane asked for.
  // paneInputCommand() wraps send-keys in if-shell -F, which emits 2 flag-1
  // reply blocks when the condition is true and 1 when false; runLine() frames
  // it with a marker so the control-mode reply queue never shifts out of sync.
  function sendBytes(id, bytes) {
    for (let i = 0; i < bytes.length; i += SEND_CHUNK) {
      tmux.runLine(paneInputCommand(id, bytes.subarray(i, i + SEND_CHUNK)));
    }
  }
}

// Evaluate the guard in tmux at delivery time; its helper may have reconnected.
export function paneInputCommand(id, bytes) {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
  const keys = `send-keys -H -t ${id} ${hex}`;
  if (bytes.length === 1 && (bytes[0] === 3 || bytes[0] === 4))
    return `if-shell -F -t ${id} '#{&&:#{==:${WATCH_FORMAT},},#{!=:#{@dtmux_connecting},1}}' ${quote(keys)}`;
  return `if-shell -F -t ${id} '#{==:${WATCH_FORMAT},}' ${quote(keys)}`;
}

// The swap-window pairs that put `current` windows ({ id, index }) into the
// order of `wanted` (window ids). Windows `wanted` does not name keep their
// relative order after the named ones; ids tmux does not have are ignored.
export function planSwaps(current, wanted) {
  const have = new Set(current.map((w) => w.id));
  const named = [...new Set(wanted.filter((id) => have.has(id)))];
  const order = [...named, ...current.filter((w) => !named.includes(w.id)).sort((a, b) => a.index - b.index).map((w) => w.id)];
  const slots = current.map((w) => w.index).sort((a, b) => a - b);
  const at = new Map(current.map((w) => [w.index, w.id]));
  const where = new Map(current.map((w) => [w.id, w.index]));
  const swaps = [];
  order.forEach((id, i) => {
    const slot = slots[i];
    const other = at.get(slot);
    if (other === id) return;
    const from = where.get(id);
    swaps.push([id, other]);
    at.set(slot, id);
    at.set(from, other);
    where.set(id, slot);
    where.set(other, from);
  });
  return swaps;
}

// Directory, branch, commit, and dirty flag for the bubble. `dir` is all
// that comes back when the pane is not inside a git checkout.
function isDir(p) {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function placeOf(cwd) {
  const home = os.homedir();
  const dir = !cwd ? '' : cwd === home ? '~' : cwd.startsWith(home + path.sep) ? `~${cwd.slice(home.length)}` : cwd;
  const git = { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    if (!cwd) return { dir };
    execFileSync('git', ['rev-parse', '--show-toplevel'], git);
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], git).trim();
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], git).trim().slice(0, 7);
    const dirty = execFileSync('git', ['status', '--porcelain'], git).trim() !== '';
    return { dir, branch, commit, dirty };
  } catch {
    return { dir };
  }
}

// Rebuild a pane's state in a fresh terminal of the pane's exact size.
function buildInit(id, modeLine, screenLines, savedLines) {
  const [alt, cx, cy, cursorOn, keypad, mStd, mBtn, mAny, mSgr, paste, cmd] = modeLine.split('\t');
  let s = '';
  if (alt === '1') {
    // The normal screen is saved while a full-screen program runs.
    s += savedLines.join('\r\n') + '\x1b[0m\x1b[?1049h\x1b[H' + screenLines.join('\r\n');
  } else {
    s += screenLines.join('\r\n');
  }
  s += `\x1b[0m\x1b[${Number(cy) + 1};${Number(cx) + 1}H`;
  if (cursorOn === '0') s += '\x1b[?25l';
  if (keypad === '1') s += '\x1b[?1h';
  if (mStd === '1') s += '\x1b[?1000h';
  if (mBtn === '1') s += '\x1b[?1002h';
  if (mAny === '1') s += '\x1b[?1003h';
  if (mSgr === '1') s += '\x1b[?1006h';
  if (paste === '1') s += '\x1b[?2004h';
  s += kittyRestoreSequence(id, cmd);
  return s;
}
