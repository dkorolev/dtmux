// When each step of a tracked tab happened: from which output of its recording
// to which. Not when the summary was written, which can be much later.
//
// A span is { from, to }, ms on the clock of the recording. That of a remote tab
// is its machine's, and `skew` is what to add for this computer's. `about` marks
// one that was worked out from the files later (spansOf), and not as it happened.
//
// A step goes from the end of the one before to its own last output while a
// program runs, silent or not. After a rest it starts with the first output, so
// waiting for you is no part of it. A summary with nothing new since the one
// before is about the same step.
import fs from 'node:fs';
import { listCasts } from './cast-reader.js';
import { isGeneric } from '../public/tab-history.js';

const { O_RDONLY, O_NOFOLLOW = 0 } = fs.constants;
const JOIN_MS = 1000; // outputs this close are one burst
const REST_MS = 10_000; // silence at a prompt that ends what was typed before it
const LONG_REST_MS = 300_000; // the same where only the files are known
const MAX_BURSTS = 2000;
const KEPT_SPANS = 20;
const MAX_INDEX_BYTES = 40 * 1024 * 1024;

export function cleanSpan(s) {
  if (!s || !Number.isFinite(s.from) || !Number.isFinite(s.to) || s.from <= 0 || s.to < s.from || s.to > 8.64e15) return null;
  return { from: Math.round(s.from), to: Math.round(s.to), ...(Number.isFinite(s.skew) && s.skew ? { skew: Math.round(s.skew) } : {}), ...(s.about ? { about: true } : {}) };
}

// The moment that a file's times count from. Older files have it to the second.
export function castStart(header) {
  if (header?.version !== 2 || !Number.isFinite(header.timestamp)) return null;
  const ms = header.dtmux_at;
  return Number.isSafeInteger(ms) && Math.abs(ms / 1000 - header.timestamp) < 2 ? ms : header.timestamp * 1000;
}
export const isRough = (start) => start !== null && start % 1000 === 0;
export async function readStart(fh) {
  const buf = Buffer.alloc(4096);
  const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
  const nl = buf.subarray(0, bytesRead).indexOf(10);
  try {
    return castStart(JSON.parse(buf.toString('utf8', 0, nl < 0 ? 0 : nl)));
  } catch {
    return null;
  }
}
export const openCast = (file) => fs.promises.open(file, O_RDONLY | O_NOFOLLOW);

