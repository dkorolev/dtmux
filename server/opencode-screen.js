// What `opencode run` left on the screen. It takes no messages: it prints what it
// does, says something at the end, and the shell is there again.
//
//   vm$ opencode run -m demo/some-model 'Fix the test.'
//   > build · some-model            before each step
//   ← Write fix.py                  a tool
//   $ python3 fix.py                a tool, too: nobody typed that at the shell
//   ...what it printed
//   > build · some-model
//   Fixed in `fix.py`.              what it says itself
//   vm$
//
// Everything told of it is quoted or is a tool that is there to see. Whether it
// did what was asked is for its own words to say.
import { stripVTControlCharacters } from 'node:util';
import { typedIn } from './agent-exit.js';
import { scrub } from './screen-text.js';
import { concise } from './watcher-ollama.js';

const MAX_TEXT = 128 * 1024;
const MAX = 240; // of a summary, as the page has it
const STEP = /^(?:[^\p{L}\p{N}\s>]+\s+)?>\s+(?:[^\p{L}\p{N}\s]+\s+)?[\w][\w-]{0,30}\s+[·•]\s+(?:[^\p{L}\p{N}\s]+\s+)?([\p{L}\p{N}][\w.:/@ -]{0,60})$/u;
const TOOL = /^(?:[→←✱⚙◇◈⇄✗✓│~]|[$%]) \S/;
const WRITES = /^← (?:Write|Edit|Patch|Create)\s+(\S.*?)(?:\s+(?:\[.*\]|·.*))?$/;
const WENT_WRONG = /^(?:✗ .*|(?:[A-Z]\w*)?Error\b.*|.*\b(?:rejected|denied|failed)\b.*)$/;
const ERROR = /^(?:✗ )?(?:Unexpected error|(?:[A-Z]\w*)?Error)(?::|$)/;
const LISTED = /^(?:[-*•] |\d+[.):] |\d+ (?=[`[{(\"\d-]))\s*/;
const PROMPT = /[$%#❯➜»λ]$/;
const BARE = /^[$%#]$/;
const FAILURE = /\b(?:[1-9]\d* (?:\w+ ){0,2}(?:failed|failing|failures?|errors?|mismatch(?:es|ed)?)|(?:could|did|does|do|is|are|was|were) not\b|(?:could|did|does|do|is|are|was|were)n['’]t\b|unable to|cannot|can['’]t|failed|incomplete)/i;
const SETTLED = /\b(?:fixed|resolved|corrected|no longer|now pass)/i;

// Does this line of a shell start `opencode run`? In a folder, or with variables.
export function startsRun(command) {
  return command.replace(/"[^"]*"|'[^']*'/g, '""').split(/&&|\|\||[;|]/).some((part) =>
    /^(?:\S*\/)?opencode(?: +-\S+(?:[ =][^\s-]\S*)?)* +run(?= |$)(?!.* (?:--help|-h)(?: |$))/.test(part.trim().replace(/^[({] */, '').replace(/^(?:(?:[A-Za-z_]\w*=\S*|exec|command|env|time) +)+/, '')));
}

const quiet = (s) => scrub(s).replace(/\s+/g, ' ').trim();
const named = (s) => `\`${quiet(s).replaceAll('`', '')}\``;
function toolText(line) {
  if (!/^\$ /.test(line)) return quiet(line.replace(/^\S+ /, ''));
  return named(concise(line.slice(2).replace(/\s*-?\s*<<.*$/, ''), 60));
}

// What it says in these lines: its first words, without the list or the output
// that follows, and what went wrong if they leave that out.
function saidIn(rows) {
  const lines = scrub(rows.join('\n')).split('\n').map((row) => row.trim().replace(/^#+ /, ''));
  const from = lines.findIndex((line) => line && !LISTED.test(line) && !/^```/.test(line));
  if (from < 0) return '';
  let end = from + 1;
  while (lines[end] && !LISTED.test(lines[end]) && !/^```/.test(lines[end])) end++;
  let text = lines.slice(from, end).join(' ').replace(/\s+/g, ' ');
  const listed = lines.slice(end).filter(Boolean);
  if (text.endsWith(':') && LISTED.test(listed[0] ?? '') && !/^\d+ [`[{"]/.test(listed[0])) text += ' ' + listed.slice(0, 2).map((line) => line.replace(LISTED, '').trim().replace(/[.;]$/, '')).join('; ') + '.';
  const wrong = FAILURE.test(text) ? null : listed.find((line) => FAILURE.test(line) && !/^\d+ [`[{"]/.test(line));
  return wrong ? `${concise(text, 90)} ${concise(wrong.replace(LISTED, ''), 90)}` : concise(text, 180);
}

// `text`: the screen, its broken rows joined. `prompt`: an empty prompt that was
// seen before. `inside`: OpenCode is in front, or was at the last look.
// -> null when the last thing there is not such a run, or
// { model, state, summary, over, followed }
//   over      the prompt is back
//   followed  and a command was typed after it, so that is what the tab did last
export function readRun(text, { prompt = '', inside = false, running = false, exit } = {}) {
  const rows = stripVTControlCharacters(text.slice(-MAX_TEXT)).split(/[\r\n]+?/).map((row) => row.trim().replace(/\s+/g, ' '));
  while (rows.length && !rows.at(-1)) rows.pop();
  if (!rows.length) return null;
  const steps = [];
  rows.forEach((row, i) => STEP.test(row) && steps.push(i));
  const isTool = (i) => {
    let above = i - 1;
    while (above >= 0 && !rows[above]) above--;
    return above >= 0 && STEP.test(rows[above]);
  };
  // A row that a narrow terminal broke may have the rest of it in the next.
  const typed = (i) => {
    if (/^[$%] /.test(rows[i]) && isTool(i)) return null;
    const command = /^\S{1,60}[$%#❯➜»λ] (\S.*)$/.exec(rows[i])?.[1];
    return typedIn([rows[i]]) ?? (command && startsRun(command) ? { command } : null);
  };
  const launches = (i) => {
    const command = typed(i)?.command;
    return command !== undefined && (startsRun(command) || (rows[i].length >= 40 && startsRun(command + (rows[i + 1] ?? ''))));
  };
  let launch = rows.length - 1;
  while (launch >= 0 && !launches(launch)) launch--;
  if (launch >= 0) prompt = rows[launch].slice(0, rows[launch].length - typed(launch).command.length).trim();
  else if (!PROMPT.test(prompt)) prompt = PROMPT.test(rows.at(-1)) && !running ? rows.at(-1) : '';

  // The prompt, empty or with something that is still being typed.
  const last = rows.at(-1);
  const waits = !running && last !== undefined && (last === prompt || (PROMPT.test(last) && !/\d%$/.test(last)));
  const typing = !running && !waits && prompt && !BARE.test(prompt) && last.startsWith(prompt + ' ') && rows.length - 1 !== launch;
  const over = Boolean(waits || typing);
  let end = over ? rows.length - 1 : rows.length;
  while (over && end > 0 && (rows[end - 1] === prompt || !rows[end - 1])) end--;

  const mine = steps.filter((i) => i > launch && i < end);
  const at = mine.at(-1);
  // Typed after it: at the same prompt, or at another one once it said its last.
  let next = -1;
  for (let i = launch + 1; i < end && next < 0; i++) {
    const own = prompt && rows[i].startsWith(prompt + ' ') && (!BARE.test(prompt) || (at !== undefined && i > at && !isTool(i) && !TOOL.test(rows.slice(at + 1, end).find(Boolean) ?? '')));
    if (own || (at !== undefined && i > at && /^\S*[\w)\]~]\S* ?[$#❯➜] \S/.test(rows[i]) && typed(i))) next = i;
  }
  if (launch < 0) {
    // Its command is out of sight. Something else that is still there, as `cat`,
    // may have printed all this.
    const other = at !== undefined && rows.slice(0, mine[0]).some((row) => prompt && !BARE.test(prompt) && row.startsWith(prompt + ' '));
    if (!mine.length || other || !(inside || (over && mine.length > 1))) return null;
  }
  const followed = next >= 0;
  if (followed && at > next) return null; // those steps are of what was typed there
  const stop = followed ? next : end;

  const wrote = [];
  for (const [n, i] of mine.entries()) {
    const until = mine[n + 1] ?? stop;
    for (let k = i + 1; k < until; k++) {
      if (!rows[k]) continue;
      if (/^[$%] /.test(rows[k]) || !TOOL.test(rows[k])) break; // its output, or words
      const file = WRITES.exec(rows[k])?.[1];
      if (!file) continue;
      let after = k + 1;
      while (after < until && !rows[after]) after++;
      const outcome = after < until ? rows[after] : '';
      if (!TOOL.test(outcome) && outcome) k = after;
      if (WENT_WRONG.test(outcome)) continue;
      const name = file.replace(/^.*\//, '');
      if (name && !wrote.includes(name)) wrote.push(name);
    }
  }
  const model = at === undefined ? undefined : quiet(STEP.exec(rows[at])[1]);
  const rest = rows.slice((at ?? launch) + 1, stop);
  const first = rest.find(Boolean) ?? '';
  const tool = TOOL.test(first) ? first : '';
  // Right after the command too, where its own rows can be broken.
  const problem = rest.find((row) => ERROR.test(row));
  const files = wrote.length > 2 ? `${wrote.length} files` : wrote.map(named).join(' and ');
  const wroteText = (said) => (files && !wrote.every((name) => said.includes(name)) ? ` wrote ${files} and` : '');
  if (at === undefined && !(problem && over)) return null;

  const said = tool || at === undefined ? '' : saidIn(rest);
  if (!over && !followed) {
    const now = said ? `It says: ${said}` : tool && !WRITES.test(tool) ? `Latest tool: ${toolText(tool)}.` : '';
    return { model, state: 'working', summary: concise(`OpenCode is running${said ? '' : ` with ${model}`}${files ? ` and wrote ${files}` : ''}. ${now}`, MAX), over: false, followed: false };
  }
  let state = 'idle';
  let summary;
  const bad = problem && (!said || ERROR.test(said));
  if (rest.at(-1) === '^C' || (rest.includes('^C') && !said)) summary = `OpenCode was interrupted.${files ? ` It wrote ${files}.` : ''}`;
  else if (bad) [state, summary] = ['error', `OpenCode${wroteText('')} stopped with an error: ${quiet(problem).replace(/^(?:✗ )?Error: ?/, '')}`];
  else if (said) {
    if (FAILURE.test(said) && /\b[1-9]\d* (?:\w+ ){0,2}(?:failed|failing|failures?|errors?|mismatch)/i.test(said) && !SETTLED.test(said)) state = 'error';
    summary = `OpenCode${wroteText(said)} reported: ${said}`;
  } else summary = `OpenCode ended${files ? ` and wrote ${files}` : ''}. It said nothing at the end${tool && !WRITES.test(tool) ? `, after the tool ${toolText(tool)}` : ''}.`;
  if (exit) [state, summary] = ['error', `OpenCode exited with exit code ${exit}. ${summary}`];
  return { model, state, summary: concise(summary, MAX), problem: bad ? quiet(problem) : null, over: true, followed };
}
