// Follows the recording of a tracked remote tab over ssh, for as long as the
// tab is open: catches up with what was recorded while nobody was connected,
// copies the files (remote-mirror.js), and tells what the screen shows now.
//
// It is a second, read-only channel of the connection the tab itself uses,
// with the same options (remote-ssh.js), and never waits for the tab nor the
// tab for it. When it breaks, it tries again. Nothing that comes from the
// machine is trusted, put in a command or written to a log.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BadData, Mirror } from './remote-mirror.js';
import { REMOTE_REC, followCommand, recorderSource } from './remote-recording.js';
import { isRough, outputTimes } from './steps.js';
import { reconnectDelay, sshArgs } from './remote-ssh.js';
import { MUX_DIR } from './remote-kinds.js';
import { journal } from './debug-journal.js';

const SILENCE_MS = 45_000; // it says something every 10s
const BEAT_MS = 15_000;
const STEADY_MS = 30_000; // a stream that lasted this long was a good one
const PATIENCE = 20; // failures, then
const SLOW_MS = 300_000; // only this often
const MAX_MESSAGE = 4 * 1024 * 1024;
const MAX_MOMENTS_BYTES = 16 * 1024 * 1024; // the machine keeps 4 MiB
const MAX_RECORDINGS = 64; // in one connection

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const count = (v, max = 1e12) => (Number.isSafeInteger(v) && v >= 0 && v <= max ? v : 0);

const PROBLEMS = {
  2: 'The machine did not understand the request.',
  4: 'The connection broke off.',
  127: 'python3 is not installed on the machine.',
  255: 'The machine cannot be reached over SSH.',
};

// `target()` -> { remote, host, address } or throws. `known(rec)`: the last
// moment of a recording that the summaries have. Told:
//   onLink({ state, at, error, retryAt })   connecting | catching-up | live | offline
//   onCatchUp(rec, { moments, lost })       what happened before this connection
//   onMoment(rec, moment), onDone via done(rec, seq)
//   onNow(rec, frame)                       the screen and the recorder, now
//   onOutput(rec, output)                   as it comes, once caught up
//   onTimes(rec, times, rough)              when each output came, on its clock
export class RemoteFollow {
  constructor({ dir, target, known = () => 0, onLink, onCatchUp, onMoment = () => {}, onNow, onOutput, onTimes = () => {}, now = Date.now, delay = reconnectDelay }) {
    Object.assign(this, { dir, target, known, onLink, onCatchUp, onMoment, onNow, onOutput, onTimes, now, delay });
    this.skew = 0; // what to add to the machine's clock for this one
    this.told = new Set(); // recordings whose next gap was told with their moments
    this.mirrors = new Map(); // recording -> Mirror
    this.child = null;
    this.timer = null;
    this.fails = 0;
    this.closed = false;
    this.lastAt = null;
  }

  start() {
    if (!this.closed && !this.child && !this.timer) this._connect();
  }
  // The network may be back: do not wait any longer.
  retry() {
    if (this.closed || !this.timer) return;
    this.fails = 0;
    clearTimeout(this.timer);
    this.timer = null;
    this._connect();
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.child?.kill('SIGKILL');
  }

  done(rec, seq) {
    const mirror = this.mirrors.get(rec);
    try {
      mirror?.done(seq);
    } catch (err) {
      journal('remote.follow.position', { code: err.code });
    }
  }

  _mirror(rec) {
    let mirror = this.mirrors.get(rec);
    if (!mirror) {
      mirror = new Mirror(path.join(this.dir, rec));
      mirror.seq = Math.max(mirror.seq, this.known(rec));
      this.mirrors.set(rec, mirror);
    }
    return mirror;
  }

