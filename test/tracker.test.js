import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import WebSocket from 'ws';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dtmux track'd 100% #-")); // awkward on purpose
const socket = `dtmux-test-track-${process.pid}`;
Object.assign(process.env, { DTMUX_STATE_DIR: stateDir, DTMUX_TMUX_SOCKET: socket, DTMUX_TMUX_BIN: 'tmux', SHELL: '/bin/sh' });

const { CastRecorder } = await import('../server/cast-recorder.js');
const { listCasts, readRecent, CastTail } = await import('../server/cast-reader.js');
const { startTracker, trackStatus, readHistory, addToHistory, prune, trackArgs, KEEP_ENDED_MS } = await import('../server/tracker.js');
const { RECORDINGS_DIR } = await import('../server/paths.js');
const { savedFor, addSaved, takeSaved } = await import('../server/saved-windows.js');
const { trackedOf } = await import('../server/window-panes.js');
const { flipsSummary, modelText, recordingText, stateWord, tabBadge, tabLabel } = await import('../public/tab-summary.js');
const { startServer } = await import('../server/app.js');
const { sendAuth } = await import('./ws-auth.js');

const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const killTmux = () => spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' });
const until = async (what, fn, ms = 10000) => {
  const end = Date.now() + ms;
  for (;;) {
    let got = null;
    try {
      got = await fn();
    } catch {}
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 30));
  }
};
const tmp = (name) => fs.mkdtempSync(path.join(stateDir, name));
const cast = (dir) => listCasts(dir).flatMap(({ file }) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
const output = (dir) => cast(dir).filter((e) => e[1] === 'o').map((e) => e[2]).join('');

test.after(() => {
  killTmux();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('the recorder writes asciicast v2, private, with split characters whole and sizes in order', async () => {
  const dir = path.join(tmp('rec-'), 'a');
  let now = 1_000_000;
  const r = new CastRecorder({ dir, cols: 80, rows: 24, now: () => now });
  const euro = Buffer.from('€');
  r.write(Buffer.concat([Buffer.from('one '), euro.subarray(0, 1)]));
  now += 500;
  r.write(euro.subarray(1));
  await r.flush();
  fs.writeFileSync(path.join(dir, 'size'), '100x30\n');
  fs.utimesSync(path.join(dir, 'size'), (now + 10) / 1000, (now + 10) / 1000);
  now += 20;
  r.write(Buffer.from('redrawn'));
  await r.close();
  const [header, ...events] = cast(dir);
  assert.deepEqual([header.version, header.width, header.height], [2, 80, 24]);
  assert.deepEqual(events.map((e) => e.slice(1)), [['o', 'one '], ['o', '€'], ['r', '100x30'], ['o', 'redrawn']]);
  assert.equal(events[1][0], 0.5);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(listCasts(dir)[0].file).mode & 0o777, 0o600);
});

test('recordings rotate, stay bounded, and each later file starts with the screen', async () => {
  const dir = path.join(tmp('rot-'), 'a');
  const r = new CastRecorder({ dir, cols: 80, rows: 24, maxBytes: 2000, keep: 3, snapshot: async () => 'SCREEN' });
  const tail = new CastTail(dir);
  assert.deepEqual(await tail.read(), { bytes: 0, data: '', times: [] });
  let seen = '';
  for (let i = 0; i < 40; i++) {
    r.write(Buffer.from(`${i}:`.padEnd(400, 'x')));
    await r.flush();
    seen += (await tail.read()).data;
  }
  await r.close();
  const files = listCasts(dir);
  assert.equal(files.length, 3);
  assert.ok(files[0].number > 1);
  for (const { file } of files) {
    assert.ok(fs.statSync(file).size < 3000);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[1])[2], 'SCREEN');
  }
  assert.deepEqual([...seen.matchAll(/(\d+):/g)].map((m) => Number(m[1])), [...Array(40).keys()], 'the tail sees everything once');
  const recent = await readRecent(dir, { maxBytes: 1500 });
  assert.equal(recent.truncated, true);
  assert.match(recent.events.at(-1)[2], /^39:/);
});

