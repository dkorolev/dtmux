// beecast-player: the portable, DOM-free core (see the crate README).
//
// Clean-room implementation against public documentation only: the asciicast v1/v2/v3
// format descriptions and ECMA-48 / xterm control-sequence references. MIT, like the
// rest of beecast.
//
// The exports (attached to `BeeCastVT`, plus CommonJS for the Node self-test):
//   parseCast(text)         -> { cols, rows, events, duration, … }  (times in recording seconds)
//   appendCast(cast, text)  -> grow a parsed cast with newly produced lines (live-follow)
//   buildPacing / extendPacing / mapTime -> the recording-time ↔ paced-time map
//   new Term(cols, rows)    -> .write(text), .resize(c, r), .snapshot()
'use strict';
(function (root) {

// ---- asciicast parsing ----------------------------------------------------------------
// v1: one JSON document: {version:1, width, height, stdout:[[delay, text], …]} — delays
//     are intervals between events.
// v2: NDJSON: {version:2, width, height} header, then [absolute_seconds, "o"|…, data].
// v3: NDJSON: {version:3, term:{cols, rows}} header, `#` comment lines allowed, then
//     [interval_seconds, type, data] — "o" output, "r" resize ("COLSxROWS"), "m" marker.
function parseCast(text) {
  const src = String(text || '');
  const trimmed = src.trimStart();
  if (trimmed.startsWith('{') && trimmed.includes('"stdout"')) {
    const v1 = tryJson(trimmed);
    if (v1 && Array.isArray(v1.stdout)) {
      let t = 0;
      const events = [];
      for (const pair of v1.stdout) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        t += Number(pair[0]) || 0;
        events.push({ t: t, type: 'o', data: String(pair[1]) });
      }
      return { cols: num(v1.width, 80), rows: num(v1.height, 24), events: events, duration: t, version: 1, tail: '' };
    }
  }
  let cols = 80, rows = 24, version = 3, abs = 0;
  const events = [];
  // A live producer can hand over a prefix cut mid-line: when the text ends in a partial
  // line that does not parse, hold it back as `tail` so `appendCast` can complete it.
  let body = src, tail = '';
  const cut = src.lastIndexOf('\n');
  const last = src.slice(cut + 1).trim();
  if (last && !tryJson(last)) { body = src.slice(0, cut + 1); tail = src.slice(cut + 1); }
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    if (line[0] === '{') {
      const h = tryJson(line);
      if (h) {
        version = num(h.version, 3);
        if (h.term) { cols = num(h.term.cols, cols); rows = num(h.term.rows, rows); }
        cols = num(h.width, cols);
        rows = num(h.height, rows);
      }
      continue;
    }
    if (line[0] !== '[') continue;
    const ev = tryJson(line);
    if (!Array.isArray(ev) || ev.length < 2 || typeof ev[0] !== 'number') continue;
    abs = version >= 3 ? abs + ev[0] : Math.max(abs, ev[0]);
    const type = String(ev[1]);
    if (type !== 'o' && type !== 'r' && type !== 'm') continue; // input/exit don't render
    events.push({ t: abs, type: type, data: ev.length > 2 ? String(ev[2]) : '' });
  }
  return { cols: cols, rows: rows, events: events, duration: abs, version: version, tail: tail };
}
function tryJson(s) { try { return JSON.parse(s); } catch (_) { return null; } }
function num(v, dflt) { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt; }

// Live-follow: append newly produced NDJSON lines to a cast returned by `parseCast`.
// Chunk boundaries are free — only complete (newline-terminated) lines are consumed, and
// a trailing partial line is buffered on `cast.tail` until its remainder arrives. Event
// times read exactly as at load (v2 absolute, v3 intervals); stray header or `#` comment
// lines are skipped. A v1 cast is one JSON document with no line to append to, so it
// never grows. Returns the number of renderable events appended.
function appendCast(cast, text) {
  const buf = (cast.tail || '') + String(text == null ? '' : text);
  if (cast.version === 1) { cast.tail = ''; return 0; }
  const cut = buf.lastIndexOf('\n');
  if (cut < 0) { cast.tail = buf; return 0; }
  cast.tail = buf.slice(cut + 1);
  let added = 0;
  for (const raw of buf.slice(0, cut).split('\n')) {
    const line = raw.trim();
    if (!line || line[0] !== '[') continue; // headers, comments, and noise all skip
    const ev = tryJson(line);
    if (!Array.isArray(ev) || ev.length < 2 || typeof ev[0] !== 'number') continue;
    cast.duration = cast.version >= 3 ? cast.duration + ev[0] : Math.max(cast.duration, ev[0]);
    const type = String(ev[1]);
    if (type !== 'o' && type !== 'r' && type !== 'm') continue; // input/exit don't render
    cast.events.push({ t: cast.duration, type: type, data: ev.length > 2 ? String(ev[2]) : '' });
    added++;
  }
  return added;
}

// ---- pacing map ------------------------------------------------------------------------
// Playback runs on a "paced" clock where every silent gap longer than `limit` is shortened
// to exactly `limit`. Both directions of the piecewise-linear map recording-time ↔ paced-
// time derive from the event times: built once at load, extended in place as a live
// recording grows (`extendPacing` from the first new event after each `appendCast`).
function buildPacing(events, duration, limit) {
  const pacing = { rec: [0], paced: [0], limit: limit == null ? null : limit, pacedDuration: 0 };
  extendPacing(pacing, events, 0, duration);
  return pacing;
}
function extendPacing(pacing, events, fromIdx, duration) {
  let lastRec = pacing.rec[pacing.rec.length - 1];
  let lastPaced = pacing.paced[pacing.paced.length - 1];
  const push = function (t) {
    if (t <= lastRec) return;
    const gap = t - lastRec;
    lastPaced += pacing.limit != null && gap > pacing.limit ? pacing.limit : gap;
    lastRec = t;
    pacing.rec.push(lastRec);
    pacing.paced.push(lastPaced);
  };
  for (let i = fromIdx; i < events.length; i++) push(events[i].t);
  push(duration);
  pacing.pacedDuration = lastPaced;
}
function mapTime(from, to, t) {
  if (t <= 0) return 0;
  let lo = 0, hi = from.length - 1;
  if (t >= from[hi]) return to[hi] + (t - from[hi]);
  while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (from[mid] <= t) lo = mid; else hi = mid; }
  const span = from[hi] - from[lo];
  const frac = span > 0 ? (t - from[lo]) / span : 0;
  return to[lo] + frac * (to[hi] - to[lo]);
}

// ---- terminal emulator ----------------------------------------------------------------
// Cell colors: null = default, 0..255 = indexed, '#rrggbb' = truecolor.
// Attribute bits on each cell:
const A_BOLD = 1, A_DIM = 2, A_ITALIC = 4, A_UNDER = 8, A_INVERSE = 16, A_STRIKE = 32;

// DEC special graphics (ESC ( 0): the line-drawing set tmux borders use.
const DEC_GRAPHICS = {
  'j': '┘', 'k': '┐', 'l': '┌', 'm': '└', 'n': '┼', 'q': '─', 't': '├', 'u': '┤',
  'v': '┴', 'w': '┬', 'x': '│', 'a': '▒', '`': '◆', 'f': '°', 'g': '±', 'o': '⎺',
  'p': '⎻', 'r': '⎼', 's': '⎽', '~': '·', 'y': '≤', 'z': '≥', '{': 'π', '|': '≠',
  '}': '£', '.': '▼', ',': '←', '+': '→', '-': '↑', '0': '█', 'h': '▒', 'i': '␋',
};

function blankCell() { return { ch: ' ', fg: null, bg: null, attrs: 0 }; }
function blankRow(cols) { const r = new Array(cols); for (let x = 0; x < cols; x++) r[x] = blankCell(); return r; }

// Parser states for the escape-sequence state machine.
const GROUND = 0, ESC = 1, CSI = 2, OSC = 3, CHARSET = 4, ESC_IGNORE_ONE = 5;

function Term(cols, rows) {
  this.cols = Math.max(1, cols | 0);
  this.rows = Math.max(1, rows | 0);
  this.reset();
}

Term.prototype.reset = function () {
  this.screen = [];
  for (let y = 0; y < this.rows; y++) this.screen.push(blankRow(this.cols));
  this.altScreen = null;      // saved primary screen while the alternate is active
  this.x = 0;
  this.y = 0;
  this.pen = { fg: null, bg: null, attrs: 0 };
  this.cursorVisible = true;
  this.wrapPending = false;   // deferred wrap: set after printing in the last column
  this.autowrap = true;
  this.scrollTop = 0;                 // inclusive
  this.scrollBottom = this.rows - 1;  // inclusive
  this.savedCursor = null;    // DECSC: {x, y, pen, charset…}
  this.charsets = ['B', 'B']; // G0, G1 ('B' = ASCII, '0' = DEC graphics)
  this.charsetIdx = 0;        // SI selects G0, SO selects G1
  this.state = GROUND;
  this.params = '';
  this.oscBuf = '';
  this.charsetSlot = 0;
};

// An independent copy, parser state included, so that playback can resume from here.
Term.prototype.clone = function () {
  const copy = Object.assign(Object.create(Term.prototype), this);
  const cells = function (screen) {
    return screen.map(function (row) {
      return row.map(function (c) { return { ch: c.ch, fg: c.fg, bg: c.bg, attrs: c.attrs }; });
    });
  };
  copy.screen = cells(this.screen);
  copy.altScreen = this.altScreen && cells(this.altScreen);
  copy.pen = Object.assign({}, this.pen);
  copy.charsets = this.charsets.slice();
  return copy; // `savedCursor` is replaced whole, never written to
};

Term.prototype.resize = function (cols, rows) {
  cols = Math.max(1, cols | 0);
  rows = Math.max(1, rows | 0);
  const next = [];
  for (let y = 0; y < rows; y++) {
    const row = blankRow(cols);
    if (y < this.rows) for (let x = 0; x < Math.min(cols, this.cols); x++) row[x] = this.screen[y][x];
    next.push(row);
  }
  this.screen = next;
  this.cols = cols;
  this.rows = rows;
  this.x = Math.min(this.x, cols - 1);
  this.y = Math.min(this.y, rows - 1);
  this.scrollTop = 0;
  this.scrollBottom = rows - 1;
  this.wrapPending = false;
  if (this.altScreen) this.altScreen = null; // a resize mid-alt is rare; drop the stash
};

// Feed a chunk of recorded output through the state machine.
Term.prototype.write = function (text) {
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    switch (this.state) {
      case GROUND: this.ground(ch); break;
      case ESC: this.escState(ch); break;
      case CSI:
        // Parameter/intermediate bytes accumulate; a final byte (0x40–0x7E) dispatches.
        if (ch >= '@' && ch <= '~') { this.csi(ch); this.state = GROUND; }
        else this.params += ch;
        break;
      case OSC:
        // OSC … BEL or OSC … ESC \ — consumed, never rendered.
        if (ch === '\x07') this.state = GROUND;
        else if (ch === '\x1b') this.state = ESC_IGNORE_ONE;
        else this.oscBuf += ch;
        break;
      case ESC_IGNORE_ONE: this.state = GROUND; break; // the `\` of ESC \ (or any ST tail)
      case CHARSET:
        this.charsets[this.charsetSlot] = ch;
        this.state = GROUND;
        break;
    }
  }
};

Term.prototype.ground = function (ch) {
  const code = ch.charCodeAt(0);
  if (ch === '\x1b') { this.state = ESC; return; }
  if (ch === '\r') { this.x = 0; this.wrapPending = false; return; }
  if (ch === '\n' || ch === '\x0b' || ch === '\x0c') { this.lineFeed(); return; }
  if (ch === '\x08') { if (this.x > 0) this.x--; this.wrapPending = false; return; }
  if (ch === '\t') { this.x = Math.min(this.cols - 1, (Math.floor(this.x / 8) + 1) * 8); this.wrapPending = false; return; }
  if (ch === '\x0e') { this.charsetIdx = 1; return; } // SO → G1
  if (ch === '\x0f') { this.charsetIdx = 0; return; } // SI → G0
  if (code < 0x20 || code === 0x7f) return;           // other C0 controls + DEL: ignore
  this.print(ch);
};

Term.prototype.print = function (ch) {
  if (this.charsets[this.charsetIdx] === '0' && DEC_GRAPHICS[ch]) ch = DEC_GRAPHICS[ch];
  if (this.wrapPending) {
    if (this.autowrap) { this.x = 0; this.lineFeed(); }
    this.wrapPending = false;
  }
  const cell = this.screen[this.y][this.x];
  cell.ch = ch;
  cell.fg = this.pen.fg;
  cell.bg = this.pen.bg;
  cell.attrs = this.pen.attrs;
  if (this.x === this.cols - 1) this.wrapPending = true;
  else this.x++;
};

