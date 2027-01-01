import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { agentMessage, draftInput, keepQuotes, makeTabControl } from '../server/tab-control.js';
import { giveInput, inputScript, runHere } from '../server/tab-input.js';
import { controlProblem } from '../public/tab-control.js';

const preview = { action: 'preview', w: '@3', uid: 'unique', id: 1, instruction: 'Show this directory' };

function fixture(draft = async () => 'pwd') {
  const tab = { id: '@3', uid: 'unique', active: true };
  const view = { windows: [tab], panes: [{ id: '%6', window: tab.id }] };
  const replies = [];
  const writes = [];
  const terminal = { program: 'zsh', prompt: '$' };
  const tmux = {
    run(line, done) {
      assert.match(line, /^list-panes -t @3 /);
      done(null, ['%6\t1\t\t42\t/private/directory']);
    },
    async command(line) {
      if (line.startsWith('display')) return [`@3|42|${terminal.program}|1|1|1|0|0||\t2\t10`];
      assert.match(line, /^capture-pane .* -e .* -S 10 -E -$/);
      return [terminal.prompt, ...(terminal.following ?? [])];
    },
  };
  // The scripts that would paste or press Enter, with what they get on stdin.
  const run = async (script, { stdin }) => {
    writes.push({ script, stdin });
    return terminal.result ?? { code: 0, out: 'sent\n' };
  };
  const control = makeTabControl({ tmux, run, view: () => view, send: (msg) => replies.push(msg), draft: async (...args) => ({ input: await draft(...args), model: 'small' }) });
  const submit = (input) => control.handle({ action: 'send', id: 1, ticket: replies[0]?.ticket, input });
  return { control, tab, view, terminal, submit, replies, writes };
}

test('the model receives only the instruction and recipient, then a single reviewed edit can be submitted', async () => {
  const f = fixture(async (request) => {
    assert.deepEqual(request, { instruction: preview.instruction, agent: false, program: 'zsh' });
    return 'pwd';
  });
  await f.control.handle(preview);
  assert.equal(f.replies[0].input, 'pwd');
  assert.equal(f.writes.length, 0);
  await Promise.all([f.submit('ls'), f.submit('ls')]);
  await f.submit('ls');
  assert.equal(f.writes.length, 2);
  assert.match(f.writes[0].script, /paste-buffer -p -d -b dtmux-[\w-]+ -t %6/);
  assert.equal(f.writes[0].stdin, 'ls');
  assert.doesNotMatch(f.writes[0].script, /send-keys/);
  assert.match(f.writes[1].script, /send-keys -t %6 Enter/);
  assert.equal(f.writes[1].stdin, '');
  assert.equal(f.replies[1].sent, true);
  assert.ok(f.replies[2].error);
});

test('the original, active, unsplit local tab and an unchanged prompt are required at send time', async () => {
  for (const change of [
    (f) => { f.tab.active = false; },
    (f) => { f.tab.uid = 'reopened'; },
    (f) => { f.tab.remote = {}; },
    (f) => { f.tab.watch = {}; },
    (f) => { f.view.panes.push({ id: '%7', window: '@3' }); },
    (f) => { f.terminal.program = 'codex'; },
    (f) => { f.terminal.prompt = '$ unfinished input'; },
    (f) => f.control.handle({ action: 'cancel', id: 1 }),
    (f) => f.control.close(),
  ]) {
    const f = fixture();
    await f.control.handle(preview);
    await change(f);
    await f.submit('pwd');
    assert.ok(f.replies.at(-1).error);
    assert.equal(f.writes.length, 0);
  }
});

test('failed drafts and invalid edits never send input', async () => {
  const offline = fixture(async () => { throw new Error('private model response'); });
  await offline.control.handle(preview);
  assert.match(offline.replies[0].error, /Ollama/);
  assert.doesNotMatch(offline.replies[0].error, /private model response/);
  await offline.submit('pwd');
  assert.equal(offline.writes.length, 0);
  for (const input of ['  ', 'pwd\rls', 'pwd\nls', 'foo\x1b[201~', 'foo\u202ebar', 'x'.repeat(2049)]) {
    const f = fixture();
    await f.control.handle(preview);
    await f.submit(input);
    assert.ok(f.replies.at(-1).error);
    assert.equal(f.writes.length, 0);
  }
});