  // Where to go on, for the latest recordings here.
  _have() {
    let names = [];
    try {
      names = fs.readdirSync(this.dir, { withFileTypes: true }).filter((e) => e.isDirectory() && REMOTE_REC.test(e.name)).map((e) => e.name);
    } catch {} // the first time
    names.sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]));
    // The files are looked at again: a crash or a failed write may have left
    // less than was remembered. What was acknowledged is not less.
    return Object.fromEntries(names.slice(-8).map((rec) => {
      const seq = this.mirrors.get(rec)?.seq ?? 0;
      this.mirrors.delete(rec);
      const mirror = this._mirror(rec);
      mirror.seq = Math.max(mirror.seq, seq);
      return [rec, mirror.position()];
    }));
  }

  _link(state, more = {}) {
    this.onLink({ state, at: this.lastAt, error: null, retryAt: null, ...more });
  }

  _connect() {
    let child;
    let have;
    const started = this.now();
    let why = null;
    this._link('connecting');
    try {
      const { remote, host, address } = this.target();
      have = this._have();
      const source = recorderSource();
      fs.mkdirSync(MUX_DIR, { recursive: true, mode: 0o700 });
      child = spawn('ssh', ['-T', '-o', 'BatchMode=yes', ...sshArgs(remote, host, address), followCommand(source)], { stdio: ['pipe', 'pipe', 'ignore'] });
      child.stdin.on('error', () => {});
      child.stdin.write(source);
      child.stdin.write(JSON.stringify({ have }) + '\n');
    } catch (err) {
      this._failed(err.code ? `The copy of the recording cannot be written here (${err.code}).` : err.message);
      return;
    }
    this.child = child;
    const stop = (message) => {
      why ??= message;
      child.kill('SIGKILL');
    };
    let silence;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(stop, SILENCE_MS, 'The machine stopped answering.');
    };
    heard();
    const beat = setInterval(() => child.stdin.write('\n'), BEAT_MS);
    const session = { skew: null, recs: new Set(), gaps: new Map(), moments: null, bytes: 0, live: null };
    let code = null;
    const exited = new Promise((resolve) => {
      child.once('error', () => resolve((why ??= 'ssh could not be started.')));
      child.once('exit', (c) => resolve((code = c)));
    });
    const read = async () => {
      let rest = [];
      let size = 0;
      for await (const chunk of child.stdout) {
        if (this.closed || why) return;
        heard();
        let start = 0;
        for (let nl; (nl = chunk.indexOf(10, start)) >= 0; start = nl + 1) {
          rest.push(chunk.subarray(start, nl));
          const line = Buffer.concat(rest).toString('utf8');
          rest = [];
          size = 0;
          this._message(line, session);
        }
        rest.push(chunk.subarray(start));
        size += chunk.length - start;
        if (size > MAX_MESSAGE) throw new BadData('a message too long');
      }
    };
    read()
      .catch((err) => {
        if (err instanceof BadData) journal('remote.follow.bad-data', { what: err.message });
        stop(err instanceof BadData ? 'The machine sent something that is not a recording.' : err.code ? `The copy of the recording cannot be written here (${err.code}).` : 'The stream could not be read.');
      })
      .then(() => exited)
      .then(() => {
        clearTimeout(silence);
        clearInterval(beat);
        this.child = null;
        if (this.closed) return;
        if (this.now() - started >= STEADY_MS) this.fails = 0;
        this._failed(why ?? PROBLEMS[code] ?? 'The connection was closed.');
      });
  }

  _failed(error) {
    const wait = this.fails >= PATIENCE ? SLOW_MS : this.delay(++this.fails);
    journal('remote.follow.offline', { fails: this.fails, retryMs: wait });
    this.timer = setTimeout(() => {
      this.timer = null;
      this._connect();
    }, wait);
    this.timer.unref?.();
    this._link('offline', { error, retryAt: this.now() + wait });
  }

  _message(line, s) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      throw new BadData('not a message');
    }
    const now = this.now();
    this.lastAt = now;
    if (s.skew === null) {
      if (m?.t !== 'hello' || m.v !== 1 || !Number.isFinite(m.now)) throw new BadData('no greeting');
      s.skew = now - m.now; // its clock may be off
      this.skew = s.skew;
      this._link('catching-up');
      return;
    }
    if (m?.t === 'beat') return;
    if (m?.t === 'now' && m.rec === null) return this.onNow(null, { gone: true, recording: false, error: null });
    if (m?.t === 'live' && m.rec === null) return this._link('live');
    if (typeof m?.rec !== 'string' || !REMOTE_REC.test(m.rec)) throw new BadData('no recording');
    if (m.t === 'rec') {
      if (s.recs.has(m.rec) || s.recs.size >= MAX_RECORDINGS || s.moments) throw new BadData('a recording out of order');
      s.recs.add(m.rec);
      s.live = null;
      s.moments = [];
      s.lost = m.lost === true;
      s.gap = Number.isSafeInteger(m.gap) && m.gap > 0;
      this._mirror(m.rec);
      return;
    }
    if (!s.recs.has(m.rec)) throw new BadData('an unknown recording');
    const mirror = this.mirrors.get(m.rec);
    const at = (ms) => (Number.isFinite(ms) ? Math.min(now, Math.round(ms + s.skew)) : now);
    // `seen` and `output`: on its own clock, to compare over connections.
    const frame = () => ({
      at: at(m.at), seen: count(m.at, 8.64e15), command: text(m.command, 200), cwd: text(m.cwd, 1000), title: text(m.title, 200),
      cols: count(m.cols, 9999), rows: count(m.rows, 9999), alternate: m.alternate === true, dead: m.dead === true, text: text(m.text, 8000),
    });
    if (m.t === 'moment') {
      if (!Number.isSafeInteger(m.seq) || m.seq < 1) throw new BadData('a moment without a number');
      const moment = { seq: m.seq, why: text(m.why, 20), ...frame() };
      if (!s.moments) return this.onMoment(m.rec, moment);
      s.bytes += line.length;
      if (s.bytes > MAX_MOMENTS_BYTES) throw new BadData('too many moments');
      if (moment.seq > (s.moments.at(-1)?.seq ?? mirror.seq)) s.moments.push(moment);
    } else if (m.t === 'synced') {
      const moments = s.moments ?? [];
      s.moments = null;
      const gap = s.gap && moments.length > 0 && !this.told.has(m.rec);
      if (gap) this.told.add(m.rec);
      this.onCatchUp(m.rec, { moments, lost: moments.length > 0 && (s.lost || gap) });
    } else if (m.t === 'now') {
      const shown = typeof m.text === 'string' ? frame() : null;
      this.onNow(m.rec, { ...shown, dead: m.dead === true, gone: m.gone === true, recording: m.recording === true, error: m.error ? text(m.error, 200) : null, outputAt: Number.isFinite(m.output) ? at(m.output) : null, output: count(m.output, 8.64e15) });
    } else if (m.t === 'data') {
      const lines = Buffer.from(text(m.b64, MAX_MESSAGE), 'base64');
      const output = mirror.append(m.n, m.off, lines);
      this.onTimes(m.rec, outputTimes(lines.toString('utf8'), mirror.start()), isRough(mirror.start()));
      // Told once what comes after it is here: until then, every connection
      // finds the same gap again.
      if (s.gaps.get(m.rec) === m.n) {
        s.gaps.delete(m.rec);
        if (!this.told.delete(m.rec)) this.onCatchUp(m.rec, { moments: [], lost: true });
      }
      if (s.live === m.rec) this.onOutput(m.rec, output);
    } else if (m.t === 'reset') mirror.reset(m.n);
    else if (m.t === 'gap') s.gaps.set(m.rec, m.n);
    else if (m.t === 'live') {
      s.live = m.rec;
      this._link('live');
    } // anything else is from a later version
  }
}
