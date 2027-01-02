// What is open, written down every little while, for when dtmux cannot write
// it down at the end: a crash, power loss, or a reboot where tmux is gone
// before the daemon can list its windows (at shutdown everything gets
// SIGTERM at once). The next start then offers those windows as dotted tabs,
// as a gentle stop would have.
//
// ~/.dtmux/live-windows.json: { version: 1, at, tmuxPid, live: [ saveOnStop items ] }
// A clean full stop removes it; a soft restart leaves it (tmux runs on).
// Coding agents cannot be asked for their resume line here (that means
// closing them), so their resume command comes from their command line
// alone (see agent-resume.js): their latest session, same flags.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { TMUX_BIN, readArgs } from './tmux-control.js';
import { STATE_DIR, ensureStateDir, keepPrivate } from './paths.js';
import { ID_OPTION } from './saved-windows.js';
import { sessionPanes } from './pane-info.js';
import { resumeCommand } from './agent-resume.js';
import { recordBranches } from './git-branch.js';
import { REMOTE_FORMAT, parseRemote } from './remotes.js';
import { WATCH_FORMAT, parseWatch } from './tmux-watch.js';
import { TRACK_FORMAT } from './tracker.js';
import { listPanes, panesOf, trackedOf, windowAgent } from './window-panes.js';
import { journal } from './debug-journal.js';

export const SNAPSHOT_FILE = path.join(STATE_DIR, 'live-windows.json');

export const LIVE_FORMAT = [
  '#{session_name}',
  '#{window_index}',
  `#{${ID_OPTION}}`,
  '#{automatic-rename}',
  '#{window_id}',
  '#{pane_current_path}',
  REMOTE_FORMAT,
  WATCH_FORMAT,
  TRACK_FORMAT,
  '#{window_name}',
].join('\t');

// `list-windows -a -F LIVE_FORMAT` output -> saveOnStop items. `agents`:
// pane id -> { window, active, dir, agent, command }, the agent to resume
// there; `windows`: listPanes' map (window-panes.js), for every pane.
// Parse without starting any processes. recordBranches fills in branches.
export function parseLive(out, agents = new Map(), windows = new Map()) {
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [session, index, id, auto, windowId, paneDir, remote, watchVal, tracked, ...name] = line.split('\t');
      const where = parseRemote(remote);
      const win = windows.get(windowId) ?? { panes: [...agents.values()].filter((a) => a.window === windowId).map((a) => ({ id: a.pane, active: a.active })) };
      const agent = windowAgent(win, agents);
      const dir = agent?.dir || paneDir;
      const watch = parseWatch(watchVal);
      return {
        session,
        index: Number(index),
        id,
        autoName: auto === '1',
        dir,
        branch: null,
        agent: agent?.command ? { name: agent.agent, command: agent.command } : null,
        remote: where,
        watch,
        name: name.join('\t'),
        ...(where && tracked === '1' ? { tracked: true } : {}),
        ...(where || watch ? {} : { ...panesOf(windows.get(windowId), agents), ...trackedOf(tracked === '1', windows.get(windowId)) }),
      };
    });
}

const run = (...args) =>
  new Promise((resolve) => execFile(TMUX_BIN, readArgs(...args), { timeout: 5000 }, (err, out) => resolve(err ? null : out)));

// The agents running now, from `ps`, per pane.
async function runningAgents(sessions) {
  const agents = new Map();
  for (const s of sessions) {
    // This is background work. Give ps more time than a tooltip or close
    // request so a busy machine doesn't lose its agents' resume commands.
    const panes = await new Promise((resolve) =>
      sessionPanes(TMUX_BIN, readArgs, s, (err, list) => resolve(err ? [] : list), { psTimeout: 8000 }),
    );
    for (const p of panes) {
      if (!p.running?.agent) continue;
      const command = resumeCommand(p.running.agent, p.running.args, null);
      if (command) agents.set(p.id, { pane: p.id, window: p.window, active: p.active, dir: p.path, agent: p.running.agent, command });
    }
  }
  return agents;
}

let lastSnapshotSig = null;

// Write the snapshot now. Resolves to the number of windows, or null when
// tmux is not running (the file is then left as it was).
export async function writeSnapshot(stopping = () => false) {
  const started = performance.now();
  const pid = (await run('display', '-p', '#{pid}'))?.trim();
  const sessions = (await run('list-sessions', '-F', '#{session_name}'))?.split('\n').filter(Boolean);
  if (!pid || !sessions) {
    if (lastSnapshotSig !== 'no-tmux') {
      lastSnapshotSig = 'no-tmux';
      journal('snapshot.skipped', { reason: 'no-tmux', hasPid: Boolean(pid), hasSessions: Boolean(sessions) });
    }
    return null;
  }
  const out = await run('list-windows', '-a', '-F', LIVE_FORMAT);
  if (out === null) {
    journal('snapshot.skipped', { reason: 'list-windows-failed', tmuxPid: pid, sessions });
    return null;
  }
  const agents = await runningAgents(sessions);
  const live = parseLive(out, agents, await listPanes(TMUX_BIN, readArgs));
  await recordBranches(live);
  // A clean stop may have already removed the snapshot while Git ran.
  if (stopping()) return null;
  ensureStateDir();
  const tmp = `${SNAPSHOT_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, at: new Date().toISOString(), tmuxPid: pid, live }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, SNAPSHOT_FILE);
  keepPrivate(SNAPSHOT_FILE);
  const sig = `${pid}|${sessions.join(',')}|${live.map((w) => `${w.session}:${w.id || w.name}`).join(',')}`;
  if (sig !== lastSnapshotSig) {
    lastSnapshotSig = sig;
    journal('snapshot.write', {
      tmuxPid: pid,
      sessionCount: sessions.length,
      windowCount: live.length,
      agentCount: agents.size,
      elapsedMs: Math.round(performance.now() - started),
    });
  }
  return live.length;
}

export function readSnapshot() {
  try {
    const data = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
    return data?.version === 1 && Array.isArray(data.live) ? data : null;
  } catch {
    return null;
  }
}

export function dropSnapshot() {
  try {
    fs.unlinkSync(SNAPSHOT_FILE);
  } catch {}
}
