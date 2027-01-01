import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { MAX_PAST, choosePast, createPaneWatcher, sourceText } from '../server/pane-watcher.js';
import { concise, summarizeScreen } from '../server/watcher-ollama.js';

const pane = (key, command, text) => ({
  key, command,
  readRecent: async () => ({ events: [] }),
  capture: async () => ({ command, text }),
});

const codexHome = '>_ OpenAI Codex (v1.0)\n~/sample\n⣿⣿ ⣿⣿\nLocal ⌃x b cycle';
const claudeHome = '▐▛█ Claude Code v1.0\n▝█ Model name\n▝▝ ~/sample\n✉ News · /letter to open\n○ low · /effort';
const codexExit = 'Disconnected. No turn is running.\nTo reconnect, run:\n  codex resume example';

function watch(t, options = {}) {
  const updates = [];
  const watcher = createPaneWatcher({ model: 'off', ...options, onUpdate: (key, update) => updates.push({ key, ...update }) });
  t.after(() => watcher.close());
  return { watcher, updates };
}

test('the latest visible terminal activity wins over old requests, errors, placeholders and quoted UI text', async (t) => {
  const { watcher, updates } = watch(t);
  const cases = [
    ['codex', 'Press enter to confirm\n✔ Approved\n• Running tests (32s • esc to interrupt)\n› Explain this project\n84% left', 'working'],
    ['claude', '✻ Working…\n⏺ Which directory should I use?\n❯\nOpus 5.6 · 60% ctx', 'waiting'],
    ['codex', 'Enter to select · Esc to cancel', 'waiting'],
    ['python3', 'Found 80 files.\nDestination [./out]: ', 'waiting'],
    ['claude', '⎿ Not logged in · Please run /login\n❯', 'logged-out'],
    ['codex', '■ Your session has expired. Please sign in again.\n› Try a new feature\nCodex CLI', 'logged-out'],
    ['codex', '• Which module needs the fix?\n› The reader\n• Exploring reader.js\n› Explain a file\n54% left', 'working'],
    ['codex', '■ Your refresh token could not be refreshed.\n› Suggest a task\n← for agents · ? for shortcuts', 'logged-out'],
    ['claude', '⏺ API Error: 401 Unauthorized. Run /login.\n❯\nOpus 5.6 low │ 24% ctx', 'logged-out'],
    ['claude', '∷ API Error: The network connection was interrupted.\n❯ Try again', 'error'],
    ['codex', '■ stream disconnected before completion: connection closed\n› Explain this codebase\n80% left', 'error'],
    ['git', '$ /bin/codex\n' + codexExit + '\n$', 'idle'],
    ['zsh', '$ codex\n' + codexExit + '\n$', 'idle'],
    ['git', '$ codex\nPlease sign in again.\n' + codexExit + '\n$', 'logged-out'],
    ['git', '$ codex\nAPI Error: 401 Unauthorized\n' + codexExit + '\n$', 'logged-out'],
    ['git', codexExit + '\nRunning checks', 'working'],
    ['codex', '■ Request timed out. Retrying in 2s…\n› Run the tests', 'working'],
    ['claude', '∷ API Error: Connection lost\n⏺ Reconnecting… (2/4)', 'working'],
    ['codex', '• Reconnecting… (4/4)\n■ The last attempt failed.\n› Describe this project', 'error'],
    ['codex', '─ Worked for 8s ─\n• Fixed the "stream disconnected" test.\n› Ask Codex anything', 'idle'],
    ['codex', '╭────╮\n│ >_ OpenAI Codex (v1.0) │\n╰────╯\nTip: Try /model.\n› Improve the docs\n← for agents · ? for shortcuts', 'idle'],
    ['claude', '╭── Claude Code v1 ──╮\n│ Welcome back │\n╰───────────────────╯\n❯ Try "run tests"\n⏵⏵ auto mode on (shift+tab to cycle)', 'idle'],
    ['codex', codexHome + '\n• Which module should I use?\n› Suggest a task', 'waiting'],
    ['claude', claudeHome + '\n⏺ Running the test suite\n❯', 'working'],
    ['codex', '─ Worked for 3s ─\n• Fixed stale links.\n› Pick a task\nContext 2% used\n← for agents · ? for shortcuts', 'idle'],
    ['codex', '>_ OpenAI Codex (v0.180.0)\n   ~/work\n› Winter inventory\n• Reviewed the Winter inventory data.\n› Ask Codex to do anything\n  qa-only default · ~/work\n  ← for agents · ? for shortcuts', 'idle'],
    ['codex', '>_ OpenAI Codex (v0.180.0)\n   ~/work\n› Ask Codex to do anything\n  qa-only default · ~/work\n  ← for agents · ? for shortcuts', 'idle'],
    ['codex', '› Winter inventory\n• Reviewed some data.\n• Working (12s • esc to interrupt)\n› Ask Codex to do anything\n  qa-only default · ~/work\n  ← for agents · ? for shortcuts', 'working'],
    ['codex', '› Winter inventory\n› Ask Codex to do anything\n  qa-only default · ~/work\n  ← for agents · ? for shortcuts', 'working'],
    ['codex', '› Winter inventory\n• Shall I update the forecast?\n› Ask Codex to do anything\n  qa-only default · ~/work\n  ← for agents · ? for shortcuts', 'waiting'],
    ['bash', "host:~ user$ clear; printf 'Publish? [y/N] '; read answer", 'working'],
    ['bash', 'Publish? [y/N]', 'waiting'],
    ['codex', '• Do we ship both themes?\n› Pick a task\nContext 2% used\n← for agents · ? for shortcuts', 'waiting'],
    ['node', '✔ shows "Not logged in" on failure\n⠦ Running 92 tests', 'working'],
    ['node', 'package name: (demo)', 'waiting'],
    ['zsh', '% pytest\n2 failed, 400 passed in 12.3s\n%', 'error'],
    ['zsh', '% pytest\n1 failed, 3 passed\n% pytest\n4 passed\n%', 'idle'],
    ['claude', 'Error: exit code 1\n⏺ Fixed the race, 81 tests passed.\n✻ Cooked for 43s · done 10:12 AM\n❯', 'idle'],
    ['zsh', 'src/index.ts: error TS2322: Type mismatch\nFound 1 error\n~/project %', 'error'],
    ['zsh', '% tar xf a.tar\ntar: Error opening archive: Failed to open a.tar\n%', 'error'],
    ['bash', 'Last login: Wed\nuser@host:~$', 'idle'],
    ['bash', 'user@host:~$ false\nError: failed\nuser@host:~$ pwd\n/home/user\nuser@host:~$', 'idle'],
    ['zsh', '[host] ~/work $ ./build\nBuilding the release\n[host] ~/work $', 'idle'],
    ['zsh', '% old\nError: missing file\n% new\n17 tests passed\n%', 'idle'],
  ];
  watcher.sync(cases.map(([command, text], i) => pane(String(i), command, text)));
  await setImmediate();
  assert.equal(updates.length, cases.length);
  for (const [i, [, text, expected]] of cases.entries()) {
    const update = updates.find((u) => u.key === String(i));
    assert.equal(update.state, expected, text);
    assert.equal(update.model, 'rules');
    assert.ok(update.summary && update.summary.length <= 240);
  }
});