const OUTPUT = /^\[\s*(\d+(?:\.\d+)?)\s*,\s*"o"/;
// The times of the output in whole lines of a file. Its opening redraw is none.
export function outputTimes(text, start) {
  const times = [];
  if (start === null) return times;
  let redraw = false;
  for (let at = 0; at < text.length; ) {
    const nl = text.indexOf('\n', at);
    const end = nl < 0 ? text.length : nl;
    const head = text.slice(at, Math.min(end, at + 40));
    if (head[0] === '{') redraw = text.slice(at, end).includes('"dtmux_redraw":true') || text.slice(at, end).includes('"dtmux_redraw": true');
    const m = OUTPUT.exec(head);
    if (m && redraw) redraw = false;
    else if (m) times.push(Math.round(start + Number(m[1]) * 1000));
    at = end + 1;
  }
  return times;
}

const isWorking = (e) => e?.state === 'working';
// Where a step after `e` begins, or null where that is its first output. What only
// says that something runs is a part of what comes of it.
const goesOnFrom = (e) => (isWorking(e) && e.span ? (isGeneric(e) ? e.span.from : e.span.to) : null);

function addTime(bursts, t) {
  const last = bursts.at(-1);
  if (last && t - last.to <= JOIN_MS) last.to = Math.max(last.to, t);
  else bursts.push({ from: t, to: t });
}

// Follows one recording as it is written.
export class Steps {
  // `last`: the last summary of this recording from before, if any. What came
  // since then was not seen here, so the first step is left to spansOf().
  constructor(rec, last = null) {
    this.rec = rec;
    this.blind = Boolean(last);
    this.last = last; // the summary that the step before is of
    this.seen = 0;
    this.resting = !isWorking(last);
    this.bursts = [];
    this.spans = []; // { seen, span }
  }

  // `rough`: the file counts from a whole second, so these can be that much early.
  output(times, rough = false) {
    for (const t of times) {
      if (t <= this.seen - (rough ? 1000 : 0)) continue; // on a screen that was summed up
      const last = this.bursts.at(-1);
      if (this.resting && last && t - last.to > REST_MS) this.bursts = [];
      addTime(this.bursts, t);
      if (this.bursts.length > MAX_BURSTS) this.bursts.splice(1, 2, { from: this.bursts[1].from, to: this.bursts[2].to });
    }
  }

  // The step that a screen looked at `seen` ends with, or null when not known.
  peek(seen) {
    if (this.blind) return null;
    if (seen <= this.seen) return this.spans.find((s) => s.seen >= seen)?.span ?? null;
    const mine = this.bursts.filter((b) => b.from <= seen);
    if (!mine.length) return this.last?.span ?? null;
    const to = Math.min(mine.at(-1).to, seen);
    return { from: Math.min(goesOnFrom(this.last) ?? mine[0].from, to), to };
  }

  // dtmux started again and found the tab at rest, as the last summary has it. What
  // comes from here on is seen in full. What came before is still not known.
  found(seen) {
    if (!this.blind) return;
    this.advance(seen, this.last);
    this.resting = true;
  }

  // A summary with that step was kept: what comes now belongs to the next.
  advance(seen, entry) {
    if (seen <= this.seen) return;
    this.seen = seen;
    this.blind = false;
    this.last = entry;
    this.spans = [...this.spans, { seen, span: entry.span ?? null }].slice(-KEPT_SPANS);
    this.bursts = this.bursts.filter((b) => b.to > seen).map((b) => ({ from: Math.max(b.from, seen), to: b.to }));
  }
}

// When there was output, from the files that are left: [{ from, to }]. Only what
// can matter from `since` on, and the newest where that is too much.
export async function burstsOf(dir, since = 0) {
  const files = [];
  let bytes = 0;
  for (const { file } of listCasts(dir).reverse()) {
    let fh;
    try {
      fh = await openCast(file);
      const start = await readStart(fh);
      const { size } = await fh.stat();
      bytes += size;
      if (start === null) continue;
      if (files.length && bytes > MAX_INDEX_BYTES) break;
      files.unshift(outputTimes(await fh.readFile({ encoding: 'utf8' }), start));
      if (start < since) break;
    } catch {
      break; // rotated away meanwhile, and so are those before it
    } finally {
      await fh?.close();
    }
  }
  const bursts = [];
  for (const times of files) for (const t of times) addTime(bursts, Math.max(t, bursts.at(-1)?.from ?? 0));
  return bursts;
}

// The spans of summaries of one recording, oldest first. Those that have one keep
// it. The rest is an estimate, or null where the output is not there any more.
export function spansOf(entries, bursts, skew = 0) {
  const out = [];
  let prev = null;
  for (const e of entries) {
    let span = e.span ?? null;
    if (!span) {
      const at = e.at - skew;
      const before = bursts.findLast((b) => b.from <= at);
      const to = before && Math.min(before.to, at);
      if (prev?.span && (!before || to <= prev.span.to)) span = { ...prev.span, about: true };
      else if (before) {
        const floor = prev?.span?.to ?? -Infinity;
        let i = bursts.indexOf(before);
        const gap = !prev?.span ? REST_MS : isWorking(prev) ? Infinity : LONG_REST_MS;
        while (i > 0 && bursts[i - 1].to > floor && bursts[i].from - bursts[i - 1].to <= gap) i--;
        const from = goesOnFrom(prev) ?? Math.max(bursts[i].from, floor);
        span = { from: Math.min(from, to), to, about: true, ...(skew ? { skew } : {}) };
      }
    }
    out.push(cleanSpan(span));
    prev = { ...e, span };
  }
  return out;
}
