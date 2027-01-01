// When each step of a tracked tab was, by the output of its recording.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

process.env.DTMUX_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-steps-'));
const { Steps, burstsOf, castStart, cleanSpan, outputTimes, spansOf } = await import('../server/steps.js');
const { castName, CastTail } = await import('../server/cast-reader.js');
const { groupHistory } = await import('../public/tab-history.js');
const { addToHistory } = await import('../server/tracker.js');
const { durationText, elapsedOf } = await import('../public/step-time.js');
const { tookText } = await import('../public/tab-summary.js');

const { readClip } = await import('../server/step-replay.js');
await import('../public/beecast/player.js');
const { BeeCastController } = globalThis;

const root = process.env.DTMUX_STATE_DIR;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
let made = 0;
const T = 1_800_000_000_000;
// `files`: [{ n, at, events, ...header }], times in seconds from `at`.
function recording(files) {
  const dir = path.join(root, `rec-${++made}`);
  fs.mkdirSync(dir);
  for (const { n = 1, at = T, cols = 80, rows = 24, events, tail = '', ...more } of files) {
    fs.writeFileSync(path.join(dir, castName(n)), [{ version: 2, width: cols, height: rows, timestamp: Math.floor(at / 1000), ...more }, ...events].map((v) => JSON.stringify(v)).join('\n') + '\n' + tail);
  }
  return dir;
}
const screenAt = (cast, at) => {
  const c = BeeCastController.create({ data: cast });
  c.seek(at);
  const { terminal, dimensions } = c.getState();
  return { text: terminal.rows.map((runs) => runs.map((r) => r.text).join('').trimEnd()).join('\n').trimEnd(), dimensions };
};
const events = (cast) => cast.trim().split('\n').slice(1).map((l) => JSON.parse(l));
const step = (steps, seen, state, summary, more = {}) => {
  const entry = { at: seen, state, summary, span: steps.peek(seen), rec: 'r', ...more };
  steps.advance(seen, entry);
  steps.resting = state !== 'working';
  return entry.span;
};

test('a step is from output to output, with silent work and without the wait for you', () => {
  const s = new Steps('r');
  s.output([1000, 1500, 9000]);
  assert.deepEqual(step(s, 10_000, 'idle', 'All 12 tests passed.'), { from: 1000, to: 9000 });
  // Typed, left alone for a while, and then run. It is silent for two minutes.
  s.output([600_000, 700_000, 700_400]);
  assert.deepEqual(step(s, 702_000, 'working', 'npm is running.'), { from: 700_000, to: 700_400 });
  s.output([820_000]);
  assert.deepEqual(step(s, 822_000, 'idle', '3 packages were added.'), { from: 700_000, to: 820_000 }, 'what only said that it runs is a part of it');
  // Two parts of one long run follow each other.
  s.output([900_000]);
  assert.deepEqual(step(s, 901_000, 'working', 'Compiling the parser.'), { from: 900_000, to: 900_000 });
  s.output([960_000]);
  assert.deepEqual(step(s, 961_000, 'working', 'Linking the binary.'), { from: 900_000, to: 960_000 });
});

test('a later or a late summary of the same screen is about the same step', () => {
  const s = new Steps('r');
  s.output([1000, 2000]);
  const first = step(s, 3000, 'working', 'Reading files.');
  assert.deepEqual(step(s, 6000, 'idle', 'Read 4 files.'), first);
  assert.deepEqual(step(s, 3_000_000, 'idle', 'It read four files and found nothing.'), first, '48 minutes later, with nothing new');
  s.output([3_100_000, 3_160_000]);
  step(s, 3_161_000, 'idle', 'Something else.');
  assert.deepEqual(s.peek(3000), first, 'an answer about a screen from before');
});

test('after a start of dtmux, the first step is left to the files', () => {
  const s = new Steps('r', { state: 'idle', summary: 'x', at: 5, span: { from: 1, to: 2 } });
  s.output([1000]);
  assert.equal(s.peek(2000), null);
  s.advance(2000, { state: 'idle', summary: 'y' });
  s.output([50_000, 51_000]);
  assert.deepEqual(s.peek(52_000), { from: 50_000, to: 51_000 });
});

