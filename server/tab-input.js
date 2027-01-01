// Gives a tab's prompt one reviewed line: one paste, then one Enter, each by a
// small script that tmux guards.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { shellQuote } from './agent-resume.js';
import { TMUX_BIN, quote, tmuxArgs } from './tmux-control.js';

const TIMEOUT_MS = 10_000;

// Run a script on this computer -> { code, out }.
export function runHere(script, { stdin = '' } = {}) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', script], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    const done = (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 255, out });
    };
    child.on('error', () => done(255));
    child.on('close', done);
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}
// -u: what tmux prints and takes is UTF-8 then, whatever the locale of this daemon is.
const HERE = [TMUX_BIN, '-u', ...tmuxArgs()];

// `guard`: a tmux format that is 1 while the target is still the same. tmux
// checks it and acts in one go. `input` undefined: press Enter.
// The text goes through stdin into a buffer with a name of its own, so the
// user's buffers and clipboard stay as they are, and all of it must be there:
// a connection that breaks half-way pastes nothing.
export function inputScript({ tmux = HERE, pane, guard, input, bracketed = true, buffer = `dtmux-${randomUUID()}` }) {
  if (!/^%\d+$/.test(pane) || !/^[\w-]+$/.test(buffer)) throw new Error('Not a target');
  const act = (command) => `said=$(t if-shell -F -t '${pane}' ${shellQuote(guard)} ${shellQuote(command)} 'display-message -p stale') || exit 4`;
  const lines = [`t() { ${tmux.map(shellQuote).join(' ')} "$@"; }`];
  if (input === undefined) lines.push(act(`send-keys -t ${pane} Enter`));
  else
    lines.push(
      `trap 't delete-buffer -b ${buffer} 2>/dev/null' EXIT`,
      `trap 'exit 1' HUP INT TERM`,
      `t load-buffer -b ${buffer} - || exit 3`,
      `[ $(t show-buffer -b ${buffer} | wc -c) -eq ${Buffer.byteLength(input)} ] || exit 3`,
      act(`paste-buffer ${bracketed ? '-p ' : ''}-d -b ${buffer} -t ${pane}`),
    );
  lines.push('if [ -z "$said" ]; then echo sent; else echo stale; fi');
  return lines.join('\n');
}

// -> 'sent', 'stale' (nothing was done) or 'unknown'. Never tried again.
export async function giveInput(run, options) {
  const { code, out } = await run(inputScript(options), { stdin: options.input ?? '' });
  const said = out.trim();
  if (code === 0 && (said === 'sent' || said === 'stale')) return said;
  return code === 3 ? 'stale' : 'unknown'; // 3: before it was pasted
}

// The keys of a tab on this computer, one press at a time. `format`: what has to
// stay the same about it. What tmux prints for `-u` is the same whatever the
// locale of this daemon is.
const NAME = /^(?:[A-Z][A-Za-z]{1,8}|BTab|F\d{1,2}|C-[a-z\\\]])$/;
// `char`: one printable character instead of a named key.
export function pressScript({ tmux = HERE, pane, guard, key, char, screen = false }) {
  if (!/^%\d+$/.test(pane) || (char === undefined ? !NAME.test(key) : !/^[!-~]$/.test(char))) throw new Error('Not a key');
  const command = `send-keys -t ${pane} ${char === undefined ? key : `-l -- ${quote(char)}`}`;
  return [
    `t() { ${tmux.map(shellQuote).join(' ')} "$@"; }`,
    // Right before the key, the screen is still the one that was looked at.
    ...(screen ? [`want=$(cat)`, `have=$(t capture-pane -p -t '${pane}') || exit 3`, `[ "$want" = "$have" ] || { echo stale; exit 0; }`] : []),
    `said=$(t if-shell -F -t '${pane}' ${shellQuote(guard)} ${shellQuote(command)} 'display-message -p stale') || exit 4`,
    'if [ -z "$said" ]; then echo sent; else echo stale; fi',
  ].join('\n');
}
export const isLine = (text) => typeof text === 'string' && text.length > 0 && text.length <= 200 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(text);
export function makeKeyboard({ run = runHere, format, tmux = HERE }) {
  const full = `${format}\t#{cursor_x}\t#{cursor_y}`;
  return {
    // -> { identity, x, y, rows, ink }: the screen without its scrollback, or
    // null. `ink` changes when only a color does.
    async look(pane) {
      if (!/^%\d+$/.test(pane)) return null;
      const t = tmux.map(shellQuote).join(' ');
      const { code, out } = await run(`${t} display-message -p -t '${pane}' ${shellQuote(full)} && ${t} capture-pane -p -e -t '${pane}' | cksum && ${t} capture-pane -p -t '${pane}'`);
      if (code !== 0) return null;
      const [head, ink, ...rows] = out.replace(/\n+$/, '').split('\n');
      const [identity, x, y] = head.split('\t');
      return /^\d+$/.test(x) && /^\d+$/.test(y) ? { identity, x, y, rows, ink } : null;
    },
    // `at`: what look() said. `exact`: not one character of the screen may have
    // changed. `still`: the cursor may not have moved. -> 'sent', 'stale' (nothing was pressed) or 'unknown'.
    async press(pane, at, { key, char, text }, { exact = false, still = true } = {}) {
      const guard = still ? `#{==:${format}|#{cursor_x}|#{cursor_y},${at.identity}|${at.x}|${at.y}}` : `#{==:${format},${at.identity}}`;
      // More than a key goes the way of a line, through stdin and a buffer of its
      // own, and not as an argument that others can read. It counts as typed.
      if (text !== undefined) {
        if (!isLine(text)) throw new Error('Not a line');
        return giveInput(run, { tmux, pane, guard, input: text, bracketed: false });
      }
      const { code, out } = await run(pressScript({ tmux, pane, guard, key, char, screen: exact }), { stdin: exact ? at.rows.join('\n') : '' });
      const said = out.trim();
      return code === 0 && (said === 'sent' || said === 'stale') ? said : code === 3 ? 'stale' : 'unknown';
    },
  };
}
