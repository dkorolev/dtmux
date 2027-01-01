// `dtmux tabs` and `dtmux tab …` with a tmux server of their own. Where they ask,
// they run in a terminal of it, so the answers are real keys. No model runs.
import './temp-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const CLI = fileURLToPath(new URL('../bin/dtmux.js', import.meta.url));
const PICKER = fileURLToPath(new URL('./fake-picker.js', import.meta.url));
const { notForInput, resolve } = await import('../server/tab-commands.js');
const { makeControl } = await import('../server/mcp-control.js');
const { parseView, viewCommand } = await import('../server/tab-view.js');

test('a tab is named in one way only', async () => {
  const tab = (window, id, name) => ({ window, id, name, panes: [{ id: `%${window.slice(1)}` }, { id: `%${window.slice(1)}0` }] });
  const tabs = [tab('@1', 'abcd-1', 'one'), tab('@2', 'abce-2', 'two'), tab('@3', 'ffff-3', 'two'), tab('@4', null, 'ffff'), tab('@5', 'eeee-5', '@1')];
  const at = async (target) => { const { tab: t, pane } = await resolve(target, tabs, {}); return pane ? `${t.window} ${pane}` : t.window; };
  assert.deepEqual(await Promise.all(['@1', '%10', 'abcd', 'abce-2', 'one', 'ffff-3'].map(at)), ['@1', '@1 %10', '@1', '@2', '@1', '@3']);
  // A name and an ID, two names, two IDs, too short, not there, and not in a tab.
  for (const bad of ['two', 'ffff', 'abc', 'on', '@9', '%9', '', '.']) await assert.rejects(at(bad), { constructor: (await import('../server/mcp-control.js')).NotThere }, bad);
  await assert.rejects(at('two'), /@2 \(two\) or @3 \(two\)/);
});

test('only the terminal that was named is typed into, not one that has its ID since', async () => {
  const line = (w, pane, remote = '') => [w, pane, 'abcd-1', '1', remote, '', '0', '', 'one'].join('\t');
  let now = line('@1', '%1');
  const control = makeControl('abcd-1', { only: { w: '@1', pane: '%1' }, list: async () => now });
  assert.equal((await control.find()).pane, '%1');
  for (now of [line('@1', '%2'), line('@2', '%1')]) {
    await assert.rejects(control.find(), /Another terminal has taken the place/);
    await assert.rejects(async () => control.tools.preview_input({ text: 'echo no' }), /Another terminal has taken the place/);
  }
  const tab = { id: 'abcd-1', tracked: true, kind: 'local', panes: [{ id: '%1' }] };
  assert.equal(notForInput(tab), '');
  for (const bad of [{ tracked: false }, { id: null }, { kind: 'remote' }, { kind: 'watch' }, { panes: [{ id: '%1' }, { id: '%2' }] }]) assert.ok(notForInput({ ...tab, ...bad }));
});

test('a view is read and written strictly', () => {
  assert.deepEqual(['split', 'terminal', 'terminal:split', 'summary', 'terminal:summary', '', 'split:x', 'summary;'].map((v) => parseView(v)?.view), ['split', 'terminal', 'terminal', 'split', 'terminal', undefined, undefined, undefined], 'a summary alone of before is a split view now');
  for (const bad of [{ w: '@1;' }, { uid: 'a,b' }, { view: 'x' }]) assert.equal(viewCommand({ w: '@1', uid: 'a', view: 'split', ...bad }), null);
});

