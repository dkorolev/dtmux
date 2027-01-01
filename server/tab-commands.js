// `dtmux tabs` and `dtmux tab …`: the open tabs, from a terminal. They ask tmux, so
// no page is needed and none is taken over, and no window is selected. What is typed
// into a tab goes through mcp-control.js, with its limits.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { parseArgs } from 'node:util';
import { asksSecret } from './key-plan.js';
import { NotThere, describe, lastSummary, makeControl, plainTmux, textOf } from './mcp-control.js';
import { glance } from './pane-watcher.js';
import { agentOf, windowInfo } from './pane-info.js';
import { REMOTE_OPTION } from './remotes.js';
import { ID_OPTION } from './saved-windows.js';
import { readyPrompt } from './tab-control.js';
import { makeKeyboard } from './tab-input.js';
import { readMenu } from './tab-menu.js';
import { RECAP_LINES, RECAP_MODELS, recapSession, showRecap } from './session-recap.js';
import { modelProblem } from './watcher-ollama.js';
import { FINAL_MODEL, FinalError, finalKey, finalProblem, finalRecap } from './recap-final.js';
import { VIEWS, VIEW_FORMAT, parseView, viewCommand } from './tab-view.js';
import { TMUX_BIN, TMUX_SOCKET, tmuxArgs } from './tmux-control.js';
import { WATCH_FORMAT } from './tmux-watch.js';
import { TRACK_FORMAT } from './tracker.js';

export const TAB_USAGE = `usage: dtmux tabs [--json]
       dtmux tab status TARGET [--json]
       dtmux tab screen TARGET
       dtmux tab recap  TARGET [--final] [--json]
       dtmux tab view   TARGET [terminal | summary | split]
       dtmux tab ask    TARGET [--preview] "what should happen there"
       dtmux tab send   TARGET [--preview] "one exact line"

  TARGET  %pane, @window, a dtmux ID or the start of one (4 characters or more),
          the exact name of a tab, or . for the terminal this runs in
  tabs    list the open tabs; * is in front
  status  what each terminal of a tab is doing
  screen  the text of one terminal, with secrets masked
  recap   what happened in one terminal, as two local models tell it apart
          from each other. Its secrets are taken out first. With --final, a
          hosted model of OpenCode Go writes one recap from those two, and
          gets nothing else
  view    what a tracked tab shows in the browser, or change that; no tab
          comes to the front
  ask     work out what to type or press, show it, and do it after your yes.
          A local model can help
  send    paste one line at an empty prompt and press Enter, after your yes

  ask and send need a tracked tab on this computer with a single terminal.
  With --preview, or without a terminal to answer in, nothing is sent.
  Put -- before a text that begins with a dash.`;

const FIELDS = ['#{window_id}', '#{pane_id}', '#{session_name}', '#{window_active}', '#{pane_active}', `#{${ID_OPTION}}`, TRACK_FORMAT, VIEW_FORMAT, `#{?#{${REMOTE_OPTION}},1,}`, `#{?${WATCH_FORMAT},1,}`, '#{pane_dead}', '#{pane_current_command}', '#{window_name}'].join('\t');
const LOOK = '#{pane_dead}|#{pane_current_command}';
const CONFIRM_GUARD_MS = 250; // typed sooner, it was not meant for the question
const seen = (text) => String(text).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

const ask = (...args) => new Promise((resolve, reject) => execFile(TMUX_BIN, ['-u', ...tmuxArgs(...args)], { timeout: 5000 }, (err, out, stderr) => {
  if (!err) resolve(out.replace(/\n$/, ''));
  else reject(new NotThere(/no server running|error connecting/.test(stderr) ? 'dtmux has no terminals running.' : `tmux does not answer. ${seen(stderr.trim() || err.message)}`));
}));

