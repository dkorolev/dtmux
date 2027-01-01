import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { choosePast, createPaneWatcher } from '../server/pane-watcher.js';
import { hintBefore, isGenuine, startsAgent, typedIn, withoutIds } from '../server/agent-exit.js';
import { addToHistory } from '../server/tracker.js';
import { clean } from '../server/watcher-ollama.js';
import { groupHistory } from '../public/tab-history.js';

const ID = '41c82cc4-a5a6-4519-9b5b-b411b78cfbb9';
const HINT = `Resume this session with:\nclaude --dangerously-skip-permissions --resume ${ID}`;
const P = '[laptop] /work/shop/ (main) $';
const RULE = '─'.repeat(20);
const LIVE = `❯ Fix the import\n⏺ I fixed the import and 14 tests passed.\n✻ Baked for 9s · done 12:40 PM\n${RULE}\n❯ \n${RULE}\n  Opus 5.6 low │ 13% ctx │ wk 36%`;
const EXITED = 'Claude Code exited. You can resume the session.';
const ECHO = 'Ran echo 123. Output was 123.';

// Looks at one tab, one screen after another -> the updates of each.
function watch(t, options = {}) {
  let now = 0;
  let frame;
  const updates = [];
  const watcher = createPaneWatcher({ model: 'off', now: () => now, ...options, onUpdate: (key, u) => updates.push(u) });
  t.after(() => watcher.close());
  const tab = { key: 'one', command: '', readRecent: async () => ({ events: [] }), capture: async () => frame };
  const look = async (command, text, events = []) => {
    const from = updates.length;
    frame = { command, text };
    now += 60_000;
    if (now === 60_000) watcher.sync([Object.assign(tab, { command })]);
    else watcher.activity('one', { events });
    for (let i = 0; i < 4; i++) await setImmediate();
    return updates.slice(from).map((u) => u.summary);
  };
  return { look, updates };
}

test('an agent that left, and a command run at once after it, are both told, once', async (t) => {
  const { look, updates } = watch(t);
  await look('claude', LIVE);
  assert.equal(updates.at(-1).report.model, 'Opus 5.6 low');
  const after = `${P} claude\n${HINT}\n${P} echo 123\n123\n${P}`;
  assert.deepEqual(await look('zsh', after), [EXITED, ECHO]);
  assert.equal(updates.at(-1).report, undefined, 'no model or quota of what is gone');
  assert.deepEqual([updates.at(-1).state, updates.at(-1).event, updates.at(-2).event], ['idle', true, true]);
  assert.deepEqual(await look('zsh', after + ' '), []);
  assert.deepEqual(await look('zsh', `${after} l`), [], 'typing is no news');
  await look('git', after); // a prompt plugin
  assert.deepEqual((await look('zsh', `${after} l`)).filter((s) => s !== ECHO), []);
  // Both stay in the page's history, and nothing names the session.
  const history = updates.map((u, i) => ({ ...u, at: i })).reduce(addToHistory, []);
  assert.deepEqual(groupHistory(history.filter((e) => !/^git /.test(e.summary))).map((g) => g.summary).slice(-3), [ECHO, EXITED, 'I fixed the import and 14 tests passed.']);
  assert.doesNotMatch(JSON.stringify(updates), /41c82cc4|--resume|dangerously/);
});

test('a launcher of any name is one, and after a restart the six lines are enough', async (t) => {
  assert.deepEqual(await watch(t).look('zsh', `${P} c\n${HINT}\n${P} echo 123\n123\n${P}`), [EXITED, ECHO]);
  assert.deepEqual(await watch(t).look('zsh', `${P} c\n${HINT}\n${P}`), [EXITED]);
  for (const typed of ['history', 'cat notes.md', './show notes']) {
    const said = await watch(t).look('zsh', `${P} ${typed}\n${HINT}\n${P} echo 123\n123\n${P}`);
    assert.deepEqual(said, [ECHO], typed);
  }
});

