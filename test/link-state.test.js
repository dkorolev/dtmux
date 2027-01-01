// How far a tracked remote tab is, and that the last thing said of it is what stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { lifecycle, makeLinkWriter } from '../server/readiness.js';
import { isStale, linkText, recordingText, tabBadge, tabLabel } from '../public/tab-summary.js';

const REC = '0-1767000000-5';

test('a machine is live only with a connection, a recorder that runs and nothing left to catch up with', () => {
  const live = { rec: REC };
  const state = (more, link = 'live', shell = live) => lifecycle({ address: '192.0.2.1', stage: 'attached', ...more }, link, shell).state;
  assert.equal(state({}), 'live');
  assert.equal(state({ stage: null }), 'live', 'with a helper of an earlier version');
  // That one clears its flag to ask something, before there is any machine.
  assert.equal(state({ address: null, stage: null, connecting: false }, 'connecting', {}), 'waiting_for_machine');
  for (const [more, want] of [[{ address: null }, 'waiting_for_machine'], [{ stage: 'machine' }, 'waiting_for_machine'], [{ stage: 'making' }, 'making'], [{ stage: 'question' }, 'question'], [{ connecting: true }, 'connecting'], [{ stage: 'dropped' }, 'dropped'], [{ stage: 'failed' }, 'failed'], [{ ended: true, stage: 'question' }, 'ended'], [{ dead: true }, 'helper_ended']]) assert.equal(state(more), want, JSON.stringify(more));
  for (const [link, shell, want] of [['offline', live, 'offline'], ['catching-up', live, 'catching_up'], ['connecting', live, 'connecting'], [null, live, 'unknown'], ['live', {}, 'starting_recorder'], ['live', { problem: true }, 'recorder_problem'], ['live', { ...live, catching: true }, 'catching_up'], ['live', { ...live, gone: true }, 'shell_ended'], ['live', { ...live, problem: true }, 'recorder_problem']]) assert.equal(state({}, link, shell), want);
});

test('the page says how far the machine is, and does not show what is old as how it is', () => {
  const at = Date.now();
  const status = (tab, link = 'live', shell = { rec: REC }, more = {}) => ({ state: 'waiting', summary: 'Asks.', history: [], recording: true, link: { state: link, at }, machine: lifecycle({ address: 'a', stage: 'attached', ...tab }, link, shell), ...more });
  const live = status({});
  assert.deepEqual([isStale(live), linkText(live), tabBadge(live).text], [false, '', 'Waiting']);
  for (const [s, words] of [[status({ stage: 'question' }, 'connecting'), 'waiting for a choice'], [status({}, 'live', { rec: REC, catching: true }), 'catching up'], [status({ stage: 'dropped' }, 'connecting'), 'connecting again'], [status({}, 'offline'), 'machine not connected']]) {
    assert.deepEqual([isStale(s), tabBadge(s)], [true, null], words);
    assert.equal(tabLabel('vm', true, s), `vm, tracked, ${words}`);
  }
  assert.match(linkText(status({ stage: 'question' }, 'connecting')), /^The tab waits for a choice\. What is shown below is from before/);
  // Followed live by the recording, while the tab itself is out: that is of now.
  const watched = status({ stage: 'dropped' });
  assert.deepEqual([watched.machine.watched, isStale(watched)], [true, false]);
  assert.doesNotMatch(linkText(watched), /from before/);
  const failed = status({}, 'live', { rec: REC, problem: true }, { recording: false, recordingError: 'python3 is not installed on the machine' });
  assert.equal(tabBadge(failed).text, 'Not recording');
  assert.match(recordingText(failed), /^Not recording: python3/);
  assert.equal(recordingText(status({ address: null }, 'connecting', {}, { link: { state: 'connecting', at: null } })), 'Nothing is recorded yet.');
});

test('what is old is not shown as how it is', () => {
  const old = { state: 'waiting', recording: false, link: { state: 'offline', at: 1000, error: 'The machine cannot be reached over SSH.', retryAt: 70_000 } };
  assert.equal(isStale(old), true);
  assert.equal(tabBadge(old), null);
  assert.equal(tabLabel('vm', true, old), 'vm, tracked, machine not connected');
  assert.match(linkText(old, 61_000), /^Not connected\. The machine cannot be reached over SSH\. Last heard from 1m ago.* Trying again in about 9s\.$/);
  const live = { state: 'waiting', recording: true, link: { state: 'live', at: 1 } };
  assert.equal(tabBadge(live).text, 'Waiting');
  assert.equal(linkText(live), '');
  assert.equal(isStale({ state: 'idle' }), false, 'a local tab');
});