test('agent launch drops the prior shell result and welcome art without model inference', async (t) => {
  const network = t.mock.method(http, 'request', () => { throw new Error('unexpected model request'); });
  const { watcher, updates } = watch(t, { model: 'small' });
  const launch = (command) => pane(command, command, '8 tests passed\n[host] ~/sample $ cd src && /bin/' + command);
  const tabs = [launch('codex'), launch('claude')];
  watcher.sync(tabs);
  await setImmediate();
  assert.deepEqual(updates.map((u) => u.state), ['starting', 'starting']);
  tabs[0].capture = async () => ({ text: codexHome + '\n› Suggest a task\n← for agents · ? for shortcuts' });
  tabs[1].capture = async () => ({ text: claudeHome + '\n❯ Try a task\n⏵⏵ auto mode on' });
  for (const tab of tabs) watcher.activity(tab.key, { events: [{ kind: 'start' }] });
  await setImmediate();
  assert.deepEqual(updates.slice(2).map((u) => u.state), ['idle', 'idle']);
  assert.equal(network.mock.callCount(), 0);
});

test('an agent question supersedes work, then its answer and result supersede the question', async (t) => {
  let now = 0;
  const { watcher, updates } = watch(t, { now: () => now });
  let output = '› Update the importer\n• Running checks (2s • esc to interrupt)';
  const tab = pane('turn', 'codex', '');
  tab.capture = async () => ({ text: output + '\n› Explain this file\n← for agents · ? for shortcuts' });
  watcher.sync([tab]);
  await setImmediate();
  for (const change of ['• Should I include CSV?', '› Yes\n• Running CSV tests', '• Done. The importer accepts CSV.']) {
    now += 2000;
    output += '\n' + change;
    watcher.activity(tab.key, { events: [] });
    await setImmediate();
  }
  assert.deepEqual(updates.map((u) => u.state), ['working', 'waiting', 'working', 'idle']);
  assert.equal(updates.at(-1).summary, 'Done. The importer accepts CSV.');
});

test('soft restart recovers split OSC markers from cast output, then live markers take over', async (t) => {
  const { watcher, updates } = watch(t);
  const tab = pane('one', 'zsh', 'done\n%');
  tab.readRecent = async () => ({
    events: [[0, 'o', '\x1b]133;C\x07'], [1, 'r', '90x40'], [2, 'o', '\x1b]13'], [3, 'o', '3;D;17\x07']],
  });
  watcher.sync([tab]);
  await setImmediate();
  assert.equal(updates.at(-1).state, 'error');
  assert.match(updates.at(-1).summary, /17/);
  watcher.activity(tab.key, { events: [{ kind: 'command', text: 'do not echo' }, { kind: 'start' }] });
  await setImmediate();
  assert.equal(updates.at(-1).state, 'working');
  watcher.activity(tab.key, { events: [{ kind: 'end', code: 0 }] });
  await setImmediate();
  assert.equal(updates.at(-1).state, 'idle');
  assert.doesNotMatch(JSON.stringify(updates), /do not echo/);
});

