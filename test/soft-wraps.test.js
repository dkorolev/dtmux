// Lines that a terminal broke, told from lines that a program ended, and what
// on an agent's screen is no news.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-wraps-'));
Object.assign(process.env, { DTMUX_STATE_DIR: stateDir, DTMUX_TMUX_SOCKET: `dtmux-test-wraps-${process.pid}`, DTMUX_TMUX_BIN: 'tmux' });
const { softWraps, unwrap } = await import('../server/soft-wraps.js');
const { withoutRecap, withoutOffered } = await import('../server/screen-text.js');
const { createPaneWatcher } = await import('../server/pane-watcher.js');
const { capture } = await import('../server/tracker.js');
test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

// One look at a screen, by the rules alone.
async function look(t, command, rows, frame = {}) {
  const updates = [];
  const watcher = createPaneWatcher({ model: 'off', onUpdate: (key, u) => updates.push(u) });
  t.after(() => watcher.close());
  watcher.sync([{ key: 'one', command, readRecent: async () => ({ events: [] }), capture: async () => ({ command, text: rows.flat().join('\n'), ...frame }) }]);
  for (let i = 0; i < 4; i++) await setImmediate();
  const { state, summary } = updates.at(-1);
  return { state, summary };
}

test('rows are joined where the terminal broke them, and nowhere else', () => {
  const join = (rows, joined, cols) => unwrap(rows, softWraps(rows, joined, cols)).lines;
  assert.deepEqual(join(['one two', 'three', 'four'], ['one twothree', 'four'], 7), ['one twothree', 'four']);
  // The spaces at the break are not in a capture of rows.
  assert.deepEqual(join(['one', '  two', 'x'], ['one      two', 'x'], 7), ['one      two', 'x']);
  assert.deepEqual(join(['日本語', '日本'], ['日本語日本'], 6), ['日本語日本']);
  assert.deepEqual(join(['aaaa', 'aaaa', 'aa', '', 'b'], ['aaaaaaaaaa', '', 'b'], 4), ['aaaaaaaaaa', '', 'b']);
  // Said to be broken, and yet not full: something else is there since.
  assert.deepEqual(join([' ❯ 1. Yes', '   2. No'], [' ❯ 1. Yes   2. No'], 48), [' ❯ 1. Yes', '   2. No']);
  // Full, and ended by the program.
  assert.deepEqual(join(['aaaa', 'bbbb'], ['aaaa', 'bbbb'], 4), ['aaaa', 'bbbb']);
  // Of another screen: as it is.
  for (const joined of [['aaaaXXXX'], ['aaaa'], ['aaaabbbb', 'more']]) assert.equal(softWraps(['aaaa', 'bbbb'], joined, 4), null);
  assert.deepEqual(unwrap(['a', 'b', 'c'], new Map([[0, 1]])).at, [0, 0, 1]);
});

test('a long command at a shell is told in one piece', async (t) => {
  const typed = '$ python3 tools/report.py --since monday';
  const cols = 24;
  const rows = [typed.slice(0, cols), typed.slice(cols), '3 rows written', '$'];
  assert.notEqual((await look(t, 'zsh', rows)).summary, 'Ran python3 tools/report.py --since monday. Output was 3 rows written.', 'not without its width');
  assert.equal((await look(t, 'zsh', rows, { cols })).summary, 'Ran python3 tools/report.py --since monday. Output was 3 rows written.');
  // A row of a table that is as wide as the terminal is not joined to the next.
  assert.equal((await look(t, 'zsh', ['$ make', '─'.repeat(cols), 'all built', '$'], { cols })).summary, 'Ran make. Output was all built.');
});

const lead = ['❯ Verify a test button', '⏺ Checking the preview.', '⏺ Calling preview 2 times, running 2 shell commands · 1m 7s…'];
const bar = ['─'.repeat(17), '❯', '─'.repeat(17), '  Large 5.6 low · 58% ctx', '  auto mode on · esc to interrupt'];
const spinner = '✻ Working… (6m 39s · ↓ 23.0k tokens)';
const asks = '  ⎿  Waiting for you in Preview: Send keys?';
const more = ['⏺ Called preview 2 times, ran 2 shell commands', '⏺ Checking the results now.'];
const WAITS = 'Claude Code needs you in Preview: Send keys?';

