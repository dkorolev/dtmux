// Every summary of every tracked tab, kept for good.
//
//   ~/.dtmux/recordings/<dtmux ID>/summaries.jsonl  { at, state, summary, model, rec?, event?, report?, span?, moment?, screen?, seen?, source? }
//   ~/.dtmux/recordings/<dtmux ID>/tab.json         { id, name, cwd, session, at }
//
// The daemon appends and nothing rewrites or deletes: not a rotated or pruned
// recording, not a closed or forgotten tab. `model` is "rules" or the model
// that wrote the text; `rec` names the recording beside the file.
// `moment` numbers what a remote machine noted, `screen` is a hash of it
// and `seen` its time, in ms on that machine's clock.
// `source` is a hash of what a summary of it was told from live.
// `span` is when the step was, { from, to } in ms, see steps.js.
import fs from 'node:fs';
import path from 'node:path';

export const TAB_ID = /^[\w-]{1,64}$/;
const { O_APPEND, O_CREAT, O_RDONLY, O_RDWR, O_NOFOLLOW = 0 } = fs.constants;
const CHUNK = 64 * 1024;
const MAX_LINE = 1024 * 1024; // longer is damage, not a summary
const MAX_WAITING = 10_000; // summaries held per tab once writing has failed
const summariesFile = (root, id) => path.join(root, id, 'summaries.jsonl');
const tabFile = (root, id) => path.join(root, id, 'tab.json');

function parse(line) {
  try {
    const e = JSON.parse(line);
    return typeof e?.summary === 'string' && Number.isFinite(e.at) && Math.abs(e.at) <= 8.64e15 ? e : null;
  } catch {
    return null; // cut off by a crash or a full disk
  }
}

// Appends, in order, and tries again later what could not be written.
export class SummaryLog {
  // `onError(id, message)` when a tab's summaries are not being saved, with
  // null once they are again.
  constructor(root, onError = () => {}) {
    this.root = root;
    this.onError = onError;
    this.waiting = new Map(); // id -> { lines, lost, busy, failed }
  }

  // Is something not written yet?
  get busy() {
    return this.waiting.size > 0;
  }
  errorOf(id) {
    return this.waiting.get(id)?.failed || null;
  }
  _fail(id, w, message) {
    if (message === w.failed) return;
    w.failed = message;
    this.onError(id, message);
  }

  append(id, entry) {
    if (!TAB_ID.test(id)) return;
    let w = this.waiting.get(id);
    if (!w) this.waiting.set(id, (w = { lines: [], lost: 0, busy: null, failed: '', tried: { ino: 0, end: 0, lines: 0, bytes: 0 } }));
    if (!w.failed || w.lines.length < MAX_WAITING) w.lines.push(JSON.stringify(entry) + '\n');
    else w.lost++;
    if (!w.failed) void this._drain(id, w);
  }

  // Write what is waiting, trying again what failed.
  async flush() {
    await Promise.all([...this.waiting].map(([id, w]) => this._drain(id, w)));
  }

  _drain(id, w) {
    w.busy ??= this._write(id, w).finally(() => (w.busy = null));
    return w.busy;
  }

  async _write(id, w) {
    try {
      while (w.lines.length) await this._batch(id, w);
      this.waiting.delete(id);
      if (w.failed) this.onError(id, w.lost ? `${w.lost} were lost while they could not be written` : null);
    } catch (err) {
      this._fail(id, w, err.message);
    }
  }

