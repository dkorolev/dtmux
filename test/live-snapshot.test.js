import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordBranches } from '../server/git-branch.js';

test('a save looks up each local directory once, with bounded concurrency', async () => {
  const windows = [
    { dir: '/a', panes: [{ dir: '/a' }, { dir: '/b' }, { dir: '/missing' }] },
    { dir: '/b' },
    { dir: '/missing' },
    { dir: '/c' },
    { dir: '/remote', remote: { name: 'cloud' } },
    { dir: '/watch', watch: { session: 'work' } },
  ];
  const calls = [];
  let active = 0;
  let peak = 0;
  await recordBranches(windows, async (dir) => {
    calls.push(dir);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return dir === '/missing' ? null : dir.slice(1);
  });

  assert.equal(peak, 2);
  assert.deepEqual(calls.sort(), ['/a', '/b', '/c', '/missing']);
  assert.deepEqual(windows.map((w) => w.branch), ['a', 'b', undefined, 'c', undefined, undefined]);
  assert.deepEqual(windows[0].panes.map((p) => p.branch), ['a', 'b', undefined]);
});

test('the event loop keeps running while a snapshot waits for Git', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-snapshot-'));
  const file = (name) => path.join(dir, name);
  const savedEnv = { ...process.env };
  t.after(() => {
    for (const key of ['DTMUX_STATE_DIR', 'DTMUX_TMUX_BIN', 'PATH']) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.DTMUX_STATE_DIR = dir;
  process.env.DTMUX_TMUX_BIN = file('tmux');
  process.env.PATH = dir + path.delimiter + process.env.PATH;
  const script = (name, body) => fs.writeFileSync(file(name), '#!/bin/sh\n' + body, { mode: 0o700 });
  script('tmux', `
[ "$1" = -u ] && shift
case "$3" in
  display) echo 123 ;;
  list-sessions) echo work ;;
  list-windows) echo 'work\t0\tuid\t0\t@1\t/repo\t\t\t\tproject' ;;
  list-panes)
    if [ "$4" = "-a" ]; then
      echo '@1\tlayout\t%1\t1\t/repo'
      echo '@1\tlayout\t%2\t0\t/detached'
    else
      echo '%1\t@1\t1\t/dev/ttys001\t100\t/repo'
      echo '%2\t@1\t0\t/dev/ttys002\t200\t/detached'
    fi ;;
esac
`);
  script('ps', `
[ "$1" = "-t" ] && [ "$2" = "ttys001,ttys002" ] || exit 1
echo '101 101 101 00:15 ttys001 codex resume abc'
`);
  script('git', `
if [ "$2" = "/detached" ]; then echo HEAD; exit; fi
echo "$2" >> "$DTMUX_STATE_DIR/queries"
while [ ! -f "$DTMUX_STATE_DIR/release" ]; do sleep 0.02; done
cat "$DTMUX_STATE_DIR/release"
`);

  const { writeSnapshot, readSnapshot } = await import('../server/live-snapshot.js');
  // Only this process can release Git. A blocking lookup would time out
  // without a branch. No elapsed-time threshold depends on machine speed.
  const timer = setInterval(() => {
    if (!fs.existsSync(file('queries'))) return;
    clearInterval(timer);
    fs.writeFileSync(file('release'), 'first\n');
  }, 10);
  t.after(() => clearInterval(timer));
  assert.equal(await writeSnapshot(), 1);
  const [win] = readSnapshot().live;
  assert.equal(win.branch, 'first');
  assert.equal(win.panes[0].branch, 'first');
  assert.equal(win.panes[1].branch, undefined);
  assert.equal(win.agent.command, 'codex resume abc');
  assert.equal(fs.readFileSync(file('queries'), 'utf8'), '/repo\n');

  fs.writeFileSync(file('release'), 'second\n');
  assert.equal(await writeSnapshot(), 1);
  assert.equal(readSnapshot().live[0].branch, 'second');
  fs.writeFileSync(file('release'), 'third\n');
  assert.equal(await writeSnapshot(() => true), null);
  assert.equal(readSnapshot().live[0].branch, 'second');
});
