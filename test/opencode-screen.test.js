// What is told of `opencode run`. The screens are made up, after what it prints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { readRun, startsRun } from '../server/opencode-screen.js';
import { choosePast, createPaneWatcher } from '../server/pane-watcher.js';

const P = 'login@vm:~$';
const STEP = '> build · small-model-2';
const RUN = `(cd "$HOME/task-0000111122223333" && opencode run -m demo/small-model-2 'Solve task.md in Python. Test it on examples.json. Print each actual output as a numbered JSON array.')`;
const numbered = (tick = '') => Array.from({ length: 12 }, (_, i) => `${i + 1} ${tick}["a ${i}.25", "TOTAL ${i}.25"]${tick}`);
const FINAL = 'Implemented in `solution.py` and verified against all 12 examples (all match expected).';
const LOOKS = [STEP, '$ ls -la /home/login/task-0000111122223333 && cat /home/login/task-0000111122223333/task.md', ...Array.from({ length: 32 }, (_, i) => `task line ${i}: do you want to split? [y/N] 0 failed`)];
const WROTE = [STEP, '→ Read examples.json', STEP, '← Write solution.py', 'Created file successfully: solution.py'];
const TESTED = [STEP, "$ python3 - <<'PY'", ...Array.from({ length: 11 }, (_, i) => `x${i} = run(${i})`), 'PY', ...numbered(), 'ALL OK'];
const SAID = [STEP, FINAL, '', ...numbered('`')];
const screen = (...parts) => [`${P} ${RUN}`, ...parts.flat()].join('\n');
const DONE = screen(LOOKS, WROTE, TESTED, SAID, P);
const REPORTED = `OpenCode reported: ${FINAL}`;
const over = (...parts) => readRun(screen(...parts, P));

// Looks at one tab, one screen after another -> the updates of each.
function watch(t, options = {}) {
  let now = 0;
  let frame;
  const updates = [];
  const watcher = createPaneWatcher({ model: 'off', now: () => now, ...options, onUpdate: (key, u) => updates.push(u) });
  t.after(() => watcher.close());
  const tab = { key: 'one', command: '', readRecent: async () => ({ events: [] }), capture: async () => frame };
  const look = async (command, text, more = {}) => {
    const from = updates.length;
    frame = { command, text, ...more };
    now += 60_000;
    if (now === 60_000) watcher.sync([Object.assign(tab, { command })]);
    else watcher.activity('one', { events: more.events ?? [] });
    for (let i = 0; i < 4; i++) await setImmediate();
    return updates.slice(from);
  };
  return { look, updates };
}
const told = (list) => list.map((u) => [u.state, u.summary]);

test('it is told with its own last words, once, and its tools are no commands', async (t) => {
  const { look } = watch(t);
  const active = [
    [screen(LOOKS), 'OpenCode is running with small-model-2. Latest tool: `ls -la /home/login/task-0000111122223333 && cat…`.'],
    [screen(LOOKS, WROTE), 'OpenCode is running with small-model-2 and wrote `solution.py`.'],
    [screen(LOOKS, WROTE, TESTED), 'OpenCode is running with small-model-2 and wrote `solution.py`. Latest tool: `python3`.'],
    [screen(LOOKS, WROTE, TESTED, SAID), `OpenCode is running and wrote \`solution.py\`. It says: ${FINAL}`],
  ];
  for (const [text, want] of active) {
    const [u, ...more] = await look('opencode', text);
    assert.deepEqual([u.state, u.report, more.length], ['working', { agent: 'opencode', model: 'small-model-2' }, 0]);
    assert.ok(u.summary === want || u.summary.startsWith(want.slice(0, 90)), u.summary);
  }
  // It is gone, and the shell is not there yet.
  assert.deepEqual(told(await look('bash', screen(LOOKS, WROTE, TESTED, SAID))), []);
  const [done, ...none] = await look('bash', DONE);
  assert.deepEqual([done.state, done.summary, done.event, done.model, done.report.model, none.length], ['idle', REPORTED, true, 'rules', 'small-model-2', 0]);
  assert.deepEqual(await look('bash', DONE + ' '), []);
  assert.deepEqual(await look('bash', `${DONE} ls -l`), [], 'typing is no news');
  // What is typed then is the shell's again.
  assert.deepEqual(told(await look('bash', `${DONE} echo 123\n123\n${P}`)), [['idle', 'Ran echo 123. Output was 123.']]);
});

