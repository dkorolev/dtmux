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
// The https settings of the last start whose config file was good.
export const HTTPS_FILE = path.join(STATE_DIR, 'https.json');

// ~/.dtmux is for this user alone. Create it that way, and put an older
// directory back to that if umask left it readable.
export function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  if ((fs.statSync(STATE_DIR).mode & 0o777) !== 0o700) fs.chmodSync(STATE_DIR, 0o700);
}

// Take away the group and other bits. A file that is already private stays
// as it is, including one the owner left read-only.
function keepMode(file) {
  try {
    const mode = fs.statSync(file).mode & 0o777;
    const next = mode & 0o700;
    if (mode !== next) fs.chmodSync(file, next);
  } catch {}
}

// A file only this user can read. The mode on write applies to a new file;
// chmod covers one that already existed with a wider mode.
export function writePrivate(file, data) {
  ensureStateDir();
  fs.writeFileSync(file, data, { mode: 0o600 });
  keepMode(file);
}

export function appendPrivate(file, data) {
  ensureStateDir();
  fs.appendFileSync(file, data, { mode: 0o600 });
}

export function keepPrivate(file) {
  keepMode(file);
}

// Tighten what is already in ~/.dtmux. Group and other bits are taken away.
// A file with an execute bit, such as a script of the user's, is left as it
// is. A private file keeps the owner bits it has, so a 0400 file stays 0400.
// recordings/ and pastes/ keep their own files; only the directory mode is
// set here.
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
      if (st.isDirectory()) fs.chmodSync(file, st.mode & 0o700);
      else if (st.isFile() && (st.mode & 0o111) === 0) fs.chmodSync(file, st.mode & 0o700);
    } catch {}
  }
}