test('a transient capture failure recovers, a forgotten recording cannot update a reused pane', async (t) => {
  let now = 1000;
  const { watcher, updates } = watch(t, { now: () => now });
  const tab = pane('original', 'zsh', '$');
  watcher.sync([tab]);
  await setImmediate();
  const capture = tab.capture;
  tab.capture = async () => { throw new Error('temporarily gone'); };
  now += 3000;
  watcher.activity(tab.key, { events: [] });
  await setImmediate();
  assert.equal(updates.at(-1).state, 'unavailable');
  tab.capture = capture;
  now += 3000;
  watcher.sync([tab]);
  await setImmediate();
  assert.equal(updates.at(-1).state, 'idle');

  const late = Promise.withResolvers();
  tab.capture = () => late.promise;
  now += 3000;
  watcher.activity(tab.key, { events: [] });
  watcher.sync([pane('replacement', 'zsh', '$')]);
  await setImmediate();
  late.resolve({ text: 'fatal: stale' });
  await setImmediate();
  assert.equal(updates.at(-1).key, 'replacement');
  assert.deepEqual(updates.map((u) => u.state), ['idle', 'unavailable', 'idle', 'idle']);
});

// An isolated loopback service. These tests never use the developer's Ollama.
async function stub(t, handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = data ? JSON.parse(data) : undefined;
    calls.push({ url: req.url, body });
    const result = handler(req.url, body, res);
    if (result) res.end(JSON.stringify(result));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: server.address().port, calls };
}

const inventory = { models: [{ name: 'small:latest' }] };
const answer = (value) => ({ done: true, message: { content: JSON.stringify(value) } });
const working = { state: 'working', summary: 'Building the dashboard.' };

async function until(ready) {
  const deadline = Date.now() + 3000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for a local summary');
    await delay(5);
  }
}

test('only local installed models receive bounded, cleaned terminal data, and redirects are refused', async (t) => {
  let response = inventory;
  const { port, calls } = await stub(t, (url, body, res) => {
    if (url === '/api/chat') return answer(working);
    if (response) return response;
    res.writeHead(307, { Location: '/redirected' });
    res.end();
  });
  const frame = { command: 'node', text: 'lost prefix' + 'x'.repeat(5000) + '\nAPI_KEY=private-value\n$ codex --flag resume 0000-demo\n\x1b[32mBuilding the dashboard.\x1b[0m' };
  const options = { model: 'small', port };
  await assert.rejects(summarizeScreen(frame, { model: 'small:cloud', port }));
  assert.equal(calls.length, 0);
  response = { models: [{ name: 'small:latest', remote_host: 'https://example.org' }] };
  await assert.rejects(summarizeScreen(frame, options));
  response = null;
  await assert.rejects(summarizeScreen(frame, options));
  assert.deepEqual(calls.map((c) => c.url), ['/api/tags', '/api/tags']);
  response = inventory;
  assert.deepEqual(await summarizeScreen(frame, options), working);
  const payload = calls.at(-1).body;
  assert.equal(payload.stream, false);
  assert.equal(payload.think, false);
  assert.equal(payload.format.type, 'object');
  const content = payload.messages[1].content;
  assert.match(content, /Building the dashboard/);
  assert.doesNotMatch(content, /lost prefix|private-value|0000-demo|\x1b/);
  assert.ok(content.length < 4900);
});

test('a missing model falls back and retries on an unchanged, quiet screen', async (t) => {
  let available = false;
  const { port, calls } = await stub(t, (url) => {
    if (url === '/api/tags') return available ? inventory : { models: [] };
    return answer(working);
  });
  let now = 1000;
  const { watcher, updates } = watch(t, { port, model: 'small', now: () => now });
  const tab = pane('one', 'node', 'Building');
  watcher.sync([tab]);
  await until(() => updates.at(-1)?.error);
  assert.equal(updates.at(-1).model, 'rules');
  assert.equal(updates.at(-1).state, 'working');
  available = true;
  assert.match(updates.at(-1).error, /not installed.*ollama pull small/);
  assert.equal(updates.at(-1).retryAt, 6000);
  now += 4000;
  watcher.sync([tab]);
  await setImmediate();
  assert.equal(calls.length, 1);
  now += 1000;
  watcher.sync([tab]);
  await until(() => updates.at(-1).model === 'small');
  assert.equal(updates.at(-1).error, undefined);
  assert.equal(updates.at(-1).summary, working.summary);
  now += 30000;
  watcher.activity(tab.key, { events: [] });
  await setImmediate();
  assert.equal(calls.length, 3);
});

test('spinner-only changes do not trigger another inference or replace a good summary', async (t) => {
  const { port, calls } = await stub(t, (url) => url === '/api/tags' ? inventory : answer(working));
  let now = 0;
  const { watcher, updates } = watch(t, { port, model: 'small', now: () => now });
  const tab = pane('one', 'claude', '❯ Build the dashboard\n✶ Cooking… (2s · ↓ 352 tokens)\nOpus · esc to interrupt');
  watcher.sync([tab]);
  await until(() => updates.at(-1)?.model === 'small');
  now += 20000;
  tab.capture = async () => ({ text: '❯ Build the dashboard\n✻ Cooking… (22s · ↓ 2.5k tokens · thought for 4s)\nOpus · esc to interrupt' });
  watcher.activity(tab.key, { events: [] });
  await delay(20);
  assert.equal(calls.length, 2);
  assert.equal(updates.at(-1).summary, working.summary);
});