test('output right after a rotation is not mistaken for the redrawn screen', async () => {
  for (const screen of ['SCREEN', '']) {
    const dir = path.join(tmp('t0-'), 'a');
    const r = new CastRecorder({ dir, cols: 80, rows: 24, maxBytes: 1, now: () => 5000, snapshot: async () => screen });
    const tail = new CastTail(dir, { fromStart: true });
    for (const d of ['a', 'b']) {
      r.write(Buffer.from(d));
      await r.flush();
    }
    assert.equal(cast(dir).at(-1)[0], 0);
    assert.equal((await tail.read()).data, 'ab');
  }
});

test('a recorder that cannot write says so, and says when it can again', async () => {
  const parent = tmp('ro-');
  let now = 1000;
  const told = [];
  fs.writeFileSync(path.join(parent, 'a'), 'in the way');
  const r = new CastRecorder({ dir: path.join(parent, 'a', 'b'), cols: 80, rows: 24, now: () => now, onError: (m) => told.push(m) });
  r.write(Buffer.from('lost'));
  await r.flush();
  assert.match(told[0], /ENOTDIR|EEXIST/);
  fs.rmSync(path.join(parent, 'a'));
  now += 10_000;
  r.write(Buffer.from('kept'));
  await r.close();
  assert.equal(told.at(-1), null);
  assert.equal(output(r.dir), 'kept');
});

test('a failed write leaves no stub or half line, and undeletable old files do not stop the recorder', async (t) => {
  const dir = path.join(tmp('full-'), 'a');
  let now = 1000;
  const r = new CastRecorder({ dir, cols: 80, rows: 24, keep: 1, now: () => now, snapshot: async () => 'SCREEN' });
  r.write(Buffer.from('good'));
  await r.flush();
  const writeSync = fs.writeSync;
  let calls = 0;
  const full = t.mock.method(fs, 'writeSync', (fd, buf, off) => {
    if (calls++ === 0) return writeSync(fd, buf, off, 5); // half a line, then the disk is full
    throw new Error('ENOSPC');
  });
  r.write(Buffer.from('lost'));
  await r.flush();
  now += 6000;
  await r.flush(); // tries by itself, without new output
  assert.equal(listCasts(dir).length, 1);
  assert.equal(output(dir), 'good');
  full.mock.restore();
  t.mock.method(fs, 'rmSync', () => {
    throw new Error('EPERM');
  });
  now += 6000;
  await r.flush();
  r.write(Buffer.from('more'));
  await r.close();
  assert.equal(output(dir), 'goodSCREENmore');
});

test('a tracked tab says to a screen reader what its dot and badge show', () => {
  assert.equal(tabLabel('node', true, { state: 'waiting', recording: true }), 'node, tracked, recording, Waiting for you');
  assert.equal(tabLabel('node', true, { state: 'idle', recording: false }), 'node, tracked, not recording, Idle');
  assert.equal(tabLabel('node', true, { state: 'working', recording: true }, 'summary'), 'node, tracked, recording, Working, showing its summary');
  assert.equal(tabLabel('node', true, { state: 'working', recording: true }, 'split'), 'node, tracked, recording, Working, in split view');
  assert.equal(tabLabel('node', true, null), 'node, tracked, starting to record');
  assert.equal(tabLabel('node', false, null), 'node, tracked, not running');
});

test('an idle tab and a closed shell read well', () => {
  assert.equal(stateWord('idle'), 'Idle');
  assert.match(recordingText({ state: 'ended' }), /has closed/);
});

test('a tab’s header shows only what may want you', () => {
  for (const state of ['starting', 'working', 'idle', 'ended', 'unavailable']) assert.equal(tabBadge({ state }), null, state);
  assert.deepEqual(['waiting', 'logged-out', 'error'].map((state) => tabBadge({ state }).text), ['Waiting', 'Logged out', 'Failed']);
  assert.equal(tabBadge({ state: 'idle', recordingError: 'disk full' }).text, 'Not recording');
});