test('a session ID in pieces, in a command or a hint, stays out of summaries and prompts', async (t) => {
  const wrap = (text, cols) => text.split('\n').flatMap((line) => line.match(new RegExp(`.{1,${cols}}`, 'g'))).join('\n');
  const pieces = /[\da-f]{4}-[\da-f]{4}-|b411b7|78cfbb9|41c82/i;
  for (let cols = 24; cols <= 100; cols++) {
    const { look, updates } = watch(t);
    await look('claude', LIVE);
    for (const text of [`$ c\n${HINT}\n$ echo 123\n123\n$`, `$ c\n${HINT}\n$ claude --resume ${ID}\nNo such session\n$`, `$ claude --resume ${ID}`]) {
      const from = updates.length;
      await look('zsh', wrap(text, cols));
      assert.doesNotMatch(JSON.stringify(updates.slice(from)), pieces, `${cols}: ${text}`);
      assert.doesNotMatch(withoutIds(wrap(text, cols).split('\n')).join('\n'), pieces, `${cols}`);
    }
  }
  assert.deepEqual(withoutIds(['call 555-1234-5678 on 2026-12-30', `x ${ID.slice(0, 20)}`, `${ID.slice(20)} y`]), ['call 555-1234-5678 on 2026-12-30', 'x [id]', '[id] y']);
});

test('leaving alone says so, until a command has run', async (t) => {
  const { look, updates } = watch(t);
  await look('claude', LIVE);
  assert.deepEqual(await look('zsh', HINT), [EXITED], 'before the prompt is there');
  assert.deepEqual(await look('zsh', `${P} claude\n${HINT}\n${P}`), []);
  assert.deepEqual(await look('zsh', `${P} claude\n${HINT}\n${P} ec`), []);
  assert.deepEqual(await look('zsh', `${P} claude\n${HINT}\n${P}\n${P}`), []);
  assert.deepEqual(await look('zsh', `${P} claude\n${HINT}\n${P} echo 123\n123\n${P}`), [ECHO]);
  await look('claude', LIVE);
  assert.deepEqual(await look('zsh', `${P} claude\n${P}`), ['Claude Code exited.'], 'without a hint');
  assert.equal(updates.at(-1).state, 'idle');
});

test('other agents, a prompt plugin, a failure and a suspended agent', async (t) => {
  for (const [command, screen, said] of [
    ['gemini', `${P} gemini\n${P}`, ['Gemini CLI exited.']],
    ['codex', `$ codex\nTo continue this session, run:\n  codex resume ${ID}\n$`, ['Codex exited. You can resume the session.']],
    ['codex', `$ codex\nDisconnected. No turn is running.\nTo reconnect, run:\n  codex resume ${ID}\n$ echo 123\n123\n$`, ['Codex disconnected. You can resume this session.', ECHO]],
    ['claude', `${P} claude\nzsh: suspended  claude\n${P}`, ['Claude Code is suspended.']],
  ]) {
    const { look } = watch(t);
    await look(command, '❯ ');
    assert.deepEqual(await look('zsh', screen), said, screen);
  }
  const plugin = watch(t);
  await plugin.look('claude', LIVE);
  assert.deepEqual(await plugin.look('git', `${P} claude\n${HINT}`), [EXITED]);
  assert.deepEqual(await plugin.look('zsh', `${P} claude\n${HINT}\n${P}`), []);
  const failed = watch(t);
  await failed.look('claude', LIVE);
  await failed.look('zsh', `${P} claude\n${P}`, [{ kind: 'start' }, { kind: 'end', code: 3 }]);
  assert.deepEqual([failed.updates.at(-1).state, failed.updates.at(-1).summary], ['error', 'Claude Code exited with exit code 3.']);
});