test('an unfinished command or continuation prompt cannot receive a draft', async () => {
  for (const prompt of ['$ echo $', '% echo #', 'user@host:~$ echo $', '>', 'quote>', 'foo']) {
    const f = fixture();
    f.terminal.prompt = prompt;
    await f.control.handle(preview);
    assert.match(f.replies[0].error, /empty/);
    assert.equal(f.writes.length, 0);
  }
});

test('Ctrl+A in Codex or Claude leaves typed text distinguishable from a dim placeholder', async () => {
  for (const [program, prefix, hint] of [
    ['codex', '\x1b[1m›\x1b[0m ', 'Ask Codex to do anything'],
    ['claude', '❯\u00a0', 'Try "how does tmux-session.js work?"'],
  ]) {
    const f = fixture();
    const following = ['\x1b[38;5;244m─────────────\x1b[39m', '  status'];
    Object.assign(f.terminal, { program, prompt: prefix + '\x1b[2m' + hint + '\x1b[0m', following });
    await f.control.handle(preview);
    assert.ok(f.replies[0].ticket);
    // A user typed the same words between preview and send.
    f.terminal.prompt = prefix + hint;
    await f.submit('Explain these tests.');
    assert.match(f.replies.at(-1).error, /empty/);

    for (const text of ['unfinished note 4418', '\x1b[38;2;1;2;3mtyped', '\x1b[2mhint\x1b[0mtyped']) {
      f.terminal.prompt = prefix + text;
      await f.control.handle(preview);
      assert.match(f.replies.at(-1).error, /empty/);
    }
    assert.equal(f.writes.length, 0);
  }
});

test('a blank first row cannot hide a multiline agent draft', async () => {
  const f = fixture();
  Object.assign(f.terminal, { program: 'codex', prompt: '›', following: ['──────────', '  status'] });
  await f.control.handle(preview);
  assert.ok(f.replies[0].ticket);
  f.terminal.following.unshift('', '  unfinished second line');
  await f.submit('Explain these tests.');
  assert.match(f.replies.at(-1).error, /empty/);
  f.terminal.following[1] = '  ──────';
  await f.control.handle(preview);
  assert.match(f.replies.at(-1).error, /empty/);
  assert.equal(f.writes.length, 0);
});

test('Codex with a shaded composer and changing dim suggestion accepts the reviewed line', async () => {
  const f = fixture();
  const shade = '\x1b[38;2;133;133;133m\x1b[48;2;30;30;30m';
  const prefix = '\x1b[1m›\x1b[0m' + shade + ' ';
  const hint = (text) => prefix + '\x1b[2m' + text + '\x1b[0m' + shade;
  Object.assign(f.terminal, {
    program: 'codex', prompt: hint('Ask Codex to do anything'),
    following: ['', '\x1b[39m\x1b[49m  \x1b[38;2;246;226;183mGPT · status'],
  });
  await f.control.handle(preview);
  assert.ok(f.replies[0].ticket);
  f.terminal.prompt = hint('Explain the codebase');
  await f.submit('Explain these tests.');
  assert.equal(f.replies.at(-1).sent, true);
  assert.equal(f.writes.length, 2);

  f.terminal.prompt = prefix + 'unfinished note 4418' + shade;
  await f.control.handle(preview);
  assert.match(f.replies.at(-1).error, /empty/);
  assert.equal(f.writes.length, 2);
});

test('closing the tab while the model is working drops its late reply', async () => {
  let finish;
  const f = fixture(() => new Promise((resolve) => { finish = resolve; }));
  const pending = f.control.handle(preview);
  await delay(0);
  f.control.close();
  finish('pwd');
  await pending;
  assert.equal(f.replies.length, 0);
  assert.equal(f.writes.length, 0);
});

test('if the coding agent exits during the paste, Enter never goes to the shell', async () => {
  const f = fixture();
  f.terminal.program = 'codex';
  f.terminal.prompt = '›';
  await f.control.handle(preview);
  const sending = f.submit('Explain the latest change.');
  await delay(0);
  assert.equal(f.writes.length, 1);
  f.terminal.program = 'zsh';
  f.terminal.prompt = '$';
  await sending;
  assert.equal(f.writes.length, 1);
  assert.match(f.replies.at(-1).error, /pasted/);
});