test('the local model sees the current turn and its real work without the future suggestion or status bar', async (t) => {
  const { port, calls } = await stub(t, (url) => url === '/api/tags' ? inventory : answer(working));
  const { watcher, updates } = watch(t, { port, model: 'small' });
  watcher.sync([pane('one', 'codex', [
    '• Should I change the sidebar?',
    '› Focus on the dashboard',
    '• Running the dashboard build (3m 30s • esc to interrupt)',
    '› Summarize the repository',
    'GPT-6 · Context 50% used · ~/dashboard · weekly 80% left',
    '← for agents · ? for shortcuts    ∞ Persistent',
  ].join('\n'))]);
  await until(() => updates.at(-1)?.model === 'small');
  const content = calls.at(-1).body.messages[1].content;
  assert.match(content, /Running the dashboard build/);
  assert.doesNotMatch(content, /sidebar|Summarize the repository|50%|80%|shortcuts/);
});

test('backpressure coalesces output, rotates among tabs and drops an answer overtaken by a prompt', async (t) => {
  let delayed;
  const { port, calls } = await stub(t, (url, body, res) => {
    if (url === '/api/tags') return inventory;
    if (!delayed) {
      delayed = res;
      return;
    }
    return answer(working);
  });
  let now = 0;
  const { watcher, updates } = watch(t, { port, model: 'small', now: () => now });
  const first = pane('first', 'python3', 'Running export ...');
  const second = pane('second', 'npm', 'Building dashboard ...');
  watcher.sync([first, second]);
  await until(() => delayed);
  assert.equal(calls.length, 2);
  first.capture = async () => ({ text: 'Destination [./out]:' });
  now += 7000;
  for (let i = 0; i < 50; i++) watcher.activity(first.key, { events: [] });
  await setImmediate();
  assert.equal(updates.at(-1).state, 'waiting');
  assert.equal(calls.length, 2);
  delayed.end(JSON.stringify(answer({ state: 'working', summary: 'Stale export progress.' })));
  await until(() => updates.some((u) => u.model === 'small'));
  assert.deepEqual(updates.filter((u) => u.model === 'small').map((u) => u.key), ['second']);
  assert.equal(updates.findLast((u) => u.key === 'first').summary, 'python3 asks: Destination [./out]:');
  assert.equal(calls.length, 4); // the question needed no model
});

test('contradictory model text cannot invent success, progress or authentication failures', async (t) => {
  const { port, calls } = await stub(t, (url, body) => {
    if (url === '/api/tags') return inventory;
    if (body.messages[1].content.includes('Press enter')) return answer({ state: 'waiting', summary: 'Successfully completed export.' });
    if (body.messages[1].content.includes('7/9')) return answer({ state: 'working', summary: 'Running tests at 7%.' });
    if (body.messages[1].content.includes('Disconnected')) return answer({ state: 'logged-out', summary: 'Session disconnected.' });
    return answer(working);
  });
  const { watcher, updates } = watch(t, { port, model: 'small' });
  watcher.sync([
    pane('prompt', 'python3', 'Press enter to continue'),
    pane('tests', 'npm', 'Running tests 7/9'),
    pane('new', 'bash', 'user$'),
    pane('login', 'claude', 'Not logged in'),
    pane('closed', 'git', '$ codex\n' + codexExit + '\n$'),
    pane('disconnected', 'bash', '$ service\nDisconnected.\n$'),
    pane('last', 'npm', 'Building dashboard'),
  ]);
  await until(() => updates.at(-1)?.model === 'small');
  // A short result and an agent that left need no model.
  assert.equal(calls.length, 6);
  assert.match(updates.find((u) => u.key === 'closed').summary, /resume/);
  assert.equal(updates.find((u) => u.key === 'disconnected').state, 'idle');
  assert.deepEqual(updates.filter((u) => u.model === 'small').map((u) => u.key), ['last']);
  assert.match(updates.find((u) => u.key === 'tests').summary, /7\/9/);
});

test('closing the watcher cancels blocked model requests without waiting for the deadline', { timeout: 2000 }, async (t) => {
  const { port, calls } = await stub(t, (url) => {
    if (url === '/api/tags') return inventory;
  });
  const { watcher, updates } = watch(t, { port, model: 'small' });
  watcher.sync([pane('one', 'node', 'Building')]);
  await until(() => calls.length === 2);
  await watcher.close();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].error, undefined);
});

test('a visible question is quoted from its latest line, redacted, and a returned prompt is not still working', async (t) => {
  const { port } = await stub(t, (url) => url === '/api/tags' ? inventory : answer({ state: 'working', summary: 'Pulling changes.' }));
  const { watcher, updates } = watch(t, { port, model: 'small' });
  watcher.sync([
    pane('yn', 'node', '[host] /src $ node export.mjs\nValidating 3/14 templates\n14 templates validated\nInclude attachments? [y/N]'),
    pane('menu', 'claude', '❯ Rename it\n⏺ I found 14 imports.\nDo you want to proceed with the edit?\n❯ 1. Yes\n  2. No\nEnter to select'),
    pane('paren', 'ssh', 'ED25519 key fingerprint is abc.\nContinue connecting (yes/no/[fingerprint])?'),
    pane('enter', 'node', 'Releasing\nEnter version number: '),
    pane('value', 'terraform', 'Do you want to perform these actions?\n  Only yes is accepted.\n  Enter a value:'),
    pane('answered', 'python3', 'Enter version number: 1.2\nEnter a tag:\nPublishing'),
    pane('secret', 'node', 'Use API_KEY=private-value? [y/N]'),
    pane('over', 'zsh', '$ git pull\nAlready up to date.\n$'),
    pane('running', 'git', 'Receiving objects'),
  ]);
  await until(() => updates.some((u) => u.key === 'running' && u.model === 'small'));
  const last = (key) => updates.findLast((u) => u.key === key);
  assert.equal(last('yn').summary, 'node asks: Include attachments? [y/N]');
  assert.equal(last('menu').summary, 'Claude Code asks: Do you want to proceed with the edit?');
  assert.equal(last('paren').summary, 'ssh asks: Continue connecting (yes/no/[fingerprint])?');
  assert.equal(last('enter').summary, 'node asks: Enter version number:');
  assert.equal(last('value').summary, 'terraform asks: Do you want to perform these actions?');
  assert.equal(last('answered').state, 'working');
  assert.equal(last('secret').state, 'waiting');
  assert.doesNotMatch(last('secret').summary, /private-value/);
  assert.deepEqual([last('over').state, last('over').model], ['idle', 'rules']);
});