export async function openTabs() {
  const tabs = new Map(); // a window can be in more than one session
  for (const line of (await ask('list-panes', '-a', '-F', FIELDS)).split('\n')) {
    const [window, pane, session, front, active, id, tracked, view, remote, watch, dead, command, ...name] = line.split('\t');
    if (!tabs.has(window)) tabs.set(window, { id: id || null, name: name.join('\t'), window, sessions: [], active: false, tracked: tracked === '1', view: (tracked === '1' && parseView(view)?.view) || 'terminal', kind: remote ? 'remote' : watch ? 'watch' : 'local', panes: [] });
    const tab = tabs.get(window);
    if (!tab.sessions.includes(session)) tab.sessions.push(session);
    tab.active ||= front === '1';
    if (!tab.panes.some((p) => p.id === pane)) tab.panes.push({ id: pane, active: active === '1', command, dead: dead === '1' });
  }
  return [...tabs.values()];
}

// The terminal that this runs in, if that is one of ours.
async function here(env) {
  const [socket, pid] = (env.TMUX ?? '').split(',');
  if (!/^%\d+$/.test(env.TMUX_PANE ?? '') || !socket) throw new NotThere('This does not run in a tab of dtmux, so name one.');
  const [ours, server] = (await ask('display-message', '-p', '#{socket_path}\t#{pid}')).split('\t');
  const real = (file) => { try { return fs.realpathSync(file); } catch { return file; } };
  if (pid !== server || real(socket) !== real(ours)) throw new NotThere(`This runs in another tmux than that of dtmux (${TMUX_SOCKET}), so name a tab.`);
  return env.TMUX_PANE;
}

// -> { tab, pane }, `pane` if one was named.
export async function resolve(target, tabs, env = process.env) {
  const name = target === '.' ? await here(env) : target;
  if (/^[%@]\d+$/.test(name)) {
    const pane = name.startsWith('%') ? name : null;
    const tab = tabs.find((t) => (pane ? t.panes.some((p) => p.id === pane) : t.window === name));
    if (!tab) throw new NotThere(`There is no ${pane ? 'terminal' : 'tab'} ${name}.`);
    return { tab, pane };
  }
  let found = tabs.filter((t) => t.id === name);
  if (!found.length) found = tabs.filter((t) => t.name === name || (name.length >= 4 && t.id?.startsWith(name)));
  if (!found.length) throw new NotThere(`No open tab is called ${JSON.stringify(seen(name))}, and no ID begins with that. "dtmux tabs" lists them.`);
  if (found.length > 1) throw new NotThere(`${JSON.stringify(seen(name))} can be ${found.map((t) => `${t.window} (${seen(t.name)})`).join(' or ')}. Name one by its @ number.`);
  return { tab: found[0], pane: null };
}

// One terminal now, whatever tab it is in. It is only looked at.
async function look(tab, id, info) {
  const frame = await makeKeyboard({ format: LOOK }).look(id);
  if (!frame) throw new NotThere(`The terminal ${id} is not there any more.`);
  const [dead, command] = [frame.identity[0], frame.identity.slice(2)];
  const { running } = info.find((p) => p.id === id) ?? {};
  const agent = running?.agent || agentOf(command);
  const { rows } = frame;
  const menu = readMenu(rows, agent);
  const { state, said, result, certain } = glance(agent ? agent.toLowerCase().split(' ')[0] : command, rows);
  const atPrompt = !menu && (await readyPrompt(plainTmux, { pane: id, x: frame.x, y: frame.y, command, running }));
  return { rows, dead: dead === '1', program: agent || command, agent, menu, secret: asksSecret(frame), atPrompt, state, said: said.at(-1) ?? '', result, certain };
}
const infoOf = (tab) => new Promise((done, fail) => windowInfo(plainTmux, tab.window, (err, list) => (err ? fail(new NotThere('The tab is not open any more.')) : done(list))));

export async function statusOf({ tab, pane }) {
  const info = await infoOf(tab);
  const panes = await Promise.all(tab.panes.filter((p) => !pane || p.id === pane).map(async (p) => {
    const plain = (state, spoken) => ({ ...p, program: p.command, is_agent: false, state, spoken });
    if (p.dead) return plain('ended', 'The program in this terminal has ended.');
    // What runs here is ssh. Its text is of another machine.
    if (tab.kind !== 'local') return plain(null, tab.kind === 'watch' ? 'It watches a session on another machine.' : 'It shows a terminal on another machine.');
    const now = await look(tab, p.id, info);
    return now.dead ? plain('ended', 'The program in this terminal has ended.') : { ...p, ...describe(now, '“dtmux tab screen” shows it.') };
  }));
  return { ...tab, panes, last_summary: tab.tracked && tab.id ? lastSummary(tab.id) : null };
}

