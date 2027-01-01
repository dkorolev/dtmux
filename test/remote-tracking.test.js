// Tracked remote tabs, against a machine that is a directory and a tmux
// server of its own here, behind an `ssh` that runs its command in them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const root = fs.mkdtempSync('/tmp/dtmux-rt-'); // short: tmux sockets are in it
const home = path.join(root, 'machine');
const socket = `dtmux-test-remote-${process.pid}`;
fs.mkdirSync(home);
fs.writeFileSync(path.join(root, 'config.yaml'), 'remotes:\n  demo:\n    kind: vm-ctl\n    controller: [no-such-controller]\n    seed: /nowhere\n    plan: p\n  own:\n    kind: vm-ctl\n    controller: [no-such-controller]\n    seed: /nowhere\n    plan: p\n    attach: tmux attach\n  box:\n    kind: devbox-ctl\n    controller: [no-such-controller]\n    address: example.invalid\n');
fs.writeFileSync(path.join(root, 'ssh'), `#!/bin/sh
[ -e ${root}/down ] && exit 255
for last; do :; done
echo $$ >> ${root}/pids
unset TMUX TMUX_PANE
export HOME=${home} TMUX_TMPDIR=${root} SHELL=/bin/sh PS1='vm$ '
cd
[ "$1" = -t ] && exec python3 -c 'import pty, sys; sys.exit(pty.spawn(["sh", "-c", sys.argv[1]]) >> 8)' "$last"
exec sh -c "$last"
`, { mode: 0o700 });
Object.assign(process.env, { PATH: `${root}:${process.env.PATH}`, DTMUX_CONFIG: path.join(root, 'config.yaml'), DTMUX_STATE_DIR: path.join(root, 'state'), DTMUX_TMUX_SOCKET: socket, DTMUX_TMUX_BIN: 'tmux', SHELL: '/bin/sh' });

const { createPaneWatcher } = await import('../server/pane-watcher.js');
const { trackedAttach, REMOTE_REC, newRecording, INSTALL, installInput } = await import('../server/remote-recording.js');
const { canTrack, pageRemotes, DEFAULT_ATTACH } = await import('../server/remote-config.js');
const { currentRemotes, remoteCommand } = await import('../server/remotes.js');
const { startTracker, trackStatus } = await import('../server/tracker.js');
const { addSaved, savedFor, takeSaved } = await import('../server/saved-windows.js');
const { listCasts } = await import('../server/cast-reader.js');
const { RECORDINGS_DIR } = await import('../server/paths.js');
const { isStale, tabBadge } = await import('../public/tab-summary.js');

