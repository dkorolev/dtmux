// Each tracked tab has one recorded shell. Use the cast's OSC events to
// follow command boundaries, and tmux's rendered screen to see what a human
// would see after a TUI has redrawn the same rows hundreds of times.
import { stripVTControlCharacters } from 'node:util';
import { AlertScanner } from './pane-alerts.js';
import { agentOf } from './pane-info.js';
import { unwrap } from './soft-wraps.js';
import { withoutRecap, withoutOffered } from './screen-text.js';
import { readRun } from './opencode-screen.js';
import { agentMeta, chooseEvidence, compose, evidenceOf, isCrowded, isStatusLine, pickByRules, splitPanel, withMeta, workOf } from './agent-report.js';
import { SUSPENDED, endsInKeys, exitText, hintBefore, isGenuine, isSessionPicker, pickerRows, pickerText, startsAgent, typedIn, withoutIds } from './agent-exit.js';
import { DEFAULT_MODEL, clean, concise, isBadAnswer, modelProblem, retainOllama, summarizeScreen } from './watcher-ollama.js';

const SHELL = /^-?(?:ba|da|fi|k|c|tc|z)?sh$/i;
const PROMPT = /[$%#❯➜»λ]$/;
const INTERRUPT = /(?:^|[•·(│])\s*esc to interrupt|(?:ctrl[-+]c|⌃c) to (?:stop|cancel)/i;
const BUSY = /^(?:[•⏺✻✶✳⠁-⣿]\s*)?(?:working|thinking|running|compiling|building|installing|downloading|uploading)\b/i;
const CHROME = /shift\+tab to cycle|\? for shortcuts|← for agents|^⏵⏵|ctrl\+v to paste$|^(?:checking for updates\S*\s*)?(?:[✘✗×⚠]\s*)?auto-?update\b.*(?:\bclaude doctor\b|failed$)|^checking for updates\S*$/i;
const COMPOSER = /^[›❯](?:$| (?!\d+[.)]))/;
const BAR = /^[^\s·•⏺■∷✻⎿›❯][^·]{0,80} · (?:~|\/)[^·]*$/;
// "host:~ user$ read x", echoed as it was typed: a "[y/N]" in it asks nothing.
const ECHOED = /^\S.{0,100}[\w~)\]][$] \S/;
const WELCOME = /^(?:>_ OpenAI Codex \(v[\d.]+\)|[▀-▟ ]+ Claude Code v[\d.]+)$/;
const DECORATION = /^(?:[\u2800-\u28ff ]+$|[▀-▟]|[✉○] .*\/\w+|Local ⌃\w \w cycle$)/;
const AGENT_LAUNCH = /(?:^|\n)(?![ \t]*[•⏺›❯])[^\n$%#]{0,150}[$%#] (?:.*[ /'"])?(?:claude|codex)\b.*$/i;
const SIGNED_OUT = /^(?:(?:you are |you're )?(?:not logged in|signed out|logged out)|(?:your )?(?:login |auth(?:entication)? )?session (?:has )?expired)\b/i;
const LOGIN = /^(?:please (?:sign in|log in|authenticate)|(?:sign in|log in) (?:again|to continue)|(?:login|sign-in|authentication) required)\b/i;
const EXPIRED = /^(?:(?:your |the )?(?:access |refresh |oauth )?token (?:has expired|expired|could not be refreshed|is invalid)|(?:api error: )?(?:http )?401\b)/i;
const AUTH_EVIDENCE = /\b(?:log[ -]?in|sign[ -]?in|(?:logged|signed)[ -]out|credentials?|authentication required|401|(?:session|token) (?:has )?expired)\b/i;
const RESUMABLE = /(?:^|\n)(?:Disconnected\. No turn is running\.|To reconnect, run:\s+codex resume \S+)$/i;
const RETRY = /(?:^|[.,;·…:(—-]\s*)(?:retrying|reconnecting|will retry)\b/i;
const DISCONNECTED = /\b(?:stream (?:disconnected|closed|ended unexpectedly)|connection (?:closed|lost|reset|timed out)|request timed out)\b/i;
const INPUT = /\b(?:enter to (?:select|confirm|continue)|press (?:enter|return|any key)|would you like to (?:run|proceed)|do you (?:want to|trust)|waiting for (?:your )?(?:input|approval)|needs your (?:permission|attention))\b/i;
const FIELD = /[[(]y\/n[\])]|(?:password|passphrase|\[[^\]]{1,80}\])\s*:$|^[\w .-]{1,60}: \([^()]{1,60}\)$/i;
const FAILED = /\b(?:error [A-Z]+\d+|found [1-9]\d* errors?|exit code [1-9]\d*|build failed|[1-9]\d* (?:tests? )?failed|[1-9]\d* failures?)\b/i;
// "tar: Error opening archive", said by the command itself.
const COMMAND_FAILED = /^[\w.+/-]{1,60}: (?:(?:fatal )?error(?:: | (?:opening|reading|writing|loading|parsing|creating|connecting|in|while|is not recoverable|exit delayed)\b)|fatal: |cannot |command not found\b|.*: (?:no such file or directory|permission denied)$)/i;
// The end of a turn or of one step, never of the tab: it is still there.
const FINISHED = /^(?:[✻─-]+\s*)?(?:worked for |\S+ for \d.*· done )|^✻ \p{L}+ for \d+[hms\d ]*$|\b\d+ (?:tests? )?passed\b|^[✓✔] (?:built|compiled) in /iu;
const SPINNER = /^✻ [^\s.…]+…/;
const REPL = /^(?:>>>|In \[\d+\]:|[\w.-]*[=#]?>)$/;
const TOOL = /^[⏺•] (?:[\w.:-]+ ?\(|Ran |Explored$|Exploring\b|Read \d|Waited |Edited .*\(\+\d+ -\d+\))/;

const allLines = (text) => stripVTControlCharacters(text.slice(-8192))
  .split(/[\r\n]+/)
  .map((line) => line.trim().replace(/\s+/g, ' '))
  .filter((line) => line && !/^[-─━═│]+$/.test(line));

function screenLines(text, agent) {
  const lines = withoutIds(allLines(text));
  if (!agent) {
    // A prior command's errors and prompts can still be on the screen.
    const prompt = lines.at(-1);
    const start = lines.findLastIndex((line) =>
      (PROMPT.test(prompt) && line.startsWith(prompt + ' ')) || (/^(?:.{1,100}\s)?[$%❯➜] \S/.test(line) && !/^% Total /.test(line)));
    return { lines: lines.slice(Math.max(start, lines.length - 32, 0)) };
  }
  // Ignore the agent's welcome box, completion suggestions, timers and
  // shortcut bar. The interrupt shortcut is evidence of a running turn.
  let end = lines.findLastIndex((line) => WELCOME.test(line));
  if (end >= 0) {
    // Compact headers have an optional path, a logo and startup hints.
    // Stop at the first line of actual output, even with the logo on screen.
    if (/^~?(?:\/|$)/.test(lines[end + 1])) end++;
    while (DECORATION.test(lines[end + 1])) end++;
  } else {
    const box = lines.findIndex((line) => /^[╭│┌].*(?:OpenAI Codex|Claude Code)/i.test(line));
    if (box >= 0) end = lines.findIndex((line, i) => i > box && /^[╰└]/.test(line));
  }
  let running = false;
  const output = lines.slice(end + 1)
    .filter((line) => {
      if (CHROME.test(line) || isStatusLine(line)) {
        running ||= INTERRUPT.test(line);
        return false;
      }
      return !/^(?:Codex CLI|Claude Code|Opus [\d.]+|Tip: .*)$/i.test(line);
    })
    .map((line) => line
      .replace(/^[✻✶✳✽✢⠁-⣿] |^[·*] (?=\S+…)/, '✻ ')
      .replace(/\((?:\d+m )?[\d.]+s [·•] esc to interrupt\)/i, '(esc to interrupt)')
      .replace(/\((?:\d+m )?[\d.]+s [·•] [^)]*\)?$/i, '(working)'));
  // Codex's bar can be of a name and a folder that say nothing by themselves,
  // "qa-only default · ~/work". It is known by where it is.
  if (COMPOSER.test(output.at(-2)) && BAR.test(output.at(-1))) output.pop();
  const composer = COMPOSER.test(output.at(-1));
  if (composer) output.pop();
  if (running) output.push('esc to interrupt');
  const start = output.findLastIndex((line) => COMPOSER.test(line) && line.length > 1);
  // A menu's selected option can use the very same chevron as a user turn.
  const resumed = start > 0 && output.slice(start + 1).some((line) => /^[•⏺■∷✻]|^esc to interrupt/.test(line));
  // A request with nothing under it yet, and another prompt below.
  const asked = composer && start >= 0 && !output.slice(start + 1).some((line) => /^[•⏺■∷✻⎿]|^esc to interrupt/.test(line));
  const turn = resumed ? output.slice(start) : output;
  return { lines: turn.slice(-32), asked, composer, answer: latestAnswer(turn), units: asked ? [] : evidenceOf(turn) };
}

// What an agent said last, without the tools it ran before.
function latestAnswer(lines) {
  const from = lines.findLastIndex((line) => /^[⏺•] /.test(line) && !TOOL.test(line));
  if (from < 0) return [];
  const length = lines.slice(from + 1).findIndex((line) => /^[⏺•✻■∷❯›⎿]/.test(line) || line === 'esc to interrupt' || FINISHED.test(line));
  const answer = lines.slice(from, length < 0 ? undefined : from + 1 + length);
  return [answer[0].slice(2), ...answer.slice(1)];
}

// Its first sentences, word for word. A small model's wording of an answer can
// turn it around, so no model is asked when there is this.
function lead(answer) {
  let text = '';
  for (const line of answer.slice(0, 8)) {
    if (/[.!?:]$/.test(text) || (text && /^(?:[-*•]|\d+[.)]) /.test(line))) break;
    text += (text && ' ') + line;
  }
  return concise(text);
}

// The question on the screen says more than any wording of it. A menu's is
// above its options.
const ASKS = /\?(?:\s*[[(][^?]{1,40}[\])])?\s*:?$/;
const ENTER = /^(?:please )?(?:enter|type|choose|select|provide|specify)\b.{1,100}:$/i;
function question(lines, at) {
  const asks = (line) => (ASKS.test(line) || FIELD.test(line)) && /\p{L}{2}/u.test(line);
  const enter = ENTER.test(lines[at]); // "Enter a value:" can follow the question itself
  let found = asks(lines[at]) ? at : lines.findLastIndex((line, i) => i < at && i >= at - (enter ? 3 : 8) && ASKS.test(line) && !COMPOSER.test(line));
  if (found < 0 && enter) found = at;
  if (found < 0) return '';
  return clean(lines[found]).replace(/^(?:[■⎿⚠•✗⏺∷?│]\s*)+/, '').trim();
}

// Scan newest first. A successful rerun, for example, supersedes a failure
// still visible in the scrollback. Keep the fallback independent of raw text.
function evidence(lines, name, agent) {
  for (let at = lines.length - 1; at >= 0 && at >= lines.length - 10; at--) {
    const line = lines[at];
    if (agent && /^[›❯] /.test(line)) continue;
    const plain = line.replace(/^[■⎿⚠•✗⏺∷]\s*/, '');
    if (SIGNED_OUT.test(plain) || LOGIN.test(plain) || (agent && EXPIRED.test(plain)))
      return { state: 'logged-out', summary: name + ' needs you to sign in.' };
    // Programs can report a disconnect and the automatic retry on one line.
    if (agent && RETRY.test(plain)) return { state: 'working', summary: name + ' is retrying.' };
    if (agent && (/^[■∷⚠]/.test(line) || /^(?:stream|connection|request)\b/i.test(plain)) && DISCONNECTED.test(plain))
      return { state: 'error', summary: name + ' lost its connection.' };
    if (!agent && at === lines.length - 1 && ECHOED.test(line)) continue;
    if (INPUT.test(line) || FIELD.test(line) || (!agent && at === lines.length - 1 && (ENTER.test(line) || (ASKS.test(line) && /\p{L}{2}/u.test(line)))) || (agent && /^[⏺•]/.test(line) && line.endsWith('?'))) {
      const asked = question(lines, at);
      if (asked && asked.length <= 200) return { state: 'waiting', summary: name + ' asks: ' + asked, quoted: true };
      const item = /confirm|approval|proceed/i.test(line) ? 'confirmation' : 'your input';
      return { state: 'waiting', summary: name + ' is waiting for ' + item + '.' };
    }
    const transfer = line.match(/\b(\d+%)\s+[\d.]+\s*\w+\/s/i);
    // Elsewhere in an agent's text "Running" is only a word.
    if ((BUSY.test(line) && (!agent || /^[•⏺✻⎿]|[…)]$/.test(line))) || (agent && SPINNER.test(line)) || INTERRUPT.test(line) || transfer || /^✻ .+ \(working\)$/.test(line)) {
      const progress = transfer?.[1] || lines.slice(-5).join(' ').match(/\b\d{1,6}\/\d{1,6}\b/g)?.at(-1);
      return { state: 'working', summary: name + ' is working' + (progress ? ' (' + progress + ')' : '') + '.' };
    }
    if ((agent && line.startsWith('■ ')) || ((!agent || /^[■∷⚠⎿]/.test(line)) && (FAILED.test(plain) || (!agent && COMMAND_FAILED.test(plain)) || /^(?:api error|error|fatal|\w+Error):|^[#✖] fail [1-9]/i.test(plain))))
      return { state: 'error', summary: name + ' reported an error.' };
    if (FINISHED.test(plain) || (agent && /^(?:done|complete|finished)(?:[.!]|$)/i.test(plain)))
      return { over: clean(line).replace(/^[✓✔] /, '').slice(0, 120) };
  }
}

function markers(tab, events) {
  for (const event of events) {
    if (event.kind === 'start') {
      tab.running = true;
      tab.exit = undefined;
      tab.notice = undefined;
    } else if (event.kind === 'end') {
      // Some shells also emit a successful end at their very first prompt.
      if (tab.running || tab.exit !== undefined || event.code) tab.exit = event.code;
      tab.running = false;
      tab.notice = undefined;
    } else if (event.kind === 'notify') {
      const said = [event.title, event.body].filter(Boolean);
      // Claude Code sends this whenever it is idle, with nothing asked.
      if (agentOf(tab.pane.command) && said.some((line) => /waiting for (?:your )?input/i.test(line))) continue;
      const notice = evidence(said, 'The program', false);
      if (!notice || notice.over) continue;
      tab.notice = notice;
    } else continue;
    tab.version++;
    tab.captureAt = 0;
  }
}

// A shell's long lines in one piece again, where the terminal broke them.
function unwrapped({ text, cols }) {
  if (!(cols > 20)) return text;
  let out = '';
  for (const row of text.split('\n')) out += row + (row.length === cols && !/^[-─━═│]+$/.test(row) ? '' : '\n');
  return out;
}

// The same for an agent, which has lists, and by what tmux knows of its rows.
function inOnePiece({ wraps, ...frame }) {
  const { lines, at } = unwrap(frame.text.split('\n'), wraps);
  const place = (row) => at[row] ?? lines.length + row - at.length;
  return { ...frame, text: lines.join('\n'), ...(frame.above === undefined ? {} : { above: place(frame.above) }) };
}

// A frame without the lists of sessions that were closed since.
function withoutLists(frame) {
  const rows = frame.text.split('\n');
  const gone = pickerRows(rows);
  if (!gone.size) return frame;
  return { ...frame, text: rows.filter((_, i) => !gone.has(i)).join('\n') };
}

// The screen without a command that is still being typed: that is no news.
// `prompt`: the one that was seen empty, as some are not known by their looks.
function withoutTyped(text, prompt) {
  const all = allLines(text);
  if (prompt && all.at(-1)?.startsWith(prompt + ' ')) return [...all.slice(0, -1), prompt].join('\n');
  const typed = PROMPT.test(all.at(-1)) ? null : typedIn(all);
  if (typed?.at !== all.length - 1) return text;
  return [...all.slice(0, -1), all.at(-1).slice(0, -typed.command.length).trim()].join('\n');
}

// What the shell under a coding agent shows once that is gone. An agent can
// leave between two looks, with a command run after it, so this goes by the
// agent seen before and by the hint that it left. `tab.was`: the agent seen
// last, until a shell is. `tab.left`: how it left, until a command has run.
// -> { exit, before, typed, output, hint }
//   exit    leaving is the last thing that happened
//   before  it happened, and a command has run since: told once
function afterAgent(tab, text, shell) {
  const all = allLines(text);
  const prompt = PROMPT.test(all.at(-1)) ? all.at(-1) : '';
  let body = all;
  while (prompt && body.at(-1) === prompt) body = body.slice(0, -1); // Enter on an empty line
  const typed = typedIn(body, prompt);
  const genuine = (hint) => (hint && (tab.was || isGenuine(hint, body, prompt)) ? hint : null);
  const shown = shell || tab.was ? hintBefore(body) : null;
  const last = genuine(shown);
  const between = typed && !startsAgent(typed.command) && !last ? genuine(hintBefore(body, typed.at)) : null;
  const hint = last ?? between;
  let news = false;
  if (last || (shell && tab.was)) {
    if (!last && body.slice(-3).some((line) => SUSPENDED.test(line))) {
      const agent = tab.was;
      tab.was = null;
      return { suspended: agent };
    }
    news = !tab.left || Boolean(tab.was);
    tab.left = { agent: hint?.agent ?? tab.was, resume: Boolean(hint), disconnected: hint?.disconnected };
    tab.was = null;
  } else if (between && shell && prompt && !tab.left && between.command !== tab.heard) {
    news = true;
    tab.left = { agent: between.agent, resume: true, disconnected: between.disconnected };
  }
  if (hint) tab.heard = hint.command; // in memory only
  const ran = shell && prompt && typed && !last && !(tab.left && startsAgent(typed.command));
  const left = tab.left;
  if (ran) tab.left = null;
  return {
    exit: left && !ran ? left : null,
    before: left && ran && news ? exitText(left) : null,
    typed: ran ? typedIn(withoutIds(body), prompt).command : null,
    output: ran ? withoutIds(body).slice(typed.at + 1).filter((line) => /[\p{L}\d]/u.test(line)) : [],
    hint: shown,
  };
}

// "Ran echo 123. Output was 123.", with the results that matter.
// The dot at the end of "git add .", "ls .." or "go test ./..." is a part of it.
const withoutDot = (s) => (/(?:^|[\s/])\.{1,3}$/.test(s.trim()) ? s.trim() : s.replace(/[.\s]+$/, ''));
const ranWhat = (typed) => `Ran ${withoutDot(concise(typed, 60))}.`;
function ranText(typed, output) {
  const said = output.length > 1 && anchorOf(output)?.quote;
  const last = output.length && withoutDot(clean(output.at(-1)));
  return concise(`${ranWhat(typed)}${said ? ` ${said}` : last ? ` ${output.length > 1 ? 'Last output:' : 'Output was'} ${last}.` : ''}`);
}

// A tool that Claude Code has called can wait for its user in a window of its
// own, while the spinner goes on. Only its latest line says so:
//   ⏺ Calling preview 2 times, running 2 shell commands · 1m 7s…
//     ⎿  Waiting for you in Preview: Send keys?
//   ✻ Working… (6m 39s · ↓ 23.0k tokens)
// It counts while that call is out and nothing has come since, and only from
// the tool that it names: not in what a command printed or somebody quotes,
// which has another line in the first column above it. -> "Preview: Send keys?" or null
const HELD = /^\s*⎿\s+Waiting for you in ([\p{L}\d][\p{L}\d .-]{0,30}): (\S.*)$/u;
const AT_WORK = /^[✻✶✳✽✢·*⠁-⣿] \S.*…/;
function heldFor(text) {
  const rows = stripVTControlCharacters(text).split('\n').map((row) => row.trimEnd()).filter(Boolean);
  const at = rows.findLastIndex((row) => HELD.test(row));
  if (at < 0) return null;
  let [, where, asks] = HELD.exec(rows[at]);
  let next = at + 1;
  for (; /^\s{2,}[^\s⏺⎿❯│]/.test(rows[next] ?? ''); next++) asks += ' ' + rows[next].trim();
  const after = rows.slice(next);
  if (!AT_WORK.test(after[0] ?? '') && !(/^[-─━]{3,}/.test(after[0] ?? '') && after.some((row) => INTERRUPT.test(row)))) return null;
  if (after.some((row) => /^⏺/.test(row))) return null;
  const from = rows.slice(0, at).findLastIndex((row) => /^[⏺❯›✻]/.test(row));
  const call = from < 0 ? '' : rows.slice(from, at).join(' ');
  if (!/^⏺ Calling .*…/.test(call) || !call.toLowerCase().includes(where.split(' ')[0].toLowerCase())) return null;
  return `${where}: ${clean(asks).slice(0, 180)}`;
}

// While a tool is out, Claude Code blinks the mark of its line, and counts the
// seconds in it. Neither is news:
//   ⏺ Calling preview 2 times · 1m 7s…      Calling preview 2 times · 1m 8s…
// -> the frame with the mark there and without the time, nor a recap that came by
// itself. It keeps its rows.
const DOING = /^\p{Lu}\p{L}+ing\b.*…(?: \([^()]*\))?$/u;
const CALL = /^[\p{L}][\w.:-]*(?: - [\w-]+)?(?: \(MCP\))?\(/u; // Bash(npm test), over its output
const SO_FAR = / · (?:\d+h ?)?(?:\d+m ?)?\d+s(?=…)/;
function withoutTrimmings(frame, agent) {
  frame = { ...frame, text: withoutOffered(frame.text.split('\n')).join('\n') };
  if (agent !== 'Claude Code') return frame;
  const rows = withoutRecap(frame.text.split('\n'), 'Claude Code');
  const shown = rows.map((row) => stripVTControlCharacters(row).trimEnd());
  for (let from = 0, end; from < rows.length; from = end) {
    // A block: up to an empty row or one that starts in the first column.
    for (end = from + 1; shown[from] && end < rows.length && /^\s/.test(shown[end]); end++);
    if (!/^(?:⏺ | {2}[^\s⎿])/.test(shown[from])) continue;
    const output = shown.slice(from, end).findIndex((row) => /^\s*⎿/.test(row));
    const stop = output < 0 ? end : from + output;
    const line = (at) => shown.slice(at, stop).map((row) => row.trim()).join(' ').replace(/^⏺ /, '');
    // Right under what was said before it, with no row between, too.
    let at = stop - 1;
    while (at > from && !(/[.!?:]$/.test(shown[at - 1]) && (DOING.test(line(at)) || (output >= 0 && CALL.test(line(at)))))) at--;
    if (DOING.test(line(at))) rows.splice(at, stop - at, '⏺ ' + line(at).replace(SO_FAR, ''), ...Array(stop - at - 1).fill(''));
    else if (output >= 0 && CALL.test(line(at))) rows[at] = '⏺ ' + shown[at].trim().replace(/^⏺ /, '');
  }
  return { ...frame, text: rows.join('\n') };
}

// `opencode run`, while it goes on and once it is over, see opencode-screen.js.
// Its tools look like commands of the shell, and are none.
const OPENCODE = 'opencode';
function observeRun(tab, frame, command, agent) {
  if (tab.pane.dead || frame.alternate || (agent && agent !== OPENCODE)) return null;
  const { text } = frame.wraps ? inOnePiece(frame) : { text: unwrapped(frame) };
  const shell = SHELL.test(command);
  const run = readRun(text, { prompt: tab.prompt, inside: agent === OPENCODE || tab.was === OPENCODE, running: !shell, exit: shell ? tab.exit : undefined });
  if (!run || (run.over && !run.followed && SUSPENDED.test(allLines(text).at(-2) ?? ''))) return null;
  if (run.followed) return tab.was === OPENCODE ? { before: { state: run.state, summary: run.summary, report: { agent: OPENCODE, ...(run.model ? { model: run.model } : {}) } } } : null;
  // The tool that it runs can be in front for a moment.
  if (!run.over && !agent && !shell && tab.was !== OPENCODE) return null;
  if (run.over) Object.assign(tab, { was: null, left: null });
  else tab.was = OPENCODE;
  const auth = run.problem && evidence([run.problem.replace(/^(?:✗ )?Error: ?/, '')], 'OpenCode', true);
  const rules = auth?.state === 'logged-out' ? auth : { state: run.state, summary: run.summary };
  const meta = { agent: OPENCODE, ...(run.model ? { model: run.model } : {}) };
  return { sample: { command, text: run.over ? '' : run.summary, rules, certain: true, quoted: true, atPrompt: run.over, agent: run.over ? null : OPENCODE, version: tab.version, needsModel: false, event: run.over, meta, report: { ...meta } } };
}

function observe(tab, frame) {
  const command = frame.command || tab.pane.command || '';
  const agent = agentOf(command);
  const run = observeRun(tab, frame, command, agent);
  if (run?.sample) return run.sample;
  if (agent) frame = withoutTrimmings(frame, agent);
  else frame = { ...frame, text: unwrapped(frame) };
  // A list of sessions is the titles of other work. It says only that one is to
  // be chosen, and a list that was closed says nothing.
  if (agent && !tab.pane.dead && isSessionPicker(frame.text.split('\n').slice(frame.above ?? 0), agent))
    return { command, text: '', rules: { state: 'waiting', summary: pickerText(agent, !tab.pane.remote) }, certain: true, quoted: true, picker: true, version: tab.version, needsModel: false, report: { agent } };
  if (agent) frame = withoutLists(frame);
  if (SHELL.test(command) && !tab.pane.dead && !tab.running && tab.sample && (tab.sample.rules.state === 'idle' || !SHELL.test(tab.sample.command)))
    frame = { ...frame, text: withoutTyped(frame.text, tab.prompt) };
  if (agent) Object.assign(tab, { was: agent, left: null });
  // tmux can see the new foreground program a frame before it paints.
  // The screen still ends in its launch command and belongs to the shell.
  if (agent && !tab.pane.dead && AGENT_LAUNCH.test(frame.text.slice(-1024).trimEnd())) {
    return { command, text: '', rules: { state: 'starting', summary: agent + ' is starting.' }, version: tab.version, needsModel: false, report: { agent, ...agentMeta(frame.text) } };
  }
  let { lines, asked, composer, answer = [], units = [] } = screenLines(agent ? splitPanel(frame.text).rest : frame.text, agent);
  const meta = agent && !tab.pane.dead ? { agent, ...agentMeta(frame.text) } : null;
  const shell = SHELL.test(command);
  const program = /^[a-z][a-z0-9.+-]{0,25}$/i.test(command) ? command : 'The program';
  const name = agent || (shell ? 'The command' : program);
  const after = agent || tab.pane.dead ? {} : afterAgent(tab, frame.text, shell);
  const ended = run?.before && after.before ? run.before : null;
  if (ended) after.before = ended.summary;
  const ends = (PROMPT.test(lines.at(-1)) ? lines.slice(0, -1) : lines).slice(-2).join('\n');
  // Not for a model, or for a summary, whoever printed it.
  if (after.hint) lines = lines.filter((line) => !withoutIds(allLines(frame.text)).slice(after.hint.start, after.hint.start + 5).includes(line) || PROMPT.test(line));
  const text = lines.join('\n').slice(-4096);
  // A prompt plugin (e.g. git) may briefly be in the foreground after
  // /quit. Only recognize a resume hint at the very end of the output.
  const resumable = Boolean(after.exit?.disconnected) || RESUMABLE.test(ends);
  let proof = tab.notice || evidence(lines, resumable ? 'Codex' : name, agent || resumable);
  if (resumable && !tab.pane.dead && !tab.exit && proof?.state !== 'logged-out' && !AUTH_EVIDENCE.test(text)) {
    const rules = { state: 'idle', summary: 'Codex disconnected. You can resume this session.' };
    return { command, text, rules, version: tab.version, needsModel: false, event: true };
  }
  // The shell is there again, whatever the agent left on the screen. That it
  // failed, or that you are signed out, says more.
  if (after.exit && proof?.state !== 'logged-out') {
    const rules = tab.exit ? { state: 'error', summary: `${after.exit.agent} exited with exit code ${tab.exit}.` } : { state: 'idle', summary: exitText(after.exit) };
    return { command, text: '', rules, certain: true, version: tab.version, needsModel: false, event: true };
  }
  if (after.suspended) return { command, text: '', rules: { state: 'idle', summary: `${after.suspended} is suspended.` }, certain: true, version: tab.version, needsModel: false, event: true };
  const held = agent === 'Claude Code' && !tab.pane.dead && proof?.state !== 'logged-out' ? heldFor(frame.text) : null;
  if (held) proof = { state: 'waiting', summary: `${agent} needs you in ${held}`, quoted: true };
  // A turn or a command that ended leaves the tab ready for the next.
  const over = proof?.over;
  if (over || (agent && asked)) proof = undefined; // a new request overtakes what is above it
  if (agent && !proof) {
    const last = answer.at(-1) ?? '';
    if (asked) proof = { state: 'working', summary: agent + ' is working on your request.', quoted: true };
    else if ((over || composer) && ASKS.test(last) && last.length <= 200) proof = { state: 'waiting', summary: agent + ' asks: ' + clean(last), quoted: true };
    else if (over || !text || (composer && answer.length && !TOOL.test(lines.at(-1)) && !lines.at(-1).startsWith('⎿'))) {
      const said = lead(answer);
      proof = { state: 'idle', summary: said || agent + ' is ready.', quoted: Boolean(said) };
    }
  }
  if (command === 'curl' && /% Total % Received/.test(text)) {
    const percent = lines.at(-1)?.match(/^\d+ \S+ (\d{1,3}) \S+ /)?.[1];
    if (percent !== undefined && Number(percent) < 100) proof = { state: 'working', summary: 'curl has received ' + percent + '%.' };
  }
  if (tab.pane.dead) proof = { state: 'ended', summary: 'The shell exited.' };
  else if (shell && tab.exit !== undefined && proof?.state !== 'logged-out') {
    proof = tab.exit
      ? { state: 'error', summary: 'The command failed with exit code ' + tab.exit + '.' }
      : { state: 'idle', summary: over ? 'Last command: ' + over : 'The last command succeeded.' };
  } else if (shell && tab.running && tab.sample?.text === text && tab.version !== tab.sample.version && !tab.notice)
    proof = { state: 'working', summary: name + ' is running.' };
  const atPrompt = shell && !tab.running && (!lines.length || PROMPT.test(lines.at(-1)));
  if (atPrompt && lines.length) tab.prompt = lines.at(-1);
  const fresh = atPrompt && lines.slice(0, -1).every((line) => /^Last login:/i.test(line));
  // Without OSC marks, seeing the same prompt again tells us a command
  // ended, even when its last output was a progress bar or question.
  const returned = atPrompt && lines.some((line) => line.startsWith(lines.at(-1) + ' '));
  if (returned && (proof?.state === 'working' || proof?.state === 'waiting')) proof = undefined;
  let fallback = { state: 'working', summary: name + ' is active.' };
  if (atPrompt) fallback = { state: 'idle', summary: over ? 'Last command: ' + over : 'The shell is ready.' };
  else if (REPL.test(lines.at(-1))) fallback = { state: 'idle', summary: name + ' is ready.' };
  const { quoted, ...rules } = proof ?? fallback;
  const ran = atPrompt && after.typed && !tab.exit && ['idle', 'error'].includes(rules.state);
  if (ran) rules.summary = ranText(after.typed, after.output);
  let needsModel = !quoted && Boolean(text) && !tab.pane.dead && !fresh && rules.state !== 'logged-out' && !(ran && rules.state === 'idle' && after.output.length <= 1);
  const sample = { command, text, rules, certain: Boolean(proof), atPrompt, agent, version: tab.version, needsModel, ran: Boolean(ran), event: Boolean(ran && !needsModel), before: after.before, ...(ended ? { ended } : {}), ...(ran ? { latest: { command: after.typed } } : {}) };
  if (!meta || rules.state === 'logged-out') return sample;
  // An agent's own words say more than that it works, and stay as they are.
  sample.units = units;
  if (rules.state === 'working' && !quoted && units.length && !PROGRESS.test(rules.summary)) rules.summary = concise(units.at(-1));
  if (units.length) needsModel = (quoted || units.length > 1) && (isCrowded(units) || (!quoted && rules.state === 'working'));
  return Object.assign(sample, { needsModel, quoted, meta, report: { ...meta, ...compose(pickByRules(units), rules.summary) } });
}

// Even schema-constrained models can invent a percentage or a date from a counter or
// declare success while a choice is still pending. Keep the observed status
// and its short description if the generated sentence contradicts either.
const FILLER = new Set('about after agent also been being claude code codex command currently developer from have into message program reported reports result session shows that their there this user with'.split(' '));
// Most of its longer words are on the screen, in some form.
function grounded(text, summary) {
  const stems = (s) => (s.toLowerCase().match(/\p{L}{4,}/gu) ?? []).filter((word) => !FILLER.has(word)).map((word) => word.slice(0, 5));
  const said = stems(summary);
  if (said.length < 3) return true;
  const seen = new Set(stems(text));
  return said.filter((stem) => seen.has(stem)).length >= said.length / 2;
}

function consistent(sample, result) {
  const { state, summary } = result;
  if (sample.certain && state !== sample.rules.state) return false;
  if (sample.atPrompt && (state === 'working' || state === 'waiting')) return false; // the prompt is back
  // An agent's questions are recognized without the model. Another program's
  // is on its last line.
  if (state === 'waiting' && !sample.certain && (sample.agent || !/[?:>\])]$/.test(sample.text))) return false;
  if (!grounded(sample.text + ' ' + sample.rules.summary, summary)) return false;
  if (state === 'logged-out' && !AUTH_EVIDENCE.test(sample.text)) return false;
  const numbers = (s) => s.toLowerCase().match(/\b\d+(?:\.\d+)?(?:%|(?:st|nd|rd|th)\b)?/g) ?? [];
  const visible = new Set(numbers(sample.text + ' ' + sample.rules.summary));
  if (numbers(summary).some((n) => !visible.has(n))) return false;
  if (state === 'waiting') {
    if (/completed|successfully|already approved|accepted|\b(?:has|have|was|were) (?:selected|chosen|confirmed|approved)\b/i.test(summary)) return false;
    return /ask|wait|approv|confirm|choos|decid|requir|need|request|prompt|which|select|enter|provide|input|allow|pick|answer|whether|\?/i.test(summary);
  }
  if (state === 'error') {
    if (/\b(?:no|without|zero) (?:errors?|failures?)|completed successfully/i.test(summary)) return false;
    return DISCONNECTED.test(summary) || /fail|error|invalid|denied|missing|cannot|could not|exit|exception|mismatch/i.test(summary);
  }
  if (state === 'working') return !/awaiting|waiting for (?:a |your |human |user )?(?:decision|input|confirmation)|must decide|\bidle\b/i.test(summary);
  return true;
}

// The end of a screen, without the prompt that comes back under it: the same just
// before a command is over and after, also when that scrolled the screen a little.
export function sourceText(text) {
  const lines = text.split('\n').map((line) => line.trimEnd()).filter(Boolean);
  const last = lines.at(-1);
  if (last && PROMPT.test(last) && lines.slice(0, -1).some((line) => line.startsWith(last + ' '))) lines.pop();
  return lines.slice(-12).join('\n');
}

// What a moment shows, in words that can stand alone without a model: the
// command and its last line rather than "The shell is ready."
const TYPED = /^(?:.{0,100}?[$%#❯➜»λ]|>>>) (\S.*)$/;
function wording(sample) {
  const { rules, agent } = sample;
  if (!sample.needsModel || sample.ran || agent || rules.state === 'waiting') return rules.summary;
  const lines = sample.text.split('\n');
  const typed = TYPED.exec(lines[0])?.[1];
  const said = lines.slice(typed ? 1 : 0).filter((line) => !PROMPT.test(line) && /[\p{L}\d]/u.test(line)).at(-1);
  const start = typed ? `${rules.state === 'working' ? 'Running' : 'Ran'} ${concise(typed, 60)}.` : rules.state === 'idle' ? '' : rules.summary;
  return concise([start, said && `Last output: ${said}`].filter(Boolean).join(' ') || rules.summary);
}

// The same thing further along, "4/17" and then "9/17", and not another. Only
// what changed counts: a header that stays says nothing, nor does a number. A
// result is another one as soon as a word in it is.
const OUTCOME = /\b(?:passed|failed|finished|completed?|succeeded|done|ready|live|staged|deployed|published|released|uploaded|merged|installed|created|saved|sent|built)\b/i;
function progress(a, b) {
  const wordsOf = (line) => line.toLowerCase().match(/\p{L}{2,}/gu)?.join(' ') ?? '';
  const [was, is] = [a, b].map((text) => text.split('\n').map(wordsOf).filter(Boolean));
  const gone = was.filter((line) => !is.includes(line));
  const come = is.filter((line) => !was.includes(line));
  if ([...gone, ...come].some((line) => OUTCOME.test(line))) return false;
  if (!come.length) return true;
  const words = (lines) => new Set(lines.join(' ').split(' '));
  const [x, y] = [words(gone.length ? gone : was.slice(-1)), words(come)];
  const both = [...x].filter((word) => y.has(word)).length;
  return both >= 0.7 * Math.max(x.size, y.size);
}

// Moments of a time nobody was watching -> the ones worth a summary, oldest
// first, at most `max`: { seq, at, sample, state, summary }.
export const MAX_PAST = 40;
export const MAX_PAST_MODEL = 12; // of which a model words this many
// How far something is: newer than any sentence about it.
const PROGRESS = /\b\d+ ?(?:\/|of|out of) ?\d+\b|\b\d{1,3}%/;
const RESULT = /\b(?:passed|failed|finished|completed|succeeded|deployed|published|(?:is|are) (?:ready|done|complete|live))\b/i;
const COUNT = /\b(\d[\d,]*) (?:[\p{L}-]+ )?(?:passed|failed|failures?|errors?|tests?|passing|failing)\b(?: (?:passed|failed))?/giu;
const countsIn = (s) => [...s.matchAll(COUNT)].map((m) => m[1]).filter((n) => n !== '0');

// Of a command that ran, this says nothing.
const NOTHING = /\b(?:shell|terminal|prompt) is (?:ready|idle|active|waiting)|\bready for (?:the |a |your )?(?:next|new|input|command)|^(?:the )?(?:last )?command (?:is active|finished|completed|succeeded)\b.{0,20}$/i;

// The lines that came since `before`, an earlier look at the same screen.
// Without one, the newest.
function newLines(text, before) {
  const lines = text.split('\n').filter((line) => line.trim());
  if (before === undefined) return lines.slice(-4);
  const old = before.split('\n').filter((line) => line.trim());
  let at = old.length ? lines.lastIndexOf(old.at(-1)) + 1 : 0;
  if (!at) while (at < old.length && lines[at] === old[at]) at++;
  const more = lines.slice(at);
  return (more.length ? more : lines.slice(-4)).slice(-8);
}

// What a summary of these lines must not leave out: the latest count, or the
// results after it. -> { lines, quote } or null.
function anchorOf(list) {
  const lines = list.filter((line) => !PROMPT.test(line) && !TYPED.test(line) && /\p{L}{2}/u.test(line));
  const p = lines.findLastIndex((line) => PROGRESS.test(line));
  const results = lines.slice(p + 1).filter((line) => RESULT.test(line)).slice(-2);
  const kept = results.length ? results : p >= 0 ? [lines[p]] : [];
  if (!kept.length) return null;
  // One line alone may not say what it is of. The one above it often does.
  const above = kept.length === 1 && lines[lines.indexOf(kept[0]) - 1];
  const quote = [above, ...kept].filter(Boolean).map((line) => clean(line).replace(/^(?:[■⎿⚠•✓✔✗⏺∷│]\s*)+/, '').replace(/[\s.]+$/, ''));
  return { lines: kept, quote: concise(quote.join('. ') + '.') };
}

// Does a summary have the counts and one of the names in these lines? Small
// models like to tell what the whole screen is about, over and over.
function keepsAnchor(summary, anchor, screen) {
  if (!anchor) return true;
  const has = new Set(summary.match(/\d+(?:[.,]\d+)*/g) ?? []);
  const text = anchor.lines.join('\n');
  const progress = PROGRESS.exec(text)?.[0].match(/\d+/g) ?? [];
  if (![...progress, ...countsIn(text)].every((n) => has.has(n))) return false;
  // Any line starts with a capital: a name has one within a line, too.
  const names = (text.match(/\p{Lu}[\p{L}\d]{2,}/gu) ?? []).filter((word) => new RegExp(`\\S[^\\S\\n]+${word}(?![\\p{L}\\d])`, 'u').test(screen));
  return !names.length || names.some((word) => summary.toLowerCase().includes(word.toLowerCase()));
}

export function choosePast(moments, max = MAX_PAST) {
  const tab = { version: 0 };
  let seen = [];
  for (const m of moments) {
    tab.pane = { command: m.command, dead: m.dead };
    const sample = observe(tab, m);
    if (m.dead) sample.needsModel = false;
    else if (!sample.text && sample.rules.state !== 'idle') continue;
    const { state } = sample.rules;
    // It left, and a command has run since: two things in one look.
    if (sample.before) seen.push({ seq: m.seq, at: m.at, state: 'idle', summary: sample.before, ...sample.ended, sample: { command: '', text: '', rules: { state: 'idle', summary: sample.before }, needsModel: false } });
    const entry = { seq: m.seq, at: m.at, report: sample.report, sample, state: state === 'starting' ? 'working' : state, summary: wording(sample) };
    if (m.dead && m.text) {
      const last = wording({ ...observe({ version: 0, pane: { command: m.command } }, m), needsModel: true });
      entry.summary = concise(`The shell exited. ${last}`);
    }
    const before = seen.at(-1);
    // The same thing going on: its latest look says the most.
    const same = before && before.state === entry.state && before.sample.command === sample.command &&
      ((before.summary === entry.summary && JSON.stringify(workOf(before.report)) === JSON.stringify(workOf(entry.report))) || (entry.state === 'working' && progress(before.sample.text, sample.text)));
    if (same) seen.pop();
    seen.push(entry);
  }
  if (seen.length > max) {
    // What ended, failed or asked says more than what was under way.
    const weight = (e) => (e.state === 'working' ? 0 : e.state === 'idle' ? 1 : 2);
    const spread = (list, n) => list.filter((_, i) => Math.floor((i * n) / list.length) !== Math.floor(((i + 1) * n) / list.length));
    const kept = new Set([seen.at(-1)]);
    for (const w of [2, 1, 0]) for (const e of spread(seen.filter((x) => weight(x) === w && !kept.has(x)), Math.max(0, Math.min(max - kept.size, seen.length)))) kept.add(e);
    seen = seen.filter((e) => kept.has(e));
  }
  // Each says what is new in it, not again what was there before.
  seen.forEach((entry, i) => {
    const { sample } = entry;
    if (sample.agent || !sample.needsModel || entry.state === 'waiting') return;
    const before = seen[i - 1]?.sample;
    entry.focus = newLines(sample.text, before && !before.agent ? before.text : '');
    entry.anchor = anchorOf(entry.focus);
    if (!entry.anchor || entry.state === 'error') return;
    const typed = entry.state === 'idle' && entry.focus.map((line) => TYPED.exec(line)?.[1]).findLast(Boolean);
    entry.summary = concise((typed ? `Ran ${concise(typed, 60)}. ` : '') + entry.anchor.quote);
  });
  return seen;
}

// Is there anything new to say? A status line, a timer or a spinner is not.
const matter = (sample) => (sample.units?.length ? JSON.stringify([sample.rules.summary, sample.units]) : `${sample.event ? sample.rules.summary : ''}\n${sample.text}`);

// The agent's report, its lines chosen by the model.
async function reportOf(sample, options) {
  const { now, picked } = await chooseEvidence({ units: sample.units, state: sample.rules.state }, options);
  const said = !sample.quoted && now && sample.rules.state === 'working' && !PROGRESS.test(sample.rules.summary) && !now.endsWith('?') ? concise(now) : sample.rules.summary;
  return { state: sample.rules.state, summary: said, report: { ...sample.meta, ...compose(picked, said) } };
}

// One look at a terminal, by the rules alone -> { state, said, result, certain }.
// `said`: its sentences. `result`: what came of a command, without the command
// itself, or null.
export function glance(command, rows) {
  const sample = observe({ pane: { command, dead: false }, version: 0 }, { command, text: rows.join('\n') });
  const typed = sample.latest && ranWhat(sample.latest.command);
  const result = typed && sample.rules.summary.startsWith(typed) ? sample.rules.summary.slice(typed.length).trim() || 'The last command ended.' : null;
  return { state: sample.rules.state, said: [sample.before, sample.rules.summary].filter(Boolean), result, certain: Boolean(sample.certain || sample.ran || sample.quoted || sample.atPrompt) };
}

async function recoverMarkers(tab) {
  // A new daemon can attach in the middle of a command. Read one bounded
  // tail, then use only new events from the recorder. Live events win races.
  try {
    const { events } = await tab.pane.readRecent({ maxBytes: 65536 });
    if (tab.version || tab.cancel.signal.aborted) return;
    const scanner = new AlertScanner();
    // Old notifications may have been answered since they were sent.
    for (const [, kind, data] of events) {
      if (kind === 'o') markers(tab, scanner.feed(data).filter((event) => event.kind === 'start' || event.kind === 'end'));
    }
  } catch {
    // The first segment may not have been created yet.
  }
}

// sync() is the recorder's periodic sweep, including when all tabs are
// quiet. It drives retries without a per-tab polling timer. Never wait for
// the model before reporting a command exit or sampling another tab.
const RETRY_MS = 5000;
const MAX_OUTAGE_MS = 60_000; // asking whether Ollama is back costs nothing
const MAX_BAD_MS = 300_000; // a useless answer costs a whole inference
const FRESH_MS = 15_000; // a changed screen may do better, sooner than that
export function createPaneWatcher({ onUpdate, journal = () => {}, now = Date.now, model = process.env.DTMUX_SUMMARY_MODEL || DEFAULT_MODEL, port }) {
  const tabs = new Map();
  const dirty = new Set();
  const queued = new Set();
  let captures = 0;
  let inference = null;
  let release;
  let closed = false;
  const past = []; // { entry, signal, resolve, tries, at }: moments to be worded
  let pastLast = false; // took the last turn with the model

  function publish(tab, update, about = tab.sample) {
    if (tab.cancel.signal.aborted) return;
    // An agent that shows a list takes keys, and no message:
    // 'session' to go back to, or some other 'item'.
    update = { ...update, choice: tab.choice || undefined };
    const last = tab.last;
    if (last && last.choice === update.choice && last.state === update.state && last.summary === update.summary && last.model === update.model && last.error === update.error && last.retryAt === update.retryAt && JSON.stringify(last.report) === JSON.stringify(update.report)) return;
    // Which frame it is about, for a pane that says so with each.
    const source = update.source ?? about?.source;
    tab.last = source ? { ...update, source } : update;
    onUpdate(tab.pane.key, { ...tab.last, updatedAt: now(), seenAt: tab.sample?.seenAt ?? now() });
  }

  function publishRules(tab) {
    const { rules, needsModel, report } = tab.sample;
    if (!needsModel || !tab.failure) return publish(tab, { ...rules, report, model: 'rules', ...(tab.sample.event || (tab.sample.ran && model === 'off') ? { event: true } : {}) });
    publish(tab, { ...rules, report, model: 'rules', error: modelProblem(tab.failure, model, port), retryAt: Number.isFinite(tab.inferAt) ? tab.inferAt : undefined });
  }

  async function capture(tab) {
    dirty.delete(tab);
    tab.capturing = true;
    tab.captureAt = now() + 1500;
    captures++;
    try {
      if (!tab.sample) await recoverMarkers(tab);
      if (tab.cancel.signal.aborted) return;
      const version = tab.version;
      let frame = tab.pane.dead ? { text: '' } : await tab.pane.capture({ lines: 20 });
      if (tab.cancel.signal.aborted || version !== tab.version) return;
      if (frame.wraps && agentOf(frame.command || tab.pane.command || '')) frame = inOnePiece(frame);
      const sample = { ...observe(tab, frame), source: frame.source, seenAt: Number.isFinite(frame.at) ? frame.at : now() };
      tab.choice = !agentOf(sample.command) || tab.pane.dead ? null : sample.picker ? 'session' : endsInKeys(frame.text.split('\n').slice(frame.above ?? 0)) ? 'item' : null;
      const prev = tab.sample;
      const same = prev && prev.version === sample.version && prev.command === sample.command && prev.rules.state === sample.rules.state;
      if (same && matter(prev) === matter(sample)) {
        // Only its status line can have changed: that needs no summary.
        Object.assign(prev, { meta: sample.meta, report: sample.report });
        if (tab.last) publish(tab, sample.meta ? { ...tab.last, report: withMeta(tab.last.report, sample.meta) } : tab.last);
        return;
      }
      if (sample.before) publish(tab, { state: 'idle', summary: sample.before, ...sample.ended, model: 'rules', event: true }, sample);
      tab.sample = sample;
      if (isBadAnswer(tab.failure) && prev?.text !== sample.text) tab.inferAt = Math.min(tab.inferAt, tab.triedAt + FRESH_MS);
      if (!same || !sample.needsModel || tab.last?.model === 'rules' || (sample.units?.length && PROGRESS.test(sample.rules.summary)) || sample.ran || (sample.certain && tab.last.state !== sample.rules.state)) publishRules(tab);
      if (model !== 'off' && sample.needsModel) queued.add(tab);
      else queued.delete(tab);
    } catch {
      if (tab.cancel.signal.aborted) return;
      queued.delete(tab);
      tab.version++;
      dirty.add(tab);
      tab.captureAt = now() + 2000;
      tab.choice = null;
      publish(tab, { state: 'unavailable', summary: 'Waiting for the terminal screen.', model: 'rules' }, null);
    } finally {
      tab.capturing = false;
      captures--;
      pump();
    }
  }

  async function infer(tab) {
    const sample = tab.sample;
    const { command, text, rules, certain } = sample;
    const current = () => !tab.cancel.signal.aborted && sample.version === tab.version &&
      command === tab.sample.command && rules.state === tab.sample.rules.state && tab.sample.needsModel;
    tab.triedAt = now();
    tab.inferAt = tab.triedAt + 6000;
    try {
      const attempt = isBadAnswer(tab.failure) ? tab.failures : 0;
      const frame = { command, text };
      if (certain) Object.assign(frame, { hint: rules.summary, state: rules.state });
      const result = sample.units?.length
        ? await reportOf(sample, { model, port, signal: tab.cancel.signal })
        : await summarizeScreen(frame, { model, port, signal: tab.cancel.signal, attempt });
      if (tab.failure) journal('watcher.model.recovered', { after: tab.failure, failures: tab.failures });
      tab.failure = undefined;
      tab.failures = 0;
      // Continuous progress can outpace inference. Report the last completed
      // observation while it is still running, but never a superseded choice.
      const usable = current() && (sample === tab.sample || (rules.state === 'working' && result.state === 'working'));
      // What is still in the foreground runs, however quiet: a server, say. Only
      // a prompt of its own, as in a REPL, makes it idle.
      const quotes = Boolean(sample.units?.length);
      if (!quotes && !certain && !sample.atPrompt && ['idle', 'working'].includes(result.state)) result.state = REPL.test(text.split('\n').at(-1)) ? 'idle' : 'working';
      // Lines of a turn that is over are not about the one that runs.
      if (quotes && usable && sample !== tab.sample && !sample.units.some((s) => tab.sample.units?.includes(s))) return;
      if (quotes && usable && PROGRESS.test(tab.sample.rules.summary)) result.summary = tab.sample.rules.summary;
      // Of a command that ran, the rules say more than that the shell is ready.
      const nothing = sample.ran && ['working', 'idle'].includes(result.state) && NOTHING.test(result.summary);
      if (usable && !nothing && (quotes || consistent(sample, result))) publish(tab, { ...result, report: result.report ? withMeta(result.report, tab.sample.meta) : tab.sample.report, model }, sample);
      else if (usable) publishRules(tab);
      else if (tab.last?.error) publish(tab, { ...tab.last, error: undefined, retryAt: undefined });
    } catch (err) {
      if (tab.cancel.signal.aborted) return;
      if (tab.sample.needsModel) queued.add(tab);
      failed(tab, err);
    }
  }

  // Try again for as long as the tab is there, less and less often.
  function failed(tab, err) {
    const code = err.code ?? 'unknown';
    const bad = isBadAnswer(code);
    if (tab.failure !== code) journal('watcher.model.failed', { code, model, ...err.detail });
    tab.failures = tab.failure && isBadAnswer(tab.failure) === bad ? tab.failures + 1 : 1;
    tab.failure = code;
    const wait = Math.min(RETRY_MS * 2 ** Math.min(tab.failures - 1, 20), bad ? MAX_BAD_MS : MAX_OUTAGE_MS);
    tab.inferAt = code === 'config' ? Infinity : now() + wait;
    publishRules(tab);
  }

  function pump() {
    if (closed) return;
    for (const tab of dirty) {
      if (captures >= 2) break;
      if (!tab.capturing && now() >= tab.captureAt) void capture(tab);
    }
    if (inference) return;
    // What is on a screen now goes first, but not every time.
    const old = past.findIndex((p) => now() >= p.at);
    const live = [...queued].some((tab) => !tab.capturing && now() >= tab.inferAt);
    if (old >= 0 && (!live || !pastLast)) {
      pastLast = true;
      inference = wordPast(past.splice(old, 1)[0]).finally(() => {
        inference = null;
        pump();
      });
      return;
    }
    pastLast = false;
    for (const tab of queued) {
      if (tab.capturing || now() < tab.inferAt) continue;
      queued.delete(tab);
      inference = infer(tab).finally(() => {
        inference = null;
        pump();
      });
      break;
    }
  }

  async function wordPast(job) {
    const { sample } = job.entry;
    if (job.signal.aborted) return job.resolve(null);
    try {
      const { focus, anchor } = job.entry;
      const frame = { command: sample.command, text: focus?.join('\n') || sample.text };
      if (sample.certain) Object.assign(frame, { hint: sample.rules.summary, state: sample.rules.state });
      if (sample.units?.length) return job.resolve({ ...(await reportOf(sample, { model, port, signal: job.signal })), model });
      const result = await summarizeScreen(frame, { model, port, signal: job.signal, attempt: job.tries });
      if (!sample.certain && ['idle', 'working'].includes(result.state)) result.state = sample.rules.state;
      job.resolve(consistent(sample, result) && keepsAnchor(result.summary, anchor, sample.text) ? { ...result, model } : null);
    } catch (err) {
      if (job.signal.aborted) return job.resolve(null);
      if (err.code === 'EBUSY') past.unshift({ ...job, at: now() + 2000 });
      else if (isBadAnswer(err.code) && !job.tries) past.unshift({ ...job, tries: 1 });
      else job.resolve({ failure: err.code ?? 'unknown' });
    }
  }

  // Summarize what happened while nobody was watching: moments, the oldest
  // first, -> onEntry({ seq, at, state, summary, model }) in their order. The
  // rules word what the model does not get to, by number or by time.
  // `skip(entry)`: is it told already?
  async function summarizePast(moments, onEntry, { signal, forMs = 180_000, skip = () => false } = {}) {
    const entries = choosePast(moments).filter((entry) => !skip(entry));
    const until = now() + forMs;
    const worth = entries.filter((e) => e.sample.needsModel);
    const first = worth.filter((e) => e.state !== 'working').slice(-MAX_PAST_MODEL);
    const worded = new Set([...first, ...worth.filter((e) => e.state === 'working').slice(-(MAX_PAST_MODEL - first.length) || worth.length)]);
    let failures = 0;
    for (const entry of entries) {
      if (signal.aborted || closed) return;
      let said = null;
      if (model !== 'off' && worded.has(entry) && failures < 2 && now() < until) {
        const late = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, until - now()))]);
        said = await new Promise((resolve) => {
          past.push({ entry, signal: late, resolve, tries: 0, at: 0 });
          late.addEventListener('abort', () => resolve(null), { once: true });
          pump();
        });
        if (said?.failure) (failures++, (said = null));
        else if (said) failures = 0;
      }
      if (signal.aborted || closed) return;
      onEntry({ seq: entry.seq, at: entry.at, state: said?.state ?? entry.state, summary: said?.summary ?? entry.summary, report: said?.report ?? entry.report, model: said ? model : 'rules' });
    }
  }

  function sync(panes) {
    if (closed) return;
    const keys = new Set(panes.map((pane) => pane.key));
    for (const [key, tab] of tabs) {
      if (keys.has(key)) continue;
      tab.cancel.abort();
      tabs.delete(key);
      dirty.delete(tab);
      queued.delete(tab);
    }
    for (const pane of panes) {
      const tab = tabs.get(pane.key);
      if (!tab) {
        const entry = { pane, cancel: new AbortController(), version: 0, captureAt: 0, inferAt: 0, triedAt: 0, failures: 0, failure: undefined };
        tabs.set(pane.key, entry);
        dirty.add(entry);
        continue;
      }
      if (tab.pane.command !== pane.command || tab.pane.dead !== pane.dead) {
        tab.version++;
        dirty.add(tab);
        tab.captureAt = 0;
        tab.notice = undefined;
        if (!SHELL.test(pane.command)) tab.exit = undefined;
      }
      tab.pane = pane;
    }
    if (tabs.size && model !== 'off') release ??= retainOllama();
    else if (release) {
      release();
      release = undefined;
    }
    pump();
  }

  function activity(key, info) {
    const tab = tabs.get(key);
    if (!tab) return;
    dirty.add(tab);
    tab.notice = undefined;
    markers(tab, info.events ?? []);
    pump();
  }

  async function close() {
    closed = true;
    for (const tab of tabs.values()) tab.cancel.abort();
    tabs.clear();
    dirty.clear();
    queued.clear();
    for (const job of past.splice(0)) job.resolve(null);
    await inference;
    await release?.();
  }

  return { sync, activity, summarizePast, close };
}
