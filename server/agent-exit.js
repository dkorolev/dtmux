// How a coding agent's session ended, from what is left on the screen: the
// line it prints when you leave it, and the command typed after that.
// `command` in a hint names the session. It is for the person at this tab
// only: never put it in a summary, a model's prompt or the log.
import { agentOf } from './pane-info.js';

const HEADERS = [
  [/^Resume this session with:\s*/i, 'Claude Code'],
  [/^(?:To reconnect, run|To continue this session, run):?\s*/i, 'Codex'],
  [/^(?:To resume this session:|To resume the previous conversation use)\s*/i, 'Cursor Agent'],
];
const RESUME = /^(?:[A-Za-z_]\w*=\S* )*(?:claude|codex|cursor[- ]agent|agent(?:-local)?) (?:.* )?(?:--resume|-r|resume)(?:[ =]|$)/;
const MOST_LINES = 4; // the command wraps in a narrow terminal

// The hint that ends right before line `end`, or null.
export function hintBefore(lines, end = lines.length) {
  for (let i = end - 1; i >= 0 && i >= end - 1 - MOST_LINES; i--) {
    const header = HEADERS.find(([re]) => re.test(lines[i]));
    if (!header) continue;
    const parts = [lines[i].replace(header[0], ''), ...lines.slice(i + 1, end)].filter(Boolean);
    // Only the parts of a wrapped command, not something said after it: once
    // it says "resume", the rest of an ID.
    const said = parts.findIndex((part) => /(?:^|\s)(?:--resume(?:=\S*)?|-r|resume)(?:\s|$)/.test(part));
    const rest = parts.slice(said + 1);
    if (said < 0 || rest.some((part) => !/^(?=.*\d)[\da-f-]+$/i.test(part))) return null;
    const start = parts.slice(0, said + 1).join(' ');
    const command = start + (/(?:--resume|-r|resume)$/.test(start) && rest.length ? ' ' : '') + rest.join('');
    if (!RESUME.test(command) || !/(?:--resume|-r|resume)(?:[ =][\w-]+)?$/.test(command)) return null;
    return { agent: header[1], command, start: i, disconnected: header[1] === 'Codex' && /^Disconnected\b/.test(lines[i - 1] ?? '') };
  }
  return null;
}