Term.prototype.lineFeed = function () {
  this.wrapPending = false;
  if (this.y === this.scrollBottom) this.scrollUp(1);
  else if (this.y < this.rows - 1) this.y++;
};

Term.prototype.scrollUp = function (n) {
  for (let k = 0; k < n; k++) {
    this.screen.splice(this.scrollTop, 1);
    this.screen.splice(this.scrollBottom, 0, blankRow(this.cols));
  }
};

Term.prototype.scrollDown = function (n) {
  for (let k = 0; k < n; k++) {
    this.screen.splice(this.scrollBottom, 1);
    this.screen.splice(this.scrollTop, 0, blankRow(this.cols));
  }
};

Term.prototype.escState = function (ch) {
  switch (ch) {
    case '[': this.state = CSI; this.params = ''; return;
    case ']': this.state = OSC; this.oscBuf = ''; return;
    case '(': this.state = CHARSET; this.charsetSlot = 0; return;
    case ')': this.state = CHARSET; this.charsetSlot = 1; return;
    case 'D': this.lineFeed(); break;                                  // IND
    case 'E': this.x = 0; this.lineFeed(); break;                      // NEL
    case 'M':                                                          // RI (reverse index)
      this.wrapPending = false;
      if (this.y === this.scrollTop) this.scrollDown(1);
      else if (this.y > 0) this.y--;
      break;
    case '7': this.saveCursor(); break;                                // DECSC
    case '8': this.restoreCursor(); break;                             // DECRC
    case 'c': { const c = this.cols, r = this.rows; this.reset(); this.cols = c; this.rows = r; // RIS
      this.screen = []; for (let y = 0; y < r; y++) this.screen.push(blankRow(c));
      this.scrollBottom = r - 1; break; }
    case 'P': case 'X': case '^': case '_': this.state = OSC; this.oscBuf = ''; return; // DCS/SOS/PM/APC: consume to ST
    case '=': case '>': break;                                         // keypad modes: ignore
    default: break;                                                    // unknown ESC final: ignore
  }
  if (this.state === ESC) this.state = GROUND;
};

Term.prototype.saveCursor = function () {
  this.savedCursor = {
    x: this.x, y: this.y,
    pen: { fg: this.pen.fg, bg: this.pen.bg, attrs: this.pen.attrs },
    charsets: this.charsets.slice(), charsetIdx: this.charsetIdx,
  };
};

Term.prototype.restoreCursor = function () {
  const s = this.savedCursor;
  if (!s) { this.x = 0; this.y = 0; return; }
  this.x = Math.min(s.x, this.cols - 1);
  this.y = Math.min(s.y, this.rows - 1);
  this.pen = { fg: s.pen.fg, bg: s.pen.bg, attrs: s.pen.attrs };
  this.charsets = s.charsets.slice();
  this.charsetIdx = s.charsetIdx;
  this.wrapPending = false;
};

Term.prototype.csi = function (final) {
  const priv = this.params.startsWith('?');
  const raw = priv ? this.params.slice(1) : this.params;
  // Colon sub-parameters (SGR 38:2:…) read the same as semicolons for our subset.
  const parts = raw.replace(/:/g, ';').split(';');
  const p = [];
  for (const part of parts) p.push(part === '' ? 0 : parseInt(part, 10) || 0);
  const n = Math.max(1, p[0] || 0);
  this.wrapPending = false;
  if (priv) { this.decMode(final, p); return; }
  switch (final) {
    case 'A': this.y = Math.max(this.scrollRegionTopFor(this.y), this.y - n); break;      // CUU
    case 'B': case 'e': this.y = Math.min(this.scrollRegionBottomFor(this.y), this.y + n); break; // CUD/VPR
    case 'C': case 'a': this.x = Math.min(this.cols - 1, this.x + n); break;              // CUF/HPR
    case 'D': this.x = Math.max(0, this.x - n); break;                                    // CUB
    case 'E': this.x = 0; this.y = Math.min(this.rows - 1, this.y + n); break;            // CNL
    case 'F': this.x = 0; this.y = Math.max(0, this.y - n); break;                        // CPL
    case 'G': case '`': this.x = clamp((p[0] || 1) - 1, 0, this.cols - 1); break;         // CHA/HPA
    case 'd': this.y = clamp((p[0] || 1) - 1, 0, this.rows - 1); break;                   // VPA
    case 'H': case 'f':                                                                    // CUP/HVP
      this.y = clamp((p[0] || 1) - 1, 0, this.rows - 1);
      this.x = clamp((p[1] || 1) - 1, 0, this.cols - 1);
      break;
    case 'J': this.eraseDisplay(p[0] || 0); break;                                        // ED
    case 'K': this.eraseLine(p[0] || 0); break;                                           // EL
    case 'L': if (this.inScrollRegion()) this.insertLines(n); break;                      // IL
    case 'M': if (this.inScrollRegion()) this.deleteLines(n); break;                      // DL
    case 'P': this.deleteChars(n); break;                                                 // DCH
    case '@': this.insertChars(n); break;                                                 // ICH
    case 'X': this.eraseChars(n); break;                                                  // ECH
    case 'S': this.scrollUp(n); break;                                                    // SU
    case 'T': this.scrollDown(n); break;                                                  // SD
    case 'r':                                                                             // DECSTBM
      this.scrollTop = clamp((p[0] || 1) - 1, 0, this.rows - 1);
      this.scrollBottom = clamp((p[1] || this.rows) - 1, this.scrollTop, this.rows - 1);
      this.x = 0; this.y = this.scrollTop;
      break;
    case 'm': this.sgr(p); break;
    case 's': this.saveCursor(); break;
    case 'u': this.restoreCursor(); break;
    case 'h': case 'l': case 'n': case 't': case 'c': case 'g': case 'q': break;          // consumed, ignored
    default: break;
  }
};

Term.prototype.inScrollRegion = function () { return this.y >= this.scrollTop && this.y <= this.scrollBottom; };
Term.prototype.scrollRegionTopFor = function (y) { return y >= this.scrollTop ? this.scrollTop : 0; };
Term.prototype.scrollRegionBottomFor = function (y) { return y <= this.scrollBottom ? this.scrollBottom : this.rows - 1; };

Term.prototype.decMode = function (final, p) {
  const set = final === 'h';
  for (const mode of p) {
    switch (mode) {
      case 25: this.cursorVisible = set; break;
      case 7: this.autowrap = set; break;
      case 47: case 1047: this.switchAltScreen(set, false); break;
      case 1049: this.switchAltScreen(set, true); break;
      case 1048: if (set) this.saveCursor(); else this.restoreCursor(); break;
      default: break; // mouse/bracketed-paste/etc: playback has no input, ignore
    }
  }
};

Term.prototype.switchAltScreen = function (on, withCursor) {
  if (on && !this.altScreen) {
    if (withCursor) this.saveCursor();
    this.altScreen = this.screen;
    this.screen = [];
    for (let y = 0; y < this.rows; y++) this.screen.push(blankRow(this.cols));
  } else if (!on && this.altScreen) {
    this.screen = this.altScreen;
    this.altScreen = null;
    if (withCursor) this.restoreCursor();
  }
};

Term.prototype.eraseDisplay = function (mode) {
  if (mode === 2 || mode === 3) {
    for (let y = 0; y < this.rows; y++) this.clearRowRange(y, 0, this.cols);
  } else if (mode === 1) {
    for (let y = 0; y < this.y; y++) this.clearRowRange(y, 0, this.cols);
    this.clearRowRange(this.y, 0, this.x + 1);
  } else {
    this.clearRowRange(this.y, this.x, this.cols);
    for (let y = this.y + 1; y < this.rows; y++) this.clearRowRange(y, 0, this.cols);
  }
};

Term.prototype.eraseLine = function (mode) {
  if (mode === 2) this.clearRowRange(this.y, 0, this.cols);
  else if (mode === 1) this.clearRowRange(this.y, 0, this.x + 1);
  else this.clearRowRange(this.y, this.x, this.cols);
};

// Erased cells keep the pen's background (BCE) — TUIs rely on it for colored panes.
Term.prototype.clearRowRange = function (y, from, to) {
  const row = this.screen[y];
  for (let x = from; x < Math.min(to, this.cols); x++) {
    row[x] = { ch: ' ', fg: null, bg: this.pen.bg, attrs: 0 };
  }
};

Term.prototype.insertLines = function (n) {
  for (let k = 0; k < n && this.y <= this.scrollBottom; k++) {
    this.screen.splice(this.scrollBottom, 1);
    this.screen.splice(this.y, 0, blankRow(this.cols));
  }
};

Term.prototype.deleteLines = function (n) {
  for (let k = 0; k < n && this.y <= this.scrollBottom; k++) {
    this.screen.splice(this.y, 1);
    this.screen.splice(this.scrollBottom, 0, blankRow(this.cols));
  }
};

Term.prototype.deleteChars = function (n) {
  const row = this.screen[this.y];
  row.splice(this.x, Math.min(n, this.cols - this.x));
  while (row.length < this.cols) row.push({ ch: ' ', fg: null, bg: this.pen.bg, attrs: 0 });
};

Term.prototype.insertChars = function (n) {
  const row = this.screen[this.y];
  for (let k = 0; k < n; k++) row.splice(this.x, 0, { ch: ' ', fg: null, bg: this.pen.bg, attrs: 0 });
  row.length = this.cols;
};

Term.prototype.eraseChars = function (n) {
  this.clearRowRange(this.y, this.x, this.x + n);
};

Term.prototype.sgr = function (p) {
  if (p.length === 0) p = [0];
  for (let i = 0; i < p.length; i++) {
    const v = p[i];
    if (v === 0) this.pen = { fg: null, bg: null, attrs: 0 };
    else if (v === 1) this.pen.attrs |= A_BOLD;
    else if (v === 2) this.pen.attrs |= A_DIM;
    else if (v === 3) this.pen.attrs |= A_ITALIC;
    else if (v === 4) this.pen.attrs |= A_UNDER;
    else if (v === 7) this.pen.attrs |= A_INVERSE;
    else if (v === 9) this.pen.attrs |= A_STRIKE;
    else if (v === 21 || v === 22) this.pen.attrs &= ~(A_BOLD | A_DIM);
    else if (v === 23) this.pen.attrs &= ~A_ITALIC;
    else if (v === 24) this.pen.attrs &= ~A_UNDER;
    else if (v === 27) this.pen.attrs &= ~A_INVERSE;
    else if (v === 29) this.pen.attrs &= ~A_STRIKE;
    else if (v >= 30 && v <= 37) this.pen.fg = v - 30;
    else if (v >= 90 && v <= 97) this.pen.fg = v - 90 + 8;
    else if (v === 39) this.pen.fg = null;
    else if (v >= 40 && v <= 47) this.pen.bg = v - 40;
    else if (v >= 100 && v <= 107) this.pen.bg = v - 100 + 8;
    else if (v === 49) this.pen.bg = null;
    else if (v === 38 || v === 48) {
      const isFg = v === 38;
      if (p[i + 1] === 5) {
        const idx = clamp(p[i + 2] || 0, 0, 255);
        if (isFg) this.pen.fg = idx; else this.pen.bg = idx;
        i += 2;
      } else if (p[i + 1] === 2) {
        const hex = '#' + hex2(p[i + 2]) + hex2(p[i + 3]) + hex2(p[i + 4]);
        if (isFg) this.pen.fg = hex; else this.pen.bg = hex;
        i += 4;
      }
    }
  }
};

// The visible screen as rows of style-merged runs, plus the cursor — everything a
// renderer needs, nothing tied to any renderer.
Term.prototype.snapshot = function () {
  const rows = [];
  for (let y = 0; y < this.rows; y++) {
    const runs = [];
    let cur = null;
    for (let x = 0; x < this.cols; x++) {
      const c = this.screen[y][x];
      if (cur && cur.fg === c.fg && cur.bg === c.bg && cur.attrs === c.attrs) cur.text += c.ch;
      else {
        cur = { text: c.ch, fg: c.fg, bg: c.bg, attrs: c.attrs };
        runs.push(cur);
      }
    }
    rows.push(runs);
  }
  return {
    cols: this.cols,
    rows: rows,
    cursor: { x: Math.min(this.x, this.cols - 1), y: this.y, visible: this.cursorVisible },
  };
};

