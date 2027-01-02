// Signing a browser in works while the daemon runs, whatever the config file says by then.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const repo = path.resolve(import.meta.dirname, '..');

test('dtmux allow writes the code for a running daemon although the config file has become invalid', { timeout: 30_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-allow-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, 'state');
  const configFile = path.join(home, 'dtmux.yaml');

  const free = net.createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address();
  await new Promise((resolve) => free.close(resolve));
  fs.writeFileSync(configFile, `port: ${port}\n`);

  const socket = `dtmux-test-allow-${process.pid}`;
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    TMUX_TMPDIR: home,
    SHELL: '/bin/sh',
    TERM: 'xterm-256color',
    DTMUX_STATE_DIR: state,
    DTMUX_CONFIG: configFile,
    DTMUX_TMUX_SOCKET: socket,
    DTMUX_TMUX_BIN: 'tmux',
    DTMUX_FROM_SOURCE: '1',
    DTMUX_SUMMARY_MODEL: 'off',
  };
  const child = spawn(process.execPath, ['server/daemon.js', String(port)], { cwd: repo, env, stdio: 'ignore' });
  t.after(() => {
    child.kill('SIGKILL');
    spawnSync('tmux', ['-L', socket, 'kill-server'], { env, stdio: 'ignore' });
  });
  for (const end = Date.now() + 10_000; ; await delay(50)) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(state, 'dtmux.pid'), 'utf8')).pid === child.pid) break;
    } catch {}
    assert.ok(Date.now() < end, 'the daemon starts');
  }

  fs.writeFileSync(configFile, `port: ${port}\nnoSuchKey: 1\n`);
  const refused = spawnSync(process.execPath, ['bin/dtmux.js', 'config'], { cwd: repo, env, encoding: 'utf8' });
  assert.notEqual(refused.status, 0, 'the config file is invalid now');

  const allowed = spawnSync(process.execPath, ['bin/dtmux.js', 'allow'], { cwd: repo, env, encoding: 'utf8', input: '0123-4567-89AB-CDEF\n' });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /The page should connect\./);
  const written = JSON.parse(fs.readFileSync(path.join(state, 'page-code'), 'utf8'));
  assert.equal(written.code, '0123456789ABCDEF');

  // The pid file is gone, as after a second dtmux that shared the folder: the
  // running daemon is still there, and allow must not try to start one.
  fs.unlinkSync(path.join(state, 'page-code'));
  fs.unlinkSync(path.join(state, 'dtmux.pid'));
  const again = spawnSync(process.execPath, ['bin/dtmux.js', 'allow'], { cwd: repo, env, encoding: 'utf8', input: 'ZZZZ-YYYY-XXXX-WWWW\n' });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /no running dtmux is recorded there/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'page-code'), 'utf8')).code, 'ZZZZYYYYXXXXWWWW');

  child.kill('SIGTERM');
  await once(child, 'exit');
});