test('after a restart the screen alone is enough, and a text about resuming is not', async (t) => {
  assert.deepEqual(await watch(t).look('zsh', `${P} claude\n${HINT}\n${P} echo 123\n123\n${P}`), [EXITED, ECHO]);
  assert.deepEqual(await watch(t).look('zsh', `${HINT}\n${P}`), [EXITED]);
  // In a narrow terminal the command wraps, in the middle of the ID too.
  const wrapped = `Resume this session with:\nclaude --dangerously-skip-permissions --resume\n${ID.slice(0, 20)}\n${ID.slice(20)}\n$`;
  assert.deepEqual(await watch(t).look('zsh', wrapped), [EXITED]);
  for (const screen of [`${P} cat notes.md\n${HINT}\n${P}`, `${P} cat notes.md\n${HINT}\n${P} echo 123\n123\n${P}`, `${HINT}\nand then go on.\n${P}`]) {
    const { look, updates } = watch(t);
    await look('zsh', screen);
    assert.ok(updates.every((u) => !/exited/.test(u.summary) && !/41c82cc4|dangerously/.test(u.summary)), JSON.stringify(updates));
  }
});

test('a command says what ran and how it came out, with nothing secret', async (t) => {
  for (const [screen, state, said] of [
    [`${P} echo 123\n123\n${P}`, 'idle', ECHO],
    ['$ true\n$', 'idle', 'Ran true. No output.'],
    ['me@box:~$ grep -c x notes\n0\nme@box:~$', 'idle', 'Ran grep -c x notes. Output was 0.'],
    [`${P} npm test\nrunning\n0 failed\n14 tests passed\n${P}`, 'idle', /^Ran npm test\..*14 tests passed\.$/],
    [`${P} npm test\n2 failed, 14 passed\n${P}`, 'error', 'Ran npm test. Output was 2 failed, 14 passed.'],
    [`Error: old\nDelete it? [y/N]\n${P} echo 123\n123\n${P}`, 'idle', ECHO],
    [`${P} export API_KEY=abc123\n${P}`, 'idle', 'Ran export [redacted]. No output.'],
    [`${P}`, 'idle', 'The shell is ready.'],
  ]) {
    const { look, updates } = watch(t);
    await look('zsh', screen);
    assert.equal(updates.at(-1).state, state, screen);
    if (said instanceof RegExp) assert.match(updates.at(-1).summary, said);
    else assert.equal(updates.at(-1).summary, said);
  }
});

test('a model is not asked about a command that ran, however much or little it printed', async (t) => {
  const asked = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'small:latest' }] }));
    asked.push(body);
    res.end(JSON.stringify({ done: true, message: { content: '{"state":"idle","summary":"The shell is ready."}' } }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => (server.closeAllConnections(), server.close()));
  const { look, updates } = watch(t, { model: 'small', port: server.address().port });
  await look('zsh', `${P} claude\n${HINT}\n${P} echo 123\n123\n${P}`);
  await delay(50);
  assert.deepEqual([asked.length, updates.at(-1).summary], [0, ECHO]);
  await look('zsh', `${P} claude --resume ${ID}\n${P} ls\nalpha\nbeta\ngamma\n${P}`);
  await delay(100);
  assert.deepEqual([asked.length, updates.at(-1).summary, updates.at(-1).model], [0, 'Ran ls. Last output: gamma.', 'rules']);
  // Many lines, and then one that prints nothing: each is told as it was.
  const loop = 'for i in {1..50}; do echo $i; done';
  await look('zsh', `${P} ${loop}\n${Array.from({ length: 50 }, (_, i) => i + 1).join('\n')}\n${P}`);
  await delay(100);
  assert.deepEqual([asked.length, updates.at(-1).summary], [0, `Ran ${loop}. Last output: 50.`]);
  await look('zsh', `${P} seq 1 50 | awk 'NR < 0'\n${P}`);
  await delay(100);
  assert.deepEqual([asked.length, updates.at(-1).summary], [0, "Ran seq 1 50 | awk 'NR < 0'. No output."]);
});