test('a count on the screen does not support a date', async (t) => {
  const { port } = await stub(t, (url, body) => {
    if (url === '/api/tags') return inventory;
    const { content } = body.messages[1];
    return answer({ state: 'working', summary: content.includes('14 templates') ? 'Exporting for December 14th.' : 'Exporting for December 3RD.' });
  });
  const { watcher, updates } = watch(t, { port, model: 'small' });
  watcher.sync([pane('count', 'node', 'Exporting December\n14 templates loaded'), pane('date', 'node', 'Exporting December 3rd')]);
  await until(() => updates.some((u) => u.key === 'date' && u.model === 'small'));
  assert.deepEqual(updates.filter((u) => u.model === 'small').map((u) => u.key), ['date']);
});

const FOOTER = '\n──────\n❯ push the branch\n──────\n  Opus 5.6 low │ 13% ctx\n  ⏵⏵ bypass permissions on (shift+tab to cycle)';
const REQUEST = '❯ Read notes.md, check it, and wait for Sam to say what is next.\n';
const ANSWER = REQUEST + "  Read 1 file, ran 1 shell command\n⏺ The notes match git. I changed nothing, and I didn't run the tests.\n\n  Git state\n" +
  '  - 2 failed checks were fixed before\n'.repeat(12) + "\n  I'm waiting for Sam to say what's next.\n\n✻ Cogitated for 9s · done 12:40 PM\n";

test('a live agent works, asks or is idle, and an ended turn is quoted, not reworded', async (t) => {
  const network = t.mock.method(http, 'request', () => { throw new Error('unexpected model request'); });
  const { watcher, updates } = watch(t, { model: 'small' });
  const cases = [
    ['claude', REQUEST + FOOTER, 'working', 'Claude Code is working on your request.'],
    ['claude', ANSWER + FOOTER, 'idle', "The notes match git. I changed nothing, and I didn't run the tests."],
    ['claude', REQUEST + '⏺ There are two parsers.\n  Which one should I change?\n✻ Baked for 9s · done 12:40 PM' + FOOTER, 'waiting', 'Claude Code asks: Which one should I change?'],
    ['codex', '› Check it\n─ Worked for 1m 08s ─\n• Two problems found.\n' + '  - the cache is never cleared\n'.repeat(11) + '  - 1 test failed before\n› Ask Codex to do anything\n  ? for shortcuts', 'idle', 'Two problems found.'],
    ['codex', '› Audit the report\n• Reviewed 5 items.\n  Would you like me to run the remaining cases?\n› ', 'waiting', 'Codex asks: Would you like me to run the remaining cases?'],
    ['codex', '› Analyze the report\n• Which file should I use?\n› The one in /tmp/letters\n› ', 'working', 'Codex is working on your request.'],
    ['claude', '❯ Analyze the report\n⏺ Which file should I use?\n❯ The one in /tmp/letters\n  and the one next to it' + FOOTER, 'working', 'Claude Code is working on your request.'],
    ['codex', '› Go on\n■ stream disconnected: connection closed\n› Try again\n› ', 'working', 'Codex is working on your request.'],
  ];
  watcher.sync(cases.map(([command, text], i) => pane(String(i), command, text)));
  await setImmediate();
  assert.deepEqual(updates.map((u) => [u.state, u.summary]), cases.map((c) => c.slice(2, 4)));
  assert.equal(network.mock.callCount(), 0);
  const plain = watch(t);
  plain.watcher.sync([
    ...['✽ Ebbing…', '· Ebbing…', '✻ Ebbing… (3s · ↓ 229 tokens · thinking with low effort)'].map((spin) => pane(spin, 'claude', REQUEST + spin + FOOTER)),
  ]);
  await setImmediate();
  assert.deepEqual(plain.updates.map((u) => u.state), ['working', 'working', 'working']);
});

