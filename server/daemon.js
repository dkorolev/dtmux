// The long-running dtmux process, started detached by `dtmux start`.
//
// On SIGTERM, SIGINT or the page's Restart button it shuts down gently: it saves
// every tmux window's name and directory (see saved-windows.js), closes browser
// connections, stops its own tmux server (`tmux -L dtmux kill-server`, which
// sends SIGHUP to the shells in its panes), removes its pid file and exits.
// The next start begins with fresh tmux sessions and offers the saved windows
// as dotted tabs. A restart does the same and then starts a new daemon on the
// same port, running the code as it is on disk now (the binary itself, when
// this process is the single binary). A soft restart starts the new daemon
// without touching tmux: sessions, windows and shells keep running and pages
// reattach to them.
//
// Every 30 s it also writes down what is open (live-snapshot.js), so that a
// stop that could not save (a crash, power loss, tmux gone first at a
// reboot) still brings the windows back as dotted tabs on the next start.
import fs from 'node:fs';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { isSea } from 'node:sea';
import { startServer, HOST, DEFAULT_SESSION } from './app.js';
import { TMUX_BIN, TMUX_SOCKET, readArgs, tmuxArgs } from './tmux-control.js';
import { PID_FILE, STATE_DIR, LOG_FILE, HANDOVER_FILE, HTTPS_FILE, tightenState, writePrivate } from './paths.js';
import { loadConfig } from './config.js';
import { keepHttps, lastingHttps } from './tls-cert.js';
import { exportKitty, importKitty } from './kitty-tracker.js';
import { saveOnStop, allSaved } from './saved-windows.js';
import { closeAgents } from './agent-close.js';
import { LIVE_FORMAT, parseLive, writeSnapshot, readSnapshot, dropSnapshot } from './live-snapshot.js';
import { listPanes, agentsByPane } from './window-panes.js';
import { startTracker } from './tracker.js';
import { createPaneWatcher } from './pane-watcher.js';
import { recordBranches } from './git-branch.js';
import { sweepMachines, SWEEP_MS } from './machine-sweep.js';
import { daemonSpawn } from './locate.js';
import { maybeHandoffToBinary } from './binary-handoff.js';
import { journal, errorInfo, installProcessErrorJournal, memoryStats } from './debug-journal.js';
import { bakedCommit, gitCommit } from './assets.js';

const port = Number(process.argv[2]);
const restarted = process.argv[3] === '--restarted';
if (!Number.isInteger(port)) {
  console.error(`usage: ${isSea() ? 'dtmux --daemon' : 'daemon.js'} <port>   (run \`dtmux start\` instead)`);
  process.exit(2);
}
// Before anything else, so a hand-over file written by the daemon we are
// replacing is still there for the binary we start.
if (maybeHandoffToBinary()) process.exit(0);

// Bump only for a change a newer daemon could not read. Readers take the
// sections they know and skip the rest, so adding a section needs no bump;
// an unknown version is ignored, which costs only what it would have carried.
const HANDOVER_VERSION = 1;

process.title = 'dtmux';
const log = (msg) => console.log(`${new Date().toISOString()} [${process.pid}] ${msg}`);
installProcessErrorJournal(log);
journal('daemon.start', {
  port,
  restarted,
  sea: isSea(),
  commit: bakedCommit() ?? gitCommit(),
  nodeVersion: process.version,
  tmuxBin: TMUX_BIN,
  tmuxSocket: TMUX_SOCKET,
  session: DEFAULT_SESSION,
  stateDir: STATE_DIR,
  savedWindows: allSaved().length,
  ...memoryStats(),
});

let server, wss, tracker;
let stopping = false;

// Not top-level await: the single binary's bundle is CommonJS. The snapshot
// and signal handlers below are registered at once; the first snapshot is
// not due for 30 s, which is after this has either listened or exited.
async function listen() {
  takeHandOver();
  recoverSnapshot();
  // After a restart the old daemon has just let go of the port; give the OS a
  // moment if it has not caught up.
  const { conf: https, fromConfig } = lastingHttps({ load: () => loadConfig().https, file: HTTPS_FILE, log });
  for (let tries = 0; ; tries++) {
    try {
      ({ server, wss } = await startServer({
        port,
        https,
        log,
        onStop: () => shutdown('Stop'),
        onRestart: () => shutdown('Restart button', { restart: true }),
        onSoftRestart: () => shutdown('Soft restart button', { restart: true, soft: true }),
      }));
      break;
    } catch (err) {
      if (restarted && err.code === 'EADDRINUSE' && tries < 50) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      journal('daemon.listen.error', { host: HOST, port, tries, error: errorInfo(err) });
      log(`cannot listen on ${HOST}:${port}: ${err.message}`);
      process.exit(1);
    }
  }
  tracker = startTracker({ createWatcher: createPaneWatcher, log });
  tightenState();
  writePrivate(PID_FILE, JSON.stringify({ pid: process.pid, port }) + '\n');
  if (fromConfig) keepHttps({ conf: https, file: HTTPS_FILE, write: writePrivate });
  journal('daemon.listening', { host: HOST, port, tmuxSocket: TMUX_SOCKET, session: DEFAULT_SESSION });
  log(`listening on http://${HOST}:${port}/  (tmux -L ${TMUX_SOCKET}, session "${DEFAULT_SESSION}")`);
}

