// Records one tracked tab: tmux pipes the shell's output into this process
// (`pipe-pane -O`, see tracker.js), which writes it as asciicast v2 files.
//
// It is a child of the tmux server, not of the daemon, so recording goes on
// while no page is connected and across a soft restart. Only what the shell
// prints is recorded; what you type is seen only as far as it is echoed.
//
//   <root>/<window uid>/<recording id>/000001.cast, 000002.cast, ...
//
// A file is closed after the write that takes it past MAX_FILE_BYTES, and only
// the newest KEEP_FILES stay. Every later file starts with a picture of the
// screen, so each one can be played by itself. That is best effort: tmux may
// have drawn output already that is still on its way here, which is then
// played on top of it a second time. The size comes from `size` in the same directory,
// written by a tmux hook when the layout changes.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { listCasts, castName } from './cast-reader.js';

export const REC_ERROR_OPTION = '@dtmux_rec_error'; // pane option: why nothing is being recorded
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const KEEP_FILES = 8;
const FLUSH_MS = 50;
const RETRY_MS = 5000; // after a failed write (a full disk, say)
const PAUSE_BYTES = 1024 * 1024; // queued output at which tmux is made to wait

export const REC_PATTERN = /^[\w-]{1,64}\/[\w-]{1,64}$/;
export const parseSize = (text) => {
  const m = /^(\d{1,4})x(\d{1,4})\s*$/.exec(String(text ?? ''));
  return m && Number(m[1]) > 0 && Number(m[2]) > 0 ? { cols: Number(m[1]), rows: Number(m[2]) } : null;
};

// A file that cannot be deleted is no reason to stop recording.
const remove = (file) => {
  try {
    fs.rmSync(file, { force: true });
  } catch {}
};

export class CastRecorder {
  // `snapshot()` -> Promise of the escape sequences that redraw the screen as
  // it is now ('' when it cannot be had). `onError(message)` when writing
  // fails, and onError(null) whenever a file is started; output that comes
  // in between is lost, but for what the next file's redraw shows.
  constructor({ dir, cols, rows, snapshot = async () => '', onError = () => {}, maxBytes = MAX_FILE_BYTES, keep = KEEP_FILES, now = Date.now }) {
    Object.assign(this, { dir, cols, rows, snapshot, onError, maxBytes, keep, now });
    this.decoder = new StringDecoder('utf8'); // a character split across chunks
    this.queue = []; // { at, data }
    this.queued = 0;
    this.fd = null;
    this.bytes = 0;
    this.startedAt = 0;
    this.last = 0;
    this.sizeMtime = 0;
    this.opening = null;
    this.failedAt = 0;
    this.number = listCasts(dir).at(-1)?.number ?? 0;
  }

  write(chunk) {
    const data = this.decoder.write(chunk);
    if (!data) return;
    this.queue.push({ at: this.now(), data });
    this.queued += data.length;
  }

  // Write what is queued. Resolves once it is in the file.
  async flush() {
    if (this.opening) return this.opening;
    if (this.fd === null) {
      if (!this.queue.length && this.number > 0 && !this.failedAt) return; // nothing to start a file with
      if (this.failedAt && this.now() - this.failedAt < RETRY_MS) {
        this._drop();
        return;
      }
      this.opening = this._open().finally(() => (this.opening = null));
      await this.opening;
    }
    this._drain();
  }

  async _open() {
    const redraw = this.number > 0 || this.failedAt ? await this.snapshot().catch(() => '') : '';
    this._readSize();
    const file = path.join(this.dir, castName(this.number + 1));
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const at = this.now();
      this.startedAt = Math.min(at, redraw ? at : (this.queue[0]?.at ?? at));
      this.last = 0;
      this.bytes = 0;
      this.fd = fs.openSync(file, 'wx', 0o600);
      this.number++;
      this._line({ version: 2, width: this.cols, height: this.rows, timestamp: Math.floor(this.startedAt / 1000), dtmux_at: Math.round(this.startedAt), env: { TERM: 'xterm-256color' }, ...(redraw ? { dtmux_redraw: true } : {}) });
      if (redraw) this._line([0, 'o', redraw]);
      this.failedAt = 0;
      this.onError(null);
    } catch (err) {
      if (err.code === 'EEXIST') this.number++;
      // No stub is left behind: it would count as one of the files to keep.
      const made = this.fd !== null;
      this._failed(err);
      if (made) remove(file);
      return;
    }
    for (const old of listCasts(this.dir).slice(0, -this.keep)) remove(old.file);
  }

  _drain() {
    if (this.fd === null) return;
    try {
      const resized = this._readSize();
      let pending = resized;
      while (this.queue.length) {
        const { at, data } = this.queue[0];
        // A program redraws as soon as it is resized, a moment before the
        // hook's note of the new size is read: the size goes first.
        if (pending && at >= pending.at - FLUSH_MS) {
          this._resize(pending);
          pending = null;
        }
        this.queue.shift();
        this.queued -= data.length;
        this._event(at, 'o', data);
      }
      if (pending) this._resize(pending);
    } catch (err) {
      this._failed(err);
      return;
    }
    if (this.bytes >= this.maxBytes) this._closeFile();
  }

  _resize({ at, cols, rows }) {
    this.cols = cols;
    this.rows = rows;
    this._event(at, 'r', `${cols}x${rows}`);
  }

  _event(at, kind, data) {
    this.last = Math.max(this.last, (at - this.startedAt) / 1000);
    this._line([Number(this.last.toFixed(3)), kind, data]);
  }

  _line(value) {
    const buf = Buffer.from(JSON.stringify(value) + '\n');
    for (let off = 0; off < buf.length; ) off += fs.writeSync(this.fd, buf, off);
    this.bytes += buf.length;
  }

  // The size the hook last wrote, when it is new: { at, cols, rows }. While no
  // file is open it only updates the size for the next header.
  _readSize() {
    const file = path.join(this.dir, 'size');
    try {
      const { mtimeMs } = fs.statSync(file);
      if (mtimeMs === this.sizeMtime) return null;
      const size = parseSize(fs.readFileSync(file, 'utf8'));
      if (!size) return null; // half written; read again next time
      this.sizeMtime = mtimeMs;
      if (size.cols === this.cols && size.rows === this.rows) return null;
      if (this.fd === null) {
        Object.assign(this, size);
        return null;
      }
      return { at: mtimeMs, ...size };
    } catch {
      return null;
    }
  }

  _drop() {
    this.queue = [];
    this.queued = 0;
  }
  _failed(err) {
    this.onError(err.message);
    try {
      if (this.fd !== null) fs.ftruncateSync(this.fd, this.bytes); // half a line
    } catch {}
    this.failedAt = this.now();
    this._drop();
    this._closeFile();
  }
  _closeFile() {
    if (this.fd === null) return;
    try {
      fs.closeSync(this.fd);
    } catch {}
    this.fd = null;
  }

  async close() {
    const rest = this.decoder.end();
    if (rest) this.queue.push({ at: this.now(), data: rest });
    await this.flush();
    if (this.queue.length) await this.flush(); // came in while a file was opening
    this._closeFile();
  }
}

