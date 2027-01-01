// What a machine does by itself for a tracked tab: server/remote-recorder.py, fed
// here through a pipe as its tmux would, and then asked for what it has.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { listCasts } from '../server/cast-reader.js';

const root = fs.mkdtempSync('/tmp/dtmux-rr-');
const recorder = path.resolve(import.meta.dirname, '../server/remote-recorder.py');
const skip = spawnSync('python3', ['--version']).status !== 0;
const REC = '0-1700000000-1';
const KEPT = 16;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const envOf = (home, more) => {
  const env = { ...process.env, HOME: home, TMUX_TMPDIR: home, ...more };
  for (const name of ['TMUX', 'TMUX_PANE']) delete env[name];
  return env;
};
const outputOf = (text) => text.split('\n').slice(1, -1).map(JSON.parse).filter(([, kind]) => kind === 'o').map(([, , data]) => data).join('');

const hasOutput = (file) => fs.readFileSync(file, 'utf8').split('\n').slice(1, -1).some((line) => JSON.parse(line)[1] === 'o');

// All it sends to someone who has `have`, until it is live.
async function ask(home, have) {
  const child = spawn('python3', ['-I', recorder, 'follow'], { env: envOf(home), stdio: ['pipe', 'pipe', 'ignore'] });
  const messages = [];
  try {
    child.stdin.write(JSON.stringify({ have }) + '\n');
    let rest = '';
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      messages.push(...lines.map(JSON.parse));
      if (messages.some((m) => m.t === 'live')) break;
    }
  } finally {
    child.kill('SIGKILL');
  }
  return messages;
}

test('a recording goes on over its files, keeps the newest, and says what is gone', { skip, timeout: 60_000 }, async () => {
  const home = path.join(root, 'rotate');
  fs.mkdirSync(home);
  // No locale, and characters that are cut in two by the pipe.
  const child = spawn('python3', ['-I', recorder, 'record', REC, '80x24', '%0'], { env: envOf(home, { LC_ALL: 'C', DTMUX_TRACKED_MAX_CAST: '400' }), stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(child, 'exit');
  child.stdin.on('error', () => {}); // it is gone: its exit says more
  const dir = path.join(home, '.dtmux/tracked', REC);
  const all = Buffer.from(Array.from({ length: 24 }, (_, i) => `${i} só café → ${'─'.repeat(150)}\r\n`).join(''));
  const size = Math.ceil(all.length / 24) + 1;
  try {
    // Each part fills a file. The next one waits until that is written, or a slow
    // recorder would read both at once, into one file.
    for (let at = 0, filled = 0; at < all.length; at += size) {
      child.stdin.write(all.subarray(at, at + size));
      for (const until = Date.now() + 10_000; ; await delay(10)) {
        const newest = listCasts(dir).at(-1);
        if (newest?.number > filled && hasOutput(newest.file)) {
          filled = newest.number;
          break;
        }
        assert.deepEqual([child.exitCode, child.signalCode], [null, null], 'the recorder runs');
        assert.ok(Date.now() < until, `a file after ${filled}, with output`);
      }
    }
    child.stdin.end();
    assert.deepEqual(await exited, [0, null]);
  } finally {
    // It ignores the milder signals.
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  }

  const casts = listCasts(dir);
  const [first, last] = [casts[0].number, casts.at(-1).number];
  assert.equal(casts.length, KEPT);
  assert.ok(first > 2, `${first}`);
  assert.equal(last - first, KEPT - 1);
  for (const { file } of casts) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const kept = casts.map(({ file }) => outputOf(fs.readFileSync(file, 'utf8'))).join('');
  assert.ok(kept.includes('23 só café → ─') && all.toString().endsWith(kept), 'every byte of what is kept, in order');

  // Of the first file nothing is left. What is there comes whole, after the gap.
  const got = await ask(home, { [REC]: { n: 1, off: 10, seq: 0, tail: 'x' } });
  assert.deepEqual(got.filter((m) => m.t === 'gap').map((m) => m.n), [first]);
  assert.equal(got.find((m) => m.t === 'rec').gap, first);
  const bytes = (n) => Buffer.concat(got.filter((m) => m.t === 'data' && m.n === n).map((m) => Buffer.from(m.b64, 'base64')));
  for (const { number, file } of casts) assert.ok(bytes(number).equals(fs.readFileSync(file)), `file ${number}`);

  // Someone who has the end of it is sent nothing again.
  const { createHash } = await import('node:crypto');
  const end = fs.readFileSync(casts.at(-1).file);
  const seq = Math.max(...got.filter((m) => m.t === 'moment').map((m) => m.seq), 0);
  const again = await ask(home, { [REC]: { n: last, off: end.length, seq, tail: createHash('sha256').update(end.subarray(-4096)).digest('hex') } });
  assert.deepEqual(again.map((m) => m.t).filter((t) => ['gap', 'reset', 'data', 'moment'].includes(t)), []);
});

test('a slow reader of a non-blocking pipe gets all of the recording', { skip }, async () => {
  const far = path.join(root, 'slow');
  const dir = path.join(far, '.dtmux', 'tracked', '0-1700000000-1');
  fs.mkdirSync(dir, { recursive: true });
  const cast = '{"version":2,"width":80,"height":24}\n' + (JSON.stringify([1, 'o', 'x'.repeat(1000)]) + '\n').repeat(1500);
  fs.writeFileSync(path.join(dir, '000001.cast'), cast);
  const child = spawn('python3', ['-c', 'import os, sys; os.set_blocking(0, False); os.set_blocking(1, False); os.execvp("python3", ["python3", sys.argv[1], "follow"])', recorder], { env: { ...process.env, HOME: far, TMUX_TMPDIR: far }, stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    child.stdin.write('{"have":{}}\n');
    await new Promise((r) => setTimeout(r, 700)); // it fills the pipe meanwhile
    let [rest, got] = ['', 0];
    for await (const chunk of child.stdout) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const m of lines.map(JSON.parse)) if (m.t === 'data') got += Buffer.from(m.b64, 'base64').length;
      if (got >= cast.length) break;
    }
    assert.equal(got, cast.length);
  } finally {
    child.kill('SIGKILL');
  }
});