const where = (tab) => [tab.window, tab.id ?? 'no ID yet', tab.kind === 'local' ? '' : tab.kind, tab.tracked ? `tracked, shows ${tab.view}` : 'not tracked', tab.active ? 'in front' : ''].filter(Boolean).join(' · ');

function table(tabs) {
  const rows = tabs.map((t) => [t.active ? '*' : ' ', t.window, t.panes.map((p) => p.id).join(','), t.id ?? '-', t.tracked ? t.view : '-', seen(t.name) + (t.kind === 'local' ? '' : ` (${t.kind})`)]);
  rows.unshift(['', 'TAB', 'TERMINALS', 'ID', 'TRACKED VIEW', 'NAME']);
  const wide = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(wide[i]))).join('  ')).join('\n');
}

async function changeView({ tab }, view, print) {
  if (view !== undefined && !VIEWS.includes(view)) throw new NotThere(`A tab shows ${VIEWS.join(', ')}, and not ${JSON.stringify(seen(view))}.`);
  if (!tab.tracked || !tab.id) throw new NotThere('Only a tracked tab has a summary or a split view. This one shows its terminal.');
  if (view === undefined) return print(tab.view);
  await plainTmux.command(viewCommand({ w: tab.window, uid: tab.id, view })).catch(() => {});
  const now = (await openTabs()).find((t) => t.window === tab.window);
  if (now?.id !== tab.id || !now.tracked || now.view !== view) throw new NotThere('The tab changed, so its view may not be what you asked for. Look again.');
  print(`${seen(tab.name)} (${tab.window}) shows ${view === 'terminal' ? 'its terminal' : view === 'split' ? 'a split view' : 'its summary'}.`);
}

// Reads the keyboard from the start, so that what is typed while a preview is
// made is not taken for the answer to it.
function keyboardOf(input, output, onStop) {
  let question = null; // { line, since, answer }
  let asked = false;
  const answer = (yes) => {
    const mine = question;
    question = null;
    if (mine) output.write('\n');
    mine?.answer(yes);
  };
  const onEnd = () => (question ? answer(false) : onStop());
  const onData = (text) => {
    for (const c of text) {
      // Ctrl+D ends it for as long as nothing was agreed to.
      if (c === '\x03' || (c === '\x04' && !asked)) onStop();
      else if (question && c === '\x04') answer(false);
      else if (!question || Date.now() - question.since < CONFIRM_GUARD_MS) continue;
      else if (c === '\r' || c === '\n') answer(/^y(?:es)?$/i.test(question.line.trim()));
      else if (c === '\x7f' || c === '\b') {
        if (question.line) output.write('\b \b');
        question.line = question.line.slice(0, -1);
      } else {
        question.line += c;
        if (/[\x20-\x7e]/.test(c)) output.write(c);
      }
    }
  };
  input.setRawMode(true);
  input.setEncoding('utf8').on('data', onData).on('end', onEnd);
  return {
    confirm: (text) => new Promise((done) => {
      output.write(text);
      asked = true;
      question = { line: '', since: Date.now(), answer: done };
    }),
    cancel: () => question && answer(false),
    close() {
      input.off('data', onData).off('end', onEnd).setRawMode(false);
      input.pause();
    },
  };
}

// Why nothing can be typed into the tab as it was when it was named, or ''. What it
// becomes right after does not count: that is not what was named.
export const notForInput = (tab) => !tab.tracked || !tab.id ? 'This needs a tracked tab. Into another one you can type yourself, or with tmux.'
  : tab.kind !== 'local' ? 'Only a tab on this computer can be typed into.'
  : tab.panes.length !== 1 ? 'The tab is split into several terminals. This needs a single one.'
  : '';