// A plain-text dump (no styling), one string per row — for tests and transcripts.
Term.prototype.textLines = function () {
  const out = [];
  for (let y = 0; y < this.rows; y++) {
    let line = '';
    for (let x = 0; x < this.cols; x++) line += this.screen[y][x].ch;
    out.push(line.replace(/\s+$/, ''));
  }
  return out;
};

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function hex2(v) { return (clamp(v || 0, 0, 255)).toString(16).padStart(2, '0'); }

// The xterm 256-color palette for indexed cells ≥ 16 (0–15 come from CSS variables so
// the embedding page can theme them; see player.js/player.css).
function color256(idx) {
  if (idx < 16) return null; // themed via CSS
  if (idx >= 232) { const g = 8 + (idx - 232) * 10; return '#' + hex2(g) + hex2(g) + hex2(g); }
  const v = idx - 16;
  const lv = [0, 95, 135, 175, 215, 255];
  return '#' + hex2(lv[Math.floor(v / 36)]) + hex2(lv[Math.floor(v / 6) % 6]) + hex2(lv[v % 6]);
}

const api = {
  parseCast: parseCast,
  appendCast: appendCast,
  buildPacing: buildPacing,
  extendPacing: extendPacing,
  mapTime: mapTime,
  Term: Term,
  color256: color256,
  A_BOLD: A_BOLD, A_DIM: A_DIM, A_ITALIC: A_ITALIC, A_UNDER: A_UNDER, A_INVERSE: A_INVERSE, A_STRIKE: A_STRIKE,
};
root.BeeCastVT = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;

})(typeof window !== 'undefined' ? window : globalThis);