test('a click flips a tracked tab that is in front, and only that', () => {
  const now = 100_000;
  const w = { id: '@1', tracked: true, active: true };
  const flips = (tab, options) => flipsSummary({ ...w, ...tab }, { now, ...options });
  assert.equal(flips({}), true);
  assert.equal(flips({ tracked: false }), false);
  assert.equal(flips({ active: false }), false);
  assert.equal(flips({ deleting: 'deleting' }), false);
  assert.equal(flips({}, { menu: true }), false);
  const asked = (window, ago, landed) => ({ asked: { window, at: now - ago, landed } });
  assert.equal(flips({}, { active: false, ...asked('@1', 80, true) }), false, 'the press that brought it to the front');
  assert.equal(flips({}, asked('@1', 80, true)), true, 'the next one, however soon');
  assert.equal(flips({}, asked('@2', 100, false)), false, 'back from a switch on its way');
  assert.equal(flips({}, asked('@2', 100, true)), true);
  assert.equal(flips({}, asked('@2', 5000, false)), true, 'one that never came');
});

test('the summary view says why there is no model, and when it is asked again', () => {
  const status = { error: 'The model’s answer was cut off.', retryAt: 100_000 };
  assert.equal(modelText(status, 80_000), 'Summary without the local model. The model’s answer was cut off. Trying again in about 20s.');
  assert.match(modelText({ ...status, retryAt: 400_000 }, 100_000), /in about 5m\.$/);
  assert.match(modelText(status, 100_500), /Trying again now\.$/);
  assert.equal(modelText({ error: 'Not a local model.', retryAt: null }), 'Summary without the local model. Not a local model.');
  assert.equal(modelText({ error: null, retryAt: null }), '');
});

test('a reopened tab does not start out with what ended before', { skip: !hasTmux }, async () => {
  killTmux();
  const dir = path.join(RECORDINGS_DIR, 'old-uid');
  fs.mkdirSync(dir, { recursive: true });
  const old = JSON.stringify({ at: 1, state: 'ended', summary: 'The shell exited.', model: 'rules' }) + '\n';
  fs.writeFileSync(path.join(dir, 'summaries.jsonl'), old);
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'old', 'cat');
  tmux('set-option', '-w', '-t', 'old', '@dtmux_id', 'old-uid', ';', 'set-option', '-w', '-t', 'old', '@dtmux_tracked', '1', ';', 'set-option', '-p', '-t', 'old', '@dtmux_rec', 'old-uid/0-1', ';', 'pipe-pane', '-t', 'old', 'cat >/dev/null');
  const w = fakeWatcher();
  const tracker = startTracker({ createWatcher: w.create });
  try {
    await until('the pane', () => w.panes.length);
    const { state, summary, history } = trackStatus('old-uid');
    assert.deepEqual([state, summary, history.map((h) => h.state)], ['starting', '', ['ended']]);
    assert.equal(fs.readFileSync(path.join(dir, 'summaries.jsonl'), 'utf8'), old);
  } finally {
    await tracker.close();
    killTmux();
  }
});

test('a tracked tab is saved as one, on its recorded pane; a closed recording is not moved to another', () => {
  addSaved('s', { id: 'a', name: 'n', dir: '/', tracked: true, trackedPane: 1, panes: [{ dir: '/' }, { dir: '/tmp' }], layout: 'abcd,80x24,0,0' });
  addSaved('s', { id: 'b', name: 'n', dir: '/', tracked: true, remote: { name: 'x', host: 'y' } });
  const [a, b] = savedFor('s');
  assert.deepEqual([a.tracked, a.trackedPane, b.tracked], [true, 1, true]);
  assert.deepEqual(trackedOf(true, { panes: [{}, { rec: true }] }), { tracked: true, trackedPane: 1 });
  assert.deepEqual(trackedOf(true, { panes: [{}, {}] }), {});
  takeSaved('s', 'a');
  takeSaved('s', 'b');
});

