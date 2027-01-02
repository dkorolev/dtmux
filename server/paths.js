// Where dtmux keeps its runtime state: the pid file and the daemon log.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const STATE_DIR = process.env.DTMUX_STATE_DIR || path.join(os.homedir(), '.dtmux');
export const PID_FILE = path.join(STATE_DIR, 'dtmux.pid');
export const LOG_FILE = path.join(STATE_DIR, 'dtmux.log');
export const DEBUG_JOURNAL_FILE = path.join(STATE_DIR, 'debug-journal.jsonl');
// Tracked tabs: their recordings, and their summaries for good.
export const RECORDINGS_DIR = path.join(STATE_DIR, 'recordings');
// Written by a soft restart for the daemon that follows; read once, then removed.
export const HANDOVER_FILE = path.join(STATE_DIR, 'handover.json');

// ~/.dtmux is for this user alone. Create it that way, and put an older
// directory back to that if umask left it readable.
export function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  if ((fs.statSync(STATE_DIR).mode & 0o777) !== 0o700) fs.chmodSync(STATE_DIR, 0o700);
}

function keepMode(file, mode) {
  try {
    if ((fs.statSync(file).mode & 0o777) !== mode) fs.chmodSync(file, mode);
  } catch {}
}

// A file only this user can read. The mode on write applies to a new file;
// chmod covers one that already existed with a wider mode.
export function writePrivate(file, data) {
  ensureStateDir();
  fs.writeFileSync(file, data, { mode: 0o600 });
  keepMode(file, 0o600);
}

export function appendPrivate(file, data) {
  ensureStateDir();
  fs.appendFileSync(file, data, { mode: 0o600 });
}

export function keepPrivate(file) {
  keepMode(file, 0o600);
}

// Tighten what is already in ~/.dtmux. Directories become 0700. A file with
// an execute bit, such as a script of the user's, is left as it is. Other
// files, including leftover config backups, become 0600. recordings/ and
// pastes/ keep their own files; only the directory mode is set here.
export function tightenState() {
  try {
    ensureStateDir();
  } catch {
    return;
  }
  let names;
  try {
    names = fs.readdirSync(STATE_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(STATE_DIR, name);
    let st;
    try {
      st = fs.lstatSync(file);
    } catch {
      continue;
    }
    try {
      if (st.isDirectory()) fs.chmodSync(file, 0o700);
      else if (st.isFile() && (st.mode & 0o111) === 0) fs.chmodSync(file, 0o600);
    } catch {}
  }
}
