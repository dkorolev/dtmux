// How far a tracked remote tab is, in one word and a sentence: from waiting for
// its machine to watched live. 'live' takes a connection that is there now, a
// recorder that says it runs, and nothing left to catch up with.
//
// The daemon also says what it sees in a window option, for other programs. That
// is only good while that daemon runs and the tab still names the same machine.

// Pane option by the tab's helper (bin/dtmux-remote.js): what it is at. It is a
// hint for the wording. One of an earlier version does not set it.
export const STAGE_OPTION = '@dtmux_stage';
export const STAGES = ['machine', 'making', 'connecting', 'attached', 'question', 'dropped', 'failed'];
// Window option by the daemon: see linkValue().
export const LINK_OPTION = '@dtmux_link';

const WHY = {
  helper_ended: 'The program that holds the connection of this tab has ended. Close the tab, or open it again.',
  failed: 'The machine could not be reached or made. The tab itself says why.',
  ended: 'The session on the machine has ended or was detached. The tab itself says what you can do.',
  question: 'The tab waits for a choice.',
  waiting_for_machine: 'Waiting for the machine. It has no address yet, and there is no shell.',
  making: 'The machine is being made. There is no shell yet.',
  connecting: 'Connecting to the machine.',
  dropped: 'The connection to the machine dropped. The tab is connecting again by itself.',
  offline: 'The machine cannot be reached now. dtmux tries again by itself.',
  catching_up: 'Connected. Still catching up with what was recorded on the machine.',
  starting_recorder: 'Connected. Waiting for the recorded shell to start.',
  recorder_problem: 'Connected, but the shell is not being recorded.',
  shell_ended: 'The shell on the machine has ended.',
  unknown: 'Nothing is known about the machine yet.',
  live: 'Connected to the machine.',
};
// `tab`: { dead, ended, stage, connecting, address }, as tmux has it.
// `link`: 'live' and the other states of remote-follow.js, or null when nobody follows.
// `shell`: { rec, gone, problem, catching }, what is known of the shell.
export function lifecycle(tab, link, shell = {}) {
  // The recording has a connection of its own: what is seen can be of now while
  // the tab itself is not in.
  const watched = link === 'live' && Boolean(shell.rec) && !shell.gone && !shell.problem && !shell.catching;
  const say = (state) => ({ state, reason: WHY[state], ...(watched && state !== 'live' ? { watched } : {}) });
  if (tab.dead) return say('helper_ended');
  if (tab.stage === 'failed') return say('failed');
  if (tab.ended) return say('ended');
  if (tab.stage === 'question') return say('question');
  if (tab.stage === 'making') return say('making');
  // An old helper clears its flag to ask something, also before there is a
  // machine: without an address that says nothing.
  if (!tab.address || tab.stage === 'machine') return say('waiting_for_machine');
  if (tab.stage === 'dropped') return say('dropped');
  if (tab.connecting || tab.stage === 'connecting') return say('connecting');
  if (link === 'offline') return say('offline');
  if (link === 'catching-up' || (link === 'live' && shell.catching)) return say('catching_up');
  if (link !== 'live') return say(link === null ? 'unknown' : 'connecting');
  if (shell.gone) return say('shell_ended');
  if (shell.problem) return say('recorder_problem');
  if (!shell.rec) return say('starting_recorder');
  return say('live');
}

export const linkValue = ({ link, name, host, address, shell }) =>
  JSON.stringify({ v: 1, pid: process.pid, link, name, host, address, rec: shell?.rec ?? null, gone: Boolean(shell?.gone), problem: Boolean(shell?.problem), catching: Boolean(shell?.catching) });

// Writes what the option says, so that the last thing said is what stays. Every
// write is a tmux of its own, and two at a time could end in the other order: so
// there is one at a time for a window, and then only the latest that came since.
// `write(window, value, signal)` -> a promise.
export function makeLinkWriter(write) {
  const windows = new Map(); // window id -> { wanted, written, writing }, the first two as [uid, value]
  const stop = new AbortController();
  const same = (a, b) => a?.[0] === b?.[0] && a?.[1] === b?.[1];
  async function run(id, w) {
    while (!stop.signal.aborted && w.wanted && !same(w.wanted, w.written)) {
      const mine = w.wanted;
      w.written = null; // not known until it is done
      try {
        await write(id, mine[1], stop.signal);
        w.written = mine;
      } catch {
        if (same(w.wanted, mine)) break; // it is said again with the next look
      }
    }
    w.writing = null;
    if (!w.wanted) windows.delete(id);
  }
  return {
    // `uid`: the tab in it. Another one in a window with that ID is told anew.
    say(id, uid, value) {
      if (stop.signal.aborted) return;
      let w = windows.get(id);
      if (!w) windows.set(id, (w = { wanted: null, written: null, writing: null }));
      w.wanted = [uid, value];
      if (!w.writing && !same(w.wanted, w.written)) w.writing = run(id, w);
    },
    // The other windows are gone: nothing that waits is written to them.
    only(ids) {
      for (const [id, w] of windows) {
        if (ids.has(id)) continue;
        w.wanted = null;
        if (!w.writing) windows.delete(id);
      }
    },
    // Ends the write under way, so that it cannot come after those of the next daemon.
    async close() {
      const writing = [...windows.values()].map((w) => w.writing);
      stop.abort();
      await Promise.all(writing);
      windows.clear();
    },
  };
}