test('a model’s words replace what the rules said a moment before, and only that', () => {
  const e = (at, state, summary, model) => ({ at, state, summary, model });
  const add = (...list) => list.reduce(addToHistory, []).map((x) => x.summary);
  assert.deepEqual(add(e(1, 'idle', 'The command finished.', 'rules'), e(5000, 'idle', 'Tests passed.', 'm')), ['Tests passed.']);
  assert.deepEqual(add(e(1, 'idle', 'a', 'rules'), e(5000, 'error', 'b', 'm')), ['a', 'b']);
  assert.deepEqual(add(e(1, 'idle', 'a', 'rules'), e(90_000, 'idle', 'b', 'm')), ['a', 'b']);
  assert.deepEqual(add(e(1, 'idle', 'a', 'm'), e(5000, 'idle', 'b', 'm')), ['a', 'b']);
  const past = (at, summary, moment) => ({ ...e(at, 'working', summary, 'rules'), moment });
  assert.deepEqual(add(past(1, 'Alpine.', 4), past(1000, 'Madrid.', 5), e(2000, 'working', 'Now.', 'rules')), ['Alpine.', 'Madrid.', 'Now.'], 'picked moments all stay');
  const w = (at, summary, model = 'rules') => e(at, 'working', summary, model);
  assert.deepEqual(add(w(1, 'node is active.'), w(1000, 'node is working (3/14).'), w(9000, 'Validating templates.', 'm')), ['Validating templates.']);
  assert.deepEqual(add(w(1, 'A.', 'm'), w(1000, 'node is working (4/14).'), w(9000, 'B.', 'm')), ['A.', 'B.'], 'distinct model observations stay');
  assert.deepEqual(add(w(1, 'A.', 'm'), w(1000, 'node is working (4/14).'), w(9000, 'A.', 'm')), ['A.'], 'the same one is not repeated');
});