// The last command typed at a shell's prompt -> { at, command }, or null.
// `prompt`: the empty prompt on the screen, if there is one.
const PROMPTS = [/^(?:.{1,100}?\s)?[$%❯➜] (?=\S)/, /^[\w.-]+@[\w.-]+:\S*? ?[$#] (?=\S)/];
const AGENT_LINE = /^[⏺•⎿✻■∷│└›·]/; // drawn by an agent, also when it quotes a command
export function typedIn(lines, prompt = '') {
  for (let at = lines.length - 1; at >= 0; at--) {
    const line = lines[at];
    if (/^% Total /.test(line) || AGENT_LINE.test(line)) continue;
    if (prompt && line.startsWith(prompt + ' ')) return { at, command: line.slice(prompt.length + 1) };
    // What a user said to Claude Code, at a shell with another prompt.
    if (prompt && !/[❯➜]/.test(prompt) && /^❯ /.test(line)) continue;
    const m = PROMPTS.map((re) => re.exec(line)).find(Boolean);
    // The first mark is the prompt's: "$ echo $ x" was typed after it.
    if (m) return { at, command: line.slice(m[0].length) };
  }
  return null;
}

// Session IDs and well-known kinds of keys, in lines that a narrow terminal may
// have cut anywhere, become "[id]" and "[redacted]". There are as many lines
// after it.
const WHOLE = /(?<![\da-f-])[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}(?![\da-f])/gi;
const PART = /(?<![\w-])[\da-f]{0,8}-(?:[\da-f]{4}-){1,3}[\da-f]{12}(?![\da-f])|(?<![\w-])[\da-f]{8}-[\da-f]{4}-[\da-f-]*$/gi;
const KEY = /(?<!\w)(?:(?:sk-|gh[opusr]_|github_pat_|xox[baprs]-|glpat-|AKIA|ASIA|AIza)[\w-]{12,}|(?:npm_|hf_)[A-Za-z\d]{30,})/g;
export function withoutIds(lines) {
  const ids = lines.map((line) => line.replace(WHOLE, '[id]'));
  return across(across(ids, WHOLE, '[id]').map((line) => line.replace(PART, '[id]')), KEY, '[redacted]');
}
// Replace what starts in one row and can end in one of the next.
function across(lines, pattern, by) {
  const out = [...lines];
  for (let i = 0; i < out.length; i++) {
    for (;;) {
      const rows = out.slice(i, i + 6);
      const m = [...rows.join('').matchAll(pattern)].find((found) => found.index < rows[0].length);
      if (!m) break;
      let from = 0;
      rows.forEach((row, k) => {
        const [a, b] = [Math.max(0, m.index - from), Math.min(row.length, m.index + m[0].length - from)];
        from += row.length;
        if (a < b) out[i + k] = row.slice(0, a) + by + row.slice(b);
      });
    }
  }
  return out;
}

// The session in a hint -> { agent, input }, or null unless it is exactly what
// that agent prints. The screen is not to be trusted: only the ID is taken from
// it, and the command around it is ours, without flags or variables.
const ID = '([\\da-f]{8}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{12})';
const VARS = '^(?:[A-Za-z_]\\w*=[\\w@%+=:,./-]* )*';
const FLAGS = '(?: -[\\w@%+=:,./" -]*)?';
const SESSIONS = {
  'Claude Code': [new RegExp(`${VARS}claude${FLAGS} (?:--resume[ =]|-r )${ID}$`), (id) => `claude --resume ${id}`],
  Codex: [new RegExp(`${VARS}codex${FLAGS} resume ${ID}$`), (id) => `codex resume ${id}`],
  'Cursor Agent': [new RegExp(`${VARS}(?:cursor[- ]agent|agent(?:-local)?)${FLAGS} --resume[ =]${ID}$`), (id) => `cursor-agent --resume=${id}`],
};
export function sessionOf(hint) {
  const [pattern, input] = SESSIONS[hint.agent];
  const id = pattern.exec(hint.command)?.[1];
  return id ? { agent: hint.agent, input: input(id) } : null;
}

// Did an agent print this hint, as it left? Something may only show such a
// line: `cat notes.md`. A launcher can have any name, `c` say, but gets no
// arguments then, and the hint must be a real one.
const PRINTS = /^(?:history|fc|pbpaste|dmesg|last|env|set|alias|cat|less|more)$/;
const SHOWS = /^(?:cat|bat|less|more|head|tail|grep|rg|sed|awk|echo|printf|git|curl)\b/;
export function isGenuine(hint, lines, prompt) {
  let above = lines.slice(0, hint.start);
  for (;;) {
    const from = typedIn(above, prompt);
    if (!from || startsAgent(from.command)) return true;
    const last = from.command.replace(/^(?:cd(?: (?:"[^"]*"|'[^']*'|[^\s;&|]+))? *(?:&&|;) *)+/, '');
    if (/^[\w.-]{1,30}$/.test(last) && !PRINTS.test(last) && sessionOf(hint)) return true;
    // "❯" can be both a shell's prompt and what Claude Code puts before a
    // request. With an agent's lines under it, it is a request.
    if (SHOWS.test(last) || !/^❯ /.test(above[from.at]) || !above.slice(from.at + 1).some((line) => AGENT_LINE.test(line))) return false;
    above = above.slice(0, from.at);
  }
}

// Does this command start an agent's session, and not only name one or ask it
// something? `cd dir && codex`, `A=1 ./claude --continue`, `npx codex`.
export function startsAgent(command) {
  for (const part of command.replace(/"[^"]*"|'[^']*'/g, '""').split(/&&|\|\||[;|]/)) {
    const words = part.trim().replace(/^(?:(?:[A-Za-z_]\w*=\S*|exec|command|env|npx|bunx|node) +)+/, '');
    const agent = agentOf(words.split(' ')[0]);
    if (agent && !/\s(?:--version|-v|--help|-h|-p|--print|mcp|config|doctor|update|login|logout|exec|plugin)(?:\s|$)/.test(words)) return agent;
  }
  return null;
}

export const SUSPENDED = /\bsuspended\b|^\[\d+\]\S*\s+Stopped\b/;

export function exitText({ agent, resume, disconnected }) {
  if (disconnected) return `${agent} disconnected. You can resume this session.`;
  return `${agent} exited.${resume ? ' You can resume the session.' : ''}`;
}

// "Resume the coding agent", and nothing more or else: -> { agent } with the
// one it names, or null for any. Not a request like that: undefined.
// It may say that this one just ended, which is the one meant anyway.
const OVER = '(?:terminated|ended|closed|exited|stopped|quit|finished|left|disconnected|interrupted|killed|crashed)';
const THAT_ENDED = `(?: (?:(?:that|which) )?(?:(?:was |has |has been |had |got )?(?:just |recently )?(?:been )?${OVER}|(?:i|we)(?:['’]ve| have| had)? ?(?:just |recently )?${OVER})(?: (?:just now|a moment ago))?)?`;
const ASKED = new RegExp(
  '^(?:please |(?:can|could) you (?:please )?)?(?:resume|continue|reopen|go back to|return to) ' +
  `(?:(?:the|my|this|that|last|latest|previous|recent|coding|(?:(?:just|recently)[ -])?${OVER}) )*` +
  "(?:(claude(?: code)?|codex|cursor(?: agent)?)(?:['’]s)?(?: (?:coding )?(?:agent|session|conversation|cli))?|(?:ai )?agent(?:['’]s)?(?: session| conversation)?|session|conversation)" +
  `${THAT_ENDED}(?: (?:again|now|here|please|in this tab|where (?:i|we|it) left off))*[ .!?]*$`, 'i');
export function resumeAsked(instruction) {
  const m = ASKED.exec(instruction.trim().replace(/\s+/g, ' '));
  if (!m) return undefined;
  const name = m[1]?.toLowerCase();
  return { agent: !name ? null : name.startsWith('claude') ? 'Claude Code' : name === 'codex' ? 'Codex' : 'Cursor Agent' };
}

// The hints on a screen, the newest first: { agent, start, end, session }.
// `lines` ends before the empty prompt.
function hintsIn(lines, prompt) {
  const found = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!HEADERS.some(([re]) => re.test(lines[i]))) continue;
    let best = null;
    for (let end = i + 1; end <= Math.min(lines.length, i + 1 + MOST_LINES) && !best?.session; end++) {
      const hint = hintBefore(lines, end);
      if (hint?.start === i) best = { ...hint, end, session: sessionOf(hint) };
    }
    if (best) found.push({ ...best, genuine: isGenuine(best, lines, prompt) });
  }
  return found;
}

// The command that resumes the agent that was in this shell last, or the last
// `wanted` one -> { input, exit }: its line, and that it exited, in words. Null
// when the screen does not say which.
export function resumeFrom(lines, prompt, wanted) {
  for (const hint of hintsIn(lines, prompt)) {
    if (!hint.genuine || (wanted && hint.agent !== wanted)) continue;
    // Another was started since, or the hint is from a machine that was left.
    const since = lines.slice(hint.end);
    const other = since.some((line) => {
      const agent = startsAgent(typedIn([line], prompt)?.command ?? '');
      return (agent && (!wanted || agent === wanted)) || /^Connection to \S+ closed\b/.test(line);
    });
    return other || !hint.session ? null : { input: hint.session.input, exit: exitText({ agent: hint.agent, disconnected: false }) };
  }
  return null;
}

// The screen with each hint in words that name no session.
export function withoutHints(lines, prompt) {
  const out = [...lines];
  for (const { agent, start, end } of hintsIn(lines, prompt)) out.splice(start, end - start, `[${agent} exited. Its session can be resumed.]`);
  return out;
}

// Claude Code's list of sessions to resume, by its controls: the title, the
// search field right under it, and the keys below it. A narrow terminal wraps
// those within words, so they are compared without any spaces.
const bare = (row) => row.replace(/[│┃╭╮╰╯─━\s]/g, '');
const KEYS = /enterto\w.*escto(?:close|cancel|goback|clear)[.)]*$/i;
const MAX_KEYS = 16; // rows that they can take
const TURN = /^[⏺✻●]/;
export const endsInKeys = (rows) => KEYS.test(rows.map(bare).filter(Boolean).slice(-MAX_KEYS).join(''));

// The keys of such a list from row `from` on -> { start, end }, or null.
// `top`: the rows start here, and maybe within the keys. A narrow one leaves out
// some of them, "enter to resume" first.
function pickerKeys(rows, from, top) {
  for (let start = from; start < rows.length; start++) {
    const whole = /^(?:↑\/?↓|spacetopreview)/i.test(rows[start]);
    if (!whole && !(top && start === from)) continue;
    let keys = '';
    for (let end = start; end < Math.min(rows.length, start + MAX_KEYS) && !TURN.test(rows[end]); end++) {
      keys += rows[end];
      if (whole ? /(?:entertoresume|spacetopreview).*esctoclose[.)]*$/i.test(keys) || (/entertoresume/i.test(keys) && keys.endsWith('…')) : /^(?!.*❯).*(?:ctrl\+|resume|rename|archive).*esctoclose[.)]*$/i.test(keys)) return { start, end };
    }
  }
  return null;
}
const pickerTitle = (rows, from) => rows.findIndex((row, i) => i >= from && /^Resumesession.{0,40}$/i.test(row) && rows.slice(i + 1).filter(Boolean).slice(0, 3).some((next) => next.startsWith('⌕')));

