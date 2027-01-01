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