test('the first summary may come before the recorder has made its directory', { skip: !hasTmux }, async () => {
  killTmux();
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'early', 'cat');
  tmux('set-option', '-w', '-t', 'early', '@dtmux_id', 'early-uid', ';', 'set-option', '-w', '-t', 'early', '@dtmux_tracked', '1', ';', 'set-option', '-p', '-t', 'early', '@dtmux_rec', 'early-uid/0-1', ';', 'pipe-pane', '-t', 'early', 'cat >/dev/null');
  const w = fakeWatcher();
  const tracker = startTracker({ createWatcher: w.create });
  try {
    await until('the pane', () => w.panes.length);
    assert.deepEqual([trackStatus('early-uid').recording, trackStatus('early-uid').recordingStarting], [false, true]);
    w.onUpdate('early-uid/0-1', { state: 'idle', summary: 'ready', updatedAt: 1 });
    await until('the summary', () => readHistory('early-uid')[0]?.summary === 'ready');
    // The page's history folds these into one. The store keeps each, whole.
    const long = 'x'.repeat(1000);
    for (const [summary, model] of [['node is working (1/3).', 'rules'], ['node is working (2/3).', 'rules'], ['node is working (2/3).', 'rules'], [long, 'm']])
      w.onUpdate('early-uid/0-1', { state: 'working', summary, model, updatedAt: 2 });
    assert.deepEqual(trackStatus('early-uid').history.map((h) => h.summary), ['ready', 'x'.repeat(239) + '…']);
    const stored = () => fs.readFileSync(path.join(RECORDINGS_DIR, 'early-uid', 'summaries.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    await until('all summaries', () => stored().length === 4);
    assert.deepEqual(stored().map((h) => [h.summary, h.model, h.rec]), [['ready', null, '0-1'], ['node is working (1/3).', 'rules', '0-1'], ['node is working (2/3).', 'rules', '0-1'], [long, 'm', '0-1']]);
    // A reopened tab's new recording can begin with the very same words.
    tmux('set-option', '-p', '-t', 'early', '@dtmux_rec', 'early-uid/0-2');
    await until('the new recording', () => w.panes[0]?.key === 'early-uid/0-2');
    w.onUpdate('early-uid/0-2', { state: 'working', summary: long, model: 'm', updatedAt: 3 });
    await until('its first summary', () => stored().at(-1).rec === '0-2');
    // What the tab is known by once it is gone.
    const described = JSON.parse(fs.readFileSync(path.join(RECORDINGS_DIR, 'early-uid', 'tab.json'), 'utf8'));
    assert.deepEqual([described.id, described.session], ['early-uid', 'early']);
    // An agent's report is stored with its summary. Its quota alone is for the page.
    const agent = (text, more) => w.onUpdate('early-uid/0-2', { state: 'working', summary: 'I added the parser.', model: 'rules', updatedAt: 3, report: { agent: 'Codex', model: 'gpt-9 demo', quota: [{ window: 'Weekly', text }], ...more } });
    const before = stored().length;
    agent('83% left', { decisions: ['I kept CSV because of Excel.'], other: 'x' });
    agent('82% left', { decisions: ['I kept CSV because of Excel.'] });
    assert.equal(trackStatus('early-uid').report.quota[0].text, '82% left');
    await until('the report', () => stored().length > before);
    assert.equal(stored().length, before + 1);
    assert.deepEqual(stored().at(-1).report, { agent: 'Codex', model: 'gpt-9 demo', quota: [{ window: 'Weekly', text: '83% left' }], decisions: ['I kept CSV because of Excel.'] });
    assert.deepEqual(readHistory('early-uid').at(-1).report, { agent: 'Codex', decisions: ['I kept CSV because of Excel.'] });
    // While they cannot be saved the page is told, and none is lost.
    const file = path.join(RECORDINGS_DIR, 'early-uid', 'summaries.jsonl');
    fs.renameSync(file, file + '.kept');
    fs.mkdirSync(file);
    w.onUpdate('early-uid/0-2', { state: 'nonsense', summary: 'not a state', updatedAt: 4 });
    w.onUpdate('early-uid/0-2', { state: 'idle', summary: 'over', model: 'rules', updatedAt: 4, error: 'Ollama does not answer.', retryAt: 99 });
    assert.deepEqual([trackStatus('early-uid').state, trackStatus('early-uid').error, trackStatus('early-uid').retryAt], ['idle', 'Ollama does not answer.', 99]);
    w.onUpdate('early-uid/0-2', { state: 'idle', summary: 'over', model: 'rules', updatedAt: 5 });
    assert.deepEqual([trackStatus('early-uid').error, trackStatus('early-uid').retryAt], [null, null]);
    // A list that the agent shows is told of for as long as it is there.
    w.onUpdate('early-uid/0-2', { state: 'idle', summary: 'over', model: 'rules', updatedAt: 5, choice: 'session' });
    assert.equal(trackStatus('early-uid').choice, 'session');
    w.onUpdate('early-uid/0-2', { state: 'idle', summary: 'over', model: 'rules', updatedAt: 5, choice: 'made-up' });
    assert.equal(trackStatus('early-uid').choice, null);
    await until('the error', () => trackStatus('early-uid').historyError);
    fs.rmdirSync(file);
    fs.renameSync(file + '.kept', file);
    await until('the recovery', () => trackStatus('early-uid').historyError === null);
    assert.equal(stored().at(-1).summary, 'over');
    assert.equal(fs.statSync(path.join(RECORDINGS_DIR, 'early-uid')).mode & 0o777, 0o700);
  } finally {
    await tracker.close();
    killTmux();
  }
});

test('old recordings of ended shells are pruned; live ones never', async () => {
  const root = tmp('prune-');
  const now = Date.now();
  const make = (rec, age, size) => {
    fs.mkdirSync(path.join(root, rec), { recursive: true });
    const file = path.join(root, rec, '000001.cast');
    fs.writeFileSync(file, 'x'.repeat(size));
    for (const p of [file, path.join(root, rec)]) fs.utimesSync(p, (now - age) / 1000, (now - age) / 1000);
  };
  make('u/1-1', 1e9, 10); // live
  make('u/2-1', 1e9, 10); // too old
  make('u/3-1', 2000, 600); // too much
  make('u/4-1', 1000, 600);
  make('u/mine', 1e9, 10); // not a name dtmux gives
  make('u/5-1', 1e9, 10);
  fs.writeFileSync(path.join(root, 'u/5-1/notes.txt'), 'keep');
  make('gone/6-1', 1e9, 10);
  fs.writeFileSync(path.join(root, 'gone/summaries.jsonl'), '{}\n');
  fs.utimesSync(path.join(root, 'gone/summaries.jsonl'), 1, 1);
  fs.utimesSync(path.join(root, 'u/5-1'), (now - 1e9) / 1000, (now - 1e9) / 1000);
  assert.equal(await prune(new Set(['u/1-1']), { root, now, maxAge: 1e6, maxBytes: 1000 }), 4);
  assert.deepEqual(fs.readdirSync(path.join(root, 'u')).sort(), ['1-1', '4-1', '5-1', 'mine']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'u/5-1')), ['notes.txt']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'gone')), ['summaries.jsonl']);
});

