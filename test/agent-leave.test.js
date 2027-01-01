// "Leave the coding agent": what asks for it, and what it does to one in a real
// terminal, with a shell under it. No model runs.
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync('/tmp/dtmux-leave-');
const socket = `dtmux-test-leave-${process.pid}`;
Object.assign(process.env, { TMUX_TMPDIR: dir, DTMUX_STATE_DIR: dir, DTMUX_CONFIG: path.join(dir, 'none.yaml'), DTMUX_TMUX_SOCKET: socket, DTMUX_TMUX_BIN: 'tmux', DTMUX_OLLAMA_PORT: '1', PS1: '$ ', ENV: '' });
for (const name of ['TMUX', 'TMUX_PANE']) delete process.env[name];
const { composerOf, leaveAsked, leavePlan, runLeave } = await import('../server/agent-leave.js');
const { makeTabControl } = await import('../server/tab-control.js');
const { glance } = await import('../server/pane-watcher.js');
const skip = spawnSync('tmux', ['-V']).status !== 0;
const tmux = (...args) => execFileSync('tmux', ['-u', '-L', socket, ...args], { encoding: 'utf8' }).trimEnd();
test.after(() => {
  spawnSync('tmux', ['-L', socket, 'kill-server']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('only a request to leave the agent is one', () => {
  for (const [said, agent = null, force = false] of [
    ['The work is done. Please leave Claude Code and go back to the shell.', 'Claude Code'], ['Quit Claude Code', 'Claude Code'], ['Exit the coding agent.'],
    ['Close the coding agent in this tab so that the shell is back.'], ['exit the agent'], ['Please exit Codex now', 'Codex'], ['Can you quit the agent?'], ['We are done, thanks. Exit the agent session.'],
    ['Leave Claude and take me back to the terminal', 'Claude Code'], ['exit'], ['Go back to the shell.'], ['Force quit Claude Code', 'Claude Code', true], ['Exit the agent with Ctrl+C', null, true], ['interrupt and quit codex', 'Codex', true],
  ]) assert.deepEqual([leaveAsked(said)?.agent, leaveAsked(said)?.force], [agent, force], said);
  assert.deepEqual(leaveAsked(' /exit '), { agent: null, force: false, bare: false, exact: true });
  for (const said of [
    'How do I exit Claude Code?', 'Exit the agent?', 'Do not quit Claude Code', "Don't exit the agent", 'Never close the agent', 'Tell it to exit Claude Code', 'Ask the agent to quit', '"Quit Claude Code"', 'Say “exit the agent”',
    'Quit Claude Code when the tests pass', 'Exit the agent loop in main.py', 'Leave the agent running', 'Leave the agent alone', 'Close the agent tab', 'Add a button to exit the agent', 'The work is not done. Quit Claude Code', 'Exit plan mode', 'exit 1',
    'Quit Claude Code and run the tests', 'Quit vim', 'Close the issue', 'End the session with a summary', 'Stop the agent', '/exit now', 'type /exit', '/quit', 'press Control D twice', 'Exit Claude Code and codex', '',
  ]) assert.equal(leaveAsked(said), undefined, said);
});

test('a command that is typed and not sent is no request, and its list is no news', () => {
  const rule = '─'.repeat(60);
  const LIST = ['  ❯ /exit                    Exit the CLI', '    /context                 Show what fills the context'];
  const screen = (list, input, below = []) => ['❯ Run the tests', '⏺ All 14 tests passed.', '', '✻ Baked for 9s', '', ...list, rule, `❯ ${input}`, rule, ...below, '  Opus 5.6 high │ 19% ctx'];
  for (const [agent, idle, typed] of [
    ['claude', screen([], ''), screen(LIST, '/exit\u00a0')],
    ['claude', screen([], ''), screen([], '/exit', LIST)],
    ['codex', ['› Run the tests', '', '• All 14 tests passed.', '', '› ', '', '  gpt-5 · 90% left'], ['› Run the tests', '', '• All 14 tests passed.', '', '› /exit', '', '  /exit  exit Codex']],
  ]) assert.deepEqual(glance(agent, typed), glance(agent, idle));
  assert.equal(glance('claude', screen(LIST, '/exit')).state, 'idle');
  // A request that was sent still is one.
  assert.equal(glance('claude', ['⏺ Hi.', '', '❯ Run the tests', '', rule, '❯ ', rule]).state, 'working');
});

test('text in the prompt, a hint, and the command with its list are told apart', () => {
  const isEmpty = (row, below, column) => !row.slice(column).trim() || row.includes('\x1b[2m');
  const at = (rows, y) => { const { composer, listed } = composerOf(rows, rows.map((r) => r.replace(/\x1b\[\d*m/g, '')), y, isEmpty); return `${composer}${listed ? ' listed' : ''}`; };
  assert.equal(at(['⏺ Hi', '❯ ', '───'], 1), 'empty');
  assert.equal(at(['› \x1b[2mExplain this\x1b[0m', ''], 0), 'empty');
  assert.equal(at(['❯ fix it', '───'], 0), 'draft');
  assert.equal(at(['❯ fix it', '  and more'], 1), 'draft');
  assert.equal(at(['❯ fix it', '⏺ Working on it'], 1), 'none');
  assert.equal(at(['❯ fix it', '', '✻ Working… (3s)'], 2), 'none');
  assert.equal(at(['❯ /exit', '───', '  /exit    Exit'], 0), 'exit listed');
  assert.equal(at(['❯ /exit', '───', '  /export  Save', '  /exit    Exit'], 0), 'exit');
  assert.equal(at(['❯ /exit', '───', '  /exit-all  Exit'], 0), 'exit');
  // As Claude Code shows it: above, with the one that Enter takes marked.
  const rule = '─'.repeat(60);
  const above = (...rows) => at([...rows, rule, '❯ /exit\u00a0', rule, '  auto mode on'], rows.length + 1);
  const [exit, context] = ['  ❯ /exit                    Exit the CLI', '    /context                 Show what fills the context'];
  assert.equal(above('⏺ Hi', '', exit, context, '    /usage-credits           Configure usage credits or request them from', '                             your admin when you hit a limit'), 'exit listed');
  assert.equal(above(exit.replace('❯', ' '), context.replace('    /', '  ❯ /')), 'exit', 'another one is marked');
  assert.equal(above(exit.replace('❯', ' '), context), 'exit', 'none is');
  assert.equal(above(exit, context, ''), 'exit', 'that is further up, in what was said before');
  assert.equal(above('❯ /exit'), 'exit', 'a message from before');
  assert.equal(above(exit, '⏺ That is how it looks.'), 'exit');
  assert.equal(at(['❯ /exit', rule, '  ❯ /exit    Exit', '    /export  Save'], 0), 'exit listed');
  assert.equal(at(['❯ /exit', rule, '    /exit    Exit', '  ❯ /export  Save'], 0), 'exit');
  assert.equal(at(['❯ /exit now', '───', '  /exit  Exit'], 0), 'draft');
});

// An agent in memory. `react(key, state)` is what a key does.
function desk(how, react = () => {}) {
  const state = { pane: '%1', agent: 'Claude Code', agentPid: 7, frame: { identity: 'a' }, atShell: false, command: 'zsh', composer: 'empty', listed: false, busy: false, open: false, alive: true };
  const keys = [];
  let clock = 0;
  const gone = () => Object.assign(state, { alive: false, agent: null, agentPid: null, atShell: true, frame: { identity: 'b' } });
  const keyboard = { async press(pane, frame, key) {
    if (frame.identity !== state.frame.identity) return 'stale';
    const name = key.key ?? key.text;
    keys.push(name);
    if (name === '/exit') Object.assign(state, { composer: 'exit', listed: true });
    return react(name, state, gone) ?? 'sent';
  } };
  const plan = leavePlan('Claude Code', { force: how === 'interrupt', busy: false });
  const first = { ...state };
  const go = () => runLeave(plan, { first, see: async () => { if (state.lost) throw new Error('The tab changed.'); return { ...state }; }, keyboard, alive: () => state.alive, wait: async (ms) => { clock += ms; state.later?.(clock); }, now: () => clock });
  return { state, keys, gone, go };
}

test('no key goes in where it was not meant to, and an exit is only told when it was seen', async () => {
  let d = desk('command', (key, s, gone) => { if (key === 'Enter') gone(); });
  assert.deepEqual([await d.go(), d.keys], [{ left: true, said: 'Claude Code exited, and zsh is back.' }, ['/exit', 'Enter']]);
  // The first Ctrl+C was enough: the shell does not get the second.
  d = desk('interrupt', (key, s, gone) => void gone());
  assert.deepEqual([(await d.go()).left, d.keys], [true, ['C-c']]);
  // It goes between the look and the key.
  d = desk('interrupt', (key, s, gone) => void (s.later = (at) => at >= 250 && s.alive && gone()));
  assert.deepEqual([(await d.go()).left, d.keys], [true, ['C-c']]);
  for (const how of ['command', 'interrupt']) {
    d = desk(how);
    const { left, said } = await d.go();
    assert.deepEqual([left, /still open/.test(said), d.keys.length], [false, true, 2]);
  }
  for (const [what, how, before, react, keys, pressed] of [
    ['at work since', 'command', { busy: true }, null, [], 'no'],
    ['a draft since', 'command', { composer: 'draft' }, null, [], 'no'],
    ['a question since', 'interrupt', { open: true }, null, [], 'no'],
    ['a draft since', 'interrupt', { composer: 'draft' }, null, [], 'no'],
    ['another process', 'interrupt', { agentPid: 8 }, null, [], 'no'],
    ['another terminal', 'command', { pane: '%2' }, null, [], 'no'],
    ['the shell', 'interrupt', { agent: null, agentPid: null, atShell: true, frame: { identity: 'b' } }, null, [], 'no'],
    ['the tab is gone', 'command', { lost: true }, null, [], 'no'],
    ['no such command', 'command', {}, (key, s) => void (s.listed = false), ['/exit'], 'yes'],
    ['a question under way', 'command', {}, (key, s) => void (s.open = true), ['/exit'], 'yes'],
    ['a question after the first', 'interrupt', {}, (key, s) => void (s.open = true), ['C-c'], 'yes'],
    ['its message is back', 'interrupt', {}, (key, s) => void (s.composer = 'draft'), ['C-c'], 'yes'],
    ['another agent at once', 'interrupt', {}, (key, s) => void (s.agentPid = 8), ['C-c'], 'yes'],
    ['the tab is gone after a key', 'interrupt', {}, (key, s) => void (s.lost = true), ['C-c'], 'unknown'],
    ['not known', 'interrupt', {}, () => 'unknown', ['C-c'], 'unknown'],
  ]) {
    d = desk(how, react ?? undefined);
    Object.assign(d.state, before);
    await assert.rejects(d.go, (err) => err.pressed === pressed && err.message.length > 10, `${what}, ${how}`);
    assert.deepEqual(d.keys, keys, what);
  }
  // It is gone from sight, and still runs.
  d = desk('command', (key, s, gone) => { if (key === 'Enter') gone(), (s.alive = true); });
  assert.deepEqual(await d.go(), { left: false, said: 'Claude Code is not in front any more, but it still runs.' });
});

// tmux without a client of our own: commands as control mode has them.
const plain = {
  command: (line) => new Promise((resolve, reject) => {
    const child = spawn('tmux', ['-u', '-L', socket, 'source-file', '-'], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 5000 });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out.replace(/\n$/, '').split('\n')) : reject(new Error('tmux'))));
    child.stdin.on('error', () => {});
    child.stdin.end(line + '\n');
  }),
  run(line, done) {
    this.command(line).then((lines) => done(null, lines), done);
  },
};