// Codex's: its title, a filter and a search field, and at the bottom of the
// screen "2 / 4 · 100%" over its keys -> { start, end, open }, or null.
function codexList(rows, from = 0) {
  const start = rows.findIndex((row, i) => i >= from && /^(?:Resume|Fork)aprevioussession$/i.test(row) && rows.slice(i + 1).filter(Boolean).slice(0, 4).some((next) => /^(?:Filter:|Typetosearch|Search)/i.test(next)));
  if (start < 0) return null;
  const count = rows.findIndex((row, i) => i > start && /^\d+\/\d+·\d+%$/.test(row));
  if (count < 0) return { start, end: rows.length - 1, open: false };
  let end = count;
  while (end + 1 < rows.length && /⌃|↑\/?↓|^enter/i.test(rows[end + 1])) end++;
  return { start, end, open: end > count && rows.slice(end + 1).every((row) => !row) };
}

// Is it what the screen shows now? `rows`: the screen alone, no scrollback.
export function isSessionPicker(rows, agent = 'Claude Code') {
  if (agent === 'Codex') return Boolean(codexList(rows.map(bare))?.open);
  if (agent !== 'Claude Code') return false;
  const lines = rows.map(bare).filter(Boolean);
  if (pickerTitle(lines, 0) >= 0 && /esctoclose[.)]*$/i.test(lines.slice(-MAX_KEYS).join(''))) return true;
  for (let from = 0, keys; (keys = pickerKeys(lines, from, false)); from = keys.end + 1) if (keys.end === lines.length - 1) return true;
  return false;
}