// beecast-player: headless playback controller (see the crate README).
//
// Owns cast state, the VT terminal, pacing, the playback clock, markers, and
// subscribers. No DOM, no CSS. Injectable scheduling makes tests deterministic.
// Clean-room implementation, MIT like the rest of beecast.
'use strict';
(function (root) {

const VT = root.BeeCastVT;
const SPEEDS = [0.5, 1, 1.5, 2, 3, 5];
// Seeking back resumes from a saved terminal instead of from the start, so that a swipe
// can seek on every frame. When the list is full, every other one goes and the step doubles.
const CHECKPOINT_CHARS = 128 * 1024;
const MAX_CHECKPOINTS = 24;

// ---- markers ---------------------------------------------------------------------------
// Public marker model (Phase 5). Tuples [time, label] remain accepted and are normalized.
function normalizeMarker(raw, source, index) {
  if (raw == null) return null;
  if (Array.isArray(raw)) {
    return {
      id: 'ext-' + index + '-' + (Number(raw[0]) || 0),
      time: Number(raw[0]) || 0,
      type: 'chapter',
      label: String(raw[1] || ''),
      source: source || 'sidecar',
    };
  }
  if (typeof raw === 'object') {
    const time = Number(raw.time != null ? raw.time : raw.t) || 0;
    const id = raw.id != null ? String(raw.id) : (source || 'm') + '-' + index + '-' + time;
    return {
      id: id,
      time: time,
      type: raw.type != null ? String(raw.type) : 'chapter',
      label: String(raw.label != null ? raw.label : raw.title || ''),
      description: raw.description != null ? String(raw.description) : undefined,
      color: raw.color != null ? String(raw.color) : undefined,
      source: raw.source != null ? String(raw.source) : (source || 'integration'),
      data: raw.data,
    };
  }
  return null;
}

function normalizeMarkers(list, source) {
  const out = [];
  const arr = list || [];
  for (let i = 0; i < arr.length; i++) {
    const m = normalizeMarker(arr[i], source, i);
    if (m) out.push(m);
  }
  return out;
}

function sortMarkers(markers) {
  markers.sort(function (a, b) {
    if (a.time !== b.time) return a.time - b.time;
    // Stable by source priority then id so duplicate timestamps stay deterministic.
    const sa = a.source || '', sb = b.source || '';
    if (sa !== sb) return sa < sb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return markers;
}

// ---- clock -----------------------------------------------------------------------------
function defaultClock() {
  return {
    now: function () {
      return (typeof performance !== 'undefined' && performance.now)
        ? performance.now()
        : Date.now();
    },
    requestAnimationFrame: function (cb) {
      if (typeof requestAnimationFrame !== 'undefined') return requestAnimationFrame(cb);
      return setTimeout(function () { cb(Date.now()); }, 16);
    },
    cancelAnimationFrame: function (id) {
      if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(id);
      else clearTimeout(id);
    },
  };
}

// ---- controller ------------------------------------------------------------------------
function Controller(opts) {
  opts = opts || {};
  this.clock = opts.clock || defaultClock();
  this.speedList = SPEEDS.slice();
  this.listeners = [];
  this.disposed = false;
  this.raf = null;
  this.lastTick = null;
  this.emitScheduled = false;
  this._pendingTimeupdate = null;
  this._castMarkersFrom = 0;

  const src = resolveSource(opts);
  const cast = VT.parseCast(src);
  this.cast = cast;
  this.term = new VT.Term(cast.cols, cast.rows);
  this._terminalSnapshot = null;
  this._terminalSnapshotDirty = true;
  this.resetCheckpoints();
  this.pacing = VT.buildPacing(cast.events, cast.duration, opts.idleTimeLimit);
  this.idleTimeLimit = opts.idleTimeLimit == null ? null : opts.idleTimeLimit;

  this.externalMarkers = normalizeMarkers(opts.markers, 'sidecar');
  this.castMarkers = [];
  this.markers = [];
  this.absorbCastMarkers(0);

  this.speed = this.speedList.indexOf(Number(opts.speed)) >= 0 ? Number(opts.speed) : 1;
  this.status = 'idle'; // idle | playing | paused | ended
  this.pacedPos = 0;
  this.eventIdx = 0;
  this.atLiveEdge = cast.duration <= 0;
  this.live = false; // declared-live mode (see setLive), distinct from the positional atLiveEdge
  this.returnToLiveAtEnd = false;

  this.applyEventsUpTo(0);
  if (opts.startAt != null) this.seek(parseTime(opts.startAt), { origin: 'api', silent: true });
  // Initial status after optional startAt.
  if (this.pacedPos >= this.pacing.pacedDuration && this.pacing.pacedDuration > 0) {
    this.status = 'ended';
  } else if (this.pacedPos > 0) {
    this.status = 'paused';
  }
  this.syncLiveEdge();
}

function resolveSource(opts) {
  // Explicit source adapters (Phase 6). The default is inline text; network is never implied.
  if (opts.source) {
    const s = opts.source;
    if (s.type === 'text') return String(s.data || '');
    if (s.type === 'custom') return ''; // custom sources start empty and append
    // file / stream need the DOM/fetch layer — reject with a stable error code via throw
    // only when actively used; here treat unknown as empty and let callers use load().
    if (s.type === 'file' || s.type === 'stream') return '';
  }
  if (opts.data != null) return String(opts.data);
  return '';
}

function parseTime(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  const m = /^(\d+):(\d{1,2})$/.exec(String(v || '').trim());
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  const n = parseFloat(v);
  return isFinite(n) ? n : 0;
}

Controller.create = function (opts) {
  return new Controller(opts);
};

Controller.SPEEDS = SPEEDS;

Controller.prototype.absorbCastMarkers = function (fromIdx) {
  for (let i = fromIdx; i < this.cast.events.length; i++) {
    const ev = this.cast.events[i];
    if (ev.type === 'm') {
      this.castMarkers.push({
        id: 'cast-' + i + '-' + ev.t,
        time: ev.t,
        type: 'chapter',
        label: String(ev.data || ''),
        source: 'cast',
      });
    }
  }
  this.rebuildMarkers();
};

Controller.prototype.rebuildMarkers = function () {
  this.markers = sortMarkers(this.externalMarkers.concat(this.castMarkers));
};

// Integration markers without mutating cast-sourced ones.
Controller.prototype.setMarkers = function (list) {
  if (this.disposed) return;
  this.externalMarkers = normalizeMarkers(list, 'integration');
  this.rebuildMarkers();
  this.emit({ type: 'markerchange', origin: 'api' });
};

Controller.prototype.resetCheckpoints = function () {
  this.checkpoints = []; // { idx, chars, term }, in order
  this.checkpointStep = CHECKPOINT_CHARS;
  this.appliedChars = 0;
};

Controller.prototype.saveCheckpoint = function () {
  const list = this.checkpoints;
  const last = list.length ? list[list.length - 1].chars : 0;
  if (this.appliedChars - last < this.checkpointStep) return;
  if (list.length >= MAX_CHECKPOINTS) {
    this.checkpoints = list.filter(function (_, i) { return i % 2 === 1; });
    this.checkpointStep *= 2;
  }
  this.checkpoints.push({ idx: this.eventIdx, chars: this.appliedChars, term: this.term.clone() });
};

Controller.prototype.applyEventsUpTo = function (t) {
  const evs = this.cast.events;
  if (this.eventIdx > 0 && evs[this.eventIdx - 1].t > t) {
    let from = null;
    for (const c of this.checkpoints) if (evs[c.idx - 1].t <= t) from = c;
    this.term = from ? from.term.clone() : new VT.Term(this.cast.cols, this.cast.rows);
    this.eventIdx = from ? from.idx : 0;
    this.appliedChars = from ? from.chars : 0;
    this._terminalSnapshotDirty = true;
  }
  let applied = false;
  let resized = false;
  while (this.eventIdx < evs.length && evs[this.eventIdx].t <= t) {
    const ev = evs[this.eventIdx++];
    if (ev.type === 'o') this.term.write(ev.data);
    else if (ev.type === 'r') {
      const m = /^(\d+)x(\d+)$/.exec(ev.data.trim());
      if (m) { this.term.resize(Number(m[1]), Number(m[2])); resized = true; }
    }
    applied = true;
    this.appliedChars += ev.data.length;
    this.saveCheckpoint();
  }
  if (applied || resized) this._terminalSnapshotDirty = true;
  return { applied: applied, resized: resized };
};

Controller.prototype.snapshotTerminal = function () {
  if (!this._terminalSnapshotDirty && this._terminalSnapshot) return this._terminalSnapshot;
  const snap = this.term.snapshot();
  // Defensive copy so subscribers cannot mutate internal term state.
  const rows = [];
  for (let y = 0; y < snap.rows.length; y++) {
    const line = [];
    for (let i = 0; i < snap.rows[y].length; i++) {
      const r = snap.rows[y][i];
      line.push({ text: r.text, fg: r.fg, bg: r.bg, attrs: r.attrs });
    }
    rows.push(line);
  }
  this._terminalSnapshot = {
    rows: rows,
    cursor: {
      x: snap.cursor.x,
      y: snap.cursor.y,
      visible: snap.cursor.visible,
    },
  };
  this._terminalSnapshotDirty = false;
  return this._terminalSnapshot;
};

Controller.prototype.getCurrentTime = function () {
  return VT.mapTime(this.pacing.paced, this.pacing.rec, this.pacedPos);
};

Controller.prototype.syncLiveEdge = function () {
  const edge = this.pacing.pacedDuration <= 0
    || this.pacedPos >= this.pacing.pacedDuration - 1e-9;
  this.atLiveEdge = edge;
};

Controller.prototype.getState = function () {
  const t = this.getCurrentTime();
  const markers = this.markers.map(function (m) {
    return {
      id: m.id,
      time: m.time,
      type: m.type,
      label: m.label,
      description: m.description,
      color: m.color,
      source: m.source,
      data: m.data,
    };
  });
  return {
    status: this.status,
    currentTime: t,
    duration: this.cast.duration,
    speed: this.speed,
    atLiveEdge: this.atLiveEdge,
    live: this.live,
    canAppend: this.cast.version !== 1,
    markers: markers,
    terminal: this.snapshotTerminal(),
    dimensions: { columns: this.term.cols, rows: this.term.rows },
  };
};

// Live mode: the EMBEDDER declares the recording is still being produced (it knows; the
// controller only sees text). The playhead parks at the growing edge — every append
// renders immediately — and the view pins the seek bar full-width in the live color, so
// the bar reads "now", not a position that jitters as the duration grows. Any explicit
// rewind — a seek before the edge, or play() (which would replay from the top) — drops
// live mode: the viewer chose a position, and the bar must tell the truth again.
Controller.prototype.setLive = function (on, origin, preserveReturn) {
  on = !!on;
  if (this.disposed) return;
  if (!preserveReturn) this.returnToLiveAtEnd = on;
  if (this.live === on) return;
  this.live = on;
  if (on) {
    this.pause(origin || 'api');
    this.pacedPos = this.pacing.pacedDuration;
    this.applyEventsUpTo(this.getCurrentTime());
    this.syncLiveEdge();
  }
  this.emit({ type: 'livechange', origin: origin || 'api', live: on });
};

Controller.prototype.subscribe = function (listener) {
  if (typeof listener !== 'function') return function () {};
  const self = this;
  if (this.disposed) {
    // Disposed controllers still deliver one final state snapshot, then never again.
    try { listener(this.getState(), { type: 'disposed' }); } catch (_) {}
    return function () {};
  }
  this.listeners.push(listener);
  try { listener(this.getState(), { type: 'ready' }); } catch (_) {}
  let active = true;
  return function unsubscribe() {
    if (!active) return;
    active = false;
    const i = self.listeners.indexOf(listener);
    if (i >= 0) self.listeners.splice(i, 1);
  };
};

Controller.prototype.emit = function (meta) {
  if (this.disposed) return;
  meta = meta || { type: 'change' };
  // Discrete events (play, seek, speedchange, durationchange, …) always deliver
  // immediately: last-write-wins coalescing must never drop them. Only the
  // high-frequency timeupdate stream coalesces to animation-frame rate, OR-ing
  // the terminalChanged/resized flags of any skipped frames.
  if (meta.type !== 'timeupdate') {
    this.deliver(meta);
    return;
  }
  const pending = this._pendingTimeupdate;
  if (pending) {
    pending.terminalChanged = pending.terminalChanged || meta.terminalChanged;
    pending.resized = pending.resized || meta.resized;
  } else {
    this._pendingTimeupdate = meta;
  }
  if (this.emitScheduled) return;
  this.emitScheduled = true;
  const self = this;
  this.clock.requestAnimationFrame(function () {
    self.emitScheduled = false;
    const m = self._pendingTimeupdate;
    self._pendingTimeupdate = null;
    if (m && !self.disposed) self.deliver(m);
  });
};

Controller.prototype.deliver = function (meta) {
  if (!this.listeners.length) return;
  const state = this.getState();
  const list = this.listeners.slice();
  for (let i = 0; i < list.length; i++) {
    try { list[i](state, meta || { type: 'change' }); } catch (_) {}
  }
};

Controller.prototype.play = function (origin) {
  if (this.disposed) return;
  if (this.status === 'playing') return;
  // Playing from live mode is a rewind (parked at the edge, play replays from the top).
  if (this.live) this.setLive(false, origin || 'api', true);
  if (this.pacedPos >= this.pacing.pacedDuration) {
    this.pacedPos = 0;
    this.applyEventsUpTo(0);
  }
  this.status = 'playing';
  this.lastTick = null;
  this.syncLiveEdge();
  this.emit({ type: 'play', origin: origin || 'api' });
  const self = this;
  this.raf = this.clock.requestAnimationFrame(function (ts) { self.tick(ts); });
};

Controller.prototype.pause = function (origin) {
  if (this.disposed) return;
  if (this.status !== 'playing') {
    if (this.status === 'idle' && this.pacedPos > 0) this.status = 'paused';
    return;
  }
  this.status = this.pacedPos >= this.pacing.pacedDuration && this.pacing.pacedDuration > 0
    ? 'ended'
    : 'paused';
  if (this.raf != null) {
    this.clock.cancelAnimationFrame(this.raf);
    this.raf = null;
  }
  this.lastTick = null;
  this.syncLiveEdge();
  this.emit({ type: this.status === 'ended' ? 'ended' : 'pause', origin: origin || 'api' });
};

Controller.prototype.toggle = function (origin) {
  if (this.status === 'playing') this.pause(origin);
  else this.play(origin);
};

Controller.prototype.tick = function (nowMs) {
  if (this.disposed || this.status !== 'playing') return;
  const dt = this.lastTick == null ? 0 : (nowMs - this.lastTick) / 1000;
  this.lastTick = nowMs;
  this.pacedPos = Math.min(this.pacing.pacedDuration, this.pacedPos + dt * this.speed);
  const result = this.applyEventsUpTo(this.getCurrentTime());
  this.syncLiveEdge();
  if (this.pacedPos >= this.pacing.pacedDuration) {
    this.status = 'ended';
    if (this.raf != null) {
      this.clock.cancelAnimationFrame(this.raf);
      this.raf = null;
    }
    if (this.returnToLiveAtEnd) this.setLive(true, 'source');
    this.emit({ type: 'ended', origin: 'source', resized: result.resized });
    return;
  }
  this.emit({
    type: 'timeupdate',
    origin: 'source',
    resized: result.resized,
    terminalChanged: result.applied,
  });
  const self = this;
  this.raf = this.clock.requestAnimationFrame(function (ts) { self.tick(ts); });
};

Controller.prototype.seek = function (t, opts) {
  if (this.disposed) return;
  opts = opts || {};
  t = Math.min(this.cast.duration, Math.max(0, parseTime(t)));
  this.pacedPos = VT.mapTime(this.pacing.rec, this.pacing.paced, t);
  this.applyEventsUpTo(t);
  if (this.status === 'ended' && t < this.cast.duration) this.status = 'paused';
  if (this.status === 'idle' && t > 0) this.status = 'paused';
  if (t <= 0 && this.status !== 'playing') this.status = 'idle';
  this.syncLiveEdge();
  // Seeking away from the edge is the viewer choosing a position: live mode ends. A seek
  // TO the edge (e.g. seek(Infinity) while entering live) keeps it.
  if (this.live && t < this.cast.duration - 0.25) {
    this.setLive(false, opts.origin || 'api', true);
  }
  if (!opts.silent) this.emit({ type: 'seek', origin: opts.origin || 'api', time: t });
};

Controller.prototype.setSpeed = function (v, origin) {
  if (this.disposed) return;
  const n = Number(v);
  if (this.speedList.indexOf(n) < 0) return;
  if (this.speed === n) return;
  this.speed = n;
  this.emit({ type: 'speedchange', origin: origin || 'api', speed: n });
};

Controller.prototype.cycleSpeed = function (dir, origin) {
  const i = this.speedList.indexOf(this.speed);
  const next = this.speedList[Math.min(this.speedList.length - 1, Math.max(0, (i < 0 ? 1 : i) + dir))];
  this.setSpeed(next, origin);
};

// Returns the seek target so the UI can name it: the marker jumped to, a synthetic
// `{ time: 0, label: '' }` when [ falls back to the start, or null when nothing moved.
Controller.prototype.jumpMarker = function (dir, origin) {
  if (!this.markers.length) return null;
  const now = this.getCurrentTime();
  let target = null;
  if (dir > 0) {
    for (let i = 0; i < this.markers.length; i++) {
      if (this.markers[i].time > now + 0.25) { target = this.markers[i]; break; }
    }
  } else {
    for (let i = 0; i < this.markers.length; i++) {
      if (this.markers[i].time < now - 0.25) target = this.markers[i];
    }
    if (target == null) {
      this.seek(0, { origin: origin || 'marker' });
      return { time: 0, label: '' };
    }
  }
  // Seek only — leave playing/paused alone. [ ] / chapter jumps must not autoplay.
  if (target != null) this.seek(target.time, { origin: origin || 'marker' });
  return target;
};

// Live-follow append (v2/v3). Same positional tail -f policy as before.
Controller.prototype.append = function (text) {
  if (this.disposed) return;
  const wasPlaying = this.status === 'playing';
  // Declared-live pins unconditionally; otherwise the positional tail-f rule applies.
  const atEdge = this.live || (!wasPlaying && this.pacedPos >= this.pacing.pacedDuration - 1e-9);
  const fromIdx = this.cast.events.length;
  const prevDuration = this.cast.duration;
  VT.appendCast(this.cast, text);
  if (this.cast.events.length === fromIdx && this.cast.duration === prevDuration) return;
  VT.extendPacing(this.pacing, this.cast.events, fromIdx, this.cast.duration);
  this.absorbCastMarkers(fromIdx);
  if (this.status === 'ended' && this.cast.duration > prevDuration) {
    // Longer recording: ended at the old edge becomes paused-at-edge readiness for follow.
    if (atEdge) this.status = 'paused';
  }
  if (atEdge) {
    this.pacedPos = this.pacing.pacedDuration;
    this.applyEventsUpTo(this.getCurrentTime());
  }
  this.syncLiveEdge();
  this.emit({
    type: 'durationchange',
    origin: 'source',
    duration: this.cast.duration,
    atEdge: atEdge,
  });
};

// Load replacement cast text (full reparse). Used by the component's load().
Controller.prototype.load = function (opts) {
  if (this.disposed) return;
  opts = opts || {};
  const wasPlaying = this.status === 'playing';
  if (this.raf != null) {
    this.clock.cancelAnimationFrame(this.raf);
    this.raf = null;
  }
  const data = opts.data != null ? String(opts.data)
    : (opts.source && opts.source.type === 'text' ? String(opts.source.data || '') : '');
  this.cast = VT.parseCast(data);
  this.term = new VT.Term(this.cast.cols, this.cast.rows);
  this._terminalSnapshot = null;
  this._terminalSnapshotDirty = true;
  this.resetCheckpoints();
  this.pacing = VT.buildPacing(this.cast.events, this.cast.duration, this.idleTimeLimit);
  this.castMarkers = [];
  if (opts.markers) this.externalMarkers = normalizeMarkers(opts.markers, 'sidecar');
  this.absorbCastMarkers(0);
  this.pacedPos = 0;
  this.eventIdx = 0;
  this.status = 'idle';
  this.applyEventsUpTo(0);
  if (opts.startAt != null) this.seek(parseTime(opts.startAt), { silent: true });
  this.syncLiveEdge();
  this.emit({ type: 'ready', origin: 'api' });
  if (opts.autoPlay || wasPlaying && opts.resume) this.play('api');
};

Controller.prototype.dispose = function () {
  if (this.disposed) return;
  this.disposed = true;
  if (this.raf != null) {
    this.clock.cancelAnimationFrame(this.raf);
    this.raf = null;
  }
  this.listeners = [];
  this.status = 'idle';
};

// Compatibility helpers for the legacy Player view.
Controller.prototype.isPlaying = function () {
  return this.status === 'playing';
};

root.BeeCastController = {
  create: Controller.create,
  SPEEDS: SPEEDS,
  normalizeMarkers: normalizeMarkers,
  parseTime: parseTime,
  // Internal constructor for advanced tests.
  Controller: Controller,
};

})(typeof window !== 'undefined' ? window : globalThis);

// beecast-player: the DOM half (see the crate README). Renders controller state,
// builds the default controls, registers <beecast-player>, and keeps BeeCastPlayer.create
// as a compatibility adapter over the same surface.
//
// Clean-room implementation, MIT like the rest of beecast. The time axis is ALWAYS
// recording time: idle compression only changes pacing, never the clock the API speaks.
'use strict';
(function (root) {

const VT = root.BeeCastVT;
const Controller = root.BeeCastController;
const SEEK_STEP_SECS = 5;
const SPEEDS = Controller.SPEEDS;
// Trackpad and wheel seeking: a pixel is a tenth of a second, whatever the browser counts in.
const WHEEL_SECS_PER_PX = 0.1;
const WHEEL_UNIT_PX = [1, 10, 100]; // WheelEvent.deltaMode: pixels, lines, pages
const WHEEL_GESTURE_MS = 150;       // events closer than this belong to one gesture

// Center play affordance: an inline SVG "|>" (bar + chevron, equal height) — crisp at any
// size, no font metrics mismatch between `|` and `>`.
const BIG_PLAY =
  '<svg class="sp-bigplay-icon" viewBox="0 0 80 80" width="1em" height="1em" aria-hidden="true" focusable="false">' +
  '<rect x="10" y="8" width="12" height="64" rx="2" fill="currentColor"/>' +
  '<path d="M32 8 L70 40 L32 72 Z" fill="currentColor"/>' +
  '</svg>';

const ICON_PLAY = '▶';
const ICON_PAUSE = '⏸';

// ---- rendering -------------------------------------------------------------------------
const ATTR_CLASSES = [
  [VT.A_BOLD, 'sp-b'], [VT.A_DIM, 'sp-d'], [VT.A_ITALIC, 'sp-i'],
  [VT.A_UNDER, 'sp-u'], [VT.A_STRIKE, 'sp-s'],
];

function colorCss(c, bold) {
  if (c == null) return null;
  if (typeof c === 'string') return c;
  const idx = bold && c < 8 ? c + 8 : c;
  return idx < 16 ? 'var(--sp-c' + idx + ')' : VT.color256(idx);
}

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function runHtml(run, hasCursor, cursorCol) {
  if (hasCursor && run.text.length > 1) {
    const before = { text: run.text.slice(0, cursorCol), fg: run.fg, bg: run.bg, attrs: run.attrs };
    const at = { text: run.text[cursorCol] || ' ', fg: run.fg, bg: run.bg, attrs: run.attrs };
    const after = { text: run.text.slice(cursorCol + 1), fg: run.fg, bg: run.bg, attrs: run.attrs };
    return (before.text ? runHtml(before, false, 0) : '') + runHtml(at, true, 0) +
      (after.text ? runHtml(after, false, 0) : '');
  }
  const inverse = (run.attrs & VT.A_INVERSE) !== 0;
  const bold = (run.attrs & VT.A_BOLD) !== 0;
  let fg = colorCss(run.fg, bold);
  let bg = colorCss(run.bg, false);
  if (inverse) { const t = fg || 'var(--sp-fg)'; fg = bg || 'var(--sp-bg)'; bg = t; }
  const classes = [];
  for (const pair of ATTR_CLASSES) if (run.attrs & pair[0]) classes.push(pair[1]);
  if (hasCursor) classes.push('sp-cur');
  let style = '';
  if (fg) style += 'color:' + fg + ';';
  if (bg) {
    classes.push('sp-bg');
    style += '--sp-run-bg:' + bg + ';background:' + bg + ';';
  }
  if (!classes.length && !style) return esc(run.text);
  return '<span' + (classes.length ? ' class="' + classes.join(' ') + '"' : '') +
    (style ? ' style="' + style + '"' : '') + '>' + esc(run.text) + '</span>';
}

function screenHtml(snap) {
  const lines = [];
  for (let y = 0; y < snap.rows.length; y++) {
    let x = 0, html = '';
    for (const run of snap.rows[y]) {
      const cursorHere = snap.cursor.visible && snap.cursor.y === y &&
        snap.cursor.x >= x && snap.cursor.x < x + run.text.length;
      html += runHtml(run, cursorHere, snap.cursor.x - x);
      x += run.text.length;
    }
    lines.push(html);
  }
  return lines.join('\n');
}

function fmtClock(secs) {
  secs = Math.max(0, Math.floor(secs));
  const m = Math.floor(secs / 60), s = secs % 60;
  return m + ':' + String(s).padStart(2, '0');
}

function parseControls(controls) {
  if (controls === false) {
    return { play: false, seek: false, time: false, speed: false, chapters: false, fullscreen: false, live: false };
  }
  const d = { play: true, seek: true, time: true, speed: true, chapters: true, fullscreen: true, live: false };
  if (controls && typeof controls === 'object') {
    for (const k of Object.keys(d)) {
      if (controls[k] != null) d[k] = !!controls[k];
    }
  }
  return d;
}

function dispatchBee(el, name, detail) {
  if (!el || typeof CustomEvent === 'undefined') return;
  try {
    el.dispatchEvent(new CustomEvent(name, {
      detail: detail || {},
      bubbles: true,
      composed: true,
    }));
  } catch (_) {}
}

// ---- player view -----------------------------------------------------------------------
function Player(src, mount, opts) {
  opts = opts || {};
  this.opts = opts;
  this.controlsCfg = parseControls(opts.controls);
  this.fit = opts.fit || null;
  this.fsEl = opts.fullscreenEl || null;
  this.accessibility = opts.accessibility || 'snapshot';
  this.wheel = opts.wheel == null ? 'horizontal' : opts.wheel; // 'horizontal' | 'both' | false
  this.disposed = false;
  this._lastAtEdge = null;

  const data = src && (src.data != null ? src.data : src.cast);
  this.controller = Controller.create({
    data: data,
    source: src && src.source,
    idleTimeLimit: opts.idleTimeLimit,
    markers: opts.markers,
    speed: opts.speed,
    startAt: opts.startAt,
    clock: opts.clock,
  });

  this.buildDom(mount, this.controlsCfg);
  this.bindController();
  this.layout();
  // Compatibility surface: read-only playing getter over controller state.
  Object.defineProperty(this, 'playing', {
    configurable: true,
    enumerable: true,
    get: function () { return this.controller.isPlaying(); },
  });
  // Non-public fields kept readable during the migration window only.
  Object.defineProperty(this, 'pacedPos', {
    configurable: true,
    get: function () { return this.controller.pacedPos; },
  });
  Object.defineProperty(this, 'eventIdx', {
    configurable: true,
    get: function () { return this.controller.eventIdx; },
  });
  Object.defineProperty(this, 'cast', {
    configurable: true,
    get: function () { return this.controller.cast; },
  });
  Object.defineProperty(this, 'speed', {
    configurable: true,
    get: function () { return this.controller.speed; },
    set: function (v) { this.controller.setSpeed(v); },
  });

  if (opts.autoPlay) this.play();
  // Declared-live at mount (growing recordings): park at the edge with no play overlay.
  if (opts.live) this.setLive(true, 'api');
  const self = this;
  if (typeof ResizeObserver !== 'undefined') {
    this.resizeObs = new ResizeObserver(function () {
      if (!self._layouting) self.layout();
    });
    this.resizeObs.observe(this.root.parentNode || this.root);
  }
  this._wasFullscreen = false;
  this.fsHandler = function () {
    const fs = typeof document !== 'undefined' ? document.fullscreenElement : null;
    const nowFullscreen = fs === self.root || !!(self.fsEl && fs === self.fsEl);
    const returnedToPage = self._wasFullscreen && !nowFullscreen;
    self._wasFullscreen = nowFullscreen;
    self.layout();
    if (returnedToPage && self.root) {
      const reduce = typeof window !== 'undefined' && window.matchMedia &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      requestAnimationFrame(function () {
        if (self.root) self.root.scrollIntoView({
          block: 'center', inline: 'nearest', behavior: reduce ? 'auto' : 'smooth',
        });
      });
    }
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('fullscreenchange', this.fsHandler);
  }
  // Chrome on macOS grows the viewport in an animation AFTER `fullscreenchange`, and the
  // observed mount keeps its inline size while the root is fullscreen, so the layout done
  // at the event's intermediate size stuck: a terminal scaled for a narrower screen,
  // pinned to the left of the final one. Viewport resizes in fullscreen re-lay out.
  this.resizeHandler = function () {
    const fs = typeof document !== 'undefined' ? document.fullscreenElement : null;
    if (fs === self.root || !!(self.fsEl && fs === self.fsEl)) self.layout();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', this.resizeHandler);
  }
}

Player.prototype.bindController = function () {
  const self = this;
  this.unsubscribe = this.controller.subscribe(function (state, meta) {
    self.onState(state, meta || {});
  });
};

Player.prototype.onState = function (state, meta) {
  if (this.disposed) return;
  const type = meta.type || 'change';

  if (this.screenEl) {
    if (type === 'ready' || type === 'seek' || type === 'play' || type === 'pause' ||
        type === 'ended' || type === 'timeupdate' || type === 'durationchange' ||
        type === 'change' || meta.terminalChanged || meta.resized) {
      // High-frequency path: still render terminal when it may have changed.
      if (type !== 'timeupdate' || meta.terminalChanged || meta.resized || !this._paintedOnce) {
        // A seek through a silent stretch leaves the same screen: nothing to paint.
        const same = this._painted === state.terminal;
        if (!same) this.screenEl.innerHTML = screenHtml(state.terminal);
        this._painted = state.terminal;
        this._paintedOnce = true;
        if (!same && this.accessibility === 'snapshot' && this.a11yEl) {
          this.a11yEl.textContent = terminalPlain(state.terminal);
        }
      }
    }
  }

  this.renderBar(state);
  this.syncOverlay(state);
  this.syncChaptersUi(state);
  // Declared-live: the bar pins full-width in the live color (see .sp-islive in the CSS).
  if (this.root) this.root.classList.toggle('sp-islive', !!state.live);
  if (meta.resized) this.layout();
  if (type === 'ready' || type === 'durationchange' || type === 'markerchange') {
    this.layoutMarkers(state);
  }

  // Integration events on the root element (Phase 2).
  const el = this.eventTarget || this.root;
  if (type === 'ready') dispatchBee(el, 'beecast-ready', { state: publicState(state) });
  if (type === 'play') dispatchBee(el, 'beecast-play', { origin: meta.origin, currentTime: state.currentTime });
  if (type === 'pause') dispatchBee(el, 'beecast-pause', { origin: meta.origin, currentTime: state.currentTime });
  if (type === 'ended') dispatchBee(el, 'beecast-ended', { currentTime: state.currentTime, duration: state.duration });
  if (type === 'seek') {
    dispatchBee(el, 'beecast-seek', {
      origin: meta.origin,
      currentTime: state.currentTime,
      duration: state.duration,
    });
  }
  if (type === 'timeupdate') {
    dispatchBee(el, 'beecast-timeupdate', {
      currentTime: state.currentTime,
      duration: state.duration,
      atLiveEdge: state.atLiveEdge,
    });
  }
  if (type === 'speedchange') {
    dispatchBee(el, 'beecast-speedchange', { speed: state.speed, origin: meta.origin });
  }
  if (type === 'durationchange') {
    dispatchBee(el, 'beecast-durationchange', { duration: state.duration });
  }
  if (type === 'livechange') {
    dispatchBee(el, 'beecast-livechange', { live: !!state.live, origin: meta.origin });
  }
  if (this._lastAtEdge != null && this._lastAtEdge !== state.atLiveEdge) {
    dispatchBee(el, 'beecast-liveedgechange', { atLiveEdge: state.atLiveEdge });
  }
  if (type === 'durationchange' || type === 'ready' || type === 'markerchange') {
    dispatchBee(el, 'beecast-markerchange', { markers: state.markers });
  }
  this._lastAtEdge = state.atLiveEdge;
};

function publicState(state) {
  return {
    status: state.status,
    currentTime: state.currentTime,
    duration: state.duration,
    speed: state.speed,
    atLiveEdge: state.atLiveEdge,
    live: state.live,
    canAppend: state.canAppend,
    markers: state.markers,
    dimensions: state.dimensions,
  };
}

function terminalPlain(snap) {
  const lines = [];
  for (let y = 0; y < snap.rows.length; y++) {
    let s = '';
    for (const run of snap.rows[y]) s += run.text;
    lines.push(s.replace(/\s+$/, ''));
  }
  return lines.join('\n');
}

Player.prototype.buildDom = function (mount, cfg) {
  const self = this;
  const root = document.createElement('div');
  root.className = 'beecast-player';
  root.setAttribute('part', 'root');
  root.tabIndex = 0;
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Terminal recording player');

  let bar = '';
  if (cfg.play || cfg.seek || cfg.time || cfg.speed || cfg.chapters || cfg.fullscreen || cfg.live) {
    bar = '<div class="sp-bar" part="toolbar">';
    if (cfg.play) {
      bar += '<button class="sp-play" type="button" part="play-button" ' +
        'aria-label="Play" title="play/pause (space)">' + ICON_PLAY + '</button>';
    }
    if (cfg.live) {
      bar += '<button class="sp-live" type="button" part="live-button" ' +
        'aria-label="Go live" aria-pressed="false" title="follow the live edge">● Live</button>';
    }
    if (cfg.time) bar += '<span class="sp-time" part="current-time" aria-hidden="true">0:00</span>';
    if (cfg.seek) {
      bar += '<div class="sp-seek" part="seek" role="slider" tabindex="0" ' +
        'aria-label="Seek" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0">' +
        '<div class="sp-fill"></div><div class="sp-markers"></div></div>';
    }
    if (cfg.time) bar += '<span class="sp-dur" part="duration" aria-hidden="true">0:00</span>';
    if (cfg.chapters) {
      bar += '<button class="sp-chapbtn" type="button" part="chapter-button" ' +
        'aria-label="Chapters" aria-expanded="false" title="chapters (c)" hidden>☰</button>';
    }
    if (cfg.speed) {
      bar += '<span class="sp-speedwrap">' +
        '<button class="sp-speed" type="button" part="speed-button" ' +
        'aria-label="Playback speed" aria-haspopup="menu" aria-expanded="false" ' +
        'title="speed (&lt; / &gt;)">1×</button>' +
        '<div class="sp-speedmenu" part="speed-menu" role="menu" hidden></div></span>';
    }
    if (cfg.fullscreen) {
      bar += '<button class="sp-fs" type="button" part="fullscreen-button" ' +
        'aria-label="Fullscreen" title="fullscreen (f)">⛶</button>';
    }
    bar += '</div>';
  }

  // Stage wraps the terminal + overlaid chapter panel so fullscreen can center the
  // terminal above the control bar without the chapter UI consuming layout space.
  root.innerHTML =
    '<div class="sp-stage" part="stage">' +
    '<div class="sp-screen-box" part="screen-box">' +
    '<pre class="sp-screen" part="screen" aria-hidden="true"></pre>' +
    (this.accessibility === 'snapshot'
      ? '<pre class="sp-a11y" part="terminal-text"></pre>'
      : '') +
    '<div class="sp-overlay" part="overlay" hidden role="button" tabindex="0" ' +
    'aria-label="Play recording"><span class="sp-bigplay" aria-hidden="true">' + BIG_PLAY + '</span></div>' +
    '<div class="sp-toast" part="toast" role="status"></div>' +
    '</div>' +
    '<div class="sp-chapters" part="chapter-panel" role="menu" hidden></div>' +
    '</div>' + bar;

  mount.appendChild(root);
  this.root = root;
  this.screenEl = root.querySelector('.sp-screen');
  this.a11yEl = root.querySelector('.sp-a11y');
  this.playBtn = root.querySelector('.sp-play');
  this.liveBtn = root.querySelector('.sp-live');
  this.timeEl = root.querySelector('.sp-time');
  this.durEl = root.querySelector('.sp-dur');
  this.seekEl = root.querySelector('.sp-seek');
  this.fillEl = root.querySelector('.sp-fill');
  this.speedBtn = root.querySelector('.sp-speed');
  this.speedMenuEl = root.querySelector('.sp-speedmenu');
  this.chapBtn = root.querySelector('.sp-chapbtn');
  this.chaptersEl = root.querySelector('.sp-chapters');
  this.fsBtn = root.querySelector('.sp-fs');
  this.overlayEl = root.querySelector('.sp-overlay');
  this.marksEl = root.querySelector('.sp-markers');
  this.toastEl = root.querySelector('.sp-toast');

  if (this.playBtn) {
    this.playBtn.addEventListener('click', function () { self.toggle('pointer'); });
  }
  if (this.liveBtn) {
    this.liveBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      // Go live (or leave live). Going live parks at the edge — no play(), no overlay.
      self.setLive(!self.controller.getState().live, 'pointer');
      try { root.focus({ preventScroll: true }); } catch (_) { root.focus(); }
    });
  }
  if (this.overlayEl) {
    const playFromOverlay = function (ev) {
      ev.stopPropagation();
      self.play('pointer');
      try { root.focus({ preventScroll: true }); } catch (_) { root.focus(); }
    };
    this.overlayEl.addEventListener('click', playFromOverlay);
    this.overlayEl.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); playFromOverlay(ev); }
    });
  }
  if (this.speedBtn) {
    this.speedBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      self.toggleSpeedMenu();
    });
  }
  if (this.chapBtn) {
    this.chapBtn.addEventListener('click', function () { self.toggleChapters(); });
  }
  if (this.fsBtn) {
    this.fsBtn.addEventListener('click', function () { self.toggleFullscreen(); });
  }
  if (this.seekEl) {
    const seekTo = function (ev, origin) {
      const r = self.seekEl.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (ev.clientX - r.left) / (r.width || 1)));
      const dur = self.controller.cast.duration;
      self.seek(frac * dur, origin || 'pointer');
    };
    this.seekEl.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      seekTo(ev, 'pointer');
      self.seekEl.setPointerCapture(ev.pointerId);
      const move = function (e) { if (e.pointerId === ev.pointerId) seekTo(e, 'pointer'); };
      const up = function (e) {
        if (e.pointerId !== ev.pointerId) return;
        self.seekEl.removeEventListener('pointermove', move);
        self.seekEl.removeEventListener('pointerup', up);
        self.seekEl.removeEventListener('pointercancel', up);
      };
      self.seekEl.addEventListener('pointermove', move);
      self.seekEl.addEventListener('pointerup', up);
      self.seekEl.addEventListener('pointercancel', up);
    });
    this.seekEl.addEventListener('keydown', function (ev) {
      const dur = self.controller.cast.duration;
      const now = self.getCurrentTime();
      let t = null;
      if (ev.key === 'ArrowLeft') t = now - SEEK_STEP_SECS;
      else if (ev.key === 'ArrowRight') t = now + SEEK_STEP_SECS;
      else if (ev.key === 'PageDown') t = now - 30;
      else if (ev.key === 'PageUp') t = now + 30;
      else if (ev.key === 'Home') t = 0;
      else if (ev.key === 'End') t = dur;
      else return;
      ev.preventDefault();
      self.seek(t, 'keyboard');
    });
  }
  this.keyHandler = function (ev) { self.onKey(ev); };
  root.addEventListener('keydown', this.keyHandler);
  this.wheelHandler = function (ev) { self.onWheel(ev); };
  // Not passive: a horizontal swipe must not also take the browser back or forward.
  root.addEventListener('wheel', this.wheelHandler, { passive: false });
  root.addEventListener('click', function (ev) {
    if (ev.target !== root && !ev.target.closest('.sp-stage')) return;
    try { root.focus({ preventScroll: true }); } catch (_) { root.focus(); }
  });
};

