// The copy, here, of a recording made on a machine: the same files, byte for
// byte, in ~/.dtmux/recordings/<tab ID>/<recording>. How far it goes is read
// off the files themselves, so nothing is asked for twice or left out after a
// crash. Everything that arrives is untrusted.
//
//   position.json  { seq }: the last moment that is in the tab's summaries
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { castName, listCasts } from './cast-reader.js';
import { castStart } from './steps.js';

export const KEEP_MIRRORED = 16; // files, as many as the machine keeps
const MAX_FILE = 8 * 1024 * 1024; // a file is closed there at about 4 MiB
const MAX_LINE = 2 * 1024 * 1024;
const { O_WRONLY, O_RDWR, O_CREAT, O_APPEND, O_TRUNC, O_NOFOLLOW = 0 } = fs.constants;

export class BadData extends Error {}
const bad = (what) => {
  throw new BadData(what);
};

const isSize = (n) => Number.isInteger(n) && n > 0 && n < 10_000;
// Whole asciicast lines -> the output in them.
export function checkLines(buf, first) {
  if (!buf.length || buf[buf.length - 1] !== 10) bad('not whole lines');
  let output = '';
  for (const [i, line] of buf.toString('utf8').slice(0, -1).split('\n').entries()) {
    if (line.length > MAX_LINE) bad('a line too long');
    let v;
    try {
      v = JSON.parse(line);
    } catch {
      bad('not JSON');
    }
    if (first && i === 0) {
      if (v?.version !== 2 || !isSize(v.width) || !isSize(v.height)) bad('not an asciicast header');
    } else if (!Array.isArray(v) || v.length !== 3 || !Number.isFinite(v[0]) || v[0] < 0 || !['o', 'r', 'm'].includes(v[1]) || typeof v[2] !== 'string') bad('not an asciicast event');
    else if (v[1] === 'o') output += v[2];
  }
  return output;
}

export class Mirror {
  constructor(dir) {
    this.dir = dir;
    this.n = 0;
    this.off = 0;
    this.seq = 0;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const last = listCasts(dir).at(-1);
    if (last) {
      const fd = fs.openSync(last.file, O_RDWR | O_NOFOLLOW);
      try {
        // What a crash cut off is asked for again.
        const data = fs.readFileSync(fd);
        const whole = data.lastIndexOf(10) + 1;
        if (whole < data.length) fs.ftruncateSync(fd, whole);
        this.n = last.number;
        this.off = whole;
        this.tail = createHash('sha256').update(data.subarray(Math.max(0, whole - 4096), whole)).digest('hex');
      } finally {
        fs.closeSync(fd);
      }
    }
    try {
      const { seq } = JSON.parse(fs.readFileSync(path.join(dir, 'position.json'), 'utf8'));
      if (Number.isSafeInteger(seq) && seq > 0) this.seq = seq;
    } catch {} // none are in yet
  }

  // What to tell the machine, to go on from.
  position() {
    return { n: this.n, off: this.off, seq: this.seq, ...(this.off ? { tail: this.tail } : {}) };
  }

  // When the file it is in began, on the machine's clock, or null.
  start() {
    if (this.began?.n === this.n) return this.began.at;
    let at = null;
    const fd = fs.openSync(path.join(this.dir, castName(this.n)), O_NOFOLLOW);
    try {
      const buf = Buffer.alloc(4096);
      const head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
      at = castStart(JSON.parse(head.slice(0, head.indexOf('\n'))));
    } catch {} finally {
      fs.closeSync(fd);
    }
    this.began = { n: this.n, at };
    return at;
  }

  // Returns the output in what was added.
  append(n, off, buf) {
    if (!Number.isInteger(n) || n < 1 || n > 1e9 || n < this.n) bad('a file out of order');
    if (n > this.n) {
      if (off !== 0) bad('not the start of a file');
    } else if (off !== this.off) bad('not where the last one ended');
    if (off + buf.length > MAX_FILE) bad('a file too large');
    const output = checkLines(buf, off === 0);
    const file = path.join(this.dir, castName(n));
    const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0o600);
    let whole = false;
    try {
      for (let at = 0; at < buf.length; ) at += fs.writeSync(fd, buf, at);
      whole = true;
    } finally {
      try {
        if (!whole) fs.ftruncateSync(fd, off);
      } finally {
        fs.closeSync(fd);
      }
    }
    this.n = n;
    this.off = off + buf.length;
    this.tail = this._tail(file);
    if (off === 0) for (const old of listCasts(this.dir).slice(0, -KEEP_MIRRORED)) fs.rmSync(old.file, { force: true });
    return output;
  }
  _tail(file) {
    const fd = fs.openSync(file, O_NOFOLLOW);
    try {
      const buf = Buffer.alloc(Math.min(4096, this.off));
      fs.readSync(fd, buf, 0, buf.length, this.off - buf.length);
      return createHash('sha256').update(buf).digest('hex');
    } finally {
      fs.closeSync(fd);
    }
  }

  // The machine's file does not start with what is here.
  reset(n) {
    if (n !== this.n) bad('another file');
    fs.closeSync(fs.openSync(path.join(this.dir, castName(n)), O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600));
    this.off = 0;
  }

  // Every moment up to `seq` is in the summaries, or needs no summary.
  done(seq) {
    if (!(seq > this.seq)) return;
    this.seq = seq;
    const file = path.join(this.dir, 'position.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ seq }) + '\n', { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
}