test('after a start of dtmux at the same prompt, the first new work is measured', () => {
  const last = { state: 'idle', summary: 'x', at: 5, span: { from: 1, to: 2 } };
  const s = new Steps('r', last);
  s.output([500]);
  s.found(2000);
  assert.deepEqual(s.peek(2500), { from: 1, to: 2 }, 'nothing is claimed for what came before');
  // The old recorder counts from a whole second, so its times are early.
  s.output([1900, 4900], true);
  assert.deepEqual(step(s, 6000, 'idle', 'It is done.'), { from: 1900, to: 4900 });
  s.output([5900]);
  assert.deepEqual(s.peek(7000), { from: 1900, to: 4900 }, 'on the screen already');
});

test('many bursts stay bounded and keep both ends', () => {
  const s = new Steps('r');
  s.resting = false;
  s.output(Array.from({ length: 9000 }, (_, i) => 1000 + i * 2000));
  assert.ok(s.bursts.length <= 2001);
  assert.deepEqual(s.peek(1e9), { from: 1000, to: 1000 + 8999 * 2000 });
});

test('a large old recording: two later summaries point at the short step before them', async () => {
  const end = 5000;
  const dir = recording([{ cols: 433, rows: 92, events: [[0, 'o', '$ '], [10, 'o', 'claude\r\n'], [4000, 'o', '\x1b[2J\x1b[HThe turn before\r\n'], [end - 0.9, 'o', '\x1b[90;1HThinking'], [end - 0.4, 'o', '\r\x1b[KDone: 4 cases pass']] }]);
  const at = (s) => T + (end + s) * 1000;
  const rows = [
    { at: at(-990), state: 'idle', summary: 'The turn before ended.', model: 'rules', rec: 'r' },
    { at: at(0.6), state: 'working', summary: 'Checking the four cases.', model: 'rules', rec: 'r' },
    { at: at(3.6), state: 'idle', summary: 'Done: 4 cases pass', model: 'rules', rec: 'r' },
    { at: at(2880), state: 'idle', summary: 'All four cases pass.', model: 'small', rec: 'r' },
  ];
  const spans = spansOf(rows, await burstsOf(dir));
  const want = { from: at(-0.9), to: at(-0.4), about: true };
  assert.deepEqual(spans.slice(1), [want, want, want]);
  const listed = groupHistory(rows.map((e, i) => ({ ...e, span: spans[i] })));
  for (const row of listed.slice(0, 3)) {
    assert.ok(elapsedOf(row.span) < 1000, 'not 48 minutes');
  }
});

test('old rows: an unknown past, waits, and output that is gone', async () => {
  const bursts = [{ from: 1000, to: 5000 }, { from: 9000, to: 9500 }, { from: 900_000, to: 901_000 }, { from: 1_500_000, to: 1_501_000 }];
  const e = (at, state = 'idle', more = {}) => ({ at, state, summary: `At ${at}`, ...more });
  assert.deepEqual(spansOf([e(10_000), e(902_000), e(1_502_000)], bursts).map((s) => [s.from, s.to]), [[1000, 9500], [900_000, 901_000], [1_500_000, 1_501_000]]);
  assert.deepEqual(spansOf([e(500)], bursts), [null]);
  assert.deepEqual(spansOf([e(10_000, 'working', { span: { from: 1000, to: 9500 } }), e(902_000)], bursts)[1], { from: 9500, to: 901_000, about: true }, 'silent while it ran');
  assert.deepEqual(spansOf([e(910_000)], bursts, 8000)[0], { from: 900_000, to: 901_000, about: true, skew: 8000 }, 'the clock of a machine is 8s behind');
});

test('times come from the files, a redraw is no output, and damage is none either', () => {
  assert.equal(castStart({ version: 2, timestamp: 1000, dtmux_at: 1_000_400 }), 1_000_400);
  assert.equal(castStart({ version: 2, timestamp: 1000, dtmux_at: 5 }), 1_000_000);
  assert.equal(castStart({ version: 2 }), null);
  const text = '{"version":2,"width":1,"height":1,"timestamp":1,"dtmux_redraw":true}\n[0,"o","SCREEN"]\n[0.5, "o", "a"]\n[1,"i","secret"]\n[2,"r","1x1"]\n[3,"o","b"]\n[nonsense\n';
  assert.deepEqual(outputTimes(text, 1000), [1500, 4000]);
  for (const bad of [null, {}, { from: 5, to: 1 }, { from: 'x', to: 2 }, { from: 1, to: 9e15 }]) assert.equal(cleanSpan(bad), null);
});

