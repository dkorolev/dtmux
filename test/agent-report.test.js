import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { agentMeta, chooseEvidence, cleanReport, compose, evidenceOf, isStatusLine, kindsOf, pickByRules, splitPanel } from '../server/agent-report.js';
import { createPaneWatcher } from '../server/pane-watcher.js';
import { concise } from '../server/watcher-ollama.js';
import { clip, groupHistory, isRepeat, similar } from '../public/tab-history.js';
import { fullTime, reportLines, sourceText } from '../public/tab-summary.js';

const RULE = '─'.repeat(20);
const claude = (body, status = 'Opus 5.6 low │ ▓▓▓░░░ 75% ctx │ ~/project │ ⎇ branch a1b2c3d* │ wk 36% ↻Sun 08:00') => `${body}\n${RULE}\n❯ \n${RULE}\n  ${status}\n  ⏵⏵ auto mode on (shift+tab to cycle)`;
const codex = (body, status = 'GPT-6.3 Demo · persistent · Context 11% used · ~/project · branch · weekly 83% left · Main [default]') => `${body}\n\n› Ask Codex anything\n\n  ${status}`;

test('the model, quota and context are read from the status line, in the words it uses', () => {
  assert.deepEqual(agentMeta(claude('⏺ Hello there.')), { model: 'Opus 5.6 low', quota: [{ window: 'Weekly', text: '36% · resets Sun 08:00' }], context: '75%' });
  assert.deepEqual(agentMeta(codex('• Hello there.')), { model: 'GPT-6.3 Demo', quota: [{ window: 'Weekly', text: '83% left' }], context: '11% used' });
  assert.deepEqual(agentMeta(codex('', 'gpt-6-codex high · 5h 0% left · weekly 100% used')).quota, [{ window: '5-hour', text: '0% left' }, { window: 'Weekly', text: '100% used' }]);
  assert.deepEqual(agentMeta(codex('', '91% context left')), { context: '91% left' });
  assert.deepEqual(agentMeta(codex('', '~/project · main')), {});
  assert.deepEqual(agentMeta('$ ls\nweekly 40% left'), {}, 'no input box, no status line');
});

const PANEL = ['/status', '', '╭──────────╮', '│  >_ OpenAI Codex (v1.0)  │', '│  Model:  gpt-6-codex (reasoning high)  │', '│  Context window: 91% left (23K used / 272K) │',
  '│ 5h limit: [██████░░░░] 57% left (resets 16:58) │', '│ Weekly limit: [█████░░░░] 83% left (resets 12:30 on 5 Jan) │', '╰──────────╯'].join('\n');

test('a /status box right above the input box counts, after the status line, and an older one does not', () => {
  const quota = [{ window: '5-hour', text: '57% left · resets 16:58' }, { window: 'Weekly', text: '83% left · resets 12:30 on 5 Jan' }];
  assert.deepEqual(agentMeta(codex(PANEL, '~/project')), { model: 'gpt-6-codex', context: '91% left', quota });
  const both = agentMeta(codex(PANEL, 'GPT-6.3 Demo · weekly 80% left'));
  assert.deepEqual([both.model, both.quota.find((q) => q.window === 'Weekly').text], ['GPT-6.3 Demo', '80% left']);
  assert.deepEqual(agentMeta(codex(`${PANEL}\n\n› Go on\n• Done with it.`, '~/project')).quota, undefined);
  assert.deepEqual(agentMeta(codex('• An example:\n' + PANEL.split('\n').slice(2).map((l) => `  ${l}`).join('\n'), '~/project')).quota, undefined);
  assert.equal(splitPanel(codex(`• I fixed it.\n\n${PANEL}`)).rest.includes('limit'), false);
});

test('prose, prompts, branches, paths, times and tokens are not a model or a quota', () => {
  const said = '⏺ The example says "Sonnet 5.6 | weekly 12% left".';
  assert.deepEqual(agentMeta(claude(said, '~/project')), {});
  assert.deepEqual(agentMeta('❯ use Opus 5.6 | weekly 9% left'), {});
  for (const status of ['⎇ weekly-50%-left', '~/weekly 50% left/x', '3m 20s · 45.2k tokens', 'weekly 250% left']) assert.equal(agentMeta(codex('', status)).quota, undefined, status);
  assert.equal(isStatusLine('Tests passed, coverage is 80%.'), false);
  for (const s of ['Opus 5.6 low │ 24% ctx', '84% left', '91% context left', 'Context 2% used', 'GPT-6 · Context 50% used · ~/dashboard · weekly 80% left', '▓▓▓░░░ 75% ctx │ ~/project']) assert.equal(isStatusLine(s), true, s);
  for (const s of ['The weekly quota has 40% left, so I stopped.', 'weekly 40% left, so I kept the small model.', '⏺ Weekly 40% left · I stopped there.', 'Opus 5.6']) assert.equal(isStatusLine(s), false, s);

});