test('an idle agent that redraws its notices, or says it is idle, stays idle and says nothing new', async (t) => {
  let now = 0;
  const { watcher, updates } = watch(t, { now: () => now });
  const tab = pane('one', 'claude', ANSWER + FOOTER);
  watcher.sync([tab]);
  await setImmediate();
  for (const notice of ['Checking for updates… ✘ Auto-update failed · Run claude doctor', '✘ Auto-update failed · Run claude doctor', 'Image in clipboard · ctrl+v to paste']) {
    for (const text of [ANSWER + FOOTER + '\n' + notice, ANSWER + notice + FOOTER]) {
      now += 3000;
      tab.capture = async () => ({ text });
      watcher.activity(tab.key, { events: [{ kind: 'notify', title: 'Claude Code', body: 'Claude is waiting for your input' }] });
      await setImmediate();
    }
  }
  assert.equal(updates.length, 1);
  now += 3000;
  tab.capture = async () => ({ text: ANSWER + '❯ Now push it\n✽ Pushing…' + FOOTER });
  watcher.activity(tab.key, { events: [] });
  await setImmediate();
  assert.equal(updates.at(-1).state, 'working');
});

test('a shell is idle once its command is over, a server is not, and a closed shell has ended', async (t) => {
  const { port } = await stub(t, (url, body) => url === '/api/tags' ? inventory : answer(body.messages[1].content.includes('>>>') ? { state: 'working', summary: 'The result is 2.' } : { state: 'idle', summary: 'Serving HTTP requests.' }));
  const { watcher, updates } = watch(t, { port, model: 'small' });
  watcher.sync([
    { ...pane('closed', 'zsh', ''), dead: true },
    pane('repl', 'python3', '>>> 1+1\n2\n>>>'),
    pane('server', 'python3', 'Serving HTTP on 0.0.0.0 port 9017\n"GET / HTTP/1.1" 200 -'),
  ]);
  await until(() => updates.filter((u) => u.model === 'small').length === 2);
  assert.deepEqual(updates.filter((u) => u.model === 'small').map((u) => [u.key, u.state]), [['repl', 'idle'], ['server', 'working']]);
  assert.equal(updates.find((u) => u.key === 'closed').state, 'ended');
  const rules = watch(t);
  rules.watcher.sync([pane('ok', 'zsh', '% npm test\n17 tests passed\n%'), pane('repl', 'python3', '>>> 1+1\n2\n>>>'), pane('watching', 'node', '17 tests passed\nWatching for changes')]);
  await setImmediate();
  assert.deepEqual(rules.updates.map((u) => [u.state, u.summary]), [['idle', 'Ran npm test. Output was 17 tests passed.'], ['idle', 'python3 is ready.'], ['working', 'node is active.']]);
});

test('useless answers are retried for good, asked differently, ever less often, until one is good', async (t) => {
  let reply = { done: true, done_reason: 'length', eval_count: 96, message: { content: '{"summary":"private words' } };
  const { port, calls } = await stub(t, (url) => url === '/api/tags' ? inventory : reply);
  const chats = () => calls.filter((c) => c.url === '/api/chat');
  let now = 0;
  const events = [];
  const { watcher, updates } = watch(t, { port, model: 'small', now: () => now, journal: (event, data) => events.push([event, data]) });
  const tab = pane('one', 'node', 'Building\n'.repeat(20) + 'Building the dashboard');
  watcher.sync([tab]);
  const waits = [];
  for (let i = 1; i <= 9; i++) {
    await until(() => chats().length === i && updates.at(-1).retryAt > now);
    assert.match(updates.at(-1).error, /cut off/);
    assert.doesNotMatch(updates.at(-1).error, /install|answer on port/);
    assert.equal(updates.at(-1).state, 'working');
    waits.push(updates.at(-1).retryAt - now);
    now = updates.at(-1).retryAt - 1;
    watcher.sync([tab]); // the screen is quiet, nobody is looking
    await setImmediate();
    assert.equal(chats().length, i, 'not early');
    if (i === 9) reply = answer(working);
    now++;
    watcher.sync([tab]);
  }
  assert.deepEqual(waits.map((ms) => ms / 1000), [5, 10, 20, 40, 80, 160, 300, 300, 300]);
  await until(() => updates.at(-1).model === 'small');
  assert.deepEqual([updates.at(-1).error, updates.at(-1).retryAt], [undefined, undefined]);
  const [first, second, third] = chats().map((c) => c.body);
  assert.ok(second.messages[1].content.length < first.messages[1].content.length);
  assert.ok(second.format.properties.summary.maxLength < first.format.properties.summary.maxLength);
  assert.notDeepEqual(second.options, third.options);
  assert.deepEqual(events.map((e) => e[0]), ['watcher.model.failed', 'watcher.model.recovered']);
  assert.deepEqual([events[0][1].code, events[0][1].tokens], ['truncated', 96]);
  assert.doesNotMatch(JSON.stringify([events, updates.map((u) => u.error)]), /private words|Building/);
});