Player.prototype.syncOverlay = function (state) {
  if (!this.overlayEl) return;
  // Show whenever playback is not running (start, paused mid-cast, ended) so the
  // big glyph is the obvious "press play" affordance — not only at t = 0.
  // Declared-live is following the growing edge: no play overlay (that would invite
  // play(), which drops live and replays from the top).
  const show = !state.live && state.status !== 'playing' && state.duration > 0;
  this.overlayEl.hidden = !show;
};

Player.prototype.renderBar = function (state) {
  if (this.timeEl) this.timeEl.textContent = fmtClock(state.currentTime);
  if (this.durEl) this.durEl.textContent = fmtClock(state.duration);
  if (this.fillEl) {
    this.fillEl.style.width = (state.duration > 0
      ? Math.min(100, (state.currentTime / state.duration) * 100)
      : 0) + '%';
  }
  if (this.seekEl) {
    this.seekEl.setAttribute('aria-valuemin', '0');
    this.seekEl.setAttribute('aria-valuemax', String(Math.floor(state.duration)));
    this.seekEl.setAttribute('aria-valuenow', String(Math.floor(state.currentTime)));
    this.seekEl.setAttribute('aria-valuetext', fmtClock(state.currentTime) + ' of ' + fmtClock(state.duration));
  }
  if (this.playBtn) {
    const playing = state.status === 'playing';
    this.playBtn.textContent = playing ? ICON_PAUSE : ICON_PLAY;
    this.playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    this.playBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
  }
  if (this.liveBtn) {
    const live = !!state.live;
    this.liveBtn.classList.toggle('on', live);
    this.liveBtn.setAttribute('aria-pressed', live ? 'true' : 'false');
    this.liveBtn.setAttribute('aria-label', live ? 'Live (following)' : 'Go live');
    this.liveBtn.title = live ? 'following the live edge (seek back to leave)' : 'follow the live edge';
  }
  if (this.speedBtn) {
    this.speedBtn.textContent = String(state.speed).replace(/\.0$/, '') + '\u00d7';
  }
};