  // A line leaves the queue only once it is synced. After a failure go on
  // where the last try stopped: readers may have seen what is there already,
  // so nothing is written over or a second time.
  async _batch(id, w) {
    const file = summariesFile(this.root, id);
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const fh = await fs.promises.open(file, O_APPEND | O_CREAT | O_RDWR | O_NOFOLLOW, 0o600);
    try {
      const { size, mode, ino } = await fh.stat();
      if (mode & 0o077) await fh.chmod(0o600);
      const { tried } = w;
      if (tried.ino !== ino || size < tried.end) tried.lines = tried.bytes = 0; // another file
      else if (size !== tried.end) tried.bytes = 0; // half a line, and then someone else's
      Object.assign(tried, { ino, end: size });
      // After half a line that is not ours to finish, start on a new one.
      if (size && !tried.bytes && (await fh.read(Buffer.alloc(1), 0, 1, size - 1)).buffer[0] !== 10) tried.end += (await fh.write('\n')).bytesWritten;
      while (tried.lines < w.lines.length) {
        const line = Buffer.from(w.lines[tried.lines]);
        const { bytesWritten } = await fh.write(line, tried.bytes, line.length - tried.bytes);
        if (!bytesWritten) throw new Error('The disk took only part of a summary');
        tried.end += bytesWritten;
        tried.bytes += bytesWritten;
        if (tried.bytes < line.length) continue;
        tried.lines++;
        tried.bytes = 0;
      }
      const written = tried.lines;
      await fh.sync();
      w.lines.splice(0, written);
      tried.lines = 0;
    } finally {
      await fh.close();
    }
  }
}

// What a closed tab is still known by.
export function writeTab(root, tab) {
  const file = tabFile(root, tab.id);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(tab) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// A regular file in a real directory of `root`; never through a symlink.
async function openIn(root, id, name) {
  if (!TAB_ID.test(id)) throw new Error('Invalid tab ID');
  const dir = path.join(root, id);
  if (!(await fs.promises.lstat(dir)).isDirectory()) throw new Error('Not a tab');
  const fh = await fs.promises.open(path.join(dir, name), O_RDONLY | O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0));
  if ((await fh.stat()).isFile()) return fh;
  await fh.close();
  throw new Error('Not a file');
}

export async function readTab(root, id) {
  let fh;
  try {
    fh = await openIn(root, id, 'tab.json');
    const buf = Buffer.alloc(CHUNK);
    const { bytesRead } = await fh.read(buf, 0, CHUNK, 0);
    const tab = JSON.parse(buf.toString('utf8', 0, bytesRead));
    return tab && typeof tab === 'object' ? tab : {};
  } catch {
    return {}; // from before tabs were described
  } finally {
    await fh?.close();
  }
}

// Tabs with a history, the last written to first: [{ id, at }].
export async function listTabs(root) {
  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  const tabs = [];
  for (const e of entries) {
    if (!e.isDirectory() || !TAB_ID.test(e.name)) continue;
    const st = await fs.promises.lstat(summariesFile(root, e.name)).catch(() => null);
    if (st?.isFile() && st.size) tabs.push({ id: e.name, at: Math.trunc(st.mtimeMs) });
  }
  return tabs.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
}

// Whole lines of `fh` as { start, end, line }, from the one ending at `end`
// back to the first. A line too long to be a summary comes as null.
async function* backwards(fh, end) {
  let pos = end;
  let rest = Buffer.alloc(0);
  let skipTo = null; // the end of a line that is being skipped
  while (pos > 0) {
    const chunk = Buffer.alloc(Math.min(CHUNK, pos));
    const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos - chunk.length);
    if (bytesRead < chunk.length) throw new Error('The history changed while it was read');
    pos -= chunk.length;
    let buf = rest.length ? Buffer.concat([chunk, rest]) : chunk;
    let stop = buf.length;
    for (;;) {
      const nl = stop >= 2 ? buf.lastIndexOf(10, stop - 2) : -1;
      if (nl < 0 && pos > 0) break;
      const start = nl + 1;
      if (stop > start) yield { start: pos + start, end: skipTo ?? pos + stop, line: skipTo === null ? buf.toString('utf8', start, stop) : null };
      skipTo = null;
      stop = start;
      if (nl < 0) break;
    }
    rest = buf.subarray(0, stop);
    if (rest.length > MAX_LINE) {
      skipTo ??= pos + stop;
      rest = rest.subarray(0, 1); // enough to go on looking for its start
    }
  }
}