async function act({ tab }, action, { preview, input, output, print }) {
  const problem = notForInput(tab);
  if (problem) throw new NotThere(`${problem} Nothing was typed or pressed.`);
  const interactive = Boolean(!preview && input.isTTY && output.isTTY);
  // On a terminal of one's own the line is shown as it is.
  const control = makeControl(tab.id, { exact: Boolean(output.isTTY), only: { w: tab.window, pane: tab.panes[0].id } });
  let stopped = false;
  let keyboard = null;
  const stop = () => {
    stopped = true;
    control.stop(true);
    keyboard?.cancel(); // a question that is open has its answer
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const name of signals) process.on(name, stop);
  keyboard = interactive ? keyboardOf(input, output, stop) : null;
  const cancelled = () => (print('Cancelled. Nothing was typed or pressed.'), 1);
  try {
    let made;
    try {
      made = await (action.instruction === undefined ? control.tools.preview_input({ text: action.text }) : control.tools.preview_instruction(action));
    } catch (err) {
      if (stopped) return cancelled();
      throw err;
    }
    if (stopped) return cancelled();
    if (made.question) throw new NotThere(`${made.question} Nothing was typed or pressed.`);
    const { action: does } = made;
    print([
      ['Tab', `${seen(tab.name)} (${tab.window}, ${tab.panes[0].id}, ${tab.id})`],
      ['Program', seen(does.program)],
      ...(does.type === 'press_keys' ? [['Asks', does.on_screen_question], ['Does', does.does], ['Keys', does.keys.join(', ')]] : [['Types', does.text], ['Then', 'Enter']]),
      ['Details', does.details],
      ['Planned by', made.planned_by],
      ['Note', does.masked ? 'A part that looks like a secret or an ID is masked here.' : ''],
    ].filter(([, text]) => text).map(([name, text]) => `${name.padEnd(11)}${seen(text)}`).join('\n'));
    if (!keyboard) {
      print('This is only a preview. Nothing was typed or pressed.');
      return 0;
    }
    if (!(await keyboard.confirm(does.type === 'press_keys' ? 'Press these keys? [y/N] ' : 'Paste this and press Enter? [y/N] ')) || stopped) return cancelled();
    const done = await control.tools.execute_action({ ticket: made.ticket });
    print(seen(done.evidence));
    if (!stopped && done.status?.spoken) print(seen(done.status.spoken));
    return ['submitted', 'screen_changed'].includes(done.outcome) ? 0 : 1;
  } finally {
    keyboard?.close();
    control.stop(true);
    for (const name of signals) process.off(name, stop);
  }
}

class BadUse extends Error {}

// DTMUX_RECAP_MODELS: other local models than the two that are used by default.
const recapModels = (env) => env.DTMUX_RECAP_MODELS?.split(',').map((m) => m.trim()).filter(Boolean).slice(0, 4) ?? RECAP_MODELS;