test('an outage, a malformed answer and an error of the service are told apart; closing the tab ends it', async (t) => {
  let mode = 'service';
  const { port, calls } = await stub(t, (url, body, res) => {
    if (url === '/api/tags') return inventory;
    if (mode === 'service') return void res.writeHead(500).end();
    return { done: true, done_reason: 'stop', message: { content: '["nope"]' } };
  });
  let now = 0;
  const { watcher, updates } = watch(t, { port, model: 'small', now: () => now });
  const tab = pane('one', 'node', 'Building the dashboard');
  watcher.sync([tab]);
  await until(() => updates.at(-1)?.error);
  assert.match(updates.at(-1).error, /Ollama reported an error/);
  mode = 'malformed';
  now += 5000;
  watcher.sync([tab]);
  await until(() => /could not be used/.test(updates.at(-1).error));
  assert.equal(updates.at(-1).retryAt, now + 5000, 'the count starts again: the service is back');
  // A later screen with a question needs no model, so there is nothing wrong.
  now += 3000;
  tab.capture = async () => ({ text: 'Overwrite it? [y/N]' });
  watcher.activity(tab.key, { events: [] });
  await until(() => updates.at(-1).state === 'waiting');
  assert.equal(updates.at(-1).error, undefined);
  const before = calls.length;
  watcher.sync([]);
  now += 1e6;
  watcher.sync([]);
  await delay(20);
  assert.equal(calls.length, before);

  const closed = http.createServer().listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const unused = closed.address().port;
  closed.close();
  const down = watch(t, { port: unused, model: 'small', now: () => now });
  const other = pane('two', 'node', 'Building');
  down.watcher.sync([other]);
  const waits = [];
  for (let i = 0; i < 6; i++) {
    await until(() => down.updates.at(-1)?.retryAt > now);
    assert.match(down.updates.at(-1).error, new RegExp(`does not answer on port ${unused}`));
    waits.push((down.updates.at(-1).retryAt - now) / 1000);
    now = down.updates.at(-1).retryAt;
    down.watcher.sync([other]);
  }
  assert.deepEqual(waits, [5, 10, 20, 40, 60, 60]);
});

test('a summary is one line that ends at a sentence or a word', () => {
  assert.equal(concise('  Built it.\n Ran\tit. '), 'Built it. Ran it.');
  assert.equal(concise('First sentence here. ' + 'word '.repeat(60), 60), 'First sentence here.');
  const cut = concise('word '.repeat(60), 42);
  assert.ok(cut.length <= 42 && /word…$/.test(cut), cut);
});

// One program that goes from job to job, with all of it still on the screen.
const JOBS = ['Building invoice exports for December\nValidating 3/14 invoice templates', 'Starting the Alpine report for Berlin\nBuilding 4/17 Alpine report pages', '17 tests passed\nAlpine report is ready', 'Building a report for Buenos Aires\nProcessing 12/41 requests', 'Publish Madrid receipts? [y/N]'];
const jobs = JOBS.map((_, i) => ({ seq: i + 1, at: 1000 * (i + 1), command: 'Python', dead: false, text: ['fixture$ python3 during.py', ...JOBS.slice(0, i + 1)].join('\n') }));

test('a model that keeps telling the old job does not hide what came after it', async (t) => {
  let say = () => 'Python script generating invoice exports for December.';
  const { port, calls } = await stub(t, (url, body) => (url === '/api/tags' ? inventory : answer({ state: body.format.properties.state.enum[0], summary: say(body.messages[1].content) })));
  const { watcher } = watch(t, { port, model: 'small' });
  const past = async () => {
    const list = [];
    await watcher.summarizePast(jobs.slice(1), (e) => list.push(e), { signal: new AbortController().signal });
    return list.map((e) => [e.seq, e.summary, e.model]);
  };
  assert.deepEqual(choosePast(jobs.slice(1)).map((e) => e.seq), [2, 3, 4, 5]);
  assert.deepEqual(await past(), [
    [2, 'Starting the Alpine report for Berlin. Building 4/17 Alpine report pages.', 'rules'],
    [3, '17 tests passed. Alpine report is ready.', 'rules'],
    [4, 'Building a report for Buenos Aires. Processing 12/41 requests.', 'rules'],
    [5, 'Python asks: Publish Madrid receipts? [y/N]', 'rules'],
  ]);
  const last = calls.filter((c) => c.url === '/api/chat').at(-1).body.messages[1].content;
  assert.match(last, /12\/41/);
  assert.doesNotMatch(last, /December|Alpine/);
  say = (content) => (content.includes('12/41') ? 'Processing 12/41 requests for Buenos Aires.' : content.includes('17 tests') ? 'The Alpine report is ready and 17 tests passed.' : 'Building 4/17 Alpine report pages.');
  assert.deepEqual((await past()).map(([, , by]) => by), ['small', 'small', 'small', 'rules']);

});

// What a machine noted while nobody was connected.
const moment = (seq, text, more = {}) => ({ seq, at: seq * 1000, why: 'rest', command: 'python3', dead: false, text, ...more });

test('distinct outcomes of one command stay, the same progress is one, and all is bounded', () => {
  const past = choosePast([
    moment(1, 'Building 4/17 Alpine report pages'),
    moment(2, '17 tests passed\nAlpine report is ready'),
    moment(3, 'Processing 12/41 requests'),
    moment(4, 'Publish Madrid receipts? [y/N]'),
  ]);
  assert.deepEqual(past.map((e) => [e.seq, e.state]), [[1, 'working'], [2, 'working'], [3, 'working'], [4, 'waiting']]);
  assert.match(past[1].summary, /Alpine report is ready/);
  assert.match(past[3].summary, /Publish Madrid receipts\?/);
  assert.deepEqual(choosePast([4, 9, 17].map((n, i) => moment(i + 1, `Building ${n}/17 pages`))).map((e) => e.seq), [3]);
  const word = (i) => String.fromCharCode(97 + (i % 26), 97 + (Math.floor(i / 26) % 26), 113);
  const many = Array.from({ length: 300 }, (_, i) => moment(i + 1, i === 7 ? 'Error: disk full' : `${word(i)} ${word(i + 40)} went by`));
  const few = choosePast(many);
  assert.ok(few.length <= MAX_PAST && few.length > MAX_PAST / 2, String(few.length));
  assert.ok(few.some((e) => e.state === 'error'), 'a failure is not dropped for progress');
  assert.equal(few.at(-1).seq, 300);
  assert.deepEqual(few.map((e) => e.seq), few.map((e) => e.seq).sort((a, b) => a - b));
});