function fakeWatcher() {
  const w = { panes: [], activity: [], closed: 0 };
  w.create = ({ onUpdate }) => {
    w.onUpdate = onUpdate;
    return {
      sync: (panes) => (w.panes = panes),
      activity: (key, info) => w.activity.push({ key, ...info }),
      close: async () => void w.closed++,
    };
  };
  return w;
}
async function page(port, session) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?session=${session}&cols=80&rows=24`, { headers: { Origin: `http://127.0.0.1:${port}` } });
  const got = [];
  ws.on('message', (raw) => got.push(JSON.parse(raw)));
  sendAuth(ws);
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for auth')), 5000);
    const check = () => {
      if (got.some((m) => m.t === 'auth-ok')) {
        clearTimeout(timer);
        resolve();
      }
    };
    ws.on('message', check);
    check();
  });
  return { ws, got, send: (m) => ws.send(JSON.stringify(m)), state: () => got.findLast((m) => m.t === 'state') };
}

test('recordings left behind are pruned with no tracked tab, no watcher and no polling', async (t) => {
  killTmux();
  const w = fakeWatcher();
  const dir = path.join(RECORDINGS_DIR, 'left-behind', '1-1-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '000001.cast'), '{}');
  const tracker = startTracker({ createWatcher: w.create, pruneEvery: 1500 });
  try {
    await new Promise((r) => setTimeout(r, 1000)); // the looks after a wake are over
    assert.ok(fs.existsSync(dir), 'recent: kept');
    const old = (Date.now() - KEEP_ENDED_MS - 60_000) / 1000;
    for (const p of [path.join(dir, '000001.cast'), dir]) fs.utimesSync(p, old, old);
    await until('the pruning', () => !fs.existsSync(dir), 4000);
    assert.equal(w.onUpdate, undefined);
  } finally {
    await tracker.close();
  }
});

test('tabs reopened on a new tmux server in the same second get recordings of their own', { skip: !hasTmux }, () => {
  const recs = [];
  for (let i = 0; i < 3; i++) {
    killTmux();
    tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'again', 'cat', ...trackArgs('same-uid').flatMap((args) => [';', ...args]));
    recs.push(tmux('display', '-p', '-t', 'again', '#{@dtmux_rec}'));
  }
  killTmux();
  assert.equal(new Set(recs).size, 3, recs.join(' '));
  for (const rec of recs) assert.match(rec, /^same-uid\/\d+-\d+-\d+$/);
});