test('following a recording says when its output came, to the ms where the file does', async () => {
  const dir = recording([{ at: T + 250, dtmux_at: T + 250, events: [[0, 'o', 'x']] }]);
  const tail = new CastTail(dir);
  await tail.read();
  fs.appendFileSync(path.join(dir, castName(1)), '[2.5,"o","y"]\n[3,"o","z"]\n');
  assert.deepEqual(await tail.read(), { bytes: 2, data: 'yz', times: [T + 2750, T + 3250], rough: false });
});

test('rows that are one have one time, and another run of the same has its own', () => {
  const e = (at, state, span, more = {}) => ({ at, state, summary: 'Building 4/17 pages', model: 'rules', rec: 'r', span, ...more });
  const [row] = groupHistory([e(10, 'working', { from: 1, to: 9 }), e(20, 'working', { from: 9, to: 19 })]);
  assert.deepEqual([row.count, row.span], [2, { from: 1, to: 19 }]);
  const [again] = groupHistory([e(10, 'idle', { from: 1, to: 9 }), e(5000, 'idle', { from: 4000, to: 4900 })]);
  assert.deepEqual([again.count, again.span], [2, { from: 4000, to: 4900 }]);
  const [other] = groupHistory([e(10, 'idle', { from: 1, to: 9 }, { rec: 'q' }), e(20, 'idle', { from: 3, to: 5 })]);
  assert.deepEqual(other.span, { from: 3, to: 5 }, 'nothing goes over from another recording');
  const kept = addToHistory([e(1000, 'working', { from: 1, to: 900 })], e(2000, 'working', { from: 900, to: 1900 }, { summary: 'Building 9/17 pages' }));
  assert.deepEqual([kept.length, kept[0].span], [1, { from: 1, to: 1900 }]);
});

test('what is said of a time on the page', () => {
  assert.deepEqual([400, 12_900, 130_000, 3_900_000, 90_000_000].map(durationText), ['under 1s', '12s', '2m 10s', '1h 05m', '1d 01h']);
  assert.equal(elapsedOf({ from: 1000, to: 2000, skew: 500 }, true, 11_500), 10_000);
  assert.equal(elapsedOf({ from: 1000, to: 2000 }, false, 11_500), 1000);
  assert.equal(elapsedOf(null, true), null);
  assert.deepEqual([tookText({ from: 1000, to: 131_000 }), tookText({ from: 1000, to: 13_900, about: true }), tookText(null)], ['2m 10s', '~12s', '']);
  assert.equal(tookText({ from: 1000, to: 2000 }, true, 61_000), '1m 00s');
});

test('a clip has the step, the screen it began with, its sizes, and nothing typed', async () => {
  const dir = recording([{ events: [[0, 'o', '$ '], [1, 'i', 'SECRET'], [5, 'r', '40x10'], [6, 'o', 'before\r\n'], [100, 'o', 'one\r\n'], [101, 'r', '50x12'], [103, 'o', 'two\r\n'], [110, 'o', 'after\r\n']], tail: '[111,"o","half' }]);
  const { cast, notes } = await readClip(dir, { from: T + 100_000, to: T + 103_000 });
  assert.deepEqual(notes, []);
  assert.doesNotMatch(cast, /SECRET|after|half/);
  assert.deepEqual(screenAt(cast, 0), { text: '$ before', dimensions: { columns: 40, rows: 10 } });
  assert.deepEqual(screenAt(cast, 1.5), { text: '$ before\none', dimensions: { columns: 40, rows: 10 } });
  assert.deepEqual(screenAt(cast, 99), { text: '$ before\none\ntwo', dimensions: { columns: 50, rows: 12 } });
  const live = await readClip(dir, { from: T + 100_000, to: T + 103_000 }, { live: true });
  assert.match(screenAt(live.cast, 99).text, /after$/, 'what came since');
});

