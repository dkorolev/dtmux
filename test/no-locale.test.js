// Without a UTF-8 locale tmux prints "_" for a tab and for what is not ASCII in
// the fields it is asked for, unless it is told -u. Here it and its callers
// have none.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const root = fs.mkdtempSync('/tmp/dtmux-nl-'); // short: the tmux socket is in it
for (const name of Object.keys(process.env)) if (/^(?:LANG|LANGUAGE|LC_.*|TMUX|TMUX_PANE)$/.test(name)) delete process.env[name];
Object.assign(process.env, { HOME: root, TMUX_TMPDIR: root, DTMUX_STATE_DIR: path.join(root, 'state'), DTMUX_CONFIG: path.join(root, 'none.yaml'), DTMUX_TMUX_SOCKET: 'default', DTMUX_TMUX_BIN: 'tmux', SHELL: '/bin/sh' });

const { TmuxControl } = await import('../server/tmux-control.js');
const { capture, startTracker, trackStatus } = await import('../server/tracker.js');

const skip = [['tmux', '-V'], ['python3', '--version']].some(([cmd, arg]) => spawnSync(cmd, [arg]).status !== 0);
const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const until = async (what, fn) => {
  for (const end = Date.now() + 10_000; ; ) {
    const got = await fn();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 30));
  }
};
const TITLE = 'café ─ 2';
const TEXT = 'naïve → done';
const REC = '0-1700000000-1';
let pane;

test.before(async () => {
  if (skip) return;
  fs.writeFileSync(path.join(root, 'shell'), `printf '\\033]2;${TITLE}\\007${TEXT}'\nexec cat\n`);
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 's', '-x', '80', '-y', '24', `sh ${root}/shell`);
  pane = tmux('display-message', '-p', '-t', 's', '#{pane_id}');
  await until('the shell', () => tmux('display-message', '-p', '-t', pane, `#{&&:#{==:#{pane_title},${TITLE}},#{==:#{pane_current_command},cat}}`) === '1');
});
test.after(() => {
  spawnSync('tmux', ['kill-server'], { stdio: 'ignore' });
  fs.rmSync(root, { recursive: true, force: true });
});

test('without a locale the tracker reads the fields and the text of a pane', { skip }, async () => {
  const { command, cols, rows, title, text } = await capture(pane);
  assert.deepEqual({ command, cols, rows, title, text }, { command: 'cat', cols: 80, rows: 24, title: TITLE, text: TEXT });
});

test('without a locale the tracker finds the tracked tabs', { skip }, async () => {
  const w = tmux('-u', 'new-window', '-d', '-P', '-F', '#{window_id}', '-t', 's:', '-n', 'déjà', 'cat');
  tmux('set-option', '-w', '-t', w, '@dtmux_id', 'no-locale-uid', ';', 'set-option', '-w', '-t', w, '@dtmux_tracked', '1', ';', 'set-option', '-p', '-t', w, '@dtmux_rec', 'no-locale-uid/0-1', ';', 'pipe-pane', '-t', w, 'cat >/dev/null');
  const tracker = startTracker({ createWatcher: () => ({ sync() {}, activity() {}, close() {} }) });
  try {
    const t = await until('the tab', () => trackStatus('no-locale-uid'));
    assert.equal(t.command, 'cat');
  } finally {
    await tracker.close();
    tmux('kill-window', '-t', w);
  }
});

test('without a locale, or with LC_ALL=C, the connection of the page reads fields and names', { skip }, async () => {
  for (const locale of [{}, { LC_ALL: 'C', LANG: 'en_US.UTF-8' }]) {
    Object.assign(process.env, locale);
    const name = `déjà ${Object.keys(locale).length}`;
    // As a tracked tab is made: with a name, and with options set on the way.
    const control = new TmuxControl({ session: 'page', cols: 80, rows: 24, cwd: root, windowName: name, command: 'cat', then: [['set-option', '-w', '@dtmux_tracked', '1']] });
    for (const k of Object.keys(locale)) delete process.env[k];
    try {
      const lines = await new Promise((resolve, reject) => control.run("list-windows -F '#{window_index}\t#{@dtmux_tracked}\t#{window_name}'", (err, got) => (err ? reject(err) : resolve(got))));
      assert.deepEqual(lines, [`0\t1\t${name}`], JSON.stringify(locale));
    } finally {
      tmux('kill-session', '-t', 'page');
    }
  }
});

test('without a locale on the machine, its recorder reads the shell', { skip }, async () => {
  const recorder = path.resolve(import.meta.dirname, '../server/remote-recorder.py');
  tmux('set-option', '-p', '-t', pane, '@dtmux_rec', REC, ';', 'pipe-pane', '-t', pane, 'cat >/dev/null');
  const script = 'import json, runpy, sys; m = runpy.run_path(sys.argv[1]); print(json.dumps([m["screen"](sys.argv[2]), m["pane_of"](sys.argv[3])]))';
  // Python gives its children a UTF-8 locale when there is none, but not for LC_ALL=C.
  for (const more of [{}, { LC_ALL: 'C' }]) {
    const [screen, found] = JSON.parse(execFileSync('python3', ['-I', '-c', script, recorder, pane, REC], { encoding: 'utf8', env: { ...process.env, ...more } }));
    assert.deepEqual([screen?.command, screen?.cols, screen?.title, screen?.text], ['cat', 80, TITLE, TEXT], JSON.stringify(more));
    assert.deepEqual(found, { pane, recording: true, dead: false, error: null });
  }
});