test('after dtmux started again the screen is enough', async (t) => {
  assert.deepEqual(told(await watch(t).look('bash', DONE)), [['idle', REPORTED]]);
  assert.deepEqual(told(await watch(t).look('bash', `${DONE}\n${P}`)), [['idle', REPORTED]], 'Enter at the prompt');
  const [busy] = await watch(t).look('opencode', screen(LOOKS, WROTE));
  assert.equal(busy.state, 'working');
  assert.match(busy.summary, /^OpenCode is running with small-model-2 and wrote `solution\.py`\./);
  // While nobody was connected.
  const past = choosePast([{ seq: 1, at: 1, command: 'opencode', text: screen(LOOKS) }, { seq: 2, at: 2, command: 'bash', text: DONE }]);
  assert.deepEqual(past.map((e) => e.state), ['working', 'idle']);
  assert.equal(past[1].summary, REPORTED);
});

test('it ended and a command was run at once: both are told', async (t) => {
  const { look } = watch(t);
  await look('opencode', screen(LOOKS, WROTE));
  const both = await look('bash', `${DONE} echo 123\n123\n${P}`);
  assert.deepEqual(told(both), [['idle', REPORTED], ['idle', 'Ran echo 123. Output was 123.']]);
  assert.deepEqual([both[0].report.agent, both[1].report], ['opencode', undefined]);
  // Not again after a start of dtmux, and not for what is typed in another folder.
  assert.deepEqual(told(await watch(t).look('bash', `${DONE} echo 123\n123\n${P}`)), [['idle', 'Ran echo 123. Output was 123.']]);
  assert.equal(readRun(`${DONE} cd x\nlogin@vm:~/x$ make\nok\nlogin@vm:~/x$`).followed, true);
});

test('failures stay what they are, and nothing is made up', () => {
  const said = (...lines) => over(WROTE, STEP, lines);
  assert.deepEqual([said('9 of 12 examples match. 3 failed on rounding.').state, said('9 of 12 examples match. 3 failed on rounding.').summary], ['error', 'OpenCode wrote `solution.py` and reported: 9 of 12 examples match. 3 failed on rounding.']);
  assert.equal(said('Done.', '', '- the script is there', '- 2 examples failed').summary, 'OpenCode wrote `solution.py` and reported: Done. 2 examples failed');
  assert.equal(said('I fixed the 3 failing tests.').state, 'idle');
  assert.equal(said('All tests pass, 0 failed.').state, 'idle');
  assert.equal(said('What I did:', '', '- wrote the parser', '- ran it').summary, 'OpenCode wrote `solution.py` and reported: What I did: wrote the parser; ran it.');
  assert.match(over(WROTE, STEP, `The parser and the tests are there, ${'and more of it is described here '.repeat(2)}too. 2 tests failed on rounding.`).summary, /2 tests failed on rounding\.$/);
  // No last words: only what is there.
  assert.deepEqual([over(WROTE, TESTED).state, over(WROTE, TESTED).summary], ['idle', 'OpenCode ended and wrote `solution.py`. It said nothing at the end, after the tool `python3`.']);
  assert.doesNotMatch(over(LOOKS, STEP, numbered('`')).summary, /match|pass|success|12/);
  assert.match(over(LOOKS, '^C').summary, /^OpenCode was interrupted\./);
  // A write that did not work is none.
  assert.doesNotMatch(over(STEP, '← Write solution.py', 'Error: permission denied', STEP, 'I could not write it.').summary, /wrote/);
  assert.deepEqual([over('Error: Model not found: x').state, over('Error: Model not found: x').summary], ['error', 'OpenCode stopped with an error: Model not found: x']);
  assert.equal(readRun(DONE, { exit: 2 }).summary, `OpenCode exited with exit code 2. ${REPORTED}`);
  assert.equal(readRun(DONE, { exit: 2 }).state, 'error');
  assert.equal(over('bash: opencode: command not found'), null, 'the shell says that itself');
});