test('a tool that waits for you elsewhere is told while it does, and only by its own latest line', async (t) => {
  for (const [name, rows, said = WAITS] of [
    ['as it is', [...lead, asks, spinner]],
    ['without indentation', [...lead, asks.trim().replace('⎿  ', '⎿ '), spinner]],
    ['without its spinner', [...lead, asks]],
    ['on narrow screens', [...lead.slice(0, 2), '⏺ Calling preview 2 times, running', '  2 shell commands · 1m 7s…', '  ⎿  Waiting for you in Preview: Send keys', '     to the terminal?', '', spinner], 'Claude Code needs you in Preview: Send keys to the terminal?'],
    ['with a message in line', [...lead, asks, spinner, '❯ And then the docs']],
    ['again, after an answer', [...lead, asks, ...more, lead[2], '  ⎿  Waiting for you in Preview: Open the page?', spinner], 'Claude Code needs you in Preview: Open the page?'],
  ]) {
    const seen = await look(t, 'claude', [rows, bar]);
    assert.deepEqual(seen, { state: 'waiting', summary: said }, name);
    // The mark of the call blinks.
    const off = rows.map((row) => row.replace(/^⏺ (?=Calling)/, '  '));
    assert.deepEqual(await look(t, 'claude', [off, bar]), seen, `${name}, without the mark`);
  }
  for (const [name, rows] of [
    ['nothing yet', [...lead, spinner]],
    ['it went on', [...lead, asks, ...more, spinner]],
    ['the call has ended', [...lead.slice(0, 2), '⏺ Called preview 2 times', asks, spinner]],
    ['another line of it since', [...lead, asks, '  ⎿  Clicked the button', spinner]],
    ['the output of a command', [...lead.slice(0, 2), '⏺ Bash(cat notes.txt)', asks, spinner]],
    ['another tool', [...lead.slice(0, 2), '⏺ Calling calendar 2 times…', asks, spinner]],
    ['said by the agent', [...lead.slice(0, 2), '⏺ It said this:', asks, spinner]],
    ['quoted by the user', ['❯ Why does it say this?', ...lead.slice(2).map((row) => '  ' + row), '  ' + asks, spinner]],
  ]) assert.equal((await look(t, 'claude', [rows, bar])).state, 'working', name);
  assert.equal((await look(t, 'claude', [lead, asks, '⏺ All done.', '✻ Worked for 6m 40s · done 9:14 AM', bar.slice(0, 4)])).state, 'idle');
});

test('the watcher tells it without a model, and goes on with the work', async (t) => {
  const network = t.mock.method(http, 'request', () => { throw new Error('unexpected model request'); });
  let now = 0;
  const updates = [];
  const watcher = createPaneWatcher({ model: 'off', now: () => now, onUpdate: (key, u) => updates.push(u) });
  t.after(() => watcher.close());
  let rows = [...lead, spinner, ...bar];
  const tab = { key: 'held', command: 'claude', readRecent: async () => ({ events: [] }), capture: async () => ({ command: 'claude', text: rows.join('\n') }) };
  watcher.sync([tab]);
  await setImmediate();
  for (const next of [[...lead, asks, spinner, ...bar], [...lead, asks, ...more, spinner, ...bar]]) {
    now += 2000;
    rows = next;
    watcher.activity(tab.key, { events: [] });
    await setImmediate();
  }
  assert.deepEqual(updates.map((u) => u.state), ['working', 'waiting', 'working']);
  assert.equal(updates[1].summary, WAITS);
  assert.doesNotMatch(updates[2].summary, /Preview:/);
  assert.equal(network.mock.callCount(), 0);
});

const RECAP = '※ recap: Goal: make the importer faster. It reads in batches now and 14 tests passed. Next: ask whether to publish it. (disable recaps in /config)';
const paused = (...between) => ['❯ Make the importer faster', '', '⏺ It reads in batches now, and 14 tests passed.', '', '✻ Worked for 2m 10s', '', ...between, '─'.repeat(30), '❯ ', '─'.repeat(30), '  Large 5.6 low · 58% ctx'];