// Which rows are of such a list, also when it is closed and has scrolled up:
// titles of other work, and what was searched for. What is above the keys of
// one without a title is all taken for its rows, and what is below a title
// without keys, up to the next turn.
export function pickerRows(rows) {
  const lines = rows.map(bare);
  const mine = new Set();
  for (let from = 0, list; (list = codexList(lines, from)); from = list.end + 1) for (let i = list.start; i <= list.end; i++) mine.add(i);
  for (let from = 0; from < lines.length; ) {
    const title = pickerTitle(lines, from);
    const keys = pickerKeys(lines, from, from === 0);
    if (title < 0 && !keys) break;
    const start = title >= 0 && (!keys || title < keys.start) ? title : from;
    let end = keys?.end;
    if (!keys) {
      const turn = lines.findIndex((line, i) => i > title && TURN.test(line));
      end = turn < 0 ? lines.length - 1 : turn - 1;
    }
    for (let i = start; i <= end; i++) mine.add(i);
    from = end + 1;
  }
  return mine;
}
export function withoutPickers(rows) {
  const mine = pickerRows(rows);
  return mine.size ? rows.filter((_, i) => !mine.has(i)) : rows;
}
// `here`: in a tab where dtmux can press the keys, see key-run.js.
export const pickerText = (agent, here = true) => `${agent} is waiting for you to choose a session to resume.${here ? ' You can say which in an instruction, such as “open the latest”.' : ''}`;