test('a screen is known again once its prompt is back, and another result on it is not', () => {
  const failed = 'vm$ make\nError: disk full';
  for (const text of [`${failed}\nvm$`, `${failed}\nvm$ \n`]) assert.equal(sourceText(text), sourceText(failed));
  const long = Array.from({ length: 23 }, (_, i) => (i === 15 ? 'vm$ make' : `line ${i}`)).join('\n');
  assert.equal(sourceText(long.slice(long.indexOf('\n') + 1) + '\nvm$'), sourceText(long), 'scrolled by the prompt');
  for (const text of ['vm$ make\nError: no such target\nvm$', `${failed}\nError: no such target`, `${failed}\nvm$ make\nError: disk full`]) assert.notEqual(sourceText(text), sourceText(failed));
  assert.notEqual(sourceText('vm$ df\nError: disk at 99%'), sourceText('vm$ df\nError: inodes at 99%'), 'not a prompt');
});

test('an update says which frame it is about, the model’s the one that the model was given', async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { port } = await stub(t, (url, body, res) => (url === '/api/tags' ? inventory : void held.then(() => res.end(JSON.stringify(answer(working))))));
  const { watcher, updates } = watch(t, { port, model: 'small' });
  let frame = { command: 'npm', text: 'Building dashboard', source: 'first' };
  const live = { ...pane('a', 'npm', ''), capture: async () => frame };
  watcher.sync([live]);
  await until(() => updates.length === 1);
  frame = { command: 'npm', text: 'Building dashboard\nstill at it', source: 'second' };
  release();
  await until(() => updates.at(-1).model === 'small');
  assert.deepEqual(updates.map((u) => [u.model, u.source]), [['rules', 'first'], ['small', 'first']]);
});

test('different results under the same header all stay, and a count that goes up is one', async (t) => {
  const HEADER = 'Linux release build for Alpine, working directory /repo/artifacts\nTest suite running here with packages installed on the worker\nCI tools ready. Server build in progress.\n';
  const { watcher } = watch(t);
  const told = async (lines, before = HEADER) => {
    const list = [];
    await watcher.summarizePast(lines.map((line, i) => moment(i + 1, before + line)), (e) => list.push(e), { signal: new AbortController().signal });
    return list;
  };
  for (const before of [HEADER, '', HEADER.replace('progress.', 'progress, 12% so far.')])
    for (const results of [
      ['17 tests passed', 'Report published', 'Deploy complete'],
      ['Unit tests passed', 'Integration tests passed', 'Release staged'],
      ['Frontend deploy to production complete', 'Backend deploy to production complete'],
      ['Building 20/20 pages', 'All pages are ready'],
    ]) {
      const list = await told(results, before);
      assert.deepEqual(list.map((e) => e.seq), results.map((_, i) => i + 1), results.join());
      results.forEach((line, i) => assert.ok(list[i].summary.includes(line) && list[i].model === 'rules', list[i].summary));
      // One under the other, as a log has them.
      assert.deepEqual((await told(results.map((_, i) => results.slice(0, i + 1).join('\n')), before)).map((e) => e.seq), results.map((_, i) => i + 1));
    }
  // A result that is cleared away is not lost with it.
  assert.deepEqual((await told(['17 tests passed', ''])).map((e) => e.seq), [1, 2]);
  const counts = ['Building 3/20 pages', 'Building 14/20 pages', 'Building 20/20 pages'];
  for (const before of [HEADER, '']) {
    assert.deepEqual((await told(counts, before)).map((e) => e.seq), [3]);
    assert.deepEqual((await told(counts.map((_, i) => counts.slice(0, i + 1).join('\n')), before)).map((e) => e.seq), [3]);
  }
  assert.ok((await told(Array.from({ length: 120 }, (_, i) => `Module ${String.fromCharCode(97 + (i % 26)).repeat(3 + Math.floor(i / 26))} published`))).length <= MAX_PAST);
});

test('with the model off, the past is told in order and says what ran', async () => {
  const watcher = createPaneWatcher({ onUpdate() {}, model: 'off' });
  const told = [];
  await watcher.summarizePast([
    moment(1, 'vm$ make test\n14 passed\nvm$', { command: 'bash' }),
    moment(2, 'vm$ make\nmake: *** [all] Error 1\nvm$', { command: 'bash' }),
    moment(3, 'bye', { command: 'bash', dead: true }),
  ], (e) => told.push(e), { signal: new AbortController().signal });
  await watcher.close();
  assert.deepEqual(told.map((e) => [e.seq, e.at, e.model]), [[1, 1000, 'rules'], [2, 2000, 'rules'], [3, 3000, 'rules']]);
  assert.match(told[0].summary, /make test.*14 passed/);
  assert.match(told[1].summary, /Error 1/);
  assert.equal(told[2].state, 'ended');
});
