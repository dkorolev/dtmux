// The lists of sessions that Claude Code and Codex show to resume one. The
// sessions in the fixtures are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { isSessionPicker, pickerRows } from '../server/agent-exit.js';
import { createPaneWatcher } from '../server/pane-watcher.js';

const screen = (name) => fs.readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), 'utf8').split('\n');
const agentIn = (name) => (name.startsWith('codex') ? 'Codex' : 'Claude Code');
const NAMES = ['claude-sessions-122', 'claude-sessions-53', 'claude-sessions-53-bottom', 'codex-sessions-122', 'codex-sessions-66', 'codex-sessions-comfortable'];
const TITLES = /Sunrise|Melody|River|Museum|Winter|Spring|Summer|Autumn/;

async function look(t, command, rows, frame = {}) {
  const updates = [];
  const watcher = createPaneWatcher({ model: 'small', onUpdate: (key, u) => updates.push(u) });
  t.after(() => watcher.close());
  watcher.sync([{ key: 'one', command, readRecent: async () => ({ events: [] }), capture: async () => ({ command, text: rows.join('\n'), ...frame }) }]);
  for (let i = 0; i < 6; i++) await setImmediate();
  return updates;
}

test('the lists of both agents are known at every width, and each by its own agent', () => {
  for (const name of NAMES) {
    const rows = screen(name);
    assert.ok(isSessionPicker(rows, agentIn(name)), name);
    assert.ok(!isSessionPicker(rows, agentIn(name) === 'Codex' ? 'Claude Code' : 'Codex'), name);
    const hidden = pickerRows(rows);
    assert.deepEqual(rows.filter((row, i) => /\p{L}/u.test(row) && !hidden.has(i)), [], name);
  }
  // Words about such a list are not one.
  for (const rows of [['⏺ Press enter to resume, or esc to close.'], ['❯ Resume session', '⏺ Which one?'], ['Resume a previous session', 'is what Codex calls it.']]) {
    assert.ok(!isSessionPicker(rows, 'Claude Code') && !isSessionPicker(rows, 'Codex'));
    assert.equal(pickerRows(rows).size, 0);
  }
});

test('a tab with such a list waits for a choice, and no title leaves it', async (t) => {
  const network = t.mock.method(http, 'request', () => { throw new Error('unexpected model request'); });
  for (const name of NAMES) {
    const agent = agentIn(name);
    const updates = await look(t, agent === 'Codex' ? 'codex' : 'claude', screen(name));
    assert.deepEqual(updates.map((u) => [u.state, u.summary]), [['waiting', `${agent} is waiting for you to choose a session to resume. You can say which in an instruction, such as “open the latest”.`]], name);
    assert.doesNotMatch(JSON.stringify(updates), TITLES, name);
    assert.equal(updates[0].choice, 'session', name);
  }
  // Rows above the screen are from before it.
  const rows = screen('claude-sessions-53');
  const above = ['❯ Fix the importer', '⏺ It reads in batches now, and 14 tests passed.', ''];
  assert.equal((await look(t, 'claude', [...above, ...rows], { above: above.length })).at(-1).state, 'waiting');
  assert.equal(network.mock.callCount(), 0);
});

test('a list that was closed says nothing, and the work under it is told', async (t) => {
  const rows = [...screen('claude-sessions-53'), '', '❯ Fix the importer', '', '⏺ It reads in batches now, and 14 tests passed.', '', '✻ Worked for 2m 10s', '', '─'.repeat(30), '❯ ', '─'.repeat(30)];
  assert.ok(!isSessionPicker(rows, 'Claude Code'));
  const updates = [];
  const watcher = createPaneWatcher({ model: 'off', onUpdate: (key, u) => updates.push(u) });
  t.after(() => watcher.close());
  watcher.sync([{ key: 'one', command: 'claude', readRecent: async () => ({ events: [] }), capture: async () => ({ command: 'claude', text: rows.join('\n') }) }]);
  for (let i = 0; i < 6; i++) await setImmediate();
  assert.equal(updates.at(-1).state, 'idle');
  assert.match(updates.at(-1).summary, /14 tests passed/);
  assert.doesNotMatch(JSON.stringify(updates), TITLES);
});

test('another list that an agent shows is told of as one, and a prompt as none', async (t) => {
  const asks = ['⏺ Which database?', '', '❯ 1. Postgres', '  2. Redis', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel'];
  assert.equal((await look(t, 'claude', asks)).at(-1).choice, 'item');
  assert.equal((await look(t, 'zsh', asks)).at(-1).choice, undefined);
  assert.equal((await look(t, 'claude', ['⏺ Saved the report.', '', '─'.repeat(30), '❯ ', '─'.repeat(30)])).at(-1).choice, undefined);
});

test('a list on a machine is not said to take an instruction', async (t) => {
  const updates = [];
  const watcher = createPaneWatcher({ model: 'off', onUpdate: (key, u) => updates.push(u) });
  t.after(() => watcher.close());
  const text = screen('claude-sessions-53').join('\n');
  watcher.sync([{ key: 'one', command: 'claude', remote: true, readRecent: async () => ({ events: [] }), capture: async () => ({ command: 'claude', text }) }]);
  for (let i = 0; i < 6; i++) await setImmediate();
  assert.deepEqual(updates.map((u) => [u.state, u.summary]), [['waiting', 'Claude Code is waiting for you to choose a session to resume.']]);
});