test('an agent in a real terminal is left, and the shell under it gets nothing', { skip }, async (t) => {
  for (const name of ['claude', 'codex']) fs.symlinkSync(fileURLToPath(new URL('./fake-agent.js', import.meta.url)), path.join(dir, name));
  tmux('-f', '/dev/null', 'new-session', '-d', '-x', '100', '-y', '30', '-c', dir, '/bin/sh', '-i');
  let n = 0;
  let sh; // what tmux calls it: "bash" on a Mac
  async function open(mode = '', { agent = 'claude', draft = '' } = {}) {
    const uid = `leave-${++n}`;
    const log = path.join(dir, `log-${n}`);
    fs.writeFileSync(log, '');
    const [w, pane] = tmux('new-window', '-d', '-P', '-F', '#{window_id} #{pane_id}', '-c', dir, '/bin/sh', '-i').split(' ');
    const shown = () => tmux('capture-pane', '-p', '-t', pane);
    const until = async (re) => {
      for (let i = 0; i < 400 && !re.test(shown()); i++) await delay(25);
      assert.match(shown(), re);
    };
    await until(/\$/);
    sh ??= tmux('display-message', '-p', '-t', pane, '#{pane_current_command}');
    if (agent) {
      tmux('send-keys', '-t', pane, `MODE='${mode}' DRAFT='${draft}' LOG='${log}' '${process.execPath}' ${agent}`, 'Enter');
      await until(/auto mode on/);
    }
    // The tab as the page has it: tracked, in front, with the terminals that it has now.
    const view = () => ({
      windows: [{ id: w, uid, active: true, tracked: true }],
      panes: tmux('list-panes', '-t', w, '-F', '#{pane_id}').split('\n').map((id) => ({ id, window: w })),
    });
    const replies = [];
    const control = makeTabControl({ tmux: plain, view, behind: true, send: (msg) => replies.push(msg), askLocal: () => assert.fail('no model'), draft: () => assert.fail('no model') });
    let id = 0;
    const last = async (msg) => {
      await control.handle({ ...msg, w, uid });
      return replies.at(-1);
    };
    return {
      w, pane, shown, until,
      ask: (instruction) => last({ action: 'preview', id: ++id, instruction }),
      go: ({ ticket }) => last({ action: 'press', id, ticket }),
      got: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
      // Nothing came after the exit: one prompt, with nothing at it.
      async back() {
        await delay(400);
        assert.match(shown(), /^Bye\.\n\$$/);
      },
    };
  }

  await Promise.all([
    (async () => {
      const a = await open();
      const p = await a.ask('The work is done. Please leave Claude Code and go back to the shell.');
      assert.deepEqual([p.plan.title, p.plan.keys, p.model, p.program], ['Leave Claude Code', ['Type “/exit”', 'Enter'], null, 'Claude Code']);
      assert.deepEqual(a.got(), [], 'a preview types nothing');
      const done = await a.go(p);
      assert.deepEqual([done.ran, done.left, done.now], [true, true, `Claude Code exited, and ${sh} is back.`]);
      assert.equal(a.got().join(''), '/exit\r');
      await a.back();
      // Once, and never at the shell.
      assert.match((await a.go(p)).error, /Preview this request again/);
      for (const said of ['Quit Claude Code', 'exit', '/exit', 'Force quit the agent']) assert.match((await a.ask(said)).error, /The shell is there already/, said);
      await a.back();
    })(),
    (async () => {
      const a = await open('below', { agent: 'codex' });
      assert.match((await a.ask('Quit Claude Code')).error, /Codex is running in this tab, and not Claude Code/);
      assert.equal((await a.go(await a.ask('/exit'))).now, `Codex exited, and ${sh} is back.`);
      await a.back();
    })(),
    (async () => {
      // At work: the first two only stop the work and show the hint.
      const a = await open('busy');
      // The command itself never becomes Ctrl+C.
      assert.match((await a.ask('/exit')).error, /Claude Code is working, so \/exit cannot go in now\.[^]*force quit Claude Code/);
      const p = await a.ask('Exit the coding agent');
      assert.deepEqual(p.plan.keys, ['Ctrl+C × 2']);
      const first = await a.go(p);
      assert.deepEqual([first.left, a.got().length], [false, 2]);
      assert.match(first.now, /^Claude Code is still open\./);
      assert.equal((await a.go(await a.ask('Force quit Claude Code'))).left, true);
      assert.deepEqual(a.got(), ['\x03', '\x03', '\x03', '\x03']);
      await a.back();
    })(),
    (async () => {
      const a = await open('once');
      assert.equal((await a.go(await a.ask('Force quit Claude Code'))).left, true);
      assert.deepEqual(a.got(), ['\x03']);
      await a.back();
    })(),
    (async () => {
      const a = await open('confirm');
      const said = await a.go(await a.ask('Quit Claude Code'));
      assert.deepEqual([said.left, /asks something now/.test(said.now), a.got().join('')], [false, true, '/exit\r']);
      assert.match(a.shown(), /❯ 1\. Exit anyway/);
      assert.match((await a.ask('Quit Claude Code')).error, /asks something or shows a list/);
    })(),
    (async () => {
      const a = await open('unlisted');
      const said = await a.go(await a.ask('Quit Claude Code'));
      assert.deepEqual([said.pressed, a.got().join('')], ['yes', '/exit']);
      assert.match(said.error, /Enter was not pressed/);
      // Its own leftover is no draft of the user.
      assert.deepEqual((await a.ask('Quit Claude Code')).plan.keys, ['Ctrl+C × 2']);
    })(),
    (async () => {
      const a = await open('', { draft: 'half a thought' });
      for (const said of ['Quit Claude Code', 'Force quit Claude Code']) assert.match((await a.ask(said)).error, /was not sent/);
      assert.deepEqual(a.got(), []);
    })(),
    (async () => {
      // Typed into since, and split since.
      const a = await open();
      const p = await a.ask('Quit Claude Code');
      tmux('send-keys', '-t', a.pane, 'x');
      await a.until(/❯ x/);
      assert.deepEqual([(await a.go(p)).pressed, a.got().join('')], ['no', 'x']);
      const b = await open();
      const q = await b.ask('Quit Claude Code');
      tmux('split-window', '-d', '-t', b.w, 'sleep 60');
      assert.deepEqual([(await b.go(q)).pressed, b.got().join('')], ['no', '']);
    })(),
    (async () => {
      const a = await open('', { agent: null });
      for (const said of ['Quit Claude Code', 'exit', '/exit']) assert.match((await a.ask(said)).error, /No coding agent is running/);
      tmux('send-keys', '-t', a.pane, 'cat', 'Enter');
      await a.until(/cat\n?$/);
      assert.match((await a.ask('Exit the coding agent')).error, /cat is running in this tab\. dtmux knows how to leave only/);
      assert.match((await a.ask('/exit')).error, /cat is running/);
      // The keys that a user names are still those keys.
      assert.deepEqual((await a.ask('press Control D twice')).plan.keys, ['Ctrl+D × 2']);
    })(),
  ]);
});