// The pane's screen as escape sequences, for the start of a later file.
function screenOf(tmuxBin, socket, pane) {
  const run = (...args) =>
    new Promise((resolve, reject) =>
      execFile(tmuxBin, ['-L', socket, ...args], { timeout: 2000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out))),
    );
  return async () => {
    const out = await run('display', '-p', '-t', pane, '#{alternate_on} #{cursor_x} #{cursor_y} #{cursor_flag}', ';', 'capture-pane', '-p', '-e', '-t', pane);
    const nl = out.indexOf('\n');
    const [alt, x, y, cursor] = out.slice(0, nl).split(' ');
    const screen = out.slice(nl + 1).replace(/\n$/, '').replaceAll('\n', '\r\n');
    return `${alt === '1' ? '\x1b[?1049h' : ''}\x1b[H\x1b[2J${screen}\x1b[0m\x1b[${Number(y) + 1};${Number(x) + 1}H${cursor === '0' ? '\x1b[?25l' : ''}`;
  };
}

// Tells the daemon by way of tmux, which works when the disk is full.
function reporter(tmuxBin, socket, pane) {
  let last; // so that the first null clears what an earlier recorder said
  return (message) => {
    if (message === last) return;
    last = message;
    const args = message ? ['-p', '-t', pane, REC_ERROR_OPTION, message.replace(/\s+/g, ' ').slice(0, 200)] : ['-pu', '-t', pane, REC_ERROR_OPTION];
    execFile(tmuxBin, ['-L', socket, 'set-option', ...args], { timeout: 2000 }, () => {});
  };
}

// argv: <root> <window uid>/<recording id> <cols>x<rows> <pane> <tmux> <socket>
export async function recordStdin([root, rec, size, pane, tmuxBin, socket]) {
  const dims = parseSize(size);
  if (!path.isAbsolute(root ?? '') || !REC_PATTERN.test(rec ?? '') || !dims || !/^%\d+$/.test(pane ?? '')) {
    console.error('dtmux: bad recorder arguments');
    process.exit(2);
  }
  // It ends when tmux closes the pipe, after the last output. A signal sent
  // to everything at a logout must not cost the end of the recording.
  for (const sig of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(sig, () => {});
  const recorder = new CastRecorder({ dir: path.join(root, rec), ...dims, snapshot: screenOf(tmuxBin, socket, pane), onError: reporter(tmuxBin, socket, pane) });
  let timer = null;
  let retry = null; // try again by itself, output or not
  const soon = () => {
    timer ??= setTimeout(async () => {
      timer = null;
      await recorder.flush();
      if (process.stdin.isPaused()) process.stdin.resume();
      if (recorder.queue.length) soon();
      else if (recorder.failedAt) retry ??= setTimeout(() => ((retry = null), soon()), RETRY_MS);
    }, FLUSH_MS);
  };
  process.stdin.on('data', (chunk) => {
    recorder.write(chunk);
    if (recorder.queued >= PAUSE_BYTES) process.stdin.pause();
    soon();
  });
  soon();
  await recorder.flush(); // the file exists from the start, before any output
  // A resize with no output after it still belongs in the recording.
  try {
    fs.watch(path.join(root, rec), (_type, name) => name === 'size' && soon()).on('error', () => {});
  } catch {}
  const end = async () => {
    clearTimeout(timer);
    await recorder.close();
    process.exit(0);
  };
  process.stdin.on('end', end);
  process.stdin.on('error', end);
}