const TURN = [
  '⏺ I added the parser and all 14 tests passed.',
  '⏺ Bash(npm test)',
  '⎿ Added 99 fake things because reasons',
  '⏺ I kept the old format because existing files must stay readable. The upload path is not tested.',
  "⏺ Next I'll update the docs.",
];

test('a report quotes results, decisions with their reasons, what is open and next', () => {
  const units = evidenceOf(TURN);
  assert.equal(units.length, 4);
  const report = compose(pickByRules(units));
  assert.deepEqual(report, {
    done: ['I added the parser and all 14 tests passed.'],
    decisions: ['I kept the old format because existing files must stay readable.'],
    open: ['The upload path is not tested.'],
    next: ["Next I'll update the docs."],
  });
  assert.deepEqual(compose(pickByRules(units), units[0]).done, undefined, 'not said twice');
});

test('a plan, a denial and a question are not done work', () => {
  assert.deepEqual(kindsOf('I will add the parser tomorrow.').includes('done'), false);
  assert.deepEqual(kindsOf('The tests have not passed.'), ['open']);
  assert.deepEqual(kindsOf('Should I have added the parser?'), []);
  assert.deepEqual(kindsOf('All checks passed with 0 failures.'), ['done']);
  for (const s of ['The branch is ready if the tests pass.', 'Retries continue on a quiet tab until one succeeds, while an invalid model or port stops retries.', 'It scores status labels, not whether each generated sentence is true.', 'I changed nothing.']) assert.deepEqual(kindsOf(s), [], s);
  for (const s of ['I did not publish the export.', "The new build hasn't been deployed.", 'The branch was not pushed.', "I didn't run the browser tests.", '2 tests failed.', 'The upload still fails on Linux.']) assert.deepEqual(kindsOf(s), ['open'], s);
  assert.deepEqual(kindsOf('I fixed the crash that came if the file was empty.'), ['done']);
  assert.deepEqual(evidenceOf(['• Running the build (3m 30s • esc to interrupt)']), []);
});

test('stored and remote reports are bounded and only have known fields', () => {
  const r = cleanReport({ agent: 'Codex', evil: '<img>', done: ['a\x1b[31m b\x07', 7, 'x'.repeat(900), 'more'], quota: [{ window: 'Weekly', text: '1% left', extra: 1 }, null], next: 'no list' });
  assert.deepEqual(Object.keys(r).sort(), ['agent', 'done', 'quota']);
  assert.deepEqual(r.quota, [{ window: 'Weekly', text: '1% left' }]);
  assert.ok(r.done.every((s) => s.length <= 240 && !/[\x00-\x1f]/.test(s)));
  for (const bad of [null, 'x', [], {}, { done: 'x' }]) assert.equal(cleanReport(bad), null);
});

test('the page labels the agent apart from what summarized it, and hides old usage', () => {
  const report = { agent: 'Codex', model: 'GPT-6.3 Demo', quota: [{ window: 'Weekly', text: '83% left' }], done: ['Added it.'] };
  const lines = reportLines({ state: 'idle', report });
  assert.deepEqual(lines, [['Done', ['Added it.']], ['Agent', ['Codex']], ['Agent’s model', ['GPT-6.3 Demo']], ['Quota', ['Weekly 83% left']]]);
  assert.deepEqual(reportLines({ state: 'idle' }), []);
  assert.equal(sourceText('gemma3:4b'), 'summarized by gemma3:4b');
});

