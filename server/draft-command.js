// The line that an instruction becomes can be written by a program of the
// user's own choosing, named in ~/.dtmux.yaml:
//
//   instructions:
//     command: my-model --quiet    # gets the request on its standard input
//     name: my model               # what the page calls it
//
// The program prints its answer and exits. dtmux knows nothing else about it.
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import { parseDocument } from 'yaml';
import { CONFIG_PATH } from './config.js';

const FIELDS = ['command', 'name'];
const plain = (v, most) => typeof v === 'string' && v.trim() !== '' && v.length <= most && !/[\p{Cc}]/u.test(v);

// For config.js: problems, or null.
export function checkInstructions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'must be a mapping with "command"';
  const problems = [];
  for (const key of Object.keys(value)) if (!FIELDS.includes(key)) problems.push(`${key}: unknown key (allowed: ${FIELDS.join(', ')})`);
  if (!plain(value.command, 2000)) problems.push('command: must be one line, the program to run');
  if (value.name !== undefined && !plain(value.name, 60)) problems.push('name: must be one short line');
  return problems.length ? problems : null;
}

// -> { command, name }, or null when none is set. Only this one setting is read
// and checked, so that something wrong elsewhere in the file does not take it
// away. One that is wrong itself counts as none.
export function drafterNow(file = CONFIG_PATH) {
  try {
    const set = parseDocument(fs.readFileSync(file, 'utf8'), { uniqueKeys: true }).toJS()?.instructions;
    if (set === undefined || set === null || checkInstructions(set)) return null;
    return { command: set.command.trim(), name: set.name?.trim() || 'your own program' };
  } catch {
    return null;
  }
}

export const ANSWER_MS = 45_000;
const MOST = 64 * 1024;

// -> what it printed. Throws an Error with `code`: 'ENOENT' (it could not be
// started), 'ETIMEDOUT', 'ABORT_ERR', or 'EFAILED' (it ended badly, or said nothing).
export function askCommand({ command, prompt, signal, timeout = ANSWER_MS, env = process.env }) {
  return new Promise((resolve, reject) => {
    const fail = (code, message) => reject(Object.assign(new Error(message), { code }));
    if (signal?.aborted) return fail('ABORT_ERR', 'stopped');
    const child = spawn('/bin/sh', ['-c', command], { cwd: os.tmpdir(), env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    let out = '';
    let ended = null;
    // Its children, too.
    const end = (why) => {
      ended ??= why;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    };
    const timer = setTimeout(() => end('ETIMEDOUT'), timeout);
    const onAbort = () => end('ABORT_ERR');
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.length > MOST) end('EFAILED');
    });
    child.stdin.on('error', () => {});
    child.on('error', () => end('ENOENT'));
    child.on('close', (status) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (ended) return fail(ended, ended === 'ETIMEDOUT' ? 'no answer in time' : 'stopped');
      if (status === 127 || status === 126) return fail('ENOENT', 'it could not be started');
      if (status !== 0 || !out.trim()) return fail('EFAILED', 'it gave no answer');
      resolve(out);
    });
    child.stdin.end(prompt);
  });
}

// What went wrong, for the page.
export function commandProblem(code, name) {
  if (code === 'ENOENT') return `${name} could not be started. Check "instructions" in ~/.dtmux.yaml.`;
  if (code === 'ETIMEDOUT') return `${name} did not answer in time. Try again.`;
  return `${name} gave no answer. Try again.`;
}
