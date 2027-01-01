// A step of a tracked tab as a short asciicast, cut out of its recording for the
// page to play. The caller says which recording and span, from its own records: a
// page only ever names a step that it was shown (replayOf in tracker.js).
//
// Only output and sizes are in it. It opens with all that the file has from before
// the step, at once, so the screen is what it was. What is missing is said, and
// nothing is made up in its place.
import fs from 'node:fs';
import { listCasts } from './cast-reader.js';
import { castStart, openCast, readStart } from './steps.js';

const LEAD_MS = 1000; // shown before the step
const HOLD_MS = 300; // and after it
const SLACK_MS = 1500; // older files count from a whole second
export const MAX_CLIP_BYTES = 8 * 1024 * 1024; // of recording read for one
const MAX_LINE = 2 * 1024 * 1024;

export const PROBLEMS = {
  unknown: 'It is not known which part of the recording this step is.',
  gone: 'The recording of this step is not kept any more.',
  'not-here': 'This part of the recording is not copied from the machine yet.',
  empty: 'The recording has no output of this step.',
  unreadable: 'The recording could not be read.',
};
const NOTES = {
  start: 'The start is not kept any more.',
  long: 'Only the last part is shown, as the step is long.',
  gap: 'A part in between is missing.',
  end: 'The end is not in the recording yet.',
};
const SIZE = /^([1-9]\d{0,3})x([1-9]\d{0,3})$/;

export async function readClip(dir, span, options = {}) {
  try {
    return (await cut(dir, span, options)) ?? (await cut(dir, span, options)) ?? { problem: PROBLEMS.gone }; // once more where a file went away
  } catch (err) {
    if (options.signal?.aborted) return { problem: PROBLEMS.unreadable };
    return { problem: PROBLEMS[err.code === 'ENOENT' ? 'gone' : 'unreadable'] };
  }
}

// -> { cast, notes }, { problem }, or null when a file was rotated away meanwhile.
async function cut(dir, { from, to }, { remote = false, live = false, signal, maxBytes = MAX_CLIP_BYTES } = {}) {
  if (!(await fs.promises.lstat(dir)).isDirectory()) return { problem: PROBLEMS.unreadable };
  const missing = { problem: PROBLEMS[remote ? 'not-here' : 'gone'] };
  const files = [];
  const listed = listCasts(dir);
  try {
    for (const { number, file } of listed) {
      const fh = await openCast(file);
      files.push({ number, fh });
      const st = await fh.stat();
      Object.assign(files.at(-1), { size: st.size, start: st.isFile() ? await readStart(fh) : null });
    }
    const usable = files.filter((f) => f.start !== null);
    if (!usable.length) return files.length ? { problem: PROBLEMS.unreadable } : missing;
    const last = usable.findLastIndex((f) => f.start <= to + SLACK_MS);
    if (last < 0) return { problem: PROBLEMS.gone };
    let first = Math.max(0, usable.findLastIndex((f) => f.start <= from - LEAD_MS));
    const notes = [];
    if (usable[first].number > 1 && usable[first].start > from + SLACK_MS) notes.push(NOTES.start);
    let bytes = usable[last].size;
    if (bytes > maxBytes) return { problem: PROBLEMS.unreadable };
    for (let i = last - 1; i >= first; i--) {
      bytes += usable[i].size;
      if (bytes <= maxBytes) continue;
      first = i + 1; // each file starts with the screen
      if (usable[first].start > from) notes.push(NOTES.long);
      break;
    }
    const parts = usable.slice(first, last + 1);
    if (parts.some((f, i) => i && f.number !== parts[i - 1].number + 1)) notes.push(NOTES.gap);

    const start = Math.max(from - LEAD_MS, parts[0].start);
    const until = live ? Infinity : to + HOLD_MS;
    let size = null;
    let now = 0; // ms into the clip
    let latest = 0; // output, on the recording's clock
    let shown = 0;
    let opening = ''; // output from before the step, up to here
    const lines = [];
    const put = (t, kind, data) => {
      now = Math.max(now, t - start);
      if (now === 0 && kind === 'o') return void (opening += data);
      if (opening) lines.push([0, 'o', opening]);
      opening = '';
      lines.push([Number((now / 1000).toFixed(3)), kind, data]);
    };
    const resize = (t, next) => {
      if (next === size) return;
      if (size) put(t, 'r', next);
      size = next;
    };
    let header = null;
    for (const f of parts) {
      if (signal?.aborted) return { problem: PROBLEMS.unreadable };
      const text = (await f.fh.readFile({ encoding: 'utf8' })).split('\n');
      text.pop(); // empty, or still being written
      let redraw = false;
      for (const line of text) {
        if (!line || line.length > MAX_LINE) continue;
        let v;
        try {
          v = JSON.parse(line);
        } catch {
          continue; // cut off by a crash
        }
        if (castStart(v) !== null) {
          redraw = v.dtmux_redraw === true;
          const next = `${v.width}x${v.height}`;
          if (!SIZE.test(next)) return { problem: PROBLEMS.unreadable };
          resize(f.start, next);
          header ??= { version: 2, width: v.width, height: v.height };
          continue;
        }
        if (!Array.isArray(v) || !Number.isFinite(v[0]) || v[0] < 0 || typeof v[2] !== 'string') continue;
        const at = f.start + v[0] * 1000;
        if (v[1] === 'm' && at >= from && /output before this was lost/.test(v[2]) && !notes.includes(NOTES.gap)) notes.push(NOTES.gap);
        if (at > until) break;
        if (v[1] === 'r' && SIZE.test(v[2])) resize(at, v[2]);
        if (v[1] !== 'o') continue; // never what was typed
        put(at, 'o', v[2]);
        if (redraw) redraw = false;
        else {
          latest = Math.max(latest, at);
          if (at >= from - SLACK_MS) shown++;
        }
      }
    }
    if (!header) return { problem: PROBLEMS.unreadable };
    if (!shown) return latest && latest < from - SLACK_MS && remote ? missing : { problem: PROBLEMS.empty };
    if (!live && to - latest > SLACK_MS) notes.push(NOTES.end);
    put(Math.max(live ? latest : Math.min(to, latest + SLACK_MS), start) + HOLD_MS, 'o', '');
    return { cast: [header, ...lines].map((v) => JSON.stringify(v)).join('\n') + '\n', notes };
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  } finally {
    await Promise.all(files.map((f) => f.fh.close().catch(() => {})));
  }
}
