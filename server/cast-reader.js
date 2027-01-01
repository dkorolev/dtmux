// Reading a tracked tab's recording (see cast-recorder.js) while it is written.
import fs from 'node:fs';
import path from 'node:path';
import { isRough, openCast, outputTimes, readStart } from './steps.js';

export const castName = (n) => `${String(n).padStart(6, '0')}.cast`;

// A recording's files, oldest first: [{ number, file }].
export function listCasts(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => /^(\d{6,})\.cast$/.exec(name))
    .filter(Boolean)
    .map((m) => ({ number: Number(m[1]), file: path.join(dir, m[0]) }))
    .sort((a, b) => a.number - b.number);
}

async function readRange(file, start, end) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, start + n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    return buf.subarray(0, n);
  } finally {
    await fh.close();
  }
}

const parseEvents = (text) => {
  const events = [];
  for (const line of text.split('\n')) {
    if (line[0] !== '[') continue; // the header, or an empty line
    try {
      events.push(JSON.parse(line));
    } catch {} // cut off by a crash
  }
  return events;
};

// The newest events, at most `maxBytes` of file: { events, truncated }.
export async function readRecent(dir, { maxBytes = 65536 } = {}) {
  let left = Math.max(1024, Math.min(Number(maxBytes) || 65536, 4 * 1024 * 1024));
  let events = [];
  for (const { file } of listCasts(dir).reverse()) {
    if (left <= 0) return { events, truncated: true };
    let buf;
    let start;
    try {
      const { size } = await fs.promises.stat(file);
      start = Math.max(0, size - left);
      buf = await readRange(file, start, size);
    } catch {
      return { events, truncated: true }; // rotated away meanwhile
    }
    left -= buf.length;
    let text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1); // from the first whole line
    events = [...parseEvents(text), ...events];
    if (start > 0) return { events, truncated: true };
  }
  return { events, truncated: false };
}

const MAX_READ = 1024 * 1024;

// Follows a recording from where it is now: read() gives the output since
// the last call, { bytes, data, times, rough }, with the moment of each. Output faster than it is read is skipped.
export class CastTail {
  constructor(dir, { fromStart = false } = {}) {
    this.dir = dir;
    this.number = null;
    this.offset = 0;
    this.fromStart = fromStart;
    this.start = null; // { number, at } of the file it is in
  }
  async _start(number, file) {
    if (this.start?.number === number) return this.start.at;
    const fh = await openCast(file);
    try {
      this.start = { number, at: await readStart(fh) };
      return this.start.at;
    } finally {
      await fh.close();
    }
  }
  async read() {
    const files = listCasts(this.dir);
    if (!files.length) {
      this.fromStart = true; // the first file will be all new
      return { bytes: 0, data: '', times: [] };
    }
    if (this.number === null) {
      this.number = this.fromStart ? files[0].number : files.at(-1).number;
      if (!this.fromStart) {
        this.offset = (await fs.promises.stat(files.at(-1).file)).size;
        return { bytes: 0, data: '', times: [] };
      }
    }
    let data = '';
    const times = [];
    let rough = false; // they are to the second only
    for (const { number, file } of files) {
      if (number < this.number) continue;
      if (number > this.number) {
        this.number = number;
        this.offset = 0;
      }
      const { size } = await fs.promises.stat(file);
      let start = this.offset;
      const skipped = size - start > MAX_READ;
      if (skipped) start = size - MAX_READ;
      if (size <= start) continue;
      const buf = await readRange(file, start, size);
      const end = buf.lastIndexOf(10) + 1; // whole lines only
      if (!end) continue;
      this.offset = start + end;
      let text = buf.toString('utf8', 0, end);
      if (skipped) text = text.slice(text.indexOf('\n') + 1);
      const began = await this._start(number, file);
      rough ||= isRough(began);
      for (const at of outputTimes(text, began)) times.push(at);
      const events = parseEvents(text);
      // A file that says so starts by redrawing the screen: not new output.
      if (start === 0 && /^\{.*"dtmux_redraw":true/.test(text)) events.shift();
      for (const [, kind, d] of events) if (kind === 'o') data += d;
    }
    return { bytes: Buffer.byteLength(data), data, times, rough };
  }
}