const has = (cmd, arg) => spawnSync(cmd, [arg]).status === 0;
const skip = !has('tmux', '-V') || !has('python3', '--version');
const machineEnv = { ...process.env, HOME: home, TMUX_TMPDIR: root, SHELL: '/bin/sh', PS1: 'vm$ ' };
delete machineEnv.TMUX;
const there = (...args) => execFileSync('tmux', args, { env: machineEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const here = (...args) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const until = async (what, fn, ms = 25000) => {
  for (const end = Date.now() + ms; ; ) {
    let got;
    try {
      got = await fn();
    } catch {}
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(trackStatus('remote-uid'))}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const disconnect = () => {
  fs.writeFileSync(path.join(root, 'down'), '');
  for (const pid of fs.readFileSync(path.join(root, 'pids'), 'utf8').split('\n').filter(Boolean)) {
    try {
      process.kill(Number(pid));
    } catch {}
  }
};
test.after(() => {
  spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' });
  spawnSync('tmux', ['kill-server'], { env: machineEnv, stdio: 'ignore' });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('only a machine of the tab’s own, with dtmux’s attach, can be tracked; saving keeps it', () => {
  const remotes = currentRemotes();
  assert.deepEqual(['demo', 'own', 'box'].map((n) => canTrack(remotes[n])), [true, false, false]);
  assert.equal(canTrack(undefined), false);
  assert.deepEqual(pageRemotes(remotes).map((r) => r.trackable), [true, false, false]);
  assert.match(newRecording(), REMOTE_REC);
  assert.throws(() => trackedAttach('x; rm'));
  assert.ok(!DEFAULT_ATTACH.includes('dtmux_rec'), 'ordinary tabs attach as before');
  assert.match(remoteCommand({ name: 'demo', host: 'h' }, { create: true, tracked: true }), / demo h --new --tracked$/);
  assert.match(remoteCommand({ name: 'demo', host: 'h' }), / demo h $|demo h$/);
  addSaved('s', { id: 'a', name: 'a', dir: '/', tracked: true, remote: { name: 'demo', host: 'h' } });
  addSaved('s', { id: 'b', name: 'b', dir: '/', remote: { name: 'demo', host: 'i' } });
  assert.deepEqual(savedFor('s').map((e) => e.tracked), [true, undefined]);
  takeSaved('s', 'a');
  takeSaved('s', 'b');
});

const screenOf = (output) => `guest$ make\n${output}\nguest$`;
// A tab whose machine says what it is told to, to one daemon after another.
// `fn({ daemon, moment, now, rec, skewed })`, `skewed(ms)`: then on its clock.
async function scripted(uid, fn) {
  const rec = '0-1700000000-1';
  const bin = path.join(root, `bin-${uid}`);
  fs.mkdirSync(bin);
  const json = (t, more) => JSON.stringify({ t, rec, ...more });
  // Its clock seems to go wrong from one connection to the next.
  let skew = 0;
  const clock = () => Date.now() + skew;
  const moment = (seq, output, at) => json('moment', { seq, why: 'rest', at, command: 'bash', text: screenOf(output) });
  const now = (output, last, whole = true) => json('now', { at: clock(), command: 'bash', text: whole ? screenOf(output) : output, output: last, recording: true, gone: false });
  // What the machine says to a daemon: what it noted, and a second later the screen.
  const say = (...lines) => `cat <<'END'\n${lines.join('\n')}\nEND\n`;
  const answer = (noted, seen) => fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\n${say(JSON.stringify({ t: 'hello', v: 1, now: clock() }), json('rec', { lost: false }), ...noted, json('synced'))}sleep 1\n${say(seen, json('live'))}exec sleep 30\n`, { mode: 0o700 });
  const stored = () => fs.readFileSync(path.join(RECORDINGS_DIR, uid, 'summaries.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  here('-f', '/dev/null', 'new-session', '-d', '-s', uid, 'exec cat', ';', 'set-option', '-w', '@dtmux_id', uid, ';', 'set-option', '-w', '@dtmux_remote', 'demo/vm2', ';', 'set-option', '-w', '@dtmux_remote_addr', 'example.invalid', ';', 'set-option', '-w', '@dtmux_tracked', '1');
  let tracker;
  // What a daemon has told once it is done, and what it shows as of now.
  const daemon = async (noted, seen) => {
    skew = 7000 - skew;
    answer(noted, seen);
    tracker = startTracker({ createWatcher: (o) => createPaneWatcher({ ...o, model: 'off' }) });
    await until('the screen', () => trackStatus(uid)?.machine.state === 'live');
    await new Promise((r) => setTimeout(r, 1500));
    const { state, summary, history } = trackStatus(uid);
    await tracker.close();
    tracker = null;
    return { state, summary, shown: history.length, rows: stored() };
  };
  // `ms` here, as the clock of the next connection will have it.
  const skewed = (ms) => ms + 7000 - skew;
  try {
    await fn({ daemon, moment, now, rec, skewed });
  } finally {
    await tracker?.close();
    here('kill-session', '-t', uid);
    process.env.PATH = PATH;
  }
}

test('what is still on the screen is not told again after the past, by this daemon or the next, and what is new is', { skip, timeout: 60_000 }, () => scripted('late-uid', async ({ daemon, moment, now, skewed }) => {
  const began = Date.now() - 60_000;
  const [failed, other] = ['Error: disk full', 'Error: no such target'];
  const first = await daemon([moment(1, failed, began)], now(failed, began - 2000));
  assert.equal(first.rows.length, 1, JSON.stringify(first.rows));
  assert.deepEqual([first.state, first.summary, first.shown], ['error', `Ran make. Output was ${failed}.`, 1]);
  const { screen: mark, seen, ...row } = first.rows[0];
  assert.match(mark, /^[\da-f]{32}$/);
  assert.equal(seen, began);
  assert.deepEqual(Object.keys(row).sort(), ['at', 'model', 'moment', 'rec', 'state', 'summary']);

  for (let i = 0; i < 2; i++) assert.deepEqual(await daemon([], now(failed, began - 2000)), first, 'nor by the next ones');
  // The same again on the screen, and it ran since.
  const again = await daemon([], now(failed, began + 1));
  assert.deepEqual(again.rows.map((e) => [e.moment, e.summary]), [[1, first.summary], [undefined, first.summary]]);
  // Something else went wrong, and was noted.
  await new Promise((r) => setTimeout(r, 2500));
  const noted = skewed(Date.now());
  const changed = await daemon([moment(2, other, noted)], now(other, noted - 1000));
  assert.deepEqual([changed.rows.length, changed.summary], [3, `Ran make. Output was ${other}.`]);
  assert.deepEqual(await daemon([], now(other, noted - 1000)), changed);
  // And over, which only the screen says.
  const over = await daemon([], now('Done.', noted + 9000));
  assert.deepEqual([over.rows.length, over.state], [4, 'idle'], JSON.stringify(over.rows));
}));

test('another failure right after one that was seen live is told, and the one that was seen is not told twice', { skip, timeout: 60_000 }, () => scripted('two-uid', async ({ daemon, moment, now, rec, skewed }) => {
  const [failed, other] = ['Error: disk full', 'Error: no such target'];
  // Seen live before the prompt is back. The rules have the same words for both.
  const began = Date.now() - 1000;
  const seen = await daemon([], now(`guest$ make\n${failed}`, skewed(began), false));
  assert.deepEqual(seen.rows.map((e) => e.summary), ['The command reported an error.']);
  // The machine noted that one with its prompt, and the other one 2 s later. dtmux
  // was gone by then.
  const { at } = seen.rows[0];
  const own = (ms) => moment(1, failed, skewed(ms));
  // Its own moment is not told. The screen, with the prompt back, says how it came out.
  const whole = [[undefined, 'The command reported an error.'], [undefined, `Ran make. Output was ${failed}.`]];
  const back = await daemon([own(at + 500)], now(failed, skewed(began)));
  assert.deepEqual(back.rows.map((e) => [e.moment, e.summary]), whole);
  assert.equal(back.rows[1].source, back.rows[0].source, 'of the same screen');
  const both = await daemon([own(at + 500), moment(2, other, skewed(at + 2000))], now(other, skewed(at + 1000)));
  assert.deepEqual(both.rows.map((e) => [e.moment, e.summary]), [...whole, [2, `Ran make. Output was ${other}.`]]);
  assert.equal(both.summary, `Ran make. Output was ${other}.`);
  assert.deepEqual(await daemon([], now(other, skewed(at + 1000))), both, 'nor by the next daemon');
  // A hash tells them apart. What was on the screen is not kept.
  assert.match(both.rows[0].source, /^[\da-f]{32}$/);
  const { source, ...row } = both.rows[0];
  assert.deepEqual(row, { at, state: 'error', summary: 'The command reported an error.', model: 'rules', rec });
}));

test('offline work on the machine is caught up with, once, in order, and before what is there now', { skip, timeout: 170_000 }, async () => {
  const uid = 'remote-uid';
  const stored = () => fs.readFileSync(path.join(RECORDINGS_DIR, uid, 'summaries.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const position = () => JSON.parse(fs.readFileSync(path.join(trackStatus(uid).dir, 'position.json'), 'utf8')).seq;
  const type = (line) => there('send-keys', '-t', 'dtmux', line, 'Enter');
  const start = () => startTracker({ createWatcher: (o) => createPaneWatcher({ ...o, model: 'off' }), retryDelay: () => 400 });
  execFileSync('sh', ['-c', INSTALL], { env: machineEnv, input: installInput() });
  const open = remoteCommand({ name: 'demo', host: 'vm1', address: 'example.invalid' }, { tracked: true });
  here('-f', '/dev/null', 'new-session', '-d', '-s', 'local', '-x', '90', '-y', '30', open, ';',
    'set-option', '-w', '@dtmux_id', uid, ';', 'set-option', '-w', '@dtmux_remote', 'demo/vm1', ';', 'set-option', '-w', '@dtmux_tracked', '1', ';', 'set-option', '-p', '@dtmux_connecting', '1');
  let tracker = start();
  try {
    // Its tmux is gone, says the tab, and waits to be told to start another.
    await until('the question in the tab', () => here('capture-pane', '-p', '-t', 'local').includes('Press Enter'));
    await until('the page to say so', () => trackStatus(uid)?.machine?.state === 'question');
    here('send-keys', '-t', 'local', 'Enter');
    await until('a live stream', () => trackStatus(uid)?.link?.state === 'live' && trackStatus(uid).recording);
    const { dir } = trackStatus(uid);
    const rec = path.basename(dir);
    const far = path.join(home, '.dtmux/tracked', rec);
    assert.equal(there('show', '-pv', '-t', 'dtmux', '@dtmux_rec'), rec);
    // From its first byte: the first prompt, with nothing drawn before it. It
    // can come in pieces, and the size of the window in between.
    const began = () => fs.readFileSync(listCasts(far)[0].file, 'utf8').split('\n').slice(1, -1).map(JSON.parse).filter(([, kind]) => kind === 'o').slice(0, 5).map(([, , data]) => data).join('');
    await until('the first prompt', () => /[$#%] /.test(began()));
    assert.ok(!fs.readFileSync(listCasts(far)[0].file, 'utf8').includes('dtmux_redraw'));

    disconnect();
    await until('it to be noticed', () => trackStatus(uid).link.state === 'offline');
    assert.equal(trackStatus(uid).recording, false);
    // One line, gone at once: nobody could have seen it on the screen.
    type("printf 'Lisbon invoices were sent\\n'; clear");
    await new Promise((r) => setTimeout(r, 2500));
    type("clear; printf '17 tests passed\\nAlpine caf\\303\\251 report is ready\\n'");
    await new Promise((r) => setTimeout(r, 2500));
    type("clear; printf 'Publish Madrid receipts? [y/N] '; read answer");
    await until('the question', () => fs.readdirSync(far).some((n) => /^moments/.test(n) && /Madrid receipts\? \[y\/N\]"/.test(fs.readFileSync(path.join(far, n), 'utf8'))));
    fs.rmSync(path.join(root, 'down'));

    await until('the question here', () => trackStatus(uid).state === 'waiting' && trackStatus(uid).link.state === 'live');
    const find = (list, what) => list.findIndex((e) => what.test(e.summary));
    const list = await until('the whole story', () => stored().at(-1).state === 'waiting' && stored());
    const [lisbon, alpine, madrid] = [/Lisbon invoices were sent/, /Alpine café report is ready/, /Madrid receipts\?/].map((what) => find(list, what));
    assert.ok(lisbon >= 0 && alpine > lisbon && madrid > alpine, JSON.stringify(list.map((e) => e.summary)));
    assert.equal(list.filter((e) => /Madrid receipts\?/.test(e.summary)).length, 1, JSON.stringify(list, null, 1));
    assert.ok(!list.some((e) => e.state === 'unavailable' || /Last output: clear;/.test(e.summary)), JSON.stringify(list, null, 1));
    assert.deepEqual(list.map((e) => e.at), list.map((e) => e.at).sort((a, b) => a - b));
    // The link is live before what happened meanwhile is told, and the machine after.
    await until('the machine to be watched again', () => !isStale(trackStatus(uid)));
    assert.equal(tabBadge(trackStatus(uid)).text, 'Waiting');

    const same = () => listCasts(far).every(({ number, file }) => fs.readFileSync(file).equals(fs.readFileSync(path.join(dir, path.basename(file)))) && number);
    await until('the same files here', same);
    assert.ok(listCasts(dir).some(({ file }) => fs.readFileSync(file, 'utf8').includes('Alpine café report is ready')));
    await until('tmux to say so', () => JSON.parse(here('show', '-wqv', '-t', 'local', '@dtmux_link')).link === 'live');

    // A new daemon tells nothing a second time.
    await until('it to be done', () => position() >= list.at(-1).moment || position() > 2);
    const before = stored().length;
    await tracker.close();
    tracker = start();
    await until('live again', () => trackStatus(uid)?.link?.state === 'live' && trackStatus(uid).state === 'waiting');
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(stored().length, before, JSON.stringify(stored().slice(before)));
    assert.equal(path.basename(trackStatus(uid).dir), rec);
    assert.ok(same());

    // Another shell on it is another recording, and the first one has ended.
    const replaced = async (old) => {
      here('respawn-pane', '-k', '-t', 'local', open);
      here('set-option', '-p', '-t', 'local', '@dtmux_connecting', '0');
      tracker ??= start();
      await until('the prompt for a new tmux or a new recording', () => {
        if (here('capture-pane', '-p', '-t', 'local').includes('Press Enter')) here('send-keys', '-t', 'local', 'Enter');
        const now = trackStatus(uid);
        return now?.link?.state === 'live' && now.recording && path.basename(now.dir) !== old;
      });
      await until('the end of the first to be stored', () => stored().some((e) => e.state === 'ended' && e.rec === old));
      return path.basename(trackStatus(uid).dir);
    };
    const ends = (of) => stored().filter((e) => e.state === 'ended' && e.rec === of).length;
    there('kill-server');
    const second = await replaced(rec);
    assert.ok(stored().some((e) => e.state === 'ended' && e.rec === rec));

    // Also when its recorder never said so, and nobody here saw it go.
    await until('a summary of the second', () => stored().some((e) => e.rec === second));
    await tracker.close();
    tracker = null;
    there('pipe-pane');
    await new Promise((r) => setTimeout(r, 500));
    there('kill-server');
    const third = await replaced(second);
    await until('a summary of the third', () => stored().some((e) => e.rec === third));

    // What was seen live comes again after a restart, and is told once. What
    // ran meanwhile is told, the same command as before too.
    const said = (what) => stored().filter((e) => e.rec === third && what.test(e.summary)).length;
    const failures = () => stored().filter((e) => e.rec === third && e.state === 'error').length;
    type("clear; echo 'Error: disk full'");
    await until('the failure', () => failures() === 1);
    await new Promise((r) => setTimeout(r, 2500)); // the machine notes it, too
    for (let i = 0; i < 2; i++) {
      await tracker.close();
      tracker = start();
      await until('live after a restart', () => trackStatus(uid)?.link?.state === 'live');
      await new Promise((r) => setTimeout(r, 2500));
      assert.equal(failures(), 1, JSON.stringify(stored().slice(-8), null, 1));
    }
    await tracker.close();
    await new Promise((r) => setTimeout(r, 3500));
    type('clear; echo 456');
    await new Promise((r) => setTimeout(r, 2500));
    type("clear; echo 'Error: disk full'");
    await new Promise((r) => setTimeout(r, 2500));
    tracker = start();
    await until('the new work', () => trackStatus(uid)?.link?.state === 'live' && said(/456/) >= 1 && failures() === 2);
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual([said(/456/), failures()], [1, 2], JSON.stringify(stored().slice(-8), null, 1));
    await tracker.close();
    tracker = start();
    await until('live once more', () => trackStatus(uid)?.link?.state === 'live');
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual([rec, second, third].map(ends), [1, 1, 0], JSON.stringify(stored().slice(before), null, 1));
  } finally {
    await tracker?.close();
  }
});