test('tabs are listed, read, shown in another way and typed into from a terminal', { skip: spawnSync('tmux', ['-V']).status !== 0 }, async (t) => {
  const dir = fs.mkdtempSync('/tmp/dtmux-cmd-');
  const socket = `dtmux-test-cmd-${process.pid}`;
  const env = { ...process.env, TMUX_TMPDIR: dir, DTMUX_STATE_DIR: dir, DTMUX_CONFIG: path.join(dir, 'none.yaml'), DTMUX_TMUX_SOCKET: socket, DTMUX_TMUX_BIN: 'tmux', DTMUX_OLLAMA_PORT: '1', PS1: '$ ', ENV: '' };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const tmux = (...args) => execFileSync('tmux', ['-u', '-L', socket, ...args], { encoding: 'utf8', env }).trimEnd();
  // -> { code, out, err }, with nothing to answer in.
  const run = (args, more = {}) => new Promise((done) => execFile(process.execPath, [CLI, ...args], { env: { ...env, ...more }, timeout: 20_000 }, (err, out, stderr) => done({ code: err?.code ?? 0, out: out.trimEnd(), err: stderr.trimEnd() })).stdin.end());
  const ok = async (...args) => { const r = await run(args); assert.deepEqual([r.code, r.err], [0, ''], args.join(' ')); return r.out; };
  t.after(() => {
    spawnSync('tmux', ['-L', socket, 'kill-server'], { env });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.match((await run(['tabs'])).err, /no terminals running/);
  for (const bad of [['tab'], ['tab', 'x', 'y'], ['tab', 'status'], ['tab', 'ask', '@1'], ['tab', 'send', '@1', 'a', 'b'], ['tab', 'send', '@1', '--yes', 'a'], ['tabs', 'x']]) assert.equal((await run(bad)).code, 2, bad.join(' '));

  const until = async (pane, re) => {
    const shown = () => tmux('capture-pane', '-p', '-J', '-t', pane);
    for (let i = 0; i < 400 && !re.test(shown()); i++) await delay(25);
    assert.match(shown(), re);
  };
  const open = async (name, id) => {
    const [w, pane] = tmux('new-window', '-d', '-P', '-F', '#{window_id} #{pane_id}', '-n', name, '-c', dir, '/bin/sh', '-i').split(' ');
    if (id) for (const [k, v] of [['@dtmux_id', id], ['@dtmux_tracked', '1']]) tmux('set-option', '-w', '-t', w, k, v);
    await until(pane, /\$/);
    return { w, pane };
  };
  tmux('-f', '/dev/null', 'new-session', '-d', '-x', '150', '-y', '40', '-c', dir, '/bin/sh', '-i');
  fs.symlinkSync(PICKER, path.join(dir, 'claude'));
  const [front] = tmux('display-message', '-p', '#{window_id}').split(' ');
  const [shell, list, plain, me] = await Promise.all([open('a shell', '11111111-aa'), open('list', '22222222-bb'), open('plain'), open('me')]);
  tmux('split-window', '-d', '-t', plain.w, '-c', dir, 'printf "Password: "; sleep 60');
  tmux('send-keys', '-t', list.pane, `'${process.execPath}' claude`, 'Enter');
  await until(list.pane, /esc to close/);
  await until(plain.pane, /\$/);

  // The list, and what each terminal of an ordinary tab is doing.
  const { tabs } = JSON.parse(await ok('tabs', '--json'));
  const of = (w) => tabs.find((x) => x.window === w);
  assert.deepEqual([tabs.length, of(front).active, of(shell.w).active], [5, true, false]);
  assert.deepEqual([of(shell.w).id, of(shell.w).tracked, of(shell.w).view, of(plain.w).id, of(plain.w).tracked, of(plain.w).panes.length], ['11111111-aa', true, 'terminal', null, false, 2]);
  assert.match(await ok('tabs'), /@\d+ +%\d+,%\d+ +- +- +plain/);
  const status = JSON.parse(await ok('tab', 'status', 'plain', '--json'));
  assert.deepEqual(status.panes.map((p) => [p.state, p.screen.kind]), [['idle', 'empty_prompt'], ['waiting', 'secret_field']]);
  assert.equal(JSON.parse(await ok('tab', 'status', status.panes[1].id, '--json')).panes.length, 1);
  assert.match(await ok('tab', 'status', '2222'), /Claude Code is waiting\. A list of 4 saved sessions is open/);
  assert.match((await run(['tab', 'screen', 'plain'])).err, /several terminals/);
  assert.match(await ok('tab', 'screen', plain.pane), /\$/);
  assert.doesNotMatch(await ok('tab', 'screen', 'list'), /Sunrise|Melody/);

  // "." is the terminal it runs in, if that is one of this server.
  const TMUX = tmux('display-message', '-p', '#{socket_path},#{pid},0');
  assert.match((await run(['tab', 'status', '.'], { TMUX, TMUX_PANE: shell.pane })).out, /^a shell\n/);
  assert.match((await run(['tab', 'status', '.'], { TMUX: TMUX.replace(/,\d+,/, ',1,'), TMUX_PANE: shell.pane })).err, /another tmux/);

  // The view, with no page open. No tab comes to the front.
  assert.equal(await ok('tab', 'view', 'list'), 'terminal');
  assert.match(await ok('tab', 'view', 'list', 'split'), /shows a split view/);
  await ok('tab', 'view', 'list', 'terminal');
  assert.equal(tmux('display-message', '-p', '-t', list.w, '#{@dtmux_view}'), 'terminal:split');
  assert.match((await run(['tab', 'view', 'plain', 'split'])).err, /Only a tracked tab/);
  assert.match((await run(['tab', 'view', 'list', 'other'])).err, /not "other"/);
  assert.equal(tmux('display-message', '-p', '#{window_id}'), front);

  // Without a terminal it is a preview only, and so it is with --preview.
  assert.match(await ok('tab', 'send', 'a shell', 'echo one'), /Types +echo one\nThen +Enter\n[^]*only a preview/);
  assert.match((await run(['tab', 'send', 'plain', 'echo one'])).err, /tracked tab/);
  assert.match((await run(['tab', 'send', 'a shell', 'echo one\necho two'])).err, /one line[^]*Nothing was typed|Nothing was typed/);
  assert.match((await run(['tab', 'send', 'list', 'echo one'])).err, /not at an empty prompt/);

  // In a terminal it asks. Only a yes that comes after the question counts.
  let n = 0;
  let port = 1; // of the local model
  const inMe = (...args) => {
    // The question of the run before can still be on the screen.
    const quoted = args.map((a) => `'${a}'`).join(' ');
    tmux('send-keys', '-t', me.pane, `clear; echo "run$((${++n}))"; DTMUX_OLLAMA_PORT=${port} '${process.execPath}' '${CLI}' ${quoted}; echo "code$((${n}))=$?"`, 'Enter');
    return { asked: () => until(me.pane, new RegExp(`^run${n}$[^]*\\[y/N\\]`, 'm')).then(() => delay(400)), ends: (code) => until(me.pane, new RegExp(`^code${n}=${code}$`, 'm')) };
  };
  const type = (...keys) => tmux('send-keys', '-t', me.pane, ...keys);
  for (const keys of [['Enter'], ['n', 'Enter'], ['C-d'], ['C-c'], ['y', 'BSpace', 'Enter'], ['Up', 'y', 'Enter']]) {
    const c = inMe('tab', 'send', 'a shell', 'echo never');
    await c.asked();
    type(...keys);
    await c.ends(1);
    await until(me.pane, /Cancelled\. Nothing was typed or pressed\./);
  }
  // Stopped from outside, with the terminal still there: it ends without a key.
  const stop = (signal) => process.kill(Number(execFileSync('pgrep', ['-P', tmux('display-message', '-p', '-t', me.pane, '#{pane_pid}')], { encoding: 'utf8' })), signal);
  const cancels = async (c) => {
    await c.ends(1);
    await until(me.pane, /Cancelled\. Nothing was typed or pressed\./);
    assert.doesNotMatch(tmux('capture-pane', '-p', '-t', shell.pane), /never/);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const c = inMe('tab', 'send', 'a shell', 'echo never');
    await c.asked();
    stop(signal);
    await cancels(c);
  }
  // Also while a model takes its time, before there is a question.
  let thinking = 0;
  const model = http.createServer(() => thinking++).listen(0, '127.0.0.1');
  t.after(() => (model.closeAllConnections(), model.close()));
  await new Promise((done) => model.once('listening', done));
  ({ port } = model.address());
  for (const how of ['C-d', 'C-c', 'SIGTERM']) {
    const before = thinking;
    const c = inMe('tab', 'ask', 'a shell', 'show the largest files');
    for (let i = 0; i < 400 && thinking === before; i++) await delay(25);
    assert.ok(thinking > before, 'the model is asked');
    if (how.startsWith('SIG')) stop(how);
    else type(how);
    await cancels(c);
  }
  port = 1;
  let c = inMe('tab', 'send', '--preview', 'a shell', 'echo never');
  await c.ends(0);
  await until(me.pane, /only a preview/);
  // The user's own line is shown as it is.
  c = inMe('tab', 'send', 'a shell', 'echo sk-proj-abcdefghijklmnopqrstuvwxyz0123456789');
  await c.asked();
  await until(me.pane, /Types +echo sk-proj-abcdefghijklmnopqrstuvwxyz0123456789/);
  type('n', 'Enter');
  await c.ends(1);
  // The screen changed meanwhile.
  c = inMe('tab', 'send', 'a shell', 'echo never');
  await c.asked();
  tmux('send-keys', '-t', shell.pane, 'half a line');
  await until(shell.pane, /half a line/);
  type('y', 'Enter');
  await c.ends(1);
  tmux('send-keys', '-t', shell.pane, 'C-u');
  assert.doesNotMatch(tmux('capture-pane', '-p', '-t', shell.pane), /never/);
  c = inMe('tab', 'send', 'a shell', 'echo sent $((40+2))');
  await c.asked();
  type('y', 'Enter');
  await c.ends(0);
  await until(shell.pane, /^sent 42$/m);
  // Its terminal is another one by the time of the yes.
  const twin = await open('twin', '33333333-cc');
  c = inMe('tab', 'send', 'twin', 'echo never');
  await c.asked();
  const newer = tmux('split-window', '-d', '-P', '-F', '#{pane_id}', '-t', twin.w, '-c', dir, '/bin/sh', '-i');
  tmux('kill-pane', '-t', twin.pane);
  await until(newer, /\$/);
  type('y', 'Enter');
  await c.ends(1);
  await until(me.pane, /Another terminal has taken the place/);
  assert.doesNotMatch(tmux('capture-pane', '-p', '-t', newer), /never/);
  // Keys for a list, by the planner of this computer.
  c = inMe('tab', 'ask', 'list', 'choose the latest terminal');
  await c.asked();
  await until(me.pane, /Does +Open “Sunrise notebook”\nKeys +↑, Enter/);
  type('yes', 'Enter');
  await c.ends(0);
  await until(list.pane, /^OPENED Sunrise notebook$/m);
  // Split since, so there is not one terminal to type into.
  tmux('split-window', '-d', '-t', shell.w, 'sleep 60');
  assert.match((await run(['tab', 'send', shell.pane, 'echo never'])).err, /split into several terminals/);
});