// Writes that end when, and as, they are told to.
function setup() {
  const calls = [];
  const option = {};
  const links = makeLinkWriter((id, value, signal) => new Promise((resolve, reject) => {
    const call = { id, value, signal, done: () => ((option[id] = value), resolve()), fail: () => reject(new Error('no')) };
    signal.addEventListener('abort', call.fail);
    calls.push(call);
  }));
  const values = () => calls.map((c) => c.value);
  const end = async (how = 'done') => (calls.at(-1)[how](), await delay(0));
  return { calls, option, links, values, end };
}

for (const [first, last] of [['catching-up', 'live'], ['live', 'offline']])
  test(`${last} right after a slow ${first} is what stays`, async () => {
    const { option, links, values, end } = setup();
    links.say('@1', 'a', first);
    links.say('@1', 'a', 'between');
    links.say('@1', 'a', last);
    assert.deepEqual(values(), [first], 'one at a time');
    await end();
    assert.deepEqual(values(), [first, last], 'and only the latest after it');
    links.say('@1', 'a', last);
    await end();
    links.say('@1', 'a', last);
    assert.deepEqual([values().length, option['@1']], [2, last]);
  });

test('what was not written is tried again, the same with the next look and a newer one at once', async () => {
  const { option, links, values, end } = setup();
  links.say('@1', 'a', 'live');
  await end('fail');
  assert.deepEqual(values(), ['live'], 'not over and over');
  links.say('@1', 'a', 'live');
  assert.deepEqual(values(), ['live', 'live']);
  links.say('@1', 'a', 'offline');
  await end('fail');
  await end();
  assert.deepEqual([values(), option['@1']], [['live', 'live', 'offline'], 'offline']);
  // Said again as it was before, while another failed: that may have come through.
  links.say('@1', 'a', 'live');
  links.say('@1', 'a', 'offline');
  await end('fail');
  await end();
  assert.deepEqual([values().at(-1), values().length], ['offline', 5]);
});

test('windows do not wait for each other, and one that closed is not written to', async () => {
  const { calls, links, values } = setup();
  links.say('@1', 'a', 'live');
  links.say('@2', 'b', 'live');
  assert.deepEqual(calls.map((c) => c.id), ['@1', '@2']);
  links.say('@1', 'a', 'offline');
  links.only(new Set(['@2']));
  calls[0].done();
  calls[1].done();
  await delay(0);
  assert.equal(values().length, 2);
  // Another tab in a window with that ID, after another start of tmux.
  links.say('@2', 'c', 'live');
  links.say('@1', 'a', 'live');
  assert.deepEqual(calls.slice(2).map((c) => c.id), ['@2', '@1']);
});

test('closing ends the write under way, and nothing is written after', async () => {
  const { calls, links } = setup();
  links.say('@1', 'a', 'live');
  links.say('@1', 'a', 'offline');
  await links.close();
  assert.ok(calls[0].signal.aborted);
  links.say('@1', 'a', 'live');
  assert.equal(calls.length, 1);
});

test('in tmux: a slow write is not the last word, also when dtmux ends', { skip: spawnSync('tmux', ['-V']).status !== 0, timeout: 20000 }, async (t) => {
  const dir = fs.mkdtempSync('/tmp/dtmux-link-');
  const env = { ...process.env, TMUX_TMPDIR: dir };
  delete env.TMUX;
  const tmux = (...args) => execFileSync('tmux', ['-L', 'links', ...args], { env, encoding: 'utf8' }).trim();
  t.after(() => {
    spawnSync('tmux', ['-L', 'links', 'kill-server'], { env });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const id = tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{window_id}', 'sleep 60');
  const make = () => makeLinkWriter((w, value, signal) => new Promise((resolve, reject) =>
    execFile('/bin/sh', ['-c', 'case $2 in slow*) sleep 0.4;; esac; exec tmux -L links set-option -w -t "$1" @dtmux_link "$2"', 'sh', w, value], { env, signal }, (err) => (err ? reject(err) : resolve()))));
  const says = () => tmux('show', '-wqv', '-t', id, '@dtmux_link');
  const old = make();
  for (const [slow, last] of [['slow catching-up', 'live'], ['slow live', 'offline']]) {
    old.say(id, 'a', slow);
    old.say(id, 'a', last);
    await delay(900);
    assert.equal(says(), last);
  }
  old.say(id, 'a', 'slow old one');
  await delay(50);
  await old.close();
  const next = make();
  next.say(id, 'a', 'of the next');
  await delay(900);
  assert.equal(says(), 'of the next');
  await next.close();
});
