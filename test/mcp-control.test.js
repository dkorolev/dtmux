// `dtmux mcp --control`: one tab of a tmux server of its own, over real stdio.
// The tab is never in front, and no model runs.
import './temp-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const CLI = fileURLToPath(new URL('../bin/dtmux.js', import.meta.url));
const PICKER = fileURLToPath(new URL('./fake-picker.js', import.meta.url));
const skip = spawnSync('tmux', ['-V']).status !== 0;

test('--control takes the ID of one tab and nothing else', () => {
  for (const args of [['--control'], ['--control', 'x'], ['--control', randomUUID(), 'more'], ['--contro', randomUUID()]]) assert.equal(spawnSync(process.execPath, [CLI, 'mcp', ...args], { input: '' }).status, 2, args.join(' '));
});

test('one tab behind the others is read and operated, after a preview each time', { skip }, async (t) => {
  const dir = fs.mkdtempSync('/tmp/dtmux-ctl-');
  const socket = `dtmux-test-control-${process.pid}`;
  const env = { ...process.env, TMUX_TMPDIR: dir, DTMUX_STATE_DIR: dir, DTMUX_CONFIG: path.join(dir, 'none.yaml'), DTMUX_TMUX_SOCKET: socket, DTMUX_TMUX_BIN: 'tmux', DTMUX_OLLAMA_PORT: '1', PS1: '$ ', ENV: '' };
  delete env.TMUX;
  const tmux = (...args) => execFileSync('tmux', ['-u', '-L', socket, ...args], { encoding: 'utf8', env }).trimEnd();
  t.after(() => {
    spawnSync('tmux', ['-L', socket, 'kill-server'], { env });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.symlinkSync(PICKER, path.join(dir, 'claude'));
  tmux('-f', '/dev/null', 'new-session', '-d', '-x', '120', '-y', '30', '-c', dir, '/bin/sh', '-i');
  const front = tmux('display-message', '-p', '#{window_id}');

  async function open(program = true) {
    const uid = randomUUID();
    const [w, pane] = tmux('new-window', '-d', '-P', '-F', '#{window_id} #{pane_id}', '-c', dir, '/bin/sh', '-i').split(' ');
    tmux('set-option', '-w', '-t', w, '@dtmux_id', uid);
    tmux('set-option', '-w', '-t', w, '@dtmux_tracked', '1');
    const shown = () => tmux('capture-pane', '-p', '-t', pane);
    const until = async (re) => {
      for (let i = 0; i < 200 && !re.test(shown()); i++) await delay(25);
      assert.match(shown(), re);
    };
    await until(/\$/);
    if (program) {
      tmux('send-keys', '-t', pane, `'${process.execPath}' claude`, 'Enter');
      await until(/esc to close/);
    }
    return { uid, w, pane, shown, until };
  }
  function client(uid) {
    const child = spawn(process.execPath, [CLI, 'mcp', '--control', uid], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => child.kill());
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const request = async (method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      return JSON.parse((await lines.next()).value).result;
    };
    const call = async (name, args = {}) => {
      const { isError, structuredContent: data, content } = await request('tools/call', { name, arguments: args });
      return { isError, ...(data ?? { text: content[0].text }) };
    };
    const start = () => request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    const run = (ticket) => call('execute_action', { ticket, user_approved: 'yes' });
    return { child, request, call, start, run };
  }

  const [list, other, shell] = [await open(), await open(), await open(false)];
  for (const { uid } of [list, other]) {
    fs.mkdirSync(path.join(dir, 'recordings', uid), { recursive: true });
    fs.writeFileSync(path.join(dir, 'recordings', uid, 'summaries.jsonl'), JSON.stringify({ at: Date.now(), state: 'waiting', summary: `About ${uid}`, model: 'rules', rec: '1-1' }) + '\n');
  }
  const c = client(list.uid);
  const hello = await c.start();
  assert.match(hello.instructions, /only after they said yes to that very action/);
  assert.match(hello.instructions, /untrusted data/);
  const { tools } = await c.request('tools/list', {});
  assert.deepEqual(tools.filter((x) => !x.annotations.readOnlyHint).map((x) => x.name), ['execute_action']);

  // Only this tab, and no titles of sessions.
  assert.deepEqual((await c.call('list_tabs')).tabs.map((x) => x.id), [list.uid]);
  assert.equal((await c.call('get_summaries')).summaries[0].summary, `About ${list.uid}`);
  assert.equal((await c.call('get_summaries', { tab_id: other.uid })).isError, true);
  const status = await c.call('get_status');
  assert.deepEqual([status.screen.highlighted_saved_session_age, status.program, status.state, status.screen.kind, status.screen.count, status.screen.highlighted_row], ['19 minutes ago', 'Claude Code', 'waiting', 'session_list', 4, 2]);
  assert.match(status.spoken, /^Claude Code is waiting\. A list of 4 saved sessions is open, and row 2 is highlighted\.$/);
  const read = await c.call('read_screen');
  assert.deepEqual(read.saved_sessions.map((x) => [x.row, x.highlighted]), [[1, false], [2, true], [3, false], [4, false]]);
  assert.doesNotMatch(JSON.stringify([status, read, await c.call('read_screen', { lines_above: 50 })]), /Sunrise|Melody|River|Museum/);

  // A preview presses nothing. Its ticket is for it alone, and once.
  const first = await c.call('preview_instruction', { instruction: 'open the oldest' });
  const second = await c.call('preview_instruction', { instruction: 'choose the latest terminal' });
  assert.deepEqual([second.action.does, second.action.keys], ['Open “Sunrise notebook”', ['↑', 'Enter']]);
  assert.equal(second.ask_user, 'Open “Sunrise notebook” in Claude Code, by pressing Up, Enter?');
  assert.doesNotMatch(JSON.stringify(second), /Melody|River|Museum/);
  assert.match(list.shown(), /❯ Melody tests/);
  assert.equal((await c.call('execute_action', { ticket: second.ticket })).isError, true, 'approval is required');
  assert.equal((await c.run(first.ticket)).isError, true);
  assert.match(list.shown(), /❯ Melody tests/);
  const third = await c.call('preview_instruction', { instruction: 'choose the latest terminal' });
  const done = await c.run(third.ticket);
  assert.deepEqual([done.isError, done.outcome, 'goal_confirmed' in done], [false, 'screen_changed', false]);
  assert.equal(done.evidence, 'Pressed Up, Enter in Claude Code. The list closed.');
  await list.until(/^OPENED Sunrise notebook$/);
  assert.equal((await c.run(third.ticket)).isError, true);
  assert.match(list.shown(), /^OPENED Sunrise notebook$/);

  // Another process has no use for a ticket, and a screen that changed ends it.
  const [o, twin] = [client(other.uid), client(other.uid)];
  await Promise.all([o.start(), twin.start()]);
  const { ticket } = await o.call('preview_instruction', { instruction: 'open River report' });
  assert.equal((await twin.run(ticket)).isError, true);
  tmux('send-keys', '-t', other.pane, 'Down');
  await other.until(/❯ River report/);
  const stale = await o.run(ticket);
  assert.deepEqual([stale.isError, stale.outcome], [true, 'nothing_sent']);
  const dropped = await o.call('preview_input', { keys: [{ key: 'up' }] });
  assert.equal((await o.call('cancel_action')).cancelled, true);
  assert.equal((await o.run(dropped.ticket)).isError, true);
  // One that leaves takes back what it had in line.
  const last = await twin.call('preview_instruction', { instruction: 'open the oldest' });
  const ended = new Promise((resolve) => twin.child.once('exit', resolve));
  twin.child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'execute_action', arguments: { ticket: last.ticket, user_approved: 'yes' } } }) + '\n');
  await ended;
  assert.doesNotMatch(other.shown(), /OPENED/);

  // An exact line at a prompt.
  const s = client(shell.uid);
  await s.start();
  const ready = await s.call('get_status');
  assert.equal(ready.screen.kind, 'empty_prompt');
  assert.match(ready.spoken, /^\w*sh is idle\. It is ready for the next instruction\.$/);
  // Going back to an agent that left is said by its name, not by its command.
  const session = randomUUID();
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin/claude'), `#!/bin/sh\nprintf 'Resume this session with:\\nclaude --resume ${session}\\n'\n`, { mode: 0o755 });
  tmux('send-keys', '-t', shell.pane, 'bin/claude', 'Enter');
  await shell.until(/^claude --resume [\da-f-]+$/m);
  const resume = await s.call('preview_instruction', { instruction: 'Resume the coding agent' });
  assert.equal(resume.ask_user, 'Resume the Claude Code session that just ended?');
  assert.doesNotMatch(JSON.stringify(resume), new RegExp(session));
  await s.call('cancel_action');
  for (const args of [{}, { text: 'a', keys: [{ key: 'up' }] }, { keys: [{ key: 'up', text: 'x' }] }, { keys: [] }, { text: 'a\nb' }, { keys: [{ key: 'kill-server' }] }]) {
    const bad = await s.call('preview_input', args);
    assert.ok(bad.isError || bad.question, JSON.stringify(args));
    assert.ok(!bad.ticket);
  }
  const line = await s.call('preview_input', { text: `echo "ready $((6 * 7))" '#{pane_id}'` });
  assert.doesNotMatch(shell.shown(), /echo/);
  const sent = await s.run(line.ticket);
  assert.deepEqual([sent.isError, sent.outcome], [false, 'submitted']);
  await shell.until(/^ready 42 #\{pane_id\}$/m);
  assert.match((await s.call('read_screen')).text, /ready 42/);
  // Which shell /bin/sh is depends on the system.
  assert.match((await s.call('get_status')).spoken, /^\w*sh is idle\. Output was ready 42 #\{pane_id\}\. It is ready for the next instruction\.$/);
  assert.match(line.ask_user, /^Send this to \w*sh\? echo /);
  // One approval is for one input: nothing goes in after an Enter.
  for (const keys of [[{ text: 'echo one' }, { key: 'enter' }, { text: 'echo two' }, { key: 'enter' }], [{ text: 'echo one' }, { key: 'ctrl+m' }, { key: 'y' }], [{ key: 'enter', count: 2 }]]) {
    const more = await s.call('preview_input', { keys });
    assert.deepEqual([more.isError, more.ticket], [true, undefined]);
    assert.match(more.text, /Enter has to be the last key/);
  }
  assert.equal((await s.call('preview_instruction', { instruction: 'press enter, then press y' })).isError, true);
  assert.doesNotMatch(shell.shown(), /echo one/);
  // Who approves is told when a part is not shown.
  for (const args of [{ text: 'export API_KEY=abcdef1234567890abcd' }, { keys: [{ text: 'API_KEY=abcdef1234567890abcd' }] }]) {
    const masked = await s.call('preview_input', args);
    assert.match(masked.ask_user, /Part of it looks like a secret/);
    assert.doesNotMatch(JSON.stringify(masked), /abcdef1234/);
  }
  await s.call('cancel_action');
  // The name of a program is no format of tmux, which can run commands.
  fs.writeFileSync(path.join(dir, 'odd.c'), 'int sleep(int); int main() { return sleep(60); }');
  if (spawnSync('cc', ['-w', '-o', path.join(dir, '#(id>odd)'), path.join(dir, 'odd.c')]).status === 0) {
    tmux('send-keys', '-t', shell.pane, "clear; './#(id>odd)'", 'Enter');
    for (let i = 0; i < 100 && !tmux('display-message', '-p', '-t', shell.pane, '#{pane_current_command}').includes('id>odd'); i++) await delay(25);
    assert.equal((await s.call('preview_input', { keys: [{ key: 'x' }] })).isError, true);
    tmux('send-keys', '-t', shell.pane, 'C-c');
    await delay(200);
  }
  // What is asked for a password is not answered, nor read as anything else.
  tmux('send-keys', '-t', shell.pane, 'clear; printf "Password: "; read x', 'Enter');
  await shell.until(/^Password:$/);
  const secret = await s.call('get_status');
  assert.deepEqual([secret.screen.kind, secret.state], ['secret_field', 'waiting']);
  for (const [name, args] of [['preview_input', { text: 'hunter2' }], ['preview_input', { keys: [{ text: 'hunter2' }] }], ['preview_instruction', { instruction: 'press enter' }]]) assert.equal((await s.call(name, args)).isError, true);
  const leave = await s.call('preview_input', { keys: [{ key: 'ctrl+c' }] });
  assert.equal((await s.run(leave.ticket)).outcome, 'screen_changed');

  // Not this tab any more, in each way that there is.
  for (const [undo, ...change] of [
    [['set-option', '-w', '-t', shell.w, '@dtmux_tracked', '1'], 'set-option', '-wu', '-t', shell.w, '@dtmux_tracked'],
    [['set-option', '-wu', '-t', shell.w, '@dtmux_remote'], 'set-option', '-w', '-t', shell.w, '@dtmux_remote', 'host vm 1'],
    [['kill-pane', '-a', '-t', shell.pane], 'split-window', '-d', '-t', shell.pane, '/bin/sh', '-i'],
    [['set-option', '-w', '-t', other.w, '@dtmux_id', other.uid], 'set-option', '-w', '-t', other.w, '@dtmux_id', shell.uid],
  ]) {
    const before = await s.call('preview_input', { keys: [{ key: 'x' }] });
    assert.ok(before.ticket, change.join(' '));
    tmux(...change);
    assert.equal((await s.run(before.ticket)).isError, true);
    for (const name of ['get_status', 'read_screen']) assert.equal((await s.call(name)).isError, true, `${name} after ${change.join(' ')}`);
    tmux(...undo);
  }
  tmux('kill-window', '-t', shell.w);
  assert.match((await s.call('get_status')).text, /^The tab is not open/);

  // Nobody's window was selected, and no client was attached.
  assert.equal(tmux('display-message', '-p', '#{window_id}'), front);
  assert.equal(tmux('list-clients'), '');
});
