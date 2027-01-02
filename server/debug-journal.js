// Structured JSONL debug journal in STATE_DIR (~/.dtmux/debug-journal.jsonl).
// Captures daemon lifecycle, tmux control-mode protocol anomalies, tab state
// transitions, WebSocket events, and uncaught exceptions so issues (such as
// disappeared tabs after a reboot or during a session) can be diagnosed.
import fs from 'node:fs';
import path from 'node:path';
import { DEBUG_JOURNAL_FILE, keepPrivate } from './paths.js';

// Off unless DTMUX_DEBUG_JOURNAL is 1, true, or on. Page reloads and client
// logs still show in the browser console and in ~/.dtmux/dtmux.log.
export const DEBUG_JOURNAL_DEFAULT = false;

// Keep disk usage bounded (~20 MiB max: active file + one rotated backup).
export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const ROTATE_CHECK_EVERY = 200;

let writesSinceCheck = 0;
let seq = 0;
let processHandlersInstalled = false;

export function isDebugJournalEnabled() {
  const raw = process.env.DTMUX_DEBUG_JOURNAL;
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  if (raw === '1' || raw === 'true' || raw === 'on') return true;
  return DEBUG_JOURNAL_DEFAULT;
}

export function errorInfo(err) {
  if (!err) return null;
  if (err instanceof Error) {
    const out = { name: err.name, message: err.message };
    if (err.code !== undefined) out.code = String(err.code);
    if (err.stack) out.stack = String(err.stack).slice(0, 4000);
    return out;
  }
  return { message: String(err).slice(0, 1000) };
}

export function memoryStats() {
  const m = process.memoryUsage();
  return {
    uptimeSec: Math.round(process.uptime()),
    rssMb: Math.round(m.rss / (1024 * 1024)),
    heapUsedMb: Math.round(m.heapUsed / (1024 * 1024)),
  };
}

function maybeRotate(file, maxBytes) {
  try {
    const stat = fs.statSync(file);
    if (stat.size >= maxBytes) {
      const rotated = file.replace(/\.jsonl$/, '.1.jsonl');
      fs.renameSync(file, rotated === file ? `${file}.1` : rotated);
      keepPrivate(rotated === file ? `${file}.1` : rotated);
    }
  } catch {
    // Missing file or transient stat/rename error: ignore so journaling never disrupts dtmux.
  }
}

export function journal(event, data = {}, { file = DEBUG_JOURNAL_FILE, maxBytes = DEFAULT_MAX_BYTES, forceRotateCheck = false } = {}) {
  if (!isDebugJournalEnabled()) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (forceRotateCheck || ++writesSinceCheck >= ROTATE_CHECK_EVERY) {
      writesSinceCheck = 0;
      maybeRotate(file, maxBytes);
    }
    const line = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, seq: ++seq, event, ...data }) + '\n';
    fs.appendFileSync(file, line, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function installProcessErrorJournal(log = console.error) {
  if (processHandlersInstalled) return;
  processHandlersInstalled = true;
  process.on('uncaughtException', (err, origin) => {
    const info = errorInfo(err);
    journal('daemon.uncaughtException', { origin, error: info });
    try {
      log(`uncaughtException (${origin}): ${err?.stack || err?.message || err}`);
    } catch {}
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    const info = errorInfo(reason);
    journal('daemon.unhandledRejection', { error: info });
    try {
      log(`unhandledRejection: ${reason?.stack || reason?.message || reason}`);
    } catch {}
  });
  process.on('exit', (code) => {
    journal('daemon.exit', { code });
  });
}
