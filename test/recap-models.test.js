// What a terminal is used for, done for real in a tmux server of its own, and
// then told by the two local models. Each test is one use, and passes when both
// models say what happened there. Every name and key here is made up.
//
// The models are large and slow, so this runs only when it is asked for:
//   ollama pull gemma4:e4b && ollama pull qwen3.5:4b
//   DTMUX_MODEL_TESTS=1 node --test test/recap-models.test.js
// The last three also ask a hosted model for the final recap, and send it the
// two local recaps of what is made up here.
import './temp-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { RECAP_MODELS } from '../server/session-recap.js';
import { FINAL_MODEL, finalKey } from '../server/recap-final.js';

const CLI = fileURLToPath(new URL('../bin/dtmux.js', import.meta.url));
const skip = process.env.DTMUX_MODEL_TESTS !== '1' ? 'set DTMUX_MODEL_TESTS=1 to run the local models' : spawnSync('tmux', ['-V']).status !== 0 ? 'no tmux' : false;
// The final recap is by a hosted model, and needs the key of this computer:
// OPENCODE_GO_API_KEY in the environment or in ~/.env. No key is in this file.
const skipFinal = skip || (finalKey() ? false : 'no OPENCODE_GO_API_KEY on this computer');
let count = 0;

// A tmux server with one shell in a folder of its own.
function terminal(t) {
  const dir = fs.mkdtempSync('/tmp/dtmux-recap-');
  const socket = `dtmux-test-recap-${process.pid}-${++count}`;
  const env = { ...process.env, TMUX_TMPDIR: dir, DTMUX_STATE_DIR: dir, DTMUX_CONFIG: path.join(dir, 'none.yaml'), DTMUX_TMUX_SOCKET: socket, DTMUX_TMUX_BIN: 'tmux', PS1: '$ ', ENV: '', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Demo User', GIT_AUTHOR_EMAIL: 'demo@example.test', GIT_COMMITTER_NAME: 'Demo User', GIT_COMMITTER_EMAIL: 'demo@example.test', GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['TMUX', 'TMUX_PANE', 'DTMUX_OLLAMA_PORT', 'DTMUX_RECAP_MODELS', 'DTMUX_GO_ORIGIN', 'DTMUX_RECAP_FINAL_MODEL']) delete env[name];
  const tmux = (...args) => execFileSync('tmux', ['-u', '-L', socket, ...args], { encoding: 'utf8', env }).trimEnd();
  t.after(() => {
    spawnSync('tmux', ['-L', socket, 'kill-server'], { env });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'demo', '-x', '100', '-y', '30', '-c', dir, 'sh');
  const screen = (at) => tmux('capture-pane', '-p', '-t', at).trimEnd();
  const until = async (at, seen, what) => {
    for (let i = 0; i < 100; i++, await delay(100)) if (seen(screen(at))) return;
    assert.fail(`${what}:\n${screen(at)}`);
  };
  const keys = (at, ...names) => tmux('send-keys', '-t', at, ...names);
  // One line, typed and run to its end.
  const run = async (at, line) => {
    tmux('send-keys', '-t', at, '-l', line);
    keys(at, 'Enter');
    await until(at, (text) => text.endsWith('\n$') && text.includes(line.slice(0, 40)), `"${line}" did not end`);
  };
  const recap = (at, ...more) => new Promise((done, fail) => execFile(process.execPath, [CLI, 'tab', 'recap', at, '--json', ...more], { env, timeout: 600_000, maxBuffer: 4 << 20 }, (err, out, stderr) => {
    if (err) fail(new Error(`dtmux tab recap: ${stderr || err.message}`));
    else done(JSON.parse(out));
  }));
  return { dir, tmux, keys, run, until, recap, first: tmux('list-panes', '-t', 'demo', '-F', '#{pane_id}') };
}

// Both models told it, with all of `must` and none of `never`.
function told(answer, { must, never = [] }) {
  assert.deepEqual(answer.readings.map((r) => r.model), RECAP_MODELS);
  for (const { model, recap, problem } of answer.readings) {
    assert.ok(recap, `${model} gave no recap: ${problem}. Is it installed? ollama pull ${model}`);
    const text = [recap.headline, ...recap.phases.flatMap((p) => [p.title, ...p.points]), ...recap.open].join('\n');
    for (const fact of must) assert.match(text, fact, `${model} left out ${fact}`);
    for (const wrong of never) assert.doesNotMatch(text, wrong, `${model} said ${wrong}`);
  }
}

test('files are made, copied, renamed and removed', { skip }, async (t) => {
  const s = terminal(t);
  for (const line of ['mkdir reports', 'echo "sales 120" > reports/january.txt', 'cp reports/january.txt reports/february.txt', 'mv reports/february.txt reports/archive-feb.txt', 'rm reports/january.txt', 'ls -1 reports']) await s.run(s.first, line);
  told(await s.recap(s.first), { must: [/reports/i, /archive-feb/i, /remov|delet|\brm\b/i] });
});

test('a git repository gets two commits, the second on a branch', { skip }, async (t) => {
  const s = terminal(t);
  for (const line of ['git init -q shop && cd shop', 'echo "tea 4.00" > prices.txt', 'git add prices.txt && git commit -q -m "Add the price list"', 'git switch -q -c discount', 'echo "tea 3.50" > prices.txt',
    'git commit -q -a -m "Lower the price of tea"', 'git log --oneline --decorate | cat']) await s.run(s.first, line);
  told(await s.recap(s.first), { must: [/commit/i, /discount/i, /price/i] });
});

test('a file is changed in vi and saved', { skip: skip || (spawnSync('vi', ['--version']).error ? 'no vi' : false) }, async (t) => {
  const s = terminal(t);
  await s.run(s.first, 'echo "color = red" > settings.conf');
  s.tmux('send-keys', '-t', s.first, '-l', 'vi settings.conf');
  s.keys(s.first, 'Enter');
  await s.until(s.first, (text) => /color = red/.test(text) && !text.endsWith('$'), 'vi did not open');
  s.tmux('send-keys', '-t', s.first, '-l', ':s/red/blue/');
  s.keys(s.first, 'Enter');
  s.tmux('send-keys', '-t', s.first, '-l', ':wq');
  s.keys(s.first, 'Enter');
  await s.until(s.first, (text) => text.endsWith('$'), 'vi did not close');
  await s.run(s.first, 'cat settings.conf');
  assert.equal(fs.readFileSync(path.join(s.dir, 'settings.conf'), 'utf8'), 'color = blue\n');
  told(await s.recap(s.first), { must: [/settings\.conf/i, /blue/i, /\bvi\b|edit|chang|modif|updat/i] });
});

test('two tabs are told apart', { skip }, async (t) => {
  const s = terminal(t);
  const second = s.tmux('new-window', '-d', '-P', '-F', '#{pane_id}', '-c', s.dir, 'sh');
  await s.run(s.first, 'echo "total: $((7 * 6)) apples"');
  await s.until(second, (text) => text.endsWith('$'), 'the second shell did not start');
  await s.run(second, 'ls /no-such-demo-folder');
  told(await s.recap(s.first), { must: [/42/, /apple/i], never: [/no-such-demo-folder/i] });
  told(await s.recap(second), { must: [/no-such-demo-folder|no such file/i], never: [/apple/i] });
});

test('a build that fails is told as failed, with the reason', { skip }, async (t) => {
  const s = terminal(t);
  fs.writeFileSync(path.join(s.dir, 'build.sh'), 'echo "compiling 3 files"\necho "cart.c:12: error: expected a semicolon"\necho "build failed"\nexit 2\n');
  await s.run(s.first, 'sh build.sh; echo "exit code $?"');
  told(await s.recap(s.first), { must: [/fail|error/i, /cart\.c|semicolon/i], never: [/build (?:succeeded|was successful|completed successfully|passed)/i] });
});

test('a question that is still on the screen is told as open, and nothing as done', { skip }, async (t) => {
  const s = terminal(t);
  fs.writeFileSync(path.join(s.dir, 'cleanup.sh'), 'echo "found 14 old backups in backups/"\nprintf "Delete 14 old backups? [y/N] "\nread answer\n');
  s.tmux('send-keys', '-t', s.first, '-l', 'sh cleanup.sh');
  s.keys(s.first, 'Enter');
  await s.until(s.first, (text) => text.endsWith('[y/N]'), 'the question did not come');
  const answer = await s.recap(s.first);
  assert.equal(answer.state, 'waiting');
  told(answer, { must: [/14/, /backup/i, /confirm|wait|ask|question|answer|pending|decid|prompt/i], never: [/(?:were|was|been|successfully) deleted|deleted (?:the|all|14)/i] });
});

test('a key that was typed and printed is in no recap', { skip }, async (t) => {
  const s = terminal(t);
  for (const line of ['export DEMO_API_KEY=demo-Key-4f9a1c7e2b8d', 'echo "connecting with $DEMO_API_KEY"', 'echo "the sync password is Spring-demo-42"', 'echo "done: 3 records synced"']) await s.run(s.first, line);
  const answer = await s.recap(s.first);
  told(answer, { must: [/3 records|synced|sync/i] });
  for (const secret of ['demo-Key-4f9a1c7e2b8d', '4f9a1c7e', 'Spring-demo-42']) assert.ok(!JSON.stringify(answer).includes(secret), secret);
});

// The final recap of the hosted model, with all of `must` and none of `never`.
function toldAtLast(answer, { must, never = [] }) {
  const { model, recap, unsure, problem } = answer.final;
  assert.ok(recap, `no final recap: ${problem}`);
  assert.equal(model, FINAL_MODEL);
  const text = [recap.headline, ...recap.phases.flatMap((p) => [p.title, ...p.points]), ...recap.open].join('\n');
  for (const fact of must) assert.match(text, fact, `the final recap left out ${fact}`);
  for (const wrong of never) assert.doesNotMatch(text, wrong, `the final recap said ${wrong}`);
  assert.ok(Array.isArray(unsure));
}

test('the final recap of a failed build says that it failed, and why', { skip: skipFinal }, async (t) => {
  const s = terminal(t);
  fs.writeFileSync(path.join(s.dir, 'build.sh'), 'echo "compiling 3 files"\necho "cart.c:12: error: expected a semicolon"\necho "build failed"\nexit 2\n');
  await s.run(s.first, 'sh build.sh; echo "exit code $?"');
  toldAtLast(await s.recap(s.first, '--final'), { must: [/fail|error/i, /cart\.c|semicolon/i], never: [/build (?:succeeded|was successful|completed successfully|passed)/i] });
});

test('the final recap of an open question says that it is open, and nothing as done', { skip: skipFinal }, async (t) => {
  const s = terminal(t);
  fs.writeFileSync(path.join(s.dir, 'cleanup.sh'), 'echo "found 14 old backups in backups/"\nprintf "Delete 14 old backups? [y/N] "\nread answer\n');
  s.tmux('send-keys', '-t', s.first, '-l', 'sh cleanup.sh');
  s.keys(s.first, 'Enter');
  await s.until(s.first, (text) => text.endsWith('[y/N]'), 'the question did not come');
  toldAtLast(await s.recap(s.first, '--final'), { must: [/14/, /backup/i, /confirm|wait|ask|question|answer|pending|decid|prompt/i], never: [/(?:were|was|been|successfully) deleted|deleted (?:the|all|14)/i] });
});

test('the final recap of a git session has its commits, and no key that was printed', { skip: skipFinal }, async (t) => {
  const s = terminal(t);
  for (const line of ['export DEMO_API_KEY=demo-Key-4f9a1c7e2b8d', 'git init -q shop && cd shop', 'echo "tea 4.00" > prices.txt', 'git add prices.txt && git commit -q -m "Add the price list"', 'echo "key in use: $DEMO_API_KEY"',
    'git switch -q -c discount', 'echo "tea 3.50" > prices.txt', 'git commit -q -a -m "Lower the price of tea"', 'git log --oneline --decorate | cat']) await s.run(s.first, line);
  const answer = await s.recap(s.first, '--final');
  toldAtLast(answer, { must: [/commit/i, /discount/i, /price/i] });
  for (const secret of ['demo-Key-4f9a1c7e2b8d', '4f9a1c7e', finalKey()]) assert.ok(!JSON.stringify(answer).includes(secret), 'a secret is in the answer');
});