test('a tracked tab is recorded from its first byte, with no page or daemon, through splits and restarts', { skip: !hasTmux, timeout: 60000 }, async () => {
  killTmux();
  addSaved('trk', { id: 'dotted', name: 'dotted', dir: '/' }); // so that the page starts idle
  const { server } = await startServer({ port: 0 });
  const { port } = server.address();
  let watcher = fakeWatcher();
  let tracker = startTracker({ createWatcher: watcher.create });
  let p = await page(port, 'trk');
  try {
    await until('idle', () => p.got.some((m) => m.t === 'idle'));
    assert.equal(watcher.onUpdate, undefined, 'no watcher without a tracked tab');
    p.send({ t: 'new-tracked' });
    const first = (await until('the tab', () => p.state()?.windows.find((w) => w.tracked)));
    const pane = p.state().panes[0].id;
    // Never a false alarm while the recorder starts.
    await until('recording', () => trackStatus(first.uid)?.recording);
    const early = p.got.filter((m) => m.t === 'tracking').map((m) => m.status);
    assert.ok(early.every((s) => !s.recordingError && (s.recording || s.recordingStarting)));
    const status = await until('status', () => trackStatus(first.uid)?.dir && trackStatus(first.uid));
    await until('the first prompt', () => output(status.dir).match(/[$#%] $/));
    assert.deepEqual([cast(status.dir)[0].width, cast(status.dir)[0].height], [80, 24]);
    assert.ok(status.dir.startsWith(path.join(RECORDINGS_DIR, first.uid)));

    // An ordinary tab beside it is not recorded; a second tracked one is.
    p.send({ t: 'new-window' });
    await until('two tabs', () => p.state().windows.length === 2);
    const plain = p.state().windows.find((w) => !w.tracked);
    assert.equal(tmux('display', '-p', '-t', plain.id, '#{pane_pipe}#{@dtmux_rec}'), '0');
    p.send({ t: 'new-tracked' });
    const second = await until('a second tracked tab', () => p.state().windows.find((w) => w.tracked && w.uid !== first.uid));
    await until('its prompt', () => output(trackStatus(second.uid).dir).match(/[$#%] $/));

    // What the watcher is given, and what the page is told back.
    p.send({ t: 'in', p: pane, d: "printf 'mark%s\\n\\033]133;D;3\\007' er\r" });
    const act = await until('activity', () => watcher.activity.find((a) => a.events.some((e) => e.kind === 'end' && e.code === 3)));
    const given = watcher.panes.find((x) => x.key === act.key);
    assert.match((await given.capture({ lines: 5 })).text, /marker/);
    assert.ok((await given.readRecent({})).events.some((e) => e[2].includes('marker')));
    watcher.onUpdate(act.key, { state: 'error', summary: '<b>failed</b>', updatedAt: 5, model: 'rules' });
    watcher.onUpdate(act.key, { state: 'nonsense', summary: 'no', updatedAt: 6 });
    watcher.onUpdate('gone/1', { state: 'idle', summary: 'no', updatedAt: 6 });
    const told = await until('tracking', () => p.got.find((m) => m.t === 'tracking' && m.status.state === 'error'));
    assert.deepEqual([told.w, told.status.summary, told.status.history.length], [first.id, '<b>failed</b>', 1]);

    // Nobody connected, no tracker: recording goes on, resizes included.
    p.ws.close();
    await tracker.close();
    assert.equal(watcher.closed, 1);
    await until('the page to detach', () => tmux('list-clients') === '');
    tmux('send-keys', '-t', pane, 'echo alo""ne', 'Enter');
    await until('output while alone', () => output(status.dir).includes('alone\r\n'));
    tmux('resize-window', '-t', first.id, '-x', '101', '-y', '31');
    await until('the resize', () => cast(status.dir).some((e) => e[1] === 'r' && e[2] === '101x31'));

    // A new daemon follows the same recording and still knows the summary.
    watcher = fakeWatcher();
    tracker = startTracker({ createWatcher: watcher.create });
    await until('to be followed again', () => watcher.panes.some((x) => x.key === act.key));
    assert.equal(trackStatus(first.uid).summary, '<b>failed</b>');
    assert.equal(listCasts(status.dir).length, 1, 'the same file, untouched');

    // A killed recorder is replaced.
    const recorder = execFileSync('pgrep', ['-f', `dtmux-record.*${act.key}`], { encoding: 'utf8' }).trim().split('\n')[0];
    process.kill(Number(recorder), 'SIGKILL');
    await until('a new recorder', () => {
      tmux('send-keys', '-t', pane, 'echo ba""ck', 'Enter');
      return listCasts(status.dir).length === 2 && output(status.dir).includes('back\r\n');
    });

    // What the recorder complains of reaches the page.
    tmux('set-option', '-p', '-t', pane, '@dtmux_rec_error', 'disk full');
    await until('the complaint', () => trackStatus(first.uid).recordingError === 'disk full' && !trackStatus(first.uid).recording);
    tmux('set-option', '-pu', '-t', pane, '@dtmux_rec_error');
    await until('recording again', () => trackStatus(first.uid).recording);

    // A split is not recorded, and does not take over when the first closes.
    const other = tmux('split-window', '-d', '-t', first.id, '-P', '-F', '#{pane_id}');
    assert.equal(tmux('display', '-p', '-t', other, '#{pane_pipe}#{@dtmux_rec}'), '0');
    assert.equal(watcher.panes.length, 2);
    tmux('kill-pane', '-t', pane);
    await until('the end of the recording', () => trackStatus(first.uid)?.recording === false);
    assert.equal(tmux('display', '-p', '-t', other, '#{pane_pipe}#{@dtmux_rec}'), '0');

    // Disconnect and reopen the second: the same tab, a new recording.
    p = await page(port, 'trk');
    await until('the page again', () => p.state()?.windows.length === 3);
    const before = trackStatus(second.uid).dir;
    p.send({ t: 'disconnect', w: second.id });
    await until('the dotted tab', () => savedFor('trk').some((e) => e.id === second.uid && e.tracked));
    await until('the page to hear of it', () => p.got.findLast((m) => m.t === 'saved')?.windows.find((w) => w.id === second.uid)?.tracked === true);
    p.send({ t: 'resume', id: second.uid });
    const again = await until('a new recording', () => { const d = trackStatus(second.uid)?.dir; return d && d !== before && d; });
    await until('its prompt', () => output(again).match(/[$#%] $/));
    assert.equal(readHistory(first.uid).length, 1);
  } finally {
    p.ws.close();
    await tracker.close();
    await new Promise((r) => setTimeout(r, 50));
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    killTmux();
  }
});

test('steps are measured as they happen, also the first after dtmux started again', { skip: !hasTmux, timeout: 60000 }, async () => {
  killTmux();
  const { createPaneWatcher } = await import('../server/pane-watcher.js');
  const start = () => startTracker({ createWatcher: (options) => createPaneWatcher({ ...options, model: 'off' }) });
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'st', '-x', '80', '-y', '24', 'sleep 0.3; PS1="vm$ " exec /bin/sh');
  tmux('set-option', '-w', '-t', 'st', '@dtmux_id', 'steps-uid', ';', 'set-option', '-w', '-t', 'st', '@dtmux_tracked', '1', ';', 'set-option', '-p', '-t', 'st', '@dtmux_rec', 'steps-uid/0-1');
  let tracker = start();
  const run = async (word) => {
    tmux('send-keys', '-t', 'st', `echo ${word} started; sleep 2; echo ${word} 7 passed`, 'Enter');
    return until(word, () => { const t = trackStatus('steps-uid'); return t.state === 'idle' && t.summary.includes(`${word} started. ${word} 7 passed`) && t; }, 20000); // not the line as it was typed
  };
  const lasts = (span) => assert.ok(span.to - span.from >= 1900 && span.to - span.from < 6000 && !span.about, JSON.stringify(span));
  const stored = () => fs.readFileSync(path.join(RECORDINGS_DIR, 'steps-uid', 'summaries.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  try {
    await until('a recording', () => trackStatus('steps-uid')?.recording);
    const first = await run('alpha');
    lasts(first.step);
    assert.deepEqual(first.history.at(-1).span, { from: first.step.from, to: first.step.to });
    await tracker.close();
    tracker = start();
    await until('the same prompt', () => trackStatus('steps-uid')?.state === 'idle' && trackStatus('steps-uid').command);
    await new Promise((r) => setTimeout(r, 3000)); // what dtmux finds is what it had
    const before = stored().length;
    const t = await run('beta');
    lasts(t.step);
    const kept = await until('it is stored', () => stored().findLast((e) => e.summary.includes('beta started. beta 7 passed')));
    lasts(kept.span);
    const since = stored().slice(before);
    assert.ok(since.length && since.every((e) => e.span && !e.span.about), `each one since is measured, the first as well: ${JSON.stringify(since)}`);
    assert.ok(t.history.findLast((e) => e.summary.includes('alpha started. alpha 7 passed')).span, 'the one from before is still known');
  } finally {
    await tracker.close();
    killTmux();
  }
});