listen().catch((err) => {
  journal('daemon.fatal', { error: errorInfo(err) });
  log(err.stack || err.message);
  process.exit(1);
});

function shutdown(signal, { restart = false, soft = false } = {}) {
  if (stopping) return;
  if (!server) {
    process.exit(0);
    return;
  }
  stopping = true;
  journal('daemon.shutdown', { signal, restart, soft, wsClients: wss?.clients?.size ?? 0, ...memoryStats() });
  log(`${signal}: stopping`);
  // Never hang on the way out.
  setTimeout(() => {
    journal('daemon.shutdown.timeout', { signal, restart, soft });
    log('shutdown took too long, exiting');
    process.exit(1);
  }, 15000).unref(); // closing coding agents takes up to ~6 s of it

  // Stop listening first: a page reconnecting now must not reach this
  // daemon, which is about to take its tmux down (and, on a restart, must
  // reach the next one instead).
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeIdleConnections?.();
  for (const ws of wss.clients) ws.close(1001, restart ? 'dtmux restarting' : 'dtmux stopping');
  // Summaries stop here; the recorders are tmux's children and go on.
  const trackerClosed = tracker?.close();
  if (soft) {
    // tmux stays up; only this process goes. Pages' tmux clients detach
    // as their sockets close.
    handOver(() => {
      removePidFile();
      server.closeAllConnections?.();
      Promise.all([closed, trackerClosed]).then(() => {
        startAgain();
        log('stopped (soft restart: tmux left running)');
        process.exit(0);
      });
    });
    return;
  }
  saveWindows(() => execFile(TMUX_BIN, tmuxArgs('kill-server'), (err, _out, stderr) => {
    // "no server running" just means no tmux session was ever opened.
    if (err && !/no server running|error connecting/i.test(stderr)) log(`tmux kill-server: ${stderr.trim() || err.message}`);
    else log(`tmux server "${TMUX_SOCKET}" stopped`);
    removePidFile();
    server.closeAllConnections?.();
    Promise.all([closed, trackerClosed]).then(() => {
      if (restart) startAgain();
      log('stopped');
      process.exit(0);
    });
  }));
}

function removePidFile() {
  try {
    const cur = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    if (cur.pid === process.pid) fs.unlinkSync(PID_FILE);
  } catch {}
}

// What a soft restart passes on: the panes' kitty keyboard flags, which tmux
// cannot report. Tied to the tmux server's pid, since pane ids start over
// with a new server.
function handOver(done) {
  execFile(TMUX_BIN, tmuxArgs('display', '-p', '#{pid}'), (err, out) => {
    const kitty = exportKitty();
    try {
      if (!err) writePrivate(HANDOVER_FILE, JSON.stringify({ version: HANDOVER_VERSION, tmuxPid: out.trim(), kitty }) + '\n');
      journal('daemon.handover.write', { ok: !err, tmuxPid: err ? null : out.trim(), kittyCount: kitty.length, error: err ? err.message : null });
    } catch (e) {
      journal('daemon.handover.write', { ok: false, error: errorInfo(e) });
      log(`could not write the hand-over: ${e.message}`);
    }
    done();
  });
}