Player.prototype.layoutMarkers = function (state) {
  if (!this.marksEl) return;
  this.marksEl.innerHTML = '';
  if (!(state.duration > 0)) return;
  for (const m of state.markers) {
    const tick = document.createElement('div');
    tick.className = 'sp-marker' + (m.type === 'annotation' ? ' sp-marker-ann' : '');
    tick.style.left = Math.min(100, (m.time / state.duration) * 100) + '%';
    if (m.color) tick.style.background = m.color;
    tick.title = fmtClock(m.time) + (m.label ? ' ' + m.label : '');
    this.marksEl.appendChild(tick);
  }
};

Player.prototype.hasChapters = function () {
  const markers = this.controller && this.controller.getState().markers;
  return !!(markers && markers.length);
};

Player.prototype.toggleChapters = function (force) {
  if (!this.chaptersEl) return;
  // A missing chapter set is not an empty menu. Keyboard `c` and the public toggle are
  // genuine no-ops until markers exist; an explicit close remains allowed so a live
  // player can retract a panel if an updated metadata document removes its chapters.
  if (!this.hasChapters() && force !== false) return;
  // Explicit toggle: open when hidden, close when visible — `c` must close as well as open.
  const show = force != null ? !!force : !!this.chaptersEl.hidden;
  // Focus must be checked BEFORE hiding: hiding the focused row silently moves
  // focus to <body>, and the ☰ button would never get it back.
  const hadFocus = !show && typeof document !== 'undefined' &&
    this.chaptersEl.contains(document.activeElement);
  this.chaptersEl.hidden = !show;
  if (this.chapBtn) this.chapBtn.setAttribute('aria-expanded', show ? 'true' : 'false');
  if (show) {
    this._chaptersRenderKey = null;
    this.renderChapters(this.controller.getState());
    const current = this.chaptersEl.querySelector('.sp-chap-on') || this.chaptersEl.querySelector('.sp-chap');
    if (current) try { current.focus({ preventScroll: true }); } catch (_) { current.focus(); }
  } else if (hadFocus && this.chapBtn) {
    try { this.chapBtn.focus({ preventScroll: true }); } catch (_) {}
  }
  // The chapter panel is an absolute overlay. Toggling it must never relayout or rescale
  // the terminal, especially in fullscreen.
};

Player.prototype.renderChapters = function (state) {
  if (!this.chaptersEl) return;
  const self = this;
  this.chaptersEl.innerHTML = '';
  const markers = state.markers || [];
  this._chaptersRenderKey = markers.map(function (m) {
    return m.id + '\0' + m.time + '\0' + (m.label || '');
  }).join('\n');
  const now = state.currentTime;
  let currentId = null;
  for (let i = 0; i < markers.length; i++) {
    if (markers[i].time <= now + 1e-9) currentId = markers[i].id;
  }
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'sp-chap' + (m.id === currentId ? ' sp-chap-on' : '') +
      (m.type === 'annotation' ? ' sp-chap-ann' : '');
    row.setAttribute('role', 'menuitem');
    row.dataset.markerId = String(m.id);
    const stateEl = document.createElement('span');
    stateEl.className = 'sp-chap-state';
    const ico = document.createElement('span');
    ico.className = 'sp-chap-ico';
    ico.setAttribute('aria-hidden', 'true');
    ico.textContent = m.id === currentId ? '\u2713' : '\u00B7';
    const lab = document.createElement('span');
    lab.className = 'sp-chap-state-label';
    lab.textContent = m.id === currentId ? 'NOW' : ('CH ' + (i + 1));
    stateEl.appendChild(ico);
    stateEl.appendChild(document.createTextNode(' '));
    stateEl.appendChild(lab);
    const id = document.createElement('span');
    id.className = 'sp-chap-id';
    id.textContent = m.label || fmtClock(m.time);
    const meta = document.createElement('span');
    meta.className = 'sp-chap-meta';
    meta.textContent = fmtClock(m.time);
    row.appendChild(stateEl);
    row.appendChild(id);
    row.appendChild(meta);
    row.addEventListener('click', (function (marker) {
      return function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        const el = self.eventTarget || self.root;
        // Cancellable marker selection (Phase 5).
        let cancelled = false;
        if (el && typeof CustomEvent !== 'undefined') {
          try {
            const ce = new CustomEvent('beecast-markerselect', {
              detail: { marker: marker },
              bubbles: true,
              composed: true,
              cancelable: true,
            });
            cancelled = !el.dispatchEvent(ce);
          } catch (_) {}
        }
        if (cancelled) return;
        // Seek only — chapter picks must not start playback (same as [ ] / ←→).
        self.seek(marker.time, 'marker');
        self.chapterToast(marker);
        self.toggleChapters(false);
      };
    })(m));
    this.chaptersEl.appendChild(row);
  }
};

Player.prototype.markCurrentChapter = function (state) {
  if (!this.chaptersEl) return;
  const markers = state.markers || [];
  let currentId = null;
  for (let i = 0; i < markers.length; i++) {
    if (markers[i].time <= state.currentTime + 1e-9) currentId = markers[i].id;
  }
  const rows = this.chaptersEl.querySelectorAll('.sp-chap');
  for (let i = 0; i < rows.length; i++) {
    const on = rows[i].dataset.markerId === String(currentId);
    rows[i].classList.toggle('sp-chap-on', on);
    const ico = rows[i].querySelector('.sp-chap-ico');
    const lab = rows[i].querySelector('.sp-chap-state-label');
    if (ico) ico.textContent = on ? '\u2713' : '\u00B7';
    if (lab) lab.textContent = on ? 'NOW' : ('CH ' + (i + 1));
  }
};

