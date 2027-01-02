// ~/.dtmux is private: the directory 0700, the files dtmux writes 0600.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-modes-'));
process.env.DTMUX_STATE_DIR = dir;
const { STATE_DIR, PID_FILE, LOG_FILE, tightenState } = await import('../server/paths.js');

const mode = (file) => fs.statSync(file).mode & 0o777;
const repo = path.resolve(import.meta.dirname, '..');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('tightenState takes away group and other bits, keeps a 0400 file at 0400, and leaves an executable script alone', () => {
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(path.join(dir, 'live-windows.json'), '{}\n', { mode: 0o644 });
  fs.writeFileSync(path.join(dir, 'dtmux.yaml.before-sandbox'), 'port: 7778\n', { mode: 0o644 });
  fs.writeFileSync(path.join(dir, 'kept-readonly'), 'stay\n', { mode: 0o400 });
  fs.writeFileSync(path.join(dir, 'draft-instruction.sh'), '#!/bin/sh\n', { mode: 0o700 });
  fs.mkdirSync(path.join(dir, 'recordings'), { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'recordings', 'keep.cast'), 'cast\n', { mode: 0o644 });

  tightenState();

  assert.equal(STATE_DIR, dir);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.join(dir, 'live-windows.json')), 0o600);
  assert.equal(mode(path.join(dir, 'dtmux.yaml.before-sandbox')), 0o600);
  assert.equal(mode(path.join(dir, 'kept-readonly')), 0o400);
  assert.equal(mode(path.join(dir, 'draft-instruction.sh')), 0o700);
  assert.equal(mode(path.join(dir, 'recordings')), 0o700);
  assert.equal(mode(path.join(dir, 'recordings', 'keep.cast')), 0o644);
});

test('dtmux status still reads the pid file after the state directory is tightened', { timeout: 20_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-modes-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, 'state');
  fs.mkdirSync(state, { mode: 0o755 });
  fs.writeFileSync(path.join(state, 'saved-windows.json'), '{}\n', { mode: 0o644 });

  const free = net.createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address();
  await new Promise((resolve) => free.close(resolve));
  fs.writeFileSync(path.join(home, 'none.yaml'), `port: ${port}\n`);

  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    TMUX_TMPDIR: home,
    SHELL: '/bin/sh',
    TERM: 'xterm-256color',
    DTMUX_STATE_DIR: state,
    DTMUX_CONFIG: path.join(home, 'none.yaml'),
    DTMUX_TMUX_SOCKET: 'modes',
    DTMUX_TMUX_BIN: 'tmux',
    DTMUX_FROM_SOURCE: '1',
    DTMUX_SUMMARY_MODEL: 'off',
  };
  const child = spawn(process.execPath, ['server/daemon.js', String(port)], { cwd: repo, env, stdio: 'ignore' });
  t.after(() => {
    child.kill('SIGKILL');
    spawnSync('tmux', ['-L', 'modes', 'kill-server'], { env });
  });

  for (const end = Date.now() + 10_000; ; await delay(50)) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(state, 'dtmux.pid'), 'utf8')).pid === child.pid) break;
    } catch {}
    assert.ok(Date.now() < end, 'the daemon starts');
  }

  assert.equal(mode(state), 0o700);
  assert.equal(mode(path.join(state, 'dtmux.pid')), 0o600);
  assert.equal(mode(path.join(state, 'saved-windows.json')), 0o600);
  if (fs.existsSync(path.join(state, 'dtmux.log'))) assert.equal(mode(path.join(state, 'dtmux.log')), 0o600);

  const said = execFileSync(process.execPath, ['bin/dtmux.js', 'status'], { cwd: repo, env, encoding: 'utf8' });
  assert.match(said, /dtmux is running/);
  assert.equal(PID_FILE.endsWith('dtmux.pid'), true);
  assert.equal(LOG_FILE.endsWith('dtmux.log'), true);

  child.kill('SIGTERM');
  await once(child, 'exit');
});