test('not signed in is told as that', async (t) => {
  const [u] = await watch(t).look('bash', screen(['Error: Not logged in', P]));
  assert.deepEqual([u.state, u.summary], ['logged-out', 'OpenCode needs you to sign in.']);
});

test('keys in what it says or runs are not repeated', () => {
  const key = `sk-${'a1B2c3D4'.repeat(4)}`;
  for (const r of [over(STEP, `Saved the key ${key} for you.`), readRun(screen(STEP, `$ curl -H "Authorization: Bearer ${key}" x`), { running: true }), over(STEP, `Error: bad key ${key}`)]) {
    assert.ok(r.summary.length > 20);
    assert.doesNotMatch(JSON.stringify(r), /a1B2c3D4/);
  }
});

test('icons, a narrow terminal, other prompts and a launch that is out of sight', async (t) => {
  const icons = DONE.replaceAll(STEP, '◆ > ⚡ build · ✦ small-model-2');
  assert.deepEqual([readRun(icons).summary, readRun(icons).model], [REPORTED, 'small-model-2']);
  const narrow = DONE.split('\n').flatMap((row) => row.match(/.{1,80}/g) ?? ['']).join('\n');
  assert.deepEqual(told(await watch(t).look('bash', narrow, { cols: 80 })), [['idle', REPORTED]]);
  for (const prompt of ['$', '➜ ~', '[laptop] /work/shop/ (main) $', 'vm%']) {
    const text = DONE.replaceAll(P, prompt);
    assert.equal(readRun(text)?.summary, REPORTED, prompt);
    assert.equal(readRun(text)?.over, true);
    assert.equal(readRun(`${text} echo 1\n1\n${prompt}`)?.followed, true, prompt);
  }
  // Only the end is in view.
  const end = [WROTE, TESTED, SAID, P].flat().join('\n');
  assert.equal(readRun(end).summary, REPORTED);
  assert.equal(readRun([SAID, P].flat().join('\n')), null, 'one line like that can be of anything');
  assert.equal(readRun([SAID, P].flat().join('\n'), { inside: true }).summary, REPORTED);
});

test('other commands are not taken for it', () => {
  for (const line of ['opencode run hi', 'cd x && opencode run -m a/b "hi"', 'A=1 /opt/bin/opencode --print-logs run hi', '(cd "$HOME/x" && opencode run hi)']) assert.ok(startsRun(line), line);
  for (const line of ['opencode', 'opencode run --help', 'echo opencode run', 'git log # opencode run', 'opencode auth list', 'npm run opencode', "echo '&& opencode run x'"]) assert.ok(!startsRun(line), line);
  const log = [WROTE, TESTED, SAID].flat().join('\n');
  assert.equal(readRun(`${P} cat run.log\n${log}\n${P}`), null);
  assert.equal(readRun(`${DONE} cat run.log\n${log}\n${P}`), null, 'what was read after it is of cat');
  assert.equal(readRun(`${P} echo 123\n123\n${P}`), null);
  assert.equal(readRun(`${P} ls\n> quote · of something\n${P}`), null);
  // A second run is the one that counts.
  assert.equal(readRun(`${DONE.slice(0, -P.length)}${screen([STEP, 'The second one is done.', P])}`).summary, 'OpenCode reported: The second one is done.');
});
