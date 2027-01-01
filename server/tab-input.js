// Gives a tab's prompt one reviewed line: one paste, then one Enter, each by a
// small script that tmux guards.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { shellQuote } from './agent-resume.js';
import { TMUX_BIN, tmuxArgs } from './tmux-control.js';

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
export function inputScript({ tmux = HERE, pane, guard, input, buffer = `dtmux-${randomUUID()}` }) {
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
      act(`paste-buffer -p -d -b ${buffer} -t ${pane}`),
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
