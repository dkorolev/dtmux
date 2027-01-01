// Choosing from lists and pressing keys by instruction. The lists are those of
// Claude Code and Codex, made of invented sessions. No model or agent runs.
import './temp-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { isSessionPicker, pickerRows } from '../server/agent-exit.js';
import { asksSecret, forModel, fromModel, goesOn, keyName, keysAsked, planHere, planOf, validSteps } from '../server/key-plan.js';
import { runKeys } from '../server/key-run.js';
import { makeTabControl } from '../server/tab-control.js';
import { makeKeyboard, pressScript, runHere } from '../server/tab-input.js';
import { menuMark, readMenu } from '../server/tab-menu.js';

const screen = (name) => fs.readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), 'utf8').split('\n');
const agentIn = (name) => (name.startsWith('codex') ? 'Codex' : 'Claude Code');
const planned = (instruction, rows, agent = 'Claude Code') => planHere(instruction, { rows, menu: readMenu(rows, agent) });
const presses = (made) => made?.plan?.steps.map((s) => (s.text ? `"${s.text}"` : `${s.key}${s.count > 1 ? s.count : ''}`)).join(' ');
const PERMIT = (command = 'rm notes.txt') => ['⏺ I will clean up.', '────────', ' Bash command', `   ${command}`, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, and don’t ask again', '   3. No, and tell Claude what to do differently (esc)', '', ' Esc to cancel · Tab to amend'];

test('the lists of sessions of both agents are read at every width, and are hidden from models', () => {
  for (const [name, at, first, labels] of [
    ['claude-sessions-122', 1, 1, ['Sunrise notebook', 'Melody tests', 'River report', 'Museum archive']],
    ['claude-sessions-53', 1, 1, ['Sunrise notebook', 'Melody tests']],
    ['claude-sessions-53-bottom', 1, 3, ['River report', 'Museum archive']],
    ...['122', '66', 'comfortable'].map((w) => [`codex-sessions-${w}`, 1, 1, ['Winter inventory', 'Spring forecast', 'Summer preview', 'Autumn release']]),
  ]) {
    const rows = screen(name);
    const menu = readMenu(rows, agentIn(name));
    assert.deepEqual([menu.kind, menu.at, menu.first, menu.total, menu.items.map((i) => i.label)], ['session', at, first, 4, labels], name);
    assert.ok(isSessionPicker(rows, agentIn(name)));
    assert.ok(!isSessionPicker(rows, agentIn(name) === 'Codex' ? 'Claude Code' : 'Codex'));
    const hidden = pickerRows(rows);
    assert.deepEqual(rows.filter((row, i) => /\p{L}/u.test(row) && !hidden.has(i)), [], name);
    const { content } = forModel({ instruction: 'the one from yesterday', program: 'x', rows, menu });
    assert.doesNotMatch(content, new RegExp(labels.join('|')));
    assert.match(content, /1\. \[title kept on this computer\], \d+/);
    // Time and size go on in the same list. Another order is another list.
    const later = rows.map((row) => row.replace(/\b19 minutes/, '20 minutes').replace(/59m/, '1h').replace('1.2KB', '9.9MB'));
    assert.equal(menuMark(readMenu(later, agentIn(name))), menuMark(menu));
  }
});

test('plain words choose an item, and what is not plain is asked or left to a model', () => {
  const wide = screen('claude-sessions-122');
  for (const [said, keys, title] of [
    ['choose the latest terminal', 'up enter', 'Sunrise notebook'], ['I want to switch to the most recent session', 'up enter', 'Sunrise notebook'],
    ['Switch to River report', 'down enter', 'River report'], ['please take me to the oldest one', 'down2 enter', 'Museum archive'],
    ['the second one', 'enter', 'Melody tests'], ['Press Down, Down, Enter', 'down2 enter', 'Museum archive'], ['press down, up, enter', 'enter', 'Melody tests'],
    ['highlight the first', 'up', 'Sunrise notebook'], ['open River report but don’t press Enter yet', 'down', 'River report'], ['select the third session without opening it', 'down', 'River report'],
  ]) {
    const made = planned(said, wide);
    assert.equal(presses(made), keys, said);
    assert.ok(made.plan.title.includes(title), said);
  }
  for (const said of ['press down 9 times and enter', 'open payroll', 'choose the 9th']) assert.ok(planned(said, wide).ask, said);
  for (const said of ['the one from yesterday', 'delete the first one', 'the latest or the second', 'what is this', 'start a new session', 'fix the bug']) assert.equal(planned(said, wide), null, said);
  // Two with the same word: which one?
  assert.match(planned('open the report', wide.map((row) => row.replace('Museum archive', 'Museum report'))).ask, /^Which one: “River report” \(1 day ago\), “Museum report”/);
  // What is out of view is gone to first, and chosen after another look.
  const low = screen('claude-sessions-53-bottom');
  assert.deepEqual([presses(planned('the latest', low)), planned('the latest', low).plan.again], ['up3', true]);
  assert.deepEqual([presses(planned('open melody', low)), planned('open melody', low).plan.again], ['"melody"', true]);
  assert.equal(presses(planned('choose the latest', screen('codex-sessions-66'), 'Codex')), 'up enter');
  // Other lists.
  assert.equal(presses(planned('yes', PERMIT())), 'enter');
  assert.equal(presses(planned('choose no', PERMIT())), 'down2 enter');
  assert.equal(planned('yes', PERMIT()).plan.question, 'Do you want to proceed?');
  assert.notEqual(menuMark(readMenu(PERMIT(), 'Claude Code')), menuMark(readMenu(PERMIT('rm -rf work'), 'Claude Code')), 'the same answers to another question');
  // What somebody types to an agent can look like a list.
  assert.equal(readMenu(['────────', '❯ 1. first', '  2. second', '────────', '  status'], 'Claude Code'), null);
});

test('keys are a fixed vocabulary, and a model cannot leave it, type its own words or end things', () => {
  assert.deepEqual(['Ctrl-C', '^c', '⌃a', 'Return', 'Arrow Down', 'Page Up', 'F5', 'y', 'shift-tab'].map(keyName), ['ctrl+c', 'ctrl+c', 'ctrl+a', 'enter', 'down', 'pageup', 'f5', 'y', 'shift+tab']);
  for (const bad of ['', 'M-x', 'Enter; kill-server', '-t', 'C-b d', 'f13', '\n', 'é']) assert.equal(keyName(bad), null, bad);
  for (const bad of [[], [{ key: 'down', count: 61 }], [{ key: 'down', count: 0 }], [{ key: 'down', count: 1.5 }], [{ text: 'a\nb' }], [{ text: 'a\x1b[A' }], Array(13).fill({ key: 'up' })]) assert.equal(validSteps(bad), null);
  assert.deepEqual(keysAsked('press down twice, then hit enter'), { steps: [{ key: 'down', count: 2 }, { key: 'enter', count: 1 }], pressed: true });
  assert.deepEqual(keysAsked('type "a, b" and press enter').steps, [{ text: 'a, b' }, { key: 'enter', count: 1 }]);
  for (const text of ['press and hold', 'fix the enter key', 'go down the list of files']) assert.equal(keysAsked(text), null, text);
  const rows = ['server is running on 3000', ''];
  const said = (instruction, answer, more = {}) => fromModel({ item: 0, confirm: 'none', steps: [], label: '', clarification: '', ...answer }, { instruction, rows, menu: null, ...more });
  assert.equal(presses(said('stop the server', { steps: [{ key: 'ctrl+c', count: 1, text: '' }] })), 'ctrl+c');
  for (const [instruction, steps] of [['run the tests', [{ key: 'ctrl+c', count: 1 }]], ['go on', [{ key: 'text', text: 'rm -rf /', count: 1 }]], ['go on', [{ key: 'M-x', count: 1 }]], ['go on', []]])
    assert.ok(said(instruction, { steps }).ask);
  assert.equal(said('it', { clarification: 'Which\none?' }).ask, 'Which one?');
  // "Just highlight it" holds, whatever the model answers.
  const list = { rows: PERMIT(), menu: readMenu(PERMIT(), 'Claude Code') };
  const hold = 'Find the option to keep my changes, and just highlight it.';
  assert.equal(presses(said(hold, { item: 3, confirm: 'enter' }, list)), 'down2');
  assert.equal(presses(said(hold, { steps: [{ key: 'down', count: 2 }, { key: 'enter', count: 1 }] }, list)), 'down2');
  assert.equal(presses(said('Find the option to keep my changes', { item: 3, confirm: 'enter' }, list)), 'down2 enter');
  assert.equal(planOf([{ key: 'nope' }], rows, null).ask.startsWith('Keys are '), true);
});

test('fields for passwords and codes are known', () => {
  const at = (rows, y = rows.length - 1) => asksSecret({ rows, y: String(y) });
  for (const rows of [['$ sudo ls', '[sudo] password for me:'], ['Enter your API key:', '> ****'], ['Paste code here if prompted >'], ['Verification code: '], ['│ Passphrase: │']]) assert.ok(at(rows), rows.join());
  for (const rows of [['$ cat password.txt'], ['password: ok', 'done', '$'], ['❯ 1. Reset the password', '  2. Go back']]) assert.ok(!at(rows), rows.join());
});

// A list in memory: `react(key, state)` may change what a key does.
function desk({ rows: titles = ['Alpha', 'Beta', 'Gamma'], at = 0, react = () => {} } = {}) {
  const state = { titles, at, open: true, keys: [], id: 'same', extra: '', stale: 0, secret: false };
  const draw = () => (state.secret ? ['Password:'] : state.open ? ['Pick one', ...state.titles.map((t, i) => `${i === state.at ? '❯' : ' '} ${i + 1}. ${t}`), state.extra, '↑/↓ to move · Enter to select'] : ['Done', state.extra]);
  let clock = 0;
  const keyboard = {
    async look() { const rows = draw(); return { identity: state.id, x: '0', y: String(rows.length - 1), rows, ink: rows.join() }; },
    async press(pane, seen, { key, char, text }, { exact } = {}) {
      if (state.stale-- > 0 || (exact && seen.rows.join() !== draw().join())) return 'stale';
      state.keys.push(key ?? char ?? text);
      if (react(key, state)) return state.said ?? 'sent';
      if (key === 'Down') state.at = (state.at + 1) % state.titles.length;
      if (key === 'Up') state.at = (state.at + state.titles.length - 1) % state.titles.length;
      if (key === 'Enter') state.open = false;
      return 'sent';
    },
  };
  const check = ({ identity }, last) => { if (!last && identity !== 'same') throw new Error('Another program is there now.'); };
  const run = (instruction) => {
    const { plan } = planHere(instruction, { rows: draw(), menu: readMenu(draw(), 'Codex') });
    return { plan, go: () => runKeys(plan, { keyboard, pane: '%1', agent: 'Codex', check, wait: async (ms) => { clock += ms; }, now: () => clock }) };
  };
  return { state, run };
}

test('each key is followed on the screen, and Enter goes in once, on the item that was approved', async () => {
  const d = desk();
  const done = await d.run('choose gamma').go();
  assert.deepEqual([d.state.keys, done.outcome, done.closed], [['Down', 'Down', 'Enter'], 'changed', true]);
  // A screen that changed just before a key is looked at again.
  const s = desk();
  s.state.stale = 3;
  await s.run('choose beta').go();
  assert.deepEqual(s.state.keys, ['Down', 'Enter']);
  // Enter did nothing: that is what is said.
  const n = desk({ react: (key) => key === 'Enter' });
  assert.deepEqual((await n.run('choose the first').go()).outcome, 'same');
  assert.deepEqual(n.state.keys, ['Enter']);
});

test('nothing is chosen when anything is not as it was approved', async () => {
  for (const [what, change, react, keys, pressed] of [
    ['another order', (s) => s.titles.reverse(), null, [], 'no'],
    ['another highlight', (s) => (s.at = 1), null, [], 'no'],
    ['closed', (s) => (s.open = false), null, [], 'no'],
    ['another program', (s) => (s.id = 'other'), null, [], 'no'],
    ['a password', (s) => (s.secret = true), null, [], 'no'],
    ['always changing', (s) => (s.stale = 99), null, [], 'no'],
    ['frozen', null, (key) => key === 'Down', ['Down'], 'yes'],
    ['two rows at once', null, (key, s) => key === 'Down' && (s.at = 2), ['Down'], 'yes'],
    ['a new one on the way', null, (key, s) => key === 'Down' && s.titles.unshift('New'), ['Down'], 'yes'],
    ['closed on the way', null, (key, s) => key === 'Down' && !(s.open = false), ['Down'], 'yes'],
    ['not known', null, (key, s) => (s.said = 'unknown'), ['Down'], 'unknown'],
  ]) {
    const d = desk({ react: react ?? undefined });
    const { go } = d.run('choose beta');
    change?.(d.state);
    await assert.rejects(go, (err) => err.pressed === pressed && err.message.length > 10, what);
    assert.deepEqual(d.state.keys, keys, what);
  }
  // Keys that were named: not past a password, a frozen screen or a new question.
  for (const [what, react, keys] of [
    ['a password', (key, s) => (s.secret = true), ['Tab']],
    ['a frozen screen', () => true, ['Tab']],
    ['a new list', (key, s) => (s.open = true), ['Tab']],
  ]) {
    const d = desk({ react });
    d.state.open = false;
    await assert.rejects(d.run('press tab, then enter').go, (err) => err.pressed === 'yes', what);
    assert.deepEqual(d.state.keys, keys, what);
  }
});

test('a real list in tmux: the approved session is opened, once, and nothing else ever is', { skip: spawnSync('tmux', ['-V']).status !== 0 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmux-keys-'));
  const socket = path.join(dir, 'tmux');
  const tmuxNow = (...args) => execFileSync('tmux', ['-u', '-S', socket, ...args], { encoding: 'utf8' }).trimEnd();
  const picker = new URL('./fake-picker.js', import.meta.url).pathname;
  // Its program is known by its name there.
  fs.symlinkSync(picker, path.join(dir, 'claude'));
  try {
    tmuxNow('-f', '/dev/null', 'new-session', '-d', '-x', '120', '-y', '30', '-c', dir, '/bin/sh', '-i');
    const one = async (mode, act) => {
      const [w, pane] = tmuxNow('new-window', '-P', '-F', '#{window_id} #{pane_id}', '-c', dir, '-e', `MODE=${mode}`, '/bin/sh', '-i').split(' ');
      tmuxNow('send-keys', '-t', pane, `'${process.execPath}' claude`, 'Enter');
      const shown = () => tmuxNow('capture-pane', '-p', '-t', pane);
      const until = async (re) => {
        for (let i = 0; i < 200 && !re.test(shown()); i++) await delay(25);
        assert.match(shown(), re);
      };
      await until(/esc to close/);
      const tmux = {
        async command(line) { return execFileSync('tmux', ['-u', '-S', socket, 'source-file', '-'], { input: line + '\n', encoding: 'utf8' }).split('\n').filter(Boolean); },
        run(line, cb) { this.command(line).then((lines) => cb(null, lines), cb); },
      };
      const tab = { id: w, uid: 'u', active: true, tracked: true };
      const replies = [];
      const view = { windows: [tab], panes: [{ id: pane, window: w }] };
      const format = '#{window_id}|#{pane_pid}|#{pane_current_command}|#{bracket_paste_flag}|#{window_active}|#{window_panes}|#{pane_dead}|#{pane_in_mode}||';
      const control = makeTabControl({
        tmux, view: () => view, send: (m) => replies.push(m), askLocal: () => assert.fail('no model'),
        keyboard: makeKeyboard({ format, tmux: ['tmux', '-u', '-S', socket] }),
      });
      const ask = async (instruction, id = 1) => (await control.handle({ action: 'preview', id, w, uid: 'u', instruction }), replies.at(-1));
      const press = async (ticket, id = 1) => (await control.handle({ action: 'press', id, ticket }), replies.at(-1));
      try {
        await act({ ask, press, shown, until, tab, view, control, pane });
      } finally {
        tmuxNow('kill-window', '-t', w);
      }
    };
    await one('', async ({ ask, press, shown, until }) => {
      const got = await ask('choose the latest terminal');
      assert.deepEqual([got.plan.title, got.plan.keys, got.input], ['Open “Sunrise notebook”', ['↑', 'Enter'], undefined]);
      assert.match(shown(), /❯ Melody tests/, 'nothing is pressed by a preview');
      const [done] = await Promise.all([press(got.ticket), press(got.ticket)]);
      assert.deepEqual([done.ran, done.outcome, done.closed], [true, 'changed', true]);
      await until(/^OPENED Sunrise notebook$/);
      assert.match((await press(got.ticket)).error, /Preview this request again/);
      assert.match(shown(), /^OPENED Sunrise notebook$/, 'no key after it');
    });
    // One after the other: only one window of a session is in front.
    for (const next of [
      ['frozen', async ({ ask, press, shown }) => {
        const said = await press((await ask('open River report')).ticket);
        assert.deepEqual([said.pressed, /did not move/.test(said.error)], ['yes', true]);
        assert.match(shown(), /❯ Melody tests/);
      }],
      ['moves', async ({ ask, press, shown }) => {
        assert.equal((await press((await ask('open River report')).ticket)).pressed, 'yes');
        assert.doesNotMatch(shown(), /OPENED/);
      }],
      ['', async ({ ask, press, shown, tab, view, control, pane }) => {
        // Somebody moved the highlight, and then the tab is not in front.
        const { ticket } = await ask('open River report');
        tmuxNow('send-keys', '-t', pane, 'Down');
        await delay(100);
        assert.equal((await press(ticket)).pressed, 'no');
        const { ticket: next } = await ask('open the latest', 2);
        tab.active = false;
        assert.equal((await press(next, 2)).pressed, 'no');
        tab.active = true;
        const { ticket: third } = await ask('open the latest', 3);
        view.panes.push({ id: '%99', window: tab.id });
        assert.equal((await press(third, 3)).pressed, 'no');
        view.panes.pop();
        for (const change of [{ tracked: false }, { remote: {} }, { watch: {} }]) {
          Object.assign(tab, change);
          assert.ok((await ask('open the latest', 4)).error);
          Object.assign(tab, { tracked: true, remote: undefined, watch: undefined });
        }
        const { ticket: fourth } = await ask('open the latest', 5);
        const running = press(fourth, 5);
        control.close();
        await running;
        assert.doesNotMatch(shown(), /OPENED/);
      }],
    ]) await one(...next);
    // Text is typed as it is, and is in no argument of a process.
    const pane = tmuxNow('new-window', '-P', '-F', '#{pane_id}', 'cat');
    const keyboard = makeKeyboard({ format: '#{pane_pid}', tmux: ['tmux', '-u', '-S', socket], run: (script, options) => (assert.ok(!script.includes('HOME')), runHere(script, options)) });
    const text = `#{pane_id} $HOME ; "a" 'b' \\ ~ \`id\` %s é`;
    await delay(100);
    assert.equal(await keyboard.press(pane, await keyboard.look(pane), { text }), 'sent');
    for (const char of ['"', '$', ';', '\\', "'"]) for (let i = 0, said = ''; said !== 'sent'; i++) { assert.ok(i < 20); await delay(20); said = await keyboard.press(pane, await keyboard.look(pane), { char }); }
    for (let i = 0; i < 40 && !tmuxNow('capture-pane', '-p', '-t', pane).endsWith(`'`); i++) await delay(25);
    assert.equal(tmuxNow('capture-pane', '-p', '-t', pane), `${text}"$;\\'`);
    assert.throws(() => pressScript({ pane, guard: '1', key: 'Enter ; kill-server' }));
  } finally {
    spawnSync('tmux', ['-S', socket, 'kill-server']);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an answer is not taken for a part of another word, nor a number in a title for a place', () => {
  const ask = (...options) => ['⏺ Hi', '────────', ' Do you want to proceed?', ` ❯ 1. ${options[0]}`, ...options.slice(1).map((o, i) => `   ${i + 2}. ${o}`), '', ' Esc to cancel · Tab to amend'];
  // "notes" and "now" are not a "no". The model or the user has to say what is.
  for (const options of [['Yes, allow edits to notes.txt', 'Reject'], ['Yes, for now', 'Cancel'], ['Allow, there is no risk', 'Reject']])
    for (const said of ['no', 'answer no', 'say “no”']) assert.equal(planned(said, ask(...options))?.plan, undefined, `${said}: ${options}`);
  const node = ask('Yes', 'Yes, and don’t ask again for node', 'No, and tell Claude what to do');
  assert.deepEqual([presses(planned('answer no', node)), presses(planned('yes', node)), presses(planned('option 3', node)), presses(planned('option 3 no', node))], ['down2 enter', 'enter', 'down2 enter', 'down2 enter']);
  const list = ['  Resume session', '', '  ⌕ type to search', '', ...[3, 2, 1].flatMap((n, i) => [`${i ? '   ' : '  ❯'} Phase ${n} rollout`, `    ${i + 1} hours ago · main`, '']), '  space to preview · enter to resume · ctrl+a to show all projects · esc to close'];
  for (const [said, title] of [['open the phase 1 session', 'Phase 1 rollout'], ['open phase 2', 'Phase 2 rollout'], ['open the 1st', 'Phase 3 rollout'], ['open session 3', 'Phase 1 rollout']]) assert.equal(planned(said, list).plan.target.label, title, said);
  assert.equal(planned('open phase 7', list), null);
});

test('fields for tokens and codes are known, and Ctrl+M is Enter', () => {
  const field = (text) => asksSecret({ rows: [text], y: '0' });
  for (const text of ['Token:', 'GitHub token:', 'Enter code:', 'Enter the 6-digit code:', 'Enter the code sent to your phone:', 'Recovery key:', 'Password:']) assert.equal(field(text), true, text);
  for (const text of ['Username:', 'Exit code:', 'Enter the source code folder:', 'Continue? [y/N]', '$']) assert.equal(field(text), false, text);
  assert.deepEqual(['ctrl+m', '^M', 'ctrl-i'].map(keyName), ['enter', 'enter', 'tab']);
  const on = (...steps) => goesOn(steps.map((s) => (s.length > 12 ? { text: s } : { key: s, count: 1 })));
  assert.deepEqual([on('down', 'enter'), on('enter'), on('esc', 'esc'), on('enter', 'y'), on('ctrl+j', 'up'), goesOn([{ key: 'enter', count: 2 }]), goesOn([{ text: 'a' }, { key: 'enter', count: 1 }, { text: 'b' }])], [false, false, false, true, true, true, true]);
});