test('a clip goes over from one file to the next', async () => {
  const dir = recording([
    { n: 1, events: [[0, 'o', 'one\r\n'], [50, 'o', 'two\r\n']] },
    { n: 2, at: T + 60_000, cols: 60, dtmux_redraw: true, events: [[0, 'o', '\x1b[H\x1b[2Jone\r\ntwo\r\n'], [5, 'o', 'three\r\n']] },
  ]);
  const { cast, notes } = await readClip(dir, { from: T + 50_000, to: T + 65_000 });
  assert.deepEqual(notes, []);
  assert.deepEqual(screenAt(cast, 99), { text: 'one\ntwo\nthree', dimensions: { columns: 60, rows: 24 } });
});

test('what is missing is said, and nothing is shown in its place', async () => {
  const redraw = { dtmux_redraw: true };
  const later = recording([{ n: 5, ...redraw, events: [[0, 'o', 'SCREEN'], [30, 'o', 'x']] }]);
  assert.deepEqual((await readClip(later, { from: T - 60_000, to: T + 30_000 })).notes, ['The start is not kept any more.']);
  assert.match((await readClip(later, { from: T - 60_000, to: T - 50_000 })).problem, /not kept any more/);
  assert.match((await readClip(later, { from: T + 60_000, to: T + 70_000 })).problem, /no output of this step/);
  assert.match((await readClip(later, { from: T + 60_000, to: T + 70_000 }, { remote: true })).problem, /not copied from the machine yet/);
  assert.deepEqual((await readClip(later, { from: T + 30_000, to: T + 90_000 }, { remote: true })).notes, ['The end is not in the recording yet.']);
  const hole = recording([{ n: 1, events: [[0, 'o', 'a']] }, { n: 3, at: T + 60_000, ...redraw, events: [[0, 'o', 'S'], [1, 'o', 'b']] }]);
  assert.deepEqual((await readClip(hole, { from: T, to: T + 61_000 })).notes, ['A part in between is missing.']);
  const lost = recording([{ events: [[0, 'o', 'a'], [2, 'm', 'dtmux: output before this was lost'], [3, 'o', 'b']] }]);
  assert.deepEqual((await readClip(lost, { from: T, to: T + 3000 })).notes, ['A part in between is missing.']);
  assert.match((await readClip(path.join(root, 'none'), { from: T, to: T })).problem, /not kept/);
});

test('a clip is bounded, and only made of plain files', async () => {
  const pad = 'x'.repeat(3000);
  const dir = recording([1, 2, 3].map((n) => ({ n, at: T + n * 10_000, ...(n > 1 ? { dtmux_redraw: true } : {}), events: [[0, 'o', `S${n}`], [1, 'o', pad], [2, 'o', `end${n}`]] })));
  const { cast, notes } = await readClip(dir, { from: T + 11_000, to: T + 32_000 }, { maxBytes: 7000 });
  assert.deepEqual(notes, ['Only the last part is shown, as the step is long.']);
  assert.ok(!cast.includes('S1') && cast.includes('end3') && cast.length < 8000);
  assert.match((await readClip(dir, { from: T + 31_000, to: T + 32_000 }, { maxBytes: 1000 })).problem, /could not be read/);
  const secret = path.join(root, 'secret.cast');
  fs.renameSync(path.join(dir, castName(3)), secret);
  fs.symlinkSync(secret, path.join(dir, castName(3)));
  assert.ok((await readClip(dir, { from: T + 31_000, to: T + 32_000 })).problem);
  const link = path.join(root, 'link');
  fs.symlinkSync(dir, link);
  assert.ok((await readClip(link, { from: T + 11_000, to: T + 12_000 })).problem);
  const abort = new AbortController();
  abort.abort();
  assert.ok((await readClip(dir, { from: T + 11_000, to: T + 12_000 }, { signal: abort.signal })).problem);
});

test('the player is the one that its note names', () => {
  const dir = new URL('../public/beecast/', import.meta.url);
  const note = fs.readFileSync(new URL('README.md', dir), 'utf8');
  for (const name of ['player.js', 'player.css', 'LICENSE']) assert.ok(note.includes(`${createHash('sha256').update(fs.readFileSync(new URL(name, dir))).digest('hex')}  ${name}`), name);
  assert.match(fs.readFileSync(new URL('LICENSE', dir), 'utf8'), /MIT License/);
  assert.doesNotMatch(fs.readFileSync(new URL('player.js', dir), 'utf8'), /https?:\/\/(?!www\.w3\.org)/, 'nothing from elsewhere');
});