test('a catch-up tells the exit and the command after it, too', () => {
  const m = (seq, command, text) => ({ seq, at: seq * 1000, command, text, dead: false });
  const past = choosePast([m(1, 'claude', LIVE), m(2, 'bash', `${P} claude\n${HINT}\n${P} echo 123\n123\n${P}`), m(3, 'bash', `${P} claude\n${HINT}\n${P} echo 123\n123\n${P}`)]);
  assert.deepEqual(past.map((e) => e.summary), ['I fixed the import and 14 tests passed.', EXITED, ECHO]);
});

test('the parts: hints, typed commands, launches, and what is kept out of summaries', () => {
  assert.equal(hintBefore(HINT.split('\n')).command, `claude --dangerously-skip-permissions --resume ${ID}`);
  assert.equal(hintBefore(['Resume this session with:', 'a cup of tea']), null);
  assert.equal(hintBefore([...HINT.split('\n'), 'Done']), null, 'something came after it');
  assert.deepEqual(typedIn([`${P} echo $ x`], P), { at: 0, command: 'echo $ x' });
  assert.equal(typedIn(['50% done with it']), null);
  assert.equal(startsAgent('FOO=1 claude --resume x'), 'Claude Code');
  for (const c of ['cd "$HOME" && ./codex', 'cd x; codex --yolo', 'npx codex', '/opt/bin/codex']) assert.equal(startsAgent(c), 'Codex', c);
  for (const c of ['claude --version', 'cat ./codex', 'echo codex', 'cd codex', 'echo "x && codex"', 'ls claude', 'git log codex']) assert.equal(startsAgent(c), null, c);
  // What was said to the agent is no command, whatever the shell's prompt.
  const ui = ['❯ Fix the import', '⏺ Bash(npm test)', '⎿ $ npm test', '⏺ Fixed.', ...HINT.split('\n')];
  const genuine = (above, prompt) => {
    const lines = [...above, ...ui];
    return isGenuine(hintBefore(lines), lines, prompt);
  };
  for (const [above, prompt, ok] of [
    [['fixture$ cd "$HOME" && ./claude'], 'fixture$', true], [['fixture$ cd x && c'], 'fixture$', true], [['❯ claude'], '❯', true], [[], '❯', true],
    [['fixture$ cat ./claude'], 'fixture$', false], [['fixture$ echo claude'], 'fixture$', false], [['❯ cat notes.md'], '❯', false],
  ]) assert.equal(genuine(above, prompt), ok, above.join());
  for (const s of [`claude --x --resume ${ID}`, `Run claude -r ${ID} now`, `codex --yolo resume ${ID}`, `cursor-agent --resume=${ID}`]) assert.doesNotMatch(clean(s), /41c82cc4|--/, s);
  assert.equal(clean('Ask codex to resume the 3 tasks'), 'Ask codex to resume the 3 tasks');
});

test('the same sentence cut shorter is one row, with the longer words; other results are not', () => {
  const start = 'The importer now reads every customer file and writes one report for each of them, with the totals';
  const row = (at, summary, more = {}) => ({ at, state: 'idle', rec: '1', model: 'rules', summary, ...more });
  const [short, long] = [`${start}…`, `${start} and the notes that go with each…`];
  const agent = { report: { agent: 'Claude Code' } };
  for (const pair of [[row(1, long), row(2, short, agent)], [row(1, short, agent), row(2, long)]]) {
    assert.deepEqual(groupHistory(pair).map((g) => [g.summary, g.count]), [[long, 2]]);
  }
  assert.equal(groupHistory([row(1, long), row(2, short, { rec: '2' })]).length, 2);
  assert.equal(groupHistory([row(1, `${start} 14 passed`), row(2, `${start} 15 passed`)]).length, 2);
  assert.equal(groupHistory([row(1, start), row(2, `${start}, and 2 tests failed.`)]).length, 2, 'not cut: something else');
});