// Before any page connects, so the first snapshots already carry the flags.
function takeHandOver() {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(HANDOVER_FILE, 'utf8'));
    fs.unlinkSync(HANDOVER_FILE);
  } catch {
    return;
  }
  let tmuxPid = '';
  try {
    tmuxPid = execFileSync(TMUX_BIN, tmuxArgs('display', '-p', '#{pid}'), { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {}
  if (!tmuxPid || tmuxPid !== data?.tmuxPid) {
    journal('daemon.handover.take', { matched: false, currentTmuxPid: tmuxPid || null, handoverTmuxPid: data?.tmuxPid ?? null });
    return; // tmux restarted since: the pane ids mean other panes now
  }
  if ((data.version ?? 1) !== HANDOVER_VERSION) {
    journal('daemon.handover.take', { matched: false, badVersion: data.version });
    log(`ignoring a hand-over of version ${data.version}`);
    return;
  }
  importKitty(data.kitty);
  journal('daemon.handover.take', { matched: true, tmuxPid, kittyCount: data.kitty?.length ?? 0 });
  log(`picked up kitty keyboard state for ${data.kitty?.length ?? 0} pane(s) from the previous daemon`);
}

// The next daemon: same port, same environment, its output to the log.
function startAgain() {
  try {
    const out = fs.openSync(LOG_FILE, 'a');
    const [exec, args] = daemonSpawn(port, { restarted: true });
    const child = spawn(exec, args, {
      cwd: process.cwd(),
      detached: true,
      stdio: ['ignore', out, out],
      env: process.env,
    });
    child.unref();
    journal('daemon.start-again', { childPid: child.pid });
    log(`restarting as pid ${child.pid}`);
  } catch (err) {
    journal('daemon.start-again', { error: errorInfo(err) });
    log(`could not start again: ${err.message}`);
  }
}

// Every window of every session, written down before tmux goes away: its
// directory and git branch, and, for a coding agent, how to resume it. The
// agents are closed first so they print their resume lines (agent-close.js).
async function saveWindows(done) {
  const sessions = await new Promise((resolve) =>
    execFile(TMUX_BIN, readArgs('list-sessions', '-F', '#{session_name}'), (err, out) =>
      resolve(err ? [] : out.split('\n').filter(Boolean)),
    ),
  );
  const found = (await Promise.all(sessions.map((s) => closeAgents(s, { log }).catch(() => [])))).flat();
  const agents = agentsByPane(found); // pane id -> the agent to resume there
  if (agents.size) log(`closed ${agents.size} coding agent(s) to resume later`);
  const windows = await listPanes(TMUX_BIN, readArgs);
  execFile(TMUX_BIN, readArgs('list-windows', '-a', '-F', LIVE_FORMAT), async (err, out, stderr) => {
    let live = [];
    let usedSnapshot = false;
    if (err) {
      if (!/no server running|error connecting/i.test(stderr)) log(`list-windows: ${stderr.trim() || err.message}`);
      // tmux went first (at shutdown everything is told to stop at once):
      // what was open a moment ago will do.
      const snap = readSnapshot();
      if (snap?.live.length) {
        live = snap.live;
        usedSnapshot = true;
        log(`tmux is gone; saving the ${live.length} window(s) open at ${snap.at}`);
      }
    }
    try {
      if (!err) {
        live = parseLive(out, agents, windows);
        await recordBranches(live);
      }
      const savedCount = saveOnStop(live);
      journal('daemon.save-windows', { sessions, closedAgents: agents.size, liveCount: live.length, savedCount, usedSnapshot });
      log(`saved ${savedCount} window(s) for later (${live.length} were open)`);
      dropSnapshot();
    } catch (e) {
      journal('daemon.save-windows', { sessions, liveCount: live.length, usedSnapshot, error: errorInfo(e) });
      log(`could not save windows: ${e.message}`);
    }
    done();
  });
}

// After a stop that saved nothing (a crash, power loss): if the tmux server
// the snapshot describes is gone, its windows become dotted tabs.
function recoverSnapshot() {
  const snap = readSnapshot();
  if (!snap) return;
  let pid = '';
  try {
    pid = execFileSync(TMUX_BIN, tmuxArgs('display', '-p', '#{pid}'), { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {}
  if (pid && pid === snap.tmuxPid) {
    journal('daemon.snapshot.recover', { recovered: false, reason: 'tmux-still-running', tmuxPid: pid, liveCount: snap.live.length });
    return; // still running (a soft restart): nothing was lost
  }
  try {
    const savedCount = saveOnStop(snap.live);
    journal('daemon.snapshot.recover', { recovered: true, snapAt: snap.at, snapTmuxPid: snap.tmuxPid, currentTmuxPid: pid || null, liveCount: snap.live.length, savedCount });
    log(`dtmux did not stop cleanly; ${savedCount} window(s) saved from the snapshot of ${snap.at}`);
    dropSnapshot();
  } catch (e) {
    journal('daemon.snapshot.recover', { recovered: false, error: errorInfo(e) });
    log(`could not recover the snapshot: ${e.message}`);
  }
}

// Keep the snapshot fresh while running.
const SNAPSHOT_MS = 30000;
let snapshotBusy = false;
setInterval(async () => {
  if (stopping || snapshotBusy) return;
  snapshotBusy = true;
  try {
    await writeSnapshot(() => stopping);
  } catch (e) {
    journal('daemon.snapshot.error', { error: errorInfo(e) });
    log(`snapshot: ${e.message}`);
  }
  snapshotBusy = false;
}, SNAPSHOT_MS).unref();

// Delete remote machines no tab stands for any more (see machine-sweep.js).
let sweepBusy = false;
setInterval(async () => {
  if (stopping || sweepBusy) return;
  sweepBusy = true;
  try {
    await sweepMachines(log);
  } catch (e) {
    journal('daemon.sweep.error', { error: errorInfo(e) });
    log(`machine sweep: ${e.message}`);
  }
  sweepBusy = false;
}, SWEEP_MS).unref();

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => {}); // detached; a closing terminal is not a reason to stop
// `dtmux restart`: a soft restart, tmux left running.
process.on('SIGUSR2', () => shutdown('SIGUSR2', { restart: true, soft: true }));
