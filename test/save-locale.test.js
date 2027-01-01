// What is open is written down whole, and offered again, where dtmux has no
// UTF-8 locale. There tmux prints "_" for a tab and for what is not ASCII,
// unless it is told -u. The daemon here has a home and a tmux of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const root = fs.mkdtempSync('/tmp/dtmux-sl-'); // short: the tmux sockets are in it
const repo = path.resolve(import.meta.dirname, '..');
const skip = spawnSync('tmux', ['-V']).status !== 0;
const started = [];
test.after(() => {
  for (const { tmux, child } of started) {
    child?.kill('SIGKILL');
    tmux('kill-server');
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// A session "café" with a tracked remote tab "café" and a tracked local one in
// two panes, for callers with only `locale` set.
function setup(name, locale) {
  const home = path.join(root, name);
  fs.mkdirSync(home);
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, TMUX_TMPDIR: home, SHELL: '/bin/sh', TERM: 'xterm-256color', DTMUX_STATE_DIR: path.join(home, 'state'), DTMUX_CONFIG: path.join(home, 'none.yaml'), DTMUX_TMUX_SOCKET: 'save', DTMUX_TMUX_BIN: 'tmux', DTMUX_FROM_SOURCE: '1', DTMUX_SUMMARY_MODEL: 'off', ...locale };
  const tmux = (...args) => spawnSync('tmux', ['-u', '-L', 'save', ...args], { env, encoding: 'utf8' }).stdout.trim();
  const it = { home, env, tmux, state: (file) => JSON.parse(fs.readFileSync(path.join(home, 'state', file), 'utf8')) };
  started.push(it);
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'café', '-n', 'café', '-x', '80', '-y', '24', '-c', home, 'exec cat', ';',
    'set-option', '-w', '@dtmux_id', 'qa-copy', ';', 'set-option', '-w', '@dtmux_remote', 'demo/guest', ';', 'set-option', '-w', '@dtmux_tracked', '1');
  tmux('new-window', '-d', '-t', '=café:', '-n', 'déjà', '-c', home, 'exec cat');
  tmux('set-option', '-w', '-t', '=café:déjà', '@dtmux_id', 'qa-local');
  tmux('split-window', '-d', '-t', '=café:déjà', '-c', home, 'exec cat');
  return it;
}
// A module run as the daemon would run it, in that environment.
const run = ({ env }, script) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: repo, env, encoding: 'utf8' }));
const pick = (list) => list.map(({ id, name, remote, tracked, panes }) => ({ id, name, remote: remote && `${remote.name}/${remote.host}`, tracked, panes: panes?.length }));
const WHOLE = [
  { id: 'qa-copy', name: 'café', remote: 'demo/guest', tracked: true, panes: undefined },
  { id: 'qa-local', name: 'déjà', remote: null, tracked: undefined, panes: 2 },
];

for (const [name, locale] of [['none', {}], ['c', { LC_ALL: 'C', LANG: 'en_US.UTF-8' }]]) {
  test(`what is open is in the snapshot, with ${name === 'c' ? 'LC_ALL=C' : 'no locale'}`, { skip }, () => {
    const it = setup(`snap-${name}`, locale);
    const { count, live } = run(it, "const s = await import('./server/live-snapshot.js'); const count = await s.writeSnapshot(); console.log(JSON.stringify({ count, live: s.readSnapshot()?.live }));");
    assert.equal(count, 2);
    assert.deepEqual(live.map((w) => w.session), ['café', 'café']);
    assert.deepEqual(pick(live), WHOLE);
  });

  test(`a full stop saves it, and it is offered again, with ${name === 'c' ? 'LC_ALL=C' : 'no locale'}`, { skip, timeout: 30_000 }, async () => {
    const it = setup(`stop-${name}`, locale);
    const free = net.createServer().listen(0, '127.0.0.1');
    await once(free, 'listening');
    const { port } = free.address();
    await new Promise((resolve) => free.close(resolve));
    it.child = spawn(process.execPath, ['server/daemon.js', String(port)], { cwd: repo, env: it.env, stdio: 'ignore' });
    const exited = once(it.child, 'exit');
    for (const end = Date.now() + 10_000; !fs.existsSync(path.join(it.home, 'state/dtmux.pid')); await delay(50)) assert.ok(Date.now() < end, 'it starts');
    it.child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
    assert.equal(it.tmux('list-sessions'), '', 'its tmux has ended');
    const saved = run(it, "const s = await import('./server/saved-windows.js'); console.log(JSON.stringify(s.savedFor('café')));");
    assert.deepEqual(pick(saved).map((w) => ({ ...w, remote: w.remote ?? null })), WHOLE);
  });
}