async function stub(t, choose) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'small:latest' }] }));
    calls.push(JSON.parse(data));
    res.end(JSON.stringify({ done: true, message: { content: JSON.stringify(choose) } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => (server.closeAllConnections(), server.close()));
  return { port: server.address().port, calls };
}

test('a model chooses among numbered lines and cannot add to them', async (t) => {
  const units = ['I added one.', 'I will add two.', 'I fixed three.'];
  const { port } = await stub(t, { now: 3, done: [1, 2, 3], decisions: [1, 99] });
  const { now, picked } = await chooseEvidence({ units, state: 'working' }, { model: 'small', port, signal: new AbortController().signal });
  assert.equal(now, 'I fixed three.');
  assert.deepEqual(picked.done, ['I added one.', 'I fixed three.'], 'a plan is refused as done');
  assert.equal(picked.decisions, undefined);
});

test('a count of tests is kept, whatever else is chosen or however long its sentence is', async (t) => {
  const edits = ['I added the parser.', 'I updated the docs.', 'I renamed the store.'];
  const units = ['All 17 tests passed.', ...edits];
  assert.deepEqual(pickByRules(units).done, ['All 17 tests passed.', 'I updated the docs.']);
  const { port } = await stub(t, { now: 4, done: [2, 3], decisions: [] });
  const { picked } = await chooseEvidence({ units, state: 'working' }, { model: 'small', port, signal: new AbortController().signal });
  assert.deepEqual(picked.done, ['All 17 tests passed.', 'I added the parser.']);
  const packed = `I updated ${Array.from({ length: 40 }, (_, i) => `file${i}.js`).join(', ')}, and all 17 tests passed.`;
  const [line] = compose(pickByRules(evidenceOf([`• ${packed}`]))).done;
  assert.ok(line.length <= 240 && line.endsWith('… 17 tests passed'), line);
});

test('a change of quota or model alone updates the report without a new inference', async (t) => {
  const { port, calls } = await stub(t, { now: 1, done: [], decisions: [] });
  let now = 0;
  const updates = [];
  const watcher = createPaneWatcher({ model: 'small', port, now: () => now, onUpdate: (key, u) => updates.push(u) });
  t.after(() => watcher.close());
  const body = ['❯ Add it', '⏺ I added one thing.', '⏺ I fixed another thing.', '⏺ I removed a third thing.', '✻ Pondering… (3s)'].join('\n');
  let text = claude(body);
  const tab = { key: 'one', command: 'claude', readRecent: async () => ({ events: [] }), capture: async () => ({ command: 'claude', text }) };
  watcher.sync([tab]);
  for (let i = 0; i < 400 && updates.at(-1)?.model !== 'small'; i++) await delay(5);
  assert.equal(updates.at(-1).model, 'small');
  const [asked, summary] = [calls.length, updates.at(-1).summary];
  now += 60_000;
  text = claude(body.replace('3s', '63s'), 'Sonnet 5.6 │ 80% ctx │ wk 37% ↻Sun 08:00');
  watcher.activity('one', { events: [] });
  await setImmediate();
  await delay(50);
  const last = updates.at(-1);
  assert.deepEqual([last.report.model, last.report.quota[0].text, last.summary], ['Sonnet 5.6', '37% · resets Sun 08:00', summary]);
  assert.equal(calls.length, asked);
});

test('progress on the screen is not replaced by older work that the model chose', async (t) => {
  const { port } = await stub(t, { now: 1, done: [], decisions: [] });
  const updates = [];
  const watcher = createPaneWatcher({ model: 'small', port, onUpdate: (key, u) => updates.push(u) });
  t.after(() => watcher.close());
  const text = claude('❯ Add it\n⏺ I added one thing.\n⏺ Migrated 45 of 120 files so far.\n✻ Pondering… (3s)');
  watcher.sync([{ key: 'one', command: 'claude', readRecent: async () => ({ events: [] }), capture: async () => ({ command: 'claude', text }) }]);
  for (let i = 0; i < 400 && updates.at(-1)?.model !== 'small'; i++) await delay(5);
  assert.deepEqual([updates.at(-1).model, updates.at(-1).summary], ['small', 'Migrated 45 of 120 files so far.']);
});

test('a long sentence is cut after a clause', () => {
  const s = 'It fixes the tabs that were shown wrong after a restart; ' + 'more words follow here '.repeat(3) + 'and the end.';
  assert.equal(concise(s, 100), 'It fixes the tabs that were shown wrong after a restart…');
  assert.equal(concise('The report covers old retries, false Done labels, JSON parse failures and the rest of it', 75), 'The report covers old retries, false Done labels…');
});

// Two wordings of one thing, over and over, as they were once cut: at 240, also
// within a word.
const A = 'Added searchable, printable seed lists to the garden planner, including sowing dates, harvests, and bed maps. The calendar shows four empty weeks in early spring, with the herb beds unchanged and a new compost schedule. The notes confirm wa';
const B = 'Added searchable, printable seed lists to the garden planner, including sowing dates by region, saved bed maps, and a printable calendar page. Checks passed, and the rainfall guesses are low. The notes confirm the frost dates and the greenh';
const SHORT = 'Added searchable, printable seed lists to the garden planner, including sowing dates';
const row = (at, summary, state = 'done', more = {}) => ({ at, summary, state, model: 'gemma', ...more });

test('a repeated history becomes one row with its variants', () => {
  assert.deepEqual([A.length, B.length], [240, 240]);
  const seq = [A, B, A, B, SHORT, A, B, A, B, A, B, A].map((s, i) => row(i + 1, s));
  const list = groupHistory([row(0, 'The build failed with 2 errors.', 'error'), ...seq]);
  assert.equal(list.length, 2);
  assert.equal(list[0].count, 12);
  assert.equal(list[0].at, 12);
  assert.equal(list[0].variants.length, 2);
  assert.ok(list[0].summary.endsWith('…') && !/ wa…$/.test(list[0].summary), list[0].summary);
  assert.equal(list[1].state, 'error');
  assert.equal(groupHistory(seq, { state: 'idle', summary: A }).length, 0, 'the current report is not listed again');
});

test('other counts, failures, questions and tasks stay separate', () => {
  const start = 'The parser suite was run on this branch again and ';
  for (const [a, b] of [[`${start}14 tests passed.`, `${start}15 tests passed.`], [`${start}it passed.`, `${start}it failed.`], [`${start}it is ready.`, `${start}it is not ready.`]]) {
    assert.equal(groupHistory([row(1, a), row(2, b)]).length, 2, b);
  }
  assert.equal(similar(row(1, 'Codex asks: Delete a?', 'waiting'), row(2, 'Codex asks: Delete b?', 'waiting')), false);
  assert.equal(similar(row(1, A, 'done', { rec: '0-1-1' }), row(2, A, 'done', { rec: '0-2-2' })), false, 'another shell');
  const [london, madrid] = ['London', 'Madrid'].map((c, i) => row(i + 1, `I updated the data import and added tests for ${c}.`, 'idle'));
  assert.deepEqual(groupHistory([london, madrid], madrid).map((g) => g.summary), [london.summary]);
  const fixed = (at, decisions) => row(at, 'Fixed the import.', 'idle', { report: { agent: 'Codex', ...(decisions ? { decisions } : {}) } });
  const [csv, json] = [fixed(1, ['I kept CSV because of Excel.']), fixed(2, ['I chose JSON because the client requires it.'])];
  assert.deepEqual(groupHistory([csv, json], json).map((g) => g.report), [csv.report]);
  assert.equal(isRepeat([csv], json), false);
  // A decision that scrolled off stays, in one row, also when it is not on the screen now.
  const kept = groupHistory([csv, fixed(2)], fixed(2));
  assert.deepEqual(kept.map((g) => [g.count, g.report.decisions]), [[2, csv.report.decisions]]);
  assert.equal(groupHistory([csv], csv).length, 0);
  const [claude, codex] = ['Claude Code is active.', 'Codex is active.'];
  assert.deepEqual(groupHistory([claude, codex, claude].map((summary, i) => row(i + 1, summary, 'working'))).map((g) => [g.at, g.summary]), [[3, claude]]);
  // One that is seen again is listed by when that was, also in the same moment.
  const [one, two] = ['One job is running.', 'Two tests passed.'];
  for (const [ats, want] of [[[1, 2, 3], [3, 2]], [[1, 3, 3], [3, 3]]]) {
    const history = [one, two, one].map((summary, i) => row(ats[i], summary, 'working'));
    const before = structuredClone(history);
    assert.deepEqual(groupHistory(history).map((g) => [g.at, g.summary, g.count]), [[want[0], one, 2], [want[1], two, 1]]);
    assert.deepEqual(history, before);
  }
  assert.deepEqual(groupHistory([row(1, 'Fixed the login page.'), row(2, 'Codex is working on your request.', 'working'), row(3, 'Wrote the release notes.')]).map((g) => g.at), [3, 1]);
});

test('only a repeat of what was just written is not written again', () => {
  const recent = [row(1, 'Fixed the login page and its tests.'), row(2, A), row(3, B)];
  assert.equal(isRepeat(recent, row(4, A)), true);
  assert.equal(isRepeat(recent, row(4, 'Fixed the login page and its tests.')), false, 'something else came between');
  assert.equal(isRepeat(recent, row(4, A, 'working')), false);
});

test('a full time is local, to the second, and always as wide', () => {
  assert.equal(fullTime(new Date(2026, 0, 2, 3, 4, 5).getTime()), '2026-01-02 03:04:05');
});

test('text is cut at a word', () => {
  assert.equal(clip('short'), 'short');
  assert.equal(clip('one two three', 10), 'one two…');
  assert.equal(clip(`${'x'.repeat(239)}.`), `${'x'.repeat(239)}.`);
});