async function* forwards(fh, from, end) {
  let pos = from; // of `rest`
  let rest = Buffer.alloc(0);
  let at = from;
  let skipping = false;
  while (at < end) {
    const chunk = Buffer.alloc(Math.min(CHUNK, end - at));
    const { bytesRead } = await fh.read(chunk, 0, chunk.length, at);
    if (bytesRead < chunk.length) throw new Error('The history changed while it was read');
    at += chunk.length;
    let buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let start = 0;
    for (let nl; (nl = buf.indexOf(10, start)) >= 0; start = nl + 1) {
      yield { start: pos + start, end: pos + nl + 1, line: skipping ? null : buf.toString('utf8', start, nl) };
      skipping = false;
    }
    rest = buf.subarray(start);
    pos += start;
    if (rest.length > MAX_LINE) {
      skipping = true;
      pos += rest.length;
      rest = Buffer.alloc(0);
    }
  }
}

export class CursorError extends Error {}

// Where the last whole line ends; what follows is still being written.
async function wholeEnd(fh) {
  const { size } = await fh.stat();
  const buf = Buffer.alloc(CHUNK);
  for (let end = size; end > 0; ) {
    const n = Math.min(CHUNK, end);
    await fh.read(buf, 0, n, end - n);
    const nl = buf.subarray(0, n).lastIndexOf(10);
    if (nl >= 0) return end - n + nl + 1;
    end -= n;
  }
  return 0;
}

// Notes a hole in what is known of a tab, and nothing about how it is now.
export const GAP = 'Part of the recording was lost before it could be copied from the machine.';
export const isGap = (e) => e.state === 'unavailable' && e.summary === GAP;

// One page of a tab's history that `match(entry)` accepts.
//
// `cursor`: null for the latest, or one that a page gave. "older-<offset>"
// goes back from there, "newer-<offset>" forward ("newer-0" is the start).
// Entries come in the order they are read. `next` goes on in the same
// direction, null at the end; `newer` is where later summaries will be.
// At most `maxBytes` are looked through, `limited` when that ended the page.
export async function readPage(root, id, { cursor = null, limit = 20, match = () => true, maxBytes = 8 * 1024 * 1024 } = {}) {
  const m = /^(older|newer)-(\d{1,15})$/.exec(cursor ?? '');
  if (cursor !== null && !m) throw new CursorError('Unknown cursor');
  const fh = await openIn(root, id, 'summaries.jsonl');
  try {
    const end = await wholeEnd(fh);
    const newer = m?.[1] === 'newer';
    const from = m ? Number(m[2]) : end;
    if (from > end || (from > 0 && (await fh.read(Buffer.alloc(1), 0, 1, from - 1)).buffer[0] !== 10)) throw new CursorError('Unknown cursor');
    const entries = [];
    let at = from;
    let limited = false;
    for await (const { start, end: stop, line } of newer ? forwards(fh, from, end) : backwards(fh, from)) {
      const entry = line && parse(line);
      if (entry && match(entry)) entries.push(entry);
      at = newer ? stop : start;
      if (entries.length >= limit) break;
      if (Math.abs(at - from) >= maxBytes) {
        limited = true;
        break;
      }
    }
    const more = newer ? at < end : at > 0;
    return { entries, limited: limited && more, next: more ? `${newer ? 'newer' : 'older'}-${at}` : null, newer: newer ? `newer-${at}` : m ? null : `newer-${end}` };
  } finally {
    await fh.close();
  }
}

// A tab's last `count` summaries, oldest first, for the daemon's start.
export function readTail(root, id, count) {
  let fd;
  try {
    fd = fs.openSync(summariesFile(root, id), O_RDONLY | O_NOFOLLOW);
    const { size } = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, 512 * 1024));
    const n = fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    const lines = buf.toString('utf8', 0, n).split('\n');
    if (buf.length < size) lines.shift(); // from the first whole line
    return lines.map(parse).filter(Boolean).slice(-count);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