Player.prototype.syncChaptersUi = function (state) {
  if (this.chapBtn) this.chapBtn.hidden = !(state.markers && state.markers.length);
  if (!this.chaptersEl || this.chaptersEl.hidden) return;
  // Rebuilding the list on every playback tick destroys the buttons mid-click — only
  // rebuild when the marker set changes; otherwise refresh the current-chapter highlight.
  const markers = state.markers || [];
  const key = markers.map(function (m) {
    return m.id + '\0' + m.time + '\0' + (m.label || '');
  }).join('\n');
  if (key !== this._chaptersRenderKey) this.renderChapters(state);
  else this.markCurrentChapter(state);
};

Player.prototype.toggleSpeedMenu = function (force) {
  if (!this.speedMenuEl) return;
  const show = force != null ? force : this.speedMenuEl.hidden;
  if (show === !this.speedMenuEl.hidden) return;
  const self = this;
  if (show) {
    this.renderSpeedMenu();
    this.speedMenuEl.hidden = false;
    if (this.speedBtn) this.speedBtn.setAttribute('aria-expanded', 'true');
    const current = this.speedMenuEl.querySelector('.sp-on') || this.speedMenuEl.querySelector('button');
    if (current) try { current.focus({ preventScroll: true }); } catch (_) { current.focus(); }
    this.speedAway = function () { self.toggleSpeedMenu(false); };
    document.addEventListener('click', this.speedAway);
  } else {
    this.speedMenuEl.hidden = true;
    if (this.speedBtn) {
      this.speedBtn.setAttribute('aria-expanded', 'false');
      try { this.speedBtn.focus({ preventScroll: true }); } catch (_) {}
    }
    if (this.speedAway) { document.removeEventListener('click', this.speedAway); this.speedAway = null; }
  }
};

Player.prototype.renderSpeedMenu = function () {
  if (!this.speedMenuEl) return;
  const self = this;
  const speed = this.controller.speed;
  this.speedMenuEl.innerHTML = '';
  for (let i = SPEEDS.length - 1; i >= 0; i--) {
    const v = SPEEDS[i];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sp-speedopt' + (v === speed ? ' sp-on' : '');
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', v === speed ? 'true' : 'false');
    b.textContent = String(v).replace(/\.0$/, '') + '×';
    b.addEventListener('click', (function (s) {
      return function (ev) {
        ev.stopPropagation();
        self.setSpeed(s, 'pointer');
        self.toggleSpeedMenu(false);
      };
    })(v));
    this.speedMenuEl.appendChild(b);
  }
};