// -> the exit code: 0 done, 1 not done, 2 not understood.
export async function tabCommand(args, { input = process.stdin, output = process.stdout, errors = process.stderr, env = process.env } = {}) {
  const print = (text) => output.write(`${text}\n`);
  try {
    if (args.some((a) => a === '--help' || a === '-h') && !args.includes('--')) return print(TAB_USAGE), 0;
    const [command, ...rest] = args;
    const [least, most, flag] = { tabs: [0, 0, 'json'], status: [1, 1, 'json'], screen: [1, 1], recap: [1, 1, ['json', 'final']], view: [1, 2], ask: [2, 2, 'preview'], send: [2, 2, 'preview'] }[command] ?? [];
    if (least === undefined) throw new BadUse(command ? `There is no "dtmux tab ${seen(command)}".` : 'Say what to do with which tab.');
    let parsed;
    try {
      parsed = parseArgs({ args: rest, allowPositionals: true, options: Object.fromEntries([flag ?? []].flat().map((name) => [name, { type: 'boolean' }])) });
    } catch (err) {
      throw new BadUse(err.message);
    }
    const { values, positionals: [target, text], positionals } = parsed;
    if (positionals.length < least || positionals.length > most) throw new BadUse(least === 2 && positionals.length > 2 ? 'Put the text in quotes, as one argument.' : 'That is not how it is used.');
    const tabs = await openTabs();
    if (command === 'tabs') return print(values.json ? JSON.stringify({ tabs }, null, 2) : table(tabs)), 0;
    const found = await resolve(target, tabs, env);
    if (command === 'view') await changeView(found, text, print);
    else if (command === 'status') {
      const status = await statusOf(found);
      if (values.json) print(JSON.stringify(status, null, 2));
      else {
        print(`${seen(status.name)}\n${where(status)}`);
        for (const p of status.panes) print(`${p.id}  ${seen(p.spoken)}`);
        if (status.last_summary) print(`Last summary, ${status.last_summary.written_at}: ${seen(status.last_summary.summary)}`);
      }
    } else if (command === 'screen') {
      const { tab } = found;
      if (!found.pane && tab.panes.length > 1) throw new NotThere(`This tab has several terminals. Name one: ${tab.panes.map((p) => p.id).join(', ')}.`);
      const { rows, menu } = await look(tab, found.pane ?? tab.panes[0].id, await infoOf(tab));
      print(textOf(rows).split('\n').map(seen).join('\n'));
      if (menu?.kind === 'session') print('A list of saved sessions is open. Their titles are left out.');
    } else if (command === 'recap') {
      const { tab } = found;
      if (!found.pane && tab.panes.length > 1) throw new NotThere(`This tab has several terminals. Name one: ${tab.panes.map((p) => p.id).join(', ')}.`);
      const id = found.pane ?? tab.panes[0].id;
      const { program, state } = await look(tab, id, await infoOf(tab));
      const rows = (await ask('capture-pane', '-p', '-J', '-S', `-${RECAP_LINES}`, '-t', id)).split('\n');
      const readings = await recapSession(rows, { state, models: recapModels(env) });
      if (!readings.length) throw new NotThere('This terminal shows nothing yet.');
      // Only when it is asked for does anything leave, and then only the recaps.
      let final = null;
      if (values.final) {
        const recaps = readings.flatMap((r) => (r.recap ? [r.recap] : []));
        const model = env.DTMUX_RECAP_FINAL_MODEL || FINAL_MODEL;
        if (recaps.length < 2) final = { model, problem: 'The final recap needs the recaps of two local models.' };
        else {
          final = await finalRecap(recaps, { state, model, key: finalKey(env), ...(env.DTMUX_GO_ORIGIN ? { origin: env.DTMUX_GO_ORIGIN } : {}) }).catch((err) => {
            if (!(err instanceof FinalError)) throw err;
            return { model, problem: finalProblem(err.code, model) };
          });
        }
      }
      if (values.json) print(JSON.stringify({ tab: { id: tab.id, name: tab.name }, pane: id, program, state, ...(final ? { final } : {}), readings }, null, 2));
      else {
        print(`${seen(tab.name)} ${id}, ${seen(program)}, ${state}`);
        if (final?.recap) print(`\n${showRecap(final.recap).split('\n').map(seen).join('\n')}${final.unsure.length ? `\n  The two models disagree\n${final.unsure.map((u) => `     - ${seen(u)}`).join('\n')}` : ''}\n\nWritten by ${final.model} from the two recaps below.`);
        else if (final) print(`\nNo final recap. ${final.problem}`);
        for (const r of readings) print(`\n${r.model}\n${r.recap ? showRecap(r.recap).split('\n').map(seen).join('\n') : `  ${modelProblem(r.problem, r.model)}`}`);
      }
      if (!readings.some((r) => r.recap) || (final && !final.recap)) return 1;
    } else return await act(found, command === 'ask' ? { instruction: text } : { text }, { preview: values.preview, input, output, print });
    return 0;
  } catch (err) {
    if (err instanceof BadUse) return errors.write(`dtmux: ${err.message}\n${TAB_USAGE}\n`), 2;
    if (err instanceof NotThere) return errors.write(`dtmux: ${err.message}\n`), 1;
    throw err;
  }
}
