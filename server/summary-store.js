// Every summary of every tracked tab, kept for good.
//
//   ~/.dtmux/recordings/<dtmux ID>/summaries.jsonl  { at, state, summary, model, rec?, event?, report?, span?, moment?, screen?, seen?, source? }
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

const TAB_ID = /^[\w-]{1,64}$/;
const { O_APPEND, O_CREAT, O_RDONLY, O_RDWR, O_NOFOLLOW = 0 } = fs.constants;
const MAX_WAITING = 10_000; // summaries held per tab once writing has failed
const summariesFile = (root, id) => path.join(root, id, 'summaries.jsonl');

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