test('a coding agent gets one bracketed paste and a separate Enter through tmux', {
  skip: spawnSync('tmux', ['-V']).status !== 0,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-control-'));
  const socket = path.join(dir, 'tmux');
  const run = (...args) => execFileSync('tmux', ['-u', '-S', socket, ...args], { encoding: 'utf8' }).trimEnd();
  // A foreground program with a real raw tty and bracketed paste enabled.
  // Save the bytes and when they arrived, without running a model or agent.
  fs.writeFileSync(path.join(dir, 'codex'), `
    const fs = require('node:fs');
    process.stdin.setRawMode(true);
    process.stdout.write('\\x1b[?2004h› ');
    process.stdin.on('data', (bytes) => fs.appendFileSync('input',
      JSON.stringify({ at: Date.now(), hex: bytes.toString('hex') }) + '\\n'));
  `);
  try {
    const ids = run('-f', '/dev/null', 'new-session', '-d', '-c', dir, '-P', '-F', '#{window_id} #{pane_id}', '/bin/sh', '-i');
    const [w, pane] = ids.split(' ');
    run('send-keys', '-t', pane, `'${process.execPath}' codex`, 'Enter');
    for (let i = 0; i < 100 && !run('capture-pane', '-p', '-t', pane).endsWith('›'); i++) await delay(25);
    const tmux = {
      command(line) {
        const out = execFileSync('tmux', ['-u', '-S', socket, 'source-file', '-'], { input: line + '\n', encoding: 'utf8' });
        return out.split('\n').filter(Boolean);
      },
      run(line, cb) { cb(null, this.command(line)); },
    };
    const tab = { id: w, uid: 'unique', active: true };
    const replies = [];
    const control = makeTabControl({
      tmux, send: (msg) => replies.push(msg), draft: async () => ({ input: 'Explain the tests.', model: null }),
      run: (script, options) => runHere(script.replace(/^t\(\) .*$/m, `t() { tmux -u -S '${socket}' "$@"; }`), options),
      view: () => ({ windows: [tab], panes: [{ id: pane, window: w }] }),
    });
    await control.handle({ ...preview, w });
    assert.equal(replies[0].program, 'Codex', JSON.stringify(replies[0]));
    run('set-buffer', 'mine');
    const input = `-Explain “café” 日本 👩‍💻 and $x \`y\` (z); \\n \\\\ #{pane_id} "q" 's' %1 !x  `.replaceAll('\u200d', '');
    await control.handle({ action: 'send', ticket: replies[0].ticket, id: 1, input });
    assert.equal(replies[1].sent, true, JSON.stringify(replies[1]));
    const read = () => fs.readFileSync(path.join(dir, 'input'), 'utf8').trim().split('\n').map(JSON.parse);
    for (let i = 0; i < 100 && read().at(-1).hex !== '0d'; i++) await delay(25);
    const records = read();
    assert.equal(records.at(-1).hex, '0d');
    assert.equal(records.slice(0, -1).map((r) => r.hex).join(''), Buffer.from(`\x1b[200~${input}\x1b[201~`).toString('hex'));
    assert.ok(records.at(-1).at - records[0].at >= 120);
    assert.equal(run('list-buffers', '-F', '#{buffer_sample}'), 'mine');

    // What cannot be pasted leaves no buffer, and says whether it was done.
    const there = { tmux: ['tmux', '-S', socket], pane, guard: '#{==:#{pane_id},%99}', input: 'x' };
    assert.equal(await giveInput(runHere, there), 'stale');
    assert.equal(await giveInput((script) => runHere(script, { stdin: 'only ha' }), { ...there, guard: '1', input: 'only half' }), 'stale');
    assert.equal(await giveInput(runHere, { ...there, pane: '%99', guard: '1' }), 'unknown');
    await delay(100);
    assert.equal(run('list-buffers', '-F', '#{buffer_sample}'), 'mine');
    assert.equal(read().length, records.length);
  } finally {
    spawnSync('tmux', ['-S', socket, 'kill-server']);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an agent gets the user’s own words, less only a known opening', () => {
  for (const [asked, message] of [
    ['Ask the agent to fix the login test. Do not change the API.', 'Fix the login test. Do not change the API.'],
    ['Have it inspect the files. Never edit them.', 'Inspect the files. Never edit them.'],
    ['Ask it to inspect tests and run lint', 'Inspect tests and run lint'],
    ['What does app.js do?', 'What does app.js do?'],
    ['Tell it not to push', 'Tell it not to push'],
    ['Ask it to never push', 'Ask it to never push'],
    ['Have the tests and docs reviewed', 'Have the tests and docs reviewed'],
  ]) {
    assert.deepEqual(agentMessage(asked, message), { own: message, faithful: message });
    assert.equal(agentMessage(asked, asked).faithful, asked);
    for (const wrong of ['Fix the login test.', 'run lint', 'push', 'It starts the server.', '', undefined]) assert.deepEqual(agentMessage(asked, wrong), { own: message, faithful: null });
  }
});

test('a name the user quoted stays one argument', () => {
  assert.equal(keepQuotes('Delete "old notes.txt"', 'rm old notes.txt'), "rm 'old notes.txt'");
  assert.equal(keepQuotes('Rename "a b" to "c d"', 'mv a b c d'), "mv 'a b' 'c d'");
  assert.equal(keepQuotes("Delete 'a b' now", 'rm a b'), "rm 'a b'");
  for (const fine of ['rm "old notes.txt"', "rm 'old notes.txt'", 'rm old\\ notes.txt', 'rm "./old notes.txt"']) assert.equal(keepQuotes('Delete "old notes.txt"', fine), fine);
  assert.equal(keepQuotes('Run "npm test" in app', 'cd app && npm test'), 'cd app && npm test');
});

test('the preview says whether an agent message is the model’s or the user’s own words', async (t) => {
  let reply = { agent_message: 'Fix the test. Keep the API.' };
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (body) bodies.push(JSON.parse(body));
    res.end(JSON.stringify(req.url === '/api/tags' ? { models: [{ name: 'small:latest' }] } : { done: true, message: { content: JSON.stringify(reply) } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const options = { model: 'small', port: server.address().port };
  const ask = { instruction: 'Ask it to fix the test. Keep the API.', program: 'Codex', agent: true };
  assert.deepEqual(await draftInput(ask, options), { input: 'Fix the test. Keep the API.', model: 'small' });
  reply = { agent_message: 'Fix the test.' };
  assert.deepEqual(await draftInput(ask, options), { input: 'Fix the test. Keep the API.', model: null });
  reply = { shell_command: 'rm a b' };
  assert.deepEqual(await draftInput({ instruction: 'Delete "a b"', program: 'zsh', agent: false }, options), { input: "rm 'a b'", model: 'small' });
  assert.deepEqual(bodies.at(-1).format.required, ['shell_command']);
  reply = { shell_command: 'pwd\nls' };
  await assert.rejects(draftInput({ instruction: 'x', program: 'zsh', agent: false }, options), /one line/);
});

test('a lost answer is reported as such, and nothing is tried again', async () => {
  for (const [fail, said] of [[1, /not known whether the text was pasted/], [2, /not known whether Enter/]]) {
    const f = fixture();
    await f.control.handle(preview);
    Object.defineProperty(f.terminal, 'result', { get: () => (f.writes.length >= fail ? { code: 255, out: '' } : undefined) });
    await f.submit('pwd');
    await f.submit('pwd');
    assert.match(f.replies[1].error, said);
    assert.match(f.replies[2].error, /Preview this request again/);
    assert.equal(f.writes.length, fail);
  }
});

test('the input is never part of a command line, and a target must look like one', () => {
  const script = inputScript({ pane: '%1', guard: '1', input: "'; rm -rf x" });
  assert.doesNotMatch(script, /rm -rf/);
  assert.throws(() => inputScript({ pane: '%1; x', guard: '1' }));
});

test('the page says why a tab cannot be given an instruction', () => {
  const tab = { id: '@1', active: true, tracked: true };
  const panes = [{ window: '@1' }];
  const live = { state: 'idle', link: { state: 'live' } };
  assert.equal(controlProblem(tab, panes, { state: 'idle' }), '');
  for (const [change, status, list, said] of [
    [{ active: false }, live, panes, /Go to this tab/], [{ watch: {} }, live, panes, /read-only/], [{}, live, [...panes, ...panes], /single terminal/],
    [{ remote: {} }, live, panes, /on this computer/], [{}, { state: 'ended' }, panes, /closed/], [{ deleting: true }, live, panes, /closing/],
  ]) assert.match(controlProblem({ ...tab, ...change }, list, status), said);
});