test('a recap that Claude Code shows by itself is no news, and words about one are read', async (t) => {
  const plain = await look(t, 'claude', paused());
  for (const recap of [[RECAP, ''], ['※ recap: Goal: make the importer faster. It reads in', '  batches now. Next: ask whether to publish it.', '']]) assert.deepEqual(await look(t, 'claude', paused(...recap)), plain);
  assert.equal(withoutRecap([RECAP, '  and more', '⏺ It is published.'], 'Claude Code').join('|'), '||⏺ It is published.');
  // Written by the agent, by its user or by a command, it is theirs.
  for (const said of ['⏺ ※ recap: it is fixed.', '  ※ recap: it is fixed.', '  ⎿  ※ recap: it is fixed.', '❯ ※ recap: it is fixed.']) assert.deepEqual(withoutRecap([said], 'Claude Code'), [said]);
  assert.deepEqual(withoutRecap([RECAP], 'Codex'), [RECAP]);
});

test('the commands that an agent offers while one is typed are no news', () => {
  const offered = ['  ❯ /exit        Exit the CLI', '    /export      Save the conversation'];
  const rows = ['⏺ It is fixed.', '', ...offered, '─'.repeat(30), '❯ /ex', '─'.repeat(30)];
  assert.deepEqual(withoutOffered(rows), ['⏺ It is fixed.', '', '', '', ...rows.slice(4)]);
  // In the transcript it is a message like any other.
  const sent = ['❯ /exit', '⏺ Bye.', '─'.repeat(30), '❯ ', '─'.repeat(30)];
  assert.deepEqual(withoutOffered(sent), sent);
});

test('tmux says where a row was broken, and a blinking mark or a running clock is no change', { skip: spawnSync('tmux', ['-V']).status !== 0 }, async (t) => {
  const socket = process.env.DTMUX_TMUX_SOCKET;
  const tmux = (...args) => execFileSync('tmux', ['-u', '-L', socket, ...args], { encoding: 'utf8' }).trimEnd();
  t.after(() => spawnSync('tmux', ['-L', socket, 'kill-server']));
  const file = path.join(stateDir, 'screen');
  const turn = (mark, time, ask) => ['❯ Verify a test button', '', '⏺ Checking the preview.', '', `${mark} Calling preview 2 times, running 2 shell commands · ${time}…`, `  ⎿  Waiting for you in Preview: ${ask}`, '', '✻ Working… (6m 39s · ↓ 23.0k tokens)', '', '─'.repeat(40), '❯ ', '─'.repeat(40), '  auto mode on · esc to interrupt'].join('\n');
  tmux('-f', '/dev/null', 'new-session', '-d', '-x', '48', '-y', '24', 'sh');
  const pane = tmux('display-message', '-p', '#{pane_id}');
  const show = async (text) => {
    fs.writeFileSync(file, text + '\n<end>');
    tmux('respawn-pane', '-k', '-t', pane, `printf '\\033[2J\\033[H'; cat '${file}'; sleep 60`);
    for (let i = 0; i < 200 && !tmux('capture-pane', '-p', '-t', pane).includes('<end>'); i++) await delay(20);
  };
  const updates = [];
  let now = 0;
  const watcher = createPaneWatcher({ model: 'off', now: () => now, onUpdate: (key, u) => updates.push([u.state, u.summary]) });
  t.after(() => watcher.close());
  const tab = { key: 'one', command: 'claude', readRecent: async () => ({ events: [] }), capture: async (options) => ({ ...(await capture(pane, options)), command: 'claude' }) };
  const seen = async (text) => {
    await show(text);
    now += 2000;
    const before = updates.length;
    if (before) watcher.activity('one', { events: [] });
    else watcher.sync([tab]);
    for (let i = 0; i < 20; i++) await delay(10);
    await setImmediate();
    return updates.length - before;
  };
  const long = 'Send the keys to the second terminal of the build?';
  assert.equal(await seen(turn('⏺', '58s', long)), 1);
  const frame = await capture(pane);
  assert.ok(frame.wraps.size >= 2, 'the call and what it asks are both broken');
  assert.deepEqual(updates.at(-1), ['waiting', `Claude Code needs you in Preview: ${long}`]);
  assert.deepEqual([await seen(turn(' ', '59s', long)), await seen(turn('⏺', '1m 1s', long)), await seen(turn(' ', '1m 2s', long))], [0, 0, 0]);
  assert.equal(await seen(turn(' ', '1m 3s', 'Open it?')), 1);
});