Player.prototype.onKey = function (ev) {
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  // Escape closes menus first.
  if (ev.key === 'Escape') {
    if (this.speedMenuEl && !this.speedMenuEl.hidden) {
      this.toggleSpeedMenu(false);
      ev.preventDefault();
      return;
    }
    if (this.chaptersEl && !this.chaptersEl.hidden) {
      this.toggleChapters(false);
      ev.preventDefault();
      return;
    }
  }
  // Speed-menu focus travel only — chapter arrows are chapter jumps (below), not menu nav.
  const speedMenu = this.speedMenuEl && !this.speedMenuEl.hidden ? this.speedMenuEl : null;
  if (speedMenu && ['ArrowUp', 'ArrowDown', 'Home', 'End'].indexOf(ev.key) !== -1) {
    const items = Array.prototype.slice.call(speedMenu.querySelectorAll('button:not([hidden])'));
    if (!items.length) return;
    let index = items.indexOf(document.activeElement);
    if (ev.key === 'Home') index = 0;
    else if (ev.key === 'End') index = items.length - 1;
    else index = (index + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[index].focus();
    ev.preventDefault();
    ev.stopPropagation();
    return;
  }
  // Chapters panel: Home/End still move focus among rows; Up/Down jump chapters.
  const chapMenu = this.chaptersEl && !this.chaptersEl.hidden ? this.chaptersEl : null;
  if (chapMenu && (ev.key === 'Home' || ev.key === 'End')) {
    const items = Array.prototype.slice.call(chapMenu.querySelectorAll('button:not([hidden])'));
    if (!items.length) return;
    items[ev.key === 'Home' ? 0 : items.length - 1].focus();
    ev.preventDefault();
    ev.stopPropagation();
    return;
  }
  const k = ev.key;
  if (k === ' ') this.toggle('keyboard');
  else if (k === 'ArrowLeft') this.seek(this.getCurrentTime() - SEEK_STEP_SECS, 'keyboard');
  else if (k === 'ArrowRight') this.seek(this.getCurrentTime() + SEEK_STEP_SECS, 'keyboard');
  else if (k === 'ArrowUp') this.chapterToast(this.controller.jumpMarker(-1, 'keyboard'));
  else if (k === 'ArrowDown') this.chapterToast(this.controller.jumpMarker(1, 'keyboard'));
  else if (k === '<' || k === ',') this.controller.cycleSpeed(-1, 'keyboard');
  else if (k === '>' || k === '.') this.controller.cycleSpeed(1, 'keyboard');
  else if (k === '[') this.chapterToast(this.controller.jumpMarker(-1, 'keyboard'));
  else if (k === ']') this.chapterToast(this.controller.jumpMarker(1, 'keyboard'));
  else if (k.length === 1 && k >= '0' && k <= '9') this.jumpChapterIndex(k.charCodeAt(0) - 48, 'keyboard');
  else if (k === 'c' || k === 'C') {
    if (!this.hasChapters()) return;
    this.toggleChapters();
  }
  else if (k === 'f' || k === 'F') this.toggleFullscreen();
  else return;
  ev.preventDefault();
  ev.stopPropagation();
};

// A sideways swipe seeks: with natural scrolling, fingers to the right go forward. The page
// keeps its vertical scrolling unless `wheel: 'both'` gives that to the player too, where up
// is forward. A gesture keeps its axis, so a slightly slanted one does not do both.
Player.prototype.onWheel = function (ev) {
  if (this.disposed || (this.wheel !== 'horizontal' && this.wheel !== 'both')) return;
  // With a modifier it is the browser's: zoom, history, or a mouse scrolling sideways.
  if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
  const unit = WHEEL_UNIT_PX[ev.deltaMode] || 1;
  const dx = (ev.deltaX || 0) * unit, dy = (ev.deltaY || 0) * unit;
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (!(ax > 0 || ay > 0)) return;
  const now = this.controller.clock.now();
  const goesOn = this._wheelAxis && now - this._wheelAt < WHEEL_GESTURE_MS;
  const axis = ax > ay ? 'x' : 'y';
  // Momentum can outlast a gesture, so a clearly different direction starts another one.
  if (!goesOn || (axis !== this._wheelAxis && Math.max(ax, ay) > 3 && Math.max(ax, ay) > 2 * Math.min(ax, ay))) {
    this._wheelAxis = axis;
  }
  this._wheelAt = now;
  if (this._wheelAxis === 'y') {
    if (this.wheel !== 'both') return;
    if (ev.target && ev.target.closest && ev.target.closest('.sp-chapters, .sp-speedmenu')) return; // these scroll
  }
  if (ev.cancelable !== false) ev.preventDefault();
  ev.stopPropagation();
  this._wheelSecs = (this._wheelSecs || 0) - (this._wheelAxis === 'x' ? dx : dy) * WHEEL_SECS_PER_PX;
  if (this._wheelFrame != null) return;
  // A trackpad reports faster than the screen draws: one seek a frame.
  const self = this;
  this._wheelFrame = this.controller.clock.requestAnimationFrame(function () {
    const secs = self._wheelSecs;
    self._wheelFrame = null;
    self._wheelSecs = 0;
    if (self.disposed) return;
    const from = self.getCurrentTime();
    const to = Math.min(self.controller.cast.duration, Math.max(0, from + secs));
    if (to !== from) self.seek(to, 'wheel');
  });
};

// True when `mount`'s height does not depend on `box` — i.e. the embedding page gave the
// mount a definite height (%, vh, flex/grid stretch, …). A content-sized mount shrinks when
// the box does; vertical fit against that height is a ResizeObserver shrink ratchet.
Player.prototype.mountHeightIsDefinite = function (mount, box) {
  if (!mount || !box) return false;
  const prev = box.style.height;
  const before = mount.clientHeight;
  box.style.height = '0px';
  const after = mount.clientHeight;
  box.style.height = prev;
  return before > 0 && before === after;
};

Player.prototype.layout = function () {
  if (!this.fit || !this.root || this._layouting) return;
  this._layouting = true;
  try {
    const box = this.root.querySelector('.sp-screen-box');
    if (!box || !this.screenEl) return;
    this.screenEl.style.transform = '';
    this.screenEl.style.marginLeft = '';
    const rect = this.screenEl.getBoundingClientRect();
    const naturalW = rect.width, naturalH = rect.height;
    if (!(naturalW > 0 && naturalH > 0)) return;

    const fs = typeof document !== 'undefined' ? document.fullscreenElement : null;
    const rootFs = fs === this.root;
    const wrapFs = !!(this.fsEl && fs === this.fsEl);
    const bar = this.root.querySelector('.sp-bar');
    const barH = bar ? Math.max(bar.offsetHeight, Math.ceil(bar.getBoundingClientRect().height)) : 0;

    // Width budget: the screen pane, falling back to the mount/fullscreen host.
    let availW = box.clientWidth;
    if (!(availW > 0)) {
      const host = rootFs ? this.root : (wrapFs ? this.fsEl : this.root.parentNode);
      availW = host ? host.clientWidth : 0;
    }
    // A fullscreen host page can let max-content children blow the pane out sideways
    // (e.g. a grid wrapper without minmax(0,1fr)): the box then measures wider than the
    // screen itself and no horizontal scale is applied. In fullscreen nothing may budget
    // wider than the fullscreen element.
    const fsHost = rootFs ? this.root : (wrapFs ? this.fsEl : null);
    let fsCap = 0;
    if (fsHost && fsHost.clientWidth > 40) {
      fsCap = fsHost.clientWidth;
      availW = availW > 0 ? Math.min(availW, fsCap) : fsCap;
    }
    let scale = availW > 0 && naturalW > availW ? availW / naturalW : 1;

    // fit:'both' honors a definite mount height only. Fullscreen hosts are definite by
    // construction; a content-sized parent (scsh's live dashboard pane, etc.) must not
    // drive vertical scale — measure→scale→write→ResizeObserver would ratchet forever.
    if (this.fit === 'both') {
      let availH = 0;
      let definite = false;
      if (rootFs) {
        availH = this.root.clientHeight - barH;
        definite = true;
      } else if (wrapFs && this.fsEl) {
        // Prefer the mount (.cast-player) height: the fullscreen host may also include a
        // page toolbar above the player (scsh). Measuring fsEl and only subtracting our
        // own bar over-stated availH, then a later ResizeObserver tick corrected it —
        // the visible "grows after a second and clips 1×" jump.
        const mount = this.root.parentNode;
        const hostH = (mount && mount.clientHeight > 0) ? mount.clientHeight : this.fsEl.clientHeight;
        availH = hostH - barH;
        definite = true;
      } else if (this.root.parentNode) {
        const mount = this.root.parentNode;
        definite = this.mountHeightIsDefinite(mount, box);
        if (definite) availH = mount.clientHeight - barH;
      }
      if (definite && availH > 40 && naturalH * scale > availH) {
        scale = Math.min(scale, availH / naturalH);
      }
      // Fullscreen exists to watch the recording, so a terminal smaller than the screen
      // grows to fill it: the tighter axis wins, the other centers. Inline embeds keep
      // their natural size — an enlarged terminal there would overflow the page column.
      if ((rootFs || wrapFs) && definite && availH > 40 && availW > 0) {
        scale = Math.min(availW / naturalW, availH / naturalH);
      }
    }

    const displayH = naturalH * scale;
    const displayW = naturalW * scale;
    const transform = scale !== 1 ? 'scale(' + scale + ')' : '';
    const height = displayH + 'px';
    // Center within the VISIBLE pane: on a host that lets the pane overflow the
    // fullscreen element, box.clientWidth is a lie and would center off-screen.
    let paneW = box.clientWidth || availW;
    if (fsCap > 0) paneW = Math.min(paneW, fsCap);
    const margin = paneW > displayW ? (paneW - displayW) / 2 + 'px' : '';
    // Idempotent: skip style writes that would only re-arm ResizeObserver.
    if (this._layoutScale === scale && this.screenEl.style.transform === transform &&
        box.style.height === height && this.screenEl.style.marginLeft === margin) {
      return;
    }
    this._layoutScale = scale;
    this.screenEl.style.transform = transform;
    // The layout box must match the DISPLAY size: scale() does not shrink layout, and a
    // taller box was what pushed the control bar off-screen in fullscreen.
    box.style.height = height;
    this.screenEl.style.marginLeft = margin;
  } finally {
    this._layouting = false;
  }
};

Player.prototype.toggleFullscreen = function () {
  const el = this.fsEl || this.root;
  if (!el) return;
  if (document.fullscreenElement === el) {
    if (document.exitFullscreen) document.exitFullscreen();
  } else if (el.requestFullscreen) {
    el.requestFullscreen();
  }
};

// A [ / ] / ↑ / ↓ jump (or a digit 0–9 pick) names the chapter it landed on in a brief
// bottom-center neutral text bubble that fades on its own; role="status" lets screen
// readers announce it without reserving any player layout space.
Player.prototype.chapterToast = function (target) {
  if (!target || !this.toastEl) return;
  const markers = this.controller.getState().markers;
  let index = -1;
  for (let i = 0; i < markers.length; i++) {
    if (markers[i].time === target.time) { index = i; break; }
  }
  const landed = index >= 0 ? markers[index] : target;
  const name = landed.label || fmtClock(landed.time);
  const meta = index >= 0
    ? (index + 1) + '/' + markers.length + ' · ' + fmtClock(landed.time)
    : fmtClock(landed.time);
  this.showToastCard({ state: 'CHAPTER', title: name, meta: meta });
};

// Jump to the chapter at 0-based `index` (digit keys 0–9). Seek only — no autoplay.
Player.prototype.jumpChapterIndex = function (index, origin) {
  const markers = this.controller.getState().markers;
  if (!markers.length || index < 0 || index >= markers.length) return null;
  const marker = markers[index];
  this.seek(marker.time, origin || 'keyboard');
  this.chapterToast(marker);
  return marker;
};

Player.prototype.showToastCard = function (bits) {
  const el = this.toastEl;
  if (!el || !bits) return;
  const self = this;
  el.textContent = '';
  const state = document.createElement('span');
  state.className = 'sp-toast-state';
  const ico = document.createElement('span');
  ico.className = 'sp-toast-ico';
  ico.setAttribute('aria-hidden', 'true');
  ico.textContent = '\u2713';
  const lab = document.createElement('span');
  lab.className = 'sp-toast-state-label';
  lab.textContent = bits.state || 'CHAPTER';
  state.appendChild(ico);
  state.appendChild(document.createTextNode(' '));
  state.appendChild(lab);
  const id = document.createElement('span');
  id.className = 'sp-toast-id';
  id.textContent = bits.title || '';
  const meta = document.createElement('span');
  meta.className = 'sp-toast-meta';
  meta.textContent = bits.meta || '';
  el.appendChild(state);
  el.appendChild(id);
  el.appendChild(meta);
  el.classList.remove('sp-toast-show');
  // Retrigger the transition when the same chapter fires twice in a row.
  void el.offsetWidth;
  el.classList.add('sp-toast-show');
  clearTimeout(this.toastTimer);
  this.toastTimer = setTimeout(function () {
    if (self.toastEl) self.toastEl.classList.remove('sp-toast-show');
  }, 2000);
};

Player.prototype.play = function (origin) { this.controller.play(origin); };
Player.prototype.pause = function (origin) { this.controller.pause(origin); };
Player.prototype.toggle = function (origin) { this.controller.toggle(origin); };
Player.prototype.seek = function (t, origin) {
  this.controller.seek(t, { origin: origin || 'api' });
};
Player.prototype.setSpeed = function (v, origin) { this.controller.setSpeed(v, origin); };
Player.prototype.getCurrentTime = function () { return this.controller.getCurrentTime(); };
Player.prototype.getState = function () { return this.controller.getState(); };
Player.prototype.append = function (text) { this.controller.append(text); };
Player.prototype.setLive = function (on, origin) { this.controller.setLive(on, origin || 'api'); };
Player.prototype.subscribe = function (fn) { return this.controller.subscribe(fn); };

Player.prototype.dispose = function () {
  if (this.disposed) return;
  this.disposed = true;
  if (this.unsubscribe) { this.unsubscribe(); this.unsubscribe = null; }
  clearTimeout(this.toastTimer);
  if (this._wheelFrame != null) {
    this.controller.clock.cancelAnimationFrame(this._wheelFrame);
    this._wheelFrame = null;
  }
  if (this.root) this.root.removeEventListener('wheel', this.wheelHandler);
  this.controller.dispose();
  if (this.speedAway) { document.removeEventListener('click', this.speedAway); this.speedAway = null; }
  if (this.resizeObs) { try { this.resizeObs.disconnect(); } catch (_) {} this.resizeObs = null; }
  if (this.fsHandler) {
    try { document.removeEventListener('fullscreenchange', this.fsHandler); } catch (_) {}
    this.fsHandler = null;
  }
  if (this.resizeHandler) {
    try { window.removeEventListener('resize', this.resizeHandler); } catch (_) {}
    this.resizeHandler = null;
  }
  if (this.root && this.root.parentNode) this.root.parentNode.removeChild(this.root);
  this.root = null;
};

// ---- Web Component ---------------------------------------------------------------------
// Preferred browser integration. Light DOM so the embedding page's inlined PLAYER_CSS
// styles the controls (Shadow DOM would require shipping CSS inside the JS bundle).
// part attributes mark stable styling hooks for when an open shadow root is added later.
function registerComponent() {
  if (typeof customElements === 'undefined' || typeof HTMLElement === 'undefined') return;
  if (customElements.get('beecast-player')) return;

  class BeeCastPlayerElement extends HTMLElement {
    static get observedAttributes() {
      // Only the attributes that are live after mount; the rest are read at mount time.
      return ['fit', 'speed', 'theme'];
    }

    constructor() {
      super();
      this._player = null;
      this._pending = {};
      this._connected = false;
    }

    connectedCallback() {
      this._connected = true;
      this.style.display = this.style.display || 'block';
      if (!this._player) this._mountPlayer();
    }

    disconnectedCallback() {
      this._connected = false;
      if (this._player) {
        this._player.dispose();
        this._player = null;
      }
    }

    attributeChangedCallback(name, oldV, newV) {
      if (oldV === newV || !this._player) return;
      if (name === 'speed') this._player.setSpeed(Number(newV) || 1);
      if (name === 'fit') { this._player.fit = newV || null; this._player.layout(); }
      if (name === 'theme' && this._player.root) {
        if (newV) this._player.root.setAttribute('data-theme', newV);
        else this._player.root.removeAttribute('data-theme');
      }
    }

    _optsFromAttributes() {
      const opts = {};
      if (this.hasAttribute('fit')) opts.fit = this.getAttribute('fit');
      if (this.hasAttribute('autoplay')) opts.autoPlay = this.getAttribute('autoplay') !== 'false';
      if (this.hasAttribute('idle-time-limit')) {
        opts.idleTimeLimit = Number(this.getAttribute('idle-time-limit'));
      }
      if (this.hasAttribute('speed')) opts.speed = Number(this.getAttribute('speed'));
      if (this.hasAttribute('start-at')) opts.startAt = this.getAttribute('start-at');
      if (this.hasAttribute('controls')) {
        opts.controls = this.getAttribute('controls') === 'false' ? false : true;
      }
      if (this.hasAttribute('accessibility')) {
        opts.accessibility = this.getAttribute('accessibility');
      }
      if (this.hasAttribute('wheel')) {
        opts.wheel = this.getAttribute('wheel') === 'false' ? false : this.getAttribute('wheel');
      }
      if (this._pending.markers) opts.markers = this._pending.markers;
      if (this._pending.speed != null) opts.speed = this._pending.speed;
      if (this._pending.startAt != null) opts.startAt = this._pending.startAt;
      if (this._pending.fit != null) opts.fit = this._pending.fit;
      if (this._pending.controls != null) opts.controls = this._pending.controls;
      if (this._pending.autoPlay != null) opts.autoPlay = this._pending.autoPlay;
      if (this._pending.idleTimeLimit != null) opts.idleTimeLimit = this._pending.idleTimeLimit;
      if (this._pending.fullscreenEl) opts.fullscreenEl = this._pending.fullscreenEl;
      if (this._pending.clock) opts.clock = this._pending.clock;
      if (this._pending.accessibility) opts.accessibility = this._pending.accessibility;
      return opts;
    }

    _mountPlayer() {
      while (this.firstChild) this.removeChild(this.firstChild);
      const data = this._pending.cast != null ? this._pending.cast
        : (this._pending.data != null ? this._pending.data : '');
      const opts = this._optsFromAttributes();
      const player = new Player({ data: data, source: this._pending.source }, this, opts);
      player.eventTarget = this;
      this._player = player;
      const theme = this.getAttribute('theme') || this._pending.theme;
      if (theme && player.root) player.root.setAttribute('data-theme', theme);
    }

    load(opts) {
      opts = opts || {};
      if (opts.cast != null) this._pending.cast = opts.cast;
      if (opts.data != null) this._pending.cast = opts.data;
      if (opts.metadata) this._pending.metadata = opts.metadata;
      if (opts.markers) this._pending.markers = opts.markers;
      if (opts.source) this._pending.source = opts.source;
      if (opts.speed != null) this._pending.speed = opts.speed;
      if (opts.startAt != null) this._pending.startAt = opts.startAt;
      if (opts.autoPlay != null) this._pending.autoPlay = opts.autoPlay;
      if (!this._connected) return;
      if (this._player) {
        this._player.controller.load({
          data: this._pending.cast,
          markers: this._pending.markers,
          startAt: this._pending.startAt,
          autoPlay: this._pending.autoPlay,
        });
        if (opts.speed != null) this._player.setSpeed(opts.speed);
      } else {
        this._mountPlayer();
      }
    }

    play() { if (this._player) this._player.play('api'); }
    pause() { if (this._player) this._player.pause('api'); }
    toggle() { if (this._player) this._player.toggle('api'); }
    seek(t) { if (this._player) this._player.seek(t, 'api'); }
    setSpeed(v) { if (this._player) this._player.setSpeed(v, 'api'); }
    append(t) { if (this._player) this._player.append(t); }
    getCurrentTime() { return this._player ? this._player.getCurrentTime() : 0; }
    dispose() {
      if (this._player) { this._player.dispose(); this._player = null; }
    }

    get state() { return this._player ? publicState(this._player.getState()) : null; }
    get cast() { return this._pending.cast; }
    set cast(v) { this._pending.cast = v; if (this._player) this.load({ cast: v }); }
    get markers() { return this._pending.markers; }
    set markers(v) {
      this._pending.markers = v;
      if (this._player) this._player.controller.setMarkers(v);
    }
    get speed() {
      return this._player ? this._player.controller.speed : Number(this.getAttribute('speed')) || 1;
    }
    set speed(v) { this._pending.speed = v; if (this._player) this._player.setSpeed(v); }
  }

  try {
    customElements.define('beecast-player', BeeCastPlayerElement);
    root.BeeCastPlayerElement = BeeCastPlayerElement;
  } catch (_) {
    // Legacy create() still works without custom elements.
  }
}

registerComponent();

// ---- public API ------------------------------------------------------------------------
// BeeCastPlayer.create remains the compatibility factory: a thin Player over the controller.
// New integrations should prefer <beecast-player> or BeeCastController directly.
root.BeeCastPlayer = {
  create: function (src, mount, opts) { return new Player(src, mount, opts); },
  Player: Player,
  elementName: 'beecast-player',
  SPEEDS: SPEEDS,
  // Documented public surface snapshot for compatibility fixtures (Phase 0).
  publicMethods: [
    'create', 'play', 'pause', 'toggle', 'seek', 'getCurrentTime', 'append', 'dispose',
    'setSpeed', 'getState', 'subscribe',
  ],
  supportedCssVariables: [
    '--beecast-color-surface',
    '--beecast-color-surface-raised',
    '--beecast-color-text',
    '--beecast-color-text-muted',
    '--beecast-color-accent',
    '--beecast-color-focus',
    '--beecast-color-marker',
    '--beecast-color-error',
    '--beecast-control-height',
    '--beecast-radius',
    '--beecast-font-ui',
    '--beecast-font-terminal',
    '--sp-bg', '--sp-fg',
    '--sp-c0', '--sp-c1', '--sp-c2', '--sp-c3', '--sp-c4', '--sp-c5', '--sp-c6', '--sp-c7',
    '--sp-c8', '--sp-c9', '--sp-c10', '--sp-c11', '--sp-c12', '--sp-c13', '--sp-c14', '--sp-c15',
  ],
  // Readable during migration but not public API — do not depend on these.
  nonPublicFields: ['playing', 'pacedPos', 'eventIdx', 'cast', 'term', 'pacing', 'raf'],
};

})(typeof window !== 'undefined' ? window : globalThis);
